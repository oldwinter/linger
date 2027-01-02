import Foundation

public enum TownBottomTabBadgeTone: Equatable, Sendable {
    case none
    case attention
    case neutral
}

public struct TownBottomTabPresentation: Equatable, Sendable {
    public let count: Int
    public let displayCount: String
    public let tone: TownBottomTabBadgeTone

    public init(count: Int, displayCount: String, tone: TownBottomTabBadgeTone) {
        self.count = count
        self.displayCount = displayCount
        self.tone = tone
    }

    public static func formatCompactBadgeCount(_ count: Int) -> String {
        if count <= 0 { return "" }
        if count > 99 { return "99+" }
        return "\(count)"
    }

    public static func resolve(
        isBotsTab: Bool,
        isActivityTab: Bool,
        waitingBots: Int,
        unreadCount: Int
    ) -> TownBottomTabPresentation {
        let bots = max(0, waitingBots)
        let unread = max(0, unreadCount)
        if isBotsTab && bots > 0 {
            return TownBottomTabPresentation(
                count: bots,
                displayCount: formatCompactBadgeCount(bots),
                tone: .attention
            )
        }
        if isActivityTab && unread > 0 {
            return TownBottomTabPresentation(
                count: unread,
                displayCount: formatCompactBadgeCount(unread),
                tone: .neutral
            )
        }
        return TownBottomTabPresentation(count: 0, displayCount: "", tone: .none)
    }
}

public enum SingleStepDecisionActionState: Equatable, Sendable {
    case ready
    case submitting
    case resolved

    public static func resolve(
        isPending: Bool,
        isRenderable: Bool,
        isSubmitting: Bool
    ) -> SingleStepDecisionActionState {
        if !isPending || !isRenderable { return .resolved }
        return isSubmitting ? .submitting : .ready
    }
}

public enum DecisionActionState: Equatable, Sendable {
    case ready
    case armedConfirmation
    case submittingArmedConfirmation
    case submitting
    case resolved

    public static func resolve(
        isPending: Bool,
        isRenderable: Bool,
        isSubmitting: Bool,
        isArmedTwoStep: Bool
    ) -> DecisionActionState {
        if !isPending || !isRenderable { return .resolved }
        if isSubmitting && isArmedTwoStep { return .submittingArmedConfirmation }
        if isSubmitting { return .submitting }
        if isArmedTwoStep { return .armedConfirmation }
        return .ready
    }
}

public enum ApprovalSheetActionState: Equatable, Sendable {
    case confirmPrimary
    case confirmDestructive
    case submitting

    public static func resolve(destructive: Bool, loading: Bool) -> ApprovalSheetActionState {
        if loading { return .submitting }
        return destructive ? .confirmDestructive : .confirmPrimary
    }
}

public enum LiveQueueVisualState: Equatable, Sendable {
    case active
    case waiting
    case blocked
    case completed
}

public enum LiveQueuePrimaryAction: Equatable, Sendable {
    case stop
    case resume
    case watch
    case openSource
}

public struct LiveQueuePresentation: Equatable, Sendable {
    public let state: LiveQueueVisualState
    public let primaryAction: LiveQueuePrimaryAction

    public init(state: LiveQueueVisualState, primaryAction: LiveQueuePrimaryAction) {
        self.state = state
        self.primaryAction = primaryAction
    }

    public static func resolveRun(
        status: String,
        isActive: Bool,
        canManualResume: Bool
    ) -> LiveQueuePresentation {
        let norm = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let visual: LiveQueueVisualState
        if isActive || norm == "running" || norm == "working" || norm == "active" {
            visual = .active
        } else if norm == "waiting" || norm == "pending" || norm == "needs_approval" {
            visual = .waiting
        } else if norm == "completed" || norm == "succeeded" || norm == "done" {
            visual = .completed
        } else {
            visual = .blocked
        }

        let action: LiveQueuePrimaryAction
        if isActive {
            action = .stop
        } else if canManualResume {
            action = .resume
        } else {
            action = .watch
        }
        return LiveQueuePresentation(state: visual, primaryAction: action)
    }

    public static func resolveTask(
        isWaitingForApproval: Bool,
        hasSourceAnchor: Bool,
        canStop: Bool
    ) -> LiveQueuePresentation {
        let visual: LiveQueueVisualState = isWaitingForApproval ? .waiting : .active
        let action: LiveQueuePrimaryAction
        if isWaitingForApproval && hasSourceAnchor {
            action = .openSource
        } else if canStop {
            action = .stop
        } else if hasSourceAnchor {
            action = .openSource
        } else {
            action = .watch
        }
        return LiveQueuePresentation(state: visual, primaryAction: action)
    }
}
