import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

private enum TerminalConfirmAction: Identifiable {
    case interrupt
    case kill
    case remove
    case destructiveKey(TerminalQuickKey)

    var id: String {
        switch self {
        case .interrupt: return "interrupt"
        case .kill: return "kill"
        case .remove: return "remove"
        case .destructiveKey(let k): return "key:\(k.id)"
        }
    }
}

/// Terminal Detail & Live Control View matching Android `TerminalDetailScreen.kt` + PR #1597 Conversation View:
/// - Live `terminals.output` WebSocket/polling streaming toggle + depth cycler (120/500/2000L)
/// - Seamless switch between **Terminal (Raw obsidian plate)** and **Conversation View (collapsible tool calls)**
/// - Observe-by-default explicit Take Over / Release Control guard
/// - Tactile Quick Keycap Strip (`y`, `n`, `Enter`, `Esc`, `Ctrl+C`, `Tab`, arrows + expandable extra keys)
/// - CAS prompt send + destructive confirmation dialogs (Interrupt / Kill / Remove / high-risk key)
/// - Direct jump to Workspace Browser at the terminal's working directory (`cwd`)
public struct TerminalDetailView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let address: String
    public let computerId: String
    public let preferConversation: Bool

    @State private var confirmAction: TerminalConfirmAction?
    @State private var expandedToolIds: Set<String> = []

    public init(
        store: LingerAppStore,
        address: String,
        computerId: String = "",
        preferConversation: Bool = false
    ) {
        self.store = store
        self.address = address
        self.computerId = computerId
        self.preferConversation = preferConversation
    }

    private var ctrl: TerminalsController { store.terminalsController }
    private var term: TerminalItemDTO? { ctrl.detailTerminal }
    private var displayName: String { term?.resolvedDisplayName ?? address }

    public var body: some View {
        VStack(spacing: 0) {
            detailHeader
            TownHairline()

            modeAndStreamBar
            TownHairline()

            if let t = term, t.isStatusBlocked {
                blockedBanner(t)
            } else if let pct = term?.resolvedProgress, term?.isStatusFinished != true {
                ProgressView(value: Double(pct), total: 100.0)
                    .tint(colors.info)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 4)
            }

            if let err = ctrl.detailError, !err.isEmpty {
                TownNoticeBanner(message: err, isError: true) {
                    ctrl.detailError = nil
                }
                .padding(.horizontal, 14)
                .padding(.top, 8)
            }

            if !ctrl.detailComplete && !ctrl.detailReadWhy.isEmpty {
                TownNoticeBanner(
                    message: TownL10n.format(
                        "terminals_detail_partial_hint",
                        language: language,
                        ctrl.detailReadHow.isEmpty ? "pty" : ctrl.detailReadHow,
                        ctrl.detailReadWhy
                    ),
                    isWarning: true
                )
                .padding(.horizontal, 14)
                .padding(.top, 6)
            }

            Group {
                if ctrl.detailViewMode == .conversation {
                    conversationViewBody
                } else {
                    rawTerminalBody
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            TownHairline()
            bottomControlDeck
        }
        .background(colors.canvasFlush.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: "\(address)-\(computerId)") {
            if ctrl.detailAddress != address || ctrl.detailOutput.isEmpty {
                await ctrl.openDetail(
                    address: address,
                    computerId: computerId,
                    preferConversation: preferConversation
                )
            }
        }
        .onDisappear {
            ctrl.closeDetail()
        }
        .sheet(item: $confirmAction) { action in
            confirmSheetContent(action)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
    }

    // MARK: - Header & Mode Bar

    private var detailHeader: some View {
        HStack(spacing: 4) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("common_back", language: language)
            ) {
                store.popMoreNavigation()
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(displayName)
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                let sub = [
                    term?.resolvedApp ?? "",
                    term?.resolvedMachine.isEmpty == false ? term!.resolvedMachine : TownL10n.string("terminals_machine_local", language: language),
                    term?.cwd ?? "",
                ].filter { !$0.isEmpty }.joined(separator: " · ")
                if !sub.isEmpty {
                    Text(sub)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            Spacer(minLength: 4)

            if let cwd = term?.cwd, !cwd.isEmpty {
                TownCompactIconButton(
                    icon: .townFolder,
                    accessibilityLabel: TownL10n.string("terminals_open_workspace_a11y", language: language),
                    iconSize: 18
                ) {
                    store.openWorkspaceBrowser(initialCwd: cwd)
                }
            }

            TownCompactIconButton(
                icon: .townCopy,
                accessibilityLabel: TownL10n.string("terminals_detail_copy_output", language: language),
                iconSize: 18
            ) {
                UIPasteboard.general.string = ctrl.detailOutput
                store.showToast(TownL10n.string("terminals_toast_copied", language: language))
            }

            TownCompactIconButton(
                icon: .townRefresh,
                accessibilityLabel: TownL10n.string("common_retry", language: language),
                iconSize: 18
            ) {
                Task { await ctrl.refreshDetail() }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
    }

    private var modeAndStreamBar: some View {
        HStack(spacing: 8) {
            TownSegmentedPill(
                options: [
                    (TerminalViewMode.terminal.rawValue, TownL10n.string("ios_w7_term_view_terminal", language: language)),
                    (TerminalViewMode.conversation.rawValue, TownL10n.string("ios_w7_term_view_conversation", language: language)),
                ],
                selectedKey: ctrl.detailViewMode.rawValue
            ) { raw in
                if let mode = TerminalViewMode(rawValue: raw) {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        ctrl.detailViewMode = mode
                    }
                }
            }

            Spacer(minLength: 4)

            Button {
                Task { await ctrl.toggleLiveAttach() }
            } label: {
                let isLive = ctrl.detailAttachActive
                let labelKey: String = {
                    if !isLive { return "terminals_detail_stream_off" }
                    return ctrl.detailAttachMode == "ws" ? "terminals_detail_stream_ws" : "terminals_detail_stream_poll"
                }()
                TownBadge(
                    label: TownL10n.string(labelKey, language: language),
                    dotColor: isLive ? colors.successDot : colors.inkSubtle,
                    background: isLive ? colors.successSoft : colors.muted,
                    foreground: isLive ? colors.successText : colors.inkMuted
                )
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    private func blockedBanner(_ term: TerminalItemDTO) -> some View {
        let prompt = term.status?.msg.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return HStack(alignment: .top, spacing: 8) {
            TownIcon(.townAlert, size: 15, tint: colors.danger)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                Text(TownL10n.string("terminals_detail_blocked_label", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.danger)
                Text(prompt.isEmpty ? TownL10n.string("terminals_detail_blocked_fallback", language: language) : prompt)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(colors.dangerSoft)
    }

    // MARK: - Raw Terminal Obsidian Plate

    private var rawTerminalBody: some View {
        let filtered = ctrl.filteredDetailOutput
        let lines = filtered.text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(TownL10n.format("terminals_detail_lines_count", language: language, Int64(filtered.totalLines)))
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(colors.codePlateMuted)

                Spacer()

                plateMiniButton(
                    label: TownL10n.format("terminals_detail_depth_lines", language: language, Int64(ctrl.detailReadLines))
                ) {
                    Task { await ctrl.cycleScrollbackDepth() }
                }

                plateMiniButton(
                    label: TownL10n.string(ctrl.detailWrapLines ? "terminals_detail_wrap_on" : "terminals_detail_wrap_off", language: language)
                ) {
                    ctrl.detailWrapLines.toggle()
                }

                plateMiniButton(
                    label: TownL10n.string("terminals_detail_search_btn", language: language),
                    active: ctrl.detailSearchOpen
                ) {
                    ctrl.detailSearchOpen.toggle()
                    if !ctrl.detailSearchOpen {
                        ctrl.detailSearchQuery = ""
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(colors.codePlateHeader)

            if ctrl.detailSearchOpen {
                HStack(spacing: 8) {
                    TextField(
                        TownL10n.string("terminals_detail_search_placeholder", language: language),
                        text: Bindable(ctrl).detailSearchQuery
                    )
                    .font(TownTypography.code)
                    .foregroundStyle(colors.codePlateInk)
                    .tint(colors.voiceAction)

                    Text(TownL10n.format("terminals_detail_filter_matches", language: language, Int64(filtered.matchCount)))
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(colors.codePlateMuted)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(colors.codePlateHeader.opacity(0.9))
            }

            ScrollViewReader { proxy in
                ZStack(alignment: .bottomTrailing) {
                    ScrollView([.vertical, ctrl.detailWrapLines ? [] : .horizontal]) {
                        if ctrl.detailLoading && ctrl.detailOutput.isEmpty {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small).tint(colors.codePlateInk)
                                Text(TownL10n.string("ops_models_loading", language: language))
                                    .font(TownTypography.code)
                                    .foregroundStyle(colors.codePlateMuted)
                            }
                            .padding(16)
                        } else if filtered.text.isEmpty {
                            Text(
                                TownL10n.string(
                                    ctrl.detailSearchQuery.isEmpty ? "terminals_detail_screen_empty" : "terminals_detail_filter_no_matches",
                                    language: language
                                )
                            )
                            .font(TownTypography.code)
                            .foregroundStyle(colors.codePlateMuted)
                            .padding(16)
                        } else {
                            LazyVStack(alignment: .leading, spacing: 2) {
                                ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                                    Text(line.isEmpty ? " " : line)
                                        .font(TownTypography.code)
                                        .foregroundStyle(colorForTerminalLine(line))
                                        .fixedSize(horizontal: !ctrl.detailWrapLines, vertical: true)
                                        .textSelection(.enabled)
                                        .id(idx)
                                }
                                Color.clear.frame(height: 1).id("terminal_bottom")
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .background(colors.codePlateBg)

                    Button {
                        withAnimation(.easeOut(duration: 0.18)) {
                            proxy.scrollTo("terminal_bottom", anchor: .bottom)
                        }
                    } label: {
                        Text(TownL10n.string("terminals_detail_jump_bottom", language: language))
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(colors.codePlateInk)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule()
                                    .fill(colors.codePlateHeader.opacity(0.94))
                                    .overlay(Capsule().stroke(colors.codePlateBorder, lineWidth: 0.75))
                            )
                    }
                    .buttonStyle(.plain)
                    .padding(10)
                }
                .onChange(of: ctrl.detailScrollBottomSeq) { _, _ in
                    proxy.scrollTo("terminal_bottom", anchor: .bottom)
                }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .stroke(colors.codePlateBorder, lineWidth: 0.75)
        )
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private func plateMiniButton(label: String, active: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(active ? colors.onPrimary : colors.codePlateInk)
                .padding(.horizontal, 8)
                .padding(.vertical, 3.5)
                .background(
                    Capsule()
                        .fill(active ? colors.codePlateInk : colors.codePlateBorder)
                )
        }
        .buttonStyle(.plain)
    }

    private func colorForTerminalLine(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return colors.diffAdd }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return colors.diffDel }
        if line.hasPrefix("@@") { return colors.diffHunk }
        if line.hasPrefix("❯") || line.hasPrefix("> ") { return colors.voiceAction }
        return colors.codePlateInk
    }

    // MARK: - PR #1597 Conversation View (Collapsible Tool Calls + Turns + Diffs)

    private var conversationViewBody: some View {
        let entries = ctrl.conversationEntries
        let agentName = TerminalConversationParser.formatAgentDisplayName(
            term?.resolvedApp ?? "",
            fallback: TownL10n.string("ios_w7_term_conv_assistant", language: language)
        )

        return ScrollView {
            if entries.isEmpty {
                TownEmptyState(
                    icon: .townTerminal,
                    title: TownL10n.string("ios_w7_term_view_conversation", language: language),
                    subtitle: TownL10n.string("ios_w7_term_conv_empty", language: language)
                )
                .padding(.top, 28)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(entries) { entry in
                        switch entry.kind {
                        case .user:
                            HStack {
                                Spacer(minLength: 36)
                                VStack(alignment: .trailing, spacing: 3) {
                                    Text(TownL10n.string("ios_w7_term_conv_you", language: language))
                                        .font(TownTypography.navLabel)
                                        .foregroundStyle(colors.inkMuted)
                                    Text(entry.text)
                                        .font(TownTypography.body)
                                        .foregroundStyle(colors.bubbleOwnInk)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 9)
                                        .background(
                                            RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                                                .fill(colors.bubbleOwn)
                                        )
                                }
                            }

                        case .assistant:
                            VStack(alignment: .leading, spacing: 4) {
                                Text(agentName)
                                    .font(TownTypography.badge.weight(.semibold))
                                    .foregroundStyle(colors.inkMuted)
                                TownMarkdownView(
                                    markdown: entry.text,
                                    style: .peer(colors: colors)
                                )
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                                        .fill(colors.surface)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                                                .stroke(colors.borderHairline, lineWidth: 0.75)
                                        )
                                )
                            }

                        case .tool:
                            collapsibleToolCard(entry)

                        case .diff:
                            conversationDiffCard(entry)

                        case .code:
                            Text(entry.text)
                                .font(TownTypography.code)
                                .foregroundStyle(colors.codePlateInk)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                        .fill(colors.codePlateBg)
                                )
                        }
                    }
                    Spacer(minLength: 16)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        }
    }

    private func collapsibleToolCard(_ entry: TerminalConversationEntry) -> some View {
        let isExpanded = Binding<Bool>(
            get: { expandedToolIds.contains(entry.id) },
            set: { next in
                if next { expandedToolIds.insert(entry.id) } else { expandedToolIds.remove(entry.id) }
            }
        )
        let actionKey = TerminalConversationParser.toolActionKey(for: entry.name)
        let toolLabel = actionKey.isEmpty
            ? entry.name.capitalized
            : TownL10n.string(actionKey, language: language)

        return DisclosureGroup(isExpanded: isExpanded) {
            VStack(alignment: .leading, spacing: 6) {
                let output = entry.result.trimmingCharacters(in: .whitespacesAndNewlines)
                if output.isEmpty {
                    Text(TownL10n.string("ios_w7_term_conv_no_result", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(output)
                            .font(TownTypography.code)
                            .foregroundStyle(colors.codePlateInk)
                            .textSelection(.enabled)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.codePlateBg)
                    )
                }
            }
            .padding(.top, 6)
        } label: {
            HStack(spacing: 8) {
                TownIcon(.townTerminal, size: 14, tint: colors.info)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(toolLabel)
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        if !entry.result.isEmpty && !expandedToolIds.contains(entry.id) {
                            Text(TownL10n.string("ios_w7_term_tool_step_collapsed", language: language))
                                .font(TownTypography.navLabel)
                                .foregroundStyle(colors.inkSubtle)
                                .lineLimit(1)
                        }
                    }
                    if !entry.text.isEmpty {
                        Text(entry.text)
                            .font(TownTypography.code)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(2)
                            .truncationMode(.middle)
                    }
                }
            }
        }
        .tint(colors.inkMuted)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private func conversationDiffCard(_ entry: TerminalConversationEntry) -> some View {
        let lines = entry.text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(entry.name.isEmpty ? TownL10n.string("workspace_diff_plate_label", language: language) : entry.name)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(colors.codePlateInk)
                    .lineLimit(1)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(colors.codePlateHeader)

            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        let kind = WorkspaceLogic.diffLineKind(line)
                        Text(line.isEmpty ? " " : line)
                            .font(TownTypography.code)
                            .foregroundStyle(diffFg(kind))
                            .padding(.horizontal, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(diffBg(kind))
                    }
                }
                .padding(.vertical, 6)
            }
            .background(colors.codePlateBg)
        }
        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .stroke(colors.codePlateBorder, lineWidth: 0.75)
        )
    }

    private func diffFg(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .addition: return colors.diffAdd
        case .deletion: return colors.diffDel
        case .hunk: return colors.diffHunk
        case .header: return colors.codePlateMuted
        case .context: return colors.codePlateInk
        }
    }

    private func diffBg(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .addition: return colors.diffAddBg
        case .deletion: return colors.diffDelBg
        default: return Color.clear
        }
    }

    // MARK: - Bottom Control Deck (Observe/Takeover + Quick Keycaps + Prompt + Process Actions)

    private var bottomControlDeck: some View {
        let isFinished = term?.isStatusFinished == true
        return VStack(spacing: 8) {
            HStack(spacing: 8) {
                if !isFinished {
                    TownCompactButton(
                        label: TownL10n.string(
                            ctrl.detailObserve ? "terminals_take_control" : "terminals_release_control",
                            language: language
                        ),
                        leadingIcon: ctrl.detailObserve ? .townLock : .townKeyboard,
                        primary: ctrl.detailObserve,
                        loading: ctrl.detailActionBusy
                    ) {
                        Task { await ctrl.toggleControl() }
                    }
                }

                Spacer()

                if isFinished {
                    TownCompactButton(
                        label: TownL10n.string("terminals_detail_remove_btn", language: language),
                        leadingIcon: .townTrash,
                        destructive: true,
                        loading: ctrl.detailActionBusy
                    ) {
                        confirmAction = .remove
                    }
                } else {
                    TownCompactButton(
                        label: TownL10n.string("terminals_detail_interrupt_btn", language: language),
                        destructive: false,
                        enabled: ctrl.canControl && !ctrl.detailActionBusy
                    ) {
                        confirmAction = .interrupt
                    }
                    TownCompactButton(
                        label: TownL10n.string("terminals_detail_kill_btn", language: language),
                        destructive: true,
                        enabled: ctrl.canControl && !ctrl.detailActionBusy
                    ) {
                        confirmAction = .kill
                    }
                }
            }

            if !isFinished {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(TerminalsLogic.primaryQuickKeys) { key in
                            quickKeyCap(key)
                        }
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                ctrl.detailMoreKeysOpen.toggle()
                            }
                        } label: {
                            Text(TownL10n.string("terminals_detail_more_keys_btn", language: language))
                                .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                                .foregroundStyle(ctrl.detailMoreKeysOpen ? colors.onPrimary : colors.ink)
                                .padding(.horizontal, 10)
                                .frame(minHeight: 34)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                        .fill(ctrl.detailMoreKeysOpen ? colors.ink : colors.muted)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                                .stroke(colors.borderHairline, lineWidth: 0.75)
                                        )
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }

                if ctrl.detailMoreKeysOpen {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(TerminalsLogic.extraQuickKeys) { key in
                                quickKeyCap(key)
                            }
                        }
                    }
                }

                HStack(spacing: 8) {
                    TownLabeledTextField(
                        placeholder: TownL10n.string("terminals_detail_prompt_placeholder", language: language),
                        text: Bindable(ctrl).detailPromptDraft,
                        enabled: ctrl.canControl && !ctrl.detailActionBusy,
                        monospaced: true
                    ) {
                        if ctrl.canControl && !ctrl.detailPromptDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Task { await ctrl.sendPrompt() }
                        }
                    }

                    TownCompactButton(
                        label: TownL10n.string("terminals_detail_send_btn", language: language),
                        leadingIcon: .townSendUp,
                        primary: true,
                        loading: ctrl.detailActionBusy,
                        enabled: ctrl.canControl && !ctrl.detailPromptDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        Task { await ctrl.sendPrompt() }
                    }
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(colors.surface)
    }

    private func quickKeyCap(_ key: TerminalQuickKey) -> some View {
        let enabled = ctrl.canControl && !ctrl.detailActionBusy
        let isDangerKey = key.requiresInterruptConfirm
        return Button {
            handleQuickKeyTap(key)
        } label: {
            Text(key.label)
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(isDangerKey ? colors.danger : colors.ink)
                .padding(.horizontal, 11)
                .frame(minWidth: 36, minHeight: 34)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                        .fill(isDangerKey ? colors.dangerSoft : colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .stroke(isDangerKey ? colors.danger.opacity(0.32) : colors.borderHairline, lineWidth: 0.75)
                        )
                )
                .opacity(enabled ? 1.0 : 0.45)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }

    private func handleQuickKeyTap(_ key: TerminalQuickKey) {
        if key.requiresInterruptConfirm {
            confirmAction = .interrupt
            return
        }
        let isHighRiskConfirm = (key.key == "enter" || key.key == "y")
            && term?.isStatusBlocked == true
            && TerminalsLogic.isDestructiveBlockKind(term?.status)
        if isHighRiskConfirm {
            confirmAction = .destructiveKey(key)
            return
        }
        Task { await ctrl.sendKeys([key.key], displayLabel: key.label) }
    }

    @ViewBuilder
    private func confirmSheetContent(_ action: TerminalConfirmAction) -> some View {
        switch action {
        case .interrupt:
            TownConfirmSheet(
                title: TownL10n.format("terminals_confirm_interrupt_title", language: language, displayName),
                bodyText: TownL10n.string("terminals_confirm_interrupt_body", language: language),
                confirmLabel: TownL10n.string("terminals_confirm_interrupt_cta", language: language),
                destructive: true,
                loading: ctrl.detailActionBusy,
                onCancel: { confirmAction = nil },
                onConfirm: {
                    confirmAction = nil
                    Task { await ctrl.interrupt() }
                }
            )
        case .kill:
            TownConfirmSheet(
                title: TownL10n.format("terminals_confirm_kill_title", language: language, displayName),
                bodyText: TownL10n.string("terminals_confirm_kill_body", language: language),
                confirmLabel: TownL10n.string("terminals_confirm_kill_cta", language: language),
                destructive: true,
                loading: ctrl.detailActionBusy,
                onCancel: { confirmAction = nil },
                onConfirm: {
                    confirmAction = nil
                    Task { await ctrl.kill() }
                }
            )
        case .remove:
            TownConfirmSheet(
                title: TownL10n.format("terminals_confirm_remove_title", language: language, displayName),
                bodyText: TownL10n.string("terminals_confirm_remove_body", language: language),
                confirmLabel: TownL10n.string("terminals_confirm_remove_cta", language: language),
                destructive: true,
                loading: ctrl.detailActionBusy,
                onCancel: { confirmAction = nil },
                onConfirm: {
                    confirmAction = nil
                    Task {
                        if await ctrl.remove() {
                            store.popMoreNavigation()
                        }
                    }
                }
            )
        case .destructiveKey(let key):
            TownConfirmSheet(
                title: TownL10n.string("terminals_confirm_enter_title", language: language),
                bodyText: term?.status?.msg ?? TownL10n.string("terminals_detail_blocked_fallback", language: language),
                confirmLabel: key.key == "enter"
                    ? TownL10n.string("terminals_confirm_enter_cta", language: language)
                    : TownL10n.format("terminals_confirm_key_cta", language: language, key.label),
                destructive: true,
                loading: ctrl.detailActionBusy,
                onCancel: { confirmAction = nil },
                onConfirm: {
                    confirmAction = nil
                    Task { await ctrl.sendKeys([key.key], displayLabel: key.label) }
                }
            )
        }
    }
}
