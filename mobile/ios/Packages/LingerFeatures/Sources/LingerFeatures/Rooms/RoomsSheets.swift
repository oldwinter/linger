import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// New conversation & assistant selector sheet supporting both Group Conversations
/// (with multi-select assistants) and Direct Assistant chats (`rooms.openDirect`).
public struct CreateRoomSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    public enum CreationMode: String, CaseIterable, Identifiable {
        case group
        case direct
        public var id: String { rawValue }
    }

    @Bindable public var store: LingerAppStore
    private let capturedWorkspace: WorkspaceLease?
    @State private var mode: CreationMode = .group
    @State private var name: String = ""
    @State private var topic: String = ""
    @State private var selectedAgentIds: Set<String> = []
    @State private var assistantSearch: String = ""

    public init(store: LingerAppStore, workspace: WorkspaceLease? = nil) {
        self.store = store
        self.capturedWorkspace = workspace ?? store.currentWorkspace
        if let id = store.newSessionActorID, store.libraryScope.agents.contains(where: { $0.actor.id == id }) {
            _selectedAgentIds = State(initialValue: [id])
        }
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    private var availableAssistants: [TenantAgentDTO] {
        let base = store.libraryScope.agents
        let q = assistantSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return base }
        return base.filter {
            $0.actor.displayName.lowercased().contains(q)
                || $0.description.lowercased().contains(q)
        }
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 14) {
                Picker("", selection: $mode) {
                    Text(TownL10n.string("ios_rooms_create_group_tab", language: language)).tag(CreationMode.group)
                    Text(TownL10n.string("ios_rooms_create_direct_tab", language: language)).tag(CreationMode.direct)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.top, 8)

                if mode == .group {
                    groupForm
                } else {
                    directAssistantList
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("rooms_create_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_cancel", language: language)) {
                        dismiss()
                    }
                    .foregroundStyle(colors.inkSecondary)
                }
                if mode == .group {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(TownL10n.string("common_create", language: language)) {
                            guard let workspace = activeWorkspace else {
                                dismiss()
                                return
                            }
                            let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !cleanName.isEmpty else { return }
                            Task {
                                await store.createGroupRoom(
                                    name: cleanName,
                                    description: topic,
                                    memberIds: Array(selectedAgentIds),
                                    workspace: workspace
                                )
                                guard workspace === store.currentWorkspace else { return }
                                dismiss()
                            }
                        }
                        .fontWeight(.semibold)
                        .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                dismiss()
            }
        }
    }

    private var groupForm: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(TownL10n.string("rooms_create_name_hint", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                    TextField(TownL10n.string("rooms_create_name_hint", language: language), text: $name)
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
                    Text(TownL10n.string("rooms_create_topic_hint", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                    TextField(TownL10n.string("rooms_create_topic_hint", language: language), text: $topic)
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

                if !store.libraryScope.agents.isEmpty {
                    Text(TownL10n.string("ios_rooms_create_pick_assistants", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                        .padding(.top, 4)

                    VStack(spacing: 0) {
                        ForEach(Array(store.libraryScope.agents.enumerated()), id: \.element.id) { idx, agent in
                            let selected = selectedAgentIds.contains(agent.actor.id)
                            Button {
                                if selected {
                                    selectedAgentIds.remove(agent.actor.id)
                                } else {
                                    selectedAgentIds.insert(agent.actor.id)
                                }
                            } label: {
                                HStack(spacing: 12) {
                                    TownAgentAvatarView(
                                        spec: store.avatarSpec(
                                            forActorId: agent.actor.id,
                                            fallbackSeed: agent.actor.displayName
                                        ),
                                        size: 36
                                    )
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(agent.actor.displayName)
                                            .font(TownTypography.rowTitle)
                                            .foregroundStyle(colors.ink)
                                        if !agent.description.isEmpty {
                                            Text(agent.description)
                                                .font(TownTypography.badge)
                                                .foregroundStyle(colors.inkMuted)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer(minLength: 4)
                                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(selected ? colors.ink : colors.borderStrong)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if idx < store.libraryScope.agents.count - 1 {
                                TownHairline(startInset: 60, color: colors.dividerInset)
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
            .padding(16)
        }
    }

    private var directAssistantList: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townSearch, size: 15, tint: colors.inkMuted)
                TextField(TownL10n.string("rooms_search_placeholder", language: language), text: $assistantSearch)
                    .font(TownTypography.body)
                    .foregroundStyle(colors.ink)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
            .padding(.horizontal, 16)

            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(availableAssistants.enumerated()), id: \.element.id) { idx, agent in
                        Button {
                            guard let workspace = activeWorkspace else {
                                dismiss()
                                return
                            }
                            Task {
                                await store.openDirectConversation(with: agent.actor, workspace: workspace)
                                guard workspace === store.currentWorkspace else { return }
                                dismiss()
                            }
                        } label: {
                            HStack(spacing: 12) {
                                TownAgentAvatarView(
                                    spec: store.avatarSpec(
                                        forActorId: agent.actor.id,
                                        fallbackSeed: agent.actor.displayName
                                    ),
                                    size: 40
                                )
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(agent.actor.displayName)
                                        .font(TownTypography.rowTitle)
                                        .foregroundStyle(colors.ink)
                                    if !agent.description.isEmpty {
                                        Text(agent.description)
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.inkMuted)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer(minLength: 4)
                                TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if idx < availableAssistants.count - 1 {
                            TownHairline(startInset: 66, color: colors.dividerInset)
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
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
            }
        }
    }
}

/// Room sorting & custom sections manager matching Android `RoomOrganizeSheet`.
public struct RoomOrganizeSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let unpinnedOrder: [String]
    private let capturedWorkspace: WorkspaceLease?

    @State private var newSectionName: String = ""
    @State private var renamingSection: RoomCustomSectionDTO?
    @State private var renameDraft: String = ""

    public init(store: LingerAppStore, unpinnedOrder: [String], workspace: WorkspaceLease? = nil) {
        self.store = store
        self.unpinnedOrder = unpinnedOrder
        self.capturedWorkspace = workspace ?? store.currentWorkspace
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    private var activeSortMode: RoomSortMode {
        RoomSortMode.normalize(store.roomsScope.organization.sortMode)
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("room_admin_org_sort_heading", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkMuted)

                        VStack(spacing: 0) {
                            ForEach(Array(RoomSortMode.allCases.enumerated()), id: \.element.id) { idx, mode in
                                Button {
                                    guard let workspace = activeWorkspace else {
                                        dismiss()
                                        return
                                    }
                                    Task { await store.setRoomSortMode(mode, unpinnedOrder: unpinnedOrder, workspace: workspace) }
                                } label: {
                                    HStack(spacing: 10) {
                                        Text(TownL10n.string(mode.titleKey, language: language))
                                            .font(TownTypography.rowTitle)
                                            .foregroundStyle(colors.ink)
                                        Spacer()
                                        if activeSortMode == mode {
                                            TownIcon(.townCheck, size: 16, tint: colors.ink)
                                        }
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if idx < RoomSortMode.allCases.count - 1 {
                                    TownHairline(startInset: 14, color: colors.dividerInset)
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

                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("room_admin_org_sections_heading", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkMuted)

                        HStack(spacing: 8) {
                            TextField(
                                TownL10n.string("room_admin_org_editor_name_placeholder", language: language),
                                text: $newSectionName
                            )
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .fill(colors.surface)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.75)
                                    )
                            )

                            Button {
                                guard let workspace = activeWorkspace else {
                                    dismiss()
                                    return
                                }
                                let clean = newSectionName.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !clean.isEmpty else { return }
                                newSectionName = ""
                                Task { await store.createCustomSection(name: clean, workspace: workspace) }
                            } label: {
                                Text(TownL10n.string("common_create", language: language))
                                    .font(TownTypography.button)
                                    .foregroundStyle(colors.onPrimary)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 10)
                                    .background(
                                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                            .fill(colors.ink)
                                    )
                            }
                            .buttonStyle(.plain)
                            .disabled(newSectionName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }

                        if store.roomsScope.organization.customSections.isEmpty {
                            Text(TownL10n.string("room_admin_org_sections_empty", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                                .padding(.vertical, 8)
                        } else {
                            VStack(spacing: 0) {
                                ForEach(Array(store.roomsScope.organization.customSections.enumerated()), id: \.element.id) { idx, section in
                                    HStack(spacing: 10) {
                                        TownIcon(.townFolder, size: 16, tint: colors.inkSecondary)
                                        Text(section.name)
                                            .font(TownTypography.rowTitle)
                                            .foregroundStyle(colors.ink)
                                        Spacer()
                                        Text("\(section.roomIds.count)")
                                            .font(TownTypography.badge)
                                            .monospacedDigit()
                                            .foregroundStyle(colors.inkMuted)
                                        Menu {
                                            Button {
                                                renameDraft = section.name
                                                renamingSection = section
                                            } label: {
                                                Text(TownL10n.string("ios_w9_room_section_rename", language: language))
                                            }
                                            if idx > 0 {
                                                Button {
                                                    guard let workspace = activeWorkspace else {
                                                        dismiss()
                                                        return
                                                    }
                                                    Task { await store.moveCustomSection(section, direction: -1, workspace: workspace) }
                                                } label: {
                                                    Text(TownL10n.string("ios_w9_room_section_move_up", language: language))
                                                }
                                            }
                                            if idx < store.roomsScope.organization.customSections.count - 1 {
                                                Button {
                                                    guard let workspace = activeWorkspace else {
                                                        dismiss()
                                                        return
                                                    }
                                                    Task { await store.moveCustomSection(section, direction: 1, workspace: workspace) }
                                                } label: {
                                                    Text(TownL10n.string("ios_w9_room_section_move_down", language: language))
                                                }
                                            }
                                            Button(role: .destructive) {
                                                guard let workspace = activeWorkspace else {
                                                    dismiss()
                                                    return
                                                }
                                                Task { await store.deleteCustomSection(section, workspace: workspace) }
                                            } label: {
                                                Text(TownL10n.string("sdepth_common_delete", language: language))
                                            }
                                        } label: {
                                            TownIcon(.townMore, size: 16, tint: colors.inkSecondary)
                                                .frame(width: 34, height: 34)
                                        }
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)

                                    if idx < store.roomsScope.organization.customSections.count - 1 {
                                        TownHairline(startInset: 14, color: colors.dividerInset)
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
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("room_admin_org_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .alert(
            TownL10n.string("ios_w9_room_section_rename", language: language),
            isPresented: Binding(
                get: { renamingSection != nil && activeWorkspace != nil },
                set: { if !$0 { renamingSection = nil } }
            )
        ) {
            TextField(TownL10n.string("room_admin_org_editor_name_placeholder", language: language), text: $renameDraft)
            Button(TownL10n.string("common_cancel", language: language), role: .cancel) { renamingSection = nil }
            Button(TownL10n.string("common_save", language: language)) {
                guard let workspace = activeWorkspace else {
                    renamingSection = nil
                    dismiss()
                    return
                }
                if let sec = renamingSection {
                    let next = renameDraft
                    renamingSection = nil
                    Task { await store.renameCustomSection(sec, newName: next, workspace: workspace) }
                }
            }
        }
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                renamingSection = nil
                dismiss()
            }
        }
    }
}

/// Picker assigning a room to a custom section or removing it from its current section.
public struct MoveRoomToSectionSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let room: RoomListItemDTO
    private let capturedWorkspace: WorkspaceLease?

    public init(store: LingerAppStore, room: RoomListItemDTO, workspace: WorkspaceLease? = nil) {
        self.store = store
        self.room = room
        self.capturedWorkspace = workspace ?? store.currentWorkspace
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    private var currentSectionId: String? {
        RoomOrganizationEngine.findRoomCustomSectionId(store.roomsScope.organization, roomId: room.id)
    }

    public var body: some View {
        NavigationStack {
            List {
                ForEach(store.roomsScope.organization.customSections) { sec in
                    Button {
                        guard let workspace = activeWorkspace else {
                            dismiss()
                            return
                        }
                        Task {
                            await store.assignRoomToSection(roomId: room.id, sectionId: sec.id, sectionName: sec.name, workspace: workspace)
                            guard workspace === store.currentWorkspace else { return }
                            dismiss()
                        }
                    } label: {
                        HStack {
                            Text(sec.name)
                                .font(TownTypography.rowTitle)
                                .foregroundStyle(colors.ink)
                            Spacer()
                            if currentSectionId == sec.id {
                                TownIcon(.townCheck, size: 15, tint: colors.ink)
                            }
                        }
                    }
                }
                if currentSectionId != nil {
                    Button(role: .destructive) {
                        guard let workspace = activeWorkspace else {
                            dismiss()
                            return
                        }
                        Task {
                            await store.assignRoomToSection(roomId: room.id, sectionId: "", sectionName: nil, workspace: workspace)
                            guard workspace === store.currentWorkspace else { return }
                            dismiss()
                        }
                    } label: {
                        Text(TownL10n.string("room_admin_org_remove_from_section", language: language))
                    }
                }
            }
            .navigationTitle(TownL10n.string("room_admin_org_move_to_section", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_cancel", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                dismiss()
            }
        }
    }
}
