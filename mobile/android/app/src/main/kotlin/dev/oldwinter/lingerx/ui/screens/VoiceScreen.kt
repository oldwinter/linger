package dev.oldwinter.lingerx.ui.screens

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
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
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PreviewVoiceMediaController
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.VoiceLiveState
import dev.oldwinter.lingerx.core.VoiceMediaController
import dev.oldwinter.lingerx.core.VoicePreparedSessionDto
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin

/**
 * Locked Hybrid v2 Live Voice screen (Arm A + Arm B):
 * Scout portrait over canonical terracotta ground, 3 whisper-thin warm concentric Canvas
 * rings, fine botanical lake-green hairline waveform, 21sp editorial live captions with
 * localized demo copy and smooth AnimatedContent transitions, minimize-without-hangup chrome,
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
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val liveState by mediaController.state.collectAsState()

    LaunchedEffect(preparedSession) {
        if (preparedSession != null) {
            mediaController.connect(preparedSession)
        }
    }

    val safeSeconds = liveState.elapsedSeconds.coerceAtLeast(0)
    val timerText = String.format(Locale.US, "%02d:%02d", safeSeconds / 60, safeSeconds % 60)

    val statusText = when {
        liveState.muted -> stringResource(R.string.voice_status_muted)
        liveState.agentSpeaking -> stringResource(R.string.voice_status_speaking)
        else -> stringResource(R.string.voice_status_listening)
    }

    val useLocalizedDemoCaptions = liveState.isDemo || preparedSession?.demo == true || !liveState.connected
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
    val userCaption = if (useLocalizedDemoCaptions) {
        stringResource(userCaptionRes)
    } else {
        liveState.previousUserUtterance
    }
    val agentCaption = if (useLocalizedDemoCaptions) {
        stringResource(agentCaptionRes)
    } else {
        liveState.activeAgentCaption
    }

    val ringPulse = rememberInfiniteTransition(label = "voice_pulse")
    val phase by ringPulse.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 2200, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "ring_phase",
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        // Minimal top chrome: minimize chevron, room + tabular timer pill, switch-to-chat button
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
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
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(if (liveState.muted) colors.dangerDot else colors.successDot),
                )
                Text(
                    text = roomName,
                    style = TownTheme.typography.badge,
                    color = colors.inkSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Text(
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

        // Centered Scout portrait + 3 whisper-thin warm concentric rings + hairline waveform
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 24.dp, bottom = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Box(
                modifier = Modifier.size(220.dp),
                contentAlignment = Alignment.Center,
            ) {
                val outerRingColor = when {
                    liveState.muted -> colors.dangerDot.copy(alpha = 0.24f)
                    liveState.agentSpeaking -> colors.ok.copy(alpha = 0.28f)
                    else -> colors.borderHairline
                }
                val baseRingColor = colors.borderHairline

                Canvas(modifier = Modifier.fillMaxSize()) {
                    val center = Offset(size.width / 2f, size.height / 2f)
                    val scale = 1f + (if (liveState.agentSpeaking && !liveState.muted) phase * 0.04f else 0f)
                    val radii = listOf(66.dp.toPx(), 86.dp.toPx(), 106.dp.toPx())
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
                    size = 96.dp,
                    cornerRadius = 24.dp,
                )
            }

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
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
                    Text(
                        text = "· $statusText",
                        style = TownTheme.typography.meta,
                        color = if (liveState.muted) colors.danger else colors.inkMuted,
                    )
                }

                // 19 fine 2dp vertical acoustic lines in botanical Lake green
                AcousticWaveformStrip(
                    active = liveState.agentSpeaking && !liveState.muted,
                    phase = phase,
                    barColor = if (liveState.muted) colors.inkSubtle else colors.ok,
                    modifier = Modifier
                        .width(176.dp)
                        .height(26.dp),
                )
            }
        }

        // Large editorial live captions (Arm B graft — zero card box, smooth AnimatedContent)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .padding(horizontal = 24.dp, vertical = 12.dp),
            contentAlignment = Alignment.BottomStart,
        ) {
            androidx.compose.animation.AnimatedVisibility(visible = liveState.captionsVisible) {
                AnimatedContent(
                    targetState = userCaption to agentCaption,
                    transitionSpec = {
                        fadeIn(tween(220)) togetherWith fadeOut(tween(160))
                    },
                    label = "voice_live_captions",
                ) { (prevUser, activeAgent) ->
                    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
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
                                style = TownTheme.typography.voiceCaptionLive,
                                color = colors.ink,
                            )
                        }
                    }
                }
            }
        }

        // Android 15 floating call dock (Mute / Speaker / Captions + wide #D42734 End pill)
        VoiceCallDock(
            muted = liveState.muted,
            speakerOn = liveState.speakerOn,
            captionsVisible = liveState.captionsVisible,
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
                mediaController.disconnect()
                onEndCall()
            },
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 14.dp),
        )
    }
}

@Composable
private fun AcousticWaveformStrip(
    active: Boolean,
    phase: Float,
    barColor: Color,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        val barCount = 19
        val spacing = size.width / (barCount - 1).coerceAtLeast(1)
        val centerY = size.height / 2f
        val maxHalf = size.height * 0.44f
        val minHalf = 2.dp.toPx()

        for (i in 0 until barCount) {
            val norm = (i - (barCount - 1) / 2f) / ((barCount - 1) / 2f)
            val envelope = (1f - norm * norm).coerceIn(0.15f, 1f)
            val wave = if (active) {
                0.45f + 0.55f * abs(sin((phase * 2f * PI + i * 0.55).toFloat()))
            } else {
                0.18f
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
    onToggleMute: () -> Unit,
    onToggleSpeaker: () -> Unit,
    onToggleCaptions: () -> Unit,
    onEndCall: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val dockShape = RoundedCornerShape(34.dp)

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
                    ambientColor = Color.Black.copy(alpha = 0.08f),
                    spotColor = Color.Black.copy(alpha = 0.08f),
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
                activeContainer = colors.dangerSoft,
                activeTint = colors.danger,
                onClick = onToggleMute,
            )
            MorphingCallCircle(
                iconRes = if (speakerOn) R.drawable.ic_town_speaker else R.drawable.ic_town_speaker_off,
                contentDescription = stringResource(R.string.voice_speaker),
                active = speakerOn,
                activeContainer = colors.ink,
                activeTint = colors.onPrimary,
                onClick = onToggleSpeaker,
            )
            MorphingCallCircle(
                iconRes = R.drawable.ic_town_subtitles,
                contentDescription = stringResource(R.string.voice_captions),
                active = captionsVisible,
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
                    tint = Color.White,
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
                color = if (muted) colors.danger else colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Visible,
                modifier = Modifier.width(50.dp),
            )
            Text(
                text = stringResource(R.string.voice_speaker),
                style = TownTheme.typography.navLabel,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Visible,
                modifier = Modifier.width(50.dp),
            )
            Text(
                text = stringResource(R.string.voice_captions),
                style = TownTheme.typography.navLabel,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Visible,
                modifier = Modifier.width(50.dp),
            )
            Text(
                text = stringResource(R.string.voice_end),
                style = TownTheme.typography.navLabel,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
                maxLines = 1,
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
    activeContainer: Color,
    activeTint: Color,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val corner by animateDpAsState(targetValue = if (active) 17.dp else 25.dp, label = "call_btn_corner")

    Box(
        modifier = Modifier
            .size(50.dp)
            .clip(RoundedCornerShape(corner))
            .background(if (active) activeContainer else colors.muted)
            .clickable(role = Role.Switch, onClick = onClick),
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

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun VoiceScreenDarkPreview() {
    val controller = remember { PreviewVoiceMediaController() }
    TownTheme(darkTheme = true) {
        VoiceScreen(
            roomName = "Acme Launch",
            agentId = "act_scout",
            agentName = "Scout",
            agentAvatar = ResolvedAvatarDto("figure:polar_bear:BA4734", "figure", "polar_bear", "avatar_polar_bear", "#BA4734"),
            preparedSession = null,
            mediaController = controller,
            onMinimize = {},
            onSwitchToKeyboard = {},
            onEndCall = {},
        )
    }
}
