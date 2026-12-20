import Foundation
import LingerCoreBridge

// MARK: - Library Root Tabs & Navigation

public enum LibraryTabKey: String, CaseIterable, Identifiable, Sendable {
    case docs = "docs"
    case agents = "agents"
    case wiki = "wiki"
    case memory = "memory"

    public var id: String { rawValue }
}

public enum LibraryNavDestination: Hashable, Sendable {
    case documentReader(docId: String, initialTitle: String)
    case globalSearch(initialQuery: String)
    case roomChat(roomId: String, focusMessageId: String?)
}

// MARK: - Docs Tree Navigation & Breadcrumbs

public struct DocFolderCrumb: Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct DocTreeListing: Equatable, Sendable {
    public let folders: [DocTreeNodeDTO]
    public let documents: [DocItemDTO]

    public var isEmpty: Bool {
        folders.isEmpty && documents.isEmpty
    }

    public init(folders: [DocTreeNodeDTO] = [], documents: [DocItemDTO] = []) {
        self.folders = folders
        self.documents = documents
    }
}

/// Pure tree-navigation and breadcrumb helpers mirroring Android `DocsTreeNavigator`.
public enum DocsTreeNavigator {
    public static func visibleLevel(
        nodes: [DocTreeNodeDTO],
        fallbackDocs: [DocItemDTO],
        currentFolderId: String?
    ) -> DocTreeListing {
        let targetParent = currentFolderId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedTarget = (targetParent?.isEmpty == false) ? targetParent : nil
        if nodes.isEmpty {
            return normalizedTarget == nil
                ? DocTreeListing(folders: [], documents: fallbackDocs)
                : DocTreeListing()
        }
        var folders: [DocTreeNodeDTO] = []
        var docs: [DocItemDTO] = []
        for node in nodes {
            let rawParent = node.parentId?.trimmingCharacters(in: .whitespacesAndNewlines)
            let nodeParent = (rawParent?.isEmpty == false) ? rawParent : nil
            guard nodeParent == normalizedTarget else { continue }
            if node.isFolder {
                folders.append(node)
            } else if let doc = node.document {
                docs.append(doc)
            }
        }
        folders.sort { lhs, rhs in
            let lk = lhs.sortKey.trimmingCharacters(in: .whitespacesAndNewlines)
            let rk = rhs.sortKey.trimmingCharacters(in: .whitespacesAndNewlines)
            let lKey = lk.isEmpty ? "\u{FFFF}" : lk
            let rKey = rk.isEmpty ? "\u{FFFF}" : rk
            if lKey != rKey { return lKey < rKey }
            return lhs.name.lowercased() < rhs.name.lowercased()
        }
        return DocTreeListing(folders: folders, documents: docs)
    }

    public static func pushFolder(
        trail: [DocFolderCrumb],
        folder: DocTreeNodeDTO
    ) -> [DocFolderCrumb] {
        let cleanId = folder.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return trail }
        if let existingIdx = trail.firstIndex(where: { $0.id == cleanId }) {
            return Array(trail.prefix(existingIdx + 1))
        }
        let label = folder.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? cleanId : folder.name
        return trail + [DocFolderCrumb(id: cleanId, name: label)]
    }

    public static func popFolder(trail: [DocFolderCrumb]) -> [DocFolderCrumb] {
        trail.isEmpty ? [] : Array(trail.dropLast())
    }

    /// Pass `index < 0` to jump to root; otherwise truncates the stack to include `index`.
    public static func navigateToCrumb(trail: [DocFolderCrumb], index: Int) -> [DocFolderCrumb] {
        guard index >= 0, !trail.isEmpty else { return [] }
        return Array(trail.prefix(min(index + 1, trail.count)))
    }

    /// Keeps only the valid prefix of `trail` whose folder IDs still exist in `nodes`.
    public static func reconcileTrail(
        trail: [DocFolderCrumb],
        nodes: [DocTreeNodeDTO]
    ) -> [DocFolderCrumb] {
        guard !trail.isEmpty else { return [] }
        var folderById: [String: DocTreeNodeDTO] = [:]
        for node in nodes where node.isFolder && !node.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            folderById[node.id] = node
        }
        var kept: [DocFolderCrumb] = []
        for crumb in trail {
            guard let match = folderById[crumb.id] else { break }
            let nextName = match.name.trimmingCharacters(in: .whitespacesAndNewlines)
            kept.append(DocFolderCrumb(id: crumb.id, name: nextName.isEmpty ? crumb.name : nextName))
        }
        return kept
    }
}

// MARK: - Media Classification & Edit Capability

/// Pure media-type / format / filename classifier mirroring Android `DocContentClassifier`
/// and Go `corebridge/docs_actions.go`.
public enum DocContentClassifier {
    private static let rasterImageMimes: Set<String> = [
        "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp", "image/heic", "image/heif",
    ]
    private static let rasterImageExts: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "heic", "heif",
    ]
    private static let htmlExts: Set<String> = ["html", "htm"]
    private static let markdownExts: Set<String> = ["md", "markdown", "mdx"]
    private static let codeExts: Set<String> = [
        "go", "ts", "tsx", "js", "jsx", "mjs", "cjs",
        "kt", "kts", "java", "py", "rs", "c", "h", "cpp", "hpp",
        "cs", "rb", "php", "swift", "json", "yaml", "yml", "toml",
        "sql", "sh", "bash", "zsh", "css", "scss", "xml", "svg",
        "proto", "gradle", "tf", "ini", "conf",
    ]
    private static let codeMimes: Set<String> = [
        "application/json", "application/xml", "text/xml", "image/svg+xml",
        "text/css", "text/javascript", "application/javascript",
        "application/x-sh", "text/yaml", "application/yaml", "text/x-yaml",
    ]

    public static func classify(
        serverKind: String? = nil,
        mimeType: String? = nil,
        format: String? = nil,
        representationFormat: String? = nil,
        filename: String? = nil
    ) -> DocMediaKind {
        switch serverKind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "markdown": return .markdown
        case "code": return .code
        case "image": return .image
        case "html": return .html
        case "binary": return .binary
        default: break
        }

        let mt = (mimeType ?? "")
            .split(separator: ";", maxSplits: 1).first.map(String.init)?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let fmt = (format ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let repr = (representationFormat ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let ext = extractExtension(filename)

        if mt != "image/svg+xml" && ext != "svg" && (rasterImageMimes.contains(mt) || rasterImageExts.contains(ext)) {
            return .image
        }
        if mt == "text/html" || mt == "application/xhtml+xml" || fmt == "html" || htmlExts.contains(ext) {
            return .html
        }
        if fmt == "code" || codeExts.contains(ext) || codeMimes.contains(mt) || mt.hasPrefix("text/x-") {
            return .code
        }
        if mt == "text/markdown" || mt == "text/x-markdown" || fmt == "markdown" || fmt == "md" || repr == "markdown" || repr == "md" || markdownExts.contains(ext) {
            return .markdown
        }
        if mt.hasPrefix("text/") {
            return .markdown
        }
        return .binary
    }

    public static func isPdf(mimeType: String? = nil, filename: String? = nil, format: String? = nil) -> Bool {
        let mt = (mimeType ?? "").split(separator: ";", maxSplits: 1).first.map(String.init)?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let fmt = (format ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return mt == "application/pdf" || fmt == "pdf" || extractExtension(filename) == "pdf"
    }

    public static func codeLanguageLabel(filename: String?, format: String?) -> String {
        switch extractExtension(filename) {
        case "go": return "Go"
        case "kt", "kts": return "Kotlin"
        case "java": return "Java"
        case "ts", "tsx": return "TypeScript"
        case "js", "jsx", "mjs", "cjs": return "JavaScript"
        case "py": return "Python"
        case "rs": return "Rust"
        case "json": return "JSON"
        case "yaml", "yml": return "YAML"
        case "toml": return "TOML"
        case "sql": return "SQL"
        case "sh", "bash", "zsh": return "Shell"
        case "css", "scss": return "CSS"
        case "xml", "svg": return "XML"
        case "html", "htm": return "HTML"
        case "proto": return "Protobuf"
        case "swift": return "Swift"
        case "c", "h": return "C"
        case "cpp", "hpp": return "C++"
        default:
            let clean = (format ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return clean.isEmpty ? "CODE" : clean.uppercased()
        }
    }

    public static func exportFilename(
        docTitle: String?,
        contentFilename: String?,
        kind: DocMediaKind,
        fallbackId: String
    ) -> String {
        let raw: String = {
            if let cf = contentFilename?.trimmingCharacters(in: .whitespacesAndNewlines), !cf.isEmpty { return cf }
            if let dt = docTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !dt.isEmpty { return dt }
            let fb = fallbackId.trimmingCharacters(in: .whitespacesAndNewlines)
            return fb.isEmpty ? "document" : fb
        }()
        let safe = sanitizeFilename(raw, fallback: "document")
        if !extractExtension(safe).isEmpty { return safe }
        let ext: String = {
            switch kind {
            case .markdown: return "md"
            case .html: return "html"
            case .image: return "png"
            case .code: return "txt"
            case .binary: return "bin"
            }
        }()
        return "\(safe).\(ext)"
    }

    public static func sanitizeFilename(_ raw: String?, fallback: String = "document") -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return fallback }
        let leaf = trimmed.replacingOccurrences(of: "\\", with: "/")
            .split(separator: "/").last.map(String.init) ?? trimmed
        let filtered = leaf.replacingOccurrences(of: "\u{0000}", with: "")
            .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        return filtered.isEmpty ? fallback : filtered
    }

    public static func extractExtension(_ filename: String?) -> String {
        let base = (filename ?? "")
            .replacingOccurrences(of: "\\", with: "/")
            .split(separator: "/").last.map(String.init)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard let dot = base.lastIndex(of: "."), dot > base.startIndex else { return "" }
        let next = base.index(after: dot)
        guard next < base.endIndex else { return "" }
        return String(base[next...]).lowercased()
    }
}

public extension DocItemDTO {
    var mediaKind: DocMediaKind {
        DocContentClassifier.classify(
            format: format,
            representationFormat: representationFormat,
            filename: title
        )
    }
}

/// Pure capability checks matching Android `DocEditSupport`.
public enum DocEditSupport {
    public static func isNativeCollaborativeOnly(_ detail: DocDetailDTO?) -> Bool {
        detail?.document?.format.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "blocknote"
    }

    public static func canEditOnMobile(
        detail: DocDetailDTO?,
        viewingVersion: DocVersionDTO?,
        mediaKind: DocMediaKind
    ) -> Bool {
        guard viewingVersion == nil, let detail, let doc = detail.document else { return false }
        if doc.format.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "blocknote" {
            return false
        }
        if mediaKind != .markdown && mediaKind != .code {
            return false
        }
        if detail.content?.truncated == true {
            return false
        }
        return !detail.effectiveCurrentVersionId().isEmpty
    }
}

// MARK: - Recent Documents Privacy & Version Consistency (PR #1802 Redline)

/// Strictly version- and tenant-bound thumbnail cache metadata for a recently opened image document.
/// A preview never triggers a file open or network download; any mismatch immediately falls back
/// to a clean file-type icon.
public struct RecentDocumentImage: Equatable, Hashable, Sendable {
    public let versionId: String
    public let localPath: String
    public let tenantId: String

    public init(versionId: String, localPath: String, tenantId: String) {
        self.versionId = versionId
        self.localPath = localPath
        self.tenantId = tenantId
    }

    /// Returns `true` iff both `tenantId` and `versionId` are non-empty and strictly equal
    /// the document's visible tenant and current version ID.
    public func matches(_ doc: DocItemDTO) -> Bool {
        let cleanTenant = tenantId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanVersion = versionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTenant.isEmpty, cleanTenant == doc.tenantId else { return false }
        guard !cleanVersion.isEmpty, let docVersion = doc.effectiveVersionId, cleanVersion == docVersion else {
            return false
        }
        return true
    }
}

/// Enforces PR #1802 Recent Documents privacy & consistency invariants:
/// 1. Only documents successfully opened in the current session AND still visible in the current listing appear.
/// 2. Thumbnails are reused only for `.image` documents whose tenant & version strictly match.
public enum RecentDocumentsPolicy {
    public static let maxRecentCount = 6

    /// Filters session-opened document IDs against the currently visible directory documents.
    /// Deleted, moved, or access-revoked documents disappear immediately.
    public static func visibleRecentDocuments(
        openedIds: [String],
        visibleDocuments: [DocItemDTO]
    ) -> [DocItemDTO] {
        guard !openedIds.isEmpty, !visibleDocuments.isEmpty else { return [] }
        let byId = Dictionary(visibleDocuments.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return openedIds.compactMap { byId[$0] }
    }

    /// Returns a verified `RecentDocumentImage` only when `doc` is an `.image` AND the cached image
    /// strictly matches `doc.tenantId` and `doc.effectiveVersionId` AND the local file exists (if path-based).
    public static func verifiedThumbnail(
        for doc: DocItemDTO,
        in images: [String: RecentDocumentImage],
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> RecentDocumentImage? {
        guard doc.mediaKind == .image else { return nil }
        guard let image = images[doc.id], image.matches(doc) else { return nil }
        let path = image.localPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !path.isEmpty, fileExists(path) else { return nil }
        return image
    }

    /// Records a successfully opened document only when the response document identity matches `requestedDocId`.
    public static func recordSuccessfulOpen(
        requestedDocId: String,
        detail: DocDetailDTO,
        existingIds: [String],
        existingImages: [String: RecentDocumentImage]
    ) -> (ids: [String], images: [String: RecentDocumentImage]) {
        let cleanReq = requestedDocId.trimmingCharacters(in: .whitespacesAndNewlines)
        let responseId = (detail.document?.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? detail.document!.id.trimmingCharacters(in: .whitespacesAndNewlines)
            : detail.docId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanReq.isEmpty, responseId == cleanReq else {
            return (existingIds, existingImages)
        }
        let nextIds = Array(([cleanReq] + existingIds.filter { $0 != cleanReq }).prefix(maxRecentCount))
        let idSet = Set(nextIds)
        var nextImages = existingImages.filter { $0.key != cleanReq && idSet.contains($0.key) }
        if let content = detail.content,
           content.kind.lowercased() == DocMediaKind.image.wireValue,
           !content.versionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
            nextImages[cleanReq] = RecentDocumentImage(
                versionId: content.versionId.trimmingCharacters(in: .whitespacesAndNewlines),
                localPath: content.localPath.trimmingCharacters(in: .whitespacesAndNewlines),
                tenantId: detail.document?.tenantId ?? ""
            )
        }
        return (nextIds, nextImages)
    }
}

// MARK: - Personal Wiki Graph Layout & Memory Helpers

public enum WikiViewMode: String, CaseIterable, Identifiable, Sendable {
    case graph = "GRAPH"
    case pages = "PAGES"

    public var id: String { rawValue }
}

public struct WikiGraphNodePos: Equatable, Identifiable, Sendable {
    public var id: String { node.id }
    public let node: WikiGraphNodeDTO
    public let x: Double
    public let y: Double
    public let radius: Double

    public init(node: WikiGraphNodeDTO, x: Double, y: Double, radius: Double) {
        self.node = node
        self.x = x
        self.y = y
        self.radius = radius
    }
}

/// Pure deterministic Knowledge Graph layout, category filter, and hit-test helper
/// matching Android `WikiGraphLayout` verbatim.
public enum WikiGraphLayout {
    private static let goldenAngle = 2.399963229728653
    private static let relaxationIters = 28
    private static let minDist = 8.0
    private static let padX = 52.0
    private static let padY = 34.0
    private static let bottomLabelClearance = 14.0

    public static func computeLayout(
        nodes: [WikiGraphNodeDTO],
        edges: [WikiGraphEdgeDTO],
        width: Double,
        height: Double
    ) -> [WikiGraphNodePos] {
        guard !nodes.isEmpty, width.isFinite, height.isFinite, width > 1, height > 1 else {
            return []
        }

        let count = nodes.count
        var xs = Array(repeating: 0.0, count: count)
        var ys = Array(repeating: 0.0, count: count)
        var radii = Array(repeating: 12.0, count: count)
        var idxById: [String: Int] = [:]
        idxById.reserveCapacity(count)

        let cx = width / 2.0
        let cy = height / 2.0
        let radX = max(20.0, width * 0.34)
        let radY = max(20.0, height * 0.34)

        for i in 0 ..< count {
            let n = nodes[i]
            idxById[n.id] = i
            let angle = Double(i) * goldenAngle
            let scale = sqrt(Double(i + 1) / Double(count + 1))
            xs[i] = cx + cos(angle) * radX * scale
            ys[i] = cy + sin(angle) * radY * scale
            radii[i] = n.size > 0
                ? min(18.0, max(9.0, 8.0 + sqrt(Double(n.size)) / 10.0))
                : 12.0
        }

        let maxX = max(padX + 1.0, width - padX)
        let maxY = max(padY + 1.0, height - padY - bottomLabelClearance)

        for _ in 0 ..< relaxationIters {
            var dispX = Array(repeating: 0.0, count: count)
            var dispY = Array(repeating: 0.0, count: count)

            for i in 0 ..< count {
                for j in (i + 1) ..< count {
                    var dx = xs[i] - xs[j]
                    var dy = ys[i] - ys[j]
                    var dist = hypot(dx, dy)
                    if dist < minDist {
                        dist = minDist
                        dx = Double(i - j + 1)
                        dy = 1.0
                        let d2 = hypot(dx, dy)
                        dx /= d2
                        dy /= d2
                    } else {
                        dx /= dist
                        dy /= dist
                    }
                    let rep = min(24.0, 2400.0 / (dist * dist))
                    dispX[i] += dx * rep
                    dispY[i] += dy * rep
                    dispX[j] -= dx * rep
                    dispY[j] -= dy * rep
                }
            }

            for e in edges {
                guard let si = idxById[e.source], let ti = idxById[e.target], si != ti else { continue }
                let dx = xs[ti] - xs[si]
                let dy = ys[ti] - ys[si]
                let dist = hypot(dx, dy)
                guard dist >= 1.0 else { continue }
                let pull = (dist - 102.0) * 0.06
                let ux = dx / dist
                let uy = dy / dist
                dispX[si] += ux * pull
                dispY[si] += uy * pull
                dispX[ti] -= ux * pull
                dispY[ti] -= uy * pull
            }

            for i in 0 ..< count {
                dispX[i] += (cx - xs[i]) * 0.025
                dispY[i] += (cy - ys[i]) * 0.025
                var nx = xs[i] + max(-18.0, min(18.0, dispX[i]))
                var ny = ys[i] + max(-18.0, min(18.0, dispY[i]))
                if !nx.isFinite { nx = cx }
                if !ny.isFinite { ny = cy }
                xs[i] = max(padX, min(maxX, nx))
                ys[i] = max(padY, min(maxY, ny))
            }
        }

        return (0 ..< count).map { i in
            WikiGraphNodePos(node: nodes[i], x: xs[i], y: ys[i], radius: radii[i])
        }
    }

    public static func hitTest(
        positions: [WikiGraphNodePos],
        px: Double,
        py: Double,
        hitPadding: Double = 14.0,
        maxDistance: Double = 28.0
    ) -> WikiGraphNodeDTO? {
        guard px.isFinite, py.isFinite else { return nil }
        var best: WikiGraphNodeDTO?
        var bestDist = maxDistance
        for np in positions {
            let d = hypot(px - np.x, py - np.y)
            if d <= np.radius + hitPadding && d < bestDist {
                bestDist = d
                best = np.node
            }
        }
        return best
    }

    public static func screenToCanvas(
        tapX: Double,
        tapY: Double,
        canvasWidth: Double,
        canvasHeight: Double,
        scale: Double,
        panX: Double,
        panY: Double
    ) -> (x: Double, y: Double) {
        let safeScale = (scale.isFinite && scale > 0.01) ? scale : 1.0
        let cx = canvasWidth / 2.0
        let cy = canvasHeight / 2.0
        let x = cx + (tapX - panX - cx) / safeScale
        let y = cy + (tapY - panY - cy) / safeScale
        return (x, y)
    }

    public static func collectCategories(nodes: [WikiGraphNodeDTO]) -> [String] {
        Array(Set(nodes.map(\.normalizedCategory))).sorted()
    }

    public static func filterGraph(
        nodes: [WikiGraphNodeDTO],
        edges: [WikiGraphEdgeDTO],
        category: String
    ) -> (nodes: [WikiGraphNodeDTO], edges: [WikiGraphEdgeDTO]) {
        let clean = category.trimmingCharacters(in: .whitespacesAndNewlines)
        let visibleNodes = clean.isEmpty ? nodes : nodes.filter { $0.normalizedCategory == clean }
        let visibleIds = Set(visibleNodes.map(\.id))
        let visibleEdges = edges.filter { visibleIds.contains($0.source) && visibleIds.contains($0.target) }
        return (visibleNodes, visibleEdges)
    }

    public static func fallbackNodes(from documents: [DocItemDTO]) -> [WikiGraphNodeDTO] {
        documents.map { doc in
            WikiGraphNodeDTO(
                id: doc.id,
                title: doc.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? doc.id : doc.title,
                category: "Project",
                body: doc.format
            )
        }
    }

    public static func truncateLabel(_ text: String, maxUnits: Int = 18) -> String {
        var total = 0
        for scalar in text.unicodeScalars {
            total += scalar.value >= 0x1100 ? 2 : 1
        }
        if total <= maxUnits { return text }
        let limit = max(1, maxUnits - 1)
        var out = ""
        var units = 0
        for ch in text {
            let w = (ch.unicodeScalars.first?.value ?? 0) >= 0x1100 ? 2 : 1
            if units + w > limit { break }
            out.append(ch)
            units += w
        }
        return "\(out)..."
    }
}

public enum MemoryFilterKind: String, CaseIterable, Identifiable, Sendable {
    case all = ""
    case daily = "daily"
    case weekly = "weekly"
    case meetings = "meeting"

    public var id: String { rawValue }
    public var wireValue: String { rawValue }
}

public enum MemoryHelpers {
    public static func filterEntries(
        _ entries: [PersonalMemoryEntryDTO],
        filter: MemoryFilterKind
    ) -> [PersonalMemoryEntryDTO] {
        guard filter != .all else { return entries }
        let want = filter.wireValue.lowercased()
        return entries.filter { $0.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == want }
    }

    public static func mergeTranscriptEvents(
        existing: [VoiceTranscriptEventDTO],
        incoming: [VoiceTranscriptEventDTO],
        reset: Bool
    ) -> [VoiceTranscriptEventDTO] {
        var order: [String] = []
        var byKey: [String: VoiceTranscriptEventDTO] = [:]

        func upsert(_ ev: VoiceTranscriptEventDTO) {
            let key = ev.stableKey
            if byKey[key] == nil {
                order.append(key)
            }
            byKey[key] = ev
        }

        if !reset {
            for ev in existing { upsert(ev) }
        }
        for ev in incoming { upsert(ev) }
        return order.compactMap { byKey[$0] }
    }

    public static func formatDurationMs(_ ms: Int64) -> String {
        let totalSeconds = max(0, ms) / 1000
        let hours = totalSeconds / 3600
        let minutes = (totalSeconds % 3600) / 60
        let seconds = totalSeconds % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, seconds)
        }
        return String(format: "%02d:%02d", minutes, seconds)
    }
}

// MARK: - Global Search Engine (Live + FTS5 Offline + Helpers)

public enum SearchGroup: String, CaseIterable, Identifiable, Sendable {
    case messages = "messages"
    case rooms = "rooms"
    case documents = "documents"
    case work = "work"
    case helpers = "helpers"
    case other = "other"

    public var id: String { rawValue }
}

public struct SearchSection: Equatable, Identifiable, Sendable {
    public var id: String { group.rawValue }
    public let group: SearchGroup
    public let hits: [SearchHitDTO]

    public init(group: SearchGroup, hits: [SearchHitDTO]) {
        self.group = group
        self.hits = hits
    }
}

public enum SearchTarget: Equatable, Sendable {
    case room(roomId: String, focusMessageId: String?)
    case document(docId: String, title: String)
    case work(entityId: String, kind: String)
    case helper(helperId: String)
    case none
}

public struct SnippetRun: Equatable, Sendable {
    public let text: String
    public let highlighted: Bool

    public init(text: String, highlighted: Bool) {
        self.text = text
        self.highlighted = highlighted
    }
}

/// Pure global search grouping, target resolution, and FTS5/live snippet highlight engine
/// matching Android `GlobalSearch.kt` plus Helpers coverage.
public enum GlobalSearchEngine {
    public static let debounceMs: UInt64 = 300
    public static let resultLimit: Int = 30
    public static let maxRecentQueries: Int = 8

    public static func normalizeQuery(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func groupOf(kind: String) -> SearchGroup {
        switch kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "message": return .messages
        case "room": return .rooms
        case "document": return .documents
        case "work_item", "routine", "pocket_note": return .work
        case "helper": return .helpers
        default: return .other
        }
    }

    /// Groups hits in fixed section order while preserving ranking inside each section.
    public static func group(_ hits: [SearchHitDTO]) -> [SearchSection] {
        var buckets: [SearchGroup: [SearchHitDTO]] = [:]
        for hit in hits {
            let g = groupOf(kind: hit.kind)
            buckets[g, default: []].append(hit)
        }
        return SearchGroup.allCases.compactMap { g in
            guard let list = buckets[g], !list.isEmpty else { return nil }
            return SearchSection(group: g, hits: list)
        }
    }

    public static func targetOf(_ hit: SearchHitDTO) -> SearchTarget {
        let roomId = hit.roomId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyRoomId = (roomId?.isEmpty == false) ? roomId : nil
        let entityId = hit.entityId.trimmingCharacters(in: .whitespacesAndNewlines)

        switch groupOf(kind: hit.kind) {
        case .messages:
            guard let rid = nonEmptyRoomId else { return .none }
            return .room(roomId: rid, focusMessageId: entityId.isEmpty ? nil : entityId)
        case .rooms:
            guard let rid = nonEmptyRoomId ?? (entityId.isEmpty ? nil : entityId) else { return .none }
            return .room(roomId: rid, focusMessageId: nil)
        case .documents:
            guard !entityId.isEmpty else { return .none }
            return .document(docId: entityId, title: hit.title)
        case .work:
            return .work(entityId: entityId, kind: hit.kind)
        case .helpers:
            guard !entityId.isEmpty else { return .none }
            return .helper(helperId: entityId)
        case .other:
            return .none
        }
    }

    /// Splits a snippet into highlighted runs. Offline FTS5 snippets mark matches with `[` and `]`;
    /// live snippets are highlighted by case-insensitive substring matching.
    public static func snippetRuns(
        snippet: String,
        query: String,
        bracketMarked: Bool
    ) -> [SnippetRun] {
        guard !snippet.isEmpty else { return [] }
        return bracketMarked ? bracketRuns(snippet) : queryRuns(snippet, query: normalizeQuery(query))
    }

    private static func bracketRuns(_ snippet: String) -> [SnippetRun] {
        var runs: [SnippetRun] = []
        var idx = snippet.startIndex
        while idx < snippet.endIndex {
            guard let open = snippet[idx...].firstIndex(of: "["),
                  let close = snippet[snippet.index(after: open)...].firstIndex(of: "]")
            else {
                runs.append(SnippetRun(text: String(snippet[idx...]), highlighted: false))
                break
            }
            if open > idx {
                runs.append(SnippetRun(text: String(snippet[idx ..< open]), highlighted: false))
            }
            let innerStart = snippet.index(after: open)
            if close > innerStart {
                runs.append(SnippetRun(text: String(snippet[innerStart ..< close]), highlighted: true))
            }
            idx = snippet.index(after: close)
        }
        return runs
    }

    private static func queryRuns(_ snippet: String, query: String) -> [SnippetRun] {
        guard !query.isEmpty else { return [SnippetRun(text: snippet, highlighted: false)] }
        var runs: [SnippetRun] = []
        var searchStart = snippet.startIndex
        while searchStart < snippet.endIndex {
            guard let range = snippet.range(
                of: query,
                options: [.caseInsensitive],
                range: searchStart ..< snippet.endIndex
            ) else {
                runs.append(SnippetRun(text: String(snippet[searchStart...]), highlighted: false))
                break
            }
            if range.lowerBound > searchStart {
                runs.append(SnippetRun(text: String(snippet[searchStart ..< range.lowerBound]), highlighted: false))
            }
            runs.append(SnippetRun(text: String(snippet[range]), highlighted: true))
            searchStart = range.upperBound
        }
        return runs
    }

    public static func insertRecentQuery(_ query: String, into existing: [String]) -> [String] {
        let clean = normalizeQuery(query)
        guard !clean.isEmpty else { return existing }
        let filtered = existing.filter { $0.caseInsensitiveCompare(clean) != .orderedSame }
        return Array(([clean] + filtered).prefix(maxRecentQueries))
    }
}
