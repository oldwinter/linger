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

internal fun HostProfileDto.matchesNotificationHost(value: String) =
    value == id || notificationId() == value.lowercase()

internal fun HostProfileDto.sameProfile(other: HostProfileDto?) = other != null &&
    id == other.id && tenantId == other.tenantId && accountId == other.accountId

internal fun HostProfileDto.identified() =
    id.isNotBlank() && !tenantId.isNullOrBlank() && !accountId.isNullOrBlank()

internal fun HostProfileDto.hydratesTo(other: HostProfileDto?) = other != null && id.isNotBlank() && id == other.id &&
    (tenantId.isNullOrBlank() || tenantId == other.tenantId) &&
    (accountId.isNullOrBlank() || accountId == other.accountId)

internal val LingerUiState.restricted get() = workspaceBlocked || verifyingHost != null

// A saved computer is a choice, never an instruction to connect. Returning
// to the empty feed exposes the same picker used after an explicit disconnect.
internal fun LingerUiState.connectBackDestination(): AppRoute? {
    if (route !is AppRoute.Connect || restricted || core.biometricLocked || core.suspended ||
        awaitingRelayApproval || core.relayPendingCode.isNotBlank() || pendingPairConfirmation != null) return null
    connectReturnRoute?.let { return it }
    if (core.isConnected || switchableHosts(includeOtherAccounts = true).isNotEmpty()) {
        return AppRoute.Main(RootTab.FEED)
    }
    return null
}

// RemoveHost nominates another saved profile. Only the core projection,
// after WorkspaceSnapshot has removed idle candidates, owns a visit.
internal fun LingerUiState.reconnectTarget(): HostProfileDto? {
    if (!nativeCoreActive || busy || restricted || core.biometricLocked || core.suspended ||
        core.demoMode || awaitingRelayApproval || pendingPairConfirmation != null) return null
    val host = core.activeHost ?: return null
    if (!host.identified() || !host.sameProfile(settingsScope.activeHost) ||
        !host.sameProfile(settingsScope.hosts.singleOrNull { it.id == host.id }) ||
        !core.tenantId.isNullOrBlank() && host.tenantId != core.tenantId ||
        core.identity != null && !core.hasWorkspaceOwner()) return null
    return host
}

// Only the initial selection is eligible for automatic connection. A later
// settings snapshot can promote a different computer after unpairing.
internal fun LingerUiState.canStartHost(original: HostProfileDto): Boolean =
    nativeCoreActive && !busy && !restricted && !core.biometricLocked && !core.suspended &&
        !core.demoMode && core.activeHost == null && core.phase == "disconnected" &&
        route is AppRoute.Main && !awaitingRelayApproval && pendingPairConfirmation == null &&
        original.sameProfile(settingsScope.activeHost) &&
        original.sameProfile(settingsScope.hosts.singleOrNull { it.id == original.id })

// A warm notification can arrive between onStop and onStart. Keep only the
// target and visit metadata needed to revalidate it, never a workspace snapshot.
internal class PendingPush private constructor(
    private val payload: String,
    private val ticket: Long,
    private val target: PushDestination?,
    private val owner: WorkIdentityScopeKey?,
    private val route: AppRoute?,
    private val selected: HostProfileDto?,
) {
    fun resolve(state: LingerUiState, current: Long): PushDestination? {
        if (ticket != current || state.core.suspended || state.pendingPairConfirmation != null) return null
        val destination = PushDestination.resolve(payload, state) ?: return null
        if (target != null && (!canResume(state) || route !== state.route || owner != state.identityKey() ||
                selected?.sameProfile(state.settingsScope.activeHost) != true || !target.host.sameProfile(destination.host) ||
                target.roomId != destination.roomId)) return null
        return destination
    }

    companion object {
        private fun canResume(state: LingerUiState) = state.core.hasWorkspaceOwner() &&
            state.settingsScope.activeHost?.sameProfile(state.core.activeHost) == true &&
            state.core.phase in setOf("connected", "connecting", "reconnecting")

        fun defer(payload: String, state: LingerUiState, ticket: Long): PendingPush? {
            if (state.core.biometricLocked || state.restricted || state.busy || state.pendingPairConfirmation != null) return null
            if (!state.nativeCoreActive) return PendingPush(payload, ticket, null, null, null, null)
            if (!canResume(state)) return null
            val target = PushDestination.resolve(payload, state) ?: return null
            return PendingPush(payload, ticket, target, state.identityKey(), state.route, state.settingsScope.activeHost)
        }
    }
}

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
                hosts.singleOrNull { it.matchesNotificationHost(id) }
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
