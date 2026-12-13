package com.dentnode.chintu

import android.view.View
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.util.function.IntConsumer

internal object MobileSurfaces {
    private val palette = lightColorScheme(
        primary = Color(0xff963a28), onPrimary = Color.White,
        primaryContainer = Color(0xfff4ddcc), onPrimaryContainer = Color(0xff642819),
        secondaryContainer = Color(0xffeed6c5), onSecondaryContainer = Color(0xff54291d),
        background = Color(0xfffaf4e8), surface = Color(0xfffffcf6),
        surfaceContainer = Color(0xfffaf4e8), onSurface = Color(0xff211a16),
        onSurfaceVariant = Color(0xff62564c), outline = Color(0xffa8998a)
    )

    @JvmStatic fun navigation(host: MainActivity, current: Int, select: IntConsumer): View =
        ComposeView(host).apply {
            setContent {
                MaterialTheme(colorScheme = palette) {
                    NavigationBar(windowInsets = WindowInsets(0), containerColor = palette.surface) {
                        listOf(
                            R.string.chat to R.drawable.ic_chat,
                            R.string.activity_tab to R.drawable.ic_activity,
                            R.string.results to R.drawable.ic_result
                        ).forEachIndexed { i, (label, image) ->
                            NavigationBarItem(selected = i == current, onClick = { select.accept(i) },
                                icon = { Icon(painterResource(image), contentDescription = null) },
                                label = { Text(stringResource(label)) })
                        }
                    }
                }
            }
        }

    private val operations = setOf("CALL_START", "MESSAGE_SEND", "BOOKING_CREATE", "CUSTOMER_CREATE",
        "SCHEDULED_JOB_CREATE", "BUSINESS_RECEPTION_FOLLOW_UP_CREATE")
    private val drafts = setOf("CONTENT_DRAFT", "IMAGE_DRAFT", "AUDIO_DRAFT")
    private fun isReceipt(row: ResultStore.Entry) =
        row.action !in drafts && (row.receipt.isNotBlank() || row.action in operations)

    class ResultState {
        var search by mutableStateOf("")
        var filter by mutableIntStateOf(0)
        var detail by mutableStateOf<String?>(null)
        var firstIndex = 0
        var offset = 0
    }

    @JvmStatic fun results(host: MainActivity, entries: List<ResultStore.Entry>, state: ResultState,
                           loading: Boolean, failed: Boolean, zone: String?): View = ComposeView(host).apply {
        setContent {
            MaterialTheme(colorScheme = palette) {
                Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
                    Spacer(Modifier.height(16.dp))
                    Text(stringResource(R.string.results), style = MaterialTheme.typography.headlineMedium,
                        fontFamily = FontFamily.Serif, color = palette.onSurface)
                    OutlinedTextField(state.search, { state.search = it }, singleLine = true,
                        label = { Text(stringResource(R.string.search_results)) },
                        leadingIcon = { Icon(painterResource(R.drawable.ic_search), null) },
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf(R.string.all_results, R.string.answers, R.string.receipts).forEachIndexed { index, title ->
                            FilterChip(state.filter == index, { state.filter = index }, { Text(stringResource(title)) })
                        }
                    }
                    val visible = entries.filter { row ->
                        val receipt = isReceipt(row)
                        (state.filter == 0 || (state.filter == 2) == receipt) &&
                            (row.question.contains(state.search, true) || row.answer.contains(state.search, true))
                    }
                    if (loading) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    if (failed) Text(stringResource(R.string.storage_error), color = palette.error)
                    if (!loading && visible.isEmpty()) {
                        Text(stringResource(if (entries.isEmpty()) R.string.empty_results else R.string.no_matches),
                            modifier = Modifier.padding(vertical = 18.dp), color = palette.onSurfaceVariant)
                    }
                    val listState = rememberLazyListState(state.firstIndex, state.offset)
                    LaunchedEffect(listState) {
                        snapshotFlow { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }
                            .collect { (index, offset) -> state.firstIndex = index; state.offset = offset }
                    }
                    LazyColumn(state = listState, contentPadding = PaddingValues(bottom = 16.dp)) {
                        visible.groupBy {
                            if (it.createdAt > 0L) MobileDates.day(host, Instant.ofEpochMilli(it.createdAt), zone)
                            else host.getString(R.string.earlier_results)
                        }.forEach { (day, group) ->
                            item(key = "date-$day") {
                                Text(day, Modifier.padding(top = 12.dp, bottom = 4.dp),
                                    style = MaterialTheme.typography.titleSmall, color = palette.primary)
                            }
                            items(group, key = { it.id }) { row ->
                                ListItem(modifier = Modifier.clickable { state.detail = row.id },
                                    headlineContent = { Text(row.question, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                                    supportingContent = { Text(row.answer, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                                    leadingContent = { Icon(painterResource(if (!isReceipt(row)) R.drawable.ic_result
                                        else R.drawable.ic_check), contentDescription = null, tint = palette.primary) },
                                    trailingContent = {
                                        if (row.shareText.isNotBlank()) IconButton(onClick = { host.shareResult(row.shareText) }) {
                                            Icon(painterResource(R.drawable.ic_share), stringResource(R.string.share))
                                        }
                                    })
                                HorizontalDivider(color = Color(0xffe5dccf))
                            }
                        }
                    }
                    entries.find { it.id == state.detail }?.let { row ->
                        AlertDialog(onDismissRequest = { state.detail = null },
                            title = { Text(row.question, fontFamily = FontFamily.Serif) },
                            text = { LazyColumn {
                                item { SelectionContainer { Text(row.answer) } }
                                if (row.createdAt > 0L) item { Text(
                                    MobileDates.at(host, Instant.ofEpochMilli(row.createdAt), zone),
                                    modifier = Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelMedium) }
                                if (row.receipt.isNotBlank()) item { SelectionContainer { Text(
                                    stringResource(R.string.receipt) + " · " + row.receipt,
                                    modifier = Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelMedium) } }
                            } },
                            confirmButton = { if (row.shareText.isNotBlank()) TextButton(onClick = { host.shareResult(row.shareText) }) { Text(stringResource(R.string.share)) } },
                            dismissButton = { TextButton(onClick = { state.detail = null }) { Text(stringResource(R.string.back)) } })
                    }
                }
            }
        }
    }
}
