package com.dentnode.chintu;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.*;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.NumberFormat;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** Native workspace records. All tool calls use an explicit business identity. */
final class BusinessScreens {
    interface Host {
        void show(View view);
        void exit();
        void result(WorkspaceClient.Reply result);
        void sessionExpired();
    }

    final Activity activity;
    final WorkspaceClient client;
    final String businessId;
    final Host host;
    final Locale locale;
    ZoneId zone = ZoneId.of("Asia/Kolkata");
    final Set<String> available = new HashSet<>();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Deque<Runnable> stack = new ArrayDeque<>();
    private int generation;
    private boolean closed, contextReady;
    boolean committing;
    private LinearLayout body;
    private final Map<String,Integer> labels = new HashMap<>();
    private static final int INK = 0xff29241f, MUTED = 0xff62594f, PAPER = 0xfffffcf6, BORDER = 0xffddd4c7;

    BusinessScreens(Activity activity, WorkspaceClient client, String businessId, Host host) {
        this.activity = activity; this.client = client; this.businessId = businessId; this.host = host;
        locale = activity.getResources().getConfiguration().getLocales().get(0);
    }

    boolean back() {
        if (committing) return true;
        if (stack.size() <= 1) return false;
        stack.pop();
        current();
        return true;
    }

    void close() { closed = true; generation++; stack.clear(); worker.shutdownNow(); }
    void push(Runnable screen) { if (!closed) { stack.push(screen); current(); } }
    void reset(Runnable screen) { stack.clear(); push(screen); }
    private void current() { generation++; stack.peek().run(); }

    void open(String name) {
        String section = "messages".equals(name) ? "inbox" : name;
        reset(() -> {
            if (contextReady) { section(section); return; }
            page(section);
            load(() -> client.context(businessId), result -> {
                if (!businessId.equals(result.getJSONObject("business").getString("id")))
                    throw new IllegalStateException("Workspace changed");
                zone = MobileDates.zone(result.getString("timezone"));
                JSONArray ids = result.getJSONArray("tools");
                available.clear();
                for (int i=0;i<ids.length();i++) available.add(ids.getString(i));
                contextReady = true;
                section(section);
            });
        });
    }

    private void section(String section) {
        if ("new_booking".equals(section)) { new BookingWizard(this).services(); return; }
        if ("briefing".equals(section)) { briefing(); return; }
        records(section,"",null);
    }

    static JSONObject args(Object... fields) {
        JSONObject out = new JSONObject();
        try {
            for (int i=0;i<fields.length;i+=2) if (fields[i+1]!=null) out.put((String)fields[i],fields[i+1]);
        } catch (JSONException e) { throw new IllegalArgumentException(e); }
        return out;
    }
    static String value(JSONObject row, String... keys) {
        if (row != null) for (String key:keys) if (!row.isNull(key) && !row.optString(key).isEmpty()) return row.optString(key);
        return "";
    }
    static String join(String... parts) {
        List<String> values=new ArrayList<>();
        for (String part:parts) if (part != null && !part.isEmpty()) values.add(part);
        return String.join(" · ",values);
    }
    JSONObject tool(String name, JSONObject args) throws Exception { return client.tool(businessId,name,args); }
    boolean require(String... tools) {
        if (available.containsAll(Arrays.asList(tools))) return true;
        note(label("unavailable")); return false;
    }
    String label(String key) {
        int id=labels.computeIfAbsent(key, k -> activity.getResources().getIdentifier("biz_"+k, "string", activity.getPackageName()));
        return id==0 ? key : activity.getString(id);
    }
    int dp(float value) {return Math.round(activity.getResources().getDisplayMetrics().density*value);}
    String when(String iso) {
        if (iso.isEmpty()) return "";
        try { return MobileDates.at(activity, Instant.parse(iso), zone.getId()); }
        catch (RuntimeException e) {return iso;}
    }
    String day(LocalDate date) { return DateTimeFormatter.ofPattern("EEE, d MMM yyyy",locale).format(date); }
    private String state(JSONObject item,String field) {
        String raw=value(item,field);
        if(raw.isEmpty())return "";
        String key="state_"+raw.toLowerCase(Locale.ROOT);
        String translated=label(key);
        return key.equals(translated)?raw:translated;
    }
    String cost(JSONObject service) {
        if(service.isNull("price_amount") || service.isNull("currency")) return "";
        try {
            Currency currency=Currency.getInstance(service.getString("currency"));
            NumberFormat format=NumberFormat.getCurrencyInstance(locale); format.setCurrency(currency);
            return format.format(java.math.BigDecimal.valueOf(service.getLong("price_amount"),currency.getDefaultFractionDigits()));
        } catch (Exception invalid) {return "";}
    }
    String minutes(JSONObject service) {
        if (service.isNull("duration_minutes")) return "";
        android.icu.text.MeasureFormat format=android.icu.text.MeasureFormat.getInstance(locale,android.icu.text.MeasureFormat.FormatWidth.SHORT);
        return format.format(new android.icu.util.Measure(service.optInt("duration_minutes"),android.icu.util.MeasureUnit.MINUTE));
    }

    private TextView text(String content,int sp,int color,boolean bold) {
        TextView t=new TextView(activity); t.setText(content); t.setTextSize(sp); t.setTextColor(color);
        if(bold) t.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
        return t;
    }
    private LinearLayout.LayoutParams block(int gap) {
        LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(-1,-2);
        p.setMargins(0,dp(gap),0,0); return p;
    }
    void page(String key) { titled(label(key)); }
    void titled(String title) {
        ScrollView scroller=new ScrollView(activity); scroller.setBackgroundColor(PAPER); scroller.setFillViewport(true);
        scroller.setOnApplyWindowInsetsListener((v,insets)->{
            android.graphics.Insets edges=insets.getInsets(android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.ime());
            v.setPadding(edges.left,edges.top,edges.right,edges.bottom); return insets;
        });
        body=new LinearLayout(activity); body.setOrientation(LinearLayout.VERTICAL); body.setPadding(dp(18),dp(16),dp(18),dp(28));
        scroller.addView(body);
        Button back=new Button(activity,null,android.R.attr.borderlessButtonStyle); back.setText(label("back"));
        back.setTextColor(MUTED); back.setAllCaps(false); back.setOnClickListener(v->{if(!back())host.exit();});
        body.addView(back,new LinearLayout.LayoutParams(-2,dp(48)));
        TextView heading=text(title,28,INK,true); heading.setAccessibilityHeading(true); body.addView(heading,block(6));
        host.show(scroller);
    }
    void note(String content) {if(!content.isEmpty()) body.addView(text(content,15,MUTED,false),block(10));}
    void fact(String title,String content) {
        if(content.isEmpty()) return;
        body.addView(text(label(title),13,MUTED,false),block(13)); body.addView(text(content,18,INK,true),block(3));
    }
    void button(String key,Runnable action) {
        Button b=new Button(activity); b.setText(label(key)); b.setAllCaps(false);
        b.setOnClickListener(v->action.run()); body.addView(b,block(12));
    }
    void tile(String title,String subtitle,Runnable callback) {
        LinearLayout card=new LinearLayout(activity); card.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable fill=new GradientDrawable(); fill.setCornerRadius(dp(12));fill.setColor(0xffffffff);
        fill.setStroke(dp(1),BORDER);card.setBackground(fill);card.setPadding(dp(15),dp(12),dp(15),dp(12));card.setMinimumHeight(dp(48));
        if(!title.isEmpty())card.addView(text(title,17,INK,true));
        if(!subtitle.isEmpty())card.addView(text(subtitle,14,MUTED,false));
        if(callback!=null){card.setOnClickListener(v->callback.run());card.setFocusable(true);}
        body.addView(card,block(9));
    }
    void search(String previous,Consumer<String> submit) {
        EditText input=new EditText(activity); input.setSingleLine(true);input.setText(previous);
        input.setHint(label("search"));input.setImeOptions(EditorInfo.IME_ACTION_SEARCH);body.addView(input,block(12));
        Runnable apply=()->{
            String q=input.getText().toString().trim(); if(q.length()>200){input.setError(label("search"));return;}
            android.view.inputmethod.InputMethodManager im=activity.getSystemService(android.view.inputmethod.InputMethodManager.class);
            if(im!=null) im.hideSoftInputFromWindow(input.getWindowToken(),0);
            submit.accept(q);
        };
        input.setOnEditorActionListener((v,id,event)->{if(id!=EditorInfo.IME_ACTION_SEARCH)return false;apply.run();return true;});
        button("search",apply);
    }

    interface Success<T> {void apply(T response) throws Exception;}
    <T> void load(Callable<T> work,Success<T> success) {
        int request=++generation;
        ProgressBar loading=new ProgressBar(activity);loading.setContentDescription(label("busy"));
        body.addView(loading,new LinearLayout.LayoutParams(dp(36),dp(36)));
        worker.execute(()->{
            try {
                T response=work.call();
                activity.runOnUiThread(()->{
                    if(closed || request!=generation || activity.isDestroyed())return;
                    body.removeView(loading);
                    try {success.apply(response);} catch(Exception malformed){ failure(malformed); }
                });
            }catch(Exception error){activity.runOnUiThread(()->{
                if(closed || request!=generation || activity.isDestroyed())return;
                body.removeView(loading); failure(error);
            });}
        });
    }
    private void failure(Exception error) {
        committing = false;
        if(error instanceof WorkspaceClient.Failure) {
            WorkspaceClient.Failure f=(WorkspaceClient.Failure)error;
            if(f.status==401){close();host.sessionExpired();return;}
            if(f.status==403 || f.status==404 || f.code.equals("FEATURE_REQUIRED") || f.code.equals("TOOL_NOT_FOUND")){
                note(label("unavailable")); return;
            }
        }
        note(label("failed"));button("retry",this::current);
    }
    void share(String content) {
        if(content.isEmpty()) return;
        Intent send=new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT,content);
        try { activity.startActivity(Intent.createChooser(send,label("share"))); }
        catch(ActivityNotFoundException missing){note(activity.getString(R.string.share_unavailable));}
    }

    private void records(String section,String query,String cursor) {
        page(section);
        JSONObject input=args();
        String tool, group;
        LocalDate today=LocalDate.now(zone);
        switch(section) {
            case "bookings":
                if(available.contains("prepare_booking"))button("new_booking",()->push(()->new BookingWizard(this).services()));
                tool="list_bookings";group="bookings";input=args("from_utc",today.atStartOfDay(zone).toInstant().toString(),
                    "to_utc",today.plusDays(30).atStartOfDay(zone).toInstant().toString(),"cursor",cursor);break;
            case "calls":tool="list_call_history";group="calls";input=args("from_utc",today.minusDays(29).atStartOfDay(zone).toInstant().toString(),
                    "to_utc",today.plusDays(1).atStartOfDay(zone).toInstant().toString(),"cursor",cursor);break;
            case "customers":search(query, q->push(()->records(section,q,null)));tool="search_customers";group="customers";
                input=args("query",query.isEmpty()?null:query,"cursor",cursor);break;
            case "services":tool="list_services";group="services";break;
            case "inbox":tool="list_inbox";group="conversations";input=args("cursor",cursor);break;
            case "knowledge":tool="list_knowledge_notes";group="notes";break;
            case "reminders":tool="list_scheduled_jobs";group="jobs";input=args("include_done",true);break;
            default:note(label("unavailable"));return;
        }
        if(!require(tool))return;
        JSONObject arguments=input;
        load(()->tool(tool,arguments), data->{
            JSONArray rows=data.getJSONArray(group);
            if(rows.length()==0)note(label("no_records"));
            for(int i=0;i<rows.length();i++)row(section,rows.getJSONObject(i));
            String next=value(data,"next_cursor");if(!next.isEmpty())button("next",()->push(()->records(section,query,next)));
        });
    }
    private void row(String section,JSONObject record) {
        String name,description;
        switch(section){
            case "bookings": name=value(record,"customer_name","service_name","id");
                description=join(when(value(record,"start_at_utc")),value(record,"service_name"));break;
            case "customers": name=value(record,"name","customer_number");description=join(value(record,"customer_number"),value(record,"phone","email"));break;
            case "services":name=value(record,"name");description=join(minutes(record),cost(record));break;
            case "calls":name=value(record,"displayName","remoteNumber","id");description=join(when(value(record,"createdAt")),state(record,"status"));break;
            case "inbox":name=value(record,"contact_name","contact_phone","channel");
                description=value(record.optJSONObject("last_message"),"body");break;
            case "knowledge":name=value(record,"path");description=when(value(record,"updatedAt"));break;
            default:name=value(record,"name");description=join(when(value(record,"next_run_at")),value(record.optJSONObject("schedule"),"display"));break;
        }
        tile(name,description,()->push(()->detail(section,name,record,null)));
    }
    private void detail(String section,String title,JSONObject record,String cursor) {
        titled(title);
        String id=value(record,"id"),tool,key;
        switch(section) {
            case "bookings": tool="get_booking";key="booking_id";break;
            case "customers":tool="get_customer";key="customer_id";break;
            case "calls":tool="get_call";key="call_id";break;
            case "inbox":tool="get_conversation";key="conversation_id";break;
            case "knowledge":tool="read_knowledge_note";key="path";id=value(record,key);break;
            case "reminders":tool="get_scheduled_job";key="job_id";break;
            default:
                fact("duration",minutes(record));fact("price",cost(record));note(value(record,"description"));return;
        }
        if(!require(tool))return;
        JSONObject parameters=args(key,id,"cursor",cursor);
        load(()->tool(tool,parameters), data->{
            switch(section) {
                case "bookings":bookingFields(data.getJSONObject("booking"));break;
                case "customers":
                    JSONObject c=data.getJSONObject("customer");fact("customer",join(value(c,"name"),value(c,"customer_number")));
                    fact("phone",value(c,"phone"));fact("email",value(c,"email"));fact("status",state(c,"status"));break;
                case "calls":
                    JSONObject call=data.getJSONObject("call");fact("phone",value(call,"remoteNumber"));
                    fact("direction",state(call,"direction"));fact("status",state(call,"status"));fact("time",when(value(call,"createdAt")));
                    note(value(call,"disconnectReason","failureReason"));events(data.optJSONArray("recent_events"),"type","occurred_at");break;
                case "inbox":
                    JSONObject thread=data.getJSONObject("conversation");fact("phone",value(thread,"contact_phone"));
                    JSONArray messages=data.getJSONArray("messages");
                    if(messages.length()==0)note(label("no_records"));
                    for(int i=0;i<messages.length();i++){JSONObject m=messages.getJSONObject(i);
                        tile(value(m,"body"),join(state(m,"direction"),when(value(m,"created_at"))),null);}
                    String next=value(data,"next_cursor");if(!next.isEmpty())button("next",()->push(()->detail(section,title,record,next)));break;
                case "knowledge":note(value(data.getJSONObject("note"),"markdown"));break;
                default:
                    JSONObject job=data.getJSONObject("job");note(value(job,"prompt"));fact("status",state(job,"status"));
                    fact("time",join(when(value(job,"next_run_at")),value(job.optJSONObject("schedule"),"display")));
                    events(data.optJSONArray("runs"),"output","started_at");break;
            }
        });
    }
    private void events(JSONArray rows,String field,String date)throws JSONException{
        if(rows==null)return;
        for(int i=0;i<rows.length();i++){
            JSONObject item=rows.getJSONObject(i);tile(value(item,field,"error","status"),when(value(item,date)),null);
        }
    }
    void bookingFields(JSONObject booking) {
        fact("customer",value(booking,"customer_name"));fact("service",value(booking,"service_name"));
        fact("time",join(when(value(booking,"start_at_utc")),value(booking,"timezone","business_timezone")));
        fact("status",state(booking,"status"));fact("notes",value(booking,"reason"));
    }
    private void briefing() {
        page("briefing");if(!require("get_business_summary"))return;
        load(()->tool("get_business_summary",args()),data->{
            note(day(LocalDate.parse(data.getString("local_date"))));
            JSONObject counts=data.getJSONObject("counts");
            NumberFormat numbers=NumberFormat.getIntegerInstance(locale);
            fact("customers",numbers.format(counts.getLong("active_customers")));
            fact("services",numbers.format(counts.getLong("active_services")));
            JSONArray statuses=counts.getJSONArray("bookings_by_status");
            for(int i=0;i<statuses.length();i++){JSONObject item=statuses.getJSONObject(i);
                tile(state(item,"status"),numbers.format(item.getLong("count")),null);}
            JSONArray upcoming=data.getJSONArray("upcoming_today");
            for(int i=0;i<upcoming.length();i++)row("bookings",upcoming.getJSONObject(i));
            button("refresh",this::current);
        });
    }
}
