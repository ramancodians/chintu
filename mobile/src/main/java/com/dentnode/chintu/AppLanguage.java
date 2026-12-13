package com.dentnode.chintu;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.res.Configuration;
import android.os.LocaleList;

import java.util.Locale;

final class AppLanguage {
    private static final String SETTINGS = "language_settings";

    private AppLanguage() {}

    static Context wrap(Context base) {
        String saved = base.getSharedPreferences(SETTINGS, Context.MODE_PRIVATE).getString("tag", null);
        Locale locale = null;
        if (saved != null) {
            for (String tag : LocaleRegistry.TAGS) {
                if (tag.equals(saved)) locale = Locale.forLanguageTag(tag);
            }
        }
        if (locale == null) {
            LocaleList device = base.getResources().getConfiguration().getLocales();
            findLanguage:
            for (int index = 0; index < device.size(); index++) {
                for (String tag : LocaleRegistry.TAGS) {
                    Locale candidate = Locale.forLanguageTag(tag);
                    if (candidate.getLanguage().equals(device.get(index).getLanguage())) {
                        locale = candidate;
                        break findLanguage;
                    }
                }
            }
        }
        if (locale == null) locale = Locale.forLanguageTag("en-IN");
        Configuration config = new Configuration(base.getResources().getConfiguration());
        config.setLocale(locale);
        config.setLayoutDirection(locale);
        return base.createConfigurationContext(config);
    }

    static String code(Context context) {
        return context.getResources().getConfiguration().getLocales().get(0).getLanguage();
    }

    static void choose(Activity activity) {
        String tag = activity.getResources().getConfiguration().getLocales().get(0).toLanguageTag();
        int selected = java.util.Arrays.asList(LocaleRegistry.TAGS).indexOf(tag);
        new AlertDialog.Builder(activity)
            .setTitle(R.string.language)
            .setSingleChoiceItems(LocaleRegistry.LABELS, selected, (dialog, position) -> {
                dialog.dismiss();
                activity.getSharedPreferences(SETTINGS, Context.MODE_PRIVATE).edit()
                    .putString("tag", LocaleRegistry.TAGS[position]).apply();
                if (position != selected) activity.recreate();
            })
            .setNegativeButton(R.string.cancel, null)
            .show();
    }
}
