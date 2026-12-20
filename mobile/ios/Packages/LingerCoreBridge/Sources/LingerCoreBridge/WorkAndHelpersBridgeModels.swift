import Foundation

public extension ActorRefDTO {
    var isAgent: Bool {
        kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "agent"
    }
}

// MARK: - Work Items & Task Execution DTOs (aligned with mobile/corebridge/work_actions.go)

public struct WorkItemAssignmentDetailDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { actor.id.isEmpty ? assignedAt : actor.id }
    public var actor: ActorRefDTO
    public var assignedBy: ActorRefDTO?
    public var assignedAt: String

    enum CodingKeys: String, CodingKey {
        case actor
        case assignedBy = "assigned_by"
        case assignedAt = "assigned_at"
    }

    public init(
        actor: ActorRefDTO = ActorRefDTO(),
        assignedBy: ActorRefDTO? = nil,
        assignedAt: String = ""
    ) {
        self.actor = actor
        self.assignedBy = assignedBy
        self.assignedAt = assignedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        actor = try c.decodeIfPresent(ActorRefDTO.self, forKey: .actor) ?? ActorRefDTO()
        assignedBy = try c.decodeIfPresent(ActorRefDTO.self, forKey: .assignedBy)
        assignedAt = try c.decodeIfPresent(String.self, forKey: .assignedAt) ?? ""
    }
}

public struct WorkItemTaskExecutionSummaryDTO: Codable, Sendable, Equatable, Hashable {
    public var taskId: String
    public var status: String

    enum CodingKeys: String, CodingKey {
        case taskId = "task_id"
        case status
    }

    public init(taskId: String = "", status: String = "") {
        self.taskId = taskId
        self.status = status
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? ""
    }
}

public struct WorkItemRecordDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var tenantId: String
    public var number: Int64
    public var kind: String
    public var title: String
    public var description: String
    public var state: String
    public var priority: String
    public var resolution: String?
    public var waitReason: String?
    public var wakeSource: String?
    public var snoozedUntil: String?
    public var version: Int64
    public var originRoomId: String?
    public var originMessageId: String?
    public var workRoomId: String?
    public var assignees: [WorkItemAssignmentDetailDTO]
    public var createdBy: ActorRefDTO
    public var updatedBy: ActorRefDTO
    public var taskExecution: WorkItemTaskExecutionSummaryDTO?
    public var archivedAt: String?
    public var createdAt: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case number
        case kind
        case title
        case description
        case state
        case priority
        case resolution
        case waitReason = "wait_reason"
        case wakeSource = "wake_source"
        case snoozedUntil = "snoozed_until"
        case version
        case originRoomId = "origin_room_id"
        case originMessageId = "origin_message_id"
        case workRoomId = "work_room_id"
        case assignees
        case createdBy = "created_by"
        case updatedBy = "updated_by"
        case taskExecution = "task_execution"
        case archivedAt = "archived_at"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        number: Int64 = 0,
        kind: String = "issue",
        title: String = "",
        description: String = "",
        state: String = "open",
        priority: String = "medium",
        resolution: String? = nil,
        waitReason: String? = nil,
        wakeSource: String? = nil,
        snoozedUntil: String? = nil,
        version: Int64 = 1,
        originRoomId: String? = nil,
        originMessageId: String? = nil,
        workRoomId: String? = nil,
        assignees: [WorkItemAssignmentDetailDTO] = [],
        createdBy: ActorRefDTO = ActorRefDTO(),
        updatedBy: ActorRefDTO = ActorRefDTO(),
        taskExecution: WorkItemTaskExecutionSummaryDTO? = nil,
        archivedAt: String? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.number = number
        self.kind = kind
        self.title = title
        self.description = description
        self.state = state
        self.priority = priority
        self.resolution = resolution
        self.waitReason = waitReason
        self.wakeSource = wakeSource
        self.snoozedUntil = snoozedUntil
        self.version = version
        self.originRoomId = originRoomId
        self.originMessageId = originMessageId
        self.workRoomId = workRoomId
        self.assignees = assignees
        self.createdBy = createdBy
        self.updatedBy = updatedBy
        self.taskExecution = taskExecution
        self.archivedAt = archivedAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        tenantId = try c.decodeIfPresent(String.self, forKey: .tenantId) ?? ""
        number = try c.decodeIfPresent(Int64.self, forKey: .number) ?? 0
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "issue"
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "open"
        priority = try c.decodeIfPresent(String.self, forKey: .priority) ?? "medium"
        resolution = try c.decodeIfPresent(String.self, forKey: .resolution)
        waitReason = try c.decodeIfPresent(String.self, forKey: .waitReason)
        wakeSource = try c.decodeIfPresent(String.self, forKey: .wakeSource)
        snoozedUntil = try c.decodeIfPresent(String.self, forKey: .snoozedUntil)
        version = try c.decodeIfPresent(Int64.self, forKey: .version) ?? 1
        originRoomId = try c.decodeIfPresent(String.self, forKey: .originRoomId)
        originMessageId = try c.decodeIfPresent(String.self, forKey: .originMessageId)
        workRoomId = try c.decodeIfPresent(String.self, forKey: .workRoomId)
        assignees = try c.decodeIfPresent([WorkItemAssignmentDetailDTO].self, forKey: .assignees) ?? []
        createdBy = try c.decodeIfPresent(ActorRefDTO.self, forKey: .createdBy) ?? ActorRefDTO()
        updatedBy = try c.decodeIfPresent(ActorRefDTO.self, forKey: .updatedBy) ?? ActorRefDTO()
        taskExecution = try c.decodeIfPresent(WorkItemTaskExecutionSummaryDTO.self, forKey: .taskExecution)
        archivedAt = try c.decodeIfPresent(String.self, forKey: .archivedAt)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public var isArchived: Bool {
        !(archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    public var isTask: Bool {
        kind.lowercased() == "task"
    }

    public var isWaiting: Bool {
        state.lowercased() == "waiting"
            || taskExecution?.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "waiting_for_approval"
    }

    public var targetRoomId: String? {
        if let wr = workRoomId?.trimmingCharacters(in: .whitespacesAndNewlines), !wr.isEmpty {
            return wr
        }
        if let or = originRoomId?.trimmingCharacters(in: .whitespacesAndNewlines), !or.isEmpty {
            return or
        }
        return nil
    }

    public var hasExplicitSourceMessage: Bool {
        guard let rid = originRoomId?.trimmingCharacters(in: .whitespacesAndNewlines), !rid.isEmpty,
              let mid = originMessageId?.trimmingCharacters(in: .whitespacesAndNewlines), !mid.isEmpty
        else { return false }
        return true
    }

    /// Returns the executing specialist agent when a Task was delegated by a coordinator agent
    /// to a different agent assignee.
    public func delegatedSpecialist() -> ActorRefDTO? {
        guard isTask, createdBy.kind.lowercased() == "agent" else { return nil }
        return assignees.first { assignment in
            assignment.actor.kind.lowercased() == "agent"
                && !assignment.actor.id.isEmpty
                && assignment.actor.id != createdBy.id
        }?.actor
    }
}

public struct WorkItemListResultDTO: Codable, Sendable, Equatable {
    public var items: [WorkItemRecordDTO]
    public var nextCursor: String
    public var hasMore: Bool
    public var actorAvatars: [String: ResolvedAvatarDTO]
    public var offline: Bool
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case items
        case nextCursor = "next_cursor"
        case hasMore = "has_more"
        case actorAvatars = "actor_avatars"
        case offline
        case demo
    }

    public init(
        items: [WorkItemRecordDTO] = [],
        nextCursor: String = "",
        hasMore: Bool = false,
        actorAvatars: [String: ResolvedAvatarDTO] = [:],
        offline: Bool = false,
        demo: Bool = false
    ) {
        self.items = items
        self.nextCursor = nextCursor
        self.hasMore = hasMore
        self.actorAvatars = actorAvatars
        self.offline = offline
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decodeIfPresent([WorkItemRecordDTO].self, forKey: .items) ?? []
        nextCursor = try c.decodeIfPresent(String.self, forKey: .nextCursor) ?? ""
        hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        actorAvatars = try c.decodeIfPresent([String: ResolvedAvatarDTO].self, forKey: .actorAvatars) ?? [:]
        offline = try c.decodeIfPresent(Bool.self, forKey: .offline) ?? false
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkItemCommentDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var tenantId: String
    public var workItemId: String
    public var author: ActorRefDTO
    public var body: String
    public var version: Int64
    public var deletedAt: String?
    public var createdAt: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case workItemId = "work_item_id"
        case author
        case body
        case version
        case deletedAt = "deleted_at"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        workItemId: String = "",
        author: ActorRefDTO = ActorRefDTO(),
        body: String = "",
        version: Int64 = 1,
        deletedAt: String? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.workItemId = workItemId
        self.author = author
        self.body = body
        self.version = version
        self.deletedAt = deletedAt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        tenantId = try c.decodeIfPresent(String.self, forKey: .tenantId) ?? ""
        workItemId = try c.decodeIfPresent(String.self, forKey: .workItemId) ?? ""
        author = try c.decodeIfPresent(ActorRefDTO.self, forKey: .author) ?? ActorRefDTO()
        body = try c.decodeIfPresent(String.self, forKey: .body) ?? ""
        version = try c.decodeIfPresent(Int64.self, forKey: .version) ?? 1
        deletedAt = try c.decodeIfPresent(String.self, forKey: .deletedAt)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public var isDeleted: Bool {
        !(deletedAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }
}

public struct WorkItemActivityDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var workItemId: String
    public var kind: String
    public var actor: ActorRefDTO
    public var fromState: String?
    public var toState: String?
    public var targetActorId: String?
    public var commentId: String?
    public var roomId: String?
    public var occurredAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case workItemId = "work_item_id"
        case kind
        case actor
        case fromState = "from_state"
        case toState = "to_state"
        case targetActorId = "target_actor_id"
        case commentId = "comment_id"
        case roomId = "room_id"
        case occurredAt = "occurred_at"
    }

    public init(
        id: String = "",
        workItemId: String = "",
        kind: String = "",
        actor: ActorRefDTO = ActorRefDTO(),
        fromState: String? = nil,
        toState: String? = nil,
        targetActorId: String? = nil,
        commentId: String? = nil,
        roomId: String? = nil,
        occurredAt: String = ""
    ) {
        self.id = id
        self.workItemId = workItemId
        self.kind = kind
        self.actor = actor
        self.fromState = fromState
        self.toState = toState
        self.targetActorId = targetActorId
        self.commentId = commentId
        self.roomId = roomId
        self.occurredAt = occurredAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        workItemId = try c.decodeIfPresent(String.self, forKey: .workItemId) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? ""
        actor = try c.decodeIfPresent(ActorRefDTO.self, forKey: .actor) ?? ActorRefDTO()
        fromState = try c.decodeIfPresent(String.self, forKey: .fromState)
        toState = try c.decodeIfPresent(String.self, forKey: .toState)
        targetActorId = try c.decodeIfPresent(String.self, forKey: .targetActorId)
        commentId = try c.decodeIfPresent(String.self, forKey: .commentId)
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId)
        occurredAt = try c.decodeIfPresent(String.self, forKey: .occurredAt) ?? ""
    }
}

public struct WorkItemTimelineEntryDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String {
        if let aid = activity?.id, !aid.isEmpty { return "act_\(aid)" }
        if let cid = comment?.id, !cid.isEmpty { return "cm_\(cid)" }
        return "\(type)_\(activity?.occurredAt ?? comment?.createdAt ?? "")"
    }

    public var type: String
    public var comment: WorkItemCommentDTO?
    public var activity: WorkItemActivityDTO?

    public init(
        type: String = "",
        comment: WorkItemCommentDTO? = nil,
        activity: WorkItemActivityDTO? = nil
    ) {
        self.type = type
        self.comment = comment
        self.activity = activity
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decodeIfPresent(String.self, forKey: .type) ?? ""
        comment = try c.decodeIfPresent(WorkItemCommentDTO.self, forKey: .comment)
        activity = try c.decodeIfPresent(WorkItemActivityDTO.self, forKey: .activity)
    }
}

public struct TaskExecutionProjectionDTO: Codable, Sendable, Equatable {
    public var taskId: String
    public var status: String
    public var desiredControl: String
    public var generation: Int64
    public var executionRevision: Int64
    public var controlRevision: Int64
    public var controlSettledRevision: Int64
    public var reasonCode: String?
    public var executionUpdatedAt: String

    enum CodingKeys: String, CodingKey {
        case taskId = "task_id"
        case status
        case desiredControl = "desired_control"
        case generation
        case executionRevision = "execution_revision"
        case controlRevision = "control_revision"
        case controlSettledRevision = "control_settled_revision"
        case reasonCode = "reason_code"
        case executionUpdatedAt = "execution_updated_at"
    }

    public init(
        taskId: String = "",
        status: String = "",
        desiredControl: String = "",
        generation: Int64 = 0,
        executionRevision: Int64 = 0,
        controlRevision: Int64 = 0,
        controlSettledRevision: Int64 = 0,
        reasonCode: String? = nil,
        executionUpdatedAt: String = ""
    ) {
        self.taskId = taskId
        self.status = status
        self.desiredControl = desiredControl
        self.generation = generation
        self.executionRevision = executionRevision
        self.controlRevision = controlRevision
        self.controlSettledRevision = controlSettledRevision
        self.reasonCode = reasonCode
        self.executionUpdatedAt = executionUpdatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? ""
        desiredControl = try c.decodeIfPresent(String.self, forKey: .desiredControl) ?? ""
        generation = try c.decodeIfPresent(Int64.self, forKey: .generation) ?? 0
        executionRevision = try c.decodeIfPresent(Int64.self, forKey: .executionRevision) ?? 0
        controlRevision = try c.decodeIfPresent(Int64.self, forKey: .controlRevision) ?? 0
        controlSettledRevision = try c.decodeIfPresent(Int64.self, forKey: .controlSettledRevision) ?? 0
        reasonCode = try c.decodeIfPresent(String.self, forKey: .reasonCode)
        executionUpdatedAt = try c.decodeIfPresent(String.self, forKey: .executionUpdatedAt) ?? ""
    }
}

public struct TaskConversationInputDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var body: String
    public var source: String
    public var author: ActorRefDTO
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, body, source, author
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        body: String = "",
        source: String = "",
        author: ActorRefDTO = ActorRefDTO(),
        createdAt: String = ""
    ) {
        self.id = id
        self.body = body
        self.source = source
        self.author = author
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        body = try c.decodeIfPresent(String.self, forKey: .body) ?? ""
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? ""
        author = try c.decodeIfPresent(ActorRefDTO.self, forKey: .author) ?? ActorRefDTO()
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }
}

public struct TaskConversationCardDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { decisionId.isEmpty ? messageId : decisionId }
    public var decisionId: String
    public var roomId: String
    public var messageId: String
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case decisionId = "decision_id"
        case roomId = "room_id"
        case messageId = "message_id"
        case createdAt = "created_at"
    }

    public init(
        decisionId: String = "",
        roomId: String = "",
        messageId: String = "",
        createdAt: String = ""
    ) {
        self.decisionId = decisionId
        self.roomId = roomId
        self.messageId = messageId
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        decisionId = try c.decodeIfPresent(String.self, forKey: .decisionId) ?? ""
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }
}

public struct TaskConversationDTO: Codable, Sendable, Equatable {
    public var inputs: [TaskConversationInputDTO]
    public var cards: [TaskConversationCardDTO]

    public init(inputs: [TaskConversationInputDTO] = [], cards: [TaskConversationCardDTO] = []) {
        self.inputs = inputs
        self.cards = cards
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        inputs = try c.decodeIfPresent([TaskConversationInputDTO].self, forKey: .inputs) ?? []
        cards = try c.decodeIfPresent([TaskConversationCardDTO].self, forKey: .cards) ?? []
    }
}

public struct TaskRuntimePresentationRunPageDTO: Codable, Sendable, Equatable {
    public var workRoomId: String?
    public var activeItems: [RoomRunStatusDTO]
    public var historyItems: [RoomRunStatusDTO]
    public var nextCursor: String?

    enum CodingKeys: String, CodingKey {
        case workRoomId = "work_room_id"
        case activeItems = "active_items"
        case historyItems = "history_items"
        case nextCursor = "next_cursor"
    }

    public init(
        workRoomId: String? = nil,
        activeItems: [RoomRunStatusDTO] = [],
        historyItems: [RoomRunStatusDTO] = [],
        nextCursor: String? = nil
    ) {
        self.workRoomId = workRoomId
        self.activeItems = activeItems
        self.historyItems = historyItems
        self.nextCursor = nextCursor
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workRoomId = try c.decodeIfPresent(String.self, forKey: .workRoomId)
        activeItems = try c.decodeIfPresent([RoomRunStatusDTO].self, forKey: .activeItems) ?? []
        historyItems = try c.decodeIfPresent([RoomRunStatusDTO].self, forKey: .historyItems) ?? []
        nextCursor = try c.decodeIfPresent(String.self, forKey: .nextCursor)
    }
}

public struct WorkItemDetailErrorsDTO: Codable, Sendable, Equatable {
    public var item: String
    public var comments: String
    public var timeline: String
    public var taskExecution: String
    public var taskConversation: String
    public var taskRuns: String

    enum CodingKeys: String, CodingKey {
        case item, comments, timeline
        case taskExecution = "task_execution"
        case taskConversation = "task_conversation"
        case taskRuns = "task_runs"
    }

    public init(
        item: String = "",
        comments: String = "",
        timeline: String = "",
        taskExecution: String = "",
        taskConversation: String = "",
        taskRuns: String = ""
    ) {
        self.item = item
        self.comments = comments
        self.timeline = timeline
        self.taskExecution = taskExecution
        self.taskConversation = taskConversation
        self.taskRuns = taskRuns
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        item = try c.decodeIfPresent(String.self, forKey: .item) ?? ""
        comments = try c.decodeIfPresent(String.self, forKey: .comments) ?? ""
        timeline = try c.decodeIfPresent(String.self, forKey: .timeline) ?? ""
        taskExecution = try c.decodeIfPresent(String.self, forKey: .taskExecution) ?? ""
        taskConversation = try c.decodeIfPresent(String.self, forKey: .taskConversation) ?? ""
        taskRuns = try c.decodeIfPresent(String.self, forKey: .taskRuns) ?? ""
    }

    public var firstError: String? {
        [item, comments, timeline, taskExecution, taskConversation, taskRuns]
            .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
}

public struct WorkItemDetailDTO: Codable, Sendable, Equatable {
    public var workItemId: String
    public var item: WorkItemRecordDTO?
    public var comments: [WorkItemCommentDTO]
    public var timeline: [WorkItemTimelineEntryDTO]
    public var taskExecution: TaskExecutionProjectionDTO?
    public var taskConversation: TaskConversationDTO?
    public var taskRuns: TaskRuntimePresentationRunPageDTO?
    public var actorAvatars: [String: ResolvedAvatarDTO]
    public var errors: WorkItemDetailErrorsDTO
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case workItemId = "work_item_id"
        case item, comments, timeline
        case taskExecution = "task_execution"
        case taskConversation = "task_conversation"
        case taskRuns = "task_runs"
        case actorAvatars = "actor_avatars"
        case errors, demo
    }

    public init(
        workItemId: String = "",
        item: WorkItemRecordDTO? = nil,
        comments: [WorkItemCommentDTO] = [],
        timeline: [WorkItemTimelineEntryDTO] = [],
        taskExecution: TaskExecutionProjectionDTO? = nil,
        taskConversation: TaskConversationDTO? = nil,
        taskRuns: TaskRuntimePresentationRunPageDTO? = nil,
        actorAvatars: [String: ResolvedAvatarDTO] = [:],
        errors: WorkItemDetailErrorsDTO = WorkItemDetailErrorsDTO(),
        demo: Bool = false
    ) {
        self.workItemId = workItemId
        self.item = item
        self.comments = comments
        self.timeline = timeline
        self.taskExecution = taskExecution
        self.taskConversation = taskConversation
        self.taskRuns = taskRuns
        self.actorAvatars = actorAvatars
        self.errors = errors
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workItemId = try c.decodeIfPresent(String.self, forKey: .workItemId) ?? ""
        item = try c.decodeIfPresent(WorkItemRecordDTO.self, forKey: .item)
        comments = try c.decodeIfPresent([WorkItemCommentDTO].self, forKey: .comments) ?? []
        timeline = try c.decodeIfPresent([WorkItemTimelineEntryDTO].self, forKey: .timeline) ?? []
        taskExecution = try c.decodeIfPresent(TaskExecutionProjectionDTO.self, forKey: .taskExecution)
        taskConversation = try c.decodeIfPresent(TaskConversationDTO.self, forKey: .taskConversation)
        taskRuns = try c.decodeIfPresent(TaskRuntimePresentationRunPageDTO.self, forKey: .taskRuns)
        actorAvatars = try c.decodeIfPresent([String: ResolvedAvatarDTO].self, forKey: .actorAvatars) ?? [:]
        errors = try c.decodeIfPresent(WorkItemDetailErrorsDTO.self, forKey: .errors) ?? WorkItemDetailErrorsDTO()
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkItemMutationResultDTO: Codable, Sendable, Equatable {
    public var workItem: WorkItemRecordDTO?
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case workItem = "work_item"
        case demo
    }

    public init(workItem: WorkItemRecordDTO? = nil, demo: Bool = false) {
        self.workItem = workItem
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workItem = try c.decodeIfPresent(WorkItemRecordDTO.self, forKey: .workItem)
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkAssignResultDTO: Codable, Sendable, Equatable {
    public var assignment: WorkItemAssignmentDetailDTO?
    public var workItem: WorkItemRecordDTO?
    public var removed: Bool
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case assignment
        case workItem = "work_item"
        case removed, demo
    }

    public init(
        assignment: WorkItemAssignmentDetailDTO? = nil,
        workItem: WorkItemRecordDTO? = nil,
        removed: Bool = false,
        demo: Bool = false
    ) {
        self.assignment = assignment
        self.workItem = workItem
        self.removed = removed
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        assignment = try c.decodeIfPresent(WorkItemAssignmentDetailDTO.self, forKey: .assignment)
        workItem = try c.decodeIfPresent(WorkItemRecordDTO.self, forKey: .workItem)
        removed = try c.decodeIfPresent(Bool.self, forKey: .removed) ?? false
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkCommentMutationResultDTO: Codable, Sendable, Equatable {
    public var comment: WorkItemCommentDTO?
    public var demo: Bool

    public init(comment: WorkItemCommentDTO? = nil, demo: Bool = false) {
        self.comment = comment
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        comment = try c.decodeIfPresent(WorkItemCommentDTO.self, forKey: .comment)
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

// MARK: - Routines / Automations DTOs (P1 + P2)

public struct RoutineListenerDTO: Codable, Sendable, Equatable {
    public var app: String

    public init(app: String = "") {
        self.app = app
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        app = try c.decodeIfPresent(String.self, forKey: .app) ?? ""
    }
}

public struct RoutineWatchPrStateDTO: Codable, Sendable, Equatable, Hashable {
    public var prSubject: String
    public var attempt: Int
    public var maxAttempts: Int
    public var lastHeadSha: String?
    public var awaitingPush: Bool
    public var pausedReason: String?
    public var workItemId: String?
    public var taskId: String?

    enum CodingKeys: String, CodingKey {
        case prSubject = "pr_subject"
        case attempt
        case maxAttempts = "max_attempts"
        case lastHeadSha = "last_head_sha"
        case awaitingPush = "awaiting_push"
        case pausedReason = "paused_reason"
        case workItemId = "work_item_id"
        case taskId = "task_id"
    }

    public init(
        prSubject: String = "",
        attempt: Int = 0,
        maxAttempts: Int = 2,
        lastHeadSha: String? = nil,
        awaitingPush: Bool = false,
        pausedReason: String? = nil,
        workItemId: String? = nil,
        taskId: String? = nil
    ) {
        self.prSubject = prSubject
        self.attempt = attempt
        self.maxAttempts = maxAttempts
        self.lastHeadSha = lastHeadSha
        self.awaitingPush = awaitingPush
        self.pausedReason = pausedReason
        self.workItemId = workItemId
        self.taskId = taskId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        prSubject = try c.decodeIfPresent(String.self, forKey: .prSubject) ?? ""
        attempt = try c.decodeIfPresent(Int.self, forKey: .attempt) ?? 0
        maxAttempts = try c.decodeIfPresent(Int.self, forKey: .maxAttempts) ?? 2
        lastHeadSha = try c.decodeIfPresent(String.self, forKey: .lastHeadSha)
        awaitingPush = try c.decodeIfPresent(Bool.self, forKey: .awaitingPush) ?? false
        pausedReason = try c.decodeIfPresent(String.self, forKey: .pausedReason)
        workItemId = try c.decodeIfPresent(String.self, forKey: .workItemId)
        taskId = try c.decodeIfPresent(String.self, forKey: .taskId)
    }
}

public struct RoutineWebhookProvisioningSummaryDTO: Codable, Sendable, Equatable, Hashable {
    public var provider: String
    public var target: String
    public var status: String
    public var hint: String

    public init(provider: String = "", target: String = "", status: String = "", hint: String = "") {
        self.provider = provider
        self.target = target
        self.status = status
        self.hint = hint
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? ""
        target = try c.decodeIfPresent(String.self, forKey: .target) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? ""
        hint = try c.decodeIfPresent(String.self, forKey: .hint) ?? ""
    }
}

public struct RoutineWebhookOptionDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var adapter: String
    public var enabled: Bool

    public init(id: String = "", name: String = "", adapter: String = "", enabled: Bool = true) {
        self.id = id
        self.name = name
        self.adapter = adapter
        self.enabled = enabled
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        adapter = try c.decodeIfPresent(String.self, forKey: .adapter) ?? ""
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
    }
}

public struct WorkRoutineWebhooksResultDTO: Codable, Sendable, Equatable {
    public var items: [RoutineWebhookOptionDTO]

    public init(items: [RoutineWebhookOptionDTO] = []) {
        self.items = items
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decodeIfPresent([RoutineWebhookOptionDTO].self, forKey: .items) ?? []
    }
}

public struct RoutineCadenceDTO: Codable, Sendable, Equatable, Hashable {
    public var kind: String
    public var timezone: String
    public var hour: Int?
    public var minute: Int?
    public var weekdays: [String]
    public var runAt: String?
    public var intervalHours: Int?
    public var intervalMinutes: Int?
    public var cronExpression: String?
    public var rrule: String?
    public var waitEventSource: String?
    public var waitEventKey: String?
    public var waitEventKinds: [String]
    public var eventRules: [JSONValue]

    enum CodingKeys: String, CodingKey {
        case kind, timezone, hour, minute, weekdays
        case runAt = "run_at"
        case intervalHours = "interval_hours"
        case intervalMinutes = "interval_minutes"
        case cronExpression = "cron_expression"
        case rrule
        case waitEventSource = "wait_event_source"
        case waitEventKey = "wait_event_key"
        case waitEventKinds = "wait_event_kinds"
        case eventRules = "event_rules"
    }

    public init(
        kind: String = "",
        timezone: String = "UTC",
        hour: Int? = nil,
        minute: Int? = nil,
        weekdays: [String] = [],
        runAt: String? = nil,
        intervalHours: Int? = nil,
        intervalMinutes: Int? = nil,
        cronExpression: String? = nil,
        rrule: String? = nil,
        waitEventSource: String? = nil,
        waitEventKey: String? = nil,
        waitEventKinds: [String] = [],
        eventRules: [JSONValue] = []
    ) {
        self.kind = kind
        self.timezone = timezone
        self.hour = hour
        self.minute = minute
        self.weekdays = weekdays
        self.runAt = runAt
        self.intervalHours = intervalHours
        self.intervalMinutes = intervalMinutes
        self.cronExpression = cronExpression
        self.rrule = rrule
        self.waitEventSource = waitEventSource
        self.waitEventKey = waitEventKey
        self.waitEventKinds = waitEventKinds
        self.eventRules = eventRules
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? ""
        timezone = try c.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC"
        hour = try c.decodeIfPresent(Int.self, forKey: .hour)
        minute = try c.decodeIfPresent(Int.self, forKey: .minute)
        weekdays = try c.decodeIfPresent([String].self, forKey: .weekdays) ?? []
        runAt = try c.decodeIfPresent(String.self, forKey: .runAt)
        intervalHours = try c.decodeIfPresent(Int.self, forKey: .intervalHours)
        intervalMinutes = try c.decodeIfPresent(Int.self, forKey: .intervalMinutes)
        cronExpression = try c.decodeIfPresent(String.self, forKey: .cronExpression)
        rrule = try c.decodeIfPresent(String.self, forKey: .rrule)
        waitEventSource = try c.decodeIfPresent(String.self, forKey: .waitEventSource)
        waitEventKey = try c.decodeIfPresent(String.self, forKey: .waitEventKey)
        waitEventKinds = try c.decodeIfPresent([String].self, forKey: .waitEventKinds) ?? []
        eventRules = try c.decodeIfPresent([JSONValue].self, forKey: .eventRules) ?? []
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(kind, forKey: .kind)
        try c.encode(timezone, forKey: .timezone)
        try c.encodeIfPresent(hour, forKey: .hour)
        try c.encodeIfPresent(minute, forKey: .minute)
        if !weekdays.isEmpty { try c.encode(weekdays, forKey: .weekdays) }
        try c.encodeIfPresent(runAt, forKey: .runAt)
        try c.encodeIfPresent(intervalHours, forKey: .intervalHours)
        try c.encodeIfPresent(intervalMinutes, forKey: .intervalMinutes)
        try c.encodeIfPresent(cronExpression, forKey: .cronExpression)
        try c.encodeIfPresent(rrule, forKey: .rrule)
        try c.encodeIfPresent(waitEventSource, forKey: .waitEventSource)
        try c.encodeIfPresent(waitEventKey, forKey: .waitEventKey)
        if !waitEventKinds.isEmpty { try c.encode(waitEventKinds, forKey: .waitEventKinds) }
        if !eventRules.isEmpty { try c.encode(eventRules, forKey: .eventRules) }
    }
}

public struct RoutineEventUpgradeRuleDescriptorDTO: Codable, Sendable, Equatable, Hashable {
    public var source: String
    public var event: String
    public var inScopes: [String]
    public var subject: String?
    public var webhookId: String?

    enum CodingKeys: String, CodingKey {
        case source, event
        case inScopes = "in"
        case subject
        case webhookId = "webhook_id"
    }

    public init(
        source: String = "",
        event: String = "",
        inScopes: [String] = [],
        subject: String? = nil,
        webhookId: String? = nil
    ) {
        self.source = source
        self.event = event
        self.inScopes = inScopes
        self.subject = subject
        self.webhookId = webhookId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        source = try c.decodeIfPresent(String.self, forKey: .source) ?? ""
        event = try c.decodeIfPresent(String.self, forKey: .event) ?? ""
        inScopes = try c.decodeIfPresent([String].self, forKey: .inScopes) ?? []
        subject = try c.decodeIfPresent(String.self, forKey: .subject)
        webhookId = try c.decodeIfPresent(String.self, forKey: .webhookId)
    }
}

public struct RoutineEventUpgradeSuggestionDTO: Codable, Sendable, Equatable, Hashable {
    public var reasonCode: String
    public var sourceKind: String
    public var sourceLabel: String
    public var matchedTarget: String
    public var waitEventSource: String
    public var waitEventKey: String
    public var waitEventKinds: [String]
    public var estimatedDailyRunsSaved: Int
    public var recommendedEventRule: RoutineEventUpgradeRuleDescriptorDTO

    enum CodingKeys: String, CodingKey {
        case reasonCode = "reason_code"
        case sourceKind = "source_kind"
        case sourceLabel = "source_label"
        case matchedTarget = "matched_target"
        case waitEventSource = "wait_event_source"
        case waitEventKey = "wait_event_key"
        case waitEventKinds = "wait_event_kinds"
        case estimatedDailyRunsSaved = "estimated_daily_runs_saved"
        case recommendedEventRule = "recommended_event_rule"
    }

    public init(
        reasonCode: String = "",
        sourceKind: String = "",
        sourceLabel: String = "",
        matchedTarget: String = "",
        waitEventSource: String = "",
        waitEventKey: String = "",
        waitEventKinds: [String] = [],
        estimatedDailyRunsSaved: Int = 1,
        recommendedEventRule: RoutineEventUpgradeRuleDescriptorDTO = RoutineEventUpgradeRuleDescriptorDTO()
    ) {
        self.reasonCode = reasonCode
        self.sourceKind = sourceKind
        self.sourceLabel = sourceLabel
        self.matchedTarget = matchedTarget
        self.waitEventSource = waitEventSource
        self.waitEventKey = waitEventKey
        self.waitEventKinds = waitEventKinds
        self.estimatedDailyRunsSaved = estimatedDailyRunsSaved
        self.recommendedEventRule = recommendedEventRule
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reasonCode = try c.decodeIfPresent(String.self, forKey: .reasonCode) ?? ""
        sourceKind = try c.decodeIfPresent(String.self, forKey: .sourceKind) ?? ""
        sourceLabel = try c.decodeIfPresent(String.self, forKey: .sourceLabel) ?? ""
        matchedTarget = try c.decodeIfPresent(String.self, forKey: .matchedTarget) ?? ""
        waitEventSource = try c.decodeIfPresent(String.self, forKey: .waitEventSource) ?? ""
        waitEventKey = try c.decodeIfPresent(String.self, forKey: .waitEventKey) ?? ""
        waitEventKinds = try c.decodeIfPresent([String].self, forKey: .waitEventKinds) ?? []
        estimatedDailyRunsSaved = try c.decodeIfPresent(Int.self, forKey: .estimatedDailyRunsSaved) ?? 1
        recommendedEventRule = try c.decodeIfPresent(RoutineEventUpgradeRuleDescriptorDTO.self, forKey: .recommendedEventRule)
            ?? RoutineEventUpgradeRuleDescriptorDTO()
    }
}

public struct RoutineRecordDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var roomId: String
    public var name: String
    public var instruction: String
    public var enabled: Bool
    public var revision: Int64
    public var mentionActorId: String?
    public var cadence: JSONValue?
    public var listener: JSONValue?
    public var modelOverride: String?
    public var reasoningEffortOverride: String?
    public var workItemId: String?
    public var missedRunGraceMinutes: Int?
    public var runsInMode: String?
    public var resultsToMode: String?
    public var resultsToTarget: String?
    public var precheckCommand: String?
    public var quietWhenUnchanged: Bool?
    public var failLoudOnMissingSource: Bool?
    public var lastQuietRunAt: String?
    public var eventUpgradeDismissedAt: String?
    public var eventUpgradeRollbackAvailable: Bool?
    public var eventUpgradePreviousCadence: JSONValue?
    public var eventUpgradeSuggestion: RoutineEventUpgradeSuggestionDTO?
    public var webhookProvisioning: [RoutineWebhookProvisioningSummaryDTO]
    public var lastFireStatus: String?
    public var lastFireAt: String?
    public var lastFireDetail: String?
    public var lastFireError: String?
    public var nextRunAt: String?
    public var watchPr: RoutineWatchPrStateDTO?
    public var createdByActorId: String
    public var createdAt: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case roomId = "room_id"
        case name, instruction, enabled, revision
        case mentionActorId = "mention_actor_id"
        case cadence, listener
        case modelOverride = "model_override"
        case reasoningEffortOverride = "reasoning_effort_override"
        case workItemId = "work_item_id"
        case missedRunGraceMinutes = "missed_run_grace_minutes"
        case runsInMode = "runs_in_mode"
        case resultsToMode = "results_to_mode"
        case resultsToTarget = "results_to_target"
        case precheckCommand = "precheck_command"
        case quietWhenUnchanged = "quiet_when_unchanged"
        case failLoudOnMissingSource = "fail_loud_on_missing_source"
        case lastQuietRunAt = "last_quiet_run_at"
        case eventUpgradeDismissedAt = "event_upgrade_dismissed_at"
        case eventUpgradeRollbackAvailable = "event_upgrade_rollback_available"
        case eventUpgradePreviousCadence = "event_upgrade_previous_cadence"
        case eventUpgradeSuggestion = "event_upgrade_suggestion"
        case webhookProvisioning = "webhook_provisioning"
        case lastFireStatus = "last_fire_status"
        case lastFireAt = "last_fire_at"
        case lastFireDetail = "last_fire_detail"
        case lastFireError = "last_fire_error"
        case nextRunAt = "next_run_at"
        case watchPr = "watch_pr"
        case createdByActorId = "created_by_actor_id"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        roomId: String = "",
        name: String = "",
        instruction: String = "",
        enabled: Bool = true,
        revision: Int64 = 1,
        mentionActorId: String? = nil,
        cadence: JSONValue? = nil,
        listener: JSONValue? = nil,
        modelOverride: String? = nil,
        reasoningEffortOverride: String? = nil,
        workItemId: String? = nil,
        missedRunGraceMinutes: Int? = nil,
        runsInMode: String? = nil,
        resultsToMode: String? = nil,
        resultsToTarget: String? = nil,
        precheckCommand: String? = nil,
        quietWhenUnchanged: Bool? = nil,
        failLoudOnMissingSource: Bool? = nil,
        lastQuietRunAt: String? = nil,
        eventUpgradeDismissedAt: String? = nil,
        eventUpgradeRollbackAvailable: Bool? = nil,
        eventUpgradePreviousCadence: JSONValue? = nil,
        eventUpgradeSuggestion: RoutineEventUpgradeSuggestionDTO? = nil,
        webhookProvisioning: [RoutineWebhookProvisioningSummaryDTO] = [],
        lastFireStatus: String? = nil,
        lastFireAt: String? = nil,
        lastFireDetail: String? = nil,
        lastFireError: String? = nil,
        nextRunAt: String? = nil,
        watchPr: RoutineWatchPrStateDTO? = nil,
        createdByActorId: String = "",
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.roomId = roomId
        self.name = name
        self.instruction = instruction
        self.enabled = enabled
        self.revision = revision
        self.mentionActorId = mentionActorId
        self.cadence = cadence
        self.listener = listener
        self.modelOverride = modelOverride
        self.reasoningEffortOverride = reasoningEffortOverride
        self.workItemId = workItemId
        self.missedRunGraceMinutes = missedRunGraceMinutes
        self.runsInMode = runsInMode
        self.resultsToMode = resultsToMode
        self.resultsToTarget = resultsToTarget
        self.precheckCommand = precheckCommand
        self.quietWhenUnchanged = quietWhenUnchanged
        self.failLoudOnMissingSource = failLoudOnMissingSource
        self.lastQuietRunAt = lastQuietRunAt
        self.eventUpgradeDismissedAt = eventUpgradeDismissedAt
        self.eventUpgradeRollbackAvailable = eventUpgradeRollbackAvailable
        self.eventUpgradePreviousCadence = eventUpgradePreviousCadence
        self.eventUpgradeSuggestion = eventUpgradeSuggestion
        self.webhookProvisioning = webhookProvisioning
        self.lastFireStatus = lastFireStatus
        self.lastFireAt = lastFireAt
        self.lastFireDetail = lastFireDetail
        self.lastFireError = lastFireError
        self.nextRunAt = nextRunAt
        self.watchPr = watchPr
        self.createdByActorId = createdByActorId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        instruction = try c.decodeIfPresent(String.self, forKey: .instruction) ?? ""
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        revision = try c.decodeIfPresent(Int64.self, forKey: .revision) ?? 1
        mentionActorId = try c.decodeIfPresent(String.self, forKey: .mentionActorId)
        cadence = try c.decodeIfPresent(JSONValue.self, forKey: .cadence)
        listener = try c.decodeIfPresent(JSONValue.self, forKey: .listener)
        modelOverride = try c.decodeIfPresent(String.self, forKey: .modelOverride)
        reasoningEffortOverride = try c.decodeIfPresent(String.self, forKey: .reasoningEffortOverride)
        workItemId = try c.decodeIfPresent(String.self, forKey: .workItemId)
        missedRunGraceMinutes = try c.decodeIfPresent(Int.self, forKey: .missedRunGraceMinutes)
        runsInMode = try c.decodeIfPresent(String.self, forKey: .runsInMode)
        resultsToMode = try c.decodeIfPresent(String.self, forKey: .resultsToMode)
        resultsToTarget = try c.decodeIfPresent(String.self, forKey: .resultsToTarget)
        precheckCommand = try c.decodeIfPresent(String.self, forKey: .precheckCommand)
        quietWhenUnchanged = try c.decodeIfPresent(Bool.self, forKey: .quietWhenUnchanged)
        failLoudOnMissingSource = try c.decodeIfPresent(Bool.self, forKey: .failLoudOnMissingSource)
        lastQuietRunAt = try c.decodeIfPresent(String.self, forKey: .lastQuietRunAt)
        eventUpgradeDismissedAt = try c.decodeIfPresent(String.self, forKey: .eventUpgradeDismissedAt)
        eventUpgradeRollbackAvailable = try c.decodeIfPresent(Bool.self, forKey: .eventUpgradeRollbackAvailable)
        eventUpgradePreviousCadence = try c.decodeIfPresent(JSONValue.self, forKey: .eventUpgradePreviousCadence)
        eventUpgradeSuggestion = try c.decodeIfPresent(RoutineEventUpgradeSuggestionDTO.self, forKey: .eventUpgradeSuggestion)
        webhookProvisioning = try c.decodeIfPresent([RoutineWebhookProvisioningSummaryDTO].self, forKey: .webhookProvisioning) ?? []
        lastFireStatus = try c.decodeIfPresent(String.self, forKey: .lastFireStatus)
        lastFireAt = try c.decodeIfPresent(String.self, forKey: .lastFireAt)
        lastFireDetail = try c.decodeIfPresent(String.self, forKey: .lastFireDetail)
        lastFireError = try c.decodeIfPresent(String.self, forKey: .lastFireError)
        nextRunAt = try c.decodeIfPresent(String.self, forKey: .nextRunAt)
        watchPr = try c.decodeIfPresent(RoutineWatchPrStateDTO.self, forKey: .watchPr)
        createdByActorId = try c.decodeIfPresent(String.self, forKey: .createdByActorId) ?? ""
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public var isAppListener: Bool {
        guard let listener else { return false }
        return listener != .null
    }

    public func parsedListener() -> RoutineListenerDTO? {
        guard let listener, listener != .null else { return nil }
        return try? listener.decode(RoutineListenerDTO.self)
    }

    public func parsedCadence() -> RoutineCadenceDTO? {
        guard let cadence, cadence != .null else { return nil }
        return try? cadence.decode(RoutineCadenceDTO.self)
    }
}

public struct RoutineRunDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var tenantId: String
    public var roomId: String
    public var routineId: String
    public var triggerKind: String
    public var status: String
    public var startedAt: String
    public var finishedAt: String?
    public var cancellationRequestedAt: String?
    public var summary: String?
    public var errorMessage: String?
    public var triggerPayloadSummary: String?
    public var foldedEventCount: Int
    public var externalDeliveryStatus: String?
    public var externalDeliveryDetail: String?
    public var runSessionId: String?
    public var messageId: String?
    public var createdAt: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case roomId = "room_id"
        case routineId = "routine_id"
        case triggerKind = "trigger_kind"
        case status
        case startedAt = "started_at"
        case finishedAt = "finished_at"
        case cancellationRequestedAt = "cancellation_requested_at"
        case summary
        case errorMessage = "error_message"
        case triggerPayloadSummary = "trigger_payload_summary"
        case foldedEventCount = "folded_event_count"
        case externalDeliveryStatus = "external_delivery_status"
        case externalDeliveryDetail = "external_delivery_detail"
        case runSessionId = "run_session_id"
        case messageId = "message_id"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        roomId: String = "",
        routineId: String = "",
        triggerKind: String = "",
        status: String = "",
        startedAt: String = "",
        finishedAt: String? = nil,
        cancellationRequestedAt: String? = nil,
        summary: String? = nil,
        errorMessage: String? = nil,
        triggerPayloadSummary: String? = nil,
        foldedEventCount: Int = 0,
        externalDeliveryStatus: String? = nil,
        externalDeliveryDetail: String? = nil,
        runSessionId: String? = nil,
        messageId: String? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.roomId = roomId
        self.routineId = routineId
        self.triggerKind = triggerKind
        self.status = status
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.cancellationRequestedAt = cancellationRequestedAt
        self.summary = summary
        self.errorMessage = errorMessage
        self.triggerPayloadSummary = triggerPayloadSummary
        self.foldedEventCount = foldedEventCount
        self.externalDeliveryStatus = externalDeliveryStatus
        self.externalDeliveryDetail = externalDeliveryDetail
        self.runSessionId = runSessionId
        self.messageId = messageId
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        tenantId = try c.decodeIfPresent(String.self, forKey: .tenantId) ?? ""
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        routineId = try c.decodeIfPresent(String.self, forKey: .routineId) ?? ""
        triggerKind = try c.decodeIfPresent(String.self, forKey: .triggerKind) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? ""
        startedAt = try c.decodeIfPresent(String.self, forKey: .startedAt) ?? ""
        finishedAt = try c.decodeIfPresent(String.self, forKey: .finishedAt)
        cancellationRequestedAt = try c.decodeIfPresent(String.self, forKey: .cancellationRequestedAt)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        errorMessage = try c.decodeIfPresent(String.self, forKey: .errorMessage)
        triggerPayloadSummary = try c.decodeIfPresent(String.self, forKey: .triggerPayloadSummary)
        foldedEventCount = try c.decodeIfPresent(Int.self, forKey: .foldedEventCount) ?? 0
        externalDeliveryStatus = try c.decodeIfPresent(String.self, forKey: .externalDeliveryStatus)
        externalDeliveryDetail = try c.decodeIfPresent(String.self, forKey: .externalDeliveryDetail)
        runSessionId = try c.decodeIfPresent(String.self, forKey: .runSessionId)
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public var isRunning: Bool {
        status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "running"
    }

    public var isCancellationRequested: Bool {
        isRunning && !(cancellationRequestedAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    public var hasExplicitSourceMessage: Bool {
        !roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !(messageId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }
}

public struct WorkRoutineListResultDTO: Codable, Sendable, Equatable {
    public var items: [RoutineRecordDTO]
    public var offline: Bool
    public var demo: Bool

    public init(items: [RoutineRecordDTO] = [], offline: Bool = false, demo: Bool = false) {
        self.items = items
        self.offline = offline
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decodeIfPresent([RoutineRecordDTO].self, forKey: .items) ?? []
        offline = try c.decodeIfPresent(Bool.self, forKey: .offline) ?? false
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkRoutineMutationResultDTO: Codable, Sendable, Equatable {
    public var routine: RoutineRecordDTO?
    public var deleted: Bool
    public var routineId: String
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case routine, deleted
        case routineId = "routine_id"
        case demo
    }

    public init(
        routine: RoutineRecordDTO? = nil,
        deleted: Bool = false,
        routineId: String = "",
        demo: Bool = false
    ) {
        self.routine = routine
        self.deleted = deleted
        self.routineId = routineId
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        routine = try c.decodeIfPresent(RoutineRecordDTO.self, forKey: .routine)
        deleted = try c.decodeIfPresent(Bool.self, forKey: .deleted) ?? false
        routineId = try c.decodeIfPresent(String.self, forKey: .routineId) ?? ""
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkRoutineRunListResultDTO: Codable, Sendable, Equatable {
    public var routineId: String
    public var items: [RoutineRunDTO]
    public var nextCursor: String
    public var hasMore: Bool
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case routineId = "routine_id"
        case items
        case nextCursor = "next_cursor"
        case hasMore = "has_more"
        case demo
    }

    public init(
        routineId: String = "",
        items: [RoutineRunDTO] = [],
        nextCursor: String = "",
        hasMore: Bool = false,
        demo: Bool = false
    ) {
        self.routineId = routineId
        self.items = items
        self.nextCursor = nextCursor
        self.hasMore = hasMore
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        routineId = try c.decodeIfPresent(String.self, forKey: .routineId) ?? ""
        items = try c.decodeIfPresent([RoutineRunDTO].self, forKey: .items) ?? []
        nextCursor = try c.decodeIfPresent(String.self, forKey: .nextCursor) ?? ""
        hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkRoutineRunCancelResultDTO: Codable, Sendable, Equatable {
    public var run: RoutineRunDTO?
    public var statusCode: Int
    public var accepted: Bool
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case run
        case statusCode = "status_code"
        case accepted, demo
    }

    public init(
        run: RoutineRunDTO? = nil,
        statusCode: Int = 200,
        accepted: Bool = false,
        demo: Bool = false
    ) {
        self.run = run
        self.statusCode = statusCode
        self.accepted = accepted
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        run = try c.decodeIfPresent(RoutineRunDTO.self, forKey: .run)
        statusCode = try c.decodeIfPresent(Int.self, forKey: .statusCode) ?? 200
        accepted = try c.decodeIfPresent(Bool.self, forKey: .accepted) ?? false
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

// MARK: - Pocket Notes DTOs

public struct PocketNoteRecordDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { date }
    public var date: String
    public var text: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case date, text
        case updatedAt = "updated_at"
    }

    public init(date: String = "", text: String = "", updatedAt: String = "") {
        self.date = date
        self.text = text
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        date = try c.decodeIfPresent(String.self, forKey: .date) ?? ""
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }
}

public struct WorkPocketListResultDTO: Codable, Sendable, Equatable {
    public var today: String
    public var items: [PocketNoteRecordDTO]
    public var todayText: String
    public var serverText: String
    public var expectedUpdatedAt: String?
    public var saveState: String
    public var outboxPending: Int
    public var conflict: Bool
    public var error: String
    public var offline: Bool
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case today, items
        case todayText = "today_text"
        case serverText = "server_text"
        case expectedUpdatedAt = "expected_updated_at"
        case saveState = "save_state"
        case outboxPending = "outbox_pending"
        case conflict, error, offline, demo
    }

    public init(
        today: String = "",
        items: [PocketNoteRecordDTO] = [],
        todayText: String = "",
        serverText: String = "",
        expectedUpdatedAt: String? = nil,
        saveState: String = "saved",
        outboxPending: Int = 0,
        conflict: Bool = false,
        error: String = "",
        offline: Bool = false,
        demo: Bool = false
    ) {
        self.today = today
        self.items = items
        self.todayText = todayText
        self.serverText = serverText
        self.expectedUpdatedAt = expectedUpdatedAt
        self.saveState = saveState
        self.outboxPending = outboxPending
        self.conflict = conflict
        self.error = error
        self.offline = offline
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        today = try c.decodeIfPresent(String.self, forKey: .today) ?? ""
        items = try c.decodeIfPresent([PocketNoteRecordDTO].self, forKey: .items) ?? []
        todayText = try c.decodeIfPresent(String.self, forKey: .todayText) ?? ""
        serverText = try c.decodeIfPresent(String.self, forKey: .serverText) ?? ""
        expectedUpdatedAt = try c.decodeIfPresent(String.self, forKey: .expectedUpdatedAt)
        saveState = try c.decodeIfPresent(String.self, forKey: .saveState) ?? "saved"
        outboxPending = try c.decodeIfPresent(Int.self, forKey: .outboxPending) ?? 0
        conflict = try c.decodeIfPresent(Bool.self, forKey: .conflict) ?? false
        error = try c.decodeIfPresent(String.self, forKey: .error) ?? ""
        offline = try c.decodeIfPresent(Bool.self, forKey: .offline) ?? false
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkPocketSaveResultDTO: Codable, Sendable, Equatable {
    public var note: PocketNoteRecordDTO
    public var saveState: String
    public var expectedUpdatedAt: String?
    public var serverText: String
    public var serverUpdatedAt: String?
    public var outboxPending: Int
    public var queuedOffline: Bool
    public var conflict: Bool
    public var error: String
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case note
        case saveState = "save_state"
        case expectedUpdatedAt = "expected_updated_at"
        case serverText = "server_text"
        case serverUpdatedAt = "server_updated_at"
        case outboxPending = "outbox_pending"
        case queuedOffline = "queued_offline"
        case conflict, error, demo
    }

    public init(
        note: PocketNoteRecordDTO = PocketNoteRecordDTO(),
        saveState: String = "saved",
        expectedUpdatedAt: String? = nil,
        serverText: String = "",
        serverUpdatedAt: String? = nil,
        outboxPending: Int = 0,
        queuedOffline: Bool = false,
        conflict: Bool = false,
        error: String = "",
        demo: Bool = false
    ) {
        self.note = note
        self.saveState = saveState
        self.expectedUpdatedAt = expectedUpdatedAt
        self.serverText = serverText
        self.serverUpdatedAt = serverUpdatedAt
        self.outboxPending = outboxPending
        self.queuedOffline = queuedOffline
        self.conflict = conflict
        self.error = error
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        note = try c.decodeIfPresent(PocketNoteRecordDTO.self, forKey: .note) ?? PocketNoteRecordDTO()
        saveState = try c.decodeIfPresent(String.self, forKey: .saveState) ?? "saved"
        expectedUpdatedAt = try c.decodeIfPresent(String.self, forKey: .expectedUpdatedAt)
        serverText = try c.decodeIfPresent(String.self, forKey: .serverText) ?? ""
        serverUpdatedAt = try c.decodeIfPresent(String.self, forKey: .serverUpdatedAt)
        outboxPending = try c.decodeIfPresent(Int.self, forKey: .outboxPending) ?? 0
        queuedOffline = try c.decodeIfPresent(Bool.self, forKey: .queuedOffline) ?? false
        conflict = try c.decodeIfPresent(Bool.self, forKey: .conflict) ?? false
        error = try c.decodeIfPresent(String.self, forKey: .error) ?? ""
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct StructuredPocketNoteDTO: Codable, Sendable, Equatable {
    public var title: String
    public var cleanedText: String
    public var tags: [String]
    public var todos: [String]
    public var markdown: String
    public var removedFillers: Int
    public var backend: String
    public var latencyMs: Int64

    enum CodingKeys: String, CodingKey {
        case title
        case cleanedText = "cleaned_text"
        case tags, todos, markdown
        case removedFillers = "removed_fillers"
        case backend
        case latencyMs = "latency_ms"
    }

    public init(
        title: String = "",
        cleanedText: String = "",
        tags: [String] = [],
        todos: [String] = [],
        markdown: String = "",
        removedFillers: Int = 0,
        backend: String = "builtin",
        latencyMs: Int64 = 0
    ) {
        self.title = title
        self.cleanedText = cleanedText
        self.tags = tags
        self.todos = todos
        self.markdown = markdown
        self.removedFillers = removedFillers
        self.backend = backend
        self.latencyMs = latencyMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        cleanedText = try c.decodeIfPresent(String.self, forKey: .cleanedText) ?? ""
        tags = try c.decodeIfPresent([String].self, forKey: .tags) ?? []
        todos = try c.decodeIfPresent([String].self, forKey: .todos) ?? []
        markdown = try c.decodeIfPresent(String.self, forKey: .markdown) ?? ""
        removedFillers = try c.decodeIfPresent(Int.self, forKey: .removedFillers) ?? 0
        backend = try c.decodeIfPresent(String.self, forKey: .backend) ?? "builtin"
        latencyMs = try c.decodeIfPresent(Int64.self, forKey: .latencyMs) ?? 0
    }
}

public struct PocketSendToAnotherMeResultDTO: Codable, Sendable, Equatable {
    public var roomId: String
    public var message: MessageDTO?
    public var demo: Bool

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case message, demo
    }

    public init(roomId: String = "", message: MessageDTO? = nil, demo: Bool = false) {
        self.roomId = roomId
        self.message = message
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        message = try c.decodeIfPresent(MessageDTO.self, forKey: .message)
        demo = try c.decodeIfPresent(Bool.self, forKey: .demo) ?? false
    }
}

public struct WorkScopeDTO: Codable, Sendable, Equatable {
    public var workItems: [WorkItemRecordDTO]
    public var routines: [RoutineRecordDTO]
    public var pocketNotes: [PocketNoteRecordDTO]

    enum CodingKeys: String, CodingKey {
        case workItems = "work_items"
        case routines
        case pocketNotes = "pocket_notes"
    }

    public init(
        workItems: [WorkItemRecordDTO] = [],
        routines: [RoutineRecordDTO] = [],
        pocketNotes: [PocketNoteRecordDTO] = []
    ) {
        self.workItems = workItems
        self.routines = routines
        self.pocketNotes = pocketNotes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workItems = try c.decodeIfPresent([WorkItemRecordDTO].self, forKey: .workItems) ?? []
        routines = try c.decodeIfPresent([RoutineRecordDTO].self, forKey: .routines) ?? []
        pocketNotes = try c.decodeIfPresent([PocketNoteRecordDTO].self, forKey: .pocketNotes) ?? []
    }
}

// MARK: - Helpers DTOs (aligned with mobile/corebridge/helpers_actions*.go & HelpersModels.kt)

public struct HelperCollaborationRoomDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { roomId }
    public var roomId: String
    public var roomName: String
    public var roomKind: String
    public var canRemove: Bool
    public var isPrimaryDm: Bool

    enum CodingKeys: String, CodingKey {
        case roomId = "room_id"
        case roomName = "room_name"
        case roomKind = "room_kind"
        case canRemove = "can_remove"
        case isPrimaryDm = "is_primary_dm"
    }

    public init(
        roomId: String = "",
        roomName: String = "",
        roomKind: String = "",
        canRemove: Bool = false,
        isPrimaryDm: Bool = false
    ) {
        self.roomId = roomId
        self.roomName = roomName
        self.roomKind = roomKind
        self.canRemove = canRemove
        self.isPrimaryDm = isPrimaryDm
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        roomName = try c.decodeIfPresent(String.self, forKey: .roomName) ?? ""
        roomKind = try c.decodeIfPresent(String.self, forKey: .roomKind) ?? ""
        canRemove = try c.decodeIfPresent(Bool.self, forKey: .canRemove) ?? false
        isPrimaryDm = try c.decodeIfPresent(Bool.self, forKey: .isPrimaryDm) ?? false
    }
}

public struct HelperGoalDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var workItemId: String
    public var title: String
    public var description: String
    public var doneCriteria: String
    public var status: String
    public var parallelRunning: Int
    public var parallelTotal: Int
    public var pendingDecisionId: String
    public var summary: String
    public var resultItems: [String]
    public var lessons: [String]
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case workItemId = "work_item_id"
        case title, description
        case doneCriteria = "done_criteria"
        case status
        case parallelRunning = "parallel_running"
        case parallelTotal = "parallel_total"
        case pendingDecisionId = "pending_decision_id"
        case summary
        case resultItems = "result_items"
        case lessons
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        workItemId: String = "",
        title: String = "",
        description: String = "",
        doneCriteria: String = "",
        status: String = "idle",
        parallelRunning: Int = 0,
        parallelTotal: Int = 1,
        pendingDecisionId: String = "",
        summary: String = "",
        resultItems: [String] = [],
        lessons: [String] = [],
        updatedAt: String = ""
    ) {
        self.id = id
        self.workItemId = workItemId
        self.title = title
        self.description = description
        self.doneCriteria = doneCriteria
        self.status = status
        self.parallelRunning = parallelRunning
        self.parallelTotal = parallelTotal
        self.pendingDecisionId = pendingDecisionId
        self.summary = summary
        self.resultItems = resultItems
        self.lessons = lessons
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        workItemId = try c.decodeIfPresent(String.self, forKey: .workItemId) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        doneCriteria = try c.decodeIfPresent(String.self, forKey: .doneCriteria) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "idle"
        parallelRunning = try c.decodeIfPresent(Int.self, forKey: .parallelRunning) ?? 0
        parallelTotal = try c.decodeIfPresent(Int.self, forKey: .parallelTotal) ?? 1
        pendingDecisionId = try c.decodeIfPresent(String.self, forKey: .pendingDecisionId) ?? ""
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        resultItems = try c.decodeIfPresent([String].self, forKey: .resultItems) ?? []
        lessons = try c.decodeIfPresent([String].self, forKey: .lessons) ?? []
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public var isRunning: Bool {
        status == "running" || parallelRunning > 0
    }

    public var isCompleted: Bool {
        status == "completed"
    }

    public var isWaitingDecision: Bool {
        status == "waiting_decision" || !pendingDecisionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

public struct HelperPendingDecisionDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { decisionId }
    public var decisionId: String
    public var roomId: String
    public var messageId: String
    public var kind: String
    public var title: String
    public var summary: String
    public var version: Int64
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case decisionId = "decision_id"
        case roomId = "room_id"
        case messageId = "message_id"
        case kind, title, summary, version
        case createdAt = "created_at"
    }

    public init(
        decisionId: String = "",
        roomId: String = "",
        messageId: String = "",
        kind: String = "",
        title: String = "",
        summary: String = "",
        version: Int64 = 1,
        createdAt: String = ""
    ) {
        self.decisionId = decisionId
        self.roomId = roomId
        self.messageId = messageId
        self.kind = kind
        self.title = title
        self.summary = summary
        self.version = version
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        decisionId = try c.decodeIfPresent(String.self, forKey: .decisionId) ?? ""
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        messageId = try c.decodeIfPresent(String.self, forKey: .messageId) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        version = try c.decodeIfPresent(Int64.self, forKey: .version) ?? 1
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }
}

public struct HelperReminderDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var routineId: String
    public var roomId: String
    public var name: String
    public var scheduleSummary: String
    public var instruction: String
    public var enabled: Bool
    public var revision: Int64
    public var nextRunAt: String?
    public var pausedByArchive: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case routineId = "routine_id"
        case roomId = "room_id"
        case name
        case scheduleSummary = "schedule_summary"
        case instruction, enabled, revision
        case nextRunAt = "next_run_at"
        case pausedByArchive = "paused_by_archive"
    }

    public init(
        id: String = "",
        routineId: String = "",
        roomId: String = "",
        name: String = "",
        scheduleSummary: String = "",
        instruction: String = "",
        enabled: Bool = false,
        revision: Int64 = 1,
        nextRunAt: String? = nil,
        pausedByArchive: Bool = false
    ) {
        self.id = id
        self.routineId = routineId
        self.roomId = roomId
        self.name = name
        self.scheduleSummary = scheduleSummary
        self.instruction = instruction
        self.enabled = enabled
        self.revision = revision
        self.nextRunAt = nextRunAt
        self.pausedByArchive = pausedByArchive
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        routineId = try c.decodeIfPresent(String.self, forKey: .routineId) ?? ""
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        scheduleSummary = try c.decodeIfPresent(String.self, forKey: .scheduleSummary) ?? ""
        instruction = try c.decodeIfPresent(String.self, forKey: .instruction) ?? ""
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? false
        revision = try c.decodeIfPresent(Int64.self, forKey: .revision) ?? 1
        nextRunAt = try c.decodeIfPresent(String.self, forKey: .nextRunAt)
        pausedByArchive = try c.decodeIfPresent(Bool.self, forKey: .pausedByArchive) ?? false
    }
}

public struct HelperSourceNoteDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var documentId: String
    public var title: String
    public var content: String
    public var citation: String
    public var originRoomId: String
    public var originMessageId: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case documentId = "document_id"
        case title, content, citation
        case originRoomId = "origin_room_id"
        case originMessageId = "origin_message_id"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        documentId: String = "",
        title: String = "",
        content: String = "",
        citation: String = "",
        originRoomId: String = "",
        originMessageId: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.documentId = documentId
        self.title = title
        self.content = content
        self.citation = citation
        self.originRoomId = originRoomId
        self.originMessageId = originMessageId
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        documentId = try c.decodeIfPresent(String.self, forKey: .documentId) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        content = try c.decodeIfPresent(String.self, forKey: .content) ?? ""
        citation = try c.decodeIfPresent(String.self, forKey: .citation) ?? ""
        originRoomId = try c.decodeIfPresent(String.self, forKey: .originRoomId) ?? ""
        originMessageId = try c.decodeIfPresent(String.self, forKey: .originMessageId) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }
}

public struct HelperRecoveredDraftDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var tenantId: String
    public var helperId: String
    public var roomId: String
    public var idempotencyKey: String
    public var text: String
    public var reasonCode: String
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case helperId = "helper_id"
        case roomId = "room_id"
        case idempotencyKey = "idempotency_key"
        case text
        case reasonCode = "reason_code"
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        helperId: String = "",
        roomId: String = "",
        idempotencyKey: String = "",
        text: String = "",
        reasonCode: String = "helper_archived",
        createdAt: String = ""
    ) {
        self.id = id
        self.tenantId = tenantId
        self.helperId = helperId
        self.roomId = roomId
        self.idempotencyKey = idempotencyKey
        self.text = text
        self.reasonCode = reasonCode
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        tenantId = try c.decodeIfPresent(String.self, forKey: .tenantId) ?? ""
        helperId = try c.decodeIfPresent(String.self, forKey: .helperId) ?? ""
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        idempotencyKey = try c.decodeIfPresent(String.self, forKey: .idempotencyKey) ?? ""
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        reasonCode = try c.decodeIfPresent(String.self, forKey: .reasonCode) ?? "helper_archived"
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }
}

public struct HelperDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var tenantId: String
    public var agentId: String
    public var roomId: String
    public var name: String
    public var kind: String
    public var description: String
    public var rule: String
    public var avatarKey: String
    public var avatarImageUrl: String
    public var archivedAt: String?
    public var readOnly: Bool
    public var activeGoalCount: Int
    public var runningCount: Int
    public var pendingDecisionCount: Int
    public var activeReminderCount: Int
    public var sourceCount: Int
    public var latestSummary: String
    public var updatedAt: String
    public var goals: [HelperGoalDTO]
    public var pendingDecisions: [HelperPendingDecisionDTO]
    public var reminders: [HelperReminderDTO]
    public var sources: [HelperSourceNoteDTO]
    public var confirmedLessons: [String]
    public var collaborationRooms: [HelperCollaborationRoomDTO]
    public var recoveredDrafts: [HelperRecoveredDraftDTO]
    public var canDelete: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case agentId = "agent_id"
        case roomId = "room_id"
        case name, kind, description, rule
        case avatarKey = "avatar_key"
        case avatarImageUrl = "avatar_image_url"
        case archivedAt = "archived_at"
        case readOnly = "read_only"
        case activeGoalCount = "active_goal_count"
        case runningCount = "running_count"
        case pendingDecisionCount = "pending_decision_count"
        case activeReminderCount = "active_reminder_count"
        case sourceCount = "source_count"
        case latestSummary = "latest_summary"
        case updatedAt = "updated_at"
        case goals
        case pendingDecisions = "pending_decisions"
        case reminders, sources
        case confirmedLessons = "confirmed_lessons"
        case collaborationRooms = "collaboration_rooms"
        case recoveredDrafts = "recovered_drafts"
        case canDelete = "can_delete"
    }

    public init(
        id: String = "",
        tenantId: String = "",
        agentId: String = "",
        roomId: String = "",
        name: String = "",
        kind: String = "goal",
        description: String = "",
        rule: String = "",
        avatarKey: String = "",
        avatarImageUrl: String = "",
        archivedAt: String? = nil,
        readOnly: Bool = false,
        activeGoalCount: Int = 0,
        runningCount: Int = 0,
        pendingDecisionCount: Int = 0,
        activeReminderCount: Int = 0,
        sourceCount: Int = 0,
        latestSummary: String = "",
        updatedAt: String = "",
        goals: [HelperGoalDTO] = [],
        pendingDecisions: [HelperPendingDecisionDTO] = [],
        reminders: [HelperReminderDTO] = [],
        sources: [HelperSourceNoteDTO] = [],
        confirmedLessons: [String] = [],
        collaborationRooms: [HelperCollaborationRoomDTO] = [],
        recoveredDrafts: [HelperRecoveredDraftDTO] = [],
        canDelete: Bool = true
    ) {
        self.id = id
        self.tenantId = tenantId
        self.agentId = agentId
        self.roomId = roomId
        self.name = name
        self.kind = kind
        self.description = description
        self.rule = rule
        self.avatarKey = avatarKey
        self.avatarImageUrl = avatarImageUrl
        self.archivedAt = archivedAt
        self.readOnly = readOnly
        self.activeGoalCount = activeGoalCount
        self.runningCount = runningCount
        self.pendingDecisionCount = pendingDecisionCount
        self.activeReminderCount = activeReminderCount
        self.sourceCount = sourceCount
        self.latestSummary = latestSummary
        self.updatedAt = updatedAt
        self.goals = goals
        self.pendingDecisions = pendingDecisions
        self.reminders = reminders
        self.sources = sources
        self.confirmedLessons = confirmedLessons
        self.collaborationRooms = collaborationRooms
        self.recoveredDrafts = recoveredDrafts
        self.canDelete = canDelete
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        tenantId = try c.decodeIfPresent(String.self, forKey: .tenantId) ?? ""
        agentId = try c.decodeIfPresent(String.self, forKey: .agentId) ?? ""
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "goal"
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        rule = try c.decodeIfPresent(String.self, forKey: .rule) ?? ""
        avatarKey = try c.decodeIfPresent(String.self, forKey: .avatarKey) ?? ""
        avatarImageUrl = try c.decodeIfPresent(String.self, forKey: .avatarImageUrl) ?? ""
        archivedAt = try c.decodeIfPresent(String.self, forKey: .archivedAt)
        readOnly = try c.decodeIfPresent(Bool.self, forKey: .readOnly) ?? false
        activeGoalCount = try c.decodeIfPresent(Int.self, forKey: .activeGoalCount) ?? 0
        runningCount = try c.decodeIfPresent(Int.self, forKey: .runningCount) ?? 0
        pendingDecisionCount = try c.decodeIfPresent(Int.self, forKey: .pendingDecisionCount) ?? 0
        activeReminderCount = try c.decodeIfPresent(Int.self, forKey: .activeReminderCount) ?? 0
        sourceCount = try c.decodeIfPresent(Int.self, forKey: .sourceCount) ?? 0
        latestSummary = try c.decodeIfPresent(String.self, forKey: .latestSummary) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        goals = try c.decodeIfPresent([HelperGoalDTO].self, forKey: .goals) ?? []
        pendingDecisions = try c.decodeIfPresent([HelperPendingDecisionDTO].self, forKey: .pendingDecisions) ?? []
        reminders = try c.decodeIfPresent([HelperReminderDTO].self, forKey: .reminders) ?? []
        sources = try c.decodeIfPresent([HelperSourceNoteDTO].self, forKey: .sources) ?? []
        confirmedLessons = try c.decodeIfPresent([String].self, forKey: .confirmedLessons) ?? []
        collaborationRooms = try c.decodeIfPresent([HelperCollaborationRoomDTO].self, forKey: .collaborationRooms) ?? []
        recoveredDrafts = try c.decodeIfPresent([HelperRecoveredDraftDTO].self, forKey: .recoveredDrafts) ?? []
        canDelete = try c.decodeIfPresent(Bool.self, forKey: .canDelete) ?? true
    }

    public var isArchived: Bool {
        !(archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) || readOnly
    }

    public var removableCollaborations: [HelperCollaborationRoomDTO] {
        collaborationRooms.filter { !$0.isPrimaryDm && $0.canRemove }
    }
}

public struct HelpersScopeDTO: Codable, Sendable, Equatable {
    public var helpers: [HelperDTO]
    public var recoveredDrafts: [HelperRecoveredDraftDTO]
    public var actorAvatars: [String: ResolvedAvatarDTO]
    public var offline: Bool
    public var hostId: String
    public var tenantId: String

    enum CodingKeys: String, CodingKey {
        case helpers
        case recoveredDrafts = "recovered_drafts"
        case actorAvatars = "actor_avatars"
        case offline
        case hostId = "host_id"
        case tenantId = "tenant_id"
    }

    public init(
        helpers: [HelperDTO] = [],
        recoveredDrafts: [HelperRecoveredDraftDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:],
        offline: Bool = false,
        hostId: String = "",
        tenantId: String = ""
    ) {
        self.helpers = helpers
        self.recoveredDrafts = recoveredDrafts
        self.actorAvatars = actorAvatars
        self.offline = offline
        self.hostId = hostId
        self.tenantId = tenantId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        helpers = try c.decodeIfPresent([HelperDTO].self, forKey: .helpers) ?? []
        recoveredDrafts = try c.decodeIfPresent([HelperRecoveredDraftDTO].self, forKey: .recoveredDrafts) ?? []
        actorAvatars = try c.decodeIfPresent([String: ResolvedAvatarDTO].self, forKey: .actorAvatars) ?? [:]
        offline = try c.decodeIfPresent(Bool.self, forKey: .offline) ?? false
        hostId = try c.decodeIfPresent(String.self, forKey: .hostId) ?? ""
        tenantId = try c.decodeIfPresent(String.self, forKey: .tenantId) ?? ""
    }
}

public struct HelperDetailDTO: Codable, Sendable, Equatable {
    public var helper: HelperDTO
    public var messages: [MessageDTO]
    public var recoveredDrafts: [HelperRecoveredDraftDTO]
    public var actorAvatars: [String: ResolvedAvatarDTO]
    public var offline: Bool

    enum CodingKeys: String, CodingKey {
        case helper, messages
        case recoveredDrafts = "recovered_drafts"
        case actorAvatars = "actor_avatars"
        case offline
    }

    public init(
        helper: HelperDTO = HelperDTO(),
        messages: [MessageDTO] = [],
        recoveredDrafts: [HelperRecoveredDraftDTO] = [],
        actorAvatars: [String: ResolvedAvatarDTO] = [:],
        offline: Bool = false
    ) {
        self.helper = helper
        self.messages = messages
        self.recoveredDrafts = recoveredDrafts
        self.actorAvatars = actorAvatars
        self.offline = offline
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        helper = try c.decodeIfPresent(HelperDTO.self, forKey: .helper) ?? HelperDTO()
        messages = try c.decodeIfPresent([MessageDTO].self, forKey: .messages) ?? []
        recoveredDrafts = try c.decodeIfPresent([HelperRecoveredDraftDTO].self, forKey: .recoveredDrafts) ?? []
        actorAvatars = try c.decodeIfPresent([String: ResolvedAvatarDTO].self, forKey: .actorAvatars) ?? [:]
        offline = try c.decodeIfPresent(Bool.self, forKey: .offline) ?? false
    }
}

public struct HelperMatchCandidateDTO: Codable, Sendable, Equatable {
    public var helperId: String
    public var name: String
    public var kind: String
    public var score: Double
    public var reason: String

    enum CodingKeys: String, CodingKey {
        case helperId = "helper_id"
        case name, kind, score, reason
    }

    public init(
        helperId: String = "",
        name: String = "",
        kind: String = "goal",
        score: Double = 0,
        reason: String = ""
    ) {
        self.helperId = helperId
        self.name = name
        self.kind = kind
        self.score = score
        self.reason = reason
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        helperId = try c.decodeIfPresent(String.self, forKey: .helperId) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "goal"
        score = try c.decodeIfPresent(Double.self, forKey: .score) ?? 0
        reason = try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
    }
}

public struct HelperRecommendationDTO: Codable, Sendable, Equatable {
    public var recommendedKind: String
    public var suggestedName: String
    public var followUpKey: String
    public var manualOverride: Bool
    public var match: HelperMatchCandidateDTO?

    enum CodingKeys: String, CodingKey {
        case recommendedKind = "recommended_kind"
        case suggestedName = "suggested_name"
        case followUpKey = "follow_up_key"
        case manualOverride = "manual_override"
        case match
    }

    public init(
        recommendedKind: String = "goal",
        suggestedName: String = "",
        followUpKey: String = "helpers.followup.goal",
        manualOverride: Bool = false,
        match: HelperMatchCandidateDTO? = nil
    ) {
        self.recommendedKind = recommendedKind
        self.suggestedName = suggestedName
        self.followUpKey = followUpKey
        self.manualOverride = manualOverride
        self.match = match
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        recommendedKind = try c.decodeIfPresent(String.self, forKey: .recommendedKind) ?? "goal"
        suggestedName = try c.decodeIfPresent(String.self, forKey: .suggestedName) ?? ""
        followUpKey = try c.decodeIfPresent(String.self, forKey: .followUpKey) ?? "helpers.followup.goal"
        manualOverride = try c.decodeIfPresent(Bool.self, forKey: .manualOverride) ?? false
        match = try c.decodeIfPresent(HelperMatchCandidateDTO.self, forKey: .match)
    }
}

public struct HelperHandoffCandidateItemDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var detail: String
    public var sourceKind: String
    public var sourceRef: String
    public var selected: Bool

    enum CodingKeys: String, CodingKey {
        case id, title, detail
        case sourceKind = "source_kind"
        case sourceRef = "source_ref"
        case selected
    }

    public init(
        id: String = "",
        title: String = "",
        detail: String = "",
        sourceKind: String = "summary",
        sourceRef: String = "",
        selected: Bool = false
    ) {
        self.id = id
        self.title = title
        self.detail = detail
        self.sourceKind = sourceKind
        self.sourceRef = sourceRef
        self.selected = selected
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
        sourceKind = try c.decodeIfPresent(String.self, forKey: .sourceKind) ?? "summary"
        sourceRef = try c.decodeIfPresent(String.self, forKey: .sourceRef) ?? ""
        selected = try c.decodeIfPresent(Bool.self, forKey: .selected) ?? false
    }
}

public struct HelperHandoffTargetDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String { helperId }
    public var helperId: String
    public var name: String
    public var kind: String
    public var description: String
    public var rule: String
    public var summary: String
    public var updatedAt: String
    public var permitted: Bool

    enum CodingKeys: String, CodingKey {
        case helperId = "helper_id"
        case name, kind, description, rule, summary
        case updatedAt = "updated_at"
        case permitted
    }

    public init(
        helperId: String = "",
        name: String = "",
        kind: String = "goal",
        description: String = "",
        rule: String = "",
        summary: String = "",
        updatedAt: String = "",
        permitted: Bool = true
    ) {
        self.helperId = helperId
        self.name = name
        self.kind = kind
        self.description = description
        self.rule = rule
        self.summary = summary
        self.updatedAt = updatedAt
        self.permitted = permitted
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        helperId = try c.decodeIfPresent(String.self, forKey: .helperId) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "goal"
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        rule = try c.decodeIfPresent(String.self, forKey: .rule) ?? ""
        summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        permitted = try c.decodeIfPresent(Bool.self, forKey: .permitted) ?? true
    }
}

public struct HelperCompletionPreviewDTO: Codable, Sendable, Equatable {
    public var helperId: String
    public var goalId: String
    public var goalTitle: String
    public var recap: String
    public var canComplete: Bool
    public var blockedReason: String
    public var previewSource: String
    public var previewToken: String
    public var items: [HelperHandoffCandidateItemDTO]
    public var targets: [HelperHandoffTargetDTO]
    public var staysActiveNote: Bool

    enum CodingKeys: String, CodingKey {
        case helperId = "helper_id"
        case goalId = "goal_id"
        case goalTitle = "goal_title"
        case recap
        case canComplete = "can_complete"
        case blockedReason = "blocked_reason"
        case previewSource = "preview_source"
        case previewToken = "preview_token"
        case items, targets
        case staysActiveNote = "stays_active_note"
    }

    public init(
        helperId: String = "",
        goalId: String = "",
        goalTitle: String = "",
        recap: String = "",
        canComplete: Bool = true,
        blockedReason: String = "",
        previewSource: String = "",
        previewToken: String = "",
        items: [HelperHandoffCandidateItemDTO] = [],
        targets: [HelperHandoffTargetDTO] = [],
        staysActiveNote: Bool = true
    ) {
        self.helperId = helperId
        self.goalId = goalId
        self.goalTitle = goalTitle
        self.recap = recap
        self.canComplete = canComplete
        self.blockedReason = blockedReason
        self.previewSource = previewSource
        self.previewToken = previewToken
        self.items = items
        self.targets = targets
        self.staysActiveNote = staysActiveNote
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        helperId = try c.decodeIfPresent(String.self, forKey: .helperId) ?? ""
        goalId = try c.decodeIfPresent(String.self, forKey: .goalId) ?? ""
        goalTitle = try c.decodeIfPresent(String.self, forKey: .goalTitle) ?? ""
        recap = try c.decodeIfPresent(String.self, forKey: .recap) ?? ""
        canComplete = try c.decodeIfPresent(Bool.self, forKey: .canComplete) ?? true
        blockedReason = try c.decodeIfPresent(String.self, forKey: .blockedReason) ?? ""
        previewSource = try c.decodeIfPresent(String.self, forKey: .previewSource) ?? ""
        previewToken = try c.decodeIfPresent(String.self, forKey: .previewToken) ?? ""
        items = try c.decodeIfPresent([HelperHandoffCandidateItemDTO].self, forKey: .items) ?? []
        targets = try c.decodeIfPresent([HelperHandoffTargetDTO].self, forKey: .targets) ?? []
        staysActiveNote = try c.decodeIfPresent(Bool.self, forKey: .staysActiveNote) ?? true
    }
}

public struct HelperArchiveDispositionDTO: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var labelKey: String
    public var destructive: Bool

    enum CodingKeys: String, CodingKey {
        case id
        case labelKey = "label_key"
        case destructive
    }

    public init(id: String = "", labelKey: String = "", destructive: Bool = false) {
        self.id = id
        self.labelKey = labelKey
        self.destructive = destructive
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        labelKey = try c.decodeIfPresent(String.self, forKey: .labelKey) ?? ""
        destructive = try c.decodeIfPresent(Bool.self, forKey: .destructive) ?? false
    }
}

public struct HelperArchiveImpactDTO: Codable, Sendable, Equatable {
    public var helperId: String
    public var helperName: String
    public var kind: String
    public var runningCount: Int
    public var runningItems: [String]
    public var incompleteGoalCount: Int
    public var incompleteGoals: [String]
    public var pendingDecisionCount: Int
    public var activeReminderCount: Int
    public var activeReminders: [String]
    public var collaborationRoomCount: Int
    public var canArchiveImmediately: Bool
    public var dispositions: [HelperArchiveDispositionDTO]

    enum CodingKeys: String, CodingKey {
        case helperId = "helper_id"
        case helperName = "helper_name"
        case kind
        case runningCount = "running_count"
        case runningItems = "running_items"
        case incompleteGoalCount = "incomplete_goal_count"
        case incompleteGoals = "incomplete_goals"
        case pendingDecisionCount = "pending_decision_count"
        case activeReminderCount = "active_reminder_count"
        case activeReminders = "active_reminders"
        case collaborationRoomCount = "collaboration_room_count"
        case canArchiveImmediately = "can_archive_immediately"
        case dispositions
    }

    public init(
        helperId: String = "",
        helperName: String = "",
        kind: String = "goal",
        runningCount: Int = 0,
        runningItems: [String] = [],
        incompleteGoalCount: Int = 0,
        incompleteGoals: [String] = [],
        pendingDecisionCount: Int = 0,
        activeReminderCount: Int = 0,
        activeReminders: [String] = [],
        collaborationRoomCount: Int = 0,
        canArchiveImmediately: Bool = true,
        dispositions: [HelperArchiveDispositionDTO] = []
    ) {
        self.helperId = helperId
        self.helperName = helperName
        self.kind = kind
        self.runningCount = runningCount
        self.runningItems = runningItems
        self.incompleteGoalCount = incompleteGoalCount
        self.incompleteGoals = incompleteGoals
        self.pendingDecisionCount = pendingDecisionCount
        self.activeReminderCount = activeReminderCount
        self.activeReminders = activeReminders
        self.collaborationRoomCount = collaborationRoomCount
        self.canArchiveImmediately = canArchiveImmediately
        self.dispositions = dispositions
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        helperId = try c.decodeIfPresent(String.self, forKey: .helperId) ?? ""
        helperName = try c.decodeIfPresent(String.self, forKey: .helperName) ?? ""
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "goal"
        runningCount = try c.decodeIfPresent(Int.self, forKey: .runningCount) ?? 0
        runningItems = try c.decodeIfPresent([String].self, forKey: .runningItems) ?? []
        incompleteGoalCount = try c.decodeIfPresent(Int.self, forKey: .incompleteGoalCount) ?? 0
        incompleteGoals = try c.decodeIfPresent([String].self, forKey: .incompleteGoals) ?? []
        pendingDecisionCount = try c.decodeIfPresent(Int.self, forKey: .pendingDecisionCount) ?? 0
        activeReminderCount = try c.decodeIfPresent(Int.self, forKey: .activeReminderCount) ?? 0
        activeReminders = try c.decodeIfPresent([String].self, forKey: .activeReminders) ?? []
        collaborationRoomCount = try c.decodeIfPresent(Int.self, forKey: .collaborationRoomCount) ?? 0
        canArchiveImmediately = try c.decodeIfPresent(Bool.self, forKey: .canArchiveImmediately) ?? true
        dispositions = try c.decodeIfPresent([HelperArchiveDispositionDTO].self, forKey: .dispositions) ?? []
    }
}
