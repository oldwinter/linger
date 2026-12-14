package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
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
import java.time.Instant
import java.time.LocalDate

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
    val routineSaveBusy: Boolean = false,
    val routineSaveError: String? = null,
    val routineRunsById: Map<String, List<RoutineRunDto>> = emptyMap(),
    val routineRunsLoadingId: String? = null,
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
    private val scope: CoroutineScope,
    private val gateway: WorkCoreGateway,
    private val onToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
    private val pocketDebounceMs: Long = 650L,
    private val onActionToast: ((message: String, actionLabel: String, onAction: () -> Unit) -> Unit)? = null,
    private val beginRoutine: () -> ActionReceipt? = { null },
) {
    private val _state = MutableStateFlow(WorkUiState())
    val state: StateFlow<WorkUiState> = _state.asStateFlow()

    private var pocketDebounceJob: Job? = null
    private var pocketSaveSeq: Long = 0L
    private var previewSeq: Int = 100

    fun refreshAll() {
        refreshIssues()
        refreshRoutines()
        refreshPocketNotes(syncOutbox = true)
    }

    fun onDirty(dirty: List<String>) {
        if (!gateway.isActive) return
        if (dirty.any { it == "work" }) {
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
        if (!gateway.isActive) {
            _state.update { it.copy(issuesLoading = false, issuesLoaded = true, issuesError = null) }
            return
        }
        _state.update { it.copy(issuesLoading = true, issuesError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                _state.update { prev ->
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
                _state.update {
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
            _state.update { prev ->
                prev.copy(
                    issues = listOf(created) + prev.issues,
                    issueCreateBusy = false,
                    issueCreateError = null,
                )
            }
            onToast(successToast(created.number), false)
            onSuccess(created)
            return
        }

        _state.update { it.copy(issueCreateBusy = true, issueCreateError = null) }
        scope.launch(ioDispatcher) {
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
            val resp = gateway.dispatch("work.create", payload)
            val created = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkItemMutationResultDto>(it).workItem }.getOrNull()
            }
            if (resp.ok && created != null) {
                _state.update { prev ->
                    prev.copy(
                        issues = upsertWorkItem(prev.issues, created, prepend = true),
                        issueCreateBusy = false,
                        issueCreateError = null,
                    )
                }
                withContext(mainDispatcher) {
                    onToast(successToast(created.number), false)
                    onSuccess(created)
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not create item"
                _state.update { it.copy(issueCreateBusy = false, issueCreateError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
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
        val cleanId = workItemId.trim()
        if (cleanId.isEmpty() || !gateway.isActive) {
            _state.update { it.copy(detailLoading = false) }
            return
        }
        _state.update { it.copy(detailLoading = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                _state.update { prev ->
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
                _state.update { prev ->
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
            applyUpdatedWorkItem(updated)
            onToast(successToast, false)
            onSuccess()
            return
        }

        _state.update { it.copy(detailActionBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                applyUpdatedWorkItem(updated)
                _state.update { it.copy(detailActionBusy = false) }
                withContext(mainDispatcher) {
                    onToast(successToast, false)
                    onSuccess()
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update item"
                _state.update { it.copy(detailActionBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun transitionIssue(
        item: WorkItemRecordDto,
        nextState: String,
        resolution: String? = null,
        successToast: String,
    ) {
        if (!gateway.isActive) {
            val updated = item.copy(
                state = nextState,
                resolution = resolution,
                version = item.version + 1,
                updatedAt = Instant.now().toString(),
            )
            applyUpdatedWorkItem(updated)
            onToast(successToast, false)
            return
        }

        _state.update { it.copy(detailActionBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                applyUpdatedWorkItem(updated)
                _state.update { it.copy(detailActionBusy = false) }
                refreshIssueDetail(updated.id, kindHint = updated.kind)
                withContext(mainDispatcher) { onToast(successToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update status"
                _state.update { it.copy(detailActionBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun toggleArchiveIssue(
        item: WorkItemRecordDto,
        successToast: String,
        undoLabel: String = "",
        undoSuccessToast: String = "",
    ) {
        val archiving = !item.isArchived
        if (!gateway.isActive) {
            val updated = item.copy(
                archivedAt = if (archiving) Instant.now().toString() else null,
                version = item.version + 1,
                updatedAt = Instant.now().toString(),
            )
            applyUpdatedWorkItem(updated)
            emitArchiveFeedback(
                archiving = archiving,
                updated = updated,
                successToast = successToast,
                undoLabel = undoLabel,
                undoSuccessToast = undoSuccessToast,
            )
            return
        }

        _state.update { it.copy(detailActionBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val action = if (archiving) "work.archive" else "work.unarchive"
            val resp = gateway.dispatch(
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
                applyUpdatedWorkItem(updated)
                _state.update { it.copy(detailActionBusy = false) }
                withContext(mainDispatcher) {
                    emitArchiveFeedback(
                        archiving = archiving,
                        updated = updated,
                        successToast = successToast,
                        undoLabel = undoLabel,
                        undoSuccessToast = undoSuccessToast,
                    )
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update archive status"
                _state.update { it.copy(detailActionBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    private fun emitArchiveFeedback(
        archiving: Boolean,
        updated: WorkItemRecordDto,
        successToast: String,
        undoLabel: String,
        undoSuccessToast: String,
    ) {
        if (!archiving) {
            _state.update { it.copy(pendingArchiveUndo = null) }
            onToast(successToast, false)
            return
        }
        val actionCallback = onActionToast
        if (actionCallback != null && undoLabel.isNotBlank()) {
            _state.update { it.copy(pendingArchiveUndo = null) }
            actionCallback(successToast, undoLabel) {
                toggleArchiveIssue(
                    item = updated,
                    successToast = undoSuccessToast.ifBlank { successToast },
                )
            }
        } else if (undoLabel.isNotBlank()) {
            _state.update { it.copy(pendingArchiveUndo = updated) }
        } else {
            onToast(successToast, false)
        }
    }

    fun assignIssue(
        item: WorkItemRecordDto,
        actor: ActorDto,
        successToast: String,
    ) {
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
            applyUpdatedWorkItem(updated)
            onToast(successToast, false)
            return
        }

        _state.update { it.copy(detailActionBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                decoded?.workItem?.let { applyUpdatedWorkItem(it) }
                _state.update { it.copy(detailActionBusy = false) }
                refreshIssueDetail(item.id, kindHint = item.kind)
                withContext(mainDispatcher) { onToast(successToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not assign member"
                _state.update { it.copy(detailActionBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun unassignIssue(
        item: WorkItemRecordDto,
        actorId: String,
        successToast: String,
    ) {
        if (!gateway.isActive) {
            val updated = item.copy(
                assignees = item.assignees.filterNot { it.actor.id == actorId },
                version = item.version + 1,
            )
            applyUpdatedWorkItem(updated)
            onToast(successToast, false)
            return
        }

        _state.update { it.copy(detailActionBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                decoded?.workItem?.let { applyUpdatedWorkItem(it) }
                _state.update { it.copy(detailActionBusy = false) }
                refreshIssueDetail(item.id, kindHint = item.kind)
                withContext(mainDispatcher) { onToast(successToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not remove assignee"
                _state.update { it.copy(detailActionBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun addComment(
        workItemId: String,
        body: String,
        onSuccess: () -> Unit = {},
    ) {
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
            _state.update { prev ->
                val cur = prev.detail ?: return@update prev
                if (cur.workItemId != workItemId) prev else prev.copy(detail = cur.copy(comments = cur.comments + cm))
            }
            onSuccess()
            return
        }

        _state.update { it.copy(commentBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                _state.update { prev ->
                    val cur = prev.detail
                    val nextDetail = if (cur != null && cur.workItemId == workItemId) {
                        cur.copy(comments = cur.comments + created)
                    } else {
                        cur
                    }
                    prev.copy(detail = nextDetail, commentBusy = false)
                }
                withContext(mainDispatcher) { onSuccess() }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not post comment"
                _state.update { it.copy(commentBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun updateComment(
        workItemId: String,
        comment: WorkItemCommentDto,
        newBody: String,
        onSuccess: () -> Unit = {},
    ) {
        val cleanBody = newBody.trim()
        if (cleanBody.isEmpty()) return

        if (!gateway.isActive) {
            val edited = comment.copy(body = cleanBody, version = comment.version + 1, updatedAt = Instant.now().toString())
            replaceDetailComment(workItemId, edited)
            onSuccess()
            return
        }

        _state.update { it.copy(commentBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                replaceDetailComment(workItemId, updated)
                _state.update { it.copy(commentBusy = false) }
                withContext(mainDispatcher) { onSuccess() }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update comment"
                _state.update { it.copy(commentBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun deleteComment(
        workItemId: String,
        comment: WorkItemCommentDto,
        onSuccess: () -> Unit = {},
    ) {
        if (!gateway.isActive) {
            replaceDetailComment(workItemId, comment.copy(deletedAt = Instant.now().toString()))
            onSuccess()
            return
        }

        _state.update { it.copy(commentBusy = true, detailError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                replaceDetailComment(workItemId, deleted ?: comment.copy(deletedAt = Instant.now().toString()))
                _state.update { it.copy(commentBusy = false) }
                withContext(mainDispatcher) { onSuccess() }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not delete comment"
                _state.update { it.copy(commentBusy = false, detailError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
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

    fun refreshRoutines(refresh: Boolean = false) {
        if (!gateway.isActive) {
            _state.update { it.copy(routinesLoading = false, routinesLoaded = true, routinesError = null) }
            return
        }
        _state.update { it.copy(routinesLoading = true, routinesError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch("work.routine.list", buildJsonObject { if (refresh) put("refresh", true) })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkRoutineListResultDto>(resp.data)
                }.getOrNull()
                _state.update { prev ->
                    if (decoded != null) {
                        prev.copy(
                            routines = decoded.items,
                            routinesOffline = decoded.offline,
                            routinesLoading = false,
                            routinesLoaded = true,
                            routinesError = null,
                        )
                    } else {
                        prev.copy(routinesLoading = false, routinesLoaded = true)
                    }
                }
            } else {
                _state.update {
                    it.copy(
                        routinesLoading = false,
                        routinesLoaded = true,
                        routinesError = resp.message?.takeIf { m -> m.isNotBlank() },
                    )
                }
            }
        }
    }

    fun saveRoutine(
        draft: RoutineFormDraft,
        successToast: String,
        onSuccess: () -> Unit = {},
    ) {
        if (_state.value.routineSaveBusy) return
        if (RoutineCadenceCodec.validateForm(draft) != null) return
        val cadence = RoutineCadenceCodec.buildCadence(draft) ?: return
        val cleanName = draft.name.trim()
        val cleanInstr = draft.instruction.trim()
        val cleanMention = draft.mentionActorId.trim().takeIf { it.isNotEmpty() }
        val cleanModel = draft.modelOverride.trim().takeIf { it.isNotEmpty() }
        val cleanEffort = draft.reasoningEffortOverride.trim().lowercase().takeIf { it.isNotEmpty() }
        val cleanWorkItem = draft.workItemId.trim().takeIf { it.isNotEmpty() }
        val cleanGrace = draft.missedRunGraceMinutesText.trim().toIntOrNull()
        val cleanPrecheck = draft.precheckCommand.trim().takeIf { it.isNotEmpty() }

        if (!gateway.isActive) {
            val cadenceEl = CoreBridgeJson.encodeToJsonElement(cadence)
            val saved = if (draft.isEditing) {
                val existing = _state.value.routines.firstOrNull { it.id == draft.editingId }
                (existing ?: RoutineRecordDto(id = draft.editingId, roomId = draft.roomId)).copy(
                    name = cleanName,
                    instruction = cleanInstr,
                    cadence = cadenceEl,
                    mentionActorId = cleanMention,
                    modelOverride = cleanModel,
                    reasoningEffortOverride = cleanEffort,
                    workItemId = cleanWorkItem,
                    missedRunGraceMinutes = cleanGrace,
                    runsInMode = draft.runsInMode.apiValue,
                    resultsToMode = draft.resultsToMode.apiValue,
                    precheckCommand = cleanPrecheck,
                    revision = draft.editingRevision + 1,
                    updatedAt = Instant.now().toString(),
                )
            } else {
                previewSeq += 1
                RoutineRecordDto(
                    id = "rt_preview_$previewSeq",
                    roomId = draft.roomId,
                    name = cleanName,
                    instruction = cleanInstr,
                    enabled = true,
                    revision = 1L,
                    mentionActorId = cleanMention,
                    cadence = cadenceEl,
                    modelOverride = cleanModel,
                    reasoningEffortOverride = cleanEffort,
                    workItemId = cleanWorkItem,
                    missedRunGraceMinutes = cleanGrace,
                    runsInMode = draft.runsInMode.apiValue,
                    resultsToMode = draft.resultsToMode.apiValue,
                    precheckCommand = cleanPrecheck,
                    createdAt = Instant.now().toString(),
                    updatedAt = Instant.now().toString(),
                )
            }
            _state.update { prev ->
                prev.copy(
                    routines = upsertRoutine(prev.routines, saved, prepend = !draft.isEditing),
                    routineSaveBusy = false,
                    routineSaveError = null,
                )
            }
            onToast(successToast, false)
            onSuccess()
            return
        }

        val payload = if (draft.isEditing) {
            RoutineCadenceCodec.buildUpdatePayload(draft)
        } else {
            RoutineCadenceCodec.buildCreatePayload(draft)
        } ?: return

        _state.update { it.copy(routineSaveBusy = true, routineSaveError = null) }
        val receipt = beginRoutine()
        scope.launch(ioDispatcher) {
            val action = if (draft.isEditing) "work.routine.update" else "work.routine.create"
            val resp = gateway.dispatch(action, payload)
            val saved = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkRoutineMutationResultDto>(it).routine }.getOrNull()
            }
            if (resp.ok && saved != null) {
                receipt?.success()
                _state.update { prev ->
                    prev.copy(
                        routines = upsertRoutine(prev.routines, saved, prepend = !draft.isEditing),
                        routineSaveBusy = false,
                        routineSaveError = null,
                    )
                }
                withContext(mainDispatcher) {
                    onToast(successToast, false)
                    onSuccess()
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not save automation"
                _state.update { it.copy(routineSaveBusy = false, routineSaveError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun toggleRoutineEnabled(
        rt: RoutineRecordDto,
        enabled: Boolean,
        successToast: String = "",
    ) {
        if (_state.value.routineBusyId != null) return
        if (!gateway.isActive) {
            _state.update { prev ->
                prev.copy(
                    routines = upsertRoutine(prev.routines, rt.copy(enabled = enabled, revision = rt.revision + 1)),
                )
            }
            if (successToast.isNotBlank()) onToast(successToast, false)
            return
        }

        // Optimistically flip the switch so the toggle responds immediately, with rollback on failure.
        val optimistic = rt.copy(enabled = enabled)
        _state.update { prev ->
            prev.copy(
                routines = upsertRoutine(prev.routines, optimistic),
                routineBusyId = rt.id,
                routinesError = null,
            )
        }
        val receipt = beginRoutine()
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.routine.update",
                buildJsonObject {
                    put("routine_id", rt.id)
                    put("expected_revision", rt.revision.coerceAtLeast(1L))
                    put("enabled", enabled)
                },
            )
            val updated = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkRoutineMutationResultDto>(it).routine }.getOrNull()
            }
            if (resp.ok && updated != null) {
                receipt?.success()
                _state.update { prev ->
                    prev.copy(routines = upsertRoutine(prev.routines, updated), routineBusyId = null)
                }
                if (successToast.isNotBlank()) {
                    withContext(mainDispatcher) { onToast(successToast, false) }
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not update automation"
                _state.update { prev ->
                    prev.copy(
                        routines = upsertRoutine(prev.routines, rt),
                        routineBusyId = null,
                        routinesError = msg,
                    )
                }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun runRoutineNow(rt: RoutineRecordDto, triggeredToast: String) {
        if (_state.value.routineRunBusyId != null) return
        if (!gateway.isActive) {
            _state.update { prev ->
                prev.copy(routines = upsertRoutine(prev.routines, rt.copy(updatedAt = Instant.now().toString())))
            }
            onToast(triggeredToast, false)
            return
        }

        _state.update { it.copy(routineRunBusyId = rt.id, routinesError = null) }
        val receipt = beginRoutine()
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.routine.runNow",
                buildJsonObject { put("routine_id", rt.id) },
            )
            val updated = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkRoutineMutationResultDto>(it).routine }.getOrNull()
            }
            if (resp.ok) {
                receipt?.success()
                val shouldRefreshRuns = _state.value.routineRunsById.containsKey(rt.id)
                _state.update { prev ->
                    val nextRoutines = if (updated != null) upsertRoutine(prev.routines, updated) else prev.routines
                    prev.copy(routines = nextRoutines, routineRunBusyId = null)
                }
                if (shouldRefreshRuns) {
                    loadRoutineRuns(rt.id)
                }
                withContext(mainDispatcher) { onToast(triggeredToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not trigger automation"
                _state.update { it.copy(routineRunBusyId = null, routinesError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun deleteRoutine(rt: RoutineRecordDto, deletedToast: String) {
        if (_state.value.routineBusyId != null) return
        if (!gateway.isActive) {
            _state.update { prev ->
                prev.copy(routines = prev.routines.filterNot { it.id == rt.id })
            }
            onToast(deletedToast, false)
            return
        }

        _state.update { it.copy(routineBusyId = rt.id, routinesError = null) }
        val receipt = beginRoutine()
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.routine.delete",
                buildJsonObject {
                    put("routine_id", rt.id)
                    put("expected_revision", rt.revision.coerceAtLeast(1L))
                },
            )
            if (resp.ok) {
                receipt?.success()
                _state.update { prev ->
                    prev.copy(
                        routines = prev.routines.filterNot { it.id == rt.id },
                        routineRunsById = prev.routineRunsById - rt.id,
                        routineRunsErrorById = prev.routineRunsErrorById - rt.id,
                        routineBusyId = null,
                    )
                }
                withContext(mainDispatcher) { onToast(deletedToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not delete automation"
                _state.update { it.copy(routineBusyId = null, routinesError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun loadRoutineRuns(routineId: String, limit: Int = 20) {
        val cleanId = routineId.trim()
        if (cleanId.isEmpty()) return
        if (!gateway.isActive) {
            _state.update { prev ->
                val existing = prev.routineRunsById[cleanId]
                val nextRuns = existing ?: emptyList()
                prev.copy(
                    routineRunsById = prev.routineRunsById + (cleanId to nextRuns),
                    routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanId) null else prev.routineRunsLoadingId,
                    routineRunsErrorById = prev.routineRunsErrorById - cleanId,
                )
            }
            return
        }

        _state.update { prev ->
            prev.copy(
                routineRunsLoadingId = cleanId,
                routineRunsErrorById = prev.routineRunsErrorById - cleanId,
            )
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.routine.runs",
                buildJsonObject {
                    put("routine_id", cleanId)
                    put("limit", limit)
                },
            )
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkRoutineRunListResultDto>(resp.data)
                }.getOrNull()
                _state.update { prev ->
                    prev.copy(
                        routineRunsById = if (decoded != null) {
                            prev.routineRunsById + (cleanId to decoded.items)
                        } else {
                            prev.routineRunsById
                        },
                        routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanId) null else prev.routineRunsLoadingId,
                        routineRunsErrorById = prev.routineRunsErrorById - cleanId,
                    )
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not load execution history"
                _state.update { prev ->
                    prev.copy(
                        routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanId) null else prev.routineRunsLoadingId,
                        routineRunsErrorById = prev.routineRunsErrorById + (cleanId to msg),
                    )
                }
            }
        }
    }

    fun cancelRoutineRun(
        routineId: String,
        runId: String,
        canceledToast: String,
        acceptedToast: String,
    ) {
        val cleanRoutineId = routineId.trim()
        val cleanRunId = runId.trim()
        if (cleanRoutineId.isEmpty() || cleanRunId.isEmpty() || _state.value.routineRunCancelBusyId != null) return

        if (!gateway.isActive) {
            val now = Instant.now().toString()
            _state.update { prev ->
                val list = prev.routineRunsById[cleanRoutineId].orEmpty().map { run ->
                    if (run.id == cleanRunId) run.copy(status = "canceled", finishedAt = now, updatedAt = now) else run
                }
                prev.copy(routineRunsById = prev.routineRunsById + (cleanRoutineId to list))
            }
            onToast(canceledToast, false)
            return
        }

        _state.update { prev ->
            prev.copy(
                routineRunCancelBusyId = cleanRunId,
                routineRunsErrorById = prev.routineRunsErrorById - cleanRoutineId,
            )
        }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.routine.runCancel",
                buildJsonObject {
                    put("routine_id", cleanRoutineId)
                    put("run_id", cleanRunId)
                },
            )
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkRoutineRunCancelResultDto>(it) }.getOrNull()
            }
            if (resp.ok) {
                val updatedRun = decoded?.run
                val accepted = decoded?.accepted == true || decoded?.statusCode == 202
                _state.update { prev ->
                    val currentRuns = prev.routineRunsById[cleanRoutineId].orEmpty()
                    val nextRuns = if (updatedRun != null) {
                        upsertRoutineRun(currentRuns, updatedRun)
                    } else {
                        currentRuns
                    }
                    prev.copy(
                        routineRunsById = prev.routineRunsById + (cleanRoutineId to nextRuns),
                        routineRunCancelBusyId = null,
                        routineRunsErrorById = prev.routineRunsErrorById - cleanRoutineId,
                    )
                }
                withContext(mainDispatcher) {
                    onToast(if (accepted) acceptedToast else canceledToast, false)
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not cancel automation run"
                _state.update { prev ->
                    prev.copy(
                        routineRunCancelBusyId = null,
                        routineRunsErrorById = prev.routineRunsErrorById + (cleanRoutineId to msg),
                    )
                }
                if (resp.code.equals("CONFLICT", ignoreCase = true)) {
                    loadRoutineRuns(cleanRoutineId)
                }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    // --- Pocket Notes ---

    fun clearPocketError() {
        _state.update { it.copy(pocketError = null) }
    }

    fun refreshPocketNotes(syncOutbox: Boolean = true, reloadLatest: Boolean = false) {
        if (!gateway.isActive) {
            _state.update { it.copy(pocketLoading = false, pocketLoaded = true, pocketError = null) }
            return
        }
        val startSeq = pocketSaveSeq
        _state.update { it.copy(pocketLoading = true) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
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
                    _state.update { prev ->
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
                            (pocketSaveSeq != startSeq ||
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
            _state.update { prev ->
                prev.copy(
                    pocketLoading = false,
                    pocketLoaded = true,
                    pocketError = resp.message?.takeIf { it.isNotBlank() },
                )
            }
        }
    }

    fun onPocketDraftChanged(newText: String) {
        pocketSaveSeq += 1
        val seq = pocketSaveSeq
        // Keep pocketSaveStatus out of SAVING while debouncing so the status pill shows
        // quiet "Unsaved" instead of flickering "Saving" on every keystroke.
        _state.update {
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
        pocketDebounceJob = scope.launch {
            delay(pocketDebounceMs)
            if (pocketSaveSeq == seq) {
                executePocketSave(text = newText, seq = seq, forceOverwrite = false)
            }
        }
    }

    fun flushPocketDraft() {
        val pendingJob = pocketDebounceJob
        if (pendingJob != null && pendingJob.isActive) {
            pendingJob.cancel()
            pocketDebounceJob = null
            val cur = _state.value
            executePocketSave(text = cur.pocketDraft, seq = pocketSaveSeq, forceOverwrite = false)
        }
    }

    fun savePocketNow() {
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        pocketSaveSeq += 1
        val seq = pocketSaveSeq
        val draft = _state.value.pocketDraft
        _state.update {
            it.copy(
                pocketDirty = true,
                pocketSaveStatus = PocketSaveStatus.SAVING,
                pocketError = null,
            )
        }
        executePocketSave(text = draft, seq = seq, forceOverwrite = false)
    }

    fun quickAddPocketNote(line: String) {
        val clean = line.trim()
        if (clean.isEmpty()) return
        val nextDraft = WorkPocketLogic.appendQuickLine(_state.value.pocketDraft, clean)
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        pocketSaveSeq += 1
        val seq = pocketSaveSeq
        _state.update {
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
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        pocketSaveSeq += 1
        val seq = pocketSaveSeq
        val draft = _state.value.pocketDraft
        _state.update {
            it.copy(
                pocketSaveStatus = PocketSaveStatus.SAVING,
                pocketError = null,
            )
        }
        executePocketSave(text = draft, seq = seq, forceOverwrite = true)
    }

    fun reloadLatestPocketNote() {
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        pocketSaveSeq += 1
        refreshPocketNotes(syncOutbox = false, reloadLatest = true)
    }

    private fun executePocketSave(text: String, seq: Long, forceOverwrite: Boolean) {
        if (!gateway.isActive) {
            val today = _state.value.pocketToday
            val updatedNote = PocketNoteRecordDto(date = today, text = text, updatedAt = Instant.now().toString())
            _state.update { prev ->
                if (pocketSaveSeq != seq) {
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

        _state.update { prev ->
            if (pocketSaveSeq != seq) {
                prev
            } else {
                prev.copy(pocketSaveStatus = PocketSaveStatus.SAVING, pocketError = null)
            }
        }

        val expected = if (forceOverwrite) null else _state.value.pocketExpectedUpdatedAt
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("text", text)
                put("force_overwrite", forceOverwrite)
                if (expected != null) put("expected_updated_at", expected)
            }
            val resp = gateway.dispatch("work.pocket.save", payload)
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkPocketSaveResultDto>(it) }.getOrNull()
            }
            _state.update { prev ->
                if (pocketSaveSeq != seq) return@update prev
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
        val cleanDate = noteDate.trim()
        if (cleanDate.isEmpty()) return
        if (!gateway.isActive) {
            _state.update { prev ->
                prev.copy(pocketNotes = prev.pocketNotes.filterNot { it.date == cleanDate })
            }
            onToast(deletedToast, false)
            return
        }

        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.pocket.delete",
                buildJsonObject { put("date", cleanDate) },
            )
            if (resp.ok) {
                _state.update { prev ->
                    prev.copy(pocketNotes = prev.pocketNotes.filterNot { it.date == cleanDate })
                }
                withContext(mainDispatcher) { onToast(deletedToast, false) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not delete note"
                _state.update { it.copy(pocketError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun structurePocketDraft() {
        val draft = _state.value.pocketDraft.trim()
        if (draft.isEmpty() || _state.value.pocketStructureBusy) return
        if (!gateway.isActive) {
            val structured = WorkPocketLogic.localPreviewStructure(draft)
            _state.update { it.copy(pocketStructuredPreview = structured, pocketStructureBusy = false) }
            return
        }

        _state.update { it.copy(pocketStructureBusy = true, pocketError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.pocket.structure",
                buildJsonObject { put("text", draft) },
            )
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<StructuredPocketNoteDto>(it) }.getOrNull()
            }
            if (resp.ok && decoded != null) {
                _state.update { it.copy(pocketStructureBusy = false, pocketStructuredPreview = decoded) }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not structure note"
                _state.update { it.copy(pocketStructureBusy = false, pocketError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    fun dismissStructuredPreview() {
        _state.update { it.copy(pocketStructuredPreview = null) }
    }

    fun applyStructuredPreview(appliedToast: String) {
        val structured = _state.value.pocketStructuredPreview ?: return
        val nextText = WorkPocketLogic.applyStructuredNote(structured)
        pocketDebounceJob?.cancel()
        pocketDebounceJob = null
        pocketSaveSeq += 1
        val seq = pocketSaveSeq
        _state.update {
            it.copy(
                pocketDraft = nextText,
                pocketDirty = true,
                pocketStructuredPreview = null,
                pocketSaveStatus = PocketSaveStatus.SAVING,
                pocketError = null,
            )
        }
        onToast(appliedToast, false)
        executePocketSave(text = nextText, seq = seq, forceOverwrite = false)
    }

    fun sendPocketToAnotherMe(
        sentToast: String,
        onOpenRoom: (String) -> Unit,
    ) {
        val text = _state.value.pocketDraft.trim()
        if (text.isEmpty() || _state.value.pocketSendBusy) return
        flushPocketDraft()

        if (!gateway.isActive) {
            onToast(sentToast, false)
            onOpenRoom("room_scout")
            return
        }

        _state.update { it.copy(pocketSendBusy = true, pocketError = null) }
        scope.launch(ioDispatcher) {
            val resp = gateway.dispatch(
                "work.pocket.sendToAnotherMe",
                buildJsonObject { put("text", text) },
            )
            val decoded = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<PocketSendToAnotherMeResultDto>(it) }.getOrNull()
            }
            if (resp.ok && decoded != null && decoded.roomId.isNotBlank()) {
                _state.update { it.copy(pocketSendBusy = false) }
                withContext(mainDispatcher) {
                    onToast(sentToast, false)
                    onOpenRoom(decoded.roomId)
                }
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: "Could not send to Another Me"
                _state.update { it.copy(pocketSendBusy = false, pocketError = msg) }
                withContext(mainDispatcher) { onToast(msg, true) }
            }
        }
    }

    // --- Internal List Helpers ---

    private fun applyUpdatedWorkItem(updated: WorkItemRecordDto) {
        _state.update { prev ->
            val nextDetail = prev.detail?.let { d ->
                if (d.workItemId == updated.id) d.copy(item = updated) else d
            }
            prev.copy(
                issues = upsertWorkItem(prev.issues, updated),
                detail = nextDetail,
            )
        }
    }

    private fun replaceDetailComment(workItemId: String, updated: WorkItemCommentDto) {
        _state.update { prev ->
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

    private fun upsertRoutine(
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

    private fun upsertRoutineRun(
        list: List<RoutineRunDto>,
        run: RoutineRunDto,
    ): List<RoutineRunDto> {
        val idx = list.indexOfFirst { it.id == run.id }
        if (idx >= 0) {
            return list.toMutableList().also { it[idx] = run }
        }
        return listOf(run) + list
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
