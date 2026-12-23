package dev.oldwinter.lingerx.core

import java.io.File

// Go opens one SQLite file per sanitized host ID and updates the saved profile
// when Me returns. Pin the original owner separately so a reused ID cannot
// relabel old messages, even after another app start. Persist opaque keys only.
internal class HostCacheOwners(
    private val read: (String) -> String?,
    private val bind: (String, String) -> Boolean,
) {
    private fun file(host: String) = host.replace('/', '_').replace('\\', '_').replace(':', '_')
    private fun slot(host: String) = localKey("cache", file(host))
    private fun owner(host: HostProfileDto) = if (host.identified())
        localKey("profile", host.id, host.tenantId!!, host.accountId!!) else null

    fun permits(host: HostProfileDto): Boolean {
        if (host.id.isBlank()) return false
        val pinned = read(slot(host.id)) ?: return !inventoryFailed && slot(host.id) !in unowned
        return pinned == owner(host)
    }

    // A login may create a brand new database, but must never label an
    // unowned existing file with the account returned from that login.
    private var unowned = emptySet<String>()
    private var inventoryFailed = false

    fun rememberSaved(hosts: List<HostProfileDto>, cache: File) {
        if (!cache.exists()) return
        val files = cache.list() ?: run { inventoryFailed = true; return }
        val existing = files.filter { it.endsWith(".sqlite") }.map { slot(it.removeSuffix(".sqlite")) }.toSet()
        val saved = hosts.groupBy { slot(it.id) }
        unowned = existing.filterTo(mutableSetOf()) { key ->
            if (read(key) != null) return@filterTo false
            val profile = saved[key]?.singleOrNull()
            val original = profile?.let(::owner)
            // Remember a pre-existing orphan across process death. The next
            // login may have already replaced the profile on disk.
            !bind(key, original ?: "unverified")
        }
    }

    // Called only from serialized snapshot reads on IO.
    fun accepts(core: CoreScopeDto): Boolean {
        val key = WorkIdentityScopeKey.from(true, core)
        val host = key.hostId ?: return false
        val tenant = key.tenantId ?: return false
        val account = key.accountId ?: return false
        val slot = slot(host)
        val owner = localKey("profile", host, tenant, account)
        return read(slot)?.let { it == owner } ?: (!inventoryFailed && slot !in unowned && bind(slot, owner))
    }
}

internal fun LingerUiState.afterNativeDisconnect(): LingerUiState =
    withWorkspaceCore(CoreScopeDto(prefs = core.prefs, systemDark = core.systemDark,
        activeLocale = core.activeLocale, biometricLocked = core.biometricLocked, suspended = core.suspended,
        online = false)).copy(workspaceBlocked = false, conflictingHost = null, roomAccess = null)
