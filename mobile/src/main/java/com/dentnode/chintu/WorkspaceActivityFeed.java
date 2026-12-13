package com.dentnode.chintu;

import android.app.AlertDialog;
import android.os.SystemClock;
import android.view.Gravity;
import android.widget.*;
import java.time.Instant;
import java.util.*;
import org.json.JSONArray;
import org.json.JSONObject;

/** Shows authoritative history and scheduled jobs, alongside locally held approvals. */
final class WorkspaceActivityFeed {
    private final MainActivity host;
    private final ChatHome home;

    WorkspaceActivityFeed(MainActivity host, ChatHome home) { this.host = host; this.home = home; }

    void refreshIfStale() {
        ChintuApplication.Conversation chat = host.app.conversation();
        if (chat != null && SystemClock.elapsedRealtime() - chat.lastActivityRead > 30_000) chat.activityLoaded = false;
    }

    void show(LinearLayout body, ChintuApplication.Conversation chat) {
        body.addView(host.heading(host.getString(R.string.activity_tab), 28));
        if (host.app.session == null) {
            host.add(body, host.status(host.getString(R.string.sign_in_description)), 14);
            Button account = host.button(host.getString(R.string.sign_in), true);
            account.setOnClickListener(v -> host.openAccount());
            host.add(body, account, 12);
            return;
        }
        if (chat == null) { host.addCreateWorkspace(body); return; }
        if (!chat.activityLoaded && !chat.loadingActivity) load(chat);
        Set<String> locallyHeld = new HashSet<>();
        boolean pendingTitle = false;
        for (ChintuApplication.Turn turn : chat.turns) {
            if (turn.reply != null && turn.reply.operationId() != null) locallyHeld.add(turn.reply.operationId());
            if (!turn.awaitingApproval()) continue;
            if (!pendingTitle) { section(body,R.string.needs_approval); pendingTitle = true; }
            addRow(body, turn.question, host.getString(R.string.approval_required), R.drawable.ic_check,
                () -> home.viewTurn(turn.id));
        }
        // A server record without a local operation token can be reviewed as history only.
        for (AgentHistory.Item item : chat.history) {
            if (!"pending".equals(item.status) || locallyHeld.contains(item.id)) continue;
            if (!pendingTitle) { section(body,R.string.needs_approval); pendingTitle = true; }
            historyRow(body, item, chat.zone);
        }
        if (!chat.jobs.isEmpty()) section(body,R.string.activity_scheduled);
        for (JSONObject job : chat.jobs) {
            String when = job.optString("next_run_at","");
            String zone = job.optString("timezone",chat.zone);
            String subtitle = time(when, zone);
            if (subtitle.isEmpty()) subtitle = job.optString("status");
            addRow(body,job.optString("name"),subtitle,R.drawable.ic_activity,() -> host.openBusiness("reminders"));
        }
        boolean recent = false;
        for (AgentHistory.Item item : chat.history) {
            if ("pending".equals(item.status)) continue;
            if (!recent) { section(body,R.string.recent_activity); recent = true; }
            historyRow(body,item,chat.zone);
        }
        if (chat.loadingActivity) host.add(body,host.status(host.getString(R.string.working)),12);
        else if (chat.activityPartial) host.add(body,host.status(host.getString(R.string.activity_partial)),12);
        else if (!pendingTitle && !recent && chat.jobs.isEmpty()) host.add(body,host.status(host.getString(R.string.empty_activity)),12);
        Button refresh = host.button(host.getString(R.string.refresh_activity),false);
        refresh.setEnabled(!chat.loadingActivity);
        refresh.setOnClickListener(v -> { chat.activityLoaded=false; home.render(); });
        host.add(body,refresh,16);
    }

    private void section(LinearLayout body,int id) { host.add(body,host.heading(host.getString(id),19),16); }

    private void historyRow(LinearLayout body, AgentHistory.Item item, String zone) {
        String label=host.getString(ChatHome.actionLabel(item.action));
        int status = "executed".equals(item.status) ? R.string.activity_executed : "expired".equals(item.status)
            ? R.string.activity_expired : R.string.activity_pending;
        long when = item.executedAt > 0 ? item.executedAt : item.createdAt;
        String state=host.getString(status);
        String timestamp = when > 0 ? MobileDates.at(host,Instant.ofEpochMilli(when),zone) : "";
        addRow(body,label,state + (timestamp.isEmpty() ? "" : " · " + timestamp),R.drawable.ic_activity,
            () -> new AlertDialog.Builder(host).setTitle(label).setMessage(state + "\n" + timestamp)
                .setPositiveButton(R.string.back,null).show());
    }

    private String time(String iso,String zone) {
        try { return MobileDates.at(host,Instant.parse(iso),zone); } catch (RuntimeException e) { return ""; }
    }

    private void addRow(LinearLayout body,String title,String note,int icon,Runnable action) {
        LinearLayout row = new LinearLayout(host); row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(host.dp(10),host.dp(12),host.dp(10),host.dp(12));
        row.setBackground(host.panel(MainActivity.WHITE,MainActivity.BORDER));
        ImageView image=new ImageView(host);image.setImageResource(icon);
        row.addView(image,new LinearLayout.LayoutParams(host.dp(24),host.dp(24)));
        LinearLayout labels=new LinearLayout(host);labels.setOrientation(LinearLayout.VERTICAL);
        labels.setPadding(host.dp(12),0,0,0);labels.addView(host.label(title,16,MainActivity.TEXT));
        labels.addView(host.label(note,13,MainActivity.MUTED));row.addView(labels);
        row.setOnClickListener(v -> action.run());row.setFocusable(true);
        host.add(body,row,6);
    }

    private void load(ChintuApplication.Conversation chat) {
        ChintuApplication app=host.app; WorkspaceClient client=app.session;String business=app.workspaceId;
        chat.loadingActivity=true;
        app.loadZone();
        app.reads.execute(() -> {
            List<AgentHistory.Item> history=null; List<JSONObject> jobs=null;
            boolean unauthorized = false;
            try { history=AgentHistory.list(client,business); }
            catch (WorkspaceClient.Failure e) { unauthorized=e.status==401; }
            catch(Exception ignored) { }
            try {
                JSONArray raw = client.tool(business,"list_scheduled_jobs",new JSONObject()).getJSONArray("jobs");
                jobs=new ArrayList<>();
                for(int i=0;i<raw.length();i++) {
                    JSONObject job=raw.getJSONObject(i);
                    if (!job.isNull("next_run_at")) jobs.add(job);
                }
                jobs.sort(Comparator.comparing(x -> x.optString("next_run_at")));
            } catch(WorkspaceClient.Failure e) { unauthorized |= e.status==401; }
            catch(Exception ignored) { }
            List<AgentHistory.Item> linked=history; List<JSONObject> planned=jobs; boolean expired=unauthorized;
            host.runOnUiThread(() -> {
                if(app.session!=client) return;
                if(expired) { app.useSession(null); app.sessionExpired=true; if(app.changed!=null) app.changed.run(); return; }
                chat.loadingActivity=false;chat.activityLoaded=true;chat.lastActivityRead=SystemClock.elapsedRealtime();
                chat.activityPartial=linked==null || planned==null;
                if (linked!=null) chat.history=linked;
                if (planned!=null) chat.jobs=planned;
                if (app.changed!=null && business.equals(app.workspaceId) && home.destination==1) app.changed.run();
            });
        });
    }
}
