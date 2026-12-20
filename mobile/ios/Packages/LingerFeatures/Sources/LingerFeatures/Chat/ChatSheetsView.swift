import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import PhotosUI
import SwiftUI
import UIKit

// MARK: - Message Actions Modal Sheet

public struct MessageActionsSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    public let message: MessageDTO
    public let currentActorId: String
    public let isPinned: Bool
    public let isThreadView: Bool
    public let isOwnMessage: Bool
    public let canDraftRoutine: Bool
    public let onReact: (String) -> Void
    public let onReplyQuote: () -> Void
    public let onReplyInThread: () -> Void
    public let onTogglePin: () -> Void
    public let onForward: () -> Void
    public let onDraftRoutine: () -> Void
    public let onCopyFull: () -> Void
    public let onCopyExcerpt: () -> Void
    public let onEditResend: (() -> Void)?
    public let onDeleteLocal: (() -> Void)?

    public init(
        message: MessageDTO,
        currentActorId: String,
        isPinned: Bool,
        isThreadView: Bool,
        isOwnMessage: Bool,
        canDraftRoutine: Bool,
        onReact: @escaping (String) -> Void,
        onReplyQuote: @escaping () -> Void,
        onReplyInThread: @escaping () -> Void,
        onTogglePin: @escaping () -> Void,
        onForward: @escaping () -> Void,
        onDraftRoutine: @escaping () -> Void,
        onCopyFull: @escaping () -> Void,
        onCopyExcerpt: @escaping () -> Void,
        onEditResend: (() -> Void)? = nil,
        onDeleteLocal: (() -> Void)? = nil
    ) {
        self.message = message
        self.currentActorId = currentActorId
        self.isPinned = isPinned
        self.isThreadView = isThreadView
        self.isOwnMessage = isOwnMessage
        self.canDraftRoutine = canDraftRoutine
        self.onReact = onReact
        self.onReplyQuote = onReplyQuote
        self.onReplyInThread = onReplyInThread
        self.onTogglePin = onTogglePin
        self.onForward = onForward
        self.onDraftRoutine = onDraftRoutine
        self.onCopyFull = onCopyFull
        self.onCopyExcerpt = onCopyExcerpt
        self.onEditResend = onEditResend
        self.onDeleteLocal = onDeleteLocal
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    // Quick emoji reaction bar
                    HStack(spacing: 8) {
                        ForEach(ReactionCatalog.quickReactions) { quick in
                            let reacted = message.reactions.contains {
                                $0.reactionId == quick.id && $0.isReactedBy(currentActorId)
                            }
                            Button {
                                dismiss()
                                onReact(quick.id)
                            } label: {
                                Text(quick.emoji)
                                    .font(.system(size: 20))
                                    .frame(maxWidth: .infinity)
                                    .frame(height: TownSpacing.touchTarget)
                                    .background(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .fill(reacted ? colors.mutedHover : colors.muted)
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                    .stroke(reacted ? colors.ink.opacity(0.45) : colors.borderHairline, lineWidth: reacted ? 1 : 0.75)
                                            )
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(TownL10n.format("chat_actions_react_a11y", language: language, quick.id))
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 4)

                    TownHairline(color: colors.dividerInset)

                    VStack(spacing: 0) {
                        actionRow(icon: .townRooms, label: TownL10n.string("ios_chat_reply_action", language: language)) {
                            dismiss()
                            onReplyQuote()
                        }

                        if !isThreadView {
                            TownHairline(startInset: 50, color: colors.dividerInset)
                            actionRow(icon: .townLink, label: TownL10n.string("chat_actions_reply_thread", language: language)) {
                                dismiss()
                                onReplyInThread()
                            }
                        }

                        TownHairline(startInset: 50, color: colors.dividerInset)
                        actionRow(
                            icon: .townPin,
                            label: TownL10n.string(isPinned ? "chat_actions_unpin_message" : "chat_actions_pin_message", language: language)
                        ) {
                            dismiss()
                            onTogglePin()
                        }

                        TownHairline(startInset: 50, color: colors.dividerInset)
                        actionRow(icon: .townSendUp, label: TownL10n.string("chat_actions_forward_message", language: language)) {
                            dismiss()
                            onForward()
                        }

                        if canDraftRoutine {
                            TownHairline(startInset: 50, color: colors.dividerInset)
                            actionRow(icon: .townWork, label: TownL10n.string("graphite_routine", language: language)) {
                                dismiss()
                                onDraftRoutine()
                            }
                        }

                        if !message.displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            TownHairline(startInset: 50, color: colors.dividerInset)
                            actionRow(icon: .townCopy, label: TownL10n.string("chat_actions_copy_text", language: language)) {
                                dismiss()
                                onCopyFull()
                            }

                            TownHairline(startInset: 50, color: colors.dividerInset)
                            actionRow(icon: .townLibrary, label: TownL10n.string("ios_chat_copy_excerpt", language: language)) {
                                dismiss()
                                onCopyExcerpt()
                            }
                        }

                        if isOwnMessage, let onEditResend {
                            TownHairline(startInset: 50, color: colors.dividerInset)
                            actionRow(icon: .townCompose, label: TownL10n.string("ios_chat_edit_resend", language: language)) {
                                dismiss()
                                onEditResend()
                            }
                        }

                        if let onDeleteLocal {
                            TownHairline(startInset: 50, color: colors.dividerInset)
                            actionRow(icon: .townTrash, label: TownL10n.string("ios_chat_delete_local", language: language), destructive: true) {
                                dismiss()
                                onDeleteLocal()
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
                }
                .padding(.bottom, 16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("chat_actions_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func actionRow(
        icon: TownIconName,
        label: String,
        destructive: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                TownIcon(icon, size: 17, tint: destructive ? colors.danger : colors.inkSecondary)
                    .frame(width: 22)
                Text(label)
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(destructive ? colors.danger : colors.ink)
                Spacer()
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Select & Copy Message Excerpt Sheet

public struct MessageExcerptCopySheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    public let text: String
    public let onCopied: () -> Void

    public init(text: String, onCopied: @escaping () -> Void) {
        self.text = text
        self.onCopied = onCopied
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                Text(text)
                    .font(TownTypography.body)
                    .foregroundStyle(colors.ink)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
            }
            .background(colors.canvasChat.ignoresSafeArea())
            .navigationTitle(TownL10n.string("ios_chat_copy_excerpt", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("chat_actions_copy_text", language: language)) {
                        UIPasteboard.general.string = text
                        onCopied()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Forward Room Picker Sheet

public struct ForwardRoomPickerSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let currentRoomId: String
    public let onSelectRoom: (RoomListItemDTO) -> Void

    public init(store: LingerAppStore, currentRoomId: String, onSelectRoom: @escaping (RoomListItemDTO) -> Void) {
        self.store = store
        self.currentRoomId = currentRoomId
        self.onSelectRoom = onSelectRoom
    }

    public var body: some View {
        let targets = eligibleForwardRooms(store.roomsScope.rooms, currentRoomId: currentRoomId)
        NavigationStack {
            Group {
                if targets.isEmpty {
                    Text(TownL10n.string("chat_actions_forward_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                        .padding(24)
                } else {
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(Array(targets.enumerated()), id: \.element.id) { idx, room in
                                Button {
                                    dismiss()
                                    onSelectRoom(room)
                                } label: {
                                    HStack(spacing: 12) {
                                        TownRoomAvatarView(
                                            specs: roomSpecs(room),
                                            fallbackSeed: room.name,
                                            size: 36
                                        )
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(room.name)
                                                .font(TownTypography.rowTitle)
                                                .foregroundStyle(colors.ink)
                                                .lineLimit(1)
                                            Text(room.isDirect
                                                ? TownL10n.string("chat_actions_forward_direct_subtitle", language: language)
                                                : formatMemberCountLabel(count: max(1, room.memberPreview.count), language: language))
                                                .font(TownTypography.badge)
                                                .foregroundStyle(colors.inkMuted)
                                        }
                                        Spacer()
                                        TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 10)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if idx < targets.count - 1 {
                                    TownHairline(startInset: 64, color: colors.dividerInset)
                                }
                            }
                        }
                    }
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("chat_actions_forward_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_cancel", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }

    private func roomSpecs(_ room: RoomListItemDTO) -> [TownAvatarSpec] {
        if let peer = room.directPeer {
            return [store.avatarSpec(forActorId: peer.id, fallbackSeed: peer.displayName.isEmpty ? room.name : peer.displayName)]
        }
        let specs = room.memberPreview.prefix(4).map {
            store.avatarSpec(forActorId: $0.id, fallbackSeed: $0.displayName.isEmpty ? $0.id : $0.displayName)
        }
        return specs.isEmpty ? [TownAvatarSpec.fromSeed(room.name)] : specs
    }
}

// MARK: - Searchable /Skill Picker Sheet

public struct SkillPickerSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    public let skills: [SkillManifestDTO]
    public let onSelectSkill: (SkillManifestDTO) -> Void

    @State private var query: String

    public init(skills: [SkillManifestDTO], initialQuery: String = "", onSelectSkill: @escaping (SkillManifestDTO) -> Void) {
        self.skills = skills
        self.onSelectSkill = onSelectSkill
        self._query = State(initialValue: initialQuery)
    }

    public var body: some View {
        let filtered = SkillPickerLogic.filterSkills(skills, query: query)
        NavigationStack {
            VStack(spacing: 10) {
                HStack(spacing: 8) {
                    TownIcon(.townSearch, size: 15, tint: colors.inkMuted)
                    TextField(TownL10n.string("room_admin_skill_picker_search", language: language), text: $query)
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )
                .padding(.horizontal, 16)
                .padding(.top, 8)

                if filtered.isEmpty {
                    Spacer()
                    Text(TownL10n.string("room_admin_skill_picker_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                    Spacer()
                } else {
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(Array(filtered.enumerated()), id: \.element.id) { idx, skill in
                                Button {
                                    dismiss()
                                    onSelectSkill(skill)
                                } label: {
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 8) {
                                                Text(SkillPickerLogic.formatSkillToken(skill))
                                                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                                                    .foregroundStyle(colors.ink)
                                                if !skill.accessScope.isEmpty {
                                                    TownBadge(label: skill.accessScope)
                                                }
                                            }
                                            let desc = skill.description.isEmpty ? skill.packageName : skill.description
                                            if !desc.isEmpty {
                                                Text(desc)
                                                    .font(TownTypography.meta)
                                                    .foregroundStyle(colors.inkMuted)
                                                    .lineLimit(2)
                                            }
                                        }
                                        Spacer()
                                        TownIcon(.townSparkles, size: 15, tint: colors.inkSubtle)
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 11)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if idx < filtered.count - 1 {
                                    TownHairline(startInset: 16, color: colors.dividerInset)
                                }
                            }
                        }
                    }
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("room_admin_skill_picker_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Composer Attach / Reference Sheet

public struct ComposerAttachSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let room: RoomListItemDTO?
    public let skills: [SkillManifestDTO]
    public let onInsertMention: (String) -> Void
    public let onInsertSkill: (SkillManifestDTO) -> Void
    public let onOpenSkillPicker: () -> Void
    public let onPickPhoto: () -> Void
    public let onPickFile: () -> Void

    public init(
        store: LingerAppStore,
        room: RoomListItemDTO?,
        skills: [SkillManifestDTO],
        onInsertMention: @escaping (String) -> Void,
        onInsertSkill: @escaping (SkillManifestDTO) -> Void,
        onOpenSkillPicker: @escaping () -> Void,
        onPickPhoto: @escaping () -> Void,
        onPickFile: @escaping () -> Void
    ) {
        self.store = store
        self.room = room
        self.skills = skills
        self.onInsertMention = onInsertMention
        self.onInsertSkill = onInsertSkill
        self.onOpenSkillPicker = onOpenSkillPicker
        self.onPickPhoto = onPickPhoto
        self.onPickFile = onPickFile
    }

    private var agentMembers: [ActorRefDTO] {
        var list = (room?.memberPreview ?? []).filter { $0.kind.lowercased() != "human" && !$0.displayName.isEmpty }
        if let peer = room?.directPeer, peer.kind.lowercased() != "human", !peer.displayName.isEmpty {
            if !list.contains(where: { $0.id == peer.id }) { list.append(peer) }
        }
        return list
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !agentMembers.isEmpty {
                        Text(TownL10n.string("chat_attach_mention", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 16)

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(agentMembers) { agent in
                                    Button {
                                        dismiss()
                                        onInsertMention(agent.displayName)
                                    } label: {
                                        HStack(spacing: 6) {
                                            TownAgentAvatarView(
                                                spec: store.avatarSpec(forActorId: agent.id, fallbackSeed: agent.displayName),
                                                size: 20
                                            )
                                            Text("@\(agent.displayName)")
                                                .font(TownTypography.badge)
                                                .foregroundStyle(colors.ink)
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 8)
                                        .background(
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .fill(colors.muted)
                                                .overlay(
                                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                                )
                                        )
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.horizontal, 16)
                        }
                    }

                    Text(TownL10n.string("chat_attach_skill", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                        .padding(.horizontal, 16)

                    if !skills.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(skills.prefix(6)) { skill in
                                    Button {
                                        dismiss()
                                        onInsertSkill(skill)
                                    } label: {
                                        Text(SkillPickerLogic.formatSkillToken(skill))
                                            .font(.system(size: 12, weight: .medium, design: .monospaced))
                                            .foregroundStyle(colors.ink)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 8)
                                            .background(
                                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                    .fill(colors.muted)
                                                    .overlay(
                                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                            .stroke(colors.borderHairline, lineWidth: 0.75)
                                                    )
                                            )
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.horizontal, 16)
                        }
                    }

                    VStack(spacing: 0) {
                        sheetRow(
                            icon: .townSparkles,
                            title: TownL10n.format("room_admin_skill_picker_browse", language: language, Int64(skills.count)),
                            subtitle: nil
                        ) {
                            dismiss()
                            onOpenSkillPicker()
                        }
                        TownHairline(startInset: 50, color: colors.dividerInset)
                        sheetRow(
                            icon: .townImage,
                            title: TownL10n.string("chat_attach_photo", language: language),
                            subtitle: TownL10n.string("chat_actions_attach_photo_subtitle", language: language)
                        ) {
                            dismiss()
                            onPickPhoto()
                        }
                        TownHairline(startInset: 50, color: colors.dividerInset)
                        sheetRow(
                            icon: .townFolder,
                            title: TownL10n.string("chat_attach_file", language: language),
                            subtitle: TownL10n.string("chat_actions_attach_file_subtitle", language: language)
                        ) {
                            dismiss()
                            onPickFile()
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
                }
                .padding(.vertical, 12)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("chat_attach_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }

    private func sheetRow(
        icon: TownIconName,
        title: String,
        subtitle: String?,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                TownIcon(icon, size: 18, tint: colors.inkSecondary)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                }
                Spacer()
                TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Draft Automation Sheet (Hard Privacy Redline: Empty Initial Instruction)

/// Starts strictly empty (`ChatRoutineDraft.empty(roomId:)`) with zero copied conversation text
/// or private attachment contents; cancelling discards cleanly without saving.
public struct ChatRoutineSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let room: RoomListItemDTO

    @State private var draft: ChatRoutineDraft
    @State private var showReviewConfirm = false

    public init(store: LingerAppStore, room: RoomListItemDTO) {
        self.store = store
        self.room = room
        // HARD REDLINE: strictly empty initial draft, never seeded from message text or attachments.
        self._draft = State(initialValue: ChatRoutineDraft.empty(roomId: room.id))
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 10) {
                        TownIcon(.townShield, size: 17, tint: colors.info)
                        Text(TownL10n.string("graphite_routine_explain", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .fill(colors.attentionSurface)
                    )

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("ios_routine_name_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkMuted)
                        TextField(TownL10n.string("ios_routine_name_placeholder", language: language), text: $draft.name)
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
                        Text(TownL10n.string("ios_routine_instruction_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkMuted)
                        TextField(
                            TownL10n.string("ios_routine_instruction_placeholder", language: language),
                            text: $draft.instruction,
                            axis: .vertical
                        )
                        .lineLimit(3 ... 7)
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
                        Text(TownL10n.string("ios_routine_schedule_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkMuted)
                        Picker("", selection: $draft.cadence) {
                            ForEach(RoutineCadencePreset.allCases) { preset in
                                Text(TownL10n.string(preset.titleKey, language: language)).tag(preset)
                            }
                        }
                        .pickerStyle(.segmented)
                    }

                    Text(TownL10n.format("graphite_routine_room", language: language, room.name))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                    Text(TownL10n.string("graphite_routine_target", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkSubtle)

                    if store.core.demoMode {
                        Text(TownL10n.string("graphite_routine_demo", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.warnText)
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("graphite_routine", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_cancel", language: language)) {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("graphite_routine_review", language: language)) {
                        showReviewConfirm = true
                    }
                    .fontWeight(.semibold)
                    .disabled(!draft.isValidForSubmission)
                }
            }
            .alert(
                TownL10n.string("graphite_routine_review", language: language),
                isPresented: $showReviewConfirm
            ) {
                Button(TownL10n.string("graphite_routine_back", language: language), role: .cancel) {}
                if !store.core.demoMode {
                    Button(TownL10n.string("graphite_routine_confirm", language: language)) {
                        Task {
                            let ok = await store.createAutomationFromChat(draft)
                            if ok { dismiss() }
                        }
                    }
                }
            } message: {
                Text("\(draft.name)\n\(draft.instruction)\n\(TownL10n.format("graphite_routine_room", language: language, room.name))")
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
}
