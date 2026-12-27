import CryptoKit
import Foundation
import LingerCoreBridge
import os

public enum InterfaceMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case simple
    case expert

    public var id: String { rawValue }

    public var layoutKind: InterfaceLayoutKind {
        self == .simple ? .everyday : .engineering
    }

    public var toggled: InterfaceMode {
        self == .simple ? .expert : .simple
    }
}

public enum InterfaceLayoutKind: String, Equatable, Sendable {
    case everyday
    case engineering
}

/// Declarative capability policy mapping persisted `.simple` / `.expert`
/// preferences to Everyday Mode vs Engineering Mode capabilities (parity with
/// Web `layout-policy.ts`).
public struct InterfaceLayoutPolicy: Equatable, Sendable {
    public let mode: InterfaceMode
    public let layoutKind: InterfaceLayoutKind
    public let showTerminals: Bool
    public let showWorkspaceBrowser: Bool
    public let showChatStatusTelemetry: Bool
    public let showContextTelemetryMenu: Bool
    public let showHardwareTelemetry: Bool
    public let showRawCodeDiffs: Bool
    public let showRawCliToolTraces: Bool
    public let simplifyApprovalCards: Bool
    public let showRoomOrganizeMenu: Bool
    public let showAdvancedRoomFilters: Bool
    public let showAgentOpsLoadingIndicators: Bool
    public let showLibraryAndAutomations: Bool
    public let showPendingApprovals: Bool
    public let showGraduationPrompts: Bool
    public let showPreviewBanner: Bool

    public var isEveryday: Bool { layoutKind == .everyday }
    public var isEngineering: Bool { layoutKind == .engineering }

    public static let everyday = InterfaceLayoutPolicy(
        mode: .simple,
        layoutKind: .everyday,
        showTerminals: false,
        showWorkspaceBrowser: false,
        showChatStatusTelemetry: false,
        showContextTelemetryMenu: false,
        showHardwareTelemetry: false,
        showRawCodeDiffs: false,
        showRawCliToolTraces: false,
        simplifyApprovalCards: true,
        showRoomOrganizeMenu: false,
        showAdvancedRoomFilters: false,
        showAgentOpsLoadingIndicators: false,
        showLibraryAndAutomations: true,
        showPendingApprovals: true,
        showGraduationPrompts: false,
        showPreviewBanner: false
    )

    public static let engineering = InterfaceLayoutPolicy(
        mode: .expert,
        layoutKind: .engineering,
        showTerminals: true,
        showWorkspaceBrowser: true,
        showChatStatusTelemetry: true,
        showContextTelemetryMenu: true,
        showHardwareTelemetry: true,
        showRawCodeDiffs: true,
        showRawCliToolTraces: true,
        simplifyApprovalCards: false,
        showRoomOrganizeMenu: true,
        showAdvancedRoomFilters: true,
        showAgentOpsLoadingIndicators: true,
        showLibraryAndAutomations: true,
        showPendingApprovals: true,
        showGraduationPrompts: false,
        showPreviewBanner: false
    )

    public static func resolve(for mode: InterfaceMode) -> InterfaceLayoutPolicy {
        mode == .simple ? .everyday : .engineering
    }
}

public enum AdvancedAction: String, Codable, Sendable {
    case routine
    case terminal
    case jury
}

/// Progressive Simple -> Expert mode state machine mirroring Android `ModeHistory` (`InterfaceMode.kt`, PR #920).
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

    public func choosing(_ selected: InterfaceMode?) -> ModeHistory {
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

    public func finishingPrompt() -> ModeHistory {
        choosing(choice)
    }

    public func markingExplored() -> ModeHistory {
        var copy = self
        copy.explored = true
        copy.activeDays = []
        return copy
    }
}

/// Single-credit receipt tied to one user gesture (matches Android `ActionReceipt`).
public final class ActionReceipt: Sendable {
    private let done = OSAllocatedUnfairLock(initialState: false)
    private let credit: @Sendable () -> Void

    public init(credit: @escaping @Sendable () -> Void) {
        self.credit = credit
    }

    public func success() {
        let shouldFire = done.withLock { already -> Bool in
            if already { return false }
            already = true
            return true
        }
        if shouldFire {
            credit()
        }
    }
}

/// Key-value persistence abstraction for non-secret device preferences (never used for tokens/secrets).
public protocol KeyValueStorage: Sendable {
    func string(forKey key: String) -> String?
    func set(_ value: String?, forKey key: String)
    func stringSet(forKey key: String) -> Set<String>?
    func set(_ value: Set<String>?, forKey key: String)
    func contains(key: String) -> Bool
    func remove(forKey key: String)
}

public final class UserDefaultsKeyValueStorage: KeyValueStorage, @unchecked Sendable {
    private let defaults: UserDefaults

    public init(suiteName: String = "dev.oldwinter.lingerx.ios.interface_modes_v1") {
        self.defaults = UserDefaults(suiteName: suiteName) ?? .standard
    }

    public func string(forKey key: String) -> String? {
        defaults.string(forKey: key)
    }

    public func set(_ value: String?, forKey key: String) {
        if let value {
            defaults.set(value, forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
    }

    public func stringSet(forKey key: String) -> Set<String>? {
        guard let arr = defaults.stringArray(forKey: key) else { return nil }
        return Set(arr)
    }

    public func set(_ value: Set<String>?, forKey key: String) {
        if let value {
            defaults.set(Array(value).sorted(), forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
    }

    public func contains(key: String) -> Bool {
        defaults.object(forKey: key) != nil
    }

    public func remove(forKey key: String) {
        defaults.removeObject(forKey: key)
    }
}

public final class InMemoryKeyValueStorage: KeyValueStorage, Sendable {
    private struct Backing {
        var strings: [String: String] = [:]
        var sets: [String: Set<String>] = [:]
    }

    private let state = OSAllocatedUnfairLock(initialState: Backing())

    public init() {}

    public func string(forKey key: String) -> String? {
        state.withLock { $0.strings[key] }
    }

    public func set(_ value: String?, forKey key: String) {
        state.withLock { $0.strings[key] = value }
    }

    public func stringSet(forKey key: String) -> Set<String>? {
        state.withLock { $0.sets[key] }
    }

    public func set(_ value: Set<String>?, forKey key: String) {
        state.withLock { $0.sets[key] = value }
    }

    public func contains(key: String) -> Bool {
        state.withLock { $0.strings[key] != nil || $0.sets[key] != nil }
    }

    public func remove(forKey key: String) {
        state.withLock {
            _ = $0.strings.removeValue(forKey: key)
            _ = $0.sets.removeValue(forKey: key)
        }
    }
}

// MARK: - Deterministic SHA-256 Account / Target Keys (1:1 with InterfaceMode.kt)

public func localKey(_ parts: String...) -> String {
    let joined = parts.joined(separator: "\u{0000}")
    let digest = SHA256.hash(data: Data(joined.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
}

public extension CoreScopeDTO {
    func modeAccount() -> String? {
        if demoMode { return "demo" }
        let liveAccountId = identity?.account?.id.trimmingCharacters(in: .whitespacesAndNewlines)
        let persistedAccountId = activeHost?.accountId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = (liveAccountId?.isEmpty == false ? liveAccountId : nil)
            ?? (persistedAccountId?.isEmpty == false ? persistedAccountId : nil)
        if let id {
            return localKey("account", id)
        }
        let actor = currentActorId()
        if actor.isEmpty { return nil }
        return localKey("actor", tenantId ?? "", actor)
    }

    func draftTarget(owner: String) -> String {
        // A saved profile ID can be reused for another endpoint. A new visit
        // to the same partition must still recover drafts while offline.
        if !demoMode, let workspaceScope, !workspaceScope.isEmpty {
            return localKey("workspace", workspaceScope, owner)
        }
        let hostId = activeHost?.id ?? ""
        let resolvedTenant: String
        if let tid = tenantId, !tid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            resolvedTenant = tid
        } else {
            resolvedTenant = activeHost?.tenantId ?? ""
        }
        return localKey(owner, hostId, resolvedTenant)
    }
}

public func legacyOwners(hosts: [HostProfileDTO]) -> Set<String> {
    let owners = Set(hosts.map { host -> String in
        if let acc = host.accountId?.trimmingCharacters(in: .whitespacesAndNewlines), !acc.isEmpty {
            return localKey("account", acc)
        }
        return localKey("host", host.id)
    })
    return owners.isEmpty ? ["first"] : owners
}

public func currentLocalEpochDay(date: Date = Date(), calendar: Calendar = .current) -> Int {
    let startOfDay = calendar.startOfDay(for: date)
    let comps = calendar.dateComponents([.year, .month, .day], from: startOfDay)
    var utcCal = Calendar(identifier: .gregorian)
    utcCal.timeZone = TimeZone(secondsFromGMT: 0)!
    let utcMidnight = utcCal.date(from: comps) ?? startOfDay
    return Int(floor(utcMidnight.timeIntervalSince1970 / 86_400.0))
}

/// Observable per-account Mode session mirroring Android `ModeSession`.
@MainActor
@Observable
public final class ModeSession {
    public let target: String
    public private(set) var history: ModeHistory
    public private(set) var preview: Bool = false

    private let today: () -> Int
    private let save: (ModeHistory) -> Void

    public var isSimple: Bool {
        history.mode == .simple
    }

    public var effectiveMode: InterfaceMode {
        history.mode
    }

    public var policy: InterfaceLayoutPolicy {
        InterfaceLayoutPolicy.resolve(for: effectiveMode)
    }

    /// Graduation exam prompts are permanently retired in favor of symmetric hot-switching.
    public var canShowGraduationPrompt: Bool {
        false
    }

    /// Temporary expert preview bar is permanently retired in favor of symmetric hot-switching.
    public var canShowPreviewBanner: Bool {
        false
    }

    public init(
        target: String,
        initial: ModeHistory,
        today: @escaping () -> Int = { currentLocalEpochDay() },
        save: @escaping (ModeHistory) -> Void
    ) {
        self.target = target
        self.history = initial
        self.today = today
        self.save = save
    }

    private func update(_ next: ModeHistory) {
        if next != history {
            save(next)
            history = next
        }
    }

    public func recordActiveDay() {
        update(history.recordingActive(day: today()))
    }

    public func markExplored() {
        update(history.markingExplored())
    }

    public func recordCompleted(_ action: AdvancedAction) {
        update(history.recordingCompleted(day: today(), action: action))
    }

    /// Always returns `nil`: graduation invitation banners are retired.
    public func invitation() -> AdvancedAction? {
        nil
    }

    public func markInvitationShown() {
        update(history.finishingPrompt())
    }

    public func choose(_ mode: InterfaceMode) {
        update(history.choosing(mode))
        preview = false
    }

    @discardableResult
    public func toggleMode() -> InterfaceMode {
        let next = effectiveMode.toggled
        choose(next)
        return next
    }

    @available(*, deprecated, message: "Temporary preview bar is retired; use choose(.expert) directly.")
    public func previewExpert() {
        choose(.expert)
    }

    @available(*, deprecated, message: "Temporary preview bar is retired; use choose(.simple) directly.")
    public func returnToSimple() {
        choose(.simple)
    }
}

/// Device-private, account-scoped Simple vs Expert mode store (1:1 with Android `InterfaceModeStore`, PR #920).
/// Fresh installs default to Simple; existing upgraded installs preserve Expert for legacy accounts only.
@MainActor
public final class InterfaceModeStore {
    private static let legacyKey = "legacy"

    private let storage: any KeyValueStorage
    private let today: () -> Int
    public private(set) var current: ModeSession?

    public init(
        storage: any KeyValueStorage = UserDefaultsKeyValueStorage(),
        hadPriorCoreDataDirectory: Bool,
        today: @escaping () -> Int = { currentLocalEpochDay() }
    ) {
        self.storage = storage
        self.today = today
        // Fresh installs have no prior `linger-core` directory before CoreBridge.start -> empty legacy set -> Simple default.
        if !storage.contains(key: Self.legacyKey) && !hadPriorCoreDataDirectory {
            storage.set(Set<String>(), forKey: Self.legacyKey)
        }
    }

    public func migrate(hosts: [HostProfileDTO]) {
        if !storage.contains(key: Self.legacyKey) {
            storage.set(legacyOwners(hosts: hosts), forKey: Self.legacyKey)
        }
    }

    public func interact(route: AppScreenRoute, core: CoreScopeDTO) {
        if route != .connect && !core.biometricLocked && !core.demoMode {
            current?.recordActiveDay()
        }
    }

    @discardableResult
    public func bind(core: CoreScopeDTO) -> ModeSession {
        let hostKey = localKey("host", core.activeHost?.id ?? "")
        let account = core.modeAccount()
        let owner = account ?? hostKey
        let target = core.draftTarget(owner: owner)

        if let existing = current, existing.target == target {
            return existing
        }

        let historyKey = "history.\(owner)"
        let legacy = storage.stringSet(forKey: Self.legacyKey)
        let upgraded = legacy == nil || legacy!.contains(owner) || legacy!.contains(hostKey) || legacy!.contains("first")

        let saved: ModeHistory?
        if let raw = storage.string(forKey: historyKey), let data = raw.data(using: .utf8) {
            saved = try? CoreBridgeCodec.decoder.decode(ModeHistory.self, from: data)
        } else {
            saved = nil
        }

        let initial = saved ?? ModeHistory(upgraded: upgraded)
        if var remainingLegacy = legacy, upgraded, account != nil, !core.demoMode {
            remainingLegacy.remove(owner)
            remainingLegacy.remove(hostKey)
            remainingLegacy.remove("first")
            storage.set(remainingLegacy, forKey: Self.legacyKey)
            persist(history: initial, key: historyKey)
        }

        let session = ModeSession(target: target, initial: initial, today: today) { [weak self] value in
            self?.persist(history: value, key: historyKey)
        }
        current = session
        return session
    }

    private func persist(history: ModeHistory, key: String) {
        if let data = try? CoreBridgeCodec.encoder.encode(history),
           let raw = String(data: data, encoding: .utf8)
        {
            storage.set(raw, forKey: key)
        }
    }

    /// Evaluates whether the foreground idle Expert invitation banner is allowed to surface.
    public static func canShowInvitation(
        route: AppScreenRoute,
        core: CoreScopeDTO,
        roomsScope: RoomsScopeDTO,
        liveScope: LiveScopeDTO,
        busy: Bool,
        isRefreshing: Bool,
        hasToastOrError: Bool
    ) -> Bool {
        let pendingCount = max(
            max(core.pendingDecisionCount, liveScope.pendingDecisions.count, roomsScope.pendingDecisions.count)
                + max(core.blockedTerminalCount, liveScope.blockedTerminals.count),
            core.needsYouAvailable ? core.needsYouCounts.needsYou : 0
        )
        return route == .main(.rooms)
            && core.isConnected
            && core.online
            && !core.demoMode
            && !core.biometricLocked
            && !core.suspended
            && !busy
            && !isRefreshing
            && !hasToastOrError
            && pendingCount == 0
            && !roomsScope.workingRoomIds.values.contains(true)
    }
}
