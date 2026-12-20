import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Deterministic bilingual (EN / zh-Hans) Wave 6 synthetic demo fixtures for Work (Issues, Automations
/// & Run History, Pocket Notes) and Helpers (Goal, Ongoing, Reference, Archived, Handoff, Archive Impact).
/// Zero developer jargon (`git`, `worktree`, `daemon`, `project`) appears in user-facing copy.
public enum Wave6DemoFixtures {
    // Stable IDs for tests, automation walkthroughs, and repeatable source-jump verification
    public static let issueLaunchId = "wi_w6_launch"
    public static let issueHandbookId = "wi_w6_handbook"
    public static let issueBudgetId = "wi_w6_budget"
    public static let issueArchivedId = "wi_w6_archived"

    public static let routineDigestId = "rt_w6_morning_digest"
    public static let routineRollupId = "rt_w6_friday_rollup"
    public static let routineInboxWatchId = "rt_w6_inbox_watch"

    public static let routineRunWithSourceId = "rtrun_w6_digest_with_source"
    public static let routineRunNoSourceId = "rtrun_w6_digest_no_source"
    public static let routineRunRollupId = "rtrun_w6_rollup_1"
    public static let routineRunInboxErrId = "rtrun_w6_inbox_err"

    public static let helperGoalId = "hlp_w6_launch"
    public static let helperOngoingId = "hlp_w6_briefing"
    public static let helperReferenceId = "hlp_w6_handbook"
    public static let helperArchivedId = "hlp_w6_offsite"

    public static let helperGoalPrimaryGoalId = "goal_w6_launch_signoff"
    public static let helperGoalSecondaryGoalId = "goal_w6_launch_announce"

    public static func todayDateString(_ now: Date = Date()) -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyy-MM-dd"
        return fmt.string(from: now)
    }

    // MARK: - Work Items & Actors

    public static func demoActors() -> [ActorRefDTO] {
        [
            ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex"),
            ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout"),
            ActorRefDTO(id: "act_nova", tenantId: "ten_demo", kind: "agent", displayName: "Nova"),
            ActorRefDTO(id: "act_pixel", tenantId: "ten_demo", kind: "agent", displayName: "Pixel"),
        ]
    }

    public static func demoActorAvatars() -> [String: ResolvedAvatarDTO] {
        let all = CanonicalAvatarCatalog.entries
        func avatar(_ idx: Int) -> ResolvedAvatarDTO {
            let entry = all[idx % max(1, all.count)]
            return ResolvedAvatarDTO(
                key: entry.figure,
                kind: "figure",
                figure: entry.figure,
                drawable: "avatar_\(entry.figure)",
                bgHex: entry.defaultBgHex
            )
        }
        return [
            "act_scout": avatar(3),
            "act_nova": avatar(18),
            "act_pixel": avatar(42),
            helperGoalId: avatar(7),
            helperOngoingId: avatar(29),
            helperReferenceId: avatar(53),
            helperArchivedId: avatar(68),
        ]
    }

    public static func demoIssues(language: AppLanguagePreference) -> [WorkItemRecordDTO] {
        let l = language
        let alex = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let nova = ActorRefDTO(id: "act_nova", tenantId: "ten_demo", kind: "agent", displayName: "Nova")

        return [
            WorkItemRecordDTO(
                id: issueLaunchId,
                tenantId: "ten_demo",
                number: 108,
                kind: "task",
                title: TownL10n.string("ios_demo_w6_issue_1_title", language: l),
                description: TownL10n.string("ios_demo_w6_issue_1_desc", language: l),
                state: "in_progress",
                priority: "high",
                version: 2,
                originRoomId: Wave3DemoFixtures.weeklyRoomId,
                originMessageId: Wave3DemoFixtures.weeklySummaryMessageId,
                workRoomId: Wave3DemoFixtures.weeklyRoomId,
                assignees: [
                    WorkItemAssignmentDetailDTO(
                        actor: scout,
                        assignedBy: alex,
                        assignedAt: "2026-12-20T09:10:00Z"
                    ),
                ],
                createdBy: alex,
                updatedBy: scout,
                taskExecution: WorkItemTaskExecutionSummaryDTO(
                    taskId: "tsk_\(issueLaunchId)",
                    status: "running"
                ),
                createdAt: "2026-12-19T14:20:00Z",
                updatedAt: "2026-12-20T11:30:00Z"
            ),
            WorkItemRecordDTO(
                id: issueHandbookId,
                tenantId: "ten_demo",
                number: 109,
                kind: "issue",
                title: TownL10n.string("ios_demo_w6_issue_2_title", language: l),
                description: TownL10n.string("ios_demo_w6_issue_2_desc", language: l),
                state: "waiting",
                priority: "urgent",
                waitReason: TownL10n.string("ios_demo_w6_issue_2_wait", language: l),
                wakeSource: "room_message",
                version: 1,
                originRoomId: Wave3DemoFixtures.weeklyRoomId,
                originMessageId: nil,
                workRoomId: Wave3DemoFixtures.weeklyRoomId,
                assignees: [
                    WorkItemAssignmentDetailDTO(
                        actor: nova,
                        assignedBy: alex,
                        assignedAt: "2026-12-20T08:40:00Z"
                    ),
                ],
                createdBy: alex,
                updatedBy: nova,
                taskExecution: WorkItemTaskExecutionSummaryDTO(
                    taskId: "tsk_\(issueHandbookId)",
                    status: "waiting"
                ),
                createdAt: "2026-12-18T16:00:00Z",
                updatedAt: "2026-12-20T10:15:00Z"
            ),
            WorkItemRecordDTO(
                id: issueBudgetId,
                tenantId: "ten_demo",
                number: 110,
                kind: "task",
                title: TownL10n.string("ios_demo_w6_issue_3_title", language: l),
                description: TownL10n.string("ios_demo_w6_issue_3_desc", language: l),
                state: "open",
                priority: "medium",
                version: 1,
                originRoomId: "room_acme",
                originMessageId: nil,
                assignees: [
                    WorkItemAssignmentDetailDTO(
                        actor: alex,
                        assignedBy: alex,
                        assignedAt: "2026-12-19T10:00:00Z"
                    ),
                ],
                createdBy: alex,
                updatedBy: alex,
                createdAt: "2026-12-19T10:00:00Z",
                updatedAt: "2026-12-20T09:05:00Z"
            ),
            WorkItemRecordDTO(
                id: issueArchivedId,
                tenantId: "ten_demo",
                number: 102,
                kind: "issue",
                title: TownL10n.string("ios_demo_w6_issue_4_title", language: l),
                description: TownL10n.string("ios_demo_w6_issue_4_desc", language: l),
                state: "resolved",
                priority: "low",
                resolution: "completed",
                version: 3,
                originRoomId: "room_acme",
                originMessageId: nil,
                assignees: [],
                createdBy: alex,
                updatedBy: alex,
                archivedAt: "2026-12-15T18:00:00Z",
                createdAt: "2026-12-10T09:00:00Z",
                updatedAt: "2026-12-15T18:00:00Z"
            ),
        ]
    }

    public static func demoIssueDetail(
        for item: WorkItemRecordDTO,
        language: AppLanguagePreference
    ) -> WorkItemDetailDTO {
        let l = language
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let alex = ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")

        let comments: [WorkItemCommentDTO] = item.id == issueLaunchId ? [
            WorkItemCommentDTO(
                id: "cmt_w6_1",
                tenantId: "ten_demo",
                workItemId: item.id,
                author: scout,
                body: TownL10n.string("ios_demo_w6_issue_1_comment_1", language: l),
                createdAt: "2026-12-20T10:45:00Z",
                updatedAt: "2026-12-20T10:45:00Z"
            ),
        ] : []

        let timeline: [WorkItemTimelineEntryDTO] = [
            WorkItemTimelineEntryDTO(
                type: "activity",
                activity: WorkItemActivityDTO(
                    id: "tl_w6_1_\(item.id)",
                    workItemId: item.id,
                    kind: "created",
                    actor: alex,
                    occurredAt: item.createdAt
                )
            ),
            WorkItemTimelineEntryDTO(
                type: "activity",
                activity: WorkItemActivityDTO(
                    id: "tl_w6_2_\(item.id)",
                    workItemId: item.id,
                    kind: "state_transitioned",
                    actor: scout,
                    fromState: "open",
                    toState: item.state,
                    occurredAt: item.updatedAt
                )
            ),
        ]

        let execProjection = TaskExecutionProjectionDTO(
            taskId: "tsk_\(item.id)",
            status: item.taskExecution?.status ?? "idle",
            desiredControl: item.state == "in_progress" ? "run" : "none",
            generation: 2,
            executionUpdatedAt: item.updatedAt
        )

        return WorkItemDetailDTO(
            workItemId: item.id,
            item: item,
            comments: comments,
            timeline: timeline,
            taskExecution: execProjection,
            taskConversation: TaskConversationDTO(inputs: [], cards: []),
            taskRuns: nil,
            actorAvatars: demoActorAvatars(),
            errors: WorkItemDetailErrorsDTO(),
            demo: true
        )
    }

    // MARK: - Automations / Routines & Run History

    public static func demoRoutines(language: AppLanguagePreference) -> [RoutineRecordDTO] {
        let l = language
        let tz = TimeZone.current.identifier

        let digestCadence: JSONValue = .object([
            "kind": .string("rrule"),
            "rrule": .string("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0"),
            "timezone": .string(tz),
        ])

        let rollupCadence: JSONValue = .object([
            "kind": .string("weekly"),
            "hour": .number(17),
            "minute": .number(0),
            "weekdays": .array([.string("fri")]),
            "timezone": .string(tz),
        ])

        let inboxCadence: JSONValue = .object([
            "kind": .string("event_listener"),
            "timezone": .string(tz),
            "rules": .array([
                .object([
                    "source": .string("gmail"),
                    "event": .string("new_mail"),
                    "subject": .string("Urgent"),
                ]),
            ]),
        ])

        return [
            RoutineRecordDTO(
                id: routineDigestId,
                roomId: Wave3DemoFixtures.weeklyRoomId,
                name: TownL10n.string("ios_demo_w6_routine_1_name", language: l),
                instruction: TownL10n.string("ios_demo_w6_routine_1_prompt", language: l),
                enabled: true,
                revision: 3,
                mentionActorId: "act_scout",
                cadence: digestCadence,
                runsInMode: "room",
                resultsToMode: "room",
                quietWhenUnchanged: true,
                failLoudOnMissingSource: false,
                lastFireStatus: "fired",
                lastFireAt: "2026-12-20T09:00:00Z",
                lastFireDetail: TownL10n.string("ios_demo_w6_routine_1_run_1_out", language: l),
                nextRunAt: "2026-12-21T09:00:00Z",
                createdByActorId: "act_alex",
                createdAt: "2026-12-01T08:00:00Z",
                updatedAt: "2026-12-20T09:01:00Z"
            ),
            RoutineRecordDTO(
                id: routineRollupId,
                roomId: Wave3DemoFixtures.weeklyRoomId,
                name: TownL10n.string("ios_demo_w6_routine_2_name", language: l),
                instruction: TownL10n.string("ios_demo_w6_routine_2_prompt", language: l),
                enabled: true,
                revision: 2,
                mentionActorId: "act_nova",
                cadence: rollupCadence,
                workItemId: issueLaunchId,
                runsInMode: "new_thread",
                resultsToMode: "room",
                quietWhenUnchanged: false,
                failLoudOnMissingSource: true,
                lastFireStatus: "fired",
                lastFireAt: "2026-12-18T17:00:00Z",
                lastFireDetail: TownL10n.string("ios_demo_w6_routine_2_run_1_out", language: l),
                nextRunAt: "2026-12-25T17:00:00Z",
                createdByActorId: "act_alex",
                createdAt: "2026-12-03T10:00:00Z",
                updatedAt: "2026-12-18T17:02:00Z"
            ),
            RoutineRecordDTO(
                id: routineInboxWatchId,
                roomId: "room_acme",
                name: TownL10n.string("ios_demo_w6_routine_3_name", language: l),
                instruction: TownL10n.string("ios_demo_w6_routine_3_prompt", language: l),
                enabled: false,
                revision: 1,
                mentionActorId: "act_scout",
                cadence: inboxCadence,
                runsInMode: "fresh_session",
                resultsToMode: "room",
                quietWhenUnchanged: true,
                failLoudOnMissingSource: true,
                lastFireStatus: "failed_missing_source",
                lastFireAt: "2026-12-19T15:40:00Z",
                lastFireDetail: TownL10n.string("ios_demo_w6_routine_3_run_1_err", language: l),
                lastFireError: TownL10n.string("ios_demo_w6_routine_3_run_1_err", language: l),
                createdByActorId: "act_alex",
                createdAt: "2026-12-08T11:30:00Z",
                updatedAt: "2026-12-19T15:41:00Z"
            ),
        ]
    }

    public static func demoRoutineRuns(
        routineId: String,
        language: AppLanguagePreference
    ) -> [RoutineRunDTO] {
        let l = language
        switch routineId {
        case routineDigestId:
            return [
                // Run 1: explicit sourceMessageId pointing to Weekly Report Summary (#msg_weekly_2)
                // Proves repeatable double-jump highlight & round-trip filter/detail preservation.
                RoutineRunDTO(
                    id: routineRunWithSourceId,
                    tenantId: "ten_demo",
                    roomId: Wave3DemoFixtures.weeklyRoomId,
                    routineId: routineDigestId,
                    triggerKind: "scheduled",
                    status: "succeeded",
                    startedAt: "2026-12-20T09:00:00Z",
                    finishedAt: "2026-12-20T09:00:18Z",
                    summary: TownL10n.string("ios_demo_w6_routine_1_run_1_out", language: l),
                    messageId: Wave3DemoFixtures.weeklySummaryMessageId,
                    createdAt: "2026-12-20T09:00:00Z",
                    updatedAt: "2026-12-20T09:00:18Z"
                ),
                // Run 2: deliberately NO messageId (quiet background check)
                // Proves missing source keeps user in run details without mis-jumping.
                RoutineRunDTO(
                    id: routineRunNoSourceId,
                    tenantId: "ten_demo",
                    roomId: Wave3DemoFixtures.weeklyRoomId,
                    routineId: routineDigestId,
                    triggerKind: "scheduled",
                    status: "skipped_quiet",
                    startedAt: "2026-12-19T09:00:00Z",
                    finishedAt: "2026-12-19T09:00:07Z",
                    summary: TownL10n.string("ios_demo_w6_routine_1_run_2_out", language: l),
                    messageId: nil,
                    createdAt: "2026-12-19T09:00:00Z",
                    updatedAt: "2026-12-19T09:00:07Z"
                ),
            ]
        case routineRollupId:
            return [
                RoutineRunDTO(
                    id: routineRunRollupId,
                    tenantId: "ten_demo",
                    roomId: Wave3DemoFixtures.weeklyRoomId,
                    routineId: routineRollupId,
                    triggerKind: "manual",
                    status: "succeeded",
                    startedAt: "2026-12-18T17:00:00Z",
                    finishedAt: "2026-12-18T17:00:24Z",
                    summary: TownL10n.string("ios_demo_w6_routine_2_run_1_out", language: l),
                    messageId: Wave3DemoFixtures.weeklyReplyMessageId,
                    createdAt: "2026-12-18T17:00:00Z",
                    updatedAt: "2026-12-18T17:00:24Z"
                ),
            ]
        case routineInboxWatchId:
            return [
                RoutineRunDTO(
                    id: routineRunInboxErrId,
                    tenantId: "ten_demo",
                    roomId: "room_acme",
                    routineId: routineInboxWatchId,
                    triggerKind: "event_listener",
                    status: "failed_missing_source",
                    startedAt: "2026-12-19T15:40:00Z",
                    finishedAt: "2026-12-19T15:40:04Z",
                    errorMessage: TownL10n.string("ios_demo_w6_routine_3_run_1_err", language: l),
                    foldedEventCount: 3,
                    messageId: nil,
                    createdAt: "2026-12-19T15:40:00Z",
                    updatedAt: "2026-12-19T15:40:04Z"
                ),
            ]
        default:
            return []
        }
    }

    public static func demoNamedWebhooks() -> [RoutineWebhookOptionDTO] {
        [
            RoutineWebhookOptionDTO(id: "wh_release_notify", name: "Release Notification Hook"),
            RoutineWebhookOptionDTO(id: "wh_support_alerts", name: "Support Escalations Hook"),
        ]
    }

    // MARK: - Pocket Notes

    public static func demoPocketNotes(language: AppLanguagePreference) -> [PocketNoteRecordDTO] {
        let l = language
        let todayKey = todayDateString()
        let yesterdayDate = Calendar.current.date(byAdding: .day, value: -1, to: Date()) ?? Date()
        let yesterdayKey = todayDateString(yesterdayDate)
        return [
            PocketNoteRecordDTO(
                date: todayKey,
                text: TownL10n.string("ios_demo_w6_pocket_today", language: l),
                updatedAt: "\(todayKey)T11:20:00Z"
            ),
            PocketNoteRecordDTO(
                date: yesterdayKey,
                text: TownL10n.string("ios_demo_w6_pocket_prev_body", language: l),
                updatedAt: "\(yesterdayKey)T18:30:00Z"
            ),
        ]
    }

    // MARK: - Helpers (Goal, Ongoing, Reference, Archived)

    public static func demoHelpers(language: AppLanguagePreference) -> [HelperDTO] {
        let l = language
        let allAvatars = CanonicalAvatarCatalog.entries
        func fig(_ idx: Int) -> String {
            allAvatars[idx % max(1, allAvatars.count)].figure
        }
        let weeklyRoomName = TownL10n.string("ios_demo_weekly_room_name", language: l)

        return [
            HelperDTO(
                id: helperGoalId,
                tenantId: "ten_demo",
                agentId: "act_scout",
                roomId: Wave3DemoFixtures.weeklyRoomId,
                name: TownL10n.string("ios_demo_w6_helper_goal_name", language: l),
                kind: "goal",
                description: TownL10n.string("ios_demo_w6_helper_goal_desc", language: l),
                rule: TownL10n.string("ios_demo_w6_helper_goal_rule", language: l),
                avatarKey: fig(7),
                activeGoalCount: 2,
                runningCount: 0,
                pendingDecisionCount: 1,
                activeReminderCount: 0,
                sourceCount: 1,
                latestSummary: TownL10n.string("ios_demo_w6_helper_goal_summary", language: l),
                updatedAt: "2026-12-20T11:25:00Z",
                goals: [
                    HelperGoalDTO(
                        id: helperGoalPrimaryGoalId,
                        workItemId: issueLaunchId,
                        title: TownL10n.string("ios_demo_w6_helper_goal_g1_title", language: l),
                        description: TownL10n.string("ios_demo_w6_helper_goal_g1_summary", language: l),
                        status: "idle",
                        parallelRunning: 0,
                        parallelTotal: 2,
                        summary: TownL10n.string("ios_demo_w6_helper_goal_g1_summary", language: l),
                        resultItems: [
                            TownL10n.string("ios_demo_w6_helper_goal_g1_summary", language: l),
                        ],
                        lessons: [
                            TownL10n.string("ios_demo_w6_helper_goal_rule", language: l),
                        ],
                        updatedAt: "2026-12-20T11:25:00Z"
                    ),
                    HelperGoalDTO(
                        id: helperGoalSecondaryGoalId,
                        workItemId: issueHandbookId,
                        title: TownL10n.string("ios_demo_w6_helper_goal_g2_title", language: l),
                        description: TownL10n.string("ios_demo_w6_helper_goal_g2_summary", language: l),
                        status: "waiting_decision",
                        parallelRunning: 0,
                        parallelTotal: 1,
                        pendingDecisionId: "dec_w4_weekly_draft",
                        summary: TownL10n.string("ios_demo_w6_helper_goal_g2_summary", language: l),
                        updatedAt: "2026-12-20T10:15:00Z"
                    ),
                ],
                pendingDecisions: [
                    HelperPendingDecisionDTO(
                        decisionId: "dec_w4_weekly_draft",
                        roomId: Wave3DemoFixtures.weeklyRoomId,
                        messageId: Wave3DemoFixtures.weeklySummaryMessageId,
                        kind: "outbound_draft",
                        title: TownL10n.string("ios_demo_w4_weekly_draft_title", language: l),
                        summary: TownL10n.string("ios_demo_w4_weekly_draft_subject", language: l),
                        version: 1,
                        createdAt: "2026-12-20T10:10:00Z"
                    ),
                ],
                reminders: [],
                sources: [
                    HelperSourceNoteDTO(
                        id: "src_w6_goal_1",
                        documentId: "doc_w6_1",
                        title: TownL10n.string("ios_demo_w6_helper_ref_src1_title", language: l),
                        content: TownL10n.string("ios_demo_w6_helper_ref_src1_body", language: l),
                        citation: TownL10n.string("ios_demo_w6_helper_ref_src1_cite", language: l),
                        originRoomId: Wave3DemoFixtures.weeklyRoomId,
                        originMessageId: Wave3DemoFixtures.weeklySummaryMessageId,
                        updatedAt: "2026-12-20T09:30:00Z"
                    ),
                ],
                confirmedLessons: [
                    TownL10n.string("ios_demo_w6_helper_goal_rule", language: l),
                ],
                collaborationRooms: [
                    HelperCollaborationRoomDTO(
                        roomId: Wave3DemoFixtures.weeklyRoomId,
                        roomName: weeklyRoomName,
                        roomKind: "group",
                        canRemove: true,
                        isPrimaryDm: false
                    ),
                ],
                recoveredDrafts: [],
                canDelete: true
            ),
            HelperDTO(
                id: helperOngoingId,
                tenantId: "ten_demo",
                agentId: "act_nova",
                roomId: Wave3DemoFixtures.weeklyRoomId,
                name: TownL10n.string("ios_demo_w6_helper_ongoing_name", language: l),
                kind: "ongoing",
                description: TownL10n.string("ios_demo_w6_helper_ongoing_desc", language: l),
                rule: TownL10n.string("ios_demo_w6_helper_ongoing_rule", language: l),
                avatarKey: fig(29),
                activeGoalCount: 0,
                runningCount: 0,
                pendingDecisionCount: 0,
                activeReminderCount: 1,
                sourceCount: 0,
                latestSummary: TownL10n.string("ios_demo_w6_helper_ongoing_summary", language: l),
                updatedAt: "2026-12-20T09:00:00Z",
                goals: [],
                pendingDecisions: [],
                reminders: [
                    HelperReminderDTO(
                        id: "rem_w6_morning",
                        routineId: routineDigestId,
                        roomId: Wave3DemoFixtures.weeklyRoomId,
                        name: TownL10n.string("ios_demo_w6_helper_ongoing_rem_name", language: l),
                        scheduleSummary: TownL10n.string("ios_demo_w6_helper_ongoing_rem_sched", language: l),
                        instruction: TownL10n.string("ios_demo_w6_routine_1_prompt", language: l),
                        enabled: true,
                        revision: 2,
                        nextRunAt: "2026-12-21T09:00:00Z",
                        pausedByArchive: false
                    ),
                ],
                sources: [],
                confirmedLessons: [],
                collaborationRooms: [
                    HelperCollaborationRoomDTO(
                        roomId: Wave3DemoFixtures.weeklyRoomId,
                        roomName: weeklyRoomName,
                        roomKind: "group",
                        canRemove: true,
                        isPrimaryDm: false
                    ),
                ],
                recoveredDrafts: [],
                canDelete: true
            ),
            HelperDTO(
                id: helperReferenceId,
                tenantId: "ten_demo",
                agentId: "act_pixel",
                roomId: "room_acme",
                name: TownL10n.string("ios_demo_w6_helper_ref_name", language: l),
                kind: "reference",
                description: TownL10n.string("ios_demo_w6_helper_ref_desc", language: l),
                rule: TownL10n.string("ios_demo_w6_helper_ref_rule", language: l),
                avatarKey: fig(53),
                activeGoalCount: 0,
                runningCount: 0,
                pendingDecisionCount: 0,
                activeReminderCount: 0,
                sourceCount: 2,
                latestSummary: TownL10n.string("ios_demo_w6_helper_ref_summary", language: l),
                updatedAt: "2026-12-19T17:10:00Z",
                goals: [],
                pendingDecisions: [],
                reminders: [],
                sources: [
                    HelperSourceNoteDTO(
                        id: "src_w6_ref_1",
                        documentId: "doc_w6_ref_1",
                        title: TownL10n.string("ios_demo_w6_helper_ref_src1_title", language: l),
                        content: TownL10n.string("ios_demo_w6_helper_ref_src1_body", language: l),
                        citation: TownL10n.string("ios_demo_w6_helper_ref_src1_cite", language: l),
                        updatedAt: "2026-12-19T17:10:00Z"
                    ),
                    HelperSourceNoteDTO(
                        id: "src_w6_ref_2",
                        documentId: "doc_w6_ref_2",
                        title: TownL10n.string("ios_demo_w6_helper_ref_src2_title", language: l),
                        content: TownL10n.string("ios_demo_w6_helper_ref_src2_body", language: l),
                        citation: TownL10n.string("ios_demo_w6_helper_ref_src2_cite", language: l),
                        updatedAt: "2026-12-18T14:00:00Z"
                    ),
                ],
                confirmedLessons: [],
                collaborationRooms: [],
                recoveredDrafts: [],
                canDelete: true
            ),
            HelperDTO(
                id: helperArchivedId,
                tenantId: "ten_demo",
                agentId: "act_scout",
                roomId: "room_acme",
                name: TownL10n.string("ios_demo_w6_helper_arch_name", language: l),
                kind: "goal",
                description: TownL10n.string("ios_demo_w6_helper_arch_desc", language: l),
                rule: "",
                avatarKey: fig(68),
                archivedAt: "2026-11-05T19:00:00Z",
                readOnly: true,
                activeGoalCount: 0,
                runningCount: 0,
                pendingDecisionCount: 0,
                activeReminderCount: 0,
                sourceCount: 0,
                latestSummary: TownL10n.string("ios_demo_w6_helper_arch_summary", language: l),
                updatedAt: "2026-11-05T19:00:00Z",
                goals: [],
                pendingDecisions: [],
                reminders: [],
                sources: [],
                confirmedLessons: [
                    TownL10n.string("ios_demo_w6_helper_arch_lesson1", language: l),
                    TownL10n.string("ios_demo_w6_helper_arch_lesson2", language: l),
                ],
                collaborationRooms: [],
                recoveredDrafts: [
                    HelperRecoveredDraftDTO(
                        id: "rdraft_w6_arch_1",
                        tenantId: "ten_demo",
                        helperId: helperArchivedId,
                        roomId: "room_acme",
                        idempotencyKey: "idem_w6_arch_1",
                        text: TownL10n.string("ios_demo_w6_helper_arch_draft", language: l),
                        reasonCode: "helper_archived",
                        createdAt: "2026-11-05T19:00:00Z"
                    ),
                ],
                canDelete: true
            ),
        ]
    }
}
