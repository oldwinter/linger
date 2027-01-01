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
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.time.Instant

data class RoomInspectorUiState(
    val roomId: String = "",
    val loading: Boolean = false,
    val savingSettings: Boolean = false,
    val memberBusyId: String? = null,
    val shareBusy: Boolean = false,
    val archiveBusy: Boolean = false,
    val inspect: RoomInspectDto? = null,
    val error: String? = null,
    val createdShareUrl: String? = null,
)

data class RoomOrganizeUiState(
    val busy: Boolean = false,
    val editorErrorCode: String? = null,
    val editorErrorMessage: String? = null,
)

/**
 * Feature controller for Room Inspector (settings, members, pins, documents,
 * team.md, history shares), Room archive/restore, and Room sidebar organization
 * (custom sections, collapse, sort mode, reorder).
 */
class RoomAdminController(
    private val scope: CoroutineScope,
    private val currentState: () -> LingerUiState,
    private val updateState: ((LingerUiState) -> LingerUiState) -> Unit,
    private val refresh: (List<String>) -> Unit,
    private val showToast: (message: String, actionLabel: String?, isError: Boolean, onAction: (() -> Unit)?) -> Unit,
    private val strings: (Int) -> String,
    private val dispatch: (String, JsonElement?) -> ActionResponseDto = { type, payload ->
        CoreBridge.dispatch(type, payload)
    },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val callbackDispatcher: CoroutineDispatcher = Dispatchers.Main,
) {
    private val _inspector = MutableStateFlow(RoomInspectorUiState())
    val inspector: StateFlow<RoomInspectorUiState> = _inspector.asStateFlow()

    private val _organize = MutableStateFlow(RoomOrganizeUiState())
    val organize: StateFlow<RoomOrganizeUiState> = _organize.asStateFlow()

    private var previewShareSeq = 0

    private val nativeActive: Boolean get() = currentState().nativeCoreActive

    fun clearEditorError() {
        _organize.update { it.copy(editorErrorCode = null, editorErrorMessage = null) }
    }

    fun dismissCreatedShare() {
        _inspector.update { it.copy(createdShareUrl = null) }
    }

    /** Synchronously removes retracted messages from the active Room Inspector pins list. */
    fun scrubRetractedPins(roomId: String, withdrawnIds: Set<String>) {
        if (roomId.isBlank() || withdrawnIds.isEmpty()) return
        _inspector.update { prev ->
            if (prev.roomId != roomId) return@update prev
            val cur = prev.inspect ?: return@update prev
            val cleaned = RetractedQuoteGuard.scrubRoomMessages(cur.pins, withdrawnIds)
            if (cleaned == cur.pins) prev else prev.copy(inspect = cur.copy(pins = cleaned))
        }
    }

    // --- Room Inspector ---

    fun loadInspector(roomId: String, preserveCreatedShare: Boolean = false) {
        val cleanId = roomId.trim()
        if (cleanId.isEmpty()) return

        _inspector.update { prev ->
            val sameRoom = prev.roomId == cleanId
            prev.copy(
                roomId = cleanId,
                loading = true,
                error = null,
                inspect = if (sameRoom) prev.inspect else null,
                createdShareUrl = if (sameRoom && preserveCreatedShare) prev.createdShareUrl else null,
            )
        }

        if (!nativeActive) {
            val preview = buildPreviewInspect(cleanId, _inspector.value.inspect)
            _inspector.update { prev ->
                if (prev.roomId != cleanId) prev else prev.copy(loading = false, inspect = preview, error = null)
            }
            return
        }

        scope.launch(ioDispatcher) {
            val resp = dispatch("rooms.inspect", buildJsonObject { put("room_id", cleanId) })
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<RoomInspectDto>(resp.data)
                }.getOrNull()
                _inspector.update { prev ->
                    if (prev.roomId != cleanId) {
                        prev
                    } else if (decoded != null) {
                        prev.copy(loading = false, inspect = decoded, error = null)
                    } else {
                        prev.copy(loading = false, error = strings(R.string.room_admin_inspect_failed))
                    }
                }
            } else {
                _inspector.update { prev ->
                    if (prev.roomId != cleanId) {
                        prev
                    } else {
                        prev.copy(
                            loading = false,
                            error = resp.message?.takeIf { it.isNotBlank() }
                                ?: strings(R.string.room_admin_inspect_failed),
                        )
                    }
                }
            }
        }
    }

    fun updateRoom(roomId: String, name: String, description: String, onSuccess: () -> Unit = {}) {
        val cleanId = roomId.trim()
        val cleanName = name.trim()
        val cleanDesc = description.trim()
        if (cleanId.isEmpty() || cleanName.isEmpty()) return

        if (!nativeActive) {
            val descOrNull = cleanDesc.takeIf { it.isNotEmpty() }
            updateState { st ->
                val updatedRooms = st.roomsScope.rooms.map { rm ->
                    if (rm.id == cleanId) rm.copy(name = cleanName, description = descOrNull) else rm
                }
                st.copy(
                    roomsScope = st.roomsScope.copy(rooms = updatedRooms),
                    activeRoomDetail = st.activeRoomDetail?.let { d ->
                        if (d.roomId == cleanId) d.copy(room = d.room?.copy(name = cleanName, description = descOrNull)) else d
                    },
                )
            }
            _inspector.update { prev ->
                if (prev.roomId != cleanId) {
                    prev
                } else {
                    prev.copy(
                        inspect = prev.inspect?.let { insp ->
                            insp.copy(room = insp.room?.copy(name = cleanName, description = descOrNull))
                        },
                    )
                }
            }
            showToast(strings(R.string.room_admin_toast_saved), null, false, null)
            onSuccess()
            return
        }

        _inspector.update { it.copy(savingSettings = true, error = null) }
        scope.launch(ioDispatcher) {
            try {
                val resp = dispatch(
                    "rooms.update",
                    buildJsonObject {
                        put("room_id", cleanId)
                        put("name", cleanName)
                        put("description", cleanDesc)
                    },
                )
                if (resp.ok) {
                    refresh(listOf("rooms", "room:$cleanId"))
                    loadInspector(cleanId, preserveCreatedShare = true)
                    showToast(strings(R.string.room_admin_toast_saved), null, false, null)
                    withContext(callbackDispatcher) { onSuccess() }
                } else {
                    val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                    _inspector.update { it.copy(error = msg) }
                    showToast(msg, null, true, null)
                }
            } finally {
                _inspector.update { it.copy(savingSettings = false) }
            }
        }
    }

    fun addMember(roomId: String, actorId: String, displayName: String = "") {
        val cleanRoom = roomId.trim()
        val cleanActor = actorId.trim()
        if (cleanRoom.isEmpty() || cleanActor.isEmpty()) return

        if (!nativeActive) {
            val st = currentState()
            val actor = st.libraryScope.actors.firstOrNull { it.id == cleanActor }
                ?: st.libraryScope.agents.firstOrNull { it.actor.id == cleanActor }?.actor
            val ref = ActorRefDto(
                id = cleanActor,
                tenantId = actor?.tenantId ?: st.core.tenantId.orEmpty(),
                kind = actor?.kind ?: "agent",
                displayName = actor?.displayName ?: displayName.ifBlank { cleanActor },
            )
            _inspector.update { prev ->
                val cur = prev.inspect ?: return@update prev
                if (cur.members.any { it.actor.id == cleanActor }) return@update prev
                prev.copy(
                    inspect = cur.copy(
                        members = cur.members + RoomMemberDto(roomId = cleanRoom, actor = ref, role = "member"),
                    ),
                )
            }
            showToast(strings(R.string.room_admin_toast_member_added), null, false, null)
            return
        }

        _inspector.update { it.copy(memberBusyId = cleanActor, error = null) }
        scope.launch(ioDispatcher) {
            try {
                val resp = dispatch(
                    "rooms.addMember",
                    buildJsonObject {
                        put("room_id", cleanRoom)
                        put("actor_id", cleanActor)
                        put("role", "member")
                    },
                )
                if (resp.ok) {
                    refresh(listOf("rooms", "room:$cleanRoom"))
                    loadInspector(cleanRoom, preserveCreatedShare = true)
                    showToast(strings(R.string.room_admin_toast_member_added), null, false, null)
                } else {
                    val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                    _inspector.update { it.copy(error = msg) }
                    showToast(msg, null, true, null)
                }
            } finally {
                _inspector.update { it.copy(memberBusyId = null) }
            }
        }
    }

    fun removeMember(roomId: String, actorId: String) {
        val cleanRoom = roomId.trim()
        val cleanActor = actorId.trim()
        if (cleanRoom.isEmpty() || cleanActor.isEmpty()) return

        if (!nativeActive) {
            _inspector.update { prev ->
                val cur = prev.inspect ?: return@update prev
                prev.copy(inspect = cur.copy(members = cur.members.filterNot { it.actor.id == cleanActor }))
            }
            showToast(strings(R.string.room_admin_toast_member_removed), null, false, null)
            return
        }

        _inspector.update { it.copy(memberBusyId = cleanActor, error = null) }
        scope.launch(ioDispatcher) {
            try {
                val resp = dispatch(
                    "rooms.removeMember",
                    buildJsonObject {
                        put("room_id", cleanRoom)
                        put("actor_id", cleanActor)
                    },
                )
                if (resp.ok) {
                    refresh(listOf("rooms", "room:$cleanRoom"))
                    loadInspector(cleanRoom, preserveCreatedShare = true)
                    showToast(strings(R.string.room_admin_toast_member_removed), null, false, null)
                } else {
                    val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                    _inspector.update { it.copy(error = msg) }
                    showToast(msg, null, true, null)
                }
            } finally {
                _inspector.update { it.copy(memberBusyId = null) }
            }
        }
    }

    fun unpinMessage(roomId: String, messageId: String, onSuccess: () -> Unit = {}) {
        val cleanRoom = roomId.trim()
        val cleanMsg = messageId.trim()
        if (cleanRoom.isEmpty() || cleanMsg.isEmpty()) return

        if (!nativeActive) {
            _inspector.update { prev ->
                val cur = prev.inspect ?: return@update prev
                prev.copy(inspect = cur.copy(pins = cur.pins.filterNot { it.id == cleanMsg }))
            }
            showToast(strings(R.string.chat_actions_unpinned_toast), null, false, null)
            onSuccess()
            return
        }

        _inspector.update { it.copy(error = null) }
        scope.launch(ioDispatcher) {
            val resp = dispatch(
                "rooms.unpinMessage",
                buildJsonObject {
                    put("room_id", cleanRoom)
                    put("message_id", cleanMsg)
                },
            )
            if (resp.ok) {
                refresh(listOf("room:$cleanRoom"))
                loadInspector(cleanRoom, preserveCreatedShare = true)
                showToast(strings(R.string.chat_actions_unpinned_toast), null, false, null)
                onSuccess()
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                _inspector.update { it.copy(error = msg) }
                showToast(msg, null, true, null)
            }
        }
    }

    fun createShare(roomId: String) {
        val cleanRoom = roomId.trim()
        if (cleanRoom.isEmpty()) return

        if (!nativeActive) {
            previewShareSeq += 1
            val url = "https://preview.linger.invalid/shared-room-history#preview_$previewShareSeq"
            val roomName = currentState().roomsScope.rooms.firstOrNull { it.id == cleanRoom }?.name ?: cleanRoom
            val share = RoomHistoryShareDto(
                id = "share_preview_$previewShareSeq",
                roomName = roomName,
                messageCount = currentState().activeRoomDetail?.takeIf { it.roomId == cleanRoom }?.messages?.size ?: 0,
                revoked = false,
                token = "preview_$previewShareSeq",
                shareUrl = url,
                createdAt = Instant.now().toString(),
            )
            _inspector.update { prev ->
                val cur = prev.inspect ?: return@update prev.copy(createdShareUrl = url)
                prev.copy(
                    createdShareUrl = url,
                    inspect = cur.copy(shares = listOf(share) + cur.shares),
                )
            }
            showToast(strings(R.string.room_admin_toast_share_created), null, false, null)
            return
        }

        _inspector.update { it.copy(shareBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            try {
                val resp = dispatch("rooms.createShare", buildJsonObject { put("room_id", cleanRoom) })
                if (resp.ok) {
                    val url = ((resp.data as? JsonObject)?.get("share_url") as? JsonPrimitive)?.contentOrNull
                        ?.takeIf { it.isNotBlank() }
                    _inspector.update { it.copy(createdShareUrl = url) }
                    loadInspector(cleanRoom, preserveCreatedShare = true)
                    showToast(strings(R.string.room_admin_toast_share_created), null, false, null)
                } else {
                    val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                    _inspector.update { it.copy(error = msg) }
                    showToast(msg, null, true, null)
                }
            } finally {
                _inspector.update { it.copy(shareBusy = false) }
            }
        }
    }

    fun revokeShare(roomId: String, shareId: String) {
        val cleanRoom = roomId.trim()
        val cleanShare = shareId.trim()
        if (cleanRoom.isEmpty() || cleanShare.isEmpty()) return

        if (!nativeActive) {
            _inspector.update { prev ->
                val cur = prev.inspect ?: return@update prev
                prev.copy(
                    inspect = cur.copy(
                        shares = cur.shares.map { sh ->
                            if (sh.id == cleanShare) sh.copy(revoked = true, token = null, shareUrl = "") else sh
                        },
                    ),
                )
            }
            showToast(strings(R.string.room_admin_toast_share_revoked), null, false, null)
            return
        }

        _inspector.update { it.copy(shareBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            try {
                val resp = dispatch(
                    "rooms.revokeShare",
                    buildJsonObject {
                        put("room_id", cleanRoom)
                        put("share_id", cleanShare)
                    },
                )
                if (resp.ok) {
                    loadInspector(cleanRoom, preserveCreatedShare = true)
                    showToast(strings(R.string.room_admin_toast_share_revoked), null, false, null)
                } else {
                    val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                    _inspector.update { it.copy(error = msg) }
                    showToast(msg, null, true, null)
                }
            } finally {
                _inspector.update { it.copy(shareBusy = false) }
            }
        }
    }

    fun setRoomArchive(roomId: String, roomName: String, archived: Boolean, allowUndo: Boolean = true) {
        val cleanId = roomId.trim()
        if (cleanId.isEmpty()) return
        val label = roomName.trim().ifBlank { cleanId }

        if (!nativeActive) {
            val stamp = if (archived) Instant.now().toString() else null
            updateState { st ->
                val updatedRooms = st.roomsScope.rooms.map { rm ->
                    if (rm.id == cleanId) {
                        rm.copy(
                            archivedAt = stamp,
                            unreadMessageCount = if (archived) 0L else rm.unreadMessageCount,
                            unreadMentionCount = if (archived) 0L else rm.unreadMentionCount,
                        )
                    } else {
                        rm
                    }
                }
                st.copy(
                    roomsScope = st.roomsScope.copy(rooms = updatedRooms),
                    activeRoomDetail = st.activeRoomDetail?.let { d ->
                        if (d.roomId == cleanId) d.copy(room = d.room?.copy(archivedAt = stamp)) else d
                    },
                )
            }
            _inspector.update { prev ->
                if (prev.roomId != cleanId) {
                    prev
                } else {
                    prev.copy(
                        inspect = prev.inspect?.let { insp ->
                            insp.copy(room = insp.room?.copy(archivedAt = stamp))
                        },
                    )
                }
            }
            showArchiveToast(cleanId, label, archived, allowUndo)
            return
        }

        _inspector.update { it.copy(archiveBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            try {
                val resp = dispatch(
                    "rooms.archive",
                    buildJsonObject {
                        put("room_id", cleanId)
                        put("archived", archived)
                    },
                )
                if (resp.ok) {
                    refresh(listOf("core", "rooms", "room:$cleanId"))
                    if (_inspector.value.roomId == cleanId) {
                        loadInspector(cleanId, preserveCreatedShare = true)
                    }
                    showArchiveToast(cleanId, label, archived, allowUndo)
                } else {
                    val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                    _inspector.update { it.copy(error = msg) }
                    showToast(msg, null, true, null)
                }
            } finally {
                _inspector.update { it.copy(archiveBusy = false) }
            }
        }
    }

    // --- Room Sections & Sort Mode (Organize) ---

    fun setSortMode(mode: String, currentUnpinnedOrder: List<String>) {
        val normalized = RoomSortMode.normalize(mode)
        if (!nativeActive) {
            updateLocalOrganization { RoomOrganizationEngine.applyLocalSortMode(it, normalized, currentUnpinnedOrder) }
            return
        }
        runOrganizeAction(
            type = "rooms.setSortMode",
            payload = buildJsonObject {
                put("sort_mode", normalized)
                put("current_unpinned_order", JsonArray(currentUnpinnedOrder.map { JsonPrimitive(it) }))
            },
        )
    }

    fun toggleSectionCollapse(sectionId: String) {
        val cleanId = sectionId.trim()
        if (cleanId.isEmpty()) return
        if (!nativeActive) {
            updateLocalOrganization { RoomOrganizationEngine.applyLocalToggleCollapse(it, cleanId) }
            return
        }
        // Optimistic flip for instant tactile collapse, confirmed by Go snapshot.
        updateLocalOrganization { RoomOrganizationEngine.applyLocalToggleCollapse(it, cleanId) }
        runOrganizeAction(
            type = "rooms.section.toggleCollapse",
            payload = buildJsonObject { put("section_id", cleanId) },
        )
    }

    fun createSection(name: String, initialRoomId: String = "", onSuccess: () -> Unit = {}) {
        clearEditorError()
        if (!nativeActive) {
            val cur = currentState().roomsScope.organization
            val (next, errCode) = RoomOrganizationEngine.applyLocalCreateSection(cur, name, initialRoomId)
            if (next == null) {
                _organize.update { it.copy(editorErrorCode = errCode, editorErrorMessage = null) }
                return
            }
            applyOrganization(next)
            showToast(strings(R.string.room_admin_toast_section_created).format(name.trim()), null, false, null)
            onSuccess()
            return
        }
        runOrganizeAction(
            type = "rooms.section.create",
            payload = buildJsonObject {
                put("name", name)
                if (initialRoomId.isNotBlank()) put("initial_room_id", initialRoomId.trim())
            },
            captureEditorError = true,
            onOk = {
                showToast(strings(R.string.room_admin_toast_section_created).format(name.trim()), null, false, null)
                onSuccess()
            },
        )
    }

    fun renameSection(sectionId: String, name: String, onSuccess: () -> Unit = {}) {
        clearEditorError()
        if (!nativeActive) {
            val cur = currentState().roomsScope.organization
            val (next, errCode) = RoomOrganizationEngine.applyLocalRenameSection(cur, sectionId, name)
            if (next == null) {
                _organize.update { it.copy(editorErrorCode = errCode, editorErrorMessage = null) }
                return
            }
            applyOrganization(next)
            showToast(strings(R.string.room_admin_toast_section_renamed).format(name.trim()), null, false, null)
            onSuccess()
            return
        }
        runOrganizeAction(
            type = "rooms.section.rename",
            payload = buildJsonObject {
                put("section_id", sectionId.trim())
                put("name", name)
            },
            captureEditorError = true,
            onOk = {
                showToast(strings(R.string.room_admin_toast_section_renamed).format(name.trim()), null, false, null)
                onSuccess()
            },
        )
    }

    fun deleteSection(sectionId: String, sectionName: String) {
        if (!nativeActive) {
            updateLocalOrganization { RoomOrganizationEngine.applyLocalDeleteSection(it, sectionId) }
            showToast(strings(R.string.room_admin_toast_section_deleted).format(sectionName), null, false, null)
            return
        }
        runOrganizeAction(
            type = "rooms.section.delete",
            payload = buildJsonObject { put("section_id", sectionId.trim()) },
            onOk = {
                showToast(strings(R.string.room_admin_toast_section_deleted).format(sectionName), null, false, null)
            },
        )
    }

    fun assignRoomToSection(roomId: String, targetSectionId: String, targetSectionName: String?) {
        val toastMsg = if (targetSectionId.isBlank()) {
            strings(R.string.room_admin_toast_removed_from_section)
        } else {
            strings(R.string.room_admin_toast_moved_to_section).format(targetSectionName.orEmpty().ifBlank { targetSectionId })
        }
        if (!nativeActive) {
            updateLocalOrganization { RoomOrganizationEngine.applyLocalAssignRoom(it, roomId, targetSectionId) }
            showToast(toastMsg, null, false, null)
            return
        }
        runOrganizeAction(
            type = "rooms.section.assign",
            payload = buildJsonObject {
                put("room_id", roomId.trim())
                put("section_id", targetSectionId.trim())
            },
            onOk = { showToast(toastMsg, null, false, null) },
        )
    }

    fun moveRoomInSection(
        roomId: String,
        section: RoomSectionUi,
        allVisibleUnpinnedIds: List<String>,
        direction: String,
    ) {
        if (!nativeActive) {
            val (next, switched) = RoomOrganizationEngine.applyLocalMoveRoom(
                currentState().roomsScope.organization,
                roomId,
                section,
                allVisibleUnpinnedIds,
                direction,
            )
            applyOrganization(next)
            if (switched) {
                showToast(strings(R.string.room_admin_toast_switched_manual), null, false, null)
            }
            return
        }
        runOrganizeAction(
            type = "rooms.section.move",
            payload = buildJsonObject {
                put("room_id", roomId.trim())
                put("section_kind", section.kind.wireValue)
                if (section.customSectionId.isNotBlank()) put("custom_section_id", section.customSectionId)
                put("section_room_ids", JsonArray(section.rooms.map { JsonPrimitive(it.id) }))
                put("all_visible_unpinned_ids", JsonArray(allVisibleUnpinnedIds.map { JsonPrimitive(it) }))
                put("direction", direction)
            },
            onOk = { resp ->
                val switched = ((resp.data as? JsonObject)?.get("switched_to_manual") as? JsonPrimitive)?.booleanOrNull == true
                if (switched) {
                    showToast(strings(R.string.room_admin_toast_switched_manual), null, false, null)
                }
            },
        )
    }

    fun moveCustomSection(sectionId: String, direction: String) {
        if (!nativeActive) {
            updateLocalOrganization { RoomOrganizationEngine.applyLocalMoveCustomSection(it, sectionId, direction) }
            return
        }
        runOrganizeAction(
            type = "rooms.section.move",
            payload = buildJsonObject {
                put("section_id", sectionId.trim())
                put("direction", direction)
            },
        )
    }

    private fun runOrganizeAction(
        type: String,
        payload: JsonObject,
        captureEditorError: Boolean = false,
        onOk: (ActionResponseDto) -> Unit = {},
    ) {
        _organize.update { it.copy(busy = true) }
        scope.launch(ioDispatcher) {
            try {
                val resp = dispatch(type, payload)
                if (resp.ok) {
                    val orgEl = (resp.data as? JsonObject)?.get("organization")
                    val decoded = orgEl?.let { el ->
                        runCatching { CoreBridgeJson.decodeFromJsonElement<RoomSidebarOrganizationDto>(el) }.getOrNull()
                    }
                    if (decoded != null) {
                        applyOrganization(decoded)
                    }
                    refresh(listOf("rooms"))
                    withContext(callbackDispatcher) { onOk(resp) }
                } else if (captureEditorError) {
                    _organize.update {
                        it.copy(
                            editorErrorCode = resp.code,
                            editorErrorMessage = resp.message,
                        )
                    }
                } else {
                    val msg = resp.message?.takeIf { it.isNotBlank() } ?: strings(R.string.room_admin_action_failed)
                    showToast(msg, null, true, null)
                    refresh(listOf("rooms"))
                }
            } finally {
                _organize.update { it.copy(busy = false) }
            }
        }
    }

    private fun showArchiveToast(roomId: String, label: String, archived: Boolean, allowUndo: Boolean) {
        if (archived) {
            showToast(
                strings(R.string.room_admin_toast_archived).format(label),
                if (allowUndo) strings(R.string.common_undo) else null,
                false,
                if (allowUndo) {
                    { setRoomArchive(roomId, label, archived = false, allowUndo = false) }
                } else {
                    null
                },
            )
        } else {
            showToast(strings(R.string.room_admin_toast_restored).format(label), null, false, null)
        }
    }

    private fun updateLocalOrganization(transform: (RoomSidebarOrganizationDto) -> RoomSidebarOrganizationDto) {
        updateState { st ->
            st.copy(roomsScope = st.roomsScope.copy(organization = transform(st.roomsScope.organization)))
        }
    }

    private fun applyOrganization(org: RoomSidebarOrganizationDto) {
        updateState { st ->
            st.copy(roomsScope = st.roomsScope.copy(organization = org))
        }
    }

    private fun buildPreviewInspect(roomId: String, existing: RoomInspectDto?): RoomInspectDto {
        val st = currentState()
        val room = st.roomsScope.rooms.firstOrNull { it.id == roomId } ?: existing?.room
        if (existing != null && existing.roomId == roomId) {
            return existing.copy(room = room)
        }
        val owner = ActorRefDto(id = "act_alex", tenantId = st.core.tenantId ?: "ten_demo", kind = "human", displayName = "Alex")
        val members = buildList {
            add(RoomMemberDto(roomId = roomId, actor = owner, addedBy = owner, role = "owner"))
            room?.memberPreview.orEmpty().filter { it.id != owner.id }.forEach { peer ->
                add(RoomMemberDto(roomId = roomId, actor = peer, addedBy = owner, role = "member"))
            }
        }
        val pins = st.activeRoomDetail?.takeIf { it.roomId == roomId }?.messages?.take(1).orEmpty()
        val docs = if (room?.isGroup == true) {
            listOf(
                RemoteDocumentDto(
                    id = "doc_preview_$roomId",
                    title = "${room.name} Notes",
                    format = "markdown",
                    status = "ready",
                    updatedAt = room.updatedAt,
                ),
            )
        } else {
            emptyList()
        }
        val teamMd = if (room?.isGroup == true) {
            val goal = room.description?.takeIf { it.isNotBlank() } ?: "Coordinate tasks and approvals cleanly"
            TeamMdDocumentDto(
                collaboratePattern = "hub_and_spoke",
                taskGoal = goal,
                rawMarkdown = "# ${room.name}\n\n- **Goal:** $goal\n- Keep updates concise and verifiable.",
                revision = 1L,
            )
        } else {
            null
        }
        return RoomInspectDto(
            roomId = roomId,
            room = room,
            members = members,
            pins = pins,
            documents = docs,
            teamMd = teamMd,
            shares = emptyList(),
            contextTelemetry = RoomContextTelemetryListDto(
                roomId = roomId,
                items = TelemetryPreviewFixtures.roomContextItems(),
            ),
            actorAvatars = st.libraryScope.actorAvatars + st.roomsScope.actorAvatars,
        )
    }
}
