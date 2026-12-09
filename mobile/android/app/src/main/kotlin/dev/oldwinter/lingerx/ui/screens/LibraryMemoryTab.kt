package dev.oldwinter.lingerx.ui.screens

import android.media.AudioAttributes
import android.media.MediaPlayer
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
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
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
                MemoryFilterChip(
                    label = stringResource(R.string.memory_filter_all),
                    selected = state.filter == MemoryFilterKind.ALL,
                    onClick = {
                        haptics?.tick()
                        controller.selectMemoryFilter(MemoryFilterKind.ALL)
                    },
                )
                MemoryFilterChip(
                    label = stringResource(R.string.memory_filter_daily),
                    selected = state.filter == MemoryFilterKind.DAILY,
                    onClick = {
                        haptics?.tick()
                        controller.selectMemoryFilter(MemoryFilterKind.DAILY)
                    },
                )
                MemoryFilterChip(
                    label = stringResource(R.string.memory_filter_weekly),
                    selected = state.filter == MemoryFilterKind.WEEKLY,
                    onClick = {
                        haptics?.tick()
                        controller.selectMemoryFilter(MemoryFilterKind.WEEKLY)
                    },
                )
                MemoryFilterChip(
                    label = stringResource(R.string.memory_filter_meetings),
                    selected = state.filter == MemoryFilterKind.MEETINGS,
                    onClick = {
                        haptics?.tick()
                        controller.selectMemoryFilter(MemoryFilterKind.MEETINGS)
                    },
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
            MemoryErrorBanner(
                message = err,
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
            MemoryEmptyState(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            )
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
        VoiceCaptureDetailSheet(
            sheet = state.voiceCapture,
            onStopCapture = { controller.stopVoiceCapture(it) },
            onRetryRecovery = { controller.retryVoiceCaptureTranscript(it) },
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
private fun MemoryFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .semantics { this.selected = selected }
            .clip(RoundedCornerShape(999.dp))
            .clickable(role = Role.Tab, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(if (selected) colors.ink else colors.muted)
                .padding(horizontal = 12.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    fontSize = 12.sp,
                ),
                color = if (selected) colors.onPrimary else colors.inkSecondary,
                maxLines = 1,
            )
        }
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
    val pulseTransition = rememberInfiniteTransition(label = "voice_capture_pulse")
    val pulse by pulseTransition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1000, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "voice_capture_dot",
    )

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(12.dp))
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
                    .graphicsLayer {
                        alpha = 0.45f + 0.55f * pulse
                        val s = 0.85f + 0.25f * pulse
                        scaleX = s
                        scaleY = s
                    }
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
                backgroundColor = colors.successSoft,
                textColor = colors.successText,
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
                dotColor = when (entry.kind.trim().lowercase(Locale.ROOT)) {
                    "meeting" -> colors.successDot
                    "weekly" -> colors.infoDot
                    else -> colors.warn
                },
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
                dotColor = colors.infoDot,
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
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, RoundedCornerShape(12.dp))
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
                Text(
                    text = error,
                    style = TownTheme.typography.meta,
                    color = colors.danger,
                )
            } else if (body.isNotBlank()) {
                TownMarkdown(
                    markdown = body,
                    style = TownMarkdownDefaults.peer(),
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
    onStopCapture: (String) -> Unit,
    onRetryRecovery: (String) -> Unit,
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
        title = stringResource(R.string.memory_voice_header, capture?.id ?: sheet.captureId),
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
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!sheet.error.isNullOrBlank()) {
                MemoryErrorBanner(
                    message = sheet.error,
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
                // Capture actions (Stop / Retry Transcript Recovery)
                if (capture.canStop || capture.needsTranscriptRecovery) {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (capture.canStop) {
                            TownDestructiveButton(
                                label = stringResource(R.string.memory_stop_capture),
                                loading = sheet.busy,
                                onClick = { onStopCapture(capture.id) },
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
                            backgroundColor = colors.warnSoft,
                            textColor = colors.warnText,
                        )
                    }
                }

                // Recorded Audio Playback Bar (Android MediaPlayer with DisposableEffect cleanup)
                VoiceCaptureAudioBar(
                    audioVersionId = capture.audioDocumentVersionId,
                    audioLoading = sheet.audioLoading,
                    audioPath = sheet.audioPath,
                    audioMime = sheet.audioMime,
                    audioBytes = sheet.audioBytes,
                    audioError = sheet.audioError,
                    onLoadAudio = onLoadAudio,
                )

                // Live & Historical Transcript section
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.canvas)
                        .border(0.75.dp, colors.borderHairline, RoundedCornerShape(12.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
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
                                backgroundColor = colors.successSoft,
                                textColor = colors.successText,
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
                        sheet.transcripts.forEach { ev ->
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

                // Meeting Q&A Section
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.canvas)
                        .border(0.75.dp, colors.borderHairline, RoundedCornerShape(12.dp))
                        .padding(12.dp),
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

                    sheet.questions.forEach { q ->
                        VoiceCaptureQuestionCard(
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
}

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
    val cleanVersionId = audioVersionId?.trim().orEmpty()
    val unsupportedFormatTemplate = stringResource(R.string.memory_err_audio_format)
    val playbackErrTemplate = stringResource(R.string.memory_err_playback)

    var player by remember { mutableStateOf<MediaPlayer?>(null) }
    var prepared by remember(audioPath) { mutableStateOf(false) }
    var isPlaying by remember(audioPath) { mutableStateOf(false) }
    var durationMs by remember(audioPath) { mutableIntStateOf(0) }
    var positionMs by remember(audioPath) { mutableIntStateOf(0) }
    var playbackError by remember(audioPath) { mutableStateOf<String?>(null) }

    // Prepare MediaPlayer whenever a new cached local audio file path arrives, and
    // always release native MediaPlayer resources on path change or sheet dispose.
    DisposableEffect(audioPath) {
        if (audioPath.isNullOrBlank()) {
            onDispose { }
        } else {
            val mp = MediaPlayer()
            player = mp
            val initResult = runCatching {
                mp.setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                mp.setDataSource(audioPath)
                mp.setOnPreparedListener { readyPlayer ->
                    prepared = true
                    durationMs = readyPlayer.duration.coerceAtLeast(0)
                    positionMs = 0
                    runCatching {
                        readyPlayer.start()
                        isPlaying = true
                    }.onFailure { err ->
                        playbackError = playbackErrTemplate.format(err.localizedMessage ?: "error")
                    }
                }
                mp.setOnCompletionListener {
                    isPlaying = false
                    positionMs = durationMs
                }
                mp.setOnErrorListener { _, what, extra ->
                    isPlaying = false
                    prepared = false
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
                val msg = initResult.exceptionOrNull()?.localizedMessage.orEmpty()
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

    // Track playback position smoothly while playing.
    LaunchedEffect(isPlaying, player) {
        while (isPlaying) {
            val active = player ?: break
            val cur = runCatching { active.currentPosition }.getOrNull()
            if (cur != null) {
                positionMs = cur.coerceAtLeast(0)
            }
            delay(250L)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.canvas)
            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(12.dp))
            .padding(12.dp),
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
            Text(
                text = combinedError,
                style = TownTheme.typography.meta,
                color = colors.danger,
            )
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
            val statusText = when {
                isPlaying -> stringResource(R.string.memory_status_playing)
                positionMs > 0 && positionMs < durationMs -> stringResource(R.string.memory_status_paused)
                positionMs >= durationMs && durationMs > 0 -> stringResource(R.string.memory_status_stopped)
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
                    text = "${MemoryHelpers.formatDurationMs(positionMs.toLong())} / ${MemoryHelpers.formatDurationMs(durationMs.toLong())}",
                    style = TownTheme.typography.badge.tabular(),
                    color = colors.inkSecondary,
                )
            }

            val progress = if (durationMs > 0) (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(4.dp)
                    .clip(CircleShape)
                    .background(colors.muted),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(progress)
                        .fillMaxHeight()
                        .clip(CircleShape)
                        .background(colors.ink),
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownPrimaryButton(
                    label = stringResource(if (isPlaying) R.string.memory_pause else R.string.memory_play),
                    leadingIconRes = if (isPlaying) R.drawable.ic_town_pause else R.drawable.ic_town_play,
                    onClick = {
                        val mp = player ?: return@TownPrimaryButton
                        runCatching {
                            if (isPlaying) {
                                mp.pause()
                                isPlaying = false
                            } else {
                                if (durationMs > 0 && positionMs >= durationMs) {
                                    mp.seekTo(0)
                                    positionMs = 0
                                }
                                mp.start()
                                isPlaying = true
                            }
                        }.onFailure { err ->
                            isPlaying = false
                            playbackError = playbackErrTemplate.format(err.localizedMessage ?: "error")
                        }
                    },
                    modifier = Modifier.weight(1f),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.memory_stop_audio),
                    onClick = {
                        val mp = player ?: return@TownSecondaryButton
                        runCatching {
                            if (mp.isPlaying) mp.pause()
                            mp.seekTo(0)
                        }
                        isPlaying = false
                        positionMs = 0
                    },
                )
            }
        }
    }
}

@Composable
private fun VoiceCaptureQuestionCard(
    question: VoiceCaptureQuestionDto,
    sending: Boolean,
    onSendToTask: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
            .padding(10.dp),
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
                backgroundColor = colors.successSoft,
                textColor = colors.successText,
            )
        } else {
            TownSecondaryButton(
                label = stringResource(R.string.memory_send_to_task),
                loading = sending,
                enabled = !sending,
                onClick = onSendToTask,
            )
        }
    }
}

@Composable
private fun MemoryErrorBanner(
    message: String,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.dangerSoft)
            .border(0.75.dp, colors.danger.copy(alpha = 0.25f), RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = colors.danger,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = stringResource(R.string.wiki_dismiss),
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
            modifier = Modifier
                .clip(RoundedCornerShape(6.dp))
                .clickable(role = Role.Button, onClick = onDismiss)
                .padding(horizontal = 6.dp, vertical = 4.dp),
        )
    }
}

@Composable
private fun MemoryEmptyState(modifier: Modifier = Modifier) {
    val colors = TownTheme.colors
    Box(
        modifier = modifier.padding(32.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_waveform,
                    contentDescription = null,
                    size = 20.dp,
                    tint = colors.inkMuted,
                )
            }
            Text(
                text = stringResource(R.string.memory_empty_title),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            Text(
                text = stringResource(R.string.memory_empty_body),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )
        }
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
