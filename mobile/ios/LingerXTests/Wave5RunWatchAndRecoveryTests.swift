import Foundation
import LingerCoreBridge
import LingerDomain
import XCTest

final class Wave5RunWatchAndRecoveryTests: XCTestCase {
    func testGoPascalCasePresentationEventsDecodeAndFoldIntoRunWatchModel() throws {
        let json = """
        [
          {
            "Ordinal": 1,
            "Type": "working_status_changed",
            "Stage": "working",
            "Title": "Analyzing release metrics"
          },
          {
            "Ordinal": 2,
            "Type": "plan_updated",
            "Explanation": "Two-step check",
            "Steps": [
              {"content": "Collect runs", "status": "completed"},
              {"content": "Verify memory", "status": "in_progress"}
            ]
          },
          {
            "Ordinal": 3,
            "Type": "activity_started",
            "ActivityID": "a1",
            "Kind": "tool",
            "Title": "Read logs"
          },
          {
            "Ordinal": 4,
            "Type": "activity_updated",
            "ActivityID": "a1",
            "Detail": "Scanned 40 lines"
          },
          {
            "Ordinal": 5,
            "Type": "activity_finished",
            "ActivityID": "a1",
            "Outcome": "completed"
          },
          {
            "Ordinal": 6,
            "Type": "activity_started",
            "ActivityID": "a2",
            "Kind": "command",
            "Title": "Run check"
          },
          {
            "Ordinal": 7,
            "Type": "activity_finished",
            "ActivityID": "a2",
            "Outcome": "failed"
          },
          {
            "Ordinal": 8,
            "Type": "activity_started",
            "ActivityID": "a3",
            "Kind": "compaction",
            "Title": "Context compacted"
          },
          {
            "Ordinal": 9,
            "Type": "presentation_output_created",
            "OutputText": "Summary line 1"
          },
          {
            "Ordinal": 10,
            "Type": "usage_updated",
            "Usage": {
              "model": "qwen3-4b:Q4_K_M",
              "granularity": "step",
              "started_at_unix_ms": 1700000000000,
              "first_item_at_unix_ms": 1700000000400,
              "responded_at_unix_ms": 1700000003400,
              "request_count": 2,
              "tool_count": 2,
              "tool_error_count": 1,
              "tool_total_ms": 900,
              "cumulative_usage": {
                "input": 1000,
                "cache_read": 4000,
                "cache_write": 200,
                "output": 600,
                "reasoning": 100
              }
            }
          }
        ]
        """
        let events = try CoreBridgeCodec.decoder.decode([ParsedPresentationEventDTO].self, from: Data(json.utf8))
        let meta = RoomRunStatusDTO(
            runId: "run_10",
            roomId: "room_1",
            status: RunStatusConstants.active,
            createdAt: "2026-12-20T09:00:00Z"
        )
        let model = RunPresentationFold.fold(events: events, meta: meta)

        XCTAssertEqual(model.statusKey, "working")
        XCTAssertEqual(model.statusDetail, "Analyzing release metrics")
        XCTAssertEqual(model.planSteps.count, 2)
        XCTAssertEqual(model.activities.count, 3)
        XCTAssertEqual(RunPresentationFold.filter(model.activities, by: .failed).map(\.id), ["a2"])
        XCTAssertEqual(RunPresentationFold.filter(model.activities, by: .running).map(\.id), ["a3"])
        XCTAssertTrue(model.activities[2].isCompactionMilestone)
        XCTAssertEqual(model.outputText, "Summary line 1")
        XCTAssertTrue(model.isLive)

        let tel = try XCTUnwrap(model.turnTelemetry)
        XCTAssertEqual(tel.totalTokens, 5_900)
        XCTAssertEqual(tel.cacheHitPct ?? 0, 80.0, accuracy: 0.1)
        XCTAssertEqual(tel.compactionCount, 1)
        XCTAssertEqual(tel.toolCount, 2)
        XCTAssertEqual(tel.toolErrorCount, 1)
        XCTAssertFalse(tel.phases.isEmpty)
        XCTAssertFalse(tel.tokenBar.segments.isEmpty)
    }

    func testL2RestartResumeDistinguishesUserStoppedVsRecoverableAndCapExhausted() {
        // 1. Auto-resumed active run (attempt 2/3)
        let autoResumed = RoomRunStatusDTO(
            runId: "run_new",
            roomId: "room_1",
            status: RunStatusConstants.active,
            recoveryOrigin: RunRecoveryOriginConstants.autoRestart,
            resumedFromRunId: "run_old",
            recoveryInterruptedCause: "update_install",
            recoveryAttemptNumber: 2,
            recoveryMaxAttempts: 3
        )
        let autoSummary = RunPresentationFold.recoverySummary(meta: autoResumed)
        XCTAssertEqual(autoSummary.badgeKind, .autoResumed)
        XCTAssertTrue(autoSummary.showAttemptFraction)
        XCTAssertEqual(autoSummary.attemptNumber, 2)
        XCTAssertEqual(autoSummary.maxAttempts, 3)
        XCTAssertEqual(autoSummary.causeKind, .updateInstall)
        XCTAssertFalse(autoSummary.canManualResume)

        // 2. User-stopped aborted run -> strictly non-resumable (LIFE-02)
        let userStopped = RoomRunStatusDTO(
            runId: "run_stopped",
            roomId: "room_1",
            status: RunStatusConstants.aborted,
            stopReason: "user_stopped",
            failure: AgentRuntimeExecutionFailureDTO(code: "user_stopped"),
            resumeAvailable: false
        )
        let stoppedSummary = RunPresentationFold.recoverySummary(meta: userStopped)
        XCTAssertFalse(stoppedSummary.canManualResume)
        XCTAssertEqual(stoppedSummary.resumePrompt, .none)
        XCTAssertEqual(stoppedSummary.badgeKind, .none)

        // 3. Paused on manual quit -> resumable with pausedOnQuit prompt
        let pausedQuit = RoomRunStatusDTO(
            runId: "run_quit",
            roomId: "room_1",
            status: RunStatusConstants.aborted,
            resumeAvailable: true,
            recoverySuppressionReason: RunRecoverySuppressionConstants.manualQuit,
            recoveryInterruptedCause: "manual_quit"
        )
        let quitSummary = RunPresentationFold.recoverySummary(meta: pausedQuit)
        XCTAssertTrue(quitSummary.canManualResume)
        XCTAssertEqual(quitSummary.resumePrompt, .pausedOnQuit)
        XCTAssertEqual(quitSummary.causeKind, .manualQuit)

        // 4. Attempt cap exhausted -> resumable with capExhausted ("Resume anyway")
        let capExhausted = RoomRunStatusDTO(
            runId: "run_cap",
            roomId: "room_1",
            status: RunStatusConstants.aborted,
            resumeAvailable: true,
            recoverySuppressionReason: RunRecoverySuppressionConstants.attemptCapReached,
            recoveryInterruptedCause: "process_interrupted"
        )
        let capSummary = RunPresentationFold.recoverySummary(meta: capExhausted)
        XCTAssertTrue(capSummary.canManualResume)
        XCTAssertTrue(capSummary.isCapExhausted)
        XCTAssertEqual(capSummary.resumePrompt, .capExhausted)
    }

    func testParseManualResumeOutcomeHandlesAllFourHttp200StatusesAndTransportFailure() {
        let resumed = parseManualResumeOutcome(ActionResponseDTO(
            ok: true,
            data: .object(["status": .string("resumed"), "resumed_run_id": .string("run_2")])
        ))
        XCTAssertEqual(resumed.kind, .resumed)
        XCTAssertTrue(resumed.shouldSwitchRun)
        XCTAssertEqual(resumed.resumedRunId, "run_2")
        XCTAssertFalse(resumed.isError)

        let alreadyResumed = parseManualResumeOutcome(ActionResponseDTO(
            ok: true,
            data: .object(["status": .string("already_resumed"), "resumed_run_id": .string("run_3")])
        ))
        XCTAssertEqual(alreadyResumed.kind, .alreadyResumed)
        XCTAssertTrue(alreadyResumed.shouldSwitchRun)
        XCTAssertFalse(alreadyResumed.isError)

        let alreadyActive = parseManualResumeOutcome(ActionResponseDTO(
            ok: true,
            data: .object(["status": .string("already_active"), "active_run_id": .string("run_4")])
        ))
        XCTAssertEqual(alreadyActive.kind, .alreadyActive)
        XCTAssertTrue(alreadyActive.shouldSwitchRun)
        XCTAssertEqual(alreadyActive.resumedRunId, "run_4")

        let notResumable = parseManualResumeOutcome(ActionResponseDTO(
            ok: true,
            data: .object(["status": .string("not_resumable")])
        ))
        XCTAssertEqual(notResumable.kind, .notResumable)
        XCTAssertTrue(notResumable.isError)
        XCTAssertFalse(notResumable.shouldSwitchRun)

        let failed = parseManualResumeOutcome(ActionResponseDTO(ok: false, message: "network timeout"))
        XCTAssertEqual(failed.kind, .failed)
        XCTAssertTrue(failed.isError)
        XCTAssertEqual(failed.errorMessage, "network timeout")
    }

    func testBlockedTerminalFlexTurnSnoozeOmissionAndDestructiveBlockKind() throws {
        let jsonStrTurn = #"{"id":"t1","turn":"7","block_kind":"destructive","snoozed":false}"#
        let decoded = try CoreBridgeCodec.decoder.decode(BlockedTerminalDTO.self, from: Data(jsonStrTurn.utf8))
        XCTAssertEqual(decoded.turn, 7)
        XCTAssertTrue(isDestructiveTerminalBlockKind(decoded.blockKind))
        XCTAssertFalse(isDestructiveTerminalBlockKind("confirm_prompt"))

        // Encoding nil snoozedUntil must omit snoozed_until key
        let encoded = try CoreBridgeCodec.encoder.encode(decoded)
        let encodedStr = String(decoding: encoded, as: UTF8.self)
        XCTAssertFalse(encodedStr.contains("snoozed_until"))

        // Snooze preset + RunElapsed checks
        let baseDate = Date(timeIntervalSince1970: 1_700_000_000)
        XCTAssertEqual(SnoozePreset.oneHour.until(now: baseDate), baseDate.addingTimeInterval(3_600))
        XCTAssertEqual(SnoozePreset.laterToday.until(now: baseDate), baseDate.addingTimeInterval(3 * 3_600))
        XCTAssertEqual(RunElapsed.since("2026-12-20T09:59:15Z", now: ISO8601DateFormatter().date(from: "2026-12-20T10:00:00Z")!), .seconds(45))
        XCTAssertEqual(RunElapsed.since("2026-12-20T09:40:00Z", now: ISO8601DateFormatter().date(from: "2026-12-20T10:00:00Z")!), .minutes(20))
        XCTAssertEqual(RunElapsed.since("2026-12-20T07:30:00Z", now: ISO8601DateFormatter().date(from: "2026-12-20T10:00:00Z")!), .hours(2, 30))
    }
}
