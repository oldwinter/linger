package dev.oldwinter.lingerx.core

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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
            override fun onToggleMuteFromService() { events += "mute:A" }
            override fun onToggleSpeakerFromService() { events += "speaker:A" }
            override fun onEndCallFromService() { events += "end:A" }
        }
        val cbB = object : VoiceCallControlCallbacks {
            override fun onToggleMuteFromService() { events += "mute:B" }
            override fun onToggleSpeakerFromService() { events += "speaker:B" }
            override fun onEndCallFromService() { events += "end:B" }
        }
        val immediate: (() -> Unit) -> Unit = { it() }

        VoiceCallControlBridge.register(cbA)
        VoiceCallControlBridge.dispatchToggleMute(immediate)
        VoiceCallControlBridge.dispatchToggleSpeaker(immediate)
        VoiceCallControlBridge.dispatchEndCall(immediate)
        assertEquals(listOf("mute:A", "speaker:A", "end:A"), events)

        // Unregistering a non-registered callback must NOT clear cbA
        VoiceCallControlBridge.unregister(cbB)
        VoiceCallControlBridge.dispatchToggleMute(immediate)
        assertEquals(listOf("mute:A", "speaker:A", "end:A", "mute:A"), events)

        // Unregistering cbA stops further delivery
        VoiceCallControlBridge.unregister(cbA)
        VoiceCallControlBridge.dispatchEndCall(immediate)
        assertEquals(4, events.size)

        // Foreground-failed callback dispatches token cleanly
        val failedTokens = mutableListOf<Long>()
        val cbFail = object : VoiceCallControlCallbacks {
            override fun onToggleMuteFromService() = Unit
            override fun onToggleSpeakerFromService() = Unit
            override fun onEndCallFromService() = Unit
            override fun onServiceForegroundFailed(token: Long) { failedTokens += token }
        }
        VoiceCallControlBridge.register(cbFail)
        VoiceCallControlBridge.dispatchForegroundFailed(token = 42L, dispatcher = immediate)
        assertEquals(listOf(42L), failedTokens)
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
                "start:after_update_fail:3",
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
        val continuation = LockedVoiceCallContinuation(
            session = session,
            roomId = "room-1",
            callerName = "Design Standup",
            agentId = "agent-1",
            returnChat = AppRoute.RoomChat("room-1"),
        )
        val liveConnected = VoiceLiveState(
            sessionId = "sess-locked-2step",
            phase = VoiceSessionPhase.CONNECTED,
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
        val continuation = LockedVoiceCallContinuation(
            session = session,
            roomId = "room-1",
            callerName = "Design Standup",
            agentId = "agent-1",
            returnChat = AppRoute.RoomChat("room-1"),
        )
        val liveConnected = VoiceLiveState(
            sessionId = "sess-locked-1",
            phase = VoiceSessionPhase.CONNECTED,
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

        // 1. Mid-lock snapshot keeps waiting (does NOT kill live background voice call)
        val lockedState = LingerUiState(
            nativeCoreActive = true,
            core = CoreScopeDto(
                biometricLocked = true,
                workspaceVerified = false,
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
}
