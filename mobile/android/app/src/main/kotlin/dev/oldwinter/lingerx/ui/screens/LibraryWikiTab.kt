package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroidSize
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.RemoteDocumentDto
import dev.oldwinter.lingerx.core.WikiGraphEdgeDto
import dev.oldwinter.lingerx.core.WikiGraphNodeDto
import dev.oldwinter.lingerx.core.WikiMemoryController
import dev.oldwinter.lingerx.core.WikiPageResultDto
import dev.oldwinter.lingerx.core.WikiViewMode
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownNaturePalette
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/** Positioned Knowledge Graph node in logical dp coordinates. */
data class WikiGraphNodePos(
    val node: WikiGraphNodeDto,
    val x: Float,
    val y: Float,
    val radius: Float,
)

/**
 * Pure deterministic layout, category filter, and hit-test helper mirroring
 * legacy `mobile/internal/screens/library/wiki.go`. Kept Compose-free so JVM
 * unit tests verify determinism, finite clamping, and tap hit-testing directly.
 */
object WikiGraphLayout {
    private const val GOLDEN_ANGLE = 2.399963229728653
    private const val RELAXATION_ITERS = 28
    private const val MIN_DIST = 8.0
    private const val PAD_X = 52.0
    private const val PAD_Y = 34.0
    private const val BOTTOM_LABEL_CLEARANCE = 14.0

    /**
     * Deterministically arranges [nodes] inside `[0, width] x [0, height]` with
     * zero NaN/Inf values and finite clamping even for degenerate inputs.
     */
    fun computeLayout(
        nodes: List<WikiGraphNodeDto>,
        edges: List<WikiGraphEdgeDto>,
        width: Float,
        height: Float,
    ): List<WikiGraphNodePos> {
        if (nodes.isEmpty() || !width.isFinite() || !height.isFinite() || width <= 1f || height <= 1f) {
            return emptyList()
        }

        val count = nodes.size
        val xs = DoubleArray(count)
        val ys = DoubleArray(count)
        val radii = FloatArray(count)
        val idxById = HashMap<String, Int>(count)

        val cx = width.toDouble() / 2.0
        val cy = height.toDouble() / 2.0
        val radX = max(20.0, width.toDouble() * 0.34)
        val radY = max(20.0, height.toDouble() * 0.34)

        for (i in nodes.indices) {
            val n = nodes[i]
            idxById[n.id] = i
            val angle = i.toDouble() * GOLDEN_ANGLE
            val scale = sqrt((i + 1).toDouble() / (count + 1).toDouble())
            xs[i] = cx + cos(angle) * radX * scale
            ys[i] = cy + sin(angle) * radY * scale
            radii[i] = if (n.size > 0) {
                min(18.0, max(9.0, 8.0 + sqrt(n.size.toDouble()) / 10.0)).toFloat()
            } else {
                12f
            }
        }

        val maxX = max(PAD_X + 1.0, width.toDouble() - PAD_X)
        val maxY = max(PAD_Y + 1.0, height.toDouble() - PAD_Y - BOTTOM_LABEL_CLEARANCE)

        repeat(RELAXATION_ITERS) {
            val dispX = DoubleArray(count)
            val dispY = DoubleArray(count)

            for (i in 0 until count) {
                for (j in i + 1 until count) {
                    var dx = xs[i] - xs[j]
                    var dy = ys[i] - ys[j]
                    var dist = hypot(dx, dy)
                    if (dist < MIN_DIST) {
                        dist = MIN_DIST
                        dx = (i - j + 1).toDouble()
                        dy = 1.0
                        val d2 = hypot(dx, dy)
                        dx /= d2
                        dy /= d2
                    } else {
                        dx /= dist
                        dy /= dist
                    }
                    val rep = min(24.0, 2400.0 / (dist * dist))
                    dispX[i] += dx * rep
                    dispY[i] += dy * rep
                    dispX[j] -= dx * rep
                    dispY[j] -= dy * rep
                }
            }

            for (e in edges) {
                val si = idxById[e.source] ?: continue
                val ti = idxById[e.target] ?: continue
                if (si == ti) continue
                val dx = xs[ti] - xs[si]
                val dy = ys[ti] - ys[si]
                val dist = hypot(dx, dy)
                if (dist < 1.0) continue
                val pull = (dist - 102.0) * 0.06
                val ux = dx / dist
                val uy = dy / dist
                dispX[si] += ux * pull
                dispY[si] += uy * pull
                dispX[ti] -= ux * pull
                dispY[ti] -= uy * pull
            }

            for (i in 0 until count) {
                dispX[i] += (cx - xs[i]) * 0.025
                dispY[i] += (cy - ys[i]) * 0.025
                var nx = xs[i] + max(-18.0, min(18.0, dispX[i]))
                var ny = ys[i] + max(-18.0, min(18.0, dispY[i]))
                if (!nx.isFinite()) nx = cx
                if (!ny.isFinite()) ny = cy
                xs[i] = max(PAD_X, min(maxX, nx))
                ys[i] = max(PAD_Y, min(maxY, ny))
            }
        }

        return List(count) { i ->
            WikiGraphNodePos(
                node = nodes[i],
                x = xs[i].toFloat(),
                y = ys[i].toFloat(),
                radius = radii[i],
            )
        }
    }

    /** Returns the closest node within touch slop around `(px, py)` in canvas dp coordinates. */
    fun hitTest(
        positions: List<WikiGraphNodePos>,
        px: Float,
        py: Float,
        hitPadding: Float = 14f,
        maxDistance: Float = 28f,
    ): WikiGraphNodeDto? {
        if (!px.isFinite() || !py.isFinite()) return null
        var best: WikiGraphNodeDto? = null
        var bestDist = maxDistance
        for (np in positions) {
            val d = hypot((px - np.x).toDouble(), (py - np.y).toDouble()).toFloat()
            if (d <= np.radius + hitPadding && d < bestDist) {
                bestDist = d
                best = np.node
            }
        }
        return best
    }

    /**
     * Converts a screen-space tap inside the canvas into logical canvas coordinates,
     * inverting `translate(panX, panY)` followed by `scale(scale, pivot = center)`.
     */
    fun screenToCanvas(
        tapX: Float,
        tapY: Float,
        canvasWidth: Float,
        canvasHeight: Float,
        scale: Float,
        panX: Float,
        panY: Float,
    ): Pair<Float, Float> {
        val safeScale = if (scale.isFinite() && scale > 0.01f) scale else 1f
        val cx = canvasWidth / 2f
        val cy = canvasHeight / 2f
        val x = cx + (tapX - panX - cx) / safeScale
        val y = cy + (tapY - panY - cy) / safeScale
        return x to y
    }

    /** Collects sorted unique node categories, mapping blank categories to `"Other"`. */
    fun collectCategories(nodes: List<WikiGraphNodeDto>): List<String> =
        nodes.map { it.normalizedCategory }.distinct().sorted()

    /** Filters nodes by [category] (blank = all) and keeps only edges linking visible nodes. */
    fun filterGraph(
        nodes: List<WikiGraphNodeDto>,
        edges: List<WikiGraphEdgeDto>,
        category: String,
    ): Pair<List<WikiGraphNodeDto>, List<WikiGraphEdgeDto>> {
        val cleanCat = category.trim()
        val visibleNodes = if (cleanCat.isEmpty()) {
            nodes
        } else {
            nodes.filter { it.normalizedCategory == cleanCat }
        }
        val visibleIds = visibleNodes.mapTo(HashSet(visibleNodes.size)) { it.id }
        val visibleEdges = edges.filter { visibleIds.contains(it.source) && visibleIds.contains(it.target) }
        return visibleNodes to visibleEdges
    }

    /** Fallback nodes when the graph payload is empty but Wiki documents exist. */
    fun fallbackNodesFromDocuments(documents: List<RemoteDocumentDto>): List<WikiGraphNodeDto> =
        documents.map { doc ->
            WikiGraphNodeDto(
                id = doc.id,
                title = doc.title.ifBlank { doc.id },
                category = "Project",
                body = doc.format,
            )
        }

    /** CJK-aware graph node label truncation matching `wiki.go`'s `truncateGraphLabel`. */
    fun truncateLabel(text: String, maxUnits: Int = 18): String {
        var total = 0
        for (ch in text) {
            total += if (ch.code >= 0x1100) 2 else 1
        }
        if (total <= maxUnits) return text
        val limit = (maxUnits - 1).coerceAtLeast(1)
        val sb = StringBuilder()
        var units = 0
        for (ch in text) {
            val w = if (ch.code >= 0x1100) 2 else 1
            if (units + w > limit) break
            sb.append(ch)
            units += w
        }
        return "$sb..."
    }
}

/**
 * Library -> Wiki tab: interactive pan/zoom Knowledge Graph canvas, category filters,
 * accessible entity node chips, Wiki Pages view toggle, refresh, and Markdown page detail sheet.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LibraryWikiTab(
    controller: WikiMemoryController,
    modifier: Modifier = Modifier,
) {
    val state by controller.wiki.collectAsState()
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    LaunchedEffect(Unit) {
        controller.loadWiki()
    }

    val allNodes = remember(state.graph, state.documents) {
        val graphNodes = state.graph?.nodes.orEmpty()
        if (graphNodes.isNotEmpty()) graphNodes else WikiGraphLayout.fallbackNodesFromDocuments(state.documents)
    }
    val allEdges = remember(state.graph) { state.graph?.edges.orEmpty() }
    val categories = remember(allNodes) { WikiGraphLayout.collectCategories(allNodes) }
    val (visibleNodes, visibleEdges) = remember(allNodes, allEdges, state.selectedCategory) {
        WikiGraphLayout.filterGraph(allNodes, allEdges, state.selectedCategory)
    }
    val nodeCategoryByKey = remember(allNodes) {
        buildMap<String, String> {
            allNodes.forEach { node ->
                val cat = node.normalizedCategory
                put(node.id.lowercase(Locale.ROOT), cat)
                if (node.title.isNotBlank()) {
                    put(node.title.lowercase(Locale.ROOT), cat)
                }
            }
        }
    }
    val filteredDocs = remember(state.documents, state.selectedCategory, nodeCategoryByKey) {
        val cleanCat = state.selectedCategory.trim()
        if (cleanCat.isEmpty()) {
            state.documents
        } else {
            state.documents.filter { doc ->
                val byId = nodeCategoryByKey[doc.id.lowercase(Locale.ROOT)]
                val byTitle = nodeCategoryByKey[doc.title.lowercase(Locale.ROOT)]
                val byStem = nodeCategoryByKey[doc.title.removeSuffix(".md").lowercase(Locale.ROOT)]
                (byId ?: byTitle ?: byStem ?: "Other") == cleanCat
            }
        }
    }

    val statusLabel = wikiStatusLabel(state.wiki?.state.orEmpty())
    val viewOptions = listOf(
        WikiViewMode.GRAPH.name to stringResource(R.string.wiki_view_graph),
        WikiViewMode.PAGES.name to stringResource(R.string.wiki_view_pages),
    )

    Column(modifier = modifier.fillMaxSize()) {
        // Compact header with view switcher and Refresh action
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 6.dp, top = 8.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = stringResource(R.string.wiki_header_title),
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = stringResource(R.string.wiki_meta_summary, statusLabel, state.pageCount),
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            TownSegmentedPill(
                options = viewOptions,
                selectedKey = state.viewMode.name,
                onSelect = { key ->
                    val mode = if (key == WikiViewMode.PAGES.name) WikiViewMode.PAGES else WikiViewMode.GRAPH
                    controller.setWikiViewMode(mode)
                },
                width = 148.dp,
            )

            if (state.refreshing) {
                Box(
                    modifier = Modifier.size(TownTheme.spacing.touchTarget),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            } else {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.wiki_refresh_btn),
                    onClick = {
                        haptics?.tick()
                        controller.refreshWiki()
                    },
                )
            }
        }

        if (state.previewCount > 0) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TownBadge(
                    label = stringResource(R.string.wiki_preview_ready, state.previewCount),
                    dotColor = colors.infoDot,
                )
            }
        }

        val err = state.error
        if (!err.isNullOrBlank()) {
            TownNoticeBanner(
                message = err,
                isError = true,
                actionLabel = stringResource(R.string.wiki_retry),
                onAction = { controller.loadWiki(force = true) },
                onDismiss = { controller.dismissWikiError() },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        // Keep category filters visible in both Graph and Pages modes
        if (categories.isNotEmpty() && (allNodes.isNotEmpty() || state.documents.isNotEmpty())) {
            WikiCategoryChipRow(
                categories = categories,
                selectedCategory = state.selectedCategory,
                onSelect = { cat -> controller.selectWikiCategory(cat) },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp),
            )
        }

        if (state.loading && allNodes.isEmpty() && state.documents.isEmpty()) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(24.dp),
                    strokeWidth = 2.2.dp,
                    color = colors.ink,
                )
            }
        } else if (state.viewMode == WikiViewMode.GRAPH) {
            if (allNodes.isEmpty()) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_sparkles,
                        title = stringResource(R.string.wiki_graph_empty_title),
                        subtitle = stringResource(R.string.wiki_graph_empty_body),
                        actionLabel = stringResource(
                            if (state.refreshing) R.string.wiki_refreshing else R.string.wiki_refresh_btn,
                        ),
                        onAction = {
                            if (!state.refreshing) {
                                controller.refreshWiki()
                            }
                        },
                        primaryAction = true,
                    )
                }
            } else {
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    // Interactive pan/zoom Knowledge Graph canvas + stats/reset bar
                    WikiInteractiveGraphCard(
                        nodes = visibleNodes,
                        edges = visibleEdges,
                        selectedNodeId = state.selectedNodeId,
                        onSelectNode = { node ->
                            haptics?.tick()
                            controller.openWikiNode(node)
                        },
                    )

                    // Accessible entity node chips below the graph
                    Text(
                        text = stringResource(R.string.wiki_nodes_section_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )

                    FlowRow(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(bottom = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        visibleNodes.forEach { node ->
                            val isSelected = node.id == state.selectedNodeId
                            val nodeA11y = stringResource(R.string.wiki_open_node_a11y, node.title.ifBlank { node.id })
                            val dotColor = wikiCategoryColor(node.category)
                            Box(
                                modifier = Modifier
                                    .heightIn(min = TownTheme.spacing.touchTarget)
                                    .semantics { contentDescription = nodeA11y }
                                    .clip(TownTheme.shapes.control)
                                    .clickable(role = Role.Button) {
                                        haptics?.tick()
                                        controller.openWikiNode(node)
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .clip(TownTheme.shapes.control)
                                        .background(if (isSelected) colors.ink else colors.surface)
                                        .border(
                                            width = 0.75.dp,
                                            color = if (isSelected) colors.ink else colors.borderHairline,
                                            shape = TownTheme.shapes.control,
                                        )
                                        .padding(horizontal = 11.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(6.5.dp)
                                            .clip(CircleShape)
                                            .background(if (isSelected) colors.onPrimary else dotColor),
                                    )
                                    Text(
                                        text = node.title.ifBlank { node.id },
                                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                                        color = if (isSelected) colors.onPrimary else colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        } else {
            // Wiki Pages list mode
            val docs = state.documents
            val markdownFallback = stringResource(R.string.wiki_format_markdown)
            if (docs.isEmpty() && allNodes.isEmpty()) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_sparkles,
                        title = stringResource(R.string.wiki_header_title),
                        subtitle = stringResource(R.string.wiki_pages_empty),
                        actionLabel = stringResource(
                            if (state.refreshing) R.string.wiki_refreshing else R.string.wiki_refresh_btn,
                        ),
                        onAction = {
                            if (!state.refreshing) {
                                controller.refreshWiki()
                            }
                        },
                        primaryAction = true,
                    )
                }
            } else if (docs.isNotEmpty()) {
                if (filteredDocs.isEmpty()) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_library,
                            title = stringResource(R.string.wiki_pages_filtered_empty),
                            actionLabel = stringResource(R.string.wiki_cat_all),
                            onAction = { controller.selectWikiCategory("") },
                        )
                    }
                } else {
                    val justNowLabel = stringResource(R.string.common_just_now)
                    LazyColumn(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                        contentPadding = PaddingValues(vertical = 4.dp),
                    ) {
                        itemsIndexed(items = filteredDocs, key = { _, d -> d.id }) { index, doc ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable(role = Role.Button) {
                                        haptics?.tick()
                                        controller.openWikiDocument(doc)
                                    }
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(34.dp)
                                        .clip(TownTheme.shapes.control)
                                        .background(colors.muted),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    TownIcon(
                                        resId = R.drawable.ic_town_library,
                                        contentDescription = null,
                                        size = 16.dp,
                                        tint = colors.inkSecondary,
                                    )
                                }
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(3.dp),
                                ) {
                                    Text(
                                        text = doc.title.ifBlank { doc.id },
                                        style = TownTheme.typography.rowTitle,
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    val ts = formatCompactTimestamp(doc.updatedAt, justNowLabel = justNowLabel)
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        TownBadge(label = doc.format.ifBlank { markdownFallback })
                                        if (ts.isNotBlank()) {
                                            Text(
                                                text = ts,
                                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                                color = colors.inkSubtle,
                                            )
                                        }
                                    }
                                }
                                TownIcon(
                                    resId = R.drawable.ic_town_chevron_right,
                                    contentDescription = null,
                                    size = 15.dp,
                                    tint = colors.inkSubtle,
                                )
                            }
                            if (index < filteredDocs.lastIndex) {
                                TownHairline(startInset = 62.dp)
                            }
                        }
                    }
                }
            } else if (visibleNodes.isEmpty()) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_library,
                        title = stringResource(R.string.wiki_pages_filtered_empty),
                        actionLabel = stringResource(R.string.wiki_cat_all),
                        onAction = { controller.selectWikiCategory("") },
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentPadding = PaddingValues(vertical = 4.dp),
                ) {
                    itemsIndexed(items = visibleNodes, key = { _, n -> n.id }) { index, node ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(role = Role.Button) {
                                    haptics?.tick()
                                    controller.openWikiNode(node)
                                }
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(10.dp)
                                    .clip(CircleShape)
                                    .background(wikiCategoryColor(node.category)),
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = node.title.ifBlank { node.id },
                                    style = TownTheme.typography.rowTitle,
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (node.description.isNotBlank()) {
                                    Text(
                                        text = node.description,
                                        style = TownTheme.typography.meta,
                                        color = colors.inkMuted,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            TownBadge(label = wikiCategoryLabel(node.normalizedCategory))
                        }
                        if (index < visibleNodes.lastIndex) {
                            TownHairline(startInset = 38.dp)
                        }
                    }
                }
            }
        }
    }

    // Wiki Page Detail Modal Sheet
    if (state.pageSheetOpen && state.activePage != null) {
        WikiPageDetailSheet(
            page = state.activePage!!,
            loading = state.pageLoading,
            error = state.pageError,
            onJumpToNode = { id ->
                haptics?.tick()
                controller.openWikiNodeById(id)
            },
            onDismiss = { controller.dismissWikiPage() },
        )
    }
}

@Composable
private fun WikiCategoryChipRow(
    categories: List<String>,
    selectedCategory: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TownFilterChip(
            label = stringResource(R.string.wiki_cat_all),
            selected = selectedCategory.isEmpty(),
            onClick = { onSelect("") },
        )
        categories.forEach { cat ->
            val isSelected = selectedCategory == cat
            TownFilterChip(
                label = wikiCategoryLabel(cat),
                selected = isSelected,
                dotColor = if (isSelected) colors.onPrimary else wikiCategoryColor(cat),
                onClick = { onSelect(cat) },
            )
        }
    }
}

@Composable
private fun WikiInteractiveGraphCard(
    nodes: List<WikiGraphNodeDto>,
    edges: List<WikiGraphEdgeDto>,
    selectedNodeId: String?,
    onSelectNode: (WikiGraphNodeDto) -> Unit,
) {
    val colors = TownTheme.colors
    val density = LocalDensity.current.density
    val textMeasurer = rememberTextMeasurer()
    val latestOnSelectNode by rememberUpdatedState(onSelectNode)
    val labelStyle = TownTheme.typography.badge.copy(
        fontSize = 10.sp,
        lineHeight = 12.sp,
        fontWeight = FontWeight.Medium,
        color = colors.ink,
    )

    var scale by remember { mutableFloatStateOf(1f) }
    var panX by remember { mutableFloatStateOf(0f) }
    var panY by remember { mutableFloatStateOf(0f) }
    var canvasPxSize by remember { mutableStateOf(IntSize.Zero) }

    LaunchedEffect(nodes, edges) {
        scale = 1f
        panX = 0f
        panY = 0f
    }

    val widthDp = if (canvasPxSize.width > 0) canvasPxSize.width / density else 0f
    val heightDp = if (canvasPxSize.height > 0) canvasPxSize.height / density else 0f

    val positions = remember(nodes, edges, widthDp, heightDp) {
        WikiGraphLayout.computeLayout(nodes, edges, widthDp, heightDp)
    }
    val posById = remember(positions) { positions.associateBy { it.node.id } }
    val orderedLabelPositions = remember(positions, selectedNodeId) {
        positions.sortedWith(
            compareByDescending<WikiGraphNodePos> { selectedNodeId != null && it.node.id == selectedNodeId }
                .thenByDescending { it.radius },
        )
    }
    val isTransformed = scale != 1f || panX != 0f || panY != 0f

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        // Stats & Reset Zoom row
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.wiki_stats, nodes.size, edges.size),
                style = TownTheme.typography.meta.tabular().copy(fontWeight = FontWeight.Medium),
                color = colors.inkMuted,
            )
            TownCompactButton(
                label = stringResource(R.string.wiki_reset_zoom),
                enabled = isTransformed,
                onClick = {
                    scale = 1f
                    panX = 0f
                    panY = 0f
                },
            )
        }

        val graphA11y = stringResource(R.string.wiki_graph_a11y)
        val cardShape = TownTheme.shapes.card

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(300.dp)
                .clip(cardShape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, cardShape)
                .clipToBounds()
                .semantics { contentDescription = graphA11y }
                .onSizeChanged { canvasPxSize = it }
                .pointerInput(positions, widthDp, heightDp, density) {
                    detectTapGestures(
                        onTap = { tapOffset ->
                            val tapDpX = tapOffset.x / density
                            val tapDpY = tapOffset.y / density
                            val (cx, cy) = WikiGraphLayout.screenToCanvas(
                                tapX = tapDpX,
                                tapY = tapDpY,
                                canvasWidth = widthDp,
                                canvasHeight = heightDp,
                                scale = scale,
                                panX = panX / density,
                                panY = panY / density,
                            )
                            val invScale = 1f / scale.coerceAtLeast(0.5f)
                            val hit = WikiGraphLayout.hitTest(
                                positions = positions,
                                px = cx,
                                py = cy,
                                hitPadding = 14f * invScale,
                                maxDistance = 30f * invScale,
                            )
                            if (hit != null) {
                                latestOnSelectNode(hit)
                            }
                        },
                        onDoubleTap = {
                            if (scale > 1.25f) {
                                scale = 1f
                                panX = 0f
                                panY = 0f
                            } else {
                                scale = 2.0f
                            }
                        },
                    )
                }
                // Consume pan & pinch gestures before ancestor verticalScroll sees them in Main pass.
                .pointerInput(Unit) {
                    awaitEachGesture {
                        var zoomAcc = 1f
                        var panAcc = Offset.Zero
                        var pastTouchSlop = false
                        val touchSlop = viewConfiguration.touchSlop

                        awaitFirstDown(requireUnconsumed = false)
                        do {
                            val event = awaitPointerEvent(pass = PointerEventPass.Main)
                            val canceled = event.changes.any { it.isConsumed }
                            if (!canceled) {
                                val zoomChange = event.calculateZoom()
                                val panChange = event.calculatePan()
                                val pressedCount = event.changes.count { it.pressed }

                                if (!pastTouchSlop) {
                                    zoomAcc *= zoomChange
                                    panAcc += panChange
                                    val centroidSize = event.calculateCentroidSize(useCurrent = false)
                                    val zoomMotion = abs(1f - zoomAcc) * centroidSize
                                    val panMotion = panAcc.getDistance()
                                    if (zoomMotion > touchSlop || panMotion > touchSlop || pressedCount > 1) {
                                        pastTouchSlop = true
                                    }
                                }

                                if (pastTouchSlop) {
                                    if (zoomChange != 1f || panChange != Offset.Zero) {
                                        val nextScale = (scale * zoomChange).coerceIn(0.5f, 4.0f)
                                        val maxPanX = (canvasPxSize.width * nextScale * 0.75f).coerceAtLeast(160f)
                                        val maxPanY = (canvasPxSize.height * nextScale * 0.75f).coerceAtLeast(160f)
                                        scale = nextScale
                                        panX = (panX + panChange.x).coerceIn(-maxPanX, maxPanX)
                                        panY = (panY + panChange.y).coerceIn(-maxPanY, maxPanY)
                                    }
                                    event.changes.forEach { change ->
                                        if (change.positionChanged()) {
                                            change.consume()
                                        }
                                    }
                                }
                            }
                        } while (!canceled && event.changes.any { it.pressed })
                    }
                },
        ) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                // Architectural dot-grid backdrop (stationary under graph layer)
                val dotColor = colors.inkSubtle.copy(alpha = 0.18f)
                val stepPx = 20.dp.toPx()
                val padPx = 12.dp.toPx()
                val dotRadius = 0.9.dp.toPx()
                var gx = padPx
                while (gx < size.width - 6.dp.toPx()) {
                    var gy = padPx
                    while (gy < size.height - 6.dp.toPx()) {
                        drawCircle(color = dotColor, radius = dotRadius, center = Offset(gx, gy))
                        gy += stepPx
                    }
                    gx += stepPx
                }

                withTransform({
                    translate(left = panX, top = panY)
                    scale(scaleX = scale, scaleY = scale, pivot = Offset(size.width / 2f, size.height / 2f))
                }) {
                    // Pass 1: Center-to-center edges
                    val directEdgeColor = colors.inkMuted.copy(alpha = 0.42f)
                    val mentionEdgeColor = colors.inkMuted.copy(alpha = 0.24f)
                    edges.forEach { edge ->
                        val a = posById[edge.source] ?: return@forEach
                        val b = posById[edge.target] ?: return@forEach
                        val isMention = edge.kind.equals("mention", ignoreCase = true)
                        drawLine(
                            color = if (isMention) mentionEdgeColor else directEdgeColor,
                            start = Offset(a.x * density, a.y * density),
                            end = Offset(b.x * density, b.y * density),
                            strokeWidth = (if (isMention) 1.1f else 1.5f) * density,
                        )
                    }

                    // Pass 2: Ringed nodes; highlight ONLY an explicitly selected node
                    // using its botanical TownNaturePalette hue and a crisp ink outer ring.
                    positions.forEach { np ->
                        val catColor = wikiCategoryColor(np.node.category)
                        val center = Offset(np.x * density, np.y * density)
                        val rPx = np.radius * density
                        val isFocus = selectedNodeId != null && selectedNodeId == np.node.id

                        if (isFocus) {
                            drawCircle(
                                color = catColor.copy(alpha = 0.20f),
                                radius = rPx + 7.dp.toPx(),
                                center = center,
                            )
                            drawCircle(
                                color = catColor,
                                radius = rPx,
                                center = center,
                            )
                            drawCircle(
                                color = colors.ink,
                                radius = rPx + 2.dp.toPx(),
                                center = center,
                                style = Stroke(width = 2.dp.toPx()),
                            )
                        } else {
                            drawCircle(
                                color = colors.surface,
                                radius = rPx,
                                center = center,
                            )
                            drawCircle(
                                color = catColor,
                                radius = rPx,
                                center = center,
                                style = Stroke(width = 2.2.dp.toPx()),
                            )
                        }
                    }
                }

                // Pass 3: Screen-space pill-backed labels anchored directly to each transformed
                // node without clamping to size.width (clipToBounds handles edges) and culling
                // overlapping secondary labels cleanly when zoomed out or dense.
                val pillPadH = 5.dp.toPx()
                val pillPadV = 2.dp.toPx()
                val minPillH = 15.dp.toPx()
                val labelGap = 4.dp.toPx()
                val cullPad = if (scale < 0.78f) 8.dp.toPx() else 3.dp.toPx()
                val viewportMargin = 24.dp.toPx()
                val canvasCenterX = size.width / 2f
                val canvasCenterY = size.height / 2f
                val placedRects = ArrayList<Rect>(orderedLabelPositions.size)

                orderedLabelPositions.forEach { np ->
                    val isFocus = selectedNodeId != null && selectedNodeId == np.node.id
                    val screenX = canvasCenterX + (np.x * density - canvasCenterX) * scale + panX
                    val screenY = canvasCenterY + (np.y * density - canvasCenterY) * scale + panY
                    val rScreen = np.radius * density * scale

                    val label = WikiGraphLayout.truncateLabel(np.node.title.ifBlank { np.node.id }, 18)
                    val measured = textMeasurer.measure(text = label, style = labelStyle)
                    val pillW = measured.size.width + pillPadH * 2
                    val pillH = max(minPillH, measured.size.height + pillPadV * 2)
                    val pillX = screenX - pillW / 2f
                    val pillY = screenY + rScreen + labelGap

                    if (pillX + pillW < -viewportMargin || pillX > size.width + viewportMargin ||
                        pillY + pillH < -viewportMargin || pillY > size.height + viewportMargin
                    ) {
                        return@forEach
                    }

                    val candidateRect = Rect(
                        left = pillX - cullPad,
                        top = pillY - cullPad,
                        right = pillX + pillW + cullPad,
                        bottom = pillY + pillH + cullPad,
                    )
                    if (!isFocus && placedRects.any { it.overlaps(candidateRect) }) {
                        return@forEach
                    }
                    placedRects.add(candidateRect)

                    val corner = CornerRadius(pillH / 2f, pillH / 2f)
                    drawRoundRect(
                        color = colors.surface.copy(alpha = 0.94f),
                        topLeft = Offset(pillX, pillY),
                        size = Size(pillW, pillH),
                        cornerRadius = corner,
                    )
                    drawRoundRect(
                        color = if (isFocus) colors.ink else colors.borderHairline,
                        topLeft = Offset(pillX, pillY),
                        size = Size(pillW, pillH),
                        cornerRadius = corner,
                        style = Stroke(width = if (isFocus) 1.dp.toPx() else 0.75.dp.toPx()),
                    )
                    drawText(
                        textLayoutResult = measured,
                        topLeft = Offset(
                            x = pillX + pillPadH,
                            y = pillY + (pillH - measured.size.height) / 2f,
                        ),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WikiPageDetailSheet(
    page: WikiPageResultDto,
    loading: Boolean,
    error: String?,
    onJumpToNode: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val categoryLabel = wikiCategoryLabel(page.category.ifBlank { stringResource(R.string.wiki_page_fallback) })

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = page.title.ifBlank { page.id },
        subtitle = page.path.takeIf { it.isNotBlank() && it != page.title },
        trailingHeader = {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (page.fromPreview) {
                    TownBadge(label = stringResource(R.string.wiki_preview_badge), dotColor = colors.infoDot)
                }
                TownBadge(label = categoryLabel, dotColor = wikiCategoryColor(page.category))
            }
        },
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 12.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (page.description.isNotBlank()) {
                Text(
                    text = page.description,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            }

            if (page.tags.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    page.tags.forEach { tag ->
                        TownBadge(label = "#$tag")
                    }
                }
            }

            if (page.neighbors.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.wiki_connected_pages),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        page.neighbors.forEach { neighbor ->
                            val jumpA11y = stringResource(R.string.wiki_jump_a11y, neighbor.title)
                            Box(
                                modifier = Modifier
                                    .heightIn(min = TownTheme.spacing.touchTarget)
                                    .semantics { contentDescription = jumpA11y }
                                    .clip(TownTheme.shapes.control)
                                    .clickable(role = Role.Button) { onJumpToNode(neighbor.id) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .clip(TownTheme.shapes.control)
                                        .background(colors.muted)
                                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.control)
                                        .padding(horizontal = 10.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(6.5.dp)
                                            .clip(CircleShape)
                                            .background(wikiCategoryColor(neighbor.category)),
                                    )
                                    Text(
                                        text = neighbor.title.ifBlank { neighbor.id },
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            TownHairline(color = colors.borderHairline)

            if (loading && page.body.isBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(20.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            } else if (!error.isNullOrBlank() && page.body.isBlank()) {
                Text(
                    text = error,
                    style = TownTheme.typography.meta,
                    color = colors.danger,
                )
            } else if (page.body.isNotBlank()) {
                TownMarkdown(
                    markdown = page.body,
                    style = TownMarkdownDefaults.peer().copy(surface = colors.surface),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 12.dp),
                )
            } else {
                Text(
                    text = stringResource(R.string.wiki_body_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(bottom = 12.dp),
                )
            }
        }
    }
}

private fun wikiCategoryColor(category: String): Color =
    when (category.trim().lowercase(Locale.ROOT)) {
        "session" -> TownNaturePalette.Bluebell
        "client" -> TownNaturePalette.Acorn
        "contact" -> TownNaturePalette.Bubblegum
        "project" -> TownNaturePalette.Lake
        "topic" -> TownNaturePalette.Lavender
        else -> TownNaturePalette.Rain
    }

@Composable
private fun wikiCategoryLabel(category: String): String =
    when (category.trim().lowercase(Locale.ROOT)) {
        "project" -> stringResource(R.string.wiki_cat_project)
        "topic" -> stringResource(R.string.wiki_cat_topic)
        "session" -> stringResource(R.string.wiki_cat_session)
        "client" -> stringResource(R.string.wiki_cat_client)
        "contact" -> stringResource(R.string.wiki_cat_contact)
        "other", "" -> stringResource(R.string.wiki_cat_other)
        else -> category
    }

@Composable
private fun wikiStatusLabel(status: String): String =
    when (status.trim().lowercase(Locale.ROOT)) {
        "ready", "published" -> stringResource(R.string.wiki_status_ready)
        "building", "refreshing", "running" -> stringResource(R.string.wiki_status_building)
        "failed", "error" -> stringResource(R.string.wiki_status_failed)
        else -> stringResource(R.string.wiki_status_uninitialized)
    }
