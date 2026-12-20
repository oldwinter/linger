import Foundation

public enum InterfaceMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case simple
    case expert

    public var id: String { rawValue }
}

public enum AdvancedAction: String, Codable, Sendable {
    case routine
    case terminal
    case jury
}

/// Progressive Simple -> Expert mode state machine mirroring Android `ModeHistory` (`InterfaceMode.kt`).
public struct ModeHistory: Codable, Equatable, Sendable {
    public var choice: InterfaceMode?
    public var upgraded: Bool
    public var activeDays: Set<Int>
    public var operations: [Int: Int]
    public var lastAction: AdvancedAction?
    public var explored: Bool
    public var prompted: Bool

    public init(
        choice: InterfaceMode? = nil,
        upgraded: Bool = false,
        activeDays: Set<Int> = [],
        operations: [Int: Int] = [:],
        lastAction: AdvancedAction? = nil,
        explored: Bool = false,
        prompted: Bool = false
    ) {
        self.choice = choice
        self.upgraded = upgraded
        self.activeDays = activeDays
        self.operations = operations
        self.lastAction = lastAction
        self.explored = explored
        self.prompted = prompted
    }

    public var mode: InterfaceMode {
        choice ?? (upgraded ? .expert : .simple)
    }

    public var isEligibleForUpgradePrompt: Bool {
        mode == .simple && !prompted && choice == nil
    }

    public var canExplore: Bool {
        isEligibleForUpgradePrompt && !explored && activeDays.count >= 5
    }

    public func recordingActive(day: Int) -> ModeHistory {
        guard isEligibleForUpgradePrompt, !explored, !activeDays.contains(day), activeDays.count < 5 else {
            return self
        }
        var copy = self
        copy.activeDays.insert(day)
        return copy
    }

    public func recordingCompleted(day: Int, action: AdvancedAction) -> ModeHistory {
        guard isEligibleForUpgradePrompt else { return self }
        var copy = recordingActive(day: day)
        let recent = copy.operations.filter { $0.key >= day - 6 && $0.key <= day }
        var updated = recent
        updated[day] = min(3, (recent[day] ?? 0) + 1)
        copy.operations = updated
        copy.lastAction = action
        return copy
    }

    public func invitation(day: Int) -> AdvancedAction? {
        guard isEligibleForUpgradePrompt, let lastAction else { return nil }
        let recent = operations.filter { $0.key >= day - 6 && $0.key <= day }
        guard recent.count >= 2, recent.values.reduce(0, +) >= 3 else { return nil }
        return lastAction
    }

    public func choosing(_ selected: InterfaceMode) -> ModeHistory {
        ModeHistory(
            choice: selected,
            upgraded: upgraded,
            activeDays: [],
            operations: [:],
            lastAction: nil,
            explored: true,
            prompted: true
        )
    }
}
