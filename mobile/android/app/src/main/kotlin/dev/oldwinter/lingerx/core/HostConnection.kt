package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal fun LingerUiState.canRefreshFrom(origin: LingerUiState): Boolean =
    nativeCoreActive && !core.suspended && !core.biometricLocked && !busy && !restricted &&
        !awaitingRelayApproval && pendingPairConfirmation == null && core.demoMode == origin.core.demoMode &&
        identityKey() == origin.identityKey() &&
        (core.demoMode || core.phase == "connected" && origin.core.activeHost?.sameProfile(reconnectTarget()) == true)

// All operations run on IO under the client mutex. The Go bridge can partially
// change the active profile even if a relay handshake ultimately fails.
internal class HostConnection(
    private val dispatch: (String, JsonElement?) -> ActionResponseDto,
    private val reset: () -> Unit,
    private val permits: (HostProfileDto) -> Boolean,
    private val locked: () -> Boolean,
) {
    fun disconnect(): Boolean {
        if (!dispatch("host.disconnect", null).ok) return false
        reset()
        return true
    }

    fun refresh(current: () -> Boolean): ActionResponseDto? {
        if (locked() || !current()) return null
        return dispatch("host.refresh", null).takeIf { !locked() && current() }
    }

    // Back can leave Connect while this waits for the client mutex. Recheck
    // the actual failed profile, which the UI deliberately no longer exposes.
    fun releaseEndedPair(
        target: HostProfileDto,
        snapshot: () -> CoreScopeDto?,
        state: () -> LingerUiState,
        current: () -> Boolean,
    ) {
        if (target.id.isBlank() || !current()) return
        val actual = snapshot() ?: return
        val now = state()
        if (actual.pairingEnded && actual.activeHost == target && now.core.phase == actual.phase &&
            now.core.pairingEnded && now.core.activeHost == null && !now.restricted && current()) {
            dispatch("host.disconnect", null)
        }
    }

    fun connect(host: HostProfileDto, replace: Boolean, current: () -> Boolean = { true }): ActionResponseDto {
        if (locked() || !current() || replace && !disconnect()) return ActionResponseDto()
        if (locked() || !current()) return ActionResponseDto()
        if (!permits(host)) {
            if (!replace) dispatch("host.disconnect", null)
            return ActionResponseDto()
        }
        if (locked() || !current()) return ActionResponseDto()
        val response = dispatch("host.connect", buildJsonObject { put("host_id", host.id) })
        if (locked() || !current()) {
            disconnect()
            return ActionResponseDto()
        }
        return response
    }

    fun authenticate(
        origin: CoreScopeDto,
        relay: Boolean,
        request: () -> ActionResponseDto,
        snapshot: () -> CoreScopeDto?,
        cancelled: () -> Boolean,
        markPending: (HostProfileDto) -> Boolean,
        fromUri: Boolean = false,
    ): ActionResponseDto {
        if (locked() || cancelled()) return ActionResponseDto()
        val original = origin.activeHost?.takeUnless { origin.demoMode }
        // Relay takes ownership before the confirmation code is displayed.
        // It cannot be disconnected again while waiting for approval.
        // Pairing replaces Go's client itself. Close the previous store first
        // so a successful, possibly still hydrating client stays connected.
        val prepared = original != null
        if (prepared && !disconnect()) return ActionResponseDto()
        if (locked() || cancelled()) return ActionResponseDto()
        val response = request()
        val actual = snapshot()
        // Disconnect leaves the configured profile selected. A failed
        // request can therefore return the untouched original. Inspecting it
        // must not force a previously verified cache to require a new Me.
        val inspected = actual?.activeHost?.takeUnless { actual.demoMode }
        val unchanged = !response.ok && original != null && actual != null &&
            original == inspected && original.identified() && actual.phase == "disconnected" &&
            actual.identity == null && actual.tenantId.isNullOrBlank() && !actual.offlineViewingCache &&
            actual.relayPendingCode.isBlank() && original.unchangedAfterFailure(relay, fromUri)
        val candidate = inspected ?: original.takeIf { actual == null }
        if (!unchanged && candidate != null && !markPending(candidate)) {
            disconnect()
            return ActionResponseDto()
        }
        val failed = actual?.pairingEnded == true && !actual.transientError.isNullOrBlank()
        if (!response.ok || cancelled() || locked() || actual?.activeHost == null || failed) {
            if (!(origin.demoMode && actual?.demoMode == true) && disconnect() && !locked() && !cancelled()) {
                if (origin.demoMode) dispatch("demo.enable", null)
                else if (original != null) connect(original, replace = false) { !cancelled() }
            }
            return if (!response.ok) response else ActionResponseDto(message = actual?.transientError)
        }
        val selected = actual.activeHost
        val pending = actual.identity == null || actual.relayPendingCode.isNotBlank()
        if (selected.id.isBlank() || !pending && !permits(selected) || cancelled() || locked()) {
            dispatch("host.disconnect", null)
            return ActionResponseDto()
        }
        return response
    }

    private fun HostProfileDto.unchangedAfterFailure(relay: Boolean, fromUri: Boolean): Boolean {
        // Relay can change its key before UpsertHost. PIN, LAN and Direct
        // replace added_at and reset last_connected_at before saving a
        // secret. Compare the same profile on both sides of this operation
        // only. Neither field establishes ownership or clears an earlier check.
        // pair.withUri lets Go choose either transport independently of
        // Android's stricter preview parser. Only withRelayUri forces Relay.
        if ((relay || fromUri) && id.startsWith("relay_")) return false
        if (relay) return true
        return !addedAt.isNullOrBlank() && !lastConnectedAt.isNullOrBlank() &&
            lastConnectedAt != "0001-01-01T00:00:00Z"
    }
}
