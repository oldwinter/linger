package dev.oldwinter.lingerx.ui.screens

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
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
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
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
    var reviewBeforeSend by remember { mutableStateOf(true) }
    val waveformSamples = remember { mutableStateListOf<Float>() }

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
        waveformSamples.clear()
        val langTag = Locale.getDefault().language.orEmpty()
        val started = recorder.start(
            onProgress = { elapsedMs, level ->
                scope.launch(Dispatchers.Main) {
                    waveformSamples.add(level.coerceIn(0.08f, 1f))
                    if (waveformSamples.size > 28) {
                        waveformSamples.removeAt(0)
                    }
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
                            reviewBeforeSend = reviewBeforeSend,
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
                        reviewBeforeSend = reviewBeforeSend,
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
                .imePadding()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Error / Mic permission banner
            if (state.micPermissionDenied) {
                TownNoticeBanner(
                    message = state.error ?: stringResource(R.string.companion_quicktalk_err_mic_denied),
                    isError = false,
                    isWarning = true,
                    actionLabel = stringResource(R.string.companion_quicktalk_open_settings),
                    onAction = {
                        runCatching {
                            val intent = Intent(
                                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                Uri.fromParts("package", context.packageName, null),
                            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            context.startActivity(intent)
                        }
                    },
                    onDismiss = { controller.clearQuickTalkError() },
                )
            } else if (!state.error.isNullOrBlank()) {
                TownNoticeBanner(
                    message = state.error.orEmpty(),
                    isError = true,
                    onDismiss = { controller.clearQuickTalkError() },
                )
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
                                    TownCompactButton(
                                        label = stringResource(
                                            if (replyPlaying) {
                                                R.string.companion_quicktalk_stop_reply
                                            } else {
                                                R.string.companion_quicktalk_play_reply
                                            },
                                        ),
                                        leadingIconRes = if (replyPlaying) R.drawable.ic_town_pause else R.drawable.ic_town_speaker,
                                        onClick = {
                                            if (replyPlaying) {
                                                stopReplyAudio()
                                            } else {
                                                playReplyAudio(result.audioPath)
                                            }
                                        },
                                    )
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
                        TownPrimaryButton(
                            label = stringResource(R.string.companion_quicktalk_ask_again),
                            onClick = {
                                stopReplyAudio()
                                controller.resetQuickTalkForFollowUp()
                            },
                            modifier = Modifier.weight(1f),
                        )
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
                                text = stringResource(
                                    if (reviewBeforeSend) {
                                        R.string.companion_quicktalk_recording_review_hint
                                    } else {
                                        R.string.companion_quicktalk_recording_hint
                                    },
                                ),
                                style = TownTheme.typography.meta,
                                color = colors.inkSecondary,
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                QuickTalkWaveformStrip(
                                    samples = waveformSamples,
                                    activeLevel = state.recordingLevel,
                                    modifier = Modifier
                                        .weight(1f)
                                        .height(26.dp),
                                )
                                Text(
                                    text = "${BriefingPlaybackHelpers.formatDurationClock(state.recordingElapsedMs)} / 1:00",
                                    style = TownTheme.typography.meta.tabular(),
                                    color = colors.ink,
                                )
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                TownSecondaryButton(
                                    label = stringResource(R.string.common_cancel),
                                    onClick = {
                                        recorder.cancel()
                                        waveformSamples.clear()
                                        controller.setQuickTalkRecording(recording = false)
                                    },
                                )
                                TownPrimaryButton(
                                    label = stringResource(
                                        if (reviewBeforeSend) {
                                            R.string.companion_quicktalk_tap_to_transcribe
                                        } else {
                                            R.string.companion_quicktalk_tap_to_send
                                        },
                                    ),
                                    leadingIconRes = if (reviewBeforeSend) R.drawable.ic_town_check else R.drawable.ic_town_send_up,
                                    onClick = { onMicToggle() },
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        } else {
                            TownPrimaryButton(
                                label = stringResource(R.string.companion_quicktalk_tap_to_talk),
                                leadingIconRes = R.drawable.ic_town_mic,
                                onClick = { onMicToggle() },
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.Start,
                            ) {
                                TownFilterChip(
                                    label = stringResource(R.string.companion_quicktalk_review_before_send),
                                    selected = reviewBeforeSend,
                                    dotColor = if (reviewBeforeSend) colors.onPrimarySuccessDot else colors.inkSubtle,
                                    onClick = { reviewBeforeSend = !reviewBeforeSend },
                                )
                            }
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
                TownCompactButton(
                    label = stringResource(R.string.companion_quicktalk_flush_now),
                    loading = flushing,
                    enabled = !flushing,
                    onClick = onFlush,
                )
            }
        }

        val justNow = stringResource(R.string.common_just_now)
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
                val ts = formatCompactTimestamp(item.queuedAt, justNowLabel = justNow)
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

@Composable
private fun QuickTalkWaveformStrip(
    samples: List<Float>,
    activeLevel: Float,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val barColor = colors.ink
    val idleColor = colors.borderStrong
    Canvas(modifier = modifier) {
        val barCount = 28
        val barWidth = 2.dp.toPx()
        val gap = ((size.width - barCount * barWidth) / (barCount - 1).coerceAtLeast(1)).coerceAtLeast(1.dp.toPx())
        val minBarH = 4.dp.toPx()
        val maxBarH = size.height.coerceAtLeast(minBarH)
        val centerY = size.height / 2f
        for (i in 0 until barCount) {
            val sampleIdx = samples.size - barCount + i
            val level = when {
                sampleIdx in samples.indices -> samples[sampleIdx]
                i == barCount - 1 -> activeLevel.coerceIn(0.08f, 1f)
                else -> 0f
            }
            val barH = if (level > 0f) {
                minBarH + (maxBarH - minBarH) * level.coerceIn(0.08f, 1f)
            } else {
                minBarH
            }
            val x = i * (barWidth + gap)
            drawRoundRect(
                color = if (level > 0f) barColor else idleColor,
                topLeft = Offset(x, centerY - barH / 2f),
                size = Size(barWidth, barH),
                cornerRadius = CornerRadius(barWidth / 2f, barWidth / 2f),
            )
        }
    }
}
