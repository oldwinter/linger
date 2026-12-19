package dev.oldwinter.lingerx.core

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
