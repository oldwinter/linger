import Foundation

// MARK: - Companion Host, Local Computers, Permissions, Grants & Browser DTOs

public struct CompanionStatusDTO: Codable, Sendable, Equatable {
    public let hostId: String
    public let hostName: String
    public let desktopVersion: String
    public let computerId: String
    public let daemonConnection: String
    public let runtimeState: String
    public let activeOperations: Int
    public let preventSleep: Bool
    public let localServerPhase: String
    public let localModelsDegraded: Bool
    public let serverUrlMode: String
    public let deviceId: String
    public let pairedDevicesCount: Int

    enum CodingKeys: String, CodingKey {
        case hostId = "host_id"
        case hostName = "host_name"
        case desktopVersion = "desktop_version"
        case computerId = "computer_id"
        case daemonConnection = "daemon_connection"
        case runtimeState = "runtime_state"
        case activeOperations = "active_operations"
        case preventSleep = "prevent_sleep"
        case localServerPhase = "local_server_phase"
        case localModelsDegraded = "local_models_degraded"
        case serverUrlMode = "server_url_mode"
        case deviceId = "device_id"
        case pairedDevicesCount = "paired_devices_count"
    }

    public var isDaemonConnected: Bool {
        let lower = daemonConnection.lowercased()
        return lower == "connected" || lower == "online"
    }

    public init(
        hostId: String = "",
        hostName: String = "",
        desktopVersion: String = "",
        computerId: String = "",
        daemonConnection: String = "",
        runtimeState: String = "",
        activeOperations: Int = 0,
        preventSleep: Bool = false,
        localServerPhase: String = "",
        localModelsDegraded: Bool = false,
        serverUrlMode: String = "",
        deviceId: String = "",
        pairedDevicesCount: Int = 0
    ) {
        self.hostId = hostId
        self.hostName = hostName
        self.desktopVersion = desktopVersion
        self.computerId = computerId
        self.daemonConnection = daemonConnection
        self.runtimeState = runtimeState
        self.activeOperations = activeOperations
        self.preventSleep = preventSleep
        self.localServerPhase = localServerPhase
        self.localModelsDegraded = localModelsDegraded
        self.serverUrlMode = serverUrlMode
        self.deviceId = deviceId
        self.pairedDevicesCount = pairedDevicesCount
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hostId = (try? c.decode(String.self, forKey: .hostId)) ?? ""
        self.hostName = (try? c.decode(String.self, forKey: .hostName)) ?? ""
        self.desktopVersion = (try? c.decode(String.self, forKey: .desktopVersion)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.daemonConnection = (try? c.decode(String.self, forKey: .daemonConnection)) ?? ""
        self.runtimeState = (try? c.decode(String.self, forKey: .runtimeState)) ?? ""
        self.activeOperations = (try? c.decode(Int.self, forKey: .activeOperations)) ?? 0
        self.preventSleep = (try? c.decode(Bool.self, forKey: .preventSleep)) ?? false
        self.localServerPhase = (try? c.decode(String.self, forKey: .localServerPhase)) ?? ""
        self.localModelsDegraded = (try? c.decode(Bool.self, forKey: .localModelsDegraded)) ?? false
        self.serverUrlMode = (try? c.decode(String.self, forKey: .serverUrlMode)) ?? ""
        self.deviceId = (try? c.decode(String.self, forKey: .deviceId)) ?? ""
        self.pairedDevicesCount = (try? c.decode(Int.self, forKey: .pairedDevicesCount)) ?? 0
    }
}

public struct CompanionConnectionCountsDTO: Codable, Sendable, Equatable {
    public let total: Int
    public let sse: Int
    public let ws: Int

    public init(total: Int = 0, sse: Int = 0, ws: Int = 0) {
        self.total = total
        self.sse = sse
        self.ws = ws
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.total = (try? c.decode(Int.self, forKey: .total)) ?? 0
        self.sse = (try? c.decode(Int.self, forKey: .sse)) ?? 0
        self.ws = (try? c.decode(Int.self, forKey: .ws)) ?? 0
    }
}

public struct CompanionHostTelemetryDTO: Codable, Sendable, Equatable {
    public let platform: String
    public let arch: String
    public let hostname: String
    public let cpuCount: Int
    public let loadAvg1m: Double
    public let loadAvg5m: Double
    public let loadAvg15m: Double
    public let memoryTotalBytes: Int64
    public let memoryFreeBytes: Int64
    public let memoryUsedBytes: Int64
    public let uptimeSec: Int64

    enum CodingKeys: String, CodingKey {
        case platform, arch, hostname
        case cpuCount = "cpu_count"
        case loadAvg1m = "load_avg_1m"
        case loadAvg5m = "load_avg_5m"
        case loadAvg15m = "load_avg_15m"
        case memoryTotalBytes = "memory_total_bytes"
        case memoryFreeBytes = "memory_free_bytes"
        case memoryUsedBytes = "memory_used_bytes"
        case uptimeSec = "uptime_sec"
    }

    public init(
        platform: String = "",
        arch: String = "",
        hostname: String = "",
        cpuCount: Int = 0,
        loadAvg1m: Double = 0,
        loadAvg5m: Double = 0,
        loadAvg15m: Double = 0,
        memoryTotalBytes: Int64 = 0,
        memoryFreeBytes: Int64 = 0,
        memoryUsedBytes: Int64 = 0,
        uptimeSec: Int64 = 0
    ) {
        self.platform = platform
        self.arch = arch
        self.hostname = hostname
        self.cpuCount = cpuCount
        self.loadAvg1m = loadAvg1m
        self.loadAvg5m = loadAvg5m
        self.loadAvg15m = loadAvg15m
        self.memoryTotalBytes = memoryTotalBytes
        self.memoryFreeBytes = memoryFreeBytes
        self.memoryUsedBytes = memoryUsedBytes
        self.uptimeSec = uptimeSec
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.platform = (try? c.decode(String.self, forKey: .platform)) ?? ""
        self.arch = (try? c.decode(String.self, forKey: .arch)) ?? ""
        self.hostname = (try? c.decode(String.self, forKey: .hostname)) ?? ""
        self.cpuCount = (try? c.decode(Int.self, forKey: .cpuCount)) ?? 0
        self.loadAvg1m = (try? c.decode(Double.self, forKey: .loadAvg1m)) ?? 0
        self.loadAvg5m = (try? c.decode(Double.self, forKey: .loadAvg5m)) ?? 0
        self.loadAvg15m = (try? c.decode(Double.self, forKey: .loadAvg15m)) ?? 0
        self.memoryTotalBytes = (try? c.decode(Int64.self, forKey: .memoryTotalBytes)) ?? 0
        self.memoryFreeBytes = (try? c.decode(Int64.self, forKey: .memoryFreeBytes)) ?? 0
        self.memoryUsedBytes = (try? c.decode(Int64.self, forKey: .memoryUsedBytes)) ?? 0
        self.uptimeSec = (try? c.decode(Int64.self, forKey: .uptimeSec)) ?? 0
    }
}

public struct CompanionHealthDTO: Codable, Sendable, Equatable {
    public let ok: Bool
    public let hostId: String
    public let hostName: String
    public let desktopVersion: String
    public let deviceId: String
    public let serverTimeMs: Int64
    public let uptimeSec: Int64
    public let activeConnections: CompanionConnectionCountsDTO
    public let herdrCoreAvailable: Bool
    public let workspacesAvailable: Int
    public let hostTelemetry: CompanionHostTelemetryDTO

    enum CodingKeys: String, CodingKey {
        case ok
        case hostId = "host_id"
        case hostName = "host_name"
        case desktopVersion = "desktop_version"
        case deviceId = "device_id"
        case serverTimeMs = "server_time_ms"
        case uptimeSec = "uptime_sec"
        case activeConnections = "active_connections"
        case herdrCoreAvailable = "herdr_core_available"
        case workspacesAvailable = "workspaces_available"
        case hostTelemetry = "host_telemetry"
    }

    public init(
        ok: Bool = false,
        hostId: String = "",
        hostName: String = "",
        desktopVersion: String = "",
        deviceId: String = "",
        serverTimeMs: Int64 = 0,
        uptimeSec: Int64 = 0,
        activeConnections: CompanionConnectionCountsDTO = CompanionConnectionCountsDTO(),
        herdrCoreAvailable: Bool = false,
        workspacesAvailable: Int = 0,
        hostTelemetry: CompanionHostTelemetryDTO = CompanionHostTelemetryDTO()
    ) {
        self.ok = ok
        self.hostId = hostId
        self.hostName = hostName
        self.desktopVersion = desktopVersion
        self.deviceId = deviceId
        self.serverTimeMs = serverTimeMs
        self.uptimeSec = uptimeSec
        self.activeConnections = activeConnections
        self.herdrCoreAvailable = herdrCoreAvailable
        self.workspacesAvailable = workspacesAvailable
        self.hostTelemetry = hostTelemetry
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
        self.hostId = (try? c.decode(String.self, forKey: .hostId)) ?? ""
        self.hostName = (try? c.decode(String.self, forKey: .hostName)) ?? ""
        self.desktopVersion = (try? c.decode(String.self, forKey: .desktopVersion)) ?? ""
        self.deviceId = (try? c.decode(String.self, forKey: .deviceId)) ?? ""
        self.serverTimeMs = (try? c.decode(Int64.self, forKey: .serverTimeMs)) ?? 0
        self.uptimeSec = (try? c.decode(Int64.self, forKey: .uptimeSec)) ?? 0
        self.activeConnections = (try? c.decode(CompanionConnectionCountsDTO.self, forKey: .activeConnections)) ?? CompanionConnectionCountsDTO()
        self.herdrCoreAvailable = (try? c.decode(Bool.self, forKey: .herdrCoreAvailable)) ?? false
        self.workspacesAvailable = (try? c.decode(Int.self, forKey: .workspacesAvailable)) ?? 0
        self.hostTelemetry = (try? c.decode(CompanionHostTelemetryDTO.self, forKey: .hostTelemetry)) ?? CompanionHostTelemetryDTO()
    }
}

public struct LocalComputerAgentModelDTO: Codable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let isDefault: Bool?
    public let contextWindow: Int64?
    public let link: String?

    enum CodingKeys: String, CodingKey {
        case id, label
        case isDefault = "is_default"
        case contextWindow = "context_window"
        case link
    }

    public init(id: String = "", label: String = "", isDefault: Bool? = nil, contextWindow: Int64? = nil, link: String? = nil) {
        self.id = id
        self.label = label
        self.isDefault = isDefault
        self.contextWindow = contextWindow
        self.link = link
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.label = (try? c.decode(String.self, forKey: .label)) ?? ""
        self.isDefault = try? c.decodeIfPresent(Bool.self, forKey: .isDefault)
        self.contextWindow = try? c.decodeIfPresent(Int64.self, forKey: .contextWindow)
        self.link = try? c.decodeIfPresent(String.self, forKey: .link)
    }
}

public struct LocalComputerRuntimeDTO: Codable, Sendable, Equatable {
    public let type: String
    public let status: String
    public let version: String?
    public let models: [LocalComputerAgentModelDTO]
    public let errorCode: String?
    public let message: String?

    enum CodingKeys: String, CodingKey {
        case type, status, version, models
        case errorCode = "error_code"
        case message
    }

    public init(
        type: String = "",
        status: String = "",
        version: String? = nil,
        models: [LocalComputerAgentModelDTO] = [],
        errorCode: String? = nil,
        message: String? = nil
    ) {
        self.type = type
        self.status = status
        self.version = version
        self.models = models
        self.errorCode = errorCode
        self.message = message
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.type = (try? c.decode(String.self, forKey: .type)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.version = try? c.decodeIfPresent(String.self, forKey: .version)
        self.models = (try? c.decode([LocalComputerAgentModelDTO].self, forKey: .models)) ?? []
        self.errorCode = try? c.decodeIfPresent(String.self, forKey: .errorCode)
        self.message = try? c.decodeIfPresent(String.self, forKey: .message)
    }
}

public struct LocalComputerWorkspaceGrantDTO: Codable, Sendable, Equatable {
    public let path: String
    public let mode: String

    public init(path: String = "", mode: String = "") {
        self.path = path
        self.mode = mode
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? ""
    }
}

public struct LocalComputerDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { computerId }
    public let computerId: String
    public let displayName: String
    public let status: String
    public let platform: String?
    public let daemonVersion: String?
    public let recommendedVersion: String?
    public let upgradeRequired: Bool
    public let activeOperations: Int
    public let capacity: Int?
    public let availableCapacity: Int?
    public let lastSeenAt: String?
    public let runtimes: [LocalComputerRuntimeDTO]
    public let workspaceGrants: [LocalComputerWorkspaceGrantDTO]

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case displayName = "display_name"
        case status, platform
        case daemonVersion = "daemon_version"
        case recommendedVersion = "recommended_version"
        case upgradeRequired = "upgrade_required"
        case activeOperations = "active_operations"
        case capacity
        case availableCapacity = "available_capacity"
        case lastSeenAt = "last_seen_at"
        case runtimes
        case workspaceGrants = "workspace_grants"
    }

    public var isOnline: Bool {
        status.lowercased() == "online"
    }

    public init(
        computerId: String = "",
        displayName: String = "",
        status: String = "",
        platform: String? = nil,
        daemonVersion: String? = nil,
        recommendedVersion: String? = nil,
        upgradeRequired: Bool = false,
        activeOperations: Int = 0,
        capacity: Int? = nil,
        availableCapacity: Int? = nil,
        lastSeenAt: String? = nil,
        runtimes: [LocalComputerRuntimeDTO] = [],
        workspaceGrants: [LocalComputerWorkspaceGrantDTO] = []
    ) {
        self.computerId = computerId
        self.displayName = displayName
        self.status = status
        self.platform = platform
        self.daemonVersion = daemonVersion
        self.recommendedVersion = recommendedVersion
        self.upgradeRequired = upgradeRequired
        self.activeOperations = activeOperations
        self.capacity = capacity
        self.availableCapacity = availableCapacity
        self.lastSeenAt = lastSeenAt
        self.runtimes = runtimes
        self.workspaceGrants = workspaceGrants
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.platform = try? c.decodeIfPresent(String.self, forKey: .platform)
        self.daemonVersion = try? c.decodeIfPresent(String.self, forKey: .daemonVersion)
        self.recommendedVersion = try? c.decodeIfPresent(String.self, forKey: .recommendedVersion)
        self.upgradeRequired = (try? c.decode(Bool.self, forKey: .upgradeRequired)) ?? false
        self.activeOperations = (try? c.decode(Int.self, forKey: .activeOperations)) ?? 0
        self.capacity = try? c.decodeIfPresent(Int.self, forKey: .capacity)
        self.availableCapacity = try? c.decodeIfPresent(Int.self, forKey: .availableCapacity)
        self.lastSeenAt = try? c.decodeIfPresent(String.self, forKey: .lastSeenAt)
        self.runtimes = (try? c.decode([LocalComputerRuntimeDTO].self, forKey: .runtimes)) ?? []
        self.workspaceGrants = (try? c.decode([LocalComputerWorkspaceGrantDTO].self, forKey: .workspaceGrants)) ?? []
    }
}

public struct ComputerPermissionEntryDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let state: String
    public let prompt: String
    public let relaunchRequired: Bool

    enum CodingKeys: String, CodingKey {
        case id, state, prompt
        case relaunchRequired = "relaunch_required"
    }

    public var isGranted: Bool { state.lowercased() == "granted" }
    public var canPrompt: Bool { prompt.lowercased() == "available" }

    public init(id: String = "", state: String = "", prompt: String = "", relaunchRequired: Bool = false) {
        self.id = id
        self.state = state
        self.prompt = prompt
        self.relaunchRequired = relaunchRequired
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.prompt = (try? c.decode(String.self, forKey: .prompt)) ?? ""
        self.relaunchRequired = (try? c.decode(Bool.self, forKey: .relaunchRequired)) ?? false
    }
}

public struct ComputerPermissionSubjectDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { subject }
    public let subject: String
    public let permissions: [ComputerPermissionEntryDTO]

    public init(subject: String = "", permissions: [ComputerPermissionEntryDTO] = []) {
        self.subject = subject
        self.permissions = permissions
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.subject = (try? c.decode(String.self, forKey: .subject)) ?? ""
        self.permissions = (try? c.decode([ComputerPermissionEntryDTO].self, forKey: .permissions)) ?? []
    }
}

public struct ComputerPermissionStatusDTO: Codable, Sendable, Equatable {
    public let host: String
    public let platform: String
    public let subjects: [ComputerPermissionSubjectDTO]

    public init(host: String = "", platform: String = "", subjects: [ComputerPermissionSubjectDTO] = []) {
        self.host = host
        self.platform = platform
        self.subjects = subjects
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.host = (try? c.decode(String.self, forKey: .host)) ?? ""
        self.platform = (try? c.decode(String.self, forKey: .platform)) ?? ""
        self.subjects = (try? c.decode([ComputerPermissionSubjectDTO].self, forKey: .subjects)) ?? []
    }
}

public struct LocalComputerAppGrantDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let computerId: String
    public let agentActorId: String
    public let agentDisplayName: String
    public let bundleId: String
    public let appName: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case computerId = "computer_id"
        case agentActorId = "agent_actor_id"
        case agentDisplayName = "agent_display_name"
        case bundleId = "bundle_id"
        case appName = "app_name"
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        computerId: String = "",
        agentActorId: String = "",
        agentDisplayName: String = "",
        bundleId: String = "",
        appName: String = "",
        createdAt: String = ""
    ) {
        self.id = id
        self.computerId = computerId
        self.agentActorId = agentActorId
        self.agentDisplayName = agentDisplayName
        self.bundleId = bundleId
        self.appName = appName
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.agentActorId = (try? c.decode(String.self, forKey: .agentActorId)) ?? ""
        self.agentDisplayName = (try? c.decode(String.self, forKey: .agentDisplayName)) ?? ""
        self.bundleId = (try? c.decode(String.self, forKey: .bundleId)) ?? ""
        self.appName = (try? c.decode(String.self, forKey: .appName)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct BrowserPairingStateDTO: Codable, Sendable, Equatable {
    public let state: String
    public let requestId: String?
    public let code: String?
    public let expiresAt: String?
    public let errorCode: String?
    public let message: String?

    enum CodingKeys: String, CodingKey {
        case state
        case requestId = "request_id"
        case code
        case expiresAt = "expires_at"
        case errorCode = "error_code"
        case message
    }

    public var isActive: Bool {
        let lower = state.lowercased()
        return lower == "pending" || lower == "verifying"
    }

    public init(
        state: String = "",
        requestId: String? = nil,
        code: String? = nil,
        expiresAt: String? = nil,
        errorCode: String? = nil,
        message: String? = nil
    ) {
        self.state = state
        self.requestId = requestId
        self.code = code
        self.expiresAt = expiresAt
        self.errorCode = errorCode
        self.message = message
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.requestId = try? c.decodeIfPresent(String.self, forKey: .requestId)
        self.code = try? c.decodeIfPresent(String.self, forKey: .code)
        self.expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.errorCode = try? c.decodeIfPresent(String.self, forKey: .errorCode)
        self.message = try? c.decodeIfPresent(String.self, forKey: .message)
    }
}

public struct BrowserConnectionStatusDTO: Codable, Sendable, Equatable {
    public let mode: String
    public let platform: String
    public let state: String
    public let browser: String?
    public let extensionVersion: String?
    public let profile: String?
    public let message: String?
    public let configuredAt: String?
    public let verifiedAt: String?
    public let pairingSupported: Bool
    public let extensionInstalled: Bool
    public let fileAccessAllowed: Bool?
    public let pairing: BrowserPairingStateDTO?

    enum CodingKeys: String, CodingKey {
        case mode, platform, state, browser
        case extensionVersion = "extension"
        case profile, message
        case configuredAt = "configured_at"
        case verifiedAt = "verified_at"
        case pairingSupported = "pairing_supported"
        case extensionInstalled = "extension_installed"
        case fileAccessAllowed = "file_access_allowed"
        case pairing
    }

    public var isConnected: Bool { state.lowercased() == "connected" }
    public var isPairingActive: Bool { pairing?.isActive == true }

    public init(
        mode: String = "",
        platform: String = "",
        state: String = "",
        browser: String? = nil,
        extensionVersion: String? = nil,
        profile: String? = nil,
        message: String? = nil,
        configuredAt: String? = nil,
        verifiedAt: String? = nil,
        pairingSupported: Bool = false,
        extensionInstalled: Bool = false,
        fileAccessAllowed: Bool? = nil,
        pairing: BrowserPairingStateDTO? = nil
    ) {
        self.mode = mode
        self.platform = platform
        self.state = state
        self.browser = browser
        self.extensionVersion = extensionVersion
        self.profile = profile
        self.message = message
        self.configuredAt = configuredAt
        self.verifiedAt = verifiedAt
        self.pairingSupported = pairingSupported
        self.extensionInstalled = extensionInstalled
        self.fileAccessAllowed = fileAccessAllowed
        self.pairing = pairing
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? ""
        self.platform = (try? c.decode(String.self, forKey: .platform)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.browser = try? c.decodeIfPresent(String.self, forKey: .browser)
        self.extensionVersion = try? c.decodeIfPresent(String.self, forKey: .extensionVersion)
        self.profile = try? c.decodeIfPresent(String.self, forKey: .profile)
        self.message = try? c.decodeIfPresent(String.self, forKey: .message)
        self.configuredAt = try? c.decodeIfPresent(String.self, forKey: .configuredAt)
        self.verifiedAt = try? c.decodeIfPresent(String.self, forKey: .verifiedAt)
        self.pairingSupported = (try? c.decode(Bool.self, forKey: .pairingSupported)) ?? false
        self.extensionInstalled = (try? c.decode(Bool.self, forKey: .extensionInstalled)) ?? false
        self.fileAccessAllowed = try? c.decodeIfPresent(Bool.self, forKey: .fileAccessAllowed)
        self.pairing = try? c.decodeIfPresent(BrowserPairingStateDTO.self, forKey: .pairing)
    }
}

// MARK: - Local Models & Model Source / BYOK DTOs

public struct LocalModelDownloadProgressDTO: Codable, Sendable, Equatable {
    public let doneBytes: Int64
    public let totalBytes: Int64
    public let step: String
    public let bytesPerSecond: Int64?

    enum CodingKeys: String, CodingKey {
        case doneBytes = "done_bytes"
        case totalBytes = "total_bytes"
        case step
        case bytesPerSecond = "bytes_per_second"
    }

    public init(doneBytes: Int64 = 0, totalBytes: Int64 = 0, step: String = "", bytesPerSecond: Int64? = nil) {
        self.doneBytes = doneBytes
        self.totalBytes = totalBytes
        self.step = step
        self.bytesPerSecond = bytesPerSecond
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.doneBytes = (try? c.decode(Int64.self, forKey: .doneBytes)) ?? 0
        self.totalBytes = (try? c.decode(Int64.self, forKey: .totalBytes)) ?? 0
        self.step = (try? c.decode(String.self, forKey: .step)) ?? ""
        self.bytesPerSecond = try? c.decodeIfPresent(Int64.self, forKey: .bytesPerSecond)
    }
}

public struct LocalModelErrorDTO: Codable, Sendable, Equatable {
    public let code: String
    public let detail: String?
    public let cause: String?
    public let path: String?
    public let pool: String?
    public let needBytes: Int64?
    public let freeBytes: Int64?
    public let shortfallBytes: Int64?
    public let canForce: Bool?

    enum CodingKeys: String, CodingKey {
        case code, detail, cause, path, pool
        case needBytes = "need_bytes"
        case freeBytes = "free_bytes"
        case shortfallBytes = "shortfall_bytes"
        case canForce = "can_force"
    }

    public var displayMessage: String {
        let trimmed = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? code : trimmed
    }

    public init(
        code: String = "",
        detail: String? = nil,
        cause: String? = nil,
        path: String? = nil,
        pool: String? = nil,
        needBytes: Int64? = nil,
        freeBytes: Int64? = nil,
        shortfallBytes: Int64? = nil,
        canForce: Bool? = nil
    ) {
        self.code = code
        self.detail = detail
        self.cause = cause
        self.path = path
        self.pool = pool
        self.needBytes = needBytes
        self.freeBytes = freeBytes
        self.shortfallBytes = shortfallBytes
        self.canForce = canForce
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.code = (try? c.decode(String.self, forKey: .code)) ?? ""
        self.detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        self.cause = try? c.decodeIfPresent(String.self, forKey: .cause)
        self.path = try? c.decodeIfPresent(String.self, forKey: .path)
        self.pool = try? c.decodeIfPresent(String.self, forKey: .pool)
        self.needBytes = try? c.decodeIfPresent(Int64.self, forKey: .needBytes)
        self.freeBytes = try? c.decodeIfPresent(Int64.self, forKey: .freeBytes)
        self.shortfallBytes = try? c.decodeIfPresent(Int64.self, forKey: .shortfallBytes)
        self.canForce = try? c.decodeIfPresent(Bool.self, forKey: .canForce)
    }
}

public struct LocalModelPostureDTO: Codable, Sendable, Equatable {
    public let contextTokens: Int64
    public let slots: Int
    public let kvCacheQuant: String?

    enum CodingKeys: String, CodingKey {
        case contextTokens = "context_tokens"
        case slots
        case kvCacheQuant = "kv_cache_quant"
    }

    public init(contextTokens: Int64 = 0, slots: Int = 0, kvCacheQuant: String? = nil) {
        self.contextTokens = contextTokens
        self.slots = slots
        self.kvCacheQuant = kvCacheQuant
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.contextTokens = (try? c.decode(Int64.self, forKey: .contextTokens)) ?? 0
        self.slots = (try? c.decode(Int.self, forKey: .slots)) ?? 0
        self.kvCacheQuant = try? c.decodeIfPresent(String.self, forKey: .kvCacheQuant)
    }
}

public struct LocalModelMemoryPressureDTO: Codable, Sendable, Equatable {
    public let level: String
    public let freeBytes: Int64?
    public let budgetBytes: Int64?

    enum CodingKeys: String, CodingKey {
        case level
        case freeBytes = "free_bytes"
        case budgetBytes = "budget_bytes"
    }

    public init(level: String = "", freeBytes: Int64? = nil, budgetBytes: Int64? = nil) {
        self.level = level
        self.freeBytes = freeBytes
        self.budgetBytes = budgetBytes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.level = (try? c.decode(String.self, forKey: .level)) ?? ""
        self.freeBytes = try? c.decodeIfPresent(Int64.self, forKey: .freeBytes)
        self.budgetBytes = try? c.decodeIfPresent(Int64.self, forKey: .budgetBytes)
    }
}

public struct LocalModelStorageDTO: Codable, Sendable, Equatable {
    public let dir: String
    public let primaryPath: String
    public let diskBytes: Int64
    public let filesPresent: Bool

    enum CodingKeys: String, CodingKey {
        case dir
        case primaryPath = "primary_path"
        case diskBytes = "disk_bytes"
        case filesPresent = "files_present"
    }

    public init(dir: String = "", primaryPath: String = "", diskBytes: Int64 = 0, filesPresent: Bool = false) {
        self.dir = dir
        self.primaryPath = primaryPath
        self.diskBytes = diskBytes
        self.filesPresent = filesPresent
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.dir = (try? c.decode(String.self, forKey: .dir)) ?? ""
        self.primaryPath = (try? c.decode(String.self, forKey: .primaryPath)) ?? ""
        self.diskBytes = (try? c.decode(Int64.self, forKey: .diskBytes)) ?? 0
        self.filesPresent = (try? c.decode(Bool.self, forKey: .filesPresent)) ?? false
    }
}

public struct LocalModelAvailabilityDTO: Codable, Sendable, Equatable {
    public let downloadable: Bool

    public init(downloadable: Bool = false) {
        self.downloadable = downloadable
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.downloadable = (try? c.decode(Bool.self, forKey: .downloadable)) ?? false
    }
}

public struct LocalModelPoolExternalHolderDTO: Codable, Sendable, Equatable {
    public let name: String
    public let bytes: Int64

    public init(name: String = "", bytes: Int64 = 0) {
        self.name = name
        self.bytes = bytes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.bytes = (try? c.decode(Int64.self, forKey: .bytes)) ?? 0
    }
}

public struct LocalModelPoolDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let gpuIndex: Int?
    public let label: String
    public let totalBytes: Int64
    public let usedBytes: Int64
    public let externalHolders: [LocalModelPoolExternalHolderDTO]

    enum CodingKeys: String, CodingKey {
        case id, kind
        case gpuIndex = "gpu_index"
        case label
        case totalBytes = "total_bytes"
        case usedBytes = "used_bytes"
        case externalHolders = "external_holders"
    }

    public init(
        id: String = "",
        kind: String = "",
        gpuIndex: Int? = nil,
        label: String = "",
        totalBytes: Int64 = 0,
        usedBytes: Int64 = 0,
        externalHolders: [LocalModelPoolExternalHolderDTO] = []
    ) {
        self.id = id
        self.kind = kind
        self.gpuIndex = gpuIndex
        self.label = label
        self.totalBytes = totalBytes
        self.usedBytes = usedBytes
        self.externalHolders = externalHolders
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.gpuIndex = try? c.decodeIfPresent(Int.self, forKey: .gpuIndex)
        self.label = (try? c.decode(String.self, forKey: .label)) ?? ""
        self.totalBytes = (try? c.decode(Int64.self, forKey: .totalBytes)) ?? 0
        self.usedBytes = (try? c.decode(Int64.self, forKey: .usedBytes)) ?? 0
        self.externalHolders = (try? c.decode([LocalModelPoolExternalHolderDTO].self, forKey: .externalHolders)) ?? []
    }
}

public struct LocalModelBaselineComparisonDTO: Codable, Sendable, Equatable {
    public let referenceQuant: String
    public let downloadSavedBytes: Int64
    public let memorySavedBytes: Int64
    public let contextDeltaTokens: Int64

    enum CodingKeys: String, CodingKey {
        case referenceQuant = "reference_quant"
        case downloadSavedBytes = "download_saved_bytes"
        case memorySavedBytes = "memory_saved_bytes"
        case contextDeltaTokens = "context_delta_tokens"
    }

    public init(referenceQuant: String = "", downloadSavedBytes: Int64 = 0, memorySavedBytes: Int64 = 0, contextDeltaTokens: Int64 = 0) {
        self.referenceQuant = referenceQuant
        self.downloadSavedBytes = downloadSavedBytes
        self.memorySavedBytes = memorySavedBytes
        self.contextDeltaTokens = contextDeltaTokens
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.referenceQuant = (try? c.decode(String.self, forKey: .referenceQuant)) ?? ""
        self.downloadSavedBytes = (try? c.decode(Int64.self, forKey: .downloadSavedBytes)) ?? 0
        self.memorySavedBytes = (try? c.decode(Int64.self, forKey: .memorySavedBytes)) ?? 0
        self.contextDeltaTokens = (try? c.decode(Int64.self, forKey: .contextDeltaTokens)) ?? 0
    }
}

public struct LocalModelDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let displayNameRaw: String?
    public let description: String
    public let quant: String
    public let quantMethod: String?
    public let bitsPerWeight: Double?
    public let quantFidelity: String?
    public let fit: String
    public let fitsNow: Bool?
    public let state: String
    public let architecture: String?
    public let parameters: String?
    public let activeParameters: String?
    public let capabilities: [String]
    public let engine: String?
    public let engineLabel: String?
    public let engineDisplayName: String?
    public let pool: String?
    public let contextTokens: Int64
    public let downloadBytes: Int64
    public let memoryBytes: Int64
    public let minimumMemoryBytes: Int64?
    public let degraded: Bool?
    public let requestedPosture: LocalModelPostureDTO?
    public let effectivePosture: LocalModelPostureDTO?
    public let degradationReason: String?
    public let memoryPressureWarning: LocalModelMemoryPressureDTO?
    public let forced: Bool?
    public let vision: Bool
    public let recommended: Bool
    public let bestForHost: Bool?
    public let bestForTier: Bool?
    public let qualityScore: Int?
    public let tokensPerSecond: Float?
    public let promptTokensPerSecond: Float?
    public let estimatedTokensPerSecond: Double?
    public let baselineComparison: LocalModelBaselineComparisonDTO?
    public let availability: LocalModelAvailabilityDTO
    public let download: LocalModelDownloadProgressDTO?
    public let storage: LocalModelStorageDTO?
    public let error: LocalModelErrorDTO?

    enum CodingKeys: String, CodingKey {
        case id, name
        case displayNameRaw = "display_name"
        case description, quant
        case quantMethod = "quant_method"
        case bitsPerWeight = "bits_per_weight"
        case quantFidelity = "quant_fidelity"
        case fit
        case fitsNow = "fits_now"
        case state, architecture, parameters
        case activeParameters = "active_parameters"
        case capabilities, engine
        case engineLabel = "engine_label"
        case engineDisplayName = "engine_display_name"
        case pool
        case contextTokens = "context_tokens"
        case downloadBytes = "download_bytes"
        case memoryBytes = "memory_bytes"
        case minimumMemoryBytes = "minimum_memory_bytes"
        case degraded
        case requestedPosture = "requested_posture"
        case effectivePosture = "effective_posture"
        case degradationReason = "degradation_reason"
        case memoryPressureWarning = "memory_pressure_warning"
        case forced, vision, recommended
        case bestForHost = "best_for_host"
        case bestForTier = "best_for_tier"
        case qualityScore = "quality_score"
        case tokensPerSecond = "tokens_per_second"
        case promptTokensPerSecond = "prompt_tokens_per_second"
        case estimatedTokensPerSecond = "estimated_tokens_per_second"
        case baselineComparison = "baseline_comparison"
        case availability, download, storage, error
    }

    public var displayName: String {
        if let raw = displayNameRaw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            return raw
        }
        return name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? id : name
    }

    public var canForceLoad: Bool { error?.canForce == true }
    public var errorShortfallBytes: Int64 { error?.shortfallBytes ?? 0 }
    public var isMoE: Bool {
        architecture?.lowercased() == "moe" || !(activeParameters?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    public var hasPostureStepDown: Bool {
        if degraded == true { return true }
        guard let req = requestedPosture, let eff = effectivePosture else { return false }
        return req.contextTokens > eff.contextTokens || req.slots > eff.slots
    }

    public var effectiveCapabilities: Set<String> {
        var set = Set(
            capabilities
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )
        if vision { set.insert("vision") }
        return set
    }

    public init(
        id: String = "",
        name: String = "",
        displayNameRaw: String? = nil,
        description: String = "",
        quant: String = "",
        quantMethod: String? = nil,
        bitsPerWeight: Double? = nil,
        quantFidelity: String? = nil,
        fit: String = "",
        fitsNow: Bool? = nil,
        state: String = "absent",
        architecture: String? = nil,
        parameters: String? = nil,
        activeParameters: String? = nil,
        capabilities: [String] = [],
        engine: String? = nil,
        engineLabel: String? = nil,
        engineDisplayName: String? = nil,
        pool: String? = nil,
        contextTokens: Int64 = 0,
        downloadBytes: Int64 = 0,
        memoryBytes: Int64 = 0,
        minimumMemoryBytes: Int64? = nil,
        degraded: Bool? = nil,
        requestedPosture: LocalModelPostureDTO? = nil,
        effectivePosture: LocalModelPostureDTO? = nil,
        degradationReason: String? = nil,
        memoryPressureWarning: LocalModelMemoryPressureDTO? = nil,
        forced: Bool? = nil,
        vision: Bool = false,
        recommended: Bool = false,
        bestForHost: Bool? = nil,
        bestForTier: Bool? = nil,
        qualityScore: Int? = nil,
        tokensPerSecond: Float? = nil,
        promptTokensPerSecond: Float? = nil,
        estimatedTokensPerSecond: Double? = nil,
        baselineComparison: LocalModelBaselineComparisonDTO? = nil,
        availability: LocalModelAvailabilityDTO = LocalModelAvailabilityDTO(),
        download: LocalModelDownloadProgressDTO? = nil,
        storage: LocalModelStorageDTO? = nil,
        error: LocalModelErrorDTO? = nil
    ) {
        self.id = id
        self.name = name
        self.displayNameRaw = displayNameRaw
        self.description = description
        self.quant = quant
        self.quantMethod = quantMethod
        self.bitsPerWeight = bitsPerWeight
        self.quantFidelity = quantFidelity
        self.fit = fit
        self.fitsNow = fitsNow
        self.state = state
        self.architecture = architecture
        self.parameters = parameters
        self.activeParameters = activeParameters
        self.capabilities = capabilities
        self.engine = engine
        self.engineLabel = engineLabel
        self.engineDisplayName = engineDisplayName
        self.pool = pool
        self.contextTokens = contextTokens
        self.downloadBytes = downloadBytes
        self.memoryBytes = memoryBytes
        self.minimumMemoryBytes = minimumMemoryBytes
        self.degraded = degraded
        self.requestedPosture = requestedPosture
        self.effectivePosture = effectivePosture
        self.degradationReason = degradationReason
        self.memoryPressureWarning = memoryPressureWarning
        self.forced = forced
        self.vision = vision
        self.recommended = recommended
        self.bestForHost = bestForHost
        self.bestForTier = bestForTier
        self.qualityScore = qualityScore
        self.tokensPerSecond = tokensPerSecond
        self.promptTokensPerSecond = promptTokensPerSecond
        self.estimatedTokensPerSecond = estimatedTokensPerSecond
        self.baselineComparison = baselineComparison
        self.availability = availability
        self.download = download
        self.storage = storage
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.displayNameRaw = try? c.decodeIfPresent(String.self, forKey: .displayNameRaw)
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.quant = (try? c.decode(String.self, forKey: .quant)) ?? ""
        self.quantMethod = try? c.decodeIfPresent(String.self, forKey: .quantMethod)
        self.bitsPerWeight = try? c.decodeIfPresent(Double.self, forKey: .bitsPerWeight)
        self.quantFidelity = try? c.decodeIfPresent(String.self, forKey: .quantFidelity)
        self.fit = (try? c.decode(String.self, forKey: .fit)) ?? ""
        self.fitsNow = try? c.decodeIfPresent(Bool.self, forKey: .fitsNow)
        self.state = (try? c.decode(String.self, forKey: .state)) ?? "absent"
        self.architecture = try? c.decodeIfPresent(String.self, forKey: .architecture)
        self.parameters = try? c.decodeIfPresent(String.self, forKey: .parameters)
        self.activeParameters = try? c.decodeIfPresent(String.self, forKey: .activeParameters)
        self.capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
        self.engine = try? c.decodeIfPresent(String.self, forKey: .engine)
        self.engineLabel = try? c.decodeIfPresent(String.self, forKey: .engineLabel)
        self.engineDisplayName = try? c.decodeIfPresent(String.self, forKey: .engineDisplayName)
        self.pool = try? c.decodeIfPresent(String.self, forKey: .pool)
        self.contextTokens = (try? c.decode(Int64.self, forKey: .contextTokens)) ?? 0
        self.downloadBytes = (try? c.decode(Int64.self, forKey: .downloadBytes)) ?? 0
        self.memoryBytes = (try? c.decode(Int64.self, forKey: .memoryBytes)) ?? 0
        self.minimumMemoryBytes = try? c.decodeIfPresent(Int64.self, forKey: .minimumMemoryBytes)
        self.degraded = try? c.decodeIfPresent(Bool.self, forKey: .degraded)
        self.requestedPosture = try? c.decodeIfPresent(LocalModelPostureDTO.self, forKey: .requestedPosture)
        self.effectivePosture = try? c.decodeIfPresent(LocalModelPostureDTO.self, forKey: .effectivePosture)
        self.degradationReason = try? c.decodeIfPresent(String.self, forKey: .degradationReason)
        self.memoryPressureWarning = try? c.decodeIfPresent(LocalModelMemoryPressureDTO.self, forKey: .memoryPressureWarning)
        self.forced = try? c.decodeIfPresent(Bool.self, forKey: .forced)
        self.vision = (try? c.decode(Bool.self, forKey: .vision)) ?? false
        self.recommended = (try? c.decode(Bool.self, forKey: .recommended)) ?? false
        self.bestForHost = try? c.decodeIfPresent(Bool.self, forKey: .bestForHost)
        self.bestForTier = try? c.decodeIfPresent(Bool.self, forKey: .bestForTier)
        self.qualityScore = try? c.decodeIfPresent(Int.self, forKey: .qualityScore)
        self.tokensPerSecond = try? c.decodeIfPresent(Float.self, forKey: .tokensPerSecond)
        self.promptTokensPerSecond = try? c.decodeIfPresent(Float.self, forKey: .promptTokensPerSecond)
        self.estimatedTokensPerSecond = try? c.decodeIfPresent(Double.self, forKey: .estimatedTokensPerSecond)
        self.baselineComparison = try? c.decodeIfPresent(LocalModelBaselineComparisonDTO.self, forKey: .baselineComparison)
        self.availability = (try? c.decode(LocalModelAvailabilityDTO.self, forKey: .availability)) ?? LocalModelAvailabilityDTO()
        self.download = try? c.decodeIfPresent(LocalModelDownloadProgressDTO.self, forKey: .download)
        self.storage = try? c.decodeIfPresent(LocalModelStorageDTO.self, forKey: .storage)
        self.error = try? c.decodeIfPresent(LocalModelErrorDTO.self, forKey: .error)
    }
}

public struct LocalModelUserDTO: Codable, Sendable, Equatable {
    public let agentId: String
    public let name: String

    enum CodingKeys: String, CodingKey {
        case agentId = "agent_id"
        case name
    }

    public init(agentId: String = "", name: String = "") {
        self.agentId = agentId
        self.name = name
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agentId = (try? c.decode(String.self, forKey: .agentId)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
    }
}

public struct LocalModelViewDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { model.id }
    public let model: LocalModelDTO
    public let usedBy: [LocalModelUserDTO]

    enum CodingKeys: String, CodingKey {
        case model
        case usedBy = "used_by"
    }

    public init(model: LocalModelDTO = LocalModelDTO(), usedBy: [LocalModelUserDTO] = []) {
        self.model = model
        self.usedBy = usedBy
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.model = (try? c.decode(LocalModelDTO.self, forKey: .model)) ?? LocalModelDTO()
        self.usedBy = (try? c.decode([LocalModelUserDTO].self, forKey: .usedBy)) ?? []
    }
}

public struct LocalModelsComputerDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let displayName: String
    public let status: String
    public let lastSeenAt: String?

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case displayName = "display_name"
        case status
        case lastSeenAt = "last_seen_at"
    }

    public init(computerId: String = "", displayName: String = "", status: String = "", lastSeenAt: String? = nil) {
        self.computerId = computerId
        self.displayName = displayName
        self.status = status
        self.lastSeenAt = lastSeenAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.lastSeenAt = try? c.decodeIfPresent(String.self, forKey: .lastSeenAt)
    }
}

public struct LocalModelsViewDTO: Codable, Sendable, Equatable {
    public let available: Bool
    public let computer: LocalModelsComputerDTO
    public let models: [LocalModelViewDTO]
    public let pools: [LocalModelPoolDTO]
    public let toolVersion: String?
    public let observedAt: String?
    public let viewerIsOwner: Bool

    enum CodingKeys: String, CodingKey {
        case available, computer, models, pools
        case toolVersion = "tool_version"
        case observedAt = "observed_at"
        case viewerIsOwner = "viewer_is_owner"
    }

    public init(
        available: Bool = false,
        computer: LocalModelsComputerDTO = LocalModelsComputerDTO(),
        models: [LocalModelViewDTO] = [],
        pools: [LocalModelPoolDTO] = [],
        toolVersion: String? = nil,
        observedAt: String? = nil,
        viewerIsOwner: Bool = false
    ) {
        self.available = available
        self.computer = computer
        self.models = models
        self.pools = pools
        self.toolVersion = toolVersion
        self.observedAt = observedAt
        self.viewerIsOwner = viewerIsOwner
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        self.computer = (try? c.decode(LocalModelsComputerDTO.self, forKey: .computer)) ?? LocalModelsComputerDTO()
        self.models = (try? c.decode([LocalModelViewDTO].self, forKey: .models)) ?? []
        self.pools = (try? c.decode([LocalModelPoolDTO].self, forKey: .pools)) ?? []
        self.toolVersion = try? c.decodeIfPresent(String.self, forKey: .toolVersion)
        self.observedAt = try? c.decodeIfPresent(String.self, forKey: .observedAt)
        self.viewerIsOwner = (try? c.decode(Bool.self, forKey: .viewerIsOwner)) ?? false
    }
}

public struct ByokSummaryDTO: Codable, Sendable, Equatable {
    public let configured: Bool
    public let keySaved: Bool
    public let baseUrl: String?
    public let path: String?
    public let endpoint: String?
    public let protocolName: String?
    public let modelId: String?
    public let contextWindow: Int?

    enum CodingKeys: String, CodingKey {
        case configured
        case keySaved = "key_saved"
        case baseUrl = "base_url"
        case path, endpoint
        case protocolName = "protocol"
        case modelId = "model_id"
        case contextWindow = "context_window"
    }

    public init(
        configured: Bool = false,
        keySaved: Bool = false,
        baseUrl: String? = nil,
        path: String? = nil,
        endpoint: String? = nil,
        protocolName: String? = nil,
        modelId: String? = nil,
        contextWindow: Int? = nil
    ) {
        self.configured = configured
        self.keySaved = keySaved
        self.baseUrl = baseUrl
        self.path = path
        self.endpoint = endpoint
        self.protocolName = protocolName
        self.modelId = modelId
        self.contextWindow = contextWindow
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.configured = (try? c.decode(Bool.self, forKey: .configured)) ?? false
        self.keySaved = (try? c.decode(Bool.self, forKey: .keySaved)) ?? false
        self.baseUrl = try? c.decodeIfPresent(String.self, forKey: .baseUrl)
        self.path = try? c.decodeIfPresent(String.self, forKey: .path)
        self.endpoint = try? c.decodeIfPresent(String.self, forKey: .endpoint)
        self.protocolName = try? c.decodeIfPresent(String.self, forKey: .protocolName)
        self.modelId = try? c.decodeIfPresent(String.self, forKey: .modelId)
        self.contextWindow = try? c.decodeIfPresent(Int.self, forKey: .contextWindow)
    }
}

public struct ModelSourceStatusDTO: Codable, Sendable, Equatable {
    public let mode: String
    public let runtime: String
    public let runtimeModel: String
    public let reasoningEffort: String?
    public let gatewayUrl: String?
    public let byok: ByokSummaryDTO

    enum CodingKeys: String, CodingKey {
        case mode, runtime
        case runtimeModel = "runtime_model"
        case reasoningEffort = "reasoning_effort"
        case gatewayUrl = "gateway_url"
        case byok
    }

    public init(
        mode: String = "local",
        runtime: String = "pi",
        runtimeModel: String = "",
        reasoningEffort: String? = nil,
        gatewayUrl: String? = nil,
        byok: ByokSummaryDTO = ByokSummaryDTO()
    ) {
        self.mode = mode
        self.runtime = runtime
        self.runtimeModel = runtimeModel
        self.reasoningEffort = reasoningEffort
        self.gatewayUrl = gatewayUrl
        self.byok = byok
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? "local"
        self.runtime = (try? c.decode(String.self, forKey: .runtime)) ?? "pi"
        self.runtimeModel = (try? c.decode(String.self, forKey: .runtimeModel)) ?? ""
        self.reasoningEffort = try? c.decodeIfPresent(String.self, forKey: .reasoningEffort)
        self.gatewayUrl = try? c.decodeIfPresent(String.self, forKey: .gatewayUrl)
        self.byok = (try? c.decode(ByokSummaryDTO.self, forKey: .byok)) ?? ByokSummaryDTO()
    }
}

public struct ModelSourceViewDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let online: Bool
    public let status: ModelSourceStatusDTO?
    public let updatedAgentCount: Int?
    public let terminatedRunCount: Int?
    public let viewerIsOwner: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case online, status
        case updatedAgentCount = "updated_agent_count"
        case terminatedRunCount = "terminated_run_count"
        case viewerIsOwner = "viewer_is_owner"
    }

    public init(
        computerId: String = "",
        online: Bool = false,
        status: ModelSourceStatusDTO? = nil,
        updatedAgentCount: Int? = nil,
        terminatedRunCount: Int? = nil,
        viewerIsOwner: Bool = false
    ) {
        self.computerId = computerId
        self.online = online
        self.status = status
        self.updatedAgentCount = updatedAgentCount
        self.terminatedRunCount = terminatedRunCount
        self.viewerIsOwner = viewerIsOwner
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? false
        self.status = try? c.decodeIfPresent(ModelSourceStatusDTO.self, forKey: .status)
        self.updatedAgentCount = try? c.decodeIfPresent(Int.self, forKey: .updatedAgentCount)
        self.terminatedRunCount = try? c.decodeIfPresent(Int.self, forKey: .terminatedRunCount)
        self.viewerIsOwner = (try? c.decode(Bool.self, forKey: .viewerIsOwner)) ?? false
    }
}

public struct ByokInputDTO: Codable, Sendable, Equatable {
    public let baseUrl: String
    public let path: String
    public let endpoint: String
    public let protocolName: String
    public let modelId: String
    public let apiKey: String?
    public let reuseSavedKey: Bool?
    public let contextWindow: Int?

    enum CodingKeys: String, CodingKey {
        case baseUrl = "base_url"
        case path, endpoint
        case protocolName = "protocol"
        case modelId = "model_id"
        case apiKey = "api_key"
        case reuseSavedKey = "reuse_saved_key"
        case contextWindow = "context_window"
    }

    public init(
        baseUrl: String = "",
        path: String = "",
        endpoint: String = "",
        protocolName: String = "openai-chat",
        modelId: String = "",
        apiKey: String? = nil,
        reuseSavedKey: Bool? = nil,
        contextWindow: Int? = nil
    ) {
        self.baseUrl = baseUrl
        self.path = path
        self.endpoint = endpoint
        self.protocolName = protocolName
        self.modelId = modelId
        self.apiKey = apiKey
        self.reuseSavedKey = reuseSavedKey
        self.contextWindow = contextWindow
    }
}

public struct ByokModelDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String?
    public let contextWindow: Int?
    public let state: String?
    public let loadedContextWindow: Int?
    public let maxContextWindow: Int?
    public let sizeBytes: Int64?
    public let vramBytes: Int64?
    public let quantization: String?
    public let architecture: String?
    public let parameterSize: String?
    public let publisher: String?
    public let modelType: String?
    public let capabilities: [String]
    public let expiresAt: String?

    enum CodingKeys: String, CodingKey {
        case id, name
        case contextWindow = "context_window"
        case state
        case loadedContextWindow = "loaded_context_window"
        case maxContextWindow = "max_context_window"
        case sizeBytes = "size_bytes"
        case vramBytes = "vram_bytes"
        case quantization, architecture
        case parameterSize = "parameter_size"
        case publisher
        case modelType = "model_type"
        case capabilities
        case expiresAt = "expires_at"
    }

    public var displayLabel: String {
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name != id {
            return "\(name) (\(id))"
        }
        return id
    }

    public var isLoaded: Bool { state?.lowercased() == "loaded" }
    public var effectiveContextWindow: Int? { loadedContextWindow ?? contextWindow ?? maxContextWindow }

    public init(
        id: String = "",
        name: String? = nil,
        contextWindow: Int? = nil,
        state: String? = nil,
        loadedContextWindow: Int? = nil,
        maxContextWindow: Int? = nil,
        sizeBytes: Int64? = nil,
        vramBytes: Int64? = nil,
        quantization: String? = nil,
        architecture: String? = nil,
        parameterSize: String? = nil,
        publisher: String? = nil,
        modelType: String? = nil,
        capabilities: [String] = [],
        expiresAt: String? = nil
    ) {
        self.id = id
        self.name = name
        self.contextWindow = contextWindow
        self.state = state
        self.loadedContextWindow = loadedContextWindow
        self.maxContextWindow = maxContextWindow
        self.sizeBytes = sizeBytes
        self.vramBytes = vramBytes
        self.quantization = quantization
        self.architecture = architecture
        self.parameterSize = parameterSize
        self.publisher = publisher
        self.modelType = modelType
        self.capabilities = capabilities
        self.expiresAt = expiresAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = try? c.decodeIfPresent(String.self, forKey: .name)
        self.contextWindow = try? c.decodeIfPresent(Int.self, forKey: .contextWindow)
        self.state = try? c.decodeIfPresent(String.self, forKey: .state)
        self.loadedContextWindow = try? c.decodeIfPresent(Int.self, forKey: .loadedContextWindow)
        self.maxContextWindow = try? c.decodeIfPresent(Int.self, forKey: .maxContextWindow)
        self.sizeBytes = try? c.decodeIfPresent(Int64.self, forKey: .sizeBytes)
        self.vramBytes = try? c.decodeIfPresent(Int64.self, forKey: .vramBytes)
        self.quantization = try? c.decodeIfPresent(String.self, forKey: .quantization)
        self.architecture = try? c.decodeIfPresent(String.self, forKey: .architecture)
        self.parameterSize = try? c.decodeIfPresent(String.self, forKey: .parameterSize)
        self.publisher = try? c.decodeIfPresent(String.self, forKey: .publisher)
        self.modelType = try? c.decodeIfPresent(String.self, forKey: .modelType)
        self.capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
        self.expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
    }
}

public struct ByokTestResultDTO: Codable, Sendable, Equatable {
    public let ok: Bool
    public let modelId: String
    public let protocolName: String
    public let url: String
    public let contextWindow: Int
    public let detectedBackend: String?
    public let modelInfo: ByokModelDTO?

    enum CodingKeys: String, CodingKey {
        case ok
        case modelId = "model_id"
        case protocolName = "protocol"
        case url
        case contextWindow = "context_window"
        case detectedBackend = "detected_backend"
        case modelInfo = "model_info"
    }

    public init(
        ok: Bool = false,
        modelId: String = "",
        protocolName: String = "",
        url: String = "",
        contextWindow: Int = 0,
        detectedBackend: String? = nil,
        modelInfo: ByokModelDTO? = nil
    ) {
        self.ok = ok
        self.modelId = modelId
        self.protocolName = protocolName
        self.url = url
        self.contextWindow = contextWindow
        self.detectedBackend = detectedBackend
        self.modelInfo = modelInfo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
        self.modelId = (try? c.decode(String.self, forKey: .modelId)) ?? ""
        self.protocolName = (try? c.decode(String.self, forKey: .protocolName)) ?? ""
        self.url = (try? c.decode(String.self, forKey: .url)) ?? ""
        self.contextWindow = (try? c.decode(Int.self, forKey: .contextWindow)) ?? 0
        self.detectedBackend = try? c.decodeIfPresent(String.self, forKey: .detectedBackend)
        self.modelInfo = try? c.decodeIfPresent(ByokModelDTO.self, forKey: .modelInfo)
    }
}

// MARK: - Compute Action Response Envelopes

public struct OpsComputeErrorsDTO: Codable, Sendable, Equatable {
    public let computers: String
    public let localModels: String
    public let modelSource: String
    public let companionStatus: String
    public let companionHealth: String

    enum CodingKeys: String, CodingKey {
        case computers
        case localModels = "local_models"
        case modelSource = "model_source"
        case companionStatus = "companion_status"
        case companionHealth = "companion_health"
    }

    public init(
        computers: String = "",
        localModels: String = "",
        modelSource: String = "",
        companionStatus: String = "",
        companionHealth: String = ""
    ) {
        self.computers = computers
        self.localModels = localModels
        self.modelSource = modelSource
        self.companionStatus = companionStatus
        self.companionHealth = companionHealth
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computers = (try? c.decode(String.self, forKey: .computers)) ?? ""
        self.localModels = (try? c.decode(String.self, forKey: .localModels)) ?? ""
        self.modelSource = (try? c.decode(String.self, forKey: .modelSource)) ?? ""
        self.companionStatus = (try? c.decode(String.self, forKey: .companionStatus)) ?? ""
        self.companionHealth = (try? c.decode(String.self, forKey: .companionHealth)) ?? ""
    }
}

public struct OpsComputeSnapshotDTO: Codable, Sendable, Equatable {
    public let computers: [LocalComputerDTO]
    public let selectedComputerId: String
    public let localModels: LocalModelsViewDTO?
    public let modelSource: ModelSourceViewDTO?
    public let systemTelemetry: SystemTelemetryViewDTO?
    public let localHealth: LocalHealthOverviewDTO?
    public let usageSummary: TenantUsageSummaryDTO?
    public let companionStatus: CompanionStatusDTO?
    public let companionHealth: CompanionHealthDTO?
    public let rttMs: Int
    public let errors: OpsComputeErrorsDTO
    public let offline: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computers
        case selectedComputerId = "selected_computer_id"
        case localModels = "local_models"
        case modelSource = "model_source"
        case systemTelemetry = "system_telemetry"
        case localHealth = "local_health"
        case usageSummary = "usage_summary"
        case companionStatus = "companion_status"
        case companionHealth = "companion_health"
        case rttMs = "rtt_ms"
        case errors, offline, demo
    }

    public init(
        computers: [LocalComputerDTO] = [],
        selectedComputerId: String = "",
        localModels: LocalModelsViewDTO? = nil,
        modelSource: ModelSourceViewDTO? = nil,
        systemTelemetry: SystemTelemetryViewDTO? = nil,
        localHealth: LocalHealthOverviewDTO? = nil,
        usageSummary: TenantUsageSummaryDTO? = nil,
        companionStatus: CompanionStatusDTO? = nil,
        companionHealth: CompanionHealthDTO? = nil,
        rttMs: Int = 0,
        errors: OpsComputeErrorsDTO = OpsComputeErrorsDTO(),
        offline: Bool = false,
        demo: Bool = false
    ) {
        self.computers = computers
        self.selectedComputerId = selectedComputerId
        self.localModels = localModels
        self.modelSource = modelSource
        self.systemTelemetry = systemTelemetry
        self.localHealth = localHealth
        self.usageSummary = usageSummary
        self.companionStatus = companionStatus
        self.companionHealth = companionHealth
        self.rttMs = rttMs
        self.errors = errors
        self.offline = offline
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computers = (try? c.decode([LocalComputerDTO].self, forKey: .computers)) ?? []
        self.selectedComputerId = (try? c.decode(String.self, forKey: .selectedComputerId)) ?? ""
        self.localModels = try? c.decodeIfPresent(LocalModelsViewDTO.self, forKey: .localModels)
        self.modelSource = try? c.decodeIfPresent(ModelSourceViewDTO.self, forKey: .modelSource)
        self.systemTelemetry = try? c.decodeIfPresent(SystemTelemetryViewDTO.self, forKey: .systemTelemetry)
        self.localHealth = try? c.decodeIfPresent(LocalHealthOverviewDTO.self, forKey: .localHealth)
        self.usageSummary = try? c.decodeIfPresent(TenantUsageSummaryDTO.self, forKey: .usageSummary)
        self.companionStatus = try? c.decodeIfPresent(CompanionStatusDTO.self, forKey: .companionStatus)
        self.companionHealth = try? c.decodeIfPresent(CompanionHealthDTO.self, forKey: .companionHealth)
        self.rttMs = (try? c.decode(Int.self, forKey: .rttMs)) ?? 0
        self.errors = (try? c.decode(OpsComputeErrorsDTO.self, forKey: .errors)) ?? OpsComputeErrorsDTO()
        self.offline = (try? c.decode(Bool.self, forKey: .offline)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsPermissionsDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let status: ComputerPermissionStatusDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case status, demo
    }

    public init(computerId: String = "", status: ComputerPermissionStatusDTO = ComputerPermissionStatusDTO(), demo: Bool = false) {
        self.computerId = computerId
        self.status = status
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.status = (try? c.decode(ComputerPermissionStatusDTO.self, forKey: .status)) ?? ComputerPermissionStatusDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsAppGrantsDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let grants: [LocalComputerAppGrantDTO]
    public let revokedGrantId: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case grants
        case revokedGrantId = "revoked_grant_id"
        case demo
    }

    public init(computerId: String = "", grants: [LocalComputerAppGrantDTO] = [], revokedGrantId: String = "", demo: Bool = false) {
        self.computerId = computerId
        self.grants = grants
        self.revokedGrantId = revokedGrantId
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.grants = (try? c.decode([LocalComputerAppGrantDTO].self, forKey: .grants)) ?? []
        self.revokedGrantId = (try? c.decode(String.self, forKey: .revokedGrantId)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsBrowserDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let status: BrowserConnectionStatusDTO
    public let disconnected: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case status, disconnected, demo
    }

    public init(computerId: String = "", status: BrowserConnectionStatusDTO = BrowserConnectionStatusDTO(), disconnected: Bool = false, demo: Bool = false) {
        self.computerId = computerId
        self.status = status
        self.disconnected = disconnected
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.status = (try? c.decode(BrowserConnectionStatusDTO.self, forKey: .status)) ?? BrowserConnectionStatusDTO()
        self.disconnected = (try? c.decode(Bool.self, forKey: .disconnected)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsSkillScanDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let scanned: Int
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case scanned, demo
    }

    public init(computerId: String = "", scanned: Int = 0, demo: Bool = false) {
        self.computerId = computerId
        self.scanned = scanned
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.scanned = (try? c.decode(Int.self, forKey: .scanned)) ?? 0
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsComputerRemoveDTO: Codable, Sendable, Equatable {
    public let removed: Bool
    public let computerId: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case removed
        case computerId = "computer_id"
        case demo
    }

    public init(removed: Bool = false, computerId: String = "", demo: Bool = false) {
        self.removed = removed
        self.computerId = computerId
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.removed = (try? c.decode(Bool.self, forKey: .removed)) ?? false
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsLocalModelConflictDTO: Codable, Sendable, Equatable {
    public let code: String
    public let message: String
    public let pool: String
    public let needBytes: Int64
    public let freeBytes: Int64
    public let shortfallBytes: Int64
    public let canForce: Bool
    public let loadedModelIds: [String]
    public let loadedModelNames: [String]

    enum CodingKeys: String, CodingKey {
        case code, message, pool
        case needBytes = "need_bytes"
        case freeBytes = "free_bytes"
        case shortfallBytes = "shortfall_bytes"
        case canForce = "can_force"
        case loadedModelIds = "loaded_model_ids"
        case loadedModelNames = "loaded_model_names"
    }

    public init(
        code: String = "",
        message: String = "",
        pool: String = "",
        needBytes: Int64 = 0,
        freeBytes: Int64 = 0,
        shortfallBytes: Int64 = 0,
        canForce: Bool = false,
        loadedModelIds: [String] = [],
        loadedModelNames: [String] = []
    ) {
        self.code = code
        self.message = message
        self.pool = pool
        self.needBytes = needBytes
        self.freeBytes = freeBytes
        self.shortfallBytes = shortfallBytes
        self.canForce = canForce
        self.loadedModelIds = loadedModelIds
        self.loadedModelNames = loadedModelNames
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.code = (try? c.decode(String.self, forKey: .code)) ?? ""
        self.message = (try? c.decode(String.self, forKey: .message)) ?? ""
        self.pool = (try? c.decode(String.self, forKey: .pool)) ?? ""
        self.needBytes = (try? c.decode(Int64.self, forKey: .needBytes)) ?? 0
        self.freeBytes = (try? c.decode(Int64.self, forKey: .freeBytes)) ?? 0
        self.shortfallBytes = (try? c.decode(Int64.self, forKey: .shortfallBytes)) ?? 0
        self.canForce = (try? c.decode(Bool.self, forKey: .canForce)) ?? false
        self.loadedModelIds = (try? c.decode([String].self, forKey: .loadedModelIds)) ?? []
        self.loadedModelNames = (try? c.decode([String].self, forKey: .loadedModelNames)) ?? []
    }
}

public struct OpsLocalModelActionResultDTO: Codable, Sendable, Equatable {
    public let accepted: Bool
    public let computerId: String
    public let modelId: String
    public let action: String
    public let localModels: LocalModelsViewDTO?
    public let conflict: OpsLocalModelConflictDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case accepted
        case computerId = "computer_id"
        case modelId = "model_id"
        case action
        case localModels = "local_models"
        case conflict, demo
    }

    public init(
        accepted: Bool = false,
        computerId: String = "",
        modelId: String = "",
        action: String = "",
        localModels: LocalModelsViewDTO? = nil,
        conflict: OpsLocalModelConflictDTO? = nil,
        demo: Bool = false
    ) {
        self.accepted = accepted
        self.computerId = computerId
        self.modelId = modelId
        self.action = action
        self.localModels = localModels
        self.conflict = conflict
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.accepted = (try? c.decode(Bool.self, forKey: .accepted)) ?? false
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.modelId = (try? c.decode(String.self, forKey: .modelId)) ?? ""
        self.action = (try? c.decode(String.self, forKey: .action)) ?? ""
        self.localModels = try? c.decodeIfPresent(LocalModelsViewDTO.self, forKey: .localModels)
        self.conflict = try? c.decodeIfPresent(OpsLocalModelConflictDTO.self, forKey: .conflict)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsLocalModelsRecheckDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let localModels: LocalModelsViewDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case localModels = "local_models"
        case demo
    }

    public init(computerId: String = "", localModels: LocalModelsViewDTO? = nil, demo: Bool = false) {
        self.computerId = computerId
        self.localModels = localModels
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.localModels = try? c.decodeIfPresent(LocalModelsViewDTO.self, forKey: .localModels)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsModelSourceDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let modelSource: ModelSourceViewDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case modelSource = "model_source"
        case demo
    }

    public init(computerId: String = "", modelSource: ModelSourceViewDTO = ModelSourceViewDTO(), demo: Bool = false) {
        self.computerId = computerId
        self.modelSource = modelSource
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.modelSource = (try? c.decode(ModelSourceViewDTO.self, forKey: .modelSource)) ?? ModelSourceViewDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsByokTestDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let result: ByokTestResultDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case result, demo
    }

    public init(computerId: String = "", result: ByokTestResultDTO = ByokTestResultDTO(), demo: Bool = false) {
        self.computerId = computerId
        self.result = result
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.result = (try? c.decode(ByokTestResultDTO.self, forKey: .result)) ?? ByokTestResultDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct OpsByokModelsDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let models: [ByokModelDTO]
    public let url: String
    public let detectedBackend: String?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case models, url
        case detectedBackend = "detected_backend"
        case demo
    }

    public init(computerId: String = "", models: [ByokModelDTO] = [], url: String = "", detectedBackend: String? = nil, demo: Bool = false) {
        self.computerId = computerId
        self.models = models
        self.url = url
        self.detectedBackend = detectedBackend
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.models = (try? c.decode([ByokModelDTO].self, forKey: .models)) ?? []
        self.url = (try? c.decode(String.self, forKey: .url)) ?? ""
        self.detectedBackend = try? c.decodeIfPresent(String.self, forKey: .detectedBackend)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}
