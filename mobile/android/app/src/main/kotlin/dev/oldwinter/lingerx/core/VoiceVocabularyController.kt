package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.time.Instant
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

/** Seam over CoreBridge so VoiceVocabularyController stays JVM unit-testable. */
interface VoiceVocabularyGateway {
    fun dispatch(type: String, payload: JsonElement? = null): ActionResponseDto
}

object NativeVoiceVocabularyGateway : VoiceVocabularyGateway {
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

/**
 * Deterministic local demo gateway used when Android runs Demo Mode without
 * the native Go core loaded (`nativeCoreActive == false && demoMode == true`).
 */
internal class LocalDemoVoiceVocabularyGateway : VoiceVocabularyGateway {
    private val lock = Any()
    private var settings = defaultSettings()
    private val baseSuggestions = listOf(
        VoiceVocabularyWikiSuggestionDto("Linger", "project", "demo_wiki_1", "Linger Architecture", true),
        VoiceVocabularyWikiSuggestionDto("TeamHub", "project", "demo_wiki_2", "TeamHub Service Guide", false),
        VoiceVocabularyWikiSuggestionDto("Noise XK", "glossary", "demo_wiki_3", "Relay Security Spec", false),
        VoiceVocabularyWikiSuggestionDto("Alex Rivera", "contact", "demo_wiki_4", "Core Contacts", false),
        VoiceVocabularyWikiSuggestionDto("Northstar Labs", "client", "demo_wiki_5", "Q4 Client Brief", false),
        VoiceVocabularyWikiSuggestionDto("Personal Pulse", "topic", "demo_wiki_6", "Daily Brief Roadmap", false),
    )

    private fun defaultSettings() = VoiceVocabularySettingsDto(
        customVocabulary = listOf("Linger", "CoreBridge", "Soniox", "LiveKit"),
        spokenLanguages = listOf("en", "zh"),
        summaryOutputLanguage = VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE,
        summaryOutputLanguageExplicit = false,
        legacyLanguage = "auto",
        updatedAt = Instant.now().toString(),
    )

    fun reset() {
        synchronized(lock) {
            settings = defaultSettings()
        }
    }

    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
        val obj = payload?.jsonObject
        return synchronized(lock) {
            when (type) {
                "voice.vocabulary.get" -> okState()
                "voice.vocabulary.updateTerms" -> {
                    val terms = obj?.get("terms")?.jsonArray?.map { it.jsonPrimitive.content }
                        ?: return ActionResponseDto(ok = false, code = "INVALID_PAYLOAD", message = "terms required")
                    settings = settings.copy(
                        customVocabulary = normalizeWireCustomVocabulary(terms),
                        updatedAt = Instant.now().toString(),
                    )
                    okState()
                }
                "voice.vocabulary.updateSpokenLanguages" -> {
                    val langs = obj?.get("spoken_languages")?.jsonArray?.map { it.jsonPrimitive.content }
                        ?: return ActionResponseDto(ok = false, code = "INVALID_PAYLOAD", message = "spoken_languages required")
                    settings = settings.copy(
                        spokenLanguages = normalizeWireSpokenLanguages(langs),
                        updatedAt = Instant.now().toString(),
                    )
                    okState()
                }
                "voice.vocabulary.updateSummaryLanguage" -> {
                    val code = obj?.get("summary_output_language")?.jsonPrimitive?.content.orEmpty()
                    if (!isValidSummaryOutputLanguage(code)) {
                        return ActionResponseDto(ok = false, code = "INVALID_PAYLOAD", message = "invalid summary language")
                    }
                    settings = settings.copy(
                        summaryOutputLanguage = code.trim(),
                        summaryOutputLanguageExplicit = true,
                        updatedAt = Instant.now().toString(),
                    )
                    okState()
                }
                "voice.vocabulary.wikiSuggestions" -> {
                    val existingKeys = settings.customVocabulary.mapTo(HashSet()) { normalizeVocabularyKey(it) }
                    val items = baseSuggestions.map { item ->
                        item.copy(alreadyInVocabulary = normalizeVocabularyKey(item.term) in existingKeys)
                    }
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            VoiceVocabularyWikiSuggestionsDto(suggestions = items, demo = true),
                        ),
                    )
                }
                else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
            }
        }
    }

    private fun okState(): ActionResponseDto = ActionResponseDto(
        ok = true,
        data = CoreBridgeJson.encodeToJsonElement(
            VoiceVocabularyStateDto(settings = settings, demo = true),
        ),
    )
}

/**
 * Controller for Mobile Personal Vocabulary, Read-Only Wiki Import, and Decoupled
 * Voice Languages on Android:
 * - Captures hostEpoch before every async dispatch; ignores stale / WORKSPACE_CHANGED / STALE_SCOPE
 *   responses without rolling back onto a new workspace or flashing false error banners.
 * - Blocks all mutations until initial load succeeds (`loaded == true`).
 * - Tracks independent per-section mutation serialization & sequence counters so
 *   concurrent edits to spoken_languages, summary_output_language, and custom_vocabulary
 *   never clobber one another, and a late GET never overwrites an acknowledged PATCH.
 * - Guards Clear All with an explicit confirmed-snapshot check (`haveSameVocabularyTerms`).
 */
class VoiceVocabularyController(
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val isOnline: () -> Boolean,
    private val isDemoMode: () -> Boolean,
    private val showToast: (String, Boolean) -> Unit,
    private val strings: (Int) -> String,
    private val gateway: VoiceVocabularyGateway = NativeVoiceVocabularyGateway,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val onWorkspaceChanged: () -> Unit = {},
) {
    private val _ui = MutableStateFlow(VoiceVocabularyUiState())
    val ui: StateFlow<VoiceVocabularyUiState> = _ui.asStateFlow()

    private val localDemo = LocalDemoVoiceVocabularyGateway()
    private val hostEpoch = AtomicLong(0L)
    private val loadSeq = AtomicLong(0L)
    private val vocabSeq = AtomicLong(0L)
    private val spokenSeq = AtomicLong(0L)
    private val summarySeq = AtomicLong(0L)
    private val wikiSeq = AtomicLong(0L)

    private fun s(resId: Int, vararg args: Any): String {
        val template = strings(resId)
        return if (args.isEmpty()) template else String.format(Locale.getDefault(), template, *args)
    }

    private fun activeGateway(): VoiceVocabularyGateway =
        if (!isNativeCoreActive() && isDemoMode()) localDemo else gateway

    private fun isStaleWorkspaceCode(code: String?): Boolean {
        val upper = code?.trim()?.uppercase(Locale.ROOT).orEmpty()
        return upper == "WORKSPACE_CHANGED" || upper == "STALE_SCOPE"
    }

    private fun handleStaleCodeIfNeeded(code: String?, epoch: Long): Boolean {
        if (!isStaleWorkspaceCode(code)) return false
        if (code?.trim()?.equals("WORKSPACE_CHANGED", ignoreCase = true) == true && epoch == hostEpoch.get()) {
            onWorkspaceChanged()
        }
        return true
    }

    fun reset() {
        hostEpoch.incrementAndGet()
        loadSeq.incrementAndGet()
        vocabSeq.incrementAndGet()
        spokenSeq.incrementAndGet()
        summarySeq.incrementAndGet()
        wikiSeq.incrementAndGet()
        localDemo.reset()
        _ui.value = VoiceVocabularyUiState()
    }

    fun loadSettings(refresh: Boolean = false) {
        val demo = isDemoMode()
        if (!demo && !isOnline()) {
            _ui.update { cur ->
                cur.copy(
                    loading = false,
                    offline = true,
                    loadError = if (!cur.loaded) s(R.string.voice_vocab_offline_hint) else cur.loadError,
                )
            }
            return
        }
        if (!refresh && _ui.value.loading) return

        val epoch = hostEpoch.get()
        val seq = loadSeq.incrementAndGet()
        val startVocabSeq = vocabSeq.get()
        val startSpokenSeq = spokenSeq.get()
        val startSummarySeq = summarySeq.get()

        _ui.update {
            it.copy(
                loading = true,
                offline = false,
                loadError = null,
            )
        }

        val gw = activeGateway()
        scope.launch {
            val resp = withContext(ioDispatcher) { gw.dispatch("voice.vocabulary.get") }
            if (epoch != hostEpoch.get() || seq != loadSeq.get()) return@launch
            if (handleStaleCodeIfNeeded(resp.code, epoch)) {
                if (epoch == hostEpoch.get()) {
                    _ui.update { it.copy(loading = false) }
                }
                return@launch
            }

            val dto = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoiceVocabularyStateDto>(raw) }.getOrNull()
            }
            if (dto == null) {
                val msg = s(R.string.voice_vocab_load_failed)
                _ui.update { cur ->
                    cur.copy(
                        loading = false,
                        loadError = msg,
                    )
                }
                return@launch
            }

            val fetched = dto.settings.normalized()
            _ui.update { cur ->
                val merged = VoiceVocabularySettingsDto(
                    customVocabulary = if (vocabSeq.get() == startVocabSeq && !cur.savingVocabulary) {
                        fetched.customVocabulary
                    } else {
                        cur.settings.customVocabulary
                    },
                    spokenLanguages = if (spokenSeq.get() == startSpokenSeq && !cur.savingSpokenLanguages) {
                        fetched.spokenLanguages
                    } else {
                        cur.settings.spokenLanguages
                    },
                    summaryOutputLanguage = if (summarySeq.get() == startSummarySeq && !cur.savingSummaryLanguage) {
                        fetched.summaryOutputLanguage
                    } else {
                        cur.settings.summaryOutputLanguage
                    },
                    summaryOutputLanguageExplicit = if (summarySeq.get() == startSummarySeq && !cur.savingSummaryLanguage) {
                        fetched.summaryOutputLanguageExplicit
                    } else {
                        cur.settings.summaryOutputLanguageExplicit
                    },
                    legacyLanguage = fetched.legacyLanguage,
                    updatedAt = fetched.updatedAt.ifBlank { cur.settings.updatedAt },
                )
                cur.copy(
                    loading = false,
                    loaded = true,
                    demo = dto.demo,
                    offline = false,
                    settings = merged,
                    loadError = null,
                    wikiSelectedKeys = pruneWikiSelection(cur.wikiSelectedKeys, cur.wikiSuggestions, merged.customVocabulary),
                )
            }
        }
    }

    fun clearVocabularyError() {
        _ui.update { it.copy(vocabularyError = null) }
    }

    fun addVocabularyDraft(rawInput: String, onSuccess: () -> Unit = {}) {
        val state = _ui.value
        if (!state.loaded || state.savingVocabulary) return
        if (!isDemoMode() && !isOnline()) {
            _ui.update { it.copy(offline = true, vocabularyError = s(R.string.voice_vocab_offline_hint)) }
            return
        }
        val plan = planVocabularyAddition(state.settings.customVocabulary, rawInput)
        if (plan is VocabularyAddPlan.Invalid) {
            _ui.update { it.copy(vocabularyError = describeVocabularyError(plan)) }
            return
        }
        val valid = plan as VocabularyAddPlan.Valid
        commitVocabularyTerms(
            nextTerms = valid.next,
            successToast = s(R.string.voice_vocab_saved_added, valid.addedTerms.size),
            onSuccess = onSuccess,
        )
    }

    fun removeVocabularyTerm(term: String) {
        val state = _ui.value
        if (!state.loaded || state.savingVocabulary) return
        if (!isDemoMode() && !isOnline()) {
            _ui.update { it.copy(offline = true, vocabularyError = s(R.string.voice_vocab_offline_hint)) }
            return
        }
        val next = removeVocabularyTermExact(state.settings.customVocabulary, term)
        if (next.size == state.settings.customVocabulary.size) return
        commitVocabularyTerms(
            nextTerms = next,
            successToast = s(R.string.voice_vocab_saved_removed),
        )
    }

    fun requestClearAllVocabulary() {
        val state = _ui.value
        if (!state.loaded || state.savingVocabulary || state.settings.customVocabulary.isEmpty()) return
        _ui.update {
            it.copy(
                clearConfirmSnapshot = state.settings.customVocabulary.toList(),
                vocabularyError = null,
            )
        }
    }

    fun dismissClearAllVocabulary() {
        _ui.update { it.copy(clearConfirmSnapshot = null) }
    }

    fun confirmClearAllVocabulary() {
        val state = _ui.value
        val snapshot = state.clearConfirmSnapshot ?: return
        if (!state.loaded || state.savingVocabulary) return
        if (!isDemoMode() && !isOnline()) {
            _ui.update {
                it.copy(
                    offline = true,
                    clearConfirmSnapshot = null,
                    vocabularyError = s(R.string.voice_vocab_offline_hint),
                )
            }
            return
        }
        val current = state.settings.customVocabulary
        if (current.isEmpty()) {
            _ui.update { it.copy(clearConfirmSnapshot = null) }
            return
        }
        if (!haveSameVocabularyTerms(current, snapshot)) {
            val notice = s(R.string.voice_vocab_clear_changed_notice, current.size)
            _ui.update {
                it.copy(
                    clearConfirmSnapshot = null,
                    vocabularyError = notice,
                )
            }
            showToast(notice, true)
            return
        }

        // Refresh server state before committing Clear All so concurrent changes
        // from another device are never blindly wiped.
        val epoch = hostEpoch.get()
        val mySeq = vocabSeq.incrementAndGet()
        val capturedSpokenSeq = spokenSeq.get()
        val capturedSummarySeq = summarySeq.get()
        _ui.update { it.copy(savingVocabulary = true, vocabularyError = null) }

        val gw = activeGateway()
        scope.launch {
            val freshResp = withContext(ioDispatcher) { gw.dispatch("voice.vocabulary.get") }
            if (epoch != hostEpoch.get() || mySeq != vocabSeq.get()) return@launch
            if (handleStaleCodeIfNeeded(freshResp.code, epoch)) {
                if (epoch == hostEpoch.get()) {
                    _ui.update { it.copy(savingVocabulary = false) }
                }
                return@launch
            }

            val freshDto = freshResp.data?.takeIf { freshResp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoiceVocabularyStateDto>(raw) }.getOrNull()
            }
            if (freshDto == null) {
                val errMsg = s(R.string.voice_vocab_save_failed)
                _ui.update { it.copy(savingVocabulary = false, vocabularyError = errMsg) }
                showToast(errMsg, true)
                return@launch
            }
            val fresh = freshDto.settings.normalized()
            if (fresh.customVocabulary.isEmpty()) {
                applyVocabularyPatchSuccess(fresh, freshDto.demo, capturedSpokenSeq, capturedSummarySeq, closeClearConfirm = true, closeWikiSheet = false)
                showToast(s(R.string.voice_vocab_saved_cleared), false)
                return@launch
            }
            if (!haveSameVocabularyTerms(fresh.customVocabulary, snapshot)) {
                val notice = s(R.string.voice_vocab_clear_changed_notice, fresh.customVocabulary.size)
                applyVocabularyPatchSuccess(fresh, freshDto.demo, capturedSpokenSeq, capturedSummarySeq, closeClearConfirm = true, closeWikiSheet = false)
                _ui.update { it.copy(vocabularyError = notice) }
                showToast(notice, true)
                return@launch
            }

            val payload = buildJsonObject {
                put("terms", buildJsonArray {})
            }
            val resp = withContext(ioDispatcher) { gw.dispatch("voice.vocabulary.updateTerms", payload) }
            if (epoch != hostEpoch.get() || mySeq != vocabSeq.get()) return@launch
            if (handleStaleCodeIfNeeded(resp.code, epoch)) {
                if (epoch == hostEpoch.get()) {
                    _ui.update { it.copy(savingVocabulary = false) }
                }
                return@launch
            }

            val dto = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoiceVocabularyStateDto>(raw) }.getOrNull()
            }
            if (dto == null) {
                val errMsg = s(R.string.voice_vocab_save_failed)
                _ui.update { it.copy(savingVocabulary = false, vocabularyError = errMsg) }
                showToast(errMsg, true)
                return@launch
            }
            applyVocabularyPatchSuccess(dto.settings.normalized(), dto.demo, capturedSpokenSeq, capturedSummarySeq, closeClearConfirm = true, closeWikiSheet = false)
            showToast(s(R.string.voice_vocab_saved_cleared), false)
        }
    }

    private fun applyVocabularyPatchSuccess(
        updated: VoiceVocabularySettingsDto,
        demo: Boolean,
        capturedSpokenSeq: Long,
        capturedSummarySeq: Long,
        closeClearConfirm: Boolean,
        closeWikiSheet: Boolean,
    ) {
        _ui.update { cur ->
            val merged = cur.settings.copy(
                customVocabulary = updated.customVocabulary,
                spokenLanguages = if (!cur.savingSpokenLanguages && spokenSeq.get() == capturedSpokenSeq) {
                    updated.spokenLanguages
                } else {
                    cur.settings.spokenLanguages
                },
                summaryOutputLanguage = if (!cur.savingSummaryLanguage && summarySeq.get() == capturedSummarySeq) {
                    updated.summaryOutputLanguage
                } else {
                    cur.settings.summaryOutputLanguage
                },
                summaryOutputLanguageExplicit = if (!cur.savingSummaryLanguage && summarySeq.get() == capturedSummarySeq) {
                    updated.summaryOutputLanguageExplicit
                } else {
                    cur.settings.summaryOutputLanguageExplicit
                },
                legacyLanguage = updated.legacyLanguage.ifBlank { cur.settings.legacyLanguage },
                updatedAt = updated.updatedAt.ifBlank { cur.settings.updatedAt },
            )
            val existingKeys = merged.customVocabulary.mapTo(HashSet()) { normalizeVocabularyKey(it) }
            val updatedWiki = cur.wikiSuggestions.map { item ->
                item.copy(alreadyInVocabulary = item.key in existingKeys)
            }
            cur.copy(
                savingVocabulary = false,
                demo = demo,
                settings = merged,
                vocabularyError = null,
                clearConfirmSnapshot = if (closeClearConfirm) null else cur.clearConfirmSnapshot,
                wikiSheetOpen = if (closeWikiSheet) false else cur.wikiSheetOpen,
                wikiImportError = null,
                wikiSuggestions = updatedWiki,
                wikiSelectedKeys = if (closeWikiSheet) emptySet() else pruneWikiSelection(cur.wikiSelectedKeys, updatedWiki, merged.customVocabulary),
            )
        }
    }

    private fun commitVocabularyTerms(
        nextTerms: List<String>,
        successToast: String,
        closeClearConfirm: Boolean = false,
        closeWikiSheet: Boolean = false,
        onSuccess: () -> Unit = {},
    ) {
        val epoch = hostEpoch.get()
        val mySeq = vocabSeq.incrementAndGet()
        val capturedSpokenSeq = spokenSeq.get()
        val capturedSummarySeq = summarySeq.get()

        _ui.update {
            it.copy(
                savingVocabulary = true,
                vocabularyError = null,
                wikiImportError = if (closeWikiSheet) null else it.wikiImportError,
            )
        }

        val payload = buildJsonObject {
            put("terms", buildJsonArray { nextTerms.forEach { add(JsonPrimitive(it)) } })
        }
        val gw = activeGateway()
        scope.launch {
            val resp = withContext(ioDispatcher) { gw.dispatch("voice.vocabulary.updateTerms", payload) }
            if (epoch != hostEpoch.get() || mySeq != vocabSeq.get()) return@launch
            if (handleStaleCodeIfNeeded(resp.code, epoch)) {
                if (epoch == hostEpoch.get()) {
                    _ui.update { it.copy(savingVocabulary = false) }
                }
                return@launch
            }

            val dto = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoiceVocabularyStateDto>(raw) }.getOrNull()
            }
            if (dto == null) {
                val errMsg = s(R.string.voice_vocab_save_failed)
                _ui.update { cur ->
                    cur.copy(
                        savingVocabulary = false,
                        vocabularyError = if (closeWikiSheet) cur.vocabularyError else errMsg,
                        wikiImportError = if (closeWikiSheet) errMsg else cur.wikiImportError,
                    )
                }
                showToast(errMsg, true)
                return@launch
            }

            applyVocabularyPatchSuccess(
                updated = dto.settings.normalized(),
                demo = dto.demo,
                capturedSpokenSeq = capturedSpokenSeq,
                capturedSummarySeq = capturedSummarySeq,
                closeClearConfirm = closeClearConfirm,
                closeWikiSheet = closeWikiSheet,
            )
            showToast(successToast, false)
            onSuccess()
        }
    }

    // --- Read-Only Wiki Import Sheet ---

    fun openWikiImportSheet() {
        val state = _ui.value
        if (!state.loaded) return
        _ui.update {
            it.copy(
                wikiSheetOpen = true,
                wikiSearchQuery = "",
                wikiSourceFilter = "all",
                wikiSelectedKeys = emptySet(),
                wikiImportError = null,
            )
        }
        loadWikiSuggestions()
    }

    fun closeWikiImportSheet() {
        if (_ui.value.savingVocabulary) return
        wikiSeq.incrementAndGet()
        _ui.update {
            it.copy(
                wikiSheetOpen = false,
                wikiImportError = null,
                wikiSelectedKeys = emptySet(),
            )
        }
    }

    fun loadWikiSuggestions() {
        val demo = isDemoMode()
        if (!demo && !isOnline()) {
            _ui.update { it.copy(wikiLoadState = WikiSuggestionsLoadState.FAILED, offline = true) }
            return
        }
        val epoch = hostEpoch.get()
        val seq = wikiSeq.incrementAndGet()
        _ui.update {
            it.copy(
                wikiLoadState = WikiSuggestionsLoadState.LOADING,
                wikiImportError = null,
            )
        }
        val gw = activeGateway()
        scope.launch {
            val resp = withContext(ioDispatcher) { gw.dispatch("voice.vocabulary.wikiSuggestions") }
            if (epoch != hostEpoch.get() || seq != wikiSeq.get()) return@launch
            if (handleStaleCodeIfNeeded(resp.code, epoch)) {
                if (epoch == hostEpoch.get()) {
                    _ui.update { it.copy(wikiLoadState = WikiSuggestionsLoadState.IDLE) }
                }
                return@launch
            }

            if (!resp.ok) {
                val loadState = when (resp.code?.trim()?.uppercase(Locale.ROOT)) {
                    "WIKI_SUGGESTIONS_UNSUPPORTED", "NOT_FOUND", "NOT_IMPLEMENTED" -> WikiSuggestionsLoadState.UNSUPPORTED
                    "UNAUTHORIZED", "SESSION_EXPIRED" -> WikiSuggestionsLoadState.UNAUTHORIZED
                    else -> WikiSuggestionsLoadState.FAILED
                }
                _ui.update {
                    it.copy(
                        wikiLoadState = loadState,
                        wikiSuggestions = emptyList(),
                        wikiSelectedKeys = emptySet(),
                    )
                }
                return@launch
            }

            val dto = resp.data?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoiceVocabularyWikiSuggestionsDto>(raw) }.getOrNull()
            }
            if (dto == null) {
                _ui.update { it.copy(wikiLoadState = WikiSuggestionsLoadState.FAILED) }
                return@launch
            }

            val normalized = normalizeWireWikiSuggestions(dto.suggestions)
            _ui.update { cur ->
                val existingKeys = cur.settings.customVocabulary.mapTo(HashSet()) { normalizeVocabularyKey(it) }
                val reconciled = normalized.map { item ->
                    item.copy(alreadyInVocabulary = item.alreadyInVocabulary || item.key in existingKeys)
                }
                cur.copy(
                    wikiLoadState = WikiSuggestionsLoadState.READY,
                    wikiSuggestions = reconciled,
                    wikiSelectedKeys = pruneWikiSelection(cur.wikiSelectedKeys, reconciled, cur.settings.customVocabulary),
                )
            }
        }
    }

    fun setWikiSearchQuery(query: String) {
        _ui.update { it.copy(wikiSearchQuery = query) }
    }

    fun setWikiSourceFilter(sourceKind: String) {
        _ui.update { it.copy(wikiSourceFilter = sourceKind) }
    }

    fun toggleWikiSuggestionSelection(key: String) {
        val state = _ui.value
        if (state.savingVocabulary) return
        val existingKeys = state.settings.customVocabulary.mapTo(HashSet()) { normalizeVocabularyKey(it) }
        val target = state.wikiSuggestions.firstOrNull { it.key == key } ?: return
        if (target.alreadyInVocabulary || target.key in existingKeys) return

        val remaining = remainingVocabularySlots(state.settings.customVocabulary.size)
        _ui.update { cur ->
            val next = cur.wikiSelectedKeys.toMutableSet()
            if (key in next) {
                next.remove(key)
            } else if (next.size < remaining) {
                next.add(key)
            }
            cur.copy(wikiSelectedKeys = next, wikiImportError = null)
        }
    }

    fun selectAllVisibleWikiSuggestions() {
        val state = _ui.value
        if (state.savingVocabulary) return
        val existingKeys = state.settings.customVocabulary.mapTo(HashSet()) { normalizeVocabularyKey(it) }
        val remaining = remainingVocabularySlots(state.settings.customVocabulary.size)
        val filtered = filterWikiSuggestions(state.wikiSuggestions, state.wikiSearchQuery, state.wikiSourceFilter)
        val next = state.wikiSelectedKeys.toMutableSet()
        for (item in filtered) {
            if (next.size >= remaining) break
            if (!item.alreadyInVocabulary && item.key !in existingKeys) {
                next.add(item.key)
            }
        }
        _ui.update { it.copy(wikiSelectedKeys = next, wikiImportError = null) }
    }

    fun clearWikiSelection() {
        if (_ui.value.savingVocabulary) return
        _ui.update { it.copy(wikiSelectedKeys = emptySet(), wikiImportError = null) }
    }

    fun confirmWikiImport() {
        val state = _ui.value
        if (!state.loaded || state.savingVocabulary || state.wikiSelectedKeys.isEmpty()) return
        if (!isDemoMode() && !isOnline()) {
            _ui.update { it.copy(offline = true, wikiImportError = s(R.string.voice_vocab_offline_hint)) }
            return
        }
        val chosenTerms = state.wikiSuggestions
            .filter { it.key in state.wikiSelectedKeys }
            .map { it.term }
        if (chosenTerms.isEmpty()) return

        val plan = planVocabularyMerge(state.settings.customVocabulary, chosenTerms)
        if (plan is VocabularyAddPlan.Invalid) {
            _ui.update { it.copy(wikiImportError = describeVocabularyError(plan)) }
            return
        }
        val valid = plan as VocabularyAddPlan.Valid
        commitVocabularyTerms(
            nextTerms = valid.next,
            successToast = s(R.string.voice_vocab_saved_added, valid.addedTerms.size),
            closeWikiSheet = true,
        )
    }

    // --- Decoupled Spoken Languages (Isolated PATCH) ---

    fun toggleSpokenLanguage(code: String) {
        val state = _ui.value
        if (!state.loaded || state.savingSpokenLanguages) return
        if (!isDemoMode() && !isOnline()) {
            _ui.update { it.copy(offline = true, spokenError = s(R.string.voice_vocab_offline_hint)) }
            return
        }
        val lower = code.trim().lowercase(Locale.ROOT)
        val currentlySelected = state.settings.spokenLanguages.any { it.lowercase(Locale.ROOT) == lower }
        val plan = planSpokenLanguageChange(state.settings.spokenLanguages, code, desiredSelected = !currentlySelected)
        when (plan) {
            is SpokenLanguageChangePlan.Invalid -> {
                if (plan.limitReached) {
                    _ui.update {
                        it.copy(spokenError = s(R.string.voice_vocab_spoken_limit_hint, VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES))
                    }
                }
            }
            is SpokenLanguageChangePlan.Valid -> {
                if (!plan.changed) return
                commitSpokenLanguages(plan.next)
            }
        }
    }

    fun clearSpokenLanguages() {
        val state = _ui.value
        if (!state.loaded || state.savingSpokenLanguages || state.settings.spokenLanguages.isEmpty()) return
        if (!isDemoMode() && !isOnline()) {
            _ui.update { it.copy(offline = true, spokenError = s(R.string.voice_vocab_offline_hint)) }
            return
        }
        commitSpokenLanguages(emptyList())
    }

    private fun commitSpokenLanguages(nextCodes: List<String>) {
        val epoch = hostEpoch.get()
        val mySeq = spokenSeq.incrementAndGet()
        val capturedVocabSeq = vocabSeq.get()
        val capturedSummarySeq = summarySeq.get()

        _ui.update { it.copy(savingSpokenLanguages = true, spokenError = null) }

        val payload = buildJsonObject {
            put("spoken_languages", buildJsonArray { nextCodes.forEach { add(JsonPrimitive(it)) } })
        }
        val gw = activeGateway()
        scope.launch {
            val resp = withContext(ioDispatcher) { gw.dispatch("voice.vocabulary.updateSpokenLanguages", payload) }
            if (epoch != hostEpoch.get() || mySeq != spokenSeq.get()) return@launch
            if (handleStaleCodeIfNeeded(resp.code, epoch)) {
                if (epoch == hostEpoch.get()) {
                    _ui.update { it.copy(savingSpokenLanguages = false) }
                }
                return@launch
            }

            val dto = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoiceVocabularyStateDto>(raw) }.getOrNull()
            }
            if (dto == null) {
                val errMsg = s(R.string.voice_vocab_spoken_save_failed)
                _ui.update { it.copy(savingSpokenLanguages = false, spokenError = errMsg) }
                showToast(errMsg, true)
                return@launch
            }

            val updated = dto.settings.normalized()
            _ui.update { cur ->
                val merged = cur.settings.copy(
                    customVocabulary = if (!cur.savingVocabulary && vocabSeq.get() == capturedVocabSeq) {
                        updated.customVocabulary
                    } else {
                        cur.settings.customVocabulary
                    },
                    spokenLanguages = updated.spokenLanguages,
                    summaryOutputLanguage = if (!cur.savingSummaryLanguage && summarySeq.get() == capturedSummarySeq) {
                        updated.summaryOutputLanguage
                    } else {
                        cur.settings.summaryOutputLanguage
                    },
                    summaryOutputLanguageExplicit = if (!cur.savingSummaryLanguage && summarySeq.get() == capturedSummarySeq) {
                        updated.summaryOutputLanguageExplicit
                    } else {
                        cur.settings.summaryOutputLanguageExplicit
                    },
                    legacyLanguage = updated.legacyLanguage.ifBlank { cur.settings.legacyLanguage },
                    updatedAt = updated.updatedAt.ifBlank { cur.settings.updatedAt },
                )
                cur.copy(
                    savingSpokenLanguages = false,
                    demo = dto.demo,
                    settings = merged,
                    spokenError = null,
                )
            }
            showToast(s(R.string.voice_vocab_spoken_saved), false)
        }
    }

    // --- Decoupled Summary Output Language (Isolated PATCH) ---

    fun selectSummaryOutputLanguage(code: String) {
        val state = _ui.value
        if (!state.loaded || state.savingSummaryLanguage) return
        val trimmed = code.trim()
        if (!isValidSummaryOutputLanguage(trimmed)) return
        if (canonicalizeSummaryLanguage(trimmed).equals(canonicalizeSummaryLanguage(state.settings.summaryOutputLanguage), ignoreCase = true) &&
            state.settings.summaryOutputLanguageExplicit
        ) {
            return
        }
        if (!isDemoMode() && !isOnline()) {
            _ui.update { it.copy(offline = true, summaryError = s(R.string.voice_vocab_offline_hint)) }
            return
        }

        val epoch = hostEpoch.get()
        val mySeq = summarySeq.incrementAndGet()
        val capturedVocabSeq = vocabSeq.get()
        val capturedSpokenSeq = spokenSeq.get()

        _ui.update { it.copy(savingSummaryLanguage = true, summaryError = null) }

        val payload = buildJsonObject {
            put("summary_output_language", trimmed)
        }
        val gw = activeGateway()
        scope.launch {
            val resp = withContext(ioDispatcher) { gw.dispatch("voice.vocabulary.updateSummaryLanguage", payload) }
            if (epoch != hostEpoch.get() || mySeq != summarySeq.get()) return@launch
            if (handleStaleCodeIfNeeded(resp.code, epoch)) {
                if (epoch == hostEpoch.get()) {
                    _ui.update { it.copy(savingSummaryLanguage = false) }
                }
                return@launch
            }

            val dto = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<VoiceVocabularyStateDto>(raw) }.getOrNull()
            }
            if (dto == null) {
                val errMsg = s(R.string.voice_vocab_summary_save_failed)
                _ui.update { it.copy(savingSummaryLanguage = false, summaryError = errMsg) }
                showToast(errMsg, true)
                return@launch
            }

            val updated = dto.settings.normalized()
            _ui.update { cur ->
                val merged = cur.settings.copy(
                    customVocabulary = if (!cur.savingVocabulary && vocabSeq.get() == capturedVocabSeq) {
                        updated.customVocabulary
                    } else {
                        cur.settings.customVocabulary
                    },
                    spokenLanguages = if (!cur.savingSpokenLanguages && spokenSeq.get() == capturedSpokenSeq) {
                        updated.spokenLanguages
                    } else {
                        cur.settings.spokenLanguages
                    },
                    summaryOutputLanguage = updated.summaryOutputLanguage,
                    summaryOutputLanguageExplicit = updated.summaryOutputLanguageExplicit,
                    legacyLanguage = updated.legacyLanguage.ifBlank { cur.settings.legacyLanguage },
                    updatedAt = updated.updatedAt.ifBlank { cur.settings.updatedAt },
                )
                cur.copy(
                    savingSummaryLanguage = false,
                    demo = dto.demo,
                    settings = merged,
                    summaryError = null,
                )
            }
            showToast(s(R.string.voice_vocab_summary_saved), false)
        }
    }

    private fun describeVocabularyError(plan: VocabularyAddPlan.Invalid): String = when (plan.reason) {
        VocabularyValidationError.EMPTY -> s(R.string.voice_vocab_err_empty)
        VocabularyValidationError.INVALID_CHARS -> s(R.string.voice_vocab_err_invalid_chars)
        VocabularyValidationError.TOO_LONG -> s(R.string.voice_vocab_err_too_long, VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERM_RUNES)
        VocabularyValidationError.DUPLICATE_ONLY -> s(R.string.voice_vocab_err_duplicate_only)
        VocabularyValidationError.LIMIT_REACHED -> s(
            R.string.voice_vocab_err_limit_reached,
            VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS,
            VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS,
        )
        VocabularyValidationError.EXCEEDS_LIMIT -> s(
            R.string.voice_vocab_err_exceeds_limit,
            plan.remaining,
            VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS,
        )
    }

    private fun pruneWikiSelection(
        selected: Set<String>,
        suggestions: List<NormalizedWikiSuggestion>,
        currentVocabulary: List<String>,
    ): Set<String> {
        if (selected.isEmpty()) return emptySet()
        val existingKeys = currentVocabulary.mapTo(HashSet()) { normalizeVocabularyKey(it) }
        val allowed = suggestions
            .filter { !it.alreadyInVocabulary && it.key !in existingKeys }
            .mapTo(HashSet()) { it.key }
        val limit = remainingVocabularySlots(currentVocabulary.size)
        val out = LinkedHashSet<String>()
        for (key in selected) {
            if (out.size >= limit) break
            if (key in allowed) out.add(key)
        }
        return out
    }
}
