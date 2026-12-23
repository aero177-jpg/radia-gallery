/**
 * Buffer of downloaded splat files around the displayed one.
 *
 * Keeps up to `assetBufferSize` files on each side of the current asset, so moving
 * back and forth does not download again. These are the raw files only: splatManager
 * decides which few of them are decoded and on the GPU.
 */

import { getAssetList } from './assetManager.js';
import { useStore } from './store.js';

/** Stop downloading ahead past this total, so collections of huge scenes stay reasonable. */
const MAX_BUFFER_BYTES = 512 * 1024 * 1024;

/** These read from the device, so there is nothing to gain from fetching ahead. */
const LOCAL_SOURCE_TYPES = new Set(['local-folder', 'app-storage']);

const files = new Map();
const downloads = new Map();
let bufferEpoch = 0;
let prefetchRun = 0;
let lastCenterAssetId = null;

export const getAssetCacheKey = (asset) => asset?.cacheKey || asset?.baseAssetId || asset?.id;

const fetchFile = async (asset) => {
  if (asset._transientSource && asset._remoteAsset) {
    return asset._transientSource.fetchAssetFile(asset._remoteAsset);
  }
  if (asset.sourceId && asset._remoteAsset) {
    const { loadAssetFile } = await import('./storage/sourceAssetAdapter.js');
    return loadAssetFile(asset);
  }
  throw new Error('Asset has no file and no source');
};

/** Returns the asset's file from the buffer, a download in progress, or its source. */
export const getAssetFile = (asset) => {
  if (asset.file) return Promise.resolve(asset.file);

  const key = getAssetCacheKey(asset);
  if (files.has(key)) return Promise.resolve(files.get(key));
  if (downloads.has(key)) return downloads.get(key);

  const epoch = bufferEpoch;
  const download = fetchFile(asset)
    .then((file) => {
      if (file && epoch === bufferEpoch) files.set(key, file);
      if (file?.size) asset.size = file.size;
      return file;
    })
    .finally(() => {
      if (downloads.get(key) === download) downloads.delete(key);
    });
  downloads.set(key, download);
  return download;
};

/** Up to `count` different files in one direction. Keyframes of one scene share a file. */
const collectFiles = (assets, center, step, count, seen) => {
  const found = [];
  for (let i = 1; i < assets.length && found.length < count; i += 1) {
    const asset = assets[(center + step * i + assets.length * i) % assets.length];
    const key = getAssetCacheKey(asset);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(asset);
  }
  return found;
};

const bufferedBytes = () => {
  let total = 0;
  files.forEach((file) => { total += file.size || 0; });
  return total;
};

/** Move the buffer to `asset`: drop files outside it, then download the rest, next slides first. */
export const updateAssetBuffer = async (asset) => {
  const run = ++prefetchRun;
  const assets = getAssetList();
  const center = assets.findIndex((candidate) => candidate.id === asset?.id);
  if (center < 0) return;
  lastCenterAssetId = asset.id;

  const size = useStore.getState().assetBufferSize;
  const seen = new Set([getAssetCacheKey(asset)]);
  const wanted = [
    ...collectFiles(assets, center, 1, size, seen),
    ...collectFiles(assets, center, -1, size, seen),
  ];

  files.forEach((_, key) => {
    if (!seen.has(key)) files.delete(key);
  });

  // One at a time, so downloads do not compete with the slide the user is waiting for.
  for (const candidate of wanted) {
    if (candidate.file || LOCAL_SOURCE_TYPES.has(candidate.sourceType)) continue;
    if (files.has(getAssetCacheKey(candidate))) continue;
    if (bufferedBytes() + (candidate.size || 0) > MAX_BUFFER_BYTES) return;
    try {
      await getAssetFile(candidate);
    } catch {
      // Reported if the user actually opens it.
    }
    if (run !== prefetchRun) return;
  }
};

export const clearAssetBuffer = () => {
  bufferEpoch += 1;
  prefetchRun += 1;
  lastCenterAssetId = null;
  files.clear();
  downloads.clear();
};

/** The asset's file if it is already in memory. Does not download. */
export const getBufferedAssetFile = (asset) => asset?.file || files.get(getAssetCacheKey(asset)) || null;

export const getAssetBufferKeys = () => [...files.keys()];

useStore.subscribe((state) => state.assetBufferSize, () => {
  const asset = getAssetList().find((candidate) => candidate.id === lastCenterAssetId);
  if (asset) void updateAssetBuffer(asset);
});
