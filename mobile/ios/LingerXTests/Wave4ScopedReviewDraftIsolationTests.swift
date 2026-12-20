import Foundation
import LingerCoreBridge
import LingerDomain
import XCTest

@MainActor
final class Wave4ScopedReviewDraftIsolationTests: XCTestCase {
    private final class CountingSecretStore: SecretStore, @unchecked Sendable {
        var writeCount = 0
        private var dict: [String: Data] = [:]

        func get(key: String) throws -> Data? { dict[key] }
        func set(key: String, value: Data) throws {
            writeCount += 1
            dict[key] = value
        }
        func delete(key: String) throws { dict.removeValue(forKey: key) }
        func deleteByPrefix(_ prefix: String) throws { dict = dict.filter { !$0.key.hasPrefix(prefix) } }
        func clearAll() throws { dict.removeAll() }
    }

    func testReviewDraftPreservedAcrossAppearanceAndRoundTripButClearedAcrossHostAccountLockAndMutation() {
        let secrets = CountingSecretStore()
        let draftsStore = ScopedDraftsStore(secretStore: secrets, debounceMs: 0)
        let coordinator = AccountIsolationCoordinator(scopedDrafts: draftsStore)

        let scopeA = WorkIdentityScopeKey(
            hostId: "host_studio",
            accountId: "acc_alex",
            tenantId: "ten_studio",
            actorId: "act_alex",
            demoMode: false,
            nativeCoreActive: true
        )
        coordinator.reconcile(with: scopeA, biometricLocked: false)

        let keyA = DecisionReviewDraftKey(
            deviceId: "dev_iphone_1",
            scope: scopeA,
            roomId: "room_weekly",
            decisionId: "dec_weekly",
            version: 1,
            digest: "sha256:" + String(repeating: "a", count: 64)
        )
        let edited = DecisionReviewDraft(
            isEditing: true,
            isArmedForConfirmation: false,
            revisedBody: "Updated Chinese/English weekly report body",
            revisedTo: ["exec@linger.dev", "lead@linger.dev"],
            revisedCc: ["ops@linger.dev"],
            revisedBcc: ["archive@linger.dev"]
        )
        draftsStore.saveReviewDraft(edited, for: keyA)

        // 1. Appearance toggle / page round-trip on same scope preserves exact edited draft in memory
        XCTAssertEqual(draftsStore.reviewDraft(for: keyA), edited)
        // Must NEVER be persisted into SecretStore / restoration storage
        XCTAssertEqual(secrets.writeCount, 0, "Outbound review draft text must stay strictly in memory")

        // 2. Version, digest, room, or device mismatch returns nil (zero cross-version leakage)
        let nextVersionKey = DecisionReviewDraftKey(deviceId: "dev_iphone_1", scope: scopeA, roomId: "room_weekly", decisionId: "dec_weekly", version: 2, digest: keyA.digest)
        let changedDigestKey = DecisionReviewDraftKey(deviceId: "dev_iphone_1", scope: scopeA, roomId: "room_weekly", decisionId: "dec_weekly", version: 1, digest: "sha256:" + String(repeating: "b", count: 64))
        let otherRoomKey = DecisionReviewDraftKey(deviceId: "dev_iphone_1", scope: scopeA, roomId: "room_other", decisionId: "dec_weekly", version: 1, digest: keyA.digest)
        let otherDeviceKey = DecisionReviewDraftKey(deviceId: "dev_ipad_2", scope: scopeA, roomId: "room_weekly", decisionId: "dec_weekly", version: 1, digest: keyA.digest)
        XCTAssertNil(draftsStore.reviewDraft(for: nextVersionKey))
        XCTAssertNil(draftsStore.reviewDraft(for: changedDigestKey))
        XCTAssertNil(draftsStore.reviewDraft(for: otherRoomKey))
        XCTAssertNil(draftsStore.reviewDraft(for: otherDeviceKey))

        // 3. Biometric lock wipes in-memory review draft
        coordinator.reconcile(with: scopeA, biometricLocked: true)
        XCTAssertNil(draftsStore.reviewDraft(for: keyA))

        // 4. Switching computer atomically clears review drafts (zero cross-host reuse)
        coordinator.reconcile(with: scopeA, biometricLocked: false)
        draftsStore.saveReviewDraft(edited, for: keyA)
        XCTAssertNotNil(draftsStore.reviewDraft(for: keyA))

        let scopeB = WorkIdentityScopeKey(
            hostId: "host_office",
            accountId: "acc_alex",
            tenantId: "ten_studio",
            actorId: "act_alex",
            demoMode: false,
            nativeCoreActive: true
        )
        let purged = coordinator.reconcile(with: scopeB, biometricLocked: false)
        XCTAssertTrue(purged)
        XCTAssertNil(draftsStore.reviewDraft(for: keyA))
        XCTAssertEqual(draftsStore.cachedReviewDraftCount, 0)

        // 5. Switching account on same computer atomically clears review drafts
        let keyB = DecisionReviewDraftKey(deviceId: "dev_iphone_1", scope: scopeB, roomId: "room_weekly", decisionId: "dec_weekly", version: 1, digest: keyA.digest)
        draftsStore.saveReviewDraft(edited, for: keyB)
        XCTAssertNotNil(draftsStore.reviewDraft(for: keyB))

        let scopeOtherAccount = WorkIdentityScopeKey(
            hostId: "host_office",
            accountId: "acc_work",
            tenantId: "ten_acme",
            actorId: "act_work",
            demoMode: false,
            nativeCoreActive: true
        )
        XCTAssertTrue(coordinator.reconcile(with: scopeOtherAccount, biometricLocked: false))
        XCTAssertNil(draftsStore.reviewDraft(for: keyB))
        XCTAssertEqual(draftsStore.cachedReviewDraftCount, 0)
    }
}
