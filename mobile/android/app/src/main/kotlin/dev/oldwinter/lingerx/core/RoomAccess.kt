package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put

// An inspection belongs to one visit. Never put a work room or thread into the
// dashboard, or use an entry in the message cache as permission to post.
class RoomAccess internal constructor(
    internal val owner: WorkIdentityScopeKey,
    internal val chat: AppRoute.RoomChat,
    internal val room: RoomListItemDto,
    internal val verifiedWithoutListedParent: Boolean = false,
)

// Only unlisted conversations need the server's GetRoom result. A successful
// history read alone is insufficient: members who left still have history.
internal fun LingerUiState.inspectUnlistedRoom(chat: AppRoute.RoomChat): RoomAccess? {
    if (core.demoMode || !canUseBotOperations()) return null
    val response = CoreBridge.dispatch("rooms.inspect", buildJsonObject { put("room_id", chat.roomId) })
    val data = response.data?.takeIf { response.ok } ?: return null
    val inspect = runCatching { CoreBridgeJson.decodeFromJsonElement<RoomInspectDto>(data) }.getOrNull() ?: return null
    return inspectAccess(chat, inspect)
}

internal fun LingerUiState.roomForAccess(id: String): RoomListItemDto? {
    if (id.isBlank() || restricted || !core.hasWorkspaceOwner()) return null
    val key = identityKey()
    val listed = roomsScope.rooms.filter { it.id == id }
    if (listed.isNotEmpty()) return listed.singleOrNull()?.takeIf { it.tenantId == key.tenantId }
    val access = roomAccess ?: return null
    if (access.owner != key || access.room.id != id || access.room.tenantId != key.tenantId) return null
    val visit = when (val page = route) {
        is AppRoute.RoomChat -> page
        is AppRoute.Voice -> page.returnChat
        is AppRoute.RoomInspector -> page.returnChat
        is AppRoute.RunWatch -> page.returnChat
        else -> null
    }
    if (visit !== access.chat && (minimizedVoice?.takeIf { it.roomId == id }?.returnChat !== access.chat ||
            activeVoiceSession?.roomId != id)) return null
    return access.room
}

internal fun LingerUiState.participationRoom(id: String): RoomListItemDto? =
    roomForAccess(id)?.takeIf { !it.isArchived && !core.biometricLocked && !core.suspended &&
        (core.demoMode || canUseBotOperations()) }

// A single edge back to a usable connection. Subsequent room snapshots,
// including the result of the inspection, must not schedule another request.
internal fun LingerUiState.revalidationTarget(next: LingerUiState): AppRoute.RoomChat? {
    val chat = route as? AppRoute.RoomChat ?: return null
    if (chat !== next.route || next.core.demoMode || canUseBotOperations() || !next.canUseBotOperations() ||
        !sharesHistoryWith(next) || next.roomAccess != null || next.roomsScope.rooms.any { it.id == chat.roomId }) return null
    return chat
}

internal fun LingerUiState.inspectAccess(chat: AppRoute.RoomChat, inspect: RoomInspectDto): RoomAccess? {
    if (!canUseBotOperations() || core.demoMode || inspect.roomId != chat.roomId || inspect.errors.room.isNotBlank()) return null
    val room = inspect.room ?: return null
    val owner = identityKey()
    if (room.id.isBlank() || room.id != chat.roomId || room.tenantId != owner.tenantId ||
        chat.parentRoomId != null && room.parentRoomId != chat.parentRoomId) return null
    val member = inspect.errors.members.isBlank() && inspect.members.any {
        it.roomId == room.id && it.actor.id == owner.actorId && it.actor.tenantId == owner.tenantId
    }
    if (!room.isLeft && !room.isArchived && room.participation != RoomParticipation.JOINED &&
        !(room.participation == null && member)) return null
    if (room.kind == "thread") {
        if (room.parentRoomId.isNullOrBlank() || room.rootMessageId.isNullOrBlank()) return null
        val linked = threadAccess(chat)
        if (linked != null && room.rootMessageId != linked.room.rootMessageId) return null
    }
    return RoomAccess(owner, chat, room, verifiedWithoutListedParent = true)
}

// The offline demo has no account inspection endpoint. A live parent link
// can corroborate a root, but cannot override the server's membership result.
internal fun LingerUiState.threadAccess(chat: AppRoute.RoomChat): RoomAccess? {
    val parent = chat.parentRoomId ?: return null
    if (parent != (route as? AppRoute.RoomChat)?.roomId || parent == chat.roomId || !canWriteRoom(parent)) return null
    val tenant = identityKey().tenantId ?: return null
    val root = activeRoomDetail?.takeIf { it.roomId == parent }?.messages?.singleOrNull {
        it.roomId == parent && it.id.isNotBlank() && it.thread?.threadRoomId == chat.roomId &&
            (it.tenantId == tenant || core.demoMode && it.tenantId.isBlank())
    } ?: return null
    return RoomAccess(identityKey(), chat, RoomListItemDto(id = chat.roomId, tenantId = tenant,
        kind = "thread", parentRoomId = parent, rootMessageId = root.id),
        verifiedWithoutListedParent = roomAccess?.room?.id == parent)
}
