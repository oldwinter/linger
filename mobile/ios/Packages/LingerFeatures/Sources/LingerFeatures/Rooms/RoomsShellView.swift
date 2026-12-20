import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

public struct RoomsShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    @State private var searchOpen = false
    @State private var searchQuery = ""
    @State private var selectedRoom: RoomListItemDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var filteredRooms: [RoomListItemDTO] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return store.roomsScope.rooms }
        return store.roomsScope.rooms.filter { room in
            room.name.lowercased().contains(q)
                || (room.description?.lowercased().contains(q) ?? false)
                || (room.latestMessage?.rawMessage.lowercased().contains(q) ?? false)
        }
    }

    private var topPending: PendingDecisionDTO? {
        store.roomsScope.pendingDecisions.first { $0.card.isPending && !$0.snoozed }
    }

    public var body: some View {
        let status = store.headerStatus(colors: colors)
        ZStack(alignment: .bottomTrailing) {
            VStack(spacing: 0) {
                WorkspaceHeader(
                    title: TownL10n.string(store.isSimpleMode ? "mode_chats" : "rooms_title", language: language),
                    hostLabel: store.headerHostLabel,
                    statusLabel: status.label,
                    statusDot: status.dot,
                    onHostTap: { store.showHostSwitcher = true },
                    actions: {
                        TownCompactIconButton(
                            icon: searchOpen ? .townClose : .townSearch,
                            accessibilityLabel: TownL10n.string("rooms_search_a11y", language: language)
                        ) {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                searchOpen.toggle()
                                if !searchOpen { searchQuery = "" }
                            }
                        }
                        TownCompactIconButton(
                            icon: .townCompose,
                            accessibilityLabel: TownL10n.string("rooms_compose_a11y", language: language)
                        ) {
                            store.showToast(TownL10n.string("rooms_create_title", language: language))
                        }
                    }
                )

                if store.canShowModeInvitation, let reason = store.modeSession.invitation() {
                    ModeInvitationBanner(
                        reason: reason,
                        onStaySimple: { store.setInterfaceMode(.simple) },
                        onPreviewExpert: { store.previewExpertMode() },
                        onClose: {
                            store.modeSession.markInvitationShown()
                            store.dismissedModeInvitation = true
                        }
                    )
                }

                if store.isSimpleMode && !searchOpen {
                    SimpleActivityRow(
                        pendingCount: store.totalPendingCount,
                        hasActiveRooms: store.roomsScope.workingRoomIds.values.contains(true)
                    ) {
                        store.selectTab(.live)
                    }
                }

                if searchOpen {
                    HStack(spacing: 8) {
                        TownIcon(.townSearch, size: 16, tint: colors.inkMuted)
                        TextField(
                            TownL10n.string("rooms_search_placeholder", language: language),
                            text: $searchQuery
                        )
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                        .tint(colors.focus)
                        if !searchQuery.isEmpty {
                            Button {
                                searchQuery = ""
                            } label: {
                                TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(colors.muted)
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
                }

                ScrollView {
                    LazyVStack(spacing: 0) {
                        if let pending = topPending, !searchOpen {
                            PendingAttentionCard(
                                pending: pending,
                                avatarSpec: store.avatarSpec(
                                    forActorId: pending.card.requester?.id ?? "",
                                    fallbackSeed: pending.roomName
                                ),
                                language: language,
                                onApprove: {
                                    Task { await store.approvePendingDecision(pending) }
                                }
                            )
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                        }

                        ActivityHeading(
                            TownL10n.string("graphite_recent_chats", language: language),
                            count: filteredRooms.count
                        )

                        ForEach(Array(filteredRooms.enumerated()), id: \.element.id) { index, room in
                            RoomListRow(
                                room: room,
                                specs: roomAvatarSpecs(room),
                                isWorking: store.roomsScope.workingRoomIds[room.id] == true,
                                hasPending: store.roomsScope.pendingDecisions.contains { $0.roomId == room.id && $0.card.isPending },
                                onTap: { selectedRoom = room }
                            )
                            .contextMenu {
                                Button {
                                    Task { await store.markRoomRead(room.id) }
                                } label: {
                                    Label(TownL10n.string("rooms_mark_all_read", language: language), systemImage: "checkmark.circle")
                                }
                            }

                            if index < filteredRooms.count - 1 {
                                TownHairline(startInset: TownSpacing.roomDividerInset, color: colors.dividerInset)
                            }
                        }

                        Spacer(minLength: 92)
                    }
                }
                .refreshable {
                    await store.refreshAllScopes()
                }
            }
            .background(colors.canvasFlush)

            if store.interfaceMode == .expert && !searchOpen {
                FloatingCoralVoiceButton(
                    accessibilityLabel: TownL10n.string("companion_entry_quicktalk_title", language: language)
                ) {
                    store.showToast(TownL10n.string("companion_entry_quicktalk_title", language: language))
                }
                .padding(.trailing, 18)
                .padding(.bottom, 16)
            }
        }
        .sheet(item: $selectedRoom) { room in
            Wave1RoomPreviewSheet(store: store, room: room)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
    }

    private func roomAvatarSpecs(_ room: RoomListItemDTO) -> [TownAvatarSpec] {
        if let peer = room.directPeer {
            return [store.avatarSpec(forActorId: peer.id, fallbackSeed: peer.displayName.isEmpty ? room.name : peer.displayName)]
        }
        let specs = room.memberPreview.prefix(4).map { member in
            store.avatarSpec(forActorId: member.id, fallbackSeed: member.displayName.isEmpty ? member.id : member.displayName)
        }
        return specs.isEmpty ? [TownAvatarSpec.fromSeed(room.name)] : specs
    }
}

private struct PendingAttentionCard: View {
    @Environment(\.townColors) private var colors

    let pending: PendingDecisionDTO
    let avatarSpec: TownAvatarSpec
    let language: AppLanguagePreference
    let onApprove: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                TownAgentAvatarView(spec: avatarSpec, size: 36, presence: .warning)
                VStack(alignment: .leading, spacing: 2) {
                    Text(TownL10n.string("graphite_needs", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.warnText)
                    Text(pending.card.title)
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                }
                Spacer(minLength: 4)
            }

            if let intent = pending.card.intent, !intent.isEmpty {
                Text(intent)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(2)
            }

            HStack(spacing: 8) {
                TownBadge(label: pending.roomName, dotColor: colors.warn)
                Spacer(minLength: 4)
                Button(action: onApprove) {
                    Text(TownL10n.string("decisions_approve", language: language))
                        .font(TownTypography.button)
                        .foregroundStyle(colors.onPrimary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.ink)
                        )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(TownSpacing.cardPadding)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.attentionSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }
}

private struct RoomListRow: View {
    @Environment(\.townColors) private var colors

    let room: RoomListItemDTO
    let specs: [TownAvatarSpec]
    let isWorking: Bool
    let hasPending: Bool
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(alignment: .center, spacing: 12) {
                TownRoomAvatarView(
                    specs: specs,
                    fallbackSeed: room.name,
                    size: 46,
                    presence: hasPending ? .warning : (isWorking ? .working : .none)
                )

                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(room.name)
                            .font(TownTypography.rowTitle)
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if room.isPinned {
                            TownIcon(.townPin, size: 12, tint: colors.inkSubtle)
                        }
                        Spacer(minLength: 4)
                        if let stamp = compactTimestamp(room.updatedAt) {
                            Text(stamp)
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSubtle)
                        }
                    }

                    HStack(spacing: 8) {
                        Text(room.latestMessage?.rawMessage ?? room.description ?? "")
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if room.unreadMessageCount > 0 {
                            Text("\(room.unreadMessageCount)")
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.onFill)
                                .padding(.horizontal, 6.5)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(colors.unread))
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func compactTimestamp(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        if raw.count <= 8 { return raw }
        let iso = ISO8601DateFormatter()
        if let date = iso.date(from: raw) {
            let fmt = DateFormatter()
            fmt.dateFormat = "HH:mm"
            return fmt.string(from: date)
        }
        return String(raw.prefix(5))
    }
}

private struct Wave1RoomPreviewSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    let store: LingerAppStore
    let room: RoomListItemDTO

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                let spec = store.avatarSpec(
                    forActorId: room.directPeer?.id ?? room.memberPreview.first?.id ?? "",
                    fallbackSeed: room.name
                )
                let bubblePalette = BotBubbleTheme.computePalette(hexColor: spec.bgHex, isDark: colors.isDark)

                HStack(spacing: 12) {
                    TownAgentAvatarView(spec: spec, size: 42)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(room.name)
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.ink)
                        Text(room.memberPreview.count == 1
                            ? TownL10n.string("graphite_member_one", language: language)
                            : "\(max(1, room.memberPreview.count))")
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                }

                TownHairline()

                if let latest = room.latestMessage?.rawMessage, !latest.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(latest)
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                            .padding(12)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                                    .fill(colors.bubblePeer)
                            )

                        HStack {
                            Spacer(minLength: 40)
                            Text(TownL10n.string("rooms_mark_all_read", language: language))
                                .font(TownTypography.body)
                                .foregroundStyle(bubblePalette?.ink ?? colors.bubbleOwnInk)
                                .padding(12)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                                        .fill(bubblePalette?.background ?? colors.bubbleOwn)
                                )
                        }
                    }
                }

                Spacer()

                Button {
                    Task {
                        await store.markRoomRead(room.id)
                        dismiss()
                    }
                } label: {
                    Text(TownL10n.string("rooms_mark_all_read", language: language))
                        .font(TownTypography.button)
                        .foregroundStyle(colors.onPrimary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.ink)
                        )
                }
                .buttonStyle(.plain)
            }
            .padding(16)
            .background(colors.canvasChat)
            .navigationTitle(room.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
    }
}
