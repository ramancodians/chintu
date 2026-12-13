package com.dentnode.chintu;

import android.app.AlertDialog;
import android.content.Context;
import android.net.Uri;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlertDialog;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneId;
import java.util.Base64;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk=35)
public class AccountCompanionTest {
    private View find(View node, String text) {
        if (node instanceof TextView && text.contentEquals(((TextView)node).getText())) return node;
        if (node instanceof ViewGroup) for (int i=0; i<((ViewGroup)node).getChildCount(); i++) {
            View found=find(((ViewGroup)node).getChildAt(i),text);
            if (found!=null) return found;
        }
        return null;
    }
    private void check(View root, MainActivity host, int key) {
        TextView row=(TextView)find(root,host.getString(key));
        assertNotNull(host.getString(key),row);
        assertNotNull(row.getLayout());
        for(int line=0;line<row.getLayout().getLineCount();line++)assertEquals(0,row.getLayout().getEllipsisCount(line));
    }
    @Test public void accountHelpAndWorkspaceSettingsAreLocalizedAndScoped() throws Exception {
        Context app=RuntimeEnvironment.getApplication();
        for(String tag:LocaleRegistry.TAGS) {
            app.getSharedPreferences("language_settings",0).edit().putString("tag",tag).commit();
            try(ActivityController<MainActivity> lifecycle=Robolectric.buildActivity(MainActivity.class).setup().visible()) {
                MainActivity host=lifecycle.get();
                WorkspaceClient user=new WorkspaceClient(new AuthClient(host),"synthetic",new JSONObject("{email:'owner@example.test',business:{id:'first',name:'First'},businesses:[{id:'second',name:'Second'}]}"));
                host.app.useSession(user);
                host.openAccount();
                View root=host.findViewById(android.R.id.content);
                root.measure(View.MeasureSpec.makeMeasureSpec(360,View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(800,View.MeasureSpec.EXACTLY));
                root.layout(0,0,360,800);
                for(AccountCompanion.Page page:AccountCompanion.Page.values()) check(root,host,page.title);
                check(root,host,R.string.account_help);
                find(root,host.getString(R.string.account_help)).performClick();
                AlertDialog help=ShadowAlertDialog.getLatestAlertDialog();
                assertNotNull(find(help.getWindow().getDecorView(),host.getString(R.string.account_help_body)));
                help.dismiss();
                host.app.workspaceId="second"; host.render();
                assertNull(find(root,host.getString(R.string.account_team)));
                assertNotNull(find(root,host.getString(R.string.account_primary_hint)));
                host.app.useSession(null);
            }
        }
    }
    @Test public void datesUseWorkspaceZoneAndTwelveHourClock() {
        Context context=RuntimeEnvironment.getApplication();
        context.getSharedPreferences("language_settings",0).edit().putString("tag","en-IN").commit();
        Context localized=AppLanguage.wrap(context);
        Instant midnight=Instant.parse("2026-01-01T19:15:00Z");
        assertEquals("Asia/Kolkata",MobileDates.zone("invalid_zone").getId());
        String india=MobileDates.at(localized,midnight,null).toLowerCase(java.util.Locale.ROOT);
        String ny=MobileDates.at(localized,midnight,"America/New_York").toLowerCase(java.util.Locale.ROOT);
        assertTrue(india,india.contains("12:45")&&india.contains("am"));
        assertTrue(ny,ny.contains("2:15")&&ny.contains("pm"));
        assertEquals(localized.getString(R.string.today),MobileDates.day(localized,Instant.now(),"Asia/Kolkata"));
    }
    private JSONObject signup(String business,long expiry,String redirect) throws Exception {
        JSONObject binding=new JSONObject().put("businessId",business).put("timezone","Asia/Kolkata").put("expiresAt",expiry);
        String state=Base64.getUrlEncoder().withoutPadding().encodeToString(binding.toString().getBytes(StandardCharsets.UTF_8))+"."+"X".repeat(43);
        String url=Uri.parse("https://www.facebook.com/v22.0/dialog/oauth").buildUpon().appendQueryParameter("state",state).appendQueryParameter("redirect_uri",redirect).toString();
        return new JSONObject().put("state",state).put("url",url);
    }
    @Test public void providerSignupRequiresTheSelectedBusinessTimeAndReturnHost() throws Exception {
        String host="chintu.co", redirect="https://chintu.co/api/messages/whatsapp/meta/callback";
        long future=System.currentTimeMillis()+600000;
        assertEquals("www.facebook.com",AccountCompanion.metaLink(signup("shop",future,redirect),"shop","Asia/Kolkata",host).getHost());
        assertThrows(IllegalArgumentException.class,()->AccountCompanion.metaLink(signup("other",future,redirect),"shop","Asia/Kolkata",host));
        assertThrows(IllegalArgumentException.class,()->AccountCompanion.metaLink(signup("shop",1000,redirect),"shop","Asia/Kolkata",host));
        assertThrows(IllegalArgumentException.class,()->AccountCompanion.metaLink(signup("shop",future,"https://example.com/return"),"shop","Asia/Kolkata",host));
    }

    @Test public void websiteDraftRejectsPublicationAndUnreviewedText() throws Exception {
        JSONObject base = new JSONObject().put("published", false).put("headline", "Old heading");
        JSONObject changes = new JSONObject().put("published", false).put("headline", "New heading");
        JSONObject visibility = new JSONObject().put("before", false).put("after", false);
        JSONObject heading = new JSONObject().put("before", "Old heading").put("after", "New heading");
        JSONObject fields = new JSONObject().put("published", visibility).put("headline", heading);
        JSONObject preview = new JSONObject().put("action", "update_website").put("publishes", false)
            .put("unpublishes", false).put("changes", fields);
        JSONObject operation = new JSONObject().put("action", "WEBSITE_UPDATE").put("status", "pending")
            .put("requires_confirmation", true).put("operation_id", java.util.UUID.randomUUID().toString())
            .put("operation_token", "x".repeat(43)).put("preview", preview);
        assertTrue(WebsiteDraft.matchesDraft(operation, base, changes));
        visibility.put("before", true);
        assertFalse(WebsiteDraft.matchesDraft(operation, base, changes));
        visibility.put("before", false);
        heading.put("after", "Unexpected heading");
        assertFalse(WebsiteDraft.matchesDraft(operation, base, changes));
        heading.put("after", "New heading");
        preview.put("publishes", true);
        assertFalse(WebsiteDraft.matchesDraft(operation, base, changes));
    }
}
