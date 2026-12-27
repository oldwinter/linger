package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeNestedScroll
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.BriefingBargeInResponseDto
import dev.oldwinter.lingerx.core.BriefingChapterDto
import dev.oldwinter.lingerx.core.BriefingContextDto
import dev.oldwinter.lingerx.core.BriefingManifestDto
import dev.oldwinter.lingerx.core.BriefingPlaybackBridge
import dev.oldwinter.lingerx.core.BriefingPlaybackHelpers
import dev.oldwinter.lingerx.core.BriefingPlaybackPhase
import dev.oldwinter.lingerx.core.BriefingPlaybackPolicy
import dev.oldwinter.lingerx.core.BriefingPlaybackRuntimeState
import dev.oldwinter.lingerx.core.BriefingPlaybackService
import dev.oldwinter.lingerx.core.BriefingPrimaryControlAction
import dev.oldwinter.lingerx.core.BriefingUiState
import dev.oldwinter.lingerx.core.CompanionSurfacesController
import dev.oldwinter.lingerx.ui.components.PullToRefreshThresholdHaptic
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Compiled UI-layer transport helpers for [BriefingScreen] (E, F, G):
 * - Synchronously detach outgoing [MediaPlayer] & bump `playbackEpoch` BEFORE advancing/switching
 *   chapters so outgoing `OnCompletion` callbacks can NEVER double-skip chapters (E);
 * - Arm `autoPlayRequested = true` & `playRequestGen` SYNCHRONOUSLY BEFORE dispatching `ACTION_PLAY`
 *   or `startOrUpdate(..., autoPlay = true)` so explicit user Play after cancelled load or final
 *   chapter completion plays cleanly (F + G).
 */
internal fun handleBriefingScreenNextChapter(
    controller: CompanionSurfacesController,
    autoPlay: Boolean,
): Boolean {
    val state = controller.briefing.value
    val nextIdx = BriefingPlaybackHelpers.resolveNextChapterIndex(
        currentIndex = state.chapterIndex,
        totalChapters = state.chapters.size,
    ) ?: return false
    if (autoPlay) {
        controller.requestExplicitPlay()
    }
    BriefingPlaybackBridge.detachForChapterChangeFromUi(
        targetChapterIndex = nextIdx,
        autoPlay = autoPlay,
    )
    return controller.nextBriefingChapter(autoPlay = autoPlay)
}

internal fun handleBriefingScreenPreviousChapter(
    controller: CompanionSurfacesController,
    positionMs: Long,
    autoPlay: Boolean,
) {
    val state = controller.briefing.value
    val total = state.chapters.size
    if (total == 0) return
    val targetIdx = BriefingPlaybackHelpers.resolvePreviousChapterIndex(
        currentIndex = state.chapterIndex,
        chapterPositionMs = positionMs,
        totalChapters = total,
    )
    if (autoPlay) {
        controller.requestExplicitPlay()
    }
    if (targetIdx != state.chapterIndex) {
        BriefingPlaybackBridge.detachForChapterChangeFromUi(
            targetChapterIndex = targetIdx,
            autoPlay = autoPlay,
        )
    } else {
        BriefingPlaybackBridge.seekTo(0L)
    }
    controller.previousBriefingChapter(positionMs, autoPlay = autoPlay)
}

internal fun handleBriefingScreenSelectChapter(
    controller: CompanionSurfacesController,
    index: Int,
    autoPlay: Boolean = true,
) {
    val state = controller.briefing.value
    if (state.chapters.isEmpty()) return
    val clamped = index.coerceIn(0, state.chapters.lastIndex)
    if (autoPlay) {
        controller.requestExplicitPlay()
    }
    if (clamped != state.chapterIndex) {
        BriefingPlaybackBridge.detachForChapterChangeFromUi(
            targetChapterIndex = clamped,
            autoPlay = autoPlay,
        )
    }
    controller.selectBriefingChapter(clamped, autoPlay = autoPlay)
}

internal fun handleBriefingScreenTogglePlayPause(
    state: BriefingUiState,
    playbackRuntime: BriefingPlaybackRuntimeState,
    effectiveIsPlaying: Boolean,
    effectiveAudioLoading: Boolean,
    sameSourceActive: Boolean,
    prepared: Boolean,
    controller: CompanionSurfacesController,
    sendControlAction: (String) -> Unit,
    startOrUpdate: (
        audioPath: String,
        briefingId: String,
        briefingTitle: String,
        chapterTitle: String,
        chapterIndex: Int,
        totalChapters: Int,
        playbackRate: Float,
        autoPlay: Boolean,
        restartIfSame: Boolean,
    ) -> Boolean,
    onStartFailed: () -> Unit,
) {
    val primaryControl = BriefingPlaybackPolicy.resolveScreenPrimaryControl(
        isPlaying = effectiveIsPlaying,
        audioLoading = effectiveAudioLoading,
        autoPlayRequested = state.autoPlayRequested,
    )
    if (!primaryControl.enabled) return
    if (primaryControl.action == BriefingPrimaryControlAction.PAUSE) {
        // P2-5 + G: Tapping Pause during loading/prepare clears autoPlayRequested & bumps playRequestGen
        // immediately; when a live service is attached, dispatches ACTION_PAUSE, and when cancelling a
        // cold initial load (no service attached), exposes explicit PAUSED with serviceAttached=false & isActive=false!
        controller.setBriefingPlaying(false)
        if (playbackRuntime.isServiceActive) {
            sendControlAction(BriefingPlaybackPolicy.ACTION_PAUSE)
        } else {
            BriefingPlaybackBridge.markColdLoadPaused(
                briefingId = state.manifest?.id.orEmpty(),
                chapterIndex = state.chapterIndex,
                totalChapters = state.chapters.size,
            )
        }
        return
    }
    // G + F: Arm autoPlayRequested=true & bump playRequestGen SYNCHRONOUSLY BEFORE dispatching Play
    // or starting BriefingPlaybackService so explicit user Play after cancelled load or final
    // chapter completion immediately prepares & starts cleanly!
    controller.requestExplicitPlay()
    val path = state.audioPath
    val manifest = state.manifest
    if (!path.isNullOrBlank() && manifest != null && sameSourceActive && prepared) {
        sendControlAction(BriefingPlaybackPolicy.ACTION_PLAY)
    } else if (!path.isNullOrBlank() && manifest != null) {
        val started = startOrUpdate(
            path,
            manifest.id,
            manifest.title,
            state.currentChapter?.title.orEmpty(),
            state.chapterIndex,
            state.chapters.size.coerceAtLeast(1),
            state.playbackRate,
            true,
            true,
        )
        if (!started) {
            controller.setBriefingPlaying(false)
            onStartFailed()
        }
    } else {
        controller.loadBriefingChapterAudio(chapterIndex = state.chapterIndex, autoPlay = true)
    }
}

/**
 * Commute Briefing player screen: latest briefing context, Solo/Duo generator,
 * chapter list with active indicator, Android MediaPlayer transport (play/pause,
 * prev/next, speed), Markdown chapter summary via [TownMarkdown], and docked
 * Another Me barge-in question composer with receipt handoff.
 */
@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
fun BriefingScreen(
    controller: CompanionSurfacesController,
    onBack: () -> Unit,
    onOpenRoom: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val state by controller.briefing.collectAsState()
    val playbackRuntime by BriefingPlaybackBridge.runtime.collectAsState()
    val pullState = rememberPullToRefreshState()
    PullToRefreshThresholdHaptic(pullState)

    var bargeInDraft by remember { mutableStateOf("") }
    var localPlaybackError by remember(state.audioPath) { mutableStateOf<String?>(null) }

    val audioErrFallback = stringResource(R.string.companion_briefing_err_audio)
    val sameSourceActive = !state.audioPath.isNullOrBlank() && playbackRuntime.audioPath == state.audioPath
    val prepared = sameSourceActive && playbackRuntime.prepared
    val positionMs = if (sameSourceActive) playbackRuntime.positionMs else 0
    val durationMs = if (sameSourceActive) playbackRuntime.durationMs else 0
    val servicePlaying = sameSourceActive && playbackRuntime.snapshot.phase == BriefingPlaybackPhase.PLAYING
    val servicePreparing = sameSourceActive && playbackRuntime.snapshot.phase == BriefingPlaybackPhase.LOADING
    val effectiveIsPlaying = servicePlaying || state.isPlaying
    val effectiveAudioLoading = state.audioLoading || servicePreparing

    LaunchedEffect(Unit) {
        if (!state.loaded && !state.loading) {
            controller.loadBriefingLatest()
        }
    }

    // Track loading, chapter auto-advance, playback rate, and barge-in pause are driven by
    // LingerAppViewModel's BriefingTrackSyncCoordinator so background playback continues seamlessly
    // when BriefingScreen leaves composition and re-entering never seeks to 0 or restarts (P1-5 + P1-6).

    fun togglePlayPause() {
        haptics?.tick()
        handleBriefingScreenTogglePlayPause(
            state = state,
            playbackRuntime = playbackRuntime,
            effectiveIsPlaying = effectiveIsPlaying,
            effectiveAudioLoading = effectiveAudioLoading,
            sameSourceActive = sameSourceActive,
            prepared = prepared,
            controller = controller,
            sendControlAction = { action -> BriefingPlaybackService.sendControlAction(context, action) },
            startOrUpdate = { audioPath, briefingId, briefingTitle, chapterTitle, chapterIndex, totalChapters, playbackRate, autoPlay, restartIfSame ->
                BriefingPlaybackService.startOrUpdate(
                    context = context,
                    audioPath = audioPath,
                    briefingId = briefingId,
                    briefingTitle = briefingTitle,
                    chapterTitle = chapterTitle,
                    chapterIndex = chapterIndex,
                    totalChapters = totalChapters,
                    playbackRate = playbackRate,
                    autoPlay = autoPlay,
                    restartIfSame = restartIfSame,
                )
            },
            onStartFailed = { localPlaybackError = audioErrFallback },
        )
    }

    fun seekToPosition(targetMs: Long) {
        if (prepared) {
            BriefingPlaybackBridge.seekTo(targetMs.coerceAtLeast(0L))
        }
    }

    fun submitBargeIn() {
        val text = bargeInDraft.trim()
        if (text.isEmpty() || state.bargeInSubmitting) return
        haptics?.confirm()
        BriefingPlaybackService.sendControlAction(context, BriefingPlaybackPolicy.ACTION_PAUSE)
        controller.setBriefingPlaying(false)
        bargeInDraft = ""
        controller.submitBriefingBargeIn(text, includeAudio = false)
    }

    val manifest = state.manifest
    val currentChapter = state.currentChapter

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
    ) {
        // Header bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.canvasFlush)
                .padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.companion_back_a11y),
                onClick = {
                    haptics?.tick()
                    onBack()
                },
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = manifest?.title?.takeIf { it.isNotBlank() }
                        ?: stringResource(R.string.companion_briefing_title),
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (manifest == null) {
                    Text(
                        text = stringResource(R.string.companion_briefing_subtitle_idle),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (playbackRuntime.isServiceActive) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_stop,
                    contentDescription = stringResource(R.string.briefing_notif_action_stop),
                    onClick = {
                        haptics?.confirm()
                        BriefingPlaybackService.stop(context)
                        controller.stopBriefingPlayback()
                    },
                )
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.common_refresh),
                onClick = {
                    haptics?.tick()
                    controller.loadBriefingLatest()
                },
            )
        }
        TownHairline(color = colors.borderHairline)

        // Scrollable content with pull-to-refresh and interactive IME drag-to-dismiss
        PullToRefreshBox(
            isRefreshing = state.loading && (manifest != null || state.context != null),
            onRefresh = { controller.loadBriefingLatest() },
            state = pullState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .imeNestedScroll()
                    .verticalScroll(rememberScrollState()),
            ) {
                TownReadableContainer {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = TownTheme.adaptive.pageHorizontalPadding, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
            // Status & error banners
            if (state.hostOffline) {
                TownNoticeBanner(
                    message = stringResource(R.string.companion_briefing_host_offline),
                    isError = false,
                    isWarning = true,
                )
            } else if (!state.error.isNullOrBlank()) {
                TownNoticeBanner(
                    message = state.error.orEmpty(),
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = { controller.loadBriefingLatest() },
                )
            }

            if (state.loading && manifest == null && state.context == null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 36.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(24.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            }

            // Barge-in receipt card
            state.bargeInReceipt?.let { receipt ->
                BriefingBargeInReceiptCard(
                    receipt = receipt,
                    hasManifest = manifest != null,
                    onResume = {
                        controller.dismissBriefingReceipt()
                        togglePlayPause()
                    },
                    onOpenRoom = { roomId ->
                        if (roomId.isNotBlank()) onOpenRoom(roomId)
                    },
                    onDismiss = { controller.dismissBriefingReceipt() },
                )
            }

            if (manifest == null) {
                BriefingContextGeneratorCard(
                    context = state.context,
                    generating = state.generating,
                    onGenerateDuo = { controller.generateBriefing("duo") },
                    onGenerateSolo = { controller.generateBriefing("solo") },
                )
            } else {
                // Status pills
                FlowRow(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TownBadge(
                        label = stringResource(
                            if (manifest.style.equals("solo", ignoreCase = true)) {
                                R.string.companion_briefing_style_solo
                            } else {
                                R.string.companion_briefing_style_duo
                            },
                        ),
                    )
                    TownBadge(
                        label = stringResource(
                            if (manifest.hasSynthesizedAudio) {
                                R.string.companion_briefing_audio_ready
                            } else {
                                R.string.companion_briefing_script_only
                            },
                        ),
                        dotColor = if (manifest.hasSynthesizedAudio) colors.successDot else colors.inkSubtle,
                    )
                    TownBadge(
                        label = stringResource(
                            when {
                                state.audioLoading -> R.string.companion_briefing_status_loading
                                effectiveIsPlaying -> R.string.companion_briefing_status_playing
                                else -> R.string.companion_briefing_status_paused
                            },
                        ),
                        dotColor = when {
                            state.audioLoading -> colors.infoDot
                            effectiveIsPlaying -> colors.successDot
                            else -> colors.inkSubtle
                        },
                    )
                }

                // Active Chapter + Transport Card
                if (currentChapter != null) {
                    val effectiveDuration = when {
                        durationMs > 0 -> durationMs.toLong()
                        currentChapter.durationMs > 0L -> currentChapter.durationMs
                        else -> manifest.totalDurationMs
                    }
                    BriefingNowPlayingCard(
                        manifest = manifest,
                        chapter = currentChapter,
                        chapterIndex = state.chapterIndex,
                        totalChapters = state.chapters.size,
                        positionMs = positionMs.toLong(),
                        durationMs = effectiveDuration,
                        isPlaying = effectiveIsPlaying,
                        audioLoading = effectiveAudioLoading,
                        autoPlayRequested = state.autoPlayRequested,
                        playbackRate = state.playbackRate,
                        audioError = state.audioError ?: localPlaybackError ?: playbackRuntime.errorMessage,
                        canSeek = prepared && !state.audioPath.isNullOrBlank(),
                        onSeekTo = { targetMs -> seekToPosition(targetMs) },
                        onRetryAudio = {
                            localPlaybackError = null
                            controller.loadBriefingChapterAudio(chapterIndex = state.chapterIndex, autoPlay = true)
                        },
                        onPrevious = {
                            haptics?.tick()
                            handleBriefingScreenPreviousChapter(
                                controller = controller,
                                positionMs = positionMs.toLong(),
                                autoPlay = effectiveIsPlaying || (effectiveAudioLoading && state.autoPlayRequested),
                            )
                        },
                        onTogglePlayPause = { togglePlayPause() },
                        onNext = {
                            haptics?.tick()
                            handleBriefingScreenNextChapter(
                                controller = controller,
                                autoPlay = effectiveIsPlaying || (effectiveAudioLoading && state.autoPlayRequested),
                            )
                        },
                        onCycleSpeed = {
                            haptics?.tick()
                            controller.cycleBriefingPlaybackRate()
                        },
                    )
                }

                // Chapters list
                if (state.chapters.isNotEmpty()) {
                    Text(
                        text = stringResource(R.string.companion_briefing_chapters_heading, state.chapters.size),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.surface)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card),
                    ) {
                        state.chapters.forEachIndexed { idx, ch ->
                            if (idx > 0) TownHairline(startInset = 52.dp)
                            BriefingChapterRow(
                                chapter = ch,
                                index = idx,
                                active = idx == state.chapterIndex,
                                isPlaying = idx == state.chapterIndex && effectiveIsPlaying,
                                onClick = {
                                    haptics?.tick()
                                    handleBriefingScreenSelectChapter(controller = controller, index = idx, autoPlay = true)
                                },
                            )
                        }
                    }
                }

                // Regenerate section
                Text(
                    text = stringResource(R.string.companion_briefing_regenerate_heading),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(top = 4.dp),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownSecondaryButton(
                        label = if (state.generating) {
                            stringResource(R.string.companion_briefing_generating)
                        } else {
                            stringResource(R.string.companion_briefing_generate_duo)
                        },
                        loading = state.generating,
                        enabled = !state.generating,
                        leadingIconRes = R.drawable.ic_town_sparkles,
                        onClick = { controller.generateBriefing("duo") },
                        modifier = Modifier.weight(1f),
                    )
                    TownSecondaryButton(
                        label = stringResource(R.string.companion_briefing_generate_solo),
                        enabled = !state.generating,
                        onClick = { controller.generateBriefing("solo") },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
                    }
                }
            }
        }

        // Bottom Barge-In Composer Dock
        TownHairline(color = colors.borderHairline)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.surface),
        ) {
            TownReadableContainer {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
            if (!state.bargeInError.isNullOrBlank()) {
                Text(
                    text = state.bargeInError.orEmpty(),
                    style = TownTheme.typography.badge,
                    color = colors.danger,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownTextField(
                    value = bargeInDraft,
                    onValueChange = { bargeInDraft = it },
                    placeholder = stringResource(R.string.companion_briefing_barge_placeholder),
                    singleLine = true,
                    enabled = !state.bargeInSubmitting,
                    showClearButton = false,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { submitBargeIn() }),
                    modifier = Modifier.weight(1f),
                )
                val canSend = bargeInDraft.isNotBlank() && !state.bargeInSubmitting
                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .background(if (canSend) colors.ink else colors.muted)
                        .clickable(
                            enabled = canSend,
                            role = Role.Button,
                            onClick = { submitBargeIn() },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    if (state.bargeInSubmitting) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 1.8.dp,
                            color = colors.ink,
                        )
                    } else {
                        TownIcon(
                            resId = R.drawable.ic_town_send_up,
                            contentDescription = stringResource(R.string.companion_briefing_barge_send_a11y),
                            size = 18.dp,
                            tint = if (canSend) colors.onPrimary else colors.inkSubtle,
                        )
                    }
                }
            }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BriefingContextGeneratorCard(
    context: BriefingContextDto?,
    generating: Boolean,
    onGenerateDuo: () -> Unit,
    onGenerateSolo: () -> Unit,
) {
    val colors = TownTheme.colors
    val counts = context?.counts
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_waveform,
                    contentDescription = null,
                    size = 18.dp,
                    tint = colors.ink,
                )
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = stringResource(R.string.companion_briefing_context_title),
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                )
                val subtitle = if (!context?.dateLabel.isNullOrBlank()) {
                    stringResource(R.string.companion_briefing_context_date, context?.dateLabel.orEmpty())
                } else {
                    stringResource(R.string.companion_briefing_subtitle_idle)
                }
                Text(
                    text = subtitle,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            }
        }

        if (counts != null) {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TownBadge(label = stringResource(R.string.companion_briefing_count_away, counts.awayRecap), dotColor = colors.ink)
                TownBadge(label = stringResource(R.string.companion_briefing_count_calendar, counts.calendarEvents), dotColor = colors.infoDot)
                TownBadge(label = stringResource(R.string.companion_briefing_count_followups, counts.meetingFollowUps), dotColor = colors.warn)
                TownBadge(label = stringResource(R.string.companion_briefing_count_notes, counts.pocketNotes))
                TownBadge(label = stringResource(R.string.companion_briefing_count_highlights, counts.highlights), dotColor = colors.successDot)
            }
        }

        TownPrimaryButton(
            label = if (generating) {
                stringResource(R.string.companion_briefing_generating)
            } else {
                stringResource(R.string.companion_briefing_generate_duo)
            },
            loading = generating,
            enabled = !generating,
            leadingIconRes = R.drawable.ic_town_sparkles,
            onClick = onGenerateDuo,
            modifier = Modifier.fillMaxWidth(),
        )
        TownSecondaryButton(
            label = stringResource(R.string.companion_briefing_generate_solo),
            enabled = !generating,
            onClick = onGenerateSolo,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun BriefingNowPlayingCard(
    manifest: BriefingManifestDto,
    chapter: BriefingChapterDto,
    chapterIndex: Int,
    totalChapters: Int,
    positionMs: Long,
    durationMs: Long,
    isPlaying: Boolean,
    audioLoading: Boolean,
    autoPlayRequested: Boolean,
    playbackRate: Float,
    audioError: String?,
    canSeek: Boolean,
    onSeekTo: (Long) -> Unit,
    onRetryAudio: () -> Unit,
    onPrevious: () -> Unit,
    onTogglePlayPause: () -> Unit,
    onNext: () -> Unit,
    onCycleSpeed: () -> Unit,
) {
    val colors = TownTheme.colors
    val hasAudio = manifest.hasSynthesizedAudio
    val roleLabel = speakerRoleLabel(chapter.speakerRole)
    val rateText = BriefingPlaybackHelpers.formatPlaybackRate(playbackRate)
    val speedA11y = stringResource(R.string.companion_briefing_speed_a11y, rateText)
    val markdownSummary = remember(manifest.id, chapterIndex, chapter.text) {
        BriefingPlaybackHelpers.buildChapterSummaryMarkdown(manifest, chapterIndex)
    }

    var isScrubbing by remember(manifest.id, chapterIndex) { mutableStateOf(false) }
    var scrubFraction by remember(manifest.id, chapterIndex) { mutableFloatStateOf(0f) }
    val liveFraction = if (durationMs > 0L) (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f
    val sliderFraction = if (isScrubbing) scrubFraction else liveFraction
    val displayPositionMs = if (isScrubbing && durationMs > 0L) {
        (scrubFraction * durationMs).toLong().coerceIn(0L, durationMs)
    } else {
        positionMs
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = stringResource(R.string.companion_briefing_chapter_counter, chapterIndex + 1, totalChapters.coerceAtLeast(1)),
                    style = TownTheme.typography.eyebrow.tabular(),
                    color = colors.inkMuted,
                )
                Text(
                    text = chapter.title.ifBlank { manifest.title },
                    style = TownTheme.typography.cardTitle.copy(fontSize = 16.5.sp),
                    color = colors.ink,
                )
            }
            TownBadge(
                label = chapter.speaker.ifBlank { roleLabel },
                dotColor = when (chapter.speakerRole) {
                    "co_host" -> colors.infoDot
                    "another_me" -> colors.successDot
                    else -> colors.ink
                },
            )
        }

        if (markdownSummary.isNotBlank()) {
            TownMarkdown(
                markdown = markdownSummary,
                style = TownMarkdownDefaults.peer().copy(surface = colors.surface),
            )
        }

        if (!hasAudio) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(TownTheme.shapes.control)
                    .background(colors.muted)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_subtitles,
                    contentDescription = null,
                    size = 16.dp,
                    tint = colors.inkMuted,
                )
                Text(
                    text = stringResource(R.string.companion_briefing_script_only_notice),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.weight(1f),
                )
            }
        } else {
            if (!audioError.isNullOrBlank()) {
                TownNoticeBanner(
                    message = audioError,
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = onRetryAudio,
                )
            }

            // Interactive scrubbable slider & tabular clock
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Slider(
                    value = sliderFraction,
                    onValueChange = { next ->
                        isScrubbing = true
                        scrubFraction = next.coerceIn(0f, 1f)
                    },
                    onValueChangeFinished = {
                        val target = if (durationMs > 0L) (scrubFraction * durationMs).toLong() else 0L
                        isScrubbing = false
                        onSeekTo(target)
                    },
                    enabled = canSeek && durationMs > 0L,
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
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = BriefingPlaybackHelpers.formatDurationClock(displayPositionMs),
                        style = TownTheme.typography.badge.tabular(),
                        color = if (isScrubbing) colors.ink else colors.inkMuted,
                    )
                    // 44dp accessible hit zone wrapping a crisp 28dp playback speed pill
                    Box(
                        modifier = Modifier
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clip(TownTheme.shapes.pill)
                            .semantics { contentDescription = speedA11y }
                            .clickable(role = Role.Button, onClick = onCycleSpeed),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .height(28.dp)
                                .clip(TownTheme.shapes.pill)
                                .background(colors.muted)
                                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.pill)
                                .padding(horizontal = 11.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = rateText,
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                                color = colors.ink,
                            )
                        }
                    }
                    Text(
                        text = BriefingPlaybackHelpers.formatDurationClock(durationMs),
                        style = TownTheme.typography.badge.tabular(),
                        color = colors.inkMuted,
                    )
                }
            }

            // Transport controls (Prev / -15s / Play-Pause / +15s / Next)
            val transportHaptics = TownTheme.haptics
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceEvenly,
            ) {
                val canPrev = chapterIndex > 0 || positionMs > 0L
                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .clickable(enabled = canPrev, role = Role.Button, onClick = onPrevious),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(colors.muted),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_skip_prev,
                            contentDescription = stringResource(R.string.companion_briefing_prev_a11y),
                            size = 18.dp,
                            tint = if (canPrev) colors.ink else colors.inkSubtle,
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .clickable(
                            enabled = canSeek && positionMs > 0L,
                            role = Role.Button,
                            onClick = {
                                transportHaptics?.tick()
                                onSeekTo((positionMs - 15_000L).coerceAtLeast(0L))
                            },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_rewind_15,
                        contentDescription = stringResource(R.string.companion_briefing_rewind_15_a11y),
                        size = 20.dp,
                        tint = if (canSeek && positionMs > 0L) colors.ink else colors.inkSubtle,
                    )
                }

                val primaryControl = BriefingPlaybackPolicy.resolveScreenPrimaryControl(
                    isPlaying = isPlaying,
                    audioLoading = audioLoading,
                    autoPlayRequested = autoPlayRequested,
                )
                val showPauseAction =
                    primaryControl.action == dev.oldwinter.lingerx.core.BriefingPrimaryControlAction.PAUSE
                Box(
                    modifier = Modifier
                        .size(54.dp)
                        .clip(CircleShape)
                        .background(colors.ink)
                        .clickable(
                            enabled = primaryControl.enabled,
                            role = Role.Button,
                            onClick = onTogglePlayPause,
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    if (primaryControl.showSpinner) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(if (showPauseAction) 42.dp else 20.dp),
                            strokeWidth = 2.dp,
                            color = colors.onPrimary.copy(alpha = if (showPauseAction) 0.55f else 1f),
                        )
                    }
                    if (!primaryControl.showSpinner || showPauseAction) {
                        TownIcon(
                            resId = if (showPauseAction) R.drawable.ic_town_pause else R.drawable.ic_town_play,
                            contentDescription = stringResource(
                                if (showPauseAction) R.string.companion_briefing_pause_a11y else R.string.companion_briefing_play_a11y,
                            ),
                            size = if (primaryControl.showSpinner) 18.dp else 22.dp,
                            tint = colors.onPrimary,
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .clickable(
                            enabled = canSeek && durationMs > 0L,
                            role = Role.Button,
                            onClick = {
                                transportHaptics?.tick()
                                onSeekTo((positionMs + 15_000L).coerceAtMost(durationMs))
                            },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_forward_15,
                        contentDescription = stringResource(R.string.companion_briefing_forward_15_a11y),
                        size = 20.dp,
                        tint = if (canSeek && durationMs > 0L) colors.ink else colors.inkSubtle,
                    )
                }

                val canNext = chapterIndex < totalChapters - 1
                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .clickable(enabled = canNext, role = Role.Button, onClick = onNext),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(colors.muted),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_skip_next,
                            contentDescription = stringResource(R.string.companion_briefing_next_a11y),
                            size = 18.dp,
                            tint = if (canNext) colors.ink else colors.inkSubtle,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun BriefingChapterRow(
    chapter: BriefingChapterDto,
    index: Int,
    active: Boolean,
    isPlaying: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .background(if (active) colors.muted else colors.surface)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(28.dp)
                .clip(CircleShape)
                .background(if (active) colors.ink else colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            if (isPlaying) {
                TownIcon(
                    resId = R.drawable.ic_town_waveform,
                    contentDescription = null,
                    size = 14.dp,
                    tint = colors.onPrimary,
                )
            } else {
                Text(
                    text = (index + 1).toString(),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                    color = if (active) colors.onPrimary else colors.inkMuted,
                )
            }
        }

        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = chapter.title,
                style = TownTheme.typography.rowTitle.copy(
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                    fontSize = 14.5.sp,
                ),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = chapter.speaker.ifBlank { speakerRoleLabel(chapter.speakerRole) },
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Text(
            text = BriefingPlaybackHelpers.formatDurationClock(chapter.durationMs),
            style = TownTheme.typography.badge.tabular(),
            color = if (active) colors.ink else colors.inkMuted,
        )
    }
}

@Composable
private fun BriefingBargeInReceiptCard(
    receipt: BriefingBargeInResponseDto,
    hasManifest: Boolean,
    onResume: () -> Unit,
    onOpenRoom: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            TownBadge(
                label = stringResource(R.string.companion_briefing_barge_title),
                dotColor = colors.successDot,
            )
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_close,
                contentDescription = stringResource(R.string.companion_briefing_barge_dismiss),
                onClick = onDismiss,
                iconSize = 15.dp,
            )
        }

        if (receipt.acknowledgementText.isNotBlank()) {
            TownMarkdown(
                markdown = receipt.acknowledgementText,
                style = TownMarkdownDefaults.peer().copy(surface = colors.surface),
            )
        }

        if (receipt.utterance.isNotBlank()) {
            Text(
                text = receipt.utterance,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (receipt.roomId.isNotBlank()) {
                TownSecondaryButton(
                    label = stringResource(R.string.companion_briefing_barge_open_room),
                    onClick = { onOpenRoom(receipt.roomId) },
                    leadingIconRes = R.drawable.ic_town_rooms,
                    modifier = Modifier.weight(1f),
                )
            }
            if (hasManifest) {
                TownPrimaryButton(
                    label = stringResource(R.string.companion_briefing_barge_resume),
                    onClick = onResume,
                    leadingIconRes = R.drawable.ic_town_play,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}


@Composable
private fun speakerRoleLabel(role: String): String = when (role) {
    "co_host" -> stringResource(R.string.companion_briefing_speaker_co_host)
    "another_me" -> stringResource(R.string.companion_briefing_speaker_another_me)
    else -> stringResource(R.string.companion_briefing_speaker_host)
}

@Composable
internal fun CompanionEntryRow(
    @androidx.annotation.DrawableRes iconRes: Int,
    title: String,
    subtitle: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownIcon(
            resId = iconRes,
            contentDescription = null,
            size = 18.dp,
            tint = colors.ink,
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = title,
                style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 15.dp,
            tint = colors.inkSubtle,
        )
    }
}
