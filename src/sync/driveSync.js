/**
 * Keeps credentials and cloud collections in the user's own Google Drive, so a
 * fresh install only needs a Google sign-in.
 *
 * Everything still lives in localStorage/IndexedDB; Drive is the backup copy.
 * Synced keys are stored without vault encryption, protected by the Google
 * account, because a vault password would be needed again on every install.
 */

import { deleteSource, loadAllSources } from '../storage/sourceManager.js';
import { loadR2Settings } from '../storage/r2Settings.js';
import { loadCloudGpuSettings } from '../storage/cloudGpuSettings.js';
import { loadSupabaseSettings } from '../storage/supabaseSettings.js';
import { useStore } from '../store.js';
import { importTransferManifest, validateTransferManifest } from '../utils/debugTransfer.js';
import { SignInRequiredError, clearAccessToken, getAccessToken, isGoogleAuthConfigured, preloadGoogleAuth } from './googleAuth.js';
import { deleteDriveFile, readDriveEmail, readDriveFile, writeDriveFile } from './driveFile.js';
import { SETTINGS_KEYS, fingerprintData, hasLocalChanges, mergeData } from './mergeSync.js';
import { getDriveSyncState, resetDriveSyncState, updateDriveSyncState } from './driveSyncState.js';
import { onSyncDataChanged } from './syncEvents.js';

const SYNCED_SOURCE_TYPES = new Set(['public-url', 'supabase-storage', 'r2-bucket']);
const SOURCE_CHANGE_DELAY_MS = 1500;
const SCHEMA_VERSION = 1;

export const isDriveSyncAvailable = () => isGoogleAuthConfigured();

const omit = (value, keys) => {
  if (!value) return null;
  const next = { ...value };
  keys.forEach((key) => delete next[key]);
  return next;
};

const isLocked = (settings) => Boolean(settings?.requiresPassword);

const cleanSource = (source) => ({ ...source, config: omit(source.config || {}, ['secretAccessKeyEncrypted']) });

/** Synced data on this device. Locked settings are left out, never sent blank. */
const readLocalData = async () => {
  const r2 = loadR2Settings();
  const cloudGpu = loadCloudGpuSettings();
  const sources = await loadAllSources();
  return {
    locked: { r2: isLocked(r2), cloudGpu: isLocked(cloudGpu) },
    data: {
      r2: isLocked(r2) ? null : omit(r2, ['secretAccessKeyEncrypted', 'requiresPassword', 'isEncrypted']),
      cloudGpu: isLocked(cloudGpu)
        ? null
        : omit(cloudGpu, ['apiKeyEncrypted', 'requiresPassword', 'isEncrypted', 'hasStoredApiKey']),
      supabase: loadSupabaseSettings(),
      sources: sources.filter((source) => SYNCED_SOURCE_TYPES.has(source.type)).map(cleanSource),
    },
  };
};

// The Drive file uses the transfer manifest format, so the normal import reads it.
const toManifest = (data) => ({
  schemaVersion: SCHEMA_VERSION,
  app: 'radia-gallery',
  exportedAt: new Date().toISOString(),
  data: {
    sources: data.sources,
    r2Settings: data.r2,
    cloudGpuSettings: data.cloudGpu,
    supabaseSettings: data.supabase,
  },
});

const fromManifest = (manifest) => {
  if (!manifest) return { r2: null, cloudGpu: null, supabase: null, sources: [] };
  const check = validateTransferManifest(manifest);
  if (!check.valid) throw new Error(`The Drive copy cannot be used: ${check.error}`);
  const data = manifest.data || {};
  return {
    r2: data.r2Settings || null,
    cloudGpu: data.cloudGpuSettings || null,
    supabase: data.supabaseSettings || null,
    sources: Array.isArray(data.sources) ? data.sources : [],
  };
};

/** Write only what differs, so open collections are not re-registered. */
const applyToDevice = async (merged, mergedPrints, localPrints, locked) => {
  const changed = { sources: merged.sources.filter(({ id }) => mergedPrints.sources[id] !== localPrints.sources[id]) };
  for (const key of SETTINGS_KEYS) {
    changed[key] = !locked[key] && mergedPrints[key] !== localPrints[key] ? merged[key] : null;
  }
  const { summary } = await importTransferManifest(toManifest(changed));
  return summary;
};

const samePrints = (a, b) => !hasLocalChanges(a, b) && !hasLocalChanges(b, a);

const syncOnce = async ({ interactive, prefer, connecting }) => {
  const state = getDriveSyncState();
  const token = await getAccessToken({ interactive, loginHint: state.email });
  const { id, content } = await readDriveFile(token);
  const remote = fromManifest(content);

  const { data: local, locked } = await readLocalData();
  if (connecting && (locked.r2 || locked.cloudGpu)) {
    throw new Error('Unlock your vault first, in the R2 or Cloud GPU settings, so the keys can be synced.');
  }

  const localPrints = await fingerprintData(local);
  const remotePrints = await fingerprintData(remote);
  const { merged, conflicts, replacedIds } = mergeData({
    local,
    remote,
    localPrints,
    remotePrints,
    prefer,
    base: connecting ? {} : state.base,
    activeSourceId: useStore.getState().activeSourceId,
  });
  if (connecting && conflicts.length && !prefer) return { conflicts };

  const mergedPrints = await fingerprintData(merged);
  if (!id || !samePrints(mergedPrints, remotePrints)) {
    await writeDriveFile(token, id, toManifest(merged));
  }
  // The user may have disconnected or cleared data while the request ran.
  if (!connecting && !getDriveSyncState().enabled) return { conflicts: [] };

  const summary = await applyToDevice(merged, mergedPrints, localPrints, locked);
  for (const id of replacedIds) await deleteSource(id);

  // Locked settings were not compared, so they keep their previous fingerprint.
  const base = { ...mergedPrints };
  SETTINGS_KEYS.filter((key) => locked[key]).forEach((key) => { base[key] = state.base[key]; });

  updateDriveSyncState({
    enabled: true,
    email: state.email || await readDriveEmail(token),
    lastSyncedAt: Date.now(),
    pending: false,
    error: '',
    base,
  });
  return { conflicts: [], summary };
};

let queue = Promise.resolve();

/** One Drive operation at a time, so two saves cannot overwrite each other. */
const enqueue = (task) => {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
};

/**
 * First sign-in on this device. Returns `conflicts` instead of syncing when
 * both sides hold different values; call again with `prefer` to settle it.
 */
export const connectDriveSync = ({ prefer } = {}) =>
  enqueue(() => syncOnce({ interactive: true, prefer, connecting: true }));

export const syncNow = ({ interactive = true } = {}) => enqueue(async () => {
  try {
    return await syncOnce({ interactive });
  } catch (error) {
    if (getDriveSyncState().enabled) {
      const pending = await hasUnsyncedChanges();
      updateDriveSyncState({ pending, error: error?.message || 'Sync failed.' });
    }
    throw error;
  }
});

/** Stop syncing here. The Drive copy stays unless `deleteRemote` is set. */
export const disconnectDriveSync = ({ deleteRemote = false } = {}) => enqueue(async () => {
  if (deleteRemote) {
    const token = await getAccessToken({ interactive: true, loginHint: getDriveSyncState().email });
    await deleteDriveFile(token);
  }
  clearAccessToken();
  resetDriveSyncState();
});

const hasUnsyncedChanges = async () => {
  const { data } = await readLocalData();
  return hasLocalChanges(await fingerprintData(data), getDriveSyncState().base);
};

const syncIfChanged = async (interactive) => {
  try {
    if (!getDriveSyncState().enabled || !(await hasUnsyncedChanges())) return;
    await syncNow({ interactive });
  } catch (error) {
    // Expected once the token expires; the change stays pending until the next sync.
    if (!(error instanceof SignInRequiredError)) console.warn('[DriveSync] Sync failed:', error?.message);
  }
};

/** Start watching for changes. Call after stored sources are restored. */
export const initDriveSync = () => {
  if (!isDriveSyncAvailable()) return;

  // Google's script is only loaded for people who use sync.
  if (getDriveSyncState().enabled) preloadGoogleAuth().catch(() => {});

  let sourceTimer = null;
  onSyncDataChanged((kind) => {
    if (!getDriveSyncState().enabled) return;
    if (kind === 'credentials') {
      // Right away, while the Save click still allows a sign-in popup.
      void syncIfChanged(true);
      return;
    }
    clearTimeout(sourceTimer);
    sourceTimer = setTimeout(() => void syncIfChanged(false), SOURCE_CHANGE_DELAY_MS);
  });
};
