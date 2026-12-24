import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

// MARK: - Helper Detail View (1:1 Parity with Android HelperDetailScreen.kt)

public struct HelperDetailView: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helperId: String

    @State private var composerText: String = ""
    @State private var showEditSheet: Bool = false
    @State private var showAddGoalSheet: Bool = false
    @State private var completingGoal: HelperGoalDTO?
    @State private var showReminderSheet: Bool = false
    @State private var editingReminder: HelperReminderDTO?
    @State private var showAddSourceSheet: Bool = false
    @State private var showArchiveSheet: Bool = false
    @State private var showRestoreSheet: Bool = false
    @State private var showDeleteSheet: Bool = false
    @State private var showReuseSheet: Bool = false
    @State private var removingCollabRoom: HelperCollaborationRoomDTO?

    public init(store: LingerAppStore, helperId: String) {
        self.store = store
        self.helperId = helperId
    }

    private var ctrl: HelpersController { store.helpersController }
    private var lang: AppLanguagePreference { store.languagePreference }

    private var detail: HelperDetailDTO? {
        if let active = ctrl.activeDetail, active.helper.id == helperId {
            return active
        }
        return nil
    }

    private var helper: HelperDTO? {
        detail?.helper ?? ctrl.helpers.first { $0.id == helperId }
    }

    public var body: some View {
        VStack(spacing: 0) {
            topBar
            TownHairline()

            if let helper {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if helper.isArchived {
                            TownNoticeBanner(
                                message: TownL10n.string("helpers_archived_banner", language: lang),
                                isWarning: true
                            )
                        }

                        if !helper.recoveredDrafts.isEmpty {
                            recoveredDraftsSection(helper: helper)
                        }

                        headerSummaryCard(helper: helper)

                        let pending = helper.visibleDecisions(in: store.hub.pending)
                        if !pending.isEmpty {
                            pendingDecisionsSection(pending)
                        }

                        goalsSection(helper: helper)
                        remindersSection(helper: helper)
                        sourcesSection(helper: helper)

                        if !helper.removableCollaborations.isEmpty {
                            collaborationRoomsSection(helper: helper)
                        }

                        recentMessagesSection(helper: helper)
                    }
                    .padding(16)
                }
                .refreshable {
                    await ctrl.loadDetail(helperId: helperId, refresh: store.core.isConnected && store.effectiveOnline)
                }

                TownHairline()
                bottomComposer(helper: helper)
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: helperId) {
            await ctrl.loadDetail(helperId: helperId, refresh: false)
        }
        .sheet(isPresented: $showEditSheet) {
            if let helper, let sheetWorkspace = store.currentWorkspace {
                HelperEditorSheet(
                    store: store,
                    editing: helper,
                    workspace: sheetWorkspace,
                    onSaved: { _ in showEditSheet = false },
                    onDismiss: { showEditSheet = false }
                )
                .presentationDetents([.large])
            }
        }
        .sheet(isPresented: $showAddGoalSheet) {
            if let helper {
                AddGoalSheet(store: store, helper: helper) { showAddGoalSheet = false }
                    .presentationDetents([.medium])
            }
        }
        .sheet(item: $completingGoal) { goal in
            if let helper {
                CompleteGoalSheet(
                    store: store,
                    helper: helper,
                    goal: goal,
                    onInspectTarget: { targetId in
                        completingGoal = nil
                        store.openHelperDetail(targetId)
                    },
                    onDismiss: {
                        completingGoal = nil
                        ctrl.clearCompletionPreview()
                    }
                )
                .presentationDetents([.large])
            }
        }
        .sheet(isPresented: $showReminderSheet) {
            if let helper {
                ReminderConfirmSheet(store: store, helper: helper, existing: editingReminder) {
                    showReminderSheet = false
                    editingReminder = nil
                }
                .presentationDetents([.large])
            }
        }
        .sheet(isPresented: $showAddSourceSheet) {
            if let helper {
                AddSourceSheet(store: store, helper: helper) { showAddSourceSheet = false }
                    .presentationDetents([.large])
            }
        }
        .sheet(isPresented: $showArchiveSheet) {
            if let helper {
                ArchiveHelperSheet(store: store, helper: helper) { archived in
                    showArchiveSheet = false
                    if archived {
                        Task { await ctrl.loadDetail(helperId: helper.id, refresh: false) }
                    }
                }
                .presentationDetents([.large])
            }
        }
        .sheet(isPresented: $showRestoreSheet) {
            if let helper {
                RestoreHelperSheet(store: store, helper: helper) { showRestoreSheet = false }
                    .presentationDetents([.medium])
            }
        }
        .sheet(isPresented: $showDeleteSheet) {
            if let helper {
                DeleteHelperSheet(store: store, helper: helper) { deleted in
                    showDeleteSheet = false
                    if deleted { store.popMoreNavigation() }
                }
                .presentationDetents([.medium])
            }
        }
        .sheet(isPresented: $showReuseSheet) {
            if let helper, let sheetWorkspace = store.currentWorkspace {
                ReuseLessonsSheet(store: store, sourceHelper: helper, workspace: sheetWorkspace) { created in
                    showReuseSheet = false
                    if let created { store.openHelperDetail(created.id) }
                }
                .presentationDetents([.large])
            }
        }
        .sheet(item: $removingCollabRoom) { room in
            if let helper {
                RemoveFromCollabSheet(store: store, helper: helper, room: room) {
                    removingCollabRoom = nil
                }
                .presentationDetents([.medium])
            }
        }
    }

    // MARK: - Top Bar

    private var topBar: some View {
        HStack(spacing: 10) {
            Button {
                store.popMoreNavigation()
            } label: {
                TownIcon(.townBack, size: 18, tint: colors.ink)
                    .frame(width: 36, height: 36)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.string("helpers_back_a11y", language: lang))

            if let helper {
                TownAgentAvatarView(
                    spec: HelperUIFormatters.avatarSpec(for: helper, avatars: ctrl.actorAvatars),
                    size: 32
                )
                VStack(alignment: .leading, spacing: 1) {
                    Text(helper.name)
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(HelperUIFormatters.kindShort(helper.parsedKind, language: lang))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }
            }

            Spacer()

            if let helper {
                if !helper.roomId.isEmpty {
                    TownCompactIconButton(
                        icon: .townRooms,
                        accessibilityLabel: TownL10n.string("helpers_detail_open_chat", language: lang)
                    ) {
                        Task { await store.openRoomFromHelper(roomId: helper.roomId) }
                    }
                }

                Menu {
                    if !helper.isArchived {
                        Button(TownL10n.string("helpers_detail_edit", language: lang)) {
                            showEditSheet = true
                        }
                        Button(TownL10n.string("helpers_action_archive", language: lang)) {
                            showArchiveSheet = true
                        }
                    } else {
                        Button(TownL10n.string("helpers_action_restore", language: lang)) {
                            showRestoreSheet = true
                        }
                    }
                    if !helper.confirmedLessons.isEmpty {
                        Button(TownL10n.string("helpers_action_reuse_lessons", language: lang)) {
                            showReuseSheet = true
                        }
                    }
                    if helper.canDelete {
                        Divider()
                        Button(TownL10n.string("helpers_action_delete", language: lang), role: .destructive) {
                            showDeleteSheet = true
                        }
                    }
                } label: {
                    TownIcon(.townMoreHoriz, size: 18, tint: colors.ink)
                        .frame(width: 36, height: 36)
                }
                .accessibilityLabel(TownL10n.string("helpers_more_actions_a11y", language: lang))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    // MARK: - Sections

    private func recoveredDraftsSection(helper: HelperDTO) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(helper.recoveredDrafts) { draft in
                TownCard(background: colors.warnSoft, borderColor: colors.warn.opacity(0.35)) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("helpers_recovered_draft_title", language: lang))
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.warnText)
                        Text(TownL10n.string("helpers_recovered_draft_body", language: lang))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.warnText)
                        Text(draft.text)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.ink)
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(colors.surface))
                        HStack(spacing: 8) {
                            TownCompactButton(
                                label: TownL10n.string("helpers_recovered_draft_copy", language: lang),
                                leadingIcon: .townCopy
                            ) {
                                UIPasteboard.general.string = draft.text
                                store.showToast(TownL10n.string("helpers_recovered_draft_copied_toast", language: lang))
                            }
                            TownCompactButton(
                                label: TownL10n.string("helpers_recovered_draft_dismiss", language: lang)
                            ) {
                                Task { await ctrl.dismissRecoveredDraft(draftId: draft.id, helperId: helper.id) }
                            }
                        }
                    }
                }
            }
        }
    }

    private func headerSummaryCard(helper: HelperDTO) -> some View {
        TownCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    TownBadge(
                        text: HelperUIFormatters.kindTitle(helper.parsedKind, language: lang),
                        tint: colors.info,
                        background: colors.muted
                    )
                    if helper.isArchived {
                        TownBadge(
                            text: TownL10n.string("helpers_archived_badge", language: lang),
                            tint: colors.inkMuted,
                            background: colors.muted
                        )
                    }
                    Spacer()
                    if !helper.isArchived {
                        Button(TownL10n.string("helpers_detail_edit", language: lang)) {
                            showEditSheet = true
                        }
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.info)
                    }
                }

                if !helper.description.isEmpty {
                    Text(helper.description)
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                }

                if !helper.rule.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(TownL10n.string("helpers_editor_rule_label", language: lang))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        Text(helper.rule)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(colors.muted))
                }

                if !helper.roomId.isEmpty {
                    TownCompactButton(
                        label: TownL10n.string("helpers_detail_open_chat", language: lang),
                        leadingIcon: .townRooms
                    ) {
                        Task { await store.openRoomFromHelper(roomId: helper.roomId) }
                    }
                }
            }
        }
    }

    private func pendingDecisionsSection(_ pending: [PendingDecisionDTO]) -> some View {
        TownCard(background: colors.warnSoft, borderColor: colors.warn.opacity(0.35)) {
            VStack(alignment: .leading, spacing: 8) {
                Text(TownL10n.string("helpers_detail_decisions_section", language: lang))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.warnText)
                ForEach(pending) { dec in
                    let preview = HubRequestPreview(item: dec, bot: nil, language: lang)
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(preview.title)
                                .font(TownTypography.cardTitle)
                                .foregroundStyle(colors.ink)
                            if !preview.requester.isEmpty {
                                Text(preview.room.isEmpty || preview.requester == preview.room
                                     ? preview.requester : "\(preview.requester) · \(preview.room)")
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkSecondary)
                                    .lineLimit(2)
                            }
                        }
                        Spacer()
                        TownCompactButton(
                            label: TownL10n.string("helpers_detail_open_decision", language: lang),
                            primary: true
                        ) {
                            Task {
                                await store.openRoomFromHelper(
                                    roomId: dec.roomId,
                                    focusMessageId: dec.messageId.isEmpty ? nil : dec.messageId
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    private func goalsSection(helper: HelperDTO) -> some View {
        TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(TownL10n.string("helpers_detail_goals_section", language: lang))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    if !helper.isArchived {
                        Button(TownL10n.string("helpers_detail_add_goal", language: lang)) {
                            showAddGoalSheet = true
                        }
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.info)
                    }
                }

                if helper.goals.isEmpty {
                    Text(
                        TownL10n.string(
                            helper.isArchived ? "helpers_detail_no_goals_archived" : "helpers_detail_no_goals",
                            language: lang
                        )
                    )
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
                } else {
                    ForEach(helper.goals) { goal in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Text(goal.title)
                                    .font(TownTypography.cardTitle)
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                goalStatusBadge(goal)
                            }
                            if !goal.summary.isEmpty {
                                Text(goal.summary)
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            if !helper.isArchived && !goal.isCompleted {
                                TownCompactButton(
                                    label: TownL10n.string("helpers_goal_complete_action", language: lang),
                                    leadingIcon: .townCheck
                                ) {
                                    completingGoal = goal
                                }
                            }
                        }
                        .padding(10)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.canvasFlush)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                    }
                }
            }
        }
    }

    private func goalStatusBadge(_ goal: HelperGoalDTO) -> some View {
        let (key, fg, bg): (String, Color, Color) = {
            if goal.isCompleted { return ("helpers_goal_status_completed", colors.successText, colors.successSoft) }
            if goal.isRunning { return ("helpers_goal_status_running", colors.info, colors.muted) }
            if goal.isWaitingDecision { return ("helpers_goal_status_waiting", colors.warnText, colors.warnSoft) }
            return ("helpers_goal_status_idle", colors.inkSecondary, colors.muted)
        }()
        return TownBadge(text: TownL10n.string(key, language: lang), tint: fg, background: bg)
    }

    private func remindersSection(helper: HelperDTO) -> some View {
        TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(TownL10n.string("helpers_detail_reminder_section", language: lang))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    if !helper.isArchived {
                        Button(TownL10n.string("helpers_detail_reminder_enable_action", language: lang)) {
                            editingReminder = nil
                            showReminderSheet = true
                        }
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.info)
                    }
                }

                if helper.reminders.isEmpty {
                    Text(TownL10n.string("helpers_detail_reminder_off_body", language: lang))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                } else {
                    ForEach(helper.reminders) { rem in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(rem.name.isEmpty ? helper.name : rem.name)
                                        .font(TownTypography.body.weight(.medium))
                                        .foregroundStyle(colors.ink)
                                    Text(rem.scheduleSummary)
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)
                                }
                                Spacer()
                                TownBadge(
                                    text: TownL10n.string(
                                        rem.enabled ? "helpers_status_reminder_on" : "helpers_status_reminder_off",
                                        language: lang
                                    ),
                                    tint: rem.enabled ? colors.successText : colors.inkMuted,
                                    background: rem.enabled ? colors.successSoft : colors.muted
                                )
                            }

                            if rem.pausedByArchive {
                                Text(TownL10n.string("helpers_detail_reminder_paused_archive", language: lang))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.warnText)
                            }

                            if !helper.isArchived {
                                HStack(spacing: 8) {
                                    if rem.enabled {
                                        TownCompactButton(
                                            label: TownL10n.string("helpers_detail_reminder_pause_action", language: lang)
                                        ) {
                                            Task {
                                                _ = await ctrl.configureReminder(
                                                    helperId: helper.id,
                                                    routineId: rem.routineId.isEmpty ? rem.id : rem.routineId,
                                                    enabled: false,
                                                    confirmed: true
                                                )
                                            }
                                        }
                                    } else {
                                        TownCompactButton(
                                            label: TownL10n.string("helpers_detail_reminder_enable_action", language: lang),
                                            primary: true
                                        ) {
                                            editingReminder = rem
                                            showReminderSheet = true
                                        }
                                    }
                                }
                            }
                        }
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(colors.canvasFlush))
                    }
                }
            }
        }
    }

    private func sourcesSection(helper: HelperDTO) -> some View {
        TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(TownL10n.string("helpers_detail_sources_section", language: lang))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    if !helper.isArchived {
                        Button(TownL10n.string("helpers_detail_add_source", language: lang)) {
                            showAddSourceSheet = true
                        }
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.info)
                    }
                }

                if helper.sources.isEmpty {
                    Text(
                        TownL10n.string(
                            helper.isArchived ? "helpers_detail_sources_empty_archived" : "helpers_detail_sources_empty",
                            language: lang
                        )
                    )
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
                } else {
                    ForEach(helper.sources) { src in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(src.title)
                                    .font(TownTypography.cardTitle)
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                if !helper.isArchived {
                                    Button {
                                        Task { await ctrl.deleteSource(helperId: helper.id, sourceId: src.id) }
                                    } label: {
                                        TownIcon(.townTrash, size: 13, tint: colors.inkMuted)
                                            .frame(width: 28, height: 28)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(TownL10n.string("helpers_detail_source_delete_a11y", language: lang))
                                }
                            }
                            Text(src.content)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkSecondary)
                            if !src.citation.isEmpty {
                                Text(TownL10n.formatted("helpers_detail_source_citation", language: lang, src.citation))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(colors.canvasFlush))
                    }
                }
            }
        }
    }

    private func collaborationRoomsSection(helper: HelperDTO) -> some View {
        TownCard {
            VStack(alignment: .leading, spacing: 8) {
                Text(TownL10n.string("helpers_detail_collab_section", language: lang))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkSecondary)
                ForEach(helper.removableCollaborations) { room in
                    HStack {
                        Text(room.roomName.isEmpty ? store.roomDisplayName(forRoomId: room.roomId) : room.roomName)
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                        Spacer()
                        if !helper.isArchived {
                            TownCompactButton(
                                label: TownL10n.string("helpers_detail_remove_collab", language: lang),
                                destructive: true
                            ) {
                                removingCollabRoom = room
                            }
                        }
                    }
                }
            }
        }
    }

    private func recentMessagesSection(helper: HelperDTO) -> some View {
        let messages = detail?.messages ?? []
        return Group {
            if !messages.isEmpty {
                TownCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("helpers_detail_recent_chat", language: lang))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        ForEach(messages.suffix(4), id: \.id) { msg in
                            Button {
                                let rid = msg.roomId.isEmpty ? helper.roomId : msg.roomId
                                Task { await store.openRoomFromHelper(roomId: rid, focusMessageId: msg.id) }
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(msg.author.displayName.isEmpty ? helper.name : msg.author.displayName)
                                        .font(TownTypography.badge.weight(.semibold))
                                        .foregroundStyle(colors.ink)
                                    Text(msg.displayText)
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.inkSecondary)
                                        .lineLimit(3)
                                        .multilineTextAlignment(.leading)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(8)
                                .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(colors.canvasFlush))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
    }

    private func bottomComposer(helper: HelperDTO) -> some View {
        HStack(spacing: 8) {
            if helper.isArchived {
                Text(TownL10n.string("helpers_detail_composer_archived", language: lang))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
                    .frame(maxWidth: .infinity, minHeight: 42)
            } else {
                TownLabeledTextField(
                    placeholder: TownL10n.formatted("helpers_detail_composer_placeholder", language: lang, helper.name),
                    text: $composerText,
                    autocapitalization: .sentences
                ) {
                    sendComposer()
                }
                Button {
                    sendComposer()
                } label: {
                    ZStack {
                        Circle()
                            .fill(composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? colors.muted : colors.ink)
                            .frame(width: 40, height: 40)
                        TownIcon(
                            .townSendUp,
                            size: 16,
                            tint: composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? colors.inkMuted : colors.onPrimary
                        )
                    }
                }
                .buttonStyle(.plain)
                .disabled(composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || ctrl.busyAction == "send_message")
                .accessibilityLabel(TownL10n.string("helpers_detail_send_a11y", language: lang))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(colors.surface)
    }

    private func sendComposer() {
        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        composerText = ""
        Task { _ = await ctrl.sendMessage(helperId: helperId, text: text) }
    }
}
