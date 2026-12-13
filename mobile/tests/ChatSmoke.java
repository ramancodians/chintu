package com.dentnode.chintu.uitest;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.URL;
import java.net.URLConnection;
import java.net.URLStreamHandler;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.HttpsURLConnection;

/** Executes against the installed production APK using in-process synthetic HTTPS responses. */
public final class ChatSmoke extends Instrumentation {
    private Activity activity;
    private String conversation;
    private volatile int requests, confirmations;
    private final String operation = UUID.randomUUID().toString();
    private final String token = "x".repeat(43);
    private final String owner = UUID.randomUUID() + "@example.invalid";
    private volatile String shared;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        try {
            URL.setURLStreamHandlerFactory(protocol -> !"https".equals(protocol) ? null : new URLStreamHandler() {
                @Override protected URLConnection openConnection(URL url) { return new Fixture(url); }
            });
            Context target = getTargetContext();
            activity = startActivitySync(new Intent().setClassName(target, "com.dentnode.chintu.MainActivity")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            Object client = createSession(target);
            useSession(client);
            addMonitor(new ActivityMonitor() {
                @Override public ActivityResult onStartActivity(Intent intent) {
                    if (!Intent.ACTION_CHOOSER.equals(intent.getAction())) return null;
                    Intent send = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                    shared = send.getStringExtra(Intent.EXTRA_TEXT);
                    return new ActivityResult(Activity.RESULT_CANCELED, null);
                }
            });
            message("Please show today's appointments");
            awaitText("Two appointments today.");
            message("Remind me about the second one");
            awaitText("Review reminder at 5 PM");
            check(confirmations == 0, "Mutation before approval");
            click(label("decline"));
            awaitText(label("confirm_declined"));
            check(confirmations == 0, "Declined operation called backend");
            message("Prepare the reminder again");
            awaitText(label("approve"));
            click(label("approve"));
            awaitText("Reminder saved");
            check(requests == 3 && confirmations == 1, "Unexpected request count");
            click(label("results"));
            awaitText("Reminder saved");
            click(label("answers"));
            click(label("share"));
            check("Two appointments today.".equals(shared), "Shared wrong result");
            click(label("all_results"));
            // Rehydrate from SQLite using the same authenticated account.
            useSession(client);
            awaitText("Reminder saved");
            check(findText(label("approve")) == null, "Persisted approval token");
            // Exercise a different verified workspace with no shared local results.
            main(() -> {
                Object app = activity.getApplication();
                var field = app.getClass().getDeclaredField("workspaceId");
                field.setAccessible(true);
                field.set(app, "shop-b");
                Method current=app.getClass().getDeclaredMethod("conversation");current.setAccessible(true);
                Object chat=current.invoke(app); var zone=chat.getClass().getDeclaredField("zoneRequested");
                zone.setAccessible(true);zone.set(chat,true);
                invoke(activity, "render");
            });
            awaitText(label("empty_results"));
            check(findText("Reminder saved") == null, "Workspace scope leak");
            main(() -> { invoke(activity.getApplication(), "signOut"); activity.finish(); });
            report.putString("result", "PASS: follow-up context, decline, exact approval, receipt, share, saved results, workspace isolation");
            finish(Activity.RESULT_OK, report);
        } catch (Throwable e) {
            report.putString("failure", android.util.Log.getStackTraceString(e));
            finish(Activity.RESULT_CANCELED, report);
        }
    }

    private Object createSession(Context target) throws Exception {
        ClassLoader loader = activity.getClassLoader();
        Class<?> authType = loader.loadClass("com.dentnode.chintu.AuthClient");
        Constructor<?> authCtor = authType.getDeclaredConstructor(Context.class);
        authCtor.setAccessible(true);
        Object auth = authCtor.newInstance(target);
        Class<?> clientType = loader.loadClass("com.dentnode.chintu.WorkspaceClient");
        Constructor<?> clientCtor = clientType.getDeclaredConstructor(authType, String.class, JSONObject.class);
        clientCtor.setAccessible(true);
        JSONObject user = new JSONObject("{business:{id:'shop-a',name:'Test shop'},"
            + "businesses:[{id:'shop-b',name:'Second test shop'}]}").put("email", owner);
        return clientCtor.newInstance(auth, "synthetic-test-bearer", user);
    }

    private void useSession(Object client) throws Exception {
        main(() -> {
            Object app = activity.getApplication();
            Method useSession = app.getClass().getDeclaredMethod("useSession", client.getClass());
            useSession.setAccessible(true);
            useSession.invoke(app, client);
            Method conversation=app.getClass().getDeclaredMethod("conversation");
            conversation.setAccessible(true);
            Object chat=conversation.invoke(app);
            var loaded=chat.getClass().getDeclaredField("zoneRequested");
            loaded.setAccessible(true); loaded.set(chat,true);
            invoke(activity, "render");
        });
    }

    private static void invoke(Object target, String name) throws Exception {
        Method m = target.getClass().getDeclaredMethod(name);
        m.setAccessible(true);
        m.invoke(target);
    }

    private String label(String name) {
        int id = activity.getResources().getIdentifier(name, "string", activity.getPackageName());
        return activity.getString(id);
    }

    private interface Checked { void run() throws Exception; }
    private void main(Checked run) throws Exception {
        AtomicReference<Throwable> failure = new AtomicReference<>();
        runOnMainSync(() -> { try { run.run(); } catch (Throwable e) { failure.set(e); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
    private static void check(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }
    private static View lookup(View view, String text, boolean editor) {
        if (editor && view instanceof EditText) return view;
        if (!editor && view instanceof TextView && text.contentEquals(((TextView) view).getText())) return view;
        if (!editor && text.contentEquals(view.getContentDescription() == null ? "" : view.getContentDescription())) return view;
        if (view instanceof ViewGroup) {
            ViewGroup parent = (ViewGroup)view;
            for (int i = 0; i < parent.getChildCount(); i++) {
                View child = lookup(parent.getChildAt(i), text, editor);
                if (child != null) return child;
            }
        }
        return null;
    }
    private View findText(String text) throws Exception {
        AtomicReference<View> item = new AtomicReference<>();
        main(() -> item.set(lookup(activity.findViewById(android.R.id.content), text, false)));
        return item.get();
    }
    private void awaitText(String text) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 15000;
        while (findText(text) == null && accessible(text) == null) {
            check(android.os.SystemClock.elapsedRealtime() < deadline, "Missing expected UI: " + text);
            android.os.SystemClock.sleep(50);
        }
    }
    private android.view.accessibility.AccessibilityNodeInfo accessible(String text) {
        android.view.accessibility.AccessibilityNodeInfo root=getUiAutomation().getRootInActiveWindow();
        if (root==null) return null;
        for(android.view.accessibility.AccessibilityNodeInfo n:root.findAccessibilityNodeInfosByText(text))
            if((n.getText()!=null && n.getText().toString().contains(text)) || text.contentEquals(n.getContentDescription()==null?"":n.getContentDescription())) return n;
        return null;
    }
    private void click(String text) throws Exception {
        View view = findText(text);
        if (view != null) {
            check(view.isEnabled(), "Disabled control " + text);
            main(view::performClick);
        } else {
            android.view.accessibility.AccessibilityNodeInfo node=accessible(text);
            while(node!=null && !node.isClickable()) node=node.getParent();
            check(node!=null && node.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK),"Missing enabled "+text);
            waitForIdleSync();
        }
    }
    private void message(String text) throws Exception {
        main(() -> ((EditText) lookup(activity.findViewById(android.R.id.content), "", true)).setText(text));
        click(label("send"));
    }
    private final class Fixture extends HttpsURLConnection {
        private final ByteArrayOutputStream body = new ByteArrayOutputStream();
        Fixture(URL url) { super(url); }
        @Override public void connect() {}
        @Override public void disconnect() {}
        @Override public boolean usingProxy() { return false; }
        @Override public String getCipherSuite() { return "TEST"; }
        @Override public Certificate[] getLocalCertificates() { return null; }
        @Override public Certificate[] getServerCertificates() { return null; }
        @Override public int getResponseCode() { return 200; }
        @Override public OutputStream getOutputStream() { return body; }
        @Override public InputStream getInputStream() {
            try {
                String path = url.getPath();
                JSONObject input = new JSONObject(body.toString("UTF-8"));
                check("Bearer synthetic-test-bearer".equals(getRequestProperty("Authorization")), "Unexpected bearer");
                JSONObject result;
                if (path.endsWith("/tools/get_connection_context") || path.contains("/workspace-tools/")) {
                    result = new JSONObject("{timezone:'Asia/Kolkata',business:{timezone:'Asia/Kolkata'}}");
                } else if (path.equals("/api/business-agents/shop-a/turn")) {
                    requests++;
                    String current = input.getString("conversation_id");
                    if (conversation == null) conversation = current;
                    check(conversation.equals(current), "Lost conversation context");
                    check(!input.getString("request_id").isEmpty(), "Missing request ID");
                    check(!input.getString("language").isEmpty(), "Missing language");
                    if (requests == 1) {
                        result = new JSONObject("{status:'reply',reply:'Two appointments today.',tool_receipts:[]}");
                    } else {
                        result = new JSONObject("{status:'confirmation_required',tool_receipts:[],operation:"
                            + "{status:'pending',requires_confirmation:true,action:'SCHEDULED_JOB_CREATE',preview:'Review reminder at 5 PM'}}");
                        result.getJSONObject("operation").put("operation_id", operation).put("operation_token", token);
                    }
                } else if (path.equals("/api/business-agents/shop-a/operations/" + operation + "/confirm")) {
                    confirmations++;
                    check(input.getBoolean("confirmed") && token.equals(input.getString("operation_token")), "Approval mismatch");
                    result = new JSONObject("{result:{status:'executed',result:'Reminder saved',receipt_id:'r-1'}}");
                    result.getJSONObject("result").put("operation_id", operation);
                } else throw new AssertionError("Unexpected fixture request " + path);
                return new ByteArrayInputStream(result.toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) { throw new AssertionError(e); }
        }
    }
}
