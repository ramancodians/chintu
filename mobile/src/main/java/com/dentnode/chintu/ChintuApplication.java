package com.dentnode.chintu;

import android.app.Application;
import android.os.Handler;
import android.os.Looper;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ChintuApplication extends Application {
    final ExecutorService worker = Executors.newSingleThreadExecutor();
    final ExecutorService reads = Executors.newFixedThreadPool(2);
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String, Conversation> conversations = new HashMap<>();
    WorkspaceClient session;
    String workspaceId;
    String guestDraft = "";
    Runnable changed;
    private ResultStore store;

    @Override public void onCreate() {
        super.onCreate();
        store = new ResultStore(this);
    }

    void signOut() {
        WorkspaceClient previous = session;
        useSession(null);
        if (previous != null) worker.execute(() -> store.forget(previous.email));
    }

    void useSession(WorkspaceClient next) {
        session = next;
        conversations.clear();
        workspaceId = next == null || next.businesses.isEmpty() ? null : next.businesses.get(0).id;
        if (workspaceId != null) conversation().draft = guestDraft;
        guestDraft = "";
    }

    Conversation conversation() {
        return workspaceId == null ? null : conversations.computeIfAbsent(workspaceId, id -> new Conversation());
    }

    static final class Conversation {
        final String id = UUID.randomUUID().toString();
        final List<Turn> turns = new ArrayList<>();
        List<ResultStore.Entry> archive;
        boolean loadingArchive;
        boolean archiveFailed;
        String zone = "Asia/Kolkata";
        boolean zoneRequested;
        List<AgentHistory.Item> history = new ArrayList<>();
        List<org.json.JSONObject> jobs = new ArrayList<>();
        boolean activityLoaded, loadingActivity, activityPartial;
        long lastActivityRead;
        String draft = "";
    }

    void loadZone() {
        WorkspaceClient client=session; String business=workspaceId; Conversation chat=conversation();
        if(client==null || chat==null || chat.zoneRequested) return;
        chat.zoneRequested=true;
        reads.execute(() -> {
            try {
                org.json.JSONObject data=client.context(business);
                org.json.JSONObject b=data.optJSONObject("business");
                String zone=MobileDates.zone(b==null?data.optString("timezone"):b.optString("timezone")).getId();
                main.post(() -> {
                    if(session==client && !zone.equals(chat.zone)) {
                        chat.zone=zone;
                        if(business.equals(workspaceId) && changed!=null) changed.run();
                    }
                });
            } catch(Exception ignored) { /* The local archive remains readable offline in IST. */ }
        });
    }

    void loadResults() {
        loadZone();
        Conversation chat = conversation();
        WorkspaceClient client = session;
        String business = workspaceId;
        if (client == null || chat == null || chat.loadingArchive || chat.archive != null || chat.archiveFailed) return;
        chat.loadingArchive = true;
        worker.execute(() -> {
            List<ResultStore.Entry> rows = null;
            try { rows = store.list(client.email, business); }
            catch (android.database.SQLException unavailable) { /* In-session answers remain available. */ }
            List<ResultStore.Entry> result = rows;
            main.post(() -> {
                if (session != client) return;
                chat.loadingArchive = false;
                chat.archiveFailed = result == null;
                chat.archive = result;
                if (changed != null) changed.run();
            });
        });
    }

    static final class Turn {
        final String id = UUID.randomUUID().toString();
        final String question;
        final String language;
        WorkspaceClient.Reply reply;
        long completedAt;
        String reconciled = "";
        boolean busy;
        boolean declined;
        boolean confirmationSent;
        int error;

        Turn(String question, String language) {
            this.question = question;
            this.language = language;
        }
        boolean awaitingApproval() {
            return reply != null && "confirmation_required".equals(reply.kind) && !declined && reconciled.isEmpty();
        }
        ResultStore.Entry entry() {
            return new ResultStore.Entry(id, question, reply.text, reply.receipt, completedAt, reply.action, reply.shareText());
        }
        boolean isResult() {
            return reply != null && ("reply".equals(reply.kind) || "executed".equals(reply.kind)) && !declined;
        }
    }

    void submit(Turn turn) {
        WorkspaceClient client = session;
        String business = workspaceId;
        Conversation chat = conversation();
        if (client == null || chat == null || turn.busy || turn.declined || turn.isResult()) return;
        turn.busy = true;
        turn.error = 0;
        if (changed != null) changed.run();
        requestTurn(client, business, chat, turn, 0);
    }

    private void requestTurn(WorkspaceClient client, String business, Conversation chat, Turn turn, int attempt) {
        if (session != client) return;
        WorkspaceClient.Reply approval = turn.reply;
        if (approval != null) turn.confirmationSent = true;
        worker.execute(() -> {
            WorkspaceClient.Reply answer = null;
            int error = 0;
            try {
                answer = approval == null
                    ? client.turn(business, chat.id, turn.id, turn.question, turn.language)
                    : client.confirm(business, approval);
            } catch (WorkspaceClient.Failure failure) {
                if (failure.status == 401) error = R.string.unauthorized;
                else if (failure.status == 202 && "BUSINESS_AGENT_WAKING".equals(failure.code)
                        && approval == null && attempt < 3) {
                    main.postDelayed(() -> requestTurn(client, business, chat, turn, attempt + 1), 2000L << attempt);
                    return;
                } else if ("BUSINESS_AGENT_WAKING".equals(failure.code) || "BUSINESS_AGENT_BUSY".equals(failure.code))
                    error = R.string.pending_retry;
                else if (failure.status == 403 || failure.status == 404 || failure.status == 503) error = R.string.unavailable;
                else error = R.string.chat_error;
            } catch (Exception failure) {
                error = R.string.chat_error;
            }
            WorkspaceClient.Reply result = answer;
            int failureMessage = error;
            String resolved = "";
            if (failureMessage != 0 && failureMessage != R.string.unauthorized && approval != null && approval.operationId() != null) {
                try {
                    String state = AgentHistory.state(client,business,approval.operationId()).status;
                    if ("executed".equals(state) || "expired".equals(state)) resolved = state;
                } catch (Exception unavailable) { /* Keep the outcome unknown until there is a server receipt. */ }
            }
            String verified = resolved;
            main.post(() -> {
                if (session != client) return;
                turn.busy = false;
                turn.error = verified.isEmpty() ? failureMessage : 0;
                turn.reconciled = verified;
                chat.activityLoaded = false;
                if (result != null) turn.reply = result;
                if (turn.isResult()) {
                    turn.completedAt = System.currentTimeMillis();
                    persist(client,business,chat,turn.entry());
                }
                if (failureMessage == R.string.unauthorized) {
                    useSession(null);
                    sessionExpired = true;
                }
                if (changed != null) changed.run();
            });
        });
    }

    private void persist(WorkspaceClient client, String business, Conversation chat, ResultStore.Entry entry) {
        worker.execute(() -> {
            try { store.save(client.email, business, entry); }
            catch (android.database.SQLException failure) {
                main.post(() -> {
                    if (session == client) { chat.archiveFailed = true; if (changed != null) changed.run(); }
                });
            }
        });
    }

    void saveBusinessResult(WorkspaceClient client, String business, WorkspaceClient.Reply receipt, String title) {
        if (session != client || !business.equals(workspaceId) || !"executed".equals(receipt.kind)) return;
        Conversation chat=conversation();
        Turn turn=new Turn(title, ""); turn.reply=receipt; turn.completedAt=System.currentTimeMillis();
        chat.turns.add(turn); chat.activityLoaded=false;
        persist(client,business,chat,turn.entry());
        if (changed!=null) changed.run();
    }

    boolean sessionExpired;
}
