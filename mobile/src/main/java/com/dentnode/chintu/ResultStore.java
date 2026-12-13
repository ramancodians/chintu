package com.dentnode.chintu;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import java.util.ArrayList;
import java.util.List;

/** Completed answers for the signed-in owner's Results tab. No tokens or approvals are stored. */
final class ResultStore extends SQLiteOpenHelper {
    static final class Entry {
        final String id, question, answer, receipt, action, shareText;
        final long createdAt;
        Entry(String id, String question, String answer, String receipt) {
            this(id, question, answer, receipt, 0, "", "");
        }
        Entry(String id, String question, String answer, String receipt, long createdAt, String action, String shareText) {
            this.id = id;
            this.question = question;
            this.answer = answer;
            this.receipt = receipt;
            this.createdAt = createdAt;
            this.action = action == null ? "" : action;
            this.shareText = shareText == null ? "" : shareText;
        }
    }

    ResultStore(Context context) {
        super(context, "chintu-results.db", null, 2);
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE results (id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, "
            + "question TEXT NOT NULL, answer TEXT NOT NULL, receipt TEXT NOT NULL, "
            + "created_at INTEGER NOT NULL DEFAULT 0, action TEXT NOT NULL DEFAULT '', share_text TEXT NOT NULL DEFAULT '')");
        db.execSQL("CREATE INDEX result_scope ON results(owner, workspace)");
    }

    @Override public void onUpgrade(SQLiteDatabase db, int from, int to) {
        if (from != 1 || to != 2) throw new IllegalStateException("Unknown results schema version");
        db.execSQL("ALTER TABLE results ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
        db.execSQL("ALTER TABLE results ADD COLUMN action TEXT NOT NULL DEFAULT ''");
        db.execSQL("ALTER TABLE results ADD COLUMN share_text TEXT NOT NULL DEFAULT ''");
    }

    void save(String email, String workspace, Entry entry) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues values = new ContentValues();
        values.put("id", entry.id);
        values.put("owner", email);
        values.put("workspace", workspace);
        values.put("question", entry.question);
        values.put("answer", entry.answer);
        values.put("receipt", entry.receipt == null ? "" : entry.receipt);
        values.put("created_at", entry.createdAt);
        values.put("action", entry.action);
        values.put("share_text", entry.shareText);
        db.beginTransaction();
        try {
            db.insertWithOnConflict("results", null, values, SQLiteDatabase.CONFLICT_REPLACE);
            db.execSQL("DELETE FROM results WHERE rowid IN (SELECT rowid FROM results WHERE owner=? AND workspace=? "
                + "ORDER BY rowid DESC LIMIT -1 OFFSET 100)", new Object[]{email, workspace});
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    List<Entry> list(String email, String workspace) {
        List<Entry> list = new ArrayList<>();
        try (Cursor rows = getReadableDatabase().query("results",
            new String[]{"id","question","answer","receipt","created_at","action","share_text"}, "owner=? AND workspace=?",
            new String[]{email, workspace}, null, null, "rowid DESC", "100")) {
            while (rows.moveToNext()) {
                list.add(new Entry(rows.getString(0), rows.getString(1), rows.getString(2), rows.getString(3),
                    rows.getLong(4), rows.getString(5), rows.getString(6)));
            }
        }
        return list;
    }

    void forget(String email) {
        getWritableDatabase().delete("results", "owner=?", new String[]{email});
    }
}
