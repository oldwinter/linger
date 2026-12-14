package dev.oldwinter.lingerx.core

import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.time.Instant

internal fun WorkController.refreshRoutinesImpl(refresh: Boolean = false) {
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

internal fun WorkController.saveRoutineImpl(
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

internal fun WorkController.toggleRoutineEnabledImpl(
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

internal fun WorkController.runRoutineNowImpl(rt: RoutineRecordDto, triggeredToast: String) {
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

internal fun WorkController.deleteRoutineImpl(rt: RoutineRecordDto, deletedToast: String) {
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

internal fun WorkController.loadRoutineRunsImpl(routineId: String, limit: Int = 20) {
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

internal fun WorkController.cancelRoutineRunImpl(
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
