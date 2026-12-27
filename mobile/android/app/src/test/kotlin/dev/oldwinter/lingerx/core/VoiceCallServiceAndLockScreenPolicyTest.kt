package dev.oldwinter.lingerx.core

import android.view.KeyEvent
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class VoiceCallServiceAndLockScreenPolicyTest {

    // --- LockScreenVoicePolicy ---

    @Test
    fun `lock screen voice policy exposes activity ONLY while active call is on VoiceScreen and unlocked`() {
        assertTrue(
            LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
            ),
        )
        // Minimizing voice bar to view chat or approvals MUST immediately hide over lock screen
        assertFalse(
            LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = false,
            ),
        )
        // Ending call while still on VoiceScreen MUST immediately hide over lock screen
        assertFalse(
            LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = false,
                isVoiceScreenVisible = true,
            ),
        )
        assertFalse(
            LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = false,
                isVoiceScreenVisible = false,
            ),
        )
        // Biometric lock or restricted account screen NEVER exposes over lock screen
        assertFalse(
            LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = true,
            ),
        )
        assertFalse(
            LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isRestricted = true,
            ),
        )
    }

    // --- AppSuspendPolicy ---

    @Test
    fun `app suspend policy keeps core awake in background only during active voice call`() {
        // Foreground: never suspend
        assertFalse(AppSuspendPolicy.shouldSuspendCore(appInBackground = false, hasActiveVoiceCall = false))
        assertFalse(AppSuspendPolicy.shouldSuspendCore(appInBackground = false, hasActiveVoiceCall = true))

        // Background with active voice call: stay awake for uninterrupted lock-screen voice
        assertFalse(AppSuspendPolicy.shouldSuspendCore(appInBackground = true, hasActiveVoiceCall = true))

        // Background without active call (or immediately when call ends in background): suspend core!
        assertTrue(AppSuspendPolicy.shouldSuspendCore(appInBackground = true, hasActiveVoiceCall = false))
    }

    // --- VoiceCallServicePolicy ---

    @Test
    fun `isCallActive checks allowed session, matching sessionId, active phase, and live voice surface`() {
        val session = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "vs_live_1",
            roomId = "room_alpha",
            endpoint = "wss://livekit.example",
            token = "tok",
        )
        val voiceRoute = AppRoute.Voice(roomId = "room_alpha", roomName = "Design Room", agentId = "agent_1")
        val baseUi = LingerUiState(
            nativeCoreActive = true,
            route = voiceRoute,
            activeVoiceSession = session,
        )

        for (phase in VoiceSessionPhase.entries) {
            val media = VoiceLiveState(sessionId = "vs_live_1", phase = phase)
            val expectedActive = phase in setOf(
                VoiceSessionPhase.CONNECTING,
                VoiceSessionPhase.CONNECTED,
                VoiceSessionPhase.RECONNECTING,
            )
            assertEquals("phase=$phase", expectedActive, VoiceCallServicePolicy.isCallActive(baseUi, media))
        }

        // Minimized call on RoomChat still counts as active
        val minimizedUi = baseUi.copy(
            route = AppRoute.RoomChat("room_alpha"),
            minimizedVoice = MinimizedVoiceCall("room_alpha", "Design Room", "agent_1", "Scout"),
        )
        val connectedMedia = VoiceLiveState(sessionId = "vs_live_1", phase = VoiceSessionPhase.CONNECTED)
        assertTrue(VoiceCallServicePolicy.isCallActive(minimizedUi, connectedMedia))

        // No voice surface, wrong sessionId, biometric lock, or disallowed session -> false
        assertFalse(VoiceCallServicePolicy.isCallActive(baseUi.copy(route = AppRoute.RoomChat("room_alpha")), connectedMedia))
        assertFalse(VoiceCallServicePolicy.isCallActive(baseUi, connectedMedia.copy(sessionId = "vs_other")))
        assertFalse(VoiceCallServicePolicy.isCallActive(baseUi.copy(core = CoreScopeDto(biometricLocked = true)), connectedMedia))
        assertFalse(VoiceCallServicePolicy.isCallActive(baseUi.copy(activeVoiceSession = session.copy(allowed = false)), connectedMedia))
    }

    @Test
    fun `caller name sanitization strips control characters, bounds length, and falls back safely`() {
        assertEquals("LingerX Voice", VoiceCallServicePolicy.sanitizeCallerName(null))
        assertEquals("LingerX Voice", VoiceCallServicePolicy.sanitizeCallerName("   \r\n\t  "))
        assertEquals(
            "Design Sync Room",
            VoiceCallServicePolicy.sanitizeCallerName("  Design\nSync\t\u0007Room  "),
        )

        val longName = "A".repeat(80)
        val sanitized = VoiceCallServicePolicy.sanitizeCallerName(longName)
        assertEquals(VoiceCallServicePolicy.MAX_CALLER_NAME_CHARS, sanitized.length)
        assertTrue(sanitized.endsWith("\u2026"))
    }

    @Test
    fun `service transitions deduplicate start, update, stop, and no-op idempotently`() {
        val inactive = VoiceCallNotificationState(active = false)
        assertEquals(VoiceCallServiceTransition.NO_OP, VoiceCallServicePolicy.resolveTransition(null, inactive))
        assertEquals(VoiceCallServiceTransition.NO_OP, VoiceCallServicePolicy.resolveTransition(inactive, inactive))

        val initial = VoiceCallNotificationState(
            active = true,
            callerName = "Studio\nVoice",
            muted = false,
            speakerOn = true,
            connected = false,
            reconnecting = false,
        )
        assertEquals(VoiceCallServiceTransition.START, VoiceCallServicePolicy.resolveTransition(null, initial))

        // Equivalent state (even with whitespace variation) -> NO_OP (zero notification spam!)
        val sameNormalized = initial.copy(callerName = "  Studio Voice  ")
        assertEquals(VoiceCallServiceTransition.NO_OP, VoiceCallServicePolicy.resolveTransition(initial, sameNormalized))

        // State changes (connected / muted / speaker / reconnecting) -> UPDATE
        val connected = initial.copy(connected = true)
        assertEquals(VoiceCallServiceTransition.UPDATE, VoiceCallServicePolicy.resolveTransition(initial, connected))

        val muted = connected.copy(muted = true)
        assertEquals(VoiceCallServiceTransition.UPDATE, VoiceCallServicePolicy.resolveTransition(connected, muted))

        val earpiece = muted.copy(speakerOn = false)
        assertEquals(VoiceCallServiceTransition.UPDATE, VoiceCallServicePolicy.resolveTransition(muted, earpiece))

        // Ending call -> STOP once, then NO_OP
        assertEquals(VoiceCallServiceTransition.STOP, VoiceCallServicePolicy.resolveTransition(earpiece, inactive))
        assertEquals(VoiceCallServiceTransition.NO_OP, VoiceCallServicePolicy.resolveTransition(inactive, inactive))
    }

    @Test
    fun `action state formatting maps mute, speaker, and status transitions accurately`() {
        val connecting = VoiceCallServicePolicy.resolveActionState(
            VoiceCallNotificationState(active = true, muted = false, speakerOn = true, connected = false),
        )
        assertEquals(VoiceCallStatusKind.CONNECTING, connecting.statusKind)
        assertFalse(connecting.muteActionShowsUnmute)
        assertTrue(connecting.speakerActionShowsEarpiece)

        val liveUnmutedEarpiece = VoiceCallServicePolicy.resolveActionState(
            VoiceCallNotificationState(active = true, muted = false, speakerOn = false, connected = true),
        )
        assertEquals(VoiceCallStatusKind.LIVE, liveUnmutedEarpiece.statusKind)
        assertFalse(liveUnmutedEarpiece.muteActionShowsUnmute)
        assertFalse(liveUnmutedEarpiece.speakerActionShowsEarpiece)

        val liveMuted = VoiceCallServicePolicy.resolveActionState(
            VoiceCallNotificationState(active = true, muted = true, speakerOn = true, connected = true),
        )
        assertEquals(VoiceCallStatusKind.MUTED, liveMuted.statusKind)
        assertTrue(liveMuted.muteActionShowsUnmute)
        assertTrue(liveMuted.speakerActionShowsEarpiece)

        val reconnecting = VoiceCallServicePolicy.resolveActionState(
            VoiceCallNotificationState(active = true, muted = true, speakerOn = true, connected = false, reconnecting = true),
        )
        assertEquals(VoiceCallStatusKind.RECONNECTING, reconnecting.statusKind)
    }

    @Test
    fun `bluetooth headset media key filter toggles mute only on initial press of headsethook or play-pause`() {
        assertTrue(
            VoiceCallServicePolicy.shouldToggleMuteForMediaKey(
                keyCode = KeyEvent.KEYCODE_HEADSETHOOK,
                action = KeyEvent.ACTION_DOWN,
                repeatCount = 0,
            ),
        )
        assertTrue(
            VoiceCallServicePolicy.shouldToggleMuteForMediaKey(
                keyCode = KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                action = KeyEvent.ACTION_DOWN,
                repeatCount = 0,
            ),
        )
        // Key up or long-press repeats must NOT double-toggle
        assertFalse(
            VoiceCallServicePolicy.shouldToggleMuteForMediaKey(
                keyCode = KeyEvent.KEYCODE_HEADSETHOOK,
                action = KeyEvent.ACTION_UP,
                repeatCount = 0,
            ),
        )
        assertFalse(
            VoiceCallServicePolicy.shouldToggleMuteForMediaKey(
                keyCode = KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                action = KeyEvent.ACTION_DOWN,
                repeatCount = 1,
            ),
        )
        // Unrelated hardware buttons ignored
        assertFalse(
            VoiceCallServicePolicy.shouldToggleMuteForMediaKey(
                keyCode = KeyEvent.KEYCODE_VOLUME_UP,
                action = KeyEvent.ACTION_DOWN,
                repeatCount = 0,
            ),
        )
        assertFalse(
            VoiceCallServicePolicy.shouldToggleMuteForMediaKey(
                keyCode = KeyEvent.KEYCODE_MEDIA_NEXT,
                action = KeyEvent.ACTION_DOWN,
                repeatCount = 0,
            ),
        )
    }

    @Test
    fun `internal service action allowlist rejects unknown or null actions`() {
        assertTrue(VoiceCallServicePolicy.isValidInternalAction(VoiceCallForegroundService.ACTION_START_OR_UPDATE))
        assertTrue(VoiceCallServicePolicy.isValidInternalAction(VoiceCallForegroundService.ACTION_TOGGLE_MUTE))
        assertTrue(VoiceCallServicePolicy.isValidInternalAction(VoiceCallForegroundService.ACTION_TOGGLE_SPEAKER))
        assertTrue(VoiceCallServicePolicy.isValidInternalAction(VoiceCallForegroundService.ACTION_END_CALL))
        assertTrue(VoiceCallServicePolicy.isValidInternalAction(VoiceCallForegroundService.ACTION_STOP))
        assertFalse(VoiceCallServicePolicy.isValidInternalAction(null))
        assertFalse(VoiceCallServicePolicy.isValidInternalAction(""))
        assertFalse(VoiceCallServicePolicy.isValidInternalAction("android.intent.action.VIEW"))
    }

    @Test
    fun `voice call control bridge dispatches actions cleanly and respects unregister identity`() {
        VoiceCallControlBridge.clearForTests()
        val events = mutableListOf<String>()
        val cbA = object : VoiceCallControlCallbacks {
            override fun onToggleMuteFromService(token: Long, sessionId: String) { events += "mute:A:$token:$sessionId" }
            override fun onToggleSpeakerFromService(token: Long, sessionId: String) { events += "speaker:A:$token:$sessionId" }
            override fun onEndCallFromService(token: Long, sessionId: String) { events += "end:A:$token:$sessionId" }
        }
        val cbB = object : VoiceCallControlCallbacks {
            override fun onToggleMuteFromService(token: Long, sessionId: String) { events += "mute:B:$token:$sessionId" }
            override fun onToggleSpeakerFromService(token: Long, sessionId: String) { events += "speaker:B:$token:$sessionId" }
            override fun onEndCallFromService(token: Long, sessionId: String) { events += "end:B:$token:$sessionId" }
        }
        val immediate: (() -> Unit) -> Unit = { it() }

        VoiceCallControlBridge.register(cbA)
        VoiceCallControlBridge.dispatchToggleMute(1L, "s1", immediate)
        VoiceCallControlBridge.dispatchToggleSpeaker(1L, "s1", immediate)
        VoiceCallControlBridge.dispatchEndCall(1L, "s1", immediate)
        assertEquals(listOf("mute:A:1:s1", "speaker:A:1:s1", "end:A:1:s1"), events)

        // Unregistering a non-registered callback must NOT clear cbA
        VoiceCallControlBridge.unregister(cbB)
        VoiceCallControlBridge.dispatchToggleMute(1L, "s1", immediate)
        assertEquals(listOf("mute:A:1:s1", "speaker:A:1:s1", "end:A:1:s1", "mute:A:1:s1"), events)

        // Unregistering cbA stops further delivery
        VoiceCallControlBridge.unregister(cbA)
        VoiceCallControlBridge.dispatchEndCall(1L, "s1", immediate)
        assertEquals(4, events.size)

        // Foreground-failed & update-failed callbacks dispatch tokens cleanly
        val failedTokens = mutableListOf<Long>()
        val updateFailedTokens = mutableListOf<Long>()
        val cbFail = object : VoiceCallControlCallbacks {
            override fun onToggleMuteFromService(token: Long, sessionId: String) = Unit
            override fun onToggleSpeakerFromService(token: Long, sessionId: String) = Unit
            override fun onEndCallFromService(token: Long, sessionId: String) = Unit
            override fun onServiceForegroundFailed(token: Long) { failedTokens += token }
            override fun onServiceNotificationUpdateFailed(token: Long) { updateFailedTokens += token }
        }
        VoiceCallControlBridge.register(cbFail)
        VoiceCallControlBridge.dispatchForegroundFailed(token = 42L, dispatcher = immediate)
        VoiceCallControlBridge.dispatchNotificationUpdateFailed(token = 43L, dispatcher = immediate)
        assertEquals(listOf(42L), failedTokens)
        assertEquals(listOf(43L), updateFailedTokens)
        VoiceCallControlBridge.clearForTests()
    }

    // --- P1: Biometric App Lock decoupled from core suspension during active voice call ---

    @Test
    fun `biometric lock engages on background even with active voice call while keeping audio awake and keyguard closed`() {
        val host = HostProfileDto(id = "h1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val session = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "vs_bio_1",
            roomId = "room_1",
            endpoint = "wss://livekit.example",
            token = "tok",
        )
        val liveCore = CoreScopeDto(
            activeHost = host,
            phase = "connected",
            online = true,
            workspaceVerified = true,
            workspaceScope = "scope_1",
            workspaceGeneration = 3uL,
            tenantId = "ten_1",
            identity = CurrentIdentityDto(account = AccountRefDto(id = "acc_1")),
            prefs = AppPreferencesDto(biometricLock = true),
        )
        val unlockedCallUi = LingerUiState(
            nativeCoreActive = true,
            route = AppRoute.Voice("room_1", "Private Room", "agent_1"),
            core = liveCore,
            roomsScope = RoomsScopeDto(rooms = listOf(RoomListItemDto(id = "room_1", name = "Private Room"))),
            activeRoomDetail = RoomDetailScopeDto(roomId = "room_1"),
            activeVoiceSession = session,
        )
        val connectedMedia = VoiceLiveState(sessionId = "vs_bio_1", phase = VoiceSessionPhase.CONNECTED)

        // 1. Backgrounding with biometricLock=true and active call MUST engage biometric lock immediately
        assertTrue(
            AppSuspendPolicy.shouldEngageBiometricLockOnBackground(
                appInBackground = true,
                biometricLockEnabled = unlockedCallUi.core.prefs.biometricLock,
                alreadyLocked = unlockedCallUi.core.biometricLocked,
            ),
        )
        // Not engaged when foreground, disabled, or already locked
        assertFalse(AppSuspendPolicy.shouldEngageBiometricLockOnBackground(false, true, false))
        assertFalse(AppSuspendPolicy.shouldEngageBiometricLockOnBackground(true, false, false))
        assertFalse(AppSuspendPolicy.shouldEngageBiometricLockOnBackground(true, true, true))

        // 2. Workspace is immediately scrubbed and biometricLocked=true
        val lockedUi = unlockedCallUi.withBiometricWorkspaceLock()
        assertTrue(lockedUi.core.biometricLocked)
        assertFalse(lockedUi.core.hasWorkspaceOwner())
        assertTrue(lockedUi.roomsScope.rooms.isEmpty())
        assertNull(lockedUi.activeRoomDetail)
        assertNull(lockedUi.activeVoiceSession)

        // 3. Continuity recognizes ongoing locked audio call -> core stays awake, keyguard exposure is strictly FALSE
        val callStillActive = VoiceCallServicePolicy.isCallActive(
            uiState = lockedUi,
            voiceState = connectedMedia,
            lockedSession = session,
        )
        assertTrue(callStillActive)
        assertFalse(AppSuspendPolicy.shouldSuspendCore(appInBackground = true, hasActiveVoiceCall = callStillActive))
        assertFalse(
            LockScreenVoicePolicy.shouldShowOverLockScreen(
                hasActiveVoiceCall = callStillActive,
                isVoiceScreenVisible = true,
                isBiometricLocked = lockedUi.core.biometricLocked,
            ),
        )
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = callStillActive,
                isVoiceScreenVisible = true,
                isBiometricLocked = lockedUi.core.biometricLocked,
                activityStopped = true,
            ),
        )

        // 4. Ending the call while still backgrounded immediately flips shouldSuspendCore=true and preserves biometricLocked=true
        val afterCallEnded = VoiceCallServicePolicy.isCallActive(
            uiState = lockedUi,
            voiceState = VoiceLiveState(phase = VoiceSessionPhase.IDLE),
            lockedSession = null,
        )
        assertFalse(afterCallEnded)
        assertTrue(AppSuspendPolicy.shouldSuspendCore(appInBackground = true, hasActiveVoiceCall = afterCallEnded))
        val suspendedLocked = lockedUi.suspendForBackground(true)
        assertTrue(suspendedLocked.core.suspended)
        assertTrue(suspendedLocked.core.biometricLocked)
        assertFalse(suspendedLocked.core.hasWorkspaceOwner())
    }

    // --- P2-3: Synchronous lock-screen window flags across onStop, call-end, minimize, and biometric lock ---

    @Test
    fun `resolveWindowFlags clears turnScreenOn on stop and clears showWhenLocked on call-end, minimize, or lock`() {
        // Active VoiceScreen in foreground -> both showWhenLocked and turnScreenOn enabled
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = true, turnScreenOn = true),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = false,
            ),
        )
        // onStop with active VoiceScreen (no biometric lock) -> keeps showWhenLocked, clears turnScreenOn
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = true, turnScreenOn = false),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = true,
            ),
        )
        // Call ends while Activity is stopped -> immediately clears both flags
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = false,
                isVoiceScreenVisible = true,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = true,
            ),
        )
        // Minimized to chat/approvals while locked -> immediately clears both flags
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = false,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = true,
            ),
        )
        // Biometric locked -> immediately clears both flags even on VoiceScreen
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = true,
                isRestricted = false,
                activityStopped = false,
            ),
        )
    }

    // --- P3-1: Notification coordinator keeps state uncommitted on failed start and retries START ---

    @Test
    fun `notification coordinator retries START after failed initial start or async foreground failure`() {
        val coordinator = VoiceCallNotificationCoordinator()
        val calls = mutableListOf<String>()
        val activeState = VoiceCallNotificationState(
            active = true,
            callerName = "Studio Voice",
            muted = false,
            speakerOn = true,
            connected = true,
        )

        // 1. Initial START fails (e.g. RECORD_AUDIO not yet granted or background FGS blocked)
        val first = coordinator.reconcile(
            next = activeState,
            onStart = { _, tok -> calls += "start:fail:$tok"; false },
            onUpdate = { _, tok -> calls += "update:$tok"; true },
            onStop = { calls += "stop" },
        )
        assertEquals(VoiceCallServiceTransition.START, first)
        assertNull(coordinator.lastCommittedState)
        assertFalse(coordinator.serviceRunning)

        // 2. Subsequent retry on foreground return / permission grant MUST emit START (not UPDATE)
        val second = coordinator.reconcile(
            next = activeState.copy(muted = true),
            onStart = { _, tok -> calls += "start:ok:$tok"; true },
            onUpdate = { _, tok -> calls += "update:$tok"; true },
            onStop = { calls += "stop" },
        )
        assertEquals(VoiceCallServiceTransition.START, second)
        assertEquals(activeState.copy(muted = true), coordinator.lastCommittedState)
        assertTrue(coordinator.serviceRunning)
        val startedToken = coordinator.activeServiceToken

        // 3. Same state -> NO_OP
        val third = coordinator.reconcile(
            next = activeState.copy(muted = true),
            onStart = { _, _ -> calls += "start:dup"; true },
            onUpdate = { _, _ -> calls += "update:dup"; true },
            onStop = { calls += "stop" },
        )
        assertEquals(VoiceCallServiceTransition.NO_OP, third)

        // 4. Async foreground failure matching activeServiceToken resets committed state & serviceRunning
        coordinator.onServiceForegroundFailed(startedToken)
        assertNull(coordinator.lastCommittedState)
        assertFalse(coordinator.serviceRunning)
        val fourth = coordinator.reconcile(
            next = activeState.copy(muted = true),
            onStart = { _, tok -> calls += "start:retry_after_async_fail:$tok"; true },
            onUpdate = { _, tok -> calls += "update:$tok"; true },
            onStop = { calls += "stop" },
        )
        assertEquals(VoiceCallServiceTransition.START, fourth)
        assertTrue(coordinator.serviceRunning)

        // 5. Failed UPDATE resets committed state (keeping serviceRunning=true) so retry emits START
        val fifth = coordinator.reconcile(
            next = activeState.copy(muted = false),
            onStart = { _, tok -> calls += "start:$tok"; true },
            onUpdate = { _, tok -> calls += "update:fail:$tok"; false },
            onStop = { calls += "stop" },
        )
        assertEquals(VoiceCallServiceTransition.UPDATE, fifth)
        assertNull(coordinator.lastCommittedState)
        assertTrue(coordinator.serviceRunning)

        val sixth = coordinator.reconcile(
            next = activeState.copy(muted = false),
            onStart = { _, tok -> calls += "start:after_update_fail:$tok"; true },
            onUpdate = { _, tok -> calls += "update:$tok"; true },
            onStop = { calls += "stop" },
        )
        assertEquals(VoiceCallServiceTransition.START, sixth)

        // 6. Ending call emits STOP and clears both lastCommittedState and serviceRunning
        val seventh = coordinator.reconcile(
            next = VoiceCallNotificationState(active = false),
            onStart = { _, _ -> true },
            onUpdate = { _, _ -> true },
            onStop = { calls += "stop" },
        )
        assertEquals(VoiceCallServiceTransition.STOP, seventh)
        assertNull(coordinator.lastCommittedState)
        assertFalse(coordinator.serviceRunning)

        assertEquals(
            listOf(
                "start:fail:1",
                "start:ok:1",
                "start:retry_after_async_fail:2",
                "update:fail:2",
                "start:after_update_fail:2",
                "stop",
            ),
            calls,
        )
    }

    @Test
    fun `notification coordinator stops running FGS after failed UPDATE and ignores stale onDestroy token`() {
        val coordinator = VoiceCallNotificationCoordinator()
        val calls = mutableListOf<String>()
        val activeState = VoiceCallNotificationState(
            active = true,
            callerName = "Ops Bridge",
            muted = false,
            speakerOn = true,
            connected = true,
        )

        // 1. START succeeds (token 1), UPDATE fails -> lastCommittedState cleared, serviceRunning stays true
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                next = activeState,
                onStart = { _, tok -> calls += "start:$tok"; true },
                onUpdate = { _, _ -> true },
                onStop = { calls += "stop" },
            ),
        )
        val firstCallToken = coordinator.activeServiceToken
        assertTrue(coordinator.serviceRunning)

        assertEquals(
            VoiceCallServiceTransition.UPDATE,
            coordinator.reconcile(
                next = activeState.copy(muted = true),
                onStart = { _, _ -> true },
                onUpdate = { _, tok -> calls += "update:fail:$tok"; false },
                onStop = { calls += "stop" },
            ),
        )
        assertNull(coordinator.lastCommittedState)
        assertTrue(coordinator.serviceRunning)

        // 2. Call ends while lastCommittedState is null -> MUST STILL emit STOP so FGS never leaks!
        assertEquals(
            VoiceCallServiceTransition.STOP,
            coordinator.reconcile(
                next = VoiceCallNotificationState(active = false),
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = { calls += "stop:after_failed_update" },
            ),
        )
        assertNull(coordinator.lastCommittedState)
        assertFalse(coordinator.serviceRunning)

        // 3. New call starts (token 3), then stale onDestroy from Call 1 (token 1) arrives late
        val newCallState = activeState.copy(callerName = "Second Call", muted = false)
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                next = newCallState,
                onStart = { _, tok -> calls += "start:new:$tok"; true },
                onUpdate = { _, _ -> true },
                onStop = { calls += "stop" },
            ),
        )
        val secondCallToken = coordinator.activeServiceToken
        assertTrue(secondCallToken > firstCallToken)

        // Stale onDestroy(firstCallToken) MUST NOT clobber Call 2's committed state or serviceRunning
        coordinator.onServiceForegroundFailed(firstCallToken)
        assertEquals(newCallState, coordinator.lastCommittedState)
        assertTrue(coordinator.serviceRunning)

        // Identical state reconcile remains NO_OP (proving state was not clobbered)
        assertEquals(
            VoiceCallServiceTransition.NO_OP,
            coordinator.reconcile(
                next = newCallState,
                onStart = { _, _ -> calls += "unexpected:start"; true },
                onUpdate = { _, _ -> calls += "unexpected:update"; true },
                onStop = { calls += "unexpected:stop" },
            ),
        )

        assertEquals(
            listOf("start:1", "update:fail:1", "stop:after_failed_update", "start:new:3"),
            calls,
        )
    }

    @Test
    fun `locked voice continuation handles two-step biometric unlock metadata-only then full rooms reload`() {
        val session = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "sess-locked-2step",
            roomId = "room-1",
            endpoint = "wss://livekit.example",
            token = "tok",
        )
        val host = HostProfileDto(
            id = "host-1",
            name = "Home",
            tenantId = "tenant-1",
            accountId = "acct-1",
        )
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-1", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
            account = AccountRefDto(id = "acct-1"),
        )
        val ownerKey = WorkIdentityScopeKey(
            nativeCoreActive = true,
            demoMode = false,
            hostId = "host-1",
            tenantId = "tenant-1",
            accountId = "acct-1",
            actorId = "actor-1",
            workspaceScope = "alpha",
            workspaceGeneration = 7uL,
            workspaceVerified = true,
        )
        val continuation = LockedVoiceCallContinuation(
            session = session,
            roomId = "room-1",
            callerName = "Design Standup",
            agentId = "agent-1",
            returnChat = AppRoute.RoomChat("room-1"),
            ownerKey = ownerKey,
        )
        val liveConnected = VoiceLiveState(
            sessionId = "sess-locked-2step",
            phase = VoiceSessionPhase.CONNECTED,
        )

        // Step 1: Metadata-only post-unlock snapshot arrives with verified owner but empty unhydrated roomsScope
        val verifiedMetadataOnly = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = false,
                workspaceVerified = true,
                workspaceScope = "alpha",
                workspaceGeneration = 7uL,
                activeHost = host,
                identity = identity,
                tenantId = "tenant-1",
                phase = "connected",
                online = true,
            ),
            roomsScope = RoomsScopeDto(rooms = emptyList()),
        )
        assertEquals(
            LockedVoiceContinuationDecision.KEEP_WAITING,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = verifiedMetadataOnly,
                liveVoice = liveConnected,
                metadataOnlySnapshot = true,
                roomsHydrated = false,
            ),
        )

        // Step 1b: Cache-only unverified metadata snapshot while Go resumeWorkspace re-validates /api/me online
        val cacheOnlyMetadataOnline = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = false,
                workspaceVerified = false,
                workspaceScope = "alpha",
                workspaceGeneration = 7uL,
                activeHost = host,
                identity = null,
                tenantId = "tenant-1",
                phase = "connected",
                online = true,
                offlineViewingCache = false,
            ),
            roomsScope = RoomsScopeDto(rooms = emptyList()),
        )
        assertEquals(
            LockedVoiceContinuationDecision.KEEP_WAITING,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = cacheOnlyMetadataOnline,
                liveVoice = liveConnected,
                metadataOnlySnapshot = true,
                roomsHydrated = false,
            ),
        )

        // Step 1c: Metadata-only snapshot with expired/revoked or blocked host MUST TEARDOWN immediately
        val expiredMetadataOnly = verifiedMetadataOnly.copy(
            core = verifiedMetadataOnly.core.copy(phase = "expired", workspaceVerified = false, identity = null),
        )
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = expiredMetadataOnly,
                liveVoice = liveConnected,
                metadataOnlySnapshot = true,
                roomsHydrated = false,
            ),
        )
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = verifiedMetadataOnly.copy(workspaceBlocked = true),
                liveVoice = liveConnected,
                metadataOnlySnapshot = true,
                roomsHydrated = false,
            ),
        )

        // Offline cache-only snapshot (no online re-verification in flight) tears down cleanly
        val offlineCacheOnly = cacheOnlyMetadataOnline.copy(
            core = cacheOnlyMetadataOnline.core.copy(online = false, offlineViewingCache = true),
        )
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = offlineCacheOnly,
                liveVoice = liveConnected,
                metadataOnlySnapshot = false,
                roomsHydrated = true,
            ),
        )

        // Step 2: Follow-up full workspaceScopes snapshot arrives with rooms hydrated & writable target room
        val fullHydratedWritable = verifiedMetadataOnly.copy(
            roomsScope = RoomsScopeDto(
                rooms = listOf(RoomListItemDto(id = "room-1", tenantId = "tenant-1", name = "Design Standup")),
            ),
        )
        assertEquals(
            LockedVoiceContinuationDecision.RESTORE,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = fullHydratedWritable,
                liveVoice = liveConnected,
                metadataOnlySnapshot = false,
                roomsHydrated = true,
            ),
        )

        // Step 2b: Full snapshot arrives with rooms hydrated, but target room is missing / revoked -> TEARDOWN
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = verifiedMetadataOnly,
                liveVoice = liveConnected,
                metadataOnlySnapshot = false,
                roomsHydrated = true,
            ),
        )
    }

    @Test
    fun `locked voice continuation survives mid-lock and post-unlock verifyingHost snapshots then restores or tears down`() {
        val session = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "sess-locked-1",
            roomId = "room-1",
            endpoint = "wss://livekit.example",
            token = "tok",
        )
        val host = HostProfileDto(
            id = "host-1",
            name = "Home",
            tenantId = "tenant-1",
            accountId = "acct-1",
        )
        val identity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-1", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
            account = AccountRefDto(id = "acct-1"),
        )
        val ownerKey = WorkIdentityScopeKey(
            nativeCoreActive = true,
            demoMode = false,
            hostId = "host-1",
            tenantId = "tenant-1",
            accountId = "acct-1",
            actorId = "actor-1",
            workspaceScope = "alpha",
            workspaceGeneration = 7uL,
            workspaceVerified = true,
        )
        val continuation = LockedVoiceCallContinuation(
            session = session,
            roomId = "room-1",
            callerName = "Design Standup",
            agentId = "agent-1",
            returnChat = AppRoute.RoomChat("room-1"),
            ownerKey = ownerKey,
        )
        val liveConnected = VoiceLiveState(
            sessionId = "sess-locked-1",
            phase = VoiceSessionPhase.CONNECTED,
        )

        // 1. Mid-lock snapshot keeps waiting (does NOT kill live background voice call)
        val lockedState = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = true,
                workspaceVerified = false,
                phase = "connected",
                activeHost = host.copy(accountId = null),
            ),
        )
        assertEquals(
            LockedVoiceContinuationDecision.KEEP_WAITING,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, lockedState, liveConnected),
        )

        // 2. Post-unlock snapshot while Go resumeWorkspace is still running:
        // WorkspaceSnapshot.merge clears activeHost and populates verifyingHost.
        val verifyingAfterUnlock = LingerUiState(
            nativeCoreActive = true,
            verifyingHost = host,
            core = CoreScopeDto(
                biometricLocked = false,
                workspaceVerified = false,
                activeHost = null,
            ),
        )
        assertEquals(
            LockedVoiceContinuationDecision.KEEP_WAITING,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, verifyingAfterUnlock, liveConnected),
        )
        // Continuity stays alive while verifyingHost != null (without workspaceBlocked), but stops on workspaceBlocked
        assertTrue(
            VoiceCallServicePolicy.isCallActive(
                uiState = verifyingAfterUnlock,
                voiceState = liveConnected,
                lockedSession = session,
            ),
        )
        assertFalse(
            VoiceCallServicePolicy.isCallActive(
                uiState = verifyingAfterUnlock.copy(workspaceBlocked = true),
                voiceState = liveConnected,
                lockedSession = session,
            ),
        )

        // 3. Post-unlock verified snapshot with room write access restores Voice UI cleanly
        val verifiedWithRoom = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = false,
                workspaceVerified = true,
                workspaceScope = "alpha",
                workspaceGeneration = 7uL,
                activeHost = host,
                identity = identity,
                tenantId = "tenant-1",
                phase = "connected",
            ),
            roomsScope = RoomsScopeDto(
                rooms = listOf(RoomListItemDto(id = "room-1", tenantId = "tenant-1", name = "Design Standup")),
            ),
        )
        assertEquals(
            LockedVoiceContinuationDecision.RESTORE,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, verifiedWithRoom, liveConnected),
        )

        // 4. Verified snapshot without write access to that room (e.g., different account) tears down
        val verifiedDifferentRooms = verifiedWithRoom.copy(roomsScope = RoomsScopeDto(rooms = emptyList()))
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, verifiedDifferentRooms, liveConnected),
        )

        // 5. Blocked workspace or disconnected host (activeHost == null && verifyingHost == null) tears down
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation,
                lockedState.copy(workspaceBlocked = true),
                liveConnected,
            ),
        )
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation,
                verifyingAfterUnlock.copy(verifyingHost = null),
                liveConnected,
            ),
        )

        // 6. Ended live voice tears down even while locked
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation,
                lockedState,
                VoiceLiveState(sessionId = "", phase = VoiceSessionPhase.IDLE),
            ),
        )
    }

    // --- P1-1: Keyguard caption redaction and Crossfade bypass ---

    @Test
    fun `lock screen policy redacts captions and bypasses crossfade whenever keyguard is locked over voice screen`() {
        assertTrue(LockScreenVoicePolicy.shouldRedactCaptionsOverKeyguard(isKeyguardLocked = true, allowOverLockScreen = true))
        assertTrue(LockScreenVoicePolicy.shouldBypassRouteCrossfadeOverKeyguard(isKeyguardLocked = true, allowOverLockScreen = true))

        // Unlocked device restores full VoiceScreen with captions and normal animations
        assertFalse(LockScreenVoicePolicy.shouldRedactCaptionsOverKeyguard(isKeyguardLocked = false, allowOverLockScreen = true))
        assertFalse(LockScreenVoicePolicy.shouldBypassRouteCrossfadeOverKeyguard(isKeyguardLocked = false, allowOverLockScreen = true))

        // Not shown over lock screen -> false
        assertFalse(LockScreenVoicePolicy.shouldRedactCaptionsOverKeyguard(isKeyguardLocked = true, allowOverLockScreen = false))
        assertFalse(LockScreenVoicePolicy.shouldBypassRouteCrossfadeOverKeyguard(isKeyguardLocked = true, allowOverLockScreen = false))
    }

    // --- P1-2: Owner identity check prevents Alice/alpha/G7 restoring into Bob/beta/G9 ---

    @Test
    fun `locked voice continuation tears down on same-host account switch Alice to Bob and restores same-owner G7 to G9`() {
        val session = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "sess-alice-1",
            roomId = "shared-room",
            endpoint = "wss://livekit.example",
            token = "tok",
        )
        val aliceHost = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-alice")
        val aliceIdentity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-alice", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
            account = AccountRefDto(id = "acct-alice"),
        )
        val aliceCoreG7 = CoreScopeDto(
            activeHost = aliceHost,
            tenantId = "tenant-1",
            phase = "connected",
            online = true,
            identity = aliceIdentity,
            workspaceVerified = true,
            workspaceScope = "alpha",
            workspaceGeneration = 7uL,
        )
        val sharedRoom = RoomListItemDto(id = "shared-room", tenantId = "tenant-1", name = "Shared Room")
        val aliceOrigin = LingerUiState(
            nativeCoreActive = true,
            core = aliceCoreG7,
            roomsScope = RoomsScopeDto(rooms = listOf(sharedRoom)),
            activeVoiceSession = session,
        )
        val continuation = LockedVoiceCallContinuation(
            session = session,
            roomId = "shared-room",
            callerName = "Shared Room",
            agentId = "agent-1",
            returnChat = AppRoute.RoomChat("shared-room"),
            ownerKey = aliceOrigin.identityKey(),
        )
        val liveVoice = VoiceLiveState(sessionId = "sess-alice-1", phase = VoiceSessionPhase.CONNECTED)

        // Lock Alice's workspace
        val aliceLocked = aliceOrigin.withBiometricWorkspaceLock()

        // Case A: Account switches on same host to Bob/beta/G9 who can ALSO write "shared-room"
        val bobHost = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-bob")
        val bobIdentity = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-bob", tenantId = "tenant-1", kind = "human", displayName = "Bob")),
            account = AccountRefDto(id = "acct-bob"),
        )
        val bobCoreG9 = CoreScopeDto(
            activeHost = bobHost,
            tenantId = "tenant-1",
            phase = "connected",
            online = true,
            identity = bobIdentity,
            workspaceVerified = true,
            workspaceScope = "beta",
            workspaceGeneration = 9uL,
        )
        val bobSnap = WorkspaceSnapshot(
            resp = SnapshotResponseDto(
                ok = true,
                rev = 20,
                data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(bobCoreG9),
                    "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(sharedRoom))),
                ),
            ),
            requested = aliceLocked.identityKey(),
        )
        val mergedBob = checkNotNull(bobSnap.merge(aliceLocked.copy(core = aliceLocked.core.copy(biometricLocked = false))))
        assertTrue("Bob can write shared-room", mergedBob.canWriteRoom("shared-room"))
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = mergedBob,
                liveVoice = liveVoice,
                metadataOnlySnapshot = false,
                roomsHydrated = true,
            ),
        )
        // Even on metadata-only snapshot for Bob, MUST immediately TEARDOWN
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = mergedBob,
                liveVoice = liveVoice,
                metadataOnlySnapshot = true,
                roomsHydrated = false,
            ),
        )

        // Case B: Same owner Alice/alpha unlocks with incremented generation G9 -> RESTORE!
        val aliceCoreG9 = aliceCoreG7.copy(workspaceGeneration = 9uL)
        val aliceSnapG9 = WorkspaceSnapshot(
            resp = SnapshotResponseDto(
                ok = true,
                rev = 21,
                data = mapOf(
                    "core" to CoreBridgeJson.encodeToJsonElement(aliceCoreG9),
                    "rooms" to CoreBridgeJson.encodeToJsonElement(RoomsScopeDto(rooms = listOf(sharedRoom))),
                ),
            ),
            requested = aliceLocked.identityKey(),
        )
        val mergedAliceG9 = checkNotNull(aliceSnapG9.merge(aliceLocked.copy(core = aliceLocked.core.copy(biometricLocked = false))))
        assertEquals(
            LockedVoiceContinuationDecision.RESTORE,
            LockedVoiceContinuationPolicy.evaluateSnapshot(
                continuation = continuation,
                next = mergedAliceG9,
                liveVoice = liveVoice,
                metadataOnlySnapshot = false,
                roomsHydrated = true,
            ),
        )
    }

    // --- P1-3: Biometric unlock mid-flight background race re-asserts native lock ---

    @Test
    fun `biometric unlock invalidated mid-flight by onStop while voice active keeps UI locked and re-asserts native lock`() = runBlocking {
        val lockGen = AtomicLong(1L)
        val appInBackground = AtomicBoolean(false)
        val unlockedCallbackCount = AtomicInteger(0)
        val dispatchedLocks = mutableListOf<Boolean>()
        var uiState = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = true,
                suspended = false, // Active voice call keeps suspended == false!
                prefs = AppPreferencesDto(biometricLock = true),
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = SettingsController(
                scope = scope,
                currentState = { uiState },
                updateState = { transform -> uiState = transform(uiState) },
                refresh = {},
                showMessage = { _, _ -> },
                strings = { "" },
                onHostSwitched = {},
                onSignedOut = {},
                onBiometricUnlocked = { unlockedCallbackCount.incrementAndGet() },
                dispatch = { type, payload ->
                    if (type == "lifecycle.setBiometricLocked") {
                        val locked = (payload as? JsonObject)?.get("locked")?.toString()?.toBooleanStrictOrNull() ?: false
                        dispatchedLocks += locked
                        if (!locked) {
                            // Simulate user pressing Home (onStop) mid-flight during native unlock
                            // while active voice call keeps core.suspended == false!
                            appInBackground.set(true)
                            lockGen.incrementAndGet()
                        }
                    }
                    ActionResponseDto(ok = true)
                },
                ioDispatcher = Dispatchers.Unconfined,
                hostGeneration = { lockGen.get() },
                isAppInBackground = { appInBackground.get() },
            )

            controller.reportBiometricLocked(false)

            // UI MUST remain biometricLocked == true, unlock callback MUST NOT run,
            // and native lock MUST be re-asserted (false then true)!
            assertTrue(uiState.core.biometricLocked)
            assertEquals(0, unlockedCallbackCount.get())
            assertEquals(listOf(false, true), dispatchedLocks)
        } finally {
            scope.cancel()
        }
    }

    // --- P2-1 & P2-2: Same-owner lease rebind G7->G9 and scoped locked voice refresh ---

    @Test
    fun `VoiceClient rebindOwner updates same-owner G7 to G9 lease and rejects cross-account rebind`() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val host = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-alice")
            val aliceId = CurrentIdentityDto(
                actors = listOf(ActorDto(id = "actor-alice", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
                account = AccountRefDto(id = "acct-alice"),
            )
            val aliceG7 = LingerUiState(
                nativeCoreActive = true,
                core = CoreScopeDto(
                    activeHost = host,
                    tenantId = "tenant-1",
                    phase = "connected",
                    identity = aliceId,
                    workspaceVerified = true,
                    workspaceScope = "alpha",
                    workspaceGeneration = 7uL,
                ),
            )
            val aliceG9 = aliceG7.copy(core = aliceG7.core.copy(workspaceGeneration = 9uL))
            val bobG9 = aliceG7.copy(
                core = aliceG7.core.copy(
                    activeHost = host.copy(accountId = "acct-bob"),
                    identity = CurrentIdentityDto(
                        actors = listOf(ActorDto(id = "actor-bob", tenantId = "tenant-1", kind = "human", displayName = "Bob")),
                        account = AccountRefDto(id = "acct-bob"),
                    ),
                    workspaceScope = "beta",
                    workspaceGeneration = 9uL,
                ),
            )
            val session = VoicePreparedSessionDto(
                allowed = true,
                sessionId = "vs_rebind_1",
                roomId = "room-1",
                endpoint = "wss://livekit.example",
                token = "tok",
            )
            val releasedOwners = mutableListOf<LingerUiState>()
            val releaseLatch = CountDownLatch(1)
            val client = VoiceClient(
                disconnect = {},
                release = { owner ->
                    releasedOwners += owner
                    releaseLatch.countDown()
                },
                main = main,
            )
            val delivered = CountDownLatch(1)
            withContext(main) {
                val attempt = checkNotNull(client.begin())
                client.prepare(attempt, aliceG7, { session }) {
                    delivered.countDown()
                    true
                }
            }
            assertTrue(delivered.await(5, TimeUnit.SECONDS))

            // Cross-account rebind (Bob/beta/G9) MUST be ignored by effectiveLeaseOwner
            withContext(main) { client.rebindOwner(session, bobG9) }
            val ownerDuringBobAttempt = client.refreshWithOwner(session) { owner ->
                assertEquals(7uL, owner.identityKey().workspaceGeneration)
                assertEquals("alpha", owner.identityKey().workspaceScope)
                VoiceConnectionCredentialDto(endpoint = "wss://livekit.example", credential = "c1", generation = 2)
            }
            assertEquals("c1", ownerDuringBobAttempt?.credential)

            // Same-owner rebind (Alice/alpha/G9) updates both refreshWithOwner and drain/release!
            withContext(main) { client.rebindOwner(session, aliceG9) }
            val ownerAfterRebind = client.refreshWithOwner(session) { owner ->
                assertEquals(9uL, owner.identityKey().workspaceGeneration)
                assertEquals("alpha", owner.identityKey().workspaceScope)
                VoiceConnectionCredentialDto(endpoint = "wss://livekit.example", credential = "c2", generation = 3)
            }
            assertEquals("c2", ownerAfterRebind?.credential)

            withContext(main) { client.endCall() }
            assertTrue(releaseLatch.await(5, TimeUnit.SECONDS))
            val released = releasedOwners.single()
            assertEquals(9uL, released.identityKey().workspaceGeneration)
            assertTrue(aliceG9.canReleaseVoice(released))
            withContext(main) { client.close {} }.join()
        }
    }

    @Test
    fun `dispatchVoiceRefresh allows active locked voice token refresh and blocks non-refresh or mismatched visits`() {
        val host = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-alice")
        val aliceId = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-alice", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
            account = AccountRefDto(id = "acct-alice"),
        )
        val live = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                activeHost = host,
                tenantId = "tenant-1",
                phase = "connected",
                identity = aliceId,
                workspaceVerified = true,
                workspaceScope = "alpha",
                workspaceGeneration = 7uL,
            ),
        )
        val locked = live.withBiometricWorkspaceLock()
        val origin = WorkspaceVisit(live.identityKey(), 1L)
        val payload = JsonObject(mapOf("session_id" to JsonPrimitive("vs_1")))

        // Allowed for voice.refreshToken while biometric-locked with matching host/owner
        val sent = mutableListOf<ActionRequestDto>()
        val okResp = dispatchVoiceRefresh(
            visit = origin,
            type = "voice.refreshToken",
            payload = payload,
            id = "ref-1",
            canRefresh = { locked.canRefreshVoiceVisit(it, 1L) },
            send = { req -> sent += req; ActionResponseDto(ok = true, id = req.id) },
        )
        assertTrue(okResp.ok)
        assertEquals("voice.refreshToken", sent.single().type)
        assertEquals("alpha", sent.single().workspaceScope)
        assertEquals(7uL, sent.single().workspaceGeneration)

        // Rejects non-refresh actions (e.g. voice.prepareSession) even if canRefresh=true
        val blockedPrepare = dispatchVoiceRefresh(
            visit = origin,
            type = "voice.prepareSession",
            payload = payload,
            id = "prep-1",
            canRefresh = { true },
            send = { error("Non-refresh action must not cross JNI") },
        )
        assertFalse(blockedPrepare.ok)
        assertEquals("STALE_SCOPE", blockedPrepare.code)

        // Rejects workspaceBlocked or different host while locked
        val otherHostLocked = live.copy(core = live.core.copy(activeHost = host.copy(id = "other"))).withBiometricWorkspaceLock()
        assertFalse(otherHostLocked.canRefreshVoiceVisit(origin, 1L))
        assertFalse(locked.copy(workspaceBlocked = true).canRefreshVoiceVisit(origin, 1L))
    }

    // --- P2-3 & P2-4: Session-scoped PendingIntent isolation & notify() update-failure coordinator ---

    @Test
    fun `service action URIs, request codes, and matcher isolate Call A taps from Call B`() {
        val uriA = VoiceCallServicePolicy.buildActionUri(VoiceCallForegroundService.ACTION_END_CALL, 1L, "sess_A")
        val uriB = VoiceCallServicePolicy.buildActionUri(VoiceCallForegroundService.ACTION_END_CALL, 3L, "sess_B")
        assertNotEquals(uriA, uriB)

        val reqA = VoiceCallServicePolicy.scopedRequestCode(4312, 1L, "sess_A")
        val reqB = VoiceCallServicePolicy.scopedRequestCode(4312, 3L, "sess_B")
        assertNotEquals(reqA, reqB)

        // Active Call B (token=3, sess_B) accepts matching tap and rejects stale Call A tap
        assertTrue(
            VoiceCallServicePolicy.matchesActiveCallAction(
                activeToken = 3L,
                activeSessionId = "sess_B",
                incomingToken = 3L,
                incomingSessionId = "sess_B",
            ),
        )
        assertFalse(
            VoiceCallServicePolicy.matchesActiveCallAction(
                activeToken = 3L,
                activeSessionId = "sess_B",
                incomingToken = 1L,
                incomingSessionId = "sess_A",
            ),
        )
        assertFalse(
            VoiceCallServicePolicy.matchesActiveCallAction(
                activeToken = 3L,
                activeSessionId = "sess_B",
                incomingToken = 3L,
                incomingSessionId = "sess_A",
            ),
        )
    }

    @Test
    fun `notification coordinator clears committed state on async notify failure while preserving serviceRunning for STOP`() {
        val coordinator = VoiceCallNotificationCoordinator()
        val calls = mutableListOf<String>()
        val activeState = VoiceCallNotificationState(
            active = true,
            sessionId = "sess_notify_1",
            callerName = "Ops Bridge",
            muted = false,
            speakerOn = true,
            connected = true,
        )

        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                next = activeState,
                onStart = { _, tok -> calls += "start:$tok"; true },
                onUpdate = { _, _ -> true },
                onStop = { calls += "stop" },
            ),
        )
        val token = coordinator.activeServiceToken
        assertTrue(coordinator.serviceRunning)

        // Stale token update failure is ignored
        coordinator.onServiceNotificationUpdateFailed(token + 99L)
        assertEquals(activeState, coordinator.lastCommittedState)
        assertTrue(coordinator.serviceRunning)

        // Matching token async notify() failure clears lastCommittedState (enabling retry)
        // while keeping serviceRunning = true so ending the call MUST still invoke onStop()!
        coordinator.onServiceNotificationUpdateFailed(token)
        assertNull(coordinator.lastCommittedState)
        assertTrue(coordinator.serviceRunning)

        assertEquals(
            VoiceCallServiceTransition.STOP,
            coordinator.reconcile(
                next = VoiceCallNotificationState(active = false),
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = { calls += "stop:after_notify_fail" },
            ),
        )
        assertFalse(coordinator.serviceRunning)
        assertEquals(listOf("start:1", "stop:after_notify_fail"), calls)
    }

    // --- Codex R2 Audit Regressions (A, B, C, D, E, F-Kotlin, H, I) ---

    @Test
    fun `A fail-closed keyguard read and safe-frame gate block showWhenLocked until safe voice frame commits`() {
        // Missing KeyguardManager or exception fails closed to locked (true)
        assertTrue(LockScreenVoicePolicy.resolveKeyguardLocked { null })
        assertTrue(LockScreenVoicePolicy.resolveKeyguardLocked { throw SecurityException("binder error") })
        assertTrue(LockScreenVoicePolicy.resolveKeyguardLocked { true })
        // Only a confirmed false unlocks redaction
        assertFalse(LockScreenVoicePolicy.resolveKeyguardLocked { false })

        // Before Compose commits a safe Voice frame, showWhenLocked and turnScreenOn MUST stay false
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = false,
                safeVoiceLockFrameCommitted = false,
            ),
        )
        // Once Compose commits the safe redacted Voice frame, showWhenLocked enables cleanly
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = true, turnScreenOn = true),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = false,
                safeVoiceLockFrameCommitted = true,
            ),
        )
    }

    @Test
    fun `B stale biometric prompt generation captured at launch is rejected after stop-start bounce`() = runBlocking {
        val lockGen = AtomicLong(1L)
        val appInBackground = AtomicBoolean(false)
        val unlockedCallbackCount = AtomicInteger(0)
        val dispatched = mutableListOf<String>()
        var uiState = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = true,
                suspended = false,
                prefs = AppPreferencesDto(biometricLock = true),
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = SettingsController(
                scope = scope,
                currentState = { uiState },
                updateState = { transform -> uiState = transform(uiState) },
                refresh = {},
                showMessage = { _, _ -> },
                strings = { "" },
                onHostSwitched = {},
                onSignedOut = {},
                onBiometricUnlocked = { unlockedCallbackCount.incrementAndGet() },
                dispatch = { type, payload ->
                    dispatched += "$type:$payload"
                    ActionResponseDto(ok = true)
                },
                ioDispatcher = Dispatchers.Unconfined,
                hostGeneration = { lockGen.get() },
                isAppInBackground = { appInBackground.get() },
            )

            // 1. Prompt launches at generation G1
            val launchedPromptGeneration = lockGen.get()
            assertEquals(1L, launchedPromptGeneration)

            // 2. User presses Home (onStop bumps lockGen -> G2) and immediately returns (onStart clears background)
            appInBackground.set(true)
            lockGen.incrementAndGet()
            appInBackground.set(false)

            // 3. Stale BiometricPrompt success callback carrying G1 arrives in foreground -> MUST BE REJECTED!
            controller.reportBiometricUnlocked(promptGeneration = launchedPromptGeneration)

            assertTrue("biometricLocked must stay true on stale prompt generation", uiState.core.biometricLocked)
            assertEquals(0, unlockedCallbackCount.get())
            assertTrue("stale prompt must not dispatch native unlock", dispatched.isEmpty())

            // 4. Fresh prompt launched at G2 while in foreground succeeds cleanly
            controller.reportBiometricUnlocked(promptGeneration = lockGen.get())
            assertFalse(uiState.core.biometricLocked)
            assertEquals(1, unlockedCallbackCount.get())
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `C native biometric lock sync tracker reconciles Go lock across stop-start-stop with active voice`() {
        val tracker = NativeBiometricLockSyncTracker()

        // 1. First onStop during active voice call queues native lock seq=1 (not yet confirmed)
        assertTrue(tracker.needsBackgroundLockReconcile())
        val seq1 = tracker.beginSync(locked = true)
        assertEquals(1L, seq1)
        assertTrue(tracker.shouldDispatch(seq1, locked = true, currentUiLocked = true))
        assertTrue(tracker.needsBackgroundLockReconcile())

        // 2. Quick onStart -> onStop while still UI-locked (alreadyLocked == true) and seq1 failed/unconfirmed:
        // Tracker STILL reports needsBackgroundLockReconcile() == true so second onStop dispatches Go lock!
        tracker.markDispatched(seq1, locked = true, ok = false)
        assertTrue(tracker.needsBackgroundLockReconcile())

        val seq2 = tracker.beginSync(locked = true)
        assertEquals(2L, seq2)
        // Old seq1 is now superseded, seq2 dispatches cleanly
        assertFalse(tracker.shouldDispatch(seq1, locked = true, currentUiLocked = true))
        assertTrue(tracker.shouldDispatch(seq2, locked = true, currentUiLocked = true))

        // 3. Once Go confirms seq2, no redundant background lock reconcile is required
        tracker.markDispatched(seq2, locked = true, ok = true)
        assertFalse(tracker.needsBackgroundLockReconcile())

        // 4. Explicit unlock clears confirmed lock so next onStop always re-dispatches
        val unlockSeq = tracker.beginSync(locked = false)
        assertEquals(3L, unlockSeq)
        assertTrue(tracker.needsBackgroundLockReconcile())
    }

    @Test
    fun `D terminal expired or disconnected snapshot tears down active voice immediately even while biometricLocked`() {
        val session = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "sess-term-1",
            roomId = "room-1",
            endpoint = "wss://livekit.example",
            token = "tok",
        )
        val host = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-1")
        val ownerKey = WorkIdentityScopeKey(
            nativeCoreActive = true,
            demoMode = false,
            hostId = "host-1",
            tenantId = "tenant-1",
            accountId = "acct-1",
            actorId = "actor-1",
            workspaceScope = "alpha",
            workspaceGeneration = 7uL,
            workspaceVerified = true,
        )
        val continuation = LockedVoiceCallContinuation(
            session = session,
            roomId = "room-1",
            callerName = "Studio",
            agentId = "agent-1",
            returnChat = AppRoute.RoomChat("room-1"),
            ownerKey = ownerKey,
        )
        val liveVoice = VoiceLiveState(sessionId = "sess-term-1", phase = VoiceSessionPhase.CONNECTED)

        // Normal locked connected snapshot keeps waiting
        val lockedConnected = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = true,
                phase = "connected",
                activeHost = host.copy(accountId = ""),
                workspaceVerified = false,
            ),
        )
        assertEquals(
            LockedVoiceContinuationDecision.KEEP_WAITING,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, lockedConnected, liveVoice),
        )

        // Terminal expired snapshot while still biometricLocked MUST TEARDOWN immediately!
        val lockedExpired = lockedConnected.copy(
            core = lockedConnected.core.copy(phase = "expired"),
        )
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, lockedExpired, liveVoice),
        )

        // Terminal disconnected snapshot while still biometricLocked MUST TEARDOWN immediately!
        val lockedDisconnected = lockedConnected.copy(
            core = lockedConnected.core.copy(phase = "disconnected"),
        )
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, lockedDisconnected, liveVoice),
        )

        // Active host gone while still biometricLocked MUST TEARDOWN immediately!
        val lockedNoHost = lockedConnected.copy(
            core = lockedConnected.core.copy(activeHost = null),
        )
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, lockedNoHost, liveVoice),
        )
    }

    @Test
    fun `E Go biometric-redacted metadata snapshot keeps activeHost unblocked so locked end and refresh still work`() {
        val session = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "sess-redacted-1",
            roomId = "room-1",
            endpoint = "wss://livekit.example",
            token = "tok",
        )
        val host = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-alice")
        val aliceId = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-alice", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
            account = AccountRefDto(id = "acct-alice"),
        )
        val unlockedOrigin = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                activeHost = host,
                tenantId = "tenant-1",
                phase = "connected",
                online = true,
                identity = aliceId,
                workspaceVerified = true,
                workspaceScope = "alpha",
                workspaceGeneration = 7uL,
            ),
            activeVoiceSession = session,
        )
        val originVisit = WorkspaceVisit(unlockedOrigin.identityKey(), runtime = 1L)
        val continuation = LockedVoiceCallContinuation(
            session = session,
            roomId = "room-1",
            callerName = "Studio",
            agentId = "agent-1",
            returnChat = AppRoute.RoomChat("room-1"),
            ownerKey = unlockedOrigin.identityKey(),
        )
        val liveVoice = VoiceLiveState(sessionId = "sess-redacted-1", phase = VoiceSessionPhase.CONNECTED)

        // Engage Android biometric lock locally
        val localLocked = unlockedOrigin.withBiometricWorkspaceLock().copy(activeVoiceSession = null)

        // Exact Go biometric-redacted metadata snapshot (store.go:598-608):
        // activeHost.accountId scrubbed to "", identity=null, workspaceVerified=false, workspaceScope=null, phase="connected"
        val goRedactedCore = CoreScopeDto(
            activeHost = host.copy(accountId = ""),
            phase = "connected",
            online = true,
            biometricLocked = true,
            identity = null,
            workspaceVerified = false,
            workspaceScope = null,
            workspaceGeneration = 8uL,
        )
        val merged = checkNotNull(
            WorkspaceSnapshot(
                resp = SnapshotResponseDto(
                    ok = true,
                    rev = 50,
                    data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(goRedactedCore)),
                ),
                requested = localLocked.identityKey(),
            ).merge(localLocked),
        )

        // Biometric redaction MUST NOT misclassify host-1 into verifyingHost or restricted!
        assertNull("Go biometric redaction must not populate verifyingHost", merged.verifyingHost)
        assertFalse("Go biometric redaction must not mark workspace restricted", merged.restricted)
        assertEquals("host-1", merged.core.activeHost?.id)
        assertTrue(merged.core.biometricLocked)

        // Locked voice teardown, release, and token refresh MUST all stay enabled!
        assertTrue("canReleaseVoice must remain true after Go locked snapshot", merged.canReleaseVoice(unlockedOrigin))
        assertTrue("canTeardownVisit must remain true after Go locked snapshot", merged.canTeardownVisit(originVisit, 1L))
        assertTrue("canRefreshVoiceVisit must remain true after Go locked snapshot", merged.canRefreshVoiceVisit(originVisit, 1L))
        assertEquals(
            LockedVoiceContinuationDecision.KEEP_WAITING,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, merged, liveVoice, metadataOnlySnapshot = true, roomsHydrated = false),
        )

        // Real pairingEnded (phase="expired") while locked MUST STILL TEARDOWN and block token refresh!
        val goExpiredLocked = goRedactedCore.copy(phase = "expired")
        val mergedExpired = checkNotNull(
            WorkspaceSnapshot(
                resp = SnapshotResponseDto(
                    ok = true,
                    rev = 51,
                    data = mapOf("core" to CoreBridgeJson.encodeToJsonElement(goExpiredLocked)),
                ),
                requested = merged.identityKey(),
            ).merge(merged),
        )
        assertFalse("expired locked snapshot must block voice token refresh", mergedExpired.canRefreshVoiceVisit(originVisit, 1L))
        assertEquals(
            LockedVoiceContinuationDecision.TEARDOWN,
            LockedVoiceContinuationPolicy.evaluateSnapshot(continuation, mergedExpired, liveVoice, metadataOnlySnapshot = true, roomsHydrated = false),
        )
    }

    @Test
    fun `F kotlin dispatchVoiceRefresh discards credential if lease invalidates during IO`() {
        val host = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-alice")
        val aliceId = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-alice", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
            account = AccountRefDto(id = "acct-alice"),
        )
        val live = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                activeHost = host,
                tenantId = "tenant-1",
                phase = "connected",
                identity = aliceId,
                workspaceVerified = true,
                workspaceScope = "alpha",
                workspaceGeneration = 7uL,
            ),
        )
        val origin = WorkspaceVisit(live.identityKey(), 1L)
        var currentState = live.withBiometricWorkspaceLock()

        val resp = dispatchVoiceRefresh(
            visit = origin,
            type = "voice.refreshToken",
            payload = JsonObject(mapOf("session_id" to JsonPrimitive("vs_1"))),
            id = "ref-post-io",
            canRefresh = { currentState.canRefreshVoiceVisit(it, 1L) },
            send = { req ->
                // Simulate host expiry arriving while native voice.refreshToken IO is in flight
                currentState = currentState.copy(core = currentState.core.copy(phase = "expired"))
                ActionResponseDto(ok = true, id = req.id, data = JsonPrimitive("leaked-token"))
            },
        )
        assertFalse("credential returned after mid-IO invalidation must be discarded", resp.ok)
        assertEquals("STALE_SCOPE", resp.code)
        assertNull(resp.data)
    }

    @Test
    fun `H open voice content tap URI and matcher isolate Call A from Call B without deep-link collision`() {
        val openUriA = VoiceCallServicePolicy.buildActionUri("open", 1L, "sess_call_A")
        val openUriB = VoiceCallServicePolicy.buildActionUri("open", 2L, "sess_call_B")
        assertTrue(openUriA.startsWith("${VoiceCallForegroundService.VOICE_CALL_URI_SCHEME}://open/"))
        assertNotEquals(openUriA, openUriB)

        val reqA = VoiceCallServicePolicy.scopedRequestCode(4311, 1L, "sess_call_A")
        val reqB = VoiceCallServicePolicy.scopedRequestCode(4311, 2L, "sess_call_B")
        assertNotEquals(reqA, reqB)

        // Call B active -> stale Call A content tap does NOT match, valid Call B tap matches
        assertFalse(
            VoiceCallServicePolicy.matchesActiveCallAction(
                activeToken = 2L,
                activeSessionId = "sess_call_B",
                incomingToken = 1L,
                incomingSessionId = "sess_call_A",
            ),
        )
        assertTrue(
            VoiceCallServicePolicy.matchesActiveCallAction(
                activeToken = 2L,
                activeSessionId = "sess_call_B",
                incomingToken = 2L,
                incomingSessionId = "sess_call_B",
            ),
        )
    }

    @Test
    fun `I failed notify retry preserves activeServiceToken so visible token-1 controls stay live`() {
        val coordinator = VoiceCallNotificationCoordinator()
        val activeState = VoiceCallNotificationState(
            active = true,
            sessionId = "sess_retry_keep_tok",
            callerName = "Ops Bridge",
            muted = false,
            speakerOn = true,
            connected = true,
        )

        // 1. Initial START succeeds with token = 1
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(activeState, onStart = { _, _ -> true }, onUpdate = { _, _ -> true }, onStop = {}),
        )
        assertEquals(1L, coordinator.activeServiceToken)
        assertTrue(coordinator.serviceRunning)

        // 2. UPDATE notify() fails -> committed state cleared, serviceRunning stays true, token stays 1
        assertEquals(
            VoiceCallServiceTransition.UPDATE,
            coordinator.reconcile(
                activeState.copy(muted = true),
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> false },
                onStop = {},
            ),
        )
        assertNull(coordinator.lastCommittedState)
        assertTrue(coordinator.serviceRunning)
        assertEquals(1L, coordinator.activeServiceToken)

        // 3. Retry START ALSO fails -> activeServiceToken MUST STAY 1 so visible notification buttons never break!
        var seenRetryFailToken = -1L
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                activeState.copy(muted = true),
                onStart = { _, tok -> seenRetryFailToken = tok; false },
                onUpdate = { _, _ -> true },
                onStop = {},
            ),
        )
        assertEquals(1L, seenRetryFailToken)
        assertEquals(1L, coordinator.activeServiceToken)
        assertTrue(coordinator.serviceRunning)
        assertTrue(
            VoiceCallServicePolicy.matchesActiveCallAction(
                activeToken = coordinator.activeServiceToken,
                activeSessionId = "sess_retry_keep_tok",
                incomingToken = 1L,
                incomingSessionId = "sess_retry_keep_tok",
            ),
        )

        // 4. Subsequent retry START succeeds with same token 1, then STOP cleanly shuts down
        var seenRetryOkToken = -1L
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                activeState.copy(muted = true),
                onStart = { _, tok -> seenRetryOkToken = tok; true },
                onUpdate = { _, _ -> true },
                onStop = {},
            ),
        )
        assertEquals(1L, seenRetryOkToken)
        assertEquals(activeState.copy(muted = true), coordinator.lastCommittedState)

        var stopped = false
        assertEquals(
            VoiceCallServiceTransition.STOP,
            coordinator.reconcile(
                VoiceCallNotificationState(active = false),
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = { stopped = true },
            ),
        )
        assertTrue(stopped)
        assertFalse(coordinator.serviceRunning)
    }

    // --- Codex R3 Audit Regressions (P1-A, P1-C, P2-B, P2-G2) ---

    @Test
    fun `R4 P1-A SafeLockFrameCommitGate stays false until commit rejects stale or unredacted frames and fails closed`() {
        val gate = SafeLockFrameCommitGate()
        assertFalse(gate.isSafeFrameCommitted)

        // 1. Callback registration failure (detached view / dead VTO / thrown exception) fails closed
        assertFalse(gate.requestSafeFrameCommit(requiresRedacted = true) { false })
        assertFalse(gate.isSafeFrameCommitted)
        assertNull(gate.pendingToken)

        assertFalse(gate.requestSafeFrameCommit(requiresRedacted = true) { throw IllegalStateException("dead vto") })
        assertFalse(gate.isSafeFrameCommitted)
        assertNull(gate.pendingToken)

        // 2. Pending before frame commit MUST keep showWhenLocked=false
        var token1 = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true) { tok -> token1 = tok; true })
        assertFalse(gate.isSafeFrameCommitted)
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = false,
                safeVoiceLockFrameCommitted = gate.isSafeFrameCommitted,
            ),
        )

        // 3. Invalidating (onStop / screen-off / route exit) invalidates token1; stale callback is ignored
        assertTrue(gate.invalidate())
        assertFalse(gate.completeCommit(token = token1, stillAllowed = true, currentlyKeyguardLocked = true))
        assertFalse(gate.isSafeFrameCommitted)

        // 4. An unredacted frame (scheduled while unlocked) completing AFTER keyguard locked MUST be rejected
        var unredactedToken = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = false) { tok -> unredactedToken = tok; true })
        assertFalse(gate.completeCommit(token = unredactedToken, stillAllowed = true, currentlyKeyguardLocked = true))
        assertFalse(gate.isSafeFrameCommitted)

        // 5. Valid redacted frame commit with matching token and live safety enables showWhenLocked=true
        var redactedToken = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true) { tok -> redactedToken = tok; true })
        assertTrue(gate.completeCommit(token = redactedToken, stillAllowed = true, currentlyKeyguardLocked = true))
        assertTrue(gate.isSafeFrameCommitted)
        assertTrue(gate.committedRedacted)
        assertEquals(
            LockScreenWindowFlags(showWhenLocked = true, turnScreenOn = true),
            LockScreenVoicePolicy.resolveWindowFlags(
                hasActiveVoiceCall = true,
                isVoiceScreenVisible = true,
                isBiometricLocked = false,
                isRestricted = false,
                activityStopped = false,
                safeVoiceLockFrameCommitted = gate.isSafeFrameCommitted && gate.committedRedacted,
            ),
        )
    }

    @Test
    fun `R4 P1-C atomic Main unlock check and NativeBiometricLockSyncTracker reject stale unlock after onStop`() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { io ->
                val tracker = NativeBiometricLockSyncTracker()
                val initialLockSeq = tracker.beginSync(locked = true)
                tracker.markDispatched(initialLockSeq, locked = true, ok = true)

                val lockGen = AtomicLong(1L)
                val appInBackground = AtomicBoolean(false)
                val unlockedCallbackCount = AtomicInteger(0)
                val dispatchedLocks = java.util.Collections.synchronizedList(mutableListOf<Boolean>())
                val ioUnlockDispatched = CountDownLatch(1)
                val relockDispatched = CountDownLatch(1)
                val mainTurnDone = CountDownLatch(1)

                val uiState = java.util.concurrent.atomic.AtomicReference(
                    LingerUiState(
                        nativeCoreActive = true,
                        core = CoreScopeDto(
                            biometricLocked = true,
                            suspended = false, // Active voice call keeps core awake
                            prefs = AppPreferencesDto(biometricLock = true),
                        ),
                    ),
                )
                val scope = CoroutineScope(SupervisorJob() + main)
                try {
                    val controller = SettingsController(
                        scope = scope,
                        currentState = { uiState.get() },
                        updateState = { transform -> uiState.set(transform(uiState.get())) },
                        refresh = {},
                        showMessage = { _, _ -> },
                        strings = { "" },
                        onHostSwitched = {},
                        onSignedOut = {},
                        onBiometricUnlocked = { unlockedCallbackCount.incrementAndGet() },
                        dispatch = { type, payload ->
                            if (type == "lifecycle.setBiometricLocked") {
                                val locked = (payload as? JsonObject)?.get("locked")?.toString()?.toBooleanStrictOrNull() ?: false
                                dispatchedLocks += locked
                                if (!locked) {
                                    ioUnlockDispatched.countDown()
                                } else {
                                    relockDispatched.countDown()
                                }
                            }
                            ActionResponseDto(ok = true)
                        },
                        ioDispatcher = io,
                        mainDispatcher = main,
                        hostGeneration = { lockGen.get() },
                        biometricPromptGeneration = { lockGen.get() },
                        isAppInBackground = { appInBackground.get() },
                        reserveNativeUnlockSeq = { tracker.reserveUnlock() },
                        commitNativeUnlockedIfReserved = { reservedSeq ->
                            tracker.commitUnlockedIfReserved(reservedSeq)
                        },
                        cancelNativeUnlockReservation = { reservedSeq ->
                            tracker.cancelUnlockReservation(reservedSeq)
                        },
                    )

                    // Launch unlock on Main and hold the single-threaded Main executor until IO
                    // completes lifecycle.setBiometricLocked(false), passes its post-IO check,
                    // and enqueues withContext(mainDispatcher) behind this Main turn; THEN run
                    // onStop() atomically on Main right before the queued unlock commit runs!
                    val onStopSeq = AtomicLong(0L)
                    main.executor.execute {
                        controller.reportBiometricUnlocked(promptGeneration = 1L)
                        assertTrue(ioUnlockDispatched.await(2, TimeUnit.SECONDS))
                        Thread.sleep(30L)
                        appInBackground.set(true)
                        lockGen.incrementAndGet()
                        onStopSeq.set(tracker.beginSync(locked = true))
                        mainTurnDone.countDown()
                    }
                    assertTrue(mainTurnDone.await(3, TimeUnit.SECONDS))

                    // Wait for IO re-lock after Main rejects the stale unlock
                    assertTrue("Expected Go re-lock after stale Main unlock rejection", relockDispatched.await(2, TimeUnit.SECONDS))

                    // Verify UI stayed locked, callback did not fire, tracker STILL wants locked,
                    // and onStop's syncSeq is STILL eligible to dispatch!
                    assertTrue(uiState.get().core.biometricLocked)
                    assertEquals(0, unlockedCallbackCount.get())
                    assertTrue(tracker.isDesiredLocked)
                    assertTrue(tracker.shouldDispatch(onStopSeq.get(), locked = true, currentUiLocked = true))
                    assertEquals(listOf(false, true), dispatchedLocks.toList())
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    @Test
    fun `R4 P2-B BiometricPromptRoundTripTracker preserves single owned credential Activity stop and rejects second stop or unresolved return`() {
        val tracker = BiometricPromptRoundTripTracker()

        // 1. Explicit API 26-28 ConfirmDeviceCredential Activity onStop() preserves launched generation G1
        val l1 = checkNotNull(tracker.requestPromptLaunch(generation = 1L, ownedCredentialActivityLaunch = true))
        assertFalse("First owned credential stop must not bump generation", tracker.onActivityStop(isChangingConfigurations = false))
        assertTrue(tracker.isAwaitingCredentialReturn())
        assertEquals(1L, tracker.onPromptTerminalCallback(attemptId = l1.attemptId, succeeded = true).verifiedGeneration)
        assertFalse(tracker.promptInFlight)

        // 2. Second onStop() (e.g. Home bounce) MUST bump generation and invalidate prompt
        val l2 = checkNotNull(tracker.requestPromptLaunch(generation = 5L, ownedCredentialActivityLaunch = true))
        assertFalse(tracker.onActivityStop(isChangingConfigurations = false))
        assertTrue("Second onStop must bump generation", tracker.onActivityStop(isChangingConfigurations = false))
        assertNull("Stale callback after second onStop must be rejected", tracker.onPromptTerminalCallback(attemptId = l2.attemptId, succeeded = true).verifiedGeneration)

        // 3. User leaves credential screen and returns to onResume() with NO success callback -> expires & bumps
        val l3 = checkNotNull(tracker.requestPromptLaunch(generation = 9L, ownedCredentialActivityLaunch = true))
        assertFalse(tracker.onActivityStop(isChangingConfigurations = false))
        assertTrue(tracker.isAwaitingCredentialReturn())
        assertTrue("Unresolved return must expire and bump generation", tracker.expireUnresolvedCredentialReturn(l3.attemptId))
        assertNull("Callback after unresolved return must be rejected", tracker.onPromptTerminalCallback(attemptId = l3.attemptId, succeeded = true).verifiedGeneration)

        // 4. In-process BiometricPrompt (API 29+ OR API 26-28 fingerprint): every onStop() bumps generation immediately
        val l4 = checkNotNull(tracker.requestPromptLaunch(generation = 12L, ownedCredentialActivityLaunch = false))
        assertTrue("In-process BiometricPrompt onStop must immediately bump generation", tracker.onActivityStop(isChangingConfigurations = false))
        assertNull(tracker.onPromptTerminalCallback(attemptId = l4.attemptId, succeeded = true).verifiedGeneration)
    }

    @Test
    fun `R4 P2-G2 dispatchVoicePrepare withholds grant and dispatches voice endSession when Kotlin visit locks mid-IO`() {
        val host = HostProfileDto(id = "host-1", name = "Studio", tenantId = "tenant-1", accountId = "acct-alice")
        val aliceId = CurrentIdentityDto(
            actors = listOf(ActorDto(id = "actor-alice", tenantId = "tenant-1", kind = "human", displayName = "Alice")),
            account = AccountRefDto(id = "acct-alice"),
        )
        val unlocked = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                activeHost = host,
                tenantId = "tenant-1",
                phase = "connected",
                online = true,
                identity = aliceId,
                workspaceVerified = true,
                workspaceScope = "alpha",
                workspaceGeneration = 7uL,
            ),
        )
        var currentState = unlocked
        val originVisit = WorkspaceVisit(unlocked.identityKey(), runtime = 1L)
        val sentRequests = mutableListOf<ActionRequestDto>()

        val preparedDto = VoicePreparedSessionDto(
            allowed = true,
            sessionId = "vs_orphan_g2",
            roomId = "room-1",
            endpoint = "wss://livekit.example",
            token = "secret-livekit-jwt",
            demo = false,
        )

        val resp = dispatchVoicePrepare(
            visit = originVisit,
            payload = JsonObject(mapOf("room_id" to JsonPrimitive("room-1"), "purpose" to JsonPrimitive("live"))),
            id = "prep-g2",
            canCommit = { visit, type ->
                currentState.identityKey() == visit.owner && currentState.canAccessContent(type)
            },
            send = { req ->
                sentRequests += req
                // Simulate local onStop biometric lock scrubbing Kotlin UI right while Go HTTP returns ok!
                currentState = currentState.withBiometricWorkspaceLock()
                ActionResponseDto(
                    ok = true,
                    id = req.id,
                    data = CoreBridgeJson.encodeToJsonElement(preparedDto),
                )
            },
            onOrphanPreparedSession = { staleVisit, orphanSessionId ->
                dispatchTeardown(
                    visit = staleVisit,
                    type = "voice.endSession",
                    payload = JsonObject(mapOf("session_id" to JsonPrimitive(orphanSessionId))),
                    id = null,
                    canTeardown = { currentState.canTeardownVisit(it, 1L) },
                    send = { endReq ->
                        sentRequests += endReq
                        ActionResponseDto(ok = true)
                    },
                )
            },
        )

        // Grant MUST be withheld from LiveKit (STALE_SCOPE, data == null)
        assertFalse(resp.ok)
        assertEquals("STALE_SCOPE", resp.code)
        assertNull(resp.data)

        // Exact orphaned session_id MUST have been closed via voice.endSession carrying original visit stamp!
        assertEquals(2, sentRequests.size)
        assertEquals("voice.prepareSession", sentRequests[0].type)
        assertEquals("voice.endSession", sentRequests[1].type)
        assertEquals("alpha", sentRequests[1].workspaceScope)
        assertEquals(7uL, sentRequests[1].workspaceGeneration)
        assertTrue(sentRequests[1].payload.toString().contains("vs_orphan_g2"))
    }

    // --- Codex R4 Audit Regressions (P1-A, P1-NEW, P2-B, P2-NEW) ---

    @Test
    fun `R5 P1-A SafeLockFrameCommitGate rejects undrawn cancel detached view and session switch`() {
        val gate = SafeLockFrameCommitGate()

        // 1. API 26-28 cancelDraw (drawObserved=false) MUST NOT enable showWhenLocked
        var tokDraw = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true, activeSessionId = "sess_A") { tok -> tokDraw = tok; true })
        assertFalse(
            gate.completeCommit(
                token = tokDraw,
                stillAllowed = true,
                currentlyKeyguardLocked = true,
                activeSessionId = "sess_A",
                viewAttached = true,
                drawObserved = false,
            ),
        )
        assertFalse(gate.isSafeFrameCommitted)

        // 2. Detached window (viewAttached=false) at completion fails closed
        var tokDetach = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true, activeSessionId = "sess_A") { tok -> tokDetach = tok; true })
        assertFalse(
            gate.completeCommit(
                token = tokDetach,
                stillAllowed = true,
                currentlyKeyguardLocked = true,
                activeSessionId = "sess_A",
                viewAttached = false,
                drawObserved = true,
            ),
        )
        assertFalse(gate.isSafeFrameCommitted)

        // 3. Valid redacted draw for sess_A commits, then switching to sess_B immediately invalidates!
        var tokA = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true, activeSessionId = "sess_A") { tok -> tokA = tok; true })
        assertTrue(
            gate.completeCommit(
                token = tokA,
                stillAllowed = true,
                currentlyKeyguardLocked = true,
                activeSessionId = "sess_A",
                viewAttached = true,
                drawObserved = true,
            ),
        )
        assertTrue(gate.isCommittedFor(requiresRedacted = true, activeSessionId = "sess_A"))
        assertFalse(gate.isCommittedFor(requiresRedacted = true, activeSessionId = "sess_B"))
        assertTrue(gate.invalidateIfContextChanged(requiresRedacted = true, activeSessionId = "sess_B"))
        assertFalse(gate.isSafeFrameCommitted)

        // 4. Session change while commit for sess_A is pending rejects sess_A callback when sess_B is active
        var tokPendingA = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true, activeSessionId = "sess_A") { tok -> tokPendingA = tok; true })
        assertFalse(
            gate.completeCommit(
                token = tokPendingA,
                stillAllowed = true,
                currentlyKeyguardLocked = true,
                activeSessionId = "sess_B",
                viewAttached = true,
                drawObserved = true,
            ),
        )
        assertFalse(gate.isSafeFrameCommitted)
    }

    @Test
    fun `R5 P1-NEW delayed callback from superseded attempt A never consumes or clobbers retry attempt B`() {
        val tracker = BiometricPromptRoundTripTracker()

        // 1. Launch attempt A (id=1, gen=11), then onStop invalidates it while terminal callback drains
        val attemptA = checkNotNull(tracker.requestPromptLaunch(generation = 11L, ownedCredentialActivityLaunch = false))
        assertEquals(1L, attemptA.attemptId)
        assertEquals(11L, attemptA.generation)
        assertTrue(tracker.onActivityStop(isChangingConfigurations = false))
        assertTrue("Must remain awaiting A terminal callback", tracker.isAwaitingBiometricTerminalCallback())

        // 2. Drain A's terminal callback as cancelled (not active -> null verifiedGeneration), then launch B
        val drainA = tracker.onPromptTerminalCallback(attemptId = attemptA.attemptId, succeeded = false)
        assertNull(drainA.verifiedGeneration)
        assertFalse(drainA.launchAttemptWasActive)
        assertFalse(tracker.isAwaitingBiometricTerminalCallback())

        val attemptB = checkNotNull(tracker.requestPromptLaunch(generation = 12L, ownedCredentialActivityLaunch = false))
        assertEquals(2L, attemptB.attemptId)
        assertEquals(12L, attemptB.generation)
        assertTrue(tracker.isAttemptActive(attemptB.attemptId))
        assertFalse(tracker.isAttemptActive(attemptA.attemptId))

        // 3. Duplicate/delayed callback from superseded attempt A (id=1) MUST return null
        //    AND leave attempt B completely untouched!
        val staleA = tracker.onPromptTerminalCallback(attemptId = attemptA.attemptId, succeeded = true)
        assertNull(staleA.verifiedGeneration)
        assertFalse(staleA.launchAttemptWasActive)
        assertTrue("Superseded attempt A must not clobber active attempt B", tracker.isAttemptActive(attemptB.attemptId))
        assertTrue(tracker.promptInFlight)

        // 4. Real onAuthenticationSucceeded from attempt B (id=2) succeeds with gen=12!
        val doneB = tracker.onPromptTerminalCallback(attemptId = attemptB.attemptId, succeeded = true)
        assertEquals(12L, doneB.verifiedGeneration)
        assertTrue(doneB.launchAttemptWasActive)
        assertFalse(tracker.promptInFlight)
    }

    @Test
    fun `R5 P2-B API 26-28 idle credential onStop preserves biometricPromptGeneration across revokeHostWork bump`() = runBlocking {
        val hostGen = AtomicLong(1L) // bumped by revokeHostWork() during idle background suspension
        val promptGen = AtomicLong(1L) // dedicated biometricPromptGeneration
        val appInBackground = AtomicBoolean(false)
        val unlockedCount = AtomicInteger(0)
        val tracker = BiometricPromptRoundTripTracker()
        var uiState = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = true,
                suspended = false,
                prefs = AppPreferencesDto(biometricLock = true),
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = SettingsController(
                scope = scope,
                currentState = { uiState },
                updateState = { transform -> uiState = transform(uiState) },
                refresh = {},
                showMessage = { _, _ -> },
                strings = { "" },
                onHostSwitched = {},
                onSignedOut = {},
                onBiometricUnlocked = { unlockedCount.incrementAndGet() },
                dispatch = { _, _ -> ActionResponseDto(ok = true) },
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
                hostGeneration = { hostGen.get() },
                biometricPromptGeneration = { promptGen.get() },
                isAppInBackground = { appInBackground.get() },
            )

            // 1. Launch explicit ConfirmDeviceCredential PIN Activity on API 28 while idle
            val launch = checkNotNull(tracker.requestPromptLaunch(generation = promptGen.get(), ownedCredentialActivityLaunch = true))

            // 2. ConfirmDeviceCredential Activity triggers MainActivity.onStop():
            //    - tracker absorbs single credential stop (bumpPromptGen = false)
            //    - idle suspension runs revokeHostWork(), which bumps hostGen (1 -> 2),
            //      while dedicated promptGen remains 1!
            val bumpPromptGen = tracker.onActivityStop(isChangingConfigurations = false)
            assertFalse(bumpPromptGen)
            appInBackground.set(true)
            hostGen.incrementAndGet() // revokeHostWork() bump!
            uiState = uiState.copy(core = uiState.core.copy(suspended = true))

            // 3. User enters valid PIN -> onStart clears background/suspended -> ActivityResult arrives
            appInBackground.set(false)
            uiState = uiState.copy(core = uiState.core.copy(suspended = false))
            val verifiedGen = tracker.onPromptTerminalCallback(attemptId = launch.attemptId, succeeded = true).verifiedGeneration
            assertEquals(1L, verifiedGen)
            controller.reportBiometricUnlocked(promptGeneration = checkNotNull(verifiedGen))

            assertFalse("Valid API 28 idle PIN unlock must succeed even though hostGen bumped", uiState.core.biometricLocked)
            assertEquals(1, unlockedCount.get())

            // 4. Contrast: unrelated background onStop on in-process BiometricPrompt bumps promptGen and rejects stale callback
            uiState = uiState.copy(core = uiState.core.copy(biometricLocked = true))
            val launch2 = checkNotNull(tracker.requestPromptLaunch(generation = promptGen.get(), ownedCredentialActivityLaunch = false))
            assertTrue(tracker.onActivityStop(isChangingConfigurations = false))
            promptGen.incrementAndGet()
            controller.reportBiometricUnlocked(promptGeneration = launch2.generation)
            assertTrue(uiState.core.biometricLocked)
            assertEquals(1, unlockedCount.get())
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `R5 P2-NEW reserveUnlock under snapshotLock retires older pending lock N preventing native-UI split-brain`() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { ioUnlock ->
                Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { ioOldLock ->
                    val snapshotLock = Any()
                    val tracker = NativeBiometricLockSyncTracker()
                    // Pending older lock with seq N (not yet executed on IO)
                    val oldLockSeq = tracker.beginSync(locked = true)
                    val promptGen = AtomicLong(1L)
                    val nativeLocked = AtomicBoolean(true)
                    val unlockedCallbacks = AtomicInteger(0)
                    val ioUnlockDone = CountDownLatch(1)
                    val oldLockChecked = CountDownLatch(1)
                    val releaseMain = CountDownLatch(1)
                    val mainCommitObserved = CountDownLatch(1)

                    val uiState = java.util.concurrent.atomic.AtomicReference(
                        LingerUiState(
                            nativeCoreActive = true,
                            core = CoreScopeDto(
                                biometricLocked = true,
                                suspended = false,
                                prefs = AppPreferencesDto(biometricLock = true),
                            ),
                        ),
                    )
                    val scope = CoroutineScope(SupervisorJob() + main)
                    try {
                        val controller = SettingsController(
                            scope = scope,
                            currentState = { uiState.get() },
                            updateState = { transform -> uiState.set(transform(uiState.get())) },
                            refresh = {},
                            showMessage = { _, _ -> },
                            strings = { "" },
                            onHostSwitched = {},
                            onSignedOut = {},
                            onBiometricUnlocked = {
                                unlockedCallbacks.incrementAndGet()
                                mainCommitObserved.countDown()
                            },
                            dispatch = { type, payload ->
                                if (type == "lifecycle.setBiometricLocked") {
                                    val locked = (payload as? JsonObject)?.get("locked")?.toString()?.toBooleanStrictOrNull() ?: false
                                    nativeLocked.set(locked)
                                    if (!locked) ioUnlockDone.countDown()
                                }
                                ActionResponseDto(ok = true)
                            },
                            ioDispatcher = ioUnlock,
                            mainDispatcher = main,
                            biometricPromptGeneration = { promptGen.get() },
                            serializeSnapshotChange = { block -> synchronized(snapshotLock) { block() } },
                            isAppInBackground = { false },
                            reserveNativeUnlockSeq = { tracker.reserveUnlock() },
                            commitNativeUnlockedIfReserved = { seq -> tracker.commitUnlockedIfReserved(seq) },
                            cancelNativeUnlockReservation = { seq -> tracker.cancelUnlockReservation(seq) },
                        )

                        // 1. Hold Main paused while unlock reserves seq N+1 and runs native unlock under snapshotLock!
                        main.executor.execute {
                            controller.reportBiometricUnlocked(promptGeneration = 1L)
                            assertTrue(releaseMain.await(3, TimeUnit.SECONDS))
                        }
                        assertTrue("Native unlock did not run", ioUnlockDone.await(2, TimeUnit.SECONDS))

                        // 2. While Main is STILL paused (uiLocked == true!), older pending lock N acquires
                        //    snapshotLock — because reserveUnlock advanced latestSeq to N+1, shouldDispatch(N)
                        //    MUST return false and retire older lock N cleanly without re-locking Go!
                        ioOldLock.executor.execute {
                            synchronized(snapshotLock) {
                                if (tracker.shouldDispatch(oldLockSeq, locked = true, currentUiLocked = uiState.get().core.biometricLocked)) {
                                    nativeLocked.set(true)
                                }
                            }
                            oldLockChecked.countDown()
                        }
                        assertTrue("Older lock worker did not run", oldLockChecked.await(2, TimeUnit.SECONDS))

                        // 3. Release Main so unlock commits -> BOTH nativeLocked AND uiLocked MUST agree (false, false)!
                        releaseMain.countDown()
                        assertTrue("Main unlock did not commit", mainCommitObserved.await(2, TimeUnit.SECONDS))

                        assertFalse("Go must remain unlocked (zero split-brain)", nativeLocked.get())
                        assertFalse("UI must be unlocked (zero split-brain)", uiState.get().core.biometricLocked)
                        assertEquals(1, unlockedCallbacks.get())
                        assertFalse(tracker.isDesiredLocked)
                    } finally {
                        scope.cancel()
                    }
                }
            }
        }
    }

    // --- Codex R5 Audit Regressions (P1-A, P1-NEW, P2-B, P2-NEW) ---

    @Test
    fun `R6 P1-A switching from committed Call A to uncommitted Call B immediately clears applied window flags`() {
        val gate = SafeLockFrameCommitGate()
        var applied = LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false)

        fun applyFlags(flags: LockScreenWindowFlags) {
            if (applied != flags) {
                applied = flags
            }
        }

        fun syncFlags(sessionId: String?, requiresRedacted: Boolean) {
            gate.invalidateIfContextChanged(requiresRedacted = requiresRedacted, activeSessionId = sessionId)
            applyFlags(
                LockScreenVoicePolicy.resolveWindowFlags(
                    hasActiveVoiceCall = sessionId != null,
                    isVoiceScreenVisible = sessionId != null,
                    isBiometricLocked = false,
                    isRestricted = false,
                    activityStopped = false,
                    safeVoiceLockFrameCommitted = gate.isCommittedFor(
                        requiresRedacted = requiresRedacted,
                        activeSessionId = sessionId,
                    ),
                ),
            )
        }

        // 1. Initial emission for Call A before commit -> applied == (false, false)
        var tokA = -1L
        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true, activeSessionId = "sess_A") { tok -> tokA = tok; true })
        syncFlags("sess_A", requiresRedacted = true)
        assertEquals(LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false), applied)

        // 2. Call A commits its redacted frame directly -> applied == (true, true)
        assertTrue(
            gate.completeCommit(
                token = tokA,
                stillAllowed = true,
                currentlyKeyguardLocked = true,
                activeSessionId = "sess_A",
                viewAttached = true,
                drawObserved = true,
            ),
        )
        syncFlags("sess_A", requiresRedacted = true)
        assertEquals(LockScreenWindowFlags(showWhenLocked = true, turnScreenOn = true), applied)

        // 3. Switch to Call B: even without distinctUntilChanged suppression, invalidation + B registration
        //    MUST synchronously clear applied flags back to (false, false) BEFORE Call B commits!
        var tokB = -1L
        assertTrue(gate.invalidateIfContextChanged(requiresRedacted = true, activeSessionId = "sess_B"))
        syncFlags("sess_B", requiresRedacted = true)
        assertEquals(LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false), applied)

        assertTrue(gate.requestSafeFrameCommit(requiresRedacted = true, activeSessionId = "sess_B") { tok -> tokB = tok; true })
        syncFlags("sess_B", requiresRedacted = true)
        assertEquals(LockScreenWindowFlags(showWhenLocked = false, turnScreenOn = false), applied)

        // 4. Only once Call B's real draw/commit callback completes do window flags re-enable!
        assertTrue(
            gate.completeCommit(
                token = tokB,
                stillAllowed = true,
                currentlyKeyguardLocked = true,
                activeSessionId = "sess_B",
                viewAttached = true,
                drawObserved = true,
            ),
        )
        syncFlags("sess_B", requiresRedacted = true)
        assertEquals(LockScreenWindowFlags(showWhenLocked = true, turnScreenOn = true), applied)
    }

    @Test
    fun `R6 P1-NEW retry B is never constructed while cancelled attempt A terminal callback is still draining`() {
        val tracker = BiometricPromptRoundTripTracker()
        var promptGeneration = 10L
        var biometricPromptConstructed = 0
        // Simulates AndroidX Biometric 1.1.0 single Activity-scoped BiometricViewModel.mClientCallback
        var sharedViewModelCallback: ((Boolean) -> Unit)? = null
        val unlockedGenerations = mutableListOf<Long>()

        fun launchOrQueuePrompt() {
            val launch = tracker.requestPromptLaunch(
                generation = promptGeneration,
                ownedCredentialActivityLaunch = false,
            ) ?: return // Deferred until prior prompt's terminal callback drains!
            biometricPromptConstructed += 1
            sharedViewModelCallback = { succeeded ->
                val outcome = tracker.onPromptTerminalCallback(attemptId = launch.attemptId, succeeded = succeeded)
                if (outcome.verifiedGeneration != null) {
                    unlockedGenerations += outcome.verifiedGeneration
                } else if (outcome.shouldLaunchPendingRetry) {
                    launchOrQueuePrompt()
                }
            }
        }

        // 1. Attempt A launched (gen=10, attemptId=1)
        launchOrQueuePrompt()
        assertEquals(1, biometricPromptConstructed)
        assertEquals(1L, tracker.awaitingBiometricTerminalAttemptId)

        // 2. onStop() invalidates attempt A and bumps generation (10 -> 11), while A's queued callback is still in flight
        assertTrue(tracker.onActivityStop(isChangingConfigurations = false))
        promptGeneration += 1L
        assertTrue(tracker.isAwaitingBiometricTerminalCallback())

        // 3. User returns and requests retry B BEFORE A's queued BiometricFragment$9 callback drains:
        //    BiometricPrompt B MUST NOT be constructed yet, so sharedViewModelCallback STILL belongs to A!
        launchOrQueuePrompt()
        launchOrQueuePrompt() // repeated taps coalesce cleanly
        assertEquals("BiometricPrompt B must not rebind BiometricViewModel before A drains", 1, biometricPromptConstructed)
        assertTrue(tracker.pendingRetryAfterTerminal)

        // 4. A's delayed onAuthenticationSucceeded runs through sharedViewModelCallback:
        //    A's stale success is DISCARDED (0 unlocks!), THEN B constructs cleanly with fresh attemptId=2 & gen=11!
        checkNotNull(sharedViewModelCallback).invoke(true)
        assertTrue("Delayed success from cancelled A must NEVER unlock", unlockedGenerations.isEmpty())
        assertEquals("Retry B must construct strictly after A drained", 2, biometricPromptConstructed)
        assertEquals(2L, tracker.activeAttemptId)
        assertEquals(11L, tracker.launchedGeneration)

        // 5. Real authentication on B succeeds with gen=11!
        checkNotNull(sharedViewModelCallback).invoke(true)
        assertEquals(listOf(11L), unlockedGenerations)
        assertFalse(tracker.isAwaitingBiometricTerminalCallback())
    }

    @Test
    fun `R6 P2-B API 28 biometric fingerprint prompt Home stop bumps generation while explicit ConfirmDeviceCredential exempts single stop`() {
        val tracker = BiometricPromptRoundTripTracker()

        // 1. API 28 in-process BIOMETRIC_WEAK fingerprint prompt (ownedCredentialActivityLaunch = false):
        //    pressing Home MUST immediately bump generation and reject delayed success!
        val fpLaunch = checkNotNull(
            tracker.requestPromptLaunch(generation = 20L, ownedCredentialActivityLaunch = false),
        )
        assertTrue(
            "Home onStop during API 28 biometric prompt MUST bump generation",
            tracker.onActivityStop(isChangingConfigurations = false),
        )
        assertFalse(tracker.isAwaitingCredentialReturn())
        assertNull(
            "Delayed fingerprint success after Home onStop MUST be rejected",
            tracker.onPromptTerminalCallback(attemptId = fpLaunch.attemptId, succeeded = true).verifiedGeneration,
        )

        // 2. Explicit API 28 KeyguardManager.createConfirmDeviceCredentialIntent launch
        //    (ownedCredentialActivityLaunch = true): single non-config onStop preserves generation!
        val credLaunch = checkNotNull(
            tracker.requestPromptLaunch(generation = 21L, ownedCredentialActivityLaunch = true),
        )
        assertFalse(
            "Single onStop for owned ConfirmDeviceCredential Activity must preserve generation",
            tracker.onActivityStop(isChangingConfigurations = false),
        )
        assertTrue(tracker.isAwaitingCredentialReturn())
        assertEquals(
            21L,
            tracker.onPromptTerminalCallback(attemptId = credLaunch.attemptId, succeeded = true).verifiedGeneration,
        )
    }

    @Test
    fun `R6 P2-NEW stale compensating native relock after Main unlock rejection cannot clobber newer unlock B`() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            Executors.newFixedThreadPool(2).asCoroutineDispatcher().use { ioPool ->
                val snapshotLock = Any()
                val tracker = NativeBiometricLockSyncTracker()
                val initialLockSeq = tracker.beginSync(locked = true)
                tracker.markDispatched(initialLockSeq, locked = true, ok = true)

                val promptGen = AtomicLong(1L)
                val appInBackground = AtomicBoolean(false)
                val nativeLocked = AtomicBoolean(true)
                val unlockedCallbacks = AtomicInteger(0)

                val unlockAIODone = CountDownLatch(1)
                val aCompensationAtGate = CountDownLatch(1)
                val allowACompensationToRun = CountDownLatch(1)
                val aCompensationFinished = CountDownLatch(1)
                val unlockBIODone = CountDownLatch(1)
                val unlockBCommitted = CountDownLatch(1)
                val snapshotCallIndex = AtomicInteger(0)
                val compensatingLockDispatched = AtomicBoolean(false)

                val uiState = java.util.concurrent.atomic.AtomicReference(
                    LingerUiState(
                        nativeCoreActive = true,
                        core = CoreScopeDto(
                            biometricLocked = true,
                            suspended = false,
                            prefs = AppPreferencesDto(biometricLock = true),
                        ),
                    ),
                )
                val scope = CoroutineScope(SupervisorJob() + main)
                try {
                    val controller = SettingsController(
                        scope = scope,
                        currentState = { uiState.get() },
                        updateState = { transform -> uiState.set(transform(uiState.get())) },
                        refresh = {},
                        showMessage = { _, _ -> },
                        strings = { "" },
                        onHostSwitched = {},
                        onSignedOut = {},
                        onBiometricUnlocked = {
                            unlockedCallbacks.incrementAndGet()
                            unlockBCommitted.countDown()
                        },
                        dispatch = { type, payload ->
                            if (type == "lifecycle.setBiometricLocked") {
                                val locked = (payload as? JsonObject)?.get("locked")?.toString()?.toBooleanStrictOrNull() ?: false
                                nativeLocked.set(locked)
                                if (!locked) {
                                    if (unlockAIODone.count > 0) unlockAIODone.countDown()
                                    else unlockBIODone.countDown()
                                } else {
                                    compensatingLockDispatched.set(true)
                                }
                            }
                            ActionResponseDto(ok = true)
                        },
                        ioDispatcher = ioPool,
                        mainDispatcher = main,
                        biometricPromptGeneration = { promptGen.get() },
                        serializeSnapshotChange = { block ->
                            val callNum = snapshotCallIndex.incrementAndGet()
                            if (callNum == 2) {
                                // Call 2 is strictly A's post-Main compensating lock: park it right
                                // before snapshotLock until B reserves & unlocks Go!
                                aCompensationAtGate.countDown()
                                assertTrue(allowACompensationToRun.await(3, TimeUnit.SECONDS))
                                synchronized(snapshotLock) { block() }
                                aCompensationFinished.countDown()
                            } else {
                                synchronized(snapshotLock) { block() }
                            }
                        },
                        isAppInBackground = { appInBackground.get() },
                        reserveNativeUnlockSeq = { tracker.reserveUnlock() },
                        commitNativeUnlockedIfReserved = { seq -> tracker.commitUnlockedIfReserved(seq) },
                        cancelNativeUnlockReservation = { seq -> tracker.cancelUnlockReservation(seq) },
                        requestCompensatingNativeLockSeq = { rejectedSeq ->
                            tracker.cancelUnlockAndRequestCompensatingLock(rejectedSeq)
                        },
                        shouldDispatchCompensatingNativeLock = { lockSeq, uiLocked ->
                            tracker.shouldDispatch(seq = lockSeq, locked = true, currentUiLocked = uiLocked)
                        },
                        markCompensatingNativeLockDispatched = { lockSeq, ok ->
                            tracker.markDispatched(seq = lockSeq, locked = true, ok = ok)
                        },
                    )

                    // 1. Start Unlock A (gen=1); hold Main so onStop (seq N+2) runs before A's Main commit
                    main.executor.execute {
                        controller.reportBiometricUnlocked(promptGeneration = 1L)
                        assertTrue(unlockAIODone.await(2, TimeUnit.SECONDS))
                        Thread.sleep(30L)
                        // onStop() advances tracker to seq N+2 (desiredLocked=true) and bumps promptGen=2
                        appInBackground.set(true)
                        promptGen.incrementAndGet()
                        tracker.beginSync(locked = true)
                    }

                    // 2. Wait until A's Main block rejected A and A's compensating lock is parked at snapshotLock
                    assertTrue("A compensating lock did not reach gate", aCompensationAtGate.await(3, TimeUnit.SECONDS))

                    // 3. User returns and runs Unlock B (gen=2), holding Main paused BEFORE B's Main commit
                    //    so uiLocked is STILL true while A's stale compensating lock runs inside snapshotLock!
                    val bMainPreCommitChecked = CountDownLatch(1)
                    main.executor.execute {
                        appInBackground.set(false)
                        controller.reportBiometricUnlocked(promptGeneration = 2L)
                        assertTrue("Unlock B must reserve and unlock Go", unlockBIODone.await(2, TimeUnit.SECONDS))
                        assertTrue("UI must still be locked before B commits on Main", uiState.get().core.biometricLocked)
                        // Release A's stale compensating lock right now while uiLocked == true!
                        allowACompensationToRun.countDown()
                        assertTrue("A compensating lock must finish under snapshotLock", aCompensationFinished.await(3, TimeUnit.SECONDS))
                        bMainPreCommitChecked.countDown()
                    }
                    assertTrue(bMainPreCommitChecked.await(3, TimeUnit.SECONDS))

                    // 4. B commits on Main -> BOTH Go and UI MUST be unlocked with ZERO split-brain!
                    assertTrue("Unlock B must commit on Main", unlockBCommitted.await(3, TimeUnit.SECONDS))
                    assertFalse("Stale A compensating lock must NOT dispatch to Go", compensatingLockDispatched.get())
                    assertFalse("Go must stay unlocked after stale A compensation is dropped", nativeLocked.get())
                    assertFalse("UI must be unlocked", uiState.get().core.biometricLocked)
                    assertFalse("Tracker desiredLocked must be false", tracker.isDesiredLocked)
                    assertEquals(1, unlockedCallbacks.get())
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    // --- Codex R6 Audit Regressions (P1, P2-1) ---

    @Test
    fun `R7 P1 ViewModel-hosted BiometricPromptRoundTripTracker survives config recreation and prevents callback rebind`() {
        // Shared across Activity #1 -> rotation -> Activity #2 (same ViewModelStore lifetime
        // as AndroidX Biometric 1.1.0 BiometricViewModel).
        val viewModelTracker = BiometricPromptRoundTripTracker()
        var promptGeneration = 10L
        var biometricPromptConstructed = 0
        var sharedBiometricViewModelCallback: ((Boolean) -> Unit)? = null
        val unlockedGenerations = mutableListOf<Long>()
        var onTerminalDrainedListener: ((Boolean) -> Unit)? = null

        var activity1Destroyed = false
        var activity2DeferredScheduled = false
        val activity2DeferController = BiometricDeferredLaunchController()
        var biometricFragmentPresent = false

        fun launchPromptOnActivity(isActivity2: Boolean) {
            val launch = viewModelTracker.requestPromptLaunch(
                generation = promptGeneration,
                ownedCredentialActivityLaunch = false,
            ) ?: return
            biometricPromptConstructed += 1
            biometricFragmentPresent = true
            sharedBiometricViewModelCallback = { succeeded ->
                val outcome = viewModelTracker.onPromptTerminalCallback(
                    attemptId = launch.attemptId,
                    succeeded = succeeded,
                )
                if (outcome.launchAttemptWasActive) {
                    if (outcome.verifiedGeneration != null) {
                        unlockedGenerations += outcome.verifiedGeneration
                    }
                } else if (outcome.shouldLaunchPendingRetry) {
                    // Destroyed Activity #1 delegates strictly to live Activity #2 via ViewModel
                    // listener and NEVER constructs B synchronously inside A's callback!
                    onTerminalDrainedListener?.invoke(outcome.pendingRetryUseCredential)
                }
            }
            if (isActivity2) {
                activity2DeferredScheduled = false
            }
        }

        // 1. Activity #1 launches attempt A (gen=10, attemptId=1)
        launchPromptOnActivity(isActivity2 = false)
        assertEquals(1, biometricPromptConstructed)
        assertEquals(1L, viewModelTracker.awaitingBiometricTerminalAttemptId)

        // 2. Configuration recreation (rotation): Activity #1 onStop invalidates A & bumps gen (10 -> 11),
        //    preserving awaitingBiometricTerminalAttemptId=1; onDestroy(isChangingConfigurations=true)
        //    does NOT reset viewModelTracker!
        assertTrue(viewModelTracker.onActivityStop(isChangingConfigurations = true))
        promptGeneration += 1L
        activity1Destroyed = true
        assertTrue(activity1Destroyed)
        assertEquals(1L, viewModelTracker.awaitingBiometricTerminalAttemptId)

        // 3. Activity #2 recreates, attaches live listener, and attempts to launch B (gen=11)
        //    while A's delayed BiometricFragment$9 callback has not yet executed.
        var scheduleToken = 0L
        onTerminalDrainedListener = { useCredential ->
            activity2DeferredScheduled = true
            scheduleToken = activity2DeferController.schedule(useCredential = useCredential)
        }
        assertNull(
            "Activity #2 MUST defer B while A's terminal callback is pending across config change",
            viewModelTracker.requestPromptLaunch(generation = promptGeneration, ownedCredentialActivityLaunch = false),
        )
        assertEquals("B must NOT overwrite BiometricViewModel.clientCallback", 1, biometricPromptConstructed)
        assertTrue(viewModelTracker.pendingRetryAfterTerminal)

        // 4. Delayed BiometricFragment$9.run() delivers A's stale success=true:
        //    A's callback discards stale success (0 unlocks!), clears awaiting=0, and schedules Activity #2 retry.
        checkNotNull(sharedBiometricViewModelCallback).invoke(true)
        assertTrue("Delayed A success after config change MUST be rejected", unlockedGenerations.isEmpty())
        assertEquals(0L, viewModelTracker.awaitingBiometricTerminalAttemptId)
        assertTrue("Activity #2 deferred launch must be scheduled, NOT run synchronously", activity2DeferredScheduled)
        assertEquals("B must NOT be constructed synchronously inside A's callback", 1, biometricPromptConstructed)

        // 5. Old BiometricFragment A is still attached on tick 1 (awaiting == 0) -> requests cleanup;
        //    removes before tick 2 -> LAUNCH B!
        assertEquals(
            DeferredBiometricLaunchStep.CLEANUP_ORPHAN_FRAGMENT_AND_WAIT,
            activity2DeferController.onTick(
                token = scheduleToken,
                canLaunchNow = true,
                tracker = viewModelTracker,
                fragmentPresent = true,
            ),
        )
        assertEquals(1, biometricPromptConstructed)

        biometricFragmentPresent = false
        assertEquals(
            DeferredBiometricLaunchStep.LAUNCH,
            activity2DeferController.onTick(
                token = scheduleToken,
                canLaunchNow = true,
                tracker = viewModelTracker,
                fragmentPresent = biometricFragmentPresent,
            ),
        )
        launchPromptOnActivity(isActivity2 = true)
        assertEquals(2, biometricPromptConstructed)
        assertEquals(2L, viewModelTracker.activeAttemptId)
        assertEquals(11L, viewModelTracker.launchedGeneration)

        // 6. Real authentication on B succeeds with gen=11!
        checkNotNull(sharedBiometricViewModelCallback).invoke(true)
        assertEquals(listOf(11L), unlockedGenerations)
    }

    @Test
    fun `R7 P2-1 BiometricDeferredLaunchController defers B until fragment removal enforces FIFO barrier and aborts cleanly on timeout`() {
        val tracker = BiometricPromptRoundTripTracker()
        val controller = BiometricDeferredLaunchController(maxPolls = 4)

        // Case 1: Callback A drains while BiometricFragment A is still attached -> WAIT until removed -> LAUNCH
        val launchA = checkNotNull(tracker.requestPromptLaunch(generation = 1L, ownedCredentialActivityLaunch = false))
        assertTrue(tracker.onActivityStop(isChangingConfigurations = false))
        assertNull(tracker.requestPromptLaunch(generation = 2L, ownedCredentialActivityLaunch = false))
        val outcomeA = tracker.onPromptTerminalCallback(attemptId = launchA.attemptId, succeeded = false)
        assertTrue(outcomeA.shouldLaunchPendingRetry)
        assertFalse(tracker.isAwaitingBiometricTerminalCallback())

        val tok1 = controller.schedule(useCredential = false)
        // Tick 1: awaiting == 0 while old fragment still present -> CLEANUP_ORPHAN_FRAGMENT_AND_WAIT
        assertEquals(
            DeferredBiometricLaunchStep.CLEANUP_ORPHAN_FRAGMENT_AND_WAIT,
            controller.onTick(tok1, canLaunchNow = true, tracker = tracker, fragmentPresent = true),
        )
        // Tick 2: still present while removal completes -> WAIT (never reuse A!)
        assertEquals(
            DeferredBiometricLaunchStep.WAIT,
            controller.onTick(tok1, canLaunchNow = true, tracker = tracker, fragmentPresent = true),
        )
        // Tick 3: BiometricFragment A removed -> LAUNCH B!
        assertEquals(
            DeferredBiometricLaunchStep.LAUNCH,
            controller.onTick(tok1, canLaunchNow = true, tracker = tracker, fragmentPresent = false),
        )
        assertFalse(controller.pending)

        // Case 2: Old BiometricFragment fails to remove within bounded timeout -> ABORT safely (no stuck unlocking=true!)
        val tokTimeout = controller.schedule(useCredential = false)
        var unlocking = true
        assertEquals(
            DeferredBiometricLaunchStep.CLEANUP_ORPHAN_FRAGMENT_AND_WAIT,
            controller.onTick(tokTimeout, canLaunchNow = true, tracker = tracker, fragmentPresent = true),
        )
        repeat(2) {
            assertEquals(
                DeferredBiometricLaunchStep.WAIT,
                controller.onTick(tokTimeout, canLaunchNow = true, tracker = tracker, fragmentPresent = true),
            )
        }
        val finalStep = controller.onTick(tokTimeout, canLaunchNow = true, tracker = tracker, fragmentPresent = true)
        assertEquals(DeferredBiometricLaunchStep.ABORT, finalStep)
        if (finalStep == DeferredBiometricLaunchStep.ABORT) {
            unlocking = false
        }
        assertFalse("Timed-out deferred launch must reset unlocking=false", unlocking)
        assertFalse(controller.pending)

        // Case 3: Cancelled prompt vanished without callback -> requires 2 consecutive fragment-absent
        // FIFO ticks before draining awaitingBiometricTerminalAttemptId (so queued BiometricFragment$9 runs first)
        val launchStuck = checkNotNull(tracker.requestPromptLaunch(generation = 3L, ownedCredentialActivityLaunch = false))
        assertTrue(tracker.onActivityStop(isChangingConfigurations = false))
        assertNull(tracker.requestPromptLaunch(generation = 4L, ownedCredentialActivityLaunch = false))
        val tokFifo = controller.schedule(useCredential = false)
        assertEquals(
            DeferredBiometricLaunchStep.WAIT,
            controller.onTick(tokFifo, canLaunchNow = true, tracker = tracker, fragmentPresent = false),
        )
        assertEquals(
            "Must NOT clear awaiting attempt on 1st fragment-absent tick before FIFO drains",
            launchStuck.attemptId,
            tracker.awaitingBiometricTerminalAttemptId,
        )
        assertEquals(
            DeferredBiometricLaunchStep.LAUNCH,
            controller.onTick(tokFifo, canLaunchNow = true, tracker = tracker, fragmentPresent = false),
        )
        assertEquals(0L, tracker.awaitingBiometricTerminalAttemptId)
    }

    // --- Codex R7 Audit Regressions (P2-3) ---

    @Test
    fun `R8 P2-3 process-restored orphaned BiometricFragment cleans up cleanly ConfirmDeviceCredential never waits and live drain keeps full barrier`() {
        // 1. Fresh ViewModel tracker after Android process death + restoration:
        //    awaitingBiometricTerminalAttemptId == 0 while FragmentManager recreated an orphan BiometricFragment!
        val restoredTracker = BiometricPromptRoundTripTracker()
        val controller = BiometricDeferredLaunchController(maxPolls = 25)
        var orphanPresent = true
        var orphanCleanupCount = 0

        val tokOrphan = controller.schedule(useCredential = false)
        val step1 = controller.onTick(
            token = tokOrphan,
            canLaunchNow = true,
            tracker = restoredTracker,
            fragmentPresent = orphanPresent,
        )
        assertEquals(
            "Orphaned BiometricFragment with awaiting==0 must trigger immediate cleanup (not 25 waits -> ABORT)",
            DeferredBiometricLaunchStep.CLEANUP_ORPHAN_FRAGMENT_AND_WAIT,
            step1,
        )
        orphanCleanupCount += 1
        orphanPresent = false

        val step2 = controller.onTick(
            token = tokOrphan,
            canLaunchNow = true,
            tracker = restoredTracker,
            fragmentPresent = orphanPresent,
        )
        assertEquals(DeferredBiometricLaunchStep.LAUNCH, step2)
        assertEquals(1, orphanCleanupCount)
        assertNotNull(restoredTracker.requestPromptLaunch(generation = 1L, ownedCredentialActivityLaunch = false))

        // 2. ConfirmDeviceCredential (useCredential=true) MUST launch immediately even when an
        //    orphaned BiometricFragment is present OR a previous biometric prompt A is draining!
        val credTracker = BiometricPromptRoundTripTracker()
        val liveA = checkNotNull(credTracker.requestPromptLaunch(generation = 5L, ownedCredentialActivityLaunch = false))
        assertTrue(credTracker.onActivityStop(isChangingConfigurations = false))
        assertTrue(credTracker.isAwaitingBiometricTerminalCallback())

        val credLaunch = credTracker.requestPromptLaunch(generation = 6L, ownedCredentialActivityLaunch = true)
        assertNotNull("ConfirmDeviceCredential must NEVER be blocked by awaiting biometric prompt A", credLaunch)
        assertEquals(liveA.attemptId, credTracker.awaitingBiometricTerminalAttemptId)

        val tokCred = controller.schedule(useCredential = true)
        assertEquals(
            "ConfirmDeviceCredential deferred tick must LAUNCH immediately even with orphan fragment present",
            DeferredBiometricLaunchStep.LAUNCH,
            controller.onTick(tokCred, canLaunchNow = true, tracker = credTracker, fragmentPresent = true),
        )
        // Delayed A callback still discards A without touching active ConfirmDeviceCredential launch!
        val staleAOutcome = credTracker.onPromptTerminalCallback(attemptId = liveA.attemptId, succeeded = true)
        assertNull(staleAOutcome.verifiedGeneration)
        assertFalse(staleAOutcome.launchAttemptWasActive)
        assertEquals(0L, credTracker.awaitingBiometricTerminalAttemptId)
        assertTrue(credTracker.isAttemptActive(checkNotNull(credLaunch).attemptId))
        assertEquals(
            6L,
            credTracker.onPromptTerminalCallback(attemptId = credLaunch.attemptId, succeeded = true).verifiedGeneration,
        )

        // 3. Live draining biometric prompt A (awaiting != 0) MUST NEVER trigger orphan cleanup
        //    and MUST keep the full callback-drain + fragment-removal barrier before B launches!
        val liveTracker = BiometricPromptRoundTripTracker()
        val attemptA = checkNotNull(liveTracker.requestPromptLaunch(generation = 10L, ownedCredentialActivityLaunch = false))
        assertTrue(liveTracker.onActivityStop(isChangingConfigurations = false))
        assertNull(liveTracker.requestPromptLaunch(generation = 11L, ownedCredentialActivityLaunch = false))

        val tokLive = controller.schedule(useCredential = false)
        assertEquals(
            "Live draining prompt A (awaiting != 0) MUST WAIT and never prematurely clean up fragment A",
            DeferredBiometricLaunchStep.WAIT,
            controller.onTick(tokLive, canLaunchNow = true, tracker = liveTracker, fragmentPresent = true),
        )
        // A's delayed success drains & is discarded -> fragment A removes -> B launches cleanly!
        assertNull(liveTracker.onPromptTerminalCallback(attemptId = attemptA.attemptId, succeeded = true).verifiedGeneration)
        assertEquals(
            DeferredBiometricLaunchStep.LAUNCH,
            controller.onTick(tokLive, canLaunchNow = true, tracker = liveTracker, fragmentPresent = false),
        )
    }

    // --- P2-1: Forced private reconcile on cleanup & fail-closed stop on rejected privacy downgrade ---

    @Test
    fun `P2-1 coordinator forces reconcile after inactive-host cleanup and fails closed to STOP on rejected privacy downgrade`() {
        val coordinator = VoiceCallNotificationCoordinator()
        var starts = 0
        var updates = 0
        var stops = 0

        val publicCall = VoiceCallNotificationState(
            active = true,
            callerName = "Design Room",
            connected = true,
            lockScreenPrivate = false,
        )
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                next = publicCall,
                onStart = { _, _ -> starts += 1; true },
                onUpdate = { _, _ -> updates += 1; true },
                onStop = { stops += 1 },
            ),
        )
        assertTrue(coordinator.serviceRunning)
        assertEquals(1, starts)

        // Same state without forceReconcile dedups to NO_OP; with forceReconcile (e.g. inactive host B unpaired)
        // it bypasses dedup and dispatches UPDATE!
        assertEquals(
            VoiceCallServiceTransition.NO_OP,
            coordinator.reconcile(
                next = publicCall,
                forceReconcile = false,
                onStart = { _, _ -> starts += 1; true },
                onUpdate = { _, _ -> updates += 1; true },
                onStop = { stops += 1 },
            ),
        )
        assertEquals(0, updates)

        assertEquals(
            VoiceCallServiceTransition.UPDATE,
            coordinator.reconcile(
                next = publicCall,
                forceReconcile = true,
                onStart = { _, _ -> starts += 1; true },
                onUpdate = { _, _ -> updates += 1; true },
                onStop = { stops += 1 },
            ),
        )
        assertEquals(1, updates)
        assertEquals(0, stops)

        // Now privacy tightens (public -> private) and OS/service rejects UPDATE -> MUST fail closed to STOP
        // immediately (NEVER leaving stale public card running with running=true, stops=0)!
        val privateCall = publicCall.copy(lockScreenPrivate = true)
        assertEquals(
            VoiceCallServiceTransition.STOP,
            coordinator.reconcile(
                next = privateCall,
                onStart = { _, _ -> starts += 1; true },
                onUpdate = { _, _ -> updates += 1; false },
                onStop = { stops += 1 },
            ),
        )
        assertEquals(2, updates)
        assertEquals(1, stops)
        assertFalse("rejected privacy-downgrade UPDATE must stop serviceRunning fail-closed", coordinator.serviceRunning)
        assertNull(coordinator.lastCommittedState)

        // P2-4: Also verify rejected private START while a PUBLIC FGS is still running fails closed to STOP!
        // Natural sequence: public START succeeds -> public mute-toggle UPDATE fails (lastCommittedState=null,
        // serviceRunning=true, OS card still PUBLIC) -> privacy tightens (resolves START) and OS rejects START!
        val coordPrivateStartReject = VoiceCallNotificationCoordinator()
        assertEquals(
            VoiceCallServiceTransition.START,
            coordPrivateStartReject.reconcile(
                next = publicCall,
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = {},
            ),
        )
        assertEquals(
            VoiceCallServiceTransition.UPDATE,
            coordPrivateStartReject.reconcile(
                next = publicCall.copy(muted = true),
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> false },
                onStop = {},
            ),
        )
        assertNull(coordPrivateStartReject.lastCommittedState)
        assertTrue(coordPrivateStartReject.serviceRunning)

        var startRejectStops = 0
        assertEquals(
            VoiceCallServiceTransition.STOP,
            coordPrivateStartReject.reconcile(
                next = privateCall,
                onStart = { _, _ -> false },
                onUpdate = { _, _ -> false },
                onStop = { startRejectStops += 1 },
            ),
        )
        assertEquals(1, startRejectStops)
        assertFalse("rejected private START while public FGS is running MUST stop fail-closed", coordPrivateStartReject.serviceRunning)
        assertNull(coordPrivateStartReject.lastCommittedState)
    }

    @Test
    fun `R12 Fix 1a queued private UPDATE does not mark privacy applied before notify succeeds and stops fail-closed on async notify failure`() {
        val publicCall = VoiceCallNotificationState(
            active = true,
            sessionId = "sess_pub_1",
            callerName = "Design Room",
            connected = true,
            lockScreenPrivate = false,
        )
        val privateCall = publicCall.copy(lockScreenPrivate = true)

        // 1. Service-side policy: failed private/redacted notify() while already foreground MUST stop fail-closed!
        assertTrue(
            "PUBLIC -> PRIVATE notify() failure MUST stop FGS fail-closed",
            VoiceCallServicePolicy.shouldFailClosedStopOnNotifyFailure(
                wasAlreadyForeground = true,
                previousPostedPrivate = false,
                incomingLockScreenPrivate = true,
            ),
        )
        assertTrue(
            "PRIVATE -> PRIVATE notify() failure MUST stop FGS fail-closed",
            VoiceCallServicePolicy.shouldFailClosedStopOnNotifyFailure(
                wasAlreadyForeground = true,
                previousPostedPrivate = true,
                incomingLockScreenPrivate = true,
            ),
        )
        assertFalse(
            "PUBLIC -> PUBLIC cosmetic notify() failure keeps FGS running for retry",
            VoiceCallServicePolicy.shouldFailClosedStopOnNotifyFailure(
                wasAlreadyForeground = true,
                previousPostedPrivate = false,
                incomingLockScreenPrivate = false,
            ),
        )

        // 2. Coordinator-side async notify() failure schedule:
        // Active PUBLIC FGS -> private UPDATE queued (onUpdate returns true) -> notify() NOT confirmed yet ->
        // async notify() fails -> MUST immediately stop fail-closed (serviceRunning == false, stops == 1)!
        val coordinator = VoiceCallNotificationCoordinator()
        var stops = 0
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                next = publicCall,
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = { stops += 1 },
            ),
        )
        val token = coordinator.activeServiceToken
        assertTrue(coordinator.serviceRunning)
        assertFalse(coordinator.isRunningNotificationPrivateForTests)

        assertEquals(
            VoiceCallServiceTransition.UPDATE,
            coordinator.reconcile(
                next = privateCall,
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = { stops += 1 },
            ),
        )
        assertFalse(
            "Queueing async private UPDATE MUST NOT mark runningNotificationPrivate=true before notify() confirms",
            coordinator.isRunningNotificationPrivateForTests,
        )

        // Async notify() fails -> coordinator immediately invokes fail-closed stop!
        val stoppedFailClosed = coordinator.onServiceNotificationUpdateFailed(token) { stops += 1 }
        assertTrue("async private notify() failure MUST trigger fail-closed stop", stoppedFailClosed)
        assertFalse("serviceRunning MUST be false after fail-closed stop", coordinator.serviceRunning)
        assertEquals("stops MUST be >= 1", 1, stops)
        assertNull(coordinator.lastCommittedState)
    }

    @Test
    fun `R12 Fix 1b queued private UPDATE whose retry START is refused after async notify failure stops fail-closed`() {
        val publicCall = VoiceCallNotificationState(
            active = true,
            sessionId = "sess_pub_2",
            callerName = "Release Ops",
            connected = true,
            lockScreenPrivate = false,
        )
        val privateCall = publicCall.copy(lockScreenPrivate = true)

        val coordinator = VoiceCallNotificationCoordinator()
        var stops = 0
        assertEquals(
            VoiceCallServiceTransition.START,
            coordinator.reconcile(
                next = publicCall,
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = { stops += 1 },
            ),
        )
        val token = coordinator.activeServiceToken
        assertEquals(
            VoiceCallServiceTransition.UPDATE,
            coordinator.reconcile(
                next = privateCall,
                onStart = { _, _ -> true },
                onUpdate = { _, _ -> true },
                onStop = { stops += 1 },
            ),
        )
        assertFalse(coordinator.isRunningNotificationPrivateForTests)

        // 1-arg update failure (no immediate onStop) clears lastCommittedState while keeping privacy unconfirmed!
        assertFalse(coordinator.onServiceNotificationUpdateFailed(token))
        assertNull(coordinator.lastCommittedState)
        assertFalse(coordinator.isRunningNotificationPrivateForTests)

        // Next retry START is refused (e.g. mic permission revoked / FGS start refused) -> MUST STOP fail-closed!
        assertEquals(
            VoiceCallServiceTransition.STOP,
            coordinator.reconcile(
                next = privateCall,
                onStart = { _, _ -> false },
                onUpdate = { _, _ -> false },
                onStop = { stops += 1 },
            ),
        )
        assertFalse("refused private retry MUST stop fail-closed", coordinator.serviceRunning)
        assertEquals(1, stops)
        assertNull(coordinator.lastCommittedState)

        // Also confirm happy path: onServiceNotificationPosted promotes runningNotificationPrivate once notify() succeeds
        val coordOk = VoiceCallNotificationCoordinator()
        coordOk.reconcile(publicCall, onStart = { _, _ -> true }, onUpdate = { _, _ -> true }, onStop = {})
        val okTok = coordOk.activeServiceToken
        coordOk.reconcile(privateCall, onStart = { _, _ -> true }, onUpdate = { _, _ -> true }, onStop = {})
        assertFalse(coordOk.isRunningNotificationPrivateForTests)
        coordOk.onServiceNotificationPosted(okTok, lockScreenPrivate = true)
        assertTrue(coordOk.isRunningNotificationPrivateForTests)
    }
}
