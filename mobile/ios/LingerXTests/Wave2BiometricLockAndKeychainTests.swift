import Foundation
import LingerCoreBridge
import LingerDomain
import LingerFeatures
import SwiftUI
import XCTest

@MainActor
final class Wave2BiometricLockAndKeychainTests: XCTestCase {
    func testBiometricUnlockSuccessCancelFailureFallbackAndRecovery() async {
        let auth = MockBiometricAuthenticator(
            availability: BiometricAvailability(isAvailable: true, kind: .faceID, supportsPasscodeFallback: true),
            outcomes: [.cancelled, .failed(.lockout), .succeeded]
        )
        let controller = AppLockController(
            authenticator: auth,
            storage: InMemoryKeyValueStorage(),
            initiallyEnabled: true,
            initiallyLocked: true
        )

        // 1. User cancels Face ID -> stays locked (fail closed) with no error banner.
        let cancelOutcome = await controller.unlock(reason: "Unlock LingerX")
        XCTAssertEqual(cancelOutcome, .cancelled)
        XCTAssertTrue(controller.isLocked)
        XCTAssertTrue(controller.isPrivacyShieldVisible)
        XCTAssertNil(controller.lastError)

        // 2. Biometric lockout -> stays locked and surfaces .lockout error.
        let lockoutOutcome = await controller.unlock(reason: "Unlock LingerX")
        XCTAssertEqual(lockoutOutcome, .failed(.lockout))
        XCTAssertTrue(controller.isLocked)
        XCTAssertEqual(controller.lastError, .lockout)

        // 3. Passcode fallback succeeds -> clears lock, privacy shield, and error.
        let fallbackOutcome = await controller.unlock(reason: "Unlock LingerX", allowDevicePasscode: true)
        XCTAssertEqual(fallbackOutcome, .succeeded)
        XCTAssertFalse(controller.isLocked)
        XCTAssertFalse(controller.isPrivacyShieldVisible)
        XCTAssertNil(controller.lastError)

        // 4. Device passcode removed -> unlock fails with .passcodeNotSet; recovery disables lock cleanly.
        controller.lockNow()
        auth.setAvailability(.unavailable)
        let unavailableOutcome = await controller.unlock(reason: "Unlock LingerX")
        XCTAssertEqual(unavailableOutcome, .failed(.passcodeNotSet))
        XCTAssertTrue(controller.isLocked)

        controller.recoverByDisablingLock()
        XCTAssertFalse(controller.isEnabled)
        XCTAssertFalse(controller.isLocked)
        XCTAssertFalse(controller.isPrivacyShieldVisible)
    }

    func testScenePhasePrivacyShieldAndTimeoutPolicies() {
        var fakeMonotonicSeconds: TimeInterval = 1_000.0
        let auth = MockBiometricAuthenticator()
        let storage = InMemoryKeyValueStorage()
        let controller = AppLockController(
            authenticator: auth,
            storage: storage,
            monotonicNow: { fakeMonotonicSeconds },
            initiallyEnabled: true,
            initiallyLocked: false
        )

        // 1. 1-minute timeout: inactive engages privacy shield immediately.
        controller.timeout = .oneMinute
        XCTAssertFalse(controller.handleScenePhase(.inactive))
        XCTAssertTrue(controller.isPrivacyShieldVisible)
        XCTAssertFalse(controller.isLocked)

        // Backgrounded for 30s (< 60s) -> returning to active hides privacy shield without locking.
        XCTAssertFalse(controller.handleScenePhase(.background))
        fakeMonotonicSeconds += 30
        XCTAssertFalse(controller.handleScenePhase(.active))
        XCTAssertFalse(controller.isLocked)
        XCTAssertFalse(controller.isPrivacyShieldVisible)

        // Backgrounded for 65s (>= 60s) -> locks and requests foreground auto-unlock.
        XCTAssertFalse(controller.handleScenePhase(.background))
        fakeMonotonicSeconds += 65
        XCTAssertTrue(controller.handleScenePhase(.active))
        XCTAssertTrue(controller.isLocked)
        XCTAssertTrue(controller.isPrivacyShieldVisible)

        // 2. Negative elapsed (simulated clock rollback / anomaly) fails closed and locks.
        controller.recoverByDisablingLock()
        controller.isEnabled = true
        controller.timeout = .fifteenMinutes
        XCTAssertFalse(controller.handleScenePhase(.background))
        fakeMonotonicSeconds -= 120
        XCTAssertTrue(controller.enforceTimeoutIfNeeded())
        XCTAssertTrue(controller.isLocked)
        XCTAssertTrue(controller.isPrivacyShieldVisible)
        XCTAssertTrue(controller.handleScenePhase(.active))
        XCTAssertTrue(controller.isLocked)

        // 3. Immediate timeout locks as soon as app enters background.
        controller.recoverByDisablingLock()
        controller.isEnabled = true
        controller.timeout = .immediate
        XCTAssertFalse(controller.handleScenePhase(.background))
        XCTAssertTrue(controller.isLocked)
        XCTAssertTrue(controller.handleScenePhase(.active))
    }

    func testKeychainSecretStoreRoundTripPrefixDeleteAndNeverWritesUserDefaults() throws {
        let uniqueService = "dev.oldwinter.lingerx.ios.tests.\(UUID().uuidString)"
        let keychain = KeychainSecretStore(service: uniqueService)
        defer { try? keychain.clearAll() }

        let tokenKey = "host_token_secret_\(UUID().uuidString)"
        let tokenBytes = Data("lmc_super_secret_token_value".utf8)
        try keychain.set(key: tokenKey, value: tokenBytes)
        try keychain.set(key: "draft.h.a.room1", value: Data("secret draft A".utf8))
        try keychain.set(key: "draft.h.b.room1", value: Data("secret draft B".utf8))

        XCTAssertEqual(try keychain.get(key: tokenKey), tokenBytes)
        // Sensitive credentials must NEVER be mirrored into plain UserDefaults.
        XCTAssertNil(UserDefaults.standard.object(forKey: tokenKey))

        try keychain.deleteByPrefix("draft.h.a.")
        XCTAssertNil(try keychain.get(key: "draft.h.a.room1"))
        XCTAssertEqual(try keychain.get(key: "draft.h.b.room1"), Data("secret draft B".utf8))

        try keychain.clearAll()
        XCTAssertNil(try keychain.get(key: tokenKey))
        XCTAssertNil(try keychain.get(key: "draft.h.b.room1"))
    }

    func testAppStoreLockGatesIncomingPairLinkUntilBiometricUnlock() async {
        let mockBridge = MockCoreBridge()
        let mockAuth = MockBiometricAuthenticator(outcomes: [.succeeded])
        let store = LingerAppStore(
            bridge: mockBridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: mockAuth,
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: true)
        await store.triggerLockNow()
        await store.refreshAllScopes()
        XCTAssertTrue(store.lockController.isLocked, "triggerLockNow must persist biometricLock=true so core snapshots do not silently unlock")
        XCTAssertTrue(store.core.prefs.biometricLock)

        let sampleKey = PairUriPreviewParser.base64UrlEncode(Data((0 ..< 32).map { UInt8(0xB0 + $0) }))
        let json = #"{"v":1,"name":"Locked Test Mac","host_key":"\#(sampleKey)","invite":"inv_123","relays":[{"id":"r1","url":"wss://relay.lingerx.cloud/ws"}]}"#
        let uri = "lingerx://pair?d=\(PairUriPreviewParser.base64UrlEncode(Data(json.utf8)))"

        // Deep link arriving while locked must stay stashed and never show confirmation or pair.
        store.handleIncomingDeepLink(uri)
        XCTAssertNil(store.pendingPairConfirmation)
        XCTAssertEqual(store.deepLinkGate.stashedDeepLink, uri)

        // Biometric unlock releases the link into explicit confirmation (still not paired until confirmed).
        let outcome = await store.attemptBiometricUnlock(allowPasscodeFallback: true)
        XCTAssertEqual(outcome, .succeeded)
        XCTAssertFalse(store.lockController.isLocked)
        XCTAssertEqual(store.pendingPairConfirmation?.hostName, "Locked Test Mac")
        XCTAssertEqual(store.pendingPairConfirmation?.mode, .relay)

        // Explicit confirmation dispatches pair.withRelayUri and stages 6-digit relay verification code.
        await store.confirmPendingPair()
        XCTAssertNil(store.pendingPairConfirmation)
        XCTAssertEqual(store.core.relayPendingCode, "886200")
    }
}
