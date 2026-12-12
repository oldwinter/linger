package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.time.Instant

private const val TRANSCRIPT_PAGE_SIZE = 100

data class WikiUiState(
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    val wiki: PersonalWikiDto? = null,
    val graph: WikiGraphDataDto? = null,
    val documents: List<RemoteDocumentDto> = emptyList(),
    val previewCount: Int = 0,
    val selectedCategory: String = "",
    val viewMode: WikiViewMode = WikiViewMode.GRAPH,
    val selectedNodeId: String? = null,
    val pageSheetOpen: Boolean = false,
    val pageLoading: Boolean = false,
    val pageError: String? = null,
    val activePage: WikiPageResultDto? = null,
) {
    val pageCount: Int
        get() = documents.size.takeIf { it > 0 } ?: graph?.nodes?.size ?: 0
}

data class VoiceCaptureSheetState(
    val open: Boolean = false,
    val captureId: String = "",
    val loading: Boolean = false,
    val busy: Boolean = false,
    val polling: Boolean = false,
    val error: String? = null,
    val capture: VoiceCaptureDto? = null,
    val transcripts: List<VoiceTranscriptEventDto> = emptyList(),
    val transcriptTail: VoiceTranscriptEventDto? = null,
    val hasMoreTranscripts: Boolean = false,
    val partialTranscript: String = "",
    val questions: List<VoiceCaptureQuestionDto> = emptyList(),
    val sendingQuestionIds: Set<String> = emptySet(),
    val audioLoading: Boolean = false,
    val audioPath: String? = null,
    val audioMime: String = "",
    val audioBytes: Long = 0L,
    val audioError: String? = null,
)

data class MemoryUiState(
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    val items: List<PersonalMemoryEntryDto> = emptyList(),
    val activeCapture: VoiceCaptureDto? = null,
    val activeRoomName: String = "",
    val filter: MemoryFilterKind = MemoryFilterKind.ALL,
    val detailOpen: Boolean = false,
    val detailLoading: Boolean = false,
    val detailError: String? = null,
    val detailEntry: PersonalMemoryEntryDto? = null,
    val voiceCapture: VoiceCaptureSheetState = VoiceCaptureSheetState(),
)

/**
 * Screen-scoped feature controller for Library's Personal Wiki (Knowledge Graph +
 * page detail sheet) and Memory (journals, active Voice Capture live transcript
 * polling, meeting Q&A + send-to-task, and cached recorded audio fetch).
 */
class WikiMemoryController(
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val showToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    private val strings: (Int) -> String = { "" },
    private val dispatch: (String, JsonElement?) -> ActionResponseDto = { type, payload ->
        CoreBridge.dispatch(type, payload)
    },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val pollIntervalMs: Long = 2_500L,
) {
    private val _wiki = MutableStateFlow(WikiUiState())
    val wiki: StateFlow<WikiUiState> = _wiki.asStateFlow()

    private val _memory = MutableStateFlow(MemoryUiState())
    val memory: StateFlow<MemoryUiState> = _memory.asStateFlow()

    private var transcriptPollJob: Job? = null
    private var transcriptPollingPaused = false
    private var wikiPageRequestSeq: Long = 0L
    private var memoryDetailRequestSeq: Long = 0L
    @Volatile private var voiceCaptureRequestSeq: Long = 0L

    /** Resets per-host Wiki & Memory state and stops any background transcript polling. */
    fun reset() {
        stopTranscriptPolling()
        wikiPageRequestSeq++
        memoryDetailRequestSeq++
        voiceCaptureRequestSeq++
        _wiki.value = WikiUiState()
        _memory.value = MemoryUiState()
    }

    // --- Personal Wiki ---

    fun loadWiki(force: Boolean = false) {
        val cur = _wiki.value
        if (cur.loading || (cur.loaded && !force)) return

        if (!isNativeCoreActive()) {
            _wiki.update { it.copy(loaded = true, loading = false, error = null) }
            return
        }

        _wiki.update { it.copy(loading = true, error = null) }
        scope.launch(ioDispatcher) {
            val resp = dispatch("wiki.load", null)
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WikiLoadResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _wiki.update { prev ->
                        prev.copy(
                            loaded = true,
                            loading = false,
                            error = null,
                            wiki = decoded.wiki,
                            graph = decoded.graph,
                            documents = decoded.documents,
                            previewCount = decoded.previewCount,
                        )
                    }
                    return@launch
                }
            }
            _wiki.update { prev ->
                prev.copy(
                    loaded = true,
                    loading = false,
                    error = resp.message?.takeIf { it.isNotBlank() }
                        ?: strings(R.string.wiki_error_load).ifBlank { "Unable to load Personal Wiki" },
                )
            }
        }
    }

    fun refreshWiki() {
        if (_wiki.value.refreshing) return
        if (!isNativeCoreActive()) {
            _wiki.update { it.copy(loaded = true, refreshing = false, error = null) }
            return
        }

        _wiki.update { it.copy(refreshing = true, error = null) }
        scope.launch(ioDispatcher) {
            val resp = dispatch("wiki.refresh", null)
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WikiLoadResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _wiki.update { prev ->
                        prev.copy(
                            loaded = true,
                            refreshing = false,
                            error = null,
                            wiki = decoded.wiki ?: prev.wiki,
                            graph = decoded.graph ?: prev.graph,
                            documents = if (decoded.documents.isNotEmpty()) decoded.documents else prev.documents,
                            previewCount = decoded.previewCount,
                        )
                    }
                    val toast = strings(R.string.wiki_toast_refreshed)
                    if (toast.isNotBlank()) showToast(toast, false)
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() }
                ?: strings(R.string.wiki_error_refresh).ifBlank { "Unable to refresh Personal Wiki" }
            _wiki.update { it.copy(refreshing = false, error = errMsg) }
            showToast(errMsg, true)
        }
    }

    fun dismissWikiError() {
        _wiki.update { it.copy(error = null) }
    }

    fun selectWikiCategory(category: String) {
        _wiki.update { it.copy(selectedCategory = category) }
    }

    fun setWikiViewMode(mode: WikiViewMode) {
        _wiki.update { it.copy(viewMode = mode) }
    }

    fun openWikiNode(node: WikiGraphNodeDto) {
        val allNodes = _wiki.value.graph?.nodes.orEmpty()
        val initialNeighbors = buildLocalNeighbors(allNodes, node)
        val initialPage = WikiPageResultDto(
            id = node.id,
            title = node.title.ifBlank { node.id },
            category = node.category,
            description = node.description,
            path = node.id,
            body = node.body,
            tags = node.tags,
            links = node.links,
            backlinks = node.backlinks,
            neighbors = initialNeighbors,
        )
        openWikiPageInternal(
            nodeId = node.id,
            documentId = null,
            path = node.id,
            initialPage = initialPage,
        )
    }

    fun openWikiNodeById(nodeId: String) {
        val cleanId = nodeId.trim()
        if (cleanId.isEmpty()) return
        val existing = _wiki.value.graph?.nodes?.firstOrNull { it.id == cleanId }
        if (existing != null) {
            openWikiNode(existing)
        } else {
            openWikiPageInternal(
                nodeId = cleanId,
                documentId = null,
                path = cleanId,
                initialPage = WikiPageResultDto(id = cleanId, title = cleanId, path = cleanId),
            )
        }
    }

    fun openWikiDocument(doc: RemoteDocumentDto) {
        val matchingNode = _wiki.value.graph?.nodes?.firstOrNull {
            it.id.equals(doc.title, ignoreCase = true) ||
                it.id.equals(doc.title.removeSuffix(".md"), ignoreCase = true) ||
                it.title.equals(doc.title, ignoreCase = true)
        }
        val initial = if (matchingNode != null) {
            WikiPageResultDto(
                id = matchingNode.id,
                title = matchingNode.title.ifBlank { doc.title },
                category = matchingNode.category,
                description = matchingNode.description,
                path = doc.title,
                body = matchingNode.body,
                tags = matchingNode.tags,
                links = matchingNode.links,
                backlinks = matchingNode.backlinks,
                neighbors = buildLocalNeighbors(_wiki.value.graph?.nodes.orEmpty(), matchingNode),
            )
        } else {
            WikiPageResultDto(
                id = doc.id,
                title = doc.title.ifBlank { doc.id },
                path = doc.title,
            )
        }
        openWikiPageInternal(
            nodeId = matchingNode?.id,
            documentId = doc.id,
            path = doc.title,
            initialPage = initial,
        )
    }

    private fun openWikiPageInternal(
        nodeId: String?,
        documentId: String?,
        path: String?,
        initialPage: WikiPageResultDto,
    ) {
        val reqSeq = ++wikiPageRequestSeq
        val refreshId = _wiki.value.wiki?.latestRefreshId
        _wiki.update {
            it.copy(
                selectedNodeId = nodeId ?: initialPage.id,
                pageSheetOpen = true,
                pageLoading = isNativeCoreActive(),
                pageError = null,
                activePage = initialPage,
            )
        }
        if (!isNativeCoreActive()) return

        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                if (!nodeId.isNullOrBlank()) put("node_id", nodeId)
                if (!documentId.isNullOrBlank()) put("document_id", documentId)
                if (!path.isNullOrBlank()) put("path", path)
                if (!refreshId.isNullOrBlank()) put("refresh_id", refreshId)
            }
            val resp = dispatch("wiki.page", payload)
            if (reqSeq != wikiPageRequestSeq) return@launch
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WikiPageResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _wiki.update { prev ->
                        if (!prev.pageSheetOpen) prev
                        else prev.copy(
                            selectedNodeId = decoded.id.ifBlank { prev.selectedNodeId },
                            pageLoading = false,
                            pageError = null,
                            activePage = decoded,
                        )
                    }
                    return@launch
                }
            }
            // If we already have local node content, keep it visible without alarming error.
            _wiki.update { prev ->
                if (!prev.pageSheetOpen) prev
                else prev.copy(
                    pageLoading = false,
                    pageError = if (prev.activePage?.body.isNullOrBlank()) {
                        resp.message?.takeIf { it.isNotBlank() }
                    } else {
                        null
                    },
                )
            }
        }
    }

    fun dismissWikiPage() {
        wikiPageRequestSeq++
        _wiki.update { it.copy(pageSheetOpen = false, pageLoading = false, pageError = null) }
    }

    private fun buildLocalNeighbors(
        allNodes: List<WikiGraphNodeDto>,
        node: WikiGraphNodeDto,
    ): List<WikiPageNeighborDto> {
        val byId = allNodes.associateBy { it.id }
        val seen = HashSet<String>()
        val out = mutableListOf<WikiPageNeighborDto>()
        fun add(id: String, relation: String) {
            val clean = id.trim()
            if (clean.isEmpty() || clean == node.id || !seen.add(clean)) return
            val target = byId[clean]
            out += WikiPageNeighborDto(
                id = clean,
                title = target?.title?.ifBlank { clean } ?: clean,
                category = target?.category.orEmpty(),
                relation = relation,
            )
        }
        node.links.forEach { add(it, "link") }
        node.backlinks.forEach { add(it, "backlink") }
        return out
    }

    // --- Memory Journals ---

    fun loadMemory(force: Boolean = false) {
        val cur = _memory.value
        if (cur.loading || (cur.loaded && !force)) return

        if (!isNativeCoreActive()) {
            _memory.update { it.copy(loaded = true, loading = false, error = null) }
            return
        }

        _memory.update { it.copy(loading = true, error = null) }
        scope.launch(ioDispatcher) {
            val resp = dispatch("memory.list", buildJsonObject { put("limit", 50) })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<MemoryListResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _memory.update { prev ->
                        prev.copy(
                            loaded = true,
                            loading = false,
                            error = null,
                            items = decoded.items,
                            activeCapture = decoded.activeCapture,
                            activeRoomName = decoded.activeRoomName,
                        )
                    }
                    return@launch
                }
            }
            _memory.update { prev ->
                prev.copy(
                    loaded = true,
                    loading = false,
                    error = resp.message?.takeIf { it.isNotBlank() }
                        ?: strings(R.string.memory_error_load).ifBlank { "Unable to load Memory entries" },
                )
            }
        }
    }

    fun dismissMemoryError() {
        _memory.update { it.copy(error = null) }
    }

    fun selectMemoryFilter(filter: MemoryFilterKind) {
        _memory.update { it.copy(filter = filter) }
    }

    fun openMemoryEntry(entry: PersonalMemoryEntryDto) {
        val reqSeq = ++memoryDetailRequestSeq
        _memory.update {
            it.copy(
                detailOpen = true,
                detailLoading = isNativeCoreActive(),
                detailError = null,
                detailEntry = entry,
            )
        }
        if (!isNativeCoreActive()) return

        scope.launch(ioDispatcher) {
            val resp = dispatch("memory.entry", buildJsonObject { put("entry_id", entry.id) })
            if (reqSeq != memoryDetailRequestSeq) return@launch
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<MemoryEntryResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _memory.update { prev ->
                        if (!prev.detailOpen) prev
                        else prev.copy(
                            detailLoading = false,
                            detailError = null,
                            detailEntry = decoded.entry,
                        )
                    }
                    return@launch
                }
            }
            _memory.update { prev ->
                if (!prev.detailOpen) prev
                else prev.copy(
                    detailLoading = false,
                    detailError = if (prev.detailEntry?.content.isNullOrBlank() && prev.detailEntry?.summary.isNullOrBlank()) {
                        resp.message?.takeIf { it.isNotBlank() }
                    } else {
                        null
                    },
                )
            }
        }
    }

    fun dismissMemoryEntry() {
        memoryDetailRequestSeq++
        _memory.update { it.copy(detailOpen = false, detailLoading = false, detailError = null) }
    }

    // --- Voice Capture Detail, Live Transcript Poll, Q&A & Audio ---

    fun openVoiceCapture(captureId: String, initialCapture: VoiceCaptureDto? = null) {
        val cleanId = captureId.trim()
        if (cleanId.isEmpty()) return

        stopTranscriptPolling()
        val reqSeq = ++voiceCaptureRequestSeq

        _memory.update { prev ->
            prev.copy(
                detailOpen = false,
                voiceCapture = VoiceCaptureSheetState(
                    open = true,
                    captureId = cleanId,
                    loading = isNativeCoreActive(),
                    capture = initialCapture ?: VoiceCaptureDto(id = cleanId, status = "loading"),
                ),
            )
        }

        if (!isNativeCoreActive()) return

        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("capture_id", cleanId)
                if (!initialCapture?.voiceSessionId.isNullOrBlank()) {
                    put("voice_session_id", initialCapture!!.voiceSessionId)
                }
            }
            val resp = dispatch("memory.capture.get", payload)
            if (reqSeq != voiceCaptureRequestSeq) return@launch
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<VoiceCaptureDetailDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _memory.update { prev ->
                        if (reqSeq != voiceCaptureRequestSeq || !prev.voiceCapture.open || prev.voiceCapture.captureId != cleanId) prev
                        else prev.copy(
                            voiceCapture = prev.voiceCapture.copy(
                                loading = false,
                                error = null,
                                capture = decoded.capture,
                                transcripts = MemoryHelpers.mergeTranscriptEvents(emptyList(), decoded.transcripts, reset = true),
                                transcriptTail = decoded.transcripts.lastOrNull(),
                                hasMoreTranscripts = decoded.transcripts.size == TRANSCRIPT_PAGE_SIZE,
                                partialTranscript = decoded.partialTranscript,
                                questions = decoded.questions,
                            ),
                        )
                    }
                    startTranscriptPolling(reqSeq)
                    return@launch
                }
            }
            _memory.update { prev ->
                if (!prev.voiceCapture.open || prev.voiceCapture.captureId != cleanId) prev
                else prev.copy(
                    voiceCapture = prev.voiceCapture.copy(
                        loading = false,
                        error = resp.message?.takeIf { it.isNotBlank() }
                            ?: strings(R.string.memory_error_capture).ifBlank { "Unable to load Voice Capture" },
                    ),
                )
            }
        }
    }

    fun dismissVoiceCapture() {
        voiceCaptureRequestSeq++
        stopTranscriptPolling()
        _memory.update { it.copy(voiceCapture = VoiceCaptureSheetState()) }
    }

    fun dismissVoiceCaptureError() {
        _memory.update { prev ->
            prev.copy(voiceCapture = prev.voiceCapture.copy(error = null))
        }
    }

    @Synchronized
    fun setTranscriptPollingPaused(paused: Boolean) {
        if (transcriptPollingPaused == paused) return
        transcriptPollingPaused = paused
        if (paused) {
            stopTranscriptPolling()
        } else {
            startTranscriptPolling(voiceCaptureRequestSeq, immediate = true)
        }
    }

    @Synchronized
    private fun startTranscriptPolling(reqSeq: Long, immediate: Boolean = false) {
        val sheet = _memory.value.voiceCapture
        val capture = sheet.capture ?: return
        val sessionId = capture.voiceSessionId
        if (reqSeq != voiceCaptureRequestSeq || transcriptPollingPaused || !sheet.open || sheet.loading ||
            sessionId.isBlank() || !isNativeCoreActive() || (!capture.isActive && !sheet.hasMoreTranscripts)
        ) return

        transcriptPollJob?.cancel()
        _memory.update { it.copy(voiceCapture = it.voiceCapture.copy(polling = true)) }
        transcriptPollJob = scope.launch(ioDispatcher, start = CoroutineStart.LAZY) {
            var readNow = immediate || sheet.hasMoreTranscripts
            while (isActive && reqSeq == voiceCaptureRequestSeq) {
                if (!readNow) delay(pollIntervalMs)
                val current = _memory.value.voiceCapture
                if (!current.open || current.capture?.voiceSessionId != sessionId ||
                    (!current.capture.isActive && !current.hasMoreTranscripts)
                ) break
                readNow = pollTranscriptPage(current, sessionId, reqSeq)
                if (!readNow && !_memory.value.voiceCapture.polling) break
            }
            _memory.update { prev ->
                if (!isActive || reqSeq != voiceCaptureRequestSeq) prev
                else prev.copy(voiceCapture = prev.voiceCapture.copy(polling = false))
            }
        }
        transcriptPollJob?.start()
    }

    @Synchronized
    private fun stopTranscriptPolling() {
        transcriptPollJob?.cancel()
        transcriptPollJob = null
        _memory.update { it.copy(voiceCapture = it.voiceCapture.copy(polling = false)) }
    }

    /** Refresh immediately, using the same reader as periodic polls. */
    fun pollTranscriptOnce() {
        startTranscriptPolling(voiceCaptureRequestSeq, immediate = true)
    }

    private fun CoroutineScope.pollTranscriptPage(
        sheet: VoiceCaptureSheetState,
        sessionId: String,
        reqSeq: Long,
    ): Boolean {
        val tail = sheet.transcriptTail
        val payload = buildJsonObject {
            put("voice_session_id", sessionId)
            put("capture_id", sheet.captureId)
            if (tail != null && tail.id.isNotBlank() && tail.updatedAt.isNotBlank()) {
                put("after_updated_at", tail.updatedAt)
                put("after_id", tail.id)
            }
            // Keep older bridges and captures without timestamps incremental.
            tail?.let { put("after_event_id", it.eventId.ifBlank { it.id }) }
        }
        val resp = dispatch("memory.capture.transcript", payload)
        if (!isActive || reqSeq != voiceCaptureRequestSeq || !resp.ok || resp.data == null) return false

        val decoded = runCatching {
            CoreBridgeJson.decodeFromJsonElement<VoiceCaptureTranscriptPollDto>(resp.data)
        }.getOrNull() ?: return false
        if (decoded.voiceSessionId.isNotBlank() && decoded.voiceSessionId != sessionId) return false
        if (decoded.capture != null && decoded.capture.voiceSessionId != sessionId) return false

        // An edit may replace an earlier row in place. Advance from the raw page, not the rendered list.
        val last = decoded.items.lastOrNull()
        val advanced = last != null && last.advances(tail)
        val more = decoded.items.size == TRANSCRIPT_PAGE_SIZE && advanced
        val nextTail = when {
            decoded.reset -> last
            advanced || tail?.updatedAt.isNullOrBlank() -> last ?: tail
            else -> tail
        }
        _memory.update { prev ->
            if (!isActive || reqSeq != voiceCaptureRequestSeq || prev.voiceCapture.captureId != sheet.captureId) return@update prev
            val updatedCapture = decoded.capture ?: prev.voiceCapture.capture ?: return@update prev
            val merged = MemoryHelpers.mergeTranscriptEvents(
                existing = prev.voiceCapture.transcripts,
                incoming = decoded.items,
                reset = decoded.reset,
            )
            prev.copy(
                activeCapture = if (prev.activeCapture?.id == updatedCapture.id) updatedCapture else prev.activeCapture,
                voiceCapture = prev.voiceCapture.copy(
                    capture = updatedCapture,
                    transcripts = merged,
                    transcriptTail = nextTail,
                    hasMoreTranscripts = more,
                    partialTranscript = decoded.partialTranscript,
                    polling = updatedCapture.isActive || more,
                ),
            )
        }
        return more
    }

    private fun VoiceTranscriptEventDto.advances(previous: VoiceTranscriptEventDto?): Boolean {
        if (id.isBlank() || updatedAt.isBlank()) return false
        if (previous == null || previous.updatedAt.isBlank()) return true
        val order = runCatching { Instant.parse(updatedAt).compareTo(Instant.parse(previous.updatedAt)) }
            .getOrNull() ?: return false
        return order > 0 || (order == 0 && id > previous.id)
    }

    fun stopVoiceCapture(captureId: String) {
        val cleanId = captureId.trim()
        if (cleanId.isEmpty() || _memory.value.voiceCapture.busy || !isNativeCoreActive()) return

        _memory.update { prev ->
            prev.copy(voiceCapture = prev.voiceCapture.copy(busy = true, error = null))
        }
        scope.launch(ioDispatcher) {
            val resp = dispatch("memory.capture.stop", buildJsonObject { put("capture_id", cleanId) })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<VoiceCaptureMutationDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    stopTranscriptPolling()
                    _memory.update { prev ->
                        val nextActive = if (prev.activeCapture?.id == cleanId) {
                            decoded.capture
                        } else {
                            prev.activeCapture
                        }
                        prev.copy(
                            activeCapture = nextActive,
                            voiceCapture = prev.voiceCapture.copy(
                                busy = false,
                                polling = false,
                                partialTranscript = "",
                                capture = decoded.capture,
                            ),
                        )
                    }
                    val toast = strings(R.string.memory_toast_capture_stopped)
                    if (toast.isNotBlank()) showToast(toast, false)
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() }
                ?: strings(R.string.memory_error_capture).ifBlank { "Unable to stop Voice Capture" }
            _memory.update { prev ->
                prev.copy(voiceCapture = prev.voiceCapture.copy(busy = false, error = errMsg))
            }
        }
    }

    fun retryVoiceCaptureTranscript(captureId: String) {
        val cleanId = captureId.trim()
        if (cleanId.isEmpty() || _memory.value.voiceCapture.busy || !isNativeCoreActive()) return

        _memory.update { prev ->
            prev.copy(voiceCapture = prev.voiceCapture.copy(busy = true, error = null))
        }
        scope.launch(ioDispatcher) {
            val resp = dispatch("memory.capture.retry", buildJsonObject { put("capture_id", cleanId) })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<VoiceCaptureMutationDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _memory.update { prev ->
                        prev.copy(
                            voiceCapture = prev.voiceCapture.copy(
                                busy = false,
                                capture = decoded.capture,
                            ),
                        )
                    }
                    val toast = strings(R.string.memory_toast_recovery_queued)
                    if (toast.isNotBlank()) showToast(toast, false)
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() }
                ?: strings(R.string.memory_error_capture).ifBlank { "Unable to retry transcript recovery" }
            _memory.update { prev ->
                prev.copy(voiceCapture = prev.voiceCapture.copy(busy = false, error = errMsg))
            }
        }
    }

    fun askVoiceCaptureQuestion(
        captureId: String,
        question: String,
        onResult: (Boolean) -> Unit = {},
    ) {
        val cleanId = captureId.trim()
        val cleanQ = question.trim()
        if (cleanId.isEmpty() || cleanQ.isEmpty() || _memory.value.voiceCapture.busy || !isNativeCoreActive()) {
            onResult(false)
            return
        }

        _memory.update { prev ->
            prev.copy(voiceCapture = prev.voiceCapture.copy(busy = true, error = null))
        }
        scope.launch(ioDispatcher) {
            val resp = dispatch(
                "memory.capture.ask",
                buildJsonObject {
                    put("capture_id", cleanId)
                    put("question", cleanQ)
                },
            )
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<VoiceCaptureQuestionResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _memory.update { prev ->
                        val updated = listOf(decoded.question) +
                            prev.voiceCapture.questions.filterNot { it.id == decoded.question.id }
                        prev.copy(
                            voiceCapture = prev.voiceCapture.copy(
                                busy = false,
                                questions = updated,
                            ),
                        )
                    }
                    onResult(true)
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() }
                ?: strings(R.string.memory_error_capture).ifBlank { "Unable to ask meeting question" }
            _memory.update { prev ->
                prev.copy(voiceCapture = prev.voiceCapture.copy(busy = false, error = errMsg))
            }
            onResult(false)
        }
    }

    fun sendVoiceCaptureQuestionTask(captureId: String, questionId: String) {
        val cleanCap = captureId.trim()
        val cleanQ = questionId.trim()
        if (cleanCap.isEmpty() || cleanQ.isEmpty() || !isNativeCoreActive()) return
        if (_memory.value.voiceCapture.sendingQuestionIds.contains(cleanQ)) return

        _memory.update { prev ->
            prev.copy(
                voiceCapture = prev.voiceCapture.copy(
                    sendingQuestionIds = prev.voiceCapture.sendingQuestionIds + cleanQ,
                    error = null,
                ),
            )
        }
        scope.launch(ioDispatcher) {
            val resp = dispatch(
                "memory.capture.sendQuestionTask",
                buildJsonObject {
                    put("capture_id", cleanCap)
                    put("question_id", cleanQ)
                },
            )
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<VoiceCaptureQuestionResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _memory.update { prev ->
                        val updated = prev.voiceCapture.questions.map { q ->
                            if (q.id == decoded.question.id) decoded.question else q
                        }
                        prev.copy(
                            voiceCapture = prev.voiceCapture.copy(
                                sendingQuestionIds = prev.voiceCapture.sendingQuestionIds - cleanQ,
                                questions = updated,
                            ),
                        )
                    }
                    val toast = strings(R.string.memory_toast_sent_task)
                    if (toast.isNotBlank()) showToast(toast, false)
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() }
                ?: strings(R.string.memory_error_capture).ifBlank { "Unable to send question to task" }
            _memory.update { prev ->
                prev.copy(
                    voiceCapture = prev.voiceCapture.copy(
                        sendingQuestionIds = prev.voiceCapture.sendingQuestionIds - cleanQ,
                        error = errMsg,
                    ),
                )
            }
        }
    }

    fun loadCaptureAudio(versionId: String, forceRefresh: Boolean = false) {
        val cleanVer = versionId.trim()
        if (cleanVer.isEmpty() || _memory.value.voiceCapture.audioLoading || !isNativeCoreActive()) return

        val captureId = _memory.value.voiceCapture.captureId
        val reqSeq = voiceCaptureRequestSeq
        _memory.update { prev ->
            prev.copy(
                voiceCapture = prev.voiceCapture.copy(
                    audioLoading = true,
                    audioError = null,
                ),
            )
        }
        scope.launch(ioDispatcher) {
            val resp = dispatch(
                "memory.capture.audio",
                buildJsonObject {
                    put("version_id", cleanVer)
                    if (forceRefresh) put("force_refresh", true)
                },
            )
            if (reqSeq != voiceCaptureRequestSeq) return@launch
            if (resp.ok && resp.data != null) {
                val fetched = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<MediaFetchResultDto>(resp.data)
                }.getOrNull()
                if (fetched != null && fetched.path.isNotBlank()) {
                    _memory.update { prev ->
                        if (!prev.voiceCapture.open || prev.voiceCapture.captureId != captureId) prev
                        else prev.copy(
                            voiceCapture = prev.voiceCapture.copy(
                                audioLoading = false,
                                audioPath = fetched.path,
                                audioMime = fetched.mime,
                                audioBytes = fetched.bytes,
                                audioError = null,
                            ),
                        )
                    }
                    return@launch
                }
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() }
                ?: strings(R.string.memory_error_load_audio).ifBlank { "Unable to load audio recording" }
            _memory.update { prev ->
                if (!prev.voiceCapture.open || prev.voiceCapture.captureId != captureId) prev
                else prev.copy(
                    voiceCapture = prev.voiceCapture.copy(
                        audioLoading = false,
                        audioError = errMsg,
                    ),
                )
            }
        }
    }
}
