import Foundation

#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif

/// Distinguishes iOS 17.2+ push-to-start tokens from per-activity update tokens.
public enum LiveActivityTokenKind: String, Codable, Sendable, Equatable {
    case pushToStart = "push_to_start"
    case activityUpdate = "activity_update"
}

/// Validated canonical Live Activity token update ready to register with Relay.
public struct LiveActivityTokenUpdate: Equatable, Sendable {
    public let tokenKind: LiveActivityTokenKind
    /// Canonical token formatted as `apns-la:<lowercase-hex>`.
    public let canonicalToken: String
    /// Present for `.activityUpdate` tokens; `nil` for `.pushToStart` tokens.
    public let activityID: String?

    public init(
        tokenKind: LiveActivityTokenKind,
        canonicalToken: String,
        activityID: String? = nil
    ) {
        self.tokenKind = tokenKind
        self.canonicalToken = canonicalToken
        self.activityID = activityID
    }
}

/// Errors raised by LiveActivityCoordinator and platform ActivityKit drivers.
public enum LiveActivityCoordinatorError: Error, Equatable, Sendable {
    case activitiesDisabled
    case activityNotFound(String)
    case invalidToken
    case driverFailure(String)
}

/// Platform driver abstraction isolating ActivityKit lifecycle calls for unit testing on macOS.
public protocol LiveActivityDriver: Sendable {
    var areActivitiesEnabled: Bool { get async }

    func start(
        attributes: PocketHandoffAttributesPayload,
        contentState: PocketHandoffContentState
    ) async throws -> String

    func update(
        activityID: String,
        contentState: PocketHandoffContentState
    ) async throws

    func end(
        activityID: String,
        finalState: PocketHandoffContentState?,
        immediate: Bool
    ) async throws

    func observePushToStartTokens() -> AsyncStream<Data>

    func observeActivityTokens(activityID: String) -> AsyncStream<Data>
}

/// Coordinates zero-zombie Live Activity lifecycle transitions and `apns-la:<hex>` token bridging.
public actor LiveActivityCoordinator {
    /// Canonical Relay routing prefix for APNs Live Activity tokens.
    public static let canonicalTokenPrefix = "apns-la:"
    /// Minimum accepted hex string length (32 bytes).
    public static let minimumHexLength = 64
    /// Maximum accepted hex string length (128 bytes).
    public static let maximumHexLength = 256

    public typealias TokenUpdateHandler = @Sendable (LiveActivityTokenUpdate) async -> Void

    private let driver: any LiveActivityDriver
    private let onTokenUpdate: TokenUpdateHandler?

    public private(set) var activeActivityID: String?
    public private(set) var lastContentState: PocketHandoffContentState?
    public private(set) var lastPushToStartToken: String?
    public private(set) var lastActivityToken: String?

    private var pushToStartTask: Task<Void, Never>?
    private var activityTokenTask: Task<Void, Never>?

    public init(
        driver: any LiveActivityDriver,
        onTokenUpdate: TokenUpdateHandler? = nil
    ) {
        self.driver = driver
        self.onTokenUpdate = onTokenUpdate
    }

    deinit {
        pushToStartTask?.cancel()
        activityTokenTask?.cancel()
    }

    /// Formats raw APNs token bytes into `apns-la:<lowercase-hex>` if hex length is even and in `64...256`.
    public static func formatCanonicalToken(from rawToken: Data) -> String? {
        let hexLength = rawToken.count * 2
        guard hexLength >= minimumHexLength, hexLength <= maximumHexLength else {
            return nil
        }
        var hex = String()
        hex.reserveCapacity(hexLength)
        for byte in rawToken {
            let hi = byte >> 4
            let lo = byte & 0x0F
            hex.append(hexDigit(hi))
            hex.append(hexDigit(lo))
        }
        return canonicalTokenPrefix + hex
    }

    /// Normalizes a hex string or `apns-la:<hex>` string into canonical `apns-la:<lowercase-hex>`.
    public static func normalizeCanonicalToken(_ rawString: String) -> String? {
        let trimmed = rawString.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        let hexBody: String
        if lower.hasPrefix(canonicalTokenPrefix) {
            hexBody = String(lower.dropFirst(canonicalTokenPrefix.count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            hexBody = lower
        }

        guard hexBody.count >= minimumHexLength,
              hexBody.count <= maximumHexLength,
              hexBody.count.isMultiple(of: 2)
        else {
            return nil
        }
        for scalar in hexBody.unicodeScalars {
            let v = scalar.value
            let isDigit = v >= 0x30 && v <= 0x39
            let isLowerHex = v >= 0x61 && v <= 0x66
            if !(isDigit || isLowerHex) {
                return nil
            }
        }
        return canonicalTokenPrefix + hexBody
    }

    private static func hexDigit(_ nibble: UInt8) -> Character {
        switch nibble {
        case 0...9:
            return Character(UnicodeScalar(0x30 + UInt32(nibble))!)
        default:
            return Character(UnicodeScalar(0x61 + UInt32(nibble - 10))!)
        }
    }

    /// Begins observing iOS 17.2+ push-to-start APNs tokens and forwarding valid ones to `onTokenUpdate`.
    public func startObservingPushToStartTokens() {
        pushToStartTask?.cancel()
        let stream = driver.observePushToStartTokens()
        pushToStartTask = Task { [weak self] in
            for await rawToken in stream {
                guard !Task.isCancelled else { break }
                guard let self else { break }
                await self.processRawToken(rawToken, kind: .pushToStart, activityID: nil)
            }
        }
    }

    /// Stops all active APNs token observation tasks.
    public func stopObservingTokens() {
        pushToStartTask?.cancel()
        pushToStartTask = nil
        activityTokenTask?.cancel()
        activityTokenTask = nil
    }

    /// Validates and forwards a raw APNs token directly, returning the emitted update if valid.
    @discardableResult
    public func processRawToken(
        _ rawToken: Data,
        kind: LiveActivityTokenKind,
        activityID: String?
    ) async -> LiveActivityTokenUpdate? {
        guard let canonical = Self.formatCanonicalToken(from: rawToken) else {
            return nil
        }
        return await emitCanonicalToken(canonical, kind: kind, activityID: activityID)
    }

    /// Validates and forwards a hex or canonical APNs token string directly.
    @discardableResult
    public func processHexToken(
        _ rawString: String,
        kind: LiveActivityTokenKind,
        activityID: String?
    ) async -> LiveActivityTokenUpdate? {
        guard let canonical = Self.normalizeCanonicalToken(rawString) else {
            return nil
        }
        return await emitCanonicalToken(canonical, kind: kind, activityID: activityID)
    }

    private func emitCanonicalToken(
        _ canonical: String,
        kind: LiveActivityTokenKind,
        activityID: String?
    ) async -> LiveActivityTokenUpdate {
        switch kind {
        case .pushToStart:
            lastPushToStartToken = canonical
        case .activityUpdate:
            lastActivityToken = canonical
        }
        let update = LiveActivityTokenUpdate(
            tokenKind: kind,
            canonicalToken: canonical,
            activityID: activityID
        )
        if let onTokenUpdate {
            await onTokenUpdate(update)
        }
        return update
    }

    /// Starts a new Live Activity only when `contentState.isActiveForHandoff` is true
    /// (`activeCount > 0 || needsYouCount > 0`). If an activity is already active, updates it in place.
    @discardableResult
    public func start(
        attributes: PocketHandoffAttributesPayload,
        contentState: PocketHandoffContentState
    ) async throws -> String? {
        guard contentState.isActiveForHandoff else {
            return nil
        }

        if let existingID = activeActivityID {
            try await driver.update(activityID: existingID, contentState: contentState)
            lastContentState = contentState
            return existingID
        }

        guard await driver.areActivitiesEnabled else {
            throw LiveActivityCoordinatorError.activitiesDisabled
        }

        let newActivityID = try await driver.start(
            attributes: attributes,
            contentState: contentState
        )
        activeActivityID = newActivityID
        lastContentState = contentState
        observePerActivityTokens(activityID: newActivityID)
        return newActivityID
    }

    /// Updates the currently tracked Live Activity in place.
    @discardableResult
    public func update(contentState: PocketHandoffContentState) async throws -> Bool {
        guard let existingID = activeActivityID else {
            return false
        }
        try await driver.update(activityID: existingID, contentState: contentState)
        lastContentState = contentState
        return true
    }

    /// Ends the currently active Live Activity. Defaults to immediate dismissal so no zombie bar remains.
    public func end(
        finalState: PocketHandoffContentState? = nil,
        immediate: Bool = true
    ) async throws {
        activityTokenTask?.cancel()
        activityTokenTask = nil
        guard let existingID = activeActivityID else {
            return
        }
        let resolvedState = finalState ?? lastContentState
        try await driver.end(
            activityID: existingID,
            finalState: resolvedState,
            immediate: immediate
        )
        activeActivityID = nil
        lastContentState = nil
    }

    /// Immediately clears any running Live Activity when the paired Mac unlocks.
    public func handleMacUnlocked(finalState: PocketHandoffContentState? = nil) async throws {
        try await end(finalState: finalState, immediate: true)
    }

    private func observePerActivityTokens(activityID: String) {
        activityTokenTask?.cancel()
        let stream = driver.observeActivityTokens(activityID: activityID)
        activityTokenTask = Task { [weak self] in
            for await rawToken in stream {
                guard !Task.isCancelled else { break }
                guard let self else { break }
                await self.processRawToken(rawToken, kind: .activityUpdate, activityID: activityID)
            }
        }
    }
}

#if canImport(ActivityKit) && os(iOS)
/// Concrete ActivityKit `ActivityAttributes` matching Relay's APNs `attributes-type`.
public struct PocketHandoffActivityAttributes: ActivityAttributes, Sendable, Hashable {
    public typealias ContentState = PocketHandoffContentState

    public let hostId: String
    public let hostName: String?

    enum CodingKeys: String, CodingKey {
        case hostId = "host_id"
        case hostName = "host_name"
    }

    public init(hostId: String, hostName: String? = nil) {
        self.hostId = hostId
        self.hostName = hostName
    }

    public init(payload: PocketHandoffAttributesPayload) {
        self.hostId = payload.hostId
        self.hostName = payload.hostName
    }
}

/// Real iOS ActivityKit driver bridging `Activity<PocketHandoffActivityAttributes>` to `LiveActivityCoordinator`.
public final class ActivityKitLiveActivityDriver: LiveActivityDriver, @unchecked Sendable {
    public init() {}

    public var areActivitiesEnabled: Bool {
        get async {
            ActivityAuthorizationInfo().areActivitiesEnabled
        }
    }

    public func start(
        attributes: PocketHandoffAttributesPayload,
        contentState: PocketHandoffContentState
    ) async throws -> String {
        let activityAttributes = PocketHandoffActivityAttributes(payload: attributes)
        let content = ActivityContent(state: contentState, staleDate: nil)
        do {
            let activity = try Activity<PocketHandoffActivityAttributes>.request(
                attributes: activityAttributes,
                content: content,
                pushType: .token
            )
            return activity.id
        } catch {
            throw LiveActivityCoordinatorError.driverFailure(error.localizedDescription)
        }
    }

    public func update(
        activityID: String,
        contentState: PocketHandoffContentState
    ) async throws {
        guard let activity = Activity<PocketHandoffActivityAttributes>.activities.first(where: { $0.id == activityID }) else {
            throw LiveActivityCoordinatorError.activityNotFound(activityID)
        }
        let content = ActivityContent(state: contentState, staleDate: nil)
        await activity.update(content)
    }

    public func end(
        activityID: String,
        finalState: PocketHandoffContentState?,
        immediate: Bool
    ) async throws {
        guard let activity = Activity<PocketHandoffActivityAttributes>.activities.first(where: { $0.id == activityID }) else {
            return
        }
        let content = finalState.map { ActivityContent(state: $0, staleDate: nil) }
        let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .default
        await activity.end(content, dismissalPolicy: policy)
    }

    public func observePushToStartTokens() -> AsyncStream<Data> {
        AsyncStream { continuation in
            guard #available(iOS 17.2, *) else {
                continuation.finish()
                return
            }
            let task = Task {
                for await tokenData in Activity<PocketHandoffActivityAttributes>.pushToStartTokenUpdates {
                    if Task.isCancelled { break }
                    continuation.yield(tokenData)
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    public func observeActivityTokens(activityID: String) -> AsyncStream<Data> {
        AsyncStream { continuation in
            guard let activity = Activity<PocketHandoffActivityAttributes>.activities.first(where: { $0.id == activityID }) else {
                continuation.finish()
                return
            }
            let task = Task {
                for await tokenData in activity.pushTokenUpdates {
                    if Task.isCancelled { break }
                    continuation.yield(tokenData)
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }
}
#endif
