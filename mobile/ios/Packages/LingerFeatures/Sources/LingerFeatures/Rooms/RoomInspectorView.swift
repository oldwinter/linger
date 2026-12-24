import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

/// 4-tab Room Inspector matching Android `RoomInspectorScreen.kt`:
/// Settings (edit/archive), Members, Pins & Docs (jump-to-message & unpin), and Charter & Shares.
public struct RoomInspectorView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    public enum InspectorTab: String, CaseIterable, Identifiable {
        case settings
        case members
        case pinsDocs
        case charter

        public var id: String { rawValue }

        var titleKey: String {
            switch self {
            case .settings: return "room_admin_tab_settings"
            case .members: return "room_admin_tab_members"
            case .pinsDocs: return "room_admin_tab_pins_docs"
            case .charter: return "room_admin_tab_charter_shares"
            }
        }
    }

    @Bindable public var store: LingerAppStore
    public let roomId: String
    public let onJumpToMessage: (String) -> Void
    private let capturedWorkspace: WorkspaceLease?

    @State private var selectedTab: InspectorTab = .settings
    @State private var editName: String = ""
    @State private var editDescription: String = ""
    @State private var seeded: Bool = false

    public init(
        store: LingerAppStore,
        roomId: String,
        workspace: WorkspaceLease? = nil,
        onJumpToMessage: @escaping (String) -> Void
    ) {
        self.store = store
        self.roomId = roomId
        self.capturedWorkspace = workspace ?? store.currentWorkspace
        self.onJumpToMessage = onJumpToMessage
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    private var inspect: RoomInspectDTO? {
        store.roomInspectById[roomId]
    }

    private var room: RoomListItemDTO? {
        inspect?.room ?? store.roomsScope.rooms.first { $0.id == roomId }
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("", selection: $selectedTab) {
                    ForEach(InspectorTab.allCases) { tab in
                        Text(TownL10n.string(tab.titleKey, language: language)).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                TownHairline(color: colors.borderHairline)

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        switch selectedTab {
                        case .settings:
                            settingsSection
                        case .members:
                            membersSection
                        case .pinsDocs:
                            pinsAndDocsSection
                        case .charter:
                            charterAndSharesSection
                        }
                    }
                    .padding(16)
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(room?.name ?? TownL10n.string("room_admin_inspector_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                        .fontWeight(.semibold)
                }
            }
            .task {
                guard let workspace = activeWorkspace else {
                    dismiss()
                    return
                }
                await store.loadRoomInspector(roomId: roomId, workspace: workspace)
                guard workspace === store.currentWorkspace else {
                    dismiss()
                    return
                }
                if !seeded, let rm = room {
                    editName = rm.name
                    editDescription = rm.description ?? ""
                    seeded = true
                }
            }
            .onChange(of: store.currentWorkspace?.id) { _, _ in
                if activeWorkspace == nil {
                    dismiss()
                }
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    private var settingsSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                Text(TownL10n.string("room_admin_settings_name_label", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                TextField(TownL10n.string("room_admin_settings_name_placeholder", language: language), text: $editName)
                    .font(TownTypography.body)
                    .foregroundStyle(colors.ink)
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(TownL10n.string("room_admin_settings_topic_label", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                TextField(TownL10n.string("room_admin_settings_topic_placeholder", language: language), text: $editDescription)
                    .font(TownTypography.body)
                    .foregroundStyle(colors.ink)
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
            }

            Button {
                guard let workspace = activeWorkspace else {
                    dismiss()
                    return
                }
                Task { await store.updateRoomMetadata(roomId: roomId, name: editName, description: editDescription, workspace: workspace) }
            } label: {
                Text(TownL10n.string("room_admin_settings_save", language: language))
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
            .disabled(editName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            if let rm = room,
               RoomOrganizationEngine.canManageRoomArchive(
                   currentActorId: store.core.currentActorId(),
                   demoMode: store.core.demoMode,
                   room: rm,
                   members: inspect?.members ?? []
               )
            {
                TownHairline(color: colors.borderHairline)
                    .padding(.vertical, 4)

                VStack(alignment: .leading, spacing: 8) {
                    Text(TownL10n.string(rm.isArchived ? "room_admin_settings_archived_hint" : "room_admin_settings_archive_hint", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    Button {
                        guard let workspace = activeWorkspace else {
                            dismiss()
                            return
                        }
                        Task { await store.setRoomArchive(rm, archived: !rm.isArchived, workspace: workspace) }
                    } label: {
                        Text(TownL10n.string(rm.isArchived ? "room_admin_restore_action" : "room_admin_archive_action", language: language))
                            .font(TownTypography.button)
                            .foregroundStyle(rm.isArchived ? colors.ink : colors.danger)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .fill(rm.isArchived ? colors.muted : colors.dangerSoft)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private var membersSection: some View {
        let members = inspect?.members ?? (room?.memberPreview.map { RoomMemberDTO(roomId: roomId, actor: $0, role: "member") } ?? [])
        let existingIds = Set(members.map(\.actor.id))
        let addableAgents = store.libraryScope.agents.filter { !existingIds.contains($0.actor.id) }

        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(members.enumerated()), id: \.element.id) { idx, member in
                    HStack(spacing: 12) {
                        if member.actor.kind.lowercased() == "human" {
                            TownHumanInitialAvatarView(displayName: member.actor.displayName, seed: member.actor.id, size: 36)
                        } else {
                            TownAgentAvatarView(
                                spec: store.avatarSpec(forActorId: member.actor.id, fallbackSeed: member.actor.displayName),
                                size: 36
                            )
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(member.actor.displayName)
                                .font(TownTypography.rowTitle)
                                .foregroundStyle(colors.ink)
                            Text(TownL10n.string(member.isOwner ? "room_admin_role_owner" : "room_admin_role_member", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                        }
                        Spacer()
                        if !member.isOwner && member.actor.id != store.core.currentActorId() {
                            TownCompactButton(
                                label: TownL10n.string("ios_w9_room_member_remove", language: language),
                                destructive: true
                            ) {
                                guard let workspace = activeWorkspace else {
                                    dismiss()
                                    return
                                }
                                Task { await store.removeRoomMember(roomId: roomId, actorId: member.actor.id, workspace: workspace) }
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)

                    if idx < members.count - 1 {
                        TownHairline(startInset: 62, color: colors.dividerInset)
                    }
                }
            }
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )

            if !addableAgents.isEmpty {
                Menu {
                    ForEach(addableAgents) { agent in
                        Button {
                            guard let workspace = activeWorkspace else {
                                dismiss()
                                return
                            }
                            Task { await store.addRoomMember(roomId: roomId, actorId: agent.actor.id, workspace: workspace) }
                        } label: {
                            Text(agent.actor.displayName)
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        TownIcon(.townPlus, size: 15, tint: colors.ink)
                        Text(TownL10n.string("ios_w9_room_member_add", language: language))
                            .font(TownTypography.button)
                            .foregroundStyle(colors.ink)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 11)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                }
            }
        }
    }

    private var pinsAndDocsSection: some View {
        let pins = inspect?.pins ?? []
        let docs = inspect?.documents ?? []
        return VStack(alignment: .leading, spacing: 14) {
            Text(TownL10n.format("room_admin_pins_title", language: language, Int64(pins.count)))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkMuted)

            if pins.isEmpty {
                Text(TownL10n.string("room_admin_pins_empty", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            } else {
                ForEach(pins) { pin in
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(pin.author.displayName)
                                .font(TownTypography.meta.weight(.medium))
                                .foregroundStyle(colors.inkSecondary)
                            Spacer()
                            Button {
                                guard activeWorkspace != nil else {
                                    dismiss()
                                    return
                                }
                                onJumpToMessage(pin.id)
                                dismiss()
                            } label: {
                                Text(TownL10n.string("room_admin_pins_jump", language: language))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.info)
                            }
                            .buttonStyle(.plain)

                            Button {
                                guard let workspace = activeWorkspace else {
                                    dismiss()
                                    return
                                }
                                Task {
                                    await store.togglePinMessage(roomId: roomId, messageId: pin.id, workspace: workspace)
                                    guard workspace === store.currentWorkspace else { return }
                                    await store.loadRoomInspector(roomId: roomId, workspace: workspace)
                                }
                            } label: {
                                Text(TownL10n.string("room_admin_pins_unpin", language: language))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.danger)
                            }
                            .buttonStyle(.plain)
                        }
                        Text(MarkdownParser.stripMarkdownPreview(pin.displayText))
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                            .lineLimit(3)
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                }
            }

            if !docs.isEmpty {
                Text(TownL10n.string("tab_library", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                    .padding(.top, 4)

                VStack(spacing: 0) {
                    ForEach(Array(docs.enumerated()), id: \.element.id) { idx, doc in
                        HStack(spacing: 10) {
                            TownIcon(.townFolder, size: 16, tint: colors.inkSecondary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(doc.title.isEmpty ? doc.filename : doc.title)
                                    .font(TownTypography.rowTitle)
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                Text(formatAttachmentSize(doc.sizeBytes))
                                    .font(TownTypography.badge)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        if idx < docs.count - 1 {
                            TownHairline(startInset: 40, color: colors.dividerInset)
                        }
                    }
                }
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .fill(colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )
            }
        }
    }

    private var charterAndSharesSection: some View {
        let teamMd = inspect?.teamMd
        let shares = inspect?.shares ?? []
        return VStack(alignment: .leading, spacing: 14) {
            if let md = teamMd, !md.rawMarkdown.isEmpty {
                TownMarkdownView(markdown: md.rawMarkdown, style: .peer(colors: colors))
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
            }

            HStack {
                Text(TownL10n.format("room_admin_shares_title", language: language, Int64(shares.count)))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                Button {
                    guard let workspace = activeWorkspace else {
                        dismiss()
                        return
                    }
                    Task {
                        if let url = await store.createRoomShare(roomId: roomId, workspace: workspace),
                           workspace === store.currentWorkspace,
                           !url.isEmpty
                        {
                            UIPasteboard.general.string = url
                        }
                    }
                } label: {
                    Text(TownL10n.string("room_admin_shares_create_btn", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.info)
                }
                .buttonStyle(.plain)
            }

            if shares.isEmpty {
                Text(TownL10n.string("room_admin_shares_empty", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            } else {
                ForEach(shares) { share in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(TownL10n.format("room_admin_shares_msg_count", language: language, Int64(share.messageCount)))
                                .font(TownTypography.rowTitle)
                                .foregroundStyle(colors.ink)
                            Text(TownL10n.string(share.revoked ? "room_admin_shares_status_revoked" : "room_admin_shares_status_active", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(share.revoked ? colors.inkSubtle : colors.ok)
                        }
                        Spacer()
                        if !share.revoked {
                            if !share.shareUrl.isEmpty {
                                Button(TownL10n.string("room_admin_shares_copy_link", language: language)) {
                                    guard activeWorkspace != nil else {
                                        dismiss()
                                        return
                                    }
                                    UIPasteboard.general.string = share.shareUrl
                                    store.showToast(TownL10n.string("common_copied", language: language))
                                }
                                .font(TownTypography.badge)
                            }
                            Button(TownL10n.string("room_admin_shares_revoke_btn", language: language)) {
                                guard let workspace = activeWorkspace else {
                                    dismiss()
                                    return
                                }
                                Task { await store.revokeRoomShare(roomId: roomId, shareId: share.id, workspace: workspace) }
                            }
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.danger)
                        }
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                }
            }
        }
    }
}
