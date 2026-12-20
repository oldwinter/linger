import Foundation
import LocalAuthentication
import os
import SwiftUI

public enum BiometryKind: String, Equatable, Sendable {
    case faceID
    case touchID
    case opticID
    case passcodeOnly
    case none
}

public struct BiometricAvailability: Equatable, Sendable {
    public let isAvailable: Bool
    public let kind: BiometryKind
    public let supportsPasscodeFallback: Bool

    public init(isAvailable: Bool, kind: BiometryKind, supportsPasscodeFallback: Bool) {
        self.isAvailable = isAvailable
        self.kind = kind
        self.supportsPasscodeFallback = supportsPasscodeFallback
    }

    public static let unavailable = BiometricAvailability(
        isAvailable: false,
        kind: .none,
        supportsPasscodeFallback: false
    )
}

public enum BiometricAuthError: Equatable, Sendable {
    case lockout
    case hardwareUnavailable
    case passcodeNotSet
    case failed(String)
}

public enum BiometricAuthOutcome: Equatable, Sendable {
    case succeeded
    case cancelled
    case failed(BiometricAuthError)
}

/// Lock timeout policy persisted per device (immediate matches Android suspend-lock default).
public enum BiometricLockTimeout: String, CaseIterable, Codable, Equatable, Sendable, Identifiable {
    case immediate
    case oneMinute
    case fiveMinutes
    case fifteenMinutes

    public var id: String { rawValue }

    public var seconds: TimeInterval {
        switch self {
        case .immediate: return 0
        case .oneMinute: return 60
        case .fiveMinutes: return 300
        case .fifteenMinutes: return 900
        }
    }

    public var localizationKey: String {
        switch self {
        case .immediate: return "ios_lock_timeout_immediate"
        case .oneMinute: return "ios_lock_timeout_1m"
        case .fiveMinutes: return "ios_lock_timeout_5m"
        case .fifteenMinutes: return "ios_lock_timeout_15m"
        }
    }
}

/// Injectable authentication boundary enabling 100% deterministic XCTest coverage of Face ID /
/// Touch ID success, cancellation, lockout, passcode fallback, and recovery paths.
public protocol BiometricAuthenticating: Sendable {
    func availability() -> BiometricAvailability
    func authenticate(reason: String, allowDevicePasscode: Bool) async -> BiometricAuthOutcome
}

/// Production iOS LocalAuthentication authenticator (Face ID / Touch ID + device passcode fallback).
public final class LocalAuthenticationAuthenticator: BiometricAuthenticating, Sendable {
    public init() {}

    public func availability() -> BiometricAvailability {
        let context = LAContext()
        var ownerError: NSError?
        let canOwnerAuth = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &ownerError)
        var bioError: NSError?
        let canBiometry = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioError)

        let kind: BiometryKind
        if canBiometry {
            switch context.biometryType {
            case .faceID: kind = .faceID
            case .touchID: kind = .touchID
            case .opticID: kind = .opticID
            default: kind = canOwnerAuth ? .passcodeOnly : .none
            }
        } else if canOwnerAuth {
            kind = .passcodeOnly
        } else {
            kind = .none
        }

        return BiometricAvailability(
            isAvailable: canOwnerAuth || canBiometry,
            kind: kind,
            supportsPasscodeFallback: canOwnerAuth
        )
    }

    public func authenticate(reason: String, allowDevicePasscode: Bool) async -> BiometricAuthOutcome {
        let context = LAContext()
        let policy: LAPolicy = allowDevicePasscode
            ? .deviceOwnerAuthentication
            : .deviceOwnerAuthenticationWithBiometrics

        var evalError: NSError?
        guard context.canEvaluatePolicy(policy, error: &evalError) else {
            if let err = evalError as? LAError {
                return Self.mapError(err)
            }
            return .failed(.passcodeNotSet)
        }

        return await withCheckedContinuation { continuation in
            context.evaluatePolicy(policy, localizedReason: reason) { success, error in
                if success {
                    continuation.resume(returning: .succeeded)
                    return
                }
                if let laErr = error as? LAError {
                    continuation.resume(returning: Self.mapError(laErr))
                } else {
                    let message = error?.localizedDescription ?? ""
                    continuation.resume(returning: .failed(.failed(message)))
                }
            }
        }
    }

    private static func mapError(_ error: LAError) -> BiometricAuthOutcome {
        switch error.code {
        case .userCancel, .appCancel, .systemCancel, .userFallback:
            return .cancelled
        case .biometryLockout:
            return .failed(.lockout)
        case .biometryNotAvailable, .biometryNotEnrolled:
            return .failed(.hardwareUnavailable)
        case .passcodeNotSet:
            return .failed(.passcodeNotSet)
        default:
            return .failed(.failed(error.localizedDescription))
        }
    }
}

/// Deterministic mock authenticator for XCTests and Simulator QA walkthroughs.
public final class MockBiometricAuthenticator: BiometricAuthenticating, Sendable {
    private struct State {
        var availability: BiometricAvailability
        var outcomes: [BiometricAuthOutcome]
        var calls: [(reason: String, allowDevicePasscode: Bool)] = []
    }

    private let state: OSAllocatedUnfairLock<State>

    public init(
        availability: BiometricAvailability = BiometricAvailability(
            isAvailable: true,
            kind: .faceID,
            supportsPasscodeFallback: true
        ),
        outcomes: [BiometricAuthOutcome] = [.succeeded]
    ) {
        self.state = OSAllocatedUnfairLock(initialState: State(availability: availability, outcomes: outcomes))
    }

    public func setAvailability(_ next: BiometricAvailability) {
        state.withLock { $0.availability = next }
    }

    public func enqueueOutcome(_ outcome: BiometricAuthOutcome) {
        state.withLock { $0.outcomes.append(outcome) }
    }

    public func recordedCalls() -> [(reason: String, allowDevicePasscode: Bool)] {
        state.withLock { $0.calls }
    }

    public func availability() -> BiometricAvailability {
        state.withLock { $0.availability }
    }

    public func authenticate(reason: String, allowDevicePasscode: Bool) async -> BiometricAuthOutcome {
        state.withLock { st in
            st.calls.append((reason, allowDevicePasscode))
            if st.outcomes.isEmpty {
                return .succeeded
            }
            return st.outcomes.removeFirst()
        }
    }
}

/// Main-actor App Lock & Privacy Shield state machine.
/// Enforces fail-closed locking, background app-switcher privacy shield, timeout policies,
/// foreground auto-unlock, passcode fallback, and recovery when screen lock is removed.
@MainActor
@Observable
public final class AppLockController {
    private static let timeoutStorageKey = "biometric.timeout"

    public var isEnabled: Bool
    public var timeout: BiometricLockTimeout {
        didSet {
            storage.set(timeout.rawValue, forKey: Self.timeoutStorageKey)
        }
    }
    public private(set) var isLocked: Bool
    public private(set) var isPrivacyShieldVisible: Bool
    public private(set) var isAuthenticating: Bool = false
    public private(set) var lastError: BiometricAuthError?
    public private(set) var availability: BiometricAvailability

    private let authenticator: any BiometricAuthenticating
    private let storage: any KeyValueStorage
    private let now: () -> Date
    private var backgroundedAt: Date?

    public init(
        authenticator: any BiometricAuthenticating = LocalAuthenticationAuthenticator(),
        storage: any KeyValueStorage = UserDefaultsKeyValueStorage(suiteName: "dev.oldwinter.lingerx.ios.applock_v1"),
        now: @escaping () -> Date = Date.init,
        initiallyEnabled: Bool = false,
        initiallyLocked: Bool = false
    ) {
        self.authenticator = authenticator
        self.storage = storage
        self.now = now
        self.isEnabled = initiallyEnabled
        self.timeout = storage.string(forKey: Self.timeoutStorageKey)
            .flatMap(BiometricLockTimeout.init(rawValue:)) ?? .immediate
        self.isLocked = initiallyLocked
        self.isPrivacyShieldVisible = initiallyLocked
        self.availability = authenticator.availability()
    }

    public func refreshAvailability() {
        availability = authenticator.availability()
    }

    public func syncWithCore(enabled: Bool, coreLocked: Bool) {
        isEnabled = enabled
        if enabled && coreLocked {
            isLocked = true
            isPrivacyShieldVisible = true
        } else if !enabled {
            isLocked = false
            isPrivacyShieldVisible = false
            lastError = nil
            backgroundedAt = nil
        }
    }

    public func lockNow() {
        isEnabled = true
        isLocked = true
        isPrivacyShieldVisible = true
        lastError = nil
    }

    public func clearError() {
        lastError = nil
    }

    /// Handles iOS `ScenePhase` transitions for multitasking privacy shield and timeout locking.
    /// - Returns `true` when the caller should auto-trigger biometric authentication upon returning to foreground.
    @discardableResult
    public func handleScenePhase(_ phase: ScenePhase) -> Bool {
        refreshAvailability()
        guard isEnabled else {
            isPrivacyShieldVisible = false
            backgroundedAt = nil
            return false
        }

        switch phase {
        case .inactive:
            // Immediately cover screen before iOS captures multitasking switcher snapshot.
            isPrivacyShieldVisible = true
            return false
        case .background:
            isPrivacyShieldVisible = true
            if backgroundedAt == nil {
                backgroundedAt = now()
            }
            if timeout == .immediate {
                isLocked = true
            }
            return false
        case .active:
            let elapsed = backgroundedAt.map { now().timeIntervalSince($0) } ?? 0
            backgroundedAt = nil
            if isLocked || elapsed >= timeout.seconds {
                isLocked = true
                isPrivacyShieldVisible = true
                return availability.isAvailable
            } else {
                isPrivacyShieldVisible = false
                return false
            }
        @unknown default:
            return false
        }
    }

    @discardableResult
    public func unlock(reason: String, allowDevicePasscode: Bool = true) async -> BiometricAuthOutcome {
        guard !isAuthenticating else { return .cancelled }
        refreshAvailability()
        guard availability.isAvailable else {
            let err: BiometricAuthError = .passcodeNotSet
            lastError = err
            return .failed(err)
        }

        isAuthenticating = true
        lastError = nil
        defer { isAuthenticating = false }

        let outcome = await authenticator.authenticate(reason: reason, allowDevicePasscode: allowDevicePasscode)
        switch outcome {
        case .succeeded:
            isLocked = false
            isPrivacyShieldVisible = false
            lastError = nil
            backgroundedAt = nil
        case .cancelled:
            // Keep locked (fail closed) without flashing an alarming error banner.
            isLocked = true
            isPrivacyShieldVisible = true
        case .failed(let err):
            isLocked = true
            isPrivacyShieldVisible = true
            lastError = err
            refreshAvailability()
        }
        return outcome
    }

    /// Recovery path matching Android `BiometricLockScreen` when the user removed device passcode/biometrics.
    public func recoverByDisablingLock() {
        isEnabled = false
        isLocked = false
        isPrivacyShieldVisible = false
        lastError = nil
        backgroundedAt = nil
    }
}
