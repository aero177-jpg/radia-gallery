/**
 * One JSON file in the hidden, app-private Drive folder (appDataFolder).
 */

import { SignInRequiredError, rejectAccessToken } from './googleAuth.js';

const FILE_NAME = 'radia-settings.json';
const FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';

const driveFetch = async (token, url, options = {}) => {
  const response = await fetch(url, {
    ...options,
    cache: 'no-store',
    headers: { ...options.headers, Authorization: `Bearer ${token}` },
  });
  if (response.ok) return response;

  if (response.status === 401) {
    await rejectAccessToken(token);
    throw new SignInRequiredError();
  }
  const body = await response.json().catch(() => null);
  throw new Error(`Google Drive: ${body?.error?.message || `request failed (${response.status})`}`);
};

const findFileId = async (token) => {
  const params = new URLSearchParams({
    spaces: 'appDataFolder',
    q: `name='${FILE_NAME}' and trashed=false`,
    orderBy: 'modifiedTime desc',
    fields: 'files(id)',
    pageSize: '1',
  });
  const response = await driveFetch(token, `${FILES_URL}?${params}`);
  return (await response.json()).files?.[0]?.id || null;
};

/** @returns {Promise<{ id: string | null, content: Object | null }>} */
export const readDriveFile = async (token) => {
  const id = await findFileId(token);
  if (!id) return { id: null, content: null };
  const response = await driveFetch(token, `${FILES_URL}/${encodeURIComponent(id)}?alt=media`);
  try {
    return { id, content: await response.json() };
  } catch {
    throw new Error('The Drive copy is not readable. Delete it to start again.');
  }
};

export const writeDriveFile = async (token, id, content) => {
  let fileId = id;
  if (!fileId) {
    const created = await driveFetch(token, `${FILES_URL}?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: FILE_NAME,
        mimeType: 'application/json',
        parents: ['appDataFolder'],
      }),
    });
    fileId = (await created.json()).id;
  }
  await driveFetch(token, `${UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(content),
  });
};

export const deleteDriveFile = async (token) => {
  let id = await findFileId(token);
  while (id) {
    await driveFetch(token, `${FILES_URL}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    id = await findFileId(token);
  }
};

/** Shown in the UI and used to skip the account picker. Optional. */
export const readDriveEmail = async (token) => {
  try {
    const response = await driveFetch(token, 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)');
    return (await response.json()).user?.emailAddress || '';
  } catch {
    return '';
  }
};
