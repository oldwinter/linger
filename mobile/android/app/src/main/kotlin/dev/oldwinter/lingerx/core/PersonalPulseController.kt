package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicBoolean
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
 * In-memory deterministic demo gateway used when Android runs Demo Mode without
 * the native Go core loaded (`nativeCoreActive == false && demoMode == true`).
 */
internal class LocalDemoPersonalPulseGateway : PersonalPulseGateway {
    private val lock = Any()
    private var moments: MutableList<PersonalMomentItemDto> = mutableListOf()
    private var overflowMoments: MutableList<PersonalMomentItemDto> = mutableListOf()
    private var curation: PersonalPulseCurationDto = defaultCuration()
    private var freshIdeasCount: Int = 2
    private var lastSeenAt: String = ""
    private var ideaSeq: Int = 0

    init {
        reset()
    }

    fun reset() {
        synchronized(lock) {
            val now = Instant.now()
            moments = mutableListOf(
                PersonalMomentItemDto(
                    key = "demo_mom_goal_1",
                    category = "goal_proof",
                    kind = "checkpoint_ready",
                    title = "Release checkpoint ready to verify",
                    summary = "CoreBridge contract parity and mobile build checks passed cleanly overnight.",
                    timestamp = now.minusSeconds(20 * 60).toString(),
                    sourceLabel = "Goal progress",
                    isNew = true,
                    priorityScore = 94,
                    topicSignature = "mobile-release-checkpoint",
                ),
                PersonalMomentItemDto(
                    key = "demo_mom_meeting_2",
                    category = "reflections",
                    kind = "meeting_digest",
                    title = "Product review wrapped with two crisp UX decisions",
                    summary = "Keep 1-tap feedback calm and surface honest 30-day mute status.",
                    timestamp = now.minusSeconds(75 * 60).toString(),
                    sourceLabel = "Meeting notes",
                    isNew = true,
                    priorityScore = 86,
                    topicSignature = "product-review-ux",
                ),
                PersonalMomentItemDto(
                    key = "demo_mom_agent_3",
                    category = "agent_work",
                    kind = "work_completed",
                    title = "Another Me completed the overnight dependency check",
                    summary = "All local packages verified with zero high-severity advisories.",
                    timestamp = now.minusSeconds(3 * 3600).toString(),
                    sourceLabel = "Tasks",
                    priorityScore = 75,
                    topicSignature = "overnight-dependency-check",
                ),
                PersonalMomentItemDto(
                    key = "demo_mom_needs_4",
                    category = "needs_you",
                    kind = "goal_drift",
                    title = "Customer feedback summary is waiting for a quick pick",
                    summary = "Choose which two customer stories should lead the weekly roadmap digest.",
                    timestamp = now.minusSeconds(4 * 3600).toString(),
                    sourceLabel = "Pocket Notes",
                    priorityScore = 70,
                    topicSignature = "customer-feedback-stories",
                ),
            )
            overflowMoments = mutableListOf(
                PersonalMomentItemDto(
                    key = "demo_mom_overflow_5",
                    category = "reflections",
                    kind = "pocket_reflection",
                    title = "Note from Tuesday: revisit quiet hours copy",
                    summary = "Shorten morning schedule helper text before public rollout.",
                    timestamp = now.minusSeconds(18 * 3600).toString(),
                    sourceLabel = "Pocket Notes",
                    priorityScore = 48,
                    topicSignature = "quiet-hours-copy",
                ),
            )
            curation = defaultCuration()
            freshIdeasCount = 2
            lastSeenAt = ""
            ideaSeq = 0
        }
    }

    private fun defaultCuration() = PersonalPulseCurationDto(
        focusPrompt = "Prioritize mobile shipping blockers and customer feedback",
        mutedTopics = listOf("Daily dependency bumps", "Newsletter roundups"),
        autoNightlyEnabled = true,
        localMorningHour = 8,
        timezone = "UTC",
        updatedAt = Instant.now().minusSeconds(5 * 3600).toString(),
    )

    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
        val obj = payload?.jsonObject
        return synchronized(lock) {
            when (type) {
                "pulse.brief.get" -> {
                    val category = obj?.get("category")?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    val includeHidden = obj?.get("include_hidden")?.jsonPrimitive?.booleanOrNull ?: false
                    var hidden = 0
                    val filteredCurated = moments.filter { item ->
                        val catOk = category.isEmpty() || category == "all" || item.category == category
                        if (!catOk) return@filter false
                        val isHidden = item.muted || item.snoozedUntil.isNotBlank()
                        if (isHidden && !includeHidden) {
                            hidden++
                            false
                        } else {
                            true
                        }
                    }
                    val filteredOverflow = overflowMoments.filter { item ->
                        val catOk = category.isEmpty() || category == "all" || item.category == category
                        if (!catOk) return@filter false
                        val isHidden = item.muted || item.snoozedUntil.isNotBlank()
                        if (isHidden && !includeHidden) {
                            hidden++
                            false
                        } else {
                            true
                        }
                    }
                    val ed = PersonalMomentsEditionResponseDto(
                        editionSlot = "morning",
                        referenceDay = LocalDate.now(ZoneOffset.UTC).toString(),
                        generatedAt = Instant.now().toString(),
                        headline = "Three calm highlights from your notes, meetings, and active goals.",
                        summaryNarration = "Your mobile release checklist moved forward overnight and two reflections are ready.",
                        metrics = PersonalMomentsMetricsDto(
                            activeGoals = 3,
                            lockedContracts = 1,
                            verifiedCheckpoints = 5,
                            freshIdeas = freshIdeasCount,
                            completedWorkItems = 4,
                            activeProactiveRules = 2,
                        ),
                        highlights = listOf(
                            "Mobile gateway allowlist and Go CoreBridge checks are green.",
                            "Design sync distilled 2 UX polish notes for Today's Brief.",
                        ),
                        moments = filteredCurated,
                        overflowMoments = filteredOverflow,
                        lastSeenAt = lastSeenAt,
                        hiddenCount = hidden,
                        newCount = filteredCurated.count { it.isNew },
                        curatedCount = filteredCurated.size,
                        locale = "en",
                        synthesisMode = "deterministic",
                    )
                    ok(PersonalPulseBriefDto(edition = ed, curation = curation, curationLoaded = true, demo = true))
                }

                "pulse.brief.markSeen" -> {
                    lastSeenAt = Instant.now().toString()
                    moments = moments.map { it.copy(isNew = false) }.toMutableList()
                    ok(PersonalPulseSeenDto(lastSeenAt = lastSeenAt, demo = true))
                }

                "pulse.moment.feedback" -> {
                    val key = obj?.get("moment_key")?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    val action = obj?.get("action")?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    if (key.isEmpty() || action.isEmpty()) {
                        return@synchronized ActionResponseDto(ok = false, code = "INVALID_PAYLOAD", message = "moment_key and action are required")
                    }
                    val now = Instant.now()
                    val snoozeHours = (obj?.get("snooze_hours")?.jsonPrimitive?.intOrNull ?: 8).coerceIn(1, 168)
                    val snoozedUntil = if (action == "follow_up_later") now.plusSeconds(snoozeHours * 3600L).toString() else ""
                    val muted = action == "stay_silent"
                    val savedPocket = action == "keep_note"
                    val update: (PersonalMomentItemDto) -> PersonalMomentItemDto = { item ->
                        if (item.key != key) {
                            item
                        } else {
                            when (action) {
                                "acknowledge" -> item.copy(feedbackAction = action, muted = false, snoozedUntil = "")
                                "follow_up_later" -> item.copy(feedbackAction = action, muted = false, snoozedUntil = snoozedUntil)
                                "stay_silent" -> item.copy(feedbackAction = action, muted = true, snoozedUntil = "")
                                else -> item.copy(feedbackAction = action)
                            }
                        }
                    }
                    moments = moments.map(update).toMutableList()
                    overflowMoments = overflowMoments.map(update).toMutableList()
                    ok(
                        PersonalPulseFeedbackResultDto(
                            result = PersonalMomentFeedbackResponseDto(
                                momentKey = key,
                                action = action,
                                recordedClue = action == "follow_up_later" || action == "stay_silent" || action == "tell_sooner",
                                snoozedUntil = snoozedUntil,
                                muted = muted,
                                savedToPocketNote = savedPocket,
                                updatedAt = now.toString(),
                            ),
                            demo = true,
                        ),
                    )
                }

                "pulse.preferences.get" -> ok(PersonalPulsePreferencesDto(curation = curation, demo = true))

                "pulse.preferences.update" -> {
                    val focus = obj?.get("focus_prompt")?.jsonPrimitive?.contentOrNull
                    val muted = obj?.get("muted_topics")?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull }
                    val autoNightly = obj?.get("auto_nightly_enabled")?.jsonPrimitive?.booleanOrNull
                    val morningHour = obj?.get("local_morning_hour")?.jsonPrimitive?.intOrNull
                    val tz = obj?.get("timezone")?.jsonPrimitive?.contentOrNull?.trim()
                    curation = curation.copy(
                        focusPrompt = focus?.trim() ?: curation.focusPrompt,
                        mutedTopics = muted?.let(PersonalPulseValidation::normalizeMutedTopics) ?: curation.mutedTopics,
                        autoNightlyEnabled = autoNightly ?: curation.autoNightlyEnabled,
                        localMorningHour = morningHour?.let(PersonalPulseValidation::clampMorningHour) ?: curation.localMorningHour,
                        timezone = if (!tz.isNullOrEmpty()) tz else curation.timezone,
                        updatedAt = Instant.now().toString(),
                    )
                    ok(PersonalPulsePreferencesDto(curation = curation, demo = true))
                }

                "pulse.idea.create" -> {
                    val title = obj?.get("title")?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    val summary = obj?.get("summary")?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    if (title.isEmpty()) {
                        return@synchronized ActionResponseDto(ok = false, code = "INVALID_PAYLOAD", message = "title is required")
                    }
                    ideaSeq++
                    freshIdeasCount++
                    val nowStr = Instant.now().toString()
                    ok(
                        PersonalPulseIdeaResultDto(
                            idea = PersonalIdeaDto(
                                id = "idea_local_demo_$ideaSeq",
                                tenantId = "ten_demo",
                                ownerActorId = "act_demo",
                                originKind = "manual",
                                status = "fresh",
                                title = title,
                                summary = summary,
                                confidence = 80,
                                suggestionCategory = "manual",
                                createdAt = nowStr,
                                updatedAt = nowStr,
                            ),
                            demo = true,
                        ),
                    )
                }

                else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
            }
        }
    }

    private inline fun <reified T> ok(value: T) =
        ActionResponseDto(ok = true, data = CoreBridgeJson.encodeToJsonElement(value))
}

/**
 * Controller for Personal Pulse v2 "Today's Brief" on Android:
 * - Loads Moments edition + Brief Preferences (with explicit curation_loaded tracking)
 * - Handles 1-tap feedback actions with committed Undo for Snooze 8h and honest 30-day mute notices
 * - Serializes per-moment mutations and reconciles failures per item without reviving unrelated cards
 * - Handles Brief Preferences updates without overwriting unloaded settings or server timezone
 * - Handles Quick Idea Capture with exact Unicode scalar validation and re-entrancy guards
 * - Runs bounded, cancellable refresh=false polling while generating == true on a visible screen
 * - Works seamlessly in coreless Android Demo Mode via [LocalDemoPersonalPulseGateway]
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
    private val generatingPollIntervalMs: Long = DEFAULT_GENERATING_POLL_INTERVAL_MS,
    private val maxGeneratingPolls: Int = DEFAULT_MAX_GENERATING_POLLS,
) {
    private val _state = MutableStateFlow(PersonalPulseUiState())
    val state: StateFlow<PersonalPulseUiState> = _state.asStateFlow()

    private val localDemoGateway = LocalDemoPersonalPulseGateway()

    private val hostEpoch = AtomicLong(0L)
    private val briefGen = AtomicLong(0L)
    private val briefRequestSeq = AtomicLong(0L)
    private val manualRefreshTokenSeq = AtomicLong(0L)
    private val activeManualRefreshToken = AtomicLong(0L)
    private val generatingPollTokenSeq = AtomicLong(0L)
    private val activeGeneratingPollToken = AtomicLong(0L)
    private val prefsGen = AtomicLong(0L)
    private val ideaGen = AtomicLong(0L)
    private val bannerTokenSeq = AtomicLong(0L)
    private val screenVisible = AtomicBoolean(false)
    private val manualRefreshInFlight = AtomicBoolean(false)
    private val mutationLock = Any()
    private val inFlightMomentKeys = HashSet<String>()
    private val pendingHiddenMomentKeys = HashSet<String>()
    private val committedHiddenAfterSeq = HashMap<String, Long>()
    private var latestServerEdition: PersonalMomentsEditionResponseDto? = null
    private var latestServerEditionSeq: Long = 0L
    private var generatingPollJob: Job? = null

    private fun isStaleWorkspaceCode(code: String?): Boolean =
        code?.equals("WORKSPACE_CHANGED", ignoreCase = true) == true ||
            code?.equals("STALE_SCOPE", ignoreCase = true) == true

    private fun isDifferentEditionDate(lhs: String, rhs: String): Boolean =
        lhs.isNotBlank() && rhs.isNotBlank() && lhs != rhs

    private fun activeGateway(): PersonalPulseGateway? = when {
        isNativeCoreActive() -> gateway
        isDemoMode() -> localDemoGateway
        else -> null
    }

    fun reset() {
        val nextEpoch = hostEpoch.incrementAndGet()
        briefGen.incrementAndGet()
        briefRequestSeq.incrementAndGet()
        activeManualRefreshToken.set(0L)
        prefsGen.incrementAndGet()
        ideaGen.incrementAndGet()
        manualRefreshInFlight.set(false)
        cancelGeneratingPoll()
        synchronized(mutationLock) {
            inFlightMomentKeys.clear()
            pendingHiddenMomentKeys.clear()
            committedHiddenAfterSeq.clear()
            latestServerEdition = null
            latestServerEditionSeq = 0L
        }
        localDemoGateway.reset()
        _state.value = PersonalPulseUiState(hostEpoch = nextEpoch)
    }

    fun setScreenVisible(visible: Boolean) {
        val changed = screenVisible.getAndSet(visible) != visible
        if (!visible) {
            cancelGeneratingPoll()
        } else if ((changed || !_state.value.generatingPollExhausted) && _state.value.edition?.generating == true) {
            startGeneratingPollIfNeeded(hostEpoch.get())
        }
    }

    fun selectCategory(category: PersonalPulseCategoryFilter) {
        if (_state.value.category == category && _state.value.loaded) return
        cancelGeneratingPoll()
        briefGen.incrementAndGet()
        val projectedForCategory: PersonalMomentsEditionResponseDto? = synchronized(mutationLock) {
            latestServerEdition?.let { raw ->
                projectVisibleEditionLocked(raw, latestServerEditionSeq, category)
            }
        }
        _state.update { cur ->
            cur.copy(
                category = category,
                edition = projectedForCategory ?: cur.edition,
                generatingPollExhausted = false,
                errorRes = null,
            )
        }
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
        val activeGw = activeGateway() ?: return
        if (!isOnline() && !isDemoMode()) {
            cancelGeneratingPoll()
            // R6 P3: Preserve activeManualRefreshToken / manualRefreshInFlight / isRefreshing
            // across offline category switches until the in-flight manual refresh finishes or reset() runs.
            _state.update { cur ->
                cur.copy(
                    loading = false,
                    generatingPollingActive = false,
                    generatingPollExhausted = false,
                    loaded = true,
                    offline = true,
                    category = category,
                    errorRes = null,
                )
            }
            return
        }

        // P2-4 & P2-5: Keep manual refresh ownership independent of category loads,
        // coalesce rapid manual taps synchronously before dispatch, block only while
        // bounded generating polling is actively running, and downgrade retries while
        // edition.generating == true to non-forcing refresh=false status checks.
        val wireRefresh: Boolean
        var manualToken: Long? = null
        if (refresh) {
            if (_state.value.generatingPollingActive || !manualRefreshInFlight.compareAndSet(false, true)) {
                return
            }
            val token = manualRefreshTokenSeq.incrementAndGet()
            activeManualRefreshToken.set(token)
            manualToken = token
            wireRefresh = _state.value.edition?.generating != true
        } else {
            wireRefresh = false
        }

        val epoch = hostEpoch.get()
        val gen = briefGen.incrementAndGet()
        val requestSeq = briefRequestSeq.incrementAndGet()
        _state.update { cur ->
            cur.copy(
                loading = true,
                isRefreshing = if (manualToken != null) true else cur.isRefreshing,
                generatingPollExhausted = if (manualToken != null) false else cur.generatingPollExhausted,
                offline = false,
                category = category,
                errorRes = null,
            )
        }

        val payload = buildBriefPayload(category = category, refresh = wireRefresh)

        scope.launch(ioDispatcher) {
            val resp = activeGw.dispatch("pulse.brief.get", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulseBriefDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (
                    manualToken != null &&
                    hostEpoch.get() == epoch &&
                    activeManualRefreshToken.compareAndSet(manualToken, 0L)
                ) {
                    manualRefreshInFlight.set(false)
                    _state.update { it.copy(isRefreshing = false) }
                }
                if (hostEpoch.get() != epoch || briefGen.get() != gen) return@withContext
                applyBriefResponse(
                    resp = resp,
                    decoded = decoded,
                    epoch = epoch,
                    requestSeq = requestSeq,
                    activeGw = activeGw,
                    silent = false,
                    allowStartGeneratingPoll = true,
                )
            }
        }
    }

    fun reloadPreferences() {
        val activeGw = activeGateway() ?: return
        if (!isOnline() && !isDemoMode()) {
            _state.update {
                it.copy(
                    curationLoading = false,
                    curationLoadErrorRes = R.string.pulse_offline_title,
                )
            }
            return
        }
        if (_state.value.curationLoading) return

        val epoch = hostEpoch.get()
        val gen = prefsGen.incrementAndGet()
        _state.update { it.copy(curationLoading = true, curationLoadErrorRes = null, prefsErrorRes = null) }

        scope.launch(ioDispatcher) {
            val resp = activeGw.dispatch("pulse.preferences.get", null)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulsePreferencesDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || prefsGen.get() != gen) return@withContext
                if (resp.ok && decoded != null) {
                    _state.update { cur ->
                        cur.copy(
                            curation = decoded.curation,
                            curationLoaded = true,
                            curationLoading = false,
                            curationLoadErrorRes = null,
                            prefsErrorRes = null,
                        )
                    }
                } else if (isStaleWorkspaceCode(resp.code)) {
                    _state.update { it.copy(curationLoading = false) }
                } else {
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_prefs_load_failed,
                    )
                    _state.update { cur ->
                        cur.copy(
                            curationLoading = false,
                            curationLoadErrorRes = errRes,
                        )
                    }
                }
            }
        }
    }

    private fun buildBriefPayload(category: PersonalPulseCategoryFilter, refresh: Boolean): JsonElement {
        val tzOffsetMinutes = TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000
        val locale = localeProvider().trim()
        return buildJsonObject {
            put("category", category.wireValue)
            put("refresh", refresh)
            put("tz_offset_minutes", tzOffsetMinutes)
            if (locale.isNotEmpty()) put("locale", locale)
        }
    }

    private fun applyBriefResponse(
        resp: ActionResponseDto,
        decoded: PersonalPulseBriefDto?,
        epoch: Long,
        requestSeq: Long,
        activeGw: PersonalPulseGateway,
        silent: Boolean,
        allowStartGeneratingPoll: Boolean = true,
    ) {
        if (resp.ok && decoded != null) {
            val activeCategory = _state.value.category
            val reconciledEdition: PersonalMomentsEditionResponseDto? = synchronized(mutationLock) {
                if (requestSeq < latestServerEditionSeq) {
                    return@synchronized null
                }
                val prevEditionDate = latestServerEdition?.referenceDay.orEmpty()
                if (isDifferentEditionDate(prevEditionDate, decoded.edition.referenceDay)) {
                    // R7 P2: Day rollover clears all stale previous-day committed hides immediately.
                    committedHiddenAfterSeq.clear()
                } else {
                    // P2-3: Prune sequence-bound committed hides from earlier brief requests;
                    // requests initiated AFTER a hide committed are authoritative (expired 8h snoozes reappear).
                    val iter = committedHiddenAfterSeq.entries.iterator()
                    while (iter.hasNext()) {
                        if (iter.next().value < requestSeq) {
                            iter.remove()
                        }
                    }
                }
                latestServerEdition = decoded.edition
                latestServerEditionSeq = requestSeq
                projectVisibleEditionLocked(decoded.edition, requestSeq, activeCategory)
            }
            if (reconciledEdition == null) return

            val hasNew = reconciledEdition.moments.any { it.isNew }
            val incomingCurationLoaded = decoded.curation != null && (decoded.curationLoaded || decoded.demo)
            _state.update { cur ->
                // R6 P2-4 + R7 P2: Retire any cross-day Undo banner immediately on day rollover
                // (regardless of requestSeq), or on an authoritative same-day post-commit GET
                // that returns the moment in curated/overflow.
                val nextBanner = cur.undoBanner?.let { banner ->
                    val editionDateChanged = isDifferentEditionDate(banner.editionDate, decoded.edition.referenceDay)
                    val momentReturned = decoded.edition.moments.any { it.key == banner.moment.key } ||
                        decoded.edition.overflowMoments.any { it.key == banner.moment.key }
                    if (editionDateChanged || (requestSeq > banner.committedAfterSeq && momentReturned)) {
                        null
                    } else {
                        banner
                    }
                }
                cur.copy(
                    loading = false,
                    loaded = true,
                    demo = decoded.demo,
                    offline = false,
                    edition = reconciledEdition,
                    undoBanner = nextBanner,
                    generatingPollExhausted = if (reconciledEdition.generating) cur.generatingPollExhausted else false,
                    curation = if (incomingCurationLoaded) decoded.curation else cur.curation,
                    curationLoaded = incomingCurationLoaded || cur.curationLoaded,
                    curationLoadErrorRes = when {
                        incomingCurationLoaded -> null
                        cur.curationLoaded -> cur.curationLoadErrorRes
                        else -> R.string.pulse_prefs_load_failed
                    },
                    errorRes = null,
                )
            }
            if (hasNew) {
                markBriefSeenQuietly(epoch, activeGw)
            }
            if (reconciledEdition.generating) {
                if (allowStartGeneratingPoll) {
                    startGeneratingPollIfNeeded(epoch)
                }
            } else {
                cancelGeneratingPoll()
            }
            return
        }

        if (silent || isStaleWorkspaceCode(resp.code)) {
            if (!silent) {
                _state.update { it.copy(loading = false) }
            }
            return
        }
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

    /**
     * Pure projection bound strictly to [category], sequence-bound hidden keys, and
     * canonical cross-list key deduplication (`curated` then `overflow`).
     * Must be called while holding [mutationLock].
     */
    private fun projectVisibleEditionLocked(
        raw: PersonalMomentsEditionResponseDto,
        seq: Long,
        category: PersonalPulseCategoryFilter = _state.value.category,
    ): PersonalMomentsEditionResponseDto {
        val hiddenKeys = HashSet<String>(pendingHiddenMomentKeys)
        for ((key, committedSeq) in committedHiddenAfterSeq) {
            if (seq <= committedSeq) {
                hiddenKeys.add(key)
            }
        }
        val seenKeys = HashSet<String>()
        val filteredCurated = ArrayList<PersonalMomentItemDto>(raw.moments.size)
        var hiddenAdded = 0
        for (item in raw.moments) {
            if (!PersonalPulseValidation.matchesCategory(item, category)) continue
            if (item.key in hiddenKeys) {
                if (seenKeys.add(item.key)) hiddenAdded++
                continue
            }
            if (seenKeys.add(item.key)) {
                filteredCurated.add(item)
            }
        }
        val filteredOverflow = ArrayList<PersonalMomentItemDto>(raw.overflowMoments.size)
        for (item in raw.overflowMoments) {
            if (!PersonalPulseValidation.matchesCategory(item, category)) continue
            if (item.key in hiddenKeys) {
                if (seenKeys.add(item.key)) hiddenAdded++
                continue
            }
            if (seenKeys.add(item.key)) {
                filteredOverflow.add(item)
            }
        }
        val unchanged = hiddenAdded == 0 &&
            filteredCurated.size == raw.moments.size &&
            filteredOverflow.size == raw.overflowMoments.size
        if (unchanged) return raw
        return raw.copy(
            moments = filteredCurated,
            overflowMoments = filteredOverflow,
            curatedCount = filteredCurated.size,
            newCount = filteredCurated.count { it.isNew },
            hiddenCount = raw.hiddenCount + hiddenAdded,
        )
    }

    private fun startGeneratingPollIfNeeded(epoch: Long) {
        if (!screenVisible.get() || maxGeneratingPolls <= 0) return
        if (!isOnline() && !isDemoMode()) return
        if (_state.value.generatingPollingActive || generatingPollJob?.isActive == true) return
        val activeGw = activeGateway() ?: return
        val pollCategory = _state.value.category
        val pollToken = generatingPollTokenSeq.incrementAndGet()
        activeGeneratingPollToken.set(pollToken)
        _state.update { it.copy(generatingPollingActive = true, generatingPollExhausted = false) }

        val job = scope.launch(ioDispatcher) {
            var attempts = 0
            try {
                while (isActive && attempts < maxGeneratingPolls) {
                    if (generatingPollIntervalMs > 0L) {
                        delay(generatingPollIntervalMs)
                    }
                    if (!isActive || hostEpoch.get() != epoch || !screenVisible.get()) break
                    if (!isOnline() && !isDemoMode()) break
                    if (_state.value.category != pollCategory) break
                    if (_state.value.edition?.generating != true) break
                    attempts++

                    val requestSeq = briefRequestSeq.incrementAndGet()
                    val payload = buildBriefPayload(category = pollCategory, refresh = false)
                    val resp = activeGw.dispatch("pulse.brief.get", payload)
                    val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                        runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulseBriefDto>(raw) }.getOrNull()
                    }
                    var stillGenerating = false
                    withContext(mainDispatcher) {
                        if (hostEpoch.get() != epoch || !screenVisible.get() || _state.value.category != pollCategory) {
                            return@withContext
                        }
                        if (resp.ok && decoded != null) {
                            applyBriefResponse(
                                resp = resp,
                                decoded = decoded,
                                epoch = epoch,
                                requestSeq = requestSeq,
                                activeGw = activeGw,
                                silent = true,
                                allowStartGeneratingPoll = false,
                            )
                            stillGenerating = decoded.edition.generating
                        }
                    }
                    if (!stillGenerating) break
                }
            } finally {
                withContext(NonCancellable + mainDispatcher) {
                    if (activeGeneratingPollToken.compareAndSet(pollToken, 0L)) {
                        generatingPollJob = null
                        val exhausted = hostEpoch.get() == epoch &&
                            _state.value.edition?.generating == true &&
                            attempts >= maxGeneratingPolls
                        _state.update { cur ->
                            cur.copy(
                                generatingPollingActive = false,
                                generatingPollExhausted = exhausted,
                            )
                        }
                    }
                }
            }
        }
        if (job.isActive && activeGeneratingPollToken.get() == pollToken) {
            generatingPollJob = job
        }
    }

    private fun cancelGeneratingPoll() {
        activeGeneratingPollToken.set(0L)
        generatingPollJob?.cancel()
        generatingPollJob = null
        if (_state.value.generatingPollingActive) {
            _state.update { it.copy(generatingPollingActive = false) }
        }
    }

    private fun markBriefSeenQuietly(epoch: Long, activeGw: PersonalPulseGateway) {
        scope.launch(ioDispatcher) {
            if (hostEpoch.get() != epoch) return@launch
            activeGw.dispatch("pulse.brief.markSeen", null)
        }
    }

    fun submitFeedback(
        item: PersonalMomentItemDto,
        action: PersonalPulseFeedbackKind,
        fromOverflow: Boolean = false,
        expectedHostEpoch: Long? = null,
    ) {
        val activeGw = activeGateway() ?: return
        val epoch = hostEpoch.get()
        // P1-1: Validate initiating host epoch and active edition membership BEFORE
        // performing any optimistic mutation or dispatching a feedback request.
        if (expectedHostEpoch != null && expectedHostEpoch != epoch) return
        if (!isOnline() && !isDemoMode()) {
            _state.update { it.copy(offline = true) }
            showToast(strings(R.string.pulse_offline_title), true)
            return
        }
        val key = item.key.trim()
        if (key.isEmpty()) return

        val currentEdition = _state.value.edition ?: return
        val initiatingEditionDate = currentEdition.referenceDay
        val targetList = if (fromOverflow) currentEdition.overflowMoments else currentEdition.moments
        val originalIndex = targetList.indexOfFirst { it.key == key }
        if (originalIndex < 0) return

        val removesFromStream = action == PersonalPulseFeedbackKind.SNOOZE_8H ||
            action == PersonalPulseFeedbackKind.LESS_LIKE_THIS

        // Serialize per-moment mutations and record pendingHiddenMomentKeys BEFORE dispatch
        // so concurrent refresh=false polls never resurrect this card while in flight.
        val activeCategoryAtStart = _state.value.category
        val optimisticEdition: PersonalMomentsEditionResponseDto?
        val acquired = synchronized(mutationLock) {
            if (key in inFlightMomentKeys) {
                optimisticEdition = null
                false
            } else {
                inFlightMomentKeys.add(key)
                if (removesFromStream) {
                    pendingHiddenMomentKeys.add(key)
                }
                optimisticEdition = if (removesFromStream) {
                    latestServerEdition?.let { raw ->
                        projectVisibleEditionLocked(raw, latestServerEditionSeq, activeCategoryAtStart)
                    }
                } else {
                    null
                }
                true
            }
        }
        if (!acquired) return

        // Optimistically remove the card while keeping the Undo / mute banner hidden
        // until the server commits so Undo can never race ahead of the feedback POST.
        _state.update { cur ->
            cur.copy(
                edition = optimisticEdition ?: cur.edition,
                pendingFeedbackKeys = cur.pendingFeedbackKeys + key,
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
            val resp = activeGw.dispatch("pulse.moment.feedback", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulseFeedbackResultDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                val epochMatches = hostEpoch.get() == epoch
                val staleRejection = !resp.ok && isStaleWorkspaceCode(resp.code)
                val activeCategory = _state.value.category
                var committedSeqForBanner = 0L
                var currentEditionDate = ""
                var rolledOverToNewDay = false
                val projectedAfterCommitOrFailure: PersonalMomentsEditionResponseDto? = synchronized(mutationLock) {
                    if (!epochMatches) {
                        return@synchronized null
                    }
                    inFlightMomentKeys.remove(key)
                    currentEditionDate = latestServerEdition?.referenceDay?.takeIf { it.isNotBlank() }
                        ?: _state.value.edition?.referenceDay.orEmpty()
                    rolledOverToNewDay = isDifferentEditionDate(initiatingEditionDate, currentEditionDate)
                    if (!rolledOverToNewDay && removesFromStream && ((resp.ok && decoded != null) || staleRejection)) {
                        // R5 P2-3 + R6 P2-1 + R7 P2: Sequence-bind committed hides AND stale-scope
                        // suppressions only when still on the initiating edition date.
                        val currentSeq = briefRequestSeq.get()
                        val prevSeq = committedHiddenAfterSeq[key] ?: 0L
                        val boundSeq = maxOf(prevSeq, currentSeq)
                        committedHiddenAfterSeq[key] = boundSeq
                        committedSeqForBanner = boundSeq
                    }
                    pendingHiddenMomentKeys.remove(key)
                    if (!staleRejection && removesFromStream) {
                        latestServerEdition?.let { raw ->
                            projectVisibleEditionLocked(raw, latestServerEditionSeq, activeCategory)
                        }
                    } else {
                        null
                    }
                }
                if (!epochMatches) return@withContext
                if (resp.ok && decoded != null) {
                    val savedPocketConfirmed = decoded.result.savedToPocketNote
                    // R7 P2: Never arm a cross-day Undo / mute banner if the active edition
                    // already rolled over while this feedback mutation was in flight.
                    val nextBanner = if (rolledOverToNewDay) {
                        null
                    } else {
                        when (action) {
                            PersonalPulseFeedbackKind.SNOOZE_8H -> PersonalPulseUndoBanner(
                                moment = item,
                                action = action,
                                fromOverflow = fromOverflow,
                                messageRes = R.string.pulse_toast_snoozed,
                                canUndo = true,
                                token = bannerTokenSeq.incrementAndGet(),
                                committedAfterSeq = committedSeqForBanner,
                                editionDate = initiatingEditionDate,
                            )
                            // TeamHub stay_silent writes a 30-day topic suppression with no
                            // acknowledge reversal; surface an honest non-undoable notice instead.
                            PersonalPulseFeedbackKind.LESS_LIKE_THIS -> PersonalPulseUndoBanner(
                                moment = item,
                                action = action,
                                fromOverflow = fromOverflow,
                                messageRes = R.string.pulse_muted_notice_30d,
                                canUndo = false,
                                token = bannerTokenSeq.incrementAndGet(),
                                committedAfterSeq = committedSeqForBanner,
                                editionDate = initiatingEditionDate,
                            )
                            else -> null
                        }
                    }
                    _state.update { cur ->
                        val preservedBanner = cur.undoBanner?.takeUnless {
                            isDifferentEditionDate(it.editionDate, currentEditionDate)
                        }
                        cur.copy(
                            edition = projectedAfterCommitOrFailure ?: cur.edition,
                            pendingFeedbackKeys = cur.pendingFeedbackKeys - key,
                            acknowledgedKeys = if (action == PersonalPulseFeedbackKind.GOT_IT) {
                                cur.acknowledgedKeys + key
                            } else {
                                cur.acknowledgedKeys
                            },
                            savedPocketKeys = if (savedPocketConfirmed) {
                                cur.savedPocketKeys + key
                            } else {
                                cur.savedPocketKeys
                            },
                            undoBanner = nextBanner ?: preservedBanner,
                        )
                    }
                    when (action) {
                        PersonalPulseFeedbackKind.GOT_IT -> showToast(strings(R.string.pulse_toast_got_it), false)
                        PersonalPulseFeedbackKind.SAVE_TO_POCKET -> {
                            if (savedPocketConfirmed) {
                                showToast(strings(R.string.pulse_toast_saved_pocket), false)
                            } else {
                                showToast(strings(R.string.pulse_err_save_pocket), true)
                            }
                        }
                        PersonalPulseFeedbackKind.SNOOZE_8H,
                        PersonalPulseFeedbackKind.LESS_LIKE_THIS -> Unit
                    }
                } else {
                    // P2-1: Never roll back into a new workspace on WORKSPACE_CHANGED or normalized STALE_SCOPE.
                    if (staleRejection) {
                        _state.update { cur ->
                            cur.copy(pendingFeedbackKeys = cur.pendingFeedbackKeys - key)
                        }
                        return@withContext
                    }
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_err_feedback,
                    )
                    // P2-2: Re-project from latestServerEdition so an ordinary failure cleanly
                    // restores this card even when a background silent poll arrived mid-flight.
                    _state.update { cur ->
                        cur.copy(
                            edition = projectedAfterCommitOrFailure ?: cur.edition,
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
        val activeGw = activeGateway() ?: return
        val banner = _state.value.undoBanner ?: return
        // Only genuinely reversible actions (e.g. Snooze 8h) support Undo.
        if (!banner.canUndo || banner.action == PersonalPulseFeedbackKind.LESS_LIKE_THIS) return
        if (_state.value.undoing) return
        // R7 P2: Block cross-day Undo execution before dispatching acknowledge.
        val currentEditionDate = synchronized(mutationLock) { latestServerEdition?.referenceDay }
            ?.takeIf { it.isNotBlank() }
            ?: _state.value.edition?.referenceDay.orEmpty()
        if (isDifferentEditionDate(banner.editionDate, currentEditionDate)) {
            _state.update { cur ->
                if (cur.undoBanner?.token == banner.token) cur.copy(undoBanner = null) else cur
            }
            return
        }
        if (!isOnline() && !isDemoMode()) {
            showToast(strings(R.string.pulse_offline_title), true)
            return
        }

        val key = banner.moment.key
        val acquired = synchronized(mutationLock) {
            if (key in inFlightMomentKeys) {
                false
            } else {
                inFlightMomentKeys.add(key)
                true
            }
        }
        if (!acquired) return

        val epoch = hostEpoch.get()
        val bannerToken = banner.token
        _state.update {
            it.copy(
                undoing = true,
                pendingFeedbackKeys = it.pendingFeedbackKeys + key,
                errorRes = null,
            )
        }

        val payload = buildJsonObject {
            put("moment_key", key)
            put("action", PersonalPulseFeedbackKind.GOT_IT.wireValue)
            if (banner.moment.title.isNotBlank()) put("subject_title", banner.moment.title)
            if (banner.moment.topicSignature.isNotBlank()) put("topic_signature", banner.moment.topicSignature)
        }

        scope.launch(ioDispatcher) {
            val resp = activeGw.dispatch("pulse.moment.feedback", payload)
            withContext(mainDispatcher) {
                val epochMatches = hostEpoch.get() == epoch
                val activeCategory = _state.value.category
                val restored = banner.moment.copy(muted = false, snoozedUntil = "")
                val projectedAfterUndo: PersonalMomentsEditionResponseDto? = synchronized(mutationLock) {
                    if (!epochMatches) return@synchronized null
                    inFlightMomentKeys.remove(key)
                    if (!resp.ok) return@synchronized null
                    pendingHiddenMomentKeys.remove(key)
                    committedHiddenAfterSeq.remove(key)
                    val curRaw = latestServerEdition ?: return@synchronized null
                    val updatedRaw = reconcileUndoneMoment(
                        edition = curRaw,
                        snapshot = restored,
                        fromOverflow = banner.fromOverflow,
                        bannerEditionDate = banner.editionDate,
                    )
                    latestServerEdition = updatedRaw
                    projectVisibleEditionLocked(updatedRaw, latestServerEditionSeq, activeCategory)
                }
                if (!epochMatches) return@withContext
                if (resp.ok) {
                    _state.update { cur ->
                        cur.copy(
                            edition = projectedAfterUndo ?: cur.edition,
                            pendingFeedbackKeys = cur.pendingFeedbackKeys - key,
                            undoBanner = if (cur.undoBanner?.token == bannerToken) null else cur.undoBanner,
                            undoing = false,
                        )
                    }
                    showToast(strings(R.string.pulse_toast_undone), false)
                } else if (isStaleWorkspaceCode(resp.code)) {
                    _state.update {
                        it.copy(
                            pendingFeedbackKeys = it.pendingFeedbackKeys - key,
                            undoing = false,
                        )
                    }
                } else {
                    val errRes = PersonalPulseValidation.resolveSafeErrorRes(
                        rawMessage = resp.message,
                        rawCode = resp.code,
                        fallbackRes = R.string.pulse_err_feedback,
                    )
                    _state.update {
                        it.copy(
                            pendingFeedbackKeys = it.pendingFeedbackKeys - key,
                            undoing = false,
                            errorRes = errRes,
                        )
                    }
                    showToast(strings(errRes), true)
                }
            }
        }
    }

    /**
     * R6 P2-3: Reconciles an undone moment strictly against [latestServerEdition]:
     * - If the server edition already carries [snapshot.key] in EITHER curated or overflow
     *   (e.g. a silent poll moved or refreshed it), keep that single up-to-date server copy
     *   in its server-assigned list instead of inserting a duplicate stale snapshot.
     * - Only when [snapshot.key] is absent from both lists (and edition dates match), strip
     *   defensively and insert [snapshot] into its original list.
     */
    private fun reconcileUndoneMoment(
        edition: PersonalMomentsEditionResponseDto,
        snapshot: PersonalMomentItemDto,
        fromOverflow: Boolean,
        bannerEditionDate: String,
    ): PersonalMomentsEditionResponseDto {
        // R7 P2: Never mutate or insert yesterday's snapshot into a newer day's edition.
        if (isDifferentEditionDate(bannerEditionDate, edition.referenceDay)) return edition
        val key = snapshot.key
        val inCurated = edition.moments.any { it.key == key }
        val inOverflow = edition.overflowMoments.any { it.key == key }
        if (inCurated) {
            val cleanedCurated = edition.moments.map {
                if (it.key == key) it.copy(muted = false, snoozedUntil = "") else it
            }
            val dedupedOverflow = edition.overflowMoments.filterNot { it.key == key }
            return edition.copy(moments = cleanedCurated, overflowMoments = dedupedOverflow)
        }
        if (inOverflow) {
            val cleanedOverflow = edition.overflowMoments.map {
                if (it.key == key) it.copy(muted = false, snoozedUntil = "") else it
            }
            return edition.copy(overflowMoments = cleanedOverflow)
        }
        val cleanCurated = edition.moments.filterNot { it.key == key }
        val cleanOverflow = edition.overflowMoments.filterNot { it.key == key }
        if (fromOverflow) {
            val nextOverflow = ArrayList<PersonalMomentItemDto>(cleanOverflow.size + 1).apply {
                add(snapshot)
                addAll(cleanOverflow)
            }
            return edition.copy(
                moments = cleanCurated,
                overflowMoments = nextOverflow,
                hiddenCount = (edition.hiddenCount - 1).coerceAtLeast(0),
            )
        }
        val nextCurated = ArrayList<PersonalMomentItemDto>(cleanCurated.size + 1).apply {
            add(snapshot)
            addAll(cleanCurated)
        }
        return edition.copy(
            moments = nextCurated,
            overflowMoments = cleanOverflow,
            curatedCount = nextCurated.size,
            hiddenCount = (edition.hiddenCount - 1).coerceAtLeast(0),
        )
    }

    fun savePreferences(
        patch: PersonalPulsePreferencesPatch,
        onSaved: () -> Unit = {},
    ) {
        savePreferences(
            focusPrompt = patch.focusPrompt,
            mutedTopics = patch.mutedTopics,
            autoNightlyEnabled = patch.autoNightlyEnabled,
            localMorningHour = patch.localMorningHour,
            timezone = patch.timezone,
            onSaved = onSaved,
        )
    }

    fun savePreferences(
        focusPrompt: String? = null,
        mutedTopics: List<String>? = null,
        autoNightlyEnabled: Boolean? = null,
        localMorningHour: Int? = null,
        timezone: String? = null,
        onSaved: () -> Unit = {},
    ) {
        val activeGw = activeGateway() ?: return
        if (_state.value.savingPreferences) return
        if (!isOnline() && !isDemoMode()) {
            _state.update { it.copy(prefsErrorRes = R.string.pulse_offline_title) }
            return
        }
        val baseCuration = _state.value.curation
        if (!_state.value.curationLoaded || baseCuration == null) {
            _state.update { it.copy(prefsErrorRes = R.string.pulse_prefs_load_failed) }
            return
        }
        val trimmedFocus: String? = focusPrompt?.trim()
        if (trimmedFocus != null && PersonalPulseValidation.countCodePoints(trimmedFocus) > PersonalPulseValidation.FOCUS_PROMPT_MAX_CODE_POINTS) {
            _state.update { it.copy(prefsErrorRes = R.string.pulse_prefs_focus_too_long) }
            return
        }
        val cleanMuted: List<String>? = mutedTopics?.let(PersonalPulseValidation::normalizeMutedTopics)
        val clampedHour: Int? = localMorningHour?.let(PersonalPulseValidation::clampMorningHour)
        val explicitTz = timezone?.trim().orEmpty()
        val effectiveTzToSend: String? = when {
            explicitTz.isNotEmpty() && explicitTz != baseCuration.timezone -> explicitTz
            baseCuration.timezone.isBlank() -> ZoneId.systemDefault().id.ifBlank { "UTC" }
            else -> null
        }

        val epoch = hostEpoch.get()
        val gen = prefsGen.incrementAndGet()
        _state.update { it.copy(savingPreferences = true, prefsErrorRes = null) }

        val focusChanged = trimmedFocus != null && trimmedFocus != baseCuration.focusPrompt
        val mutedChanged = cleanMuted != null && cleanMuted != baseCuration.mutedTopics
        val nightlyChanged = autoNightlyEnabled != null && autoNightlyEnabled != baseCuration.autoNightlyEnabled
        val hourChanged = clampedHour != null && clampedHour != PersonalPulseValidation.clampMorningHour(baseCuration.localMorningHour)
        val anyChanged = focusChanged || mutedChanged || nightlyChanged || hourChanged || effectiveTzToSend != null

        val payload = buildJsonObject {
            if (focusChanged) {
                put("focus_prompt", trimmedFocus)
            } else if (!anyChanged) {
                put("focus_prompt", baseCuration.focusPrompt)
            }
            if (mutedChanged) {
                put("muted_topics", buildJsonArray { cleanMuted.forEach { add(JsonPrimitive(it)) } })
            }
            if (nightlyChanged) {
                put("auto_nightly_enabled", autoNightlyEnabled)
            }
            if (hourChanged) {
                put("local_morning_hour", clampedHour)
            }
            if (effectiveTzToSend != null) put("timezone", effectiveTzToSend)
        }

        scope.launch(ioDispatcher) {
            val resp = activeGw.dispatch("pulse.preferences.update", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulsePreferencesDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || prefsGen.get() != gen) return@withContext
                if (resp.ok && decoded != null) {
                    _state.update { cur ->
                        cur.copy(
                            curation = decoded.curation,
                            curationLoaded = true,
                            curationLoadErrorRes = null,
                            savingPreferences = false,
                            prefsErrorRes = null,
                        )
                    }
                    showToast(strings(R.string.pulse_prefs_saved_toast), false)
                    onSaved()
                } else if (isStaleWorkspaceCode(resp.code)) {
                    _state.update { it.copy(savingPreferences = false) }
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
        val activeGw = activeGateway() ?: return
        if (_state.value.savingIdea) return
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
        val cleanSummary = summary.trim()
        if (PersonalPulseValidation.countCodePoints(cleanSummary) > PersonalPulseValidation.IDEA_SUMMARY_MAX_CODE_POINTS) {
            _state.update { it.copy(ideaErrorRes = R.string.pulse_idea_notes_too_long) }
            return
        }

        val epoch = hostEpoch.get()
        val gen = ideaGen.incrementAndGet()
        _state.update { it.copy(savingIdea = true, ideaErrorRes = null) }

        val payload = buildJsonObject {
            put("title", cleanTitle)
            if (cleanSummary.isNotEmpty()) put("summary", cleanSummary)
        }

        scope.launch(ioDispatcher) {
            val resp = activeGw.dispatch("pulse.idea.create", payload)
            val decoded = resp.data?.takeIf { resp.ok }?.let { raw ->
                runCatching { CoreBridgeJson.decodeFromJsonElement<PersonalPulseIdeaResultDto>(raw) }.getOrNull()
            }
            withContext(mainDispatcher) {
                if (hostEpoch.get() != epoch || ideaGen.get() != gen) return@withContext
                if (resp.ok && decoded != null) {
                    synchronized(mutationLock) {
                        latestServerEdition = latestServerEdition?.let { raw ->
                            raw.copy(metrics = raw.metrics.copy(freshIdeas = raw.metrics.freshIdeas + 1))
                        }
                    }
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
                } else if (isStaleWorkspaceCode(resp.code)) {
                    _state.update { it.copy(savingIdea = false) }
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

    companion object {
        const val DEFAULT_GENERATING_POLL_INTERVAL_MS = 2_500L
        const val DEFAULT_MAX_GENERATING_POLLS = 6
    }
}
