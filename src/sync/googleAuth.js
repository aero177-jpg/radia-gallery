/**
 * Google access tokens for the web/PWA build, via Google Identity Services.
 * Tokens live in memory only and last about an hour.
 *
 * Google blocks this flow inside embedded web views, so a native build must
 * call setTokenProvider() with its own sign-in.
 */

const GIS_SRC = 'https://accounts.google.com/gsi/client';
const DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const EXPIRY_MARGIN_MS = 60 * 1000;

const CLIENT_ID = String(import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim();

let gisPromise = null;
let cachedToken = null;

/** Thrown when a token is needed but the user has to act to get one. */
export class SignInRequiredError extends Error {
  constructor(message = 'Sign in to Google to finish syncing.') {
    super(message);
    this.name = 'SignInRequiredError';
  }
}

/** Load Google's script. Call early so the popup opens within the click. */
export const preloadGoogleAuth = () => {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisPromise) return gisPromise;

  gisPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      gisPromise = null;
      reject(new Error('Could not reach Google sign-in. Check your connection.'));
    };
    document.head.appendChild(script);
  });
  return gisPromise;
};

const requestWebToken = async ({ loginHint }) => {
  await preloadGoogleAuth();
  const { oauth2 } = window.google.accounts;

  return new Promise((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: DRIVE_APPDATA_SCOPE,
      callback: (response) => {
        if (response.error) {
          reject(new SignInRequiredError(response.error_description || 'Google sign-in failed.'));
          return;
        }
        if (!oauth2.hasGrantedAllScopes(response, DRIVE_APPDATA_SCOPE)) {
          reject(new SignInRequiredError('Radia needs permission to store its own data in Drive.'));
          return;
        }
        resolve({
          accessToken: response.access_token,
          expiresInMs: Number(response.expires_in) * 1000,
        });
      },
      error_callback: (error) => {
        reject(new SignInRequiredError(error?.type === 'popup_failed_to_open'
          ? 'The Google sign-in popup was blocked.'
          : 'Google sign-in was closed before it finished.'));
      },
    });
    // An empty prompt skips the consent screen once access has been granted.
    client.requestAccessToken({ prompt: '', ...(loginHint ? { login_hint: loginHint } : {}) });
  });
};

let tokenProvider = CLIENT_ID ? requestWebToken : null;

/** @param {(options: { loginHint: string }) => Promise<{ accessToken: string, expiresInMs: number }>} provider */
export const setTokenProvider = (provider) => {
  tokenProvider = provider;
  cachedToken = null;
};

export const isGoogleAuthConfigured = () => Boolean(tokenProvider);

export const clearAccessToken = () => {
  cachedToken = null;
};

/** Returns a token, opening Google's popup only when `interactive` is set. */
export const getAccessToken = async ({ interactive = false, loginHint = '' } = {}) => {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.value;
  if (!interactive || !tokenProvider) throw new SignInRequiredError();

  const { accessToken, expiresInMs } = await tokenProvider({ loginHint });
  cachedToken = { value: accessToken, expiresAt: Date.now() + expiresInMs - EXPIRY_MARGIN_MS };
  return accessToken;
};
