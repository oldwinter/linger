import Foundation

// MARK: - Library Documents DTOs (1:1 with mobile/corebridge/docs_actions.go)

public enum DocsTreeView: String, CaseIterable, Codable, Sendable, Identifiable {
    case my = "my"
    case shared = "shared"
    case room = "room"

    public var id: String { rawValue }
    public var wireValue: String { rawValue }

    public static func fromWire(_ raw: String?) -> DocsTreeView {
        let norm = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return DocsTreeView(rawValue: norm) ?? .my
    }
}

public enum DocMediaKind: String, CaseIterable, Codable, Sendable {
    case markdown = "markdown"
    case code = "code"
    case image = "image"
    case html = "html"
    case binary = "binary"

    public var wireValue: String { rawValue }
}

public struct DocVersionRefDTO: Codable, Sendable, Equatable, Hashable {
    public let id: String
    public let versionNumber: Int
    public let sha256: String

    enum CodingKeys: String, CodingKey {
        case id
        case versionNumber = "version_number"
        case sha256
    }

    public init(id: String = "", versionNumber: Int = 0, sha256: String = "") {
        self.id = id
        self.versionNumber = versionNumber
        self.sha256 = sha256
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.versionNumber = (try? c.decode(Int.self, forKey: .versionNumber)) ?? 0
        self.sha256 = (try? c.decode(String.self, forKey: .sha256)) ?? ""
    }
}

public struct DocItemDTO: Codable, Sendable, Equatable, Identifiable, Hashable {
    public let id: String
    public let tenantId: String
    public var title: String
    public let format: String
    public let representationFormat: String
    public let status: String
    public let canEditNativeContent: Bool
    public let createdAt: String
    public var updatedAt: String
    public var currentVersionId: String?
    public let currentVersion: DocVersionRefDTO?

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case title
        case format
        case representationFormat = "representation_format"
        case status
        case canEditNativeContent = "can_edit_native_content"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case currentVersionId = "current_version_id"
        case currentVersion = "current_version"
    }

    public var displayFormat: String {
        let f = format.trimmingCharacters(in: .whitespacesAndNewlines)
        if !f.isEmpty { return f }
        let r = representationFormat.trimmingCharacters(in: .whitespacesAndNewlines)
        return r.isEmpty ? "doc" : r
    }

    public var effectiveVersionId: String? {
        if let v = currentVersionId?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            return v
        }
        if let v = currentVersion?.id.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            return v
        }
        return nil
    }

    public init(
        id: String = "",
        tenantId: String = "",
        title: String = "",
        format: String = "",
        representationFormat: String = "",
        status: String = "",
        canEditNativeContent: Bool = false,
        createdAt: String = "",
        updatedAt: String = "",
        currentVersionId: String? = nil,
        currentVersion: DocVersionRefDTO? = nil
    ) {
        self.id = id
        self.tenantId = tenantId
        self.title = title
        self.format = format
        self.representationFormat = representationFormat
        self.status = status
        self.canEditNativeContent = canEditNativeContent
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.currentVersionId = currentVersionId
        self.currentVersion = currentVersion
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.format = (try? c.decode(String.self, forKey: .format)) ?? ""
        self.representationFormat = (try? c.decode(String.self, forKey: .representationFormat)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.canEditNativeContent = (try? c.decode(Bool.self, forKey: .canEditNativeContent)) ?? false
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
        self.currentVersionId = try? c.decodeIfPresent(String.self, forKey: .currentVersionId)
        self.currentVersion = try? c.decodeIfPresent(DocVersionRefDTO.self, forKey: .currentVersion)
    }
}

public struct DocTreeNodeDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let nodeKind: String
    public let parentId: String?
    public let sortKey: String
    public var name: String
    public let documentId: String
    public var document: DocItemDTO?
    public let createdAt: String
    public var updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case nodeKind = "node_kind"
        case parentId = "parent_id"
        case sortKey = "sort_key"
        case name
        case documentId = "document_id"
        case document
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public var isFolder: Bool {
        nodeKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "folder"
    }

    public init(
        id: String = "",
        nodeKind: String = "",
        parentId: String? = nil,
        sortKey: String = "",
        name: String = "",
        documentId: String = "",
        document: DocItemDTO? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.nodeKind = nodeKind
        self.parentId = parentId
        self.sortKey = sortKey
        self.name = name
        self.documentId = documentId
        self.document = document
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.nodeKind = (try? c.decode(String.self, forKey: .nodeKind)) ?? ""
        self.parentId = try? c.decodeIfPresent(String.self, forKey: .parentId)
        self.sortKey = (try? c.decode(String.self, forKey: .sortKey)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.documentId = (try? c.decode(String.self, forKey: .documentId)) ?? ""
        self.document = try? c.decodeIfPresent(DocItemDTO.self, forKey: .document)
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct DocsTreeResponseDTO: Codable, Sendable, Equatable {
    public let view: String
    public let roomId: String
    public var nodes: [DocTreeNodeDTO]
    public var documents: [DocItemDTO]
    public let fallbackUsed: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case view
        case roomId = "room_id"
        case nodes
        case documents
        case fallbackUsed = "fallback_used"
        case demo
    }

    public init(
        view: String = "my",
        roomId: String = "",
        nodes: [DocTreeNodeDTO] = [],
        documents: [DocItemDTO] = [],
        fallbackUsed: Bool = false,
        demo: Bool = false
    ) {
        self.view = view
        self.roomId = roomId
        self.nodes = nodes
        self.documents = documents
        self.fallbackUsed = fallbackUsed
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.view = (try? c.decode(String.self, forKey: .view)) ?? "my"
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.nodes = (try? c.decode([DocTreeNodeDTO].self, forKey: .nodes)) ?? []
        self.documents = (try? c.decode([DocItemDTO].self, forKey: .documents)) ?? []
        self.fallbackUsed = (try? c.decode(Bool.self, forKey: .fallbackUsed)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct DocVersionDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let documentId: String
    public let versionNumber: Int
    public let filename: String
    public let mediaType: String
    public let representationFormat: String
    public let sizeBytes: Int64
    public let sha256: String
    public let source: String
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case documentId = "document_id"
        case versionNumber = "version_number"
        case filename
        case mediaType = "media_type"
        case representationFormat = "representation_format"
        case sizeBytes = "size_bytes"
        case sha256
        case source
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        documentId: String = "",
        versionNumber: Int = 0,
        filename: String = "",
        mediaType: String = "",
        representationFormat: String = "",
        sizeBytes: Int64 = 0,
        sha256: String = "",
        source: String = "",
        createdAt: String = ""
    ) {
        self.id = id
        self.documentId = documentId
        self.versionNumber = versionNumber
        self.filename = filename
        self.mediaType = mediaType
        self.representationFormat = representationFormat
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.source = source
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.documentId = (try? c.decode(String.self, forKey: .documentId)) ?? ""
        self.versionNumber = (try? c.decode(Int.self, forKey: .versionNumber)) ?? 0
        self.filename = (try? c.decode(String.self, forKey: .filename)) ?? ""
        self.mediaType = (try? c.decode(String.self, forKey: .mediaType)) ?? ""
        self.representationFormat = (try? c.decode(String.self, forKey: .representationFormat)) ?? ""
        self.sizeBytes = (try? c.decode(Int64.self, forKey: .sizeBytes)) ?? 0
        self.sha256 = (try? c.decode(String.self, forKey: .sha256)) ?? ""
        self.source = (try? c.decode(String.self, forKey: .source)) ?? ""
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct DocHistoryActorDTO: Codable, Sendable, Equatable {
    public let actorId: String
    public let id: String
    public let displayName: String

    enum CodingKeys: String, CodingKey {
        case actorId = "actor_id"
        case id
        case displayName = "display_name"
    }

    public init(actorId: String = "", id: String = "", displayName: String = "") {
        self.actorId = actorId
        self.id = id
        self.displayName = displayName
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.actorId = (try? c.decode(String.self, forKey: .actorId)) ?? ""
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
    }
}

public struct DocHistoryEntryDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let documentId: String
    public let revisionId: String
    public let persistedSeq: Int64
    public let trigger: String
    public let createdBy: DocHistoryActorDTO
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case documentId = "document_id"
        case revisionId = "revision_id"
        case persistedSeq = "persisted_seq"
        case trigger
        case createdBy = "created_by"
        case createdAt = "created_at"
    }

    public init(
        id: String = "",
        documentId: String = "",
        revisionId: String = "",
        persistedSeq: Int64 = 0,
        trigger: String = "",
        createdBy: DocHistoryActorDTO = DocHistoryActorDTO(),
        createdAt: String = ""
    ) {
        self.id = id
        self.documentId = documentId
        self.revisionId = revisionId
        self.persistedSeq = persistedSeq
        self.trigger = trigger
        self.createdBy = createdBy
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.documentId = (try? c.decode(String.self, forKey: .documentId)) ?? ""
        self.revisionId = (try? c.decode(String.self, forKey: .revisionId)) ?? ""
        self.persistedSeq = (try? c.decode(Int64.self, forKey: .persistedSeq)) ?? 0
        self.trigger = (try? c.decode(String.self, forKey: .trigger)) ?? ""
        self.createdBy = (try? c.decode(DocHistoryActorDTO.self, forKey: .createdBy)) ?? DocHistoryActorDTO()
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct DocCommentDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let body: String
    public let author: ActorRefDTO
    public let createdAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, body, author
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        body: String = "",
        author: ActorRefDTO = ActorRefDTO(),
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.body = body
        self.author = author
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.body = (try? c.decode(String.self, forKey: .body)) ?? ""
        self.author = (try? c.decode(ActorRefDTO.self, forKey: .author)) ?? ActorRefDTO()
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct DocCommentThreadDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let documentId: String
    public let anchorStatus: String
    public var resolved: Bool
    public let createdBy: ActorRefDTO
    public var comments: [DocCommentDTO]
    public let createdAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case documentId = "document_id"
        case anchorStatus = "anchor_status"
        case resolved
        case createdBy = "created_by"
        case comments
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        documentId: String = "",
        anchorStatus: String = "",
        resolved: Bool = false,
        createdBy: ActorRefDTO = ActorRefDTO(),
        comments: [DocCommentDTO] = [],
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.documentId = documentId
        self.anchorStatus = anchorStatus
        self.resolved = resolved
        self.createdBy = createdBy
        self.comments = comments
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.documentId = (try? c.decode(String.self, forKey: .documentId)) ?? ""
        self.anchorStatus = (try? c.decode(String.self, forKey: .anchorStatus)) ?? ""
        self.resolved = (try? c.decode(Bool.self, forKey: .resolved)) ?? false
        self.createdBy = (try? c.decode(ActorRefDTO.self, forKey: .createdBy)) ?? ActorRefDTO()
        self.comments = (try? c.decode([DocCommentDTO].self, forKey: .comments)) ?? []
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct DocContentDTO: Codable, Sendable, Equatable {
    public let kind: String
    public let mime: String
    public var text: String
    public let localPath: String
    public var sizeBytes: Int64
    public var truncated: Bool
    public var versionId: String
    public var filename: String

    enum CodingKeys: String, CodingKey {
        case kind, mime, text
        case localPath = "local_path"
        case sizeBytes = "size_bytes"
        case truncated
        case versionId = "version_id"
        case filename
    }

    public init(
        kind: String = "",
        mime: String = "",
        text: String = "",
        localPath: String = "",
        sizeBytes: Int64 = 0,
        truncated: Bool = false,
        versionId: String = "",
        filename: String = ""
    ) {
        self.kind = kind
        self.mime = mime
        self.text = text
        self.localPath = localPath
        self.sizeBytes = sizeBytes
        self.truncated = truncated
        self.versionId = versionId
        self.filename = filename
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.mime = (try? c.decode(String.self, forKey: .mime)) ?? ""
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.localPath = (try? c.decode(String.self, forKey: .localPath)) ?? ""
        self.sizeBytes = (try? c.decode(Int64.self, forKey: .sizeBytes)) ?? 0
        self.truncated = (try? c.decode(Bool.self, forKey: .truncated)) ?? false
        self.versionId = (try? c.decode(String.self, forKey: .versionId)) ?? ""
        self.filename = (try? c.decode(String.self, forKey: .filename)) ?? ""
    }
}

public struct DocDetailErrorsDTO: Codable, Sendable, Equatable {
    public let document: String
    public let content: String
    public let versions: String
    public let history: String
    public let comments: String

    public var hasAny: Bool {
        !document.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !versions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !history.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !comments.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public init(
        document: String = "",
        content: String = "",
        versions: String = "",
        history: String = "",
        comments: String = ""
    ) {
        self.document = document
        self.content = content
        self.versions = versions
        self.history = history
        self.comments = comments
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.document = (try? c.decode(String.self, forKey: .document)) ?? ""
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.versions = (try? c.decode(String.self, forKey: .versions)) ?? ""
        self.history = (try? c.decode(String.self, forKey: .history)) ?? ""
        self.comments = (try? c.decode(String.self, forKey: .comments)) ?? ""
    }
}

public struct DocDetailDTO: Codable, Sendable, Equatable {
    public let docId: String
    public var document: DocItemDTO?
    public var content: DocContentDTO?
    public var versions: [DocVersionDTO]
    public var history: [DocHistoryEntryDTO]
    public var comments: [DocCommentThreadDTO]
    public let errors: DocDetailErrorsDTO
    public let demo: Bool
    public var currentVersionId: String?

    enum CodingKeys: String, CodingKey {
        case docId = "doc_id"
        case document, content, versions, history, comments, errors, demo
        case currentVersionId = "current_version_id"
    }

    public func effectiveCurrentVersionId() -> String {
        if let v = currentVersionId?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty { return v }
        if let v = document?.currentVersionId?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty { return v }
        if let v = document?.currentVersion?.id.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty { return v }
        if let v = content?.versionId.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty { return v }
        if let v = versions.max(by: { $0.versionNumber < $1.versionNumber })?.id.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty {
            return v
        }
        return versions.first?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    public init(
        docId: String = "",
        document: DocItemDTO? = nil,
        content: DocContentDTO? = nil,
        versions: [DocVersionDTO] = [],
        history: [DocHistoryEntryDTO] = [],
        comments: [DocCommentThreadDTO] = [],
        errors: DocDetailErrorsDTO = DocDetailErrorsDTO(),
        demo: Bool = false,
        currentVersionId: String? = nil
    ) {
        self.docId = docId
        self.document = document
        self.content = content
        self.versions = versions
        self.history = history
        self.comments = comments
        self.errors = errors
        self.demo = demo
        self.currentVersionId = currentVersionId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.docId = (try? c.decode(String.self, forKey: .docId)) ?? ""
        self.document = try? c.decodeIfPresent(DocItemDTO.self, forKey: .document)
        self.content = try? c.decodeIfPresent(DocContentDTO.self, forKey: .content)
        self.versions = (try? c.decode([DocVersionDTO].self, forKey: .versions)) ?? []
        self.history = (try? c.decode([DocHistoryEntryDTO].self, forKey: .history)) ?? []
        self.comments = (try? c.decode([DocCommentThreadDTO].self, forKey: .comments)) ?? []
        self.errors = (try? c.decode(DocDetailErrorsDTO.self, forKey: .errors)) ?? DocDetailErrorsDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
        self.currentVersionId = try? c.decodeIfPresent(String.self, forKey: .currentVersionId)
    }
}

public struct DocSaveContentResponseDTO: Codable, Sendable, Equatable {
    public let document: DocItemDTO?
    public let version: DocVersionDTO?
    public let content: DocContentDTO?
    public let demo: Bool

    public init(document: DocItemDTO? = nil, version: DocVersionDTO? = nil, content: DocContentDTO? = nil, demo: Bool = false) {
        self.document = document
        self.version = version
        self.content = content
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.document = try? c.decodeIfPresent(DocItemDTO.self, forKey: .document)
        self.version = try? c.decodeIfPresent(DocVersionDTO.self, forKey: .version)
        self.content = try? c.decodeIfPresent(DocContentDTO.self, forKey: .content)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct DocVersionContentResponseDTO: Codable, Sendable, Equatable {
    public let versionId: String
    public let content: DocContentDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case versionId = "version_id"
        case content, demo
    }

    public init(versionId: String = "", content: DocContentDTO = DocContentDTO(), demo: Bool = false) {
        self.versionId = versionId
        self.content = content
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.versionId = (try? c.decode(String.self, forKey: .versionId)) ?? ""
        self.content = (try? c.decode(DocContentDTO.self, forKey: .content)) ?? DocContentDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct DocPreviewSessionDTO: Codable, Sendable, Equatable {
    public let versionId: String
    public let previewUrl: String
    public let expiresAt: String
    public let html: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case versionId = "version_id"
        case previewUrl = "preview_url"
        case expiresAt = "expires_at"
        case html, demo
    }

    public init(versionId: String = "", previewUrl: String = "", expiresAt: String = "", html: String = "", demo: Bool = false) {
        self.versionId = versionId
        self.previewUrl = previewUrl
        self.expiresAt = expiresAt
        self.html = html
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.versionId = (try? c.decode(String.self, forKey: .versionId)) ?? ""
        self.previewUrl = (try? c.decode(String.self, forKey: .previewUrl)) ?? ""
        self.expiresAt = (try? c.decode(String.self, forKey: .expiresAt)) ?? ""
        self.html = (try? c.decode(String.self, forKey: .html)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct DocMutationResponseDTO: Codable, Sendable, Equatable {
    public let document: DocItemDTO
    public let demo: Bool

    public init(document: DocItemDTO = DocItemDTO(), demo: Bool = false) {
        self.document = document
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.document = (try? c.decode(DocItemDTO.self, forKey: .document)) ?? DocItemDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct DocCommentThreadMutationDTO: Codable, Sendable, Equatable {
    public let thread: DocCommentThreadDTO
    public let demo: Bool

    public init(thread: DocCommentThreadDTO = DocCommentThreadDTO(), demo: Bool = false) {
        self.thread = thread
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.thread = (try? c.decode(DocCommentThreadDTO.self, forKey: .thread)) ?? DocCommentThreadDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct DocCommentReplyMutationDTO: Codable, Sendable, Equatable {
    public let threadId: String
    public let comment: DocCommentDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case threadId = "thread_id"
        case comment, demo
    }

    public init(threadId: String = "", comment: DocCommentDTO = DocCommentDTO(), demo: Bool = false) {
        self.threadId = threadId
        self.comment = comment
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.threadId = (try? c.decode(String.self, forKey: .threadId)) ?? ""
        self.comment = (try? c.decode(DocCommentDTO.self, forKey: .comment)) ?? DocCommentDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Personal Wiki & Memory DTOs (1:1 with mobile/corebridge/wiki_memory_actions.go)

public struct PersonalWikiDTO: Codable, Sendable, Equatable {
    public let id: String?
    public let tenantId: String
    public let ownerActorId: String
    public let state: String
    public let publishedGeneration: Int64
    public let currentRevisionId: String?
    public let latestRefreshId: String?
    public let previewRevision: Int64?
    public let failureReason: String?
    public let createdAt: String?
    public let updatedAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case tenantId = "tenant_id"
        case ownerActorId = "owner_actor_id"
        case state
        case publishedGeneration = "published_generation"
        case currentRevisionId = "current_revision_id"
        case latestRefreshId = "latest_refresh_id"
        case previewRevision = "preview_revision"
        case failureReason = "failure_reason"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(
        id: String? = nil,
        tenantId: String = "",
        ownerActorId: String = "",
        state: String = "uninitialized",
        publishedGeneration: Int64 = 0,
        currentRevisionId: String? = nil,
        latestRefreshId: String? = nil,
        previewRevision: Int64? = nil,
        failureReason: String? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil
    ) {
        self.id = id
        self.tenantId = tenantId
        self.ownerActorId = ownerActorId
        self.state = state
        self.publishedGeneration = publishedGeneration
        self.currentRevisionId = currentRevisionId
        self.latestRefreshId = latestRefreshId
        self.previewRevision = previewRevision
        self.failureReason = failureReason
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try? c.decodeIfPresent(String.self, forKey: .id)
        self.tenantId = (try? c.decode(String.self, forKey: .tenantId)) ?? ""
        self.ownerActorId = (try? c.decode(String.self, forKey: .ownerActorId)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? "uninitialized"
        self.publishedGeneration = (try? c.decode(Int64.self, forKey: .publishedGeneration)) ?? 0
        self.currentRevisionId = try? c.decodeIfPresent(String.self, forKey: .currentRevisionId)
        self.latestRefreshId = try? c.decodeIfPresent(String.self, forKey: .latestRefreshId)
        self.previewRevision = try? c.decodeIfPresent(Int64.self, forKey: .previewRevision)
        self.failureReason = try? c.decodeIfPresent(String.self, forKey: .failureReason)
        self.createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
        self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    }
}

public struct WikiGraphNodeDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let category: String
    public let description: String
    public let body: String
    public let tags: [String]
    public let links: [String]
    public let backlinks: [String]
    public let size: Int

    public var normalizedCategory: String {
        let trimmed = category.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Other" : trimmed
    }

    public init(
        id: String = "",
        title: String = "",
        category: String = "",
        description: String = "",
        body: String = "",
        tags: [String] = [],
        links: [String] = [],
        backlinks: [String] = [],
        size: Int = 0
    ) {
        self.id = id
        self.title = title
        self.category = category
        self.description = description
        self.body = body
        self.tags = tags
        self.links = links
        self.backlinks = backlinks
        self.size = size
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.category = (try? c.decode(String.self, forKey: .category)) ?? ""
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.body = (try? c.decode(String.self, forKey: .body)) ?? ""
        self.tags = (try? c.decode([String].self, forKey: .tags)) ?? []
        self.links = (try? c.decode([String].self, forKey: .links)) ?? []
        self.backlinks = (try? c.decode([String].self, forKey: .backlinks)) ?? []
        self.size = (try? c.decode(Int.self, forKey: .size)) ?? 0
    }
}

public struct WikiGraphEdgeDTO: Codable, Sendable, Equatable {
    public let source: String
    public let target: String
    public let kind: String
    public let strength: Double

    public init(source: String = "", target: String = "", kind: String = "", strength: Double = 0) {
        self.source = source
        self.target = target
        self.kind = kind
        self.strength = strength
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.source = (try? c.decode(String.self, forKey: .source)) ?? ""
        self.target = (try? c.decode(String.self, forKey: .target)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.strength = (try? c.decode(Double.self, forKey: .strength)) ?? 0
    }
}

public struct WikiGraphDataDTO: Codable, Sendable, Equatable {
    public let root: String
    public let generatedAt: String
    public let types: [String]
    public let nodes: [WikiGraphNodeDTO]
    public let edges: [WikiGraphEdgeDTO]

    public init(
        root: String = "",
        generatedAt: String = "",
        types: [String] = [],
        nodes: [WikiGraphNodeDTO] = [],
        edges: [WikiGraphEdgeDTO] = []
    ) {
        self.root = root
        self.generatedAt = generatedAt
        self.types = types
        self.nodes = nodes
        self.edges = edges
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.root = (try? c.decode(String.self, forKey: .root)) ?? ""
        self.generatedAt = (try? c.decode(String.self, forKey: .generatedAt)) ?? ""
        self.types = (try? c.decode([String].self, forKey: .types)) ?? []
        self.nodes = (try? c.decode([WikiGraphNodeDTO].self, forKey: .nodes)) ?? []
        self.edges = (try? c.decode([WikiGraphEdgeDTO].self, forKey: .edges)) ?? []
    }
}

public struct WikiLoadErrorsDTO: Codable, Sendable, Equatable {
    public let wiki: String
    public let graph: String
    public let documents: String

    public init(wiki: String = "", graph: String = "", documents: String = "") {
        self.wiki = wiki
        self.graph = graph
        self.documents = documents
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.wiki = (try? c.decode(String.self, forKey: .wiki)) ?? ""
        self.graph = (try? c.decode(String.self, forKey: .graph)) ?? ""
        self.documents = (try? c.decode(String.self, forKey: .documents)) ?? ""
    }
}

public struct WikiLoadResultDTO: Codable, Sendable, Equatable {
    public let wiki: PersonalWikiDTO?
    public let graph: WikiGraphDataDTO?
    public let documents: [DocItemDTO]
    public let previewCount: Int
    public let refreshed: Bool
    public let errors: WikiLoadErrorsDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case wiki, graph, documents
        case previewCount = "preview_count"
        case refreshed, errors, demo
    }

    public init(
        wiki: PersonalWikiDTO? = nil,
        graph: WikiGraphDataDTO? = nil,
        documents: [DocItemDTO] = [],
        previewCount: Int = 0,
        refreshed: Bool = false,
        errors: WikiLoadErrorsDTO = WikiLoadErrorsDTO(),
        demo: Bool = false
    ) {
        self.wiki = wiki
        self.graph = graph
        self.documents = documents
        self.previewCount = previewCount
        self.refreshed = refreshed
        self.errors = errors
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.wiki = try? c.decodeIfPresent(PersonalWikiDTO.self, forKey: .wiki)
        self.graph = try? c.decodeIfPresent(WikiGraphDataDTO.self, forKey: .graph)
        self.documents = (try? c.decode([DocItemDTO].self, forKey: .documents)) ?? []
        self.previewCount = (try? c.decode(Int.self, forKey: .previewCount)) ?? 0
        self.refreshed = (try? c.decode(Bool.self, forKey: .refreshed)) ?? false
        self.errors = (try? c.decode(WikiLoadErrorsDTO.self, forKey: .errors)) ?? WikiLoadErrorsDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct WikiPageNeighborDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let category: String
    public let relation: String

    public init(id: String = "", title: String = "", category: String = "", relation: String = "") {
        self.id = id
        self.title = title
        self.category = category
        self.relation = relation
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.category = (try? c.decode(String.self, forKey: .category)) ?? ""
        self.relation = (try? c.decode(String.self, forKey: .relation)) ?? ""
    }
}

public struct WikiPageResultDTO: Codable, Sendable, Equatable {
    public let id: String
    public let title: String
    public let category: String
    public let description: String
    public let path: String
    public let body: String
    public let fromPreview: Bool
    public let tags: [String]
    public let links: [String]
    public let backlinks: [String]
    public let neighbors: [WikiPageNeighborDTO]
    public let previewKeys: [String]
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case id, title, category, description, path, body
        case fromPreview = "from_preview"
        case tags, links, backlinks, neighbors
        case previewKeys = "preview_keys"
        case demo
    }

    public init(
        id: String = "",
        title: String = "",
        category: String = "",
        description: String = "",
        path: String = "",
        body: String = "",
        fromPreview: Bool = false,
        tags: [String] = [],
        links: [String] = [],
        backlinks: [String] = [],
        neighbors: [WikiPageNeighborDTO] = [],
        previewKeys: [String] = [],
        demo: Bool = false
    ) {
        self.id = id
        self.title = title
        self.category = category
        self.description = description
        self.path = path
        self.body = body
        self.fromPreview = fromPreview
        self.tags = tags
        self.links = links
        self.backlinks = backlinks
        self.neighbors = neighbors
        self.previewKeys = previewKeys
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.category = (try? c.decode(String.self, forKey: .category)) ?? ""
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.body = (try? c.decode(String.self, forKey: .body)) ?? ""
        self.fromPreview = (try? c.decode(Bool.self, forKey: .fromPreview)) ?? false
        self.tags = (try? c.decode([String].self, forKey: .tags)) ?? []
        self.links = (try? c.decode([String].self, forKey: .links)) ?? []
        self.backlinks = (try? c.decode([String].self, forKey: .backlinks)) ?? []
        self.neighbors = (try? c.decode([WikiPageNeighborDTO].self, forKey: .neighbors)) ?? []
        self.previewKeys = (try? c.decode([String].self, forKey: .previewKeys)) ?? []
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct MemoryMeetingFilesDTO: Codable, Sendable, Equatable {
    public let captureId: String
    public let recordingDocumentId: String
    public let recordingFilename: String
    public let recordingVersionId: String
    public let startedAt: String
    public let summaryPath: String?
    public let summaryReady: Bool
    public let transcriptDocumentId: String
    public let transcriptVersionId: String

    enum CodingKeys: String, CodingKey {
        case captureId = "capture_id"
        case recordingDocumentId = "recording_document_id"
        case recordingFilename = "recording_filename"
        case recordingVersionId = "recording_version_id"
        case startedAt = "started_at"
        case summaryPath = "summary_path"
        case summaryReady = "summary_ready"
        case transcriptDocumentId = "transcript_document_id"
        case transcriptVersionId = "transcript_version_id"
    }

    public init(
        captureId: String = "",
        recordingDocumentId: String = "",
        recordingFilename: String = "",
        recordingVersionId: String = "",
        startedAt: String = "",
        summaryPath: String? = nil,
        summaryReady: Bool = false,
        transcriptDocumentId: String = "",
        transcriptVersionId: String = ""
    ) {
        self.captureId = captureId
        self.recordingDocumentId = recordingDocumentId
        self.recordingFilename = recordingFilename
        self.recordingVersionId = recordingVersionId
        self.startedAt = startedAt
        self.summaryPath = summaryPath
        self.summaryReady = summaryReady
        self.transcriptDocumentId = transcriptDocumentId
        self.transcriptVersionId = transcriptVersionId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.captureId = (try? c.decode(String.self, forKey: .captureId)) ?? ""
        self.recordingDocumentId = (try? c.decode(String.self, forKey: .recordingDocumentId)) ?? ""
        self.recordingFilename = (try? c.decode(String.self, forKey: .recordingFilename)) ?? ""
        self.recordingVersionId = (try? c.decode(String.self, forKey: .recordingVersionId)) ?? ""
        self.startedAt = (try? c.decode(String.self, forKey: .startedAt)) ?? ""
        self.summaryPath = try? c.decodeIfPresent(String.self, forKey: .summaryPath)
        self.summaryReady = (try? c.decode(Bool.self, forKey: .summaryReady)) ?? false
        self.transcriptDocumentId = (try? c.decode(String.self, forKey: .transcriptDocumentId)) ?? ""
        self.transcriptVersionId = (try? c.decode(String.self, forKey: .transcriptVersionId)) ?? ""
    }
}

public struct PersonalMemoryEntryDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let title: String
    public let summary: String
    public let content: String
    public let date: String?
    public let path: String
    public let meeting: MemoryMeetingFilesDTO?
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id, kind, title, summary, content, date, path, meeting
        case updatedAt = "updated_at"
    }

    public init(
        id: String = "",
        kind: String = "",
        title: String = "",
        summary: String = "",
        content: String = "",
        date: String? = nil,
        path: String = "",
        meeting: MemoryMeetingFilesDTO? = nil,
        updatedAt: String = ""
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.summary = summary
        self.content = content
        self.date = date
        self.path = path
        self.meeting = meeting
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.summary = (try? c.decode(String.self, forKey: .summary)) ?? ""
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
        self.date = try? c.decodeIfPresent(String.self, forKey: .date)
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.meeting = try? c.decodeIfPresent(MemoryMeetingFilesDTO.self, forKey: .meeting)
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct VoiceCaptureDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let voiceSessionId: String
    public let roomId: String
    public let status: String
    public let requestedStartOffsetMs: Int64
    public let archivedThroughMs: Int64?
    public let audioDocumentVersionId: String?
    public let transcriptDocumentVersionId: String?
    public let transcriptRecoveryStatus: String?
    public let gapCount: Int64
    public let gapDurationMs: Int64
    public let lastFailureCode: String?
    public let createdAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case voiceSessionId = "voice_session_id"
        case roomId = "room_id"
        case status
        case requestedStartOffsetMs = "requested_start_offset_ms"
        case archivedThroughMs = "archived_through_ms"
        case audioDocumentVersionId = "audio_document_version_id"
        case transcriptDocumentVersionId = "transcript_document_version_id"
        case transcriptRecoveryStatus = "transcript_recovery_status"
        case gapCount = "gap_count"
        case gapDurationMs = "gap_duration_ms"
        case lastFailureCode = "last_failure_code"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public var isActive: Bool {
        let s = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return s == "recording" || s == "active" || s == "starting" || s == "capturing" || s == "paused"
    }

    public var canStop: Bool {
        let s = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return s == "recording" || s == "active"
    }

    public var needsTranscriptRecovery: Bool {
        gapCount > 0 || transcriptRecoveryStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "needed"
    }

    public init(
        id: String = "",
        voiceSessionId: String = "",
        roomId: String = "",
        status: String = "",
        requestedStartOffsetMs: Int64 = 0,
        archivedThroughMs: Int64? = nil,
        audioDocumentVersionId: String? = nil,
        transcriptDocumentVersionId: String? = nil,
        transcriptRecoveryStatus: String? = nil,
        gapCount: Int64 = 0,
        gapDurationMs: Int64 = 0,
        lastFailureCode: String? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.voiceSessionId = voiceSessionId
        self.roomId = roomId
        self.status = status
        self.requestedStartOffsetMs = requestedStartOffsetMs
        self.archivedThroughMs = archivedThroughMs
        self.audioDocumentVersionId = audioDocumentVersionId
        self.transcriptDocumentVersionId = transcriptDocumentVersionId
        self.transcriptRecoveryStatus = transcriptRecoveryStatus
        self.gapCount = gapCount
        self.gapDurationMs = gapDurationMs
        self.lastFailureCode = lastFailureCode
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.voiceSessionId = (try? c.decode(String.self, forKey: .voiceSessionId)) ?? ""
        self.roomId = (try? c.decode(String.self, forKey: .roomId)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.requestedStartOffsetMs = (try? c.decode(Int64.self, forKey: .requestedStartOffsetMs)) ?? 0
        self.archivedThroughMs = try? c.decodeIfPresent(Int64.self, forKey: .archivedThroughMs)
        self.audioDocumentVersionId = try? c.decodeIfPresent(String.self, forKey: .audioDocumentVersionId)
        self.transcriptDocumentVersionId = try? c.decodeIfPresent(String.self, forKey: .transcriptDocumentVersionId)
        self.transcriptRecoveryStatus = try? c.decodeIfPresent(String.self, forKey: .transcriptRecoveryStatus)
        self.gapCount = (try? c.decode(Int64.self, forKey: .gapCount)) ?? 0
        self.gapDurationMs = (try? c.decode(Int64.self, forKey: .gapDurationMs)) ?? 0
        self.lastFailureCode = try? c.decodeIfPresent(String.self, forKey: .lastFailureCode)
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct VoiceCaptureQuestionDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let question: String
    public let answer: String
    public let answered: Bool
    public let cutoffOffsetMs: Int64
    public let taskTitle: String?
    public let sentMessageId: String?
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, kind, question, answer, answered
        case cutoffOffsetMs = "cutoff_offset_ms"
        case taskTitle = "task_title"
        case sentMessageId = "sent_message_id"
        case createdAt = "created_at"
    }

    public var isSentToTask: Bool {
        !(taskTitle?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            || !(sentMessageId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    public init(
        id: String = "",
        kind: String = "",
        question: String = "",
        answer: String = "",
        answered: Bool = false,
        cutoffOffsetMs: Int64 = 0,
        taskTitle: String? = nil,
        sentMessageId: String? = nil,
        createdAt: String = ""
    ) {
        self.id = id
        self.kind = kind
        self.question = question
        self.answer = answer
        self.answered = answered
        self.cutoffOffsetMs = cutoffOffsetMs
        self.taskTitle = taskTitle
        self.sentMessageId = sentMessageId
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.question = (try? c.decode(String.self, forKey: .question)) ?? ""
        self.answer = (try? c.decode(String.self, forKey: .answer)) ?? ""
        self.answered = (try? c.decode(Bool.self, forKey: .answered)) ?? false
        self.cutoffOffsetMs = (try? c.decode(Int64.self, forKey: .cutoffOffsetMs)) ?? 0
        self.taskTitle = try? c.decodeIfPresent(String.self, forKey: .taskTitle)
        self.sentMessageId = try? c.decodeIfPresent(String.self, forKey: .sentMessageId)
        self.createdAt = (try? c.decode(String.self, forKey: .createdAt)) ?? ""
    }
}

public struct VoiceTranscriptEventDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let eventId: String
    public let voiceSessionId: String
    public let captureSessionId: String?
    public let kind: String
    public let lane: String
    public let mediaEpoch: Int
    public let speakerId: String?
    public let startOffsetMs: Int64
    public let endOffsetMs: Int64
    public let text: String
    public let acceptedAt: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case id
        case eventId = "event_id"
        case voiceSessionId = "voice_session_id"
        case captureSessionId = "capture_session_id"
        case kind, lane
        case mediaEpoch = "media_epoch"
        case speakerId = "speaker_id"
        case startOffsetMs = "start_offset_ms"
        case endOffsetMs = "end_offset_ms"
        case text
        case acceptedAt = "accepted_at"
        case updatedAt = "updated_at"
    }

    public var stableKey: String {
        if !eventId.isEmpty { return eventId }
        if !id.isEmpty { return id }
        return "\(startOffsetMs):\(lane):\(text)"
    }

    public var speakerLabel: String {
        if let s = speakerId?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { return s }
        let l = lane.trimmingCharacters(in: .whitespacesAndNewlines)
        return l.isEmpty ? "mic" : l
    }

    public init(
        id: String = "",
        eventId: String = "",
        voiceSessionId: String = "",
        captureSessionId: String? = nil,
        kind: String = "",
        lane: String = "",
        mediaEpoch: Int = 0,
        speakerId: String? = nil,
        startOffsetMs: Int64 = 0,
        endOffsetMs: Int64 = 0,
        text: String = "",
        acceptedAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.eventId = eventId
        self.voiceSessionId = voiceSessionId
        self.captureSessionId = captureSessionId
        self.kind = kind
        self.lane = lane
        self.mediaEpoch = mediaEpoch
        self.speakerId = speakerId
        self.startOffsetMs = startOffsetMs
        self.endOffsetMs = endOffsetMs
        self.text = text
        self.acceptedAt = acceptedAt
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.eventId = (try? c.decode(String.self, forKey: .eventId)) ?? ""
        self.voiceSessionId = (try? c.decode(String.self, forKey: .voiceSessionId)) ?? ""
        self.captureSessionId = try? c.decodeIfPresent(String.self, forKey: .captureSessionId)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.lane = (try? c.decode(String.self, forKey: .lane)) ?? ""
        self.mediaEpoch = (try? c.decode(Int.self, forKey: .mediaEpoch)) ?? 0
        self.speakerId = try? c.decodeIfPresent(String.self, forKey: .speakerId)
        self.startOffsetMs = (try? c.decode(Int64.self, forKey: .startOffsetMs)) ?? 0
        self.endOffsetMs = (try? c.decode(Int64.self, forKey: .endOffsetMs)) ?? 0
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.acceptedAt = (try? c.decode(String.self, forKey: .acceptedAt)) ?? ""
        self.updatedAt = (try? c.decode(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct MemoryListResultDTO: Codable, Sendable, Equatable {
    public let items: [PersonalMemoryEntryDTO]
    public let nextCursor: String?
    public let activeCapture: VoiceCaptureDTO?
    public let activeRoomName: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case items
        case nextCursor = "next_cursor"
        case activeCapture = "active_capture"
        case activeRoomName = "active_room_name"
        case demo
    }

    public init(
        items: [PersonalMemoryEntryDTO] = [],
        nextCursor: String? = nil,
        activeCapture: VoiceCaptureDTO? = nil,
        activeRoomName: String = "",
        demo: Bool = false
    ) {
        self.items = items
        self.nextCursor = nextCursor
        self.activeCapture = activeCapture
        self.activeRoomName = activeRoomName
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.items = (try? c.decode([PersonalMemoryEntryDTO].self, forKey: .items)) ?? []
        self.nextCursor = try? c.decodeIfPresent(String.self, forKey: .nextCursor)
        self.activeCapture = try? c.decodeIfPresent(VoiceCaptureDTO.self, forKey: .activeCapture)
        self.activeRoomName = (try? c.decode(String.self, forKey: .activeRoomName)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct MemoryEntryResultDTO: Codable, Sendable, Equatable {
    public let entry: PersonalMemoryEntryDTO
    public let demo: Bool

    public init(entry: PersonalMemoryEntryDTO = PersonalMemoryEntryDTO(), demo: Bool = false) {
        self.entry = entry
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.entry = (try? c.decode(PersonalMemoryEntryDTO.self, forKey: .entry)) ?? PersonalMemoryEntryDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct VoiceCaptureDetailDTO: Codable, Sendable, Equatable {
    public let capture: VoiceCaptureDTO
    public let questions: [VoiceCaptureQuestionDTO]
    public let transcripts: [VoiceTranscriptEventDTO]
    public let partialTranscript: String
    public let eventCursor: String?
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case capture, questions, transcripts
        case partialTranscript = "partial_transcript"
        case eventCursor = "event_cursor"
        case demo
    }

    public init(
        capture: VoiceCaptureDTO = VoiceCaptureDTO(),
        questions: [VoiceCaptureQuestionDTO] = [],
        transcripts: [VoiceTranscriptEventDTO] = [],
        partialTranscript: String = "",
        eventCursor: String? = nil,
        demo: Bool = false
    ) {
        self.capture = capture
        self.questions = questions
        self.transcripts = transcripts
        self.partialTranscript = partialTranscript
        self.eventCursor = eventCursor
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.capture = (try? c.decode(VoiceCaptureDTO.self, forKey: .capture)) ?? VoiceCaptureDTO()
        self.questions = (try? c.decode([VoiceCaptureQuestionDTO].self, forKey: .questions)) ?? []
        self.transcripts = (try? c.decode([VoiceTranscriptEventDTO].self, forKey: .transcripts)) ?? []
        self.partialTranscript = (try? c.decode(String.self, forKey: .partialTranscript)) ?? ""
        self.eventCursor = try? c.decodeIfPresent(String.self, forKey: .eventCursor)
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct VoiceCaptureTranscriptPollDTO: Codable, Sendable, Equatable {
    public let voiceSessionId: String
    public let capture: VoiceCaptureDTO?
    public let items: [VoiceTranscriptEventDTO]
    public let partialTranscript: String
    public let eventCursor: String?
    public let incremental: Bool
    public let reset: Bool
    public let totalCount: Int
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case voiceSessionId = "voice_session_id"
        case capture, items
        case partialTranscript = "partial_transcript"
        case eventCursor = "event_cursor"
        case incremental, reset
        case totalCount = "total_count"
        case demo
    }

    public init(
        voiceSessionId: String = "",
        capture: VoiceCaptureDTO? = nil,
        items: [VoiceTranscriptEventDTO] = [],
        partialTranscript: String = "",
        eventCursor: String? = nil,
        incremental: Bool = false,
        reset: Bool = false,
        totalCount: Int = 0,
        demo: Bool = false
    ) {
        self.voiceSessionId = voiceSessionId
        self.capture = capture
        self.items = items
        self.partialTranscript = partialTranscript
        self.eventCursor = eventCursor
        self.incremental = incremental
        self.reset = reset
        self.totalCount = totalCount
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.voiceSessionId = (try? c.decode(String.self, forKey: .voiceSessionId)) ?? ""
        self.capture = try? c.decodeIfPresent(VoiceCaptureDTO.self, forKey: .capture)
        self.items = (try? c.decode([VoiceTranscriptEventDTO].self, forKey: .items)) ?? []
        self.partialTranscript = (try? c.decode(String.self, forKey: .partialTranscript)) ?? ""
        self.eventCursor = try? c.decodeIfPresent(String.self, forKey: .eventCursor)
        self.incremental = (try? c.decode(Bool.self, forKey: .incremental)) ?? false
        self.reset = (try? c.decode(Bool.self, forKey: .reset)) ?? false
        self.totalCount = (try? c.decode(Int.self, forKey: .totalCount)) ?? 0
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct VoiceCaptureMutationDTO: Codable, Sendable, Equatable {
    public let capture: VoiceCaptureDTO
    public let demo: Bool

    public init(capture: VoiceCaptureDTO = VoiceCaptureDTO(), demo: Bool = false) {
        self.capture = capture
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.capture = (try? c.decode(VoiceCaptureDTO.self, forKey: .capture)) ?? VoiceCaptureDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct VoiceCaptureQuestionResultDTO: Codable, Sendable, Equatable {
    public let question: VoiceCaptureQuestionDTO
    public let demo: Bool

    public init(question: VoiceCaptureQuestionDTO = VoiceCaptureQuestionDTO(), demo: Bool = false) {
        self.question = question
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.question = (try? c.decode(VoiceCaptureQuestionDTO.self, forKey: .question)) ?? VoiceCaptureQuestionDTO()
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct MemoryCaptureAudioResultDTO: Codable, Sendable, Equatable {
    public let path: String
    public let mime: String
    public let bytes: Int64
    public let cached: Bool
    public let demo: Bool

    public init(path: String = "", mime: String = "", bytes: Int64 = 0, cached: Bool = false, demo: Bool = false) {
        self.path = path
        self.mime = mime
        self.bytes = bytes
        self.cached = cached
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.mime = (try? c.decode(String.self, forKey: .mime)) ?? ""
        self.bytes = (try? c.decode(Int64.self, forKey: .bytes)) ?? 0
        self.cached = (try? c.decode(Bool.self, forKey: .cached)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Global Search DTOs (1:1 with mobile/corebridge/search.go)

public enum SearchSource {
    public static let live = "live"
    public static let offlineCache = "offline_cache"
}

public struct SearchHitDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(kind):\(entityId):\(source):\(roomId ?? "")" }
    public let kind: String
    public let source: String
    public let entityId: String
    public let roomId: String?
    public let roomName: String?
    public let title: String
    public let snippet: String?
    public let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case kind, source
        case entityId = "entity_id"
        case roomId = "room_id"
        case roomName = "room_name"
        case title, snippet
        case createdAt = "created_at"
    }

    public var isOfflineCache: Bool {
        source == SearchSource.offlineCache
    }

    public init(
        kind: String = "",
        source: String = SearchSource.live,
        entityId: String = "",
        roomId: String? = nil,
        roomName: String? = nil,
        title: String = "",
        snippet: String? = nil,
        createdAt: String? = nil
    ) {
        self.kind = kind
        self.source = source
        self.entityId = entityId
        self.roomId = roomId
        self.roomName = roomName
        self.title = title
        self.snippet = snippet
        self.createdAt = createdAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.source = (try? c.decode(String.self, forKey: .source)) ?? ""
        self.entityId = (try? c.decode(String.self, forKey: .entityId)) ?? ""
        self.roomId = try? c.decodeIfPresent(String.self, forKey: .roomId)
        self.roomName = try? c.decodeIfPresent(String.self, forKey: .roomName)
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.snippet = try? c.decodeIfPresent(String.self, forKey: .snippet)
        self.createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
    }
}

public struct SearchResultsDTO: Codable, Sendable, Equatable {
    public let query: String
    public let results: [SearchHitDTO]
    public let liveSearched: Bool
    public let liveError: String?

    enum CodingKeys: String, CodingKey {
        case query, results
        case liveSearched = "live_searched"
        case liveError = "live_error"
    }

    public init(
        query: String = "",
        results: [SearchHitDTO] = [],
        liveSearched: Bool = false,
        liveError: String? = nil
    ) {
        self.query = query
        self.results = results
        self.liveSearched = liveSearched
        self.liveError = liveError
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.query = (try? c.decode(String.self, forKey: .query)) ?? ""
        self.results = (try? c.decode([SearchHitDTO].self, forKey: .results)) ?? []
        self.liveSearched = (try? c.decode(Bool.self, forKey: .liveSearched)) ?? false
        self.liveError = try? c.decodeIfPresent(String.self, forKey: .liveError)
    }
}

// MARK: - Terminals (herdr-core) DTOs (1:1 with mobile/corebridge/terminals_actions.go)

public struct TerminalOscStatusDTO: Codable, Sendable, Equatable {
    public let state: String
    public let kind: String
    public let msg: String
    public let app: String
    public let detail: String
    public let title: String
    public let progress: Double?

    public func progressPercent() -> Int? {
        guard let raw = progress, raw.isFinite else { return nil }
        return min(100, max(0, Int(raw.rounded())))
    }

    public init(
        state: String = "",
        kind: String = "",
        msg: String = "",
        app: String = "",
        detail: String = "",
        title: String = "",
        progress: Double? = nil
    ) {
        self.state = state
        self.kind = kind
        self.msg = msg
        self.app = app
        self.detail = detail
        self.title = title
        self.progress = progress
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.msg = (try? c.decode(String.self, forKey: .msg)) ?? ""
        self.app = (try? c.decode(String.self, forKey: .app)) ?? ""
        self.detail = (try? c.decode(String.self, forKey: .detail)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.progress = try? c.decodeIfPresent(Double.self, forKey: .progress)
    }
}

public struct TerminalComputerDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { computerId }
    public let computerId: String
    public let displayName: String
    public let status: String
    public let online: Bool
    public let platform: String

    enum CodingKeys: String, CodingKey {
        case computerId = "computer_id"
        case displayName = "display_name"
        case status, online, platform
    }

    public var label: String {
        displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? computerId : displayName
    }

    public init(
        computerId: String = "",
        displayName: String = "",
        status: String = "online",
        online: Bool = true,
        platform: String = ""
    ) {
        self.computerId = computerId
        self.displayName = displayName
        self.status = status
        self.online = online
        self.platform = platform
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? "online"
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? true
        self.platform = (try? c.decode(String.self, forKey: .platform)) ?? ""
    }
}

public struct TerminalMachineDTO: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let id: String
    public let host: String
    public let state: String
    public let online: Bool
    public let version: String
    public let liveCount: Int
    public let blockedCount: Int

    enum CodingKeys: String, CodingKey {
        case name, id, host, state, online, version
        case liveCount = "live_count"
        case blockedCount = "blocked_count"
    }

    public init(
        name: String = "",
        id: String = "",
        host: String = "",
        state: String = "",
        online: Bool = true,
        version: String = "",
        liveCount: Int = 0,
        blockedCount: Int = 0
    ) {
        self.name = name
        self.id = id.isEmpty ? name : id
        self.host = host
        self.state = state
        self.online = online
        self.version = version
        self.liveCount = liveCount
        self.blockedCount = blockedCount
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedName = (try? c.decode(String.self, forKey: .name)) ?? ""
        let decodedId = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = decodedName
        self.id = decodedId.isEmpty ? decodedName : decodedId
        self.host = (try? c.decode(String.self, forKey: .host)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.online = (try? c.decode(Bool.self, forKey: .online)) ?? true
        self.version = (try? c.decode(String.self, forKey: .version)) ?? ""
        self.liveCount = (try? c.decode(Int.self, forKey: .liveCount)) ?? 0
        self.blockedCount = (try? c.decode(Int.self, forKey: .blockedCount)) ?? 0
    }
}

public struct TerminalTemplateDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let command: String
    public let argv: [String]
    public let line: String
    public let agent: String
    public let cwd: String
    public let keep: Bool

    public init(
        name: String = "",
        description: String = "",
        command: String = "",
        argv: [String] = [],
        line: String = "",
        agent: String = "",
        cwd: String = "",
        keep: Bool = true
    ) {
        self.name = name
        self.description = description
        self.command = command
        self.argv = argv
        self.line = line
        self.agent = agent
        self.cwd = cwd
        self.keep = keep
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.description = (try? c.decode(String.self, forKey: .description)) ?? ""
        self.command = (try? c.decode(String.self, forKey: .command)) ?? ""
        self.argv = (try? c.decode([String].self, forKey: .argv)) ?? []
        self.line = (try? c.decode(String.self, forKey: .line)) ?? ""
        self.agent = (try? c.decode(String.self, forKey: .agent)) ?? ""
        self.cwd = (try? c.decode(String.self, forKey: .cwd)) ?? ""
        self.keep = (try? c.decode(Bool.self, forKey: .keep)) ?? true
    }
}

public struct TerminalCoreStatusDTO: Codable, Sendable, Equatable {
    public let available: Bool
    public let version: String
    public let coreId: String
    public let coreName: String
    public let liveCount: Int
    public let finishedCount: Int
    public let blockedCount: Int
    public let workingCount: Int
    public let reason: String

    enum CodingKeys: String, CodingKey {
        case available, version
        case coreId = "core_id"
        case coreName = "core_name"
        case liveCount = "live_count"
        case finishedCount = "finished_count"
        case blockedCount = "blocked_count"
        case workingCount = "working_count"
        case reason
    }

    public init(
        available: Bool = false,
        version: String = "",
        coreId: String = "",
        coreName: String = "",
        liveCount: Int = 0,
        finishedCount: Int = 0,
        blockedCount: Int = 0,
        workingCount: Int = 0,
        reason: String = ""
    ) {
        self.available = available
        self.version = version
        self.coreId = coreId
        self.coreName = coreName
        self.liveCount = liveCount
        self.finishedCount = finishedCount
        self.blockedCount = blockedCount
        self.workingCount = workingCount
        self.reason = reason
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        self.version = (try? c.decode(String.self, forKey: .version)) ?? ""
        self.coreId = (try? c.decode(String.self, forKey: .coreId)) ?? ""
        self.coreName = (try? c.decode(String.self, forKey: .coreName)) ?? ""
        self.liveCount = (try? c.decode(Int.self, forKey: .liveCount)) ?? 0
        self.finishedCount = (try? c.decode(Int.self, forKey: .finishedCount)) ?? 0
        self.blockedCount = (try? c.decode(Int.self, forKey: .blockedCount)) ?? 0
        self.workingCount = (try? c.decode(Int.self, forKey: .workingCount)) ?? 0
        self.reason = (try? c.decode(String.self, forKey: .reason)) ?? ""
    }
}

public struct TerminalItemDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { address }
    public let address: String
    public let name: String
    public let displayName: String
    public let machine: String
    public let app: String
    public let template: String
    public let title: String
    public let whereLabel: String
    public let cwd: String
    public var state: String
    public var effectiveState: String
    public var status: TerminalOscStatusDTO?
    public let turn: Int
    public let keep: Bool
    public let parent: String
    public let argv: [String]
    public let command: String
    public let roomLabel: String
    public let workItemLabel: String
    public let preview: String
    public var progress: Int?
    public var exitCode: Int?
    public let signal: String
    public var isBlocked: Bool
    public var isWorking: Bool
    public var isIdle: Bool
    public var isFinished: Bool
    public let createdMs: Int64
    public let statusMs: Int64

    enum CodingKeys: String, CodingKey {
        case address, name
        case displayName = "display_name"
        case machine, app, template, title
        case whereLabel = "where"
        case cwd, state
        case effectiveState = "effective_state"
        case status, turn, keep, parent, argv, command
        case roomLabel = "room_label"
        case workItemLabel = "work_item_label"
        case preview, progress
        case exitCode = "exit_code"
        case signal
        case isBlocked = "is_blocked"
        case isWorking = "is_working"
        case isIdle = "is_idle"
        case isFinished = "is_finished"
        case createdMs = "created_ms"
        case statusMs = "status_ms"
    }

    public var resolvedDisplayName: String {
        if !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return displayName }
        if !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return name }
        return address
    }

    public var resolvedMachine: String {
        let trimmed = machine.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && trimmed.lowercased() != "local" {
            return trimmed
        }
        if let slash = address.firstIndex(of: "/") {
            let prefix = String(address[..<slash]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !prefix.isEmpty && prefix.lowercased() != "local" {
                return prefix
            }
        }
        return ""
    }

    public var resolvedEffectiveState: String {
        let eff = effectiveState.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !eff.isEmpty { return eff }
        let st = status?.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if !st.isEmpty { return st }
        switch state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "finished", "exited", "stopped":
            return ((exitCode != nil && exitCode != 0) || !signal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) ? "error" : "done"
        default:
            return "idle"
        }
    }

    public var isStatusBlocked: Bool {
        isBlocked || resolvedEffectiveState == "blocked"
    }

    public var isStatusRunning: Bool {
        isWorking || resolvedEffectiveState == "working" || resolvedEffectiveState == "running" || resolvedEffectiveState == "busy"
    }

    public var isStatusFinished: Bool {
        let s = state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let e = resolvedEffectiveState
        return isFinished
            || s == "finished" || s == "exited" || s == "stopped"
            || e == "done" || e == "error" || e == "failed"
    }

    public var isStatusIdle: Bool {
        !isStatusBlocked && !isStatusRunning && !isStatusFinished
    }

    public var resolvedApp: String {
        if !app.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return app }
        if let a = status?.app.trimmingCharacters(in: .whitespacesAndNewlines), !a.isEmpty { return a }
        if !template.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return template }
        if let first = argv.first?.trimmingCharacters(in: .whitespacesAndNewlines), !first.isEmpty { return first }
        return "shell"
    }

    public var resolvedCommand: String {
        if !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return command }
        let joined = argv.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        return joined.isEmpty ? resolvedApp : joined
    }

    public var resolvedPreview: String {
        if !preview.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return preview }
        if let m = status?.msg.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty { return m }
        if let t = status?.title.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        if !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return title }
        return whereLabel
    }

    public var resolvedProgress: Int? {
        if isStatusFinished { return nil }
        return progress ?? status?.progressPercent()
    }

    public init(
        address: String = "",
        name: String = "",
        displayName: String = "",
        machine: String = "",
        app: String = "",
        template: String = "",
        title: String = "",
        whereLabel: String = "",
        cwd: String = "",
        state: String = "live",
        effectiveState: String = "",
        status: TerminalOscStatusDTO? = nil,
        turn: Int = 0,
        keep: Bool = false,
        parent: String = "",
        argv: [String] = [],
        command: String = "",
        roomLabel: String = "",
        workItemLabel: String = "",
        preview: String = "",
        progress: Int? = nil,
        exitCode: Int? = nil,
        signal: String = "",
        isBlocked: Bool = false,
        isWorking: Bool = false,
        isIdle: Bool = false,
        isFinished: Bool = false,
        createdMs: Int64 = 0,
        statusMs: Int64 = 0
    ) {
        self.address = address
        self.name = name
        self.displayName = displayName
        self.machine = machine
        self.app = app
        self.template = template
        self.title = title
        self.whereLabel = whereLabel
        self.cwd = cwd
        self.state = state
        self.effectiveState = effectiveState
        self.status = status
        self.turn = turn
        self.keep = keep
        self.parent = parent
        self.argv = argv
        self.command = command
        self.roomLabel = roomLabel
        self.workItemLabel = workItemLabel
        self.preview = preview
        self.progress = progress
        self.exitCode = exitCode
        self.signal = signal
        self.isBlocked = isBlocked
        self.isWorking = isWorking
        self.isIdle = isIdle
        self.isFinished = isFinished
        self.createdMs = createdMs
        self.statusMs = statusMs
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.address = (try? c.decode(String.self, forKey: .address)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.displayName = (try? c.decode(String.self, forKey: .displayName)) ?? ""
        self.machine = (try? c.decode(String.self, forKey: .machine)) ?? ""
        self.app = (try? c.decode(String.self, forKey: .app)) ?? ""
        self.template = (try? c.decode(String.self, forKey: .template)) ?? ""
        self.title = (try? c.decode(String.self, forKey: .title)) ?? ""
        self.whereLabel = (try? c.decode(String.self, forKey: .whereLabel)) ?? ""
        self.cwd = (try? c.decode(String.self, forKey: .cwd)) ?? ""
        self.state = (try? c.decode(String.self, forKey: .state)) ?? "live"
        self.effectiveState = (try? c.decode(String.self, forKey: .effectiveState)) ?? ""
        self.status = try? c.decodeIfPresent(TerminalOscStatusDTO.self, forKey: .status)
        self.turn = (try? c.decode(Int.self, forKey: .turn)) ?? 0
        self.keep = (try? c.decode(Bool.self, forKey: .keep)) ?? false
        self.parent = (try? c.decode(String.self, forKey: .parent)) ?? ""
        self.argv = (try? c.decode([String].self, forKey: .argv)) ?? []
        self.command = (try? c.decode(String.self, forKey: .command)) ?? ""
        self.roomLabel = (try? c.decode(String.self, forKey: .roomLabel)) ?? ""
        self.workItemLabel = (try? c.decode(String.self, forKey: .workItemLabel)) ?? ""
        self.preview = (try? c.decode(String.self, forKey: .preview)) ?? ""
        self.progress = try? c.decodeIfPresent(Int.self, forKey: .progress)
        self.exitCode = try? c.decodeIfPresent(Int.self, forKey: .exitCode)
        self.signal = (try? c.decode(String.self, forKey: .signal)) ?? ""
        self.isBlocked = (try? c.decode(Bool.self, forKey: .isBlocked)) ?? false
        self.isWorking = (try? c.decode(Bool.self, forKey: .isWorking)) ?? false
        self.isIdle = (try? c.decode(Bool.self, forKey: .isIdle)) ?? false
        self.isFinished = (try? c.decode(Bool.self, forKey: .isFinished)) ?? false
        self.createdMs = (try? c.decode(Int64.self, forKey: .createdMs)) ?? 0
        self.statusMs = (try? c.decode(Int64.self, forKey: .statusMs)) ?? 0
    }
}

public struct TerminalsListResultDTO: Codable, Sendable, Equatable {
    public let available: Bool
    public let computerOffline: Bool
    public let notConnected: Bool
    public let unavailableReason: String
    public let syncError: String
    public let selectedComputerId: String
    public let computers: [TerminalComputerDTO]
    public let coreStatus: TerminalCoreStatusDTO?
    public let machines: [TerminalMachineDTO]
    public let templates: [TerminalTemplateDTO]
    public let terminals: [TerminalItemDTO]
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case available
        case computerOffline = "computer_offline"
        case notConnected = "not_connected"
        case unavailableReason = "unavailable_reason"
        case syncError = "sync_error"
        case selectedComputerId = "selected_computer_id"
        case computers
        case coreStatus = "core_status"
        case machines, templates, terminals, demo
    }

    public init(
        available: Bool = false,
        computerOffline: Bool = false,
        notConnected: Bool = false,
        unavailableReason: String = "",
        syncError: String = "",
        selectedComputerId: String = "",
        computers: [TerminalComputerDTO] = [],
        coreStatus: TerminalCoreStatusDTO? = nil,
        machines: [TerminalMachineDTO] = [],
        templates: [TerminalTemplateDTO] = [],
        terminals: [TerminalItemDTO] = [],
        demo: Bool = false
    ) {
        self.available = available
        self.computerOffline = computerOffline
        self.notConnected = notConnected
        self.unavailableReason = unavailableReason
        self.syncError = syncError
        self.selectedComputerId = selectedComputerId
        self.computers = computers
        self.coreStatus = coreStatus
        self.machines = machines
        self.templates = templates
        self.terminals = terminals
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        self.computerOffline = (try? c.decode(Bool.self, forKey: .computerOffline)) ?? false
        self.notConnected = (try? c.decode(Bool.self, forKey: .notConnected)) ?? false
        self.unavailableReason = (try? c.decode(String.self, forKey: .unavailableReason)) ?? ""
        self.syncError = (try? c.decode(String.self, forKey: .syncError)) ?? ""
        self.selectedComputerId = (try? c.decode(String.self, forKey: .selectedComputerId)) ?? ""
        self.computers = (try? c.decode([TerminalComputerDTO].self, forKey: .computers)) ?? []
        self.coreStatus = try? c.decodeIfPresent(TerminalCoreStatusDTO.self, forKey: .coreStatus)
        self.machines = (try? c.decode([TerminalMachineDTO].self, forKey: .machines)) ?? []
        self.templates = (try? c.decode([TerminalTemplateDTO].self, forKey: .templates)) ?? []
        self.terminals = (try? c.decode([TerminalItemDTO].self, forKey: .terminals)) ?? []
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct TerminalReadResultDTO: Codable, Sendable, Equatable {
    public let address: String
    public let computerId: String
    public let terminal: TerminalItemDTO?
    public let text: String
    public let complete: Bool
    public let how: String
    public let why: String
    public let lines: Int
    public let lineCount: Int
    public let attachMode: String
    public let attachActive: Bool
    public let observe: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case address
        case computerId = "computer_id"
        case terminal, text, complete, how, why, lines
        case lineCount = "line_count"
        case attachMode = "attach_mode"
        case attachActive = "attach_active"
        case observe, demo
    }

    public init(
        address: String = "",
        computerId: String = "",
        terminal: TerminalItemDTO? = nil,
        text: String = "",
        complete: Bool = true,
        how: String = "",
        why: String = "",
        lines: Int = 120,
        lineCount: Int = 0,
        attachMode: String = "disconnected",
        attachActive: Bool = false,
        observe: Bool = false,
        demo: Bool = false
    ) {
        self.address = address
        self.computerId = computerId
        self.terminal = terminal
        self.text = text
        self.complete = complete
        self.how = how
        self.why = why
        self.lines = lines
        self.lineCount = lineCount
        self.attachMode = attachMode
        self.attachActive = attachActive
        self.observe = observe
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.address = (try? c.decode(String.self, forKey: .address)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.terminal = try? c.decodeIfPresent(TerminalItemDTO.self, forKey: .terminal)
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.complete = (try? c.decode(Bool.self, forKey: .complete)) ?? true
        self.how = (try? c.decode(String.self, forKey: .how)) ?? ""
        self.why = (try? c.decode(String.self, forKey: .why)) ?? ""
        self.lines = (try? c.decode(Int.self, forKey: .lines)) ?? 120
        self.lineCount = (try? c.decode(Int.self, forKey: .lineCount)) ?? 0
        self.attachMode = (try? c.decode(String.self, forKey: .attachMode)) ?? "disconnected"
        self.attachActive = (try? c.decode(Bool.self, forKey: .attachActive)) ?? false
        self.observe = (try? c.decode(Bool.self, forKey: .observe)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct TerminalAttachStateDTO: Codable, Sendable, Equatable {
    public let address: String
    public let computerId: String
    public let active: Bool
    public let mode: String
    public let observe: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case address
        case computerId = "computer_id"
        case active, mode, observe, demo
    }

    public init(
        address: String = "",
        computerId: String = "",
        active: Bool = false,
        mode: String = "disconnected",
        observe: Bool = false,
        demo: Bool = false
    ) {
        self.address = address
        self.computerId = computerId
        self.active = active
        self.mode = mode
        self.observe = observe
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.address = (try? c.decode(String.self, forKey: .address)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.active = (try? c.decode(Bool.self, forKey: .active)) ?? false
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? "disconnected"
        self.observe = (try? c.decode(Bool.self, forKey: .observe)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct TerminalAttachEventDTO: Codable, Sendable, Equatable {
    public let kind: String
    public let address: String
    public let computerId: String
    public let text: String
    public let replace: Bool
    public let mode: String
    public let complete: Bool
    public let how: String
    public let why: String
    public let status: TerminalOscStatusDTO?
    public let effectiveState: String
    public let exitCode: Int?
    public let reason: String
    public let error: String

    enum CodingKeys: String, CodingKey {
        case kind, address
        case computerId = "computer_id"
        case text, replace, mode, complete, how, why, status
        case effectiveState = "effective_state"
        case exitCode = "exit_code"
        case reason, error
    }

    public init(
        kind: String = "",
        address: String = "",
        computerId: String = "",
        text: String = "",
        replace: Bool = false,
        mode: String = "",
        complete: Bool = true,
        how: String = "",
        why: String = "",
        status: TerminalOscStatusDTO? = nil,
        effectiveState: String = "",
        exitCode: Int? = nil,
        reason: String = "",
        error: String = ""
    ) {
        self.kind = kind
        self.address = address
        self.computerId = computerId
        self.text = text
        self.replace = replace
        self.mode = mode
        self.complete = complete
        self.how = how
        self.why = why
        self.status = status
        self.effectiveState = effectiveState
        self.exitCode = exitCode
        self.reason = reason
        self.error = error
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        self.address = (try? c.decode(String.self, forKey: .address)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.replace = (try? c.decode(Bool.self, forKey: .replace)) ?? false
        self.mode = (try? c.decode(String.self, forKey: .mode)) ?? ""
        self.complete = (try? c.decode(Bool.self, forKey: .complete)) ?? true
        self.how = (try? c.decode(String.self, forKey: .how)) ?? ""
        self.why = (try? c.decode(String.self, forKey: .why)) ?? ""
        self.status = try? c.decodeIfPresent(TerminalOscStatusDTO.self, forKey: .status)
        self.effectiveState = (try? c.decode(String.self, forKey: .effectiveState)) ?? ""
        self.exitCode = try? c.decodeIfPresent(Int.self, forKey: .exitCode)
        self.reason = (try? c.decode(String.self, forKey: .reason)) ?? ""
        self.error = (try? c.decode(String.self, forKey: .error)) ?? ""
    }
}

public struct TerminalActionResultDTO: Codable, Sendable, Equatable {
    public let ok: Bool
    public let address: String
    public let computerId: String
    public let sent: Bool
    public let keys: [String]
    public let state: String
    public let status: String
    public let effect: String
    public let reason: String
    public let exitCode: Int?
    public let removed: Bool
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case ok, address
        case computerId = "computer_id"
        case sent, keys, state, status, effect, reason
        case exitCode = "exit_code"
        case removed, demo
    }

    public init(
        ok: Bool = false,
        address: String = "",
        computerId: String = "",
        sent: Bool = false,
        keys: [String] = [],
        state: String = "",
        status: String = "",
        effect: String = "",
        reason: String = "",
        exitCode: Int? = nil,
        removed: Bool = false,
        demo: Bool = false
    ) {
        self.ok = ok
        self.address = address
        self.computerId = computerId
        self.sent = sent
        self.keys = keys
        self.state = state
        self.status = status
        self.effect = effect
        self.reason = reason
        self.exitCode = exitCode
        self.removed = removed
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
        self.address = (try? c.decode(String.self, forKey: .address)) ?? ""
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.sent = (try? c.decode(Bool.self, forKey: .sent)) ?? false
        self.keys = (try? c.decode([String].self, forKey: .keys)) ?? []
        self.state = (try? c.decode(String.self, forKey: .state)) ?? ""
        self.status = (try? c.decode(String.self, forKey: .status)) ?? ""
        self.effect = (try? c.decode(String.self, forKey: .effect)) ?? ""
        self.reason = (try? c.decode(String.self, forKey: .reason)) ?? ""
        self.exitCode = try? c.decodeIfPresent(Int.self, forKey: .exitCode)
        self.removed = (try? c.decode(Bool.self, forKey: .removed)) ?? false
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct TerminalLaunchResultDTO: Codable, Sendable, Equatable {
    public let terminal: TerminalItemDTO?
    public let computerId: String
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case terminal
        case computerId = "computer_id"
        case demo
    }

    public init(terminal: TerminalItemDTO? = nil, computerId: String = "", demo: Bool = false) {
        self.terminal = terminal
        self.computerId = computerId
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.terminal = try? c.decodeIfPresent(TerminalItemDTO.self, forKey: .terminal)
        self.computerId = (try? c.decode(String.self, forKey: .computerId)) ?? ""
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

// MARK: - Workspace Browser DTOs (1:1 with mobile/corebridge/workspace_actions.go)

public struct WorkspaceSummaryDTO: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let rootName: String
    public let displayPath: String
    public let source: String
    public let isGit: Bool
    public let branch: String
    public let headSha: String
    public let headSubject: String
    public let dirtyCount: Int
    public let ahead: Int
    public let behind: Int

    enum CodingKeys: String, CodingKey {
        case id, name
        case rootName = "root_name"
        case displayPath = "display_path"
        case source
        case isGit = "is_git"
        case branch
        case headSha = "head_sha"
        case headSubject = "head_subject"
        case dirtyCount = "dirty_count"
        case ahead, behind
    }

    public init(
        id: String = "",
        name: String = "",
        rootName: String = "",
        displayPath: String = "",
        source: String = "",
        isGit: Bool = false,
        branch: String = "",
        headSha: String = "",
        headSubject: String = "",
        dirtyCount: Int = 0,
        ahead: Int = 0,
        behind: Int = 0
    ) {
        self.id = id
        self.name = name
        self.rootName = rootName
        self.displayPath = displayPath
        self.source = source
        self.isGit = isGit
        self.branch = branch
        self.headSha = headSha
        self.headSubject = headSubject
        self.dirtyCount = dirtyCount
        self.ahead = ahead
        self.behind = behind
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decode(String.self, forKey: .id)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.rootName = (try? c.decode(String.self, forKey: .rootName)) ?? ""
        self.displayPath = (try? c.decode(String.self, forKey: .displayPath)) ?? ""
        self.source = (try? c.decode(String.self, forKey: .source)) ?? ""
        self.isGit = (try? c.decode(Bool.self, forKey: .isGit)) ?? false
        self.branch = (try? c.decode(String.self, forKey: .branch)) ?? ""
        self.headSha = (try? c.decode(String.self, forKey: .headSha)) ?? ""
        self.headSubject = (try? c.decode(String.self, forKey: .headSubject)) ?? ""
        self.dirtyCount = (try? c.decode(Int.self, forKey: .dirtyCount)) ?? 0
        self.ahead = (try? c.decode(Int.self, forKey: .ahead)) ?? 0
        self.behind = (try? c.decode(Int.self, forKey: .behind)) ?? 0
    }
}

public struct WorkspaceListResponseDTO: Codable, Sendable, Equatable {
    public let workspaces: [WorkspaceSummaryDTO]
    public let demo: Bool

    public init(workspaces: [WorkspaceSummaryDTO] = [], demo: Bool = false) {
        self.workspaces = workspaces
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaces = (try? c.decode([WorkspaceSummaryDTO].self, forKey: .workspaces)) ?? []
        self.demo = (try? c.decode(Bool.self, forKey: .demo)) ?? false
    }
}

public struct WorkspaceTreeEntryDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(kind):\(path)" }
    public let name: String
    public let path: String
    public let kind: String
    public let sizeBytes: Int64
    public let modifiedAt: String
    public let restricted: Bool

    enum CodingKeys: String, CodingKey {
        case name, path, kind
        case sizeBytes = "size_bytes"
        case modifiedAt = "modified_at"
        case restricted
    }

    public var isDir: Bool { kind == "dir" }

    public init(
        name: String = "",
        path: String = "",
        kind: String = "file",
        sizeBytes: Int64 = 0,
        modifiedAt: String = "",
        restricted: Bool = false
    ) {
        self.name = name
        self.path = path
        self.kind = kind
        self.sizeBytes = sizeBytes
        self.modifiedAt = modifiedAt
        self.restricted = restricted
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.kind = (try? c.decode(String.self, forKey: .kind)) ?? "file"
        self.sizeBytes = (try? c.decode(Int64.self, forKey: .sizeBytes)) ?? 0
        self.modifiedAt = (try? c.decode(String.self, forKey: .modifiedAt)) ?? ""
        self.restricted = (try? c.decode(Bool.self, forKey: .restricted)) ?? false
    }
}

public struct WorkspaceTreeResponseDTO: Codable, Sendable, Equatable {
    public let workspaceId: String
    public let path: String
    public let parentPath: String
    public let entries: [WorkspaceTreeEntryDTO]
    public let totalEntries: Int
    public let truncated: Bool

    enum CodingKeys: String, CodingKey {
        case workspaceId = "workspace_id"
        case path
        case parentPath = "parent_path"
        case entries
        case totalEntries = "total_entries"
        case truncated
    }

    public init(
        workspaceId: String = "",
        path: String = "",
        parentPath: String = "",
        entries: [WorkspaceTreeEntryDTO] = [],
        totalEntries: Int = 0,
        truncated: Bool = false
    ) {
        self.workspaceId = workspaceId
        self.path = path
        self.parentPath = parentPath
        self.entries = entries
        self.totalEntries = totalEntries
        self.truncated = truncated
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceId = (try? c.decode(String.self, forKey: .workspaceId)) ?? ""
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.parentPath = (try? c.decode(String.self, forKey: .parentPath)) ?? ""
        self.entries = (try? c.decode([WorkspaceTreeEntryDTO].self, forKey: .entries)) ?? []
        self.totalEntries = (try? c.decode(Int.self, forKey: .totalEntries)) ?? 0
        self.truncated = (try? c.decode(Bool.self, forKey: .truncated)) ?? false
    }
}

public struct WorkspaceFileResponseDTO: Codable, Sendable, Equatable {
    public let workspaceId: String
    public let path: String
    public let name: String
    public let sizeBytes: Int64
    public let lineCount: Int
    public let language: String
    public let isBinary: Bool
    public let truncated: Bool
    public let content: String

    enum CodingKeys: String, CodingKey {
        case workspaceId = "workspace_id"
        case path, name
        case sizeBytes = "size_bytes"
        case lineCount = "line_count"
        case language
        case isBinary = "is_binary"
        case truncated, content
    }

    public init(
        workspaceId: String = "",
        path: String = "",
        name: String = "",
        sizeBytes: Int64 = 0,
        lineCount: Int = 0,
        language: String = "",
        isBinary: Bool = false,
        truncated: Bool = false,
        content: String = ""
    ) {
        self.workspaceId = workspaceId
        self.path = path
        self.name = name
        self.sizeBytes = sizeBytes
        self.lineCount = lineCount
        self.language = language
        self.isBinary = isBinary
        self.truncated = truncated
        self.content = content
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceId = (try? c.decode(String.self, forKey: .workspaceId)) ?? ""
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.name = (try? c.decode(String.self, forKey: .name)) ?? ""
        self.sizeBytes = (try? c.decode(Int64.self, forKey: .sizeBytes)) ?? 0
        self.lineCount = (try? c.decode(Int.self, forKey: .lineCount)) ?? 0
        self.language = (try? c.decode(String.self, forKey: .language)) ?? ""
        self.isBinary = (try? c.decode(Bool.self, forKey: .isBinary)) ?? false
        self.truncated = (try? c.decode(Bool.self, forKey: .truncated)) ?? false
        self.content = (try? c.decode(String.self, forKey: .content)) ?? ""
    }
}

public struct WorkspaceGitFileChangeDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(staged ? "s" : "u"):\(path)" }
    public let path: String
    public let origPath: String
    public let indexStatus: String
    public let worktreeStatus: String
    public let staged: Bool
    public let untracked: Bool
    public let additions: Int?
    public let deletions: Int?

    enum CodingKeys: String, CodingKey {
        case path
        case origPath = "orig_path"
        case indexStatus = "index_status"
        case worktreeStatus = "worktree_status"
        case staged, untracked, additions, deletions
    }

    public func isStagedChange() -> Bool {
        if staged { return true }
        let idx = indexStatus.trimmingCharacters(in: .whitespacesAndNewlines)
        return !idx.isEmpty && idx != "." && idx != "?"
    }

    public func isUnstagedChange() -> Bool {
        if untracked { return true }
        let wt = worktreeStatus.trimmingCharacters(in: .whitespacesAndNewlines)
        if !wt.isEmpty && wt != "." { return true }
        return !isStagedChange()
    }

    public init(
        path: String = "",
        origPath: String = "",
        indexStatus: String = "",
        worktreeStatus: String = "",
        staged: Bool = false,
        untracked: Bool = false,
        additions: Int? = nil,
        deletions: Int? = nil
    ) {
        self.path = path
        self.origPath = origPath
        self.indexStatus = indexStatus
        self.worktreeStatus = worktreeStatus
        self.staged = staged
        self.untracked = untracked
        self.additions = additions
        self.deletions = deletions
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.path = (try? c.decode(String.self, forKey: .path)) ?? ""
        self.origPath = (try? c.decode(String.self, forKey: .origPath)) ?? ""
        self.indexStatus = (try? c.decode(String.self, forKey: .indexStatus)) ?? ""
        self.worktreeStatus = (try? c.decode(String.self, forKey: .worktreeStatus)) ?? ""
        self.staged = (try? c.decode(Bool.self, forKey: .staged)) ?? false
        self.untracked = (try? c.decode(Bool.self, forKey: .untracked)) ?? false
        self.additions = try? c.decodeIfPresent(Int.self, forKey: .additions)
        self.deletions = try? c.decodeIfPresent(Int.self, forKey: .deletions)
    }
}

public struct WorkspaceGitCommitDTO: Codable, Sendable, Equatable, Identifiable {
    public var id: String { sha.isEmpty ? "\(shortSha):\(subject)" : sha }
    public let sha: String
    public let shortSha: String
    public let subject: String
    public let author: String
    public let committedAt: String

    enum CodingKeys: String, CodingKey {
        case sha
        case shortSha = "short_sha"
        case subject, author
        case committedAt = "committed_at"
    }

    public init(
        sha: String = "",
        shortSha: String = "",
        subject: String = "",
        author: String = "",
        committedAt: String = ""
    ) {
        self.sha = sha
        self.shortSha = shortSha
        self.subject = subject
        self.author = author
        self.committedAt = committedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sha = (try? c.decode(String.self, forKey: .sha)) ?? ""
        self.shortSha = (try? c.decode(String.self, forKey: .shortSha)) ?? ""
        self.subject = (try? c.decode(String.self, forKey: .subject)) ?? ""
        self.author = (try? c.decode(String.self, forKey: .author)) ?? ""
        self.committedAt = (try? c.decode(String.self, forKey: .committedAt)) ?? ""
    }
}

public struct WorkspaceGitResponseDTO: Codable, Sendable, Equatable {
    public let workspaceId: String
    public let isGit: Bool
    public let branch: String
    public let headSha: String
    public let headSubject: String
    public let ahead: Int
    public let behind: Int
    public let dirtyCount: Int
    public let files: [WorkspaceGitFileChangeDTO]
    public let commits: [WorkspaceGitCommitDTO]
    public let diffPath: String
    public let staged: Bool
    public let diff: String
    public let diffTruncated: Bool

    enum CodingKeys: String, CodingKey {
        case workspaceId = "workspace_id"
        case isGit = "is_git"
        case branch
        case headSha = "head_sha"
        case headSubject = "head_subject"
        case ahead, behind
        case dirtyCount = "dirty_count"
        case files, commits
        case diffPath = "diff_path"
        case staged, diff
        case diffTruncated = "diff_truncated"
    }

    public init(
        workspaceId: String = "",
        isGit: Bool = false,
        branch: String = "",
        headSha: String = "",
        headSubject: String = "",
        ahead: Int = 0,
        behind: Int = 0,
        dirtyCount: Int = 0,
        files: [WorkspaceGitFileChangeDTO] = [],
        commits: [WorkspaceGitCommitDTO] = [],
        diffPath: String = "",
        staged: Bool = false,
        diff: String = "",
        diffTruncated: Bool = false
    ) {
        self.workspaceId = workspaceId
        self.isGit = isGit
        self.branch = branch
        self.headSha = headSha
        self.headSubject = headSubject
        self.ahead = ahead
        self.behind = behind
        self.dirtyCount = dirtyCount
        self.files = files
        self.commits = commits
        self.diffPath = diffPath
        self.staged = staged
        self.diff = diff
        self.diffTruncated = diffTruncated
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceId = (try? c.decode(String.self, forKey: .workspaceId)) ?? ""
        self.isGit = (try? c.decode(Bool.self, forKey: .isGit)) ?? false
        self.branch = (try? c.decode(String.self, forKey: .branch)) ?? ""
        self.headSha = (try? c.decode(String.self, forKey: .headSha)) ?? ""
        self.headSubject = (try? c.decode(String.self, forKey: .headSubject)) ?? ""
        self.ahead = (try? c.decode(Int.self, forKey: .ahead)) ?? 0
        self.behind = (try? c.decode(Int.self, forKey: .behind)) ?? 0
        self.dirtyCount = (try? c.decode(Int.self, forKey: .dirtyCount)) ?? 0
        self.files = (try? c.decode([WorkspaceGitFileChangeDTO].self, forKey: .files)) ?? []
        self.commits = (try? c.decode([WorkspaceGitCommitDTO].self, forKey: .commits)) ?? []
        self.diffPath = (try? c.decode(String.self, forKey: .diffPath)) ?? ""
        self.staged = (try? c.decode(Bool.self, forKey: .staged)) ?? false
        self.diff = (try? c.decode(String.self, forKey: .diff)) ?? ""
        self.diffTruncated = (try? c.decode(Bool.self, forKey: .diffTruncated)) ?? false
    }
}
