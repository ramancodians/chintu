package com.dentnode.chintu;

import androidx.activity.ComponentActivity;
import android.app.AlertDialog;
import android.widget.EditText;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.database.Cursor;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.text.format.Formatter;
import android.view.Gravity;
import android.widget.Toast;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

public final class MainActivity extends ComponentActivity {
    private static final int PICK_FILE = 1;
    private static final int MAX_PREVIEW_BYTES = 4096;
    private static final long SIGN_IN_TIMEOUT_MS = 10 * 60_000L;
    static final int BACKGROUND = 0xfffaf4e8;
    static final int TEXT = 0xff211a16;
    static final int MUTED = 0xff62564c;
    static final int PRIMARY = 0xff963a28;
    static final int BORDER = 0xffcebfad;
    static final int WHITE = 0xfffffcf6;

    ChintuApplication app;
    private ChatHome chatHome;
    private boolean accountOpen;
    private final Runnable update = this::render;
    @Override protected void onDestroy() {
        closeBusiness();
        if (chatHome != null) chatHome.dispose();
        super.onDestroy();
    }
    @Override protected void attachBaseContext(Context base) {
        super.attachBaseContext(AppLanguage.wrap(base));
    }
    @Override protected void onStart() {
        super.onStart();
        app.changed = update;
        render();
    }
    @Override protected void onStop() {
        chatHome.dictation.cancel();
        if (app.changed == update) app.changed = null;
        super.onStop();
    }
    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putBoolean("account", accountOpen);
        out.putInt("destination", chatHome.destination);
    }
    @Override public void onBackPressed() {
        if (businessScreens != null && businessScreens.back()) return;
        if (businessScreens != null) { closeBusiness(); render(); return; }
        if (accountOpen || chatHome.destination != 0) {
            if (accountOpen) accountOpen = false;
            else chatHome.destination = 0;
            render();
        } else super.onBackPressed();
    }
    boolean isChatVisible() { return !accountOpen && businessScreens == null && chatHome.destination == 0; }
    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == ChatDictation.PERMISSION) chatHome.dictation.permission(results.length > 0
            && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED);
    }

    private BusinessScreens businessScreens;
    void closeBusiness() {
        if (businessScreens != null) { businessScreens.close(); businessScreens = null; }
    }
    void openBusiness(String section) {
        chatHome.dictation.cancel();
        WorkspaceClient client = app.session;
        String workspace = app.workspaceId;
        if (client == null || workspace == null) return;
        closeBusiness();
        businessScreens = new BusinessScreens(this, client, workspace, new BusinessScreens.Host() {
            public void show(android.view.View view) { setContentView(view); }
            public void exit() { closeBusiness(); render(); }
            public void result(WorkspaceClient.Reply result) { app.saveBusinessResult(client, workspace, result, getString(ChatHome.actionLabel(result.action))); }
            public void sessionExpired() { closeBusiness(); app.useSession(null); app.sessionExpired = true; render(); }
        });
        businessScreens.open(section);
    }

    void addExtraNames(java.util.List<String> names) {
        for (int name : new int[]{R.string.owner_finance, R.string.owner_drafts, R.string.owner_forms}) names.add(getString(name));
    }
    void openExtraIndex(int index) {
        OwnerExtras.show(this,new String[]{"finance","drafts","forms"}[index]);
    }
    void addCreateWorkspace(LinearLayout parent) {
        Button create=button(getString(R.string.owner_create),true);
        create.setOnClickListener(v -> OwnerExtras.show(this,"create"));
        add(parent,create,8);
    }

    void openAccount() {
        chatHome.dictation.cancel();
        accountOpen = true;
        render();
    }
    void callChintu() {
        try {
            startActivity(new Intent(Intent.ACTION_DIAL, Uri.parse("tel:+912269874569")));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, R.string.dialer_unavailable, Toast.LENGTH_LONG).show();
        }
    }
    void shareResult(String publicText) {
        if (publicText != null && !publicText.trim().isEmpty()) { share(publicText); return; }
        EditText outgoing = new EditText(this);
        outgoing.setHint(R.string.outgoing_note);
        new AlertDialog.Builder(this).setTitle(R.string.share).setView(outgoing)
            .setNegativeButton(R.string.cancel, null).setPositiveButton(R.string.share, (d, w) -> {
                String selected = outgoing.getText().toString().trim();
                if (!selected.isEmpty()) share(selected);
            }).show();
    }
    void share(String text) {
        Intent intent = new Intent(Intent.ACTION_SEND).setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, text);
        try {
            startActivity(Intent.createChooser(intent, getString(R.string.share)));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, R.string.share_unavailable, Toast.LENGTH_LONG).show();
        }
    }
    private AuthClient auth;
    private SharedPreferences pending;
    private boolean signingIn;
    private boolean showLinkSettings;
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
        chatHome = new ChatHome(this);
        accountOpen = state != null && state.getBoolean("account");
        chatHome.destination = state == null ? 0 : state.getInt("destination", 0);
        render();
        acceptCallback(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        acceptCallback(intent);
    }

    @Override protected void onResume() {
        super.onResume();
        if (showLinkSettings && auth.canReceiveCallback(this)) {
            showLinkSettings = false;
            signInStatus = null;
            render();
        }
    }

    private void openLinkSettings() {
        Uri appSettings = Uri.fromParts("package", getPackageName(), null);
        try {
            startActivity(new Intent(Settings.ACTION_APP_OPEN_BY_DEFAULT_SETTINGS, appSettings));
        } catch (ActivityNotFoundException unavailable) {
            // Some manufacturer's Settings apps expose link selection only through App info.
            try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, appSettings));
            } catch (ActivityNotFoundException missing) {
                Toast.makeText(this, getString(R.string.debug_link_help, auth.host), Toast.LENGTH_LONG).show();
            }
        }
    }

    void startSignIn() {
        accountOpen = true;
        if (!auth.canReceiveCallback(this)) {
            showLinkSettings = AuthClient.isDebugBuild(this);
            signInStatus = showLinkSettings ? getString(R.string.debug_link_help, auth.host)
                : getString(R.string.unverified_link);
            render();
            return;
        }
        showLinkSettings = false;
        signingIn = true;
        signInStatus = getString(R.string.opening_google);
        render();
        String verifier = AuthClient.newVerifier();
        app.worker.execute(() -> {
            try {
                Uri url = auth.start(verifier);
                runOnUiThread(() -> launchBrowser(url, verifier));
            } catch (Exception exception) {
                onSignInResult(null, getString(R.string.start_failed));
            }
        });
    }

    private void launchBrowser(Uri url, String verifier) {
        if (isDestroyed()) return;
        if (!pending.edit().putString("verifier", verifier)
            .putLong("started", System.currentTimeMillis()).commit()) {
            onSignInResult(null, getString(R.string.save_failed));
            return;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, url));
            signingIn = false;
            signInStatus = getString(R.string.finish_browser);
            render();
        } catch (ActivityNotFoundException exception) {
            pending.edit().clear().apply();
            onSignInResult(null, getString(R.string.need_browser));
        }
    }

    private void acceptCallback(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri uri = intent.getData();
        if (!auth.isCallback(uri) || !auth.canReceiveCallback(this)) return;
        String verifier = pending.getString("verifier", null);
        if (verifier == null) return;
        String code = uri.getQueryParameter("code");
        boolean providerError = uri.getQueryParameter("error") != null;
        if (!providerError && (code == null || !code.matches("[A-Za-z0-9_-]{43}"))) return;
        long age = System.currentTimeMillis() - pending.getLong("started", 0L);
        pending.edit().clear().apply();
        if (providerError || age < 0 || age >= SIGN_IN_TIMEOUT_MS) {
            onSignInResult(null, getString(R.string.expired_google));
            return;
        }
        signingIn = true;
        signInStatus = getString(R.string.finishing_google);
        render();
        app.worker.execute(() -> {
            try {
                onSignInResult(auth.complete(code, verifier), null);
            } catch (Exception exception) {
                onSignInResult(null, getString(R.string.complete_failed));
            }
        });
    }

    private void onSignInResult(WorkspaceClient session, String status) {
        runOnUiThread(() -> {
            if (session != null) {
                app.useSession(session);
                app.sessionExpired = false;
                accountOpen = false;
            }
            if (isDestroyed()) {
                if (app.changed != null) app.changed.run();
                return;
            }
            signingIn = false;
            signInStatus = status;
            render();
        });
    }

    private boolean previewInChat;
    void pickChatFile() { previewInChat = true; openFilePicker(); }
    private void openFilePicker() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(intent, PICK_FILE);
        } catch (ActivityNotFoundException exception) {
            previewInChat = false;
            fileStatus = getString(R.string.no_picker);
            Toast.makeText(this,R.string.no_picker,Toast.LENGTH_LONG).show();
            render();
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_FILE) return;
        boolean fromChat = previewInChat;
        previewInChat = false;
        if (result != RESULT_OK || data == null) return;
        Uri uri = data.getData();
        if (uri == null || !"content".equals(uri.getScheme())) return;
        filePreview = null;
        readingFile = true;
        fileStatus = getString(R.string.opening_file);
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
                fileStatus = resultPreview == null ? getString(R.string.file_failed) : null;
                render();
                if (fromChat && isChatVisible()) {
                    if (resultPreview == null) { Toast.makeText(this,R.string.file_failed,Toast.LENGTH_LONG).show(); return; }
                    AlertDialog.Builder review = new AlertDialog.Builder(this).setTitle(resultPreview.name)
                        .setMessage(resultPreview.excerpt != null ? resultPreview.excerpt : resultPreview.size)
                        .setNegativeButton(R.string.back,null);
                    if (resultPreview.excerpt != null && !resultPreview.excerpt.isEmpty())
                        review.setPositiveButton(R.string.insert_text,(dialog,which)->chatHome.insertDictation(resultPreview.excerpt));
                    review.show();
                }
            });
        });
    }

    private FilePreview readSelectedFile(Uri uri) throws Exception {
        String name = getString(R.string.selected_file);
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

    void render() {
        if (businessScreens != null) return;
        if (!accountOpen) {
            chatHome.render();
            return;
        }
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

        Button back = button(getString(R.string.back), false);
        back.setOnClickListener(v -> { accountOpen = false; render(); });
        content.addView(back);
        add(content, heading(getString(R.string.account), 34), 14);
        Button language = button(getString(R.string.language), false);
        language.setOnClickListener(v -> AppLanguage.choose(this));
        add(content, language, 12);

        LinearLayout account = card(content);
        if (app.session == null) {
            add(account, heading(getString(R.string.sign_in), 22), 0);
            add(account, label(getString(R.string.sign_in_description), 15, MUTED), 6);
            Button google = button(getString(R.string.continue_google), true);
            google.setEnabled(!signingIn);
            google.setOnClickListener(view -> startSignIn());
            add(account, google, 18);
        } else {
            add(account, heading(getString(R.string.account), 22), 0);
            add(account, label(app.session.email, 15, MUTED), 6);
            Button signOut = button(getString(R.string.sign_out), false);
            signOut.setOnClickListener(view -> new AlertDialog.Builder(this)
                .setMessage(R.string.confirm_signout).setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.sign_out, (dialog, which) -> {
                pending.edit().clear().apply();
                app.signOut();
                app.sessionExpired = false;
                filePreview = null;
                signInStatus = getString(R.string.signed_out);
                render();
            }).show());
            add(account, signOut, 18);
            if (app.session.businesses.size() > 1) {
                Button workspace = button(getString(R.string.choose_workspace), false);
                workspace.setOnClickListener(v -> chatHome.pickWorkspace());
                add(account, workspace, 10);
            }
        }
        if (signInStatus != null) add(account, status(signInStatus), 10);
        if (showLinkSettings && app.session == null) {
            Button settings = button(getString(R.string.open_link_settings), false);
            settings.setOnClickListener(v -> openLinkSettings());
            add(account, settings, 8);
        }

        Button dial = button(getString(R.string.call_chintu), false);
        dial.setOnClickListener(v -> callChintu());
        add(content, dial, 14);
        if (BuildConfig.TEST_INFLOW) addTestInflow(content);

        AccountCompanion.add(this, content);
        LinearLayout files = card(content);
        add(files, heading(getString(R.string.file_preview), 22), 0);
        add(files, label(getString(R.string.file_description), 15, MUTED), 6);
        Button choose = button(getString(R.string.choose_file), false);
        choose.setEnabled(!readingFile);
        choose.setOnClickListener(view -> openFilePicker());
        add(files, choose, 18);
        if (fileStatus != null) add(files, status(fileStatus), 10);
        if (filePreview != null) {
            add(files, heading(filePreview.name, 16), 14);
            if (filePreview.size != null) add(files, label(filePreview.size, 14, MUTED), 3);
            if (filePreview.excerpt != null) add(files, label(filePreview.excerpt, 14, TEXT), 8);
            Button clear = button(getString(R.string.clear_preview), false);
            clear.setOnClickListener(view -> {
                filePreview = null;
                render();
            });
            add(files, clear, 10);
        }
        setContentView(screen);
        screen.requestApplyInsets();
    }

    void addTestInflow(LinearLayout content) {
        LinearLayout test = card(content);
        add(test, heading(getString(R.string.test_inflow), 22), 0);
        add(test, label(getString(R.string.test_description), 15, MUTED), 6);
        TextView destination = label(TestInflow.DESTINATION, 13, MUTED);
        destination.setTypeface(Typeface.MONOSPACE);
        add(test, destination, 10);
        TextView payload = label(TestInflow.PAYLOAD, 13, TEXT);
        payload.setTypeface(Typeface.MONOSPACE);
        add(test, payload, 6);
        Button send = button(getString(R.string.send_test), true);
        TextView result = status("");
        send.setOnClickListener(view -> {
            send.setEnabled(false);
            result.setText(R.string.sending_sample);
            app.worker.execute(() -> {
                String message;
                try {
                    TestInflow.send();
                    message = getString(R.string.sample_accepted);
                } catch (IOException exception) {
                    message = getString(R.string.sample_failed);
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

    Button button(String text, boolean primary) {
        Button button = new Button(this);
        button.setText(text);
        button.setAllCaps(false);
        button.setTextSize(15);
        button.setPadding(dp(12), dp(8), dp(12), dp(8));
        button.setMinHeight(dp(48));
        button.setGravity(Gravity.CENTER);
        button.setTextColor(primary ? WHITE : PRIMARY);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(primary ? 0x33ffffff : 0x22405ce6),
            panel(primary ? PRIMARY : BACKGROUND, primary ? PRIMARY : BORDER), null));
        return button;
    }

    GradientDrawable panel(int fill, int border) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(16));
        shape.setStroke(dp(1), border);
        return shape;
    }

    TextView heading(String text, int size) {
        TextView view = label(text, size, TEXT);
        view.setTypeface(Typeface.SERIF, Typeface.BOLD);
        view.setAccessibilityHeading(true);
        return view;
    }

    TextView status(String text) {
        TextView view = label(text, 14, MUTED);
        view.setAccessibilityLiveRegion(TextView.ACCESSIBILITY_LIVE_REGION_POLITE);
        return view;
    }

    TextView label(String text, int size, int color) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(color);
        return view;
    }

    void add(LinearLayout parent, android.view.View child, int gap) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(gap);
        parent.addView(child, params);
    }

    int dp(int value) {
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
