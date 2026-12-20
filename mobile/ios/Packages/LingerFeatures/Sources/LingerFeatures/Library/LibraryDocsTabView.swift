import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Files-first Library Documents workbench matching Scheme A Graphite Workbench & PR #1802:
/// - Full accessible filenames with generous space (up to 2 lines, middle truncation)
/// - Single modified timestamp per document row (never duplicated)
/// - Unified native `+` menu combining New Note, New Folder, Upload File, and Upload Photo
/// - Clear View selector (`My Docs` / `Shared` / `Room Docs`) with narrow/Dynamic Type dropdown fallback
/// - Session-scoped Recent Documents horizontal strip strictly filtered by visibility + version/tenant-checked thumbnails
/// - Long-press or overflow menu -> Draft Automation (strictly empty initial `name` & `instruction`)
public struct LibraryDocsTabView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @Bindable public var store: LingerAppStore

    @State private var showCreateNoteSheet: Bool = false
    @State private var showCreateFolderSheet: Bool = false
    @State private var showFileImporter: Bool = false
    @State private var showPhotoPicker: Bool = false
    @State private var selectedPhotoItem: PhotosPickerItem?

    @State private var actionSheetDoc: DocItemDTO?
    @State private var renameTargetDoc: DocItemDTO?
    @State private var deleteTargetDoc: DocItemDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: DocsController { store.docsController }
    private var availableRooms: [RoomListItemDTO] {
        store.roomsScope.rooms.filter { !$0.isArchived }
    }

    private var listing: DocTreeListing {
        ctrl.visibleListing(fallbackDocs: store.libraryFallbackDocuments)
    }

    private var recentDocs: [DocItemDTO] {
        ctrl.visibleRecentDocuments(fallbackDocs: store.libraryFallbackDocuments)
    }

    private var showRecentStrip: Bool {
        ctrl.activeView == .my && ctrl.currentTrail.isEmpty && !recentDocs.isEmpty
    }

    public var body: some View {
        VStack(spacing: 0) {
            docsControlBar
            TownHairline()

            if ctrl.activeView == .room && !availableRooms.isEmpty {
                roomPickerStrip
                TownHairline()
            }

            if !ctrl.currentTrail.isEmpty && ctrl.activeView != .room {
                DocsBreadcrumbBar(
                    trail: ctrl.currentTrail,
                    onGoRoot: { ctrl.navigateToCrumb(-1) },
                    onSelectCrumb: { ctrl.navigateToCrumb($0) },
                    onUp: { _ = ctrl.popFolder() }
                )
                TownHairline()
            }

            contentList
        }
        .background(colors.canvasFlush)
        .onAppear {
            if store.debugOpenCreateNoteOnLaunch {
                store.debugOpenCreateNoteOnLaunch = false
                showCreateNoteSheet = true
            }
        }
        .onChange(of: store.debugOpenCreateNoteOnLaunch) { _, next in
            if next {
                store.debugOpenCreateNoteOnLaunch = false
                showCreateNoteSheet = true
            }
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: false
        ) { result in
            handleFileImporterResult(result)
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $selectedPhotoItem,
            matching: .images
        )
        .onChange(of: selectedPhotoItem) { _, next in
            guard let next else { return }
            selectedPhotoItem = nil
            Task { await handleSelectedPhoto(next) }
        }
        .sheet(isPresented: $showCreateNoteSheet) {
            CreateNoteSheet(
                folderName: ctrl.currentTrail.last?.name,
                busy: ctrl.treeMutating,
                onCreate: { title, body in
                    Task {
                        if let created = await ctrl.createDocument(title: title, initialContent: body) {
                            showCreateNoteSheet = false
                            store.openDocumentReader(docId: created.id, title: created.title, fromLibraryStack: true)
                        }
                    }
                },
                onDismiss: { showCreateNoteSheet = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $showCreateFolderSheet) {
            CreateFolderSheet(
                parentName: ctrl.currentTrail.last?.name,
                onCreate: { folderName in
                    if ctrl.createFolder(name: folderName) != nil {
                        showCreateFolderSheet = false
                    }
                },
                onDismiss: { showCreateFolderSheet = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $actionSheetDoc) { doc in
            DocRowActionSheet(
                doc: doc,
                allowMutations: ctrl.activeView == .my,
                onOpen: {
                    actionSheetDoc = nil
                    store.openDocumentReader(docId: doc.id, title: doc.title, fromLibraryStack: true)
                },
                onRename: {
                    actionSheetDoc = nil
                    renameTargetDoc = doc
                },
                onDraftAutomation: {
                    actionSheetDoc = nil
                    store.presentEmptyAutomationDraftForDocument(doc)
                },
                onDelete: {
                    actionSheetDoc = nil
                    deleteTargetDoc = doc
                },
                onDismiss: { actionSheetDoc = nil }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $renameTargetDoc) { doc in
            RenameDocumentSheet(
                initialTitle: doc.title,
                busy: ctrl.treeMutating,
                onSave: { newTitle in
                    Task {
                        if await ctrl.renameDocument(docId: doc.id, newTitle: newTitle) != nil {
                            renameTargetDoc = nil
                        }
                    }
                },
                onDismiss: { renameTargetDoc = nil }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $deleteTargetDoc) { doc in
            TownConfirmSheet(
                title: TownL10n.format("docs_delete_confirm_title", language: language, doc.title),
                bodyText: TownL10n.string("docs_delete_confirm_body", language: language),
                confirmLabel: TownL10n.string("docs_delete_confirm_btn", language: language),
                destructive: true,
                loading: ctrl.treeMutating,
                onCancel: { deleteTargetDoc = nil },
                onConfirm: {
                    Task {
                        if await ctrl.deleteDocument(docId: doc.id) {
                            deleteTargetDoc = nil
                        }
                    }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    // MARK: - Top Control Bar (View Selector + Unified '+' Menu + Refresh)

    private var docsControlBar: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                if dynamicTypeSize.isAccessibilitySize {
                    viewSelectorDropdown
                } else {
                    TownSegmentedPill(
                        options: viewOptions,
                        selectedKey: ctrl.activeView.wireValue
                    ) { key in
                        if let view = DocsTreeView(rawValue: key) {
                            Task { await ctrl.selectView(view, availableRooms: availableRooms) }
                        }
                    }
                }
                Spacer(minLength: 4)
                trailingToolbarControls
            }

            HStack(spacing: 8) {
                viewSelectorDropdown
                Spacer(minLength: 4)
                trailingToolbarControls
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    private var viewOptions: [(key: String, label: String)] {
        [
            (DocsTreeView.my.wireValue, TownL10n.string("docs_view_my", language: language)),
            (DocsTreeView.shared.wireValue, TownL10n.string("docs_view_shared", language: language)),
            (DocsTreeView.room.wireValue, TownL10n.string("docs_view_room", language: language)),
        ]
    }

    private var activeViewLabel: String {
        switch ctrl.activeView {
        case .my: return TownL10n.string("docs_view_my", language: language)
        case .shared: return TownL10n.string("docs_view_shared", language: language)
        case .room: return TownL10n.string("docs_view_room", language: language)
        }
    }

    private var viewSelectorDropdown: some View {
        Menu {
            ForEach(DocsTreeView.allCases) { view in
                Button {
                    Task { await ctrl.selectView(view, availableRooms: availableRooms) }
                } label: {
                    HStack {
                        Text(labelForView(view))
                        if ctrl.activeView == view {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text(activeViewLabel)
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                TownIcon(.townChevronDown, size: 12, tint: colors.inkMuted)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .background(
                Capsule()
                    .fill(colors.muted)
                    .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
            )
            .frame(minHeight: TownSpacing.touchTarget)
        }
    }

    private func labelForView(_ view: DocsTreeView) -> String {
        switch view {
        case .my: return TownL10n.string("docs_view_my", language: language)
        case .shared: return TownL10n.string("docs_view_shared", language: language)
        case .room: return TownL10n.string("docs_view_room", language: language)
        }
    }

    @ViewBuilder
    private var trailingToolbarControls: some View {
        HStack(spacing: 2) {
            if ctrl.activeView == .my {
                Menu {
                    Button {
                        showCreateNoteSheet = true
                    } label: {
                        Label(
                            TownL10n.string("docs_new_doc_btn", language: language),
                            systemImage: "doc.badge.plus"
                        )
                    }
                    Button {
                        showCreateFolderSheet = true
                    } label: {
                        Label(
                            TownL10n.string("ios_w7_docs_new_folder_btn", language: language),
                            systemImage: "folder.badge.plus"
                        )
                    }
                    Divider()
                    Button {
                        showFileImporter = true
                    } label: {
                        Label(
                            TownL10n.string("docs_upload_btn", language: language),
                            systemImage: "arrow.up.doc"
                        )
                    }
                    Button {
                        showPhotoPicker = true
                    } label: {
                        Label(
                            TownL10n.string("ios_w7_docs_upload_photo_btn", language: language),
                            systemImage: "photo.on.rectangle"
                        )
                    }
                } label: {
                    HStack(spacing: 5) {
                        if ctrl.uploading {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(colors.onPrimary)
                        } else {
                            TownIcon(.townPlus, size: 15, tint: colors.onPrimary)
                        }
                        if !dynamicTypeSize.isAccessibilitySize {
                            Text(
                                TownL10n.string(
                                    ctrl.uploading ? "docs_uploading_label" : "docs_new_doc_btn",
                                    language: language
                                )
                            )
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.onPrimary)
                            .lineLimit(1)
                        }
                    }
                    .padding(.horizontal, 11)
                    .frame(minHeight: 34)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.ink)
                    )
                    .frame(minHeight: TownSpacing.touchTarget)
                }
                .disabled(ctrl.uploading || ctrl.treeMutating)
                .accessibilityLabel(TownL10n.string("graphite_file_actions", language: language))
            }

            TownCompactIconButton(
                icon: .townRefresh,
                accessibilityLabel: TownL10n.string("docs_refresh_a11y", language: language)
            ) {
                Task { await ctrl.loadTree(force: true) }
            }
        }
    }

    private var roomPickerStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(availableRooms) { room in
                    TownFilterChip(
                        label: room.name.isEmpty ? room.id : room.name,
                        selected: room.id == ctrl.selectedRoomId
                    ) {
                        Task { await ctrl.selectRoom(room.id) }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    // MARK: - Main Listing + Session-Scoped Recent Documents Strip

    private var contentList: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let err = ctrl.treeError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true) {
                        ctrl.treeError = nil
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                }

                if store.isEffectivelyOffline && !listing.isEmpty {
                    TownNoticeBanner(
                        message: TownL10n.string("docs_cached_fallback_banner", language: language),
                        isWarning: true
                    )
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                }

                if showRecentStrip {
                    recentDocumentsStrip
                        .padding(.top, 10)
                        .padding(.bottom, 6)
                    TownHairline()
                }

                if ctrl.treeLoading && listing.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text(TownL10n.string("docs_loading", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                } else if listing.isEmpty {
                    emptyStateView
                } else {
                    if !listing.folders.isEmpty {
                        ForEach(listing.folders) { folder in
                            DocFolderRowView(folder: folder) {
                                ctrl.enterFolder(folder)
                            }
                            TownHairline(startInset: 66)
                        }
                    }

                    ForEach(Array(listing.documents.enumerated()), id: \.element.id) { idx, doc in
                        DocFileRowView(
                            doc: doc,
                            onTap: {
                                store.openDocumentReader(docId: doc.id, title: doc.title, fromLibraryStack: true)
                            },
                            onMore: {
                                actionSheetDoc = doc
                            }
                        )
                        .contextMenu {
                            Button {
                                store.openDocumentReader(docId: doc.id, title: doc.title, fromLibraryStack: true)
                            } label: {
                                Label(TownL10n.string("docs_row_action_open", language: language), systemImage: "doc.text")
                            }
                            if ctrl.activeView == .my {
                                Button {
                                    renameTargetDoc = doc
                                } label: {
                                    Label(TownL10n.string("docs_row_action_rename", language: language), systemImage: "pencil")
                                }
                            }
                            Button {
                                store.presentEmptyAutomationDraftForDocument(doc)
                            } label: {
                                Label(
                                    TownL10n.string("ios_w7_docs_draft_automation_action", language: language),
                                    systemImage: "bolt"
                                )
                            }
                            if ctrl.activeView == .my {
                                Divider()
                                Button(role: .destructive) {
                                    deleteTargetDoc = doc
                                } label: {
                                    Label(TownL10n.string("docs_row_action_delete", language: language), systemImage: "trash")
                                }
                            }
                        }

                        if idx < listing.documents.count - 1 {
                            TownHairline(startInset: 66)
                        }
                    }
                }

                Spacer(minLength: 28)
            }
        }
        .refreshable {
            await ctrl.loadTree(force: true)
        }
    }

    private var recentDocumentsStrip: some View {
        VStack(alignment: .leading, spacing: 6) {
            ActivityHeading(
                TownL10n.string("graphite_recent", language: language),
                count: recentDocs.count
            )

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(recentDocs) { doc in
                        let verifiedThumb = RecentDocumentsPolicy.verifiedThumbnail(
                            for: doc,
                            in: ctrl.recentImages
                        )
                        RecentDocumentCardView(
                            doc: doc,
                            verifiedImage: verifiedThumb,
                            onOpen: {
                                store.openDocumentReader(docId: doc.id, title: doc.title, fromLibraryStack: true)
                            }
                        )
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 6)
            }
        }
    }

    @ViewBuilder
    private var emptyStateView: some View {
        let subtitle: String = {
            if !ctrl.currentTrail.isEmpty {
                return TownL10n.string("docs_empty_folder_body", language: language)
            }
            switch ctrl.activeView {
            case .my:
                return TownL10n.string("docs_empty_my_body", language: language)
            case .shared:
                return TownL10n.string("docs_empty_shared_body", language: language)
            case .room:
                return availableRooms.isEmpty
                    ? TownL10n.string("docs_empty_no_rooms", language: language)
                    : TownL10n.string("docs_empty_room_body", language: language)
            }
        }()

        TownEmptyState(
            icon: .townLibrary,
            title: TownL10n.string("docs_empty_title", language: language),
            subtitle: subtitle,
            actionLabel: ctrl.activeView == .my ? TownL10n.string("docs_new_doc_btn", language: language) : nil,
            onAction: ctrl.activeView == .my ? { showCreateNoteSheet = true } : nil
        )
        .padding(.top, 24)
    }

    // MARK: - Upload Handlers

    private func handleFileImporterResult(_ result: Result<[URL], any Error>) {
        guard case .success(let urls) = result, let url = urls.first else {
            return
        }
        Task {
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            do {
                let data = try Data(contentsOf: url)
                let filename = url.lastPathComponent
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                if let uploaded = await ctrl.uploadFileData(data: data, filename: filename, mediaType: mime) {
                    store.openDocumentReader(docId: uploaded.id, title: uploaded.title, fromLibraryStack: true)
                }
            } catch {
                store.showToast(TownL10n.string("docs_err_upload_read", language: language), isError: true)
            }
        }
    }

    private func handleSelectedPhoto(_ item: PhotosPickerItem) async {
        do {
            guard let data = try await item.loadTransferable(type: Data.self), !data.isEmpty else {
                store.showToast(TownL10n.string("docs_err_upload_read", language: language), isError: true)
                return
            }
            let mime = item.supportedContentTypes.first?.preferredMIMEType ?? "image/jpeg"
            let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
            let filename = "photo-\(Int(Date().timeIntervalSince1970)).\(ext)"
            if let uploaded = await ctrl.uploadFileData(data: data, filename: filename, mediaType: mime) {
                store.openDocumentReader(docId: uploaded.id, title: uploaded.title, fromLibraryStack: true)
            }
        } catch {
            store.showToast(TownL10n.string("docs_err_upload_read", language: language), isError: true)
        }
    }
}

// MARK: - Breadcrumbs Bar

struct DocsBreadcrumbBar: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let trail: [DocFolderCrumb]
    let onGoRoot: () -> Void
    let onSelectCrumb: (Int) -> Void
    let onUp: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("docs_up_folder_a11y", language: language),
                iconSize: 16,
                action: onUp
            )

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    Button(action: onGoRoot) {
                        Text(TownL10n.string("docs_root_crumb", language: language))
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)

                    ForEach(Array(trail.enumerated()), id: \.element.id) { idx, crumb in
                        TownIcon(.townChevronRight, size: 11, tint: colors.inkSubtle)
                        let isLast = idx == trail.count - 1
                        Button {
                            onSelectCrumb(idx)
                        } label: {
                            Text(crumb.name)
                                .font(TownTypography.badge.weight(isLast ? .semibold : .medium))
                                .foregroundStyle(isLast ? colors.ink : colors.inkMuted)
                                .lineLimit(1)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.trailing, 12)
            }
        }
        .padding(.leading, 4)
        .frame(minHeight: 40)
    }
}

// MARK: - Recent Document Card (Strict Thumbnail Version Verification + Instant Icon Fallback)

struct RecentDocumentCardView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let doc: DocItemDTO
    let verifiedImage: RecentDocumentImage?
    let onOpen: () -> Void

    var body: some View {
        let isPdf = DocContentClassifier.isPdf(filename: doc.title, format: doc.format)
        let formatBadge = docFormatBadge(doc: doc, isPdf: isPdf, language: language)
        let modifiedLabel = TownTimestampFormatter.formatCompact(
            doc.updatedAt.isEmpty ? doc.createdAt : doc.updatedAt,
            justNowLabel: TownL10n.string("common_just_now", language: language)
        )

        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .topTrailing) {
                    previewSurface(isPdf: isPdf)
                        .frame(width: 164, height: 88)
                        .clipShape(RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )

                    Text(formatBadge)
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2.5)
                        .background(
                            Capsule()
                                .fill(colors.surface.opacity(0.92))
                                .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.5))
                        )
                        .padding(6)
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(doc.title.isEmpty ? doc.id : doc.title)
                        .font(TownTypography.meta.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .multilineTextAlignment(.leading)
                        .frame(minHeight: 32, alignment: .topLeading)

                    if !modifiedLabel.isEmpty {
                        Text(modifiedLabel)
                            .font(TownTypography.navLabel)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 2)
            }
            .padding(8)
            .frame(width: 180, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func previewSurface(isPdf: Bool) -> some View {
        if let verifiedImage, let uiImg = UIImage(contentsOfFile: verifiedImage.localPath) {
            Image(uiImage: uiImg)
                .resizable()
                .scaledToFill()
        } else {
            ZStack {
                colors.muted
                DocTypeMarkView(kind: doc.mediaKind, isPdf: isPdf, size: 38)
            }
        }
    }
}

// MARK: - Folder & File Rows (Full Accessible Filenames + Single Modified Timestamp)

struct DocFolderRowView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let folder: DocTreeNodeDTO
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 12) {
                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                    .fill(colors.muted)
                    .frame(width: 40, height: 40)
                    .overlay(TownIcon(.townFolder, size: 20, tint: colors.inkSecondary))

                VStack(alignment: .leading, spacing: 2) {
                    Text(folder.name.isEmpty ? folder.id : folder.name)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                        .truncationMode(.middle)
                    Text(TownL10n.string("workspace_files_folder_kind", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }

                Spacer(minLength: 8)
                TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .frame(minHeight: 60)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(TownL10n.format("docs_folder_a11y", language: language, folder.name))
    }
}

struct DocFileRowView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let doc: DocItemDTO
    let onTap: () -> Void
    let onMore: () -> Void

    var body: some View {
        let isPdf = DocContentClassifier.isPdf(filename: doc.title, format: doc.format)
        let formatLabel = docFormatBadge(doc: doc, isPdf: isPdf, language: language)
        // Strict PR #1802 rule: display modified time ONCE per document row.
        let modifiedOnce = TownTimestampFormatter.formatCompact(
            doc.updatedAt.isEmpty ? doc.createdAt : doc.updatedAt,
            justNowLabel: TownL10n.string("common_just_now", language: language)
        )

        HStack(spacing: 12) {
            Button(action: onTap) {
                HStack(spacing: 12) {
                    DocTypeMarkView(kind: doc.mediaKind, isPdf: isPdf, size: 40)

                    VStack(alignment: .leading, spacing: 4) {
                        Text(doc.title.isEmpty ? doc.id : doc.title)
                            .font(TownTypography.rowTitle)
                            .foregroundStyle(colors.ink)
                            .lineLimit(2)
                            .truncationMode(.middle)
                            .multilineTextAlignment(.leading)

                        HStack(spacing: 8) {
                            Text(formatLabel)
                                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                .foregroundStyle(colors.inkSecondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.badge, style: .continuous)
                                        .fill(colors.muted)
                                )
                            if !modifiedOnce.isEmpty {
                                Text(modifiedOnce)
                                    .font(TownTypography.meta)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                                    .lineLimit(1)
                            }
                        }
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            TownCompactIconButton(
                icon: .townMoreHoriz,
                accessibilityLabel: TownL10n.format("docs_row_actions_a11y", language: language, doc.title),
                tint: colors.inkMuted,
                iconSize: 18,
                action: onMore
            )
        }
        .padding(.leading, 16)
        .padding(.trailing, 6)
        .padding(.vertical, 10)
        .frame(minHeight: 62)
    }
}

struct DocTypeMarkView: View {
    @Environment(\.townColors) private var colors

    let kind: DocMediaKind
    let isPdf: Bool
    let size: CGFloat

    var body: some View {
        let icon: TownIconName = {
            if isPdf { return .townLibrary }
            switch kind {
            case .markdown: return .townCompose
            case .code: return .townTerminal
            case .image: return .townImage
            case .html: return .townGlobe
            case .binary: return .townLibrary
            }
        }()
        let tint: Color = {
            if isPdf { return colors.danger }
            switch kind {
            case .markdown: return colors.info
            case .code: return colors.ok
            case .image: return colors.warn
            case .html: return colors.info
            case .binary: return colors.inkSecondary
            }
        }()
        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
            .fill(tint.opacity(colors.isDark ? 0.18 : 0.11))
            .frame(width: size, height: size)
            .overlay(TownIcon(icon, size: size * 0.48, tint: tint))
    }
}

func docFormatBadge(doc: DocItemDTO, isPdf: Bool, language: AppLanguagePreference) -> String {
    if isPdf { return TownL10n.string("ios_w7_docs_pdf_badge", language: language) }
    let ext = DocContentClassifier.extractExtension(doc.title)
    if !ext.isEmpty { return ext.uppercased() }
    let fmt = doc.format.trimmingCharacters(in: .whitespacesAndNewlines)
    return fmt.isEmpty ? "DOC" : fmt.uppercased()
}

// MARK: - Create Note, Create Folder, Rename & Action Sheets

struct CreateNoteSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let folderName: String?
    let busy: Bool
    let onCreate: (String, String) -> Void
    let onDismiss: () -> Void

    @State private var title: String = ""
    @State private var notes: String = ""

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let folderName, !folderName.isEmpty {
                        TownNoticeBanner(
                            message: TownL10n.format("docs_create_in_folder", language: language, folderName)
                        )
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("docs_title_label", language: language),
                        placeholder: TownL10n.string("docs_create_placeholder", language: language),
                        text: $title,
                        autocapitalization: .sentences
                    )

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("docs_create_body_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)

                        ZStack(alignment: .topLeading) {
                            TextEditor(text: $notes)
                                .font(TownTypography.body)
                                .foregroundStyle(colors.ink)
                                .scrollContentBackground(.hidden)
                                .frame(minHeight: 150)
                                .padding(8)
                            if notes.isEmpty {
                                Text(TownL10n.string("docs_create_body_placeholder", language: language))
                                    .font(TownTypography.body)
                                    .foregroundStyle(colors.inkSubtle)
                                    .padding(.horizontal, 13)
                                    .padding(.vertical, 16)
                                    .allowsHitTesting(false)
                            }
                        }
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                .fill(colors.muted)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                    }

                    TownPrimaryButton(
                        label: TownL10n.string("docs_create_submit", language: language),
                        loading: busy,
                        enabled: !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        onCreate(title, notes)
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("docs_create_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("common_cancel", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

struct CreateFolderSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let parentName: String?
    let onCreate: (String) -> Void
    let onDismiss: () -> Void

    @State private var name: String = ""

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                if let parentName, !parentName.isEmpty {
                    TownNoticeBanner(
                        message: TownL10n.format("docs_create_in_folder", language: language, parentName)
                    )
                }

                TownLabeledTextField(
                    label: TownL10n.string("ios_w7_docs_new_folder_title", language: language),
                    placeholder: TownL10n.string("ios_w7_docs_new_folder_placeholder", language: language),
                    text: $name,
                    autocapitalization: .sentences
                ) {
                    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty { onCreate(trimmed) }
                }

                TownPrimaryButton(
                    label: TownL10n.string("docs_create_submit", language: language),
                    enabled: !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    onCreate(name)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("ios_w7_docs_new_folder_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("common_cancel", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.height(270)])
        .presentationDragIndicator(.visible)
    }
}

struct RenameDocumentSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let initialTitle: String
    let busy: Bool
    let onSave: (String) -> Void
    let onDismiss: () -> Void

    @State private var title: String

    init(initialTitle: String, busy: Bool, onSave: @escaping (String) -> Void, onDismiss: @escaping () -> Void) {
        self.initialTitle = initialTitle
        self.busy = busy
        self.onSave = onSave
        self.onDismiss = onDismiss
        self._title = State(initialValue: initialTitle)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                TownLabeledTextField(
                    label: TownL10n.string("docs_title_label", language: language),
                    placeholder: TownL10n.string("docs_rename_placeholder", language: language),
                    text: $title,
                    autocapitalization: .sentences
                ) {
                    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty { onSave(trimmed) }
                }

                TownPrimaryButton(
                    label: TownL10n.string("docs_rename_submit", language: language),
                    loading: busy,
                    enabled: !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    onSave(title)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("docs_rename_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("common_cancel", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.height(260)])
        .presentationDragIndicator(.visible)
    }
}

struct DocRowActionSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let doc: DocItemDTO
    let allowMutations: Bool
    let onOpen: () -> Void
    let onRename: () -> Void
    let onDraftAutomation: () -> Void
    let onDelete: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(doc.title.isEmpty ? doc.id : doc.title)
                .font(TownTypography.subScreenTitle)
                .foregroundStyle(colors.ink)
                .lineLimit(2)
                .truncationMode(.middle)
                .padding(.horizontal, 12)
                .padding(.bottom, 4)

            TownSheetActionRow(
                icon: .townLibrary,
                label: TownL10n.string("docs_row_action_open", language: language),
                showChevron: false,
                action: onOpen
            )
            if allowMutations {
                TownSheetActionRow(
                    icon: .townCompose,
                    label: TownL10n.string("docs_row_action_rename", language: language),
                    showChevron: false,
                    action: onRename
                )
            }
            TownSheetActionRow(
                icon: .townFlash,
                label: TownL10n.string("ios_w7_docs_draft_automation_action", language: language),
                subtitle: TownL10n.string("graphite_routine_explain", language: language),
                showChevron: false,
                action: onDraftAutomation
            )
            if allowMutations {
                TownSheetActionRow(
                    icon: .townTrash,
                    label: TownL10n.string("docs_row_action_delete", language: language),
                    destructive: true,
                    showChevron: false,
                    action: onDelete
                )
            }
        }
        .padding(16)
        .background(colors.surface)
        .presentationDetents([.height(allowMutations ? 340 : 230)])
        .presentationDragIndicator(.visible)
    }
}
