import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Bilingual Wave 5 demo fixtures augmenting Go `LingerCore` demo snapshots with rich
/// active runs, L2 restart-resume recovery states, user-stopped runs, background tasks
/// (with and without source message anchors), snoozed decisions, and streaming presentation events.
public enum Wave5DemoFixtures {
    public static let activeRunId = "run_demo_w5_active"
    public static let priorRunId = "run_demo_w5_prior_01"
    public static let interruptedRunId = "run_demo_w5_interrupted"
    public static let stoppedRunId = "run_demo_w5_stopped"
    public static let completedRunId = "run_demo_w5_done"
    public static let taskWithSourceId = "task_demo_w5_export"
    public static let taskWithoutSourceId = "task_demo_w5_nightly"
    public static let snoozedDecisionId = "dec_demo_w5_snoozed"
    public static let blockedTerminalId = "term_demo_w5_01"

    private static func isoOffset(_ secondsAgo: TimeInterval) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: Date().addingTimeInterval(-secondsAgo))
    }

    public static func makeDemoRuns(
        language: AppLanguagePreference,
        stoppedRunIds: Set<String> = [],
        resumedRuns: [String: RoomRunStatusDTO] = [:]
    ) -> [RoomRunStatusDTO] {
        var list: [RoomRunStatusDTO] = []

        // 1. Active auto-resumed run in Weekly Product Report (with explicit source message #2)
        let activeStopped = stoppedRunIds.contains(activeRunId)
        list.append(
            RoomRunStatusDTO(
                runId: activeRunId,
                roomId: Wave3DemoFixtures.weeklyRoomId,
                agent: RoomRunStatusAgentRefDTO(id: "act_scout", displayName: "Scout"),
                status: activeStopped ? RunStatusConstants.aborted : RunStatusConstants.active,
                visibilityTitle: TownL10n.string("ios_demo_w5_run_active_summary", language: language),
                stopReason: activeStopped ? "user_stopped" : nil,
                createdAt: isoOffset(185),
                updatedAt: isoOffset(6),
                finishedAt: activeStopped ? isoOffset(2) : nil,
                failure: activeStopped ? AgentRuntimeExecutionFailureDTO(code: "user_stopped") : nil,
                usage: RoomRunUsageSummaryDTO(
                    input: 4_820,
                    cacheRead: 18_450,
                    cacheWrite: 1_240,
                    output: 1_890,
                    reasoning: 410,
                    totalTokens: 26_810,
                    compactionCount: 1,
                    model: "localmodels/qwen3-4b:Q4_K_M",
                    provider: "localmodels"
                ),
                recoveryOrigin: activeStopped ? nil : RunRecoveryOriginConstants.autoRestart,
                resumedFromRunId: activeStopped ? nil : priorRunId,
                resumeAvailable: activeStopped ? false : nil,
                recoveryInterruptedCause: activeStopped ? nil : "host_restart",
                recoveryAttemptNumber: activeStopped ? nil : 2,
                recoveryMaxAttempts: activeStopped ? nil : 3,
                sourceMessageId: Wave3DemoFixtures.weeklySummaryMessageId
            )
        )

        // 2. Recoverable interrupted run (L2 Restart-Resume ready — or replaced if user clicked Resume)
        if let resumed = resumedRuns[interruptedRunId] {
            list.append(resumed)
        } else {
            list.append(
                RoomRunStatusDTO(
                    runId: interruptedRunId,
                    roomId: "room_acme",
                    agent: RoomRunStatusAgentRefDTO(id: "act_ada", displayName: "Ada"),
                    status: RunStatusConstants.aborted,
                    visibilityTitle: TownL10n.string("ios_demo_w5_run_interrupted_summary", language: language),
                    createdAt: isoOffset(920),
                    updatedAt: isoOffset(610),
                    finishedAt: isoOffset(610),
                    failure: AgentRuntimeExecutionFailureDTO(code: "interrupted_by_restart"),
                    usage: RoomRunUsageSummaryDTO(
                        input: 3_120,
                        cacheRead: 9_800,
                        cacheWrite: 640,
                        output: 740,
                        reasoning: 190,
                        totalTokens: 14_490,
                        compactionCount: 0,
                        model: "claude-sonnet-4-6",
                        provider: "anthropic"
                    ),
                    resumeAvailable: true,
                    recoveryInterruptedCause: "process_interrupted",
                    recoveryAttemptNumber: 1,
                    recoveryMaxAttempts: 3,
                    sourceMessageId: "m1"
                )
            )
        }

        // 3. User-stopped run (explicitly non-resumable, no source message — tests both LIFE-02 & missing source)
        list.append(
            RoomRunStatusDTO(
                runId: stoppedRunId,
                roomId: Wave3DemoFixtures.weeklyRoomId,
                agent: RoomRunStatusAgentRefDTO(id: "act_scout", displayName: "Scout"),
                status: RunStatusConstants.aborted,
                visibilityTitle: TownL10n.string("ios_demo_w5_run_stopped_summary", language: language),
                stopReason: "user_stopped",
                createdAt: isoOffset(2_400),
                updatedAt: isoOffset(2_100),
                finishedAt: isoOffset(2_100),
                failure: AgentRuntimeExecutionFailureDTO(code: "user_stopped"),
                resumeAvailable: false,
                sourceMessageId: nil
            )
        )

        // 4. Completed run (grouped under Completed in Overview, has source message #2)
        list.append(
            RoomRunStatusDTO(
                runId: completedRunId,
                roomId: Wave3DemoFixtures.weeklyRoomId,
                agent: RoomRunStatusAgentRefDTO(id: "act_ada", displayName: "Ada"),
                status: RunStatusConstants.completed,
                visibilityTitle: TownL10n.string("ios_demo_w5_run_completed_summary", language: language),
                createdAt: isoOffset(5_400),
                updatedAt: isoOffset(4_900),
                finishedAt: isoOffset(4_900),
                usage: RoomRunUsageSummaryDTO(
                    input: 2_600,
                    cacheRead: 11_400,
                    cacheWrite: 300,
                    output: 1_120,
                    reasoning: 0,
                    totalTokens: 15_420,
                    compactionCount: 0,
                    model: "claude-sonnet-4-6",
                    provider: "anthropic"
                ),
                sourceMessageId: Wave3DemoFixtures.weeklySummaryMessageId
            )
        )

        return list
    }

    public static func makeDemoTasks(
        language: AppLanguagePreference,
        cancelledTaskIds: Set<String> = []
    ) -> [TenantRunningTaskDTO] {
        var tasks: [TenantRunningTaskDTO] = []

        if !cancelledTaskIds.contains(taskWithSourceId) {
            tasks.append(
                TenantRunningTaskDTO(
                    taskId: taskWithSourceId,
                    workItemId: "wi_demo_w5_export",
                    originRoomId: Wave3DemoFixtures.weeklyRoomId,
                    assigneeAgentId: "act_scout",
                    assigneeName: "Scout",
                    assigneeRoomId: Wave3DemoFixtures.weeklyRoomId,
                    startedAt: isoOffset(140),
                    latestSummary: TownL10n.string("ios_demo_w5_task_with_source_summary", language: language),
                    title: TownL10n.string("ios_demo_w5_task_with_source_title", language: language),
                    status: "waiting_for_approval",
                    originMessageId: Wave3DemoFixtures.weeklySummaryMessageId
                )
            )
        }

        if !cancelledTaskIds.contains(taskWithoutSourceId) {
            tasks.append(
                TenantRunningTaskDTO(
                    taskId: taskWithoutSourceId,
                    workItemId: "",
                    originRoomId: "room_acme",
                    assigneeAgentId: "act_ada",
                    assigneeName: "Ada",
                    assigneeRoomId: "room_acme",
                    startedAt: isoOffset(420),
                    latestSummary: TownL10n.string("ios_demo_w5_task_no_source_summary", language: language),
                    title: TownL10n.string("ios_demo_w5_task_no_source_title", language: language),
                    status: "running",
                    originMessageId: nil
                )
            )
        }

        return tasks
    }

    public static func makeDemoSnoozedDecisions(
        language: AppLanguagePreference,
        unsnoozedIds: Set<String> = []
    ) -> [PendingDecisionDTO] {
        guard !unsnoozedIds.contains(snoozedDecisionId) else { return [] }
        let card = DecisionCardDTO(
            decisionId: snoozedDecisionId,
            kind: "action_confirmation",
            status: "pending",
            title: TownL10n.string("ios_demo_w5_snoozed_title", language: language),
            intent: TownL10n.string("ios_demo_w5_snoozed_summary", language: language),
            version: 1,
            requester: ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout"),
            decisionOwner: ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        )
        return [
            PendingDecisionDTO(
                roomId: Wave3DemoFixtures.weeklyRoomId,
                roomName: TownL10n.string("ios_demo_weekly_room_name", language: language),
                messageId: Wave3DemoFixtures.weeklyPinnedMessageId,
                card: card,
                createdAt: isoOffset(3_600),
                snoozed: true,
                snoozedUntil: isoOffset(-7_200)
            ),
        ]
    }

    public static func makeDemoBlockedTerminals(
        language: AppLanguagePreference,
        resolvedIds: Set<String> = []
    ) -> [BlockedTerminalDTO] {
        guard !resolvedIds.contains(blockedTerminalId) else { return [] }
        return [
            BlockedTerminalDTO(
                id: blockedTerminalId,
                computerId: "comp_studio_mac",
                computerName: "Studio Mac",
                computerOnline: true,
                address: "herdr://studio-mac/session/4",
                turn: 4,
                statusMs: Int64(Date().timeIntervalSince1970 * 1000.0),
                name: "Scout",
                title: TownL10n.string("ios_demo_w5_terminal_command", language: language),
                roomId: Wave3DemoFixtures.weeklyRoomId,
                roomName: TownL10n.string("ios_demo_weekly_room_name", language: language),
                blockKind: "confirm_prompt",
                blockReason: TownL10n.string("ios_demo_w5_terminal_summary", language: language),
                tail: "Checking 12 snapshot anchors...\n2 visual baselines changed. Apply updates? [y/N]",
                updatedAt: isoOffset(90)
            ),
        ]
    }

    public static func makeDemoPresentationEvents(
        for runId: String,
        language: AppLanguagePreference
    ) -> [ParsedPresentationEventDTO] {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        if runId == interruptedRunId {
            return [
                ParsedPresentationEventDTO(
                    ordinal: 1,
                    type: "plan_updated",
                    steps: [
                        AgentRuntimePlanStepDTO(content: TownL10n.string("ios_demo_w5_run_plan_1", language: language), status: "completed"),
                        AgentRuntimePlanStepDTO(content: TownL10n.string("ios_demo_w5_run_plan_2", language: language), status: "in_progress"),
                        AgentRuntimePlanStepDTO(content: TownL10n.string("ios_demo_w5_run_plan_3", language: language), status: "pending"),
                    ]
                ),
                ParsedPresentationEventDTO(
                    ordinal: 2,
                    type: "activity_started",
                    title: TownL10n.string("ios_demo_w5_run_tool_1_title", language: language),
                    kind: "tool",
                    activityId: "act_int_1"
                ),
                ParsedPresentationEventDTO(
                    ordinal: 3,
                    type: "activity_updated",
                    activityId: "act_int_1",
                    detail: TownL10n.string("ios_demo_w5_run_tool_1_detail", language: language)
                ),
                ParsedPresentationEventDTO(
                    ordinal: 4,
                    type: "activity_finished",
                    outcome: "completed",
                    activityId: "act_int_1"
                ),
                ParsedPresentationEventDTO(
                    ordinal: 5,
                    type: "presentation_output_created",
                    outputText: TownL10n.string("ios_demo_w5_run_interrupted_output", language: language)
                ),
                ParsedPresentationEventDTO(
                    ordinal: 6,
                    type: "usage_updated",
                    usage: AgentRuntimeUsageUpdatedDTO(
                        model: "claude-sonnet-4-6",
                        granularity: "step",
                        startedAtUnixMs: nowMs - 920_000,
                        firstItemAtUnixMs: nowMs - 918_400,
                        respondedAtUnixMs: nowMs - 911_000,
                        cumulativeUsage: AgentRuntimeUsageTokenCountsDTO(
                            input: 3_120,
                            cacheRead: 9_800,
                            cacheWrite: 640,
                            output: 740,
                            reasoning: 190
                        ),
                        requestCount: 2,
                        toolCount: 1,
                        toolErrorCount: 0,
                        toolTotalMs: 1_850
                    )
                ),
            ]
        }

        return [
            ParsedPresentationEventDTO(
                ordinal: 1,
                type: "working_status_changed",
                status: "working",
                stage: "working",
                title: TownL10n.string("ios_demo_w5_run_active_summary", language: language)
            ),
            ParsedPresentationEventDTO(
                ordinal: 2,
                type: "plan_updated",
                steps: [
                    AgentRuntimePlanStepDTO(content: TownL10n.string("ios_demo_w5_run_plan_1", language: language), status: "completed"),
                    AgentRuntimePlanStepDTO(content: TownL10n.string("ios_demo_w5_run_plan_2", language: language), status: "completed"),
                    AgentRuntimePlanStepDTO(content: TownL10n.string("ios_demo_w5_run_plan_3", language: language), status: "in_progress"),
                ]
            ),
            ParsedPresentationEventDTO(
                ordinal: 3,
                type: "activity_started",
                title: TownL10n.string("ios_demo_w5_run_tool_1_title", language: language),
                kind: "tool",
                activityId: "act_w5_1"
            ),
            ParsedPresentationEventDTO(
                ordinal: 4,
                type: "activity_updated",
                activityId: "act_w5_1",
                detail: TownL10n.string("ios_demo_w5_run_tool_1_detail", language: language)
            ),
            ParsedPresentationEventDTO(
                ordinal: 5,
                type: "activity_finished",
                outcome: "completed",
                activityId: "act_w5_1"
            ),
            ParsedPresentationEventDTO(
                ordinal: 6,
                type: "activity_started",
                title: TownL10n.string("ios_demo_w5_run_tool_2_title", language: language),
                kind: "tool",
                activityId: "act_w5_2"
            ),
            ParsedPresentationEventDTO(
                ordinal: 7,
                type: "activity_updated",
                activityId: "act_w5_2",
                detail: TownL10n.string("ios_demo_w5_run_tool_2_detail", language: language)
            ),
            ParsedPresentationEventDTO(
                ordinal: 8,
                type: "activity_finished",
                outcome: "completed",
                activityId: "act_w5_2"
            ),
            ParsedPresentationEventDTO(
                ordinal: 9,
                type: "activity_started",
                title: TownL10n.string("ios_demo_w5_run_tool_3_title", language: language),
                kind: "command",
                activityId: "act_w5_3"
            ),
            ParsedPresentationEventDTO(
                ordinal: 10,
                type: "activity_updated",
                activityId: "act_w5_3",
                detail: TownL10n.string("ios_demo_w5_run_tool_3_detail", language: language)
            ),
            ParsedPresentationEventDTO(
                ordinal: 11,
                type: "presentation_output_created",
                outputText: TownL10n.string("ios_demo_w5_run_active_output", language: language)
            ),
            ParsedPresentationEventDTO(
                ordinal: 12,
                type: "usage_updated",
                usage: AgentRuntimeUsageUpdatedDTO(
                    model: "localmodels/qwen3-4b:Q4_K_M",
                    granularity: "step",
                    startedAtUnixMs: nowMs - 18_400,
                    firstItemAtUnixMs: nowMs - 17_820,
                    respondedAtUnixMs: nowMs - 4_200,
                    cumulativeUsage: AgentRuntimeUsageTokenCountsDTO(
                        input: 4_820,
                        cacheRead: 18_450,
                        cacheWrite: 1_240,
                        output: 1_890,
                        reasoning: 410
                    ),
                    requestCount: 3,
                    toolCount: 3,
                    toolErrorCount: 0,
                    toolTotalMs: 2_940,
                    kvHitRatio: 0.88,
                    cumulativeKvHitRatio: 0.86
                )
            ),
        ]
    }
}
