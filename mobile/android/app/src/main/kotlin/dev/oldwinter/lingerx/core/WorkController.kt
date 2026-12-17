package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.LocalDate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/** Seam over CoreBridge so WorkController stays testable and preview-safe. */
interface WorkCoreGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonElement? = null): ActionResponseDto
}

object NativeWorkCoreGateway : WorkCoreGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        CoreBridge.dispatch(type, payload)
}

object PreviewWorkCoreGateway : WorkCoreGateway {
    override val isActive: Boolean get() = false
    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
        ActionResponseDto(ok = false, code = "NATIVE_UNAVAILABLE", message = "Offline preview mode")
}

fun workCoreGateway(nativeCoreActive: Boolean): WorkCoreGateway =
    if (nativeCoreActive) NativeWorkCoreGateway else PreviewWorkCoreGateway

/**
 * Identity scope that owns a [WorkController] instance and its unsaved Pocket draft.
 * Any host, tenant, account, actor, demo-mode, or native-core transition invalidates
 * in-flight work coroutines and suppresses cross-scope draft flushes on disposal.
 */
data class WorkIdentityScopeKey(
    val nativeCoreActive: Boolean,
    val demoMode: Boolean,
    val hostId: String?,
    val tenantId: String?,
    val accountId: String?,
    val actorId: String?,
) {
    companion object {
        fun from(
            nativeCoreActive: Boolean,
            core: CoreScopeDto?,
            currentActorId: String? = core?.currentActorId(),
        ): WorkIdentityScopeKey = WorkIdentityScopeKey(
            nativeCoreActive = nativeCoreActive,
            demoMode = core?.demoMode == true,
            hostId = core?.activeHost?.id?.takeIf { it.isNotBlank() },
            tenantId = (core?.tenantId ?: core?.activeHost?.tenantId)?.takeIf { it.isNotBlank() },
            accountId = (core?.identity?.account?.id ?: core?.activeHost?.accountId)?.takeIf { it.isNotBlank() },
            actorId = currentActorId?.takeIf { it.isNotBlank() },
        )
    }
}

/**
 * Display status for today's Pocket Note scratchpad, distinguishing quiet local
 * typing/debouncing ([DIRTY]) from an actual write in flight ([SAVING]).
 */
enum class PocketDisplaySaveStatus {
    SAVED,
    DIRTY,
    SAVING,
    SAVED_OFFLINE,
    CONFLICT,
    ERROR,
}

data class WorkUiState(
    // Issues
    val issues: List<WorkItemRecordDto> = emptyList(),
    val issuesLoading: Boolean = false,
    val issuesLoaded: Boolean = false,
    val issuesOffline: Boolean = false,
    val issuesError: String? = null,
    val issueFilter: WorkIssueFilter = WorkIssueFilter.ACTIVE,
    val issueAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val issueCreateBusy: Boolean = false,
    val issueCreateError: String? = null,
    val selectedIssueId: String? = null,
    val detail: WorkItemDetailDto? = null,
    val detailLoading: Boolean = false,
    val detailActionBusy: Boolean = false,
    val commentBusy: Boolean = false,
    val detailError: String? = null,
    val pendingArchiveUndo: WorkItemRecordDto? = null,

    // Routines
    val routines: List<RoutineRecordDto> = emptyList(),
    val routinesLoading: Boolean = false,
    val routinesLoaded: Boolean = false,
    val routinesOffline: Boolean = false,
    val routinesError: String? = null,
    val routineRoomFilter: String = "",
    val routineBusyId: String? = null,
    val routineRunBusyId: String? = null,
    internal val routineScopeToken: Long = 0L,
    internal val workScopeToken: Long = 0L,
    val routineSaveBusy: Boolean = false,
    val routineSaveError: String? = null,
    val routineEditLoading: Boolean = false,
    val routineWebhooks: List<RoutineWebhookOptionDto> = emptyList(),
    val routineWebhooksState: RoutineWebhooksLoadState = RoutineWebhooksLoadState.IDLE,
    val routineWebhooksError: String? = null,
    val routineProvisioningAlerts: List<RoutineProvisioningAlertState> = emptyList(),
    val routineRunsById: Map<String, List<RoutineRunDto>> = emptyMap(),
    val routineRunsNextCursorById: Map<String, String> = emptyMap(),
    val routineRunsHasMoreById: Map<String, Boolean> = emptyMap(),
    val routineRunsLoadingId: String? = null,
    val routineRunsLoadingMoreId: String? = null,
    val routineRunsErrorById: Map<String, String?> = emptyMap(),
    val routineRunCancelBusyId: String? = null,

    // Pocket Notes
    val pocketToday: String = LocalDate.now().toString(),
    val pocketNotes: List<PocketNoteRecordDto> = emptyList(),
    val pocketDraft: String = "",
    val pocketDirty: Boolean = false,
    val pocketExpectedUpdatedAt: String? = null,
    val pocketSaveStatus: PocketSaveStatus = PocketSaveStatus.SAVED,
    val pocketOutboxPending: Int = 0,
    val pocketServerText: String = "",
    val pocketError: String? = null,
    val pocketLoading: Boolean = false,
    val pocketLoaded: Boolean = false,
    val pocketStructureBusy: Boolean = false,
    val pocketStructuredPreview: StructuredPocketNoteDto? = null,
    val pocketSendBusy: Boolean = false,
) {
    val isRefreshing: Boolean
        get() = issuesLoading || routinesLoading || pocketLoading

    val routineProvisioningAlertState: RoutineProvisioningAlertState?
        get() = RoutineWebhookProvisioningFormatter.aggregateAlerts(routineProvisioningAlerts)

    val routineProvisioningAlert: String?
        get() = routineProvisioningAlertState?.summaryText

    val isPocketProtected: Boolean
        get() = pocketDirty ||
            pocketSaveStatus == PocketSaveStatus.SAVING ||
            pocketSaveStatus == PocketSaveStatus.SAVED_OFFLINE ||
            pocketSaveStatus == PocketSaveStatus.CONFLICT ||
            pocketSaveStatus == PocketSaveStatus.ERROR ||
            pocketOutboxPending > 0

    val pocketDisplaySaveStatus: PocketDisplaySaveStatus
        get() = when (pocketSaveStatus) {
            PocketSaveStatus.CONFLICT -> PocketDisplaySaveStatus.CONFLICT
            PocketSaveStatus.ERROR -> PocketDisplaySaveStatus.ERROR
            PocketSaveStatus.SAVING -> PocketDisplaySaveStatus.SAVING
            PocketSaveStatus.SAVED_OFFLINE -> PocketDisplaySaveStatus.SAVED_OFFLINE
            PocketSaveStatus.SAVED -> if (pocketDirty) PocketDisplaySaveStatus.DIRTY else PocketDisplaySaveStatus.SAVED
        }
}

/**
 * Screen-scoped controller for the Work tab (Issues & Tasks, Scheduled Routines,
 * and Pocket Notes with outbox durability, on-device structuring, and Send to Another Me).
 */
class WorkController(
    internal val scope: CoroutineScope,
    internal val gateway: WorkCoreGateway,
    internal val onToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    internal val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    internal val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
    private val pocketDebounceMs: Long = 650L,
    private val onActionToast: ((message: String, actionLabel: String, onAction: () -> Unit) -> Unit)? = null,
    internal val beginRoutine: () -> ActionReceipt? = { null },
    internal val strings: (Int) -> String = { "" },
    internal val routineScope: CoroutineScope = scope,
    internal val boundScopeKey: WorkIdentityScopeKey? = null,
    internal val currentScopeKeyProvider: () -> WorkIdentityScopeKey? = { boundScopeKey },
) {
    internal val _state = MutableStateFlow(WorkUiState())
    val state: StateFlow<WorkUiState> = _state.asStateFlow()

    private var pocketDebounceJob: Job? = null
    private val pocketSaveSeq = AtomicLong(0L)
    internal var previewSeq: Int = 100
    private val workScopeTokenGen = AtomicLong(0L)
    private val activeWorkJobs = ConcurrentHashMap.newKeySet<Job>()
    private val routineRunsGenerationById = ConcurrentHashMap<String, AtomicLong>()
    private val routineWebhooksLoadGen = AtomicLong(0L)

    // CoreBridge dispatch is synchronous and may finish after scope disposal or identity switch.
    // Verify the work scope token, coroutine liveness, and live identity before dispatch, after
    // dispatch, inside every atomic state update, and again on the UI thread before callbacks.
    private class WorkOperation(private val controller: WorkController) {
        private val token = controller.currentWorkScopeToken()

        fun isCurrentScope(state: WorkUiState = controller._state.value): Boolean =
            controller.scope.isActive &&
                controller.currentWorkScopeToken() == token &&
                state.workScopeToken == token &&
                controller.isSameActiveScope()

        fun launch(
            dispatcher: CoroutineDispatcher? = controller.ioDispatcher,
            block: suspend () -> Unit,
        ): Job = controller.launchTrackedWorkJob(token, dispatcher) {
            if (isCurrentScope()) block()
        }

        fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
            if (!isCurrentScope()) throw CancellationException("Work scope changed")
            val response = controller.gateway.dispatch(type, payload)
            if (!isCurrentScope()) throw CancellationException("Work scope changed")
            return response
        }

        fun update(transform: (WorkUiState) -> WorkUiState) {
            controller._state.update { if (isCurrentScope(it)) transform(it) else it }
        }

        suspend fun onMain(block: () -> Unit) {
            withContext(controller.mainDispatcher) {
                if (isCurrentScope()) block()
            }
        }
    }

    internal fun currentWorkScopeToken(): Long = workScopeTokenGen.get()

    internal fun isSameActiveScope(): Boolean =
        boundScopeKey == null || currentScopeKeyProvider() == boundScopeKey

    private fun launchTrackedWorkJob(
        token: Long,
        dispatcher: CoroutineDispatcher?,
        block: suspend () -> Unit,
    ): Job {
        val job = if (dispatcher != null) {
            scope.launch(dispatcher) { block() }
        } else {
            scope.launch { block() }
        }
        activeWorkJobs.add(job)
        job.invokeOnCompletion { activeWorkJobs.remove(job) }
        if (workScopeTokenGen.get() != token || !isSameActiveScope()) {
            job.cancel()
        }
        return job
    }

    internal fun nextRoutineWebhooksLoadGen(): Long = routineWebhooksLoadGen.incrementAndGet()

    internal fun currentRoutineWebhooksLoadGen(): Long = routineWebhooksLoadGen.get()

    internal fun nextRoutineRunsGeneration(routineId: String): Long =
        routineRunsGenerationById.computeIfAbsent(routineId) { AtomicLong(0L) }.incrementAndGet()

    internal fun currentRoutineRunsGeneration(routineId: String): Long =
        routineRunsGenerationById[routineId]?.get() ?: 0L

    internal fun clearRoutineRunsGeneration(routineId: String) {
        routineRunsGenerationById.remove(routineId)
    }

    fun refreshAll() {
        refreshIssues()
        refreshRoutines()
        refreshPocketNotes(syncOutbox = true)
    }

    internal fun resetWorkScope() {
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        pocketSaveSeq.incrementAndGet()
        val nextToken = workScopeTokenGen.incrementAndGet()
        activeWorkJobs.toList().forEach { it.cancel() }
        activeWorkJobs.clear()
        _state.update {
            it.copy(
                workScopeToken = nextToken,
                issues = emptyList(),
                issuesLoading = false,
                issuesLoaded = false,
                issuesOffline = false,
                issuesError = null,
                issueAvatars = emptyMap(),
                issueCreateBusy = false,
                issueCreateError = null,
                selectedIssueId = null,
                detail = null,
                detailLoading = false,
                detailActionBusy = false,
                commentBusy = false,
                detailError = null,
                pendingArchiveUndo = null,
                pocketNotes = emptyList(),
                pocketDraft = "",
                pocketDirty = false,
                pocketExpectedUpdatedAt = null,
                pocketSaveStatus = PocketSaveStatus.SAVED,
                pocketOutboxPending = 0,
                pocketServerText = "",
                pocketError = null,
                pocketLoading = false,
                pocketLoaded = false,
                pocketStructureBusy = false,
                pocketStructuredPreview = null,
                pocketSendBusy = false,
            )
        }
    }

    /**
     * Disposes all routine and non-routine work scopes. Only flushes an unsaved
     * debounced Pocket draft when the live active identity scope still matches
     * this controller's [boundScopeKey] (for example, navigating to another tab
     * under the same tenant/account/actor); never flushes across an account,
     * tenant, host, or actor switch.
     */
    fun dispose() {
        val pendingJob = pocketDebounceJob
        val hasPendingDraft = pendingJob != null && pendingJob.isActive
        val draftSnapshot = if (hasPendingDraft && isSameActiveScope()) _state.value else null
        val expectedTenantId = boundScopeKey?.tenantId?.trim()?.takeIf { it.isNotEmpty() }

        pendingJob?.cancel()
        pocketDebounceJob = null

        resetRoutineScope()
        resetWorkScope()

        if (draftSnapshot != null && gateway.isActive && isSameActiveScope()) {
            val payload = buildJsonObject {
                put("text", draftSnapshot.pocketDraft)
                put("force_overwrite", false)
                draftSnapshot.pocketExpectedUpdatedAt?.let { put("expected_updated_at", it) }
                if (expectedTenantId != null) put("expected_tenant_id", expectedTenantId)
            }
            CoroutineScope(ioDispatcher).launch {
                if (isSameActiveScope()) {
                    runCatching { gateway.dispatch("work.pocket.save", payload) }
                }
            }
        }
    }

    internal fun resetRoutineScope() {
        // Callers without a dedicated scope still own the shared parent.
        if (routineScope !== scope) routineScope.cancel()
        nextRoutineWebhooksLoadGen()
        routineRunsGenerationById.clear()
        _state.update {
            it.copy(
                routineScopeToken = it.routineScopeToken + 1,
                routines = emptyList(),
                routinesLoading = false,
                routinesLoaded = false,
                routinesOffline = false,
                routinesError = null,
                routineRoomFilter = "",
                routineBusyId = null,
                routineRunBusyId = null,
                routineEditLoading = false,
                routineRunCancelBusyId = null,
                routineRunsById = emptyMap(),
                routineRunsNextCursorById = emptyMap(),
                routineRunsHasMoreById = emptyMap(),
                routineRunsLoadingId = null,
                routineRunsLoadingMoreId = null,
                routineRunsErrorById = emptyMap(),
                routineSaveBusy = false,
                routineSaveError = null,
                routineProvisioningAlerts = emptyList(),
                routineWebhooks = emptyList(),
                routineWebhooksState = RoutineWebhooksLoadState.IDLE,
                routineWebhooksError = null,
            )
        }
    }

    fun onDirty(dirty: List<String>) {
        if (dirty.any { it == "work" }) {
            if (!gateway.isActive || !isSameActiveScope()) return
            refreshIssues()
            refreshRoutines()
            refreshPocketNotes(syncOutbox = false)
            _state.value.selectedIssueId?.let { openId ->
                refreshIssueDetail(openId)
            }
        }
    }

    // --- Issues ---

    fun setIssueFilter(filter: WorkIssueFilter) {
        _state.update { it.copy(issueFilter = filter) }
    }

    fun clearIssueCreateError() {
        _state.update { it.copy(issueCreateError = null) }
    }

    fun clearDetailError() {
        _state.update { it.copy(detailError = null) }
    }

    fun dismissArchiveUndo() {
        _state.update { it.copy(pendingArchiveUndo = null) }
    }

    fun refreshIssues() {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        if (!gateway.isActive) {
            op.update { it.copy(issuesLoading = false, issuesLoaded = true, issuesError = null) }
            return
        }
        op.update { it.copy(issuesLoading = true, issuesError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.listFiltered",
                buildJsonObject {
                    put("include_archived", true)
                    put("limit", 100)
                },
            )
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkItemListResultDto>(resp.data)
                }.getOrNull()
                op.update { prev ->
                    if (decoded != null) {
                        prev.copy(
                            issues = decoded.items,
                            issueAvatars = prev.issueAvatars + decoded.actorAvatars,
                            issuesOffline = decoded.offline,
                            issuesLoading = false,
                            issuesLoaded = true,
                            issuesError = null,
                        )
                    } else {
                        prev.copy(issuesLoading = false, issuesLoaded = true)
                    }
                }
            } else {
                op.update {
                    it.copy(
                        issuesLoading = false,
                        issuesLoaded = true,
                        issuesError = resp.message?.takeIf { m -> m.isNotBlank() },
                    )
                }
            }
        }
    }

    fun createIssue(
        kind: String,
        title: String,
        description: String,
        priority: String,
        assigneeActorIds: List<String>,
        originRoomId: String?,
        successToast: (Long) -> String,
        onSuccess: (WorkItemRecordDto) -> Unit = {},
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) return
        val cleanDesc = description.trim()
        val cleanOrigin = originRoomId?.trim()?.takeIf { it.isNotEmpty() }

        if (!gateway.isActive) {
            previewSeq += 1
            val created = WorkItemRecordDto(
                id = "wi_preview_$previewSeq",
                number = previewSeq.toLong(),
                kind = kind,
                title = cleanTitle,
                description = cleanDesc,
                state = "open",
                priority = priority,
                originRoomId = cleanOrigin,
                createdAt = Instant.now().toString(),
                updatedAt = Instant.now().toString(),
            )
            op.update { prev ->
                prev.copy(
                    issues = listOf(created) + prev.issues,
                    issueCreateBusy = false,
                    issueCreateError = null,
                )
            }
            if (op.isCurrentScope()) {
                onToast(successToast(created.number), false)
                onSuccess(created)
            }
            return
        }

        op.update { it.copy(issueCreateBusy = true, issueCreateError = null) }
        op.launch {
            val payload = buildJsonObject {
                put("kind", kind)
                put("title", cleanTitle)
                if (cleanDesc.isNotEmpty()) put("description", cleanDesc)
                put("priority", priority)
                if (assigneeActorIds.isNotEmpty()) {
                    put("assignee_actor_ids", buildJsonArray {
                        assigneeActorIds.forEach { add(CoreBridgeJson.encodeToJsonElement(it)) }
                    })
                }
                if (cleanOrigin != null) put("origin_room_id", cleanOrigin)
            }
            val resp = op.dispatch("work.create", payload)
            val created = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkItemMutationResultDto>(it).workItem }.getOrNull()
            }
            if (resp.ok && created != null) {
                op.update { prev ->
                    prev.copy(
                        issues = upsertWorkItem(prev.issues, created, prepend = true),
                        issueCreateBusy = false,
                        issueCreateError = null,
                    )
                }
                op.onMain {
                    onToast(successToast(created.number), false)
                    onSuccess(created)
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not create item"
                op.update { it.copy(issueCreateBusy = false, issueCreateError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun openIssueDetail(item: WorkItemRecordDto) {
        _state.update { prev ->
            prev.copy(
                selectedIssueId = item.id,
                detail = WorkItemDetailDto(
                    workItemId = item.id,
                    item = item,
                    actorAvatars = prev.issueAvatars,
                ),
                detailLoading = gateway.isActive,
                detailActionBusy = false,
                commentBusy = false,
                detailError = null,
            )
        }
        refreshIssueDetail(item.id, kindHint = item.kind)
    }

    fun closeIssueDetail() {
        _state.update {
            it.copy(
                selectedIssueId = null,
                detail = null,
                detailLoading = false,
                detailActionBusy = false,
                commentBusy = false,
                detailError = null,
            )
        }
    }

    fun refreshIssueDetail(workItemId: String, kindHint: String = "") {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val cleanId = workItemId.trim()
        if (cleanId.isEmpty() || !gateway.isActive) {
            op.update { it.copy(detailLoading = false) }
            return
        }
        op.update { it.copy(detailLoading = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.detail",
                buildJsonObject {
                    put("work_item_id", cleanId)
                    if (kindHint.isNotBlank()) put("kind", kindHint)
                },
            )
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkItemDetailDto>(resp.data)
                }.getOrNull()
                op.update { prev ->
                    if (prev.selectedIssueId != cleanId) {
                        prev
                    } else if (decoded != null) {
                        val updatedIssues = decoded.item?.let { upsertWorkItem(prev.issues, it) } ?: prev.issues
                        prev.copy(
                            issues = updatedIssues,
                            issueAvatars = prev.issueAvatars + decoded.actorAvatars,
                            detail = decoded,
                            detailLoading = false,
                            detailError = decoded.errors.firstError,
                        )
                    } else {
                        prev.copy(detailLoading = false)
                    }
                }
            } else {
                op.update { prev ->
                    if (prev.selectedIssueId != cleanId) {
                        prev
                    } else {
                        prev.copy(
                            detailLoading = false,
                            detailError = resp.message?.takeIf { it.isNotBlank() },
                        )
                    }
                }
            }
        }
    }

    fun updateIssue(
        item: WorkItemRecordDto,
        title: String,
        description: String,
        priority: String,
        successToast: String,
        onSuccess: () -> Unit = {},
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) return
        val cleanDesc = description.trim()

        if (!gateway.isActive) {
            val updated = item.copy(
                title = cleanTitle,
                description = cleanDesc,
                priority = priority,
                version = item.version + 1,
                updatedAt = Instant.now().toString(),
            )
            applyUpdatedWorkItem(op, updated)
            if (op.isCurrentScope()) {
                onToast(successToast, false)
                onSuccess()
            }
            return
        }

        op.update { it.copy(detailActionBusy = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.update",
                buildJsonObject {
                    put("work_item_id", item.id)
                    put("expected_version", item.version)
                    put("title", cleanTitle)
                    put("description", cleanDesc)
                    put("priority", priority)
                },
            )
            val updated = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkItemMutationResultDto>(it).workItem }.getOrNull()
            }
            if (resp.ok && updated != null) {
                applyUpdatedWorkItem(op, updated)
                op.update { it.copy(detailActionBusy = false) }
                op.onMain {
                    onToast(successToast, false)
                    onSuccess()
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update item"
                op.update { it.copy(detailActionBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun transitionIssue(
        item: WorkItemRecordDto,
        nextState: String,
        resolution: String? = null,
        successToast: String,
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        if (!gateway.isActive) {
            val updated = item.copy(
                state = nextState,
                resolution = resolution,
                version = item.version + 1,
                updatedAt = Instant.now().toString(),
            )
            applyUpdatedWorkItem(op, updated)
            if (op.isCurrentScope()) onToast(successToast, false)
            return
        }

        op.update { it.copy(detailActionBusy = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.transition",
                buildJsonObject {
                    put("work_item_id", item.id)
                    put("state", nextState)
                    put("expected_version", item.version)
                    if (!resolution.isNullOrBlank()) put("resolution", resolution)
                },
            )
            val updated = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkItemMutationResultDto>(it).workItem }.getOrNull()
            }
            if (resp.ok && updated != null) {
                applyUpdatedWorkItem(op, updated)
                op.update { it.copy(detailActionBusy = false) }
                if (op.isCurrentScope()) {
                    refreshIssueDetail(updated.id, kindHint = updated.kind)
                }
                op.onMain { onToast(successToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update status"
                op.update { it.copy(detailActionBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun toggleArchiveIssue(
        item: WorkItemRecordDto,
        successToast: String,
        undoLabel: String = "",
        undoSuccessToast: String = "",
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val archiving = !item.isArchived
        if (!gateway.isActive) {
            val updated = item.copy(
                archivedAt = if (archiving) Instant.now().toString() else null,
                version = item.version + 1,
                updatedAt = Instant.now().toString(),
            )
            applyUpdatedWorkItem(op, updated)
            emitArchiveFeedback(
                op = op,
                archiving = archiving,
                updated = updated,
                successToast = successToast,
                undoLabel = undoLabel,
                undoSuccessToast = undoSuccessToast,
            )
            return
        }

        op.update { it.copy(detailActionBusy = true, detailError = null) }
        op.launch {
            val action = if (archiving) "work.archive" else "work.unarchive"
            val resp = op.dispatch(
                action,
                buildJsonObject {
                    put("work_item_id", item.id)
                    put("expected_version", item.version)
                },
            )
            val updated = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkItemMutationResultDto>(it).workItem }.getOrNull()
            }
            if (resp.ok && updated != null) {
                applyUpdatedWorkItem(op, updated)
                op.update { it.copy(detailActionBusy = false) }
                op.onMain {
                    emitArchiveFeedback(
                        op = op,
                        archiving = archiving,
                        updated = updated,
                        successToast = successToast,
                        undoLabel = undoLabel,
                        undoSuccessToast = undoSuccessToast,
                    )
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update archive status"
                op.update { it.copy(detailActionBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    private fun emitArchiveFeedback(
        op: WorkOperation,
        archiving: Boolean,
        updated: WorkItemRecordDto,
        successToast: String,
        undoLabel: String,
        undoSuccessToast: String,
    ) {
        if (!op.isCurrentScope()) return
        if (!archiving) {
            op.update { it.copy(pendingArchiveUndo = null) }
            onToast(successToast, false)
            return
        }
        val actionCallback = onActionToast
        if (actionCallback != null && undoLabel.isNotBlank()) {
            op.update { it.copy(pendingArchiveUndo = null) }
            actionCallback(successToast, undoLabel) {
                if (op.isCurrentScope()) {
                    toggleArchiveIssue(
                        item = updated,
                        successToast = undoSuccessToast.ifBlank { successToast },
                    )
                }
            }
        } else if (undoLabel.isNotBlank()) {
            op.update { it.copy(pendingArchiveUndo = updated) }
        } else {
            onToast(successToast, false)
        }
    }

    fun assignIssue(
        item: WorkItemRecordDto,
        actor: ActorDto,
        successToast: String,
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        if (!gateway.isActive) {
            if (item.assignees.any { it.actor.id == actor.id }) return
            val updated = item.copy(
                assignees = item.assignees + WorkItemAssignmentDetailDto(
                    actor = ActorRefDto(
                        id = actor.id,
                        tenantId = actor.tenantId,
                        kind = actor.kind,
                        displayName = actor.displayName,
                    ),
                    assignedAt = Instant.now().toString(),
                ),
                version = item.version + 1,
            )
            applyUpdatedWorkItem(op, updated)
            if (op.isCurrentScope()) onToast(successToast, false)
            return
        }

        op.update { it.copy(detailActionBusy = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.assign",
                buildJsonObject {
                    put("work_item_id", item.id)
                    put("actor_id", actor.id)
                },
            )
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkAssignResultDto>(it) }.getOrNull()
            }
            if (resp.ok) {
                decoded?.workItem?.let { applyUpdatedWorkItem(op, it) }
                op.update { it.copy(detailActionBusy = false) }
                if (op.isCurrentScope()) {
                    refreshIssueDetail(item.id, kindHint = item.kind)
                }
                op.onMain { onToast(successToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not assign member"
                op.update { it.copy(detailActionBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun unassignIssue(
        item: WorkItemRecordDto,
        actorId: String,
        successToast: String,
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        if (!gateway.isActive) {
            val updated = item.copy(
                assignees = item.assignees.filterNot { it.actor.id == actorId },
                version = item.version + 1,
            )
            applyUpdatedWorkItem(op, updated)
            if (op.isCurrentScope()) onToast(successToast, false)
            return
        }

        op.update { it.copy(detailActionBusy = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.unassign",
                buildJsonObject {
                    put("work_item_id", item.id)
                    put("actor_id", actorId)
                },
            )
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkAssignResultDto>(it) }.getOrNull()
            }
            if (resp.ok) {
                decoded?.workItem?.let { applyUpdatedWorkItem(op, it) }
                op.update { it.copy(detailActionBusy = false) }
                if (op.isCurrentScope()) {
                    refreshIssueDetail(item.id, kindHint = item.kind)
                }
                op.onMain { onToast(successToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not remove assignee"
                op.update { it.copy(detailActionBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun addComment(
        workItemId: String,
        body: String,
        onSuccess: () -> Unit = {},
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val cleanBody = body.trim()
        if (cleanBody.isEmpty()) return

        if (!gateway.isActive) {
            previewSeq += 1
            val cm = WorkItemCommentDto(
                id = "wic_preview_$previewSeq",
                workItemId = workItemId,
                author = ActorRefDto(id = "act_me", kind = "human", displayName = "You"),
                body = cleanBody,
                version = 1L,
                createdAt = Instant.now().toString(),
                updatedAt = Instant.now().toString(),
            )
            op.update { prev ->
                val cur = prev.detail ?: return@update prev
                if (cur.workItemId != workItemId) prev else prev.copy(detail = cur.copy(comments = cur.comments + cm))
            }
            if (op.isCurrentScope()) onSuccess()
            return
        }

        op.update { it.copy(commentBusy = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.comment.create",
                buildJsonObject {
                    put("work_item_id", workItemId)
                    put("body", cleanBody)
                },
            )
            val created = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkCommentMutationResultDto>(it).comment }.getOrNull()
            }
            if (resp.ok && created != null) {
                op.update { prev ->
                    val cur = prev.detail
                    val nextDetail = if (cur != null && cur.workItemId == workItemId) {
                        cur.copy(comments = cur.comments + created)
                    } else {
                        cur
                    }
                    prev.copy(detail = nextDetail, commentBusy = false)
                }
                op.onMain { onSuccess() }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not post comment"
                op.update { it.copy(commentBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun updateComment(
        workItemId: String,
        comment: WorkItemCommentDto,
        newBody: String,
        onSuccess: () -> Unit = {},
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val cleanBody = newBody.trim()
        if (cleanBody.isEmpty()) return

        if (!gateway.isActive) {
            val edited = comment.copy(body = cleanBody, version = comment.version + 1, updatedAt = Instant.now().toString())
            replaceDetailComment(op, workItemId, edited)
            if (op.isCurrentScope()) onSuccess()
            return
        }

        op.update { it.copy(commentBusy = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.comment.update",
                buildJsonObject {
                    put("work_item_id", workItemId)
                    put("comment_id", comment.id)
                    put("body", cleanBody)
                    put("expected_version", comment.version)
                },
            )
            val updated = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkCommentMutationResultDto>(it).comment }.getOrNull()
            }
            if (resp.ok && updated != null) {
                replaceDetailComment(op, workItemId, updated)
                op.update { it.copy(commentBusy = false) }
                op.onMain { onSuccess() }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update comment"
                op.update { it.copy(commentBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun deleteComment(
        workItemId: String,
        comment: WorkItemCommentDto,
        onSuccess: () -> Unit = {},
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        if (!gateway.isActive) {
            replaceDetailComment(op, workItemId, comment.copy(deletedAt = Instant.now().toString()))
            if (op.isCurrentScope()) onSuccess()
            return
        }

        op.update { it.copy(commentBusy = true, detailError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.comment.delete",
                buildJsonObject {
                    put("work_item_id", workItemId)
                    put("comment_id", comment.id)
                    put("expected_version", comment.version)
                },
            )
            val deleted = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkCommentMutationResultDto>(it).comment }.getOrNull()
            }
            if (resp.ok) {
                replaceDetailComment(op, workItemId, deleted ?: comment.copy(deletedAt = Instant.now().toString()))
                op.update { it.copy(commentBusy = false) }
                op.onMain { onSuccess() }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not delete comment"
                op.update { it.copy(commentBusy = false, detailError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    // --- Routines ---

    fun setRoutineRoomFilter(roomId: String) {
        _state.update { it.copy(routineRoomFilter = roomId) }
    }

    fun clearRoutineError() {
        _state.update { it.copy(routinesError = null, routineSaveError = null) }
    }

    fun dismissRoutineProvisioningAlert(routineId: String? = null) {
        _state.update { prev ->
            val next = if (routineId.isNullOrBlank()) {
                emptyList()
            } else {
                RoutineWebhookProvisioningFormatter.removeRoutineAlerts(prev.routineProvisioningAlerts, routineId)
            }
            prev.copy(routineProvisioningAlerts = next)
        }
    }

    fun refreshRoutines(refresh: Boolean = false) = refreshRoutinesImpl(refresh)

    fun loadRoutineWebhooks() = loadRoutineWebhooksImpl()

    fun fetchRoutineForEdit(
        rt: RoutineRecordDto,
        onLoaded: (RoutineRecordDto) -> Unit,
    ) = fetchRoutineForEditImpl(rt, onLoaded)

    fun saveRoutine(
        draft: RoutineFormDraft,
        successToast: String,
        onSuccess: () -> Unit = {},
    ) = saveRoutineImpl(draft, successToast, onSuccess)

    fun toggleRoutineEnabled(
        rt: RoutineRecordDto,
        enabled: Boolean,
        successToast: String = "",
    ) = toggleRoutineEnabledImpl(rt, enabled, successToast)

    fun runRoutineNow(rt: RoutineRecordDto, triggeredToast: String) =
        runRoutineNowImpl(rt, triggeredToast)

    fun deleteRoutine(rt: RoutineRecordDto, deletedToast: String) =
        deleteRoutineImpl(rt, deletedToast)

    fun loadRoutineRuns(routineId: String, limit: Int = 20) =
        loadRoutineRunsImpl(routineId, limit)

    fun loadMoreRoutineRuns(routineId: String, limit: Int = 20) =
        loadMoreRoutineRunsImpl(routineId, limit)

    fun cancelRoutineRun(
        routineId: String,
        runId: String,
        canceledToast: String,
        acceptedToast: String,
    ) = cancelRoutineRunImpl(routineId, runId, canceledToast, acceptedToast)

    // --- Pocket Notes ---

    fun clearPocketError() {
        _state.update { it.copy(pocketError = null) }
    }

    fun refreshPocketNotes(syncOutbox: Boolean = true, reloadLatest: Boolean = false) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        if (!gateway.isActive) {
            op.update { it.copy(pocketLoading = false, pocketLoaded = true, pocketError = null) }
            return
        }
        val startSeq = pocketSaveSeq.get()
        op.update { it.copy(pocketLoading = true) }
        op.launch {
            val resp = op.dispatch(
                "work.pocket.list",
                buildJsonObject {
                    put("limit", 30)
                    put("sync_outbox", syncOutbox)
                    put("reload_latest", reloadLatest)
                },
            )
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkPocketListResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    op.update { prev ->
                        val status = WorkPocketLogic.parseSaveStatus(
                            decoded.saveState,
                            conflict = decoded.conflict,
                            queuedOffline = decoded.outboxPending > 0,
                        )
                        val queuedDraftRecovered = prev.pocketOutboxPending > 0 &&
                            status == PocketSaveStatus.SAVED && !decoded.offline &&
                            (decoded.todayText == prev.pocketDraft ||
                                decoded.items.any { it.date == prev.pocketToday && it.text == prev.pocketDraft })
                        val shouldPreserveLocal = !reloadLatest &&
                            (pocketSaveSeq.get() != startSeq ||
                                (prev.isPocketProtected && !queuedDraftRecovered && status != PocketSaveStatus.CONFLICT))
                        val nextDraft = if (shouldPreserveLocal) prev.pocketDraft else decoded.todayText
                        val nextDirty = if (shouldPreserveLocal) prev.pocketDirty else (status == PocketSaveStatus.CONFLICT || decoded.outboxPending > 0)
                        val nextExpected = if (shouldPreserveLocal) prev.pocketExpectedUpdatedAt else decoded.expectedUpdatedAt
                        val nextStatus = if (shouldPreserveLocal) prev.pocketSaveStatus else status
                        prev.copy(
                            pocketToday = decoded.today.ifBlank { prev.pocketToday },
                            pocketNotes = decoded.items,
                            pocketDraft = nextDraft,
                            pocketDirty = nextDirty,
                            pocketExpectedUpdatedAt = nextExpected,
                            pocketSaveStatus = nextStatus,
                            pocketOutboxPending = if (shouldPreserveLocal) prev.pocketOutboxPending else decoded.outboxPending,
                            pocketServerText = decoded.serverText.ifBlank { prev.pocketServerText },
                            pocketError = decoded.error.takeIf { it.isNotBlank() },
                            pocketLoading = false,
                            pocketLoaded = true,
                        )
                    }
                    return@launch
                }
            }
            op.update { prev ->
                prev.copy(
                    pocketLoading = false,
                    pocketLoaded = true,
                    pocketError = resp.message?.takeIf { it.isNotBlank() },
                )
            }
        }
    }

    fun onPocketDraftChanged(newText: String) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val seq = pocketSaveSeq.incrementAndGet()
        // Keep pocketSaveStatus out of SAVING while debouncing so the status pill shows
        // quiet "Unsaved" instead of flickering "Saving" on every keystroke.
        op.update {
            it.copy(
                pocketDraft = newText,
                pocketDirty = true,
                pocketSaveStatus = if (it.pocketSaveStatus == PocketSaveStatus.CONFLICT) {
                    PocketSaveStatus.CONFLICT
                } else {
                    PocketSaveStatus.SAVED
                },
                pocketError = null,
            )
        }
        pocketDebounceJob?.cancel()
        pocketDebounceJob = op.launch(dispatcher = null) {
            delay(pocketDebounceMs)
            if (op.isCurrentScope() && pocketSaveSeq.get() == seq) {
                executePocketSave(text = newText, seq = seq, forceOverwrite = false)
            }
        }
    }

    fun flushPocketDraft() {
        val pendingJob = pocketDebounceJob
        if (pendingJob != null && pendingJob.isActive) {
            pendingJob.cancel()
            pocketDebounceJob = null
            val op = WorkOperation(this)
            if (!op.isCurrentScope()) return
            val cur = _state.value
            executePocketSave(text = cur.pocketDraft, seq = pocketSaveSeq.get(), forceOverwrite = false)
        }
    }

    fun savePocketNow() {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        val seq = pocketSaveSeq.incrementAndGet()
        val draft = _state.value.pocketDraft
        op.update {
            it.copy(
                pocketDirty = true,
                pocketSaveStatus = PocketSaveStatus.SAVING,
                pocketError = null,
            )
        }
        executePocketSave(text = draft, seq = seq, forceOverwrite = false)
    }

    fun quickAddPocketNote(line: String) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val clean = line.trim()
        if (clean.isEmpty()) return
        val nextDraft = WorkPocketLogic.appendQuickLine(_state.value.pocketDraft, clean)
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        val seq = pocketSaveSeq.incrementAndGet()
        op.update {
            it.copy(
                pocketDraft = nextDraft,
                pocketDirty = true,
                pocketSaveStatus = PocketSaveStatus.SAVING,
                pocketError = null,
            )
        }
        executePocketSave(text = nextDraft, seq = seq, forceOverwrite = false)
    }

    fun forceOverwritePocketNote() {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        val seq = pocketSaveSeq.incrementAndGet()
        val draft = _state.value.pocketDraft
        op.update {
            it.copy(
                pocketSaveStatus = PocketSaveStatus.SAVING,
                pocketError = null,
            )
        }
        executePocketSave(text = draft, seq = seq, forceOverwrite = true)
    }

    fun reloadLatestPocketNote() {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        pocketSaveSeq.incrementAndGet()
        refreshPocketNotes(syncOutbox = false, reloadLatest = true)
    }

    private fun executePocketSave(text: String, seq: Long, forceOverwrite: Boolean) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        if (!gateway.isActive) {
            val today = _state.value.pocketToday
            val updatedNote = PocketNoteRecordDto(date = today, text = text, updatedAt = Instant.now().toString())
            op.update { prev ->
                if (pocketSaveSeq.get() != seq) {
                    prev
                } else {
                    prev.copy(
                        pocketNotes = upsertPocketNote(prev.pocketNotes, updatedNote),
                        pocketDirty = false,
                        pocketSaveStatus = PocketSaveStatus.SAVED,
                        pocketOutboxPending = 0,
                        pocketServerText = text,
                        pocketError = null,
                    )
                }
            }
            return
        }

        op.update { prev ->
            if (pocketSaveSeq.get() != seq) {
                prev
            } else {
                prev.copy(pocketSaveStatus = PocketSaveStatus.SAVING, pocketError = null)
            }
        }

        val expected = if (forceOverwrite) null else _state.value.pocketExpectedUpdatedAt
        val expectedTenantId = boundScopeKey?.tenantId?.trim()?.takeIf { it.isNotEmpty() }
        op.launch {
            val payload = buildJsonObject {
                put("text", text)
                put("force_overwrite", forceOverwrite)
                if (expected != null) put("expected_updated_at", expected)
                if (expectedTenantId != null) put("expected_tenant_id", expectedTenantId)
            }
            val resp = op.dispatch("work.pocket.save", payload)
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkPocketSaveResultDto>(it) }.getOrNull()
            }
            op.update { prev ->
                if (pocketSaveSeq.get() != seq) return@update prev
                if (resp.ok && decoded != null) {
                    val status = WorkPocketLogic.parseSaveStatus(
                        decoded.saveState,
                        conflict = decoded.conflict,
                        queuedOffline = decoded.queuedOffline,
                    )
                    val isCleanSaved = status == PocketSaveStatus.SAVED && decoded.outboxPending == 0
                    val nextNotes = if (decoded.note.date.isNotBlank()) {
                        upsertPocketNote(prev.pocketNotes, decoded.note)
                    } else {
                        prev.pocketNotes
                    }
                    prev.copy(
                        pocketNotes = nextNotes,
                        pocketDirty = !isCleanSaved,
                        pocketExpectedUpdatedAt = decoded.expectedUpdatedAt ?: prev.pocketExpectedUpdatedAt,
                        pocketSaveStatus = status,
                        pocketOutboxPending = decoded.outboxPending,
                        pocketServerText = decoded.serverText.ifBlank { prev.pocketServerText },
                        pocketError = decoded.error.takeIf { it.isNotBlank() },
                    )
                } else {
                    prev.copy(
                        pocketSaveStatus = PocketSaveStatus.ERROR,
                        pocketError = resp.message?.takeIf { it.isNotBlank() },
                    )
                }
            }
        }
    }

    fun deletePocketNote(noteDate: String, deletedToast: String) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val cleanDate = noteDate.trim()
        if (cleanDate.isEmpty()) return
        if (!gateway.isActive) {
            op.update { prev ->
                prev.copy(pocketNotes = prev.pocketNotes.filterNot { it.date == cleanDate })
            }
            if (op.isCurrentScope()) onToast(deletedToast, false)
            return
        }

        op.launch {
            val resp = op.dispatch(
                "work.pocket.delete",
                buildJsonObject { put("date", cleanDate) },
            )
            if (resp.ok) {
                op.update { prev ->
                    prev.copy(pocketNotes = prev.pocketNotes.filterNot { it.date == cleanDate })
                }
                op.onMain { onToast(deletedToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not delete note"
                op.update { it.copy(pocketError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun structurePocketDraft() {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val draft = _state.value.pocketDraft.trim()
        if (draft.isEmpty() || _state.value.pocketStructureBusy) return
        if (!gateway.isActive) {
            val structured = WorkPocketLogic.localPreviewStructure(draft)
            op.update { it.copy(pocketStructuredPreview = structured, pocketStructureBusy = false) }
            return
        }

        op.update { it.copy(pocketStructureBusy = true, pocketError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.pocket.structure",
                buildJsonObject { put("text", draft) },
            )
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<StructuredPocketNoteDto>(it) }.getOrNull()
            }
            if (resp.ok && decoded != null) {
                op.update { it.copy(pocketStructureBusy = false, pocketStructuredPreview = decoded) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not structure note"
                op.update { it.copy(pocketStructureBusy = false, pocketError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    fun dismissStructuredPreview() {
        _state.update { it.copy(pocketStructuredPreview = null) }
    }

    fun applyStructuredPreview(appliedToast: String) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val structured = _state.value.pocketStructuredPreview ?: return
        val nextText = WorkPocketLogic.applyStructuredNote(structured)
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        val seq = pocketSaveSeq.incrementAndGet()
        op.update {
            it.copy(
                pocketDraft = nextText,
                pocketDirty = true,
                pocketStructuredPreview = null,
                pocketSaveStatus = PocketSaveStatus.SAVING,
                pocketError = null,
            )
        }
        if (op.isCurrentScope()) onToast(appliedToast, false)
        executePocketSave(text = nextText, seq = seq, forceOverwrite = false)
    }

    fun sendPocketToAnotherMe(
        sentToast: String,
        onOpenRoom: (String) -> Unit,
    ) {
        val op = WorkOperation(this)
        if (!op.isCurrentScope()) return
        val text = _state.value.pocketDraft.trim()
        if (text.isEmpty() || _state.value.pocketSendBusy) return
        flushPocketDraft()
        if (!op.isCurrentScope()) return

        if (!gateway.isActive) {
            if (op.isCurrentScope()) {
                onToast(sentToast, false)
                onOpenRoom("room_scout")
            }
            return
        }

        op.update { it.copy(pocketSendBusy = true, pocketError = null) }
        op.launch {
            val resp = op.dispatch(
                "work.pocket.sendToAnotherMe",
                buildJsonObject { put("text", text) },
            )
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<PocketSendToAnotherMeResultDto>(it) }.getOrNull()
            }
            if (resp.ok && decoded != null && decoded.roomId.isNotBlank()) {
                op.update { it.copy(pocketSendBusy = false) }
                op.onMain {
                    onToast(sentToast, false)
                    onOpenRoom(decoded.roomId)
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not send to Another Me"
                op.update { it.copy(pocketSendBusy = false, pocketError = msg) }
                op.onMain { onToast(msg, true) }
            }
        }
    }

    // --- Internal List Helpers ---

    private fun applyUpdatedWorkItem(op: WorkOperation, updated: WorkItemRecordDto) {
        op.update { prev ->
            val nextDetail = prev.detail?.let { d ->
                if (d.workItemId == updated.id) d.copy(item = updated) else d
            }
            prev.copy(
                issues = upsertWorkItem(prev.issues, updated),
                detail = nextDetail,
            )
        }
    }

    private fun replaceDetailComment(op: WorkOperation, workItemId: String, updated: WorkItemCommentDto) {
        op.update { prev ->
            val cur = prev.detail ?: return@update prev
            if (cur.workItemId != workItemId) return@update prev
            val nextComments = cur.comments.map { if (it.id == updated.id) updated else it }
            prev.copy(detail = cur.copy(comments = nextComments))
        }
    }

    private fun upsertWorkItem(
        list: List<WorkItemRecordDto>,
        item: WorkItemRecordDto,
        prepend: Boolean = false,
    ): List<WorkItemRecordDto> {
        val idx = list.indexOfFirst { it.id == item.id }
        if (idx >= 0) {
            return list.toMutableList().also { it[idx] = item }
        }
        return if (prepend) listOf(item) + list else list + item
    }

    internal fun upsertRoutine(
        list: List<RoutineRecordDto>,
        item: RoutineRecordDto,
        prepend: Boolean = false,
    ): List<RoutineRecordDto> {
        val idx = list.indexOfFirst { it.id == item.id }
        if (idx >= 0) {
            return list.toMutableList().also { it[idx] = item }
        }
        return if (prepend) listOf(item) + list else list + item
    }

    internal fun upsertRoutineRun(
        list: List<RoutineRunDto>,
        run: RoutineRunDto,
    ): List<RoutineRunDto> {
        val idx = list.indexOfFirst { it.id == run.id }
        if (idx >= 0) {
            return list.toMutableList().also { it[idx] = run }
        }
        return listOf(run) + list
    }

    internal fun mergeRoutineRunsPage(
        existing: List<RoutineRunDto>,
        incoming: List<RoutineRunDto>,
    ): List<RoutineRunDto> {
        if (existing.isEmpty()) return incoming.distinctBy { it.id }
        val seen = LinkedHashSet<String>(existing.size + incoming.size)
        val merged = ArrayList<RoutineRunDto>(existing.size + incoming.size)
        existing.forEach { run ->
            if (run.id.isBlank() || seen.add(run.id)) {
                merged.add(run)
            }
        }
        incoming.forEach { run ->
            if (run.id.isBlank() || seen.add(run.id)) {
                merged.add(run)
            }
        }
        return merged
    }

    private fun upsertPocketNote(
        list: List<PocketNoteRecordDto>,
        note: PocketNoteRecordDto,
    ): List<PocketNoteRecordDto> {
        val idx = list.indexOfFirst { it.date == note.date }
        if (idx >= 0) {
            return list.toMutableList().also { it[idx] = note }
        }
        return listOf(note) + list
    }
}
