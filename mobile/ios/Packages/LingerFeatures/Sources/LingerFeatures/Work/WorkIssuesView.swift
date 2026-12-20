import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Work Issues & Tasks Tab View

public struct WorkIssuesView: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WorkController { store.workController }

    public var body: some View {
        ZStack(alignment: .bottom) {
            ScrollView {
                LazyVStack(spacing: 12) {
                    searchBar
                    filterChipStrip

                    if let err = ctrl.issuesError, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true) {
                            ctrl.issuesError = nil
                        }
                    }

                    let filtered = ctrl.filteredIssues
                    if ctrl.issuesLoading && !ctrl.issuesLoaded {
                        ProgressView()
                            .padding(.top, 40)
                    } else if filtered.isEmpty {
                        TownEmptyState(
                            icon: .townWork,
                            title: TownL10n.string("work_issues_empty_title", language: store.languagePreference),
                            subtitle: TownL10n.string(
                                ctrl.issues.isEmpty ? "work_issues_empty_all" : "work_issues_empty_filtered",
                                language: store.languagePreference
                            ),
                            actionLabel: TownL10n.string("work_issues_new_btn", language: store.languagePreference)
                        ) {
                            store.workShowCreateIssueSheet = true
                        }
                    } else {
                        ForEach(filtered) { item in
                            WorkIssueRowView(
                                item: item,
                                avatars: ctrl.issueAvatars,
                                language: store.languagePreference
                            ) {
                                Task {
                                    await ctrl.openIssueDetail(item)
                                    store.workPresentedIssueDetailId = item.id
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, ctrl.pendingArchiveUndo != nil ? 86 : 28)
            }
            .refreshable {
                await ctrl.refreshIssues()
            }

            if let undo = ctrl.pendingArchiveUndo {
                HStack(spacing: 10) {
                    Text("#\(undo.number) \(undo.title)")
                        .font(TownTypography.meta.weight(.medium))
                        .foregroundStyle(colors.onPrimary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Button {
                        Task { await ctrl.undoLastArchive() }
                    } label: {
                        Text(TownL10n.string("ios_work_undo_action", language: store.languagePreference))
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.onPrimary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(colors.onPrimary.opacity(0.18)))
                    }
                    .buttonStyle(.plain)
                    Button {
                        ctrl.pendingArchiveUndo = nil
                    } label: {
                        TownIcon(.townClose, size: 13, tint: colors.onPrimary.opacity(0.8))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .fill(colors.ink)
                )
                .padding(.horizontal, 16)
                .padding(.bottom, 14)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
    }

    private var searchBar: some View {
        TownLabeledTextField(
            placeholder: TownL10n.string("ios_work_search_issues_placeholder", language: store.languagePreference),
            text: Binding(
                get: { ctrl.issueSearchQuery },
                set: { ctrl.issueSearchQuery = $0 }
            ),
            leadingIcon: .townSearch
        )
    }

    private var filterChipStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(WorkIssueFilter.allCases) { filter in
                    let count = WorkIssueFilterEngine.filter(
                        items: ctrl.issues,
                        filter: filter,
                        currentActorId: ctrl.scopeKey?.actorId,
                        searchQuery: ""
                    ).count
                    TownFilterChip(
                        label: filterLabel(filter),
                        selected: ctrl.issueFilter == filter,
                        dotColor: filterDot(filter),
                        count: count > 0 ? count : nil
                    ) {
                        ctrl.setIssueFilter(filter)
                    }
                }
            }
        }
    }

    private func filterLabel(_ filter: WorkIssueFilter) -> String {
        let key: String = switch filter {
        case .active: "work_filter_active"
        case .mine: "work_filter_mine"
        case .open: "work_filter_open"
        case .inProgress: "work_filter_in_progress"
        case .waiting: "work_filter_waiting"
        case .resolved: "work_filter_resolved"
        case .archived: "work_filter_archived"
        }
        return TownL10n.string(key, language: store.languagePreference)
    }

    private func filterDot(_ filter: WorkIssueFilter) -> Color? {
        switch filter {
        case .inProgress: return colors.infoDot
        case .waiting: return colors.warn
        case .resolved: return colors.successDot
        default: return nil
        }
    }
}

// MARK: - Work Issue Row Card

private struct WorkIssueRowView: View {
    @Environment(\.townColors) private var colors

    let item: WorkItemRecordDTO
    let avatars: [String: ResolvedAvatarDTO]
    let language: AppLanguagePreference
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            TownCard {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text("#\(item.number)")
                            .font(TownTypography.badge.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)

                        let stColors = WorkUIFormatters.issueStateColors(item.state, archived: item.isArchived, colors: colors)
                        TownBadge(
                            text: WorkUIFormatters.issueStateLabel(item.state, archived: item.isArchived, language: language),
                            tint: stColors.fg,
                            background: stColors.bg
                        )

                        let prColors = WorkUIFormatters.priorityColors(item.priority, colors: colors)
                        TownBadge(
                            text: WorkUIFormatters.priorityLabel(item.priority, language: language),
                            tint: prColors.fg,
                            background: prColors.bg
                        )

                        TownBadge(
                            text: TownL10n.string(
                                item.kind == "task" ? "work_kind_task" : "work_kind_issue",
                                language: language
                            ),
                            tint: colors.inkSecondary,
                            background: colors.muted
                        )

                        Spacer(minLength: 4)

                        if item.explicitMessageSource != nil {
                            TownIcon(.townLink, size: 13, tint: colors.inkMuted)
                        }
                    }

                    Text(item.title)
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    if !item.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(item.description)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }

                    if let wait = item.waitReason, !wait.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        HStack(spacing: 6) {
                            TownIcon(.townAlert, size: 13, tint: colors.warnText)
                            Text(wait)
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.warnText)
                                .lineLimit(2)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.warnSoft)
                        )
                    }

                    HStack(spacing: 8) {
                        if let exec = item.taskExecution, !exec.status.isEmpty {
                            TownBadge(
                                text: WorkUIFormatters.execStatusLabel(exec.status, language: language),
                                tint: colors.info,
                                background: colors.muted
                            )
                        }

                        if !item.assignees.isEmpty {
                            HStack(spacing: -6) {
                                ForEach(Array(item.assignees.prefix(3)), id: \.id) { asg in
                                    if asg.actor.isAgent {
                                        TownAgentAvatarView(
                                            spec: WorkUIFormatters.avatarSpec(forActor: asg.actor, avatars: avatars),
                                            size: 22
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                                                .stroke(colors.surface, lineWidth: 1.5)
                                        )
                                    } else {
                                        TownHumanInitialAvatarView(
                                            displayName: asg.actor.displayName,
                                            seed: asg.actor.id,
                                            size: 22
                                        )
                                            .overlay(
                                                Circle().stroke(colors.surface, lineWidth: 1.5)
                                            )
                                    }
                                }
                            }
                        } else {
                            Text(TownL10n.string("work_issues_unassigned", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                        }

                        Spacer(minLength: 4)

                        Text(RoutineCadenceCodec.formatIsoShortDateTime(item.updatedAt, locale: language.locale))
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                    }
                }
            }
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Create Work Item Sheet

public struct WorkCreateIssueSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dismiss) private var dismiss
    @Bindable public var store: LingerAppStore

    @State private var kind: String = "task"
    @State private var title: String = ""
    @State private var descriptionText: String = ""
    @State private var priority: String = "medium"
    @State private var selectedAssigneeIds: Set<String> = []
    @State private var selectedRoomId: String = ""

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let err = store.workController.issueCreateError, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true)
                    }

                    // Kind
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("work_issues_kind_label", language: store.languagePreference))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TownSegmentedPill(
                            options: [
                                ("task", TownL10n.string("work_kind_task", language: store.languagePreference)),
                                ("issue", TownL10n.string("work_kind_issue", language: store.languagePreference)),
                            ],
                            selected: $kind
                        )
                    }

                    // Title
                    TownLabeledTextField(
                        label: TownL10n.string("work_issues_title_label", language: store.languagePreference),
                        placeholder: TownL10n.string("work_issues_title_placeholder", language: store.languagePreference),
                        text: $title,
                        autocapitalization: .sentences
                    )

                    // Description
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("work_issues_desc_label", language: store.languagePreference))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TextEditor(text: $descriptionText)
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 96)
                            .padding(10)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.75)
                                    )
                            )
                    }

                    // Priority
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("work_issues_priority_label", language: store.languagePreference))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TownFlowLayout(spacing: 8, lineSpacing: 8) {
                            ForEach(["urgent", "high", "medium", "low"], id: \.self) { pr in
                                TownFilterChip(
                                    label: WorkUIFormatters.priorityLabel(pr, language: store.languagePreference),
                                    selected: priority == pr
                                ) {
                                    priority = pr
                                }
                            }
                        }
                    }

                    // Assignees
                    let actors = store.workAvailableActors
                    if !actors.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(TownL10n.string("work_issues_assignees_optional", language: store.languagePreference))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)
                            TownFlowLayout(spacing: 8, lineSpacing: 8) {
                                ForEach(actors, id: \.id) { actor in
                                    let picked = selectedAssigneeIds.contains(actor.id)
                                    TownFilterChip(
                                        label: actor.displayName,
                                        selected: picked
                                    ) {
                                        if picked {
                                            selectedAssigneeIds.remove(actor.id)
                                        } else {
                                            selectedAssigneeIds.insert(actor.id)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Source Room (Optional)
                    let rooms = store.workAvailableRooms
                    if !rooms.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(TownL10n.string("work_issues_source_room_optional", language: store.languagePreference))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)
                            Picker("", selection: $selectedRoomId) {
                                Text(TownL10n.string("work_issues_room_none", language: store.languagePreference))
                                    .tag("")
                                ForEach(rooms, id: \.id) { room in
                                    Text(room.name).tag(room.id)
                                }
                            }
                            .pickerStyle(.menu)
                            .tint(colors.ink)
                        }
                    }

                    TownPrimaryButton(
                        label: TownL10n.string("work_issues_create_submit", language: store.languagePreference),
                        loading: store.workController.issueCreateBusy,
                        enabled: !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        Task {
                            let created = await store.workController.createIssue(
                                kind: kind,
                                title: title,
                                description: descriptionText,
                                priority: priority,
                                assigneeActorIds: Array(selectedAssigneeIds),
                                originRoomId: selectedRoomId.isEmpty ? nil : selectedRoomId
                            )
                            if created != nil {
                                dismiss()
                            }
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("work_issues_create_title", language: store.languagePreference))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("work_cancel", language: store.languagePreference)) {
                        dismiss()
                    }
                }
            }
        }
    }
}

// MARK: - Work Issue Detail Sheet (Detail · Transition · Edit · Assign · Comments · Timeline)

private enum WorkIssueDetailMode: Equatable {
    case detail
    case edit
    case transition
    case assign
}

public struct WorkIssueDetailSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dismiss) private var dismiss
    @Bindable public var store: LingerAppStore

    @State private var mode: WorkIssueDetailMode = .detail
    @State private var editTitle: String = ""
    @State private var editDescription: String = ""
    @State private var editPriority: String = "medium"
    @State private var commentDraft: String = ""
    @State private var editingCommentId: String?
    @State private var editingCommentBody: String = ""
    @State private var pendingRemoveAssignee: WorkItemAssignmentDetailDTO?
    @State private var pendingDeleteComment: WorkItemCommentDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WorkController { store.workController }
    private var detail: WorkItemDetailDTO? { ctrl.issueDetail }
    private var item: WorkItemRecordDTO? {
        detail?.item ?? ctrl.issues.first { $0.id == store.workPresentedIssueDetailId }
    }

    public var body: some View {
        NavigationStack {
            Group {
                if let item {
                    switch mode {
                    case .detail:
                        detailBody(item: item)
                    case .edit:
                        editBody(item: item)
                    case .transition:
                        transitionBody(item: item)
                    case .assign:
                        assignBody(item: item)
                    }
                } else {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if mode != .detail {
                        Button(TownL10n.string("work_cancel", language: store.languagePreference)) {
                            mode = .detail
                        }
                    } else {
                        Button(TownL10n.string("work_dismiss", language: store.languagePreference)) {
                            dismiss()
                        }
                    }
                }
            }
            .alert(
                TownL10n.string("work_issues_remove_assignee_title", language: store.languagePreference),
                isPresented: Binding(
                    get: { pendingRemoveAssignee != nil },
                    set: { if !$0 { pendingRemoveAssignee = nil } }
                )
            ) {
                Button(TownL10n.string("work_cancel", language: store.languagePreference), role: .cancel) {}
                Button(TownL10n.string("work_issues_remove_assignee_confirm", language: store.languagePreference), role: .destructive) {
                    if let asg = pendingRemoveAssignee, let item {
                        Task { await ctrl.unassignActor(item: item, actorId: asg.actor.id) }
                    }
                }
            } message: {
                Text(TownL10n.string("work_issues_remove_assignee_body", language: store.languagePreference))
            }
            .alert(
                TownL10n.string("work_issues_delete_comment_title", language: store.languagePreference),
                isPresented: Binding(
                    get: { pendingDeleteComment != nil },
                    set: { if !$0 { pendingDeleteComment = nil } }
                )
            ) {
                Button(TownL10n.string("work_cancel", language: store.languagePreference), role: .cancel) {}
                Button(TownL10n.string("work_issues_delete_comment_confirm", language: store.languagePreference), role: .destructive) {
                    if let cmt = pendingDeleteComment, let item {
                        Task { await ctrl.deleteComment(workItemId: item.id, commentId: cmt.id) }
                    }
                }
            } message: {
                Text(TownL10n.string("work_issues_delete_comment_body", language: store.languagePreference))
            }
        }
    }

    private var navigationTitle: String {
        switch mode {
        case .detail:
            if let num = item?.number {
                return "\(TownL10n.string("work_issues_detail_title", language: store.languagePreference)) #\(num)"
            }
            return TownL10n.string("work_issues_detail_title", language: store.languagePreference)
        case .edit:
            return TownL10n.string("work_issues_edit_title", language: store.languagePreference)
        case .transition:
            return TownL10n.string("work_issues_transition_sheet_title", language: store.languagePreference)
        case .assign:
            return TownL10n.string("work_issues_assign_sheet_title", language: store.languagePreference)
        }
    }

    private func detailBody(item: WorkItemRecordDTO) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let err = ctrl.issueDetailError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true) {
                        ctrl.issueDetailError = nil
                    }
                }

                // Header Card
                TownCard {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 6) {
                            let stC = WorkUIFormatters.issueStateColors(item.state, archived: item.isArchived, colors: colors)
                            TownBadge(
                                text: WorkUIFormatters.issueStateLabel(item.state, archived: item.isArchived, language: store.languagePreference),
                                tint: stC.fg,
                                background: stC.bg
                            )
                            let prC = WorkUIFormatters.priorityColors(item.priority, colors: colors)
                            TownBadge(
                                text: WorkUIFormatters.priorityLabel(item.priority, language: store.languagePreference),
                                tint: prC.fg,
                                background: prC.bg
                            )
                            Spacer()
                            Text("#\(item.number)")
                                .font(TownTypography.badge.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                        }

                        Text(item.title)
                            .font(TownTypography.subScreenTitle)
                            .foregroundStyle(colors.ink)

                        if !item.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            TownMarkdownView(markdown: item.description, style: .peer(colors: colors))
                        }

                        if let wait = item.waitReason, !wait.isEmpty {
                            TownNoticeBanner(
                                message: "\(TownL10n.string("work_issues_wait_reason", language: store.languagePreference)): \(wait)",
                                isWarning: true
                            )
                        }

                        // Action Bar
                        TownFlowLayout(spacing: 8, lineSpacing: 8) {
                            TownCompactButton(
                                label: TownL10n.string("work_issues_transition_btn", language: store.languagePreference),
                                primary: true,
                                enabled: !ctrl.issueDetailBusy
                            ) {
                                mode = .transition
                            }
                            TownCompactButton(
                                label: TownL10n.string("work_edit", language: store.languagePreference),
                                enabled: !ctrl.issueDetailBusy
                            ) {
                                editTitle = item.title
                                editDescription = item.description
                                editPriority = item.priority
                                mode = .edit
                            }
                            TownCompactButton(
                                label: TownL10n.string("work_issues_assign_btn", language: store.languagePreference),
                                enabled: !ctrl.issueDetailBusy
                            ) {
                                mode = .assign
                            }
                            TownCompactButton(
                                label: TownL10n.string(
                                    item.isArchived ? "work_issues_unarchive_btn" : "work_issues_archive_btn",
                                    language: store.languagePreference
                                ),
                                leadingIcon: .townArchive,
                                destructive: !item.isArchived,
                                enabled: !ctrl.issueDetailBusy
                            ) {
                                Task {
                                    let ok = await ctrl.setIssueArchived(item, archived: !item.isArchived)
                                    if ok && !item.isArchived {
                                        dismiss()
                                    }
                                }
                            }
                            if item.explicitMessageSource != nil {
                                TownCompactButton(
                                    label: TownL10n.string("ios_work_issue_view_source", language: store.languagePreference),
                                    leadingIcon: .townLink
                                ) {
                                    Task { _ = await store.openWorkIssueSource(item) }
                                }
                            } else if let roomId = item.workRoomId ?? item.originRoomId, !roomId.isEmpty {
                                TownCompactButton(
                                    label: TownL10n.string("work_issues_open_conversation", language: store.languagePreference),
                                    leadingIcon: .townRooms
                                ) {
                                    Task { await store.openWorkConversation(roomId: roomId, activeIssueId: item.id) }
                                }
                            }
                        }
                    }
                }

                // Assignees Section
                TownCard {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(TownL10n.string("work_issues_assignees_section", language: store.languagePreference))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)
                            Spacer()
                            Button(TownL10n.string("work_issues_assign_btn", language: store.languagePreference)) {
                                mode = .assign
                            }
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.info)
                        }

                        if item.assignees.isEmpty {
                            Text(TownL10n.string("work_issues_unassigned", language: store.languagePreference))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            ForEach(item.assignees, id: \.id) { asg in
                                HStack(spacing: 10) {
                                    if asg.actor.isAgent {
                                        TownAgentAvatarView(
                                            spec: WorkUIFormatters.avatarSpec(
                                                forActor: asg.actor,
                                                avatars: detail?.actorAvatars ?? ctrl.issueAvatars
                                            ),
                                            size: 28
                                        )
                                    } else {
                                        TownHumanInitialAvatarView(
                                            displayName: asg.actor.displayName,
                                            seed: asg.actor.id,
                                            size: 28
                                        )
                                    }
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(asg.actor.displayName)
                                            .font(TownTypography.body.weight(.medium))
                                            .foregroundStyle(colors.ink)
                                        Text(TownL10n.string(
                                            asg.actor.isAgent ? "work_issues_actor_agent" : "work_issues_actor_human",
                                            language: store.languagePreference
                                        ))
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                    Spacer()
                                    Button {
                                        pendingRemoveAssignee = asg
                                    } label: {
                                        TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                                            .frame(width: 32, height: 32)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }

                // Task Execution Projection
                if let exec = detail?.taskExecution {
                    TownCard {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(TownL10n.string("work_issues_task_exec_section", language: store.languagePreference))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)
                            HStack(spacing: 8) {
                                TownBadge(
                                    text: WorkUIFormatters.execStatusLabel(exec.status, language: store.languagePreference),
                                    tint: colors.info,
                                    background: colors.muted
                                )
                                if !exec.desiredControl.isEmpty && exec.desiredControl != "none" {
                                    TownBadge(
                                        text: exec.desiredControl,
                                        tint: colors.inkSecondary,
                                        background: colors.muted
                                    )
                                }
                                if exec.generation > 0 {
                                    Text("v\(exec.generation)")
                                        .font(TownTypography.badge)
                                        .monospacedDigit()
                                        .foregroundStyle(colors.inkMuted)
                                }
                            }
                        }
                    }
                }

                // Comments Section
                TownCard {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(TownL10n.string("work_issues_comments_section", language: store.languagePreference))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)

                        let comments = detail?.comments ?? []
                        if comments.isEmpty {
                            Text(TownL10n.string("work_issues_comments_empty", language: store.languagePreference))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            ForEach(comments) { cmt in
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(spacing: 8) {
                                        Text(cmt.author.displayName)
                                            .font(TownTypography.badge.weight(.semibold))
                                            .foregroundStyle(colors.ink)
                                        Text(RoutineCadenceCodec.formatIsoShortDateTime(cmt.createdAt, locale: store.languagePreference.locale))
                                            .font(TownTypography.badge)
                                            .monospacedDigit()
                                            .foregroundStyle(colors.inkMuted)
                                        Spacer()
                                        Button {
                                            editingCommentId = cmt.id
                                            editingCommentBody = cmt.body
                                        } label: {
                                            TownIcon(.townCompose, size: 13, tint: colors.inkMuted)
                                        }
                                        .buttonStyle(.plain)
                                        Button {
                                            pendingDeleteComment = cmt
                                        } label: {
                                            TownIcon(.townTrash, size: 13, tint: colors.danger)
                                        }
                                        .buttonStyle(.plain)
                                    }

                                    if editingCommentId == cmt.id {
                                        HStack(spacing: 8) {
                                            TextField("", text: $editingCommentBody)
                                                .textFieldStyle(.roundedBorder)
                                            TownCompactButton(
                                                label: TownL10n.string("work_save", language: store.languagePreference),
                                                primary: true
                                            ) {
                                                let body = editingCommentBody
                                                editingCommentId = nil
                                                Task { _ = await ctrl.updateComment(workItemId: item.id, commentId: cmt.id, body: body) }
                                            }
                                        }
                                    } else {
                                        TownMarkdownView(markdown: cmt.body, style: .peer(colors: colors))
                                    }
                                }
                                .padding(.vertical, 4)
                                TownHairline()
                            }
                        }

                        HStack(spacing: 8) {
                            TownLabeledTextField(
                                placeholder: TownL10n.string("work_issues_comment_placeholder", language: store.languagePreference),
                                text: $commentDraft,
                                autocapitalization: .sentences
                            )
                            TownCompactButton(
                                label: TownL10n.string("work_issues_send_comment", language: store.languagePreference),
                                primary: true,
                                loading: ctrl.commentBusy,
                                enabled: !commentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ) {
                                let text = commentDraft
                                commentDraft = ""
                                Task { _ = await ctrl.addComment(workItemId: item.id, body: text) }
                            }
                        }
                    }
                }

                // Timeline Section
                let timeline = detail?.timeline ?? []
                TownCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("work_issues_timeline_section", language: store.languagePreference))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)

                        if timeline.isEmpty {
                            Text(TownL10n.string("work_issues_timeline_empty", language: store.languagePreference))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            ForEach(timeline) { entry in
                                HStack(alignment: .top, spacing: 8) {
                                    Circle()
                                        .fill(colors.inkMuted)
                                        .frame(width: 6, height: 6)
                                        .padding(.top, 6)
                                    VStack(alignment: .leading, spacing: 2) {
                                        let actorName = entry.activity?.actor.displayName ?? entry.comment?.author.displayName ?? ""
                                        let evType = entry.activity?.kind ?? entry.type
                                        let occurredAt = entry.activity?.occurredAt ?? entry.comment?.createdAt ?? ""
                                        Text("\(actorName) · \(timelineLabel(evType))")
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.ink)
                                        Text(RoutineCadenceCodec.formatIsoShortDateTime(occurredAt, locale: store.languagePreference.locale))
                                            .font(TownTypography.badge)
                                            .monospacedDigit()
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                    Spacer()
                                }
                            }
                        }
                    }
                }
            }
            .padding(16)
        }
    }

    private func editBody(item: WorkItemRecordDTO) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                TownLabeledTextField(
                    label: TownL10n.string("work_issues_title_label", language: store.languagePreference),
                    text: $editTitle,
                    autocapitalization: .sentences
                )
                VStack(alignment: .leading, spacing: 6) {
                    Text(TownL10n.string("work_issues_desc_label", language: store.languagePreference))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkSecondary)
                    TextEditor(text: $editDescription)
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 110)
                        .padding(10)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                .fill(colors.muted)
                        )
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text(TownL10n.string("work_issues_priority_label", language: store.languagePreference))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkSecondary)
                    TownFlowLayout(spacing: 8, lineSpacing: 8) {
                        ForEach(["urgent", "high", "medium", "low"], id: \.self) { pr in
                            TownFilterChip(
                                label: WorkUIFormatters.priorityLabel(pr, language: store.languagePreference),
                                selected: editPriority == pr
                            ) {
                                editPriority = pr
                            }
                        }
                    }
                }
                TownPrimaryButton(
                    label: TownL10n.string("work_issues_save_changes", language: store.languagePreference),
                    loading: ctrl.issueDetailBusy,
                    enabled: !editTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    Task {
                        let ok = await ctrl.updateIssue(
                            item,
                            title: editTitle,
                            description: editDescription,
                            priority: editPriority
                        )
                        if ok { mode = .detail }
                    }
                }
            }
            .padding(16)
        }
    }

    private func transitionBody(item: WorkItemRecordDTO) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                let options: [(state: String, res: String?, label: String)] = [
                    ("open", nil, TownL10n.string("work_state_open", language: store.languagePreference)),
                    ("in_progress", nil, TownL10n.string("work_state_in_progress", language: store.languagePreference)),
                    ("waiting", nil, TownL10n.string("work_state_waiting", language: store.languagePreference)),
                    ("resolved", "completed", "\(TownL10n.string("work_state_resolved", language: store.languagePreference)) · \(TownL10n.string("work_issues_res_completed", language: store.languagePreference))"),
                    ("resolved", "not_planned", "\(TownL10n.string("work_state_resolved", language: store.languagePreference)) · \(TownL10n.string("work_issues_res_not_planned", language: store.languagePreference))"),
                ]
                ForEach(options.indices, id: \.self) { idx in
                    let opt = options[idx]
                    let isCurrent = item.state == opt.state && (opt.res == nil || item.resolution == opt.res)
                    Button {
                        Task {
                            let ok = await ctrl.transitionIssue(item, nextState: opt.state, resolution: opt.res)
                            if ok { mode = .detail }
                        }
                    } label: {
                        TownCard {
                            HStack {
                                Text(opt.label)
                                    .font(TownTypography.body.weight(isCurrent ? .semibold : .regular))
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                if isCurrent {
                                    TownBadge(
                                        text: TownL10n.string("work_issues_transition_current_tag", language: store.languagePreference),
                                        tint: colors.info,
                                        background: colors.muted
                                    )
                                }
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(ctrl.issueDetailBusy)
                }
            }
            .padding(16)
        }
    }

    private func assignBody(item: WorkItemRecordDTO) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                let assignedIds = Set(item.assignees.map(\.actor.id))
                let actors = store.workAvailableActors
                if actors.isEmpty {
                    Text(TownL10n.string("work_issues_no_actors", language: store.languagePreference))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                } else {
                    ForEach(actors, id: \.id) { actor in
                        let assigned = assignedIds.contains(actor.id)
                        Button {
                            Task {
                                if assigned {
                                    await ctrl.unassignActor(item: item, actorId: actor.id)
                                } else {
                                    await ctrl.assignActor(item: item, actor: actor)
                                }
                                mode = .detail
                            }
                        } label: {
                            TownCard {
                                HStack(spacing: 10) {
                                    if actor.isAgent {
                                        TownAgentAvatarView(
                                            spec: WorkUIFormatters.avatarSpec(forActor: actor, avatars: ctrl.issueAvatars),
                                            size: 32
                                        )
                                    } else {
                                        TownHumanInitialAvatarView(
                                            displayName: actor.displayName,
                                            seed: actor.id,
                                            size: 32
                                        )
                                    }
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(actor.displayName)
                                            .font(TownTypography.body.weight(.medium))
                                            .foregroundStyle(colors.ink)
                                        Text(TownL10n.string(
                                            actor.isAgent ? "work_issues_actor_agent" : "work_issues_actor_human",
                                            language: store.languagePreference
                                        ))
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                    Spacer()
                                    if assigned {
                                        TownBadge(
                                            text: TownL10n.string("work_issues_assigned_badge", language: store.languagePreference),
                                            tint: colors.successText,
                                            background: colors.successSoft
                                        )
                                    }
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(16)
        }
    }

    private func timelineLabel(_ raw: String) -> String {
        let key: String = switch raw {
        case "created": "work_activity_created"
        case "state_transitioned": "work_activity_state_transitioned"
        case "metadata_updated": "work_activity_metadata_updated"
        case "archived": "work_activity_archived"
        case "unarchived": "work_activity_unarchived"
        case "assignment_added": "work_activity_assignment_added"
        case "assignment_removed": "work_activity_assignment_removed"
        case "comment": "work_issues_timeline_commented"
        default: "work_issues_timeline_activity"
        }
        return TownL10n.string(key, language: store.languagePreference)
    }
}
