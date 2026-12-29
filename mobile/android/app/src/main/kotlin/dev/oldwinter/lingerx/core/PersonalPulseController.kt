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
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.time.ZoneId
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicLong

/** Seam over CoreBridge so PersonalPulseController stays JVM unit-testable. */
interface PersonalPulseGateway {
    fun dispatch(type: String, payload: JsonElement? = null): ActionResponseDto
}

object NativePersonalPulseGateway : PersonalPulseGateway {
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

/**
 * Controller for Personal Pulse v2 "Today's Brief" on Android:
 * - Loads Moments edition + Brief Preferences in a single CoreBridge round trip
 * - Handles 1-tap feedback actions (Got it, Snooze 8h, Save to Pocket Notes, Less like this + Undo)
 * - Handles Brief Preferences updates (focus prompt, auto-nightly, morning hour, topic unmute)
 * - Handles Quick Idea Capture with bounded validation and fail-closed offline guards
 * - Strictly routes all Core/network errors through [BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK]
 */
class PersonalPulseController(
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val isOnline: () -> Boolean = { true },
    private val isDemoMode: () -> Boolean = { false },
    private val localeProvider: () -> String = { "" },
    private val showToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    private val strings: (Int) -> String = { "" },
    private val gateway: PersonalPulseGateway = NativePersonalPulseGateway,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
) {
    private val _state = MutableStateFlow(PersonalPulseUiState())
    val state: StateFlow<PersonalPulseUiState> = _state.asStateFlow()

    private val hostEpoch = AtomicLong(0L)
    private val briefGen = AtomicLong(0L)
    private val prefsGen = AtomicLong(0L)
    private val ideaGen = AtomicLong(0L)

    fun reset() {
        hostEpoch.incrementAndGet()
        briefGen.incrementAndGet()
        prefsGen.incrementAndGet()
        ideaGen.incrementAndGet()
        _state.value = PersonalPulseUiState()
    }

    fun selectCategory(category: PersonalPulseCategoryFilter) {
        if (_state.value.category == category && _state.value.loaded) return
        _state.update { it.copy(category = category, errorRes = null) }
        loadBrief(category = category, refresh = false)
    }

    fun toggleOverflowExpanded() {
        _state.update { it.copy(overflowExpanded = !it.overflowExpanded) }
    }

    fun dismissError() {
        _state.update { it.copy(errorRes = null) }
    }

    fun dismissPrefsError() {
        _state.update { it.copy(prefsErrorRes = null) }
    }

    fun dismissIdeaError() {
        _state.update { it.copy(ideaErrorRes = null) }
    }

    fun dismissUndoBanner() {
        _state.update { it.copy(undoBanner = null) }
    }

    fun loadBrief(
        category: PersonalPulseCategoryFilter = _state.value.category,
        refresh: Boolean = false,
    ) {
        if (!isNativeCoreActive()) return
        if (!isOnline() && !isDemoMode()) {
            _state.update {
                it.copy(
                    loading = false,
                    loaded = true,
                    offline = true,
                    errorRes = null,
                )
            }
            return
        }

        val epoch = hostEpoch.get()
        val gen = briefGen.incrementAndGet()
        _state.update {
            it.copy(
                loading = true,
                offline = false,
                category = category,
                errorRes = null,
            )
        }

        val tzOffsetMinutes = TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000
        val locale = localeProvider().trim()
        val payload = buildJsonObject {
            put("category", category.wireValue)
            put("refresh", refresh)
            put("tz_offset_minutes", tzOffsetMinutes)
            if (locale.isNotEmpty()) put("locale", locale)
        }

        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pulse.brief.get", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulseBriefDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || briefGen.get() != gen) return@withContext
                if (resp.ok && decoded != null) {
                    val hasNew = decoded.edition.moments.any { it.isNew }
                    _state.update { cur ->
                        cur.copy(
                            loading = false,
                            loaded = true,
                            demo = decoded.demo,
                            offline = false,
                            edition = decoded.edition,
                            curation = decoded.curation ?: cur.curation,
                            errorRes = null,
                        )
                    }
                    if (hasNew) {
                        markBriefSeenQuietly(epoch)
                    }
                } else {
                    val code = resp.code?.uppercase().orEmpty()
                    val isOfflineErr = code == "NOT_CONNECTED" || code == "HOST_OFFLINE" || !isOnline()
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_err_load,
                    )
                    _state.update { cur ->
                        cur.copy(
                            loading = false,
                            loaded = true,
                            offline = isOfflineErr && !isDemoMode(),
                            errorRes = if (isOfflineErr && cur.edition == null) null else errRes,
                        )
                    }
                }
            }
        }
    }

    private fun markBriefSeenQuietly(epoch: Long) {
        scope.launch(ioDispatcher) {
            if (hostEpoch.get() != epoch) return@launch
            gateway.dispatch("pulse.brief.markSeen", null)
        }
    }

    fun submitFeedback(
        item: PersonalMomentItemDto,
        action: PersonalPulseFeedbackKind,
        fromOverflow: Boolean = false,
    ) {
        if (!isNativeCoreActive()) return
        if (!isOnline() && !isDemoMode()) {
            _state.update { it.copy(offline = true) }
            showToast(strings(R.string.pulse_offline_title), true)
            return
        }
        val key = item.key.trim()
        if (key.isEmpty()) return
        if (key in _state.value.pendingFeedbackKeys) return

        val epoch = hostEpoch.get()
        val previousEdition = _state.value.edition
        val removesFromStream = action == PersonalPulseFeedbackKind.SNOOZE_8H ||
            action == PersonalPulseFeedbackKind.LESS_LIKE_THIS

        _state.update { cur ->
            val updatedEdition = if (removesFromStream && cur.edition != null) {
                cur.edition.copy(
                    moments = cur.edition.moments.filterNot { it.key == key },
                    overflowMoments = cur.edition.overflowMoments.filterNot { it.key == key },
                    hiddenCount = cur.edition.hiddenCount + 1,
                )
            } else {
                cur.edition
            }
            val banner = when (action) {
                PersonalPulseFeedbackKind.LESS_LIKE_THIS -> PersonalPulseUndoBanner(
                    moment = item,
                    action = action,
                    fromOverflow = fromOverflow,
                    messageRes = R.string.pulse_toast_muted_cooldown,
                )
                PersonalPulseFeedbackKind.SNOOZE_8H -> PersonalPulseUndoBanner(
                    moment = item,
                    action = action,
                    fromOverflow = fromOverflow,
                    messageRes = R.string.pulse_toast_snoozed,
                )
                else -> cur.undoBanner
            }
            cur.copy(
                edition = updatedEdition,
                pendingFeedbackKeys = cur.pendingFeedbackKeys + key,
                undoBanner = banner,
                errorRes = null,
            )
        }

        val payload = buildJsonObject {
            put("moment_key", key)
            put("action", action.wireValue)
            if (item.title.isNotBlank()) put("subject_title", item.title)
            if (item.kind.isNotBlank()) put("moment_kind", item.kind)
            if (action == PersonalPulseFeedbackKind.SNOOZE_8H) {
                put("snooze_hours", PersonalPulseValidation.SNOOZE_HOURS_DEFAULT)
            }
            if (item.topicSignature.isNotBlank()) {
                put("topic_signature", item.topicSignature)
            }
            val locale = localeProvider().trim()
            if (locale.isNotEmpty()) put("locale", locale)
        }

        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pulse.moment.feedback", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulseFeedbackResultDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                if (resp.ok && decoded != null) {
                    _state.update { cur ->
                        cur.copy(
                            pendingFeedbackKeys = cur.pendingFeedbackKeys - key,
                            acknowledgedKeys = if (action == PersonalPulseFeedbackKind.GOT_IT) {
                                cur.acknowledgedKeys + key
                            } else {
                                cur.acknowledgedKeys
                            },
                            savedPocketKeys = if (action == PersonalPulseFeedbackKind.SAVE_TO_POCKET || decoded.result.savedToPocketNote) {
                                cur.savedPocketKeys + key
                            } else {
                                cur.savedPocketKeys
                            },
                        )
                    }
                    when (action) {
                        PersonalPulseFeedbackKind.GOT_IT -> showToast(strings(R.string.pulse_toast_got_it), false)
                        PersonalPulseFeedbackKind.SAVE_TO_POCKET -> showToast(strings(R.string.pulse_toast_saved_pocket), false)
                        PersonalPulseFeedbackKind.SNOOZE_8H,
                        PersonalPulseFeedbackKind.LESS_LIKE_THIS -> Unit
                    }
                } else {
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_err_feedback,
                    )
                    _state.update { cur ->
                        cur.copy(
                            edition = if (removesFromStream) previousEdition else cur.edition,
                            pendingFeedbackKeys = cur.pendingFeedbackKeys - key,
                            undoBanner = if (cur.undoBanner?.moment?.key == key) null else cur.undoBanner,
                            errorRes = errRes,
                        )
                    }
                    showToast(strings(errRes), true)
                }
            }
        }
    }

    fun undoLastFeedback() {
        val banner = _state.value.undoBanner ?: return
        if (!isNativeCoreActive() || _state.value.undoing) return
        if (!isOnline() && !isDemoMode()) {
            showToast(strings(R.string.pulse_offline_title), true)
            return
        }

        val epoch = hostEpoch.get()
        val key = banner.moment.key
        _state.update { it.copy(undoing = true, errorRes = null) }

        val payload = buildJsonObject {
            put("moment_key", key)
            put("action", PersonalPulseFeedbackKind.GOT_IT.wireValue)
            if (banner.moment.title.isNotBlank()) put("subject_title", banner.moment.title)
            if (banner.moment.topicSignature.isNotBlank()) put("topic_signature", banner.moment.topicSignature)
        }

        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pulse.moment.feedback", payload)
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch) return@withContext
                if (resp.ok) {
                    val restored = banner.moment.copy(muted = false, snoozedUntil = "")
                    _state.update { cur ->
                        val nextEdition = cur.edition?.let { ed ->
                            if (banner.fromOverflow) {
                                val nextOverflow = if (ed.overflowMoments.any { it.key == key }) {
                                    ed.overflowMoments
                                } else {
                                    listOf(restored) + ed.overflowMoments
                                }
                                ed.copy(
                                    overflowMoments = nextOverflow,
                                    hiddenCount = (ed.hiddenCount - 1).coerceAtLeast(0),
                                )
                            } else {
                                val nextMoments = if (ed.moments.any { it.key == key }) {
                                    ed.moments
                                } else {
                                    listOf(restored) + ed.moments
                                }
                                ed.copy(
                                    moments = nextMoments,
                                    hiddenCount = (ed.hiddenCount - 1).coerceAtLeast(0),
                                )
                            }
                        }
                        cur.copy(
                            edition = nextEdition,
                            undoBanner = null,
                            undoing = false,
                        )
                    }
                    showToast(strings(R.string.pulse_toast_undone), false)
                } else {
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_err_feedback,
                    )
                    _state.update { it.copy(undoing = false, errorRes = errRes) }
                    showToast(strings(errRes), true)
                }
            }
        }
    }

    fun savePreferences(
        focusPrompt: String,
        mutedTopics: List<String>,
        autoNightlyEnabled: Boolean,
        localMorningHour: Int,
        timezone: String = ZoneId.systemDefault().id.ifBlank { "UTC" },
        onSaved: () -> Unit = {},
    ) {
        if (!isNativeCoreActive()) return
        if (!isOnline() && !isDemoMode()) {
            _state.update { it.copy(prefsErrorRes = R.string.pulse_offline_title) }
            return
        }
        val trimmedFocus = focusPrompt.trim()
        if (PersonalPulseValidation.countCodePoints(trimmedFocus) > PersonalPulseValidation.FOCUS_PROMPT_MAX_CODE_POINTS) {
            _state.update { it.copy(prefsErrorRes = R.string.pulse_prefs_focus_too_long) }
            return
        }
        val cleanMuted = PersonalPulseValidation.normalizeMutedTopics(mutedTopics)
        val clampedHour = PersonalPulseValidation.clampMorningHour(localMorningHour)
        val cleanTz = timezone.trim().ifEmpty { "UTC" }

        val epoch = hostEpoch.get()
        val gen = prefsGen.incrementAndGet()
        _state.update { it.copy(savingPreferences = true, prefsErrorRes = null) }

        val payload = buildJsonObject {
            put("focus_prompt", trimmedFocus)
            put("muted_topics", buildJsonArray { cleanMuted.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
            put("auto_nightly_enabled", autoNightlyEnabled)
            put("local_morning_hour", clampedHour)
            put("timezone", cleanTz)
        }

        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pulse.preferences.update", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulsePreferencesDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || prefsGen.get() != gen) return@withContext
                if (resp.ok && decoded != null) {
                    _state.update { cur ->
                        cur.copy(
                            curation = decoded.curation,
                            savingPreferences = false,
                            prefsErrorRes = null,
                        )
                    }
                    showToast(strings(R.string.pulse_prefs_saved_toast), false)
                    onSaved()
                } else {
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_err_prefs,
                    )
                    _state.update { cur ->
                        cur.copy(
                            savingPreferences = false,
                            prefsErrorRes = errRes,
                        )
                    }
                }
            }
        }
    }

    fun captureIdea(
        title: String,
        summary: String,
        onSaved: () -> Unit = {},
    ) {
        if (!isNativeCoreActive()) return
        if (!isOnline() && !isDemoMode()) {
            _state.update { it.copy(ideaErrorRes = R.string.pulse_idea_offline_hint) }
            return
        }
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) {
            _state.update { it.copy(ideaErrorRes = R.string.pulse_idea_title_required) }
            return
        }
        if (PersonalPulseValidation.countCodePoints(cleanTitle) > PersonalPulseValidation.IDEA_TITLE_MAX_CODE_POINTS) {
            _state.update { it.copy(ideaErrorRes = R.string.pulse_idea_title_too_long) }
            return
        }
        val cleanSummary = summary.trim().take(PersonalPulseValidation.IDEA_SUMMARY_MAX_CODE_POINTS)

        val epoch = hostEpoch.get()
        val gen = ideaGen.incrementAndGet()
        _state.update { it.copy(savingIdea = true, ideaErrorRes = null) }

        val payload = buildJsonObject {
            put("title", cleanTitle)
            if (cleanSummary.isNotEmpty()) put("summary", cleanSummary)
        }

        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("pulse.idea.create", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulseIdeaResultDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || ideaGen.get() != gen) return@withContext
                if (resp.ok && decoded != null) {
                    _state.update { cur ->
                        val nextEdition = cur.edition?.let { ed ->
                            ed.copy(metrics = ed.metrics.copy(freshIdeas = ed.metrics.freshIdeas + 1))
                        }
                        cur.copy(
                            edition = nextEdition,
                            savingIdea = false,
                            ideaErrorRes = null,
                        )
                    }
                    showToast(strings(R.string.pulse_idea_saved_toast), false)
                    onSaved()
                } else {
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_err_idea,
                    )
                    _state.update { cur ->
                        cur.copy(
                            savingIdea = false,
                            ideaErrorRes = errRes,
                        )
                    }
                }
            }
        }
    }
}
