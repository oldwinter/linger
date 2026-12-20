import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Pocket Command Center for `herdr` / `herdr-core` Terminals matching Android `TerminalsScreen.kt`:
/// - Multi-computer picker + remote SSH machine filter chips
/// - Collapsible search bar, underline status tabs (`All`, `Blocked`, `Running`, `Idle`), herdr summary strip
/// - Rich terminal cards (blocked obsidian prompt preview, OSC progress bar, badges)
/// - Clear Offline / Not Connected / Unavailable empty states with safe return path
/// - Native `TerminalLaunchSheet` (templates / Quick CLI presets / custom command)
public struct TerminalsListView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: TerminalsController { store.terminalsController }
    private var counts: TerminalStatusCounts { ctrl.statusCounts }

    private var statusTabs: [TownUnderlineTabItem] {
        [
            TownUnderlineTabItem(id: TerminalStatusFilter.all.key, label: TownL10n.string("terminals_filter_all", language: language), count: counts.all > 0 ? counts.all : nil),
            TownUnderlineTabItem(id: TerminalStatusFilter.blocked.key, label: TownL10n.string("terminals_filter_blocked", language: language), count: counts.blocked > 0 ? counts.blocked : nil),
            TownUnderlineTabItem(id: TerminalStatusFilter.running.key, label: TownL10n.string("terminals_filter_running", language: language), count: counts.running > 0 ? counts.running : nil),
            TownUnderlineTabItem(id: TerminalStatusFilter.idle.key, label: TownL10n.string("terminals_filter_idle", language: language), count: counts.idle > 0 ? counts.idle : nil),
        ]
    }

    public var body: some View {
        VStack(spacing: 0) {
            topBar
            TownHairline()

            if ctrl.searchOpen {
                TownLabeledTextField(
                    placeholder: TownL10n.string("terminals_search_placeholder", language: language),
                    text: Bindable(ctrl).searchQuery,
                    leadingIcon: .townSearch
                )
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                TownHairline()
            }

            if showUnavailableState {
                unavailableBody
            } else {
                if ctrl.computers.count > 1 || ctrl.machineOptions.count > 2 {
                    computerAndMachineStrip
                    TownHairline()
                }

                TownUnderlineTabs(
                    items: statusTabs,
                    selectedId: ctrl.statusFilter.key
                ) { nextKey in
                    ctrl.statusFilter = TerminalStatusFilter.fromKey(nextKey)
                }

                terminalsBody
            }
        }
        .background(colors.canvasFlush.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: "\(store.activeHostProfile?.id ?? "")-\(store.isEffectivelyOffline)") {
            await ctrl.loadList(pullToRefresh: false)
        }
        .sheet(isPresented: Bindable(ctrl).launchOpen) {
            TerminalLaunchSheet(ctrl: ctrl) { launched in
                store.openTerminalDetail(
                    address: launched.address,
                    computerId: launched.computerId,
                    preferConversation: false
                )
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    private var showUnavailableState: Bool {
        ctrl.notConnected || ctrl.computerOffline || (!ctrl.available && ctrl.terminals.isEmpty)
    }

    // MARK: - Top Bar

    private var topBar: some View {
        HStack(spacing: 4) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("common_back", language: language)
            ) {
                store.popMoreNavigation()
            }

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(TownL10n.string("terminals_title", language: language))
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if counts.blocked > 0 && !showUnavailableState {
                        TownBadge(
                            label: "\(counts.blocked)",
                            dotColor: colors.dangerDot,
                            background: colors.dangerSoft,
                            foreground: colors.danger
                        )
                    }
                    if ctrl.isDemo {
                        TownBadge(label: TownL10n.string("workspace_demo_badge", language: language))
                    }
                }
                if let computer = ctrl.activeComputer {
                    Text(computer.label)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            if !showUnavailableState {
                TownCompactIconButton(
                    icon: ctrl.searchOpen ? .townClose : .townSearch,
                    accessibilityLabel: TownL10n.string("terminals_search_a11y", language: language)
                ) {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        ctrl.toggleSearch()
                    }
                }
                TownCompactIconButton(
                    icon: .townPlus,
                    accessibilityLabel: TownL10n.string("terminals_launch_btn", language: language)
                ) {
                    ctrl.openLaunchSheet()
                }
            }

            TownCompactIconButton(
                icon: .townRefresh,
                accessibilityLabel: TownL10n.string("common_retry", language: language)
            ) {
                Task { await ctrl.loadList(pullToRefresh: true) }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
    }

    // MARK: - Computer & Machine Filter Strip

    private var computerAndMachineStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if ctrl.computers.count > 1 {
                    Menu {
                        ForEach(ctrl.computers) { comp in
                            Button {
                                Task { await ctrl.selectComputer(comp.computerId) }
                            } label: {
                                HStack {
                                    Text(comp.label)
                                    if comp.computerId == ctrl.selectedComputerId {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(ctrl.activeComputer?.online == true ? colors.successDot : colors.dangerDot)
                                .frame(width: 6, height: 6)
                            Text(ctrl.activeComputer?.label ?? TownL10n.string("terminals_select_computer_title", language: language))
                                .font(TownTypography.badge.weight(.semibold))
                                .foregroundStyle(colors.ink)
                            TownIcon(.townChevronDown, size: 11, tint: colors.inkMuted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            Capsule()
                                .fill(colors.muted)
                                .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
                        )
                    }
                    .accessibilityLabel(
                        TownL10n.format(
                            "terminals_select_computer_a11y",
                            language: language,
                            ctrl.activeComputer?.label ?? ""
                        )
                    )
                }

                ForEach(ctrl.machineOptions) { opt in
                    let label: String = {
                        switch opt.id {
                        case TerminalsLogic.machineAll:
                            return TownL10n.string("terminals_machine_all", language: language)
                        case TerminalsLogic.machineLocal:
                            return TownL10n.string("terminals_machine_local", language: language)
                        default:
                            return opt.name
                        }
                    }()
                    TownFilterChip(
                        label: label,
                        selected: ctrl.machineFilter == opt.id,
                        dotColor: opt.isRemote ? (opt.online ? colors.successDot : colors.dangerDot) : nil
                    ) {
                        ctrl.machineFilter = opt.id
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }

    // MARK: - List Body & Cards

    private var terminalsBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let err = ctrl.syncError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true) {
                        ctrl.syncError = nil
                    }
                }

                if let core = ctrl.coreStatus {
                    let summary: String = {
                        if core.version.isEmpty {
                            return TownL10n.format(
                                "terminals_core_summary_no_ver",
                                language: language,
                                Int64(core.liveCount),
                                Int64(core.blockedCount),
                                Int64(core.workingCount)
                            )
                        }
                        return TownL10n.format(
                            "terminals_core_summary",
                            language: language,
                            core.version,
                            Int64(core.liveCount),
                            Int64(core.blockedCount),
                            Int64(core.workingCount)
                        )
                    }()
                    Text(summary)
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                        .padding(.horizontal, 2)
                }

                if ctrl.loading && !ctrl.loaded {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text(TownL10n.string("ops_models_loading", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 36)
                } else if ctrl.filteredTerminals.isEmpty {
                    let hasFilters = ctrl.statusFilter != .all || ctrl.machineFilter != TerminalsLogic.machineAll || !ctrl.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    TownEmptyState(
                        icon: .townTerminal,
                        title: TownL10n.string(hasFilters ? "terminals_empty_filtered_title" : "terminals_empty_none_title", language: language),
                        subtitle: TownL10n.string(hasFilters ? "terminals_empty_filtered_body" : "terminals_empty_none_body", language: language),
                        actionLabel: TownL10n.string(hasFilters ? "terminals_empty_show_all" : "terminals_launch_btn", language: language)
                    ) {
                        if hasFilters {
                            ctrl.resetFilters()
                        } else {
                            ctrl.openLaunchSheet()
                        }
                    }
                    .padding(.top, 20)
                } else {
                    ForEach(ctrl.filteredTerminals) { term in
                        terminalCard(term)
                    }
                }

                Spacer(minLength: 28)
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
        }
        .refreshable {
            await ctrl.loadList(pullToRefresh: true)
        }
    }

    private func terminalCard(_ term: TerminalItemDTO) -> some View {
        let statusVisual = terminalStatusVisual(term)
        return Button {
            store.openTerminalDetail(
                address: term.address,
                computerId: ctrl.selectedComputerId,
                preferConversation: false
            )
        } label: {
            TownCard(
                padding: 13,
                borderColor: term.isStatusBlocked ? colors.danger.opacity(0.45) : colors.borderHairline
            ) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .top, spacing: 8) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(term.resolvedDisplayName)
                                .font(TownTypography.cardTitle)
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            let meta = [
                                term.resolvedApp,
                                term.resolvedMachine.isEmpty ? TownL10n.string("terminals_machine_local", language: language) : term.resolvedMachine,
                                term.cwd,
                            ].filter { !$0.isEmpty }.joined(separator: " · ")
                            if !meta.isEmpty {
                                Text(meta)
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }

                        Spacer(minLength: 4)

                        TownBadge(
                            label: statusVisual.label,
                            dotColor: statusVisual.dot,
                            background: statusVisual.bg,
                            foreground: statusVisual.fg
                        )
                    }

                    if let pct = term.resolvedProgress, !term.isStatusFinished {
                        ProgressView(value: Double(pct), total: 100.0)
                            .tint(term.isStatusBlocked ? colors.danger : colors.info)
                    }

                    let previewText = term.resolvedPreview.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !previewText.isEmpty {
                        Text(previewText)
                            .font(TownTypography.code)
                            .foregroundStyle(colors.codePlateInk)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .fill(colors.codePlateBg)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                            .stroke(term.isStatusBlocked ? colors.danger.opacity(0.45) : colors.codePlateBorder, lineWidth: 0.75)
                                    )
                            )
                    }

                    HStack(spacing: 6) {
                        if let kindLabel = blockKindBadge(term.status?.kind) {
                            TownBadge(
                                label: kindLabel,
                                dotColor: colors.warn,
                                background: colors.warnSoft,
                                foreground: colors.warnText
                            )
                        }
                        if !term.roomLabel.isEmpty {
                            TownBadge(label: TownL10n.format("terminals_list_room_badge", language: language, term.roomLabel))
                        }
                        if !term.workItemLabel.isEmpty {
                            TownBadge(label: TownL10n.format("terminals_list_work_item_badge", language: language, term.workItemLabel))
                        }
                        if term.keep {
                            TownBadge(label: TownL10n.string("terminals_list_keep_badge", language: language))
                        }
                        if let code = term.exitCode, term.isStatusFinished {
                            TownBadge(
                                label: TownL10n.format("terminals_list_exit_code", language: language, Int64(code)),
                                dotColor: code == 0 ? colors.successDot : colors.dangerDot
                            )
                        }
                        Spacer()
                        Text(TownL10n.string("terminals_list_inspect", language: language))
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.info)
                    }
                }
            }
        }
        .buttonStyle(.plain)
    }

    // MARK: - Clear Offline / Unavailable State with Safe Return Path

    private var unavailableBody: some View {
        ScrollView {
            VStack(spacing: 14) {
                let title: String = {
                    if ctrl.notConnected {
                        return TownL10n.string("terminals_empty_connect_title", language: language)
                    }
                    return TownL10n.string("terminals_empty_unavailable_title", language: language)
                }()
                let subtitle: String = {
                    if ctrl.notConnected {
                        return TownL10n.string("terminals_empty_connect_body", language: language)
                    }
                    if ctrl.computerOffline {
                        return TownL10n.string("terminals_empty_offline_body", language: language)
                    }
                    if !ctrl.unavailableReason.isEmpty {
                        return ctrl.unavailableReason
                    }
                    return TownL10n.string("terminals_empty_unavailable_body", language: language)
                }()

                TownEmptyState(
                    icon: .townTerminal,
                    title: title,
                    subtitle: subtitle,
                    actionLabel: TownL10n.string("common_retry", language: language)
                ) {
                    Task { await ctrl.loadList(pullToRefresh: true) }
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

    private func terminalStatusVisual(_ term: TerminalItemDTO) -> (label: String, dot: Color, bg: Color, fg: Color) {
        if term.isStatusBlocked {
            return (TownL10n.string("terminals_status_blocked", language: language), colors.dangerDot, colors.dangerSoft, colors.danger)
        }
        if term.isStatusRunning {
            return (TownL10n.string("terminals_status_running", language: language), colors.infoDot, colors.muted, colors.info)
        }
        if term.isStatusFinished {
            let err = (term.exitCode ?? 0) != 0
            return (
                TownL10n.string(err ? "terminals_status_error" : "terminals_status_done", language: language),
                err ? colors.dangerDot : colors.successDot,
                err ? colors.dangerSoft : colors.successSoft,
                err ? colors.danger : colors.successText
            )
        }
        return (TownL10n.string("terminals_status_idle", language: language), colors.successDot, colors.muted, colors.inkSecondary)
    }

    private func blockKindBadge(_ raw: String?) -> String? {
        switch (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "permission", "destructive", "confirm_destructive":
            return TownL10n.string("terminals_block_kind_permission", language: language)
        case "auth":
            return TownL10n.string("terminals_block_kind_auth", language: language)
        case "question":
            return TownL10n.string("terminals_block_kind_question", language: language)
        default:
            return nil
        }
    }
}

// MARK: - Launch Terminal Sheet

struct TerminalLaunchSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var ctrl: TerminalsController
    let onLaunched: ((address: String, computerId: String)) -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("terminals_launch_sheet_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    if let err = ctrl.launchError, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true) {
                            ctrl.launchError = nil
                        }
                    }

                    TownSegmentedPill(
                        options: [
                            (TerminalLaunchMode.preset.rawValue, TownL10n.string("terminals_launch_mode_preset", language: language)),
                            (TerminalLaunchMode.command.rawValue, TownL10n.string("terminals_launch_mode_command", language: language)),
                        ],
                        selectedKey: ctrl.launchMode.rawValue
                    ) { raw in
                        if let mode = TerminalLaunchMode(rawValue: raw) {
                            ctrl.launchMode = mode
                            ctrl.launchError = nil
                        }
                    }

                    if ctrl.launchMode == .preset {
                        if !ctrl.templates.isEmpty {
                            Text(TownL10n.string("terminals_launch_templates_label", language: language))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)
                            TownFlowLayout(spacing: 8, lineSpacing: 8) {
                                ForEach(ctrl.templates) { tpl in
                                    TownFilterChip(
                                        label: tpl.name,
                                        selected: ctrl.launchSelectedTemplate == tpl.name
                                    ) {
                                        ctrl.launchSelectedTemplate = tpl.name
                                        ctrl.launchSelectedQuickPresetId = ""
                                    }
                                }
                            }
                        }

                        Text(TownL10n.string("terminals_launch_cli_presets_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TownFlowLayout(spacing: 8, lineSpacing: 8) {
                            ForEach(TerminalsLogic.quickCliPresets) { preset in
                                TownFilterChip(
                                    label: preset.label,
                                    selected: ctrl.launchSelectedQuickPresetId == preset.id
                                ) {
                                    ctrl.launchSelectedQuickPresetId = preset.id
                                    ctrl.launchSelectedTemplate = ""
                                }
                            }
                        }

                        TownLabeledTextField(
                            label: TownL10n.string("terminals_launch_task_label", language: language),
                            placeholder: TownL10n.string("terminals_launch_task_placeholder", language: language),
                            text: Bindable(ctrl).launchTask,
                            autocapitalization: .sentences
                        )
                    } else {
                        TownLabeledTextField(
                            label: TownL10n.string("terminals_launch_cmd_label", language: language),
                            placeholder: TownL10n.string("terminals_launch_cmd_placeholder", language: language),
                            text: Bindable(ctrl).launchCommand,
                            monospaced: true
                        )
                    }

                    if !ctrl.machines.isEmpty {
                        Text(TownL10n.string("terminals_launch_machine_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                TownFilterChip(
                                    label: TownL10n.string("terminals_machine_local", language: language),
                                    selected: ctrl.launchMachineId.isEmpty
                                ) {
                                    ctrl.launchMachineId = ""
                                }
                                ForEach(ctrl.machines) { mach in
                                    TownFilterChip(
                                        label: mach.name,
                                        selected: ctrl.launchMachineId == mach.name,
                                        dotColor: mach.online ? colors.successDot : colors.dangerDot
                                    ) {
                                        ctrl.launchMachineId = mach.name
                                    }
                                }
                            }
                        }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("terminals_launch_cwd_label", language: language),
                        placeholder: TownL10n.string("terminals_launch_cwd_placeholder", language: language),
                        text: Bindable(ctrl).launchCwd,
                        monospaced: true
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("terminals_launch_name_label", language: language),
                        placeholder: TownL10n.string("terminals_launch_name_placeholder", language: language),
                        text: Bindable(ctrl).launchName
                    )

                    Text(TownL10n.string("terminals_launch_defaults_hint", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)

                    TownPrimaryButton(
                        label: TownL10n.string(
                            ctrl.launchBusy ? "terminals_launching" : "terminals_launch_btn",
                            language: language
                        ),
                        leadingIcon: .townTerminal,
                        loading: ctrl.launchBusy
                    ) {
                        Task {
                            if let launched = await ctrl.submitLaunch() {
                                onLaunched(launched)
                            }
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("terminals_launch_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("common_cancel", language: language)) {
                        ctrl.closeLaunchSheet()
                    }
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
}
