package com.dentnode.chintu;

import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.NumberFormat;
import java.time.Instant;

/** Account tools use the active owner's server-scoped primary workspace endpoints. */
final class AccountCompanion {
    enum Page {
        PROFILE(R.string.account_profile, "/api/business/profile"),
        TEAM(R.string.account_team, "/api/members"),
        PLAN(R.string.account_plan, "/api/billing/features"),
        CREDITS(R.string.account_credits, "/api/ai-credits/balance"),
        WHATSAPP(R.string.account_whatsapp, "/api/messages/whatsapp/meta/status"),
        CALLING(R.string.account_call_setup, "/api/calls/setup"),
        SITE(R.string.account_website, "/api/website");

        final int title;
        final String path;
        Page(int title, String path) { this.title = title; this.path = path; }
    }

    private final MainActivity host;
    private final WorkspaceClient session;
    private final String business;
    private final Page page;
    private AlertDialog dialog;
    private LinearLayout content;
    private boolean loading;
    private String timezone;

    private AccountCompanion(MainActivity host, Page page) {
        this.host = host;
        this.page = page;
        session = host.app.session;
        business = host.app.workspaceId;
    }

    static void add(MainActivity host, LinearLayout parent) {
        WorkspaceClient session = host.app.session;
        if (session != null && host.app.workspaceId == null) {
            button(host, parent, R.string.owner_create, () -> OwnerExtras.show(host, "create"));
        }
        if (session != null && host.app.workspaceId != null) {
            LinearLayout workspace = group(host, parent, R.string.account_workspace);
            for (WorkspaceClient.Business row : session.businesses) {
                if (row.id.equals(host.app.workspaceId)) {
                    host.add(workspace, host.label(row.name, 15, MainActivity.MUTED), 4);
                    break;
                }
            }
            button(host, workspace, R.string.owner_drafts, () -> OwnerExtras.show(host, "drafts"));
            button(host, workspace, R.string.owner_forms, () -> OwnerExtras.show(host, "forms"));
            button(host, workspace, R.string.owner_finance, () -> OwnerExtras.show(host, "finance"));
            if (host.app.workspaceId.equals(session.primaryBusinessId)) {
                for (Page page : Page.values()) {
                    button(host, workspace, page.title, () -> new AccountCompanion(host, page).show());
                }
            } else {
                host.add(workspace, host.label(host.getString(R.string.account_primary_hint), 14, MainActivity.MUTED), 8);
            }
        }
        button(host, parent, R.string.account_help, () -> new AlertDialog.Builder(host)
            .setTitle(R.string.account_help).setMessage(R.string.account_help_body)
            .setPositiveButton(R.string.dismiss, null)
            .setNeutralButton(R.string.call_chintu, (d, w) -> host.callChintu()).show());
    }

    private static LinearLayout group(MainActivity host, LinearLayout parent, int title) {
        LinearLayout card = new LinearLayout(host);
        card.setOrientation(LinearLayout.VERTICAL);
        int pad = host.dp(16);
        card.setPadding(pad, pad, pad, pad);
        card.setBackground(host.panel(MainActivity.WHITE, MainActivity.BORDER));
        host.add(card, host.heading(host.getString(title), 21), 0);
        host.add(parent, card, 14);
        return card;
    }

    private static Button button(MainActivity host, LinearLayout parent, int title, Runnable action) {
        Button button = host.button(host.getString(title), false);
        button.setOnClickListener(v -> action.run());
        host.add(parent, button, 8);
        return button;
    }

    private void show() {
        ScrollView scroll = new ScrollView(host);
        content = new LinearLayout(host);
        content.setOrientation(LinearLayout.VERTICAL);
        int pad = host.dp(20);
        content.setPadding(pad, pad, pad, pad);
        scroll.addView(content);
        dialog = new AlertDialog.Builder(host).setTitle(page.title).setView(scroll)
            .setNegativeButton(R.string.dismiss, null).setNeutralButton(R.string.biz_refresh, null).show();
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> load(false));
        load(false);
    }

    private boolean current() {
        return !host.isDestroyed() && !host.isFinishing() && dialog.isShowing()
            && session == host.app.session && business.equals(host.app.workspaceId);
    }

    private void load(boolean connect) {
        if (loading || !current()) return;
        loading = true;
        content.removeAllViews();
        host.add(content, host.status(host.getString(R.string.biz_busy)), 0);
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setEnabled(false);
        host.app.worker.execute(() -> {
            JSONObject data = null;
            Uri provider = null;
            int error = R.string.biz_failed;
            String zone = null;
            try {
                if (connect || page == Page.PLAN) {
                    JSONObject profile = session.primaryRead(business, Page.PROFILE.path).getJSONObject("business");
                    if (!business.equals(profile.getString("id"))) throw new IllegalStateException();
                    zone = MobileDates.zone(profile.optString("timezone")).getId();
                }
                if (connect) {
                    String path = "/api/messages/whatsapp/meta/signup-url?timezone=" + Uri.encode(zone);
                    JSONObject signup = session.primaryRead(business, path);
                    provider = metaLink(signup, business, zone, new AuthClient(host).host);
                } else {
                    data = session.primaryRead(business, page.path);
                    if (page == Page.SITE && !data.getJSONObject("website").getBoolean("published")) {
                        boolean editable = false;
                        try {
                            java.util.List<String> tools = session.workspaceTools(business);
                            editable = tools.contains("prepare_website_update") && tools.contains("commit_operation");
                        } catch (Exception unavailable) {
                            // The published state is still available when only read access is granted.
                        }
                        data.put("can_edit_draft", editable);
                    }
                }
            } catch (WorkspaceClient.Failure failure) {
                if (failure.status == 401) error = R.string.unauthorized;
                else if (failure.status == 403 || failure.status == 404 || failure.status == 503) {
                    error = R.string.biz_unavailable;
                }
            } catch (Exception invalid) {
                // Network failures and incompatible payloads leave state unconfirmed.
            }
            final JSONObject received = data;
            final Uri url = provider;
            final int message = error;
            final String resultZone = zone;
            host.runOnUiThread(() -> {
                if (!current()) return;
                loading = false;
                timezone = resultZone;
                dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setEnabled(true);
                content.removeAllViews();
                if (url != null) {
                    try {
                        host.startActivity(new Intent(Intent.ACTION_VIEW, url));
                        line(host.getString(R.string.account_provider_return));
                    } catch (ActivityNotFoundException missing) {
                        line(host.getString(R.string.account_no_browser));
                    }
                } else if (received != null) {
                    try { display(received); }
                    catch (Exception incompatible) {
                        content.removeAllViews();
                        line(host.getString(R.string.biz_failed));
                    }
                } else {
                    line(host.getString(message));
                }
            });
        });
    }

    // The state and URL arrive together over the authenticated Chintu connection. Meta returns
    // the state to Chintu, where the server verifies its signature and ownership before linking.
    static Uri metaLink(JSONObject data, String business, String zone, String host) throws Exception {
        Uri url = Uri.parse(data.getString("url"));
        String state = data.getString("state");
        if (!"https".equals(url.getScheme()) || !"www.facebook.com".equals(url.getEncodedAuthority())
                || url.getEncodedPath() == null || !url.getEncodedPath().matches("/v[0-9]+\\.[0-9]+/dialog/oauth")
                || url.getFragment() != null || !state.equals(url.getQueryParameter("state"))
                || !state.matches("[A-Za-z0-9_-]{1,8192}\\.[A-Za-z0-9_-]{43}")) throw new IllegalArgumentException();
        String redirect = url.getQueryParameter("redirect_uri");
        if (!("https://" + host + "/api/messages/whatsapp/meta/callback").equals(redirect))
            throw new IllegalArgumentException();
        byte[] bytes = android.util.Base64.decode(state.substring(0, state.indexOf('.')),
            android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING);
        JSONObject binding = new JSONObject(new String(bytes, java.nio.charset.StandardCharsets.UTF_8));
        if (!business.equals(binding.getString("businessId")) || !zone.equals(binding.getString("timezone"))
            || binding.getLong("expiresAt") <= System.currentTimeMillis()) throw new IllegalArgumentException();
        return url;
    }

    private void display(JSONObject data) throws Exception {
        switch (page) {
            case PROFILE:
                JSONObject profile = data.getJSONObject("business");
                if (!business.equals(profile.getString("id"))) throw new IllegalArgumentException();
                field(R.string.business_name, value(profile, "name"));
                field(R.string.biz_phone, value(profile, "phone"));
                field(R.string.account_address, value(profile, "address"));
                field(R.string.account_timezone, value(profile, "timezone"));
                break;
            case TEAM:
                JSONArray members = data.getJSONArray("members");
                JSONArray invites = data.getJSONArray("invitations");
                for (int i = 0; i < members.length(); i++) {
                    JSONObject member = members.getJSONObject(i);
                    JSONObject user = member.getJSONObject("user");
                    field(R.string.account_member, value(user, "email"));
                }
                for (int i = 0; i < invites.length(); i++) {
                    field(R.string.account_invitation, value(invites.getJSONObject(i), "email"));
                }
                if (members.length() == 0 && invites.length() == 0) line(host.getString(R.string.owner_empty));
                break;
            case PLAN:
                JSONArray features = data.getJSONArray("features");
                for (int i = 0; i < features.length(); i++) {
                    JSONObject feature = features.getJSONObject(i);
                    int label = featureName(feature.getString("id"));
                    if (label == 0) continue;
                    int status = feature.getBoolean("active") ? R.string.account_active : R.string.account_inactive;
                    String text = host.getString(status);
                    if (feature.getBoolean("active") && !feature.isNull("paidThrough")) {
                        text += " · " + MobileDates.at(host, Instant.parse(feature.getString("paidThrough")), timezone);
                    }
                    field(label, text);
                }
                if (content.getChildCount() == 0) line(host.getString(R.string.owner_empty));
                break;
            case CREDITS:
                if (!business.equals(data.getString("business_id"))) throw new IllegalArgumentException();
                NumberFormat numbers = NumberFormat.getNumberInstance(host.getResources().getConfiguration().getLocales().get(0));
                field(R.string.account_available, numbers.format(data.getLong("available_credits")));
                field(R.string.account_held, numbers.format(data.getLong("held_credits")));
                field(R.string.account_spent, numbers.format(data.getLong("total_spent_credits")));
                break;
            case WHATSAPP:
                if (!data.has("account")) throw new IllegalArgumentException();
                JSONObject account = data.optJSONObject("account");
                boolean active = account != null && "CONNECTED".equals(account.getString("status"))
                    && (account.isNull("tokenExpiresAt") || Instant.parse(account.getString("tokenExpiresAt")).isAfter(Instant.now()));
                line(host.getString(active ? R.string.account_connected : R.string.account_disconnected));
                if (account != null) {
                    field(R.string.business_name, value(account, "verifiedName"));
                    field(R.string.biz_phone, value(account, "displayPhoneNumber"));
                }
                if (!active) button(host, content, R.string.account_connect, () -> load(true));
                break;
            case CALLING:
                if (!data.has("request")) throw new IllegalArgumentException();
                JSONObject request = data.optJSONObject("request");
                if (request == null) line(host.getString(R.string.owner_empty));
                else {
                    field(R.string.business_name, value(request, "legalBusinessName"));
                    field(R.string.biz_phone, value(request, "requestedNumber"));
                    String state = request.getString("status");
                    field(R.string.biz_status, host.getString("APPROVED".equals(state) ? R.string.account_approved
                        : "SUBMITTED".equals(state) ? R.string.payment_pending
                        : "REJECTED".equals(state) ? R.string.confirm_declined : R.string.unavailable));
                }
                break;
            case SITE:
                JSONObject website = data.getJSONObject("website");
                boolean published = website.getBoolean("published");
                line(host.getString(published ? R.string.account_published : R.string.account_unpublished));
                line(value(website, "headline"));
                line(value(website, "tagline"));
                if (!published && data.optBoolean("can_edit_draft")) {
                    button(host, content, R.string.account_edit_draft, () ->
                        new WebsiteDraft(host, session, business, website, () -> load(false)).open());
                }
                if (published && !data.isNull("url")) {
                    String url = data.getString("url");
                    Uri uri = Uri.parse(url);
                    if ("https".equals(uri.getScheme()) && (data.getString("slug") + "." + data.getString("appDomain")).equals(uri.getEncodedAuthority())) {
                        line(url);
                        button(host, content, R.string.share, () -> host.share(url));
                    }
                }
                break;
        }
    }

    private static int featureName(String id) {
        switch (id) {
            case "calling": return R.string.biz_calls;
            case "whatsapp": return R.string.account_whatsapp;
            case "website": return R.string.account_website;
            case "instagram": return R.string.account_instagram;
            case "google_business": return R.string.account_google;
            case "social_content": return R.string.owner_drafts;
            case "accountant": return R.string.owner_finance;
            default: return 0;
        }
    }

    private static String value(JSONObject row, String key) {
        return row.isNull(key) ? "" : row.optString(key).trim();
    }

    private void field(int title, String value) {
        if (value.isEmpty()) return;
        host.add(content, host.heading(host.getString(title), 15), 12);
        line(value);
    }

    private void line(String text) {
        if (text.isEmpty()) return;
        TextView view = host.label(text, 16, MainActivity.TEXT);
        view.setTextIsSelectable(true);
        host.add(content, view, 5);
    }
}
