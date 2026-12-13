package com.dentnode.chintu;

import android.content.Context;
import android.text.format.DateFormat;

import java.text.SimpleDateFormat;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

final class MobileDates {
    private MobileDates() {}

    static ZoneId zone(String name) {
        try {
            if (name != null && !name.isEmpty()) return ZoneId.of(name);
        } catch (DateTimeException ignored) {
            // An older workspace may contain a timezone alias the device does not know.
        }
        return ZoneId.of("Asia/Kolkata");
    }

    static String at(Context context, Instant when, String zoneName) {
        return format(context, when, zone(zoneName), "yMMMdahm");
    }

    static String day(Context context, Instant when, String zoneName) {
        ZoneId zone = zone(zoneName);
        LocalDate today = LocalDate.now(zone);
        LocalDate day = when.atZone(zone).toLocalDate();
        if (day.equals(today)) return context.getString(R.string.today);
        if (day.equals(today.minusDays(1))) return context.getString(R.string.yesterday);
        return format(context, when, zone, "yMMMd");
    }

    private static String format(Context context, Instant when, ZoneId zone, String skeleton) {
        Locale locale = context.getResources().getConfiguration().getLocales().get(0);
        SimpleDateFormat formatter = new SimpleDateFormat(DateFormat.getBestDateTimePattern(locale, skeleton), locale);
        formatter.setTimeZone(TimeZone.getTimeZone(zone));
        return formatter.format(Date.from(when));
    }
}
