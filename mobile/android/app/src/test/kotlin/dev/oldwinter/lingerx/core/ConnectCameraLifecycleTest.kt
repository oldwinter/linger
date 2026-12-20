package dev.oldwinter.lingerx.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectCameraLifecycleTest {

    @Test
    fun `disposing exiting preview unbinds only its own use cases and preserves recreated preview`() {
        val boundOnProvider = linkedSetOf<String>()
        val exitingOwner = CameraUseCaseOwnership<String>()
        val recreatedOwner = CameraUseCaseOwnership<String>()

        // Instance 1 (exiting ConnectScreen) binds preview1 + analysis1.
        val firstPair = listOf("preview-1", "analysis-1")
        boundOnProvider.addAll(firstPair)
        exitingOwner.recordBound(firstPair)

        // Rapid Connect -> Main -> Connect: Instance 2 binds preview2 + analysis2 before
        // Instance 1 finishes its 210ms exit transition and runs onDispose.
        boundOnProvider.clear()
        val secondPair = listOf("preview-2", "analysis-2")
        boundOnProvider.addAll(secondPair)
        recreatedOwner.recordBound(secondPair)

        // Exiting Instance 1 disposes and unbinds ONLY its own tracked use cases.
        val ownedByExiting = exitingOwner.takeOwned()
        boundOnProvider.removeAll(ownedByExiting.toSet())

        assertEquals(listOf("preview-1", "analysis-1"), ownedByExiting)
        assertEquals(setOf("preview-2", "analysis-2"), boundOnProvider)
        // Second takeOwned() is idempotent.
        assertTrue(exitingOwner.takeOwned().isEmpty())
    }

    @Test
    fun `runQrAnalyzerFrameSafely catches exceptions and always closes imageProxy`() {
        var closed = false
        var caught: Throwable? = null

        runQrAnalyzerFrameSafely(
            onError = { caught = it },
            closeImage = { closed = true },
        ) {
            throw IllegalStateException("simulated HAL buffer failure")
        }

        assertTrue("imageProxy must always be closed even after analyzer throw", closed)
        assertTrue(caught is IllegalStateException)
    }

    @Test
    fun `runQrAnalyzerFrameSafely isolates closeImage failure without crashing analyzer thread`() {
        var closeAttempted = false
        var caught: Throwable? = null

        runQrAnalyzerFrameSafely(
            onError = { caught = it },
            closeImage = {
                closeAttempted = true
                throw IllegalStateException("already closed")
            },
        ) {
            throw RuntimeException("decode failure")
        }

        assertTrue(closeAttempted)
        assertTrue(caught is RuntimeException)
    }

    @Test
    fun `resolveEffectiveCameraPermission handles Android 11 one-time revocation and settings grant`() {
        // One-time permission was granted earlier, then revoked in background -> ON_RESUME sees denied.
        assertFalse(
            resolveEffectiveCameraPermission(
                hostGranted = true,
                osGranted = false,
                revokedOnResume = true,
            ),
        )
        // Activity refreshed cameraGranted on ON_RESUME -> both false.
        assertFalse(
            resolveEffectiveCameraPermission(
                hostGranted = false,
                osGranted = false,
                revokedOnResume = true,
            ),
        )
        // Granted later in System Settings -> ON_RESUME sees OS granted.
        assertTrue(
            resolveEffectiveCameraPermission(
                hostGranted = false,
                osGranted = true,
                revokedOnResume = false,
            ),
        )
        // Preview/host-driven grant before any ON_RESUME revocation.
        assertTrue(
            resolveEffectiveCameraPermission(
                hostGranted = true,
                osGranted = false,
                revokedOnResume = false,
            ),
        )
    }

    @Test
    fun `shouldScanQrFrames pauses live scanner while Relay confirmation code is pending`() {
        assertTrue(
            shouldScanQrFrames(
                isActiveDestination = true,
                busy = false,
                relayPendingCode = "",
                hasActiveSheet = false,
                hasDecoder = true,
            ),
        )
        assertFalse(
            shouldScanQrFrames(
                isActiveDestination = true,
                busy = false,
                relayPendingCode = "482915",
                hasActiveSheet = false,
                hasDecoder = true,
            ),
        )
        assertFalse(
            shouldScanQrFrames(
                isActiveDestination = true,
                busy = true,
                relayPendingCode = "",
                hasActiveSheet = false,
                hasDecoder = true,
            ),
        )
        assertFalse(
            shouldScanQrFrames(
                isActiveDestination = true,
                busy = false,
                relayPendingCode = "",
                hasActiveSheet = true,
                hasDecoder = true,
            ),
        )
    }

    @Test
    fun `resolveRelayApprovalTransition enters workspace across atomic and multi-snapshot approval paths`() {
        // 1. Atomic single-snapshot transition (pending -> connected)
        val atomic = resolveRelayApprovalTransition(
            isOnConnectRoute = true,
            wasAwaitingRelayApproval = true,
            previousRelayPendingCode = "482915",
            incomingRelayPendingCode = "",
            incomingPhase = "connected",
            incomingDemoMode = false,
        )
        assertTrue(atomic.shouldEnterWorkspace)
        assertFalse(atomic.awaitingRelayApproval)

        // 2. Multi-snapshot transition: intermediate connecting snapshot clears code before connected
        val mid = resolveRelayApprovalTransition(
            isOnConnectRoute = true,
            wasAwaitingRelayApproval = true,
            previousRelayPendingCode = "482915",
            incomingRelayPendingCode = "",
            incomingPhase = "connecting",
            incomingDemoMode = false,
        )
        assertFalse(mid.shouldEnterWorkspace)
        assertTrue(mid.awaitingRelayApproval)

        val doneAfterMid = resolveRelayApprovalTransition(
            isOnConnectRoute = true,
            wasAwaitingRelayApproval = mid.awaitingRelayApproval,
            previousRelayPendingCode = "",
            incomingRelayPendingCode = "",
            incomingPhase = "connected",
            incomingDemoMode = false,
        )
        assertTrue(doneAfterMid.shouldEnterWorkspace)
        assertFalse(doneAfterMid.awaitingRelayApproval)

        // 3. Failure/expiry clears awaiting state and stays on ConnectScreen
        val failed = resolveRelayApprovalTransition(
            isOnConnectRoute = true,
            wasAwaitingRelayApproval = true,
            previousRelayPendingCode = "482915",
            incomingRelayPendingCode = "",
            incomingPhase = "disconnected",
            incomingDemoMode = false,
        )
        assertFalse(failed.shouldEnterWorkspace)
        assertFalse(failed.awaitingRelayApproval)
    }
}
