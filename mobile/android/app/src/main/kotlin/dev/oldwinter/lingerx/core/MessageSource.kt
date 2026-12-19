package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.decodeFromJsonElement
import dev.oldwinter.lingerx.R

/** IDs come from the same structured record. A target room is never substituted for an origin. */
data class MessageSource(
    val roomId: String,
    val messageId: String,
    val tenantId: String = "",
    val decisionId: String? = null,
) {
    fun unavailableReason(state: LingerUiState): Int? {
        val core = state.core
        val tenant = core.tenantId?.ifBlank { null } ?: core.activeHost?.tenantId
        val room = state.roomsScope.rooms.singleOrNull { it.id == roomId }
        return when {
            roomId.isBlank() || messageId.isBlank() -> R.string.graphite_missing
            !core.demoMode && (!core.online || !core.isConnected) -> R.string.graphite_offline
            room == null || room.isLeft || core.currentActorId().isBlank() -> R.string.graphite_access
            !core.demoMode && (tenant.isNullOrBlank() || core.activeHost?.id.isNullOrBlank()) -> R.string.graphite_access
            !tenant.isNullOrBlank() && room.tenantId != tenant -> R.string.graphite_access
            tenantId.isNotBlank() && room.tenantId != tenantId -> R.string.graphite_access
            else -> null
        }
    }

    fun matches(message: MessageDto, room: RoomListItemDto): Boolean =
        room.id == roomId && message.roomId == roomId && message.id == messageId &&
            (message.tenantId.isBlank() || message.tenantId == room.tenantId) &&
            (decisionId == null || decisionId.isNotBlank() && message.card?.decisionId == decisionId)
}

fun PendingDecisionDto.source() = MessageSource(roomId, messageId, decisionId = card.decisionId)
fun WorkItemRecordDto.source() = MessageSource(originRoomId.orEmpty(), originMessageId.orEmpty(), tenantId)
fun RoutineRunDto.source() = MessageSource(roomId, messageId.orEmpty(), tenantId)

internal fun LingerUiState.identityKey() = WorkIdentityScopeKey.from(nativeCoreActive, core)

internal fun TenantRunningTaskDto.resolveSource(): MessageSource? {
    if (workItemId.isBlank() || originRoomId.isBlank()) return null
    val response = CoreBridge.dispatch("work.detail", buildJsonObject { put("work_item_id", workItemId) })
    val item = response.data?.takeIf { response.ok }?.let {
        runCatching { CoreBridgeJson.decodeFromJsonElement<WorkItemDetailDto>(it).item }.getOrNull()
    }
    return item?.takeIf { it.id == workItemId && it.originRoomId == originRoomId }?.source()
}

internal data class SourcePage(val detail: RoomDetailScopeDto? = null, val error: Int? = null)

internal fun MessageSource.loadPage(older: Boolean): SourcePage {
    val response = CoreBridge.dispatch("rooms.loadMessages", buildJsonObject {
        put("room_id", roomId)
        put("older", older)
    })
    if (!response.ok) {
        return SourcePage(error = when (response.code) {
            "FORBIDDEN", "UNAUTHORIZED", "PERMISSION_DENIED" -> R.string.graphite_access
            "NOT_CONNECTED", "OFFLINE", "HOST_OFFLINE", "TIMEOUT" -> R.string.graphite_offline
            else -> R.string.graphite_missing
        })
    }
    val key = "room:$roomId"
    val detail = CoreBridge.snapshot(scopes = listOf(key)).data[key]?.let {
        runCatching { CoreBridgeJson.decodeFromJsonElement<RoomDetailScopeDto>(it) }.getOrNull()
    }
    return SourcePage(detail)
}
