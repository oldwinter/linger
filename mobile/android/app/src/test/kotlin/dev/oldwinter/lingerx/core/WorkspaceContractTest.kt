package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class WorkspaceContractTest {
    private val host = HostProfileDto("studio", "Studio", tenantId = "team", accountId = "user")
    private val legacy = CoreScopeDto(activeHost = host, tenantId = "team", phase = "connected",
        identity = CurrentIdentityDto(listOf(ActorDto("actor", "team", "human")), AccountRefDto("user")))
    private val live = legacy.copy(workspaceVerified = true, workspaceScope = "alpha", workspaceGeneration = 7uL)
    private val offline = live.copy(workspaceVerified = false, identity = null,
        online = false, phase = "reconnecting", offlineViewingCache = true)
    private val room = RoomListItemDto(id = "travel", tenantId = "team", name = "Weekend plans")
    private val rooms = RoomsScopeDto(rooms = listOf(room))
    private fun state(core: CoreScopeDto) = LingerUiState(nativeCoreActive = true, core = core,
        route = AppRoute.RoomChat(room.id), roomsScope = rooms, activeRoomDetail = RoomDetailScopeDto(room.id, room))

    private fun snapshot(from: LingerUiState, core: CoreScopeDto, owners: HostCacheOwners? = null) =
        WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 17, data = mapOf(
            "core" to CoreBridgeJson.encodeToJsonElement(core),
            "rooms" to CoreBridgeJson.encodeToJsonElement(rooms),
        )), from.identityKey(), cacheOwners = owners)

    @Test fun presenceOfFalseIsNotLegacyEvenWithoutAnOwner() {
        val wire = CoreBridgeJson.encodeToJsonElement(legacy).jsonObject
        assertFalse(wire.containsKey("workspace_verified"))
        assertFalse(wire.decodeCoreScope().usesWorkspaceContract)
        for (fields in listOf(
            """{"workspace_verified":false}""",
            """{"workspace_verified":null}""",
            """{"workspace_verified":true,"workspace_scope":"alpha"}""",
            """{"workspace_verified":true,"workspace_generation":7}""",
            """{"workspace_scope":"alpha","workspace_generation":7}""",
            """{"workspace_verified":true,"workspace_scope":" ","workspace_generation":7}""",
            """{"workspace_verified":true,"workspace_scope":"alpha","workspace_generation":0}""",
        )) {
            val mixed = JsonObject(wire + CoreBridgeJson.parseToJsonElement(fields).jsonObject).decodeCoreScope()
            assertTrue(fields, mixed.usesWorkspaceContract)
            assertFalse(fields, mixed.hasWorkspaceOwner())
            assertFalse(fields, state(mixed).canAccessContent("search.query"))
        }
    }

    @Test fun actionStampIsTopLevelPairedAndOmittedForOldCoresAndDemo() {
        val payload = JsonObject(mapOf("query" to JsonPrimitive("sample")))
        for (core in listOf(live, offline, legacy, live.copy(demoMode = true))) {
            val visit = WorkspaceVisit(state(core).identityKey(), 1)
            val request = visit.request("search.query", payload, "id")
            val wire = CoreBridgeJson.parseToJsonElement(CoreBridgeJson.encodeToString(request)).jsonObject
            assertEquals(payload, wire["payload"])
            if (core.demoMode || core === legacy) {
                assertFalse("workspace_scope" in wire)
                assertFalse("workspace_generation" in wire)
            } else {
                assertEquals(JsonPrimitive("alpha"), wire["workspace_scope"])
                assertEquals(JsonPrimitive(7L), wire["workspace_generation"])
            }
            assertFalse("workspace_verified" in wire)
        }
        assertTrue(runCatching { ActionRequestDto(type = "media.fetch", workspaceScope = "alpha") }.isFailure)
        assertTrue(runCatching { ActionRequestDto(type = "media.fetch", workspaceGeneration = 7uL) }.isFailure)
        assertTrue(runCatching { ActionRequestDto(type = "media.fetch", workspaceScope = "", workspaceGeneration = 0uL) }.isFailure)
    }

    @Test fun snapshotWireIncludesBothFieldsOnlyForScopedContent() {
        fun wire(req: SnapshotRequestDto) = CoreBridgeJson.parseToJsonElement(CoreBridgeJson.encodeToString(req)).jsonObject
        for (core in listOf(live, offline)) {
            val visit = WorkspaceVisit(state(core).identityKey(), 1)
            val request = visit.snapshot(listOf("room"), roomId = room.id, sinceRev = 11)
            assertEquals(listOf("room", "core"), request.scopes)
            val encoded = wire(request)
            assertEquals(JsonPrimitive("alpha"), encoded["workspace_scope"])
            assertEquals(JsonPrimitive(7L), encoded["workspace_generation"])
            assertEquals(JsonPrimitive(11L), encoded["since_rev"])
            assertEquals(JsonPrimitive(room.id), encoded["room_id"])
            assertFalse("workspace_verified" in encoded)
        }
        for (req in listOf(
            SnapshotRequestDto(scopes = listOf("core")),
            SnapshotRequestDto(scopes = listOf("core", "settings")),
            WorkspaceVisit(state(legacy).identityKey(), 1).snapshot(listOf("rooms")),
            WorkspaceVisit(state(live.copy(demoMode = true)).identityKey(), 1).snapshot(listOf("rooms")),
        )) {
            assertFalse("workspace_scope" in wire(req))
            assertFalse("workspace_generation" in wire(req))
        }
        assertTrue(runCatching { SnapshotRequestDto(workspaceScope = "alpha") }.isFailure)
        assertTrue(runCatching { SnapshotRequestDto(workspaceGeneration = 7uL) }.isFailure)
        assertTrue(runCatching { SnapshotRequestDto(workspaceScope = "", workspaceGeneration = 7uL) }.isFailure)
        assertTrue(runCatching { SnapshotRequestDto(workspaceScope = "alpha", workspaceGeneration = 0uL) }.isFailure)
    }

    @Test fun snapshotRejectsOldGenerationEvenOnUnchangedAndNativeErrorResponses() {
        val a = WorkspaceVisit(state(offline).identityKey(), 1)
        val b = a.copy(owner = a.owner.copy(workspaceGeneration = 8uL))
        val request = a.snapshot(listOf("rooms"), sinceRev = 10)
        val unchanged = SnapshotResponseDto(ok = true, unchanged = true, rev = 10)
        assertEquals("STALE_SCOPE", dispatchSnapshotContent(b, request, { _, _ -> true }) {
            error("An old request crossed JNI")
        }.code)
        assertEquals("STALE_SCOPE", dispatchSnapshotContent(a, request, { _, _ -> false }) {
            error("A revoked visit crossed JNI")
        }.code)
        var owner = a
        val late = dispatchSnapshotContent(a, request, { visit, _ -> owner == visit }) {
            owner = b
            unchanged
        }
        assertEquals("STALE_SCOPE", late.code)
        assertFalse(late.unchanged)
        val denied = dispatchSnapshotContent(a, request, { _, _ -> true }) {
            SnapshotResponseDto(code = "WORKSPACE_CHANGED", data = mapOf("rooms" to JsonPrimitive("old")))
        }
        assertEquals("STALE_SCOPE", denied.code)
        assertTrue(denied.data.isEmpty())
    }

    @Test fun reachabilityLossWithRetainedMeUsesOnlyTheStampedCache() {
        val before = state(live)
        val gap = live.copy(workspaceVerified = false, workspaceGeneration = 8uL, online = false)
        val cached = requireNotNull(snapshot(before, gap).merge(before))
        assertNull(cached.core.identity)
        assertFalse(cached.restricted)
        assertTrue(cached.canAccessContent("snapshot"))
        assertTrue(cached.canAccessContent("media.fetch"))
        assertFalse(cached.canUseBotOperations())
        assertFalse(cached.canAccessContent("rooms.decideCard"))
        assertEquals(listOf(room), cached.roomsScope.rooms)
        assertEquals(8uL, cached.identityKey().workspaceGeneration)
        val resumed = requireNotNull(snapshot(cached, live.copy(workspaceGeneration = 9uL)).merge(cached))
        assertTrue(resumed.canUseBotOperations())

        for (invalid in listOf(gap.copy(workspaceScope = null), gap.copy(workspaceGeneration = null),
            gap.copy(tenantId = "other"), gap.copy(activeHost = host.copy(accountId = "other")))) {
            assertFalse(CoreBridgeJson.encodeToJsonElement(invalid).decodeCoreScope().hasWorkspaceOwner())
        }
    }

    @Test fun trustedOfflineOnlyAllowsCacheAndLocalOutbox() {
        val allowed = listOf("snapshot", "rooms.loadMessages", "rooms.setDraft", "rooms.sendMessage",
            "media.fetch", "decisions.screenshot", "search.query")
        val denied = listOf("rooms.markRead", "rooms.create", "rooms.decideCard",
            "work.transitionItem", "voice.prepareSession", "cache.clear", "unknown.write")
        for (action in allowed + denied) {
            assertTrue(workspaceAction(action))
            assertEquals(action, action in allowed, state(offline).canAccessContent(action))
            assertFalse(state(offline.copy(workspaceScope = null)).canAccessContent(action))
            assertFalse(state(offline.copy(workspaceGeneration = null)).canAccessContent(action))
            assertFalse(state(offline.copy(biometricLocked = true)).canAccessContent(action))
            assertFalse(state(offline).copy(busy = true).canAccessContent(action))
        }
        assertFalse(state(offline).canUseBotOperations())
        assertFalse(state(offline.copy(identity = live.identity)).canAccessContent("rooms.sendMessage"))
        assertFalse(state(live.copy(identity = null)).canAccessContent("search.query"))
        assertFalse(workspaceAction("host.connect"))
        assertFalse(workspaceAction("lifecycle.setBiometricLocked"))
        assertFalse(workspaceAction("pair.withUri"))
    }

    @Test fun tenantComputerAndAgentOperationsAreNotHostLifecycleActions() {
        for (type in listOf("ops.compute.refresh", "ops.agents.list", "ops.agents.create",
            "ops.computer.permissions.get", "ops.computer.permissions.act", "ops.computer.grants.list",
            "ops.computer.grants.revoke", "ops.computer.browser.get", "ops.computer.browser.startPairing",
            "ops.computer.browser.cancelPairing", "ops.computer.browser.connect", "ops.computer.browser.disconnect",
            "ops.computer.skills.scan", "ops.computer.remove")) {
            assertTrue(type, workspaceAction(type))
            assertFalse(type, state(offline).canAccessContent(type))
            assertFalse(type, state(live.copy(workspaceScope = null)).canAccessContent(type))
        }
        for (type in listOf("host.disconnect", "prefs.setBiometric", "diagnostics.report")) {
            assertFalse(type, workspaceAction(type))
        }
        for (type in listOf(
            "settings.update", "settings.profile.get", "settings.companion.status", "settings.push.get",
            "push.configure", "push.syncGrant", "push.syncLiveActivityGrant",
            "push.clearLiveActivityGrant", "push.register", "host.rotateToken",
        )) {
            assertTrue(type, workspaceAction(type))
        }
        for (type in listOf("push.tokenRefreshed", "push.messageReceived", "push.notificationOpened")) {
            assertFalse(type, workspaceAction(type))
        }
    }

    @Test fun voiceTeardownRemainsReachableOutsideContentAccess() {
        assertTrue(workspaceAction("voice.endSession"))
        assertTrue(isNativeTeardownAction("voice.endSession"))
        assertFalse(isNativeTeardownAction("voice.prepareSession"))
    }

    @Test fun voiceTeardownCarriesWorkspaceStampAcrossSuspendLockOfflineAndRejectsStaleOrUnscoped() {
        val payload = JsonObject(mapOf("session_id" to JsonPrimitive("vs_42")))
        val origin = WorkspaceVisit(state(live).identityKey(), 1)
        val suspended = state(live).suspendForBackground(true)
        val offlineState = state(offline)
        val busyState = state(live).copy(busy = true)
        val locked = state(live).withBiometricWorkspaceLock()
        val lockedOnSuspend = state(live.copy(prefs = AppPreferencesDto(biometricLock = true))).suspendForBackground(true)

        for (target in listOf(suspended, offlineState, busyState, locked, lockedOnSuspend)) {
            assertFalse(target.canAccessContent("voice.endSession"))
            assertTrue(target.allowsNativeAction("voice.endSession"))
            val sent = mutableListOf<ActionRequestDto>()
            val ok = ActionResponseDto(ok = true, id = "end")
            val result = dispatchTeardown(
                visit = origin,
                type = "voice.endSession",
                payload = payload,
                id = "end",
                canTeardown = { target.canTeardownVisit(it, 1) },
                send = { req -> sent.add(req); ok },
            )
            assertSame(ok, result)
            assertEquals(1, sent.size)
            assertEquals("voice.endSession", sent.single().type)
            assertEquals("alpha", sent.single().workspaceScope)
            assertEquals(7uL, sent.single().workspaceGeneration)
            assertEquals(payload, sent.single().payload)
        }

        // Ambient offline/suspended calls also keep the active workspace stamp when capture() is null.
        for (target in listOf(suspended, offlineState)) {
            val sent = mutableListOf<ActionRequestDto>()
            val result = dispatchTeardown(
                visit = WorkspaceVisit(target.identityKey(), 1),
                type = "voice.endSession",
                payload = payload,
                id = "ambient",
                canTeardown = { target.canTeardownVisit(it, 1) },
                send = { req -> sent.add(req); ActionResponseDto(ok = true, id = req.id) },
            )
            assertTrue(result.ok)
            assertEquals("alpha", sent.single().workspaceScope)
            assertEquals(7uL, sent.single().workspaceGeneration)
        }

        // Native WORKSPACE_CHANGED maps to STALE_SCOPE even during teardown.
        val changed = dispatchTeardown(
            visit = origin,
            type = "voice.endSession",
            payload = payload,
            id = "changed",
            canTeardown = { locked.canTeardownVisit(it, 1) },
            send = { ActionResponseDto(code = "WORKSPACE_CHANGED") },
        )
        assertEquals("STALE_SCOPE", changed.code)
        assertFalse(changed.ok)

        // Never degrade to an unfenced legacy call when visit is missing, scrubbed, stale, or mismatched.
        val rejected = listOf(
            null to state(live),
            WorkspaceVisit(locked.identityKey(), 1) to locked,
            WorkspaceVisit(lockedOnSuspend.identityKey(), 1) to lockedOnSuspend,
            origin to state(live.copy(workspaceGeneration = 8uL)),
            origin to state(live.copy(workspaceScope = "beta", workspaceGeneration = 8uL)),
            origin to state(live.copy(activeHost = host.copy(id = "other"))).withBiometricWorkspaceLock(),
            origin to state(live.copy(identity = CurrentIdentityDto(listOf(ActorDto("other", "team", "human")), AccountRefDto("user")))),
            origin to state(live).afterNativeDisconnect(),
            origin to state(live).copy(workspaceBlocked = true),
            origin.copy(runtime = 2) to state(live),
            WorkspaceVisit(state(legacy).identityKey(), 1) to state(live),
            WorkspaceVisit(state(live.copy(demoMode = true)).identityKey(), 1) to state(live),
        )
        for ((visit, target) in rejected) {
            val result = dispatchTeardown(
                visit = visit,
                type = "voice.endSession",
                payload = payload,
                id = "reject",
                canTeardown = { target.canTeardownVisit(it, 1) },
                send = { error("Rejected teardown crossed JNI: $it") },
            )
            assertEquals("STALE_SCOPE", result.code)
            assertFalse(result.ok)
        }

        // Non-teardown actions cannot use dispatchTeardown.
        assertEquals("STALE_SCOPE", dispatchTeardown(
            visit = origin,
            type = "voice.prepareSession",
            payload = payload,
            id = "prepare",
            canTeardown = { true },
            send = { error("Non-teardown action crossed JNI") },
        ).code)

        // Legacy cores and demo mode remain unscoped only for matching legacy/demo owners.
        for (target in listOf(
            state(legacy).withBiometricWorkspaceLock(),
            state(legacy).suspendForBackground(true),
            state(live.copy(demoMode = true)).withBiometricWorkspaceLock(),
        )) {
            val sent = mutableListOf<ActionRequestDto>()
            val result = dispatchTeardown(
                visit = WorkspaceVisit(target.identityKey(), 1),
                type = "voice.endSession",
                payload = payload,
                id = "legacy",
                canTeardown = { target.canTeardownVisit(it, 1) },
                send = { req -> sent.add(req); ActionResponseDto(ok = true, id = req.id) },
            )
            assertTrue(result.ok)
            assertNull(sent.single().workspaceScope)
            assertNull(sent.single().workspaceGeneration)
        }
        assertEquals("STALE_SCOPE", dispatchTeardown(
            visit = WorkspaceVisit(state(legacy).identityKey(), 1),
            type = "voice.endSession",
            payload = payload,
            id = "legacy-other-host",
            canTeardown = { state(legacy.copy(activeHost = host.copy(id = "other"))).canTeardownVisit(it, 1) },
            send = { error("Cross-host legacy teardown crossed JNI") },
        ).code)
    }

    @Test fun canReleaseVoicePreservesLockAndOfflineTeardownWithoutCrossingWorkspaces() {
        val session = VoicePreparedSessionDto(allowed = true, sessionId = "vs_7", roomId = room.id)
        val previous = state(live).copy(activeVoiceSession = session)
        assertTrue(state(live).canReleaseVoice(previous))
        assertTrue(state(live).suspendForBackground(true).canReleaseVoice(previous))
        assertTrue(state(live).withBiometricWorkspaceLock().canReleaseVoice(previous))
        assertTrue(state(live.copy(prefs = AppPreferencesDto(biometricLock = true))).suspendForBackground(true).canReleaseVoice(previous))
        assertTrue(state(offline).canReleaseVoice(previous))
        assertFalse(state(offline).copy(cachedActorId = "other").canReleaseVoice(previous))
        assertFalse(state(live.copy(workspaceGeneration = 8uL)).canReleaseVoice(previous))
        assertFalse(state(live.copy(workspaceScope = "beta", workspaceGeneration = 8uL)).canReleaseVoice(previous))
        assertFalse(state(live.copy(activeHost = host.copy(id = "other"))).withBiometricWorkspaceLock().canReleaseVoice(previous))
        assertFalse(state(live).afterNativeDisconnect().canReleaseVoice(previous))
        assertFalse(state(live).copy(workspaceBlocked = true).canReleaseVoice(previous))
        assertFalse(state(live).copy(activeVoiceSession = session).canReleaseVoice(previous))
    }

    @Test fun suspendWithBiometricLockScrubsTheWorkspaceCore() {
        val locked = state(live.copy(prefs = AppPreferencesDto(biometricLock = true))).suspendForBackground(true)
        assertTrue(locked.core.suspended)
        assertTrue(locked.core.biometricLocked)
        assertFalse(locked.core.workspaceVerified!!)
        assertNull(locked.core.workspaceScope)
        assertNull(locked.core.workspaceGeneration)
        assertNull(locked.core.identity)
        assertFalse(locked.core.offlineViewingCache)
        assertFalse(locked.core.hasWorkspaceOwner())
    }

    @Test fun preLockSnapshotRaceCannotReinjectWorkspaceOwnerAfterBiometricLock() {
        val before = state(live)
        val inFlight = snapshot(before, live)
        for (locked in listOf(
            before.withBiometricWorkspaceLock(),
            before.copy(core = live.copy(prefs = AppPreferencesDto(biometricLock = true))).suspendForBackground(true),
        )) {
            assertNull(inFlight.merge(locked))
            assertTrue(locked.core.biometricLocked)
            assertEquals(false, locked.core.workspaceVerified)
            assertNull(locked.core.workspaceScope)
            assertNull(locked.core.workspaceGeneration)
            assertNull(locked.core.identity)
            assertFalse(locked.core.hasWorkspaceOwner())
            assertTrue(locked.roomsScope.rooms.isEmpty())
            assertNull(locked.activeRoomDetail)
        }

        val beforeOffline = state(offline)
        assertNull(snapshot(beforeOffline, offline).merge(beforeOffline.withBiometricWorkspaceLock()))

        // Even if a snapshot starts after local lock before Go acknowledges lock,
        // merging its pre-lock core must not re-inject workspace ownership fields.
        val locked = before.withBiometricWorkspaceLock()
        val afterLocalLock = requireNotNull(snapshot(locked, live).merge(locked))
        assertTrue(afterLocalLock.core.biometricLocked)
        assertEquals(false, afterLocalLock.core.workspaceVerified)
        assertNull(afterLocalLock.core.workspaceScope)
        assertNull(afterLocalLock.core.workspaceGeneration)
        assertNull(afterLocalLock.core.identity)
        assertFalse(afterLocalLock.core.offlineViewingCache)
        assertFalse(afterLocalLock.core.hasWorkspaceOwner())
        assertTrue(afterLocalLock.roomsScope.rooms.isEmpty())
        assertNull(afterLocalLock.activeRoomDetail)
        // Flipping biometricLocked to false on unlock must not revive pre-lock ownership.
        assertFalse(afterLocalLock.copy(core = afterLocalLock.core.copy(biometricLocked = false)).core.hasWorkspaceOwner())

        // A Go-emitted locked snapshot carrying a non-zero generation must also scrub cleanly.
        val goLocked = live.copy(
            biometricLocked = true,
            workspaceVerified = false,
            workspaceScope = null,
            workspaceGeneration = 7uL,
            identity = null,
        )
        val mergedGoLock = requireNotNull(snapshot(before, goLocked).merge(before))
        assertTrue(mergedGoLock.core.biometricLocked)
        assertEquals(false, mergedGoLock.core.workspaceVerified)
        assertNull(mergedGoLock.core.workspaceScope)
        assertNull(mergedGoLock.core.workspaceGeneration)
        assertNull(mergedGoLock.core.identity)
        assertFalse(mergedGoLock.core.hasWorkspaceOwner())
        assertTrue(mergedGoLock.roomsScope.rooms.isEmpty())
        assertNull(mergedGoLock.activeRoomDetail)
    }

    @Test fun snapshotRequiresCredentialContinuityEvenIfLegacyCacheFlagsAreSet() {
        assertTrue(state(offline).canAccessContent("snapshot"))
        val disconnected = state(offline).afterNativeDisconnect()
        assertEquals(false, disconnected.core.workspaceVerified)
        assertNull(disconnected.core.workspaceGeneration)
        assertNull(disconnected.core.workspaceScope)
        assertFalse(disconnected.canAccessContent("snapshot"))
        val noOwner = offline.copy(workspaceScope = null)
        for (core in listOf(noOwner, offline.copy(workspaceGeneration = 0uL),
            offline.copy(workspaceScope = " "), offline.copy(workspaceGeneration = null))) {
            val original = state(offline)
            val result = requireNotNull(snapshot(original, core).merge(original))
            assertFalse(state(core).canAccessContent("snapshot"))
            assertFalse(result.canAccessContent("snapshot"))
            assertTrue(result.roomsScope.rooms.isEmpty())
            assertNull(result.activeRoomDetail)
        }
    }

    @Test fun queuedJobsCaptureAtLaunchAndNestedWorkInheritsTheOriginalVisit() = runBlocking {
        val first = WorkspaceVisit(state(live).identityKey(), 1)
        val second = first.copy(owner = first.owner.copy(workspaceGeneration = 8uL))
        val jobs = this@runBlocking.captureWorkspaceOnLaunch()
        val early = withContext(workspaceContext(null)) {
            jobs.async(start = CoroutineStart.LAZY) { queuedVisit.get() }
        }
        val deferred = withContext(workspaceContext(first)) {
            jobs.async(start = CoroutineStart.LAZY) {
                jobs.async { queuedVisit.get() }.await()
            }
        }
        withContext(workspaceContext(second)) {
            assertNotNull(early.await())
            assertNotEquals(second, early.await())
            assertEquals(first, deferred.await())
            assertEquals(second, jobs.async { queuedVisit.get() }.await())
        }
        assertNull(queuedVisit.get())
    }

    @Test fun revokedBeforeDispatchOrDuringNativeCallDropsEvenSuccessfulPayloads() {
        val original = WorkspaceVisit(state(live).identityKey(), 1)
        for (type in listOf("rooms.sendMessage", "media.fetch", "decisions.screenshot", "search.query")) {
            for (replacement in listOf(
                original.copy(runtime = 2),
                original.copy(owner = original.owner.copy(workspaceGeneration = 8uL)),
                original.copy(owner = original.owner.copy(workspaceScope = "beta")),
                original.copy(owner = original.owner.copy(accountId = "another")),
                original.copy(owner = original.owner.copy(actorId = "other")),
            )) {
                var active = original
                var calls = 0
                fun dispatch() = dispatchContent(original, type, null, "request", { visit, _ -> active == visit }) {
                    calls++
                    assertEquals("alpha", it.workspaceScope)
                    assertEquals(7uL, it.workspaceGeneration)
                    active = replacement
                    ActionResponseDto(ok = true, data = JsonPrimitive("late"))
                }
                for (result in listOf(dispatch(), dispatch())) {
                    assertEquals("STALE_SCOPE", result.code)
                    assertFalse(result.ok)
                    assertNull(result.data)
                }
                assertEquals(1, calls)
                assertNotEquals(BitmapKey(original, "url", "same", 64), BitmapKey(replacement, "url", "same", 64))
            }
        }
        val ok = ActionResponseDto(ok = true, data = JsonPrimitive("current"))
        assertSame(ok, dispatchContent(original, "search.query", null, null, { _, _ -> true }) { ok })
        val changed = dispatchContent(original, "media.fetch", null, null, { _, _ -> true }) {
            ActionResponseDto(code = "WORKSPACE_CHANGED", data = JsonPrimitive("discard"))
        }
        assertEquals("STALE_SCOPE", changed.code)
        assertNull(changed.data)
    }

    @Test fun scopedOfflineIgnoresLegacyInventoryAndRevocationPurgesVisibleHistory() {
        val ledger = HostCacheOwners({ error("legacy lookup") }, { _, _ -> error("legacy bind") })
        val prior = state(offline)
        val restored = requireNotNull(snapshot(prior, offline, ledger).merge(prior))
        assertTrue(restored.core.hasWorkspaceOwner())
        assertEquals(listOf(room), restored.roomsScope.rooms)
        for (unconfirmed in listOf(offline.copy(workspaceScope = null), offline.copy(workspaceGeneration = null),
            offline.copy(workspaceScope = ""), legacy)) {
            val closed = requireNotNull(snapshot(restored, unconfirmed, ledger).merge(restored))
            assertTrue(closed.roomsScope.rooms.isEmpty())
            assertNull(closed.activeRoomDetail)
            assertFalse(closed.canAccessContent("search.query"))
        }
    }

    @Test fun oneDirtyEventProbesCoreThenReloadsOnlyTheNewGeneration() {
        for (dirty in listOf(listOf("rooms"), emptyList())) {
            val before = state(live)
            val original = WorkspaceVisit(before.identityKey(), 1)
            val rotated = live.copy(workspaceGeneration = 8uL)
            val replacement = room.copy(id = "new", name = "New room")
            val sent = mutableListOf<SnapshotRequestDto>()
            val read = before.readWorkspace(changedScopes(dirty) + "room:travel") { scopes ->
                if (scopes.hasWorkspaceContent()) {
                    val old = original.snapshot(scopes, roomId = "travel", runId = "old", sinceRev = 16)
                    dispatchSnapshotContent(original, old, { _, _ -> true }) {
                        sent.add(it)
                        SnapshotResponseDto(code = "WORKSPACE_CHANGED")
                    }
                } else {
                    sent.add(SnapshotRequestDto(scopes = scopes))
                    SnapshotResponseDto(ok = true, rev = 17, data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(rotated)))
                }
            }
            assertEquals(2, sent.size)
            assertEquals(7uL, sent.first().workspaceGeneration)
            assertEquals(SnapshotRequestDto(scopes = listOf("core")), sent.last())
            val cleared = requireNotNull(WorkspaceSnapshot(read.response, original.owner).merge(before))
            assertTrue(cleared.roomsScope.rooms.isEmpty())
            assertNull(cleared.activeRoomDetail)
            assertTrue(read.reloadAfterChange(cleared, before.identityKey() != cleared.identityKey()))
            val next = WorkspaceVisit(cleared.identityKey(), 1)
            val fresh = cleared.readWorkspace(workspaceScopes) { scopes ->
                dispatchSnapshotContent(next, next.snapshot(scopes), { visit, _ -> visit == next }) {
                    sent.add(it)
                    SnapshotResponseDto(ok = true, rev = 17, data = mapOf(
                        "core" to CoreBridgeJson.encodeToJsonElement(rotated),
                        "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(replacement))),
                    ))
                }
            }
            assertEquals(3, sent.size)
            assertEquals(8uL, sent.last().workspaceGeneration)
            assertEquals("alpha", sent.last().workspaceScope)
            assertEquals(workspaceScopes, sent.last().scopes)
            assertNull(sent.last().roomId)
            assertNull(sent.last().runId)
            assertEquals(0L, sent.last().sinceRev)
            val loaded = requireNotNull(WorkspaceSnapshot(fresh.response, next.owner).merge(cleared))
            assertEquals(listOf(replacement), loaded.roomsScope.rooms)
            assertFalse(fresh.reloadAfterChange(loaded, false))
        }
    }

    @Test fun lateSnapshotAndInMemoryStateCannotCrossGenerations() {
        val original = state(live)
        val next = original.withWorkspaceCore(live.copy(workspaceGeneration = 8uL))
        assertTrue(next.roomsScope.rooms.isEmpty())
        assertNull(next.activeRoomDetail)
        assertNull(snapshot(original, live).merge(next))
        assertNull(WorkspaceSnapshot(SnapshotResponseDto(ok = true, rev = 18,
            data = mapOf("rooms" to CoreBridgeJson.encodeToJsonElement(rooms))), next.identityKey()).merge(next))
        assertEquals(live.draftTarget("user"), next.core.draftTarget("user"))
        assertNotEquals(live.draftTarget("user"), live.copy(workspaceScope = "beta").draftTarget("user"))
    }
}
