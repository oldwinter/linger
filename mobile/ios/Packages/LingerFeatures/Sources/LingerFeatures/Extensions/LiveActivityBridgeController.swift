import Foundation
import LingerCoreBridge
import LingerDomain
import LingerPocketHandoff

/// Bridges `LingerPocketHandoff.LiveActivityCoordinator` (and ActivityKit on iOS) with the
/// Wave 9 Go `corebridge` `push.syncLiveActivityGrant` and `push.clearLiveActivityGrant` actions.
@MainActor
@Observable
public final class LiveActivityBridgeController {
    public private(set) var isActivityActive: Bool = false
    public private(set) var activeActivityId: String?
    public private(set) var hasSyncedGrant: Bool = false
    public private(set) var lastTokenPreview: String?
    public private(set) var lastError: String?

    private let coordinator: LiveActivityCoordinator
    private let syncGrantHandler: @MainActor (String, String, String) async -> SettingsLiveActivityGrantResultDTO?
    private let clearGrantHandler: @MainActor (String, String) async -> SettingsLiveActivityGrantResultDTO?

    public init(
        driver: (any LiveActivityDriver)? = nil,
        syncGrant: @escaping @MainActor (String, String, String) async -> SettingsLiveActivityGrantResultDTO?,
        clearGrant: @escaping @MainActor (String, String) async -> SettingsLiveActivityGrantResultDTO?
    ) {
        self.syncGrantHandler = syncGrant
        self.clearGrantHandler = clearGrant
        let resolvedDriver: any LiveActivityDriver = driver ?? ActivityKitLiveActivityDriver()
        self.coordinator = LiveActivityCoordinator(driver: resolvedDriver) { update in
            await MainActor.run {
                _ = Task {
                    _ = await syncGrant(
                        update.canonicalToken,
                        update.tokenKind.rawValue,
                        update.activityID ?? ""
                    )
                }
            }
        }
    }

    /// Starts observing iOS 17.2+ push-to-start APNs tokens for zero-launch Lock Screen updates.
    public func startObservingTokens() {
        Task {
            await coordinator.startObservingPushToStartTokens()
        }
    }

    public func stopObservingTokens() {
        Task {
            await coordinator.stopObservingTokens()
        }
    }

    /// Syncs the active push-to-start token (or a deterministic Simulator verification token in demo mode)
    /// to Go `corebridge` via `push.syncLiveActivityGrant`.
    @discardableResult
    public func syncPushToStartGrant(explicitToken: String? = nil, demoFallback: Bool = false) async -> SettingsLiveActivityGrantResultDTO? {
        lastError = nil
        let existingToken = await coordinator.lastPushToStartToken
        let candidate: String
        if let explicitToken, let normalized = LiveActivityCoordinator.normalizeCanonicalToken(explicitToken) {
            candidate = normalized
        } else if let existingToken, !existingToken.isEmpty {
            candidate = existingToken
        } else if demoFallback {
            // Deterministic 32-byte hex demo token so Simulator QA exercises real Go C-ABI validation & storage.
            candidate = "apns-la:\(String(repeating: "ab", count: 32))"
        } else {
            lastError = "No iOS Live Activity push-to-start token available yet on this device."
            return nil
        }

        let result = await syncGrantHandler(candidate, LiveActivityTokenKind.pushToStart.rawValue, "")
        if let result, result.synced {
            hasSyncedGrant = result.liveActivityGrantActive
            lastTokenPreview = result.tokenPreview
        }
        return result
    }

    /// Revokes stored Live Activity grants on Relay/TeamHub via Go `push.clearLiveActivityGrant`
    /// and immediately dismisses any running local Live Activity (zero-zombie invariant).
    @discardableResult
    public func revokeAllGrantsAndEnd() async -> SettingsLiveActivityGrantResultDTO? {
        lastError = nil
        await endActivity()
        let result = await clearGrantHandler("", "")
        hasSyncedGrant = result?.liveActivityGrantActive ?? false
        if !hasSyncedGrant {
            lastTokenPreview = nil
        }
        return result
    }

    /// Starts or updates the local Lock Screen & Dynamic Island Live Activity when active work or approvals exist.
    public func startOrUpdate(hostId: String, hostName: String, state: PocketHandoffContentState) async {
        lastError = nil
        do {
            let attrs = PocketHandoffAttributesPayload(hostId: hostId, hostName: hostName)
            if let id = try await coordinator.start(attributes: attrs, contentState: state) {
                activeActivityId = id
                isActivityActive = true
            } else {
                isActivityActive = false
                activeActivityId = nil
            }
        } catch {
            // Simulator builds without entitlement still allow preview state tracking cleanly.
            lastError = error.localizedDescription
            isActivityActive = state.isActiveForHandoff
        }
    }

    public func endActivity() async {
        do {
            try await coordinator.end(finalState: nil, immediate: true)
        } catch {
            lastError = error.localizedDescription
        }
        isActivityActive = false
        activeActivityId = nil
    }
}
