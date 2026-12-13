package com.dentnode.chintu;

import android.app.DatePickerDialog;
import org.json.JSONArray;
import org.json.JSONObject;
import java.time.LocalDate;
import java.util.UUID;
import static com.dentnode.chintu.BusinessScreens.args;
import static com.dentnode.chintu.BusinessScreens.value;
import static com.dentnode.chintu.BusinessScreens.join;

/** Service, customer and slot are selected from the same workspace. Prepare and commit remain separate taps. */
final class BookingWizard {
    private final BusinessScreens screen;
    BookingWizard(BusinessScreens screen){this.screen=screen;}

    void services(){
        screen.page("choose_service");
        if(!screen.require("list_services","search_customers","find_booking_slots","prepare_booking","commit_operation"))return;
        screen.load(()->screen.tool("list_services",args()),response->{
            JSONArray services=response.getJSONArray("services");
            if(services.length()==0)screen.note(screen.label("no_records"));
            for(int i=0;i<services.length();i++){
                JSONObject service=services.getJSONObject(i);
                screen.tile(value(service,"name"),join(screen.minutes(service),screen.cost(service)),
                    ()->screen.push(()->customers(service,"",null)));
            }
        });
    }
    private void customers(JSONObject service,String query,String cursor){
        screen.page("choose_customer");screen.note(value(service,"name"));
        screen.search(query,q->screen.push(()->customers(service,q,null)));
        screen.load(()->screen.tool("search_customers",args("query",query.isEmpty()?null:query,"cursor",cursor)),res->{
            JSONArray customers=res.getJSONArray("customers");
            int count=0;
            for(int i=0;i<customers.length();i++){
                JSONObject customer=customers.getJSONObject(i);
                if("ARCHIVED".equals(value(customer,"status")))continue;
                count++;
                screen.tile(value(customer,"name"),join(value(customer,"customer_number"),value(customer,"phone")),
                    ()->screen.push(()->date(service,customer,LocalDate.now(screen.zone))));
            }
            if(count==0)screen.note(screen.label("no_records"));
            String next=value(res,"next_cursor");if(!next.isEmpty())screen.button("next",()->screen.push(()->customers(service,query,next)));
        });
    }
    private void date(JSONObject service,JSONObject customer,LocalDate day){
        screen.page("choose_date");screen.note(join(value(service,"name"),value(customer,"name")));
        screen.tile(screen.day(day),screen.zone.getId(),()->pick(service,customer,day));
        screen.button("choose_another_day",()->pick(service,customer,day));
        screen.button("choose_time",()->screen.push(()->slots(service,customer,day)));
    }
    private void pick(JSONObject service,JSONObject customer,LocalDate day){
        DatePickerDialog dialog=new DatePickerDialog(screen.activity,(view,year,month,n)->{
            LocalDate chosen=LocalDate.of(year,month+1,n);
            if(!chosen.isBefore(LocalDate.now(screen.zone)))screen.push(()->slots(service,customer,chosen));
        },day.getYear(),day.getMonthValue()-1,day.getDayOfMonth());
        // DatePicker uses the device zone for its bounds, even when the workspace is abroad.
        dialog.getDatePicker().setMinDate(LocalDate.now(screen.zone).atStartOfDay(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli());
        dialog.show();
    }
    private void slots(JSONObject service,JSONObject customer,LocalDate day){
        screen.page("choose_time");screen.note(join(screen.day(day),screen.zone.getId()));
        screen.button("choose_another_day",()->pick(service,customer,day));
        JSONObject input=args("service_id",value(service,"id"),"from_local_date",day.toString(),"to_local_date",day.toString(),"limit",50);
        screen.load(()->screen.tool("find_booking_slots",input),result->{
            JSONArray slots=result.getJSONArray("slots");
            if(slots.length()==0)screen.note(screen.label("no_slots"));
            for(int i=0;i<slots.length();i++){
                String start=slots.getJSONObject(i).getString("start_at_utc");
                screen.tile(screen.when(start),value(service,"name"),()->{
                    // A retry for this selection must reuse the preparation key.
                    String key=UUID.randomUUID().toString();
                    screen.push(()->prepare(service,customer,start,key));
                });
            }
        });
    }
    private void prepare(JSONObject service,JSONObject customer,String start,String requestId){
        screen.page("review_booking");
        screen.load(()->screen.client.prepareBooking(screen.businessId,value(customer,"id"),value(service,"id"),start,requestId),pending->{
            if("executed".equals(pending.kind)){completed(pending);return;}
            JSONObject preview=pending.getFields();
            if(preview==null)throw new IllegalStateException("Missing booking preview");
            screen.bookingFields(preview);
            // Keep the exact server preview available alongside the readable booking details.
            screen.tile(screen.label("details"),"",()->screen.push(()->{screen.page("details");screen.note(pending.text);}));
            screen.button("confirm",()->screen.push(()->confirm(pending)));
            screen.button("cancel",()->screen.open("bookings"));
        });
    }
    private void confirm(WorkspaceClient.Reply pending){
        screen.committing=true;
        screen.page("confirm");
        screen.load(()->screen.client.confirm(screen.businessId,pending),this::completed);
    }
    private void completed(WorkspaceClient.Reply result){
        screen.committing=false;
        screen.reset(()->{
            screen.page("booking_receipt");
            JSONObject fields=result.getFields();
            if(fields!=null && fields.optJSONObject("booking")!=null)screen.bookingFields(fields.optJSONObject("booking"));
            screen.fact("receipt",result.receipt);
            String share=result.shareText();
            if(!share.isEmpty())screen.button("share",()->screen.share(share));
            screen.button("bookings",()->screen.open("bookings"));
        });
        screen.host.result(result);
    }
}
