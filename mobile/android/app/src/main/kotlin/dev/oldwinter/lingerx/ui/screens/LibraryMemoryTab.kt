package dev.oldwinter.lingerx.ui.screens

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.MemoryFilterKind
import dev.oldwinter.lingerx.core.MemoryHelpers
import dev.oldwinter.lingerx.core.PersonalMemoryEntryDto
import dev.oldwinter.lingerx.core.VoiceCaptureDto
import dev.oldwinter.lingerx.core.VoiceCaptureQuestionDto
import dev.oldwinter.lingerx.core.VoiceCaptureSheetState
import dev.oldwinter.lingerx.core.WikiMemoryController
import dev.oldwinter.lingerx.core.formatAttachmentSize
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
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
import kotlinx.coroutines.delay
import java.util.Locale

/**
 * Library -> Memory tab: Daily / Weekly / Meeting journals list & detail, active
 * Voice Capture banner card, live transcript polling, Stop / Retry recovery,
 * local MediaPlayer playback of recorded meeting audio, and Meeting Q&A + Send to Task.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LibraryMemoryTab(
    controller: WikiMemoryController,
    modifier: Modifier = Modifier,
) {
    val state by controller.memory.collectAsState()
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    LaunchedEffect(Unit) {
        controller.loadMemory()
    }
    LifecycleStartEffect(controller) {
        controller.setTranscriptPollingPaused(false)
        onStopOrDispose { controller.setTranscriptPollingPaused(true) }
    }

    val filtered = remember(state.items, state.filter) {
        MemoryHelpers.filterEntries(state.items, state.filter)
    }
    val justNowLabel = stringResource(R.string.common_just_now)

    Column(modifier = modifier.fillMaxSize()) {
        // Filter chips + Refresh button
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TownFilterChip(
                    label = stringResource(R.string.memory_filter_all),
                    selected = state.filter == MemoryFilterKind.ALL,
                    onClick = { controller.selectMemoryFilter(MemoryFilterKind.ALL) },
                )
                TownFilterChip(
                    label = stringResource(R.string.memory_filter_daily),
                    selected = state.filter == MemoryFilterKind.DAILY,
                    onClick = { controller.selectMemoryFilter(MemoryFilterKind.DAILY) },
                )
                TownFilterChip(
                    label = stringResource(R.string.memory_filter_weekly),
                    selected = state.filter == MemoryFilterKind.WEEKLY,
                    onClick = { controller.selectMemoryFilter(MemoryFilterKind.WEEKLY) },
                )
                TownFilterChip(
                    label = stringResource(R.string.memory_filter_meetings),
                    selected = state.filter == MemoryFilterKind.MEETINGS,
                    onClick = { controller.selectMemoryFilter(MemoryFilterKind.MEETINGS) },
                )
            }

            if (state.loading) {
                Box(
                    modifier = Modifier.size(TownTheme.spacing.touchTarget),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            } else {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.memory_refresh_a11y),
                    onClick = {
                        haptics?.tick()
                        controller.loadMemory(force = true)
                    },
                )
            }
        }

        val err = state.error
        if (!err.isNullOrBlank()) {
            TownNoticeBanner(
                message = err,
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadMemory(force = true) },
                onDismiss = { controller.dismissMemoryError() },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        // Active Voice Capture Banner Card
        val activeCap = state.activeCapture
        if (activeCap != null && activeCap.isActive) {
            ActiveVoiceCaptureBanner(
                capture = activeCap,
                roomLabel = state.activeRoomName.ifBlank { activeCap.roomId },
                onOpenCapture = {
                    haptics?.confirm()
                    controller.openVoiceCapture(activeCap.id, initialCapture = activeCap)
                },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        if (state.loading && filtered.isEmpty()) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(24.dp),
                    strokeWidth = 2.2.dp,
                    color = colors.ink,
                )
            }
        } else if (filtered.isEmpty()) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentAlignment = Alignment.Center,
            ) {
                TownEmptyState(
                    iconRes = R.drawable.ic_town_waveform,
                    title = stringResource(R.string.memory_empty_title),
                    subtitle = stringResource(R.string.memory_empty_body),
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                itemsIndexed(items = filtered, key = { _, e -> e.id }) { index, entry ->
                    MemoryEntryRow(
                        entry = entry,
                        timestamp = formatCompactTimestamp(entry.updatedAt, justNowLabel = justNowLabel),
                        onClick = {
                            haptics?.tick()
                            controller.openMemoryEntry(entry)
                        },
                    )
                    if (index < filtered.lastIndex) {
                        TownHairline(startInset = 16.dp)
                    }
                }
            }
        }
    }

    // Memory Journal Detail Modal Sheet
    if (state.detailOpen && state.detailEntry != null) {
        MemoryEntryDetailSheet(
            entry = state.detailEntry!!,
            loading = state.detailLoading,
            error = state.detailError,
            onOpenMeetingCapture = { captureId ->
                haptics?.tick()
                controller.openVoiceCapture(captureId)
            },
            onDismiss = { controller.dismissMemoryEntry() },
        )
    }

    // Voice Capture Detail Modal Sheet (Live Transcript + Audio Playback + Meeting Q&A)
    if (state.voiceCapture.open) {
        val matchedEntry = remember(state.items, state.voiceCapture.captureId) {
            state.items.firstOrNull { it.meeting?.captureId == state.voiceCapture.captureId }
        }
        val activeCaptureRoomName = if (state.activeCapture?.id == state.voiceCapture.captureId) {
            state.activeRoomName.takeIf { it.isNotBlank() }
        } else {
            null
        }
        val headerTitle = matchedEntry?.title?.takeIf { it.isNotBlank() }
            ?: activeCaptureRoomName?.let { stringResource(R.string.memory_room_line, it) }
            ?: stringResource(R.string.memory_voice_capture_badge)
        val rawCaptureTime = matchedEntry?.meeting?.startedAt?.takeIf { it.isNotBlank() }
            ?: state.voiceCapture.capture?.createdAt?.takeIf { it.isNotBlank() }
            ?: state.voiceCapture.capture?.updatedAt?.takeIf { it.isNotBlank() }
        val formattedCaptureTime = formatCompactTimestamp(rawCaptureTime, justNowLabel = justNowLabel)
        val headerSubtitle = listOfNotNull(
            if (matchedEntry?.title?.isNotBlank() == true && activeCaptureRoomName != null) {
                stringResource(R.string.memory_room_line, activeCaptureRoomName)
            } else {
                null
            },
            formattedCaptureTime.takeIf { it.isNotBlank() },
        ).joinToString(" · ").takeIf { it.isNotBlank() }

        VoiceCaptureDetailSheet(
            sheet = state.voiceCapture,
            headerTitle = headerTitle,
            headerSubtitle = headerSubtitle,
            onStopCapture = { controller.stopVoiceCapture(it) },
            onRetryRecovery = { controller.retryVoiceCaptureTranscript(it) },
            onRetryCapture = {
                controller.openVoiceCapture(
                    captureId = state.voiceCapture.captureId,
                    initialCapture = state.voiceCapture.capture,
                )
            },
            onLoadAudio = { verId -> controller.loadCaptureAudio(verId) },
            onAskQuestion = { capId, question, onDone ->
                controller.askVoiceCaptureQuestion(capId, question, onDone)
            },
            onSendQuestionTask = { capId, qId ->
                controller.sendVoiceCaptureQuestionTask(capId, qId)
            },
            onDismissError = { controller.dismissVoiceCaptureError() },
            onDismiss = { controller.dismissVoiceCapture() },
        )
    }
}

@Composable
private fun ActiveVoiceCaptureBanner(
    capture: VoiceCaptureDto,
    roomLabel: String,
    onOpenCapture: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val context = LocalContext.current
    val animationsEnabled = remember(context) {
        runCatching {
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f,
            ) != 0f
        }.getOrDefault(true)
    }
    val pulse = if (animationsEnabled) {
        val pulseTransition = rememberInfiniteTransition(label = "voice_capture_pulse")
        val animated by pulseTransition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 1000, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "voice_capture_dot",
        )
        animated
    } else {
        1f
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .then(
                        if (animationsEnabled) {
                            Modifier.graphicsLayer {
                                alpha = 0.45f + 0.55f * pulse
                                val s = 0.85f + 0.25f * pulse
                                scaleX = s
                                scaleY = s
                            }
                        } else {
                            Modifier
                        },
                    )
                    .clip(CircleShape)
                    .background(colors.successDot),
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = stringResource(R.string.memory_active_capture),
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (roomLabel.isNotBlank()) {
                    Text(
                        text = stringResource(R.string.memory_room_line, roomLabel),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            TownBadge(
                label = captureStatusLabel(capture.status),
                dotColor = colors.successDot,
            )
        }
        TownPrimaryButton(
            label = stringResource(R.string.memory_open_transcript),
            leadingIconRes = R.drawable.ic_town_subtitles,
            onClick = onOpenCapture,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MemoryEntryRow(
    entry: PersonalMemoryEntryDto,
    timestamp: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = entry.title.ifBlank { entry.id },
                style = TownTheme.typography.rowTitle,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (timestamp.isNotBlank()) {
                Text(
                    text = timestamp,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                    maxLines = 1,
                )
            }
            TownBadge(
                label = memoryKindLabel(entry.kind),
                dotColor = memoryKindDotColor(entry.kind),
            )
        }

        if (entry.summary.isNotBlank()) {
            Text(
                text = entry.summary,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        val meeting = entry.meeting
        if (meeting != null) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                TownBadge(
                    label = stringResource(R.string.memory_voice_capture_badge),
                    dotColor = colors.successDot,
                )
                if (meeting.recordingFilename.isNotBlank()) {
                    TownBadge(label = meeting.recordingFilename)
                }
            }
        }
    }
}

@Composable
private fun MemoryEntryDetailSheet(
    entry: PersonalMemoryEntryDto,
    loading: Boolean,
    error: String?,
    onOpenMeetingCapture: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = entry.title.ifBlank { stringResource(R.string.memory_journal_detail_title) },
        subtitle = entry.path.takeIf { it.isNotBlank() } ?: entry.date,
        trailingHeader = {
            TownBadge(
                label = memoryKindLabel(entry.kind),
                dotColor = memoryKindDotColor(entry.kind),
            )
        },
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 12.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val meeting = entry.meeting
            if (meeting != null && meeting.captureId.isNotBlank()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.memory_meeting_card_title),
                        style = TownTheme.typography.cardTitle,
                        color = colors.ink,
                    )
                    if (meeting.recordingFilename.isNotBlank()) {
                        Text(
                            text = meeting.recordingFilename,
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    }
                    TownPrimaryButton(
                        label = stringResource(R.string.memory_open_meeting_btn),
                        leadingIconRes = R.drawable.ic_town_waveform,
                        onClick = { onOpenMeetingCapture(meeting.captureId) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            TownHairline(color = colors.borderHairline)

            val body = entry.content.ifBlank { entry.summary }
            if (loading && body.isBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(20.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            } else if (!error.isNullOrBlank() && body.isBlank()) {
                TownNoticeBanner(message = error, isError = true)
            } else if (body.isNotBlank()) {
                TownMarkdown(
                    markdown = body,
                    style = TownMarkdownDefaults.peer().copy(surface = colors.surface),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 12.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VoiceCaptureDetailSheet(
    sheet: VoiceCaptureSheetState,
    headerTitle: String,
    headerSubtitle: String?,
    onStopCapture: (String) -> Unit,
    onRetryRecovery: (String) -> Unit,
    onRetryCapture: () -> Unit,
    onLoadAudio: (String) -> Unit,
    onAskQuestion: (captureId: String, question: String, onDone: (Boolean) -> Unit) -> Unit,
    onSendQuestionTask: (captureId: String, questionId: String) -> Unit,
    onDismissError: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val capture = sheet.capture
    var questionDraft by rememberSaveable(sheet.captureId) { mutableStateOf("") }
    var stopConfirmOpen by remember(sheet.captureId) { mutableStateOf(false) }

    fun submitQuestion() {
        val q = questionDraft.trim()
        if (q.isEmpty() || capture == null || sheet.busy) return
        haptics?.confirm()
        onAskQuestion(capture.id, q) { ok ->
            if (ok) {
                questionDraft = ""
            }
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = headerTitle,
        subtitle = headerSubtitle,
        trailingHeader = {
            if (capture != null) {
                TownBadge(
                    label = captureStatusLabel(capture.status),
                    dotColor = if (capture.isActive) colors.successDot else colors.infoDot,
                )
            }
        },
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 12.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 580.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (!sheet.error.isNullOrBlank()) {
                TownNoticeBanner(
                    message = sheet.error,
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = onRetryCapture,
                    onDismiss = onDismissError,
                )
            }

            if (sheet.loading && capture == null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(22.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            } else if (capture != null) {
                // Capture actions (Stop with confirmation / Retry Transcript Recovery)
                if (capture.canStop || capture.needsTranscriptRecovery) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        FlowRow(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (capture.canStop) {
                                TownDestructiveButton(
                                    label = stringResource(R.string.memory_stop_capture),
                                    loading = sheet.busy,
                                    onClick = { stopConfirmOpen = true },
                                )
                            }
                            if (capture.needsTranscriptRecovery) {
                                TownSecondaryButton(
                                    label = stringResource(R.string.memory_retry_recovery),
                                    loading = sheet.busy,
                                    onClick = { onRetryRecovery(capture.id) },
                                )
                            }
                        }
                        if (capture.gapCount > 0) {
                            TownBadge(
                                label = stringResource(R.string.memory_gaps_badge, capture.gapCount),
                                dotColor = colors.warn,
                            )
                        }
                    }
                    TownHairline(color = colors.borderHairline)
                }

                // Recorded Audio Playback Section (flush, hairline-separated)
                VoiceCaptureAudioBar(
                    audioVersionId = capture.audioDocumentVersionId,
                    audioLoading = sheet.audioLoading,
                    audioPath = sheet.audioPath,
                    audioMime = sheet.audioMime,
                    audioBytes = sheet.audioBytes,
                    audioError = sheet.audioError,
                    onLoadAudio = onLoadAudio,
                )

                TownHairline(color = colors.borderHairline)

                // Live & Historical Transcript section (flush, hairline-separated)
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = stringResource(R.string.memory_transcript_title, sheet.transcripts.size),
                            style = TownTheme.typography.cardTitle.tabular(),
                            color = colors.ink,
                        )
                        if (sheet.polling && capture.isActive) {
                            TownBadge(
                                label = stringResource(R.string.memory_transcript_live_badge),
                                dotColor = colors.successDot,
                            )
                        }
                    }

                    if (sheet.transcripts.isEmpty() && sheet.partialTranscript.isBlank()) {
                        Text(
                            text = stringResource(R.string.memory_transcript_waiting),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    } else {
                        sheet.transcripts.forEachIndexed { idx, ev ->
                            if (idx > 0) {
                                TownHairline(color = colors.dividerInset)
                            }
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = ev.speakerLabel,
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.inkSecondary,
                                    )
                                    Text(
                                        text = MemoryHelpers.formatDurationMs(ev.startOffsetMs),
                                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                        color = colors.inkSubtle,
                                    )
                                }
                                Text(
                                    text = ev.text,
                                    style = TownTheme.typography.body,
                                    color = colors.ink,
                                )
                            }
                        }
                        if (sheet.partialTranscript.isNotBlank()) {
                            Text(
                                text = stringResource(R.string.memory_live_prefix, sheet.partialTranscript),
                                style = TownTheme.typography.body,
                                color = colors.info,
                            )
                        }
                    }
                }

                TownHairline(color = colors.borderHairline)

                // Meeting Q&A Section (flush, hairline-separated)
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = stringResource(R.string.memory_ask_qa_title),
                        style = TownTheme.typography.cardTitle,
                        color = colors.ink,
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownTextField(
                            value = questionDraft,
                            onValueChange = { questionDraft = it },
                            placeholder = stringResource(R.string.memory_qa_placeholder),
                            singleLine = false,
                            maxLines = 3,
                            enabled = !sheet.busy,
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                            keyboardActions = KeyboardActions(onSend = { submitQuestion() }),
                            modifier = Modifier.weight(1f),
                        )
                        TownPrimaryButton(
                            label = stringResource(R.string.memory_ask_btn),
                            enabled = questionDraft.isNotBlank() && !sheet.busy,
                            loading = sheet.busy,
                            onClick = { submitQuestion() },
                        )
                    }

                    sheet.questions.forEachIndexed { idx, q ->
                        if (idx > 0) {
                            TownHairline(color = colors.dividerInset)
                        }
                        VoiceCaptureQuestionRow(
                            question = q,
                            sending = sheet.sendingQuestionIds.contains(q.id),
                            onSendToTask = { onSendQuestionTask(capture.id, q.id) },
                        )
                    }
                }

                Spacer(Modifier.height(12.dp))
            }
        }
    }

    if (stopConfirmOpen && capture != null) {
        TownConfirmSheet(
            title = stringResource(R.string.memory_stop_capture_confirm_title),
            body = stringResource(R.string.memory_stop_capture_confirm_body),
            confirmLabel = stringResource(R.string.memory_stop_capture),
            destructive = true,
            loading = sheet.busy,
            onDismiss = { if (!sheet.busy) stopConfirmOpen = false },
            onConfirm = {
                stopConfirmOpen = false
                onStopCapture(capture.id)
            },
        )
    }
}

private val AudioPlaybackSpeeds = listOf(1f, 1.5f, 2f)

@Composable
private fun VoiceCaptureAudioBar(
    audioVersionId: String?,
    audioLoading: Boolean,
    audioPath: String?,
    audioMime: String,
    audioBytes: Long,
    audioError: String?,
    onLoadAudio: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val cleanVersionId = audioVersionId?.trim().orEmpty()
    val unsupportedFormatTemplate = stringResource(R.string.memory_err_audio_format)
    val playbackErrTemplate = stringResource(R.string.memory_err_playback)
    val unknownErrLabel = stringResource(R.string.memory_err_unknown)

    val audioAttributes = remember {
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
    }
    val audioManager = remember(context) {
        context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    }

    var player by remember { mutableStateOf<MediaPlayer?>(null) }
    var prepared by remember(audioPath) { mutableStateOf(false) }
    var isPlaying by remember(audioPath) { mutableStateOf(false) }
    var durationMs by remember(audioPath) { mutableIntStateOf(0) }
    var positionMs by remember(audioPath) { mutableIntStateOf(0) }
    var isScrubbing by remember(audioPath) { mutableStateOf(false) }
    var scrubFraction by remember(audioPath) { mutableFloatStateOf(0f) }
    var playbackSpeed by remember(audioPath) { mutableFloatStateOf(1f) }
    var playbackError by remember(audioPath) { mutableStateOf<String?>(null) }

    val focusRequest = remember(audioManager, audioAttributes, audioPath) {
        val mainHandler = Handler(Looper.getMainLooper())
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(audioAttributes)
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener(
                { focusChange ->
                    when (focusChange) {
                        AudioManager.AUDIOFOCUS_LOSS,
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
                        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK,
                        -> {
                            val active = player
                            if (active != null) {
                                runCatching { if (active.isPlaying) active.pause() }
                            }
                            isPlaying = false
                        }
                    }
                },
                mainHandler,
            )
            .build()
    }

    fun requestAudioFocus(): Boolean {
        val am = audioManager ?: return true
        return runCatching {
            am.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }.getOrDefault(true)
    }

    fun abandonAudioFocus(req: AudioFocusRequest = focusRequest) {
        val am = audioManager ?: return
        runCatching { am.abandonAudioFocusRequest(req) }
    }

    // Prepare MediaPlayer whenever a cached local audio file arrives without auto-playing,
    // and release native resources + audio focus on path change or sheet dispose.
    DisposableEffect(audioPath, focusRequest) {
        val currentFocusRequest = focusRequest
        if (audioPath.isNullOrBlank()) {
            onDispose { abandonAudioFocus(currentFocusRequest) }
        } else {
            val mp = MediaPlayer()
            player = mp
            val initResult = runCatching {
                mp.setAudioAttributes(audioAttributes)
                mp.setDataSource(audioPath)
                mp.setOnPreparedListener { readyPlayer ->
                    prepared = true
                    durationMs = readyPlayer.duration.coerceAtLeast(0)
                    positionMs = 0
                    isPlaying = false
                }
                mp.setOnCompletionListener {
                    isPlaying = false
                    positionMs = durationMs
                    abandonAudioFocus(currentFocusRequest)
                }
                mp.setOnErrorListener { _, what, extra ->
                    isPlaying = false
                    prepared = false
                    abandonAudioFocus(currentFocusRequest)
                    playbackError = if (audioMime.isNotBlank()) {
                        unsupportedFormatTemplate.format(audioMime)
                    } else {
                        playbackErrTemplate.format("$what/$extra")
                    }
                    true
                }
                mp.prepareAsync()
            }
            if (initResult.isFailure) {
                val msg = initResult.exceptionOrNull()?.localizedMessage?.takeIf { it.isNotBlank() } ?: unknownErrLabel
                playbackError = if (audioMime.isNotBlank()) {
                    unsupportedFormatTemplate.format(audioMime)
                } else {
                    playbackErrTemplate.format(msg)
                }
                runCatching { mp.release() }
                player = null
            }

            onDispose {
                isPlaying = false
                prepared = false
                abandonAudioFocus(currentFocusRequest)
                runCatching {
                    if (mp.isPlaying) mp.stop()
                }
                runCatching { mp.reset() }
                runCatching { mp.release() }
                if (player === mp) {
                    player = null
                }
            }
        }
    }

    // Apply playback speed changes without unexpectedly starting paused playback.
    LaunchedEffect(playbackSpeed, player, prepared) {
        val mp = player ?: return@LaunchedEffect
        if (!prepared) return@LaunchedEffect
        runCatching {
            val wasPlaying = mp.isPlaying
            if (!wasPlaying && playbackSpeed == 1f) return@runCatching
            mp.playbackParams = PlaybackParams().setSpeed(playbackSpeed)
            if (!wasPlaying && mp.isPlaying) {
                mp.pause()
            }
        }
    }

    // Track playback position smoothly while playing and not scrubbing.
    LaunchedEffect(isPlaying, player) {
        while (isPlaying) {
            val active = player ?: break
            if (!isScrubbing) {
                val cur = runCatching { active.currentPosition }.getOrNull()
                if (cur != null) {
                    positionMs = cur.coerceAtLeast(0)
                }
            }
            delay(250L)
        }
    }

    fun seekBy(deltaMs: Int) {
        val mp = player ?: return
        if (!prepared || durationMs <= 0) return
        val target = (positionMs + deltaMs).coerceIn(0, durationMs)
        runCatching { mp.seekTo(target) }
        positionMs = target
        haptics?.tick()
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.memory_recorded_audio),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
            )
            if (audioBytes > 0L) {
                TownBadge(label = formatAttachmentSize(audioBytes))
            }
        }

        val combinedError = audioError ?: playbackError
        if (!combinedError.isNullOrBlank()) {
            TownNoticeBanner(message = combinedError, isError = true)
        }

        if (cleanVersionId.isEmpty() && audioPath.isNullOrBlank()) {
            Text(
                text = stringResource(R.string.memory_no_audio),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        } else if (audioPath.isNullOrBlank() || !prepared) {
            if (audioLoading) {
                Text(
                    text = stringResource(R.string.memory_downloading_audio),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            }
            TownSecondaryButton(
                label = stringResource(R.string.memory_load_audio),
                leadingIconRes = R.drawable.ic_town_speaker,
                loading = audioLoading,
                enabled = cleanVersionId.isNotEmpty() && !audioLoading,
                onClick = { onLoadAudio(cleanVersionId) },
                modifier = Modifier.fillMaxWidth(),
            )
        } else {
            val displayedPositionMs = if (isScrubbing && durationMs > 0) {
                (scrubFraction * durationMs).toInt().coerceIn(0, durationMs)
            } else {
                positionMs
            }
            val statusText = when {
                isPlaying -> stringResource(R.string.memory_status_playing)
                displayedPositionMs > 0 && displayedPositionMs < durationMs -> stringResource(R.string.memory_status_paused)
                displayedPositionMs >= durationMs && durationMs > 0 -> stringResource(R.string.memory_status_stopped)
                else -> stringResource(R.string.memory_status_ready)
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = statusText,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
                Text(
                    text = "${MemoryHelpers.formatDurationMs(displayedPositionMs.toLong())} / ${MemoryHelpers.formatDurationMs(durationMs.toLong())}",
                    style = TownTheme.typography.badge.tabular(),
                    color = if (isScrubbing) colors.ink else colors.inkSecondary,
                )
            }

            val sliderFraction = if (isScrubbing) {
                scrubFraction
            } else if (durationMs > 0) {
                (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
            } else {
                0f
            }
            Slider(
                value = sliderFraction,
                onValueChange = { next ->
                    isScrubbing = true
                    scrubFraction = next.coerceIn(0f, 1f)
                },
                onValueChangeFinished = {
                    val target = if (durationMs > 0) (scrubFraction * durationMs).toInt().coerceIn(0, durationMs) else 0
                    isScrubbing = false
                    val mp = player
                    if (mp != null && prepared) {
                        runCatching { mp.seekTo(target) }
                        positionMs = target
                    }
                },
                enabled = prepared && durationMs > 0,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TownTheme.spacing.touchTarget),
                colors = SliderDefaults.colors(
                    thumbColor = colors.ink,
                    activeTrackColor = colors.ink,
                    inactiveTrackColor = colors.muted,
                    disabledThumbColor = colors.inkSubtle,
                    disabledActiveTrackColor = colors.inkSubtle,
                    disabledInactiveTrackColor = colors.muted,
                ),
            )

            val speedLabel = when (playbackSpeed) {
                1.5f -> "1.5x"
                2f -> "2x"
                else -> "1x"
            }
            val speedA11y = stringResource(R.string.memory_audio_speed_a11y, speedLabel)
            val canSeek = prepared && durationMs > 0

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                TownCompactButton(
                    label = speedLabel,
                    onClick = {
                        val idx = AudioPlaybackSpeeds.indexOf(playbackSpeed).coerceAtLeast(0)
                        playbackSpeed = AudioPlaybackSpeeds[(idx + 1) % AudioPlaybackSpeeds.size]
                    },
                    modifier = Modifier.semantics { contentDescription = speedA11y },
                )

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(TownTheme.spacing.touchTarget)
                            .clip(CircleShape)
                            .clickable(
                                enabled = canSeek && positionMs > 0,
                                role = Role.Button,
                                onClick = { seekBy(-15_000) },
                            ),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_rewind_15,
                            contentDescription = stringResource(R.string.memory_audio_rewind_15_a11y),
                            size = 20.dp,
                            tint = if (canSeek && positionMs > 0) colors.ink else colors.inkSubtle,
                        )
                    }

                    Box(
                        modifier = Modifier
                            .size(48.dp)
                            .clip(CircleShape)
                            .background(colors.ink)
                            .clickable(
                                role = Role.Button,
                                onClick = {
                                    val mp = player ?: return@clickable
                                    haptics?.tick()
                                    runCatching {
                                        if (isPlaying) {
                                            mp.pause()
                                            isPlaying = false
                                            abandonAudioFocus()
                                        } else if (requestAudioFocus()) {
                                            if (durationMs > 0 && positionMs >= durationMs) {
                                                mp.seekTo(0)
                                                positionMs = 0
                                            }
                                            runCatching {
                                                mp.playbackParams = PlaybackParams().setSpeed(playbackSpeed)
                                            }
                                            mp.start()
                                            isPlaying = true
                                        }
                                    }.onFailure { err ->
                                        isPlaying = false
                                        abandonAudioFocus()
                                        val msg = err.localizedMessage?.takeIf { it.isNotBlank() } ?: unknownErrLabel
                                        playbackError = playbackErrTemplate.format(msg)
                                    }
                                },
                            ),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(
                            resId = if (isPlaying) R.drawable.ic_town_pause else R.drawable.ic_town_play,
                            contentDescription = stringResource(if (isPlaying) R.string.memory_pause else R.string.memory_play),
                            size = 20.dp,
                            tint = colors.onPrimary,
                        )
                    }

                    Box(
                        modifier = Modifier
                            .size(TownTheme.spacing.touchTarget)
                            .clip(CircleShape)
                            .clickable(
                                enabled = canSeek && positionMs < durationMs,
                                role = Role.Button,
                                onClick = { seekBy(15_000) },
                            ),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_forward_15,
                            contentDescription = stringResource(R.string.memory_audio_forward_15_a11y),
                            size = 20.dp,
                            tint = if (canSeek && positionMs < durationMs) colors.ink else colors.inkSubtle,
                        )
                    }
                }

                TownCompactButton(
                    label = stringResource(R.string.memory_stop_audio),
                    enabled = isPlaying || positionMs > 0,
                    onClick = {
                        val mp = player ?: return@TownCompactButton
                        runCatching {
                            if (mp.isPlaying) mp.pause()
                            mp.seekTo(0)
                        }
                        isPlaying = false
                        positionMs = 0
                        abandonAudioFocus()
                    },
                )
            }
        }
    }
}

@Composable
private fun VoiceCaptureQuestionRow(
    question: VoiceCaptureQuestionDto,
    sending: Boolean,
    onSendToTask: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = stringResource(R.string.memory_q_prefix, question.question),
            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
            color = colors.ink,
        )
        if (question.answered) {
            Text(
                text = stringResource(R.string.memory_a_prefix, question.answer),
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )
        } else {
            Text(
                text = stringResource(R.string.memory_answering),
                style = TownTheme.typography.badge,
                color = colors.info,
            )
        }
        if (question.isSentToTask) {
            TownBadge(
                label = stringResource(
                    R.string.memory_sent_to_task_badge,
                    question.taskTitle?.takeIf { it.isNotBlank() } ?: stringResource(R.string.memory_send_to_task),
                ),
                dotColor = colors.successDot,
            )
        } else {
            TownCompactButton(
                label = stringResource(R.string.memory_send_to_task),
                loading = sending,
                enabled = !sending,
                onClick = onSendToTask,
            )
        }
    }
}

@Composable
private fun memoryKindDotColor(kind: String): Color {
    val colors = TownTheme.colors
    return when (kind.trim().lowercase(Locale.ROOT)) {
        "meeting" -> colors.successDot
        "weekly" -> colors.infoDot
        else -> colors.warn
    }
}

@Composable
private fun memoryKindLabel(kind: String): String =
    when (kind.trim().lowercase(Locale.ROOT)) {
        "daily" -> stringResource(R.string.memory_kind_daily)
        "weekly" -> stringResource(R.string.memory_kind_weekly)
        "meeting" -> stringResource(R.string.memory_kind_meeting)
        else -> stringResource(R.string.memory_kind_journal)
    }

@Composable
private fun captureStatusLabel(status: String): String =
    when (status.trim().lowercase(Locale.ROOT)) {
        "recording" -> stringResource(R.string.memory_status_recording)
        "active" -> stringResource(R.string.memory_status_active)
        "completed" -> stringResource(R.string.memory_status_completed)
        "failed", "error" -> stringResource(R.string.memory_status_failed)
        "loading" -> stringResource(R.string.memory_status_loading)
        else -> status.ifBlank { stringResource(R.string.memory_status_active) }
    }
