import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave7LibraryDocsWikiMemoryTests: XCTestCase {
    private func makeDemoStore() async -> LingerAppStore {
        let store = await MainActor.run {
            LingerAppStore(
                launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .library),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        await MainActor.run {
            store.syncWave7ControllersWithCurrentScope()
        }
        return store
    }

    func testDocsTreeNavigatorHierarchyAndReconcileTrail() {
        let folderA = DocTreeNodeDTO(id: "f_a", nodeKind: "folder", sortKey: "02", name: "Beta")
        let folderB = DocTreeNodeDTO(id: "f_b", nodeKind: "folder", sortKey: "01", name: "Alpha")
        let docRoot = DocItemDTO(id: "d_root", title: "README.md", format: "md")
        let docChild = DocItemDTO(id: "d_child", title: "Spec.md", format: "md")
        let nodes = [
            folderA,
            folderB,
            DocTreeNodeDTO(id: "n_root", nodeKind: "document", name: docRoot.title, document: docRoot),
            DocTreeNodeDTO(id: "n_child", nodeKind: "document", parentId: "f_b", name: docChild.title, document: docChild),
        ]

        let rootListing = DocsTreeNavigator.visibleLevel(nodes: nodes, fallbackDocs: [], currentFolderId: nil)
        XCTAssertEqual(rootListing.folders.map(\.id), ["f_b", "f_a"]) // sorted by sortKey
        XCTAssertEqual(rootListing.documents.map(\.id), ["d_root"])

        let trail1 = DocsTreeNavigator.pushFolder(trail: [], folder: folderB)
        XCTAssertEqual(trail1.map(\.id), ["f_b"])

        let childListing = DocsTreeNavigator.visibleLevel(nodes: nodes, fallbackDocs: [], currentFolderId: trail1.last?.id)
        XCTAssertTrue(childListing.folders.isEmpty)
        XCTAssertEqual(childListing.documents.map(\.id), ["d_child"])

        // Reconcile drops missing folder cleanly
        let pruned = DocsTreeNavigator.reconcileTrail(
            trail: [DocFolderCrumb(id: "f_b", name: "Old"), DocFolderCrumb(id: "f_deleted", name: "Gone")],
            nodes: nodes
        )
        XCTAssertEqual(pruned.map(\.id), ["f_b"])
        XCTAssertEqual(pruned.first?.name, "Alpha")
    }

    func testDocContentClassifierSvgSafetyPdfAndEditSupport() {
        // Security invariant: SVG must classify as .code (never raster .image)
        XCTAssertEqual(DocContentClassifier.classify(mimeType: "image/svg+xml", filename: "diagram.svg"), .code)
        XCTAssertEqual(DocContentClassifier.classify(mimeType: "image/png", filename: "board.png"), .image)
        XCTAssertEqual(DocContentClassifier.classify(mimeType: "text/html", filename: "report.html"), .html)
        XCTAssertEqual(DocContentClassifier.classify(mimeType: "text/markdown", filename: "notes.md"), .markdown)
        XCTAssertEqual(DocContentClassifier.classify(mimeType: "application/pdf", filename: "audit.pdf"), .binary)
        XCTAssertTrue(DocContentClassifier.isPdf(mimeType: "application/pdf", filename: "audit.pdf"))
        XCTAssertTrue(DocContentClassifier.isPdf(filename: "security.PDF"))
        XCTAssertEqual(DocContentClassifier.codeLanguageLabel(filename: "engine.swift", format: nil), "Swift")
        XCTAssertEqual(DocContentClassifier.sanitizeFilename("../../secret.md"), "secret.md")

        // DocEditSupport: blocknote is desktop-only; truncated or past-version is read-only
        let blocknote = DocDetailDTO(
            docId: "d1",
            document: DocItemDTO(id: "d1", title: "Live", format: "blocknote", currentVersionId: "v1"),
            content: DocContentDTO(kind: "markdown", text: "hi", versionId: "v1")
        )
        XCTAssertTrue(DocEditSupport.isNativeCollaborativeOnly(blocknote))
        XCTAssertFalse(DocEditSupport.canEditOnMobile(detail: blocknote, viewingVersion: nil, mediaKind: .markdown))

        let mdDetail = DocDetailDTO(
            docId: "d2",
            document: DocItemDTO(id: "d2", title: "Note.md", format: "md", currentVersionId: "v1"),
            content: DocContentDTO(kind: "markdown", text: "# Note", versionId: "v1")
        )
        XCTAssertTrue(DocEditSupport.canEditOnMobile(detail: mdDetail, viewingVersion: nil, mediaKind: .markdown))
        let oldVer = DocVersionDTO(id: "v0", versionNumber: 0)
        XCTAssertFalse(DocEditSupport.canEditOnMobile(detail: mdDetail, viewingVersion: oldVer, mediaKind: .markdown))
    }

    func testDocsControllerCreateFolderNoteUploadEditRenameDeleteAndComments() async throws {
        let store = await makeDemoStore()
        let ctrl = await MainActor.run { store.docsController }
        await ctrl.loadTree(view: .my, force: true)

        // Create folder
        let folder = await MainActor.run { ctrl.createFolder(name: "Wave 7 QA") }
        XCTAssertNotNil(folder)

        // Create note & open -> auto-recorded in Recent Docs
        let createdOpt = await ctrl.createDocument(title: "Release_Checklist.md", initialContent: "# Initial")
        let created = try XCTUnwrap(createdOpt)
        await ctrl.loadDocument(docId: created.id, initialTitle: created.title)
        let recentAfterOpen = await MainActor.run { ctrl.recentlyOpenedIds }
        XCTAssertEqual(recentAfterOpen.first, created.id)

        // Edit & save content
        let saved = await ctrl.saveDocumentContent(docId: created.id, content: "# Updated Content\n\nVerified.")
        XCTAssertTrue(saved)
        let loadedText = await MainActor.run { ctrl.readerEffectiveContent?.text }
        XCTAssertEqual(loadedText, "# Updated Content\n\nVerified.")

        // Comment thread create + reply + resolve
        let commented = await ctrl.createCommentThread(docId: created.id, body: "Looks crisp")
        XCTAssertTrue(commented)
        let threadIdOpt = await MainActor.run { ctrl.readerDetail?.comments.first?.id }
        let threadId = try XCTUnwrap(threadIdOpt)
        let replied = await ctrl.replyCommentThread(threadId: threadId, body: "Agreed")
        XCTAssertTrue(replied)
        await ctrl.setCommentThreadResolved(threadId: threadId, resolved: true)
        let resolvedFlag = await MainActor.run { ctrl.readerDetail?.comments.first(where: { $0.id == threadId })?.resolved }
        XCTAssertEqual(resolvedFlag, true)

        // Rename
        let renamedOpt = await ctrl.renameDocument(docId: created.id, newTitle: "Release_Checklist_Final.md")
        let renamed = try XCTUnwrap(renamedOpt)
        XCTAssertEqual(renamed.title, "Release_Checklist_Final.md")

        // Upload oversized (> 25 MB) rejected
        let maxBytes = await MainActor.run { DocsController.maxUploadBytes }
        let oversized = Data(count: Int(maxBytes) + 1)
        let rejected = await ctrl.uploadFileData(data: oversized, filename: "huge.bin", mediaType: "application/octet-stream")
        XCTAssertNil(rejected)

        // Valid upload succeeds
        let uploadedOpt = await ctrl.uploadFileData(data: Data("# Uploaded".utf8), filename: "spec.md", mediaType: "text/markdown")
        let uploaded = try XCTUnwrap(uploadedOpt)
        XCTAssertEqual(uploaded.title, "spec.md")

        // Delete removes document immediately from Recent Documents as well
        let deleted = await ctrl.deleteDocument(docId: created.id)
        XCTAssertTrue(deleted)
        let recentAfterDelete = await MainActor.run { ctrl.recentlyOpenedIds }
        XCTAssertFalse(recentAfterDelete.contains(created.id))
    }

    func testWikiGraphLayoutDeterminismHitTestAndCjkTruncation() {
        let nodes = [
            WikiGraphNodeDTO(id: "n1", title: "Graphite Workbench", category: "Project", size: 220),
            WikiGraphNodeDTO(id: "n2", title: "Recent Docs Privacy", category: "Topic", size: 150),
            WikiGraphNodeDTO(id: "n3", title: "Release Lead", category: "Contact", size: 90),
        ]
        let edges = [
            WikiGraphEdgeDTO(source: "n1", target: "n2", kind: "link", strength: 1.5),
            WikiGraphEdgeDTO(source: "n2", target: "n3", kind: "link", strength: 1.0),
        ]

        let layoutA = WikiGraphLayout.computeLayout(nodes: nodes, edges: edges, width: 360, height: 280)
        let layoutB = WikiGraphLayout.computeLayout(nodes: nodes, edges: edges, width: 360, height: 280)
        XCTAssertEqual(layoutA, layoutB)
        XCTAssertEqual(layoutA.count, 3)

        // All positions strictly clamped inside canvas
        for pos in layoutA {
            XCTAssertGreaterThanOrEqual(pos.x, 52)
            XCTAssertLessThanOrEqual(pos.x, 360 - 52)
            XCTAssertGreaterThanOrEqual(pos.y, 34)
            XCTAssertLessThanOrEqual(pos.y, 280 - 34)
        }

        // Pan/zoom inverse transform maps back to node center for accurate hit-testing
        let target = layoutA[0]
        let scale = 1.5
        let panX = 24.0
        let panY = -12.0
        let screenX = 180.0 + (target.x - 180.0) * scale + panX
        let screenY = 140.0 + (target.y - 140.0) * scale + panY
        let mapped = WikiGraphLayout.screenToCanvas(
            tapX: screenX,
            tapY: screenY,
            canvasWidth: 360,
            canvasHeight: 280,
            scale: scale,
            panX: panX,
            panY: panY
        )
        let hit = WikiGraphLayout.hitTest(positions: layoutA, px: mapped.x, py: mapped.y)
        XCTAssertEqual(hit?.id, target.node.id)

        // CJK wide-character truncation (each CJK glyph counts as 2 display units)
        let cjkSample = "\u{6D4B}\u{8BD5}\u{77E5}\u{8BC6}\u{56FE}\u{8C31}\u{8282}\u{70B9}\u{6807}\u{9898}\u{8FC7}\u{957F}"
        let truncated = WikiGraphLayout.truncateLabel(cjkSample, maxUnits: 12)
        XCTAssertTrue(truncated.hasSuffix("..."))
        XCTAssertLessThan(truncated.count, cjkSample.count)
    }

    func testMemoryHelpersFilteringTranscriptMergeAndDurationFormat() {
        let entries = [
            PersonalMemoryEntryDTO(id: "m1", kind: "daily", title: "Daily"),
            PersonalMemoryEntryDTO(id: "m2", kind: "weekly", title: "Weekly"),
            PersonalMemoryEntryDTO(id: "m3", kind: "meeting", title: "Meeting"),
        ]
        XCTAssertEqual(MemoryHelpers.filterEntries(entries, filter: .all).count, 3)
        XCTAssertEqual(MemoryHelpers.filterEntries(entries, filter: .meetings).map(\.id), ["m3"])
        XCTAssertEqual(MemoryHelpers.formatDurationMs(65_000), "01:05")
        XCTAssertEqual(MemoryHelpers.formatDurationMs(3_665_000), "1:01:05")

        let e1 = VoiceTranscriptEventDTO(id: "t1", eventId: "ev1", text: "Hello", acceptedAt: "2026-12-20T10:00:00Z")
        let e1Updated = VoiceTranscriptEventDTO(id: "t1", eventId: "ev1", text: "Hello world", acceptedAt: "2026-12-20T10:00:01Z")
        let e2 = VoiceTranscriptEventDTO(id: "t2", eventId: "ev2", text: "Next line", acceptedAt: "2026-12-20T10:00:02Z")
        let merged = MemoryHelpers.mergeTranscriptEvents(existing: [e1], incoming: [e1Updated, e2], reset: false)
        XCTAssertEqual(merged.count, 2)
        XCTAssertEqual(merged[0].text, "Hello world")
        XCTAssertEqual(merged[1].text, "Next line")
    }
}
