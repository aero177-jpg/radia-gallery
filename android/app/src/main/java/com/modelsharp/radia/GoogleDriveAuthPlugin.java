package com.modelsharp.radia;

import android.app.Activity;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.CommonStatusCodes;
import com.google.android.gms.common.api.Scope;
import java.util.Collections;

/**
 * Access tokens for the app's private Drive folder. Google matches the app by
 * package name and signing key, so there is no client ID here.
 * Used by src/sync/nativeGoogleAuth.js.
 */
@CapacitorPlugin(name = "GoogleDriveAuth")
public class GoogleDriveAuthPlugin extends Plugin {

    private static final String DRIVE_APPDATA_SCOPE = "https://www.googleapis.com/auth/drive.appdata";

    private static final String CLOSED_MESSAGE = "Google sign-in was closed before it finished.";

    private ActivityResultLauncher<IntentSenderRequest> consentLauncher;
    private PluginCall consentCall;

    @Override
    public void load() {
        consentLauncher = bridge.registerForActivityResult(
            new ActivityResultContracts.StartIntentSenderForResult(),
            (result) -> {
                PluginCall call = consentCall;
                consentCall = null;
                if (call == null) return;
                // A setup error also arrives as "cancelled", with the reason in the data.
                if (result.getData() == null) {
                    call.reject(CLOSED_MESSAGE, "SIGN_IN_REQUIRED");
                    return;
                }
                try {
                    resolveToken(
                        call,
                        Identity.getAuthorizationClient(getActivity()).getAuthorizationResultFromIntent(result.getData())
                    );
                } catch (ApiException error) {
                    rejectWith(call, error);
                }
            }
        );
    }

    /** Silent once access was granted. Only shows Google's screen if `interactive`. */
    @PluginMethod
    public void getToken(PluginCall call) {
        boolean interactive = Boolean.TRUE.equals(call.getBoolean("interactive", false));
        AuthorizationRequest request = AuthorizationRequest.builder()
            .setRequestedScopes(Collections.singletonList(new Scope(DRIVE_APPDATA_SCOPE)))
            .build();

        Activity activity = getActivity();
        Identity.getAuthorizationClient(activity)
            .authorize(request)
            .addOnSuccessListener(activity, (result) -> {
                if (!result.hasResolution()) {
                    resolveToken(call, result);
                } else if (!interactive || result.getPendingIntent() == null) {
                    call.reject("Sign in to Google to finish syncing.", "SIGN_IN_REQUIRED");
                } else if (consentCall != null) {
                    call.reject("Google sign-in is already open.", "SIGN_IN_REQUIRED");
                } else {
                    consentCall = call;
                    consentLauncher.launch(new IntentSenderRequest.Builder(result.getPendingIntent()).build());
                }
            })
            .addOnFailureListener(activity, (error) -> rejectWith(call, error));
    }

    /** Drops a token Drive refused, so the next request gets a new one. */
    @PluginMethod
    public void clearToken(PluginCall call) {
        String token = call.getString("accessToken");
        if (token == null) {
            call.resolve();
            return;
        }
        Identity.getAuthorizationClient(getActivity())
            .clearToken(ClearTokenRequest.builder().setToken(token).build())
            .addOnCompleteListener((task) -> call.resolve());
    }

    private void resolveToken(PluginCall call, AuthorizationResult result) {
        if (result.getAccessToken() == null || !result.getGrantedScopes().contains(DRIVE_APPDATA_SCOPE)) {
            call.reject("Radia needs permission to store its own data in Drive.", "SIGN_IN_REQUIRED");
            return;
        }
        JSObject response = new JSObject();
        response.put("accessToken", result.getAccessToken());
        call.resolve(response);
    }

    private void rejectWith(PluginCall call, Exception error) {
        // Setup problems share the cancelled status, so match the text and keep other details.
        String message = String.valueOf(error.getMessage());
        if (error instanceof ApiException
            && ((ApiException) error).getStatusCode() == CommonStatusCodes.CANCELED
            && message.contains("Cancelled by user")) {
            call.reject(CLOSED_MESSAGE, "SIGN_IN_REQUIRED");
            return;
        }
        call.reject("Google sign-in failed: " + message, "SIGN_IN_FAILED", error);
    }
}
