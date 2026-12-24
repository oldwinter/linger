import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Helper Avatar & Kind Formatting Helpers

public enum HelperUIFormatters {
    public static func avatarSpec(
        for helper: HelperDTO,
        avatars: [String: ResolvedAvatarDTO]
    ) -> TownAvatarSpec {
        if !helper.avatarKey.isEmpty {
            return TownAvatarSpec.from(figure: helper.avatarKey, bgHex: nil, fallbackSeed: helper.name)
        }
        if let resolved = avatars[helper.agentId] ?? avatars[helper.id] {
            return TownAvatarSpec.from(figure: resolved.figure, bgHex: resolved.bgHex, fallbackSeed: helper.name)
        }
        return TownAvatarSpec.fromSeed(helper.name.isEmpty ? helper.id : helper.name)
    }

    public static func kindTitle(_ kind: HelperKind, language: AppLanguagePreference) -> String {
        switch kind {
        case .goal: return TownL10n.string("helpers_kind_goal", language: language)
        case .ongoing: return TownL10n.string("helpers_kind_ongoing", language: language)
        case .reference: return TownL10n.string("helpers_kind_reference", language: language)
        }
    }

    public static func kindShort(_ kind: HelperKind, language: AppLanguagePreference) -> String {
        switch kind {
        case .goal: return TownL10n.string("helpers_kind_goal_short", language: language)
        case .ongoing: return TownL10n.string("helpers_kind_ongoing_short", language: language)
        case .reference: return TownL10n.string("helpers_kind_reference_short", language: language)
        }
    }

    public static func kindHint(_ kind: HelperKind, language: AppLanguagePreference) -> String {
        switch kind {
        case .goal: return TownL10n.string("helpers_kind_goal_hint", language: language)
        case .ongoing: return TownL10n.string("helpers_kind_ongoing_hint", language: language)
        case .reference: return TownL10n.string("helpers_kind_reference_hint", language: language)
        }
    }
}

/// Overlapping 81-music helper faces strip (used in More Hub's "My Helpers" entry row).
public struct HelperFacesStrip: View {
    @Environment(\.townColors) private var colors
    public let helpers: [HelperDTO]
    public let avatars: [String: ResolvedAvatarDTO]
    public let size: CGFloat

    public init(helpers: [HelperDTO], avatars: [String: ResolvedAvatarDTO], size: CGFloat = 24) {
        self.helpers = helpers
        self.avatars = avatars
        self.size = size
    }

    public var body: some View {
        HStack(spacing: -(size * 0.28)) {
            ForEach(helpers.prefix(3)) { helper in
                TownAgentAvatarView(
                    spec: HelperUIFormatters.avatarSpec(for: helper, avatars: avatars),
                    size: size
                )
                .overlay(
                    RoundedRectangle(cornerRadius: size * 0.22, style: .continuous)
                        .stroke(colors.surface, lineWidth: 1.5)
                )
            }
        }
    }
}

// MARK: - Helpers List View (3 Purpose Sections + Live Search + Archived Entry)

extension HelperDTO {
    /// A cached helper summary has no owner. Require a matching, visible source card.
    func visibleDecisions(in pending: [PendingDecisionDTO]) -> [PendingDecisionDTO] {
        pending.filter { source in
            !source.card.decisionId.isEmpty && pendingDecisions.contains { summary in
                let room = summary.roomId.isEmpty ? roomId : summary.roomId
                return source.roomId == room && source.card.decisionId == summary.decisionId &&
                    (summary.messageId.isEmpty || source.messageId == summary.messageId)
            }
        }
    }
}

public struct HelpersListView: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: HelpersController { store.helpersController }
    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        VStack(spacing: 0) {
            // Top bar
            HStack(spacing: 10) {
                Button {
                    store.popMoreNavigation()
                } label: {
                    TownIcon(.townBack, size: 18, tint: colors.ink)
                        .frame(width: 36, height: 36)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("helpers_back_a11y", language: lang))

                VStack(alignment: .leading, spacing: 1) {
                    Text(TownL10n.string("helpers_title", language: lang))
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                    if let hostName = store.activeHostDisplayName, !hostName.isEmpty {
                        Button {
                            store.showHostSwitcher = true
                        } label: {
                            HStack(spacing: 4) {
                                Text(hostName)
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                                TownIcon(.townChevronDown, size: 11, tint: colors.inkMuted)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }

                Spacer()

                TownCompactButton(
                    label: TownL10n.string("helpers_new_short", language: lang),
                    leadingIcon: .townPlus,
                    primary: true
                ) {
                    store.stageHelpersCreateSheet(workspace: store.currentWorkspace)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            TownHairline()

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if ctrl.offline || store.isEffectivelyOffline {
                        TownNoticeBanner(
                            message: TownL10n.string("helpers_offline_banner", language: lang),
                            isWarning: true
                        )
                    }

                    if let err = ctrl.error, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true) {
                            ctrl.clearError()
                        }
                    }

                    TownLabeledTextField(
                        placeholder: TownL10n.string("helpers_search_placeholder", language: lang),
                        text: Binding(
                            get: { ctrl.searchQuery },
                            set: { ctrl.searchQuery = $0 }
                        ),
                        leadingIcon: .townSearch
                    )

                    let grouped = ctrl.grouped
                    let pending = store.hub.pending
                    if ctrl.loading && !ctrl.loaded {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.top, 36)
                    } else if grouped.totalCount == 0 {
                        let searching = !ctrl.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        TownEmptyState(
                            icon: .townSparkles,
                            title: TownL10n.string(
                                searching ? "helpers_empty_search_title" : "helpers_empty_title",
                                language: lang
                            ),
                            subtitle: TownL10n.string(
                                searching ? "helpers_empty_search_body" : "helpers_empty_body",
                                language: lang
                            ),
                            actionLabel: searching ? nil : TownL10n.string("helpers_new_button", language: lang),
                            onAction: searching ? nil : { store.stageHelpersCreateSheet(workspace: store.currentWorkspace) }
                        )
                    } else {
                        if !grouped.goal.isEmpty {
                            helperSection(kind: .goal, items: grouped.goal, pending: pending)
                        }
                        if !grouped.ongoing.isEmpty {
                            helperSection(kind: .ongoing, items: grouped.ongoing, pending: pending)
                        }
                        if !grouped.reference.isEmpty {
                            helperSection(kind: .reference, items: grouped.reference, pending: pending)
                        }

                        // When searching, show read-only archived matches directly
                        if !ctrl.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !grouped.archived.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(TownL10n.string("helpers_archived_section", language: lang))
                                    .font(TownTypography.eyebrow)
                                    .foregroundStyle(colors.inkMuted)
                                ForEach(grouped.archived) { helper in
                                    HelperRowCard(
                                        helper: helper,
                                        pendingCount: helper.visibleDecisions(in: pending).count,
                                        avatars: ctrl.actorAvatars,
                                        language: lang
                                    ) {
                                        store.openHelperDetail(helper.id)
                                    }
                                }
                            }
                        }

                        // Archived Helpers entry row (when not actively filtering them inline)
                        let archivedCount = ctrl.archivedHelpers.count
                        if archivedCount > 0 && ctrl.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Button {
                                store.openArchivedHelpers()
                            } label: {
                                TownCard {
                                    HStack(spacing: 12) {
                                        ZStack {
                                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                                .fill(colors.muted)
                                                .frame(width: 36, height: 36)
                                            TownIcon(.townArchive, size: 17, tint: colors.inkSecondary)
                                        }
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(TownL10n.formatted("helpers_archived_entry_title", language: lang, archivedCount))
                                                .font(TownTypography.cardTitle)
                                                .foregroundStyle(colors.ink)
                                            Text(TownL10n.string("helpers_archived_entry_subtitle", language: lang))
                                                .font(TownTypography.meta)
                                                .foregroundStyle(colors.inkMuted)
                                        }
                                        Spacer()
                                        TownIcon(.townChevronRight, size: 14, tint: colors.inkMuted)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .refreshable {
                await ctrl.loadHelpers(refresh: true)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .task {
            store.syncWave6ControllersWithCurrentScope()
            await ctrl.loadHelpers(refresh: false)
        }
        .onChange(of: store.languagePreference) { _, _ in
            ctrl.refreshDemoLocalizationIfNeeded()
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.helpersShowCreateSheet
                        && store.helpersCreateSheetWorkspace != nil
                        && store.helpersCreateSheetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearHelpersCreateSheet() } }
            )
        ) {
            if let sheetWorkspace = store.helpersCreateSheetWorkspace,
               sheetWorkspace === store.currentWorkspace
            {
                HelperEditorSheet(
                    store: store,
                    editing: nil,
                    workspace: sheetWorkspace,
                    onSaved: { created in
                        store.clearHelpersCreateSheet()
                        guard sheetWorkspace === store.currentWorkspace else { return }
                        if let created {
                            store.openHelperDetail(created.id)
                        }
                    },
                    onDismiss: {
                        store.clearHelpersCreateSheet()
                    }
                )
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
            }
        }
    }

    private func helperSection(kind: HelperKind, items: [HelperDTO], pending: [PendingDecisionDTO]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(HelperUIFormatters.kindTitle(kind, language: lang))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkSecondary)
                Spacer()
                Text("\(items.count)")
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
            }
            ForEach(items) { helper in
                HelperRowCard(
                    helper: helper,
                    pendingCount: helper.visibleDecisions(in: pending).count,
                    avatars: ctrl.actorAvatars,
                    language: lang
                ) {
                    store.openHelperDetail(helper.id)
                }
            }
        }
    }
}

// MARK: - Helper Row Card

private struct HelperRowCard: View {
    @Environment(\.townColors) private var colors
    let helper: HelperDTO
    let pendingCount: Int
    let avatars: [String: ResolvedAvatarDTO]
    let language: AppLanguagePreference
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            TownCard {
                HStack(alignment: .top, spacing: 12) {
                    TownAgentAvatarView(
                        spec: HelperUIFormatters.avatarSpec(for: helper, avatars: avatars),
                        size: 44,
                        presence: helper.runningCount > 0 ? .working : (pendingCount > 0 ? .warning : .none)
                    )
                    .opacity(helper.isArchived ? 0.68 : 1.0)

                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text(helper.name)
                                .font(TownTypography.cardTitle)
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            if helper.isArchived {
                                TownBadge(
                                    text: TownL10n.string("helpers_archived_badge", language: language),
                                    tint: colors.inkMuted,
                                    background: colors.muted
                                )
                            }
                            Spacer(minLength: 4)
                            TownIcon(.townChevronRight, size: 13, tint: colors.inkMuted)
                        }

                        if !helper.description.isEmpty {
                            Text(helper.description)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(2)
                        }

                        TownFlowLayout(spacing: 6, lineSpacing: 4) {
                            if helper.runningCount > 0 {
                                TownBadge(
                                    text: TownL10n.formatted("helpers_status_running", language: language, helper.runningCount),
                                    tint: colors.info,
                                    background: colors.muted
                                )
                            }
                            if pendingCount > 0 {
                                TownBadge(
                                    text: TownL10n.formatted("helpers_status_decisions", language: language, pendingCount),
                                    tint: colors.warnText,
                                    background: colors.warnSoft
                                )
                            }
                            if helper.activeGoalCount > 0 {
                                TownBadge(
                                    text: TownL10n.formatted("helpers_status_goals", language: language, helper.activeGoalCount),
                                    tint: colors.inkSecondary,
                                    background: colors.muted
                                )
                            }
                            if helper.parsedKind == .ongoing {
                                TownBadge(
                                    text: TownL10n.string(
                                        helper.activeReminderCount > 0 ? "helpers_status_reminder_on" : "helpers_status_reminder_off",
                                        language: language
                                    ),
                                    tint: helper.activeReminderCount > 0 ? colors.successText : colors.inkMuted,
                                    background: helper.activeReminderCount > 0 ? colors.successSoft : colors.muted
                                )
                            }
                            if helper.sourceCount > 0 {
                                TownBadge(
                                    text: TownL10n.formatted("helpers_status_sources", language: language, helper.sourceCount),
                                    tint: colors.inkSecondary,
                                    background: colors.muted
                                )
                            }
                            if !helper.recoveredDrafts.isEmpty {
                                TownBadge(
                                    text: TownL10n.formatted("helpers_status_recovered_drafts", language: language, helper.recoveredDrafts.count),
                                    tint: colors.warnText,
                                    background: colors.warnSoft
                                )
                            }
                        }
                    }
                }
            }
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Archived Helpers View

public struct ArchivedHelpersView: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    @State private var searchQuery: String = ""
    @State private var restoreTarget: HelperDTO?
    @State private var reuseTarget: HelperDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: HelpersController { store.helpersController }
    private var lang: AppLanguagePreference { store.languagePreference }

    private var filteredArchived: [HelperDTO] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return ctrl.archivedHelpers.filter { h in
            guard !q.isEmpty else { return true }
            return h.name.lowercased().contains(q)
                || h.description.lowercased().contains(q)
                || h.latestSummary.lowercased().contains(q)
        }
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Button {
                    store.popMoreNavigation()
                } label: {
                    TownIcon(.townBack, size: 18, tint: colors.ink)
                        .frame(width: 36, height: 36)
                }
                .buttonStyle(.plain)
                Text(TownL10n.string("helpers_archived_section", language: lang))
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            TownHairline()

            ScrollView {
                LazyVStack(spacing: 12) {
                    TownLabeledTextField(
                        placeholder: TownL10n.string("helpers_search_placeholder", language: lang),
                        text: $searchQuery,
                        leadingIcon: .townSearch
                    )

                    if filteredArchived.isEmpty {
                        TownEmptyState(
                            icon: .townArchive,
                            title: TownL10n.string("helpers_archived_empty_title", language: lang),
                            subtitle: TownL10n.string("helpers_archived_empty_body", language: lang)
                        )
                    } else {
                        ForEach(filteredArchived) { helper in
                            TownCard {
                                VStack(alignment: .leading, spacing: 10) {
                                    Button {
                                        store.openHelperDetail(helper.id)
                                    } label: {
                                        HStack(spacing: 12) {
                                            TownAgentAvatarView(
                                                spec: HelperUIFormatters.avatarSpec(for: helper, avatars: ctrl.actorAvatars),
                                                size: 40
                                            )
                                            .opacity(0.7)
                                            VStack(alignment: .leading, spacing: 3) {
                                                Text(helper.name)
                                                    .font(TownTypography.cardTitle)
                                                    .foregroundStyle(colors.ink)
                                                Text(helper.latestSummary.isEmpty ? helper.description : helper.latestSummary)
                                                    .font(TownTypography.meta)
                                                    .foregroundStyle(colors.inkMuted)
                                                    .lineLimit(2)
                                            }
                                            Spacer()
                                            TownIcon(.townChevronRight, size: 13, tint: colors.inkMuted)
                                        }
                                    }
                                    .buttonStyle(.plain)

                                    HStack(spacing: 8) {
                                        TownCompactButton(
                                            label: TownL10n.string("helpers_action_restore", language: lang),
                                            primary: true
                                        ) {
                                            restoreTarget = helper
                                        }
                                        if !helper.confirmedLessons.isEmpty {
                                            TownCompactButton(
                                                label: TownL10n.string("helpers_action_reuse_lessons", language: lang)
                                            ) {
                                                reuseTarget = helper
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .sheet(item: $restoreTarget) { helper in
            RestoreHelperSheet(store: store, helper: helper) {
                restoreTarget = nil
            }
            .presentationDetents([.medium])
        }
        .sheet(item: $reuseTarget) { helper in
            ReuseLessonsSheet(store: store, sourceHelper: helper) { created in
                reuseTarget = nil
                if let created { store.openHelperDetail(created.id) }
            }
            .presentationDetents([.large])
        }
    }
}
