/**
  * File loader module.
 * Handles file loading, drag/drop, format detection, and asset management.
 * Works with Zustand store for state updates and Preact components for UI.
 */

import { getSupportedExtensions } from "./formats/index.js";
import { useStore } from "./store.js";
import { DEFAULT_AUTO_ORBIT_SETTINGS, normalizeAutoOrbitSettings } from './autoOrbitConfig.js';
import { beginAutoOrbitTransition, cancelAutoOrbit, endAutoOrbitTransition, scheduleAutoOrbit } from './autoOrbit.js';
import {
  scene,
  renderer,
  composer,
  camera,
  controls,
  spark,
  currentMesh,
  setCurrentMesh,
  setOriginalImageAspect,
  requestRender,
  updateDollyZoomBaselineFromCamera,
  THREE,
} from "./viewer.js";
import { applyPreviewBackground, crossFadePreviewBackground, fadeOutBackground, captureAndApplyBackground, clearBackground, hasBackgroundForPreview, cancelBackgroundTransition } from "./backgroundManager.js";
import { savePreviewBlob } from "./fileStorage.js";
import { clearAssetBuffer, updateAssetBuffer } from "./assetBuffer.js";
import {
  fitViewToMesh,
  applyMetadataCamera,
  clearMetadataCamera,
  saveHomeView,
  applyFocusDistanceOverride,
  animateCameraMutation,
} from "./cameraUtils.js";
import {
  loadCustomMetadataForAsset,
  applyCustomModelTransform,
  applyCameraPose,
  applyFullOrbitConstraints,
  restoreOrbitConstraints,
} from "./customMetadata.js";
import {
  slideOutAnimation,
  slideInAnimation,
  cancelResetAnimation,
  cancelContinuousZoomAnimation,
  cancelContinuousDollyZoomAnimation,
  cancelContinuousOrbitAnimation,
  cancelContinuousVerticalOrbitAnimation,
  clearContinuousHandoff,
} from "./cameraAnimations.js";
import { resolveSlideInOptions, resolveSlideOutOptions, computeSlideshowTimingExtension, createExtendedEaseIn, createExtendedEaseOut } from "./slideConfig.js";
import { resetSlideshowTimer, restartContinuousIfPlaying } from "./slideshowController.js";
import { isImmersiveModeActive, pauseImmersiveMode, resumeImmersiveMode } from "./immersiveMode.js";
import { applyIntrinsicsAspect, updateViewerAspectRatio, resize } from "./layout.js";
import { cleanupSlideTransitionState } from "./transitionUtils.js";
import { hydrateAssetPreviewFromStorage, replacePreviewUrl, formatBytes } from "./previewManager.js";
import { commitSlideshowTransition, shouldPauseSlideshowTransitionOnCommit } from "./slideshowTransitionState.js";

// Re-export layout helpers for existing callers
export { updateViewerAspectRatio, resize } from "./layout.js";

/** Navigation lock to prevent concurrent asset loads */
let isNavigationLocked = false;

/** Identifies the lock holder, so a cancelled navigation cannot release a newer one's lock. */
let navigationLockId = 0;

const lockNavigation = () => {
  isNavigationLocked = true;
  navigationLockId += 1;
  return navigationLockId;
};

const unlockNavigation = (lockId) => {
  if (lockId === navigationLockId) isNavigationLocked = false;
};

const forceUnlockNavigation = () => {
  isNavigationLocked = false;
  navigationLockId += 1;
};

/**
 * Callback invoked when a same-base view instance is navigated during VR.
 * Registered by vrMode on session start, cleared on session end.
 * Receives the new asset so vrMode can apply saved VR transforms.
 * @type {((asset: Object) => void) | null}
 */
let onVrViewInstanceNavigated = null;

/**
 * Register / clear the VR view-instance navigation callback.
 * @param {((asset: Object) => void) | null} cb
 */
export const setVrViewInstanceCallback = (cb) => {
  onVrViewInstanceNavigated = cb;
};

export const isNavigationLockedRef = () => isNavigationLocked;
export const setNavigationLocked = (locked) => {
  if (locked) lockNavigation();
  else forceUnlockNavigation();
};

export const cancelActiveSlideshowTransitionEffects = (options = {}) => {
  const preserveContinuousAnimations = options.preserveContinuousAnimations === true;

  cleanupSlideTransitionState();
  cancelResetAnimation();

  if (!preserveContinuousAnimations) {
    cancelContinuousZoomAnimation();
    cancelContinuousDollyZoomAnimation();
    cancelContinuousOrbitAnimation();
    cancelContinuousVerticalOrbitAnimation();
  }

  clearContinuousHandoff();
  cancelBackgroundTransition();

  forceUnlockNavigation();
  ++loadGeneration;

  const viewerEl = document.getElementById('viewer');
  if (viewerEl) {
    viewerEl.classList.remove('loading', 'slide-out', 'slide-in');
  }

  const store = getStoreState();
  store.setIsLoading(false);
  requestRender();
};

/**
 * Generation counter for loadSplatFile.  Incremented each time a new load
 * begins so that stale/concurrent loads can detect they've been superseded
 * and bail out early instead of corrupting camera state.
 */
let loadGeneration = 0;

/** Identifies the asset list being opened, so a slower earlier collection cannot replace it. */
let assetListGeneration = 0;

/** Call before replacing or clearing the asset list. Stops everything working on the old one. */
export const beginAssetListChange = () => {
  cancelActiveSlideshowTransitionEffects();
  clearAssetBuffer();
  getStoreState().setLoadError(null);
  assetListGeneration += 1;
  return assetListGeneration;
};

/** Show an asset's preview in the gallery, if the asset is still in the open list. */
const publishAssetPreview = (asset) => {
  const index = getAssetList().indexOf(asset);
  if (index >= 0) getStoreState().updateAssetPreview(index, asset.preview);
};

/** Track if this is the very first asset load (no previous mesh) */
let hasLoadedFirstAsset = false;

import {
  setAssetList as setAssetListManager,
  getAssetList,
  getCurrentAssetIndex,
  setCurrentAssetIndex as setCurrentAssetIndexManager,
  getAssetByIndex,
  onPreviewGenerated,
  hasMultipleAssets,
  getAssetCount,
  nextAsset,
  prevAsset,
  captureCurrentAssetPreview,
  addAssets,
} from "./assetManager.js";
import {
  activateSplatEntry,
  ensureSplatEntry,
  retainOnlySplats,
  resetSplatManager,
  isSplatCached,
  getSplatCache,
} from "./splatManager.js";

/** Debug: ?nofade disables the opacity fade between slides */
const noFade = new URLSearchParams(window.location.search).has('nofade');

/** Warmup frames for renderer stabilization (fresh load) */
const WARMUP_FRAMES = 120;

/** Reduced warmup frames for preloaded/cached splats */
const WARMUP_FRAMES_CACHED = 15;

/** Frame at which to capture background */
const BG_CAPTURE_FRAME = 90;

/** Frame at which to capture preview thumbnail */
const PREVIEW_CAPTURE_FRAME = 60;

/** Frame at which to capture for cached splats */
const PREVIEW_CAPTURE_FRAME_CACHED = 10;

/** Debug helper: force camera far out to inspect backgrounds */
let debugForceZoomOut = false; // toggled via DebugSettings
const DEBUG_ZOOM_MULTIPLIER = 6; // how much farther to push camera back

/** Accesses Zustand store state */
const getStoreState = () => useStore.getState();

/** Supported file extensions for display */
const supportedExtensions = getSupportedExtensions();
const supportedExtensionsText = supportedExtensions.join(", ");

const VALID_FILE_SLIDE_TYPES = new Set(['horizontal', 'vertical', 'zoom', 'fade', 'default']);
const VALID_TRANSITION_RANGE_KEYS = new Set(['small', 'medium', 'large', 'default']);
const NON_CONTINUOUS_RANGE_MULTIPLIER_BY_KEY = {
  small: 0.75,
  medium: 1,
  large: 1.25,
};
const DEFAULT_FILE_CUSTOM_ANIMATION = {
  slideType: 'default',
  transitionRange: 'default',
  zoomProfile: 'default',
  dollyZoom: false,
  autoOrbit: normalizeAutoOrbitSettings(),
};
const DEFAULT_FILE_ANNOTATION = '';

export const normalizeFileCustomAnimationSettings = (customAnimationSettings) => {
  const slideType = VALID_FILE_SLIDE_TYPES.has(customAnimationSettings?.slideType)
    ? customAnimationSettings.slideType
    : 'default';
  const transitionRange = VALID_TRANSITION_RANGE_KEYS.has(customAnimationSettings?.transitionRange)
    ? customAnimationSettings.transitionRange
    : 'default';
  const zoomProfile = typeof customAnimationSettings?.zoomProfile === 'string'
    ? customAnimationSettings.zoomProfile
    : 'default';
  const dollyZoom = customAnimationSettings?.dollyZoom === true;
  const autoOrbit = normalizeAutoOrbitSettings(customAnimationSettings?.autoOrbit);

  return {
    slideType,
    transitionRange,
    zoomProfile,
    dollyZoom,
    autoOrbit,
  };
};

export const normalizeFileAnnotation = (annotation) => {
  return typeof annotation === 'string' ? annotation : '';
};

const resolvePerFileSlideType = (store, customAnimationSettings) => {
  const normalized = normalizeFileCustomAnimationSettings(customAnimationSettings);
  if (normalized.slideType !== 'default') {
    return normalized.slideType;
  }
  return store.slideMode ?? 'horizontal';
};

const applyTransitionRangeToAmount = (mode, amount, transitionRangeKey) => {
  if (!Number.isFinite(amount)) return amount;
  if (mode === 'fade' || mode?.startsWith('continuous-')) return amount;
  const multiplier = NON_CONTINUOUS_RANGE_MULTIPLIER_BY_KEY[transitionRangeKey];
  if (!Number.isFinite(multiplier)) return amount;
  return amount * multiplier;
};

const resolveSlideAmountWithPerFileRange = (mode, preset, transitionRangeKey, phase = 'in') => {
  if (transitionRangeKey === 'default') return undefined;
  const options = phase === 'out'
    ? resolveSlideOutOptions(mode, { preset })
    : resolveSlideInOptions(mode, { preset });
  const amount = applyTransitionRangeToAmount(mode, options.amount, transitionRangeKey);
  return Number.isFinite(amount) ? amount : undefined;
};

const isFile = (value) => (typeof File !== "undefined" && value instanceof File)
  || Boolean(value && typeof value.name === 'string' && typeof value.arrayBuffer === 'function');

const makeAdHocAssetId = (file) =>
  `adhoc-${file?.name ?? "asset"}-${file?.size ?? 0}-${file?.lastModified ?? Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`;

const normalizeAssetCandidate = (candidate) => {
  if (!candidate) return null;
  if (candidate.file && isFile(candidate.file)) {
    if (!candidate.id) {
      candidate.id = makeAdHocAssetId(candidate.file);
    }
    if (!candidate.name) {
      candidate.name = candidate.file.name ?? "Untitled";
    }
    return candidate;
  }
  // Storage source asset - file will be loaded lazily
  if (candidate.sourceId && candidate._remoteAsset) {
    if (!candidate.id) {
      candidate.id = `source-${candidate.sourceId}-${Date.now()}`;
    }
    return candidate;
  }
  if (isFile(candidate)) {
    return {
      id: makeAdHocAssetId(candidate),
      file: candidate,
      name: candidate.name ?? "Untitled",
      preview: null,
      previewSource: null,
      loaded: false,
    };
  }
  return null;
};

const getBaseAssetId = (asset) => asset?.baseAssetId || asset?.id;
export { getBaseAssetId };
const getBaseAssetName = (asset) => asset?.baseAssetName || asset?.name;
export { getBaseAssetName };
const isViewInstanceAsset = (asset) => Boolean(asset?.isViewInstance && asset?.baseAssetId && asset?.viewId);
const makeViewInstanceAssetId = (baseAssetId, viewId) => `${baseAssetId}::view::${viewId}`;
const makePreviewStorageKey = (assetName, viewId) => `${assetName}::${viewId}`;

const getViewDisplayName = (assetName, view, order) => {
  const viewName = typeof view?.name === 'string' && view.name.trim() ? view.name.trim() : `View ${order + 1}`;
  return `${assetName} · ${viewName}`;
};

const aspectRatioToKey = (ratio) => {
  if (!ratio || ratio === null) return 'full';
  const tolerance = 0.01;
  if (Math.abs(ratio - 1) < tolerance) return '1:1';
  if (Math.abs(ratio - 16 / 9) < tolerance) return '16:9';
  if (Math.abs(ratio - 9 / 16) < tolerance) return '9:16';
  if (Math.abs(ratio - 4 / 3) < tolerance) return '4:3';
  if (Math.abs(ratio - 3 / 4) < tolerance) return '3:4';
  return 'full';
};

const buildViewInstanceAsset = (baseAsset, view, order) => {
  const baseId = getBaseAssetId(baseAsset);
  const baseName = getBaseAssetName(baseAsset);
  return {
    ...baseAsset,
    id: makeViewInstanceAssetId(baseId, view.id),
    isViewInstance: true,
    baseAssetId: baseId,
    baseAssetName: baseName,
    viewId: view.id,
    groupOrder: order,
    displayName: getViewDisplayName(baseName, view, order),
    previewStorageKey: makePreviewStorageKey(baseName, view.id),
    cacheKey: baseId,
    loaded: false,
    // Clear inherited preview so hydrateAssetPreviewFromStorage can load the
    // correct per-view preview from IndexedDB instead of reusing the base's.
    preview: null,
    previewSource: null,
    previewMeta: null,
  };
};

const ensureBaseAssetViewFields = (asset, view, order = 0) => {
  if (!asset) return;
  const baseName = getBaseAssetName(asset);
  asset.isViewInstance = false;
  asset.baseAssetId = getBaseAssetId(asset);
  asset.baseAssetName = baseName;
  asset.viewId = view?.id || null;
  asset.groupOrder = order;
  asset.displayName = view
    ? getViewDisplayName(baseName, view, order)
    : baseName;
  asset.previewStorageKey = view?.id
    ? makePreviewStorageKey(baseName, view.id)
    : baseName;
  asset.cacheKey = asset.baseAssetId;
};

const findBaseAssetIndex = (assets, baseAssetId) => assets.findIndex(
  (item) => !item?.isViewInstance && getBaseAssetId(item) === baseAssetId,
);

const removeViewInstancesForBase = (assets, baseAssetId) => {
  for (let i = assets.length - 1; i >= 0; i--) {
    const item = assets[i];
    if (item?.isViewInstance && item.baseAssetId === baseAssetId) {
      assets.splice(i, 1);
    }
  }
};

const syncAssetViewInstances = async ({ store, currentAsset, views }) => {
  if (!store || !currentAsset) return;
  const assets = getAssetList();
  if (!assets?.length) return;

  const baseAssetId = getBaseAssetId(currentAsset);
  const baseIndex = findBaseAssetIndex(assets, baseAssetId);
  if (baseIndex < 0) return;

  const baseAsset = assets[baseIndex];
  const normalizedViews = Array.isArray(views) ? views : [];

  // Fast-path: if view instances already match the expected view IDs, skip the
  // expensive destroy-and-rebuild cycle that re-fetches all previews from
  // IndexedDB on every view navigation.
  const existingProxies = assets.filter(
    (a) => a?.isViewInstance && a.baseAssetId === baseAssetId,
  );
  const expectedViewInstanceIds = normalizedViews.slice(1).map((v) => v.id);
  const proxiesMatch =
    existingProxies.length === expectedViewInstanceIds.length &&
    existingProxies.every((p, i) => p.viewId === expectedViewInstanceIds[i]);

  if (proxiesMatch) {
    // Ensure base asset view fields are up to date (cheap, no async)
    const firstView = normalizedViews[0] || null;
    ensureBaseAssetViewFields(baseAsset, firstView, 0);
    return;
  }

  removeViewInstancesForBase(assets, baseAssetId);

  const firstView = normalizedViews[0] || null;
  const prevKey = baseAsset.previewStorageKey;
  ensureBaseAssetViewFields(baseAsset, firstView, 0);

  // Re-hydrate base asset preview if the storage key changed (e.g. from raw
  // filename to a view-specific key after metadata was loaded).
  if (baseAsset.previewStorageKey && baseAsset.previewStorageKey !== prevKey) {
    const oldPreview = baseAsset.preview;
    baseAsset.preview = null; // clear so hydrateAssetPreviewFromStorage can run
    const hydrated = await hydrateAssetPreviewFromStorage(baseAsset);
    if (!hydrated && oldPreview) {
      baseAsset.preview = oldPreview; // keep fallback if nothing found
    }
  }

  const viewInstanceAssets = normalizedViews
    .slice(1)
    .map((view, idx) => buildViewInstanceAsset(baseAsset, view, idx + 1));

  for (const viewInstance of viewInstanceAssets) {
    // eslint-disable-next-line no-await-in-loop
    await hydrateAssetPreviewFromStorage(viewInstance);
  }

  if (viewInstanceAssets.length > 0) {
    assets.splice(baseIndex + 1, 0, ...viewInstanceAssets);
  }

  store.setAssets([...assets]);
};

const syncViewInstancesForAssetList = async (store, { onlyBaseIds } = {}) => {
  if (!store) return;

  const baseIdFilter = Array.isArray(onlyBaseIds) && onlyBaseIds.length > 0
    ? new Set(onlyBaseIds)
    : null;

  const baseAssets = getAssetList().filter((asset) => !asset?.isViewInstance);

  for (const asset of baseAssets) {
    const baseAssetId = getBaseAssetId(asset);
    if (baseIdFilter && !baseIdFilter.has(baseAssetId)) continue;

    const assetName = getBaseAssetName(asset);
    if (!assetName) continue;

    try {
      // eslint-disable-next-line no-await-in-loop
      const metadata = await loadCustomMetadataForAsset(assetName);
      const views = metadata?.views ?? [];
      if (!views.length) continue;
      // eslint-disable-next-line no-await-in-loop
      await syncAssetViewInstances({ store, currentAsset: asset, views });
    } catch (err) {
      console.warn(`[FileLoader] Failed to sync view instances for ${assetName}:`, err);
    }
  }
};

export const resolveAssetView = async (asset) => {
  const assetName = getBaseAssetName(asset);
  if (!assetName) return { metadata: null, views: [], selectedView: null };
  const metadata = asset?._embedFileSettings?.customMetadata || await loadCustomMetadataForAsset(assetName);
  const views = metadata?.views ?? [];
  let selectedView = null;
  if (views.length > 0) {
    if (asset?.isViewInstance && asset?.viewId) {
      selectedView = views.find((view) => view.id === asset.viewId) || null;
    } else {
      // Base asset should always represent the first saved custom view.
      selectedView = views[0] || null;
    }

    if (!selectedView) {
      selectedView = views.find((view) => view.id === metadata?.activeViewId) || views[0];
    }
  }

  return { metadata, views, selectedView };
};

const getSlideModeForStore = (store, { slideDirection, customAnimationSettings } = {}) => {
  const immersiveActive = isImmersiveModeActive();
  const forceFadeForNonSequential = !slideDirection;
  const normalizedCustomAnimation = normalizeFileCustomAnimationSettings(customAnimationSettings);
  const baseSlideMode = resolvePerFileSlideType(store, normalizedCustomAnimation);
  const perFileDollyZoom = normalizedCustomAnimation.dollyZoom;
  const shouldUseContinuous = store.slideshowPlaying && store.slideshowContinuousMode && baseSlideMode !== 'fade';
  const resolvedSlideMode = shouldUseContinuous
    ? (baseSlideMode === 'horizontal'
      ? 'continuous-orbit'
      : baseSlideMode === 'vertical'
        ? 'continuous-orbit-vertical'
        : baseSlideMode === 'zoom'
          ? (perFileDollyZoom ? 'continuous-dolly-zoom' : 'continuous-zoom')
          : baseSlideMode)
    : (baseSlideMode === 'zoom' && perFileDollyZoom)
      ? 'dolly-zoom'
      : baseSlideMode;

  return {
    immersiveActive,
    baseSlideMode,
    transitionRange: normalizedCustomAnimation.transitionRange,
    slideMode: forceFadeForNonSequential ? 'fade' : resolvedSlideMode,
  };
};

const collectNeighborAssets = (assets, centerIndex) => {
  if (!assets || assets.length === 0) return [];
  const n = assets.length;
  const indices = [];

  if (centerIndex >= 0 && centerIndex < n) {
    // Use circular indices so neighbors wrap around the list (important for seamless looping)
    const prev = (centerIndex - 1 + n) % n;
    const next = (centerIndex + 1) % n;
    indices.push(centerIndex, prev, next);
  } else {
    indices.push(0);
  }

  const seen = new Set();
  const results = [];
  for (const idx of indices) {
    const asset = assets[idx];
    const cacheKey = asset?.cacheKey || getBaseAssetId(asset) || asset?.id;
    if (!asset || seen.has(cacheKey)) continue;
    seen.add(cacheKey);
    results.push(asset);
  }
  return results;
};

const syncStoredAnimationSettings = async (animationSettings, wasImmersiveModeActive, store) => {
  if (!animationSettings) return;
  const { enabled, intensity, direction } = animationSettings;
  store.setAnimationEnabled(enabled);
  store.setAnimationIntensity(intensity);
  store.setAnimationDirection(direction);

  if (wasImmersiveModeActive) return;

  try {
    const {
      setLoadAnimationEnabled,
      setLoadAnimationIntensity,
      setLoadAnimationDirection,
    } = await import("./customAnimations.js");
    setLoadAnimationEnabled(enabled);
    setLoadAnimationIntensity(intensity);
    setLoadAnimationDirection(direction);
  } catch (err) {
    console.warn("Failed to sync animation module", err);
  }
};

/**
 * Resolves the effective custom animation for an asset, checking per-view
 * overrides first, then falling back to the base file's custom animation.
 * @param {Object} storedSettings - The file's storedSettings from the splat cache
 * @param {Object} asset - The current asset (may have a viewId for view instances)
 * @returns {Object|null}
 */
const resolveEffectiveCustomAnimation = (storedSettings, asset) => {
  const viewId = asset?.viewId;
  if (viewId && storedSettings?.viewCustomAnimations?.[viewId]) {
    return storedSettings.viewCustomAnimations[viewId];
  }
  return storedSettings?.customAnimation ?? null;
};

const resolveEffectiveAutoOrbitSettings = (storedSettings, asset) => {
  const viewId = asset?.viewId;
  const viewAutoOrbit = viewId
    ? storedSettings?.viewCustomAnimations?.[viewId]?.autoOrbit
    : null;
  const baseAutoOrbit = storedSettings?.autoOrbit
    || storedSettings?.customAnimation?.autoOrbit
    || viewAutoOrbit
    || DEFAULT_AUTO_ORBIT_SETTINGS;
  const normalizedBase = normalizeAutoOrbitSettings(baseAutoOrbit);

  return normalizeAutoOrbitSettings({
    ...normalizedBase,
    ...(viewAutoOrbit || {}),
    enabled: normalizedBase.enabled,
  });
};

/**
 * Resolves the effective custom VR view for an asset, checking per-view
 * overrides first, then falling back to the base file's customVrView.
 * @param {Object} storedSettings - The file's storedSettings from the splat cache
 * @param {Object} asset - The current asset (may have a viewId for view instances)
 * @returns {Object|null} {position, quaternion, vrModelScale} or null
 */
export const resolveEffectiveCustomVrView = (storedSettings, asset) => {
  const viewId = asset?.viewId;
  if (viewId && storedSettings?.viewCustomVrViews?.[viewId]) {
    return storedSettings.viewCustomVrViews[viewId];
  }
  return storedSettings?.customVrView ?? null;
};

export const hasSavedVrViewForAsset = (asset) => {
  if (!asset) return false;
  const cacheKey = asset.cacheKey || getBaseAssetId(asset) || asset.id;
  const entry = getSplatCache().get(cacheKey);
  return Boolean(resolveEffectiveCustomVrView(entry?.storedSettings, asset));
};

export const hasSavedVrNearClipOverrideForAsset = (asset) => {
  if (!asset) return false;
  const cacheKey = asset.cacheKey || getBaseAssetId(asset) || asset.id;
  const entry = getSplatCache().get(cacheKey);
  return Number.isFinite(entry?.storedSettings?.vrNearClip);
};

export const hasSavedVrFarClipOverrideForAsset = (asset) => {
  if (!asset) return false;
  const cacheKey = asset.cacheKey || getBaseAssetId(asset) || asset.id;
  const entry = getSplatCache().get(cacheKey);
  return Number.isFinite(entry?.storedSettings?.vrFarClip);
};

export const hasSavedVrPivotOverrideForAsset = (asset) => {
  if (!asset) return false;
  const cacheKey = asset.cacheKey || getBaseAssetId(asset) || asset.id;
  const entry = getSplatCache().get(cacheKey);
  return Array.isArray(entry?.storedSettings?.vrPivotLocalPoint)
    && entry.storedSettings.vrPivotLocalPoint.length === 3;
};

const syncStoredCustomAnimationSettings = (customAnimationSettings, store, autoOrbitSettings) => {
  const normalized = normalizeFileCustomAnimationSettings(customAnimationSettings);
  store.setFileCustomAnimation({
    ...DEFAULT_FILE_CUSTOM_ANIMATION,
    ...normalized,
    autoOrbit: normalizeAutoOrbitSettings(autoOrbitSettings ?? normalized.autoOrbit),
  });
};

const syncStoredAnnotation = (annotation, store) => {
  const normalized = normalizeFileAnnotation(annotation);
  store.setAnnotation(typeof normalized === 'string' ? normalized : DEFAULT_FILE_ANNOTATION);
};

const refreshSparkForCurrentView = async (reason = 'unspecified', { waitForIdle = false } = {}) => {
  if (!spark?.update || !camera) return;

  camera?.updateMatrix?.();
  camera?.updateMatrixWorld?.(true);

  // GPU recovery replaces `spark` while this waits.
  const target = spark;
  const restoreAutoUpdate = waitForIdle ? target.autoUpdate : null;
  if (waitForIdle) {
    target.autoUpdate = false;
  }

  try {
    while (waitForIdle && target.sorting && target === spark) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    if (target !== spark) return;
    await target.update({ scene, camera });
  } catch (error) {
    console.warn(`[fileLoader] Spark update failed (${reason})`, error);
  } finally {
    if (waitForIdle) {
      target.autoUpdate = restoreAutoUpdate;
    }
  }
};


const applyDebugZoomOut = () => {
  if (!debugForceZoomOut) return;
  if (!camera || !controls) return;
  const dir = camera.position.clone().sub(controls.target);
  const dist = dir.length();
  if (dist <= 0) return;
  dir.normalize().multiplyScalar(dist * DEBUG_ZOOM_MULTIPLIER);
  camera.position.copy(controls.target.clone().add(dir));
  camera.updateProjectionMatrix();
  requestRender();
};

/** Enable or disable debug zoom-out mode */
const setDebugForceZoomOut = (enabled) => {
  debugForceZoomOut = Boolean(enabled);
};

/**
 * Loads and displays a 3DGS splat file.
 * Handles format detection, camera metadata parsing, mesh creation,
 * and post-load effects (animation, preview capture, background).
 * 
 * @param {Object|File} assetOrFile - Asset descriptor or File object to load
 * @param {Object} options - Load options
 * @param {string} options.slideDirection - 'next' or 'prev' for slide transition
 * @param {Object} [options.outgoingCustomAnimationSettings] - Optional per-file overrides for the outgoing/current slide
 * @param {boolean} [options.replayEntranceOnly] - Skip the outgoing phase and replay only the entrance animation
 */
export const loadSplatFile = async (assetOrFile, options = {}) => {
  const viewerEl = document.getElementById('viewer');
  if (!viewerEl) return;

  const asset = normalizeAssetCandidate(assetOrFile);
  // Allow assets with file OR storage source (file loaded lazily)
  if (!asset) return;
  const hasFileOrSource = asset.file || (asset.sourceId && asset._remoteAsset);
  if (!hasFileOrSource) return;

  cancelAutoOrbit();

  // Stamp a generation so we can detect when a newer load has superseded this one
  const thisGeneration = ++loadGeneration;
  getStoreState().setLoadError(null);

  if (!asset.skipStoredPreviewHydration) {
    await hydrateAssetPreviewFromStorage(asset);
  }

  // Bail out if a newer load started while we awaited preview hydration
  if (loadGeneration !== thisGeneration) return;

  // Cancel any in-flight slide transitions before starting a new load
  // This prevents race conditions where previous animation state corrupts the new load
  cleanupSlideTransitionState();

  const store = getStoreState();
  const { slideDirection, outgoingCustomAnimationSettings, slideshowTransitionId, replayEntranceOnly = false } = options;
  const shouldPauseTransitionLanding = () => slideshowTransitionId != null
    && shouldPauseSlideshowTransitionOnCommit(slideshowTransitionId);
  const forceFadeForNonSequential = !slideDirection;
  const isFirstLoad = !hasLoadedFirstAsset; // Detect first asset load before any mesh exists
  const wasAlreadyCached = isSplatCached(asset);
  const activeCacheKey = asset.cacheKey || getBaseAssetId(asset) || asset.id;
  const incomingCustomAnimation = resolveEffectiveCustomAnimation(
    getSplatCache().get(activeCacheKey)?.storedSettings,
    asset,
  );
  const outgoingCustomAnimation = outgoingCustomAnimationSettings ?? store.fileCustomAnimation;
  const {
    immersiveActive,
    slideMode: outgoingSlideMode,
    transitionRange: outgoingTransitionRange,
  } = getSlideModeForStore(store, { slideDirection, customAnimationSettings: outgoingCustomAnimation });

  // For first load, immediately hide content to prevent flash before fade-in
  // This must happen BEFORE any async work that might cause a render
  // Skip when initial-collection-empty is already keeping the viewer hidden
  // (that class removal will be the sole fade-in for direct URL loads)
  const initialCollectionHidden = viewerEl.classList.contains('initial-collection-empty');
  if (isFirstLoad && !noFade && !initialCollectionHidden) {
    viewerEl.classList.add('slide-out');
  }

  if (!wasAlreadyCached) {
    viewerEl.classList.add("loading");
    store.setIsLoading(true);
    store.setStatus("Preparing splat...");
  }

  let lastProgressAt = 0;
  let lastProgressStage = null;

  // Preload entry early (reused later to avoid duplicate loads)
  const entryPromise = ensureSplatEntry(asset, {
    onProgress: (progress) => {
      if (loadGeneration !== thisGeneration) return;

      const now = performance.now();
      const stageChanged = progress.stage !== lastProgressStage;
      const completed = Number.isFinite(progress.total) && progress.total > 0 && progress.loaded >= progress.total;
      if (!stageChanged && !completed && now - lastProgressAt < 100) return;

      lastProgressAt = now;
      lastProgressStage = progress.stage;
      store.setLoadingProgress(progress);
    },
  });
  let aspectApplied = false;
  
  // For transitions (slides or random asset clicks), start fade/slide-out and entry prep in parallel
  const transitionDirection = slideDirection ?? 'next';
  const shouldRunTransition = currentMesh && (slideDirection || forceFadeForNonSequential);

  // Non-continuous slideshow: steal a fraction of hold time to stretch slide
  // animations, adding perceived motion without requiring continuous mode.
  const isNonContinuousSlideshow = store.slideshowPlaying && !store.slideshowContinuousMode;
  const slideshowTimingExt = isNonContinuousSlideshow
    ? computeSlideshowTimingExtension(store.slideshowDuration ?? 3)
    : { extensionMs: 0, adjustedHoldMs: 0 };

  let preloadedEntry = null;
  if (shouldRunTransition) {
    const prepPromise = entryPromise.catch((err) => {
      console.warn('Failed to preload during transition:', err);
      return null;
    });

    if (replayEntranceOnly) {
      const entry = await prepPromise;

      // Bail out if a newer load superseded this one while we were preloading
      if (loadGeneration !== thisGeneration) return;

      if (entry) {
        applyIntrinsicsAspect(entry);
        aspectApplied = true;
      }
      preloadedEntry = entry;
    } else {
      const slideOutAmount = resolveSlideAmountWithPerFileRange(
        outgoingSlideMode,
        'transition',
        outgoingTransitionRange,
        'out',
      );
      const slideOutOpts = {
        mode: outgoingSlideMode,
        preset: 'transition',
        amount: slideOutAmount,
      };
      if (slideshowTimingExt.extensionMs > 0) {
        const base = resolveSlideOutOptions(outgoingSlideMode, { preset: 'transition' });
        const extDuration = base.duration + slideshowTimingExt.extensionMs;
        slideOutOpts.duration = extDuration;
        slideOutOpts.ease = createExtendedEaseIn(base.duration, extDuration);
        // Push fadeDelay so fade aligns with the rush phase, not the drift.
        slideOutOpts.fadeDelay = Math.min(0.85, 1 - (base.duration * 0.35) / extDuration);
      }
      const slideOutPromise = slideOutAnimation(transitionDirection, slideOutOpts);
      const [, entry] = await Promise.all([slideOutPromise, prepPromise]);

      // Bail out if a newer load superseded this one while we were transitioning
      if (loadGeneration !== thisGeneration) return;

      if (entry) {
        applyIntrinsicsAspect(entry);
        aspectApplied = true;
      }
      preloadedEntry = entry;
    }
  }
  
  store.setFileInfo({ name: asset.name });
  cancelAutoOrbit();

  const wasImmersiveModeActive = immersiveActive;
  if (wasImmersiveModeActive) {
    pauseImmersiveMode();
  }

  const start = performance.now();

  try {
    // Only clear background if not cached (avoid flash)
    if (!wasAlreadyCached && !asset.preview) {
      clearBackground();
      const pageEl = document.querySelector(".page");
      if (pageEl) {
        pageEl.classList.remove("has-glow");
      }
    }

    const assetList = getAssetList();
    const assetIndex = assetList.findIndex((a) => a.id === asset.id);
    const neighborAssets = assetIndex >= 0
      ? collectNeighborAssets(assetList, assetIndex)
      : [asset];

    let entry = preloadedEntry; // Use preloaded if available
    if (!entry) {
      try {
        entry = await entryPromise;

        // Bail out if a newer load or another collection superseded this one
        if (loadGeneration !== thisGeneration) return;

        // Toggle visibility now that the entry is loaded
        if (entry) {
          if (!aspectApplied) {
            applyIntrinsicsAspect(entry);
            aspectApplied = true;
          }

          // Pre-apply CV→GL coordinate flip BEFORE the mesh becomes visible
          // and before Spark processes the scene.  This prevents a timing
          // window where Spark generates its splat accumulator with the
          // un-flipped mesh transform while the camera is later positioned
          // for the flipped mesh – which caused an intermittent "flipped
          // camera" on first load.  The flip decision only depends on
          // whether the file has bundled intrinsics, which is already known.
          // Scale will be applied (or re-applied) after resolveAssetView.
          const earlyFlip = !entry.cameraMetadata?.intrinsics;
          if (earlyFlip) {
            applyCustomModelTransform(entry.mesh, {
              applyCoordinateFlip: true,
              modelScale: 1,
            });
          }

          const cache = getSplatCache();
          cache.forEach((cached, id) => {
            cached.mesh.visible = id === activeCacheKey && !store.vrSessionActive;
          });
          requestRender();
        }
      } catch (error) {
        if (loadGeneration !== thisGeneration) return;
        if (error?.code === "UNSUPPORTED_FORMAT") {
          store.setStatus(`Only ${supportedExtensionsText} 3DGS files are supported`);
          viewerEl.classList.remove("loading");
          store.setIsLoading(false);
          if (wasImmersiveModeActive) {
            resumeImmersiveMode();
          }
          return;
        }
        throw error;
      }
    } else {
      // Activate the preloaded entry – apply early flip here too so Spark
      // never sees the un-flipped mesh.
      const earlyFlip = !entry.cameraMetadata?.intrinsics;
      if (earlyFlip) {
        applyCustomModelTransform(entry.mesh, {
          applyCoordinateFlip: true,
          modelScale: 1,
        });
      }

      const cache = getSplatCache();
      cache.forEach((cached, id) => {
        cached.mesh.visible = id === activeCacheKey && !store.vrSessionActive;
      });
      requestRender(); // Immediately render the new mesh
    }

    if (!entry) {
      throw new Error("Unable to activate splat entry");
    }

    setCurrentMesh(entry.mesh);
    if (slideshowTransitionId != null) {
      commitSlideshowTransition(slideshowTransitionId, { phase: 'asset-activated' });
    }
    viewerEl.classList.add("has-mesh");
    if (!shouldRunTransition) {
      refreshSparkForCurrentView('asset activation');
    }

    const neighborIds = new Set(neighborAssets.map((neighbor) => neighbor.cacheKey || getBaseAssetId(neighbor) || neighbor.id));
    retainOnlySplats(neighborIds);
    
    // Preload neighbors in background without awaiting
    neighborAssets
      .filter((neighbor) => (neighbor.cacheKey || getBaseAssetId(neighbor) || neighbor.id) !== activeCacheKey)
      .forEach((neighbor) => {
        ensureSplatEntry(neighbor)
          .then(() => refreshSparkForCurrentView('neighbor preload'))
          .catch((err) => {
            console.warn(`[SplatManager] Failed to preload ${neighbor.name}:`, err);
          });
      });
    void updateAssetBuffer(asset);

    const { cameraMetadata, storedSettings, focusDistanceOverride, formatLabel } = entry;
    const { metadata: customMetadata, views: customViews, selectedView } = await resolveAssetView(asset);

    // Bail out if a newer load superseded this one while resolving views
    if (loadGeneration !== thisGeneration) return;

    const hasCustomMetadata = Boolean(selectedView?.cameraPose);

    if (!cameraMetadata?.intrinsics) {
      await syncAssetViewInstances({
        store,
        currentAsset: asset,
        views: customViews,
      });
      if (loadGeneration !== thisGeneration) return;
    }

    // For non-ML Sharp splats, always apply CV→GL coordinate flip
    // This is the same transform ML Sharp files get automatically
    const shouldApplyFlip = !cameraMetadata?.intrinsics;
    const modelOverrides = {
      applyCoordinateFlip: shouldApplyFlip,
      modelScale: selectedView?.model?.modelScale ?? 1,
      baseOrientation: selectedView?.model?.baseOrientation,
      modelRotation: selectedView?.model?.modelRotation,
    };

    if (shouldApplyFlip || hasCustomMetadata) {
      applyCustomModelTransform(entry.mesh, modelOverrides);
      if (!shouldRunTransition) {
        refreshSparkForCurrentView('model transform');
      }
    }

    store.setCustomModelScale(modelOverrides.modelScale);
    store.setCustomBaseOrientation(modelOverrides.baseOrientation ?? 'y-down');
    store.setCustomModelRotation(modelOverrides.modelRotation ?? { x: 0, y: 0, z: 0 });

    const metadataMissing = !cameraMetadata?.intrinsics && customViews.length === 0;
    store.setIsCustomModel(!cameraMetadata?.intrinsics);
    store.setCameraMovementSpeed(customMetadata?.cameraMovementSpeed ?? 'default');
    store.setMetadataMissing(metadataMissing);
    store.setCustomMetadataAvailable(customViews.length > 0);
    // Only change controls visibility when opening (metadata missing) or when
    // the editor isn't already open (avoids flash during save-as-new-view).
    if (metadataMissing || !store.customMetadataControlsVisible) {
      store.setCustomMetadataControlsVisible(metadataMissing);
    }

    // Auto-open side panel when metadata is missing so user sees the editor
    if (metadataMissing) {
      setTimeout(() => {
        const s = getStoreState();
        s.setCameraSettingsExpanded(true);
        s.setPanelOpen(true);
      }, 500);
    }

    const shouldDisableOrbitLimits = metadataMissing || hasCustomMetadata || store.slideshowPlaying;
    if (shouldDisableOrbitLimits) {
      applyFullOrbitConstraints();
    } else {
      restoreOrbitConstraints(store.cameraRange);
    }

    const applyCameraForAsset = () => {
      if (hasCustomMetadata && selectedView?.cameraPose) {
        applyCameraPose(selectedView.cameraPose);
      } else if (cameraMetadata) {
        applyMetadataCamera(entry.mesh, cameraMetadata, resize);
      } else {
        fitViewToMesh(entry.mesh);
      }
    };

    if (storedSettings) {
      store.addLog(`Found stored settings for ${asset.name}`);
    }

    const effectiveCustomAnimation = resolveEffectiveCustomAnimation(storedSettings, asset);

    await syncStoredAnimationSettings(
      storedSettings?.animation,
      wasImmersiveModeActive,
      store,
    );
    if (loadGeneration !== thisGeneration) return;
    syncStoredCustomAnimationSettings(
      effectiveCustomAnimation,
      store,
      resolveEffectiveAutoOrbitSettings(storedSettings, asset),
    );
    syncStoredAnnotation(
      storedSettings?.annotation,
      store,
    );

    const {
      slideMode: resolvedSlideMode,
      transitionRange: resolvedTransitionRange,
    } = getSlideModeForStore(store, {
      slideDirection,
      customAnimationSettings: effectiveCustomAnimation,
    });

    if (focusDistanceOverride !== undefined) {
      store.setHasCustomFocus(true);
      store.setFocusDistanceOverride(focusDistanceOverride);
      store.addLog(`Found focus distance override: ${focusDistanceOverride.toFixed(2)} units`);
    } else {
      store.setHasCustomFocus(false);
      store.setFocusDistanceOverride(null);
    }

    // Extract custom aspect ratio from metadata (for non-ML Sharp assets)
    const customAspectRatio = selectedView?.view?.aspectRatio;
    const shouldHardCutCustomViewAspect = !isFirstLoad && !cameraMetadata?.intrinsics && Boolean(selectedView?.cameraPose);

    if (cameraMetadata?.intrinsics) {
      const { intrinsics } = cameraMetadata;
      const aspect = intrinsics.imageWidth / intrinsics.imageHeight;
      setOriginalImageAspect(aspect);
      store.addLog(
        `${formatLabel ?? "3DGS"} camera: fx=${intrinsics.fx.toFixed(1)}, fy=${intrinsics.fy.toFixed(1)}, ` +
          `cx=${intrinsics.cx.toFixed(1)}, cy=${intrinsics.cy.toFixed(1)}, ` +
          `img=${intrinsics.imageWidth}x${intrinsics.imageHeight}`,
      );
    } else if (customAspectRatio && customAspectRatio > 0) {
      // Apply custom aspect ratio from saved metadata
      setOriginalImageAspect(customAspectRatio);

      store.setCustomAspectRatio(aspectRatioToKey(customAspectRatio));
    } else {
      setOriginalImageAspect(null);
      store.setCustomAspectRatio('full');
    }

    // slide-out class was already added at the start of loadSplatFile for first load

    if (shouldHardCutCustomViewAspect) {
      applyInstantViewInstanceAspectCutAndReset('load-custom-base-view');
    } else {
      // Resize immediately (viewer size transitions are disabled)
      updateViewerAspectRatio();
      resize();
      requestRender();
      if (isFirstLoad) hasLoadedFirstAsset = true;
    }

    clearMetadataCamera(resize);

    // Stop any in-progress continuous zoom before applying new camera settings
    cancelContinuousZoomAnimation();
    cancelContinuousDollyZoomAnimation();
    cancelContinuousOrbitAnimation();
    cancelContinuousVerticalOrbitAnimation();

    // For slide transitions on cached splats, apply camera instantly then slide in
    // Otherwise use the smooth camera mutation animation
    if (slideDirection && wasAlreadyCached) {
      // Apply camera settings instantly
      applyCameraForAsset();

      if (focusDistanceOverride !== undefined) {
        applyFocusDistanceOverride(focusDistanceOverride);
        store.addLog(`Applied focus distance override: ${focusDistanceOverride.toFixed(2)} units`);
      }

      try {
        store.setFov(camera.fov);
      } catch (err) {
        console.warn('Failed to set store FOV from camera:', err);
      }

      saveHomeView();
      applyDebugZoomOut();

      if (hasCustomMetadata && !cameraMetadata?.intrinsics) {
        refreshSparkForCurrentView('post-camera-cached-custom-view');
        forceViewInstancePostPoseRenderReflow('post-camera-cached-custom-view');
      }

      if (shouldRunTransition) {
        await refreshSparkForCurrentView('transition-ready-cached', { waitForIdle: true });
        if (loadGeneration !== thisGeneration) return;
      }
      
      // Apply background BEFORE slideIn so it fades in sync with canvas
      if (asset.preview) {
        applyPreviewBackground(asset.preview);
      }
      
      // Slide in from the navigation direction (1s pan with quick fade-in)
      const cachedSlideInAmount = resolveSlideAmountWithPerFileRange(
        resolvedSlideMode,
        'cached',
        resolvedTransitionRange,
        'in',
      );
      const cachedSlideInOpts = {
        mode: resolvedSlideMode,
        preset: 'cached',
        amount: cachedSlideInAmount,
      };
      if (slideshowTimingExt.extensionMs > 0) {
        const base = resolveSlideInOptions(resolvedSlideMode, { preset: 'cached' });
        const extDuration = base.duration + slideshowTimingExt.extensionMs;
        cachedSlideInOpts.duration = extDuration;
        cachedSlideInOpts.ease = createExtendedEaseOut(base.duration, extDuration);
      }
      if (shouldPauseTransitionLanding()) {
        const viewerEl = document.getElementById('viewer');
        if (viewerEl) {
          viewerEl.classList.remove('slide-out', 'slide-in');
        }
        requestRender();
      } else {
        await slideInAnimation(slideDirection, cachedSlideInOpts);
      }

      // Bail out if a newer load superseded this one during the slide-in
      if (loadGeneration !== thisGeneration) return;
      
      // Safety cleanup in case slideInAnimation didn't fully clean up
      const viewerEl = document.getElementById('viewer');
      if (viewerEl && (viewerEl.classList.contains('slide-out') || viewerEl.classList.contains('slide-in'))) {
        viewerEl.classList.remove('slide-out', 'slide-in');
      }
    } else {
      // For first load, skip camera animation entirely - just fade in
      // For subsequent loads, use the configured animation
      const shouldAnimateCamera = !isFirstLoad && !wasImmersiveModeActive && store.animationEnabled && !shouldPauseTransitionLanding();

      if (!shouldAnimateCamera) {
        // First load / no animation: apply camera directly without the
        // animateCameraMutation start→target round-trip.  That round-trip
        // re-applies the default camera position via applyCameraPose(startPose)
        // which forces OrbitControls to re-derive its internal spherical state
        // from the default offset.  With damping enabled, stale spherical delta
        // or a slightly dirty internal state can cause the camera to drift back
        // toward the default position on subsequent controls.update() calls.
        applyCameraForAsset();

        if (focusDistanceOverride !== undefined) {
          applyFocusDistanceOverride(focusDistanceOverride);
          store.addLog(`Applied focus distance override: ${focusDistanceOverride.toFixed(2)} units`);
        }

        try {
          store.setFov(camera.fov);
        } catch (err) {
          console.warn('Failed to set store FOV from camera:', err);
        }

        saveHomeView();
        applyDebugZoomOut();
      } else {
        await animateCameraMutation(() => {
          applyCameraForAsset();

          if (focusDistanceOverride !== undefined) {
            applyFocusDistanceOverride(focusDistanceOverride);
            store.addLog(`Applied focus distance override: ${focusDistanceOverride.toFixed(2)} units`);
          }

          try {
            store.setFov(camera.fov);
          } catch (err) {
            console.warn('Failed to set store FOV from camera:', err);
          }

          saveHomeView();
          applyDebugZoomOut();
        }, { animate: true });
      }

      // Bail out if a newer load superseded this one during the camera animation
      if (loadGeneration !== thisGeneration) return;

      if (hasCustomMetadata && !cameraMetadata?.intrinsics) {
        refreshSparkForCurrentView('post-camera-custom-view');
        forceViewInstancePostPoseRenderReflow('post-camera-custom-view');
      }

      if (shouldRunTransition) {
        await refreshSparkForCurrentView('transition-ready', { waitForIdle: true });
        if (loadGeneration !== thisGeneration) return;
      }
      
      // Apply background BEFORE slideIn so it fades in sync with canvas
      if (shouldRunTransition && asset.preview) {
        applyPreviewBackground(asset.preview);
      }
      
      if (shouldRunTransition) {
        const transitionSlideInAmount = resolveSlideAmountWithPerFileRange(
          resolvedSlideMode,
          'transition',
          resolvedTransitionRange,
          'in',
        );
        // Bring content back with fade/slide-in after camera is set
        const transitionSlideInOpts = {
          mode: resolvedSlideMode,
          preset: 'transition',
          amount: transitionSlideInAmount,
        };
        if (slideshowTimingExt.extensionMs > 0) {
          const base = resolveSlideInOptions(resolvedSlideMode, { preset: 'transition' });
          const extDuration = base.duration + slideshowTimingExt.extensionMs;
          transitionSlideInOpts.duration = extDuration;
          transitionSlideInOpts.ease = createExtendedEaseOut(base.duration, extDuration);
        }
        if (shouldPauseTransitionLanding()) {
          const viewerEl = document.getElementById('viewer');
          if (viewerEl) {
            viewerEl.classList.remove('slide-out', 'slide-in');
          }
          requestRender();
        } else {
          await slideInAnimation(transitionDirection, transitionSlideInOpts);
        }

        // Bail out if a newer load superseded this one during the slide-in
        if (loadGeneration !== thisGeneration) return;

        const viewerEl = document.getElementById('viewer');
        if (viewerEl) {
          viewerEl.classList.remove('slide-out');
          viewerEl.classList.remove('slide-in');
        }
      } else if (slideDirection) {
        // Legacy fade-in for slide transitions when slideOutAnimation was skipped
        const viewerEl = document.getElementById('viewer');
        if (viewerEl) {
          if (!noFade) {
            viewerEl.classList.add('slide-out');   // ensure hidden baseline
            viewerEl.classList.add('slide-in');    // combined rule → opacity: 0
            void viewerEl.offsetHeight;
            viewerEl.classList.remove('slide-out'); // transition fires 0 → 1
          } else {
            viewerEl.classList.remove('slide-out');
          }
          setTimeout(() => {
            viewerEl.classList.remove('slide-in');
          }, 400);
        }
      } else if (isFirstLoad) {
        // First load: fade-in after aspect ratio transition completed
        // Content was hidden with slide-out class during resize
        const viewerEl = document.getElementById('viewer');
        if (viewerEl) {
          if (initialCollectionHidden) {
            // initial-collection-empty is handling the reveal – just clean up
            viewerEl.classList.remove('slide-out');
          } else if (!noFade) {
            viewerEl.classList.add('slide-in');     // combined with slide-out → opacity: 0
            void viewerEl.offsetHeight;
            viewerEl.classList.remove('slide-out'); // transition fires 0 → 1
          } else {
            viewerEl.classList.remove('slide-out');
          }
          setTimeout(() => {
            viewerEl.classList.remove('slide-in');
          }, 400);
        }
      }
    }

    // Apply preview for non-transition cases (transitions handled above)
    // For slideDirection/shouldRunTransition cases, preview was already applied before slideInAnimation
    const alreadyAppliedPreview = slideDirection || shouldRunTransition;
    if (!alreadyAppliedPreview) {
      if (asset.preview) {
        if (wasAlreadyCached) {
          applyPreviewBackground(asset.preview);
        } else {
          setTimeout(() => {
            applyPreviewBackground(asset.preview);
          }, 50);
        }
      } else {
        applyPreviewBackground(null);
      }
    } else if (!asset.preview) {
      // Clear stale background for transitions without preview
      applyPreviewBackground(null);
    }

    // Use reduced warmup for cached splats
    let warmupFrames = wasAlreadyCached ? WARMUP_FRAMES_CACHED : WARMUP_FRAMES;
    let bgCaptured = wasAlreadyCached; // Skip bg capture for cached
    let previewCaptured = false;

    const skipBgGeneration = wasAlreadyCached || (asset.preview && asset.previewSource === "image");

    const warmup = () => {
      if (warmupFrames > 0) {
        warmupFrames--;
        requestRender();
        requestAnimationFrame(warmup);

        if (!bgCaptured && warmupFrames === BG_CAPTURE_FRAME && !skipBgGeneration) {
          // Also skip background capture in VR/stereo mode
          const bgStoreState = getStoreState();
          const isDistortedBg = bgStoreState.stereoEnabled || bgStoreState.vrSessionActive;
          const backgroundMatchesPreview = hasBackgroundForPreview(asset.preview);
          if (!isDistortedBg && !backgroundMatchesPreview) {
            bgCaptured = true;
            captureAndApplyBackground({ renderer, composer, scene, THREE });
          }
        }

        const previewFrame = wasAlreadyCached ? PREVIEW_CAPTURE_FRAME_CACHED : PREVIEW_CAPTURE_FRAME;
        if (!previewCaptured && warmupFrames === previewFrame) {
          previewCaptured = true;
          
          // Skip preview capture if VR or stereo mode is active (would produce distorted preview)
          const currentStoreState = getStoreState();
          const isDistortedMode = currentStoreState.stereoEnabled || currentStoreState.vrSessionActive;
          const shouldGeneratePreview = !isDistortedMode && (!asset.preview || asset.previewSource === 'image');

          if (shouldGeneratePreview) {
            const capturePromise = captureCurrentAssetPreview();
            if (capturePromise?.then) {
              capturePromise
                .then(async (previewResult) => {
                  if (!previewResult?.blob) return;
                  const sizeKB = (previewResult.blob.size / 1024).toFixed(1);
                  store.addLog(`Preview saved (${sizeKB} KB, ${previewResult.format ?? 'image/webp'})`);
                  
                  // Sync the captured preview to the store for gallery display
                  const assetIndex = getAssetList().findIndex((a) => a.id === asset.id);
                  if (assetIndex >= 0 && asset.preview) {
                    store.updateAssetPreview(assetIndex, asset.preview);
                    if (assetIndex === getCurrentAssetIndex()) {
                      applyPreviewBackground(asset.preview);
                    }
                  }
                  
                  await savePreviewBlob(asset.name, previewResult.blob, {
                    width: previewResult.width,
                    height: previewResult.height,
                    format: previewResult.format,
                  }, asset.previewStorageKey || asset.name).catch((err) => {
                    console.warn('Failed to save preview:', err);
                  });
                })
                .catch((err) => {
                  console.warn('Preview capture failed', err);
                });
            }
          } else {
            store.addLog('Using stored preview from IndexedDB');
          }
        }
      } else if (wasImmersiveModeActive) {
        resumeImmersiveMode();
      }
    };
    warmup();

    const loadMs = performance.now() - start;

    store.setFileInfo({
      name: asset.name,
      size: formatBytes(asset.file?.size ?? asset.size),
      splatCount: entry.mesh?.packedSplats?.numSplats ?? "-",
      loadTime: `${loadMs.toFixed(1)} ms`,
    });

    // Remove loading state immediately for cached, short delay for fresh loads
    if (wasAlreadyCached) {
      viewerEl.classList.remove("loading");
      store.setIsLoading(false);
      scheduleAutoOrbit();
    } else {
      requestAnimationFrame(() => {
        viewerEl.classList.remove("loading");
        store.setIsLoading(false);
        scheduleAutoOrbit();
      });
    }

    const formatName = formatLabel ?? asset.name ?? "asset";
    const loadedMessage = cameraMetadata
      ? `Loaded ${formatName}`
      : `Loaded ${formatName} (no camera data)`;

    if (store.vrSessionActive && onVrViewInstanceNavigated) {
      onVrViewInstanceNavigated(asset);
    }

    if (store.vrSessionActive) {
      const cache = getSplatCache();
      cache.forEach((cached, id) => {
        cached.mesh.visible = id === activeCacheKey;
      });
      requestRender();
    }

    store.setStatus(loadedMessage);
    store.addLog(
      `Debug: splats=${entry.mesh?.packedSplats?.numSplats ?? "-"}`,
    );
  } catch (error) {
    if (loadGeneration !== thisGeneration) {
      console.warn(`[fileLoader] Superseded load of ${asset.name} failed:`, error);
      return;
    }
    console.error(error);
    viewerEl.classList.remove("loading");
    store.setIsLoading(false);
    store.setLoadError({ id: asset.id, name: asset.displayName || asset.name });
    clearMetadataCamera(resize);
    store.setStatus(`Could not load ${asset.displayName || asset.name}`);
    
    // Clean up any slide transition state on error
    cleanupSlideTransitionState();

    if (wasImmersiveModeActive) {
      resumeImmersiveMode();
    }
  }
};

/**
 * Prevents default browser behavior for drag events.
 * @param {DragEvent} event - Drag event
 */
const preventDefaults = (event) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * Collect files from a drag event, supporting folder drops.
 * @param {DragEvent} event
 * @returns {Promise<File[]>}
 */
export const collectDroppedFiles = async (event) => {
  const items = event.dataTransfer?.items;
  const files = [];

  if (items) {
    // Try to get folder contents using webkitGetAsEntry
    const entries = [];
    for (const item of items) {
      const entry = item.webkitGetAsEntry?.();
      if (entry) {
        entries.push(entry);
      }
    }

    if (entries.length > 0) {
      const processedFiles = await processEntries(entries);
      files.push(...processedFiles);
    } else {
      const fileList = event.dataTransfer?.files;
      if (fileList) {
        files.push(...Array.from(fileList));
      }
    }
  } else {
    const fileList = event.dataTransfer?.files;
    if (fileList) {
      files.push(...Array.from(fileList));
    }
  }

  return files;
};

/**
 * Initializes drag-and-drop file loading on the viewer element.
 * Supports both individual files and folder drops.
 * Called from Viewer component after viewer is ready.
 */
const initDragDrop = () => {
  const viewerEl = document.getElementById('viewer');
  if (!viewerEl) return;

  ["dragenter", "dragover"].forEach((eventName) => {
    viewerEl.addEventListener(eventName, (event) => {
      preventDefaults(event);
      viewerEl.classList.add("dragging");
    });
  });

  ["dragleave", "drop"].forEach((eventName) => {
    viewerEl.addEventListener(eventName, (event) => {
      preventDefaults(event);
      if (eventName === "dragleave") {
        viewerEl.classList.remove("dragging");
      }
    });
  });

  viewerEl.addEventListener("drop", async (event) => {
    viewerEl.classList.remove("dragging");

    const files = await collectDroppedFiles(event);
    if (files.length > 0) {
      const hasExistingAssets = getAssetCount() > 0;
      if (hasExistingAssets) {
        await handleAddFiles(files, { selectFirstAdded: true });
      } else {
        await handleMultipleFiles(files);
      }
    }
  });
};

/**
 * Recursively processes FileSystemEntry objects from drag/drop.
 * Handles both files and directories.
 * @param {FileSystemEntry[]} entries - Array of file system entries
 * @returns {Promise<File[]>} Array of File objects
 */
const processEntries = async (entries) => {
  const files = [];
  
  /**
   * Reads a single entry (file or directory).
   * @param {FileSystemEntry} entry - Entry to read
   * @returns {Promise<File[]>} Array of files from this entry
   */
  const readEntry = async (entry) => {
    if (entry.isFile) {
      return new Promise((resolve) => {
        entry.file((file) => resolve([file]), () => resolve([]));
      });
    } else if (entry.isDirectory) {
      const dirReader = entry.createReader();
      const subEntries = await new Promise((resolve) => {
        const allEntries = [];
        const readEntries = () => {
          dirReader.readEntries((entries) => {
            if (entries.length === 0) {
              resolve(allEntries);
            } else {
              allEntries.push(...entries);
              readEntries();
            }
          }, () => resolve(allEntries));
        };
        readEntries();
      });
      const subFiles = await processEntries(subEntries);
      return subFiles;
    }
    return [];
  };
  
  for (const entry of entries) {
    const entryFiles = await readEntry(entry);
    files.push(...entryFiles);
  }
  
  return files;
};

/**
 * Processes multiple files from drag/drop or file picker.
 * Filters supported formats, updates asset gallery, and loads first file.
 * Called from SidePanel (file picker) and initDragDrop (drag/drop).
 * 
 * @param {File[]} files - Array of File objects to process
 */
export const handleMultipleFiles = async (files) => {
  if (!files || files.length === 0) return;

  const listGeneration = beginAssetListChange();

  const store = getStoreState();
  store.clearActiveSource();
  const result = await setAssetListManager(files);
  if (assetListGeneration !== listGeneration) return;

  if (result.count === 0) {
    store.setStatus(`No supported files found. Supported: ${supportedExtensionsText}`);
    return;
  }
  
  resetSplatManager();
  setCurrentMesh(null);
  hasLoadedFirstAsset = false; // Reset first load flag for new asset list
  refreshSparkForCurrentView('asset list reset');

  // Update store with assets
  store.setAssets(result.assets);
  
  if (result.count === 1) {
    // Single file - load directly
    // First, hydrate preview from storage (same as multi-file branch)
    const asset = result.assets[0];
    if (!asset.preview) {
      const storedPreview = await hydrateAssetPreviewFromStorage(asset);
      if (assetListGeneration !== listGeneration) return;
      if (storedPreview?.blob) publishAssetPreview(asset);
    }
    
    // Set up preview generation callback (same as multi-file branch)
    onPreviewGenerated((asset, index) => {
      store.updateAssetPreview(index, asset.preview);
    });
    
    setCurrentAssetIndexManager(0);
    store.setCurrentAssetIndex(0);
    await loadSplatFile(asset);
  } else {
    // Multiple files - show gallery and start loading
    store.addLog(`Found ${result.count} assets`);
    
    // Load stored previews from IndexedDB for all assets
    for (let i = 0; i < result.assets.length; i++) {
      const asset = result.assets[i];
      if (asset.preview) continue;
      const storedPreview = await hydrateAssetPreviewFromStorage(asset);
      if (assetListGeneration !== listGeneration) return;
      if (storedPreview?.blob) publishAssetPreview(asset);
    }
    
    // Set up preview generation callback
    onPreviewGenerated((asset, index) => {
      store.updateAssetPreview(index, asset.preview);
    });
    
    // Load first asset (preview will be captured automatically after warmup)
    setCurrentAssetIndexManager(0);
    store.setCurrentAssetIndex(0);
    await loadSplatFile(result.assets[0]);
  }

  void syncViewInstancesForAssetList(store).catch((err) => {
    console.warn('[FileLoader] Failed to pre-sync view instances for list', err);
  });
};

/**
 * Adds files to the existing asset list.
 */
export const handleAddFiles = async (files, options = {}) => {
  if (!files || files.length === 0) return;
  const store = getStoreState();
  store.clearActiveSource();
  
  const result = await addAssets(files);
  
  if (result.added === 0) {
    store.setStatus(`No supported files found. Supported: ${supportedExtensionsText}`);
    return;
  }
  
  // Update store with new assets list
  const allAssets = getAssetList();
  store.setAssets([...allAssets]);
  
  store.addLog(`Added ${result.added} assets`);
  
  // Load stored previews for new assets
  const startIndex = allAssets.length - result.added;
  
  for (let i = 0; i < result.newAssets.length; i++) {
    const asset = result.newAssets[i];
    if (asset.preview) continue;
    const storedPreview = await hydrateAssetPreviewFromStorage(asset);
    if (storedPreview?.blob) publishAssetPreview(asset);
  }

  if (options.selectFirstAdded && result.newAssets.length > 0) {
    const firstNewIndex = startIndex;
    setCurrentAssetIndexManager(firstNewIndex);
    store.setCurrentAssetIndex(firstNewIndex);
    await loadSplatFile(result.newAssets[0]);
  }

  const newBaseIds = result.newAssets.map((asset) => getBaseAssetId(asset));
  void syncViewInstancesForAssetList(store, { onlyBaseIds: newBaseIds }).catch((err) => {
    console.warn('[FileLoader] Failed to pre-sync view instances for added assets', err);
  });
};

/** Duration (ms) for the smooth camera glide between views on the same splat */
export const SAME_BASE_GLIDE_MS = 2000;

const applyInstantViewInstanceAspectCutAndReset = (stage = 'view-instance') => {
  const viewerEl = document.getElementById('viewer');
  if (viewerEl) viewerEl.style.transition = 'none';

  updateViewerAspectRatio();
  clearMetadataCamera(resize);
  resize();
  refreshSparkForCurrentView(`aspect-cut-${stage}`);
  requestRender();

  requestAnimationFrame(() => {
    resize();
    refreshSparkForCurrentView(`aspect-cut-${stage}-raf`);
    requestRender();
  });

  if (viewerEl) {
    void viewerEl.offsetHeight;
    viewerEl.style.transition = '';
  }
};

const forceViewInstancePostPoseRenderReflow = (label = 'view-instance') => {
  controls?.update?.();
  resize();
  refreshSparkForCurrentView(`reflow-${label}`);
  requestRender();

  requestAnimationFrame(() => {
    controls?.update?.();
    resize();
    refreshSparkForCurrentView(`reflow-${label}-raf1`);
    requestRender();

    requestAnimationFrame(() => {
      controls?.update?.();
      resize();
      refreshSparkForCurrentView(`reflow-${label}-raf2`);
      requestRender();
    });
  });
};

const navigateWithinLoadedBaseAsset = async (asset, options = {}) => {
  if (!asset || !currentMesh) return false;

  beginAutoOrbitTransition();

  try {
    const store = getStoreState();
    const { selectedView, views } = await resolveAssetView(asset);
    if (!selectedView?.cameraPose) return false;

  await syncAssetViewInstances({ store, currentAsset: asset, views });

  // ── VR fast-path: skip camera animations, resize, aspect ratio changes ──
  // In VR the model is manipulated directly, not the camera.
  if (store.vrSessionActive) {
    applyCustomModelTransform(currentMesh, {
      applyCoordinateFlip: true,
      modelScale: selectedView?.model?.modelScale ?? 1,
      baseOrientation: selectedView?.model?.baseOrientation,
      modelRotation: selectedView?.model?.modelRotation,
    });
    store.setCustomModelScale(selectedView?.model?.modelScale ?? 1);
    store.setCustomBaseOrientation(selectedView?.model?.baseOrientation ?? 'y-down');
    store.setCustomModelRotation(selectedView?.model?.modelRotation ?? { x: 0, y: 0, z: 0 });
    // Sync per-view store state
    const activeCacheKeyForView = asset.cacheKey || getBaseAssetId(asset);
    const cacheEntryForView = getSplatCache().get(activeCacheKeyForView);
    if (cacheEntryForView) {
      const viewCustomAnimation = resolveEffectiveCustomAnimation(cacheEntryForView.storedSettings, asset);
      syncStoredCustomAnimationSettings(
        viewCustomAnimation,
        store,
        resolveEffectiveAutoOrbitSettings(cacheEntryForView.storedSettings, asset),
      );
    }
    store.setMetadataMissing(false);
    store.setCustomMetadataAvailable(true);
    store.setFileInfo({
      name: getBaseAssetName(asset),
      size: formatBytes(asset.file?.size ?? asset.size),
    });
    store.setStatus(`Loaded ${getBaseAssetName(asset)} view`);
    // Notify vrMode so it can apply saved VR model transforms
    if (onVrViewInstanceNavigated) onVrViewInstanceNavigated(asset);
    requestRender();
    return true;
  }

  // Cancel any in-flight slide / continuous animations and stale handoffs
  cleanupSlideTransitionState();
  cancelContinuousZoomAnimation();
  cancelContinuousDollyZoomAnimation();
  cancelContinuousOrbitAnimation();
  cancelContinuousVerticalOrbitAnimation();
  clearContinuousHandoff();

  // Apply model transform instantly
  applyCustomModelTransform(currentMesh, {
    applyCoordinateFlip: true,
    modelScale: selectedView?.model?.modelScale ?? 1,
    baseOrientation: selectedView?.model?.baseOrientation,
    modelRotation: selectedView?.model?.modelRotation,
  });
  store.setCustomModelScale(selectedView?.model?.modelScale ?? 1);
  store.setCustomBaseOrientation(selectedView?.model?.baseOrientation ?? 'y-down');
  store.setCustomModelRotation(selectedView?.model?.modelRotation ?? { x: 0, y: 0, z: 0 });

  // Apply aspect ratio instantly – bypass the CSS transition so the viewer
  // snaps to the new size rather than animating width/height.
  const customAspectRatio = selectedView?.view?.aspectRatio ?? null;
  setOriginalImageAspect(customAspectRatio);
  store.setCustomAspectRatio(aspectRatioToKey(customAspectRatio));

  // Preserve camera projection properties so the upcoming animation starts
  // from the *current* FOV / near / far rather than defaults.  Without this,
  // clearMetadataCamera inside applyInstantViewInstanceAspectCutAndReset resets them
  // to defaultCamera values, causing an instant FOV jump before the glide.
  const preservedFov = camera.fov;
  const preservedNear = camera.near;
  const preservedFar = camera.far;
  applyInstantViewInstanceAspectCutAndReset();
  camera.fov = preservedFov;
  camera.near = preservedNear;
  camera.far = preservedFar;
  camera.updateProjectionMatrix();

  // Start background cross-fade in parallel with the camera glide so the
  // blurred glow transitions smoothly instead of snapping.
  if (asset.preview) {
    crossFadePreviewBackground(asset.preview, SAME_BASE_GLIDE_MS);
  }

  // Smooth 2-second camera glide to the target pose (always animated)
  await animateCameraMutation(() => {
    applyCameraPose(selectedView.cameraPose);
    try { store.setFov(camera.fov); } catch (_) { /* noop */ }
    saveHomeView();
    applyDebugZoomOut();
  }, { animate: true, duration: SAME_BASE_GLIDE_MS });

  forceViewInstancePostPoseRenderReflow('after-view-instance-glide');

  // If there was no preview to cross-fade, apply a fallback (or clear) now
  if (!asset.preview) {
    applyPreviewBackground(null);
  }

  // Sync per-view custom animation settings so the store reflects the new view
  const activeCacheKeyForView = asset.cacheKey || getBaseAssetId(asset);
  const cacheEntryForView = getSplatCache().get(activeCacheKeyForView);
  if (cacheEntryForView) {
    const viewCustomAnimation = resolveEffectiveCustomAnimation(cacheEntryForView.storedSettings, asset);
    syncStoredCustomAnimationSettings(
      viewCustomAnimation,
      store,
      resolveEffectiveAutoOrbitSettings(cacheEntryForView.storedSettings, asset),
    );
  }

  store.setMetadataMissing(false);
  store.setCustomMetadataAvailable(true);
  // Preserve editor visibility if user is actively editing custom views
  if (!store.customMetadataControlsVisible) {
    store.setCustomMetadataControlsVisible(false);
  }
  store.setFileInfo({
    name: getBaseAssetName(asset),
    size: formatBytes(asset.file?.size ?? asset.size),
  });
  store.setStatus(`Loaded ${getBaseAssetName(asset)} view`);
  requestRender();
  return true;
  } finally {
    endAutoOrbitTransition();
  }
};

/**
 * Build a continuous-handoff payload for seamless same-base slideshow transitions.
 * Pre-resolves the view and returns a handoff object whose onApply callback
 * synchronously applies all state (model, aspect, camera, store).
 *
 * @param {Object} asset - The next view instance asset
 * @param {Object} opts
 * @param {string} opts.slideMode - Continuous slide mode (e.g. 'continuous-orbit')
 * @returns {Promise<Object|null>} handoff payload or null if view can't be resolved
 */
export const buildContinuousHandoff = async (asset, { slideMode: _slideMode } = {}) => {
  cancelAutoOrbit();

  const { selectedView, views } = await resolveAssetView(asset);
  if (!selectedView?.cameraPose) return null;

  const store = getStoreState();
  let nextAssetCustomAnimation = null;
  let nextAssetAutoOrbit = null;
  let nextAssetAnnotation = null;
  try {
    const entry = await ensureSplatEntry(asset);
    nextAssetCustomAnimation = resolveEffectiveCustomAnimation(entry?.storedSettings, asset);
    nextAssetAutoOrbit = resolveEffectiveAutoOrbitSettings(entry?.storedSettings, asset);
    nextAssetAnnotation = entry?.storedSettings?.annotation ?? null;
  } catch (err) {
    console.warn('[FileLoader] Failed to pre-resolve custom animation for handoff', err);
  }

  const { slideMode: resolvedSlideMode } = getSlideModeForStore(store, {
    slideDirection: 'next',
    customAnimationSettings: nextAssetCustomAnimation,
  });

  if (!resolvedSlideMode?.startsWith('continuous-')) {
    return null;
  }

  // Pre-sync view instances (async work done now, not during handoff)
  await syncAssetViewInstances({ store, currentAsset: asset, views });

  const { duration, amount } = resolveSlideInOptions(resolvedSlideMode, { preset: 'transition' });

  return {
    slideMode: resolvedSlideMode,
    duration,
    amount,
    glideDuration: SAME_BASE_GLIDE_MS / 1000,
    onApply: () => {
      const applyStore = getStoreState();

      syncStoredCustomAnimationSettings(nextAssetCustomAnimation, applyStore, nextAssetAutoOrbit);
      syncStoredAnnotation(nextAssetAnnotation, applyStore);

      // Model transform
      if (currentMesh) {
        applyCustomModelTransform(currentMesh, {
          applyCoordinateFlip: true,
          modelScale: selectedView?.model?.modelScale ?? 1,
          baseOrientation: selectedView?.model?.baseOrientation,
          modelRotation: selectedView?.model?.modelRotation,
        });
      }
      applyStore.setCustomModelScale(selectedView?.model?.modelScale ?? 1);
      applyStore.setCustomBaseOrientation(selectedView?.model?.baseOrientation ?? 'y-down');
      applyStore.setCustomModelRotation(selectedView?.model?.modelRotation ?? { x: 0, y: 0, z: 0 });

      // Aspect ratio – instant, no CSS transition
      const customAspectRatio = selectedView?.view?.aspectRatio ?? null;
      setOriginalImageAspect(customAspectRatio);
      applyStore.setCustomAspectRatio(aspectRatioToKey(customAspectRatio));
      applyInstantViewInstanceAspectCutAndReset();

      // Camera pose (so the continuous fn calculates offsets from the new view)
      applyCameraPose(selectedView.cameraPose);
      try { applyStore.setFov(camera.fov); } catch (_) { /* noop */ }
      saveHomeView();
      applyDebugZoomOut();
      updateDollyZoomBaselineFromCamera();
      forceViewInstancePostPoseRenderReflow('continuous-handoff');

      // Store state
      applyStore.setMetadataMissing(false);
      applyStore.setCustomMetadataAvailable(true);
      applyStore.setCustomMetadataControlsVisible(false);
      applyStore.setFileInfo({
        name: getBaseAssetName(asset),
        size: formatBytes(asset.file?.size ?? asset.size),
      });
      applyStore.setStatus(`Loaded ${getBaseAssetName(asset)} view`);

      // Cross-fade background to match the glide duration
      if (asset.preview) {
        crossFadePreviewBackground(asset.preview, SAME_BASE_GLIDE_MS);
      } else {
        applyPreviewBackground(null);
      }
    },
  };
};

/**
 * Loads a specific asset by index.
 * Called from AssetGallery component when user clicks a thumbnail.
 * @param {number} index - Asset index to load
 */
/**
 * Loads a specific asset by index.
 * Called from AssetGallery and AssetSidebar when user clicks a thumbnail.
 * @param {number} index - Asset index to load
 */
export const loadAssetByIndex = async (index) => {
  const prevIndex = getCurrentAssetIndex();
  const prevAsset = getAssetByIndex(prevIndex);
  const asset = getAssetByIndex(index);
  if (!asset) return;
  if (isNavigationLocked) return;
  
  const lockId = lockNavigation();
  
  // Pause immersive mode immediately to prevent erratic camera during transition
  const wasImmersive = isImmersiveModeActive();
  if (wasImmersive) {
    pauseImmersiveMode();
  }
  
  try {
    const store = getStoreState();
    const outgoingCustomAnimationSettings = store.fileCustomAnimation;
    setCurrentAssetIndexManager(index);
    store.setCurrentAssetIndex(index);
    const sameBase = prevAsset
      && getBaseAssetId(prevAsset) === getBaseAssetId(asset)
      && prevAsset.id !== asset.id;

    if (sameBase) {
      const reused = await navigateWithinLoadedBaseAsset(asset, { slideDirection: null });
      if (reused) {
        restartContinuousIfPlaying();
      } else {
        await loadSplatFile(asset, { outgoingCustomAnimationSettings });
      }
    } else {
      // Gracefully fade out the background when leaving a view instance so it
      // doesn't stay stuck at the old blur while the new asset loads.
      if (isViewInstanceAsset(prevAsset)) fadeOutBackground();
      await loadSplatFile(asset, { outgoingCustomAnimationSettings });
    }
  } finally {
    unlockNavigation(lockId);
    // Resume immersive mode after navigation completes
    if (wasImmersive) {
      resumeImmersiveMode();
    }
  }
};

export const replayCurrentAsset = async (options = {}) => {
  if (isNavigationLocked) return false;

  const index = getCurrentAssetIndex();
  if (index < 0) return false;

  const asset = getAssetByIndex(index);
  if (!asset) return false;

  const {
    slideDirection = 'next',
    entranceOnly = false,
    skipTimerReset = false,
  } = options;

  const lockId = lockNavigation();

  const wasImmersive = isImmersiveModeActive();
  if (wasImmersive) {
    pauseImmersiveMode();
  }

  try {
    const store = getStoreState();
    if (!skipTimerReset && store.slideshowPlaying) {
      resetSlideshowTimer();
    }

    const outgoingCustomAnimationSettings = store.fileCustomAnimation;
    await loadSplatFile(asset, {
      slideDirection,
      outgoingCustomAnimationSettings,
      replayEntranceOnly: entranceOnly,
    });
    return true;
  } finally {
    unlockNavigation(lockId);
    if (wasImmersive) {
      resumeImmersiveMode();
    }
  }
};

/**
 * Loads assets from a connected storage source.
 * Replaces current asset list with assets from the source.
 * 
 * @param {import('./storage/AssetSource.js').AssetSource} source
 */
export const loadFromStorageSource = async (source, options = {}) => {
  // Stops loads, transitions and the navigation lock of the previous collection.
  const listGeneration = beginAssetListChange();
  const isSuperseded = () => assetListGeneration !== listGeneration;

  const store = getStoreState();
  const { preferredIndex } = options || {};

  // Mark the target collection immediately so the UI can transition out of
  // the landing state even while asset discovery is still in flight.
  store.setActiveSourceId(source.id);
  store.setIsLoading(true);

  try {
    store.setStatus(`Loading assets from ${source.name}...`);
    
    // Import storage adapter
    const { loadSourceAssets, loadAssetPreview, listCachedAssetNames } = await import('./storage/index.js');
    const { setAdaptedAssets } = await import('./assetManager.js');
    
    // Get assets from source
    const adaptedAssets = await loadSourceAssets(source);
    if (isSuperseded()) return;

    if (adaptedAssets.length === 0) {
      store.setStatus(`No supported assets found in ${source.name}`);
      store.setAssets([]);
      store.setCurrentAssetIndex(-1);
      resetSplatManager();
      setCurrentMesh(null);
      hasLoadedFirstAsset = false;
      refreshSparkForCurrentView('empty source reset');
      clearBackground();
      const pageEl = document.querySelector(".page");
      if (pageEl) {
        pageEl.classList.remove("has-glow");
      }
      return;
    }
    
    const cachedNames = await listCachedAssetNames(source.id);
    if (isSuperseded()) return;

    // Reset current state
    resetSplatManager();
    setCurrentMesh(null);
    hasLoadedFirstAsset = false; // Reset first load flag for new source
    refreshSparkForCurrentView('source reset');
    
    // Clear background
    clearBackground();
    const pageEl = document.querySelector(".page");
    if (pageEl) {
      pageEl.classList.remove("has-glow");
    }
    
    // Set the adapted assets in the asset manager
    const result = setAdaptedAssets(adaptedAssets);
    result.assets.forEach((asset) => {
      asset.isCached = cachedNames.has(asset.name);
    });

    // Update store with assets
    store.setAssets(result.assets);
    
    store.addLog(`Found ${adaptedAssets.length} assets from ${source.name}`);
    
    // Set up preview generation callback
    onPreviewGenerated((asset, index) => {
      store.updateAssetPreview(index, asset.preview);
    });
    
    // Load previews from source for all assets (in background)
    const loadPreviews = async () => {
      for (const asset of [...result.assets]) {
        if (isSuperseded()) return;
        if (asset.preview) continue;
        const storedPreview = await hydrateAssetPreviewFromStorage(asset);
        if (storedPreview?.blob) {
          publishAssetPreview(asset);
          continue;
        }

        const preview = await loadAssetPreview(asset);
        if (preview) {
          replacePreviewUrl(asset, preview);
          publishAssetPreview(asset);
        }
      }
    };
    loadPreviews(); // Don't await, run in background
    
    // Load preferred asset (fallback to first)
    if (result.assets.length > 0) {
      const fallbackIndex = 0;
      const candidate = Number.isInteger(preferredIndex) ? preferredIndex : fallbackIndex;
      const indexToLoad = candidate >= 0 && candidate < result.assets.length ? candidate : fallbackIndex;
      setCurrentAssetIndexManager(indexToLoad);
      store.setCurrentAssetIndex(indexToLoad);
      await loadSplatFile(result.assets[indexToLoad]);
    }
    if (isSuperseded()) return;

    void syncViewInstancesForAssetList(store).catch((err) => {
      console.warn('[FileLoader] Failed to pre-sync view instances for source assets', err);
    });
    
  } catch (error) {
    if (isSuperseded()) return;
    console.error('Failed to load from storage source:', error);
    store.setStatus(`Failed to load from ${source.name}: ${error.message}`);
    store.clearActiveSource();
  } finally {
    if (!isSuperseded()) store.setIsLoading(false);
  }
};

/**
 * Loads the next asset in the list.
 * Called from keyboard shortcut (arrow keys).
 * @param {Object} [options]
 * @param {boolean} [options.skipTimerReset] - When true, skip resetSlideshowTimer
 *   (used by slideshowController which manages its own scheduling).
 */
export const loadNextAsset = async (options = {}) => {
  if (!hasMultipleAssets()) return { advanced: false, reusedSameBase: false };
  const holdEnabled = getStoreState().slideshowHold === true;
  if (holdEnabled) {
    const replayed = await replayCurrentAsset({
      slideDirection: 'next',
      entranceOnly: !getStoreState().slideshowPlaying,
      skipTimerReset: true,
    });
    if (replayed && getStoreState().slideshowPlaying) {
      resetSlideshowTimer();
    }
    return { advanced: replayed === true, reusedSameBase: false };
  }
  if (isNavigationLocked) return { advanced: false, reusedSameBase: false };
  
  const lockId = lockNavigation();
  if (!options.skipTimerReset) {
    resetSlideshowTimer();
  }
  
  // Pause immersive mode immediately to prevent erratic camera during transition
  const wasImmersive = isImmersiveModeActive();
  if (wasImmersive) {
    pauseImmersiveMode();
  }

  let result = { advanced: false, reusedSameBase: false };
  
  try {
    const store = getStoreState();
    const outgoingCustomAnimationSettings = store.fileCustomAnimation;
    const { slideshowTransitionId } = options;
    const prevAsset = getAssetByIndex(getCurrentAssetIndex());
    const asset = nextAsset();
    if (asset) {
      const index = getCurrentAssetIndex();
      store.setCurrentAssetIndex(index);
      const sameBase = prevAsset
        && getBaseAssetId(prevAsset) === getBaseAssetId(asset)
        && prevAsset.id !== asset.id;

      if (sameBase) {
        const reused = await navigateWithinLoadedBaseAsset(asset, { slideDirection: 'next' });
        if (reused) {
          // View-instance glide finished — restart continuous motion if the
          // slideshow is actively playing in continuous mode so the camera
          // doesn't freeze after a manual advance.
          restartContinuousIfPlaying();
          result = { advanced: true, reusedSameBase: true };
        } else {
          await loadSplatFile(asset, { slideDirection: 'next', outgoingCustomAnimationSettings, slideshowTransitionId });
          result = { advanced: true, reusedSameBase: false };
        }
      } else {
        if (isViewInstanceAsset(prevAsset)) fadeOutBackground();
        await loadSplatFile(asset, { slideDirection: 'next', outgoingCustomAnimationSettings, slideshowTransitionId });
        result = { advanced: true, reusedSameBase: false };
      }
    }
  } finally {
    unlockNavigation(lockId);
    // Resume immersive mode after navigation completes
    if (wasImmersive) {
      resumeImmersiveMode();
    }
  }

  return result;
};

/**
 * Loads the previous asset in the list.
 * Called from keyboard shortcut (arrow keys).
 * @param {Object} [options]
 * @param {boolean} [options.skipTimerReset] - When true, skip resetSlideshowTimer
 *   (used by slideshowController which manages its own scheduling).
 */
export const loadPrevAsset = async (options = {}) => {
  if (!hasMultipleAssets()) return { advanced: false, reusedSameBase: false };
  const holdEnabled = getStoreState().slideshowHold === true;
  if (holdEnabled) {
    const replayed = await replayCurrentAsset({
      slideDirection: 'prev',
      entranceOnly: !getStoreState().slideshowPlaying,
      skipTimerReset: true,
    });
    if (replayed && getStoreState().slideshowPlaying) {
      resetSlideshowTimer();
    }
    return { advanced: replayed === true, reusedSameBase: false };
  }
  if (isNavigationLocked) return { advanced: false, reusedSameBase: false };
  
  const lockId = lockNavigation();
  if (!options.skipTimerReset) {
    resetSlideshowTimer();
  }
  
  // Pause immersive mode immediately to prevent erratic camera during transition
  const wasImmersive = isImmersiveModeActive();
  if (wasImmersive) {
    pauseImmersiveMode();
  }

  let result = { advanced: false, reusedSameBase: false };
  
  try {
    const store = getStoreState();
    const outgoingCustomAnimationSettings = store.fileCustomAnimation;
    const prevLoadedAsset = getAssetByIndex(getCurrentAssetIndex());
    const asset = prevAsset();
    if (asset) {
      const index = getCurrentAssetIndex();
      store.setCurrentAssetIndex(index);
      const sameBase = prevLoadedAsset
        && getBaseAssetId(prevLoadedAsset) === getBaseAssetId(asset)
        && prevLoadedAsset.id !== asset.id;

      if (sameBase) {
        const reused = await navigateWithinLoadedBaseAsset(asset, { slideDirection: 'prev' });
        if (reused) {
          restartContinuousIfPlaying();
          result = { advanced: true, reusedSameBase: true };
        } else {
          await loadSplatFile(asset, { slideDirection: 'prev', outgoingCustomAnimationSettings });
          result = { advanced: true, reusedSameBase: false };
        }
      } else {
        if (isViewInstanceAsset(prevLoadedAsset)) fadeOutBackground();
        await loadSplatFile(asset, { slideDirection: 'prev', outgoingCustomAnimationSettings });
        result = { advanced: true, reusedSameBase: false };
      }
    }
  } finally {
    unlockNavigation(lockId);
    // Resume immersive mode after navigation completes
    if (wasImmersive) {
      resumeImmersiveMode();
    }
  }

  return result;
};

/**
 * Reloads the current asset to force a clean render (e.g., after fullscreen).
 * Skips if navigation is already locked or no asset is selected.
 */
export const reloadCurrentAsset = async ({ rebuildSplatCache = false } = {}) => {
  if (isNavigationLocked) return;

  const index = getCurrentAssetIndex();
  if (index < 0) return;

  const asset = getAssetByIndex(index);
  if (!asset) return;

  const lockId = lockNavigation();

  const wasImmersive = isImmersiveModeActive();
  if (wasImmersive) {
    pauseImmersiveMode();
  }

  try {
    if (rebuildSplatCache) {
      useStore.getState().setStatus("Rebuilding scene with new performance settings...");
      resetSplatManager();
      setCurrentMesh(null);
    }
    await loadSplatFile(asset);
  } finally {
    unlockNavigation(lockId);
    if (wasImmersive) {
      resumeImmersiveMode();
    }
  }
};

