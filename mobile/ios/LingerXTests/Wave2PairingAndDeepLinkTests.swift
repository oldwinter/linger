import CryptoKit
import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import XCTest

final class Wave2PairingAndDeepLinkTests: XCTestCase {
    private let sampleDigestBytes = Data((1 ... 32).map { UInt8($0) })
    private lazy var sampleFp: String = PairUriPreviewParser.base64UrlEncode(sampleDigestBytes)
    private let sampleFpShort = "0102-0304-0506-0708"

    private let sampleHostKeyBytes = Data((0 ..< 32).map { UInt8(0xA0 + $0) })
    private lazy var sampleHostKey: String = PairUriPreviewParser.base64UrlEncode(sampleHostKeyBytes)
    private lazy var sampleHostKeyShort: String = PairUriPreviewParser.formatGroupedHex(
        Data(SHA256.hash(data: sampleHostKeyBytes))
    )

    private func lanPairUri(
        host: String = "192.168.1.42",
        port: Int = 48210,
        name: String = "Studio+Mac",
        extraQuery: String = ""
    ) -> String {
        var s = "lingerx://pair?v=1&host=\(host)&port=\(port)&tls=1&fp=\(sampleFp)&code=pair_secret_123&name=\(name)"
        if !extraQuery.isEmpty { s += "&\(extraQuery)" }
        return s
    }

    private func relayPairJson(
        name: String = "Home Mac Mini",
        relayUrl: String = "wss://relay.linger.example/ws",
        lanUrl: String = "wss://192.168.1.55:48211/ws"
    ) -> String {
        """
        {
          "v": 1,
          "name": "\(name)",
          "host_key": "\(sampleHostKey)",
          "invite": "inv_token_abc123",
          "relays": [{"id": "r1", "url": "\(relayUrl)", "label": "Primary"}],
          "lan": ["\(lanUrl)"]
        }
        """
    }

    private func relayPairUri(
        name: String = "Home Mac Mini",
        relayUrl: String = "wss://relay.linger.example/ws",
        lanUrl: String = "wss://192.168.1.55:48211/ws"
    ) -> String {
        let encoded = PairUriPreviewParser.base64UrlEncode(Data(relayPairJson(name: name, relayUrl: relayUrl, lanUrl: lanUrl).utf8))
        return "lingerx://pair?d=\(encoded)"
    }

    func testPairUriPreviewParserParsesCompanionRelayRawJsonDirectTailscaleAndPlainHttp() throws {
        // 1. Companion LAN + Tailscale secondary
        let lan = try XCTUnwrap(PairUriPreviewParser.parse(lanPairUri(extraQuery: "ts=100.64.1.8")))
        XCTAssertEqual(lan.hostName, "Studio Mac")
        XCTAssertEqual(lan.targetAddress, "https://192.168.1.42:48210")
        XCTAssertEqual(lan.secondaryEndpoint, "https://100.64.1.8:48210")
        XCTAssertEqual(lan.mode, .lan)
        XCTAssertEqual(lan.identityKind, .tlsFingerprint)
        XCTAssertEqual(lan.identitySummary, sampleFpShort)
        XCTAssertFalse(lan.isRelayUri)
        XCTAssertTrue(lan.tlsEnabled)

        // 2. Relay base64url URI
        let relay = try XCTUnwrap(PairUriPreviewParser.parse(relayPairUri()))
        XCTAssertTrue(relay.isRelayUri)
        XCTAssertEqual(relay.hostName, "Home Mac Mini")
        XCTAssertEqual(relay.mode, .relay)
        XCTAssertEqual(relay.targetAddress, "wss://relay.linger.example/ws")
        XCTAssertEqual(relay.secondaryEndpoint, "wss://192.168.1.55:48211/ws")
        XCTAssertEqual(relay.identityKind, .relayHostKey)
        XCTAssertEqual(relay.identitySummary, sampleHostKeyShort)

        // 3. Raw QR Relay JSON pasted into manual connect
        let classifiedJson = PairUriPreviewParser.classifyManualInput(relayPairJson())
        if case let .relayUri(wrappedUri, preview) = classifiedJson {
            XCTAssertTrue(wrappedUri.hasPrefix("lingerx://pair?d="))
            XCTAssertEqual(preview.hostName, "Home Mac Mini")
            XCTAssertEqual(preview.identitySummary, sampleHostKeyShort)
        } else {
            XCTFail("Expected raw QR JSON to classify as .relayUri, got \(classifiedJson)")
        }

        // 4. Direct + hybrid fp & host_key
        let direct = try XCTUnwrap(PairUriPreviewParser.parse(lanPairUri(host: "gateway.example.com", extraQuery: "host_key=\(sampleHostKey)")))
        XCTAssertEqual(direct.mode, .direct)
        XCTAssertEqual(direct.identityKind, .tlsFingerprint)
        XCTAssertEqual(direct.identitySummary, sampleFpShort)
        XCTAssertEqual(direct.secondaryIdentitySummary, sampleHostKeyShort)

        // 5. Tailscale domain & CGNAT
        let tsDomain = try XCTUnwrap(PairUriPreviewParser.parse(lanPairUri(host: "studio.tail99.ts.net")))
        XCTAssertEqual(tsDomain.mode, .tailscale)

        // 6. Plain HTTP with & without host key
        let plainWithHk = try XCTUnwrap(PairUriPreviewParser.parse("linger://pair?v=1&host=192.168.1.20&port=48210&tls=0&code=abc123&hk=\(sampleHostKey)"))
        XCTAssertFalse(plainWithHk.tlsEnabled)
        XCTAssertEqual(plainWithHk.mode, .lan)
        XCTAssertEqual(plainWithHk.identityKind, .relayHostKey)
        XCTAssertEqual(plainWithHk.identitySummary, sampleHostKeyShort)

        let plainNoKey = try XCTUnwrap(PairUriPreviewParser.parse("lingerx://pair?v=1&host=10.0.0.5&port=48210&tls=0&code=abc123"))
        XCTAssertFalse(plainNoKey.tlsEnabled)
        XCTAssertEqual(plainNoKey.identityKind, .none)
        XCTAssertEqual(plainNoKey.identitySummary, "")
    }

    func testPairUriPreviewParserRejectsMalformedAndInjectedInputs() {
        let badInputs: [String] = [
            "",
            "   ",
            "lingerx://pair",
            "lingerx://pair?",
            "lingerx://pair?foo=bar",
            "lingerx://pair/extra?v=1&host=192.168.1.2&tls=0&code=abc",
            "lingerx://user@pair?v=1&host=192.168.1.2&tls=0&code=abc",
            "lingerx://pair?v=2&host=192.168.1.2&tls=0&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&tls=1&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&tls=1&fp=too-short&code=abc",
            "lingerx://pair?v=1&host=evil.com/path&tls=0&code=abc",
            "lingerx://pair?v=1&host=-bad.example&tls=0&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&port=70000&tls=0&code=abc",
            "lingerx://pair?v=1&host=192.168.1.2&tls=0&code=abc#fragment",
            "lingerx://pair?v=1&host=192.168.1.2&tls=0&code=abc&code=dup",
            "lingerx://pair?v=1&host=192.168.1.2&tls=0&code=abc&name=bad\u{202E}name",
            "lingerx://pair?d=not-valid-base64!!!",
            "lingerx://pair?d=" + PairUriPreviewParser.base64UrlEncode(Data(#"{"v":1,"host_key":"bad","invite":"ok","relay":"wss://r.example"}"#.utf8)),
            "lingerx://pair?d=" + PairUriPreviewParser.base64UrlEncode(Data(#"{"v":1,"host_key":"\#(sampleHostKey)","invite":"ok"}"#.utf8)),
            "https://evil.example/pair?v=1&host=192.168.1.2&tls=0&code=abc",
        ]
        for bad in badInputs {
            XCTAssertNil(PairUriPreviewParser.parse(bad), "Expected parser to reject: \(bad)")
        }

        // Path traversal rejection on non-pair deep links
        XCTAssertFalse(PairUriPreviewParser.isAcceptableDeepLink("lingerx://room/../secret"))
        XCTAssertFalse(PairUriPreviewParser.isAcceptableDeepLink("lingerx://room/a%2fb"))
        XCTAssertFalse(PairUriPreviewParser.isAcceptableDeepLink("lingerx://room/a/b"))
        XCTAssertTrue(PairUriPreviewParser.isAcceptableDeepLink("lingerx://room/room_acme"))
        XCTAssertTrue(PairUriPreviewParser.isAcceptableDeepLink("lingerx://approvals"))
    }

    func testDeepLinkSecurityGateEnforcesBiometricLockAndExplicitConfirmation() {
        var gate = DeepLinkSecurityGate()
        let pairUri = lanPairUri(host: "100.64.2.9", name: "Tailscale+Mac")

        // 1. Locked state stashes valid link and ignores malformed overwrite.
        XCTAssertEqual(gate.offer(rawUri: "lingerx://room/room_first", coreReady: true, biometricLocked: true), .stashed)
        XCTAssertEqual(gate.stashedDeepLink, "lingerx://room/room_first")

        XCTAssertEqual(gate.offer(rawUri: "lingerx://pair?v=1&host=evil.com/bad&tls=1&code=x", coreReady: true, biometricLocked: true), .ignored)
        XCTAssertEqual(gate.stashedDeepLink, "lingerx://room/room_first")

        XCTAssertEqual(gate.offer(rawUri: pairUri, coreReady: true, biometricLocked: true), .stashed)
        XCTAssertEqual(gate.stashedDeepLink, pairUri)
        XCTAssertNil(gate.pendingPairConfirmation)

        // Confirm while locked must fail closed.
        XCTAssertNil(gate.confirmPendingPair(biometricLocked: true))

        // 2. Unlocking releases stashed link ONLY into pending confirmation.
        let decision = gate.flushIfReady(coreReady: true, biometricLocked: false)
        if case .stagePairConfirmation(let preview) = decision {
            XCTAssertEqual(preview.hostName, "Tailscale Mac")
            XCTAssertEqual(preview.mode, .tailscale)
            XCTAssertEqual(preview.targetAddress, "https://100.64.2.9:48210")
        } else {
            XCTFail("Expected .stagePairConfirmation, got \(decision)")
        }
        XCTAssertNil(gate.stashedDeepLink)
        XCTAssertNotNil(gate.pendingPairConfirmation)

        // 3. Cancel clears pending state and never resurfaces on subsequent flush.
        gate.cancelPendingPair()
        XCTAssertNil(gate.pendingPairConfirmation)
        XCTAssertEqual(gate.flushIfReady(coreReady: true, biometricLocked: false), .ignored)

        // 4. Re-offer unlocked -> explicit confirm returns preview once then clears.
        _ = gate.offer(rawUri: pairUri, coreReady: true, biometricLocked: false)
        let confirmed = gate.confirmPendingPair(biometricLocked: false)
        XCTAssertEqual(confirmed?.rawUri, pairUri)
        XCTAssertNil(gate.confirmPendingPair(biometricLocked: false))
    }

    func testErrorSanitizerFormattingQrCooldownAndBonjourTxtParser() throws {
        XCTAssertEqual(CoreErrorSanitizer.sanitize("api 401 INVALID_CODE: pairing code expired"), "pairing code expired")
        XCTAssertEqual(CoreErrorSanitizer.sanitize("corebridge: Details: discovery: invalid URI"), "invalid URI")
        XCTAssertNil(CoreErrorSanitizer.sanitize("   "))

        // Friendly error messages must never expose dev jargon in either EN or zh-Hans.
        for lang in [AppLanguagePreference.en, .zhHans] {
            for (code, raw) in [
                ("TIMEOUT", "context deadline exceeded"),
                ("INVALID_CODE", "api 401 INVALID_CODE: expired"),
                ("PAIRING_CLOSED", "pairing window closed"),
                ("FINGERPRINT_MISMATCH", "spki fingerprint mismatch"),
                ("ACTION_FAILED", "dial tcp: connection refused"),
                ("ACTION_FAILED", "daemon git worktree project error"),
            ] {
                let msg = CoreErrorSanitizer.friendlyPairingMessage(code: code, rawMessage: raw, language: lang)
                XCTAssertFalse(msg.isEmpty)
                XCTAssertFalse(CoreErrorSanitizer.containsForbiddenUserJargon(msg), "Leaked dev jargon in: \(msg)")
            }
        }

        XCTAssertEqual(normalizePinHostUrl("192.168.1.42:48210/"), "https://192.168.1.42:48210")
        XCTAssertEqual(normalizePinHostUrl("http://10.0.0.2:48210/"), "http://10.0.0.2:48210")
        XCTAssertEqual(formatRelayConfirmationCode("886200"), "886 200")

        // QR duplicate cooldown
        let cooldown = QrScanCooldown(minFrameIntervalMs: 350, duplicatePayloadCooldownMs: 3000)
        XCTAssertTrue(cooldown.shouldEmitPayload("lingerx://pair?d=abc", nowMs: 1000))
        XCTAssertFalse(cooldown.shouldEmitPayload("lingerx://pair?d=abc", nowMs: 2500))
        XCTAssertTrue(cooldown.shouldEmitPayload("lingerx://pair?d=abc", nowMs: 4100))
        XCTAssertTrue(cooldown.shouldEmitPayload("lingerx://pair?d=xyz", nowMs: 4200))

        // Bonjour TXT record parsing (valid & invalid SPKI fingerprint)
        let discovered = try XCTUnwrap(BonjourTXTRecordParser.parseDiscoveredHost(
            instanceName: "Studio Mac._linger._tcp.local.",
            resolvedHost: "192.168.1.42",
            port: 48210,
            txtRecords: [
                "v": "1",
                "host_id": "host_studio_1",
                "name": "Studio Mac",
                "tls": "1",
                "fp": sampleFp,
                "pair": "1",
            ]
        ))
        XCTAssertEqual(discovered.hostId, "host_studio_1")
        XCTAssertEqual(discovered.baseUrl, "https://192.168.1.42:48210")
        XCTAssertTrue(discovered.tls)
        XCTAssertTrue(discovered.pairingOpen)

        // Invalid SPKI fp on tls=1 must fail closed.
        XCTAssertNil(BonjourTXTRecordParser.parseDiscoveredHost(
            instanceName: "Bad._linger._tcp.local.",
            resolvedHost: "192.168.1.43",
            port: 48210,
            txtRecords: ["tls": "1", "fp": "not-a-valid-43-char-fp"]
        ))
    }

    func testRelayQrScanGateAndMultiSnapshotApprovalTransition() {
        XCTAssertTrue(shouldScanQrFrames(isOnConnectRoute: true, isBusy: false, relayPendingCode: "", hasActiveSheet: false))
        XCTAssertFalse(shouldScanQrFrames(isOnConnectRoute: true, isBusy: false, relayPendingCode: "482915", hasActiveSheet: false))
        XCTAssertFalse(shouldScanQrFrames(isOnConnectRoute: true, isBusy: true, relayPendingCode: "", hasActiveSheet: false))
        XCTAssertFalse(shouldScanQrFrames(isOnConnectRoute: true, isBusy: false, relayPendingCode: "", hasActiveSheet: true))

        // Atomic approval
        let atomic = resolveRelayApprovalTransition(
            isOnConnectRoute: true,
            wasAwaitingRelayApproval: true,
            previousRelayPendingCode: "482915",
            incomingRelayPendingCode: "",
            incomingPhase: "connected",
            incomingDemoMode: false
        )
        XCTAssertTrue(atomic.shouldEnterWorkspace)
        XCTAssertFalse(atomic.awaitingRelayApproval)

        // Multi-snapshot approval: code clears during connecting, then connected arrives
        let mid = resolveRelayApprovalTransition(
            isOnConnectRoute: true,
            wasAwaitingRelayApproval: true,
            previousRelayPendingCode: "482915",
            incomingRelayPendingCode: "",
            incomingPhase: "connecting",
            incomingDemoMode: false
        )
        XCTAssertFalse(mid.shouldEnterWorkspace)
        XCTAssertTrue(mid.awaitingRelayApproval)

        let done = resolveRelayApprovalTransition(
            isOnConnectRoute: true,
            wasAwaitingRelayApproval: mid.awaitingRelayApproval,
            previousRelayPendingCode: "",
            incomingRelayPendingCode: "",
            incomingPhase: "connected",
            incomingDemoMode: false
        )
        XCTAssertTrue(done.shouldEnterWorkspace)
        XCTAssertFalse(done.awaitingRelayApproval)

        // Rejection / expiry clears awaiting state without entering workspace
        let expired = resolveRelayApprovalTransition(
            isOnConnectRoute: true,
            wasAwaitingRelayApproval: true,
            previousRelayPendingCode: "482915",
            incomingRelayPendingCode: "",
            incomingPhase: "disconnected",
            incomingDemoMode: false
        )
        XCTAssertFalse(expired.shouldEnterWorkspace)
        XCTAssertFalse(expired.awaitingRelayApproval)
    }
}
