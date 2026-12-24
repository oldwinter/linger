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

    @Test fun cancellationBeforeAuthenticationNeverInspectsOrMarksAnIdleProfile() {
        var cancelled = false
        var inspected = false
        val lane = HostConnection({ _, _ -> ActionResponseDto(ok = true) }, { cancelled = true }, { true }, { false })
        assertFalse(lane.authenticate(core(a), false, { error("request must not start") },
            { inspected = true; CoreScopeDto(activeHost = a) }, { cancelled }, { error("must not mark") }).ok)
        assertFalse(inspected)
    }

    @Test fun stoppedBootMustNotResumeFromTheFirstNativeSnapshot() {
        val stopped = LingerUiState(core = CoreScopeDto(suspended = true))
        val snapshot = SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement(CoreScopeDto.serializer(), CoreScopeDto()),
            "settings" to CoreBridgeJson.encodeToJsonElement(SettingsScopeDto.serializer(), state.settingsScope),
        ))
        val loaded = checkNotNull(WorkspaceSnapshot(snapshot, stopped.identityKey()).merge(stopped))
        assertTrue(loaded.core.suspended)
        assertEquals(a, loaded.settingsScope.activeHost)
        assertNull(loaded.core.activeHost)
        assertFalse(loaded.allowsNativeAction("host.connect"))
        val active = loaded.copy(nativeCoreActive = true)
        assertFalse(active.canStartHost(a))
        val resumed = active.copy(core = active.core.copy(suspended = false))
        assertTrue(resumed.canStartHost(a))
        assertFalse(resumed.canStartHost(b))
        for (changed in listOf(resumed.copy(busy = true), resumed.copy(workspaceBlocked = true),
            resumed.copy(route = AppRoute.Connect), resumed.copy(core = CoreScopeDto(phase = "expired")),
            resumed.copy(core = CoreScopeDto(biometricLocked = true)), resumed.copy(core = core(a)),
            resumed.copy(settingsScope = SettingsScopeDto(activeHost = b, hosts = listOf(a, b))),
            resumed.copy(settingsScope = SettingsScopeDto(activeHost = a, hosts = listOf(a.copy(accountId = "new")))))) {
            assertFalse(changed.canStartHost(a))
        }
    }

    @Test fun cancelledInFlightStartupClosesTheClientButRetainsTheExplicitChooser() {
        var screen = state.copy(core = CoreScopeDto())
        var ticket = 1
        val client = HostConnection({ type, _ ->
            calls += type
            if (type == "host.connect") {
                ticket++
                screen = screen.copy(core = screen.core.copy(suspended = true))
            }
            ActionResponseDto(ok = true)
        }, { screen = screen.afterNativeDisconnect() }, { true }, { screen.core.suspended })
        assertTrue(screen.canStartHost(a))
        assertFalse(client.connect(a, replace = false) { ticket == 1 }.ok)
        assertTrue(screen.core.suspended)
        assertTrue(screen.switchableHosts(true).isEmpty())
        screen = screen.copy(core = CoreScopeDto(), settingsScope = state.settingsScope)
        assertNull(screen.core.activeHost)
        assertTrue(screen.switchableHosts(true).contains(a))
        assertEquals(listOf("host.connect", "host.disconnect"), calls)
    }

    @Test fun warmTapRechecksBothAccountsAndMappingAndIsRevokedAcrossLockOrVisitChanges() {
        val json = """{"host_id":"${b.relayHostId}","room_id":"same"}"""
        val stopped = state.copy(core = core(a).copy(suspended = true))
        val tap = checkNotNull(PendingPush.defer(json, stopped, 7))
        assertNull(tap.resolve(stopped, 7))
        assertEquals(PushDestination(b, "same"), tap.resolve(state, 7))
        assertNull(tap.resolve(state, 8))
        assertNull(PendingPush.defer(json, stopped.copy(core = CoreScopeDto(suspended = true)), 7))
        assertNull(PendingPush.defer(json, stopped.copy(core = stopped.core.copy(biometricLocked = true)), 7))
        for (changed in listOf(state.copy(route = AppRoute.Main()), state.copy(busy = true), state.copy(workspaceBlocked = true),
            state.copy(core = core(a.copy(accountId = "other"))), state.copy(core = core(a).copy(biometricLocked = true)),
            state.copy(core = core(a).copy(identity = null)), state.copy(verifyingHost = b),
            state.copy(core = core(a).copy(phase = "expired")))) {
            assertNull(tap.resolve(changed, 7))
        }
        for (other in listOf(listOf(a), listOf(a, b.copy(accountId = "new")), listOf(a, b.copy(tenantId = "new")),
            listOf(a, b.copy(id = "new")), listOf(a, b, b.copy(id = "third")))) {
            assertNull(tap.resolve(state.copy(settingsScope = state.settingsScope.copy(hosts = other)), 7))
        }
    }

    @Test fun relayRejectionOrUnauthorizedMeMustLeaveApprovalAndKeepTheReason() {
        val relay = a.copy(mode = "relay", tenantId = "", accountId = null)
        val pending = CoreScopeDto(phase = "connecting", activeHost = relay, relayPendingCode = "123456")
        fun event(prev: LingerUiState, raw: CoreScopeDto) = checkNotNull(WorkspaceSnapshot(
            SnapshotResponseDto(ok = true, rev = 9, data = mapOf(
                "core" to CoreBridgeJson.encodeToJsonElement(CoreScopeDto.serializer(), raw))),
            prev.identityKey()).merge(prev))
        val start = LingerUiState(nativeCoreActive = true, route = AppRoute.Connect)
        val waiting = event(start, pending)
        assertTrue(waiting.restricted && waiting.awaitingRelayApproval)
        val preMe = event(waiting, pending.copy(phase = "connected", relayPendingCode = ""))
        assertTrue(preMe.restricted && !preMe.workspaceBlocked)
        assertTrue(event(preMe, core(a)).canUseBotOperations())
        for (held in listOf(preMe.copy(busy = true), preMe.copy(core = preMe.core.copy(suspended = true)),
            preMe.copy(core = preMe.core.copy(biometricLocked = true)))) {
            val sealed = event(held, core(a))
            assertTrue(sealed.restricted && sealed.core.identity == null && !sealed.canUseBotOperations())
        }
        for ((phase, cause) in listOf("disconnected" to "Pairing declined", "disconnected" to "Pairing expired",
            "expired" to "Session expired")) {
            val failed = pending.copy(phase = phase, transientError = cause, relayPendingCode = "")
            val result = connection.authenticate(CoreScopeDto(), true, { ActionResponseDto(ok = true) }, { failed }, { false }, { true })
            assertFalse(result.ok)
            assertEquals(cause, result.message)
            assertEquals(listOf("host.disconnect", "reset"), calls)
            calls.clear()
            for (prev in listOf(waiting, preMe.copy(route = AppRoute.Main()), start.copy(busy = true))) {
                val done = event(prev, failed)
                assertFalse("$phase stayed restricted", done.restricted)
                assertFalse(done.awaitingRelayApproval)
                assertEquals(AppRoute.Connect, done.route)
                assertEquals(phase, done.core.phase)
                assertEquals(cause, done.bannerError)
                assertNull(done.core.activeHost)
                assertFalse(done.canUseBotOperations())
                assertEquals(cause, event(done, failed).bannerError)
            }
        }
    }

    @Test fun terminalCleanupFollowsTheFailedAttemptAcrossBackButNeverAReplacement() {
        val relay = a.copy(accountId = null, tenantId = null)
        val expired = CoreScopeDto(activeHost = relay, phase = "expired")
        val idle = state.copy(route = AppRoute.Connect, core = expired.copy(activeHost = null))
        val returned = idle.copy(route = checkNotNull(idle.connectBackDestination()))
        assertNull(returned.reconnectTarget())
        val selected = state.copy(core = core(b), settingsScope = state.settingsScope.copy(activeHost = b))
        val retry = returned.copy(route = AppRoute.Connect, busy = true)
        fun release(screen: LingerUiState, native: CoreScopeDto?, request: Long = 5) {
            connection.releaseEndedPair(relay, { native }, { screen }, { request == 5L })
        }
        release(returned, expired)
        assertEquals(listOf("host.disconnect"), calls)
        calls.clear()
        release(selected, expired)
        release(returned, expired.copy(activeHost = b))
        release(returned, expired.copy(activeHost = a))
        release(returned, expired.copy(phase = "connected"))
        release(returned, expired.copy(relayPendingCode = "123456"))
        release(returned, null)
        release(retry, expired, request = 6)
        release(returned, expired, request = 6)
        var generation = 5L
        connection.releaseEndedPair(relay, { generation++; expired }, { returned }, { generation == 5L })
        val active = state.copy(core = core(a).copy(phase = "expired"))
        assertEquals(a, active.reconnectTarget())
        release(active, active.core)
        assertTrue(calls.isEmpty())
    }

    @Test fun existingRelayMustKeepItsPendingApprovalUntilMeReturns() {
        val pins = mutableMapOf<String, String>()
        val owners = HostCacheOwners(pins::get) { k, v -> pins[k] = v; true }
        assertTrue(owners.accepts(core(a)))
        val relay = a.copy(mode = "relay", tenantId = "", accountId = null)
        val pending = CoreScopeDto(phase = "connecting", relayPendingCode = "123456", activeHost = relay)
        val lane = HostConnection({ type, _ -> calls += type; ActionResponseDto(ok = true) },
            { calls += "reset" }, owners::permits, { false })
        assertTrue(lane.authenticate(CoreScopeDto(), true, { ActionResponseDto(ok = true) },
            { pending }, { false }, owners::pending).ok)
        assertTrue(calls.isEmpty())
        assertFalse(pending.hasWorkspaceOwner())
        assertFalse(owners.accepts(pending))
        assertTrue(owners.accepts(core(a)))
        assertFalse(owners.accepts(core(a.copy(accountId = "other"))))
    }

    @Test fun lateMeHydratesButCannotChangeAKnownFieldOrOpenAnEarlierUsersStore() {
        val pins = mutableMapOf<String, String>()
        val owners = HostCacheOwners(pins::get) { k, v -> pins[k] = v; true }
        val partial = a.copy(accountId = null)
        assertTrue(partial.hydratesTo(a))
        assertFalse(a.hydratesTo(partial))
        assertFalse(partial.hydratesTo(a.copy(tenantId = "other")))
        assertTrue(owners.accepts(core(a)))
        assertTrue(owners.pending(partial))
        fun merge(previous: LingerUiState, incoming: CoreScopeDto): LingerUiState {
            val response = SnapshotResponseDto(ok = true, rev = 3, data = mapOf(
                "core" to CoreBridgeJson.encodeToJsonElement(CoreScopeDto.serializer(), incoming)))
            return checkNotNull(WorkspaceSnapshot(response, previous.identityKey(), cacheOwners = owners).merge(previous))
        }
        val waiting = merge(state.afterNativeDisconnect(), core(a).copy(identity = null, sseState = "connected"))
        assertTrue(waiting.restricted)
        assertFalse(waiting.workspaceBlocked)
        val wrong = merge(waiting, core(a.copy(accountId = "someone-else")))
        assertTrue(wrong.workspaceBlocked)
        assertTrue(merge(wrong, core(a)).workspaceBlocked)
        for (closed in listOf(waiting, wrong)) {
            for (type in listOf("rooms.loadMessages", "host.refresh", "lifecycle.openUrl", "search.query", "work.list",
                "voice.prepareSession", "host.connect", "rooms.send", "cache.clear", "auth.loginDirect")) {
                assertFalse(type, closed.allowsNativeAction(type))
            }
            assertTrue(closed.allowsNativeAction("host.disconnect"))
            assertNull(PushDestination.resolve("""{"host_id":"studio","room_id":"same"}""", closed))
        }
        val restored = merge(wrong.afterNativeDisconnect(), core(a))
        assertFalse(restored.restricted)
        assertTrue(restored.canUseBotOperations())
        assertFalse(owners.accepts(core(a.copy(accountId = "someone-else"))))
        // A previous unsuccessful login can leave its AccountID in Go's
        // profile until the original account's new Me arrives.
        val carried = a.copy(accountId = "someone-else")
        assertTrue(owners.pending(carried))
        val retained = merge(wrong.afterNativeDisconnect(), core(carried).copy(identity = null, sseState = "connected"))
        assertTrue(retained.restricted && !retained.workspaceBlocked && retained.core.activeHost == null)
        assertTrue(merge(retained, core(a)).canUseBotOperations())
    }

    @Test fun pushFollowsOnlyASavedIdentityThroughHydrationAndRevocationWinsDuringConnect() {
        val cold = state.copy(core = CoreScopeDto())
        val partial = state.copy(core = core(a).copy(identity = null, phase = "connecting"))
        assertTrue(cold.sameVisitAfterHydration(state))
        assertTrue(partial.sameVisitAfterHydration(state))
        assertTrue(PushDestination(a, "same").alreadyConnecting(partial))
        assertFalse(PushDestination(b, "same").alreadyConnecting(partial))
        assertFalse(partial.sameVisitAfterHydration(state.copy(route = AppRoute.Main())))
        assertFalse(cold.sameVisitAfterHydration(state.copy(core = core(b))))
        assertFalse(partial.sameVisitAfterHydration(state.copy(core = core(a.copy(accountId = "other")))))
        assertFalse(partial.copy(cachedActorId = "other").sameVisitAfterHydration(state))
        var generation = 0
        val lane = HostConnection({ type, _ ->
            calls += type
            if (type == "host.connect") generation++
            ActionResponseDto(ok = true)
        }, { calls += "reset" }, { true }, { false })
        assertFalse(lane.connect(b, false) { generation == 0 }.ok)
        assertEquals(listOf("host.connect", "host.disconnect", "reset"), calls)
    }

    @Test fun discoveryIsAvailableAtBootAndOnReturningToConnectOnlyOutsideQuarantine() {
        val nearby = listOf(DiscoveredHostDto(name = "Studio", hostId = a.id, pairingOpen = true))
        val discovery = SnapshotResponseDto(ok = true, rev = 3, data = mapOf(
            "discovered" to CoreBridgeJson.encodeToJsonElement(
                kotlinx.serialization.builtins.ListSerializer(DiscoveredHostDto.serializer()), nearby)))
        val initial = LingerUiState(route = AppRoute.Connect)
        val back = state.afterNativeDisconnect().copy(route = AppRoute.Connect)
        for (st in listOf(initial, back)) {
            assertEquals(listOf("core", "settings", "discovered"), st.metadataScopes(workspaceScopes))
            assertTrue("discovered" in st.metadataScopes(listOf("discovered")))
            val visible = checkNotNull(WorkspaceSnapshot(discovery, st.identityKey()).merge(st))
            assertEquals(nearby, visible.discovered)
            for (closed in listOf(visible.copy(workspaceBlocked = true), visible.copy(verifyingHost = a),
                visible.copy(busy = true), visible.copy(core = visible.core.copy(biometricLocked = true)))) {
                assertEquals(listOf("core", "settings"), closed.metadataScopes(workspaceScopes))
                assertTrue(checkNotNull(WorkspaceSnapshot(discovery, closed.identityKey()).merge(closed)).discovered.isEmpty())
            }
        }
    }

    @Test fun interruptedPairCanFinishOnlyWithPriorAbsenceAndAnEmptyKnownStore() {
        val dir = Files.createTempDirectory("new-pair").toFile()
        try {
            val pins = mutableMapOf<String, String>()
            val pending = a.copy(tenantId = null, accountId = null)
            fun ledger() = HostCacheOwners(pins::get) { k, v -> pins[k] = v; true }
            val db = File(dir, "studio.sqlite")
            val older = File(dir, "cabin.sqlite").also { it.writeText("old") }
            ledger().rememberSaved(emptyList(), dir)
            check(ledger().beginPairing(dir))
            db.writeText("synthetic schema")
            val during = ledger()
            during.rememberSaved(listOf(pending, b), dir) { it == db }
            assertFalse(during.accepts(core(b)))
            assertFalse(during.accepts(CoreScopeDto(activeHost = pending, phase = "connecting")))
            val cold = ledger()
            cold.rememberSaved(listOf(pending), dir) { it == db }
            val alternate = pins.toMutableMap()
            val dirty = HostCacheOwners(alternate::get) { k, v -> alternate[k] = v; true }
            dirty.rememberSaved(listOf(pending), dir) { false }
            assertFalse(dirty.accepts(core(a)))
            assertTrue(cold.accepts(core(a)))
            assertFalse(cold.accepts(core(a.copy(accountId = "b"))))
            assertEquals("old", older.readText())
            assertEquals("synthetic schema", db.readText())
        } finally { dir.deleteRecursively() }
    }

    @Test fun companionReturnsBeforeMeAndMustNotOpenASecondConnection() {
        val unconfirmed = CoreScopeDto(activeHost = b.copy(accountId = null), phase = "connected")
        val lane = HostConnection({ type, _ -> calls += type; ActionResponseDto(ok = true) },
            { calls += "reset" }, { it.sameProfile(b) }, { false })
        assertTrue(lane.authenticate(core(a), false, {
            calls += "pair"
            ActionResponseDto(ok = true)
        }, { unconfirmed }, { false }, { true }).ok)
        assertEquals(listOf("host.disconnect", "reset", "pair"), calls)
    }

    @Test fun anUnexpectedOwnerMustOfferRecoveryEvenWithoutAnExistingPin() {
        val raw = core(b)
        val snapshot = WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 1, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement(CoreScopeDto.serializer(), raw))), state.identityKey())
        val blocked = checkNotNull(snapshot.merge(state))
        assertTrue(blocked.workspaceBlocked)
        assertEquals(b, blocked.conflictingHost)
        assertFalse(blocked.canWriteRoom("same"))
    }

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

    @Test fun onlyAnUnchangedProfileKeepsItsVerifiedOfflineAccessAfterPairFailure() {
        val saved = a.copy(addedAt = "2026-01-03T13:00:00Z", lastConnectedAt = "2026-01-04T19:43:00Z")
        val idle = CoreScopeDto(activeHost = saved)
        fun attempt(expectedPending: Boolean, actual: CoreScopeDto?, original: HostProfileDto = saved,
                    relay: Boolean = false, ok: Boolean = false, previouslyPending: Boolean = false,
                    fromUri: Boolean = false) {
            val pins = mutableMapOf<String, String>()
            val owners = HostCacheOwners(pins::get) { k, v -> pins[k] = v; true }
            assertTrue(owners.accepts(core(original)))
            if (previouslyPending) assertTrue(owners.pending(original))
            val before = pins.toMap()
            val result = connection.authenticate(core(original), relay,
                { ActionResponseDto(ok = ok, code = if (ok) null else "ACTION_FAILED") },
                { actual }, { false }, owners::pending, fromUri = fromUri)
            if (!ok) assertFalse(result.ok)
            if (!expectedPending) assertEquals(before, pins)
            assertEquals(expectedPending, owners.awaitingMe(original))
            val offline = CoreScopeDto(activeHost = original, offlineViewingCache = true)
            assertEquals(!expectedPending, owners.accepts(offline))
            assertFalse(owners.accepts(core(original.copy(accountId = "different"))))
            assertTrue(owners.accepts(core(original)))
        }
        attempt(false, idle)
        attempt(false, idle, relay = true)
        attempt(true, idle, previouslyPending = true)
        attempt(true, idle, ok = true)
        attempt(true, idle.copy(phase = "connecting"))
        attempt(true, idle.copy(activeHost = saved.copy(accountId = "different")))
        attempt(true, idle.copy(activeHost = saved.copy(tenantId = "different")))
        attempt(true, idle.copy(activeHost = saved.copy(addedAt = "2026-01-05T00:00:00Z")))
        attempt(true, idle.copy(activeHost = saved.copy(lastConnectedAt = "0001-01-01T00:00:00Z")))
        attempt(true, idle.copy(activeHost = a), original = a)
        val relay = saved.copy(id = "relay_0123456789ab")
        attempt(true, idle.copy(activeHost = relay), original = relay, relay = true)
        attempt(true, idle.copy(activeHost = relay), original = relay, fromUri = true)
        attempt(false, idle.copy(activeHost = relay), original = relay)
        attempt(false, idle, fromUri = true)
        attempt(true, idle.copy(activeHost = a), original = a, fromUri = true)
        attempt(true, null)
    }

    @Test fun returningFromPairingOnlyExposesThePickerForSavedComputers() {
        val idle = state.afterNativeDisconnect().copy(route = AppRoute.Connect,
            settingsScope = SettingsScopeDto(activeHost = b, hosts = listOf(b)))
        val feed = AppRoute.Main(RootTab.FEED)
        assertEquals(feed, idle.connectBackDestination())
        assertNull(idle.copy(route = feed).reconnectTarget())
        assertEquals(listOf(b), idle.copy(route = feed).switchableHosts(includeOtherAccounts = true))
        val empty = idle.copy(settingsScope = SettingsScopeDto(activeHost = b))
        assertNull(empty.connectBackDestination())
        val settings = AppRoute.Main(RootTab.MORE)
        assertEquals(settings, empty.copy(connectReturnRoute = settings).connectBackDestination())
        assertEquals(feed, state.copy(route = AppRoute.Connect).connectBackDestination())
        for (invalid in listOf(idle.copy(busy = true), idle.copy(workspaceBlocked = true),
            idle.copy(verifyingHost = b), idle.copy(awaitingRelayApproval = true),
            idle.copy(core = CoreScopeDto(relayPendingCode = "123456")),
            idle.copy(core = CoreScopeDto(suspended = true)), idle.copy(core = CoreScopeDto(biometricLocked = true)),
            idle.copy(settingsScope = SettingsScopeDto(hosts = listOf(b, b.copy(accountId = "other")))))) {
            assertNull(invalid.connectBackDestination())
        }
    }

    @Test fun refreshRequiresTheSameForegroundClientBeforeAndAfterNativeDispatch() {
        val demo = state.copy(core = CoreScopeDto(demoMode = true))
        for (origin in listOf(demo, state)) {
            assertTrue(origin.canRefreshFrom(origin))
            for (invalid in listOf(origin.copy(core = origin.core.copy(suspended = true)),
                origin.copy(core = origin.core.copy(biometricLocked = true)), origin.copy(busy = true),
                origin.copy(workspaceBlocked = true), origin.copy(verifyingHost = b),
                origin.copy(core = core(b)), origin.copy(core = core(a.copy(accountId = "other"))),
                origin.copy(core = CoreScopeDto()))) {
                assertFalse(invalid.canRefreshFrom(origin))
            }
        }
        assertFalse(state.canRefreshFrom(demo))
        assertFalse(demo.canRefreshFrom(state))
        assertNull(connection.refresh { false })
        locked = true
        assertNull(connection.refresh { true })
        assertTrue(calls.isEmpty())
        locked = false
        assertNotNull(connection.refresh { true })
        assertEquals(listOf("host.refresh"), calls)
    }

    @Test fun idleSettingsCannotAuthorizeReconnectButAUserCanConfirmTheRemainingProfile() {
        val promoted = SettingsScopeDto(activeHost = b, hosts = listOf(b))
        val after = state.afterNativeDisconnect()
        val snapshot = SnapshotResponseDto(ok = true, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement(CoreScopeDto.serializer(), CoreScopeDto(activeHost = b)),
            "settings" to CoreBridgeJson.encodeToJsonElement(SettingsScopeDto.serializer(), promoted)))
        val idle = checkNotNull(WorkspaceSnapshot(snapshot, after.identityKey()).merge(after))
        assertNull(idle.core.activeHost)
        assertEquals(b, idle.settingsScope.activeHost)
        assertFalse(idle.canStartHost(a))
        assertNull(idle.reconnectTarget())
        val selectable = idle.switchableHosts(includeOtherAccounts = true).single()
        assertTrue(calls.isEmpty())
        assertTrue(connection.connect(selectable, replace = true).ok)
        assertEquals(listOf("host.disconnect", "reset", "host.connectcabin"), calls)
        assertEquals(a, state.reconnectTarget())
        assertEquals(a, state.copy(core = CoreScopeDto(activeHost = a, offlineViewingCache = true)).reconnectTarget())
        for (invalid in listOf(state.copy(core = core(a).copy(suspended = true)),
            state.copy(core = core(a).copy(biometricLocked = true)), state.copy(workspaceBlocked = true),
            state.copy(core = core(a).copy(tenantId = "other")), state.copy(settingsScope = promoted),
            state.copy(core = core(a.copy(accountId = "new"))))) assertNull(invalid.reconnectTarget())
    }

    @Test fun fallbackReadIsLocalOnlyAndStopsOnLockOrReplacement() {
        val demo = state.copy(nativeCoreActive = false, core = CoreScopeDto(demoMode = true))
        assertTrue(demo.canMarkAllRead(demo))
        assertFalse(demo.canActOn(demo))
        for (other in listOf(state, demo.copy(core = CoreScopeDto()), demo.copy(route = AppRoute.Main()),
            demo.copy(core = demo.core.copy(suspended = true)), demo.copy(workspaceBlocked = true),
            demo.copy(core = demo.core.copy(biometricLocked = true)))) {
            assertFalse(other.canMarkAllRead(demo))
            assertFalse(demo.canMarkAllRead(other))
        }
    }

    @Test fun failedOrLateAuthenticationCannotStrandTheUserOnTheWrongHost() {
        fun attempt(success: Boolean, actual: CoreScopeDto?, cancelled: Boolean = false, relay: Boolean = false): Boolean {
            calls.clear()
            var finished = false
            return connection.authenticate(core(a), relay, {
                calls += "authenticate"
                finished = true
                ActionResponseDto(ok = success)
            }, { actual }, { cancelled && finished }, { true }).ok
        }
        assertFalse(attempt(false, core(a)))
        val restore = listOf("host.disconnect", "reset", "authenticate", "host.disconnect", "reset", "host.connectstudio")
        assertEquals(restore, calls)
        assertFalse(attempt(false, core(b)))
        assertEquals(restore, calls)
        assertFalse(attempt(true, core(b), cancelled = true))
        assertEquals(restore.dropLast(1), calls)
        assertFalse(attempt(false, null, relay = true))
        assertEquals("host.connectstudio", calls.last())
        assertTrue(attempt(true, core(b)))
        assertEquals(listOf("host.disconnect", "reset", "authenticate"), calls)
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
            // The first reader has a matching profile but no proof. Neither
            // a restart nor a live Me can turn the file name into a binding.
            knownStore().rememberSaved(listOf(a), cache)
            assertFalse(knownStore().permits(a))
            assertFalse(knownStore().accepts(core(a)))
            assertEquals(content, store.readText())

            // A separate installation pinned its original owner before the
            // store was populated. Only that pin can reopen the existing rows.
            val pinned = mutableMapOf<String, String>()
            fun verifiedStore() = HostCacheOwners(pinned::get) { k, v -> pinned[k] = v; true }
            assertTrue(verifiedStore().accepts(core(a)))
            val original = pinned.toMap()
            for (profile in listOf(changed, a.copy(tenantId = "other"), a.copy(accountId = null), a)) {
                val reopened = verifiedStore()
                reopened.rememberSaved(listOf(profile), cache)
                assertEquals(profile == a, reopened.permits(profile))
                assertEquals(content, store.readText())
                assertEquals(original, pinned)
            }
            assertTrue(verifiedStore().accepts(core(a)))
            assertFalse(verifiedStore().accepts(core(changed)))
        } finally {
            cache.deleteRecursively()
        }
    }
}
