package dev.oldwinter.lingerx.core

import java.security.MessageDigest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

private val pushId = Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
private val relayId = Regex("[a-f0-9]{32}")

// Match pushbridge.ResolveHostID, including older profiles without relay_host_id.
private fun HostProfileDto.notificationId(): String? {
    relayHostId?.trim()?.lowercase()?.takeIf(relayId::matches)?.let { return it }
    val key = PairUriPreviewParser.decode32ByteKey(hostPublicKey?.trim().orEmpty()) ?: return null
    return MessageDigest.getInstance("SHA-256").digest(key).toHexString(0, 16)
}

internal fun HostProfileDto.sameProfile(other: HostProfileDto?) = other != null &&
    id == other.id && tenantId == other.tenantId && accountId == other.accountId

internal fun HostProfileDto.identified() =
    id.isNotBlank() && !tenantId.isNullOrBlank() && !accountId.isNullOrBlank()

internal fun HostProfileDto.hydratesTo(other: HostProfileDto?) = other != null && id.isNotBlank() && id == other.id &&
    (tenantId.isNullOrBlank() || tenantId == other.tenantId) &&
    (accountId.isNullOrBlank() || accountId == other.accountId)

internal val LingerUiState.restricted get() = workspaceBlocked || verifyingHost != null

internal fun LingerUiState.sameVisitAfterHydration(next: LingerUiState): Boolean {
    if (next.route !== route || next.restricted || next.core.biometricLocked) return false
    val before = identityKey()
    val after = next.identityKey()
    if (before.hostId == null && after.hostId != null) {
        val saved = settingsScope.activeHost ?: return false
        return saved.identified() && saved.sameProfile(next.core.activeHost) &&
            after.accountId == saved.accountId && after.tenantId == saved.tenantId
    }
    return before == after || before.actorId == null && before.copy(actorId = after.actorId) == after &&
        (cachedActorId == null || cachedActorId == after.actorId)
}

// A duplicate mapping or an absent target must not route a notification to
// whichever host happens to be connected when authentication finishes.
internal data class PushDestination(val host: HostProfileDto, val roomId: String?) {
    fun alreadyConnecting(state: LingerUiState) = host.sameProfile(state.core.activeHost) &&
        state.core.phase in setOf("connected", "connecting", "reconnecting") && !state.restricted && !state.core.biometricLocked

    fun ready(state: LingerUiState) = state.canUseBotOperations() && !state.core.demoMode &&
        host.sameProfile(state.core.activeHost) && host.accountId == state.identityKey().accountId &&
        host.tenantId == state.identityKey().tenantId

    companion object {
        fun resolve(payload: String, state: LingerUiState): PushDestination? {
            if (!state.nativeCoreActive || state.core.demoMode || state.core.biometricLocked || state.busy || state.restricted) return null
            val top = runCatching { CoreBridgeJson.parseToJsonElement(payload) as? JsonObject }.getOrNull() ?: return null
            val data = (top["data"] as? JsonObject)?.also {
                if (listOf("kind", "host_id", "room_id", "decision_id", "event_id").any(top::containsKey)) return null
            } ?: top
            fun field(key: String) = (data[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            val hosts = state.settingsScope.hosts
            val host = if ("host_id" in data) {
                val id = field("host_id")?.takeIf(pushId::matches) ?: return null
                hosts.singleOrNull { it.id == id || it.notificationId() == id.lowercase() }
            } else hosts.singleOrNull()?.takeIf { it.sameProfile(state.core.activeHost ?: state.settingsScope.activeHost) }
            if (host == null || !host.identified()) return null
            val kind = field("kind").orEmpty()
            val room = field("room_id").orEmpty()
            if (kind.isEmpty() && room.isEmpty() && field("event_id").isNullOrBlank()) return null
            if (room.isNotEmpty() && !pushId.matches(room)) return null
            val live = kind == "decision" || kind == "terminal_blocked" || room.isEmpty() || room == "needs_you"
            return PushDestination(host, room.takeUnless { live })
        }
    }
}
