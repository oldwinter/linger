import Foundation

// MARK: - Personal Pulse v2 CoreBridge DTOs (aligned with mobile/corebridge/personal_pulse_actions.go)

public struct PersonalIdeaEvidenceItemDTO: Codable, Sendable, Equatable {
    public let label: String
    public let kind: String
    public let ref: String
    public let date: String

    enum CodingKeys: String, CodingKey {
        case label
        case kind
        case ref
        case date
    }

    public init(label: String = "", kind: String = "", ref: String = "", date: String = "") {
        self.label = label
        self.kind = kind
        self.ref = ref
        self.date = date
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? ""
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        self.ref = (try? c.decodeIfPresent(String.self, forKey: .ref)) ?? ""
        self.date = (try? c.decodeIfPresent(String.self, forKey: .date)) ?? ""
    }
}

public struct PersonalMomentProofDTO: Codable, Sendable, Equatable {
    public let label: String
    public let status: String
    public let digest: String
    public let detail: String

    enum CodingKeys: String, CodingKey {
        case label
        case status
        case digest
        case detail
    }

    public init(label: String = "", status: String = "", digest: String = "", detail: String = "") {
        self.label = label
        self.status = status
        self.digest = digest
        self.detail = detail
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? ""
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? ""
        self.digest = (try? c.decodeIfPresent(String.self, forKey: .digest)) ?? ""
        self.detail = (try? c.decodeIfPresent(String.self, forKey: .detail)) ?? ""
    }
}

public struct PersonalMomentRecommendedActionDTO: Codable, Sendable, Equatable {
    public let label: String
    public let actionKind: String
    public let routePath: String
    public let runPrompt: String

    enum CodingKeys: String, CodingKey {
        case label
        case actionKind = "action_kind"
        case routePath = "route_path"
        case runPrompt = "run_prompt"
    }

    public init(label: String = "", actionKind: String = "", routePath: String = "", runPrompt: String = "") {
        self.label = label
        self.actionKind = actionKind
        self.routePath = routePath
        self.runPrompt = runPrompt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? ""
        self.actionKind = (try? c.decodeIfPresent(String.self, forKey: .actionKind)) ?? ""
        self.routePath = (try? c.decodeIfPresent(String.self, forKey: .routePath)) ?? ""
        self.runPrompt = (try? c.decodeIfPresent(String.self, forKey: .runPrompt)) ?? ""
    }
}

public struct PersonalMomentItemDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public let key: String
    public let category: String
    public let kind: String
    public let title: String
    public let summary: String
    public let timestamp: String
    public let sourceLabel: String
    public let sourceRef: String
    public let routePath: String
    public let proof: PersonalMomentProofDTO?
    public let feedbackAction: String
    public let feedbackRuleId: String
    public let isNew: Bool
    public let snoozedUntil: String
    public let muted: Bool
    public let priorityScore: Int
    public let goalId: String
    public let evidenceRefs: [PersonalIdeaEvidenceItemDTO]
    public let recommendedAction: PersonalMomentRecommendedActionDTO?
    public let topicSignature: String

    enum CodingKeys: String, CodingKey {
        case key
        case category
        case kind
        case title
        case summary
        case timestamp
        case sourceLabel = "source_label"
        case sourceRef = "source_ref"
        case routePath = "route_path"
        case proof
        case feedbackAction = "feedback_action"
        case feedbackRuleId = "feedback_rule_id"
        case isNew = "is_new"
        case snoozedUntil = "snoozed_until"
        case muted
        case priorityScore = "priority_score"
        case goalId = "goal_id"
        case evidenceRefs = "evidence_refs"
        case recommendedAction = "recommended_action"
        case topicSignature = "topic_signature"
    }

    public init(
        key: String = "",
        category: String = "",
        kind: String = "",
        title: String = "",
        summary: String = "",
        timestamp: String = "",
        sourceLabel: String = "",
        sourceRef: String = "",
        routePath: String = "",
        proof: PersonalMomentProofDTO? = nil,
        feedbackAction: String = "",
        feedbackRuleId: String = "",
        isNew: Bool = false,
        snoozedUntil: String = "",
        muted: Bool = false,
        priorityScore: Int = 0,
        goalId: String = "",
        evidenceRefs: [PersonalIdeaEvidenceItemDTO] = [],
        recommendedAction: PersonalMomentRecommendedActionDTO? = nil,
        topicSignature: String = ""
    ) {
        self.key = key
        self.category = category
        self.kind = kind
        self.title = title
        self.summary = summary
        self.timestamp = timestamp
        self.sourceLabel = sourceLabel
        self.sourceRef = sourceRef
        self.routePath = routePath
        self.proof = proof
        self.feedbackAction = feedbackAction
        self.feedbackRuleId = feedbackRuleId
        self.isNew = isNew
        self.snoozedUntil = snoozedUntil
        self.muted = muted
        self.priorityScore = priorityScore
        self.goalId = goalId
        self.evidenceRefs = evidenceRefs
        self.recommendedAction = recommendedAction
        self.topicSignature = topicSignature
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = (try? c.decodeIfPresent(String.self, forKey: .key)) ?? ""
        self.category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? ""
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.summary = (try? c.decodeIfPresent(String.self, forKey: .summary)) ?? ""
        self.timestamp = (try? c.decodeIfPresent(String.self, forKey: .timestamp)) ?? ""
        self.sourceLabel = (try? c.decodeIfPresent(String.self, forKey: .sourceLabel)) ?? ""
        self.sourceRef = (try? c.decodeIfPresent(String.self, forKey: .sourceRef)) ?? ""
        self.routePath = (try? c.decodeIfPresent(String.self, forKey: .routePath)) ?? ""
        self.proof = try? c.decodeIfPresent(PersonalMomentProofDTO.self, forKey: .proof)
        self.feedbackAction = (try? c.decodeIfPresent(String.self, forKey: .feedbackAction)) ?? ""
        self.feedbackRuleId = (try? c.decodeIfPresent(String.self, forKey: .feedbackRuleId)) ?? ""
        self.isNew = (try? c.decodeIfPresent(Bool.self, forKey: .isNew)) ?? false
        self.snoozedUntil = (try? c.decodeIfPresent(String.self, forKey: .snoozedUntil)) ?? ""
        self.muted = (try? c.decodeIfPresent(Bool.self, forKey: .muted)) ?? false
        self.priorityScore = (try? c.decodeIfPresent(Int.self, forKey: .priorityScore)) ?? 0
        self.goalId = (try? c.decodeIfPresent(String.self, forKey: .goalId)) ?? ""
        self.evidenceRefs = (try? c.decodeIfPresent([PersonalIdeaEvidenceItemDTO].self, forKey: .evidenceRefs)) ?? []
        self.recommendedAction = try? c.decodeIfPresent(PersonalMomentRecommendedActionDTO.self, forKey: .recommendedAction)
        self.topicSignature = (try? c.decodeIfPresent(String.self, forKey: .topicSignature)) ?? ""
    }
}

public struct PersonalMomentsFocusPriorityDTO: Codable, Sendable, Equatable {
    public let rank: Int
    public let kind: String
    public let title: String
    public let subtitle: String
    public let statusLabel: String
    public let routePath: String

    enum CodingKeys: String, CodingKey {
        case rank
        case kind
        case title
        case subtitle
        case statusLabel = "status_label"
        case routePath = "route_path"
    }

    public init(
        rank: Int = 1,
        kind: String = "",
        title: String = "",
        subtitle: String = "",
        statusLabel: String = "",
        routePath: String = ""
    ) {
        self.rank = rank
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.statusLabel = statusLabel
        self.routePath = routePath
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.rank = (try? c.decodeIfPresent(Int.self, forKey: .rank)) ?? 1
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.subtitle = (try? c.decodeIfPresent(String.self, forKey: .subtitle)) ?? ""
        self.statusLabel = (try? c.decodeIfPresent(String.self, forKey: .statusLabel)) ?? ""
        self.routePath = (try? c.decodeIfPresent(String.self, forKey: .routePath)) ?? ""
    }
}

public struct PersonalMomentsDreamingRuleDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
    public let status: String
    public let source: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case text
        case status
        case source
        case createdAt = "created_at"
    }

    public init(id: String = "", text: String = "", status: String = "", source: String = "", createdAt: String = "") {
        self.id = id
        self.text = text
        self.status = status
        self.source = source
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? ""
        self.source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct PersonalMomentsMetricsDTO: Codable, Sendable, Equatable {
    public let activeGoals: Int
    public let lockedContracts: Int
    public let verifiedCheckpoints: Int
    public let freshIdeas: Int
    public let completedWorkItems: Int
    public let activeProactiveRules: Int

    enum CodingKeys: String, CodingKey {
        case activeGoals = "active_goals"
        case lockedContracts = "locked_contracts"
        case verifiedCheckpoints = "verified_checkpoints"
        case freshIdeas = "fresh_ideas"
        case completedWorkItems = "completed_work_items"
        case activeProactiveRules = "active_proactive_rules"
    }

    public init(
        activeGoals: Int = 0,
        lockedContracts: Int = 0,
        verifiedCheckpoints: Int = 0,
        freshIdeas: Int = 0,
        completedWorkItems: Int = 0,
        activeProactiveRules: Int = 0
    ) {
        self.activeGoals = activeGoals
        self.lockedContracts = lockedContracts
        self.verifiedCheckpoints = verifiedCheckpoints
        self.freshIdeas = freshIdeas
        self.completedWorkItems = completedWorkItems
        self.activeProactiveRules = activeProactiveRules
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.activeGoals = (try? c.decodeIfPresent(Int.self, forKey: .activeGoals)) ?? 0
        self.lockedContracts = (try? c.decodeIfPresent(Int.self, forKey: .lockedContracts)) ?? 0
        self.verifiedCheckpoints = (try? c.decodeIfPresent(Int.self, forKey: .verifiedCheckpoints)) ?? 0
        self.freshIdeas = (try? c.decodeIfPresent(Int.self, forKey: .freshIdeas)) ?? 0
        self.completedWorkItems = (try? c.decodeIfPresent(Int.self, forKey: .completedWorkItems)) ?? 0
        self.activeProactiveRules = (try? c.decodeIfPresent(Int.self, forKey: .activeProactiveRules)) ?? 0
    }
}

public struct PersonalMomentsEditionResponseDTO: Codable, Sendable, Equatable {
    public let editionSlot: String
    public let referenceDay: String
    public let generatedAt: String
    public let headline: String
    public let summaryNarration: String
    public let metrics: PersonalMomentsMetricsDTO
    public let focusPriorities: [PersonalMomentsFocusPriorityDTO]
    public let moments: [PersonalMomentItemDTO]
    public let dreamingRules: [PersonalMomentsDreamingRuleDTO]
    public let lastSeenAt: String
    public let hiddenCount: Int
    public let newCount: Int
    public let cluesCount: Int
    public let locale: String
    public let synthesisMode: String
    public let highlights: [String]
    public let generationSource: String
    public let generating: Bool
    public let modelName: String
    public let curatedCount: Int
    public let overflowMoments: [PersonalMomentItemDTO]

    enum CodingKeys: String, CodingKey {
        case editionSlot = "edition_slot"
        case referenceDay = "reference_day"
        case generatedAt = "generated_at"
        case headline
        case summaryNarration = "summary_narration"
        case metrics
        case focusPriorities = "focus_priorities"
        case moments
        case dreamingRules = "dreaming_rules"
        case lastSeenAt = "last_seen_at"
        case hiddenCount = "hidden_count"
        case newCount = "new_count"
        case cluesCount = "clues_count"
        case locale
        case synthesisMode = "synthesis_mode"
        case highlights
        case generationSource = "generation_source"
        case generating
        case modelName = "model_name"
        case curatedCount = "curated_count"
        case overflowMoments = "overflow_moments"
    }

    public init(
        editionSlot: String = "morning",
        referenceDay: String = "",
        generatedAt: String = "",
        headline: String = "",
        summaryNarration: String = "",
        metrics: PersonalMomentsMetricsDTO = PersonalMomentsMetricsDTO(),
        focusPriorities: [PersonalMomentsFocusPriorityDTO] = [],
        moments: [PersonalMomentItemDTO] = [],
        dreamingRules: [PersonalMomentsDreamingRuleDTO] = [],
        lastSeenAt: String = "",
        hiddenCount: Int = 0,
        newCount: Int = 0,
        cluesCount: Int = 0,
        locale: String = "",
        synthesisMode: String = "",
        highlights: [String] = [],
        generationSource: String = "",
        generating: Bool = false,
        modelName: String = "",
        curatedCount: Int = 0,
        overflowMoments: [PersonalMomentItemDTO] = []
    ) {
        self.editionSlot = editionSlot
        self.referenceDay = referenceDay
        self.generatedAt = generatedAt
        self.headline = headline
        self.summaryNarration = summaryNarration
        self.metrics = metrics
        self.focusPriorities = focusPriorities
        self.moments = moments
        self.dreamingRules = dreamingRules
        self.lastSeenAt = lastSeenAt
        self.hiddenCount = hiddenCount
        self.newCount = newCount
        self.cluesCount = cluesCount
        self.locale = locale
        self.synthesisMode = synthesisMode
        self.highlights = highlights
        self.generationSource = generationSource
        self.generating = generating
        self.modelName = modelName
        self.curatedCount = curatedCount
        self.overflowMoments = overflowMoments
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.editionSlot = (try? c.decodeIfPresent(String.self, forKey: .editionSlot)) ?? "morning"
        self.referenceDay = (try? c.decodeIfPresent(String.self, forKey: .referenceDay)) ?? ""
        self.generatedAt = (try? c.decodeIfPresent(String.self, forKey: .generatedAt)) ?? ""
        self.headline = (try? c.decodeIfPresent(String.self, forKey: .headline)) ?? ""
        self.summaryNarration = (try? c.decodeIfPresent(String.self, forKey: .summaryNarration)) ?? ""
        self.metrics = (try? c.decodeIfPresent(PersonalMomentsMetricsDTO.self, forKey: .metrics)) ?? PersonalMomentsMetricsDTO()
        self.focusPriorities = (try? c.decodeIfPresent([PersonalMomentsFocusPriorityDTO].self, forKey: .focusPriorities)) ?? []
        self.moments = (try? c.decodeIfPresent([PersonalMomentItemDTO].self, forKey: .moments)) ?? []
        self.dreamingRules = (try? c.decodeIfPresent([PersonalMomentsDreamingRuleDTO].self, forKey: .dreamingRules)) ?? []
        self.lastSeenAt = (try? c.decodeIfPresent(String.self, forKey: .lastSeenAt)) ?? ""
        self.hiddenCount = (try? c.decodeIfPresent(Int.self, forKey: .hiddenCount)) ?? 0
        self.newCount = (try? c.decodeIfPresent(Int.self, forKey: .newCount)) ?? 0
        self.cluesCount = (try? c.decodeIfPresent(Int.self, forKey: .cluesCount)) ?? 0
        self.locale = (try? c.decodeIfPresent(String.self, forKey: .locale)) ?? ""
        self.synthesisMode = (try? c.decodeIfPresent(String.self, forKey: .synthesisMode)) ?? ""
        self.highlights = (try? c.decodeIfPresent([String].self, forKey: .highlights)) ?? []
        self.generationSource = (try? c.decodeIfPresent(String.self, forKey: .generationSource)) ?? ""
        self.generating = (try? c.decodeIfPresent(Bool.self, forKey: .generating)) ?? false
        self.modelName = (try? c.decodeIfPresent(String.self, forKey: .modelName)) ?? ""
        self.curatedCount = (try? c.decodeIfPresent(Int.self, forKey: .curatedCount)) ?? 0
        self.overflowMoments = (try? c.decodeIfPresent([PersonalMomentItemDTO].self, forKey: .overflowMoments)) ?? []
    }
}

public struct PersonalMomentFeedbackResponseDTO: Codable, Sendable, Equatable {
    public let momentKey: String
    public let action: String
    public let appliedRuleId: String
    public let appliedRuleText: String
    public let recordedClue: Bool
    public let snoozedUntil: String
    public let muted: Bool
    public let savedToPocketNote: Bool
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case momentKey = "moment_key"
        case action
        case appliedRuleId = "applied_rule_id"
        case appliedRuleText = "applied_rule_text"
        case recordedClue = "recorded_clue"
        case snoozedUntil = "snoozed_until"
        case muted
        case savedToPocketNote = "saved_to_pocket_note"
        case updatedAt = "updated_at"
    }

    public init(
        momentKey: String = "",
        action: String = "",
        appliedRuleId: String = "",
        appliedRuleText: String = "",
        recordedClue: Bool = false,
        snoozedUntil: String = "",
        muted: Bool = false,
        savedToPocketNote: Bool = false,
        updatedAt: String = ""
    ) {
        self.momentKey = momentKey
        self.action = action
        self.appliedRuleId = appliedRuleId
        self.appliedRuleText = appliedRuleText
        self.recordedClue = recordedClue
        self.snoozedUntil = snoozedUntil
        self.muted = muted
        self.savedToPocketNote = savedToPocketNote
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.momentKey = (try? c.decodeIfPresent(String.self, forKey: .momentKey)) ?? ""
        self.action = (try? c.decodeIfPresent(String.self, forKey: .action)) ?? ""
        self.appliedRuleId = (try? c.decodeIfPresent(String.self, forKey: .appliedRuleId)) ?? ""
        self.appliedRuleText = (try? c.decodeIfPresent(String.self, forKey: .appliedRuleText)) ?? ""
        self.recordedClue = (try? c.decodeIfPresent(Bool.self, forKey: .recordedClue)) ?? false
        self.snoozedUntil = (try? c.decodeIfPresent(String.self, forKey: .snoozedUntil)) ?? ""
        self.muted = (try? c.decodeIfPresent(Bool.self, forKey: .muted)) ?? false
        self.savedToPocketNote = (try? c.decodeIfPresent(Bool.self, forKey: .savedToPocketNote)) ?? false
        self.updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct PersonalPulseCurationDTO: Codable, Sendable, Equatable {
    public let focusPrompt: String
    public let mutedTopics: [String]
    public let autoNightlyEnabled: Bool
    public let localMorningHour: Int
    public let timezone: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case focusPrompt = "focus_prompt"
        case mutedTopics = "muted_topics"
        case autoNightlyEnabled = "auto_nightly_enabled"
        case localMorningHour = "local_morning_hour"
        case timezone
        case updatedAt = "updated_at"
    }

    public init(
        focusPrompt: String = "",
        mutedTopics: [String] = [],
        autoNightlyEnabled: Bool = true,
        localMorningHour: Int = 7,
        timezone: String = "UTC",
        updatedAt: String = ""
    ) {
        self.focusPrompt = focusPrompt
        self.mutedTopics = mutedTopics
        self.autoNightlyEnabled = autoNightlyEnabled
        self.localMorningHour = localMorningHour
        self.timezone = timezone
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.focusPrompt = (try? c.decodeIfPresent(String.self, forKey: .focusPrompt)) ?? ""
        self.mutedTopics = (try? c.decodeIfPresent([String].self, forKey: .mutedTopics)) ?? []
        self.autoNightlyEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .autoNightlyEnabled)) ?? true
        self.localMorningHour = (try? c.decodeIfPresent(Int.self, forKey: .localMorningHour)) ?? 7
        self.timezone = (try? c.decodeIfPresent(String.self, forKey: .timezone)) ?? "UTC"
        self.updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct PersonalIdeaDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let tenantId: String
    public let ownerActorId: String
    public let sourceKey: String
    public let originKind: String
    public let status: String
    public let title: String
    public let summary: String
    public let whyNow: String
    public let suggestedFirstStep: String
    public let evidence: [PersonalIdeaEvidenceItemDTO]
    public let tags: [String]
    public let confidence: Int
    public let promotedGoalId: String
    public let lastRunRoomId: String
    public let locale: String
    public let suggestionCategory: String
    public let runPrompt: String
    public let topicSignature: String
    public let createdAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case ownerActorId = "owner_actor_id"
        case sourceKey = "source_key"
        case originKind = "origin_kind"
        case status
        case title
        case summary
        case whyNow = "why_now"
        case suggestedFirstStep = "suggested_first_step"
        case evidence
        case tags
        case confidence
        case promotedGoalId = "promoted_goal_id"
        case lastRunRoomId = "last_run_room_id"
        case locale
        case suggestionCategory = "suggestion_category"
        case runPrompt = "run_prompt"
        case topicSignature = "topic_signature"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        ownerActorId: String = "",
        sourceKey: String = "",
        originKind: String = "manual",
        status: String = "fresh",
        title: String = "",
        summary: String = "",
        whyNow: String = "",
        suggestedFirstStep: String = "",
        evidence: [PersonalIdeaEvidenceItemDTO] = [],
        tags: [String] = [],
        confidence: Int = 0,
        promotedGoalId: String = "",
        lastRunRoomId: String = "",
        locale: String = "",
        suggestionCategory: String = "manual",
        runPrompt: String = "",
        topicSignature: String = "",
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.ownerActorId = ownerActorId
        self.sourceKey = sourceKey
        self.originKind = originKind
        self.status = status
        self.title = title
        self.summary = summary
        self.whyNow = whyNow
        self.suggestedFirstStep = suggestedFirstStep
        self.evidence = evidence
        self.tags = tags
        self.confidence = confidence
        self.promotedGoalId = promotedGoalId
        self.lastRunRoomId = lastRunRoomId
        self.locale = locale
        self.suggestionCategory = suggestionCategory
        self.runPrompt = runPrompt
        self.topicSignature = topicSignature
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decodeIfPresent(String.self, forKey: .tenantId)) ?? ""
        self.ownerActorId = (try? c.decodeIfPresent(String.self, forKey: .ownerActorId)) ?? ""
        self.sourceKey = (try? c.decodeIfPresent(String.self, forKey: .sourceKey)) ?? ""
        self.originKind = (try? c.decodeIfPresent(String.self, forKey: .originKind)) ?? "manual"
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "fresh"
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.summary = (try? c.decodeIfPresent(String.self, forKey: .summary)) ?? ""
        self.whyNow = (try? c.decodeIfPresent(String.self, forKey: .whyNow)) ?? ""
        self.suggestedFirstStep = (try? c.decodeIfPresent(String.self, forKey: .suggestedFirstStep)) ?? ""
        self.evidence = (try? c.decodeIfPresent([PersonalIdeaEvidenceItemDTO].self, forKey: .evidence)) ?? []
        self.tags = (try? c.decodeIfPresent([String].self, forKey: .tags)) ?? []
        self.confidence = (try? c.decodeIfPresent(Int.self, forKey: .confidence)) ?? 0
        self.promotedGoalId = (try? c.decodeIfPresent(String.self, forKey: .promotedGoalId)) ?? ""
        self.lastRunRoomId = (try? c.decodeIfPresent(String.self, forKey: .lastRunRoomId)) ?? ""
        self.locale = (try? c.decodeIfPresent(String.self, forKey: .locale)) ?? ""
        self.suggestionCategory = (try? c.decodeIfPresent(String.self, forKey: .suggestionCategory)) ?? "manual"
        self.runPrompt = (try? c.decodeIfPresent(String.self, forKey: .runPrompt)) ?? ""
        self.topicSignature = (try? c.decodeIfPresent(String.self, forKey: .topicSignature)) ?? ""
        self.createdAt = (try? c.decodeIfPresent(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct PersonalPulseBriefDTO: Codable, Sendable, Equatable {
    public let edition: PersonalMomentsEditionResponseDTO
    public let curation: PersonalPulseCurationDTO?
    public let curationLoaded: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case edition
        case curation
        case curationLoaded = "curation_loaded"
        case demo
    }

    public init(
        edition: PersonalMomentsEditionResponseDTO = PersonalMomentsEditionResponseDTO(),
        curation: PersonalPulseCurationDTO? = nil,
        curationLoaded: Bool = false,
        demo: Bool = false
    ) {
        self.edition = edition
        self.curation = curation
        self.curationLoaded = curationLoaded
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.edition = (try? c.decodeIfPresent(PersonalMomentsEditionResponseDTO.self, forKey: .edition)) ?? PersonalMomentsEditionResponseDTO()
        self.curation = try? c.decodeIfPresent(PersonalPulseCurationDTO.self, forKey: .curation)
        self.curationLoaded = (try? c.decodeIfPresent(Bool.self, forKey: .curationLoaded)) ?? false
        self.demo = (try? c.decodeIfPresent(Bool.self, forKey: .demo)) ?? false
    }
}

public struct PersonalPulseSeenDTO: Codable, Sendable, Equatable {
    public let lastSeenAt: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case lastSeenAt = "last_seen_at"
        case demo
    }

    public init(lastSeenAt: String = "", demo: Bool = false) {
        self.lastSeenAt = lastSeenAt
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lastSeenAt = (try? c.decodeIfPresent(String.self, forKey: .lastSeenAt)) ?? ""
        self.demo = (try? c.decodeIfPresent(Bool.self, forKey: .demo)) ?? false
    }
}

public struct PersonalPulseFeedbackResultDTO: Codable, Sendable, Equatable {
    public let result: PersonalMomentFeedbackResponseDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case result
        case demo
    }

    public init(result: PersonalMomentFeedbackResponseDTO = PersonalMomentFeedbackResponseDTO(), demo: Bool = false) {
        self.result = result
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.result = (try? c.decodeIfPresent(PersonalMomentFeedbackResponseDTO.self, forKey: .result)) ?? PersonalMomentFeedbackResponseDTO()
        self.demo = (try? c.decodeIfPresent(Bool.self, forKey: .demo)) ?? false
    }
}

public struct PersonalPulsePreferencesDTO: Codable, Sendable, Equatable {
    public let curation: PersonalPulseCurationDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case curation
        case demo
    }

    public init(curation: PersonalPulseCurationDTO = PersonalPulseCurationDTO(), demo: Bool = false) {
        self.curation = curation
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.curation = (try? c.decodeIfPresent(PersonalPulseCurationDTO.self, forKey: .curation)) ?? PersonalPulseCurationDTO()
        self.demo = (try? c.decodeIfPresent(Bool.self, forKey: .demo)) ?? false
    }
}

public struct PersonalPulseIdeaResultDTO: Codable, Sendable, Equatable {
    public let idea: PersonalIdeaDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case idea
        case demo
    }

    public init(idea: PersonalIdeaDTO = PersonalIdeaDTO(), demo: Bool = false) {
        self.idea = idea
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.idea = (try? c.decodeIfPresent(PersonalIdeaDTO.self, forKey: .idea)) ?? PersonalIdeaDTO()
        self.demo = (try? c.decodeIfPresent(Bool.self, forKey: .demo)) ?? false
    }
}
