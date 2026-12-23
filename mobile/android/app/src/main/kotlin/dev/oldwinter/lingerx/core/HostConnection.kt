package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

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

    fun connect(host: HostProfileDto, replace: Boolean, current: () -> Boolean = { true }): ActionResponseDto {
        if (locked() || !current() || replace && !disconnect()) return ActionResponseDto()
        if (locked() || !permits(host) || locked() || !current()) return ActionResponseDto()
        return dispatch("host.connect", buildJsonObject { put("host_id", host.id) })
    }

    fun authenticate(
        origin: CoreScopeDto,
        relay: Boolean,
        request: () -> ActionResponseDto,
        snapshot: () -> CoreScopeDto?,
        cancelled: () -> Boolean,
    ): ActionResponseDto {
        if (locked() || cancelled()) return ActionResponseDto()
        val original = origin.activeHost?.takeUnless { origin.demoMode }
        // Relay takes ownership before the confirmation code is displayed.
        // It cannot be disconnected again while waiting for approval.
        val prepared = relay && original != null
        if (prepared && !disconnect()) return ActionResponseDto()
        val response = if (locked() || cancelled()) ActionResponseDto() else request()
        val actual = snapshot()
        if (!response.ok || cancelled() || locked() || actual == null) {
            val unchanged = !prepared && actual != null && (origin.demoMode && actual.demoMode ||
                original != null && original.sameProfile(actual.activeHost) &&
                    actual.identity?.account?.id == original.accountId && actual.isConnected)
            if (!unchanged && disconnect() && !locked()) {
                if (origin.demoMode) dispatch("demo.enable", null)
                else if (original != null) connect(original, replace = false)
            }
            return if (!response.ok) response else ActionResponseDto()
        }
        val selected = actual.activeHost ?: return ActionResponseDto()
        if (prepared || original == null) {
            if (!permits(selected)) {
                dispatch("host.disconnect", null)
                return ActionResponseDto()
            }
            return response
        }
        // Pair and direct login switch Go's client without clearing private
        // snapshots. Reopen the saved profile only after the clean boundary.
        val result = connect(selected, replace = true) { !cancelled() }
        if (!result.ok && !locked() && original.id != selected.id && disconnect()) {
            connect(original, replace = false)
        }
        return result
    }
}
