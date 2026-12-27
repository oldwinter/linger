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
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.launch

private const val TERMINAL_OUTPUT_CHUNK_LINES = 40

private fun chunkTerminalOutput(
    text: String,
    linesPerChunk: Int = TERMINAL_OUTPUT_CHUNK_LINES,
): List<String> {
    if (text.isBlank()) return emptyList()
    val rawLines = text.split('\n')
    if (rawLines.size <= linesPerChunk) return listOf(text)
    val chunks = ArrayList<String>((rawLines.size + linesPerChunk - 1) / linesPerChunk)
    var index = 0
    while (index < rawLines.size) {
        val end = minOf(index + linesPerChunk, rawLines.size)
        chunks.add(rawLines.subList(index, end).joinToString("\n"))
        index = end
    }
    return chunks
}

private enum class TerminalConfirmDialog {
    INTERRUPT,
    KILL,
    REMOVE,
    HIGH_RISK_ENTER,
    HIGH_RISK_YES,
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun TerminalDetailScreen(
    address: String,
    computerId: String,
    controller: TerminalsController,
    onBack: () -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
    showBackButton: Boolean = true,
    onOpenWorkspace: ((cwd: String?) -> Unit)? = null,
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

    val filtered = detail.filteredOutput
    val displayed = filtered.text
    val outputChunks = remember(displayed) { chunkTerminalOutput(displayed) }

    val listState = rememberLazyListState()
    val coroutineScope = rememberCoroutineScope()
    var autoFollow by remember(address, computerId) { mutableStateOf(true) }
    var userScrolled by remember(address, computerId) { mutableStateOf(false) }
    var sharedHScrollPx by remember(address, computerId, detail.wrapLines) { mutableIntStateOf(0) }
    var activeHScrollChunk by remember(address, computerId, detail.wrapLines) { mutableStateOf<Int?>(null) }

    val isUserDragging by listState.interactionSource.collectIsDraggedAsState()
    val isAtBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val total = info.totalItemsCount
            if (total == 0) return@derivedStateOf true
            val lastVisible = info.visibleItemsInfo.lastOrNull() ?: return@derivedStateOf true
            lastVisible.index >= total - 1
        }
    }

    LaunchedEffect(isUserDragging) {
        if (isUserDragging) {
            userScrolled = true
        }
    }
    LaunchedEffect(isAtBottom, isUserDragging, userScrolled) {
        if (userScrolled && !isAtBottom) {
            autoFollow = false
        } else if (isAtBottom && !isUserDragging) {
            autoFollow = true
            userScrolled = false
        }
    }
    LaunchedEffect(detail.scrollBottomSeq, outputChunks.size, autoFollow) {
        if (autoFollow && outputChunks.isNotEmpty() && detail.scrollBottomSeq > 0L) {
            listState.scrollToItem(outputChunks.size)
        }
    }

    val jumpToBottom: () -> Unit = {
        haptics?.tick()
        autoFollow = true
        userScrolled = false
        controller.requestScrollToBottom()
        if (outputChunks.isNotEmpty()) {
            coroutineScope.launch {
                listState.animateScrollToItem(outputChunks.size)
            }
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
                            contentDescription = stringResource(R.string.common_back),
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
                if (onOpenWorkspace != null) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_folder,
                        contentDescription = stringResource(R.string.terminals_open_workspace_a11y),
                        tint = colors.inkMuted,
                        onClick = {
                            haptics?.tick()
                            onOpenWorkspace(term.cwd.takeIf { it.isNotBlank() })
                        },
                    )
                }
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
                TownNoticeBanner(
                    message = detail.error.orEmpty(),
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = { controller.refreshDetail() },
                    modifier = Modifier.padding(start = 10.dp),
                )
            }

            if (!detail.complete && detail.readWhy.isNotBlank()) {
                TownNoticeBanner(
                    message = stringResource(R.string.terminals_detail_partial_hint, detail.readHow, detail.readWhy),
                    isError = false,
                    isWarning = true,
                    modifier = Modifier.padding(start = 10.dp),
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
                            active = !autoFollow,
                            onClick = jumpToBottom,
                        )
                    }

                    // Optional inline output filter strip inside plate header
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
                                    .padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                BasicTextField(
                                    value = detail.searchQuery,
                                    onValueChange = { controller.setDetailSearchQuery(it) },
                                    singleLine = true,
                                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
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
                                if (detail.searchQuery.isNotEmpty()) {
                                    TownCompactIconButton(
                                        iconRes = R.drawable.ic_town_close,
                                        contentDescription = stringResource(R.string.common_clear),
                                        tint = colors.codePlateMuted,
                                        iconSize = 15.dp,
                                        onClick = {
                                            haptics?.tick()
                                            controller.setDetailSearchQuery("")
                                        },
                                    )
                                }
                            }
                        }
                    }

                    TownHairline(color = colors.codePlateBorder)
                }

                // Virtualized terminal screen / scrollback output viewport
                if (outputChunks.isEmpty()) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .imeNestedScroll()
                            .verticalScroll(rememberScrollState())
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
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                    ) {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .fillMaxSize()
                                .imeNestedScroll(),
                            contentPadding = PaddingValues(vertical = 10.dp),
                        ) {
                            itemsIndexed(
                                items = outputChunks,
                                key = { idx, _ -> "term_chunk_$idx" },
                            ) { idx, chunkText ->
                                TerminalOutputChunk(
                                    text = chunkText,
                                    wrapLines = detail.wrapLines,
                                    sharedHScrollPx = sharedHScrollPx,
                                    isHorizontalDriver = activeHScrollChunk == idx,
                                    onBecomeHorizontalDriver = { activeHScrollChunk = idx },
                                    onHorizontalScrollChanged = { sharedHScrollPx = it },
                                )
                            }
                            item(key = "__bottom_sentinel__") {
                                Spacer(Modifier.height(1.dp))
                            }
                        }

                        androidx.compose.animation.AnimatedVisibility(
                            visible = !autoFollow,
                            enter = fadeIn(),
                            exit = fadeOut(),
                            modifier = Modifier
                                .align(Alignment.BottomEnd)
                                .padding(10.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .defaultMinSize(
                                        minWidth = TownTheme.spacing.touchTarget,
                                        minHeight = TownTheme.spacing.touchTarget,
                                    )
                                    .clip(TownTheme.shapes.pill)
                                    .clickable(role = Role.Button, onClick = jumpToBottom),
                                contentAlignment = Alignment.Center,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .heightIn(min = 32.dp)
                                        .clip(TownTheme.shapes.pill)
                                        .background(colors.codePlateHeader)
                                        .border(0.75.dp, colors.codePlateBorder, TownTheme.shapes.pill)
                                        .padding(horizontal = 12.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(
                                        text = "\u2193",
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.codePlateInk,
                                    )
                                    Text(
                                        text = stringResource(R.string.terminals_detail_jump_bottom),
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.codePlateInk,
                                        maxLines = 1,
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
                if (!isFinished) {
                    TownSecondaryButton(
                        label = stringResource(if (detail.canControl) R.string.terminals_release_control else R.string.terminals_take_control),
                        enabled = detail.attachActive && (detail.attachMode == "websocket" || detail.attachMode == "polling") && !detail.actionBusy,
                        onClick = { controller.toggleControl() },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (!detail.canControl && !isFinished) return@Column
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
                                    qk.key == "y" && isBlocked && isDestructiveBlock -> {
                                        haptics?.confirm()
                                        confirmDialog = TerminalConfirmDialog.HIGH_RISK_YES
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
        TerminalConfirmDialog.INTERRUPT -> TownConfirmSheet(
            title = stringResource(R.string.terminals_confirm_interrupt_title, term.resolvedDisplayName),
            body = stringResource(R.string.terminals_confirm_interrupt_body),
            confirmLabel = stringResource(R.string.terminals_confirm_interrupt_cta),
            destructive = true,
            loading = detail.actionBusy,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.interrupt()
            },
        )
        TerminalConfirmDialog.KILL -> TownConfirmSheet(
            title = stringResource(R.string.terminals_confirm_kill_title, term.resolvedDisplayName),
            body = stringResource(R.string.terminals_confirm_kill_body),
            confirmLabel = stringResource(R.string.terminals_confirm_kill_cta),
            destructive = true,
            loading = detail.actionBusy,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.kill()
            },
        )
        TerminalConfirmDialog.REMOVE -> TownConfirmSheet(
            title = stringResource(R.string.terminals_confirm_remove_title, term.resolvedDisplayName),
            body = stringResource(R.string.terminals_confirm_remove_body),
            confirmLabel = stringResource(R.string.terminals_confirm_remove_cta),
            destructive = true,
            loading = detail.actionBusy,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.remove(onRemoved = onBack)
            },
        )
        TerminalConfirmDialog.HIGH_RISK_ENTER -> TownConfirmSheet(
            title = stringResource(R.string.terminals_confirm_enter_title),
            body = term.status?.msg?.takeIf { it.isNotBlank() }
                ?: stringResource(R.string.terminals_detail_blocked_fallback),
            confirmLabel = stringResource(R.string.terminals_confirm_enter_cta),
            destructive = true,
            loading = detail.actionBusy,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.sendKeys(listOf("enter"), "Enter")
            },
        )
        TerminalConfirmDialog.HIGH_RISK_YES -> TownConfirmSheet(
            title = stringResource(R.string.terminals_confirm_enter_title),
            body = term.status?.msg?.takeIf { it.isNotBlank() }
                ?: stringResource(R.string.terminals_detail_blocked_fallback),
            confirmLabel = stringResource(R.string.terminals_confirm_key_cta, "y"),
            destructive = true,
            loading = detail.actionBusy,
            onDismiss = dismissConfirm,
            onConfirm = {
                dismissConfirm()
                controller.sendKeys(listOf("y"), "y")
            },
        )
    }
}

@Composable
private fun TerminalOutputChunk(
    text: String,
    wrapLines: Boolean,
    sharedHScrollPx: Int,
    isHorizontalDriver: Boolean,
    onBecomeHorizontalDriver: () -> Unit,
    onHorizontalScrollChanged: (Int) -> Unit,
) {
    val colors = TownTheme.colors
    if (wrapLines) {
        SelectionContainer {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp),
            ) {
                Text(
                    text = text,
                    style = TownTheme.typography.code.copy(
                        fontSize = 11.5.sp,
                        lineHeight = 17.5.sp,
                    ),
                    color = colors.codePlateInk,
                    softWrap = true,
                )
            }
        }
    } else {
        val hScroll = rememberScrollState()
        val isDragged by hScroll.interactionSource.collectIsDraggedAsState()
        LaunchedEffect(isDragged) {
            if (isDragged) {
                onBecomeHorizontalDriver()
            }
        }
        LaunchedEffect(hScroll.value, isHorizontalDriver) {
            if (isHorizontalDriver) {
                onHorizontalScrollChanged(hScroll.value)
            }
        }
        LaunchedEffect(sharedHScrollPx, hScroll.maxValue, isHorizontalDriver) {
            if (!isHorizontalDriver) {
                val target = sharedHScrollPx.coerceAtMost(hScroll.maxValue)
                if (hScroll.value != target) {
                    hScroll.scrollTo(target)
                }
            }
        }
        SelectionContainer {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(hScroll)
                    .padding(horizontal = 12.dp),
            ) {
                Text(
                    text = text,
                    style = TownTheme.typography.code.copy(
                        fontSize = 11.5.sp,
                        lineHeight = 17.5.sp,
                    ),
                    color = colors.codePlateInk,
                    softWrap = false,
                )
            }
        }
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
        "websocket" -> colors.onPrimarySuccessDot
        "polling" -> colors.onPrimaryInfoDot
        else -> colors.onPrimarySuccessDot
    }

    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(enabled = !disabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 32.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(bg)
                .padding(horizontal = 12.dp, vertical = 4.dp),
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
                .heightIn(min = 28.dp)
                .clip(shape)
                .background(colors.codePlateBg)
                .border(
                    width = 0.75.dp,
                    color = if (active) colors.codePlateInk.copy(alpha = 0.45f) else colors.codePlateBorder,
                    shape = shape,
                )
                .padding(horizontal = 10.dp, vertical = 4.dp),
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
                .heightIn(min = 34.dp)
                .defaultMinSize(minWidth = 38.dp)
                .clip(shape)
                .background(bg)
                .border(0.75.dp, borderColor, shape)
                .padding(horizontal = 10.dp, vertical = 4.dp),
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
