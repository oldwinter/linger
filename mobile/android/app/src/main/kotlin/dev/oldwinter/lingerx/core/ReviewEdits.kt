package dev.oldwinter.lingerx.core

import androidx.compose.runtime.mutableStateOf

/** Keep draft text in memory across activity recreation. Never serialize it into saved state. */
internal class ReviewEdits {
    private var current: Session? = null

    fun session(state: LingerUiState): Session? {
        val scope = state.identityKey()
        val allowed = !state.core.biometricLocked && (scope.demoMode ||
            (scope.nativeCoreActive && state.core.online && state.core.isConnected &&
                scope.actorId != null && scope.accountId != null && scope.tenantId != null && scope.hostId != null))
        if (!allowed || current?.scope != scope) current = null
        if (allowed && current == null) current = Session(scope)
        return current
    }

    class Session(val scope: WorkIdentityScopeKey) {
        private val edits = linkedMapOf<Pair<String, String>, Editor>()

        fun editor(roomId: String, card: DecisionCardDto, editable: Boolean): Editor? {
            val key = roomId to card.decisionId
            if (!editable || roomId.isBlank() || card.decisionId.isBlank() || scope.actorId != card.decisionOwner.id) {
                edits.remove(key)
                return null
            }
            edits[key]?.takeIf { it.version == card.version && it.digest == card.payloadDigest }?.let { return it }
            if (edits.size >= 16) edits.remove(edits.keys.first())
            return Editor(card.version, card.payloadDigest).also { edits[key] = it }
        }
    }

    class Editor(val version: Long, val digest: String?) {
        val editing = mutableStateOf(false)
        val revised = mutableStateOf<String?>(null)
    }
}
