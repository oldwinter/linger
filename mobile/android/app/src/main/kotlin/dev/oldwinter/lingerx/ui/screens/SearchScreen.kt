package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.GlobalSearch
import dev.oldwinter.lingerx.core.GlobalSearchState
import dev.oldwinter.lingerx.core.SearchGroup
import dev.oldwinter.lingerx.core.SearchHitDto
import dev.oldwinter.lingerx.core.SearchResultsDto
import dev.oldwinter.lingerx.core.SearchTarget
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSkeletonBlock
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay

/**
 * Global search across messages, rooms, documents, and work (legacy Library search).
 * Queries are debounced into `search.query`; live TeamHub hits come first and offline
 * FTS5 cache hits are marked "Cached".
 */
@Composable
fun SearchScreen(
    initialQuery: String,
    nativeCoreActive: Boolean,
    onBack: () -> Unit,
    onOpenRoom: (roomId: String) -> Unit,
    onOpenWork: () -> Unit,
    modifier: Modifier = Modifier,
    onOpenDocument: (docId: String, title: String) -> Unit = { _, _ -> },
    onOpenRoomMessage: ((roomId: String, messageId: String?) -> Unit)? = null,
    onOpenWorkTarget: ((entityId: String, kind: String) -> Unit)? = null,
    runQuery: suspend (String) -> Result<SearchResultsDto> = GlobalSearch::query,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val focusManager = LocalFocusManager.current
    val focusRequester = remember { FocusRequester() }
    var query by rememberSaveable { mutableStateOf(initialQuery) }
    var state by remember { mutableStateOf(GlobalSearchState()) }
    var retryTick by remember { mutableIntStateOf(0) }
    var immediateTick by remember { mutableIntStateOf(0) }
    var selectedGroup by remember { mutableStateOf<SearchGroup?>(null) }
    var recentQueries by rememberSaveable { mutableStateOf(emptyList<String>()) }

    LaunchedEffect(nativeCoreActive) {
        if (nativeCoreActive) {
            runCatching { focusRequester.requestFocus() }
        }
    }

    // Each keystroke restarts this effect, which both debounces and cancels stale queries.
    LaunchedEffect(query, retryTick, immediateTick, nativeCoreActive) {
        val q = GlobalSearch.normalizeQuery(query)
        if (q.isEmpty() || !nativeCoreActive) {
            state = GlobalSearchState(query = q)
            selectedGroup = null
            return@LaunchedEffect
        }
        val skipDebounce = immediateTick > 0
        if (!skipDebounce) {
            delay(GlobalSearch.DEBOUNCE_MS)
        }
        state = state.copy(query = q, loading = true, error = null)
        val outcome = runQuery(q)
        state = outcome.fold(
            onSuccess = {
                recentQueries = (listOf(q) + recentQueries.filterNot { existing -> existing.equals(q, ignoreCase = true) }).take(8)
                GlobalSearchState(query = q, results = it)
            },
            onFailure = { GlobalSearchState(query = q, error = it.message.orEmpty()) },
        )
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 4.dp, end = 12.dp, top = 4.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.chat_back_a11y),
                onClick = {
                    haptics?.tick()
                    onBack()
                },
            )
            Row(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.surface)
                    .border(1.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                    .padding(start = 12.dp, end = if (query.isNotEmpty()) 2.dp else 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_search,
                    contentDescription = null,
                    size = 16.dp,
                    tint = colors.inkMuted,
                )
                Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                    if (query.isEmpty()) {
                        Text(
                            text = stringResource(R.string.search_placeholder),
                            style = TownTheme.typography.meta,
                            color = colors.inkSubtle,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    BasicTextField(
                        value = query,
                        onValueChange = {
                            query = it
                            immediateTick = 0
                        },
                        singleLine = true,
                        textStyle = TownTheme.typography.body.copy(color = colors.ink, fontSize = 14.sp),
                        cursorBrush = SolidColor(colors.focus),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(
                            onSearch = {
                                focusManager.clearFocus()
                                if (GlobalSearch.normalizeQuery(query).isNotEmpty()) {
                                    immediateTick++
                                }
                            },
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .focusRequester(focusRequester),
                    )
                }
                if (state.loading) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 1.6.dp,
                        color = colors.inkMuted,
                    )
                }
                if (query.isNotEmpty()) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_close,
                        contentDescription = stringResource(R.string.common_clear),
                        iconSize = 15.dp,
                        tint = colors.inkMuted,
                        onClick = {
                            haptics?.tick()
                            query = ""
                            immediateTick = 0
                        },
                    )
                }
            }
        }
        TownHairline(color = colors.borderHairline)

        val results = state.results
        when {
            !nativeCoreActive -> SearchMessage(
                title = stringResource(R.string.search_title),
                body = stringResource(R.string.search_unavailable),
                modifier = Modifier.weight(1f),
            )

            GlobalSearch.normalizeQuery(query).isEmpty() -> {
                if (recentQueries.isNotEmpty()) {
                    TownReadableContainer(
                        maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                    ) {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(bottom = 24.dp),
                        ) {
                            item(key = "recent_header") {
                                Text(
                                    text = stringResource(R.string.search_recent_title),
                                    style = TownTheme.typography.eyebrow,
                                    color = colors.inkMuted,
                                    modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
                                )
                            }
                            itemsIndexed(
                                items = recentQueries,
                                key = { index, item -> "recent:$index:$item" },
                            ) { _, recent ->
                                RecentSearchRow(
                                    query = recent,
                                    onSelect = {
                                        haptics?.tick()
                                        query = recent
                                        immediateTick++
                                    },
                                    onRemove = {
                                        haptics?.tick()
                                        recentQueries = recentQueries.filterNot { it == recent }
                                    },
                                )
                                TownHairline(startInset = 52.dp)
                            }
                        }
                    }
                } else {
                    SearchMessage(
                        title = stringResource(R.string.search_hint_title),
                        body = stringResource(R.string.search_hint_body),
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            state.error != null -> SearchMessage(
                title = stringResource(R.string.search_error_title),
                body = state.error.orEmpty(),
                actionLabel = stringResource(R.string.common_retry),
                onAction = { retryTick++ },
                modifier = Modifier.weight(1f),
            )

            results == null -> SearchSkeletonList(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            )

            results.results.isEmpty() -> Column(modifier = Modifier.weight(1f)) {
                SearchBanners(state = state)
                SearchMessage(
                    title = stringResource(R.string.search_empty, state.query),
                    body = stringResource(R.string.search_empty_body),
                    actionLabel = stringResource(R.string.search_clear),
                    onAction = { query = "" },
                    modifier = Modifier.weight(1f),
                )
            }

            else -> {
                val allSections = remember(results) { GlobalSearch.group(results.results) }
                val activeGroup = selectedGroup?.takeIf { g -> allSections.any { it.group == g } }
                val visibleSections = remember(allSections, activeGroup) {
                    if (activeGroup == null) allSections else allSections.filter { it.group == activeGroup }
                }
                val countsByGroup = remember(allSections) { allSections.associate { it.group to it.hits.size } }
                val filterGroups = listOf(
                    SearchGroup.MESSAGES,
                    SearchGroup.ROOMS,
                    SearchGroup.DOCUMENTS,
                    SearchGroup.WORK,
                )

                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .alpha(if (state.loading) 0.58f else 1f),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TownFilterChip(
                            label = stringResource(R.string.search_filter_all),
                            selected = activeGroup == null,
                            count = results.results.size,
                            onClick = {
                                haptics?.tick()
                                selectedGroup = null
                            },
                        )
                        filterGroups.forEach { group ->
                            val count = countsByGroup[group] ?: 0
                            if (count > 0) {
                                TownFilterChip(
                                    label = stringResource(group.labelRes()),
                                    selected = activeGroup == group,
                                    count = count,
                                    onClick = {
                                        haptics?.tick()
                                        selectedGroup = if (activeGroup == group) null else group
                                    },
                                )
                            }
                        }
                    }
                    TownHairline(color = colors.borderHairline)

                    TownReadableContainer(
                        maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                    ) {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(bottom = 24.dp),
                        ) {
                            item(key = "banners") { SearchBanners(state = state) }
                            visibleSections.forEach { section ->
                                item(key = "header_${section.group.name}") {
                                    Text(
                                        text = stringResource(section.group.labelRes()),
                                        style = TownTheme.typography.eyebrow,
                                        color = colors.inkMuted,
                                        modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp),
                                    )
                                }
                                itemsIndexed(
                                    items = section.hits,
                                    key = { index, hit -> "${section.group.name}:$index:${hit.kind}:${hit.entityId}:${hit.source}" },
                                ) { _, hit ->
                                    val target = GlobalSearch.targetOf(hit)
                                    SearchHitRow(
                                        hit = hit,
                                        query = state.query,
                                        onClick = when (target) {
                                            is SearchTarget.Room -> {
                                                {
                                                    if (onOpenRoomMessage != null) {
                                                        onOpenRoomMessage(target.roomId, target.focusMessageId)
                                                    } else {
                                                        onOpenRoom(target.roomId)
                                                    }
                                                }
                                            }
                                            is SearchTarget.Document -> {
                                                { onOpenDocument(target.docId, target.title) }
                                            }
                                            is SearchTarget.Work -> {
                                                {
                                                    if (onOpenWorkTarget != null) {
                                                        onOpenWorkTarget(target.entityId, target.kind)
                                                    } else {
                                                        onOpenWork()
                                                    }
                                                }
                                            }
                                            SearchTarget.None -> null
                                        },
                                    )
                                    TownHairline(startInset = 52.dp)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun SearchGroup.labelRes(): Int = when (this) {
    SearchGroup.MESSAGES -> R.string.search_section_messages
    SearchGroup.ROOMS -> R.string.search_section_rooms
    SearchGroup.DOCUMENTS -> R.string.search_section_documents
    SearchGroup.WORK -> R.string.search_section_work
    SearchGroup.OTHER -> R.string.search_section_other
}

private fun SearchGroup.iconRes(): Int = when (this) {
    SearchGroup.MESSAGES -> R.drawable.ic_town_rooms
    SearchGroup.ROOMS -> R.drawable.ic_town_rooms
    SearchGroup.DOCUMENTS -> R.drawable.ic_town_library
    SearchGroup.WORK -> R.drawable.ic_town_work
    SearchGroup.OTHER -> R.drawable.ic_town_search
}

@Composable
private fun SearchBanners(state: GlobalSearchState) {
    val colors = TownTheme.colors
    val liveError = state.results?.liveError?.takeIf { it.isNotBlank() }
    val text = when {
        liveError != null -> stringResource(R.string.search_live_error, liveError)
        state.offlineOnly -> stringResource(R.string.search_offline_banner)
        else -> return
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(colors.warnSoft)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownIcon(
            resId = if (liveError != null) R.drawable.ic_town_alert else R.drawable.ic_town_wifi,
            contentDescription = null,
            size = 15.dp,
            tint = colors.warnText,
        )
        Text(
            text = text,
            style = TownTheme.typography.meta,
            color = colors.warnText,
        )
    }
}

@Composable
private fun SearchHitRow(
    hit: SearchHitDto,
    query: String,
    onClick: (() -> Unit)?,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val group = GlobalSearch.groupOf(hit.kind)
    val justNowLabel = stringResource(R.string.common_just_now)
    val snippet = hit.snippet.orEmpty().replace('\n', ' ').trim()
    val styledSnippet = remember(snippet, query, hit.source, colors) {
        buildAnnotatedString {
            GlobalSearch.snippetRuns(snippet, query, bracketMarked = hit.isOfflineCache).forEach { run ->
                if (run.highlighted) {
                    withStyle(
                        SpanStyle(
                            color = colors.ink,
                            background = colors.warnSoft,
                            fontWeight = FontWeight.SemiBold,
                        ),
                    ) { append(run.text) }
                } else {
                    append(run.text)
                }
            }
        }
    }
    val meta = listOfNotNull(
        hit.roomName?.takeIf { it.isNotBlank() && group == SearchGroup.MESSAGES },
        hit.createdAt?.takeIf { it.isNotBlank() }?.let { formatCompactTimestamp(it, justNowLabel = justNowLabel) },
    ).joinToString(" · ")

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .then(
                if (onClick != null) {
                    Modifier.clickable(role = Role.Button) {
                        haptics?.tick()
                        onClick()
                    }
                } else {
                    Modifier
                },
            )
            .padding(horizontal = 16.dp, vertical = 11.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(24.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(resId = group.iconRes(), contentDescription = null, size = 13.dp, tint = colors.inkSecondary)
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = hit.title.ifBlank { hit.entityId },
                    style = TownTheme.typography.rowTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (hit.isOfflineCache) {
                    TownBadge(label = stringResource(R.string.search_source_cached))
                }
            }
            if (styledSnippet.isNotEmpty()) {
                Text(
                    text = styledSnippet,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (meta.isNotEmpty()) {
                Text(
                    text = meta,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (onClick != null) {
            TownIcon(
                resId = R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 14.dp,
                tint = colors.inkSubtle,
                modifier = Modifier.padding(top = 3.dp),
            )
        }
    }
}

@Composable
private fun RecentSearchRow(
    query: String,
    onSelect: () -> Unit,
    onRemove: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button, onClick = onSelect)
            .padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(24.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_history,
                contentDescription = null,
                size = 13.dp,
                tint = colors.inkSecondary,
            )
        }
        Text(
            text = query,
            style = TownTheme.typography.rowTitle,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        TownCompactIconButton(
            iconRes = R.drawable.ic_town_close,
            contentDescription = stringResource(R.string.search_recent_remove_a11y),
            iconSize = 14.dp,
            tint = colors.inkMuted,
            onClick = onRemove,
        )
    }
}

@Composable
private fun SearchSkeletonList(modifier: Modifier = Modifier) {
    TownReadableContainer(
        maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 16.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            TownSkeletonBlock(
                modifier = Modifier
                    .fillMaxWidth(0.24f)
                    .height(12.dp),
            )
            repeat(5) { idx ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    TownSkeletonBlock(
                        modifier = Modifier.size(24.dp),
                        shape = RoundedCornerShape(6.dp),
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        TownSkeletonBlock(
                            modifier = Modifier
                                .fillMaxWidth(if (idx % 2 == 0) 0.56f else 0.44f)
                                .height(14.dp),
                        )
                        TownSkeletonBlock(
                            modifier = Modifier
                                .fillMaxWidth(if (idx % 2 == 0) 0.88f else 0.72f)
                                .height(12.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchMessage(
    title: String,
    body: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(32.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = title,
                style = TownTheme.typography.rowTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            if (body.isNotBlank()) {
                Text(
                    text = body,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    textAlign = TextAlign.Center,
                )
            }
            if (actionLabel != null && onAction != null) {
                TownSecondaryButton(label = actionLabel, onClick = onAction)
            }
        }
    }
}

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun SearchScreenPreview() {
    TownTheme(darkTheme = false) {
        SearchScreen(
            initialQuery = "",
            nativeCoreActive = false,
            onBack = {},
            onOpenRoom = {},
            onOpenWork = {},
        )
    }
}
