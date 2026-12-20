import CryptoKit
import Foundation
import LingerCoreBridge

// MARK: - Work Segment, Navigation & Filter Engine

public enum WorkSegmentKey: String, CaseIterable, Sendable, Identifiable, Hashable {
    case issues
    case routines
    case pocket

    public var id: String { rawValue }
}

public enum WorkNavDestination: Hashable, Sendable {
    case sourceChat(roomId: String)
}

public enum WorkIssueFilter: String, CaseIterable, Sendable, Identifiable, Hashable {
    case active = "active"
    case mine = "mine"
    case open = "open"
    case inProgress = "in_progress"
    case waiting = "waiting"
    case resolved = "resolved"
    case archived = "archived"

    public var id: String { rawValue }
}

public enum WorkIssueFilterEngine {
    public static func filter(
        items: [WorkItemRecordDTO],
        filter: WorkIssueFilter,
        currentActorId: String?,
        searchQuery: String = ""
    ) -> [WorkItemRecordDTO] {
        let me = currentActorId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return items.filter { wi in
            let matchesFilter: Bool = switch filter {
            case .active:
                !wi.isArchived && wi.state != "resolved"
            case .mine:
                if wi.isArchived {
                    false
                } else if me.isEmpty {
                    true
                } else {
                    wi.createdBy.id == me || wi.assignees.contains { $0.actor.id == me }
                }
            case .open:
                !wi.isArchived && wi.state == "open"
            case .inProgress:
                !wi.isArchived && wi.state == "in_progress"
            case .waiting:
                !wi.isArchived && wi.isWaiting
            case .resolved:
                !wi.isArchived && wi.state == "resolved"
            case .archived:
                wi.isArchived
            }
            guard matchesFilter else { return false }
            guard !q.isEmpty else { return true }
            return wi.title.lowercased().contains(q)
                || wi.description.lowercased().contains(q)
                || "#\(wi.number)".contains(q)
                || wi.assignees.contains { $0.actor.displayName.lowercased().contains(q) }
        }
    }

    public static func activeBadgeCount(
        items: [WorkItemRecordDTO],
        pocketOutboxPending: Int = 0
    ) -> Int {
        let openWork = items.filter { wi in
            !wi.isArchived && (wi.state == "open" || wi.state == "in_progress" || wi.state == "waiting")
        }.count
        return openWork + max(0, pocketOutboxPending)
    }
}

/// Preserves Work / Automations view filters, active routine detail sheet, and scroll position
/// across Source Message Jump round-trips (strictly matching PR #1386 & #1802).
public struct WorkReturnState: Equatable, Sendable {
    public var activeSegment: WorkSegmentKey
    public var issueFilter: WorkIssueFilter
    public var issueSearchQuery: String
    public var routineRoomFilter: String
    public var routineSearchQuery: String
    public var activeRoutineDetailId: String?
    public var activeIssueDetailId: String?
    public var scrollAnchorId: String?

    public init(
        activeSegment: WorkSegmentKey = .issues,
        issueFilter: WorkIssueFilter = .active,
        issueSearchQuery: String = "",
        routineRoomFilter: String = "",
        routineSearchQuery: String = "",
        activeRoutineDetailId: String? = nil,
        activeIssueDetailId: String? = nil,
        scrollAnchorId: String? = nil
    ) {
        self.activeSegment = activeSegment
        self.issueFilter = issueFilter
        self.issueSearchQuery = issueSearchQuery
        self.routineRoomFilter = routineRoomFilter
        self.routineSearchQuery = routineSearchQuery
        self.activeRoutineDetailId = activeRoutineDetailId
        self.activeIssueDetailId = activeIssueDetailId
        self.scrollAnchorId = scrollAnchorId
    }
}

// MARK: - Explicit MessageSource Extensions for Work Items & Routine Runs

public extension WorkItemRecordDTO {
    /// Strict source anchor: returns non-nil ONLY when both `originRoomId` and `originMessageId` exist.
    var explicitMessageSource: MessageSource? {
        guard let rid = originRoomId?.trimmingCharacters(in: .whitespacesAndNewlines), !rid.isEmpty,
              let mid = originMessageId?.trimmingCharacters(in: .whitespacesAndNewlines), !mid.isEmpty
        else { return nil }
        return MessageSource(roomId: rid, messageId: mid, tenantId: tenantId)
    }
}

public extension RoutineRunDTO {
    /// Strict source anchor: returns non-nil ONLY when both `roomId` and `messageId` are explicitly returned by the server.
    var explicitMessageSource: MessageSource? {
        let rid = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rid.isEmpty,
              let mid = messageId?.trimmingCharacters(in: .whitespacesAndNewlines), !mid.isEmpty
        else { return nil }
        return MessageSource(roomId: rid, messageId: mid, tenantId: tenantId)
    }

    /// Strict routine-matched source anchor (PR #1386 & #1802): returns non-nil ONLY when
    /// `run.routineId == expectedRoutineId` AND explicit `(roomId, messageId)` are present.
    func explicitMessageSource(forRoutineId expectedRoutineId: String) -> MessageSource? {
        guard routineId.trimmingCharacters(in: .whitespacesAndNewlines)
            == expectedRoutineId.trimmingCharacters(in: .whitespacesAndNewlines)
        else { return nil }
        return explicitMessageSource
    }
}

// MARK: - Routine Enums (P1 + P2 Parity with Android WorkModels.kt & WorkRoutineP2Models.kt)

public enum RoutineWaitEventSource: String, CaseIterable, Sendable, Identifiable {
    case github = "github"
    case linear = "linear"
    case webhook = "webhook"
    case channel = "channel"
    case quotaReset = "quota_reset"

    public var id: String { rawValue }
    public var apiValue: String { rawValue }

    public static let userCreatable: [RoutineWaitEventSource] = [.github, .linear, .webhook, .channel]

    public static func fromApi(_ raw: String?) -> RoutineWaitEventSource? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return nil
        }
        return allCases.first { $0.rawValue == clean }
    }
}

public enum RoutineReasoningEffort: String, CaseIterable, Sendable, Identifiable {
    case low
    case medium
    case high
    case xhigh

    public var id: String { rawValue }
    public var apiValue: String { rawValue }

    public static func fromApi(_ raw: String?) -> RoutineReasoningEffort? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return nil
        }
        return allCases.first { $0.rawValue == clean }
    }
}

public enum RoutineRunsInMode: String, CaseIterable, Sendable, Identifiable {
    case room = "room"
    case newThread = "new_thread"
    case freshSession = "fresh_session"

    public var id: String { rawValue }
    public var apiValue: String { rawValue }

    public static func fromApi(_ raw: String?) -> RoutineRunsInMode? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return nil
        }
        return allCases.first { $0.rawValue == clean }
    }
}

public enum RoutineResultsToMode: String, CaseIterable, Sendable, Identifiable {
    case room = "room"
    case thread = "thread"
    case none = "none"
    case externalChannel = "external_channel"
    case linearIssue = "linear_issue"

    public var id: String { rawValue }
    public var apiValue: String { rawValue }

    public var isExternal: Bool {
        self == .externalChannel || self == .linearIssue
    }

    public static func fromApi(_ raw: String?) -> RoutineResultsToMode? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return nil
        }
        return allCases.first { $0.rawValue == clean }
    }
}

public enum RoutineFireStatus: String, CaseIterable, Sendable {
    case fired = "fired"
    case skippedPrecheck = "skipped_precheck"
    case skippedOverlap = "skipped_overlap"
    case skippedInactive = "skipped_inactive"
    case skippedMissedGrace = "skipped_missed_grace"
    case skippedClosed = "skipped_closed"
    case skippedQuiet = "skipped_quiet"
    case failedMissingSource = "failed_missing_source"
    case eventTriggered = "event_triggered"
    case deadlineTriggered = "deadline_triggered"
    case rruleCompleted = "rrule_completed"

    public static func fromApi(_ raw: String?) -> RoutineFireStatus? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return nil
        }
        return allCases.first { $0.rawValue == clean }
    }
}

public enum RoutineRunStatus: String, CaseIterable, Sendable {
    case running = "running"
    case succeeded = "succeeded"
    case failed = "failed"
    case failedMissingSource = "failed_missing_source"
    case skippedPrecheck = "skipped_precheck"
    case skippedOverlap = "skipped_overlap"
    case skippedInactive = "skipped_inactive"
    case skippedMissedGrace = "skipped_missed_grace"
    case skippedClosed = "skipped_closed"
    case skippedQuiet = "skipped_quiet"
    case canceled = "canceled"
    case unknown = "unknown"

    public var isRunning: Bool { self == .running }

    public static func fromApi(_ raw: String?) -> RoutineRunStatus {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return .unknown
        }
        return allCases.first { $0 != .unknown && $0.rawValue == clean } ?? .unknown
    }
}

public enum RoutineRunTriggerKind: String, CaseIterable, Sendable {
    case scheduled = "scheduled"
    case manual = "manual"
    case onceWait = "once_wait"
    case watchPr = "watch_pr"
    case webhook = "webhook"
    case appListener = "app_listener"
    case eventListener = "event_listener"
    case unknown = "unknown"

    public static func fromApi(_ raw: String?) -> RoutineRunTriggerKind {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return .unknown
        }
        return allCases.first { $0 != .unknown && $0.rawValue == clean } ?? .unknown
    }
}

public enum RoutineExternalDeliveryStatus: String, CaseIterable, Sendable {
    case pending = "pending"
    case delivered = "delivered"
    case failed = "failed"
    case blockedAirgap = "blocked_airgap"
    case blockedForbidden = "blocked_forbidden"
    case unknown = "unknown"

    public static func fromApi(_ raw: String?) -> RoutineExternalDeliveryStatus? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return nil
        }
        return allCases.first { $0 != .unknown && $0.rawValue == clean } ?? .unknown
    }
}

public enum RoutineWebhooksLoadState: Equatable, Sendable {
    case idle
    case loading
    case loaded
    case unavailablePaired
    case failed
}

public enum RoutineCadenceKind: Equatable, Hashable, Sendable, Identifiable {
    case daily
    case weekly
    case everyNHours
    case everyNMinutes
    case cron
    case rrule
    case once
    case onceWait
    case eventListener
    case appListener
    case unknown(String)

    public var id: String { apiValue }

    public var apiValue: String {
        switch self {
        case .daily: return "daily"
        case .weekly: return "weekly"
        case .everyNHours: return "every_n_hours"
        case .everyNMinutes: return "every_n_minutes"
        case .cron: return "cron"
        case .rrule: return "rrule"
        case .once: return "once"
        case .onceWait: return "once_wait"
        case .eventListener: return "event_listener"
        case .appListener: return "app_listener"
        case .unknown(let raw): return raw.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    public var isReadOnly: Bool {
        switch self {
        case .appListener, .unknown: return true
        default: return false
        }
    }

    public static let editableKinds: [RoutineCadenceKind] = [
        .daily,
        .weekly,
        .everyNHours,
        .everyNMinutes,
        .cron,
        .rrule,
        .once,
        .onceWait,
        .eventListener,
    ]

    public static func fromApi(_ raw: String?) -> RoutineCadenceKind {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        switch trimmed.lowercased() {
        case "daily": return .daily
        case "weekly": return .weekly
        case "every_n_hours": return .everyNHours
        case "every_n_minutes": return .everyNMinutes
        case "cron": return .cron
        case "rrule": return .rrule
        case "once": return .once
        case "once_wait": return .onceWait
        case "event_listener": return .eventListener
        case "app_listener": return .appListener
        default: return .unknown(trimmed)
        }
    }
}

public enum RoutineFormError: Equatable, Sendable {
    case roomRequired
    case nameRequired
    case instructionRequired
    case cronInvalid
    case rruleInvalid
    case rruleUntilInvalid
    case rruleTooFrequent
    case eventRulesInvalid
    case eventRulesRedacted
    case externalTargetInvalid
    case onceDateInvalid
    case waitSourceInvalid
    case waitKeyRequired
    case waitKeyRedacted
    case waitKindsInvalid
    case missedGraceInvalid
    case modelOverrideInvalid
    case precheckCommandInvalid
    case orchestrationInvalid
    case mentionRequiredForMode
    case unsupportedKind
    case readOnlyAutomation

    public var localizationKey: String {
        switch self {
        case .roomRequired: return "work_routines_err_room"
        case .nameRequired: return "work_routines_err_name"
        case .instructionRequired: return "work_routines_err_prompt"
        case .cronInvalid: return "work_routines_err_cron"
        case .rruleInvalid: return "work_routines_err_rrule_invalid"
        case .rruleUntilInvalid: return "work_routines_err_rrule_until_invalid"
        case .rruleTooFrequent: return "work_routines_err_rrule_too_frequent"
        case .eventRulesInvalid: return "work_routines_err_event_rules_invalid"
        case .eventRulesRedacted: return "work_routines_err_event_rules_redacted"
        case .externalTargetInvalid: return "work_routines_err_external_target_invalid"
        case .onceDateInvalid: return "work_routines_err_date"
        case .waitSourceInvalid: return "work_routines_err_wait_source"
        case .waitKeyRequired: return "work_routines_err_wait_key"
        case .waitKeyRedacted: return "work_routines_err_wait_key_redacted"
        case .waitKindsInvalid: return "work_routines_err_wait_kinds"
        case .missedGraceInvalid: return "work_routines_err_grace"
        case .modelOverrideInvalid: return "work_routines_err_model_override"
        case .precheckCommandInvalid: return "work_routines_err_precheck"
        case .orchestrationInvalid: return "work_routines_err_orchestration"
        case .mentionRequiredForMode: return "work_routines_err_mention_required"
        case .unsupportedKind: return "work_routines_err_unsupported"
        case .readOnlyAutomation: return "work_routines_err_readonly"
        }
    }
}

// MARK: - RoutineRecordDTO Domain Extensions

public extension RoutineRecordDTO {
    var cadenceKindValue: RoutineCadenceKind {
        if isAppListener { return .appListener }
        guard let cad = parsedCadence() else { return .unknown("") }
        return RoutineCadenceKind.fromApi(cad.kind)
    }

    var isWatchPr: Bool {
        watchPr != nil && cadenceKindValue != .eventListener
    }

    var isQuotaReset: Bool {
        parsedCadence()?.waitEventSource?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "quota_reset"
    }

    var effectiveWorkItemId: String? {
        if let wi = workItemId?.trimmingCharacters(in: .whitespacesAndNewlines), !wi.isEmpty {
            return wi
        }
        if let wi = watchPr?.workItemId?.trimmingCharacters(in: .whitespacesAndNewlines), !wi.isEmpty {
            return wi
        }
        return nil
    }

    var effectiveLastFireDetail: String? {
        if let d = lastFireDetail?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty { return d }
        if let e = lastFireError?.trimmingCharacters(in: .whitespacesAndNewlines), !e.isEmpty { return e }
        return nil
    }

    var effectiveQuietWhenUnchanged: Bool {
        quietWhenUnchanged ?? true
    }

    var effectiveFailLoudOnMissingSource: Bool {
        failLoudOnMissingSource ?? true
    }

    var unknownRunsInModeRaw: String? {
        guard let raw = runsInMode?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        return RoutineRunsInMode.fromApi(raw) == nil ? raw : nil
    }

    var unknownResultsToModeRaw: String? {
        guard let raw = resultsToMode?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        return RoutineResultsToMode.fromApi(raw) == nil ? raw : nil
    }

    var unsupportedScheduleDetail: String? {
        guard let cad = parsedCadence() else { return nil }
        switch cadenceKindValue {
        case .onceWait:
            let rawSrc = cad.waitEventSource?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let src = RoutineWaitEventSource.fromApi(rawSrc)
            if src == nil || !RoutineWaitEventSource.userCreatable.contains(src!) {
                return rawSrc.isEmpty ? "once_wait" : rawSrc
            }
            return nil
        case .weekly:
            let normalized = cad.weekdays
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
            if let unknown = normalized.first(where: { !RoutineCadenceCodec.weekdays.contains($0) }) {
                return unknown
            }
            return normalized.isEmpty ? "weekly" : nil
        case .everyNMinutes:
            guard let mins = cad.intervalMinutes, (10 ... 10_080).contains(mins) else {
                return cad.intervalMinutes.map { "\($0)m" } ?? "every_n_minutes"
            }
            return nil
        case .everyNHours:
            guard let hrs = cad.intervalHours, (1 ... 168).contains(hrs) else {
                return cad.intervalHours.map { "\($0)h" } ?? "every_n_hours"
            }
            return nil
        default:
            return nil
        }
    }

    var hasUnsupportedScheduleParameters: Bool {
        unsupportedScheduleDetail != nil
    }

    var isEditableSchedule: Bool {
        !isAppListener
            && !isWatchPr
            && !isQuotaReset
            && !cadenceKindValue.isReadOnly
            && !hasUnsupportedScheduleParameters
    }

    var requiresLiveOwnerFetchForEdit: Bool {
        let kind = cadenceKindValue
        if kind == .eventListener || kind == .onceWait { return true }
        if RoutineEventListenerCodec.containsRedactedMarker(name)
            || RoutineEventListenerCodec.containsRedactedMarker(instruction)
            || RoutineEventListenerCodec.containsRedactedMarker(precheckCommand)
            || RoutineEventListenerCodec.containsRedactedMarker(resultsToTarget)
            || RoutineEventListenerCodec.containsRedactedMarker(modelOverride)
        {
            return true
        }
        return RoutineEventListenerCodec.hasRedactedJSON(cadence)
    }

    var parsedLastFireStatus: RoutineFireStatus? {
        RoutineFireStatus.fromApi(lastFireStatus)
    }

    var parsedRunsInMode: RoutineRunsInMode {
        RoutineRunsInMode.fromApi(runsInMode) ?? .room
    }

    var parsedResultsToMode: RoutineResultsToMode {
        if let explicit = RoutineResultsToMode.fromApi(resultsToMode) { return explicit }
        return parsedRunsInMode == .newThread ? .thread : .room
    }
}

public extension RoutineRunDTO {
    var parsedStatus: RoutineRunStatus {
        RoutineRunStatus.fromApi(status)
    }

    var parsedTriggerKind: RoutineRunTriggerKind {
        RoutineRunTriggerKind.fromApi(triggerKind)
    }

    var parsedExternalDeliveryStatus: RoutineExternalDeliveryStatus? {
        RoutineExternalDeliveryStatus.fromApi(externalDeliveryStatus)
    }
}

// MARK: - Event Listener Rules Codec (P2)

public struct RoutineEventSourceSpec: Equatable, Sendable, Identifiable {
    public var id: String { source }
    public let source: String
    public let events: [String]
    public let supportsIn: Bool
    public let supportsFromExcept: Bool
    public let supportsLabel: Bool
    public let supportsProject: Bool
    public let supportsWebhookId: Bool

    public init(
        source: String,
        events: [String],
        supportsIn: Bool = false,
        supportsFromExcept: Bool = true,
        supportsLabel: Bool = false,
        supportsProject: Bool = false,
        supportsWebhookId: Bool = false
    ) {
        self.source = source
        self.events = events
        self.supportsIn = supportsIn
        self.supportsFromExcept = supportsFromExcept
        self.supportsLabel = supportsLabel
        self.supportsProject = supportsProject
        self.supportsWebhookId = supportsWebhookId
    }
}

public struct RoutineEventRuleDraft: Equatable, Hashable, Sendable, Identifiable {
    public var id: UUID
    public var source: String
    public var event: String
    public var inItems: [String]
    public var fromItems: [String]
    public var exceptItems: [String]
    public var inTextOverride: String?
    public var fromTextOverride: String?
    public var exceptTextOverride: String?
    public var subject: String
    public var contains: String
    public var savedContainsRaw: String?
    public var label: String
    public var project: String
    public var on: String
    public var webhookId: String
    public var extraFields: [String: JSONValue]

    public init(
        id: UUID = UUID(),
        source: String = "slack",
        event: String = "message",
        inItems: [String] = [],
        fromItems: [String] = [],
        exceptItems: [String] = [],
        inTextOverride: String? = nil,
        fromTextOverride: String? = nil,
        exceptTextOverride: String? = nil,
        subject: String = "",
        contains: String = "",
        savedContainsRaw: String? = nil,
        label: String = "",
        project: String = "",
        on: String = "",
        webhookId: String = "",
        extraFields: [String: JSONValue] = [:]
    ) {
        self.id = id
        self.source = source
        self.event = event
        self.inItems = inItems
        self.fromItems = fromItems
        self.exceptItems = exceptItems
        self.inTextOverride = inTextOverride
        self.fromTextOverride = fromTextOverride
        self.exceptTextOverride = exceptTextOverride
        self.subject = subject
        self.contains = contains
        self.savedContainsRaw = savedContainsRaw
        self.label = label
        self.project = project
        self.on = on
        self.webhookId = webhookId
        self.extraFields = extraFields
    }

    public var displayInText: String { inTextOverride ?? inItems.joined(separator: ", ") }
    public var displayFromText: String { fromTextOverride ?? fromItems.joined(separator: ", ") }
    public var displayExceptText: String { exceptTextOverride ?? exceptItems.joined(separator: ", ") }

    public func effectiveInItems(stripHash: Bool? = nil) -> [String] {
        let shouldStrip = stripHash ?? (source.lowercased() == "slack")
        if let override = inTextOverride {
            return RoutineEventListenerCodec.parseList(override, stripHash: shouldStrip)
        }
        return inItems
    }

    public func effectiveFromItems() -> [String] {
        if let override = fromTextOverride {
            return RoutineEventListenerCodec.parseList(override)
        }
        return fromItems
    }

    public func effectiveExceptItems() -> [String] {
        if let override = exceptTextOverride {
            return RoutineEventListenerCodec.parseList(override)
        }
        return exceptItems
    }
}

public enum RoutineEventListenerCodec {
    public static let maxRules = 8
    public static let maxListItems = 16
    private static let maxScopeRunes = 200

    private static let knownRuleKeys: Set<String> = [
        "source", "event", "in", "from", "except", "subject", "contains",
        "label", "project", "on", "webhook_id",
    ]

    public static let sources: [RoutineEventSourceSpec] = [
        RoutineEventSourceSpec(source: "slack", events: ["message", "mention", "reaction"], supportsIn: true, supportsFromExcept: true),
        RoutineEventSourceSpec(
            source: "linear",
            events: [
                "assigned", "mentioned", "issue_created", "issue_moved", "issue_updated",
                "issue_removed", "comment_created", "comment_updated", "comment_removed",
            ],
            supportsIn: true,
            supportsFromExcept: true,
            supportsLabel: true,
            supportsProject: true
        ),
        RoutineEventSourceSpec(
            source: "github",
            events: [
                "workflow_finished", "ci_failed", "ci_passed", "ci_finished", "pr_opened",
                "pr_merged", "pr_closed", "pr_ready", "pr_pushed", "pr_conflicted",
                "review", "review_comment", "review_requested", "comment", "issue_opened",
                "issue_closed", "labeled", "mentioned", "assigned", "deploy_finished", "security_alert",
            ],
            supportsIn: true,
            supportsFromExcept: true,
            supportsLabel: true
        ),
        RoutineEventSourceSpec(source: "webhook", events: ["call"], supportsIn: false, supportsFromExcept: false, supportsWebhookId: true),
        RoutineEventSourceSpec(source: "gmail", events: ["new_mail"], supportsFromExcept: true),
        RoutineEventSourceSpec(source: "outlook", events: ["new_mail"], supportsFromExcept: true),
        RoutineEventSourceSpec(source: "feishu_mail", events: ["new_mail"], supportsFromExcept: true),
        RoutineEventSourceSpec(source: "calendar", events: ["created", "updated", "cancelled"], supportsFromExcept: true),
    ]

    public static func sourceSpec(_ source: String) -> RoutineEventSourceSpec? {
        let lower = source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return sources.first { $0.source == lower }
    }

    public static func defaultRule(source: String = "slack") -> RoutineEventRuleDraft {
        let spec = sourceSpec(source) ?? sources[0]
        return RoutineEventRuleDraft(source: spec.source, event: spec.events.first ?? "message")
    }

    public static func parseList(_ raw: String, stripHash: Bool = false) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        for part in raw.components(separatedBy: CharacterSet(charactersIn: ",\n")) {
            var cleaned = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if stripHash {
                while cleaned.hasPrefix("#") {
                    cleaned.removeFirst()
                }
                cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !cleaned.isEmpty, seen.insert(cleaned).inserted {
                out.append(cleaned)
            }
        }
        return out
    }

    public static func containsRedactedMarker(_ raw: String?) -> Bool {
        guard let raw, !raw.isEmpty else { return false }
        let lower = raw.lowercased()
        return lower.contains("[redacted]") || lower.contains("[redacted-path]")
    }

    public static func hasRedactedJSON(_ el: JSONValue?) -> Bool {
        guard let el else { return false }
        switch el {
        case .string(let s):
            return containsRedactedMarker(s)
        case .array(let arr):
            return arr.contains { hasRedactedJSON($0) }
        case .object(let dict):
            return dict.contains { containsRedactedMarker($0.key) || hasRedactedJSON($0.value) }
        default:
            return false
        }
    }

    public static func hasRedactedJSONList(_ list: [JSONValue]) -> Bool {
        list.contains { hasRedactedJSON($0) }
    }

    public static func hasRedactedDrafts(_ rules: [RoutineEventRuleDraft]) -> Bool {
        rules.contains { r in
            let scalars = [
                r.source, r.event, r.inTextOverride ?? "", r.fromTextOverride ?? "",
                r.exceptTextOverride ?? "", r.subject, r.contains, r.label, r.project,
                r.on, r.webhookId, r.savedContainsRaw ?? "",
            ]
            if scalars.contains(where: containsRedactedMarker) { return true }
            if r.inItems.contains(where: containsRedactedMarker) { return true }
            if r.fromItems.contains(where: containsRedactedMarker) { return true }
            if r.exceptItems.contains(where: containsRedactedMarker) { return true }
            if r.extraFields.contains(where: { containsRedactedMarker($0.key) || hasRedactedJSON($0.value) }) {
                return true
            }
            return false
        }
    }

    public static func isValidGitHubFilterRepoScope(_ raw: String) -> Bool {
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !cleaned.isEmpty, cleaned.unicodeScalars.count <= maxScopeRunes else { return false }
        if cleaned.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) }) {
            return false
        }
        let parts = cleaned.split(separator: "/", omittingEmptySubsequences: false)
        return parts.count == 2 && !parts[0].isEmpty && !parts[1].isEmpty
    }

    public static func fromJSONList(_ rules: [JSONValue]) -> [RoutineEventRuleDraft] {
        rules.compactMap { val -> RoutineEventRuleDraft? in
            guard let obj = val.objectValue else { return nil }
            let src = obj["source"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let resolvedSrc = (src?.isEmpty == false ? src! : "slack")
            let evtRaw = obj["event"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let resolvedEvt = (evtRaw?.isEmpty == false ? evtRaw! : (sourceSpec(resolvedSrc)?.events.first ?? "message"))
            let rawContains = obj["contains"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let extra = obj.filter { !knownRuleKeys.contains($0.key) }
            return RoutineEventRuleDraft(
                source: resolvedSrc,
                event: resolvedEvt,
                inItems: stringListOf(obj["in"]),
                fromItems: stringListOf(obj["from"]),
                exceptItems: stringListOf(obj["except"]),
                subject: obj["subject"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
                contains: "",
                savedContainsRaw: rawContains.isEmpty ? nil : rawContains,
                label: obj["label"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
                project: obj["project"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
                on: obj["on"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "",
                webhookId: obj["webhook_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
                extraFields: extra
            )
        }
    }

    public static func toJSONList(_ rules: [RoutineEventRuleDraft]) -> [JSONValue] {
        rules.map { r in
            let src = r.source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let evt = r.event.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let inList = r.effectiveInItems(stripHash: src == "slack")
            let fromList = r.effectiveFromItems()
            let exceptList = r.effectiveExceptItems()
            let effContains = r.contains.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? (r.savedContainsRaw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
                : r.contains.trimmingCharacters(in: .whitespacesAndNewlines)
            var obj: [String: JSONValue] = [:]
            for (k, v) in r.extraFields where !knownRuleKeys.contains(k) {
                obj[k] = v
            }
            obj["source"] = .string(src)
            obj["event"] = .string(evt)
            if !inList.isEmpty { obj["in"] = .array(inList.map { .string($0) }) }
            if !fromList.isEmpty { obj["from"] = .array(fromList.map { .string($0) }) }
            if !exceptList.isEmpty { obj["except"] = .array(exceptList.map { .string($0) }) }
            let cleanSubject = r.subject.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanSubject.isEmpty { obj["subject"] = .string(cleanSubject) }
            if !effContains.isEmpty { obj["contains"] = .string(effContains) }
            let cleanLabel = r.label.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanLabel.isEmpty { obj["label"] = .string(cleanLabel) }
            let cleanProject = r.project.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanProject.isEmpty { obj["project"] = .string(cleanProject) }
            let cleanOn = r.on.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !cleanOn.isEmpty { obj["on"] = .string(cleanOn) }
            let cleanWh = r.webhookId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanWh.isEmpty { obj["webhook_id"] = .string(cleanWh) }
            return .object(obj)
        }
    }

    public static func transitionRule(
        _ current: RoutineEventRuleDraft,
        nextSource: String,
        nextEvent: String? = nil
    ) -> RoutineEventRuleDraft {
        let normSrc = nextSource.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let sourceChanged = current.source.lowercased() != normSrc
        let spec = sourceSpec(normSrc)
        let resolvedEvent: String
        if let ne = nextEvent?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !ne.isEmpty {
            resolvedEvent = ne
        } else if !sourceChanged && !current.event.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            resolvedEvent = current.event.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        } else {
            resolvedEvent = spec?.events.first ?? "message"
        }

        let nextInItems = (!sourceChanged && spec?.supportsIn == true) ? current.inItems : []
        let nextInOverride = (!sourceChanged && spec?.supportsIn == true) ? current.inTextOverride : nil
        let nextSubject = sourceChanged ? "" : current.subject
        let currentFrom = current.effectiveFromItems()
        let nextFromItems: [String]
        let nextFromOverride: String?
        if spec?.supportsFromExcept != true {
            nextFromItems = []
            nextFromOverride = nil
        } else if normSrc == "github" && resolvedEvent == "pr_opened" {
            nextFromItems = current.fromItems
            nextFromOverride = current.fromTextOverride
        } else {
            let filtered = currentFrom.filter { $0.lowercased() != "me" }
            if filtered != currentFrom {
                nextFromItems = filtered
                nextFromOverride = nil
            } else {
                nextFromItems = current.fromItems
                nextFromOverride = current.fromTextOverride
            }
        }
        let nextExceptItems = spec?.supportsFromExcept == true ? current.exceptItems : []
        let nextExceptOverride = spec?.supportsFromExcept == true ? current.exceptTextOverride : nil
        let keepLabel = !sourceChanged && ((normSrc == "github" && resolvedEvent == "labeled") || normSrc == "linear")

        return RoutineEventRuleDraft(
            id: current.id,
            source: normSrc,
            event: resolvedEvent,
            inItems: nextInItems,
            fromItems: nextFromItems,
            exceptItems: nextExceptItems,
            inTextOverride: nextInOverride,
            fromTextOverride: nextFromOverride,
            exceptTextOverride: nextExceptOverride,
            subject: nextSubject,
            contains: current.contains,
            savedContainsRaw: current.savedContainsRaw,
            label: keepLabel ? current.label : "",
            project: (!sourceChanged && normSrc == "linear") ? current.project : "",
            on: (!sourceChanged && normSrc == "slack" && resolvedEvent == "reaction") ? current.on : "",
            webhookId: (!sourceChanged && normSrc == "webhook") ? current.webhookId : "",
            extraFields: current.extraFields
        )
    }

    public static func validateDrafts(_ rules: [RoutineEventRuleDraft]) -> RoutineFormError? {
        guard !rules.isEmpty, rules.count <= maxRules else { return .eventRulesInvalid }
        if hasRedactedDrafts(rules) { return .eventRulesRedacted }
        for r in rules {
            let src = r.source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let evt = r.event.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if src.isEmpty || evt.isEmpty { return .eventRulesInvalid }
            let spec = sourceSpec(src)
            let inItems = r.effectiveInItems(stripHash: src == "slack")
            let fromItems = r.effectiveFromItems()
            let exceptItems = r.effectiveExceptItems()
            if inItems.count > maxListItems || fromItems.count > maxListItems || exceptItems.count > maxListItems {
                return .eventRulesInvalid
            }
            if let spec {
                if !spec.supportsIn && !inItems.isEmpty { return .eventRulesInvalid }
                if src == "github" && inItems.contains(where: { !isValidGitHubFilterRepoScope($0) }) {
                    return .eventRulesInvalid
                }
                if !spec.supportsFromExcept && (!fromItems.isEmpty || !exceptItems.isEmpty) {
                    return .eventRulesInvalid
                }
                if fromItems.contains(where: { $0.lowercased() == "me" }) && !(src == "github" && evt == "pr_opened") {
                    return .eventRulesInvalid
                }
                if !r.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && !((src == "github" && evt == "labeled") || src == "linear")
                {
                    return .eventRulesInvalid
                }
                if !r.project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && src != "linear" {
                    return .eventRulesInvalid
                }
                if !r.on.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && !(src == "slack" && evt == "reaction" && r.on.lowercased() == "mine")
                {
                    return .eventRulesInvalid
                }
                if !r.webhookId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && src != "webhook" {
                    return .eventRulesInvalid
                }
            }
        }
        return nil
    }

    public static func formatRedactedChip(_ rule: JSONValue) -> String {
        guard let obj = rule.objectValue else { return "" }
        let src = obj["source"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let evt = obj["event"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let head = (!src.isEmpty && !evt.isEmpty) ? "\(src).\(evt)" : (src.isEmpty ? evt : src)
        var parts = [head]
        let inList = stringListOf(obj["in"])
        if !inList.isEmpty { parts.append("in=\(inList.joined(separator: ","))") }
        if let v = obj["label"]?.stringValue, !v.isEmpty { parts.append("label=\(v)") }
        if let v = obj["project"]?.stringValue, !v.isEmpty { parts.append("group=\(v)") }
        if let v = obj["on"]?.stringValue, !v.isEmpty { parts.append("on=\(v)") }
        if let v = obj["subject"]?.stringValue, !v.isEmpty { parts.append("subject=\(v)") }
        let fromList = stringListOf(obj["from"])
        if !fromList.isEmpty { parts.append("from=\(fromList.joined(separator: ","))") }
        let exceptList = stringListOf(obj["except"])
        if !exceptList.isEmpty { parts.append("except=\(exceptList.joined(separator: ","))") }
        if let c = obj["contains"]?.stringValue, !c.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parts.append("contains=\u{2022}\u{2022}\u{2022}")
        }
        if let w = obj["webhook_id"]?.stringValue, !w.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parts.append("webhook=\u{2022}\u{2022}\u{2022}")
        }
        return parts.filter { !$0.isEmpty }.joined(separator: " ")
    }

    private static func stringListOf(_ el: JSONValue?) -> [String] {
        guard let arr = el?.arrayValue else { return [] }
        return arr.compactMap { $0.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }
}

// MARK: - Event Catalog Localization Keys (P2)

public enum RoutineEventCatalogKeys {
    private static let map: [String: String] = [
        "slack:message": "work_routines_evt_slack_message",
        "slack:mention": "work_routines_evt_slack_mention",
        "slack:reaction": "work_routines_evt_slack_reaction",
        "linear:assigned": "work_routines_evt_linear_assigned",
        "linear:mentioned": "work_routines_evt_linear_mentioned",
        "linear:issue_created": "work_routines_evt_linear_created",
        "linear:issue_moved": "work_routines_evt_linear_moved",
        "linear:issue_updated": "work_routines_evt_linear_updated",
        "linear:issue_removed": "work_routines_evt_linear_removed",
        "linear:comment_created": "work_routines_evt_linear_comment_created",
        "linear:comment_updated": "work_routines_evt_linear_comment_updated",
        "linear:comment_removed": "work_routines_evt_linear_comment_removed",
        "github:workflow_finished": "work_routines_evt_github_workflow",
        "github:ci_failed": "work_routines_evt_github_ci_failed",
        "github:ci_passed": "work_routines_evt_github_ci_passed",
        "github:ci_finished": "work_routines_evt_github_ci_finished",
        "github:pr_opened": "work_routines_evt_github_pr_opened",
        "github:pr_merged": "work_routines_evt_github_pr_merged",
        "github:pr_closed": "work_routines_evt_github_pr_closed",
        "github:pr_ready": "work_routines_evt_github_pr_ready",
        "github:pr_pushed": "work_routines_evt_github_pr_pushed",
        "github:pr_conflicted": "work_routines_evt_github_pr_conflicted",
        "github:review": "work_routines_evt_github_review",
        "github:review_comment": "work_routines_evt_github_review_comment",
        "github:review_requested": "work_routines_evt_github_review_requested",
        "github:comment": "work_routines_evt_github_comment",
        "github:issue_opened": "work_routines_evt_github_issue_opened",
        "github:issue_closed": "work_routines_evt_github_issue_closed",
        "github:labeled": "work_routines_evt_github_labeled",
        "github:mentioned": "work_routines_evt_github_mentioned",
        "github:assigned": "work_routines_evt_github_assigned",
        "github:deploy_finished": "work_routines_evt_github_deploy_finished",
        "github:security_alert": "work_routines_evt_github_security_alert",
        "webhook:call": "work_routines_evt_webhook_call",
        "gmail:new_mail": "work_routines_evt_mail_new",
        "outlook:new_mail": "work_routines_evt_mail_new",
        "feishu_mail:new_mail": "work_routines_evt_mail_new",
        "calendar:created": "work_routines_evt_calendar_created",
        "calendar:updated": "work_routines_evt_calendar_updated",
        "calendar:cancelled": "work_routines_evt_calendar_cancelled",
    ]

    public static func localizationKey(source: String, event: String) -> String? {
        let key = "\(source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()):\(event.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())"
        return map[key]
    }
}

// MARK: - RFC 5545 RRULE Visual Codec (P2)

public enum RRulePreset: String, CaseIterable, Sendable, Identifiable {
    case everyWeekday = "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0"
    case biweekly = "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;BYHOUR=9;BYMINUTE=0"
    case firstMonday = "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0"
    case lastDayOfMonth = "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=0"
    case custom = ""

    public var id: String { rawValue.isEmpty ? "custom" : rawValue }
    public var expression: String { rawValue }
}

public enum RRuleVisualFreq: String, CaseIterable, Sendable, Identifiable {
    case hourly = "HOURLY"
    case daily = "DAILY"
    case weekly = "WEEKLY"
    case monthly = "MONTHLY"
    case yearly = "YEARLY"

    public var id: String { rawValue }
}

public enum RRuleMonthlyMode: String, Sendable {
    case dayOfMonth
    case nthWeekday
}

public enum RRuleEndMode: String, Sendable {
    case never
    case count
    case until
}

public enum RRuleUntilFormat: String, Sendable {
    case dateOnly
    case utcEndOfDay
}

public enum RoutineRRuleError: Equatable, Sendable {
    case invalid
    case tooFrequent
}

public struct RRuleVisualState: Equatable, Sendable {
    public var freq: RRuleVisualFreq
    public var interval: Int
    public var weekdays: Set<String>
    public var monthlyMode: RRuleMonthlyMode
    public var monthDay: Int
    public var nthOrdinal: Int
    public var nthWeekday: String
    public var hasExplicitTime: Bool
    public var hour: Int
    public var minute: Int
    public var endMode: RRuleEndMode
    public var count: Int
    public var untilDate: String
    public var untilFormat: RRuleUntilFormat

    public init(
        freq: RRuleVisualFreq = .weekly,
        interval: Int = 1,
        weekdays: Set<String> = ["MO", "TU", "WE", "TH", "FR"],
        monthlyMode: RRuleMonthlyMode = .dayOfMonth,
        monthDay: Int = 1,
        nthOrdinal: Int = 1,
        nthWeekday: String = "MO",
        hasExplicitTime: Bool = true,
        hour: Int = 9,
        minute: Int = 0,
        endMode: RRuleEndMode = .never,
        count: Int = 10,
        untilDate: String = "",
        untilFormat: RRuleUntilFormat = .dateOnly
    ) {
        self.freq = freq
        self.interval = interval
        self.weekdays = weekdays
        self.monthlyMode = monthlyMode
        self.monthDay = monthDay
        self.nthOrdinal = nthOrdinal
        self.nthWeekday = nthWeekday
        self.hasExplicitTime = hasExplicitTime
        self.hour = hour
        self.minute = minute
        self.endMode = endMode
        self.count = count
        self.untilDate = untilDate
        self.untilFormat = untilFormat
    }
}

public struct ParsedRRuleResult: Equatable, Sendable {
    public let visual: RRuleVisualState
    public let losslesslyVisualizable: Bool
    public let normalized: String

    public init(visual: RRuleVisualState, losslesslyVisualizable: Bool, normalized: String) {
        self.visual = visual
        self.losslesslyVisualizable = losslesslyVisualizable
        self.normalized = normalized
    }
}

public struct RoutineRRuleSummaryLabels: Sendable {
    public let formatHourly: @Sendable (Int, String) -> String
    public let formatDaily: @Sendable (Int, String) -> String
    public let formatWeekly: @Sendable (Int, String, String) -> String
    public let formatMonthlyDay: @Sendable (Int, Int, String) -> String
    public let formatMonthlyLastDay: @Sendable (Int, String) -> String
    public let formatMonthlyNth: @Sendable (Int, String, String, String) -> String
    public let formatYearlyDay: @Sendable (Int, Int, String) -> String
    public let formatYearlyLastDay: @Sendable (Int, String) -> String
    public let formatYearlyNth: @Sendable (Int, String, String, String) -> String
    public let formatWithCount: @Sendable (String, Int) -> String
    public let formatWithUntil: @Sendable (String, String) -> String
    public let formatWithUntilUtc: @Sendable (String, String) -> String
    public let weekdayShort: @Sendable (String) -> String
    public let ordinalLabel: @Sendable (Int) -> String

    public init(
        formatHourly: @escaping @Sendable (Int, String) -> String,
        formatDaily: @escaping @Sendable (Int, String) -> String,
        formatWeekly: @escaping @Sendable (Int, String, String) -> String,
        formatMonthlyDay: @escaping @Sendable (Int, Int, String) -> String,
        formatMonthlyLastDay: @escaping @Sendable (Int, String) -> String,
        formatMonthlyNth: @escaping @Sendable (Int, String, String, String) -> String,
        formatYearlyDay: @escaping @Sendable (Int, Int, String) -> String,
        formatYearlyLastDay: @escaping @Sendable (Int, String) -> String,
        formatYearlyNth: @escaping @Sendable (Int, String, String, String) -> String,
        formatWithCount: @escaping @Sendable (String, Int) -> String,
        formatWithUntil: @escaping @Sendable (String, String) -> String,
        formatWithUntilUtc: (@Sendable (String, String) -> String)? = nil,
        weekdayShort: @escaping @Sendable (String) -> String,
        ordinalLabel: @escaping @Sendable (Int) -> String
    ) {
        self.formatHourly = formatHourly
        self.formatDaily = formatDaily
        self.formatWeekly = formatWeekly
        self.formatMonthlyDay = formatMonthlyDay
        self.formatMonthlyLastDay = formatMonthlyLastDay
        self.formatMonthlyNth = formatMonthlyNth
        self.formatYearlyDay = formatYearlyDay
        self.formatYearlyLastDay = formatYearlyLastDay
        self.formatYearlyNth = formatYearlyNth
        self.formatWithCount = formatWithCount
        self.formatWithUntil = formatWithUntil
        self.formatWithUntilUtc = formatWithUntilUtc ?? formatWithUntil
        self.weekdayShort = weekdayShort
        self.ordinalLabel = ordinalLabel
    }
}

public enum RoutineRRuleCodec {
    public static let weekdayCodes: [String] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
    public static let nthOrdinals: [Int] = [1, 2, 3, 4, -1]

    private static let maxSpanByFreq: [String: Int] = [
        "HOURLY": 2_562_047,
        "DAILY": 106_751,
        "WEEKLY": 15_250,
        "MONTHLY": 3_504,
    ]
    private static let supportedKeys: Set<String> = [
        "FREQ", "INTERVAL", "BYDAY", "BYHOUR", "BYMINUTE", "BYMONTHDAY", "COUNT", "UNTIL", "WKST",
    ]

    public static func isValidIsoDate(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count == 10 else { return false }
        let parts = trimmed.split(separator: "-")
        guard parts.count == 3,
              parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
              let y = Int(parts[0]), let m = Int(parts[1]), let d = Int(parts[2]),
              (1 ... 12).contains(m), (1 ... 31).contains(d)
        else { return false }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
        let comps = DateComponents(year: y, month: m, day: d)
        guard let date = cal.date(from: comps) else { return false }
        let check = cal.dateComponents([.year, .month, .day], from: date)
        return check.year == y && check.month == m && check.day == d
    }

    public static func stripPrefix(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.uppercased().hasPrefix("RRULE:") {
            return String(trimmed.dropFirst(6)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return trimmed
    }

    public static func detectPreset(_ raw: String) -> RRulePreset {
        let norm = stripPrefix(raw).uppercased()
        return RRulePreset.allCases.first { $0 != .custom && $0.expression == norm } ?? .custom
    }

    public static func buildExpression(_ state: RRuleVisualState) -> String {
        var parts: [String] = []
        let interval = state.freq == .yearly
            ? max(1, min(83, state.interval))
            : max(1, min(1000, state.interval))
        let hh = max(0, min(23, state.hour))
        let mm = max(0, min(59, state.minute))

        switch state.freq {
        case .hourly:
            parts.append("FREQ=HOURLY")
            if interval > 1 { parts.append("INTERVAL=\(interval)") }
            if state.hasExplicitTime { parts.append("BYMINUTE=\(mm)") }
        case .daily:
            parts.append("FREQ=DAILY")
            if interval > 1 { parts.append("INTERVAL=\(interval)") }
            if state.hasExplicitTime {
                parts.append("BYHOUR=\(hh)")
                parts.append("BYMINUTE=\(mm)")
            }
        case .weekly:
            parts.append("FREQ=WEEKLY")
            if interval > 1 { parts.append("INTERVAL=\(interval)") }
            let ordered = weekdayCodes.filter { state.weekdays.contains($0) }
            let days = ordered.isEmpty ? ["MO"] : ordered
            parts.append("BYDAY=\(days.joined(separator: ","))")
            if state.hasExplicitTime {
                parts.append("BYHOUR=\(hh)")
                parts.append("BYMINUTE=\(mm)")
            }
        case .monthly, .yearly:
            let monthInterval = state.freq == .yearly ? max(12, min(1000, interval * 12)) : interval
            parts.append("FREQ=MONTHLY")
            if monthInterval > 1 { parts.append("INTERVAL=\(monthInterval)") }
            if state.monthlyMode == .nthWeekday {
                let ord = nthOrdinals.contains(state.nthOrdinal) ? state.nthOrdinal : 1
                let code = weekdayCodes.contains(state.nthWeekday) ? state.nthWeekday : "MO"
                parts.append("BYDAY=\(ord)\(code)")
            } else {
                let day = state.monthDay == -1 ? -1 : max(1, min(31, state.monthDay))
                parts.append("BYMONTHDAY=\(day)")
            }
            if state.hasExplicitTime {
                parts.append("BYHOUR=\(hh)")
                parts.append("BYMINUTE=\(mm)")
            }
        }

        switch state.endMode {
        case .count:
            parts.append("COUNT=\(max(1, min(100_000, state.count)))")
        case .until:
            let cleanDate = state.untilDate.trimmingCharacters(in: .whitespacesAndNewlines)
            if isValidIsoDate(cleanDate) {
                let compact = cleanDate.replacingOccurrences(of: "-", with: "")
                if state.untilFormat == .utcEndOfDay {
                    parts.append("UNTIL=\(compact)T235959Z")
                } else {
                    parts.append("UNTIL=\(compact)")
                }
            }
        case .never:
            break
        }
        return parts.joined(separator: ";")
    }

    private enum ParsedUntilKind { case dateOnly, utcEndOfDay, utcDateTime, floating, rfc3339 }

    private struct RawRRule {
        let freq: String
        let interval: Int
        let byDay: [(Int, String)]
        let byHour: [Int]
        let byMinute: [Int]
        let byMonthDay: [Int]
        let count: Int?
        let untilRaw: String?
        let untilDate: String?
        let untilKind: ParsedUntilKind?
        let wkst: String
    }

    private static func parseStrictIntList(_ raw: String, min: Int, max: Int, allowNegative: Bool) -> [Int]? {
        var set: Set<Int> = []
        for part in raw.split(separator: ",", omittingEmptySubsequences: false) {
            let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let n = Int(trimmed), n >= min, n <= max else { return nil }
            if allowNegative && n == 0 { return nil }
            set.insert(n)
        }
        let sorted = set.sorted()
        return sorted.isEmpty ? nil : sorted
    }

    private static func parseUntilClause(_ raw: String) -> (String, ParsedUntilKind)? {
        let up = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if up.count == 8, up.allSatisfy(\.isNumber) {
            let y = up.prefix(4)
            let m = up.dropFirst(4).prefix(2)
            let d = up.dropFirst(6).prefix(2)
            let iso = "\(y)-\(m)-\(d)"
            return isValidIsoDate(iso) ? (iso, .dateOnly) : nil
        }
        if (up.count == 15 || up.count == 16), up[up.index(up.startIndex, offsetBy: 8)] == "T" {
            let hasZ = up.hasSuffix("Z")
            let core = hasZ ? String(up.dropLast()) : up
            guard core.count == 15 else { return nil }
            let datePart = String(core.prefix(8))
            let timePart = String(core.suffix(6))
            guard datePart.allSatisfy(\.isNumber), timePart.allSatisfy(\.isNumber) else { return nil }
            let iso = "\(datePart.prefix(4))-\(datePart.dropFirst(4).prefix(2))-\(datePart.suffix(2))"
            guard isValidIsoDate(iso) else { return nil }
            let hh = Int(timePart.prefix(2)) ?? -1
            let mm = Int(timePart.dropFirst(2).prefix(2)) ?? -1
            let ss = Int(timePart.suffix(2)) ?? -1
            guard (0 ... 23).contains(hh), (0 ... 59).contains(mm), (0 ... 59).contains(ss) else { return nil }
            let kind: ParsedUntilKind = !hasZ ? .floating : ((hh == 23 && mm == 59 && ss == 59) ? .utcEndOfDay : .utcDateTime)
            return (iso, kind)
        }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let f2 = ISO8601DateFormatter()
        f2.formatOptions = [.withInternetDateTime]
        if let date = f.date(from: raw.trimmingCharacters(in: .whitespacesAndNewlines))
            ?? f2.date(from: raw.trimmingCharacters(in: .whitespacesAndNewlines))
        {
            var cal = Calendar(identifier: .gregorian)
            cal.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
            let comps = cal.dateComponents([.year, .month, .day], from: date)
            if let y = comps.year, let m = comps.month, let d = comps.day {
                return (String(format: "%04d-%02d-%02d", y, m, d), .rfc3339)
            }
        }
        return nil
    }

    private static func parseRaw(_ raw: String) -> (RawRRule?, RoutineRRuleError?) {
        let cleaned = stripPrefix(raw)
        if cleaned.isEmpty || cleaned.count > 512
            || cleaned.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) })
        {
            return (nil, .invalid)
        }
        var freq = ""
        var interval = 1
        var byDay: [(Int, String)] = []
        var byHour: [Int] = []
        var byMinute: [Int] = []
        var byMonthDay: [Int] = []
        var count: Int?
        var untilRaw: String?
        var untilDate: String?
        var untilKind: ParsedUntilKind?
        var wkst = "MO"
        var seen: Set<String> = []

        for token in cleaned.split(separator: ";", omittingEmptySubsequences: false) {
            let parts = token.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2 else { return (nil, .invalid) }
            let key = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            let value = String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines)
            if key.isEmpty || value.isEmpty || value.contains("=") || !seen.insert(key).inserted || !supportedKeys.contains(key) {
                return (nil, .invalid)
            }
            switch key {
            case "FREQ":
                let up = value.uppercased()
                guard maxSpanByFreq[up] != nil else { return (nil, .invalid) }
                freq = up
            case "INTERVAL":
                guard let n = Int(value), (1 ... 1000).contains(n), !value.hasPrefix("0") else { return (nil, .invalid) }
                interval = n
            case "BYDAY":
                var parsed: [(Int, String)] = []
                for atom in value.split(separator: ",", omittingEmptySubsequences: false) {
                    let s = String(atom).trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
                    guard s.count >= 2 else { return (nil, .invalid) }
                    let code = String(s.suffix(2))
                    guard weekdayCodes.contains(code) else { return (nil, .invalid) }
                    let prefix = String(s.dropLast(2))
                    let ord: Int
                    if prefix.isEmpty {
                        ord = 0
                    } else if let n = Int(prefix), (-5 ... 5).contains(n), n != 0 {
                        ord = n
                    } else {
                        return (nil, .invalid)
                    }
                    if !parsed.contains(where: { $0.0 == ord && $0.1 == code }) {
                        parsed.append((ord, code))
                    }
                }
                if parsed.isEmpty { return (nil, .invalid) }
                byDay = parsed
            case "BYHOUR":
                guard let parsed = parseStrictIntList(value, min: 0, max: 23, allowNegative: false) else { return (nil, .invalid) }
                byHour = parsed
            case "BYMINUTE":
                guard let parsed = parseStrictIntList(value, min: 0, max: 59, allowNegative: false) else { return (nil, .invalid) }
                byMinute = parsed
            case "BYMONTHDAY":
                guard let parsed = parseStrictIntList(value, min: -31, max: 31, allowNegative: true) else { return (nil, .invalid) }
                byMonthDay = parsed
            case "COUNT":
                guard let n = Int(value), (1 ... 100_000).contains(n), !value.hasPrefix("0") else { return (nil, .invalid) }
                count = n
            case "UNTIL":
                guard let parsed = parseUntilClause(value) else { return (nil, .invalid) }
                untilRaw = value
                untilDate = parsed.0
                untilKind = parsed.1
            case "WKST":
                let up = value.uppercased()
                guard weekdayCodes.contains(up) else { return (nil, .invalid) }
                wkst = up
            default:
                return (nil, .invalid)
            }
        }

        guard !freq.isEmpty else { return (nil, .invalid) }
        if count != nil && untilRaw != nil { return (nil, .invalid) }
        if let count, let maxSpan = maxSpanByFreq[freq], count > maxSpan / interval { return (nil, .invalid) }
        if freq != "MONTHLY" && byDay.contains(where: { $0.0 != 0 }) { return (nil, .invalid) }

        let candidate = RawRRule(
            freq: freq, interval: interval, byDay: byDay, byHour: byHour, byMinute: byMinute,
            byMonthDay: byMonthDay, count: count, untilRaw: untilRaw, untilDate: untilDate,
            untilKind: untilKind, wkst: wkst
        )
        if violatesMinInterval(candidate) {
            return (nil, .tooFrequent)
        }
        return (candidate, nil)
    }

    private static func violatesMinInterval(_ parsed: RawRRule) -> Bool {
        if parsed.count != nil || parsed.untilRaw != nil { return false }
        if parsed.byMinute.count < 2 { return false }
        for i in 1 ..< parsed.byMinute.count {
            if parsed.byMinute[i] - parsed.byMinute[i - 1] < 10 { return true }
        }
        let wrapGap = 60 - (parsed.byMinute.last ?? 0) + (parsed.byMinute.first ?? 0)
        if wrapGap >= 10 { return false }
        // If consecutive hours can fire (HOURLY interval 1, or adjacent hours in BYHOUR), wrap gap < 10m violates min interval.
        if parsed.freq == "HOURLY" && parsed.interval == 1 && parsed.byHour.isEmpty {
            return true
        }
        if parsed.byHour.count >= 2 {
            for i in 1 ..< parsed.byHour.count {
                if parsed.byHour[i] - parsed.byHour[i - 1] == 1 { return true }
            }
            if parsed.byHour.first == 0 && parsed.byHour.last == 23 && parsed.interval == 1 {
                return true
            }
        }
        return false
    }

    public static func validate(_ raw: String) -> RoutineRRuleError? {
        parseRaw(raw).1
    }

    public static func parseToVisual(_ raw: String) -> ParsedRRuleResult {
        let normalized = stripPrefix(raw)
        let fallback = RRuleVisualState()
        guard let parsed = parseRaw(normalized).0 else {
            return ParsedRRuleResult(visual: fallback, losslesslyVisualizable: false, normalized: normalized)
        }

        let simpleUntil = parsed.untilKind == nil || parsed.untilKind == .dateOnly || parsed.untilKind == .utcEndOfDay
        let untilFormat: RRuleUntilFormat = parsed.untilKind == .utcEndOfDay ? .utcEndOfDay : .dateOnly
        let hasExplicitTime = parsed.freq == "HOURLY"
            ? parsed.byMinute.count == 1
            : (parsed.byHour.count == 1 && parsed.byMinute.count == 1)
        let partialTimeOnly = parsed.freq != "HOURLY" && parsed.byHour.count != parsed.byMinute.count
        var losslessly = parsed.byHour.count <= 1 && parsed.byMinute.count <= 1 && parsed.wkst == "MO" && simpleUntil && !partialTimeOnly

        let hh = parsed.byHour.first ?? 9
        let mm = parsed.byMinute.first ?? 0
        var visualFreq = RRuleVisualFreq(rawValue: parsed.freq) ?? .weekly
        var visualInterval = parsed.interval
        if parsed.freq == "MONTHLY" && parsed.interval >= 12 && parsed.interval % 12 == 0 {
            visualFreq = .yearly
            visualInterval = parsed.interval / 12
        }

        var weekdays: Set<String> = ["MO", "TU", "WE", "TH", "FR"]
        var monthlyMode: RRuleMonthlyMode = .dayOfMonth
        var monthDay = 1
        var nthOrdinal = 1
        var nthWeekday = "MO"

        switch parsed.freq {
        case "HOURLY":
            if !parsed.byDay.isEmpty || !parsed.byMonthDay.isEmpty || !parsed.byHour.isEmpty { losslessly = false }
        case "DAILY":
            if !parsed.byDay.isEmpty || !parsed.byMonthDay.isEmpty { losslessly = false }
        case "WEEKLY":
            if !parsed.byMonthDay.isEmpty || parsed.byDay.isEmpty || parsed.byDay.contains(where: { $0.0 != 0 }) {
                losslessly = false
            } else {
                weekdays = Set(parsed.byDay.map(\.1))
            }
        case "MONTHLY":
            if !parsed.byMonthDay.isEmpty && !parsed.byDay.isEmpty {
                losslessly = false
            } else if parsed.byMonthDay.count == 1 {
                let mday = parsed.byMonthDay[0]
                if mday == -1 || (1 ... 31).contains(mday) {
                    monthlyMode = .dayOfMonth
                    monthDay = mday
                } else {
                    losslessly = false
                }
            } else if parsed.byDay.count == 1 {
                let (ord, code) = parsed.byDay[0]
                if nthOrdinals.contains(ord) {
                    monthlyMode = .nthWeekday
                    nthOrdinal = ord
                    nthWeekday = code
                } else {
                    losslessly = false
                }
            } else {
                losslessly = false
            }
        default:
            losslessly = false
        }

        let endMode: RRuleEndMode = parsed.count != nil ? .count : (parsed.untilDate != nil ? .until : .never)
        return ParsedRRuleResult(
            visual: RRuleVisualState(
                freq: visualFreq,
                interval: visualInterval,
                weekdays: weekdays,
                monthlyMode: monthlyMode,
                monthDay: monthDay,
                nthOrdinal: nthOrdinal,
                nthWeekday: nthWeekday,
                hasExplicitTime: hasExplicitTime,
                hour: hh,
                minute: mm,
                endMode: endMode,
                count: parsed.count ?? 10,
                untilDate: parsed.untilDate ?? "",
                untilFormat: untilFormat
            ),
            losslesslyVisualizable: losslessly,
            normalized: normalized
        )
    }

    public static func formatSummary(_ raw: String, labels: RoutineRRuleSummaryLabels) -> String? {
        let parsed = parseToVisual(raw)
        guard parsed.losslesslyVisualizable, parsed.visual.hasExplicitTime else { return nil }
        let v = parsed.visual
        let timeText = String(format: "%02d:%02d", v.hour, v.minute)
        let base: String
        switch v.freq {
        case .hourly:
            base = labels.formatHourly(v.interval, String(format: "%02d", v.minute))
        case .daily:
            base = labels.formatDaily(v.interval, timeText)
        case .weekly:
            let days = weekdayCodes.filter { v.weekdays.contains($0) }.map { labels.weekdayShort($0) }.joined(separator: ", ")
            base = labels.formatWeekly(v.interval, days, timeText)
        case .monthly:
            if v.monthlyMode == .nthWeekday {
                base = labels.formatMonthlyNth(v.interval, labels.ordinalLabel(v.nthOrdinal), labels.weekdayShort(v.nthWeekday), timeText)
            } else if v.monthDay == -1 {
                base = labels.formatMonthlyLastDay(v.interval, timeText)
            } else {
                base = labels.formatMonthlyDay(v.interval, v.monthDay, timeText)
            }
        case .yearly:
            if v.monthlyMode == .nthWeekday {
                base = labels.formatYearlyNth(v.interval, labels.ordinalLabel(v.nthOrdinal), labels.weekdayShort(v.nthWeekday), timeText)
            } else if v.monthDay == -1 {
                base = labels.formatYearlyLastDay(v.interval, timeText)
            } else {
                base = labels.formatYearlyDay(v.interval, v.monthDay, timeText)
            }
        }
        switch v.endMode {
        case .count:
            return labels.formatWithCount(base, v.count)
        case .until:
            guard !v.untilDate.isEmpty else { return base }
            return v.untilFormat == .utcEndOfDay
                ? labels.formatWithUntilUtc(base, v.untilDate)
                : labels.formatWithUntil(base, v.untilDate)
        case .never:
            return base
        }
    }
}

// MARK: - External Delivery Targets & Webhook Provisioning Codec (P2)

public struct NormalizedExternalTarget: Equatable, Sendable {
    public let canonical: String
    public let display: String

    public init(canonical: String, display: String) {
        self.canonical = canonical
        self.display = display
    }
}

public enum RoutineExternalTargetCodec {
    private static let maxRunes = 256

    private static func matchesRegex(_ text: String, pattern: String) -> Bool {
        text.range(of: pattern, options: .regularExpression) != nil
    }

    private static let secretPatterns: [String] = [
        "(?i)/(?:hooks/v1|webhooks|ingest)/[^\\s\"'`<>)}\\]\\r\\n]+",
        "(?i)hooks\\.slack\\.com/[^\\s\"'`<>)}\\]\\r\\n]+",
        "(?i)\\bwh_[A-Za-z0-9_-]{8,}\\b",
        "(?i)whsec_",
        "(?i)github_pat_",
        "(?i)\\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}",
        "(?i)\\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}",
        "(?i)\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}",
        "(?i)\\bxox[abprsec]-[A-Za-z0-9-]{8,}\\b",
        "(?i)\\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\\b",
        "(?i)\\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\\b",
        "\\bAIza[0-9A-Za-z_-]{20,}\\b",
        "\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{6,}(?:\\.[A-Za-z0-9_-]*)?\\b",
        "(?i)\\blin_api_[A-Za-z0-9_-]{8,}",
        "(?i)\\bAKIA[A-Z0-9_-]{8,}",
        "\\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\\b",
        "(?i)\\bbearer[ \\t]+[A-Za-z0-9._~+/=-]{8,}",
        "(?i)-----begin [a-z0-9 -]*private key|-----end [a-z0-9 -]*private key",
    ]

    public static func containsSensitiveValue(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if secretPatterns.contains(where: { matchesRegex(trimmed, pattern: $0) }) { return true }
        if matchesRegex(trimmed, pattern: "(?i)\\bbearer-[A-Za-z0-9._~+/=-]+") { return true }
        if matchesRegex(trimmed, pattern: "(?i)\\bbasic[ \\t]+[A-Za-z0-9+/]{8,}={0,2}") { return true }
        return false
    }

    private static func containsExternalDeliverySecret(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if secretPatterns.contains(where: { matchesRegex(trimmed, pattern: $0) }) { return true }
        if matchesRegex(trimmed, pattern: "(?i)\\bbasic[ \\t]+[A-Za-z0-9+/]{8,}={0,2}") { return true }
        return false
    }

    private static func isSafeToken(_ token: String) -> Bool {
        matchesRegex(token, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
            && !matchesRegex(token, pattern: "(?i)^(?:xox[baprs]-|sk_[a-z0-9]+_|gh[pousr]_|lin_api_|whsec_|hooks\\.slack\\.com|bearer_)")
            && !containsExternalDeliverySecret(token)
    }

    public static func normalize(mode: RoutineResultsToMode, raw: String) -> NormalizedExternalTarget? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.unicodeScalars.count <= maxRunes,
              !trimmed.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) })
        else { return nil }

        switch mode {
        case .externalChannel:
            var stripped = trimmed.lowercased().hasPrefix("channel:") ? String(trimmed.dropFirst(8)) : trimmed
            if stripped.hasPrefix("#") { stripped.removeFirst() }
            guard !stripped.isEmpty, !stripped.contains("://"), !stripped.contains("/"), !stripped.contains("\\") else { return nil }
            let canonicalBody: String
            if let colon = stripped.firstIndex(of: ":") {
                let scope = String(stripped[..<colon])
                var ch = String(stripped[stripped.index(after: colon)...])
                if ch.hasPrefix("#") { ch.removeFirst() }
                guard !scope.isEmpty, !ch.isEmpty, !ch.contains(":"), isSafeToken(scope), isSafeToken(ch) else { return nil }
                canonicalBody = "\(scope):\(ch)"
            } else {
                guard isSafeToken(stripped) else { return nil }
                canonicalBody = stripped
            }
            let canonical = "channel:\(canonicalBody)"
            guard canonical.unicodeScalars.count <= maxRunes else { return nil }
            return NormalizedExternalTarget(canonical: canonical, display: canonicalBody)

        case .linearIssue:
            let stripped = trimmed.lowercased().hasPrefix("linear:") ? String(trimmed.dropFirst(7)) : trimmed
            guard !stripped.isEmpty else { return nil }
            let urlPattern = "^https?://(?:www\\.)?linear\\.app/[^/\\s]+/issue/([A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*)(?:[/?#].*)?$"
            if let rx = try? NSRegularExpression(pattern: urlPattern, options: .caseInsensitive),
               let m = rx.firstMatch(in: stripped, range: NSRange(stripped.startIndex..., in: stripped)),
               let r = Range(m.range(at: 1), in: stripped)
            {
                let key = String(stripped[r]).uppercased()
                return NormalizedExternalTarget(canonical: "linear:\(key)", display: key)
            }
            let scope: String
            let issueKey: String
            if let colon = stripped.firstIndex(of: ":") {
                scope = String(stripped[..<colon])
                let rest = String(stripped[stripped.index(after: colon)...])
                guard !scope.isEmpty, !rest.isEmpty, !rest.contains(":"), isSafeToken(scope) else { return nil }
                issueKey = rest.uppercased()
            } else {
                scope = ""
                issueKey = stripped.uppercased()
            }
            guard matchesRegex(issueKey, pattern: "^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*$") else { return nil }
            let canonical = scope.isEmpty ? "linear:\(issueKey)" : "linear:\(scope):\(issueKey)"
            guard canonical.unicodeScalars.count <= maxRunes else { return nil }
            let display = scope.isEmpty ? issueKey : "\(scope):\(issueKey)"
            return NormalizedExternalTarget(canonical: canonical, display: display)

        default:
            return nil
        }
    }

    public static func canonicalOrNull(mode: RoutineResultsToMode, raw: String) -> String? {
        mode.isExternal ? normalize(mode: mode, raw: raw)?.canonical : nil
    }

    public static func sanitizeDisplay(_ raw: String?, mode: RoutineResultsToMode? = nil) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        if let mode, mode.isExternal {
            return normalize(mode: mode, raw: trimmed)?.display
        }
        if containsExternalDeliverySecret(trimmed) { return nil }
        var out = trimmed
        if out.hasPrefix("channel:") { out = String(out.dropFirst(8)) }
        if out.hasPrefix("linear:") { out = String(out.dropFirst(7)) }
        out = out.trimmingCharacters(in: .whitespacesAndNewlines)
        return out.isEmpty ? nil : out
    }

    public static func sanitizeWebhookDisplayName(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        if trimmed.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) { return nil }
        if RoutineEventListenerCodec.containsRedactedMarker(trimmed) || containsSensitiveValue(trimmed) { return nil }
        return trimmed
    }

    public static func sanitizeDeliveryDetail(_ raw: String?) -> String {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return "" }
        var result = trimmed
        for pattern in secretPatterns {
            if let rx = try? NSRegularExpression(pattern: pattern) {
                result = rx.stringByReplacingMatches(
                    in: result,
                    range: NSRange(result.startIndex..., in: result),
                    withTemplate: "[redacted]"
                )
            }
        }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public struct RoutineProvisioningAlertItem: Equatable, Hashable, Sendable, Identifiable {
    public var id: String { targetKey }
    public let provider: String
    public let target: String
    public let status: String
    public let statusLabel: String
    public let hint: String
    public let targetKey: String

    public init(
        provider: String,
        target: String,
        status: String,
        statusLabel: String,
        hint: String,
        targetKey: String? = nil
    ) {
        self.provider = provider
        self.target = target
        self.status = status
        self.statusLabel = statusLabel
        self.hint = hint
        self.targetKey = targetKey ?? RoutineWebhookProvisioningFormatter.deriveTargetKey(provider: provider, rawTarget: target)
    }
}

public struct RoutineProvisioningAlertState: Equatable, Sendable, Identifiable {
    public var id: String { routineId.isEmpty ? summaryText : routineId }
    public let routineId: String
    public let routineName: String
    public let items: [RoutineProvisioningAlertItem]
    public let summaryText: String

    public init(routineId: String, routineName: String, items: [RoutineProvisioningAlertItem], summaryText: String) {
        self.routineId = routineId
        self.routineName = routineName
        self.items = items
        self.summaryText = summaryText
    }
}

public enum RoutineWebhookProvisioningFormatter {
    public static func deriveTargetKey(provider: String, rawTarget: String?) -> String {
        let p = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normProvider = p.isEmpty ? "webhook" : p
        let normTarget = rawTarget?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let payload = "\(normProvider.count):\(normProvider)\u{0000}\(normTarget.count):\(normTarget)"
        let digest = SHA256.hash(data: Data(payload.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    public static func buildAlertState(
        routineId: String,
        routineName: String,
        entries: [RoutineWebhookProvisioningSummaryDTO],
        statusLabel: (String) -> String,
        formatEntry: (String, String, String) -> String,
        formatEntryWithHint: (String, String, String, String) -> String
    ) -> RoutineProvisioningAlertState? {
        guard !entries.isEmpty else { return nil }
        let nonSuccess = entries.filter {
            let st = $0.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return st != "active" && st != "reused"
        }
        guard !nonSuccess.isEmpty else { return nil }
        let items = nonSuccess.map { entry -> RoutineProvisioningAlertItem in
            let p = entry.provider.trimmingCharacters(in: .whitespacesAndNewlines)
            let provider = p.isEmpty ? "webhook" : p
            let key = deriveTargetKey(provider: provider, rawTarget: entry.target)
            let sanitizedTarget = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.target)
            let target = sanitizedTarget.isEmpty ? "*" : sanitizedTarget
            let rawStatus = entry.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let normStatus = rawStatus.isEmpty ? "manual_required" : rawStatus
            let hint = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.hint)
            return RoutineProvisioningAlertItem(
                provider: provider,
                target: target,
                status: normStatus,
                statusLabel: statusLabel(normStatus),
                hint: hint,
                targetKey: key
            )
        }
        let summary = items.map { item in
            item.hint.isEmpty
                ? formatEntry(item.provider, item.target, item.statusLabel)
                : formatEntryWithHint(item.provider, item.target, item.statusLabel, item.hint)
        }.joined(separator: "\n")
        return RoutineProvisioningAlertState(
            routineId: routineId,
            routineName: routineName.trimmingCharacters(in: .whitespacesAndNewlines),
            items: items,
            summaryText: summary
        )
    }

    public static func removeRoutineAlerts(
        _ existing: [RoutineProvisioningAlertState],
        routineId: String
    ) -> [RoutineProvisioningAlertState] {
        existing.filter { $0.routineId != routineId }
    }
}

// MARK: - Routine Form Draft & Cadence Codec (1:1 with Android RoutineCadenceCodec)

public struct RoutineFormDraft: Equatable, Sendable {
    public var editingId: String
    public var editingRevision: Int64
    public var roomId: String
    public var name: String
    public var instruction: String
    public var nameRedactedLocked: Bool
    public var instructionRedactedLocked: Bool
    public var precheckCommandRedactedLocked: Bool
    public var kind: RoutineCadenceKind
    public var hour: Int
    public var minute: Int
    public var weekdays: Set<String>
    public var intervalHours: Int
    public var intervalMinutes: Int
    public var cronExpression: String
    public var rruleExpression: String
    public var rruleUntilDraftText: String?
    public var eventRules: [RoutineEventRuleDraft]
    public var eventRulesRedactedLocked: Bool
    public var onceDate: String
    public var timezone: String
    public var waitEventSource: String
    public var waitEventKey: String
    public var waitEventKeyRedactedLocked: Bool
    public var waitEventKindsText: String
    public var mentionActorId: String
    public var modelOverride: String
    public var reasoningEffortOverride: String
    public var workItemId: String
    public var missedRunGraceMinutesText: String
    public var runsInMode: RoutineRunsInMode
    public var resultsToMode: RoutineResultsToMode
    public var resultsToTarget: String
    public var precheckCommand: String
    public var quietWhenUnchanged: Bool
    public var failLoudOnMissingSource: Bool
    public var isWatchPr: Bool
    public var isQuotaReset: Bool
    public var hasUnsupportedScheduleParameters: Bool
    public var unsupportedScheduleDetail: String
    public var watchPr: RoutineWatchPrStateDTO?
    public var listenerApp: String?
    public var webhookProvisioning: [RoutineWebhookProvisioningSummaryDTO]

    // Baseline snapshot for dirty/diff detection
    public var initialName: String?
    public var initialInstruction: String?
    public var initialKind: RoutineCadenceKind?
    public var initialTimezone: String?
    public var initialHour: Int?
    public var initialMinute: Int?
    public var initialWeekdays: Set<String>?
    public var initialIntervalHours: Int?
    public var initialIntervalMinutes: Int?
    public var initialCronExpression: String?
    public var initialOnceDate: String?
    public var initialWaitEventSource: String?
    public var initialWaitEventKey: String?
    public var initialWaitEventKinds: [String]?
    public var initialMentionActorId: String?
    public var initialModelOverride: String?
    public var initialReasoningEffortOverride: String?
    public var initialWorkItemId: String?
    public var initialMissedRunGraceMinutes: Int?
    public var initialPrecheckCommand: String?
    public var initialRunsInModeApiValue: String?
    public var initialResultsToModeApiValue: String?
    public var initialResultsToTarget: String?
    public var initialQuietWhenUnchanged: Bool?
    public var initialFailLoudOnMissingSource: Bool?
    public var preservedUnknownRunsInMode: String?
    public var preservedUnknownResultsToMode: String?
    public var initialRunAt: String?
    public var initialRunAtDate: String
    public var initialRunAtHour: Int
    public var initialRunAtMinute: Int
    public var initialRunAtTimezone: String
    public var initialRRule: String?
    public var initialRRuleTimezone: String?
    public var initialEventRulesJson: [JSONValue]

    public init(
        editingId: String = "",
        editingRevision: Int64 = 1,
        roomId: String = "",
        name: String = "",
        instruction: String = "",
        nameRedactedLocked: Bool = false,
        instructionRedactedLocked: Bool = false,
        precheckCommandRedactedLocked: Bool = false,
        kind: RoutineCadenceKind = .daily,
        hour: Int = 9,
        minute: Int = 0,
        weekdays: Set<String> = ["monday"],
        intervalHours: Int = 2,
        intervalMinutes: Int = 30,
        cronExpression: String = "0 9 * * 1-5",
        rruleExpression: String = RRulePreset.everyWeekday.expression,
        rruleUntilDraftText: String? = nil,
        eventRules: [RoutineEventRuleDraft] = [RoutineEventListenerCodec.defaultRule(source: "slack")],
        eventRulesRedactedLocked: Bool = false,
        onceDate: String = "",
        timezone: String = "UTC",
        waitEventSource: String = RoutineWaitEventSource.github.apiValue,
        waitEventKey: String = "",
        waitEventKeyRedactedLocked: Bool = false,
        waitEventKindsText: String = "",
        mentionActorId: String = "",
        modelOverride: String = "",
        reasoningEffortOverride: String = "",
        workItemId: String = "",
        missedRunGraceMinutesText: String = "",
        runsInMode: RoutineRunsInMode = .room,
        resultsToMode: RoutineResultsToMode = .room,
        resultsToTarget: String = "",
        precheckCommand: String = "",
        quietWhenUnchanged: Bool = true,
        failLoudOnMissingSource: Bool = true,
        isWatchPr: Bool = false,
        isQuotaReset: Bool = false,
        hasUnsupportedScheduleParameters: Bool = false,
        unsupportedScheduleDetail: String = "",
        watchPr: RoutineWatchPrStateDTO? = nil,
        listenerApp: String? = nil,
        webhookProvisioning: [RoutineWebhookProvisioningSummaryDTO] = [],
        initialName: String? = nil,
        initialInstruction: String? = nil,
        initialKind: RoutineCadenceKind? = nil,
        initialTimezone: String? = nil,
        initialHour: Int? = nil,
        initialMinute: Int? = nil,
        initialWeekdays: Set<String>? = nil,
        initialIntervalHours: Int? = nil,
        initialIntervalMinutes: Int? = nil,
        initialCronExpression: String? = nil,
        initialOnceDate: String? = nil,
        initialWaitEventSource: String? = nil,
        initialWaitEventKey: String? = nil,
        initialWaitEventKinds: [String]? = nil,
        initialMentionActorId: String? = nil,
        initialModelOverride: String? = nil,
        initialReasoningEffortOverride: String? = nil,
        initialWorkItemId: String? = nil,
        initialMissedRunGraceMinutes: Int? = nil,
        initialPrecheckCommand: String? = nil,
        initialRunsInModeApiValue: String? = nil,
        initialResultsToModeApiValue: String? = nil,
        initialResultsToTarget: String? = nil,
        initialQuietWhenUnchanged: Bool? = nil,
        initialFailLoudOnMissingSource: Bool? = nil,
        preservedUnknownRunsInMode: String? = nil,
        preservedUnknownResultsToMode: String? = nil,
        initialRunAt: String? = nil,
        initialRunAtDate: String = "",
        initialRunAtHour: Int = -1,
        initialRunAtMinute: Int = -1,
        initialRunAtTimezone: String = "",
        initialRRule: String? = nil,
        initialRRuleTimezone: String? = nil,
        initialEventRulesJson: [JSONValue] = []
    ) {
        self.editingId = editingId
        self.editingRevision = editingRevision
        self.roomId = roomId
        self.name = name
        self.instruction = instruction
        self.nameRedactedLocked = nameRedactedLocked
        self.instructionRedactedLocked = instructionRedactedLocked
        self.precheckCommandRedactedLocked = precheckCommandRedactedLocked
        self.kind = kind
        self.hour = hour
        self.minute = minute
        self.weekdays = weekdays
        self.intervalHours = intervalHours
        self.intervalMinutes = intervalMinutes
        self.cronExpression = cronExpression
        self.rruleExpression = rruleExpression
        self.rruleUntilDraftText = rruleUntilDraftText
        self.eventRules = eventRules
        self.eventRulesRedactedLocked = eventRulesRedactedLocked
        self.onceDate = onceDate
        self.timezone = timezone
        self.waitEventSource = waitEventSource
        self.waitEventKey = waitEventKey
        self.waitEventKeyRedactedLocked = waitEventKeyRedactedLocked
        self.waitEventKindsText = waitEventKindsText
        self.mentionActorId = mentionActorId
        self.modelOverride = modelOverride
        self.reasoningEffortOverride = reasoningEffortOverride
        self.workItemId = workItemId
        self.missedRunGraceMinutesText = missedRunGraceMinutesText
        self.runsInMode = runsInMode
        self.resultsToMode = resultsToMode
        self.resultsToTarget = resultsToTarget
        self.precheckCommand = precheckCommand
        self.quietWhenUnchanged = quietWhenUnchanged
        self.failLoudOnMissingSource = failLoudOnMissingSource
        self.isWatchPr = isWatchPr
        self.isQuotaReset = isQuotaReset
        self.hasUnsupportedScheduleParameters = hasUnsupportedScheduleParameters
        self.unsupportedScheduleDetail = unsupportedScheduleDetail
        self.watchPr = watchPr
        self.listenerApp = listenerApp
        self.webhookProvisioning = webhookProvisioning
        self.initialName = initialName
        self.initialInstruction = initialInstruction
        self.initialKind = initialKind
        self.initialTimezone = initialTimezone
        self.initialHour = initialHour
        self.initialMinute = initialMinute
        self.initialWeekdays = initialWeekdays
        self.initialIntervalHours = initialIntervalHours
        self.initialIntervalMinutes = initialIntervalMinutes
        self.initialCronExpression = initialCronExpression
        self.initialOnceDate = initialOnceDate
        self.initialWaitEventSource = initialWaitEventSource
        self.initialWaitEventKey = initialWaitEventKey
        self.initialWaitEventKinds = initialWaitEventKinds
        self.initialMentionActorId = initialMentionActorId
        self.initialModelOverride = initialModelOverride
        self.initialReasoningEffortOverride = initialReasoningEffortOverride
        self.initialWorkItemId = initialWorkItemId
        self.initialMissedRunGraceMinutes = initialMissedRunGraceMinutes
        self.initialPrecheckCommand = initialPrecheckCommand
        self.initialRunsInModeApiValue = initialRunsInModeApiValue
        self.initialResultsToModeApiValue = initialResultsToModeApiValue
        self.initialResultsToTarget = initialResultsToTarget
        self.initialQuietWhenUnchanged = initialQuietWhenUnchanged
        self.initialFailLoudOnMissingSource = initialFailLoudOnMissingSource
        self.preservedUnknownRunsInMode = preservedUnknownRunsInMode
        self.preservedUnknownResultsToMode = preservedUnknownResultsToMode
        self.initialRunAt = initialRunAt
        self.initialRunAtDate = initialRunAtDate
        self.initialRunAtHour = initialRunAtHour
        self.initialRunAtMinute = initialRunAtMinute
        self.initialRunAtTimezone = initialRunAtTimezone
        self.initialRRule = initialRRule
        self.initialRRuleTimezone = initialRRuleTimezone
        self.initialEventRulesJson = initialEventRulesJson
    }

    public var isEditing: Bool { !editingId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    public var hasInitialBaseline: Bool { isEditing && initialName != nil }
    public var isReadOnly: Bool { kind.isReadOnly || isWatchPr || isQuotaReset || hasUnsupportedScheduleParameters }
    public var isCadenceKindLocked: Bool {
        isEditing && (kind == .eventListener || kind == .rrule || waitEventKeyRedactedLocked)
    }

    public var hasRRuleCadenceChanged: Bool {
        if rruleUntilDraftText != nil { return true }
        guard let initExpr = initialRRule else { return true }
        let exprChanged = RoutineRRuleCodec.stripPrefix(rruleExpression).uppercased()
            != RoutineRRuleCodec.stripPrefix(initExpr).uppercased()
        let tzChanged = initialRRuleTimezone != nil
            && timezone.trimmingCharacters(in: .whitespacesAndNewlines) != initialRRuleTimezone?.trimmingCharacters(in: .whitespacesAndNewlines)
        return exprChanged || tzChanged
    }

    public var hasEventRulesChanged: Bool {
        if eventRulesRedactedLocked { return false }
        if initialEventRulesJson.isEmpty { return true }
        return RoutineEventListenerCodec.toJSONList(eventRules) != initialEventRulesJson
    }

    public var shouldSendCadenceOnUpdate: Bool {
        if !isEditing { return true }
        guard let initKind = initialKind else {
            switch kind {
            case .eventListener: return !eventRulesRedactedLocked && hasEventRulesChanged
            case .rrule: return hasRRuleCadenceChanged
            default: return true
            }
        }
        if kind != initKind { return true }
        let tz = timezone.trimmingCharacters(in: .whitespacesAndNewlines)
        let tzChanged = initialTimezone != nil && tz != initialTimezone?.trimmingCharacters(in: .whitespacesAndNewlines)
        switch kind {
        case .daily:
            return tzChanged || hour != initialHour || minute != initialMinute
        case .weekly:
            return tzChanged || hour != initialHour || minute != initialMinute || weekdays != initialWeekdays
        case .everyNHours:
            return tzChanged || intervalHours != initialIntervalHours
        case .everyNMinutes:
            return tzChanged || intervalMinutes != initialIntervalMinutes
        case .cron:
            return tzChanged || cronExpression.trimmingCharacters(in: .whitespacesAndNewlines) != initialCronExpression?.trimmingCharacters(in: .whitespacesAndNewlines)
        case .rrule:
            return hasRRuleCadenceChanged
        case .eventListener:
            return !eventRulesRedactedLocked && (hasEventRulesChanged || tzChanged)
        case .once:
            return tzChanged
                || onceDate.trimmingCharacters(in: .whitespacesAndNewlines) != initialOnceDate?.trimmingCharacters(in: .whitespacesAndNewlines)
                || hour != initialHour
                || minute != initialMinute
                || (initialRunAt == nil && !initialRunAtDate.isEmpty)
        case .onceWait:
            return !waitEventKeyRedactedLocked && (
                tzChanged
                    || onceDate.trimmingCharacters(in: .whitespacesAndNewlines) != initialOnceDate?.trimmingCharacters(in: .whitespacesAndNewlines)
                    || hour != initialHour
                    || minute != initialMinute
                    || (initialRunAt == nil && !initialRunAtDate.isEmpty)
                    || waitEventSource.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != initialWaitEventSource?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    || waitEventKey.trimmingCharacters(in: .whitespacesAndNewlines) != initialWaitEventKey?.trimmingCharacters(in: .whitespacesAndNewlines)
                    || RoutineCadenceCodec.parseWaitEventKinds(waitEventKindsText) != initialWaitEventKinds
            )
        case .appListener, .unknown:
            return false
        }
    }

    public var hasPreservedUnknownOrchestration: Bool {
        preservedUnknownRunsInMode != nil || preservedUnknownResultsToMode != nil
    }

    public var effectiveRunsInModeApiValue: String {
        preservedUnknownRunsInMode ?? runsInMode.apiValue
    }

    public var effectiveResultsToModeApiValue: String {
        preservedUnknownResultsToMode ?? resultsToMode.apiValue
    }

    public var canonicalExternalTarget: String? {
        RoutineExternalTargetCodec.canonicalOrNull(mode: resultsToMode, raw: resultsToTarget)
    }

    public var hasOrchestrationChanged: Bool {
        guard hasInitialBaseline else { return true }
        let mention = mentionActorId.trimmingCharacters(in: .whitespacesAndNewlines)
        return (mention.isEmpty ? nil : mention) != initialMentionActorId
            || effectiveRunsInModeApiValue != initialRunsInModeApiValue
            || effectiveResultsToModeApiValue != initialResultsToModeApiValue
    }

    public var hasExternalTargetChanged: Bool {
        guard hasInitialBaseline else { return true }
        if effectiveResultsToModeApiValue != initialResultsToModeApiValue { return true }
        let trimmed = resultsToTarget.trimmingCharacters(in: .whitespacesAndNewlines)
        let optTrimmed = trimmed.isEmpty ? nil : trimmed
        if optTrimmed == initialResultsToTarget { return false }
        if resultsToMode.isExternal,
           let initTarget = initialResultsToTarget,
           let initCanon = RoutineExternalTargetCodec.canonicalOrNull(mode: resultsToMode, raw: initTarget),
           let curCanon = canonicalExternalTarget,
           initCanon == curCanon
        {
            return false
        }
        return true
    }

    public var hasAnyUpdateChange: Bool {
        guard isEditing, hasInitialBaseline else { return true }
        let isEventListener = kind == .eventListener
        let mention = mentionActorId.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = modelOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        let effort = reasoningEffortOverride.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let workItem = workItemId.trimmingCharacters(in: .whitespacesAndNewlines)
        let grace = isEventListener ? nil : Int(missedRunGraceMinutesText.trimmingCharacters(in: .whitespacesAndNewlines))
        let precheck = isEventListener ? nil : precheckCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPrecheck = (precheck?.isEmpty == false) ? precheck : nil
        return (!nameRedactedLocked && name.trimmingCharacters(in: .whitespacesAndNewlines) != initialName?.trimmingCharacters(in: .whitespacesAndNewlines))
            || (!instructionRedactedLocked && instruction.trimmingCharacters(in: .whitespacesAndNewlines) != initialInstruction?.trimmingCharacters(in: .whitespacesAndNewlines))
            || shouldSendCadenceOnUpdate
            || (mention.isEmpty ? nil : mention) != initialMentionActorId
            || (model.isEmpty ? nil : model) != initialModelOverride
            || (effort.isEmpty ? nil : effort) != initialReasoningEffortOverride
            || (workItem.isEmpty ? nil : workItem) != initialWorkItemId
            || (!isEventListener && grace != initialMissedRunGraceMinutes)
            || effectiveRunsInModeApiValue != initialRunsInModeApiValue
            || effectiveResultsToModeApiValue != initialResultsToModeApiValue
            || (preservedUnknownResultsToMode == nil && hasExternalTargetChanged)
            || (!isEventListener && !precheckCommandRedactedLocked && cleanPrecheck != initialPrecheckCommand)
            || quietWhenUnchanged != initialQuietWhenUnchanged
            || failLoudOnMissingSource != initialFailLoudOnMissingSource
    }

    /// True if the user has unsaved edits compared to the initial opened state (used for Cancel confirmation).
    public func hasUnsavedChanges(comparedTo initial: RoutineFormDraft) -> Bool {
        if isEditing {
            return hasAnyUpdateChange
        }
        return name.trimmingCharacters(in: .whitespacesAndNewlines) != initial.name.trimmingCharacters(in: .whitespacesAndNewlines)
            || instruction.trimmingCharacters(in: .whitespacesAndNewlines) != initial.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
            || kind != initial.kind
            || hour != initial.hour
            || minute != initial.minute
            || weekdays != initial.weekdays
            || intervalHours != initial.intervalHours
            || intervalMinutes != initial.intervalMinutes
            || cronExpression != initial.cronExpression
            || rruleExpression != initial.rruleExpression
            || mentionActorId != initial.mentionActorId
            || modelOverride != initial.modelOverride
            || precheckCommand != initial.precheckCommand
            || runsInMode != initial.runsInMode
            || resultsToMode != initial.resultsToMode
            || resultsToTarget != initial.resultsToTarget
            || quietWhenUnchanged != initial.quietWhenUnchanged
            || failLoudOnMissingSource != initial.failLoudOnMissingSource
    }

    public func isResultsToAllowed(_ mode: RoutineResultsToMode) -> Bool {
        switch runsInMode {
        case .newThread: return mode == .thread
        case .freshSession: return mode != .thread
        case .room: return true
        }
    }

    public func withRunsInMode(_ next: RoutineRunsInMode) -> RoutineFormDraft {
        var copy = self
        copy.runsInMode = next
        switch next {
        case .newThread:
            copy.resultsToMode = .thread
        case .freshSession where copy.resultsToMode == .thread:
            copy.resultsToMode = .room
        default:
            break
        }
        if !copy.resultsToMode.isExternal {
            copy.resultsToTarget = ""
        }
        return copy
    }

    public func withRelativeTime(minutesAhead: Int, now: Date = Date()) -> RoutineFormDraft {
        let tz = TimeZone(identifier: timezone.trimmingCharacters(in: .whitespacesAndNewlines)) ?? .current
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        let target = now.addingTimeInterval(TimeInterval(minutesAhead * 60))
        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute], from: target)
        var copy = self
        if let y = comps.year, let m = comps.month, let d = comps.day {
            copy.onceDate = String(format: "%04d-%02d-%02d", y, m, d)
        }
        copy.hour = comps.hour ?? hour
        copy.minute = comps.minute ?? minute
        copy.initialRunAt = nil
        return copy
    }

    public func withTomorrowMorning(now: Date = Date()) -> RoutineFormDraft {
        let tz = TimeZone(identifier: timezone.trimmingCharacters(in: .whitespacesAndNewlines)) ?? .current
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        let tomorrow = cal.date(byAdding: .day, value: 1, to: now) ?? now.addingTimeInterval(86_400)
        let comps = cal.dateComponents([.year, .month, .day], from: tomorrow)
        var copy = self
        if let y = comps.year, let m = comps.month, let d = comps.day {
            copy.onceDate = String(format: "%04d-%02d-%02d", y, m, d)
        }
        copy.hour = 9
        copy.minute = 0
        copy.initialRunAt = nil
        return copy
    }
}

public struct RoutineSummaryLabels: Sendable {
    public let appListener: String
    public let custom: String
    public let scheduled: String
    public let hourly: String
    public let minutesInterval: String
    public let once: String
    public let formatDaily: @Sendable (String, String) -> String
    public let formatWeekly: @Sendable (String, String) -> String
    public let formatEveryHours: @Sendable (Int) -> String
    public let formatEveryMinutes: @Sendable (Int) -> String
    public let formatOnceAt: @Sendable (String) -> String
    public let formatCron: @Sendable (String, String) -> String
    public let weekdayLabel: @Sendable (String) -> String
    public let formatAppListener: @Sendable (String) -> String
    public let formatOnceWait: @Sendable (String, String, String?) -> String
    public let formatWatchPr: @Sendable (String, Int, Int) -> String
    public let formatUnknownKind: @Sendable (String) -> String
    public let waitSourceLabel: @Sendable (String) -> String
    public let formatRRule: @Sendable (String, String) -> String
    public let formatEventListener: @Sendable ([String], Int) -> String

    public init(
        appListener: String,
        custom: String,
        scheduled: String,
        hourly: String,
        minutesInterval: String,
        once: String,
        formatDaily: @escaping @Sendable (String, String) -> String,
        formatWeekly: @escaping @Sendable (String, String) -> String,
        formatEveryHours: @escaping @Sendable (Int) -> String,
        formatEveryMinutes: @escaping @Sendable (Int) -> String,
        formatOnceAt: @escaping @Sendable (String) -> String,
        formatCron: @escaping @Sendable (String, String) -> String,
        weekdayLabel: @escaping @Sendable (String) -> String,
        formatAppListener: @escaping @Sendable (String) -> String,
        formatOnceWait: @escaping @Sendable (String, String, String?) -> String,
        formatWatchPr: @escaping @Sendable (String, Int, Int) -> String,
        formatUnknownKind: @escaping @Sendable (String) -> String,
        waitSourceLabel: @escaping @Sendable (String) -> String,
        formatRRule: @escaping @Sendable (String, String) -> String,
        formatEventListener: @escaping @Sendable ([String], Int) -> String
    ) {
        self.appListener = appListener
        self.custom = custom
        self.scheduled = scheduled
        self.hourly = hourly
        self.minutesInterval = minutesInterval
        self.once = once
        self.formatDaily = formatDaily
        self.formatWeekly = formatWeekly
        self.formatEveryHours = formatEveryHours
        self.formatEveryMinutes = formatEveryMinutes
        self.formatOnceAt = formatOnceAt
        self.formatCron = formatCron
        self.weekdayLabel = weekdayLabel
        self.formatAppListener = formatAppListener
        self.formatOnceWait = formatOnceWait
        self.formatWatchPr = formatWatchPr
        self.formatUnknownKind = formatUnknownKind
        self.waitSourceLabel = waitSourceLabel
        self.formatRRule = formatRRule
        self.formatEventListener = formatEventListener
    }
}

public enum RoutineCadenceCodec {
    public static let weekdays: [String] = [
        "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
    ]
    public static let hourIntervals: [Int] = [1, 2, 4, 6, 12, 24]
    public static let minuteIntervals: [Int] = [10, 20, 30, 40, 50]
    public static let defaultTimezones: [String] = [
        "UTC", "America/Los_Angeles", "America/New_York", "Europe/London", "Asia/Shanghai",
    ]
    public static let githubWaitEventKindPresets: [String] = [
        "pull_request", "pull_request_review", "issue_comment", "check_run",
        "workflow_finished", "workflow_finished:failure", "workflow_finished:success",
    ]
    public static let linearWaitEventKindPresets: [String] = [
        "issue.create", "issue.update", "issue.remove",
        "comment.create", "comment.update", "comment.remove",
    ]

    public static func waitEventKindPresets(source: String) -> [String] {
        switch source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case RoutineWaitEventSource.github.apiValue: return githubWaitEventKindPresets
        case RoutineWaitEventSource.linear.apiValue: return linearWaitEventKindPresets
        default: return []
        }
    }

    public static func timezoneOptions(deviceTz: String = TimeZone.current.identifier, preferredTz: String? = nil) -> [String] {
        var out: [String] = []
        for tz in defaultTimezones + [deviceTz, preferredTz ?? ""] {
            let clean = tz.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty, !out.contains(clean) {
                out.append(clean)
            }
        }
        return out
    }

    public static func parseWaitEventKinds(_ rawText: String) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        for part in rawText.components(separatedBy: CharacterSet(charactersIn: ",\n ")) {
            let clean = part.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !clean.isEmpty, seen.insert(clean).inserted {
                out.append(clean)
            }
        }
        return out
    }

    /// Strict empty draft for new automations AND for "Draft automation" from Room Chat
    /// (HARD PRIVACY REDLINE: `name == ""` and `instruction == ""` — NEVER pre-filled from message or attachment text).
    public static func defaultDraft(
        roomId: String,
        deviceTz: String = TimeZone.current.identifier,
        now: Date = Date()
    ) -> RoutineFormDraft {
        let tzId = deviceTz.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "UTC" : deviceTz
        let tz = TimeZone(identifier: tzId) ?? .current
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = tz
        let next = now.addingTimeInterval(3600)
        let comps = cal.dateComponents([.year, .month, .day, .hour, .minute], from: next)
        let roundedMin = ((comps.minute ?? 0) / 10) * 10
        let dateStr = String(format: "%04d-%02d-%02d", comps.year ?? 2026, comps.month ?? 1, comps.day ?? 1)
        return RoutineFormDraft(
            roomId: roomId,
            name: "",
            instruction: "",
            kind: .daily,
            hour: comps.hour ?? 9,
            minute: roundedMin,
            weekdays: ["monday"],
            intervalHours: 2,
            intervalMinutes: 30,
            cronExpression: "0 9 * * 1-5",
            rruleExpression: RRulePreset.everyWeekday.expression,
            eventRules: [RoutineEventListenerCodec.defaultRule(source: "slack")],
            onceDate: dateStr,
            timezone: tzId
        )
    }

    public static func fromRoutine(
        _ rt: RoutineRecordDTO,
        deviceTz: String = TimeZone.current.identifier,
        now: Date = Date()
    ) -> RoutineFormDraft {
        let cad = rt.parsedCadence()
        var draft = defaultDraft(roomId: rt.roomId, deviceTz: deviceTz, now: now)
        let kind = rt.cadenceKindValue
        let mention = rt.mentionActorId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let model = rt.modelOverride?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let effort = rt.reasoningEffortOverride?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let workItem = rt.effectiveWorkItemId ?? ""
        let grace = rt.missedRunGraceMinutes
        let precheck = rt.precheckCommand?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let runsIn = rt.parsedRunsInMode
        let resultsTo = rt.parsedResultsToMode
        let resultsToTarget = rt.resultsToTarget?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let unknownRunsIn = rt.unknownRunsInModeRaw
        let unknownResultsTo = rt.unknownResultsToModeRaw

        draft.editingId = rt.id
        draft.editingRevision = max(1, rt.revision)
        draft.roomId = rt.roomId
        draft.name = rt.name
        draft.instruction = rt.instruction
        draft.nameRedactedLocked = RoutineEventListenerCodec.containsRedactedMarker(rt.name)
        draft.instructionRedactedLocked = RoutineEventListenerCodec.containsRedactedMarker(rt.instruction)
        draft.precheckCommandRedactedLocked = RoutineEventListenerCodec.containsRedactedMarker(rt.precheckCommand)
        draft.kind = kind
        draft.mentionActorId = mention
        draft.modelOverride = model
        draft.reasoningEffortOverride = effort
        draft.workItemId = workItem
        draft.missedRunGraceMinutesText = grace.map(String.init) ?? ""
        draft.runsInMode = runsIn
        draft.resultsToMode = resultsTo
        draft.resultsToTarget = resultsToTarget
        draft.precheckCommand = precheck
        draft.quietWhenUnchanged = rt.effectiveQuietWhenUnchanged
        draft.failLoudOnMissingSource = rt.effectiveFailLoudOnMissingSource
        draft.isWatchPr = rt.isWatchPr
        draft.isQuotaReset = rt.isQuotaReset
        draft.hasUnsupportedScheduleParameters = rt.hasUnsupportedScheduleParameters
        draft.unsupportedScheduleDetail = rt.unsupportedScheduleDetail ?? ""
        draft.watchPr = rt.watchPr
        draft.listenerApp = rt.parsedListener()?.app.trimmingCharacters(in: .whitespacesAndNewlines)
        draft.webhookProvisioning = rt.webhookProvisioning
        draft.initialName = rt.name.trimmingCharacters(in: .whitespacesAndNewlines)
        draft.initialInstruction = rt.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        draft.initialMentionActorId = mention.isEmpty ? nil : mention
        draft.initialModelOverride = model.isEmpty ? nil : model
        draft.initialReasoningEffortOverride = effort.isEmpty ? nil : effort
        draft.initialWorkItemId = rt.workItemId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? rt.workItemId?.trimmingCharacters(in: .whitespacesAndNewlines) : nil
        draft.initialMissedRunGraceMinutes = grace
        draft.initialPrecheckCommand = precheck.isEmpty ? nil : precheck
        draft.initialRunsInModeApiValue = unknownRunsIn ?? runsIn.apiValue
        draft.initialResultsToModeApiValue = unknownResultsTo ?? resultsTo.apiValue
        draft.initialResultsToTarget = resultsToTarget.isEmpty ? nil : resultsToTarget
        draft.initialQuietWhenUnchanged = rt.effectiveQuietWhenUnchanged
        draft.initialFailLoudOnMissingSource = rt.effectiveFailLoudOnMissingSource
        draft.preservedUnknownRunsInMode = unknownRunsIn
        draft.preservedUnknownResultsToMode = unknownResultsTo

        guard let cad else { return draft }

        let tz = cad.timezone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? draft.timezone : cad.timezone.trimmingCharacters(in: .whitespacesAndNewlines)
        let zone = TimeZone(identifier: tz) ?? .current
        var hour = max(0, min(23, cad.hour ?? draft.hour))
        var minute = max(0, min(59, cad.minute ?? draft.minute))
        var onceDate = draft.onceDate
        var initialRunAt: String?
        var initialRunAtDate = ""
        var initialRunAtHour = -1
        var initialRunAtMinute = -1
        var initialRunAtTimezone = ""

        if let rawRunAt = cad.runAt?.trimmingCharacters(in: .whitespacesAndNewlines), !rawRunAt.isEmpty,
           let parsedDate = parseIsoDate(rawRunAt)
        {
            var cal = Calendar(identifier: .gregorian)
            cal.timeZone = zone
            let comps = cal.dateComponents([.year, .month, .day, .hour, .minute], from: parsedDate)
            if let y = comps.year, let m = comps.month, let d = comps.day {
                onceDate = String(format: "%04d-%02d-%02d", y, m, d)
            }
            hour = comps.hour ?? hour
            minute = comps.minute ?? minute
            initialRunAt = rawRunAt
            initialRunAtDate = onceDate
            initialRunAtHour = hour
            initialRunAtMinute = minute
            initialRunAtTimezone = tz
        }

        let rawDays = cad.weekdays.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        let days: Set<String> = rawDays.isEmpty ? (kind == .weekly ? [] : ["monday"]) : Set(rawDays)
        let rawRRule = cad.rrule?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawEventRules = cad.eventRules
        let parsedEventRules = !rawEventRules.isEmpty
            ? RoutineEventListenerCodec.fromJSONList(rawEventRules)
            : (kind == .eventListener ? [] : draft.eventRules)
        let redactedLocked = kind == .eventListener && RoutineEventListenerCodec.hasRedactedJSONList(rawEventRules)
        let resolvedIntervalHours = cad.intervalHours ?? draft.intervalHours
        let resolvedIntervalMinutes = cad.intervalMinutes ?? draft.intervalMinutes
        let resolvedCron = cad.cronExpression?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? cad.cronExpression!.trimmingCharacters(in: .whitespacesAndNewlines)
            : draft.cronExpression
        let resolvedWaitSrc = cad.waitEventSource?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? (kind == .onceWait ? "" : RoutineWaitEventSource.github.apiValue)
        let resolvedWaitKey = cad.waitEventKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let waitKeyRedacted = kind == .onceWait && RoutineEventListenerCodec.containsRedactedMarker(resolvedWaitKey)
        let resolvedWaitKinds = Array(Set(cad.waitEventKinds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }))

        draft.hour = hour
        draft.minute = minute
        draft.weekdays = days
        draft.intervalHours = resolvedIntervalHours
        draft.intervalMinutes = resolvedIntervalMinutes
        draft.cronExpression = resolvedCron
        draft.rruleExpression = rawRRule.isEmpty ? draft.rruleExpression : rawRRule
        draft.eventRules = parsedEventRules
        draft.eventRulesRedactedLocked = redactedLocked
        draft.onceDate = onceDate
        draft.timezone = tz
        draft.waitEventSource = resolvedWaitSrc
        draft.waitEventKey = resolvedWaitKey
        draft.waitEventKeyRedactedLocked = waitKeyRedacted
        draft.waitEventKindsText = cad.waitEventKinds.joined(separator: ", ")
        draft.initialKind = kind
        draft.initialTimezone = tz
        draft.initialHour = hour
        draft.initialMinute = minute
        draft.initialWeekdays = days
        draft.initialIntervalHours = resolvedIntervalHours
        draft.initialIntervalMinutes = resolvedIntervalMinutes
        draft.initialCronExpression = resolvedCron
        draft.initialOnceDate = onceDate
        draft.initialWaitEventSource = resolvedWaitSrc
        draft.initialWaitEventKey = resolvedWaitKey
        draft.initialWaitEventKinds = resolvedWaitKinds
        draft.initialRunAt = initialRunAt
        draft.initialRunAtDate = initialRunAtDate
        draft.initialRunAtHour = initialRunAtHour
        draft.initialRunAtMinute = initialRunAtMinute
        draft.initialRunAtTimezone = initialRunAtTimezone
        draft.initialRRule = rawRRule.isEmpty ? nil : rawRRule
        draft.initialRRuleTimezone = kind == .rrule ? tz : nil
        draft.initialEventRulesJson = kind == .eventListener ? rawEventRules : []
        return draft
    }

    /// Creates a new (non-editing) duplicate draft from an existing editable routine.
    public static func duplicateDraft(from rt: RoutineRecordDTO, copySuffix: String = "Copy") -> RoutineFormDraft {
        var draft = fromRoutine(rt)
        draft.editingId = ""
        draft.editingRevision = 1
        draft.initialName = nil
        draft.initialInstruction = nil
        draft.initialKind = nil
        let trimmedName = rt.name.trimmingCharacters(in: .whitespacesAndNewlines)
        draft.name = trimmedName.isEmpty ? copySuffix : "\(trimmedName) (\(copySuffix))"
        return draft
    }

    public static func validateForm(_ draft: RoutineFormDraft) -> RoutineFormError? {
        if case .unknown = draft.kind { return .unsupportedKind }
        if draft.kind == .appListener || draft.isWatchPr || draft.isQuotaReset || draft.hasUnsupportedScheduleParameters {
            return .readOnlyAutomation
        }
        if !draft.isEditing && draft.roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .roomRequired
        }
        let cleanName = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanInstr = draft.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanName.isEmpty { return .nameRequired }
        if cleanInstr.isEmpty { return .instructionRequired }
        let nameChanged = !draft.hasInitialBaseline || cleanName != draft.initialName?.trimmingCharacters(in: .whitespacesAndNewlines)
        if !draft.nameRedactedLocked && nameChanged && RoutineEventListenerCodec.containsRedactedMarker(cleanName) {
            return .nameRequired
        }
        let instrChanged = !draft.hasInitialBaseline || cleanInstr != draft.initialInstruction?.trimmingCharacters(in: .whitespacesAndNewlines)
        if !draft.instructionRedactedLocked && instrChanged && RoutineEventListenerCodec.containsRedactedMarker(cleanInstr) {
            return .instructionRequired
        }

        if !draft.isEditing || draft.shouldSendCadenceOnUpdate {
            switch draft.kind {
            case .cron:
                let fields = draft.cronExpression.split(whereSeparator: \.isWhitespace)
                if fields.count != 5 { return .cronInvalid }
            case .rrule:
                if draft.rruleUntilDraftText != nil { return .rruleUntilInvalid }
                switch RoutineRRuleCodec.validate(draft.rruleExpression) {
                case .tooFrequent: return .rruleTooFrequent
                case .invalid: return .rruleInvalid
                case nil: break
                }
            case .eventListener:
                if !draft.eventRulesRedactedLocked,
                   let err = RoutineEventListenerCodec.validateDrafts(draft.eventRules)
                {
                    return err
                }
            case .once:
                if !RoutineRRuleCodec.isValidIsoDate(draft.onceDate) { return .onceDateInvalid }
            case .onceWait:
                if draft.waitEventKeyRedactedLocked { return .waitKeyRedacted }
                guard let src = RoutineWaitEventSource.fromApi(draft.waitEventSource), src != .quotaReset else {
                    return .waitSourceInvalid
                }
                let key = draft.waitEventKey.trimmingCharacters(in: .whitespacesAndNewlines)
                if RoutineEventListenerCodec.containsRedactedMarker(key) { return .waitKeyRedacted }
                if key.isEmpty || key.count > 512
                    || key.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) || CharacterSet.controlCharacters.contains($0) })
                {
                    return .waitKeyRequired
                }
                let kinds = parseWaitEventKinds(draft.waitEventKindsText)
                if kinds.count > 32 || kinds.contains(where: { $0.range(of: "^[a-z0-9][a-z0-9._:-]{0,63}$", options: .regularExpression) == nil }) {
                    return .waitKindsInvalid
                }
                if !RoutineRRuleCodec.isValidIsoDate(draft.onceDate) { return .onceDateInvalid }
            default:
                break
            }
        }

        let isEventListener = draft.kind == .eventListener
        let graceText = draft.missedRunGraceMinutesText.trimmingCharacters(in: .whitespacesAndNewlines)
        let graceChanged = !draft.hasInitialBaseline || graceText != (draft.initialMissedRunGraceMinutes.map(String.init) ?? "")
        if !isEventListener && graceChanged && !graceText.isEmpty {
            guard let parsed = Int(graceText), (1 ... 10_080).contains(parsed) else { return .missedGraceInvalid }
        }
        let model = draft.modelOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        let modelChanged = !draft.hasInitialBaseline || (model.isEmpty ? nil : model) != draft.initialModelOverride
        if modelChanged && !model.isEmpty
            && model.range(of: "^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,127}$", options: .regularExpression) == nil
        {
            return .modelOverrideInvalid
        }
        let precheck = draft.precheckCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        let precheckChanged = !draft.precheckCommandRedactedLocked
            && (!draft.hasInitialBaseline || (precheck.isEmpty ? nil : precheck) != draft.initialPrecheckCommand)
        if !isEventListener && precheckChanged && !precheck.isEmpty {
            if precheck.unicodeScalars.count > 1000
                || precheck.contains("\r") || precheck.contains("\n") || precheck.contains("\u{0000}")
                || RoutineEventListenerCodec.containsRedactedMarker(precheck)
            {
                return .precheckCommandInvalid
            }
        }

        if !draft.isEditing || draft.hasOrchestrationChanged {
            if !draft.hasPreservedUnknownOrchestration && !draft.isResultsToAllowed(draft.resultsToMode) {
                return .orchestrationInvalid
            }
            let hasMention = !draft.mentionActorId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let reqForRunsIn = draft.preservedUnknownRunsInMode == nil && draft.runsInMode == .freshSession
            let reqForResultsTo = draft.preservedUnknownResultsToMode == nil
                && (draft.resultsToMode == .none || draft.resultsToMode.isExternal)
            if (reqForRunsIn || reqForResultsTo) && !hasMention {
                return .mentionRequiredForMode
            }
        }
        if (!draft.isEditing || draft.hasExternalTargetChanged)
            && draft.preservedUnknownResultsToMode == nil
            && draft.resultsToMode.isExternal
        {
            if RoutineExternalTargetCodec.normalize(mode: draft.resultsToMode, raw: draft.resultsToTarget) == nil {
                return .externalTargetInvalid
            }
        }
        return nil
    }

    public static func buildCadence(_ draft: RoutineFormDraft) -> RoutineCadenceDTO? {
        let tz = draft.timezone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "UTC" : draft.timezone.trimmingCharacters(in: .whitespacesAndNewlines)
        let h = max(0, min(23, draft.hour))
        let m = max(0, min(59, draft.minute))
        switch draft.kind {
        case .daily:
            return RoutineCadenceDTO(kind: "daily", timezone: tz, hour: h, minute: m)
        case .weekly:
            let ordered = weekdays.filter { draft.weekdays.contains($0) }
            return RoutineCadenceDTO(kind: "weekly", timezone: tz, hour: h, minute: m, weekdays: ordered.isEmpty ? ["monday"] : ordered)
        case .everyNHours:
            return RoutineCadenceDTO(kind: "every_n_hours", timezone: tz, intervalHours: max(1, min(168, draft.intervalHours)))
        case .everyNMinutes:
            return RoutineCadenceDTO(kind: "every_n_minutes", timezone: tz, intervalMinutes: max(10, min(10_080, draft.intervalMinutes)))
        case .cron:
            return RoutineCadenceDTO(kind: "cron", timezone: tz, cronExpression: draft.cronExpression.trimmingCharacters(in: .whitespacesAndNewlines))
        case .rrule:
            return RoutineCadenceDTO(kind: "rrule", timezone: tz, rrule: RoutineRRuleCodec.stripPrefix(draft.rruleExpression))
        case .eventListener:
            if draft.eventRulesRedactedLocked || RoutineEventListenerCodec.hasRedactedDrafts(draft.eventRules) { return nil }
            let rulesJson = RoutineEventListenerCodec.toJSONList(draft.eventRules)
            if rulesJson.isEmpty || RoutineEventListenerCodec.hasRedactedJSONList(rulesJson) { return nil }
            return RoutineCadenceDTO(kind: "event_listener", timezone: tz, eventRules: rulesJson)
        case .once:
            return RoutineCadenceDTO(kind: "once", timezone: tz, runAt: resolveRunAtIso(draft, tz: tz, hour: h, minute: m))
        case .onceWait:
            if draft.waitEventKeyRedactedLocked || RoutineEventListenerCodec.containsRedactedMarker(draft.waitEventKey) { return nil }
            return RoutineCadenceDTO(
                kind: "once_wait",
                timezone: tz,
                runAt: resolveRunAtIso(draft, tz: tz, hour: h, minute: m),
                waitEventSource: draft.waitEventSource.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                waitEventKey: draft.waitEventKey.trimmingCharacters(in: .whitespacesAndNewlines),
                waitEventKinds: parseWaitEventKinds(draft.waitEventKindsText)
            )
        case .appListener, .unknown:
            return nil
        }
    }

    public static func buildCreatePayload(_ draft: RoutineFormDraft) -> JSONValue? {
        guard validateForm(draft) == nil, let cadence = buildCadence(draft),
              let cadenceJson = try? JSONValue.from(cadence)
        else { return nil }
        let isEventListener = draft.kind == .eventListener
        let grace = isEventListener ? nil : Int(draft.missedRunGraceMinutesText.trimmingCharacters(in: .whitespacesAndNewlines))
        let normalizedTarget: String?
        if draft.resultsToMode.isExternal {
            guard let canon = draft.canonicalExternalTarget else { return nil }
            normalizedTarget = canon
        } else {
            normalizedTarget = nil
        }
        var obj: [String: JSONValue] = [
            "room_id": .string(draft.roomId.trimmingCharacters(in: .whitespacesAndNewlines)),
            "name": .string(draft.name.trimmingCharacters(in: .whitespacesAndNewlines)),
            "instruction": .string(draft.instruction.trimmingCharacters(in: .whitespacesAndNewlines)),
            "cadence": cadenceJson,
            "runs_in_mode": .string(draft.runsInMode.apiValue),
            "results_to_mode": .string(draft.resultsToMode.apiValue),
            "quiet_when_unchanged": .bool(draft.quietWhenUnchanged),
            "fail_loud_on_missing_source": .bool(draft.failLoudOnMissingSource),
        ]
        let mention = draft.mentionActorId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !mention.isEmpty { obj["mention_actor_id"] = .string(mention) }
        let model = draft.modelOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        if !model.isEmpty { obj["model_override"] = .string(model) }
        let effort = draft.reasoningEffortOverride.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !effort.isEmpty { obj["reasoning_effort_override"] = .string(effort) }
        let workItem = draft.workItemId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !workItem.isEmpty { obj["work_item_id"] = .string(workItem) }
        if let grace { obj["missed_run_grace_minutes"] = .integer(Int64(grace)) }
        if let normalizedTarget { obj["results_to_target"] = .string(normalizedTarget) }
        if !isEventListener {
            let precheck = draft.precheckCommand.trimmingCharacters(in: .whitespacesAndNewlines)
            if !precheck.isEmpty { obj["precheck_command"] = .string(precheck) }
        }
        return .object(obj)
    }

    public static func buildUpdatePayload(_ draft: RoutineFormDraft) -> JSONValue? {
        guard validateForm(draft) == nil else { return nil }
        let hasBaseline = draft.hasInitialBaseline
        let includeCadence = draft.shouldSendCadenceOnUpdate
        let cadenceJson: JSONValue?
        if includeCadence {
            guard let cad = buildCadence(draft), let encoded = try? JSONValue.from(cad) else { return nil }
            cadenceJson = encoded
        } else {
            cadenceJson = nil
        }

        let isEventListener = draft.kind == .eventListener
        let name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let instr = draft.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        let mention = draft.mentionActorId.trimmingCharacters(in: .whitespacesAndNewlines)
        let optMention = mention.isEmpty ? nil : mention
        let model = draft.modelOverride.trimmingCharacters(in: .whitespacesAndNewlines)
        let optModel = model.isEmpty ? nil : model
        let effort = draft.reasoningEffortOverride.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let optEffort = effort.isEmpty ? nil : effort
        let workItem = draft.workItemId.trimmingCharacters(in: .whitespacesAndNewlines)
        let optWorkItem = workItem.isEmpty ? nil : workItem
        let grace = isEventListener ? nil : Int(draft.missedRunGraceMinutesText.trimmingCharacters(in: .whitespacesAndNewlines))
        let precheckRaw = isEventListener ? "" : draft.precheckCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        let optPrecheck = precheckRaw.isEmpty ? nil : precheckRaw
        let sendExternalTarget = draft.preservedUnknownResultsToMode == nil
            && draft.resultsToMode.isExternal
            && (!hasBaseline || draft.hasExternalTargetChanged)
        let normalizedTarget: String?
        if sendExternalTarget {
            guard let canon = draft.canonicalExternalTarget else { return nil }
            normalizedTarget = canon
        } else {
            normalizedTarget = nil
        }

        var obj: [String: JSONValue] = [
            "routine_id": .string(draft.editingId),
            "expected_revision": .integer(max(1, draft.editingRevision)),
        ]
        var anyField = false

        if !draft.nameRedactedLocked && (!hasBaseline || name != draft.initialName?.trimmingCharacters(in: .whitespacesAndNewlines)) {
            if RoutineEventListenerCodec.containsRedactedMarker(name) { return nil }
            obj["name"] = .string(name)
            anyField = true
        }
        if !draft.instructionRedactedLocked && (!hasBaseline || instr != draft.initialInstruction?.trimmingCharacters(in: .whitespacesAndNewlines)) {
            if RoutineEventListenerCodec.containsRedactedMarker(instr) { return nil }
            obj["instruction"] = .string(instr)
            anyField = true
        }
        if let cadenceJson {
            obj["cadence"] = cadenceJson
            anyField = true
        }
        if !hasBaseline || optMention != draft.initialMentionActorId {
            if let optMention {
                obj["mention_actor_id"] = .string(optMention)
                anyField = true
            } else if draft.initialMentionActorId != nil {
                obj["mention_actor_id"] = .null
                anyField = true
            }
        }
        if !hasBaseline || optModel != draft.initialModelOverride {
            if let optModel {
                obj["model_override"] = .string(optModel)
                anyField = true
            } else if draft.initialModelOverride != nil {
                obj["model_override"] = .null
                anyField = true
            }
        }
        if !hasBaseline || optEffort != draft.initialReasoningEffortOverride {
            if let optEffort {
                obj["reasoning_effort_override"] = .string(optEffort)
                anyField = true
            } else if draft.initialReasoningEffortOverride != nil {
                obj["reasoning_effort_override"] = .null
                anyField = true
            }
        }
        if !hasBaseline || optWorkItem != draft.initialWorkItemId {
            if let optWorkItem {
                obj["work_item_id"] = .string(optWorkItem)
                anyField = true
            } else if draft.initialWorkItemId != nil {
                obj["work_item_id"] = .null
                anyField = true
            }
        }
        if !isEventListener && (!hasBaseline || grace != draft.initialMissedRunGraceMinutes) {
            if let grace {
                obj["missed_run_grace_minutes"] = .integer(Int64(grace))
                anyField = true
            } else if draft.initialMissedRunGraceMinutes != nil {
                obj["missed_run_grace_minutes"] = .null
                anyField = true
            }
        }
        if !hasBaseline || draft.effectiveRunsInModeApiValue != draft.initialRunsInModeApiValue {
            obj["runs_in_mode"] = .string(draft.effectiveRunsInModeApiValue)
            anyField = true
        }
        if !hasBaseline || draft.effectiveResultsToModeApiValue != draft.initialResultsToModeApiValue {
            obj["results_to_mode"] = .string(draft.effectiveResultsToModeApiValue)
            anyField = true
        }
        if let normalizedTarget {
            obj["results_to_target"] = .string(normalizedTarget)
            anyField = true
        } else if draft.preservedUnknownResultsToMode == nil
            && !draft.resultsToMode.isExternal
            && draft.initialResultsToTarget != nil
        {
            obj["results_to_target"] = .null
            anyField = true
        }
        if !isEventListener && !draft.precheckCommandRedactedLocked && (!hasBaseline || optPrecheck != draft.initialPrecheckCommand) {
            if let optPrecheck {
                if RoutineEventListenerCodec.containsRedactedMarker(optPrecheck) { return nil }
                obj["precheck_command"] = .string(optPrecheck)
                anyField = true
            } else if draft.initialPrecheckCommand != nil {
                obj["precheck_command"] = .null
                anyField = true
            }
        }
        if !hasBaseline || draft.quietWhenUnchanged != draft.initialQuietWhenUnchanged {
            obj["quiet_when_unchanged"] = .bool(draft.quietWhenUnchanged)
            anyField = true
        }
        if !hasBaseline || draft.failLoudOnMissingSource != draft.initialFailLoudOnMissingSource {
            obj["fail_loud_on_missing_source"] = .bool(draft.failLoudOnMissingSource)
            anyField = true
        }
        return anyField ? .object(obj) : nil
    }

    public static func formatSummary(_ rt: RoutineRecordDTO, labels: RoutineSummaryLabels) -> String {
        if let wp = rt.watchPr {
            return labels.formatWatchPr(wp.prSubject, wp.attempt, wp.maxAttempts)
        }
        if rt.isAppListener {
            let app = rt.parsedListener()?.app.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return app.isEmpty ? labels.appListener : labels.formatAppListener(app)
        }
        guard let cad = rt.parsedCadence() else { return labels.custom }
        let hh = max(0, min(23, cad.hour ?? 9))
        let mm = max(0, min(59, cad.minute ?? 0))
        let hhmm = String(format: "%02d:%02d", hh, mm)
        let tz = cad.timezone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "UTC" : cad.timezone.trimmingCharacters(in: .whitespacesAndNewlines)
        switch RoutineCadenceKind.fromApi(cad.kind) {
        case .daily:
            return labels.formatDaily(hhmm, tz)
        case .weekly:
            let dayText = cad.weekdays.map { labels.weekdayLabel($0) }.joined(separator: ", ")
            return labels.formatWeekly(dayText, hhmm)
        case .everyNHours:
            return cad.intervalHours.map { labels.formatEveryHours($0) } ?? labels.hourly
        case .everyNMinutes:
            return cad.intervalMinutes.map { labels.formatEveryMinutes($0) } ?? labels.minutesInterval
        case .cron:
            let expr = cad.cronExpression?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return expr.isEmpty ? labels.custom : labels.formatCron(expr, tz)
        case .rrule:
            let expr = cad.rrule?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return expr.isEmpty ? labels.custom : labels.formatRRule(expr, tz)
        case .eventListener:
            let chips = cad.eventRules.map { RoutineEventListenerCodec.formatRedactedChip($0) }
            return labels.formatEventListener(chips, cad.eventRules.count)
        case .once:
            if let formatted = cad.runAt.map({ formatIsoShortDateTime($0) }), !formatted.isEmpty {
                return labels.formatOnceAt(formatted)
            }
            return labels.once
        case .onceWait:
            let src = labels.waitSourceLabel(cad.waitEventSource?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
            let key = cad.waitEventKey?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let deadline = cad.runAt.map { formatIsoShortDateTime($0) }
            return labels.formatOnceWait(src, key, deadline?.isEmpty == true ? nil : deadline)
        case .appListener:
            return labels.appListener
        case .unknown(let raw):
            return labels.formatUnknownKind(raw)
        }
    }

    public static func formatIsoShortDateTime(_ rawIso: String, locale: Locale = .current) -> String {
        let trimmed = rawIso.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let date = parseIsoDate(trimmed) else { return trimmed }
        let df = DateFormatter()
        df.locale = locale
        df.dateFormat = "MMM d, HH:mm"
        df.timeZone = .current
        return df.string(from: date)
    }

    private static func resolveRunAtIso(_ draft: RoutineFormDraft, tz: String, hour: Int, minute: Int) -> String {
        if let preserved = draft.initialRunAt?.trimmingCharacters(in: .whitespacesAndNewlines), !preserved.isEmpty,
           draft.onceDate.trimmingCharacters(in: .whitespacesAndNewlines) == draft.initialRunAtDate,
           hour == draft.initialRunAtHour,
           minute == draft.initialRunAtMinute,
           tz == draft.initialRunAtTimezone
        {
            return preserved
        }
        let zone = TimeZone(identifier: tz) ?? TimeZone(secondsFromGMT: 0) ?? .gmt
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = zone
        let parts = draft.onceDate.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "-")
        let comps: DateComponents
        if parts.count == 3, let y = Int(parts[0]), let mo = Int(parts[1]), let d = Int(parts[2]) {
            comps = DateComponents(year: y, month: mo, day: d, hour: hour, minute: minute)
        } else {
            var nowComps = cal.dateComponents([.year, .month, .day], from: Date())
            nowComps.hour = hour
            nowComps.minute = minute
            comps = nowComps
        }
        let date = cal.date(from: comps) ?? Date()
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f.string(from: date)
    }

    public static func parseIsoDate(_ raw: String) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let f1 = ISO8601DateFormatter()
        f1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f1.date(from: trimmed) { return d }
        let f2 = ISO8601DateFormatter()
        f2.formatOptions = [.withInternetDateTime]
        return f2.date(from: trimmed)
    }
}

// MARK: - Pocket Notes Logic (1:1 with Android WorkPocketLogic)

public enum PocketSaveStatus: String, Sendable {
    case saved = "saved"
    case saving = "saving"
    case savedOffline = "saved_offline"
    case conflict = "conflict"
    case error = "error"
}

public enum PocketDisplaySaveStatus: Equatable, Sendable {
    case saved
    case dirty
    case saving
    case savedOffline
    case conflict
    case error
}

public enum WorkPocketLogic {
    public static func parseSaveStatus(
        _ raw: String,
        conflict: Bool = false,
        queuedOffline: Bool = false
    ) -> PocketSaveStatus {
        if conflict { return .conflict }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "saving": return .saving
        case "saved_offline": return .savedOffline
        case "conflict": return .conflict
        case "error": return .error
        case "saved": return queuedOffline ? .savedOffline : .saved
        default: return queuedOffline ? .savedOffline : .saved
        }
    }

    public static func pastNotes(items: [PocketNoteRecordDTO], todayDate: String) -> [PocketNoteRecordDTO] {
        let cleanToday = todayDate.trimmingCharacters(in: .whitespacesAndNewlines)
        return items
            .filter {
                !$0.date.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && $0.date != cleanToday
                    && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
            .sorted { $0.date > $1.date }
    }

    public static func appendQuickLine(currentDraft: String, quickLine: String) -> String {
        let addition = quickLine.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !addition.isEmpty else { return currentDraft }
        let existing = currentDraft.trimmingCharacters(in: CharacterSet.newlines)
        return existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? addition : "\(existing)\n\(addition)"
    }

    public static func applyStructuredNote(_ note: StructuredPocketNoteDTO) -> String {
        let trimmedMd = note.markdown.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedMd.isEmpty { return trimmedMd }
        var lines: [String] = []
        let t = note.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { lines.append("# \(t)") }
        let body = note.cleanedText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !body.isEmpty { lines.append(body) }
        let cleanTodos = note.todos.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if !cleanTodos.isEmpty {
            lines.append(cleanTodos.map { "- [ ] \($0)" }.joined(separator: "\n"))
        }
        let cleanTags = note.tags.map { "#\($0.trimmingCharacters(in: CharacterSet(charactersIn: "# \t")))" }.filter { $0.count > 1 }
        if !cleanTags.isEmpty {
            lines.append(cleanTags.joined(separator: " "))
        }
        return lines.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func localPreviewStructure(_ rawText: String) -> StructuredPocketNoteDTO {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return StructuredPocketNoteDTO() }
        var tags: [String] = []
        if let tagRx = try? NSRegularExpression(pattern: "(?:^|\\s)#([a-zA-Z0-9][a-zA-Z0-9_-]{1,28})") {
            for m in tagRx.matches(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) {
                if let r = Range(m.range(at: 1), in: trimmed) {
                    let tag = String(trimmed[r]).lowercased()
                    if !tags.contains(tag) { tags.append(tag) }
                }
            }
        }
        let fillerPattern = "\\b(?:you know|i mean|sort of|kind of|so yeah|actually|basically|literally|honestly|umm+|uhh+|um|uh|er|ah)\\b[,\\s]*"
        var fillers = 0
        var cleaned = trimmed
        if let fillerRx = try? NSRegularExpression(pattern: fillerPattern, options: .caseInsensitive) {
            fillers = fillerRx.numberOfMatches(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed))
            cleaned = fillerRx.stringByReplacingMatches(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed), withTemplate: " ")
        }
        cleaned = cleaned.replacingOccurrences(of: "[ \\t]{2,}", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let clauses = cleaned.components(separatedBy: CharacterSet(charactersIn: "\n.;!?"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let todoPattern = "^(?:-\\s*\\[\\s*\\]\\s*|todo[:\\s-]+|action(?:\\s+item)?[:\\s-]+|remember\\s+to\\s+|don't\\s+forget\\s+to\\s+|need\\s+to\\s+|follow\\s+up\\s+(?:with|on)\\s+)"
        let todoRx = try? NSRegularExpression(pattern: todoPattern, options: .caseInsensitive)
        var todos: [String] = []
        var prose: [String] = []
        for clause in clauses {
            if let todoRx,
               todoRx.firstMatch(in: clause, range: NSRange(clause.startIndex..., in: clause)) != nil
            {
                let stripped = todoRx.stringByReplacingMatches(
                    in: clause, range: NSRange(clause.startIndex..., in: clause), withTemplate: ""
                ).trimmingCharacters(in: .whitespacesAndNewlines)
                if stripped.count >= 3 {
                    todos.append(stripped.prefix(1).uppercased() + stripped.dropFirst())
                }
            } else {
                prose.append(clause)
            }
        }
        let rawTitle = String((prose.first ?? todos.first ?? "Pocket Note").prefix(56))
        let title = rawTitle.prefix(1).uppercased() + rawTitle.dropFirst()
        var dto = StructuredPocketNoteDTO(
            title: title,
            cleanedText: prose.joined(separator: ". "),
            tags: tags,
            todos: todos,
            removedFillers: fillers,
            backend: "preview"
        )
        dto.markdown = applyStructuredNote(dto)
        return dto
    }
}
