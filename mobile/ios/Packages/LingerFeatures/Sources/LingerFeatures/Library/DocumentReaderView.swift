import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import PDFKit
import SwiftUI
import UIKit
import WebKit

/// Full Document Reader & Inline Editor matching Android `DocumentReaderScreen.kt` + native PDFKit:
/// - Markdown (`TownMarkdownView`) + full Write/Preview inline editor with dirty indicator,
///   discard-changes confirm, and `VERSION_CONFLICT` draft-preserving recovery
/// - Code (obsidian monospace plate with Copy, Wrap toggle, and inline Edit/Save)
/// - Image (pinch-to-zoom & double-tap zoom)
/// - Sandboxed HTML (JS-disabled `WKWebView` blocking external navigation + signed preview + Source toggle)
/// - Native `PDFKit` (`PDFView`) preview with page count + Share/Export copy (`UIActivityViewController`)
/// - Versions & History sheet (inspect past version + Back-to-Latest banner + checkpoint restore w/ confirm)
/// - Comments sheet (list threads, create, reply, resolve/reopen)
/// - Overflow actions: Rename, Draft Automation (strictly empty instruction), Delete w/ confirm
public struct DocumentReaderView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let docId: String
    public let initialTitle: String

    @State private var isEditing: Bool = false
    @State private var editDraft: String = ""
    @State private var editBaseline: String = ""
    @State private var editorTab: String = "write"
    @State private var showDiscardConfirm: Bool = false

    @State private var htmlTab: String = "preview"
    @State private var wrapCodeLines: Bool = false
    @State private var imageScale: CGFloat = 1.0

    @State private var showVersionsSheet: Bool = false
    @State private var showCommentsSheet: Bool = false
    @State private var showRenameSheet: Bool = false
    @State private var showDeleteConfirm: Bool = false
    @State private var shareURL: URL?

    public init(store: LingerAppStore, docId: String, initialTitle: String = "") {
        self.store = store
        self.docId = docId
        self.initialTitle = initialTitle
    }

    private var ctrl: DocsController { store.docsController }
    private var isDirty: Bool { isEditing && editDraft != editBaseline }

    public var body: some View {
        VStack(spacing: 0) {
            readerHeader
            TownHairline()

            if !isEditing {
                actionStrip
                TownHairline()
            }

            if let viewing = ctrl.readerViewingVersion {
                viewingVersionBanner(viewing)
            }

            if let errors = ctrl.readerDetail?.errors, errors.hasAny {
                let firstErr = [errors.document, errors.content, errors.versions, errors.history, errors.comments]
                    .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
                if !firstErr.isEmpty {
                    TownNoticeBanner(
                        message: TownL10n.format("docs_reader_partial_err_banner", language: language, firstErr),
                        isWarning: true
                    )
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                }
            }

            if ctrl.readerEffectiveContent?.truncated == true {
                TownNoticeBanner(
                    message: TownL10n.string("docs_reader_truncated_banner", language: language),
                    isWarning: true
                )
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }

            if ctrl.readerSaveConflict {
                HStack(spacing: 8) {
                    TownNoticeBanner(
                        message: TownL10n.string("docs_err_save_conflict", language: language),
                        isError: true
                    )
                    TownCompactButton(
                        label: TownL10n.string("docs_editor_reload_latest", language: language),
                        primary: false
                    ) {
                        Task {
                            await ctrl.loadDocument(docId: docId, initialTitle: ctrl.readerTitle)
                            ctrl.clearSaveError()
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            } else if let err = ctrl.readerError, !err.isEmpty {
                TownNoticeBanner(message: err, isError: true) {
                    ctrl.clearSaveError()
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }

            Group {
                if ctrl.readerLoading && ctrl.readerDetail == nil {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text(TownL10n.string("docs_reader_loading", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if isEditing {
                    inlineEditorBody
                } else {
                    readerContentBody
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(colors.canvasFlush)
        .navigationBarHidden(true)
        .task(id: docId) {
            await ctrl.loadDocument(docId: docId, initialTitle: initialTitle)
            if store.debugOpenReaderEditOnLaunch {
                store.debugOpenReaderEditOnLaunch = false
                if ctrl.canEditCurrentDocument {
                    beginEditing()
                }
            }
        }
        .onDisappear {
            ctrl.clearReaderState()
        }
        .sheet(isPresented: $showVersionsSheet) {
            DocumentVersionsSheet(
                versions: ctrl.readerDetail?.versions ?? [],
                history: ctrl.readerDetail?.history ?? [],
                viewingVersionId: ctrl.readerViewingVersion?.id,
                loadingVersionId: ctrl.readerLoadingVersionId,
                restoringHistoryId: ctrl.readerRestoringHistoryId,
                onViewVersion: { version in
                    Task {
                        if await ctrl.loadVersionContent(version) {
                            showVersionsSheet = false
                        }
                    }
                },
                onRestoreHistory: { entry in
                    Task {
                        if await ctrl.restoreHistory(docId: docId, entry: entry) {
                            showVersionsSheet = false
                        }
                    }
                },
                onDismiss: { showVersionsSheet = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $showCommentsSheet) {
            DocumentCommentsSheet(
                threads: ctrl.readerDetail?.comments ?? [],
                busy: ctrl.readerCommentBusy,
                onPostThread: { body in
                    await ctrl.createCommentThread(docId: docId, body: body)
                },
                onReplyThread: { threadId, body in
                    await ctrl.replyCommentThread(threadId: threadId, body: body)
                },
                onToggleResolve: { threadId, resolved in
                    await ctrl.setCommentThreadResolved(threadId: threadId, resolved: resolved)
                },
                onDismiss: { showCommentsSheet = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $showRenameSheet) {
            RenameDocumentSheet(
                initialTitle: ctrl.readerTitle,
                busy: ctrl.readerMutating,
                onSave: { newTitle in
                    Task {
                        if await ctrl.renameDocument(docId: docId, newTitle: newTitle) != nil {
                            showRenameSheet = false
                        }
                    }
                },
                onDismiss: { showRenameSheet = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $showDeleteConfirm) {
            TownConfirmSheet(
                title: TownL10n.format("docs_delete_confirm_title", language: language, ctrl.readerTitle),
                bodyText: TownL10n.string("docs_delete_confirm_body", language: language),
                confirmLabel: TownL10n.string("docs_delete_confirm_btn", language: language),
                destructive: true,
                loading: ctrl.readerMutating,
                onCancel: { showDeleteConfirm = false },
                onConfirm: {
                    Task {
                        if await ctrl.deleteDocument(docId: docId) {
                            showDeleteConfirm = false
                            store.popLibraryNavigation()
                        }
                    }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $showDiscardConfirm) {
            TownConfirmSheet(
                title: TownL10n.string("docs_editor_discard_title", language: language),
                bodyText: TownL10n.string("docs_editor_discard_body", language: language),
                confirmLabel: TownL10n.string("docs_editor_discard_btn", language: language),
                destructive: true,
                onCancel: { showDiscardConfirm = false },
                onConfirm: {
                    showDiscardConfirm = false
                    isEditing = false
                    ctrl.clearSaveError()
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(
            isPresented: Binding(
                get: { shareURL != nil },
                set: { if !$0 { shareURL = nil } }
            )
        ) {
            if let shareURL {
                DocumentActivityShareSheet(items: [shareURL])
            }
        }
    }

    // MARK: - Header & Action Strip

    private var readerHeader: some View {
        HStack(spacing: 6) {
            TownCompactIconButton(
                icon: isEditing ? .townClose : .townBack,
                accessibilityLabel: TownL10n.string(
                    isEditing ? "docs_editor_cancel_a11y" : "common_back",
                    language: language
                )
            ) {
                if isEditing {
                    if isDirty {
                        showDiscardConfirm = true
                    } else {
                        isEditing = false
                    }
                } else {
                    store.popLibraryNavigation()
                }
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(ctrl.readerTitle.isEmpty ? TownL10n.string("docs_reader_title", language: language) : ctrl.readerTitle)
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)

                if isEditing {
                    HStack(spacing: 6) {
                        Text(TownL10n.string("docs_editor_editing", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        if isDirty {
                            TownBadge(
                                label: TownL10n.string("docs_editor_unsaved", language: language),
                                dotColor: colors.warn,
                                background: colors.warnSoft,
                                foreground: colors.warnText
                            )
                        }
                    }
                } else if let doc = ctrl.readerDetail?.document {
                    let updatedOnce = TownTimestampFormatter.formatCompact(
                        doc.updatedAt.isEmpty ? doc.createdAt : doc.updatedAt,
                        justNowLabel: TownL10n.string("common_just_now", language: language)
                    )
                    if !updatedOnce.isEmpty {
                        Text(updatedOnce)
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
            }

            Spacer(minLength: 4)

            if isEditing {
                TownCompactButton(
                    label: TownL10n.string("common_save", language: language),
                    primary: true,
                    loading: ctrl.readerSavingContent,
                    enabled: !ctrl.readerSavingContent
                ) {
                    Task {
                        if await ctrl.saveDocumentContent(docId: docId, content: editDraft) {
                            editBaseline = editDraft
                            isEditing = false
                        }
                    }
                }
            } else {
                Menu {
                    Button {
                        showRenameSheet = true
                    } label: {
                        Label(TownL10n.string("docs_row_action_rename", language: language), systemImage: "pencil")
                    }
                    if let doc = ctrl.readerDetail?.document {
                        Button {
                            store.presentEmptyAutomationDraftForDocument(doc)
                        } label: {
                            Label(
                                TownL10n.string("ios_w7_docs_draft_automation_action", language: language),
                                systemImage: "bolt"
                            )
                        }
                    }
                    Button {
                        exportAndShare()
                    } label: {
                        Label(TownL10n.string("docs_reader_share_btn", language: language), systemImage: "square.and.arrow.up")
                    }
                    Divider()
                    Button(role: .destructive) {
                        showDeleteConfirm = true
                    } label: {
                        Label(TownL10n.string("docs_row_action_delete", language: language), systemImage: "trash")
                    }
                } label: {
                    TownIcon(.townMoreHoriz, size: 20, tint: colors.ink)
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                }
                .accessibilityLabel(TownL10n.string("docs_reader_more_a11y", language: language))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
    }

    private var actionStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if ctrl.canEditCurrentDocument {
                    TownCompactButton(
                        label: TownL10n.string("docs_reader_edit_btn", language: language),
                        leadingIcon: .townCompose,
                        primary: true
                    ) {
                        beginEditing()
                    }
                } else if ctrl.isNativeCollabOnly {
                    TownBadge(
                        label: TownL10n.string("docs_reader_collab_desktop_only", language: language),
                        dotColor: colors.info
                    )
                }

                let versionCount = Int64((ctrl.readerDetail?.versions.count ?? 0) + (ctrl.readerDetail?.history.count ?? 0))
                TownCompactButton(
                    label: TownL10n.format("docs_reader_versions_btn", language: language, versionCount),
                    leadingIcon: .townHistory
                ) {
                    showVersionsSheet = true
                }

                let commentCount = Int64(ctrl.readerDetail?.comments.count ?? 0)
                TownCompactButton(
                    label: TownL10n.format("docs_reader_comments_btn", language: language, commentCount),
                    leadingIcon: .townRooms
                ) {
                    showCommentsSheet = true
                }

                TownCompactButton(
                    label: TownL10n.string("docs_reader_share_btn", language: language),
                    leadingIcon: .townCopy
                ) {
                    exportAndShare()
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
        }
    }

    private func viewingVersionBanner(_ version: DocVersionDTO) -> some View {
        HStack(spacing: 8) {
            Text(
                TownL10n.format(
                    "docs_reader_viewing_version",
                    language: language,
                    Int64(version.versionNumber),
                    version.source.isEmpty ? TownL10n.string("docs_version_source_file", language: language) : version.source
                )
            )
            .font(TownTypography.badge.weight(.semibold))
            .foregroundStyle(colors.warnText)
            Spacer()
            TownCompactButton(
                label: TownL10n.string("docs_reader_back_to_latest", language: language)
            ) {
                ctrl.showLatestContent()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(colors.warnSoft)
    }

    // MARK: - Inline Markdown / Code Editor

    private var inlineEditorBody: some View {
        let lines = Int64(max(1, editDraft.split(separator: "\n", omittingEmptySubsequences: false).count))
        let chars = Int64(editDraft.count)
        let isCode = ctrl.readerMediaKind == .code

        return VStack(spacing: 0) {
            HStack {
                if !isCode {
                    TownSegmentedPill(
                        options: [
                            ("write", TownL10n.string("docs_editor_tab_write", language: language)),
                            ("preview", TownL10n.string("docs_editor_tab_preview", language: language)),
                        ],
                        selectedKey: editorTab
                    ) { editorTab = $0 }
                }
                Spacer()
                Text(TownL10n.format("docs_editor_stats", language: language, lines, chars))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)

            TownHairline()

            if !isCode && editorTab == "preview" {
                ScrollView {
                    if editDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(TownL10n.string("docs_editor_preview_empty", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(16)
                    } else {
                        TownMarkdownView(
                            markdown: editDraft,
                            style: .peer(colors: colors),
                            onCopyCode: { code in
                                UIPasteboard.general.string = code
                                store.showToast(TownL10n.string("common_copied", language: language))
                            }
                        )
                        .padding(16)
                    }
                }
            } else {
                ZStack(alignment: .topLeading) {
                    TextEditor(text: $editDraft)
                        .font(isCode ? TownTypography.code : TownTypography.body)
                        .foregroundStyle(colors.ink)
                        .scrollContentBackground(.hidden)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)

                    if editDraft.isEmpty {
                        Text(
                            TownL10n.string(
                                isCode ? "docs_editor_placeholder_code" : "docs_editor_placeholder_markdown",
                                language: language
                            )
                        )
                        .font(isCode ? TownTypography.code : TownTypography.body)
                        .foregroundStyle(colors.inkSubtle)
                        .padding(.horizontal, 17)
                        .padding(.vertical, 16)
                        .allowsHitTesting(false)
                    }
                }
                .background(colors.canvasFlush)
            }
        }
    }

    // MARK: - Multi-Format Reader Body

    @ViewBuilder
    private var readerContentBody: some View {
        let content = ctrl.readerEffectiveContent
        if ctrl.readerIsPdf {
            pdfReaderBody(content: content)
        } else {
            switch ctrl.readerMediaKind {
            case .markdown:
                markdownReaderBody(content: content)
            case .code:
                codeReaderBody(content: content)
            case .image:
                imageReaderBody(content: content)
            case .html:
                htmlReaderBody(content: content)
            case .binary:
                binaryReaderBody(content: content)
            }
        }
    }

    private func markdownReaderBody(content: DocContentDTO?) -> some View {
        ScrollView {
            let text = content?.text ?? ""
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                TownEmptyState(
                    icon: .townCompose,
                    title: ctrl.readerTitle,
                    subtitle: TownL10n.string("docs_reader_empty_body", language: language)
                )
                .padding(.top, 24)
            } else {
                TownMarkdownView(
                    markdown: text,
                    style: .peer(colors: colors),
                    onCopyCode: { code in
                        UIPasteboard.general.string = code
                        store.showToast(TownL10n.string("common_copied", language: language))
                    }
                )
                .padding(16)
            }
        }
    }

    private func codeReaderBody(content: DocContentDTO?) -> some View {
        let text = content?.text ?? ""
        let langLabel = DocContentClassifier.codeLanguageLabel(
            filename: content?.filename ?? ctrl.readerTitle,
            format: ctrl.readerDetail?.document?.format
        )
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(langLabel)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(colors.codePlateMuted)
                Spacer()
                Button {
                    wrapCodeLines.toggle()
                } label: {
                    Text(
                        TownL10n.string(
                            wrapCodeLines ? "workspace_file_wrap_on" : "workspace_file_wrap_off",
                            language: language
                        )
                    )
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.codePlateInk)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(colors.codePlateBorder))
                }
                .buttonStyle(.plain)

                Button {
                    UIPasteboard.general.string = text
                    store.showToast(TownL10n.string("common_copied", language: language))
                } label: {
                    HStack(spacing: 4) {
                        TownIcon(.townCopy, size: 12, tint: colors.codePlateInk)
                        Text(TownL10n.string("docs_reader_copy_code", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.codePlateInk)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(colors.codePlateBorder))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("docs_reader_copy_code_a11y", language: language))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(colors.codePlateHeader)

            ScrollView([.vertical, wrapCodeLines ? [] : .horizontal]) {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                        HStack(alignment: .top, spacing: 10) {
                            Text("\(idx + 1)")
                                .font(.system(size: 11, weight: .regular, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(colors.codePlateMuted)
                                .frame(minWidth: 28, alignment: .trailing)
                            Text(line.isEmpty ? " " : line)
                                .font(TownTypography.code)
                                .foregroundStyle(colors.codePlateInk)
                                .fixedSize(horizontal: !wrapCodeLines, vertical: true)
                                .textSelection(.enabled)
                        }
                    }
                }
                .padding(14)
            }
            .background(colors.codePlateBg)
        }
        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .stroke(colors.codePlateBorder, lineWidth: 0.75)
        )
        .padding(14)
    }

    private func imageReaderBody(content: DocContentDTO?) -> some View {
        let uiImage: UIImage? = {
            if let path = content?.localPath, !path.isEmpty {
                return UIImage(contentsOfFile: path)
            }
            return nil
        }()

        return ScrollView([.vertical, .horizontal]) {
            if let uiImage {
                VStack(spacing: 12) {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFit()
                        .scaleEffect(imageScale)
                        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
                        .gesture(
                            MagnificationGesture()
                                .onChanged { val in
                                    imageScale = min(4.0, max(1.0, val))
                                }
                        )
                        .onTapGesture(count: 2) {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                imageScale = imageScale > 1.2 ? 1.0 : 2.2
                            }
                        }

                    Text(TownL10n.string("docs_reader_image_tap_hint", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }
                .padding(16)
                .frame(maxWidth: .infinity)
            } else {
                TownEmptyState(
                    icon: .townImage,
                    title: ctrl.readerTitle,
                    subtitle: TownL10n.string("docs_reader_image_failed", language: language)
                )
                .padding(.top, 28)
            }
        }
    }

    private func htmlReaderBody(content: DocContentDTO?) -> some View {
        let rawHtml = content?.text ?? ""
        return VStack(spacing: 8) {
            TownNoticeBanner(
                message: TownL10n.string("docs_reader_html_sandbox_notice", language: language),
                isWarning: false
            )
            .padding(.horizontal, 14)
            .padding(.top, 10)

            HStack(spacing: 8) {
                TownSegmentedPill(
                    options: [
                        ("preview", TownL10n.string("docs_reader_html_tab_preview", language: language)),
                        ("source", TownL10n.string("docs_reader_html_tab_source", language: language)),
                    ],
                    selectedKey: htmlTab
                ) { htmlTab = $0 }

                Spacer()

                if ctrl.readerPreviewSession != nil {
                    TownBadge(
                        label: TownL10n.string("docs_reader_html_signed_active", language: language),
                        dotColor: colors.successDot
                    )
                } else {
                    TownCompactButton(
                        label: TownL10n.string("docs_reader_html_signed_btn", language: language),
                        loading: ctrl.readerPreviewLoading
                    ) {
                        let verId = ctrl.readerDetail?.effectiveCurrentVersionId() ?? ""
                        Task { await ctrl.loadHtmlPreviewSession(docId: docId, versionId: verId) }
                    }
                }
            }
            .padding(.horizontal, 14)

            if let pErr = ctrl.readerPreviewError, !pErr.isEmpty {
                TownNoticeBanner(message: pErr, isError: true)
                    .padding(.horizontal, 14)
            }

            if htmlTab == "source" {
                codeReaderBody(content: content)
            } else {
                DocumentSandboxedHtmlWebView(html: rawHtml, isDark: colors.isDark)
                    .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
                    .padding(.horizontal, 14)
                    .padding(.bottom, 14)
            }
        }
    }

    private func pdfReaderBody(content: DocContentDTO?) -> some View {
        let localPath = content?.localPath ?? ""
        let pdfDoc = localPath.isEmpty ? nil : PDFDocument(url: URL(fileURLWithPath: localPath))

        return Group {
            if let pdfDoc {
                VStack(spacing: 8) {
                    HStack {
                        TownBadge(
                            label: TownL10n.string("ios_w7_docs_pdf_badge", language: language),
                            dotColor: colors.danger
                        )
                        Text(TownL10n.format("ios_w7_docs_pdf_pages", language: language, Int64(pdfDoc.pageCount)))
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                        Spacer()
                        if let bytes = content?.sizeBytes, bytes > 0 {
                            Text(WorkspaceLogic.formatByteSize(bytes))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 10)

                    DocumentPDFKitView(document: pdfDoc)
                        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                        .padding(.horizontal, 14)
                        .padding(.bottom, 14)
                }
            } else {
                binaryReaderBody(content: content)
            }
        }
    }

    private func binaryReaderBody(content: DocContentDTO?) -> some View {
        let mime = content?.mime.isEmpty == false ? content!.mime : "application/octet-stream"
        let sizeText = WorkspaceLogic.formatByteSize(content?.sizeBytes ?? 0)

        return ScrollView {
            TownCard {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 10) {
                        DocTypeMarkView(kind: .binary, isPdf: ctrl.readerIsPdf, size: 42)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(TownL10n.string("docs_reader_binary_title", language: language))
                                .font(TownTypography.cardTitle)
                                .foregroundStyle(colors.ink)
                            Text(TownL10n.format("docs_reader_binary_meta", language: language, mime, sizeText))
                                .font(TownTypography.meta)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                        }
                    }
                    Text(TownL10n.string("docs_reader_binary_hint", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)

                    TownPrimaryButton(
                        label: TownL10n.string("docs_reader_share_btn", language: language),
                        leadingIcon: .townCopy
                    ) {
                        exportAndShare()
                    }
                }
            }
            .padding(16)
        }
    }

    // MARK: - Helpers

    private func beginEditing() {
        let current = ctrl.readerEffectiveContent?.text ?? ""
        editBaseline = current
        editDraft = current
        editorTab = "write"
        isEditing = true
        ctrl.clearSaveError()
    }

    private func exportAndShare() {
        if let url = ctrl.stageExportShareURL() {
            shareURL = url
        } else {
            store.showToast(TownL10n.string("docs_err_share_empty", language: language), isError: true)
        }
    }
}

// MARK: - Sandboxed JS-Disabled WKWebView (Matches HtmlFragmentSandboxPolicy)

private struct DocumentSandboxedHtmlWebView: UIViewRepresentable {
    let html: String
    let isDark: Bool

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        loadHtml(into: webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        if context.coordinator.lastHtml != html || context.coordinator.lastIsDark != isDark {
            context.coordinator.lastHtml = html
            context.coordinator.lastIsDark = isDark
            loadHtml(into: webView)
        }
    }

    private func loadHtml(into webView: WKWebView) {
        let bg = isDark ? "#121416" : "#FFFFFF"
        let fg = isDark ? "#F5F5F7" : "#1A1A16"
        let wrapped = """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';">
        <style>body{margin:16px;font-family:-apple-system,sans-serif;background:\(bg);color:\(fg);line-height:1.5;}</style>
        </head>
        <body>\(html)</body>
        </html>
        """
        webView.loadHTMLString(wrapped, baseURL: nil)
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var lastHtml: String = ""
        var lastIsDark: Bool = false

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
        ) {
            if navigationAction.navigationType == .other,
               navigationAction.request.url?.absoluteString == "about:blank" || navigationAction.request.url == nil
            {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }
    }
}

// MARK: - Native PDFKit View & Share Sheet

private struct DocumentPDFKitView: UIViewRepresentable {
    let document: PDFDocument

    func makeUIView(context: Context) -> PDFView {
        let pdfView = PDFView()
        pdfView.autoScales = true
        pdfView.displayMode = .singlePageContinuous
        pdfView.displayDirection = .vertical
        pdfView.document = document
        return pdfView
    }

    func updateUIView(_ pdfView: PDFView, context: Context) {
        if pdfView.document !== document {
            pdfView.document = document
        }
    }
}

private struct DocumentActivityShareSheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

// MARK: - Versions & History Sheet

struct DocumentVersionsSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let versions: [DocVersionDTO]
    let history: [DocHistoryEntryDTO]
    let viewingVersionId: String?
    let loadingVersionId: String?
    let restoringHistoryId: String?
    let onViewVersion: (DocVersionDTO) -> Void
    let onRestoreHistory: (DocHistoryEntryDTO) -> Void
    let onDismiss: () -> Void

    @State private var confirmRestoreEntry: DocHistoryEntryDTO?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ActivityHeading(
                        TownL10n.format("docs_versions_section", language: language, Int64(versions.count))
                    )
                    if versions.isEmpty {
                        Text(TownL10n.string("docs_versions_empty", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 16)
                    } else {
                        VStack(spacing: 8) {
                            ForEach(versions) { v in
                                TownCard(padding: 12) {
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(
                                                TownL10n.format(
                                                    "docs_version_row_title",
                                                    language: language,
                                                    Int64(v.versionNumber),
                                                    v.source.isEmpty ? TownL10n.string("docs_version_source_file", language: language) : v.source
                                                )
                                            )
                                            .font(TownTypography.rowTitle)
                                            .foregroundStyle(colors.ink)
                                            let ts = TownTimestampFormatter.formatCompact(
                                                v.createdAt,
                                                justNowLabel: TownL10n.string("common_just_now", language: language)
                                            )
                                            Text(
                                                TownL10n.format(
                                                    "docs_version_row_meta",
                                                    language: language,
                                                    WorkspaceLogic.formatByteSize(v.sizeBytes),
                                                    ts
                                                )
                                            )
                                            .font(TownTypography.meta)
                                            .monospacedDigit()
                                            .foregroundStyle(colors.inkMuted)
                                        }
                                        Spacer()
                                        if viewingVersionId == v.id {
                                            TownBadge(
                                                label: TownL10n.string("docs_version_viewing_badge", language: language),
                                                dotColor: colors.info
                                            )
                                        } else {
                                            TownCompactButton(
                                                label: TownL10n.string("docs_version_view_btn", language: language),
                                                loading: loadingVersionId == v.id
                                            ) {
                                                onViewVersion(v)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                    }

                    ActivityHeading(
                        TownL10n.format("docs_history_section", language: language, Int64(history.count))
                    )
                    if history.isEmpty {
                        Text(TownL10n.string("docs_history_empty", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 16)
                    } else {
                        VStack(spacing: 8) {
                            ForEach(history) { entry in
                                TownCard(padding: 12) {
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(
                                                TownL10n.format(
                                                    "docs_history_row_title",
                                                    language: language,
                                                    entry.persistedSeq,
                                                    entry.trigger.isEmpty ? TownL10n.string("docs_history_trigger_checkpoint", language: language) : entry.trigger
                                                )
                                            )
                                            .font(TownTypography.rowTitle)
                                            .foregroundStyle(colors.ink)
                                            if !entry.createdAt.isEmpty {
                                                Text(
                                                    TownTimestampFormatter.formatCompact(
                                                        entry.createdAt,
                                                        justNowLabel: TownL10n.string("common_just_now", language: language)
                                                    )
                                                )
                                                .font(TownTypography.meta)
                                                .monospacedDigit()
                                                .foregroundStyle(colors.inkMuted)
                                            }
                                        }
                                        Spacer()
                                        TownCompactButton(
                                            label: TownL10n.string("docs_history_restore_btn", language: language),
                                            loading: restoringHistoryId == entry.id
                                        ) {
                                            confirmRestoreEntry = entry
                                        }
                                    }
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                    }

                    Spacer(minLength: 24)
                }
                .padding(.top, 8)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("docs_versions_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("common_done", language: language), action: onDismiss)
                }
            }
        }
        .sheet(item: $confirmRestoreEntry) { entry in
            TownConfirmSheet(
                title: TownL10n.format("docs_history_restore_confirm_title", language: language, entry.persistedSeq),
                bodyText: TownL10n.string("docs_history_restore_confirm_body", language: language),
                confirmLabel: TownL10n.string("docs_history_restore_confirm_btn", language: language),
                onCancel: { confirmRestoreEntry = nil },
                onConfirm: {
                    confirmRestoreEntry = nil
                    onRestoreHistory(entry)
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Comments Sheet (List, Post, Reply, Resolve/Reopen)

struct DocumentCommentsSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let threads: [DocCommentThreadDTO]
    let busy: Bool
    let onPostThread: (String) async -> Bool
    let onReplyThread: (String, String) async -> Bool
    let onToggleResolve: (String, Bool) async -> Void
    let onDismiss: () -> Void

    @State private var draftBody: String = ""
    @State private var replyingThread: DocCommentThreadDTO?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if threads.isEmpty {
                            TownEmptyState(
                                icon: .townRooms,
                                title: TownL10n.format("docs_comments_sheet_title", language: language, 0),
                                subtitle: TownL10n.string("docs_comments_empty", language: language)
                            )
                        } else {
                            ForEach(threads) { thread in
                                commentThreadCard(thread)
                            }
                        }
                    }
                    .padding(16)
                }

                TownHairline()

                VStack(alignment: .leading, spacing: 6) {
                    if let target = replyingThread {
                        HStack {
                            Text(
                                TownL10n.format(
                                    "docs_comments_replying_to",
                                    language: language,
                                    target.comments.first?.author.displayName ?? target.id
                                )
                            )
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.info)
                            Spacer()
                            Button {
                                replyingThread = nil
                            } label: {
                                TownIcon(.townClose, size: 13, tint: colors.inkMuted)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(TownL10n.string("docs_comments_cancel_reply_a11y", language: language))
                        }
                    }

                    HStack(spacing: 8) {
                        TownLabeledTextField(
                            placeholder: TownL10n.string(
                                replyingThread == nil ? "docs_comments_new_placeholder" : "docs_comments_reply_placeholder",
                                language: language
                            ),
                            text: $draftBody,
                            autocapitalization: .sentences
                        )
                        TownCompactButton(
                            label: TownL10n.string(
                                replyingThread == nil ? "docs_comments_post_btn" : "docs_comments_reply_btn",
                                language: language
                            ),
                            primary: true,
                            loading: busy,
                            enabled: !draftBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !busy
                        ) {
                            let text = draftBody
                            let replyId = replyingThread?.id
                            Task {
                                let ok: Bool
                                if let replyId {
                                    ok = await onReplyThread(replyId, text)
                                } else {
                                    ok = await onPostThread(text)
                                }
                                if ok {
                                    draftBody = ""
                                    replyingThread = nil
                                }
                            }
                        }
                    }
                }
                .padding(12)
                .background(colors.surface)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(
                TownL10n.format("docs_comments_sheet_title", language: language, Int64(threads.count))
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("common_done", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func commentThreadCard(_ thread: DocCommentThreadDTO) -> some View {
        TownCard(padding: 12) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    TownBadge(
                        label: TownL10n.string(
                            thread.resolved ? "docs_comments_status_resolved" : "docs_comments_status_open",
                            language: language
                        ),
                        dotColor: thread.resolved ? colors.successDot : colors.info
                    )
                    Spacer()
                    Button(TownL10n.string("docs_comments_reply_btn", language: language)) {
                        replyingThread = thread
                    }
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.info)
                    .buttonStyle(.plain)

                    Button(
                        TownL10n.string(
                            thread.resolved ? "docs_comments_reopen_btn" : "docs_comments_resolve_btn",
                            language: language
                        )
                    ) {
                        Task { await onToggleResolve(thread.id, !thread.resolved) }
                    }
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                    .buttonStyle(.plain)
                }

                ForEach(thread.comments) { comment in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            Text(comment.author.displayName.isEmpty ? "User" : comment.author.displayName)
                                .font(TownTypography.meta.weight(.semibold))
                                .foregroundStyle(colors.ink)
                            Spacer()
                            if !comment.createdAt.isEmpty {
                                Text(
                                    TownTimestampFormatter.formatCompact(
                                        comment.createdAt,
                                        justNowLabel: TownL10n.string("common_just_now", language: language)
                                    )
                                )
                                .font(TownTypography.navLabel)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSubtle)
                            }
                        }
                        Text(comment.body)
                            .font(TownTypography.body)
                            .foregroundStyle(colors.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.top, 2)
                }
            }
        }
    }
}
