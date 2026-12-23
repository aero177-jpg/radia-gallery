/**
 * Remote import utilities.
 * Validates, fetches, and imports a transfer bundle from a public URL.
 */

import { validateTransferBundle, validateTransferManifest, importTransferBundleFromBuffer, importTransferManifest } from './debugTransfer.js';

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

export const resolveImportPayloadUrl = (url) => {
  if (!url || typeof url !== 'string') return '';

  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    const importValue = parsed.searchParams.get('import');
    if (importValue) {
      return importValue;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
};

export const extractTransferManifestFromPayload = (payload) => {
  const seen = new Set();
  const queue = [payload];
  let depth = 0;

  while (queue.length && depth < 5) {
    const levelSize = queue.length;
    for (let index = 0; index < levelSize; index += 1) {
      const current = queue.shift();
      if (!current || typeof current !== 'object') continue;
      if (seen.has(current)) continue;
      seen.add(current);

      const check = validateTransferManifest(current);
      if (check.valid) {
        return current;
      }

      if (Array.isArray(current)) {
        for (const item of current) {
          if (item && typeof item === 'object') {
            queue.push(item);
          }
        }
        continue;
      }

      for (const value of Object.values(current)) {
        if (value && typeof value === 'object') {
          queue.push(value);
        }
      }
    }
    depth += 1;
  }

  return null;
};

/**
 * Basic validation of an import URL.
 * Must be a well-formed HTTPS URL (localhost HTTP allowed for dev).
 */
export const validateImportUrl = (url) => {
  if (!url || typeof url !== 'string') {
    return { valid: false, error: 'URL is required.' };
  }

  const trimmed = url.trim();
  if (trimmed.length > 2048) {
    return { valid: false, error: 'URL is too long (max 2048 characters).' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid URL format.' };
  }

  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    return { valid: false, error: 'URL must use HTTPS.' };
  }

  return { valid: true, error: null };
};

/**
 * Fetch a remote ZIP bundle with size-limit enforcement.
 * Returns an ArrayBuffer on success, throws on failure.
 */
export const fetchRemoteBundle = async (url, { maxBytes = DEFAULT_MAX_BYTES } = {}) => {
  const trimmed = url.trim();

  const response = await fetch(trimmed, { mode: 'cors', redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`Fetch failed: ${response.status} ${response.statusText}`);
  }

  // Pre-check Content-Length header if available
  const contentLength = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    // Abort body consumption
    response.body?.cancel?.();
    throw new Error(`File too large (${(contentLength / 1024 / 1024).toFixed(1)} MB). Maximum is ${(maxBytes / 1024 / 1024).toFixed(0)} MB.`);
  }

  // Stream-based size guard for servers that omit Content-Length
  if (response.body) {
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw new Error(`File too large (exceeded ${(maxBytes / 1024 / 1024).toFixed(0)} MB limit).`);
      }
      chunks.push(value);
    }

    // Concatenate into single ArrayBuffer
    const combined = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined.buffer;
  }

  // Fallback: use arrayBuffer() for environments without ReadableStream body
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(`File too large (${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB). Maximum is ${(maxBytes / 1024 / 1024).toFixed(0)} MB.`);
  }
  return buffer;
};

/**
 * Validate the URL, fetch it and check the bundle, without changing anything.
 * Returns the manifest and `run(options)`, which does the import.
 */
export const fetchBundleFromUrl = async (url, { maxBytes = DEFAULT_MAX_BYTES } = {}) => {
  const urlCheck = validateImportUrl(url);
  if (!urlCheck.valid) {
    throw new Error(urlCheck.error);
  }

  const buffer = await fetchRemoteBundle(url, { maxBytes });

  let parsedJson = null;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(buffer));
  } catch {
    // Not JSON, so it should be a ZIP
  }

  if (parsedJson !== null) {
    const manifest = extractTransferManifestFromPayload(parsedJson);
    if (!manifest) {
      throw new Error('Invalid JSON bundle: no Radia transfer manifest found');
    }
    return { manifest, hasPreviews: false, run: (options) => importTransferManifest(manifest, options) };
  }

  const validation = validateTransferBundle(buffer);
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  return {
    manifest: validation.manifest,
    hasPreviews: true,
    run: (options) => importTransferBundleFromBuffer(buffer, options),
  };
};

/** Fetch and import in one step, for an import the user started from inside the app. */
export const importBundleFromUrl = async (url, options = {}) => (await fetchBundleFromUrl(url, options)).run();

/**
 * Build a shareable import URL from a remote ZIP location.
 * Uses ?import= query parameter on the current origin.
 */
export const buildShareLink = (zipUrl) => {
  const base = window.location.origin;
  return `${base}?import=${encodeURIComponent(zipUrl.trim())}`;
};

/**
 * Build a shareable embed URL from a hosted transfer or embed payload URL.
 * Uses embed.html with a ?payload= query parameter.
 */
export const buildEmbedLink = (payloadUrl) => {
  const target = new URL('embed.html', window.location.href);
  target.searchParams.set('payload', resolveImportPayloadUrl(payloadUrl));
  return target.toString();
};

/**
 * Read a pending ?import= URL from the current page URL.
 * Returns the decoded URL string, or null if not present.
 */
export const getImportUrlFromLocation = () => {
  try {
    const params = new URLSearchParams(window.location.search);
    const value = params.get('import');
    return value || null;
  } catch {
    return null;
  }
};

/**
 * Strip the ?import= parameter from the browser URL without navigation.
 */
export const clearImportUrlFromLocation = () => {
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('import');
    const cleaned = url.pathname + (url.search || '') + url.hash;
    window.history.replaceState(null, '', cleaned);
  } catch {
    // Silently ignore
  }
};
