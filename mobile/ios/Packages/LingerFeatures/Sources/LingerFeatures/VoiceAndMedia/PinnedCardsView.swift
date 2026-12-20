import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Pinned Cards wall (strict parity with Android `PinnedCardsScreen.kt` & `CommuteSheet.kt`, PR #543):
/// - Calm Graphite Workbench restraint: hairline card borders, zero loud glows or noisy badges
/// - All / Desktop Pinned filter pills + live search + capacity readout
/// - Adaptive 1-column / 2-column grid with Compact / Medium / Wide presets
/// - Semantic metric tiles (`Neutral` / `Positive` / `Warning` / `Danger`)
/// - Full CRUD via Go `corebridge` (`pinned.list` / `create` / `update` / `delete` / `briefing`)
/// - Desktop floating pin ceiling enforcement & Commute Briefing tear-off sheet with live audio preview
public struct PinnedCardsView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.horizontalSizeClass) private var sizeClass

    @Bindable public var store: LingerAppStore

    @State private var showCreateEditor = false
    @State private var editingCard: PinnedWidgetDTO?
    @State private var commuteEditingCard: PinnedWidgetDTO?
    @State private var showNewCommuteSheet = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: CompanionSurfacesController { store.companionSurfacesController }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            filterAndSearchStrip

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let err = ctrl.pinnedError, !err.isEmpty {
                        HStack(spacing: 8) {
                            TownIcon(.townAlert, size: 15, tint: colors.danger)
                            Text(err)
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.danger)
                            Spacer()
                        }
                        .padding(12)
                        .background(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous).fill(colors.dangerSoft))
                    }

                    if ctrl.pinnedLoading && ctrl.pinnedItems.isEmpty {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(TownL10n.string("common_loading", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                        .background(cardSurface)
                    } else if ctrl.visiblePinnedItems.isEmpty {
                        emptyStateCard
                    } else {
                        cardsGrid
                    }

                    Spacer(minLength: 24)
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
            }
            .refreshable {
                await ctrl.loadPinnedCards(refresh: true)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .task {
            if !ctrl.pinnedLoaded {
                await ctrl.loadPinnedCards(refresh: true)
            }
            if store.commuteCreationTarget != nil {
                showNewCommuteSheet = true
            }
            if store.debugOpenPinnedCardEditor {
                store.debugOpenPinnedCardEditor = false
                if let first = ctrl.pinnedItems.first {
                    editingCard = first
                } else {
                    showCreateEditor = true
                }
            }
        }
        .sheet(isPresented: $showCreateEditor) {
            PinnedCardEditorSheet(
                store: store,
                existingCard: nil
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $editingCard) { card in
            PinnedCardEditorSheet(
                store: store,
                existingCard: card
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $commuteEditingCard) { card in
            CommuteSheetView(
                store: store,
                existingCard: card,
                sourceRoomId: card.sourceRoomId,
                sourceMessageId: card.sourceMessageId
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $showNewCommuteSheet, onDismiss: {
            store.commuteCreationTarget = nil
        }) {
            let target = store.commuteCreationTarget
            CommuteSheetView(
                store: store,
                existingCard: nil,
                sourceRoomId: target?.roomId ?? store.roomsScope.rooms.first?.id ?? "",
                sourceMessageId: target?.messageId ?? ""
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    // MARK: - Header & Filter Bar

    private var headerBar: some View {
        HStack(spacing: 4) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("companion_back_a11y", language: language)
            ) {
                store.popMoreNavigation()
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(TownL10n.string("companion_pinned_title", language: language))
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Text(
                    TownL10n.format(
                        "companion_pinned_capacity",
                        language: language,
                        Int64(ctrl.pinnedItems.count),
                        Int64(ctrl.pinnedMaxWidgets),
                        Int64(ctrl.pinnedDesktopCount),
                        Int64(ctrl.pinnedMaxDesktopPinned)
                    )
                )
                .font(TownTypography.badge)
                .monospacedDigit()
                .foregroundStyle(colors.inkMuted)
                .lineLimit(1)
            }

            Spacer(minLength: 4)

            TownCompactIconButton(
                icon: .townPlus,
                accessibilityLabel: TownL10n.string("companion_pinned_create_a11y", language: language)
            ) {
                showCreateEditor = true
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(colors.canvas)
    }

    private var filterAndSearchStrip: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                filterPill(
                    title: TownL10n.format(
                        "companion_pinned_filter_all",
                        language: language,
                        Int64(ctrl.pinnedItems.count)
                    ),
                    selected: ctrl.pinnedFilter == .all
                ) {
                    ctrl.pinnedFilter = .all
                }
                filterPill(
                    title: TownL10n.format(
                        "companion_pinned_filter_desktop",
                        language: language,
                        Int64(ctrl.pinnedDesktopCount),
                        Int64(ctrl.pinnedMaxDesktopPinned)
                    ),
                    selected: ctrl.pinnedFilter == .desktop
                ) {
                    ctrl.pinnedFilter = .desktop
                }
                Spacer()
            }

            HStack(spacing: 8) {
                TownIcon(.townSearch, size: 15, tint: colors.inkMuted)
                TextField(
                    TownL10n.string("ios_w8_pinned_search_placeholder", language: language),
                    text: Binding(
                        get: { ctrl.pinnedSearchQuery },
                        set: { ctrl.pinnedSearchQuery = $0 }
                    )
                )
                .font(TownTypography.meta)
                .foregroundStyle(colors.ink)
                if !ctrl.pinnedSearchQuery.isEmpty {
                    Button {
                        ctrl.pinnedSearchQuery = ""
                    } label: {
                        TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(colors.muted))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
    }

    private func filterPill(title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(TownTypography.badge.weight(selected ? .semibold : .medium))
                .monospacedDigit()
                .lineLimit(1)
                .foregroundStyle(selected ? colors.onPrimary : colors.inkSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Capsule().fill(selected ? colors.ink : colors.muted))
        }
        .buttonStyle(.plain)
    }

    // MARK: - Cards Grid

    private var cardsGrid: some View {
        let columnsCount = sizeClass == .regular ? 2 : 1
        let gridCols = Array(repeating: GridItem(.flexible(), spacing: 12, alignment: .top), count: columnsCount)

        return LazyVGrid(columns: gridCols, spacing: 12) {
            ForEach(ctrl.visiblePinnedItems) { card in
                pinnedCardView(card)
            }
        }
    }

    private func pinnedCardView(_ card: PinnedWidgetDTO) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(card.title)
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)

                    HStack(spacing: 6) {
                        TownBadge(label: sizeLabel(card.resolvedSizePreset))
                        if card.desktopPinned {
                            TownBadge(
                                label: TownL10n.string("companion_pinned_desktop_badge", language: language),
                                dotColor: colors.successDot
                            )
                        }
                        if card.summary.briefing != nil {
                            TownBadge(
                                label: TownL10n.string("ios_w8_pinned_commute_badge", language: language),
                                dotColor: colors.voiceAction
                            )
                        }
                    }
                }
                Spacer(minLength: 4)
                Button {
                    if card.summary.briefing != nil {
                        commuteEditingCard = card
                    } else {
                        editingCard = card
                    }
                } label: {
                    TownIcon(.townCompose, size: 16, tint: colors.inkMuted)
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("companion_pinned_edit_hint", language: language))
            }

            let headline = card.summary.headline.trimmingCharacters(in: .whitespacesAndNewlines)
            Text(headline.isEmpty ? TownL10n.string("companion_pinned_no_summary", language: language) : headline)
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
                .lineLimit(card.resolvedSizePreset == .compact ? 2 : 4)

            if !card.summary.metrics.isEmpty {
                let metricCols = Array(
                    repeating: GridItem(.flexible(), spacing: 8),
                    count: card.resolvedSizePreset == .wide ? min(3, card.summary.metrics.count) : min(2, card.summary.metrics.count)
                )
                LazyVGrid(columns: metricCols, spacing: 8) {
                    ForEach(Array(card.summary.metrics.enumerated()), id: \.offset) { _, metric in
                        metricTile(metric)
                    }
                }
            }

            TownHairline()

            HStack(spacing: 8) {
                if !card.sourceRoomId.isEmpty {
                    Button {
                        store.jumpToRoomFromCompanionSurface(
                            roomId: card.sourceRoomId,
                            messageId: card.sourceMessageId.isEmpty ? nil : card.sourceMessageId
                        )
                    } label: {
                        HStack(spacing: 5) {
                            TownIcon(.townRooms, size: 13, tint: colors.inkSecondary)
                            Text(TownL10n.string("companion_pinned_jump_room", language: language))
                                .font(TownTypography.badge.weight(.medium))
                                .foregroundStyle(colors.inkSecondary)
                        }
                    }
                    .buttonStyle(.plain)
                }

                Spacer(minLength: 4)

                if card.summary.briefing != nil {
                    TownCompactButton(
                        label: TownL10n.string("ios_w8_pinned_commute_play", language: language)
                    ) {
                        commuteEditingCard = card
                    }
                } else {
                    Button {
                        Task { _ = await ctrl.toggleDesktopPin(for: card) }
                    } label: {
                        HStack(spacing: 4) {
                            TownIcon(.townPin, size: 13, tint: card.desktopPinned ? colors.ink : colors.inkMuted)
                            Text(
                                TownL10n.string(
                                    card.desktopPinned ? "ios_w8_pinned_desktop_unpin_action" : "ios_w8_pinned_desktop_toggle_action",
                                    language: language
                                )
                            )
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(card.desktopPinned ? colors.ink : colors.inkMuted)
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    private func metricTile(_ metric: PinnedWidgetMetricDTO) -> some View {
        let dotColor: Color = {
            switch metric.resolvedTone {
            case .positive: return colors.successDot
            case .warning: return colors.warn
            case .danger: return colors.dangerDot
            case .neutral: return colors.inkSubtle
            }
        }()

        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 5) {
                Circle().fill(dotColor).frame(width: 6, height: 6)
                Text(metric.label)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)
            }
            Text(metric.value)
                .font(TownTypography.rowTitle.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(colors.ink)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(colors.muted)
        )
    }

    private var emptyStateCard: some View {
        let isDesktopOnly = ctrl.pinnedFilter == .desktop
        return VStack(alignment: .leading, spacing: 10) {
            Text(
                TownL10n.string(
                    isDesktopOnly ? "companion_pinned_empty_desktop_title" : "companion_pinned_empty_title",
                    language: language
                )
            )
            .font(TownTypography.rowTitle.weight(.semibold))
            .foregroundStyle(colors.ink)
            Text(
                TownL10n.string(
                    isDesktopOnly ? "companion_pinned_empty_desktop_body" : "companion_pinned_empty_body",
                    language: language
                )
            )
            .font(TownTypography.meta)
            .foregroundStyle(colors.inkSecondary)

            if !isDesktopOnly {
                TownPrimaryButton(
                    label: TownL10n.string("companion_pinned_create_cta", language: language)
                ) {
                    showCreateEditor = true
                }
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    private func sizeLabel(_ preset: PinnedWidgetSizePreset) -> String {
        switch preset {
        case .compact: return TownL10n.string("companion_pinned_size_compact", language: language)
        case .medium: return TownL10n.string("companion_pinned_size_medium", language: language)
        case .wide: return TownL10n.string("companion_pinned_size_wide", language: language)
        }
    }

    private var cardSurface: some View {
        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
            .fill(colors.surface)
            .overlay(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .stroke(colors.borderHairline, lineWidth: 0.75)
            )
    }
}

// MARK: - Pinned Card Create / Edit Modal Sheet

private struct EditableMetricRow: Identifiable {
    let id = UUID()
    var label: String
    var value: String
    var tone: PinnedWidgetMetricTone
}

private struct PinnedCardEditorSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable var store: LingerAppStore
    let existingCard: PinnedWidgetDTO?

    @State private var title = ""
    @State private var headline = ""
    @State private var sourceRoomId = ""
    @State private var sizePreset: PinnedWidgetSizePreset = .medium
    @State private var desktopPinned = false
    @State private var metrics: [EditableMetricRow] = []
    @State private var showDeleteConfirm = false

    private var ctrl: CompanionSurfacesController { store.companionSurfacesController }

    private var canToggleDesktopOn: Bool {
        PinnedCardsHelpers.canEnableDesktopPin(
            editingCard: existingCard,
            currentDesktopCount: ctrl.pinnedDesktopCount,
            maxDesktop: ctrl.pinnedMaxDesktopPinned
        )
    }

    private var hasHalfFilledMetric: Bool {
        metrics.contains { row in
            let hasLabel = !row.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let hasValue = !row.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            return hasLabel != hasValue
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(TownL10n.string("companion_pinned_field_title", language: language)) {
                    TextField(TownL10n.string("companion_pinned_field_title_placeholder", language: language), text: $title)
                }

                Section(TownL10n.string("companion_pinned_field_headline", language: language)) {
                    TextField(TownL10n.string("companion_pinned_field_headline_placeholder", language: language), text: $headline, axis: .vertical)
                        .lineLimit(2 ... 4)
                }

                Section(TownL10n.string("companion_pinned_field_size", language: language)) {
                    Picker(TownL10n.string("companion_pinned_field_size", language: language), selection: $sizePreset) {
                        Text(TownL10n.string("companion_pinned_size_compact", language: language)).tag(PinnedWidgetSizePreset.compact)
                        Text(TownL10n.string("companion_pinned_size_medium", language: language)).tag(PinnedWidgetSizePreset.medium)
                        Text(TownL10n.string("companion_pinned_size_wide", language: language)).tag(PinnedWidgetSizePreset.wide)
                    }
                    .pickerStyle(.segmented)

                    Toggle(isOn: $desktopPinned) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(TownL10n.string("companion_pinned_desktop_toggle", language: language))
                            Text(
                                canToggleDesktopOn || desktopPinned
                                    ? TownL10n.string("companion_pinned_desktop_toggle_sub", language: language)
                                    : TownL10n.format(
                                        "companion_pinned_desktop_limit_reached",
                                        language: language,
                                        Int64(ctrl.pinnedDesktopCount),
                                        Int64(ctrl.pinnedMaxDesktopPinned)
                                    )
                            )
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        }
                    }
                    .disabled(!desktopPinned && !canToggleDesktopOn)
                }

                if existingCard == nil && !store.roomsScope.rooms.isEmpty {
                    Section(TownL10n.string("companion_pinned_field_room", language: language)) {
                        Picker(TownL10n.string("companion_pinned_field_room", language: language), selection: $sourceRoomId) {
                            Text("—").tag("")
                            ForEach(store.roomsScope.rooms.filter { !$0.isArchived }) { room in
                                Text(room.name).tag(room.id)
                            }
                        }
                    }
                }

                Section(
                    header: Text(TownL10n.string("companion_pinned_field_metrics", language: language)),
                    footer: Group {
                        if hasHalfFilledMetric {
                            Text(TownL10n.string("companion_pinned_metric_incomplete_warn", language: language))
                                .foregroundStyle(colors.warnText)
                        }
                    }
                ) {
                    ForEach($metrics) { $row in
                        VStack(spacing: 6) {
                            HStack {
                                TextField(TownL10n.string("companion_pinned_metric_label_placeholder", language: language), text: $row.label)
                                TextField(TownL10n.string("companion_pinned_metric_value_placeholder", language: language), text: $row.value)
                                    .multilineTextAlignment(.trailing)
                            }
                            HStack {
                                Picker("", selection: $row.tone) {
                                    Text(TownL10n.string("companion_pinned_tone_neutral", language: language)).tag(PinnedWidgetMetricTone.neutral)
                                    Text(TownL10n.string("companion_pinned_tone_positive", language: language)).tag(PinnedWidgetMetricTone.positive)
                                    Text(TownL10n.string("companion_pinned_tone_warning", language: language)).tag(PinnedWidgetMetricTone.warning)
                                    Text(TownL10n.string("companion_pinned_tone_danger", language: language)).tag(PinnedWidgetMetricTone.danger)
                                }
                                .pickerStyle(.segmented)
                                Button(role: .destructive) {
                                    metrics.removeAll { $0.id == row.id }
                                } label: {
                                    TownIcon(.townTrash, size: 15, tint: colors.danger)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(TownL10n.string("companion_pinned_remove_metric_a11y", language: language))
                            }
                        }
                        .padding(.vertical, 4)
                    }

                    if metrics.count < 4 {
                        Button(TownL10n.string("companion_pinned_add_metric", language: language)) {
                            metrics.append(EditableMetricRow(label: "", value: "", tone: .neutral))
                        }
                    }
                }

                if existingCard != nil {
                    Section {
                        Button(TownL10n.string("companion_pinned_delete_btn", language: language), role: .destructive) {
                            showDeleteConfirm = true
                        }
                    }
                }
            }
            .navigationTitle(
                TownL10n.string(
                    existingCard == nil ? "companion_pinned_sheet_create" : "companion_pinned_sheet_edit",
                    language: language
                )
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("common_cancel", language: language)) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(
                        TownL10n.string(
                            existingCard == nil ? "companion_pinned_create_btn" : "companion_pinned_save_btn",
                            language: language
                        )
                    ) {
                        saveCard()
                    }
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || ctrl.pinnedMutating)
                }
            }
            .onAppear {
                if let card = existingCard {
                    title = card.title
                    headline = card.summary.headline
                    sourceRoomId = card.sourceRoomId
                    sizePreset = card.resolvedSizePreset
                    desktopPinned = card.desktopPinned
                    metrics = card.summary.metrics.map {
                        EditableMetricRow(label: $0.label, value: $0.value, tone: $0.resolvedTone)
                    }
                } else {
                    sourceRoomId = store.roomsScope.rooms.first(where: { !$0.isArchived })?.id ?? ""
                }
            }
            .confirmationDialog(
                TownL10n.string("companion_pinned_delete_confirm_title", language: language),
                isPresented: $showDeleteConfirm,
                titleVisibility: .visible
            ) {
                Button(TownL10n.string("companion_pinned_delete_btn", language: language), role: .destructive) {
                    guard let card = existingCard else { return }
                    Task {
                        if await ctrl.deletePinnedCard(widgetId: card.id, expectedUpdatedAt: card.updatedAt) {
                            dismiss()
                        }
                    }
                }
                Button(TownL10n.string("common_cancel", language: language), role: .cancel) {}
            } message: {
                Text(TownL10n.string("companion_pinned_delete_confirm_body", language: language))
            }
        }
    }

    private func saveCard() {
        let dtoMetrics = metrics.map {
            PinnedWidgetMetricDTO(label: $0.label, value: $0.value, tone: $0.tone.wire)
        }
        Task {
            let ok: Bool
            if let card = existingCard {
                ok = await ctrl.updatePinnedCard(
                    widgetId: card.id,
                    title: title,
                    headline: headline,
                    sizePreset: sizePreset,
                    desktopPinned: desktopPinned,
                    metrics: dtoMetrics
                )
            } else {
                ok = await ctrl.createPinnedCard(
                    title: title,
                    headline: headline,
                    sourceRoomId: sourceRoomId,
                    sizePreset: sizePreset,
                    desktopPinned: desktopPinned,
                    metrics: dtoMetrics
                )
            }
            if ok { dismiss() }
        }
    }
}

// MARK: - Commute Briefing Tear-Off Sheet (1:1 parity with Android CommuteSheet.kt)

private struct CommuteSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable var store: LingerAppStore
    let existingCard: PinnedWidgetDTO?
    let sourceRoomId: String
    let sourceMessageId: String

    @State private var title = ""
    @State private var days: Double = 3
    @State private var seconds: Double = 120
    @State private var selectedRoomIds: Set<String> = []
    @State private var outline: CommuteOutlineDTO?
    @State private var loadingOutline = false
    @State private var playingIndex: Int?

    private var ctrl: CompanionSurfacesController { store.companionSurfacesController }

    private var availableRooms: [RoomListItemDTO] {
        store.roomsScope.rooms.filter { !$0.isArchived }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(TownL10n.string("commute_title", language: language)) {
                    TextField(TownL10n.string("commute_title", language: language), text: $title)

                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(TownL10n.string("commute_days", language: language))
                            Spacer()
                            Text("\(Int(days)) d").monospacedDigit().foregroundStyle(colors.inkMuted)
                        }
                        Slider(value: $days, in: 1 ... 14, step: 1)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(TownL10n.string("commute_seconds", language: language))
                            Spacer()
                            Text("\(Int(seconds / 60)) min").monospacedDigit().foregroundStyle(colors.inkMuted)
                        }
                        Slider(value: $seconds, in: 60 ... 1800, step: 60)
                        HStack(spacing: 8) {
                            TownCompactButton(label: TownL10n.string("commute_short", language: language)) {
                                seconds = 120
                            }
                            TownCompactButton(label: TownL10n.string("commute_long", language: language)) {
                                seconds = 600
                            }
                        }
                    }
                }

                Section(TownL10n.string("commute_sources", language: language)) {
                    ForEach(availableRooms) { room in
                        Toggle(
                            room.name,
                            isOn: Binding(
                                get: { selectedRoomIds.contains(room.id) },
                                set: { on in
                                    if on { selectedRoomIds.insert(room.id) } else { selectedRoomIds.remove(room.id) }
                                }
                            )
                        )
                    }
                }

                if let card = existingCard {
                    Section(TownL10n.string("ios_w8_pinned_commute_preview_heading", language: language)) {
                        Button(TownL10n.string("commute_generate", language: language)) {
                            Task { await loadPreview(for: card) }
                        }
                        .disabled(loadingOutline || selectedRoomIds.isEmpty)

                        if loadingOutline {
                            ProgressView()
                        } else if let outline {
                            if outline.outline.isEmpty {
                                Text(TownL10n.string("commute_empty", language: language))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            } else {
                                ForEach(Array(outline.outline.enumerated()), id: \.offset) { idx, line in
                                    HStack {
                                        Text(line)
                                            .font(TownTypography.rowTitle)
                                            .foregroundStyle(colors.ink)
                                        Spacer()
                                        Button(
                                            TownL10n.string(
                                                playingIndex == idx ? "ios_w8_pinned_commute_stop" : "ios_w8_pinned_commute_play",
                                                language: language
                                            )
                                        ) {
                                            toggleCommuteItemAudio(card: card, outline: outline, index: idx)
                                        }
                                        .buttonStyle(.bordered)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(TownL10n.string("commute_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("common_cancel", language: language)) {
                        ctrl.stopCommuteAudio()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("companion_pinned_save_btn", language: language)) {
                        saveCommute()
                    }
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selectedRoomIds.isEmpty || ctrl.pinnedMutating)
                }
            }
            .onAppear {
                if let card = existingCard, let settings = card.summary.briefing {
                    title = card.title
                    days = Double(settings.days)
                    seconds = Double(settings.seconds)
                    selectedRoomIds = Set(settings.roomIds)
                } else {
                    title = TownL10n.string("commute_title", language: language)
                    if !sourceRoomId.isEmpty {
                        selectedRoomIds = [sourceRoomId]
                    } else if let first = availableRooms.first {
                        selectedRoomIds = [first.id]
                    }
                }
            }
            .onDisappear {
                ctrl.stopCommuteAudio()
            }
        }
    }

    private func loadPreview(for card: PinnedWidgetDTO) async {
        loadingOutline = true
        defer { loadingOutline = false }
        let previewSettings = CommuteSettingsDTO(
            days: Int(days),
            seconds: Int(seconds),
            roomIds: Array(selectedRoomIds).sorted()
        )
        outline = await ctrl.renderCommute(card: card, preview: previewSettings)
    }

    private func toggleCommuteItemAudio(card: PinnedWidgetDTO, outline: CommuteOutlineDTO, index: Int) {
        if playingIndex == index {
            ctrl.stopCommuteAudio()
            playingIndex = nil
            return
        }
        Task {
            let previewSettings = CommuteSettingsDTO(
                days: Int(days),
                seconds: Int(seconds),
                roomIds: Array(selectedRoomIds).sorted()
            )
            guard let withAudio = await ctrl.renderCommute(
                card: card,
                preview: previewSettings,
                outlineId: outline.outlineId,
                audioIndex: index
            ),
                  let b64 = withAudio.audioBase64,
                  let data = Data(base64Encoded: b64)
            else { return }
            playingIndex = index
            _ = ctrl.playCommuteAudioData(data) {
                playingIndex = nil
            }
        }
    }

    private func saveCommute() {
        let settings = CommuteSettingsDTO(
            days: Int(days),
            seconds: Int(seconds),
            roomIds: Array(selectedRoomIds).sorted()
        )
        Task {
            let ok = await ctrl.saveCommute(
                title: title,
                settings: settings,
                card: existingCard,
                sourceMessageId: sourceMessageId.isEmpty ? nil : sourceMessageId
            )
            if ok { dismiss() }
        }
    }
}
