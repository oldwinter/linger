import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import PhotosUI
import SwiftUI
import UIKit

// MARK: - Live Agents Section View (1:1 parity with Android LiveAgentsSection.kt)

public struct LiveAgentsSectionView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var controller: OpsController { store.opsController }
    private var ui: OpsUiState { controller.state }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 8) {
                    Text(TownL10n.format("ops_agents_title", language: language, Int64(ui.agents.count)))
                        .font(TownTypography.eyebrow)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                    Spacer()
                    TownCompactButton(
                        label: TownL10n.string("ops_agents_new_short", language: language),
                        leadingIcon: .townPlus,
                        primary: true
                    ) {
                        controller.openCreateAgent()
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                TownHairline()

                if let err = ui.agentsError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                }

                if ui.agentsLoading && !ui.agentsLoaded && ui.agents.isEmpty {
                    HStack {
                        Spacer()
                        ProgressView().tint(colors.ink)
                        Spacer()
                    }
                    .padding(.vertical, 48)
                } else if ui.agents.isEmpty {
                    TownEmptyState(
                        icon: .townSparkles,
                        title: TownL10n.string("ops_agents_empty_title", language: language),
                        subtitle: TownL10n.string("ops_agents_empty_body", language: language),
                        actionLabel: TownL10n.string("ops_agents_create_btn", language: language)
                    ) {
                        controller.openCreateAgent()
                    }
                    .padding(.top, 24)
                } else {
                    ForEach(Array(ui.agents.enumerated()), id: \.element.id) { idx, agent in
                        OpsAgentRowView(
                            agent: agent,
                            availability: ui.agentAvailability[agent.id],
                            avatarSpec: store.avatarSpec(forActorId: agent.id, fallbackSeed: agent.displayName),
                            onOpenDetail: {
                                Task { await controller.openAgentDetail(agent) }
                            },
                            onOpenDm: {
                                Task { await store.openDirectChatWithAgent(agentActorId: agent.id, displayName: agent.displayName) }
                            }
                        )
                        if idx < ui.agents.count - 1 {
                            TownHairline(startInset: 70)
                        }
                    }
                }

                Spacer(minLength: 24)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { ui.selectedAgent != nil },
                set: { if !$0 { controller.dismissAgentDetail() } }
            )
        ) {
            if let selected = ui.selectedAgent {
                AgentDetailEditorSheetView(
                    agent: selected,
                    avatarSpec: store.avatarSpec(forActorId: selected.id, fallbackSeed: selected.displayName),
                    skillManifests: ui.skillManifests,
                    fetchedBindings: ui.selectedAgentBindings,
                    bindingsLoading: ui.bindingsLoading,
                    togglingSkillIds: ui.togglingSkillIds,
                    busy: ui.agentBusy,
                    error: ui.agentSheetError,
                    onDismiss: { controller.dismissAgentDetail() },
                    onOpenDm: {
                        controller.dismissAgentDetail()
                        Task { await store.openDirectChatWithAgent(agentActorId: selected.id, displayName: selected.displayName) }
                    },
                    onEditAvatar: {
                        controller.openAvatarPicker(for: selected)
                    },
                    onSave: { name, desc, model, instructions in
                        Task {
                            await controller.updateAgent(
                                selected,
                                name: name,
                                description: desc,
                                model: model,
                                instructions: instructions,
                                successToast: { TownL10n.format("ops_agents_toast_saved", language: language, $0) }
                            )
                        }
                    },
                    onToggleSkill: { skill, enabled in
                        Task { await controller.toggleAgentSkill(agent: selected, skill: skill, enable: enabled) }
                    },
                    onRequestDelete: {
                        controller.setDeleteAgentConfirmOpen(true)
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { ui.avatarPickerAgent != nil },
                set: { if !$0 { controller.dismissAvatarPicker() } }
            )
        ) {
            if let agent = ui.avatarPickerAgent {
                AgentAvatarPickerSheetView(
                    agent: agent,
                    currentSpec: store.avatarSpec(forActorId: agent.id, fallbackSeed: agent.displayName),
                    busy: ui.agentBusy,
                    onDismiss: { controller.dismissAvatarPicker() },
                    onSave: { avatarKey, avatarImage in
                        Task {
                            await controller.updateAgentAvatar(
                                agent,
                                avatarKey: avatarKey,
                                avatarImage: avatarImage,
                                successToast: { TownL10n.format("ops_agents_toast_avatar_saved", language: language, $0) }
                            )
                        }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { ui.createAgentOpen },
                set: { if !$0 { controller.dismissCreateAgent() } }
            )
        ) {
            CreateAgentSheetView(
                busy: ui.agentBusy,
                error: ui.agentSheetError,
                onDismiss: { controller.dismissCreateAgent() },
                onCreate: { draft in
                    Task {
                        await controller.createAgent(
                            draft: draft,
                            successToast: { TownL10n.format("ops_agents_toast_created", language: language, $0) }
                        )
                    }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(
            isPresented: Binding(
                get: { ui.deleteAgentConfirmOpen && ui.selectedAgent != nil },
                set: { if !$0 { controller.setDeleteAgentConfirmOpen(false) } }
            )
        ) {
            if let selected = ui.selectedAgent {
                TownConfirmSheet(
                    title: TownL10n.format("ops_agents_delete_title", language: language, selected.displayName),
                    bodyText: TownL10n.string("ops_agents_delete_body", language: language),
                    confirmLabel: TownL10n.string("ops_agents_delete_btn", language: language),
                    destructive: true,
                    loading: ui.agentBusy,
                    onCancel: { controller.setDeleteAgentConfirmOpen(false) },
                    onConfirm: {
                        Task {
                            await controller.deleteSelectedAgent(
                                successToast: { TownL10n.format("ops_agents_toast_deleted", language: language, $0) }
                            )
                        }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .task(id: store.currentWorkspace?.id) {
            if let workspace = store.currentWorkspace, !ui.agentsLoaded && !ui.agentsLoading {
                await controller.refreshAgents(workspace: workspace)
            }
        }
    }
}

// MARK: - Agent List Row

private struct OpsAgentRowView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let agent: OpsAgentDTO
    let availability: AgentAvailabilitySnapshotDTO?
    let avatarSpec: TownAvatarSpec
    let onOpenDetail: () -> Void
    let onOpenDm: () -> Void

    var body: some View {
        let statusCode = (availability?.availability.status.isEmpty == false) ? availability!.availability.status : "ready"
        let tone = OpsAgentSkillsHelper.availabilityTone(statusCode)
        let dotColor = opsStatusDotColor(tone, colors: colors)
        let statusText = opsAgentStatusLabel(statusCode, customLabel: availability?.availability.label, language: language)

        HStack(spacing: 12) {
            Button(action: onOpenDetail) {
                HStack(spacing: 12) {
                    TownAgentAvatarView(spec: avatarSpec, size: TownSpacing.rowIconWell)
                        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 8) {
                            Text(agent.displayName)
                                .font(TownTypography.rowTitle.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            TownBadge(
                                label: statusText,
                                dotColor: dotColor,
                                borderColor: colors.borderHairline
                            )
                        }

                        if !agent.description.isEmpty {
                            Text(agent.description)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                                .lineLimit(1)
                        }

                        let metaParts: [String] = {
                            var parts: [String] = []
                            if !agent.runtime.model.isEmpty {
                                let clean = agent.runtime.model.hasPrefix("localmodels/")
                                    ? String(agent.runtime.model.dropFirst("localmodels/".count))
                                    : agent.runtime.model
                                parts.append(clean)
                            }
                            if agent.enabledSkillCount > 0 {
                                parts.append(TownL10n.format("ops_agents_skills_count", language: language, Int64(agent.enabledSkillCount)))
                            }
                            return parts
                        }()
                        if !metaParts.isEmpty {
                            Text(metaParts.joined(separator: " · "))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(TownRowPressButtonStyle())

            Button(action: onOpenDm) {
                HStack(spacing: 4) {
                    TownIcon(.townRooms, size: 13, tint: colors.ink)
                    Text(TownL10n.string("ops_agents_dm_btn", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.ink)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                        .fill(colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.5)
                        )
                )
                .frame(minHeight: TownSpacing.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.format("ops_agents_open_dm_cd", language: language, agent.displayName))
        }
        .padding(.leading, 16)
        .padding(.trailing, 10)
    }
}

// MARK: - Agent Detail Editor Sheet

private struct AgentDetailEditorSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let agent: OpsAgentDTO
    let avatarSpec: TownAvatarSpec
    let skillManifests: [SkillManifestDTO]
    let fetchedBindings: [AgentSkillBindingDTO]?
    let bindingsLoading: Bool
    let togglingSkillIds: Set<String>
    let busy: Bool
    let error: String?
    let onDismiss: () -> Void
    let onOpenDm: () -> Void
    let onEditAvatar: () -> Void
    let onSave: (String, String, String, String) -> Void
    let onToggleSkill: (SkillManifestDTO, Bool) -> Void
    let onRequestDelete: () -> Void

    @State private var editName: String
    @State private var editDesc: String
    @State private var editModel: String
    @State private var editInstructions: String

    init(
        agent: OpsAgentDTO,
        avatarSpec: TownAvatarSpec,
        skillManifests: [SkillManifestDTO],
        fetchedBindings: [AgentSkillBindingDTO]?,
        bindingsLoading: Bool,
        togglingSkillIds: Set<String>,
        busy: Bool,
        error: String?,
        onDismiss: @escaping () -> Void,
        onOpenDm: @escaping () -> Void,
        onEditAvatar: @escaping () -> Void,
        onSave: @escaping (String, String, String, String) -> Void,
        onToggleSkill: @escaping (SkillManifestDTO, Bool) -> Void,
        onRequestDelete: @escaping () -> Void
    ) {
        self.agent = agent
        self.avatarSpec = avatarSpec
        self.skillManifests = skillManifests
        self.fetchedBindings = fetchedBindings
        self.bindingsLoading = bindingsLoading
        self.togglingSkillIds = togglingSkillIds
        self.busy = busy
        self.error = error
        self.onDismiss = onDismiss
        self.onOpenDm = onOpenDm
        self.onEditAvatar = onEditAvatar
        self.onSave = onSave
        self.onToggleSkill = onToggleSkill
        self.onRequestDelete = onRequestDelete
        self._editName = State(initialValue: agent.displayName)
        self._editDesc = State(initialValue: agent.description)
        self._editModel = State(initialValue: agent.runtime.model)
        self._editInstructions = State(initialValue: agent.instructions)
    }

    var body: some View {
        let enabledSkills = OpsAgentSkillsHelper.effectiveEnabledSkillIds(agent: agent, fetchedBindings: fetchedBindings)

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 12) {
                        Button(action: onEditAvatar) {
                            TownAgentAvatarView(spec: avatarSpec, size: 52)
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)

                        VStack(alignment: .leading, spacing: 4) {
                            TownBadge(
                                label: (agent.agentType.isEmpty || agent.agentType.lowercased() == "specialist")
                                    ? TownL10n.string("ops_agents_type_specialist", language: language)
                                    : agent.agentType
                            )
                            if !enabledSkills.isEmpty {
                                Text(TownL10n.format("ops_agents_skills_count", language: language, Int64(enabledSkills.count)))
                                    .font(TownTypography.badge)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }
                        Spacer()
                        TownCompactButton(
                            label: TownL10n.string("ops_agents_avatar_edit_btn", language: language),
                            leadingIcon: .townImage,
                            enabled: !busy,
                            action: onEditAvatar
                        )
                    }

                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("ops_agents_name_label", language: language),
                        placeholder: TownL10n.string("ops_agents_name_placeholder", language: language),
                        text: $editName,
                        autocapitalization: .words,
                        enabled: !busy
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("ops_agents_desc_label", language: language),
                        placeholder: TownL10n.string("ops_agents_desc_placeholder", language: language),
                        text: $editDesc,
                        autocapitalization: .sentences,
                        enabled: !busy
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("ops_agents_model_label", language: language),
                        placeholder: TownL10n.string("ops_agents_model_placeholder", language: language),
                        text: $editModel,
                        enabled: !busy,
                        monospaced: true
                    )

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("ops_agents_instructions_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TextEditor(text: $editInstructions)
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 96)
                            .padding(10)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.75)
                                    )
                            )
                            .disabled(busy)
                    }

                    TownPrimaryButton(
                        label: TownL10n.string(busy ? "ops_agents_saving" : "ops_agents_save_changes", language: language),
                        loading: busy,
                        enabled: !busy && !editName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        onSave(editName, editDesc, editModel, editInstructions)
                    }

                    TownHairline()

                    // Skill Bindings
                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.format("ops_agents_skills_title", language: language, Int64(skillManifests.count)))
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ops_agents_skills_subtitle", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)

                        if bindingsLoading {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(TownL10n.string("ops_agents_skills_loading", language: language))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            }
                            .padding(.vertical, 6)
                        } else if skillManifests.isEmpty {
                            Text(TownL10n.string("ops_agents_skills_empty", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkSubtle)
                        } else {
                            VStack(spacing: 0) {
                                ForEach(Array(skillManifests.enumerated()), id: \.element.skillId) { idx, skill in
                                    if idx > 0 { TownHairline(startInset: 12) }
                                    let isOn = enabledSkills.contains(skill.skillId)
                                    let isToggling = togglingSkillIds.contains(skill.skillId)
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 6) {
                                                Text(skill.name.isEmpty ? skill.skillId : skill.name)
                                                    .font(TownTypography.rowTitle.weight(.semibold))
                                                    .foregroundStyle(colors.ink)
                                                    .lineLimit(1)
                                                if !skill.manifestVersion.isEmpty {
                                                    Text("v\(skill.manifestVersion)")
                                                        .font(TownTypography.code)
                                                        .foregroundStyle(colors.inkSubtle)
                                                }
                                            }
                                            if !skill.description.isEmpty {
                                                Text(skill.description)
                                                    .font(TownTypography.meta)
                                                    .foregroundStyle(colors.inkMuted)
                                                    .lineLimit(2)
                                            }
                                        }
                                        Spacer(minLength: 6)
                                        if isToggling {
                                            ProgressView().controlSize(.small)
                                        } else {
                                            Toggle("", isOn: Binding(
                                                get: { isOn },
                                                set: { next in onToggleSkill(skill, next) }
                                            ))
                                            .labelsHidden()
                                            .tint(colors.ink)
                                            .disabled(busy)
                                        }
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 9)
                                }
                            }
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.75)
                                    )
                            )
                        }
                    }

                    TownDestructiveButton(
                        label: TownL10n.string("ops_agents_delete_btn", language: language),
                        leadingIcon: .townTrash,
                        enabled: !busy,
                        action: onRequestDelete
                    )
                    .padding(.top, 4)
                }
                .padding(20)
            }
            .background(colors.surface)
            .navigationTitle(agent.displayName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("ops_agents_cancel", language: language), action: onDismiss)
                        .foregroundStyle(colors.inkSecondary)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("ops_agents_dm_btn", language: language), action: onOpenDm)
                        .fontWeight(.semibold)
                        .foregroundStyle(colors.ink)
                }
            }
        }
        .presentationDetents([.large])
    }
}

// MARK: - Create Agent Sheet (5 Starter Templates)

private struct CreateAgentSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let busy: Bool
    let error: String?
    let onDismiss: () -> Void
    let onCreate: (AgentDraft) -> Void

    @State private var draft = AgentDraft()

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("ops_agents_templates_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(AgentTemplateCatalog.templates) { tpl in
                                    TownFilterChip(
                                        label: templateLabel(tpl.id),
                                        selected: draft.templateId == tpl.id
                                    ) {
                                        draft = AgentTemplateCatalog.applyTemplate(tpl)
                                    }
                                }
                            }
                        }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("ops_agents_name_label", language: language),
                        placeholder: TownL10n.string("ops_agents_create_name_placeholder", language: language),
                        text: $draft.name,
                        autocapitalization: .words,
                        enabled: !busy
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("ops_agents_desc_label", language: language),
                        placeholder: TownL10n.string("ops_agents_create_desc_placeholder", language: language),
                        text: $draft.description,
                        autocapitalization: .sentences,
                        enabled: !busy
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("ops_agents_create_model_label", language: language),
                        placeholder: TownL10n.string("ops_agents_model_placeholder", language: language),
                        text: $draft.model,
                        enabled: !busy,
                        monospaced: true
                    )

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("ops_agents_instructions_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TextEditor(text: $draft.instructions)
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 96)
                            .padding(10)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.75)
                                    )
                            )
                            .disabled(busy)
                    }

                    TownPrimaryButton(
                        label: TownL10n.string(busy ? "ops_agents_creating" : "ops_agents_create_btn", language: language),
                        loading: busy,
                        enabled: !busy && draft.canCreate
                    ) {
                        onCreate(draft)
                    }
                }
                .padding(20)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("ops_agents_create_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("ops_agents_cancel", language: language), action: onDismiss)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
        }
        .presentationDetents([.large])
    }

    private func templateLabel(_ id: String) -> String {
        switch id {
        case AgentTemplateCatalog.releaseReviewerId: return TownL10n.string("ops_agents_tpl_release_reviewer", language: language)
        case AgentTemplateCatalog.researchAnalystId: return TownL10n.string("ops_agents_tpl_research_analyst", language: language)
        case AgentTemplateCatalog.notesClerkId: return TownL10n.string("ops_agents_tpl_notes_clerk", language: language)
        case AgentTemplateCatalog.incidentTriageId: return TownL10n.string("ops_agents_tpl_incident_triage", language: language)
        default: return TownL10n.string("ops_agents_tpl_blank", language: language)
        }
    }
}

// MARK: - 81-Character Music Avatar Picker Sheet + 11 Botanical Swatches + Photo Upload

private struct AgentAvatarPickerSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let agent: OpsAgentDTO
    let currentSpec: TownAvatarSpec
    let busy: Bool
    let onDismiss: () -> Void
    let onSave: (String, String?) -> Void

    private static let swatchHexes: [String] = [
        "#C85028", "#6C781E", "#3A7E85", "#857200", "#3D7D63",
        "#C4406D", "#497A4D", "#7F5D99", "#966718", "#4D6FA8", "#8C5F57",
    ]

    @State private var selectedFigure: String
    @State private var selectedHex: String
    @State private var familyFilter: AvatarFamily? = nil
    @State private var showPhotoPicker: Bool = false
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var customPhotoDataUri: String?
    @State private var customPhotoPreview: UIImage?
    @State private var photoError: String?

    init(
        agent: OpsAgentDTO,
        currentSpec: TownAvatarSpec,
        busy: Bool,
        onDismiss: @escaping () -> Void,
        onSave: @escaping (String, String?) -> Void
    ) {
        self.agent = agent
        self.currentSpec = currentSpec
        self.busy = busy
        self.onDismiss = onDismiss
        self.onSave = onSave
        self._selectedFigure = State(initialValue: currentSpec.figure)
        self._selectedHex = State(initialValue: currentSpec.bgHex)
    }

    private var filteredEntries: [CanonicalAvatarEntry] {
        guard let familyFilter else { return CanonicalAvatarCatalog.entries }
        return CanonicalAvatarCatalog.entries.filter { $0.family == familyFilter }
    }

    private var previewSpec: TownAvatarSpec {
        TownAvatarSpec.from(figure: selectedFigure, bgHex: selectedHex, fallbackSeed: agent.id)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // Preview & Custom Photo controls
                HStack(spacing: 14) {
                    if let customPhotoPreview {
                        Image(uiImage: customPhotoPreview)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 60, height: 60)
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    } else {
                        TownAgentAvatarView(spec: previewSpec, size: 60)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text(agent.displayName)
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.ink)
                        HStack(spacing: 8) {
                            TownCompactButton(
                                label: TownL10n.string("ops_agents_avatar_upload_btn", language: language),
                                leadingIcon: .townImage,
                                enabled: !busy
                            ) {
                                showPhotoPicker = true
                            }
                            if customPhotoDataUri != nil {
                                Button {
                                    customPhotoDataUri = nil
                                    customPhotoPreview = nil
                                } label: {
                                    Text(TownL10n.string("ops_agents_avatar_clear_photo_btn", language: language))
                                        .font(TownTypography.badge.weight(.medium))
                                        .foregroundStyle(colors.inkSecondary)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    Spacer()
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 12)

                if let photoError {
                    TownNoticeBanner(message: photoError, isError: true)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 8)
                }

                // 11 Botanical Color Swatches
                VStack(alignment: .leading, spacing: 6) {
                    Text(TownL10n.string("ops_agents_avatar_color_label", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                        .padding(.horizontal, 20)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 10) {
                            ForEach(Self.swatchHexes, id: \.self) { hex in
                                let selected = selectedHex.caseInsensitiveCompare(hex) == .orderedSame
                                Button {
                                    selectedHex = hex
                                    customPhotoDataUri = nil
                                    customPhotoPreview = nil
                                } label: {
                                    Circle()
                                        .fill(Color(hexString: hex) ?? colors.muted)
                                        .frame(width: 28, height: 28)
                                        .overlay(
                                            Circle()
                                                .stroke(selected ? colors.ink : Color.clear, lineWidth: 2.5)
                                                .padding(-3)
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 20)
                        .padding(.vertical, 4)
                    }
                }
                .padding(.bottom, 10)

                // Family filter strip (All / Notes / Beats / Band)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        TownFilterChip(
                            label: TownL10n.string("ios_live_avatar_family_all", language: language),
                            selected: familyFilter == nil,
                            count: CanonicalAvatarCatalog.entries.count
                        ) { familyFilter = nil }
                        TownFilterChip(
                            label: TownL10n.string("ios_live_avatar_family_note", language: language),
                            selected: familyFilter == .note
                        ) { familyFilter = .note }
                        TownFilterChip(
                            label: TownL10n.string("ios_live_avatar_family_beat", language: language),
                            selected: familyFilter == .beat
                        ) { familyFilter = .beat }
                        TownFilterChip(
                            label: TownL10n.string("ios_live_avatar_family_band", language: language),
                            selected: familyFilter == .band
                        ) { familyFilter = .band }
                    }
                    .padding(.horizontal, 20)
                    .padding(.bottom, 8)
                }

                TownHairline()

                // 81-character grid
                ScrollView {
                    LazyVGrid(
                        columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 5),
                        spacing: 10
                    ) {
                        ForEach(filteredEntries) { entry in
                            let selected = customPhotoDataUri == nil && selectedFigure == entry.figure
                            let spec = TownAvatarSpec.from(
                                figure: entry.figure,
                                bgHex: selected ? selectedHex : entry.defaultBgHex,
                                fallbackSeed: entry.figure
                            )
                            Button {
                                selectedFigure = entry.figure
                                selectedHex = entry.defaultBgHex
                                customPhotoDataUri = nil
                                customPhotoPreview = nil
                            } label: {
                                TownAgentAvatarView(spec: spec, size: 54)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .stroke(selected ? colors.ink : Color.clear, lineWidth: 2.5)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(16)
                }

                TownHairline()

                TownPrimaryButton(
                    label: TownL10n.string("ops_agents_avatar_save_btn", language: language),
                    loading: busy,
                    enabled: !busy
                ) {
                    let cleanHex = selectedHex.replacingOccurrences(of: "#", with: "").uppercased()
                    let key = "figure:\(selectedFigure):\(cleanHex)"
                    onSave(key, customPhotoDataUri)
                }
                .padding(16)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("ops_agents_avatar_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("ops_agents_cancel", language: language), action: onDismiss)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
            .photosPicker(isPresented: $showPhotoPicker, selection: $selectedPhotoItem, matching: .images)
            .onChange(of: selectedPhotoItem) { _, newItem in
                guard let newItem else { return }
                Task {
                    if let data = try? await newItem.loadTransferable(type: Data.self),
                       let image = UIImage(data: data),
                       let jpeg = image.jpegData(compressionQuality: 0.78)
                    {
                        customPhotoPreview = image
                        customPhotoDataUri = "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
                        photoError = nil
                    } else {
                        photoError = TownL10n.string("ops_agents_avatar_read_error", language: language)
                    }
                }
            }
        }
        .presentationDetents([.large])
    }
}

// MARK: - Helpers

private func opsStatusDotColor(_ tone: OpsStatusTone, colors: TownColors) -> Color {
    switch tone {
    case .success: return colors.successDot
    case .info: return colors.infoDot
    case .warn: return colors.warn
    case .danger: return colors.dangerDot
    case .neutral: return colors.inkSubtle
    }
}

private func opsAgentStatusLabel(_ statusCode: String, customLabel: String?, language: AppLanguagePreference) -> String {
    if let custom = customLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
        return custom
    }
    switch statusCode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "working": return TownL10n.string("ops_agents_status_working", language: language)
    case "busy": return TownL10n.string("ops_agents_status_busy", language: language)
    case "offline", "unavailable", "degraded": return TownL10n.string("ops_agents_status_offline", language: language)
    case "error", "failed": return TownL10n.string("ops_agents_status_error", language: language)
    default: return TownL10n.string("ops_agents_status_ready", language: language)
    }
}
