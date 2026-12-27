package dev.oldwinter.lingerx.ui.screens

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.ActivityCompat
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PreviewVoiceMediaController
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.VoiceLiveState
import dev.oldwinter.lingerx.core.VoiceMediaController
import dev.oldwinter.lingerx.core.VoicePackPhase
import dev.oldwinter.lingerx.core.VoicePackUiState
import dev.oldwinter.lingerx.core.VoicePreparedSessionDto
import dev.oldwinter.lingerx.core.VoiceSessionPhase
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.VoicePackActions
import dev.oldwinter.lingerx.ui.components.VoicePackSetupCard
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.TownVerticalHairline
import dev.oldwinter.lingerx.ui.theme.DisplayPostureState
import dev.oldwinter.lingerx.ui.theme.LocalDisplayPosture
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin

/**
 * Locked Hybrid v2 Live Voice screen (Arm A + Arm B):
 * Agent portrait over warm Town Paper canvas, 3 whisper-thin warm concentric Canvas
 * rings, fine botanical lake-green hairline waveform driven by real WebRTC audio energy,
 * 21sp editorial live captions (real LiveKit data-channel transcript or localized demo copy),
 * runtime RECORD_AUDIO permission & policy/error recovery, minimize-without-hangup chrome,
 * and a balanced Android 15 floating call dock with symmetric 4-column micro-labels and haptics.
 */
@Composable
fun VoiceScreen(
    roomName: String,
    agentId: String,
    agentName: String,
    agentAvatar: ResolvedAvatarDto?,
    preparedSession: VoicePreparedSessionDto?,
    mediaController: VoiceMediaController,
    onMinimize: () -> Unit,
    onSwitchToKeyboard: () -> Unit,
    onEndCall: () -> Unit,
    modifier: Modifier = Modifier,
    attempt: Long = 0,
    previewMode: Boolean = false,
    onRetry: () -> Unit = {},
    voicePackState: VoicePackUiState = VoicePackUiState(),
    voicePackActions: VoicePackActions = VoicePackActions(),
    flipMutedHint: Boolean = false,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val posture = LocalDisplayPosture.current
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val liveState by mediaController.state.collectAsState()

    // Pause the 10 Hz audio-level meter when VoiceScreen leaves foreground or is minimized.
    DisposableEffect(lifecycleOwner, mediaController) {
        val initiallyResumed = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        mediaController.setMeterActive(initiallyResumed)
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> mediaController.setMeterActive(true)
                Lifecycle.Event.ON_PAUSE -> mediaController.setMeterActive(false)
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            mediaController.setMeterActive(false)
        }
    }

    // The launcher belongs to one preparation. An old permission result must
    // never start (or deny) another call, even when a session ID is reused.
    val micPermissionLauncher = key(attempt, preparedSession) {
        rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (preparedSession != null) mediaController.onMicrophonePermissionResult(
                preparedSession, granted, !granted && !shouldShowMicPermissionRationale(context),
            )
        }
    }
    LaunchedEffect(liveState.phase, attempt, preparedSession) {
        if (liveState.phase == VoiceSessionPhase.PERMISSION_REQUIRED && preparedSession != null) {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    val safeSeconds = liveState.elapsedSeconds.coerceAtLeast(0)
    val timerText = String.format(Locale.US, "%02d:%02d", safeSeconds / 60, safeSeconds % 60)

    val isDemo = liveState.isDemo && liveState.phase == VoiceSessionPhase.CONNECTED
    val needsVoicePack = !previewMode && !isDemo && preparedSession?.demo != true && !voicePackState.isReady
    var sawNeedsVoicePack by remember { mutableStateOf(needsVoicePack) }
    LaunchedEffect(needsVoicePack) {
        if (needsVoicePack) {
            sawNeedsVoicePack = true
        } else if (sawNeedsVoicePack && preparedSession == null) {
            sawNeedsVoicePack = false
            voicePackActions.onReady()
        }
    }

    val manualStart = !needsVoicePack && !previewMode && preparedSession == null &&
        liveState.phase == VoiceSessionPhase.IDLE
    val statusText = when {
        needsVoicePack -> when (voicePackState.phase) {
            VoicePackPhase.RESOLVING, VoicePackPhase.DOWNLOADING ->
                stringResource(R.string.voice_pack_status_downloading)
            VoicePackPhase.VERIFYING ->
                stringResource(R.string.voice_pack_status_verifying)
            VoicePackPhase.INSTALLING ->
                stringResource(R.string.voice_pack_status_installing)
            VoicePackPhase.REMOVING ->
                stringResource(R.string.voice_pack_status_removing)
            else ->
                stringResource(R.string.voice_pack_status_needed)
        }
        liveState.phase == VoiceSessionPhase.PREPARING || liveState.phase == VoiceSessionPhase.CONNECTING ->
            stringResource(R.string.voice_live_status_connecting)
        liveState.phase == VoiceSessionPhase.RECONNECTING ->
            stringResource(R.string.voice_live_status_reconnecting)
        liveState.phase == VoiceSessionPhase.PERMISSION_REQUIRED || liveState.phase == VoiceSessionPhase.PERMISSION_DENIED ->
            stringResource(R.string.voice_live_status_permission)
        liveState.phase == VoiceSessionPhase.POLICY_BLOCKED ->
            stringResource(R.string.voice_live_status_policy_blocked)
        liveState.phase == VoiceSessionPhase.ERROR ->
            stringResource(R.string.voice_live_status_error)
        liveState.phase == VoiceSessionPhase.CONNECTED -> when {
            liveState.muted && flipMutedHint -> stringResource(R.string.voice_flip_muted_status)
            liveState.muted -> stringResource(R.string.voice_status_muted)
            liveState.agentSpeaking -> stringResource(R.string.voice_status_speaking)
            liveState.localSpeaking -> stringResource(R.string.voice_live_status_you_speaking)
            else -> stringResource(R.string.voice_status_listening)
        }
        else -> when {
            liveState.muted -> stringResource(R.string.voice_status_muted)
            isDemo && liveState.agentSpeaking -> stringResource(R.string.voice_status_speaking)
            isDemo -> stringResource(R.string.voice_status_listening)
            else -> stringResource(R.string.voice_live_status_connecting)
        }
    }

    val statusDotColor = when {
        needsVoicePack -> if (voicePackState.phase == VoicePackPhase.ERROR) colors.dangerDot else colors.warn
        liveState.phase == VoiceSessionPhase.ERROR || liveState.phase == VoiceSessionPhase.PERMISSION_DENIED -> colors.dangerDot
        liveState.phase == VoiceSessionPhase.RECONNECTING ||
            liveState.phase == VoiceSessionPhase.POLICY_BLOCKED ||
            liveState.phase == VoiceSessionPhase.PERMISSION_REQUIRED ||
            liveState.phase == VoiceSessionPhase.PREPARING ||
            liveState.phase == VoiceSessionPhase.CONNECTING -> colors.warn
        else -> if (liveState.muted) colors.dangerDot else colors.successDot
    }

    val statusTextColor = when {
        needsVoicePack -> if (voicePackState.phase == VoicePackPhase.ERROR) colors.danger else colors.warnText
        liveState.phase == VoiceSessionPhase.ERROR ||
            liveState.phase == VoiceSessionPhase.PERMISSION_DENIED ||
            liveState.muted -> colors.danger
        liveState.phase == VoiceSessionPhase.RECONNECTING ||
            liveState.phase == VoiceSessionPhase.POLICY_BLOCKED ||
            liveState.phase == VoiceSessionPhase.PERMISSION_REQUIRED -> colors.warnText
        else -> colors.inkMuted
    }

    val interruptedSuffix = stringResource(R.string.voice_live_interrupted_suffix)
    val userCaptionRes = when (liveState.demoCaptionStep % VoiceLiveState.DEMO_CAPTION_COUNT) {
        1 -> R.string.voice_demo_user_caption_2
        2 -> R.string.voice_demo_user_caption_3
        else -> R.string.voice_demo_user_caption
    }
    val agentCaptionRes = when (liveState.demoCaptionStep % VoiceLiveState.DEMO_CAPTION_COUNT) {
        1 -> R.string.voice_demo_agent_caption_2
        2 -> R.string.voice_demo_agent_caption_3
        else -> R.string.voice_demo_agent_caption
    }
    val userCaption = if (isDemo) {
        stringResource(userCaptionRes)
    } else {
        liveState.previousUserUtterance
    }
    val agentCaption = if (isDemo) {
        stringResource(agentCaptionRes)
    } else {
        val raw = liveState.activeAgentCaption
        if (raw.isNotBlank() && liveState.agentReplyInterrupted) {
            "$raw $interruptedSuffix"
        } else {
            raw
        }
    }

    val effectiveEnergyTarget = when {
        liveState.muted -> 0f
        liveState.phase != VoiceSessionPhase.CONNECTED -> 0f
        isDemo -> if (liveState.agentSpeaking) 0.55f else 0.12f
        else -> liveState.audioLevel.coerceIn(0f, 1f)
    }
    val animatedEnergy by animateFloatAsState(
        targetValue = effectiveEnergyTarget,
        animationSpec = tween(durationMillis = 120, easing = FastOutSlowInEasing),
        label = "voice_audio_energy",
    )
    val waveformActive = (liveState.connected || isDemo) &&
        !liveState.muted &&
        (liveState.agentSpeaking || liveState.localSpeaking || animatedEnergy > 0.04f)

    val reduceMotion = TownTheme.powerState.reduceMotion
    val phase = if (!reduceMotion && waveformActive) {
        val ringPulse = rememberInfiniteTransition(label = "voice_pulse")
        ringPulse.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 2200, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "ring_phase",
        ).value
    } else {
        0f
    }

    val topChrome: @Composable () -> Unit = {
        // Minimal top chrome: minimize chevron, room + tabular timer pill, switch-to-chat button
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = if (adaptive.isMediumOrExpanded) 14.dp else 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_chevron_down,
                contentDescription = stringResource(R.string.voice_minimize_a11y),
                onClick = {
                    haptics?.tick()
                    onMinimize()
                },
                containerColor = colors.muted,
            )

            Row(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .padding(horizontal = 8.dp)
                    .clip(CircleShape)
                    .background(colors.muted)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                if (!manualStart) Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(statusDotColor),
                )
                Text(
                    text = roomName,
                    style = TownTheme.typography.badge,
                    color = colors.inkSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (!manualStart) Text(
                    text = timerText,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                )
            }

            TownCompactIconButton(
                iconRes = R.drawable.ic_town_keyboard,
                contentDescription = stringResource(R.string.voice_keyboard_a11y),
                onClick = {
                    haptics?.tick()
                    onSwitchToKeyboard()
                },
                containerColor = colors.muted,
            )
        }
    }

    val medallionStage: @Composable (Dp) -> Unit = { ringDiameter ->
        val avatarSize = (ringDiameter * 0.44f).coerceIn(60.dp, 108.dp)
        val avatarCorner = avatarSize * 0.25f
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(if (ringDiameter < 170.dp) 10.dp else 16.dp),
        ) {
            Box(
                modifier = Modifier.size(ringDiameter),
                contentAlignment = Alignment.Center,
            ) {
                val outerRingColor = when {
                    liveState.phase == VoiceSessionPhase.ERROR ||
                        liveState.phase == VoiceSessionPhase.PERMISSION_DENIED ||
                        liveState.muted -> colors.dangerDot.copy(alpha = 0.24f)
                    liveState.phase == VoiceSessionPhase.RECONNECTING ||
                        liveState.phase == VoiceSessionPhase.POLICY_BLOCKED ||
                        liveState.phase == VoiceSessionPhase.PERMISSION_REQUIRED -> colors.warn.copy(alpha = 0.26f)
                    waveformActive -> colors.ok.copy(alpha = 0.28f + 0.16f * animatedEnergy)
                    else -> colors.borderHairline
                }
                val baseRingColor = colors.borderHairline

                Canvas(modifier = Modifier.fillMaxSize()) {
                    val center = Offset(size.width / 2f, size.height / 2f)
                    val energyBoost = if (waveformActive) {
                        0.02f * phase + 0.06f * animatedEnergy
                    } else {
                        0f
                    }
                    val scale = 1f + energyBoost
                    val maxRadius = size.minDimension * 0.48f
                    val radii = listOf(maxRadius * 0.62f, maxRadius * 0.81f, maxRadius)
                    radii.forEachIndexed { idx, r ->
                        val strokeAlpha = when (idx) {
                            0 -> 0.90f
                            1 -> 0.65f
                            else -> 0.40f
                        }
                        drawCircle(
                            color = (if (idx == 0) outerRingColor else baseRingColor).copy(alpha = strokeAlpha),
                            radius = r * scale,
                            center = center,
                            style = Stroke(width = 1.dp.toPx()),
                        )
                    }
                }

                TownAgentAvatar(
                    resolved = agentAvatar,
                    fallbackSeed = agentId.ifBlank { "act_scout" },
                    contentDescription = agentName,
                    size = avatarSize,
                    cornerRadius = avatarCorner,
                )
            }

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = agentName,
                        style = TownTheme.typography.cardTitle,
                        color = colors.ink,
                    )
                    if (!manualStart) Text(
                        text = "· $statusText",
                        style = TownTheme.typography.meta,
                        color = statusTextColor,
                    )
                }

                // 19 fine 2dp vertical acoustic lines driven by real WebRTC audio energy
                if (!manualStart) AcousticWaveformStrip(
                    active = waveformActive,
                    phase = phase,
                    energy = animatedEnergy,
                    barColor = when {
                        liveState.muted || liveState.phase == VoiceSessionPhase.ERROR -> colors.inkSubtle
                        liveState.phase == VoiceSessionPhase.RECONNECTING -> colors.warn
                        else -> colors.ok
                    },
                    modifier = Modifier
                        .width(176.dp)
                        .height(26.dp),
                )
            }
        }
    }

    val captionsOrRecovery: @Composable (Modifier, Boolean) -> Unit = { contentMod, enlarged ->
        val liveCaptionStyle = if (enlarged) {
            TownTheme.typography.voiceCaptionLive.copy(fontSize = 23.sp, lineHeight = 32.sp)
        } else {
            TownTheme.typography.voiceCaptionLive
        }
        Box(
            modifier = contentMod,
            contentAlignment = if (enlarged) Alignment.CenterStart else Alignment.BottomStart,
        ) {
            if (needsVoicePack) {
                VoicePackSetupCard(
                    state = voicePackState,
                    actions = voicePackActions,
                    onSwitchToChat = onSwitchToKeyboard,
                )
            } else if (manualStart) {
                VoiceRecoveryCard(
                    iconRes = R.drawable.ic_town_mic_off,
                    accentColor = colors.inkMuted,
                    title = stringResource(R.string.bot_voice_ready),
                    body = stringResource(R.string.bot_voice_ready_body),
                    primaryLabel = stringResource(R.string.bot_voice_start),
                    onPrimary = onRetry,
                    secondaryLabel = stringResource(R.string.voice_live_switch_to_chat),
                    onSecondary = onSwitchToKeyboard,
                )
            } else when (liveState.phase) {
                VoiceSessionPhase.PERMISSION_REQUIRED, VoiceSessionPhase.PERMISSION_DENIED -> {
                    val denied = liveState.phase == VoiceSessionPhase.PERMISSION_DENIED
                    val permanentlyDenied = denied && liveState.micPermanentlyDenied
                    VoiceRecoveryCard(
                        iconRes = R.drawable.ic_town_mic_off,
                        accentColor = if (denied) colors.danger else colors.warnText,
                        title = stringResource(
                            if (denied) R.string.voice_live_perm_denied_title else R.string.voice_live_perm_title,
                        ),
                        body = stringResource(
                            when {
                                permanentlyDenied -> R.string.voice_live_perm_permanently_denied_body
                                denied -> R.string.voice_live_perm_denied_body
                                else -> R.string.voice_live_perm_body
                            },
                        ),
                        primaryLabel = stringResource(
                            when {
                                permanentlyDenied -> R.string.voice_live_perm_open_settings
                                denied -> R.string.common_retry
                                else -> R.string.voice_live_perm_allow
                            },
                        ),
                        onPrimary = {
                            if (permanentlyDenied) {
                                openAppSystemSettings(context)
                            } else if (denied) {
                                onRetry()
                            } else {
                                micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                            }
                        },
                        secondaryLabel = when {
                            permanentlyDenied -> stringResource(R.string.voice_live_switch_to_chat)
                            denied -> stringResource(R.string.voice_live_perm_open_settings)
                            else -> null
                        },
                        onSecondary = when {
                            permanentlyDenied -> onSwitchToKeyboard
                            denied -> ({ openAppSystemSettings(context) })
                            else -> null
                        },
                    )
                }

                VoiceSessionPhase.POLICY_BLOCKED -> {
                    VoiceRecoveryCard(
                        iconRes = R.drawable.ic_town_shield,
                        accentColor = colors.warnText,
                        title = stringResource(R.string.voice_live_policy_title),
                        body = stringResource(voicePolicyReasonRes(liveState.policyReason)),
                        primaryLabel = stringResource(R.string.voice_live_switch_to_chat),
                        onPrimary = onSwitchToKeyboard,
                        secondaryLabel = stringResource(R.string.common_retry),
                        onSecondary = onRetry,
                    )
                }

                VoiceSessionPhase.ERROR -> {
                    val baseErr = stringResource(voiceErrorMessageRes(liveState.errorCode))
                    val detail = liveState.errorMessage?.trim().orEmpty()
                    val fullBody = if (detail.isNotEmpty() && !baseErr.contains(detail, ignoreCase = true)) {
                        "$baseErr\n$detail"
                    } else {
                        baseErr
                    }
                    VoiceRecoveryCard(
                        iconRes = R.drawable.ic_town_alert,
                        accentColor = colors.danger,
                        title = stringResource(R.string.voice_live_err_title),
                        body = fullBody,
                        primaryLabel = stringResource(R.string.common_retry),
                        onPrimary = onRetry,
                        secondaryLabel = stringResource(R.string.voice_live_switch_to_chat),
                        onSecondary = onSwitchToKeyboard,
                    )
                }

                VoiceSessionPhase.PREPARING, VoiceSessionPhase.CONNECTING -> {
                    Text(
                        text = stringResource(R.string.voice_live_captions_connecting),
                        style = TownTheme.typography.voiceCaptionPrev,
                        color = colors.inkMuted,
                    )
                }

                VoiceSessionPhase.RECONNECTING -> {
                    Text(
                        text = stringResource(R.string.voice_live_captions_reconnecting),
                        style = TownTheme.typography.voiceCaptionPrev,
                        color = colors.warnText,
                    )
                }

                VoiceSessionPhase.CONNECTED, VoiceSessionPhase.IDLE -> {
                    androidx.compose.animation.AnimatedVisibility(visible = liveState.captionsVisible) {
                        AnimatedContent(
                            targetState = userCaption to agentCaption,
                            transitionSpec = {
                                fadeIn(tween(220)) togetherWith fadeOut(tween(160))
                            },
                            label = "voice_live_captions",
                        ) { (prevUser, activeAgent) ->
                            if (prevUser.isBlank() && activeAgent.isBlank() && !isDemo) {
                                Text(
                                    text = stringResource(R.string.voice_live_captions_waiting),
                                    style = TownTheme.typography.voiceCaptionPrev,
                                    color = colors.inkMuted,
                                )
                            } else {
                                val captionScroll = rememberScrollState()
                                LaunchedEffect(prevUser, activeAgent) {
                                    captionScroll.animateScrollTo(captionScroll.maxValue)
                                }
                                Column(
                                    modifier = Modifier
                                        .widthIn(max = 520.dp)
                                        .verticalScroll(captionScroll),
                                    verticalArrangement = Arrangement.spacedBy(16.dp),
                                ) {
                                    if (prevUser.isNotBlank()) {
                                        Text(
                                            text = prevUser,
                                            style = TownTheme.typography.voiceCaptionPrev,
                                            color = colors.ink,
                                            modifier = Modifier.alpha(0.50f),
                                        )
                                    }
                                    if (activeAgent.isNotBlank()) {
                                        Text(
                                            text = activeAgent,
                                            style = liveCaptionStyle,
                                            color = colors.ink,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    val controlsEnabled = !needsVoicePack && liveState.phase == VoiceSessionPhase.CONNECTED

    val callDock: @Composable (Modifier) -> Unit = { dockMod ->
        Box(
            modifier = dockMod.fillMaxWidth(),
            contentAlignment = Alignment.Center,
        ) {
            if (!manualStart) VoiceCallDock(
                muted = liveState.muted,
                speakerOn = liveState.speakerOn,
                captionsVisible = liveState.captionsVisible,
                controlsEnabled = controlsEnabled,
                onToggleMute = {
                    haptics?.tick()
                    mediaController.setMuted(!liveState.muted)
                },
                onToggleSpeaker = {
                    haptics?.tick()
                    mediaController.setSpeakerOn(!liveState.speakerOn)
                },
                onToggleCaptions = {
                    haptics?.tick()
                    mediaController.setCaptionsVisible(!liveState.captionsVisible)
                },
                onEndCall = {
                    haptics?.confirm()
                    onEndCall()
                },
                modifier = Modifier
                    .widthIn(max = 420.dp)
                    .fillMaxWidth(),
            )
        }
    }

    val tabletopPosture = posture as? DisplayPostureState.TabletopPosture
    val bookPosture = posture as? DisplayPostureState.BookPosture
    when {
        // Tabletop (horizontal half-opened): angled top screen shows portrait + live captions; flat lower deck holds the call dock
        tabletopPosture != null -> {
            val tabletopTop = tabletopPosture.hingeBoundsDp.topDp.dp
            val tabletopGap = tabletopPosture.hingeBoundsDp.heightDp.dp
            TownTabletopLayout(
                topHalfHeight = tabletopTop,
                hingeGap = tabletopGap,
                seamColor = colors.canvas,
                modifier = modifier
                    .fillMaxSize()
                    .background(colors.canvasFlush),
                topPane = {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .statusBarsPadding(),
                    ) {
                        topChrome()
                        BoxWithConstraints(
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp, vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            val sideBySide = maxWidth >= 520.dp
                            val ringSide = (maxHeight * 0.62f).coerceIn(124.dp, 184.dp)
                            val compactRingSide = (maxHeight * 0.44f).coerceIn(112.dp, 152.dp)
                            if (sideBySide) {
                                Row(
                                    modifier = Modifier.fillMaxSize(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(24.dp),
                                ) {
                                    Box(
                                        modifier = Modifier.weight(0.44f),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        medallionStage(ringSide)
                                    }
                                    captionsOrRecovery(
                                        Modifier
                                            .weight(0.56f)
                                            .fillMaxHeight()
                                            .padding(end = 8.dp),
                                        true,
                                    )
                                }
                            } else {
                                Column(
                                    modifier = Modifier.fillMaxSize(),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.SpaceEvenly,
                                ) {
                                    medallionStage(compactRingSide)
                                    captionsOrRecovery(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 8.dp),
                                        false,
                                    )
                                }
                            }
                        }
                    }
                },
                bottomPane = {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(colors.canvas)
                            .navigationBarsPadding()
                            .padding(horizontal = 24.dp, vertical = 16.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        callDock(Modifier)
                    }
                },
            )
        }

        // Unfolded book / expanded dual-pane: 2-column Voice Atelier (aligned across vertical hinge if book posture)
        bookPosture != null || posture is DisplayPostureState.ExpandedDualPane || adaptive.isMediumOrExpanded -> {
            val splitStart = bookPosture?.hingeBoundsDp?.leftDp?.dp ?: adaptive.fullWindowSplitStart
            val splitGap = bookPosture?.hingeBoundsDp?.widthDp?.dp ?: adaptive.fullWindowHingeGap
            Column(
                modifier = modifier
                    .fillMaxSize()
                    .background(colors.canvasFlush)
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                topChrome()
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = if (splitStart != null) {
                            Modifier
                                .width(splitStart)
                                .fillMaxHeight()
                        } else {
                            Modifier
                                .weight(0.46f)
                                .fillMaxHeight()
                        },
                        contentAlignment = Alignment.Center,
                    ) {
                        BoxWithConstraints(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(horizontal = 20.dp, vertical = 16.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            val ringSide = minOf(maxWidth * 0.72f, maxHeight * 0.56f)
                                .coerceIn(168.dp, 240.dp)
                            medallionStage(ringSide)
                        }
                    }

                    if (splitStart != null && splitGap > 1.dp) {
                        Spacer(Modifier.width(splitGap))
                    } else {
                        TownVerticalHairline(
                            color = colors.dividerInset,
                            modifier = Modifier.padding(vertical = 28.dp),
                        )
                    }

                    Column(
                        modifier = Modifier
                            .weight(if (splitStart != null) 1f else 0.54f)
                            .fillMaxHeight()
                            .padding(horizontal = 28.dp, vertical = 16.dp),
                        verticalArrangement = Arrangement.SpaceBetween,
                    ) {
                        captionsOrRecovery(
                            Modifier
                                .fillMaxWidth()
                                .weight(1f),
                            true,
                        )
                        callDock(Modifier.padding(top = 12.dp, bottom = 6.dp))
                    }
                }
            }
        }

        // Compact phone / cover screen: locked Hybrid v2 layout with height-aware rings and bounded dock
        else -> {
            Column(
                modifier = modifier
                    .fillMaxSize()
                    .background(colors.canvasFlush)
                    .statusBarsPadding()
                    .navigationBarsPadding(),
            ) {
                topChrome()

                BoxWithConstraints(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                ) {
                    val ringDiameter = when {
                        maxHeight < 460.dp -> 144.dp
                        maxHeight < 560.dp -> 182.dp
                        else -> 220.dp
                    }
                    Column(modifier = Modifier.fillMaxSize()) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = if (ringDiameter < 180.dp) 8.dp else 20.dp, bottom = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            medallionStage(ringDiameter)
                        }

                        captionsOrRecovery(
                            Modifier
                                .fillMaxWidth()
                                .weight(1f)
                                .padding(horizontal = 24.dp, vertical = 10.dp),
                            false,
                        )
                    }
                }

                callDock(Modifier.padding(horizontal = 16.dp, vertical = 14.dp))
            }
        }
    }
}

@Composable
private fun VoiceRecoveryCard(
    @DrawableRes iconRes: Int,
    accentColor: Color,
    title: String,
    body: String,
    primaryLabel: String,
    onPrimary: () -> Unit,
    secondaryLabel: String? = null,
    onSecondary: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(14.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.5.dp, colors.borderHairline, shape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = null,
                size = 18.dp,
                tint = accentColor,
            )
            Text(
                text = title,
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
            )
        }
        Text(
            text = body,
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (!secondaryLabel.isNullOrBlank() && onSecondary != null) {
                TownSecondaryButton(
                    label = secondaryLabel,
                    onClick = onSecondary,
                    modifier = Modifier.weight(1f),
                )
            }
            TownPrimaryButton(
                label = primaryLabel,
                onClick = onPrimary,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@StringRes
private fun voicePolicyReasonRes(reason: String?): Int = when (reason?.trim()) {
    "voice_unavailable" -> R.string.voice_live_policy_unavailable
    "live_disabled" -> R.string.voice_live_policy_live_disabled
    "xai_key_missing" -> R.string.voice_live_policy_xai_missing
    "soniox_key_missing" -> R.string.voice_live_policy_soniox_missing
    "no_room_agent" -> R.string.voice_live_policy_no_room_agent
    else -> R.string.voice_live_policy_blocked_generic
}

@StringRes
private fun voiceErrorMessageRes(code: String?): Int = when (code?.trim()) {
    "NOT_CONNECTED" -> R.string.voice_live_err_not_connected
    "LIVEKIT_LOOPBACK_UNREACHABLE" -> R.string.voice_live_err_loopback
    "INVALID_LIVEKIT_ENDPOINT" -> R.string.voice_live_err_invalid_endpoint
    "MISSING_CREDENTIALS" -> R.string.voice_live_err_missing_credentials
    "LIVEKIT_CONNECT_FAILED" -> R.string.voice_live_err_connect_failed
    "CONNECTION_LOST" -> R.string.voice_live_err_connection_lost
    "RUNTIME_DISCONNECTED" -> R.string.voice_live_err_runtime_disconnected
    "VOICE_PACK_MISSING" -> R.string.voice_live_err_voice_pack_missing
    "LIVE_UNAVAILABLE" -> R.string.voice_live_policy_no_room_agent
    else -> R.string.voice_live_err_generic
}

private fun shouldShowMicPermissionRationale(context: Context): Boolean {
    val activity = context.findHostActivity() ?: return false
    return ActivityCompat.shouldShowRequestPermissionRationale(
        activity,
        Manifest.permission.RECORD_AUDIO,
    )
}

private tailrec fun Context.findHostActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findHostActivity()
    else -> null
}

private fun openAppSystemSettings(context: Context) {
    val intent = Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.fromParts("package", context.packageName, null),
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    runCatching { context.startActivity(intent) }
}

@Composable
private fun AcousticWaveformStrip(
    active: Boolean,
    phase: Float,
    energy: Float,
    barColor: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        val barCount = 19
        val spacing = size.width / (barCount - 1).coerceAtLeast(1)
        val centerY = size.height / 2f
        val maxHalf = size.height * 0.44f
        val minHalf = 2.dp.toPx()
        val clampedEnergy = energy.coerceIn(0f, 1f)

        for (i in 0 until barCount) {
            val norm = (i - (barCount - 1) / 2f) / ((barCount - 1) / 2f)
            val envelope = (1f - norm * norm).coerceIn(0.15f, 1f)
            val wave = if (active) {
                val amp = 0.25f + 0.75f * clampedEnergy.coerceAtLeast(0.28f)
                val harmonic = 0.42f + 0.58f * abs(sin((phase * 2f * PI + i * 0.55).toFloat()))
                (amp * harmonic).coerceIn(0.18f, 1f)
            } else {
                0.16f
            }
            val halfH = (minHalf + (maxHalf - minHalf) * envelope * wave).coerceAtLeast(minHalf)
            val x = i * spacing
            drawLine(
                color = barColor.copy(alpha = 0.45f + 0.55f * envelope),
                start = Offset(x, centerY - halfH),
                end = Offset(x, centerY + halfH),
                strokeWidth = 2.dp.toPx(),
                cap = StrokeCap.Round,
            )
        }
    }
}

@Composable
private fun VoiceCallDock(
    muted: Boolean,
    speakerOn: Boolean,
    captionsVisible: Boolean,
    controlsEnabled: Boolean,
    onToggleMute: () -> Unit,
    onToggleSpeaker: () -> Unit,
    onToggleCaptions: () -> Unit,
    onEndCall: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val dockShape = RoundedCornerShape(34.dp)
    val labelAlpha = if (controlsEnabled) 1f else 0.38f

    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(68.dp)
                .shadow(
                    elevation = if (colors.isDark) 12.dp else 6.dp,
                    shape = dockShape,
                    ambientColor = colors.ink.copy(alpha = 0.08f),
                    spotColor = colors.ink.copy(alpha = 0.08f),
                )
                .clip(dockShape)
                .background(colors.dockGlass)
                .border(0.5.dp, colors.borderHairline, dockShape)
                .padding(horizontal = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            MorphingCallCircle(
                iconRes = if (muted) R.drawable.ic_town_mic_off else R.drawable.ic_town_mic,
                contentDescription = stringResource(R.string.voice_mute),
                active = muted,
                enabled = controlsEnabled,
                activeContainer = colors.dangerSoft,
                activeTint = colors.danger,
                onClick = onToggleMute,
            )
            MorphingCallCircle(
                iconRes = if (speakerOn) R.drawable.ic_town_speaker else R.drawable.ic_town_speaker_off,
                contentDescription = stringResource(R.string.voice_speaker),
                active = speakerOn,
                enabled = controlsEnabled,
                activeContainer = colors.ink,
                activeTint = colors.onPrimary,
                onClick = onToggleSpeaker,
            )
            MorphingCallCircle(
                iconRes = R.drawable.ic_town_subtitles,
                contentDescription = stringResource(R.string.voice_captions),
                active = captionsVisible,
                enabled = controlsEnabled,
                activeContainer = colors.mutedHover,
                activeTint = colors.ink,
                onClick = onToggleCaptions,
            )

            // Wide Android 15 Expressive crimson hang-up pill aligned symmetrically with circle controls
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(50.dp)
                    .clip(CircleShape)
                    .background(colors.voiceEnd)
                    .clickable(role = Role.Button, onClick = onEndCall),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_phone_off,
                    contentDescription = stringResource(R.string.voice_end),
                    size = 21.dp,
                    tint = colors.onFill,
                )
            }
        }

        // Balanced 4-column micro-label row mirroring the exact dock button geometry
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 9.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = stringResource(R.string.voice_mute),
                style = TownTheme.typography.navLabel,
                color = if (muted && controlsEnabled) colors.danger else colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .widthIn(min = 50.dp)
                    .alpha(labelAlpha),
            )
            Text(
                text = stringResource(R.string.voice_speaker),
                style = TownTheme.typography.navLabel,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .widthIn(min = 50.dp)
                    .alpha(labelAlpha),
            )
            Text(
                text = stringResource(R.string.voice_captions),
                style = TownTheme.typography.navLabel,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .widthIn(min = 50.dp)
                    .alpha(labelAlpha),
            )
            Text(
                text = stringResource(R.string.voice_end),
                style = TownTheme.typography.navLabel,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun MorphingCallCircle(
    @DrawableRes iconRes: Int,
    contentDescription: String,
    active: Boolean,
    enabled: Boolean,
    activeContainer: Color,
    activeTint: Color,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val corner by animateDpAsState(targetValue = if (active) 17.dp else 25.dp, label = "call_btn_corner")

    Box(
        modifier = Modifier
            .size(50.dp)
            .alpha(if (enabled) 1f else 0.38f)
            .clip(RoundedCornerShape(corner))
            .background(if (active) activeContainer else colors.muted)
            .clickable(enabled = enabled, role = Role.Switch, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        TownIcon(
            resId = iconRes,
            contentDescription = contentDescription,
            size = 20.dp,
            tint = if (active) activeTint else colors.ink,
        )
    }
}

@Composable
fun LockScreenVoiceControlsOverlay(
    callerLabel: String,
    liveState: VoiceLiveState,
    flipMutedHint: Boolean,
    onToggleMute: () -> Unit,
    onToggleSpeaker: () -> Unit,
    onEndCall: () -> Unit,
    onUnlockForCaptions: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val safeSeconds = liveState.elapsedSeconds.coerceAtLeast(0)
    val timerText = String.format(Locale.US, "%02d:%02d", safeSeconds / 60, safeSeconds % 60)
    val statusText = when {
        liveState.phase == VoiceSessionPhase.RECONNECTING ->
            stringResource(R.string.voice_live_status_reconnecting)
        liveState.phase == VoiceSessionPhase.PREPARING || liveState.phase == VoiceSessionPhase.CONNECTING ->
            stringResource(R.string.voice_live_status_connecting)
        liveState.muted && flipMutedHint ->
            stringResource(R.string.voice_flip_muted_status)
        liveState.muted ->
            stringResource(R.string.voice_status_muted)
        else ->
            stringResource(R.string.voice_call_notif_ongoing_status)
    }
    val controlsEnabled = liveState.phase == VoiceSessionPhase.CONNECTED

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .navigationBarsPadding()
            .padding(horizontal = 24.dp, vertical = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.padding(top = 36.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(72.dp)
                    .clip(CircleShape)
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_phone,
                    contentDescription = null,
                    size = 30.dp,
                    tint = colors.ink,
                )
            }
            Text(
                text = callerLabel,
                style = TownTheme.typography.cardTitle.copy(fontSize = 20.sp, lineHeight = 26.sp),
                color = colors.ink,
                textAlign = TextAlign.Center,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = "$statusText · $timerText",
                style = TownTheme.typography.meta.tabular(),
                color = if (liveState.muted) colors.danger else colors.inkMuted,
                textAlign = TextAlign.Center,
            )
        }

        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.muted)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_lock,
                    contentDescription = null,
                    size = 15.dp,
                    tint = colors.inkMuted,
                )
                Text(
                    text = stringResource(R.string.voice_lockscreen_captions_hidden),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .border(1.dp, colors.borderStrong, RoundedCornerShape(999.dp))
                    .background(colors.surface)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onUnlockForCaptions()
                    }
                    .padding(horizontal = 18.dp, vertical = 10.dp),
            ) {
                Text(
                    text = stringResource(R.string.voice_lockscreen_unlock_action),
                    style = TownTheme.typography.badge,
                    color = colors.ink,
                )
            }
        }

        Row(
            modifier = Modifier
                .widthIn(max = 360.dp)
                .fillMaxWidth()
                .padding(bottom = 12.dp),
            horizontalArrangement = Arrangement.SpaceEvenly,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                MorphingCallCircle(
                    iconRes = if (liveState.muted) R.drawable.ic_town_mic_off else R.drawable.ic_town_mic,
                    contentDescription = stringResource(
                        if (liveState.muted) R.string.voice_call_notif_unmute_action else R.string.voice_mute,
                    ),
                    active = liveState.muted,
                    enabled = controlsEnabled,
                    activeContainer = colors.dangerSoft,
                    activeTint = colors.danger,
                    onClick = {
                        haptics?.tick()
                        onToggleMute()
                    },
                )
                Text(
                    text = stringResource(
                        if (liveState.muted) R.string.voice_call_notif_unmute_action else R.string.voice_mute,
                    ),
                    style = TownTheme.typography.navLabel,
                    color = colors.inkMuted,
                )
            }

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                MorphingCallCircle(
                    iconRes = if (liveState.speakerOn) R.drawable.ic_town_speaker else R.drawable.ic_town_speaker_off,
                    contentDescription = stringResource(
                        if (liveState.speakerOn) R.string.voice_speaker else R.string.voice_call_notif_earpiece_action,
                    ),
                    active = liveState.speakerOn,
                    enabled = controlsEnabled,
                    activeContainer = colors.selectedRow,
                    activeTint = colors.ink,
                    onClick = {
                        haptics?.tick()
                        onToggleSpeaker()
                    },
                )
                Text(
                    text = stringResource(
                        if (liveState.speakerOn) R.string.voice_speaker else R.string.voice_call_notif_earpiece_action,
                    ),
                    style = TownTheme.typography.navLabel,
                    color = colors.inkMuted,
                )
            }

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(56.dp)
                        .clip(CircleShape)
                        .background(colors.danger)
                        .clickable(role = Role.Button) {
                            haptics?.confirm()
                            onEndCall()
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_phone_off,
                        contentDescription = stringResource(R.string.voice_end),
                        size = 22.dp,
                        tint = Color.White,
                    )
                }
                Text(
                    text = stringResource(R.string.voice_end),
                    style = TownTheme.typography.navLabel,
                    color = colors.inkMuted,
                )
            }
        }
    }
}

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun VoiceScreenDarkPreview() {
    val controller = remember { PreviewVoiceMediaController() }
    TownTheme(darkTheme = true) {
        VoiceScreen(
            roomName = "Acme Launch",
            agentId = "act_scout",
            agentName = "Scout",
            agentAvatar = ResolvedAvatarDto("figure:note_18:DC785B", "figure", "note_18", "avatar_note_18", "#DC785B"),
            preparedSession = VoicePreparedSessionDto(allowed = true, roomId = "room_acme", demo = true),
            mediaController = controller,
            onMinimize = {},
            onSwitchToKeyboard = {},
            onEndCall = {},
        )
    }
}
