/**
 * Asks before importing from a ?import= link, and shows why one failed.
 */

import { useEffect, useState } from 'preact/hooks';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faDownload,
  faExclamationTriangle,
} from '@fortawesome/free-solid-svg-icons';
import { getSource } from '../storage/index.js';
import Modal from './Modal';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const buttonStyle = { height: '36px', padding: '0 16px', minWidth: '80px', marginTop: 0 };

const describeBundle = ({ manifest, hasPreviews }) => {
  const data = manifest.data || {};
  const list = (value) => (Array.isArray(value) ? value : []);
  const fileSettings = list(data.fileSettings);
  const previews = list(data.previews);
  const items = list(data.sources).map((source) => {
    const name = source?.name || 'Unnamed collection';
    return getSource(source?.id) ? `Collection: ${name} (replaces the one you have)` : `Collection: ${name}`;
  });
  if (fileSettings.length) {
    items.push(`${plural(fileSettings.length, 'camera setting')}, replacing yours for files with the same name`);
  }
  if (hasPreviews && previews.length) items.push(plural(previews.length, 'preview image'));
  if (list(data.removedAssets).length) items.push('A list of files to hide from collections');

  const credentials = [data.r2Settings && 'R2', data.cloudGpuSettings && 'Cloud GPU'].filter(Boolean).join(' and ');
  return { items, credentials };
};

function ImportFromUrlModal({ request, onConfirm, onClose }) {
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setIncludeCredentials(false);
    setBusy(false);
  }, [request]);

  if (!request) return null;

  const { url, bundle, error } = request;
  const { items, credentials } = bundle ? describeBundle(bundle) : { items: [], credentials: '' };

  const handleConfirm = () => {
    setBusy(true);
    void onConfirm({ includeCredentials });
  };

  return (
    <Modal isOpen onClose={onClose} maxWidth={440}>
      <h2>{error ? 'Import failed' : 'Import from this link?'}</h2>
      <p class="dialog-subtitle">
        {error
          ? 'The shared configuration link could not be imported.'
          : 'Only continue if you trust whoever sent it.'}
      </p>

      <div class="form-notice" style={{ marginTop: '16px', wordBreak: 'break-all' }}>
        <FontAwesomeIcon icon={faDownload} style={{ marginTop: '2px', flexShrink: 0 }} />
        {' '}{url.length > 80 ? `${url.slice(0, 77)}...` : url}
      </div>

      {error && (
        <div class="form-error" style={{ marginTop: '16px' }}>
          <FontAwesomeIcon icon={faExclamationTriangle} />
          {' '}{error}
        </div>
      )}

      {items.length > 0 && (
        <ul class="feature-list bullet-list" style={{ marginTop: '16px' }}>
          {items.map((item) => <li key={item}>{item}</li>)}
        </ul>
      )}

      {credentials && (
        <div class="modal-checkbox" style={{ marginTop: '16px' }}>
          <label>
            <input
              type="checkbox"
              checked={includeCredentials}
              onChange={(e) => setIncludeCredentials(e.target.checked)}
            />
            Replace my {credentials} settings
          </label>
          <div class="modal-subnote">
            Your photos and storage keys would be sent to the services set in this link.
          </div>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '24px' }}>
        <button class="secondary-button" onClick={onClose} disabled={busy} style={buttonStyle}>
          {error ? 'Close' : 'Cancel'}
        </button>
        {!error && (
          <button
            class="primary-button"
            onClick={handleConfirm}
            disabled={busy || (!items.length && !includeCredentials)}
            style={buttonStyle}
          >
            {busy ? 'Importing...' : 'Import'}
          </button>
        )}
      </div>
    </Modal>
  );
}

export default ImportFromUrlModal;
