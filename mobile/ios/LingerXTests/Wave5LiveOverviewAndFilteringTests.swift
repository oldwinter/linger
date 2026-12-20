import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave5LiveOverviewAndFilteringTests: XCTestCase {
    private func isoOffset(_ secondsAgo: TimeInterval, from now: Date) -> String {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime]
        return fmt.string(from: now.addingTimeInterval(-secondsAgo))
    }

    private func makeFixtureScope(now: Date) -> LiveScopeDTO {
        let pending1 = PendingDecisionDTO(
            roomId: "room_weekly",
            roomName: "Weekly Report",
            messageId: "m_dec_1",
            card: DecisionCardDTO(
                decisionId: "dec_1",
                kind: "connector_write",
                status: "pending",
                title: "Send report",
                requester: ActorRefDTO(id: "act_scout", displayName: "Scout")
            ),
            createdAt: isoOffset(120, from: now),
            snoozed: false
        )
        let pendingSnoozed = PendingDecisionDTO(
            roomId: "room_weekly",
            roomName: "Weekly Report",
            messageId: "m_dec_2",
            card: DecisionCardDTO(
                decisionId: "dec_snoozed",
                kind: "action_confirmation",
                status: "pending",
                title: "Snoozed item",
                requester: ActorRefDTO(id: "act_scout", displayName: "Scout")
            ),
            createdAt: isoOffset(300, from: now),
            snoozed: true
        )
        let activeRun = RoomRunStatusDTO(
            runId: "run_active",
            roomId: "room_weekly",
            agent: RoomRunStatusAgentRefDTO(id: "act_scout", displayName: "Scout"),
            status: RunStatusConstants.active,
            createdAt: isoOffset(180, from: now),
            updatedAt: isoOffset(15, from: now),
            sourceMessageId: "m_src_1"
        )
        let recoveryRun = RoomRunStatusDTO(
            runId: "run_recovery",
            roomId: "room_acme",
            agent: RoomRunStatusAgentRefDTO(id: "act_ada", displayName: "Ada"),
            status: RunStatusConstants.aborted,
            createdAt: isoOffset(5_400, from: now),
            updatedAt: isoOffset(5_000, from: now),
            resumeAvailable: true,
            recoveryInterruptedCause: "process_interrupted",
            sourceMessageId: "m_src_2"
        )
        let completedRun = RoomRunStatusDTO(
            runId: "run_completed",
            roomId: "room_weekly",
            agent: RoomRunStatusAgentRefDTO(id: "act_ada", displayName: "Ada"),
            status: RunStatusConstants.completed,
            createdAt: isoOffset(3 * 86_400, from: now),
            updatedAt: isoOffset(3 * 86_400, from: now),
            sourceMessageId: "m_src_3"
        )
        let waitingTask = TenantRunningTaskDTO(
            taskId: "task_wait",
            workItemId: "wi_1",
            originRoomId: "room_weekly",
            assigneeAgentId: "act_scout",
            assigneeName: "Scout",
            startedAt: isoOffset(240, from: now),
            title: "Export Weekly PDF",
            status: "waiting_for_approval",
            originMessageId: "m_src_1"
        )
        let workingTask = TenantRunningTaskDTO(
            taskId: "task_work",
            originRoomId: "room_acme",
            assigneeAgentId: "act_ada",
            assigneeName: "Ada",
            startedAt: isoOffset(400, from: now),
            title: "Nightly Sync",
            status: "running",
            originMessageId: nil
        )
        let terminal = BlockedTerminalDTO(
            id: "term_1",
            computerId: "comp_1",
            computerName: "Studio Mac",
            address: "herdr://studio/1",
            name: "Shell",
            title: "confirm",
            roomId: "room_weekly",
            roomName: "Weekly Report",
            blockKind: "confirm_prompt",
            updatedAt: isoOffset(60, from: now),
            snoozed: false
        )
        return LiveScopeDTO(
            activeRuns: [activeRun, activeRun, recoveryRun, completedRun], // includes intentional dup to test dedup
            runningTasks: [waitingTask, workingTask],
            pendingDecisions: [pending1, pending1, pendingSnoozed],
            blockedTerminals: [terminal],
            needsYouAvailable: true
        )
    }

    func testOverviewGroupsFourStatusBucketsWithDeduplicationAndCounts() {
        let now = Date()
        let scope = makeFixtureScope(now: now)
        let snapshot = LiveOverviewEngine.project(scope: scope, filters: LiveOpsFilterState(), now: now)

        // Needs confirmation: 1 non-snoozed deduped decision + 1 waiting task + 1 terminal = 3
        XCTAssertEqual(snapshot.pendingDecisions.count, 1)
        XCTAssertEqual(snapshot.waitingTasks.count, 1)
        XCTAssertEqual(snapshot.blockedTerminals.count, 1)
        XCTAssertEqual(snapshot.needsConfirmationCount, 3)

        // In progress: 1 deduped active run + 1 working task = 2
        XCTAssertEqual(snapshot.activeRuns.count, 1)
        XCTAssertEqual(snapshot.workingTasks.count, 1)
        XCTAssertEqual(snapshot.inProgressCount, 2)

        // Needs recovery: 1 aborted run
        XCTAssertEqual(snapshot.recoveryRuns.count, 1)
        XCTAssertEqual(snapshot.needsRecoveryCount, 1)

        // Completed: 1 completed run
        XCTAssertEqual(snapshot.completedRuns.count, 1)
        XCTAssertEqual(snapshot.completedCount, 1)
        XCTAssertEqual(snapshot.totalVisibleCount, 7)

        // Badge counts match PR #1386 expectations (deduplicated)
        XCTAssertEqual(LiveRunsOrdering.needsYouCount(scope), 2) // 1 deduped pending decision + 1 blocked terminal
        XCTAssertEqual(LiveRunsOrdering.runningCount(scope), 3)  // 1 deduped active run + 2 tasks
    }

    func testOverviewFilteringByStatusTimeAssistantAndRoom() {
        let now = Date()
        let scope = makeFixtureScope(now: now)

        // Filter by Status = needsRecovery
        let onlyRecovery = LiveOverviewEngine.project(
            scope: scope,
            filters: LiveOpsFilterState(statusFilter: .needsRecovery),
            now: now
        )
        XCTAssertEqual(onlyRecovery.needsConfirmationCount, 0)
        XCTAssertEqual(onlyRecovery.inProgressCount, 0)
        XCTAssertEqual(onlyRecovery.needsRecoveryCount, 1)
        XCTAssertEqual(onlyRecovery.completedCount, 0)

        // Filter by Time = lastHour (drops 90-min-old recoveryRun & 3-day-old completedRun)
        let lastHour = LiveOverviewEngine.project(
            scope: scope,
            filters: LiveOpsFilterState(timeFilter: .lastHour),
            now: now
        )
        XCTAssertEqual(lastHour.needsRecoveryCount, 0)
        XCTAssertEqual(lastHour.completedCount, 0)
        XCTAssertEqual(lastHour.needsConfirmationCount, 3)
        XCTAssertEqual(lastHour.inProgressCount, 2)

        // Filter by Assistant = act_scout
        let scoutOnly = LiveOverviewEngine.project(
            scope: scope,
            filters: LiveOpsFilterState(agentIdFilter: "act_scout"),
            now: now
        )
        XCTAssertEqual(scoutOnly.pendingDecisions.count, 1)
        XCTAssertEqual(scoutOnly.waitingTasks.count, 1)
        XCTAssertEqual(scoutOnly.activeRuns.count, 1)
        XCTAssertEqual(scoutOnly.workingTasks.count, 0)
        XCTAssertEqual(scoutOnly.recoveryRuns.count, 0)
        XCTAssertEqual(scoutOnly.completedRuns.count, 0)

        // Filter by Room = room_acme
        let acmeOnly = LiveOverviewEngine.project(
            scope: scope,
            filters: LiveOpsFilterState(roomIdFilter: "room_acme"),
            now: now
        )
        XCTAssertEqual(acmeOnly.needsConfirmationCount, 0)
        XCTAssertEqual(acmeOnly.workingTasks.count, 1)
        XCTAssertEqual(acmeOnly.recoveryRuns.count, 1)

        // Combined Room + Assistant filter
        let combined = LiveOverviewEngine.project(
            scope: scope,
            filters: LiveOpsFilterState(agentIdFilter: "act_ada", roomIdFilter: "room_weekly"),
            now: now
        )
        XCTAssertEqual(combined.completedRuns.count, 1)
        XCTAssertEqual(combined.totalVisibleCount, 1)

        // Facet extraction
        let rooms = LiveOverviewEngine.availableRooms(scope: scope, roomNames: ["room_weekly": "Weekly Report", "room_acme": "Acme Ops"])
        XCTAssertEqual(rooms.map(\.id), ["room_acme", "room_weekly"])
        let agents = LiveOverviewEngine.availableAgents(scope: scope)
        XCTAssertEqual(agents.map(\.id), ["act_ada", "act_scout"])
    }

    @MainActor
    func testAccountIsolationWipesLiveOpsFiltersAndRunCachesAtomically() {
        let isolation = AccountIsolationCoordinator(
            scopedDrafts: ScopedDraftsStore(secretStore: InMemorySecretStore(), debounceMs: 0),
            reviewEdits: ReviewEditsStore()
        )
        let hostA = WorkIdentityScopeKey(hostId: "host_a", accountId: "acc_1", tenantId: "ten_1", actorId: "act_1", demoMode: false, nativeCoreActive: true)
        let hostB = WorkIdentityScopeKey(hostId: "host_b", accountId: "acc_1", tenantId: "ten_1", actorId: "act_1", demoMode: false, nativeCoreActive: true)

        XCTAssertFalse(isolation.reconcile(with: hostA, biometricLocked: false))
        isolation.recordLiveOpsState(
            filterState: LiveOpsFilterState(activeTab: .runs, statusFilter: .inProgress, timeFilter: .lastHour, agentIdFilter: "act_scout", roomIdFilter: "room_weekly", scrollAnchorId: "run_1"),
            cachedRunId: "run_secret_a",
            selectedComputerId: "comp_a"
        )
        XCTAssertTrue(isolation.liveOpsFilterState.hasActiveOverviewFilters)
        XCTAssertEqual(isolation.liveOpsCachedRunIDs, ["run_secret_a"])
        XCTAssertEqual(isolation.liveOpsSelectedComputerId, "comp_a")

        // Same-host offline drop does NOT wipe filters
        XCTAssertFalse(isolation.reconcile(with: hostA, biometricLocked: false))
        XCTAssertEqual(isolation.liveOpsFilterState.roomIdFilter, "room_weekly")

        // Cross-host transition atomically purges Live Ops filter state, cached runs, and selected computer
        XCTAssertTrue(isolation.reconcile(with: hostB, biometricLocked: false))
        XCTAssertFalse(isolation.liveOpsFilterState.hasActiveOverviewFilters)
        XCTAssertEqual(isolation.liveOpsFilterState.activeTab, .overview)
        XCTAssertTrue(isolation.liveOpsCachedRunIDs.isEmpty)
        XCTAssertNil(isolation.liveOpsSelectedComputerId)
    }
}
