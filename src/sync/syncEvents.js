/**
 * Tells the sync layer that synced data may have changed.
 * Kept free of imports so storage modules can use it without cycles.
 */

const EVENT_NAME = 'radia:sync-data-changed';

/** @param {'credentials' | 'sources'} kind */
export const notifySyncDataChanged = (kind) => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: { kind } }));
};

/** @param {(kind: 'credentials' | 'sources') => void} listener */
export const onSyncDataChanged = (listener) => {
  const handler = (event) => listener(event.detail?.kind);
  window.addEventListener(EVENT_NAME, handler);
  return () => window.removeEventListener(EVENT_NAME, handler);
};
