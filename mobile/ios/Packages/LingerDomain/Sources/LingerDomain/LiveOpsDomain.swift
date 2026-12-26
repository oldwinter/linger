import Foundation
import LingerCoreBridge
import LingerDesignSystem

// MARK: - Live Center Tabs & Filter State

public enum LiveTabKey: String, CaseIterable, Codable, Sendable, Identifiable {
    case overview = "overview"
    case needsYou = "needs_you"
    case runs = "runs"
    case agents = "agents"
    case compute = "compute"

    public var id: String { rawValue }
}

public enum LiveStatusFilter: String, CaseIterable, Codable, Sendable, Identifiable {
    case all
    case needsConfirmation
    case inProgress
    case needsRecovery
    case completed

    public var id: String { rawValue }
}

public enum LiveTimeWindowFilter: String, CaseIterable, Codable, Sendable, Identifiable {
    case all
    case lastHour
    case today
    case last7Days

    public var id: String { rawValue }

    public func matches(isoTimestamp: String?, now: Date = Date(), calendar: Calendar = .current) -> Bool {
        guard self != .all else { return true }
        guard let raw = isoTimestamp?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            // Keep items without timestamps visible only for .all or active items;
            // callers pass createdAt/updatedAt/startedAt.
            return true
        }
        guard let date = TownTimestampFormatter.parseISO8601(raw) else { return true }
        let delta = now.timeIntervalSince(date)
        switch self {
        case .all:
            return true
        case .lastHour:
            return delta <= 3_600
        case .today:
            return calendar.isDate(date, inSameDayAs: now)
        case .last7Days:
            return delta <= 7 * 86_400
        }
    }
}

/// Complete Live Ops navigation & filter state preserved across source-message round-trips
/// and atomically reset on host/account switch via `AccountIsolationCoordinator`.
public struct LiveOpsFilterState: Equatable, Sendable {
    public var activeTab: LiveTabKey
    public var statusFilter: LiveStatusFilter
    public var timeFilter: LiveTimeWindowFilter
    public var agentIdFilter: String?
    public var roomIdFilter: String?
    public var scrollAnchorId: String?

    public init(
        activeTab: LiveTabKey = .overview,
        statusFilter: LiveStatusFilter = .all,
        timeFilter: LiveTimeWindowFilter = .all,
        agentIdFilter: String? = nil,
        roomIdFilter: String? = nil,
        scrollAnchorId: String? = nil
    ) {
        self.activeTab = activeTab
        self.statusFilter = statusFilter
        self.timeFilter = timeFilter
        self.agentIdFilter = agentIdFilter
        self.roomIdFilter = roomIdFilter
        self.scrollAnchorId = scrollAnchorId
    }

    public var hasActiveOverviewFilters: Bool {
        statusFilter != .all || timeFilter != .all || agentIdFilter != nil || roomIdFilter != nil
    }

    public mutating func clearFilters() {
        statusFilter = .all
        timeFilter = .all
        agentIdFilter = nil
        roomIdFilter = nil
    }

    public mutating func resetAll() {
        activeTab = .overview
        clearFilters()
        scrollAnchorId = nil
    }
}

/// Navigation destinations pushed onto Live Ops' own `NavigationStack` so opening Run Watch
/// or jumping to a Source Message preserves Live Ops' exact filter & scroll state on Back.
public enum LiveNavDestination: Hashable, Sendable {
    case runWatch(roomId: String, runId: String)
    case sourceChat(roomId: String)
    case taskDetail(taskId: String)
}

// MARK: - Live Overview Grouping & Filter Engine

public struct LiveOverviewSnapshot: Equatable, Sendable {
    public let pendingDecisions: [PendingDecisionDTO]
    public let waitingTasks: [TenantRunningTaskDTO]
    public let blockedTerminals: [BlockedTerminalDTO]
    public let activeRuns: [RoomRunStatusDTO]
    public let workingTasks: [TenantRunningTaskDTO]
    public let recoveryRuns: [RoomRunStatusDTO]
    public let completedRuns: [RoomRunStatusDTO]

    public var needsConfirmationCount: Int {
        pendingDecisions.count + waitingTasks.count + blockedTerminals.count
    }

    public var inProgressCount: Int {
        activeRuns.count + workingTasks.count
    }

    public var needsRecoveryCount: Int {
        recoveryRuns.count
    }

    public var completedCount: Int {
        completedRuns.count
    }

    public var totalVisibleCount: Int {
        needsConfirmationCount + inProgressCount + needsRecoveryCount + completedCount
    }

    public var isEmpty: Bool {
        totalVisibleCount == 0
    }
}

public struct LiveFilterFacetOption: Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public enum LiveOverviewEngine {
    /// Dedupes, filters by Status / Time / Assistant / Room, and groups into the 4 Scheme A
    /// Live Center status buckets: Needs confirmation, In progress, Needs recovery / Attention, Completed.
    public static func project(
        scope: LiveScopeDTO,
        filters: LiveOpsFilterState,
        now: Date = Date(),
        calendar: Calendar = .current,
        includeTerminals: Bool = true
    ) -> LiveOverviewSnapshot {
        let dedupPending = deduplicate(scope.pendingDecisions.filter { $0.card.isPending && !$0.snoozed }) {
            "\($0.roomId):\($0.card.decisionId)"
        }
        let dedupTerminals = includeTerminals
            ? deduplicate(scope.blockedTerminals.filter { !$0.snoozed }) { $0.id }
            : []
        let dedupRuns = deduplicate(LiveRunsOrdering.sorted(scope.activeRuns)) { "\($0.roomId):\($0.runId)" }
        let dedupTasks = deduplicate(scope.runningTasks) { "\($0.originRoomId):\($0.taskId)" }

        let roomFilter = filters.roomIdFilter?.trimmingCharacters(in: .whitespacesAndNewlines)
        let agentFilter = filters.agentIdFilter?.trimmingCharacters(in: .whitespacesAndNewlines)

        func matchesRoom(_ roomId: String?) -> Bool {
            guard let roomFilter, !roomFilter.isEmpty else { return true }
            return roomId == roomFilter
        }

        func matchesAgent(_ agentId: String?) -> Bool {
            guard let agentFilter, !agentFilter.isEmpty else { return true }
            return agentId == agentFilter
        }

        let filteredPending = dedupPending.filter { item in
            matchesRoom(item.roomId)
                && matchesAgent(item.card.requester?.id)
                && filters.timeFilter.matches(isoTimestamp: item.createdAt, now: now, calendar: calendar)
        }

        let filteredTerminals = dedupTerminals.filter { term in
            matchesRoom(term.roomId)
                && (agentFilter == nil || agentFilter?.isEmpty == true)
                && filters.timeFilter.matches(isoTimestamp: term.updatedAt, now: now, calendar: calendar)
        }

        let filteredTasks = dedupTasks.filter { task in
            let targetRoom = task.originRoomId.isEmpty ? task.assigneeRoomId : task.originRoomId
            return matchesRoom(targetRoom)
                && matchesAgent(task.assigneeAgentId)
                && filters.timeFilter.matches(isoTimestamp: task.startedAt, now: now, calendar: calendar)
        }

        let filteredRuns = dedupRuns.filter { run in
            matchesRoom(run.roomId)
                && matchesAgent(run.agent.id)
                && filters.timeFilter.matches(
                    isoTimestamp: run.updatedAt.isEmpty ? run.createdAt : run.updatedAt,
                    now: now,
                    calendar: calendar
                )
        }

        let waitingTasks = filteredTasks.filter(\.isWaitingForApproval)
        let workingTasks = filteredTasks.filter { !$0.isWaitingForApproval }
        let activeRuns = filteredRuns.filter(\.isActive)
        let completedRuns = filteredRuns.filter { $0.status.lowercased() == RunStatusConstants.completed }
        let recoveryRuns = filteredRuns.filter { !$0.isActive && $0.status.lowercased() != RunStatusConstants.completed }

        let includeNeeds = filters.statusFilter == .all || filters.statusFilter == .needsConfirmation
        let includeInProgress = filters.statusFilter == .all || filters.statusFilter == .inProgress
        let includeRecovery = filters.statusFilter == .all || filters.statusFilter == .needsRecovery
        let includeCompleted = filters.statusFilter == .all || filters.statusFilter == .completed

        return LiveOverviewSnapshot(
            pendingDecisions: includeNeeds ? filteredPending : [],
            waitingTasks: includeNeeds ? waitingTasks : [],
            blockedTerminals: includeNeeds ? filteredTerminals : [],
            activeRuns: includeInProgress ? activeRuns : [],
            workingTasks: includeInProgress ? workingTasks : [],
            recoveryRuns: includeRecovery ? recoveryRuns : [],
            completedRuns: includeCompleted ? completedRuns : []
        )
    }

    public static func availableRooms(
        scope: LiveScopeDTO,
        roomNames: [String: String],
        includeTerminals: Bool = true
    ) -> [LiveFilterFacetOption] {
        var seen = Set<String>()
        var options: [LiveFilterFacetOption] = []
        func add(_ roomId: String?, fallbackName: String = "") {
            guard let id = roomId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else { return }
            guard seen.insert(id).inserted else { return }
            let label = roomNames[id]?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolved = (label?.isEmpty == false ? label! : (fallbackName.isEmpty ? id : fallbackName))
            options.append(LiveFilterFacetOption(id: id, label: resolved))
        }
        for d in scope.pendingDecisions { add(d.roomId, fallbackName: d.roomName) }
        for r in scope.activeRuns { add(r.roomId) }
        for t in scope.runningTasks { add(t.originRoomId.isEmpty ? t.assigneeRoomId : t.originRoomId) }
        if includeTerminals {
            for term in scope.blockedTerminals { add(term.roomId, fallbackName: term.roomName) }
        }
        return options.sorted { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
    }

    public static func availableAgents(scope: LiveScopeDTO) -> [LiveFilterFacetOption] {
        var seen = Set<String>()
        var options: [LiveFilterFacetOption] = []
        func add(_ id: String?, name: String?) {
            guard let cleanId = id?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanId.isEmpty else { return }
            guard seen.insert(cleanId).inserted else { return }
            let cleanName = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            options.append(LiveFilterFacetOption(id: cleanId, label: cleanName.isEmpty ? cleanId : cleanName))
        }
        for d in scope.pendingDecisions {
            add(d.card.requester?.id, name: d.card.requester?.displayName)
        }
        for r in scope.activeRuns {
            add(r.agent.id, name: r.agent.displayName)
        }
        for t in scope.runningTasks {
            add(t.assigneeAgentId, name: t.assigneeName)
        }
        return options.sorted { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
    }

    private static func deduplicate<T>(_ items: [T], key: (T) -> String) -> [T] {
        var seen = Set<String>()
        var result: [T] = []
        for item in items {
            let k = key(item)
            if seen.insert(k).inserted {
                result.append(item)
            }
        }
        return result
    }
}

// MARK: - Strict Source-Message Validation (aligned with Android MessageSource.kt)

public enum SourceUnavailableReason: Equatable, Sendable {
    case missingSource
    case offline
    case noAccess
    case decisionNoLongerPending

    public var localizationKey: String {
        switch self {
        case .missingSource: return "graphite_missing"
        case .offline: return "graphite_offline"
        case .noAccess: return "graphite_access"
        case .decisionNoLongerPending: return "graphite_expired"
        }
    }
}

public extension MessageSource {
    /// Only true when both `roomId` and `messageId` are explicitly populated.
    /// Never substitutes a target room when `messageId` is missing!
    var hasExplicitSourceAnchor: Bool {
        !roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !messageId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func unavailableReason(
        core: CoreScopeDTO,
        effectiveOnline: Bool,
        rooms: [RoomListItemDTO]
    ) -> SourceUnavailableReason? {
        guard hasExplicitSourceAnchor else { return .missingSource }
        if !core.demoMode && (!effectiveOnline || !core.isConnected) {
            return .offline
        }
        let matchingRooms = rooms.filter { $0.id == roomId }
        guard matchingRooms.count == 1, let room = matchingRooms.first else {
            return .noAccess
        }
        let actorId = core.currentActorId()
        let effectiveActor = actorId.isEmpty && core.demoMode ? "act_alex" : actorId
        if room.isLeft || effectiveActor.isEmpty {
            return .noAccess
        }
        let coreTenant = core.tenantId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hostTenant = core.activeHost?.tenantId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedTenant = (coreTenant?.isEmpty == false ? coreTenant : nil)
            ?? (hostTenant?.isEmpty == false ? hostTenant : nil)
        if !core.demoMode && (resolvedTenant == nil || (core.activeHost?.id.isEmpty ?? true)) {
            return .noAccess
        }
        if let resolvedTenant, !room.tenantId.isEmpty, room.tenantId != resolvedTenant {
            return .noAccess
        }
        if !tenantId.isEmpty, !room.tenantId.isEmpty, room.tenantId != tenantId {
            return .noAccess
        }
        return nil
    }
}

public extension RoomRunStatusDTO {
    /// Returns a `MessageSource` ONLY when the run explicitly carries both `roomId` and `sourceMessageId`.
    var explicitMessageSource: MessageSource? {
        guard let msgId = sourceMessageId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !msgId.isEmpty,
              !roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            return nil
        }
        return MessageSource(roomId: roomId, messageId: msgId)
    }
}

public extension TenantRunningTaskDTO {
    /// Returns an immediately known `MessageSource` when `originMessageId` is attached directly,
    /// or `nil` if missing (requiring `work.detail` resolution or keeping task detail open).
    var directMessageSource: MessageSource? {
        guard let msgId = originMessageId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !msgId.isEmpty,
              !originRoomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            return nil
        }
        return MessageSource(roomId: originRoomId, messageId: msgId)
    }

    /// True if the task can attempt source jump (either direct `originMessageId` or resolvable `workItemId` + `originRoomId`).
    var canResolveSource: Bool {
        directMessageSource != nil
            || (!workItemId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && !originRoomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
}

// MARK: - Needs You Snooze & Ordering (aligned with LiveOpsController.kt)

public enum NeedsYouItemKind {
    public static let decision = "decision"
    public static let herdrTerminal = "herdr_terminal"
}

public enum SnoozePreset: String, CaseIterable, Sendable, Identifiable {
    case oneHour
    case laterToday
    case tomorrow

    public var id: String { rawValue }

    /// Exact match with Go `api.ComputeSnoozeUntil` & Android `SnoozePreset.until`.
    public func until(now: Date = Date(), timeZone: TimeZone = .current) -> Date {
        let truncatedNow = Date(timeIntervalSince1970: floor(now.timeIntervalSince1970))
        switch self {
        case .oneHour:
            return truncatedNow.addingTimeInterval(3_600)
        case .laterToday:
            return truncatedNow.addingTimeInterval(3 * 3_600)
        case .tomorrow:
            var cal = Calendar(identifier: .gregorian)
            cal.timeZone = timeZone
            var comps = cal.dateComponents([.year, .month, .day], from: truncatedNow)
            comps.hour = 9
            comps.minute = 0
            comps.second = 0
            if let todayNine = cal.date(from: comps),
               let tomorrowNine = cal.date(byAdding: .day, value: 1, to: todayNine),
               tomorrowNine > truncatedNow
            {
                return tomorrowNine
            }
            return truncatedNow.addingTimeInterval(24 * 3_600)
        }
    }

    public func iso8601Until(now: Date = Date(), timeZone: TimeZone = .current) -> String {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime]
        fmt.timeZone = TimeZone(secondsFromGMT: 0)
        return fmt.string(from: until(now: now, timeZone: timeZone))
    }
}

public enum LiveRunsOrdering {
    /// Native room statuses may omit a message anchor. Never infer it from the last reply.
    public static func roomSummary(_ runs: [RoomRunStatusDTO], roomId: String) -> RoomRunStatusDTO? {
        guard let latest = sorted(runs.filter { $0.roomId == roomId }).first,
              !latest.isActive, latest.explicitMessageSource == nil else { return nil }
        return latest
    }

    /// Active runs first, newest `createdAt` first within each group.
    public static func sorted(_ runs: [RoomRunStatusDTO]) -> [RoomRunStatusDTO] {
        runs.sorted { lhs, rhs in
            if lhs.isActive != rhs.isActive {
                return lhs.isActive && !rhs.isActive
            }
            let lTime = lhs.createdAt.isEmpty ? lhs.updatedAt : lhs.createdAt
            let rTime = rhs.createdAt.isEmpty ? rhs.updatedAt : rhs.createdAt
            if lTime != rTime {
                return lTime > rTime
            }
            return lhs.runId < rhs.runId
        }
    }

    public static func runningCount(_ scope: LiveScopeDTO) -> Int {
        var seenRuns = Set<String>()
        var activeRunCount = 0
        for run in scope.activeRuns where run.isActive {
            if seenRuns.insert("\(run.roomId):\(run.runId)").inserted {
                activeRunCount += 1
            }
        }
        var seenTasks = Set<String>()
        var taskCount = 0
        for task in scope.runningTasks {
            if seenTasks.insert("\(task.originRoomId):\(task.taskId)").inserted {
                taskCount += 1
            }
        }
        return activeRunCount + taskCount
    }

    public static func needsYouCount(
        _ scope: LiveScopeDTO,
        blockedTerminalCount: Int = 0,
        includeTerminals: Bool = true
    ) -> Int {
        var seenDecisions = Set<String>()
        var decisionCount = 0
        for dec in scope.pendingDecisions where dec.card.isPending && !dec.snoozed {
            if seenDecisions.insert("\(dec.roomId):\(dec.card.decisionId)").inserted {
                decisionCount += 1
            }
        }
        guard includeTerminals else {
            return decisionCount
        }
        var seenTerminals = Set<String>()
        var terminalCount = 0
        for term in scope.blockedTerminals where !term.snoozed {
            if seenTerminals.insert(term.id).inserted {
                terminalCount += 1
            }
        }
        return decisionCount + max(terminalCount, blockedTerminalCount)
    }
}

/// Checks strictly the structured OSC 7501 block kind field (never matches natural-language prose).
public func isDestructiveTerminalBlockKind(_ blockKind: String?) -> Bool {
    let kind = blockKind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    return kind == "destructive" || kind == "confirm_destructive"
}

// MARK: - Run Watch Presentation Fold & L2 Restart-Resume (aligned with RunWatchController.kt)

public enum RunTone: String, Equatable, Sendable {
    case info
    case success
    case warning
    case danger
}

public enum RunRecoveryBadgeKind: String, Equatable, Sendable {
    case none
    case autoResumed
    case manualResumed
}

public enum RunResumePromptKind: String, Equatable, Sendable {
    case none
    case interrupted
    case pausedOnQuit
    case capExhausted
}

public enum RunRecoveryCauseKind: String, Equatable, Sendable {
    case none
    case processInterrupted
    case updateInstall
    case hostRestart
    case manualQuit
}

public struct RunRecoverySummary: Equatable, Sendable {
    public let badgeKind: RunRecoveryBadgeKind
    public let attemptNumber: Int
    public let maxAttempts: Int
    public let causeKind: RunRecoveryCauseKind
    public let resumedFromRunId: String
    public let resumePrompt: RunResumePromptKind

    public init(
        badgeKind: RunRecoveryBadgeKind = .none,
        attemptNumber: Int = 1,
        maxAttempts: Int = 2,
        causeKind: RunRecoveryCauseKind = .none,
        resumedFromRunId: String = "",
        resumePrompt: RunResumePromptKind = .none
    ) {
        self.badgeKind = badgeKind
        self.attemptNumber = attemptNumber
        self.maxAttempts = maxAttempts
        self.causeKind = causeKind
        self.resumedFromRunId = resumedFromRunId
        self.resumePrompt = resumePrompt
    }

    public var showAttemptFraction: Bool {
        badgeKind == .autoResumed && attemptNumber > 1
    }

    public var canManualResume: Bool {
        resumePrompt != .none
    }

    public var isCapExhausted: Bool {
        resumePrompt == .capExhausted
    }

    public var showRecoveryCallout: Bool {
        badgeKind != .none || canManualResume
    }

    public var shouldShowFailureCode: Bool {
        !canManualResume || causeKind == .none
    }
}

public enum RunResumeOutcomeKind: String, Equatable, Sendable {
    case resumed
    case alreadyResumed
    case alreadyActive
    case notResumable
    case failed
}

public struct RunResumeOutcome: Equatable, Sendable {
    public let kind: RunResumeOutcomeKind
    public let resumedRunId: String?
    public let errorMessage: String?

    public init(kind: RunResumeOutcomeKind, resumedRunId: String? = nil, errorMessage: String? = nil) {
        self.kind = kind
        self.resumedRunId = resumedRunId
        self.errorMessage = errorMessage
    }

    public var isError: Bool {
        kind == .notResumable || kind == .failed
    }

    public var shouldSwitchRun: Bool {
        guard let resumedRunId, !resumedRunId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return false
        }
        return kind == .resumed || kind == .alreadyResumed || kind == .alreadyActive
    }
}

/// Classifies a `runs.resume` corebridge response across all 4 HTTP 200 states plus transport failure.
public func parseManualResumeOutcome(_ resp: ActionResponseDTO) -> RunResumeOutcome {
    guard resp.ok else {
        let msg = resp.message?.trimmingCharacters(in: .whitespacesAndNewlines)
        return RunResumeOutcome(kind: .failed, errorMessage: (msg?.isEmpty == false) ? msg : nil)
    }
    let obj = resp.data?.objectValue
    let status = obj?["status"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let primaryRunId = obj?["resumed_run_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
    let fallbackActiveId = obj?["active_run_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resumedRunId = (primaryRunId?.isEmpty == false ? primaryRunId : nil)
        ?? (fallbackActiveId?.isEmpty == false ? fallbackActiveId : nil)

    switch status {
    case "resumed", "":
        return RunResumeOutcome(kind: .resumed, resumedRunId: resumedRunId)
    case "already_resumed":
        return RunResumeOutcome(kind: .alreadyResumed, resumedRunId: resumedRunId)
    case "already_active":
        return RunResumeOutcome(kind: .alreadyActive, resumedRunId: resumedRunId)
    case "not_resumable":
        return RunResumeOutcome(kind: .notResumable)
    default:
        let msg = resp.message?.trimmingCharacters(in: .whitespacesAndNewlines)
        return RunResumeOutcome(kind: .notResumable, errorMessage: (msg?.isEmpty == false) ? msg : nil)
    }
}

public struct RunActivity: Equatable, Identifiable, Sendable {
    public let id: String
    public let kind: String
    public let title: String
    public var detail: String
    public var outcome: String
    public var blocks: [AgentRuntimeActivityContentBlockDTO]

    public init(
        id: String,
        kind: String,
        title: String,
        detail: String = "",
        outcome: String = "",
        blocks: [AgentRuntimeActivityContentBlockDTO] = []
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.detail = detail
        self.outcome = outcome
        self.blocks = blocks
    }

    public var isRunning: Bool { outcome.isEmpty }
    public var isSucceeded: Bool { outcome == "succeeded" || outcome == "completed" }
    public var isFailed: Bool { !isRunning && !isSucceeded }
    public var isCompactionMilestone: Bool {
        kind == "compaction" || (kind == "recovery" && title == "context_compaction")
    }

    public var isKvDegradedNotice: Bool {
        kind == "recovery" && title == "kv_cache_degraded"
    }
}

public enum RunActivityFilter: String, CaseIterable, Sendable, Identifiable {
    case all = "ALL"
    case running = "RUNNING"
    case failed = "FAILED"

    public var id: String { rawValue }
}

public enum TurnPhaseKind: String, Equatable, Sendable {
    case queuePrep
    case firstOutput
    case decode
    case tools
}

public struct TurnPhaseBar: Equatable, Identifiable, Sendable {
    public var id: String { kind.rawValue }
    public let kind: TurnPhaseKind
    public let granularity: String
    public let durationMs: Int64
    public let fraction: Float

    public init(kind: TurnPhaseKind, granularity: String, durationMs: Int64, fraction: Float) {
        self.kind = kind
        self.granularity = granularity
        self.durationMs = durationMs
        self.fraction = fraction
    }
}

public struct TurnTelemetrySummary: Equatable, Sendable {
    public let model: String?
    public let provider: String?
    public let granularity: String
    public let inputTokens: Int64
    public let cacheReadTokens: Int64
    public let cacheWriteTokens: Int64
    public let outputTokens: Int64
    public let reasoningTokens: Int64
    public let totalTokens: Int64
    public let cacheHitPct: Double?
    public let compactionCount: Int64
    public let requestCount: Int
    public let toolCount: Int
    public let toolErrorCount: Int
    public let toolTotalMs: Int64
    public let totalDurationMs: Int64?
    public let kvHitRatio: Double?
    public let kvDegradedReason: String?
    public let phases: [TurnPhaseBar]
    public let tokenBar: NormalizedSegmentedBar

    public init(
        model: String? = nil,
        provider: String? = nil,
        granularity: String = "",
        inputTokens: Int64 = 0,
        cacheReadTokens: Int64 = 0,
        cacheWriteTokens: Int64 = 0,
        outputTokens: Int64 = 0,
        reasoningTokens: Int64 = 0,
        totalTokens: Int64 = 0,
        cacheHitPct: Double? = nil,
        compactionCount: Int64 = 0,
        requestCount: Int = 0,
        toolCount: Int = 0,
        toolErrorCount: Int = 0,
        toolTotalMs: Int64 = 0,
        totalDurationMs: Int64? = nil,
        kvHitRatio: Double? = nil,
        kvDegradedReason: String? = nil,
        phases: [TurnPhaseBar] = [],
        tokenBar: NormalizedSegmentedBar = NormalizedSegmentedBar(total: 0, segments: [], markers: [])
    ) {
        self.model = model
        self.provider = provider
        self.granularity = granularity
        self.inputTokens = inputTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheWriteTokens = cacheWriteTokens
        self.outputTokens = outputTokens
        self.reasoningTokens = reasoningTokens
        self.totalTokens = totalTokens
        self.cacheHitPct = cacheHitPct
        self.compactionCount = compactionCount
        self.requestCount = requestCount
        self.toolCount = toolCount
        self.toolErrorCount = toolErrorCount
        self.toolTotalMs = toolTotalMs
        self.totalDurationMs = totalDurationMs
        self.kvHitRatio = kvHitRatio
        self.kvDegradedReason = kvDegradedReason
        self.phases = phases
        self.tokenBar = tokenBar
    }
}

public struct RunWatchModel: Equatable, Sendable {
    public let statusKey: String
    public let statusDetail: String
    public let tone: RunTone
    public let failureCode: String
    public let planExplanation: String
    public let planSteps: [AgentRuntimePlanStepDTO]
    public let activities: [RunActivity]
    public let outputText: String
    public let unconfirmedCount: Int
    public let isLive: Bool
    public let turnTelemetry: TurnTelemetrySummary?
    public let recovery: RunRecoverySummary

    public init(
        statusKey: String = "working",
        statusDetail: String = "",
        tone: RunTone = .info,
        failureCode: String = "",
        planExplanation: String = "",
        planSteps: [AgentRuntimePlanStepDTO] = [],
        activities: [RunActivity] = [],
        outputText: String = "",
        unconfirmedCount: Int = 0,
        isLive: Bool = true,
        turnTelemetry: TurnTelemetrySummary? = nil,
        recovery: RunRecoverySummary = RunRecoverySummary()
    ) {
        self.statusKey = statusKey
        self.statusDetail = statusDetail
        self.tone = tone
        self.failureCode = failureCode
        self.planExplanation = planExplanation
        self.planSteps = planSteps
        self.activities = activities
        self.outputText = outputText
        self.unconfirmedCount = unconfirmedCount
        self.isLive = isLive
        self.turnTelemetry = turnTelemetry
        self.recovery = recovery
    }
}

public enum RunPresentationFold {
    public static func fold(events: [ParsedPresentationEventDTO], meta: RoomRunStatusDTO?) -> RunWatchModel {
        var statusKey = "working"
        var statusDetail = ""
        var tone: RunTone = .info
        var failureCode = ""
        var planExplanation = ""
        var planSteps: [AgentRuntimePlanStepDTO] = []
        var activities: [RunActivity] = []
        var indexById: [String: Int] = [:]
        var outputChunks: [String] = []
        var unconfirmed = 0
        var stopped = false
        var latestUsage: AgentRuntimeUsageUpdatedDTO?

        for ev in events.sorted(by: { $0.ordinal < $1.ordinal }) {
            switch ev.type {
            case "working_status_changed":
                let candidate = !ev.stage.isEmpty ? ev.stage : ev.status
                if !candidate.isEmpty { statusKey = candidate }
                statusDetail = ev.title
                tone = .info
            case "stopped_status_changed":
                stopped = true
                statusKey = ev.outcome.isEmpty ? "stopped" : ev.outcome
                statusDetail = ""
                let code = ev.failure?.code ?? ""
                if !code.isEmpty {
                    tone = .danger
                    failureCode = code
                } else if statusKey == "completed" || statusKey == "succeeded" {
                    tone = .success
                } else {
                    tone = .warning
                }
                unconfirmed = ev.unconfirmedInputIds.count
            case "status.changed":
                if ev.status == "stopped" || !ev.outcome.isEmpty {
                    stopped = true
                    let candidate = !ev.outcome.isEmpty ? ev.outcome : ev.status
                    statusKey = candidate.isEmpty ? "stopped" : candidate
                    statusDetail = ""
                    let code = ev.failure?.code ?? ""
                    if !code.isEmpty {
                        tone = .danger
                        failureCode = code
                    } else if statusKey == "completed" || statusKey == "succeeded" {
                        tone = .success
                    } else {
                        tone = .warning
                    }
                    unconfirmed = ev.unconfirmedInputIds.count
                } else {
                    let candidate = !ev.stage.isEmpty ? ev.stage : ev.status
                    if !candidate.isEmpty { statusKey = candidate }
                    statusDetail = ev.title
                    tone = .info
                }
            case "plan_updated", "plan.updated":
                planExplanation = ev.explanation
                planSteps = ev.steps
            case "activity_started", "activity.started":
                let id = ev.activityId.isEmpty ? "ord_\(ev.ordinal)" : ev.activityId
                indexById[id] = activities.count
                activities.append(
                    RunActivity(
                        id: id,
                        kind: ev.kind,
                        title: ev.title,
                        blocks: ev.contentBlocks
                    )
                )
            case "activity_updated", "activity.updated":
                if let idx = indexById[ev.activityId] {
                    activities[idx].detail = ev.detail
                }
            case "activity_finished", "activity.finished":
                if let idx = indexById[ev.activityId] {
                    activities[idx].outcome = ev.outcome
                    activities[idx].blocks.append(contentsOf: ev.contentBlocks)
                }
            case "presentation_output_created", "presentation.output_created":
                if !ev.outputText.isEmpty {
                    outputChunks.append(ev.outputText)
                }
            case "usage.updated", "usage_updated":
                if let u = ev.usage {
                    latestUsage = u
                }
            default:
                break
            }
        }

        if meta?.status.lowercased() == RunStatusConstants.aborted {
            statusKey = RunStatusConstants.aborted
            tone = .danger
            if failureCode.isEmpty, let code = meta?.failure?.code, !code.isEmpty {
                failureCode = code
            }
        } else if meta?.status.lowercased() == RunStatusConstants.completed && !stopped {
            statusKey = RunStatusConstants.completed
            tone = .success
        }

        let isLive = meta?.isActive ?? !stopped
        let turnTelemetry = buildTurnTelemetry(usageEv: latestUsage, meta: meta, activities: activities)
        let recovery = recoverySummary(meta: meta)

        return RunWatchModel(
            statusKey: statusKey,
            statusDetail: statusDetail,
            tone: tone,
            failureCode: failureCode,
            planExplanation: planExplanation,
            planSteps: planSteps,
            activities: activities,
            outputText: outputChunks.joined(separator: "\n\n"),
            unconfirmedCount: unconfirmed,
            isLive: isLive,
            turnTelemetry: turnTelemetry,
            recovery: recovery
        )
    }

    public static func recoverySummary(meta: RoomRunStatusDTO?) -> RunRecoverySummary {
        guard let meta else { return RunRecoverySummary() }
        let badgeKind: RunRecoveryBadgeKind
        switch meta.recoveryOrigin {
        case RunRecoveryOriginConstants.autoRestart:
            badgeKind = .autoResumed
        case RunRecoveryOriginConstants.manualResume:
            badgeKind = .manualResumed
        default:
            badgeKind = .none
        }

        let attempt = max(1, meta.recoveryAttemptNumber ?? 1)
        let maxAttempts = max(attempt, max(1, meta.recoveryMaxAttempts ?? 2))

        let causeKind: RunRecoveryCauseKind
        switch meta.recoveryInterruptedCause {
        case "update_install", "clean_restart_update", "force_switch_update":
            causeKind = .updateInstall
        case "host_restart", "computer_unavailable", "computer_disconnected":
            causeKind = .hostRestart
        case "manual_quit":
            causeKind = .manualQuit
        case "process_interrupted":
            causeKind = .processInterrupted
        default:
            causeKind = badgeKind != .none ? .processInterrupted : .none
        }

        let resumePrompt: RunResumePromptKind
        if !meta.canManualResume {
            resumePrompt = .none
        } else if meta.isCapExhausted {
            resumePrompt = .capExhausted
        } else if meta.recoverySuppressionReason == RunRecoverySuppressionConstants.manualQuit
            || meta.recoveryInterruptedCause == RunRecoverySuppressionConstants.manualQuit
        {
            resumePrompt = .pausedOnQuit
        } else {
            resumePrompt = .interrupted
        }

        return RunRecoverySummary(
            badgeKind: badgeKind,
            attemptNumber: attempt,
            maxAttempts: maxAttempts,
            causeKind: causeKind,
            resumedFromRunId: (meta.resumedFromRunId ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            resumePrompt: resumePrompt
        )
    }

    public static func filter(_ activities: [RunActivity], by filter: RunActivityFilter) -> [RunActivity] {
        switch filter {
        case .all: return activities
        case .running: return activities.filter(\.isRunning)
        case .failed: return activities.filter(\.isFailed)
        }
    }

    public static func shouldReload(dirty: [String], runId: String) -> Bool {
        dirty.contains { $0 == "run:\(runId)" || $0 == "rooms" || $0 == "live" }
    }

    public static func bannerRun(from runs: [RoomRunStatusDTO]) -> RoomRunStatusDTO? {
        if let active = runs.filter(\.isActive).max(by: { $0.createdAt < $1.createdAt }) {
            return active
        }
        return runs.filter { $0.status.lowercased() == RunStatusConstants.aborted }
            .max(by: { $0.createdAt < $1.createdAt })
    }

    private static func buildTurnTelemetry(
        usageEv: AgentRuntimeUsageUpdatedDTO?,
        meta: RoomRunStatusDTO?,
        activities: [RunActivity]
    ) -> TurnTelemetrySummary? {
        let metaUsage = meta?.usage
        if usageEv == nil && metaUsage == nil { return nil }

        let counts: AgentRuntimeUsageTokenCountsDTO? = usageEv.map { ev in
            ev.cumulativeUsage.totalTokens > 0 ? ev.cumulativeUsage : ev.lastUsage
        }
        let input = counts?.input ?? metaUsage?.input ?? 0
        let cacheRead = counts?.cacheRead ?? metaUsage?.cacheRead ?? 0
        let cacheWrite = counts?.cacheWrite ?? metaUsage?.cacheWrite ?? 0
        let output = counts?.output ?? metaUsage?.output ?? 0
        let reasoning = counts?.reasoning ?? metaUsage?.reasoning ?? 0
        let sumTokens = input + cacheRead + cacheWrite + output + reasoning
        let totalTokens = sumTokens > 0 ? sumTokens : (metaUsage?.totalTokens ?? 0)

        let promptDenom = input + cacheRead
        let cacheHitPct: Double? = promptDenom > 0 ? (Double(cacheRead) / Double(promptDenom)) * 100.0 : nil
        let compactionFromActivities = Int64(activities.filter(\.isCompactionMilestone).count)
        let compactionCount = max(metaUsage?.compactionCount ?? 0, compactionFromActivities)

        let granularity: String = {
            if let g = usageEv?.granularity?.trimmingCharacters(in: .whitespacesAndNewlines), !g.isEmpty {
                return g
            }
            if let stepG = usageEv?.steps.last(where: { !$0.granularity.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })?.granularity {
                return stepG
            }
            return ""
        }()

        let stepStarts = (usageEv?.steps ?? []).map(\.startedAtUnixMs).filter { $0 > 0 }
        let firstStepStartMs = stepStarts.min() ?? ((usageEv?.startedAtUnixMs ?? 0) > 0 ? usageEv?.startedAtUnixMs : nil)
        let stepEnds = (usageEv?.steps ?? []).map(\.respondedAtUnixMs).filter { $0 > 0 }
        let lastStepEndMs = stepEnds.max() ?? ((usageEv?.respondedAtUnixMs ?? 0) > 0 ? usageEv?.respondedAtUnixMs : nil)

        let runCreatedMs = parseIsoEpochMs(meta?.createdAt)
        let runFinishedMs = parseIsoEpochMs(meta?.finishedAt) ?? parseIsoEpochMs(meta?.updatedAt)

        let queueMs: Int64
        if let rc = runCreatedMs, let fs = firstStepStartMs, fs > rc {
            queueMs = fs - rc
        } else {
            queueMs = 0
        }

        var firstOutputTotalMs: Int64 = 0
        var decodeTotalMs: Int64 = 0
        let steps = usageEv?.steps ?? []
        if !steps.isEmpty {
            for step in steps {
                let start = step.startedAtUnixMs
                let end = step.respondedAtUnixMs
                if start > 0 && end >= start {
                    if let first = step.firstItemAtUnixMs, first >= start && first <= end {
                        firstOutputTotalMs += (first - start)
                        decodeTotalMs += (end - first)
                    } else {
                        decodeTotalMs += (end - start)
                    }
                }
            }
        } else if let usageEv {
            let start = usageEv.startedAtUnixMs ?? 0
            let end = usageEv.respondedAtUnixMs ?? 0
            if start > 0 && end >= start {
                if let first = usageEv.firstItemAtUnixMs, first >= start && first <= end {
                    firstOutputTotalMs = first - start
                    decodeTotalMs = end - first
                } else {
                    decodeTotalMs = end - start
                }
            }
        }

        let toolTotalMs = max(0, usageEv?.toolTotalMs ?? 0)
        let rawTotalMs: Int64?
        if let rc = runCreatedMs, let le = lastStepEndMs, le >= rc {
            rawTotalMs = le - rc
        } else if let fs = firstStepStartMs, let le = lastStepEndMs, le >= fs {
            rawTotalMs = le - fs
        } else if let rc = runCreatedMs, let rf = runFinishedMs, rf >= rc, meta?.isActive == false {
            rawTotalMs = rf - rc
        } else {
            let sum = queueMs + firstOutputTotalMs + decodeTotalMs + toolTotalMs
            rawTotalMs = sum > 0 ? sum : nil
        }

        let phaseDenom = max(1, queueMs + firstOutputTotalMs + decodeTotalMs + toolTotalMs)
        var phases: [TurnPhaseBar] = []
        if queueMs > 0 {
            phases.append(TurnPhaseBar(kind: .queuePrep, granularity: granularity, durationMs: queueMs, fraction: min(1, max(0, Float(queueMs) / Float(phaseDenom)))))
        }
        if firstOutputTotalMs > 0 {
            phases.append(TurnPhaseBar(kind: .firstOutput, granularity: granularity, durationMs: firstOutputTotalMs, fraction: min(1, max(0, Float(firstOutputTotalMs) / Float(phaseDenom)))))
        }
        if decodeTotalMs > 0 {
            phases.append(TurnPhaseBar(kind: .decode, granularity: granularity, durationMs: decodeTotalMs, fraction: min(1, max(0, Float(decodeTotalMs) / Float(phaseDenom)))))
        }
        if toolTotalMs > 0 {
            phases.append(TurnPhaseBar(kind: .tools, granularity: granularity, durationMs: toolTotalMs, fraction: min(1, max(0, Float(toolTotalMs) / Float(phaseDenom)))))
        }

        let tokenBar = TelemetryBarBuilders.tokenUsageBar(
            cacheReadTokens: cacheRead,
            uncachedInputTokens: input,
            cacheWriteTokens: cacheWrite,
            outputAndReasoningTokens: output + reasoning,
            totalTokens: totalTokens
        )

        let fallbackToolCount = activities.filter { $0.kind == "tool" || $0.kind == "command" }.count
        let toolCount = max(usageEv?.toolCount ?? 0, fallbackToolCount)
        let toolErrorCount = usageEv?.toolErrorCount ?? 0

        let resolvedModel = usageEv?.model?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? metaUsage?.model?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty

        return TurnTelemetrySummary(
            model: resolvedModel,
            provider: metaUsage?.provider?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            granularity: granularity,
            inputTokens: input,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            outputTokens: output,
            reasoningTokens: reasoning,
            totalTokens: totalTokens,
            cacheHitPct: cacheHitPct,
            compactionCount: compactionCount,
            requestCount: usageEv?.requestCount ?? 0,
            toolCount: toolCount,
            toolErrorCount: toolErrorCount,
            toolTotalMs: toolTotalMs,
            totalDurationMs: rawTotalMs,
            kvHitRatio: usageEv?.kvHitRatio ?? usageEv?.cumulativeKvHitRatio,
            kvDegradedReason: usageEv?.kvDegradedReason?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
            phases: phases,
            tokenBar: tokenBar
        )
    }

    private static func parseIsoEpochMs(_ raw: String?) -> Int64? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard let date = TownTimestampFormatter.parseISO8601(trimmed) else { return nil }
        let ms = Int64(date.timeIntervalSince1970 * 1000.0)
        return ms > 0 ? ms : nil
    }
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}

// MARK: - Elapsed Span Formatting (aligned with RunElapsed)

public enum ElapsedSpan: Equatable, Sendable {
    case seconds(Int64)
    case minutes(Int64)
    case hours(Int64, Int64)
}

public enum RunElapsed {
    public static func since(_ startIso: String, now: Date = Date()) -> ElapsedSpan? {
        let trimmed = startIso.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let start = TownTimestampFormatter.parseISO8601(trimmed) else {
            return nil
        }
        guard start.timeIntervalSince1970 > 0 else { return nil }
        let secs = max(0, Int64(now.timeIntervalSince(start)))
        if secs < 60 {
            return .seconds(secs)
        } else if secs < 3_600 {
            return .minutes(secs / 60)
        } else {
            return .hours(secs / 3_600, (secs % 3_600) / 60)
        }
    }

    public static func label(for startIso: String, language: AppLanguagePreference, now: Date = Date()) -> String? {
        switch since(startIso, now: now) {
        case .seconds(let s):
            return TownL10n.format("runwatch_elapsed_seconds", language: language, s)
        case .minutes(let m):
            return TownL10n.format("runwatch_elapsed_minutes", language: language, m)
        case .hours(let h, let m):
            return TownL10n.format("runwatch_elapsed_hours", language: language, h, m)
        case nil:
            return nil
        }
    }
}
