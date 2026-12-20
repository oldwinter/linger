import LingerEdgeBridge
import LingerPocketHandoff
import XCTest

final class NativeExtensionsWiringTests: XCTestCase {
    func testLingerPocketHandoffContractLinksAndValidates() {
        let handle = PocketHandoffHandle(
            hostId: "host_studio_mac",
            roomId: "room_acme",
            eventId: "evt_1",
            decisionId: "dec_tests"
        )
        let state = PocketHandoffContentState(
            activeCount: 1,
            primaryAgentLabel: "Scout",
            primaryAvatarKey: "note_18",
            state: .needsYou,
            progressCurrent: 2,
            progressTotal: 3,
            needsYouCount: 1,
            riskTier: .high,
            handle: handle
        )
        XCTAssertTrue(state.isActiveForHandoff)
        XCTAssertLessThanOrEqual(state.compactPrimaryLine().count, 18)
        XCTAssertTrue(state.riskTier.requiresFullDiffReview)
        XCTAssertFalse(state.riskTier.allowsInlineLockScreenApproval)
        XCTAssertEqual(state.deepLinkURL().scheme, "lingerx")
        XCTAssertEqual(state.deepLinkURL().host, "approval")

        let hex = String(repeating: "a", count: 64)
        XCTAssertEqual(LiveActivityCoordinator.normalizeCanonicalToken(hex), "apns-la:\(hex)")
    }

    func testLingerEdgeBridgeThermalGuardrailLinks() {
        let guardrail = SystemThermalGuardrail(maxMemoryLimitMB: 1024)
        let snapshot = guardrail.currentSnapshot()
        XCTAssertFalse(snapshot.thermalState.rawValue.isEmpty)
        XCTAssertGreaterThan(snapshot.memoryLimitMB, 0)
        XCTAssertLessThanOrEqual(snapshot.memoryLimitMB, 1024)
    }
}
