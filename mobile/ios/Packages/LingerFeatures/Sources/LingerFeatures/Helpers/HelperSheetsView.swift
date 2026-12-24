import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - 1. Helper Editor Sheet (Create w/ Live Recommendation + Edit w/ Kind-Change Guard)

public struct HelperEditorSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    public let editing: HelperDTO?
    private let capturedWorkspace: WorkspaceLease?
    public let onSaved: (HelperDTO?) -> Void
    public let onDismiss: () -> Void

    @State private var oneSentence: String = ""
    @State private var name: String = ""
    @State private var descriptionText: String = ""
    @State private var ruleText: String = ""
    @State private var selectedKind: HelperKind = .goal
    @State private var manualKindSelected: Bool = false
    @State private var followUpAnswer: String = ""
    @State private var enableReminder: Bool = false
    @State private var reminderConfirmed: Bool = false
    @State private var confirmKindChangePause: Bool = false
    @State private var idempotencyKey: String = "mob_hlp_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"

    public init(
        store: LingerAppStore,
        editing: HelperDTO?,
        workspace: WorkspaceLease? = nil,
        onSaved: @escaping (HelperDTO?) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.store = store
        self.editing = editing
        self.capturedWorkspace = workspace ?? store.currentWorkspace
        self.onSaved = onSaved
        self.onDismiss = onDismiss
        if let editing {
            _name = State(initialValue: editing.name)
            _descriptionText = State(initialValue: editing.description)
            _ruleText = State(initialValue: editing.rule)
            _selectedKind = State(initialValue: editing.parsedKind)
        }
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    private var isWorkspaceValid: Bool {
        activeWorkspace != nil
    }

    private var ctrl: HelpersController { store.helpersController }
    private var lang: AppLanguagePreference { store.languagePreference }

    private var needsKindChangeReminderConfirm: Bool {
        guard let editing else { return false }
        return editing.parsedKind == .ongoing && selectedKind != .ongoing && editing.activeReminderCount > 0
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if editing == nil {
                        TownLabeledTextField(
                            label: TownL10n.string("helpers_editor_one_sentence_label", language: lang),
                            placeholder: TownL10n.string("helpers_editor_one_sentence_placeholder", language: lang),
                            text: $oneSentence,
                            autocapitalization: .sentences
                        )
                        .onChange(of: oneSentence) { _, next in
                            guard let workspace = activeWorkspace else { return }
                            Task {
                                guard workspace === store.currentWorkspace else { return }
                                await ctrl.recommend(prompt: next, manualKind: manualKindSelected ? selectedKind : nil)
                                guard workspace === store.currentWorkspace else { return }
                                if let rec = ctrl.recommendation {
                                    if !manualKindSelected {
                                        selectedKind = rec.parsedKind
                                    }
                                    if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !rec.suggestedName.isEmpty {
                                        name = rec.suggestedName
                                    }
                                }
                            }
                        }

                        if let match = ctrl.recommendation?.match {
                            TownCard(background: colors.warnSoft, borderColor: colors.warn.opacity(0.32)) {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(TownL10n.string("helpers_match_banner_title", language: lang))
                                        .font(TownTypography.cardTitle)
                                        .foregroundStyle(colors.warnText)
                                    Text(TownL10n.formatted("helpers_match_banner_body", language: lang, match.name))
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.ink)
                                    TownCompactButton(
                                        label: TownL10n.string("helpers_match_reuse_action", language: lang),
                                        primary: true
                                    ) {
                                        onDismiss()
                                        store.openHelperDetail(match.helperId)
                                    }
                                }
                            }
                        }
                    }

                    // Purpose Cards
                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("helpers_editor_kind_label", language: lang))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)

                        ForEach(HelperKind.allCases) { kind in
                            let selected = selectedKind == kind
                            let suggested = editing == nil && ctrl.recommendation?.parsedKind == kind
                            Button {
                                selectedKind = kind
                                manualKindSelected = true
                            } label: {
                                TownCard(
                                    background: selected ? colors.muted : colors.surface,
                                    borderColor: selected ? colors.ink : colors.borderHairline
                                ) {
                                    HStack(alignment: .top, spacing: 10) {
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                Text(HelperUIFormatters.kindTitle(kind, language: lang))
                                                    .font(TownTypography.cardTitle)
                                                    .foregroundStyle(colors.ink)
                                                if suggested {
                                                    TownBadge(
                                                        text: TownL10n.string("helpers_editor_recommended_badge", language: lang),
                                                        tint: colors.info,
                                                        background: colors.canvasFlush
                                                    )
                                                }
                                            }
                                            Text(HelperUIFormatters.kindHint(kind, language: lang))
                                                .font(TownTypography.meta)
                                                .foregroundStyle(colors.inkSecondary)
                                        }
                                        Spacer()
                                        if selected {
                                            TownIcon(.townCheck, size: 16, tint: colors.ink)
                                        }
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    if needsKindChangeReminderConfirm, let editing {
                        TownCard(background: colors.warnSoft, borderColor: colors.warn.opacity(0.32)) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(TownL10n.formatted("helpers_editor_kind_change_warning", language: lang, editing.activeReminderCount))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.warnText)
                                Toggle(
                                    TownL10n.string("helpers_editor_kind_change_confirm", language: lang),
                                    isOn: $confirmKindChangePause
                                )
                                .font(TownTypography.meta.weight(.medium))
                                .tint(colors.ink)
                            }
                        }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_editor_name_label", language: lang),
                        placeholder: TownL10n.string("helpers_editor_name_placeholder", language: lang),
                        text: $name,
                        autocapitalization: .words
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_editor_description_label", language: lang),
                        placeholder: TownL10n.string("helpers_editor_description_placeholder", language: lang),
                        text: $descriptionText,
                        autocapitalization: .sentences
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_editor_rule_label", language: lang),
                        placeholder: TownL10n.string("helpers_editor_rule_placeholder", language: lang),
                        text: $ruleText,
                        autocapitalization: .sentences
                    )

                    if editing == nil {
                        let followLabelKey: String = switch selectedKind {
                        case .goal: "helpers_followup_goal"
                        case .ongoing: "helpers_followup_ongoing"
                        case .reference: "helpers_followup_reference"
                        }
                        let followPlaceholderKey: String = switch selectedKind {
                        case .goal: "helpers_followup_goal_placeholder"
                        case .ongoing: "helpers_followup_ongoing_placeholder"
                        case .reference: "helpers_followup_reference_placeholder"
                        }
                        TownLabeledTextField(
                            label: TownL10n.string(followLabelKey, language: lang),
                            placeholder: TownL10n.string(followPlaceholderKey, language: lang),
                            text: $followUpAnswer,
                            autocapitalization: .sentences
                        )

                        if selectedKind == .ongoing {
                            TownCard {
                                VStack(alignment: .leading, spacing: 8) {
                                    Toggle(
                                        TownL10n.string("helpers_detail_reminder_enable_action", language: lang),
                                        isOn: $enableReminder
                                    )
                                    .font(TownTypography.body)
                                    .tint(colors.ink)
                                    if enableReminder {
                                        Toggle(
                                            TownL10n.string("helpers_reminder_confirm_toggle", language: lang),
                                            isOn: $reminderConfirmed
                                        )
                                        .font(TownTypography.meta)
                                        .tint(colors.ink)
                                    }
                                }
                            }
                        }
                    }

                    TownPrimaryButton(
                        label: TownL10n.string(editing == nil ? "helpers_editor_create" : "helpers_editor_save", language: lang),
                        loading: ctrl.busyAction == "create" || ctrl.busyAction == "update",
                        enabled: canSubmit
                    ) {
                        submit()
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string(editing == nil ? "helpers_editor_new_title" : "helpers_editor_edit_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang)) {
                        ctrl.clearRecommendation()
                        onDismiss()
                    }
                }
            }
        }
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if !isWorkspaceValid {
                ctrl.clearRecommendation()
                onDismiss()
            }
        }
    }

    private var canSubmit: Bool {
        let hasName = !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasName { return false }
        if needsKindChangeReminderConfirm && !confirmKindChangePause { return false }
        if editing == nil && selectedKind == .ongoing && enableReminder && !reminderConfirmed { return false }
        return true
    }

    @discardableResult
    static func submitEditor(
        store: LingerAppStore,
        editing: HelperDTO?,
        workspace: WorkspaceLease?,
        oneSentence: String,
        name: String,
        descriptionText: String,
        ruleText: String,
        selectedKind: HelperKind,
        followUpAnswer: String,
        enableReminder: Bool,
        reminderConfirmed: Bool,
        confirmKindChangePause: Bool,
        idempotencyKey: String
    ) async -> (succeeded: Bool, created: HelperDTO?) {
        guard let workspace, workspace === store.currentWorkspace else {
            return (false, nil)
        }
        if let editing {
            let patch = HelpersOrganizer.buildHelperUpdatePatch(
                editing: editing,
                name: name,
                description: descriptionText,
                rule: ruleText,
                kind: selectedKind
            )
            let ok = await store.updateHelper(
                helperId: editing.id,
                patch: patch,
                confirmKindChange: confirmKindChangePause,
                workspace: workspace
            )
            guard workspace === store.currentWorkspace else { return (false, nil) }
            return (ok, nil)
        } else {
            let desc = descriptionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? oneSentence : descriptionText
            let created = await store.createHelper(
                name: name,
                kind: selectedKind,
                description: desc,
                initialGoal: selectedKind == .goal ? oneSentence : "",
                followUpAnswer: followUpAnswer,
                rule: ruleText,
                enableReminder: enableReminder,
                reminderConfirmed: reminderConfirmed,
                sourceNoteTitle: selectedKind == .reference && !followUpAnswer.isEmpty ? name : "",
                sourceNoteContent: selectedKind == .reference ? followUpAnswer : "",
                idempotencyKey: idempotencyKey,
                workspace: workspace
            )
            guard workspace === store.currentWorkspace else { return (false, nil) }
            return (created != nil, created)
        }
    }

    private func submit() {
        guard let workspace = activeWorkspace else {
            ctrl.clearRecommendation()
            onDismiss()
            return
        }
        Task {
            let result = await Self.submitEditor(
                store: store,
                editing: editing,
                workspace: workspace,
                oneSentence: oneSentence,
                name: name,
                descriptionText: descriptionText,
                ruleText: ruleText,
                selectedKind: selectedKind,
                followUpAnswer: followUpAnswer,
                enableReminder: enableReminder,
                reminderConfirmed: reminderConfirmed,
                confirmKindChangePause: confirmKindChangePause,
                idempotencyKey: idempotencyKey
            )
            guard workspace === store.currentWorkspace else { return }
            if result.succeeded {
                if editing == nil {
                    ctrl.clearRecommendation()
                }
                onSaved(result.created)
            }
        }
    }
}

// MARK: - 2. Complete Goal Sheet (Opt-In Unchecked Default + Duplicate-Name Disambiguation)

public struct CompleteGoalSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    public let helper: HelperDTO
    public let goal: HelperGoalDTO
    public let onInspectTarget: (String) -> Void
    public let onDismiss: () -> Void

    @State private var resolutionSummary: String = ""
    @State private var selectedItemIds: Set<String> = []
    @State private var selectedTargetId: String? = nil
    @State private var attemptKey: String = "mob_done_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"

    private var ctrl: HelpersController { store.helpersController }
    private var lang: AppLanguagePreference { store.languagePreference }
    private var hostName: String { store.activeHostDisplayName ?? "" }

    private var validPreview: HelperCompletionPreviewDTO? {
        guard let preview = ctrl.completionPreview,
              HelpersOrganizer.matchesCompletionPreview(preview: preview, helperId: helper.id, goal: goal)
        else { return nil }
        return preview
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(goal.title)
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)

                    TownNoticeBanner(
                        message: TownL10n.formatted("helpers_complete_stays_active", language: lang, helper.name)
                    )

                    if let preview = validPreview {
                        if !preview.canComplete {
                            TownCard(background: colors.dangerSoft, borderColor: colors.danger.opacity(0.32)) {
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(TownL10n.string(HelpersOrganizer.completionBlockedReasonKey(preview.blockedReason), language: lang))
                                        .font(TownTypography.meta.weight(.medium))
                                        .foregroundStyle(colors.danger)
                                    TownCompactButton(
                                        label: TownL10n.string("helpers_complete_refresh_preview", language: lang),
                                        leadingIcon: .townRefresh
                                    ) {
                                        Task { await ctrl.loadCompletionPreview(helperId: helper.id, goalId: goal.id) }
                                    }
                                }
                            }
                        }

                        TownLabeledTextField(
                            label: TownL10n.string("helpers_complete_summary_label", language: lang),
                            placeholder: TownL10n.string("helpers_complete_summary_placeholder", language: lang),
                            text: $resolutionSummary,
                            autocapitalization: .sentences
                        )

                        // Opt-in candidate items (ALL unchecked by default)
                        if !preview.items.isEmpty {
                            TownCard {
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(TownL10n.string("helpers_complete_handoff_heading", language: lang))
                                        .font(TownTypography.eyebrow)
                                        .foregroundStyle(colors.inkSecondary)
                                    Text(TownL10n.string("helpers_complete_handoff_hint", language: lang))
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)

                                    ForEach(preview.items) { item in
                                        let checked = selectedItemIds.contains(item.id)
                                        Button {
                                            if checked {
                                                selectedItemIds.remove(item.id)
                                            } else {
                                                selectedItemIds.insert(item.id)
                                            }
                                        } label: {
                                            HStack(alignment: .top, spacing: 10) {
                                                Image(systemName: checked ? "checkmark.square.fill" : "square")
                                                    .foregroundStyle(checked ? colors.ink : colors.inkMuted)
                                                VStack(alignment: .leading, spacing: 2) {
                                                    Text(item.title)
                                                        .font(TownTypography.body.weight(.medium))
                                                        .foregroundStyle(colors.ink)
                                                        .multilineTextAlignment(.leading)
                                                    if !item.detail.isEmpty {
                                                        Text(item.detail)
                                                            .font(TownTypography.badge)
                                                            .foregroundStyle(colors.inkMuted)
                                                            .lineLimit(2)
                                                    }
                                                }
                                                Spacer()
                                            }
                                            .padding(.vertical, 4)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }

                        // Recipient target picker (never pre-selected)
                        if !selectedItemIds.isEmpty {
                            let permitted = preview.targets.filter(\.permitted)
                            TownCard {
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(TownL10n.string("helpers_complete_target_label", language: lang))
                                        .font(TownTypography.eyebrow)
                                        .foregroundStyle(colors.inkSecondary)

                                    if permitted.isEmpty {
                                        Text(TownL10n.string("helpers_complete_no_targets", language: lang))
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.inkMuted)
                                    } else {
                                        ForEach(permitted) { target in
                                            let picked = selectedTargetId == target.helperId
                                            let subtitle = HelpersOrganizer.handoffTargetSubtitle(
                                                target: target,
                                                allTargets: permitted,
                                                hostName: hostName
                                            )
                                            let ambiguous = HelpersOrganizer.isTargetIndistinguishableDuplicate(
                                                target: target,
                                                allTargets: permitted,
                                                hostName: hostName
                                            )
                                            VStack(alignment: .leading, spacing: 4) {
                                                HStack {
                                                    Button {
                                                        selectedTargetId = target.helperId
                                                    } label: {
                                                        HStack(spacing: 8) {
                                                            Image(systemName: picked ? "largecircle.fill.circle" : "circle")
                                                                .foregroundStyle(picked ? colors.ink : colors.inkMuted)
                                                            VStack(alignment: .leading, spacing: 2) {
                                                                Text(target.name)
                                                                    .font(TownTypography.body.weight(.medium))
                                                                    .foregroundStyle(colors.ink)
                                                                if !subtitle.isEmpty {
                                                                    Text(subtitle)
                                                                        .font(TownTypography.badge)
                                                                        .foregroundStyle(colors.inkMuted)
                                                                        .lineLimit(2)
                                                                }
                                                            }
                                                        }
                                                    }
                                                    .buttonStyle(.plain)
                                                    Spacer()
                                                    Button(TownL10n.string("helpers_complete_inspect_target", language: lang)) {
                                                        onInspectTarget(target.helperId)
                                                    }
                                                    .font(TownTypography.badge.weight(.semibold))
                                                    .foregroundStyle(colors.info)
                                                }
                                                if picked && ambiguous {
                                                    Text(TownL10n.string("helpers_complete_duplicate_ambiguous_warning", language: lang))
                                                        .font(TownTypography.badge)
                                                        .foregroundStyle(colors.danger)
                                                }
                                            }
                                            .padding(8)
                                            .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(picked ? colors.muted : colors.canvasFlush))
                                        }
                                    }
                                }
                            }
                        }

                        let canSubmit = HelpersOrganizer.canSubmitGoalCompletion(
                            preview: preview,
                            selectedItemIds: selectedItemIds,
                            selectedTargetId: selectedTargetId,
                            hostName: hostName
                        )
                        TownPrimaryButton(
                            label: selectedItemIds.isEmpty
                                ? TownL10n.string("helpers_complete_confirm", language: lang)
                                : TownL10n.formatted("helpers_complete_confirm_with_handoff", language: lang, selectedItemIds.count),
                            loading: ctrl.busyAction == "complete_goal",
                            enabled: canSubmit
                        ) {
                            Task {
                                let ok = await ctrl.completeGoal(
                                    helperId: helper.id,
                                    goalId: goal.id,
                                    resolutionSummary: resolutionSummary,
                                    handoffTargetHelperId: selectedItemIds.isEmpty ? nil : selectedTargetId,
                                    selectedItemIds: Array(selectedItemIds),
                                    previewToken: preview.previewToken,
                                    idempotencyKey: attemptKey
                                )
                                if ok { onDismiss() }
                            }
                        }
                    } else {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 32)
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("helpers_complete_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang), action: onDismiss)
                }
            }
        }
        .task {
            await ctrl.loadCompletionPreview(helperId: helper.id, goalId: goal.id)
        }
    }
}

// MARK: - 3. Reminder Confirm Sheet (Explicit Opt-In)

public struct ReminderConfirmSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helper: HelperDTO
    public let existing: HelperReminderDTO?
    public let onDismiss: () -> Void

    @State private var cadence: String = "daily"
    @State private var hour: Int = 9
    @State private var minute: Int = 0
    @State private var instruction: String = ""
    @State private var confirmed: Bool = false

    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("helpers_reminder_sheet_body", language: lang))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)

                    TownSegmentedPill(
                        options: [
                            ("daily", TownL10n.string("helpers_reminder_cadence_daily", language: lang)),
                            ("weekly", TownL10n.string("helpers_reminder_cadence_weekly", language: lang)),
                        ],
                        selected: $cadence
                    )

                    HStack(spacing: 12) {
                        Stepper("\(TownL10n.string("helpers_reminder_hour_label", language: lang)): \(String(format: "%02d", hour))", value: $hour, in: 0...23)
                        Stepper("\(TownL10n.string("helpers_reminder_minute_label", language: lang)): \(String(format: "%02d", minute))", value: $minute, in: 0...55, step: 5)
                    }
                    .font(TownTypography.meta.monospacedDigit())

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_reminder_instruction_label", language: lang),
                        text: $instruction,
                        autocapitalization: .sentences
                    )

                    Toggle(
                        TownL10n.string("helpers_reminder_confirm_toggle", language: lang),
                        isOn: $confirmed
                    )
                    .font(TownTypography.body.weight(.medium))
                    .tint(colors.ink)

                    TownPrimaryButton(
                        label: TownL10n.string("helpers_reminder_save", language: lang),
                        loading: store.helpersController.busyAction == "reminder",
                        enabled: confirmed
                    ) {
                        Task {
                            let ok = await store.helpersController.configureReminder(
                                helperId: helper.id,
                                routineId: existing?.routineId,
                                enabled: true,
                                confirmed: confirmed,
                                cadenceKind: cadence,
                                hour: hour,
                                minute: minute,
                                weekdays: cadence == "weekly" ? ["mon"] : nil,
                                instruction: instruction
                            )
                            if ok { onDismiss() }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("helpers_reminder_sheet_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang), action: onDismiss)
                }
            }
        }
        .onAppear {
            if let existing {
                instruction = existing.instruction
            }
        }
    }
}

// MARK: - 4. Add Goal Sheet

public struct AddGoalSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helper: HelperDTO
    public let onDismiss: () -> Void

    @State private var title: String = ""
    @State private var doneCriteria: String = ""

    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                TownLabeledTextField(
                    label: TownL10n.string("helpers_add_goal_name_label", language: lang),
                    placeholder: TownL10n.string("helpers_add_goal_name_placeholder", language: lang),
                    text: $title,
                    autocapitalization: .sentences
                )
                TownLabeledTextField(
                    label: TownL10n.string("helpers_add_goal_done_label", language: lang),
                    placeholder: TownL10n.string("helpers_add_goal_done_placeholder", language: lang),
                    text: $doneCriteria,
                    autocapitalization: .sentences
                )
                TownPrimaryButton(
                    label: TownL10n.string("helpers_add_goal_confirm", language: lang),
                    loading: store.helpersController.busyAction == "add_goal",
                    enabled: !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    Task {
                        let ok = await store.helpersController.addGoal(
                            helperId: helper.id,
                            title: title,
                            doneCriteria: doneCriteria
                        )
                        if ok { onDismiss() }
                    }
                }
                Spacer()
            }
            .padding(16)
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("helpers_add_goal_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang), action: onDismiss)
                }
            }
        }
    }
}

// MARK: - 5. Add Source Sheet

public struct AddSourceSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helper: HelperDTO
    public let onDismiss: () -> Void

    @State private var title: String = ""
    @State private var content: String = ""
    @State private var citation: String = ""

    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    TownLabeledTextField(
                        label: TownL10n.string("helpers_add_source_name_label", language: lang),
                        placeholder: TownL10n.string("helpers_add_source_name_placeholder", language: lang),
                        text: $title,
                        autocapitalization: .sentences
                    )
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("helpers_add_source_body_label", language: lang))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TextEditor(text: $content)
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 110)
                            .padding(8)
                            .background(RoundedRectangle(cornerRadius: TownRadius.control + 2).fill(colors.muted))
                    }
                    TownLabeledTextField(
                        label: TownL10n.string("helpers_add_source_citation_label", language: lang),
                        placeholder: TownL10n.string("helpers_add_source_citation_placeholder", language: lang),
                        text: $citation,
                        autocapitalization: .sentences
                    )
                    TownPrimaryButton(
                        label: TownL10n.string("helpers_add_source_confirm", language: lang),
                        loading: store.helpersController.busyAction == "add_source",
                        enabled: !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        Task {
                            let ok = await store.helpersController.addSource(
                                helperId: helper.id,
                                title: title,
                                content: content,
                                citation: citation
                            )
                            if ok { onDismiss() }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("helpers_add_source_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang), action: onDismiss)
                }
            }
        }
    }
}

// MARK: - 6. Archive Helper Sheet (Impact Preview + Running Disposition Guard)

public struct ArchiveHelperSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helper: HelperDTO
    public let onDone: (Bool) -> Void

    @State private var selectedDisposition: String = ""

    private var ctrl: HelpersController { store.helpersController }
    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("helpers_archive_impact_readonly", language: lang))
                        .font(TownTypography.body)
                        .foregroundStyle(colors.inkSecondary)

                    if let impact = ctrl.archiveImpact, impact.helperId == helper.id {
                        TownCard {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(TownL10n.formatted("helpers_archive_incomplete_goals", language: lang, impact.incompleteGoalCount))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.ink)
                                Text(TownL10n.formatted("helpers_archive_pending_decisions", language: lang, impact.pendingDecisionCount))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.ink)
                                Text(TownL10n.formatted("helpers_archive_reminders_pause", language: lang, impact.activeReminderCount))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.ink)
                                Text(TownL10n.formatted("helpers_archive_shared_rooms", language: lang, impact.collaborationRoomCount))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }

                        if impact.runningCount > 0 {
                            TownNoticeBanner(
                                message: TownL10n.formatted("helpers_archive_running_warning", language: lang, impact.runningCount),
                                isWarning: true
                            )
                            ForEach(impact.dispositions) { disp in
                                Button {
                                    selectedDisposition = disp.id
                                } label: {
                                    TownCard(
                                        background: selectedDisposition == disp.id ? colors.muted : colors.surface,
                                        borderColor: selectedDisposition == disp.id ? colors.ink : colors.borderHairline
                                    ) {
                                        HStack {
                                            Text(TownL10n.string(disp.labelKey, language: lang))
                                                .font(TownTypography.body)
                                                .foregroundStyle(disp.destructive ? colors.danger : colors.ink)
                                            Spacer()
                                            if selectedDisposition == disp.id {
                                                TownIcon(.townCheck, size: 15, tint: colors.ink)
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }

                        let needsDisposition = impact.runningCount > 0
                        TownPrimaryButton(
                            label: selectedDisposition == "wait"
                                ? TownL10n.string("helpers_archive_keep_active_action", language: lang)
                                : TownL10n.string("helpers_archive_confirm", language: lang),
                            loading: ctrl.busyAction == "archive",
                            enabled: !needsDisposition || !selectedDisposition.isEmpty
                        ) {
                            Task {
                                let archived = await ctrl.archiveHelper(helperId: helper.id, disposition: selectedDisposition)
                                onDone(archived)
                            }
                        }
                    } else {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.formatted("helpers_archive_title", language: lang, helper.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang)) { onDone(false) }
                }
            }
        }
        .task {
            await ctrl.loadArchivePreview(helperId: helper.id)
        }
    }
}

// MARK: - 7. Restore Helper Sheet

public struct RestoreHelperSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helper: HelperDTO
    public let onDismiss: () -> Void

    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                Text(TownL10n.string("helpers_restore_body", language: lang))
                    .font(TownTypography.body)
                    .foregroundStyle(colors.inkSecondary)
                TownPrimaryButton(
                    label: TownL10n.string("helpers_restore_confirm", language: lang),
                    loading: store.helpersController.busyAction == "restore"
                ) {
                    Task {
                        let ok = await store.helpersController.restoreHelper(helperId: helper.id)
                        if ok { onDismiss() }
                    }
                }
                Spacer()
            }
            .padding(16)
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.formatted("helpers_restore_title", language: lang, helper.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang), action: onDismiss)
                }
            }
        }
    }
}

// MARK: - 8. Remove From Collaboration Sheet

public struct RemoveFromCollabSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helper: HelperDTO
    public let room: HelperCollaborationRoomDTO
    public let onDismiss: () -> Void

    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                Text(TownL10n.formatted("helpers_remove_collab_body", language: lang, helper.name, room.roomName))
                    .font(TownTypography.body)
                    .foregroundStyle(colors.inkSecondary)
                TownSolidDestructiveButton(
                    label: TownL10n.string("helpers_remove_collab_confirm", language: lang),
                    loading: store.helpersController.busyAction == "remove_collab"
                ) {
                    Task {
                        let ok = await store.helpersController.removeFromCollaboration(
                            helperId: helper.id,
                            roomId: room.roomId
                        )
                        if ok { onDismiss() }
                    }
                }
                Spacer()
            }
            .padding(16)
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("helpers_remove_collab_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang), action: onDismiss)
                }
            }
        }
    }
}

// MARK: - 9. Delete Helper Sheet (Exact Name Confirmation + Running Guard)

public struct DeleteHelperSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let helper: HelperDTO
    public let onDone: (Bool) -> Void

    @State private var confirmText: String = ""

    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                if helper.runningCount > 0 {
                    TownNoticeBanner(
                        message: TownL10n.string("helpers_delete_running_blocked", language: lang),
                        isError: true
                    )
                }
                Text(TownL10n.string("helpers_delete_body", language: lang))
                    .font(TownTypography.body)
                    .foregroundStyle(colors.inkSecondary)
                TownLabeledTextField(
                    placeholder: TownL10n.formatted("helpers_delete_confirm_placeholder", language: lang, helper.name),
                    text: $confirmText
                )
                TownSolidDestructiveButton(
                    label: TownL10n.string("helpers_delete_confirm", language: lang),
                    loading: store.helpersController.busyAction == "delete",
                    enabled: helper.runningCount == 0 && confirmText.trimmingCharacters(in: .whitespacesAndNewlines) == helper.name
                ) {
                    Task {
                        let ok = await store.helpersController.deleteHelper(
                            helperId: helper.id,
                            confirmName: confirmText
                        )
                        onDone(ok)
                    }
                }
                Spacer()
            }
            .padding(16)
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.formatted("helpers_delete_title", language: lang, helper.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang)) { onDone(false) }
                }
            }
        }
    }
}

// MARK: - 10. Reuse Lessons Sheet (Lesson-Only Opt-In)

public struct ReuseLessonsSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore
    public let sourceHelper: HelperDTO
    private let capturedWorkspace: WorkspaceLease?
    public let onCreated: (HelperDTO?) -> Void

    @State private var newGoalName: String = ""
    @State private var selectedLessons: Set<String> = []
    @State private var customLesson: String = ""

    public init(
        store: LingerAppStore,
        sourceHelper: HelperDTO,
        workspace: WorkspaceLease? = nil,
        onCreated: @escaping (HelperDTO?) -> Void
    ) {
        self.store = store
        self.sourceHelper = sourceHelper
        self.capturedWorkspace = workspace ?? store.currentWorkspace
        self.onCreated = onCreated
    }

    private var lang: AppLanguagePreference { store.languagePreference }
    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    TownNoticeBanner(
                        message: TownL10n.string("helpers_editor_reuse_privacy_note", language: lang)
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_reuse_new_goal_label", language: lang),
                        placeholder: TownL10n.string("helpers_reuse_new_goal_placeholder", language: lang),
                        text: $newGoalName,
                        autocapitalization: .sentences
                    )

                    if !sourceHelper.confirmedLessons.isEmpty {
                        TownCard {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(TownL10n.string("helpers_reuse_body", language: lang))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                                ForEach(sourceHelper.confirmedLessons, id: \.self) { lesson in
                                    let picked = selectedLessons.contains(lesson)
                                    Button {
                                        if picked { selectedLessons.remove(lesson) } else { selectedLessons.insert(lesson) }
                                    } label: {
                                        HStack(alignment: .top, spacing: 8) {
                                            Image(systemName: picked ? "checkmark.square.fill" : "square")
                                                .foregroundStyle(picked ? colors.ink : colors.inkMuted)
                                            Text(lesson)
                                                .font(TownTypography.meta)
                                                .foregroundStyle(colors.ink)
                                                .multilineTextAlignment(.leading)
                                            Spacer()
                                        }
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_reuse_custom_label", language: lang),
                        placeholder: TownL10n.string("helpers_reuse_custom_placeholder", language: lang),
                        text: $customLesson,
                        autocapitalization: .sentences
                    )

                    TownPrimaryButton(
                        label: TownL10n.string("helpers_reuse_confirm", language: lang),
                        loading: store.helpersController.busyAction == "create",
                        enabled: !newGoalName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        guard let workspace = activeWorkspace else {
                            onCreated(nil)
                            return
                        }
                        var lessons = Array(selectedLessons)
                        let extra = customLesson.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !extra.isEmpty { lessons.append(extra) }
                        Task {
                            let created = await store.createHelper(
                                name: newGoalName,
                                kind: .goal,
                                description: newGoalName,
                                initialGoal: newGoalName,
                                sourceHelperId: sourceHelper.id,
                                reusedLessons: lessons,
                                workspace: workspace
                            )
                            guard workspace === store.currentWorkspace else { return }
                            onCreated(created)
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("helpers_reuse_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang)) { onCreated(nil) }
                }
            }
        }
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                onCreated(nil)
            }
        }
    }
}

// MARK: - 11. Save Snippet To Helper Sheet (From Chat Message Actions)

public struct SaveSnippetToHelperSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    public let roomId: String
    public let messageId: String
    public let snippetText: String
    public let defaultCitation: String
    private let capturedWorkspace: WorkspaceLease?
    public let onDismiss: () -> Void

    @State private var mode: String = "existing"
    @State private var targetHelperId: String = ""
    @State private var newHelperName: String = ""
    @State private var newHelperKind: HelperKind = .reference
    @State private var title: String = ""
    @State private var citation: String = ""

    public init(
        store: LingerAppStore,
        roomId: String,
        messageId: String,
        snippetText: String,
        defaultCitation: String,
        workspace: WorkspaceLease? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.store = store
        self.roomId = roomId
        self.messageId = messageId
        self.snippetText = snippetText
        self.defaultCitation = defaultCitation
        self.capturedWorkspace = workspace ?? store.currentWorkspace
        self.onDismiss = onDismiss
    }

    private var ctrl: HelpersController { store.helpersController }
    private var lang: AppLanguagePreference { store.languagePreference }
    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(TownL10n.string("helpers_save_snippet_preview_label", language: lang))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        Text(snippetText)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.ink)
                            .lineLimit(4)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(colors.muted))
                    }

                    TownSegmentedPill(
                        options: [
                            ("existing", TownL10n.string("helpers_save_snippet_mode_existing", language: lang)),
                            ("new", TownL10n.string("helpers_save_snippet_mode_new", language: lang)),
                        ],
                        selected: $mode
                    )

                    if mode == "existing" {
                        let active = ctrl.activeHelpers
                        if active.isEmpty {
                            Text(TownL10n.string("helpers_empty_title", language: lang))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            ForEach(active) { helper in
                                Button {
                                    targetHelperId = helper.id
                                } label: {
                                    TownCard(
                                        background: targetHelperId == helper.id ? colors.muted : colors.surface,
                                        borderColor: targetHelperId == helper.id ? colors.ink : colors.borderHairline
                                    ) {
                                        HStack(spacing: 10) {
                                            TownAgentAvatarView(
                                                spec: HelperUIFormatters.avatarSpec(for: helper, avatars: ctrl.actorAvatars),
                                                size: 32
                                            )
                                            Text(helper.name)
                                                .font(TownTypography.body.weight(.medium))
                                                .foregroundStyle(colors.ink)
                                            Spacer()
                                            if targetHelperId == helper.id {
                                                TownIcon(.townCheck, size: 15, tint: colors.ink)
                                            }
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    } else {
                        TownLabeledTextField(
                            label: TownL10n.string("helpers_editor_name_label", language: lang),
                            placeholder: TownL10n.string("helpers_editor_name_placeholder", language: lang),
                            text: $newHelperName,
                            autocapitalization: .words
                        )
                        TownFlowLayout(spacing: 8, lineSpacing: 8) {
                            ForEach(HelperKind.allCases) { kind in
                                TownFilterChip(
                                    label: HelperUIFormatters.kindShort(kind, language: lang),
                                    selected: newHelperKind == kind
                                ) {
                                    newHelperKind = kind
                                }
                            }
                        }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_add_source_name_label", language: lang),
                        placeholder: TownL10n.string("helpers_add_source_name_placeholder", language: lang),
                        text: $title,
                        autocapitalization: .sentences
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("helpers_add_source_citation_label", language: lang),
                        placeholder: TownL10n.string("helpers_add_source_citation_placeholder", language: lang),
                        text: $citation,
                        autocapitalization: .sentences
                    )

                    TownPrimaryButton(
                        label: TownL10n.string("helpers_save_snippet_confirm", language: lang),
                        loading: ctrl.busyAction == "from_conversation",
                        enabled: canSubmit
                    ) {
                        guard let workspace = activeWorkspace else {
                            onDismiss()
                            return
                        }
                        Task {
                            let ok = await store.saveSnippetFromConversation(
                                mode: mode,
                                targetHelperId: mode == "existing" ? targetHelperId : nil,
                                newHelperName: mode == "new" ? newHelperName : nil,
                                newHelperKind: newHelperKind,
                                title: title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? String(snippetText.prefix(40)) : title,
                                content: snippetText,
                                citation: citation,
                                originRoomId: roomId,
                                originMessageId: messageId,
                                workspace: workspace
                            )
                            guard workspace === store.currentWorkspace else { return }
                            if ok { onDismiss() }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("helpers_save_snippet_title", language: lang))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("helpers_editor_cancel", language: lang), action: onDismiss)
                }
            }
        }
        .task {
            guard let workspace = activeWorkspace else {
                onDismiss()
                return
            }
            await ctrl.loadHelpers(refresh: false)
            guard workspace === store.currentWorkspace else {
                onDismiss()
                return
            }
            if targetHelperId.isEmpty {
                targetHelperId = ctrl.activeHelpers.first?.id ?? ""
            }
            if citation.isEmpty { citation = defaultCitation }
            if title.isEmpty { title = String(snippetText.prefix(40)) }
        }
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                onDismiss()
            }
        }
    }

    private var canSubmit: Bool {
        if mode == "existing" {
            return !targetHelperId.isEmpty
        }
        return !newHelperName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
