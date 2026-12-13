package com.dentnode.chintu

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ResultStoreMigrationTest {
    @Test
    fun earlierResultsRemainPrivateAndSurviveUpgrade() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val databaseName = "chintu-results.db"
        context.deleteDatabase(databaseName)
        context.openOrCreateDatabase(databaseName, Context.MODE_PRIVATE, null).use { db ->
            db.execSQL("CREATE TABLE results (id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL, receipt TEXT NOT NULL)")
            db.execSQL("CREATE INDEX result_scope ON results(owner, workspace)")
            db.execSQL("INSERT INTO results VALUES ('old', 'a', 'shop', 'Question', 'Earlier reply', 'Receipt')")
            db.version = 1
        }
        ResultStore(context).use { store ->
            val legacy = store.list("a", "shop").single()
            assertEquals("Earlier reply", legacy.answer)
            assertEquals("Receipt", legacy.receipt)
            assertEquals("", legacy.shareText)
            assertEquals(0L, legacy.createdAt)
            store.save("b", "shop", ResultStore.Entry("new", "Draft", "Copy", "", 1234L, "CONTENT_DRAFT", "Copy"))
            assertEquals(0, store.list("a", "elsewhere").size)
            store.forget("a")
            assertEquals(0, store.list("a", "shop").size)
            val saved = store.list("b", "shop").single()
            assertEquals("Copy", saved.shareText)
            assertEquals("CONTENT_DRAFT", saved.action)
            assertEquals(1234L, saved.createdAt)
        }
    }
}
