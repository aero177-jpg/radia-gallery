import { expect, test } from '@playwright/test';

/** Runs in the page: mock collections of small generated splats, and a state snapshot. */
const installHelpers = async () => {
  const [v, { useStore }, fl, sm, am, st, buffer, cache, { AssetSource }] = await Promise.all([
    '/src/viewer.js', '/src/store.js', '/src/fileLoader.js', '/src/splatManager.js',
    '/src/assetManager.js', '/src/storage/index.js', '/src/assetBuffer.js', '/src/storage/assetCache.js',
    '/src/storage/AssetSource.js',
  ].map((path) => import(path)));

  const makeSplat = (name) => {
    const props = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity',
      'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
    const count = 400;
    const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n${props.map((p) => `property float ${p}\n`).join('')}end_header\n`;
    const data = new Float32Array(count * props.length);
    for (let i = 0; i < count; i += 1) {
      data.set([(i % 20) / 10 - 1, Math.floor(i / 20) / 10 - 1, 0, 1.5, 1.5, 1.5, 5, -2.5, -2.5, -2.5, 1, 0, 0, 0], i * props.length);
    }
    return new File([header, data.buffer], name);
  };

  const T = { v, useStore, fl, sm, am, st, buffer, cache, makeSplat, downloads: [] };
  window.T = T;

  /** `fetchFile(name)` may delay or throw before the splat is returned. */
  T.addSource = (id, count, { fetchFile = async () => {}, fetchPreview = async () => null } = {}) => {
    const source = new (class extends AssetSource {})({ id, name: id, type: 'public-url', config: { assetPaths: [] } });
    let assets = [];
    Object.assign(source, {
      isConnected: () => true,
      connect: async () => ({ success: true }),
      getAssets: () => assets,
      listAssets: async () => {
        assets = Array.from({ length: count }, (_, i) => {
          const name = `${id}-${String(i).padStart(2, '0')}.ply`;
          return { id: `${id}/${name}`, name, path: name, sourceId: id, sourceType: 'public-url' };
        });
        return assets;
      },
      fetchAssetFile: async ({ name }) => {
        T.downloads.push(name);
        await fetchFile(name);
        return makeSplat(name);
      },
      fetchPreview: async ({ name }) => fetchPreview(name),
      fetchMetadata: async () => null,
    });
    st.registerSource(source);
    return source;
  };
  T.wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  T.state = () => {
    const { assets, currentAssetIndex, isLoading, loadError, activeSourceId } = useStore.getState();
    const mesh = v.currentMesh;
    return {
      index: currentAssetIndex, activeSourceId, loadError,
      idle: !isLoading && !fl.isNavigationLockedRef(),
      selected: assets[currentAssetIndex]?.name ?? null,
      shown: mesh?.parent && mesh.visible
        ? assets.find((a) => buffer.getAssetCacheKey(a) === mesh.userData.assetId)?.name ?? 'other' : null,
    };
  };
  T.buffered = () => buffer.getAssetBufferKeys().map((key) => key.split('/').pop()).sort();
  /** Share of lit pixels in a freshly rendered frame. */
  T.litPixels = () => {
    v.forceRenderNow?.();
    const canvas = document.createElement('canvas');
    canvas.width = 90; canvas.height = 60;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(v.renderer.domElement, 0, 0, 90, 60);
    const { data } = ctx.getImageData(0, 0, 90, 60);
    let lit = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] > 60) lit += 1;
    return lit / (90 * 60);
  };
};

const pageErrors = [];
test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  page.on('pageerror', (error) => pageErrors.push(String(error.stack || error)));
});
test.afterEach(() => expect(pageErrors, 'uncaught errors in the page').toEqual([]));

const open = async (page) => {
  await page.goto('/');
  await expect(page.locator('.action-buttons.is-visible')).toBeVisible({ timeout: 30_000 });
  await page.evaluate(installHelpers);
};
const state = (page) => page.evaluate(() => window.T.state());
const expectShown = (page, name) => expect.poll(() => state(page), { timeout: 20_000 })
  .toMatchObject({ idle: true, selected: name, shown: name });

test('buffer keeps the files around the current slide and downloads each once', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    window.T.useStore.getState().setAssetBufferSize(2);
    void window.T.fl.loadFromStorageSource(window.T.addSource('a', 12), { preferredIndex: 5 });
  });
  const names = (...indexes) => indexes.map((i) => `a-${String(i).padStart(2, '0')}.ply`);
  const expectBuffer = (...indexes) => expect.poll(() => page.evaluate(() => window.T.buffered()), { timeout: 20_000 })
    .toEqual(names(...indexes));

  await expectShown(page, 'a-05.ply');
  await expectBuffer(3, 4, 5, 6, 7);

  await page.evaluate(() => window.T.fl.loadNextAsset());
  await expectShown(page, 'a-06.ply');
  await expectBuffer(4, 5, 6, 7, 8);
  await page.evaluate(() => window.T.fl.loadPrevAsset());
  await expectShown(page, 'a-05.ply');
  await expectBuffer(3, 4, 5, 6, 7);

  // Only the file that left the buffer is downloaded again
  const downloads = await page.evaluate(() => window.T.downloads);
  expect([...downloads].sort()).toEqual(names(3, 3, 4, 5, 6, 7, 8));
  // The next slide comes before the ones further away
  expect(downloads.indexOf('a-06.ply')).toBeLessThan(downloads.indexOf('a-07.ply'));
  expect(downloads.indexOf('a-07.ply')).toBeLessThan(downloads.indexOf('a-03.ply'));

  await page.evaluate(() => window.T.useStore.getState().setAssetBufferSize(1));
  await expectBuffer(4, 5, 6);
  expect(await page.evaluate(() => window.T.am.getAssetList().filter((asset) => asset.file).length)).toBe(0);
  expect(await page.evaluate(() => window.T.sm.getSplatCache().size)).toBeLessThanOrEqual(3);
});

test('a slow earlier collection does not replace the one opened after it', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const { T } = window;
    const a = T.addSource('a', 6, {
      fetchFile: () => T.wait(2000),
      fetchPreview: async (name) => { await T.wait(300); return `https://preview.test/${name}`; },
    });
    const b = T.addSource('b', 6);
    void T.fl.loadFromStorageSource(a);
    await T.wait(500);
    void T.fl.loadFromStorageSource(b);
  });
  await expectShown(page, 'b-00.ply');
  await page.waitForTimeout(3000);
  expect(await state(page)).toMatchObject({ activeSourceId: 'b', shown: 'b-00.ply', idle: true });
  const previews = await page.evaluate(() => window.T.useStore.getState().assets.map((asset) => String(asset.preview)));
  expect(previews.filter((url) => url.includes('/a-'))).toEqual([]);
  expect(await page.evaluate(() => window.T.buffered().filter((name) => name.startsWith('a-')))).toEqual([]);
});

test('going back to the start page stops a running load', async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const { T } = window;
    void T.fl.loadFromStorageSource(T.addSource('a', 3, { fetchFile: () => T.wait(1500) }));
    await T.wait(400);
    (await import('/src/utils/resetLandingView.js')).resetLandingView();
  });
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => window.T.v.currentMesh ?? null)).toBeNull();
  expect(await page.evaluate(() => window.T.useStore.getState().assets.length)).toBe(0);
});

test('a slide that cannot load says so and can be retried', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const { T } = window;
    T.offline = false;
    void T.fl.loadFromStorageSource(T.addSource('a', 9, { fetchFile: async () => { if (T.offline) throw new Error('offline'); } }));
  });
  await expectShown(page, 'a-00.ply');
  await page.evaluate(() => { window.T.offline = true; void window.T.fl.loadAssetByIndex(4); });

  const notice = page.getByRole('alert').filter({ hasText: 'Could not load' });
  await expect(notice).toBeVisible();
  await page.waitForTimeout(2500);
  await expect(page.locator('.loading-status-notice')).toHaveCount(0);

  await page.evaluate(() => { window.T.offline = false; });
  await notice.getByRole('button', { name: 'Try again' }).click();
  await expectShown(page, 'a-04.ply');
  await expect(notice).toHaveCount(0);
});

for (const when of ['idle', 'during a slide change']) {
  test(`losing the GPU ${when} recovers the picture`, async ({ page }) => {
    await open(page);
    await page.evaluate(() => { void window.T.fl.loadFromStorageSource(window.T.addSource('a', 5)); });
    await expectShown(page, 'a-00.ply');
    await page.waitForTimeout(1500);
    await page.evaluate(async (moving) => {
      const { T } = window;
      T.lostRenderer = T.v.renderer;
      if (moving) void T.fl.loadNextAsset();
      T.v.renderer.getContext().getExtension('WEBGL_lose_context').loseContext();
    }, when !== 'idle');
    await page.waitForFunction(() => window.T.v.renderer !== window.T.lostRenderer, null, { timeout: 15_000 });
    await expectShown(page, when === 'idle' ? 'a-00.ply' : 'a-01.ply');
    await expect.poll(() => page.evaluate(() => window.T.litPixels())).toBeGreaterThan(0.02);
  });
}

test('a GPU that comes back quickly still shows the picture', async ({ page }) => {
  await open(page);
  await page.evaluate(() => { void window.T.fl.loadFromStorageSource(window.T.addSource('a', 5)); });
  await expectShown(page, 'a-00.ply');
  await expect.poll(() => page.evaluate(() => window.T.litPixels())).toBeGreaterThan(0.02);
  await page.evaluate(async () => {
    const ext = window.T.v.renderer.getContext().getExtension('WEBGL_lose_context');
    ext.loseContext();
    await window.T.wait(300);
    ext.restoreContext();
  });
  await page.waitForTimeout(4000);
  await expectShown(page, 'a-00.ply');
  await expect.poll(() => page.evaluate(() => window.T.litPixels())).toBeGreaterThan(0.02);
});

test('making all previews does not keep every splat', async ({ page }) => {
  await open(page);
  await page.evaluate(() => { void window.T.fl.loadFromStorageSource(window.T.addSource('a', 8)); });
  await expectShown(page, 'a-00.ply');
  await page.waitForTimeout(1500);
  const result = await page.evaluate(async () => {
    const { T } = window;
    const { generateAllPreviews } = await import('/src/batchPreview.js');
    let most = 0;
    const timer = setInterval(() => { most = Math.max(most, T.sm.getSplatCache().size); }, 20);
    const { success } = await generateAllPreviews();
    clearInterval(timer);
    return { success, most, files: T.buffered().length };
  });
  expect(result.success).toBe(8);
  expect(result.most).toBeLessThanOrEqual(3);
  expect(result.files).toBeLessThanOrEqual(7);
});

test('an import link changes nothing until confirmed, and credentials are opt-in', async ({ page }) => {
  const bundle = {
    schemaVersion: 1, app: 'radia-gallery', data: {
      sources: [{ id: 'shared', type: 'public-url', name: 'Shared trip', config: { assetPaths: ['https://bundle.test/a.ply'] } }],
      cloudGpuSettings: { apiUrl: 'https://other.test/process', apiKey: 'fake' },
    },
  };
  await page.route('https://bundle.test/**', (route) => route.fulfill({
    headers: { 'access-control-allow-origin': '*' }, json: bundle,
  }));
  await page.addInitScript(() => localStorage.setItem('cloud-gpu-settings', JSON.stringify({ apiUrl: 'https://mine.test/process', apiKey: 'fake-mine' })));
  const saved = () => page.evaluate(async () => {
    const { loadAllSources } = await import('/src/storage/sourceManager.js');
    return {
      gpu: JSON.parse(localStorage.getItem('cloud-gpu-settings')).apiUrl,
      sources: (await loadAllSources()).map((source) => source.name),
    };
  });
  const link = `/?import=${encodeURIComponent('https://bundle.test/b.json')}`;

  await page.goto(link);
  await expect(page.getByText('Collection: Shared trip')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('checkbox', { name: /Cloud GPU/ })).not.toBeChecked();
  expect(await saved()).toEqual({ gpu: 'https://mine.test/process', sources: [] });
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(await saved()).toEqual({ gpu: 'https://mine.test/process', sources: [] });
  expect(page.url()).not.toContain('import=');

  await page.goto(link);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect.poll(saved).toEqual({ gpu: 'https://mine.test/process', sources: ['Shared trip'] });
});

test('offline copies belong to one collection', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { cache } = window.T;
    const manifest = (id, names, type = 'public-url') => cache.saveCollectionManifest({
      sourceId: id, sourceType: type, assets: names.map((name) => ({ name })),
    });
    const text = async (id, name) => {
      const file = await cache.loadCachedAssetFile(id, name);
      return file ? file.text() : null;
    };
    const legacy = (name, body) => new Promise((resolve, reject) => {
      const request = indexedDB.open('radia-gallery-asset-cache');
      request.onsuccess = () => {
        const db = request.result;
        const store = [...db.objectStoreNames].find((s) => db.transaction([s]).objectStore(s).keyPath === 'fileName');
        const tx = db.transaction([store], 'readwrite');
        tx.objectStore(store).put({ fileName: name, blob: new Blob([body]) });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = reject;
      };
    });

    await manifest('a', ['scene.ply', 'only-a.ply']);
    await manifest('b', ['scene.ply']);
    await manifest('app', ['mine.ply'], 'app-storage');
    await manifest('c', ['mine.ply']);
    await cache.saveCachedAssetBlob('a', 'scene.ply', new Blob(['A']));
    const out = { a: await text('a', 'scene.ply'), b: await text('b', 'scene.ply') };

    // Copies saved by older versions, by file name alone
    await legacy('only-a.ply', 'old A');
    await legacy('mine.ply', 'old app');
    out.legacyOwner = await text('a', 'only-a.ply');
    out.legacyApp = await text('app', 'mine.ply');
    out.legacyAmbiguous = await text('c', 'mine.ply');
    out.listA = [...await cache.listCachedAssetNames('a')].sort();
    await cache.deleteCachedAssetBlob('c', 'mine.ply');
    out.appAfterOtherDelete = await text('app', 'mine.ply');
    await cache.deleteCachedAssetBlob('a', 'only-a.ply');
    out.deleted = await text('a', 'only-a.ply');
    return out;
  });
  expect(result).toEqual({
    a: 'A', b: null, legacyOwner: 'old A', legacyApp: 'old app', legacyAmbiguous: null,
    listA: ['only-a.ply', 'scene.ply'], appAfterOtherDelete: 'old app', deleted: null,
  });
});

test('the embed page loads, buffers and advances', async ({ page }) => {
  await open(page);
  const splat = Buffer.from(await page.evaluate(async () => [...new Uint8Array(await window.T.makeSplat('x.ply').arrayBuffer())]));
  const headers = { 'access-control-allow-origin': '*' };
  const downloads = [];
  await page.route('https://embed.test/**', (route) => {
    const file = route.request().url().split('/').pop();
    if (file === 'manifest.json') {
      return route.fulfill({
        headers, json: { version: 1, name: 'Embed', assets: Array.from({ length: 9 }, (_, i) => ({ path: `e-${i}.ply` })) },
      });
    }
    if (route.request().method() === 'GET' && file.endsWith('.ply')) downloads.push(file);
    return route.fulfill({ headers, contentType: 'application/octet-stream', body: splat });
  });

  await page.goto(`/embed.html?autoplay=1&src=${encodeURIComponent('https://embed.test/manifest.json')}`);
  await page.waitForSelector('#viewer.has-mesh', { state: 'attached', timeout: 30_000 });
  await page.evaluate(installHelpers);
  await expectShown(page, 'e-0.ply');
  await expect.poll(() => [...downloads].sort()).toEqual([0, 1, 2, 3, 6, 7, 8].map((i) => `e-${i}.ply`));
  await page.evaluate(() => window.T.fl.loadNextAsset());
  await expectShown(page, 'e-1.ply');
  expect(downloads.filter((name) => name === 'e-1.ply')).toHaveLength(1);
});
