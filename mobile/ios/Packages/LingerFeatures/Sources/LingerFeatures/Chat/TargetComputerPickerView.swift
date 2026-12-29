import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

public struct TargetComputerChipView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let selectedComputerId: String?
    public let computers: [TargetComputerOptionDTO]
    public let problem: TargetComputerProblem?
    public let onTap: () -> Void

    public init(
        selectedComputerId: String?,
        computers: [TargetComputerOptionDTO],
        problem: TargetComputerProblem?,
        onTap: @escaping () -> Void
    ) {
        self.selectedComputerId = selectedComputerId
        self.computers = computers
        self.problem = problem
        self.onTap = onTap
    }

    private var cleanId: String {
        selectedComputerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private var selectedComputer: TargetComputerOptionDTO? {
        guard !cleanId.isEmpty else { return nil }
        return computers.first { $0.computerId.trimmingCharacters(in: .whitespacesAndNewlines) == cleanId }
    }

    private var labelText: String {
        if cleanId.isEmpty {
            return TownL10n.string("chat_target_computer_automatic", language: language)
        }
        if let selectedComputer {
            return TargetComputerGuard.disambiguatedLabel(for: selectedComputer, in: computers)
        }
        return TargetComputerGuard.messageComputerLabel(
            id: cleanId,
            displayName: nil,
            fallbackComputerWord: TownL10n.string("chat_target_computer_word", language: language),
            computers: computers
        )
    }

    private var statusDotColor: Color? {
        guard !cleanId.isEmpty else { return nil }
        if problem != nil { return colors.warn }
        if let selectedComputer, TargetComputerGuard.isAvailable(selectedComputer) { return colors.ok }
        return colors.inkMuted
    }

    public var body: some View {
        Button(action: onTap) {
            HStack(spacing: 6) {
                TownIcon(.graphiteMonitor, size: 13, tint: problem != nil ? colors.warn : colors.inkSecondary)
                if let dot = statusDotColor {
                    Circle()
                        .fill(dot)
                        .frame(width: 7, height: 7)
                }
                Text(labelText)
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                TownIcon(.townChevronDown, size: 11, tint: colors.inkMuted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                Capsule()
                    .fill(problem != nil ? colors.attentionSurface : colors.hubPanel)
            )
            .overlay(
                Capsule()
                    .strokeBorder(
                        problem != nil ? colors.warn.opacity(0.45) : colors.borderHairline,
                        lineWidth: 0.75
                    )
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(TownL10n.string("chat_target_computer_picker_a11y", language: language))
    }
}

public struct TargetComputerNoticeBannerView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let problem: TargetComputerProblem
    public let onSwitchComputer: () -> Void
    public let onKeepDraft: () -> Void
    public let onRetryComputer: () -> Void

    public init(
        problem: TargetComputerProblem,
        onSwitchComputer: @escaping () -> Void,
        onKeepDraft: @escaping () -> Void,
        onRetryComputer: @escaping () -> Void = {}
    ) {
        self.problem = problem
        self.onSwitchComputer = onSwitchComputer
        self.onKeepDraft = onKeepDraft
        self.onRetryComputer = onRetryComputer
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(TownL10n.string(problem.localizationKey, language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                Button(action: onSwitchComputer) {
                    Text(TownL10n.string("chat_target_computer_switch_action", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(colors.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(colors.borderHairline, lineWidth: 0.75)
                        )
                }
                .buttonStyle(.plain)

                Button(action: onRetryComputer) {
                    Text(TownL10n.string("chat_target_computer_retry_action", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(colors.canvas, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(colors.borderHairline, lineWidth: 0.75)
                        )
                }
                .buttonStyle(.plain)

                Button(action: onKeepDraft) {
                    Text(TownL10n.string("chat_target_computer_keep_draft_action", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(colors.attentionSurface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(colors.warn.opacity(0.4), lineWidth: 0.75)
        )
        .padding(.horizontal, 12)
    }
}

public struct TargetComputerPickerSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let computers: [TargetComputerOptionDTO]
    public let selectedComputerId: String?
    public let onSelect: (String?) -> Void
    public let onDismiss: () -> Void

    public init(
        computers: [TargetComputerOptionDTO],
        selectedComputerId: String?,
        onSelect: @escaping (String?) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.computers = computers
        self.selectedComputerId = selectedComputerId
        self.onSelect = onSelect
        self.onDismiss = onDismiss
    }

    private var cleanSelected: String {
        selectedComputerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    public var body: some View {
        NavigationStack {
            List {
                Button {
                    onSelect(nil)
                } label: {
                    HStack(spacing: 10) {
                        TownIcon(.graphiteMonitor, size: 16, tint: colors.inkSecondary)
                        Text(TownL10n.string("chat_target_computer_automatic", language: language))
                            .font(TownTypography.body.weight(.medium))
                            .foregroundStyle(colors.ink)
                        Spacer()
                        if cleanSelected.isEmpty {
                            TownIcon(.townCheck, size: 16, tint: colors.ink)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .buttonStyle(.plain)

                ForEach(computers) { item in
                    let available = TargetComputerGuard.isAvailable(item)
                    let shortId = TargetComputerGuard.shortId(item.computerId, computers: computers)
                    let title = TargetComputerGuard.disambiguatedLabel(for: item, in: computers)
                    let statusText: String = {
                        if item.upgradeRequired {
                            return TownL10n.string("chat_target_computer_upgrade_required", language: language)
                        }
                        return TownL10n.string(
                            available ? "chat_target_computer_online" : "chat_target_computer_offline",
                            language: language
                        )
                    }()

                    Button {
                        onSelect(item.computerId)
                    } label: {
                        HStack(spacing: 10) {
                            TownIcon(.graphiteMonitor, size: 16, tint: colors.inkSecondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(title)
                                    .font(TownTypography.body.weight(.medium))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                HStack(spacing: 6) {
                                    Circle()
                                        .fill(available ? colors.ok : colors.inkMuted)
                                        .frame(width: 7, height: 7)
                                    Text(shortId.isEmpty ? statusText : "\(shortId) \u{00B7} \(statusText)")
                                        .font(TownTypography.meta)
                                        .foregroundStyle(available ? colors.ok : colors.inkMuted)
                                        .lineLimit(1)
                                }
                            }
                            Spacer()
                            if cleanSelected == item.computerId.trimmingCharacters(in: .whitespacesAndNewlines) {
                                TownIcon(.townCheck, size: 16, tint: colors.ink)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                }
            }
            .navigationTitle(TownL10n.string("chat_target_computer_picker_title", language: language))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("chat_target_computer_switch_cancel_action", language: language), action: onDismiss)
                }
            }
        }
    }
}

public struct MessageTargetComputerBadgeView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let computerId: String
    public let computers: [TargetComputerOptionDTO]

    public init(computerId: String, computers: [TargetComputerOptionDTO]) {
        self.computerId = computerId
        self.computers = computers
    }

    public var body: some View {
        let cleanId = computerId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanId.isEmpty {
            let matched = computers.first { $0.computerId.trimmingCharacters(in: .whitespacesAndNewlines) == cleanId }
            let label = TargetComputerGuard.messageComputerLabel(
                id: cleanId,
                displayName: matched?.displayName,
                fallbackComputerWord: TownL10n.string("chat_target_computer_word", language: language),
                computers: computers
            )
            HStack(spacing: 4) {
                TownIcon(.graphiteMonitor, size: 11, tint: colors.inkMuted)
                Text(label)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(colors.hubPanel, in: Capsule())
        }
    }
}

/// Extracted presentation modifier keeping `RoomChatView.body` compact for the
/// Swift 6 type-checker while enforcing workspace-lease and room-change cleanup.
@MainActor
struct TargetComputerPresentationsModifier: ViewModifier {
    @Environment(\.townLanguage) private var language

    let store: LingerAppStore
    let roomId: String
    let draftText: String
    let replyTarget: MessageDTO?
    @Binding var showPicker: Bool
    @Binding var pendingSwitch: PendingTargetComputerSwitch?

    private var alertPresented: Binding<Bool> {
        Binding(
            get: { pendingSwitch != nil },
            set: { active in
                if !active {
                    pendingSwitch = nil
                }
            }
        )
    }

    private func handleSelect(_ nextId: String?) {
        let decision = TargetComputerGuard.decideTargetSwitch(
            currentTargetId: store.selectedTargetComputerId(for: roomId),
            nextTargetId: nextId,
            draftBody: draftText,
            hasFiles: !store.pendingUploads(for: roomId).isEmpty,
            hasReplyOrQuotes: replyTarget != nil || !(store.inlineQuotesByRoom[roomId] ?? []).isEmpty
        )
        showPicker = false
        switch decision {
        case .noOp:
            break
        case .applyImmediately:
            if let activeWorkspace = store.currentWorkspace {
                store.selectTargetComputer(roomId: roomId, computerId: nextId, workspace: activeWorkspace)
            }
        case .confirmBindings:
            if let activeWorkspace = store.currentWorkspace {
                pendingSwitch = PendingTargetComputerSwitch(
                    roomId: roomId,
                    nextComputerId: nextId,
                    workspaceId: activeWorkspace.id,
                    workspaceEpoch: store.workspaceEpoch
                )
            }
        }
    }

    private func confirmPendingSwitch() {
        guard let pending = pendingSwitch else { return }
        pendingSwitch = nil
        store.confirmPendingTargetComputerSwitch(pending, forRoomId: roomId)
    }

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: $showPicker) {
                TargetComputerPickerSheetView(
                    computers: store.targetComputers,
                    selectedComputerId: store.selectedTargetComputerId(for: roomId),
                    onSelect: handleSelect,
                    onDismiss: { showPicker = false }
                )
                .presentationDetents([.medium, .large])
            }
            .alert(
                TownL10n.string("chat_target_computer_switch_confirm_title", language: language),
                isPresented: alertPresented
            ) {
                Button(TownL10n.string("chat_target_computer_switch_confirm_action", language: language)) {
                    confirmPendingSwitch()
                }
                Button(TownL10n.string("chat_target_computer_switch_cancel_action", language: language), role: .cancel) {
                    pendingSwitch = nil
                }
            } message: {
                Text(TownL10n.string("chat_target_computer_switch_confirm_body", language: language))
            }
            .onChange(of: store.currentWorkspace?.id) { _, _ in
                showPicker = false
                pendingSwitch = nil
            }
            .onChange(of: store.workspaceEpoch) { _, _ in
                showPicker = false
                pendingSwitch = nil
            }
            .onChange(of: roomId) { _, _ in
                showPicker = false
                pendingSwitch = nil
            }
    }
}

extension View {
    @MainActor
    func targetComputerPresentations(
        store: LingerAppStore,
        roomId: String,
        draftText: String,
        replyTarget: MessageDTO?,
        showPicker: Binding<Bool>,
        pendingSwitch: Binding<PendingTargetComputerSwitch?>
    ) -> some View {
        modifier(
            TargetComputerPresentationsModifier(
                store: store,
                roomId: roomId,
                draftText: draftText,
                replyTarget: replyTarget,
                showPicker: showPicker,
                pendingSwitch: pendingSwitch
            )
        )
    }
}
