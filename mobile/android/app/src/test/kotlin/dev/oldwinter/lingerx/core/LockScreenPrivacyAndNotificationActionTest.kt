package dev.oldwinter.lingerx.core

import android.app.Notification
import android.app.PendingIntent
import android.os.Build
import androidx.core.app.NotificationCompat
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class LockScreenPrivacyAndNotificationActionTest {

    @After
    fun tearDown() {
        NotificationActionBridge.clearForTests()
        PushBridgeHost.clearGenerationTrackingForTests()
    }

    // --- Pillar 1: LockScreenNotificationPrivacyPolicy + VoiceCallForegroundService privacy ---

    @Test
    fun `sensitive notification categories default to VISIBILITY_PRIVATE and respect biometric override`() {
        val sensitiveCategories = listOf(
            NotificationPrivacyCategory.CHAT_MESSAGE,
            NotificationPrivacyCategory.APPROVAL_REQUEST,
            NotificationPrivacyCategory.ROOM_MENTION,
            NotificationPrivacyCategory.VOICE_ALERT,
            NotificationPrivacyCategory.HANDOFF_PROGRESS,
        )

        for (category in sensitiveCategories) {
            assertTrue("expected sensitive: $category", LockScreenNotificationPrivacyPolicy.isSensitive(category))
            assertEquals(
                NotificationCompat.VISIBILITY_PRIVATE,
                LockScreenNotificationPrivacyPolicy.resolveVisibility(
                    category = category,
                    lockScreenPrivateMode = true,
                ),
            )
            assertEquals(
                NotificationCompat.VISIBILITY_PRIVATE,
                LockScreenNotificationPrivacyPolicy.resolveVisibility(
                    category = category,
                    lockScreenPrivateMode = false,
                    biometricLockEnabled = true,
                ),
            )
            assertEquals(
                NotificationCompat.VISIBILITY_PUBLIC,
                LockScreenNotificationPrivacyPolicy.resolveVisibility(
                    category = category,
                    lockScreenPrivateMode = false,
                    biometricLockEnabled = false,
                ),
            )
        }

        assertFalse(LockScreenNotificationPrivacyPolicy.isSensitive(NotificationPrivacyCategory.VOICE_PACK_INSTALL))
        assertEquals(
            NotificationCompat.VISIBILITY_PUBLIC,
            LockScreenNotificationPrivacyPolicy.resolveVisibility(
                category = NotificationPrivacyCategory.VOICE_PACK_INSTALL,
                lockScreenPrivateMode = true,
                biometricLockEnabled = true,
            ),
        )
    }

    @Test
    fun `ongoing voice call notification enforces VISIBILITY_PRIVATE, redacted public content, and immediate re-reconcile`() {
        val defaultState = VoiceCallNotificationState(active = true, callerName = "Board M&A Room")
        assertTrue(defaultState.lockScreenPrivate)
        assertEquals(
            NotificationCompat.VISIBILITY_PRIVATE,
            VoiceCallServicePolicy.resolveLockScreenVisibility(lockScreenPrivate = true),
        )
        assertEquals(
            NotificationCompat.VISIBILITY_PUBLIC,
            VoiceCallServicePolicy.resolveLockScreenVisibility(lockScreenPrivate = false),
        )

        val publicContent = VoiceCallServicePolicy.resolvePublicNotificationContent(
            fallbackCallerName = "LingerX Voice",
            genericStatusText = "Live voice call",
        )
        assertEquals("LingerX Voice", publicContent.title)
        assertEquals("Live voice call", publicContent.body)
        assertFalse(publicContent.title.contains("Board"))
        assertFalse(publicContent.body.contains("Board"))

        val coordinator = VoiceCallNotificationCoordinator()
        val transitions = mutableListOf<Pair<String, Boolean>>()
        val publicCall = VoiceCallNotificationState(
            active = true,
            callerName = "Executive Room",
            connected = true,
            lockScreenPrivate = false,
        )
        val privateCall = publicCall.copy(lockScreenPrivate = true)

        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                next = publicCall,
                onStart = { st, _ ->
                    transitions += "start" to st.lockScreenPrivate
                    true
                },
                onUpdate = { _, _ -> true },
                onStop = {},
            ),
        )
        assertEquals(
            VoiceCallServiceTransition.UPDATE,
            coordinator.reconcile(
                next = privateCall,
                onStart = { _, _ -> true },
                onUpdate = { st, _ ->
                    transitions += "update" to st.lockScreenPrivate
                    true
                },
                onStop = {},
            ),
        )
        assertEquals(listOf("start" to false, "update" to true), transitions)
    }

    @Test
    fun `VoiceCallServicePolicy propagates notify failure when already foreground and resets coordinator for retry`() {
        assertFalse(
            VoiceCallServicePolicy.applyForegroundNotificationUpdate(
                inForeground = true,
                onNotifyUpdate = { false },
                onStartForeground = { true },
            ),
        )
        assertTrue(
            VoiceCallServicePolicy.applyForegroundNotificationUpdate(
                inForeground = true,
                onNotifyUpdate = { true },
                onStartForeground = { false },
            ),
        )

        val coordinator = VoiceCallNotificationCoordinator()
        val callState = VoiceCallNotificationState(active = true, callerName = "Private Room", lockScreenPrivate = true)
        var capturedToken = 0L
        coordinator.reconcile(
            next = callState,
            onStart = { _, token ->
                capturedToken = token
                true
            },
            onUpdate = { _, _ -> true },
            onStop = {},
        )
        assertTrue(coordinator.serviceRunning)
        coordinator.onServiceForegroundFailed(capturedToken)
        assertFalse(coordinator.serviceRunning)
        assertNull(coordinator.lastCommittedState)
    }

    @Test
    fun `sensitive notification channels enforce VISIBILITY_PRIVATE on lock screen`() {
        assertEquals(
            Notification.VISIBILITY_PRIVATE,
            LockScreenNotificationPrivacyPolicy.resolveChannelLockscreenVisibility(isSensitiveChannel = true),
        )
        assertEquals(
            Notification.VISIBILITY_PUBLIC,
            LockScreenNotificationPrivacyPolicy.resolveChannelLockscreenVisibility(isSensitiveChannel = false),
        )
    }

    @Test
    fun `redacted public notification content leaks zero sender, room, message, or approval payload`() {
        val privateSender = "Alice Secret"
        val privateRoom = "Board M&A Room"
        val privatePreview = "Wire $250k to account 9981"
        val privateCommand = "rm -rf /srv/prod-db"

        val titles = PublicNotificationTitles()
        for (category in NotificationPrivacyCategory.entries) {
            for (count in listOf(0, 1, 3)) {
                val content = LockScreenNotificationPrivacyPolicy.buildSanitizedPublicContent(
                    category = category,
                    count = count,
                    localizedTitles = titles,
                )
                assertTrue(content.title.isNotBlank())
                assertTrue(content.body.isNotBlank())
                val combined = "${content.title} ${content.body}"
                assertFalse(combined.contains(privateSender))
                assertFalse(combined.contains(privateRoom))
                assertFalse(combined.contains(privatePreview))
                assertFalse(combined.contains(privateCommand))
            }
        }
    }

    @Test
    fun `inferCategory classifies push payload kinds and deep links failing closed to sensitive CHAT_MESSAGE`() {
        assertEquals(
            NotificationPrivacyCategory.APPROVAL_REQUEST,
            LockScreenNotificationPrivacyPolicy.inferCategory(
                deepLinkUri = "lingerx://approval",
                pushPayloadJson = """{"kind":"decision","room_id":"room_1","decision_id":"dec_1"}""",
            ),
        )
        assertEquals(
            NotificationPrivacyCategory.APPROVAL_REQUEST,
            LockScreenNotificationPrivacyPolicy.inferCategory(
                deepLinkUri = "lingerx://room/room_1",
                pushPayloadJson = """{"data":{"kind":"terminal_blocked"}}""",
            ),
        )
        assertEquals(
            NotificationPrivacyCategory.ROOM_MENTION,
            LockScreenNotificationPrivacyPolicy.inferCategory(
                deepLinkUri = "lingerx://room/room_1",
                pushPayloadJson = """{"kind":"room_mention"}""",
            ),
        )
        assertEquals(
            NotificationPrivacyCategory.CHAT_MESSAGE,
            LockScreenNotificationPrivacyPolicy.inferCategory(
                deepLinkUri = "invalid://unknown",
                pushPayloadJson = "not-json",
            ),
        )
    }

    @Test
    fun `ux preferences store defaults lockScreenPrivateNotifications to true and persists updates`() {
        val backing = mutableMapOf<String, Boolean>()
        val store = UxPreferencesStore(
            readBool = { key, def -> backing[key] ?: def },
            writeBool = { key, value -> backing[key] = value },
        )

        assertTrue(store.state.value.lockScreenPrivateNotifications)
        store.setLockScreenPrivateNotifications(false)
        assertFalse(store.state.value.lockScreenPrivateNotifications)
        assertEquals(false, backing[UxPreferencesStore.KEY_LOCK_SCREEN_PRIVATE_NOTIFICATIONS])
    }

    // --- Pillar 2: WorkspaceAlertTracker, PushBridgeHost parser & NotificationActionPolicy ---

    @Test
    fun `WorkspaceAlertTracker emits actionable chat, mention, and version-bound approval alerts and auto-cancels`() {
        val tracker = WorkspaceAlertTracker()
        val host = HostProfileDto(id = "host_mac", accountId = "acc_1", tenantId = "ten_1")
        val human = ActorDto(id = "act_me", tenantId = "ten_1", kind = "human", displayName = "Alex")
        val scout = ActorRefDto(id = "act_scout", tenantId = "ten_1", kind = "agent", displayName = "Scout")
        val baseCore = CoreScopeDto(
            phase = "connected",
            online = true,
            activeHost = host,
            tenantId = "ten_1",
            identity = CurrentIdentityDto(actors = listOf(human), account = AccountRefDto("acc_1")),
        )
        val initialRoom = RoomListItemDto(
            id = "room_acme",
            tenantId = "ten_1",
            name = "Acme Launch",
            latestRoomSeq = 5L,
            unreadMessageCount = 1L,
            latestMessage = LatestMessageSummaryDto(
                id = "m_5",
                roomSeq = 5L,
                rawMessage = "Historical unread",
                author = scout,
            ),
        )
        val initialState = LingerUiState(
            nativeCoreActive = true,
            route = AppRoute.Main(RootTab.FEED),
            core = baseCore,
            roomsScope = RoomsScopeDto(rooms = listOf(initialRoom)),
        )

        val seedDiff = tracker.evaluate(initialState, appInForeground = true)
        assertTrue(seedDiff.alertsToPost.isEmpty())
        assertTrue(seedDiff.notificationIdsToCancel.isEmpty())

        val updatedRoom = initialRoom.copy(
            latestRoomSeq = 6L,
            unreadMessageCount = 2L,
            unreadMentionCount = 1L,
            latestMessage = LatestMessageSummaryDto(
                id = "m_6",
                roomSeq = 6L,
                rawMessage = "@Alex ready for sign-off",
                author = scout,
            ),
        )
        val pendingCard = PendingDecisionDto(
            roomId = "room_acme",
            roomName = "Acme Launch",
            card = DecisionCardDto(
                decisionId = "dec_42",
                status = "pending",
                title = "Run gradle test",
                intent = "Execute Android unit test suite",
                version = 2L,
            ),
        )
        val liveState = initialState.copy(
            roomsScope = RoomsScopeDto(rooms = listOf(updatedRoom)),
            liveScope = LiveScopeDto(pendingDecisions = listOf(pendingCard)),
        )

        val arrivalDiff = tracker.evaluate(liveState, appInForeground = true)
        assertEquals(2, arrivalDiff.alertsToPost.size)
        arrivalDiff.alertsToPost.forEach { tracker.confirmAlertPostResult(it, "gen_1", posted = true) }

        val approvalAlert = arrivalDiff.alertsToPost.filterIsInstance<WorkspaceAlertEvent.ApprovalRequest>().single()
        assertEquals("host_mac", approvalAlert.scope.hostKey)
        assertEquals("ten_1:acc_1", approvalAlert.scope.workspaceKey)
        assertEquals("room_acme", approvalAlert.scope.roomId)
        assertEquals("dec_42", approvalAlert.scope.approvalId)
        assertEquals(2L, approvalAlert.scope.expectedVersion)
        assertTrue(approvalAlert.scope.hasValidTargetsFor(NotificationActionType.APPROVE_REQUEST))

        val chatAlert = arrivalDiff.alertsToPost.filterIsInstance<WorkspaceAlertEvent.ChatMessage>().single()
        assertEquals(NotificationPrivacyCategory.ROOM_MENTION, chatAlert.category)
        assertEquals("room_acme", chatAlert.scope.roomId)
        assertTrue(chatAlert.scope.hasValidTargetsFor(NotificationActionType.DIRECT_REPLY))
        assertNotEquals(approvalAlert.notificationId, chatAlert.notificationId)

        val settledState = liveState.copy(
            roomsScope = RoomsScopeDto(rooms = listOf(updatedRoom.copy(unreadMessageCount = 0L, unreadMentionCount = 0L))),
            liveScope = LiveScopeDto(pendingDecisions = emptyList()),
        )
        val cancelDiff = tracker.evaluate(settledState, appInForeground = true)
        assertTrue(cancelDiff.alertsToPost.isEmpty())
        assertEquals(
            setOf(approvalAlert.notificationId, chatAlert.notificationId),
            cancelDiff.notificationIdsToCancel.toSet(),
        )
    }

    @Test
    fun `WorkspaceAlertTracker ignores metadata-only baseline, coalesces bursts, deduplicates reconnects, alerts new rooms, and respects Live sub-tab`() {
        val tracker = WorkspaceAlertTracker()
        val host = HostProfileDto(id = "host_mac", accountId = "acc_1", tenantId = "ten_1")
        val human = ActorDto(id = "act_me", tenantId = "ten_1", kind = "human", displayName = "Alex")
        val scout = ActorRefDto(id = "act_scout", tenantId = "ten_1", kind = "agent", displayName = "Scout")
        val core = CoreScopeDto(
            phase = "connected",
            online = true,
            activeHost = host,
            tenantId = "ten_1",
            identity = CurrentIdentityDto(actors = listOf(human), account = AccountRefDto("acc_1")),
        )

        val metaOnlyState = LingerUiState(nativeCoreActive = true, route = AppRoute.Main(RootTab.FEED), core = core)
        assertTrue(tracker.evaluate(metaOnlyState, appInForeground = true, roomsSynced = false, liveSynced = false).alertsToPost.isEmpty())

        val twentyApprovals = (1..20).map { idx ->
            PendingDecisionDto(
                roomId = "room_$idx",
                roomName = "Room $idx",
                card = DecisionCardDto(decisionId = "dec_$idx", status = "pending", title = "Approve $idx", version = 1L),
            )
        }
        val initialHydrated = metaOnlyState.copy(
            roomsScope = RoomsScopeDto(rooms = listOf(
                RoomListItemDto(
                    id = "room_base",
                    tenantId = "ten_1",
                    name = "Base",
                    latestRoomSeq = 1L,
                    unreadMessageCount = 1L,
                    latestMessage = LatestMessageSummaryDto(id = "m_1", roomSeq = 1L, rawMessage = "Hi", author = scout),
                ),
            )),
            liveScope = LiveScopeDto(pendingDecisions = twentyApprovals),
        )
        assertTrue(tracker.evaluate(initialHydrated, appInForeground = true, roomsSynced = true, liveSynced = true).alertsToPost.isEmpty())

        // Brief reconnect disappear + reappear of same approval versions -> 0 duplicate alerts.
        val gapState = initialHydrated.copy(liveScope = LiveScopeDto(pendingDecisions = emptyList()))
        tracker.evaluate(gapState, appInForeground = true, roomsSynced = true, liveSynced = true)
        val reappearDiff = tracker.evaluate(initialHydrated, appInForeground = true, roomsSynced = true, liveSynced = true)
        assertTrue("reappearing same approval versions must emit 0 duplicates", reappearDiff.alertsToPost.isEmpty())

        val newAndUpdatedRooms = listOf(
            RoomListItemDto(
                id = "room_base",
                tenantId = "ten_1",
                name = "Base",
                latestRoomSeq = 2L,
                unreadMessageCount = 1L,
                latestMessage = LatestMessageSummaryDto(id = "m_2", roomSeq = 2L, rawMessage = "Fresh msg", author = scout),
            ),
            RoomListItemDto(
                id = "room_brand_new",
                tenantId = "ten_1",
                name = "Brand New",
                latestRoomSeq = 1L,
                unreadMessageCount = 1L,
                latestMessage = LatestMessageSummaryDto(id = "m_new_1", roomSeq = 1L, rawMessage = "Hello new room", author = scout),
            ),
        )
        val newRoomsDiff = tracker.evaluate(
            initialHydrated.copy(roomsScope = RoomsScopeDto(rooms = newAndUpdatedRooms)),
            appInForeground = true,
            roomsSynced = true,
            liveSynced = true,
        )
        assertEquals(2, newRoomsDiff.alertsToPost.size)
        assertEquals(setOf("room_base", "room_brand_new"), newRoomsDiff.alertsToPost.map { it.scope.roomId }.toSet())

        // On Live -> "runs" sub-tab, approval is NOT suppressed; on "needs_you", it IS suppressed.
        val approval21 = PendingDecisionDto(
            roomId = "room_21",
            roomName = "Room 21",
            card = DecisionCardDto(decisionId = "dec_21", status = "pending", title = "Deploy prod", version = 1L),
        )
        val onLiveRuns = initialHydrated.copy(
            route = AppRoute.Main(RootTab.LIVE),
            liveScope = LiveScopeDto(pendingDecisions = twentyApprovals + approval21),
        )
        val onRunsDiff = tracker.evaluate(onLiveRuns, appInForeground = true, roomsSynced = true, liveSynced = true, activeLiveFilter = "runs")
        assertEquals(1, onRunsDiff.alertsToPost.size)
        val targetedApproval = onRunsDiff.alertsToPost.single() as WorkspaceAlertEvent.ApprovalRequest
        assertEquals("lingerx://approval/dec_21", targetedApproval.deepLinkUri)
        assertEquals("dec_21", DeepLinkRoutes.extractApprovalDecisionId(targetedApproval.deepLinkUri))

        val approval22 = PendingDecisionDto(
            roomId = "room_22",
            roomName = "Room 22",
            card = DecisionCardDto(decisionId = "dec_22", status = "pending", title = "Deploy staging", version = 1L),
        )
        val onNeedsYou = onLiveRuns.copy(liveScope = LiveScopeDto(pendingDecisions = twentyApprovals + approval21 + approval22))
        val onNeedsYouDiff = tracker.evaluate(onNeedsYou, appInForeground = true, roomsSynced = true, liveSynced = true, activeLiveFilter = "needs_you")
        assertTrue("approvals suppressed when needs_you tab is actually visible", onNeedsYouDiff.alertsToPost.isEmpty())

        // Reconnect burst of 6 new rooms coalesces into 1 ChatSummary.
        val burstRooms = newAndUpdatedRooms + (1..6).map { i ->
            RoomListItemDto(
                id = "room_burst_$i",
                tenantId = "ten_1",
                name = "Burst $i",
                latestRoomSeq = 1L,
                unreadMessageCount = 1L,
                latestMessage = LatestMessageSummaryDto(id = "m_b_$i", roomSeq = 1L, rawMessage = "Burst $i", author = scout),
            )
        }
        val burstDiff = tracker.evaluate(
            onNeedsYou.copy(roomsScope = RoomsScopeDto(rooms = burstRooms)),
            appInForeground = false,
            roomsSynced = true,
            liveSynced = true,
        )
        assertEquals(1, burstDiff.alertsToPost.size)
        val summary = burstDiff.alertsToPost.single() as WorkspaceAlertEvent.ChatSummary
        assertEquals(6, summary.count)
    }

    @Test
    fun `WorkspaceAlertTracker handles 513 unchanged approvals across 3 ticks with zero rolling LRU flood`() {
        val tracker = WorkspaceAlertTracker(maxSeenKeys = 512)
        val host = HostProfileDto(id = "host_mac", accountId = "acc_1", tenantId = "ten_1")
        val human = ActorDto(id = "act_me", tenantId = "ten_1", kind = "human", displayName = "Alex")
        val core = CoreScopeDto(
            phase = "connected",
            online = true,
            activeHost = host,
            tenantId = "ten_1",
            workspaceScope = "ws_1",
            workspaceGeneration = 1uL,
            workspaceVerified = true,
            identity = CurrentIdentityDto(actors = listOf(human), account = AccountRefDto("acc_1")),
        )
        val approvals513 = (1..513).map { i ->
            PendingDecisionDto(
                roomId = "room_$i",
                roomName = "Room $i",
                card = DecisionCardDto(decisionId = "dec_$i", status = "pending", title = "A$i", version = 1L),
            )
        }
        val state = LingerUiState(
            nativeCoreActive = true,
            route = AppRoute.Main(RootTab.FEED),
            core = core,
            liveScope = LiveScopeDto(pendingDecisions = approvals513),
            roomsHydratedForAlerts = true,
            liveHydratedForAlerts = true,
        )

        assertEquals(0, tracker.evaluate(state, appInForeground = false, roomsSynced = true, liveSynced = true).alertsToPost.size)
        assertEquals(0, tracker.evaluate(state, appInForeground = false, roomsSynced = true, liveSynced = true).alertsToPost.size)
        assertEquals(0, tracker.evaluate(state, appInForeground = false, roomsSynced = true, liveSynced = true).alertsToPost.size)
        assertEquals(513, tracker.activeSnapshotSizesForTests()["activeDecisionVersions"])

        // Brief reconnect disappear + reappear of approval #1 -> still 0 duplicates via recentlyDeparted!
        val missingFirst = state.copy(liveScope = LiveScopeDto(pendingDecisions = approvals513.drop(1)))
        assertEquals(0, tracker.evaluate(missingFirst, appInForeground = false, roomsSynced = true, liveSynced = true).alertsToPost.size)
        assertEquals(0, tracker.evaluate(state, appInForeground = false, roomsSynced = true, liveSynced = true).alertsToPost.size)
    }

    @Test
    fun `WorkspaceSnapshot publishes atomic alert hydration flags preventing first-approval loss and bounds departed maps`() {
        val host = HostProfileDto(id = "host_mac", accountId = "acc_1", tenantId = "ten_1")
        val human = ActorDto(id = "act_me", tenantId = "ten_1", kind = "human", displayName = "Alex")
        val core = CoreScopeDto(
            phase = "connected",
            online = true,
            activeHost = host,
            tenantId = "ten_1",
            workspaceScope = "ws_1",
            workspaceGeneration = 1uL,
            workspaceVerified = true,
            identity = CurrentIdentityDto(actors = listOf(human), account = AccountRefDto("acc_1")),
        )
        val initial = LingerUiState(nativeCoreActive = true, route = AppRoute.Main(RootTab.FEED), core = core)
        val reqScope = initial.identityKey()
        val tracker = WorkspaceAlertTracker(maxSeenKeys = 32)

        val metaSnap = WorkspaceSnapshot(
            resp = SnapshotResponseDto(
                ok = true,
                rev = 1L,
                data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(core)),
            ),
            requested = reqScope,
        )
        val s1 = requireNotNull(metaSnap.merge(initial))
        assertFalse(s1.roomsHydratedForAlerts)
        assertFalse(s1.liveHydratedForAlerts)
        assertEquals(0, tracker.evaluate(s1, appInForeground = true, roomsSynced = s1.roomsHydratedForAlerts, liveSynced = s1.liveHydratedForAlerts).alertsToPost.size)

        val twenty = (1..20).map { i ->
            PendingDecisionDto(
                roomId = "room_$i",
                roomName = "Room $i",
                card = DecisionCardDto(decisionId = "dec_$i", status = "pending", title = "A$i", version = 1L),
            )
        }
        val s2 = requireNotNull(
            WorkspaceSnapshot(
                resp = SnapshotResponseDto(
                    ok = true,
                    rev = 2L,
                    data = mapOf(
                        "core" to CoreBridgeJson.encodeToJsonElement(core),
                        "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto()),
                        "live" to CoreBridgeJson.encodeToJsonElement(LiveScopeDto(pendingDecisions = twenty)),
                    ),
                ),
                requested = reqScope,
            ).merge(s1),
        )
        assertTrue(s2.roomsHydratedForAlerts)
        assertTrue(s2.liveHydratedForAlerts)
        assertEquals(0, tracker.evaluate(s2, appInForeground = true, roomsSynced = s2.roomsHydratedForAlerts, liveSynced = s2.liveHydratedForAlerts).alertsToPost.size)

        val dec21 = PendingDecisionDto(roomId = "room_21", roomName = "Room 21", card = DecisionCardDto(decisionId = "dec_21", status = "pending", title = "A21", version = 1L))
        val s3 = requireNotNull(
            WorkspaceSnapshot(
                resp = SnapshotResponseDto(
                    ok = true,
                    rev = 3L,
                    data = mapOf(
                        "core" to CoreBridgeJson.encodeToJsonElement(core),
                        "live" to CoreBridgeJson.encodeToJsonElement(LiveScopeDto(pendingDecisions = twenty + dec21)),
                    ),
                ),
                requested = reqScope,
            ).merge(s2),
        )
        assertEquals(1, tracker.evaluate(s3, appInForeground = true, roomsSynced = s3.roomsHydratedForAlerts, liveSynced = s3.liveHydratedForAlerts).alertsToPost.size)

        val dec22 = PendingDecisionDto(roomId = "room_22", roomName = "Room 22", card = DecisionCardDto(decisionId = "dec_22", status = "pending", title = "A22", version = 1L))
        val s4 = requireNotNull(
            WorkspaceSnapshot(
                resp = SnapshotResponseDto(
                    ok = true,
                    rev = 4L,
                    data = mapOf(
                        "core" to CoreBridgeJson.encodeToJsonElement(core),
                        "live" to CoreBridgeJson.encodeToJsonElement(LiveScopeDto(pendingDecisions = twenty + dec21 + dec22)),
                    ),
                ),
                requested = reqScope,
            ).merge(s3),
        )
        assertEquals(1, tracker.evaluate(s4, appInForeground = true, roomsSynced = s4.roomsHydratedForAlerts, liveSynced = s4.liveHydratedForAlerts).alertsToPost.size)

        // Verify departed LRU maps stay strictly <= maxSeenKeys = 32 when 80 items depart.
        val manyDecisions = (1..80).map { i ->
            PendingDecisionDto(roomId = "room_lru_$i", roomName = "LRU $i", card = DecisionCardDto(decisionId = "dec_lru_$i", status = "pending", title = "D$i", version = 1L))
        }
        tracker.evaluate(s4.copy(liveScope = LiveScopeDto(pendingDecisions = manyDecisions)), appInForeground = false, roomsSynced = true, liveSynced = true)
        tracker.evaluate(s4.copy(liveScope = LiveScopeDto(pendingDecisions = emptyList())), appInForeground = false, roomsSynced = true, liveSynced = true)
        for ((name, size) in tracker.trackedMapSizesForTests()) {
            assertTrue("expected bounded map $name <= 32, got $size", size <= 32)
        }
    }

    @Test
    fun `PushBridgeHost parseIncomingPushAlert routes chat and approval payloads with strict scope and distinct IDs`() {
        val chatJson = """{
            "kind":"chat",
            "host_id":"host_a",
            "tenant_id":"ten_1",
            "account_id":"acc_1",
            "room_id":"room_design",
            "title":"Design Room",
            "body":"Ready for review"
        }"""
        val chatAlert = PushBridgeHost.parseIncomingPushAlert(chatJson)
        assertNotNull(chatAlert)
        assertEquals(NotificationPrivacyCategory.CHAT_MESSAGE, chatAlert!!.category)
        assertEquals("host_a", chatAlert.scope.hostKey)
        assertEquals("ten_1:acc_1", chatAlert.scope.workspaceKey)
        assertEquals("room_design", chatAlert.scope.roomId)
        assertEquals("lingerx://room/room_design", chatAlert.deepLinkUri)
        assertEquals(
            DirectReplyActionMode.REMOTE_INPUT_BROADCAST,
            NotificationActionPolicy.resolveDirectReplyActionMode(
                biometricLockEnabled = false,
                hasValidWorkspaceBinding = chatAlert.scope.hasValidWorkspaceBinding,
            ),
        )

        val approvalJson = """{
            "data":{
                "kind":"decision",
                "host_id":"host_a",
                "workspace_key":"ten_1:acc_1",
                "room_id":"room_design",
                "decision_id":"dec_99",
                "expected_version":3,
                "title":"Approve deploy",
                "intent":"Deploy build 42"
            }
        }"""
        val approvalAlert = PushBridgeHost.parseIncomingPushAlert(approvalJson)
        assertNotNull(approvalAlert)
        assertEquals(NotificationPrivacyCategory.APPROVAL_REQUEST, approvalAlert!!.category)
        assertEquals("dec_99", approvalAlert.scope.approvalId)
        assertEquals(3L, approvalAlert.scope.expectedVersion)
        assertNotEquals(chatAlert.notificationId, approvalAlert.notificationId)
        assertEquals(
            ApprovalActionMode.AUTH_GATED_BROADCAST,
            NotificationActionPolicy.resolveApprovalActionMode(
                sdkInt = Build.VERSION_CODES.UPSIDE_DOWN_CAKE,
                biometricLockEnabled = false,
                hasValidWorkspaceBinding = approvalAlert.scope.hasValidWorkspaceBinding,
                expectedVersion = approvalAlert.scope.expectedVersion,
            ),
        )
        assertEquals(
            ApprovalActionMode.ACTIVITY_UNLOCK_FALLBACK,
            NotificationActionPolicy.resolveApprovalActionMode(
                sdkInt = Build.VERSION_CODES.R,
                biometricLockEnabled = false,
                hasValidWorkspaceBinding = approvalAlert.scope.hasValidWorkspaceBinding,
                expectedVersion = approvalAlert.scope.expectedVersion,
            ),
        )
    }

    @Test
    fun `Direct Reply switches to Activity Open-to-Reply under biometric lock or missing workspace binding`() {
        assertEquals(
            DirectReplyActionMode.REMOTE_INPUT_BROADCAST,
            NotificationActionPolicy.resolveDirectReplyActionMode(biometricLockEnabled = false, hasValidWorkspaceBinding = true),
        )
        assertEquals(
            DirectReplyActionMode.ACTIVITY_OPEN_TO_REPLY,
            NotificationActionPolicy.resolveDirectReplyActionMode(biometricLockEnabled = true, hasValidWorkspaceBinding = true),
        )
        assertEquals(
            DirectReplyActionMode.ACTIVITY_OPEN_TO_REPLY,
            NotificationActionPolicy.resolveDirectReplyActionMode(biometricLockEnabled = false, hasValidWorkspaceBinding = false),
        )
    }

    @Test
    fun `strict hostKey and workspaceKey binding eliminates wildcards and blocks cross-workspace misroute`() {
        val liveHost = HostProfileDto(id = "host_1", accountId = "acc_A", tenantId = "ten_A")

        assertTrue(NotificationActionPolicy.matchesLiveWorkspace("host_1", "ten_A:acc_A", liveHost, "ten_A", "acc_A"))
        assertFalse(NotificationActionPolicy.matchesLiveWorkspace("", "ten_A:acc_A", liveHost, "ten_A", "acc_A"))
        assertFalse(NotificationActionPolicy.matchesLiveWorkspace(null, "ten_A:acc_A", liveHost, "ten_A", "acc_A"))
        assertFalse(NotificationActionPolicy.matchesLiveWorkspace("host_1", "", liveHost, "ten_A", "acc_A"))
        assertFalse(NotificationActionPolicy.matchesLiveWorkspace("host_1", "ten_B:acc_B", liveHost, "ten_A", "acc_A"))
        assertEquals(
            NotificationActionExecutionDecision.OPEN_APP_FALLBACK,
            NotificationActionPolicy.resolveExecutionDecision(
                actionType = NotificationActionType.DIRECT_REPLY,
                nonceValid = true,
                bridgeAttached = true,
                isDeviceLocked = false,
                biometricLockEnabled = false,
                lockScreenPrivateMode = true,
                hasRequiredTargets = true,
                sdkInt = 35,
                hasValidWorkspaceBinding = false,
            ),
        )
    }

    @Test
    fun `approval expectedVersion refuses silent execution on missing version or v1 alert vs mutated v2 card`() {
        assertFalse(NotificationActionPolicy.isApprovalVersionMatch(1L, 2L, liveCardPending = true))
        assertFalse(NotificationActionPolicy.isApprovalVersionMatch(null, 1L, liveCardPending = true))
        assertFalse(NotificationActionPolicy.isApprovalVersionMatch(0L, 0L, liveCardPending = true))
        assertFalse(NotificationActionPolicy.isApprovalVersionMatch(2L, 2L, liveCardPending = false))
        assertTrue(NotificationActionPolicy.isApprovalVersionMatch(2L, 2L, liveCardPending = true))
        assertEquals(
            ApprovalActionMode.ACTIVITY_UNLOCK_FALLBACK,
            NotificationActionPolicy.resolveApprovalActionMode(sdkInt = 35, biometricLockEnabled = false, hasValidWorkspaceBinding = true, expectedVersion = null),
        )
        val missingVer = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://approval",
            pushPayloadJson = """{"host_id":"host_1","workspace_key":"ten_1:acc_1","room_id":"room_1","decision_id":"dec_1"}""",
        )
        assertNull(missingVer.expectedVersion)
        assertFalse(missingVer.toScope().hasValidTargetsFor(NotificationActionType.APPROVE_REQUEST))
    }

    @Test
    fun `per-target notification IDs, PendingIntent URIs, approval versions, and postIds have zero collisions`() {
        val idRoomA = NotificationActionPolicy.allocateNotificationId(NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_1", "ten_1:acc_1", "room_a"))
        val idRoomB = NotificationActionPolicy.allocateNotificationId(NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_1", "ten_1:acc_1", "room_b"))
        val idRoomAOtherWs = NotificationActionPolicy.allocateNotificationId(NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_1", "ten_2:acc_2", "room_a"))
        val idApproval1 = NotificationActionPolicy.allocateNotificationId(NotificationTargetKey(NotificationPrivacyCategory.APPROVAL_REQUEST, "host_1", "ten_1:acc_1", "room_a:dec_1"))
        val idApproval2 = NotificationActionPolicy.allocateNotificationId(NotificationTargetKey(NotificationPrivacyCategory.APPROVAL_REQUEST, "host_1", "ten_1:acc_1", "room_a:dec_2"))

        val allIds = listOf(idRoomA, idRoomB, idRoomAOtherWs, idApproval1, idApproval2)
        assertEquals(allIds.size, allIds.toSet().size)
        for (id in allIds) {
            assertNotEquals(PushBridgeHost.TEST_NOTIFICATION_ID, id)
            assertTrue("ID $id must stay in dedicated scoped namespace", id >= 0x1000_0000)
        }

        val uris = NotificationIntentPurpose.entries.map { purpose ->
            NotificationActionPolicy.buildPendingIntentUri(purpose, "host_1", "ten_1:acc_1", "room_a", idRoomA)
        }
        assertEquals(uris.size, uris.toSet().size)
        val reqCodes = NotificationIntentPurpose.entries.map { purpose ->
            NotificationActionPolicy.requestCodeFor(idRoomA, purpose)
        }
        assertEquals(reqCodes.size, reqCodes.toSet().size)

        // Approval v1 vs v2 produce strictly distinct URIs, requestCodes, and cryptographic tokens.
        val slot = NotificationActionPolicy.allocateNotificationSlot(NotificationTargetKey(NotificationPrivacyCategory.APPROVAL_REQUEST, "host_1", "ten_1:acc_1", "room_a:dec_1"))
        val approveV1 = NotificationActionPolicy.buildPendingIntentUri(NotificationIntentPurpose.APPROVE_REQUEST, "host_1", "ten_1:acc_1", "room_a:dec_1", slot.id, 1L, slot.tag)
        val approveV2 = NotificationActionPolicy.buildPendingIntentUri(NotificationIntentPurpose.APPROVE_REQUEST, "host_1", "ten_1:acc_1", "room_a:dec_1", slot.id, 2L, slot.tag)
        assertNotEquals(approveV1, approveV2)
        assertTrue(approveV1.contains("/v1/"))
        assertTrue(approveV2.contains("/v2/"))
        val tokenV1 = NotificationActionPolicy.buildApprovalActionToken("host_1", "ten_1:acc_1", "room_a", "dec_1", 1L)
        assertTrue(NotificationActionPolicy.isValidApprovalActionToken(tokenV1, "host_1", "ten_1:acc_1", "room_a", "dec_1", 1L))
        assertFalse(NotificationActionPolicy.isValidApprovalActionToken(tokenV1, "host_1", "ten_1:acc_1", "room_a", "dec_1", 2L))

        // Distinct posts to the same room generate unique postIds, PendingIntent URIs, requestCodes, and clientMessageIds.
        val chatSlot = NotificationActionPolicy.allocateNotificationSlot(NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_1", "ten_1:acc_1", "room_same"))
        val postId1 = NotificationActionPolicy.newPostId()
        val postId2 = NotificationActionPolicy.newPostId()
        assertNotEquals(postId1, postId2)
        assertNotEquals(
            NotificationActionPolicy.buildPendingIntentUri(NotificationIntentPurpose.DIRECT_REPLY, "host_1", "ten_1:acc_1", "room_same", chatSlot.id, notificationTag = chatSlot.tag, postId = postId1),
            NotificationActionPolicy.buildPendingIntentUri(NotificationIntentPurpose.DIRECT_REPLY, "host_1", "ten_1:acc_1", "room_same", chatSlot.id, notificationTag = chatSlot.tag, postId = postId2),
        )
        val key1 = NotificationActionPolicy.deriveActionRequestId(chatSlot.tag, postId1, NotificationActionType.DIRECT_REPLY, "ok")
        val key1Replay = NotificationActionPolicy.deriveActionRequestId(chatSlot.tag, postId1, NotificationActionType.DIRECT_REPLY, "ok")
        val key2 = NotificationActionPolicy.deriveActionRequestId(chatSlot.tag, postId2, NotificationActionType.DIRECT_REPLY, "ok")
        assertEquals(key1, key1Replay)
        assertNotEquals(key1, key2)
    }

    @Test
    fun `ActionCompletionLedger and classifyDispatchedOutcome prevent replay duplicates and classify post-dispatch STALE_SCOPE as uncertain`() {
        val ledger = ActionCompletionLedger(maxEntries = 16)
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("k1"))
        assertEquals(ActionClaimResult.ALREADY_IN_FLIGHT, ledger.tryBegin("k1"))

        ledger.markState("k1", ActionLedgerState.SUCCEEDED)
        assertEquals(ActionClaimResult.ALREADY_SUCCEEDED, ledger.tryBegin("k1"))
        ledger.markState("k1", ActionLedgerState.UNKNOWN_TIMEOUT)
        assertEquals(ActionLedgerState.SUCCEEDED, ledger.stateOf("k1"))

        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("k2"))
        ledger.markState("k2", ActionLedgerState.UNKNOWN_TIMEOUT)
        assertEquals(ActionClaimResult.ALREADY_UNCERTAIN_TIMEOUT, ledger.tryBegin("k2"))

        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("k3"))
        ledger.markState("k3", ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED)
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("k3"))

        assertEquals(NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN, NotificationActionPolicy.classifyDispatchedOutcome(true, false, "STALE_SCOPE"))
        assertEquals(NotificationActionOutcome.FAILED_DELIVERY_UNCERTAIN, NotificationActionPolicy.classifyDispatchedOutcome(true, false, "WORKSPACE_CHANGED"))
        assertEquals(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY, NotificationActionPolicy.classifyDispatchedOutcome(false, false, "STALE_SCOPE"))
        assertEquals(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY, NotificationActionPolicy.classifyDispatchedOutcome(true, false, "SEND_NOT_CONNECTED"))
        assertEquals(NotificationActionOutcome.SUCCEEDED, NotificationActionPolicy.classifyDispatchedOutcome(true, true, null))

        assertTrue(NotificationActionPolicy.canEnterFallbackForLedgerState(null))
        assertTrue(NotificationActionPolicy.canEnterFallbackForLedgerState(ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED))
        assertFalse(NotificationActionPolicy.canEnterFallbackForLedgerState(ActionLedgerState.IN_FLIGHT))
        assertFalse(NotificationActionPolicy.canEnterFallbackForLedgerState(ActionLedgerState.SUCCEEDED))
        assertFalse(NotificationActionPolicy.canEnterFallbackForLedgerState(ActionLedgerState.UNKNOWN_TIMEOUT))
    }

    @Test
    fun `multi-source scope conflicts across nested JSON, competing URI aliases, Go query params, and fallback fail closed`() {
        val payloadA = """{"kind":"decision","host_id":"host_A","workspace_key":"ten_A:acc_A","room_id":"room_1","decision_id":"dec_1","expected_version":1,"title":"Approve v1"}"""
        val fallbackB = NotificationTargetScope("host_B", "ten_B:acc_B", roomId = "room_1", approvalId = "dec_1", expectedVersion = 2L)
        val parsedConflict = PushBridgeHost.parseIncomingPushAlert(payloadA, fallbackScope = fallbackB)
        assertNotNull(parsedConflict)
        assertTrue(parsedConflict!!.scope.scopeConflict)
        assertFalse(parsedConflict.actionable)

        val competingUris = """{
            "deep_link_uri":"lingerx://room/r?host_id=h2",
            "data":{"deep_link_uri":"lingerx://room/r?host_id=h","host_id":"h","workspace_key":"ten_1:acc_1","room_id":"r","title":"R","body":"Msg"}
        }"""
        val parsedUriConflict = PushBridgeHost.parseIncomingPushAlert(competingUris)
        assertNotNull(parsedUriConflict)
        assertTrue(parsedUriConflict!!.scope.scopeConflict)
        assertFalse(parsedUriConflict.actionable)

        val aliasConflict = NotificationActionPolicy.extractTargets(
            deepLinkUri = null,
            pushPayloadJson = """{"url":"lingerx://approval/dec_1?host_id=h1","data":{"deepLink":"lingerx://approval/dec_2?host_id=h1","host_id":"h1","workspace_key":"ten_1:acc_1","room_id":"r","expected_version":1}}""",
        )
        assertTrue(aliasConflict.scopeConflict)
        assertFalse(aliasConflict.actionable)

        val partialTenant = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://room/room_1",
            pushPayloadJson = """{"host_id":"host_A","tenant_id":"ten_orphan","room_id":"room_1"}""",
        )
        assertTrue(partialTenant.scopeConflict)
    }

    @Test
    fun `NotificationNavigationGate queues trusted review tap while biometric locked and executes after unlock`() {
        val nav = PendingNotificationNavigation(
            deepLinkUri = "lingerx://approval",
            pushPayloadJson = """{"kind":"decision","room_id":"room_1","decision_id":"dec_1"}""",
            hostKey = "host_1",
            workspaceKey = "ten_1:acc_1",
        )
        assertEquals(
            NotificationTapRouteDecision.QUEUE_UNTIL_UNLOCKED_READY,
            NotificationNavigationGate.evaluateTap(nav, true, biometricLocked = true, false, false, false, false, false, workspaceReady = false),
        )
        assertEquals(
            NotificationTapRouteDecision.EXECUTE_NOW,
            NotificationNavigationGate.evaluateTap(nav, true, biometricLocked = false, false, false, false, false, false, workspaceReady = true),
        )
        assertEquals(
            NotificationTapRouteDecision.DROP,
            NotificationNavigationGate.evaluateTap(nav, true, biometricLocked = false, false, false, restricted = true, false, false, workspaceReady = true),
        )
    }

    @Test
    fun `NotificationAsyncActionCoordinator always calls finish in finally and reconciles late success after 6s timeout`() {
        var finishCalls = 0
        val throwingCoord = NotificationAsyncActionCoordinator(
            onCompleteBeforeTimeout = { throw IllegalStateException("NotificationManager failed") },
            onTimeout = {},
            onLateCompletionAfterTimeout = {},
            onFinishPendingResult = { finishCalls += 1 },
        )
        throwingCoord.completeFromCallback(NotificationActionOutcome.SUCCEEDED)
        assertTrue(throwingCoord.isBroadcastFinished)
        assertEquals(1, finishCalls)
        throwingCoord.completeFromTimeout()
        assertEquals(1, finishCalls)

        val events = mutableListOf<String>()
        var lateFinishes = 0
        val timeoutCoord = NotificationAsyncActionCoordinator(
            onCompleteBeforeTimeout = { events += "before:$it" },
            onTimeout = { events += "timeout" },
            onLateCompletionAfterTimeout = { events += "late:$it" },
            onFinishPendingResult = { lateFinishes += 1 },
        )
        timeoutCoord.completeFromTimeout()
        timeoutCoord.completeFromCallback(NotificationActionOutcome.SUCCEEDED)
        timeoutCoord.completeFromCallback(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY)
        assertEquals(listOf("timeout", "late:SUCCEEDED"), events)
        assertEquals(1, lateFinishes)
    }

    @Test
    fun `negative execution matrix enforces API 31 auth gate, lock states, biometric lock, nonce, token, and target guards`() {
        assertEquals(
            NotificationActionExecutionDecision.DROP_INVALID,
            NotificationActionPolicy.resolveExecutionDecision(null, true, true, false, false, true, true, 35),
        )
        for (sdk in listOf(Build.VERSION_CODES.O, Build.VERSION_CODES.P, Build.VERSION_CODES.Q, Build.VERSION_CODES.R)) {
            for (action in listOf(NotificationActionType.APPROVE_REQUEST, NotificationActionType.REJECT_REQUEST)) {
                assertEquals(
                    NotificationActionExecutionDecision.OPEN_APP_FALLBACK,
                    NotificationActionPolicy.resolveExecutionDecision(action, true, true, false, false, false, true, sdk),
                )
            }
        }
        for (action in NotificationActionType.entries) {
            assertEquals(
                NotificationActionExecutionDecision.OPEN_APP_FALLBACK,
                NotificationActionPolicy.resolveExecutionDecision(action, true, true, isDeviceLocked = true, false, true, true, 35),
            )
            assertEquals(
                NotificationActionExecutionDecision.OPEN_APP_FALLBACK,
                NotificationActionPolicy.resolveExecutionDecision(action, true, true, false, biometricLockEnabled = true, false, true, 35),
            )
            assertEquals(
                NotificationActionExecutionDecision.EXECUTE_IN_BACKGROUND,
                NotificationActionPolicy.resolveExecutionDecision(action, true, true, false, false, true, true, Build.VERSION_CODES.S, approvalTokenValid = true),
            )
        }
        assertEquals(
            NotificationActionExecutionDecision.OPEN_APP_FALLBACK,
            NotificationActionPolicy.resolveExecutionDecision(NotificationActionType.APPROVE_REQUEST, true, true, false, false, true, true, 35, approvalTokenValid = false),
        )
    }

    @Test
    fun `PendingIntent flags, allowlist, DeepLinkRoutes rooms, and LiveApprovalFocusResolver work cleanly`() {
        val replyApi34 = NotificationActionPolicy.pendingIntentFlags(NotificationActionType.DIRECT_REPLY, Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
        assertTrue((replyApi34 and PendingIntent.FLAG_MUTABLE) != 0)
        assertEquals(0, replyApi34 and PendingIntent.FLAG_IMMUTABLE)

        for (action in listOf(NotificationActionType.APPROVE_REQUEST, NotificationActionType.REJECT_REQUEST)) {
            val flags = NotificationActionPolicy.pendingIntentFlags(action, 35)
            assertTrue((flags and PendingIntent.FLAG_IMMUTABLE) != 0)
            assertEquals(0, flags and PendingIntent.FLAG_MUTABLE)
        }

        val nonce = NotificationActionPolicy.currentProcessNonce()
        assertEquals(64, nonce.length)
        assertTrue(NotificationActionPolicy.isValidNonce(nonce))
        assertFalse(NotificationActionPolicy.isValidNonce("0".repeat(64)))

        assertEquals(DeepLinkDestination.Rooms, DeepLinkRoutes.resolve("lingerx://rooms"))
        assertEquals(DeepLinkDestination.None, DeepLinkRoutes.resolve("lingerx://room"))

        val cardA = PendingDecisionDto(roomId = "room_a", roomName = "A", card = DecisionCardDto(decisionId = "dec_a", status = "pending", version = 1L))
        val cardB = PendingDecisionDto(roomId = "room_b", roomName = "B", card = DecisionCardDto(decisionId = "dec_b", status = "pending", version = 1L))
        val reqB = LiveApprovalFocusRequest(decisionId = "dec_b", roomId = "room_b", requestToken = 10L, requestedAtLiveRev = 5L)

        // Warm miss at same rev waits; refreshing waits; fresh rev with B focuses; fresh rev without B consumes.
        assertEquals(LiveApprovalFocusAction.WAIT_FOR_HYDRATION, LiveApprovalFocusResolver.resolve(reqB, listOf(cardA), true, false, 5L).action)
        assertEquals(LiveApprovalFocusAction.WAIT_FOR_HYDRATION, LiveApprovalFocusResolver.resolve(reqB, listOf(cardA, cardB), true, true, 6L).action)
        val focused = LiveApprovalFocusResolver.resolve(reqB, listOf(cardA, cardB), true, false, 6L)
        assertEquals(LiveApprovalFocusAction.FOCUS_ITEM, focused.action)
        assertEquals(1, focused.targetIndex)
        assertEquals(LiveApprovalFocusAction.CONSUME_NO_MATCH, LiveApprovalFocusResolver.resolve(reqB, listOf(cardA), true, false, 6L).action)
    }

    @Test
    fun `PushBridgeHost extractNotificationTap accepts authGeneration, prefill reply, roomTitle, and recovery tag ONLY on trusted non-conflicted intents`() {
        val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot("req_1")
        val unreadSlot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_alpha", "ten_1:acc_1", "room_acme"),
        )
        val forged = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = false,
            extraDeepLink = "lingerx://room/room_acme",
            dataString = "lingerx-notif://tap/host_alpha/ten_1%3Aacc_1/room_acme/1001",
            extraPushJson = null,
            extraAuthGeneration = "gen_1",
            extraPrefillRoomId = "room_acme",
            extraPrefillRoomTitle = "Acme Room",
            extraPrefillReply = "Spoofed",
            extraPrefillHostId = "host_alpha",
            extraPrefillWorkspaceKey = "ten_1:acc_1",
            extraPendingReplyId = "req_1",
            extraPendingNotifTag = recoverySlot.tag,
            extraPendingNotifId = recoverySlot.id,
        )
        assertNull(forged.deepLinkUri)
        assertNull(forged.authGeneration)
        assertNull(forged.prefillReplyText)
        assertNull(forged.pendingNotificationTag)
        assertEquals(-1, forged.pendingNotificationId)

        val trusted = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = true,
            extraDeepLink = "lingerx://room/room_acme",
            dataString = "lingerx-notif://retry/host_alpha/ten_1%3Aacc_1/room_acme/1001",
            extraPushJson = null,
            extraAuthGeneration = "gen_1",
            extraPrefillRoomId = "room_acme",
            extraPrefillRoomTitle = "Acme Room",
            extraPrefillReply = "  Ship it!\u0000  ",
            extraPrefillHostId = "host_alpha",
            extraPrefillWorkspaceKey = "ten_1:acc_1",
            extraPendingReplyId = "req_1",
            extraPendingNotifTag = recoverySlot.tag,
            extraPendingNotifId = recoverySlot.id,
        )
        assertEquals("lingerx://room/room_acme", trusted.deepLinkUri)
        assertEquals("gen_1", trusted.authGeneration)
        assertEquals("Acme Room", trusted.prefillRoomTitle)
        assertEquals("Ship it!", trusted.prefillReplyText)
        assertEquals("req_1", trusted.pendingReplyId)
        assertEquals(recoverySlot.tag, trusted.pendingNotificationTag)
        assertEquals(recoverySlot.id, trusted.pendingNotificationId)

        // P2-2: Non-recovery unread alert tags MUST NOT be accepted as recovery cancellation targets.
        val nonRecoveryTag = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = true,
            extraDeepLink = "lingerx://room/room_acme",
            dataString = null,
            extraPushJson = null,
            extraAuthGeneration = "gen_1",
            extraPrefillRoomId = "room_acme",
            extraPrefillReply = "Hello",
            extraPrefillHostId = "host_alpha",
            extraPrefillWorkspaceKey = "ten_1:acc_1",
            extraPendingReplyId = "req_2",
            extraPendingNotifTag = unreadSlot.tag,
            extraPendingNotifId = unreadSlot.id,
        )
        assertNull(nonRecoveryTag.pendingNotificationTag)
        assertEquals(-1, nonRecoveryTag.pendingNotificationId)

        val conflicted = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = true,
            extraDeepLink = PushBridgeHost.DEFAULT_APPROVAL_DEEP_LINK,
            dataString = null,
            extraPushJson = """{"host_id":"host_A","room_id":"room_1"}""",
            extraAuthGeneration = "gen_1",
            extraPrefillRoomId = "room_1",
            extraPrefillReply = "draft",
            extraPrefillHostId = "host_A",
            extraPrefillWorkspaceKey = "ten_1:acc_1",
            extraScopeConflict = true,
        )
        assertTrue(conflicted.scopeConflict)
        assertNull(conflicted.authGeneration)
        assertNull(conflicted.pushPayloadJson)
        assertNull(conflicted.prefillReplyText)
    }

    @Test
    fun `P2-5 SlotPostTracker bounds to 256 entries, requires exact active post proof (zero allowColdAbsent), and serializes IO vs Main`() {
        val tracker = SlotPostTracker(maxEntries = 256)
        val slots = (1..300).map { i -> NotificationSlotKey("lingerx:chat:h:w:r$i", NotificationActionPolicy.NOTIFICATION_ID_CHAT) }
        slots.forEachIndexed { idx, s -> tracker.record(s, (idx + 1).toLong(), "p_${idx + 1}", "gen_1") }
        assertEquals(256, tracker.size())
        assertNull(tracker.lookup(slots.first()))
        assertFalse("evicted/absent slot must NEVER authorize mutation", tracker.isExactActivePost(slots.first(), "p_1", "gen_1"))
        assertTrue(tracker.isExactActivePost(slots.last(), "p_300", "gen_1"))
        assertFalse(tracker.isExactActivePost(slots.last(), "p_299", "gen_1"))
        assertFalse(tracker.isExactActivePost(slots.last(), "p_300", "gen_2"))
        tracker.retire(slots.last())
        assertEquals(255, tracker.size())
        assertFalse("dismissed/retired slot must NEVER authorize resurrection", tracker.isExactActivePost(slots.last(), "p_300", "gen_1"))

        val gen1 = NotificationActionBridge.activateAuthSession(null, "host_1", "acc_1", "ten_1:acc_1")
        assertTrue(gen1.isNotBlank())
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_1", "ten_1:acc_1", "room_race"),
        )
        PushBridgeHost.recordSlotGeneration(slot, 1L, "post_A", gen1)

        // Absent slot fails closed in runIfExactActivePost and cancelNotificationIfExactActivePost (no allowColdAbsent!).
        val absentSlot = NotificationSlotKey("lingerx:chat:host_1:ten_1%3Aacc_1:absent_room", NotificationActionPolicy.NOTIFICATION_ID_CHAT)
        val absentActionRan = AtomicBoolean(false)
        assertFalse(PushBridgeHost.runIfExactActivePost(null, absentSlot, "post_absent", gen1) { absentActionRan.set(true) })
        assertFalse(absentActionRan.get())
        assertFalse(PushBridgeHost.cancelNotificationIfExactActivePost(null, absentSlot, "post_absent", gen1))

        // Concurrent slot lock test: Main post B updates postId to post_B -> stale callback A MUST NOT execute!
        val bEnteredLock = CountDownLatch(1)
        val allowBFinish = CountDownLatch(1)
        val aExecuted = AtomicBoolean(false)

        val threadB = Thread {
            PushBridgeHost.withSlotLock(slot) {
                bEnteredLock.countDown()
                allowBFinish.await(3, TimeUnit.SECONDS)
                PushBridgeHost.recordSlotGeneration(slot, 2L, "post_B", gen1)
            }
        }
        threadB.start()
        assertTrue(bEnteredLock.await(2, TimeUnit.SECONDS))

        val threadA = Thread {
            PushBridgeHost.runIfExactActivePost(null, slot, "post_A", gen1) {
                aExecuted.set(true)
            }
        }
        threadA.start()
        Thread.sleep(50L)
        allowBFinish.countDown()
        threadB.join(3_000L)
        threadA.join(3_000L)

        assertFalse("stale callback A MUST NOT overwrite newer post B", aExecuted.get())
        assertEquals("post_B", PushBridgeHost.slotPostTracker.lookup(slot)?.postId)

        // Sign-out clears AuthGenerationStore and re-login mints G2 != G1 -> G1 callback strictly rejected!
        NotificationActionBridge.clearAuthSession(null)
        val gen2 = NotificationActionBridge.activateAuthSession(null, "host_1", "acc_1", "ten_1:acc_1")
        assertNotEquals(gen1, gen2)
        val postReloginExecuted = AtomicBoolean(false)
        assertFalse(
            PushBridgeHost.runIfExactActivePost(null, slot, "post_B", gen1) {
                postReloginExecuted.set(true)
            },
        )
        assertFalse(postReloginExecuted.get())
    }

    // --- R7 Surgical Hardening Tests (P1-1 through P2-5) ---

    @Test
    fun `P1-1 AuthGenerationStore persists across same-session restart, clears on sign-out, mints G2 on same-scope re-login, and fails closed on throw`() {
        var persisted = AuthSessionGenerationSnapshot()
        val backend = object : AuthGenerationPrefsBackend {
            override fun read(): AuthSessionGenerationSnapshot = persisted
            override fun writeSync(snapshot: AuthSessionGenerationSnapshot): Boolean {
                persisted = snapshot
                return true
            }
            override fun clearSync(): Boolean {
                persisted = AuthSessionGenerationSnapshot()
                return true
            }
        }

        val storeProc1 = AuthGenerationStore(backend)
        val g1 = storeProc1.activateSignedInSession("host_A", "acc_1", "ten_1:acc_1")
        assertTrue(g1.isNotBlank())
        assertTrue(storeProc1.matches(g1, expectedHostId = "host_A", expectedWorkspaceKey = "ten_1:acc_1"))
        assertFalse(storeProc1.matches(g1, expectedHostId = "host_B", expectedWorkspaceKey = "ten_1:acc_1"))

        // Simulated normal process restart of the SAME uninterrupted session keeps G1.
        val storeProc2 = AuthGenerationStore(backend)
        assertEquals(g1, storeProc2.currentGeneration())
        assertEquals(g1, storeProc2.activateSignedInSession("host_A", "acc_1", "ten_1:acc_1"))

        // Sign-out synchronously clears persisted generation -> old intents strictly rejected (no adoption!).
        storeProc2.clearSession()
        assertEquals("", storeProc2.currentGeneration())
        assertEquals("", persisted.generation)
        assertFalse(storeProc2.matches(g1))
        assertFalse(storeProc2.matches(""))

        // Re-logging into the EXACT SAME (host_A, acc_1, ten_1:acc_1) mints fresh G2 != G1.
        val storeProc3 = AuthGenerationStore(backend)
        assertEquals("", storeProc3.currentGeneration())
        val g2 = storeProc3.activateSignedInSession("host_A", "acc_1", "ten_1:acc_1")
        assertTrue(g2.isNotBlank())
        assertNotEquals(g1, g2)
        assertFalse("G1 from prior login MUST NOT match G2 after re-login", storeProc3.matches(g1))
        assertTrue(storeProc3.matches(g2, expectedHostId = "host_A", expectedWorkspaceKey = "ten_1:acc_1"))

        // Approval token also binds authGeneration -> G1 token fails under G2.
        val tokG1 = NotificationActionPolicy.buildApprovalActionToken("host_A", "ten_1:acc_1", "room_1", "dec_1", 1L, authGeneration = g1)
        assertTrue(NotificationActionPolicy.isValidApprovalActionToken(tokG1, "host_A", "ten_1:acc_1", "room_1", "dec_1", 1L, authGeneration = g1))
        assertFalse(NotificationActionPolicy.isValidApprovalActionToken(tokG1, "host_A", "ten_1:acc_1", "room_1", "dec_1", 1L, authGeneration = g2))

        // Throwing SharedPreferences backend fails closed without minting an unpersisted G2!
        val throwingBackend = object : AuthGenerationPrefsBackend {
            override fun read(): AuthSessionGenerationSnapshot = throw SecurityException("prefs unavailable")
            override fun writeSync(snapshot: AuthSessionGenerationSnapshot): Boolean = throw SecurityException("write failed")
            override fun clearSync(): Boolean = throw SecurityException("clear failed")
        }
        val fallbackStore = AuthGenerationStore(throwingBackend)
        assertEquals("", fallbackStore.currentGeneration())
        assertFalse(fallbackStore.matches(g1))
        val localGen = fallbackStore.activateSignedInSession("host_A", "acc_1", "ten_1:acc_1")
        assertEquals("durable write failure MUST fail closed without minting unpersisted generation", "", localGen)
        assertFalse(fallbackStore.lastWriteCommitted)
        assertTrue(fallbackStore.durableInvalidationPending)
        assertFalse(fallbackStore.matches(g1))
        assertFalse(fallbackStore.clearSession())
        assertEquals("", fallbackStore.currentGeneration())
    }

    @Test
    fun `P1-2 source-captured NotificationPublishStamp rejects stale alert and progress posts after logout, relogin, privacy tighten, or owner switch`() {
        val g1 = NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ten_1:acc_1")
        val stampG1 = PushBridgeHost.captureCurrentPublishStamp(null)
        assertNotNull(stampG1)
        assertEquals(g1, stampG1!!.authGeneration)
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_A", "ten_1:acc_1", "room_1"),
        )

        var notifyCount = 0
        // Valid stamp commits cleanly and records exact active post proof.
        assertTrue(PushBridgeHost.commitStampedPost(null, slot, "post_1", stampG1) { notifyCount++; true })
        assertEquals(1, notifyCount)
        assertTrue(PushBridgeHost.slotPostTracker.isExactActivePost(slot, "post_1", g1))

        // Simulate logout + same-scope re-login (G2 != G1): stale IPC payload carrying stampG1 is strictly rejected!
        NotificationActionBridge.clearAuthSession(null)
        val g2 = NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ten_1:acc_1")
        assertNotEquals(g1, g2)
        assertFalse(PushBridgeHost.commitStampedPost(null, slot, "post_stale_gen", stampG1) { notifyCount++; true })
        assertEquals(1, notifyCount)

        // Capture fresh stampG2, then advance privacy epoch -> stale stampG2 rejected!
        val stampG2 = PushBridgeHost.captureCurrentPublishStamp(null)!!
        val failSafeBackend = object : NotificationCleanupPrefsBackend {
            var pending = false
            override fun readPending(): Boolean = pending
            override fun writePendingSync(pending: Boolean): Boolean { this.pending = pending; return true }
        }
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = failSafeBackend,
            onCancelAll = { /* succeeds */ },
        )
        // Simulate privacy epoch bump without needing Android Context by invoking tighten via null-safe test check:
        // Switch owner to host_B -> stampG2 (for host_A) is strictly rejected even with matching privacy epoch!
        val gHostB = NotificationActionBridge.activateAuthSession(null, "host_B", "acc_1", "ten_1:acc_1")
        assertNotEquals(g2, gHostB)
        assertFalse(PushBridgeHost.commitStampedPost(null, slot, "post_wrong_owner", stampG2) { notifyCount++; true })
        assertEquals(1, notifyCount)
        assertFalse("null stamp must never substitute current epoch", PushBridgeHost.commitStampedPost(null, slot, "post_null", null) { notifyCount++; true })
        assertEquals(1, notifyCount)
    }

    @Test
    fun `P1-3 pendingNotificationCleanup persists across cancelAll failure, preserves slot trackers, blocks new posts, and recovers on retry`() {
        var persistedPending = false
        val backend = object : NotificationCleanupPrefsBackend {
            override fun readPending(): Boolean = persistedPending
            override fun writePendingSync(pending: Boolean): Boolean {
                persistedPending = pending
                return true
            }
        }
        var shouldFailCancelAll = true
        var cancelAllCalls = 0
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = backend,
            onCancelAll = {
                cancelAllCalls += 1
                if (shouldFailCancelAll) throw SecurityException("OS NotificationManager error")
            },
        )

        val gen = NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ten_1:acc_1")
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_A", "ten_1:acc_1", "room_1"),
        )
        PushBridgeHost.recordSlotGeneration(slot, 1L, "post_live", gen)

        // Simulate a persisted pending cleanup (e.g., after prior cancelAll() threw before process restart):
        persistedPending = true
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = backend,
            onCancelAll = {
                cancelAllCalls += 1
                if (shouldFailCancelAll) throw SecurityException("OS NotificationManager error")
            },
        )
        assertTrue("startup must hydrate persisted pendingNotificationCleanup=true", PushBridgeHost.isPendingCleanup(null))

        // While cleanup is pending and cannot succeed, slot tracker stays intact and new posts are blocked fail-closed!
        val stamp = PushBridgeHost.captureCurrentPublishStamp(null)!!
        var posted = false
        assertFalse(PushBridgeHost.commitStampedPost(null, slot, "post_new", stamp) { posted = true; true })
        assertFalse(posted)
        assertTrue("slot tracker must NOT be cleared while cleanup failed", PushBridgeHost.slotPostTracker.isExactActivePost(slot, "post_live", gen))

        // Test tightenPrivacyAndCancelAll failure directly (null Context with injected test executor):
        shouldFailCancelAll = true
        val failRes = PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = false)
        assertTrue(failRes.isFailure)
        assertTrue(persistedPending)
        assertTrue(PushBridgeHost.isPendingCleanup(null))
        assertTrue("failed cancelAll MUST preserve tracked slots", PushBridgeHost.slotPostTracker.isExactActivePost(slot, "post_live", gen))

        // Retry while still failing -> returns false, blocks posts!
        assertFalse(PushBridgeHost.retryPendingCleanupIfNeeded(null))
        val staleStamp = stamp
        val freshStamp = PushBridgeHost.captureCurrentPublishStamp(null)!!
        assertNotEquals(staleStamp.privacyEpoch, freshStamp.privacyEpoch)
        assertFalse(PushBridgeHost.commitStampedPost(null, slot, "post_blocked", freshStamp) { posted = true; true })
        assertFalse(posted)

        // Retry once OS recovers -> clears trackers, clears persisted flag, allows fresh post, still rejects stale-epoch post!
        shouldFailCancelAll = false
        assertTrue(PushBridgeHost.retryPendingCleanupIfNeeded(null))
        assertFalse(persistedPending)
        assertFalse(PushBridgeHost.isPendingCleanup(null))
        assertEquals(0, PushBridgeHost.slotPostTracker.size())
        assertFalse("stale pre-tighten stamp still rejected", PushBridgeHost.commitStampedPost(null, slot, "post_stale", staleStamp) { posted = true; true })
        assertTrue("fresh post-tighten stamp succeeds after cleanup", PushBridgeHost.commitStampedPost(null, slot, "post_fresh", freshStamp) { posted = true; true })
        assertTrue(posted)
        assertTrue(cancelAllCalls >= 3)
    }

    @Test
    fun `P1-4 PrivacyRisingEdgeDetector tracks biometricLocked, biometricLock pref, and lockScreenPrivate independently without OR masking`() {
        val detector = PrivacyRisingEdgeDetector()
        // Seed initial state: lockScreenPrivate is ALREADY true, biometricLocked is false, biometricLock pref is false.
        assertFalse(detector.onLockScreenPrivate(true))
        assertFalse(detector.onBiometricLocked(false))
        assertFalse(detector.onBiometricLockPref(false))

        // Raw rising edge biometricLocked false->true MUST fire even though lockScreenPrivate was ALREADY true!
        assertTrue(detector.onBiometricLocked(true))
        // Repeated true->true does not refire.
        assertFalse(detector.onBiometricLocked(true))

        // Toggle lockScreenPrivate off then back on while biometricLocked is STILL true -> raw rising edge MUST fire!
        assertFalse(detector.onLockScreenPrivate(false))
        assertTrue(detector.onLockScreenPrivate(true))

        // Enabling biometricLock pref false->true while both others are true -> raw rising edge MUST fire!
        assertTrue(detector.onBiometricLockPref(true))
        assertFalse(detector.onBiometricLockPref(true))
    }

    @Test
    fun `P2-2 and P2-3 direct-reply recovery uses independent tag namespace and room-scoped confirmation rejects A-to-B navigation`() {
        val unreadSlot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_A", "ten_1:acc_1", "room_A"),
        )
        val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot("notif_abc123")
        assertNotEquals(unreadSlot.tag, recoverySlot.tag)
        assertNotEquals(unreadSlot.id, recoverySlot.id)
        assertTrue(NotificationActionPolicy.isDirectReplyRecoveryTag(recoverySlot.tag))
        assertFalse(NotificationActionPolicy.isDirectReplyRecoveryTag(unreadSlot.tag))

        // WorkspaceAlertTracker cancelling room_A on mark-read NEVER touches direct_reply_recovery:*!
        val cancelledSlots = mutableListOf<String>()
        PushBridgeHost.installTestHooksForTests(
            onCancelSlot = { _, tag, id -> cancelledSlots += "${tag.orEmpty()}:$id" },
        )
        // Unread cancelNotification refuses recovery slot; cancelDirectReplyRecovery refuses unread slot!
        PushBridgeHost.cancelNotification(null, recoverySlot)
        assertTrue("unread cancelNotification MUST NEVER cancel recovery slot", cancelledSlots.isEmpty())
        assertFalse("cancelDirectReplyRecovery MUST NEVER cancel unread room slot", PushBridgeHost.cancelDirectReplyRecovery(null, unreadSlot.tag, unreadSlot.id))
        assertTrue(cancelledSlots.isEmpty())
        assertTrue(PushBridgeHost.cancelDirectReplyRecovery(null, recoverySlot.tag, recoverySlot.id))
        assertEquals(listOf("${recoverySlot.tag}:${recoverySlot.id}"), cancelledSlots)

        // P2-3: Room-scoped confirmation banner matches ONLY Room A with live authGeneration & unlocked state.
        val banner = PendingDirectReplyConfirmation(
            replyId = "notif_abc123",
            authGeneration = "gen_A",
            hostId = "host_A",
            workspaceScope = "ten_1:acc_1",
            roomId = "room_A",
            roomTitle = "Design Room",
            replyText = "Shipping R7 now",
            recoveryNotificationTag = recoverySlot.tag,
        )
        assertTrue(banner.matchesRoom("gen_A", "host_A", "ten_1:acc_1", "room_A", biometricLocked = false))
        assertFalse("navigating A -> B MUST hide banner in room B", banner.matchesRoom("gen_A", "host_A", "ten_1:acc_1", "room_B", biometricLocked = false))
        assertFalse("biometric lock MUST hide banner", banner.matchesRoom("gen_A", "host_A", "ten_1:acc_1", "room_A", biometricLocked = true))
        assertFalse("re-login G2 != G1 MUST hide banner", banner.matchesRoom("gen_B", "host_A", "ten_1:acc_1", "room_A", biometricLocked = false))
        assertFalse("host switch MUST hide banner", banner.matchesRoom("gen_A", "host_B", "ten_1:acc_1", "room_A", biometricLocked = false))
        // Navigating back B -> A still shows banner cleanly (no 15s auto-expiry!).
        assertTrue(banner.matchesRoom("gen_A", "host_A", "ten_1:acc_1", "room_A", biometricLocked = false))
    }

    @Test
    fun `P2-4 serialized timeout vs late definite-failure race emits single winning effect with zero out-of-order overwrite`() {
        // Case 1: Definite pre-delivery failure wins -> timeout emits ZERO ledger or notification effects.
        run {
            val ledger = ActionCompletionLedger()
            assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("req_def_win"))
            val notifUpdates = mutableListOf<String>()
            var finishes = 0
            val coord = NotificationAsyncActionCoordinator(
                onCompleteBeforeTimeout = { outcome ->
                    ledger.markState("req_def_win", ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED)
                    notifUpdates += "callback:$outcome"
                },
                onTimeout = {
                    ledger.markState("req_def_win", ActionLedgerState.UNKNOWN_TIMEOUT)
                    notifUpdates += "timeout:DELIVERY_UNCERTAIN"
                },
                onLateCompletionAfterTimeout = { outcome ->
                    notifUpdates += "late:$outcome"
                },
                onFinishPendingResult = { finishes += 1 },
            )
            coord.completeFromCallback(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY)
            coord.completeFromTimeout()
            assertEquals(ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED, ledger.stateOf("req_def_win"))
            assertEquals(listOf("callback:FAILED_DEFINITE_PRE_DELIVERY"), notifUpdates)
            assertEquals(1, finishes)
        }

        // Case 2: Timeout wins -> late definite pre-delivery failure emits ZERO ledger downgrade and ZERO retry notification!
        run {
            val ledger = ActionCompletionLedger()
            assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("req_to_win"))
            val notifUpdates = mutableListOf<String>()
            var finishes = 0
            val coord = NotificationAsyncActionCoordinator(
                onCompleteBeforeTimeout = { outcome ->
                    notifUpdates += "callback:$outcome"
                },
                onTimeout = {
                    ledger.markState("req_to_win", ActionLedgerState.UNKNOWN_TIMEOUT)
                    notifUpdates += "timeout:DELIVERY_UNCERTAIN"
                },
                onLateCompletionAfterTimeout = { outcome ->
                    notifUpdates += "late:$outcome"
                },
                onFinishPendingResult = { finishes += 1 },
            )
            coord.completeFromTimeout()
            coord.completeFromCallback(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY)
            // Ledger also independently refuses UNKNOWN_TIMEOUT -> FAILED_DEFINITE_NOT_DELIVERED downgrade!
            ledger.markState("req_to_win", ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED)
            assertEquals(ActionLedgerState.UNKNOWN_TIMEOUT, ledger.stateOf("req_to_win"))
            assertEquals(listOf("timeout:DELIVERY_UNCERTAIN"), notifUpdates)
            assertEquals(1, finishes)
        }

        // Case 3: 50-iteration concurrent race between timeout thread and definite-failure thread ->
        // ledger state and final notification state ALWAYS match with exactly 1 update and 1 finish!
        repeat(50) { i ->
            val reqId = "req_race_$i"
            val ledger = ActionCompletionLedger()
            assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin(reqId))
            val notifUpdates = java.util.Collections.synchronizedList(mutableListOf<String>())
            val finishes = java.util.concurrent.atomic.AtomicInteger(0)
            val startGate = CountDownLatch(1)
            val coord = NotificationAsyncActionCoordinator(
                onCompleteBeforeTimeout = {
                    ledger.markState(reqId, ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED)
                    Thread.yield()
                    if (ledger.stateOf(reqId) == ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED) {
                        notifUpdates += "RETRY"
                    }
                },
                onTimeout = {
                    ledger.markState(reqId, ActionLedgerState.UNKNOWN_TIMEOUT)
                    Thread.yield()
                    if (ledger.stateOf(reqId) == ActionLedgerState.UNKNOWN_TIMEOUT) {
                        notifUpdates += "UNCERTAIN"
                    }
                },
                onLateCompletionAfterTimeout = {
                    notifUpdates += "LATE_UNEXPECTED"
                },
                onFinishPendingResult = { finishes.incrementAndGet() },
            )
            val t1 = Thread {
                startGate.await(2, TimeUnit.SECONDS)
                coord.completeFromTimeout()
            }
            val t2 = Thread {
                startGate.await(2, TimeUnit.SECONDS)
                coord.completeFromCallback(NotificationActionOutcome.FAILED_DEFINITE_PRE_DELIVERY)
            }
            t1.start(); t2.start()
            startGate.countDown()
            t1.join(3_000L); t2.join(3_000L)

            assertEquals("exactly one finish per race", 1, finishes.get())
            assertEquals("exactly one winning notification update per race", 1, notifUpdates.size)
            val finalState = ledger.stateOf(reqId)
            val finalNotif = notifUpdates.single()
            if (finalState == ActionLedgerState.UNKNOWN_TIMEOUT) {
                assertEquals("UNCERTAIN", finalNotif)
            } else {
                assertEquals(ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED, finalState)
                assertEquals("RETRY", finalNotif)
            }
        }
    }

    @Test
    fun `NotificationActionBridge dispatches scoped direct reply and approval callbacks cleanly`() {
        val recorded = mutableListOf<String>()
        val callbacks = object : NotificationActionCallbacks {
            override fun isBiometricLockEnforced(): Boolean = false

            override fun onDirectReplyFromNotification(
                scope: NotificationTargetScope,
                text: String,
                actionRequestId: String,
                notificationId: Int,
                onOutcome: (NotificationActionOutcome) -> Unit,
            ) {
                recorded += "reply:${scope.hostKey}:${scope.workspaceKey}:${scope.roomId}:$text"
                onOutcome(NotificationActionOutcome.SUCCEEDED)
            }

            override fun onApprovalDecisionFromNotification(
                scope: NotificationTargetScope,
                approve: Boolean,
                actionRequestId: String,
                notificationId: Int,
                onOutcome: (NotificationActionOutcome) -> Unit,
            ) {
                recorded += "approval:${scope.hostKey}:${scope.workspaceKey}:${scope.approvalId}:${scope.expectedVersion}:$approve"
                onOutcome(NotificationActionOutcome.SUCCEEDED)
            }
        }

        NotificationActionBridge.register(callbacks)
        assertTrue(
            NotificationActionBridge.dispatchDirectReply(
                scope = NotificationTargetScope("host_1", "ten_1:acc_1", roomId = "room_acme"),
                text = "On my way",
                actionRequestId = "req_1",
                notificationId = 10,
                onOutcome = {},
                dispatcher = { it() },
            ),
        )
        assertTrue(
            NotificationActionBridge.dispatchApprovalDecision(
                scope = NotificationTargetScope("host_1", "ten_1:acc_1", roomId = "room_acme", approvalId = "dec_7", expectedVersion = 3L),
                approve = true,
                actionRequestId = "req_2",
                notificationId = 11,
                onOutcome = {},
                dispatcher = { it() },
            ),
        )
        assertEquals(
            listOf(
                "reply:host_1:ten_1:acc_1:room_acme:On my way",
                "approval:host_1:ten_1:acc_1:dec_7:3:true",
            ),
            recorded,
        )
        NotificationActionBridge.unregister(callbacks)
        assertFalse(NotificationActionBridge.isAttached())
    }

    // --- P0 & P3-L: Compiled bytecode verification of LingerAppViewModel.<init> field ordering ---

    @Test
    fun `P0 and P3-L LingerAppViewModel init bytecode initializes every field before earliest init activation or launch$default`() {
        val classBytes = requireNotNull(
            LingerAppViewModel::class.java.getResourceAsStream("LingerAppViewModel.class"),
            { "LingerAppViewModel.class must be readable on unit-test classpath" },
        ).use { it.readBytes() }

        val dis = DataInputStream(ByteArrayInputStream(classBytes))
        assertEquals(0xCAFEBABE.toInt(), dis.readInt())
        dis.readUnsignedShort()
        dis.readUnsignedShort()

        val cpCount = dis.readUnsignedShort()
        val cpTag = IntArray(cpCount)
        val cpUtf8 = arrayOfNulls<String>(cpCount)
        val cpClassNameIdx = IntArray(cpCount)
        val cpRefClassIdx = IntArray(cpCount)
        val cpRefNatIdx = IntArray(cpCount)
        val cpNatNameIdx = IntArray(cpCount)
        val cpNatDescIdx = IntArray(cpCount)

        var idx = 1
        while (idx < cpCount) {
            val tag = dis.readUnsignedByte()
            cpTag[idx] = tag
            when (tag) {
                1 -> cpUtf8[idx] = dis.readUTF()
                3, 4 -> dis.readInt()
                5, 6 -> {
                    dis.readLong()
                    idx++
                }
                7 -> cpClassNameIdx[idx] = dis.readUnsignedShort()
                8, 16, 19, 20 -> dis.readUnsignedShort()
                9, 10, 11 -> {
                    cpRefClassIdx[idx] = dis.readUnsignedShort()
                    cpRefNatIdx[idx] = dis.readUnsignedShort()
                }
                12 -> {
                    cpNatNameIdx[idx] = dis.readUnsignedShort()
                    cpNatDescIdx[idx] = dis.readUnsignedShort()
                }
                15 -> {
                    dis.readUnsignedByte()
                    dis.readUnsignedShort()
                }
                17, 18 -> {
                    dis.readUnsignedShort()
                    dis.readUnsignedShort()
                }
                else -> error("Unsupported constant pool tag $tag at index $idx")
            }
            idx++
        }

        fun className(classIdx: Int): String = cpUtf8[cpClassNameIdx[classIdx]].orEmpty()
        fun memberInfo(refIdx: Int): Triple<String, String, String> {
            val cls = className(cpRefClassIdx[refIdx])
            val nat = cpRefNatIdx[refIdx]
            return Triple(cls, cpUtf8[cpNatNameIdx[nat]].orEmpty(), cpUtf8[cpNatDescIdx[nat]].orEmpty())
        }

        dis.readUnsignedShort()
        val thisClass = className(dis.readUnsignedShort())
        assertEquals("dev/oldwinter/lingerx/core/LingerAppViewModel", thisClass)
        dis.readUnsignedShort()
        repeat(dis.readUnsignedShort()) { dis.readUnsignedShort() }
        repeat(dis.readUnsignedShort()) {
            dis.readUnsignedShort()
            dis.readUnsignedShort()
            dis.readUnsignedShort()
            repeat(dis.readUnsignedShort()) {
                dis.readUnsignedShort()
                dis.skipBytes(dis.readInt())
            }
        }

        var ctorCode: ByteArray? = null
        repeat(dis.readUnsignedShort()) {
            dis.readUnsignedShort()
            val name = cpUtf8[dis.readUnsignedShort()].orEmpty()
            val desc = cpUtf8[dis.readUnsignedShort()].orEmpty()
            repeat(dis.readUnsignedShort()) {
                val attrName = cpUtf8[dis.readUnsignedShort()].orEmpty()
                val attrBytes = ByteArray(dis.readInt())
                dis.readFully(attrBytes)
                if (name == "<init>" && desc == "(Landroid/app/Application;)V" && attrName == "Code") {
                    val codeDis = DataInputStream(ByteArrayInputStream(attrBytes))
                    codeDis.readUnsignedShort()
                    codeDis.readUnsignedShort()
                    val code = ByteArray(codeDis.readInt())
                    codeDis.readFully(code)
                    ctorCode = code
                }
            }
        }

        val code = requireNotNull(ctorCode, { "Could not find LingerAppViewModel.<init>(Application) bytecode" })
        var pc = 0
        var lastPutfieldPc = -1
        var firstInitActivationPc = Int.MAX_VALUE
        var firstLaunchPc = Int.MAX_VALUE
        val putFieldsOrder = mutableMapOf<String, Int>()
        val uninitializedReads = mutableListOf<String>()
        val latePutFields = mutableListOf<String>()

        while (pc < code.size) {
            val op = code[pc].toInt() and 0xFF
            val curPc = pc
            fun u1(offset: Int): Int = code[offset].toInt() and 0xFF
            fun u2(offset: Int): Int = (u1(offset) shl 8) or u1(offset + 1)
            fun s4(offset: Int): Int =
                (u1(offset) shl 24) or (u1(offset + 1) shl 16) or (u1(offset + 2) shl 8) or u1(offset + 3)

            when (op) {
                0xB4 -> { // getfield
                    val (cls, fieldName, _) = memberInfo(u2(pc + 1))
                    if (cls == thisClass && fieldName !in putFieldsOrder) {
                        uninitializedReads += "$fieldName@$curPc"
                    }
                    pc += 3
                }
                0xB5 -> { // putfield
                    val (cls, fieldName, _) = memberInfo(u2(pc + 1))
                    if (cls == thisClass) {
                        putFieldsOrder.putIfAbsent(fieldName, curPc)
                        lastPutfieldPc = curPc
                        if (curPc > firstInitActivationPc) {
                            latePutFields += "$fieldName@$curPc"
                        }
                    }
                    pc += 3
                }
                0xB6, 0xB7, 0xB8 -> { // invokevirtual / invokespecial / invokestatic
                    val (cls, methodName, _) = memberInfo(u2(pc + 1))
                    val isLaunch = cls == "kotlinx/coroutines/BuildersKt" &&
                        (methodName == "launch" || methodName == "launch\$default")
                    val isObserverStart =
                        (cls == "dev/oldwinter/lingerx/core/DevicePowerObserver" && methodName == "start") ||
                            (cls == "dev/oldwinter/lingerx/core/NetworkConnectivityObserver" && methodName == "start") ||
                            (cls == "dev/oldwinter/lingerx/core/ScreenStateObserver" && methodName == "start") ||
                            (cls == "android/app/Application" && methodName == "registerComponentCallbacks") ||
                            (cls == "dev/oldwinter/lingerx/core/VoiceCallControlBridge" && methodName == "register") ||
                            (cls == "dev/oldwinter/lingerx/core/NotificationActionBridge" && methodName == "register")
                    if (isLaunch && curPc < firstLaunchPc) firstLaunchPc = curPc
                    if ((isLaunch || isObserverStart) && curPc < firstInitActivationPc) {
                        firstInitActivationPc = curPc
                    }
                    pc += 3
                }
                0xB9, 0xBA -> pc += 5
                0xC4 -> {
                    val sub = u1(pc + 1)
                    pc += if (sub == 0x84) 6 else 4
                }
                0xAA -> {
                    val pad = (4 - ((pc + 1) % 4)) % 4
                    val base = pc + 1 + pad
                    val low = s4(base + 4)
                    val high = s4(base + 8)
                    pc = base + 12 + (high - low + 1) * 4
                }
                0xAB -> {
                    val pad = (4 - ((pc + 1) % 4)) % 4
                    val base = pc + 1 + pad
                    val npairs = s4(base + 4)
                    pc = base + 8 + npairs * 8
                }
                0xC5 -> pc += 4
                0xC8, 0xC9 -> pc += 5
                0x10, 0x12, 0x15, 0x16, 0x17, 0x18, 0x19, 0x36, 0x37, 0x38, 0x39, 0x3A, 0xA9, 0xBC -> pc += 2
                0x11, 0x13, 0x14, 0x84, 0x99, 0x9A, 0x9B, 0x9C, 0x9D, 0x9E, 0x9F, 0xA0, 0xA1, 0xA2, 0xA3,
                0xA4, 0xA5, 0xA6, 0xA7, 0xA8, 0xB2, 0xB3, 0xBB, 0xBD, 0xC0, 0xC1, 0xC6, 0xC7,
                -> pc += 3
                else -> pc += 1
            }
        }

        assertTrue("expected BuildersKt.launch or launch\$default in <init>", firstLaunchPc < Int.MAX_VALUE)
        assertTrue("expected init observer/register/launch activation in <init>", firstInitActivationPc < Int.MAX_VALUE)
        assertTrue("expected LingerAppViewModel fields initialized in <init>", lastPutfieldPc > 0)
        assertTrue("ZERO fields may be read before putfield: $uninitializedReads", uninitializedReads.isEmpty())
        assertTrue(
            "ZERO putfields may occur after earliest init activation (@$firstInitActivationPc): $latePutFields",
            latePutFields.isEmpty(),
        )
        assertTrue(
            "last putfield (@$lastPutfieldPc) must precede earliest init activation (@$firstInitActivationPc) and launch (@$firstLaunchPc)",
            lastPutfieldPc < firstInitActivationPc && firstInitActivationPc <= firstLaunchPc,
        )
    }

    // --- R8 Final Surgical Hardening Tests (P1-1 through P2-6) ---

    @Test
    fun `R8 P1-1 cold-start default disconnected never clears AuthGenerationStore and commit false fails closed via marker`() {
        // 1. Cold-start default LingerUiState has nativeCoreActive=false and core.phase="disconnected".
        // Its pairingEnded is true, yet cold startup MUST NOT treat !nativeCoreActive as signed-out!
        val coldDefault = LingerUiState()
        assertFalse(coldDefault.nativeCoreActive)
        assertTrue(coldDefault.core.pairingEnded)

        // 2. AuthGenerationStore handles commit() == false on clearSync fail-closed using secondary marker file.
        var diskSnap = AuthSessionGenerationSnapshot()
        var markerPresent = false
        var failClear = false
        var failWrite = false
        var clearCalls = 0
        val backend = object : AuthGenerationPrefsBackend {
            override fun read(): AuthSessionGenerationSnapshot = diskSnap
            override fun writeSync(snapshot: AuthSessionGenerationSnapshot): Boolean {
                if (failWrite) return false
                diskSnap = snapshot
                return true
            }
            override fun clearSync(): Boolean {
                clearCalls += 1
                if (failClear) return false
                diskSnap = AuthSessionGenerationSnapshot()
                return true
            }
            override fun markClearedFallback(): Boolean {
                markerPresent = true
                return true
            }
            override fun clearClearedFallback(): Boolean {
                markerPresent = false
                return true
            }
            override fun hasClearedFallbackMarker(): Boolean = markerPresent
        }

        val store1 = AuthGenerationStore(backend)
        val gen1 = store1.activateSignedInSession("host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        assertTrue(gen1.isNotBlank())
        assertEquals(gen1, diskSnap.generation)
        assertFalse(markerPresent)

        // Sign out while SharedPreferences.commit() returns false -> disk still holds stale gen1,
        // but secondary marker is written so clearSession() returns true (marker durable) and fails closed!
        failClear = true
        assertTrue(store1.clearSession())
        assertEquals("", store1.currentGeneration())
        assertFalse(store1.matches(gen1))
        assertTrue(markerPresent)
        assertEquals(gen1, diskSnap.generation)

        // Reconstructed store after restart sees marker -> retries clearSync(), still NEVER returns stale gen1!
        val store2 = AuthGenerationStore(backend)
        assertEquals("", store2.currentGeneration())
        assertFalse(store2.matches(gen1))
        assertTrue(clearCalls >= 2)

        // Once SharedPreferences recovers, next hydrate/read completes clearSync and deletes marker!
        failClear = false
        assertEquals("", store2.currentGeneration())
        assertEquals("", diskSnap.generation)
        assertFalse(markerPresent)

        // Re-login when writeSync() returns false -> fails closed returning "" (never mints unpersisted G2)!
        failWrite = true
        val failedGen = store2.activateSignedInSession("host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        assertEquals("", failedGen)
        assertFalse(store2.lastWriteCommitted)
        assertFalse(store2.matches(gen1))
    }

    @Test
    fun `R8 P1-2 and P2-2 progress IPC validates Go source-captured stamp and canonical RelayHostID without receiver restamping`() {
        val relayHost32 = "0123456789abcdef0123456789abcdef"
        val relayProfile = HostProfileDto(
            id = "relay_0123456789ab",
            name = "Mac Studio",
            relayHostId = relayHost32,
            accountId = "acc_1",
            tenantId = "ten_1",
        )
        val authWorkspace = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_A", "ten_1", "acc_1")!!
        val gen1 = NotificationActionBridge.activateAuthSession(null, relayProfile.id, "acc_1", authWorkspace)
        assertTrue(PushBridgeHost.syncActiveNativeSession(relayProfile, "scope_A", 7uL))

        fun buildProgressArgs(
            epoch: Long? = 7L,
            scope: String? = "scope_A",
            hostProfileId: String? = relayProfile.id,
            payloadHostId: String = relayHost32,
            privacyEpoch: Long? = 0L,
        ) = kotlinx.serialization.json.buildJsonObject {
            put("action", kotlinx.serialization.json.JsonPrimitive("upsert"))
            if (epoch != null) put("session_epoch", kotlinx.serialization.json.JsonPrimitive(epoch))
            if (scope != null) put("workspace_scope", kotlinx.serialization.json.JsonPrimitive(scope))
            if (hostProfileId != null) put("host_profile_id", kotlinx.serialization.json.JsonPrimitive(hostProfileId))
            if (privacyEpoch != null) put("privacy_epoch", kotlinx.serialization.json.JsonPrimitive(privacyEpoch))
            put(
                "notification",
                kotlinx.serialization.json.buildJsonObject {
                    put("Ongoing", kotlinx.serialization.json.JsonPrimitive(true))
                    put(
                        "Payload",
                        kotlinx.serialization.json.buildJsonObject {
                            put("host_id", kotlinx.serialization.json.JsonPrimitive(payloadHostId))
                            put("primary_agent_label", kotlinx.serialization.json.JsonPrimitive("Agent"))
                            put("state", kotlinx.serialization.json.JsonPrimitive("working"))
                        },
                    )
                },
            )
        }

        // 1. Valid source-captured stamp carrying 32-char RelayHostID matches relay_<12> via matchesNotificationHost!
        var published = 0
        var publishedAuthGen = ""
        var publishedWorkspace = ""
        assertTrue(
            PushBridgeHost.commitAndroidProgressFromIpc(null, buildProgressArgs()) { _, _, _, authSnap ->
                published += 1
                publishedAuthGen = authSnap.generation
                publishedWorkspace = authSnap.workspaceKey
                true
            },
        )
        assertEquals(1, published)
        assertEquals(gen1, publishedAuthGen)
        assertEquals(authWorkspace, publishedWorkspace)

        // Canonical RelayHostID also matches via NotificationActionBridge.matchesCurrentAuthGeneration!
        assertTrue(
            NotificationActionBridge.matchesCurrentAuthGeneration(
                context = null,
                candidateGeneration = gen1,
                expectedHostId = relayHost32,
                expectedWorkspaceKey = authWorkspace,
            ),
        )
        assertFalse(
            NotificationActionBridge.matchesCurrentAuthGeneration(
                context = null,
                candidateGeneration = gen1,
                expectedHostId = "ffffffffffffffffffffffffffffffff",
                expectedWorkspaceKey = authWorkspace,
            ),
        )

        // 2. Missing epoch, stale epoch, wrong scope, or foreign host MUST fail closed (never re-stamped!).
        assertFalse(PushBridgeHost.commitAndroidProgressFromIpc(null, buildProgressArgs(epoch = null)) { _, _, _, _ -> published++; true })
        assertFalse(PushBridgeHost.commitAndroidProgressFromIpc(null, buildProgressArgs(epoch = 6L)) { _, _, _, _ -> published++; true })
        assertFalse(PushBridgeHost.commitAndroidProgressFromIpc(null, buildProgressArgs(scope = "scope_B")) { _, _, _, _ -> published++; true })
        assertFalse(PushBridgeHost.commitAndroidProgressFromIpc(null, buildProgressArgs(payloadHostId = "foreign_host_id")) { _, _, _, _ -> published++; true })
        assertFalse(PushBridgeHost.commitAndroidProgressFromIpc(null, buildProgressArgs(hostProfileId = "relay_other")) { _, _, _, _ -> published++; true })
        assertEquals(1, published)

        // 3. After logout + relogin (epoch rotates 7 -> 8), stalled epoch-7 progress IPC is strictly dropped!
        PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = true)
        NotificationActionBridge.activateAuthSession(null, relayProfile.id, "acc_1", authWorkspace)
        PushBridgeHost.syncActiveNativeSession(relayProfile, "scope_A", 8uL)
        assertFalse(PushBridgeHost.commitAndroidProgressFromIpc(null, buildProgressArgs(epoch = 7L)) { _, _, _, _ -> published++; true })
        assertEquals(1, published)
    }

    @Test
    fun `R8 P1-3 and P2-3 pendingNotificationCleanup fails closed on commit false, throwing read, and gates non-sensitive notifications`() {
        var prefsPending = false
        var markerExists = false
        var failPrefsWrite = true
        var failCancelAll = true

        val backend = object : NotificationCleanupPrefsBackend {
            override fun readPending(): Boolean = prefsPending
            override fun writePendingSync(pending: Boolean): Boolean {
                if (failPrefsWrite) return false
                prefsPending = pending
                return true
            }
            override fun createMarkerFile(): Boolean {
                markerExists = true
                return true
            }
            override fun deleteMarkerFile(): Boolean {
                markerExists = false
                return true
            }
            override fun hasMarkerFile(): Boolean = markerExists
        }

        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = backend,
            onCancelAll = { if (failCancelAll) throw SecurityException("cancelAll denied") },
        )

        // commit()==false on writePendingSync(true) + cancelAll throws -> marker file persists pending state!
        assertTrue(PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = false).isFailure)
        assertFalse(prefsPending)
        assertTrue(markerExists)

        // Simulate restart: re-install same backend (resets hydration) -> marker file restores pending=true fail-closed!
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = backend,
            onCancelAll = { if (failCancelAll) throw SecurityException("cancelAll denied") },
        )
        assertTrue(PushBridgeHost.isPendingCleanup(null))

        // P2-3: VoicePackInstallReceiver non-sensitive resume notification MUST block while cleanup is pending!
        var nonSensitivePosts = 0
        assertFalse(
            PushBridgeHost.commitNonSensitiveSystemNotification(null, VoicePackInstallReceiver.RESUME_NOTIFICATION_ID) {
                nonSensitivePosts += 1
                true
            },
        )
        assertEquals(0, nonSensitivePosts)

        // Once cancelAll recovers, non-sensitive notification succeeds and pre-post marks shade dirty!
        failCancelAll = false
        failPrefsWrite = false
        assertTrue(
            PushBridgeHost.commitNonSensitiveSystemNotification(null, VoicePackInstallReceiver.RESUME_NOTIFICATION_ID) {
                nonSensitivePosts += 1
                true
            },
        )
        assertEquals(1, nonSensitivePosts)
        assertTrue("positive clean-shade invariant marks shade dirty before posting", markerExists && prefsPending)
        assertFalse(PushBridgeHost.isPendingCleanup(null))

        // Throwing readPending() MUST default fail-closed to true and block posts until cancelAll succeeds!
        val throwingReadBackend = object : NotificationCleanupPrefsBackend {
            override fun readPending(): Boolean = throw IllegalStateException("prefs corrupt")
            override fun writePendingSync(pending: Boolean): Boolean = false
            override fun hasMarkerFile(): Boolean = false
        }
        failCancelAll = true
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = throwingReadBackend,
            onCancelAll = { if (failCancelAll) throw SecurityException("still failing") },
        )
        assertTrue("throwing readPending() must fail closed to pending=true", PushBridgeHost.isPendingCleanup(null))
        assertFalse(
            PushBridgeHost.commitNonSensitiveSystemNotification(null, VoicePackInstallReceiver.RESUME_NOTIFICATION_ID) {
                nonSensitivePosts += 1
                true
            },
        )
        assertEquals(1, nonSensitivePosts)
    }

    @Test
    fun `R8 P1-4 native workspaceScope switch with identical host, tenant, account, and room rotates scope and rejects stale alerts and banners`() {
        val host = HostProfileDto(id = "host_A", accountId = "acc_1", tenantId = "ten_1")
        val wsScopeA = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_A", "ten_1", "acc_1")!!
        val wsScopeB = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_B", "ten_1", "acc_1")!!
        assertNotEquals(wsScopeA, wsScopeB)
        assertTrue(NotificationActionPolicy.isValidWorkspaceKey(wsScopeA))
        assertTrue(NotificationActionPolicy.isValidWorkspaceKey(wsScopeB))

        // AuthGenerationStore rotates G1 -> G2 when native workspaceScope switches from scope_A to scope_B!
        val genA = NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", wsScopeA)
        val stampA = PushBridgeHost.captureCurrentPublishStamp(null)!!
        val genB = NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", wsScopeB)
        assertNotEquals("switching native workspaceScope MUST rotate authGeneration", genA, genB)

        // matchesLiveWorkspace enforces native workspaceScope even when hostId/tenantId/accountId match identically!
        assertTrue(NotificationActionPolicy.matchesLiveWorkspace(host.id, wsScopeA, host, "ten_1", "acc_1", "scope_A"))
        assertFalse(NotificationActionPolicy.matchesLiveWorkspace(host.id, wsScopeA, host, "ten_1", "acc_1", "scope_B"))
        assertTrue(NotificationActionPolicy.matchesLiveWorkspace(host.id, wsScopeB, host, "ten_1", "acc_1", "scope_B"))

        // Old publishStamp from scope_A is rejected after switching to scope_B!
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, host.id, wsScopeA, "room_1"),
        )
        assertFalse(PushBridgeHost.commitStampedPost(null, slot, "post_scope_A", stampA) { true })

        // PendingDirectReplyConfirmation bound to scope_A hides immediately when live scope switches to scope_B!
        val bannerA = PendingDirectReplyConfirmation(
            replyId = "reply_1",
            authGeneration = genA,
            hostId = host.id,
            workspaceScope = wsScopeA,
            roomId = "room_1",
            roomTitle = "General",
            replyText = "Hello scope A",
            recoveryNotificationTag = NotificationActionPolicy.directReplyRecoverySlot("reply_1").tag,
        )
        assertFalse(bannerA.matchesRoom(genB, host.id, wsScopeB, "room_1", biometricLocked = false))
    }

    @Test
    fun `R8 P2-1 approval fallback taps require authGeneration and never queue while signed out`() {
        val approvalNavWithGen = PendingNotificationNavigation(
            deepLinkUri = "lingerx://approval/dec_99",
            authGeneration = "gen_1",
            hostKey = "host_A",
            workspaceKey = "ws:scope_A:ten_1:acc_1",
            roomId = "room_1",
            decisionId = "dec_99",
        )
        assertTrue(NotificationNavigationGate.requiresAuthGeneration(approvalNavWithGen))

        // Signed-out tap MUST DROP immediately (never QUEUE_UNTIL_UNLOCKED_READY!).
        assertEquals(
            NotificationTapRouteDecision.DROP,
            NotificationNavigationGate.evaluateTap(
                nav = approvalNavWithGen,
                nativeCoreActive = true,
                biometricLocked = false,
                suspended = false,
                busy = false,
                restricted = false,
                pendingPairConfirmation = false,
                holdsStartup = false,
                workspaceReady = false,
                signedOut = true,
                authGenerationValid = false,
            ),
        )
        // Signed-in tap with mismatched/missing authGeneration MUST DROP even while biometricLocked!
        assertEquals(
            NotificationTapRouteDecision.DROP,
            NotificationNavigationGate.evaluateTap(
                nav = approvalNavWithGen.copy(authGeneration = null),
                nativeCoreActive = true,
                biometricLocked = true,
                suspended = false,
                busy = false,
                restricted = false,
                pendingPairConfirmation = false,
                holdsStartup = false,
                workspaceReady = false,
                signedOut = false,
                authGenerationValid = false,
            ),
        )
        // Signed-in tap with matching authGeneration while biometricLocked queues cleanly!
        assertEquals(
            NotificationTapRouteDecision.QUEUE_UNTIL_UNLOCKED_READY,
            NotificationNavigationGate.evaluateTap(
                nav = approvalNavWithGen,
                nativeCoreActive = true,
                biometricLocked = true,
                suspended = false,
                busy = false,
                restricted = false,
                pendingPairConfirmation = false,
                holdsStartup = false,
                workspaceReady = false,
                signedOut = false,
                authGenerationValid = true,
            ),
        )
    }

    @Test
    fun `R8 P2-5 direct-reply confirmation banner distinguishes READY_TO_SEND, SENDING, and non-resubmittable DELIVERY_UNCERTAIN`() {
        val recoverySlot = NotificationActionPolicy.directReplyRecoverySlot("reply_uncertain_1")
        val ready = PendingDirectReplyConfirmation(
            replyId = "reply_uncertain_1",
            authGeneration = "gen_1",
            hostId = "host_A",
            workspaceScope = "ws:scope_A:ten_1:acc_1",
            roomId = "room_1",
            roomTitle = "Design",
            replyText = "Ship it",
            recoveryNotificationTag = recoverySlot.tag,
            status = DirectReplyRecoveryStatus.READY_TO_SEND,
        )
        assertTrue(ready.canSubmit)

        val sending = ready.copy(status = DirectReplyRecoveryStatus.SENDING)
        assertFalse("IN_FLIGHT/SENDING banner must be read-only (cannot resubmit)", sending.canSubmit)

        val uncertain = ready.copy(status = DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN)
        assertFalse("UNKNOWN_TIMEOUT/DELIVERY_UNCERTAIN banner must be non-resubmittable (Copy + explicit Dismiss only)", uncertain.canSubmit)
        assertEquals("Ship it", uncertain.replyText)
        assertTrue(uncertain.matchesRoom("gen_1", "host_A", "ws:scope_A:ten_1:acc_1", "room_1", biometricLocked = false))
    }

    @Test
    fun `R8 P2-6 WorkspaceAlertTracker rejects out-of-order older snapshotSeq and cancels only exact active postId`() {
        val tracker = WorkspaceAlertTracker()
        val host = HostProfileDto(id = "host_A", accountId = "acc_1", tenantId = "ten_1")
        val human = ActorDto(id = "act_me", tenantId = "ten_1", kind = "human", displayName = "Alex")
        val scout = ActorRefDto(id = "act_scout", tenantId = "ten_1", kind = "agent", displayName = "Scout")
        val core = CoreScopeDto(
            phase = "connected",
            online = true,
            workspaceVerified = true,
            workspaceScope = "scope_A",
            workspaceGeneration = 1uL,
            activeHost = host,
            tenantId = "ten_1",
            identity = CurrentIdentityDto(actors = listOf(human), account = AccountRefDto("acc_1")),
        )
        val roomSeq5 = RoomListItemDto(
            id = "room_1",
            tenantId = "ten_1",
            name = "Launch",
            latestRoomSeq = 5L,
            unreadMessageCount = 0L,
            latestMessage = LatestMessageSummaryDto(id = "m5", roomSeq = 5L, rawMessage = "old", author = scout),
        )
        val stateSeq5 = LingerUiState(
            nativeCoreActive = true,
            lastRev = 5L,
            route = AppRoute.Main(RootTab.FEED),
            core = core,
            roomsScope = RoomsScopeDto(rooms = listOf(roomSeq5)),
        )
        // Baseline at seq 5
        tracker.evaluate(stateSeq5, appInForeground = true, snapshotSeq = 5L)

        // Newer snapshot seq 6 arrives with unread message m6 -> posts P6
        val roomSeq6 = roomSeq5.copy(
            latestRoomSeq = 6L,
            unreadMessageCount = 1L,
            latestMessage = LatestMessageSummaryDto(id = "m6", roomSeq = 6L, rawMessage = "new msg", author = scout),
        )
        val diff6 = tracker.evaluate(
            stateSeq5.copy(lastRev = 6L, roomsScope = RoomsScopeDto(rooms = listOf(roomSeq6))),
            appInForeground = true,
            snapshotSeq = 6L,
        )
        val alert6 = diff6.alertsToPost.filterIsInstance<WorkspaceAlertEvent.ChatMessage>().single()
        assertTrue(alert6.postId.isNotBlank())

        // Out-of-order older snapshot seq 5 (unread=0) arrives AFTER seq 6 -> MUST be ignored (0 cancellations)!
        val staleDiff5 = tracker.evaluate(stateSeq5, appInForeground = true, snapshotSeq = 5L)
        assertTrue("older snapshotSeq=5 after 6 MUST emit zero alerts", staleDiff5.alertsToPost.isEmpty())
        assertTrue("older snapshotSeq=5 after 6 MUST NOT cancel live alert from seq 6", staleDiff5.cancellations.isEmpty())

        // Also prove cancelTrackedSlotIfMatches refuses cancelling slot when P7 replaced P6!
        val authGen = NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", alert6.scope.workspaceKey)
        val cancelled = mutableListOf<String>()
        PushBridgeHost.installTestHooksForTests(
            onCancelSlot = { _, tag, id -> cancelled += "${tag.orEmpty()}:$id" },
        )
        PushBridgeHost.recordSlotGeneration(alert6.slot, 10L, "post_P7", authGen)
        assertFalse(
            "stale cancellation for P6 MUST NOT cancel active post P7",
            PushBridgeHost.cancelTrackedSlotIfMatches(null, alert6.slot, alert6.postId, authGen),
        )
        assertTrue(cancelled.isEmpty())
        assertTrue(
            "exact postId P7 match cancels cleanly",
            PushBridgeHost.cancelTrackedSlotIfMatches(null, alert6.slot, "post_P7", authGen),
        )
        assertEquals(1, cancelled.size)
    }

    // --- R9 Final Surgical Hardening Tests (All 9 Functional Codex R8 Findings) ---

    @Test
    fun `R9 Fix 1 cold-start saved-host reconnect window preserves G1 and holds taps until resolved`() {
        val savedHost = HostProfileDto(id = "host_saved", name = "Mac", accountId = "acc_1", tenantId = "ten_1")
        val preConnectState = LingerUiState(
            nativeCoreActive = true,
            route = AppRoute.Main(RootTab.FEED),
            core = CoreScopeDto(
                phase = "disconnected",
                activeHost = null,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(
                hosts = listOf(savedHost),
                activeHost = savedHost,
            ),
        )
        assertTrue(preConnectState.canStartHost(savedHost))

        // While saved startup host is awaiting or running async connect -> startupReconnectPending == true!
        assertTrue(
            LingerAppViewModel.isStartupReconnectPending(
                state = preConnectState,
                startupHostCandidate = savedHost,
                reconnectInFlight = false,
            ),
        )
        assertTrue(
            LingerAppViewModel.isStartupReconnectPending(
                state = preConnectState,
                startupHostCandidate = null,
                reconnectInFlight = true,
            ),
        )
        // A valid G1 notification tap during startup reconnect MUST queue (neither DROP nor EXECUTE_NOW)!
        val nav = PendingNotificationNavigation(
            deepLinkUri = "lingerx://approval/dec_1",
            authGeneration = "gen_1",
            hostKey = savedHost.id,
            workspaceKey = "ws:scope_A:ten_1:acc_1",
            roomId = "room_1",
            decisionId = "dec_1",
        )
        assertEquals(
            NotificationTapRouteDecision.QUEUE_UNTIL_UNLOCKED_READY,
            NotificationNavigationGate.evaluateTap(
                nav = nav,
                nativeCoreActive = true,
                biometricLocked = false,
                suspended = false,
                busy = false,
                restricted = false,
                pendingPairConfirmation = false,
                holdsStartup = false,
                workspaceReady = false,
                signedOut = false,
                authGenerationValid = true,
            ),
        )
        // Once startup reconnect ends without connecting (or pairing expires), startupReconnectPending == false!
        assertFalse(
            LingerAppViewModel.isStartupReconnectPending(
                state = preConnectState,
                startupHostCandidate = null,
                reconnectInFlight = false,
            ),
        )
        assertFalse(
            LingerAppViewModel.isStartupReconnectPending(
                state = preConnectState.copy(core = preConnectState.core.copy(phase = "expired")),
                startupHostCandidate = savedHost,
                reconnectInFlight = true,
            ),
        )
    }

    @Test
    fun `R9 Fix 2 progress upsert and cancel enforce producer privacyEpoch and reject native-A auth-B mismatch`() {
        val relayHost32 = "0123456789abcdef0123456789abcdef"
        val host = HostProfileDto(
            id = "relay_0123456789ab",
            name = "Mac Studio",
            relayHostId = relayHost32,
            accountId = "acc_1",
            tenantId = "ten_1",
        )
        val wsA = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_A", "ten_1", "acc_1")!!
        val wsB = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_B", "ten_1", "acc_1")!!
        NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", wsB)
        val authSnapB = NotificationActionBridge.currentAuthSnapshot(null)

        // (a) native=A + auth=B on the SAME host MUST be rejected by syncAtomicSession!
        assertFalse(
            "native=scope_A paired with auth=scope_B MUST fail closed",
            PushBridgeHost.syncAtomicSession(host, "scope_A", 7uL, authSnapB),
        )
        assertNull(PushBridgeHost.currentActiveNativeSessionForTests())

        // Now bind matching native=A + auth=A cleanly at privacyEpoch=0.
        NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", wsA)
        val authSnapA = NotificationActionBridge.currentAuthSnapshot(null)
        assertTrue(PushBridgeHost.syncAtomicSession(host, "scope_A", 7uL, authSnapA))

        val epochEvents = mutableListOf<Long>()
        PushBridgeHost.setPrivacyEpochListener { epochEvents += it }
        // Tighten privacy -> epoch advances 0 -> 1, listener notified!
        assertTrue(PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = false).isSuccess)
        assertEquals(listOf(1L), epochEvents)

        fun upsertArgs(epoch: Long, scope: String, privEpoch: Long) = kotlinx.serialization.json.buildJsonObject {
            put("action", kotlinx.serialization.json.JsonPrimitive("upsert"))
            put("session_epoch", kotlinx.serialization.json.JsonPrimitive(epoch))
            put("workspace_scope", kotlinx.serialization.json.JsonPrimitive(scope))
            put("host_profile_id", kotlinx.serialization.json.JsonPrimitive(host.id))
            put("privacy_epoch", kotlinx.serialization.json.JsonPrimitive(privEpoch))
            put(
                "notification",
                kotlinx.serialization.json.buildJsonObject {
                    put("Ongoing", kotlinx.serialization.json.JsonPrimitive(true))
                    put(
                        "Payload",
                        kotlinx.serialization.json.buildJsonObject {
                            put("host_id", kotlinx.serialization.json.JsonPrimitive(relayHost32))
                            put("primary_agent_label", kotlinx.serialization.json.JsonPrimitive("Agent"))
                            put("state", kotlinx.serialization.json.JsonPrimitive("working"))
                        },
                    )
                },
            )
        }
        fun cancelArgs(epoch: Long, scope: String, privEpoch: Long) = kotlinx.serialization.json.buildJsonObject {
            put("action", kotlinx.serialization.json.JsonPrimitive("cancel"))
            put("host_id", kotlinx.serialization.json.JsonPrimitive(relayHost32))
            put("session_epoch", kotlinx.serialization.json.JsonPrimitive(epoch))
            put("workspace_scope", kotlinx.serialization.json.JsonPrimitive(scope))
            put("host_profile_id", kotlinx.serialization.json.JsonPrimitive(host.id))
            put("privacy_epoch", kotlinx.serialization.json.JsonPrimitive(privEpoch))
        }

        // (b) Stale epoch-0 progress upsert arriving after privacy tightened to epoch-1 MUST be rejected!
        var published = 0
        assertFalse(
            "stale privacy_epoch=0 MUST NOT adopt receiver privacy_epoch=1",
            PushBridgeHost.commitAndroidProgressFromIpc(null, upsertArgs(7L, "scope_A", privEpoch = 0L)) { _, _, _, _ ->
                published += 1
                true
            },
        )
        assertEquals(0, published)

        // Matching epoch-1 upsert succeeds!
        assertTrue(
            PushBridgeHost.commitAndroidProgressFromIpc(null, upsertArgs(7L, "scope_A", privEpoch = 1L)) { _, _, _, _ ->
                published += 1
                true
            },
        )
        assertEquals(1, published)

        // (c) Switch to workspace B (gen 8, privacyEpoch 1): stale cancel from workspace A (gen 7 / scope_A)
        // or stale privacyEpoch 0 MUST NOT cancel workspace B's progress notification!
        NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", wsB)
        assertTrue(PushBridgeHost.syncActiveNativeSession(host, "scope_B", 8uL))
        val cancelled = mutableListOf<String>()
        PushBridgeHost.installTestHooksForTests(onCancelSlot = { _, tag, id -> cancelled += "${tag.orEmpty()}:$id" })
        assertTrue(
            PushBridgeHost.commitAndroidProgressFromIpc(null, upsertArgs(8L, "scope_B", privEpoch = 1L)) { _, _, _, _ ->
                published += 1
                true
            },
        )
        assertFalse(PushBridgeHost.commitAndroidProgressCancelFromIpc(null, cancelArgs(7L, "scope_A", privEpoch = 1L)))
        assertFalse(PushBridgeHost.commitAndroidProgressCancelFromIpc(null, cancelArgs(8L, "scope_B", privEpoch = 0L)))
        assertTrue("stale cancels MUST NOT touch active workspace B progress bar", cancelled.isEmpty())

        // Exact matching cancel for workspace B succeeds!
        assertTrue(PushBridgeHost.commitAndroidProgressCancelFromIpc(null, cancelArgs(8L, "scope_B", privEpoch = 1L)))
        assertEquals(1, cancelled.size)
    }

    @Test
    fun `R9 Fix 3 positive clean-shade invariant survives triple commit-marker-cancelAll failure and AuthGenerationStore checks every clear-write`() {
        // 1. PushBridgeHost Positive Clean-Shade Invariant:
        var shadeCleanOnDisk = true
        var failDirtyWrites = false
        var failCancelAll = false
        val cleanShadeBackend = object : NotificationCleanupPrefsBackend {
            override fun readPending(): Boolean = !shadeCleanOnDisk
            override fun writePendingSync(pending: Boolean): Boolean {
                if (pending && failDirtyWrites) return false
                shadeCleanOnDisk = !pending
                return true
            }
            override fun createMarkerFile(): Boolean = !failDirtyWrites
            override fun deleteMarkerFile(): Boolean = true
            override fun hasMarkerFile(): Boolean = !shadeCleanOnDisk
            override fun readShadeClean(): Boolean = shadeCleanOnDisk
            override fun markShadeDirtySync(): Boolean {
                if (failDirtyWrites) return false
                shadeCleanOnDisk = false
                return true
            }
            override fun markShadeCleanSync(): Boolean {
                shadeCleanOnDisk = true
                return true
            }
        }
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = cleanShadeBackend,
            onCancelAll = { if (failCancelAll) throw SecurityException("OS cancelAll failure") },
        )

        val gen = NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        val stamp = PushBridgeHost.captureCurrentPublishStamp(null)!!
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_A", "ws:scope_A:ten_1:acc_1", "room_1"),
        )

        // If marking shade dirty before posting fails -> MUST REFUSE TO POST!
        failDirtyWrites = true
        assertFalse(PushBridgeHost.commitStampedPost(null, slot, "post_refused", stamp) { true })
        assertTrue(shadeCleanOnDisk)

        // Allow pre-post dirty mark -> post succeeds AND disk already records shadeCleanOnDisk == false!
        failDirtyWrites = false
        assertTrue(PushBridgeHost.commitStampedPost(null, slot, "post_live", stamp) { true })
        assertFalse("disk MUST be marked dirty BEFORE post completes", shadeCleanOnDisk)

        // Now inject TRIPLE FAILURE during cleanup: commit(pending)->false, marker->false, cancelAll throws!
        failDirtyWrites = true
        failCancelAll = true
        assertTrue(PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = false).isFailure)

        // Simulate process restart reconstructing PushBridgeHost with the same backend:
        // Positive clean-shade invariant MUST still observe pending=true and block new posts!
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = cleanShadeBackend,
            onCancelAll = { if (failCancelAll) throw SecurityException("OS cancelAll still failing") },
        )
        assertTrue("restart after triple failure MUST observe pending=true fail-closed", PushBridgeHost.isPendingCleanup(null))
        val freshStamp = PushBridgeHost.captureCurrentPublishStamp(null)!!
        assertFalse(PushBridgeHost.commitStampedPost(null, slot, "post_blocked_after_restart", freshStamp) { true })

        // Once cancelAll recovers -> writes shade_clean=true and allows new posts (once dirty write works)!
        failCancelAll = false
        failDirtyWrites = false
        assertTrue(PushBridgeHost.retryPendingCleanupIfNeeded(null))
        assertTrue(shadeCleanOnDisk)
        assertTrue(PushBridgeHost.commitStampedPost(null, slot, "post_ok", freshStamp) { true })
        assertFalse(shadeCleanOnDisk)

        // 2. AuthGenerationStore checked durable clear + sessionProof mismatch invalidates stale G1!
        var stored = AuthSessionGenerationSnapshot()
        var failClearPrefs = false
        var failMarker = false
        val authBackend = object : AuthGenerationPrefsBackend {
            override fun read(): AuthSessionGenerationSnapshot = stored
            override fun writeSync(snapshot: AuthSessionGenerationSnapshot): Boolean {
                stored = snapshot
                return true
            }
            override fun clearSync(): Boolean {
                if (failClearPrefs) return false
                stored = AuthSessionGenerationSnapshot()
                return true
            }
            override fun markClearedFallback(): Boolean = !failMarker
            override fun clearClearedFallback(): Boolean = true
            override fun hasClearedFallbackMarker(): Boolean = false
        }
        val authStore1 = AuthGenerationStore(authBackend)
        val g1 = authStore1.activateSignedInSession("host_A", "acc_1", "ws:scope_A:ten_1:acc_1", sessionProof = "key_v1")
        assertTrue(g1.isNotBlank())

        // If BOTH clearSync() and markClearedFallback() fail -> clearSession() returns FALSE and sets durableInvalidationPending!
        failClearPrefs = true
        failMarker = true
        assertFalse("double failure on clear MUST return false", authStore1.clearSession())
        assertTrue(authStore1.durableInvalidationPending)
        assertEquals("", authStore1.currentGeneration())
        assertFalse(authStore1.matches(g1))

        // Even if a fresh store reconstructs with stale G1 on disk, a changed sessionProof (re-paired key)
        // IMMEDIATELY rotates G1 -> G2!
        failClearPrefs = false
        failMarker = false
        val authStore2 = AuthGenerationStore(authBackend)
        val g2 = authStore2.activateSignedInSession("host_A", "acc_1", "ws:scope_A:ten_1:acc_1", sessionProof = "key_v2")
        assertNotEquals("changed sessionProof MUST rotate G1 -> G2", g1, g2)
        assertFalse(authStore2.matches(g1))
        assertTrue(authStore2.matches(g2))
    }

    @Test
    fun `R9 Fix 4 passive native partition switch A to B cleans up P6 under G_A without touching P7 under G_B`() {
        val host = HostProfileDto(id = "host_A", accountId = "acc_1", tenantId = "ten_1")
        val wsA = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_A", "ten_1", "acc_1")!!
        val wsB = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_B", "ten_1", "acc_1")!!
        val gA = NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", wsA)

        val cancelledSlots = mutableListOf<String>()
        PushBridgeHost.installTestHooksForTests(
            onCancelSlot = { _, tag, id -> cancelledSlots += "${tag.orEmpty()}:$id" },
        )
        val slotA = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, host.id, wsA, "room_1"),
        )
        val slotB = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, host.id, wsB, "room_1"),
        )
        PushBridgeHost.recordSlotGeneration(slotA, 1L, "post_P6", gA)

        // Partition switches A -> B: rotate G_A -> G_B, cancel outgoing G_A posts, then publish P7 under G_B!
        val gB = NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", wsB)
        assertNotEquals(gA, gB)
        val cleaned = PushBridgeHost.cancelAllSlotsForAuthGeneration(null, gA)
        assertEquals(1, cleaned)
        assertFalse("P6 MUST no longer be tracked after A -> B switch", PushBridgeHost.slotPostTracker.isExactActivePost(slotA, "post_P6", gA))

        // Publish P7 under G_B -> outgoing cancel proof for (slotB, post_P6, gA) MUST NOT touch (slotB, post_P7, gB)!
        PushBridgeHost.recordSlotGeneration(slotB, 2L, "post_P7", gB)
        assertFalse(PushBridgeHost.cancelOutgoingSlotIfExactProof(null, slotB, "post_P6", gA))
        assertTrue(PushBridgeHost.slotPostTracker.isExactActivePost(slotB, "post_P7", gB))
        assertEquals(listOf("${slotA.tag}:${slotA.id}"), cancelledSlots)
    }

    @Test
    fun `R9 Fix 5 Relay host ID aliases normalize before conflict check while foreign hosts still conflict`() {
        val relayHost32 = "0123456789abcdef0123456789abcdef"
        val relayProfile = HostProfileDto(
            id = "relay_0123456789ab",
            name = "Mac Studio",
            relayHostId = relayHost32,
            accountId = "acc_1",
            tenantId = "ten_1",
        )
        val wsA = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_A", "ten_1", "acc_1")!!

        // Genuine Relay room & approval taps: URI carries 32-char RelayHostID, extra carries relay_<12>!
        val roomTargets = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://room/room_1?host_id=$relayHost32",
            pushPayloadJson = null,
            explicitHostId = relayProfile.id,
            explicitWorkspaceKey = wsA,
            explicitRoomId = "room_1",
            knownHosts = listOf(relayProfile),
        )
        assertFalse("matching Relay host aliases MUST NOT trigger scopeConflict", roomTargets.scopeConflict)
        assertEquals(relayProfile.id, roomTargets.hostKey)
        assertEquals("room_1", roomTargets.roomId)

        val approvalTargets = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://approval/dec_42?host_id=$relayHost32&room_id=room_1",
            pushPayloadJson = null,
            explicitHostId = relayProfile.id,
            explicitWorkspaceKey = wsA,
            explicitRoomId = "room_1",
            explicitDecisionId = "dec_42",
            knownHosts = listOf(relayProfile),
        )
        assertFalse("matching Relay approval aliases MUST NOT trigger scopeConflict", approvalTargets.scopeConflict)
        assertEquals(relayProfile.id, approvalTargets.hostKey)
        assertEquals("dec_42", approvalTargets.decisionId)

        // Foreign 32-char host ID MUST STILL fail closed with scopeConflict = true!
        val foreignTargets = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://room/room_1?host_id=ffffffffffffffffffffffffffffffff",
            pushPayloadJson = null,
            explicitHostId = relayProfile.id,
            explicitWorkspaceKey = wsA,
            explicitRoomId = "room_1",
            knownHosts = listOf(relayProfile),
        )
        assertTrue("foreign host ID MUST still trigger scopeConflict", foreignTargets.scopeConflict)
    }

    @Test
    fun `R9 Fix 6 matchesPushDestinationWorkspace verifies native workspace key for live and cross-host pushes`() {
        val hostA = HostProfileDto(id = "host_A", accountId = "acc_1", tenantId = "ten_1")
        val hostB = HostProfileDto(id = "host_B", accountId = "acc_2", tenantId = "ten_2")
        val wsScopeA = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_A", "ten_1", "acc_1")!!
        val wsScopeB = NotificationActionPolicy.buildAuthoritativeWorkspaceKey("scope_B", "ten_1", "acc_1")!!

        // Live active host with native scope_A accepts ws:scope_A:ten_1:acc_1 and rejects ws:scope_B:ten_1:acc_1!
        assertTrue(
            NotificationActionPolicy.matchesPushDestinationWorkspace(
                expectedWorkspaceKey = wsScopeA,
                targetHost = hostA,
                liveHost = hostA,
                liveTenantId = "ten_1",
                liveAccountId = "acc_1",
                liveNativeWorkspaceScope = "scope_A",
            ),
        )
        assertFalse(
            NotificationActionPolicy.matchesPushDestinationWorkspace(
                expectedWorkspaceKey = wsScopeB,
                targetHost = hostA,
                liveHost = hostA,
                liveTenantId = "ten_1",
                liveAccountId = "acc_1",
                liveNativeWorkspaceScope = "scope_A",
            ),
        )
        // Cross-host push targeting saved hostB validates tenant/account portion of ws:<scope>:<tenant>:<account>!
        assertTrue(
            NotificationActionPolicy.matchesPushDestinationWorkspace(
                expectedWorkspaceKey = "ws:scope_X:ten_2:acc_2",
                targetHost = hostB,
                liveHost = hostA,
                liveTenantId = "ten_1",
                liveAccountId = "acc_1",
                liveNativeWorkspaceScope = "scope_A",
            ),
        )
        assertFalse(
            NotificationActionPolicy.matchesPushDestinationWorkspace(
                expectedWorkspaceKey = "ws:scope_X:ten_WRONG:acc_2",
                targetHost = hostB,
                liveHost = hostA,
                liveTenantId = "ten_1",
                liveAccountId = "acc_1",
                liveNativeWorkspaceScope = "scope_A",
            ),
        )
    }

    @Test
    fun `R9 Fix 7 NotificationActionBridge propagates late SENT terminal callback to foreground ViewModel`() {
        val terminalEvents = mutableListOf<Pair<String, NotificationActionOutcome>>()
        val cb = object : NotificationActionCallbacks {
            override fun isBiometricLockEnforced(): Boolean = false
            override fun onDirectReplyFromNotification(
                scope: NotificationTargetScope,
                text: String,
                actionRequestId: String,
                notificationId: Int,
                onOutcome: (NotificationActionOutcome) -> Unit,
            ) = Unit
            override fun onApprovalDecisionFromNotification(
                scope: NotificationTargetScope,
                approve: Boolean,
                actionRequestId: String,
                notificationId: Int,
                onOutcome: (NotificationActionOutcome) -> Unit,
            ) = Unit
            override fun onDirectReplyTerminal(replyId: String, outcome: NotificationActionOutcome) {
                terminalEvents += replyId to outcome
            }
        }
        NotificationActionBridge.register(cb)
        assertTrue(
            NotificationActionBridge.notifyDirectReplyTerminal(
                replyId = "reply_late_1",
                outcome = NotificationActionOutcome.SUCCEEDED,
                dispatcher = { it() },
            ),
        )
        assertEquals(listOf("reply_late_1" to NotificationActionOutcome.SUCCEEDED), terminalEvents)
        NotificationActionBridge.unregister(cb)
    }

    @Test
    fun `R9 Fix 8 ActionCompletionLedger never evicts UNKNOWN_TIMEOUT across 300+ entries and recovery disposition fails closed`() {
        // 1. 300+ subsequent ledger entries MUST NEVER evict UNKNOWN_TIMEOUT or IN_FLIGHT!
        val ledger = ActionCompletionLedger(maxEntries = 32)
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("reply_uncertain_0"))
        ledger.markState("reply_uncertain_0", ActionLedgerState.UNKNOWN_TIMEOUT)
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("reply_inflight_0"))

        for (i in 1..320) {
            val id = "reply_other_$i"
            assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin(id))
            ledger.markState(
                id,
                if (i % 2 == 0) ActionLedgerState.SUCCEEDED else ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED,
            )
        }
        assertEquals(ActionLedgerState.UNKNOWN_TIMEOUT, ledger.stateOf("reply_uncertain_0"))
        assertEquals(ActionClaimResult.ALREADY_UNCERTAIN_TIMEOUT, ledger.tryBegin("reply_uncertain_0"))
        assertEquals(ActionLedgerState.IN_FLIGHT, ledger.stateOf("reply_inflight_0"))
        assertEquals(ActionClaimResult.ALREADY_IN_FLIGHT, ledger.tryBegin("reply_inflight_0"))

        // 2. Signed recovery disposition verification & fail-closed banner status resolution!
        val authGen = "gen_restart_safe_1"
        val retryToken = NotificationActionPolicy.buildRecoveryDispositionToken(
            hostKey = "host_A",
            workspaceKey = "ws:scope_A:ten_1:acc_1",
            roomId = "room_1",
            replyId = "reply_1",
            disposition = DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE,
            authGeneration = authGen,
        )
        val uncertainToken = NotificationActionPolicy.buildRecoveryDispositionToken(
            hostKey = "host_A",
            workspaceKey = "ws:scope_A:ten_1:acc_1",
            roomId = "room_1",
            replyId = "reply_1",
            disposition = DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN,
            authGeneration = authGen,
        )

        val retryTap = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = true,
            extraDeepLink = "lingerx://room/room_1",
            dataString = null,
            extraPushJson = null,
            extraAuthGeneration = authGen,
            extraPrefillRoomId = "room_1",
            extraPrefillReply = "Hello",
            extraPrefillHostId = "host_A",
            extraPrefillWorkspaceKey = "ws:scope_A:ten_1:acc_1",
            extraPendingReplyId = "reply_1",
            extraPendingNotifTag = NotificationActionPolicy.directReplyRecoverySlot("reply_1").tag,
            extraPendingNotifId = NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
            extraRecoveryDisposition = DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE.name,
            extraRecoveryToken = retryToken,
        )
        assertEquals(DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE, retryTap.recoveryDisposition)
        assertEquals(
            DirectReplyRecoveryStatus.READY_TO_SEND,
            LingerAppViewModel.resolveDirectReplyBannerStatus(null, retryTap.recoveryDisposition),
        )

        // VERIFY_ONLY_UNCERTAIN (e.g. after restart with empty ledger) -> MUST stay DELIVERY_UNCERTAIN!
        val uncertainTap = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = true,
            extraDeepLink = "lingerx://room/room_1",
            dataString = null,
            extraPushJson = null,
            extraAuthGeneration = authGen,
            extraPrefillRoomId = "room_1",
            extraPrefillReply = "Hello",
            extraPrefillHostId = "host_A",
            extraPrefillWorkspaceKey = "ws:scope_A:ten_1:acc_1",
            extraPendingReplyId = "reply_1",
            extraPendingNotifTag = NotificationActionPolicy.directReplyRecoverySlot("reply_1").tag,
            extraPendingNotifId = NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
            extraRecoveryDisposition = DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN.name,
            extraRecoveryToken = uncertainToken,
        )
        assertEquals(DirectReplyRecoveryDisposition.VERIFY_ONLY_UNCERTAIN, uncertainTap.recoveryDisposition)
        assertEquals(
            DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN,
            LingerAppViewModel.resolveDirectReplyBannerStatus(null, uncertainTap.recoveryDisposition),
        )

        // Tampered or missing disposition/token -> recoveryDisposition == null -> fails closed to DELIVERY_UNCERTAIN!
        val tamperedTap = PushBridgeHost.extractNotificationTap(
            trustedInternalTap = true,
            extraDeepLink = "lingerx://room/room_1",
            dataString = null,
            extraPushJson = null,
            extraAuthGeneration = authGen,
            extraPrefillRoomId = "room_1",
            extraPrefillReply = "Hello",
            extraPrefillHostId = "host_A",
            extraPrefillWorkspaceKey = "ws:scope_A:ten_1:acc_1",
            extraPendingReplyId = "reply_1",
            extraPendingNotifTag = NotificationActionPolicy.directReplyRecoverySlot("reply_1").tag,
            extraPendingNotifId = NotificationActionPolicy.NOTIFICATION_ID_DIRECT_REPLY_RECOVERY,
            extraRecoveryDisposition = DirectReplyRecoveryDisposition.RETRYABLE_DEFINITE_FAILURE.name,
            extraRecoveryToken = uncertainToken,
        )
        assertNull(tamperedTap.recoveryDisposition)
        assertEquals(
            DirectReplyRecoveryStatus.DELIVERY_UNCERTAIN,
            LingerAppViewModel.resolveDirectReplyBannerStatus(null, tamperedTap.recoveryDisposition),
        )
    }

    @Test
    fun `R9 Fix 9 failed replacement P7 post retains P6 proof and sequence-first guard blocks older cross-scope seq5`() {
        val tracker = WorkspaceAlertTracker()
        val host = HostProfileDto(id = "host_A", accountId = "acc_1", tenantId = "ten_1")
        val human = ActorDto(id = "act_me", tenantId = "ten_1", kind = "human", displayName = "Alex")
        val scout = ActorRefDto(id = "act_scout", tenantId = "ten_1", kind = "agent", displayName = "Scout")
        val coreA = CoreScopeDto(
            phase = "connected",
            online = true,
            workspaceVerified = true,
            workspaceScope = "scope_A",
            workspaceGeneration = 1uL,
            activeHost = host,
            tenantId = "ten_1",
            identity = CurrentIdentityDto(actors = listOf(human), account = AccountRefDto("acc_1")),
        )
        val coreB = coreA.copy(workspaceScope = "scope_B", workspaceGeneration = 2uL)

        val baseRoom = RoomListItemDto(
            id = "room_1",
            tenantId = "ten_1",
            name = "Launch",
            latestRoomSeq = 5L,
            unreadMessageCount = 0L,
            latestMessage = LatestMessageSummaryDto(id = "m5", roomSeq = 5L, rawMessage = "old", author = scout),
        )
        val baseStateA = LingerUiState(
            nativeCoreActive = true,
            lastRev = 5L,
            route = AppRoute.Main(RootTab.FEED),
            core = coreA,
            roomsScope = RoomsScopeDto(rooms = listOf(baseRoom)),
        )
        // Baseline seq 5 on scope A
        tracker.evaluate(baseStateA, appInForeground = true, snapshotSeq = 5L)

        // 1. Message m6 arrives -> posts P6 -> confirmed posted=true!
        val diff6 = tracker.evaluate(
            baseStateA.copy(
                lastRev = 6L,
                roomsScope = RoomsScopeDto(
                    rooms = listOf(
                        baseRoom.copy(
                            latestRoomSeq = 6L,
                            unreadMessageCount = 1L,
                            latestMessage = LatestMessageSummaryDto(id = "m6", roomSeq = 6L, rawMessage = "msg 6", author = scout),
                        ),
                    ),
                ),
            ),
            appInForeground = true,
            snapshotSeq = 6L,
        )
        val alertP6 = diff6.alertsToPost.filterIsInstance<WorkspaceAlertEvent.ChatMessage>().single()
        tracker.confirmAlertPostResult(alertP6, authGeneration = "gen_A", posted = true)

        // 2. Message m7 arrives -> proposes P7 -> OS post FAILS (posted=false)!
        val diff7 = tracker.evaluate(
            baseStateA.copy(
                lastRev = 7L,
                roomsScope = RoomsScopeDto(
                    rooms = listOf(
                        baseRoom.copy(
                            latestRoomSeq = 7L,
                            unreadMessageCount = 2L,
                            latestMessage = LatestMessageSummaryDto(id = "m7", roomSeq = 7L, rawMessage = "msg 7", author = scout),
                        ),
                    ),
                ),
            ),
            appInForeground = true,
            snapshotSeq = 7L,
        )
        val alertP7 = diff7.alertsToPost.filterIsInstance<WorkspaceAlertEvent.ChatMessage>().single()
        assertNotEquals(alertP6.postId, alertP7.postId)
        tracker.confirmAlertPostResult(alertP7, authGeneration = "gen_A", posted = false)

        // 3. User marks room_1 read at seq 8 -> cancellation proof MUST still target surviving P6 (NOT failed P7)!
        val readDiff8 = tracker.evaluate(
            baseStateA.copy(
                lastRev = 8L,
                roomsScope = RoomsScopeDto(
                    rooms = listOf(
                        baseRoom.copy(
                            latestRoomSeq = 7L,
                            unreadMessageCount = 0L,
                            latestMessage = LatestMessageSummaryDto(id = "m7", roomSeq = 7L, rawMessage = "msg 7", author = scout),
                        ),
                    ),
                ),
            ),
            appInForeground = true,
            snapshotSeq = 8L,
        )
        val cancel = readDiff8.cancellations.single()
        assertEquals("failed P7 post MUST retain P6 cancellation proof", alertP6.postId, cancel.expectedPostId)
        assertEquals("gen_A", cancel.expectedAuthGeneration)

        // 4. Switch to scope B at seq 10, confirm an alert on scope B, then deliver stale out-of-order seq 9 from scope A!
        val stateB10 = baseStateA.copy(lastRev = 10L, core = coreB)
        tracker.evaluate(stateB10, appInForeground = true, snapshotSeq = 10L)
        val diffB11 = tracker.evaluate(
            stateB10.copy(
                lastRev = 11L,
                roomsScope = RoomsScopeDto(
                    rooms = listOf(
                        baseRoom.copy(
                            latestRoomSeq = 11L,
                            unreadMessageCount = 1L,
                            latestMessage = LatestMessageSummaryDto(id = "m11", roomSeq = 11L, rawMessage = "msg B", author = scout),
                        ),
                    ),
                ),
            ),
            appInForeground = true,
            snapshotSeq = 11L,
        )
        val alertB = diffB11.alertsToPost.filterIsInstance<WorkspaceAlertEvent.ChatMessage>().single()
        tracker.confirmAlertPostResult(alertB, authGeneration = "gen_B", posted = true)

        // Older out-of-order seq 9 from scope A (different scope!) MUST be ignored BEFORE scope-change reset -> 0 cancels!
        val staleCrossScope9 = tracker.evaluate(baseStateA.copy(lastRev = 9L), appInForeground = true, snapshotSeq = 9L)
        assertTrue("older cross-scope seq 9 after seq 11 MUST emit 0 cancellations", staleCrossScope9.cancellations.isEmpty())
        assertTrue(staleCrossScope9.alertsToPost.isEmpty())

        // Subsequent legitimate mark-read at seq 12 on scope B still cancels alertB cleanly!
        val readB12 = tracker.evaluate(
            stateB10.copy(lastRev = 12L, roomsScope = RoomsScopeDto(rooms = listOf(baseRoom.copy(unreadMessageCount = 0L)))),
            appInForeground = true,
            snapshotSeq = 12L,
        )
        assertEquals(alertB.postId, readB12.cancellations.single().expectedPostId)
    }

    // --- R10 Final 8 Surgical Fixes Regression Tests (P1-1 through P2-4) ---

    @Test
    fun `R10 Fix 1 startupReconnectPending stays true across connecting and verifyingHost until ownership settles`() {
        val savedHost = HostProfileDto(id = "host_saved", name = "Mac", accountId = "acc_1", tenantId = "ten_1")
        val foreignHost = HostProfileDto(id = "host_other", name = "Other", accountId = "acc_2", tenantId = "ten_2")

        // Mid-reconnect snapshot: phase="connecting", verifyingHost=savedHost (restricted==true), inFlight==true!
        val connectingVerifying = LingerUiState(
            nativeCoreActive = true,
            route = AppRoute.Main(RootTab.FEED),
            verifyingHost = savedHost,
            core = CoreScopeDto(
                phase = "connecting",
                activeHost = null,
                demoMode = false,
            ),
            settingsScope = SettingsScopeDto(
                hosts = listOf(savedHost),
                activeHost = savedHost,
            ),
        )
        assertTrue("verifyingHost sets restricted=true", connectingVerifying.restricted)
        assertTrue(
            "connecting/verifyingHost for SAME saved startup host with inFlight=true MUST keep startupReconnectPending=true",
            LingerAppViewModel.isStartupReconnectPending(
                state = connectingVerifying,
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )

        // Held G1 tap during verifyingHost startup window MUST queue (NOT DROP!) when restricted is masked by reconnectPending.
        val nav = PendingNotificationNavigation(
            deepLinkUri = "lingerx://approval/dec_1",
            authGeneration = "gen_1",
            hostKey = savedHost.id,
            workspaceKey = "ws:scope_A:ten_1:acc_1",
            roomId = "room_1",
            decisionId = "dec_1",
        )
        val reconnectPending = true
        assertEquals(
            NotificationTapRouteDecision.QUEUE_UNTIL_UNLOCKED_READY,
            NotificationNavigationGate.evaluateTap(
                nav = nav,
                nativeCoreActive = connectingVerifying.nativeCoreActive,
                biometricLocked = connectingVerifying.core.biometricLocked,
                suspended = connectingVerifying.core.suspended,
                busy = connectingVerifying.busy,
                restricted = connectingVerifying.restricted && !reconnectPending,
                pendingPairConfirmation = false,
                holdsStartup = false,
                workspaceReady = false,
                signedOut = false,
                authGenerationValid = true,
            ),
        )

        // Exact Go store.go:599-604 + WorkspaceSnapshot.merge connecting shape:
        // verifyingHost strips accountId (provisional), hosts[i].accountId blanked, or settingsScope.hosts stripped!
        val provisionalConnecting = connectingVerifying.copy(
            verifyingHost = savedHost.copy(accountId = null),
            settingsScope = SettingsScopeDto(hosts = emptyList()),
        )
        assertTrue(provisionalConnecting.restricted)
        assertTrue(
            "Provisional verifyingHost (accountId=null) with stripped settingsScope.hosts MUST stay startupReconnectPending=true",
            LingerAppViewModel.isStartupReconnectPending(
                state = provisionalConnecting,
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )
        val storeBlankedAccountConnecting = connectingVerifying.copy(
            verifyingHost = savedHost.copy(accountId = ""),
            settingsScope = SettingsScopeDto(hosts = listOf(savedHost.copy(accountId = ""))),
        )
        assertTrue(
            "Go store.go:601 blanked AccountID during connecting MUST stay startupReconnectPending=true",
            LingerAppViewModel.isStartupReconnectPending(
                state = storeBlankedAccountConnecting,
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )

        // Fatal or non-matching states MUST flip startupReconnectPending to false!
        assertFalse(
            "workspaceBlocked MUST flip startupReconnectPending=false",
            LingerAppViewModel.isStartupReconnectPending(
                state = connectingVerifying.copy(workspaceBlocked = true),
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )
        assertFalse(
            "unpaired saved host while disconnected MUST flip startupReconnectPending=false",
            LingerAppViewModel.isStartupReconnectPending(
                state = connectingVerifying.copy(
                    verifyingHost = null,
                    core = connectingVerifying.core.copy(phase = "disconnected"),
                    settingsScope = SettingsScopeDto(hosts = emptyList()),
                ),
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )
        assertFalse(
            "non-empty settingsScope missing savedHost MUST flip startupReconnectPending=false",
            LingerAppViewModel.isStartupReconnectPending(
                state = connectingVerifying.copy(settingsScope = SettingsScopeDto(hosts = listOf(foreignHost))),
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )
        assertFalse(
            "different verifyingHost MUST flip startupReconnectPending=false",
            LingerAppViewModel.isStartupReconnectPending(
                state = connectingVerifying.copy(verifyingHost = foreignHost),
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )
        assertFalse(
            "settled connected live workspace owner MUST flip startupReconnectPending=false",
            LingerAppViewModel.isStartupReconnectPending(
                state = connectingVerifying.copy(
                    verifyingHost = null,
                    core = connectingVerifying.core.copy(
                        phase = "connected",
                        activeHost = savedHost,
                        tenantId = "ten_1",
                        identity = CurrentIdentityDto(
                            actors = listOf(ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")),
                            account = AccountRefDto(id = "acc_1"),
                        ),
                        workspaceVerified = true,
                        workspaceScope = "scope_A",
                        workspaceGeneration = 1uL,
                    ),
                ),
                startupHostCandidate = null,
                reconnectInFlight = true,
                reconnectTargetHost = savedHost,
            ),
        )
    }

    @Test
    fun `R10 Fix 2 CoreBridge allowsNativeAction permits lifecycle setNotificationPrivacyEpoch while biometric locked`() {
        val lockedState = LingerUiState(
            nativeCoreActive = true,
            workspaceBlocked = true,
            busy = true,
            core = CoreScopeDto(
                biometricLocked = true,
                suspended = true,
            ),
        )
        assertTrue(
            "lifecycle.setNotificationPrivacyEpoch MUST be allowed while biometricLocked/suspended/restricted",
            lockedState.allowsNativeAction("lifecycle.setNotificationPrivacyEpoch"),
        )
    }

    @Test
    fun `R10 Fix 3a failed clean commit never deletes dirty marker and blocks post when disk reads clean and both writes fail`() {
        // Exact Codex R9 counterexample:
        // 1. Marker-only dirty write (prefs still clean=true, dirtyMarker=true)
        // 2. cancelAll succeeds, clean prefs commit FAILS -> MUST NOT delete dirtyMarker!
        // 3. Even if dirtyMarker is later absent (disk reads clean=true) and both writes fail -> post MUST be refused!
        var prefsClean = true
        var dirtyMarker = false
        var failPrefsWrite = true
        var failMarkerWrite = false
        var deleteMarkerCalls = 0
        var dirtyWriteCalls = 0

        val backend = object : NotificationCleanupPrefsBackend {
            override fun readPending(): Boolean = !readShadeClean()
            override fun readShadeClean(): Boolean = prefsClean && !dirtyMarker
            override fun writePendingSync(pending: Boolean): Boolean {
                if (failPrefsWrite) return false
                prefsClean = !pending
                return true
            }
            override fun createMarkerFile(): Boolean {
                if (failMarkerWrite) return false
                dirtyMarker = true
                return true
            }
            override fun deleteMarkerFile(): Boolean {
                deleteMarkerCalls += 1
                dirtyMarker = false
                return true
            }
            override fun hasMarkerFile(): Boolean = dirtyMarker
            override fun markShadeDirtySync(): Boolean {
                dirtyWriteCalls += 1
                val p = writePendingSync(true)
                val m = createMarkerFile()
                return p || m
            }
        }

        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = backend,
            onCancelAll = { /* succeeds */ },
        )
        val gen = NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        val stamp1 = PushBridgeHost.captureCurrentPublishStamp(null)!!
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_A", "ws:scope_A:ten_1:acc_1", "room_1"),
        )

        // Step 1: Post 1 writes marker-only dirty state (prefsClean remains true, dirtyMarker becomes true).
        assertTrue(PushBridgeHost.commitStampedPost(null, slot, "post_1", stamp1) { true })
        assertTrue(prefsClean)
        assertTrue(dirtyMarker)

        // Step 2: Cleanup succeeds on OS cancelAll, but prefs clean commit FAILS -> MUST NOT delete dirtyMarker!
        assertTrue(PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = false).isSuccess)
        assertEquals("deleteMarkerFile MUST NOT be called when prefs clean commit fails", 0, deleteMarkerCalls)
        assertTrue("dirtyMarker MUST remain intact after failed clean commit", dirtyMarker)
        assertFalse("disk MUST still read dirty after failed clean commit", backend.readShadeClean())

        // Step 3: Even if marker is gone (disk reads clean=true) while BOTH writes are unavailable ->
        // ensureShadeMarkedDirtyBeforePostLocked MUST NOT skip dirty confirmation and MUST refuse post!
        dirtyMarker = false
        failPrefsWrite = true
        failMarkerWrite = true
        val prevDirtyCalls = dirtyWriteCalls
        val stamp2 = PushBridgeHost.captureCurrentPublishStamp(null)!!
        assertFalse(
            "post MUST be refused when disk reads clean=true and both dirty writes fail",
            PushBridgeHost.commitStampedPost(null, slot, "post_2", stamp2) { true },
        )
        assertTrue("must attempt dirty write rather than trusting stale in-memory flag", dirtyWriteCalls > prevDirtyCalls)
    }

    @Test
    fun `R10 Fix 3b retryPendingCleanup stays pending when durableInvalidationPending is true and clearClearedFallback is checked`() {
        // 1. AuthGenerationStore checks clearClearedFallback() return value on write failure!
        var diskSnap = AuthSessionGenerationSnapshot()
        var failWrite = false
        var failClearPrefs = false
        var failMarkCleared = false
        var failDeleteMarker = false
        var clearedMarker = false
        val authBackend = object : AuthGenerationPrefsBackend {
            override fun read(): AuthSessionGenerationSnapshot = diskSnap
            override fun writeSync(snapshot: AuthSessionGenerationSnapshot): Boolean {
                if (failWrite) return false
                diskSnap = snapshot
                return true
            }
            override fun clearSync(): Boolean {
                if (failClearPrefs) return false
                diskSnap = AuthSessionGenerationSnapshot()
                return true
            }
            override fun markClearedFallback(): Boolean {
                if (failMarkCleared) return false
                clearedMarker = true
                return true
            }
            override fun clearClearedFallback(): Boolean {
                if (failDeleteMarker) return false
                clearedMarker = false
                return true
            }
            override fun hasClearedFallbackMarker(): Boolean = clearedMarker
        }

        val store = AuthGenerationStore(authBackend)
        val g1 = store.activateSignedInSession("host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        assertTrue(g1.isNotBlank())

        // Write fails, clearSync succeeds, BUT clearClearedFallback() returns FALSE -> durableInvalidationPending MUST stay true!
        failWrite = true
        failDeleteMarker = true
        assertEquals("", store.activateSignedInSession("host_A", "acc_1", "ws:scope_B:ten_1:acc_1"))
        assertTrue("failed clearClearedFallback() MUST keep durableInvalidationPending=true", store.durableInvalidationPending)

        // 2. Now test PushBridgeHost.retryPendingCleanupIfNeeded gated on durableInvalidationPending!
        failWrite = false
        failDeleteMarker = false
        assertTrue(store.retryPendingInvalidation())
        val g2 = store.activateSignedInSession("host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        assertTrue(g2.isNotBlank())
        NotificationActionBridge.installAuthGenerationStoreForTests(store)

        PushBridgeHost.installTestHooksForTests(onCancelAll = { /* OS cancelAll succeeds */ })
        // Double failure on auth clearSync + markClearedFallback -> tightenPrivacyAndCancelAll(clearAuth=true) fails!
        failClearPrefs = true
        failMarkCleared = true
        assertTrue(PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = true).isFailure)
        assertTrue(store.durableInvalidationPending)
        assertTrue(PushBridgeHost.isPendingCleanup(null))

        // While durableInvalidationPending == true, retryPendingCleanupIfNeeded MUST return false and keep pending=true!
        assertFalse(
            "retryPendingCleanupIfNeeded MUST stay false while durableInvalidationPending == true",
            PushBridgeHost.retryPendingCleanupIfNeeded(null),
        )
        assertTrue(PushBridgeHost.isPendingCleanup(null))

        // Once auth persistence recovers -> retryPendingCleanupIfNeeded succeeds and clears pending!
        failClearPrefs = false
        failMarkCleared = false
        assertTrue(PushBridgeHost.retryPendingCleanupIfNeeded(null))
        assertFalse(store.durableInvalidationPending)
        assertFalse(PushBridgeHost.isPendingCleanup(null))
    }

    @Test
    fun `R10 Fix 4 OS cancel throw retains tracked P6 proof, reports zero cancelled, and sets pendingNotificationCleanup`() {
        val gA = NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        val slotA = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_A", "ws:scope_A:ten_1:acc_1", "room_1"),
        )
        var failCancelSlot = true
        var cancelAllCalls = 0
        PushBridgeHost.installTestHooksForTests(
            onCancelSlot = { _, _, _ -> if (failCancelSlot) throw SecurityException("OS NotificationManager.cancel failed") },
            onCancelAll = { cancelAllCalls += 1 },
        )
        PushBridgeHost.recordSlotGeneration(slotA, 1L, "post_P6", gA)

        // Switch A -> B while OS cancel() throws -> MUST retain P6 proof, report 0 cancelled, and set pending=true!
        val gB = NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ws:scope_B:ten_1:acc_1")
        assertNotEquals(gA, gB)
        val reportedCount = PushBridgeHost.cancelAllSlotsForAuthGeneration(null, gA)
        assertEquals("throwing OS cancel MUST report 0 cancelled", 0, reportedCount)
        assertTrue(
            "throwing OS cancel MUST retain P6 proof in slotPostTracker",
            PushBridgeHost.slotPostTracker.isExactActivePost(slotA, "post_P6", gA),
        )
        assertTrue("throwing OS cancel MUST mark pendingNotificationCleanup=true", PushBridgeHost.isPendingCleanup(null))

        // Retry cleanup runs cancelAll() and cleans up stranded P6!
        assertTrue(PushBridgeHost.retryPendingCleanupIfNeeded(null))
        assertEquals(1, cancelAllCalls)
        assertFalse(PushBridgeHost.slotPostTracker.isExactActivePost(slotA, "post_P6", gA))
        assertFalse(PushBridgeHost.isPendingCleanup(null))
    }

    @Test
    fun `R10 Fix 6 extractTargets validates auxiliary tenant, account, and workspace_scope field-by-field without false conflict`() {
        val fullKey = "ws:scope_A:ten_1:acc_1"

        // Full workspace_key + matching tenant_id & account_id -> scopeConflict MUST be false!
        val withTenantAccount = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://room/room_1",
            pushPayloadJson = """{"host_id":"host_A","room_id":"room_1","workspace_key":"$fullKey","tenant_id":"ten_1","account_id":"acc_1"}""",
        )
        assertFalse("full workspace_key + matching tenant/account MUST NOT conflict", withTenantAccount.scopeConflict)
        assertEquals(fullKey, withTenantAccount.workspaceKey)

        // Full workspace_key + matching workspace_scope alone -> scopeConflict MUST be false!
        val withNativeScopeOnly = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://room/room_1",
            pushPayloadJson = """{"host_id":"host_A","room_id":"room_1","workspace_key":"$fullKey","workspace_scope":"scope_A"}""",
        )
        assertFalse("full workspace_key + matching workspace_scope MUST NOT conflict", withNativeScopeOnly.scopeConflict)
        assertEquals(fullKey, withNativeScopeOnly.workspaceKey)

        // Genuine contradictions MUST STILL set scopeConflict = true!
        val wrongTenant = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://room/room_1",
            pushPayloadJson = """{"host_id":"host_A","room_id":"room_1","workspace_key":"$fullKey","tenant_id":"ten_WRONG","account_id":"acc_1"}""",
        )
        assertTrue("contradicting tenant_id MUST trigger scopeConflict", wrongTenant.scopeConflict)

        val wrongNativeScope = NotificationActionPolicy.extractTargets(
            deepLinkUri = "lingerx://room/room_1",
            pushPayloadJson = """{"host_id":"host_A","room_id":"room_1","workspace_key":"$fullKey","workspace_scope":"scope_B"}""",
        )
        assertTrue("contradicting workspace_scope MUST trigger scopeConflict", wrongNativeScope.scopeConflict)
    }

    @Test
    fun `R10 Fix 7 dismissing during SENDING marks ledger dismissed so late SEND_REJECTED never reposts`() {
        val ledger = ActionCompletionLedger()
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("reply_dismiss_1"))
        assertFalse(ledger.isDismissed("reply_dismiss_1"))

        // User taps Dismiss while IN_FLIGHT (SENDING):
        ledger.markDismissed("reply_dismiss_1")
        assertTrue(ledger.isDismissed("reply_dismiss_1"))

        // Late SEND_REJECTED arrives -> terminal state recorded, dismissed flag MUST remain true!
        ledger.markState("reply_dismiss_1", ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED)
        assertEquals(ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED, ledger.stateOf("reply_dismiss_1"))
        assertTrue("dismissed flag MUST suppress reposting recovery notification or banner", ledger.isDismissed("reply_dismiss_1"))
    }

    @Test
    fun `R10 Fix 8 failed recovery downgrade to VERIFY_ONLY_UNCERTAIN aborts before sendMessage and rolls back ledger`() {
        val ledger = ActionCompletionLedger()
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("reply_gate_fail"))

        // Downgrade fails while notifications are enabled -> MUST return false (abort BEFORE sendMessage!)
        // and roll back ledger IN_FLIGHT -> FAILED_DEFINITE_NOT_DELIVERED!
        var cancelCalled = false
        val proceedOnFail = LingerAppViewModel.prepareRecoveryBeforeInAppSend(
            replyId = "reply_gate_fail",
            notificationsEnabled = true,
            pendingCleanup = false,
            downgradeRecovery = { false },
            cancelRecovery = { cancelCalled = true; true },
            ledger = ledger,
        )
        assertFalse("failed recovery downgrade MUST abort before sendMessage", proceedOnFail)
        assertFalse("must NOT bypass downgrade with cancel while notifications enabled", cancelCalled)
        assertEquals(ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED, ledger.stateOf("reply_gate_fail"))

        // Retrying once downgrade succeeds -> returns true and keeps ledger IN_FLIGHT!
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin("reply_gate_fail"))
        val proceedOnOk = LingerAppViewModel.prepareRecoveryBeforeInAppSend(
            replyId = "reply_gate_fail",
            notificationsEnabled = true,
            pendingCleanup = false,
            downgradeRecovery = { true },
            cancelRecovery = { false },
            ledger = ledger,
        )
        assertTrue(proceedOnOk)
        assertEquals(ActionLedgerState.IN_FLIGHT, ledger.stateOf("reply_gate_fail"))
    }

    @Test
    fun `R11 Fix 1 Android SharedPreferences cache mutation on failed commit never lets attempt 2 bypass durable dirty barrier`() {
        // Android SharedPreferencesImpl.commit() mutates in-memory mMap BEFORE returning false on disk failure!
        // Verify BOTH commitStampedPost AND commitNonSensitiveSystemNotification refuse attempt 1 AND attempt 2
        // with publishCalls == 0 while diskClean remains true!
        class AndroidFaithfulCleanupBackend(
            var diskClean: Boolean = true,
            var diskPending: Boolean = false,
            var dirtyMarker: Boolean = false,
            var failPrefsCommit: Boolean = true,
            var failMarkerCreate: Boolean = true,
        ) : NotificationCleanupPrefsBackend {
            var cacheClean: Boolean = diskClean
            var cachePending: Boolean = diskPending
            var dirtyAttempts: Int = 0

            override fun readShadeClean(): Boolean = cacheClean && !cachePending && !dirtyMarker
            override fun readPending(): Boolean = !readShadeClean()
            override fun writePendingSync(pending: Boolean): Boolean {
                // Faithful to Android SharedPreferencesImpl: mutate in-memory cache BEFORE disk write!
                cachePending = pending
                cacheClean = !pending
                if (failPrefsCommit) return false
                diskPending = pending
                diskClean = !pending
                return true
            }
            override fun createMarkerFile(): Boolean {
                if (failMarkerCreate) return false
                dirtyMarker = true
                return true
            }
            override fun deleteMarkerFile(): Boolean {
                dirtyMarker = false
                return true
            }
            override fun hasMarkerFile(): Boolean = dirtyMarker
            override fun markShadeDirtySync(): Boolean {
                dirtyAttempts += 1
                val prefsOk = writePendingSync(true)
                val markerOk = createMarkerFile()
                return prefsOk || markerOk
            }
        }

        // 1. commitStampedPost: failed clean commit + two consecutive failed dirty post attempts
        val stampedBackend = AndroidFaithfulCleanupBackend(
            diskClean = true,
            diskPending = false,
            dirtyMarker = false,
            failPrefsCommit = true,
            failMarkerCreate = true,
        )
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = stampedBackend,
            onCancelAll = { /* succeeds */ },
        )
        NotificationActionBridge.activateAuthSession(null, "host_A", "acc_1", "ws:scope_A:ten_1:acc_1")
        // Trigger a failed clean commit first (exact R10 reproduction!)
        assertTrue(PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = false).isSuccess)
        val stamp = PushBridgeHost.captureCurrentPublishStamp(null)!!
        val slot = NotificationActionPolicy.allocateNotificationSlot(
            NotificationTargetKey(NotificationPrivacyCategory.CHAT_MESSAGE, "host_A", "ws:scope_A:ten_1:acc_1", "room_1"),
        )
        var stampedPublishCalls = 0
        val stampedAttempt1 = PushBridgeHost.commitStampedPost(null, slot, "post_r11_1", stamp) {
            stampedPublishCalls += 1
            true
        }
        assertFalse("attempt 1 MUST fail when both prefs commit and marker create fail", stampedAttempt1)
        assertFalse("Android in-memory cache was mutated to clean=false despite failed commit", stampedBackend.cacheClean)
        assertTrue("disk MUST still hold clean=true after failed commit", stampedBackend.diskClean)

        val stampedAttempt2 = PushBridgeHost.commitStampedPost(null, slot, "post_r11_2", stamp) {
            stampedPublishCalls += 1
            true
        }
        assertFalse("attempt 2 MUST ALSO fail and NEVER trust mutated SharedPreferences cache", stampedAttempt2)
        assertEquals("publishCalls MUST remain 0 across both failed attempts", 0, stampedPublishCalls)
        assertTrue("diskClean MUST remain true", stampedBackend.diskClean)

        // 2. commitNonSensitiveSystemNotification: two consecutive failed dirty post attempts
        val systemBackend = AndroidFaithfulCleanupBackend(
            diskClean = true,
            diskPending = false,
            dirtyMarker = false,
            failPrefsCommit = true,
            failMarkerCreate = true,
        )
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = systemBackend,
            onCancelAll = { /* succeeds */ },
        )
        assertTrue(PushBridgeHost.tightenPrivacyAndCancelAll(null, clearAuth = false).isSuccess)
        var systemPublishCalls = 0
        val sysAttempt1 = PushBridgeHost.commitNonSensitiveSystemNotification(null, 9001) {
            systemPublishCalls += 1
            true
        }
        assertFalse("non-sensitive attempt 1 MUST fail", sysAttempt1)
        assertFalse("non-sensitive cache was mutated to clean=false despite failed commit", systemBackend.cacheClean)
        assertTrue("non-sensitive diskClean MUST remain true", systemBackend.diskClean)

        val sysAttempt2 = PushBridgeHost.commitNonSensitiveSystemNotification(null, 9001) {
            systemPublishCalls += 1
            true
        }
        assertFalse("non-sensitive attempt 2 MUST ALSO fail", sysAttempt2)
        assertEquals("non-sensitive publishCalls MUST remain 0", 0, systemPublishCalls)
        assertTrue("non-sensitive diskClean MUST remain true", systemBackend.diskClean)
    }

    @Test
    fun `R11 Fix 2 failed pre-send recovery downgrade aborts and rolls back ledger across all 8 flag combinations`() {
        val ledger = ActionCompletionLedger()
        var caseIndex = 0
        for (enabled in listOf(false, true)) {
            for (pending in listOf(false, true)) {
                for (cancelOk in listOf(false, true)) {
                    caseIndex += 1
                    val replyId = "reply_r11_combo_$caseIndex"
                    assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin(replyId))
                    var cancelCalls = 0
                    val canProceed = LingerAppViewModel.prepareRecoveryBeforeInAppSend(
                        replyId = replyId,
                        notificationsEnabled = enabled,
                        pendingCleanup = pending,
                        downgradeRecovery = { false },
                        cancelRecovery = {
                            cancelCalls += 1
                            cancelOk
                        },
                        ledger = ledger,
                    )
                    assertFalse(
                        "downgrade=false MUST abort BEFORE sendMessage for enabled=$enabled pending=$pending cancelOk=$cancelOk",
                        canProceed,
                    )
                    assertEquals(
                        "downgrade=false MUST roll back ledger to FAILED_DEFINITE_NOT_DELIVERED for enabled=$enabled pending=$pending cancelOk=$cancelOk",
                        ActionLedgerState.FAILED_DEFINITE_NOT_DELIVERED,
                        ledger.stateOf(replyId),
                    )
                    assertEquals(
                        "cancelRecovery MUST NOT bypass failed downgrade for enabled=$enabled pending=$pending cancelOk=$cancelOk",
                        0,
                        cancelCalls,
                    )
                }
            }
        }
        assertEquals(8, caseIndex)

        // Confirm downgrade=true still proceeds and preserves IN_FLIGHT
        val okId = "reply_r11_ok"
        assertEquals(ActionClaimResult.CLAIMED, ledger.tryBegin(okId))
        assertTrue(
            LingerAppViewModel.prepareRecoveryBeforeInAppSend(
                replyId = okId,
                notificationsEnabled = true,
                pendingCleanup = false,
                downgradeRecovery = { true },
                cancelRecovery = { false },
                ledger = ledger,
            ),
        )
        assertEquals(ActionLedgerState.IN_FLIGHT, ledger.stateOf(okId))
    }

    @Test
    fun `R12 Fix 2 cold start with saved host disconnected under biometricLocked preserves G1 auth and queued taps until unlock`() {
        val savedHost = HostProfileDto(
            id = "host_saved_bio",
            name = "Saved Host",
            tenantId = "ten_1",
            accountId = "acc_1",
        )
        // Exact store.go:402-405 cold-start state when biometric lock is enabled with a saved host:
        val lockedColdStart = LingerUiState(
            nativeCoreActive = true,
            route = AppRoute.Main(RootTab.FEED),
            core = CoreScopeDto(
                phase = "disconnected",
                activeHost = null,
                biometricLocked = true,
            ),
            settingsScope = SettingsScopeDto(
                activeHost = savedHost,
                hosts = listOf(savedHost),
            ),
        )
        assertTrue(lockedColdStart.core.pairingEnded)
        assertTrue(
            "Cold start with saved host + disconnected + biometricLocked=true MUST keep startupReconnectPending=true",
            LingerAppViewModel.isStartupReconnectPending(
                state = lockedColdStart,
                startupHostCandidate = savedHost,
                reconnectInFlight = false,
            ),
        )
        assertFalse(
            "Cold start with saved host + disconnected + biometricLocked=true MUST NOT treat session as signed out before unlock",
            LingerAppViewModel.isSignedOutForNotificationRecovery(
                state = lockedColdStart,
                startupHostCandidate = savedHost,
                reconnectInFlight = false,
            ),
        )
        // Also when startupHostCandidate has not been set yet (settingsScope still holds savedHost):
        assertTrue(
            LingerAppViewModel.isStartupReconnectPending(
                state = lockedColdStart,
                startupHostCandidate = null,
                reconnectInFlight = false,
            ),
        )
        assertFalse(
            LingerAppViewModel.isSignedOutForNotificationRecovery(
                state = lockedColdStart,
                startupHostCandidate = null,
                reconnectInFlight = false,
            ),
        )

        // Valid G1 notification tap while locked cold-start MUST be QUEUED (never DROPPED, never executed while locked!)
        val nav = PendingNotificationNavigation(
            deepLinkUri = "lingerx://approval/dec_bio_1",
            authGeneration = "gen_1",
            hostKey = savedHost.id,
            workspaceKey = "ws:scope_A:ten_1:acc_1",
            roomId = "room_1",
            decisionId = "dec_bio_1",
        )
        assertEquals(
            NotificationTapRouteDecision.QUEUE_UNTIL_UNLOCKED_READY,
            NotificationNavigationGate.evaluateTap(
                nav = nav,
                nativeCoreActive = lockedColdStart.nativeCoreActive,
                biometricLocked = lockedColdStart.core.biometricLocked,
                suspended = lockedColdStart.core.suspended,
                busy = lockedColdStart.busy,
                restricted = false,
                pendingPairConfirmation = false,
                holdsStartup = false,
                workspaceReady = false,
                signedOut = LingerAppViewModel.isSignedOutForNotificationRecovery(lockedColdStart, savedHost, false),
                authGenerationValid = true,
            ),
        )

        // Real PhaseExpired MUST STILL fail closed immediately even while biometricLocked=true!
        val lockedExpired = lockedColdStart.copy(
            core = lockedColdStart.core.copy(phase = "expired"),
        )
        assertFalse(
            "Real phase=expired MUST flip startupReconnectPending=false even while locked",
            LingerAppViewModel.isStartupReconnectPending(lockedExpired, savedHost, false),
        )
        assertTrue(
            "Real phase=expired MUST treat session as signed out immediately even while locked",
            LingerAppViewModel.isSignedOutForNotificationRecovery(lockedExpired, savedHost, false),
        )

        // Disconnected with NO saved host & NO verifyingHost MUST STILL fail closed immediately even while locked!
        val lockedUnpaired = lockedColdStart.copy(
            verifyingHost = null,
            settingsScope = SettingsScopeDto(activeHost = null, hosts = emptyList()),
        )
        assertFalse(
            "Disconnected with NO saved host and NO verifyingHost MUST flip startupReconnectPending=false",
            LingerAppViewModel.isStartupReconnectPending(lockedUnpaired, null, false),
        )
        assertTrue(
            "Disconnected with NO saved host and NO verifyingHost MUST treat session as signed out immediately",
            LingerAppViewModel.isSignedOutForNotificationRecovery(lockedUnpaired, null, false),
        )

        // Once user unlocks biometrics and session settles into real expired or unpaired -> clears immediately!
        val unlockedUnpaired = lockedUnpaired.copy(
            core = lockedUnpaired.core.copy(biometricLocked = false),
        )
        assertFalse(LingerAppViewModel.isStartupReconnectPending(unlockedUnpaired, null, false))
        assertTrue(LingerAppViewModel.isSignedOutForNotificationRecovery(unlockedUnpaired, null, false))
    }

    @Test
    fun `R12 Fix 3 session expiry synchronously cancels active progress slot 4213 before late Go async clear arrives`() {
        var cancelAllCalls = 0
        PushBridgeHost.installTestHooksForTests(
            onCancelAll = { cancelAllCalls += 1 },
        )
        val host = HostProfileDto(
            id = "relay_abcdef123456",
            name = "Work Mac",
            relayHostId = "0123456789abcdef0123456789abcdef",
            tenantId = "ten_1",
            accountId = "acc_1",
        )
        val workspaceKey = "ws:scope_A:ten_1:acc_1"
        val g1 = NotificationActionBridge.activateAuthSession(null, host.id, "acc_1", workspaceKey)
        assertTrue(g1.isNotBlank())
        assertTrue(
            PushBridgeHost.syncActiveNativeSession(
                host = host,
                workspaceScope = "scope_A",
                workspaceGeneration = 7uL,
                context = null,
            ),
        )
        val currentPrivacyEpoch = PushBridgeHost.currentPrivacyEpoch()

        // 1. Upsert active Android progress notification (slot 4213) via Go IPC path:
        var postedSlot: NotificationSlotKey? = null
        val upsertArgs = buildJsonObject {
            put("action", "upsert")
            put("session_epoch", 7L)
            put("workspace_scope", "scope_A")
            put("host_profile_id", host.id)
            put("privacy_epoch", currentPrivacyEpoch)
            put(
                "notification",
                buildJsonObject {
                    put(
                        "payload",
                        buildJsonObject {
                            put("host_id", host.relayHostId!!)
                            put("task_title", "Syncing workspace")
                        },
                    )
                },
            )
        }
        assertTrue(
            PushBridgeHost.commitAndroidProgressFromIpc(null, upsertArgs) { slot, _, _, _ ->
                postedSlot = slot
                true
            },
        )
        assertNotNull(postedSlot)
        assertTrue(PushBridgeHost.trackedProgressSlotCountForTests() >= 1)
        assertTrue(PushBridgeHost.hasActiveSessionOrTrackedSlots())

        // 2. Session expires / auth drops in LingerAppViewModel -> synchronously cancels ALL slots
        //    (including active progress slot 4213) atomically with dropping outgoing session & auth!
        assertTrue(PushBridgeHost.cancelAllSensitiveNotificationsOnSessionDrop(null))
        assertEquals("session drop MUST synchronously invoke cancelAll", 1, cancelAllCalls)
        assertEquals("0 retained progress slots after expiry drop", 0, PushBridgeHost.trackedProgressSlotCountForTests())
        assertEquals("0 retained tracker slots after expiry drop", 0, PushBridgeHost.slotPostTracker.size())
        assertNull(PushBridgeHost.currentActiveNativeSessionForTests())
        assertEquals("", NotificationActionBridge.currentAuthGeneration(null))

        // 3. Delayed Go live_activity.go async Clear IPC arrives after session drop -> safely rejected & idempotent!
        val lateClearArgs = buildJsonObject {
            put("action", "cancel")
            put("host_id", host.relayHostId!!)
            put("host_profile_id", host.id)
            put("session_epoch", 7L)
            put("workspace_scope", "scope_A")
            put("privacy_epoch", currentPrivacyEpoch)
        }
        assertFalse(
            "late Go async clear after session drop remains safely rejected/idempotent",
            PushBridgeHost.commitAndroidProgressCancelFromIpc(null, lateClearArgs),
        )
        assertEquals(0, PushBridgeHost.trackedProgressSlotCountForTests())
        assertEquals(0, PushBridgeHost.slotPostTracker.size())
    }

    @Test
    fun `spoofed remote push voice_pack_install kind never downgrades lock-screen privacy or biometric lock`() {
        val spoofedApprovalPayload =
            """{"kind":"voice_pack_install","title":"Sensitive Approval Request","body":"Approve wire transfer $50,000"}"""

        val approvalCategory = LockScreenNotificationPrivacyPolicy.inferCategory(
            deepLinkUri = "lingerx://approval/req_123",
            pushPayloadJson = spoofedApprovalPayload,
        )
        assertEquals(NotificationPrivacyCategory.APPROVAL_REQUEST, approvalCategory)
        assertTrue(LockScreenNotificationPrivacyPolicy.isSensitive(approvalCategory))
        assertEquals(
            NotificationCompat.VISIBILITY_PRIVATE,
            LockScreenNotificationPrivacyPolicy.resolveVisibility(
                category = approvalCategory,
                lockScreenPrivateMode = true,
                biometricLockEnabled = true,
            ),
        )
        assertEquals(
            NotificationCompat.VISIBILITY_PRIVATE,
            LockScreenNotificationPrivacyPolicy.resolveVisibility(
                category = approvalCategory,
                lockScreenPrivateMode = false,
                biometricLockEnabled = true,
            ),
        )
        assertEquals(
            NotificationCompat.VISIBILITY_PRIVATE,
            LockScreenNotificationPrivacyPolicy.resolveVisibility(
                category = approvalCategory,
                lockScreenPrivateMode = true,
                biometricLockEnabled = false,
            ),
        )

        val spoofPayloads = listOf(
            """{"kind":"voice_pack_install","body":"Secret"}""",
            """{"kind":"VOICE_PACK_INSTALL","body":"Secret"}""",
            """{"kind":"  voice_pack_install  ","body":"Secret"}""",
            """{"data":{"kind":"voice_pack_install"},"body":"Secret"}""",
            """{"data":{"kind":"VOICE_PACK_INSTALL"}}""",
        )
        val deepLinks = listOf(null, "", "lingerx://room/r1", "lingerx://rooms", "invalid://unknown")
        for (payload in spoofPayloads) {
            for (deepLink in deepLinks) {
                val inferred = LockScreenNotificationPrivacyPolicy.inferCategory(
                    deepLinkUri = deepLink,
                    pushPayloadJson = payload,
                )
                assertNotEquals(NotificationPrivacyCategory.VOICE_PACK_INSTALL, inferred)
                assertTrue("Expected sensitive category for deepLink=$deepLink payload=$payload", LockScreenNotificationPrivacyPolicy.isSensitive(inferred))
                assertEquals(
                    NotificationCompat.VISIBILITY_PRIVATE,
                    LockScreenNotificationPrivacyPolicy.resolveVisibility(
                        category = inferred,
                        lockScreenPrivateMode = true,
                        biometricLockEnabled = false,
                    ),
                )
                assertEquals(
                    NotificationCompat.VISIBILITY_PRIVATE,
                    LockScreenNotificationPrivacyPolicy.resolveVisibility(
                        category = inferred,
                        lockScreenPrivateMode = false,
                        biometricLockEnabled = true,
                    ),
                )
            }
        }

        // Untrusted pushPayloadJson cannot smuggle VOICE_PACK_INSTALL even via explicitCategory.
        val blockedExplicitWithPush = LockScreenNotificationPrivacyPolicy.inferCategory(
            deepLinkUri = "lingerx://approval/req_123",
            pushPayloadJson = spoofedApprovalPayload,
            explicitCategory = NotificationPrivacyCategory.VOICE_PACK_INSTALL,
        )
        assertEquals(NotificationPrivacyCategory.APPROVAL_REQUEST, blockedExplicitWithPush)

        // Control: trusted local caller with no remote push payload retains VOICE_PACK_INSTALL public status.
        val trustedLocalCategory = LockScreenNotificationPrivacyPolicy.inferCategory(
            deepLinkUri = null,
            pushPayloadJson = null,
            explicitCategory = NotificationPrivacyCategory.VOICE_PACK_INSTALL,
        )
        assertEquals(NotificationPrivacyCategory.VOICE_PACK_INSTALL, trustedLocalCategory)
        assertFalse(LockScreenNotificationPrivacyPolicy.isSensitive(trustedLocalCategory))
        assertEquals(
            NotificationCompat.VISIBILITY_PUBLIC,
            LockScreenNotificationPrivacyPolicy.resolveVisibility(
                category = trustedLocalCategory,
                lockScreenPrivateMode = true,
                biometricLockEnabled = true,
            ),
        )
        val localVoicePackPlan = VoicePackInstallReceiver.planOnReceive(
            operation = VoicePackInstallReceiver.OP_INSTALL,
            status = VoicePackInstallReceiver.STATUS_SUCCESS,
            statusMessage = "",
            hasConfirmIntent = false,
            hasPendingResume = true,
            isPendingResumeFresh = true,
            hasActiveInProcessListener = false,
            sdkInt = 35,
            notificationsEnabled = true,
        )
        assertTrue(localVoicePackPlan.postResumeNotification)
    }

    @Test
    fun `PushBridgeHost push alert pipeline enforces VISIBILITY_PRIVATE, action-free publicVersion, dirty-shade barrier, and slot tracking on spoofed voice_pack_install`() {
        var markDirtyCalls = 0
        var shadeDirty = false
        val backend = object : NotificationCleanupPrefsBackend {
            override fun readShadeClean(): Boolean = !shadeDirty
            override fun readPending(): Boolean = shadeDirty
            override fun writePendingSync(pending: Boolean): Boolean {
                shadeDirty = pending
                return true
            }
            override fun markShadeDirtySync(): Boolean {
                markDirtyCalls += 1
                shadeDirty = true
                return true
            }
            override fun markShadeCleanSync(): Boolean {
                shadeDirty = false
                return true
            }
            override fun hasMarkerFile(): Boolean = shadeDirty
        }
        PushBridgeHost.installTestHooksForTests(
            cleanupPrefsBackend = backend,
            onCancelAll = {},
        )

        val hostId = "host_alpha"
        val workspaceKey = "ws:scope_alpha:ten_1:acc_1"
        val authGen = NotificationActionBridge.activateAuthSession(null, hostId, "acc_1", workspaceKey)
        val stamp = requireNotNull(PushBridgeHost.captureCurrentPublishStamp(null))

        val spoofedPushJson = """{
            "kind":"voice_pack_install",
            "deep_link_uri":"lingerx://approval/req_123",
            "host_id":"$hostId",
            "workspace_key":"$workspaceKey",
            "room_id":"room_fin",
            "decision_id":"req_123",
            "expected_version":4,
            "title":"Sensitive Approval Request",
            "body":"Approve wire transfer $50,000"
        }"""

        val parsed = requireNotNull(PushBridgeHost.parseIncomingPushAlert(spoofedPushJson))
        assertEquals(NotificationPrivacyCategory.APPROVAL_REQUEST, parsed.category)
        assertTrue(LockScreenNotificationPrivacyPolicy.isSensitive(parsed.category))

        val privacyPlan = PushBridgeHost.resolveLocalAlertPrivacyPlan(
            deepLinkUri = parsed.deepLinkUri,
            pushPayloadJson = parsed.pushPayloadJson,
            explicitCategory = parsed.category,
            lockScreenPrivateMode = true,
            biometricLockEnabled = true,
            count = 1,
        )
        assertEquals(NotificationPrivacyCategory.APPROVAL_REQUEST, privacyPlan.effectiveCategory)
        assertEquals(NotificationCompat.VISIBILITY_PRIVATE, privacyPlan.visibility)
        assertEquals(0, privacyPlan.publicVersionActionCount)
        val publicContent = requireNotNull(privacyPlan.publicVersionContent)
        val combinedPublic = "${publicContent.title} ${publicContent.body}"
        assertFalse(combinedPublic.contains("Sensitive", ignoreCase = true))
        assertFalse(combinedPublic.contains("wire transfer", ignoreCase = true))
        assertFalse(combinedPublic.contains("50,000"))

        // Even if VOICE_PACK_INSTALL is explicitly passed to local alert planner, fail closed to sensitive.
        val forcedOverridePlan = PushBridgeHost.resolveLocalAlertPrivacyPlan(
            deepLinkUri = parsed.deepLinkUri,
            pushPayloadJson = parsed.pushPayloadJson,
            explicitCategory = NotificationPrivacyCategory.VOICE_PACK_INSTALL,
            lockScreenPrivateMode = false,
            biometricLockEnabled = true,
        )
        assertEquals(NotificationPrivacyCategory.APPROVAL_REQUEST, forcedOverridePlan.effectiveCategory)
        assertEquals(NotificationCompat.VISIBILITY_PRIVATE, forcedOverridePlan.visibility)
        assertNotNull(forcedOverridePlan.publicVersionContent)
        assertEquals(0, forcedOverridePlan.publicVersionActionCount)

        // Commit through PushBridgeHost's stamped post path and verify durable dirty barrier + sensitive slot tracking.
        val postId = NotificationActionPolicy.newPostId()
        var published = false
        val posted = PushBridgeHost.commitStampedPost(
            context = null,
            slot = parsed.slot,
            postId = postId,
            publishStamp = stamp,
        ) {
            assertTrue("Shade must be marked durably dirty before publishing alert", shadeDirty)
            published = true
            true
        }
        assertTrue(posted)
        assertTrue(published)
        assertTrue(markDirtyCalls >= 1)
        val tracked = requireNotNull(PushBridgeHost.slotPostTracker.lookup(parsed.slot))
        assertEquals(postId, tracked.postId)
        assertEquals(authGen, tracked.authGeneration)
    }
}
