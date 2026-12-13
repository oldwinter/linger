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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

data class HelpersUiState(
    val loading: Boolean = false,
    val refreshing: Boolean = false,
    val busyAction: String? = null,
    val scope: HelpersScopeDto = HelpersScopeDto(),
    val activeDetail: HelperDetailDto? = null,
    val detailLoading: Boolean = false,
    val recommendation: HelperRecommendationDto? = null,
    val completionPreview: HelperCompletionPreviewDto? = null,
    val archiveImpact: HelperArchiveImpactDto? = null,
    val error: String? = null,
)

/**
 * Feature controller for LingerX My Helpers (mobile/corebridge helpers.* actions).
 * Keeps LingerAppViewModel thin and resets cleanly whenever the active host changes.
 */
class HelpersController(
    private val scope: CoroutineScope,
    private val currentState: () -> LingerUiState,
    private val refreshScopes: (List<String>) -> Unit,
    private val showToast: (message: String, isError: Boolean) -> Unit,
    private val strings: (Int) -> String,
    private val dispatch: (String, JsonElement?) -> ActionResponseDto = { actionType, actionPayload ->
        CoreBridge.dispatch(actionType, actionPayload)
    },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val callbackDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val _state = MutableStateFlow(HelpersUiState())
    val state: StateFlow<HelpersUiState> = _state.asStateFlow()
    private val completionPreviewRequestSeq = AtomicLong(0L)

    fun resetForHostSwitch() {
        completionPreviewRequestSeq.incrementAndGet()
        _state.value = HelpersUiState()
    }

    fun clearError() {
        _state.update { it.copy(error = null) }
    }

    fun clearPreviews() {
        completionPreviewRequestSeq.incrementAndGet()
        _state.update { it.copy(completionPreview = null, archiveImpact = null, recommendation = null, error = null) }
    }

    private fun friendlyHelperError(code: String?, message: String?): String = when (code?.trim()?.uppercase()) {
        "RUNTIME_PLACEMENT_REQUIRED", "HELPER_RUNTIME_UNAVAILABLE" ->
            strings(R.string.helpers_error_runtime_required)
        "HELPER_CREATED_INITIAL_GOAL_FAILED" ->
            strings(R.string.helpers_error_initial_goal_partial)
        "HELPER_CREATED_SETUP_FAILED" ->
            strings(R.string.helpers_error_create_setup_partial)
        "HANDOFF_PREVIEW_STALE" ->
            strings(R.string.helpers_error_handoff_stale)
        "GOAL_COMPLETED_HANDOFF_FAILED" ->
            strings(R.string.helpers_error_handoff_partial)
        "HANDOFF_COUNT_MISMATCH" ->
            strings(R.string.helpers_error_handoff_mismatch)
        else -> message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }
    }

    fun applySnapshotScope(dto: HelpersScopeDto) {
        _state.update { prev ->
            val updatedDetail = prev.activeDetail?.let { detail ->
                val freshHelper = dto.helpers.firstOrNull { it.id == detail.helper.id }
                if (freshHelper != null) {
                    val freshDrafts = dto.recoveredDrafts.filter {
                        it.helperId == freshHelper.id || (freshHelper.roomId.isNotBlank() && it.roomId == freshHelper.roomId)
                    }
                    detail.copy(
                        helper = freshHelper.copy(
                            sources = if (freshHelper.sources.isNotEmpty()) freshHelper.sources else detail.helper.sources,
                        ),
                        recoveredDrafts = freshDrafts,
                        actorAvatars = dto.actorAvatars + detail.actorAvatars,
                        offline = dto.offline,
                    )
                } else {
                    detail
                }
            }
            prev.copy(
                scope = dto,
                activeDetail = updatedDetail,
                loading = false,
                refreshing = false,
            )
        }
    }

    fun loadHelpers(refresh: Boolean = false) {
        _state.update {
            it.copy(
                loading = it.scope.helpers.isEmpty() && !refresh,
                refreshing = refresh,
                error = null,
            )
        }
        scope.launch {
            val payload = buildJsonObject {
                put("refresh", refresh)
                put("include_archived", true)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.list", payload) }
            withContext(callbackDispatcher) {
                if (resp.ok && resp.data != null) {
                    val decoded = runCatching { CoreBridgeJson.decodeFromJsonElement<HelpersScopeDto>(resp.data) }.getOrNull()
                    if (decoded != null) {
                        applySnapshotScope(decoded)
                    } else {
                        _state.update { it.copy(loading = false, refreshing = false) }
                    }
                } else {
                    _state.update {
                        it.copy(
                            loading = false,
                            refreshing = false,
                            error = resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) },
                        )
                    }
                }
            }
        }
    }

    fun loadDetail(helperId: String, refresh: Boolean = false, preserveError: Boolean = false) {
        val cleanId = helperId.trim()
        if (cleanId.isEmpty()) return
        _state.update { prev ->
            val cached = prev.scope.helpers.firstOrNull { it.id == cleanId }
            val seedDetail = if (prev.activeDetail?.helper?.id == cleanId) {
                prev.activeDetail
            } else if (cached != null) {
                HelperDetailDto(
                    helper = cached,
                    recoveredDrafts = prev.scope.recoveredDrafts.filter {
                        it.helperId == cached.id || (cached.roomId.isNotBlank() && it.roomId == cached.roomId)
                    },
                    actorAvatars = prev.scope.actorAvatars,
                    offline = prev.scope.offline,
                )
            } else {
                null
            }
            prev.copy(
                detailLoading = true,
                activeDetail = seedDetail,
                error = if (preserveError) prev.error else null,
            )
        }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", cleanId)
                put("refresh", refresh)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.detail", payload) }
            withContext(callbackDispatcher) {
                if (resp.ok && resp.data != null) {
                    val decoded = runCatching { CoreBridgeJson.decodeFromJsonElement<HelperDetailDto>(resp.data) }.getOrNull()
                    if (decoded != null) {
                        _state.update {
                            it.copy(
                                activeDetail = decoded,
                                detailLoading = false,
                                error = if (preserveError) it.error else null,
                            )
                        }
                    } else {
                        _state.update { it.copy(detailLoading = false) }
                    }
                } else {
                    _state.update {
                        it.copy(
                            detailLoading = false,
                            error = resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) },
                        )
                    }
                }
            }
        }
    }

    fun recommend(input: String, kindOverride: HelperKind? = null) {
        scope.launch {
            val payload = buildJsonObject {
                put("input", input)
                if (kindOverride != null) put("kind_override", kindOverride.wireValue)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.recommend", payload) }
            withContext(callbackDispatcher) {
                if (resp.ok && resp.data != null) {
                    val decoded = runCatching { CoreBridgeJson.decodeFromJsonElement<HelperRecommendationDto>(resp.data) }.getOrNull()
                    if (decoded != null) {
                        _state.update { it.copy(recommendation = decoded) }
                    }
                }
            }
        }
    }

    fun createHelper(
        name: String,
        kind: HelperKind,
        description: String,
        initialGoal: String = "",
        followUpAnswer: String = "",
        rule: String = "",
        enableReminder: Boolean = false,
        reminderConfirmed: Boolean = false,
        reminderCadence: String = "daily",
        reminderHour: Int? = 9,
        reminderMinute: Int? = 0,
        reminderWeekdays: List<String>? = null,
        reminderIntervalHours: Int? = null,
        reminderIntervalMinutes: Int? = null,
        reminderRunAt: String? = null,
        reminderTimezone: String? = null,
        sourceNoteTitle: String = "",
        sourceNoteContent: String = "",
        sourceHelperId: String = "",
        reusedLessons: List<String> = emptyList(),
        idempotencyKey: String? = null,
        onCreated: (HelperDto) -> Unit = {},
    ) {
        if (name.isBlank()) return
        val effectiveKey = idempotencyKey?.trim().orEmpty().ifBlank {
            "mob_hlp_${UUID.randomUUID().toString().replace("-", "").take(16)}"
        }
        _state.update { it.copy(busyAction = "create", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("name", name.trim())
                put("kind", kind.wireValue)
                put("description", description.trim())
                if (initialGoal.isNotBlank()) put("initial_goal", initialGoal.trim())
                if (followUpAnswer.isNotBlank()) put("follow_up_answer", followUpAnswer.trim())
                if (rule.isNotBlank()) put("rule", rule.trim())
                if (enableReminder && reminderConfirmed && kind == HelperKind.ONGOING) {
                    put("enable_reminder", true)
                    put("reminder_confirmed", true)
                    val cadKind = reminderCadence.trim().lowercase()
                    put("reminder_cadence", cadKind)
                    if (cadKind.isEmpty() || cadKind == "daily" || cadKind == "weekly") {
                        if (reminderHour != null) put("reminder_hour", reminderHour)
                        if (reminderMinute != null) put("reminder_minute", reminderMinute)
                    }
                    if (!reminderWeekdays.isNullOrEmpty()) {
                        put("reminder_weekdays", buildJsonArray { reminderWeekdays.forEach { add(JsonPrimitive(it)) } })
                    }
                    if (reminderIntervalHours != null) put("reminder_interval_hours", reminderIntervalHours)
                    if (reminderIntervalMinutes != null) put("reminder_interval_minutes", reminderIntervalMinutes)
                    if (!reminderRunAt.isNullOrBlank()) put("reminder_run_at", reminderRunAt.trim())
                    if (!reminderTimezone.isNullOrBlank()) put("reminder_timezone", reminderTimezone.trim())
                }
                if (sourceNoteTitle.isNotBlank()) put("source_note_title", sourceNoteTitle.trim())
                if (sourceNoteContent.isNotBlank()) put("source_note_content", sourceNoteContent.trim())
                if (sourceHelperId.isNotBlank()) put("source_helper_id", sourceHelperId.trim())
                if (reusedLessons.isNotEmpty()) {
                    put("reused_lessons", buildJsonArray { reusedLessons.forEach { add(JsonPrimitive(it)) } })
                }
                put("idempotency_key", effectiveKey)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.create", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok && resp.data is JsonObject) {
                    val created = resp.data["helper"]?.let {
                        runCatching { CoreBridgeJson.decodeFromJsonElement<HelperDto>(it) }.getOrNull()
                    }
                    refreshScopes(listOf("helpers", "rooms", "work", "library"))
                    loadHelpers(refresh = false)
                    if (created != null) {
                        onCreated(created)
                    }
                } else {
                    val err = friendlyHelperError(resp.code, resp.message)
                    _state.update { it.copy(error = err) }
                    showToast(err, true)
                    val codeUpper = resp.code?.trim()?.uppercase()
                    if (codeUpper == "HELPER_CREATED_INITIAL_GOAL_FAILED" || codeUpper == "HELPER_CREATED_SETUP_FAILED") {
                        refreshScopes(listOf("helpers", "rooms", "work", "library"))
                    }
                }
            }
        }
    }

    fun updateHelper(
        helperId: String,
        name: String? = null,
        description: String? = null,
        rule: String? = null,
        kind: HelperKind? = null,
        confirmKindChange: Boolean = false,
        onSaved: () -> Unit = {},
    ) {
        if (name == null && description == null && rule == null && kind == null) {
            onSaved()
            return
        }
        _state.update { it.copy(busyAction = "update", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                if (name != null) put("name", name.trim())
                if (description != null) put("description", description.trim())
                if (rule != null) put("rule", rule.trim())
                if (kind != null) put("kind", kind.wireValue)
                if (confirmKindChange) put("confirm_kind_change", true)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.update", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    refreshScopes(listOf("helpers", "library", "rooms"))
                    loadDetail(helperId, refresh = false)
                    loadHelpers(refresh = false)
                    onSaved()
                } else {
                    val err = friendlyHelperError(resp.code, resp.message)
                    _state.update { it.copy(error = err) }
                    showToast(err, true)
                }
            }
        }
    }

    fun addGoal(
        helperId: String,
        title: String,
        doneCriteria: String = "",
        reusedLessons: List<String> = emptyList(),
        onAdded: () -> Unit = {},
    ) {
        if (title.isBlank()) return
        _state.update { it.copy(busyAction = "add_goal", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("title", title.trim())
                if (doneCriteria.isNotBlank()) put("done_criteria", doneCriteria.trim())
                if (reusedLessons.isNotEmpty()) {
                    put("reused_lessons", buildJsonArray { reusedLessons.forEach { add(JsonPrimitive(it)) } })
                }
                put("idempotency_key", "mob_goal_${UUID.randomUUID().toString().replace("-", "").take(16)}")
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.goal.create", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    refreshScopes(listOf("helpers", "work"))
                    loadDetail(helperId, refresh = false)
                    onAdded()
                } else {
                    val err = resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }
                    showToast(err, true)
                }
            }
        }
    }

    fun loadCompletionPreview(helperId: String, goalId: String) {
        val reqSeq = completionPreviewRequestSeq.incrementAndGet()
        _state.update { it.copy(busyAction = "complete_preview", completionPreview = null, error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("goal_id", goalId)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.goal.completePreview", payload) }
            withContext(callbackDispatcher) {
                if (completionPreviewRequestSeq.get() != reqSeq) return@withContext
                _state.update { it.copy(busyAction = null) }
                if (resp.ok && resp.data != null) {
                    val decoded = runCatching { CoreBridgeJson.decodeFromJsonElement<HelperCompletionPreviewDto>(resp.data) }.getOrNull()
                    if (decoded != null) {
                        val normalized = decoded.copy(
                            helperId = decoded.helperId.ifBlank { helperId },
                            goalId = decoded.goalId.ifBlank { goalId },
                        )
                        if (normalized.helperId.trim() == helperId.trim()) {
                            _state.update {
                                it.copy(completionPreview = HelpersOrganizer.sanitizeCompletionPreview(normalized))
                            }
                        }
                    }
                } else {
                    val err = resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }
                    showToast(err, true)
                }
            }
        }
    }

    fun completeGoal(
        helperId: String,
        goalId: String,
        resolutionSummary: String,
        handoffTargetHelperId: String?,
        selectedItemIds: List<String>,
        previewToken: String = "",
        idempotencyKey: String? = null,
        onCompleted: () -> Unit = {},
    ) {
        val activePreview = _state.value.completionPreview
        if (activePreview != null &&
            activePreview.helperId.trim() == helperId.trim() &&
            activePreview.goalId.trim() == goalId.trim() &&
            !activePreview.canComplete
        ) {
            val err = strings(completionBlockedReasonRes(activePreview.blockedReason))
            _state.update { it.copy(error = err) }
            showToast(err, true)
            return
        }
        val cleanIds = selectedItemIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        if (cleanIds.isNotEmpty() && handoffTargetHelperId.isNullOrBlank()) {
            val err = strings(R.string.helpers_complete_pick_target_prompt).format(cleanIds.size)
            _state.update { it.copy(error = err) }
            showToast(err, true)
            return
        }
        val effectiveKey = idempotencyKey?.trim().orEmpty().ifBlank {
            "mob_done_${UUID.randomUUID().toString().replace("-", "").take(16)}"
        }
        _state.update { it.copy(busyAction = "complete_goal", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("goal_id", goalId)
                if (resolutionSummary.isNotBlank()) put("resolution_summary", resolutionSummary.trim())
                if (previewToken.isNotBlank()) put("preview_token", previewToken.trim())
                put("expected_handoff_count", cleanIds.size)
                if (!handoffTargetHelperId.isNullOrBlank() && cleanIds.isNotEmpty()) {
                    put("handoff_target_helper_id", handoffTargetHelperId)
                    put("selected_item_ids", buildJsonArray { cleanIds.forEach { add(JsonPrimitive(it)) } })
                }
                put("idempotency_key", effectiveKey)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.goal.complete", payload) }
            withContext(callbackDispatcher) {
                if (resp.ok) {
                    _state.update { it.copy(busyAction = null, completionPreview = null, error = null) }
                    val handedOff = ((resp.data as? JsonObject)?.get("handed_off_count") as? JsonPrimitive)?.intOrNull ?: 0
                    val msg = if (handedOff > 0) {
                        strings(R.string.helpers_complete_handoff_done_toast).format(handedOff)
                    } else {
                        strings(R.string.helpers_complete_done_toast)
                    }
                    showToast(msg, false)
                    refreshScopes(listOf("helpers", "work", "rooms"))
                    loadDetail(helperId, refresh = false)
                    onCompleted()
                } else {
                    val err = friendlyHelperError(resp.code, resp.message)
                    val codeUpper = resp.code?.trim()?.uppercase()
                    // Keep the sheet open with preview intact so user can refresh stale items
                    // or retry partial handoff failure using the same idempotency key.
                    _state.update { it.copy(busyAction = null, error = err) }
                    showToast(err, true)
                    if (codeUpper == "GOAL_COMPLETED_HANDOFF_FAILED" || codeUpper == "HANDOFF_COUNT_MISMATCH") {
                        refreshScopes(listOf("helpers", "work", "rooms"))
                        loadDetail(helperId, refresh = false, preserveError = true)
                    }
                }
            }
        }
    }

    fun configureReminder(
        helperId: String,
        routineId: String? = null,
        enabled: Boolean,
        confirmed: Boolean,
        cadenceKind: String? = null,
        hour: Int? = null,
        minute: Int? = null,
        weekdays: List<String>? = null,
        intervalHours: Int? = null,
        intervalMinutes: Int? = null,
        runAt: String? = null,
        timezone: String? = null,
        instruction: String = "",
        onDone: () -> Unit = {},
    ) {
        if (enabled && !confirmed) return
        _state.update { it.copy(busyAction = "reminder", error = null) }
        scope.launch {
            val resolvedCadence = cadenceKind?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
                ?: if (enabled && routineId.isNullOrBlank()) "daily" else null
            val payload = buildJsonObject {
                put("helper_id", helperId)
                if (!routineId.isNullOrBlank()) put("routine_id", routineId)
                put("enabled", enabled)
                put("confirmed", confirmed)
                if (resolvedCadence != null) {
                    put("cadence_kind", resolvedCadence)
                    if (resolvedCadence == "daily" || resolvedCadence == "weekly") {
                        put("hour", hour ?: 9)
                        put("minute", minute ?: 0)
                    }
                }
                if (!weekdays.isNullOrEmpty()) {
                    put("weekdays", buildJsonArray { weekdays.forEach { add(JsonPrimitive(it)) } })
                }
                if (intervalHours != null) put("interval_hours", intervalHours)
                if (intervalMinutes != null) put("interval_minutes", intervalMinutes)
                if (!runAt.isNullOrBlank()) put("run_at", runAt.trim())
                if (!timezone.isNullOrBlank()) put("timezone", timezone.trim())
                if (instruction.isNotBlank()) put("instruction", instruction.trim())
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.reminder.configure", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    refreshScopes(listOf("helpers", "work"))
                    loadDetail(helperId, refresh = false)
                    onDone()
                } else {
                    val err = resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }
                    showToast(err, true)
                }
            }
        }
    }

    fun addSource(
        helperId: String,
        title: String,
        content: String,
        citation: String = "",
        originRoomId: String = "",
        originMessageId: String = "",
        onSaved: () -> Unit = {},
    ) {
        if (content.isBlank()) return
        _state.update { it.copy(busyAction = "add_source", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("source_kind", "note")
                put("title", title.trim())
                put("content", content.trim())
                if (citation.isNotBlank()) put("citation", citation.trim())
                if (originRoomId.isNotBlank()) put("origin_room_id", originRoomId)
                if (originMessageId.isNotBlank()) put("origin_message_id", originMessageId)
                put("idempotency_key", "mob_src_${UUID.randomUUID().toString().replace("-", "").take(16)}")
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.source.add", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    refreshScopes(listOf("helpers", "library"))
                    loadDetail(helperId, refresh = false)
                    onSaved()
                } else {
                    val err = resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }
                    showToast(err, true)
                }
            }
        }
    }

    fun deleteSource(helperId: String, sourceId: String) {
        _state.update { it.copy(busyAction = "delete_source", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("source_id", sourceId)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.source.delete", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    loadDetail(helperId, refresh = false)
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun saveConversationSnippet(
        action: String, // "reuse_helper" | "create_helper"
        sourceRoomId: String,
        sourceMessageId: String,
        confirmedSummary: String,
        targetHelperId: String? = null,
        newHelperName: String = "",
        newHelperKind: HelperKind = HelperKind.REFERENCE,
        noteTitle: String = "",
        onDone: () -> Unit = {},
    ) {
        if (confirmedSummary.isBlank()) return
        _state.update { it.copy(busyAction = "save_snippet", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("confirmed", true)
                put("action", action)
                if (sourceRoomId.isNotBlank()) put("source_room_id", sourceRoomId)
                if (sourceMessageId.isNotBlank()) {
                    put("source_message_ids", buildJsonArray { add(JsonPrimitive(sourceMessageId)) })
                }
                put("confirmed_summary", confirmedSummary.trim())
                if (action == "reuse_helper" && !targetHelperId.isNullOrBlank()) {
                    put("target_helper_id", targetHelperId)
                    put("reuse_mode", "add_knowledge_note")
                    if (noteTitle.isNotBlank()) put("note_title", noteTitle.trim())
                } else {
                    put("name", newHelperName.trim())
                    put("kind", newHelperKind.wireValue)
                    if (noteTitle.isNotBlank()) put("note_title", noteTitle.trim())
                }
                put("idempotency_key", "mob_snip_${UUID.randomUUID().toString().replace("-", "").take(16)}")
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.fromConversation.commit", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    showToast(strings(R.string.helpers_save_snippet_done_toast), false)
                    refreshScopes(listOf("helpers", "rooms", "library"))
                    loadHelpers(refresh = false)
                    onDone()
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun loadArchivePreview(helperId: String) {
        _state.update { it.copy(busyAction = "archive_preview", archiveImpact = null, error = null) }
        scope.launch {
            val payload = buildJsonObject { put("helper_id", helperId) }
            val resp = withContext(ioDispatcher) { dispatch("helpers.archive.preview", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok && resp.data != null) {
                    val decoded = runCatching { CoreBridgeJson.decodeFromJsonElement<HelperArchiveImpactDto>(resp.data) }.getOrNull()
                    if (decoded != null) {
                        _state.update { it.copy(archiveImpact = decoded) }
                    }
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun archiveHelper(helperId: String, disposition: String, onArchived: () -> Unit = {}) {
        _state.update { it.copy(busyAction = "archive", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                if (disposition.isNotBlank()) put("disposition", disposition)
                put("idempotency_key", "mob_arch_${UUID.randomUUID().toString().replace("-", "").take(16)}")
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.archive", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null, archiveImpact = null) }
                if (resp.ok) {
                    val actuallyArchived = ((resp.data as? JsonObject)?.get("archived") as? JsonPrimitive)?.booleanOrNull ?: true
                    if (actuallyArchived) {
                        showToast(strings(R.string.helpers_archive_done_toast), false)
                        refreshScopes(listOf("helpers", "rooms", "work", "library"))
                        loadDetail(helperId, refresh = false)
                        loadHelpers(refresh = false)
                    }
                    onArchived()
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun restoreHelper(helperId: String, onRestored: () -> Unit = {}) {
        if (_state.value.busyAction == "restore") return
        _state.update { it.copy(busyAction = "restore", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("idempotency_key", "mob_rest_${UUID.randomUUID().toString().replace("-", "").take(16)}")
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.restore", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    showToast(strings(R.string.helpers_restore_done_toast), false)
                    refreshScopes(listOf("helpers", "rooms", "work", "library"))
                    loadDetail(helperId, refresh = false)
                    loadHelpers(refresh = false)
                    onRestored()
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun removeFromCollaboration(helperId: String, roomId: String, onRemoved: () -> Unit = {}) {
        _state.update { it.copy(busyAction = "remove_collab", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("room_id", roomId)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.removeFromCollaboration", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    showToast(strings(R.string.helpers_remove_collab_done_toast), false)
                    refreshScopes(listOf("helpers", "rooms"))
                    loadDetail(helperId, refresh = false)
                    onRemoved()
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun deleteHelper(helperId: String, confirmName: String, onDeleted: () -> Unit = {}) {
        _state.update { it.copy(busyAction = "delete", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("confirm_name", confirmName.trim())
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.delete", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    showToast(strings(R.string.helpers_delete_done_toast), false)
                    _state.update { it.copy(activeDetail = null) }
                    refreshScopes(listOf("helpers", "rooms", "work", "library"))
                    loadHelpers(refresh = false)
                    onDeleted()
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun sendMessage(helperId: String, text: String, onSent: () -> Unit = {}) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        _state.update { it.copy(busyAction = "send", error = null) }
        scope.launch {
            val payload = buildJsonObject {
                put("helper_id", helperId)
                put("text", clean)
            }
            val resp = withContext(ioDispatcher) { dispatch("helpers.sendMessage", payload) }
            withContext(callbackDispatcher) {
                _state.update { it.copy(busyAction = null) }
                if (resp.ok) {
                    val queued = ((resp.data as? JsonObject)?.get("queued_offline") as? JsonPrimitive)?.booleanOrNull == true
                    if (queued) {
                        showToast(strings(R.string.helpers_detail_queued_offline_toast), false)
                    }
                    loadDetail(helperId, refresh = false)
                    onSent()
                } else {
                    showToast(resp.message.orEmpty().ifBlank { strings(R.string.helpers_error_load) }, true)
                }
            }
        }
    }

    fun dismissRecoveredDraft(draftId: String) {
        if (draftId.isBlank()) return
        scope.launch {
            val payload = buildJsonObject { put("draft_id", draftId) }
            val resp = withContext(ioDispatcher) { dispatch("helpers.draft.dismiss", payload) }
            withContext(callbackDispatcher) {
                if (resp.ok) {
                    refreshScopes(listOf("helpers"))
                    _state.value.activeDetail?.helper?.id?.let { loadDetail(it, refresh = false) }
                    loadHelpers(refresh = false)
                }
            }
        }
    }
}

fun completionBlockedReasonRes(blockedReason: String): Int = when (blockedReason.trim().lowercase()) {
    "helper_archived" -> R.string.helpers_complete_blocked_archived
    "goal_running" -> R.string.helpers_complete_blocked_running
    "decision_pending" -> R.string.helpers_complete_blocked_decision
    else -> R.string.helpers_complete_blocked_default
}
