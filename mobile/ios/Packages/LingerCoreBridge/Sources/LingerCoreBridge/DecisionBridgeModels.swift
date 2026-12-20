import Foundation

// MARK: - External Connections (settings.integrations.get for connection_auth cards)

public struct ExternalConnectionDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let provider: String
    public let status: String
    public let identityLabel: String
    public let accountLabel: String
    public let autoReminders: Bool
    public let connectUrl: String?
    public let revision: Int64
    public let statusCheckedAt: String?
    public let statusErrorCode: String?
    public let createdAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, provider, status, revision
        case identityLabel = "identity_label"
        case accountLabel = "account_label"
        case autoReminders = "auto_reminders"
        case connectUrl = "connect_url"
        case statusCheckedAt = "status_checked_at"
        case statusErrorCode = "status_error_code"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public var displayTitle: String {
        let primary = identityLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !primary.isEmpty { return primary }
        let secondary = accountLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !secondary.isEmpty { return secondary }
        return id
    }

    public var formattedProviderTitle: String {
        let providerPretty = provider
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .split(separator: " ")
            .map { $0.prefix(1).uppercased() + $0.dropFirst().lowercased() }
            .joined(separator: " ")
        let ident = identityLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if ident.isEmpty { return providerPretty.isEmpty ? provider : providerPretty }
        return "\(providerPretty.isEmpty ? provider : providerPretty) · \(ident)"
    }

    public init(
        id: String = "",
        provider: String = "",
        status: String = "connected",
        identityLabel: String = "",
        accountLabel: String = "",
        autoReminders: Bool = false,
        connectUrl: String? = nil,
        revision: Int64 = 0,
        statusCheckedAt: String? = nil,
        statusErrorCode: String? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.provider = provider
        self.status = status
        self.identityLabel = identityLabel
        self.accountLabel = accountLabel
        self.autoReminders = autoReminders
        self.connectUrl = connectUrl
        self.revision = revision
        self.statusCheckedAt = statusCheckedAt
        self.statusErrorCode = statusErrorCode
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.provider = (try? c.decode(String.self, forKey: .provider)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.identityLabel = (try? c.decode(String.self, forKey: .identityLabel)) ?? ""
        self.accountLabel = (try? c.decode(String.self, forKey: .accountLabel)) ?? ""
        self.autoReminders = (try? c.decode(Bool.self, forKey: .autoReminders)) ?? false
        self.connectUrl = try? c.decodeIfPresent(String.self, forKey: .connectUrl)
        self.revision = (try? c.decode(Int64.self, forKey: .revision)) ?? 0
        self.statusCheckedAt = try? c.decodeIfPresent(String.self, forKey: .statusCheckedAt)
        self.statusErrorCode = try? c.decodeIfPresent(String.self, forKey: .statusErrorCode)
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct SettingsIntegrationsResponseDTO: Codable, Sendable, Equatable {
    public let externalApps: ExternalAppListDTO
    public let connections: [ExternalConnectionDTO]
    public let webSearch: WebSearchBackendListDTO
    public let voicePolicy: VoiceMediaPolicyDTO?
    public let errors: SettingsIntegrationsErrorsDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case externalApps = "external_apps"
        case connections
        case webSearch = "web_search"
        case voicePolicy = "voice_policy"
        case errors
        case demo
    }

    public init(
        externalApps: ExternalAppListDTO = ExternalAppListDTO(),
        connections: [ExternalConnectionDTO] = [],
        webSearch: WebSearchBackendListDTO = WebSearchBackendListDTO(),
        voicePolicy: VoiceMediaPolicyDTO? = nil,
        errors: SettingsIntegrationsErrorsDTO = SettingsIntegrationsErrorsDTO(),
        demo: Bool = false
    ) {
        self.externalApps = externalApps
        self.connections = connections
        self.webSearch = webSearch
        self.voicePolicy = voicePolicy
        self.errors = errors
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.externalApps = (try? c.decode(ExternalAppListDTO.self, forKey: .externalApps)) ?? ExternalAppListDTO()
        self.connections = (try? c.decode([ExternalConnectionDTO].self, forKey: .connections)) ?? []
        self.webSearch = (try? c.decode(WebSearchBackendListDTO.self, forKey: .webSearch)) ?? WebSearchBackendListDTO()
        self.voicePolicy = try? c.decodeIfPresent(VoiceMediaPolicyDTO.self, forKey: .voicePolicy)
        self.errors = (try? c.decode(SettingsIntegrationsErrorsDTO.self, forKey: .errors)) ?? SettingsIntegrationsErrorsDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Mail Canvas DTOs (mail.get / mail.send / mail.decline)

public struct MailCanvasStateDTO: Codable, Sendable, Equatable {
    public let to: String
    public let cc: String
    public let bcc: String
    public let subject: String
    public let body: String
    public let status: String
    public let target: String
    public let sourceDigest: String
    public let canEdit: Bool
    public let messageId: String?
    public let error: String?

    enum CodingKeys: String, CodingKey {
        case to, cc, bcc, subject, body, status, target
        case sourceDigest = "source_digest"
        case canEdit = "can_edit"
        case messageId = "message_id"
        case error
    }

    public var canSendOrDecline: Bool {
        canEdit && status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != "declined"
    }

    public var isSending: Bool {
        status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "sending"
    }

    public var isSentOrFailed: Bool {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "sent" || lower == "failed"
    }

    public init(
        to: String = "",
        cc: String = "",
        bcc: String = "",
        subject: String = "",
        body: String = "",
        status: String = "draft",
        target: String = "",
        sourceDigest: String = "",
        canEdit: Bool = false,
        messageId: String? = nil,
        error: String? = nil
    ) {
        self.to = to
        self.cc = cc
        self.bcc = bcc
        self.subject = subject
        self.body = body
        self.status = status
        self.target = target
        self.sourceDigest = sourceDigest
        self.canEdit = canEdit
        self.messageId = messageId
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.to = (try? c.decode(String.self, forKey: .to)) ?? ""
        self.cc = (try? c.decode(String.self, forKey: .cc)) ?? ""
        self.bcc = (try? c.decode(String.self, forKey: .bcc)) ?? ""
        self.subject = (try? c.decode(String.self, forKey: .subject)) ?? ""
        self.body = (try? c.decode(String.self, forKey: .body)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "draft"
        self.target = (try? c.decode(String.self, forKey: .target)) ?? ""
        self.sourceDigest = (try? c.decode(String.self, forKey: .sourceDigest)) ?? ""
        self.canEdit = (try? c.decode(Bool.self, forKey: .canEdit)) ?? false
        self.messageId = try? c.decodeIfPresent(String.self, forKey: .messageId)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

public struct MailCanvasResultDTO: Codable, Sendable, Equatable {
    public let documentId: String
    public let mail: MailCanvasStateDTO

    enum CodingKeys: String, CodingKey {
        case documentId = "document_id"
        case mail
    }

    public init(documentId: String = "", mail: MailCanvasStateDTO = MailCanvasStateDTO()) {
        self.documentId = documentId
        self.mail = mail
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.documentId = (try? c.decode(String.self, forKey: .documentId)) ?? ""
        self.mail = (try? c.decode(MailCanvasStateDTO.self, forKey: .mail)) ?? MailCanvasStateDTO()
    }
}

// MARK: - Local Jury DTOs (rooms.juryGuard / rooms.juryDebate / rooms.juryVerdict)

public struct JuryVerdictTalliesDTO: Codable, Sendable, Equatable {
    public let support: Int
    public let caution: Int
    public let oppose: Int
    public let abstain: Int

    public init(support: Int = 0, caution: Int = 0, oppose: Int = 0, abstain: Int = 0) {
        self.support = support
        self.caution = caution
        self.oppose = oppose
        self.abstain = abstain
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.support = (try? c.decode(Int.self, forKey: .support)) ?? 0
        self.caution = (try? c.decode(Int.self, forKey: .caution)) ?? 0
        self.oppose = (try? c.decode(Int.self, forKey: .oppose)) ?? 0
        self.abstain = (try? c.decode(Int.self, forKey: .abstain)) ?? 0
    }
}

public struct JuryJurorVerdictDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { personaId.isEmpty ? name : personaId }
    public let personaId: String
    public let name: String
    public let roleLabel: String
    public let modelId: String
    public let provider: String
    public let stance: String
    public let light: String
    public let headline: String
    public let latencyMs: Int

    enum CodingKeys: String, CodingKey {
        case personaId = "persona_id"
        case name
        case roleLabel = "role_label"
        case modelId = "model_id"
        case provider, stance, light, headline
        case latencyMs = "latency_ms"
    }

    public init(
        personaId: String = "",
        name: String = "",
        roleLabel: String = "",
        modelId: String = "",
        provider: String = "local",
        stance: String = "abstain",
        light: String = "neutral",
        headline: String = "",
        latencyMs: Int = 0
    ) {
        self.personaId = personaId
        self.name = name
        self.roleLabel = roleLabel
        self.modelId = modelId
        self.provider = provider
        self.stance = stance
        self.light = light
        self.headline = headline
        self.latencyMs = latencyMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.personaId = (try? c.decode(String.self, forKey: .personaId)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.roleLabel = (try? c.decode(String.self, forKey: .roleLabel)) ?? ""
        self.modelId = (try? c.decode(String.self, forKey: .modelId)) ?? ""
        self.provider = (try? c.decode(String.self, forKey: .provider)) ?? "local"
        self.stance = (try? c.decode(String.self, forKey: .stance)) ?? "abstain"
        self.light = (try? c.decode(String.self, forKey: .light)) ?? "neutral"
        self.headline = (try? c.decode(String.self, forKey: .headline)) ?? ""
        self.latencyMs = (try? c.decode(Int.self, forKey: .latencyMs)) ?? 0
    }
}

public struct JuryDivergencePositionDTO: Codable, Sendable, Equatable {
    public let personaId: String
    public let stance: String

    public init(personaId: String = "", stance: String = "") {
        self.personaId = personaId
        self.stance = stance
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.personaId = (try? c.decode(String.self, forKey: .personaId)) ?? ""
        self.stance = (try? c.decode(String.self, forKey: .stance)) ?? ""
    }
}

public struct JuryDivergenceDTO: Codable, Sendable, Equatable {
    public let topic: String
    public let positions: [JuryDivergencePositionDTO]

    public init(topic: String = "", positions: [JuryDivergencePositionDTO] = []) {
        self.topic = topic
        self.positions = positions
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.topic = (try? c.decode(String.self, forKey: .topic)) ?? ""
        self.positions = (try? c.decode([JuryDivergencePositionDTO].self, forKey: .positions)) ?? []
    }
}

public struct JuryVerdictMemoryGuardDTO: Codable, Sendable, Equatable {
    public let constrained24Gb: Bool
    public let maxActiveDebates: Int
    public let effectiveConcurrency: Int
    public let activeLocalModelId: String?
    public let multiLocalBlocked: Bool
    public let sharedPrefixCacheEnabled: Bool
    public let estimatedKvDeltaMib: Double

    enum CodingKeys: String, CodingKey {
        case constrained24Gb = "constrained_24gb"
        case maxActiveDebates = "max_active_debates"
        case effectiveConcurrency = "effective_concurrency"
        case activeLocalModelId = "active_local_model_id"
        case multiLocalBlocked = "multi_local_blocked"
        case sharedPrefixCacheEnabled = "shared_prefix_cache_enabled"
        case estimatedKvDeltaMib = "estimated_kv_delta_mib"
    }

    public init(
        constrained24Gb: Bool = false,
        maxActiveDebates: Int = 1,
        effectiveConcurrency: Int = 1,
        activeLocalModelId: String? = nil,
        multiLocalBlocked: Bool = false,
        sharedPrefixCacheEnabled: Bool = false,
        estimatedKvDeltaMib: Double = 0
    ) {
        self.constrained24Gb = constrained24Gb
        self.maxActiveDebates = maxActiveDebates
        self.effectiveConcurrency = effectiveConcurrency
        self.activeLocalModelId = activeLocalModelId
        self.multiLocalBlocked = multiLocalBlocked
        self.sharedPrefixCacheEnabled = sharedPrefixCacheEnabled
        self.estimatedKvDeltaMib = estimatedKvDeltaMib
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.constrained24Gb = (try? c.decode(Bool.self, forKey: .constrained24Gb)) ?? false
        self.maxActiveDebates = (try? c.decode(Int.self, forKey: .maxActiveDebates)) ?? 1
        self.effectiveConcurrency = (try? c.decode(Int.self, forKey: .effectiveConcurrency)) ?? 1
        self.activeLocalModelId = try? c.decodeIfPresent(String.self, forKey: .activeLocalModelId)
        self.multiLocalBlocked = (try? c.decode(Bool.self, forKey: .multiLocalBlocked)) ?? false
        self.sharedPrefixCacheEnabled = (try? c.decode(Bool.self, forKey: .sharedPrefixCacheEnabled)) ?? false
        self.estimatedKvDeltaMib = (try? c.decode(Double.self, forKey: .estimatedKvDeltaMib)) ?? 0
    }
}

public struct JuryVerdictCardDTO: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let debateId: String
    public let topic: String
    public let juryMode: String
    public let summary: String
    public let verdictLabel: String
    public let tallies: JuryVerdictTalliesDTO
    public let jurors: [JuryJurorVerdictDTO]
    public let consensus: [String]
    public let divergences: [JuryDivergenceDTO]
    public let recommendedNextSteps: [String]
    public let roundsCompleted: Int
    public let totalTokens: Int
    public let budgetExhausted: Bool
    public let parseMode: String
    public let memoryGuard: JuryVerdictMemoryGuardDTO
    public let detailsCollapsedByDefault: Bool
    public let createdAt: String
    public let airlockRedactedCount: Int?

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case debateId = "debate_id"
        case topic
        case juryMode = "jury_mode"
        case summary
        case verdictLabel = "verdict_label"
        case tallies, jurors, consensus, divergences
        case recommendedNextSteps = "recommended_next_steps"
        case roundsCompleted = "rounds_completed"
        case totalTokens = "total_tokens"
        case budgetExhausted = "budget_exhausted"
        case parseMode = "parse_mode"
        case memoryGuard = "memory_guard"
        case detailsCollapsedByDefault = "details_collapsed_by_default"
        case createdAt = "created_at"
        case airlockRedactedCount = "airlock_redacted_count"
    }

    public init(
        schemaVersion: Int = 1,
        debateId: String = "",
        topic: String = "",
        juryMode: String = "single_local_multi_persona",
        summary: String = "",
        verdictLabel: String = "caution",
        tallies: JuryVerdictTalliesDTO = JuryVerdictTalliesDTO(),
        jurors: [JuryJurorVerdictDTO] = [],
        consensus: [String] = [],
        divergences: [JuryDivergenceDTO] = [],
        recommendedNextSteps: [String] = [],
        roundsCompleted: Int = 0,
        totalTokens: Int = 0,
        budgetExhausted: Bool = false,
        parseMode: String = "",
        memoryGuard: JuryVerdictMemoryGuardDTO = JuryVerdictMemoryGuardDTO(),
        detailsCollapsedByDefault: Bool = true,
        createdAt: String = "",
        airlockRedactedCount: Int? = nil
    ) {
        self.schemaVersion = schemaVersion
        self.debateId = debateId
        self.topic = topic
        self.juryMode = juryMode
        self.summary = summary
        self.verdictLabel = verdictLabel
        self.tallies = tallies
        self.jurors = jurors
        self.consensus = consensus
        self.divergences = divergences
        self.recommendedNextSteps = recommendedNextSteps
        self.roundsCompleted = roundsCompleted
        self.totalTokens = totalTokens
        self.budgetExhausted = budgetExhausted
        self.parseMode = parseMode
        self.memoryGuard = memoryGuard
        self.detailsCollapsedByDefault = detailsCollapsedByDefault
        self.createdAt = createdAt
        self.airlockRedactedCount = airlockRedactedCount
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.schemaVersion = (try? c.decode(Int.self, forKey: .schemaVersion)) ?? 0
        self.debateId = (try? c.decode(String.self, forKey: .debateId)) ?? ""
        self.topic = (try? c.decode(String.self, forKey: .topic)) ?? ""
        self.juryMode = (try? c.decode(String.self, forKey: .juryMode)) ?? "single_local_multi_persona"
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        self.verdictLabel = (try? c.decode(String.self, forKey: .verdictLabel)) ?? "caution"
        self.tallies = (try? c.decode(JuryVerdictTalliesDTO.self, forKey: .tallies)) ?? JuryVerdictTalliesDTO()
        self.jurors = (try? c.decode([JuryJurorVerdictDTO].self, forKey: .jurors)) ?? []
        self.consensus = (try? c.decode([String].self, forKey: .consensus)) ?? []
        self.divergences = (try? c.decode([JuryDivergenceDTO].self, forKey: .divergences)) ?? []
        self.recommendedNextSteps = (try? c.decode([String].self, forKey: .recommendedNextSteps)) ?? []
        self.roundsCompleted = (try? c.decode(Int.self, forKey: .roundsCompleted)) ?? 0
        self.totalTokens = (try? c.decode(Int.self, forKey: .totalTokens)) ?? 0
        self.budgetExhausted = (try? c.decode(Bool.self, forKey: .budgetExhausted)) ?? false
        self.parseMode = (try? c.decode(String.self, forKey: .parseMode)) ?? ""
        self.memoryGuard = (try? c.decode(JuryVerdictMemoryGuardDTO.self, forKey: .memoryGuard)) ?? JuryVerdictMemoryGuardDTO()
        self.detailsCollapsedByDefault = (try? c.decode(Bool.self, forKey: .detailsCollapsedByDefault)) ?? true
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.airlockRedactedCount = try? c.decodeIfPresent(Int.self, forKey: .airlockRedactedCount)
    }
}

public struct JuryMemoryGuardStatusDTO: Codable, Sendable, Equatable {
    public let hostTotalMemoryBytes: Int64
    public let constrained16Gb: Bool
    public let constrained24Gb: Bool
    public let maxActiveDebates: Int
    public let activeDebates: Int
    public let maxConcurrency: Int
    public let heavyModelSingleConcurrency: Bool
    public let defaultMaxTokensPerTurn: Int
    public let defaultMaxTotalTokens: Int
    public let estimatedKvBudgetCeilingMib: Double

    enum CodingKeys: String, CodingKey {
        case hostTotalMemoryBytes = "host_total_memory_bytes"
        case constrained16Gb = "constrained_16gb"
        case constrained24Gb = "constrained_24gb"
        case maxActiveDebates = "max_active_debates"
        case activeDebates = "active_debates"
        case maxConcurrency = "max_concurrency"
        case heavyModelSingleConcurrency = "heavy_model_single_concurrency"
        case defaultMaxTokensPerTurn = "default_max_tokens_per_turn"
        case defaultMaxTotalTokens = "default_max_total_tokens"
        case estimatedKvBudgetCeilingMib = "estimated_kv_budget_ceiling_mib"
    }

    public init(
        hostTotalMemoryBytes: Int64 = 24 * 1024 * 1024 * 1024,
        constrained16Gb: Bool = false,
        constrained24Gb: Bool = true,
        maxActiveDebates: Int = 1,
        activeDebates: Int = 0,
        maxConcurrency: Int = 1,
        heavyModelSingleConcurrency: Bool = false,
        defaultMaxTokensPerTurn: Int = 384,
        defaultMaxTotalTokens: Int = 4096,
        estimatedKvBudgetCeilingMib: Double = 2048
    ) {
        self.hostTotalMemoryBytes = hostTotalMemoryBytes
        self.constrained16Gb = constrained16Gb
        self.constrained24Gb = constrained24Gb
        self.maxActiveDebates = maxActiveDebates
        self.activeDebates = activeDebates
        self.maxConcurrency = maxConcurrency
        self.heavyModelSingleConcurrency = heavyModelSingleConcurrency
        self.defaultMaxTokensPerTurn = defaultMaxTokensPerTurn
        self.defaultMaxTotalTokens = defaultMaxTotalTokens
        self.estimatedKvBudgetCeilingMib = estimatedKvBudgetCeilingMib
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.hostTotalMemoryBytes = (try? c.decode(Int64.self, forKey: .hostTotalMemoryBytes)) ?? 0
        self.constrained16Gb = (try? c.decode(Bool.self, forKey: .constrained16Gb)) ?? false
        self.constrained24Gb = (try? c.decode(Bool.self, forKey: .constrained24Gb)) ?? false
        self.maxActiveDebates = (try? c.decode(Int.self, forKey: .maxActiveDebates)) ?? 1
        self.activeDebates = (try? c.decode(Int.self, forKey: .activeDebates)) ?? 0
        self.maxConcurrency = (try? c.decode(Int.self, forKey: .maxConcurrency)) ?? 2
        self.heavyModelSingleConcurrency = (try? c.decode(Bool.self, forKey: .heavyModelSingleConcurrency)) ?? false
        self.defaultMaxTokensPerTurn = (try? c.decode(Int.self, forKey: .defaultMaxTokensPerTurn)) ?? 384
        self.defaultMaxTotalTokens = (try? c.decode(Int.self, forKey: .defaultMaxTotalTokens)) ?? 4096
        self.estimatedKvBudgetCeilingMib = (try? c.decode(Double.self, forKey: .estimatedKvBudgetCeilingMib)) ?? 0
    }
}

public struct LocalArenaDebateResponseDTO: Codable, Sendable, Equatable {
    public let debateId: String
    public let topic: String
    public let completedRounds: Int
    public let totalTokens: Int
    public let budgetExhausted: Bool
    public let verdictCard: JuryVerdictCardDTO

    enum CodingKeys: String, CodingKey {
        case debateId, topic, completedRounds, totalTokens, budgetExhausted
        case verdictCard = "verdict_card"
    }

    public init(
        debateId: String = "",
        topic: String = "",
        completedRounds: Int = 0,
        totalTokens: Int = 0,
        budgetExhausted: Bool = false,
        verdictCard: JuryVerdictCardDTO = JuryVerdictCardDTO()
    ) {
        self.debateId = debateId
        self.topic = topic
        self.completedRounds = completedRounds
        self.totalTokens = totalTokens
        self.budgetExhausted = budgetExhausted
        self.verdictCard = verdictCard
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.debateId = (try? c.decode(String.self, forKey: .debateId)) ?? ""
        self.topic = (try? c.decode(String.self, forKey: .topic)) ?? ""
        self.completedRounds = (try? c.decode(Int.self, forKey: .completedRounds)) ?? 0
        self.totalTokens = (try? c.decode(Int.self, forKey: .totalTokens)) ?? 0
        self.budgetExhausted = (try? c.decode(Bool.self, forKey: .budgetExhausted)) ?? false
        self.verdictCard = (try? c.decode(JuryVerdictCardDTO.self, forKey: .verdictCard)) ?? JuryVerdictCardDTO()
    }
}
