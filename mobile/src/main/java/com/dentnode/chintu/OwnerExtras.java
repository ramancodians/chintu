package com.dentnode.chintu;

import android.app.AlertDialog;
import android.content.DialogInterface;
import android.net.Uri;
import android.text.InputFilter;
import android.text.InputType;
import android.view.View;
import android.widget.ArrayAdapter;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.Toast;
import java.math.BigDecimal;
import java.text.NumberFormat;
import java.text.ParsePosition;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Currency;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

/** Owner workflows launched from Chat and Account. All writes have a visible user entry point. */
final class OwnerExtras {
    private final MainActivity host;
    private final WorkspaceClient session;
    private final String workspace;
    private final Locale locale;
    private final java.util.Map<String, String> mediaRequests = new java.util.HashMap<>();

    static void show(MainActivity host, String section) {
        if (host.app.session == null) { host.startSignIn(); return; }
        OwnerExtras page = new OwnerExtras(host);
        if ("create".equals(section) && page.session.businesses.isEmpty()) { page.createWorkspace(); return; }
        if (page.workspace == null) { page.message(R.string.no_workspace); return; }
        switch (section) {
            case "drafts": page.draftEditor(); break;
            case "finance": page.payments(null); break;
            case "forms": page.submissions(null); break;
            default: page.message(R.string.unavailable);
        }
    }

    private OwnerExtras(MainActivity host) {
        this.host = host;
        this.session = host.app.session;
        this.workspace = host.app.workspaceId;
        this.locale = host.getResources().getConfiguration().getLocales().get(0);
    }

    private boolean current() {
        return !host.isDestroyed() && !host.isFinishing() && session == host.app.session
            && Objects.equals(workspace, host.app.workspaceId);
    }

    private interface Task<T> { T run() throws Exception; }
    private interface Show<T> { void show(T data) throws Exception; }

    private <T> void run(int title, Task<T> task, Show<T> success, boolean uncertainOnFailure) {
        AlertDialog loading = new AlertDialog.Builder(host).setTitle(title)
            .setMessage(R.string.working).setCancelable(false).show();
        host.app.worker.execute(() -> {
            T result = null; Exception failure = null;
            try { if (current()) result = task.run(); } catch (Exception ex) { failure = ex; }
            T value = result; Exception error = failure;
            host.runOnUiThread(() -> {
                if (host.isDestroyed()) return;
                loading.dismiss();
                if (!current()) return;
                if (error == null) {
                    try { success.show(value); return; }
                    catch (Exception invalid) { message(R.string.unavailable); return; }
                }
                if (error instanceof WorkspaceClient.Failure && ((WorkspaceClient.Failure) error).status == 401) {
                    host.app.useSession(null);
                    host.app.sessionExpired = true;
                    host.render();
                    message(R.string.unauthorized);
                } else if (error instanceof WorkspaceClient.Failure
                    && "BRAND_KIT_REQUIRED".equals(((WorkspaceClient.Failure) error).code)) {
                    message(R.string.draft_brand_required);
                } else message(uncertainOnFailure ? R.string.unconfirmed_result : R.string.unavailable);
            });
        });
    }

    private void message(int resource) { Toast.makeText(host, resource, Toast.LENGTH_LONG).show(); }

    private LinearLayout form() {
        LinearLayout layout = new LinearLayout(host);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setPadding(host.dp(22), host.dp(6), host.dp(22), 0);
        return layout;
    }

    private EditText input(LinearLayout parent, int label, int max, boolean multiline) {
        EditText field = new EditText(host);
        field.setHint(label);
        field.setSingleLine(!multiline);
        field.setMaxLines(multiline ? 5 : 1);
        field.setFilters(new InputFilter[]{new InputFilter.LengthFilter(max)});
        parent.addView(field);
        return field;
    }

    private void createWorkspace() {
        int[] titles = {R.string.industry_general,R.string.industry_clinic,R.string.industry_salon,
            R.string.industry_fitness,R.string.industry_consulting,R.string.industry_repair,R.string.industry_education};
        String[] ids = {"general","clinic","salon","fitness","consulting","repair","education"};
        String[] names = new String[titles.length];
        for(int i = 0; i < names.length; i++) names[i] = host.getString(titles[i]);
        LinearLayout form = form();
        EditText name = input(form, R.string.business_name, 200, false);
        TextView label = new TextView(host); label.setText(R.string.business_type); form.addView(label);
        Spinner industry = new Spinner(host);
        industry.setContentDescription(host.getString(R.string.business_type));
        ArrayAdapter<String> types = new ArrayAdapter<>(host, android.R.layout.simple_spinner_item, names);
        types.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        industry.setAdapter(types); form.addView(industry);
        AlertDialog editor = new AlertDialog.Builder(host).setTitle(R.string.owner_create).setView(form)
            .setPositiveButton(R.string.owner_review, null).setNegativeButton(R.string.cancel, null).show();
        editor.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener(v -> {
            String businessName = name.getText().toString().trim();
            if(businessName.isEmpty()) { name.setError(host.getString(R.string.business_name)); return; }
            int index = industry.getSelectedItemPosition();
            new AlertDialog.Builder(host).setTitle(R.string.owner_create).setMessage(businessName + "\n" + names[index])
                .setNegativeButton(R.string.cancel,null).setPositiveButton(R.string.owner_create,(dialog, which) -> {
                    editor.dismiss();
                    run(R.string.owner_create, () -> {
                        WorkspaceClient checked = session.refresh();
                        if (!checked.businesses.isEmpty()) return checked;
                        try {
                            session.request("/api/business/onboarding",new JSONObject().put("name",businessName)
                                .put("industry",ids[index]).put("publishWebsite",false).put("createOnly",true));
                        } catch (WorkspaceClient.Failure failed) {
                            if (failed.status != 409) throw failed;
                        }
                        return session.refresh();
                    }, updated -> { host.app.useSession(updated); host.render(); }, false);
                }).show();
        });
    }

    private void draftEditor() {
        LinearLayout form = form();
        EditText prompt = input(form, R.string.draft_prompt, 1600, true);
        EditText copy = input(form, R.string.owner_drafts, 12000, true);
        LinearLayout media = new LinearLayout(host);
        form.addView(media);
        for (boolean image : new boolean[]{true, false}) {
            android.widget.Button button = new android.widget.Button(host);
            button.setText(image ? R.string.draft_image : R.string.draft_audio);
            media.addView(button);
            button.setOnClickListener(v -> {
                String brief = prompt.getText().toString().trim();
                String script = copy.getText().toString().trim();
                mediaLibrary(image, !image && !script.isEmpty() ? script : brief);
            });
        }
        AlertDialog editor = new AlertDialog.Builder(host).setTitle(R.string.owner_drafts).setView(form)
            .setNegativeButton(R.string.cancel,null).setNeutralButton(R.string.draft_generate,null)
            .setPositiveButton(R.string.draft_save,null).show();
        editor.getButton(DialogInterface.BUTTON_NEUTRAL).setOnClickListener(v -> {
            String brief = prompt.getText().toString().trim();
            if (brief.isEmpty()) { prompt.setError(host.getString(R.string.draft_prompt)); return; }
            String currentDraft = copy.getText().toString().trim();
            String request = "Write a customer-facing draft in the selected language. Return only the draft. "
                + "Do not contact anyone or use an action tool.\n" + brief
                + (currentDraft.isEmpty() ? "" : "\nRevise this text:\n" + currentDraft);
            if (request.length() > 3000) { copy.setError(host.getString(R.string.owner_invalid)); return; }
            run(R.string.draft_generate, () -> session.turn(workspace,UUID.randomUUID().toString(),
                UUID.randomUUID().toString(),request,locale.getLanguage()), reply -> {
                    if ("reply".equals(reply.kind)) copy.setText(reply.text);
                    else if ("clarification".equals(reply.kind)) prompt.setError(reply.text);
                    else message(R.string.unavailable);
                },false);
        });
        editor.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener(v -> {
            String content = copy.getText().toString().trim();
            if (content.isEmpty()) { copy.setError(host.getString(R.string.owner_drafts)); return; }
            String title = prompt.getText().toString().trim();
            ResultStore.Entry entry = new ResultStore.Entry(UUID.randomUUID().toString(),
                title.isEmpty() ? host.getString(R.string.owner_drafts) : title, content, "",
                System.currentTimeMillis(), "CONTENT_DRAFT", content);
            saveResult(entry, () -> { editor.dismiss(); message(R.string.owner_saved); });
        });
    }

    private void saveResult(ResultStore.Entry entry, Runnable afterSave) {
        run(R.string.draft_save, () -> {
            try (ResultStore store = new ResultStore(host.getApplicationContext())) {
                store.save(session.email, workspace, entry);
            }
            return entry;
        }, saved -> {
            ChintuApplication.Conversation chat = host.app.conversation();
            if (chat != null) { chat.archive = null; chat.archiveFailed = false; }
            host.render();
            afterSave.run();
        }, false);
    }

    private void mediaLibrary(boolean image, String brief) {
        int title = image ? R.string.draft_image : R.string.draft_audio;
        String listTool = image ? "list_images" : "list_call_audio";
        String createTool = image ? "make_image" : "make_call_audio";
        run(title, () -> {
            List<String> tools = session.workspaceTools(workspace);
            if (!tools.contains(listTool)) throw new IllegalStateException("Media unavailable");
            return session.tool(workspace, listTool, new JSONObject()).put("can_create",
                tools.contains(createTool) && tools.contains("estimate_ai_credit_job"));
        }, page -> {
            JSONArray rows = page.getJSONArray(image ? "images" : "clips");
            AlertDialog.Builder gallery = new AlertDialog.Builder(host).setTitle(title)
                .setNegativeButton(R.string.cancel, null);
            if (rows.length() == 0) gallery.setMessage(R.string.owner_empty);
            else {
                String[] labels = new String[rows.length()];
                for (int i = 0; i < labels.length; i++) {
                    JSONObject row = rows.getJSONObject(i);
                    labels[i] = text(row, image ? "prompt" : "label");
                    if (labels[i].isEmpty()) labels[i] = text(row, image ? "image_id" : "text");
                }
                gallery.setItems(labels, (d, i) -> mediaDetail(image, rows.optJSONObject(i)));
            }
            if (page.optBoolean("can_create")) gallery.setPositiveButton(R.string.draft_generate, (d, i) -> {
                if (brief.length() < (image ? 3 : 1) || brief.length() > (image ? 4000 : 1500)) {
                    message(R.string.draft_prompt); return;
                }
                quoteMedia(image, brief);
            });
            gallery.show();
        }, false);
    }

    private void quoteMedia(boolean image, String brief) {
        int title = image ? R.string.draft_image : R.string.draft_audio;
        run(title, () -> session.tool(workspace, "estimate_ai_credit_job", new JSONObject()
            .put("feature", image ? "image_1k" : "ivr_audio").put("requested_units", 1)), quote -> {
            if (!quote.optBoolean("may_start_with_credits") || quote.isNull("maximum_credits")) {
                message(R.string.unavailable); return;
            }
            int cap = quote.getInt("maximum_credits");
            if (cap < 0) throw new IllegalStateException("Invalid quote");
            String requestKey = image + "\n" + cap + "\n" + brief;
            String id = mediaRequests.computeIfAbsent(requestKey, ignored -> UUID.randomUUID().toString());
            String price = host.getString(R.string.draft_credit_cap, NumberFormat.getIntegerInstance(locale).format(cap));
            new AlertDialog.Builder(host).setTitle(title).setMessage(brief + "\n\n" + price)
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.draft_generate, (dialog, which) -> run(title, () -> {
                    JSONObject input = new JSONObject().put(image ? "prompt" : "text", brief)
                        .put("idempotency_key", id).put("max_credits", cap);
                    if (image) input.put("size", "1K");
                    return session.tool(workspace, image ? "make_image" : "make_call_audio", input);
                }, done -> {
                    JSONObject asset = done.optJSONObject(image ? "image" : "clip");
                    if (asset == null) { message(R.string.unconfirmed_result); return; }
                    mediaRequests.remove(requestKey);
                    Uri link = mediaUri(image, asset);
                    if (link == null) { message(R.string.unavailable); return; }
                    String artifact = asset.getString(image ? "image_id" : "clip_id");
                    ResultStore.Entry entry = new ResultStore.Entry("media-" + id + "-" + artifact,
                        host.getString(title), brief, "", System.currentTimeMillis(),
                        image ? "IMAGE_DRAFT" : "AUDIO_DRAFT", link.toString());
                    saveResult(entry, () -> mediaDetail(image, asset));
                }, true)).show();
        }, false);
    }

    private Uri mediaUri(boolean image, JSONObject row) {
        if (row == null) return null;
        Uri uri = Uri.parse(text(row, "url"));
        String authority = new AuthClient(host).host;
        List<String> path = uri.getPathSegments();
        if (!"https".equals(uri.getScheme()) || !authority.equalsIgnoreCase(uri.getEncodedAuthority())
            || path.size() != 4 || !"api".equals(path.get(0))
            || !(image ? "images" : "audio").equals(path.get(1)) || !workspace.equals(path.get(2))
            || !path.get(3).matches("[A-Za-z0-9_-]+[.](png|jpg|jpeg|webp|wav)")
            || uri.getQuery() != null || uri.getFragment() != null) return null;
        return uri;
    }

    private void mediaDetail(boolean image, JSONObject row) {
        Uri uri = mediaUri(image, row);
        if (uri == null) { message(R.string.unavailable); return; }
        new AlertDialog.Builder(host).setTitle(image ? R.string.draft_image : R.string.draft_audio)
            .setMessage(text(row, image ? "prompt" : "text")).setNegativeButton(R.string.cancel, null)
            .setNeutralButton(R.string.share, (d, w) -> host.share(uri.toString()))
            .setPositiveButton(R.string.draft_preview, (d, w) -> {
                try { host.startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, uri)); }
                catch (android.content.ActivityNotFoundException unavailable) { message(R.string.unavailable); }
            }).show();
    }

    private static String text(JSONObject item, String key) {
        return item == null || item.isNull(key) ? "" : item.optString(key);
    }

    private static JSONObject args(String cursor) throws Exception {
        JSONObject input = new JSONObject().put("limit", 25);
        if (cursor != null && !cursor.isEmpty()) input.put("cursor",cursor);
        return input;
    }

    private String amount(JSONObject payment) throws Exception {
        Currency unit = Currency.getInstance(payment.getString("currency"));
        NumberFormat format = NumberFormat.getCurrencyInstance(locale);
        format.setCurrency(unit);
        // The payments API stores amounts in hundredths, including amounts in INR.
        return format.format(BigDecimal.valueOf(payment.getLong("amount_minor"),2));
    }

    private String paymentStatus(JSONObject row) {
        switch (text(row,"status")) {
            case "PAID": return host.getString(R.string.payment_paid);
            case "PENDING": return host.getString(R.string.payment_pending);
            case "FAILED": return host.getString(R.string.payment_failed);
            case "REFUNDED": return host.getString(R.string.payment_refunded);
            default: return text(row,"status");
        }
    }

    private void payments(String cursor) {
        run(R.string.owner_finance, () -> {
            List<String> tools = session.workspaceTools(workspace);
            JSONObject page = tools.contains("list_payments")
                ? session.tool(workspace,"list_payments",args(cursor)) : new JSONObject();
            return page.put("can_create",tools.contains("prepare_payment_link") && tools.contains("commit_operation"));
        }, page -> {
            JSONArray rows = page.optJSONArray("payments");
            boolean canCreate = page.getBoolean("can_create");
            if (rows == null && !canCreate) { message(R.string.unavailable); return; }
            AlertDialog.Builder list = new AlertDialog.Builder(host).setTitle(R.string.owner_finance)
                .setNegativeButton(R.string.cancel,null);
            if (rows == null || rows.length() == 0) list.setMessage(R.string.owner_empty);
            else {
                String[] labels = new String[rows.length()];
                for (int i = 0; i < labels.length; i++) {
                    JSONObject row = rows.getJSONObject(i);
                    labels[i] = text(row,"payer_name") + " · " + amount(row) + "\n" + paymentStatus(row);
                }
                list.setItems(labels,(dialog,n) -> paymentDetail(rows.optJSONObject(n)));
            }
            if (canCreate) list.setPositiveButton(R.string.payment_link,(d,n) -> paymentForm());
            String next = text(page,"next_cursor");
            if (!next.isEmpty()) list.setNeutralButton(R.string.owner_next,(d,n) -> payments(next));
            list.show();
        }, false);
    }

    private void paymentDetail(JSONObject row) {
        if (row == null) return;
        String summary;
        try { summary = amount(row) + " · " + paymentStatus(row) + "\n" + text(row,"payer_name")
            + "\n" + text(row,"receipt_number"); }
        catch(Exception malformed) { message(R.string.unavailable); return; }
        AlertDialog.Builder detail = new AlertDialog.Builder(host).setTitle(R.string.owner_finance)
            .setMessage(summary).setNegativeButton(R.string.cancel,null);
        String link = text(row,"payment_link_url");
        if ("PENDING".equals(text(row,"status")) && "https".equals(Uri.parse(link).getScheme())) {
            detail.setPositiveButton(R.string.share,(d,n) -> host.share(link));
        }
        detail.show();
    }

    private void paymentForm() {
        LinearLayout form = form();
        EditText payer = input(form,R.string.payment_payer,200,false);
        EditText amount = input(form,R.string.payment_amount,18,false);
        amount.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL);
        AlertDialog editor = new AlertDialog.Builder(host).setTitle(R.string.payment_link).setView(form)
            .setNegativeButton(R.string.cancel,null).setPositiveButton(R.string.owner_review,null).show();
        editor.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener(v -> {
            String customer = payer.getText().toString().trim();
            if (customer.isEmpty()) { payer.setError(host.getString(R.string.payment_payer)); return; }
            long minor;
            try {
                String raw = amount.getText().toString().trim();
                java.text.DecimalFormat parser = (java.text.DecimalFormat) NumberFormat.getNumberInstance(locale);
                parser.setParseBigDecimal(true); parser.setGroupingUsed(false);
                ParsePosition end = new ParsePosition(0);
                BigDecimal value = (BigDecimal) parser.parse(raw,end);
                if (value == null || end.getIndex() != raw.length()) throw new NumberFormatException();
                minor = value.movePointRight(2).longValueExact();
                if (minor < 100 || minor > 1_000_000_000L) throw new NumberFormatException();
            } catch (RuntimeException invalid) { amount.setError(host.getString(R.string.owner_invalid)); return; }
            String key = UUID.randomUUID().toString();
            run(R.string.owner_review, () -> session.tool(workspace,"prepare_payment_link",new JSONObject()
                .put("payer_name",customer).put("amount_minor",minor).put("currency","INR")
                .put("notify_sms",false).put("idempotency_key",key)), prepared -> {
                JSONObject p = prepared.getJSONObject("preview");
                if (!"PAYMENT_LINK_CREATE".equals(prepared.getString("action"))
                    || !"pending".equals(prepared.getString("status")) || !prepared.getBoolean("requires_confirmation")
                    || !customer.equals(p.getString("payer_name")) || minor != p.getLong("amount_minor")
                    || !"INR".equals(p.getString("currency")) || !"razorpay".equals(p.getString("provider"))
                    || !p.getString("delivery").startsWith("link_only")) throw new IllegalStateException("Unexpected preview");
                editor.dismiss();
                String exact = p.getString("payer_name") + "\n" + amount(p) + "\nRazorpay";
                new AlertDialog.Builder(host).setTitle(R.string.payment_link).setMessage(exact)
                    .setNegativeButton(R.string.cancel,null).setPositiveButton(R.string.payment_link,(d,w) ->
                        run(R.string.payment_link, () -> session.tool(workspace,"commit_operation",new JSONObject()
                            .put("operation_id",prepared.getString("operation_id")).put("operation_token",prepared.getString("operation_token"))),
                        done -> {
                            if(!"executed".equals(done.getString("status"))) throw new IllegalStateException("Unknown state");
                            JSONObject payment = done.getJSONObject("result").getJSONObject("payment");
                            String state = paymentStatus(payment);
                            String link = text(payment,"payment_link_url");
                            if (!"PENDING".equals(text(payment,"status")) || !"https".equals(Uri.parse(link).getScheme())) link = "";
                            ResultStore.Entry entry = new ResultStore.Entry(prepared.getString("operation_id"),
                                host.getString(R.string.payment_link), text(payment,"payer_name") + "\n" + amount(payment) + " · " + state,
                                text(done,"receipt_id"), System.currentTimeMillis(), "PAYMENT_LINK_CREATE", link);
                            saveResult(entry, () -> paymentDetail(payment));
                        },true)).show();
            },false);
        });
    }

    private void submissions(String cursor) {
        String path = "/api/business/reception-forms/" + Uri.encode(workspace) + "/receipts?limit=25"
            + (cursor == null ? "" : "&cursor=" + Uri.encode(cursor));
        run(R.string.owner_forms, () -> {
            JSONObject page = session.request(path,null);
            JSONObject selected = session.request("/api/business/reception-forms/" + Uri.encode(workspace) + "/selection",null)
                .optJSONObject("selection");
            if (selected != null) page.put("selection", selected);
            try {
                JSONObject context = session.context(workspace);
                if (workspace.equals(context.getJSONObject("business").getString("id"))) {
                    page.put("timezone", context.optString("timezone"));
                }
            } catch (WorkspaceClient.Failure error) {
                if (error.status != 403 && error.status != 404) throw error;
            }
            return page;
        }, page -> {
            JSONArray rows = page.getJSONArray("receipts");
            AlertDialog.Builder list = new AlertDialog.Builder(host).setTitle(R.string.owner_forms)
                .setNegativeButton(R.string.cancel,null);
            JSONObject selection = page.optJSONObject("selection");
            if (selection != null) list.setTitle(host.getString(R.string.owner_forms) + "\n"
                + text(selection,"formId") + " · " + text(selection,"formVersion"));
            if (rows.length() == 0) list.setMessage(R.string.owner_empty);
            else {
                String[] labels = new String[rows.length()];
                for (int i = 0; i < labels.length; i++) {
                    JSONObject row = rows.getJSONObject(i);
                    labels[i] = text(row,"formId") + " · " + text(row,"formVersion") + "\n"
                        + MobileDates.at(host, Instant.parse(row.getString("submittedAt")), page.optString("timezone"));
                }
                list.setItems(labels,(d,i) -> {
                    JSONObject row = rows.optJSONObject(i);
                    Object answers = row.opt("answers");
                    StringBuilder fields = new StringBuilder();
                    if (answers instanceof JSONObject) {
                        JSONObject map = (JSONObject)answers;
                        for (Iterator<String> keys = map.keys(); keys.hasNext();) {
                            String k = keys.next(); fields.append(k).append("\n").append(text(map,k)).append("\n\n");
                        }
                    } else if (answers != null && answers != JSONObject.NULL) fields.append(answers);
                    new AlertDialog.Builder(host).setTitle(R.string.form_answers).setMessage(fields.toString().trim())
                        .setPositiveButton(android.R.string.ok,null).show();
                });
            }
            String next = text(page,"nextCursor");
            if (!next.isEmpty()) list.setNeutralButton(R.string.owner_next,(d,i) -> submissions(next));
            list.show();
        },false);
    }
}
