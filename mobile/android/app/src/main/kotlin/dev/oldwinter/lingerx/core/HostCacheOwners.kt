package dev.oldwinter.lingerx.core

// Go opens one SQLite file per sanitized host ID and updates the saved profile
// when Me returns. Pin the original owner separately so a reused ID cannot
// relabel old messages, even after another app start. Persist opaque keys only.
internal class HostCacheOwners(
    private val read: (String) -> String?,
    private val bind: (String, String) -> Boolean,
) {
    // Called only from serialized snapshot reads on IO.
    fun accepts(core: CoreScopeDto): Boolean {
        val key = WorkIdentityScopeKey.from(true, core)
        val host = key.hostId ?: return false
        val tenant = key.tenantId ?: return false
        val account = key.accountId ?: return false
        val file = host.replace('/', '_').replace('\\', '_').replace(':', '_')
        val slot = localKey("cache", file)
        val owner = localKey("profile", host, tenant, account)
        return read(slot)?.let { it == owner } ?: bind(slot, owner)
    }
}

internal fun LingerUiState.afterNativeDisconnect(): LingerUiState =
    withWorkspaceCore(CoreScopeDto(prefs = core.prefs, systemDark = core.systemDark,
        activeLocale = core.activeLocale, biometricLocked = core.biometricLocked, suspended = core.suspended,
        online = false)).copy(workspaceBlocked = false)
