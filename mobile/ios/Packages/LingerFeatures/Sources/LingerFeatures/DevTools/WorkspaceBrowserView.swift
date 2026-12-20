import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

/// Read-only Desktop Companion Workspace Explorer matching Android `WorkspaceScreen.kt`,
/// `WorkspaceFilesView.kt`, and `WorkspaceGitView.kt`:
/// - Workspace selector strip with Git branch + dirty indicator
/// - `Files` tab: collapsible search, breadcrumb bar, `..` up row, restricted-file lock badge,
///   read-only File Reader (Markdown preview/source + line-numbered obsidian code plate + line filter + wrap + copy)
/// - `Git` tab: branch summary card, `Changes` (Unstaged/Staged with M/A/D/?/R + `+/-` counts),
///   `Commits` (tap SHA to copy), and obsidian Unified Diff Viewer (`diffAdd`/`diffDel`/`diffHunk`)
/// - Clear Offline / Not Connected / Companion Required empty states with safe return path
public struct WorkspaceBrowserView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let initialCwd: String?

    @State private var searchOpen: Bool = false

    public init(store: LingerAppStore, initialCwd: String? = nil) {
        self.store = store
        self.initialCwd = initialCwd
    }

    private var ctrl: WorkspaceController { store.workspaceController }

    public var body: some View {
        VStack(spacing: 0) {
            if ctrl.activeFilePath != nil {
                WorkspaceFileReaderView(store: store)
            } else if ctrl.activeDiffOpen {
                WorkspaceDiffViewerView(store: store)
            } else {
                workspaceRootBody
            }
        }
        .background(colors.canvasFlush.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: "\(store.activeHostProfile?.id ?? "")-\(initialCwd ?? "")") {
            await ctrl.loadWorkspaces(initialCwd: initialCwd)
        }
    }

    private var workspaceRootBody: some View {
        VStack(spacing: 0) {
            rootTopBar
            TownHairline()

            if ctrl.accessState != .ready {
                accessStateEmptyBody
            } else if ctrl.loadingWorkspaces && !ctrl.workspacesLoaded {
                VStack(spacing: 10) {
                    ProgressView()
                    Text(TownL10n.string("workspace_loading", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if ctrl.workspaces.isEmpty {
                ScrollView {
                    TownEmptyState(
                        icon: .townFolder,
                        title: TownL10n.string("workspace_empty_none_title", language: language),
                        subtitle: TownL10n.string("workspace_empty_none_body", language: language),
                        actionLabel: TownL10n.string("common_retry", language: language)
                    ) {
                        Task { await ctrl.loadWorkspaces(initialCwd: initialCwd) }
                    }
                    .padding(.top, 28)
                }
            } else {
                workspaceSelectorStrip
                TownHairline()

                TownUnderlineTabs(
                    items: [
                        TownUnderlineTabItem(
                            id: WorkspaceSegment.files.rawValue,
                            label: TownL10n.string("workspace_tab_files", language: language)
                        ),
                        TownUnderlineTabItem(
                            id: WorkspaceSegment.git.rawValue,
                            label: TownL10n.string("workspace_tab_git", language: language),
                            count: (ctrl.activeWorkspace?.dirtyCount ?? 0) > 0 ? ctrl.activeWorkspace?.dirtyCount : nil
                        ),
                    ],
                    selectedId: ctrl.segment.rawValue
                ) { next in
                    if let seg = WorkspaceSegment(rawValue: next) {
                        ctrl.segment = seg
                        if seg == .git && ctrl.gitData == nil {
                            Task { await ctrl.refreshGit() }
                        }
                    }
                }

                if ctrl.segment == .files {
                    filesSection
                } else {
                    gitSection
                }
            }
        }
    }

    // MARK: - Top Bar & Workspace Selector

    private var rootTopBar: some View {
        HStack(spacing: 4) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("common_back", language: language)
            ) {
                Task {
                    if !(await ctrl.handleBackPress()) {
                        store.popMoreNavigation()
                    }
                }
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(TownL10n.string("workspace_title", language: language))
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                    if ctrl.demoMode {
                        TownBadge(label: TownL10n.string("workspace_demo_badge", language: language))
                    }
                }
                if let ws = ctrl.activeWorkspace, !ws.displayPath.isEmpty {
                    Text(ws.displayPath)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            Spacer(minLength: 4)

            if ctrl.accessState == .ready && ctrl.segment == .files && !ctrl.workspaces.isEmpty {
                TownCompactIconButton(
                    icon: searchOpen ? .townClose : .townSearch,
                    accessibilityLabel: TownL10n.string("workspace_files_search_a11y", language: language)
                ) {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        searchOpen.toggle()
                        if !searchOpen {
                            Task { await ctrl.setTreeQuery("") }
                        }
                    }
                }
            }

            TownCompactIconButton(
                icon: .townRefresh,
                accessibilityLabel: TownL10n.string("workspace_refresh_a11y", language: language)
            ) {
                Task {
                    if ctrl.workspaces.isEmpty {
                        await ctrl.loadWorkspaces(initialCwd: initialCwd)
                    } else if ctrl.segment == .files {
                        await ctrl.refreshTree()
                    } else {
                        await ctrl.refreshGit()
                    }
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
    }

    private var workspaceSelectorStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(ctrl.workspaces) { ws in
                    let label = ws.branch.isEmpty ? ws.name : "\(ws.name) · \(ws.branch)"
                    TownFilterChip(
                        label: label,
                        selected: ws.id == ctrl.selectedWorkspaceId,
                        dotColor: ws.dirtyCount > 0 ? colors.warn : (ws.isGit ? colors.successDot : nil),
                        count: ws.dirtyCount > 0 ? ws.dirtyCount : nil
                    ) {
                        Task { await ctrl.selectWorkspace(ws.id) }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    // MARK: - Files Browser

    private var filesSection: some View {
        VStack(spacing: 0) {
            if searchOpen {
                TownLabeledTextField(
                    placeholder: TownL10n.string("workspace_files_search_placeholder", language: language),
                    text: Binding(
                        get: { ctrl.treeQuery },
                        set: { next in Task { await ctrl.setTreeQuery(next) } }
                    ),
                    leadingIcon: .townSearch
                )
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                TownHairline()
            }

            let rootName = ctrl.activeWorkspace?.rootName.isEmpty == false
                ? ctrl.activeWorkspace!.rootName
                : (ctrl.activeWorkspace?.name ?? "root")
            let crumbs = WorkspaceLogic.buildBreadcrumbs(rootLabel: rootName, currentPath: ctrl.treePath)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(Array(crumbs.enumerated()), id: \.element.id) { idx, crumb in
                        if idx > 0 {
                            TownIcon(.townChevronRight, size: 11, tint: colors.inkSubtle)
                        }
                        let isLast = idx == crumbs.count - 1
                        Button {
                            Task { await ctrl.navigateToBreadcrumb(crumb.path) }
                        } label: {
                            Text(crumb.label)
                                .font(TownTypography.badge.weight(isLast ? .semibold : .medium))
                                .foregroundStyle(isLast ? colors.ink : colors.inkMuted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
            }
            TownHairline()

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let restricted = ctrl.restrictedNoticeName, !restricted.isEmpty {
                        TownNoticeBanner(
                            message: TownL10n.format("workspace_files_restricted_notice", language: language, restricted),
                            isWarning: true
                        ) {
                            ctrl.restrictedNoticeName = nil
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 10)
                    }

                    if let err = ctrl.treeError, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true) {
                            ctrl.treeError = nil
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 10)
                    }

                    if let data = ctrl.treeData, data.truncated {
                        TownNoticeBanner(
                            message: TownL10n.format("workspace_files_truncated_banner", language: language, Int64(data.entries.count)),
                            isWarning: true
                        )
                        .padding(.horizontal, 16)
                        .padding(.top, 10)
                    }

                    if !ctrl.treePath.isEmpty {
                        Button {
                            Task { await ctrl.navigateUp() }
                        } label: {
                            HStack(spacing: 12) {
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .fill(colors.muted)
                                    .frame(width: 36, height: 36)
                                    .overlay(TownIcon(.townBack, size: 16, tint: colors.inkSecondary))
                                Text("..")
                                    .font(TownTypography.rowTitle)
                                    .foregroundStyle(colors.ink)
                                Text(TownL10n.string("workspace_files_up_dir", language: language))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                                Spacer()
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        TownHairline(startInset: 64)
                    }

                    if ctrl.treeLoading && ctrl.treeData == nil {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text(TownL10n.string("workspace_files_loading", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                    } else if let entries = ctrl.treeData?.entries, !entries.isEmpty {
                        ForEach(Array(entries.enumerated()), id: \.element.id) { idx, entry in
                            workspaceEntryRow(entry)
                            if idx < entries.count - 1 {
                                TownHairline(startInset: 64)
                            }
                        }
                    } else {
                        TownEmptyState(
                            icon: .townFolder,
                            title: TownL10n.string("workspace_files_empty_title", language: language),
                            subtitle: TownL10n.string("workspace_files_empty_body", language: language)
                        )
                        .padding(.top, 24)
                    }

                    Spacer(minLength: 28)
                }
            }
            .refreshable {
                await ctrl.refreshTree()
            }
        }
    }

    private func workspaceEntryRow(_ entry: WorkspaceTreeEntryDTO) -> some View {
        Button {
            Task { await ctrl.onEntryClicked(entry) }
        } label: {
            HStack(spacing: 12) {
                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                    .fill(entry.restricted ? colors.warnSoft : colors.muted)
                    .frame(width: 36, height: 36)
                    .overlay(
                        TownIcon(
                            entry.restricted ? .townLock : (entry.isDir ? .townFolder : .townLibrary),
                            size: 17,
                            tint: entry.restricted ? colors.warnText : colors.inkSecondary
                        )
                    )

                VStack(alignment: .leading, spacing: 3) {
                    Text(entry.name)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(entry.restricted ? colors.inkMuted : colors.ink)
                        .lineLimit(2)
                        .truncationMode(.middle)

                    HStack(spacing: 6) {
                        if entry.isDir {
                            Text(TownL10n.string("workspace_files_folder_kind", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            let ext = WorkspaceLogic.fileKindLabel(entry)
                            if !ext.isEmpty {
                                Text(ext)
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            if entry.sizeBytes > 0 {
                                Text(WorkspaceLogic.formatByteSize(entry.sizeBytes))
                                    .font(TownTypography.meta)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }
                    }
                }

                Spacer(minLength: 6)

                if entry.restricted {
                    TownBadge(
                        label: TownL10n.string("workspace_files_restricted_badge", language: language),
                        dotColor: colors.warn,
                        background: colors.warnSoft,
                        foreground: colors.warnText
                    )
                } else {
                    TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Git Section (Changes & Commits)

    private var gitSection: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let err = ctrl.gitError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true) {
                        ctrl.gitError = nil
                    }
                }

                if ctrl.gitLoading && ctrl.gitData == nil {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text(TownL10n.string("workspace_git_loading", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                } else if let git = ctrl.gitData, !git.isGit {
                    TownEmptyState(
                        icon: .townFolder,
                        title: TownL10n.string("workspace_git_not_repo_title", language: language),
                        subtitle: TownL10n.string("workspace_git_not_repo_body", language: language),
                        actionLabel: TownL10n.string("workspace_git_browse_files_cta", language: language)
                    ) {
                        ctrl.segment = .files
                    }
                    .padding(.top, 20)
                } else if let git = ctrl.gitData {
                    gitSummaryCard(git)

                    HStack {
                        TownSegmentedPill(
                            options: [
                                (WorkspaceGitSubTab.changes.rawValue, TownL10n.string("workspace_git_subtab_changes", language: language)),
                                (WorkspaceGitSubTab.commits.rawValue, TownL10n.string("workspace_git_subtab_commits", language: language)),
                            ],
                            selectedKey: ctrl.gitSubTab.rawValue
                        ) { raw in
                            if let tab = WorkspaceGitSubTab(rawValue: raw) {
                                ctrl.gitSubTab = tab
                            }
                        }
                        Spacer()
                    }

                    if ctrl.gitSubTab == .changes {
                        gitChangesBody(git)
                    } else {
                        gitCommitsBody(git)
                    }
                }

                Spacer(minLength: 28)
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
        }
        .refreshable {
            await ctrl.refreshGit()
        }
    }

    private func gitSummaryCard(_ git: WorkspaceGitResponseDTO) -> some View {
        TownCard(padding: 13) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Text(git.branch.isEmpty ? TownL10n.string("workspace_git_detached", language: language) : git.branch)
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                    if !git.headSha.isEmpty {
                        TownBadge(label: String(git.headSha.prefix(7)))
                    }
                    Spacer()
                    if git.dirtyCount > 0 {
                        TownBadge(
                            label: TownL10n.format("workspace_git_dirty_count", language: language, Int64(git.dirtyCount)),
                            dotColor: colors.warn,
                            background: colors.warnSoft,
                            foreground: colors.warnText
                        )
                    } else {
                        TownBadge(
                            label: TownL10n.string("workspace_git_clean", language: language),
                            dotColor: colors.successDot,
                            background: colors.successSoft,
                            foreground: colors.successText
                        )
                    }
                }

                if !git.headSubject.isEmpty {
                    Text(git.headSubject)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(2)
                }

                HStack(spacing: 8) {
                    if git.ahead > 0 {
                        TownBadge(label: TownL10n.format("workspace_git_ahead", language: language, Int64(git.ahead)))
                    }
                    if git.behind > 0 {
                        TownBadge(label: TownL10n.format("workspace_git_behind", language: language, Int64(git.behind)))
                    }
                    Spacer()
                    if git.dirtyCount > 0 {
                        TownCompactButton(
                            label: TownL10n.string("workspace_git_view_full_diff", language: language),
                            primary: true
                        ) {
                            Task { await ctrl.openDiff(diffPath: "", staged: ctrl.gitStaged) }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func gitChangesBody(_ git: WorkspaceGitResponseDTO) -> some View {
        let unstagedFiles = WorkspaceLogic.filterGitFilesByStage(git.files, staged: false)
        let stagedFiles = WorkspaceLogic.filterGitFilesByStage(git.files, staged: true)
        let visibleFiles = ctrl.gitStaged ? stagedFiles : unstagedFiles

        HStack(spacing: 8) {
            TownFilterChip(
                label: TownL10n.format("workspace_git_mode_unstaged_count", language: language, Int64(unstagedFiles.count)),
                selected: !ctrl.gitStaged
            ) {
                Task { await ctrl.setGitStaged(false) }
            }
            TownFilterChip(
                label: TownL10n.format("workspace_git_mode_staged_count", language: language, Int64(stagedFiles.count)),
                selected: ctrl.gitStaged
            ) {
                Task { await ctrl.setGitStaged(true) }
            }
        }

        if git.files.isEmpty {
            TownEmptyState(
                icon: .townCheck,
                title: TownL10n.string("workspace_git_clean_title", language: language),
                subtitle: TownL10n.string("workspace_git_clean_body", language: language)
            )
        } else if visibleFiles.isEmpty {
            TownEmptyState(
                icon: .townCheck,
                title: TownL10n.string(ctrl.gitStaged ? "workspace_git_no_staged_title" : "workspace_git_no_unstaged_title", language: language),
                subtitle: TownL10n.string(ctrl.gitStaged ? "workspace_git_no_staged_body" : "workspace_git_no_unstaged_body", language: language),
                actionLabel: TownL10n.string(ctrl.gitStaged ? "workspace_git_switch_unstaged_cta" : "workspace_git_switch_staged_cta", language: language)
            ) {
                Task { await ctrl.setGitStaged(!ctrl.gitStaged) }
            }
        } else {
            VStack(spacing: 8) {
                ForEach(visibleFiles) { file in
                    let cls = WorkspaceLogic.classifyGitFile(file)
                    let badgeTint: Color = {
                        switch cls.tone {
                        case .success: return colors.ok
                        case .danger: return colors.danger
                        case .warning: return colors.warn
                        case .info, .brand: return colors.info
                        }
                    }()
                    Button {
                        Task { await ctrl.openDiff(diffPath: file.path, staged: ctrl.gitStaged) }
                    } label: {
                        TownCard(padding: 12) {
                            HStack(spacing: 10) {
                                Text(cls.badge)
                                    .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(badgeTint)
                                    .frame(width: 24, height: 24)
                                    .background(
                                        RoundedRectangle(cornerRadius: TownRadius.badge + 2, style: .continuous)
                                            .fill(badgeTint.opacity(0.14))
                                    )

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(file.path)
                                        .font(TownTypography.code)
                                        .foregroundStyle(colors.ink)
                                        .lineLimit(2)
                                        .truncationMode(.middle)
                                    if !file.origPath.isEmpty && file.origPath != file.path {
                                        Text(TownL10n.format("workspace_git_renamed_from", language: language, file.origPath))
                                            .font(TownTypography.navLabel)
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                }

                                Spacer(minLength: 6)

                                HStack(spacing: 4) {
                                    if let add = file.additions, add > 0 {
                                        Text("+\(add)")
                                            .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                            .foregroundStyle(colors.ok)
                                    }
                                    if let del = file.deletions, del > 0 {
                                        Text("-\(del)")
                                            .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                            .foregroundStyle(colors.danger)
                                    }
                                }
                                TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(TownL10n.format("workspace_git_open_diff_a11y", language: language, file.path))
                }
            }
        }
    }

    @ViewBuilder
    private func gitCommitsBody(_ git: WorkspaceGitResponseDTO) -> some View {
        if git.commits.isEmpty {
            TownEmptyState(
                icon: .townHistory,
                title: TownL10n.string("workspace_commits_empty_title", language: language),
                subtitle: TownL10n.string("workspace_commits_empty_body", language: language)
            )
        } else {
            VStack(spacing: 8) {
                ForEach(git.commits) { commit in
                    Button {
                        UIPasteboard.general.string = commit.sha.isEmpty ? commit.shortSha : commit.sha
                        store.showToast(TownL10n.string("common_copied", language: language))
                    } label: {
                        TownCard(padding: 12) {
                            VStack(alignment: .leading, spacing: 5) {
                                HStack(spacing: 8) {
                                    TownBadge(label: commit.shortSha.isEmpty ? String(commit.sha.prefix(7)) : commit.shortSha)
                                    Text(commit.author)
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)
                                        .lineLimit(1)
                                    Spacer()
                                    if !commit.committedAt.isEmpty {
                                        Text(
                                            TownTimestampFormatter.formatCompact(
                                                commit.committedAt,
                                                justNowLabel: TownL10n.string("workspace_rel_just_now", language: language)
                                            )
                                        )
                                        .font(TownTypography.navLabel)
                                        .monospacedDigit()
                                        .foregroundStyle(colors.inkSubtle)
                                    }
                                }
                                Text(commit.subject)
                                    .font(TownTypography.rowTitle)
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(2)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    // MARK: - Access State Empty View

    private var accessStateEmptyBody: some View {
        ScrollView {
            VStack(spacing: 14) {
                switch ctrl.accessState {
                case .notConnected:
                    TownEmptyState(
                        icon: .townWifi,
                        title: TownL10n.string("workspace_empty_connect_title", language: language),
                        subtitle: TownL10n.string("workspace_empty_connect_body", language: language),
                        actionLabel: TownL10n.string("workspace_empty_connect_cta", language: language)
                    ) {
                        store.openConnect(returnTo: store.route)
                    }
                case .companionRequired:
                    TownEmptyState(
                        icon: .graphiteMonitor,
                        title: TownL10n.string("workspace_unavailable_companion_title", language: language),
                        subtitle: TownL10n.string("workspace_unavailable_companion_body", language: language)
                    )
                case .unavailable, .ready:
                    TownEmptyState(
                        icon: .townFolder,
                        title: TownL10n.string("workspace_unavailable_title", language: language),
                        subtitle: TownL10n.string("workspace_unavailable_body", language: language),
                        actionLabel: TownL10n.string("common_retry", language: language)
                    ) {
                        Task { await ctrl.loadWorkspaces(initialCwd: initialCwd) }
                    }
                }

                TownSecondaryButton(
                    label: TownL10n.string("ios_w7_term_offline_return", language: language),
                    leadingIcon: .townBack
                ) {
                    store.popMoreNavigation()
                }
                .padding(.horizontal, 36)
            }
            .padding(.top, 28)
        }
    }
}

// MARK: - Read-Only Workspace File Reader Sub-View

struct WorkspaceFileReaderView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var store: LingerAppStore

    private var ctrl: WorkspaceController { store.workspaceController }

    var body: some View {
        let file = ctrl.fileData
        let isMd = WorkspaceLogic.isMarkdownFile(path: file?.path ?? (ctrl.activeFilePath ?? ""), language: file?.language ?? "")

        VStack(spacing: 0) {
            HStack(spacing: 4) {
                TownCompactIconButton(
                    icon: .townBack,
                    accessibilityLabel: TownL10n.string("common_back", language: language)
                ) {
                    ctrl.closeFile()
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(WorkspaceLogic.fileBasename(ctrl.activeFilePath ?? ""))
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        TownBadge(label: TownL10n.string("workspace_file_readonly_badge", language: language))
                        if let file, file.lineCount > 0 {
                            Text(TownL10n.format("workspace_file_lines_count", language: language, Int64(file.lineCount)))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                        }
                    }
                }

                Spacer(minLength: 4)

                Menu {
                    Button(TownL10n.string("workspace_file_copy_path", language: language)) {
                        UIPasteboard.general.string = ctrl.activeFilePath ?? ""
                        store.showToast(TownL10n.string("workspace_file_copied_path_toast", language: language))
                    }
                    if let content = file?.content, !content.isEmpty {
                        Button(TownL10n.string("workspace_file_copy_content", language: language)) {
                            UIPasteboard.general.string = content
                            store.showToast(TownL10n.string("workspace_file_copied_content_toast", language: language))
                        }
                    }
                } label: {
                    TownIcon(.townMoreHoriz, size: 18, tint: colors.ink)
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)

            TownHairline()

            if let err = ctrl.fileError, !err.isEmpty {
                let isProtected = ctrl.fileErrorCode?.lowercased().contains("sensitive") == true
                    || ctrl.fileErrorCode?.lowercased().contains("protected") == true
                TownEmptyState(
                    icon: isProtected ? .townLock : .townAlert,
                    title: TownL10n.string(isProtected ? "workspace_file_protected_title" : "workspace_file_load_failed_title", language: language),
                    subtitle: isProtected ? TownL10n.string("workspace_file_sensitive_error", language: language) : err
                )
                .padding(.top, 28)
                Spacer()
            } else if ctrl.fileLoading && file == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text(TownL10n.string("workspace_file_loading", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let file {
                if file.isBinary {
                    TownEmptyState(
                        icon: .townLibrary,
                        title: TownL10n.string("workspace_file_binary_title", language: language),
                        subtitle: TownL10n.string("workspace_file_binary_body", language: language)
                    )
                    .padding(.top, 28)
                    Spacer()
                } else {
                    if file.truncated {
                        TownNoticeBanner(
                            message: TownL10n.string("workspace_file_truncated_banner", language: language),
                            isWarning: true
                        )
                        .padding(.horizontal, 14)
                        .padding(.top, 8)
                    }

                    HStack(spacing: 8) {
                        if isMd {
                            TownSegmentedPill(
                                options: [
                                    ("preview", TownL10n.string("workspace_file_md_preview", language: language)),
                                    ("source", TownL10n.string("workspace_file_md_source", language: language)),
                                ],
                                selectedKey: ctrl.fileRenderMarkdown ? "preview" : "source"
                            ) { key in
                                ctrl.fileRenderMarkdown = (key == "preview")
                            }
                        }
                        Spacer()
                        if !isMd || !ctrl.fileRenderMarkdown {
                            TownCompactButton(
                                label: TownL10n.string(
                                    ctrl.fileWrapLines ? "workspace_file_wrap_on" : "workspace_file_wrap_off",
                                    language: language
                                )
                            ) {
                                ctrl.fileWrapLines.toggle()
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)

                    if isMd && ctrl.fileRenderMarkdown {
                        ScrollView {
                            TownMarkdownView(markdown: file.content, style: .peer(colors: colors))
                                .padding(16)
                        }
                    } else {
                        TownLabeledTextField(
                            placeholder: TownL10n.string("workspace_file_filter_placeholder", language: language),
                            text: Bindable(ctrl).fileLineFilter,
                            leadingIcon: .townSearch,
                            monospaced: true
                        )
                        .padding(.horizontal, 14)
                        .padding(.bottom, 8)

                        let numbered = WorkspaceLogic.filterFileLines(
                            content: file.content,
                            filterQuery: ctrl.fileLineFilter
                        )
                        ScrollView([.vertical, ctrl.fileWrapLines ? [] : .horizontal]) {
                            LazyVStack(alignment: .leading, spacing: 2) {
                                ForEach(numbered) { row in
                                    HStack(alignment: .top, spacing: 10) {
                                        Text("\(row.lineNumber)")
                                            .font(.system(size: 11, weight: .regular, design: .monospaced))
                                            .monospacedDigit()
                                            .foregroundStyle(colors.codePlateMuted)
                                            .frame(minWidth: 32, alignment: .trailing)
                                        Text(row.text.isEmpty ? " " : row.text)
                                            .font(TownTypography.code)
                                            .foregroundStyle(colors.codePlateInk)
                                            .fixedSize(horizontal: !ctrl.fileWrapLines, vertical: true)
                                            .textSelection(.enabled)
                                    }
                                }
                            }
                            .padding(12)
                        }
                        .background(colors.codePlateBg)
                        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
                        .padding(.horizontal, 14)
                        .padding(.bottom, 14)
                    }
                }
            }
        }
    }
}

// MARK: - Obsidian Unified Diff Viewer Sub-View

struct WorkspaceDiffViewerView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var store: LingerAppStore

    private var ctrl: WorkspaceController { store.workspaceController }

    var body: some View {
        let diffText = ctrl.diffData?.diff ?? ""
        let chunks = WorkspaceLogic.groupDiffLines(diffText)
        let title = ctrl.activeDiffPath.isEmpty
            ? TownL10n.string("workspace_diff_full_title", language: language)
            : WorkspaceLogic.fileBasename(ctrl.activeDiffPath)

        VStack(spacing: 0) {
            HStack(spacing: 4) {
                TownCompactIconButton(
                    icon: .townBack,
                    accessibilityLabel: TownL10n.string("common_back", language: language)
                ) {
                    ctrl.closeDiff()
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if !ctrl.activeDiffPath.isEmpty {
                        Text(ctrl.activeDiffPath)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 4)

                TownCompactIconButton(
                    icon: .townCopy,
                    accessibilityLabel: TownL10n.string("workspace_diff_copy", language: language),
                    iconSize: 18
                ) {
                    UIPasteboard.general.string = diffText
                    store.showToast(TownL10n.string("workspace_diff_copied_toast", language: language))
                }

                TownCompactIconButton(
                    icon: .townRefresh,
                    accessibilityLabel: TownL10n.string("common_retry", language: language),
                    iconSize: 18
                ) {
                    Task { await ctrl.refreshActiveDiff() }
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)

            TownHairline()

            HStack(spacing: 8) {
                TownSegmentedPill(
                    options: [
                        ("unstaged", TownL10n.string("workspace_git_mode_unstaged", language: language)),
                        ("staged", TownL10n.string("workspace_git_mode_staged", language: language)),
                    ],
                    selectedKey: ctrl.activeDiffStaged ? "staged" : "unstaged"
                ) { key in
                    Task { await ctrl.setActiveDiffStaged(key == "staged") }
                }
                Spacer()
                TownCompactButton(
                    label: TownL10n.string(
                        ctrl.diffWrapLines ? "workspace_file_wrap_on" : "workspace_file_wrap_off",
                        language: language
                    )
                ) {
                    ctrl.diffWrapLines.toggle()
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            if ctrl.diffData?.diffTruncated == true {
                TownNoticeBanner(
                    message: TownL10n.string("workspace_diff_truncated_banner", language: language),
                    isWarning: true
                )
                .padding(.horizontal, 14)
                .padding(.bottom, 6)
            }

            if let err = ctrl.diffError, !err.isEmpty {
                TownNoticeBanner(message: err, isError: true)
                    .padding(.horizontal, 14)
            }

            if ctrl.diffLoading && ctrl.diffData == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text(TownL10n.string("workspace_diff_loading", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if chunks.isEmpty {
                TownEmptyState(
                    icon: .townCheck,
                    title: TownL10n.string("workspace_diff_plate_label", language: language),
                    subtitle: TownL10n.string("workspace_diff_empty", language: language)
                )
                .padding(.top, 28)
                Spacer()
            } else {
                ScrollView([.vertical, ctrl.diffWrapLines ? [] : .horizontal]) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(chunks) { chunk in
                            let fg: Color = {
                                switch chunk.kind {
                                case .addition: return colors.diffAdd
                                case .deletion: return colors.diffDel
                                case .hunk: return colors.diffHunk
                                case .header: return colors.codePlateMuted
                                case .context: return colors.codePlateInk
                                }
                            }()
                            let bg: Color = {
                                switch chunk.kind {
                                case .addition: return colors.diffAddBg
                                case .deletion: return colors.diffDelBg
                                default: return Color.clear
                                }
                            }()
                            Text(chunk.text)
                                .font(TownTypography.code)
                                .foregroundStyle(fg)
                                .fixedSize(horizontal: !ctrl.diffWrapLines, vertical: true)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 1)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(bg)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(.vertical, 10)
                }
                .background(colors.codePlateBg)
                .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.codePlateBorder, lineWidth: 0.75)
                )
                .padding(.horizontal, 14)
                .padding(.bottom, 14)
            }
        }
    }
}
