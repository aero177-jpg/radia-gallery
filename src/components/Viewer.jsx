/**
 * Viewer component.
 * Three.js canvas wrapper that handles:
 * - Mouse/touch interactions (double-click to set anchor)
 * - Keyboard shortcuts for navigation and view control
 */

import { useEffect, useCallback, useRef, useState } from 'preact/hooks';
import { useStore } from '../store';
import { 
  camera, 
  controls, 
  renderer, 
  raycaster,
  scene,
  currentMesh, 
  setCurrentMesh,
  updateDollyZoomBaselineFromCamera,
  requestRender,
  THREE,
  SplatMesh,
} from '../viewer';
import { restoreHomeView, resetViewWithImmersive } from '../cameraUtils';
import { startAnchorTransition, cancelAnchorTransition } from '../cameraAnimations';
import { cancelLoadZoomAnimation } from '../customAnimations';
import { cancelContinuousZoomAnimation, cancelContinuousOrbitAnimation, cancelContinuousVerticalOrbitAnimation } from '../cameraAnimations';
import { handleAutoOrbitInputEnd, handleAutoOrbitInputStart, scheduleAutoOrbit, toggleAutoOrbit } from '../autoOrbit';
import { normalizeAutoOrbitSettings } from '../autoOrbitConfig';
import { startSlideshow, stopSlideshow, isSlideshowPaused } from '../slideshowController';
import { isImmersiveModeActive, pauseImmersiveMode, resumeImmersiveMode } from '../immersiveMode';
import { loadAssetByIndex, loadFromStorageSource, loadNextAsset, loadPrevAsset, resize } from '../fileLoader';
import { resetSplatManager } from '../splatManager';
import { clearBackground } from '../backgroundManager';
import { getSource } from '../storage/index.js';
import { loadR2Settings } from '../storage/r2Settings.js';
import { unlockCredentialVault } from '../storage/credentialVault.js';
import { registerTapListener } from '../utils/tapDetector';
import ViewerEmptyState from './ViewerEmptyState.jsx';
import UploadStatusOverlay from './UploadStatusOverlay.jsx';
import R2UnlockState from './R2UnlockState.jsx';
import TetrominoLoader from './TetrominoLoader.jsx';
import MobileJoystick from './MobileJoystick.jsx';


/** Tags that should not trigger keyboard shortcuts */
const INPUT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']);
const CAMERA_MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE']);
const CAMERA_MOVE_WORLD_UP = new THREE.Vector3(0, 1, 0);
const CAMERA_MOVE_FAST_KEYS = new Set(['ShiftLeft', 'ShiftRight']);
const CAMERA_MOVE_FAST_MULTIPLIER = 4;
const CAMERA_MOVE_SPEED_MULTIPLIERS = {
  slower: 0.5,
  default: 1,
  faster: 2,
};
const CAMERA_LOCK_HOLD_MS = 180;
const CAMERA_LOCK_ORBIT_SPEED = 1.25;
const CAMERA_LOCK_MIN_POLAR_ANGLE = Math.PI * 0.05;
const CAMERA_LOCK_MAX_POLAR_ANGLE = Math.PI * 0.95;
const FORCE_TETROMINO_LOADER_PREVIEW = false;

/**
 * Checks if an event target is an input element.
 * @param {EventTarget} target - Event target to check
 * @returns {boolean} True if target is an input element
 */
const isInputElement = (target) => {
  const tag = target?.tagName;
  return INPUT_TAGS.has(tag) || target?.isContentEditable;
};

/**
 * Formats a 3D point for logging.
 * @param {THREE.Vector3} point - Point to format
 * @returns {string} Formatted string
 */
const formatPoint = (point) => 
  `${point.x.toFixed(2)}, ${point.y.toFixed(2)}, ${point.z.toFixed(2)}`;


function Viewer({ viewerReady, dropOverlay, startEmptyOnInitialCollectionRoute = false }) {
  // Store state
  const debugLoadingMode = useStore((state) => state.debugLoadingMode);
  const metadataMissing = useStore((state) => state.metadataMissing);
  const customMetadataAvailable = useStore((state) => state.customMetadataAvailable);
  const isUploading = useStore((state) => state.isUploading);
  const uploadProgress = useStore((state) => state.uploadProgress);
  const setUploadState = useStore((state) => state.setUploadState);
  const isLoading = useStore((state) => state.isLoading);
  const status = useStore((state) => state.status);
  const loadingInfoEnabled = useStore((state) => state.loadingInfoEnabled);
  const loadingProgress = useStore((state) => state.loadingProgress);
  const loadError = useStore((state) => state.loadError);
  const debugRuntimeLodEnabled = useStore((state) => state.debugRuntimeLodEnabled);
  const assets = useStore((state) => state.assets);
  const currentAssetIndex = useStore((state) => state.currentAssetIndex);
  const activeSourceId = useStore((state) => state.activeSourceId);
  const panelOpen = useStore((state) => state.panelOpen);
  const assetSidebarOpen = useStore((state) => state.assetSidebarOpen);
  const slideshowPlaying = useStore((state) => state.slideshowPlaying);
  const isMobile = useStore((state) => state.isMobile);
  const isPortrait = useStore((state) => state.isPortrait);
  const mobileJoystickEnabled = useStore((state) => state.mobileJoystickEnabled);
  const expandedViewer = useStore((state) => state.expandedViewer);
  const transitionSpeed = useStore((state) => state.transitionSpeed);
  const setAnchorState = useStore((state) => state.setAnchorState);
  const setCustomMetadataControlsVisible = useStore((state) => state.setCustomMetadataControlsVisible);
  const setCameraSettingsExpanded = useStore((state) => state.setCameraSettingsExpanded);
  const setViewerControlsDimmed = useStore((state) => state.setViewerControlsDimmed);
  const setPanelOpen = useStore((state) => state.setPanelOpen);
  const setStatus = useStore((state) => state.setStatus);
  const clearActiveSource = useStore((state) => state.clearActiveSource);
  const setAssets = useStore((state) => state.setAssets);
  const setCurrentAssetIndex = useStore((state) => state.setCurrentAssetIndex);
  const toggleViewerControlsDimmed = useStore((state) => state.toggleViewerControlsDimmed);
  
  // Store actions
  const addLog = useStore((state) => state.addLog);
  const togglePanel = useStore((state) => state.togglePanel);

  const showEmptyState = Boolean(activeSourceId) && assets.length === 0 && !isLoading;
  const activeSource = activeSourceId ? getSource(activeSourceId) : null;
  const r2BaseSettings = activeSource?.type === 'r2-bucket' ? loadR2Settings() : null;
  const requiresR2Unlock = Boolean(
    showEmptyState
    && activeSource?.type === 'r2-bucket'
    && r2BaseSettings?.requiresPassword
    && r2BaseSettings?.accountId === activeSource?.config?.config?.accountId
    && r2BaseSettings?.bucket === activeSource?.config?.config?.bucket
  );

  const handleDismissUploadError = useCallback(() => {
    setUploadState({ isUploading: false, uploadProgress: null });
  }, [setUploadState]);

  const handleOpenCustomMetadataEditor = useCallback(() => {
    setCustomMetadataControlsVisible(true);
    setCameraSettingsExpanded(true);
    setPanelOpen(true);
  }, [setCustomMetadataControlsVisible, setCameraSettingsExpanded, setPanelOpen]);

  const handleUnlockR2Collection = useCallback(async (password) => {
    const vault = await unlockCredentialVault(password);
    if (!vault.success) {
      return { success: false, error: vault.error || 'Vault unlock failed.' };
    }

    if (!activeSource) {
      return { success: false, error: 'Collection source is unavailable.' };
    }

    const connectResult = await activeSource.connect(false);
    if (!connectResult?.success) {
      return { success: false, error: connectResult?.error || 'Failed to reconnect source.' };
    }

    try {
      await loadFromStorageSource(activeSource);
      return { success: true };
    } catch (err) {
      return { success: false, error: err?.message || String(err) };
    }
  }, [activeSource]);

  const handleGoHomeFromR2Lock = useCallback(() => {
    if (window.location.pathname !== '/') {
      window.location.replace('/');
      return;
    }

    clearActiveSource();
    setAssets([]);
    setCurrentAssetIndex(-1);
    resetSplatManager();
    setCurrentMesh(null);
    clearBackground();
    const pageEl = document.querySelector('.page');
    if (pageEl) {
      pageEl.classList.remove('has-glow');
    }
    requestRender();
    setStatus('Returned to home.');
  }, [clearActiveSource, setAssets, setCurrentAssetIndex, setStatus]);
  
  // Ref for viewer container
  const viewerRef = useRef(null);

  const [hasMesh, setHasMesh] = useState(false);
  const hasMeshRef = useRef(false);
  const [hideForInitialCollectionLoad, setHideForInitialCollectionLoad] = useState(startEmptyOnInitialCollectionRoute);
  const [showSlowLoadingNotice, setShowSlowLoadingNotice] = useState(false);
  const slowLoadingTimeoutRef = useRef(null);
  const [currentMeshAssetId, setCurrentMeshAssetId] = useState(null);
  const lastTapTimeRef = useRef(0);
  const cursorIdleTimeoutRef = useRef(null);
  const movementKeysRef = useRef(new Set());
  const movementFastRef = useRef(false);
  const movementFrameRef = useRef(null);
  const movementLastTimeRef = useRef(0);
  const wheelEndTimerRef = useRef(null);
  const spaceHeldRef = useRef(false);
  const cameraLockActiveRef = useRef(false);
  const cameraLockTimerRef = useRef(null);
  const cameraLockPausedImmersiveRef = useRef(false);
  const cameraLockControlsEnabledRef = useRef(null);

  const { hasOriginalMetadata, customMetadataMode } = useStore();

  /**
   * Smoothly shift viewer up when the mobile bottom sheet overlaps it.
   * Only shifts if the overlap is real (viewer bottom > sheet top), and
   * clamps so the viewer top edge never leaves the viewport.
   */
  useEffect(() => {
    const viewerEl = viewerRef.current;
    if (!viewerEl) return;

    // Only relevant in mobile portrait mode
    if (!isMobile || !isPortrait) {
      viewerEl.style.setProperty('--viewer-shift-y', '0px');
      return;
    }

    const SHEET_OPEN_VH = 40; // matches CSS max-height: 40dvh
    const PAGE_PADDING_BOTTOM = 50; // px reserved for closed sheet handle
    const SAFETY_MARGIN = 12; // px gap between viewer bottom and sheet top

    const SKIP_THRESHOLD = 0.8; // don't bother shifting if viewer fills >80% of height
    const EXTRA_CLEARANCE = 100; // extra px to push smaller viewers fully clear

    const computeShift = () => {
      const vh = window.innerHeight;
      const viewerHeight = viewerEl.offsetHeight;

      if (!panelOpen) {
        viewerEl.style.setProperty('--viewer-shift-y', '0px');
        return;
      }

      // Skip shift for near-fullscreen viewers — moving won't help
      if (viewerHeight / vh >= SKIP_THRESHOLD) {
        viewerEl.style.setProperty('--viewer-shift-y', '0px');
        return;
      }

      // The viewer is flex-centered in (vh - PAGE_PADDING_BOTTOM)
      const contentHeight = vh - PAGE_PADDING_BOTTOM;
      const viewerTop = (contentHeight - viewerHeight) / 2;
      const viewerBottom = viewerTop + viewerHeight;

      const sheetHeight = vh * (SHEET_OPEN_VH / 100);
      const sheetTop = vh - sheetHeight;
      const overlap = viewerBottom - sheetTop + SAFETY_MARGIN;

      if (overlap <= 0) {
        viewerEl.style.setProperty('--viewer-shift-y', '0px');
        return;
      }

      // For shorter viewers, add extra clearance so they clear the sheet entirely
      const desiredShift = overlap + EXTRA_CLEARANCE;
      // Cap so viewer top stays at least 4px inside the viewport
      const maxShift = Math.max(0, viewerTop - 4);
      const shift = Math.min(desiredShift, maxShift);

      viewerEl.style.setProperty('--viewer-shift-y', `${-shift}px`);
    };

    computeShift();

    // Recompute on resize (orientation changes, keyboard, etc.)
    window.addEventListener('resize', computeShift);
    return () => {
      window.removeEventListener('resize', computeShift);
    };
  }, [panelOpen, isMobile, isPortrait]);

  const showEmptyUploadStatus = showEmptyState
    && isUploading
    && (uploadProgress?.total || uploadProgress?.upload?.total || uploadProgress?.estimate);

  useEffect(() => {
    if (!metadataMissing) return;
    setViewerControlsDimmed(false);
  }, [metadataMissing, setViewerControlsDimmed]);

  const currentAsset = currentAssetIndex >= 0 ? assets[currentAssetIndex] : null;
  const loadingPercent = Number.isFinite(loadingProgress?.loaded)
    && Number.isFinite(loadingProgress?.total)
    && loadingProgress.total > 0
    ? Math.max(0, Math.min(100, Math.round((loadingProgress.loaded / loadingProgress.total) * 100)))
    : null;
  const formatProgressBytes = (bytes) => {
    if (!Number.isFinite(bytes) || bytes < 0) return null;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };
  const loadedBytes = formatProgressBytes(loadingProgress?.loaded);
  const totalBytes = formatProgressBytes(loadingProgress?.total);
  const loadingDetail = loadingPercent != null
    ? `${loadingPercent}%${loadedBytes && totalBytes ? ` · ${loadedBytes} of ${totalBytes}` : ''}`
    : null;

  useEffect(() => {
    if (!hideForInitialCollectionLoad) return;
    const hasPendingCollectionLoad = Boolean(activeSourceId) && assets.length === 0;
    // Reveal when a collection is clearly loading, when an empty state is known,
    // or when the first mesh has finished loading.
    const shouldRevealViewer = hasPendingCollectionLoad || showEmptyState || (!isLoading && hasMesh);
    if (shouldRevealViewer) {
      if (hasPendingCollectionLoad || showEmptyState) {
        setHideForInitialCollectionLoad(false);
        return;
      }
      // Delay reveal so the viewer's slide-in CSS transition (0.6s + 0.2s delay)
      // and renderer warmup complete while the wrapper is still invisible —
      // avoids a flash of partially-rendered content on direct /collection URL loads.
      const timer = setTimeout(() => setHideForInitialCollectionLoad(false), 650);
      return () => clearTimeout(timer);
    }
  }, [hideForInitialCollectionLoad, activeSourceId, showEmptyState, hasMesh, isLoading, assets.length]);

  useEffect(() => {
    if (!showEmptyState) return;
    if (!currentMesh) return;

    resetSplatManager();
    setCurrentMesh(null);
    clearBackground();
    const pageEl = document.querySelector('.page');
    if (pageEl) {
      pageEl.classList.remove('has-glow');
    }
    requestRender();
  }, [showEmptyState]);

  /**
   * Track mesh loading state - only update state when value changes
   * to avoid unnecessary re-renders during animations
   */
  useEffect(() => {
    const checkMesh = () => {
      const meshPresent = !!currentMesh;
      const meshAssetId = currentMesh?.userData?.assetId || null;
      if (meshPresent !== hasMeshRef.current) {
        hasMeshRef.current = meshPresent;
        setHasMesh(meshPresent);
      }
      setCurrentMeshAssetId((prev) => (prev === meshAssetId ? prev : meshAssetId));
    };
    
    // Check immediately and set up interval to poll
    checkMesh();
    const interval = setInterval(checkMesh, 100);
    
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (slowLoadingTimeoutRef.current) {
      clearTimeout(slowLoadingTimeoutRef.current);
      slowLoadingTimeoutRef.current = null;
    }

    setShowSlowLoadingNotice(false);

    if (slideshowPlaying || loadError) return;

    const targetMeshId = currentAsset?.cacheKey || currentAsset?.baseAssetId || currentAsset?.id || null;
    const waitingForFirstAsset = Boolean(activeSourceId) && assets.length === 0;
    const waitingForTargetAsset = Boolean(targetMeshId) && currentMeshAssetId !== targetMeshId;
    const shouldTrackSlowLoading = !showEmptyState
      && !requiresR2Unlock
      && (isLoading || waitingForFirstAsset || waitingForTargetAsset);

    if (!shouldTrackSlowLoading) return;

    slowLoadingTimeoutRef.current = setTimeout(() => {
      const nextState = useStore.getState();
      if (nextState.slideshowPlaying) return;

      const nextAsset = nextState.currentAssetIndex >= 0
        ? nextState.assets[nextState.currentAssetIndex]
        : null;
      const nextTargetMeshId = nextAsset?.cacheKey || nextAsset?.baseAssetId || nextAsset?.id || null;
      const activeMeshId = currentMesh?.userData?.assetId || null;
      const stillWaitingForFirstAsset = Boolean(nextState.activeSourceId) && (nextState.assets?.length ?? 0) === 0;
      const stillWaitingForTargetAsset = Boolean(nextTargetMeshId) && activeMeshId !== nextTargetMeshId;
      if (nextState.isLoading || stillWaitingForFirstAsset || stillWaitingForTargetAsset) {
        setShowSlowLoadingNotice(true);
      }
    }, 2000);

    return () => {
      if (slowLoadingTimeoutRef.current) {
        clearTimeout(slowLoadingTimeoutRef.current);
        slowLoadingTimeoutRef.current = null;
      }
    };
  }, [activeSourceId, assets.length, currentAsset?.id, currentAsset?.cacheKey, currentAsset?.baseAssetId, currentMeshAssetId, isLoading, showEmptyState, requiresR2Unlock, slideshowPlaying, loadError]);


  /**
   * Handles reset view - uses shared function that handles immersive mode.
   */
  const handleResetView = useCallback(() => {
    resetViewWithImmersive();
  }, []);

  /**
   * Sets up event listeners for viewer interactions.
   * Runs after viewer is initialized.
   */
  useEffect(() => {
    // Wait for viewer to be initialized
    if (!viewerReady || !controls || !renderer) {
      return;
    }

    const shouldIgnoreViewerInput = () => panelOpen || assetSidebarOpen;
    const isSlideshowPlaybackActive = () => useStore.getState().slideshowPlaying;
    const isAutoOrbitControlEnabled = () => {
      const state = useStore.getState();
      return state.isCustomModel && normalizeAutoOrbitSettings(
        state.fileCustomAnimation?.autoOrbit,
      ).enabled;
    };
    const canUseMetadataCameraMovement = () => {
      if (!camera || !controls || !currentMesh) return false;
      if (!(metadataMissing || customMetadataAvailable)) return false;
      if (document.querySelector('.modal-overlay')) return false;
      return true;
    };

    const clearCameraLockTimer = () => {
      if (cameraLockTimerRef.current) {
        clearTimeout(cameraLockTimerRef.current);
        cameraLockTimerRef.current = null;
      }
    };

    const stopCameraMovement = () => {
      movementKeysRef.current.clear();
      movementFastRef.current = false;
      movementLastTimeRef.current = 0;
      if (movementFrameRef.current) {
        cancelAnimationFrame(movementFrameRef.current);
        movementFrameRef.current = null;
      }
    };

    const deactivateCameraLock = () => {
      clearCameraLockTimer();
      if (!cameraLockActiveRef.current) return;

      cameraLockActiveRef.current = false;
      if (controls) {
        controls.enabled = cameraLockControlsEnabledRef.current ?? true;
        controls.update();
      }
      cameraLockControlsEnabledRef.current = null;

      if (cameraLockPausedImmersiveRef.current) {
        resumeImmersiveMode();
        cameraLockPausedImmersiveRef.current = false;
      }
      updateDollyZoomBaselineFromCamera();
      requestRender();
    };

    const activateCameraLock = () => {
      clearCameraLockTimer();
      if (cameraLockActiveRef.current) return true;
      if (!canUseMetadataCameraMovement()) return false;

      cameraLockActiveRef.current = true;
      cancelAnchorTransition();
      cancelLoadZoomAnimation();
      cameraLockControlsEnabledRef.current = controls.enabled;
      controls.enabled = false;

      if (isImmersiveModeActive()) {
        pauseImmersiveMode();
        cameraLockPausedImmersiveRef.current = true;
      }
      return true;
    };

    const stepCameraMovement = (timestamp) => {
      movementFrameRef.current = null;

      if (!canUseMetadataCameraMovement() || movementKeysRef.current.size === 0) {
        stopCameraMovement();
        return;
      }

      const previousTime = movementLastTimeRef.current || timestamp;
      const dt = Math.min(0.05, Math.max(0, (timestamp - previousTime) / 1000));
      movementLastTimeRef.current = timestamp;

      const forward = new THREE.Vector3();
      const right = new THREE.Vector3();
      const up = camera.up?.clone?.().normalize?.() || CAMERA_MOVE_WORLD_UP.clone();
      if (up.lengthSq() < 1e-6) {
        up.copy(CAMERA_MOVE_WORLD_UP);
      }

      const activeKeys = movementKeysRef.current;
      const focusDistance = camera.position.distanceTo(controls.target);
      const isFreeLook = useStore.getState().fileCustomAnimation?.autoOrbit?.mode === 'rotate';
      const baseSpeedMultiplier = CAMERA_MOVE_SPEED_MULTIPLIERS[
        useStore.getState().cameraMovementSpeed
      ] ?? CAMERA_MOVE_SPEED_MULTIPLIERS.default;
      const speedMultiplier = baseSpeedMultiplier
        * (movementFastRef.current ? CAMERA_MOVE_FAST_MULTIPLIER : 1);

      if (cameraLockActiveRef.current) {
        if (isFreeLook && focusDistance > 1e-6) {
          const direction = controls.target.clone().sub(camera.position).normalize();
          const orbitStep = CAMERA_LOCK_ORBIT_SPEED * speedMultiplier * dt;
          const cameraRight = new THREE.Vector3().crossVectors(direction, up).normalize();
          if (activeKeys.has('KeyD')) direction.applyAxisAngle(up, -orbitStep);
          if (activeKeys.has('KeyA')) direction.applyAxisAngle(up, orbitStep);
          if (cameraRight.lengthSq() > 1e-6) {
            if (activeKeys.has('KeyQ')) direction.applyAxisAngle(cameraRight, orbitStep);
            if (activeKeys.has('KeyE')) direction.applyAxisAngle(cameraRight, -orbitStep);
          }
          controls.target.copy(camera.position).addScaledVector(direction, focusDistance);
        } else {
          const orbitOffset = camera.position.clone().sub(controls.target);
          if (orbitOffset.lengthSq() > 1e-6) {
          const orbit = new THREE.Spherical().setFromVector3(orbitOffset);
          const orbitStep = CAMERA_LOCK_ORBIT_SPEED * speedMultiplier * dt;
          if (activeKeys.has('KeyD')) orbit.theta += orbitStep;
          if (activeKeys.has('KeyA')) orbit.theta -= orbitStep;
          if (activeKeys.has('KeyQ')) orbit.phi = Math.max(CAMERA_LOCK_MIN_POLAR_ANGLE, orbit.phi - orbitStep);
          if (activeKeys.has('KeyE')) orbit.phi = Math.min(CAMERA_LOCK_MAX_POLAR_ANGLE, orbit.phi + orbitStep);
          camera.position.copy(controls.target).add(new THREE.Vector3().setFromSpherical(orbit));
          }
        }

        camera.getWorldDirection(forward).normalize();
        if (forward.lengthSq() > 1e-6) {
          const moveSpeed = Math.max(0.1, focusDistance * 0.9) * speedMultiplier;
          const moveDelta = forward.multiplyScalar(moveSpeed * dt);
          if (activeKeys.has('KeyW')) {
            camera.position.add(moveDelta);
            controls.target.add(moveDelta);
          }
          if (activeKeys.has('KeyS')) {
            camera.position.sub(moveDelta);
            controls.target.sub(moveDelta);
          }
        }
        camera.lookAt(controls.target);
        camera.updateMatrixWorld();
        updateDollyZoomBaselineFromCamera();
        requestRender();
      } else {
        camera.getWorldDirection(forward).normalize();
        right.crossVectors(forward, up).normalize();
        if (right.lengthSq() < 1e-6) {
          right.crossVectors(forward, CAMERA_MOVE_WORLD_UP).normalize();
        }

        const movement = new THREE.Vector3();
        const horizontalForward = forward.setY(0);
        if (horizontalForward.lengthSq() > 1e-6) {
          horizontalForward.normalize();
          if (activeKeys.has('KeyW')) movement.add(horizontalForward);
          if (activeKeys.has('KeyS')) movement.sub(horizontalForward);
        }
        if (activeKeys.has('KeyD')) movement.add(right);
        if (activeKeys.has('KeyA')) movement.sub(right);
        if (activeKeys.has('KeyQ')) movement.add(up);
        if (activeKeys.has('KeyE')) movement.sub(up);

        if (movement.lengthSq() <= 0) {
          movementFrameRef.current = requestAnimationFrame(stepCameraMovement);
          return;
        }
        movement.normalize();
        const focusDistance = camera.position.distanceTo(controls.target);
        const moveSpeed = Math.max(0.1, focusDistance * 0.9)
          * speedMultiplier;
        const delta = movement.multiplyScalar(moveSpeed * dt);
        camera.position.add(delta);
        controls.target.add(delta);
        controls.update();
        updateDollyZoomBaselineFromCamera();
        requestRender();
      }

      if (movementKeysRef.current.size > 0) {
        movementFrameRef.current = requestAnimationFrame(stepCameraMovement);
      }
    };

    const startCameraMovementLoop = () => {
      if (movementFrameRef.current || movementKeysRef.current.size === 0) return;
      movementLastTimeRef.current = 0;
      movementFrameRef.current = requestAnimationFrame(stepCameraMovement);
    };

    const handleTap = () => {
      const now = Date.now();
      if (now - lastTapTimeRef.current < 300) return;
      lastTapTimeRef.current = now;

      if (isSlideshowPlaybackActive()) {
        stopSlideshow();
        return;
      }

      if (metadataMissing || useStore.getState().customMetadataControlsVisible) {
        return;
      }
      toggleViewerControlsDimmed();
    };

    const unregisterTapListener = registerTapListener(renderer.domElement, {
      onTap: handleTap,
      shouldIgnore: shouldIgnoreViewerInput,
      maxDurationMs: 500,
      maxMovePx: 10,
    });

    const LONG_PRESS_MS = 400;
    const LONG_PRESS_MOVE_TOLERANCE_PX = 10;
    const longPressState = {
      pointerId: null,
      startX: 0,
      startY: 0,
      moved: false,
      triggered: false,
      timeoutId: null,
    };

    const clearLongPressTimer = () => {
      if (longPressState.timeoutId) {
        clearTimeout(longPressState.timeoutId);
        longPressState.timeoutId = null;
      }
    };

    const cancelLongPress = () => {
      clearLongPressTimer();
      longPressState.pointerId = null;
      longPressState.moved = false;
      longPressState.triggered = false;
    };

    const handleLongPressPointerDown = (event) => {
      if (shouldIgnoreViewerInput()) return;
      if (event.button != null && event.button !== 0) return;
      if (longPressState.pointerId != null) return;

      longPressState.pointerId = event.pointerId;
      longPressState.startX = event.clientX;
      longPressState.startY = event.clientY;
      longPressState.moved = false;
      longPressState.triggered = false;

      clearLongPressTimer();
      longPressState.timeoutId = setTimeout(() => {
        if (longPressState.pointerId == null || longPressState.moved) return;
        longPressState.triggered = true;
        handleResetView();
      }, LONG_PRESS_MS);
    };

    const handleLongPressPointerMove = (event) => {
      if (longPressState.pointerId == null) return;
      if (event.pointerId !== longPressState.pointerId) return;
      if (longPressState.moved) return;

      const dx = event.clientX - longPressState.startX;
      const dy = event.clientY - longPressState.startY;
      if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_TOLERANCE_PX) {
        longPressState.moved = true;
        clearLongPressTimer();
      }
    };

    const handleLongPressPointerUp = (event) => {
      if (longPressState.pointerId == null) return;
      if (event.pointerId !== longPressState.pointerId) return;
      cancelLongPress();
    };

    const handleLongPressPointerCancel = (event) => {
      if (longPressState.pointerId == null) return;
      if (event.pointerId !== longPressState.pointerId) return;
      cancelLongPress();
    };

    /**
     * Cancels any running load zoom animation.
     * Called on user interaction to allow manual control.
     */
    const cancelLoadZoomOnUserInput = () => {
      if (shouldIgnoreViewerInput()) return;
      handleAutoOrbitInputStart();
      cancelLoadZoomAnimation();
      const st = useStore.getState();
      if (st.slideshowPlaying) {
        // Auto-pause — preserves tweens + timer for glide-back resume
        stopSlideshow();
      } else if (!isSlideshowPaused()) {
        // Not in a slideshow session — kill continuous tweens normally.
        // Guard: if we're paused (snapshot exists), leave tweens alone
        // so resume can glide back and continue from where it left off.
        cancelContinuousZoomAnimation();
        cancelContinuousOrbitAnimation();
        cancelContinuousVerticalOrbitAnimation();
      }
    };

    // OrbitControls does not emit an end event for wheel zoom. Debounce the
    // wheel stream so auto orbit resumes once the gesture has settled.
    const handleWheelInput = () => {
      cancelLoadZoomOnUserInput();
      if (wheelEndTimerRef.current) {
        clearTimeout(wheelEndTimerRef.current);
      }
      wheelEndTimerRef.current = setTimeout(() => {
        wheelEndTimerRef.current = null;
        handleAutoOrbitInputEnd();
      }, 120);
    };

    // Cancel animation on any user input
    controls.addEventListener('start', cancelLoadZoomOnUserInput);
    controls.addEventListener('end', handleAutoOrbitInputEnd);
    renderer.domElement.addEventListener('pointerdown', cancelLoadZoomOnUserInput);
    renderer.domElement.addEventListener('wheel', handleWheelInput, { passive: true });
    renderer.domElement.addEventListener('touchstart', cancelLoadZoomOnUserInput);
    renderer.domElement.addEventListener('pointerdown', handleLongPressPointerDown, { passive: true });
    renderer.domElement.addEventListener('pointermove', handleLongPressPointerMove, { passive: true });
    renderer.domElement.addEventListener('pointerup', handleLongPressPointerUp, { passive: true });
    renderer.domElement.addEventListener('pointercancel', handleLongPressPointerCancel, { passive: true });

    /**
     * Handles double-click to set new orbit anchor point.
     * Raycasts to find splat under cursor and animates to that point.
     * @param {MouseEvent} event - Double-click event
     */
    const handleDoubleClick = (event) => {
      if (!currentMesh) return;

      // Convert screen coordinates to normalized device coordinates
      const rect = renderer.domElement.getBoundingClientRect();
      const mouse = new THREE.Vector2(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -((event.clientY - rect.top) / rect.height) * 2 + 1
      );

      // Raycast to find splat intersection
      raycaster.setFromCamera(mouse, camera);
      const intersects = [];
      raycaster.intersectObjects(scene.children, true, intersects);
      const splatHit = intersects.find((i) => i.object instanceof SplatMesh) ?? null;

      if (splatHit) {
        handleAutoOrbitInputStart();
        // Animate to hit point
        startAnchorTransition(splatHit.point, {
          duration: 700,
          onComplete: () => {
            updateDollyZoomBaselineFromCamera();
            requestRender();
            scheduleAutoOrbit();
          },
        });
        setAnchorState({
          active: true,
          distance: typeof splatHit.distance === 'number' ? splatHit.distance : null,
        });
        const distanceText = splatHit.distance != null 
          ? ` (distance: ${splatHit.distance.toFixed(2)})` 
          : '';
        addLog(`Anchor set: ${formatPoint(splatHit.point)}${distanceText}`);
      } else {
        addLog('No splat found under cursor for anchor');
      }
    };

    renderer.domElement.addEventListener('dblclick', handleDoubleClick);

    let freeLookPointerId = null;
    let freeLookPointerX = 0;
    let freeLookPointerY = 0;

    const isFreeLookActive = () => (
      useStore.getState().fileCustomAnimation?.autoOrbit?.mode === 'rotate'
    );

    const handleFreeLookPointerDown = (event) => {
      if (event.button !== 0 || event.pointerType !== 'mouse') return;
      if (!isFreeLookActive() || !canUseMetadataCameraMovement()) return;
      freeLookPointerId = event.pointerId;
      freeLookPointerX = event.clientX;
      freeLookPointerY = event.clientY;
      renderer.domElement.setPointerCapture?.(event.pointerId);
    };

    const handleFreeLookPointerMove = (event) => {
      if (event.pointerId !== freeLookPointerId || !camera || !controls) return;

      const deltaX = event.clientX - freeLookPointerX;
      const deltaY = event.clientY - freeLookPointerY;
      freeLookPointerX = event.clientX;
      freeLookPointerY = event.clientY;
      if (deltaX === 0 && deltaY === 0) return;

      const focusDistance = camera.position.distanceTo(controls.target);
      if (focusDistance <= 1e-6) return;
      const direction = controls.target.clone().sub(camera.position).normalize();
      const cameraUp = camera.up.clone().normalize();
      const cameraRight = new THREE.Vector3().crossVectors(direction, cameraUp).normalize();
      const sensitivity = controls.rotateSpeed * 0.005;
      direction.applyAxisAngle(cameraUp, -deltaX * sensitivity);
      if (cameraRight.lengthSq() > 1e-6) {
        direction.applyAxisAngle(cameraRight, -deltaY * sensitivity);
      }
      controls.target.copy(camera.position).addScaledVector(direction, focusDistance);
      camera.lookAt(controls.target);
      camera.updateMatrixWorld();
      controls.update();
      updateDollyZoomBaselineFromCamera();
      requestRender();
    };

    const handleFreeLookPointerUp = (event) => {
      if (event.pointerId !== freeLookPointerId) return;
      renderer.domElement.releasePointerCapture?.(event.pointerId);
      freeLookPointerId = null;
      handleAutoOrbitInputEnd();
    };

    renderer.domElement.addEventListener('pointerdown', handleFreeLookPointerDown);
    renderer.domElement.addEventListener('pointermove', handleFreeLookPointerMove);
    renderer.domElement.addEventListener('pointerup', handleFreeLookPointerUp);
    renderer.domElement.addEventListener('pointercancel', handleFreeLookPointerUp);

    /**
     * Global keyboard shortcuts handler.
     * - T: Toggle side panel
     * - Space: Reset to home view
     * - Arrow keys: Navigate between assets
     * @param {KeyboardEvent} event - Keyboard event
     */
    const handleKeydown = (event) => {
      // Ignore when typing in input fields
      if (isInputElement(event.target)) {
        return;
      }

      if (document.querySelector('.modal-overlay')) {
        stopCameraMovement();
        deactivateCameraLock();
        return;
      }

      cancelLoadZoomAnimation();

      if (CAMERA_MOVE_FAST_KEYS.has(event.code) && canUseMetadataCameraMovement()) {
        movementFastRef.current = true;
        if (movementKeysRef.current.size > 0) {
          startCameraMovementLoop();
        }
        return;
      }

      if (CAMERA_MOVE_KEYS.has(event.code) && canUseMetadataCameraMovement()) {
        event.preventDefault();
        handleAutoOrbitInputStart();
        if (spaceHeldRef.current && isSlideshowPlaybackActive()) {
          stopSlideshow();
        }
        if (spaceHeldRef.current && !activateCameraLock()) return;
        movementKeysRef.current.add(event.code);
        movementFastRef.current = event.shiftKey || movementFastRef.current;
        startCameraMovementLoop();
        return;
      }


      if (event.code === 'KeyR' || event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        restoreHomeView();
        return;
      }

      if (event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault();
        if (event.repeat || spaceHeldRef.current) return;
        spaceHeldRef.current = true;
        if (canUseMetadataCameraMovement()) {
          cameraLockTimerRef.current = setTimeout(() => {
            if (spaceHeldRef.current) activateCameraLock();
          }, CAMERA_LOCK_HOLD_MS);
        }
        return;
      }

      // Arrow key navigation
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        loadNextAsset();
        return;
      }

      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        loadPrevAsset();
        return;
      }
    };

    const handleKeyup = (event) => {
      if (event.code === 'Space') {
        const wasLocked = cameraLockActiveRef.current;
        spaceHeldRef.current = false;
        clearCameraLockTimer();
        stopCameraMovement();
        deactivateCameraLock();
        if (!wasLocked) {
          if (isAutoOrbitControlEnabled()) {
            toggleAutoOrbit();
          } else if (isSlideshowPlaybackActive()) {
            stopSlideshow();
          } else {
            startSlideshow();
          }
        }
        return;
      }
      if (CAMERA_MOVE_FAST_KEYS.has(event.code)) {
        movementFastRef.current = false;
        return;
      }
      if (!CAMERA_MOVE_KEYS.has(event.code)) return;
      movementKeysRef.current.delete(event.code);
      if (movementKeysRef.current.size === 0) {
        stopCameraMovement();
        handleAutoOrbitInputEnd();
      }
    };

    const handleWindowBlur = () => {
      spaceHeldRef.current = false;
      stopCameraMovement();
      deactivateCameraLock();
    };

    const handleVisibilityChange = () => {
      if (document.hidden || document.querySelector('.modal-overlay')) {
        spaceHeldRef.current = false;
        stopCameraMovement();
        deactivateCameraLock();
      }
    };

    document.addEventListener('keydown', handleKeydown);
    document.addEventListener('keyup', handleKeyup);
    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      spaceHeldRef.current = false;
      stopCameraMovement();
      deactivateCameraLock();
      if (controls) {
        controls.removeEventListener('start', cancelLoadZoomOnUserInput);
        controls.removeEventListener('end', handleAutoOrbitInputEnd);
      }
      if (renderer?.domElement) {
        renderer.domElement.removeEventListener('pointerdown', cancelLoadZoomOnUserInput);
        renderer.domElement.removeEventListener('wheel', handleWheelInput);
        renderer.domElement.removeEventListener('touchstart', cancelLoadZoomOnUserInput);
        renderer.domElement.removeEventListener('pointerdown', handleLongPressPointerDown);
        renderer.domElement.removeEventListener('pointermove', handleLongPressPointerMove);
        renderer.domElement.removeEventListener('pointerup', handleLongPressPointerUp);
        renderer.domElement.removeEventListener('pointercancel', handleLongPressPointerCancel);
        renderer.domElement.removeEventListener('dblclick', handleDoubleClick);
        renderer.domElement.removeEventListener('pointerdown', handleFreeLookPointerDown);
        renderer.domElement.removeEventListener('pointermove', handleFreeLookPointerMove);
        renderer.domElement.removeEventListener('pointerup', handleFreeLookPointerUp);
        renderer.domElement.removeEventListener('pointercancel', handleFreeLookPointerUp);
      }
      if (wheelEndTimerRef.current) {
        clearTimeout(wheelEndTimerRef.current);
        wheelEndTimerRef.current = null;
      }
      clearLongPressTimer();
      document.removeEventListener('keydown', handleKeydown);
      document.removeEventListener('keyup', handleKeyup);
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unregisterTapListener();
    };
  }, [viewerReady, addLog, togglePanel, setAnchorState, panelOpen, assetSidebarOpen, metadataMissing, customMetadataAvailable, toggleViewerControlsDimmed, handleResetView]);

  useEffect(() => {
    const viewerEl = viewerRef.current;
    if (!viewerEl) return;

    const CURSOR_IDLE_MS = 500;

    const clearCursorTimeout = () => {
      if (cursorIdleTimeoutRef.current) {
        clearTimeout(cursorIdleTimeoutRef.current);
        cursorIdleTimeoutRef.current = null;
      }
    };

    const showCursor = () => {
      viewerEl.classList.remove('cursor-hidden');
    };

    const hideCursor = () => {
      viewerEl.classList.add('cursor-hidden');
    };

    const scheduleCursorHide = () => {
      if (!slideshowPlaying) return;
      clearCursorTimeout();
      showCursor();
      cursorIdleTimeoutRef.current = setTimeout(() => {
        if (slideshowPlaying) {
          hideCursor();
        }
      }, CURSOR_IDLE_MS);
    };

    const handleActivity = () => {
      if (!slideshowPlaying) return;
      scheduleCursorHide();
    };

    if (slideshowPlaying) {
      scheduleCursorHide();
    } else {
      clearCursorTimeout();
      showCursor();
    }

    viewerEl.addEventListener('pointermove', handleActivity);
    viewerEl.addEventListener('pointerdown', handleActivity);
    viewerEl.addEventListener('wheel', handleActivity, { passive: true });
    viewerEl.addEventListener('touchstart', handleActivity, { passive: true });
    document.addEventListener('keydown', handleActivity);

    return () => {
      clearCursorTimeout();
      viewerEl.classList.remove('cursor-hidden');
      viewerEl.removeEventListener('pointermove', handleActivity);
      viewerEl.removeEventListener('pointerdown', handleActivity);
      viewerEl.removeEventListener('wheel', handleActivity);
      viewerEl.removeEventListener('touchstart', handleActivity);
      document.removeEventListener('keydown', handleActivity);
    };
  }, [slideshowPlaying]);

  return (
    <div class={`viewer-shell ${expandedViewer ? 'is-expanded' : ''}`} ref={viewerRef}>
      <div id="viewer" class={`viewer ${debugLoadingMode ? 'loading' : ''} ${showEmptyState ? 'is-empty' : ''} ${hideForInitialCollectionLoad && !showEmptyState ? 'initial-collection-empty' : ''} ${expandedViewer ? 'is-expanded' : ''} ${transitionSpeed === 'snappy' ? 'speed-snappy' : ''}`}>
        <div class="loading-overlay">
        </div>
      </div>
      <div class="viewer-overlays">
        {dropOverlay}
        {mobileJoystickEnabled && hasMesh && !panelOpen && !assetSidebarOpen && (
          <MobileJoystick />
        )}
        {(FORCE_TETROMINO_LOADER_PREVIEW || showSlowLoadingNotice) && <TetrominoLoader />}
        {requiresR2Unlock && (
          <R2UnlockState
            sourceName={activeSource?.name}
            onUnlock={handleUnlockR2Collection}
            onBack={handleGoHomeFromR2Lock}
          />
        )}
        {showEmptyState && !showEmptyUploadStatus && !requiresR2Unlock && (
          <ViewerEmptyState source={activeSource} />
        )}
        {showEmptyUploadStatus && (
          <div class="viewer-empty-state">
            <UploadStatusOverlay
              isUploading={isUploading}
              uploadProgress={uploadProgress}
              variant="first-load"
              onDismiss={handleDismissUploadError}
            />
          </div>
        )}
        {!showEmptyState && (
          <UploadStatusOverlay
            isUploading={isUploading}
            uploadProgress={uploadProgress}
            onDismiss={handleDismissUploadError}
          />
        )}
        {metadataMissing && (
          <div class="metadata-warning">
            <span>No metadata detected.</span>
            <button
              type="button"
              class="metadata-action-btn"
              onClick={handleOpenCustomMetadataEditor}
            >
              Adjust custom camera
            </button>
          </div>
        )}
        {!hasOriginalMetadata && customMetadataMode && (
          <div className="metadata-missing-overlay" >
            <div className="metadata-missing-badge">
              <span className="metadata-missing-icon">⚠️</span>
              <span className="metadata-missing-text">
                No metadata detected
              </span>
            </div>
            <div className="metadata-missing-hint">
              Adjust custom camera to save a new view
            </div>
            <button
              type="button"
              className="metadata-action-btn"
              onClick={handleOpenCustomMetadataEditor}
            >
              Adjust custom camera
            </button>
          </div>
        )}
        {loadError && loadError.id === currentAsset?.id && !isLoading && (
          <div className="metadata-warning" role="alert">
            <span>
              <strong>Could not load {loadError.name}</strong>
              {hasMesh && <><br /><small>Still showing the previous scene.</small></>}
            </span>
            <button
              type="button"
              className="metadata-action-btn"
              onClick={() => void loadAssetByIndex(currentAssetIndex)}
            >
              Try again
            </button>
          </div>
        )}
        {((loadingInfoEnabled && isLoading) || showSlowLoadingNotice) && (
          <div className={`metadata-warning loading-status-notice${loadingInfoEnabled ? ' is-verbose' : ''}`}>
            <span className="large-file-spinner" aria-hidden="true" />
            <span>
              <strong>{loadingInfoEnabled ? (loadingProgress?.message || status || 'Loading...') : (status || 'Loading...')}</strong>
              {loadingInfoEnabled && loadingDetail && <small>{loadingDetail}</small>}
              {loadingInfoEnabled && (
                <span
                  className={`loading-progress-track${loadingPercent == null ? ' is-indeterminate' : ''}`}
                  role="progressbar"
                  aria-label={loadingProgress?.message || 'Loading'}
                  aria-valuemin="0"
                  aria-valuemax="100"
                  aria-valuenow={loadingPercent ?? undefined}
                >
                  <span className="loading-progress-fill" style={loadingPercent != null ? { width: `${loadingPercent}%` } : undefined} />
                </span>
              )}
              {debugRuntimeLodEnabled && (loadingProgress?.stage === 'spark' || status?.includes('LoD')) && (
                <small>Building the detail hierarchy. Large scenes can take several seconds per million splats.</small>
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

export default Viewer;
