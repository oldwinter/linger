package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.CompanionSurfacesController
import dev.oldwinter.lingerx.core.PinnedCardsFilter
import dev.oldwinter.lingerx.core.PinnedCardsHelpers
import dev.oldwinter.lingerx.core.PinnedWidgetDto
import dev.oldwinter.lingerx.core.PinnedWidgetMetricDto
import dev.oldwinter.lingerx.core.PinnedWidgetMetricTone
import dev.oldwinter.lingerx.core.PinnedWidgetSizePreset
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private sealed interface PinnedCardSheet {
    data object Create : PinnedCardSheet
    data class Edit(val card: PinnedWidgetDto) : PinnedCardSheet
    data class ConfirmDelete(val card: PinnedWidgetDto) : PinnedCardSheet
}

private data class EditableMetricRow(
    val label: String = "",
    val value: String = "",
    val tone: PinnedWidgetMetricTone = PinnedWidgetMetricTone.NEUTRAL,
)

/**
 * Pinned Live Widget Cards Wall:
 *   - Filter pills (All / Desktop) + capacity metadata
 *   - Live summary metric tiles tinted strictly via [TownTheme.colors] semantic tones
 *   - Size preset badges (Compact / Medium / Wide)
 *   - Create, Edit, and Delete confirmation modal sheets
 *   - Direct jump to each card's linked room
 */
@Composable
fun PinnedCardsScreen(
    controller: CompanionSurfacesController,
    availableRooms: List<RoomListItemDto>,
    onBack: () -> Unit,
    onOpenRoom: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val state by controller.pinnedCards.collectAsState()
    var activeSheet by remember { mutableStateOf<PinnedCardSheet?>(null) }

    val roomNamesById = remember(availableRooms) {
        availableRooms.associate { it.id to it.name }
    }

    LaunchedEffect(Unit) {
        if (!state.loaded && !state.loading) {
            controller.loadPinnedCards(refresh = true)
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .navigationBarsPadding(),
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
                    text = stringResource(R.string.companion_pinned_title),
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = stringResource(
                        R.string.companion_pinned_capacity,
                        state.items.size,
                        state.maxWidgets,
                        state.desktopPinnedCount,
                        state.maxDesktopPinned,
                    ),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                )
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.common_refresh),
                onClick = {
                    haptics?.tick()
                    controller.loadPinnedCards(refresh = true)
                },
            )
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_plus,
                contentDescription = stringResource(R.string.companion_pinned_create_a11y),
                onClick = {
                    haptics?.tick()
                    activeSheet = PinnedCardSheet.Create
                },
            )
        }

        // Filter pills strip
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.canvasFlush)
                .padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PinnedFilterPill(
                label = stringResource(R.string.companion_pinned_filter_all, state.items.size),
                selected = state.filter == PinnedCardsFilter.ALL,
                onClick = {
                    haptics?.tick()
                    controller.setPinnedCardsFilter(PinnedCardsFilter.ALL)
                },
            )
            PinnedFilterPill(
                label = stringResource(
                    R.string.companion_pinned_filter_desktop,
                    state.desktopPinnedCount,
                    state.maxDesktopPinned,
                ),
                selected = state.filter == PinnedCardsFilter.DESKTOP,
                onClick = {
                    haptics?.tick()
                    controller.setPinnedCardsFilter(PinnedCardsFilter.DESKTOP)
                },
            )
        }
        TownHairline(color = colors.borderHairline)

        if (!state.error.isNullOrBlank()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp)
                    .clip(TownTheme.shapes.control)
                    .background(colors.dangerSoft)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_alert,
                    contentDescription = null,
                    size = 16.dp,
                    tint = colors.danger,
                )
                Text(
                    text = state.error.orEmpty(),
                    style = TownTheme.typography.meta,
                    color = colors.danger,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        val visible = state.visibleItems
        when {
            state.loading && state.items.isEmpty() -> {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(24.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            }

            visible.isEmpty() -> {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(48.dp)
                                .clip(CircleShape)
                                .background(colors.muted),
                            contentAlignment = Alignment.Center,
                        ) {
                            TownIcon(
                                resId = R.drawable.ic_town_pin,
                                contentDescription = null,
                                size = 22.dp,
                                tint = colors.inkMuted,
                            )
                        }
                        Text(
                            text = stringResource(
                                if (state.filter == PinnedCardsFilter.DESKTOP) {
                                    R.string.companion_pinned_empty_desktop_title
                                } else {
                                    R.string.companion_pinned_empty_title
                                },
                            ),
                            style = TownTheme.typography.cardTitle,
                            color = colors.ink,
                        )
                        Text(
                            text = stringResource(
                                if (state.filter == PinnedCardsFilter.DESKTOP) {
                                    R.string.companion_pinned_empty_desktop_body
                                } else {
                                    R.string.companion_pinned_empty_body
                                },
                            ),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                        Spacer(Modifier.height(4.dp))
                        TownPrimaryButton(
                            label = stringResource(R.string.companion_pinned_create_cta),
                            leadingIconRes = R.drawable.ic_town_plus,
                            onClick = { activeSheet = PinnedCardSheet.Create },
                        )
                    }
                }
            }

            else -> {
                val adaptive = TownTheme.adaptive
                val useTwoColumns = adaptive.gridColumns >= 2
                val groupedRows = remember(visible, useTwoColumns) {
                    buildList<List<PinnedWidgetDto>> {
                        if (!useTwoColumns) {
                            visible.forEach { add(listOf(it)) }
                        } else {
                            var pendingSingle: PinnedWidgetDto? = null
                            for (card in visible) {
                                val isWide = card.sizePreset.equals(PinnedWidgetSizePreset.WIDE.wire, ignoreCase = true)
                                if (isWide) {
                                    pendingSingle?.let {
                                        add(listOf(it))
                                        pendingSingle = null
                                    }
                                    add(listOf(card))
                                } else if (pendingSingle == null) {
                                    pendingSingle = card
                                } else {
                                    add(listOf(pendingSingle, card))
                                    pendingSingle = null
                                }
                            }
                            pendingSingle?.let { add(listOf(it)) }
                        }
                    }
                }
                TownReadableContainer(
                    maxWidth = adaptive.wideReadableMaxWidth,
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                ) {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(
                            horizontal = adaptive.pageHorizontalPadding,
                            vertical = 14.dp,
                        ),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        items(
                            items = groupedRows,
                            key = { row -> row.joinToString(":") { it.id } },
                        ) { row ->
                            if (row.size == 2) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    row.forEach { card ->
                                        Box(modifier = Modifier.weight(1f)) {
                                            PinnedWidgetCardView(
                                                card = card,
                                                roomName = roomNamesById[card.sourceRoomId],
                                                onEdit = {
                                                    haptics?.tick()
                                                    activeSheet = PinnedCardSheet.Edit(card)
                                                },
                                                onJumpToRoom = {
                                                    if (card.sourceRoomId.isNotBlank()) {
                                                        haptics?.tick()
                                                        onOpenRoom(card.sourceRoomId)
                                                    }
                                                },
                                            )
                                        }
                                    }
                                }
                            } else {
                                val card = row.first()
                                PinnedWidgetCardView(
                                    card = card,
                                    roomName = roomNamesById[card.sourceRoomId],
                                    onEdit = {
                                        haptics?.tick()
                                        activeSheet = PinnedCardSheet.Edit(card)
                                    },
                                    onJumpToRoom = {
                                        if (card.sourceRoomId.isNotBlank()) {
                                            haptics?.tick()
                                            onOpenRoom(card.sourceRoomId)
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    // Create / Edit / Delete confirmation sheets
    when (val sheet = activeSheet) {
        PinnedCardSheet.Create -> {
            PinnedCardEditorSheet(
                existing = null,
                availableRooms = availableRooms,
                desktopCount = state.desktopPinnedCount,
                maxDesktop = state.maxDesktopPinned,
                saving = state.mutating,
                onDismiss = { activeSheet = null },
                onSave = { title, headline, roomId, preset, desktopPinned, metrics ->
                    controller.createPinnedCard(
                        title = title,
                        headline = headline,
                        sourceRoomId = roomId,
                        sizePreset = preset,
                        desktopPinned = desktopPinned,
                        metrics = metrics,
                    ) { ok ->
                        if (ok) activeSheet = null
                    }
                },
                onRequestDelete = null,
                onJumpToRoom = null,
            )
        }

        is PinnedCardSheet.Edit -> {
            PinnedCardEditorSheet(
                existing = sheet.card,
                availableRooms = availableRooms,
                desktopCount = state.desktopPinnedCount,
                maxDesktop = state.maxDesktopPinned,
                saving = state.mutating,
                onDismiss = { activeSheet = null },
                onSave = { title, headline, _, preset, desktopPinned, metrics ->
                    controller.updatePinnedCard(
                        widgetId = sheet.card.id,
                        title = title,
                        headline = headline,
                        sizePreset = preset,
                        desktopPinned = desktopPinned,
                        metrics = metrics,
                    ) { ok ->
                        if (ok) activeSheet = null
                    }
                },
                onRequestDelete = { activeSheet = PinnedCardSheet.ConfirmDelete(sheet.card) },
                onJumpToRoom = sheet.card.sourceRoomId.takeIf { it.isNotBlank() }?.let { roomId ->
                    {
                        activeSheet = null
                        onOpenRoom(roomId)
                    }
                },
            )
        }

        is PinnedCardSheet.ConfirmDelete -> {
            TownModalSheet(
                onDismissRequest = { activeSheet = null },
                title = stringResource(R.string.companion_pinned_delete_confirm_title),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    Text(
                        text = stringResource(R.string.companion_pinned_delete_confirm_body, sheet.card.title),
                        style = TownTheme.typography.body,
                        color = colors.inkSecondary,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownSecondaryButton(
                            label = stringResource(R.string.common_cancel),
                            enabled = !state.mutating,
                            onClick = { activeSheet = null },
                            modifier = Modifier.weight(1f),
                        )
                        TownDestructiveButton(
                            label = stringResource(R.string.companion_pinned_delete_btn),
                            loading = state.mutating,
                            enabled = !state.mutating,
                            onClick = {
                                controller.deletePinnedCard(sheet.card.id) { ok ->
                                    if (ok) activeSheet = null
                                }
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        null -> Unit
    }
}

@Composable
private fun PinnedFilterPill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(TownTheme.shapes.pill)
            .clickable(role = Role.Tab, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .clip(TownTheme.shapes.pill)
                .background(if (selected) colors.ink else colors.muted)
                .border(
                    width = 0.75.dp,
                    color = if (selected) colors.ink else colors.borderHairline,
                    shape = TownTheme.shapes.pill,
                )
                .padding(horizontal = 13.dp, vertical = 7.dp),
        ) {
            Text(
                text = label,
                style = TownTheme.typography.badge.tabular().copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = if (selected) colors.onPrimary else colors.inkSecondary,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun PinnedWidgetCardView(
    card: PinnedWidgetDto,
    roomName: String?,
    onEdit: () -> Unit,
    onJumpToRoom: () -> Unit,
) {
    val colors = TownTheme.colors
    val preset = card.resolvedSizePreset
    val verticalPad = if (preset == PinnedWidgetSizePreset.COMPACT) 12.dp else 14.dp

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .clickable(role = Role.Button, onClick = onEdit)
            .padding(horizontal = 14.dp, vertical = verticalPad),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Header row: pin icon + title + desktop & size badges
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_pin,
                contentDescription = null,
                size = 15.dp,
                tint = colors.ink,
            )
            Text(
                text = card.title,
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (card.desktopPinned) {
                TownBadge(
                    label = stringResource(R.string.companion_pinned_desktop_badge),
                    dotColor = colors.successDot,
                )
            }
            TownBadge(label = sizePresetLabel(preset))
        }

        // Summary headline or plain fallback
        val subtitle = card.summary.headline.ifBlank {
            if (card.summary.metrics.isEmpty()) {
                card.plainFallback.ifBlank { stringResource(R.string.companion_pinned_no_summary) }
            } else {
                ""
            }
        }
        if (subtitle.isNotBlank()) {
            Text(
                text = subtitle,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = if (preset == PinnedWidgetSizePreset.WIDE) 3 else 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        // Semantic metric tiles grid
        val metrics = card.summary.metrics
        if (metrics.isNotEmpty()) {
            val cols = PinnedCardsHelpers.metricColumnsForPreset(preset, metrics.size)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                metrics.chunked(cols).forEach { rowMetrics ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        rowMetrics.forEach { metric ->
                            PinnedMetricTile(
                                metric = metric,
                                modifier = Modifier.weight(1f),
                            )
                        }
                        repeat(cols - rowMetrics.size) {
                            Spacer(modifier = Modifier.weight(1f))
                        }
                    }
                }
            }
        }

        // Footer row: updated label + jump to room + edit hint
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            val updatedText = card.summary.updatedLabel.ifBlank {
                formatCompactTimestamp(card.updatedAt)
            }
            Text(
                text = updatedText,
                style = TownTheme.typography.badge.tabular(),
                color = colors.inkSubtle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (card.sourceRoomId.isNotBlank()) {
                    Box(
                        modifier = Modifier
                            .heightIn(min = 32.dp)
                            .clip(TownTheme.shapes.control)
                            .background(colors.muted)
                            .clickable(role = Role.Button, onClick = onJumpToRoom)
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            TownIcon(
                                resId = R.drawable.ic_town_rooms,
                                contentDescription = null,
                                size = 13.dp,
                                tint = colors.ink,
                            )
                            Text(
                                text = roomName?.takeIf { it.isNotBlank() }
                                    ?: stringResource(R.string.companion_pinned_jump_room),
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
                Text(
                    text = stringResource(R.string.companion_pinned_edit_hint),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.inkSecondary,
                )
            }
        }
    }
}

@Composable
private fun PinnedMetricTile(
    metric: PinnedWidgetMetricDto,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val (bg, dot, valueColor) = when (metric.resolvedTone) {
        PinnedWidgetMetricTone.POSITIVE -> Triple(colors.successSoft, colors.successDot, colors.successText)
        PinnedWidgetMetricTone.WARNING -> Triple(colors.warnSoft, colors.warn, colors.warnText)
        PinnedWidgetMetricTone.DANGER -> Triple(colors.dangerSoft, colors.dangerDot, colors.danger)
        PinnedWidgetMetricTone.NEUTRAL -> Triple(colors.muted, colors.inkSubtle, colors.ink)
    }

    Column(
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .background(bg)
            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(dot),
            )
            Text(
                text = metric.label,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Text(
            text = metric.value,
            style = TownTheme.typography.cardTitle.tabular().copy(fontSize = 15.sp),
            color = valueColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun PinnedCardEditorSheet(
    existing: PinnedWidgetDto?,
    availableRooms: List<RoomListItemDto>,
    desktopCount: Int,
    maxDesktop: Int,
    saving: Boolean,
    onDismiss: () -> Unit,
    onSave: (
        title: String,
        headline: String,
        roomId: String,
        preset: PinnedWidgetSizePreset,
        desktopPinned: Boolean,
        metrics: List<PinnedWidgetMetricDto>,
    ) -> Unit,
    onRequestDelete: (() -> Unit)?,
    onJumpToRoom: (() -> Unit)?,
) {
    val colors = TownTheme.colors
    val isEdit = existing != null
    var title by remember(existing?.id) { mutableStateOf(existing?.title.orEmpty()) }
    var headline by remember(existing?.id) { mutableStateOf(existing?.summary?.headline.orEmpty()) }
    var selectedRoomId by remember(existing?.id, availableRooms) {
        mutableStateOf(
            existing?.sourceRoomId?.takeIf { it.isNotBlank() }
                ?: availableRooms.firstOrNull()?.id.orEmpty(),
        )
    }
    var sizePreset by remember(existing?.id) {
        mutableStateOf(existing?.resolvedSizePreset ?: PinnedWidgetSizePreset.MEDIUM)
    }
    var desktopPinned by remember(existing?.id) { mutableStateOf(existing?.desktopPinned ?: false) }

    val metrics = remember(existing?.id) {
        mutableStateListOf<EditableMetricRow>().apply {
            existing?.summary?.metrics?.forEach { m ->
                add(EditableMetricRow(label = m.label, value = m.value, tone = m.resolvedTone))
            }
        }
    }

    val canToggleDesktop = PinnedCardsHelpers.canEnableDesktopPin(existing, desktopCount, maxDesktop)

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(
            if (isEdit) R.string.companion_pinned_sheet_edit else R.string.companion_pinned_sheet_create,
        ),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TownTextField(
                value = title,
                onValueChange = { title = it },
                label = stringResource(R.string.companion_pinned_field_title),
                placeholder = stringResource(R.string.companion_pinned_field_title_placeholder),
                enabled = !saving,
            )

            TownTextField(
                value = headline,
                onValueChange = { headline = it },
                label = stringResource(R.string.companion_pinned_field_headline),
                placeholder = stringResource(R.string.companion_pinned_field_headline_placeholder),
                singleLine = false,
                maxLines = 3,
                enabled = !saving,
            )

            // Room selector when creating a card
            if (!isEdit && availableRooms.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.companion_pinned_field_room),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        availableRooms.take(8).forEach { room ->
                            val picked = room.id == selectedRoomId
                            Box(
                                modifier = Modifier
                                    .clip(TownTheme.shapes.pill)
                                    .background(if (picked) colors.ink else colors.muted)
                                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.pill)
                                    .clickable(enabled = !saving, role = Role.RadioButton) {
                                        selectedRoomId = room.id
                                    }
                                    .padding(horizontal = 12.dp, vertical = 7.dp),
                            ) {
                                Text(
                                    text = room.name,
                                    style = TownTheme.typography.badge,
                                    color = if (picked) colors.onPrimary else colors.inkSecondary,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }
            }

            // Size preset selector
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.companion_pinned_field_size),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                TownSegmentedPill(
                    options = listOf(
                        PinnedWidgetSizePreset.COMPACT.wire to stringResource(R.string.companion_pinned_size_compact),
                        PinnedWidgetSizePreset.MEDIUM.wire to stringResource(R.string.companion_pinned_size_medium),
                        PinnedWidgetSizePreset.WIDE.wire to stringResource(R.string.companion_pinned_size_wide),
                    ),
                    selectedKey = sizePreset.wire,
                    onSelect = { sizePreset = PinnedWidgetSizePreset.fromWire(it) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            // Metrics editor (up to 4 quick rows)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = stringResource(R.string.companion_pinned_field_metrics),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    if (metrics.size < 4) {
                        Box(
                            modifier = Modifier
                                .clip(TownTheme.shapes.pill)
                                .background(colors.muted)
                                .clickable(enabled = !saving, role = Role.Button) {
                                    metrics.add(EditableMetricRow())
                                }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.companion_pinned_add_metric),
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                color = colors.ink,
                            )
                        }
                    }
                }

                metrics.forEachIndexed { idx, row ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.control)
                            .background(colors.canvas)
                            .border(0.5.dp, colors.borderHairline, TownTheme.shapes.control)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            TownTextField(
                                value = row.label,
                                onValueChange = { metrics[idx] = row.copy(label = it) },
                                placeholder = stringResource(R.string.companion_pinned_metric_label_placeholder),
                                showClearButton = false,
                                enabled = !saving,
                                modifier = Modifier.weight(1f),
                            )
                            TownTextField(
                                value = row.value,
                                onValueChange = { metrics[idx] = row.copy(value = it) },
                                placeholder = stringResource(R.string.companion_pinned_metric_value_placeholder),
                                showClearButton = false,
                                enabled = !saving,
                                modifier = Modifier.weight(1f),
                            )
                            TownCompactIconButton(
                                iconRes = R.drawable.ic_town_trash,
                                contentDescription = stringResource(R.string.companion_pinned_remove_metric_a11y),
                                onClick = { metrics.removeAt(idx) },
                                tint = colors.danger,
                                iconSize = 16.dp,
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            PinnedWidgetMetricTone.entries.forEach { tone ->
                                val selected = row.tone == tone
                                val toneDot = when (tone) {
                                    PinnedWidgetMetricTone.POSITIVE -> colors.successDot
                                    PinnedWidgetMetricTone.WARNING -> colors.warn
                                    PinnedWidgetMetricTone.DANGER -> colors.dangerDot
                                    PinnedWidgetMetricTone.NEUTRAL -> colors.inkSubtle
                                }
                                Box(
                                    modifier = Modifier
                                        .weight(1f)
                                        .clip(TownTheme.shapes.control)
                                        .background(if (selected) colors.ink else colors.muted)
                                        .clickable(enabled = !saving, role = Role.RadioButton) {
                                            metrics[idx] = row.copy(tone = tone)
                                        }
                                        .padding(vertical = 6.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .size(6.dp)
                                                .clip(CircleShape)
                                                .background(toneDot),
                                        )
                                        Text(
                                            text = metricToneLabel(tone),
                                            style = TownTheme.typography.badge,
                                            color = if (selected) colors.onPrimary else colors.inkSecondary,
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Desktop floating pin toggle
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(TownTheme.shapes.control)
                    .background(colors.canvas)
                    .border(0.5.dp, colors.borderHairline, TownTheme.shapes.control)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = stringResource(R.string.companion_pinned_desktop_toggle),
                        style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(
                            R.string.companion_pinned_desktop_toggle_sub,
                            desktopCount,
                            maxDesktop,
                        ),
                        style = TownTheme.typography.badge.tabular(),
                        color = colors.inkMuted,
                    )
                }
                Switch(
                    checked = desktopPinned,
                    onCheckedChange = { desktopPinned = it },
                    enabled = !saving && (desktopPinned || canToggleDesktop),
                    colors = SwitchDefaults.colors(
                        checkedThumbColor = colors.onPrimary,
                        checkedTrackColor = colors.ink,
                        uncheckedThumbColor = colors.surface,
                        uncheckedTrackColor = colors.mutedHover,
                        uncheckedBorderColor = colors.borderHairline,
                    ),
                )
            }

            TownPrimaryButton(
                label = stringResource(
                    if (isEdit) R.string.companion_pinned_save_btn else R.string.companion_pinned_create_btn,
                ),
                loading = saving,
                enabled = !saving && title.isNotBlank(),
                onClick = {
                    val outMetrics = metrics
                        .filter { it.label.isNotBlank() && it.value.isNotBlank() }
                        .map { PinnedWidgetMetricDto(it.label.trim(), it.value.trim(), it.tone.wire) }
                    onSave(
                        title.trim(),
                        headline.trim(),
                        selectedRoomId,
                        sizePreset,
                        desktopPinned,
                        outMetrics,
                    )
                },
                modifier = Modifier.fillMaxWidth(),
            )

            if (onJumpToRoom != null || onRequestDelete != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (onJumpToRoom != null) {
                        TownSecondaryButton(
                            label = stringResource(R.string.companion_pinned_jump_room),
                            leadingIconRes = R.drawable.ic_town_rooms,
                            enabled = !saving,
                            onClick = onJumpToRoom,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (onRequestDelete != null) {
                        TownDestructiveButton(
                            label = stringResource(R.string.companion_pinned_delete_btn),
                            leadingIconRes = R.drawable.ic_town_trash,
                            enabled = !saving,
                            onClick = onRequestDelete,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun sizePresetLabel(preset: PinnedWidgetSizePreset): String = when (preset) {
    PinnedWidgetSizePreset.COMPACT -> stringResource(R.string.companion_pinned_size_compact)
    PinnedWidgetSizePreset.WIDE -> stringResource(R.string.companion_pinned_size_wide)
    PinnedWidgetSizePreset.MEDIUM -> stringResource(R.string.companion_pinned_size_medium)
}

@Composable
private fun metricToneLabel(tone: PinnedWidgetMetricTone): String = when (tone) {
    PinnedWidgetMetricTone.POSITIVE -> stringResource(R.string.companion_pinned_tone_positive)
    PinnedWidgetMetricTone.WARNING -> stringResource(R.string.companion_pinned_tone_warning)
    PinnedWidgetMetricTone.DANGER -> stringResource(R.string.companion_pinned_tone_danger)
    PinnedWidgetMetricTone.NEUTRAL -> stringResource(R.string.companion_pinned_tone_neutral)
}
