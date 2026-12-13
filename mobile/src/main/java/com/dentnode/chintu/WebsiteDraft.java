package com.dentnode.chintu;

import android.app.AlertDialog;
import android.text.InputFilter;
import android.text.InputType;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.UUID;

/** Edits text only while the site remains unpublished. Chintu binds confirmation to its revision. */
final class WebsiteDraft {
    private final MainActivity host;
    private final WorkspaceClient session;
    private final String business;
    private final JSONObject website;
    private final Runnable refresh;
    private String requestId;
    private String lastDraft;
    private AlertDialog dialog;
    private TextView status;
    private JSONObject prepared;

    WebsiteDraft(MainActivity host, WorkspaceClient session, String business, JSONObject website, Runnable refresh) {
        this.host = host;
        this.session = session;
        this.business = business;
        this.website = website;
        this.refresh = refresh;
    }

    void open() {
        LinearLayout form = new LinearLayout(host);
        form.setOrientation(LinearLayout.VERTICAL);
        int pad = host.dp(20);
        form.setPadding(pad, pad, pad, pad);
        EditText headline = field(form, R.string.account_headline, "headline", 120);
        EditText tagline = field(form, R.string.account_tagline, "tagline", 300);
        status = host.status("");
        host.add(form, status, 8);
        ScrollView scroll = new ScrollView(host);
        scroll.addView(form);
        dialog = new AlertDialog.Builder(host).setTitle(R.string.account_edit_draft).setView(scroll)
            .setNegativeButton(R.string.cancel, null).setPositiveButton(R.string.owner_review, null).show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            JSONObject changes = new JSONObject();
            try {
                addChanged(changes, "headline", headline);
                addChanged(changes, "tagline", tagline);
                if (changes.length() == 0) {
                    headline.requestFocus();
                    headline.setError(host.getString(R.string.owner_invalid));
                    return;
                }
                changes.put("published", false);
                String body = changes.toString();
                if (!body.equals(lastDraft)) {
                    lastDraft = body;
                    requestId = UUID.randomUUID().toString();
                }
            } catch (org.json.JSONException impossible) {
                return;
            }
            submit(changes);
        });
    }

    private EditText field(LinearLayout form, int title, String key, int limit) {
        TextView label = host.heading(host.getString(title), 16);
        host.add(form, label, 8);
        EditText input = new EditText(host);
        input.setId(android.view.View.generateViewId());
        label.setLabelFor(input.getId());
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setFilters(new InputFilter[] { new InputFilter.LengthFilter(limit) });
        input.setText(text(website, key));
        host.add(form, input, 0);
        return input;
    }

    private static String text(JSONObject data, String key) {
        return data.isNull(key) ? "" : data.optString(key);
    }

    private void addChanged(JSONObject changes, String key, EditText input) throws org.json.JSONException {
        String value = input.getText().toString().trim();
        if (!value.equals(text(website, key))) changes.put(key, value.isEmpty() ? JSONObject.NULL : value);
    }

    private boolean current() {
        return dialog.isShowing() && !host.isDestroyed() && !host.isFinishing()
            && host.app.session == session && business.equals(host.app.workspaceId);
    }

    private void submit(JSONObject changes) {
        if (!current()) return;
        boolean committing = prepared != null;
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
        status.setText(R.string.biz_busy);
        host.app.worker.execute(() -> {
            JSONObject result = null;
            try {
                if (committing) {
                    String id = prepared.getString("operation_id");
                    JSONObject committed = session.tool(business, "commit_operation", new JSONObject()
                        .put("operation_id", id).put("operation_token", prepared.getString("operation_token")));
                    if (!id.equals(committed.getString("operation_id")) || !"executed".equals(committed.getString("status"))
                        || committed.getJSONObject("result").getJSONObject("website").getBoolean("published")) {
                        throw new IllegalStateException();
                    }
                    result = committed;
                } else {
                    JSONObject args = new JSONObject(changes.toString()).put("idempotency_key", requestId);
                    JSONObject draft = session.tool(business, "prepare_website_update", args);
                    if (matchesDraft(draft, website, changes)) result = draft;
                }
            } catch (Exception unavailable) {
                // A retry after a lost confirmation response uses the same operation and token.
            }
            final JSONObject response = result;
            host.runOnUiThread(() -> {
                if (!current()) return;
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(true);
                if (response == null) {
                    status.setText(committing ? R.string.unconfirmed_result : R.string.biz_failed);
                } else if (committing) {
                    dialog.dismiss();
                    android.widget.Toast.makeText(host, R.string.account_draft_saved, android.widget.Toast.LENGTH_SHORT).show();
                    refresh.run();
                } else {
                    prepared = response;
                    review(changes);
                }
            });
        });
    }

    static boolean matchesDraft(JSONObject operation, JSONObject base, JSONObject changes) throws Exception {
        if (!"WEBSITE_UPDATE".equals(operation.getString("action")) || !"pending".equals(operation.getString("status"))
            || !operation.getBoolean("requires_confirmation") || !operation.getString("operation_token").matches("[A-Za-z0-9_-]{43}")) return false;
        UUID.fromString(operation.getString("operation_id"));
        JSONObject preview = operation.getJSONObject("preview");
        JSONObject fields = preview.getJSONObject("changes");
        JSONObject publication = fields.getJSONObject("published");
        if (!"update_website".equals(preview.getString("action"))
            || base.getBoolean("published") || changes.getBoolean("published")
            || preview.getBoolean("publishes") || preview.getBoolean("unpublishes")
            || publication.getBoolean("before") || publication.getBoolean("after")
            || fields.length() != changes.length()) return false;
        for (String key : new String[]{"headline","tagline"}) {
            if (fields.has(key) != changes.has(key)) return false;
            if (!fields.has(key)) continue;
            JSONObject pair = fields.getJSONObject(key);
            if (!pair.has("before") || !pair.has("after") || !text(pair, "before").equals(text(base, key))
                || !text(pair, "after").equals(text(changes, key))) return false;
        }
        return true;
    }

    private void review(JSONObject changes) {
        dialog.dismiss();
        StringBuilder diff = new StringBuilder();
        for (String key : new String[]{"headline","tagline"}) {
            if (!changes.has(key)) continue;
            int title = "headline".equals(key) ? R.string.account_headline : R.string.account_tagline;
            if (diff.length() > 0) diff.append("\n\n");
            diff.append(host.getString(title)).append("\n").append(host.getString(R.string.account_current))
                .append("\n").append(text(website, key)).append("\n").append(host.getString(R.string.account_revised))
                .append("\n").append(text(changes, key));
        }
        LinearLayout panel = new LinearLayout(host);
        panel.setOrientation(LinearLayout.VERTICAL);
        int pad = host.dp(20);
        panel.setPadding(pad,pad,pad,pad);
        host.add(panel, host.label(diff.toString(), 16, MainActivity.TEXT), 0);
        status = host.status("");
        host.add(panel, status, 8);
        ScrollView scroll = new ScrollView(host);
        scroll.addView(panel);
        dialog = new AlertDialog.Builder(host).setTitle(R.string.owner_review).setView(scroll)
            .setNegativeButton(R.string.cancel, null).setPositiveButton(R.string.account_save_draft, null).show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> submit(changes));
    }
}
