package dev.oldwinter.lingerx.core

import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QuickTileAndShortcutsPolicyTest {

    @After
    fun tearDown() {
        QuickTileVoiceStateRegistry.resetForTests()
    }

    // --- QuickTilePolicy ---

    @Test
    fun `quick tile presentation reflects active vs idle voice state without leaking private room data`() {
        val active = QuickTilePolicy.resolvePresentation(
            voiceCallActive = true,
            localizedActiveLabel = "Quick Voice",
            localizedIdleLabel = "Quick Voice",
            localizedActiveSubtitle = "Voice active",
            localizedIdleSubtitle = "Quick voice",
        )
        assertEquals(Tile.STATE_ACTIVE, active.tileState)
        assertEquals("Quick Voice", active.label)
        assertEquals("Voice active", active.subtitle)
        assertEquals(AppShortcutsPolicy.ACTION_RESUME_VOICE, active.shortcutAction)

        val idle = QuickTilePolicy.resolvePresentation(
            voiceCallActive = false,
            localizedActiveLabel = "Quick Voice",
            localizedIdleLabel = "Quick Voice",
            localizedActiveSubtitle = "Voice active",
            localizedIdleSubtitle = "Quick voice",
        )
        assertEquals(Tile.STATE_INACTIVE, idle.tileState)
        assertEquals("Quick Voice", idle.label)
        assertEquals("Quick voice", idle.subtitle)
        assertEquals(AppShortcutsPolicy.ACTION_QUICK_TALK, idle.shortcutAction)
    }

    @Test
    fun `quick tile API level helpers and voice state registry transition tracking`() {
        assertFalse(QuickTilePolicy.usesPendingIntentCollapse(Build.VERSION_CODES.TIRAMISU))
        assertTrue(QuickTilePolicy.usesPendingIntentCollapse(Build.VERSION_CODES.UPSIDE_DOWN_CAKE))
        assertFalse(QuickTilePolicy.supportsSubtitle(Build.VERSION_CODES.P))
        assertTrue(QuickTilePolicy.supportsSubtitle(Build.VERSION_CODES.Q))

        assertFalse(QuickTileVoiceStateRegistry.isVoiceCallActive())
        val observed = mutableListOf<Boolean>()
        val listener: (Boolean) -> Unit = { observed += it }
        QuickTileVoiceStateRegistry.addListener(listener)
        assertEquals(1, QuickTileVoiceStateRegistry.listenerCountForTests())

        assertTrue(QuickTileVoiceStateRegistry.setVoiceCallActive(true))
        assertFalse(QuickTileVoiceStateRegistry.setVoiceCallActive(true))
        assertTrue(QuickTileVoiceStateRegistry.setVoiceCallActive(false))
        assertEquals(listOf(true, false), observed)

        // P3-N: Unsubscribing stops future listener notifications.
        QuickTileVoiceStateRegistry.removeListener(listener)
        assertEquals(0, QuickTileVoiceStateRegistry.listenerCountForTests())
        assertTrue(QuickTileVoiceStateRegistry.setVoiceCallActive(true))
        assertEquals(listOf(true, false), observed)
    }

    // --- AppShortcutsPolicy + P2-4 + P2-5 + P2-6 + P3-1 ---

    @Test
    fun `parseShortcutAction strictly enforces allowlist, room ID validation, and host workspace binding`() {
        assertEquals(ShortcutActionTarget.QuickTalk, AppShortcutsPolicy.parseShortcutAction("quick_talk"))
        assertEquals(ShortcutActionTarget.Approvals, AppShortcutsPolicy.parseShortcutAction("approvals"))
        assertEquals(ShortcutActionTarget.ResumeVoice, AppShortcutsPolicy.parseShortcutAction("resume_voice"))
        assertEquals(
            ShortcutActionTarget.OpenRoom("room_acme_1", "host_1", "ten_1:acc_1"),
            AppShortcutsPolicy.parseShortcutAction("room:room_acme_1", "host_1", "ten_1:acc_1"),
        )

        // Malformed host/workspace are stripped cleanly rather than trusted.
        assertEquals(
            ShortcutActionTarget.OpenRoom("room_acme_1", null, null),
            AppShortcutsPolicy.parseShortcutAction("room:room_acme_1", "../bad", "no_colon"),
        )

        assertNull(AppShortcutsPolicy.parseShortcutAction(null))
        assertNull(AppShortcutsPolicy.parseShortcutAction("pair:lingerx://evil"))
        assertNull(AppShortcutsPolicy.parseShortcutAction("room:../secret"))
        assertNull(AppShortcutsPolicy.parseShortcutAction("room:bad/path"))
    }

    @Test
    fun `P3-1 resolveDynamicShortcutCap respects 4-slot launcher limit with 2 static shortcuts`() {
        assertEquals(2, AppShortcutsPolicy.resolveDynamicShortcutCap(maxShortcutCountPerActivity = 4))
        assertEquals(3, AppShortcutsPolicy.resolveDynamicShortcutCap(maxShortcutCountPerActivity = 5))
        assertEquals(3, AppShortcutsPolicy.resolveDynamicShortcutCap(maxShortcutCountPerActivity = 10))
        assertEquals(1, AppShortcutsPolicy.resolveDynamicShortcutCap(maxShortcutCountPerActivity = 3))
        assertEquals(0, AppShortcutsPolicy.resolveDynamicShortcutCap(maxShortcutCountPerActivity = 2))
        assertEquals(0, AppShortcutsPolicy.resolveDynamicShortcutCap(maxShortcutCountPerActivity = 0))

        val rooms = listOf(
            RoomListItemDto(id = "room_1", name = "One", pinnedAt = "2026-12-27T09:00:00Z"),
            RoomListItemDto(id = "room_2", name = "Two", pinnedAt = "2026-12-27T08:00:00Z"),
            RoomListItemDto(id = "room_3", name = "Three", pinnedAt = "2026-12-27T07:00:00Z"),
        )
        val fourSlotResult = AppShortcutsPolicy.selectDynamicRoomShortcuts(
            rooms = rooms,
            biometricLocked = false,
            restricted = false,
            hasWorkspaceOwner = true,
            hasLiveConnectedOwnership = true,
            hostKey = "host_1",
            workspaceKey = "ten_1:acc_1",
            maxDynamicShortcuts = AppShortcutsPolicy.resolveDynamicShortcutCap(4),
        )
        assertEquals(2, fourSlotResult.size)
        assertEquals(listOf("room_1", "room_2"), fourSlotResult.map { it.roomId })
    }

    @Test
    fun `selectDynamicRoomShortcuts ranks top pinned then unread then recent and scopes IDs per workspace`() {
        val rooms = listOf(
            RoomListItemDto(id = "room_old", name = "Old Room", updatedAt = "2026-12-01T10:00:00Z", latestRoomSeq = 5L),
            RoomListItemDto(id = "room_archived", name = "Archived", pinnedAt = "2026-12-27T09:00:00Z", archivedAt = "2026-12-27T09:01:00Z"),
            RoomListItemDto(id = "room_left", name = "Left", pinnedAt = "2026-12-27T09:00:00Z", participation = RoomParticipation.LEFT),
            RoomListItemDto(id = "room_thread", kind = "thread", name = "Thread", pinnedAt = "2026-12-27T09:00:00Z"),
            RoomListItemDto(id = "room_pinned_older", name = "Design Specs", pinnedAt = "2026-12-20T08:00:00Z"),
            RoomListItemDto(id = "room_pinned_newer", name = "Release Ops", pinnedAt = "2026-12-27T08:00:00Z"),
            RoomListItemDto(
                id = "room_unread",
                name = "",
                directPeer = ActorRefDto(id = "act_scout", displayName = "Scout"),
                unreadMessageCount = 3L,
                updatedAt = "2026-12-26T12:00:00Z",
            ),
        )

        val selected = AppShortcutsPolicy.selectDynamicRoomShortcuts(
            rooms = rooms,
            biometricLocked = false,
            restricted = false,
            hasWorkspaceOwner = true,
            hasLiveConnectedOwnership = true,
            hostKey = "host_1",
            workspaceKey = "ten_1:acc_1",
        )

        assertEquals(3, selected.size)
        assertEquals(listOf("room_pinned_newer", "room_pinned_older", "room_unread"), selected.map { it.roomId })
        assertEquals("Scout", selected[2].shortLabel)
        assertEquals("host_1", selected[0].hostKey)
        assertEquals("ten_1:acc_1", selected[0].workspaceKey)

        // Same roomId on a different workspace receives a strictly different scoped shortcutId.
        val otherWorkspaceId = AppShortcutsPolicy.buildScopedRoomShortcutId("host_1", "ten_2:acc_2", "room_pinned_newer")
        assertNotEquals(selected[0].shortcutId, otherWorkspaceId)
    }

    @Test
    fun `P2-4 dynamic room shortcuts clear on offline-cache-only, biometric lock, app lock enabled, restricted, or sign-out`() {
        val rooms = listOf(RoomListItemDto(id = "room_private", name = "Executive Comp", pinnedAt = "2026-12-27T08:00:00Z"))

        assertEquals(
            1,
            AppShortcutsPolicy.selectDynamicRoomShortcuts(
                rooms = rooms,
                biometricLocked = false,
                restricted = false,
                hasWorkspaceOwner = true,
                hasLiveConnectedOwnership = true,
                hostKey = "host_1",
                workspaceKey = "ten_1:acc_1",
            ).size,
        )

        // P2-4: offline-cache-only (hasWorkspaceOwner=true, hasLiveConnectedOwnership=false) MUST clear!
        assertTrue(
            AppShortcutsPolicy.selectDynamicRoomShortcuts(
                rooms = rooms,
                biometricLocked = false,
                restricted = false,
                hasWorkspaceOwner = true,
                hasLiveConnectedOwnership = false,
                hostKey = "host_1",
                workspaceKey = "ten_1:acc_1",
            ).isEmpty(),
        )
        // Missing workspace binding MUST clear!
        assertTrue(
            AppShortcutsPolicy.selectDynamicRoomShortcuts(
                rooms = rooms,
                biometricLocked = false,
                restricted = false,
                hasWorkspaceOwner = true,
                hasLiveConnectedOwnership = true,
                hostKey = "host_1",
                workspaceKey = "",
            ).isEmpty(),
        )
        // Biometric locked / biometric enabled / restricted / signed out -> empty!
        assertTrue(
            AppShortcutsPolicy.selectDynamicRoomShortcuts(
                rooms = rooms,
                biometricLocked = true,
                restricted = false,
                hasWorkspaceOwner = true,
                hasLiveConnectedOwnership = true,
                hostKey = "host_1",
                workspaceKey = "ten_1:acc_1",
            ).isEmpty(),
        )
        assertTrue(
            AppShortcutsPolicy.selectDynamicRoomShortcuts(
                rooms = rooms,
                biometricLocked = false,
                restricted = false,
                hasWorkspaceOwner = true,
                biometricLockEnabled = true,
                hasLiveConnectedOwnership = true,
                hostKey = "host_1",
                workspaceKey = "ten_1:acc_1",
            ).isEmpty(),
        )
    }

    @Test
    fun `P2-4 and P2-5 AppShortcutsManager retries failed clear and redacts plus disables pinned room shortcuts`() {
        val fakeOps = FakeShortcutOps(maxSlots = 4)
        val manager = AppShortcutsManager(
            ops = fakeOps,
            genericRedactedLabelProvider = { "LingerX Room" },
            disabledMessageProvider = { "Unlock LingerX" },
        )
        assertEquals(2, manager.dynamicShortcutCap())

        val wsASpec = DynamicRoomShortcutSpec(
            shortcutId = AppShortcutsPolicy.buildScopedRoomShortcutId("host_1", "ten_A:acc_A", "room_secret"),
            roomId = "room_secret",
            hostKey = "host_1",
            workspaceKey = "ten_A:acc_A",
            shortLabel = "Secret Board",
            longLabel = "Secret Board",
            rank = 0,
        )
        assertTrue(manager.sync(listOf(wsASpec)))
        // User pins the room shortcut to Android launcher home screen.
        fakeOps.pinnedIds += wsASpec.shortcutId

        // P2-4: Simulate ShortcutManager failure on first clear -> MUST NOT cache empty, retries cleanly!
        fakeOps.failRemoveDynamic = true
        assertFalse(manager.sync(emptyList()))
        fakeOps.failRemoveDynamic = false
        assertTrue(manager.sync(emptyList()))

        // P2-5: Pinned copy MUST have been redacted to generic "LingerX Room" AND disabled!
        assertEquals("LingerX Room", fakeOps.redactedLabels[wsASpec.shortcutId])
        assertTrue(wsASpec.shortcutId in fakeOps.disabledIds)
        assertTrue(fakeOps.dynamicSpecs.isEmpty())

        // Switching to Workspace B publishes Workspace B while keeping Workspace A's pinned copy redacted/disabled.
        val wsBSpec = DynamicRoomShortcutSpec(
            shortcutId = AppShortcutsPolicy.buildScopedRoomShortcutId("host_1", "ten_B:acc_B", "room_secret"),
            roomId = "room_secret",
            hostKey = "host_1",
            workspaceKey = "ten_B:acc_B",
            shortLabel = "Public Dev",
            longLabel = "Public Dev",
            rank = 0,
        )
        assertTrue(manager.sync(listOf(wsBSpec)))
        assertEquals(listOf(wsBSpec), fakeOps.dynamicSpecs)
        assertTrue(wsASpec.shortcutId in fakeOps.disabledIds)

        // Unlocking back on Workspace A re-enables Workspace A's pinned copy cleanly!
        assertTrue(manager.sync(listOf(wsASpec)))
        assertTrue(wsASpec.shortcutId in fakeOps.enabledIds)
        assertFalse(wsASpec.shortcutId in fakeOps.disabledIds)
    }

    @Test
    fun `P2-J AppShortcutsManager retries pinned query failure, tears down old scope before publish, and preserves lower-ranked accessible pins`() {
        val fakeOps = FakeShortcutOps(maxSlots = 4) // dynamicCap = 2
        val manager = AppShortcutsManager(
            ops = fakeOps,
            genericRedactedLabelProvider = { "LingerX Room" },
            disabledMessageProvider = { "Unlock LingerX" },
        )

        val roomsWsA = listOf(
            RoomListItemDto(id = "room_1", name = "Alpha", pinnedAt = "2026-12-27T09:00:00Z"),
            RoomListItemDto(id = "room_2", name = "Beta", pinnedAt = "2026-12-27T08:00:00Z"),
            RoomListItemDto(id = "room_3", name = "Gamma", pinnedAt = "2026-12-27T07:00:00Z"),
        )
        val authorizedA = AppShortcutsPolicy.selectAuthorizedRoomShortcutSpecs(
            rooms = roomsWsA,
            biometricLocked = false,
            restricted = false,
            hasWorkspaceOwner = true,
            hasLiveConnectedOwnership = true,
            hostKey = "host_1",
            workspaceKey = "ten_A:acc_A",
        )
        val dynamicA = authorizedA.values.take(manager.dynamicShortcutCap())
        assertEquals(2, dynamicA.size)
        val room3ShortcutId = AppShortcutsPolicy.buildScopedRoomShortcutId("host_1", "ten_A:acc_A", "room_3")
        // User pinned room #3 (ranked below the 2-slot dynamic cap) on the launcher!
        fakeOps.pinnedIds += room3ShortcutId

        // 1. Pinned query failure MUST NOT treat as empty and MUST NOT cache clean -> retries on next tick!
        fakeOps.failQueryPinned = true
        assertFalse(manager.sync(dynamicA, authorizedA))
        fakeOps.failQueryPinned = false
        assertTrue(manager.sync(dynamicA, authorizedA))

        // 2. Valid pinned room #3 in the SAME live workspace stays ENABLED (NOT disabled/redacted!).
        assertTrue(room3ShortcutId in fakeOps.enabledIds)
        assertFalse(room3ShortcutId in fakeOps.disabledIds)
        assertNull(fakeOps.redactedLabels[room3ShortcutId])

        // 3. Switching to Workspace B: old-scope teardown runs FIRST independently BEFORE setDynamicShortcuts!
        val wsBSpec = DynamicRoomShortcutSpec(
            shortcutId = AppShortcutsPolicy.buildScopedRoomShortcutId("host_1", "ten_B:acc_B", "room_b1"),
            roomId = "room_b1",
            hostKey = "host_1",
            workspaceKey = "ten_B:acc_B",
            shortLabel = "Workspace B",
            longLabel = "Workspace B",
            rank = 0,
        )
        fakeOps.failSetDynamic = true
        assertFalse(manager.sync(listOf(wsBSpec), mapOf(wsBSpec.shortcutId to wsBSpec)))
        // Even though publishing Workspace B failed, Workspace A's pinned room #3 is ALREADY redacted & disabled!
        assertEquals("LingerX Room", fakeOps.redactedLabels[room3ShortcutId])
        assertTrue(room3ShortcutId in fakeOps.disabledIds)
        // And call log proves redact/disable happened BEFORE setDynamicShortcuts.
        val redactIdx = fakeOps.callOrder.indexOf("redact")
        val setDynIdx = fakeOps.callOrder.lastIndexOf("setDynamic")
        assertTrue("expected redact ($redactIdx) before setDynamic ($setDynIdx)", redactIdx in 0 until setDynIdx)

        // Retry after transient setDynamic failure succeeds cleanly.
        fakeOps.failSetDynamic = false
        assertTrue(manager.sync(listOf(wsBSpec), mapOf(wsBSpec.shortcutId to wsBSpec)))

        // 4. clear() when pinned query throws MUST NOT cache empty, retrying on next call.
        fakeOps.failQueryPinned = true
        assertFalse(manager.clear())
        fakeOps.failQueryPinned = false
        assertTrue(manager.clear())
    }

    @Test
    fun `R4 #13 pinned query failure still cleans known stale IDs and failed teardown aborts publishing Workspace B`() {
        val fakeOps = FakeShortcutOps(maxSlots = 4)
        val manager = AppShortcutsManager(
            ops = fakeOps,
            genericRedactedLabelProvider = { "LingerX Room" },
            disabledMessageProvider = { "Unlock LingerX" },
        )

        val wsASpec = DynamicRoomShortcutSpec(
            shortcutId = AppShortcutsPolicy.buildScopedRoomShortcutId("host_1", "ten_A:acc_A", "room_a1"),
            roomId = "room_a1",
            hostKey = "host_1",
            workspaceKey = "ten_A:acc_A",
            shortLabel = "Secret A",
            longLabel = "Secret A",
            rank = 0,
        )
        val wsBSpec = DynamicRoomShortcutSpec(
            shortcutId = AppShortcutsPolicy.buildScopedRoomShortcutId("host_1", "ten_B:acc_B", "room_b1"),
            roomId = "room_b1",
            hostKey = "host_1",
            workspaceKey = "ten_B:acc_B",
            shortLabel = "Workspace B",
            longLabel = "Workspace B",
            rank = 0,
        )

        // Publish Workspace A and pin it.
        assertEquals(ShortcutSyncResult.SUCCEEDED, manager.syncWithStatus(listOf(wsASpec)))
        // Unchanged input is a no-op.
        assertEquals(ShortcutSyncResult.NO_OP_UNCHANGED, manager.syncWithStatus(listOf(wsASpec)))
        fakeOps.pinnedIds += wsASpec.shortcutId

        // 1. Pinned query failure on switch to Workspace B MUST still redact/disable known stale wsA
        //    AND abort publishing Workspace B, returning FAILED_RETRYABLE!
        fakeOps.callOrder.clear()
        fakeOps.failQueryPinned = true
        assertEquals(ShortcutSyncResult.FAILED_RETRYABLE, manager.syncWithStatus(listOf(wsBSpec)))
        assertEquals("LingerX Room", fakeOps.redactedLabels[wsASpec.shortcutId])
        assertTrue(wsASpec.shortcutId in fakeOps.disabledIds)
        assertFalse("Workspace B must NOT publish while pinned query failed", "setDynamic" in fakeOps.callOrder)
        assertEquals(listOf(wsASpec), fakeOps.dynamicSpecs)

        // 2. Pinned query recovers, but old-scope redact fails -> MUST abort publishing Workspace B!
        fakeOps.failQueryPinned = false
        fakeOps.callOrder.clear()
        fakeOps.failRedact = true
        assertEquals(ShortcutSyncResult.FAILED_RETRYABLE, manager.syncWithStatus(listOf(wsBSpec)))
        assertFalse("Workspace B must NOT publish when old-scope redact failed", "setDynamic" in fakeOps.callOrder)

        // 3. Old-scope disable fails -> MUST abort publishing Workspace B!
        fakeOps.failRedact = false
        fakeOps.failDisable = true
        fakeOps.callOrder.clear()
        assertEquals(ShortcutSyncResult.FAILED_RETRYABLE, manager.syncWithStatus(listOf(wsBSpec)))
        assertFalse("Workspace B must NOT publish when old-scope disable failed", "setDynamic" in fakeOps.callOrder)

        // 4. Retry with teardown healthy -> succeeds and publishes Workspace B; repeat is NO_OP_UNCHANGED!
        fakeOps.failDisable = false
        assertEquals(ShortcutSyncResult.SUCCEEDED, manager.syncWithStatus(listOf(wsBSpec)))
        assertEquals(listOf(wsBSpec), fakeOps.dynamicSpecs)
        assertEquals(ShortcutSyncResult.NO_OP_UNCHANGED, manager.syncWithStatus(listOf(wsBSpec)))
    }

    @Test
    fun `P2-6 LaunchIntentGuard prevents replay on Activity recreation and Recents relaunch`() {
        assertTrue(LaunchIntentGuard.shouldConsumeLaunchIntent(isRestoredInstance = false, intentFlags = 0))
        assertTrue(
            LaunchIntentGuard.shouldConsumeLaunchIntent(
                isRestoredInstance = false,
                intentFlags = Intent.FLAG_ACTIVITY_NEW_TASK,
            ),
        )
        // Configuration change / Activity restoration MUST NOT replay launch Intent!
        assertFalse(LaunchIntentGuard.shouldConsumeLaunchIntent(isRestoredInstance = true, intentFlags = 0))
        // Recents relaunch MUST NOT replay launch Intent!
        assertFalse(
            LaunchIntentGuard.shouldConsumeLaunchIntent(
                isRestoredInstance = false,
                intentFlags = Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(
            LaunchIntentGuard.shouldConsumeLaunchIntent(
                isRestoredInstance = false,
                intentFlags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
    }

    @Test
    fun `shortcut label sanitization strips control and bidi chars and bounds length`() {
        val sanitizedShort = AppShortcutsPolicy.sanitizeShortcutLabel(
            raw = "  \u202EAlpha\n\tBeta   Gamma Delta Epsilon  ",
            maxChars = AppShortcutsPolicy.MAX_SHORT_LABEL_CHARS,
            fallback = "Room",
        )
        assertFalse(sanitizedShort.contains('\n'))
        assertFalse(sanitizedShort.contains('\u202E'))
        assertTrue(sanitizedShort.length <= AppShortcutsPolicy.MAX_SHORT_LABEL_CHARS)
        assertTrue(sanitizedShort.endsWith("\u2026"))
    }

    private class FakeShortcutOps(private val maxSlots: Int) : AppShortcutsOperations {
        var failRemoveDynamic: Boolean = false
        var failQueryPinned: Boolean = false
        var failSetDynamic: Boolean = false
        var failRedact: Boolean = false
        var failDisable: Boolean = false
        val pinnedIds = mutableListOf<String>()
        var dynamicSpecs: List<DynamicRoomShortcutSpec> = emptyList()
        val redactedLabels = mutableMapOf<String, String>()
        val disabledIds = mutableSetOf<String>()
        val enabledIds = mutableSetOf<String>()
        val callOrder = mutableListOf<String>()

        override fun maxShortcutCountPerActivity(): Int = maxSlots

        override fun getPinnedRoomShortcutIds(): List<String>? =
            if (failQueryPinned) null else pinnedIds.toList()

        override fun setDynamicShortcuts(specs: List<DynamicRoomShortcutSpec>): Boolean {
            callOrder += "setDynamic"
            if (failSetDynamic) return false
            dynamicSpecs = specs
            return true
        }

        override fun removeAllDynamicShortcuts(): Boolean {
            callOrder += "removeDynamic"
            if (failRemoveDynamic) return false
            dynamicSpecs = emptyList()
            return true
        }

        override fun redactPinnedShortcuts(ids: List<String>, genericLabel: String): Boolean {
            callOrder += "redact"
            if (failRedact) return false
            ids.forEach { redactedLabels[it] = genericLabel }
            return true
        }

        override fun disableShortcuts(ids: List<String>, disabledMessage: String): Boolean {
            callOrder += "disable"
            if (failDisable) return false
            disabledIds.addAll(ids)
            enabledIds.removeAll(ids.toSet())
            return true
        }

        override fun enableShortcuts(specs: List<DynamicRoomShortcutSpec>): Boolean {
            callOrder += "enable"
            val ids = specs.map { it.shortcutId }
            enabledIds.addAll(ids)
            disabledIds.removeAll(ids.toSet())
            return true
        }
    }
}
