package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.decodeFromJsonElement
import dev.oldwinter.lingerx.R
import kotlinx.serialization.json.JsonObject

internal fun deliveryLabel(status: String?): Int = when (status) {
    "succeeded" -> R.string.graphite_draft_success
    "failed" -> R.string.graphite_draft_failed
    "denied", "canceled", "cancelled", "expired" -> R.string.graphite_draft_cancelled
    else -> R.string.graphite_draft_unknown
}

internal fun ActionResponseDto.deliveryStatus(roomId: String, decisionId: String): String? {
    if (!ok) return null
    val element = (data as? JsonObject)?.get("message") ?: return null
    val message = runCatching { CoreBridgeJson.decodeFromJsonElement<MessageDto>(element) }.getOrNull()
    return message?.takeIf { it.roomId == roomId }?.card?.takeIf {
        it.decisionId == decisionId && it.kind == "connector_write" && it.cardType == "decision_requested"
    }?.status
}

internal data class OutboundAttempt(
    val scope: WorkIdentityScopeKey,
    val roomId: String,
    val decisionId: String,
    val version: Long,
) {
    fun validIn(state: LingerUiState, submission: DecisionSubmission): Boolean {
        if (!scope.nativeCoreActive || scope.demoMode || scope != state.identityKey() ||
            scope.hostId == null || scope.tenantId == null || scope.actorId == null || scope.accountId == null ||
            state.core.biometricLocked || !state.core.online || !state.core.isConnected ||
            submission.expectedVersion != version || !submission.outbound
        ) return false
        val room = state.roomsScope.rooms.singleOrNull { it.id == roomId } ?: return false
        if (room.isLeft || room.tenantId != scope.tenantId) return false
        val active = state.activeRoomDetail?.takeIf { it.roomId == roomId }?.messages.orEmpty()
            .filter { it.roomId == roomId && (it.tenantId.isBlank() || it.tenantId == scope.tenantId) }
            .mapNotNull { it.card }.filter { it.decisionId == decisionId }
        val live = state.liveScope.pendingDecisions.filter {
            it.roomId == roomId && it.card.decisionId == decisionId
        }.map { it.card }
        val cards = active + live
        return cards.isNotEmpty() && cards.all {
            it.payloadDigest == submission.expectedDigest &&
                submission.sanitizedFor(it.decodeTyped(), scope.actorId) == submission
        }
    }
}
