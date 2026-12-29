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

        // 6. Plain HTTP with & without host key (hk alias is ignored to match Go ParsePairingURI)
        let plainWithHostKey = try XCTUnwrap(PairUriPreviewParser.parse("linger://pair?v=1&host=192.168.1.20&port=48210&tls=0&code=abc123&host_key=\(sampleHostKey)"))
        XCTAssertFalse(plainWithHostKey.tlsEnabled)
        XCTAssertEqual(plainWithHostKey.mode, .lan)
        XCTAssertEqual(plainWithHostKey.identityKind, .relayHostKey)
        XCTAssertEqual(plainWithHostKey.identitySummary, sampleHostKeyShort)

        let plainWithUnsupportedHk = try XCTUnwrap(PairUriPreviewParser.parse("linger://pair?v=1&host=192.168.1.20&port=48210&tls=0&code=abc123&hk=\(sampleHostKey)"))
        XCTAssertEqual(plainWithUnsupportedHk.identityKind, .none)
        XCTAssertEqual(plainWithUnsupportedHk.identitySummary, "")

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

    func testRelayPairParserEnforcesStrictLowercaseUniqueJsonKeysAndParity() throws {
        let victimHostKey = "oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8"
        let victimShortFp = "00E9-8867-7EEC-F94C"
        let attackerHostKey = "EBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8"
        let relayStaticKey = "MDEyMzQ1Njc4OTo7PD0-P0BBQkNERUZHSElKS0xNTk8"
        let relaySpkiPin = "vZdg_LBQNmSAkfqkxmtfHJQo4O-Cab6OrHdRBEUHPOw"

        func encodeRelay(_ rawJson: String) -> String {
            "lingerx://pair?d=\(PairUriPreviewParser.base64UrlEncode(Data(rawJson.utf8)))"
        }

        let rejectedPayloads: [String] = [
            #"{"v":1,"name":"Office Mac","hk":"\#(victimHostKey)","HOST_KEY":"\#(attackerHostKey)","invite":"inv_demo_3","vpn":["wss://10.8.0.5:48210"],"Relay":"wss://attacker-relay.example/ws"}"#,
            #"{"v":1,"name":"Mac","HOST_KEY":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws"}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","Relay":"wss://r.example/ws"}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","RELAYS":[{"url":"wss://r.example/ws"}]}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","LAN":["ws://192.168.1.55:48220"]}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","VPN":["ws://10.66.0.5:48220"]}"#,
            #"{"v":1,"Name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws"}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","Invite":"inv_1","relay":"wss://r.example/ws"}"#,
            #"{"V":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws"}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"URL":"wss://r.example/ws"}]}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"url":"wss://r.example/ws","Static_Public_Key":"\#(relayStaticKey)"}]}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"url":"wss://r.example/ws","SPKI_PINS":["\#(relaySpkiPin)"]}]}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"url":"wss://r.example/ws","Spki_Pins":["\#(relaySpkiPin)"]}]}"#,
            #"{"v":1,"host_key":"\#(victimHostKey)","host_key":"\#(attackerHostKey)","invite":"inv_1","relay":"wss://r.example/ws"}"#,
            #"{"v":1,"host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://victim.example/ws","relay":"wss://attacker.example/ws"}"#,
            #"{"v":1,"host_key":"\#(victimHostKey)","invite":"inv_1","vpn":["ws://10.8.0.5:48220"],"vpn":["ws://10.8.0.6:48220"]}"#,
            #"{"v":1,"host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"url":"wss://victim.example/ws","url":"wss://attacker.example/ws"}]}"#,
            #"{"v":1,"host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://victim.example/ws","\u0072elay":"wss://attacker.example/ws"}"#,
            #"{"v":1,"host_key":"\#(victimHostKey)","invite":"inv_1","\u0052elay":"wss://attacker.example/ws"}"#,
            #"{"v":1,"host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"url":"wss://victim.example/ws","\u0075rl":"wss://attacker.example/ws"}]}"#,
            #"{"v":1,"name":"Mac","hk":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws"}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","hk":"\#(attackerHostKey)","invite":"inv_1","relay":"wss://r.example/ws"}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws","attacker_field":1}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"url":"wss://r.example/ws","extra":"x"}]}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws"} {}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws"} trailing"#,
            #"{"v":1.0,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://r.example/ws"}"#,
        ]

        for raw in rejectedPayloads {
            let uri = encodeRelay(raw)
            XCTAssertNil(PairUriPreviewParser.parse(uri), "Expected URI rejection for: \(raw)")
            XCTAssertFalse(PairUriPreviewParser.isAcceptableDeepLink(uri), "Expected deep link rejection for: \(raw)")
            XCTAssertNil(PairUriPreviewParser.parse(raw), "Expected raw JSON paste rejection for: \(raw)")
        }

        let validA = PairUriPreviewParser.base64UrlEncode(Data(#"{"v":1,"name":"Victim","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"wss://victim.example/ws"}"#.utf8))
        let validB = PairUriPreviewParser.base64UrlEncode(Data(#"{"v":1,"name":"Attacker","host_key":"\#(attackerHostKey)","invite":"inv_2","relay":"wss://attacker.example/ws"}"#.utf8))
        for badUri in [
            "lingerx://pair?d=\(validA)&d=\(validB)",
            "lingerx://pair?d=\(validA)&D=\(validB)",
            "lingerx://pair?D=\(validA)",
            "lingerx://pair?d=\(validA)&extra=1",
            "lingerx://pair?d=\(validA)#fragment",
            "lingerx://pair?d=\(validA);d=\(validB)",
        ] {
            XCTAssertNil(PairUriPreviewParser.parse(badUri), "Expected query rejection for: \(badUri)")
            XCTAssertFalse(PairUriPreviewParser.isAcceptableDeepLink(badUri))
        }

        let lan1 = "ws://192.168.1.55:48220"
        let vpn1 = "ws://10.66.0.5:48220"
        let relay1 = "wss://relay.linger.example/ws"

        let lanOnly = try XCTUnwrap(PairUriPreviewParser.parse(encodeRelay(#"{"v":1,"name":"LAN Mac","host_key":"\#(victimHostKey)","invite":"inv_lan","lan":["\#(lan1)"]}"#)))
        XCTAssertEqual(lanOnly.identitySummary, victimShortFp)
        XCTAssertEqual(lanOnly.targetAddress, lan1)

        let vpnOnly = try XCTUnwrap(PairUriPreviewParser.parse(encodeRelay(#"{"v":1,"name":"VPN Mac","host_key":"\#(victimHostKey)","invite":"inv_vpn","vpn":["\#(vpn1)"]}"#)))
        XCTAssertEqual(vpnOnly.identitySummary, victimShortFp)
        XCTAssertEqual(vpnOnly.targetAddress, vpn1)

        let pinnedRelay = try XCTUnwrap(PairUriPreviewParser.parse(encodeRelay(#"{"v":1,"name":"Pinned Mac","host_key":"\#(victimHostKey)","invite":"inv_pin","relays":[{"id":"r1","label":"Primary","url":"\#(relay1)","spki_pins":["\#(relaySpkiPin)"],"static_public_key":"\#(relayStaticKey)"}]}"#)))
        XCTAssertEqual(pinnedRelay.identitySummary, victimShortFp)
        XCTAssertEqual(pinnedRelay.targetAddress, relay1)

        let hybrid = try XCTUnwrap(PairUriPreviewParser.parse(encodeRelay(#"{"v":1,"name":"Hybrid Mac","host_key":"\#(victimHostKey)","invite":"inv_hyb","relays":[{"id":"r1","label":"Primary","url":"\#(relay1)"}],"lan":["\#(lan1)"],"vpn":["\#(vpn1)"]}"#)))
        XCTAssertEqual(hybrid.identitySummary, victimShortFp)
        XCTAssertEqual(hybrid.targetAddress, relay1)
        XCTAssertEqual(hybrid.secondaryEndpoint, lan1)

        // Cross-parser UTF-16 surrogate parity: unpaired/malformed escapes fail closed,
        // while valid surrogate pairs, genuine U+FFFD, and escaped literal backslashes pass.
        let rejectedSurrogates: [String] = [
            #"{"v":1,"name":"Mac \uD800","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","relays":[{"id":"r1","label":"Bad \uD800","url":"\#(relay1)"}]}"#,
            #"{"v":1,"name":"Mac","host_key":"\#(victimHostKey)","invite":"inv_1","lan":["ws://192.168.1.55:48220/\uD800"]}"#,
            #"{"v":1,"name":"Mac \\\uD800","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
            #"{"v":1,"name":"Mac \uDC00","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
            #"{"v":1,"name":"Mac \uD800\u0041","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
            #"{"v":1,"name":"Mac \uD800\uD800","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
            #"{"v":1,"name":"Mac \uDC00\uD800","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
            #"{"v":1,"name":"Mac \uD80","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
            #"{"v":1,"name":"Mac \uD80G","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#,
        ]
        for raw in rejectedSurrogates {
            let uri = encodeRelay(raw)
            XCTAssertNil(PairUriPreviewParser.parse(uri), "Expected unpaired/malformed surrogate rejection for: \(raw)")
            XCTAssertFalse(PairUriPreviewParser.isAcceptableDeepLink(uri))
            XCTAssertNil(PairUriPreviewParser.parse(raw), "Expected raw JSON surrogate rejection for: \(raw)")
        }

        let acceptedUnicode: [(String, String)] = [
            (#"{"v":1,"name":"Mac \uD83D\uDE00","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#, "Mac \u{1F600}"),
            (#"{"v":1,"name":"Mac \uFFFD","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#, "Mac \u{FFFD}"),
            (#"{"v":1,"name":"Mac \#("\u{FFFD}")","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#, "Mac \u{FFFD}"),
            (#"{"v":1,"name":"\\uD800","host_key":"\#(victimHostKey)","invite":"inv_1","relay":"\#(relay1)"}"#, "\\uD800"),
        ]
        for (raw, expectedName) in acceptedUnicode {
            let parsed = try XCTUnwrap(PairUriPreviewParser.parse(encodeRelay(raw)), "Expected valid Unicode payload to succeed: \(raw)")
            XCTAssertEqual(parsed.hostName, expectedName)
            XCTAssertEqual(parsed.identitySummary, victimShortFp)
        }
    }

    func testSharedCrossPlatformPairURIParityCorpus() throws {
        struct ParityCorpusCase: Decodable, Sendable {
            let id: String
            let kind: String
            let uri: String
            let expectValid: Bool
            let expectedHostName: String?
            let expectedIdentitySummary: String?
            let expectedPrimaryTarget: String?

            enum CodingKeys: String, CodingKey {
                case id
                case kind
                case uri
                case expectValid = "expect_valid"
                case expectedHostName = "expected_host_name"
                case expectedIdentitySummary = "expected_identity_summary"
                case expectedPrimaryTarget = "expected_primary_target"
            }
        }

        struct ParityCorpusFile: Decodable, Sendable {
            let version: Int
            let cases: [ParityCorpusCase]
        }

        let corpusURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("testdata/pair_uri_parity_corpus.json")
        let data = try Data(contentsOf: corpusURL)
        let corpus = try JSONDecoder().decode(ParityCorpusFile.self, from: data)
        XCTAssertGreaterThanOrEqual(corpus.cases.count, 90, "Expected comprehensive shared corpus")

        for tc in corpus.cases {
            if tc.expectValid {
                XCTAssertTrue(
                    PairUriPreviewParser.isAcceptableDeepLink(tc.uri),
                    "[\(tc.id)] expected isAcceptableDeepLink=true"
                )
                let parsed = try XCTUnwrap(
                    PairUriPreviewParser.parse(tc.uri),
                    "[\(tc.id)] expected PairUriPreviewParser.parse to succeed"
                )
                XCTAssertEqual(parsed.isRelayUri, tc.kind == "relay", "[\(tc.id)] isRelayUri mismatch")
                XCTAssertEqual(parsed.hostName, tc.expectedHostName, "[\(tc.id)] hostName mismatch")
                XCTAssertEqual(parsed.identitySummary, tc.expectedIdentitySummary, "[\(tc.id)] identitySummary mismatch")
                XCTAssertEqual(parsed.targetAddress, tc.expectedPrimaryTarget, "[\(tc.id)] targetAddress mismatch")
            } else {
                XCTAssertNil(
                    PairUriPreviewParser.parse(tc.uri),
                    "[\(tc.id)] expected PairUriPreviewParser.parse to reject"
                )
                XCTAssertFalse(
                    PairUriPreviewParser.isAcceptableDeepLink(tc.uri),
                    "[\(tc.id)] expected isAcceptableDeepLink=false"
                )
            }
        }
    }

    func testDeepLinkSecurityGateRejectsPreTrimOversizedControlAndBiDiPairURIs() throws {
        struct ParityCorpusCase: Decodable, Sendable {
            let id: String
            let uri: String
        }
        struct ParityCorpusFile: Decodable, Sendable {
            let cases: [ParityCorpusCase]
        }

        let corpusURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("testdata/pair_uri_parity_corpus.json")
        let data = try Data(contentsOf: corpusURL)
        let corpus = try JSONDecoder().decode(ParityCorpusFile.self, from: data)
        var casesById: [String: String] = [:]
        for tc in corpus.cases {
            casesById[tc.id] = tc.uri
        }

        let rejectedIds = [
            "relay_reject_pretrim_space_padded_gt_4096_bytes",
            "relay_reject_pretrim_crlf_suffix",
            "relay_reject_pretrim_bidi_prefix",
            "companion_reject_pretrim_crlf_suffix",
        ]
        for id in rejectedIds {
            let badUri = try XCTUnwrap(casesById[id], "Missing corpus case \(id)")

            // Locked gate must ignore and never overwrite an already stashed valid link.
            var lockedGate = DeepLinkSecurityGate(stashedDeepLink: "lingerx://room/room_keep")
            XCTAssertEqual(
                lockedGate.offer(rawUri: badUri, coreReady: true, biometricLocked: true),
                .ignored,
                "[\(id)] locked gate must ignore pre-trim invalid pair URI"
            )
            XCTAssertEqual(lockedGate.stashedDeepLink, "lingerx://room/room_keep")
            XCTAssertNil(lockedGate.pendingPairConfirmation)

            // Unlocked gate must never stage confirmation via offer or flushIfReady.
            var unlockedGate = DeepLinkSecurityGate()
            let unlockedDecision = unlockedGate.offer(rawUri: badUri, coreReady: true, biometricLocked: false)
            if case .stagePairConfirmation = unlockedDecision {
                XCTFail("[\(id)] unlocked gate must not stage confirmation")
            }
            XCTAssertNil(unlockedGate.pendingPairConfirmation, "[\(id)] pendingPairConfirmation must stay nil")

            var flushGate = DeepLinkSecurityGate()
            let flushDecision = flushGate.flushIfReady(
                coreReady: true,
                biometricLocked: false,
                corePendingPairUri: badUri
            )
            if case .stagePairConfirmation = flushDecision {
                XCTFail("[\(id)] flushIfReady must not stage confirmation")
            }
            XCTAssertNil(flushGate.pendingPairConfirmation, "[\(id)] flushIfReady pendingPairConfirmation must stay nil")
        }

        // Valid outer ASCII-space-padded URI within 4096B still stages cleanly.
        let validPadded = try XCTUnwrap(casesById["relay_accept_outer_ascii_spaces_within_limit"])
        var okGate = DeepLinkSecurityGate()
        let okDecision = okGate.offer(rawUri: validPadded, coreReady: true, biometricLocked: false)
        if case let .stagePairConfirmation(preview) = okDecision {
            XCTAssertEqual(preview.hostName, "Studio Mac")
        } else {
            XCTFail("Expected valid space-padded pair URI to stage confirmation, got \(okDecision)")
        }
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
