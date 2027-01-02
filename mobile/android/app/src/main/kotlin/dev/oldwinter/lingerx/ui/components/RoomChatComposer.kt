package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.layout.heightIn
import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ContextGaugePresentation
import dev.oldwinter.lingerx.core.CoreBridge
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.RoomAgentContextTelemetryDto
import dev.oldwinter.lingerx.core.RoomContextTelemetryResponseDto
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.RunStopFailureReason
import dev.oldwinter.lingerx.core.RunStopPhase
import dev.oldwinter.lingerx.core.TelemetryPreviewFixtures
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put

/**
 * Loads per-agent Room (or Side Chat) context occupancy telemetry from corebridge
 * and refreshes whenever the room, message count, or run progress advances.
 */
@Composable
fun rememberRoomContextTelemetry(
    detail: RoomDetailScopeDto,
    nativeCoreActive: Boolean,
): List<RoomAgentContextTelemetryDto> {
    var items by remember(detail.roomId) { mutableStateOf<List<RoomAgentContextTelemetryDto>>(emptyList()) }
    val activeRunSignature = remember(detail.runStatuses) {
        detail.runStatuses.joinToString("|") { "${it.runId}:${it.status}:${it.eventOrdinal}" }
    }
    LaunchedEffect(detail.roomId, detail.room?.sideChatOfRoomId, detail.messages.size, activeRunSignature, nativeCoreActive) {
        if (detail.roomId.isBlank()) {
            items = emptyList()
            return@LaunchedEffect
        }
        if (!nativeCoreActive) {
            items = TelemetryPreviewFixtures.roomContextItems()
            return@LaunchedEffect
        }
        val parentSideChatRoomId = detail.room?.sideChatOfRoomId?.trim().orEmpty()
        val payload = buildJsonObject {
            if (parentSideChatRoomId.isNotEmpty()) {
                put("room_id", parentSideChatRoomId)
                put("side_chat_id", detail.roomId)
            } else {
                put("room_id", detail.roomId)
            }
        }
        val visit = CoreBridge.capture("rooms.contextTelemetry") ?: return@LaunchedEffect
        val fetched = withContext(Dispatchers.IO) {
            val resp = CoreBridge.dispatch(visit, "rooms.contextTelemetry", payload)
            if (resp.ok && resp.data != null) {
                runCatching {
                    CoreBridgeJson.decodeFromJsonElement<RoomContextTelemetryResponseDto>(resp.data)
                }.getOrNull()
            } else {
                null
            }
        }
        if (fetched != null && CoreBridge.current(visit, "rooms.contextTelemetry")) {
            items = if (fetched.supported) fetched.items else emptyList()
        }
    }
    return items
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RoomContextSheet(
    roomName: String?,
    items: List<RoomAgentContextTelemetryDto>,
    onDismiss: () -> Unit,
    onOpenInspector: () -> Unit,
) {
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.telemetry_context_sheet_title),
        subtitle = roomName?.takeIf { it.isNotBlank() },
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text(
                stringResource(R.string.mode_network_hint),
                style = TownTheme.typography.meta,
                color = TownTheme.colors.inkSecondary,
            )
            RoomContextBreakdownContent(items = items)
            TownSecondaryButton(
                label = stringResource(R.string.telemetry_context_open_inspector),
                onClick = {
                    onDismiss()
                    onOpenInspector()
                },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

/** Resolves the composer's trailing primary affordance without branching across UI files. */
enum class ComposerPrimaryActionMode {
    VOICE,
    SEND,
    STOP_IDLE,
    STOPPING,
    STOP_RETRY,
}

fun resolveComposerPrimaryAction(
    canSend: Boolean,
    hasStopControl: Boolean,
    stopPhase: RunStopPhase?,
): ComposerPrimaryActionMode = when {
    hasStopControl && stopPhase == RunStopPhase.STOPPING -> ComposerPrimaryActionMode.STOPPING
    hasStopControl && stopPhase == RunStopPhase.RETRY_REQUIRED -> ComposerPrimaryActionMode.STOP_RETRY
    hasStopControl && (stopPhase == null || stopPhase == RunStopPhase.IDLE) -> ComposerPrimaryActionMode.STOP_IDLE
    canSend -> ComposerPrimaryActionMode.SEND
    else -> ComposerPrimaryActionMode.VOICE
}

data class RoomStopControlState(
    val runId: String,
    val phase: RunStopPhase,
    val failureReason: RunStopFailureReason? = null,
    val enabled: Boolean = true,
    val onRequestStop: () -> Unit,
    val onRetryStop: () -> Unit,
)

@Composable
fun DesktopMinimalComposer(
    draft: String,
    canSend: Boolean,
    returnKeySends: Boolean,
    onDraftChange: (String) -> Unit,
    onOpenAttach: () -> Unit,
    onStartVoice: () -> Unit,
    onSend: () -> Unit,
    modifier: Modifier = Modifier,
    contextGauge: ContextGaugePresentation? = null,
    onOpenContextSheet: (() -> Unit)? = null,
    focusRequester: FocusRequester? = null,
    onStop: (() -> Unit)? = null,
    stopControl: RoomStopControlState? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val reduceMotion = TownTheme.powerState.reduceMotion
    val pillShape = TownTheme.shapes.composerPill
    val pillBorderWidth = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (stopControl != null &&
            (stopControl.phase == RunStopPhase.STOPPING || stopControl.phase == RunStopPhase.RETRY_REQUIRED)
        ) {
            RunStopStatusStrip(stopControl = stopControl)
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .shadow(
                    elevation = if (colors.isDark) 0.dp else 2.dp,
                    shape = pillShape,
                    ambientColor = colors.ink.copy(alpha = 0.06f),
                    spotColor = colors.ink.copy(alpha = 0.06f),
                )
                .clip(pillShape)
                .background(colors.composerSurface)
                .border(pillBorderWidth, colors.composerBorder, pillShape)
                .padding(horizontal = 4.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ComposerCircleButton(
                iconRes = R.drawable.ic_town_plus,
                contentDescription = stringResource(R.string.chat_attach_a11y),
                containerColor = colors.composerActionBg,
                borderColor = colors.borderHairline,
                tint = colors.inkSecondary,
                onClick = onOpenAttach,
            )
            Box(
                modifier = Modifier.weight(1f)
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .padding(horizontal = 8.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (draft.isEmpty()) {
                    Text(
                        text = stringResource(R.string.chat_composer_placeholder),
                        maxLines = 1,
                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        style = TownTheme.typography.body,
                        color = colors.inkSubtle,
                    )
                }
                BasicTextField(
                    value = draft,
                    onValueChange = onDraftChange,
                    textStyle = TownTheme.typography.body.copy(color = colors.ink),
                    cursorBrush = SolidColor(colors.focus),
                    maxLines = 5,
                    // Return sends only when the user opted in (prefs.composer_return_sends);
                    // otherwise Return inserts a newline and the send button sends.
                    keyboardOptions = KeyboardOptions(
                        imeAction = if (returnKeySends) ImeAction.Send else ImeAction.Default,
                    ),
                    keyboardActions = KeyboardActions(
                        onSend = {
                            if (canSend) {
                                haptics?.tick()
                                onSend()
                            }
                        },
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 10.dp)
                        .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier),
                )
            }

            if (contextGauge != null && onOpenContextSheet != null) {
                ContextRingComposerPill(
                    presentation = contextGauge,
                    onClick = onOpenContextSheet,
                )
            }

            val primaryAction = resolveComposerPrimaryAction(
                canSend = canSend,
                hasStopControl = stopControl != null || onStop != null,
                stopPhase = stopControl?.phase,
            )
            when (primaryAction) {
                ComposerPrimaryActionMode.STOPPING -> {
                    val stoppingA11y = stringResource(R.string.run_stop_stopping_a11y)
                    Box(
                        modifier = Modifier
                            .size(TownTheme.spacing.touchTarget)
                            .clip(CircleShape)
                            .semantics {
                                contentDescription = stoppingA11y
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .background(colors.ink.copy(alpha = 0.65f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(15.dp),
                                strokeWidth = 2.dp,
                                color = colors.onPrimary,
                            )
                        }
                    }
                }
                ComposerPrimaryActionMode.STOP_RETRY -> {
                    val retryEnabled = stopControl?.enabled ?: true
                    ComposerCircleButton(
                        iconRes = R.drawable.ic_town_stop,
                        contentDescription = stringResource(R.string.run_stop_retry_a11y),
                        containerColor = if (retryEnabled) colors.danger else colors.danger.copy(alpha = 0.45f),
                        tint = colors.onFill,
                        enabled = retryEnabled,
                        onClick = { stopControl?.onRetryStop?.invoke() ?: onStop?.invoke() },
                    )
                }
                ComposerPrimaryActionMode.STOP_IDLE -> {
                    val stopEnabled = stopControl?.enabled ?: true
                    ComposerCircleButton(
                        iconRes = R.drawable.ic_town_stop,
                        contentDescription = stringResource(R.string.bot_stop),
                        containerColor = if (stopEnabled) colors.ink else colors.ink.copy(alpha = 0.45f),
                        tint = colors.onPrimary,
                        enabled = stopEnabled,
                        onClick = { stopControl?.onRequestStop?.invoke() ?: onStop?.invoke() },
                    )
                }
                ComposerPrimaryActionMode.SEND,
                ComposerPrimaryActionMode.VOICE,
                -> {
                    val isSend = primaryAction == ComposerPrimaryActionMode.SEND
                    Box(
                        modifier = Modifier
                            .size(TownTheme.spacing.touchTarget)
                            .clip(CircleShape)
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                if (isSend) onSend() else onStartVoice()
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .background(if (isSend) colors.composerSendBg else colors.composerActionBg)
                                .then(
                                    if (isSend) {
                                        Modifier
                                    } else {
                                        Modifier.border(TownTheme.spacing.hairline, colors.borderHairline, CircleShape)
                                    },
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            AnimatedContent(
                                targetState = isSend,
                                transitionSpec = {
                                    if (reduceMotion) {
                                        fadeIn(tween(60)).togetherWith(fadeOut(tween(60)))
                                    } else {
                                        (fadeIn(tween(130)) + scaleIn(initialScale = 0.84f, animationSpec = tween(130)))
                                            .togetherWith(fadeOut(tween(100)) + scaleOut(targetScale = 0.84f, animationSpec = tween(100)))
                                    }
                                },
                                label = "composer_primary_action",
                            ) { sending ->
                                TownIcon(
                                    resId = if (sending) R.drawable.ic_town_send_up else R.drawable.ic_town_mic,
                                    contentDescription = stringResource(
                                        if (sending) R.string.chat_send_a11y else R.string.chat_voice_a11y,
                                    ),
                                    size = 16.dp,
                                    tint = if (sending) colors.composerSendInk else colors.ink,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RunStopStatusStrip(stopControl: RoomStopControlState) {
    val colors = TownTheme.colors
    val isRetry = stopControl.phase == RunStopPhase.RETRY_REQUIRED
    val label = when {
        !isRetry -> stringResource(R.string.run_stop_stopping)
        stopControl.failureReason == RunStopFailureReason.OFFLINE ->
            stringResource(R.string.run_stop_offline_hint)
        stopControl.failureReason == RunStopFailureReason.TIMEOUT ->
            stringResource(R.string.run_stop_timeout_hint)
        else -> stringResource(R.string.run_stop_not_delivered)
    }
    val surfaceColor = if (isRetry) colors.dangerSoft else colors.surfaceElevated
    val borderColor = if (isRetry) colors.danger.copy(alpha = 0.35f) else colors.borderHairline
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(surfaceColor)
            .border(0.75.dp, borderColor, RoundedCornerShape(14.dp))
            .padding(horizontal = 12.dp, vertical = 7.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (!isRetry) {
            CircularProgressIndicator(
                modifier = Modifier.size(13.dp),
                strokeWidth = 1.75.dp,
                color = colors.inkMuted,
            )
        }
        Text(
            text = label,
            style = TownTheme.typography.meta,
            color = if (isRetry) colors.danger else colors.inkSecondary,
            modifier = Modifier.weight(1f),
        )
        if (isRetry) {
            val haptics = TownTheme.haptics
            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(enabled = stopControl.enabled, role = Role.Button) {
                        haptics?.confirm()
                        stopControl.onRetryStop()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(12.dp))
                        .background(if (stopControl.enabled) colors.danger else colors.danger.copy(alpha = 0.45f))
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                ) {
                    Text(
                        text = stringResource(R.string.run_stop_retry_action),
                        style = TownTheme.typography.badge,
                        color = Color.White,
                    )
                }
            }
        }
    }
}

/**
 * Observes a boolean streaming/generation signal and fires [TownHaptics.streamStart]
 * and [TownHaptics.streamComplete] strictly on state transitions after [ready] settles.
 */
@Composable
fun StreamTransitionHapticEffect(
    scopeKey: Any?,
    isStreaming: Boolean,
    ready: Boolean = true,
) {
    val haptics = TownTheme.haptics
    val tracker = remember(scopeKey) { StreamTransitionTracker() }
    LaunchedEffect(scopeKey, isStreaming, ready) {
        when (tracker.update(isStreaming, ready = ready)) {
            StreamHapticSignal.START -> haptics?.streamStart()
            StreamHapticSignal.COMPLETE -> haptics?.streamComplete()
            StreamHapticSignal.NONE -> Unit
        }
    }
}

/**
 * Wraps a chat message bubble with a direction-aware swipe gesture to reply (right in LTR,
 * left in RTL). Respects child consumption so horizontal code blocks and Markdown tables
 * keep priority, and resets visual offset cleanly on any gesture cancellation.
 */
@Composable
fun SwipeToReplyMessageContainer(
    enabled: Boolean,
    onReply: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    if (!enabled) {
        Box(modifier = modifier.fillMaxWidth()) { content() }
        return
    }

    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val reduceMotion = TownTheme.powerState.reduceMotion
    val density = LocalDensity.current
    val isRtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val touchSlop = LocalViewConfiguration.current.touchSlop
    val latchThresholdPx = with(density) { 60.dp.toPx() }
    val tracker = remember(latchThresholdPx) { SwipeToReplyGestureTracker(latchThresholdPx = latchThresholdPx) }
    val latestOnReply by rememberUpdatedState(onReply)
    val latestHaptics by rememberUpdatedState(haptics)

    var dragging by remember { mutableStateOf(false) }
    var targetOffsetPx by remember { mutableFloatStateOf(0f) }
    var latched by remember { mutableStateOf(false) }

    val animatedOffsetPx by animateFloatAsState(
        targetValue = targetOffsetPx,
        animationSpec = if (dragging || reduceMotion) tween(durationMillis = 0) else spring(stiffness = 500f),
        label = "swipe_reply_offset",
    )

    val progress = (animatedOffsetPx / latchThresholdPx).coerceIn(0f, 1f)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .pointerInput(tracker, touchSlop, isRtl) {
                awaitEachGesture {
                    // Intentionally do NOT abort on down.isConsumed: descendant combinedClickable
                    // runs first in child-to-parent Main pass and consumes pointer-down on every
                    // message bubble, while leaving subsequent move events unconsumed.
                    val down = awaitFirstDown(requireUnconsumed = false)
                    var horizontalLocked = false
                    var cancelled = false
                    var completedNormally = false
                    var lastPos = down.position
                    val startPos = down.position

                    try {
                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Main)
                            val change = event.changes.firstOrNull { it.id == down.id }
                            // Descendant horizontalScroll (code blocks / Markdown tables) consumes
                            // horizontal move events first in Main pass; yield immediately when any
                            // move/release event is already consumed.
                            if (!shouldContinueSwipeEvent(change != null, event.changes.any { it.isConsumed })) {
                                cancelled = true
                                break
                            }
                            val activeChange = change ?: break
                            if (!activeChange.pressed) {
                                if (horizontalLocked) {
                                    activeChange.consume()
                                }
                                completedNormally = true
                                break
                            }
                            val totalDx = directionalSwipeDelta(activeChange.position.x - startPos.x, isRtl)
                            val totalDy = activeChange.position.y - startPos.y
                            if (!horizontalLocked) {
                                if (abs(totalDy) > touchSlop && abs(totalDy) >= abs(totalDx)) {
                                    cancelled = true
                                    break
                                }
                                if (totalDx < -touchSlop) {
                                    cancelled = true
                                    break
                                }
                                if (totalDx > touchSlop && abs(totalDx) > abs(totalDy) * 1.2f) {
                                    horizontalLocked = true
                                    dragging = true
                                    tracker.reset()
                                    val step = tracker.onDrag(totalDx)
                                    targetOffsetPx = step.visualOffsetPx
                                    latched = step.latched
                                    if (step.shouldFireLatchHaptic) {
                                        latestHaptics?.swipeLatch()
                                    }
                                    activeChange.consume()
                                }
                            } else {
                                val deltaX = directionalSwipeDelta(activeChange.position.x - lastPos.x, isRtl)
                                val step = tracker.onDrag(deltaX)
                                targetOffsetPx = step.visualOffsetPx
                                latched = step.latched
                                if (step.shouldFireLatchHaptic) {
                                    latestHaptics?.swipeLatch()
                                }
                                activeChange.consume()
                            }
                            lastPos = activeChange.position
                        }
                    } finally {
                        dragging = false
                        targetOffsetPx = 0f
                        latched = false
                        if (completedNormally && horizontalLocked && !cancelled) {
                            if (tracker.onDragEnd()) {
                                latestOnReply()
                            }
                        } else {
                            tracker.onDragCancel()
                        }
                    }
                }
            },
    ) {
        if (progress > 0.05f) {
            Box(
                modifier = Modifier
                    .align(Alignment.CenterStart)
                    .padding(start = 6.dp)
                    .size(30.dp)
                    .graphicsLayer {
                        alpha = progress
                        val scale = 0.72f + 0.28f * progress
                        scaleX = scale
                        scaleY = scale
                    }
                    .clip(CircleShape)
                    .background(if (latched) colors.ink else colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_rooms,
                    contentDescription = stringResource(R.string.chat_swipe_reply_a11y),
                    size = 15.dp,
                    tint = if (latched) colors.onPrimary else colors.inkSecondary,
                )
            }
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .graphicsLayer { translationX = directionalTranslationX(animatedOffsetPx, isRtl) },
        ) {
            content()
        }
    }
}

@Composable
private fun ComposerCircleButton(
    @DrawableRes iconRes: Int,
    contentDescription: String,
    containerColor: Color,
    tint: Color,
    borderColor: Color? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val haptics = TownTheme.haptics
    Box(
        modifier = Modifier
            .size(TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(CircleShape)
                .background(containerColor)
                .then(
                    if (borderColor != null) {
                        Modifier.border(TownTheme.spacing.hairline, borderColor, CircleShape)
                    } else {
                        Modifier
                    },
                ),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = contentDescription,
                size = 16.dp,
                tint = tint,
            )
        }
    }
}
