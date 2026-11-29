package com.dentnode.chintu;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.database.Cursor;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.text.format.Formatter;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

public final class MainActivity extends Activity {
    private static final int PICK_FILE = 1;
    private static final int MAX_PREVIEW_BYTES = 4096;
    private static final long SIGN_IN_TIMEOUT_MS = 10 * 60_000L;
    private static final int BACKGROUND = 0xfff6f8ff;
    private static final int TEXT = 0xff202a43;
    private static final int MUTED = 0xff56637d;
    private static final int PRIMARY = 0xff405ce6;
    private static final int BORDER = 0xffe4e8f1;
    private static final int WHITE = 0xffffffff;

    private ChintuApplication app;
    private AuthClient auth;
    private SharedPreferences pending;
    private boolean signingIn;
    private boolean readingFile;
    private String signInStatus;
    private String fileStatus;
    private FilePreview filePreview;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        app = (ChintuApplication) getApplication();
        auth = new AuthClient(this);
        pending = getSharedPreferences("pending_google_sign_in", MODE_PRIVATE);
        render();
        acceptCallback(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        acceptCallback(intent);
    }

    private void startSignIn() {
        if (!auth.isVerified(this)) {
            signInStatus = "Google sign-in needs a verified Chintu link before it can open the browser.";
            render();
            return;
        }
        signingIn = true;
        signInStatus = "Opening Google sign-in…";
        render();
        String verifier = AuthClient.newVerifier();
        app.worker.execute(() -> {
            try {
                Uri url = auth.start(verifier);
                runOnUiThread(() -> launchBrowser(url, verifier));
            } catch (Exception exception) {
                onSignInResult(null, "Couldn't start Google sign-in. Try again.");
            }
        });
    }

    private void launchBrowser(Uri url, String verifier) {
        if (isDestroyed()) return;
        if (!pending.edit().putString("verifier", verifier)
            .putLong("started", System.currentTimeMillis()).commit()) {
            onSignInResult(null, "Couldn't save this sign-in attempt. Try again.");
            return;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, url));
            signingIn = false;
            signInStatus = "Finish signing in in your browser.";
            render();
        } catch (ActivityNotFoundException exception) {
            pending.edit().clear().apply();
            onSignInResult(null, "Install a browser to continue with Google.");
        }
    }

    private void acceptCallback(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri uri = intent.getData();
        if (!auth.isCallback(uri) || !auth.isVerified(this)) return;
        String verifier = pending.getString("verifier", null);
        if (verifier == null) return;
        String code = uri.getQueryParameter("code");
        boolean providerError = uri.getQueryParameter("error") != null;
        if (!providerError && (code == null || !code.matches("[A-Za-z0-9_-]{43}"))) return;
        long age = System.currentTimeMillis() - pending.getLong("started", 0L);
        pending.edit().clear().apply();
        if (providerError || age < 0 || age >= SIGN_IN_TIMEOUT_MS) {
            onSignInResult(null, "Google sign-in expired or was canceled. Try again.");
            return;
        }
        signingIn = true;
        signInStatus = "Finishing Google sign-in…";
        render();
        app.worker.execute(() -> {
            try {
                onSignInResult(auth.complete(code, verifier), null);
            } catch (Exception exception) {
                onSignInResult(null, "Couldn't complete Google sign-in. Start again.");
            }
        });
    }

    private void onSignInResult(String email, String status) {
        runOnUiThread(() -> {
            if (email != null) app.accountEmail = email;
            if (isDestroyed()) return;
            signingIn = false;
            signInStatus = status;
            render();
        });
    }

    private void openFilePicker() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(intent, PICK_FILE);
        } catch (ActivityNotFoundException exception) {
            fileStatus = "The Android file picker is unavailable.";
            render();
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_FILE || result != RESULT_OK || data == null) return;
        Uri uri = data.getData();
        if (uri == null || !"content".equals(uri.getScheme())) return;
        filePreview = null;
        readingFile = true;
        fileStatus = "Opening selected file…";
        render();
        app.worker.execute(() -> {
            FilePreview preview = null;
            try {
                preview = readSelectedFile(uri);
            } catch (Exception exception) {
                // Providers can revoke access or become unavailable after selection.
            }
            FilePreview resultPreview = preview;
            runOnUiThread(() -> {
                if (isDestroyed()) return;
                readingFile = false;
                filePreview = resultPreview;
                fileStatus = resultPreview == null ? "Couldn't open this file. Choose it again." : null;
                render();
            });
        });
    }

    private FilePreview readSelectedFile(Uri uri) throws Exception {
        String name = "Selected file";
        String size = null;
        String[] columns = { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
        try (Cursor cursor = getContentResolver().query(uri, columns, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (nameColumn >= 0 && !cursor.isNull(nameColumn)) name = cursor.getString(nameColumn);
                if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) {
                    size = Formatter.formatShortFileSize(this, cursor.getLong(sizeColumn));
                }
            }
        }

        String type = getContentResolver().getType(uri);
        String excerpt = null;
        if ("text/plain".equals(type)) {
            try (InputStream stream = getContentResolver().openInputStream(uri)) {
                if (stream == null) throw new IllegalStateException("File could not be opened.");
                byte[] bytes = BoundedInput.read(stream, MAX_PREVIEW_BYTES + 1);
                excerpt = new String(bytes, 0, Math.min(bytes.length, MAX_PREVIEW_BYTES), StandardCharsets.UTF_8);
                if (bytes.length > MAX_PREVIEW_BYTES) excerpt += "…";
            }
        }
        return new FilePreview(name, size, excerpt);
    }

    private void render() {
        ScrollView screen = new ScrollView(this);
        screen.setFillViewport(true);
        screen.setBackgroundColor(BACKGROUND);
        screen.setOnApplyWindowInsetsListener((view, insets) -> {
            android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return insets;
        });
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(28), dp(24), dp(28));
        screen.addView(content, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.chintu_mark);
        mark.setImportantForAccessibility(ImageView.IMPORTANT_FOR_ACCESSIBILITY_NO);
        content.addView(mark, new LinearLayout.LayoutParams(dp(52), dp(52)));
        add(content, heading("Chintu", 34), 8);

        LinearLayout account = card(content);
        if (app.accountEmail == null) {
            add(account, heading("Sign in", 22), 0);
            add(account, label("Use your Chintu account to continue.", 15, MUTED), 6);
            Button google = button("Continue with Google", true);
            google.setEnabled(!signingIn);
            google.setOnClickListener(view -> startSignIn());
            add(account, google, 18);
        } else {
            add(account, heading("Account", 22), 0);
            add(account, label(app.accountEmail, 15, MUTED), 6);
            Button signOut = button("Sign out", false);
            signOut.setOnClickListener(view -> {
                pending.edit().clear().apply();
                app.accountEmail = null;
                signInStatus = "Signed out.";
                render();
            });
            add(account, signOut, 18);
        }
        if (signInStatus != null) add(account, status(signInStatus), 10);

        if (BuildConfig.TEST_INFLOW) addTestInflow(content);

        LinearLayout files = card(content);
        add(files, heading("File preview", 22), 0);
        add(files, label("Choose a file to preview on this device.", 15, MUTED), 6);
        Button choose = button("Choose a file", false);
        choose.setEnabled(!readingFile);
        choose.setOnClickListener(view -> openFilePicker());
        add(files, choose, 18);
        if (fileStatus != null) add(files, status(fileStatus), 10);
        if (filePreview != null) {
            add(files, heading(filePreview.name, 16), 14);
            if (filePreview.size != null) add(files, label(filePreview.size, 14, MUTED), 3);
            if (filePreview.excerpt != null) add(files, label(filePreview.excerpt, 14, TEXT), 8);
            Button clear = button("Clear preview", false);
            clear.setOnClickListener(view -> {
                filePreview = null;
                render();
            });
            add(files, clear, 10);
        }
        setContentView(screen);
        screen.requestApplyInsets();
    }

    private void addTestInflow(LinearLayout content) {
        LinearLayout test = card(content);
        add(test, heading("Test inflow", 22), 0);
        add(test, label("Send this sample to your local receiver.", 15, MUTED), 6);
        TextView destination = label(TestInflow.DESTINATION, 13, MUTED);
        destination.setTypeface(Typeface.MONOSPACE);
        add(test, destination, 10);
        TextView payload = label(TestInflow.PAYLOAD, 13, TEXT);
        payload.setTypeface(Typeface.MONOSPACE);
        add(test, payload, 6);
        Button send = button("Send test event", true);
        TextView result = status("");
        send.setOnClickListener(view -> {
            send.setEnabled(false);
            result.setText("Sending sample…");
            app.worker.execute(() -> {
                String message;
                try {
                    TestInflow.send();
                    message = "Local receiver accepted the sample.";
                } catch (IOException exception) {
                    message = "Send failed. Check the local receiver and ADB connection.";
                }
                String completed = message;
                runOnUiThread(() -> {
                    if (isDestroyed()) return;
                    send.setEnabled(true);
                    result.setText(completed);
                });
            });
        });
        add(test, send, 18);
        add(test, result, 10);
    }

    private LinearLayout card(LinearLayout content) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(20), dp(20), dp(20), dp(20));
        card.setBackground(panel(WHITE, BORDER));
        add(content, card, 18);
        return card;
    }

    private Button button(String text, boolean primary) {
        Button button = new Button(this);
        button.setText(text);
        button.setAllCaps(false);
        button.setTextSize(15);
        button.setMinHeight(dp(48));
        button.setGravity(Gravity.CENTER);
        button.setTextColor(primary ? WHITE : PRIMARY);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(primary ? 0x33ffffff : 0x22405ce6),
            panel(primary ? PRIMARY : BACKGROUND, primary ? PRIMARY : BORDER), null));
        return button;
    }

    private GradientDrawable panel(int fill, int border) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(16));
        shape.setStroke(dp(1), border);
        return shape;
    }

    private TextView heading(String text, int size) {
        TextView view = label(text, size, TEXT);
        view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        view.setAccessibilityHeading(true);
        return view;
    }

    private TextView status(String text) {
        TextView view = label(text, 14, MUTED);
        view.setAccessibilityLiveRegion(TextView.ACCESSIBILITY_LIVE_REGION_POLITE);
        return view;
    }

    private TextView label(String text, int size, int color) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }

    private void add(LinearLayout parent, android.view.View child, int gap) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(gap);
        parent.addView(child, params);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static final class FilePreview {
        final String name;
        final String size;
        final String excerpt;

        FilePreview(String name, String size, String excerpt) {
            this.name = name;
            this.size = size;
            this.excerpt = excerpt;
        }
    }
}
