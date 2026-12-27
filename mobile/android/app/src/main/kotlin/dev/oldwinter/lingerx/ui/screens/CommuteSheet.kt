package dev.oldwinter.lingerx.ui.screens

import android.icu.text.MeasureFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.util.Base64
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.CommuteOutline
import dev.oldwinter.lingerx.core.CommuteSettings
import dev.oldwinter.lingerx.core.CompanionSurfacesController
import dev.oldwinter.lingerx.core.PinnedWidgetDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.SpeechAudioFocusGuard
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.Normalizer
import java.util.Locale
import kotlin.math.roundToInt

// Read quantities only. Choosing the action explicitly selects this template.
private val measurements by lazy {
    buildMap {
        for (locale in listOf(Locale.ENGLISH, Locale.SIMPLIFIED_CHINESE)) {
            for (width in listOf(MeasureFormat.FormatWidth.WIDE, MeasureFormat.FormatWidth.SHORT)) {
                val formatter = MeasureFormat.getInstance(locale, width)
                for (unit in listOf(MeasureUnit.DAY, MeasureUnit.MINUTE, MeasureUnit.SECOND)) {
                    for (n in 1..2) {
                        val label = formatter.formatMeasures(Measure(n, unit)).removePrefix(n.toString()).trim()
                        if (label.isNotBlank()) put(label, unit)
                    }
                }
            }
        }
    }
}

internal fun readCommuteSettings(text: String, room: String): CommuteSettings? {
    var days: Int? = null
    var seconds: Int? = null
    val input = Normalizer.normalize(text, Normalizer.Form.NFKC).lowercase(Locale.ROOT)
    val pattern = Regex("""(?<![\d.\-])(\d+)\s*[-‐‑]?\s*([a-z]+|\p{IsHan}+)""")
    for (match in pattern.findAll(input)) {
        val (_, raw, label) = match.groupValues
        val unit = measurements[label] ?: if (label.first().code > 127) {
            measurements.entries.find { label.startsWith(it.key) }?.value
        } else null
        if (unit == null) continue
        val n = raw.toIntOrNull()?.takeIf { it in 1..300 } ?: return null
        if (unit == MeasureUnit.DAY) {
            if (days != null || n > 31) return null
            days = n
        } else {
            if (seconds != null) return null
            seconds = if (unit == MeasureUnit.MINUTE) n * 60 else n
        }
    }
    return CommuteSettings(days ?: return null, seconds?.takeIf { it in 15..300 } ?: return null, listOf(room))
}

@Composable
internal fun CommuteSheet(
    controller: CompanionSurfacesController,
    card: PinnedWidgetDto,
    rooms: List<RoomListItemDto>,
    latest: PinnedWidgetDto?,
    saving: Boolean,
    error: String?,
    dismiss: () -> Unit,
    reload: () -> Unit,
    remove: () -> Unit,
) {
    val saved = card.summary.briefing ?: return
    var draft by remember(card) { mutableStateOf(saved) }
    var title by remember(card) { mutableStateOf(card.title) }
    val colors = TownTheme.colors
    val dirty = draft != saved || title != card.title
    TownModalSheet(onDismissRequest = dismiss, title = stringResource(R.string.commute_title)) {
        Column(
            Modifier.fillMaxWidth().weight(1f, fill = false).imePadding().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (latest?.updatedAt != card.updatedAt || error != null) {
                Text(stringResource(if (latest == null || error != null) R.string.commute_offline else R.string.commute_conflict), color = colors.ink)
                TownCompactButton(stringResource(R.string.common_retry), reload)
                return@Column
            }
            TownTextField(
                value = title, onValueChange = { title = it.take(120) },
                label = stringResource(R.string.companion_pinned_field_title),
                placeholder = stringResource(R.string.commute_title), enabled = !saving,
            )
            val range = stringResource(R.string.commute_days, draft.days)
            val length = stringResource(R.string.commute_seconds, draft.seconds)
            Text(range, color = colors.ink)
            Slider(
                value = draft.days.toFloat(), onValueChange = { draft = draft.copy(days = it.roundToInt()) },
                valueRange = 1f..31f, steps = 29, enabled = !saving,
                modifier = Modifier.semantics { contentDescription = range },
            )
            Text(length, color = colors.ink)
            Slider(
                value = draft.seconds.toFloat(), onValueChange = { draft = draft.copy(seconds = it.roundToInt()) },
                valueRange = 15f..300f, steps = 284, enabled = !saving,
                modifier = Modifier.semantics { contentDescription = length },
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (seconds in listOf(45, 180)) {
                    TownCompactButton(
                        label = stringResource(if (seconds == 45) R.string.commute_short else R.string.commute_long),
                        primary = draft.seconds == seconds, enabled = !saving,
                        onClick = { draft = draft.copy(seconds = seconds) },
                    )
                }
            }
            Text(stringResource(R.string.commute_sources), color = colors.inkMuted)
            val sources = rooms.associate { it.id to (it.directPeer?.displayName ?: it.name) }
            for (id in (saved.roomIds + sources.keys).distinct()) {
                val checked = id in draft.roomIds
                val name = sources[id] ?: id
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(name, modifier = Modifier.weight(1f), color = colors.ink)
                    Switch(
                        checked = checked, enabled = !saving && (checked || draft.roomIds.size < 8),
                        onCheckedChange = { draft = draft.copy(roomIds = if (it) draft.roomIds + id else draft.roomIds - id) },
                        modifier = Modifier.semantics { contentDescription = name },
                    )
                }
            }
            if (dirty) {
                TownCompactButton(
                    label = stringResource(R.string.companion_pinned_save_btn),
                    enabled = title.isNotBlank() && draft.roomIds.isNotEmpty() && !saving,
                    primary = true, loading = saving,
                    onClick = { controller.saveCommute(title, draft, card) { if (it) dismiss() } },
                )
            }
            if (draft.roomIds.isNotEmpty() && !saving) {
                key(card.updatedAt, draft, dirty) { CommutePreview(controller, card, draft.takeIf { dirty }) }
            }
            TownCompactButton(stringResource(R.string.companion_pinned_delete_btn), remove, destructive = true, enabled = !saving)
        }
    }
}

@Composable
private fun CommutePreview(controller: CompanionSurfacesController, card: PinnedWidgetDto, draft: CommuteSettings?) {
    var result by remember { mutableStateOf<CommuteOutline?>(null) }
    var retry by remember { mutableStateOf(0) }
    var failed by remember { mutableStateOf(false) }
    LaunchedEffect(retry) {
        failed = false
        delay(300)
        result = controller.renderCommute(card, preview = draft)
        failed = result == null
    }
    if (failed) {
        Text(stringResource(R.string.commute_offline), color = TownTheme.colors.ink)
        TownCompactButton(stringResource(R.string.common_retry), { retry++ })
    }
    val data = result ?: return
    if (data.outline.isEmpty()) {
        Text(stringResource(R.string.commute_empty), color = TownTheme.colors.inkMuted)
        return
    }
    data.outline.forEach { Text(it, color = TownTheme.colors.ink, style = TownTheme.typography.meta) }
    if (draft == null) CommutePlayback(controller, card, data)
}

// No files or playback URLs survive the sheet.
private class SpeechSource(private val bytes: ByteArray) : MediaDataSource() {
    override fun getSize() = bytes.size.toLong()
    override fun close() = bytes.fill(0)
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (position < 0 || position >= bytes.size) return -1
        val count = minOf(size, bytes.size - position.toInt())
        bytes.copyInto(buffer, offset, position.toInt(), position.toInt() + count)
        return count
    }
}

@Composable
private fun CommutePlayback(controller: CompanionSurfacesController, card: PinnedWidgetDto, data: CommuteOutline) {
    val context = LocalContext.current
    val focusGuard = remember(context) { SpeechAudioFocusGuard(context) }
    val scope = rememberCoroutineScope()
    var player by remember { mutableStateOf<MediaPlayer?>(null) }
    var busy by remember { mutableStateOf(false) }
    var playing by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    fun pauseForFocusOrNoisy() {
        runCatching { player?.pause() }
        playing = false
    }
    DisposableEffect(focusGuard) {
        onDispose {
            focusGuard.abandon()
            player?.release()
            player = null
        }
    }
    fun request(index: Int, resume: Boolean = false) {
        if (busy) return
        busy = true
        failed = false
        scope.launch {
            val response = controller.renderCommute(card, outlineId = data.outlineId, index = index.takeUnless { resume })
            try {
                checkNotNull(response)
                if (resume) {
                    if (focusGuard.request { pauseForFocusOrNoisy() }) {
                        checkNotNull(player).start()
                        playing = true
                    }
                    busy = false
                } else {
                    val source = SpeechSource(Base64.decode(checkNotNull(response.audio), Base64.DEFAULT))
                    val mp = MediaPlayer()
                    player = mp
                    mp.setAudioAttributes(focusGuard.audioAttributes)
                    mp.setDataSource(source)
                    mp.setOnPreparedListener {
                        if (player === it) {
                            if (focusGuard.request { pauseForFocusOrNoisy() }) {
                                it.start()
                                playing = true
                            }
                            busy = false
                        }
                    }
                    mp.setOnErrorListener { _, _, _ ->
                        focusGuard.abandon()
                        mp.release(); player = null; busy = false; playing = false; failed = true
                        true
                    }
                    mp.setOnCompletionListener {
                        mp.release(); player = null; playing = false
                        if (index + 1 < data.outline.size) {
                            request(index + 1)
                        } else {
                            focusGuard.abandon()
                        }
                    }
                    mp.prepareAsync()
                }
            } catch (_: Exception) {
                focusGuard.abandon()
                player?.release(); player = null; busy = false; playing = false; failed = true
            }
        }
    }
    if (failed) Text(stringResource(R.string.commute_voice_error), color = TownTheme.colors.ink)
    TownCompactButton(
        label = stringResource(when {
            playing -> R.string.companion_briefing_pause_a11y
            player != null -> R.string.companion_briefing_play_a11y
            failed -> R.string.common_retry
            else -> R.string.commute_generate
        }),
        primary = true, enabled = !busy, loading = busy,
        onClick = {
            if (playing) {
                player?.pause()
                playing = false
                focusGuard.abandon()
            } else {
                request(0, resume = player != null)
            }
        },
    )
}
