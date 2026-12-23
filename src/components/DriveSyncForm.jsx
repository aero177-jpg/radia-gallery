import { useCallback, useEffect, useState } from 'preact/hooks';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCheck, faCloud, faExclamationTriangle, faSpinner } from '@fortawesome/free-solid-svg-icons';
import { connectDriveSync, disconnectDriveSync, syncNow } from '../sync/driveSync.js';
import { getDriveSyncState, subscribeDriveSyncState } from '../sync/driveSyncState.js';
import { preloadGoogleAuth } from '../sync/googleAuth.js';

const CONFLICT_LABELS = {
  r2: 'R2 settings',
  cloudGpu: 'Cloud GPU settings',
  supabase: 'Supabase settings',
  sources: 'collections',
};

export const useDriveSyncState = () => {
  const [state, setState] = useState(getDriveSyncState);
  useEffect(() => subscribeDriveSyncState(setState), []);
  return state;
};

/** Card text while sync is on; empty keeps the default description. */
export const getDriveSyncSummary = ({ enabled, pending, email }) => {
  if (!enabled) return '';
  if (pending) return 'Recent changes are not saved to Drive yet';
  return email ? `On for ${email}` : 'On';
};

const describeRestore = (summary) => {
  const items = [
    summary?.r2SettingsImported && 'R2 settings',
    summary?.cloudGpuSettingsImported && 'Cloud GPU settings',
    summary?.supabaseSettingsImported && 'Supabase settings',
    summary?.sourcesImported > 0
      && `${summary.sourcesImported} collection${summary.sourcesImported === 1 ? '' : 's'}`,
  ].filter(Boolean);
  return items.length ? `Restored ${items.join(', ')}.` : 'Everything is up to date.';
};

function DriveSyncForm({ onBack, onClose }) {
  const state = useDriveSyncState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [conflicts, setConflicts] = useState([]);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Loaded up front so the sign-in popup opens directly from the click.
  useEffect(() => {
    preloadGoogleAuth().catch((err) => setError(err.message));
  }, []);

  const run = useCallback(async (task) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await task();
    } catch (err) {
      setError(err?.message || 'Google Drive sync failed.');
    } finally {
      setBusy(false);
    }
  }, []);

  const handleConnect = (prefer) => run(async () => {
    const result = await connectDriveSync({ prefer });
    setConflicts(result.conflicts);
    if (!result.conflicts.length) setMessage(describeRestore(result.summary));
  });

  const handleSync = () => run(async () => {
    const { summary } = await syncNow();
    setMessage(describeRestore(summary));
  });

  const handleDisconnect = (deleteRemote) => run(async () => {
    await disconnectDriveSync({ deleteRemote });
    setConfirmDelete(false);
    setMessage(deleteRemote
      ? 'Drive copy deleted. Your settings are still on this device.'
      : 'Signed out. Your settings are still on this device and in Drive.');
  });

  const shownError = error || (state.enabled ? state.error : '');

  return (
    <div class="storage-form">
      <button class="back-button" onClick={onBack}>Back</button>

      <h3>Google Drive sync</h3>
      <p class="dialog-subtitle" style={{ marginBottom: '12px' }}>
        Keeps your settings in your own Google Drive, so a new install only needs a sign-in.
      </p>

      <ul class="feature-list bullet-list">
        <li>Saves R2, Supabase and Cloud GPU keys, and cloud collections</li>
        <li>Radia can only see its own data, not your other Drive files</li>
        <li>Synced keys are protected by your Google account, not your vault password</li>
      </ul>

      <div style={{ marginTop: '20px' }}>
        {shownError && (
          <div class="form-error">
            <FontAwesomeIcon icon={faExclamationTriangle} />
            {' '}{shownError}
          </div>
        )}
        {message && (
          <div class="form-success">
            <FontAwesomeIcon icon={faCheck} />
            {' '}{message}
          </div>
        )}

        {conflicts.length > 0 ? (
          <>
            <div class="form-notice">
              This device and Drive have different {conflicts.map((key) => CONFLICT_LABELS[key]).join(', ')}.
              Which should be kept?
            </div>
            <button class="primary-button" disabled={busy} onClick={() => handleConnect('drive')}>
              Use the Drive copy
            </button>
            <button class="secondary-button" disabled={busy} onClick={() => handleConnect('device')}>
              Use this device
            </button>
          </>
        ) : state.enabled ? (
          <>
            <p class="dialog-subtitle" style={{ marginBottom: '12px' }}>
              {state.email && <>Signed in as {state.email}<br /></>}
              {state.pending
                ? 'Recent changes are not saved to Drive yet.'
                : `Last synced ${new Date(state.lastSyncedAt).toLocaleString()}`}
            </p>
            <button class="primary-button" disabled={busy} onClick={handleSync}>
              {busy && <FontAwesomeIcon icon={faSpinner} spin />}
              {busy ? 'Working...' : 'Sync now'}
            </button>
            {message && (
              <button class="secondary-button" disabled={busy} onClick={onClose}>Done</button>
            )}
            <button class="secondary-button" disabled={busy} onClick={() => handleDisconnect(false)}>
              Sign out on this device
            </button>
            {confirmDelete ? (
              <button
                class="primary-button danger"
                style={{ marginTop: '8px' }}
                disabled={busy}
                onClick={() => handleDisconnect(true)}
              >
                Delete the Drive copy and sign out?
              </button>
            ) : (
              <button class="secondary-button" disabled={busy} onClick={() => setConfirmDelete(true)}>
                Delete the Drive copy
              </button>
            )}
          </>
        ) : (
          <button class="primary-button" disabled={busy} onClick={() => handleConnect()}>
            <FontAwesomeIcon icon={busy ? faSpinner : faCloud} spin={busy} />
            {busy ? 'Waiting for Google...' : 'Sign in with Google'}
          </button>
        )}
      </div>
    </div>
  );
}

export default DriveSyncForm;
