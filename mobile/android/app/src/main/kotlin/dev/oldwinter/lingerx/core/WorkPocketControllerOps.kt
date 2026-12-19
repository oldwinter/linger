package dev.oldwinter.lingerx.core

import kotlinx.coroutines.delay
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.time.Instant

internal fun WorkController.refreshPocketNotesImpl(
    syncOutbox: Boolean = true,
    reloadLatest: Boolean = false,
) {
    val op = WorkController.WorkOperation(this)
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

internal fun WorkController.onPocketDraftChangedImpl(newText: String) {
    val op = WorkController.WorkOperation(this)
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
            executePocketSaveImpl(text = newText, seq = seq, forceOverwrite = false)
        }
    }
}

internal fun WorkController.flushPocketDraftImpl() {
    val pendingJob = pocketDebounceJob
    if (pendingJob != null && pendingJob.isActive) {
        pendingJob.cancel()
        pocketDebounceJob = null
        val op = WorkController.WorkOperation(this)
        if (!op.isCurrentScope()) return
        val cur = _state.value
        executePocketSaveImpl(text = cur.pocketDraft, seq = pocketSaveSeq.get(), forceOverwrite = false)
    }
}

internal fun WorkController.savePocketNowImpl() {
    val op = WorkController.WorkOperation(this)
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
    executePocketSaveImpl(text = draft, seq = seq, forceOverwrite = false)
}

internal fun WorkController.quickAddPocketNoteImpl(line: String) {
    val op = WorkController.WorkOperation(this)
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
    executePocketSaveImpl(text = nextDraft, seq = seq, forceOverwrite = false)
}

internal fun WorkController.forceOverwritePocketNoteImpl() {
    val op = WorkController.WorkOperation(this)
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
    executePocketSaveImpl(text = draft, seq = seq, forceOverwrite = true)
}

internal fun WorkController.reloadLatestPocketNoteImpl() {
    val op = WorkController.WorkOperation(this)
    if (!op.isCurrentScope()) return
    pocketDebounceJob?.cancel()
    pocketDebounceJob = null
    pocketSaveSeq.incrementAndGet()
    refreshPocketNotesImpl(syncOutbox = false, reloadLatest = true)
}

internal fun WorkController.executePocketSaveImpl(
    text: String,
    seq: Long,
    forceOverwrite: Boolean,
) {
    val op = WorkController.WorkOperation(this)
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
    val targetTenantId = expectedTenantId()
    op.launch {
        val payload = buildJsonObject {
            put("text", text)
            put("force_overwrite", forceOverwrite)
            if (expected != null) put("expected_updated_at", expected)
            if (targetTenantId != null) put("expected_tenant_id", targetTenantId)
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

internal fun WorkController.deletePocketNoteImpl(noteDate: String, deletedToast: String) {
    val op = WorkController.WorkOperation(this)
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

internal fun WorkController.structurePocketDraftImpl() {
    val op = WorkController.WorkOperation(this)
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

internal fun WorkController.applyStructuredPreviewImpl(appliedToast: String) {
    val op = WorkController.WorkOperation(this)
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
    executePocketSaveImpl(text = nextText, seq = seq, forceOverwrite = false)
}

internal fun WorkController.sendPocketToAnotherMeImpl(
    sentToast: String,
    onOpenRoom: (String) -> Unit,
) {
    val op = WorkController.WorkOperation(this)
    if (!op.isCurrentScope()) return
    val text = _state.value.pocketDraft.trim()
    if (text.isEmpty() || _state.value.pocketSendBusy) return
    flushPocketDraftImpl()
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
