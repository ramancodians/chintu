package com.dentnode.chintu

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import android.content.Intent
import android.os.SystemClock
import java.time.Instant
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rIN-w360dp-h800dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ResultsJourneyTest {
    @get:Rule val ui = createAndroidComposeRule<MainActivity>()

    @Test fun searchFilterViewAndShareSavedOutputWithoutPrivateReceipt() {
        val host = ui.activity
        val now = Instant.now().toEpochMilli()
        ui.runOnIdle {
            host.app.useSession(WorkspaceClient(AuthClient(host), "test-only",
                JSONObject("""{"email":"synthetic@example.invalid","business":{"id":"sample","name":"Sample shop"}}""")))
            val chat = host.app.conversation()
            chat.zoneRequested = true
            chat.archive = listOf(
                ResultStore.Entry("1","Book the haircut","Appointment booked","owner-ref",now,"BOOKING_CREATE","Haircut confirmed at 5 PM"),
                ResultStore.Entry("2","Opening time","We open at nine","",0L,"",""),
                ResultStore.Entry("3","Summer promotion","Summer hours","",now,"CONTENT_DRAFT","Summer hours"))
            chat.activityLoaded = true
            chat.lastActivityRead = SystemClock.elapsedRealtime()
            host.render()
        }
        ui.onNodeWithText(host.getString(R.string.results)).performClick()
        ui.onNodeWithText("Book the haircut").assertExists()
        ui.onNodeWithText(host.getString(R.string.earlier_results)).assertExists()
        ui.onNodeWithText(host.getString(R.string.answers)).performClick()
        ui.onNodeWithText("Book the haircut").assertDoesNotExist()
        ui.onNodeWithText("Summer promotion").assertExists()
        ui.onNodeWithText("Opening time").performClick()
        ui.onNode(hasText(host.getString(R.string.share)) and hasAnyAncestor(isDialog())).assertDoesNotExist()
        ui.onNode(hasText(host.getString(R.string.back)) and hasAnyAncestor(isDialog())).performClick()
        ui.onNodeWithText(host.getString(R.string.receipts)).performClick()
        ui.onNodeWithText("Opening time").assertDoesNotExist()
        ui.onNodeWithText("Summer promotion").assertDoesNotExist()
        ui.onNodeWithText(host.getString(R.string.search_results)).performTextInput("haircut")
        ui.onNodeWithText("Book the haircut").performClick()
        ui.onNode(hasText("Appointment booked") and hasAnyAncestor(isDialog())).assertExists()
        ui.onNodeWithText(host.getString(R.string.share)).performClick()
        ui.runOnIdle {
            val chooser = shadowOf(host).nextStartedActivity
            assertEquals(Intent.ACTION_CHOOSER, chooser.action)
            val actual = chooser.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)!!
            assertEquals("Haircut confirmed at 5 PM", actual.getStringExtra(Intent.EXTRA_TEXT))
        }
    }
}
