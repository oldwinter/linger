package dev.oldwinter.lingerx.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.TerminalItemDto
import dev.oldwinter.lingerx.core.TerminalsController
import dev.oldwinter.lingerx.core.TerminalsLogic
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private enum class TerminalConfirmDialog {
    INTERRUPT,
    KILL,
    REMOVE,
    HIGH_RISK_ENTER,
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalDetailScreen(
    address: String,
    computerId: String,
    controller: TerminalsController,
    onBack: () -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
    showBackButton: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val context = LocalContext.current
    val detail by controller.detail.collectAsState()
    var confirmDialog by remember { mutableStateOf<TerminalConfirmDialog?>(null) }

    LaunchedEffect(address, computerId) {
        controller.openDetail(address = address, computerId = computerId)
    }
    DisposableEffect(address, computerId) {
        onDispose {
            controller.closeDetail()
        }
    }

    val term = detail.terminal ?: TerminalItemDto(address = address, state = "live")
    val isFinished = term.isStatusFinished
    val isBlocked = term.isStatusBlocked
    val isDestructiveBlock = TerminalsLogic.isDestructiveBlockKind(term.status)
    val localMachineLabel = stringResource(R.string.terminals_machine_local)
    val copiedToast = stringResource(R.string.terminals_toast_copied)
    val (statusLabel, statusDot) = terminalStatusPresentation(term)

    val verticalScroll = rememberScrollState()
    val horizontalScroll = rememberScrollState()

    LaunchedEffect(detail.scrollBottomSeq, detail.output.length) {
        if (detail.scrollBottomSeq > 0L) {
            verticalScroll.scrollTo(verticalScroll.maxValue)
        }
    }

    val headerAndPlate: @Composable (Modifier) -> Unit = { topMod ->
        Column(modifier = topMod.fillMaxWidth()) {
            // Header: identity + transport controls + contextual OSC banner
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(
                        start = if (showBackButton) 6.dp else 16.dp,
                        end = 12.dp,
                        top = 6.dp,
                        bottom = 8.dp,
                    ),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (showBackButton) {
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_back,
                            contentDescription = stringResource(R.string.common_close),
                            onClick = {
                                haptics?.tick()
                                onBack()
                            },
                        )
                    }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = term.resolvedDisplayName,
                        style = TownTheme.typography.subScreenTitle,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val meta = buildList {
                        add(term.resolvedApp)
                        add(term.resolvedMachine.ifBlank { localMachineLabel })
                        if (term.cwd.isNotBlank()) add(term.cwd)
                    }.joinToString(" · ")
                    Text(
                        text = meta,
                        style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                TownBadge(label = statusLabel, dotColor = statusDot)
            }

            // Transport & utility controls
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                LiveAttachPill(
                    active = detail.attachActive,
                    mode = detail.attachMode,
                    disabled = isFinished,
                    onClick = {
                        haptics?.tick()
                        controller.toggleLiveAttach()
                    },
                )
                Spacer(Modifier.weight(1f))
                if (detail.output.isNotBlank()) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_copy,
                        contentDescription = stringResource(R.string.terminals_detail_copy_output),
                        tint = colors.inkMuted,
                        onClick = {
                            haptics?.tick()
                            val cm = context.getSystemService(ClipboardManager::class.java)
                            cm?.setPrimaryClip(ClipData.newPlainText("terminal_output", detail.output))
                            onShowToast(copiedToast)
                        },
                    )
                }
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.common_refresh),
                    tint = colors.inkMuted,
                    onClick = {
                        haptics?.tick()
                        controller.refreshDetail()
                    },
                )
            }

            // Contextual OSC 7501 approval prompt or working progress banner
            if (isBlocked) {
                val blockedMsg = term.status?.msg?.takeIf { it.isNotBlank() }
                    ?: term.title.takeIf { it.isNotBlank() }
                    ?: stringResource(R.string.terminals_detail_blocked_fallback)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.warnSoft)
                        .border(0.75.dp, colors.warn.copy(alpha = 0.25f), RoundedCornerShape(10.dp))
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(colors.warn),
                        )
                        Text(
                            text = stringResource(R.string.terminals_detail_blocked_label),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.warnText,
                        )
                        terminalBlockKindLabel(term.status?.kind)?.let { kindLabel ->
                            TownBadge(label = kindLabel)
                        }
                    }
                    Text(
                        text = blockedMsg,
                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                        color = colors.ink,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            } else {
                val pct = term.resolvedProgress
                if (pct != null) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 10.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.muted)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        val msg = term.status?.msg?.trim().orEmpty()
                        if (msg.isNotBlank()) {
                            Text(
                                text = msg,
                                style = TownTheme.typography.badge,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            LinearProgressIndicator(
                                progress = { pct / 100f },
                                modifier = Modifier
                                    .weight(1f)
                                    .height(4.dp)
                                    .clip(RoundedCornerShape(2.dp)),
                                color = colors.infoDot,
                                trackColor = colors.surface,
                                drawStopIndicator = {},
                            )
                            Text(
                                text = "$pct%",
                                style = TownTheme.typography.badge.tabular(),
                                color = colors.info,
                            )
                        }
                    }
                }
            }

            if (!detail.error.isNullOrBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.dangerSoft)
                        .padding(horizontal = 11.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = detail.error.orEmpty(),
                        style = TownTheme.typography.badge,
                        color = colors.danger,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = stringResource(R.string.common_retry),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.danger,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(role = Role.Button) { controller.refreshDetail() }
                            .padding(horizontal = 6.dp, vertical = 4.dp),
                    )
                }
            }

            if (!detail.complete && detail.readWhy.isNotBlank()) {
                Text(
                    text = stringResource(R.string.terminals_detail_partial_hint, detail.readHow, detail.readWhy),
                    style = TownTheme.typography.badge,
                    color = colors.warnText,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(colors.warnSoft)
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                )
            }
        }

        // Warm obsidian monospace terminal plate (DESIGN.md 2.6 & 8.5)
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 4.dp),
        ) {
            val plateShape = RoundedCornerShape(14.dp)
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .clip(plateShape)
                    .background(colors.codePlateBg)
                    .border(0.75.dp, colors.codePlateBorder, plateShape),
            ) {
                // Plate header: stream status + toolbar
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.codePlateHeader),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val beaconColor = when (detail.attachMode) {
                            "websocket" -> colors.diffAdd
                            "polling" -> colors.diffHunk
                            else -> colors.codePlateMuted
                        }
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(beaconColor),
                        )
                        Text(
                            text = when (detail.attachMode) {
                                "websocket" -> stringResource(R.string.terminals_detail_stream_ws)
                                "polling" -> stringResource(R.string.terminals_detail_stream_poll)
                                else -> stringResource(R.string.terminals_detail_stream_off)
                            },
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.codePlateInk,
                        )
                        if (detail.lineCount > 0) {
                            Text(
                                text = "· " + stringResource(R.string.terminals_detail_lines_count, detail.lineCount),
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.codePlateMuted,
                            )
                        }
                        Spacer(Modifier.weight(1f))
                        if (detail.loading) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(13.dp),
                                strokeWidth = 1.6.dp,
                                color = colors.codePlateInk,
                            )
                        }
                    }

                    // Plate toolbar: scrollback depth, Find, Wrap/Pan, Bottom
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        PlateToolbarPill(
                            label = stringResource(R.string.terminals_detail_depth_lines, detail.readLines),
                            active = false,
                            onClick = {
                                haptics?.tick()
                                controller.cycleScrollbackDepth()
                            },
                        )
                        PlateToolbarPill(
                            label = stringResource(R.string.terminals_detail_search_btn),
                            active = detail.searchOpen,
                            onClick = {
                                haptics?.tick()
                                controller.toggleDetailSearch()
                            },
                        )
                        PlateToolbarPill(
                            label = stringResource(
                                if (detail.wrapLines) R.string.terminals_detail_wrap_on else R.string.terminals_detail_wrap_off,
                            ),
                            active = detail.wrapLines,
                            onClick = {
                                haptics?.tick()
                                controller.toggleDetailWrap()
                            },
                        )
                        PlateToolbarPill(
                            label = "\u2193 " + stringResource(R.string.terminals_detail_jump_bottom),
                            active = false,
                            onClick = {
                                haptics?.tick()
                                controller.requestScrollToBottom()
                            },
                        )
                    }

                    // Optional inline output filter strip inside plate header
                    val filtered = detail.filteredOutput
                    AnimatedVisibility(
                        visible = detail.searchOpen,
                        enter = expandVertically() + fadeIn(),
                        exit = shrinkVertically() + fadeOut(),
                    ) {
                        Column {
                            TownHairline(color = colors.codePlateBorder)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                BasicTextField(
                                    value = detail.searchQuery,
                                    onValueChange = { controller.setDetailSearchQuery(it) },
                                    singleLine = true,
                                    textStyle = TownTheme.typography.code.copy(
                                        fontSize = 12.sp,
                                        color = colors.codePlateInk,
                                    ),
                                    cursorBrush = SolidColor(colors.codePlateInk),
                                    modifier = Modifier
                                        .weight(1f)
                                        .clip(RoundedCornerShape(7.dp))
                                        .background(colors.codePlateBg)
                                        .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(7.dp))
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                    decorationBox = { inner ->
                                        Box(contentAlignment = Alignment.CenterStart) {
                                            if (detail.searchQuery.isEmpty()) {
                                                Text(
                                                    text = stringResource(R.string.terminals_detail_search_placeholder),
                                                    style = TownTheme.typography.code.copy(fontSize = 11.5.sp),
                                                    color = colors.codePlateMuted,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                            inner()
                                        }
                                    },
                                )
                                if (detail.searchQuery.isNotBlank()) {
                                    Text(
                                        text = stringResource(R.string.terminals_detail_filter_matches, filtered.matchCount),
                                        style = TownTheme.typography.badge.tabular(),
                                        color = colors.codePlateMuted,
                                    )
                                }
                            }
                        }
                    }

                    TownHairline(color = colors.codePlateBorder)
                }

                // Terminal screen / scrollback output viewport
                val filtered = detail.filteredOutput
                val displayed = filtered.text
                if (displayed.isBlank()) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .padding(14.dp),
                    ) {
                        Text(
                            text = if (detail.searchOpen && detail.searchQuery.isNotBlank()) {
                                stringResource(R.string.terminals_detail_filter_no_matches)
                            } else {
                                stringResource(R.string.terminals_detail_screen_empty)
                            },
                            style = TownTheme.typography.code,
                            color = colors.codePlateMuted,
                        )
                    }
                } else {
                    val viewportMod = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .verticalScroll(verticalScroll)
                        .then(if (detail.wrapLines) Modifier else Modifier.horizontalScroll(horizontalScroll))
                        .padding(horizontal = 12.dp, vertical = 10.dp)
                    SelectionContainer {
                        Box(modifier = viewportMod) {
                            Text(
                                text = displayed,
                                style = TownTheme.typography.code.copy(
                                    fontSize = 11.5.sp,
                                    lineHeight = 17.5.sp,
                                ),
                                color = colors.codePlateInk,
                                softWrap = detail.wrapLines,
                            )
                        }
                    }
                }
            }
        }
        }
    }

    val controlDeck: @Composable () -> Unit = {
        // Bottom live control dock: quick keycaps + prompt composer + Interrupt/Kill/Remove
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.surface)
                .navigationBarsPadding()
                .imePadding(),
        ) {
            TownHairline(color = colors.borderHairline)
            TownReadableContainer(maxWidth = adaptive.wideReadableMaxWidth) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                val keysDisabled = detail.actionBusy || isFinished

                // Primary tactile keycap row (44dp outer hit targets)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TerminalsLogic.PRIMARY_QUICK_KEYS.forEach { qk ->
                        val emphasize = qk.key == "enter" && isBlocked && !isDestructiveBlock
                        DetailKeycapButton(
                            label = qk.label,
                            primary = emphasize,
                            disabled = keysDisabled,
                            onClick = {
                                when {
                                    qk.requiresInterruptConfirm -> {
                                        haptics?.confirm()
                                        confirmDialog = TerminalConfirmDialog.INTERRUPT
                                    }
                                    qk.key == "enter" && isBlocked && isDestructiveBlock -> {
                                        haptics?.confirm()
                                        confirmDialog = TerminalConfirmDialog.HIGH_RISK_ENTER
                                    }
                                    else -> {
                                        haptics?.tick()
                                        controller.sendKeys(listOf(qk.key), qk.label)
                                    }
                                }
                            },
                        )
                    }
                    DetailKeycapButton(
                        label = stringResource(R.string.terminals_detail_more_keys_btn),
                        primary = detail.moreKeysOpen,
                        disabled = keysDisabled,
                        onClick = {
                            haptics?.tick()
                            controller.toggleMoreKeys()
                        },
                    )
                }

                // Expandable secondary keys row
                AnimatedVisibility(
                    visible = detail.moreKeysOpen,
                    enter = expandVertically() + fadeIn(),
                    exit = shrinkVertically() + fadeOut(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TerminalsLogic.EXTRA_QUICK_KEYS.forEach { ek ->
                            DetailKeycapButton(
                                label = ek.label,
                                primary = false,
                                disabled = keysDisabled,
                                onClick = {
                                    haptics?.tick()
                                    controller.sendKeys(listOf(ek.key), ek.label)
                                },
                            )
                        }
                    }
                }

                // Prompt input & Send row
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val canSend = !detail.actionBusy && !isFinished && detail.promptDraft.isNotBlank()
                    TownTextField(
                        value = detail.promptDraft,
                        onValueChange = { controller.setPromptDraft(it) },
                        placeholder = stringResource(R.string.terminals_detail_prompt_placeholder),
                        enabled = !detail.actionBusy && !isFinished,
                        showClearButton = false,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(
                            onSend = {
                                if (canSend) {
                                    haptics?.confirm()
                                    controller.sendPrompt()
                                }
                            },
                        ),
                        modifier = Modifier.weight(1f),
                    )
                    Box(
                        modifier = Modifier
                            .size(TownTheme.spacing.touchTarget)
                            .clip(CircleShape)
                            .clickable(enabled = canSend, role = Role.Button) {
                                haptics?.confirm()
                                controller.sendPrompt()
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(if (canSend) colors.ink else colors.muted),
                            contentAlignment = Alignment.Center,
                        ) {
                            TownIcon(
                                resId = R.drawable.ic_town_send_up,
                                contentDescription = stringResource(R.string.terminals_detail_send_btn),
                                size = 18.dp,
                                tint = if (canSend) colors.onPrimary else colors.inkSubtle,
                            )
                        }
                    }
                }

                // Lifecycle buttons: Interrupt (SIGINT) + Kill (live) OR Remove (finished)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (!isFinished) {
                        TownSecondaryButton(
                            label = stringResource(R.string.terminals_detail_interrupt_btn),
                            enabled = !detail.actionBusy,
                            onClick = { confirmDialog = TerminalConfirmDialog.INTERRUPT },
                            modifier = Modifier.weight(1f),
                        )
                        TownDestructiveButton(
                            label = stringResource(R.string.terminals_detail_kill_btn),
                            enabled = !detail.actionBusy,
                            onClick = { confirmDialog = TerminalConfirmDialog.KILL },
                            modifier = Modifier.weight(1f),
                        )
                    } else {
                        TownDestructiveButton(
                            label = stringResource(R.string.terminals_detail_remove_btn),
                            enabled = !detail.actionBusy,
                            onClick = { confirmDialog = TerminalConfirmDialog.REMOVE },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
            }
        }
    }

    val tabletopTop = adaptive.tabletopTopHeight
    if (adaptive.isTabletop && tabletopTop != null && !adaptive.supportsTwoPane) {
        TownTabletopLayout(
            topHalfHeight = tabletopTop,
            hingeGap = adaptive.tabletopHingeGap,
            seamColor = colors.canvas,
            modifier = modifier
                .fillMaxSize()
                .background(colors.canvasFlush),
            topPane = {
                headerAndPlate(Modifier.fillMaxSize().statusBarsPadding())
            },
            bottomPane = {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(colors.surface),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    controlDeck()
                }
            },
        )
    } else {
        Column(
            modifier = modifier
                .fillMaxSize()
                .background(colors.canvasFlush)
                .statusBarsPadding(),
        ) {
            headerAndPlate(Modifier.weight(1f))
            controlDeck()
        }
    }

    // Confirmation sheets
    val dismissConfirm = { confirmDialog = null }
    when (confirmDialog) {
        null -> Unit
        TerminalConfirmDialog.INTERRUPT -> TerminalConfirmSheet(
            title = stringResource(R.string.terminals_confirm_interrupt_title, term.resolvedDisplayName),
            body = stringResource(R.string.terminals_confirm_interrupt_body),
            confirmLabel = stringResource(R.string.terminals_confirm_interrupt_cta),
            destructive = true,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.interrupt()
            },
        )
        TerminalConfirmDialog.KILL -> TerminalConfirmSheet(
            title = stringResource(R.string.terminals_confirm_kill_title, term.resolvedDisplayName),
            body = stringResource(R.string.terminals_confirm_kill_body),
            confirmLabel = stringResource(R.string.terminals_confirm_kill_cta),
            destructive = true,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.kill()
            },
        )
        TerminalConfirmDialog.REMOVE -> TerminalConfirmSheet(
            title = stringResource(R.string.terminals_confirm_remove_title, term.resolvedDisplayName),
            body = stringResource(R.string.terminals_confirm_remove_body),
            confirmLabel = stringResource(R.string.terminals_confirm_remove_cta),
            destructive = true,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.remove(onRemoved = onBack)
            },
        )
        TerminalConfirmDialog.HIGH_RISK_ENTER -> TerminalConfirmSheet(
            title = stringResource(R.string.terminals_confirm_enter_title),
            body = term.status?.msg?.takeIf { it.isNotBlank() }
                ?: stringResource(R.string.terminals_detail_blocked_fallback),
            confirmLabel = stringResource(R.string.terminals_confirm_enter_cta),
            destructive = true,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.sendKeys(listOf("enter"), "Enter")
            },
        )
    }
}

@Composable
private fun LiveAttachPill(
    active: Boolean,
    mode: String,
    disabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val label = stringResource(
        if (active) R.string.terminals_detail_detach_btn else R.string.terminals_detail_attach_btn,
    )
    val bg = when {
        disabled -> colors.muted
        active -> colors.ink
        else -> colors.muted
    }
    val fg = when {
        disabled -> colors.inkSubtle
        active -> colors.onPrimary
        else -> colors.ink
    }
    val dotColor = when (mode) {
        "websocket" -> colors.diffAdd
        "polling" -> colors.diffHunk
        else -> colors.successDot
    }

    Box(
        modifier = Modifier
            .height(TownTheme.spacing.touchTarget)
            .clickable(enabled = !disabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .height(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(bg)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (active && !disabled) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
            } else {
                TownIcon(
                    resId = if (active) R.drawable.ic_town_pause else R.drawable.ic_town_play,
                    contentDescription = null,
                    size = 12.dp,
                    tint = fg,
                )
            }
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold, fontSize = 12.sp),
                color = fg,
            )
        }
    }
}

@Composable
private fun PlateToolbarPill(
    label: String,
    active: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(7.dp)
    Box(
        modifier = Modifier
            .defaultMinSize(minWidth = TownTheme.spacing.touchTarget, minHeight = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .height(28.dp)
                .clip(shape)
                .background(colors.codePlateBg)
                .border(
                    width = 0.75.dp,
                    color = if (active) colors.codePlateInk.copy(alpha = 0.45f) else colors.codePlateBorder,
                    shape = shape,
                )
                .padding(horizontal = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold, fontSize = 11.sp),
                color = colors.codePlateInk,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun DetailKeycapButton(
    label: String,
    primary: Boolean,
    disabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(7.dp)
    val bg = when {
        disabled -> colors.muted
        primary -> colors.ink
        else -> colors.surface
    }
    val fg = when {
        disabled -> colors.inkSubtle
        primary -> colors.onPrimary
        else -> colors.ink
    }
    val borderColor = when {
        disabled -> colors.borderHairline
        primary -> colors.ink
        else -> colors.borderHairline
    }

    Box(
        modifier = Modifier
            .defaultMinSize(minWidth = TownTheme.spacing.touchTarget, minHeight = TownTheme.spacing.touchTarget)
            .clickable(enabled = !disabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .height(34.dp)
                .defaultMinSize(minWidth = 38.dp)
                .clip(shape)
                .background(bg)
                .border(0.75.dp, borderColor, shape)
                .padding(horizontal = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.code.copy(
                    fontWeight = FontWeight.Medium,
                    fontSize = 12.sp,
                ),
                color = fg,
                maxLines = 1,
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TerminalConfirmSheet(
    title: String,
    body: String,
    confirmLabel: String,
    destructive: Boolean,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    TownModalSheet(onDismissRequest = onDismiss, title = title) {
        Text(
            text = body,
            style = TownTheme.typography.meta,
            color = TownTheme.colors.inkSecondary,
            modifier = Modifier.padding(bottom = 14.dp),
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TownSecondaryButton(
                label = stringResource(R.string.common_cancel),
                onClick = onDismiss,
                modifier = Modifier.weight(1f),
            )
            if (destructive) {
                TownDestructiveButton(
                    label = confirmLabel,
                    onClick = onConfirm,
                    modifier = Modifier.weight(1f),
                )
            } else {
                TownPrimaryButton(
                    label = confirmLabel,
                    onClick = onConfirm,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}
