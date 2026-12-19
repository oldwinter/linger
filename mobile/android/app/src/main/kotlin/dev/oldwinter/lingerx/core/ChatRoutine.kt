package dev.oldwinter.lingerx.core

/** A manual action on a persisted reply or delivered attachment. No message content is retained. */
internal fun MessageDto.canStartRoutine(room: RoomListItemDto?, actorId: String): Boolean {
    if (room == null || room.isArchived || room.isLeft || (!room.isDirect && !room.isGroup)) return false
    if (roomId.isBlank() || roomId != room.id || tenantId.isBlank() || tenantId != room.tenantId ||
        id.isBlank() || (roomSeq ?: 0L) <= 0 || messageKind != "conversation" || card != null ||
        actorId.isBlank() || author.id.isBlank() || (author.tenantId.isNotBlank() && author.tenantId != tenantId)
    ) return false
    val agent = author.kind == "agent" && author.id != actorId
    return (agent && rawMessage.isNotBlank()) ||
        ((agent || author.id == actorId) && attachments.any { it.documentId.isNotBlank() })
}
