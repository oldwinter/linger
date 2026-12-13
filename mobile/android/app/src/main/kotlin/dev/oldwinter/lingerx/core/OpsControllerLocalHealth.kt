package dev.oldwinter.lingerx.core

import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put

internal fun OpsController.openLocalHealthSheetImpl(computerId: String) {
    if (computerId != mutableState.value.modelTargetId) return
    mutableState.update {
        it.copy(
            localHealthSheetOpen = true,
            localHealthError = null,
            localHealthApplyConflict = null,
            localHealthApplyStage = LocalHealthApplyStage.IDLE,
        )
    }
    refreshLocalHealthImpl(computerId)
}

internal fun OpsController.dismissLocalHealthSheetImpl() {
    mutableState.update {
        it.copy(
            localHealthSheetOpen = false,
            localHealthError = null,
            localHealthApplyConflict = null,
            localHealthRollbackDriftDialog = null,
            localHealthApplyStage = LocalHealthApplyStage.IDLE,
        )
    }
}

internal fun OpsController.refreshLocalHealthImpl(
    computerId: String,
    settleReloadStage: Boolean = false,
) {
    val cid = mutableState.value.modelTargetId?.takeIf { it == computerId } ?: return
    if (!coreGateway.isActive) {
        if (settleReloadStage) {
            mutableState.update { st ->
                if (st.localHealthApplyStage == LocalHealthApplyStage.RELOADING) {
                    st.copy(localHealthApplyStage = LocalHealthApplyStage.DONE)
                } else {
                    st
                }
            }
        }
        return
    }
    mutableState.update { it.copy(localHealthLoading = true, localHealthError = null) }
    val payload = buildJsonObject { put("computer_id", cid) }
    dispatchModelCommand(
        computerId = cid,
        type = "ops.localHealth.overview",
        payload = payload,
        onResult = { resp ->
            val settledStage: (LocalHealthApplyStage) -> LocalHealthApplyStage = { current ->
                if (current == LocalHealthApplyStage.RELOADING) LocalHealthApplyStage.DONE else current
            }
            if (!resp.ok || resp.data == null) {
                mutableState.update {
                    it.copy(
                        localHealthLoading = false,
                        localHealthApplyStage = settledStage(it.localHealthApplyStage),
                        localHealthError = resp.message,
                    )
                }
                return@dispatchModelCommand
            }
            val dto = decodePayload<OpsLocalHealthOverviewDto>(resp.data)
            if (dto == null || (dto.computerId.isNotBlank() && dto.computerId != cid)) {
                mutableState.update {
                    it.copy(
                        localHealthLoading = false,
                        localHealthApplyStage = settledStage(it.localHealthApplyStage),
                    )
                }
                return@dispatchModelCommand
            }
            val nextOverview = if (dto.supported) {
                dto.overview
            } else {
                dto.overview ?: LocalHealthOverviewDto(supported = false, computerId = cid)
            }
            mutableState.update {
                it.copy(
                    localHealthLoading = false,
                    localHealthApplyStage = settledStage(it.localHealthApplyStage),
                    localHealthOverview = nextOverview,
                    localHealthError = null,
                )
            }
        },
    )
}

internal fun OpsController.runLocalHealthCheckupImpl(
    computerId: String,
    force: Boolean,
    doneToast: String,
) {
    val cid = mutableState.value.modelTargetId?.takeIf { it == computerId } ?: return
    if (!coreGateway.isActive || mutableState.value.localHealthRunBusy) return
    mutableState.update {
        it.copy(
            localHealthRunBusy = true,
            localHealthError = null,
            localHealthApplyConflict = null,
        )
    }
    val payload = buildJsonObject {
        put("computer_id", cid)
        if (force) put("force", true)
    }
    dispatchModelCommand(
        computerId = cid,
        type = "ops.localHealth.run",
        payload = payload,
        onResult = { resp ->
            if (!resp.ok || resp.data == null) {
                val msg = resp.message
                mutableState.update { it.copy(localHealthRunBusy = false, localHealthError = msg) }
                if (!msg.isNullOrBlank()) toastCallback(msg)
                return@dispatchModelCommand
            }
            val dto = decodePayload<OpsLocalHealthRunDto>(resp.data)
            mutableState.update { st ->
                st.copy(
                    localHealthRunBusy = false,
                    localHealthOverview = dto?.overview ?: st.localHealthOverview,
                    localHealthError = null,
                )
            }
            if (dto?.supported == true && doneToast.isNotBlank()) {
                toastCallback(doneToast)
            }
        },
    )
}

internal fun OpsController.applyLocalHealthTuningImpl(
    computerId: String,
    reportId: String,
    findingIds: List<String>,
    expectedDaemonConfigGen: Long?,
    idempotencyKey: String,
    appliedToast: String,
) {
    val cid = mutableState.value.modelTargetId?.takeIf { it == computerId } ?: return
    val cleanIds = findingIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
    if (!coreGateway.isActive || reportId.isBlank() || cleanIds.isEmpty() || idempotencyKey.isBlank()) return
    if (mutableState.value.localHealthApplyBusy) return

    mutableState.update {
        it.copy(
            localHealthApplyBusy = true,
            localHealthApplyStage = LocalHealthApplyStage.SNAPSHOT,
            localHealthError = null,
            localHealthApplyConflict = null,
        )
    }
    val payload = buildJsonObject {
        put("computer_id", cid)
        put("report_id", reportId.trim())
        put("finding_ids", buildJsonArray { cleanIds.forEach { add(CoreBridgeJson.encodeToJsonElement(it)) } })
        put("idempotency_key", idempotencyKey.trim())
        if (expectedDaemonConfigGen != null) {
            put("expected_daemon_config_gen", expectedDaemonConfigGen)
        }
    }
    mutableState.update { it.copy(localHealthApplyStage = LocalHealthApplyStage.WRITING) }
    dispatchModelCommand(
        computerId = cid,
        type = "ops.localHealth.apply",
        payload = payload,
        onResult = { resp ->
            if (!resp.ok || resp.data == null) {
                val msg = resp.message
                mutableState.update {
                    it.copy(
                        localHealthApplyBusy = false,
                        localHealthApplyStage = LocalHealthApplyStage.IDLE,
                        localHealthError = msg,
                    )
                }
                if (!msg.isNullOrBlank()) toastCallback(msg)
                return@dispatchModelCommand
            }
            val dto = decodePayload<OpsLocalHealthApplyDto>(resp.data)
            if (dto == null) {
                mutableState.update {
                    it.copy(
                        localHealthApplyBusy = false,
                        localHealthApplyStage = LocalHealthApplyStage.IDLE,
                    )
                }
                return@dispatchModelCommand
            }
            val conflict = dto.conflict
            if (!dto.accepted && conflict != null) {
                mutableState.update { st ->
                    st.copy(
                        localHealthApplyBusy = false,
                        localHealthApplyStage = LocalHealthApplyStage.IDLE,
                        localHealthOverview = dto.overview ?: st.localHealthOverview,
                        localHealthApplyConflict = conflict,
                        localHealthError = null,
                    )
                }
                return@dispatchModelCommand
            }
            val reloadRequired = dto.accepted && dto.result?.reloadRequired == true
            val nextStage = if (reloadRequired) {
                LocalHealthApplyStage.RELOADING
            } else {
                LocalHealthApplyStage.DONE
            }
            mutableState.update { st ->
                st.copy(
                    localHealthApplyBusy = false,
                    localHealthApplyStage = nextStage,
                    localHealthOverview = dto.overview ?: st.localHealthOverview,
                    localHealthApplyConflict = null,
                    localHealthError = null,
                )
            }
            if (dto.accepted && appliedToast.isNotBlank()) {
                toastCallback(appliedToast)
            }
            if (reloadRequired) {
                controllerScope.launch(mainCoroutineDispatcher) {
                    val waitMs = localHealthReloadSettleDelayMs.coerceIn(0L, 8_000L)
                    if (waitMs > 0L) {
                        delay(waitMs)
                    }
                    val current = mutableState.value
                    if (current.modelTargetId == cid &&
                        current.localHealthApplyStage == LocalHealthApplyStage.RELOADING
                    ) {
                        refreshLocalHealthImpl(cid, settleReloadStage = true)
                    }
                }
            }
        },
    )
}

internal fun OpsController.rollbackLocalHealthTuningImpl(
    computerId: String,
    snapshotId: String,
    force: Boolean,
    skipDriftedKeys: Boolean,
    reason: String?,
    idempotencyKey: String,
    rolledBackToast: String,
) {
    val cid = mutableState.value.modelTargetId?.takeIf { it == computerId } ?: return
    if (!coreGateway.isActive || snapshotId.isBlank() || idempotencyKey.isBlank()) return
    if (mutableState.value.localHealthRollbackBusy) return

    mutableState.update {
        it.copy(
            localHealthRollbackBusy = true,
            localHealthError = null,
            localHealthRollbackDriftDialog = null,
        )
    }
    val payload = buildJsonObject {
        put("computer_id", cid)
        put("snapshot_id", snapshotId.trim())
        put("idempotency_key", idempotencyKey.trim())
        if (force) put("force", true)
        if (skipDriftedKeys) put("skip_drifted_keys", true)
        reason?.trim()?.takeIf { it.isNotEmpty() }?.let { put("reason", it) }
    }
    dispatchModelCommand(
        computerId = cid,
        type = "ops.localHealth.rollback",
        payload = payload,
        onResult = { resp ->
            if (!resp.ok || resp.data == null) {
                val msg = resp.message
                mutableState.update { it.copy(localHealthRollbackBusy = false, localHealthError = msg) }
                if (!msg.isNullOrBlank()) toastCallback(msg)
                return@dispatchModelCommand
            }
            val dto = decodePayload<OpsLocalHealthRollbackDto>(resp.data)
            if (dto == null) {
                mutableState.update { it.copy(localHealthRollbackBusy = false) }
                return@dispatchModelCommand
            }
            val conflict = dto.conflict
            if (!dto.accepted && conflict != null) {
                val driftDialog = if (conflict.code.equals(LocalHealthConflictCode.MANUAL_DRIFT_DETECTED, ignoreCase = true)) {
                    LocalHealthRollbackDriftDialogState(
                        computerId = cid,
                        snapshotId = snapshotId.trim(),
                        driftedKeys = conflict.driftedKeys,
                        message = conflict.message,
                    )
                } else {
                    null
                }
                mutableState.update { st ->
                    st.copy(
                        localHealthRollbackBusy = false,
                        localHealthOverview = dto.overview ?: st.localHealthOverview,
                        localHealthRollbackDriftDialog = driftDialog,
                        localHealthError = if (driftDialog == null) conflict.message.ifBlank { conflict.code } else null,
                    )
                }
                return@dispatchModelCommand
            }
            mutableState.update { st ->
                st.copy(
                    localHealthRollbackBusy = false,
                    localHealthOverview = dto.overview ?: st.localHealthOverview,
                    localHealthRollbackDriftDialog = null,
                    localHealthError = null,
                )
            }
            if (dto.accepted && rolledBackToast.isNotBlank()) {
                toastCallback(rolledBackToast)
            }
        },
    )
}

internal fun OpsController.dismissLocalHealthFindingImpl(
    computerId: String,
    reportId: String,
    action: String,
    findingId: String?,
    ruleId: String?,
    dedupFingerprint: String?,
    snoozeDays: Int?,
    doneToast: String,
) {
    val cid = mutableState.value.modelTargetId?.takeIf { it == computerId } ?: return
    if (!coreGateway.isActive || reportId.isBlank() || action.isBlank()) return
    if (mutableState.value.localHealthDismissBusy) return

    mutableState.update { it.copy(localHealthDismissBusy = true, localHealthError = null) }
    val payload = buildJsonObject {
        put("computer_id", cid)
        put("report_id", reportId.trim())
        put("action", action.trim())
        findingId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("finding_id", it) }
        ruleId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("rule_id", it) }
        dedupFingerprint?.trim()?.takeIf { it.isNotEmpty() }?.let { put("dedup_fingerprint", it) }
        if (snoozeDays != null && snoozeDays > 0) put("snooze_days", snoozeDays)
    }
    dispatchModelCommand(
        computerId = cid,
        type = "ops.localHealth.dismiss",
        payload = payload,
        onResult = { resp ->
            if (!resp.ok || resp.data == null) {
                val msg = resp.message
                mutableState.update { it.copy(localHealthDismissBusy = false, localHealthError = msg) }
                if (!msg.isNullOrBlank()) toastCallback(msg)
                return@dispatchModelCommand
            }
            val dto = decodePayload<OpsLocalHealthDismissDto>(resp.data)
            mutableState.update { st ->
                st.copy(
                    localHealthDismissBusy = false,
                    localHealthOverview = dto?.overview ?: st.localHealthOverview,
                    localHealthError = null,
                )
            }
            if (dto?.ok == true && doneToast.isNotBlank()) {
                toastCallback(doneToast)
            }
        },
    )
}
