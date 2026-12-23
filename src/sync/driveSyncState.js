/**
 * Device-local sync state. Never contains tokens or credentials, only
 * fingerprints of what this device last synced.
 */

const STORAGE_KEY = 'drive-sync-state';

const DEFAULT_STATE = {
  enabled: false,
  email: '',
  lastSyncedAt: null,
  // True when local changes have not reached Drive yet.
  pending: false,
  error: '',
  // Fingerprints at the last sync: { r2, cloudGpu, supabase, sources: { [id]: hash } }
  base: {},
};

const listeners = new Set();

export const getDriveSyncState = () => {
  try {
    return { ...DEFAULT_STATE, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_STATE };
  }
};

export const updateDriveSyncState = (patch) => {
  const next = { ...getDriveSyncState(), ...patch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  listeners.forEach((listener) => listener(next));
  return next;
};

/** Stop syncing on this device. The Drive copy is left alone. */
export const resetDriveSyncState = () => updateDriveSyncState(DEFAULT_STATE);

export const subscribeDriveSyncState = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
