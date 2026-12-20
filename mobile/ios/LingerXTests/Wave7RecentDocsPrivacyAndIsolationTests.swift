import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

/// Regression tests for PR #1802 & Wave 7 privacy / isolation redlines:
/// 1. Recent Documents strictly records only documents successfully opened in the active session
///    that remain visible in the current directory listing (deleted/moved/revoked disappear immediately).
/// 2. Thumbnails are reused ONLY when `mediaKind == .image` AND `tenantId` + `versionId` strictly match
///    AND the cached file exists; any mismatch immediately falls back to `nil` (file-type icon).
/// 3. Host/account switch atomically clears Recent Docs, thumbnail cache, recent search queries,
///    terminal stream buffers, and workspace caches with zero cross-account leaks.
/// 4. Long-press delivered document -> Draft Automation strictly opens with empty `name` and `instruction`.
final class Wave7RecentDocsPrivacyAndIsolationTests: XCTestCase {
    private func makeTempImagePath(_ name: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-w7-thumb-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(name)
        try Data([0x89, 0x50, 0x4E, 0x47]).write(to: url)
        return url
    }

    func testRecentDocumentsStrictlySessionOpenedAndCurrentlyVisible() {
        let docA = DocItemDTO(
            id: "doc_a",
            tenantId: "ten_1",
            title: "Q4_Launch_Plan.md",
            format: "md",
            currentVersionId: "v1"
        )
        let docB = DocItemDTO(
            id: "doc_b",
            tenantId: "ten_1",
            title: "Design_Tokens.png",
            format: "png",
            currentVersionId: "v2"
        )
        let docC = DocItemDTO(
            id: "doc_c",
            tenantId: "ten_1",
            title: "Unopened_Secret_Contract.pdf",
            format: "pdf",
            currentVersionId: "v1"
        )

        // Fresh session with zero opened docs -> Recent strip MUST be empty even though directory has 3 files.
        XCTAssertTrue(RecentDocumentsPolicy.visibleRecentDocuments(openedIds: [], visibleDocuments: [docA, docB, docC]).isEmpty)

        // Mismatched response docId must NOT be recorded into recent history.
        let mismatchedDetail = DocDetailDTO(docId: "doc_other", document: DocItemDTO(id: "doc_other", tenantId: "ten_1", title: "Other"))
        let afterMismatch = RecentDocumentsPolicy.recordSuccessfulOpen(
            requestedDocId: "doc_a",
            detail: mismatchedDetail,
            existingIds: [],
            existingImages: [:]
        )
        XCTAssertTrue(afterMismatch.ids.isEmpty)

        // Valid open of docA then docB -> MRU order [docB, docA]; unopened docC never appears.
        let openA = RecentDocumentsPolicy.recordSuccessfulOpen(
            requestedDocId: "doc_a",
            detail: DocDetailDTO(docId: "doc_a", document: docA, content: DocContentDTO(kind: "markdown", text: "# Plan", versionId: "v1")),
            existingIds: [],
            existingImages: [:]
        )
        let openB = RecentDocumentsPolicy.recordSuccessfulOpen(
            requestedDocId: "doc_b",
            detail: DocDetailDTO(docId: "doc_b", document: docB, content: DocContentDTO(kind: "image", localPath: "/tmp/b.png", versionId: "v2")),
            existingIds: openA.ids,
            existingImages: openA.images
        )
        let visible = RecentDocumentsPolicy.visibleRecentDocuments(
            openedIds: openB.ids,
            visibleDocuments: [docA, docB, docC]
        )
        XCTAssertEqual(visible.map(\.id), ["doc_b", "doc_a"])

        // When docB is deleted / moved / access-revoked (absent from current listing), it disappears immediately!
        let afterRevoke = RecentDocumentsPolicy.visibleRecentDocuments(
            openedIds: openB.ids,
            visibleDocuments: [docA, docC]
        )
        XCTAssertEqual(afterRevoke.map(\.id), ["doc_a"])
    }

    func testRecentThumbnailStrictVersionTenantAndFileVerificationWithIconFallback() throws {
        let imgUrl = try makeTempImagePath("swatch_v2.png")
        defer { try? FileManager.default.removeItem(at: imgUrl.deletingLastPathComponent()) }

        let matchingDoc = DocItemDTO(
            id: "doc_img",
            tenantId: "ten_alpha",
            title: "Color_Board_v2.png",
            format: "png",
            currentVersionId: "ver_2"
        )
        let cached = RecentDocumentImage(
            versionId: "ver_2",
            localPath: imgUrl.path,
            tenantId: "ten_alpha"
        )
        let images = ["doc_img": cached]

        // 1. Exact tenant + version + image kind + existing file -> verified thumbnail returned.
        let hit = RecentDocumentsPolicy.verifiedThumbnail(for: matchingDoc, in: images)
        XCTAssertEqual(hit, cached)

        // 2. Version bumped on server (`ver_3` != cached `ver_2`) -> nil (instant fallback to file-type icon).
        let staleVersionDoc = DocItemDTO(
            id: "doc_img",
            tenantId: "ten_alpha",
            title: "Color_Board_v3.png",
            format: "png",
            currentVersionId: "ver_3"
        )
        XCTAssertNil(RecentDocumentsPolicy.verifiedThumbnail(for: staleVersionDoc, in: images))

        // 3. Different tenant (`ten_beta` != cached `ten_alpha`) -> nil (zero cross-tenant preview leak).
        let wrongTenantDoc = DocItemDTO(
            id: "doc_img",
            tenantId: "ten_beta",
            title: "Color_Board_v2.png",
            format: "png",
            currentVersionId: "ver_2"
        )
        XCTAssertNil(RecentDocumentsPolicy.verifiedThumbnail(for: wrongTenantDoc, in: images))

        // 4. Non-image document (e.g. markdown/pdf with same ID) -> nil.
        let nonImageDoc = DocItemDTO(
            id: "doc_img",
            tenantId: "ten_alpha",
            title: "Notes.md",
            format: "md",
            currentVersionId: "ver_2"
        )
        XCTAssertNil(RecentDocumentsPolicy.verifiedThumbnail(for: nonImageDoc, in: images))

        // 5. Missing file on disk -> nil (fallback to file-type icon).
        let missingFileCache = ["doc_img": RecentDocumentImage(versionId: "ver_2", localPath: "/nonexistent/deleted.png", tenantId: "ten_alpha")]
        XCTAssertNil(RecentDocumentsPolicy.verifiedThumbnail(for: matchingDoc, in: missingFileCache))
    }

    func testAtomicCrossHostAndAccountSwitchPurgesRecentDocsThumbnailsSearchTerminalsWorkspace() async {
        let store = await MainActor.run {
            LingerAppStore(
                launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .library),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }

        // Seed Wave 7 state on Host A (Studio Mac)
        await MainActor.run {
            store.seedMultiHostDemoFixtures()
            store.syncWave7ControllersWithCurrentScope()
        }
        await store.docsController.loadTree(view: .my, force: true)
        await MainActor.run {
            store.docsController.seedDemoRecentShowcase()
        }
        await store.globalSearchController.runImmediateSearch("Launch")
        await store.terminalsController.loadList(pullToRefresh: true)
        await store.terminalsController.openDetail(address: Wave7DemoFixtures.terminalCodexAddress)
        await store.workspaceController.loadWorkspaces()

        // Verify all Wave 7 caches are populated BEFORE switch
        await MainActor.run {
            XCTAssertFalse(store.docsController.recentlyOpenedIds.isEmpty)
            XCTAssertFalse(store.docsController.recentImages.isEmpty)
            XCTAssertFalse(store.isolation.recentOpenedDocumentIDs.isEmpty)
            XCTAssertFalse(store.isolation.recentDocumentImages.isEmpty)
            XCTAssertFalse(store.isolation.recentSearchQueries.isEmpty)
            XCTAssertFalse(store.terminalsController.detailOutput.isEmpty)
            XCTAssertFalse(store.isolation.terminalStreamAddresses.isEmpty)
        }

        // Switch to Host B (Office Mac Mini, different account & tenant)
        let hostB = await MainActor.run {
            store.savedHosts.first { $0.id == "host_office_relay" }!
        }
        await store.switchHost(hostB)

        // Assert ZERO residual filenames, thumbnails, search history, terminal output, or workspace state!
        await MainActor.run {
            XCTAssertTrue(store.docsController.recentlyOpenedIds.isEmpty)
            XCTAssertTrue(store.docsController.recentImages.isEmpty)
            XCTAssertTrue(store.docsController.treesByKey.isEmpty)
            XCTAssertTrue(store.isolation.recentOpenedDocumentIDs.isEmpty)
            XCTAssertTrue(store.isolation.recentDocumentImages.isEmpty)
            XCTAssertTrue(store.isolation.recentSearchQueries.isEmpty)
            XCTAssertTrue(store.globalSearchController.query.isEmpty)
            XCTAssertNil(store.globalSearchController.results)
            XCTAssertTrue(store.terminalsController.terminals.isEmpty)
            XCTAssertTrue(store.terminalsController.detailOutput.isEmpty)
            XCTAssertTrue(store.isolation.terminalStreamAddresses.isEmpty)
            XCTAssertTrue(store.workspaceController.workspaces.isEmpty)
            XCTAssertTrue(store.isolation.workspaceCachedIDs.isEmpty)
        }
    }

    func testLongPressDocumentDraftAutomationStrictlyStartsEmpty() async {
        let store = await MainActor.run {
            LingerAppStore(
                launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .library),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        let sensitiveDoc = DocItemDTO(
            id: "doc_confidential",
            tenantId: "ten_demo",
            title: "Confidential_Board_Compensation_2026.md",
            format: "md",
            currentVersionId: "v1"
        )
        await MainActor.run {
            store.presentEmptyAutomationDraftForDocument(sensitiveDoc)
            XCTAssertTrue(store.workShowRoutineForm)
            XCTAssertTrue(store.workRoutineFormFromChat)
            XCTAssertEqual(store.workRoutineFormDraft?.name, "")
            XCTAssertEqual(store.workRoutineFormDraft?.instruction, "")
            XCTAssertFalse((store.workRoutineFormDraft?.name ?? "").contains("Confidential"))
            XCTAssertFalse((store.workRoutineFormDraft?.instruction ?? "").contains("Confidential"))
        }
    }
}
