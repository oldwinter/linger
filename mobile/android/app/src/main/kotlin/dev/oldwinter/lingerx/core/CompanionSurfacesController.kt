package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicLong

/** Seam over CoreBridge so CompanionSurfacesController stays JVM unit-testable and preview-safe. */
interface CompanionSurfacesGateway {
    fun dispatch(type: String, payload: JsonElement? = null): ActionResponseDto
}

object NativeCompanionSurfacesGateway : CompanionSurfacesGateway {
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

data class BriefingUiState(
    val loading: Boolean = false,
    val generating: Boolean = false,
    val loaded: Boolean = false,
    val demo: Boolean = false,
    val hostOffline: Boolean = false,
    val error: String? = null,
    val context: BriefingContextDto? = null,
    val session: BriefingSessionDto? = null,
    val chapterIndex: Int = 0,
    val playbackRate: Float = 1.0f,
    val isPlaying: Boolean = false,
    val autoPlayRequested: Boolean = false,
    val audioLoading: Boolean = false,
    val audioPath: String? = null,
    val audioMime: String = "audio/wav",
    val audioError: String? = null,
    val audioReloadToken: Long = 0L,
    val controllerEpoch: Long = 0L,
    val bargeInSubmitting: Boolean = false,
    val bargeInReceipt: BriefingBargeInResponseDto? = null,
    val bargeInError: String? = null,
) {
    val manifest: BriefingManifestDto?
        get() = session?.manifest

    val chapters: List<BriefingChapterDto>
        get() = manifest?.chapters.orEmpty()

    val currentChapter: BriefingChapterDto?
        get() = chapters.getOrNull(chapterIndex) ?: chapters.firstOrNull()
}

enum class QuickTalkBeat {
    LISTENING,
    TRANSCRIBING,
    SUBMITTING,
    ANSWERED,
    QUEUED,
}

data class QuickTalkUiState(
    val open: Boolean = false,
    val beat: QuickTalkBeat = QuickTalkBeat.LISTENING,
    val demo: Boolean = false,
    val recording: Boolean = false,
    val recordingElapsedMs: Long = 0L,
    val recordingLevel: Float = 0f,
    val draftText: String = "",
    val lastUtterance: String = "",
    val result: QuickTalkSubmitResponseDto? = null,
    val pendingItems: List<QuickTalkPendingItemDto> = emptyList(),
    val pendingCount: Int = 0,
    val canFlushPending: Boolean = false,
    val flushingPending: Boolean = false,
    val error: String? = null,
    val micPermissionDenied: Boolean = false,
)

data class PinnedCardsUiState(
    val loading: Boolean = false,
    val mutating: Boolean = false,
    val loaded: Boolean = false,
    val demo: Boolean = false,
    val error: String? = null,
    val items: List<PinnedWidgetDto> = emptyList(),
    val maxWidgets: Int = 20,
    val maxDesktopPinned: Int = 3,
    val desktopPinnedCount: Int = 0,
    val filter: PinnedCardsFilter = PinnedCardsFilter.ALL,
    val searchQuery: String = "",
) {
    val visibleItems: List<PinnedWidgetDto>
        get() = PinnedCardsHelpers.filterWidgets(items, filter, searchQuery)
}

/**
 * Cohesive controller for Wave 5 Companion Surfaces:
 *   1. Commute Briefing player + chapter audio cache + barge-in handoff
 *   2. QuickTalk voice/text intercom + offline queue fallback
 *   3. Pinned live widget cards wall + CRUD
 */
class CompanionSurfacesController(
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val showToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    private val strings: (Int) -> String = { "" },
    private val gateway: CompanionSurfacesGateway = NativeCompanionSurfacesGateway,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val _briefing = MutableStateFlow(BriefingUiState())
    val briefing: StateFlow<BriefingUiState> = _briefing.asStateFlow()

    private val _quickTalk = MutableStateFlow(QuickTalkUiState())
    val quickTalk: StateFlow<QuickTalkUiState> = _quickTalk.asStateFlow()

    private val _pinnedCards = MutableStateFlow(PinnedCardsUiState())
    val pinnedCards: StateFlow<PinnedCardsUiState> = _pinnedCards.asStateFlow()

    private val hostEpoch = AtomicLong(0L)
    private val briefingGen = AtomicLong(0L)
    private val audioGen = AtomicLong(0L)
    private val quickTalkGen = AtomicLong(0L)
    private val pinnedGen = AtomicLong(0L)
    private var pinnedLoad: Job? = null
    private val localPreviewSeq = AtomicLong(10L)

    // D3 + D: Manifest-generation-fenced next-chapter audio prefetch cache, wiped atomically on reset/manifest change.
    private data class PrefetchedChapterAudio(
        val hostEpoch: Long,
        val manifestCacheGen: Long,
        val path: String,
        val mime: String,
    )
    private val prefetchLock = Any()
    private var manifestCacheGen: Long = 0L
    private val prefetchedChapterAudio = HashMap<Pair<String, Int>, PrefetchedChapterAudio>()
    private val prefetchInFlight = HashSet<Pair<String, Int>>()
    private val prefetchJobs = HashMap<Pair<String, Int>, Job>()
    // G: Monotonic generation fencing explicit user Play requests against subsequent Pause/Stop/FocusLoss.
    private val playRequestGen = AtomicLong(0L)

    fun currentPlayRequestGen(): Long = playRequestGen.get()

    /**
     * Explicitly arms `autoPlayRequested = true` and advances [playRequestGen] SYNCHRONOUSLY
     * BEFORE dispatching `ACTION_PLAY` or starting `BriefingPlaybackService` from Screen Play or
     * Notification Play (G). Any later Pause/Stop/Reset clears `autoPlayRequested = false` and
     * bumps [playRequestGen] so stale `onPrepared` callbacks never auto-start.
     */
    fun requestExplicitPlay(): Long {
        val nextGen = playRequestGen.incrementAndGet()
        _briefing.update { cur ->
            cur.copy(autoPlayRequested = true, audioError = null)
        }
        return nextGen
    }

    private fun currentManifestCacheGen(): Long = synchronized(prefetchLock) { manifestCacheGen }

    private fun clearPrefetchedAudioCache() {
        val jobsToCancel: List<Job>
        synchronized(prefetchLock) {
            manifestCacheGen += 1L
            prefetchedChapterAudio.clear()
            prefetchInFlight.clear()
            jobsToCancel = prefetchJobs.values.toList()
            prefetchJobs.clear()
        }
        jobsToCancel.forEach { it.cancel() }
    }

    private fun getPrefetchedAudio(manifestId: String, chapterIndex: Int, epoch: Long): PrefetchedChapterAudio? =
        synchronized(prefetchLock) {
            prefetchedChapterAudio[manifestId to chapterIndex]?.takeIf {
                it.hostEpoch == epoch &&
                    it.manifestCacheGen == manifestCacheGen &&
                    it.path.isNotBlank()
            }
        }

    private fun cachePrefetchedAudio(
        manifestId: String,
        chapterIndex: Int,
        epoch: Long,
        capturedManifestGen: Long,
        path: String,
        mime: String,
    ) {
        if (manifestId.isBlank() || path.isBlank()) return
        synchronized(prefetchLock) {
            if (hostEpoch.get() != epoch || manifestCacheGen != capturedManifestGen) return
            prefetchedChapterAudio[manifestId to chapterIndex] = PrefetchedChapterAudio(
                hostEpoch = epoch,
                manifestCacheGen = capturedManifestGen,
                path = path,
                mime = mime.ifBlank { "audio/wav" },
            )
        }
    }

    private fun prefetchNextBriefingChapter(manifest: BriefingManifestDto, currentIndex: Int, epoch: Long) {
        if (!manifest.hasSynthesizedAudio || !isNativeCoreActive()) return
        val nextIdx = BriefingPlaybackHelpers.resolveNextChapterIndex(currentIndex, manifest.chapters.size) ?: return
        val cacheKey = manifest.id to nextIdx
        var capturedGen = 0L
        val shouldFetch = synchronized(prefetchLock) {
            capturedGen = manifestCacheGen
            val existing = prefetchedChapterAudio[cacheKey]
            if (existing != null && existing.hostEpoch == epoch && existing.manifestCacheGen == capturedGen) {
                false
            } else {
                prefetchInFlight.add(cacheKey)
            }
        }
        if (!shouldFetch) return
        val payload = buildJsonObject {
            put("briefing_id", manifest.id)
            put("chapter_index", nextIdx)
            put("force_refresh", false)
        }
        val job = scope.launch(ioDispatcher) {
            try {
                val resp = gateway.dispatch("briefing.chapterAudio", payload)
                if (hostEpoch.get() != epoch || !resp.ok) return@launch
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<BriefingChapterAudioDto>(it) }.getOrNull()
                }
                if (parsed != null && parsed.path.isNotBlank()) {
                    cachePrefetchedAudio(manifest.id, nextIdx, epoch, capturedGen, parsed.path, parsed.mime)
                }
            } finally {
                synchronized(prefetchLock) {
                    if (manifestCacheGen == capturedGen) {
                        prefetchInFlight.remove(cacheKey)
                        prefetchJobs.remove(cacheKey)
                    }
                }
            }
        }
        synchronized(prefetchLock) {
            if (manifestCacheGen == capturedGen && cacheKey in prefetchInFlight) {
                prefetchJobs[cacheKey] = job
            } else {
                job.cancel()
            }
        }
    }

    fun reset() {
        val nextEpoch = hostEpoch.incrementAndGet()
        clearPrefetchedAudioCache()
        playRequestGen.incrementAndGet()
        BriefingPlaybackBridge.advanceTrackRequestGen()
        pinnedLoad?.cancel()
        pinnedLoad = null
        briefingGen.incrementAndGet()
        audioGen.incrementAndGet()
        quickTalkGen.incrementAndGet()
        pinnedGen.incrementAndGet()
        _briefing.value = BriefingUiState(controllerEpoch = nextEpoch)
        _quickTalk.value = QuickTalkUiState()
        _pinnedCards.value = PinnedCardsUiState()
    }

    // ==================== BRIEFING ====================

    fun loadBriefingLatest() {
        val epoch = hostEpoch.get()
        val gen = briefingGen.incrementAndGet()
        if (!isNativeCoreActive()) {
            _briefing.update { cur ->
                val preview = cur.session ?: previewBriefingSession()
                cur.copy(
                    loading = false,
                    loaded = true,
                    demo = true,
                    hostOffline = false,
                    error = null,
                    context = cur.context ?: previewBriefingContext(),
                    session = preview,
                    chapterIndex = cur.chapterIndex.coerceIn(0, (preview.manifest.chapters.size - 1).coerceAtLeast(0)),
                )
            }
            return
        }

        _briefing.update { it.copy(loading = true, error = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("briefing.latest", null)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || briefingGen.get() != gen) return@withContext
                if (!resp.ok) {
                    val offline = resp.code.equals("HOST_OFFLINE", ignoreCase = true) ||
                        resp.code.equals("NOT_CONNECTED", ignoreCase = true)
                    _briefing.update {
                        it.copy(
                            loading = false,
                            loaded = true,
                            hostOffline = offline,
                            error = resp.message ?: strings(R.string.companion_err_load_failed),
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<BriefingLatestResponseDto>(it) }.getOrNull()
                } ?: BriefingLatestResponseDto()
                val session = parsed.session
                val chapterCount = session?.manifest?.chapters?.size ?: 0
                val prevManifest = _briefing.value.manifest
                val nextManifest = session?.manifest
                val sameManifest = isSameBriefingManifest(prevManifest, nextManifest)
                val nextChapterIdx = when {
                    chapterCount == 0 -> 0
                    sameManifest -> _briefing.value.chapterIndex.coerceIn(0, chapterCount - 1)
                    else -> (session?.playback?.chapterIndex ?: 0).coerceIn(0, chapterCount - 1)
                }
                val rate = BriefingPlaybackHelpers.clampPlaybackRate(
                    (session?.playback?.playbackRate ?: _briefing.value.playbackRate.toDouble()).toFloat(),
                )
                if (!sameManifest) {
                    // P1-2 + P2-4: Different manifest invalidates any in-flight old-manifest chapter audio
                    // request and any queued start Intent from the previous manifest!
                    audioGen.incrementAndGet()
                    clearPrefetchedAudioCache()
                    BriefingPlaybackBridge.advanceTrackRequestGen()
                }
                _briefing.update { cur ->
                    if (sameManifest) {
                        // P1-2: Same-manifest refresh is metadata-only — preserve active chapter,
                        // audioLoading, autoPlayRequested, audioPath, and isPlaying!
                        cur.copy(
                            loading = false,
                            loaded = true,
                            demo = parsed.demo,
                            hostOffline = parsed.hostOffline,
                            error = null,
                            context = parsed.context ?: cur.context,
                            session = session,
                            chapterIndex = nextChapterIdx,
                            controllerEpoch = epoch,
                        )
                    } else {
                        cur.copy(
                            loading = false,
                            loaded = true,
                            demo = parsed.demo,
                            hostOffline = parsed.hostOffline,
                            error = null,
                            context = parsed.context ?: cur.context,
                            session = session,
                            chapterIndex = nextChapterIdx,
                            playbackRate = rate,
                            audioLoading = false,
                            audioPath = null,
                            audioError = null,
                            isPlaying = false,
                            autoPlayRequested = false,
                            controllerEpoch = epoch,
                        )
                    }
                }
            }
        }
    }

    fun generateBriefing(style: String = "duo") {
        val normStyle = if (style.equals("solo", ignoreCase = true)) "solo" else "duo"
        val epoch = hostEpoch.get()
        val gen = briefingGen.incrementAndGet()
        audioGen.incrementAndGet()
        BriefingPlaybackBridge.advanceTrackRequestGen()

        if (!isNativeCoreActive()) {
            val session = previewBriefingSession(style = normStyle, idSuffix = localPreviewSeq.incrementAndGet())
            _briefing.update {
                it.copy(
                    generating = false,
                    loaded = true,
                    demo = true,
                    error = null,
                    context = it.context ?: previewBriefingContext(),
                    session = session,
                    chapterIndex = 0,
                    audioPath = null,
                    audioError = null,
                    isPlaying = false,
                    autoPlayRequested = false,
                    bargeInReceipt = null,
                )
            }
            return
        }

        _briefing.update { it.copy(generating = true, error = null, audioError = null) }
        val payload = buildJsonObject {
            put("style", normStyle)
            put("target_duration_sec", 240)
            put("synthesize_audio", true)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("briefing.generate", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || briefingGen.get() != gen) return@withContext
                if (!resp.ok) {
                    val msg = resp.message ?: strings(R.string.companion_err_generate_failed)
                    _briefing.update {
                        it.copy(
                            generating = false,
                            hostOffline = resp.code.equals("HOST_OFFLINE", ignoreCase = true),
                            error = msg,
                        )
                    }
                    showToast(msg, true)
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<BriefingGenerateResponseDto>(it) }.getOrNull()
                } ?: BriefingGenerateResponseDto()
                clearPrefetchedAudioCache()
                _briefing.update { cur ->
                    cur.copy(
                        generating = false,
                        loaded = true,
                        demo = parsed.demo,
                        hostOffline = false,
                        error = null,
                        context = parsed.context ?: cur.context,
                        session = parsed.session,
                        chapterIndex = 0,
                        playbackRate = BriefingPlaybackHelpers.clampPlaybackRate(
                            parsed.session.playback.playbackRate.toFloat(),
                        ),
                        audioPath = null,
                        audioError = null,
                        isPlaying = false,
                        autoPlayRequested = false,
                        bargeInReceipt = null,
                        controllerEpoch = epoch,
                    )
                }
                val okMsg = strings(R.string.companion_briefing_generated_toast)
                if (okMsg.isNotBlank()) showToast(okMsg, false)
            }
        }
    }

    fun selectBriefingChapter(index: Int, autoPlay: Boolean = true) {
        val state = _briefing.value
        val manifest = state.manifest ?: return
        if (manifest.chapters.isEmpty()) return
        val clamped = index.coerceIn(0, manifest.chapters.lastIndex)
        val sameChapter = clamped == state.chapterIndex
        // P2-4: Synchronously advance trackRequestGen on EVERY chapter selection/rewind so any
        // previously queued start Intent from an older chapter/request is rejected fail-closed!
        BriefingPlaybackBridge.advanceTrackRequestGen()

        if (sameChapter && !state.audioPath.isNullOrBlank()) {
            _briefing.update {
                it.copy(
                    chapterIndex = clamped,
                    audioError = null,
                    autoPlayRequested = autoPlay,
                    audioReloadToken = it.audioReloadToken + 1L,
                )
            }
            syncBriefingControl(action = "chapter", chapterIndex = clamped)
            prefetchNextBriefingChapter(manifest, clamped, hostEpoch.get())
            return
        }

        if (!manifest.hasSynthesizedAudio) {
            _briefing.update {
                it.copy(
                    chapterIndex = clamped,
                    audioLoading = false,
                    audioPath = null,
                    isPlaying = false,
                    audioError = strings(R.string.companion_briefing_script_only_notice),
                    autoPlayRequested = false,
                )
            }
            syncBriefingControl(action = "chapter", chapterIndex = clamped)
            return
        }

        // D3: Perform chapter switch + audioLoading=true (or prefetched audio hit) in ONE atomic
        // StateFlow update so collectors NEVER observe an intermediate (audioPath=null, audioLoading=false).
        syncBriefingControl(action = "chapter", chapterIndex = clamped)
        loadBriefingChapterAudio(chapterIndex = clamped, autoPlay = autoPlay, forceRefresh = false)
    }

    fun loadBriefingChapterAudio(chapterIndex: Int? = null, autoPlay: Boolean = true, forceRefresh: Boolean = false) {
        val cur = _briefing.value
        val manifest = cur.manifest ?: return
        if (manifest.chapters.isEmpty()) return
        val targetIdx = (chapterIndex ?: cur.chapterIndex).coerceIn(0, manifest.chapters.lastIndex)

        if (!manifest.hasSynthesizedAudio) {
            _briefing.update {
                it.copy(
                    chapterIndex = targetIdx,
                    audioLoading = false,
                    audioPath = null,
                    isPlaying = false,
                    audioError = strings(R.string.companion_briefing_script_only_notice),
                    autoPlayRequested = false,
                )
            }
            return
        }

        if (!isNativeCoreActive()) {
            _briefing.update {
                it.copy(
                    chapterIndex = targetIdx,
                    audioLoading = false,
                    audioPath = null,
                    isPlaying = false,
                    audioError = strings(R.string.companion_briefing_preview_audio_unavailable),
                    autoPlayRequested = false,
                )
            }
            return
        }

        val epoch = hostEpoch.get()
        if (!forceRefresh) {
            val cached = getPrefetchedAudio(manifest.id, targetIdx, epoch)
            if (cached != null) {
                audioGen.incrementAndGet()
                _briefing.update {
                    it.copy(
                        chapterIndex = targetIdx,
                        audioLoading = false,
                        audioPath = cached.path,
                        audioMime = cached.mime,
                        audioError = null,
                        autoPlayRequested = autoPlay,
                        audioReloadToken = it.audioReloadToken + 1L,
                        controllerEpoch = epoch,
                    )
                }
                prefetchNextBriefingChapter(manifest, targetIdx, epoch)
                return
            }
        }

        val gen = audioGen.incrementAndGet()
        val capturedManifestGen = currentManifestCacheGen()
        // D3: Atomically clear stale audioPath AND set audioLoading=true in the SAME StateFlow update!
        _briefing.update {
            it.copy(
                chapterIndex = targetIdx,
                audioPath = if (it.chapterIndex == targetIdx && !forceRefresh) it.audioPath else null,
                audioLoading = true,
                audioError = null,
                autoPlayRequested = autoPlay,
                controllerEpoch = epoch,
            )
        }
        val payload = buildJsonObject {
            put("briefing_id", manifest.id)
            put("chapter_index", targetIdx)
            put("force_refresh", forceRefresh)
        }
        scope.launch(ioDispatcher) {
            var settled = false
            try {
                val resp = gateway.dispatch("briefing.chapterAudio", payload)
                withContext(mainDispatcher) {
                    if (hostEpoch.get() != epoch || audioGen.get() != gen) {
                        settled = true
                        return@withContext
                    }
                    if (!resp.ok) {
                        _briefing.update {
                            it.copy(
                                audioLoading = false,
                                audioPath = null,
                                isPlaying = false,
                                autoPlayRequested = false,
                                audioError = resp.message ?: strings(R.string.companion_briefing_err_audio),
                            )
                        }
                        settled = true
                        return@withContext
                    }
                    val parsed = resp.data?.let {
                        runCatching { CoreBridgeJson.decodeFromJsonElement<BriefingChapterAudioDto>(it) }.getOrNull()
                    }
                    if (parsed == null || parsed.path.isBlank()) {
                        _briefing.update {
                            it.copy(
                                audioLoading = false,
                                audioPath = null,
                                isPlaying = false,
                                autoPlayRequested = false,
                                audioError = strings(R.string.companion_briefing_err_audio),
                            )
                        }
                        settled = true
                        return@withContext
                    }
                    val mime = parsed.mime.ifBlank { "audio/wav" }
                    cachePrefetchedAudio(manifest.id, targetIdx, epoch, capturedManifestGen, parsed.path, mime)
                    _briefing.update {
                        it.copy(
                            audioLoading = false,
                            audioPath = parsed.path,
                            audioMime = mime,
                            audioError = null,
                            audioReloadToken = it.audioReloadToken + 1L,
                            controllerEpoch = epoch,
                        )
                    }
                    settled = true
                    prefetchNextBriefingChapter(manifest, targetIdx, epoch)
                }
            } finally {
                if (!settled && hostEpoch.get() == epoch && audioGen.get() == gen) {
                    _briefing.update { cur ->
                        if (cur.audioLoading) cur.copy(audioLoading = false, autoPlayRequested = false) else cur
                    }
                }
            }
        }
    }

    fun previousBriefingChapter(currentChapterPosMs: Long, autoPlay: Boolean = true) {
        val state = _briefing.value
        val total = state.chapters.size
        if (total == 0) return
        val target = BriefingPlaybackHelpers.resolvePreviousChapterIndex(
            currentIndex = state.chapterIndex,
            chapterPositionMs = currentChapterPosMs,
            totalChapters = total,
        )
        selectBriefingChapter(target, autoPlay = autoPlay)
    }

    fun nextBriefingChapter(autoPlay: Boolean = true): Boolean {
        val state = _briefing.value
        val next = BriefingPlaybackHelpers.resolveNextChapterIndex(
            currentIndex = state.chapterIndex,
            totalChapters = state.chapters.size,
        ) ?: return false
        selectBriefingChapter(next, autoPlay = autoPlay)
        return true
    }

    fun cycleBriefingPlaybackRate() {
        val nextRate = BriefingPlaybackHelpers.nextPlaybackRate(_briefing.value.playbackRate)
        _briefing.update { it.copy(playbackRate = nextRate) }
        syncBriefingControl(action = "rate", playbackRate = nextRate)
    }

    fun setBriefingPlaying(playing: Boolean) {
        val prev = _briefing.value.isPlaying
        if (!playing) {
            playRequestGen.incrementAndGet()
        }
        _briefing.update { cur ->
            cur.copy(
                isPlaying = playing,
                // P1-6 + G: Clear autoPlayRequested on pause/stop so re-entering BriefingScreen never restarts
                // and late onPrepared callbacks from an earlier play request are cancelled.
                autoPlayRequested = if (!playing) false else cur.autoPlayRequested,
            )
        }
        if (playing) {
            val cur = _briefing.value
            cur.manifest?.let { manifest ->
                prefetchNextBriefingChapter(manifest, cur.chapterIndex, hostEpoch.get())
            }
        }
        if (prev != playing) {
            syncBriefingControl(action = if (playing) "play" else "pause")
        }
    }

    fun stopBriefingPlayback() {
        val prev = _briefing.value.isPlaying
        playRequestGen.incrementAndGet()
        _briefing.update {
            it.copy(
                isPlaying = false,
                autoPlayRequested = false,
            )
        }
        if (prev) {
            syncBriefingControl(action = "pause")
        }
    }

    fun syncBriefingControl(
        action: String,
        positionMs: Long? = null,
        chapterIndex: Int? = null,
        playbackRate: Float? = null,
    ) {
        val briefingId = _briefing.value.manifest?.id?.trim().orEmpty()
        if (briefingId.isEmpty() || !isNativeCoreActive()) return
        val epoch = hostEpoch.get()
        val payload = buildJsonObject {
            put("briefing_id", briefingId)
            put("action", action)
            if (positionMs != null) put("position_ms", positionMs)
            if (chapterIndex != null) put("chapter_index", chapterIndex)
            if (playbackRate != null) put("playback_rate", playbackRate.toDouble())
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("briefing.control", payload)
            if (!resp.ok || resp.data == null) return@launch
            val parsed = runCatching {
                CoreBridgeJson.decodeFromJsonElement<BriefingControlResponseDto>(resp.data)
            }.getOrNull() ?: return@launch
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                _briefing.update { cur ->
                    val sess = cur.session ?: return@update cur
                    cur.copy(session = sess.copy(playback = parsed.playback))
                }
            }
        }
    }

    fun submitBriefingBargeIn(utterance: String, includeAudio: Boolean = false) {
        val clean = utterance.trim()
        if (clean.isEmpty()) return
        val cur = _briefing.value
        val briefingId = cur.manifest?.id.orEmpty()
        val chapterTitle = cur.currentChapter?.title.orEmpty()

        if (!isNativeCoreActive()) {
            _briefing.update {
                it.copy(
                    isPlaying = false,
                    bargeInSubmitting = false,
                    bargeInError = null,
                    bargeInReceipt = BriefingBargeInResponseDto(
                        roomId = "room_scout",
                        messageId = "msg_preview_barge_${localPreviewSeq.incrementAndGet()}",
                        acknowledgementText = "Noted during **$chapterTitle**: \"$clean\" has been sent to **Scout**.",
                        utterance = clean,
                        chapterTitle = chapterTitle,
                        demo = true,
                    ),
                )
            }
            return
        }

        val epoch = hostEpoch.get()
        _briefing.update { it.copy(bargeInSubmitting = true, bargeInError = null, isPlaying = false) }
        val payload = buildJsonObject {
            put("briefing_id", briefingId)
            if (chapterTitle.isNotEmpty()) put("chapter_title", chapterTitle)
            put("utterance", clean)
            put("include_audio", includeAudio)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("briefing.bargeIn", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                if (!resp.ok) {
                    val msg = resp.message ?: strings(R.string.companion_briefing_err_barge_in)
                    _briefing.update { it.copy(bargeInSubmitting = false, bargeInError = msg) }
                    showToast(msg, true)
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<BriefingBargeInResponseDto>(it) }.getOrNull()
                }
                _briefing.update {
                    it.copy(
                        bargeInSubmitting = false,
                        bargeInError = null,
                        bargeInReceipt = parsed,
                    )
                }
            }
        }
    }

    fun dismissBriefingReceipt() {
        _briefing.update { it.copy(bargeInReceipt = null, bargeInError = null) }
    }

    // ==================== QUICKTALK ====================

    fun openQuickTalk(prefill: String = "") {
        _quickTalk.update { cur ->
            cur.copy(
                open = true,
                beat = QuickTalkBeat.LISTENING,
                draftText = prefill.trim().ifEmpty { cur.draftText },
                error = null,
                micPermissionDenied = false,
            )
        }
        refreshQuickTalkPending()
    }

    fun dismissQuickTalk() {
        quickTalkGen.incrementAndGet()
        _quickTalk.update {
            it.copy(
                open = false,
                recording = false,
                recordingElapsedMs = 0L,
                recordingLevel = 0f,
                beat = QuickTalkBeat.LISTENING,
                error = null,
            )
        }
    }

    fun updateQuickTalkDraft(text: String) {
        _quickTalk.update { it.copy(draftText = text, error = null) }
    }

    fun setQuickTalkRecording(recording: Boolean, elapsedMs: Long = 0L, level: Float = 0f) {
        _quickTalk.update {
            it.copy(
                recording = recording,
                recordingElapsedMs = elapsedMs,
                recordingLevel = level,
                beat = if (recording) QuickTalkBeat.LISTENING else it.beat,
                error = if (recording) null else it.error,
                micPermissionDenied = if (recording) false else it.micPermissionDenied,
            )
        }
    }

    fun reportQuickTalkMicDenied() {
        _quickTalk.update {
            it.copy(
                recording = false,
                micPermissionDenied = true,
                error = strings(R.string.companion_quicktalk_err_mic_denied),
            )
        }
    }

    fun reportQuickTalkError(message: String) {
        _quickTalk.update {
            it.copy(
                recording = false,
                beat = QuickTalkBeat.LISTENING,
                error = message,
            )
        }
    }

    fun clearQuickTalkError() {
        _quickTalk.update { it.copy(error = null, micPermissionDenied = false) }
    }

    fun resetQuickTalkForFollowUp() {
        quickTalkGen.incrementAndGet()
        _quickTalk.update {
            it.copy(
                beat = QuickTalkBeat.LISTENING,
                recording = false,
                recordingElapsedMs = 0L,
                recordingLevel = 0f,
                result = null,
                error = null,
            )
        }
    }

    fun transcribeAndSubmitQuickTalk(
        wavFilePath: String,
        language: String = "",
        source: String = "mobile",
        reviewBeforeSend: Boolean = false,
    ) {
        val cleanPath = wavFilePath.trim()
        if (cleanPath.isEmpty()) {
            reportQuickTalkError(strings(R.string.companion_quicktalk_err_empty_audio))
            return
        }
        val epoch = hostEpoch.get()
        val gen = quickTalkGen.incrementAndGet()

        if (!isNativeCoreActive()) {
            val sampleTranscript = "Check if today's release approvals are ready."
            if (reviewBeforeSend) {
                _quickTalk.update {
                    it.copy(
                        recording = false,
                        beat = QuickTalkBeat.LISTENING,
                        draftText = sampleTranscript,
                        demo = true,
                        error = null,
                    )
                }
            } else {
                _quickTalk.update {
                    it.copy(
                        recording = false,
                        beat = QuickTalkBeat.ANSWERED,
                        lastUtterance = sampleTranscript,
                        draftText = "",
                        demo = true,
                        result = QuickTalkSubmitResponseDto(
                            status = "answered",
                            roomId = "room_scout",
                            messageId = "msg_preview_qt_${localPreviewSeq.incrementAndGet()}",
                            replyText = "All CI checks are green and one approval card is waiting in **Scout**.",
                            demo = true,
                        ),
                    )
                }
            }
            return
        }

        _quickTalk.update {
            it.copy(
                recording = false,
                beat = QuickTalkBeat.TRANSCRIBING,
                error = null,
            )
        }
        val payload = buildJsonObject {
            put("path", cleanPath)
            if (language.isNotBlank()) put("language", language.trim())
            put("mime_type", "audio/wav")
        }
        scope.launch(ioDispatcher) {
            val trResp = gateway.dispatch("quicktalk.transcribe", payload)
            if (!trResp.ok) {
                withContext(mainDispatcher) {
                    if (hostEpoch.get() != epoch || quickTalkGen.get() != gen) return@withContext
                    val msg = if (trResp.code.equals("HOST_OFFLINE", ignoreCase = true)) {
                        strings(R.string.companion_quicktalk_err_offline_voice)
                    } else {
                        trResp.message ?: strings(R.string.companion_quicktalk_err_transcribe)
                    }
                    _quickTalk.update {
                        it.copy(beat = QuickTalkBeat.LISTENING, error = msg)
                    }
                }
                return@launch
            }
            val parsed = trResp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<QuickTalkTranscribeResponseDto>(it) }.getOrNull()
            }
            val transcript = parsed?.transcript?.trim().orEmpty()
            if (transcript.isEmpty()) {
                withContext(mainDispatcher) {
                    if (hostEpoch.get() != epoch || quickTalkGen.get() != gen) return@withContext
                    _quickTalk.update {
                        it.copy(
                            beat = QuickTalkBeat.LISTENING,
                            error = strings(R.string.companion_quicktalk_err_empty_transcript),
                        )
                    }
                }
                return@launch
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || quickTalkGen.get() != gen) return@withContext
                if (reviewBeforeSend) {
                    _quickTalk.update {
                        it.copy(
                            beat = QuickTalkBeat.LISTENING,
                            draftText = transcript,
                            error = null,
                        )
                    }
                } else {
                    submitQuickTalkInternal(epoch, gen, transcript, source)
                }
            }
        }
    }

    fun submitQuickTalkText(utterance: String, source: String = "mobile") {
        val clean = utterance.trim()
        if (clean.isEmpty()) return
        val epoch = hostEpoch.get()
        val gen = quickTalkGen.incrementAndGet()
        submitQuickTalkInternal(epoch, gen, clean, source)
    }

    private fun submitQuickTalkInternal(
        epoch: Long,
        gen: Long,
        utterance: String,
        source: String,
    ) {
        if (!isNativeCoreActive()) {
            _quickTalk.update {
                it.copy(
                    recording = false,
                    beat = QuickTalkBeat.ANSWERED,
                    lastUtterance = utterance,
                    draftText = "",
                    error = null,
                    demo = true,
                    result = QuickTalkSubmitResponseDto(
                        status = "answered",
                        roomId = "room_scout",
                        messageId = "msg_preview_qt_${localPreviewSeq.incrementAndGet()}",
                        replyText = "Noted: \"$utterance\". Everything on your Mac Studio is synced and green.",
                        demo = true,
                    ),
                )
            }
            return
        }

        _quickTalk.update {
            it.copy(
                recording = false,
                beat = QuickTalkBeat.SUBMITTING,
                lastUtterance = utterance,
                error = null,
            )
        }
        val payload = buildJsonObject {
            put("utterance", utterance)
            put("source", source)
            put("include_audio", true)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("quicktalk.submit", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || quickTalkGen.get() != gen) return@withContext
                if (!resp.ok) {
                    _quickTalk.update {
                        it.copy(
                            beat = QuickTalkBeat.LISTENING,
                            error = resp.message ?: strings(R.string.companion_quicktalk_err_submit),
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<QuickTalkSubmitResponseDto>(it) }.getOrNull()
                } ?: QuickTalkSubmitResponseDto()
                val isQueued = parsed.offlineQueued || parsed.status.equals("queued", ignoreCase = true)
                _quickTalk.update {
                    it.copy(
                        beat = if (isQueued) QuickTalkBeat.QUEUED else QuickTalkBeat.ANSWERED,
                        draftText = "",
                        demo = parsed.demo,
                        result = parsed,
                        pendingCount = parsed.pendingCount,
                        error = null,
                    )
                }
                if (parsed.offlineQueued || parsed.pendingCount > 0) {
                    refreshQuickTalkPending()
                }
            }
        }
    }

    fun refreshQuickTalkPending() {
        if (!isNativeCoreActive()) return
        val epoch = hostEpoch.get()
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("quicktalk.pending", null)
            if (!resp.ok || resp.data == null) return@launch
            val parsed = runCatching {
                CoreBridgeJson.decodeFromJsonElement<QuickTalkPendingResponseDto>(resp.data)
            }.getOrNull() ?: return@launch
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                _quickTalk.update {
                    it.copy(
                        pendingItems = parsed.items,
                        pendingCount = parsed.count,
                        canFlushPending = parsed.canFlush,
                        demo = parsed.demo || it.demo,
                    )
                }
            }
        }
    }

    fun flushQuickTalkPending() {
        if (!isNativeCoreActive() || _quickTalk.value.flushingPending) return
        val epoch = hostEpoch.get()
        _quickTalk.update { it.copy(flushingPending = true, error = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("quicktalk.flush", null)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                if (!resp.ok) {
                    _quickTalk.update {
                        it.copy(
                            flushingPending = false,
                            error = resp.message ?: strings(R.string.companion_quicktalk_err_submit),
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<QuickTalkFlushResponseDto>(it) }.getOrNull()
                } ?: QuickTalkFlushResponseDto()
                _quickTalk.update {
                    it.copy(
                        flushingPending = false,
                        pendingItems = parsed.items,
                        pendingCount = parsed.remaining,
                    )
                }
                if (parsed.flushed > 0) {
                    val tmpl = strings(R.string.companion_quicktalk_flushed_toast)
                    if (tmpl.isNotBlank()) showToast(tmpl.format(parsed.flushed), false)
                }
            }
        }
    }

    // ==================== PINNED WIDGET CARDS ====================

    fun loadPinnedCards(refresh: Boolean = true, quiet: Boolean = false) {
        if (_pinnedCards.value.mutating || (quiet && pinnedLoad?.isActive == true)) return
        val epoch = hostEpoch.get()
        val gen = pinnedGen.incrementAndGet()
        if (!isNativeCoreActive()) {
            _pinnedCards.update { cur ->
                val seeded = if (cur.loaded) cur.items else previewPinnedWidgets()
                cur.copy(
                    loading = false,
                    loaded = true,
                    demo = true,
                    error = null,
                    items = seeded,
                    desktopPinnedCount = seeded.count { it.desktopPinned },
                )
            }
            return
        }

        if (!quiet) _pinnedCards.update { it.copy(loading = true, error = null) }
        val payload = buildJsonObject { put("refresh", refresh) }
        pinnedLoad = scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pinned.list", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || pinnedGen.get() != gen) return@withContext
                if (!resp.ok) {
                    _pinnedCards.update {
                        it.copy(
                            loading = false,
                            loaded = true,
                            error = resp.message ?: strings(R.string.companion_err_load_failed),
                        )
                    }
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<PinnedWidgetListResponseDto>(it) }.getOrNull()
                } ?: PinnedWidgetListResponseDto()
                applyPinnedList(parsed)
            }
        }
    }

    suspend fun renderCommute(
        card: PinnedWidgetDto,
        preview: CommuteSettings? = null,
        outlineId: String? = null,
        index: Int? = null,
    ): CommuteOutline? {
        val epoch = hostEpoch.get()
        if (!isNativeCoreActive()) return null
        val payload = buildJsonObject {
            put("widget_id", card.id)
            put("expected_updated_at", card.updatedAt)
            if (preview != null) put("preview", CoreBridgeJson.encodeToJsonElement(preview))
            if (outlineId != null) put("outline_id", outlineId)
            if (index != null) put("audio_index", index)
        }
        val response = withContext(ioDispatcher + workspaceContext()) { gateway.dispatch("pinned.briefing", payload) }
        if (hostEpoch.get() != epoch || !response.ok) return null
        return response.data?.let { runCatching { CoreBridgeJson.decodeFromJsonElement<CommuteOutline>(it) }.getOrNull() }
    }

    fun saveCommute(
        title: String,
        settings: CommuteSettings,
        card: PinnedWidgetDto? = null,
        messageId: String? = null,
        onDone: (Boolean) -> Unit,
    ) {
        if (_pinnedCards.value.mutating) return
        if (!isNativeCoreActive()) {
            showToast(strings(R.string.commute_offline), true)
            return
        }
        val epoch = hostEpoch.get()
        pinnedGen.incrementAndGet()
        _pinnedCards.update { it.copy(mutating = true, loading = false, error = null) }
        val payload = buildJsonObject {
            put("title", title.trim())
            put("briefing", CoreBridgeJson.encodeToJsonElement(settings))
            if (card == null) {
                put("source_message_id", messageId.orEmpty())
                put("source_room_id", settings.roomIds.first())
                put("size_preset", "wide")
            } else {
                put("widget_id", card.id)
                put("expected_updated_at", card.updatedAt)
            }
        }
        scope.launch(ioDispatcher) {
            val result = gateway.dispatch(if (card == null) "pinned.create" else "pinned.update", payload)
            withContext(mainDispatcher) {
                if (epoch != hostEpoch.get()) return@withContext
                val saved = result.data?.let { runCatching { CoreBridgeJson.decodeFromJsonElement<PinnedWidgetMutationResponseDto>(it) }.getOrNull() }
                if (result.ok && saved?.widget?.summary?.briefing != null) {
                    applyPinnedList(saved.list)
                    onDone(true)
                } else {
                    val msg = strings(if (result.code == "PINNED_WIDGET_CONFLICT") R.string.commute_conflict else R.string.companion_pinned_err_save)
                    _pinnedCards.update { it.copy(mutating = false, error = msg) }
                    showToast(msg, true)
                    onDone(false)
                }
            }
        }
    }

    fun setPinnedCardsFilter(filter: PinnedCardsFilter) {
        _pinnedCards.update { it.copy(filter = filter) }
    }

    fun setPinnedCardsSearch(query: String) {
        _pinnedCards.update { it.copy(searchQuery = query) }
    }

    fun clearPinnedCardsError() {
        _pinnedCards.update { it.copy(error = null) }
    }

    fun createPinnedCard(
        title: String,
        headline: String,
        sourceRoomId: String,
        sizePreset: PinnedWidgetSizePreset,
        desktopPinned: Boolean,
        metrics: List<PinnedWidgetMetricDto>,
        onDone: (Boolean) -> Unit = {},
    ) {
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) {
            onDone(false)
            return
        }
        val cleanMetrics = metrics.filter { it.label.isNotBlank() && it.value.isNotBlank() }

        if (!isNativeCoreActive()) {
            val created = PinnedWidgetDto(
                id = "pw_preview_${localPreviewSeq.incrementAndGet()}",
                sourceRoomId = sourceRoomId.ifBlank { "room_scout" },
                title = cleanTitle,
                summary = PinnedWidgetSummaryDto(
                    headline = headline.trim(),
                    metrics = cleanMetrics,
                    updatedLabel = "Just now",
                ),
                sizePreset = sizePreset.wire,
                desktopPinned = desktopPinned,
            )
            _pinnedCards.update { cur ->
                val next = listOf(created) + cur.items
                cur.copy(
                    items = next,
                    desktopPinnedCount = next.count { it.desktopPinned },
                    loaded = true,
                    error = null,
                )
            }
            onDone(true)
            return
        }

        val epoch = hostEpoch.get()
        _pinnedCards.update { it.copy(mutating = true, error = null) }
        val payload = buildJsonObject {
            put("title", cleanTitle)
            if (headline.isNotBlank()) put("headline", headline.trim())
            if (sourceRoomId.isNotBlank()) put("source_room_id", sourceRoomId.trim())
            put("size_preset", sizePreset.wire)
            put("desktop_pinned", desktopPinned)
            if (cleanMetrics.isNotEmpty()) {
                put(
                    "metrics",
                    buildJsonArray {
                        cleanMetrics.forEach { m ->
                            add(
                                buildJsonObject {
                                    put("label", m.label.trim())
                                    put("value", m.value.trim())
                                    put("tone", m.resolvedTone.wire)
                                },
                            )
                        }
                    },
                )
            }
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pinned.create", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                if (!resp.ok) {
                    val msg = resp.message ?: strings(R.string.companion_pinned_err_save)
                    _pinnedCards.update { it.copy(mutating = false, error = msg) }
                    showToast(msg, true)
                    onDone(false)
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<PinnedWidgetMutationResponseDto>(it) }.getOrNull()
                }
                if (parsed != null) {
                    applyPinnedList(parsed.list)
                } else {
                    _pinnedCards.update { it.copy(mutating = false) }
                }
                val msg = strings(R.string.companion_pinned_created_toast)
                if (msg.isNotBlank()) showToast(msg, false)
                onDone(true)
            }
        }
    }

    fun updatePinnedCard(
        widgetId: String,
        title: String,
        headline: String,
        sizePreset: PinnedWidgetSizePreset,
        desktopPinned: Boolean,
        metrics: List<PinnedWidgetMetricDto>,
        onDone: (Boolean) -> Unit = {},
    ) {
        val cleanId = widgetId.trim()
        val cleanTitle = title.trim()
        if (cleanId.isEmpty() || cleanTitle.isEmpty()) {
            onDone(false)
            return
        }
        val cleanMetrics = metrics.filter { it.label.isNotBlank() && it.value.isNotBlank() }

        if (!isNativeCoreActive()) {
            _pinnedCards.update { cur ->
                val next = cur.items.map { w ->
                    if (w.id != cleanId) {
                        w
                    } else {
                        w.copy(
                            title = cleanTitle,
                            sizePreset = sizePreset.wire,
                            desktopPinned = desktopPinned,
                            summary = w.summary.copy(
                                headline = headline.trim(),
                                metrics = cleanMetrics,
                                updatedLabel = "Just now",
                            ),
                        )
                    }
                }
                cur.copy(items = next, desktopPinnedCount = next.count { it.desktopPinned }, error = null)
            }
            onDone(true)
            return
        }

        val epoch = hostEpoch.get()
        _pinnedCards.update { it.copy(mutating = true, error = null) }
        val payload = buildJsonObject {
            put("widget_id", cleanId)
            put("title", cleanTitle)
            put("headline", headline.trim())
            put("size_preset", sizePreset.wire)
            put("desktop_pinned", desktopPinned)
            put(
                "metrics",
                buildJsonArray {
                    cleanMetrics.forEach { m ->
                        add(
                            buildJsonObject {
                                put("label", m.label.trim())
                                put("value", m.value.trim())
                                put("tone", m.resolvedTone.wire)
                            },
                        )
                    }
                },
            )
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pinned.update", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                if (!resp.ok) {
                    val msg = resp.message ?: strings(R.string.companion_pinned_err_save)
                    _pinnedCards.update { it.copy(mutating = false, error = msg) }
                    showToast(msg, true)
                    onDone(false)
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<PinnedWidgetMutationResponseDto>(it) }.getOrNull()
                }
                if (parsed != null) {
                    applyPinnedList(parsed.list)
                } else {
                    _pinnedCards.update { it.copy(mutating = false) }
                }
                val msg = strings(R.string.companion_pinned_saved_toast)
                if (msg.isNotBlank()) showToast(msg, false)
                onDone(true)
            }
        }
    }

    fun deletePinnedCard(widgetId: String, version: String? = null, onDone: (Boolean) -> Unit = {}) {
        val cleanId = widgetId.trim()
        if (cleanId.isEmpty()) {
            onDone(false)
            return
        }
        if (!isNativeCoreActive()) {
            _pinnedCards.update { cur ->
                val next = cur.items.filterNot { it.id == cleanId }
                cur.copy(items = next, desktopPinnedCount = next.count { it.desktopPinned }, error = null)
            }
            onDone(true)
            return
        }

        val epoch = hostEpoch.get()
        _pinnedCards.update { it.copy(mutating = true, error = null) }
        pinnedGen.incrementAndGet()
        val payload = buildJsonObject {
            put("widget_id", cleanId)
            if (version != null) put("expected_updated_at", version)
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pinned.delete", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                if (!resp.ok) {
                    val msg = resp.message ?: strings(R.string.companion_pinned_err_delete)
                    _pinnedCards.update { it.copy(mutating = false, error = msg) }
                    showToast(msg, true)
                    onDone(false)
                    return@withContext
                }
                val parsed = resp.data?.let {
                    runCatching { CoreBridgeJson.decodeFromJsonElement<PinnedWidgetDeleteResponseDto>(it) }.getOrNull()
                }
                if (parsed != null) {
                    applyPinnedList(parsed.list)
                } else {
                    _pinnedCards.update { cur ->
                        val next = cur.items.filterNot { it.id == cleanId }
                        cur.copy(
                            mutating = false,
                            items = next,
                            desktopPinnedCount = next.count { it.desktopPinned },
                        )
                    }
                }
                val msg = strings(R.string.companion_pinned_deleted_toast)
                if (msg.isNotBlank()) showToast(msg, false)
                onDone(true)
            }
        }
    }

    private fun applyPinnedList(list: PinnedWidgetListResponseDto) {
        _pinnedCards.update {
            it.copy(
                loading = false,
                mutating = false,
                loaded = true,
                demo = list.demo,
                error = null,
                items = list.items,
                maxWidgets = list.maxWidgets.coerceAtLeast(1),
                maxDesktopPinned = list.maxDesktopPinned.coerceAtLeast(1),
                desktopPinnedCount = list.desktopPinnedCount.coerceAtLeast(0),
            )
        }
    }

    private fun previewBriefingContext(): BriefingContextDto = BriefingContextDto(
        dateLabel = "Today",
        listenerName = "Alex",
        counts = BriefingContextCountsDto(
            awayRecap = 2,
            calendarEvents = 2,
            meetingFollowUps = 1,
            pocketNotes = 1,
            highlights = 2,
        ),
    )

    private fun previewBriefingSession(
        style: String = "duo",
        idSuffix: Long = 1L,
    ): BriefingSessionDto = BriefingSessionDto(
        manifest = BriefingManifestDto(
            id = "brief_preview_$idSuffix",
            title = if (style == "solo") "Morning Commute Briefing (Solo)" else "Morning Commute Briefing (Duo)",
            style = style,
            totalDurationMs = 4800L,
            audioFormat = "audio/wav",
            chapters = listOf(
                BriefingChapterDto(
                    chapterId = "ch_preview_1",
                    index = 0,
                    title = "While You Were Away",
                    speaker = "Scout",
                    speakerRole = "podcast_host",
                    text = "Good morning. **Acme Q4 Deal** reconciled at **+4.2% gross margin** and all mobile checks passed.",
                    startMs = 0L,
                    endMs = 2400L,
                    durationMs = 2400L,
                ),
                BriefingChapterDto(
                    chapterId = "ch_preview_2",
                    index = 1,
                    title = "Upcoming Reviews",
                    speaker = if (style == "solo") "Scout" else "Maya",
                    speakerRole = if (style == "solo") "podcast_host" else "co_host",
                    text = "Your **10:00 Hybrid v2 Cutover Review** is up first, followed by Q4 Pricing sign-off at 14:30.",
                    startMs = 2400L,
                    endMs = 4800L,
                    durationMs = 2400L,
                ),
            ),
        ),
        playback = BriefingPlaybackDto(kind = "paused", playbackRate = 1.0),
    )

    private fun previewPinnedWidgets(): List<PinnedWidgetDto> = listOf(
        PinnedWidgetDto(
            id = "pw_preview_1",
            sourceRoomId = "room_release",
            title = "Android Hybrid v2 Release",
            summary = PinnedWidgetSummaryDto(
                headline = "All arm64-v8a libraries pass 16 KB alignment.",
                metrics = listOf(
                    PinnedWidgetMetricDto("CI Checks", "14/14", "positive"),
                    PinnedWidgetMetricDto("Blockers", "1", "warning"),
                ),
                updatedLabel = "2m ago",
            ),
            sizePreset = "wide",
            desktopPinned = true,
        ),
        PinnedWidgetDto(
            id = "pw_preview_2",
            sourceRoomId = "room_acme",
            title = "Acme Q4 Margin",
            summary = PinnedWidgetSummaryDto(
                headline = "Pricing sheet reconciled with mobile costs.",
                metrics = listOf(
                    PinnedWidgetMetricDto("Margin", "+4.2%", "positive"),
                    PinnedWidgetMetricDto("Approvals", "2 left", "neutral"),
                ),
                updatedLabel = "9m ago",
            ),
            sizePreset = "medium",
            desktopPinned = false,
        ),
    )

    companion object {
        /**
         * Content-aware manifest equality (D): returns `true` ONLY when manifest ID, timestamp,
         * style, audio format, title, duration, and full chapter metadata match exactly.
         */
        internal fun isSameBriefingManifest(
            prev: BriefingManifestDto?,
            next: BriefingManifestDto?,
        ): Boolean {
            if (prev == null || next == null) return false
            return prev.id == next.id &&
                prev.createdAt == next.createdAt &&
                prev.style == next.style &&
                prev.audioFormat == next.audioFormat &&
                prev.title == next.title &&
                prev.totalDurationMs == next.totalDurationMs &&
                prev.chapters == next.chapters
        }
    }
}
