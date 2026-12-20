import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Feature controller for Library Docs (My Files / Shared / Room Docs), session-scoped
/// Recent Documents with strict PR #1802 privacy & version consistency, and full Document Reader
/// (Markdown/Code inline edit + save, Image, Sandboxed HTML, PDF, Versions/History, Comments, Upload, Export).
@MainActor
@Observable
public final class DocsController {
    public static let maxUploadBytes: Int64 = 25 * 1024 * 1024

    // Tree state
    public var recentlyOpenedIds: [String] = []
    public var recentImages: [String: RecentDocumentImage] = [:]
    public var activeView: DocsTreeView = .my
    public var selectedRoomId: String = ""
    public var folderTrails: [DocsTreeView: [DocFolderCrumb]] = [:]
    public var treesByKey: [String: DocsTreeResponseDTO] = [:]
    public var treeLoading: Bool = false
    public var treeMutating: Bool = false
    public var uploading: Bool = false
    public var treeError: String?

    // Reader state
    public var readerDocId: String = ""
    public var readerInitialTitle: String = ""
    public var readerLoading: Bool = false
    public var readerDetail: DocDetailDTO?
    public var readerActiveContent: DocContentDTO?
    public var readerViewingVersion: DocVersionDTO?
    public var readerLoadingVersionId: String?
    public var readerRestoringHistoryId: String?
    public var readerPreviewSession: DocPreviewSessionDTO?
    public var readerPreviewLoading: Bool = false
    public var readerPreviewError: String?
    public var readerCommentBusy: Bool = false
    public var readerMutating: Bool = false
    public var readerSavingContent: Bool = false
    public var readerSaveConflict: Bool = false
    public var readerError: String?

    private let bridge: any CoreBridgeClient
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private let onRefreshScopes: ([String]) async -> Void
    private let onRecordRecentOpen: (String, RecentDocumentImage?) -> Void
    private let onRemoveRecentDoc: (String) -> Void

    private var boundScopeKey: WorkIdentityScopeKey?
    private var localSeq: Int = 100
    private var localDemoDocs: [String: DocDetailDTO] = [:]
    private var treeLoadGen: UInt64 = 0
    private var readerLoadGen: UInt64 = 0

    public init(
        bridge: any CoreBridgeClient,
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void,
        onRefreshScopes: @escaping ([String]) async -> Void,
        onRecordRecentOpen: @escaping (String, RecentDocumentImage?) -> Void = { _, _ in },
        onRemoveRecentDoc: @escaping (String) -> Void = { _ in }
    ) {
        self.bridge = bridge
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.onToast = onToast
        self.onRefreshScopes = onRefreshScopes
        self.onRecordRecentOpen = onRecordRecentOpen
        self.onRemoveRecentDoc = onRemoveRecentDoc
    }

    // MARK: - Computed Helpers

    public var currentTrail: [DocFolderCrumb] {
        activeView == .room ? [] : (folderTrails[activeView] ?? [])
    }

    public var currentFolderId: String? {
        currentTrail.last?.id
    }

    public static func treeCacheKey(view: DocsTreeView, roomId: String) -> String {
        view == .room ? "room:\(roomId)" : view.wireValue
    }

    public var activeTreeKey: String {
        Self.treeCacheKey(view: activeView, roomId: selectedRoomId)
    }

    public var activeTree: DocsTreeResponseDTO? {
        treesByKey[activeTreeKey]
    }

    public var readerTitle: String {
        if let t = readerDetail?.document?.title.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            return t
        }
        if !readerInitialTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return readerInitialTitle
        }
        return readerDocId
    }

    public var readerEffectiveContent: DocContentDTO? {
        readerActiveContent ?? readerDetail?.content
    }

    public var readerMediaKind: DocMediaKind {
        let content = readerEffectiveContent
        let doc = readerDetail?.document
        let name: String = {
            if let fn = content?.filename, !fn.isEmpty { return fn }
            if let dt = doc?.title, !dt.isEmpty { return dt }
            return readerInitialTitle
        }()
        return DocContentClassifier.classify(
            serverKind: content?.kind,
            mimeType: content?.mime,
            format: doc?.format,
            representationFormat: doc?.representationFormat,
            filename: name
        )
    }

    public var readerIsPdf: Bool {
        let content = readerEffectiveContent
        let doc = readerDetail?.document
        return DocContentClassifier.isPdf(
            mimeType: content?.mime,
            filename: content?.filename.isEmpty == false ? content?.filename : doc?.title,
            format: doc?.format
        )
    }

    public var isNativeCollabOnly: Bool {
        DocEditSupport.isNativeCollaborativeOnly(readerDetail)
    }

    public var canEditCurrentDocument: Bool {
        DocEditSupport.canEditOnMobile(
            detail: readerDetail,
            viewingVersion: readerViewingVersion,
            mediaKind: readerMediaKind
        )
    }

    public func visibleListing(fallbackDocs: [DocItemDTO]) -> DocTreeListing {
        let tree = activeTree
        switch activeView {
        case .room:
            return DocTreeListing(folders: [], documents: tree?.documents ?? [])
        case .my:
            let fallback = (tree?.documents.isEmpty == false) ? (tree?.documents ?? []) : fallbackDocs
            return DocsTreeNavigator.visibleLevel(
                nodes: tree?.nodes ?? [],
                fallbackDocs: fallback,
                currentFolderId: currentFolderId
            )
        case .shared:
            return DocsTreeNavigator.visibleLevel(
                nodes: tree?.nodes ?? [],
                fallbackDocs: tree?.documents ?? [],
                currentFolderId: currentFolderId
            )
        }
    }

    /// PR #1802 Privacy Invariant: returns ONLY documents successfully opened in this session
    /// that remain visible in the current listing.
    public func visibleRecentDocuments(fallbackDocs: [DocItemDTO]) -> [DocItemDTO] {
        let listing = visibleListing(fallbackDocs: fallbackDocs)
        return RecentDocumentsPolicy.visibleRecentDocuments(
            openedIds: recentlyOpenedIds,
            visibleDocuments: listing.documents
        )
    }

    // MARK: - Scope Isolation & Reset

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            clearAllCaches()
        }
        boundScopeKey = scope
    }

    public func clearAllCaches() {
        treeLoadGen &+= 1
        readerLoadGen &+= 1
        recentlyOpenedIds.removeAll()
        recentImages.removeAll()
        activeView = .my
        selectedRoomId = ""
        folderTrails.removeAll()
        treesByKey.removeAll()
        treeLoading = false
        treeMutating = false
        uploading = false
        treeError = nil
        localDemoDocs.removeAll()
        clearReaderState()
    }

    public func clearReaderState() {
        readerDocId = ""
        readerInitialTitle = ""
        readerLoading = false
        readerDetail = nil
        readerActiveContent = nil
        readerViewingVersion = nil
        readerLoadingVersionId = nil
        readerRestoringHistoryId = nil
        readerPreviewSession = nil
        readerPreviewLoading = false
        readerPreviewError = nil
        readerCommentBusy = false
        readerMutating = false
        readerSavingContent = false
        readerSaveConflict = false
        readerError = nil
    }

    // MARK: - Tree Navigation & Loading

    public func selectView(_ view: DocsTreeView, availableRooms: [RoomListItemDTO] = []) async {
        let resolvedRoomId: String = {
            guard view == .room else { return selectedRoomId }
            if !selectedRoomId.isEmpty, availableRooms.contains(where: { $0.id == selectedRoomId }) {
                return selectedRoomId
            }
            return availableRooms.first(where: { !$0.isArchived })?.id
                ?? availableRooms.first?.id
                ?? selectedRoomId
        }()
        activeView = view
        selectedRoomId = resolvedRoomId
        treeError = nil
        if view != .room || !resolvedRoomId.isEmpty {
            await loadTree(view: view, roomId: resolvedRoomId, force: false)
        }
    }

    public func selectRoom(_ roomId: String) async {
        let clean = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        activeView = .room
        selectedRoomId = clean
        treeError = nil
        await loadTree(view: .room, roomId: clean, force: true)
    }

    public func enterFolder(_ folder: DocTreeNodeDTO) {
        guard activeView != .room else { return }
        folderTrails[activeView] = DocsTreeNavigator.pushFolder(trail: currentTrail, folder: folder)
    }

    @discardableResult
    public func popFolder() -> Bool {
        guard activeView != .room, !currentTrail.isEmpty else { return false }
        folderTrails[activeView] = DocsTreeNavigator.popFolder(trail: currentTrail)
        return true
    }

    public func navigateToCrumb(_ index: Int) {
        guard activeView != .room else { return }
        folderTrails[activeView] = DocsTreeNavigator.navigateToCrumb(trail: currentTrail, index: index)
    }

    public func loadTree(
        view: DocsTreeView? = nil,
        roomId: String? = nil,
        force: Bool = false
    ) async {
        let targetView = view ?? activeView
        let targetRoom = (roomId ?? selectedRoomId).trimmingCharacters(in: .whitespacesAndNewlines)
        if targetView == .room && targetRoom.isEmpty {
            treeLoading = false
            treeError = nil
            return
        }
        let key = Self.treeCacheKey(view: targetView, roomId: targetRoom)
        if !force && treesByKey[key] != nil && treeError == nil {
            return
        }

        treeLoadGen &+= 1
        let gen = treeLoadGen
        treeLoading = true
        treeError = nil

        var payloadObj: [String: JSONValue] = ["view": .string(targetView.wireValue)]
        if targetView == .room {
            payloadObj["room_id"] = .string(targetRoom)
        }
        let resp = await bridge.dispatch(type: "docs.tree", payload: .object(payloadObj))
        guard gen == treeLoadGen else { return }

        if resp.ok, let decoded = try? resp.data?.decode(DocsTreeResponseDTO.self) {
            let finalTree = isDemoMode()
                ? mergeDemoTree(coreTree: decoded, view: targetView, roomId: targetRoom)
                : decoded
            treesByKey[key] = finalTree
            if targetView != .room {
                folderTrails[targetView] = DocsTreeNavigator.reconcileTrail(
                    trail: folderTrails[targetView] ?? [],
                    nodes: finalTree.nodes
                )
            }
            treeLoading = false
            treeError = nil
            return
        }

        if isDemoMode() {
            let fallback = Wave7DemoFixtures.demoDocsTree(
                view: targetView,
                roomId: targetRoom,
                language: languageProvider()
            )
            treesByKey[key] = fallback
            treeLoading = false
            treeError = nil
            return
        }

        treeLoading = false
        treeError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_load_tree", language: languageProvider())
    }

    private func mergeDemoTree(
        coreTree: DocsTreeResponseDTO,
        view: DocsTreeView,
        roomId: String
    ) -> DocsTreeResponseDTO {
        let fixture = Wave7DemoFixtures.demoDocsTree(
            view: view,
            roomId: roomId,
            language: languageProvider()
        )
        if view == .room {
            var mergedDocs = fixture.documents
            for d in coreTree.documents where !mergedDocs.contains(where: { $0.id == d.id }) {
                mergedDocs.append(d)
            }
            return DocsTreeResponseDTO(
                view: view.wireValue,
                roomId: roomId,
                nodes: [],
                documents: mergedDocs,
                fallbackUsed: coreTree.fallbackUsed,
                demo: true
            )
        }
        var mergedNodes = fixture.nodes
        let existingIds = Set(mergedNodes.map(\.id))
        let existingDocIds = Set(mergedNodes.compactMap { $0.document?.id ?? ($0.documentId.isEmpty ? nil : $0.documentId) })
        // Preserve any locally created folders/documents from existing cache or Go demo mutations
        if let prev = treesByKey[Self.treeCacheKey(view: view, roomId: roomId)] {
            for node in prev.nodes {
                if node.id.hasPrefix("fold_local_") || node.id.hasPrefix("node_local_") {
                    if !existingIds.contains(node.id) {
                        mergedNodes.insert(node, at: 0)
                    }
                }
            }
        }
        for node in coreTree.nodes {
            let docId = node.document?.id ?? node.documentId
            if node.isFolder {
                if !mergedNodes.contains(where: { $0.id == node.id }) {
                    mergedNodes.append(node)
                }
            } else if !docId.isEmpty && !existingDocIds.contains(docId) && !mergedNodes.contains(where: { $0.documentId == docId }) {
                // Keep newly created/uploaded Go demo documents right at top of current level
                if !docId.hasPrefix("doc_demo_") {
                    mergedNodes.insert(node, at: 0)
                }
            }
        }
        return DocsTreeResponseDTO(
            view: view.wireValue,
            roomId: roomId,
            nodes: mergedNodes,
            documents: coreTree.documents,
            fallbackUsed: coreTree.fallbackUsed,
            demo: true
        )
    }

    // MARK: - Create Folder / Create Note / Upload / Rename / Delete

    @discardableResult
    public func createFolder(name: String, parentId: String? = nil) -> DocTreeNodeDTO? {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        localSeq += 1
        let now = ISO8601DateFormatter().string(from: Date())
        let folder = DocTreeNodeDTO(
            id: "fold_local_\(localSeq)",
            nodeKind: "folder",
            parentId: parentId ?? currentFolderId,
            sortKey: "00",
            name: clean,
            createdAt: now,
            updatedAt: now
        )
        let key = DocsTreeView.my.wireValue
        var tree = treesByKey[key] ?? DocsTreeResponseDTO(view: key, demo: isDemoMode())
        tree.nodes.insert(folder, at: 0)
        treesByKey[key] = tree
        onToast(TownL10n.string("ios_w7_docs_folder_created_toast", language: languageProvider()), false)
        return folder
    }

    @discardableResult
    public func createDocument(
        title: String,
        parentId: String? = nil,
        initialContent: String = "",
        editableFile: Bool = true
    ) async -> DocItemDTO? {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedParent = (parentId ?? currentFolderId)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyParent = (resolvedParent?.isEmpty == false) ? resolvedParent : nil

        treeMutating = true
        defer { treeMutating = false }

        let idemKey = "docnew_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        var obj: [String: JSONValue] = [
            "representation_format": .string("markdown"),
            "editable_file": .bool(editableFile),
            "idempotency_key": .string(idemKey),
        ]
        if !cleanTitle.isEmpty { obj["title"] = .string(cleanTitle) }
        if let nonEmptyParent { obj["parent_id"] = .string(nonEmptyParent) }
        if !initialContent.isEmpty { obj["initial_content"] = .string(initialContent) }

        let resp = await bridge.dispatch(type: "docs.create", payload: .object(obj))
        if resp.ok, let created = (try? resp.data?.decode(DocMutationResponseDTO.self))?.document, !created.id.isEmpty {
            insertLocalTreeDoc(created, parentId: nonEmptyParent)
            await onRefreshScopes(["library"])
            if !isDemoMode() {
                await loadTree(view: .my, force: true)
            }
            onToast(TownL10n.string("docs_toast_created", language: languageProvider()), false)
            return created
        }

        if isDemoMode() {
            localSeq += 1
            let resolvedTitle: String = {
                if cleanTitle.isEmpty { return "Untitled Note.md" }
                if editableFile && !cleanTitle.contains(".") { return "\(cleanTitle).md" }
                return cleanTitle
            }()
            let now = ISO8601DateFormatter().string(from: Date())
            let docId = "doc_local_\(localSeq)"
            let verId = "dv_local_\(localSeq)"
            let body = initialContent.isEmpty ? "# \(resolvedTitle.replacingOccurrences(of: ".md", with: ""))\n\n" : initialContent
            let created = DocItemDTO(
                id: docId,
                tenantId: Wave7DemoFixtures.tenantId,
                title: resolvedTitle,
                format: "md",
                representationFormat: "md",
                status: "active",
                canEditNativeContent: true,
                createdAt: now,
                updatedAt: now,
                currentVersionId: verId
            )
            localDemoDocs[docId] = DocDetailDTO(
                docId: docId,
                document: created,
                content: DocContentDTO(kind: "markdown", mime: "text/markdown", text: body, sizeBytes: Int64(body.utf8.count), versionId: verId, filename: resolvedTitle),
                versions: [DocVersionDTO(id: verId, documentId: docId, versionNumber: 1, filename: resolvedTitle, mediaType: "text/markdown", representationFormat: "md", sizeBytes: Int64(body.utf8.count), source: "editor", createdAt: now)],
                demo: true,
                currentVersionId: verId
            )
            insertLocalTreeDoc(created, parentId: nonEmptyParent)
            onToast(TownL10n.string("docs_toast_created", language: languageProvider()), false)
            return created
        }

        let errMsg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_create", language: languageProvider())
        onToast(errMsg, true)
        return nil
    }

    @discardableResult
    public func uploadFileData(
        data: Data,
        filename: String,
        mediaType: String,
        parentId: String? = nil
    ) async -> DocItemDTO? {
        guard !data.isEmpty else {
            onToast(TownL10n.string("docs_err_upload_read", language: languageProvider()), true)
            return nil
        }
        guard Int64(data.count) <= Self.maxUploadBytes else {
            onToast(TownL10n.string("docs_err_upload_too_large", language: languageProvider()), true)
            return nil
        }
        let cleanName = DocContentClassifier.sanitizeFilename(filename, fallback: "document")
        let cleanParent = (parentId ?? currentFolderId)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyParent = (cleanParent?.isEmpty == false) ? cleanParent : nil

        uploading = true
        defer { uploading = false }

        let localId = "docup_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12))"
        let stageDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-doc-uploads", isDirectory: true)
        try? FileManager.default.createDirectory(at: stageDir, withIntermediateDirectories: true)
        let stagedURL = stageDir.appendingPathComponent("\(localId)_\(cleanName)")
        do {
            try data.write(to: stagedURL, options: .atomic)
        } catch {
            onToast(TownL10n.string("docs_err_upload_read", language: languageProvider()), true)
            return nil
        }
        defer { try? FileManager.default.removeItem(at: stagedURL) }

        var obj: [String: JSONValue] = [
            "path": .string(stagedURL.path),
            "filename": .string(cleanName),
            "media_type": .string(mediaType.isEmpty ? "application/octet-stream" : mediaType),
            "representation_format": .string("file"),
            "idempotency_key": .string(localId),
        ]
        if let nonEmptyParent { obj["parent_id"] = .string(nonEmptyParent) }

        let resp = await bridge.dispatch(type: "docs.upload", payload: .object(obj))
        if resp.ok, let uploaded = (try? resp.data?.decode(DocMutationResponseDTO.self))?.document, !uploaded.id.isEmpty {
            insertLocalTreeDoc(uploaded, parentId: nonEmptyParent)
            await onRefreshScopes(["library"])
            if !isDemoMode() {
                await loadTree(view: .my, force: true)
            }
            onToast(TownL10n.string("docs_toast_uploaded", language: languageProvider()), false)
            return uploaded
        }

        if isDemoMode() {
            localSeq += 1
            let now = ISO8601DateFormatter().string(from: Date())
            let docId = "doc_up_\(localSeq)"
            let verId = "dv_up_\(localSeq)"
            let kind = DocContentClassifier.classify(mimeType: mediaType, filename: cleanName)
            let persistedURL = stageDir.appendingPathComponent("demo_\(docId)_\(cleanName)")
            try? data.write(to: persistedURL, options: .atomic)
            let uploaded = DocItemDTO(
                id: docId,
                tenantId: Wave7DemoFixtures.tenantId,
                title: cleanName,
                format: kind.wireValue,
                representationFormat: "file",
                status: "active",
                createdAt: now,
                updatedAt: now,
                currentVersionId: verId
            )
            let textContent = (kind == .markdown || kind == .code || kind == .html)
                ? (String(data: data, encoding: .utf8) ?? "")
                : ""
            localDemoDocs[docId] = DocDetailDTO(
                docId: docId,
                document: uploaded,
                content: DocContentDTO(
                    kind: kind.wireValue,
                    mime: mediaType,
                    text: textContent,
                    localPath: persistedURL.path,
                    sizeBytes: Int64(data.count),
                    versionId: verId,
                    filename: cleanName
                ),
                versions: [DocVersionDTO(id: verId, documentId: docId, versionNumber: 1, filename: cleanName, mediaType: mediaType, representationFormat: "file", sizeBytes: Int64(data.count), source: "upload", createdAt: now)],
                demo: true,
                currentVersionId: verId
            )
            insertLocalTreeDoc(uploaded, parentId: nonEmptyParent)
            onToast(TownL10n.string("docs_toast_uploaded", language: languageProvider()), false)
            return uploaded
        }

        let errMsg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_upload", language: languageProvider())
        onToast(errMsg, true)
        return nil
    }

    @discardableResult
    public func renameDocument(docId: String, newTitle: String) async -> DocItemDTO? {
        let cleanId = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTitle = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !cleanTitle.isEmpty else { return nil }

        treeMutating = true
        readerMutating = true
        defer {
            treeMutating = false
            readerMutating = false
        }

        let resp = await bridge.dispatch(
            type: "docs.update",
            payload: .object([
                "doc_id": .string(cleanId),
                "title": .string(cleanTitle),
            ])
        )
        if resp.ok, let updated = (try? resp.data?.decode(DocMutationResponseDTO.self))?.document, !updated.id.isEmpty {
            applyLocalRename(updated)
            await onRefreshScopes(["library"])
            onToast(TownL10n.string("docs_toast_renamed", language: languageProvider()), false)
            return updated
        }

        if isDemoMode() {
            var base = readerDetail?.document
                ?? localDemoDocs[cleanId]?.document
                ?? findDocInTrees(cleanId)
                ?? DocItemDTO(id: cleanId, tenantId: Wave7DemoFixtures.tenantId)
            base.title = cleanTitle
            base.updatedAt = ISO8601DateFormatter().string(from: Date())
            applyLocalRename(base)
            onToast(TownL10n.string("docs_toast_renamed", language: languageProvider()), false)
            return base
        }

        let errMsg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_rename", language: languageProvider())
        onToast(errMsg, true)
        return nil
    }

    @discardableResult
    public func deleteDocument(docId: String) async -> Bool {
        let cleanId = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return false }

        treeMutating = true
        readerMutating = true
        defer {
            treeMutating = false
            readerMutating = false
        }

        let resp = await bridge.dispatch(
            type: "docs.delete",
            payload: .object(["doc_id": .string(cleanId)])
        )
        if resp.ok || isDemoMode() {
            removeLocalDoc(cleanId)
            await onRefreshScopes(["library"])
            onToast(TownL10n.string("docs_toast_deleted", language: languageProvider()), false)
            return true
        }

        let errMsg = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_delete", language: languageProvider())
        onToast(errMsg, true)
        return false
    }

    // MARK: - Document Reader & Recent Documents Privacy Recording

    /// Strictly records a document in Recent Documents ONLY after a successful `docs.get`
    /// where the loaded document identity matches the requested ID.
    public func recordOpen(requestedDocId: String, detail: DocDetailDTO) {
        let updated = RecentDocumentsPolicy.recordSuccessfulOpen(
            requestedDocId: requestedDocId,
            detail: detail,
            existingIds: recentlyOpenedIds,
            existingImages: recentImages
        )
        recentlyOpenedIds = updated.ids
        recentImages = updated.images
        if updated.ids.first == requestedDocId {
            onRecordRecentOpen(requestedDocId, updated.images[requestedDocId])
        }
    }

    /// Seeds a deterministic Recent Documents demo state showcasing BOTH:
    /// 1. A matching image thumbnail (`docSwatchId` with matching `versionId` & `tenantId`), AND
    /// 2. A stale-version image (`docStaleThumbId` whose cached thumbnail version mismatches `currentVersionId`, proving immediate fallback to file-type icon!).
    public func seedDemoRecentShowcase() {
        guard isDemoMode() else { return }
        let lang = languageProvider()
        if let review = Wave7DemoFixtures.demoDocDetail(docId: Wave7DemoFixtures.docReviewId, fallbackTitle: "", language: lang) {
            recordOpen(requestedDocId: Wave7DemoFixtures.docReviewId, detail: review)
        }
        if let swatch = Wave7DemoFixtures.demoDocDetail(docId: Wave7DemoFixtures.docSwatchId, fallbackTitle: "", language: lang) {
            recordOpen(requestedDocId: Wave7DemoFixtures.docSwatchId, detail: swatch)
        }
        // Record stale-version image: open succeeded, then simulate newer server version so thumbnail version mismatches -> icon fallback!
        if let stale = Wave7DemoFixtures.demoDocDetail(docId: Wave7DemoFixtures.docStaleThumbId, fallbackTitle: "", language: lang) {
            recordOpen(requestedDocId: Wave7DemoFixtures.docStaleThumbId, detail: stale)
            recentImages[Wave7DemoFixtures.docStaleThumbId] = RecentDocumentImage(
                versionId: Wave7DemoFixtures.docStaleThumbOldVerId,
                localPath: Wave7DemoFixtures.ensureDemoSwatchPngPath(),
                tenantId: Wave7DemoFixtures.tenantId
            )
            onRecordRecentOpen(Wave7DemoFixtures.docStaleThumbId, recentImages[Wave7DemoFixtures.docStaleThumbId])
        }
    }

    public func loadDocument(docId: String, initialTitle: String = "") async {
        let cleanId = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return }
        let cleanTitle = initialTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let sameDoc = readerDocId == cleanId

        readerLoadGen &+= 1
        let gen = readerLoadGen
        readerDocId = cleanId
        readerInitialTitle = cleanTitle.isEmpty ? (sameDoc ? readerInitialTitle : "") : cleanTitle
        readerLoading = true
        readerViewingVersion = nil
        readerSavingContent = false
        readerSaveConflict = false
        readerError = nil
        readerPreviewSession = nil
        readerPreviewError = nil
        if !sameDoc {
            readerDetail = nil
            readerActiveContent = nil
        }

        if isDemoMode(), let local = localDemoDocs[cleanId] {
            readerLoading = false
            readerDetail = local
            readerActiveContent = local.content
            recordOpen(requestedDocId: cleanId, detail: local)
            return
        }

        if isDemoMode(),
           let fixture = Wave7DemoFixtures.demoDocDetail(docId: cleanId, fallbackTitle: cleanTitle, language: languageProvider())
        {
            localDemoDocs[cleanId] = fixture
            readerLoading = false
            readerDetail = fixture
            readerActiveContent = fixture.content
            recordOpen(requestedDocId: cleanId, detail: fixture)
            return
        }

        let resp = await bridge.dispatch(
            type: "docs.get",
            payload: .object(["doc_id": .string(cleanId)])
        )
        guard gen == readerLoadGen, readerDocId == cleanId else { return }

        if resp.ok, let decoded = try? resp.data?.decode(DocDetailDTO.self) {
            readerLoading = false
            readerDetail = decoded
            readerActiveContent = decoded.content
            readerViewingVersion = nil
            readerError = nil
            recordOpen(requestedDocId: cleanId, detail: decoded)
            return
        }

        readerLoading = false
        readerError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_load_doc", language: languageProvider())
    }

    public func clearSaveError() {
        readerSaveConflict = false
        readerError = nil
    }

    @discardableResult
    public func saveDocumentContent(docId: String, content: String) async -> Bool {
        let cleanId = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !readerSavingContent else { return false }

        let detail = (readerDetail?.docId == cleanId || readerDetail?.docId.isEmpty == true) ? readerDetail : nil
        let doc = detail?.document
        let latestVer = detail?.versions.first
        let filename: String = {
            if let fn = latestVer?.filename, !fn.isEmpty { return fn }
            if let fn = detail?.content?.filename, !fn.isEmpty { return fn }
            if let t = doc?.title, !t.isEmpty { return t }
            return readerTitle.isEmpty ? "document.md" : readerTitle
        }()
        let reprFormat = (doc?.format.isEmpty == false ? doc?.format : nil)
            ?? (doc?.representationFormat.isEmpty == false ? doc?.representationFormat : nil)
            ?? (latestVer?.representationFormat.isEmpty == false ? latestVer?.representationFormat : nil)
            ?? (readerMediaKind == .code ? "file" : "md")
        let mediaType = (detail?.content?.mime.isEmpty == false ? detail?.content?.mime : nil)
            ?? (latestVer?.mediaType.isEmpty == false ? latestVer?.mediaType : nil)
            ?? (readerMediaKind == .code ? "text/plain" : "text/markdown")

        let expectedVersionId = detail?.effectiveCurrentVersionId() ?? ""
        let idempotencyKey = "docsave_\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        readerSavingContent = true
        readerSaveConflict = false
        readerError = nil
        defer { readerSavingContent = false }

        var payload: [String: JSONValue] = [
            "doc_id": .string(cleanId),
            "content": .string(content),
            "idempotency_key": .string(idempotencyKey),
        ]
        if !expectedVersionId.isEmpty { payload["expected_current_version_id"] = .string(expectedVersionId) }
        if !filename.isEmpty { payload["filename"] = .string(filename) }
        if !reprFormat.isEmpty { payload["representation_format"] = .string(reprFormat) }
        if !mediaType.isEmpty { payload["media_type"] = .string(mediaType) }

        if isDemoMode() && (localDemoDocs[cleanId] != nil || cleanId.hasPrefix("doc_w7_") || cleanId.hasPrefix("doc_local_")) {
            let now = ISO8601DateFormatter().string(from: Date())
            localSeq += 1
            let newVerId = "dv_local_\(localSeq)"
            let nextNum = (detail?.versions.map(\.versionNumber).max() ?? 0) + 1
            let size = Int64(content.utf8.count)
            let newVer = DocVersionDTO(
                id: newVerId,
                documentId: cleanId,
                versionNumber: nextNum,
                filename: filename,
                mediaType: mediaType,
                representationFormat: reprFormat,
                sizeBytes: size,
                source: "editor",
                createdAt: now
            )
            var nextDetail = detail ?? DocDetailDTO(docId: cleanId, demo: true)
            var nextDoc = nextDetail.document ?? DocItemDTO(id: cleanId, tenantId: Wave7DemoFixtures.tenantId, title: filename, format: reprFormat, representationFormat: reprFormat, status: "active")
            nextDoc.updatedAt = now
            nextDoc.currentVersionId = newVerId
            let nextContent = DocContentDTO(
                kind: readerMediaKind.wireValue,
                mime: mediaType,
                text: content,
                sizeBytes: size,
                truncated: false,
                versionId: newVerId,
                filename: filename
            )
            nextDetail.document = nextDoc
            nextDetail.content = nextContent
            nextDetail.versions = [newVer] + nextDetail.versions.filter { $0.id != newVerId }
            nextDetail.currentVersionId = newVerId
            localDemoDocs[cleanId] = nextDetail
            readerDetail = nextDetail
            readerActiveContent = nextContent
            readerViewingVersion = nil
            applyLocalDocUpdate(nextDoc)
            onToast(TownL10n.string("docs_toast_saved", language: languageProvider()), false)
            return true
        }

        let resp = await bridge.dispatch(type: "docs.saveContent", payload: .object(payload))
        if resp.ok, let decoded = try? resp.data?.decode(DocSaveContentResponseDTO.self) {
            let newVerId = decoded.version?.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                ? decoded.version!.id
                : (decoded.content?.versionId.isEmpty == false ? decoded.content!.versionId : expectedVersionId)
            let resolvedContent = decoded.content ?? DocContentDTO(
                kind: readerMediaKind.wireValue,
                mime: mediaType,
                text: content,
                sizeBytes: Int64(content.utf8.count),
                truncated: false,
                versionId: newVerId,
                filename: filename
            )
            if readerDocId == cleanId {
                var prevDetail = readerDetail ?? DocDetailDTO(docId: cleanId)
                var mergedDoc = decoded.document ?? prevDetail.document
                if !newVerId.isEmpty { mergedDoc?.currentVersionId = newVerId }
                prevDetail.document = mergedDoc
                prevDetail.content = resolvedContent
                if let sv = decoded.version, !sv.id.isEmpty {
                    prevDetail.versions = [sv] + prevDetail.versions.filter { $0.id != sv.id }
                }
                if !newVerId.isEmpty { prevDetail.currentVersionId = newVerId }
                readerDetail = prevDetail
                readerActiveContent = resolvedContent
                readerViewingVersion = nil
                if let mergedDoc {
                    readerInitialTitle = mergedDoc.title.isEmpty ? readerInitialTitle : mergedDoc.title
                    applyLocalDocUpdate(mergedDoc)
                }
            }
            await onRefreshScopes(["library"])
            onToast(TownL10n.string("docs_toast_saved", language: languageProvider()), false)
            return true
        }

        if resp.code?.uppercased() == "VERSION_CONFLICT" {
            readerSaveConflict = true
            readerError = TownL10n.string("docs_err_save_conflict", language: languageProvider())
            return false
        }

        readerError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_save", language: languageProvider())
        return false
    }

    // MARK: - Versions & History

    @discardableResult
    public func loadVersionContent(_ version: DocVersionDTO) async -> Bool {
        let docId = readerDocId
        let versionId = version.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !docId.isEmpty, !versionId.isEmpty else { return false }

        readerLoadingVersionId = versionId
        defer { readerLoadingVersionId = nil }

        let docFormat = readerDetail?.document?.format ?? ""
        var obj: [String: JSONValue] = [
            "doc_id": .string(docId),
            "version_id": .string(versionId),
        ]
        if !version.filename.isEmpty { obj["filename"] = .string(version.filename) }
        if !version.mediaType.isEmpty { obj["media_type"] = .string(version.mediaType) }
        if !docFormat.isEmpty { obj["format"] = .string(docFormat) }

        let resp = await bridge.dispatch(type: "docs.versionContent", payload: .object(obj))
        if resp.ok, let decoded = try? resp.data?.decode(DocVersionContentResponseDTO.self) {
            if readerDocId == docId {
                readerActiveContent = decoded.content
                readerViewingVersion = version
                readerPreviewSession = nil
                readerPreviewError = nil
            }
            onToast(TownL10n.string("docs_toast_version_loaded", language: languageProvider()), false)
            return true
        }

        if isDemoMode() {
            let kind = DocContentClassifier.classify(
                mimeType: version.mediaType,
                representationFormat: version.representationFormat,
                filename: version.filename
            )
            readerActiveContent = DocContentDTO(
                kind: kind.wireValue,
                mime: version.mediaType.isEmpty ? "text/markdown" : version.mediaType,
                text: "# \(version.filename.isEmpty ? docId : version.filename) (v\(version.versionNumber))\n\nArchived snapshot.",
                versionId: versionId,
                filename: version.filename
            )
            readerViewingVersion = version
            readerPreviewSession = nil
            onToast(TownL10n.string("docs_toast_version_loaded", language: languageProvider()), false)
            return true
        }

        onToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("docs_err_load_version", language: languageProvider()), true)
        return false
    }

    public func showLatestContent() {
        readerActiveContent = readerDetail?.content
        readerViewingVersion = nil
        readerPreviewSession = nil
        readerPreviewError = nil
    }

    @discardableResult
    public func restoreHistory(docId: String, entry: DocHistoryEntryDTO) async -> Bool {
        let cleanDoc = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        let histId = entry.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanDoc.isEmpty, !histId.isEmpty else { return false }

        readerRestoringHistoryId = histId
        defer { readerRestoringHistoryId = nil }

        let resp = await bridge.dispatch(
            type: "docs.restoreHistory",
            payload: .object([
                "doc_id": .string(cleanDoc),
                "history_entry_id": .string(histId),
            ])
        )
        if resp.ok || isDemoMode() {
            onToast(TownL10n.string("docs_toast_restored", language: languageProvider()), false)
            await loadDocument(docId: cleanDoc, initialTitle: readerTitle)
            return true
        }
        onToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("docs_err_restore", language: languageProvider()), true)
        return false
    }

    // MARK: - Comments

    @discardableResult
    public func createCommentThread(docId: String, body: String) async -> Bool {
        let cleanId = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !cleanBody.isEmpty else { return false }

        readerCommentBusy = true
        defer { readerCommentBusy = false }

        let resp = await bridge.dispatch(
            type: "docs.comments.create",
            payload: .object(["doc_id": .string(cleanId), "body": .string(cleanBody)])
        )
        if resp.ok, let thread = (try? resp.data?.decode(DocCommentThreadMutationDTO.self))?.thread, !thread.id.isEmpty {
            appendCommentThread(docId: cleanId, thread: thread)
            onToast(TownL10n.string("docs_toast_comment_posted", language: languageProvider()), false)
            return true
        }

        if isDemoMode() {
            localSeq += 1
            let now = ISO8601DateFormatter().string(from: Date())
            let human = ActorRefDTO(id: "act_alex", tenantId: Wave7DemoFixtures.tenantId, kind: "human", displayName: "Alex")
            let thread = DocCommentThreadDTO(
                id: "dct_local_\(localSeq)",
                documentId: cleanId,
                anchorStatus: "attached",
                resolved: false,
                createdBy: human,
                comments: [DocCommentDTO(id: "dc_local_\(localSeq)", body: cleanBody, author: human, createdAt: now, updatedAt: now)],
                createdAt: now,
                updatedAt: now
            )
            appendCommentThread(docId: cleanId, thread: thread)
            onToast(TownL10n.string("docs_toast_comment_posted", language: languageProvider()), false)
            return true
        }

        onToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("docs_err_comment", language: languageProvider()), true)
        return false
    }

    @discardableResult
    public func replyCommentThread(threadId: String, body: String) async -> Bool {
        let cleanThread = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanThread.isEmpty, !cleanBody.isEmpty else { return false }

        readerCommentBusy = true
        defer { readerCommentBusy = false }

        let resp = await bridge.dispatch(
            type: "docs.comments.reply",
            payload: .object(["thread_id": .string(cleanThread), "body": .string(cleanBody)])
        )
        if resp.ok, let reply = (try? resp.data?.decode(DocCommentReplyMutationDTO.self))?.comment, !reply.id.isEmpty {
            appendCommentReply(threadId: cleanThread, comment: reply)
            return true
        }

        if isDemoMode() {
            localSeq += 1
            let now = ISO8601DateFormatter().string(from: Date())
            let human = ActorRefDTO(id: "act_alex", tenantId: Wave7DemoFixtures.tenantId, kind: "human", displayName: "Alex")
            appendCommentReply(
                threadId: cleanThread,
                comment: DocCommentDTO(id: "dc_local_\(localSeq)", body: cleanBody, author: human, createdAt: now, updatedAt: now)
            )
            return true
        }

        onToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("docs_err_comment", language: languageProvider()), true)
        return false
    }

    public func setCommentThreadResolved(threadId: String, resolved: Bool) async {
        let cleanThread = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanThread.isEmpty else { return }

        readerCommentBusy = true
        defer { readerCommentBusy = false }

        let resp = await bridge.dispatch(
            type: "docs.comments.setResolved",
            payload: .object(["thread_id": .string(cleanThread), "resolved": .bool(resolved)])
        )
        if resp.ok, let updated = (try? resp.data?.decode(DocCommentThreadMutationDTO.self))?.thread, !updated.id.isEmpty {
            replaceCommentThread(updated)
            return
        }
        if isDemoMode() {
            if var detail = readerDetail {
                for idx in detail.comments.indices where detail.comments[idx].id == cleanThread {
                    detail.comments[idx].resolved = resolved
                }
                readerDetail = detail
                if localDemoDocs[detail.docId] != nil { localDemoDocs[detail.docId] = detail }
            }
            return
        }
        onToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("docs_err_comment", language: languageProvider()), true)
    }

    // MARK: - HTML Signed Preview Session & Export Staging

    public func loadHtmlPreviewSession(docId: String, versionId: String) async {
        let cleanDoc = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanVer = versionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanDoc.isEmpty || !cleanVer.isEmpty else { return }

        readerPreviewLoading = true
        readerPreviewError = nil
        defer { readerPreviewLoading = false }

        var obj: [String: JSONValue] = [:]
        if !cleanDoc.isEmpty { obj["doc_id"] = .string(cleanDoc) }
        if !cleanVer.isEmpty { obj["version_id"] = .string(cleanVer) }

        let resp = await bridge.dispatch(type: "docs.previewSession", payload: .object(obj))
        if resp.ok, let decoded = try? resp.data?.decode(DocPreviewSessionDTO.self) {
            readerPreviewSession = decoded
            return
        }
        if isDemoMode() {
            readerPreviewSession = DocPreviewSessionDTO(
                versionId: cleanVer,
                html: readerEffectiveContent?.text ?? "",
                demo: true
            )
            return
        }
        readerPreviewError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("docs_err_html_preview", language: languageProvider())
    }

    /// Stages the current document into a temporary share URL for native iOS `UIActivityViewController`.
    public func stageExportShareURL() -> URL? {
        guard let content = readerEffectiveContent else { return nil }
        let exportName = DocContentClassifier.exportFilename(
            docTitle: readerTitle,
            contentFilename: content.filename,
            kind: readerMediaKind,
            fallbackId: readerDocId
        )
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-doc-shares/\(DocContentClassifier.sanitizeFilename(content.versionId.isEmpty ? readerDocId : content.versionId))", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dst = dir.appendingPathComponent(exportName)

        let localPath = content.localPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if !localPath.isEmpty, FileManager.default.fileExists(atPath: localPath) {
            try? FileManager.default.removeItem(at: dst)
            if (try? FileManager.default.copyItem(at: URL(fileURLWithPath: localPath), to: dst)) != nil {
                return dst
            }
        }
        if !content.text.isEmpty {
            if (try? Data(content.text.utf8).write(to: dst, options: .atomic)) != nil {
                return dst
            }
        }
        return nil
    }

    // MARK: - Local Mutations

    private func insertLocalTreeDoc(_ doc: DocItemDTO, parentId: String?) {
        let key = DocsTreeView.my.wireValue
        var existing = treesByKey[key] ?? DocsTreeResponseDTO(view: key, demo: isDemoMode())
        let node = DocTreeNodeDTO(
            id: "node_local_\(doc.id)",
            nodeKind: "document",
            parentId: parentId,
            sortKey: "00",
            documentId: doc.id,
            document: doc,
            createdAt: doc.createdAt,
            updatedAt: doc.updatedAt
        )
        existing.nodes.removeAll { $0.documentId == doc.id || $0.document?.id == doc.id }
        existing.nodes.insert(node, at: 0)
        treesByKey[key] = existing
    }

    private func applyLocalDocUpdate(_ doc: DocItemDTO) {
        for (key, var tree) in treesByKey {
            for idx in tree.nodes.indices where tree.nodes[idx].documentId == doc.id || tree.nodes[idx].document?.id == doc.id {
                tree.nodes[idx].document = doc
            }
            for idx in tree.documents.indices where tree.documents[idx].id == doc.id {
                tree.documents[idx] = doc
            }
            treesByKey[key] = tree
        }
    }

    private func applyLocalRename(_ doc: DocItemDTO) {
        applyLocalDocUpdate(doc)
        if readerDocId == doc.id {
            readerInitialTitle = doc.title
            readerDetail?.document = doc
        }
        if var local = localDemoDocs[doc.id] {
            local.document = doc
            localDemoDocs[doc.id] = local
        }
    }

    private func removeLocalDoc(_ docId: String) {
        for (key, var tree) in treesByKey {
            tree.nodes.removeAll { $0.documentId == docId || $0.document?.id == docId }
            tree.documents.removeAll { $0.id == docId }
            treesByKey[key] = tree
        }
        // Immediately purge deleted document from Recent Documents & thumbnail cache (PR #1802!)
        recentlyOpenedIds.removeAll { $0 == docId }
        recentImages.removeValue(forKey: docId)
        localDemoDocs.removeValue(forKey: docId)
        onRemoveRecentDoc(docId)
        if readerDocId == docId {
            clearReaderState()
        }
    }

    private func findDocInTrees(_ docId: String) -> DocItemDTO? {
        for tree in treesByKey.values {
            if let hit = tree.documents.first(where: { $0.id == docId }) { return hit }
            if let hit = tree.nodes.compactMap(\.document).first(where: { $0.id == docId }) { return hit }
        }
        return nil
    }

    private func appendCommentThread(docId: String, thread: DocCommentThreadDTO) {
        guard readerDocId == docId, var detail = readerDetail else { return }
        detail.comments.append(thread)
        readerDetail = detail
        if localDemoDocs[docId] != nil { localDemoDocs[docId] = detail }
    }

    private func appendCommentReply(threadId: String, comment: DocCommentDTO) {
        guard var detail = readerDetail else { return }
        for idx in detail.comments.indices where detail.comments[idx].id == threadId {
            detail.comments[idx].comments.append(comment)
        }
        readerDetail = detail
        if localDemoDocs[detail.docId] != nil { localDemoDocs[detail.docId] = detail }
    }

    private func replaceCommentThread(_ updated: DocCommentThreadDTO) {
        guard var detail = readerDetail else { return }
        for idx in detail.comments.indices where detail.comments[idx].id == updated.id {
            detail.comments[idx] = updated
        }
        readerDetail = detail
        if localDemoDocs[detail.docId] != nil { localDemoDocs[detail.docId] = detail }
    }
}
