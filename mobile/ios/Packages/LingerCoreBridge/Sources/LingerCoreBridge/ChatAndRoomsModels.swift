import Foundation

// MARK: - Room Organization DTOs (aligned with mobile/internal/config/room_organization.go)

public struct RoomCustomSectionDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var roomIds: [String]

    enum CodingKeys: String, CodingKey {
        case id, name
        case roomIds = "room_ids"
    }

    public init(id: String = "", name: String = "", roomIds: [String] = []) {
        self.id = id
        self.name = name
        self.roomIds = roomIds
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.roomIds = (try? c.decode([String].self, forKey: .roomIds)) ?? []
    }
}

public struct RoomSidebarOrganizationDTO: Codable, Sendable, Equatable {
    public var sortMode: String
    public var pinnedOrder: [String]
    public var manualOrder: [String]
    public var customSections: [RoomCustomSectionDTO]
    public var collapsedSections: [String: Bool]

    enum CodingKeys: String, CodingKey {
        case sortMode = "sort_mode"
        case pinnedOrder = "pinned_order"
        case manualOrder = "manual_order"
        case customSections = "custom_sections"
        case collapsedSections = "collapsed_sections"
    }

    public init(
        sortMode: String = "default",
        pinnedOrder: [String] = [],
        manualOrder: [String] = [],
        customSections: [RoomCustomSectionDTO] = [],
        collapsedSections: [String: Bool] = [:]
    ) {
        self.sortMode = sortMode
        self.pinnedOrder = pinnedOrder
        self.manualOrder = manualOrder
        self.customSections = customSections
        self.collapsedSections = collapsedSections
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sortMode = (try? c.decode(String.self, forKey: .sortMode)) ?? "default"
        self.pinnedOrder = (try? c.decode([String].self, forKey: .pinnedOrder)) ?? []
        self.manualOrder = (try? c.decode([String].self, forKey: .manualOrder)) ?? []
        self.customSections = (try? c.decode([RoomCustomSectionDTO].self, forKey: .customSections)) ?? []
        self.collapsedSections = (try? c.decode([String: Bool].self, forKey: .collapsedSections)) ?? [:]
    }
}

// MARK: - Chat Messages, Attachments, Reactions & Threads (aligned with mobile/internal/api/types_rooms.go)

public struct MessageAttachmentDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String {
        let ver = documentVersionId.trimmingCharacters(in: .whitespacesAndNewlines)
        let doc = documentId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !ver.isEmpty { return "\(doc):\(ver)" }
        return doc.isEmpty ? filename : doc
    }

    public let documentId: String
    public let documentVersionId: String
    public let filename: String
    public let mediaType: String
    public let sizeBytes: Int64
    public let sha256: String
    public let available: Bool?
    /// Optional local preview file path for synthetic offline demo mode or freshly uploaded local images.
    public let localPreviewPath: String?

    enum CodingKeys: String, CodingKey {
        case documentId = "document_id"
        case documentVersionId = "document_version_id"
        case filename
        case mediaType = "media_type"
        case sizeBytes = "size_bytes"
        case sha256, available
        case localPreviewPath = "local_preview_path"
    }

    public var isImage: Bool {
        let mt = mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if mt.hasPrefix("image/") && mt != "image/svg+xml" {
            return true
        }
        let lower = filename.lowercased()
        return lower.hasSuffix(".png") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg")
            || lower.hasSuffix(".webp") || lower.hasSuffix(".gif") || lower.hasSuffix(".heic")
    }

    /// Relative authenticated endpoint path matching Go TeamHub media download route.
    public var contentPath: String? {
        let doc = documentId.trimmingCharacters(in: .whitespacesAndNewlines)
        let ver = documentVersionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !doc.isEmpty else { return nil }
        if !ver.isEmpty {
            return "/v0/documents/\(doc)/versions/\(ver)/content"
        }
        return "/v0/documents/\(doc)/content"
    }

    public init(
        documentId: String = "",
        documentVersionId: String = "",
        filename: String = "",
        mediaType: String = "application/octet-stream",
        sizeBytes: Int64 = 0,
        sha256: String = "",
        available: Bool? = nil,
        localPreviewPath: String? = nil
    ) {
        self.documentId = documentId
        self.documentVersionId = documentVersionId
        self.filename = filename
        self.mediaType = mediaType
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.available = available
        self.localPreviewPath = localPreviewPath
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.documentId = (try? c.decode(String.self, forKey: .documentId)) ?? ""
        self.documentVersionId = (try? c.decode(String.self, forKey: .documentVersionId)) ?? ""
        self.filename = (try? c.decode(String.self, forKey: .filename)) ?? ""
        self.mediaType = (try? c.decode(String.self, forKey: .mediaType)) ?? "application/octet-stream"
        self.sizeBytes = (try? c.decode(Int64.self, forKey: .sizeBytes)) ?? 0
        self.sha256 = (try? c.decode(String.self, forKey: .sha256)) ?? ""
        self.available = try? c.decodeIfPresent(Bool.self, forKey: .available)
        self.localPreviewPath = try? c.decodeIfPresent(String.self, forKey: .localPreviewPath)
    }
}

public struct MessageSegmentDTO: Codable, Sendable, Equatable, Hashable {
    public let type: String
    public let content: String
    public let html: String?
    public let actor: ActorRefDTO?
    public let targetType: String?
    public let target: String?

    enum CodingKeys: String, CodingKey {
        case type, content, html, actor
        case targetType = "target_type"
        case target
    }

    public init(
        type: String = "text",
        content: String = "",
        html: String? = nil,
        actor: ActorRefDTO? = nil,
        targetType: String? = nil,
        target: String? = nil
    ) {
        self.type = type
        self.content = content
        self.html = html
        self.actor = actor
        self.targetType = targetType
        self.target = target
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.type = (try? c.decode(String.self, forKey: .type)) ?? "text"
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.html = try? c.decodeIfPresent(String.self, forKey: .html)
        self.actor = try? c.decodeIfPresent(ActorRefDTO.self, forKey: .actor)
        self.targetType = try? c.decodeIfPresent(String.self, forKey: .targetType)
        self.target = try? c.decodeIfPresent(String.self, forKey: .target)
    }
}

public struct MessageReactionDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { reactionId }
    public let reactionId: String
    public let actorIds: [String]

    enum CodingKeys: String, CodingKey {
        case reactionId = "reaction_id"
        case actorIds = "actor_ids"
    }

    public var count: Int { actorIds.count }

    public func isReactedBy(_ actorId: String) -> Bool {
        !actorId.isEmpty && actorIds.contains(actorId)
    }

    public init(reactionId: String = "", actorIds: [String] = []) {
        self.reactionId = reactionId
        self.actorIds = actorIds
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.reactionId = (try? c.decode(String.self, forKey: .reactionId)) ?? ""
        self.actorIds = (try? c.decode([String].self, forKey: .actorIds)) ?? []
    }
}

public struct MessageThreadSummaryDTO: Codable, Sendable, Equatable, Hashable {
    public let threadRoomId: String
    public let replyCount: Int64
    public let latestReplyAt: String?

    enum CodingKeys: String, CodingKey {
        case threadRoomId = "thread_room_id"
        case replyCount = "reply_count"
        case latestReplyAt = "latest_reply_at"
    }

    public init(threadRoomId: String = "", replyCount: Int64 = 0, latestReplyAt: String? = nil) {
        self.threadRoomId = threadRoomId
        self.replyCount = replyCount
        self.latestReplyAt = latestReplyAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.threadRoomId = (try? c.decode(String.self, forKey: .threadRoomId)) ?? ""
        self.replyCount = (try? c.decode(Int64.self, forKey: .replyCount)) ?? 0
        self.latestReplyAt = try? c.decodeIfPresent(String.self, forKey: .latestReplyAt)
    }
}

public struct MessageDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let tenantId: String
    public let roomId: String
    public let roomSeq: Int64?
    public let author: ActorRefDTO
    public let messageKind: String
    public var rawMessage: String
    public let segments: [MessageSegmentDTO]
    public let attachments: [MessageAttachmentDTO]
    public var card: DecisionCardDTO?
    public let cardTitle: String?
    public let cardKind: String?
    public let cardContextMessageId: String?
    public var reactions: [MessageReactionDTO]
    public var replyToMessageId: String?
    public var targetComputerId: String
    public let routineName: String?
    public var thread: MessageThreadSummaryDTO?
    public let createdAt: String
    /// Optional client-side thinking/tool trace summary for streaming or recent assistant turns.
    public let thinkingSummary: String?
    /// Optional client-side delivery state for failed-send retry UX.
    public var sendFailed: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case roomId = "room_id"
        case roomSeq = "room_seq"
        case author
        case messageKind = "message_kind"
        case rawMessage = "raw_message"
        case segments, attachments, card
        case cardTitle = "card_title"
        case cardKind = "card_kind"
        case cardContextMessageId = "card_context_message_id"
        case reactions
        case replyToMessageId = "reply_to_message_id"
        case targetComputerId = "target_computer_id"
        case routineName = "routine_name"
        case thread
        case createdAt = "created_at"
        case thinkingSummary = "thinking_summary"
        case sendFailed = "send_failed"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        roomId: String = "",
        roomSeq: Int64? = nil,
        author: ActorRefDTO = ActorRefDTO(),
        messageKind: String = "conversation",
        rawMessage: String = "",
        segments: [MessageSegmentDTO] = [],
        attachments: [MessageAttachmentDTO] = [],
        card: DecisionCardDTO? = nil,
        cardTitle: String? = nil,
        cardKind: String? = nil,
        cardContextMessageId: String? = nil,
        reactions: [MessageReactionDTO] = [],
        replyToMessageId: String? = nil,
        targetComputerId: String = "",
        routineName: String? = nil,
        thread: MessageThreadSummaryDTO? = nil,
        createdAt: String = "",
        thinkingSummary: String? = nil,
        sendFailed: Bool = false
    ) {
        self.id = id
        self.tenantId = tenantId
        self.roomId = roomId
        self.roomSeq = roomSeq
        self.author = author
        self.messageKind = messageKind
        self.rawMessage = rawMessage
        self.segments = segments
        self.attachments = attachments
        self.card = card
        self.cardTitle = cardTitle
        self.cardKind = cardKind
        self.cardContextMessageId = cardContextMessageId
        self.reactions = reactions
        self.replyToMessageId = replyToMessageId
        self.targetComputerId = targetComputerId
        self.routineName = routineName
        self.thread = thread
        self.createdAt = createdAt
        self.thinkingSummary = thinkingSummary
        self.sendFailed = sendFailed
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.roomSeq = try? c.decodeIfPresent(Int64.self, forKey: .roomSeq)
        self.author = (try? c.decode(ActorRefDTO.self, forKey: .author)) ?? ActorRefDTO()
        self.messageKind = (try? c.decode(String.self, forKey: .messageKind)) ?? "conversation"
        self.rawMessage = (try? c.decode(String.self, forKey: .rawMessage)) ?? ""
        self.segments = (try? c.decode([MessageSegmentDTO].self, forKey: .segments)) ?? []
        self.attachments = (try? c.decode([MessageAttachmentDTO].self, forKey: .attachments)) ?? []
        self.card = try? c.decodeIfPresent(DecisionCardDTO.self, forKey: .card)
        self.cardTitle = try? c.decodeIfPresent(String.self, forKey: .cardTitle)
        self.cardKind = try? c.decodeIfPresent(String.self, forKey: .cardKind)
        self.cardContextMessageId = try? c.decodeIfPresent(String.self, forKey: .cardContextMessageId)
        self.reactions = (try? c.decode([MessageReactionDTO].self, forKey: .reactions)) ?? []
        self.replyToMessageId = try? c.decodeIfPresent(String.self, forKey: .replyToMessageId)
        self.targetComputerId = (try? c.decode(String.self, forKey: .targetComputerId)) ?? ""
        self.routineName = try? c.decodeIfPresent(String.self, forKey: .routineName)
        self.thread = try? c.decodeIfPresent(MessageThreadSummaryDTO.self, forKey: .thread)
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.thinkingSummary = try? c.decodeIfPresent(String.self, forKey: .thinkingSummary)
        self.sendFailed = (try? c.decode(Bool.self, forKey: .sendFailed)) ?? false
    }

    public var displayText: String {
        if !rawMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return rawMessage
        }
        return segments
            .filter { $0.type != "html_fragment" && $0.type.lowercased() != "mail_canvas" }
            .map(\.content)
            .joined()
    }

    public var mentionTokens: [String] {
        segments.filter { $0.type == "mention" && !$0.content.isEmpty }.map(\.content)
    }
}

// MARK: - Room Run Status & Running Tasks

public struct RoomRunStatusAgentRefDTO: Codable, Sendable, Equatable {
    public let id: String
    public let displayName: String

    enum CodingKeys: String, CodingKey {
        case id
        case displayName = "display_name"
    }

    public init(id: String = "", displayName: String = "") {
        self.id = id
        self.displayName = displayName
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
    }
}

public enum RunStatusConstants {
    public static let active = "active"
    public static let completed = "completed"
    public static let aborted = "aborted"
}

public enum RunRecoveryOriginConstants {
    public static let autoRestart = "auto_restart"
    public static let manualResume = "manual_resume"
}

public enum RunRecoverySuppressionConstants {
    public static let manualQuit = "manual_quit"
    public static let stale = "stale"
    public static let disabled = "disabled"
    public static let attemptCapReached = "attempt_cap_reached"
    public static let fastCrash = "fast_crash"
}

public struct RoomRunStatusDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { runId }
    public let runId: String
    public let roomId: String
    public let agent: RoomRunStatusAgentRefDTO
    public var status: String
    public let visibilityTitle: String?
    public let eventOrdinal: Int64
    public let replied: Bool
    public let stopReason: String?
    public let createdAt: String
    public let updatedAt: String
    public let finishedAt: String?
    public let failure: AgentRuntimeExecutionFailureDTO?
    public let usage: RoomRunUsageSummaryDTO?
    public let recoveryOrigin: String?
    public let resumedFromRunId: String?
    public var resumeAvailable: Bool?
    public let recoverySuppressionReason: String?
    public let recoveryInterruptedCause: String?
    public let recoveryAttemptNumber: Int?
    public let recoveryMaxAttempts: Int?
    /// Explicit origin message ID when returned by server/corebridge for safe source jump.
    public let sourceMessageId: String?

    enum CodingKeys: String, CodingKey {
        case runId = "run_id"
        case roomId = "room_id"
        case agent, status
        case visibilityTitle = "visibility_title"
        case eventOrdinal = "event_ordinal"
        case replied
        case stopReason = "stop_reason"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case finishedAt = "finished_at"
        case failure, usage
        case recoveryOrigin = "recovery_origin"
        case resumedFromRunId = "resumed_from_run_id"
        case resumeAvailable = "resume_available"
        case recoverySuppressionReason = "recovery_suppression_reason"
        case recoveryInterruptedCause = "recovery_interrupted_cause"
        case recoveryAttemptNumber = "recovery_attempt_number"
        case recoveryMaxAttempts = "recovery_max_attempts"
        case sourceMessageId = "source_message_id"
    }

    public var isActive: Bool {
        status.lowercased() == RunStatusConstants.active
    }

    public var isAutoResumed: Bool {
        recoveryOrigin == RunRecoveryOriginConstants.autoRestart
    }

    public var isManualResumed: Bool {
        recoveryOrigin == RunRecoveryOriginConstants.manualResume
    }

    public var canManualResume: Bool {
        resumeAvailable == true && !isActive
    }

    public var isCapExhausted: Bool {
        recoverySuppressionReason == RunRecoverySuppressionConstants.attemptCapReached
            || recoverySuppressionReason == RunRecoverySuppressionConstants.fastCrash
    }

    public init(
        runId: String = "",
        roomId: String = "",
        agent: RoomRunStatusAgentRefDTO = RoomRunStatusAgentRefDTO(),
        status: String = RunStatusConstants.active,
        visibilityTitle: String? = nil,
        eventOrdinal: Int64 = 0,
        replied: Bool = false,
        stopReason: String? = nil,
        createdAt: String = "",
        updatedAt: String = "",
        finishedAt: String? = nil,
        failure: AgentRuntimeExecutionFailureDTO? = nil,
        usage: RoomRunUsageSummaryDTO? = nil,
        recoveryOrigin: String? = nil,
        resumedFromRunId: String? = nil,
        resumeAvailable: Bool? = nil,
        recoverySuppressionReason: String? = nil,
        recoveryInterruptedCause: String? = nil,
        recoveryAttemptNumber: Int? = nil,
        recoveryMaxAttempts: Int? = nil,
        sourceMessageId: String? = nil
    ) {
        self.runId = runId
        self.roomId = roomId
        self.agent = agent
        self.status = status
        self.visibilityTitle = visibilityTitle
        self.eventOrdinal = eventOrdinal
        self.replied = replied
        self.stopReason = stopReason
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.finishedAt = finishedAt
        self.failure = failure
        self.usage = usage
        self.recoveryOrigin = recoveryOrigin
        self.resumedFromRunId = resumedFromRunId
        self.resumeAvailable = resumeAvailable
        self.recoverySuppressionReason = recoverySuppressionReason
        self.recoveryInterruptedCause = recoveryInterruptedCause
        self.recoveryAttemptNumber = recoveryAttemptNumber
        self.recoveryMaxAttempts = recoveryMaxAttempts
        self.sourceMessageId = sourceMessageId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.runId = (try? c.decode(String.self, forKey: .runId)) ?? ""
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.agent = (try? c.decode(RoomRunStatusAgentRefDTO.self, forKey: .agent)) ?? RoomRunStatusAgentRefDTO()
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.visibilityTitle = try? c.decodeIfPresent(String.self, forKey: .visibilityTitle)
        self.eventOrdinal = (try? c.decode(Int64.self, forKey: .eventOrdinal)) ?? 0
        self.replied = (try? c.decode(Bool.self, forKey: .replied)) ?? false
        self.stopReason = try? c.decodeIfPresent(String.self, forKey: .stopReason)
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
        self.finishedAt = try? c.decodeIfPresent(String.self, forKey: .finishedAt)
        self.failure = try? c.decodeIfPresent(AgentRuntimeExecutionFailureDTO.self, forKey: .failure)
        self.usage = try? c.decodeIfPresent(RoomRunUsageSummaryDTO.self, forKey: .usage)
        self.recoveryOrigin = try? c.decodeIfPresent(String.self, forKey: .recoveryOrigin)
        self.resumedFromRunId = try? c.decodeIfPresent(String.self, forKey: .resumedFromRunId)
        self.resumeAvailable = try? c.decodeIfPresent(Bool.self, forKey: .resumeAvailable)
        self.recoverySuppressionReason = try? c.decodeIfPresent(String.self, forKey: .recoverySuppressionReason)
        self.recoveryInterruptedCause = try? c.decodeIfPresent(String.self, forKey: .recoveryInterruptedCause)
        self.recoveryAttemptNumber = try? c.decodeIfPresent(Int.self, forKey: .recoveryAttemptNumber)
        self.recoveryMaxAttempts = try? c.decodeIfPresent(Int.self, forKey: .recoveryMaxAttempts)
        self.sourceMessageId = try? c.decodeIfPresent(String.self, forKey: .sourceMessageId)
    }
}

public struct TenantRunningTaskDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { taskId }
    public let taskId: String
    public let workItemId: String
    public let originRoomId: String
    public let assigneeAgentId: String
    public let assigneeName: String
    public let assigneeRoomId: String
    public let startedAt: String
    public let latestSummary: String
    public let title: String
    public let status: String
    /// Optional explicit source message ID when directly attached to the task record.
    public let originMessageId: String?

    enum CodingKeys: String, CodingKey {
        case taskId = "task_id"
        case workItemId = "work_item_id"
        case originRoomId = "origin_room_id"
        case assigneeAgentId = "assignee_agent_id"
        case assigneeName = "assignee_name"
        case assigneeRoomId = "assignee_room_id"
        case startedAt = "started_at"
        case latestSummary = "latest_summary"
        case title, status
        case originMessageId = "origin_message_id"
    }

    public var isWaitingForApproval: Bool {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "waiting_for_approval" || lower == "waiting_approval" || lower == "blocked" || lower == "waiting_input"
    }

    public var isRunning: Bool {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "running" || lower == "in_progress" || lower == "working" || lower == "active"
    }

    public init(
        taskId: String = "",
        workItemId: String = "",
        originRoomId: String = "",
        assigneeAgentId: String = "",
        assigneeName: String = "",
        assigneeRoomId: String = "",
        startedAt: String = "",
        latestSummary: String = "",
        title: String = "",
        status: String = "running",
        originMessageId: String? = nil
    ) {
        self.taskId = taskId
        self.workItemId = workItemId
        self.originRoomId = originRoomId
        self.assigneeAgentId = assigneeAgentId
        self.assigneeName = assigneeName
        self.assigneeRoomId = assigneeRoomId
        self.startedAt = startedAt
        self.latestSummary = latestSummary
        self.title = title
        self.status = status
        self.originMessageId = originMessageId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.taskId = (try? c.decode(String.self, forKey: .taskId)) ?? ""
        self.workItemId = (try? c.decode(String.self, forKey: .workItemId)) ?? ""
        self.originRoomId = (try? c.decode(String.self, forKey: .originRoomId)) ?? ""
        self.assigneeAgentId = (try? c.decode(String.self, forKey: .assigneeAgentId)) ?? ""
        self.assigneeName = (try? c.decode(String.self, forKey: .assigneeName)) ?? ""
        self.assigneeRoomId = (try? c.decode(String.self, forKey: .assigneeRoomId)) ?? ""
        self.startedAt = (try? c.decode(String.self, forKey: .startedAt)) ?? ""
        self.latestSummary = (try? c.decode(String.self, forKey: .latestSummary)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "running"
        self.originMessageId = try? c.decodeIfPresent(String.self, forKey: .originMessageId)
    }
}

// MARK: - Room Detail Scope ("room:<id>")

public struct RoomDetailScopeDTO: Codable, Sendable, Equatable {
    public var roomId: String
    public var room: RoomListItemDTO?
    public var messages: [MessageDTO]
    public var hasMore: Bool
    public var draft: String
    public var draftReplyToId: String
    public var draftTargetComputerId: String
    public var retractedMessageIds: [String]
    public var runStatuses: [RoomRunStatusDTO]
    public var runningTasks: [TenantRunningTaskDTO]
    public var actorAvatars: [String: ResolvedAvatarDTO]

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case room, messages
        case hasMore = "has_more"
        case draft
        case draftReplyToId = "draft_reply_to_id"
        case draftTargetComputerId = "draft_target_computer_id"
        case retractedMessageIds = "retracted_message_ids"
        case runStatuses = "run_statuses"
        case runningTasks = "running_tasks"
        case actorAvatars = "actor_avatars"
    }

    public init(
        roomId: String = "",
        room: RoomListItemDTO? = nil,
        messages: [MessageDTO] = [],
        hasMore: Bool = false,
        draft: String = "",
        draftReplyToId: String = "",
        draftTargetComputerId: String = "",
        retractedMessageIds: [String] = [],
        runStatuses: [RoomRunStatusDTO] = [],
        runningTasks: [TenantRunningTaskDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:]
    ) {
        self.roomId = roomId
        self.room = room
        self.messages = messages
        self.hasMore = hasMore
        self.draft = draft
        self.draftReplyToId = draftReplyToId
        self.draftTargetComputerId = draftTargetComputerId
        self.retractedMessageIds = retractedMessageIds
        self.runStatuses = runStatuses
        self.runningTasks = runningTasks
        self.actorAvatars = actorAvatars
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.room = try? c.decodeIfPresent(RoomListItemDTO.self, forKey: .room)
        self.messages = (try? c.decode([MessageDTO].self, forKey: .messages)) ?? []
        self.hasMore = (try? c.decode(Bool.self, forKey: .hasMore)) ?? false
        self.draft = (try? c.decode(String.self, forKey: .draft)) ?? ""
        self.draftReplyToId = (try? c.decode(String.self, forKey: .draftReplyToId)) ?? ""
        self.draftTargetComputerId = (try? c.decode(String.self, forKey: .draftTargetComputerId)) ?? ""
        self.retractedMessageIds = (try? c.decode([String].self, forKey: .retractedMessageIds)) ?? []
        self.runStatuses = (try? c.decode([RoomRunStatusDTO].self, forKey: .runStatuses)) ?? []
        self.runningTasks = (try? c.decode([TenantRunningTaskDTO].self, forKey: .runningTasks)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
    }
}

// MARK: - Paired-Computer Target Disambiguation DTOs (aligned with mobile/corebridge/target_computer_actions.go)

public struct TargetComputerOptionDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { computerId }
    public let computerId: String
    public let displayName: String
    public let shortId: String
    public let disambiguatedLabel: String
    public let hasDuplicateName: Bool
    public let status: String
    public let upgradeRequired: Bool
    public let available: Bool
    public let platform: String

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case displayName = "display_name"
        case shortId = "short_id"
        case disambiguatedLabel = "disambiguated_label"
        case hasDuplicateName = "has_duplicate_name"
        case status
        case upgradeRequired = "upgrade_required"
        case available
        case platform
    }

    public init(
        computerId: String = "",
        displayName: String = "",
        shortId: String = "",
        disambiguatedLabel: String = "",
        hasDuplicateName: Bool = false,
        status: String = "offline",
        upgradeRequired: Bool = false,
        available: Bool = false,
        platform: String = ""
    ) {
        self.computerId = computerId
        self.displayName = displayName
        self.shortId = shortId
        self.disambiguatedLabel = disambiguatedLabel
        self.hasDuplicateName = hasDuplicateName
        self.status = status
        self.upgradeRequired = upgradeRequired
        self.available = available
        self.platform = platform
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.shortId = (try? c.decode(String.self, forKey: .shortId)) ?? ""
        self.disambiguatedLabel = (try? c.decode(String.self, forKey: .disambiguatedLabel)) ?? ""
        self.hasDuplicateName = (try? c.decode(Bool.self, forKey: .hasDuplicateName)) ?? false
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "offline"
        self.upgradeRequired = (try? c.decode(Bool.self, forKey: .upgradeRequired)) ?? false
        self.available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        self.platform = (try? c.decode(String.self, forKey: .platform)) ?? ""
    }
}

public struct TargetComputerListDTO: Codable, Sendable, Equatable {
    public let computers: [TargetComputerOptionDTO]
    public let loaded: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case computers, loaded, demo
    }

    public init(computers: [TargetComputerOptionDTO] = [], loaded: Bool = false, demo: Bool = false) {
        self.computers = computers
        self.loaded = loaded
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computers = (try? c.decode([TargetComputerOptionDTO].self, forKey: .computers)) ?? []
        self.loaded = (try? c.decode(Bool.self, forKey: .loaded)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct TargetComputerRevalidateOutboxDTO: Codable, Sendable, Equatable {
    public let roomId: String
    public let targetComputerId: String
    public let revalidatedCount: Int
    public let drainedCount: Int
    public let computers: [TargetComputerOptionDTO]
    public let loaded: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case targetComputerId = "target_computer_id"
        case revalidatedCount = "revalidated_count"
        case drainedCount = "drained_count"
        case computers, loaded, demo
    }

    public init(
        roomId: String = "",
        targetComputerId: String = "",
        revalidatedCount: Int = 0,
        drainedCount: Int = 0,
        computers: [TargetComputerOptionDTO] = [],
        loaded: Bool = false,
        demo: Bool = false
    ) {
        self.roomId = roomId
        self.targetComputerId = targetComputerId
        self.revalidatedCount = revalidatedCount
        self.drainedCount = drainedCount
        self.computers = computers
        self.loaded = loaded
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.targetComputerId = (try? c.decode(String.self, forKey: .targetComputerId)) ?? ""
        self.revalidatedCount = (try? c.decode(Int.self, forKey: .revalidatedCount)) ?? 0
        self.drainedCount = (try? c.decode(Int.self, forKey: .drainedCount)) ?? 0
        self.computers = (try? c.decode([TargetComputerOptionDTO].self, forKey: .computers)) ?? []
        self.loaded = (try? c.decode(Bool.self, forKey: .loaded)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct RetractedMessageEventDTO: Codable, Sendable, Equatable {
    public let workspaceScope: String
    public let workspaceGeneration: UInt64
    public let roomId: String
    public let messageIds: [String]
    public let draftCleared: Bool
    public let draftText: String
    public let draftReplyToId: String
    public let draftReplyCleared: Bool
    public let outboxUpdatedCount: Int
    public let outboxDroppedCount: Int
    public let pinsRemovedCount: Int
    public let timelineRemovedCount: Int
    public let cacheScrubError: String

    enum CodingKeys: String, CodingKey {
        case workspaceScope = "workspace_scope"
        case workspaceGeneration = "workspace_generation"
        case roomId = "room_id"
        case messageIds = "message_ids"
        case draftCleared = "draft_cleared"
        case draftText = "draft_text"
        case draftReplyToId = "draft_reply_to_id"
        case draftReplyCleared = "draft_reply_cleared"
        case outboxUpdatedCount = "outbox_updated_count"
        case outboxDroppedCount = "outbox_dropped_count"
        case pinsRemovedCount = "pins_removed_count"
        case timelineRemovedCount = "timeline_removed_count"
        case cacheScrubError = "cache_scrub_error"
    }

    public init(
        workspaceScope: String = "",
        workspaceGeneration: UInt64 = 0,
        roomId: String = "",
        messageIds: [String] = [],
        draftCleared: Bool = false,
        draftText: String = "",
        draftReplyToId: String = "",
        draftReplyCleared: Bool = false,
        outboxUpdatedCount: Int = 0,
        outboxDroppedCount: Int = 0,
        pinsRemovedCount: Int = 0,
        timelineRemovedCount: Int = 0,
        cacheScrubError: String = ""
    ) {
        self.workspaceScope = workspaceScope
        self.workspaceGeneration = workspaceGeneration
        self.roomId = roomId
        self.messageIds = messageIds
        self.draftCleared = draftCleared
        self.draftText = draftText
        self.draftReplyToId = draftReplyToId
        self.draftReplyCleared = draftReplyCleared
        self.outboxUpdatedCount = outboxUpdatedCount
        self.outboxDroppedCount = outboxDroppedCount
        self.pinsRemovedCount = pinsRemovedCount
        self.timelineRemovedCount = timelineRemovedCount
        self.cacheScrubError = cacheScrubError
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceScope = (try? c.decode(String.self, forKey: .workspaceScope)) ?? ""
        self.workspaceGeneration = (try? c.decode(UInt64.self, forKey: .workspaceGeneration)) ?? 0
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.messageIds = (try? c.decode([String].self, forKey: .messageIds)) ?? []
        self.draftCleared = (try? c.decode(Bool.self, forKey: .draftCleared)) ?? false
        self.draftText = (try? c.decode(String.self, forKey: .draftText)) ?? ""
        self.draftReplyToId = (try? c.decode(String.self, forKey: .draftReplyToId)) ?? ""
        self.draftReplyCleared = (try? c.decode(Bool.self, forKey: .draftReplyCleared)) ?? false
        self.outboxUpdatedCount = (try? c.decode(Int.self, forKey: .outboxUpdatedCount)) ?? 0
        self.outboxDroppedCount = (try? c.decode(Int.self, forKey: .outboxDroppedCount)) ?? 0
        self.pinsRemovedCount = (try? c.decode(Int.self, forKey: .pinsRemovedCount)) ?? 0
        self.timelineRemovedCount = (try? c.decode(Int.self, forKey: .timelineRemovedCount)) ?? 0
        self.cacheScrubError = (try? c.decode(String.self, forKey: .cacheScrubError)) ?? ""
    }
}

// MARK: - Uploads, Media Fetch, Threads, Pins, Skills & Room Inspector DTOs

public struct MessageAttachmentUploadDTO: Codable, Sendable, Equatable {
    public let id: String
    public let roomId: String
    public let filename: String
    public let mediaType: String
    public let sizeBytes: Int64
    public let status: String

    enum CodingKeys: String, CodingKey {
        case id
        case roomId = "room_id"
        case filename
        case mediaType = "media_type"
        case sizeBytes = "size_bytes"
        case status
    }

    public init(
        id: String = "",
        roomId: String = "",
        filename: String = "",
        mediaType: String = "",
        sizeBytes: Int64 = 0,
        status: String = "ready"
    ) {
        self.id = id
        self.roomId = roomId
        self.filename = filename
        self.mediaType = mediaType
        self.sizeBytes = sizeBytes
        self.status = status
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.filename = (try? c.decode(String.self, forKey: .filename)) ?? ""
        self.mediaType = (try? c.decode(String.self, forKey: .mediaType)) ?? ""
        self.sizeBytes = (try? c.decode(Int64.self, forKey: .sizeBytes)) ?? 0
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "ready"
    }
}

public struct UploadAttachmentResponseDTO: Codable, Sendable, Equatable {
    public let upload: MessageAttachmentUploadDTO
    public let demo: Bool

    public init(upload: MessageAttachmentUploadDTO = MessageAttachmentUploadDTO(), demo: Bool = false) {
        self.upload = upload
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.upload = (try? c.decode(MessageAttachmentUploadDTO.self, forKey: .upload)) ?? MessageAttachmentUploadDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct MediaFetchResultDTO: Codable, Sendable, Equatable {
    public let path: String
    public let mime: String
    public let bytes: Int64
    public let cached: Bool

    public init(path: String = "", mime: String = "", bytes: Int64 = 0, cached: Bool = false) {
        self.path = path
        self.mime = mime
        self.bytes = bytes
        self.cached = cached
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.mime = (try? c.decode(String.self, forKey: .mime)) ?? ""
        self.bytes = (try? c.decode(Int64.self, forKey: .bytes)) ?? 0
        self.cached = (try? c.decode(Bool.self, forKey: .cached)) ?? false
    }
}

public struct OpenThreadResponseDTO: Codable, Sendable, Equatable {
    public let threadRoomId: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case threadRoomId = "thread_room_id"
        case demo
    }

    public init(threadRoomId: String = "", demo: Bool = false) {
        self.threadRoomId = threadRoomId
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.threadRoomId = (try? c.decode(String.self, forKey: .threadRoomId)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct ListPinsResponseDTO: Codable, Sendable, Equatable {
    public let roomId: String
    public let messages: [MessageDTO]

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case messages
    }

    public init(roomId: String = "", messages: [MessageDTO] = []) {
        self.roomId = roomId
        self.messages = messages
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.messages = (try? c.decode([MessageDTO].self, forKey: .messages)) ?? []
    }
}

public struct SkillManifestDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { skillId.isEmpty ? name : skillId }
    public let skillId: String
    public let tenantId: String
    public let name: String
    public let packageName: String
    public let description: String
    public let manifestVersion: String
    public let accessScope: String
    public let availability: String

    enum CodingKeys: String, CodingKey {
        case skillId = "skill_id"
        case tenantId = "tenant_id"
        case name
        case packageName = "package_name"
        case description
        case manifestVersion = "manifest_version"
        case accessScope = "access_scope"
        case availability
    }

    public init(
        skillId: String = "",
        tenantId: String = "",
        name: String = "",
        packageName: String = "",
        description: String = "",
        manifestVersion: String = "",
        accessScope: String = "",
        availability: String = ""
    ) {
        self.skillId = skillId
        self.tenantId = tenantId
        self.name = name
        self.packageName = packageName
        self.description = description
        self.manifestVersion = manifestVersion
        self.accessScope = accessScope
        self.availability = availability
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.skillId = (try? c.decode(String.self, forKey: .skillId)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.packageName = (try? c.decode(String.self, forKey: .packageName)) ?? ""
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.manifestVersion = (try? c.decode(String.self, forKey: .manifestVersion)) ?? ""
        self.accessScope = (try? c.decode(String.self, forKey: .accessScope)) ?? ""
        self.availability = (try? c.decode(String.self, forKey: .availability)) ?? ""
    }
}

public struct RoomMemberDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { actor.id }
    public let roomId: String
    public let actor: ActorRefDTO
    public let role: String
    public let joinedAt: String

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case actor, role
        case joinedAt = "joined_at"
    }

    public var isOwner: Bool { role.lowercased() == "owner" }

    public init(roomId: String = "", actor: ActorRefDTO = ActorRefDTO(), role: String = "member", joinedAt: String = "") {
        self.roomId = roomId
        self.actor = actor
        self.role = role
        self.joinedAt = joinedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.actor = (try? c.decode(ActorRefDTO.self, forKey: .actor)) ?? ActorRefDTO()
        self.role = (try? c.decode(String.self, forKey: .role)) ?? "member"
        self.joinedAt = (try? c.decode(String.self, forKey: .joinedAt)) ?? ""
    }
}

public struct TeamMdDocumentDTO: Codable, Sendable, Equatable {
    public let collaboratePattern: String
    public let taskGoal: String
    public let rawMarkdown: String
    public let revision: Int64
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case collaboratePattern = "collaborate_pattern"
        case taskGoal = "task_goal"
        case rawMarkdown = "raw_markdown"
        case revision
        case updatedAt = "updated_at"
    }

    public init(
        collaboratePattern: String = "",
        taskGoal: String = "",
        rawMarkdown: String = "",
        revision: Int64 = 0,
        updatedAt: String = ""
    ) {
        self.collaboratePattern = collaboratePattern
        self.taskGoal = taskGoal
        self.rawMarkdown = rawMarkdown
        self.revision = revision
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.collaboratePattern = (try? c.decode(String.self, forKey: .collaboratePattern)) ?? ""
        self.taskGoal = (try? c.decode(String.self, forKey: .taskGoal)) ?? ""
        self.rawMarkdown = (try? c.decode(String.self, forKey: .rawMarkdown)) ?? ""
        self.revision = (try? c.decode(Int64.self, forKey: .revision)) ?? 0
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct RoomHistoryShareDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let roomName: String
    public let messageCount: Int
    public let snapshotRoomSeq: Int64
    public let revoked: Bool
    public let shareUrl: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case roomName = "room_name"
        case messageCount = "message_count"
        case snapshotRoomSeq = "snapshot_room_seq"
        case revoked
        case shareUrl = "share_url"
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        roomName: String = "",
        messageCount: Int = 0,
        snapshotRoomSeq: Int64 = 0,
        revoked: Bool = false,
        shareUrl: String = "",
        createdAt: String = ""
    ) {
        self.id = id
        self.roomName = roomName
        self.messageCount = messageCount
        self.snapshotRoomSeq = snapshotRoomSeq
        self.revoked = revoked
        self.shareUrl = shareUrl
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.roomName = (try? c.decode(String.self, forKey: .roomName)) ?? ""
        self.messageCount = (try? c.decode(Int.self, forKey: .messageCount)) ?? 0
        self.snapshotRoomSeq = (try? c.decode(Int64.self, forKey: .snapshotRoomSeq)) ?? 0
        self.revoked = (try? c.decode(Bool.self, forKey: .revoked)) ?? false
        self.shareUrl = (try? c.decode(String.self, forKey: .shareUrl)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct RoomDocumentSummaryDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let filename: String
    public let mediaType: String
    public let sizeBytes: Int64
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, title, filename
        case mediaType = "media_type"
        case sizeBytes = "size_bytes"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        title: String = "",
        filename: String = "",
        mediaType: String = "",
        sizeBytes: Int64 = 0,
        updatedAt: String = ""
    ) {
        self.id = id
        self.title = title
        self.filename = filename
        self.mediaType = mediaType
        self.sizeBytes = sizeBytes
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.filename = (try? c.decode(String.self, forKey: .filename)) ?? ""
        self.mediaType = (try? c.decode(String.self, forKey: .mediaType)) ?? ""
        self.sizeBytes = (try? c.decode(Int64.self, forKey: .sizeBytes)) ?? 0
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct RoomInspectDTO: Codable, Sendable, Equatable {
    public let roomId: String
    public let room: RoomListItemDTO?
    public let members: [RoomMemberDTO]
    public var pins: [MessageDTO]
    public let documents: [RoomDocumentSummaryDTO]
    public let teamMd: TeamMdDocumentDTO?
    public let shares: [RoomHistoryShareDTO]
    public let actorAvatars: [String: ResolvedAvatarDTO]

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case room, members, pins, documents
        case teamMd = "team_md"
        case shares
        case actorAvatars = "actor_avatars"
    }

    public init(
        roomId: String = "",
        room: RoomListItemDTO? = nil,
        members: [RoomMemberDTO] = [],
        pins: [MessageDTO] = [],
        documents: [RoomDocumentSummaryDTO] = [],
        teamMd: TeamMdDocumentDTO? = nil,
        shares: [RoomHistoryShareDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:]
    ) {
        self.roomId = roomId
        self.room = room
        self.members = members
        self.pins = pins
        self.documents = documents
        self.teamMd = teamMd
        self.shares = shares
        self.actorAvatars = actorAvatars
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.room = try? c.decodeIfPresent(RoomListItemDTO.self, forKey: .room)
        self.members = (try? c.decode([RoomMemberDTO].self, forKey: .members)) ?? []
        self.pins = (try? c.decode([MessageDTO].self, forKey: .pins)) ?? []
        self.documents = (try? c.decode([RoomDocumentSummaryDTO].self, forKey: .documents)) ?? []
        self.teamMd = try? c.decodeIfPresent(TeamMdDocumentDTO.self, forKey: .teamMd)
        self.shares = (try? c.decode([RoomHistoryShareDTO].self, forKey: .shares)) ?? []
        self.actorAvatars = (try? c.decode([String: ResolvedAvatarDTO].self, forKey: .actorAvatars)) ?? [:]
    }
}
