package com.dentnode.chintu;

import android.content.Context;
import android.graphics.Color;
import android.net.Uri;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ImageView;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Set;

/** Offline renderer. The character never receives messages, credentials, or workspace data. */
final class ChintuStage extends FrameLayout {
    private static final String HOST = "appassets.androidplatform.net";
    private static final Set<String> CLIPS = Set.of("Idle", "Wave", "Walk", "Think", "Call",
        "ReadLedger", "Paint", "Code", "Write", "Listen", "Present", "Celebrate");
    private WebView web;
    private String pose = "Idle";
    private boolean loaded;

    ChintuStage(Context context) {
        super(context);
        setBackgroundColor(Color.WHITE);
        ImageView fallback = new ImageView(context);
        fallback.setImageResource(R.drawable.chintu_portrait);
        fallback.setScaleType(ImageView.ScaleType.FIT_CENTER);
        addView(fallback, new LayoutParams(-1, -1));
        if (WebView.getCurrentWebViewPackage() == null) return;
        web = new WebView(context);
        web.setFocusable(false);
        web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        web.setBackgroundColor(Color.WHITE);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setSupportMultipleWindows(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String path = uri.getPath();
                if ("https".equals(uri.getScheme()) && HOST.equals(uri.getAuthority()) && path != null
                    && path.matches("/(?:stage\\.html|stage\\.min\\.js|chintu\\.glb|[A-Za-z]+\\.png)")) {
                    String name = path.substring(1);
                    String mime = name.endsWith(".html") ? "text/html" : name.endsWith(".js")
                        ? "application/javascript" : name.endsWith(".png") ? "image/png" : "model/gltf-binary";
                    try {
                        return new WebResourceResponse(mime, null, context.getAssets().open(name));
                    } catch (IOException ignored) { /* Missing asset uses the local fallback. */ }
                }
                return new WebResourceResponse("text/plain", "utf-8", 404, "Not found",
                    java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onPageFinished(WebView view, String url) {
                loaded = true;
                update();
            }
        });
        addView(web, new LayoutParams(-1, -1));
        web.loadUrl("https://" + HOST + "/stage.html");
    }
    void showClip(String name) {
        String next = CLIPS.contains(name) ? name : "Idle";
        if (!next.equals(pose)) { pose = next; update(); }
    }
    @Override public void onVisibilityAggregated(boolean visible) {
        super.onVisibilityAggregated(visible);
        if (loaded && web != null) {
            web.evaluateJavascript("window.chintuStage?.visible(" + visible + ")", null);
        }
    }
    private void update() {
        if (loaded && web != null) {
            web.evaluateJavascript("window.chintuStage?.play('" + pose + "')", null);
        }
    }
    void dispose() {
        if (web == null) return;
        loaded = false;
        removeView(web);
        web.destroy();
        web = null;
    }
}
