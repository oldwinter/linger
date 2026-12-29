import CryptoKit
import Foundation
import LingerCoreBridge
import LingerDesignSystem
import os

// MARK: - Pairing Confirmation Models

public enum PairConfirmationMode: String, Equatable, Sendable {
    case lan
    case tailscale
    case relay
    case direct
}

public enum PairIdentityKind: String, Equatable, Sendable {
    case tlsFingerprint
    case relayHostKey
    case none
}

/// Validated preview of an external `lingerx://pair` / `linger://pair` or QR JSON payload.
/// Held in UI state until the user explicitly confirms or cancels pairing.
public struct PendingPairConfirmation: Equatable, Sendable, Identifiable {
    public var id: String { rawUri }
    public let rawUri: String
    public let isRelayUri: Bool
    public let hostName: String
    public let targetAddress: String
    public let mode: PairConfirmationMode
    public let identityKind: PairIdentityKind
    public let identitySummary: String
    public let secondaryEndpoint: String?
    public let secondaryIdentitySummary: String?
    public let tlsEnabled: Bool

    public init(
        rawUri: String,
        isRelayUri: Bool,
        hostName: String,
        targetAddress: String,
        mode: PairConfirmationMode,
        identityKind: PairIdentityKind,
        identitySummary: String,
        secondaryEndpoint: String? = nil,
        secondaryIdentitySummary: String? = nil,
        tlsEnabled: Bool = true
    ) {
        self.rawUri = rawUri
        self.isRelayUri = isRelayUri
        self.hostName = hostName
        self.targetAddress = targetAddress
        self.mode = mode
        self.identityKind = identityKind
        self.identitySummary = identitySummary
        self.secondaryEndpoint = secondaryEndpoint
        self.secondaryIdentitySummary = secondaryIdentitySummary
        self.tlsEnabled = tlsEnabled
    }
}

public enum ManualPairingInput: Equatable, Sendable {
    case relayUri(String, PendingPairConfirmation)
    case companionUri(String, PendingPairConfirmation)
    case hostBaseUrl(String)
    case invalid
}

/// Pure-Swift strict parser mirroring Android `PairUriPreviewParser` and Go `pair_uri.go`.
/// Fails closed on malformed, oversized, injected, or control-character payloads.
public enum PairUriPreviewParser {
    private static let maxUriLength = 4096
    private static let maxQueryParams = 32
    private static let maxQueryKeyLength = 64
    private static let maxQueryValueLength = 2048
    private static let defaultCompanionPort = 48210
    private static let relayPairingRootAllowedKeys: Set<String> = [
        "v",
        "name",
        "host_key",
        "invite",
        "expires_at",
        "relay",
        "relays",
        "lan",
        "vpn",
    ]
    private static let relayEndpointAllowedKeys: Set<String> = [
        "id",
        "url",
        "label",
        "spki_pins",
        "static_public_key",
    ]
    private static let supportedNonPairHosts: Set<String> = [
        "room", "approval", "approvals", "talk", "quicktalk", "briefing", "widget", "widgets",
        "helpers", "helper", "search", "doc", "document", "terminals", "workspace", "voice",
        "radio", "world-radio", "world_radio", "pinned", "pinned-cards", "pinned_cards",
        "settings", "share",
    ]

    /// Parses a `lingerx://pair?...`, `linger://pair?...`, or raw Relay QR JSON payload.
    public static func parse(_ rawInput: String) -> PendingPairConfirmation? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= maxUriLength else { return nil }

        // Support raw QR Relay JSON (including pretty-printed JSON with newlines/tabs)
        // pasted directly into the manual connect field. Validate raw JSON before
        // Dictionary decoding so duplicate or non-canonical keys cannot be collapsed.
        if trimmed.hasPrefix("{") && trimmed.hasSuffix("}") {
            guard validateStrictRelayPairingJson(trimmed),
                  let jsonValue = try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: Data(trimmed.utf8)),
                  let compactData = try? CoreBridgeCodec.encoder.encode(jsonValue)
            else { return nil }
            let encoded = base64UrlEncode(compactData)
            let wrapped = "lingerx://pair?d=\(encoded)"
            guard wrapped.count <= maxUriLength else { return nil }
            return parseRelayPayload(rawUri: wrapped, encoded: encoded)
        }

        guard hasValidBasicShape(trimmed) else { return nil }

        guard let schemeRange = trimmed.range(of: "://") else { return nil }
        let scheme = String(trimmed[..<schemeRange.lowerBound]).lowercased()
        guard scheme == "lingerx" || scheme == "linger" else { return nil }

        let afterScheme = String(trimmed[schemeRange.upperBound...])
        guard let queryIdx = afterScheme.firstIndex(of: "?") else { return nil }

        let authorityAndPath = String(afterScheme[..<queryIdx])
        if authorityAndPath.contains("@") || authorityAndPath.contains(":") { return nil }

        let hostPart: String
        let pathPart: String
        if let slashIdx = authorityAndPath.firstIndex(of: "/") {
            hostPart = String(authorityAndPath[..<slashIdx])
            pathPart = String(authorityAndPath[slashIdx...])
        } else {
            hostPart = authorityAndPath
            pathPart = ""
        }
        guard hostPart.lowercased() == "pair" else { return nil }
        guard pathPart.isEmpty || pathPart == "/" else { return nil }

        let rawQuery = String(afterScheme[afterScheme.index(after: queryIdx)...])
        guard let params = parseStrictQuery(rawQuery) else { return nil }

        if let relayData = params["d"] {
            guard params.count == 1 else { return nil }
            return parseRelayPayload(rawUri: trimmed, encoded: relayData)
        }
        return parseCompanionPayload(rawUri: trimmed, params: params)
    }

    /// Classifies user-pasted manual input: pairing URI, raw Relay QR JSON, or host URL.
    public static func classifyManualInput(_ rawInput: String) -> ManualPairingInput {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= maxUriLength else { return .invalid }

        if let parsed = parse(trimmed) {
            return parsed.isRelayUri
                ? .relayUri(parsed.rawUri, parsed)
                : .companionUri(parsed.rawUri, parsed)
        }

        let lower = trimmed.lowercased()
        if lower.hasPrefix("linger://") || lower.hasPrefix("lingerx://") || trimmed.hasPrefix("{") {
            return .invalid
        }
        guard hasValidBasicShape(trimmed) else { return .invalid }

        let normalized = normalizePinHostUrl(trimmed)
        if isValidEndpointUrl(normalized) {
            return .hostBaseUrl(normalized)
        }
        return .invalid
    }

    /// Checks whether an incoming deep link is structurally acceptable to stash while
    /// booting or locked behind biometric authentication.
    public static func isAcceptableDeepLink(_ rawUri: String) -> Bool {
        let trimmed = rawUri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard hasValidBasicShape(trimmed) else { return false }
        guard let schemeRange = trimmed.range(of: "://") else { return false }
        let scheme = String(trimmed[..<schemeRange.lowerBound]).lowercased()
        guard scheme == "lingerx" || scheme == "linger" else { return false }

        let afterScheme = String(trimmed[schemeRange.upperBound...])
        let authorityAndPath = afterScheme
            .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? afterScheme
        if authorityAndPath.contains("@") || authorityAndPath.contains("\\") { return false }

        let slashParts = authorityAndPath.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        let authority = (slashParts.first.map(String.init) ?? "").lowercased()
        if authority.isEmpty || authority.contains(":") { return false }

        if authority == "pair" {
            return parse(trimmed) != nil
        }
        guard supportedNonPairHosts.contains(authority) else { return false }

        let path = slashParts.count > 1 ? String(slashParts[1]) : ""
        let lowerPath = path.lowercased()
        let pathSegments = path.split(separator: "/").map(String.init)
        if pathSegments.contains(".") || pathSegments.contains("..")
            || lowerPath.contains("%2e") || lowerPath.contains("%2f") || lowerPath.contains("%5c")
        {
            return false
        }
        if authority == "room" || authority == "helper" {
            let nonEmpty = pathSegments.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            if nonEmpty.count != 1 { return false }
        }
        return true
    }

    /// Strict RFC 8259 raw JSON validator mirroring Go and Android relay pairing rules.
    /// Rejects trailing tokens, duplicate or case-colliding keys (including Unicode escapes),
    /// non-canonical or unknown keys, and non-conforming nested field types.
    public static func validateStrictRelayPairingJson(_ rawJson: String) -> Bool {
        var scanner = StrictRelayPairingJsonScanner(bytes: Array(rawJson.utf8))
        return scanner.validate()
    }

    private struct StrictRelayPairingJsonScanner {
        let bytes: [UInt8]
        var pos: Int = 0

        mutating func validate() -> Bool {
            guard parseRootObject() else { return false }
            skipWs()
            return pos == bytes.count
        }

        private mutating func parseRootObject() -> Bool {
            skipWs()
            guard consume(0x7B) else { return false } // '{'
            skipWs()
            if peek() == 0x7D { // '}'
                pos += 1
                return true
            }
            var seen = Set<String>()
            var seenFolded = Set<String>()
            while true {
                skipWs()
                guard let key = parseString() else { return false }
                skipWs()
                guard consume(0x3A) else { return false } // ':'
                skipWs()
                let folded = key.lowercased()
                guard seen.insert(key).inserted, seenFolded.insert(folded).inserted else { return false }
                guard PairUriPreviewParser.relayPairingRootAllowedKeys.contains(key) else { return false }
                let valueOk: Bool
                switch key {
                case "v":
                    valueOk = parseInteger()
                case "name", "host_key", "invite", "expires_at", "relay":
                    valueOk = parseStringOrNull()
                case "lan", "vpn":
                    valueOk = parseStringArrayOrNull()
                case "relays":
                    valueOk = parseRelayArrayOrNull()
                default:
                    valueOk = false
                }
                guard valueOk else { return false }
                skipWs()
                switch peek() {
                case 0x2C: // ','
                    pos += 1
                case 0x7D: // '}'
                    pos += 1
                    return true
                default:
                    return false
                }
            }
        }

        private mutating func parseRelayArrayOrNull() -> Bool {
            skipWs()
            if consumeNull() { return true }
            guard consume(0x5B) else { return false } // '['
            skipWs()
            if peek() == 0x5D { // ']'
                pos += 1
                return true
            }
            while true {
                skipWs()
                guard parseRelayObject() else { return false }
                skipWs()
                switch peek() {
                case 0x2C: // ','
                    pos += 1
                case 0x5D: // ']'
                    pos += 1
                    return true
                default:
                    return false
                }
            }
        }

        private mutating func parseRelayObject() -> Bool {
            skipWs()
            guard consume(0x7B) else { return false } // '{'
            skipWs()
            if peek() == 0x7D { // '}'
                pos += 1
                return true
            }
            var seen = Set<String>()
            var seenFolded = Set<String>()
            while true {
                skipWs()
                guard let key = parseString() else { return false }
                skipWs()
                guard consume(0x3A) else { return false } // ':'
                skipWs()
                let folded = key.lowercased()
                guard seen.insert(key).inserted, seenFolded.insert(folded).inserted else { return false }
                guard PairUriPreviewParser.relayEndpointAllowedKeys.contains(key) else { return false }
                let valueOk: Bool
                switch key {
                case "id", "url", "label", "static_public_key":
                    valueOk = parseStringOrNull()
                case "spki_pins":
                    valueOk = parseStringArrayOrNull()
                default:
                    valueOk = false
                }
                guard valueOk else { return false }
                skipWs()
                switch peek() {
                case 0x2C: // ','
                    pos += 1
                case 0x7D: // '}'
                    pos += 1
                    return true
                default:
                    return false
                }
            }
        }

        private mutating func parseStringOrNull() -> Bool {
            skipWs()
            if consumeNull() { return true }
            return parseString() != nil
        }

        private mutating func parseStringArrayOrNull() -> Bool {
            skipWs()
            if consumeNull() { return true }
            guard consume(0x5B) else { return false } // '['
            skipWs()
            if peek() == 0x5D { // ']'
                pos += 1
                return true
            }
            while true {
                skipWs()
                guard parseString() != nil else { return false }
                skipWs()
                switch peek() {
                case 0x2C: // ','
                    pos += 1
                case 0x5D: // ']'
                    pos += 1
                    return true
                default:
                    return false
                }
            }
        }

        private mutating func parseInteger() -> Bool {
            skipWs()
            guard pos < bytes.count else { return false }
            if bytes[pos] == 0x2D { // '-'
                pos += 1
                guard pos < bytes.count else { return false }
            }
            let first = bytes[pos]
            if first == 0x30 { // '0'
                pos += 1
            } else if first >= 0x31 && first <= 0x39 { // '1'...'9'
                pos += 1
                while pos < bytes.count && bytes[pos] >= 0x30 && bytes[pos] <= 0x39 {
                    pos += 1
                }
            } else {
                return false
            }
            if pos < bytes.count {
                let next = bytes[pos]
                if next == 0x2E || next == 0x65 || next == 0x45 { // '.', 'e', 'E'
                    return false
                }
            }
            return true
        }

        private mutating func parseString() -> String? {
            skipWs()
            guard consume(0x22) else { return nil } // '"'
            var outBytes: [UInt8] = []
            while pos < bytes.count {
                let b = bytes[pos]
                pos += 1
                if b == 0x22 { // '"'
                    return String(bytes: outBytes, encoding: .utf8)
                }
                if b < 0x20 {
                    return nil
                }
                if b == 0x5C { // '\\'
                    guard pos < bytes.count else { return nil }
                    let esc = bytes[pos]
                    pos += 1
                    switch esc {
                    case 0x22: outBytes.append(0x22) // '"'
                    case 0x5C: outBytes.append(0x5C) // '\\'
                    case 0x2F: outBytes.append(0x2F) // '/'
                    case 0x62: outBytes.append(0x08) // '\b'
                    case 0x66: outBytes.append(0x0C) // '\f'
                    case 0x6E: outBytes.append(0x0A) // '\n'
                    case 0x72: outBytes.append(0x0D) // '\r'
                    case 0x74: outBytes.append(0x09) // '\t'
                    case 0x75: // 'u'
                        guard let unit = parseHex4() else { return nil }
                        if unit >= 0xD800 && unit <= 0xDBFF {
                            guard pos + 1 < bytes.count, bytes[pos] == 0x5C, bytes[pos + 1] == 0x75 else {
                                return nil
                            }
                            pos += 2
                            guard let low = parseHex4(), low >= 0xDC00 && low <= 0xDFFF else {
                                return nil
                            }
                            let scalarValue = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
                            guard let scalar = UnicodeScalar(scalarValue) else { return nil }
                            outBytes.append(contentsOf: String(scalar).utf8)
                        } else if unit >= 0xDC00 && unit <= 0xDFFF {
                            return nil
                        } else {
                            guard let scalar = UnicodeScalar(unit) else { return nil }
                            outBytes.append(contentsOf: String(scalar).utf8)
                        }
                    default:
                        return nil
                    }
                } else {
                    outBytes.append(b)
                }
            }
            return nil
        }

        private mutating func parseHex4() -> UInt32? {
            guard pos + 4 <= bytes.count else { return nil }
            var value: UInt32 = 0
            for _ in 0 ..< 4 {
                let b = bytes[pos]
                pos += 1
                let nibble: UInt32
                if b >= 0x30 && b <= 0x39 {
                    nibble = UInt32(b - 0x30)
                } else if b >= 0x61 && b <= 0x66 {
                    nibble = UInt32(b - 0x61 + 10)
                } else if b >= 0x41 && b <= 0x46 {
                    nibble = UInt32(b - 0x41 + 10)
                } else {
                    return nil
                }
                value = (value << 4) | nibble
            }
            return value
        }

        private mutating func consumeNull() -> Bool {
            guard pos + 4 <= bytes.count,
                  bytes[pos] == 0x6E,
                  bytes[pos + 1] == 0x75,
                  bytes[pos + 2] == 0x6C,
                  bytes[pos + 3] == 0x6C
            else { return false }
            pos += 4
            return true
        }

        private mutating func consume(_ expected: UInt8) -> Bool {
            guard pos < bytes.count, bytes[pos] == expected else { return false }
            pos += 1
            return true
        }

        private func peek() -> UInt8? {
            pos < bytes.count ? bytes[pos] : nil
        }

        private mutating func skipWs() {
            while pos < bytes.count {
                switch bytes[pos] {
                case 0x20, 0x09, 0x0A, 0x0D:
                    pos += 1
                default:
                    return
                }
            }
        }
    }

    private static func readOptionalJsonString(_ obj: [String: JSONValue], key: String) -> (ok: Bool, value: String?) {
        guard let raw = obj[key] else { return (true, nil) }
        switch raw {
        case .null:
            return (true, nil)
        case .string(let s):
            return (true, s)
        default:
            return (false, nil)
        }
    }

    private static func isRetiredRelayOrigin(_ rawUrl: String) -> Bool {
        let host = extractUrlHost(rawUrl).trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
        return host == "relay.heylinger.com" || host == "120.26.232.218"
    }

    private static func isEligibleAdvertisedRelay(id: String, url: String) -> Bool {
        if url.isEmpty || id.hasPrefix("relay_official_") { return false }
        if id == "relay_companion" && !url.lowercased().hasPrefix("wss://") { return false }
        if isRetiredRelayOrigin(url) && (!id.hasPrefix("relay_") || id == "relay_companion") { return false }
        return true
    }

    private static func parseRelayPayload(rawUri: String, encoded: String) -> PendingPairConfirmation? {
        guard !encoded.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        guard let decodedBytes = decodeBase64Url(encoded) else { return nil }
        guard let jsonText = String(data: decodedBytes, encoding: .utf8) else { return nil }
        guard validateStrictRelayPairingJson(jsonText) else { return nil }
        guard let jsonValue = try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: decodedBytes),
              let obj = jsonValue.objectValue
        else { return nil }

        guard let rawVersion = obj["v"], case .integer(1) = rawVersion else { return nil }

        let hostKeyField = readOptionalJsonString(obj, key: "host_key")
        guard hostKeyField.ok else { return nil }
        let rawHostKey = (hostKeyField.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !containsUnsafeChars(rawHostKey),
              let hostKeyBytes = decode32ByteKey(rawHostKey)
        else { return nil }

        let inviteField = readOptionalJsonString(obj, key: "invite")
        guard inviteField.ok else { return nil }
        let invite = (inviteField.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafeToken(invite) else { return nil }

        let nameField = readOptionalJsonString(obj, key: "name")
        guard nameField.ok else { return nil }
        let rawName = (nameField.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !containsUnsafeChars(rawName) else { return nil }

        let expiresField = readOptionalJsonString(obj, key: "expires_at")
        guard expiresField.ok else { return nil }

        let singleRelayField = readOptionalJsonString(obj, key: "relay")
        guard singleRelayField.ok else { return nil }
        let singleRelay = (singleRelayField.value ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingTrailingSlashes()
        if !singleRelay.isEmpty && !isValidEndpointUrl(singleRelay) { return nil }

        var relayUrls: [String] = []
        if let rawRelays = obj["relays"], rawRelays != .null {
            guard case .array(let relays) = rawRelays else { return nil }
            for item in relays {
                guard case .object(let entry) = item else { return nil }
                let idField = readOptionalJsonString(entry, key: "id")
                let labelField = readOptionalJsonString(entry, key: "label")
                let urlField = readOptionalJsonString(entry, key: "url")
                let staticKeyField = readOptionalJsonString(entry, key: "static_public_key")
                guard idField.ok, labelField.ok, urlField.ok, staticKeyField.ok else { return nil }

                var hasPins = false
                if let rawPins = entry["spki_pins"], rawPins != .null {
                    guard case .array(let pinsArr) = rawPins else { return nil }
                    for pinItem in pinsArr {
                        guard case .string(let pinStr) = pinItem,
                              !pinStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        else { return nil }
                    }
                    hasPins = !pinsArr.isEmpty
                }

                let id = (idField.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let url = (urlField.value ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .trimmingTrailingSlashes()
                let staticKey = (staticKeyField.value ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if url.isEmpty {
                    if hasPins || !staticKey.isEmpty { return nil }
                    continue
                }
                guard isValidEndpointUrl(url) else { return nil }
                if hasPins {
                    let lower = url.lowercased()
                    guard lower.hasPrefix("wss://") || lower.hasPrefix("https://") else { return nil }
                }
                if !staticKey.isEmpty && decode32ByteKey(staticKey) == nil { return nil }
                if isEligibleAdvertisedRelay(id: id, url: url), !relayUrls.contains(url) {
                    relayUrls.append(url)
                }
            }
        } else if !singleRelay.isEmpty, isEligibleAdvertisedRelay(id: "", url: singleRelay) {
            relayUrls.append(singleRelay)
        }

        var lanUrls: [String] = []
        if let rawLan = obj["lan"], rawLan != .null {
            guard case .array(let lans) = rawLan else { return nil }
            for item in lans {
                guard case .string(let rawUrl) = item else { return nil }
                let url = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes()
                if !url.isEmpty {
                    guard isValidEndpointUrl(url) else { return nil }
                    if !lanUrls.contains(url) { lanUrls.append(url) }
                }
            }
        }

        var vpnUrls: [String] = []
        if let rawVpn = obj["vpn"], rawVpn != .null {
            guard case .array(let vpns) = rawVpn else { return nil }
            for item in vpns {
                guard case .string(let rawUrl) = item else { return nil }
                let url = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes()
                if !url.isEmpty {
                    guard isValidEndpointUrl(url) else { return nil }
                    if !vpnUrls.contains(url) { vpnUrls.append(url) }
                }
            }
        }

        guard !relayUrls.isEmpty || !lanUrls.isEmpty || !vpnUrls.isEmpty else { return nil }

        let hostName = String((rawName.isEmpty ? "Desktop" : rawName).prefix(128))
        let keyShortCode = formatGroupedHex(sha256(hostKeyBytes))

        let mode: PairConfirmationMode
        let targetAddress: String
        let secondaryEndpoint: String?
        if let firstRelay = relayUrls.first {
            mode = .relay
            targetAddress = firstRelay
            secondaryEndpoint = (lanUrls + vpnUrls + Array(relayUrls.dropFirst()))
                .first(where: { $0 != targetAddress })
        } else if let firstLan = lanUrls.first {
            targetAddress = firstLan
            let lanHost = extractUrlHost(targetAddress)
            mode = isTailscaleHost(lanHost) ? .tailscale : .lan
            secondaryEndpoint = (Array(lanUrls.dropFirst()) + vpnUrls)
                .first(where: { $0 != targetAddress })
        } else {
            targetAddress = vpnUrls[0]
            let vpnHost = extractUrlHost(targetAddress)
            mode = isTailscaleHost(vpnHost) ? .tailscale : .direct
            secondaryEndpoint = vpnUrls.dropFirst().first(where: { $0 != targetAddress })
        }

        return PendingPairConfirmation(
            rawUri: rawUri,
            isRelayUri: true,
            hostName: hostName,
            targetAddress: targetAddress,
            mode: mode,
            identityKind: .relayHostKey,
            identitySummary: keyShortCode,
            secondaryEndpoint: secondaryEndpoint,
            tlsEnabled: true
        )
    }

    private static func parseCompanionPayload(rawUri: String, params: [String: String]) -> PendingPairConfirmation? {
        guard params["v"]?.trimmingCharacters(in: .whitespacesAndNewlines) == "1" else { return nil }

        let host = (params["host"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidHost(host) else { return nil }

        let portStr = (params["port"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let port: Int
        if portStr.isEmpty {
            port = defaultCompanionPort
        } else {
            guard let parsed = Int(portStr), (1 ... 65535).contains(parsed) else { return nil }
            port = parsed
        }

        let tlsEnabled: Bool
        switch params["tls"]?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case "1", "true": tlsEnabled = true
        case "0", "false": tlsEnabled = false
        default: return nil
        }

        let code = (params["code"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafeToken(code) else { return nil }

        let fpRaw = (params["fp"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let fpShort: String?
        if !fpRaw.isEmpty {
            guard let digest = decodeSpkiFingerprint(fpRaw) else { return nil }
            fpShort = formatGroupedHex(digest)
        } else {
            if tlsEnabled { return nil }
            fpShort = nil
        }

        let tsHost = (params["ts"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !tsHost.isEmpty && !isValidHost(tsHost) { return nil }

        let relayUrl = (params["relay"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes()
        if !relayUrl.isEmpty && !isValidEndpointUrl(relayUrl) { return nil }

        let hostKeyRaw = (params["host_key"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let keyShort: String?
        if !hostKeyRaw.isEmpty {
            guard let keyBytes = decode32ByteKey(hostKeyRaw) else { return nil }
            keyShort = formatGroupedHex(sha256(keyBytes))
        } else {
            keyShort = nil
        }

        let rawName = (params["name"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let name = String((rawName.isEmpty ? host : rawName).prefix(128))
        let scheme = tlsEnabled ? "https" : "http"
        let targetAddress = "\(scheme)://\(formatHostPort(host, port))"
        let secondaryEndpoint: String?
        if !tsHost.isEmpty {
            secondaryEndpoint = "\(scheme)://\(formatHostPort(tsHost, port))"
        } else if !relayUrl.isEmpty {
            secondaryEndpoint = relayUrl
        } else {
            secondaryEndpoint = nil
        }

        let mode: PairConfirmationMode
        if isTailscaleHost(host) {
            mode = .tailscale
        } else if isPrivateOrLanHost(host) {
            mode = .lan
        } else {
            mode = .direct
        }

        let identityKind: PairIdentityKind
        let identitySummary: String
        if let fpShort {
            identityKind = .tlsFingerprint
            identitySummary = fpShort
        } else if let keyShort {
            identityKind = .relayHostKey
            identitySummary = keyShort
        } else {
            identityKind = .none
            identitySummary = ""
        }
        let secondaryIdentity = fpShort != nil ? keyShort : nil

        return PendingPairConfirmation(
            rawUri: rawUri,
            isRelayUri: false,
            hostName: name,
            targetAddress: targetAddress,
            mode: mode,
            identityKind: identityKind,
            identitySummary: identitySummary,
            secondaryEndpoint: secondaryEndpoint,
            secondaryIdentitySummary: secondaryIdentity,
            tlsEnabled: tlsEnabled
        )
    }

    private static func hasValidBasicShape(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= maxUriLength else { return false }
        if raw.contains("#") { return false }
        return !containsUnsafeChars(raw)
    }

    private static func parseStrictQuery(_ rawQuery: String) -> [String: String]? {
        guard !rawQuery.isEmpty else { return nil }
        let parts = rawQuery.split(separator: "&", omittingEmptySubsequences: false).map(String.init)
        guard !parts.isEmpty, parts.count <= maxQueryParams else { return nil }
        var out: [String: String] = [:]
        var seenLower = Set<String>()
        for part in parts {
            guard !part.isEmpty, !part.contains(";") else { return nil }
            let rawKey: String
            let rawVal: String
            if let eqIdx = part.firstIndex(of: "=") {
                rawKey = String(part[..<eqIdx])
                rawVal = String(part[part.index(after: eqIdx)...])
            } else {
                rawKey = part
                rawVal = ""
            }
            guard let key = decodeQueryComponent(rawKey),
                  let value = decodeQueryComponent(rawVal),
                  !key.isEmpty,
                  key.count <= maxQueryKeyLength,
                  value.count <= maxQueryValueLength,
                  !containsUnsafeChars(key),
                  !containsUnsafeChars(value)
            else { return nil }
            let lowerKey = key.lowercased()
            guard seenLower.insert(lowerKey).inserted else { return nil }
            out[key] = value
        }
        return out
    }

    private static func decodeQueryComponent(_ raw: String) -> String? {
        let plusToSpace = raw.replacingOccurrences(of: "+", with: " ")
        return plusToSpace.removingPercentEncoding
    }

    public static func decodeBase64Url(_ raw: String) -> Data? {
        var s = raw
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let rem = s.count % 4
        if rem == 2 {
            s += "=="
        } else if rem == 3 {
            s += "="
        } else if rem == 1 {
            return nil
        }
        return Data(base64Encoded: s)
    }

    public static func base64UrlEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decodeSpkiFingerprint(_ fp: String) -> Data? {
        guard fp.count == 43, !fp.contains("=") else { return nil }
        guard let bytes = decodeBase64Url(fp), bytes.count == 32 else { return nil }
        return bytes
    }

    private static func decode32ByteKey(_ raw: String) -> Data? {
        guard !raw.isEmpty else { return nil }
        if raw.count == 64, raw.allSatisfy({ $0.isHexDigit }) {
            var bytes = Data(capacity: 32)
            var idx = raw.startIndex
            for _ in 0 ..< 32 {
                let next = raw.index(idx, offsetBy: 2)
                guard let byte = UInt8(raw[idx ..< next], radix: 16) else { return nil }
                bytes.append(byte)
                idx = next
            }
            return bytes
        }
        if let urlDecoded = decodeBase64Url(raw), urlDecoded.count == 32 {
            return urlDecoded
        }
        if let stdDecoded = Data(base64Encoded: raw), stdDecoded.count == 32 {
            return stdDecoded
        }
        return nil
    }

    private static func sha256(_ data: Data) -> Data {
        Data(SHA256.hash(data: data))
    }

    public static func formatGroupedHex(_ data: Data) -> String {
        let prefix = data.prefix(8)
        let hex = prefix.map { String(format: "%02X", $0) }.joined()
        guard hex.count == 16 else { return hex }
        let i4 = hex.index(hex.startIndex, offsetBy: 4)
        let i8 = hex.index(hex.startIndex, offsetBy: 8)
        let i12 = hex.index(hex.startIndex, offsetBy: 12)
        return "\(hex[..<i4])-\(hex[i4..<i8])-\(hex[i8..<i12])-\(hex[i12...])"
    }

    private static func isSafeToken(_ token: String) -> Bool {
        guard !token.isEmpty, token.count <= 256 else { return false }
        return token.unicodeScalars.allSatisfy { $0.value >= 0x21 && $0.value <= 0x7E }
    }

    public static func isValidHost(_ host: String) -> Bool {
        guard !host.isEmpty, host.count <= 253 else { return false }
        for scalar in host.unicodeScalars {
            if scalar.value <= 0x20 || "/\\@?#".unicodeScalars.contains(scalar) {
                return false
            }
        }
        if host.hasPrefix("[") && host.hasSuffix("]") {
            let inner = host.dropFirst().dropLast()
            return !inner.isEmpty && inner.allSatisfy { $0.isHexDigit || $0 == ":" }
        }
        if host.contains(":") {
            return host.allSatisfy { $0.isHexDigit || $0 == ":" }
        }
        if parseIpv4(host) != nil { return true }
        let trimmedDot = host.hasSuffix(".") ? String(host.dropLast()) : host
        guard !trimmedDot.isEmpty else { return false }
        let labels = trimmedDot.split(separator: ".", omittingEmptySubsequences: false)
        return labels.allSatisfy { label in
            !label.isEmpty
                && label.count <= 63
                && label.first != "-"
                && label.last != "-"
                && label.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
        }
    }

    public static func isValidEndpointUrl(_ raw: String) -> Bool {
        guard !raw.isEmpty, !containsUnsafeChars(raw) else { return false }
        guard let components = URLComponents(string: raw) else { return false }
        let scheme = components.scheme?.lowercased() ?? ""
        guard ["ws", "wss", "http", "https"].contains(scheme) else { return false }
        if components.user != nil || components.password != nil { return false }
        if let port = components.port, !(1 ... 65535).contains(port) { return false }
        let host = components.host?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return !host.isEmpty && isValidHost(host)
    }

    private static func extractUrlHost(_ raw: String) -> String {
        URLComponents(string: raw)?.host?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private static func formatHostPort(_ host: String, _ port: Int) -> String {
        let clean = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let formatted = (clean.contains(":") && !clean.hasPrefix("[")) ? "[\(clean)]" : clean
        return "\(formatted):\(port)"
    }

    private static func isTailscaleHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[] \t\n\r")).lowercased()
        if host.hasSuffix(".ts.net") { return true }
        guard let octets = parseIpv4(host) else { return false }
        return octets[0] == 100 && (64 ... 127).contains(octets[1])
    }

    private static func isPrivateOrLanHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[] \t\n\r")).lowercased()
        if host == "localhost" || host == "::1" || host.hasSuffix(".local") || host.hasPrefix("fe80:") {
            return true
        }
        guard let octets = parseIpv4(host) else { return false }
        return octets[0] == 10
            || octets[0] == 127
            || (octets[0] == 172 && (16 ... 31).contains(octets[1]))
            || (octets[0] == 192 && octets[1] == 168)
            || (octets[0] == 169 && octets[1] == 254)
    }

    private static func parseIpv4(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var out: [Int] = []
        for p in parts {
            guard let n = Int(p), (0 ... 255).contains(n) else { return nil }
            out.append(n)
        }
        return out
    }

    private static func containsUnsafeChars(_ s: String) -> Bool {
        for scalar in s.unicodeScalars {
            let v = scalar.value
            if v < 0x20
                || (v >= 0x7F && v <= 0x9F)
                || v == 0x2028
                || v == 0x2029
                || v == 0xFEFF
                || v == 0x200E
                || v == 0x200F
                || v == 0x061C
                || (v >= 0x202A && v <= 0x202E)
                || (v >= 0x2066 && v <= 0x2069)
            {
                return true
            }
        }
        return false
    }
}

private extension String {
    func trimmingTrailingSlashes() -> String {
        var copy = self
        while copy.hasSuffix("/") {
            copy.removeLast()
        }
        return copy
    }
}

// MARK: - Formatting, Error Sanitization & QR Cooldown

public func normalizePinHostUrl(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let lower = trimmed.lowercased()
    if lower.hasPrefix("https://") || lower.hasPrefix("http://") {
        return trimmed.trimmingTrailingSlashes()
    }
    return "https://\(trimmed.trimmingTrailingSlashes())"
}

public func formatRelayConfirmationCode(_ raw: String) -> String {
    let digits = raw.filter(\.isNumber)
    if digits.count == 6 {
        let split = digits.index(digits.startIndex, offsetBy: 3)
        return "\(digits[..<split]) \(digits[split...])"
    }
    return raw.trimmingCharacters(in: .whitespacesAndNewlines)
}

public func resolveBannerErrorOnCoreSnapshot(
    previousBannerError: String?,
    previousCoreError: String?,
    incomingCoreError: String?
) -> String? {
    incomingCoreError != previousCoreError ? incomingCoreError : previousBannerError
}

/// Strips raw Go transport/API prefixes and internal developer jargon so user-facing errors
/// remain calm, actionable, and free of implementation terminology.
public enum CoreErrorSanitizer {
    private static let apiPrefixRegex = try! NSRegularExpression(
        pattern: #"^(?:api\s+\d{3}\s+[A-Z0-9_]+:\s*|api\s+\d{3}:\s*|corebridge:\s*|state:\s*|discovery:\s*)"#,
        options: [.caseInsensitive]
    )
    private static let detailsPrefixRegex = try! NSRegularExpression(
        pattern: #"\bDetails:\s*(?:discovery|api|state|corebridge):\s*"#,
        options: [.caseInsensitive]
    )

    public static func sanitize(_ raw: String?) -> String? {
        guard var text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
            return nil
        }
        text = detailsPrefixRegex.stringByReplacingMatches(
            in: text,
            range: NSRange(text.startIndex..., in: text),
            withTemplate: ""
        )
        for _ in 0 ..< 3 {
            let stripped = apiPrefixRegex.stringByReplacingMatches(
                in: text,
                range: NSRange(text.startIndex..., in: text),
                withTemplate: ""
            ).trimmingCharacters(in: .whitespacesAndNewlines)
            if stripped == text { break }
            text = stripped
        }
        return text.isEmpty ? nil : text
    }

    /// Maps structured error codes and transport failures to localized, jargon-free guidance.
    public static func friendlyPairingMessage(
        code: String?,
        rawMessage: String?,
        language: AppLanguagePreference
    ) -> String {
        let normalizedCode = (code ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let cleaned = sanitize(rawMessage) ?? ""
        let lower = cleaned.lowercased()

        switch normalizedCode {
        case "INVALID_DEEP_LINK", "INVALID_PAIR_LINK":
            return TownL10n.string("connect_pair_link_invalid", language: language)
        case "TIMEOUT":
            return TownL10n.string("ios_pair_err_timeout", language: language)
        case "UNAUTHORIZED", "INVALID_CODE", "EXPIRED_CODE":
            return TownL10n.string("ios_pair_err_code_expired", language: language)
        case "PAIRING_CLOSED":
            return TownL10n.string("connect_pin_window_closed", language: language)
        case "FINGERPRINT_MISMATCH", "TLS_MISMATCH":
            return TownL10n.string("ios_pair_err_fingerprint", language: language)
        default:
            break
        }

        if lower.contains("fingerprint") || lower.contains("certificate") || lower.contains("spki") {
            return TownL10n.string("ios_pair_err_fingerprint", language: language)
        }
        if lower.contains("pairing closed") || lower.contains("pairing window") {
            return TownL10n.string("connect_pin_window_closed", language: language)
        }
        if lower.contains("expired") || lower.contains("invalid code") || lower.contains("invalid pin") || lower.contains("invalid invite") {
            return TownL10n.string("ios_pair_err_code_expired", language: language)
        }
        if lower.contains("deadline exceeded") || lower.contains("timed out") || lower.contains("timeout") {
            return TownL10n.string("ios_pair_err_timeout", language: language)
        }
        if lower.contains("no such host") || lower.contains("connection refused") || lower.contains("network is unreachable") || lower.contains("offline") {
            return TownL10n.string("ios_pair_err_unreachable", language: language)
        }
        if lower.contains("plain http") {
            return TownL10n.string("pair_confirm_plain_http_warning", language: language)
        }

        // Scrub any accidental developer jargon if falling back to server text.
        if !cleaned.isEmpty && !containsForbiddenUserJargon(cleaned) {
            return cleaned
        }
        return TownL10n.string("ios_pair_err_generic", language: language)
    }

    /// Maps structured decision error codes to calm, non-technical localized user copy.
    /// Never matches natural-language prose; inspects structured error codes and filters jargon.
    public static func friendlyDecisionMessage(
        code: String?,
        rawMessage: String?,
        language: AppLanguagePreference
    ) -> String {
        let normalizedCode = (code ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        switch normalizedCode {
        case "FORBIDDEN", "UNAUTHORIZED", "NOT_DECISION_OWNER":
            return TownL10n.string("graphite_access", language: language)
        case "EXPIRED", "DECISION_EXPIRED", "ALREADY_DECIDED", "TASK_FINISHED", "RUN_FINISHED", "NOT_FOUND":
            return TownL10n.string("graphite_expired", language: language)
        case "PAYLOAD_DIGEST_MISMATCH", "VERSION_CONFLICT", "CONFLICT", "STALE_VERSION":
            return TownL10n.string("graphite_draft_stale", language: language)
        case "NOT_CONNECTED", "OFFLINE", "DISCONNECTED", "NETWORK_UNAVAILABLE":
            return TownL10n.string("graphite_offline", language: language)
        case "TIMEOUT", "DEADLINE_EXCEEDED":
            return TownL10n.string("graphite_draft_unknown", language: language)
        default:
            break
        }
        if let cleaned = sanitize(rawMessage), !cleaned.isEmpty, !containsForbiddenUserJargon(cleaned) {
            return cleaned
        }
        return TownL10n.string("chat_actions_action_failed", language: language)
    }

    public static func containsForbiddenUserJargon(_ text: String) -> Bool {
        let lower = text.lowercased()
        let forbidden = ["worktree", "daemon", "corebridge", "cgo", "git ", "/git", "project_id", "local-daemon"]
        return forbidden.contains { lower.contains($0) }
    }
}

/// Deterministic throttle & duplicate-payload cooldown for live QR scanning (mirrors QrScanCooldown).
public final class QrScanCooldown: Sendable {
    private struct State {
        var lastFrameAtMs: Int64 = .min
        var lastPayload: String?
        var lastPayloadAtMs: Int64 = .min
    }

    private let minFrameIntervalMs: Int64
    private let duplicatePayloadCooldownMs: Int64
    private let lock = OSAllocatedUnfairLock(initialState: State())

    public init(minFrameIntervalMs: Int64 = 350, duplicatePayloadCooldownMs: Int64 = 3000) {
        self.minFrameIntervalMs = minFrameIntervalMs
        self.duplicatePayloadCooldownMs = duplicatePayloadCooldownMs
    }

    public func tryAcquireFrameSlot(nowMs: Int64) -> Bool {
        lock.withLock { state in
            if state.lastFrameAtMs != .min && nowMs - state.lastFrameAtMs < minFrameIntervalMs {
                return false
            }
            state.lastFrameAtMs = nowMs
            return true
        }
    }

    public func shouldEmitPayload(_ text: String, nowMs: Int64) -> Bool {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }
        return lock.withLock { state in
            if clean == state.lastPayload
                && state.lastPayloadAtMs != .min
                && nowMs - state.lastPayloadAtMs < duplicatePayloadCooldownMs
            {
                return false
            }
            state.lastPayload = clean
            state.lastPayloadAtMs = nowMs
            return true
        }
    }

    public func reset() {
        lock.withLock { state in
            state = State()
        }
    }
}

// MARK: - Bonjour (_linger._tcp) TXT Record Parser

/// Parses `_linger._tcp.local.` DNS-SD TXT records matching `mobile/internal/discovery/mdns.go`.
public enum BonjourTXTRecordParser {
    public static let serviceType = "_linger._tcp"
    public static let serviceDomain = "local."

    public static func parseDiscoveredHost(
        instanceName: String,
        resolvedHost: String,
        port: Int,
        txtRecords: [String: String],
        nowISO: String? = nil
    ) -> DiscoveredHostDTO? {
        let cleanHost = resolvedHost.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanHost.isEmpty, PairUriPreviewParser.isValidHost(cleanHost) else { return nil }

        var lowerMap: [String: String] = [:]
        for (k, v) in txtRecords {
            lowerMap[k.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] =
                v.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let effectivePort = port > 0 && port <= 65535 ? port : 48210
        let protoVersion = lowerMap["v"].flatMap(Int.init) ?? 1
        let tlsRaw = (lowerMap["tls"] ?? "").lowercased()
        let tlsEnabled = tlsRaw == "1" || tlsRaw == "true"
        let pairRaw = (lowerMap["pair"] ?? "").lowercased()
        let pairingOpen = pairRaw == "1" || pairRaw == "true"
        let fp = lowerMap["fp"] ?? ""

        if tlsEnabled && !fp.isEmpty {
            guard PairUriPreviewParser.decodeSpkiFingerprint(fp) != nil else {
                return nil
            }
        }

        let hostId = (lowerMap["host_id"]?.isEmpty == false) ? lowerMap["host_id"]! : instanceName
        let displayName = (lowerMap["name"]?.isEmpty == false) ? lowerMap["name"]! : instanceName
        let scheme = tlsEnabled ? "https" : "http"
        let formattedHost = (cleanHost.contains(":") && !cleanHost.hasPrefix("[")) ? "[\(cleanHost)]" : cleanHost
        let baseUrl = "\(scheme)://\(formattedHost):\(effectivePort)"

        return DiscoveredHostDTO(
            instanceName: instanceName,
            hostId: hostId,
            name: displayName,
            host: cleanHost,
            port: effectivePort,
            protocolVersion: protoVersion,
            tls: tlsEnabled,
            tlsFingerprint: fp.isEmpty ? nil : fp,
            pairingOpen: pairingOpen,
            baseUrl: baseUrl,
            lastSeen: nowISO
        )
    }
}

// MARK: - Deep-Link Security Gate (Biometric Lock + Explicit Pair Confirmation)

public enum DeepLinkGateDecision: Equatable, Sendable {
    case ignored
    case stashed
    case stagePairConfirmation(PendingPairConfirmation)
    case routeNonPair(String, DeepLinkDestination)
    case invalidPairLink
}

/// Pure Swift 6 security gate enforcing:
/// 1. Biometric lock hard gate (incoming external links are stashed while locked or booting).
/// 2. Explicit user confirmation before any external `linger(x)://pair` switches the active host.
/// 3. Invalid links never overwrite an already stashed valid link.
public struct DeepLinkSecurityGate: Equatable, Sendable {
    public private(set) var stashedDeepLink: String?
    public private(set) var pendingPairConfirmation: PendingPairConfirmation?

    public init(stashedDeepLink: String? = nil, pendingPairConfirmation: PendingPairConfirmation? = nil) {
        self.stashedDeepLink = stashedDeepLink
        self.pendingPairConfirmation = pendingPairConfirmation
    }

    @discardableResult
    public mutating func offer(
        rawUri: String,
        coreReady: Bool,
        biometricLocked: Bool
    ) -> DeepLinkGateDecision {
        let link = rawUri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !link.isEmpty else { return .ignored }

        if !coreReady || biometricLocked {
            if PairUriPreviewParser.isAcceptableDeepLink(link) {
                stashedDeepLink = link
                return .stashed
            }
            return .ignored
        }

        let destination = DeepLinkRoutes.resolve(link)
        switch destination {
        case .pair:
            guard let preview = PairUriPreviewParser.parse(link) else {
                return .invalidPairLink
            }
            pendingPairConfirmation = preview
            return .stagePairConfirmation(preview)
        case .none:
            return .ignored
        default:
            guard PairUriPreviewParser.isAcceptableDeepLink(link) else {
                return .ignored
            }
            return .routeNonPair(link, destination)
        }
    }

    @discardableResult
    public mutating func flushIfReady(
        coreReady: Bool,
        biometricLocked: Bool,
        corePendingPairUri: String = "",
        corePendingDeepLink: String = ""
    ) -> DeepLinkGateDecision {
        guard coreReady && !biometricLocked else { return .ignored }

        if let queued = stashedDeepLink, !queued.isEmpty {
            stashedDeepLink = nil
            return offer(rawUri: queued, coreReady: true, biometricLocked: false)
        }
        let pairUri = corePendingPairUri.trimmingCharacters(in: .whitespacesAndNewlines)
        if !pairUri.isEmpty {
            return offer(rawUri: pairUri, coreReady: true, biometricLocked: false)
        }
        let routeUri = corePendingDeepLink.trimmingCharacters(in: .whitespacesAndNewlines)
        if !routeUri.isEmpty {
            return offer(rawUri: routeUri, coreReady: true, biometricLocked: false)
        }
        return .ignored
    }

    public mutating func confirmPendingPair(biometricLocked: Bool) -> PendingPairConfirmation? {
        guard !biometricLocked, let pending = pendingPairConfirmation else { return nil }
        pendingPairConfirmation = nil
        return pending
    }

    public mutating func cancelPendingPair() {
        pendingPairConfirmation = nil
    }
}

public struct RelayApprovalTransition: Equatable, Sendable {
    public let awaitingRelayApproval: Bool
    public let shouldEnterWorkspace: Bool

    public init(awaitingRelayApproval: Bool, shouldEnterWorkspace: Bool) {
        self.awaitingRelayApproval = awaitingRelayApproval
        self.shouldEnterWorkspace = shouldEnterWorkspace
    }
}

/// Gates live QR scanning so the camera pauses while a 6-digit Relay confirmation
/// code is awaiting desktop approval, preventing re-scans from aborting the pending session.
public func shouldScanQrFrames(
    isOnConnectRoute: Bool,
    isBusy: Bool,
    relayPendingCode: String,
    hasActiveSheet: Bool
) -> Bool {
    isOnConnectRoute
        && !isBusy
        && relayPendingCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        && !hasActiveSheet
}

/// Resolves whether an incoming CoreScope snapshot completes a pending Relay
/// confirmation-code pairing across atomic or multi-snapshot transitions.
public func resolveRelayApprovalTransition(
    isOnConnectRoute: Bool,
    wasAwaitingRelayApproval: Bool,
    previousRelayPendingCode: String,
    incomingRelayPendingCode: String,
    incomingPhase: String,
    incomingDemoMode: Bool
) -> RelayApprovalTransition {
    if !incomingRelayPendingCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return RelayApprovalTransition(awaitingRelayApproval: true, shouldEnterWorkspace: false)
    }
    let wasWaiting = wasAwaitingRelayApproval
        || !previousRelayPendingCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    guard wasWaiting else {
        return RelayApprovalTransition(awaitingRelayApproval: false, shouldEnterWorkspace: false)
    }
    if isOnConnectRoute && !incomingDemoMode && incomingPhase == "connected" {
        return RelayApprovalTransition(awaitingRelayApproval: false, shouldEnterWorkspace: true)
    }
    let terminated = incomingDemoMode
        || incomingPhase == "disconnected"
        || incomingPhase == "expired"
    return RelayApprovalTransition(
        awaitingRelayApproval: !terminated && isOnConnectRoute,
        shouldEnterWorkspace: false
    )
}
