package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.time.Instant

internal enum class RoutineErrorOp {
    LIST,
    SAVE,
    UPDATE,
    RUN_NOW,
    DELETE,
    LOAD_RUNS,
    CANCEL_RUN,
}

private val legacyRoutineOrTransportMessagePattern = Regex(
    """(?i)\b(?:routines?|reminders?)\b|^api\s+\d+|^corebridge:""",
)

internal fun WorkController.resolveRoutineActionError(
    code: String?,
    message: String?,
    op: RoutineErrorOp,
): String {
    val normCode = code?.trim()?.uppercase().orEmpty()
    val codeMapping: Pair<Int, String>? = when (normCode) {
        "CANCEL_UNSUPPORTED_VIA_GATEWAY" -> R.string.work_routines_err_cancel_unsupported_gateway to
            "Canceling automation runs is not enabled on this companion gateway yet."
        "CONFLICT" -> if (op == RoutineErrorOp.CANCEL_RUN) {
            R.string.work_routines_err_run_cancel_conflict to
                "This run is no longer running. History has been refreshed."
        } else {
            R.string.work_routines_err_conflict to
                "This automation was updated elsewhere. Refresh and try again."
        }
        "ROUTINE_APP_LISTENER" -> R.string.work_routines_err_app_listener_conflict to
            "App listener automations can only be paused or resumed."
        "ROUTINE_AGENT_UNAVAILABLE" -> R.string.work_routines_err_agent_unavailable to
            "The target agent for this automation is currently inactive."
        "REMINDER_LIMIT_REACHED" -> R.string.work_routines_err_limit_reached to
            "This room has reached the maximum number of automations."
        "ROOM_ARCHIVED" -> R.string.work_routines_err_room_archived to
            "Restore this room before managing or running automations."
        "INVALID_REQUEST", "INVALID_PAYLOAD" -> R.string.work_routines_err_invalid_input to
            "Automation settings are invalid. Check the fields and try again."
        "NOT_FOUND" -> if (op == RoutineErrorOp.CANCEL_RUN) {
            R.string.work_routines_err_run_not_found to "Automation run was not found."
        } else {
            R.string.work_routines_err_not_found to "Automation or linked work item was not found."
        }
        "FORBIDDEN" -> R.string.work_routines_err_forbidden to
            "You do not have permission to change this automation."
        "UNAUTHORIZED" -> R.string.work_routines_err_unauthorized to
            "Session expired. Sign in again and retry."
        "NOT_CONNECTED" -> R.string.work_routines_err_not_connected to
            "Not connected to host. Check your connection and try again."
        "TIMEOUT" -> R.string.work_routines_err_timeout to
            "Request timed out. Please try again."
        "RATE_LIMITED" -> R.string.work_routines_err_rate_limited to
            "Too many requests. Please try again shortly."
        else -> null
    }
    if (codeMapping != null) {
        return strings(codeMapping.first).takeIf { it.isNotBlank() } ?: codeMapping.second
    }
    val (fallbackResId, fallbackCopy) = when (op) {
        RoutineErrorOp.LIST -> R.string.work_routines_err_load_failed to "Could not load automations."
        RoutineErrorOp.SAVE -> R.string.work_routines_err_save_failed to "Could not save automation"
        RoutineErrorOp.UPDATE -> R.string.work_routines_err_update_failed to "Could not update automation"
        RoutineErrorOp.RUN_NOW -> R.string.work_routines_err_trigger_failed to "Could not trigger automation"
        RoutineErrorOp.DELETE -> R.string.work_routines_err_delete_failed to "Could not delete automation"
        RoutineErrorOp.LOAD_RUNS -> R.string.work_routines_err_load_runs_failed to "Could not load execution history"
        RoutineErrorOp.CANCEL_RUN -> R.string.work_routines_err_cancel_run_failed to "Could not cancel automation run"
    }
    val localizedFallback = strings(fallbackResId).takeIf { it.isNotBlank() }
    if (localizedFallback != null) {
        return localizedFallback
    }
    val cleanRaw = message?.trim().orEmpty()
    if (cleanRaw.isNotEmpty() && !legacyRoutineOrTransportMessagePattern.containsMatchIn(cleanRaw)) {
        return cleanRaw
    }
    return fallbackCopy
}

// CoreBridge dispatch is synchronous and may finish after the caller was cancelled.
// Check identity at dispatch, inside each atomic state update and again on the UI thread.
private class RoutineOperation(private val controller: WorkController) {
    private val token = controller.state.value.routineScopeToken

    fun isCurrentScope(state: WorkUiState = controller.state.value): Boolean =
        controller.routineScope.isActive &&
            state.routineScopeToken == token &&
            controller.isSameActiveScope()

    fun launch(block: suspend () -> Unit) {
        controller.routineScope.captureWorkspaceOnLaunch().launch(controller.ioDispatcher) {
            if (isCurrentScope()) block()
        }
    }

    fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
        if (!isCurrentScope()) throw CancellationException("Routine scope changed")
        val response = controller.gateway.dispatch(type, payload)
        if (!isCurrentScope()) throw CancellationException("Routine scope changed")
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

internal fun WorkController.refreshRoutinesImpl(refresh: Boolean = false) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    if (!gateway.isActive) {
        op.update { it.copy(routinesLoading = false, routinesLoaded = true, routinesError = null) }
        return
    }
    op.update { it.copy(routinesLoading = true, routinesError = null) }
    op.launch {
        try {
            val resp = op.dispatch("work.routine.list", buildJsonObject { if (refresh) put("refresh", true) })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkRoutineListResultDto>(resp.data)
                }.getOrNull()
                op.update { prev ->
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
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.LIST)
                op.update {
                    it.copy(
                        routinesLoading = false,
                        routinesLoaded = true,
                        routinesError = msg,
                    )
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.LIST)
            op.update {
                it.copy(
                    routinesLoading = false,
                    routinesLoaded = true,
                    routinesError = msg,
                )
            }
        } finally {
            op.update { if (it.routinesLoading) it.copy(routinesLoading = false) else it }
        }
    }
}

internal fun WorkController.loadRoutineWebhooksImpl() {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    val gen = nextRoutineWebhooksLoadGen()
    if (!gateway.isActive) {
        op.update {
            it.copy(
                routineWebhooks = emptyList(),
                routineWebhooksState = RoutineWebhooksLoadState.IDLE,
                routineWebhooksError = null,
            )
        }
        return
    }
    op.update {
        it.copy(
            routineWebhooksState = RoutineWebhooksLoadState.LOADING,
            routineWebhooksError = null,
        )
    }
    op.launch {
        try {
            val resp = op.dispatch("work.routine.webhooks", null)
            if (currentRoutineWebhooksLoadGen() != gen) return@launch
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkRoutineWebhooksResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    val sanitized = decoded.items.map { opt ->
                        opt.copy(name = RoutineExternalTargetCodec.sanitizeWebhookDisplayName(opt.name).orEmpty())
                    }
                    op.update {
                        if (currentRoutineWebhooksLoadGen() != gen) {
                            it
                        } else {
                            it.copy(
                                routineWebhooks = sanitized,
                                routineWebhooksState = RoutineWebhooksLoadState.LOADED,
                                routineWebhooksError = null,
                            )
                        }
                    }
                    return@launch
                }
            }
            val code = resp.code?.trim()?.uppercase().orEmpty()
            val isPairedUnavailable = code == "WEBHOOKS_UNSUPPORTED_VIA_GATEWAY" ||
                code == "FORBIDDEN_PATH" ||
                code == "FORBIDDEN"
            val errorMsg = if (isPairedUnavailable) {
                strings(R.string.work_routines_filter_webhook_unavailable_paired)
                    .ifBlank { "Named webhook list is unavailable on this paired connection. Choose Any owned webhook, keep your existing webhook, or retry." }
            } else {
                strings(R.string.work_routines_filter_webhook_load_failed)
                    .ifBlank { "Could not load named webhooks. Existing selection is preserved; retry or choose Any owned webhook." }
            }
            // Immediately clear stale cached options on rejection/failure so options from
            // a previous tenant or session can never linger in the picker.
            op.update {
                if (currentRoutineWebhooksLoadGen() != gen) {
                    it
                } else {
                    it.copy(
                        routineWebhooks = emptyList(),
                        routineWebhooksState = if (isPairedUnavailable) {
                            RoutineWebhooksLoadState.UNAVAILABLE_PAIRED
                        } else {
                            RoutineWebhooksLoadState.FAILED
                        },
                        routineWebhooksError = errorMsg,
                    )
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            if (currentRoutineWebhooksLoadGen() != gen) return@launch
            val errorMsg = strings(R.string.work_routines_filter_webhook_load_failed)
                .ifBlank { "Could not load named webhooks. Existing selection is preserved; retry or choose Any owned webhook." }
            op.update {
                if (currentRoutineWebhooksLoadGen() != gen) {
                    it
                } else {
                    it.copy(
                        routineWebhooks = emptyList(),
                        routineWebhooksState = RoutineWebhooksLoadState.FAILED,
                        routineWebhooksError = errorMsg,
                    )
                }
            }
        }
    }
}

internal fun WorkController.fetchRoutineForEditImpl(
    rt: RoutineRecordDto,
    onLoaded: (RoutineRecordDto) -> Unit,
) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    if (!gateway.isActive) {
        onLoaded(rt)
        return
    }
    if (_state.value.routineEditLoading) return
    op.update { it.copy(routineEditLoading = true, routinesError = null) }
    op.launch {
        try {
            val resp = op.dispatch(
                "work.routine.get",
                buildJsonObject {
                    put("routine_id", rt.id)
                    if (rt.roomId.isNotBlank()) put("room_id", rt.roomId)
                },
            )
            val fresh = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkRoutineMutationResultDto>(it).routine }.getOrNull()
            }
            if (resp.ok && fresh != null) {
                op.update { it.copy(routineEditLoading = false) }
                op.onMain { onLoaded(fresh) }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.LIST)
                op.update { it.copy(routineEditLoading = false, routinesError = msg) }
                op.onMain {
                    if (rt.requiresLiveOwnerFetchForEdit) {
                        // Never open sanitized SQLite cache as editable event_listener or once_wait
                        // when live owner fetch fails so [redacted] placeholders are never written back.
                        onToast(msg, true)
                    } else {
                        onLoaded(rt)
                    }
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.LIST)
            op.update { it.copy(routineEditLoading = false, routinesError = msg) }
            runCatching {
                op.onMain {
                    if (rt.requiresLiveOwnerFetchForEdit) {
                        onToast(msg, true)
                    } else {
                        onLoaded(rt)
                    }
                }
            }
        } finally {
            op.update { if (it.routineEditLoading) it.copy(routineEditLoading = false) else it }
        }
    }
}

internal fun WorkController.saveRoutineImpl(
    draft: RoutineFormDraft,
    successToast: String,
    onSuccess: () -> Unit = {},
) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    if (_state.value.routineSaveBusy) return
    if (RoutineCadenceCodec.validateForm(draft) != null) return
    if (draft.isEditing && !draft.hasAnyUpdateChange) {
        if (op.isCurrentScope()) onSuccess()
        return
    }
    val cadence = if (!draft.isEditing || draft.shouldSendCadenceOnUpdate) {
        RoutineCadenceCodec.buildCadence(draft) ?: return
    } else {
        null
    }
    val cleanName = draft.name.trim()
    val cleanInstr = draft.instruction.trim()
    val cleanMention = draft.mentionActorId.trim().takeIf { it.isNotEmpty() }
    val cleanModel = draft.modelOverride.trim().takeIf { it.isNotEmpty() }
    val cleanEffort = draft.reasoningEffortOverride.trim().lowercase().takeIf { it.isNotEmpty() }
    val cleanWorkItem = draft.workItemId.trim().takeIf { it.isNotEmpty() }
    val isEventListener = draft.kind == RoutineCadenceKind.EVENT_LISTENER
    val cleanGrace = if (isEventListener) null else draft.missedRunGraceMinutesText.trim().toIntOrNull()
    val cleanPrecheck = if (isEventListener) null else draft.precheckCommand.trim().takeIf { it.isNotEmpty() }
    val cleanResultsToTarget = if (draft.preservedUnknownResultsToMode == null) {
        draft.canonicalExternalTarget
    } else {
        null
    }

    if (!gateway.isActive) {
        val cadenceEl = cadence?.let { CoreBridgeJson.encodeToJsonElement(it) }
        val saved = if (draft.isEditing) {
            val existing = _state.value.routines.firstOrNull { it.id == draft.editingId }
            (existing ?: RoutineRecordDto(id = draft.editingId, roomId = draft.roomId)).copy(
                name = if (draft.nameRedactedLocked) existing?.name ?: cleanName else cleanName,
                instruction = if (draft.instructionRedactedLocked) existing?.instruction ?: cleanInstr else cleanInstr,
                cadence = cadenceEl ?: existing?.cadence,
                mentionActorId = cleanMention,
                modelOverride = cleanModel,
                reasoningEffortOverride = cleanEffort,
                workItemId = cleanWorkItem,
                missedRunGraceMinutes = cleanGrace,
                runsInMode = draft.effectiveRunsInModeApiValue,
                resultsToMode = draft.effectiveResultsToModeApiValue,
                resultsToTarget = cleanResultsToTarget,
                precheckCommand = if (draft.precheckCommandRedactedLocked) existing?.precheckCommand else cleanPrecheck,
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
                runsInMode = draft.effectiveRunsInModeApiValue,
                resultsToMode = draft.effectiveResultsToModeApiValue,
                resultsToTarget = cleanResultsToTarget,
                precheckCommand = cleanPrecheck,
                createdAt = Instant.now().toString(),
                updatedAt = Instant.now().toString(),
            )
        }
        op.update { prev ->
            prev.copy(
                routines = upsertRoutine(prev.routines, saved, prepend = !draft.isEditing),
                routineSaveBusy = false,
                routineSaveError = null,
            )
        }
        onToast(successToast, false)
        if (op.isCurrentScope()) onSuccess()
        return
    }

    val payload = if (draft.isEditing) {
        RoutineCadenceCodec.buildUpdatePayload(draft)
    } else {
        RoutineCadenceCodec.buildCreatePayload(draft)
    } ?: return

    op.update { it.copy(routineSaveBusy = true, routineSaveError = null) }
    val receipt = beginRoutine()
    op.launch {
        try {
            val action = if (draft.isEditing) "work.routine.update" else "work.routine.create"
            val resp = op.dispatch(action, payload)
            val saved = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkRoutineMutationResultDto>(it).routine }.getOrNull()
            }
            if (resp.ok && saved != null) {
                val statusLabelFn: (String) -> String = { st ->
                    when (st) {
                        "manual_required" -> strings(R.string.work_routines_webhook_status_manual)
                            .ifBlank { "Manual setup needed" }
                        "air_gapped_blocked" -> strings(R.string.work_routines_webhook_status_airgap)
                            .ifBlank { "Paused in flight mode" }
                        "forbidden" -> strings(R.string.work_routines_webhook_status_forbidden)
                            .ifBlank { "Permission denied" }
                        "failed" -> strings(R.string.work_routines_webhook_status_failed)
                            .ifBlank { "Setup failed" }
                        else -> st.ifBlank { "Failed" }
                    }
                }
                val formatEntryFn: (String, String, String) -> String = { provider, target, status ->
                    val tmpl = strings(R.string.work_routines_webhook_toast_entry)
                    if (tmpl.isNotBlank()) {
                        String.format(tmpl, provider, target, status)
                    } else {
                        "$provider ($target): $status"
                    }
                }
                val formatEntryWithHintFn: (String, String, String, String) -> String = { provider, target, status, hint ->
                    val tmpl = strings(R.string.work_routines_webhook_toast_entry_hint)
                    if (tmpl.isNotBlank()) {
                        String.format(tmpl, provider, target, status, hint)
                    } else {
                        "$provider ($target): $status — $hint"
                    }
                }
                val provisioningAlertState = RoutineWebhookProvisioningFormatter.buildAlertState(
                    routineId = saved.id,
                    routineName = saved.name,
                    entries = saved.webhookProvisioning,
                    statusLabel = statusLabelFn,
                    formatEntry = formatEntryFn,
                    formatEntryWithHint = formatEntryWithHintFn,
                )
                op.update { prev ->
                    val nextAlerts = RoutineWebhookProvisioningFormatter.reconcileAlerts(
                        existing = prev.routineProvisioningAlerts,
                        routineId = saved.id,
                        routineName = saved.name,
                        entries = saved.webhookProvisioning,
                        statusLabel = statusLabelFn,
                        formatEntry = formatEntryFn,
                        formatEntryWithHint = formatEntryWithHintFn,
                    )
                    prev.copy(
                        routines = upsertRoutine(prev.routines, saved, prepend = !draft.isEditing),
                        routineSaveBusy = false,
                        routineSaveError = null,
                        routineProvisioningAlerts = nextAlerts,
                    )
                }
                op.onMain {
                    receipt?.success()
                    if (!op.isCurrentScope()) return@onMain
                    if (provisioningAlertState != null) {
                        onToast(provisioningAlertState.summaryText, true)
                    } else {
                        onToast(successToast, false)
                    }
                    if (op.isCurrentScope()) onSuccess()
                }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.SAVE)
                op.update { it.copy(routineSaveBusy = false, routineSaveError = msg) }
                op.onMain { onToast(msg, true) }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.SAVE)
            op.update { it.copy(routineSaveBusy = false, routineSaveError = msg) }
            runCatching { op.onMain { onToast(msg, true) } }
        } finally {
            op.update { if (it.routineSaveBusy) it.copy(routineSaveBusy = false) else it }
        }
    }
}

internal fun WorkController.toggleRoutineEnabledImpl(
    rt: RoutineRecordDto,
    enabled: Boolean,
    successToast: String = "",
) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    if (_state.value.routineBusyId != null) return
    if (!gateway.isActive) {
        op.update { prev ->
            prev.copy(
                routines = upsertRoutine(prev.routines, rt.copy(enabled = enabled, revision = rt.revision + 1)),
            )
        }
        if (successToast.isNotBlank()) onToast(successToast, false)
        return
    }

    val optimistic = rt.copy(enabled = enabled)
    op.update { prev ->
        prev.copy(
            routines = upsertRoutine(prev.routines, optimistic),
            routineBusyId = rt.id,
            routinesError = null,
        )
    }
    val receipt = beginRoutine()
    op.launch {
        var committed = false
        try {
            val resp = op.dispatch(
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
                committed = true
                op.update { prev ->
                    prev.copy(routines = upsertRoutine(prev.routines, updated), routineBusyId = null)
                }
                op.onMain {
                    receipt?.success()
                    if (successToast.isNotBlank() && op.isCurrentScope()) onToast(successToast, false)
                }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.UPDATE)
                op.update { prev ->
                    prev.copy(
                        routines = upsertRoutine(prev.routines, rt),
                        routineBusyId = null,
                        routinesError = msg,
                    )
                }
                op.onMain { onToast(msg, true) }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.UPDATE)
            op.update { prev ->
                prev.copy(
                    routines = upsertRoutine(prev.routines, rt),
                    routineBusyId = if (prev.routineBusyId == rt.id) null else prev.routineBusyId,
                    routinesError = msg,
                )
            }
            runCatching { op.onMain { onToast(msg, true) } }
        } finally {
            op.update { prev ->
                val clearedBusy = if (prev.routineBusyId == rt.id) null else prev.routineBusyId
                when {
                    !committed -> prev.copy(
                        routines = upsertRoutine(prev.routines, rt),
                        routineBusyId = clearedBusy,
                    )
                    clearedBusy != prev.routineBusyId -> prev.copy(routineBusyId = clearedBusy)
                    else -> prev
                }
            }
        }
    }
}

internal fun WorkController.runRoutineNowImpl(rt: RoutineRecordDto, triggeredToast: String) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    if (_state.value.routineRunBusyId != null) return
    if (!gateway.isActive) {
        op.update { prev ->
            prev.copy(routines = upsertRoutine(prev.routines, rt.copy(updatedAt = Instant.now().toString())))
        }
        onToast(triggeredToast, false)
        return
    }

    op.update { it.copy(routineRunBusyId = rt.id, routinesError = null) }
    val receipt = beginRoutine()
    op.launch {
        try {
            val resp = op.dispatch(
                "work.routine.runNow",
                buildJsonObject { put("routine_id", rt.id) },
            )
            val updated = resp.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<WorkRoutineMutationResultDto>(it).routine }.getOrNull()
            }
            if (resp.ok) {
                val shouldRefreshRuns = _state.value.routineRunsById.containsKey(rt.id)
                op.update { prev ->
                    val nextRoutines = if (updated != null) upsertRoutine(prev.routines, updated) else prev.routines
                    prev.copy(routines = nextRoutines, routineRunBusyId = null)
                }
                op.onMain {
                    receipt?.success()
                    if (shouldRefreshRuns && op.isCurrentScope()) loadRoutineRuns(rt.id)
                    if (op.isCurrentScope()) onToast(triggeredToast, false)
                }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.RUN_NOW)
                op.update { it.copy(routineRunBusyId = null, routinesError = msg) }
                op.onMain { onToast(msg, true) }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.RUN_NOW)
            op.update { prev ->
                prev.copy(
                    routineRunBusyId = if (prev.routineRunBusyId == rt.id) null else prev.routineRunBusyId,
                    routinesError = msg,
                )
            }
            runCatching { op.onMain { onToast(msg, true) } }
        } finally {
            op.update { prev ->
                if (prev.routineRunBusyId == rt.id) prev.copy(routineRunBusyId = null) else prev
            }
        }
    }
}

internal fun WorkController.deleteRoutineImpl(rt: RoutineRecordDto, deletedToast: String) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    if (_state.value.routineBusyId != null) return
    if (!gateway.isActive) {
        op.update { prev ->
            prev.copy(
                routines = prev.routines.filterNot { it.id == rt.id },
                routineProvisioningAlerts = RoutineWebhookProvisioningFormatter.removeRoutineAlerts(
                    prev.routineProvisioningAlerts,
                    rt.id,
                ),
            )
        }
        onToast(deletedToast, false)
        return
    }

    op.update { it.copy(routineBusyId = rt.id, routinesError = null) }
    val receipt = beginRoutine()
    op.launch {
        try {
            val resp = op.dispatch(
                "work.routine.delete",
                buildJsonObject {
                    put("routine_id", rt.id)
                    put("expected_revision", rt.revision.coerceAtLeast(1L))
                },
            )
            if (resp.ok) {
                clearRoutineRunsGeneration(rt.id)
                op.update { prev ->
                    prev.copy(
                        routines = prev.routines.filterNot { it.id == rt.id },
                        routineProvisioningAlerts = RoutineWebhookProvisioningFormatter.removeRoutineAlerts(
                            prev.routineProvisioningAlerts,
                            rt.id,
                        ),
                        routineRunsById = prev.routineRunsById - rt.id,
                        routineRunsNextCursorById = prev.routineRunsNextCursorById - rt.id,
                        routineRunsHasMoreById = prev.routineRunsHasMoreById - rt.id,
                        routineRunsErrorById = prev.routineRunsErrorById - rt.id,
                        routineBusyId = null,
                    )
                }
                op.onMain {
                    receipt?.success()
                    if (op.isCurrentScope()) onToast(deletedToast, false)
                }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.DELETE)
                op.update { it.copy(routineBusyId = null, routinesError = msg) }
                op.onMain { onToast(msg, true) }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.DELETE)
            op.update { prev ->
                prev.copy(
                    routineBusyId = if (prev.routineBusyId == rt.id) null else prev.routineBusyId,
                    routinesError = msg,
                )
            }
            runCatching { op.onMain { onToast(msg, true) } }
        } finally {
            op.update { prev ->
                if (prev.routineBusyId == rt.id) prev.copy(routineBusyId = null) else prev
            }
        }
    }
}

internal fun WorkController.loadRoutineRunsImpl(routineId: String, limit: Int = 20) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    val cleanId = routineId.trim()
    if (cleanId.isEmpty()) return
    val requestGen = nextRoutineRunsGeneration(cleanId)
    if (!gateway.isActive) {
        op.update { prev ->
            if (currentRoutineRunsGeneration(cleanId) != requestGen) return@update prev
            val existing = prev.routineRunsById[cleanId]
            val nextRuns = existing ?: emptyList()
            prev.copy(
                routineRunsById = prev.routineRunsById + (cleanId to nextRuns),
                routineRunsNextCursorById = prev.routineRunsNextCursorById - cleanId,
                routineRunsHasMoreById = prev.routineRunsHasMoreById + (cleanId to false),
                routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanId) null else prev.routineRunsLoadingId,
                routineRunsLoadingMoreId = if (prev.routineRunsLoadingMoreId == cleanId) null else prev.routineRunsLoadingMoreId,
                routineRunsErrorById = prev.routineRunsErrorById - cleanId,
            )
        }
        return
    }

    op.update { prev ->
        prev.copy(
            routineRunsLoadingId = cleanId,
            routineRunsLoadingMoreId = if (prev.routineRunsLoadingMoreId == cleanId) null else prev.routineRunsLoadingMoreId,
            routineRunsErrorById = prev.routineRunsErrorById - cleanId,
        )
    }
    op.launch {
        try {
            val resp = op.dispatch(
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
                op.update { prev ->
                    if (currentRoutineRunsGeneration(cleanId) != requestGen) return@update prev
                    val nextCursor = decoded?.nextCursor?.trim().orEmpty()
                    val hasMore = decoded?.hasMore == true && nextCursor.isNotEmpty()
                    prev.copy(
                        routineRunsById = if (decoded != null) {
                            prev.routineRunsById + (cleanId to decoded.items.distinctBy { it.id })
                        } else {
                            prev.routineRunsById
                        },
                        routineRunsNextCursorById = if (decoded != null) {
                            if (hasMore) {
                                prev.routineRunsNextCursorById + (cleanId to nextCursor)
                            } else {
                                prev.routineRunsNextCursorById - cleanId
                            }
                        } else {
                            prev.routineRunsNextCursorById
                        },
                        routineRunsHasMoreById = if (decoded != null) {
                            prev.routineRunsHasMoreById + (cleanId to hasMore)
                        } else {
                            prev.routineRunsHasMoreById
                        },
                        routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanId) null else prev.routineRunsLoadingId,
                        routineRunsErrorById = prev.routineRunsErrorById - cleanId,
                    )
                }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.LOAD_RUNS)
                op.update { prev ->
                    if (currentRoutineRunsGeneration(cleanId) != requestGen) return@update prev
                    prev.copy(
                        routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanId) null else prev.routineRunsLoadingId,
                        routineRunsErrorById = prev.routineRunsErrorById + (cleanId to msg),
                    )
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.LOAD_RUNS)
            op.update { prev ->
                if (currentRoutineRunsGeneration(cleanId) != requestGen) return@update prev
                prev.copy(
                    routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanId) null else prev.routineRunsLoadingId,
                    routineRunsErrorById = prev.routineRunsErrorById + (cleanId to msg),
                )
            }
        } finally {
            op.update { prev ->
                if (prev.routineRunsLoadingId == cleanId && currentRoutineRunsGeneration(cleanId) == requestGen) {
                    prev.copy(routineRunsLoadingId = null)
                } else {
                    prev
                }
            }
        }
    }
}

internal fun WorkController.loadMoreRoutineRunsImpl(routineId: String, limit: Int = 20) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    val cleanId = routineId.trim()
    if (cleanId.isEmpty() || !gateway.isActive) return
    val snap = _state.value
    if (snap.routineRunsLoadingId == cleanId || snap.routineRunsLoadingMoreId == cleanId) return
    val cursor = snap.routineRunsNextCursorById[cleanId]?.trim().orEmpty()
    val hasMore = snap.routineRunsHasMoreById[cleanId] == true
    if (!hasMore || cursor.isEmpty()) return

    val requestGen = nextRoutineRunsGeneration(cleanId)
    op.update { prev ->
        prev.copy(
            routineRunsLoadingMoreId = cleanId,
            routineRunsErrorById = prev.routineRunsErrorById - cleanId,
        )
    }
    op.launch {
        try {
            val resp = op.dispatch(
                "work.routine.runs",
                buildJsonObject {
                    put("routine_id", cleanId)
                    put("limit", limit)
                    put("cursor", cursor)
                },
            )
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<WorkRoutineRunListResultDto>(resp.data)
                }.getOrNull()
                op.update { prev ->
                    if (currentRoutineRunsGeneration(cleanId) != requestGen) return@update prev
                    if (decoded == null) {
                        return@update prev.copy(
                            routineRunsLoadingMoreId = if (prev.routineRunsLoadingMoreId == cleanId) null else prev.routineRunsLoadingMoreId,
                        )
                    }
                    val existing = prev.routineRunsById[cleanId].orEmpty()
                    val merged = mergeRoutineRunsPage(existing, decoded.items)
                    val nextCursor = decoded.nextCursor.trim()
                    val nextHasMore = decoded.hasMore && nextCursor.isNotEmpty() && nextCursor != cursor
                    prev.copy(
                        routineRunsById = prev.routineRunsById + (cleanId to merged),
                        routineRunsNextCursorById = if (nextHasMore) {
                            prev.routineRunsNextCursorById + (cleanId to nextCursor)
                        } else {
                            prev.routineRunsNextCursorById - cleanId
                        },
                        routineRunsHasMoreById = prev.routineRunsHasMoreById + (cleanId to nextHasMore),
                        routineRunsLoadingMoreId = if (prev.routineRunsLoadingMoreId == cleanId) null else prev.routineRunsLoadingMoreId,
                        routineRunsErrorById = prev.routineRunsErrorById - cleanId,
                    )
                }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.LOAD_RUNS)
                op.update { prev ->
                    if (currentRoutineRunsGeneration(cleanId) != requestGen) return@update prev
                    prev.copy(
                        routineRunsLoadingMoreId = if (prev.routineRunsLoadingMoreId == cleanId) null else prev.routineRunsLoadingMoreId,
                        routineRunsErrorById = prev.routineRunsErrorById + (cleanId to msg),
                    )
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.LOAD_RUNS)
            op.update { prev ->
                if (currentRoutineRunsGeneration(cleanId) != requestGen) return@update prev
                prev.copy(
                    routineRunsLoadingMoreId = if (prev.routineRunsLoadingMoreId == cleanId) null else prev.routineRunsLoadingMoreId,
                    routineRunsErrorById = prev.routineRunsErrorById + (cleanId to msg),
                )
            }
        } finally {
            op.update { prev ->
                if (prev.routineRunsLoadingMoreId == cleanId && currentRoutineRunsGeneration(cleanId) == requestGen) {
                    prev.copy(routineRunsLoadingMoreId = null)
                } else {
                    prev
                }
            }
        }
    }
}

internal fun WorkController.cancelRoutineRunImpl(
    routineId: String,
    runId: String,
    canceledToast: String,
    acceptedToast: String,
) {
    val op = RoutineOperation(this)
    if (!op.isCurrentScope()) return
    val cleanRoutineId = routineId.trim()
    val cleanRunId = runId.trim()
    if (cleanRoutineId.isEmpty() || cleanRunId.isEmpty() || _state.value.routineRunCancelBusyId != null) return

    if (!gateway.isActive) {
        nextRoutineRunsGeneration(cleanRoutineId)
        val now = Instant.now().toString()
        op.update { prev ->
            val list = prev.routineRunsById[cleanRoutineId].orEmpty().map { run ->
                if (run.id == cleanRunId) run.copy(status = "canceled", finishedAt = now, updatedAt = now) else run
            }
            prev.copy(routineRunsById = prev.routineRunsById + (cleanRoutineId to list))
        }
        onToast(canceledToast, false)
        return
    }

    op.update { prev ->
        prev.copy(
            routineRunCancelBusyId = cleanRunId,
            routineRunsErrorById = prev.routineRunsErrorById - cleanRoutineId,
        )
    }
    op.launch {
        try {
            val resp = op.dispatch(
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
                // Bump generation so any in-flight GET started before cancellation settled is discarded.
                nextRoutineRunsGeneration(cleanRoutineId)
                val updatedRun = decoded?.run
                val accepted = decoded?.accepted == true || decoded?.statusCode == 202
                op.update { prev ->
                    val currentRuns = prev.routineRunsById[cleanRoutineId].orEmpty()
                    val nextRuns = if (updatedRun != null) {
                        upsertRoutineRun(currentRuns, updatedRun)
                    } else {
                        currentRuns
                    }
                    prev.copy(
                        routineRunsById = prev.routineRunsById + (cleanRoutineId to nextRuns),
                        routineRunsLoadingId = if (prev.routineRunsLoadingId == cleanRoutineId) null else prev.routineRunsLoadingId,
                        routineRunsLoadingMoreId = if (prev.routineRunsLoadingMoreId == cleanRoutineId) null else prev.routineRunsLoadingMoreId,
                        routineRunCancelBusyId = null,
                        routineRunsErrorById = prev.routineRunsErrorById - cleanRoutineId,
                    )
                }
                op.onMain {
                    onToast(if (accepted) acceptedToast else canceledToast, false)
                }
            } else {
                val msg = resolveRoutineActionError(resp.code, resp.message, RoutineErrorOp.CANCEL_RUN)
                op.update { prev ->
                    prev.copy(
                        routineRunCancelBusyId = null,
                        routineRunsErrorById = prev.routineRunsErrorById + (cleanRoutineId to msg),
                    )
                }
                op.onMain {
                    if (resp.code.equals("CONFLICT", ignoreCase = true)) loadRoutineRuns(cleanRoutineId)
                    if (op.isCurrentScope()) onToast(msg, true)
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            val msg = resolveRoutineActionError(null, t.message, RoutineErrorOp.CANCEL_RUN)
            op.update { prev ->
                prev.copy(
                    routineRunCancelBusyId = if (prev.routineRunCancelBusyId == cleanRunId) null else prev.routineRunCancelBusyId,
                    routineRunsErrorById = prev.routineRunsErrorById + (cleanRoutineId to msg),
                )
            }
            runCatching { op.onMain { onToast(msg, true) } }
        } finally {
            op.update { prev ->
                if (prev.routineRunCancelBusyId == cleanRunId) prev.copy(routineRunCancelBusyId = null) else prev
            }
        }
    }
}
