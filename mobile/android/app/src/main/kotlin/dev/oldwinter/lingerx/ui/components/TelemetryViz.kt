package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ContextAvailability
import dev.oldwinter.lingerx.core.ContextBarMapper
import dev.oldwinter.lingerx.core.ContextGaugeMapper
import dev.oldwinter.lingerx.core.ContextGaugePresentation
import dev.oldwinter.lingerx.core.ContextOccupancyTone
import dev.oldwinter.lingerx.core.MemoryLedgerModel
import dev.oldwinter.lingerx.core.NormalizedSegmentedBar
import dev.oldwinter.lingerx.core.RoomAgentContextTelemetryDto
import dev.oldwinter.lingerx.core.SegmentedBarMath
import dev.oldwinter.lingerx.core.SegmentedBarSegmentData
import dev.oldwinter.lingerx.core.SystemTelemetryLoadedModelDto
import dev.oldwinter.lingerx.core.TelemetryColorKey
import dev.oldwinter.lingerx.core.TelemetryFormat
import dev.oldwinter.lingerx.core.TelemetryPreviewFixtures
import dev.oldwinter.lingerx.core.TenantUsageSummaryDto
import dev.oldwinter.lingerx.core.TurnPhaseKind
import dev.oldwinter.lingerx.core.TurnTelemetrySummary
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlin.math.max
import kotlin.math.roundToInt

@Composable
fun resolveTelemetryColor(key: TelemetryColorKey): Color {
    val t = TownTheme.telemetry
    val c = TownTheme.colors
    return when (key) {
        TelemetryColorKey.PINNED -> t.pinned
        TelemetryColorKey.WEIGHTS -> t.weights
        TelemetryColorKey.KV -> t.kv
        TelemetryColorKey.COMPUTE -> t.compute
        TelemetryColorKey.MULTIMODAL -> t.multimodal
        TelemetryColorKey.VOICE -> t.voice
        TelemetryColorKey.WIRED -> t.wired
        TelemetryColorKey.APPS -> t.apps
        TelemetryColorKey.COMPRESSED -> t.compressed
        TelemetryColorKey.FREE -> t.free
        TelemetryColorKey.OK -> t.ok
        TelemetryColorKey.WARN -> t.warn
        TelemetryColorKey.BAD -> t.bad
        TelemetryColorKey.INK -> c.ink
    }
}

/**
 * Circular context-occupancy progress ring drawn on Compose Canvas.
 * Renders a dashed ring when unavailable or stale post-compaction, and switches
 * stroke color across semantic thresholds (<65% muted, 65-84% warn, >=85% bad).
 */
@Composable
fun ContextRingGauge(
    presentation: ContextGaugePresentation,
    modifier: Modifier = Modifier,
    size: Dp = 18.dp,
    strokeWidth: Dp = 2.dp,
) {
    val telemetry = TownTheme.telemetry
    val colors = TownTheme.colors
    val animatedSweep by animateFloatAsState(
        targetValue = if (presentation.isDashed) 0f else (presentation.progressFraction * 360f).coerceIn(0f, 360f),
        animationSpec = tween(durationMillis = 220),
        label = "context_ring_sweep",
    )
    val activeColor = when (presentation.tone) {
        ContextOccupancyTone.MUTED -> telemetry.ringMuted
        ContextOccupancyTone.WARN -> telemetry.ringWarn
        ContextOccupancyTone.BAD -> telemetry.ringBad
        ContextOccupancyTone.UNAVAILABLE -> colors.inkSubtle
    }
    val trackColor = telemetry.ringTrack

    Canvas(modifier = modifier.size(size)) {
        val strokePx = strokeWidth.toPx()
        val inset = strokePx / 2f
        val arcSize = Size(
            width = max(0f, this.size.width - strokePx),
            height = max(0f, this.size.height - strokePx),
        )
        val topLeft = Offset(inset, inset)

        if (presentation.isDashed) {
            val dash = max(2f, strokePx * 1.4f)
            drawArc(
                color = activeColor.copy(alpha = 0.65f),
                startAngle = -90f,
                sweepAngle = 360f,
                useCenter = false,
                topLeft = topLeft,
                size = arcSize,
                style = Stroke(
                    width = strokePx,
                    cap = StrokeCap.Butt,
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(dash, dash), 0f),
                ),
            )
        } else {
            drawArc(
                color = trackColor,
                startAngle = -90f,
                sweepAngle = 360f,
                useCenter = false,
                topLeft = topLeft,
                size = arcSize,
                style = Stroke(width = strokePx),
            )
            if (animatedSweep > 0.5f) {
                drawArc(
                    color = activeColor,
                    startAngle = -90f,
                    sweepAngle = max(animatedSweep, 8f),
                    useCenter = false,
                    topLeft = topLeft,
                    size = arcSize,
                    style = Stroke(width = strokePx, cap = StrokeCap.Round),
                )
            }
        }
    }
}

/**
 * Whisper-quiet 18dp ContextRingGauge pill for RoomChatScreen's composer bottom bar.
 * Hides numeric percent below 60%, reveals tabular percent at >=60%, and shows a dashed
 * ring when unavailable or stale post-compaction.
 */
@Composable
fun ContextRingComposerPill(
    presentation: ContextGaugePresentation,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val pctText = presentation.occupancyPct?.let { TelemetryFormat.percent(it) }
    val a11yText = if (pctText != null && !presentation.isDashed) {
        stringResource(R.string.telemetry_context_a11y, pctText)
    } else {
        stringResource(R.string.telemetry_context_unavailable_a11y)
    }
    val pctColor = when (presentation.tone) {
        ContextOccupancyTone.BAD -> colors.danger
        ContextOccupancyTone.WARN -> colors.warnText
        else -> colors.inkMuted
    }
    val showBorder = presentation.showNumericPercentInComposer || presentation.kvDegradedReason != null

    Box(
        modifier = modifier
            .defaultMinSize(minWidth = 48.dp, minHeight = TownTheme.spacing.touchTarget)
            .clip(TownTheme.shapes.pill)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            }
            .semantics { contentDescription = a11yText }
            .padding(horizontal = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .clip(TownTheme.shapes.pill)
                .then(
                    if (showBorder) {
                        Modifier
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.pill)
                            .padding(horizontal = 8.dp, vertical = 5.dp)
                    } else {
                        Modifier.padding(horizontal = 6.dp, vertical = 5.dp)
                    },
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            ContextRingGauge(
                presentation = presentation,
                size = 18.dp,
                strokeWidth = 2.dp,
            )
            if (presentation.showNumericPercentInComposer && pctText != null) {
                Text(
                    text = pctText,
                    style = telemetryBadgeStyle(FontWeight.Medium),
                    color = pctColor,
                    maxLines = 1,
                )
            }
            if (presentation.kvDegradedReason != null) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(colors.warn),
                )
            }
        }
    }
}

data class SegmentedBarLegendItem(
    val label: String,
    val valueText: String,
    val colorKey: TelemetryColorKey,
)

/**
 * Horizontal rounded stacked bar with optional vertical threshold markers
 * (e.g., Pi compaction trigger or Apple Silicon Safe Ceiling) and optional tabular legend.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SegmentedBar(
    bar: NormalizedSegmentedBar,
    modifier: Modifier = Modifier,
    barHeight: Dp = 8.dp,
    legend: List<SegmentedBarLegendItem> = emptyList(),
) {
    val colors = TownTheme.colors
    val telemetry = TownTheme.telemetry
    val resolvedColors = bar.segments.map { resolveTelemetryColor(it.colorKey) }
    val trackColor = telemetry.free
    val seamColor = colors.surface
    val markerColor = telemetry.marker

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(barHeight + 4.dp),
        ) {
            val barH = barHeight.toPx()
            val barTop = (size.height - barH) / 2f
            val radius = barH / 2f
            val seamPx = 1.dp.toPx()

            drawRoundRect(
                color = trackColor,
                topLeft = Offset(0f, barTop),
                size = Size(size.width, barH),
                cornerRadius = CornerRadius(radius, radius),
            )

            var cursorX = 0f
            bar.segments.forEachIndexed { idx, seg ->
                val segW = (seg.fraction * size.width).coerceAtLeast(0f)
                if (segW > 0.5f && cursorX < size.width) {
                    val drawW = segW.coerceAtMost(size.width - cursorX)
                    val color = resolvedColors[idx]
                    if (idx == 0 || cursorX + drawW >= size.width - 0.5f) {
                        drawRoundRect(
                            color = color,
                            topLeft = Offset(cursorX, barTop),
                            size = Size(drawW, barH),
                            cornerRadius = CornerRadius(radius, radius),
                        )
                    } else {
                        drawRect(
                            color = color,
                            topLeft = Offset(cursorX, barTop),
                            size = Size(drawW, barH),
                        )
                    }
                    if (idx > 0 && cursorX > 0.5f) {
                        drawLine(
                            color = seamColor,
                            start = Offset(cursorX, barTop),
                            end = Offset(cursorX, barTop + barH),
                            strokeWidth = seamPx,
                        )
                    }
                    cursorX += drawW
                }
            }

            bar.markers.forEach { marker ->
                val x = (marker.fraction * size.width).coerceIn(1.dp.toPx(), size.width - 1.dp.toPx())
                drawLine(
                    color = markerColor,
                    start = Offset(x, 0f),
                    end = Offset(x, size.height),
                    strokeWidth = 1.5.dp.toPx(),
                    cap = StrokeCap.Round,
                )
            }
        }

        if (legend.isNotEmpty()) {
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                legend.forEach { item ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(resolveTelemetryColor(item.colorKey)),
                        )
                        Text(
                            text = item.label,
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                            maxLines = 1,
                        )
                        Text(
                            text = item.valueText,
                            style = telemetryBadgeStyle(FontWeight.Medium),
                            color = colors.inkSecondary,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

/**
 * Structured Context & Session breakdown used inside RoomInspectorScreen and
 * RoomChatScreen's Context bottom sheet.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun RoomContextBreakdownContent(
    items: List<RoomAgentContextTelemetryDto>,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val primary = remember(items) { ContextGaugeMapper.selectPrimaryAgent(items) }
    var selectedAgentId by remember(items) { mutableStateOf(primary?.agentActorId.orEmpty()) }
    val active = remember(items, selectedAgentId) {
        items.firstOrNull { it.agentActorId == selectedAgentId } ?: primary
    }

    if (active == null) {
        Text(
            text = stringResource(R.string.telemetry_context_unavailable_hint),
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
            modifier = modifier,
        )
        return
    }

    val gauge = remember(active) { ContextGaugeMapper.fromAgent(active) }
    val contextBar = remember(active) { ContextBarMapper.build(active) }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (items.size > 1) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                items.forEach { item ->
                    val selected = item.agentActorId == active.agentActorId
                    TownFilterChip(
                        label = item.displayName,
                        selected = selected,
                        onClick = { selectedAgentId = item.agentActorId },
                    )
                }
            }
        }

        // Headline + Local/Cloud + Ring
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            ContextRingGauge(
                presentation = gauge,
                size = 26.dp,
                strokeWidth = 2.5.dp,
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                val headline = when {
                    gauge.availability == ContextAvailability.EXACT && gauge.contextWindow != null && gauge.occupancyPct != null ->
                        stringResource(
                            R.string.telemetry_context_headline_exact,
                            TelemetryFormat.compactTokens(gauge.usedTokens),
                            TelemetryFormat.compactTokens(gauge.contextWindow),
                            TelemetryFormat.percent(gauge.occupancyPct),
                        )
                    gauge.availability == ContextAvailability.STALE_POST_COMPACTION ->
                        stringResource(R.string.telemetry_context_headline_stale)
                    gauge.isByorUnavailable ->
                        stringResource(R.string.telemetry_context_headline_unavailable_byor)
                    else ->
                        stringResource(R.string.telemetry_context_headline_unavailable)
                }
                Text(
                    text = headline,
                    style = TownTheme.typography.cardTitle.tabular(),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val subParts = buildList {
                    active.model?.takeIf { it.isNotBlank() }?.let { add(it) }
                    active.runtimeType?.takeIf { it.isNotBlank() }?.let { add(it) }
                }
                if (subParts.isNotEmpty()) {
                    Text(
                        text = subParts.joinToString(" · "),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            TownBadge(
                label = stringResource(
                    when {
                        gauge.availability != ContextAvailability.EXACT -> R.string.mode_inference_unknown
                        gauge.isLocal -> R.string.telemetry_context_badge_local
                        else -> R.string.telemetry_context_badge_cloud
                    },
                ),
                dotColor = if (gauge.isLocal) TownTheme.telemetry.weights else TownTheme.telemetry.kv,
            )
        }

        // Honest hint when unavailable or stale post-compaction
        if (gauge.availability == ContextAvailability.UNAVAILABLE) {
            Text(
                text = stringResource(
                    if (gauge.isByorUnavailable) {
                        R.string.telemetry_context_unavailable_hint_byor
                    } else {
                        R.string.telemetry_context_unavailable_hint
                    },
                ),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        } else if (gauge.availability == ContextAvailability.STALE_POST_COMPACTION) {
            Text(
                text = stringResource(R.string.telemetry_context_stale_hint),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }

        // Stacked Context SegmentedBar + compaction trigger tick
        if (contextBar.bar.segments.isNotEmpty()) {
            val legend = buildList {
                if (contextBar.cacheReadTokens > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_cache_read),
                            valueText = TelemetryFormat.compactTokens(contextBar.cacheReadTokens),
                            colorKey = TelemetryColorKey.OK,
                        ),
                    )
                }
                if (contextBar.uncachedInputTokens > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_uncached),
                            valueText = TelemetryFormat.compactTokens(contextBar.uncachedInputTokens),
                            colorKey = TelemetryColorKey.KV,
                        ),
                    )
                }
                if (contextBar.cacheWriteTokens > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_cache_write),
                            valueText = TelemetryFormat.compactTokens(contextBar.cacheWriteTokens),
                            colorKey = TelemetryColorKey.WEIGHTS,
                        ),
                    )
                }
                if (contextBar.outputAndReasoningTokens > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_output),
                            valueText = TelemetryFormat.compactTokens(contextBar.outputAndReasoningTokens),
                            colorKey = TelemetryColorKey.COMPUTE,
                        ),
                    )
                }
            }
            SegmentedBar(bar = contextBar.bar, barHeight = 8.dp, legend = legend)
            contextBar.compactionMarkerTokens?.let { trig ->
                Text(
                    text = stringResource(
                        R.string.telemetry_context_compaction_marker,
                        TelemetryFormat.compactTokens(trig),
                    ),
                    style = telemetryBadgeStyle(),
                    color = colors.inkSubtle,
                )
            }
        }

        // 2x2 Tabular Metric Grid
        val cacheHitValue = gauge.cacheHitPct?.let { TelemetryFormat.percent(it) } ?: "—"
        val sessionTotalValue = active.sessionUsage?.totalTokens?.takeIf { it > 0L }
            ?.let { TelemetryFormat.compactTokens(it) } ?: "—"
        val compactionsValue = gauge.compactionCount.toString()
        val tierValue = instructionTierLabel(gauge.instructionTier)

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.muted)
                .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp)),
        ) {
            Row(modifier = Modifier.fillMaxWidth()) {
                TelemetryMetricCell(
                    label = stringResource(R.string.telemetry_context_metric_cache_hit),
                    value = cacheHitValue,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .width(0.5.dp)
                        .height(48.dp)
                        .background(colors.borderHairline),
                )
                TelemetryMetricCell(
                    label = stringResource(R.string.telemetry_context_metric_session_total),
                    value = sessionTotalValue,
                    modifier = Modifier.weight(1f),
                )
            }
            TownHairline(color = colors.borderHairline)
            Row(modifier = Modifier.fillMaxWidth()) {
                TelemetryMetricCell(
                    label = stringResource(R.string.telemetry_context_metric_compactions),
                    value = compactionsValue,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .width(0.5.dp)
                        .height(48.dp)
                        .background(colors.borderHairline),
                )
                TelemetryMetricCell(
                    label = stringResource(R.string.telemetry_context_metric_tier),
                    value = tierValue,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        // Pi KV Cache status or degraded warning badge
        if (gauge.kvDegradedReason != null || gauge.kvHitRatio != null) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                gauge.kvDegradedReason?.let { reason ->
                    TownBadge(
                        label = stringResource(R.string.telemetry_context_kv_degraded, kvDegradedReasonLabel(reason)),
                        dotColor = colors.warn,
                    )
                }
                gauge.kvHitRatio?.let { ratio ->
                    TownBadge(
                        label = stringResource(R.string.telemetry_context_kv_hit, TelemetryFormat.percent(ratio * 100.0)),
                        dotColor = if (ratio >= 0.70) colors.successDot else colors.warn,
                    )
                }
            }
        }
    }
}

/**
 * Compact Turn Telemetry Strip rendered inside RunWatchScreen.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TurnTelemetryStrip(
    telemetry: TurnTelemetrySummary,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.telemetry_turn_title),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            telemetry.totalDurationMs?.takeIf { it > 0L }?.let { ms ->
                Text(
                    text = TelemetryFormat.durationMs(ms),
                    style = telemetryBadgeStyle(FontWeight.SemiBold),
                    color = colors.inkSecondary,
                )
            }
        }

        // Headline KPI chips
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (telemetry.totalTokens > 0L) {
                TownBadge(
                    label = stringResource(
                        R.string.telemetry_turn_tokens_total,
                        TelemetryFormat.compactTokens(telemetry.totalTokens),
                    ),
                    dotColor = TownTheme.telemetry.kv,
                )
            }
            telemetry.cacheHitPct?.let { hit ->
                TownBadge(
                    label = stringResource(R.string.telemetry_turn_cache_hit, TelemetryFormat.percent(hit)),
                    dotColor = TownTheme.telemetry.ok,
                )
            }
            if (telemetry.toolCount > 0) {
                val toolLabel = if (telemetry.toolTotalMs > 0L) {
                    stringResource(
                        R.string.telemetry_turn_tools_summary,
                        telemetry.toolCount,
                        TelemetryFormat.durationMs(telemetry.toolTotalMs),
                    )
                } else {
                    stringResource(R.string.telemetry_turn_tools_count, telemetry.toolCount)
                }
                TownBadge(label = toolLabel, dotColor = TownTheme.telemetry.apps)
            }
            if (telemetry.toolErrorCount > 0) {
                TownBadge(
                    label = stringResource(R.string.telemetry_turn_tools_errors, telemetry.toolErrorCount),
                    dotColor = colors.dangerDot,
                )
            }
            telemetry.kvDegradedReason?.let { reason ->
                TownBadge(
                    label = stringResource(R.string.telemetry_context_kv_degraded, kvDegradedReasonLabel(reason)),
                    dotColor = colors.warn,
                )
            }
        }

        if (telemetry.tokenBar.segments.isNotEmpty()) {
            val legend = buildList {
                if (telemetry.cacheReadTokens > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_cache_read),
                            valueText = TelemetryFormat.compactTokens(telemetry.cacheReadTokens),
                            colorKey = TelemetryColorKey.OK,
                        ),
                    )
                }
                if (telemetry.inputTokens > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_uncached),
                            valueText = TelemetryFormat.compactTokens(telemetry.inputTokens),
                            colorKey = TelemetryColorKey.KV,
                        ),
                    )
                }
                if (telemetry.cacheWriteTokens > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_cache_write),
                            valueText = TelemetryFormat.compactTokens(telemetry.cacheWriteTokens),
                            colorKey = TelemetryColorKey.WEIGHTS,
                        ),
                    )
                }
                val outTotal = telemetry.outputTokens + telemetry.reasoningTokens
                if (outTotal > 0L) {
                    add(
                        SegmentedBarLegendItem(
                            label = stringResource(R.string.telemetry_context_seg_output),
                            valueText = TelemetryFormat.compactTokens(outTotal),
                            colorKey = TelemetryColorKey.COMPUTE,
                        ),
                    )
                }
            }
            SegmentedBar(bar = telemetry.tokenBar, barHeight = 7.dp, legend = legend)
        }

        // Honest Phase Latency Waterfall
        if (telemetry.phases.isNotEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.muted)
                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                telemetry.phases.forEach { phase ->
                    val label = when (phase.kind) {
                        TurnPhaseKind.QUEUE_PREP -> stringResource(R.string.telemetry_turn_phase_queue)
                        TurnPhaseKind.FIRST_OUTPUT -> when (phase.granularity) {
                            "block" -> stringResource(R.string.telemetry_turn_phase_first_block)
                            "item" -> stringResource(R.string.telemetry_turn_phase_first_item)
                            else -> stringResource(R.string.telemetry_turn_phase_ttft)
                        }
                        TurnPhaseKind.DECODE -> stringResource(R.string.telemetry_turn_phase_decode)
                        TurnPhaseKind.TOOLS -> stringResource(R.string.telemetry_turn_phase_tools)
                    }
                    val barColor = when (phase.kind) {
                        TurnPhaseKind.QUEUE_PREP -> TownTheme.telemetry.wired
                        TurnPhaseKind.FIRST_OUTPUT -> TownTheme.telemetry.weights
                        TurnPhaseKind.DECODE -> TownTheme.telemetry.kv
                        TurnPhaseKind.TOOLS -> TownTheme.telemetry.apps
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = label,
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                            modifier = Modifier.width(72.dp),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(6.dp)
                                .clip(CircleShape)
                                .background(colors.borderHairline),
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth(phase.fraction.coerceIn(0.04f, 1f))
                                    .height(6.dp)
                                    .clip(CircleShape)
                                    .background(barColor),
                            )
                        }
                        Text(
                            text = TelemetryFormat.durationMs(phase.durationMs),
                            style = telemetryBadgeStyle(FontWeight.Medium),
                            color = colors.inkSecondary,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

/**
 * Reconciled Hardware & Unified Memory / VRAM stacked bar + Safe Ceiling marker + legend.
 */
@Composable
fun HardwareMemoryLedgerSection(
    ledger: MemoryLedgerModel,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val title = stringResource(
        if (ledger.isUnified) R.string.telemetry_memory_title_unified else R.string.telemetry_memory_title_vram,
    )
    val usedPct = if (ledger.totalBytes > 0L) {
        ((ledger.usedBytes.toDouble() / ledger.totalBytes.toDouble()) * 100.0).roundToInt().coerceIn(0, 100)
    } else {
        0
    }

    val legend = buildList {
        ledger.items.forEach { seg ->
            add(
                SegmentedBarLegendItem(
                    label = memorySegmentLabel(seg.id),
                    valueText = TelemetryFormat.compactBytes(seg.bytes),
                    colorKey = seg.colorKey,
                ),
            )
        }
        if (ledger.freeBytes > 0L) {
            add(
                SegmentedBarLegendItem(
                    label = stringResource(R.string.telemetry_memory_seg_free),
                    valueText = TelemetryFormat.compactBytes(ledger.freeBytes),
                    colorKey = TelemetryColorKey.FREE,
                ),
            )
        }
    }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = title,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = "${
                    stringResource(
                        R.string.telemetry_memory_used_total,
                        TelemetryFormat.compactBytes(ledger.usedBytes),
                        TelemetryFormat.compactBytes(ledger.totalBytes),
                    )
                } · $usedPct%",
                style = telemetryBadgeStyle(),
                color = colors.inkMuted,
            )
        }

        SegmentedBar(bar = ledger.bar, barHeight = 9.dp, legend = legend)

        val footnotes = buildList {
            ledger.safeCeilingBytes?.let { ceil ->
                add(stringResource(R.string.telemetry_memory_safe_ceiling, TelemetryFormat.compactBytes(ceil)))
            }
            if (ledger.freeBytes > 0L) {
                add(stringResource(R.string.telemetry_memory_free_headroom, TelemetryFormat.compactBytes(ledger.freeBytes)))
            }
        }
        if (footnotes.isNotEmpty()) {
            Text(
                text = footnotes.joinToString(" · "),
                style = telemetryBadgeStyle(),
                color = colors.inkSubtle,
            )
        }
    }
}

/**
 * Live oMLX Prefix Cache strip showing Hot RAM, Paged SSD cache, cache efficiency,
 * ANE prefill / Metal kernels, and Memory Guard when active.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OmlxCacheStrip(
    model: SystemTelemetryLoadedModelDto,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.muted)
            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 10.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.telemetry_omlx_title),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
            )
            model.cacheEfficiency?.let { eff ->
                val pct = if (eff <= 1.0) eff * 100.0 else eff
                Text(
                    text = stringResource(R.string.telemetry_omlx_efficiency, TelemetryFormat.percent(pct)),
                    style = telemetryBadgeStyle(FontWeight.SemiBold),
                    color = if (pct >= 70.0) colors.successText else colors.warnText,
                )
            }
        }

        val cacheParts = buildList {
            val hotUsed = model.hotCacheUsedBytes
            val hotMax = model.hotCacheMaxBytes
            if (hotUsed != null && hotMax != null && hotMax > 0L) {
                add(
                    stringResource(
                        R.string.telemetry_omlx_hot_ram,
                        TelemetryFormat.compactBytes(hotUsed),
                        TelemetryFormat.compactBytes(hotMax),
                    ),
                )
            }
            val ssdUsed = model.pagedSsdCacheUsedBytes
            val ssdMax = model.pagedSsdCacheMaxBytes
            if (ssdUsed != null && ssdMax != null && ssdMax > 0L) {
                add(
                    stringResource(
                        R.string.telemetry_omlx_ssd_cache,
                        TelemetryFormat.compactBytes(ssdUsed),
                        TelemetryFormat.compactBytes(ssdMax),
                    ),
                )
            }
        }
        if (cacheParts.isNotEmpty()) {
            Text(
                text = cacheParts.joinToString(" · "),
                style = telemetryBadgeStyle(),
                color = colors.inkSecondary,
            )
        }

        val hasBadges = model.anePrefillAvailable == true ||
            model.nativeKernelActive == true ||
            (model.memoryGuardGb ?: 0) > 0
        if (hasBadges) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (model.anePrefillAvailable == true) {
                    TownBadge(
                        label = stringResource(R.string.telemetry_omlx_ane_badge),
                        dotColor = TownTheme.telemetry.pinned,
                    )
                }
                if (model.nativeKernelActive == true) {
                    TownBadge(
                        label = stringResource(R.string.telemetry_omlx_metal_badge),
                        dotColor = TownTheme.telemetry.weights,
                    )
                }
                model.memoryGuardGb?.takeIf { it > 0 }?.let { gb ->
                    TownBadge(
                        label = stringResource(R.string.telemetry_omlx_guard_badge, gb),
                        dotColor = TownTheme.telemetry.kv,
                    )
                }
            }
        }
    }
}

/**
 * Compact 7-Day (or 30-Day) Usage & Local Savings Summary Strip for Compute & Edge AI screens.
 */
@Composable
fun UsageSummaryStrip(
    summary: TenantUsageSummaryDto,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val kpi = summary.kpi
    val titleRes = if (summary.range == "30d") {
        R.string.telemetry_usage_title_30d
    } else {
        R.string.telemetry_usage_title_7d
    }
    val ratioBar = remember(kpi) {
        SegmentedBarMath.normalize(
            segments = listOf(
                SegmentedBarSegmentData("local", kpi.localTokens.toDouble(), TelemetryColorKey.WEIGHTS),
                SegmentedBarSegmentData("cloud", kpi.cloudTokens.toDouble(), TelemetryColorKey.KV),
            ),
            total = max(kpi.totalTokens, kpi.localTokens + kpi.cloudTokens).toDouble(),
        )
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(titleRes),
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = stringResource(
                    R.string.telemetry_usage_runs_meta,
                    kpi.totalRuns.toInt(),
                    kpi.compactionCount.toInt(),
                ),
                style = telemetryBadgeStyle(),
                color = colors.inkMuted,
            )
        }

        // 3-column tabular KPI row
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.muted)
                .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp)),
        ) {
            TelemetryMetricCell(
                label = stringResource(R.string.telemetry_usage_total_tokens),
                value = TelemetryFormat.compactTokens(kpi.totalTokens),
                modifier = Modifier.weight(1f),
            )
            Box(
                modifier = Modifier
                    .width(0.5.dp)
                    .height(48.dp)
                    .background(colors.borderHairline),
            )
            TelemetryMetricCell(
                label = stringResource(R.string.telemetry_usage_cache_hit),
                value = TelemetryFormat.percent(kpi.cacheHitPct),
                modifier = Modifier.weight(1f),
            )
            Box(
                modifier = Modifier
                    .width(0.5.dp)
                    .height(48.dp)
                    .background(colors.borderHairline),
            )
            TelemetryMetricCell(
                label = stringResource(R.string.telemetry_usage_local_savings),
                value = TelemetryFormat.usd(kpi.localSavingsUsd),
                valueColor = if (kpi.localSavingsUsd > 0.0) colors.successText else colors.ink,
                modifier = Modifier.weight(1f),
            )
        }

        if (ratioBar.segments.isNotEmpty()) {
            val localPct = TelemetryFormat.percent(kpi.localSharePct)
            val cloudPct = TelemetryFormat.percent((100.0 - kpi.localSharePct).coerceIn(0.0, 100.0))
            SegmentedBar(
                bar = ratioBar,
                barHeight = 7.dp,
                legend = listOf(
                    SegmentedBarLegendItem(
                        label = stringResource(R.string.telemetry_usage_local_share, localPct),
                        valueText = TelemetryFormat.compactTokens(kpi.localTokens),
                        colorKey = TelemetryColorKey.WEIGHTS,
                    ),
                    SegmentedBarLegendItem(
                        label = stringResource(R.string.telemetry_usage_cloud_share, cloudPct),
                        valueText = TelemetryFormat.compactTokens(kpi.cloudTokens),
                        colorKey = TelemetryColorKey.KV,
                    ),
                ),
            )
        }
    }
}

@Composable
private fun telemetryBadgeStyle(weight: FontWeight = FontWeight.Normal): TextStyle {
    val tabularBadge = TownTheme.typography.badge.tabular()
    return tabularBadge.copy(fontWeight = weight)
}

@Composable
private fun TelemetryMetricCell(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    valueColor: Color = TownTheme.colors.ink,
) {
    Column(
        modifier = modifier.padding(horizontal = 10.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
            color = TownTheme.colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = value,
            style = TownTheme.typography.rowTitle.tabular().copy(fontWeight = FontWeight.SemiBold),
            color = valueColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun instructionTierLabel(tier: String): String = when (tier.trim().lowercase()) {
    "compact" -> stringResource(R.string.telemetry_context_tier_compact)
    "minimal" -> stringResource(R.string.telemetry_context_tier_minimal)
    else -> stringResource(R.string.telemetry_context_tier_full)
}

@Composable
private fun kvDegradedReasonLabel(reason: String): String = when (reason.trim().lowercase()) {
    "prefix_eviction" -> stringResource(R.string.telemetry_context_kv_reason_prefix_eviction)
    "hit_ratio_drop" -> stringResource(R.string.telemetry_context_kv_reason_hit_ratio_drop)
    "consecutive_low_hit" -> stringResource(R.string.telemetry_context_kv_reason_consecutive_low_hit)
    "deferred_tools_loaded" -> stringResource(R.string.telemetry_context_kv_reason_deferred_tools_loaded)
    else -> reason.replace('_', ' ')
}

@Composable
private fun memorySegmentLabel(id: String): String = when (id) {
    "pinned" -> stringResource(R.string.telemetry_memory_seg_pinned)
    "weights" -> stringResource(R.string.telemetry_memory_seg_weights)
    "kv" -> stringResource(R.string.telemetry_memory_seg_kv)
    "compute" -> stringResource(R.string.telemetry_memory_seg_compute)
    "multimodal" -> stringResource(R.string.telemetry_memory_seg_multimodal)
    "voice" -> stringResource(R.string.telemetry_memory_seg_voice)
    "wired" -> stringResource(R.string.telemetry_memory_seg_wired)
    "apps" -> stringResource(R.string.telemetry_memory_seg_apps)
    "compressed" -> stringResource(R.string.telemetry_memory_seg_compressed)
    else -> id
}

@Preview(showBackground = true)
@Composable
private fun TelemetryVizLightPreview() {
    TownTheme(darkTheme = false) {
        Column(
            modifier = Modifier
                .background(TownTheme.colors.canvas)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            RoomContextBreakdownContent(items = TelemetryPreviewFixtures.roomContextItems())
            UsageSummaryStrip(summary = TelemetryPreviewFixtures.usageSummary())
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun TelemetryVizDarkPreview() {
    TownTheme(darkTheme = true) {
        Column(
            modifier = Modifier
                .background(TownTheme.colors.canvas)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            RoomContextBreakdownContent(items = TelemetryPreviewFixtures.roomContextItems())
            UsageSummaryStrip(summary = TelemetryPreviewFixtures.usageSummary())
        }
    }
}
