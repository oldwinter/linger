package dev.oldwinter.lingerx.ui.screens

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.MediaPlayer
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.BriefingPlaybackHelpers
import dev.oldwinter.lingerx.core.CompanionSurfacesController
import dev.oldwinter.lingerx.core.QuickTalkAudioRecorder
import dev.oldwinter.lingerx.core.QuickTalkBeat
import dev.oldwinter.lingerx.core.QuickTalkPendingItemDto
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

/**
 * Modal QuickTalk intercom sheet:
 *   - Runtime `RECORD_AUDIO` permission request + 16 kHz mono WAV capture via [QuickTalkAudioRecorder]
 *   - Live elapsed timer & level meter (bounded to 60s)
 *   - Direct text ask composer
 *   - Pending offline outbox queue with one-tap Flush when reconnected
 *   - Answer / queued receipt card with reply audio playback and "Open in room" handoff
 */
@Composable
fun QuickTalkSheet(
    controller: CompanionSurfacesController,
    onDismiss: () -> Unit,
    onOpenRoom: (String) -> Unit,
) {
    val state by controller.quickTalk.collectAsState()
    if (!state.open) return

    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val emptyAudioErr = stringResource(R.string.companion_quicktalk_err_empty_audio)

    val recorder = remember(context.applicationContext) {
        QuickTalkAudioRecorder(context.applicationContext.cacheDir)
    }

    var replyPlayer by remember { mutableStateOf<MediaPlayer?>(null) }
    var replyPlaying by remember(state.result?.audioPath) { mutableStateOf(false) }

    fun stopReplyAudio() {
        val mp = replyPlayer
        replyPlayer = null
        replyPlaying = false
        if (mp != null) {
            runCatching { if (mp.isPlaying) mp.stop() }
            runCatching { mp.reset() }
            runCatching { mp.release() }
        }
    }

    fun playReplyAudio(path: String) {
        stopReplyAudio()
        if (path.isBlank()) return
        val mp = MediaPlayer()
        replyPlayer = mp
        val res = runCatching {
            mp.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            mp.setDataSource(path)
            mp.setOnPreparedListener { ready ->
                runCatching {
                    ready.start()
                    replyPlaying = true
                }.onFailure {
                    stopReplyAudio()
                }
            }
            mp.setOnCompletionListener {
                replyPlaying = false
            }
            mp.setOnErrorListener { _, _, _ ->
                stopReplyAudio()
                true
            }
            mp.prepareAsync()
        }
        if (res.isFailure) {
            stopReplyAudio()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            recorder.release()
            stopReplyAudio()
        }
    }

    fun beginCapture() {
        stopReplyAudio()
        val langTag = Locale.getDefault().language.orEmpty()
        val started = recorder.start(
            onProgress = { elapsedMs, level ->
                scope.launch(Dispatchers.Main) {
                    controller.setQuickTalkRecording(recording = true, elapsedMs = elapsedMs, level = level)
                }
            },
            onAutoStopped = { clip ->
                scope.launch(Dispatchers.Main) {
                    if (clip != null) {
                        controller.transcribeAndSubmitQuickTalk(
                            wavFilePath = clip.file.absolutePath,
                            language = langTag,
                            source = "mobile",
                        )
                    } else {
                        controller.reportQuickTalkError(emptyAudioErr)
                    }
                }
            },
            onError = { errMsg ->
                scope.launch(Dispatchers.Main) {
                    controller.reportQuickTalkError(errMsg)
                }
            },
        )
        if (started) {
            controller.setQuickTalkRecording(recording = true, elapsedMs = 0L, level = 0f)
        }
    }

    fun stopCaptureAndSubmit() {
        val langTag = Locale.getDefault().language.orEmpty()
        scope.launch(Dispatchers.IO) {
            val clip = recorder.stop()
            withContext(Dispatchers.Main) {
                if (clip != null) {
                    controller.transcribeAndSubmitQuickTalk(
                        wavFilePath = clip.file.absolutePath,
                        language = langTag,
                        source = "mobile",
                    )
                } else {
                    controller.reportQuickTalkError(emptyAudioErr)
                }
            }
        }
    }

    val micPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            beginCapture()
        } else {
            controller.reportQuickTalkMicDenied()
        }
    }

    fun onMicToggle() {
        haptics?.confirm()
        if (state.recording) {
            stopCaptureAndSubmit()
            return
        }
        val granted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            beginCapture()
        } else {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    fun submitDraft() {
        val clean = state.draftText.trim()
        if (clean.isEmpty()) return
        haptics?.confirm()
        stopReplyAudio()
        if (state.recording) {
            recorder.cancel()
        }
        controller.submitQuickTalkText(clean, source = "mobile")
    }

    val beatLabel = stringResource(
        when {
            state.recording -> R.string.companion_quicktalk_beat_recording
            state.beat == QuickTalkBeat.TRANSCRIBING -> R.string.companion_quicktalk_beat_transcribing
            state.beat == QuickTalkBeat.SUBMITTING -> R.string.companion_quicktalk_beat_submitting
            state.beat == QuickTalkBeat.ANSWERED -> R.string.companion_quicktalk_beat_answered
            state.beat == QuickTalkBeat.QUEUED -> R.string.companion_quicktalk_beat_queued
            else -> R.string.companion_quicktalk_beat_listening
        },
    )
    val beatDot = when {
        state.recording -> colors.dangerDot
        state.beat == QuickTalkBeat.TRANSCRIBING || state.beat == QuickTalkBeat.SUBMITTING -> colors.infoDot
        state.beat == QuickTalkBeat.ANSWERED -> colors.successDot
        state.beat == QuickTalkBeat.QUEUED -> colors.warn
        else -> colors.inkSubtle
    }

    // Automatically refresh pending items when sheet opens
    LaunchedEffect(state.open) {
        if (state.open) {
            controller.refreshQuickTalkPending()
        }
    }

    TownModalSheet(
        onDismissRequest = {
            recorder.cancel()
            stopReplyAudio()
            controller.dismissQuickTalk()
            onDismiss()
        },
        title = stringResource(R.string.companion_quicktalk_title),
        subtitle = stringResource(R.string.companion_quicktalk_subtitle),
        trailingHeader = {
            TownBadge(label = beatLabel, dotColor = beatDot)
        },
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Error banner
            if (!state.error.isNullOrBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.control)
                        .background(colors.warnSoft)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_alert,
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.warn,
                    )
                    Text(
                        text = state.error.orEmpty(),
                        style = TownTheme.typography.meta,
                        color = colors.warnText,
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            // Active beat surface
            val busy = state.beat == QuickTalkBeat.TRANSCRIBING || state.beat == QuickTalkBeat.SUBMITTING
            when {
                busy -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.muted)
                            .padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                            color = colors.ink,
                        )
                        Text(
                            text = stringResource(
                                if (state.beat == QuickTalkBeat.TRANSCRIBING) {
                                    R.string.companion_quicktalk_transcribing_hint
                                } else {
                                    R.string.companion_quicktalk_submitting_hint
                                },
                            ),
                            style = TownTheme.typography.body,
                            color = colors.ink,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }

                state.beat == QuickTalkBeat.ANSWERED || state.beat == QuickTalkBeat.QUEUED -> {
                    if (state.lastUtterance.isNotBlank()) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(TownTheme.shapes.control)
                                .background(colors.muted)
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.companion_quicktalk_you_asked),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            Text(
                                text = state.lastUtterance,
                                style = TownTheme.typography.body,
                                color = colors.ink,
                            )
                        }
                    }

                    val result = state.result
                    if (state.beat == QuickTalkBeat.QUEUED) {
                        val msg = result?.friendlyStatusMessage?.takeIf { it.isNotBlank() }
                            ?: stringResource(
                                if (result?.offlineQueued == true) {
                                    R.string.companion_quicktalk_queued_offline
                                } else {
                                    R.string.companion_quicktalk_queued_async
                                },
                            )
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(TownTheme.shapes.card)
                                .background(if (result?.offlineQueued == true) colors.warnSoft else colors.muted)
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = msg,
                                style = TownTheme.typography.body,
                                color = if (result?.offlineQueued == true) colors.warnText else colors.ink,
                            )
                        }
                    } else if (result != null) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(TownTheme.shapes.card)
                                .background(colors.canvas)
                                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = stringResource(R.string.companion_quicktalk_answer_label),
                                    style = TownTheme.typography.cardTitle,
                                    color = colors.ink,
                                )
                                if (result.audioPath.isNotBlank()) {
                                    Box(
                                        modifier = Modifier
                                            .clip(TownTheme.shapes.pill)
                                            .background(colors.muted)
                                            .clickable(role = Role.Button) {
                                                if (replyPlaying) {
                                                    stopReplyAudio()
                                                } else {
                                                    playReplyAudio(result.audioPath)
                                                }
                                            }
                                            .padding(horizontal = 10.dp, vertical = 6.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        ) {
                                            TownIcon(
                                                resId = if (replyPlaying) R.drawable.ic_town_pause else R.drawable.ic_town_speaker,
                                                contentDescription = null,
                                                size = 14.dp,
                                                tint = colors.ink,
                                            )
                                            Text(
                                                text = stringResource(
                                                    if (replyPlaying) {
                                                        R.string.companion_quicktalk_stop_reply
                                                    } else {
                                                        R.string.companion_quicktalk_play_reply
                                                    },
                                                ),
                                                style = TownTheme.typography.badge,
                                                color = colors.ink,
                                            )
                                        }
                                    }
                                }
                            }
                            val body = result.replyText.ifBlank { result.friendlyStatusMessage }
                            if (body.isNotBlank()) {
                                TownMarkdown(
                                    markdown = body,
                                    style = TownMarkdownDefaults.peer().copy(surface = colors.canvas),
                                )
                            }
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownPrimaryButton(
                            label = stringResource(R.string.companion_quicktalk_ask_again),
                            onClick = {
                                stopReplyAudio()
                                controller.resetQuickTalkForFollowUp()
                            },
                            modifier = Modifier.weight(1f),
                        )
                        val roomId = result?.roomId.orEmpty()
                        if (roomId.isNotBlank()) {
                            TownSecondaryButton(
                                label = stringResource(R.string.companion_quicktalk_open_room),
                                leadingIconRes = R.drawable.ic_town_rooms,
                                onClick = {
                                    recorder.cancel()
                                    stopReplyAudio()
                                    controller.dismissQuickTalk()
                                    onDismiss()
                                    onOpenRoom(roomId)
                                },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }

                else -> {
                    // Voice capture card
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.canvas)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (state.recording) {
                            Text(
                                text = stringResource(R.string.companion_quicktalk_recording_hint),
                                style = TownTheme.typography.meta,
                                color = colors.inkSecondary,
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                LinearProgressIndicator(
                                    progress = { state.recordingLevel.coerceIn(0.06f, 1f) },
                                    modifier = Modifier
                                        .weight(1f)
                                        .height(8.dp)
                                        .clip(CircleShape),
                                    color = colors.dangerDot,
                                    trackColor = colors.muted,
                                )
                                Text(
                                    text = BriefingPlaybackHelpers.formatDurationClock(state.recordingElapsedMs),
                                    style = TownTheme.typography.code.tabular(),
                                    color = colors.ink,
                                )
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                TownPrimaryButton(
                                    label = stringResource(R.string.companion_quicktalk_tap_to_send),
                                    leadingIconRes = R.drawable.ic_town_send_up,
                                    onClick = { onMicToggle() },
                                    modifier = Modifier.weight(1f),
                                )
                                TownDestructiveButton(
                                    label = stringResource(R.string.common_cancel),
                                    onClick = {
                                        recorder.cancel()
                                        controller.setQuickTalkRecording(recording = false)
                                    },
                                )
                            }
                        } else {
                            TownPrimaryButton(
                                label = stringResource(R.string.companion_quicktalk_tap_to_talk),
                                leadingIconRes = R.drawable.ic_town_mic,
                                onClick = { onMicToggle() },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }

                    // Direct text composer
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownTextField(
                            value = state.draftText,
                            onValueChange = { controller.updateQuickTalkDraft(it) },
                            placeholder = stringResource(R.string.companion_quicktalk_text_placeholder),
                            singleLine = true,
                            enabled = !state.recording,
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                            keyboardActions = KeyboardActions(onSend = { submitDraft() }),
                            modifier = Modifier.weight(1f),
                        )
                        val canSend = state.draftText.isNotBlank() && !state.recording
                        Box(
                            modifier = Modifier
                                .size(TownTheme.spacing.touchTarget)
                                .clip(CircleShape)
                                .background(if (canSend) colors.ink else colors.muted)
                                .clickable(
                                    enabled = canSend,
                                    role = Role.Button,
                                    onClick = { submitDraft() },
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            TownIcon(
                                resId = R.drawable.ic_town_send_up,
                                contentDescription = stringResource(R.string.companion_quicktalk_send_a11y),
                                size = 18.dp,
                                tint = if (canSend) colors.onPrimary else colors.inkSubtle,
                            )
                        }
                    }
                }
            }

            // Pending offline queue list
            if (state.pendingItems.isNotEmpty() || state.pendingCount > 0) {
                QuickTalkPendingQueueSection(
                    items = state.pendingItems,
                    pendingCount = maxOf(state.pendingCount, state.pendingItems.size),
                    canFlush = state.canFlushPending,
                    flushing = state.flushingPending,
                    onFlush = { controller.flushQuickTalkPending() },
                )
            }
        }
    }
}

@Composable
private fun QuickTalkPendingQueueSection(
    items: List<QuickTalkPendingItemDto>,
    pendingCount: Int,
    canFlush: Boolean,
    flushing: Boolean,
    onFlush: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.canvas)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.companion_quicktalk_pending_heading, pendingCount),
                style = TownTheme.typography.eyebrow.tabular(),
                color = colors.inkMuted,
            )
            if (canFlush) {
                Box(
                    modifier = Modifier
                        .clip(TownTheme.shapes.pill)
                        .background(colors.muted)
                        .clickable(enabled = !flushing, role = Role.Button, onClick = onFlush)
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                ) {
                    Text(
                        text = stringResource(R.string.companion_quicktalk_flush_now),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                }
            }
        }

        items.forEachIndexed { idx, item ->
            if (idx > 0) TownHairline()
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = item.utterance,
                    style = TownTheme.typography.meta,
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                val ts = formatCompactTimestamp(item.queuedAt)
                if (ts.isNotBlank()) {
                    Text(
                        text = ts,
                        style = TownTheme.typography.badge.tabular(),
                        color = colors.inkSubtle,
                    )
                }
            }
        }
    }
}
