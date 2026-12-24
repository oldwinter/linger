import Foundation

public enum CoreBridgeConstants {
    public static let schemaVersion: Int = 1
}

// MARK: - Bridge Envelopes (aligned with mobile/corebridge/protocol.go)

public struct StartConfigDTO: Codable, Sendable, Equatable {
    public var v: Int
    public var dataDir: String
    public var cacheDir: String
    public var appVersion: String
    public var versionCode: Int64
    public var platform: String
    public var deviceName: String
    public var locale: String
    public var isDark: Bool
    public var autoConnect: Bool
    public var startDiscovery: Bool
    public var useHostPrefs: Bool
    public var demoMode: Bool

    enum CodingKeys: String, CodingKey {
        case v
        case dataDir = "data_dir"
        case cacheDir = "cache_dir"
        case appVersion = "app_version"
        case versionCode = "version_code"
        case platform
        case deviceName = "device_name"
        case locale
        case isDark = "is_dark"
        case autoConnect = "auto_connect"
        case startDiscovery = "start_discovery"
        case useHostPrefs = "use_host_prefs"
        case demoMode = "demo_mode"
    }

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        dataDir: String = "",
        cacheDir: String = "",
        appVersion: String = "0.1.0",
        versionCode: Int64 = 1,
        platform: String = "ios",
        deviceName: String = "iPhone",
        locale: String = "en",
        isDark: Bool = false,
        autoConnect: Bool = true,
        startDiscovery: Bool = false,
        useHostPrefs: Bool = false,
        demoMode: Bool = false
    ) {
        self.v = v
        self.dataDir = dataDir
        self.cacheDir = cacheDir
        self.appVersion = appVersion
        self.versionCode = versionCode
        self.platform = platform
        self.deviceName = deviceName
        self.locale = locale
        self.isDark = isDark
        self.autoConnect = autoConnect
        self.startDiscovery = startDiscovery
        self.useHostPrefs = useHostPrefs
        self.demoMode = demoMode
    }
}

public struct ActionRequestDTO: Codable, Sendable, Equatable {
    public let v: Int
    public let workspaceScope: String?
    public let workspaceGeneration: UInt64?
    public let id: String?
    public let type: String
    public let payload: JSONValue?

    enum CodingKeys: String, CodingKey {
        case v, id, type, payload
        case workspaceScope = "workspace_scope"
        case workspaceGeneration = "workspace_generation"
    }

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        id: String? = nil,
        type: String,
        payload: JSONValue? = nil,
        workspace: WorkspaceLease? = nil
    ) {
        self.workspaceScope = workspace?.scope
        self.workspaceGeneration = workspace?.generation
        self.v = v
        self.id = id
        self.type = type
        self.payload = payload
    }
}

public struct ActionResponseDTO: Codable, Sendable, Equatable {
    public let v: Int
    public let id: String?
    public let ok: Bool
    public let rev: UInt64
    public let code: String?
    public let message: String?
    public let data: JSONValue?

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        id: String? = nil,
        ok: Bool,
        rev: UInt64 = 0,
        code: String? = nil,
        message: String? = nil,
        data: JSONValue? = nil
    ) {
        self.v = v
        self.id = id
        self.ok = ok
        self.rev = rev
        self.code = code
        self.message = message
        self.data = data
    }
}

public struct SnapshotRequestDTO: Codable, Sendable, Equatable {
    public let v: Int
    public let workspaceScope: String?
    public let workspaceGeneration: UInt64?
    public let scopes: [String]
    public let roomId: String?
    public let runId: String?
    public let sinceRev: UInt64

    enum CodingKeys: String, CodingKey {
        case v
        case workspaceScope = "workspace_scope"
        case workspaceGeneration = "workspace_generation"
        case scopes
        case roomId = "room_id"
        case runId = "run_id"
        case sinceRev = "since_rev"
    }

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        scopes: [String] = ["core"],
        roomId: String? = nil,
        runId: String? = nil,
        sinceRev: UInt64 = 0,
        workspace: WorkspaceLease? = nil
    ) {
        self.workspaceScope = workspace?.scope
        self.workspaceGeneration = workspace?.generation
        self.v = v
        self.scopes = scopes
        self.roomId = roomId
        self.runId = runId
        self.sinceRev = sinceRev
    }
}

public struct SnapshotResponseDTO: Codable, Sendable, Equatable {
    public let v: Int
    public let ok: Bool
    public let rev: UInt64
    public let unchanged: Bool?
    public let code: String?
    public let message: String?
    public let data: [String: JSONValue]?

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        ok: Bool,
        rev: UInt64 = 0,
        unchanged: Bool? = nil,
        code: String? = nil,
        message: String? = nil,
        data: [String: JSONValue]? = nil
    ) {
        self.v = v
        self.ok = ok
        self.rev = rev
        self.unchanged = unchanged
        self.code = code
        self.message = message
        self.data = data
    }

    public func decodeScope<T: Decodable>(_ type: T.Type, forKey key: String) -> T? {
        guard let raw = data?[key] else { return nil }
        return try? raw.decode(type)
    }
}

public struct EventEnvelopeDTO: Codable, Sendable, Equatable {
    public let v: Int
    public let type: String
    public let rev: UInt64
    public let dirty: [String]?
    public let data: JSONValue?

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        type: String,
        rev: UInt64 = 0,
        dirty: [String]? = nil,
        data: JSONValue? = nil
    ) {
        self.v = v
        self.type = type
        self.rev = rev
        self.dirty = dirty
        self.data = data
    }
}

public struct HostCallRequestDTO: Codable, Sendable, Equatable {
    public let v: Int
    public let op: String
    public let args: [String: JSONValue]?

    public init(v: Int = CoreBridgeConstants.schemaVersion, op: String, args: [String: JSONValue]? = nil) {
        self.v = v
        self.op = op
        self.args = args
    }
}

public struct HostCallResponseDTO: Codable, Sendable, Equatable {
    public let v: Int
    public let ok: Bool
    public let code: String?
    public let message: String?
    public let data: JSONValue?

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        ok: Bool,
        code: String? = nil,
        message: String? = nil,
        data: JSONValue? = nil
    ) {
        self.v = v
        self.ok = ok
        self.code = code
        self.message = message
        self.data = data
    }
}

// MARK: - Route Preference & Transparent Route Badges

public enum RoutePreference {
    public static let auto = "auto"
    public static let lan = "lan"
    public static let tailscale = "tailscale"
    public static let relay = "relay"
}

public enum RouteTierKind: String, Codable, Sendable, Equatable {
    case lan
    case tailscale
    case relay
    case unknown
}

public struct RouteEventDTO: Codable, Sendable, Equatable {
    public let kind: String
    public let fromTier: String
    public let toTier: String
    public let fromEndpoint: String
    public let toEndpoint: String
    public let relayHost: String
    public let rttMs: Int64
    public let staticPublicKeyPinned: Bool
    public let spkiPinned: Bool
    public let reason: String
    public let timestamp: String

    enum CodingKeys: String, CodingKey {
        case kind
        case fromTier = "from_tier"
        case toTier = "to_tier"
        case fromEndpoint = "from_endpoint"
        case toEndpoint = "to_endpoint"
        case relayHost = "relay_host"
        case rttMs = "rtt_ms"
        case staticPublicKeyPinned = "static_public_key_pinned"
        case spkiPinned = "spki_pinned"
        case reason
        case timestamp
    }

    public init(
        kind: String = "",
        fromTier: String = "",
        toTier: String = "",
        fromEndpoint: String = "",
        toEndpoint: String = "",
        relayHost: String = "",
        rttMs: Int64 = 0,
        staticPublicKeyPinned: Bool = false,
        spkiPinned: Bool = false,
        reason: String = "",
        timestamp: String = ""
    ) {
        self.kind = kind
        self.fromTier = fromTier
        self.toTier = toTier
        self.fromEndpoint = fromEndpoint
        self.toEndpoint = toEndpoint
        self.relayHost = relayHost
        self.rttMs = rttMs
        self.staticPublicKeyPinned = staticPublicKeyPinned
        self.spkiPinned = spkiPinned
        self.reason = reason
        self.timestamp = timestamp
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.fromTier = (try? c.decode(String.self, forKey: .fromTier)) ?? ""
        self.toTier = (try? c.decode(String.self, forKey: .toTier)) ?? ""
        self.fromEndpoint = (try? c.decode(String.self, forKey: .fromEndpoint)) ?? ""
        self.toEndpoint = (try? c.decode(String.self, forKey: .toEndpoint)) ?? ""
        self.relayHost = (try? c.decode(String.self, forKey: .relayHost)) ?? ""
        self.rttMs = (try? c.decode(Int64.self, forKey: .rttMs)) ?? 0
        self.staticPublicKeyPinned = (try? c.decode(Bool.self, forKey: .staticPublicKeyPinned)) ?? false
        self.spkiPinned = (try? c.decode(Bool.self, forKey: .spkiPinned)) ?? false
        self.reason = (try? c.decode(String.self, forKey: .reason)) ?? ""
        self.timestamp = (try? c.decode(String.self, forKey: .timestamp)) ?? ""
    }
}

public struct RouteDiagnosticsDTO: Codable, Sendable, Equatable {
    public let activeTier: String
    public let activeEndpoint: String
    public let preferredRoute: String
    public let relayHost: String
    public let relayStaticPublicKey: String
    public let staticPublicKeyPinned: Bool
    public let spkiPinned: Bool
    public let spkiPinCount: Int
    public let e2eEncrypted: Bool
    public let rttMs: Int64
    public let lastTransition: RouteEventDTO?
    public let upgradeCount: Int
    public let downgradeCount: Int
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case activeTier = "active_tier"
        case activeEndpoint = "active_endpoint"
        case preferredRoute = "preferred_route"
        case relayHost = "relay_host"
        case relayStaticPublicKey = "relay_static_public_key"
        case staticPublicKeyPinned = "static_public_key_pinned"
        case spkiPinned = "spki_pinned"
        case spkiPinCount = "spki_pin_count"
        case e2eEncrypted = "e2e_encrypted"
        case rttMs = "rtt_ms"
        case lastTransition = "last_transition"
        case upgradeCount = "upgrade_count"
        case downgradeCount = "downgrade_count"
        case updatedAt = "updated_at"
    }

    public init(
        activeTier: String = "",
        activeEndpoint: String = "",
        preferredRoute: String = RoutePreference.auto,
        relayHost: String = "",
        relayStaticPublicKey: String = "",
        staticPublicKeyPinned: Bool = false,
        spkiPinned: Bool = false,
        spkiPinCount: Int = 0,
        e2eEncrypted: Bool = false,
        rttMs: Int64 = 0,
        lastTransition: RouteEventDTO? = nil,
        upgradeCount: Int = 0,
        downgradeCount: Int = 0,
        updatedAt: String = ""
    ) {
        self.activeTier = activeTier
        self.activeEndpoint = activeEndpoint
        self.preferredRoute = preferredRoute
        self.relayHost = relayHost
        self.relayStaticPublicKey = relayStaticPublicKey
        self.staticPublicKeyPinned = staticPublicKeyPinned
        self.spkiPinned = spkiPinned
        self.spkiPinCount = spkiPinCount
        self.e2eEncrypted = e2eEncrypted
        self.rttMs = rttMs
        self.lastTransition = lastTransition
        self.upgradeCount = upgradeCount
        self.downgradeCount = downgradeCount
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.activeTier = (try? c.decode(String.self, forKey: .activeTier)) ?? ""
        self.activeEndpoint = (try? c.decode(String.self, forKey: .activeEndpoint)) ?? ""
        self.preferredRoute = (try? c.decode(String.self, forKey: .preferredRoute)) ?? RoutePreference.auto
        self.relayHost = (try? c.decode(String.self, forKey: .relayHost)) ?? ""
        self.relayStaticPublicKey = (try? c.decode(String.self, forKey: .relayStaticPublicKey)) ?? ""
        self.staticPublicKeyPinned = (try? c.decode(Bool.self, forKey: .staticPublicKeyPinned)) ?? false
        self.spkiPinned = (try? c.decode(Bool.self, forKey: .spkiPinned)) ?? false
        self.spkiPinCount = (try? c.decode(Int.self, forKey: .spkiPinCount)) ?? 0
        self.e2eEncrypted = (try? c.decode(Bool.self, forKey: .e2eEncrypted)) ?? false
        self.rttMs = (try? c.decode(Int64.self, forKey: .rttMs)) ?? 0
        self.lastTransition = try? c.decodeIfPresent(RouteEventDTO.self, forKey: .lastTransition)
        self.upgradeCount = (try? c.decode(Int.self, forKey: .upgradeCount)) ?? 0
        self.downgradeCount = (try? c.decode(Int.self, forKey: .downgradeCount)) ?? 0
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct TransparentRouteBadgeState: Equatable, Sendable {
    public let tier: RouteTierKind
    public let rttMs: Int
    public let isEndToEndEncrypted: Bool
    public let relayHost: String
    public let staticPublicKeyPinned: Bool
    public let spkiPinned: Bool
    public let spkiPinCount: Int
    public let preferredRoute: String
    public let canTryLanUpgrade: Bool

    public init(
        tier: RouteTierKind,
        rttMs: Int,
        isEndToEndEncrypted: Bool,
        relayHost: String,
        staticPublicKeyPinned: Bool,
        spkiPinned: Bool,
        spkiPinCount: Int,
        preferredRoute: String,
        canTryLanUpgrade: Bool
    ) {
        self.tier = tier
        self.rttMs = rttMs
        self.isEndToEndEncrypted = isEndToEndEncrypted
        self.relayHost = relayHost
        self.staticPublicKeyPinned = staticPublicKeyPinned
        self.spkiPinned = spkiPinned
        self.spkiPinCount = spkiPinCount
        self.preferredRoute = preferredRoute
        self.canTryLanUpgrade = canTryLanUpgrade
    }
}

public func normalizeRouteTierKind(_ rawTier: String?, fallbackVia: String? = nil) -> RouteTierKind {
    let primary = rawTier?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    let candidate = primary.isEmpty
        ? (fallbackVia?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "")
        : primary
    switch candidate {
    case "lan", "primary":
        return .lan
    case "tailscale", "fallback":
        return .tailscale
    case "relay":
        return .relay
    default:
        return .unknown
    }
}

public func extractEndpointHost(_ rawUrl: String?) -> String {
    let trimmed = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !trimmed.isEmpty, let range = trimmed.range(of: "://") else { return "" }
    let after = String(trimmed[range.upperBound...])
    let hostPort = after
        .split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? after
    let noQuery = hostPort
        .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? hostPort
    let noFrag = noQuery
        .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? noQuery
    return noFrag.lowercased()
}

/// Resolves transparent 3-tier route presentation (LAN Direct / Tailscale / E2EE Relay),
/// live RTT, E2EE lock state, Relay host, and pinning posture without ever disguising
/// a Relay route as direct LAN or claiming encryption for plain HTTP.
public func resolveTransparentRoute(
    activeHost: HostProfileDTO?,
    routeDiagnostics: RouteDiagnosticsDTO?,
    activeRouteTier: String?,
    activeVia: String?,
    activeEndpoint: String?,
    rttMs: Int,
    relayEncrypted: Bool,
    relayHost: String? = nil,
    staticPublicKeyPinned: Bool = false,
    spkiPinned: Bool = false
) -> TransparentRouteBadgeState {
    let rawTier = (routeDiagnostics?.activeTier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
        ? routeDiagnostics?.activeTier
        : activeRouteTier
    let tier = normalizeRouteTierKind(rawTier, fallbackVia: activeVia)

    let diagRtt = Int(routeDiagnostics?.rttMs ?? 0)
    let hostRtt = activeHost?.lastRttMs ?? 0
    let effectiveRtt = diagRtt > 0 ? diagRtt : (rttMs > 0 ? rttMs : (hostRtt > 0 ? hostRtt : 0))

    let ep: String
    if let diagEp = routeDiagnostics?.activeEndpoint, !diagEp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        ep = diagEp
    } else if let actEp = activeEndpoint, !actEp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        ep = actEp
    } else {
        ep = activeHost?.primaryUrl ?? ""
    }

    let effectiveRelayHost: String
    if tier == .relay {
        if let dHost = routeDiagnostics?.relayHost, !dHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            effectiveRelayHost = dHost
        } else if let rHost = relayHost, !rHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            effectiveRelayHost = rHost
        } else {
            effectiveRelayHost = extractEndpointHost(ep)
        }
    } else {
        effectiveRelayHost = ""
    }

    let lowerEp = ep.lowercased()
    let effectiveEncrypted: Bool
    if tier == .relay {
        effectiveEncrypted = true
    } else if let diag = routeDiagnostics {
        effectiveEncrypted = diag.e2eEncrypted || relayEncrypted
    } else if relayEncrypted {
        effectiveEncrypted = true
    } else if lowerEp.hasPrefix("https://") || lowerEp.hasPrefix("wss://") {
        effectiveEncrypted = true
    } else if let activeHost {
        effectiveEncrypted = activeHost.tls
    } else {
        effectiveEncrypted = false
    }

    let effectiveStaticPinned = tier == .relay &&
        ((routeDiagnostics?.staticPublicKeyPinned == true) || staticPublicKeyPinned)
    let hasHostFp = !(activeHost?.tlsFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    let effectiveSpkiPinned = (routeDiagnostics?.spkiPinned == true)
        || spkiPinned
        || (tier != .relay && effectiveEncrypted && hasHostFp)
    let diagPinCount = routeDiagnostics?.spkiPinCount ?? 0
    let effectiveSpkiPinCount = diagPinCount > 0 ? diagPinCount : (effectiveSpkiPinned ? 1 : 0)

    let preferred: String
    if let dPref = routeDiagnostics?.preferredRoute, !dPref.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        preferred = dPref
    } else if let activeHost {
        preferred = activeHost.effectivePreferredRoute
    } else {
        preferred = RoutePreference.auto
    }

    let canUpgrade = preferred == RoutePreference.auto && (tier == .tailscale || tier == .relay)

    return TransparentRouteBadgeState(
        tier: tier,
        rttMs: effectiveRtt,
        isEndToEndEncrypted: effectiveEncrypted,
        relayHost: effectiveRelayHost,
        staticPublicKeyPinned: effectiveStaticPinned,
        spkiPinned: effectiveSpkiPinned,
        spkiPinCount: effectiveSpkiPinCount,
        preferredRoute: preferred,
        canTryLanUpgrade: canUpgrade
    )
}

// MARK: - Domain Scope Projections

public struct ResolvedAvatarDTO: Codable, Sendable, Equatable, Hashable {
    public let key: String
    public let kind: String
    public let figure: String
    public let drawable: String
    public let bgHex: String
    public let imageUrl: String?

    enum CodingKeys: String, CodingKey {
        case key, kind, figure, drawable
        case bgHex = "bg_hex"
        case imageUrl = "image_url"
    }

    public init(
        key: String = "",
        kind: String = "figure",
        figure: String = "note_18",
        drawable: String = "avatar_note_18",
        bgHex: String = "#DC785B",
        imageUrl: String? = nil
    ) {
        self.key = key
        self.kind = kind
        self.figure = figure
        self.drawable = drawable
        self.bgHex = bgHex
        self.imageUrl = imageUrl
    }
}

public struct AppPreferencesDTO: Codable, Sendable, Equatable {
    public var theme: String
    public var language: String
    public var hapticsDisabled: Bool
    public var biometricLock: Bool
    public var compactMode: Bool
    public var composerReturnSends: Bool
    public var activeHostId: String?

    enum CodingKeys: String, CodingKey {
        case theme
        case language
        case hapticsDisabled = "haptics_disabled"
        case biometricLock = "biometric_lock"
        case compactMode = "compact_mode"
        case composerReturnSends = "composer_return_sends"
        case activeHostId = "active_host_id"
    }

    public init(
        theme: String = "system",
        language: String = "system",
        hapticsDisabled: Bool = false,
        biometricLock: Bool = false,
        compactMode: Bool = false,
        composerReturnSends: Bool = false,
        activeHostId: String? = nil
    ) {
        self.theme = theme
        self.language = language
        self.hapticsDisabled = hapticsDisabled
        self.biometricLock = biometricLock
        self.compactMode = compactMode
        self.composerReturnSends = composerReturnSends
        self.activeHostId = activeHostId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.theme = (try? c.decode(String.self, forKey: .theme)) ?? "system"
        self.language = (try? c.decode(String.self, forKey: .language)) ?? "system"
        self.hapticsDisabled = (try? c.decode(Bool.self, forKey: .hapticsDisabled)) ?? false
        self.biometricLock = (try? c.decode(Bool.self, forKey: .biometricLock)) ?? false
        self.compactMode = (try? c.decode(Bool.self, forKey: .compactMode)) ?? false
        self.composerReturnSends = (try? c.decode(Bool.self, forKey: .composerReturnSends)) ?? false
        self.activeHostId = try? c.decodeIfPresent(String.self, forKey: .activeHostId)
    }
}

public struct HostProfileDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public var name: String
    public let mode: String
    public let primaryUrl: String
    public var tailscaleUrl: String?
    public var relayUrl: String?
    public let relayUrls: [String]
    public let relayStaticPublicKeys: [String: String]
    public let lanNoiseUrls: [String]
    public var hostPublicKey: String?
    public var preferredRoute: String?
    public let tls: Bool
    public let tlsFingerprint: String?
    public let allowPlainHttp: Bool
    public let desktopVersion: String?
    public let accountEmail: String?
    public let accountId: String?
    public let tenantId: String?
    public let lastRttMs: Int?

    enum CodingKeys: String, CodingKey {
        case id, name, mode, tls
        case primaryUrl = "primary_url"
        case tailscaleUrl = "tailscale_url"
        case relayUrl = "relay_url"
        case relayUrls = "relay_urls"
        case relayStaticPublicKeys = "relay_static_public_keys"
        case lanNoiseUrls = "lan_noise_urls"
        case hostPublicKey = "host_public_key"
        case preferredRoute = "preferred_route"
        case tlsFingerprint = "tls_fingerprint"
        case allowPlainHttp = "allow_plain_http"
        case desktopVersion = "desktop_version"
        case accountEmail = "account_email"
        case accountId = "account_id"
        case tenantId = "tenant_id"
        case lastRttMs = "last_rtt_ms"
    }

    public init(
        id: String = "",
        name: String = "",
        mode: String = "companion",
        primaryUrl: String = "",
        tailscaleUrl: String? = nil,
        relayUrl: String? = nil,
        relayUrls: [String] = [],
        relayStaticPublicKeys: [String: String] = [:],
        lanNoiseUrls: [String] = [],
        hostPublicKey: String? = nil,
        preferredRoute: String? = nil,
        tls: Bool = true,
        tlsFingerprint: String? = nil,
        allowPlainHttp: Bool = false,
        desktopVersion: String? = nil,
        accountEmail: String? = nil,
        accountId: String? = nil,
        tenantId: String? = nil,
        lastRttMs: Int? = nil
    ) {
        self.id = id
        self.name = name
        self.mode = mode
        self.primaryUrl = primaryUrl
        self.tailscaleUrl = tailscaleUrl
        self.relayUrl = relayUrl
        self.relayUrls = relayUrls
        self.relayStaticPublicKeys = relayStaticPublicKeys
        self.lanNoiseUrls = lanNoiseUrls
        self.hostPublicKey = hostPublicKey
        self.preferredRoute = preferredRoute
        self.tls = tls
        self.tlsFingerprint = tlsFingerprint
        self.allowPlainHttp = allowPlainHttp
        self.desktopVersion = desktopVersion
        self.accountEmail = accountEmail
        self.accountId = accountId
        self.tenantId = tenantId
        self.lastRttMs = lastRttMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? "companion"
        self.primaryUrl = (try? c.decode(String.self, forKey: .primaryUrl)) ?? ""
        self.tailscaleUrl = try? c.decodeIfPresent(String.self, forKey: .tailscaleUrl)
        self.relayUrl = try? c.decodeIfPresent(String.self, forKey: .relayUrl)
        self.relayUrls = (try? c.decode([String].self, forKey: .relayUrls)) ?? []
        self.relayStaticPublicKeys = (try? c.decode([String: String].self, forKey: .relayStaticPublicKeys)) ?? [:]
        self.lanNoiseUrls = (try? c.decode([String].self, forKey: .lanNoiseUrls)) ?? []
        self.hostPublicKey = try? c.decodeIfPresent(String.self, forKey: .hostPublicKey)
        self.preferredRoute = try? c.decodeIfPresent(String.self, forKey: .preferredRoute)
        self.tls = (try? c.decode(Bool.self, forKey: .tls)) ?? true
        self.tlsFingerprint = try? c.decodeIfPresent(String.self, forKey: .tlsFingerprint)
        self.allowPlainHttp = (try? c.decode(Bool.self, forKey: .allowPlainHttp)) ?? false
        self.desktopVersion = try? c.decodeIfPresent(String.self, forKey: .desktopVersion)
        self.accountEmail = try? c.decodeIfPresent(String.self, forKey: .accountEmail)
        self.accountId = try? c.decodeIfPresent(String.self, forKey: .accountId)
        self.tenantId = try? c.decodeIfPresent(String.self, forKey: .tenantId)
        self.lastRttMs = try? c.decodeIfPresent(Int.self, forKey: .lastRttMs)
    }

    public var hasRelayConfig: Bool {
        guard let hk = hostPublicKey, !hk.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return false
        }
        let nonEmptyRelays = relayUrls.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let hasSingleRelay = !(relayUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasLanNoise = lanNoiseUrls.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return !nonEmptyRelays.isEmpty || hasSingleRelay || hasLanNoise
    }

    public var effectivePreferredRoute: String {
        switch preferredRoute?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case RoutePreference.lan: return RoutePreference.lan
        case RoutePreference.tailscale: return RoutePreference.tailscale
        case RoutePreference.relay: return RoutePreference.relay
        default: return RoutePreference.auto
        }
    }

    public var routeOptions: [String] {
        let hasTailscale = !(tailscaleUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasRelay = hasRelayConfig
        guard hasTailscale || hasRelay else { return [] }
        var options = [RoutePreference.auto, RoutePreference.lan]
        if hasTailscale { options.append(RoutePreference.tailscale) }
        if hasRelay { options.append(RoutePreference.relay) }
        return options
    }

    public var canRotateToken: Bool {
        mode == "companion"
    }
}

public struct DiscoveredHostDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { hostId.isEmpty ? instanceName : hostId }
    public let instanceName: String
    public let hostId: String
    public let name: String
    public let host: String
    public let port: Int
    public let protocolVersion: Int
    public let tls: Bool
    public let tlsFingerprint: String?
    public let pairingOpen: Bool
    public let baseUrl: String
    public let lastSeen: String?

    enum CodingKeys: String, CodingKey {
        case instanceName = "instance_name"
        case hostId = "host_id"
        case name, host, port
        case protocolVersion = "protocol_version"
        case tls
        case tlsFingerprint = "tls_fingerprint"
        case pairingOpen = "pairing_open"
        case baseUrl = "base_url"
        case lastSeen = "last_seen"
    }

    public init(
        instanceName: String = "",
        hostId: String = "",
        name: String = "",
        host: String = "",
        port: Int = 48210,
        protocolVersion: Int = 1,
        tls: Bool = true,
        tlsFingerprint: String? = nil,
        pairingOpen: Bool = false,
        baseUrl: String = "",
        lastSeen: String? = nil
    ) {
        self.instanceName = instanceName
        self.hostId = hostId
        self.name = name
        self.host = host
        self.port = port
        self.protocolVersion = protocolVersion
        self.tls = tls
        self.tlsFingerprint = tlsFingerprint
        self.pairingOpen = pairingOpen
        self.baseUrl = baseUrl
        self.lastSeen = lastSeen
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.instanceName = (try? c.decode(String.self, forKey: .instanceName)) ?? ""
        self.hostId = (try? c.decode(String.self, forKey: .hostId)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.host = (try? c.decode(String.self, forKey: .host)) ?? ""
        self.port = (try? c.decode(Int.self, forKey: .port)) ?? 48210
        self.protocolVersion = (try? c.decode(Int.self, forKey: .protocolVersion)) ?? 1
        self.tls = (try? c.decode(Bool.self, forKey: .tls)) ?? true
        self.tlsFingerprint = try? c.decodeIfPresent(String.self, forKey: .tlsFingerprint)
        self.pairingOpen = (try? c.decode(Bool.self, forKey: .pairingOpen)) ?? false
        self.baseUrl = (try? c.decode(String.self, forKey: .baseUrl)) ?? ""
        self.lastSeen = try? c.decodeIfPresent(String.self, forKey: .lastSeen)
    }
}

public struct PairProbeDTO: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let hostId: String
    public let hostName: String
    public let desktopVersion: String
    public let pairingOpen: Bool
    public let tls: Bool
    public let tlsFingerprint: String
    public let observedFingerprint: String
    public let shortCode: String
    public let rttMs: Int64

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol_version"
        case hostId = "host_id"
        case hostName = "host_name"
        case desktopVersion = "desktop_version"
        case pairingOpen = "pairing_open"
        case tls
        case tlsFingerprint = "tls_fingerprint"
        case observedFingerprint = "observed_fingerprint"
        case shortCode = "short_code"
        case rttMs = "rtt_ms"
    }

    public var displayCode: String {
        shortCode.isEmpty ? observedFingerprint : shortCode
    }

    public init(
        protocolVersion: Int = 1,
        hostId: String = "",
        hostName: String = "",
        desktopVersion: String = "",
        pairingOpen: Bool = true,
        tls: Bool = true,
        tlsFingerprint: String = "",
        observedFingerprint: String = "",
        shortCode: String = "",
        rttMs: Int64 = 0
    ) {
        self.protocolVersion = protocolVersion
        self.hostId = hostId
        self.hostName = hostName
        self.desktopVersion = desktopVersion
        self.pairingOpen = pairingOpen
        self.tls = tls
        self.tlsFingerprint = tlsFingerprint
        self.observedFingerprint = observedFingerprint
        self.shortCode = shortCode
        self.rttMs = rttMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.protocolVersion = (try? c.decode(Int.self, forKey: .protocolVersion)) ?? 0
        self.hostId = (try? c.decode(String.self, forKey: .hostId)) ?? ""
        self.hostName = (try? c.decode(String.self, forKey: .hostName)) ?? ""
        self.desktopVersion = (try? c.decode(String.self, forKey: .desktopVersion)) ?? ""
        self.pairingOpen = (try? c.decode(Bool.self, forKey: .pairingOpen)) ?? false
        self.tls = (try? c.decode(Bool.self, forKey: .tls)) ?? false
        self.tlsFingerprint = (try? c.decode(String.self, forKey: .tlsFingerprint)) ?? ""
        self.observedFingerprint = (try? c.decode(String.self, forKey: .observedFingerprint)) ?? ""
        self.shortCode = (try? c.decode(String.self, forKey: .shortCode)) ?? ""
        self.rttMs = (try? c.decode(Int64.self, forKey: .rttMs)) ?? 0
    }
}

public struct QrDecodeResultDTO: Codable, Sendable, Equatable {
    public let found: Bool
    public let text: String
    public let isPairingUri: Bool
    public let mode: String?
    public let kind: String?
    public let hostName: String?
    public let relayCount: Int
    public let staticPublicKeyPinned: Bool
    public let spkiPinned: Bool
    public let error: String?

    enum CodingKeys: String, CodingKey {
        case found, text, mode, kind, error
        case isPairingUri = "is_pairing_uri"
        case hostName = "host_name"
        case relayCount = "relay_count"
        case staticPublicKeyPinned = "static_public_key_pinned"
        case spkiPinned = "spki_pinned"
    }

    public var isRelayPairing: Bool {
        isPairingUri && mode == "relay"
    }

    public init(
        found: Bool = false,
        text: String = "",
        isPairingUri: Bool = false,
        mode: String? = nil,
        kind: String? = nil,
        hostName: String? = nil,
        relayCount: Int = 0,
        staticPublicKeyPinned: Bool = false,
        spkiPinned: Bool = false,
        error: String? = nil
    ) {
        self.found = found
        self.text = text
        self.isPairingUri = isPairingUri
        self.mode = mode
        self.kind = kind
        self.hostName = hostName
        self.relayCount = relayCount
        self.staticPublicKeyPinned = staticPublicKeyPinned
        self.spkiPinned = spkiPinned
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.found = (try? c.decode(Bool.self, forKey: .found)) ?? false
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.isPairingUri = (try? c.decode(Bool.self, forKey: .isPairingUri)) ?? false
        self.mode = try? c.decodeIfPresent(String.self, forKey: .mode)
        self.kind = try? c.decodeIfPresent(String.self, forKey: .kind)
        self.hostName = try? c.decodeIfPresent(String.self, forKey: .hostName)
        self.relayCount = (try? c.decode(Int.self, forKey: .relayCount)) ?? 0
        self.staticPublicKeyPinned = (try? c.decode(Bool.self, forKey: .staticPublicKeyPinned)) ?? false
        self.spkiPinned = (try? c.decode(Bool.self, forKey: .spkiPinned)) ?? false
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

public struct HostProbeDTO: Codable, Sendable, Equatable {
    public let hostId: String
    public let reachable: Bool
    public let via: String
    public let rttMs: Int
    public let error: String?
    public let checkedAt: String?

    enum CodingKeys: String, CodingKey {
        case hostId = "host_id"
        case reachable, via
        case rttMs = "rtt_ms"
        case error
        case checkedAt = "checked_at"
    }

    public init(
        hostId: String = "",
        reachable: Bool = false,
        via: String = "",
        rttMs: Int = 0,
        error: String? = nil,
        checkedAt: String? = nil
    ) {
        self.hostId = hostId
        self.reachable = reachable
        self.via = via
        self.rttMs = rttMs
        self.error = error
        self.checkedAt = checkedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hostId = (try? c.decode(String.self, forKey: .hostId)) ?? ""
        self.reachable = (try? c.decode(Bool.self, forKey: .reachable)) ?? false
        self.via = (try? c.decode(String.self, forKey: .via)) ?? ""
        self.rttMs = (try? c.decode(Int.self, forKey: .rttMs)) ?? 0
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
        self.checkedAt = try? c.decodeIfPresent(String.self, forKey: .checkedAt)
    }
}

public struct TryLanUpgradeResultDTO: Codable, Sendable, Equatable {
    public let upgraded: Bool
    public let routeDiagnostics: RouteDiagnosticsDTO

    enum CodingKeys: String, CodingKey {
        case upgraded
        case routeDiagnostics = "route_diagnostics"
    }

    public init(upgraded: Bool = false, routeDiagnostics: RouteDiagnosticsDTO = RouteDiagnosticsDTO()) {
        self.upgraded = upgraded
        self.routeDiagnostics = routeDiagnostics
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.upgraded = (try? c.decode(Bool.self, forKey: .upgraded)) ?? false
        self.routeDiagnostics = (try? c.decode(RouteDiagnosticsDTO.self, forKey: .routeDiagnostics)) ?? RouteDiagnosticsDTO()
    }
}

public struct AccountRefDTO: Codable, Sendable, Equatable {
    public let id: String
    public let email: String?

    public init(id: String = "", email: String? = nil) {
        self.id = id
        self.email = email
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.email = try? c.decodeIfPresent(String.self, forKey: .email)
    }
}

public struct CurrentIdentityDTO: Codable, Sendable, Equatable {
    public let actors: [ActorRefDTO]
    public let account: AccountRefDTO?

    public init(actors: [ActorRefDTO] = [], account: AccountRefDTO? = nil) {
        self.actors = actors
        self.account = account
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.actors = (try? c.decode([ActorRefDTO].self, forKey: .actors)) ?? []
        self.account = try? c.decodeIfPresent(AccountRefDTO.self, forKey: .account)
    }
}

public struct CoreScopeDTO: Codable, Sendable, Equatable {
    public var workspaceVerified: Bool?
    public var workspaceScope: String?
    public var workspaceGeneration: UInt64?
    public var demoMode: Bool
    public var activeTab: Int
    public var activeHost: HostProfileDTO?
    public var prefs: AppPreferencesDTO
    public var activeLocale: String
    public var systemDark: Bool
    public var phase: String
    public var sseState: String
    public var online: Bool
    public var suspended: Bool
    public var biometricLocked: Bool
    public var rttMs: Int
    public var activeVia: String?
    public var activeRouteTier: String?
    public var activeEndpoint: String?
    public var relayEncrypted: Bool
    public var relayHost: String?
    public var staticPublicKeyPinned: Bool
    public var spkiPinned: Bool
    public var routeDiagnostics: RouteDiagnosticsDTO?
    public var relayPendingCode: String
    public var tenantId: String?
    public var identity: CurrentIdentityDTO?
    public var needsYouAvailable: Bool
    public var needsYouCounts: NeedsYouInboxCountsDTO
    public var pendingDecisionCount: Int
    public var blockedTerminalCount: Int
    public var unreadRoomTotal: Int64
    public var offlineViewingCache: Bool
    public var statusMessage: String?
    public var transientError: String?
    public var pendingPairUri: String
    public var pendingDeepLink: String
    public var composerReturnSends: Bool

    enum CodingKeys: String, CodingKey {
        case workspaceVerified = "workspace_verified"
        case workspaceScope = "workspace_scope"
        case workspaceGeneration = "workspace_generation"
        case demoMode = "demo_mode"
        case activeTab = "active_tab"
        case activeHost = "active_host"
        case prefs
        case activeLocale = "active_locale"
        case systemDark = "system_dark"
        case phase
        case sseState = "sse_state"
        case online, suspended
        case biometricLocked = "biometric_locked"
        case rttMs = "rtt_ms"
        case activeVia = "active_via"
        case activeRouteTier = "active_route_tier"
        case activeEndpoint = "active_endpoint"
        case relayEncrypted = "relay_encrypted"
        case relayHost = "relay_host"
        case staticPublicKeyPinned = "static_public_key_pinned"
        case spkiPinned = "spki_pinned"
        case routeDiagnostics = "route_diagnostics"
        case relayPendingCode = "relay_pending_code"
        case tenantId = "tenant_id"
        case identity
        case needsYouAvailable = "needs_you_available"
        case needsYouCounts = "needs_you_counts"
        case pendingDecisionCount = "pending_decision_count"
        case blockedTerminalCount = "blocked_terminal_count"
        case unreadRoomTotal = "unread_room_total"
        case offlineViewingCache = "offline_viewing_cache"
        case statusMessage = "status_message"
        case transientError = "transient_error"
        case pendingPairUri = "pending_pair_uri"
        case pendingDeepLink = "pending_deep_link"
        case composerReturnSends = "composer_return_sends"
    }

    public init(
        demoMode: Bool = false,
        activeTab: Int = 0,
        activeHost: HostProfileDTO? = nil,
        prefs: AppPreferencesDTO = AppPreferencesDTO(),
        activeLocale: String = "en",
        systemDark: Bool = false,
        phase: String = "disconnected",
        sseState: String = "disconnected",
        online: Bool = true,
        suspended: Bool = false,
        biometricLocked: Bool = false,
        rttMs: Int = 0,
        activeVia: String? = nil,
        activeRouteTier: String? = nil,
        activeEndpoint: String? = nil,
        relayEncrypted: Bool = false,
        relayHost: String? = nil,
        staticPublicKeyPinned: Bool = false,
        spkiPinned: Bool = false,
        routeDiagnostics: RouteDiagnosticsDTO? = nil,
        relayPendingCode: String = "",
        tenantId: String? = nil,
        identity: CurrentIdentityDTO? = nil,
        needsYouAvailable: Bool = false,
        needsYouCounts: NeedsYouInboxCountsDTO = NeedsYouInboxCountsDTO(),
        pendingDecisionCount: Int = 0,
        blockedTerminalCount: Int = 0,
        unreadRoomTotal: Int64 = 0,
        offlineViewingCache: Bool = false,
        statusMessage: String? = nil,
        transientError: String? = nil,
        pendingPairUri: String = "",
        pendingDeepLink: String = "",
        composerReturnSends: Bool = false
    ) {
        self.demoMode = demoMode
        self.activeTab = activeTab
        self.activeHost = activeHost
        self.prefs = prefs
        self.activeLocale = activeLocale
        self.systemDark = systemDark
        self.phase = phase
        self.sseState = sseState
        self.online = online
        self.suspended = suspended
        self.biometricLocked = biometricLocked
        self.rttMs = rttMs
        self.activeVia = activeVia
        self.activeRouteTier = activeRouteTier
        self.activeEndpoint = activeEndpoint
        self.relayEncrypted = relayEncrypted
        self.relayHost = relayHost
        self.staticPublicKeyPinned = staticPublicKeyPinned
        self.spkiPinned = spkiPinned
        self.routeDiagnostics = routeDiagnostics
        self.relayPendingCode = relayPendingCode
        self.tenantId = tenantId
        self.identity = identity
        self.needsYouAvailable = needsYouAvailable
        self.needsYouCounts = needsYouCounts
        self.pendingDecisionCount = pendingDecisionCount
        self.blockedTerminalCount = blockedTerminalCount
        self.unreadRoomTotal = unreadRoomTotal
        self.offlineViewingCache = offlineViewingCache
        self.statusMessage = statusMessage
        self.transientError = transientError
        self.pendingPairUri = pendingPairUri
        self.pendingDeepLink = pendingDeepLink
        self.composerReturnSends = composerReturnSends
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if c.contains(.workspaceVerified) {
            // A malformed capability marker must never downgrade to the legacy bridge.
            let verified = try? c.decode(Bool.self, forKey: .workspaceVerified)
            workspaceVerified = verified ?? false
            if verified != nil {
                workspaceScope = try? c.decode(String.self, forKey: .workspaceScope)
                workspaceGeneration = try? c.decode(UInt64.self, forKey: .workspaceGeneration)
            }
        }
        self.demoMode = (try? c.decode(Bool.self, forKey: .demoMode)) ?? false
        self.activeTab = (try? c.decode(Int.self, forKey: .activeTab)) ?? 0
        self.activeHost = try? c.decodeIfPresent(HostProfileDTO.self, forKey: .activeHost)
        self.prefs = (try? c.decode(AppPreferencesDTO.self, forKey: .prefs)) ?? AppPreferencesDTO()
        self.activeLocale = (try? c.decode(String.self, forKey: .activeLocale)) ?? "en"
        self.systemDark = (try? c.decode(Bool.self, forKey: .systemDark)) ?? false
        self.phase = (try? c.decode(String.self, forKey: .phase)) ?? "disconnected"
        self.sseState = (try? c.decode(String.self, forKey: .sseState)) ?? "disconnected"
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? !c.contains(.workspaceVerified)
        self.suspended = (try? c.decode(Bool.self, forKey: .suspended)) ?? false
        self.biometricLocked = (try? c.decode(Bool.self, forKey: .biometricLocked)) ?? false
        self.rttMs = (try? c.decode(Int.self, forKey: .rttMs)) ?? 0
        self.activeVia = try? c.decodeIfPresent(String.self, forKey: .activeVia)
        self.activeRouteTier = try? c.decodeIfPresent(String.self, forKey: .activeRouteTier)
        self.activeEndpoint = try? c.decodeIfPresent(String.self, forKey: .activeEndpoint)
        self.relayEncrypted = (try? c.decode(Bool.self, forKey: .relayEncrypted)) ?? false
        self.relayHost = try? c.decodeIfPresent(String.self, forKey: .relayHost)
        self.staticPublicKeyPinned = (try? c.decode(Bool.self, forKey: .staticPublicKeyPinned)) ?? false
        self.spkiPinned = (try? c.decode(Bool.self, forKey: .spkiPinned)) ?? false
        self.routeDiagnostics = try? c.decodeIfPresent(RouteDiagnosticsDTO.self, forKey: .routeDiagnostics)
        self.relayPendingCode = (try? c.decode(String.self, forKey: .relayPendingCode)) ?? ""
        self.tenantId = try? c.decodeIfPresent(String.self, forKey: .tenantId)
        self.identity = try? c.decodeIfPresent(CurrentIdentityDTO.self, forKey: .identity)
        self.needsYouAvailable = (try? c.decode(Bool.self, forKey: .needsYouAvailable)) ?? false
        self.needsYouCounts = (try? c.decode(NeedsYouInboxCountsDTO.self, forKey: .needsYouCounts)) ?? NeedsYouInboxCountsDTO()
        self.pendingDecisionCount = (try? c.decode(Int.self, forKey: .pendingDecisionCount)) ?? 0
        self.blockedTerminalCount = (try? c.decode(Int.self, forKey: .blockedTerminalCount)) ?? 0
        self.unreadRoomTotal = (try? c.decode(Int64.self, forKey: .unreadRoomTotal)) ?? 0
        self.offlineViewingCache = (try? c.decode(Bool.self, forKey: .offlineViewingCache)) ?? false
        self.statusMessage = try? c.decodeIfPresent(String.self, forKey: .statusMessage)
        self.transientError = try? c.decodeIfPresent(String.self, forKey: .transientError)
        self.pendingPairUri = (try? c.decode(String.self, forKey: .pendingPairUri)) ?? ""
        self.pendingDeepLink = (try? c.decode(String.self, forKey: .pendingDeepLink)) ?? ""
        self.composerReturnSends = (try? c.decode(Bool.self, forKey: .composerReturnSends)) ?? false
    }

    public var isConnected: Bool {
        demoMode || phase == "connected"
    }

    /// Resolves the active human actor ID for the current tenant, failing closed
    /// (empty string) when the tenant is known but no actor matches it.
    public func currentActorId() -> String {
        let actors = identity?.actors ?? []
        if actors.isEmpty {
            return demoMode ? "act_alex" : ""
        }
        let tid = tenantId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !tid.isEmpty {
            return actors.first { $0.tenantId == tid }?.id ?? ""
        }
        return actors.first?.id ?? ""
    }
}

public struct CompanionDeviceDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { deviceId }
    public let deviceId: String
    public let deviceName: String
    public let platform: String
    public let appVersion: String
    public let lastSeenAt: String
    public let isCurrent: Bool
    public let activeConnections: Int

    enum CodingKeys: String, CodingKey {
        case deviceId = "device_id"
        case deviceName = "device_name"
        case platform
        case appVersion = "app_version"
        case lastSeenAt = "last_seen_at"
        case isCurrent = "is_current"
        case activeConnections = "active_connections"
    }

    public init(
        deviceId: String = "",
        deviceName: String = "",
        platform: String = "",
        appVersion: String = "",
        lastSeenAt: String = "",
        isCurrent: Bool = false,
        activeConnections: Int = 0
    ) {
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.platform = platform
        self.appVersion = appVersion
        self.lastSeenAt = lastSeenAt
        self.isCurrent = isCurrent
        self.activeConnections = activeConnections
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.deviceId = (try? c.decode(String.self, forKey: .deviceId)) ?? ""
        self.deviceName = (try? c.decode(String.self, forKey: .deviceName)) ?? ""
        self.platform = (try? c.decode(String.self, forKey: .platform)) ?? ""
        self.appVersion = (try? c.decode(String.self, forKey: .appVersion)) ?? ""
        self.lastSeenAt = (try? c.decode(String.self, forKey: .lastSeenAt)) ?? ""
        self.isCurrent = (try? c.decode(Bool.self, forKey: .isCurrent)) ?? false
        self.activeConnections = (try? c.decode(Int.self, forKey: .activeConnections)) ?? 0
    }
}

public struct CacheStatsDTO: Codable, Sendable, Equatable {
    public let rooms: Int64
    public let messages: Int64
    public let workItems: Int64
    public let routines: Int64
    public let pocketNotes: Int64
    public let documents: Int64
    public let outbox: Int64
    public let embeddings: Int64
    public let memoryEntries: Int64
    public let wikiNodes: Int64

    enum CodingKeys: String, CodingKey {
        case rooms = "Rooms"
        case messages = "Messages"
        case workItems = "WorkItems"
        case routines = "Routines"
        case pocketNotes = "PocketNotes"
        case documents = "Documents"
        case outbox = "Outbox"
        case embeddings = "Embeddings"
        case memoryEntries = "MemoryEntries"
        case wikiNodes = "WikiNodes"
    }

    public var totalRows: Int64 {
        rooms + messages + workItems + routines + pocketNotes + documents + outbox + embeddings + memoryEntries + wikiNodes
    }

    public init(
        rooms: Int64 = 0,
        messages: Int64 = 0,
        workItems: Int64 = 0,
        routines: Int64 = 0,
        pocketNotes: Int64 = 0,
        documents: Int64 = 0,
        outbox: Int64 = 0,
        embeddings: Int64 = 0,
        memoryEntries: Int64 = 0,
        wikiNodes: Int64 = 0
    ) {
        self.rooms = rooms
        self.messages = messages
        self.workItems = workItems
        self.routines = routines
        self.pocketNotes = pocketNotes
        self.documents = documents
        self.outbox = outbox
        self.embeddings = embeddings
        self.memoryEntries = memoryEntries
        self.wikiNodes = wikiNodes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.rooms = (try? c.decode(Int64.self, forKey: .rooms)) ?? 0
        self.messages = (try? c.decode(Int64.self, forKey: .messages)) ?? 0
        self.workItems = (try? c.decode(Int64.self, forKey: .workItems)) ?? 0
        self.routines = (try? c.decode(Int64.self, forKey: .routines)) ?? 0
        self.pocketNotes = (try? c.decode(Int64.self, forKey: .pocketNotes)) ?? 0
        self.documents = (try? c.decode(Int64.self, forKey: .documents)) ?? 0
        self.outbox = (try? c.decode(Int64.self, forKey: .outbox)) ?? 0
        self.embeddings = (try? c.decode(Int64.self, forKey: .embeddings)) ?? 0
        self.memoryEntries = (try? c.decode(Int64.self, forKey: .memoryEntries)) ?? 0
        self.wikiNodes = (try? c.decode(Int64.self, forKey: .wikiNodes)) ?? 0
    }
}

public struct SettingsScopeDTO: Codable, Sendable, Equatable {
    public var prefs: AppPreferencesDTO
    public var activeLocale: String
    public var hosts: [HostProfileDTO]
    public var activeHost: HostProfileDTO?
    public var companionDevices: [CompanionDeviceDTO]
    public var routeDiagnostics: RouteDiagnosticsDTO?
    public var cacheStats: CacheStatsDTO
    public var update: UpdaterSnapshotDTO?
    public var pushStatus: PushStatusDTO?

    enum CodingKeys: String, CodingKey {
        case prefs, update
        case activeLocale = "active_locale"
        case hosts
        case activeHost = "active_host"
        case companionDevices = "companion_devices"
        case routeDiagnostics = "route_diagnostics"
        case cacheStats = "cache_stats"
        case pushStatus = "push_status"
    }

    public init(
        prefs: AppPreferencesDTO = AppPreferencesDTO(),
        activeLocale: String = "en",
        hosts: [HostProfileDTO] = [],
        activeHost: HostProfileDTO? = nil,
        companionDevices: [CompanionDeviceDTO] = [],
        routeDiagnostics: RouteDiagnosticsDTO? = nil,
        cacheStats: CacheStatsDTO = CacheStatsDTO(),
        update: UpdaterSnapshotDTO? = nil,
        pushStatus: PushStatusDTO? = nil
    ) {
        self.prefs = prefs
        self.activeLocale = activeLocale
        self.hosts = hosts
        self.activeHost = activeHost
        self.companionDevices = companionDevices
        self.routeDiagnostics = routeDiagnostics
        self.cacheStats = cacheStats
        self.update = update
        self.pushStatus = pushStatus
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.prefs = (try? c.decode(AppPreferencesDTO.self, forKey: .prefs)) ?? AppPreferencesDTO()
        self.activeLocale = (try? c.decode(String.self, forKey: .activeLocale)) ?? "en"
        self.hosts = (try? c.decode([HostProfileDTO].self, forKey: .hosts)) ?? []
        self.activeHost = try? c.decodeIfPresent(HostProfileDTO.self, forKey: .activeHost)
        self.companionDevices = (try? c.decode([CompanionDeviceDTO].self, forKey: .companionDevices)) ?? []
        self.routeDiagnostics = try? c.decodeIfPresent(RouteDiagnosticsDTO.self, forKey: .routeDiagnostics)
        self.cacheStats = (try? c.decode(CacheStatsDTO.self, forKey: .cacheStats)) ?? CacheStatsDTO()
        self.update = try? c.decodeIfPresent(UpdaterSnapshotDTO.self, forKey: .update)
        self.pushStatus = try? c.decodeIfPresent(PushStatusDTO.self, forKey: .pushStatus)
    }
}

public struct DiagnosticsScopeDTO: Codable, Sendable, Equatable {
    public let text: String
    public let cacheStats: CacheStatsDTO

    enum CodingKeys: String, CodingKey {
        case text
        case cacheStats = "cache_stats"
    }

    public init(text: String = "", cacheStats: CacheStatsDTO = CacheStatsDTO()) {
        self.text = text
        self.cacheStats = cacheStats
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.cacheStats = (try? c.decode(CacheStatsDTO.self, forKey: .cacheStats)) ?? CacheStatsDTO()
    }
}

public struct ActorRefDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let tenantId: String
    public let kind: String
    public let displayName: String

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case kind
        case displayName = "display_name"
    }

    public init(id: String = "", tenantId: String = "", kind: String = "agent", displayName: String = "") {
        self.id = id
        self.tenantId = tenantId
        self.kind = kind
        self.displayName = displayName
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? "agent"
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
    }
}

public struct LatestMessageSummaryDTO: Codable, Sendable, Equatable {
    public let id: String
    public let roomSeq: Int64?
    public let rawMessage: String
    public let messageKind: String
    public let author: ActorRefDTO?
    public let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case roomSeq = "room_seq"
        case rawMessage = "raw_message"
        case messageKind = "message_kind"
        case author
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        roomSeq: Int64? = nil,
        rawMessage: String = "",
        messageKind: String = "conversation",
        author: ActorRefDTO? = nil,
        createdAt: String? = nil
    ) {
        self.id = id
        self.roomSeq = roomSeq
        self.rawMessage = rawMessage
        self.messageKind = messageKind
        self.author = author
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.roomSeq = try? c.decodeIfPresent(Int64.self, forKey: .roomSeq)
        self.rawMessage = (try? c.decode(String.self, forKey: .rawMessage)) ?? ""
        self.messageKind = (try? c.decode(String.self, forKey: .messageKind)) ?? "conversation"
        self.author = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .author)
        self.createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
    }
}

public struct RoomListItemDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let tenantId: String
    public let kind: String
    public var name: String
    public var description: String?
    public let createdBy: ActorRefDTO?
    public let directPeer: ActorRefDTO?
    public let directPeerActive: Bool?
    public let parentRoomId: String?
    public let rootMessageId: String?
    public let sideChatOfRoomId: String?
    public var participation: String?
    public let memberPreview: [ActorRefDTO]
    public var latestMessage: LatestMessageSummaryDTO?
    public var latestRoomSeq: Int64
    public var readThroughRoomSeq: Int64
    public var unreadMessageCount: Int64
    public var unreadMentionCount: Int64
    public var pinnedAt: String?
    public var archivedAt: String?
    public let createdAt: String?
    public var updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case kind, name, description
        case createdBy = "created_by"
        case directPeer = "direct_peer"
        case directPeerActive = "direct_peer_active"
        case parentRoomId = "parent_room_id"
        case rootMessageId = "root_message_id"
        case sideChatOfRoomId = "side_chat_of_room_id"
        case participation
        case memberPreview = "member_preview"
        case latestMessage = "latest_message"
        case latestRoomSeq = "latest_room_seq"
        case readThroughRoomSeq = "read_through_room_seq"
        case unreadMessageCount = "unread_message_count"
        case unreadMentionCount = "unread_mention_count"
        case pinnedAt = "pinned_at"
        case archivedAt = "archived_at"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public var isPinned: Bool { !(pinnedAt ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    public var isArchived: Bool { !(archivedAt ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    public var isLeft: Bool { participation?.lowercased() == "left" }
    public var isDirect: Bool { kind.lowercased() == "direct" }
    public var isGroup: Bool {
        let lower = kind.lowercased()
        return lower == "group" || lower == "room"
    }
    public var isThread: Bool { kind.lowercased() == "thread" }

    public init(
        id: String,
        tenantId: String = "",
        kind: String = "group",
        name: String,
        description: String? = nil,
        createdBy: ActorRefDTO? = nil,
        directPeer: ActorRefDTO? = nil,
        directPeerActive: Bool? = nil,
        parentRoomId: String? = nil,
        rootMessageId: String? = nil,
        sideChatOfRoomId: String? = nil,
        participation: String? = nil,
        memberPreview: [ActorRefDTO] = [],
        latestMessage: LatestMessageSummaryDTO? = nil,
        latestRoomSeq: Int64 = 0,
        readThroughRoomSeq: Int64 = 0,
        unreadMessageCount: Int64 = 0,
        unreadMentionCount: Int64 = 0,
        pinnedAt: String? = nil,
        archivedAt: String? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.tenantId = tenantId
        self.kind = kind
        self.name = name
        self.description = description
        self.createdBy = createdBy
        self.directPeer = directPeer
        self.directPeerActive = directPeerActive
        self.parentRoomId = parentRoomId
        self.rootMessageId = rootMessageId
        self.sideChatOfRoomId = sideChatOfRoomId
        self.participation = participation
        self.memberPreview = memberPreview
        self.latestMessage = latestMessage
        self.latestRoomSeq = latestRoomSeq
        self.readThroughRoomSeq = readThroughRoomSeq
        self.unreadMessageCount = unreadMessageCount
        self.unreadMentionCount = unreadMentionCount
        self.pinnedAt = pinnedAt
        self.archivedAt = archivedAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? "group"
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.description = try? c.decodeIfPresent(String.self, forKey: .description)
        self.createdBy = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .createdBy)
        self.directPeer = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .directPeer)
        self.directPeerActive = try? c.decodeIfPresent(Bool.self, forKey: .directPeerActive)
        self.parentRoomId = try? c.decodeIfPresent(String.self, forKey: .parentRoomId)
        self.rootMessageId = try? c.decodeIfPresent(String.self, forKey: .rootMessageId)
        self.sideChatOfRoomId = try? c.decodeIfPresent(String.self, forKey: .sideChatOfRoomId)
        self.participation = try? c.decodeIfPresent(String.self, forKey: .participation)
        self.memberPreview = (try? c.decode([ActorRefDTO].self, forKey: .memberPreview)) ?? []
        self.latestMessage = try? c.decodeIfPresent(LatestMessageSummaryDTO.self, forKey: .latestMessage)
        self.latestRoomSeq = (try? c.decode(Int64.self, forKey: .latestRoomSeq)) ?? 0
        self.readThroughRoomSeq = (try? c.decode(Int64.self, forKey: .readThroughRoomSeq)) ?? 0
        self.unreadMessageCount = (try? c.decode(Int64.self, forKey: .unreadMessageCount)) ?? 0
        self.unreadMentionCount = (try? c.decode(Int64.self, forKey: .unreadMentionCount)) ?? 0
        self.pinnedAt = try? c.decodeIfPresent(String.self, forKey: .pinnedAt)
        self.archivedAt = try? c.decodeIfPresent(String.self, forKey: .archivedAt)
        self.createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
        self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct DecisionCardDTO: Codable, Sendable, Equatable {
    public let cardType: String
    public let decisionId: String
    public let kind: String
    public var status: String
    public let title: String
    public let intent: String?
    public let version: Int64
    public let payloadDigest: String?
    public var outcome: String?
    public let requester: ActorRefDTO?
    public let decisionOwner: ActorRefDTO
    public var decidedBy: ActorRefDTO?
    public var decidedAt: String?
    public let expiresAt: String?
    public var answer: JSONValue?
    public let agentChange: JSONValue?
    public let browserConnection: JSONValue?
    public let cliActionConfirmation: JSONValue?
    public let computerPermission: JSONValue?
    public let connectionAuth: JSONValue?
    public let connectorWrite: JSONValue?
    public let externalAccessRequest: JSONValue?
    public let profileSetup: JSONValue?
    public let providerKey: JSONValue?
    public let question: JSONValue?
    public let roomCreation: JSONValue?
    public let runtimePermission: JSONValue?
    public let searchKey: JSONValue?

    enum CodingKeys: String, CodingKey {
        case cardType = "card_type"
        case decisionId = "decision_id"
        case kind, status, title, intent, version
        case payloadDigest = "payload_digest"
        case outcome
        case requester
        case decisionOwner = "decision_owner"
        case decidedBy = "decided_by"
        case decidedAt = "decided_at"
        case expiresAt = "expires_at"
        case answer
        case agentChange = "agent_change"
        case browserConnection = "browser_connection"
        case cliActionConfirmation = "cli_action_confirmation"
        case computerPermission = "computer_permission"
        case connectionAuth = "connection_auth"
        case connectorWrite = "connector_write"
        case externalAccessRequest = "external_access_request"
        case profileSetup = "profile_setup"
        case providerKey = "provider_key"
        case question
        case roomCreation = "room_creation"
        case runtimePermission = "runtime_permission"
        case searchKey = "search_key"
    }

    public var isPending: Bool {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "pending" || lower == "open" || lower == "waiting" || lower == "requested"
    }

    public init(
        cardType: String = "decision_requested",
        decisionId: String = "",
        kind: String = "",
        status: String = "pending",
        title: String = "",
        intent: String? = nil,
        version: Int64 = 1,
        payloadDigest: String? = nil,
        outcome: String? = nil,
        requester: ActorRefDTO? = nil,
        decisionOwner: ActorRefDTO = ActorRefDTO(),
        decidedBy: ActorRefDTO? = nil,
        decidedAt: String? = nil,
        expiresAt: String? = nil,
        answer: JSONValue? = nil,
        agentChange: JSONValue? = nil,
        browserConnection: JSONValue? = nil,
        cliActionConfirmation: JSONValue? = nil,
        computerPermission: JSONValue? = nil,
        connectionAuth: JSONValue? = nil,
        connectorWrite: JSONValue? = nil,
        externalAccessRequest: JSONValue? = nil,
        profileSetup: JSONValue? = nil,
        providerKey: JSONValue? = nil,
        question: JSONValue? = nil,
        roomCreation: JSONValue? = nil,
        runtimePermission: JSONValue? = nil,
        searchKey: JSONValue? = nil
    ) {
        self.cardType = cardType
        self.decisionId = decisionId
        self.kind = kind
        self.status = status
        self.title = title
        self.intent = intent
        self.version = version
        self.payloadDigest = payloadDigest
        self.outcome = outcome
        self.requester = requester
        self.decisionOwner = decisionOwner
        self.decidedBy = decidedBy
        self.decidedAt = decidedAt
        self.expiresAt = expiresAt
        self.answer = answer
        self.agentChange = agentChange
        self.browserConnection = browserConnection
        self.cliActionConfirmation = cliActionConfirmation
        self.computerPermission = computerPermission
        self.connectionAuth = connectionAuth
        self.connectorWrite = connectorWrite
        self.externalAccessRequest = externalAccessRequest
        self.profileSetup = profileSetup
        self.providerKey = providerKey
        self.question = question
        self.roomCreation = roomCreation
        self.runtimePermission = runtimePermission
        self.searchKey = searchKey
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.cardType = (try? c.decode(String.self, forKey: .cardType)) ?? "decision_requested"
        self.decisionId = (try? c.decode(String.self, forKey: .decisionId)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "pending"
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.intent = try? c.decodeIfPresent(String.self, forKey: .intent)
        self.version = (try? c.decode(Int64.self, forKey: .version)) ?? 1
        self.payloadDigest = try? c.decodeIfPresent(String.self, forKey: .payloadDigest)
        self.outcome = try? c.decodeIfPresent(String.self, forKey: .outcome)
        self.requester = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .requester)
        self.decisionOwner = (try? c.decode(ActorRefDTO.self, forKey: .decisionOwner)) ?? ActorRefDTO()
        self.decidedBy = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .decidedBy)
        self.decidedAt = try? c.decodeIfPresent(String.self, forKey: .decidedAt)
        self.expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.answer = try? c.decodeIfPresent(JSONValue.self, forKey: .answer)
        self.agentChange = try? c.decodeIfPresent(JSONValue.self, forKey: .agentChange)
        self.browserConnection = try? c.decodeIfPresent(JSONValue.self, forKey: .browserConnection)
        self.cliActionConfirmation = try? c.decodeIfPresent(JSONValue.self, forKey: .cliActionConfirmation)
        self.computerPermission = try? c.decodeIfPresent(JSONValue.self, forKey: .computerPermission)
        self.connectionAuth = try? c.decodeIfPresent(JSONValue.self, forKey: .connectionAuth)
        self.connectorWrite = try? c.decodeIfPresent(JSONValue.self, forKey: .connectorWrite)
        self.externalAccessRequest = try? c.decodeIfPresent(JSONValue.self, forKey: .externalAccessRequest)
        self.profileSetup = try? c.decodeIfPresent(JSONValue.self, forKey: .profileSetup)
        self.providerKey = try? c.decodeIfPresent(JSONValue.self, forKey: .providerKey)
        self.question = try? c.decodeIfPresent(JSONValue.self, forKey: .question)
        self.roomCreation = try? c.decodeIfPresent(JSONValue.self, forKey: .roomCreation)
        self.runtimePermission = try? c.decodeIfPresent(JSONValue.self, forKey: .runtimePermission)
        self.searchKey = try? c.decodeIfPresent(JSONValue.self, forKey: .searchKey)
    }
}

public struct PendingDecisionDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(roomId):\(card.decisionId)" }
    public let roomId: String
    public let roomName: String
    public let roomKind: String
    public let parentRoomId: String?
    public let alterEgoTaskId: String?
    public let messageId: String
    public let card: DecisionCardDTO
    public let createdAt: String
    public let snoozed: Bool
    public let snoozedUntil: String?

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case roomName = "room_name"
        case roomKind = "room_kind"
        case parentRoomId = "parent_room_id"
        case alterEgoTaskId = "alter_ego_task_id"
        case messageId = "message_id"
        case card
        case createdAt = "created_at"
        case snoozed
        case snoozedUntil = "snoozed_until"
    }

    public init(
        roomId: String,
        roomName: String,
        roomKind: String = "group",
        parentRoomId: String? = nil,
        alterEgoTaskId: String? = nil,
        messageId: String = "",
        card: DecisionCardDTO,
        createdAt: String = "",
        snoozed: Bool = false,
        snoozedUntil: String? = nil
    ) {
        self.roomId = roomId
        self.roomName = roomName
        self.roomKind = roomKind
        self.parentRoomId = parentRoomId
        self.alterEgoTaskId = alterEgoTaskId
        self.messageId = messageId
        self.card = card
        self.createdAt = createdAt
        self.snoozed = snoozed
        self.snoozedUntil = snoozedUntil
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.roomName = (try? c.decode(String.self, forKey: .roomName)) ?? ""
        self.roomKind = (try? c.decode(String.self, forKey: .roomKind)) ?? "group"
        self.parentRoomId = try? c.decodeIfPresent(String.self, forKey: .parentRoomId)
        self.alterEgoTaskId = try? c.decodeIfPresent(String.self, forKey: .alterEgoTaskId)
        self.messageId = (try? c.decode(String.self, forKey: .messageId)) ?? ""
        self.card = (try? c.decode(DecisionCardDTO.self, forKey: .card)) ?? DecisionCardDTO()
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.snoozed = (try? c.decode(Bool.self, forKey: .snoozed)) ?? false
        self.snoozedUntil = try? c.decodeIfPresent(String.self, forKey: .snoozedUntil)
    }
}

public struct RoomsScopeDTO: Codable, Sendable, Equatable {
    public var rooms: [RoomListItemDTO]
    public var organization: RoomSidebarOrganizationDTO
    public var workingRoomIds: [String: Bool]
    public var runningTasksByRoom: [String: [TenantRunningTaskDTO]]
    public var pendingDecisions: [PendingDecisionDTO]
    public var actorAvatars: [String: ResolvedAvatarDTO]

    enum CodingKeys: String, CodingKey {
        case rooms
        case organization
        case workingRoomIds = "working_room_ids"
        case runningTasksByRoom = "running_tasks_by_room"
        case pendingDecisions = "pending_decisions"
        case actorAvatars = "actor_avatars"
    }

    public init(
        rooms: [RoomListItemDTO] = [],
        organization: RoomSidebarOrganizationDTO = RoomSidebarOrganizationDTO(),
        workingRoomIds: [String: Bool] = [:],
        runningTasksByRoom: [String: [TenantRunningTaskDTO]] = [:],
        pendingDecisions: [PendingDecisionDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:]
    ) {
        self.rooms = rooms
        self.organization = organization
        self.workingRoomIds = workingRoomIds
        self.runningTasksByRoom = runningTasksByRoom
        self.pendingDecisions = pendingDecisions
        self.actorAvatars = actorAvatars
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.rooms = (try? c.decode([RoomListItemDTO].self, forKey: .rooms)) ?? []
        self.organization = (try? c.decode(RoomSidebarOrganizationDTO.self, forKey: .organization)) ?? RoomSidebarOrganizationDTO()
        self.workingRoomIds = (try? c.decode([String: Bool].self, forKey: .workingRoomIds)) ?? [:]
        self.runningTasksByRoom = (try? c.decode([String: [TenantRunningTaskDTO]].self, forKey: .runningTasksByRoom)) ?? [:]
        self.pendingDecisions = (try? c.decode([PendingDecisionDTO].self, forKey: .pendingDecisions)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
    }
}

public struct BlockedTerminalDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let computerId: String
    public let computerName: String
    public let computerOnline: Bool
    public let address: String
    public let machine: String?
    public let turn: Int
    public let statusMs: Int64
    public let app: String?
    public let name: String
    public let cwd: String?
    public let title: String
    public let roomId: String?
    public let roomName: String
    public let blockKind: String?
    public let blockReason: String?
    public let tail: String?
    public let updatedAt: String?
    public let snoozed: Bool
    public let snoozedUntil: String?

    enum CodingKeys: String, CodingKey {
        case id
        case computerId = "computer_id"
        case computerName = "computer_name"
        case computerOnline = "computer_online"
        case address, machine, turn
        case statusMs = "status_ms"
        case app, name, cwd, title
        case roomId = "room_id"
        case roomName = "room_name"
        case blockKind = "block_kind"
        case blockReason = "block_reason"
        case tail
        case updatedAt = "updated_at"
        case snoozed
        case snoozedUntil = "snoozed_until"
    }

    public init(
        id: String = "",
        computerId: String = "",
        computerName: String = "",
        computerOnline: Bool = true,
        address: String = "",
        machine: String? = nil,
        turn: Int = 0,
        statusMs: Int64 = 0,
        app: String? = nil,
        name: String = "",
        cwd: String? = nil,
        title: String = "",
        roomId: String? = nil,
        roomName: String = "",
        blockKind: String? = nil,
        blockReason: String? = nil,
        tail: String? = nil,
        updatedAt: String? = nil,
        snoozed: Bool = false,
        snoozedUntil: String? = nil
    ) {
        self.id = id
        self.computerId = computerId
        self.computerName = computerName
        self.computerOnline = computerOnline
        self.address = address
        self.machine = machine
        self.turn = turn
        self.statusMs = statusMs
        self.app = app
        self.name = name
        self.cwd = cwd
        self.title = title
        self.roomId = roomId
        self.roomName = roomName
        self.blockKind = blockKind
        self.blockReason = blockReason
        self.tail = tail
        self.updatedAt = updatedAt
        self.snoozed = snoozed
        self.snoozedUntil = snoozedUntil
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.computerName = (try? c.decode(String.self, forKey: .computerName)) ?? ""
        self.computerOnline = (try? c.decode(Bool.self, forKey: .computerOnline)) ?? true
        self.address = (try? c.decode(String.self, forKey: .address)) ?? ""
        self.machine = try? c.decodeIfPresent(String.self, forKey: .machine)
        if let intTurn = try? c.decode(Int.self, forKey: .turn) {
            self.turn = intTurn
        } else if let strTurn = try? c.decode(String.self, forKey: .turn), let parsed = Int(strTurn) {
            self.turn = parsed
        } else {
            self.turn = 0
        }
        self.statusMs = (try? c.decode(Int64.self, forKey: .statusMs)) ?? 0
        self.app = try? c.decodeIfPresent(String.self, forKey: .app)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.cwd = try? c.decodeIfPresent(String.self, forKey: .cwd)
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.roomId = try? c.decodeIfPresent(String.self, forKey: .roomId)
        self.roomName = (try? c.decode(String.self, forKey: .roomName)) ?? ""
        self.blockKind = try? c.decodeIfPresent(String.self, forKey: .blockKind)
        self.blockReason = try? c.decodeIfPresent(String.self, forKey: .blockReason)
        self.tail = try? c.decodeIfPresent(String.self, forKey: .tail)
        self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
        self.snoozed = (try? c.decode(Bool.self, forKey: .snoozed)) ?? false
        self.snoozedUntil = try? c.decodeIfPresent(String.self, forKey: .snoozedUntil)
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(computerId, forKey: .computerId)
        try c.encode(computerName, forKey: .computerName)
        try c.encode(computerOnline, forKey: .computerOnline)
        try c.encode(address, forKey: .address)
        try c.encodeIfPresent(machine, forKey: .machine)
        try c.encode(turn, forKey: .turn)
        try c.encode(statusMs, forKey: .statusMs)
        try c.encodeIfPresent(app, forKey: .app)
        try c.encode(name, forKey: .name)
        try c.encodeIfPresent(cwd, forKey: .cwd)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(roomId, forKey: .roomId)
        try c.encode(roomName, forKey: .roomName)
        try c.encodeIfPresent(blockKind, forKey: .blockKind)
        try c.encodeIfPresent(blockReason, forKey: .blockReason)
        try c.encodeIfPresent(tail, forKey: .tail)
        try c.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try c.encode(snoozed, forKey: .snoozed)
        if let snoozedUntil, !snoozedUntil.isEmpty {
            try c.encode(snoozedUntil, forKey: .snoozedUntil)
        }
    }
}

public struct LiveScopeDTO: Codable, Sendable, Equatable {
    public var activeRuns: [RoomRunStatusDTO]
    public var runningTasks: [TenantRunningTaskDTO]
    public var pendingDecisions: [PendingDecisionDTO]
    public var snoozedDecisions: [PendingDecisionDTO]
    public var blockedTerminals: [BlockedTerminalDTO]
    public var snoozedTerminals: [BlockedTerminalDTO]
    public var waitingWorkItems: [NeedsYouInboxWorkItemEntryDTO]
    public var snoozedWorkItems: [NeedsYouInboxWorkItemEntryDTO]
    public var computers: [LocalComputerDTO]
    public var localModels: LocalModelsViewDTO?
    public var modelSource: ModelSourceViewDTO?
    public var actorAvatars: [String: ResolvedAvatarDTO]
    public var needsYouAvailable: Bool
    public var needsYouCounts: NeedsYouInboxCountsDTO

    enum CodingKeys: String, CodingKey {
        case activeRuns = "active_runs"
        case runningTasks = "running_tasks"
        case pendingDecisions = "pending_decisions"
        case snoozedDecisions = "snoozed_decisions"
        case blockedTerminals = "blocked_terminals"
        case snoozedTerminals = "snoozed_terminals"
        case waitingWorkItems = "waiting_work_items"
        case snoozedWorkItems = "snoozed_work_items"
        case computers
        case localModels = "local_models"
        case modelSource = "model_source"
        case actorAvatars = "actor_avatars"
        case needsYouAvailable = "needs_you_available"
        case needsYouCounts = "needs_you_counts"
    }

    public init(
        activeRuns: [RoomRunStatusDTO] = [],
        runningTasks: [TenantRunningTaskDTO] = [],
        pendingDecisions: [PendingDecisionDTO] = [],
        snoozedDecisions: [PendingDecisionDTO] = [],
        blockedTerminals: [BlockedTerminalDTO] = [],
        snoozedTerminals: [BlockedTerminalDTO] = [],
        waitingWorkItems: [NeedsYouInboxWorkItemEntryDTO] = [],
        snoozedWorkItems: [NeedsYouInboxWorkItemEntryDTO] = [],
        computers: [LocalComputerDTO] = [],
        localModels: LocalModelsViewDTO? = nil,
        modelSource: ModelSourceViewDTO? = nil,
        actorAvatars: [String: ResolvedAvatarDTO] = [:],
        needsYouAvailable: Bool = false,
        needsYouCounts: NeedsYouInboxCountsDTO = NeedsYouInboxCountsDTO()
    ) {
        self.activeRuns = activeRuns
        self.runningTasks = runningTasks
        self.pendingDecisions = pendingDecisions
        self.snoozedDecisions = snoozedDecisions
        self.blockedTerminals = blockedTerminals
        self.snoozedTerminals = snoozedTerminals
        self.waitingWorkItems = waitingWorkItems
        self.snoozedWorkItems = snoozedWorkItems
        self.computers = computers
        self.localModels = localModels
        self.modelSource = modelSource
        self.actorAvatars = actorAvatars
        self.needsYouAvailable = needsYouAvailable
        self.needsYouCounts = needsYouCounts
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.activeRuns = (try? c.decode([RoomRunStatusDTO].self, forKey: .activeRuns)) ?? []
        self.runningTasks = (try? c.decode([TenantRunningTaskDTO].self, forKey: .runningTasks)) ?? []
        self.pendingDecisions = (try? c.decode([PendingDecisionDTO].self, forKey: .pendingDecisions)) ?? []
        self.snoozedDecisions = (try? c.decode([PendingDecisionDTO].self, forKey: .snoozedDecisions)) ?? []
        self.blockedTerminals = (try? c.decode([BlockedTerminalDTO].self, forKey: .blockedTerminals)) ?? []
        self.snoozedTerminals = (try? c.decode([BlockedTerminalDTO].self, forKey: .snoozedTerminals)) ?? []
        self.waitingWorkItems = (try? c.decode([NeedsYouInboxWorkItemEntryDTO].self, forKey: .waitingWorkItems)) ?? []
        self.snoozedWorkItems = (try? c.decode([NeedsYouInboxWorkItemEntryDTO].self, forKey: .snoozedWorkItems)) ?? []
        self.computers = (try? c.decode([LocalComputerDTO].self, forKey: .computers)) ?? []
        self.localModels = try? c.decodeIfPresent(LocalModelsViewDTO.self, forKey: .localModels)
        self.modelSource = try? c.decodeIfPresent(ModelSourceViewDTO.self, forKey: .modelSource)
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
        self.needsYouAvailable = (try? c.decode(Bool.self, forKey: .needsYouAvailable)) ?? false
        self.needsYouCounts = (try? c.decode(NeedsYouInboxCountsDTO.self, forKey: .needsYouCounts)) ?? NeedsYouInboxCountsDTO()
    }
}

public struct TenantAgentDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { actor.id }
    public let actor: ActorRefDTO
    public let agentType: String
    public let avatarKey: String?
    public let description: String

    enum CodingKeys: String, CodingKey {
        case actor
        case agentType = "agent_type"
        case avatarKey = "avatar_key"
        case description
    }

    public init(actor: ActorRefDTO, agentType: String = "specialist", avatarKey: String? = nil, description: String = "") {
        self.actor = actor
        self.agentType = agentType
        self.avatarKey = avatarKey
        self.description = description
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.actor = (try? c.decode(ActorRefDTO.self, forKey: .actor)) ?? ActorRefDTO()
        self.agentType = (try? c.decode(String.self, forKey: .agentType)) ?? "specialist"
        self.avatarKey = try? c.decodeIfPresent(String.self, forKey: .avatarKey)
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
    }
}

public struct LibraryScopeDTO: Codable, Sendable, Equatable {
    public var documents: [DocItemDTO]
    public var agents: [TenantAgentDTO]
    public var actors: [ActorRefDTO]
    public var skillManifests: [SkillManifestDTO]
    public var actorAvatars: [String: ResolvedAvatarDTO]

    enum CodingKeys: String, CodingKey {
        case documents, agents, actors
        case skillManifests = "skill_manifests"
        case actorAvatars = "actor_avatars"
    }

    public init(
        documents: [DocItemDTO] = [],
        agents: [TenantAgentDTO] = [],
        actors: [ActorRefDTO] = [],
        skillManifests: [SkillManifestDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:]
    ) {
        self.documents = documents
        self.agents = agents
        self.actors = actors
        self.skillManifests = skillManifests
        self.actorAvatars = actorAvatars
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.documents = (try? c.decode([DocItemDTO].self, forKey: .documents)) ?? []
        self.agents = (try? c.decode([TenantAgentDTO].self, forKey: .agents)) ?? []
        self.actors = (try? c.decode([ActorRefDTO].self, forKey: .actors)) ?? []
        self.skillManifests = (try? c.decode([SkillManifestDTO].self, forKey: .skillManifests)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
    }
}
