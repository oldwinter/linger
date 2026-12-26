package dev.oldwinter.lingerx.core

import android.view.KeyEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        VoiceCallControlBridge.clearForTests()
    }
}
