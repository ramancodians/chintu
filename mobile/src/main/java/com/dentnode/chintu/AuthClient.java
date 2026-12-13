package com.dentnode.chintu;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.verify.domain.DomainVerificationManager;
import android.content.pm.verify.domain.DomainVerificationUserState;
import android.net.Uri;
import android.util.Base64;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;

import javax.net.ssl.HttpsURLConnection;

final class AuthClient {
    static final String CALLBACK_PATH = "/auth/callback";
    private static final String HOST_KEY = "com.dentnode.chintu.authHost";
    private static final SecureRandom RANDOM = new SecureRandom();
    final String host;
    private final String origin;

    AuthClient(Context context) {
        try {
            host = context.getPackageManager()
                .getApplicationInfo(context.getPackageName(), PackageManager.GET_META_DATA)
                .metaData.getString(HOST_KEY);
        } catch (PackageManager.NameNotFoundException exception) {
            throw new IllegalStateException("Chintu app metadata is missing.", exception);
        }
        origin = "https://" + host;
    }

    static boolean isDebugBuild(Context context) {
        return (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    boolean canReceiveCallback(Context context) {
        DomainVerificationManager manager = context.getSystemService(DomainVerificationManager.class);
        if (manager == null) return false;
        try {
            DomainVerificationUserState state = manager.getDomainVerificationUserState(context.getPackageName());
            if (state == null || !state.isLinkHandlingAllowed()) return false;
            Integer domain = state.getHostToStateMap().get(host);
            return domain != null && (domain == DomainVerificationUserState.DOMAIN_STATE_VERIFIED
                || (domain == DomainVerificationUserState.DOMAIN_STATE_SELECTED && isDebugBuild(context)));
        } catch (PackageManager.NameNotFoundException exception) {
            return false;
        }
    }

    static String newVerifier() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return base64Url(bytes);
    }

    private static String base64Url(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    Uri start(String verifier) throws Exception {
        String challenge = base64Url(MessageDigest.getInstance("SHA-256")
            .digest(verifier.getBytes(StandardCharsets.US_ASCII)));
        JSONObject start = request("/api/auth/google/start", new JSONObject()
            .put("codeChallenge", challenge)
            .put("returnUrl", origin + CALLBACK_PATH)
            .put("purpose", "user"), null);
        Uri browser = Uri.parse(start.getString("url"));
        if (!"https".equals(browser.getScheme()) || !"accounts.google.com".equals(browser.getEncodedAuthority())
            || !"/o/oauth2/v2/auth".equals(browser.getEncodedPath())) {
            throw new IOException("Unexpected Google authorization URL.");
        }
        return browser;
    }

    boolean isCallback(Uri uri) {
        return uri != null && "https".equals(uri.getScheme()) && host.equals(uri.getEncodedAuthority())
            && CALLBACK_PATH.equals(uri.getEncodedPath()) && uri.getFragment() == null;
    }

    WorkspaceClient complete(String code, String verifier) throws Exception {
        String bearer = request("/api/auth/google", new JSONObject()
            .put("code", code).put("codeVerifier", verifier), null).getString("token");
        JSONObject user = request("/api/auth/me", null, bearer).getJSONObject("user");
        return new WorkspaceClient(this, bearer, user);
    }

    JSONObject request(String path, JSONObject body, String bearer) throws Exception {
        return request(path, body, bearer, null);
    }

    JSONObject request(String path, JSONObject body, String bearer, String workspace) throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(origin + path).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(30_000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            if (workspace != null) connection.setRequestProperty("X-Chintu-Workspace", workspace);
            connection.setRequestProperty("X-Chintu-Reply-Format", "2");
            if (bearer != null) connection.setRequestProperty("Authorization", "Bearer " + bearer);
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setRequestMethod("POST");
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                connection.setFixedLengthStreamingMode(bytes.length);
                connection.setDoOutput(true);
                try (OutputStream stream = connection.getOutputStream()) {
                    stream.write(bytes);
                }
            }
            int status = connection.getResponseCode();
            if (status != 200) {
                String error = "";
                try (InputStream stream = status == 202 ? connection.getInputStream() : connection.getErrorStream()) {
                    if (stream != null) {
                        byte[] bytes = BoundedInput.read(stream, 4096);
                        error = new JSONObject(new String(bytes, StandardCharsets.UTF_8)).optString("code");
                    }
                } catch (org.json.JSONException ignored) {
                    // Proxies and older versions can return a non-JSON error body.
                }
                throw new WorkspaceClient.Failure(status, error);
            }
            if (workspace != null && !workspace.equals(connection.getHeaderField("X-Chintu-Workspace"))) {
                throw new WorkspaceClient.Failure(403, "WORKSPACE_UNVERIFIED");
            }
            try (InputStream stream = connection.getInputStream()) {
                int max = 256 * 1024;
                byte[] bytes = BoundedInput.read(stream, max + 1);
                if (bytes.length > max) throw new IOException("Chintu response is too large.");
                return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
            }
        } finally {
            connection.disconnect();
        }
    }
}
