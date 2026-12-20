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
    public let id: String?
    public let type: String
    public let payload: JSONValue?

    public init(
        v: Int = CoreBridgeConstants.schemaVersion,
        id: String? = nil,
        type: String,
        payload: JSONValue? = nil
    ) {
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
    public let scopes: [String]
    public let roomId: String?
    public let runId: String?
    public let sinceRev: UInt64

    enum CodingKeys: String, CodingKey {
        case v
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
        sinceRev: UInt64 = 0
    ) {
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
    public var composerReturnSends: Bool

    enum CodingKeys: String, CodingKey {
        case theme
        case language
        case hapticsDisabled = "haptics_disabled"
        case biometricLock = "biometric_lock"
        case composerReturnSends = "composer_return_sends"
    }

    public init(
        theme: String = "system",
        language: String = "system",
        hapticsDisabled: Bool = false,
        biometricLock: Bool = false,
        composerReturnSends: Bool = false
    ) {
        self.theme = theme
        self.language = language
        self.hapticsDisabled = hapticsDisabled
        self.biometricLock = biometricLock
        self.composerReturnSends = composerReturnSends
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.theme = (try? c.decode(String.self, forKey: .theme)) ?? "system"
        self.language = (try? c.decode(String.self, forKey: .language)) ?? "system"
        self.hapticsDisabled = (try? c.decode(Bool.self, forKey: .hapticsDisabled)) ?? false
        self.biometricLock = (try? c.decode(Bool.self, forKey: .biometricLock)) ?? false
        self.composerReturnSends = (try? c.decode(Bool.self, forKey: .composerReturnSends)) ?? false
    }
}

public struct HostProfileDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let mode: String
    public let primaryUrl: String
    public let tls: Bool
    public let tlsFingerprint: String?
    public let desktopVersion: String?
    public let tenantId: String?
    public let accountId: String?
    public let lastRttMs: Int?

    enum CodingKeys: String, CodingKey {
        case id, name, mode, tls
        case primaryUrl = "primary_url"
        case tlsFingerprint = "tls_fingerprint"
        case desktopVersion = "desktop_version"
        case tenantId = "tenant_id"
        case accountId = "account_id"
        case lastRttMs = "last_rtt_ms"
    }

    public init(
        id: String = "",
        name: String = "",
        mode: String = "companion",
        primaryUrl: String = "",
        tls: Bool = true,
        tlsFingerprint: String? = nil,
        desktopVersion: String? = nil,
        tenantId: String? = nil,
        accountId: String? = nil,
        lastRttMs: Int? = nil
    ) {
        self.id = id
        self.name = name
        self.mode = mode
        self.primaryUrl = primaryUrl
        self.tls = tls
        self.tlsFingerprint = tlsFingerprint
        self.desktopVersion = desktopVersion
        self.tenantId = tenantId
        self.accountId = accountId
        self.lastRttMs = lastRttMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? "companion"
        self.primaryUrl = (try? c.decode(String.self, forKey: .primaryUrl)) ?? ""
        self.tls = (try? c.decode(Bool.self, forKey: .tls)) ?? true
        self.tlsFingerprint = try? c.decodeIfPresent(String.self, forKey: .tlsFingerprint)
        self.desktopVersion = try? c.decodeIfPresent(String.self, forKey: .desktopVersion)
        self.tenantId = try? c.decodeIfPresent(String.self, forKey: .tenantId)
        self.accountId = try? c.decodeIfPresent(String.self, forKey: .accountId)
        self.lastRttMs = try? c.decodeIfPresent(Int.self, forKey: .lastRttMs)
    }
}

public struct NeedsYouInboxCountsDTO: Codable, Sendable, Equatable {
    public let needsYou: Int

    enum CodingKeys: String, CodingKey {
        case needsYou = "needs_you"
    }

    public init(needsYou: Int = 0) {
        self.needsYou = needsYou
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.needsYou = (try? c.decode(Int.self, forKey: .needsYou)) ?? 0
    }
}

public struct CoreScopeDTO: Codable, Sendable, Equatable {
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
    public var tenantId: String?
    public var needsYouAvailable: Bool
    public var needsYouCounts: NeedsYouInboxCountsDTO
    public var pendingDecisionCount: Int
    public var blockedTerminalCount: Int
    public var unreadRoomTotal: Int64
    public var statusMessage: String?
    public var transientError: String?

    enum CodingKeys: String, CodingKey {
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
        case tenantId = "tenant_id"
        case needsYouAvailable = "needs_you_available"
        case needsYouCounts = "needs_you_counts"
        case pendingDecisionCount = "pending_decision_count"
        case blockedTerminalCount = "blocked_terminal_count"
        case unreadRoomTotal = "unread_room_total"
        case statusMessage = "status_message"
        case transientError = "transient_error"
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
        tenantId: String? = nil,
        needsYouAvailable: Bool = false,
        needsYouCounts: NeedsYouInboxCountsDTO = NeedsYouInboxCountsDTO(),
        pendingDecisionCount: Int = 0,
        blockedTerminalCount: Int = 0,
        unreadRoomTotal: Int64 = 0,
        statusMessage: String? = nil,
        transientError: String? = nil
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
        self.tenantId = tenantId
        self.needsYouAvailable = needsYouAvailable
        self.needsYouCounts = needsYouCounts
        self.pendingDecisionCount = pendingDecisionCount
        self.blockedTerminalCount = blockedTerminalCount
        self.unreadRoomTotal = unreadRoomTotal
        self.statusMessage = statusMessage
        self.transientError = transientError
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.demoMode = (try? c.decode(Bool.self, forKey: .demoMode)) ?? false
        self.activeTab = (try? c.decode(Int.self, forKey: .activeTab)) ?? 0
        self.activeHost = try? c.decodeIfPresent(HostProfileDTO.self, forKey: .activeHost)
        self.prefs = (try? c.decode(AppPreferencesDTO.self, forKey: .prefs)) ?? AppPreferencesDTO()
        self.activeLocale = (try? c.decode(String.self, forKey: .activeLocale)) ?? "en"
        self.systemDark = (try? c.decode(Bool.self, forKey: .systemDark)) ?? false
        self.phase = (try? c.decode(String.self, forKey: .phase)) ?? "disconnected"
        self.sseState = (try? c.decode(String.self, forKey: .sseState)) ?? "disconnected"
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? true
        self.suspended = (try? c.decode(Bool.self, forKey: .suspended)) ?? false
        self.biometricLocked = (try? c.decode(Bool.self, forKey: .biometricLocked)) ?? false
        self.rttMs = (try? c.decode(Int.self, forKey: .rttMs)) ?? 0
        self.activeVia = try? c.decodeIfPresent(String.self, forKey: .activeVia)
        self.activeRouteTier = try? c.decodeIfPresent(String.self, forKey: .activeRouteTier)
        self.tenantId = try? c.decodeIfPresent(String.self, forKey: .tenantId)
        self.needsYouAvailable = (try? c.decode(Bool.self, forKey: .needsYouAvailable)) ?? false
        self.needsYouCounts = (try? c.decode(NeedsYouInboxCountsDTO.self, forKey: .needsYouCounts)) ?? NeedsYouInboxCountsDTO()
        self.pendingDecisionCount = (try? c.decode(Int.self, forKey: .pendingDecisionCount)) ?? 0
        self.blockedTerminalCount = (try? c.decode(Int.self, forKey: .blockedTerminalCount)) ?? 0
        self.unreadRoomTotal = (try? c.decode(Int64.self, forKey: .unreadRoomTotal)) ?? 0
        self.statusMessage = try? c.decodeIfPresent(String.self, forKey: .statusMessage)
        self.transientError = try? c.decodeIfPresent(String.self, forKey: .transientError)
    }

    public var isConnected: Bool {
        demoMode || phase == "connected"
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
    public let name: String
    public let description: String?
    public let directPeer: ActorRefDTO?
    public let memberPreview: [ActorRefDTO]
    public let latestMessage: LatestMessageSummaryDTO?
    public let unreadMessageCount: Int64
    public let pinnedAt: String?
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case kind, name, description
        case directPeer = "direct_peer"
        case memberPreview = "member_preview"
        case latestMessage = "latest_message"
        case unreadMessageCount = "unread_message_count"
        case pinnedAt = "pinned_at"
        case updatedAt = "updated_at"
    }

    public var isPinned: Bool { !(pinnedAt ?? "").isEmpty }
    public var isDirect: Bool { kind.lowercased() == "direct" }

    public init(
        id: String,
        tenantId: String = "",
        kind: String = "group",
        name: String,
        description: String? = nil,
        directPeer: ActorRefDTO? = nil,
        memberPreview: [ActorRefDTO] = [],
        latestMessage: LatestMessageSummaryDTO? = nil,
        unreadMessageCount: Int64 = 0,
        pinnedAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.tenantId = tenantId
        self.kind = kind
        self.name = name
        self.description = description
        self.directPeer = directPeer
        self.memberPreview = memberPreview
        self.latestMessage = latestMessage
        self.unreadMessageCount = unreadMessageCount
        self.pinnedAt = pinnedAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? "group"
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.description = try? c.decodeIfPresent(String.self, forKey: .description)
        self.directPeer = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .directPeer)
        self.memberPreview = (try? c.decode([ActorRefDTO].self, forKey: .memberPreview)) ?? []
        self.latestMessage = try? c.decodeIfPresent(LatestMessageSummaryDTO.self, forKey: .latestMessage)
        self.unreadMessageCount = (try? c.decode(Int64.self, forKey: .unreadMessageCount)) ?? 0
        self.pinnedAt = try? c.decodeIfPresent(String.self, forKey: .pinnedAt)
        self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct DecisionCardDTO: Codable, Sendable, Equatable {
    public let decisionId: String
    public let kind: String
    public let status: String
    public let title: String
    public let intent: String?
    public let version: Int64
    public let requester: ActorRefDTO?

    enum CodingKeys: String, CodingKey {
        case decisionId = "decision_id"
        case kind, status, title, intent, version, requester
    }

    public var isPending: Bool { status.lowercased() == "pending" }

    public init(
        decisionId: String = "",
        kind: String = "",
        status: String = "pending",
        title: String = "",
        intent: String? = nil,
        version: Int64 = 1,
        requester: ActorRefDTO? = nil
    ) {
        self.decisionId = decisionId
        self.kind = kind
        self.status = status
        self.title = title
        self.intent = intent
        self.version = version
        self.requester = requester
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.decisionId = (try? c.decode(String.self, forKey: .decisionId)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "pending"
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.intent = try? c.decodeIfPresent(String.self, forKey: .intent)
        self.version = (try? c.decode(Int64.self, forKey: .version)) ?? 1
        self.requester = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .requester)
    }
}

public struct PendingDecisionDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(roomId):\(card.decisionId)" }
    public let roomId: String
    public let roomName: String
    public let roomKind: String
    public let messageId: String
    public let card: DecisionCardDTO
    public let snoozed: Bool

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case roomName = "room_name"
        case roomKind = "room_kind"
        case messageId = "message_id"
        case card, snoozed
    }

    public init(
        roomId: String,
        roomName: String,
        roomKind: String = "group",
        messageId: String = "",
        card: DecisionCardDTO,
        snoozed: Bool = false
    ) {
        self.roomId = roomId
        self.roomName = roomName
        self.roomKind = roomKind
        self.messageId = messageId
        self.card = card
        self.snoozed = snoozed
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.roomName = (try? c.decode(String.self, forKey: .roomName)) ?? ""
        self.roomKind = (try? c.decode(String.self, forKey: .roomKind)) ?? "group"
        self.messageId = (try? c.decode(String.self, forKey: .messageId)) ?? ""
        self.card = (try? c.decode(DecisionCardDTO.self, forKey: .card)) ?? DecisionCardDTO()
        self.snoozed = (try? c.decode(Bool.self, forKey: .snoozed)) ?? false
    }
}

public struct RoomsScopeDTO: Codable, Sendable, Equatable {
    public let rooms: [RoomListItemDTO]
    public let workingRoomIds: [String: Bool]
    public let pendingDecisions: [PendingDecisionDTO]
    public let actorAvatars: [String: ResolvedAvatarDTO]

    enum CodingKeys: String, CodingKey {
        case rooms
        case workingRoomIds = "working_room_ids"
        case pendingDecisions = "pending_decisions"
        case actorAvatars = "actor_avatars"
    }

    public init(
        rooms: [RoomListItemDTO] = [],
        workingRoomIds: [String: Bool] = [:],
        pendingDecisions: [PendingDecisionDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:]
    ) {
        self.rooms = rooms
        self.workingRoomIds = workingRoomIds
        self.pendingDecisions = pendingDecisions
        self.actorAvatars = actorAvatars
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.rooms = (try? c.decode([RoomListItemDTO].self, forKey: .rooms)) ?? []
        self.workingRoomIds = (try? c.decode([String: Bool].self, forKey: .workingRoomIds)) ?? [:]
        self.pendingDecisions = (try? c.decode([PendingDecisionDTO].self, forKey: .pendingDecisions)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
    }
}

public struct BlockedTerminalDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let computerName: String
    public let name: String
    public let title: String
    public let roomName: String

    enum CodingKeys: String, CodingKey {
        case id
        case computerName = "computer_name"
        case name, title
        case roomName = "room_name"
    }

    public init(id: String = "", computerName: String = "", name: String = "", title: String = "", roomName: String = "") {
        self.id = id
        self.computerName = computerName
        self.name = name
        self.title = title
        self.roomName = roomName
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.computerName = (try? c.decode(String.self, forKey: .computerName)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.roomName = (try? c.decode(String.self, forKey: .roomName)) ?? ""
    }
}

public struct LiveScopeDTO: Codable, Sendable, Equatable {
    public let pendingDecisions: [PendingDecisionDTO]
    public let blockedTerminals: [BlockedTerminalDTO]
    public let actorAvatars: [String: ResolvedAvatarDTO]
    public let needsYouAvailable: Bool

    enum CodingKeys: String, CodingKey {
        case pendingDecisions = "pending_decisions"
        case blockedTerminals = "blocked_terminals"
        case actorAvatars = "actor_avatars"
        case needsYouAvailable = "needs_you_available"
    }

    public init(
        pendingDecisions: [PendingDecisionDTO] = [],
        blockedTerminals: [BlockedTerminalDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:],
        needsYouAvailable: Bool = false
    ) {
        self.pendingDecisions = pendingDecisions
        self.blockedTerminals = blockedTerminals
        self.actorAvatars = actorAvatars
        self.needsYouAvailable = needsYouAvailable
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.pendingDecisions = (try? c.decode([PendingDecisionDTO].self, forKey: .pendingDecisions)) ?? []
        self.blockedTerminals = (try? c.decode([BlockedTerminalDTO].self, forKey: .blockedTerminals)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
        self.needsYouAvailable = (try? c.decode(Bool.self, forKey: .needsYouAvailable)) ?? false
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
    public let agents: [TenantAgentDTO]
    public let actors: [ActorRefDTO]
    public let actorAvatars: [String: ResolvedAvatarDTO]

    enum CodingKeys: String, CodingKey {
        case agents, actors
        case actorAvatars = "actor_avatars"
    }

    public init(
        agents: [TenantAgentDTO] = [],
        actors: [ActorRefDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:]
    ) {
        self.agents = agents
        self.actors = actors
        self.actorAvatars = actorAvatars
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agents = (try? c.decode([TenantAgentDTO].self, forKey: .agents)) ?? []
        self.actors = (try? c.decode([ActorRefDTO].self, forKey: .actors)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
    }
}
