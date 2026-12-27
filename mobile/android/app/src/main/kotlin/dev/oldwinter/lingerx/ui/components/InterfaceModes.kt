package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActionReceipt
import dev.oldwinter.lingerx.core.AdvancedAction
import dev.oldwinter.lingerx.core.ContextAvailability
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.ExperimentalFeaturesSession
import dev.oldwinter.lingerx.core.InterfaceLayoutKind
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.ModeSession
import dev.oldwinter.lingerx.core.RoomAgentContextTelemetryDto
import dev.oldwinter.lingerx.core.RoomsScopeDto
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.pendingCount
import dev.oldwinter.lingerx.ui.theme.TownTheme

internal class ModeControls(
    val session: ModeSession,
    val core: CoreScopeDto,
    val pending: Int,
    val canInvite: Boolean,
    val open: () -> Unit,
    val tool: (RootTab) -> Unit,
    val begin: (AdvancedAction) -> ActionReceipt?,
)

internal val LocalModes = compositionLocalOf<ModeControls?> { null }
internal val LocalExperimentalFeatures = compositionLocalOf<ExperimentalFeaturesSession?> { null }

@Composable
internal fun ModeHost(state: LingerUiState, viewModel: LingerAppViewModel, content: @Composable () -> Unit) {
    val core = state.core
    val session = remember(
        core.identity,
        core.activeHost?.id,
        core.activeHost?.accountId,
        core.activeHost?.tenantId,
        core.tenantId,
        core.demoMode,
        core.workspaceScope,
        core.workspaceGeneration,
        core.workspaceVerified,
    ) {
        viewModel.modes.bind(core)
    }
    val labsSession = remember(
        core.identity,
        core.activeHost?.id,
        core.activeHost?.accountId,
        core.activeHost?.tenantId,
        core.tenantId,
        core.demoMode,
        core.workspaceScope,
        core.workspaceGeneration,
        core.workspaceVerified,
    ) {
        viewModel.experimentalFeatures.bind(core)
    }
    key(session.target) {
        var picking by remember { mutableStateOf(false) }
        val controls = ModeControls(
            session = session,
            core = core,
            pending = state.pendingCount(includeTerminals = session.policy.showTerminals),
            canInvite = false,
            open = { picking = true },
            tool = viewModel::openTool,
            begin = viewModel::beginAction,
        )
        CompositionLocalProvider(
            LocalModes provides controls,
            LocalExperimentalFeatures provides labsSession,
        ) {
            content()
            if (picking && !core.biometricLocked) {
                TownModalSheet(
                    onDismissRequest = { picking = false },
                    title = stringResource(R.string.mode_title),
                    subtitle = stringResource(R.string.mode_local),
                    scrollable = true,
                ) {
                    InterfaceLayoutSwitcherCard(
                        activeMode = session.effectiveMode,
                        showHeader = false,
                        onSelect = { mode ->
                            session.choose(mode)
                            picking = false
                        },
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }
}

/**
 * Raycast x Orca two-card inline Interface Layout hot-switcher.
 * Switches instantaneously between Everyday Mode and Engineering Mode with zero restart
 * while keeping composer drafts and active conversations intact.
 */
@Composable
internal fun InterfaceLayoutSwitcherCard(
    activeMode: InterfaceMode,
    onSelect: (InterfaceMode) -> Unit,
    modifier: Modifier = Modifier,
    showHeader: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (showHeader) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = stringResource(R.string.mode_title),
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                )
                Text(
                    text = stringResource(R.string.mode_local),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                )
            }
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(IntrinsicSize.Max),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            InterfaceMode.entries.forEach { mode ->
                val isEveryday = mode == InterfaceMode.SIMPLE
                val isSelected = activeMode == mode
                val title = stringResource(if (isEveryday) R.string.mode_simple else R.string.mode_expert)
                val summary = stringResource(if (isEveryday) R.string.mode_simple_hint else R.string.mode_expert_hint)
                val shape = RoundedCornerShape(12.dp)
                val borderColor = if (isSelected) colors.ink.copy(alpha = 0.45f) else colors.borderHairline
                val borderWidth = if (isSelected) 1.5.dp else 0.75.dp
                val bgColor = if (isSelected) colors.surface else colors.muted.copy(alpha = 0.65f)

                val currentBadgeLabel = stringResource(R.string.mode_current)
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .clip(shape)
                        .background(bgColor)
                        .border(borderWidth, borderColor, shape)
                        .interfaceLayoutCardSemantics(
                            title = title,
                            summary = summary,
                            isSelected = isSelected,
                            currentBadgeLabel = currentBadgeLabel,
                        ) {
                            if (activeMode != mode) {
                                haptics?.tick()
                                onSelect(mode)
                            }
                        }
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(modifier = Modifier.fillMaxWidth()) {
                        LayoutWireframePreview(
                            kind = mode.layoutKind,
                            selected = isSelected,
                        )
                        if (isSelected) {
                            Row(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(5.dp)
                                    .clip(CircleShape)
                                    .background(colors.ink)
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                TownIcon(
                                    resId = R.drawable.ic_town_check,
                                    contentDescription = null,
                                    size = 9.5.dp,
                                    tint = colors.surface,
                                )
                                Text(
                                    text = stringResource(R.string.mode_current),
                                    style = TownTheme.typography.badge.copy(
                                        fontSize = 9.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    ),
                                    color = colors.surface,
                                    maxLines = 1,
                                )
                            }
                        } else {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(6.dp)
                                    .size(14.dp)
                                    .clip(CircleShape)
                                    .background(colors.surface.copy(alpha = 0.85f))
                                    .border(1.25.dp, colors.inkSubtle.copy(alpha = 0.65f), CircleShape),
                            )
                        }
                    }

                    Text(
                        text = title,
                        style = TownTheme.typography.rowTitle.copy(
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                        ),
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )

                    Text(
                        text = summary,
                        style = TownTheme.typography.badge.copy(
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Normal,
                            lineHeight = 15.5.sp,
                        ),
                        color = colors.inkMuted,
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun LayoutWireframePreview(
    kind: InterfaceLayoutKind,
    selected: Boolean,
) {
    val colors = TownTheme.colors
    val ink = colors.ink
    val shape = RoundedCornerShape(8.dp)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(62.dp)
            .clip(shape)
            .background(colors.canvas.copy(alpha = 0.9f))
            .border(0.6.dp, colors.borderHairline, shape),
    ) {
        Canvas(modifier = Modifier.fillMaxWidth().height(62.dp)) {
            val w = size.width
            val h = size.height
            val dp1 = 1.dp.toPx()

            fun fillBox(x: Float, y: Float, bw: Float, bh: Float, radius: Float, alpha: Float) {
                drawRoundRect(
                    color = ink.copy(alpha = alpha),
                    topLeft = Offset(x, y),
                    size = Size(bw, bh),
                    cornerRadius = CornerRadius(radius, radius),
                )
            }

            if (kind == InterfaceLayoutKind.EVERYDAY) {
                // Calm single-column conversation + clean artifact preview card + composer bar
                fillBox(6 * dp1, 6 * dp1, w * 0.34f, 4.5f * dp1, 2 * dp1, if (selected) 0.36f else 0.24f)
                fillBox(w - 18 * dp1, 6 * dp1, 12 * dp1, 4.5f * dp1, 2 * dp1, 0.14f)

                fillBox(6 * dp1, 16 * dp1, w * 0.62f, 5 * dp1, 2 * dp1, 0.16f)
                fillBox(6 * dp1, 23 * dp1, w * 0.44f, 4 * dp1, 2 * dp1, 0.10f)

                fillBox(6 * dp1, 31 * dp1, w - 12 * dp1, 15 * dp1, 4 * dp1, if (selected) 0.09f else 0.06f)
                fillBox(11 * dp1, 35 * dp1, w * 0.32f, 3.5f * dp1, 1.5f * dp1, 0.26f)
                fillBox(11 * dp1, 40.5f * dp1, w * 0.52f, 2.5f * dp1, 1.2f * dp1, 0.14f)

                drawRoundRect(
                    color = ink.copy(alpha = if (selected) 0.28f else 0.18f),
                    topLeft = Offset(6 * dp1, h - 12 * dp1),
                    size = Size(w - 12 * dp1, 7.5f * dp1),
                    cornerRadius = CornerRadius(4 * dp1, 4 * dp1),
                    style = Stroke(width = dp1),
                )
            } else {
                // Engineering workbench: split rail + telemetry strip + chat/diff + terminal pane
                val railW = w * 0.20f
                fillBox(5 * dp1, 5 * dp1, railW, h - 10 * dp1, 3 * dp1, 0.07f)
                fillBox(8 * dp1, 9 * dp1, railW - 6 * dp1, 4 * dp1, 1.5f * dp1, 0.28f)
                fillBox(8 * dp1, 16 * dp1, railW - 8 * dp1, 3 * dp1, 1.5f * dp1, 0.16f)
                fillBox(8 * dp1, 22 * dp1, railW - 6 * dp1, 3 * dp1, 1.5f * dp1, 0.16f)
                fillBox(8 * dp1, 28 * dp1, railW - 10 * dp1, 3 * dp1, 1.5f * dp1, 0.14f)

                val mainX = railW + 9 * dp1
                val mainW = w - mainX - 5 * dp1
                fillBox(mainX, 5 * dp1, mainW * 0.28f, 4.5f * dp1, 2 * dp1, if (selected) 0.34f else 0.22f)
                fillBox(mainX + mainW * 0.32f, 5 * dp1, mainW * 0.24f, 4.5f * dp1, 2 * dp1, 0.16f)
                fillBox(mainX + mainW * 0.60f, 5 * dp1, mainW * 0.24f, 4.5f * dp1, 2 * dp1, 0.16f)

                fillBox(mainX, 13 * dp1, mainW, 21 * dp1, 3 * dp1, 0.06f)
                fillBox(mainX + 4 * dp1, 17 * dp1, mainW * 0.56f, 3.5f * dp1, 1.5f * dp1, 0.20f)
                fillBox(mainX + 4 * dp1, 23 * dp1, mainW * 0.72f, 3 * dp1, 1.5f * dp1, 0.14f)

                fillBox(mainX, 37 * dp1, mainW, h - 42 * dp1, 3 * dp1, if (selected) 0.14f else 0.10f)
                fillBox(mainX + 4 * dp1, 41 * dp1, mainW * 0.34f, 2.5f * dp1, dp1, 0.38f)
                fillBox(mainX + 4 * dp1, 46 * dp1, mainW * 0.58f, 2.5f * dp1, dp1, 0.24f)
                fillBox(mainX + 4 * dp1, 51 * dp1, mainW * 0.44f, 2.5f * dp1, dp1, 0.20f)
            }
        }
    }
}

/** Compact top-bar pill for symmetric one-tap Everyday <-> Engineering hot-switching. */
internal fun Modifier.interfaceLayoutCardSemantics(
    title: String,
    summary: String,
    isSelected: Boolean,
    currentBadgeLabel: String,
    onClick: () -> Unit,
): Modifier = this
    .clickable(role = Role.RadioButton, onClick = onClick)
    .clearAndSetSemantics {
        role = Role.RadioButton
        selected = isSelected
        if (isSelected) {
            stateDescription = currentBadgeLabel
        }
        contentDescription = "$title. $summary"
    }

internal fun Modifier.interfaceLayoutPillSemantics(
    shortLabel: String,
    switchA11y: String,
    onClick: () -> Unit,
): Modifier = this
    .clickable(role = Role.Button, onClick = onClick)
    .clearAndSetSemantics {
        role = Role.Button
        stateDescription = shortLabel
        contentDescription = switchA11y
    }

@Composable
internal fun InterfaceLayoutModePill(
    modifier: Modifier = Modifier,
) {
    val controls = LocalModes.current ?: return
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val isEveryday = controls.session.policy.isEveryday
    val shortLabel = stringResource(if (isEveryday) R.string.mode_everyday_short else R.string.mode_engineering_short)
    val switchA11y = stringResource(
        if (isEveryday) R.string.mode_switch_to_engineering else R.string.mode_switch_to_everyday,
    )

    Box(
        modifier = modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .interfaceLayoutPillSemantics(
                shortLabel = shortLabel,
                switchA11y = switchA11y,
            ) {
                haptics?.tick()
                controls.session.toggleMode()
            }
            .padding(horizontal = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .clip(CircleShape)
                .background(colors.muted)
                .border(0.6.dp, colors.borderHairline, CircleShape)
                .padding(horizontal = 9.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(if (isEveryday) colors.inkMuted else colors.infoDot),
            )
            Text(
                text = shortLabel,
                style = TownTheme.typography.badge.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium),
                color = colors.inkSecondary,
                maxLines = 1,
            )
        }
    }
}

/** One-tap symmetric hot-switch entry inside chat options sheets. */
@Composable
internal fun ModeMenuRow(onClose: () -> Unit = {}) {
    val controls = LocalModes.current ?: return
    val haptics = TownTheme.haptics
    val isEveryday = controls.session.policy.isEveryday
    TownSheetActionRow(
        iconRes = R.drawable.ic_graphite_monitor,
        label = stringResource(
            if (isEveryday) R.string.mode_switch_to_engineering else R.string.mode_switch_to_everyday,
        ),
        trailingText = stringResource(
            if (isEveryday) R.string.mode_everyday_short else R.string.mode_engineering_short,
        ),
        showChevron = false,
        onClick = {
            haptics?.tick()
            controls.session.toggleMode()
            onClose()
        },
    )
}

/** Retired passive exploration row retained as a no-op compatibility stub. */
@Composable
internal fun ExploreEntry() = Unit

/** Retired graduation invitation banner retained as a no-op compatibility stub. */
@Composable
internal fun ModeInvitation(idle: Boolean) = Unit

@Composable
internal fun ChatStatus(items: List<RoomAgentContextTelemetryDto>, onContext: () -> Unit) {
    val controls = LocalModes.current ?: return
    val core = controls.core
    val target = core.activeHost?.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.mode_target_unknown)
    val connection = stringResource(when {
        core.demoMode -> R.string.connect_demo_badge
        !core.online -> R.string.status_offline
        core.phase == "connecting" || core.phase == "reconnecting" -> R.string.status_reconnecting
        !core.isConnected -> R.string.status_disconnected
        core.activeRouteTier == "relay" -> R.string.settings_route_relay
        core.activeRouteTier == "tailscale" -> R.string.settings_route_tailscale
        core.activeRouteTier == "lan" && core.activeHost?.mode != "direct" -> R.string.settings_route_lan
        else -> R.string.mode_route_unknown
    })
    val inference = stringResource(when {
        !core.isConnected || core.demoMode || items.isEmpty() ||
            items.any { it.availability != ContextAvailability.EXACT } -> R.string.mode_inference_unknown
        items.all { it.isLocal } -> R.string.mode_inference_local
        items.none { it.isLocal } -> R.string.mode_inference_cloud
        else -> R.string.mode_inference_mixed
    })
    FlowRow(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        StatusAction("$target · $connection") { controls.tool(RootTab.MORE) }
        StatusAction(inference, onContext)
        if (controls.pending > 0) {
            StatusAction(stringResource(R.string.mode_pending, controls.pending)) { controls.tool(RootTab.LIVE) }
        }
    }
}

@Composable
internal fun SimpleActivityRow(pending: Int, rooms: RoomsScopeDto, onOpen: () -> Unit) {
    val busy = rooms.workingRoomIds.values.any { it } || rooms.runningTasksByRoom.values.any { it.isNotEmpty() }
    if (pending > 0 || busy) {
        Row(Modifier.padding(horizontal = 12.dp)) {
            StatusAction(
                if (pending > 0) stringResource(R.string.mode_pending, pending) else stringResource(R.string.mode_live),
                onOpen,
            )
        }
    }
}

@Composable
internal fun StatusAction(label: String, onClick: () -> Unit) {
    Row(
        modifier = Modifier.heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button, onClick = onClick).padding(horizontal = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = TownTheme.typography.meta, color = TownTheme.colors.inkSecondary)
    }
}
