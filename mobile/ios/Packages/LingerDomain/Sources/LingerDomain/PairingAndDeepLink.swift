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
    private static let maxRelayDataQueryValueLength = maxUriLength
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
        guard !rawInput.isEmpty, rawInput.utf8.count <= maxUriLength else { return nil }
        let trimmedWs = trimGoSpace(rawInput)
        guard !trimmedWs.isEmpty else { return nil }

        // Support raw QR Relay JSON (including pretty-printed JSON with newlines/tabs)
        // pasted directly into the manual connect field. Validate raw JSON before
        // Dictionary decoding so duplicate or non-canonical keys cannot be collapsed.
        if trimmedWs.utf8.first == 0x7B && trimmedWs.utf8.last == 0x7D {
            guard validateStrictRelayPairingJson(trimmedWs),
                  let jsonValue = try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: Data(trimmedWs.utf8)),
                  let compactData = try? CoreBridgeCodec.encoder.encode(jsonValue)
            else { return nil }
            let encoded = base64UrlEncode(compactData)
            let wrapped = "lingerx://pair?d=\(encoded)"
            guard wrapped.utf8.count <= maxUriLength else { return nil }
            return parseRelayPayload(rawUri: wrapped, encoded: encoded)
        }

        guard !containsUnsafeChars(rawInput) else { return nil }
        let trimmed = trimAsciiSpaces(rawInput)
        guard hasValidBasicShape(trimmed) else { return nil }

        let trimmedBytes = Array(trimmed.utf8)
        guard let schemeSep = findAsciiSubsequence(trimmedBytes, [0x3A, 0x2F, 0x2F]), schemeSep > 0 else {
            return nil
        }
        let scheme = utf8SliceString(trimmedBytes[..<schemeSep]).lowercased()
        guard scheme == "lingerx" || scheme == "linger" else { return nil }

        let afterScheme = trimmedBytes[(schemeSep + 3)...]
        guard let queryIdx = afterScheme.firstIndex(of: 0x3F) else { return nil } // '?'

        let authorityAndPath = afterScheme[..<queryIdx]
        if authorityAndPath.contains(0x40) || authorityAndPath.contains(0x3A) || authorityAndPath.contains(0x5C) {
            return nil
        }

        let hostPart: String
        let pathPart: String
        if let slashIdx = authorityAndPath.firstIndex(of: 0x2F) { // '/'
            hostPart = utf8SliceString(authorityAndPath[..<slashIdx])
            pathPart = utf8SliceString(authorityAndPath[slashIdx...])
        } else {
            hostPart = utf8SliceString(authorityAndPath)
            pathPart = ""
        }
        guard hostPart.lowercased() == "pair" else { return nil }
        guard pathPart.isEmpty || pathPart == "/" else { return nil }

        let rawQueryBytes = afterScheme[(queryIdx + 1)...]
        guard let params = parseStrictQueryBytes(rawQueryBytes) else { return nil }

        if let relayData = params[[0x64]] { // "d"
            guard params.count == 1 else { return nil }
            return parseRelayPayload(rawUri: trimmed, encoded: relayData)
        }
        return parseCompanionPayload(rawUri: trimmed, params: params)
    }

    /// Classifies user-pasted manual input: pairing URI, raw Relay QR JSON, or host URL.
    public static func classifyManualInput(_ rawInput: String) -> ManualPairingInput {
        guard !rawInput.isEmpty, rawInput.utf8.count <= maxUriLength else { return .invalid }
        let trimmed = trimGoSpace(rawInput)
        guard !trimmed.isEmpty, trimmed.utf8.count <= maxUriLength else { return .invalid }

        if let parsed = parse(rawInput) {
            return parsed.isRelayUri
                ? .relayUri(parsed.rawUri, parsed)
                : .companionUri(parsed.rawUri, parsed)
        }

        let lower = trimmed.lowercased()
        if lower.hasPrefix("linger://") || lower.hasPrefix("lingerx://") || trimmed.utf8.first == 0x7B {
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
        let trimmed = trimGoSpace(rawUri)
        guard hasValidBasicShape(trimmed) else { return false }
        let trimmedBytes = Array(trimmed.utf8)
        guard let schemeSep = findAsciiSubsequence(trimmedBytes, [0x3A, 0x2F, 0x2F]), schemeSep > 0 else {
            return false
        }
        let scheme = utf8SliceString(trimmedBytes[..<schemeSep]).lowercased()
        guard scheme == "lingerx" || scheme == "linger" else { return false }

        let afterScheme = trimmedBytes[(schemeSep + 3)...]
        let authorityAndPath: ArraySlice<UInt8>
        if let qIdx = afterScheme.firstIndex(of: 0x3F) {
            authorityAndPath = afterScheme[..<qIdx]
        } else {
            authorityAndPath = afterScheme
        }
        if authorityAndPath.contains(0x40) || authorityAndPath.contains(0x5C) { return false }

        let authority: String
        let path: String
        if let slashIdx = authorityAndPath.firstIndex(of: 0x2F) {
            authority = utf8SliceString(authorityAndPath[..<slashIdx]).lowercased()
            path = utf8SliceString(authorityAndPath[(slashIdx + 1)...])
        } else {
            authority = utf8SliceString(authorityAndPath).lowercased()
            path = ""
        }
        if authority.isEmpty || authority.utf8.contains(0x3A) { return false }

        if authority == "pair" {
            return parse(rawUri) != nil
        }
        guard supportedNonPairHosts.contains(authority) else { return false }

        let lowerPath = path.lowercased()
        let pathSegments = path.split(separator: "/").map(String.init)
        if pathSegments.contains(".") || pathSegments.contains("..")
            || lowerPath.contains("%2e") || lowerPath.contains("%2f") || lowerPath.contains("%5c")
        {
            return false
        }
        if authority == "room" || authority == "helper" {
            let nonEmpty = pathSegments.filter { !trimGoSpace($0).isEmpty }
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
        guard !encoded.isEmpty else { return nil }
        guard let decodedBytes = decodeBase64Url(encoded) else { return nil }
        guard let jsonText = String(data: decodedBytes, encoding: .utf8) else { return nil }
        guard validateStrictRelayPairingJson(jsonText) else { return nil }
        guard let jsonValue = try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: decodedBytes),
              let obj = jsonValue.objectValue
        else { return nil }

        guard let rawVersion = obj["v"], case .integer(1) = rawVersion else { return nil }

        let hostKeyField = readOptionalJsonString(obj, key: "host_key")
        guard hostKeyField.ok else { return nil }
        let hostKeyStr = hostKeyField.value ?? ""
        guard !containsUnsafeChars(hostKeyStr) else { return nil }
        let rawHostKey = trimGoSpace(hostKeyStr)
        guard let hostKeyBytes = decode32ByteKey(rawHostKey) else { return nil }

        let inviteField = readOptionalJsonString(obj, key: "invite")
        guard inviteField.ok else { return nil }
        let inviteStr = inviteField.value ?? ""
        guard !containsUnsafeChars(inviteStr) else { return nil }
        let invite = trimGoSpace(inviteStr)
        guard isSafeToken(invite) else { return nil }

        let nameField = readOptionalJsonString(obj, key: "name")
        guard nameField.ok else { return nil }
        let nameStr = nameField.value ?? ""
        guard !containsUnsafeChars(nameStr) else { return nil }
        let rawName = trimGoSpace(nameStr)

        let expiresField = readOptionalJsonString(obj, key: "expires_at")
        guard expiresField.ok, !containsUnsafeChars(expiresField.value ?? "") else { return nil }

        let singleRelayField = readOptionalJsonString(obj, key: "relay")
        guard singleRelayField.ok else { return nil }
        let singleRelayStr = singleRelayField.value ?? ""
        guard !containsUnsafeChars(singleRelayStr) else { return nil }
        let singleRelay = trimGoSpace(singleRelayStr).trimmingTrailingSlashes()
        if !singleRelay.isEmpty && !isValidEndpointUrl(singleRelay) { return nil }

        var relayUrls: [String] = []
        if let rawRelays = obj["relays"], rawRelays != .null {
            guard case .array(let relays) = rawRelays else { return nil }
            var seenPinSetsByKey: [String: [String]] = [:]
            var seenStaticKeysByKey: [String: String] = [:]
            for item in relays {
                guard case .object(let entry) = item else { return nil }
                let idField = readOptionalJsonString(entry, key: "id")
                let labelField = readOptionalJsonString(entry, key: "label")
                let urlField = readOptionalJsonString(entry, key: "url")
                let staticKeyField = readOptionalJsonString(entry, key: "static_public_key")
                guard idField.ok, labelField.ok, urlField.ok, staticKeyField.ok else { return nil }

                let idStr = idField.value ?? ""
                let labelStr = labelField.value ?? ""
                let urlStr = urlField.value ?? ""
                let staticKeyStr = staticKeyField.value ?? ""
                guard !containsUnsafeChars(idStr),
                      !containsUnsafeChars(labelStr),
                      !containsUnsafeChars(urlStr),
                      !containsUnsafeChars(staticKeyStr)
                else { return nil }

                var canonicalPins: [String] = []
                if let rawPins = entry["spki_pins"], rawPins != .null {
                    guard case .array(let pinsArr) = rawPins else { return nil }
                    for pinItem in pinsArr {
                        guard case .string(let pinStr) = pinItem,
                              !containsUnsafeChars(pinStr),
                              let digest = parseSpkiPin(pinStr)
                        else { return nil }
                        canonicalPins.append(base64UrlEncode(digest))
                    }
                }
                let hasPins = !canonicalPins.isEmpty

                let id = trimGoSpace(idStr)
                let url = trimGoSpace(urlStr).trimmingTrailingSlashes()
                let staticKey = trimGoSpace(staticKeyStr)
                if url.isEmpty {
                    if hasPins || !staticKey.isEmpty { return nil }
                    continue
                }
                guard isValidEndpointUrl(url),
                      let canonEndpointKey = normalizeRelayEndpointKey(url)
                else { return nil }
                if hasPins {
                    let lower = url.lowercased()
                    guard lower.hasPrefix("wss://") || lower.hasPrefix("https://") else { return nil }
                    let canonPinSet = Array(Set(canonicalPins)).sorted()
                    if let existingPins = seenPinSetsByKey[canonEndpointKey] {
                        guard existingPins == canonPinSet else { return nil }
                    } else {
                        seenPinSetsByKey[canonEndpointKey] = canonPinSet
                    }
                }
                if !staticKey.isEmpty {
                    guard let decodedKey = decode32ByteKey(staticKey) else { return nil }
                    let canonStaticKey = base64UrlEncode(decodedKey)
                    if let existingKey = seenStaticKeysByKey[canonEndpointKey] {
                        guard existingKey == canonStaticKey else { return nil }
                    } else {
                        seenStaticKeysByKey[canonEndpointKey] = canonStaticKey
                    }
                }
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
                guard case .string(let rawUrl) = item,
                      !containsUnsafeChars(rawUrl)
                else { return nil }
                let url = trimGoSpace(rawUrl).trimmingTrailingSlashes()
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
                guard case .string(let rawUrl) = item,
                      !containsUnsafeChars(rawUrl)
                else { return nil }
                let url = trimGoSpace(rawUrl).trimmingTrailingSlashes()
                if !url.isEmpty {
                    guard isValidEndpointUrl(url) else { return nil }
                    if !vpnUrls.contains(url) { vpnUrls.append(url) }
                }
            }
        }

        guard !relayUrls.isEmpty || !lanUrls.isEmpty || !vpnUrls.isEmpty else { return nil }

        let hostName = truncateUtf8Bytes(rawName.isEmpty ? "Desktop" : rawName, maxBytes: 128)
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

    private static func queryParam(_ params: [[UInt8]: String], _ key: String) -> String? {
        params[Array(key.utf8)]
    }

    private static func parseCompanionPayload(rawUri: String, params: [[UInt8]: String]) -> PendingPairConfirmation? {
        guard trimGoSpace(queryParam(params, "v") ?? "") == "1" else { return nil }

        let host = trimGoSpace(queryParam(params, "host") ?? "")
        guard isValidHost(host) else { return nil }

        let portStr = trimGoSpace(queryParam(params, "port") ?? "")
        let port: Int
        if portStr.isEmpty {
            port = defaultCompanionPort
        } else {
            guard let parsed = parseStrictPort(portStr) else { return nil }
            port = parsed
        }

        let tlsEnabled: Bool
        switch trimGoSpace(queryParam(params, "tls") ?? "") {
        case "1", "true": tlsEnabled = true
        case "0", "false": tlsEnabled = false
        default: return nil
        }

        let code = trimGoSpace(queryParam(params, "code") ?? "")
        guard isSafeToken(code) else { return nil }

        let fpRaw = trimGoSpace(queryParam(params, "fp") ?? "")
        let fpShort: String?
        if !fpRaw.isEmpty {
            guard let digest = decodeSpkiFingerprint(fpRaw) else { return nil }
            fpShort = formatGroupedHex(digest)
        } else {
            if tlsEnabled { return nil }
            fpShort = nil
        }

        let tsHost = trimGoSpace(queryParam(params, "ts") ?? "")
        if !tsHost.isEmpty && !isValidHost(tsHost) { return nil }

        let relayUrl = trimGoSpace(queryParam(params, "relay") ?? "").trimmingTrailingSlashes()
        if !relayUrl.isEmpty && !isValidEndpointUrl(relayUrl) { return nil }

        let hostKeyRaw = trimGoSpace(queryParam(params, "host_key") ?? "")
        let keyShort: String?
        if !hostKeyRaw.isEmpty {
            guard let keyBytes = decode32ByteKey(hostKeyRaw) else { return nil }
            keyShort = formatGroupedHex(sha256(keyBytes))
        } else {
            keyShort = nil
        }

        let rawName = trimGoSpace(queryParam(params, "name") ?? "")
        let name = truncateUtf8Bytes(rawName.isEmpty ? host : rawName, maxBytes: 128)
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

    private static func isGoSpaceScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return v == 0x20
            || (v >= 0x09 && v <= 0x0D)
            || v == 0x85
            || v == 0xA0
            || v == 0x1680
            || (v >= 0x2000 && v <= 0x200A)
            || v == 0x2028
            || v == 0x2029
            || v == 0x202F
            || v == 0x205F
            || v == 0x3000
    }

    internal static func trimGoSpace(_ raw: String) -> String {
        let scalars = raw.unicodeScalars
        var start = scalars.startIndex
        var end = scalars.endIndex
        while start < end && isGoSpaceScalar(scalars[start]) {
            start = scalars.index(after: start)
        }
        while end > start {
            let prev = scalars.index(before: end)
            if !isGoSpaceScalar(scalars[prev]) { break }
            end = prev
        }
        return String(raw[start ..< end])
    }

    private static func truncateUtf8Bytes(_ s: String, maxBytes: Int) -> String {
        guard maxBytes > 0, !s.isEmpty else { return "" }
        let scalars = s.unicodeScalars
        var totalBytes = 0
        var end = scalars.startIndex
        while end < scalars.endIndex {
            let v = scalars[end].value
            let utf8Len: Int
            if v <= 0x7F {
                utf8Len = 1
            } else if v <= 0x7FF {
                utf8Len = 2
            } else if v <= 0xFFFF {
                utf8Len = 3
            } else {
                utf8Len = 4
            }
            if totalBytes + utf8Len > maxBytes { break }
            totalBytes += utf8Len
            end = scalars.index(after: end)
        }
        return String(s[scalars.startIndex ..< end])
    }

    private static func trimAsciiSpaces(_ raw: String) -> String {
        let bytes = Array(raw.utf8)
        var start = 0
        var end = bytes.count
        while start < end && bytes[start] == 0x20 {
            start += 1
        }
        while end > start && bytes[end - 1] == 0x20 {
            end -= 1
        }
        return utf8SliceString(bytes[start ..< end])
    }

    private static func utf8SliceString(_ slice: ArraySlice<UInt8>) -> String {
        String(decoding: slice, as: UTF8.self)
    }

    private static func findAsciiSubsequence(_ bytes: [UInt8], _ needle: [UInt8]) -> Int? {
        guard !needle.isEmpty, bytes.count >= needle.count else { return nil }
        let limit = bytes.count - needle.count
        for i in 0 ... limit {
            var matched = true
            for j in 0 ..< needle.count {
                if bytes[i + j] != needle[j] {
                    matched = false
                    break
                }
            }
            if matched { return i }
        }
        return nil
    }

    private static func lowerScalarsUTF8(_ s: String) -> [UInt8] {
        var out: [UInt8] = []
        out.reserveCapacity(s.utf8.count)
        for scalar in s.unicodeScalars {
            out.append(contentsOf: String(scalar).lowercased().utf8)
        }
        return out
    }

    private static func hasValidBasicShape(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.utf8.count <= maxUriLength else { return false }
        if raw.utf8.contains(0x23) { return false } // '#'
        return !containsUnsafeChars(raw)
    }

    private static func hexNibble(_ b: UInt8) -> UInt8? {
        if b >= 0x30 && b <= 0x39 { return b - 0x30 }
        if b >= 0x61 && b <= 0x66 { return b - 0x61 + 10 }
        if b >= 0x41 && b <= 0x46 { return b - 0x41 + 10 }
        return nil
    }

    private static func isValidStrictUTF8(_ bytes: [UInt8]) -> Bool {
        var i = 0
        let n = bytes.count
        while i < n {
            let b0 = bytes[i]
            if b0 < 0x80 {
                i += 1
            } else if b0 >= 0xC2 && b0 <= 0xDF {
                guard i + 1 < n else { return false }
                let b1 = bytes[i + 1]
                guard (b1 & 0xC0) == 0x80 else { return false }
                i += 2
            } else if b0 >= 0xE0 && b0 <= 0xEF {
                guard i + 2 < n else { return false }
                let b1 = bytes[i + 1]
                let b2 = bytes[i + 2]
                guard (b1 & 0xC0) == 0x80, (b2 & 0xC0) == 0x80 else { return false }
                if b0 == 0xE0 && b1 < 0xA0 { return false } // overlong
                if b0 == 0xED && b1 >= 0xA0 { return false } // UTF-16 surrogates U+D800..U+DFFF
                i += 3
            } else if b0 >= 0xF0 && b0 <= 0xF4 {
                guard i + 3 < n else { return false }
                let b1 = bytes[i + 1]
                let b2 = bytes[i + 2]
                let b3 = bytes[i + 3]
                guard (b1 & 0xC0) == 0x80, (b2 & 0xC0) == 0x80, (b3 & 0xC0) == 0x80 else { return false }
                if b0 == 0xF0 && b1 < 0x90 { return false } // overlong
                if b0 == 0xF4 && b1 > 0x8F { return false } // > U+10FFFF
                i += 4
            } else {
                return false
            }
        }
        return true
    }

    private static func decodeStrictQueryComponentBytes(_ rawBytes: ArraySlice<UInt8>) -> ([UInt8], String)? {
        var outBytes: [UInt8] = []
        outBytes.reserveCapacity(rawBytes.count)
        var i = rawBytes.startIndex
        while i < rawBytes.endIndex {
            let b = rawBytes[i]
            if b == 0x2B { // '+'
                outBytes.append(0x20)
                i += 1
            } else if b == 0x25 { // '%'
                guard i + 2 < rawBytes.endIndex,
                      let hi = hexNibble(rawBytes[i + 1]),
                      let lo = hexNibble(rawBytes[i + 2])
                else { return nil }
                outBytes.append((hi << 4) | lo)
                i += 3
            } else {
                outBytes.append(b)
                i += 1
            }
        }
        guard isValidStrictUTF8(outBytes),
              let decoded = String(bytes: outBytes, encoding: .utf8)
        else { return nil }
        return (outBytes, decoded)
    }

    private static func parseStrictQueryBytes(_ rawQueryBytes: ArraySlice<UInt8>) -> [[UInt8]: String]? {
        guard !rawQueryBytes.isEmpty else { return nil }
        let parts = rawQueryBytes.split(separator: 0x26, omittingEmptySubsequences: false) // '&'
        guard !parts.isEmpty, parts.count <= maxQueryParams else { return nil }
        var out: [[UInt8]: String] = [:]
        var seenLower = Set<[UInt8]>()
        for part in parts {
            guard !part.isEmpty, !part.contains(0x3B) else { return nil } // ';'
            let rawKeyBytes: ArraySlice<UInt8>
            let rawValBytes: ArraySlice<UInt8>
            if let eqIdx = part.firstIndex(of: 0x3D) { // '='
                rawKeyBytes = part[..<eqIdx]
                rawValBytes = part[(eqIdx + 1)...]
            } else {
                rawKeyBytes = part
                rawValBytes = part[part.endIndex ..< part.endIndex]
            }
            guard let (keyBytes, key) = decodeStrictQueryComponentBytes(rawKeyBytes),
                  let (valBytes, value) = decodeStrictQueryComponentBytes(rawValBytes)
            else { return nil }
            let maxValBytes = keyBytes == [0x64] ? maxRelayDataQueryValueLength : maxQueryValueLength
            guard !keyBytes.isEmpty,
                  keyBytes.count <= maxQueryKeyLength,
                  valBytes.count <= maxValBytes,
                  !containsUnsafeChars(key),
                  !containsUnsafeChars(value)
            else { return nil }
            let lowerKeyBytes = lowerScalarsUTF8(key)
            guard seenLower.insert(lowerKeyBytes).inserted else { return nil }
            out[keyBytes] = value
        }
        return out
    }

    private static func isBase64UrlByte(_ b: UInt8) -> Bool {
        (b >= 0x41 && b <= 0x5A)
            || (b >= 0x61 && b <= 0x7A)
            || (b >= 0x30 && b <= 0x39)
            || b == 0x2D // '-'
            || b == 0x5F // '_'
    }

    private static func isStdBase64Byte(_ b: UInt8) -> Bool {
        (b >= 0x41 && b <= 0x5A)
            || (b >= 0x61 && b <= 0x7A)
            || (b >= 0x30 && b <= 0x39)
            || b == 0x2B // '+'
            || b == 0x2F // '/'
    }

    public static func decodeBase64Url(_ raw: String) -> Data? {
        let bytes = Array(raw.utf8)
        guard !bytes.isEmpty else { return nil }
        var padIdx: Int = -1
        for i in 0 ..< bytes.count {
            let b = bytes[i]
            if isBase64UrlByte(b) {
                if padIdx >= 0 { return nil }
            } else if b == 0x3D { // '='
                if padIdx < 0 { padIdx = i }
            } else {
                return nil
            }
        }
        if padIdx >= 0 {
            guard bytes.count % 4 == 0 else { return nil }
            let padCount = bytes.count - padIdx
            guard padCount == 1 || padCount == 2 else { return nil }
        } else if bytes.count % 4 == 1 {
            return nil
        }

        var s = raw
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        if padIdx < 0 {
            let rem = bytes.count % 4
            if rem == 2 {
                s += "=="
            } else if rem == 3 {
                s += "="
            }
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
        guard fp.utf8.count == 43, !fp.contains("=") else { return nil }
        guard let bytes = decodeBase64Url(fp), bytes.count == 32 else { return nil }
        return bytes
    }

    private static func stripSpkiPinPrefix(_ trimmed: String) -> String {
        if trimmed.hasPrefix("sha256//") {
            let rest = String(trimmed.dropFirst("sha256//".count))
            if rest.utf8.count == 43 && rest.hasSuffix("=") {
                return "/\(rest)"
            }
            return rest
        }
        if trimmed.hasPrefix("sha256/") {
            return String(trimmed.dropFirst("sha256/".count))
        }
        if trimmed.hasPrefix("sha256:") {
            return String(trimmed.dropFirst("sha256:".count))
        }
        return trimmed
    }

    private static func decodeHex32(_ raw: String) -> Data? {
        let bytes = Array(raw.utf8)
        guard bytes.count == 64 else { return nil }
        var out = Data(capacity: 32)
        var i = 0
        while i < 64 {
            guard let hi = hexNibble(bytes[i]), let lo = hexNibble(bytes[i + 1]) else {
                return nil
            }
            out.append((hi << 4) | lo)
            i += 2
        }
        return out
    }

    private static func parseSpkiPin(_ raw: String) -> Data? {
        guard !containsUnsafeChars(raw) else { return nil }
        let trimmed = stripSpkiPinPrefix(trimGoSpace(raw))
        let bytes = Array(trimmed.utf8)
        guard !bytes.isEmpty else { return nil }
        let digest: Data?
        switch bytes.count {
        case 43:
            guard bytes.allSatisfy(isBase64UrlByte) else { return nil }
            digest = decodeBase64Url(trimmed)
        case 44:
            guard bytes[43] == 0x3D, bytes[0 ..< 43].allSatisfy(isStdBase64Byte) else { return nil }
            digest = Data(base64Encoded: trimmed)
        case 64:
            digest = decodeHex32(trimmed)
        default:
            return nil
        }
        guard let decoded = digest, decoded.count == 32 else { return nil }
        return decoded
    }

    private static func decode32ByteKey(_ raw: String) -> Data? {
        guard !raw.isEmpty, !containsUnsafeChars(raw) else { return nil }
        let bytes = Array(raw.utf8)
        switch bytes.count {
        case 64:
            return decodeHex32(raw)
        case 43:
            if bytes.allSatisfy(isBase64UrlByte) {
                guard let decoded = decodeBase64Url(raw), decoded.count == 32 else { return nil }
                return decoded
            }
            if bytes.allSatisfy(isStdBase64Byte) {
                guard let decoded = Data(base64Encoded: raw + "="), decoded.count == 32 else { return nil }
                return decoded
            }
            return nil
        case 44:
            guard bytes[43] == 0x3D else { return nil }
            let body = bytes[0 ..< 43]
            if body.allSatisfy(isBase64UrlByte) {
                guard let decoded = decodeBase64Url(raw), decoded.count == 32 else { return nil }
                return decoded
            }
            if body.allSatisfy(isStdBase64Byte) {
                guard let decoded = Data(base64Encoded: raw), decoded.count == 32 else { return nil }
                return decoded
            }
            return nil
        default:
            return nil
        }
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

    private static func parseStrictPort(_ portPart: String) -> Int? {
        let bytes = Array(portPart.utf8)
        guard !bytes.isEmpty, bytes.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
        var firstNonZero = 0
        while firstNonZero < bytes.count && bytes[firstNonZero] == 0x30 {
            firstNonZero += 1
        }
        let digitCount = bytes.count - firstNonZero
        guard digitCount >= 1 && digitCount <= 5 else { return nil }
        var value = 0
        for i in firstNonZero ..< bytes.count {
            value = value * 10 + Int(bytes[i] - 0x30)
        }
        guard (1 ... 65535).contains(value) else { return nil }
        return value
    }

    private static func parseIpv6(_ raw: String) -> [UInt16]? {
        let rawBytes = Array(raw.utf8)
        guard !rawBytes.isEmpty, rawBytes.count <= 253, raw.contains(":") else { return nil }
        for b in rawBytes {
            let ok = (b >= 0x30 && b <= 0x39)
                || (b >= 0x61 && b <= 0x66)
                || (b >= 0x41 && b <= 0x46)
                || b == 0x3A // ':'
                || b == 0x2E // '.'
            if !ok { return nil }
        }
        let leftPart: String
        let rightPart: String?
        if let range = raw.range(of: "::") {
            let rest = raw[range.upperBound...]
            if rest.contains("::") { return nil }
            leftPart = String(raw[..<range.lowerBound])
            rightPart = String(rest)
        } else {
            leftPart = raw
            rightPart = nil
        }
        if leftPart.hasPrefix(":") || leftPart.hasSuffix(":") { return nil }
        if let rp = rightPart, rp.hasPrefix(":") || rp.hasSuffix(":") { return nil }

        func parseSegmentGroups(_ segment: String, allowIpv4Tail: Bool) -> [UInt16]? {
            if segment.isEmpty { return [] }
            let tokens = segment.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
            var groups: [UInt16] = []
            groups.reserveCapacity(tokens.count + 1)
            for (idx, tok) in tokens.enumerated() {
                guard !tok.isEmpty else { return nil }
                if tok.contains(".") {
                    guard allowIpv4Tail, idx == tokens.count - 1, let octets = parseIpv4(tok) else {
                        return nil
                    }
                    groups.append(UInt16((octets[0] << 8) | octets[1]))
                    groups.append(UInt16((octets[2] << 8) | octets[3]))
                } else {
                    let tBytes = Array(tok.utf8)
                    guard tBytes.count <= 4 else { return nil }
                    var val: UInt16 = 0
                    for b in tBytes {
                        guard let n = hexNibble(b) else { return nil }
                        val = (val << 4) | UInt16(n)
                    }
                    groups.append(val)
                }
            }
            return groups
        }

        guard let leftGroups = parseSegmentGroups(leftPart, allowIpv4Tail: rightPart == nil) else {
            return nil
        }
        let rightGroups: [UInt16]
        if let rp = rightPart {
            guard let parsedRight = parseSegmentGroups(rp, allowIpv4Tail: true) else { return nil }
            rightGroups = parsedRight
        } else {
            rightGroups = []
        }

        if rightPart == nil {
            guard leftGroups.count == 8 else { return nil }
            return leftGroups
        }
        let missing = 8 - leftGroups.count - rightGroups.count
        guard missing >= 1 else { return nil }
        var out = leftGroups
        out.append(contentsOf: repeatElement(UInt16(0), count: missing))
        out.append(contentsOf: rightGroups)
        return out
    }

    private static func canonicalizeIpv6(_ hextets: [UInt16]) -> String {
        if hextets[0] == 0 && hextets[1] == 0 && hextets[2] == 0
            && hextets[3] == 0 && hextets[4] == 0 && hextets[5] == 0xFFFF
        {
            let a = Int(hextets[6] >> 8)
            let b = Int(hextets[6] & 0xFF)
            let c = Int(hextets[7] >> 8)
            let d = Int(hextets[7] & 0xFF)
            return "::ffff:\(a).\(b).\(c).\(d)"
        }
        var bestStart = -1
        var bestLen = 1
        var i = 0
        while i < 8 {
            if hextets[i] == 0 {
                let start = i
                while i < 8 && hextets[i] == 0 { i += 1 }
                let len = i - start
                if len > bestLen {
                    bestStart = start
                    bestLen = len
                }
            } else {
                i += 1
            }
        }
        var result = ""
        var idx = 0
        while idx < 8 {
            if idx == bestStart {
                result += "::"
                idx += bestLen
            } else {
                if !result.isEmpty && !result.hasSuffix(":") {
                    result += ":"
                }
                result += String(hextets[idx], radix: 16)
                idx += 1
            }
        }
        return result
    }

    private static func isValidNonIpv6Host(_ host: String) -> Bool {
        guard !host.isEmpty, host.utf8.count <= 253, !containsUnsafeChars(host) else { return false }
        for scalar in host.unicodeScalars {
            if scalar.value <= 0x20 || "/\\@?#:[]".unicodeScalars.contains(scalar) {
                return false
            }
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

    public static func isValidHost(_ host: String) -> Bool {
        guard !host.isEmpty, host.utf8.count <= 253, !containsUnsafeChars(host) else { return false }
        for scalar in host.unicodeScalars {
            if scalar.value <= 0x20 || "/\\@?#[]".unicodeScalars.contains(scalar) {
                return false
            }
        }
        if host.contains(":") {
            return parseIpv6(host) != nil
        }
        return isValidNonIpv6Host(host)
    }

    private struct EndpointUrlParts {
        let scheme: String
        let canonicalHost: String
        let isIpv6: Bool
        let port: Int?
    }

    private static func hasDisallowedEndpointPathQueryChars(_ bytes: ArraySlice<UInt8>) -> Bool {
        for b in bytes {
            switch b {
            case 0x20, 0x22, 0x23, 0x3C, 0x3E, 0x5B, 0x5C, 0x5D, 0x5E, 0x60, 0x7B, 0x7C, 0x7D:
                return true
            default:
                continue
            }
        }
        return false
    }

    private static func hasValidPercentEscapes(_ bytes: ArraySlice<UInt8>) -> Bool {
        var i = bytes.startIndex
        while i < bytes.endIndex {
            if bytes[i] == 0x25 { // '%'
                guard i + 2 < bytes.endIndex,
                      hexNibble(bytes[i + 1]) != nil,
                      hexNibble(bytes[i + 2]) != nil
                else { return false }
                i += 3
            } else {
                i += 1
            }
        }
        return true
    }

    private static func parseEndpointUrlParts(_ raw: String) -> EndpointUrlParts? {
        guard !raw.isEmpty, !containsUnsafeChars(raw) else { return nil }
        let rawBytes = Array(raw.utf8)
        if rawBytes.contains(0x20) || rawBytes.contains(0x5C) || rawBytes.contains(0x23) { return nil }
        guard let schemeSep = findAsciiSubsequence(rawBytes, [0x3A, 0x2F, 0x2F]), schemeSep > 0 else {
            return nil
        }
        let scheme = utf8SliceString(rawBytes[..<schemeSep]).lowercased()
        guard scheme == "ws" || scheme == "wss" || scheme == "http" || scheme == "https" else {
            return nil
        }

        let afterScheme = rawBytes[(schemeSep + 3)...]
        let authorityBytes: ArraySlice<UInt8>
        let pathAndQueryBytes: ArraySlice<UInt8>
        if let splitIdx = afterScheme.firstIndex(where: { $0 == 0x2F || $0 == 0x3F }) {
            authorityBytes = afterScheme[..<splitIdx]
            pathAndQueryBytes = afterScheme[splitIdx...]
        } else {
            authorityBytes = afterScheme
            pathAndQueryBytes = afterScheme[afterScheme.endIndex ..< afterScheme.endIndex]
        }
        guard !authorityBytes.isEmpty, !authorityBytes.contains(0x40) else { return nil }

        let canonicalHost: String
        let isIpv6: Bool
        let afterHostBytes: ArraySlice<UInt8>
        if authorityBytes.first == 0x5B { // '['
            guard let closeIdx = authorityBytes.firstIndex(of: 0x5D) else { return nil } // ']'
            let inner = utf8SliceString(authorityBytes[(authorityBytes.startIndex + 1) ..< closeIdx])
            guard let hextets = parseIpv6(inner) else { return nil }
            canonicalHost = canonicalizeIpv6(hextets)
            isIpv6 = true
            afterHostBytes = authorityBytes[(closeIdx + 1)...]
        } else {
            let hostPart: String
            if let colonIdx = authorityBytes.firstIndex(of: 0x3A) { // ':'
                hostPart = utf8SliceString(authorityBytes[..<colonIdx])
                afterHostBytes = authorityBytes[colonIdx...]
            } else {
                hostPart = utf8SliceString(authorityBytes)
                afterHostBytes = authorityBytes[authorityBytes.endIndex ..< authorityBytes.endIndex]
            }
            guard isValidNonIpv6Host(hostPart) else { return nil }
            let lowerHost = hostPart.lowercased()
            if lowerHost.hasSuffix(".") && !lowerHost.hasSuffix("..") {
                let candidate = String(lowerHost.dropLast())
                guard !candidate.isEmpty else { return nil }
                canonicalHost = parseIpv4(candidate) == nil ? candidate : lowerHost
            } else {
                canonicalHost = lowerHost
            }
            isIpv6 = false
        }

        let port: Int?
        if afterHostBytes.isEmpty {
            port = nil
        } else {
            guard afterHostBytes.first == 0x3A else { return nil } // ':'
            let portStr = utf8SliceString(afterHostBytes[(afterHostBytes.startIndex + 1)...])
            guard let parsedPort = parseStrictPort(portStr) else { return nil }
            port = parsedPort
        }

        if !pathAndQueryBytes.isEmpty {
            if hasDisallowedEndpointPathQueryChars(pathAndQueryBytes) || !hasValidPercentEscapes(pathAndQueryBytes) {
                return nil
            }
        }
        guard let components = URLComponents(string: raw),
              components.user == nil,
              components.password == nil,
              components.fragment == nil
        else { return nil }
        return EndpointUrlParts(scheme: scheme, canonicalHost: canonicalHost, isIpv6: isIpv6, port: port)
    }

    public static func isValidEndpointUrl(_ raw: String) -> Bool {
        parseEndpointUrlParts(raw) != nil
    }

    private static func normalizeRelayEndpointKey(_ raw: String) -> String? {
        guard let parts = parseEndpointUrlParts(raw) else { return nil }
        let normScheme: String
        switch parts.scheme {
        case "https": normScheme = "wss"
        case "http": normScheme = "ws"
        default: normScheme = parts.scheme
        }
        let effectivePort: Int?
        if (normScheme == "wss" && parts.port == 443) || (normScheme == "ws" && parts.port == 80) {
            effectivePort = nil
        } else {
            effectivePort = parts.port
        }
        let hostPart = parts.isIpv6 ? "[\(parts.canonicalHost)]" : parts.canonicalHost
        let hostPort = effectivePort.map { "\(hostPart):\($0)" } ?? hostPart
        return "\(normScheme)://\(hostPort)"
    }

    private static func extractUrlHost(_ raw: String) -> String {
        parseEndpointUrlParts(raw)?.canonicalHost
            ?? trimGoSpace(URLComponents(string: raw)?.host ?? "")
    }

    private static func formatHostPort(_ host: String, _ port: Int) -> String {
        let clean = trimGoSpace(host)
        let formatted = (clean.utf8.contains(0x3A) && clean.utf8.first != 0x5B) ? "[\(clean)]" : clean
        return "\(formatted):\(port)"
    }

    private static func isTailscaleHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[] \t\n\r")).lowercased()
        if host.hasSuffix(".ts.net") || host.hasPrefix("fd7a:115c:a1e0:") { return true }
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
            let pBytes = Array(p.utf8)
            guard !pBytes.isEmpty, pBytes.count <= 3 else { return nil }
            if pBytes.count > 1 && pBytes[0] == 0x30 { return nil }
            guard pBytes.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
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
        let bytes = Array(utf8)
        var end = bytes.count
        while end > 0 && bytes[end - 1] == 0x2F {
            end -= 1
        }
        return String(decoding: bytes[0 ..< end], as: UTF8.self)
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
        let trimmed = PairUriPreviewParser.trimGoSpace(rawUri)
        guard !trimmed.isEmpty else { return .ignored }

        let destination = DeepLinkRoutes.resolve(trimmed)
        if !coreReady || biometricLocked {
            if case .pair = destination {
                guard let preview = PairUriPreviewParser.parse(rawUri) else {
                    return .ignored
                }
                stashedDeepLink = preview.rawUri
                return .stashed
            }
            if PairUriPreviewParser.isAcceptableDeepLink(rawUri) {
                stashedDeepLink = trimmed
                return .stashed
            }
            return .ignored
        }

        switch destination {
        case .pair:
            guard let preview = PairUriPreviewParser.parse(rawUri) else {
                return .invalidPairLink
            }
            pendingPairConfirmation = preview
            return .stagePairConfirmation(preview)
        case .none:
            return .ignored
        default:
            guard PairUriPreviewParser.isAcceptableDeepLink(rawUri) else {
                return .ignored
            }
            return .routeNonPair(trimmed, destination)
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
        if !PairUriPreviewParser.trimGoSpace(corePendingPairUri).isEmpty {
            return offer(rawUri: corePendingPairUri, coreReady: true, biometricLocked: false)
        }
        if !PairUriPreviewParser.trimGoSpace(corePendingDeepLink).isEmpty {
            return offer(rawUri: corePendingDeepLink, coreReady: true, biometricLocked: false)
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
