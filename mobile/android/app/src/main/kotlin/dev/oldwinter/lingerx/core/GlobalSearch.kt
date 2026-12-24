package dev.oldwinter.lingerx.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Screen-local state of the global search screen. */
data class GlobalSearchState(
    val query: String = "",
    val loading: Boolean = false,
    val results: SearchResultsDto? = null,
    val error: String? = null,
) {
    /** Live search was skipped (no connected host), so every hit came from the offline cache. */
    val offlineOnly: Boolean get() = results != null && !results.liveSearched
}

enum class SearchGroup { MESSAGES, ROOMS, DOCUMENTS, WORK, OTHER }

data class SearchSection(val group: SearchGroup, val hits: List<SearchHitDto>)

/** Where tapping a search hit navigates. */
sealed interface SearchTarget {
    data class Room(val roomId: String, val focusMessageId: String? = null) : SearchTarget
    data class Document(val docId: String, val title: String = "") : SearchTarget
    data class Work(val entityId: String = "", val kind: String = "") : SearchTarget
    data object None : SearchTarget
}

/** One run of snippet text, highlighted when it matched the query. */
data class SnippetRun(val text: String, val highlighted: Boolean)

/** Pure search logic plus the `search.query` round trip, kept out of the ViewModel. */
object GlobalSearch {
    const val DEBOUNCE_MS: Long = 300L
    const val RESULT_LIMIT: Int = 30

    fun normalizeQuery(raw: String): String = raw.trim()

    fun groupOf(kind: String): SearchGroup = when (kind) {
        "message" -> SearchGroup.MESSAGES
        "room" -> SearchGroup.ROOMS
        "document" -> SearchGroup.DOCUMENTS
        "work_item", "routine", "pocket_note" -> SearchGroup.WORK
        else -> SearchGroup.OTHER
    }

    /** Groups hits in a fixed section order, preserving the core's ranking inside each section. */
    fun group(hits: List<SearchHitDto>): List<SearchSection> {
        val byGroup = hits.groupBy { groupOf(it.kind) }
        return SearchGroup.entries.mapNotNull { g -> byGroup[g]?.let { SearchSection(g, it) } }
    }

    fun targetOf(hit: SearchHitDto): SearchTarget {
        val roomId = hit.roomId?.takeIf { it.isNotBlank() }
        return when (groupOf(hit.kind)) {
            SearchGroup.MESSAGES ->
                roomId?.let {
                    SearchTarget.Room(
                        roomId = it,
                        focusMessageId = hit.entityId.takeIf { id -> id.isNotBlank() },
                    )
                } ?: SearchTarget.None
            SearchGroup.ROOMS ->
                (roomId ?: hit.entityId.takeIf { it.isNotBlank() })
                    ?.let { SearchTarget.Room(roomId = it, focusMessageId = null) } ?: SearchTarget.None
            SearchGroup.WORK -> SearchTarget.Work(entityId = hit.entityId, kind = hit.kind)
            SearchGroup.DOCUMENTS ->
                hit.entityId.takeIf { it.isNotBlank() }
                    ?.let { SearchTarget.Document(docId = it, title = hit.title) } ?: SearchTarget.None
            SearchGroup.OTHER -> SearchTarget.None
        }
    }

    /**
     * Splits a snippet into highlighted runs. Offline FTS5 snippets mark matches with
     * `[` and `]`; live snippets are highlighted by case-insensitive query match.
     */
    fun snippetRuns(snippet: String, query: String, bracketMarked: Boolean): List<SnippetRun> {
        if (snippet.isEmpty()) return emptyList()
        return if (bracketMarked) bracketRuns(snippet) else queryRuns(snippet, normalizeQuery(query))
    }

    private fun bracketRuns(snippet: String): List<SnippetRun> {
        val runs = mutableListOf<SnippetRun>()
        var i = 0
        while (i < snippet.length) {
            val open = snippet.indexOf('[', i)
            val close = if (open >= 0) snippet.indexOf(']', open + 1) else -1
            if (open < 0 || close < 0) {
                runs += SnippetRun(snippet.substring(i), false)
                break
            }
            if (open > i) runs += SnippetRun(snippet.substring(i, open), false)
            if (close > open + 1) runs += SnippetRun(snippet.substring(open + 1, close), true)
            i = close + 1
        }
        return runs
    }

    private fun queryRuns(snippet: String, query: String): List<SnippetRun> {
        if (query.isEmpty()) return listOf(SnippetRun(snippet, false))
        val runs = mutableListOf<SnippetRun>()
        var i = 0
        while (i < snippet.length) {
            val idx = snippet.indexOf(query, i, ignoreCase = true)
            if (idx < 0) {
                runs += SnippetRun(snippet.substring(i), false)
                break
            }
            if (idx > i) runs += SnippetRun(snippet.substring(i, idx), false)
            runs += SnippetRun(snippet.substring(idx, idx + query.length), true)
            i = idx + query.length
        }
        return runs
    }

    /** Runs `search.query`; returns either the decoded results or the core's error message. */
    suspend fun query(query: String): Result<SearchResultsDto> {
        val visit = CoreBridge.capture("search.query") ?: return stale()
        val result = withContext(Dispatchers.IO) {
            val resp = CoreBridge.dispatch(visit, "search.query", buildJsonObject {
                put("query", query)
                put("limit", RESULT_LIMIT)
            })
            runCatching {
                val data = resp.data
                check(resp.ok && data != null) { resp.message ?: resp.code ?: "search failed" }
                val hits = CoreBridgeJson.decodeFromJsonElement(SearchResultsDto.serializer(), data)
                check(visit.owner.workspaceVerified != false ||
                    !hits.liveSearched && hits.results.all { it.isOfflineCache })
                hits
            }
        }
        return if (CoreBridge.current(visit, "search.query")) result else stale()
    }

    private fun stale() = Result.failure<SearchResultsDto>(IllegalStateException("STALE_SCOPE"))
}
