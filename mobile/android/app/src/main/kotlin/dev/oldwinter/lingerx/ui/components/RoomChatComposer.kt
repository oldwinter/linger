package dev.oldwinter.lingerx.ui.components

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ContextGaugePresentation
import dev.oldwinter.lingerx.core.CoreBridge
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.RoomAgentContextTelemetryDto
import dev.oldwinter.lingerx.core.RoomContextTelemetryResponseDto
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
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
        val fetched = withContext(Dispatchers.IO) {
            val resp = CoreBridge.dispatch("rooms.contextTelemetry", payload)
            if (resp.ok && resp.data != null) {
                runCatching {
                    CoreBridgeJson.decodeFromJsonElement<RoomContextTelemetryResponseDto>(resp.data)
                }.getOrNull()
            } else {
                null
            }
        }
        if (fetched != null) {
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
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.composer
    val shadow = if (colors.isDark) colors.scrim else colors.ink.copy(alpha = 0.08f)

    Column(
        modifier = modifier
            .shadow(
                elevation = if (colors.isDark) 6.dp else 3.dp,
                shape = shape,
                ambientColor = shadow,
                spotColor = shadow,
            )
            .clip(shape)
            .background(colors.surfaceElevated)
            .border(1.dp, colors.borderHairline, shape)
            .padding(start = 14.dp, end = 6.dp, top = 11.dp, bottom = 4.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(end = 8.dp),
        ) {
            if (draft.isEmpty()) {
                Text(
                    text = stringResource(R.string.chat_composer_placeholder),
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
                    .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ComposerCircleButton(
                iconRes = R.drawable.ic_town_plus,
                contentDescription = stringResource(R.string.chat_attach_a11y),
                containerColor = colors.muted,
                tint = colors.ink,
                onClick = onOpenAttach,
            )

            Spacer(Modifier.weight(1f))

            if (contextGauge != null && onOpenContextSheet != null) {
                ContextRingComposerPill(
                    presentation = contextGauge,
                    onClick = onOpenContextSheet,
                )
            }

            // Reserve the accent for a sendable draft.
            Box(
                modifier = Modifier
                    .size(TownTheme.spacing.touchTarget)
                    .clip(CircleShape)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        if (canSend) onSend() else onStartVoice()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (canSend) colors.focus else colors.ink),
                    contentAlignment = Alignment.Center,
                ) {
                    AnimatedContent(
                        targetState = canSend,
                        transitionSpec = {
                            (fadeIn(tween(130)) + scaleIn(initialScale = 0.82f, animationSpec = tween(130)))
                                .togetherWith(fadeOut(tween(100)) + scaleOut(targetScale = 0.82f, animationSpec = tween(100)))
                        },
                        label = "composer_primary_action",
                    ) { sending ->
                        TownIcon(
                            resId = if (sending) R.drawable.ic_town_send_up else R.drawable.ic_town_waveform,
                            contentDescription = stringResource(
                                if (sending) R.string.chat_send_a11y else R.string.chat_voice_a11y,
                            ),
                            size = 17.dp,
                            tint = colors.onPrimary,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ComposerCircleButton(
    @DrawableRes iconRes: Int,
    contentDescription: String,
    containerColor: Color,
    tint: Color,
    onClick: () -> Unit,
) {
    val haptics = TownTheme.haptics
    Box(
        modifier = Modifier
            .size(TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(containerColor),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = contentDescription,
                size = 17.dp,
                tint = tint,
            )
        }
    }
}
