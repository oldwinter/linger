import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Full Native Automation Editor Sheet (Create · Edit · Duplicate · Chat Draft)
// Enforces:
// 1. Unsaved-changes Cancel confirmation alert discarding all edits without saving.
// 2. When `fromChat == true`, starts with empty name & empty instruction (never copies private chat prose/files)
//    and displays an explicit privacy notice + review confirmation before saving.
// 3. Full P1 + P2 cadence parity: Daily, Weekly, Every N hours, Every N minutes, Visual RRULE + presets + raw,
//    Once + presets, Once-Wait, 8-source Event Listener + named webhook picker, Cron, Quiet contract,
//    Advanced (timezone, @mention, model override, reasoning effort, grace, precheck, runs_in, results_to + target, linked work item).

public struct WorkRoutineFormSheet: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    public let initialDraft: RoutineFormDraft
    public let fromChat: Bool
    private let capturedWorkspace: WorkspaceLease?
    public let onSaved: (RoutineRecordDTO) -> Void
    public let onDismiss: () -> Void

    @State private var draft: RoutineFormDraft
    @State private var rruleVisual: RRuleVisualState
    @State private var rruleRawMode: Bool = false
    @State private var showAdvanced: Bool = false
    @State private var showDiscardConfirm: Bool = false
    @State private var showChatReviewConfirm: Bool = false
    @State private var inlineError: String?

    public init(
        store: LingerAppStore,
        initialDraft: RoutineFormDraft,
        workingDraft: RoutineFormDraft,
        fromChat: Bool = false,
        workspace: WorkspaceLease? = nil,
        onSaved: @escaping (RoutineRecordDTO) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.store = store
        self.initialDraft = initialDraft
        self.fromChat = fromChat
        self.capturedWorkspace = workspace ?? (fromChat ? store.currentWorkspace : nil)
        self.onSaved = onSaved
        self.onDismiss = onDismiss
        self._draft = State(initialValue: workingDraft)
        let parsed = RoutineRRuleCodec.parseToVisual(workingDraft.rruleExpression)
        self._rruleVisual = State(initialValue: parsed.visual)
        self._rruleRawMode = State(initialValue: !workingDraft.rruleExpression.isEmpty && !parsed.losslesslyVisualizable)
    }

    private var isWorkspaceValid: Bool {
        guard let capturedWorkspace else { return true }
        return capturedWorkspace === store.currentWorkspace
    }

    private var lang: AppLanguagePreference { store.languagePreference }
    private var isDirty: Bool { draft.hasUnsavedChanges(comparedTo: initialDraft) }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if fromChat {
                        TownNoticeBanner(
                            message: TownL10n.string("ios_work_routine_chat_empty_privacy_hint", language: lang),
                            isWarning: false
                        )
                    }

                    if let err = inlineError ?? store.workController.routineSaveError, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true) {
                            inlineError = nil
                            store.workController.routineSaveError = nil
                        }
                    }

                    roomPickerSection
                    nameAndInstructionSection
                    cadenceSection
                    quietContractSection
                    advancedSection

                    TownPrimaryButton(
                        label: TownL10n.string(
                            draft.isEditing ? "work_routines_save_btn" : "work_routines_create_btn",
                            language: lang
                        ),
                        loading: store.workController.routineSaveBusy,
                        enabled: !draft.isReadOnly
                    ) {
                        attemptSave()
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(
                TownL10n.string(
                    draft.isEditing ? "work_routines_edit_btn" : "work_routines_create_btn",
                    language: lang
                )
            )
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("work_cancel", language: lang)) {
                        requestCancel()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("work_save", language: lang)) {
                        attemptSave()
                    }
                    .disabled(store.workController.routineSaveBusy || draft.isReadOnly)
                }
            }
            .alert(
                TownL10n.string("ios_work_routine_unsaved_title", language: lang),
                isPresented: $showDiscardConfirm
            ) {
                Button(TownL10n.string("ios_work_routine_unsaved_keep", language: lang), role: .cancel) {}
                Button(TownL10n.string("ios_work_routine_unsaved_discard", language: lang), role: .destructive) {
                    onDismiss()
                }
            } message: {
                Text(TownL10n.string("ios_work_routine_unsaved_body", language: lang))
            }
            .alert(
                TownL10n.string("chat_routine_review_title", language: lang),
                isPresented: $showChatReviewConfirm
            ) {
                Button(TownL10n.string("work_cancel", language: lang), role: .cancel) {}
                Button(TownL10n.string("work_routines_create_btn", language: lang)) {
                    commitSave()
                }
            } message: {
                Text("\(draft.name)\n\n\(draft.instruction)")
            }
        }
        .task {
            guard isWorkspaceValid else {
                onDismiss()
                return
            }
            await store.workController.loadNamedWebhooks(force: false)
        }
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if !isWorkspaceValid {
                showDiscardConfirm = false
                showChatReviewConfirm = false
                onDismiss()
            }
        }
    }

    // MARK: - Sections

    private var roomPickerSection: some View {
        let rooms = store.workAvailableRooms
        return VStack(alignment: .leading, spacing: 6) {
            Text(TownL10n.string("work_routines_room_label", language: lang))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkSecondary)

            if rooms.isEmpty {
                TownLabeledTextField(
                    placeholder: "room_id",
                    text: $draft.roomId,
                    enabled: !draft.isEditing
                )
            } else {
                Menu {
                    ForEach(rooms, id: \.id) { room in
                        Button(room.name) {
                            draft.roomId = room.id
                        }
                    }
                } label: {
                    HStack {
                        Text(store.roomDisplayName(forRoomId: draft.roomId.isEmpty ? (rooms.first?.id ?? "") : draft.roomId))
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                        Spacer()
                        TownIcon(.townChevronDown, size: 14, tint: colors.inkMuted)
                    }
                    .padding(.horizontal, 12)
                    .frame(minHeight: TownSpacing.touchTarget)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                            .fill(colors.muted)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                }
                .disabled(draft.isEditing || fromChat)
            }
        }
    }

    private var nameAndInstructionSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            TownLabeledTextField(
                label: TownL10n.string("work_routines_name_label", language: lang),
                placeholder: TownL10n.string("work_routines_name_placeholder", language: lang),
                text: $draft.name,
                autocapitalization: .sentences
            )

            VStack(alignment: .leading, spacing: 6) {
                Text(TownL10n.string("work_routines_prompt_label", language: lang))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkSecondary)
                ZStack(alignment: .topLeading) {
                    if draft.instruction.isEmpty {
                        Text(TownL10n.string("work_routines_prompt_placeholder", language: lang))
                            .font(TownTypography.body)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 14)
                    }
                    TextEditor(text: $draft.instruction)
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 100)
                        .padding(8)
                }
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                        .fill(colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )
            }
        }
    }

    private var cadenceSection: some View {
        TownCard {
            VStack(alignment: .leading, spacing: 12) {
                Text(TownL10n.string("work_routines_cadence_label", language: lang))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkSecondary)

                let editableKinds: [RoutineCadenceKind] = [
                    .daily, .weekly, .everyNHours, .everyNMinutes, .rrule, .once, .onceWait, .eventListener, .cron,
                ]
                TownFlowLayout(spacing: 8, lineSpacing: 8) {
                    ForEach(editableKinds, id: \.apiValue) { kind in
                        TownFilterChip(
                            label: cadenceLabel(kind),
                            selected: draft.kind == kind
                        ) {
                            guard !draft.isCadenceKindLocked else { return }
                            draft.kind = kind
                            if kind == .eventListener && draft.eventRules.isEmpty {
                                draft.eventRules = [RoutineEventListenerCodec.defaultRule()]
                            }
                            if kind == .rrule && draft.rruleExpression.isEmpty {
                                draft.rruleExpression = RoutineRRuleCodec.buildExpression(rruleVisual)
                            }
                        }
                    }
                }

                TownHairline()

                switch draft.kind {
                case .daily:
                    timeStepperRow
                case .weekly:
                    weekdaysPickerRow
                    timeStepperRow
                case .everyNHours:
                    Stepper(
                        value: $draft.intervalHours,
                        in: 1...24
                    ) {
                        Text(TownL10n.formatted("work_routines_interval_hours_chip", language: lang, draft.intervalHours))
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                    }
                case .everyNMinutes:
                    Stepper(
                        value: $draft.intervalMinutes,
                        in: 5...60,
                        step: 5
                    ) {
                        Text(TownL10n.formatted("work_routines_interval_minutes_chip", language: lang, draft.intervalMinutes))
                            .font(TownTypography.body)
                            .foregroundStyle(colors.ink)
                    }
                case .rrule:
                    rruleEditorSection
                case .once:
                    onceEditorSection
                case .onceWait:
                    onceWaitEditorSection
                case .eventListener:
                    eventListenerEditorSection
                case .cron:
                    TownLabeledTextField(
                        label: TownL10n.string("work_routines_cron_label", language: lang),
                        placeholder: TownL10n.string("work_routines_cron_placeholder", language: lang),
                        text: $draft.cronExpression,
                        monospaced: true
                    )
                default:
                    TownNoticeBanner(
                        message: TownL10n.string("work_routines_readonly_unknown", language: lang),
                        isWarning: true
                    )
                }
            }
        }
    }

    private var timeStepperRow: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(TownL10n.string("work_routines_hour_label", language: lang))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                Stepper(
                    String(format: "%02d", draft.hour),
                    value: $draft.hour,
                    in: 0...23
                )
                .font(TownTypography.body.monospacedDigit())
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(TownL10n.string("work_routines_minute_label", language: lang))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                Stepper(
                    String(format: "%02d", draft.minute),
                    value: $draft.minute,
                    in: 0...59,
                    step: 5
                )
                .font(TownTypography.body.monospacedDigit())
            }
        }
    }

    private var weekdaysPickerRow: some View {
        let days: [(code: String, key: String)] = [
            ("mon", "work_weekday_mon"),
            ("tue", "work_weekday_tue"),
            ("wed", "work_weekday_wed"),
            ("thu", "work_weekday_thu"),
            ("fri", "work_weekday_fri"),
            ("sat", "work_weekday_sat"),
            ("sun", "work_weekday_sun"),
        ]
        return VStack(alignment: .leading, spacing: 6) {
            Text(TownL10n.string("work_routines_weekdays_label", language: lang))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(days, id: \.code) { day in
                    let active = draft.weekdays.contains(day.code)
                    TownFilterChip(
                        label: TownL10n.string(day.key, language: lang),
                        selected: active
                    ) {
                        if active {
                            if draft.weekdays.count > 1 {
                                draft.weekdays.remove(day.code)
                            }
                        } else {
                            draft.weekdays.insert(day.code)
                        }
                    }
                }
            }
        }
    }

    private var rruleEditorSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Presets
            Text(TownL10n.string("work_routines_rrule_presets_label", language: lang))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                rrulePresetChip(
                    label: TownL10n.string("work_routines_rrule_preset_weekdays", language: lang),
                    expr: RRulePreset.everyWeekday.expression
                )
                rrulePresetChip(
                    label: TownL10n.string("work_routines_rrule_preset_biweekly", language: lang),
                    expr: RRulePreset.biweekly.expression
                )
                rrulePresetChip(
                    label: TownL10n.string("work_routines_rrule_preset_first_monday", language: lang),
                    expr: RRulePreset.firstMonday.expression
                )
                rrulePresetChip(
                    label: TownL10n.string("work_routines_rrule_preset_last_day", language: lang),
                    expr: RRulePreset.lastDayOfMonth.expression
                )
            }

            Toggle(
                TownL10n.string("work_routines_rrule_raw_toggle", language: lang),
                isOn: $rruleRawMode
            )
            .font(TownTypography.meta)
            .tint(colors.ink)

            if rruleRawMode {
                TownLabeledTextField(
                    label: TownL10n.string("work_routines_rrule_raw_label", language: lang),
                    placeholder: TownL10n.string("work_routines_rrule_raw_placeholder", language: lang),
                    text: $draft.rruleExpression,
                    monospaced: true
                )
            } else {
                Text(WorkUIFormatters.formatVisualRRule(rruleVisual, language: lang))
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.ink)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.muted)
                    )

                Stepper(
                    value: Binding(
                        get: { rruleVisual.interval },
                        set: { next in
                            rruleVisual.interval = next
                            draft.rruleExpression = RoutineRRuleCodec.buildExpression(rruleVisual)
                        }
                    ),
                    in: 1...12
                ) {
                    Text("\(rruleVisual.freq.rawValue) × \(rruleVisual.interval)")
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.ink)
                }
            }
        }
    }

    private func rrulePresetChip(label: String, expr: String) -> some View {
        TownFilterChip(
            label: label,
            selected: draft.rruleExpression == expr
        ) {
            draft.rruleExpression = expr
            let parsed = RoutineRRuleCodec.parseToVisual(expr)
            if parsed.losslesslyVisualizable {
                rruleVisual = parsed.visual
                rruleRawMode = false
            }
        }
    }

    private var onceEditorSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(TownL10n.string("work_routines_quick_time_label", language: lang))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                TownFilterChip(label: TownL10n.string("work_routines_preset_15m", language: lang), selected: false) {
                    draft = draft.withRelativeTime(minutesAhead: 15)
                }
                TownFilterChip(label: TownL10n.string("work_routines_preset_1h", language: lang), selected: false) {
                    draft = draft.withRelativeTime(minutesAhead: 60)
                }
                TownFilterChip(label: TownL10n.string("work_routines_preset_3h", language: lang), selected: false) {
                    draft = draft.withRelativeTime(minutesAhead: 180)
                }
                TownFilterChip(label: TownL10n.string("work_routines_preset_tomorrow_9", language: lang), selected: false) {
                    draft = draft.withTomorrowMorning()
                }
            }
            TownLabeledTextField(
                label: TownL10n.string("work_routines_once_date_label", language: lang),
                placeholder: TownL10n.string("work_routines_once_date_placeholder", language: lang),
                text: $draft.onceDate,
                monospaced: true
            )
            timeStepperRow
        }
    }

    private var onceWaitEditorSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(TownL10n.string("work_routines_wait_source_label", language: lang))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(RoutineWaitEventSource.allCases) { src in
                    TownFilterChip(
                        label: WorkUIFormatters.summaryLabels(language: lang).waitSourceLabel(src.apiValue),
                        selected: draft.waitEventSource == src.apiValue
                    ) {
                        draft.waitEventSource = src.apiValue
                    }
                }
            }
            TownLabeledTextField(
                label: TownL10n.string("work_routines_wait_key_label", language: lang),
                placeholder: TownL10n.string("work_routines_wait_key_placeholder", language: lang),
                text: $draft.waitEventKey
            )
            TownLabeledTextField(
                label: TownL10n.string("work_routines_wait_kinds_label", language: lang),
                placeholder: TownL10n.string("work_routines_wait_kinds_placeholder", language: lang),
                text: $draft.waitEventKindsText
            )
            TownLabeledTextField(
                label: TownL10n.string("work_routines_deadline_date_label", language: lang),
                placeholder: TownL10n.string("work_routines_once_date_placeholder", language: lang),
                text: $draft.onceDate,
                monospaced: true
            )
        }
    }

    private var eventListenerEditorSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(TownL10n.string("work_routines_event_rules_heading", language: lang))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkSecondary)
            Text(TownL10n.string("work_routines_event_rules_hint", language: lang))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

            ForEach(draft.eventRules.indices, id: \.self) { idx in
                eventRuleEditorCard(index: idx)
            }

            if draft.eventRules.count < RoutineEventListenerCodec.maxRules {
                TownCompactButton(
                    label: TownL10n.string("work_routines_event_rule_add", language: lang),
                    leadingIcon: .townPlus
                ) {
                    draft.eventRules.append(RoutineEventListenerCodec.defaultRule())
                }
            }
        }
    }

    private func eventRuleEditorCard(index: Int) -> some View {
        let rule = draft.eventRules[index]
        let spec = RoutineEventListenerCodec.sourceSpec(rule.source)
        let webhooks = store.workController.namedWebhooks

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(TownL10n.formatted("work_routines_event_rule_index", language: lang, index + 1))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Spacer()
                if draft.eventRules.count > 1 {
                    Button(TownL10n.string("work_routines_event_rule_remove", language: lang)) {
                        draft.eventRules.remove(at: index)
                    }
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.danger)
                }
            }

            // 8 event sources
            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(RoutineEventListenerCodec.sources) { srcSpec in
                    TownFilterChip(
                        label: WorkUIFormatters.eventSourceLabel(srcSpec.source, language: lang),
                        selected: rule.source == srcSpec.source
                    ) {
                        draft.eventRules[index] = RoutineEventListenerCodec.transitionRule(
                            draft.eventRules[index],
                            nextSource: srcSpec.source
                        )
                    }
                }
            }

            // Event kinds for chosen source
            if let spec {
                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(spec.events, id: \.self) { ev in
                        let evKey = RoutineEventCatalogKeys.localizationKey(source: spec.source, event: ev)
                        let evLabel = evKey.map { TownL10n.string($0, language: lang) } ?? ev
                        TownFilterChip(
                            label: evLabel,
                            selected: rule.event == ev
                        ) {
                            draft.eventRules[index].event = ev
                        }
                    }
                }
            }

            // Named webhook picker when source == webhook
            if rule.source == "webhook" {
                VStack(alignment: .leading, spacing: 6) {
                    Text(TownL10n.string("work_routines_filter_webhook_label", language: lang))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                    TownFlowLayout(spacing: 6, lineSpacing: 6) {
                        TownFilterChip(
                            label: TownL10n.string("work_routines_filter_webhook_any", language: lang),
                            selected: rule.webhookId.isEmpty
                        ) {
                            draft.eventRules[index].webhookId = ""
                        }
                        ForEach(webhooks) { wh in
                            TownFilterChip(
                                label: wh.name,
                                selected: rule.webhookId == wh.id
                            ) {
                                draft.eventRules[index].webhookId = wh.id
                            }
                        }
                    }
                }
            }

            // Filter text fields
            if ["gmail", "outlook", "feishu_mail", "calendar"].contains(rule.source) {
                TownLabeledTextField(
                    label: TownL10n.string("work_routines_filter_subject_label", language: lang),
                    placeholder: TownL10n.string("work_routines_filter_subject_placeholder", language: lang),
                    text: Binding(
                        get: { draft.eventRules[index].subject },
                        set: { draft.eventRules[index].subject = $0 }
                    )
                )
            }
            if rule.source != "webhook" {
                TownLabeledTextField(
                    label: TownL10n.string("work_routines_filter_contains_label", language: lang),
                    placeholder: TownL10n.string("work_routines_filter_contains_placeholder", language: lang),
                    text: Binding(
                        get: { draft.eventRules[index].contains },
                        set: { draft.eventRules[index].contains = $0 }
                    )
                )
            }
            if spec?.supportsLabel == true {
                TownLabeledTextField(
                    label: TownL10n.string("work_routines_filter_label_label", language: lang),
                    placeholder: TownL10n.string("work_routines_filter_label_placeholder", language: lang),
                    text: Binding(
                        get: { draft.eventRules[index].label },
                        set: { draft.eventRules[index].label = $0 }
                    )
                )
            }
            if spec?.supportsProject == true {
                TownLabeledTextField(
                    label: TownL10n.string("work_routines_filter_linear_group_label", language: lang),
                    placeholder: TownL10n.string("work_routines_filter_linear_group_placeholder", language: lang),
                    text: Binding(
                        get: { draft.eventRules[index].project },
                        set: { draft.eventRules[index].project = $0 }
                    )
                )
            }
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                .fill(colors.canvasFlush)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private var quietContractSection: some View {
        TownCard {
            VStack(alignment: .leading, spacing: 10) {
                Text(TownL10n.string("work_routines_quiet_contract_label", language: lang))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkSecondary)

                Toggle(
                    TownL10n.string("work_routines_quiet_when_unchanged_label", language: lang),
                    isOn: $draft.quietWhenUnchanged
                )
                .font(TownTypography.body)
                .tint(colors.ink)

                Toggle(
                    TownL10n.string("work_routines_fail_loud_label", language: lang),
                    isOn: $draft.failLoudOnMissingSource
                )
                .font(TownTypography.body)
                .tint(colors.ink)
            }
        }
    }

    private var advancedSection: some View {
        TownCard {
            VStack(alignment: .leading, spacing: 12) {
                Button {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        showAdvanced.toggle()
                    }
                } label: {
                    HStack {
                        Text(
                            TownL10n.string(
                                showAdvanced ? "work_routines_advanced_hide" : "work_routines_advanced_show",
                                language: lang
                            )
                        )
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkSecondary)
                        Spacer()
                        TownIcon(showAdvanced ? .townChevronUp : .townChevronDown, size: 14, tint: colors.inkMuted)
                    }
                }
                .buttonStyle(.plain)

                if showAdvanced {
                    TownHairline()

                    // Responsible Assistant (@mention)
                    let agents = store.workAvailableActors.filter(\.isAgent)
                    if !agents.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(TownL10n.string("work_routines_mention_label", language: lang))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                                TownFilterChip(
                                    label: TownL10n.string("work_routines_mention_none", language: lang),
                                    selected: draft.mentionActorId.isEmpty
                                ) {
                                    draft.mentionActorId = ""
                                }
                                ForEach(agents, id: \.id) { agent in
                                    TownFilterChip(
                                        label: "@\(agent.displayName)",
                                        selected: draft.mentionActorId == agent.id
                                    ) {
                                        draft.mentionActorId = agent.id
                                    }
                                }
                            }
                        }
                    }

                    // Timezone
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("work_routines_timezone_label", language: lang))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        Picker("", selection: $draft.timezone) {
                            ForEach(RoutineCadenceCodec.timezoneOptions(preferredTz: draft.timezone), id: \.self) { tz in
                                Text(tz).tag(tz)
                            }
                        }
                        .pickerStyle(.menu)
                        .tint(colors.ink)
                    }

                    // Runs in mode
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("work_routines_runs_in_label", language: lang))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        TownFlowLayout(spacing: 6, lineSpacing: 6) {
                            ForEach(RoutineRunsInMode.allCases) { mode in
                                TownFilterChip(
                                    label: runsInLabel(mode),
                                    selected: draft.runsInMode == mode
                                ) {
                                    draft = draft.withRunsInMode(mode)
                                }
                            }
                        }
                    }

                    // Results to mode
                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("work_routines_results_to_label", language: lang))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        TownFlowLayout(spacing: 6, lineSpacing: 6) {
                            ForEach(RoutineResultsToMode.allCases) { mode in
                                if draft.isResultsToAllowed(mode) {
                                    TownFilterChip(
                                        label: resultsToLabel(mode),
                                        selected: draft.resultsToMode == mode
                                    ) {
                                        draft.resultsToMode = mode
                                    }
                                }
                            }
                        }
                    }

                    // External delivery target & privacy notice
                    if draft.resultsToMode.isExternal {
                        TownNoticeBanner(
                            message: TownL10n.string("work_routines_external_delivery_privacy_notice", language: lang),
                            isWarning: true
                        )
                        let isLinear = draft.resultsToMode == .linearIssue
                        TownLabeledTextField(
                            label: TownL10n.string(
                                isLinear ? "work_routines_external_target_linear_label" : "work_routines_external_target_channel_label",
                                language: lang
                            ),
                            placeholder: TownL10n.string(
                                isLinear ? "work_routines_external_target_linear_placeholder" : "work_routines_external_target_channel_placeholder",
                                language: lang
                            ),
                            text: $draft.resultsToTarget
                        )
                    }

                    // Model override & Reasoning effort
                    TownLabeledTextField(
                        label: TownL10n.string("work_routines_model_label", language: lang),
                        placeholder: TownL10n.string("work_routines_model_placeholder", language: lang),
                        text: $draft.modelOverride,
                        monospaced: true
                    )

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("work_routines_reasoning_label", language: lang))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        TownFlowLayout(spacing: 6, lineSpacing: 6) {
                            TownFilterChip(
                                label: TownL10n.string("work_routines_reasoning_default", language: lang),
                                selected: draft.reasoningEffortOverride.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ) {
                                draft.reasoningEffortOverride = ""
                            }
                            ForEach(RoutineReasoningEffort.allCases) { effort in
                                TownFilterChip(
                                    label: reasoningLabel(effort),
                                    selected: draft.reasoningEffortOverride.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == effort.apiValue
                                ) {
                                    draft.reasoningEffortOverride = effort.apiValue
                                }
                            }
                        }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("work_routines_grace_label", language: lang),
                        placeholder: TownL10n.string("work_routines_grace_placeholder", language: lang),
                        text: $draft.missedRunGraceMinutesText,
                        keyboardType: .numberPad
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("work_routines_precheck_label", language: lang),
                        placeholder: TownL10n.string("work_routines_precheck_placeholder", language: lang),
                        text: $draft.precheckCommand,
                        monospaced: true
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("work_routines_work_item_label", language: lang),
                        placeholder: TownL10n.string("work_routines_work_item_placeholder", language: lang),
                        text: $draft.workItemId,
                        monospaced: true
                    )
                }
            }
        }
    }

    // MARK: - Actions & Labels

    private func requestCancel() {
        if isDirty {
            showDiscardConfirm = true
        } else {
            onDismiss()
        }
    }

    private func attemptSave() {
        guard isWorkspaceValid else {
            showChatReviewConfirm = false
            onDismiss()
            return
        }
        if let err = RoutineCadenceCodec.validateForm(draft) {
            inlineError = TownL10n.string(err.localizationKey, language: lang)
            return
        }
        inlineError = nil
        if fromChat {
            showChatReviewConfirm = true
        } else {
            commitSave()
        }
    }

    private func commitSave() {
        guard isWorkspaceValid else {
            showChatReviewConfirm = false
            onDismiss()
            return
        }
        Task {
            let saved: RoutineRecordDTO?
            if let capturedWorkspace {
                saved = await store.saveRoutineFromChat(draft: draft, workspace: capturedWorkspace)
            } else {
                saved = await store.workController.saveRoutine(draft: draft)
            }
            guard isWorkspaceValid else { return }
            if let saved {
                onSaved(saved)
            }
        }
    }

    private func cadenceLabel(_ kind: RoutineCadenceKind) -> String {
        let key: String = switch kind {
        case .daily: "work_routines_cadence_daily"
        case .weekly: "work_routines_cadence_weekly"
        case .everyNHours: "work_routines_cadence_hours"
        case .everyNMinutes: "work_routines_cadence_minutes"
        case .rrule: "work_routines_cadence_rrule"
        case .once: "work_routines_cadence_once"
        case .onceWait: "work_routines_cadence_once_wait"
        case .eventListener: "work_routines_cadence_event_listener"
        case .cron: "work_routines_cadence_cron"
        case .appListener: "work_routines_cadence_app_listener"
        case .unknown: "work_routines_cadence_unknown_plain"
        }
        return TownL10n.string(key, language: lang)
    }

    private func runsInLabel(_ mode: RoutineRunsInMode) -> String {
        switch mode {
        case .room: return TownL10n.string("work_routines_runs_in_room", language: lang)
        case .newThread: return TownL10n.string("work_routines_runs_in_new_thread", language: lang)
        case .freshSession: return TownL10n.string("work_routines_runs_in_fresh_session", language: lang)
        }
    }

    private func resultsToLabel(_ mode: RoutineResultsToMode) -> String {
        switch mode {
        case .room: return TownL10n.string("work_routines_results_to_room", language: lang)
        case .thread: return TownL10n.string("work_routines_results_to_thread", language: lang)
        case .none: return TownL10n.string("work_routines_results_to_none", language: lang)
        case .externalChannel: return TownL10n.string("work_routines_results_to_external_channel", language: lang)
        case .linearIssue: return TownL10n.string("work_routines_results_to_linear_issue", language: lang)
        }
    }

    private func reasoningLabel(_ effort: RoutineReasoningEffort) -> String {
        switch effort {
        case .low: return TownL10n.string("work_routines_reasoning_low", language: lang)
        case .medium: return TownL10n.string("work_routines_reasoning_medium", language: lang)
        case .high: return TownL10n.string("work_routines_reasoning_high", language: lang)
        case .xhigh: return TownL10n.string("work_routines_reasoning_xhigh", language: lang)
        }
    }
}
