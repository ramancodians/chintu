package com.dentnode.chintu;

import android.app.AlertDialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.text.Editable;
import android.text.InputFilter;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.FrameLayout;
import android.view.inputmethod.InputMethodManager;
import org.json.JSONObject;
import java.time.Instant;
import java.util.HashSet;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;

import static com.dentnode.chintu.MainActivity.*;

final class ChatHome {
    private static final int MATCH = ViewGroup.LayoutParams.MATCH_PARENT;
    private static final int WRAP = ViewGroup.LayoutParams.WRAP_CONTENT;
    private static final int TINT = 0xfff6e5d6;
    private final MainActivity host;
    private final ChintuApplication app;
    private final ChintuStage stage;
    private EditText editor;
    int destination;
    private MobileSurfaces.ResultState resultState = new MobileSurfaces.ResultState();
    private String resultScope;
    private ImageButton mic;
    final ChatDictation dictation;
    private int chatScroll = -1;
    private int activityScroll;
    private ScrollView currentScroll;
    private String lastTurnSignature = "";
    private String focusTurnId;
    private final WorkspaceActivityFeed activityFeed;


    ChatHome(MainActivity host) {
        this.host = host;
        this.app = host.app;
        this.dictation = new ChatDictation(host, this);
        this.activityFeed = new WorkspaceActivityFeed(host, this);
        this.stage = new ChintuStage(host);
        this.stage.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    }

    void dispose() { dictation.cancel(); stage.dispose(); }

    private void addStage(LinearLayout container, int height, String clip) {
        if (stage.getParent() != null) ((ViewGroup) stage.getParent()).removeView(stage);
        container.addView(stage, new LinearLayout.LayoutParams(MATCH, dp(height)));
        stage.showClip(clip);
    }

    void render() {
        editor = null;
        LinearLayout page = column();
        LinearLayout activityStrip = column();
        page.setFocusableInTouchMode(true);
        page.setBackgroundColor(BACKGROUND);
        page.setOnApplyWindowInsetsListener((view, insets) -> {
            android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            page.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            activityStrip.setVisibility(insets.isVisible(WindowInsets.Type.ime()) ? View.GONE : View.VISIBLE);
            return insets;
        });

        WorkspaceClient client = app.session;
        String scope = client == null ? "" : client.email + "/" + app.workspaceId;
        if (!scope.equals(resultScope)) {
            resultScope = scope;
            resultState = new MobileSurfaces.ResultState();
            chatScroll = -1;
            activityScroll = 0;
            lastTurnSignature = "";
            dictation.cancel();
        }
        mic = null;
        LinearLayout masthead = row();
        masthead.setPadding(dp(16), dp(4), dp(8), dp(4));
        TextView brand = host.heading("Chintu.", 29);
        brand.setTextColor(PRIMARY);
        masthead.addView(brand);
        TextView workspace = host.label("", 14, MUTED);
        workspace.setPadding(dp(12), 0, dp(6), 0);
        if (client != null) {
            for (WorkspaceClient.Business b : client.businesses) if (b.id.equals(app.workspaceId)) workspace.setText(b.name);
            if (client.businesses.size() > 1) {
                workspace.setMinHeight(dp(48)); workspace.setGravity(Gravity.CENTER_VERTICAL);
                workspace.setOnClickListener(v -> pickWorkspace());
                workspace.setContentDescription(str(R.string.choose_workspace) + " \u00b7 " + workspace.getText());
            }
        }
        masthead.addView(workspace, new LinearLayout.LayoutParams(0, WRAP, 1));
        if (client != null && app.workspaceId != null)
            masthead.addView(icon(R.drawable.ic_tools, R.string.capabilities, v -> openDirectory()));
        masthead.addView(icon(R.drawable.ic_account, R.string.account, v -> host.openAccount()));
        page.addView(masthead);
        rule(page);
        ChintuApplication.Conversation chat = app.conversation();
        if (destination == 0 && chat != null && !chat.turns.isEmpty()) {
            addStage(activityStrip, 82, clipFor(chat.turns.get(chat.turns.size() - 1)));
            page.addView(activityStrip);
        }
        if (destination == 2) {
            if (chat != null) app.loadResults();
            List<ResultStore.Entry> entries = results(chat);
            page.addView(MobileSurfaces.results(host, entries, resultState, chat != null && chat.loadingArchive,
                chat != null && chat.archiveFailed, chat == null ? null : chat.zone),
                new LinearLayout.LayoutParams(MATCH, 0, 1));
            currentScroll = null;
        } else {
            ScrollView scroll = new ScrollView(host);
            currentScroll = scroll;
            int activeDestination=destination;
            scroll.setOnScrollChangeListener((v,x,y,px,py) -> {
                if (currentScroll!=v) return;
                if (activeDestination==0) chatScroll=y; else activityScroll=y;
            });
            LinearLayout body = column();
            body.setPadding(dp(16), dp(12), dp(16), dp(12));
            scroll.addView(body);
            page.addView(scroll, new LinearLayout.LayoutParams(MATCH, 0, 1));
            if (destination == 1) {
                activityFeed.show(body, chat);
                int position = activityScroll;
                scroll.post(() -> scroll.scrollTo(0, position));
            } else {
                if (chat == null || chat.turns.isEmpty()) welcome(body);
                else {
                    View focus = null;
                    for (ChintuApplication.Turn turn : chat.turns) {
                        int start = body.getChildCount(); showTurn(body, turn);
                        if (turn.id.equals(focusTurnId)) focus = body.getChildAt(start);
                    }
                    final View anchor = focus;
                    ChintuApplication.Turn last = chat.turns.get(chat.turns.size()-1);
                    String signature = last.id + ":" + last.busy + ":" + last.declined + ":" + last.error + ":"
                        + (last.reply == null ? "" : last.reply.kind);
                    boolean move = !signature.equals(lastTurnSignature);
                    int saved = chatScroll;
                    scroll.post(() -> {
                        if (anchor != null) scroll.scrollTo(0, anchor.getTop());
                        else if (move || saved < 0) scroll.fullScroll(View.FOCUS_DOWN);
                        else scroll.scrollTo(0, saved);
                    });
                    focusTurnId = null; lastTurnSignature = signature;
                }
                composer(page, chat);
            }
        }
        page.addView(MobileSurfaces.navigation(host, destination, this::navigate));
        host.setContentView(page);
        page.requestApplyInsets();
    }

    private void navigate(int next) {
        if (next == destination) return;
        if (currentScroll != null) {
            if (destination == 0) chatScroll = currentScroll.getScrollY();
            if (destination == 1) activityScroll = currentScroll.getScrollY();
        }
        dictation.cancel(); destination = next;
        if (next == 1) activityFeed.refreshIfStale();
        render();
    }

    void viewTurn(String id) { focusTurnId = id; navigate(0); }

    private List<ResultStore.Entry> results(ChintuApplication.Conversation chat) {
        ArrayList<ResultStore.Entry> rows = new ArrayList<>();
        if (chat == null) return rows;
        HashSet<String> visible = new HashSet<>();
        for (int i = chat.turns.size()-1; i >= 0; i--) {
            ChintuApplication.Turn turn = chat.turns.get(i);
            if (turn.isResult() && visible.add(turn.id)) rows.add(turn.entry());
        }
        if (chat.archive != null) for (ResultStore.Entry row : chat.archive) if (visible.add(row.id)) rows.add(row);
        rows.sort((a, b) -> Long.compare(b.createdAt, a.createdAt));
        return rows;
    }

    private ImageButton icon(int image, int desc, View.OnClickListener listener) {
        ImageButton button = new ImageButton(host);
        button.setImageResource(image);
        button.setContentDescription(str(desc));
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(TINT), null, null));
        button.setPadding(dp(12), dp(12), dp(12), dp(12));
        button.setMinimumWidth(dp(48)); button.setMinimumHeight(dp(48));
        button.setOnClickListener(listener);
        return button;
    }

    private void openDirectory() {
        int[] labels = { R.string.tool_get_business_summary, R.string.tool_list_bookings, R.string.tool_prepare_booking,
            R.string.tool_search_customers, R.string.tool_list_services, R.string.tool_list_call_history, R.string.tool_list_inbox,
            R.string.tool_list_knowledge_notes, R.string.tool_list_scheduled_jobs, R.string.capabilities };
        String[] sections = {"briefing","bookings","new_booking","customers","services","calls","inbox","knowledge","reminders","tools"};
        ArrayList<String> names = new ArrayList<>();
        for (int label : labels) names.add(str(label));
        host.addExtraNames(names);
        new AlertDialog.Builder(host).setTitle(R.string.capabilities).setItems(names.toArray(new String[0]), (d,i) -> {
            if (i >= sections.length) host.openExtraIndex(i-sections.length);
            else if ("tools".equals(sections[i])) { if (destination != 0) navigate(0); showCapabilities(); }
            else host.openBusiness(sections[i]);
        }).setNegativeButton(R.string.cancel,null).show();
    }

    private String clipFor(ChintuApplication.Turn turn) {
        if (turn.busy && turn.awaitingApproval()) {
            switch (turn.reply.action) {
                case "CALL_START": return "Call";
                case "MESSAGE_SEND":
                case "BOOKING_CREATE":
                case "CUSTOMER_CREATE":
                case "SCHEDULED_JOB_CREATE":
                case "BUSINESS_RECEPTION_FOLLOW_UP_CREATE": return "Write";
                default: return "Think";
            }
        }
        if (turn.busy) return "Think";
        if (turn.reply != null && "clarification".equals(turn.reply.kind)) return "Listen";
        if (turn.awaitingApproval() || turn.error != 0) return "Listen";
        if (turn.isResult() && "executed".equals(turn.reply.kind)) return "Celebrate";
        if (turn.isResult()) return "Present";
        return "Idle";
    }

    private void welcome(LinearLayout body) {
        LinearLayout hero = column();
        hero.setBackground(host.panel(WHITE, BORDER));
        hero.setClipToOutline(true);
        addStage(hero, 190, "Idle");
        TextView title = host.heading(str(R.string.welcome), 25);
        title.setPadding(dp(14), dp(11), dp(14), dp(12));
        hero.addView(title);
        body.addView(hero);
        for (int prompt : new int[]{ R.string.prompt_brief, R.string.prompt_calls, R.string.prompt_tasks }) {
            TextView choice = host.label(str(prompt), 16, TEXT);
            choice.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
            choice.setMinHeight(dp(48));
            choice.setPadding(dp(9), dp(8), dp(9), dp(8));
            choice.setBackground(new RippleDrawable(ColorStateList.valueOf(TINT), null, null));
            choice.setOnClickListener(v -> fillDraft(str(prompt)));
            choice.setFocusable(true);
            body.addView(choice);
            rule(body);
        }
        if (app.session == null) {
            host.add(body, action(R.string.call_chintu, false, v -> host.callChintu()), 10);
        }
    }

    private void composer(LinearLayout page, ChintuApplication.Conversation chat) {
        rule(page);
        LinearLayout box = column();
        box.setBackgroundColor(WHITE);
        box.setPadding(dp(14), dp(6), dp(14), dp(8));
        if (app.session != null) {
            if (app.session.businesses.isEmpty()) {
                box.addView(host.status(str(R.string.no_workspace)));
                host.addCreateWorkspace(box);
            }
        } else if (app.sessionExpired) {
            box.addView(host.status(str(R.string.unauthorized)));
        }

        LinearLayout compose = row();
        EditText field = new EditText(host);
        editor = field;
        field.setHint(R.string.message_hint);
        field.setTextSize(16);
        field.setTextColor(TEXT);
        field.setHintTextColor(MUTED);
        field.setMaxLines(4);
        field.setMinHeight(dp(50));
        field.setInputType(android.text.InputType.TYPE_CLASS_TEXT
            | android.text.InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            | android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        field.setImeOptions(EditorInfo.IME_ACTION_SEND | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        field.setFilters(new InputFilter[]{new InputFilter.LengthFilter(3000)});
        field.setBackground(host.panel(BACKGROUND, BORDER));
        field.setPadding(dp(13), dp(10), dp(13), dp(10));
        field.setText(chat == null ? app.guestDraft : chat.draft);
        Button send = action(R.string.send, true, v -> send());
        boolean canSubmit = (app.session == null || chat != null) && !pending(chat);
        send.setEnabled(canSubmit && field.length() > 0);
        send.setAlpha(send.isEnabled() ? 1f : .50f);
        field.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence value, int start, int count, int after) {}
            public void onTextChanged(CharSequence value, int start, int before, int count) {
                if (chat == null) app.guestDraft = value.toString();
                else chat.draft = value.toString();
                if (chat == null || chat.turns.isEmpty()) stage.showClip(value.length() > 0 ? "Listen" : "Idle");
                send.setEnabled(canSubmit && !value.toString().trim().isEmpty());
                send.setAlpha(send.isEnabled() ? 1f : .50f);
            }
            public void afterTextChanged(Editable editable) {}
        });
        field.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId != EditorInfo.IME_ACTION_SEND) return false;
            if (send.isEnabled()) send();
            return true;
        });
        compose.addView(icon(R.drawable.ic_attach,R.string.choose_file,v -> host.pickChatFile()),
            new LinearLayout.LayoutParams(dp(48), dp(48)));
        mic = icon(R.drawable.ic_mic, R.string.dictate, v -> dictation.toggle());
        updateMicrophone();
        compose.addView(mic, new LinearLayout.LayoutParams(dp(48), dp(48)));
        compose.addView(field, new LinearLayout.LayoutParams(0, WRAP, 1));
        LinearLayout.LayoutParams sendParams = new LinearLayout.LayoutParams(WRAP, WRAP);
        sendParams.setMarginStart(dp(7));
        compose.addView(send, sendParams);
        host.add(box, compose, 4);
        page.addView(box);
    }

    void updateMicrophone() {
        if (mic == null || dictation == null) return;
        mic.setContentDescription(str(dictation.listening ? R.string.stop_dictation : R.string.dictate));
        mic.setImageResource(dictation.listening ? R.drawable.ic_check : R.drawable.ic_mic);
        mic.setSelected(dictation.listening);
    }
    void insertDictation(String text) {
        if (editor == null) return;
        int from = Math.max(0, editor.getSelectionStart());
        int to = Math.max(from, editor.getSelectionEnd());
        String prefix = from > 0 && !Character.isWhitespace(editor.getText().charAt(from - 1)) ? " " : "";
        editor.getText().replace(from, to, prefix + text);
        editor.requestFocus();
    }
    private boolean pending(ChintuApplication.Conversation chat) {
        if (chat == null || chat.turns.isEmpty()) return false;
        ChintuApplication.Turn last = chat.turns.get(chat.turns.size() - 1);
        return last.busy || last.awaitingApproval() || (last.error != 0 && !last.declined);
    }

    private void send() {
        String text = editor.getText().toString().trim();
        if (text.isEmpty()) return;
        if (app.session == null) {
            new AlertDialog.Builder(host).setMessage(R.string.sign_in_chat)
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.continue_google, (dialog, which) -> host.startSignIn()).show();
            return;
        }
        ChintuApplication.Conversation chat = app.conversation();
        if (chat == null || pending(chat)) return;
        ((InputMethodManager) host.getSystemService(Context.INPUT_METHOD_SERVICE))
            .hideSoftInputFromWindow(editor.getWindowToken(), 0);
        dictation.cancel();
        ChintuApplication.Turn turn = new ChintuApplication.Turn(text, AppLanguage.code(host));
        chat.turns.add(turn);
        chat.draft = "";
        app.submit(turn);
    }

    private void showTurn(LinearLayout body, ChintuApplication.Turn turn) {
        LinearLayout ask = bubble(body, TINT, true);
        ask.addView(byline(str(R.string.you)));
        ask.addView(selectable(turn.question));
        LinearLayout answer = bubble(body, WHITE, false);
        answer.addView(byline("Chintu"));
        if (turn.reply != null) {
            if (turn.awaitingApproval()) host.add(answer, host.heading(str(R.string.approval_required), 19), 3);
            JSONObject fields = turn.reply.getFields();
            if (fields != null && fields.length() > 0) {
                answer.addView(host.heading(str(actionLabel(turn.reply.action)), 17));
                String summary = displayFacts(fields, turn.reply.action);
                if (!summary.isEmpty()) host.add(answer, selectable(summary), 6);
                Button details=action(R.string.field_details, false, v ->
                    new AlertDialog.Builder(host).setTitle(R.string.field_details).setMessage(turn.reply.text)
                        .setPositiveButton(R.string.back,null).show());
                host.add(answer,details,6);
            } else host.add(answer, selectable(turn.reply.text), 4);
            if ("clarification".equals(turn.reply.kind)) for (String choice : turn.reply.choices) {
                Button select = host.button(choice, false);
                select.setOnClickListener(v -> fillDraft(choice));
                host.add(answer,select,5);
            }
        }
        if (turn.busy) host.add(answer, host.status(str(R.string.working)), 6);
        else if (!turn.reconciled.isEmpty()) host.add(answer, host.status(str("executed".equals(turn.reconciled) ? R.string.activity_executed : R.string.activity_expired)), 6);
        else if (turn.declined) {
            if (turn.confirmationSent) host.add(answer, host.status(str(R.string.unconfirmed_result)), 6);
            else if (turn.reply != null) host.add(answer, host.status(str(R.string.confirm_declined)), 6);
        }
        else {
            if (turn.error != 0) host.add(answer,
                host.status(str(turn.confirmationSent ? R.string.unconfirmed_result : turn.error)), 6);
            if (turn.error != 0 || turn.awaitingApproval()) {
                int yes = turn.awaitingApproval() && !turn.confirmationSent ? R.string.approve : R.string.retry;
                host.add(answer, action(yes, true, v -> app.submit(turn)), 8);
                if (turn.awaitingApproval() && !turn.confirmationSent) {
                    host.add(answer, action(R.string.edit_request, false, v -> {
                        turn.declined = true;
                        ChintuApplication.Conversation chat = app.conversation();
                        if (chat != null) chat.draft = turn.question;
                        render();
                        if (editor != null) editor.requestFocus();
                    }), 5);
                }
                int dismiss = turn.confirmationSent ? R.string.dismiss : (turn.awaitingApproval() ? R.string.decline : R.string.cancel);
                host.add(answer, action(dismiss, false, v -> {
                    turn.declined = true;
                    render();
                }), 5);
            } else if (turn.isResult()) {
                shareAction(answer, turn);
            }
        }
    }

    private String displayFacts(JSONObject fields, String parent) {
        List<String> lines=new ArrayList<>();
        for (java.util.Iterator<String> keys=fields.keys();keys.hasNext();) {
            String key=keys.next();Object value=fields.opt(key);
            if(value==null||value==JSONObject.NULL) continue;
            if(value instanceof JSONObject) {
                String child=displayFacts((JSONObject)value,key);
                if(!child.isEmpty()) lines.add(child);
                continue;
            }
            int label=switch(key) {
                case "name","display_name","customer_name","contact_name" ->
                    "service".equals(parent) ? R.string.biz_service : "job".equals(parent) || "SCHEDULED_JOB_CREATE".equals(parent)
                        ? R.string.tool_list_scheduled_jobs : R.string.biz_customer;
                case "service_name","service" -> R.string.biz_service;
                case "phone","contact_phone" -> R.string.biz_phone;
                case "to_number","address" -> R.string.operation_to;
                case "caller_id" -> R.string.operation_from;
                case "email" -> R.string.biz_email;
                case "spoken_message","message","body","task","prompt" -> R.string.biz_message;
                case "next_run_local","next_run_at","start_time","start_at","starts_at","start_iso","start_at_utc","end_at_utc","local_description" -> R.string.biz_time;
                case "timezone" -> R.string.operation_timezone;
                case "schedule","display" -> R.string.operation_schedule;
                case "duration_minutes" -> R.string.biz_duration;
                case "price","amount" -> R.string.biz_price;
                case "status" -> R.string.biz_status;
                case "channel","deliver","delivery","provider" -> R.string.operation_channel;
                case "notes" -> R.string.biz_notes;
                default -> 0;
            };
            if (label == 0 && ("action".equals(key) || key.endsWith("_id") || key.endsWith("_key")
                    || key.endsWith("_token") || "body_characters".equals(key))) continue;
            {
                String shown=String.valueOf(value);
                try { shown=MobileDates.at(host,Instant.parse(shown),app.conversation().zone); } catch (RuntimeException ignored) { }
                String caption = label == 0 ? key.replace('_',' ') : str(label);
                lines.add(caption + "  " + shown);
            }
        }
        return String.join("\n",lines);
    }

    private void shareAction(LinearLayout parent, ChintuApplication.Turn turn) {
        if (!turn.reply.receipt.isEmpty())
            host.add(parent, host.label(str(R.string.receipt) + " \u00b7 " + turn.reply.receipt, 13, MUTED), 6);
        host.add(parent, action(R.string.share, false, v -> host.shareResult(turn.reply.shareText())), 8);
    }

    static int actionLabel(String name) {
        return switch (name) {
            case "CALL_START" -> R.string.tool_prepare_outbound_call;
            case "MESSAGE_SEND" -> R.string.tool_prepare_message_send;
            case "BOOKING_CREATE" -> R.string.tool_prepare_booking;
            case "CUSTOMER_CREATE" -> R.string.tool_prepare_customer_creation;
            case "SCHEDULED_JOB_CREATE" -> R.string.tool_prepare_scheduled_job;
            case "BUSINESS_RECEPTION_FOLLOW_UP_CREATE" -> R.string.tool_prepare_business_reception_follow_up;
            default -> R.string.result;
        };
    }

    void pickWorkspace() {
        if (app.session == null) return;
        List<WorkspaceClient.Business> businesses = app.session.businesses;
        String[] labels = new String[businesses.size()];
        int selected = -1;
        for (int i = 0; i < labels.length; i++) {
            labels[i] = businesses.get(i).name;
            if (businesses.get(i).id.equals(app.workspaceId)) selected = i;
        }
        new AlertDialog.Builder(host).setTitle(R.string.choose_workspace)
            .setSingleChoiceItems(labels, selected, (dialog, which) -> {
                dictation.cancel();
                app.workspaceId = businesses.get(which).id;
                dialog.dismiss();
                host.render();
            }).setNegativeButton(R.string.cancel, null).show();
    }

    private void showCapabilities() {
        WorkspaceClient client = app.session;
        String business = app.workspaceId;
        AlertDialog progress = new AlertDialog.Builder(host).setTitle(R.string.capabilities)
            .setMessage(R.string.working).setNegativeButton(R.string.cancel, null).show();
        app.worker.execute(() -> {
            List<String> ids = null;
            try {
                ids = client.capabilities(business);
            } catch (Exception ignored) {
                // Older servers can serve chat without exposing the catalog.
            }
            List<String> tools = ids;
            host.runOnUiThread(() -> {
                if (host.isDestroyed() || !progress.isShowing()) return;
                progress.dismiss();
                if (app.session != client || !business.equals(app.workspaceId)) return;
                if (tools == null) {
                    Toast.makeText(host, R.string.unavailable, Toast.LENGTH_LONG).show();
                    return;
                }
                LinkedHashSet<Integer> actions = new LinkedHashSet<>();
                for (String id : tools) {
                    int label = toolLabel(id);
                    if (label != 0) actions.add(label);
                }
                ArrayList<String> captions = new ArrayList<>();
                for (int action : actions) captions.add(str(action));
                AlertDialog.Builder dlg = new AlertDialog.Builder(host).setTitle(R.string.capabilities);
                if (captions.isEmpty()) dlg.setMessage(R.string.no_capabilities);
                else dlg.setItems(captions.toArray(new String[0]), (dialog, index) -> fillDraft(captions.get(index)));
                dlg.setNegativeButton(R.string.cancel, null).show();
            });
        });
    }

    private static int toolLabel(String tool) {
        switch (tool) {
            case "get_business_summary": return R.string.tool_get_business_summary;
            case "list_services": return R.string.tool_list_services;
            case "search_customers": return R.string.tool_search_customers;
            case "find_booking_slots": return R.string.tool_find_booking_slots;
            case "list_bookings": return R.string.tool_list_bookings;
            case "list_inbox": return R.string.tool_list_inbox;
            case "get_conversation": return R.string.tool_get_conversation;
            case "list_call_history": return R.string.tool_list_call_history;
            case "get_business_reception_call_summary": return R.string.tool_get_business_reception_call_summary;
            case "list_knowledge_notes": return R.string.tool_list_knowledge_notes;
            case "read_knowledge_note": return R.string.tool_read_knowledge_note;
            case "list_scheduled_jobs": return R.string.tool_list_scheduled_jobs;
            case "prepare_customer_creation": return R.string.tool_prepare_customer_creation;
            case "prepare_booking": return R.string.tool_prepare_booking;
            case "prepare_outbound_call": return R.string.tool_prepare_outbound_call;
            case "prepare_message_send": return R.string.tool_prepare_message_send;
            case "prepare_scheduled_job": return R.string.tool_prepare_scheduled_job;
            case "prepare_business_reception_follow_up": return R.string.tool_prepare_business_reception_follow_up;
            default: return 0;
        }
    }

    private void fillDraft(String text) {
        if (editor == null) return;
        editor.setText(text);
        editor.setSelection(editor.length());
        editor.requestFocus();
        ((InputMethodManager) host.getSystemService(Context.INPUT_METHOD_SERVICE))
            .showSoftInput(editor, InputMethodManager.SHOW_IMPLICIT);
    }

    private LinearLayout bubble(LinearLayout body, int color, boolean fromUser) {
        LinearLayout panel = column();
        panel.setBackground(host.panel(color, BORDER));
        panel.setPadding(dp(13), dp(10), dp(13), dp(10));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(MATCH, WRAP);
        if (fromUser) params.setMarginStart(dp(32));
        else params.setMarginEnd(dp(10));
        params.topMargin = dp(8);
        body.addView(panel, params);
        return panel;
    }

    private TextView selectable(String text) {
        TextView value = host.label(text, 16, TEXT);
        value.setTextIsSelectable(true);
        return value;
    }

    private TextView byline(String text) {
        TextView view = host.label(text, 13, PRIMARY);
        view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return view;
    }

    private void rule(LinearLayout parent) {
        View line = new View(host);
        line.setBackgroundColor(BORDER);
        parent.addView(line, new LinearLayout.LayoutParams(MATCH, dp(1)));
    }

    private LinearLayout column() {
        LinearLayout view = new LinearLayout(host);
        view.setOrientation(LinearLayout.VERTICAL);
        return view;
    }

    private LinearLayout row() {
        LinearLayout view = new LinearLayout(host);
        view.setGravity(Gravity.CENTER_VERTICAL);
        return view;
    }

    private Button action(int label, boolean primary, View.OnClickListener listener) {
        Button result = host.button(str(label), primary);
        result.setOnClickListener(listener);
        return result;
    }

    private String str(int key) { return host.getString(key); }
    private int dp(int value) { return host.dp(value); }
}
