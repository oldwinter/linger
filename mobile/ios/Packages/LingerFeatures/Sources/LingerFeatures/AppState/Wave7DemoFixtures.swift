import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import UIKit

/// Deterministic bilingual (EN / zh-Hans) Wave 7 synthetic fixtures covering:
/// - Library Docs with complete Chinese & English filenames, nested folders, Shared & Room views
/// - Recent Documents privacy & thumbnail version-consistency cases (matched PNG vs stale version fallback)
/// - Markdown, Code, Image, Sandboxed HTML, and real PDF document previews
/// - Personal Wiki Knowledge Graph & Memory Journals + active Voice Capture
/// - Global Search across Messages, Rooms, Documents, Work, and Helpers (Live + FTS5 Cached)
/// - Terminals (herdr-core) with raw PTY output + PR #1597 Conversation View collapsible tool calls
/// - Workspace Browser with confined directory tree, source reader, and Git Changes / Diffs / Commits
public enum Wave7DemoFixtures {
    public static let tenantId = "ten_demo"
    public static let folderReviewsId = "fold_w7_reviews"
    public static let folderDesignsId = "fold_w7_designs"
    public static let folderSharedId = "fold_w7_shared"

    public static let docReviewId = "doc_w7_review_md"
    public static let docCodeId = "doc_w7_search_swift"
    public static let docSwatchId = "doc_w7_swatch_png"
    public static let docStaleThumbId = "doc_w7_stale_png"
    public static let docHtmlId = "doc_w7_scorecard_html"
    public static let docPdfId = "doc_w7_security_pdf"
    public static let docSharedId = "doc_w7_shared_checklist"

    public static let docReviewVerId = "dv_w7_review_v2"
    public static let docCodeVerId = "dv_w7_code_v1"
    public static let docSwatchVerId = "dv_w7_swatch_v2"
    public static let docStaleThumbCurrentVerId = "dv_w7_stale_v4"
    public static let docStaleThumbOldVerId = "dv_w7_stale_v3"
    public static let docHtmlVerId = "dv_w7_html_v1"
    public static let docPdfVerId = "dv_w7_pdf_v1"
    public static let docSharedVerId = "dv_w7_shared_v1"

    public static let terminalCodexAddress = "local/codex-wave7"
    public static let terminalClaudeAddress = "local/claude-audit"
    public static let terminalShellAddress = "build-mac/release-shell"

    // MARK: - Synthetic Local Files (Real PNG + Real PDF for Simulator Visual Proof)

    @MainActor
    public static func ensureDemoSwatchPngPath() -> String {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-w7-demo-media", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent("graphite_workbench_swatch_v2.png")
        if !FileManager.default.fileExists(atPath: url.path) {
            let renderer = UIGraphicsImageRenderer(size: CGSize(width: 480, height: 280))
            let img = renderer.image { ctx in
                UIColor(red: 0.10, green: 0.11, blue: 0.13, alpha: 1).setFill()
                ctx.fill(CGRect(x: 0, y: 0, width: 480, height: 280))

                let swatches: [UIColor] = [
                    UIColor(red: 0.24, green: 0.49, blue: 0.39, alpha: 1), // Lake
                    UIColor(red: 0.78, green: 0.31, blue: 0.16, alpha: 1), // Sun
                    UIColor(red: 0.50, green: 0.36, blue: 0.60, alpha: 1), // Lavender
                    UIColor(red: 1.00, green: 0.45, blue: 0.38, alpha: 1), // Coral voice
                ]
                for (i, swatch) in swatches.enumerated() {
                    let rect = CGRect(x: 28 + i * 108, y: 54, width: 92, height: 120)
                    let path = UIBezierPath(roundedRect: rect, cornerRadius: 16)
                    swatch.setFill()
                    path.fill()
                }
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.systemFont(ofSize: 20, weight: .semibold),
                    .foregroundColor: UIColor(white: 0.96, alpha: 1),
                ]
                ("Graphite Workbench · Scheme A" as NSString).draw(at: CGPoint(x: 28, y: 204), withAttributes: attrs)
                let subAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.monospacedSystemFont(ofSize: 13, weight: .regular),
                    .foregroundColor: UIColor(white: 0.68, alpha: 1),
                ]
                ("#121416 · #1A1D21 · #FF7262 · WCAG AA >= 4.5:1" as NSString).draw(at: CGPoint(x: 28, y: 236), withAttributes: subAttrs)
            }
            if let data = img.pngData() {
                try? data.write(to: url, options: .atomic)
            }
        }
        return url.path
    }

    @MainActor
    public static func ensureDemoPdfPath(language: AppLanguagePreference) -> String {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-w7-demo-media", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let suffix = language.resolvedCode == "zh-Hans" ? "zh" : "en"
        let url = dir.appendingPathComponent("mobile_security_audit_\(suffix).pdf")
        if !FileManager.default.fileExists(atPath: url.path) {
            let pageRect = CGRect(x: 0, y: 0, width: 612, height: 792)
            let renderer = UIGraphicsPDFRenderer(bounds: pageRect)
            let data = renderer.pdfData { ctx in
                ctx.beginPage()
                let title = TownL10n.string("ios_demo_w7_doc_pdf_title", language: language)
                let headerAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.systemFont(ofSize: 22, weight: .bold),
                    .foregroundColor: UIColor(red: 0.10, green: 0.10, blue: 0.09, alpha: 1),
                ]
                (title as NSString).draw(in: CGRect(x: 48, y: 56, width: 516, height: 48), withAttributes: headerAttrs)

                let bodyAttrs: [NSAttributedString.Key: Any] = [
                    .font: UIFont.systemFont(ofSize: 14, weight: .regular),
                    .foregroundColor: UIColor(red: 0.25, green: 0.25, blue: 0.22, alpha: 1),
                ]
                let body = """
                1. Recent Documents Isolation
                   - Only files successfully opened in the active session and visible in the current listing appear.
                   - Thumbnails require strict tenant_id and current_version_id match.

                2. Cross-Account Purge
                   - Switching computer or account clears Recent Documents, thumbnail caches, recent search queries, and terminal stream buffers atomically.

                3. HTML & Workspace Confinement
                   - HTML previews run in a JS-disabled sandbox blocking external navigation.
                   - Workspace file inspection rejects path traversal segments.
                """
                (body as NSString).draw(in: CGRect(x: 48, y: 124, width: 516, height: 580), withAttributes: bodyAttrs)
            }
            try? data.write(to: url, options: .atomic)
        }
        return url.path
    }

    // MARK: - Library Docs Tree & Details

    public static func demoDocsTree(
        view: DocsTreeView,
        roomId: String,
        language: AppLanguagePreference
    ) -> DocsTreeResponseDTO {
        let l = language
        let docReview = DocItemDTO(
            id: docReviewId,
            tenantId: tenantId,
            title: TownL10n.string("ios_demo_w7_doc_review_title", language: l),
            format: "md",
            representationFormat: "md",
            status: "active",
            canEditNativeContent: true,
            createdAt: "2026-12-18T09:00:00Z",
            updatedAt: "2026-12-20T11:45:00Z",
            currentVersionId: docReviewVerId,
            currentVersion: DocVersionRefDTO(id: docReviewVerId, versionNumber: 2, sha256: "a1b2c3d4")
        )
        let docSwatch = DocItemDTO(
            id: docSwatchId,
            tenantId: tenantId,
            title: TownL10n.string("ios_demo_w7_doc_swatch_title", language: l),
            format: "png",
            representationFormat: "file",
            status: "active",
            createdAt: "2026-12-19T14:00:00Z",
            updatedAt: "2026-12-20T10:30:00Z",
            currentVersionId: docSwatchVerId,
            currentVersion: DocVersionRefDTO(id: docSwatchVerId, versionNumber: 2, sha256: "e5f6a7b8")
        )
        let docStale = DocItemDTO(
            id: docStaleThumbId,
            tenantId: tenantId,
            title: TownL10n.string("ios_demo_w7_doc_stale_thumb_title", language: l),
            format: "png",
            representationFormat: "file",
            status: "active",
            createdAt: "2026-12-17T10:00:00Z",
            updatedAt: "2026-12-20T09:15:00Z",
            currentVersionId: docStaleThumbCurrentVerId,
            currentVersion: DocVersionRefDTO(id: docStaleThumbCurrentVerId, versionNumber: 4, sha256: "f9e8d7c6")
        )
        let docCode = DocItemDTO(
            id: docCodeId,
            tenantId: tenantId,
            title: TownL10n.string("ios_demo_w7_doc_code_title", language: l),
            format: "code",
            representationFormat: "file",
            status: "active",
            createdAt: "2026-12-19T08:30:00Z",
            updatedAt: "2026-12-20T08:40:00Z",
            currentVersionId: docCodeVerId,
            currentVersion: DocVersionRefDTO(id: docCodeVerId, versionNumber: 1, sha256: "11223344")
        )
        let docHtml = DocItemDTO(
            id: docHtmlId,
            tenantId: tenantId,
            title: TownL10n.string("ios_demo_w7_doc_html_title", language: l),
            format: "html",
            representationFormat: "file",
            status: "active",
            createdAt: "2026-12-16T15:00:00Z",
            updatedAt: "2026-12-19T18:20:00Z",
            currentVersionId: docHtmlVerId,
            currentVersion: DocVersionRefDTO(id: docHtmlVerId, versionNumber: 1, sha256: "55667788")
        )
        let docPdf = DocItemDTO(
            id: docPdfId,
            tenantId: tenantId,
            title: TownL10n.string("ios_demo_w7_doc_pdf_title", language: l),
            format: "pdf",
            representationFormat: "file",
            status: "active",
            createdAt: "2026-12-15T11:00:00Z",
            updatedAt: "2026-12-19T15:10:00Z",
            currentVersionId: docPdfVerId,
            currentVersion: DocVersionRefDTO(id: docPdfVerId, versionNumber: 1, sha256: "99aabbcc")
        )
        let docShared = DocItemDTO(
            id: docSharedId,
            tenantId: tenantId,
            title: TownL10n.string("ios_demo_w7_doc_shared_title", language: l),
            format: "md",
            representationFormat: "md",
            status: "active",
            createdAt: "2026-12-18T12:00:00Z",
            updatedAt: "2026-12-20T09:50:00Z",
            currentVersionId: docSharedVerId,
            currentVersion: DocVersionRefDTO(id: docSharedVerId, versionNumber: 1, sha256: "ddeeff00")
        )

        switch view {
        case .my:
            return DocsTreeResponseDTO(
                view: "my",
                nodes: [
                    DocTreeNodeDTO(
                        id: folderReviewsId,
                        nodeKind: "folder",
                        parentId: nil,
                        sortKey: "01",
                        name: TownL10n.string("ios_demo_w7_folder_reviews", language: l),
                        updatedAt: "2026-12-20T11:45:00Z"
                    ),
                    DocTreeNodeDTO(
                        id: folderDesignsId,
                        nodeKind: "folder",
                        parentId: nil,
                        sortKey: "02",
                        name: TownL10n.string("ios_demo_w7_folder_designs", language: l),
                        updatedAt: "2026-12-20T10:30:00Z"
                    ),
                    DocTreeNodeDTO(
                        id: "node_w7_review",
                        nodeKind: "document",
                        parentId: nil,
                        sortKey: "03",
                        documentId: docReview.id,
                        document: docReview,
                        updatedAt: docReview.updatedAt
                    ),
                    DocTreeNodeDTO(
                        id: "node_w7_swatch",
                        nodeKind: "document",
                        parentId: nil,
                        sortKey: "04",
                        documentId: docSwatch.id,
                        document: docSwatch,
                        updatedAt: docSwatch.updatedAt
                    ),
                    DocTreeNodeDTO(
                        id: "node_w7_stale",
                        nodeKind: "document",
                        parentId: nil,
                        sortKey: "05",
                        documentId: docStale.id,
                        document: docStale,
                        updatedAt: docStale.updatedAt
                    ),
                    DocTreeNodeDTO(
                        id: "node_w7_pdf",
                        nodeKind: "document",
                        parentId: nil,
                        sortKey: "06",
                        documentId: docPdf.id,
                        document: docPdf,
                        updatedAt: docPdf.updatedAt
                    ),
                    DocTreeNodeDTO(
                        id: "node_w7_code",
                        nodeKind: "document",
                        parentId: folderReviewsId,
                        sortKey: "07",
                        documentId: docCode.id,
                        document: docCode,
                        updatedAt: docCode.updatedAt
                    ),
                    DocTreeNodeDTO(
                        id: "node_w7_html",
                        nodeKind: "document",
                        parentId: folderDesignsId,
                        sortKey: "08",
                        documentId: docHtml.id,
                        document: docHtml,
                        updatedAt: docHtml.updatedAt
                    ),
                ],
                documents: [],
                fallbackUsed: false,
                demo: true
            )
        case .shared:
            return DocsTreeResponseDTO(
                view: "shared",
                nodes: [
                    DocTreeNodeDTO(
                        id: folderSharedId,
                        nodeKind: "folder",
                        parentId: nil,
                        sortKey: "01",
                        name: TownL10n.string("ios_demo_w7_folder_shared", language: l),
                        updatedAt: "2026-12-20T09:50:00Z"
                    ),
                    DocTreeNodeDTO(
                        id: "snode_w7_checklist",
                        nodeKind: "document",
                        parentId: nil,
                        sortKey: "02",
                        documentId: docShared.id,
                        document: docShared,
                        updatedAt: docShared.updatedAt
                    ),
                    DocTreeNodeDTO(
                        id: "snode_w7_review_sub",
                        nodeKind: "document",
                        parentId: folderSharedId,
                        sortKey: "03",
                        documentId: docReview.id,
                        document: docReview,
                        updatedAt: docReview.updatedAt
                    ),
                ],
                documents: [],
                fallbackUsed: false,
                demo: true
            )
        case .room:
            return DocsTreeResponseDTO(
                view: "room",
                roomId: roomId,
                nodes: [],
                documents: [docReview, docShared],
                fallbackUsed: false,
                demo: true
            )
        }
    }

    @MainActor
    public static func demoDocDetail(
        docId: String,
        fallbackTitle: String,
        language: AppLanguagePreference
    ) -> DocDetailDTO? {
        let l = language
        let alex = ActorRefDTO(id: "act_alex", tenantId: tenantId, kind: "human", displayName: "Alex")
        let scout = ActorRefDTO(id: "act_scout", tenantId: tenantId, kind: "agent", displayName: "Scout")

        switch docId {
        case docReviewId:
            let title = TownL10n.string("ios_demo_w7_doc_review_title", language: l)
            let body = TownL10n.string("ios_demo_w7_doc_review_body", language: l)
            let doc = DocItemDTO(
                id: docReviewId,
                tenantId: tenantId,
                title: title,
                format: "md",
                representationFormat: "md",
                status: "active",
                canEditNativeContent: true,
                createdAt: "2026-12-18T09:00:00Z",
                updatedAt: "2026-12-20T11:45:00Z",
                currentVersionId: docReviewVerId
            )
            return DocDetailDTO(
                docId: docReviewId,
                document: doc,
                content: DocContentDTO(
                    kind: "markdown",
                    mime: "text/markdown",
                    text: body,
                    sizeBytes: Int64(body.utf8.count),
                    versionId: docReviewVerId,
                    filename: title
                ),
                versions: [
                    DocVersionDTO(id: docReviewVerId, documentId: docReviewId, versionNumber: 2, filename: title, mediaType: "text/markdown", representationFormat: "md", sizeBytes: Int64(body.utf8.count), source: "editor", createdAt: "2026-12-20T11:45:00Z"),
                    DocVersionDTO(id: "dv_w7_review_v1", documentId: docReviewId, versionNumber: 1, filename: title, mediaType: "text/markdown", representationFormat: "md", sizeBytes: 184, source: "editor", createdAt: "2026-12-19T16:10:00Z"),
                ],
                history: [
                    DocHistoryEntryDTO(id: "dh_w7_1", documentId: docReviewId, revisionId: "rev_2", persistedSeq: 2, trigger: "checkpoint", createdBy: DocHistoryActorDTO(actorId: "act_alex", id: "act_alex", displayName: "Alex"), createdAt: "2026-12-20T11:45:00Z"),
                ],
                comments: [
                    DocCommentThreadDTO(
                        id: "dct_w7_1",
                        documentId: docReviewId,
                        anchorStatus: "attached",
                        resolved: false,
                        createdBy: scout,
                        comments: [
                            DocCommentDTO(id: "dc_w7_1", body: TownL10n.string("ios_demo_w7_comment_1", language: l), author: scout, createdAt: "2026-12-20T11:50:00Z", updatedAt: "2026-12-20T11:50:00Z"),
                            DocCommentDTO(id: "dc_w7_2", body: TownL10n.string("ios_demo_w7_comment_2", language: l), author: alex, createdAt: "2026-12-20T11:55:00Z", updatedAt: "2026-12-20T11:55:00Z"),
                        ],
                        createdAt: "2026-12-20T11:50:00Z",
                        updatedAt: "2026-12-20T11:55:00Z"
                    ),
                ],
                demo: true,
                currentVersionId: docReviewVerId
            )

        case docSwatchId:
            let title = TownL10n.string("ios_demo_w7_doc_swatch_title", language: l)
            let path = ensureDemoSwatchPngPath()
            let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int64) ?? 12_400
            let doc = DocItemDTO(
                id: docSwatchId,
                tenantId: tenantId,
                title: title,
                format: "png",
                representationFormat: "file",
                status: "active",
                updatedAt: "2026-12-20T10:30:00Z",
                currentVersionId: docSwatchVerId
            )
            return DocDetailDTO(
                docId: docSwatchId,
                document: doc,
                content: DocContentDTO(
                    kind: "image",
                    mime: "image/png",
                    localPath: path,
                    sizeBytes: size,
                    versionId: docSwatchVerId,
                    filename: title
                ),
                versions: [
                    DocVersionDTO(id: docSwatchVerId, documentId: docSwatchId, versionNumber: 2, filename: title, mediaType: "image/png", representationFormat: "file", sizeBytes: size, source: "upload", createdAt: "2026-12-20T10:30:00Z"),
                ],
                demo: true,
                currentVersionId: docSwatchVerId
            )

        case docStaleThumbId:
            let title = TownL10n.string("ios_demo_w7_doc_stale_thumb_title", language: l)
            let path = ensureDemoSwatchPngPath()
            let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int64) ?? 12_400
            let doc = DocItemDTO(
                id: docStaleThumbId,
                tenantId: tenantId,
                title: title,
                format: "png",
                representationFormat: "file",
                status: "active",
                updatedAt: "2026-12-20T09:15:00Z",
                currentVersionId: docStaleThumbCurrentVerId
            )
            return DocDetailDTO(
                docId: docStaleThumbId,
                document: doc,
                content: DocContentDTO(
                    kind: "image",
                    mime: "image/png",
                    localPath: path,
                    sizeBytes: size,
                    versionId: docStaleThumbCurrentVerId,
                    filename: title
                ),
                versions: [
                    DocVersionDTO(id: docStaleThumbCurrentVerId, documentId: docStaleThumbId, versionNumber: 4, filename: title, mediaType: "image/png", representationFormat: "file", sizeBytes: size, source: "upload", createdAt: "2026-12-20T09:15:00Z"),
                ],
                demo: true,
                currentVersionId: docStaleThumbCurrentVerId
            )

        case docCodeId:
            let title = TownL10n.string("ios_demo_w7_doc_code_title", language: l)
            let body = TownL10n.string("ios_demo_w7_doc_code_body", language: l)
            let doc = DocItemDTO(
                id: docCodeId,
                tenantId: tenantId,
                title: title,
                format: "code",
                representationFormat: "file",
                status: "active",
                updatedAt: "2026-12-20T08:40:00Z",
                currentVersionId: docCodeVerId
            )
            return DocDetailDTO(
                docId: docCodeId,
                document: doc,
                content: DocContentDTO(
                    kind: "code",
                    mime: "text/plain",
                    text: body,
                    sizeBytes: Int64(body.utf8.count),
                    versionId: docCodeVerId,
                    filename: title
                ),
                versions: [
                    DocVersionDTO(id: docCodeVerId, documentId: docCodeId, versionNumber: 1, filename: title, mediaType: "text/plain", representationFormat: "file", sizeBytes: Int64(body.utf8.count), source: "upload", createdAt: "2026-12-20T08:40:00Z"),
                ],
                demo: true,
                currentVersionId: docCodeVerId
            )

        case docHtmlId:
            let title = TownL10n.string("ios_demo_w7_doc_html_title", language: l)
            let html = "<!doctype html><html><body style=\"padding:16px;\"><h2>\(title)</h2><p>All Q4 release quality gates passed with zero regressions.</p><ul><li>Library Files-first: Verified</li><li>Recent Docs Privacy: Verified</li><li>FTS5 Search: Verified</li></ul></body></html>"
            let doc = DocItemDTO(
                id: docHtmlId,
                tenantId: tenantId,
                title: title,
                format: "html",
                representationFormat: "file",
                status: "active",
                updatedAt: "2026-12-19T18:20:00Z",
                currentVersionId: docHtmlVerId
            )
            return DocDetailDTO(
                docId: docHtmlId,
                document: doc,
                content: DocContentDTO(
                    kind: "html",
                    mime: "text/html",
                    text: html,
                    sizeBytes: Int64(html.utf8.count),
                    versionId: docHtmlVerId,
                    filename: title
                ),
                versions: [
                    DocVersionDTO(id: docHtmlVerId, documentId: docHtmlId, versionNumber: 1, filename: title, mediaType: "text/html", representationFormat: "file", sizeBytes: Int64(html.utf8.count), source: "upload", createdAt: "2026-12-19T18:20:00Z"),
                ],
                demo: true,
                currentVersionId: docHtmlVerId
            )

        case docPdfId:
            let title = TownL10n.string("ios_demo_w7_doc_pdf_title", language: l)
            let path = ensureDemoPdfPath(language: l)
            let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int64) ?? 18_200
            let doc = DocItemDTO(
                id: docPdfId,
                tenantId: tenantId,
                title: title,
                format: "pdf",
                representationFormat: "file",
                status: "active",
                updatedAt: "2026-12-19T15:10:00Z",
                currentVersionId: docPdfVerId
            )
            return DocDetailDTO(
                docId: docPdfId,
                document: doc,
                content: DocContentDTO(
                    kind: "binary",
                    mime: "application/pdf",
                    localPath: path,
                    sizeBytes: size,
                    versionId: docPdfVerId,
                    filename: title
                ),
                versions: [
                    DocVersionDTO(id: docPdfVerId, documentId: docPdfId, versionNumber: 1, filename: title, mediaType: "application/pdf", representationFormat: "file", sizeBytes: size, source: "upload", createdAt: "2026-12-19T15:10:00Z"),
                ],
                demo: true,
                currentVersionId: docPdfVerId
            )

        case docSharedId:
            let title = TownL10n.string("ios_demo_w7_doc_shared_title", language: l)
            let body = TownL10n.string("ios_demo_w7_doc_shared_body", language: l)
            let doc = DocItemDTO(
                id: docSharedId,
                tenantId: tenantId,
                title: title,
                format: "md",
                representationFormat: "md",
                status: "active",
                updatedAt: "2026-12-20T09:50:00Z",
                currentVersionId: docSharedVerId
            )
            return DocDetailDTO(
                docId: docSharedId,
                document: doc,
                content: DocContentDTO(
                    kind: "markdown",
                    mime: "text/markdown",
                    text: body,
                    sizeBytes: Int64(body.utf8.count),
                    versionId: docSharedVerId,
                    filename: title
                ),
                versions: [
                    DocVersionDTO(id: docSharedVerId, documentId: docSharedId, versionNumber: 1, filename: title, mediaType: "text/markdown", representationFormat: "md", sizeBytes: Int64(body.utf8.count), source: "editor", createdAt: "2026-12-20T09:50:00Z"),
                ],
                demo: true,
                currentVersionId: docSharedVerId
            )

        default:
            return nil
        }
    }

    // MARK: - Demo Terminals & Conversation Stream (PR #1597)

    public static func demoTerminalsList(language: AppLanguagePreference) -> TerminalsListResultDTO {
        let l = language
        let codex = TerminalItemDTO(
            address: terminalCodexAddress,
            name: "codex-wave7",
            displayName: TownL10n.string("ios_demo_w7_term_name_codex", language: l),
            machine: "",
            app: "codex",
            title: TownL10n.string("ios_demo_w7_term_blocked_msg", language: l),
            cwd: "~/repos/linger/mobile/ios",
            state: "live",
            effectiveState: "blocked",
            status: TerminalOscStatusDTO(
                state: "blocked",
                kind: "permission",
                msg: TownL10n.string("ios_demo_w7_term_blocked_msg", language: l),
                app: "codex",
                detail: TownL10n.string("ios_demo_w7_term_blocked_detail", language: l)
            ),
            turn: 4,
            command: "codex --sandbox workspace-write",
            roomLabel: TownL10n.string("ios_demo_weekly_room_name", language: l),
            workItemLabel: "WI-108",
            preview: TownL10n.string("ios_demo_w7_term_blocked_msg", language: l),
            isBlocked: true
        )
        let claude = TerminalItemDTO(
            address: terminalClaudeAddress,
            name: "claude-audit",
            displayName: TownL10n.string("ios_demo_w7_term_name_claude", language: l),
            machine: "",
            app: "claude",
            cwd: "~/repos/linger",
            state: "live",
            effectiveState: "working",
            status: TerminalOscStatusDTO(
                state: "working",
                kind: "analysis",
                msg: TownL10n.string("ios_demo_w7_term_claude_preview", language: l),
                app: "claude",
                progress: 64
            ),
            turn: 2,
            command: "claude --continue",
            preview: TownL10n.string("ios_demo_w7_term_claude_preview", language: l),
            progress: 64,
            isWorking: true
        )
        let shell = TerminalItemDTO(
            address: terminalShellAddress,
            name: "release-shell",
            displayName: TownL10n.string("ios_demo_w7_term_name_shell", language: l),
            machine: "build-mac",
            app: "zsh",
            cwd: "/srv/linger-builds",
            state: "live",
            effectiveState: "idle",
            command: "zsh -l",
            preview: "build-mac% ready",
            isIdle: true
        )
        return TerminalsListResultDTO(
            available: true,
            selectedComputerId: "comp_studio_mac",
            computers: [
                TerminalComputerDTO(computerId: "comp_studio_mac", displayName: "Studio Mac", status: "online", online: true, platform: "darwin-arm64"),
                TerminalComputerDTO(computerId: "comp_office_mini", displayName: "Office Mac Mini", status: "online", online: true, platform: "darwin-arm64"),
            ],
            coreStatus: TerminalCoreStatusDTO(
                available: true,
                version: "0.2.4",
                coreId: "herdr_demo",
                coreName: "Studio Mac",
                liveCount: 3,
                finishedCount: 0,
                blockedCount: 1,
                workingCount: 1
            ),
            machines: [
                TerminalMachineDTO(name: "build-mac", id: "mach_build", host: "10.0.4.22", state: "connected", online: true, version: "0.2.4", liveCount: 1, blockedCount: 0),
            ],
            templates: [
                TerminalTemplateDTO(name: "claude-review", description: "Code & architecture audit", command: "claude", agent: "claude", cwd: "~/repos/linger"),
                TerminalTemplateDTO(name: "codex-verify", description: "Run native Swift test suite", command: "codex", agent: "codex", cwd: "~/repos/linger/mobile/ios"),
            ],
            terminals: [codex, claude, shell],
            demo: true
        )
    }

    public static func demoTerminalRawOutput(address: String, language: AppLanguagePreference) -> String {
        if address == terminalClaudeAddress {
            return """
            > \(TownL10n.string("ios_demo_w7_term_claude_prompt", language: language))
            ● Read(Packages/LingerDomain/Sources/LingerDomain/LibraryAndSearchDomain.swift)
              ⎿ 412 lines read · RecentDocumentImage.matches(_:) requires tenantId + effectiveVersionId
            ● Bash(bash mobile/scripts/check-ios.sh --require-xcframework)
              ⎿ OK: 81 avatars, 58 template icons, 3910 EN/zh-Hans strings verified
            \(TownL10n.string("ios_demo_w7_term_claude_summary", language: language))
            """
        }
        return """
        > \(TownL10n.string("ios_demo_w7_term_codex_prompt", language: language))
        ● Read(Packages/LingerDomain/Sources/LingerDomain/AccountIsolation.swift)
          ⎿ Verified atomic purge of recentOpenedDocumentIDs, recentDocumentImages, recentSearchQueries
        ● Edit(Packages/LingerFeatures/Sources/LingerFeatures/Library/LibraryDocsTabView.swift)
          ⎿ Updated RecentDocumentCard fallback to DocumentMark on version mismatch
        diff --git a/LibraryDocsTabView.swift b/LibraryDocsTabView.swift
        @@ -84,4 +84,5 @@
        - let thumb = recentImages[doc.id]
        + let thumb = RecentDocumentsPolicy.verifiedThumbnail(for: doc, in: recentImages)
        ● Bash(bash mobile/scripts/check-ios.sh --require-xcframework)
          ⎿ PASS · 3910 localized strings · LingerCore.xcframework verified
        \(TownL10n.string("ios_demo_w7_term_codex_summary", language: language))
        """
    }
}
