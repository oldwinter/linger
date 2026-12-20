import Foundation

// MARK: - 1. Proactive Rules DTOs (settings.rules.*)

public struct ProactiveRuleDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
    public let status: String
    public let source: String
    public let mandate: String
    public let pinned: Bool
    public let promotedAt: String?

    enum CodingKeys: String, CodingKey {
        case id, text, status, source, mandate, pinned
        case promotedAt = "promoted_at"
    }

    public var isShadow: Bool {
        status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "shadow"
    }

    public init(
        id: String = "",
        text: String = "",
        status: String = "active",
        source: String = "user",
        mandate: String = "none",
        pinned: Bool = false,
        promotedAt: String? = nil
    ) {
        self.id = id
        self.text = text
        self.status = status
        self.source = source
        self.mandate = mandate
        self.pinned = pinned
        self.promotedAt = promotedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "active"
        self.source = (try? c.decode(String.self, forKey: .source)) ?? "user"
        self.mandate = (try? c.decode(String.self, forKey: .mandate)) ?? "none"
        self.pinned = (try? c.decode(Bool.self, forKey: .pinned)) ?? false
        self.promotedAt = try? c.decodeIfPresent(String.self, forKey: .promotedAt)
    }
}

public struct ProactiveShadowDivergenceDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let ruleId: String
    public let guidelineVersion: Int
    public let matter: String
    public let takenAction: String
    public let shadowAction: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, matter
        case ruleId = "rule_id"
        case guidelineVersion = "guideline_version"
        case takenAction = "taken_action"
        case shadowAction = "shadow_action"
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        ruleId: String = "",
        guidelineVersion: Int = 0,
        matter: String = "",
        takenAction: String = "",
        shadowAction: String = "",
        createdAt: String = ""
    ) {
        self.id = id
        self.ruleId = ruleId
        self.guidelineVersion = guidelineVersion
        self.matter = matter
        self.takenAction = takenAction
        self.shadowAction = shadowAction
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.ruleId = (try? c.decode(String.self, forKey: .ruleId)) ?? ""
        self.guidelineVersion = (try? c.decode(Int.self, forKey: .guidelineVersion)) ?? 0
        self.matter = (try? c.decode(String.self, forKey: .matter)) ?? ""
        self.takenAction = (try? c.decode(String.self, forKey: .takenAction)) ?? ""
        self.shadowAction = (try? c.decode(String.self, forKey: .shadowAction)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct SettingsRulesResponseDTO: Codable, Sendable, Equatable {
    public let version: Int
    public let rules: [ProactiveRuleDTO]
    public let divergences: [ProactiveShadowDivergenceDTO]
    public let demo: Bool

    public init(
        version: Int = 0,
        rules: [ProactiveRuleDTO] = [],
        divergences: [ProactiveShadowDivergenceDTO] = [],
        demo: Bool = false
    ) {
        self.version = version
        self.rules = rules
        self.divergences = divergences
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.version = (try? c.decode(Int.self, forKey: .version)) ?? 0
        self.rules = (try? c.decode([ProactiveRuleDTO].self, forKey: .rules)) ?? []
        self.divergences = (try? c.decode([ProactiveShadowDivergenceDTO].self, forKey: .divergences)) ?? []
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - 2. Account Profile, Personal Profile & Insights DTOs (settings.profile.*)

public struct AccountProfileDTO: Codable, Sendable, Equatable {
    public let name: String
    public let nameUserManaged: Bool
    public let email: String
    public let bio: String
    public let bioUserManaged: Bool
    public let organization: String
    public let organizationUserManaged: Bool
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case name, email, bio, organization
        case nameUserManaged = "name_user_managed"
        case bioUserManaged = "bio_user_managed"
        case organizationUserManaged = "organization_user_managed"
        case updatedAt = "updated_at"
    }

    public init(
        name: String = "",
        nameUserManaged: Bool = false,
        email: String = "",
        bio: String = "",
        bioUserManaged: Bool = false,
        organization: String = "",
        organizationUserManaged: Bool = false,
        updatedAt: String? = nil
    ) {
        self.name = name
        self.nameUserManaged = nameUserManaged
        self.email = email
        self.bio = bio
        self.bioUserManaged = bioUserManaged
        self.organization = organization
        self.organizationUserManaged = organizationUserManaged
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.nameUserManaged = (try? c.decode(Bool.self, forKey: .nameUserManaged)) ?? false
        self.email = (try? c.decode(String.self, forKey: .email)) ?? ""
        self.bio = (try? c.decode(String.self, forKey: .bio)) ?? ""
        self.bioUserManaged = (try? c.decode(Bool.self, forKey: .bioUserManaged)) ?? false
        self.organization = (try? c.decode(String.self, forKey: .organization)) ?? ""
        self.organizationUserManaged = (try? c.decode(Bool.self, forKey: .organizationUserManaged)) ?? false
        self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct PersonalProfileRevisionDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let tenantId: String
    public let promptVersion: String
    public let markdown: String
    public let sourceApps: [String]
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, markdown
        case tenantId = "tenant_id"
        case promptVersion = "prompt_version"
        case sourceApps = "source_apps"
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        promptVersion: String = "",
        markdown: String = "",
        sourceApps: [String] = [],
        createdAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.promptVersion = promptVersion
        self.markdown = markdown
        self.sourceApps = sourceApps
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.promptVersion = (try? c.decode(String.self, forKey: .promptVersion)) ?? ""
        self.markdown = (try? c.decode(String.self, forKey: .markdown)) ?? ""
        self.sourceApps = (try? c.decode([String].self, forKey: .sourceApps)) ?? []
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct PersonalProfileDTO: Codable, Sendable, Equatable {
    public let buildingSince: String?
    public let current: PersonalProfileRevisionDTO?
    public let history: [PersonalProfileRevisionDTO]
    public let hasMore: Bool

    enum CodingKeys: String, CodingKey {
        case current, history
        case buildingSince = "building_since"
        case hasMore = "has_more"
    }

    public init(
        buildingSince: String? = nil,
        current: PersonalProfileRevisionDTO? = nil,
        history: [PersonalProfileRevisionDTO] = [],
        hasMore: Bool = false
    ) {
        self.buildingSince = buildingSince
        self.current = current
        self.history = history
        self.hasMore = hasMore
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.buildingSince = try? c.decodeIfPresent(String.self, forKey: .buildingSince)
        self.current = try? c.decodeIfPresent(PersonalProfileRevisionDTO.self, forKey: .current)
        self.history = (try? c.decode([PersonalProfileRevisionDTO].self, forKey: .history)) ?? []
        self.hasMore = (try? c.decode(Bool.self, forKey: .hasMore)) ?? false
    }
}

public struct PersonalInsightDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let dimension: String
    public let statement: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, dimension, statement
        case createdAt = "created_at"
    }

    public init(id: String = "", dimension: String = "", statement: String = "", createdAt: String = "") {
        self.id = id
        self.dimension = dimension
        self.statement = statement
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.dimension = (try? c.decode(String.self, forKey: .dimension)) ?? ""
        self.statement = (try? c.decode(String.self, forKey: .statement)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct SettingsProfileErrorsDTO: Codable, Sendable, Equatable {
    public let account: String
    public let personal: String
    public let insights: String

    public var firstError: String? {
        [account, personal, insights].first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    public init(account: String = "", personal: String = "", insights: String = "") {
        self.account = account
        self.personal = personal
        self.insights = insights
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.account = (try? c.decode(String.self, forKey: .account)) ?? ""
        self.personal = (try? c.decode(String.self, forKey: .personal)) ?? ""
        self.insights = (try? c.decode(String.self, forKey: .insights)) ?? ""
    }
}

public struct SettingsProfileResponseDTO: Codable, Sendable, Equatable {
    public let account: AccountProfileDTO?
    public let personal: PersonalProfileDTO?
    public let insights: [PersonalInsightDTO]
    public let errors: SettingsProfileErrorsDTO
    public let demo: Bool

    public init(
        account: AccountProfileDTO? = nil,
        personal: PersonalProfileDTO? = nil,
        insights: [PersonalInsightDTO] = [],
        errors: SettingsProfileErrorsDTO = SettingsProfileErrorsDTO(),
        demo: Bool = false
    ) {
        self.account = account
        self.personal = personal
        self.insights = insights
        self.errors = errors
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.account = try? c.decodeIfPresent(AccountProfileDTO.self, forKey: .account)
        self.personal = try? c.decodeIfPresent(PersonalProfileDTO.self, forKey: .personal)
        self.insights = (try? c.decode([PersonalInsightDTO].self, forKey: .insights)) ?? []
        self.errors = (try? c.decode(SettingsProfileErrorsDTO.self, forKey: .errors)) ?? SettingsProfileErrorsDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsProfileAccountResultDTO: Codable, Sendable, Equatable {
    public let account: AccountProfileDTO
    public let demo: Bool

    public init(account: AccountProfileDTO = AccountProfileDTO(), demo: Bool = false) {
        self.account = account
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.account = (try? c.decode(AccountProfileDTO.self, forKey: .account)) ?? AccountProfileDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsProfilePersonalResultDTO: Codable, Sendable, Equatable {
    public let revision: PersonalProfileRevisionDTO
    public let personal: PersonalProfileDTO?
    public let demo: Bool

    public init(
        revision: PersonalProfileRevisionDTO = PersonalProfileRevisionDTO(),
        personal: PersonalProfileDTO? = nil,
        demo: Bool = false
    ) {
        self.revision = revision
        self.personal = personal
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.revision = (try? c.decode(PersonalProfileRevisionDTO.self, forKey: .revision)) ?? PersonalProfileRevisionDTO()
        self.personal = try? c.decodeIfPresent(PersonalProfileDTO.self, forKey: .personal)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsProfileInsightDeleteDTO: Codable, Sendable, Equatable {
    public let deleted: Bool
    public let insightId: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case deleted, demo
        case insightId = "insight_id"
    }

    public init(deleted: Bool = false, insightId: String = "", demo: Bool = false) {
        self.deleted = deleted
        self.insightId = insightId
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.deleted = (try? c.decode(Bool.self, forKey: .deleted)) ?? false
        self.insightId = (try? c.decode(String.self, forKey: .insightId)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - 3. Integrations DTOs (settings.integrations.*)

public struct ExternalAppDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public let key: String
    public let displayName: String
    public let description: String
    public let availability: String
    public let capabilities: [String]
    public let allowsMultipleConnections: Bool

    enum CodingKeys: String, CodingKey {
        case key, description, availability, capabilities
        case displayName = "display_name"
        case allowsMultipleConnections = "allows_multiple_connections"
    }

    public init(
        key: String = "",
        displayName: String = "",
        description: String = "",
        availability: String = "",
        capabilities: [String] = [],
        allowsMultipleConnections: Bool = false
    ) {
        self.key = key
        self.displayName = displayName
        self.description = description
        self.availability = availability
        self.capabilities = capabilities
        self.allowsMultipleConnections = allowsMultipleConnections
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = (try? c.decode(String.self, forKey: .key)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.availability = (try? c.decode(String.self, forKey: .availability)) ?? ""
        self.capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
        self.allowsMultipleConnections = (try? c.decode(Bool.self, forKey: .allowsMultipleConnections)) ?? false
    }
}

public struct ExternalAppListDTO: Codable, Sendable, Equatable {
    public let apps: [ExternalAppDTO]
    public let providerConfigured: Bool

    enum CodingKeys: String, CodingKey {
        case apps
        case providerConfigured = "provider_configured"
    }

    public init(apps: [ExternalAppDTO] = [], providerConfigured: Bool = false) {
        self.apps = apps
        self.providerConfigured = providerConfigured
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.apps = (try? c.decode([ExternalAppDTO].self, forKey: .apps)) ?? []
        self.providerConfigured = (try? c.decode(Bool.self, forKey: .providerConfigured)) ?? false
    }
}

public struct ExternalConnectionAgentGrantDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { agentActorId }
    public let agentActorId: String
    public let agentManagementId: String
    public let agentDisplayName: String
    public let tenantId: String
    public let granted: Bool
    public let writePolicy: String
    public let revision: Int64

    enum CodingKeys: String, CodingKey {
        case granted, revision
        case agentActorId = "agent_actor_id"
        case agentManagementId = "agent_management_id"
        case agentDisplayName = "agent_display_name"
        case tenantId = "tenant_id"
        case writePolicy = "write_policy"
    }

    public var effectiveWritePolicy: String {
        switch writePolicy.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "always_allow": return "always_allow"
        case "always_ask": return "always_ask"
        default: return "auto"
        }
    }

    public init(
        agentActorId: String = "",
        agentManagementId: String = "",
        agentDisplayName: String = "",
        tenantId: String = "",
        granted: Bool = false,
        writePolicy: String = "auto",
        revision: Int64 = 0
    ) {
        self.agentActorId = agentActorId
        self.agentManagementId = agentManagementId
        self.agentDisplayName = agentDisplayName
        self.tenantId = tenantId
        self.granted = granted
        self.writePolicy = writePolicy
        self.revision = revision
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.agentActorId = (try? c.decode(String.self, forKey: .agentActorId)) ?? ""
        self.agentManagementId = (try? c.decode(String.self, forKey: .agentManagementId)) ?? ""
        self.agentDisplayName = (try? c.decode(String.self, forKey: .agentDisplayName)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.granted = (try? c.decode(Bool.self, forKey: .granted)) ?? false
        self.writePolicy = (try? c.decode(String.self, forKey: .writePolicy)) ?? "auto"
        self.revision = (try? c.decode(Int64.self, forKey: .revision)) ?? 0
    }
}

public struct WebSearchBackendDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let description: String
    public let status: String
    public let tier: String
    public let keyState: String
    public let keyless: Bool
    public let officialKeyCheck: Bool
    public let freeTier: String?
    public let keyUrl: String?
    public let tierText: String?

    enum CodingKeys: String, CodingKey {
        case id, name, description, status, tier, keyless
        case keyState = "key_state"
        case officialKeyCheck = "official_key_check"
        case freeTier = "free_tier"
        case keyUrl = "key_url"
        case tierText = "tier_text"
    }

    public var canSelectAsDefault: Bool {
        keyless || status.lowercased() == "ready"
    }

    public var hasSavedKey: Bool {
        keyState.lowercased() == "saved"
    }

    public init(
        id: String = "",
        name: String = "",
        description: String = "",
        status: String = "",
        tier: String = "",
        keyState: String = "",
        keyless: Bool = false,
        officialKeyCheck: Bool = false,
        freeTier: String? = nil,
        keyUrl: String? = nil,
        tierText: String? = nil
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.status = status
        self.tier = tier
        self.keyState = keyState
        self.keyless = keyless
        self.officialKeyCheck = officialKeyCheck
        self.freeTier = freeTier
        self.keyUrl = keyUrl
        self.tierText = tierText
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.tier = (try? c.decode(String.self, forKey: .tier)) ?? ""
        self.keyState = (try? c.decode(String.self, forKey: .keyState)) ?? ""
        self.keyless = (try? c.decode(Bool.self, forKey: .keyless)) ?? false
        self.officialKeyCheck = (try? c.decode(Bool.self, forKey: .officialKeyCheck)) ?? false
        self.freeTier = try? c.decodeIfPresent(String.self, forKey: .freeTier)
        self.keyUrl = try? c.decodeIfPresent(String.self, forKey: .keyUrl)
        self.tierText = try? c.decodeIfPresent(String.self, forKey: .tierText)
    }
}

public struct WebSearchBackendListDTO: Codable, Sendable, Equatable {
    public let backends: [WebSearchBackendDTO]
    public let canSaveKeys: Bool
    public let defaultSearch: String
    public let chosenDefaultSearch: String?
    public let defaultOpen: String

    enum CodingKeys: String, CodingKey {
        case backends
        case canSaveKeys = "can_save_keys"
        case defaultSearch = "default_search"
        case chosenDefaultSearch = "chosen_default_search"
        case defaultOpen = "default_open"
    }

    public init(
        backends: [WebSearchBackendDTO] = [],
        canSaveKeys: Bool = false,
        defaultSearch: String = "",
        chosenDefaultSearch: String? = nil,
        defaultOpen: String = ""
    ) {
        self.backends = backends
        self.canSaveKeys = canSaveKeys
        self.defaultSearch = defaultSearch
        self.chosenDefaultSearch = chosenDefaultSearch
        self.defaultOpen = defaultOpen
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.backends = (try? c.decode([WebSearchBackendDTO].self, forKey: .backends)) ?? []
        self.canSaveKeys = (try? c.decode(Bool.self, forKey: .canSaveKeys)) ?? false
        self.defaultSearch = (try? c.decode(String.self, forKey: .defaultSearch)) ?? ""
        self.chosenDefaultSearch = try? c.decodeIfPresent(String.self, forKey: .chosenDefaultSearch)
        self.defaultOpen = (try? c.decode(String.self, forKey: .defaultOpen)) ?? ""
    }
}

public struct VoiceProviderKeyStatusDTO: Codable, Sendable, Equatable {
    public let source: String
    public let canSave: Bool
    public let configured: Bool

    enum CodingKeys: String, CodingKey {
        case source, configured
        case canSave = "can_save"
    }

    public var effectiveSource: String {
        source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "none" : source
    }

    public var isEnvironmentManaged: Bool {
        !canSave && effectiveSource.lowercased() == "environment"
    }

    public var isReady: Bool {
        configured || effectiveSource.lowercased() == "saved" || effectiveSource.lowercased() == "environment"
    }

    public init(source: String = "none", canSave: Bool = true, configured: Bool = false) {
        self.source = source
        self.canSave = canSave
        self.configured = configured
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.source = (try? c.decode(String.self, forKey: .source)) ?? "none"
        self.canSave = (try? c.decode(Bool.self, forKey: .canSave)) ?? true
        self.configured = (try? c.decode(Bool.self, forKey: .configured)) ?? false
    }
}

public struct VoiceMediaPolicyDTO: Codable, Sendable, Equatable {
    public let activeRoomId: String?
    public let voiceAvailable: Bool?
    public let voiceMediaSupported: Bool
    public let liveEnabled: Bool?
    public let liveSupported: Bool?
    public var sonioxKey: VoiceProviderKeyStatusDTO?
    public var xaiKey: VoiceProviderKeyStatusDTO?

    enum CodingKeys: String, CodingKey {
        case activeRoomId = "active_room_id"
        case voiceAvailable = "voice_available"
        case voiceMediaSupported = "voice_media_supported"
        case liveEnabled = "live_enabled"
        case liveSupported = "live_supported"
        case sonioxKey = "soniox_key"
        case xaiKey = "xai_key"
    }

    public init(
        activeRoomId: String? = nil,
        voiceAvailable: Bool? = nil,
        voiceMediaSupported: Bool = false,
        liveEnabled: Bool? = nil,
        liveSupported: Bool? = nil,
        sonioxKey: VoiceProviderKeyStatusDTO? = nil,
        xaiKey: VoiceProviderKeyStatusDTO? = nil
    ) {
        self.activeRoomId = activeRoomId
        self.voiceAvailable = voiceAvailable
        self.voiceMediaSupported = voiceMediaSupported
        self.liveEnabled = liveEnabled
        self.liveSupported = liveSupported
        self.sonioxKey = sonioxKey
        self.xaiKey = xaiKey
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.activeRoomId = try? c.decodeIfPresent(String.self, forKey: .activeRoomId)
        self.voiceAvailable = try? c.decodeIfPresent(Bool.self, forKey: .voiceAvailable)
        self.voiceMediaSupported = (try? c.decode(Bool.self, forKey: .voiceMediaSupported)) ?? false
        self.liveEnabled = try? c.decodeIfPresent(Bool.self, forKey: .liveEnabled)
        self.liveSupported = try? c.decodeIfPresent(Bool.self, forKey: .liveSupported)
        self.sonioxKey = try? c.decodeIfPresent(VoiceProviderKeyStatusDTO.self, forKey: .sonioxKey)
        self.xaiKey = try? c.decodeIfPresent(VoiceProviderKeyStatusDTO.self, forKey: .xaiKey)
    }
}

public struct SettingsIntegrationsErrorsDTO: Codable, Sendable, Equatable {
    public let apps: String
    public let connections: String
    public let webSearch: String
    public let voicePolicy: String

    enum CodingKeys: String, CodingKey {
        case apps, connections
        case webSearch = "web_search"
        case voicePolicy = "voice_policy"
    }

    public var firstError: String? {
        [connections, apps, webSearch, voicePolicy].first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    public init(apps: String = "", connections: String = "", webSearch: String = "", voicePolicy: String = "") {
        self.apps = apps
        self.connections = connections
        self.webSearch = webSearch
        self.voicePolicy = voicePolicy
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.apps = (try? c.decode(String.self, forKey: .apps)) ?? ""
        self.connections = (try? c.decode(String.self, forKey: .connections)) ?? ""
        self.webSearch = (try? c.decode(String.self, forKey: .webSearch)) ?? ""
        self.voicePolicy = (try? c.decode(String.self, forKey: .voicePolicy)) ?? ""
    }
}

public struct SettingsConnectionResultDTO: Codable, Sendable, Equatable {
    public let connection: ExternalConnectionDTO
    public let demo: Bool

    public init(connection: ExternalConnectionDTO = ExternalConnectionDTO(), demo: Bool = false) {
        self.connection = connection
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.connection = (try? c.decode(ExternalConnectionDTO.self, forKey: .connection)) ?? ExternalConnectionDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsConnectionGrantsResponseDTO: Codable, Sendable, Equatable {
    public let connectionId: String
    public let agents: [ExternalConnectionAgentGrantDTO]
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case agents, demo
        case connectionId = "connection_id"
    }

    public init(connectionId: String = "", agents: [ExternalConnectionAgentGrantDTO] = [], demo: Bool = false) {
        self.connectionId = connectionId
        self.agents = agents
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.connectionId = (try? c.decode(String.self, forKey: .connectionId)) ?? ""
        self.agents = (try? c.decode([ExternalConnectionAgentGrantDTO].self, forKey: .agents)) ?? []
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsConnectionGrantSetResponseDTO: Codable, Sendable, Equatable {
    public let connectionId: String
    public let agent: ExternalConnectionAgentGrantDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case agent, demo
        case connectionId = "connection_id"
    }

    public init(
        connectionId: String = "",
        agent: ExternalConnectionAgentGrantDTO = ExternalConnectionAgentGrantDTO(),
        demo: Bool = false
    ) {
        self.connectionId = connectionId
        self.agent = agent
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.connectionId = (try? c.decode(String.self, forKey: .connectionId)) ?? ""
        self.agent = (try? c.decode(ExternalConnectionAgentGrantDTO.self, forKey: .agent)) ?? ExternalConnectionAgentGrantDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsWebSearchMutationResponseDTO: Codable, Sendable, Equatable {
    public let webSearch: WebSearchBackendListDTO
    public let backendId: String
    public let defaultSearch: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case demo
        case webSearch = "web_search"
        case backendId = "backend_id"
        case defaultSearch = "default_search"
    }

    public init(
        webSearch: WebSearchBackendListDTO = WebSearchBackendListDTO(),
        backendId: String = "",
        defaultSearch: String = "",
        demo: Bool = false
    ) {
        self.webSearch = webSearch
        self.backendId = backendId
        self.defaultSearch = defaultSearch
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.webSearch = (try? c.decode(WebSearchBackendListDTO.self, forKey: .webSearch)) ?? WebSearchBackendListDTO()
        self.backendId = (try? c.decode(String.self, forKey: .backendId)) ?? ""
        self.defaultSearch = (try? c.decode(String.self, forKey: .defaultSearch)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsVoiceKeyMutationResponseDTO: Codable, Sendable, Equatable {
    public let provider: String
    public let keyStatus: VoiceProviderKeyStatusDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case provider, demo
        case keyStatus = "key_status"
    }

    public init(provider: String = "", keyStatus: VoiceProviderKeyStatusDTO = VoiceProviderKeyStatusDTO(), demo: Bool = false) {
        self.provider = provider
        self.keyStatus = keyStatus
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.provider = (try? c.decode(String.self, forKey: .provider)) ?? ""
        self.keyStatus = (try? c.decode(VoiceProviderKeyStatusDTO.self, forKey: .keyStatus)) ?? VoiceProviderKeyStatusDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - 4. Edge AI DTOs (settings.edge.*)

public struct EdgeAIPreferencesDTO: Codable, Sendable, Equatable {
    public var enabled: Bool
    public var backend: String
    public var bridgeUrl: String
    public var maxMemoryMb: Int
    public var minBatteryPercent: Int
    public var thermalGuard: String
    public var secretGuardMode: String
    public var voiceStructureDisabled: Bool
    public var hybridSearchDisabled: Bool
    public var decisionTriageDisabled: Bool
    public var draftGuardDisabled: Bool
    public var emergencyAssistDisabled: Bool

    enum CodingKeys: String, CodingKey {
        case enabled, backend
        case bridgeUrl = "bridge_url"
        case maxMemoryMb = "max_memory_mb"
        case minBatteryPercent = "min_battery_percent"
        case thermalGuard = "thermal_guard"
        case secretGuardMode = "secret_guard_mode"
        case voiceStructureDisabled = "voice_structure_disabled"
        case hybridSearchDisabled = "hybrid_search_disabled"
        case decisionTriageDisabled = "decision_triage_disabled"
        case draftGuardDisabled = "draft_guard_disabled"
        case emergencyAssistDisabled = "emergency_assist_disabled"
    }

    public init(
        enabled: Bool = false,
        backend: String = "auto",
        bridgeUrl: String = "",
        maxMemoryMb: Int = 1024,
        minBatteryPercent: Int = 20,
        thermalGuard: String = "balanced",
        secretGuardMode: String = "block",
        voiceStructureDisabled: Bool = false,
        hybridSearchDisabled: Bool = false,
        decisionTriageDisabled: Bool = false,
        draftGuardDisabled: Bool = false,
        emergencyAssistDisabled: Bool = false
    ) {
        self.enabled = enabled
        self.backend = backend
        self.bridgeUrl = bridgeUrl
        self.maxMemoryMb = maxMemoryMb
        self.minBatteryPercent = minBatteryPercent
        self.thermalGuard = thermalGuard
        self.secretGuardMode = secretGuardMode
        self.voiceStructureDisabled = voiceStructureDisabled
        self.hybridSearchDisabled = hybridSearchDisabled
        self.decisionTriageDisabled = decisionTriageDisabled
        self.draftGuardDisabled = draftGuardDisabled
        self.emergencyAssistDisabled = emergencyAssistDisabled
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        self.backend = (try? c.decode(String.self, forKey: .backend)) ?? "auto"
        self.bridgeUrl = (try? c.decode(String.self, forKey: .bridgeUrl)) ?? ""
        self.maxMemoryMb = (try? c.decode(Int.self, forKey: .maxMemoryMb)) ?? 1024
        self.minBatteryPercent = (try? c.decode(Int.self, forKey: .minBatteryPercent)) ?? 20
        self.thermalGuard = (try? c.decode(String.self, forKey: .thermalGuard)) ?? "balanced"
        self.secretGuardMode = (try? c.decode(String.self, forKey: .secretGuardMode)) ?? "block"
        self.voiceStructureDisabled = (try? c.decode(Bool.self, forKey: .voiceStructureDisabled)) ?? false
        self.hybridSearchDisabled = (try? c.decode(Bool.self, forKey: .hybridSearchDisabled)) ?? false
        self.decisionTriageDisabled = (try? c.decode(Bool.self, forKey: .decisionTriageDisabled)) ?? false
        self.draftGuardDisabled = (try? c.decode(Bool.self, forKey: .draftGuardDisabled)) ?? false
        self.emergencyAssistDisabled = (try? c.decode(Bool.self, forKey: .emergencyAssistDisabled)) ?? false
    }
}

public struct EdgeModelProfileDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let displayName: String
    public let family: String
    public let role: String
    public let quant: String
    public let downloadBytes: Int64
    public let memoryBytes: Int64
    public let contextTokens: Int
    public let embeddingDim: Int
    public let supportsBuiltin: Bool
    public let supportsBridge: Bool
    public let state: String
    public let activeBackend: String

    enum CodingKeys: String, CodingKey {
        case id, family, role, quant, state
        case displayName = "display_name"
        case downloadBytes = "download_bytes"
        case memoryBytes = "memory_bytes"
        case contextTokens = "context_tokens"
        case embeddingDim = "embedding_dim"
        case supportsBuiltin = "supports_builtin"
        case supportsBridge = "supports_bridge"
        case activeBackend = "active_backend"
    }

    public var isLoaded: Bool {
        state.lowercased() == "loaded"
    }

    public init(
        id: String = "",
        displayName: String = "",
        family: String = "",
        role: String = "",
        quant: String = "",
        downloadBytes: Int64 = 0,
        memoryBytes: Int64 = 0,
        contextTokens: Int = 0,
        embeddingDim: Int = 0,
        supportsBuiltin: Bool = true,
        supportsBridge: Bool = true,
        state: String = "ready",
        activeBackend: String = "builtin"
    ) {
        self.id = id
        self.displayName = displayName
        self.family = family
        self.role = role
        self.quant = quant
        self.downloadBytes = downloadBytes
        self.memoryBytes = memoryBytes
        self.contextTokens = contextTokens
        self.embeddingDim = embeddingDim
        self.supportsBuiltin = supportsBuiltin
        self.supportsBridge = supportsBridge
        self.state = state
        self.activeBackend = activeBackend
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.family = (try? c.decode(String.self, forKey: .family)) ?? ""
        self.role = (try? c.decode(String.self, forKey: .role)) ?? ""
        self.quant = (try? c.decode(String.self, forKey: .quant)) ?? ""
        self.downloadBytes = (try? c.decode(Int64.self, forKey: .downloadBytes)) ?? 0
        self.memoryBytes = (try? c.decode(Int64.self, forKey: .memoryBytes)) ?? 0
        self.contextTokens = (try? c.decode(Int.self, forKey: .contextTokens)) ?? 0
        self.embeddingDim = (try? c.decode(Int.self, forKey: .embeddingDim)) ?? 0
        self.supportsBuiltin = (try? c.decode(Bool.self, forKey: .supportsBuiltin)) ?? true
        self.supportsBridge = (try? c.decode(Bool.self, forKey: .supportsBridge)) ?? true
        self.state = (try? c.decode(String.self, forKey: .state)) ?? "ready"
        self.activeBackend = (try? c.decode(String.self, forKey: .activeBackend)) ?? "builtin"
    }
}

public struct EdgeDeviceTelemetryDTO: Codable, Sendable, Equatable {
    public let batteryPercent: Int
    public let charging: Bool
    public let availableMemoryMb: Int
    public let thermal: String

    enum CodingKeys: String, CodingKey {
        case charging, thermal
        case batteryPercent = "battery_percent"
        case availableMemoryMb = "available_memory_mb"
    }

    public init(batteryPercent: Int = 0, charging: Bool = false, availableMemoryMb: Int = 0, thermal: String = "nominal") {
        self.batteryPercent = batteryPercent
        self.charging = charging
        self.availableMemoryMb = availableMemoryMb
        self.thermal = thermal
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.batteryPercent = (try? c.decode(Int.self, forKey: .batteryPercent)) ?? 0
        self.charging = (try? c.decode(Bool.self, forKey: .charging)) ?? false
        self.availableMemoryMb = (try? c.decode(Int.self, forKey: .availableMemoryMb)) ?? 0
        self.thermal = (try? c.decode(String.self, forKey: .thermal)) ?? "nominal"
    }
}

public struct EdgeBudgetDecisionDTO: Codable, Sendable, Equatable {
    public let allowed: Bool
    public let degraded: Bool
    public let reasonCode: String
    public let maxRecommendedModelBytes: Int64

    enum CodingKeys: String, CodingKey {
        case allowed, degraded
        case reasonCode = "reason_code"
        case maxRecommendedModelBytes = "max_recommended_model_bytes"
    }

    public init(allowed: Bool = true, degraded: Bool = false, reasonCode: String = "", maxRecommendedModelBytes: Int64 = 0) {
        self.allowed = allowed
        self.degraded = degraded
        self.reasonCode = reasonCode
        self.maxRecommendedModelBytes = maxRecommendedModelBytes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.allowed = (try? c.decode(Bool.self, forKey: .allowed)) ?? true
        self.degraded = (try? c.decode(Bool.self, forKey: .degraded)) ?? false
        self.reasonCode = (try? c.decode(String.self, forKey: .reasonCode)) ?? ""
        self.maxRecommendedModelBytes = (try? c.decode(Int64.self, forKey: .maxRecommendedModelBytes)) ?? 0
    }
}

public struct EdgeGuardrailStatusDTO: Codable, Sendable, Equatable {
    public let thermalState: String
    public let thermalThrottled: Bool
    public let batterySafe: Bool
    public let memoryLimitMb: Int
    public let degraded: Bool
    public let reasonCode: String
    public let source: String

    enum CodingKeys: String, CodingKey {
        case degraded, source
        case thermalState = "thermal_state"
        case thermalThrottled = "thermal_throttled"
        case batterySafe = "battery_safe"
        case memoryLimitMb = "memory_limit_mb"
        case reasonCode = "reason_code"
    }

    public init(
        thermalState: String = "nominal",
        thermalThrottled: Bool = false,
        batterySafe: Bool = true,
        memoryLimitMb: Int = 0,
        degraded: Bool = false,
        reasonCode: String = "",
        source: String = "device"
    ) {
        self.thermalState = thermalState
        self.thermalThrottled = thermalThrottled
        self.batterySafe = batterySafe
        self.memoryLimitMb = memoryLimitMb
        self.degraded = degraded
        self.reasonCode = reasonCode
        self.source = source
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.thermalState = (try? c.decode(String.self, forKey: .thermalState)) ?? "nominal"
        self.thermalThrottled = (try? c.decode(Bool.self, forKey: .thermalThrottled)) ?? false
        self.batterySafe = (try? c.decode(Bool.self, forKey: .batterySafe)) ?? true
        self.memoryLimitMb = (try? c.decode(Int.self, forKey: .memoryLimitMb)) ?? 0
        self.degraded = (try? c.decode(Bool.self, forKey: .degraded)) ?? false
        self.reasonCode = (try? c.decode(String.self, forKey: .reasonCode)) ?? ""
        self.source = (try? c.decode(String.self, forKey: .source)) ?? "device"
    }
}

public struct EdgeEngineStatusDTO: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let preferred: String
    public let activeBackend: String
    public let bridgeUrl: String
    public let bridgeReachable: Bool
    public let bridgeModels: [String]
    public let telemetry: EdgeDeviceTelemetryDTO
    public let budget: EdgeBudgetDecisionDTO
    public let guardrails: EdgeGuardrailStatusDTO
    public let models: [EdgeModelProfileDTO]
    public let lastProbeAt: String
    public let lastProbeErr: String

    enum CodingKeys: String, CodingKey {
        case enabled, preferred, telemetry, budget, guardrails, models
        case activeBackend = "active_backend"
        case bridgeUrl = "bridge_url"
        case bridgeReachable = "bridge_reachable"
        case bridgeModels = "bridge_models"
        case lastProbeAt = "last_probe_at"
        case lastProbeErr = "last_probe_err"
    }

    public init(
        enabled: Bool = false,
        preferred: String = "auto",
        activeBackend: String = "builtin",
        bridgeUrl: String = "",
        bridgeReachable: Bool = false,
        bridgeModels: [String] = [],
        telemetry: EdgeDeviceTelemetryDTO = EdgeDeviceTelemetryDTO(),
        budget: EdgeBudgetDecisionDTO = EdgeBudgetDecisionDTO(),
        guardrails: EdgeGuardrailStatusDTO = EdgeGuardrailStatusDTO(),
        models: [EdgeModelProfileDTO] = [],
        lastProbeAt: String = "",
        lastProbeErr: String = ""
    ) {
        self.enabled = enabled
        self.preferred = preferred
        self.activeBackend = activeBackend
        self.bridgeUrl = bridgeUrl
        self.bridgeReachable = bridgeReachable
        self.bridgeModels = bridgeModels
        self.telemetry = telemetry
        self.budget = budget
        self.guardrails = guardrails
        self.models = models
        self.lastProbeAt = lastProbeAt
        self.lastProbeErr = lastProbeErr
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        self.preferred = (try? c.decode(String.self, forKey: .preferred)) ?? "auto"
        self.activeBackend = (try? c.decode(String.self, forKey: .activeBackend)) ?? "builtin"
        self.bridgeUrl = (try? c.decode(String.self, forKey: .bridgeUrl)) ?? ""
        self.bridgeReachable = (try? c.decode(Bool.self, forKey: .bridgeReachable)) ?? false
        self.bridgeModels = (try? c.decode([String].self, forKey: .bridgeModels)) ?? []
        self.telemetry = (try? c.decode(EdgeDeviceTelemetryDTO.self, forKey: .telemetry)) ?? EdgeDeviceTelemetryDTO()
        self.budget = (try? c.decode(EdgeBudgetDecisionDTO.self, forKey: .budget)) ?? EdgeBudgetDecisionDTO()
        self.guardrails = (try? c.decode(EdgeGuardrailStatusDTO.self, forKey: .guardrails)) ?? EdgeGuardrailStatusDTO()
        self.models = (try? c.decode([EdgeModelProfileDTO].self, forKey: .models)) ?? []
        self.lastProbeAt = (try? c.decode(String.self, forKey: .lastProbeAt)) ?? ""
        self.lastProbeErr = (try? c.decode(String.self, forKey: .lastProbeErr)) ?? ""
    }
}

public struct EdgeCacheSummaryDTO: Codable, Sendable, Equatable {
    public let embeddings: Int64
    public let memoryEntries: Int64
    public let wikiNodes: Int64

    enum CodingKeys: String, CodingKey {
        case embeddings
        case memoryEntries = "memory_entries"
        case wikiNodes = "wiki_nodes"
    }

    public init(embeddings: Int64 = 0, memoryEntries: Int64 = 0, wikiNodes: Int64 = 0) {
        self.embeddings = embeddings
        self.memoryEntries = memoryEntries
        self.wikiNodes = wikiNodes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.embeddings = (try? c.decode(Int64.self, forKey: .embeddings)) ?? 0
        self.memoryEntries = (try? c.decode(Int64.self, forKey: .memoryEntries)) ?? 0
        self.wikiNodes = (try? c.decode(Int64.self, forKey: .wikiNodes)) ?? 0
    }
}

public struct SettingsEdgeResponseDTO: Codable, Sendable, Equatable {
    public let prefs: EdgeAIPreferencesDTO
    public let status: EdgeEngineStatusDTO
    public let activeBackendLabel: String
    public let defaultBridgeUrl: String
    public let cacheStats: EdgeCacheSummaryDTO
    public var usageSummary: TenantUsageSummaryDTO?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case prefs, status, demo
        case activeBackendLabel = "active_backend_label"
        case defaultBridgeUrl = "default_bridge_url"
        case cacheStats = "cache_stats"
        case usageSummary = "usage_summary"
    }

    public init(
        prefs: EdgeAIPreferencesDTO = EdgeAIPreferencesDTO(),
        status: EdgeEngineStatusDTO = EdgeEngineStatusDTO(),
        activeBackendLabel: String = "Built-in",
        defaultBridgeUrl: String = "http://127.0.0.1:11435",
        cacheStats: EdgeCacheSummaryDTO = EdgeCacheSummaryDTO(),
        usageSummary: TenantUsageSummaryDTO? = nil,
        demo: Bool = false
    ) {
        self.prefs = prefs
        self.status = status
        self.activeBackendLabel = activeBackendLabel
        self.defaultBridgeUrl = defaultBridgeUrl
        self.cacheStats = cacheStats
        self.usageSummary = usageSummary
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.prefs = (try? c.decode(EdgeAIPreferencesDTO.self, forKey: .prefs)) ?? EdgeAIPreferencesDTO()
        self.status = (try? c.decode(EdgeEngineStatusDTO.self, forKey: .status)) ?? EdgeEngineStatusDTO()
        self.activeBackendLabel = (try? c.decode(String.self, forKey: .activeBackendLabel)) ?? "Built-in"
        self.defaultBridgeUrl = (try? c.decode(String.self, forKey: .defaultBridgeUrl)) ?? "http://127.0.0.1:11435"
        self.cacheStats = (try? c.decode(EdgeCacheSummaryDTO.self, forKey: .cacheStats)) ?? EdgeCacheSummaryDTO()
        self.usageSummary = try? c.decodeIfPresent(TenantUsageSummaryDTO.self, forKey: .usageSummary)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsEdgeReindexResponseDTO: Codable, Sendable, Equatable {
    public let reindexedCount: Int
    public let edge: SettingsEdgeResponseDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case edge, demo
        case reindexedCount = "reindexed_count"
    }

    public init(reindexedCount: Int = 0, edge: SettingsEdgeResponseDTO = SettingsEdgeResponseDTO(), demo: Bool = false) {
        self.reindexedCount = reindexedCount
        self.edge = edge
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.reindexedCount = (try? c.decode(Int.self, forKey: .reindexedCount)) ?? 0
        self.edge = (try? c.decode(SettingsEdgeResponseDTO.self, forKey: .edge)) ?? SettingsEdgeResponseDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - 5. Privacy Router DTOs (settings.privacy.*)

public struct PrivacyPolicyStateDTO: Codable, Sendable, Equatable {
    public let mode: String
    public let blockCategories: [String]
    public let maxHighRiskBeforeBlock: Int
    public let localClassifierEnabled: Bool

    enum CodingKeys: String, CodingKey {
        case mode
        case blockCategories = "block_categories"
        case maxHighRiskBeforeBlock = "max_high_risk_before_block"
        case localClassifierEnabled = "local_classifier_enabled"
    }

    public init(
        mode: String = "standard",
        blockCategories: [String] = [],
        maxHighRiskBeforeBlock: Int = 0,
        localClassifierEnabled: Bool = true
    ) {
        self.mode = mode
        self.blockCategories = blockCategories
        self.maxHighRiskBeforeBlock = maxHighRiskBeforeBlock
        self.localClassifierEnabled = localClassifierEnabled
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? "standard"
        self.blockCategories = (try? c.decode([String].self, forKey: .blockCategories)) ?? []
        self.maxHighRiskBeforeBlock = (try? c.decode(Int.self, forKey: .maxHighRiskBeforeBlock)) ?? 0
        self.localClassifierEnabled = (try? c.decode(Bool.self, forKey: .localClassifierEnabled)) ?? true
    }
}

public struct PrivacySessionAuditDTO: Codable, Sendable, Equatable {
    public let sessionId: String
    public let totalRequests: Int
    public let pseudonymizedCount: Int
    public let blockedCount: Int
    public let allowedCount: Int
    public let totalMasked: Int
    public let totalRehydrated: Int
    public let entityCounts: [String: Int]
    public let lastActivity: String

    enum CodingKeys: String, CodingKey {
        case sessionId = "session_id"
        case totalRequests = "total_requests"
        case pseudonymizedCount = "pseudonymized_count"
        case blockedCount = "blocked_count"
        case allowedCount = "allowed_count"
        case totalMasked = "total_masked"
        case totalRehydrated = "total_rehydrated"
        case entityCounts = "entity_counts"
        case lastActivity = "last_activity"
    }

    public init(
        sessionId: String = "",
        totalRequests: Int = 0,
        pseudonymizedCount: Int = 0,
        blockedCount: Int = 0,
        allowedCount: Int = 0,
        totalMasked: Int = 0,
        totalRehydrated: Int = 0,
        entityCounts: [String: Int] = [:],
        lastActivity: String = ""
    ) {
        self.sessionId = sessionId
        self.totalRequests = totalRequests
        self.pseudonymizedCount = pseudonymizedCount
        self.blockedCount = blockedCount
        self.allowedCount = allowedCount
        self.totalMasked = totalMasked
        self.totalRehydrated = totalRehydrated
        self.entityCounts = entityCounts
        self.lastActivity = lastActivity
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sessionId = (try? c.decode(String.self, forKey: .sessionId)) ?? ""
        self.totalRequests = (try? c.decode(Int.self, forKey: .totalRequests)) ?? 0
        self.pseudonymizedCount = (try? c.decode(Int.self, forKey: .pseudonymizedCount)) ?? 0
        self.blockedCount = (try? c.decode(Int.self, forKey: .blockedCount)) ?? 0
        self.allowedCount = (try? c.decode(Int.self, forKey: .allowedCount)) ?? 0
        self.totalMasked = (try? c.decode(Int.self, forKey: .totalMasked)) ?? 0
        self.totalRehydrated = (try? c.decode(Int.self, forKey: .totalRehydrated)) ?? 0
        self.entityCounts = (try? c.decode([String: Int].self, forKey: .entityCounts)) ?? [:]
        self.lastActivity = (try? c.decode(String.self, forKey: .lastActivity)) ?? ""
    }
}

public struct PendingAirlockDecisionDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { decisionId }
    public let decisionId: String
    public let sessionId: String
    public let endpoint: String
    public let reason: String
    public let entityCounts: [String: Int]
    public let choices: [String]
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case endpoint, reason, choices
        case decisionId = "decision_id"
        case sessionId = "session_id"
        case entityCounts = "entity_counts"
        case createdAt = "created_at"
    }

    public init(
        decisionId: String = "",
        sessionId: String = "",
        endpoint: String = "",
        reason: String = "",
        entityCounts: [String: Int] = [:],
        choices: [String] = [],
        createdAt: String = ""
    ) {
        self.decisionId = decisionId
        self.sessionId = sessionId
        self.endpoint = endpoint
        self.reason = reason
        self.entityCounts = entityCounts
        self.choices = choices
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.decisionId = (try? c.decode(String.self, forKey: .decisionId)) ?? ""
        self.sessionId = (try? c.decode(String.self, forKey: .sessionId)) ?? ""
        self.endpoint = (try? c.decode(String.self, forKey: .endpoint)) ?? ""
        self.reason = (try? c.decode(String.self, forKey: .reason)) ?? ""
        self.entityCounts = (try? c.decode([String: Int].self, forKey: .entityCounts)) ?? [:]
        self.choices = (try? c.decode([String].self, forKey: .choices)) ?? []
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct TaskSavingsBreakdownDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { taskKind }
    public let taskKind: String
    public let localCalls: Int
    public let cloudCalls: Int
    public let escalatedCalls: Int
    public let localInputTokens: Int64
    public let localOutputTokens: Int64
    public let cloudInputTokens: Int64
    public let cloudOutputTokens: Int64
    public let savedUsd: Double
    public let cloudSpentUsd: Double

    public init(
        taskKind: String = "",
        localCalls: Int = 0,
        cloudCalls: Int = 0,
        escalatedCalls: Int = 0,
        localInputTokens: Int64 = 0,
        localOutputTokens: Int64 = 0,
        cloudInputTokens: Int64 = 0,
        cloudOutputTokens: Int64 = 0,
        savedUsd: Double = 0,
        cloudSpentUsd: Double = 0
    ) {
        self.taskKind = taskKind
        self.localCalls = localCalls
        self.cloudCalls = cloudCalls
        self.escalatedCalls = escalatedCalls
        self.localInputTokens = localInputTokens
        self.localOutputTokens = localOutputTokens
        self.cloudInputTokens = cloudInputTokens
        self.cloudOutputTokens = cloudOutputTokens
        self.savedUsd = savedUsd
        self.cloudSpentUsd = cloudSpentUsd
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.taskKind = (try? c.decode(String.self, forKey: .taskKind)) ?? ""
        self.localCalls = (try? c.decode(Int.self, forKey: .localCalls)) ?? 0
        self.cloudCalls = (try? c.decode(Int.self, forKey: .cloudCalls)) ?? 0
        self.escalatedCalls = (try? c.decode(Int.self, forKey: .escalatedCalls)) ?? 0
        self.localInputTokens = (try? c.decode(Int64.self, forKey: .localInputTokens)) ?? 0
        self.localOutputTokens = (try? c.decode(Int64.self, forKey: .localOutputTokens)) ?? 0
        self.cloudInputTokens = (try? c.decode(Int64.self, forKey: .cloudInputTokens)) ?? 0
        self.cloudOutputTokens = (try? c.decode(Int64.self, forKey: .cloudOutputTokens)) ?? 0
        self.savedUsd = (try? c.decode(Double.self, forKey: .savedUsd)) ?? 0
        self.cloudSpentUsd = (try? c.decode(Double.self, forKey: .cloudSpentUsd)) ?? 0
    }
}

public struct SavingsCockpitSnapshotDTO: Codable, Sendable, Equatable {
    public let monthKey: String
    public let referenceModelId: String
    public let monthSavedUsd: Double
    public let totalSavedTokens: Int64
    public let localOffloadRatioPct: Double
    public let monthCloudSpentUsd: Double
    public let totalLocalCalls: Int
    public let totalCloudCalls: Int
    public let totalEscalatedCalls: Int
    public let perTask: [TaskSavingsBreakdownDTO]
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case monthKey
        case referenceModelId
        case monthSavedUsd = "month_saved_usd"
        case totalSavedTokens = "total_saved_tokens"
        case localOffloadRatioPct = "local_offload_ratio_pct"
        case monthCloudSpentUsd = "month_cloud_spent_usd"
        case totalLocalCalls = "total_local_calls"
        case totalCloudCalls = "total_cloud_calls"
        case totalEscalatedCalls = "total_escalated_calls"
        case perTask = "per_task"
        case updatedAt = "updated_at"
    }

    public var hasActivity: Bool {
        totalLocalCalls + totalCloudCalls > 0
    }

    public init(
        monthKey: String = "",
        referenceModelId: String = "",
        monthSavedUsd: Double = 0,
        totalSavedTokens: Int64 = 0,
        localOffloadRatioPct: Double = 0,
        monthCloudSpentUsd: Double = 0,
        totalLocalCalls: Int = 0,
        totalCloudCalls: Int = 0,
        totalEscalatedCalls: Int = 0,
        perTask: [TaskSavingsBreakdownDTO] = [],
        updatedAt: String = ""
    ) {
        self.monthKey = monthKey
        self.referenceModelId = referenceModelId
        self.monthSavedUsd = monthSavedUsd
        self.totalSavedTokens = totalSavedTokens
        self.localOffloadRatioPct = localOffloadRatioPct
        self.monthCloudSpentUsd = monthCloudSpentUsd
        self.totalLocalCalls = totalLocalCalls
        self.totalCloudCalls = totalCloudCalls
        self.totalEscalatedCalls = totalEscalatedCalls
        self.perTask = perTask
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.monthKey = (try? c.decode(String.self, forKey: .monthKey)) ?? ""
        self.referenceModelId = (try? c.decode(String.self, forKey: .referenceModelId)) ?? ""
        self.monthSavedUsd = (try? c.decode(Double.self, forKey: .monthSavedUsd)) ?? 0
        self.totalSavedTokens = (try? c.decode(Int64.self, forKey: .totalSavedTokens)) ?? 0
        self.localOffloadRatioPct = (try? c.decode(Double.self, forKey: .localOffloadRatioPct)) ?? 0
        self.monthCloudSpentUsd = (try? c.decode(Double.self, forKey: .monthCloudSpentUsd)) ?? 0
        self.totalLocalCalls = (try? c.decode(Int.self, forKey: .totalLocalCalls)) ?? 0
        self.totalCloudCalls = (try? c.decode(Int.self, forKey: .totalCloudCalls)) ?? 0
        self.totalEscalatedCalls = (try? c.decode(Int.self, forKey: .totalEscalatedCalls)) ?? 0
        self.perTask = (try? c.decode([TaskSavingsBreakdownDTO].self, forKey: .perTask)) ?? []
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct PrivacyRouterOverviewDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public var policy: PrivacyPolicyStateDTO
    public let sessionAudit: PrivacySessionAuditDTO
    public var pendingDecisions: [PendingAirlockDecisionDTO]
    public let savings: SavingsCockpitSnapshotDTO

    enum CodingKeys: String, CodingKey {
        case policy, savings
        case computerId = "computer_id"
        case sessionAudit = "session_audit"
        case pendingDecisions = "pending_decisions"
    }

    public init(
        computerId: String = "",
        policy: PrivacyPolicyStateDTO = PrivacyPolicyStateDTO(),
        sessionAudit: PrivacySessionAuditDTO = PrivacySessionAuditDTO(),
        pendingDecisions: [PendingAirlockDecisionDTO] = [],
        savings: SavingsCockpitSnapshotDTO = SavingsCockpitSnapshotDTO()
    ) {
        self.computerId = computerId
        self.policy = policy
        self.sessionAudit = sessionAudit
        self.pendingDecisions = pendingDecisions
        self.savings = savings
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.policy = (try? c.decode(PrivacyPolicyStateDTO.self, forKey: .policy)) ?? PrivacyPolicyStateDTO()
        self.sessionAudit = (try? c.decode(PrivacySessionAuditDTO.self, forKey: .sessionAudit)) ?? PrivacySessionAuditDTO()
        self.pendingDecisions = (try? c.decode([PendingAirlockDecisionDTO].self, forKey: .pendingDecisions)) ?? []
        self.savings = (try? c.decode(SavingsCockpitSnapshotDTO.self, forKey: .savings)) ?? SavingsCockpitSnapshotDTO()
    }
}

public struct PrivacyComputerOptionDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { computerId }
    public let computerId: String
    public let displayName: String
    public let status: String
    public let online: Bool

    enum CodingKeys: String, CodingKey {
        case status, online
        case computerId = "computer_id"
        case displayName = "display_name"
    }

    public init(computerId: String = "", displayName: String = "", status: String = "", online: Bool = false) {
        self.computerId = computerId
        self.displayName = displayName
        self.status = status
        self.online = online
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? false
    }
}

public struct SettingsPrivacyOverviewResponseDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let computerName: String
    public let computers: [PrivacyComputerOptionDTO]
    public let overview: PrivacyRouterOverviewDTO?
    public let glossaryCount: Int
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computers, overview, demo
        case computerId = "computer_id"
        case computerName = "computer_name"
        case glossaryCount = "glossary_count"
    }

    public init(
        computerId: String = "",
        computerName: String = "",
        computers: [PrivacyComputerOptionDTO] = [],
        overview: PrivacyRouterOverviewDTO? = nil,
        glossaryCount: Int = 0,
        demo: Bool = false
    ) {
        self.computerId = computerId
        self.computerName = computerName
        self.computers = computers
        self.overview = overview
        self.glossaryCount = glossaryCount
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.computerName = (try? c.decode(String.self, forKey: .computerName)) ?? ""
        self.computers = (try? c.decode([PrivacyComputerOptionDTO].self, forKey: .computers)) ?? []
        self.overview = try? c.decodeIfPresent(PrivacyRouterOverviewDTO.self, forKey: .overview)
        self.glossaryCount = (try? c.decode(Int.self, forKey: .glossaryCount)) ?? 0
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsPrivacyPolicyResultDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let policy: PrivacyPolicyStateDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case policy, demo
        case computerId = "computer_id"
    }

    public init(computerId: String = "", policy: PrivacyPolicyStateDTO = PrivacyPolicyStateDTO(), demo: Bool = false) {
        self.computerId = computerId
        self.policy = policy
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.policy = (try? c.decode(PrivacyPolicyStateDTO.self, forKey: .policy)) ?? PrivacyPolicyStateDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsPrivacyDecisionResultDTO: Codable, Sendable, Equatable {
    public let computerId: String
    public let decisionId: String
    public let choice: String
    public let submitted: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case choice, submitted, demo
        case computerId = "computer_id"
        case decisionId = "decision_id"
    }

    public init(computerId: String = "", decisionId: String = "", choice: String = "", submitted: Bool = false, demo: Bool = false) {
        self.computerId = computerId
        self.decisionId = decisionId
        self.choice = choice
        self.submitted = submitted
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.decisionId = (try? c.decode(String.self, forKey: .decisionId)) ?? ""
        self.choice = (try? c.decode(String.self, forKey: .choice)) ?? ""
        self.submitted = (try? c.decode(Bool.self, forKey: .submitted)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - 6. Push Notifications & Live Activity Grants DTOs (settings.push.get, push.*)

public struct PushStatusDTO: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let supported: Bool
    public let grantActive: Bool
    public let liveActivityGrantActive: Bool
    public let tokenKind: String
    public let transport: String
    public let effectiveTransport: String
    public let tokenPreview: String
    public let serviceUrl: String
    public let grantExpiresAt: String
    public let lastError: String
    public let lastErrorCode: String
    public let statusHint: String

    enum CodingKeys: String, CodingKey {
        case enabled, supported, transport
        case grantActive = "grant_active"
        case liveActivityGrantActive = "live_activity_grant_active"
        case tokenKind = "token_kind"
        case effectiveTransport = "effective_transport"
        case tokenPreview = "token_preview"
        case serviceUrl = "service_url"
        case grantExpiresAt = "grant_expires_at"
        case lastError = "last_error"
        case lastErrorCode = "last_error_code"
        case statusHint = "status_hint"
    }

    public init(
        enabled: Bool = false,
        supported: Bool = false,
        grantActive: Bool = false,
        liveActivityGrantActive: Bool = false,
        tokenKind: String = "",
        transport: String = "",
        effectiveTransport: String = "",
        tokenPreview: String = "",
        serviceUrl: String = "",
        grantExpiresAt: String = "",
        lastError: String = "",
        lastErrorCode: String = "",
        statusHint: String = ""
    ) {
        self.enabled = enabled
        self.supported = supported
        self.grantActive = grantActive
        self.liveActivityGrantActive = liveActivityGrantActive
        self.tokenKind = tokenKind
        self.transport = transport
        self.effectiveTransport = effectiveTransport
        self.tokenPreview = tokenPreview
        self.serviceUrl = serviceUrl
        self.grantExpiresAt = grantExpiresAt
        self.lastError = lastError
        self.lastErrorCode = lastErrorCode
        self.statusHint = statusHint
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? c.decode(Bool.self, forKey: .enabled)) ?? false
        self.supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
        self.grantActive = (try? c.decode(Bool.self, forKey: .grantActive)) ?? false
        self.liveActivityGrantActive = (try? c.decode(Bool.self, forKey: .liveActivityGrantActive)) ?? false
        self.tokenKind = (try? c.decode(String.self, forKey: .tokenKind)) ?? ""
        self.transport = (try? c.decode(String.self, forKey: .transport)) ?? ""
        self.effectiveTransport = (try? c.decode(String.self, forKey: .effectiveTransport)) ?? ""
        self.tokenPreview = (try? c.decode(String.self, forKey: .tokenPreview)) ?? ""
        self.serviceUrl = (try? c.decode(String.self, forKey: .serviceUrl)) ?? ""
        self.grantExpiresAt = (try? c.decode(String.self, forKey: .grantExpiresAt)) ?? ""
        self.lastError = (try? c.decode(String.self, forKey: .lastError)) ?? ""
        self.lastErrorCode = (try? c.decode(String.self, forKey: .lastErrorCode)) ?? ""
        self.statusHint = (try? c.decode(String.self, forKey: .statusHint)) ?? ""
    }
}

public struct SettingsPushStateDTO: Codable, Sendable, Equatable {
    public let hostId: String
    public let hostName: String
    public let hostMode: String
    public let hasActiveHost: Bool
    public let hasRelayConfig: Bool
    public let activeRouteTier: String
    public var preferredRoute: String
    public let routeOptions: [String]
    public let pushEnabled: Bool
    public let pushReplies: Bool
    public let pushDecisions: Bool
    public let pushWhenActive: Bool
    public let pushServiceUrl: String
    public let defaultPushServiceUrl: String
    public let status: PushStatusDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case status, demo
        case hostId = "host_id"
        case hostName = "host_name"
        case hostMode = "host_mode"
        case hasActiveHost = "has_active_host"
        case hasRelayConfig = "has_relay_config"
        case activeRouteTier = "active_route_tier"
        case preferredRoute = "preferred_route"
        case routeOptions = "route_options"
        case pushEnabled = "push_enabled"
        case pushReplies = "push_replies"
        case pushDecisions = "push_decisions"
        case pushWhenActive = "push_when_active"
        case pushServiceUrl = "push_service_url"
        case defaultPushServiceUrl = "default_push_service_url"
    }

    public init(
        hostId: String = "",
        hostName: String = "",
        hostMode: String = "",
        hasActiveHost: Bool = false,
        hasRelayConfig: Bool = false,
        activeRouteTier: String = "",
        preferredRoute: String = RoutePreference.auto,
        routeOptions: [String] = [],
        pushEnabled: Bool = false,
        pushReplies: Bool = true,
        pushDecisions: Bool = true,
        pushWhenActive: Bool = false,
        pushServiceUrl: String = "https://relay.heylinger.com",
        defaultPushServiceUrl: String = "https://relay.heylinger.com",
        status: PushStatusDTO = PushStatusDTO(),
        demo: Bool = false
    ) {
        self.hostId = hostId
        self.hostName = hostName
        self.hostMode = hostMode
        self.hasActiveHost = hasActiveHost
        self.hasRelayConfig = hasRelayConfig
        self.activeRouteTier = activeRouteTier
        self.preferredRoute = preferredRoute
        self.routeOptions = routeOptions
        self.pushEnabled = pushEnabled
        self.pushReplies = pushReplies
        self.pushDecisions = pushDecisions
        self.pushWhenActive = pushWhenActive
        self.pushServiceUrl = pushServiceUrl
        self.defaultPushServiceUrl = defaultPushServiceUrl
        self.status = status
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hostId = (try? c.decode(String.self, forKey: .hostId)) ?? ""
        self.hostName = (try? c.decode(String.self, forKey: .hostName)) ?? ""
        self.hostMode = (try? c.decode(String.self, forKey: .hostMode)) ?? ""
        self.hasActiveHost = (try? c.decode(Bool.self, forKey: .hasActiveHost)) ?? false
        self.hasRelayConfig = (try? c.decode(Bool.self, forKey: .hasRelayConfig)) ?? false
        self.activeRouteTier = (try? c.decode(String.self, forKey: .activeRouteTier)) ?? ""
        self.preferredRoute = (try? c.decode(String.self, forKey: .preferredRoute)) ?? RoutePreference.auto
        self.routeOptions = (try? c.decode([String].self, forKey: .routeOptions)) ?? []
        self.pushEnabled = (try? c.decode(Bool.self, forKey: .pushEnabled)) ?? false
        self.pushReplies = (try? c.decode(Bool.self, forKey: .pushReplies)) ?? true
        self.pushDecisions = (try? c.decode(Bool.self, forKey: .pushDecisions)) ?? true
        self.pushWhenActive = (try? c.decode(Bool.self, forKey: .pushWhenActive)) ?? false
        self.pushServiceUrl = (try? c.decode(String.self, forKey: .pushServiceUrl)) ?? "https://relay.heylinger.com"
        self.defaultPushServiceUrl = (try? c.decode(String.self, forKey: .defaultPushServiceUrl)) ?? "https://relay.heylinger.com"
        self.status = (try? c.decode(PushStatusDTO.self, forKey: .status)) ?? PushStatusDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct SettingsLiveActivityGrantResultDTO: Codable, Sendable, Equatable {
    public let synced: Bool
    public let cleared: Bool
    public let tokenKind: String
    public let activityId: String
    public let tokenPreview: String
    public let expiresAt: String
    public let liveActivityGrantActive: Bool
    public let state: SettingsPushStateDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case synced, cleared, state, demo
        case tokenKind = "token_kind"
        case activityId = "activity_id"
        case tokenPreview = "token_preview"
        case expiresAt = "expires_at"
        case liveActivityGrantActive = "live_activity_grant_active"
    }

    public init(
        synced: Bool = false,
        cleared: Bool = false,
        tokenKind: String = "",
        activityId: String = "",
        tokenPreview: String = "",
        expiresAt: String = "",
        liveActivityGrantActive: Bool = false,
        state: SettingsPushStateDTO = SettingsPushStateDTO(),
        demo: Bool = false
    ) {
        self.synced = synced
        self.cleared = cleared
        self.tokenKind = tokenKind
        self.activityId = activityId
        self.tokenPreview = tokenPreview
        self.expiresAt = expiresAt
        self.liveActivityGrantActive = liveActivityGrantActive
        self.state = state
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.synced = (try? c.decode(Bool.self, forKey: .synced)) ?? false
        self.cleared = (try? c.decode(Bool.self, forKey: .cleared)) ?? false
        self.tokenKind = (try? c.decode(String.self, forKey: .tokenKind)) ?? ""
        self.activityId = (try? c.decode(String.self, forKey: .activityId)) ?? ""
        self.tokenPreview = (try? c.decode(String.self, forKey: .tokenPreview)) ?? ""
        self.expiresAt = (try? c.decode(String.self, forKey: .expiresAt)) ?? ""
        self.liveActivityGrantActive = (try? c.decode(Bool.self, forKey: .liveActivityGrantActive)) ?? false
        self.state = (try? c.decode(SettingsPushStateDTO.self, forKey: .state)) ?? SettingsPushStateDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - 7. Companion Read-Only Status DTOs (settings.companion.status)

public struct CompanionEntitlementQuotasDTO: Codable, Sendable, Equatable {
    public let syncStorageBytes: Int64
    public let maxDevices: Int
    public let maxGardens: Int
    public let snapshotRetentionDays: Int

    enum CodingKeys: String, CodingKey {
        case syncStorageBytes = "sync_storage_bytes"
        case maxDevices = "max_devices"
        case maxGardens = "max_gardens"
        case snapshotRetentionDays = "snapshot_retention_days"
    }

    public init(syncStorageBytes: Int64 = 0, maxDevices: Int = 0, maxGardens: Int = 0, snapshotRetentionDays: Int = 0) {
        self.syncStorageBytes = syncStorageBytes
        self.maxDevices = maxDevices
        self.maxGardens = maxGardens
        self.snapshotRetentionDays = snapshotRetentionDays
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.syncStorageBytes = (try? c.decode(Int64.self, forKey: .syncStorageBytes)) ?? 0
        self.maxDevices = (try? c.decode(Int.self, forKey: .maxDevices)) ?? 0
        self.maxGardens = (try? c.decode(Int.self, forKey: .maxGardens)) ?? 0
        self.snapshotRetentionDays = (try? c.decode(Int.self, forKey: .snapshotRetentionDays)) ?? 0
    }
}

public struct CompanionReadOnlySummaryDTO: Codable, Sendable, Equatable {
    public let available: Bool
    public let mode: String
    public let endpointUrl: String
    public let deviceName: String
    public let configured: Bool
    public let authenticated: Bool
    public let vaultUnlocked: Bool
    public let syncEnabled: Bool
    public let relayEnabled: Bool
    public let airGapped: Bool
    public let airGappedByEnv: Bool
    public let plan: String
    public let entitlementState: String
    public let localFeaturesFree: Bool
    public let features: [String]
    public let quotas: CompanionEntitlementQuotasDTO
    public let expiresAt: String?
    public let graceUntil: String?
    public let lastSyncedAt: String?
    public let lastServerSeq: Int64
    public let lastHeadCommitId: String
    public let lastSyncError: String
    public let openConflictCount: Int
    public let cloudSnapshotCount: Int
    public let totalSnapshotCount: Int
    public let latestSnapshotAt: String?
    public let gardenCount: Int
    public let hostRelayUrl: String
    public let hostRelayHost: String
    public let hostRelayConnected: Bool
    public let hostRelayKeyPinned: Bool
    public let hostRelaySpkiPinCount: Int
    public let lanAddresses: [String]
    public let tailscaleAddresses: [String]
    public let fetchedAt: String

    enum CodingKeys: String, CodingKey {
        case available, mode, configured, authenticated, plan, features, quotas
        case endpointUrl = "endpoint_url"
        case deviceName = "device_name"
        case vaultUnlocked = "vault_unlocked"
        case syncEnabled = "sync_enabled"
        case relayEnabled = "relay_enabled"
        case airGapped = "air_gapped"
        case airGappedByEnv = "air_gapped_by_env"
        case entitlementState = "entitlement_state"
        case localFeaturesFree = "local_features_free"
        case expiresAt = "expires_at"
        case graceUntil = "grace_until"
        case lastSyncedAt = "last_synced_at"
        case lastServerSeq = "last_server_seq"
        case lastHeadCommitId = "last_head_commit_id"
        case lastSyncError = "last_sync_error"
        case openConflictCount = "open_conflict_count"
        case cloudSnapshotCount = "cloud_snapshot_count"
        case totalSnapshotCount = "total_snapshot_count"
        case latestSnapshotAt = "latest_snapshot_at"
        case gardenCount = "garden_count"
        case hostRelayUrl = "host_relay_url"
        case hostRelayHost = "host_relay_host"
        case hostRelayConnected = "host_relay_connected"
        case hostRelayKeyPinned = "host_relay_key_pinned"
        case hostRelaySpkiPinCount = "host_relay_spki_pin_count"
        case lanAddresses = "lan_addresses"
        case tailscaleAddresses = "tailscale_addresses"
        case fetchedAt = "fetched_at"
    }

    public init(
        available: Bool = false,
        mode: String = "local_only",
        endpointUrl: String = "",
        deviceName: String = "",
        configured: Bool = false,
        authenticated: Bool = false,
        vaultUnlocked: Bool = false,
        syncEnabled: Bool = false,
        relayEnabled: Bool = false,
        airGapped: Bool = false,
        airGappedByEnv: Bool = false,
        plan: String = "free",
        entitlementState: String = "free",
        localFeaturesFree: Bool = true,
        features: [String] = [],
        quotas: CompanionEntitlementQuotasDTO = CompanionEntitlementQuotasDTO(),
        expiresAt: String? = nil,
        graceUntil: String? = nil,
        lastSyncedAt: String? = nil,
        lastServerSeq: Int64 = 0,
        lastHeadCommitId: String = "",
        lastSyncError: String = "",
        openConflictCount: Int = 0,
        cloudSnapshotCount: Int = 0,
        totalSnapshotCount: Int = 0,
        latestSnapshotAt: String? = nil,
        gardenCount: Int = 0,
        hostRelayUrl: String = "",
        hostRelayHost: String = "",
        hostRelayConnected: Bool = false,
        hostRelayKeyPinned: Bool = false,
        hostRelaySpkiPinCount: Int = 0,
        lanAddresses: [String] = [],
        tailscaleAddresses: [String] = [],
        fetchedAt: String = ""
    ) {
        self.available = available
        self.mode = mode
        self.endpointUrl = endpointUrl
        self.deviceName = deviceName
        self.configured = configured
        self.authenticated = authenticated
        self.vaultUnlocked = vaultUnlocked
        self.syncEnabled = syncEnabled
        self.relayEnabled = relayEnabled
        self.airGapped = airGapped
        self.airGappedByEnv = airGappedByEnv
        self.plan = plan
        self.entitlementState = entitlementState
        self.localFeaturesFree = localFeaturesFree
        self.features = features
        self.quotas = quotas
        self.expiresAt = expiresAt
        self.graceUntil = graceUntil
        self.lastSyncedAt = lastSyncedAt
        self.lastServerSeq = lastServerSeq
        self.lastHeadCommitId = lastHeadCommitId
        self.lastSyncError = lastSyncError
        self.openConflictCount = openConflictCount
        self.cloudSnapshotCount = cloudSnapshotCount
        self.totalSnapshotCount = totalSnapshotCount
        self.latestSnapshotAt = latestSnapshotAt
        self.gardenCount = gardenCount
        self.hostRelayUrl = hostRelayUrl
        self.hostRelayHost = hostRelayHost
        self.hostRelayConnected = hostRelayConnected
        self.hostRelayKeyPinned = hostRelayKeyPinned
        self.hostRelaySpkiPinCount = hostRelaySpkiPinCount
        self.lanAddresses = lanAddresses
        self.tailscaleAddresses = tailscaleAddresses
        self.fetchedAt = fetchedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? "local_only"
        self.endpointUrl = (try? c.decode(String.self, forKey: .endpointUrl)) ?? ""
        self.deviceName = (try? c.decode(String.self, forKey: .deviceName)) ?? ""
        self.configured = (try? c.decode(Bool.self, forKey: .configured)) ?? false
        self.authenticated = (try? c.decode(Bool.self, forKey: .authenticated)) ?? false
        self.vaultUnlocked = (try? c.decode(Bool.self, forKey: .vaultUnlocked)) ?? false
        self.syncEnabled = (try? c.decode(Bool.self, forKey: .syncEnabled)) ?? false
        self.relayEnabled = (try? c.decode(Bool.self, forKey: .relayEnabled)) ?? false
        self.airGapped = (try? c.decode(Bool.self, forKey: .airGapped)) ?? false
        self.airGappedByEnv = (try? c.decode(Bool.self, forKey: .airGappedByEnv)) ?? false
        self.plan = (try? c.decode(String.self, forKey: .plan)) ?? "free"
        self.entitlementState = (try? c.decode(String.self, forKey: .entitlementState)) ?? "free"
        self.localFeaturesFree = (try? c.decode(Bool.self, forKey: .localFeaturesFree)) ?? true
        self.features = (try? c.decode([String].self, forKey: .features)) ?? []
        self.quotas = (try? c.decode(CompanionEntitlementQuotasDTO.self, forKey: .quotas)) ?? CompanionEntitlementQuotasDTO()
        self.expiresAt = try? c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.graceUntil = try? c.decodeIfPresent(String.self, forKey: .graceUntil)
        self.lastSyncedAt = try? c.decodeIfPresent(String.self, forKey: .lastSyncedAt)
        self.lastServerSeq = (try? c.decode(Int64.self, forKey: .lastServerSeq)) ?? 0
        self.lastHeadCommitId = (try? c.decode(String.self, forKey: .lastHeadCommitId)) ?? ""
        self.lastSyncError = (try? c.decode(String.self, forKey: .lastSyncError)) ?? ""
        self.openConflictCount = (try? c.decode(Int.self, forKey: .openConflictCount)) ?? 0
        self.cloudSnapshotCount = (try? c.decode(Int.self, forKey: .cloudSnapshotCount)) ?? 0
        self.totalSnapshotCount = (try? c.decode(Int.self, forKey: .totalSnapshotCount)) ?? 0
        self.latestSnapshotAt = try? c.decodeIfPresent(String.self, forKey: .latestSnapshotAt)
        self.gardenCount = (try? c.decode(Int.self, forKey: .gardenCount)) ?? 0
        self.hostRelayUrl = (try? c.decode(String.self, forKey: .hostRelayUrl)) ?? ""
        self.hostRelayHost = (try? c.decode(String.self, forKey: .hostRelayHost)) ?? ""
        self.hostRelayConnected = (try? c.decode(Bool.self, forKey: .hostRelayConnected)) ?? false
        self.hostRelayKeyPinned = (try? c.decode(Bool.self, forKey: .hostRelayKeyPinned)) ?? false
        self.hostRelaySpkiPinCount = (try? c.decode(Int.self, forKey: .hostRelaySpkiPinCount)) ?? 0
        self.lanAddresses = (try? c.decode([String].self, forKey: .lanAddresses)) ?? []
        self.tailscaleAddresses = (try? c.decode([String].self, forKey: .tailscaleAddresses)) ?? []
        self.fetchedAt = (try? c.decode(String.self, forKey: .fetchedAt)) ?? ""
    }
}

public struct SettingsCompanionStatusDTO: Codable, Sendable, Equatable {
    public let hasActiveHost: Bool
    public let hostId: String
    public let hostName: String
    public let hostMode: String
    public let phase: String
    public let online: Bool
    public let preferredRoute: String
    public let routeDiagnostics: RouteDiagnosticsDTO
    public let companion: CompanionReadOnlySummaryDTO?
    public let unavailableReason: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case phase, online, companion, demo
        case hasActiveHost = "has_active_host"
        case hostId = "host_id"
        case hostName = "host_name"
        case hostMode = "host_mode"
        case preferredRoute = "preferred_route"
        case routeDiagnostics = "route_diagnostics"
        case unavailableReason = "unavailable_reason"
    }

    public init(
        hasActiveHost: Bool = false,
        hostId: String = "",
        hostName: String = "",
        hostMode: String = "",
        phase: String = "disconnected",
        online: Bool = true,
        preferredRoute: String = RoutePreference.auto,
        routeDiagnostics: RouteDiagnosticsDTO = RouteDiagnosticsDTO(),
        companion: CompanionReadOnlySummaryDTO? = nil,
        unavailableReason: String = "",
        demo: Bool = false
    ) {
        self.hasActiveHost = hasActiveHost
        self.hostId = hostId
        self.hostName = hostName
        self.hostMode = hostMode
        self.phase = phase
        self.online = online
        self.preferredRoute = preferredRoute
        self.routeDiagnostics = routeDiagnostics
        self.companion = companion
        self.unavailableReason = unavailableReason
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hasActiveHost = (try? c.decode(Bool.self, forKey: .hasActiveHost)) ?? false
        self.hostId = (try? c.decode(String.self, forKey: .hostId)) ?? ""
        self.hostName = (try? c.decode(String.self, forKey: .hostName)) ?? ""
        self.hostMode = (try? c.decode(String.self, forKey: .hostMode)) ?? ""
        self.phase = (try? c.decode(String.self, forKey: .phase)) ?? "disconnected"
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? true
        self.preferredRoute = (try? c.decode(String.self, forKey: .preferredRoute)) ?? RoutePreference.auto
        self.routeDiagnostics = (try? c.decode(RouteDiagnosticsDTO.self, forKey: .routeDiagnostics)) ?? RouteDiagnosticsDTO()
        self.companion = try? c.decodeIfPresent(CompanionReadOnlySummaryDTO.self, forKey: .companion)
        self.unavailableReason = (try? c.decode(String.self, forKey: .unavailableReason)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - 8. App Updater Snapshot DTOs (updater.*)

public struct UpdaterReleaseDTO: Codable, Sendable, Equatable {
    public let version: String
    public let tagName: String
    public let htmlUrl: String
    public let notes: String

    enum CodingKeys: String, CodingKey {
        case version, notes
        case tagName = "tag_name"
        case htmlUrl = "html_url"
    }

    public init(version: String = "", tagName: String = "", htmlUrl: String = "", notes: String = "") {
        self.version = version
        self.tagName = tagName
        self.htmlUrl = htmlUrl
        self.notes = notes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.version = (try? c.decode(String.self, forKey: .version)) ?? ""
        self.tagName = (try? c.decode(String.self, forKey: .tagName)) ?? ""
        self.htmlUrl = (try? c.decode(String.self, forKey: .htmlUrl)) ?? ""
        self.notes = (try? c.decode(String.self, forKey: .notes)) ?? ""
    }
}

public struct UpdaterProgressDTO: Codable, Sendable, Equatable {
    public let downloadedBytes: Int64
    public let totalBytes: Int64

    enum CodingKeys: String, CodingKey {
        case downloadedBytes = "downloaded_bytes"
        case totalBytes = "total_bytes"
    }

    public var fraction: Double? {
        guard totalBytes > 0 else { return nil }
        return min(max(Double(downloadedBytes) / Double(totalBytes), 0), 1)
    }

    public init(downloadedBytes: Int64 = 0, totalBytes: Int64 = 0) {
        self.downloadedBytes = downloadedBytes
        self.totalBytes = totalBytes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.downloadedBytes = (try? c.decode(Int64.self, forKey: .downloadedBytes)) ?? 0
        self.totalBytes = (try? c.decode(Int64.self, forKey: .totalBytes)) ?? 0
    }
}

public struct UpdaterSnapshotDTO: Codable, Sendable, Equatable {
    public let phase: String
    public let currentVersion: String
    public let release: UpdaterReleaseDTO?
    public let progress: UpdaterProgressDTO
    public let errorCode: String
    public let errorMessage: String
    public let canSelfInstall: Bool

    enum CodingKeys: String, CodingKey {
        case phase, release, progress
        case currentVersion = "current_version"
        case errorCode = "error_code"
        case errorMessage = "error_message"
        case canSelfInstall = "can_self_install"
    }

    public init(
        phase: String = "idle",
        currentVersion: String = "0.1.0",
        release: UpdaterReleaseDTO? = nil,
        progress: UpdaterProgressDTO = UpdaterProgressDTO(),
        errorCode: String = "",
        errorMessage: String = "",
        canSelfInstall: Bool = false
    ) {
        self.phase = phase
        self.currentVersion = currentVersion
        self.release = release
        self.progress = progress
        self.errorCode = errorCode
        self.errorMessage = errorMessage
        self.canSelfInstall = canSelfInstall
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.phase = (try? c.decode(String.self, forKey: .phase)) ?? "idle"
        self.currentVersion = (try? c.decode(String.self, forKey: .currentVersion)) ?? "0.1.0"
        self.release = try? c.decodeIfPresent(UpdaterReleaseDTO.self, forKey: .release)
        self.progress = (try? c.decode(UpdaterProgressDTO.self, forKey: .progress)) ?? UpdaterProgressDTO()
        self.errorCode = (try? c.decode(String.self, forKey: .errorCode)) ?? ""
        self.errorMessage = (try? c.decode(String.self, forKey: .errorMessage)) ?? ""
        self.canSelfInstall = (try? c.decode(Bool.self, forKey: .canSelfInstall)) ?? false
    }
}

// MARK: - 9. Instant Replay DTOs (replay.project)

public struct ReplayEventDTO: Codable, Sendable, Equatable {
    public let ms: Int
    public let kind: String
    public let ref: Int

    public init(ms: Int, kind: String, ref: Int = 0) {
        self.ms = ms
        self.kind = kind
        self.ref = ref
    }
}

public struct ReplayInputDTO: Codable, Sendable, Equatable {
    public let events: [ReplayEventDTO]
    public let expected: Int

    public init(events: [ReplayEventDTO], expected: Int = 1) {
        self.events = events
        self.expected = expected
    }
}

public struct ReplayRunDTO: Codable, Sendable, Equatable {
    public let source: String
    public let version: String
    public let executed: Int64
    public let counts: [Int]

    public init(source: String = "", version: String = "", executed: Int64 = 0, counts: [Int] = []) {
        self.source = source
        self.version = version
        self.executed = executed
        self.counts = counts
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.source = (try? c.decode(String.self, forKey: .source)) ?? ""
        self.version = (try? c.decode(String.self, forKey: .version)) ?? ""
        self.executed = (try? c.decode(Int64.self, forKey: .executed)) ?? 0
        self.counts = (try? c.decode([Int].self, forKey: .counts)) ?? []
    }
}
