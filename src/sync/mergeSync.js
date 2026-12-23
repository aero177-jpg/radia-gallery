/**
 * Three-way merge between this device, the Drive copy, and the fingerprints
 * from this device's last sync. Pure functions, no storage or network.
 */

export const SETTINGS_KEYS = ['r2', 'cloudGpu', 'supabase'];

const canonicalize = (value) => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
};

/** Hash of the content, so the stored sync state never repeats a secret. */
const fingerprint = async (value) => {
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalize(value)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

// Fields that change just by opening a collection.
const fingerprintSource = ({ lastAccessed, ...source }) => {
  const { hasManifest, ...config } = source.config || {};
  return fingerprint({ ...source, isDefault: Boolean(source.isDefault), config });
};

/** @param {{ r2, cloudGpu, supabase, sources: Object[] }} data */
export const fingerprintData = async (data) => {
  const result = { sources: {} };
  for (const key of SETTINGS_KEYS) {
    if (data[key]) result[key] = await fingerprint(data[key]);
  }
  for (const source of data.sources) {
    result.sources[source.id] = await fingerprintSource(source);
  }
  return result;
};

/** Two devices give the same bucket collection different ids; this matches them. */
const sourceIdentity = ({ type, config = {} }) => {
  if (type !== 'r2-bucket' && type !== 'supabase-storage') return null;
  if (!config.bucket || !config.collectionId) return null;
  return JSON.stringify([type, config.accountId || config.supabaseUrl || '', config.bucket, config.collectionId]);
};

/** Local edits, additions and removals since the last sync. */
export const hasLocalChanges = (localPrints, base) => {
  if (SETTINGS_KEYS.some((key) => localPrints[key] && localPrints[key] !== base[key])) return true;
  const baseSources = base.sources || {};
  const ids = new Set([...Object.keys(localPrints.sources), ...Object.keys(baseSources)]);
  return [...ids].some((id) => localPrints.sources[id] !== baseSources[id]);
};

/**
 * - Edited on this device: this device wins, otherwise the Drive copy wins.
 * - Missing settings never erase the other side.
 * - Both sides differ and nothing was synced before: a conflict, settled by
 *   `prefer` ('drive' or 'device').
 * - The same collection added on two devices keeps the Drive entry, and the
 *   local id is returned in `replacedIds` (never `activeSourceId`).
 */
export const mergeData = ({ local, remote, localPrints, remotePrints, base, prefer = 'device', activeSourceId = null }) => {
  const conflicts = [];
  const choose = (label, localValue, remoteValue, localPrint, remotePrint, basePrint) => {
    if (!localValue) return remoteValue;
    if (!remoteValue || localPrint === remotePrint) return localValue;
    if (localPrint === basePrint) return remoteValue;
    if (basePrint) return localValue;
    conflicts.push(label);
    return prefer === 'drive' ? remoteValue : localValue;
  };

  const merged = { sources: [] };
  for (const key of SETTINGS_KEYS) {
    merged[key] = choose(key, local[key], remote[key], localPrints[key], remotePrints[key], base[key]) || null;
  }

  const baseSources = base.sources || {};
  const localById = new Map(local.sources.map((source) => [source.id, source]));
  const remoteById = new Map(remote.sources.map((source) => [source.id, source]));
  const remoteIdentities = new Set(remote.sources.map(sourceIdentity).filter(Boolean));
  const replacedIds = [];
  for (const id of new Set([...localById.keys(), ...remoteById.keys()])) {
    // Known to this device before and gone now: it was removed here.
    if (!localById.has(id) && baseSources[id]) continue;
    // Only entries never synced from here, so a known collection is not dropped.
    if (
      !remoteById.has(id) && !baseSources[id] && id !== activeSourceId
      && remoteIdentities.has(sourceIdentity(localById.get(id)))
    ) {
      replacedIds.push(id);
      continue;
    }
    merged.sources.push(choose(
      'sources', localById.get(id), remoteById.get(id),
      localPrints.sources[id], remotePrints.sources[id], baseSources[id],
    ));
  }

  // Each device may have picked its own default collection; keep only one.
  const defaults = merged.sources.filter((source) => source.isDefault);
  if (defaults.length > 1) {
    const preferred = prefer === 'drive' ? remoteById : localById;
    const keep = defaults.find((source) => preferred.get(source.id)?.isDefault) || defaults[0];
    merged.sources = merged.sources.map((source) => (
      source.isDefault && source !== keep ? { ...source, isDefault: false } : source
    ));
  }

  return { merged, conflicts: [...new Set(conflicts)], replacedIds };
};
