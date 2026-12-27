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
        val start1 = gate.setNativeReady(true)
        assertTrue(start1 is DiscoveryCommand.START)
        assertTrue(gate.isActive)

        // Duplicate desiredActive(true) is deduplicated
        assertEquals(DiscoveryCommand.NONE, gate.setDesiredActive(true))

        // App backgrounds while on Connect -> STOP
        assertEquals(DiscoveryCommand.STOP, gate.setSuspended(true))
        assertFalse(gate.isActive)

        // Duplicate suspend is a no-op
        assertEquals(DiscoveryCommand.NONE, gate.setSuspended(true))

        // App returns to foreground while still on Connect -> START with newer generation
        val start2 = gate.setSuspended(false)
        assertTrue(start2 is DiscoveryCommand.START)
        assertTrue((start2 as DiscoveryCommand.START).generation > (start1 as DiscoveryCommand.START).generation)
        assertTrue(gate.isActive)

        // Leaving ConnectScreen -> STOP
        assertEquals(DiscoveryCommand.STOP, gate.setDesiredActive(false))
        assertFalse(gate.isActive)

        // Duplicate STOP is deduplicated
        assertEquals(DiscoveryCommand.NONE, gate.setDesiredActive(false))

        // Re-entering Connect then clearing ViewModel -> STOP on reset
        assertTrue(gate.setDesiredActive(true) is DiscoveryCommand.START)
        assertEquals(DiscoveryCommand.STOP, gate.reset())
        assertEquals(DiscoveryCommand.NONE, gate.reset())

        // Failed discovery.start with matching generation clears dispatchedActive so next reconcile retries
        assertEquals(DiscoveryCommand.NONE, gate.setDesiredActive(true))
        val failedStart = gate.setNativeReady(true) as DiscoveryCommand.START
        assertTrue(gate.onStartFailed(failedStart.generation))
        assertFalse(gate.isActive)
        val retriedStart = gate.reconcileNow() as DiscoveryCommand.START
        assertTrue(retriedStart.generation > failedStart.generation)
        assertTrue(gate.isActive)
    }

    @Test
    fun `discovery lifecycle gate ignores stale onStartFailed from superseded or stopped attempts`() {
        val gate = DiscoveryLifecycleGate()
        gate.setDesiredActive(true)
        val attempt1 = gate.setNativeReady(true) as DiscoveryCommand.START

        // Suspend -> STOP, resume -> newer START(attempt2)
        assertEquals(DiscoveryCommand.STOP, gate.setSuspended(true))
        val attempt2 = gate.setSuspended(false) as DiscoveryCommand.START
        assertTrue(attempt2.generation > attempt1.generation)
        assertTrue(gate.isActive)

        // Late async failure callback for attempt1 must NOT clear active attempt2
        assertFalse(gate.onStartFailed(attempt1.generation))
        assertTrue(gate.isActive)
        assertEquals(DiscoveryCommand.NONE, gate.reconcileNow())

        // Leaving Connect -> STOP; late failure for attempt2 must also be ignored
        assertEquals(DiscoveryCommand.STOP, gate.setDesiredActive(false))
        assertFalse(gate.onStartFailed(attempt2.generation))
        assertFalse(gate.isActive)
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
