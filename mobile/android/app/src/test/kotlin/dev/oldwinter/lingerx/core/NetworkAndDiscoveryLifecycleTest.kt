package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkAndDiscoveryLifecycleTest {

    @Test
    fun `network handover tracker prevents late onLost of superseded network from flipping offline`() {
        val tracker = NetworkHandoverTracker<String>()

        // Initial seed on Wi-Fi
        assertEquals(true, tracker.seedInitial("wifi-1", hasInternet = true))
        assertTrue(tracker.isOnline)

        // Cellular comes up before Wi-Fi is lost: stays online with no duplicate emission
        assertNull(tracker.onAvailable("cell-2", hasInternet = true))
        assertTrue(tracker.isOnline)

        // Late onLost for old Wi-Fi must NOT flip offline while cell-2 is active
        assertNull(tracker.onLost("wifi-1"))
        assertTrue(tracker.isOnline)

        // Losing the final active network emits offline exactly once
        assertEquals(false, tracker.onLost("cell-2"))
        assertFalse(tracker.isOnline)

        // Duplicate loss / unavailable while already offline emits nothing
        assertNull(tracker.onLost("cell-2"))
        assertNull(tracker.onUnavailable())

        // Reconnecting emits online once
        assertEquals(true, tracker.onAvailable("wifi-3", hasInternet = true))
        assertNull(tracker.onCapabilitiesChanged("wifi-3", hasInternet = true))

        // Losing internet capability on the only active network flips offline
        assertEquals(false, tracker.onCapabilitiesChanged("wifi-3", hasInternet = false))
        assertFalse(tracker.isOnline)

        // Regaining internet capability flips online
        assertEquals(true, tracker.onCapabilitiesChanged("wifi-3", hasInternet = true))
        assertTrue(tracker.isOnline)
    }

    @Test
    fun `discovery lifecycle gate deduplicates start and stop across boot, connect, suspend, and clear`() {
        val gate = DiscoveryLifecycleGate()

        // Connect enters before native core finishes booting: deferred until nativeReady
        assertEquals(DiscoveryCommand.NONE, gate.setDesiredActive(true))
        assertFalse(gate.isActive)

        // Core finishes starting -> single START
        assertEquals(DiscoveryCommand.START, gate.setNativeReady(true))
        assertTrue(gate.isActive)

        // Duplicate desiredActive(true) is deduplicated
        assertEquals(DiscoveryCommand.NONE, gate.setDesiredActive(true))

        // App backgrounds while on Connect -> STOP
        assertEquals(DiscoveryCommand.STOP, gate.setSuspended(true))
        assertFalse(gate.isActive)

        // Duplicate suspend is a no-op
        assertEquals(DiscoveryCommand.NONE, gate.setSuspended(true))

        // App returns to foreground while still on Connect -> START
        assertEquals(DiscoveryCommand.START, gate.setSuspended(false))
        assertTrue(gate.isActive)

        // Leaving ConnectScreen -> STOP
        assertEquals(DiscoveryCommand.STOP, gate.setDesiredActive(false))
        assertFalse(gate.isActive)

        // Duplicate STOP is deduplicated
        assertEquals(DiscoveryCommand.NONE, gate.setDesiredActive(false))

        // Re-entering Connect then clearing ViewModel -> STOP on reset
        assertEquals(DiscoveryCommand.START, gate.setDesiredActive(true))
        assertEquals(DiscoveryCommand.STOP, gate.reset())
        assertEquals(DiscoveryCommand.NONE, gate.reset())

        // Failed discovery.start (e.g., STALE_SCOPE) clears dispatchedActive so next reconcile retries
        assertEquals(DiscoveryCommand.NONE, gate.setDesiredActive(true))
        assertEquals(DiscoveryCommand.START, gate.setNativeReady(true))
        gate.onStartFailed()
        assertFalse(gate.isActive)
        assertEquals(DiscoveryCommand.START, gate.reconcileNow())
        assertTrue(gate.isActive)
    }

    @Test
    fun `livekit voice audio meter runs only when connected, unmuted, and active in foreground`() {
        assertTrue(
            LiveKitVoiceMediaController.shouldRunAudioMeter(
                meterActive = true,
                muted = false,
                phase = VoiceSessionPhase.CONNECTED,
            ),
        )
        assertFalse(
            LiveKitVoiceMediaController.shouldRunAudioMeter(
                meterActive = false,
                muted = false,
                phase = VoiceSessionPhase.CONNECTED,
            ),
        )
        assertFalse(
            LiveKitVoiceMediaController.shouldRunAudioMeter(
                meterActive = true,
                muted = true,
                phase = VoiceSessionPhase.CONNECTED,
            ),
        )
        for (inactivePhase in listOf(
            VoiceSessionPhase.IDLE,
            VoiceSessionPhase.PREPARING,
            VoiceSessionPhase.CONNECTING,
            VoiceSessionPhase.RECONNECTING,
            VoiceSessionPhase.ERROR,
        )) {
            assertFalse(
                "meter should not run in $inactivePhase",
                LiveKitVoiceMediaController.shouldRunAudioMeter(
                    meterActive = true,
                    muted = false,
                    phase = inactivePhase,
                ),
            )
        }
    }

    @Test
    fun `core bridge allows lifecycle setOnline, discovery stop, and unlocked discovery start`() {
        val lockedBusy = LingerUiState(
            nativeCoreActive = true,
            busy = true,
            workspaceBlocked = true,
            core = CoreScopeDto(biometricLocked = true, suspended = true),
        )
        assertTrue(lockedBusy.allowsNativeAction("lifecycle.setOnline"))
        assertTrue(lockedBusy.allowsNativeAction("discovery.stop"))
        assertFalse(lockedBusy.allowsNativeAction("discovery.start"))

        val busyConnect = LingerUiState(
            nativeCoreActive = true,
            busy = true,
            core = CoreScopeDto(biometricLocked = false, suspended = false),
        )
        assertTrue(busyConnect.allowsNativeAction("discovery.start"))
        assertFalse(busyConnect.copy(core = CoreScopeDto(suspended = true)).allowsNativeAction("discovery.start"))
    }
}
