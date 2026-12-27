package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.encodeToJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UnlockCatchUpPolicyTest {

    @Test
    fun `suppresses rapid power-button toggles shorter than MIN_SCREEN_OFF_MS`() {
        val policy = UnlockCatchUpPolicy()
        policy.onScreenOff(nowMs = 1_000L)
        assertEquals(1_000L, policy.screenOffAtMs)

        // Unlock after 9.999s -> suppressed!
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 10_999L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertNull(policy.lastCatchUpAtMs)
        assertNull(policy.screenOffAtMs)
        assertFalse(policy.pendingUnlockCatchUp)
    }

    @Test
    fun `triggers catch-up after minimum screen-off duration and enforces cooldown window after confirmed completion`() {
        val policy = UnlockCatchUpPolicy()
        policy.onScreenOff(nowMs = 10_000L)

        // Exact boundary 10s off -> triggers start!
        assertTrue(
            policy.shouldTriggerCatchUp(
                nowMs = 20_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        // P2-K: Cooldown and consumption occur ONLY once confirmed full sync completes.
        assertNull(policy.lastCatchUpAtMs)
        policy.onCatchUpCompleted(nowMs = 20_050L, succeededFullSync = true)
        assertEquals(20_050L, policy.lastCatchUpAtMs)
        assertFalse(policy.pendingUnlockCatchUp)

        // Another 10s screen-off + unlock within 15s cooldown -> suppressed!
        policy.onScreenOff(nowMs = 24_000L)
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 34_999L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertEquals(20_050L, policy.lastCatchUpAtMs)

        // Screen off again and unlock once cooldown (>= 15s) has elapsed -> triggers!
        policy.onScreenOff(nowMs = 35_000L)
        assertTrue(
            policy.shouldTriggerCatchUp(
                nowMs = 45_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        policy.onCatchUpCompleted(nowMs = 45_010L, succeededFullSync = true)
        assertEquals(45_010L, policy.lastCatchUpAtMs)
    }

    @Test
    fun `P2-7 USER_PRESENT arriving 20ms early while offline preserves bounded wake window and fires once when online and foreground converge`() {
        val policy = UnlockCatchUpPolicy()
        policy.onScreenOff(nowMs = 1_000L)

        // USER_PRESENT arrives at -20ms while transiently offline and just before Activity.onStart()
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 20_000L,
                appInForeground = false,
                hasWorkspaceOwner = true,
                isOnline = false,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertEquals(20_000L, policy.pendingUnlockAtMs)
        assertEquals(20_000L + UnlockCatchUpPolicy.PENDING_UNLOCK_WINDOW_MS, policy.pendingDeadlineMs)
        assertTrue(policy.pendingUnlockCatchUp)

        // +10ms: Activity.onStart() sets foreground=true, still offline -> stays pending!
        assertFalse(
            policy.onForegroundOrBiometricSettled(
                nowMs = 20_010L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = false,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertTrue(policy.pendingUnlockCatchUp)

        // +20ms: Network comes online while foreground -> triggers ONCE!
        assertTrue(
            policy.onForegroundOrBiometricSettled(
                nowMs = 20_020L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        policy.onCatchUpCompleted(nowMs = 20_030L, succeededFullSync = true)
        assertFalse(policy.pendingUnlockCatchUp)
        assertEquals(20_030L, policy.lastCatchUpAtMs)

        // Further settlement ticks do nothing
        assertFalse(
            policy.onForegroundOrBiometricSettled(
                nowMs = 20_050L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
    }

    @Test
    fun `P2-K biometric unlock while offline arms fixed deadline, keeps pending on metadata-only refresh, and fires once when online`() {
        val policy = UnlockCatchUpPolicy()

        // User unlocks biometric lock at t=10_000 while offline -> fixed deadline = 20_000.
        policy.onBiometricUnlocked(nowMs = 10_000L)
        assertTrue(policy.pendingUnlockCatchUp)
        assertEquals(20_000L, policy.pendingDeadlineMs)
        assertNull(policy.lastCatchUpAtMs)

        // Immediate settlement tick while offline -> stays pending!
        assertFalse(
            policy.onForegroundOrBiometricSettled(
                nowMs = 10_050L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = false,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertTrue(policy.pendingUnlockCatchUp)
        assertEquals(20_000L, policy.pendingDeadlineMs)

        // Network returns 1s later -> starts catch-up, but first pass only gets metadata-only (succeededFullSync=false).
        assertTrue(
            policy.onForegroundOrBiometricSettled(
                nowMs = 11_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        policy.onCatchUpCompleted(nowMs = 11_050L, succeededFullSync = false)
        // Still pending within the fixed deadline (deadline was NOT extended)!
        assertTrue(policy.pendingUnlockCatchUp)
        assertEquals(20_000L, policy.pendingDeadlineMs)
        assertNull(policy.lastCatchUpAtMs)

        // Retry succeeds with full non-metadata sync -> consumes pending and starts cooldown!
        assertTrue(
            policy.onForegroundOrBiometricSettled(
                nowMs = 11_500L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        policy.onCatchUpCompleted(nowMs = 11_550L, succeededFullSync = true)
        assertFalse(policy.pendingUnlockCatchUp)
        assertEquals(11_550L, policy.lastCatchUpAtMs)

        // Past fixed deadline after another biometric unlock while offline -> expires cleanly!
        policy.onBiometricUnlocked(nowMs = 40_000L)
        assertEquals(50_000L, policy.pendingDeadlineMs)
        assertFalse(
            policy.onForegroundOrBiometricSettled(
                nowMs = 50_001L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertFalse(policy.pendingUnlockCatchUp)
    }

    @Test
    fun `P2-7 bounded pending wake expires cleanly after PENDING_UNLOCK_WINDOW_MS if app stayed offline or backgrounded`() {
        val policy = UnlockCatchUpPolicy()
        policy.onScreenOff(nowMs = 1_000L)

        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 20_000L,
                appInForeground = false,
                hasWorkspaceOwner = true,
                isOnline = false,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertTrue(policy.pendingUnlockCatchUp)

        // After 10_001ms (> PENDING_UNLOCK_WINDOW_MS) -> expires without firing!
        assertFalse(
            policy.onForegroundOrBiometricSettled(
                nowMs = 20_000L + UnlockCatchUpPolicy.PENDING_UNLOCK_WINDOW_MS + 1L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertFalse(policy.pendingUnlockCatchUp)
        assertNull(policy.lastCatchUpAtMs)
    }

    @Test
    fun `allows wake after unknown sleep and honors readiness and single-flight guards`() {
        val policy = UnlockCatchUpPolicy()

        // Restricted -> blocked and not deferred
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 50_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = true,
            ),
        )
        assertFalse(policy.pendingUnlockCatchUp)

        // Already in-flight -> single-flight suppresses duplicate while keeping pending deadline intact
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 50_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
                inFlight = true,
            ),
        )

        // All guards satisfied with unknown prior screen-off -> triggers!
        assertTrue(
            policy.shouldTriggerCatchUp(
                nowMs = 50_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
                inFlight = false,
            ),
        )
    }

    @Test
    fun `subsequent rapid screen-off cancels stale deferred unlock and measures fresh sleep duration`() {
        val policy = UnlockCatchUpPolicy()
        policy.onScreenOff(nowMs = 1_000L)

        // Unlock while app is in background -> defers
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 20_000L,
                appInForeground = false,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertTrue(policy.pendingUnlockCatchUp)

        // Phone locks again at 30s -> clears deferred flag and records fresh screenOffAtMs = 30_000
        policy.onScreenOff(nowMs = 30_000L)
        assertFalse(policy.pendingUnlockCatchUp)
        assertEquals(30_000L, policy.screenOffAtMs)

        // Rapid unlock 2s later -> MUST be suppressed!
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 32_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertNull(policy.lastCatchUpAtMs)
    }

    @Test
    fun `biometric lock defers catch-up beyond transient window and confirmed external refresh prevents duplicate catch-up`() {
        val policy = UnlockCatchUpPolicy()
        policy.onScreenOff(nowMs = 1_000L)

        // Unlock while biometric lock is active and workspace is scrubbed -> defers
        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 25_000L,
                appInForeground = true,
                hasWorkspaceOwner = false,
                isOnline = true,
                isBiometricLocked = true,
                isRestricted = false,
            ),
        )
        assertTrue(policy.pendingUnlockCatchUp)

        // Even if user takes 15 seconds to authenticate BiometricPrompt, biometric-deferred wake settles cleanly!
        assertTrue(
            policy.onForegroundOrBiometricSettled(
                nowMs = 40_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        policy.onCatchUpCompleted(nowMs = 40_050L, succeededFullSync = true)
        assertFalse(policy.pendingUnlockCatchUp)

        // Confirmed external full refresh suppresses duplicate refresh
        policy.onScreenOff(nowMs = 60_000L)
        policy.shouldTriggerCatchUp(
            nowMs = 80_000L,
            appInForeground = true,
            hasWorkspaceOwner = false,
            isOnline = true,
            isBiometricLocked = true,
            isRestricted = false,
        )
        policy.recordExternalCatchUp(nowMs = 81_000L)
        assertFalse(policy.pendingUnlockCatchUp)
        assertEquals(81_000L, policy.lastCatchUpAtMs)
        assertFalse(
            policy.onForegroundOrBiometricSettled(
                nowMs = 81_100L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
    }

    @Test
    fun `backwards clock jump and reset clear state safely`() {
        val policy = UnlockCatchUpPolicy()
        policy.onScreenOff(nowMs = 50_000L)

        assertFalse(
            policy.shouldTriggerCatchUp(
                nowMs = 40_000L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        assertNull(policy.screenOffAtMs)

        policy.onScreenOff(nowMs = 10_000L)
        policy.recordExternalCatchUp(nowMs = 25_000L)
        policy.reset()
        assertNull(policy.screenOffAtMs)
        assertNull(policy.lastCatchUpAtMs)
        assertFalse(policy.pendingUnlockCatchUp)
    }

    @Test
    fun `R4 #14 offline cache probe never consumes unlock catch-up deadline so reconnecting triggers full sync`() {
        val policy = UnlockCatchUpPolicy()
        policy.onBiometricUnlocked(nowMs = 10_000L)
        assertTrue(policy.pendingUnlockCatchUp)

        val host = HostProfileDto(id = "host_1", accountId = "acc_1", tenantId = "ten_1")
        val human = ActorDto(id = "act_me", tenantId = "ten_1", kind = "human", displayName = "Alex")
        val offlineCore = CoreScopeDto(
            phase = "disconnected",
            online = false,
            activeHost = host,
            tenantId = "ten_1",
            workspaceScope = "ws_1",
            workspaceGeneration = 1uL,
            workspaceVerified = false,
            offlineViewingCache = true,
            identity = null,
        )
        val prev = LingerUiState(nativeCoreActive = true, core = offlineCore)
        val offlineSnap = WorkspaceSnapshot(
            resp = SnapshotResponseDto(
                ok = true,
                rev = 1L,
                data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(offlineCore),
                    "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto()),
                    "live" to CoreBridgeJson.encodeToJsonElement(LiveScopeDto()),
                ),
            ),
            requested = prev.identityKey(),
        )
        val mergedOffline = requireNotNull(offlineSnap.merge(prev))
        assertTrue(mergedOffline.core.hasWorkspaceOwner())
        assertFalse(offlineSnap.lastMergeDecodedRooms)
        assertFalse(offlineSnap.lastMergeDecodedLive)
        assertFalse(mergedOffline.roomsHydratedForAlerts)
        assertFalse(mergedOffline.liveHydratedForAlerts)

        // Offline cache probe MUST evaluate isConfirmedOnlineFullSync == false!
        val offlineConfirmed = UnlockCatchUpPolicy.isConfirmedOnlineFullSync(
            respOk = true,
            metadataOnly = false,
            roomsDecoded = offlineSnap.lastMergeDecodedRooms,
            liveDecoded = offlineSnap.lastMergeDecodedLive,
            hasWorkspaceOwner = mergedOffline.core.hasWorkspaceOwner(),
            isOnline = mergedOffline.core.online,
            hasVerifiedIdentity = mergedOffline.core.identity != null,
            offlineViewingCache = mergedOffline.core.offlineViewingCache,
            isBiometricLocked = mergedOffline.core.biometricLocked,
            isRestricted = mergedOffline.restricted,
        )
        assertFalse(offlineConfirmed)

        // Passing offline probe result keeps pending deadline intact!
        policy.onCatchUpCompleted(nowMs = 10_200L, succeededFullSync = offlineConfirmed)
        assertTrue(policy.pendingUnlockCatchUp)
        assertNull(policy.lastCatchUpAtMs)

        // 1s later network reconnects with verified identity -> catch-up triggers and consumes deadline once!
        assertTrue(
            policy.onForegroundOrBiometricSettled(
                nowMs = 11_200L,
                appInForeground = true,
                hasWorkspaceOwner = true,
                isOnline = true,
                isBiometricLocked = false,
                isRestricted = false,
            ),
        )
        val onlineCore = offlineCore.copy(
            phase = "connected",
            online = true,
            workspaceVerified = true,
            offlineViewingCache = false,
            identity = CurrentIdentityDto(actors = listOf(human), account = AccountRefDto("acc_1")),
        )
        val onlineSnap = WorkspaceSnapshot(
            resp = SnapshotResponseDto(
                ok = true,
                rev = 2L,
                data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(onlineCore),
                    "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto()),
                    "live" to CoreBridgeJson.encodeToJsonElement(LiveScopeDto()),
                ),
            ),
            requested = mergedOffline.identityKey(),
        )
        val mergedOnline = requireNotNull(onlineSnap.merge(mergedOffline))
        assertTrue(onlineSnap.lastMergeDecodedRooms)
        assertTrue(onlineSnap.lastMergeDecodedLive)

        val onlineConfirmed = UnlockCatchUpPolicy.isConfirmedOnlineFullSync(
            respOk = true,
            metadataOnly = false,
            roomsDecoded = onlineSnap.lastMergeDecodedRooms,
            liveDecoded = onlineSnap.lastMergeDecodedLive,
            hasWorkspaceOwner = mergedOnline.core.hasWorkspaceOwner(),
            isOnline = mergedOnline.core.online,
            hasVerifiedIdentity = mergedOnline.core.identity != null,
            offlineViewingCache = mergedOnline.core.offlineViewingCache,
            isBiometricLocked = mergedOnline.core.biometricLocked,
            isRestricted = mergedOnline.restricted,
        )
        assertTrue(onlineConfirmed)
        policy.onCatchUpCompleted(nowMs = 11_250L, succeededFullSync = onlineConfirmed)
        assertFalse(policy.pendingUnlockCatchUp)
        assertEquals(11_250L, policy.lastCatchUpAtMs)
    }
}
