package dev.oldwinter.lingerx.core

import java.io.File
import java.nio.file.Files
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class HostBoundaryTest {
    private val a = HostProfileDto(id = "studio", accountId = "a", tenantId = "team")
    private val b = a.copy(id = "cabin", accountId = "b", relayHostId = "b".repeat(32))
    private fun core(host: HostProfileDto) = CoreScopeDto(activeHost = host, phase = "connected", tenantId = "team",
        identity = CurrentIdentityDto(listOf(ActorDto("actor", "team", "human")), AccountRefDto(host.accountId!!)))
    private val state = LingerUiState(nativeCoreActive = true, core = core(a),
        settingsScope = SettingsScopeDto(activeHost = a, hosts = listOf(a, b)))
    private val calls = mutableListOf<String>()
    private var locked = false
    private var allowed = true
    private var connected = true
    private val connection = HostConnection({ type, payload ->
        calls += type + ((payload as? JsonObject)?.get("host_id") as? JsonPrimitive)?.content.orEmpty()
        ActionResponseDto(ok = connected)
    }, { calls += "reset" }, { allowed }, { locked })

    @Test fun aPushNeedsOneSavedIdentityAndTheSameVerifiedDestinationAfterSwitching() {
        val json = """{"data":{"host_id":"${b.relayHostId}","room_id":"same"}}"""
        val target = checkNotNull(PushDestination.resolve(json, state))
        assertEquals(b, target.host)
        assertEquals("same", target.roomId)
        assertFalse(target.ready(state))
        assertFalse(target.ready(state.copy(core = core(b).copy(identity = null))))
        assertFalse(target.ready(state.copy(core = core(b.copy(accountId = "a")))))
        assertFalse(target.ready(state.copy(core = core(b).copy(biometricLocked = true))))
        assertTrue(connection.connect(target.host, true).ok)
        assertEquals(listOf("host.disconnect", "reset", "host.connectcabin"), calls)
        assertTrue(target.ready(state.copy(core = core(b))))
        assertFalse(target.ready(state.copy(core = core(a))))
        val old = b.copy(relayHostId = null, hostPublicKey = "00".repeat(32))
        val oldState = state.copy(settingsScope = SettingsScopeDto(hosts = listOf(a, old)))
        val derived = json.replace("b".repeat(32), "66687aadf862bd776c8fc18b8e9f8e20")
        assertEquals(old, PushDestination.resolve(derived, oldState)?.host)
        assertNull(PushDestination.resolve(json, state.copy(settingsScope = SettingsScopeDto(
            hosts = listOf(a.copy(relayHostId = b.relayHostId), b)))))
        assertNull(PushDestination.resolve(json, state.copy(core = core(a).copy(biometricLocked = true))))
        assertNull(PushDestination.resolve(json, state.copy(nativeCoreActive = false)))
        for (bad in listOf("""{"room_id":"same"}""", """{"room_id":"same","host_id":"unknown"}""",
            """{"room_id":"a/b","host_id":"studio"}""", """{"host_id":"studio","data":{"room_id":"r"}}""")) {
            assertNull(PushDestination.resolve(bad, state))
        }
    }

    @Test fun invalidatedPushCannotConnectAfterTheResetOrAfterAnUnlock() {
        var valid = true
        val delayed = HostConnection({ type, _ ->
            calls += type
            ActionResponseDto(ok = true)
        }, { valid = false }, { true }, { locked })
        assertFalse(delayed.connect(b, replace = true) { valid }.ok)
        assertEquals(listOf("host.disconnect"), calls)
        assertFalse(delayed.connect(b, replace = false) { valid }.ok)
        locked = true
        assertFalse(delayed.connect(b, replace = true).ok)
        assertEquals(listOf("host.disconnect"), calls)
        val cold = state.copy(core = CoreScopeDto())
        val target = checkNotNull(PushDestination.resolve("""{"host_id":"cabin","room_id":"r"}""", cold))
        assertFalse(target.ready(cold))
        assertFalse(target.ready(cold.copy(core = core(b), workspaceBlocked = true)))
        assertTrue(target.ready(cold.copy(core = core(b))))
    }

    @Test fun failedOrLateAuthenticationCannotStrandTheUserOnTheWrongHost() {
        fun attempt(success: Boolean, actual: CoreScopeDto?, cancelled: Boolean = false, relay: Boolean = false): Boolean {
            calls.clear()
            var finished = false
            return connection.authenticate(core(a), relay, {
                calls += "authenticate"
                finished = true
                ActionResponseDto(ok = success)
            }, { actual }, { cancelled && finished }).ok
        }
        assertFalse(attempt(false, core(a)))
        assertEquals(listOf("authenticate"), calls)
        assertFalse(attempt(false, core(b)))
        assertEquals(listOf("authenticate", "host.disconnect", "reset", "host.connectstudio"), calls)
        assertFalse(attempt(true, core(b), cancelled = true))
        assertEquals("host.connectstudio", calls.last())
        assertFalse(attempt(false, null, relay = true))
        assertEquals("host.connectstudio", calls.last())
        assertTrue(attempt(true, core(b)))
        assertEquals(listOf("authenticate", "host.disconnect", "reset", "host.connectcabin"), calls)
        assertTrue(attempt(true, core(b).copy(relayPendingCode = "123456"), relay = true))
        assertEquals(listOf("host.disconnect", "reset", "authenticate"), calls)
        allowed = false
        assertFalse(attempt(true, core(b)))
        assertFalse(calls.any { it.startsWith("host.connect") })
        locked = true
        assertFalse(attempt(true, core(b)))
        assertTrue(calls.isEmpty())
        locked = false
        connected = false
        assertFalse(connection.connect(b, true).ok)
        assertEquals(listOf("host.disconnect"), calls)
    }

    @Test fun onlyTheOriginalOwnerCanReopenAnExistingStoreAndItsQueue() {
        val cache = Files.createTempDirectory("synthetic-owners").toFile()
        try {
            val pins = mutableMapOf<String, String>()
            fun owners() = HostCacheOwners(pins::get) { k, v -> pins[k] = v; true }
            val changed = a.copy(accountId = "b")
            val store = File(cache, "studio.sqlite")
            val content = "outbox_queue:a,helper_recovered_drafts:a"
            store.writeText(content)
            val orphan = owners()
            orphan.rememberSaved(emptyList(), cache)
            assertFalse(orphan.permits(changed))
            assertFalse(orphan.accepts(core(changed)))
            val cold = owners()
            cold.rememberSaved(listOf(changed), cache)
            assertFalse(cold.accepts(core(changed)))
            val originalPins = mutableMapOf<String, String>()
            fun knownStore() = HostCacheOwners(originalPins::get) { k, v -> originalPins[k] = v; true }
            knownStore().rememberSaved(listOf(a), cache)
            val original = originalPins.toMap()
            for (profile in listOf(changed, a.copy(tenantId = "other"), a.copy(accountId = null), a)) {
                val reopened = knownStore()
                reopened.rememberSaved(listOf(profile), cache)
                assertEquals(profile == a, reopened.permits(profile))
                assertEquals(content, store.readText())
                assertEquals(original, originalPins)
            }
            assertTrue(knownStore().accepts(core(a)))
            assertFalse(knownStore().accepts(core(changed)))
        } finally {
            cache.deleteRecursively()
        }
    }
}
