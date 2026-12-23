/** Google sign-in for the Android app, through GoogleDriveAuthPlugin.java. */

import { Capacitor, registerPlugin } from '@capacitor/core';
import { SignInRequiredError, setTokenProvider } from './googleAuth.js';

// Play services keeps its own token cache and does not report an expiry, so
// ask again often. Repeat requests are local and silent.
const TOKEN_REUSE_MS = 6 * 60 * 1000;

const GoogleDriveAuth = registerPlugin('GoogleDriveAuth');

const requestNativeToken = async ({ interactive }) => {
  try {
    const { accessToken } = await GoogleDriveAuth.getToken({ interactive });
    return { accessToken, expiresInMs: TOKEN_REUSE_MS };
  } catch (error) {
    if (error?.code === 'SIGN_IN_REQUIRED') throw new SignInRequiredError(error.message);
    throw error;
  }
};

/** Call before initDriveSync(). Does nothing on the web. */
export const setupNativeGoogleAuth = () => {
  if (Capacitor.getPlatform() !== 'android') return;
  setTokenProvider(requestNativeToken, {
    silent: true,
    onTokenRejected: (accessToken) => GoogleDriveAuth.clearToken({ accessToken }),
  });
};
