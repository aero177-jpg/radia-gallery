import { expect, test } from '@playwright/test';

const R2 = {
  accountId: 'acct', accessKeyId: 'key-id', secretAccessKey: 'r2-secret', bucket: 'bucket',
  permissions: { canRead: true, canWrite: true, canDelete: true },
};
const GPU = {
  apiUrl: 'https://me--x.modal.run', modalUsername: 'me', apiKey: 'modal-secret', gpuType: 'a10',
  batchUploads: true, batchSize: 10,
};
const r2Source = (id, extra = {}) => ({
  id, type: 'r2-bucket', name: 'Trip', createdAt: 1, isDefault: false,
  config: { accountId: 'acct', accessKeyId: 'key-id', secretAccessKey: 'r2-secret', bucket: 'bucket', collectionId: 'trip', ...extra },
});
const manifest = (data) => ({ schemaVersion: 1, app: 'radia-gallery', data: { sources: [], ...data } });

/** In-memory Drive plus a fake Google sign-in. */
const mockGoogle = async (page, content = null) => {
  const drive = { content, writes: 0, status: 200 };
  await page.route('https://accounts.google.com/gsi/client', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: `window.popups = 0; window.google = { accounts: { oauth2: {
      hasGrantedAllScopes: () => true,
      initTokenClient: (config) => ({ requestAccessToken: () => {
        window.popups += 1;
        if (window.blockPopup) config.error_callback({ type: 'popup_failed_to_open' });
        else config.callback({ access_token: 'token', expires_in: window.tokenLife ?? 3600 });
      } }),
    } } };`,
  }));
  await page.route('https://www.googleapis.com/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (body, status = 200) => route.fulfill({ status, headers, json: body });
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    expect(request.headers().authorization).toBe('Bearer token');
    if (drive.status !== 200) return json({ error: { message: 'mock failure' } }, drive.status);
    if (url.pathname === '/drive/v3/about') return json({ user: { emailAddress: 'me@example.com' } });
    if (request.method() === 'POST') { drive.content = {}; return json({ id: 'file' }); }
    if (request.method() === 'PATCH') { drive.content = request.postDataJSON(); drive.writes += 1; return json({}); }
    if (request.method() === 'DELETE') { drive.content = null; return route.fulfill({ status: 204, headers }); }
    if (url.searchParams.get('alt') === 'media') return json(drive.content);
    return json({ files: drive.content ? [{ id: 'file' }] : [] });
  });
  return drive;
};

const open = async (page, { settings = {}, sources = [] } = {}) => {
  await page.addInitScript((entries) => {
    if (localStorage.getItem('seeded')) return;
    localStorage.setItem('seeded', '1');
    Object.entries(entries).forEach(([key, value]) => localStorage.setItem(key, JSON.stringify(value)));
  }, settings);
  await page.goto('/');
  await expect(page.locator('.action-buttons.is-visible')).toBeVisible({ timeout: 30_000 });
  await page.evaluate(async (items) => {
    const { saveSource } = await import('/src/storage/sourceManager.js');
    for (const item of items) await saveSource(item);
  }, sources);
};

const openForm = async (page) => {
  await page.locator('.action-btn', { hasText: 'C o n n e c t' }).click();
  await page.locator('.storage-tier-card', { hasText: 'Google Drive sync' }).click();
};
const signIn = async (page) => {
  await openForm(page);
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
};
const stored = (page, key) => page.evaluate((name) => JSON.parse(localStorage.getItem(name)), key);
const sourceIds = (page) => page.evaluate(async () => {
  const { loadAllSources } = await import('/src/storage/sourceManager.js');
  return (await loadAllSources()).map(({ id }) => id).sort();
});
const save = (page, file, fn, value) => page.evaluate(
  async ([path, name, data]) => { await (await import(path))[name](data); }, [`/src/storage/${file}.js`, fn, value],
);

test('a fresh install restores everything from one sign-in', async ({ page }) => {
  const drive = await mockGoogle(page, manifest({ r2Settings: R2, cloudGpuSettings: GPU, sources: [r2Source('a')] }));
  await open(page);
  await signIn(page);
  await expect(page.getByText('Restored R2 settings, Cloud GPU settings, 1 collection.')).toBeVisible();
  await expect(page.getByText('Signed in as me@example.com')).toBeVisible();
  expect(await stored(page, 'r2-settings')).toMatchObject(R2);
  expect(await stored(page, 'cloud-gpu-settings')).toMatchObject(GPU);
  expect(drive.writes).toBe(0);
  expect(JSON.stringify(await stored(page, 'drive-sync-state'))).not.toContain('secret');

  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.action-btn', { hasText: 'C o l l e c t i o n s' })).toBeVisible();
  await page.reload();
  expect(await sourceIds(page)).toEqual(['a']);
});

test('a first upload creates the Drive copy, then later edits follow', async ({ page }) => {
  const drive = await mockGoogle(page);
  await open(page, { settings: { 'r2-settings': R2 }, sources: [r2Source('a')] });
  await signIn(page);
  await expect(page.getByText('Everything is up to date.')).toBeVisible();
  expect(drive.content.data.r2Settings).toMatchObject(R2);
  expect(drive.content.data.sources.map(({ id }) => id)).toEqual(['a']);

  await save(page, 'cloudGpuSettings', 'saveCloudGpuSettings', GPU);
  await expect.poll(() => drive.content.data.cloudGpuSettings?.apiKey).toBe('modal-secret');
  await save(page, 'sourceManager', 'deleteSource', 'a');
  await expect.poll(() => drive.content.data.sources.length).toBe(0);

  // Opening a collection only bumps lastAccessed, which must not cause a write.
  await save(page, 'sourceManager', 'saveSource', r2Source('b', { collectionId: 'b' }));
  await expect.poll(() => drive.content.data.sources.length).toBe(1);
  const { writes } = drive;
  await save(page, 'sourceManager', 'touchSource', 'b');
  await page.waitForTimeout(2500);
  expect(drive.writes).toBe(writes);
});

test('different values ask before overwriting either side', async ({ page }) => {
  const other = { ...R2, secretAccessKey: 'drive-secret' };
  const drive = await mockGoogle(page, manifest({ r2Settings: other }));
  await open(page, { settings: { 'r2-settings': R2 } });
  await signIn(page);
  await expect(page.getByText(/have different R2 settings/)).toBeVisible();
  expect(drive.writes).toBe(0);
  expect((await stored(page, 'r2-settings')).secretAccessKey).toBe('r2-secret');
  await page.getByRole('button', { name: 'Use the Drive copy' }).click();
  await expect(page.getByText('Restored R2 settings.')).toBeVisible();
  expect((await stored(page, 'r2-settings')).secretAccessKey).toBe('drive-secret');
});

test('the same collection from two devices is not duplicated', async ({ page }) => {
  await mockGoogle(page, manifest({ r2Settings: R2, sources: [r2Source('from-drive')] }));
  await open(page, { settings: { 'r2-settings': R2 }, sources: [r2Source('from-here')] });
  await signIn(page);
  await expect(page.getByText(/^\s*Restored 1 collection/)).toBeVisible();
  expect(await sourceIds(page)).toEqual(['from-drive']);
});

test('edits from another device survive a local edit', async ({ page }) => {
  const drive = await mockGoogle(page, manifest({ r2Settings: R2 }));
  await open(page);
  await signIn(page);
  await expect(page.getByText('Restored R2 settings.')).toBeVisible();
  drive.content = manifest({ r2Settings: { ...R2, secretAccessKey: 'rotated' }, sources: [r2Source('new')] });
  await save(page, 'cloudGpuSettings', 'saveCloudGpuSettings', GPU);
  await expect.poll(() => drive.content.data.cloudGpuSettings?.apiKey).toBe('modal-secret');
  expect(drive.content.data.r2Settings.secretAccessKey).toBe('rotated');
  await expect.poll(async () => (await stored(page, 'r2-settings')).secretAccessKey).toBe('rotated');
  await expect.poll(() => sourceIds(page)).toEqual(['new']);
});

test('clearing local data leaves the Drive copy alone', async ({ page }) => {
  const drive = await mockGoogle(page, manifest({ r2Settings: R2, sources: [r2Source('a')] }));
  await open(page);
  await signIn(page);
  await expect(page.getByText(/Restored R2 settings/)).toBeVisible();
  await page.evaluate(async () => {
    const { clearSelectedLocalData } = await import('/src/utils/debugTransfer.js');
    await clearSelectedLocalData({ clearR2Settings: true, clearR2Collections: true });
  });
  await page.waitForTimeout(2500);
  expect(await stored(page, 'r2-settings')).toBeNull();
  expect((await stored(page, 'drive-sync-state')).enabled).toBe(false);
  expect(drive.writes).toBe(0);
  expect(drive.content.data.r2Settings).toMatchObject(R2);
});

test('failed saves stay pending and Sync now recovers', async ({ page }) => {
  const drive = await mockGoogle(page, manifest({ r2Settings: R2 }));
  await open(page);
  await page.evaluate(() => { window.tokenLife = 0; });
  await signIn(page);
  await expect(page.getByText('Restored R2 settings.')).toBeVisible();
  await page.evaluate(() => { window.blockPopup = true; });
  await save(page, 'cloudGpuSettings', 'saveCloudGpuSettings', GPU);
  await expect(page.getByText('The Google sign-in popup was blocked.')).toBeVisible();
  await expect(page.getByText('Recent changes are not saved to Drive yet.')).toBeVisible();
  expect((await stored(page, 'cloud-gpu-settings')).apiKey).toBe('modal-secret');
  await page.evaluate(() => { window.blockPopup = false; });
  drive.status = 500;
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText('Google Drive: mock failure')).toBeVisible();
  drive.status = 200;
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText('Everything is up to date.')).toBeVisible();
  expect(drive.content.data.cloudGpuSettings.apiKey).toBe('modal-secret');
});

test('vault keys are synced when unlocked and never sent blank when locked', async ({ page }) => {
  const drive = await mockGoogle(page);
  await open(page);
  await page.evaluate(async (r2) => {
    const vault = await import('/src/storage/credentialVault.js');
    const encrypted = await vault.encryptCredentialValue('r2-secret', r2.secretAccessKey, 'pw');
    const { saveR2Settings } = await import('/src/storage/r2Settings.js');
    saveR2Settings({ ...r2, secretAccessKey: '', secretAccessKeyEncrypted: encrypted });
    vault.clearVaultSession();
  }, R2);
  await signIn(page);
  await expect(page.getByText(/Unlock your vault first/)).toBeVisible();
  expect(drive.writes).toBe(0);

  await page.evaluate(async () => (await import('/src/storage/credentialVault.js')).unlockCredentialVault('pw'));
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(page.getByText('Everything is up to date.')).toBeVisible();
  expect(drive.content.data.r2Settings.secretAccessKey).toBe('r2-secret');
  expect(drive.content.data.r2Settings.secretAccessKeyEncrypted).toBeUndefined();
  expect((await stored(page, 'r2-settings')).secretAccessKeyEncrypted).toBeTruthy();

  await page.evaluate(async () => (await import('/src/storage/credentialVault.js')).clearVaultSession());
  await save(page, 'cloudGpuSettings', 'saveCloudGpuSettings', GPU);
  await expect.poll(() => drive.content.data.cloudGpuSettings?.apiKey).toBe('modal-secret');
  expect(drive.content.data.r2Settings.secretAccessKey).toBe('r2-secret');
});

test('sign out keeps the Drive copy; delete removes it', async ({ page }) => {
  const drive = await mockGoogle(page, manifest({ r2Settings: R2 }));
  await open(page);
  await signIn(page);
  await page.getByRole('button', { name: 'Sign out on this device' }).click();
  await expect(page.getByText(/^\s*Signed out/)).toBeVisible();
  expect(drive.content.data.r2Settings).toMatchObject(R2);
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await page.getByRole('button', { name: 'Delete the Drive copy' }).click();
  await page.getByRole('button', { name: 'Delete the Drive copy and sign out?' }).click();
  await expect(page.getByText(/^\s*Drive copy deleted/)).toBeVisible();
  expect(drive.content).toBeNull();
  expect(await stored(page, 'r2-settings')).toMatchObject(R2);
});
