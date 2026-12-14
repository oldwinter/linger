package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RestartResumeRunWatchTest {

    @Test
    fun `RoomRunStatusDto decodes L2 recovery metadata and remains backward compatible`() {
        val autoResumed = CoreBridgeJson.decodeFromString<RoomRunStatusDto>(
            """
            {
              "run_id": "local-run-2",
              "room_id": "room_1",
              "agent": {"id": "agent_1", "display_name": "Another Me"},
              "status": "active",
              "event_ordinal": 5,
              "replied": false,
              "recovery_origin": "auto_restart",
              "resumed_from_run_id": "local-run-1",
              "recovery_interrupted_cause": "update_install",
              "recovery_attempt_number": 2,
              "recovery_max_attempts": 2,
              "created_at": "2026-12-14T02:00:00Z",
              "updated_at": "2026-12-14T02:00:05Z"
            }
            """.trimIndent(),
        )
        assertTrue(autoResumed.isActive)
        assertTrue(autoResumed.isAutoResumed)
        assertFalse(autoResumed.canManualResume)
        assertEquals("local-run-1", autoResumed.resumedFromRunId)
        assertEquals("update_install", autoResumed.recoveryInterruptedCause)
        assertEquals(2, autoResumed.recoveryAttemptNumber)
        assertEquals(2, autoResumed.recoveryMaxAttempts)

        val legacy = CoreBridgeJson.decodeFromString<RoomRunStatusDto>(
            """{"run_id":"local-run-legacy","status":"active"}""",
        )
        assertNull(legacy.recoveryOrigin)
        assertNull(legacy.resumeAvailable)
        assertFalse(legacy.isAutoResumed)
        assertFalse(legacy.canManualResume)
    }

    @Test
    fun `recoverySummary classifies auto-resumed attempt badges and causes`() {
        val firstAttempt = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "run_2",
                status = RunStatus.ACTIVE,
                recoveryOrigin = RunRecoveryOrigin.AUTO_RESTART,
                resumedFromRunId = "run_1",
                recoveryInterruptedCause = "process_interrupted",
                recoveryAttemptNumber = 1,
                recoveryMaxAttempts = 2,
            ),
        )
        assertEquals(RunRecoveryBadgeKind.AUTO_RESUMED, firstAttempt.badgeKind)
        assertFalse(firstAttempt.showAttemptFraction)
        assertEquals(RunRecoveryCauseKind.PROCESS_INTERRUPTED, firstAttempt.causeKind)
        assertEquals("run_1", firstAttempt.resumedFromRunId)
        assertFalse(firstAttempt.canManualResume)

        val secondAttempt = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "run_3",
                status = RunStatus.ACTIVE,
                recoveryOrigin = RunRecoveryOrigin.AUTO_RESTART,
                resumedFromRunId = "run_2",
                recoveryInterruptedCause = "force_switch_update",
                recoveryAttemptNumber = 2,
                recoveryMaxAttempts = 2,
            ),
        )
        assertEquals(RunRecoveryBadgeKind.AUTO_RESUMED, secondAttempt.badgeKind)
        assertTrue(secondAttempt.showAttemptFraction)
        assertEquals(2, secondAttempt.attemptNumber)
        assertEquals(2, secondAttempt.maxAttempts)
        assertEquals(RunRecoveryCauseKind.UPDATE_INSTALL, secondAttempt.causeKind)

        val manual = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "run_4",
                status = RunStatus.ACTIVE,
                recoveryOrigin = RunRecoveryOrigin.MANUAL_RESUME,
                resumedFromRunId = "run_0",
                recoveryInterruptedCause = "manual_quit",
            ),
        )
        assertEquals(RunRecoveryBadgeKind.MANUAL_RESUMED, manual.badgeKind)
        assertFalse(manual.showAttemptFraction)
        assertEquals(RunRecoveryCauseKind.MANUAL_QUIT, manual.causeKind)
    }

    @Test
    fun `recoverySummary maps suppression reasons to manual Resume prompts`() {
        val manualQuit = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "r_quit",
                status = RunStatus.ABORTED,
                resumeAvailable = true,
                recoverySuppressionReason = RunRecoverySuppression.MANUAL_QUIT,
            ),
        )
        assertEquals(RunResumePromptKind.PAUSED_ON_QUIT, manualQuit.resumePrompt)
        assertTrue(manualQuit.canManualResume)
        assertFalse(manualQuit.isCapExhausted)

        val stale = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "r_stale",
                status = RunStatus.ABORTED,
                resumeAvailable = true,
                recoverySuppressionReason = RunRecoverySuppression.STALE,
            ),
        )
        assertEquals(RunResumePromptKind.INTERRUPTED, stale.resumePrompt)
        assertFalse(stale.isCapExhausted)

        val disabled = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "r_disabled",
                status = RunStatus.ABORTED,
                resumeAvailable = true,
                recoverySuppressionReason = RunRecoverySuppression.DISABLED,
            ),
        )
        assertEquals(RunResumePromptKind.INTERRUPTED, disabled.resumePrompt)

        val capExhausted = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "r_cap",
                status = RunStatus.ABORTED,
                resumeAvailable = true,
                recoverySuppressionReason = RunRecoverySuppression.ATTEMPT_CAP_REACHED,
            ),
        )
        assertEquals(RunResumePromptKind.CAP_EXHAUSTED, capExhausted.resumePrompt)
        assertTrue(capExhausted.isCapExhausted)

        val fastCrash = RunPresentationFold.recoverySummary(
            RoomRunStatusDto(
                runId = "r_fast",
                status = RunStatus.ABORTED,
                resumeAvailable = true,
                recoverySuppressionReason = RunRecoverySuppression.FAST_CRASH,
            ),
        )
        assertEquals(RunResumePromptKind.CAP_EXHAUSTED, fastCrash.resumePrompt)
        assertTrue(fastCrash.isCapExhausted)
    }

    @Test
    fun `dispatchManualResumeRun sends runs_resume with idempotent request_id and respects inactive gateway`() {
        val offlineResp = dispatchManualResumeRun(
            gateway = PreviewRunCoreGateway,
            roomId = "room_1",
            runId = "run_9",
            requestId = "android:req-1",
        )
        assertFalse(offlineResp.ok)
        assertEquals("NATIVE_UNAVAILABLE", offlineResp.code)

        val calls = mutableListOf<Pair<String, JsonObject>>()
        val fakeGateway = object : RunCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonObject): ActionResponseDto {
                calls += type to payload
                return ActionResponseDto(ok = true)
            }
            override fun snapshot(scopes: List<String>): SnapshotResponseDto =
                SnapshotResponseDto(ok = true)
        }

        val resp = dispatchManualResumeRun(
            gateway = fakeGateway,
            roomId = "room_1",
            runId = "run_9",
            requestId = "android:req-stable-42",
        )
        assertTrue(resp.ok)
        assertEquals(1, calls.size)
        val (actionType, payload) = calls.single()
        assertEquals("runs.resume", actionType)
        assertEquals("room_1", (payload["room_id"] as JsonPrimitive).content)
        assertEquals("run_9", (payload["run_id"] as JsonPrimitive).content)
        assertEquals("android:req-stable-42", (payload["request_id"] as JsonPrimitive).content)
    }

    @Test
    fun `fold propagates recovery summary onto RunWatchModel`() {
        val model = RunPresentationFold.fold(
            events = emptyList(),
            meta = RoomRunStatusDto(
                runId = "run_interrupted",
                roomId = "room_1",
                status = RunStatus.ABORTED,
                resumeAvailable = true,
                recoverySuppressionReason = RunRecoverySuppression.ATTEMPT_CAP_REACHED,
                recoveryInterruptedCause = "host_restart",
            ),
        )
        assertFalse(model.isLive)
        assertEquals(RunResumePromptKind.CAP_EXHAUSTED, model.recovery.resumePrompt)
        assertEquals(RunRecoveryCauseKind.HOST_RESTART, model.recovery.causeKind)
    }
}
