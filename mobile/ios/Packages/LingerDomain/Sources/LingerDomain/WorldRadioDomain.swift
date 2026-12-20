import Foundation
import LingerCoreBridge
import zlib

// MARK: - World Radio Feature Configuration (App Store 5.2.3 Switch)

public struct WorldRadioFeatureConfig: Equatable, Sendable {
    public let worldRadioFeatureEnabled: Bool

    public init(worldRadioFeatureEnabled: Bool = true) {
        self.worldRadioFeatureEnabled = worldRadioFeatureEnabled
    }

    public static func fromBundle(_ bundle: Bundle = .main, overrideEnabled: Bool? = nil) -> WorldRadioFeatureConfig {
        if let overrideEnabled {
            return WorldRadioFeatureConfig(worldRadioFeatureEnabled: overrideEnabled)
        }
        if let plistFlag = bundle.object(forInfoDictionaryKey: "LingerWorldRadioPublicDirectoryEnabled") as? Bool {
            return WorldRadioFeatureConfig(worldRadioFeatureEnabled: plistFlag)
        }
        return WorldRadioFeatureConfig(worldRadioFeatureEnabled: true)
    }
}

// MARK: - World Radio Enums & Models

public enum WorldRadioLanguageFilterMode: String, CaseIterable, Sendable, Identifiable {
    case skipKnown = "skip_known"
    case whitelist = "whitelist"
    case all = "all"

    public var id: String { rawValue }
    public var wireId: String { rawValue }

    public static func fromWireId(_ raw: String?) -> WorldRadioLanguageFilterMode {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "whitelist", "learn": return .whitelist
        case "all": return .all
        default: return .skipKnown
        }
    }
}

public enum WorldRadioGlobeTheme: String, CaseIterable, Sendable, Identifiable {
    case nocturneBrass = "nocturne_brass"
    case dotscapeGlass = "dotscape_glass"
    case porcelainInk = "porcelain_ink"

    public var id: String { rawValue }
    public var wireId: String { rawValue }

    public static func fromWireId(_ raw: String?, isSystemDark: Bool = true) -> WorldRadioGlobeTheme {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "auto":
            return defaultForSystemTheme(isDark: isSystemDark)
        case "dotscape_glass", "dotscape-glass":
            return .dotscapeGlass
        case "porcelain_ink", "porcelain-ink":
            return .porcelainInk
        case "nocturne_brass", "nocturne-brass":
            return .nocturneBrass
        default:
            return .nocturneBrass
        }
    }

    public static func defaultForSystemTheme(isDark: Bool) -> WorldRadioGlobeTheme {
        isDark ? .nocturneBrass : .porcelainInk
    }
}

public enum WorldRadioPlaybackStatus: String, Equatable, Sendable {
    case idle
    case buffering
    case playing
    case paused
    case ambientLocal
    case offlineBlocked
    case error
}

public enum WorldRadioPlaybackReason: String, Equatable, Sendable {
    case none
    case nonHttpsBlocked
    case offlineAirgapped
    case streamRetrying
    case allRetriesFailed
    case directoryDisabledByoOnly
    case noMatchingStations
}

public enum WorldRadioNetworkMode: String, Equatable, Sendable {
    case idle
    case streamingHttps
    case localAmbient
    case offlineBlocked
}

public struct WorldRadioCountrySummary: Equatable, Identifiable, Sendable {
    public var id: String { countryCode }
    public let countryCode: String
    public let countryName: String
    public let stationCount: Int

    public init(countryCode: String, countryName: String, stationCount: Int) {
        self.countryCode = countryCode
        self.countryName = countryName
        self.stationCount = stationCount
    }
}

public extension WorldRadioStationDTO {
    /// Strict iOS public HTTPS stream eligibility check (ATS compliant + SSRF guarded).
    var isPlayableHTTPS: Bool {
        httpsReady && WorldRadioURLGuard.isSafeHttpsStreamUrl(url)
    }

    func toFavoriteDTO() -> WorldRadioFavoriteDTO {
        WorldRadioFavoriteDTO(
            stationUuid: stationUuid,
            name: name,
            countryCode: countryCode,
            city: city,
            lat: lat,
            lon: lon,
            streamUrl: url,
            httpsReady: isPlayableHTTPS
        )
    }
}

public extension WorldRadioFavoriteDTO {
    func toStation(isCustom: Bool = false) -> WorldRadioStationDTO {
        let code = countryCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        let isHttps = httpsReady && WorldRadioURLGuard.isSafeHttpsStreamUrl(streamUrl)
        return WorldRadioStationDTO(
            stationUuid: stationUuid,
            name: name,
            city: city.isEmpty ? (code.isEmpty ? "Custom" : code) : city,
            country: code.isEmpty ? "Custom" : code,
            countryCode: code,
            lat: lat,
            lon: lon,
            language: "",
            tags: isCustom ? ["custom", "byo"] : [],
            url: streamUrl,
            bitrate: 128,
            httpsReady: isHttps,
            isCustom: isCustom
        )
    }
}

public extension WorldRadioPreferencesDTO {
    var filterModeEnum: WorldRadioLanguageFilterMode {
        WorldRadioLanguageFilterMode.fromWireId(languageFilterMode)
    }

    func resolveGlobeTheme(isSystemDark: Bool) -> WorldRadioGlobeTheme {
        WorldRadioGlobeTheme.fromWireId(globeTheme, isSystemDark: isSystemDark)
    }
}

// MARK: - World Radio Offline SSRF / IMDS / Scheme Guard (1:1 port of WorldRadioUrlGuard.kt)

public enum WorldRadioURLGuard {
    public static let maxStreamURLBytes = 2048

    private static let metadataHosts: Set<String> = [
        "metadata.google.internal",
        "metadata.goog",
        "instance-data.ec2.internal",
        "metadata.azure.internal",
        "metadata.aws.internal",
    ]

    public static func isSafeHttpsStreamUrl(_ raw: String) -> Bool {
        validateHttpsStreamUrl(raw) != nil
    }

    public static func isSafeStreamUrl(_ raw: String, requireHttps: Bool = true) -> Bool {
        validateStreamUrl(raw, requireHttps: requireHttps) != nil
    }

    public static func validateHttpsStreamUrl(_ raw: String) -> String? {
        validateStreamUrl(raw, requireHttps: true)
    }

    public static func validateStreamUrl(_ raw: String, requireHttps: Bool = true) -> String? {
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: " "))
        guard !trimmed.isEmpty, trimmed.utf8.count <= maxStreamURLBytes else { return nil }
        for scalar in trimmed.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F || CharacterSet.whitespacesAndNewlines.contains(scalar) {
                return nil
            }
        }
        guard let schemeRange = trimmed.range(of: "://") else { return nil }
        let rawScheme = String(trimmed[..<schemeRange.lowerBound])
        let scheme = rawScheme.lowercased()
        if requireHttps {
            guard scheme == "https" else { return nil }
        } else {
            guard scheme == "https" || scheme == "http" else { return nil }
        }

        let afterScheme = String(trimmed[schemeRange.upperBound...])
        let authorityEnd = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? afterScheme.endIndex
        let rawAuthority = String(afterScheme[..<authorityEnd])
        guard !rawAuthority.isEmpty else { return nil }
        guard !rawAuthority.contains("@"), !rawAuthority.contains("%"), !rawAuthority.contains("\\") else {
            return nil
        }
        guard let rawHost = extractAndValidateAuthorityHost(rawAuthority), isPublicHostSyntax(rawHost) else {
            return nil
        }

        let canonical = scheme + String(trimmed[schemeRange.lowerBound...])
        guard canonical.utf8.count <= maxStreamURLBytes else { return nil }
        return canonical
    }

    public static func extractAndValidateAuthorityHost(_ rawAuthority: String) -> String? {
        if rawAuthority.hasPrefix("[") {
            guard let closeIdx = rawAuthority.firstIndex(of: "]") else { return nil }
            let startHost = rawAuthority.index(after: rawAuthority.startIndex)
            guard closeIdx > startHost else { return nil }
            let host = String(rawAuthority[startHost ..< closeIdx])
            let rest = String(rawAuthority[rawAuthority.index(after: closeIdx)...])
            if !rest.isEmpty {
                guard rest.hasPrefix(":"), isValidPort(String(rest.dropFirst())) else { return nil }
            }
            return host
        }
        if rawAuthority.contains("[") || rawAuthority.contains("]") { return nil }
        if let firstColon = rawAuthority.firstIndex(of: ":") {
            let afterColon = rawAuthority.index(after: firstColon)
            if rawAuthority[afterColon...].contains(":") { return nil }
            guard isValidPort(String(rawAuthority[afterColon...])) else { return nil }
            return String(rawAuthority[..<firstColon])
        }
        return rawAuthority
    }

    public static func isPublicHostSyntax(_ rawHost: String) -> Bool {
        let trimmed = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        for scalar in trimmed.unicodeScalars {
            if scalar.value <= 0x20 || scalar.value == 0x7F { return false }
        }
        if trimmed.contains("%") || trimmed.contains("\\") { return false }

        let normalized = normalizeHost(trimmed)
        guard !normalized.isEmpty, !isMetadataHostname(normalized) else { return false }

        if let ipv4 = parseCanonicalIPv4(normalized) {
            return isPublicIPv4(ipv4)
        }
        if let ipv6 = parseIPv6(normalized) {
            return isPublicIPv6(ipv6)
        }
        if normalized.contains(":") || normalized.contains("[") || normalized.contains("]") {
            return false
        }
        if isNonCanonicalNumericHost(normalized) { return false }
        if isLocalOrInternalHostname(normalized) { return false }
        guard normalized.contains(".") else { return false }
        if normalized.split(separator: ".", omittingEmptySubsequences: false).contains(where: \.isEmpty) {
            return false
        }
        return true
    }

    private static func isValidPort(_ rawPort: String) -> Bool {
        guard !rawPort.isEmpty, rawPort.count <= 5, rawPort.allSatisfy({ $0 >= "0" && $0 <= "9" }) else {
            return false
        }
        guard let port = Int(rawPort) else { return false }
        return (1 ... 65535).contains(port)
    }

    private static func normalizeHost(_ host: String) -> String {
        var s = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.count >= 2, s.hasPrefix("["), s.hasSuffix("]") {
            s = String(s.dropFirst().dropLast())
        }
        s = s.lowercased()
        while s.hasSuffix(".") { s.removeLast() }
        return s
    }

    private static func isMetadataHostname(_ normalized: String) -> Bool {
        metadataHosts.contains(normalized) || normalized.hasSuffix(".metadata.goog")
    }

    private static func isLocalOrInternalHostname(_ normalized: String) -> Bool {
        normalized.isEmpty
            || normalized == "localhost"
            || normalized.hasSuffix(".localhost")
            || normalized.hasSuffix(".local")
            || normalized.hasSuffix(".internal")
            || normalized.hasSuffix(".home.arpa")
            || isMetadataHostname(normalized)
    }

    private static func isNonCanonicalNumericHost(_ normalized: String) -> Bool {
        let parts = normalized.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard !parts.isEmpty, parts.count <= 4 else { return false }
        return parts.allSatisfy(isNumericIPLabel)
    }

    private static func isNumericIPLabel(_ label: String) -> Bool {
        guard !label.isEmpty else { return false }
        if label.hasPrefix("0x") {
            let hex = label.dropFirst(2)
            guard !hex.isEmpty else { return false }
            return hex.allSatisfy { ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }
        }
        return label.allSatisfy { $0 >= "0" && $0 <= "9" }
    }

    private static func parseCanonicalIPv4(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 4 else { return nil }
        var octets: [Int] = []
        octets.reserveCapacity(4)
        for part in parts {
            guard !part.isEmpty, part.count <= 3 else { return nil }
            if part.count > 1, part.first == "0" { return nil }
            guard part.allSatisfy({ $0 >= "0" && $0 <= "9" }), let val = Int(part), (0 ... 255).contains(val) else {
                return nil
            }
            octets.append(val)
        }
        return octets
    }

    private static func parseIPv6(_ host: String) -> [UInt8]? {
        guard host.contains(":"), !host.contains("%") else { return nil }
        let partsByDouble = host.components(separatedBy: "::")
        guard partsByDouble.count <= 2 else { return nil }
        let hasDoubleColon = partsByDouble.count == 2

        let leftParts: [String]
        let rightParts: [String]
        if hasDoubleColon {
            leftParts = partsByDouble[0].isEmpty ? [] : partsByDouble[0].split(separator: ":", omittingEmptySubsequences: false).map(String.init)
            rightParts = partsByDouble[1].isEmpty ? [] : partsByDouble[1].split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        } else {
            leftParts = host.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
            rightParts = []
        }

        guard let leftGroups = parseIPv6Groups(leftParts, allowTrailingIPv4: !hasDoubleColon),
              let rightGroups = parseIPv6Groups(rightParts, allowTrailingIPv4: true)
        else { return nil }

        let totalGroups = leftGroups.count + rightGroups.count
        if hasDoubleColon {
            guard totalGroups <= 7 else { return nil }
        } else {
            guard totalGroups == 8 else { return nil }
        }

        let missing = 8 - totalGroups
        var out = [UInt8](repeating: 0, count: 16)
        var pos = 0
        for g in leftGroups {
            out[pos] = UInt8((g >> 8) & 0xFF)
            out[pos + 1] = UInt8(g & 0xFF)
            pos += 2
        }
        pos += missing * 2
        for g in rightGroups {
            out[pos] = UInt8((g >> 8) & 0xFF)
            out[pos + 1] = UInt8(g & 0xFF)
            pos += 2
        }
        return out
    }

    private static func parseIPv6Groups(_ parts: [String], allowTrailingIPv4: Bool) -> [Int]? {
        var groups: [Int] = []
        groups.reserveCapacity(parts.count + 1)
        for (idx, part) in parts.enumerated() {
            guard !part.isEmpty else { return nil }
            if part.contains(".") {
                guard allowTrailingIPv4, idx == parts.count - 1, let ipv4 = parseCanonicalIPv4(part) else {
                    return nil
                }
                groups.append((ipv4[0] << 8) | ipv4[1])
                groups.append((ipv4[2] << 8) | ipv4[3])
            } else {
                guard part.count <= 4, let val = Int(part, radix: 16), (0 ... 0xFFFF).contains(val) else {
                    return nil
                }
                groups.append(val)
            }
        }
        return groups
    }

    private static func isPublicIPv4(_ o: [Int]) -> Bool {
        let (a, b, c, d) = (o[0], o[1], o[2], o[3])
        if a == 0 || a == 10 || a == 127 || a >= 224 { return false }
        if a == 100 && (64 ... 127).contains(b) { return false }
        if a == 100 && b == 100 && c == 100 && d == 200 { return false }
        if a == 169 && b == 254 { return false }
        if a == 172 && (16 ... 31).contains(b) { return false }
        if a == 192 && b == 0 && (c == 0 || c == 2) { return false }
        if a == 192 && b == 88 && c == 99 { return false }
        if a == 192 && b == 168 { return false }
        if a == 198 && (b == 18 || b == 19) { return false }
        if a == 198 && b == 51 && c == 100 { return false }
        if a == 203 && b == 0 && c == 113 { return false }
        return true
    }

    private static func isPublicIPv6(_ b: [UInt8]) -> Bool {
        guard b.count == 16 else { return false }
        if b[0 ..< 10].allSatisfy({ $0 == 0 }) && b[10] == 0xFF && b[11] == 0xFF {
            return isPublicIPv4([Int(b[12]), Int(b[13]), Int(b[14]), Int(b[15])])
        }
        if b[0 ..< 12].allSatisfy({ $0 == 0 }) { return false }
        if b[0 ..< 8].allSatisfy({ $0 == 0 }) && b[8] == 0xFF && b[9] == 0xFF && b[10] == 0 && b[11] == 0 { return false }
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xFF && b[3] == 0x9B && b[4 ..< 12].allSatisfy({ $0 == 0 }) { return false }
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xFF && b[3] == 0x9B && b[4] == 0x00 && b[5] == 0x01 { return false }
        if b[0] == 0x01 && b[1] == 0x00 && b[2 ..< 8].allSatisfy({ $0 == 0 }) { return false }
        if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x00 { return false }
        if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x02 && b[4] == 0x00 && b[5] == 0x00 { return false }
        if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && ((b[3] & 0xF0) == 0x10 || (b[3] & 0xF0) == 0x20) { return false }
        if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0D && b[3] == 0xB8 { return false }
        if b[0] == 0x20 && b[1] == 0x02 { return false }
        if b[0] == 0x3F && b[1] == 0xFF && (b[2] & 0xF0) == 0x00 { return false }
        if b[0] == 0x5F && b[1] == 0x00 { return false }
        if (b[0] & 0xFE) == 0xFC { return false }
        if b[0] == 0xFE && ((b[1] & 0xC0) == 0x80 || (b[1] & 0xC0) == 0xC0) { return false }
        if b[0] == 0xFF { return false }
        return true
    }
}

// MARK: - M3U / BYO HTTPS Stream Parser

public struct WorldRadioM3UParseResult: Equatable, Sendable {
    public let stations: [WorldRadioStationDTO]
    public let rejectedNonHttpsCount: Int
}

public enum WorldRadioM3UParser {
    public static func parse(_ rawInput: String, fallbackName: String = "") -> WorldRadioM3UParseResult {
        let lines = rawInput
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var stations: [WorldRadioStationDTO] = []
        var rejectedNonHttps = 0
        var pendingTitle: String?
        var seenUrls: Set<String> = []

        for line in lines {
            if line.hasPrefix("#") {
                if line.lowercased().hasPrefix("#extinf:"), let commaIdx = line.firstIndex(of: ",") {
                    let t = line[line.index(after: commaIdx)...].trimmingCharacters(in: .whitespacesAndNewlines)
                    pendingTitle = t.isEmpty ? nil : t
                }
                continue
            }
            let lower = line.lowercased()
            guard let validatedUrl = WorldRadioURLGuard.validateHttpsStreamUrl(line) else {
                if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
                    rejectedNonHttps += 1
                }
                pendingTitle = nil
                continue
            }
            let canonicalLower = validatedUrl.lowercased()
            if !seenUrls.insert(canonicalLower).inserted {
                pendingTitle = nil
                continue
            }
            let host = extractDisplayHost(validatedUrl)
            let fallbackTrimmed = fallbackName.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawTitle = pendingTitle ?? (fallbackTrimmed.isEmpty ? host : fallbackTrimmed)
            let title = String(rawTitle.prefix(120))
            let stableHash = fnv1aHex(canonicalLower)
            stations.append(
                WorldRadioStationDTO(
                    stationUuid: "custom-\(stableHash)",
                    name: title,
                    city: host,
                    country: "BYO HTTPS",
                    countryCode: "",
                    lat: 0,
                    lon: 0,
                    language: "",
                    tags: ["custom", "byo"],
                    url: validatedUrl,
                    bitrate: 128,
                    httpsReady: true,
                    isCustom: true
                )
            )
            pendingTitle = nil
        }
        return WorldRadioM3UParseResult(stations: stations, rejectedNonHttpsCount: rejectedNonHttps)
    }

    private static func extractDisplayHost(_ url: String) -> String {
        guard let range = url.range(of: "://") else { return url }
        let after = url[range.upperBound...]
        let end = after.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? after.endIndex
        let authority = String(after[..<end])
        return WorldRadioURLGuard.extractAndValidateAuthorityHost(authority) ?? authority
    }

    private static func fnv1aHex(_ input: String) -> String {
        var hash: UInt32 = 2166136261
        for byte in input.utf8 {
            hash ^= UInt32(byte)
            hash = hash &* 16777619
        }
        return String(format: "%08x", hash)
    }
}

// MARK: - World Radio Astronomy & 3D Orthographic Projection (1:1 port of WorldRadioAstronomy.kt)

public enum WorldRadioAstronomy {
    private static let degToRad = Double.pi / 180.0
    private static let radToDeg = 180.0 / Double.pi
    private static let earthAxialTiltDeg = 23.44

    public struct SolarSubsolarPoint: Equatable, Sendable {
        public let latDeg: Double
        public let lonDeg: Double
        public init(latDeg: Double, lonDeg: Double) {
            self.latDeg = latDeg
            self.lonDeg = lonDeg
        }
    }

    public struct OrthographicPoint: Equatable, Sendable {
        public let x: Float
        public let y: Float
        public let z: Float
        public let visible: Bool
        public init(x: Float, y: Float, z: Float, visible: Bool) {
            self.x = x
            self.y = y
            self.z = z
            self.visible = visible
        }
    }

    public static func subsolarPoint(epochMillis: Int64) -> SolarSubsolarPoint {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
        let date = Date(timeIntervalSince1970: Double(epochMillis) / 1000.0)
        let dayOfYear = Double(cal.ordinality(of: .day, in: .year, for: date) ?? 1)
        let comps = cal.dateComponents([.hour, .minute, .second], from: date)
        let utcHours = Double(comps.hour ?? 0) + Double(comps.minute ?? 0) / 60.0 + Double(comps.second ?? 0) / 3600.0

        let seasonalAngle = 2.0 * Double.pi * (dayOfYear - 81.0) / 365.2422
        let declinationDeg = earthAxialTiltDeg * sin(seasonalAngle)
        let lonDeg = wrapLongitude(-(utcHours - 12.0) * 15.0)
        return SolarSubsolarPoint(latDeg: declinationDeg, lonDeg: lonDeg)
    }

    public static func solarElevationCos(latDeg: Double, lonDeg: Double, sun: SolarSubsolarPoint) -> Double {
        let latR = latDeg * degToRad
        let sunLatR = sun.latDeg * degToRad
        let deltaLonR = (lonDeg - sun.lonDeg) * degToRad
        return sin(latR) * sin(sunLatR) + cos(latR) * cos(sunLatR) * cos(deltaLonR)
    }

    public static func isLocalNight(latDeg: Double, lonDeg: Double, epochMillis: Int64) -> Bool {
        let sun = subsolarPoint(epochMillis: epochMillis)
        return solarElevationCos(latDeg: latDeg, lonDeg: lonDeg, sun: sun) < -0.05
    }

    public static func estimateOffsetMinutesFromLon(_ lonDeg: Double) -> Int {
        let wrapped = wrapLongitude(lonDeg)
        let hours = min(max(Int((wrapped / 15.0).rounded()), -12), 14)
        return hours * 60
    }

    public static func formatStationLocalTime(lonDeg: Double, epochMillis: Int64) -> String {
        let offsetMin = estimateOffsetMinutesFromLon(lonDeg)
        let date = Date(timeIntervalSince1970: Double(epochMillis) / 1000.0)
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: offsetMin * 60) ?? .gmt
        let comps = cal.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", comps.hour ?? 0, comps.minute ?? 0)
    }

    public static func formatUtcOffsetLabel(lonDeg: Double) -> String {
        let hours = estimateOffsetMinutesFromLon(lonDeg) / 60
        if hours >= 0 {
            return String(format: "UTC+%02d", hours)
        }
        return String(format: "UTC-%02d", abs(hours))
    }

    public static func formatCoordinates(latDeg: Double, lonDeg: Double) -> String {
        let latHem = latDeg >= 0 ? "N" : "S"
        let lonHem = lonDeg >= 0 ? "E" : "W"
        return String(
            format: "%.2f°%@ · %.2f°%@",
            min(abs(latDeg), 90.0),
            latHem,
            min(abs(wrapLongitude(lonDeg)), 180.0),
            lonHem
        )
    }

    public static func wrapLongitude(_ lonDeg: Double) -> Double {
        var wrapped = ((lonDeg + 180.0).truncatingRemainder(dividingBy: 360.0) + 360.0)
            .truncatingRemainder(dividingBy: 360.0) - 180.0
        if wrapped == -180.0 && lonDeg > 0.0 { wrapped = 180.0 }
        return wrapped
    }

    public static func clampGlobeLat(_ latDeg: Double) -> Double {
        min(max(latDeg, -78.0), 78.0)
    }

    public static func angularDistanceDeg(lat1Deg: Double, lon1Deg: Double, lat2Deg: Double, lon2Deg: Double) -> Double {
        let phi1 = lat1Deg * degToRad
        let phi2 = lat2Deg * degToRad
        let dPhi = (lat2Deg - lat1Deg) * degToRad
        let dLambda = (lon2Deg - lon1Deg) * degToRad
        let a = sin(dPhi / 2.0) * sin(dPhi / 2.0) + cos(phi1) * cos(phi2) * sin(dLambda / 2.0) * sin(dLambda / 2.0)
        let c = 2.0 * atan2(sqrt(min(max(a, 0.0), 1.0)), sqrt(min(max(1.0 - a, 0.0), 1.0)))
        return c * radToDeg
    }

    public static func projectOrthographic(
        latDeg: Double,
        lonDeg: Double,
        centerLatDeg: Double,
        centerLonDeg: Double
    ) -> OrthographicPoint {
        let phi = latDeg * degToRad
        let phi0 = centerLatDeg * degToRad
        let dLambda = (lonDeg - centerLonDeg) * degToRad

        let cosPhi = cos(phi)
        let sinPhi = sin(phi)
        let cosPhi0 = cos(phi0)
        let sinPhi0 = sin(phi0)
        let cosDL = cos(dLambda)
        let sinDL = sin(dLambda)

        let x = cosPhi * sinDL
        let yNorth = cosPhi0 * sinPhi - sinPhi0 * cosPhi * cosDL
        let z = sinPhi0 * sinPhi + cosPhi0 * cosPhi * cosDL
        return OrthographicPoint(x: Float(x), y: Float(-yNorth), z: Float(z), visible: z >= 0.0)
    }

    public static func inverseOrthographic(
        nx: Double,
        nyDown: Double,
        centerLatDeg: Double,
        centerLonDeg: Double
    ) -> (latDeg: Double, lonDeg: Double)? {
        let x = nx
        let y = -nyDown
        let rhoSq = x * x + y * y
        if rhoSq > 1.0 { return nil }
        let rho = sqrt(rhoSq)
        if rho < 1e-6 { return (centerLatDeg, wrapLongitude(centerLonDeg)) }

        let c = asin(min(max(rho, 0.0), 1.0))
        let sinC = sin(c)
        let cosC = cos(c)
        let phi0 = centerLatDeg * degToRad
        let sinPhi0 = sin(phi0)
        let cosPhi0 = cos(phi0)

        let phi = asin(min(max(cosC * sinPhi0 + (y * sinC * cosPhi0) / rho, -1.0), 1.0))
        let lambda = centerLonDeg * degToRad + atan2(x * sinC, rho * cosPhi0 * cosC - y * sinPhi0 * sinC)
        return (phi * radToDeg, wrapLongitude(lambda * radToDeg))
    }

    public static func shortwaveFrequencyMhz(lonDeg: Double) -> Double {
        let norm = (wrapLongitude(lonDeg) + 180.0) / 360.0
        return 3.20 + norm * 24.80
    }

    public static let worldCoastlines: [[(Double, Double)]] = [
        // North America
        [(70,-160),(70,-130),(68,-105),(64,-82),(58,-64),(52,-56),(45,-64),(41,-70),(35,-75),(25,-80),(29,-85),(29,-95),(22,-97),(16,-95),(10,-84),(8,-78),(15,-88),(19,-104),(24,-110),(32,-117),(38,-123),(48,-125),(58,-136),(61,-150),(56,-162),(64,-166),(70,-160)],
        // Greenland
        [(82,-35),(77,-18),(70,-22),(60,-44),(66,-54),(76,-68),(82,-52),(82,-35)],
        // South America
        [(11,-75),(10,-62),(4,-51),(-5,-35),(-15,-39),(-23,-43),(-34,-53),(-42,-64),(-55,-68),(-52,-74),(-40,-74),(-20,-70),(-5,-81),(3,-78),(11,-75)],
        // Europe + Scandinavia
        [(36,-9),(43,-9),(44,-2),(48,-5),(51,2),(54,8),(57,10),(59,5),(63,8),(70,20),(70,30),(65,25),(60,22),(59,28),(54,18),(54,14),(45,14),(40,18),(38,15),(44,9),(43,3),(36,-5),(36,-9)],
        // UK & Ireland
        [(50,-5),(52,-4),(55,-5),(58,-3),(55,-1),(51,1),(50,-5)],
        [(52,-10),(55,-8),(54,-6),(52,-7),(52,-10)],
        // Iceland
        [(64,-22),(66,-23),(66,-14),(64,-14),(63.5,-19),(64,-22)],
        // Africa
        [(36,-6),(37,10),(32,15),(31,32),(22,37),(12,44),(11,51),(2,45),(-10,40),(-25,33),(-34,25),(-34,18),(-22,14),(-6,12),(4,9),(5,-4),(6,-11),(15,-17),(24,-16),(35,-6)],
        // Madagascar
        [(-12,49),(-18,49),(-25,47),(-25,44),(-16,45),(-12,49)],
        // Asia
        [(41,29),(42,41),(47,48),(60,60),(70,70),(73,105),(70,140),(66,170),(59,163),(52,141),(43,132),(35,129),(38,126),(40,121),(31,122),(22,114),(20,106),(12,109),(10,105),(13,100),(2,103),(7,99),(16,97),(22,90),(16,81),(8,77),(21,72),(25,66),(26,56),(30,48),(24,51),(22,59),(13,45),(28,35),(36,36),(37,27),(41,29)],
        // Japan
        [(31,130),(34,135),(36,140),(41,141),(44,145),(42,140),(36,136),(33,130),(31,130)],
        // Taiwan & Philippines
        [(25,121.5),(22,120.8),(23,120.1),(25,121.5)],
        [(18,121),(14,122),(8,126),(7,122),(14,120),(18,121)],
        // Indonesia
        [(5,95),(-5,105),(-8,114),(-7,107),(1,99),(5,95)],
        [(6,117),(1,118),(-3,115),(-2,110),(2,109),(6,117)],
        // Australia
        [(-12,131),(-12,136),(-15,136),(-12,142),(-20,149),(-28,153),(-37,150),(-38,141),(-32,133),(-35,117),(-27,114),(-20,119),(-15,124),(-12,131)],
        // New Zealand
        [(-35,173),(-38,178),(-41,175),(-46,167),(-43,170),(-37,174),(-35,173)],
    ]
}

// MARK: - World Radio Catalog Engine & Playback State Machine

public struct WorldRadioStationPool: Equatable, Sendable {
    public let playableStations: [WorldRadioStationDTO]
    public let nonHttpsFilteredCount: Int
}

public struct WorldRadioTunerMatch: Equatable, Sendable {
    public let stations: [WorldRadioStationDTO]
    public let matchedFacetIds: [String]
}

public enum WorldRadioCatalogEngine {
    public static func gunzip(_ compressed: Data) -> Data? {
        guard !compressed.isEmpty else { return nil }
        var stream = z_stream()
        let status = inflateInit2_(&stream, 16 + MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        guard status == Z_OK else { return nil }
        defer { inflateEnd(&stream) }

        var output = Data(capacity: compressed.count * 4)
        let chunkSize = 16_384
        var buffer = [UInt8](repeating: 0, count: chunkSize)

        let inflateResult: Int32 = compressed.withUnsafeBytes { rawIn in
            guard let base = rawIn.bindMemory(to: Bytef.self).baseAddress else { return Z_DATA_ERROR }
            stream.next_in = UnsafeMutablePointer<Bytef>(mutating: base)
            stream.avail_in = uInt(compressed.count)

            while true {
                let stepStatus: Int32 = buffer.withUnsafeMutableBytes { rawOut in
                    guard let outPtr = rawOut.bindMemory(to: Bytef.self).baseAddress else { return Z_BUF_ERROR }
                    stream.next_out = outPtr
                    stream.avail_out = uInt(chunkSize)
                    return inflate(&stream, Z_NO_FLUSH)
                }
                let produced = chunkSize - Int(stream.avail_out)
                if produced > 0 {
                    output.append(contentsOf: buffer[0 ..< produced])
                }
                if stepStatus == Z_STREAM_END {
                    return Z_STREAM_END
                }
                if stepStatus != Z_OK {
                    return stepStatus
                }
            }
        }
        return inflateResult == Z_STREAM_END ? output : nil
    }

    public static func loadCatalog(fromGzipData gzipData: Data) -> WorldRadioCatalogPayloadDTO? {
        guard let jsonData = gunzip(gzipData) else { return nil }
        return try? CoreBridgeCodec.decoder.decode(WorldRadioCatalogPayloadDTO.self, from: jsonData)
    }

    public static func buildStationPool(
        catalogStations: [WorldRadioStationDTO],
        customStations: [WorldRadioFavoriteDTO],
        allowPublicDirectory: Bool
    ) -> WorldRadioStationPool {
        var combined: [WorldRadioStationDTO] = customStations.map { $0.toStation(isCustom: true) }
        if allowPublicDirectory {
            combined.append(contentsOf: catalogStations)
        }
        var seenUuids: Set<String> = []
        var seenUrls: Set<String> = []
        var playable: [WorldRadioStationDTO] = []
        var nonHttpsCount = 0

        for station in combined {
            if !station.isPlayableHTTPS {
                nonHttpsCount += 1
                continue
            }
            let uuidKey = station.stationUuid.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let urlKey = station.url.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if (!uuidKey.isEmpty && !seenUuids.insert(uuidKey).inserted) || !seenUrls.insert(urlKey).inserted {
                continue
            }
            playable.append(station)
        }
        return WorldRadioStationPool(playableStations: playable, nonHttpsFilteredCount: nonHttpsCount)
    }

    public static func filterStations(
        stations: [WorldRadioStationDTO],
        prefs: WorldRadioPreferencesDTO,
        lockedCountryCode: String? = nil,
        favoritesOnly: Bool = false,
        tunerQuery: String = "",
        facets: [WorldRadioTunerFacetDTO] = [],
        epochMillis: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> WorldRadioTunerMatch {
        let queryLower = tunerQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matchedFacets: [WorldRadioTunerFacetDTO] = queryLower.isEmpty ? [] : facets.filter { facet in
            facet.aliases.contains { alias in
                let norm = alias.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                return !norm.isEmpty && queryLower.contains(norm)
            }
        }

        let explicitLangs = Set(matchedFacets.flatMap(\.languages).map(normalizeLang).filter { !$0.isEmpty })
        let explicitCountries = Set(matchedFacets.flatMap(\.countries).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() }.filter { !$0.isEmpty })
        let explicitTags = Set(matchedFacets.flatMap(\.tags).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty })
        let nightPreferred = matchedFacets.contains(where: \.nightPreferred)

        let lockedCC: String? = {
            guard let raw = lockedCountryCode?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(), raw.count == 2 else {
                return nil
            }
            return raw
        }()
        let skipLangs = Set(prefs.skipKnownLanguages.map(normalizeLang).filter { !$0.isEmpty })
        let whitelistLangs = Set(prefs.whitelistLanguages.map(normalizeLang).filter { !$0.isEmpty })
        let filterMode = prefs.filterModeEnum

        let bypassLanguageFilter = favoritesOnly || lockedCC != nil || !explicitLangs.isEmpty || !explicitCountries.isEmpty

        let eligible = stations.filter { st in
            guard st.isPlayableHTTPS else { return false }
            if favoritesOnly && !prefs.isFavorited(st) { return false }
            if let lockedCC, st.countryCode.caseInsensitiveCompare(lockedCC) != .orderedSame { return false }
            if !bypassLanguageFilter && !st.isCustom {
                let lang = normalizeLang(st.language)
                switch filterMode {
                case .skipKnown:
                    if !lang.isEmpty && skipLangs.contains(lang) { return false }
                case .whitelist:
                    if !whitelistLangs.isEmpty && !whitelistLangs.contains(lang) { return false }
                case .all:
                    break
                }
            }
            return true
        }

        guard !queryLower.isEmpty else {
            return WorldRadioTunerMatch(stations: eligible, matchedFacetIds: [])
        }

        let separators = CharacterSet(charactersIn: " \t\n,/-|·")
        let tokens = queryLower.components(separatedBy: separators).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { $0.count >= 2 }

        var scored: [(WorldRadioStationDTO, Int)] = []
        for st in eligible {
            let stLang = normalizeLang(st.language)
            let stCC = st.countryCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            let stTags = st.tags.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            let haystack = "\(st.name.lowercased()) \(st.city.lowercased()) \(st.country.lowercased()) \(stCC.lowercased()) \(stLang) \(stTags.joined(separator: " "))"

            var score = 0
            var matchedLangOrCountry = false
            var matchedGenreTag = false

            if !explicitLangs.isEmpty || !explicitCountries.isEmpty {
                let langHit = !stLang.isEmpty && explicitLangs.contains(stLang)
                let ccHit = !stCC.isEmpty && explicitCountries.contains(stCC)
                if langHit || ccHit {
                    score += 40 + ((langHit && ccHit) ? 10 : 0)
                    matchedLangOrCountry = true
                }
            }

            if !explicitTags.isEmpty {
                let tagHits = stTags.filter { t in
                    explicitTags.contains(t) || explicitTags.contains(where: { t.contains($0) || $0.contains(t) })
                }.count
                let nameTagHit = explicitTags.contains(where: { st.name.lowercased().contains($0) })
                if tagHits > 0 || nameTagHit {
                    score += 30 + min(tagHits, 3) * 8
                    matchedGenreTag = true
                }
            }

            if nightPreferred && WorldRadioAstronomy.isLocalNight(latDeg: st.lat, lonDeg: st.lon, epochMillis: epochMillis) {
                score += 18
            }

            var tokenHits = 0
            for tok in tokens where haystack.contains(tok) {
                tokenHits += 1
                score += 12
            }

            let hasLangConstraint = !explicitLangs.isEmpty || !explicitCountries.isEmpty
            let hasGenreConstraint = !explicitTags.isEmpty
            let accepted: Bool
            if hasLangConstraint && hasGenreConstraint {
                accepted = (matchedLangOrCountry && matchedGenreTag) || (matchedLangOrCountry && tokenHits > 0) || matchedLangOrCountry
            } else if hasLangConstraint {
                accepted = matchedLangOrCountry || tokenHits > 0
            } else if hasGenreConstraint {
                accepted = matchedGenreTag || tokenHits > 0
            } else {
                accepted = tokenHits > 0 || (nightPreferred && score > 0)
            }
            if accepted && score > 0 {
                if hasLangConstraint && hasGenreConstraint && matchedLangOrCountry && matchedGenreTag {
                    score += 50
                }
                scored.append((st, score))
            }
        }

        let ranked = scored.sorted { lhs, rhs in
            if lhs.1 != rhs.1 { return lhs.1 > rhs.1 }
            return lhs.0.bitrate > rhs.0.bitrate
        }.map(\.0)

        return WorldRadioTunerMatch(stations: ranked, matchedFacetIds: matchedFacets.map(\.id))
    }

    public static func pickNextRoamStation(
        candidates: [WorldRadioStationDTO],
        currentStation: WorldRadioStationDTO? = nil,
        failedUuids: Set<String> = [],
        recentUuids: Set<String> = [],
        seed: UInt64 = UInt64(Date().timeIntervalSince1970 * 1_000_000)
    ) -> WorldRadioStationDTO? {
        guard !candidates.isEmpty else { return nil }
        let healthy = candidates.filter { !failedUuids.contains($0.stationUuid) }
        guard !healthy.isEmpty else { return nil }

        let notCurrent = healthy.filter { $0.stationUuid != currentStation?.stationUuid }
        let pool1 = notCurrent.isEmpty ? healthy : notCurrent
        let freshCandidates = pool1.filter { !recentUuids.contains($0.stationUuid) }
        let fresh = freshCandidates.isEmpty ? pool1 : freshCandidates

        let diffCountry: [WorldRadioStationDTO]
        if let curCC = currentStation?.countryCode, !curCC.isEmpty {
            let filtered = fresh.filter { $0.countryCode.caseInsensitiveCompare(curCC) != .orderedSame }
            diffCountry = filtered.isEmpty ? fresh : filtered
        } else {
            diffCountry = fresh
        }

        let mixed = seed ^ (seed >> 17)
        let idx = Int(mixed % UInt64(diffCountry.count))
        return diffCountry[idx]
    }

    public static func findNearestStation(
        candidates: [WorldRadioStationDTO],
        centerLatDeg: Double,
        centerLonDeg: Double,
        maxAngularDeg: Double = 14.0
    ) -> WorldRadioStationDTO? {
        var best: WorldRadioStationDTO?
        var bestDist = maxAngularDeg
        for st in candidates {
            let dist = WorldRadioAstronomy.angularDistanceDeg(
                lat1Deg: centerLatDeg,
                lon1Deg: centerLonDeg,
                lat2Deg: st.lat,
                lon2Deg: st.lon
            )
            if dist <= bestDist {
                bestDist = dist
                best = st
            }
        }
        return best
    }

    public static func summarizeCountries(_ stations: [WorldRadioStationDTO]) -> [WorldRadioCountrySummary] {
        var grouped: [String: [WorldRadioStationDTO]] = [:]
        for st in stations where st.countryCode.count == 2 {
            grouped[st.countryCode.uppercased(), default: []].append(st)
        }
        return grouped.map { cc, list in
            let name = list.first?.country.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return WorldRadioCountrySummary(
                countryCode: cc,
                countryName: name.isEmpty ? cc : name,
                stationCount: list.count
            )
        }.sorted { lhs, rhs in
            if lhs.stationCount != rhs.stationCount { return lhs.stationCount > rhs.stationCount }
            return lhs.countryCode < rhs.countryCode
        }
    }

    public static func sanitizeIcyTitle(_ raw: String?) -> String {
        guard let raw else { return "" }
        let cleaned = raw
            .unicodeScalars
            .map { ($0.value < 0x20 || $0.value == 0x7F) ? " " : String($0) }
            .joined()
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !cleaned.isEmpty else { return "" }
        let lower = cleaned.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return "" }
        if cleaned == "-" || cleaned == "unknown" { return "" }
        return String(cleaned.prefix(140))
    }

    public static func normalizeLang(_ raw: String?) -> String {
        guard let raw else { return "" }
        let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: "_", with: "-")
        guard !norm.isEmpty else { return "" }
        let primary = norm.split(separator: "-", maxSplits: 1).first.map(String.init) ?? ""
        guard (2 ... 3).contains(primary.count), primary.allSatisfy({ $0 >= "a" && $0 <= "z" }) else {
            return ""
        }
        return primary
    }
}

public enum WorldRadioPlaybackMachine {
    public static let maxAutoSkipAttempts = 5
    public static let bufferTimeoutMs: Int64 = 4_000

    public enum PlaybackGateDecision: Equatable, Sendable {
        case allowHttps(WorldRadioStationDTO)
        case deny(status: WorldRadioPlaybackStatus, reason: WorldRadioPlaybackReason)
    }

    public enum FailureRecoveryDecision: Equatable, Sendable {
        case autoSkipNext(nextStation: WorldRadioStationDTO, attempt: Int, failedUuids: Set<String>)
        case stopWithError(reason: WorldRadioPlaybackReason, failedUuids: Set<String>)
    }

    public static func evaluatePlayRequest(
        station: WorldRadioStationDTO?,
        isOnline: Bool,
        airGappedMode: Bool
    ) -> PlaybackGateDecision {
        guard let station else {
            return .deny(status: .idle, reason: .noMatchingStations)
        }
        if airGappedMode || !isOnline {
            return .deny(status: .offlineBlocked, reason: .offlineAirgapped)
        }
        if !station.isPlayableHTTPS {
            return .deny(status: .error, reason: .nonHttpsBlocked)
        }
        return .allowHttps(station)
    }

    public static func evaluateStreamFailure(
        failedStation: WorldRadioStationDTO,
        candidates: [WorldRadioStationDTO],
        currentAttempt: Int,
        failedUuids: Set<String>,
        recentUuids: Set<String>,
        seed: UInt64 = UInt64(Date().timeIntervalSince1970 * 1_000_000)
    ) -> FailureRecoveryDecision {
        var nextFailed = failedUuids
        nextFailed.insert(failedStation.stationUuid)
        let nextAttempt = currentAttempt + 1
        if nextAttempt > maxAutoSkipAttempts {
            return .stopWithError(reason: .allRetriesFailed, failedUuids: nextFailed)
        }
        guard let next = WorldRadioCatalogEngine.pickNextRoamStation(
            candidates: candidates,
            currentStation: failedStation,
            failedUuids: nextFailed,
            recentUuids: recentUuids,
            seed: seed
        ) else {
            return .stopWithError(reason: .allRetriesFailed, failedUuids: nextFailed)
        }
        return .autoSkipNext(nextStation: next, attempt: nextAttempt, failedUuids: nextFailed)
    }
}
