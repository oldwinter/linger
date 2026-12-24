package dev.oldwinter.lingerx.core

import java.io.File

// Legacy cores open a SQLite file per sanitized host ID and update the saved profile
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

    // PIN pairing doesn't reveal the host ID until after the native call has
    // created its database. Record the pre-call inventory before crossing JNI.
    // A receipt is evidence of absence, never authority to read the store.
    private val inventoryKey = "before-pair"
    private var unowned = emptySet<String>()
    private var inventoryFailed = false

    private fun inventory(cache: File): Map<String, File>? {
        if (!cache.exists()) return emptyMap()
        return cache.listFiles()?.mapNotNull {
            val name = it.name.removeSuffix("-wal").removeSuffix("-shm").removeSuffix("-journal")
            if (!name.endsWith(".sqlite")) null else slot(name.removeSuffix(".sqlite")) to File(cache, name)
        }?.toMap()
    }

    fun beginPairing(cache: File): Boolean {
        val existing = inventory(cache) ?: return false
        for ((key, store) in existing) {
            // A cancelled pairing can leave an empty, still-unbound DB.
            // Recheck it before a different handshake can touch the slot.
            if (read(key) == null && (read("new-$key") == null || !emptyPairStore(store)) &&
                !bind(key, "unverified")) return false
        }
        return !inventoryFailed && unowned.isEmpty() &&
            bind(inventoryKey, "v1," + existing.keys.joinToString(","))
    }

    fun finishPairing() = bind(inventoryKey, "")

    fun unknown(id: String): Boolean {
        val key = slot(id)
        val receipt = read("new-$key")
        return id.isBlank() || inventoryFailed || key in unowned || read(key) == "unverified" ||
            receipt != null && receipt != localKey("new", id)
    }

    fun rememberSaved(hosts: List<HostProfileDto>, cache: File, empty: (File) -> Boolean = ::emptyPairStore) {
        val existing = inventory(cache) ?: run { inventoryFailed = true; return }
        val previous = read(inventoryKey)?.takeIf { it.startsWith("v1,") }?.split(',')?.drop(1)?.toSet()
        val created = previous?.let { (existing.keys - it).singleOrNull() }
        val saved = hosts.groupBy { slot(it.id) }
        unowned = existing.keys.filterTo(mutableSetOf()) { key ->
            if (read(key) != null) return@filterTo false
            val profile = saved[key]?.singleOrNull()
            val receipt = "new-$key"
            val proof = read(receipt)
            val fresh = profile?.let { localKey("new", it.id) }
            // A second interruption must not turn an abandoned pairing into
            // an owner. Confirm the schema and absence of private rows on IO
            // while the client is closed, including queued changes and drafts.
            if (fresh != null && (created == key || proof == fresh) && empty(existing.getValue(key))) {
                return@filterTo !bind(receipt, fresh)
            }
            // A matching filename and saved profile cannot prove who wrote
            // existing rows. Retain the database and quarantine this slot.
            !bind(key, "unverified")
        }
        if (previous != null && unowned.isEmpty()) finishPairing()
    }

    fun pending(host: HostProfileDto): Boolean {
        val key = slot(host.id)
        val inventory = read(inventoryKey)?.split(',')
        if (inventory?.firstOrNull() == "v1" && key !in inventory && read(key) == null &&
            !bind("new-$key", localKey("new", host.id))) return false
        return bind("check-$key", "yes")
    }

    fun awaitingMe(host: HostProfileDto) = read("check-" + slot(host.id)) == "yes"

    fun needsIdentity(host: HostProfileDto) = !host.identified() || awaitingMe(host) ||
        read(slot(host.id)) == null && read("new-" + slot(host.id)) != null

    // Called only from serialized snapshot reads on IO.
    fun accepts(core: CoreScopeDto): Boolean {
        if (!core.hasWorkspaceOwner() || core.activeHost?.let { unknown(it.id) } != false) return false
        if (core.identity == null && core.activeHost?.let(::needsIdentity) == true) return false
        val key = WorkIdentityScopeKey.from(true, core)
        val host = key.hostId ?: return false
        val tenant = key.tenantId ?: return false
        val account = key.accountId ?: return false
        val slot = slot(host)
        val owner = localKey("profile", host, tenant, account)
        val accepted = read(slot)?.let { it == owner } ?: (!inventoryFailed && slot !in unowned && bind(slot, owner))
        if (accepted && core.identity != null && read("check-$slot") == "yes") bind("check-$slot", "")
        return accepted
    }
}

internal fun LingerUiState.afterNativeDisconnect(): LingerUiState =
    withWorkspaceCore(CoreScopeDto(prefs = core.prefs, systemDark = core.systemDark,
        activeLocale = core.activeLocale, biometricLocked = core.biometricLocked, suspended = core.suspended,
        workspaceVerified = if (core.usesWorkspaceContract) false else null, online = false)).copy(workspaceBlocked = false, unverifiedStore = false, conflictingHost = null,
            verifyingHost = null, roomAccess = null, awaitingRelayApproval = false)
