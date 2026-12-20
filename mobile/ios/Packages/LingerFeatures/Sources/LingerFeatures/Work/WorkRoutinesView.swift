import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Work Automations / Routines Tab View (PR #1668, #1386 & #1802 Parity)

public struct WorkRoutinesView: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    @State private var runNowConfirmTarget: RoutineRecordDTO?
    @State private var deleteConfirmTarget: RoutineRecordDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WorkController { store.workController }

    public var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    searchBar
                    roomFilterStrip

                    if !ctrl.routineProvisioningAlerts.isEmpty {
                        provisioningAlertBanner
                    }

                    if let err = ctrl.routinesError, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true) {
                            ctrl.routinesError = nil
                        }
                    }

                    let list = ctrl.filteredRoutines(roomNames: store.liveRoomNamesMap)
                    if ctrl.routinesLoading && !ctrl.routinesLoaded {
                        ProgressView()
                            .padding(.top, 40)
                    } else if list.isEmpty {
                        TownEmptyState(
                            icon: .townHistory,
                            title: TownL10n.string("work_routines_empty_title", language: store.languagePreference),
                            subtitle: TownL10n.string("work_routines_empty_body", language: store.languagePreference),
                            actionLabel: TownL10n.string("work_routines_create_btn", language: store.languagePreference)
                        ) {
                            store.presentNewRoutineEditor()
                        }
                    } else {
                        ForEach(list) { rt in
                            WorkRoutineRowView(
                                routine: rt,
                                roomName: store.roomDisplayName(forRoomId: rt.roomId),
                                agentName: agentDisplayName(actorId: rt.mentionActorId),
                                busy: ctrl.routineBusyId == rt.id || ctrl.routineRunBusyId == rt.id,
                                language: store.languagePreference,
                                onToggleEnabled: { next in
                                    Task { await ctrl.toggleRoutineEnabled(rt, enabled: next) }
                                },
                                onRunNow: {
                                    runNowConfirmTarget = rt
                                },
                                onTap: {
                                    Task {
                                        await ctrl.openRoutineDetail(rt)
                                        store.workPresentedRoutineDetailId = rt.id
                                    }
                                }
                            )
                            .id(rt.id)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .refreshable {
                await ctrl.refreshRoutines(refresh: true)
            }
            .onChange(of: store.workLastReturnedItemId) { _, anchor in
                if let anchor, !anchor.isEmpty {
                    withAnimation(.easeOut(duration: 0.25)) {
                        proxy.scrollTo(anchor, anchor: .center)
                    }
                }
            }
        }
        .alert(
            TownL10n.string("work_routines_run_confirm_title", language: store.languagePreference),
            isPresented: Binding(
                get: { runNowConfirmTarget != nil },
                set: { if !$0 { runNowConfirmTarget = nil } }
            )
        ) {
            Button(TownL10n.string("work_cancel", language: store.languagePreference), role: .cancel) {}
            Button(TownL10n.string("work_routines_run_now", language: store.languagePreference)) {
                if let rt = runNowConfirmTarget {
                    Task { await ctrl.runRoutineNow(rt) }
                }
            }
        } message: {
            if let rt = runNowConfirmTarget {
                Text(TownL10n.formatted("work_routines_run_confirm_body", language: store.languagePreference, rt.name))
            }
        }
        .alert(
            TownL10n.string("work_routines_delete_title", language: store.languagePreference),
            isPresented: Binding(
                get: { deleteConfirmTarget != nil },
                set: { if !$0 { deleteConfirmTarget = nil } }
            )
        ) {
            Button(TownL10n.string("work_cancel", language: store.languagePreference), role: .cancel) {}
            Button(TownL10n.string("work_routines_delete_confirm", language: store.languagePreference), role: .destructive) {
                if let rt = deleteConfirmTarget {
                    Task { _ = await ctrl.deleteRoutine(rt) }
                }
            }
        } message: {
            Text(TownL10n.string("work_routines_delete_body", language: store.languagePreference))
        }
        .sheet(isPresented: $store.workShowProvisioningAlertSheet) {
            RoutineProvisioningAlertSheet(store: store)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    private var searchBar: some View {
        TownLabeledTextField(
            placeholder: TownL10n.string("ios_work_search_routines_placeholder", language: store.languagePreference),
            text: Binding(
                get: { ctrl.routineSearchQuery },
                set: { ctrl.routineSearchQuery = $0 }
            ),
            leadingIcon: .townSearch
        )
    }

    private var roomFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                TownFilterChip(
                    label: TownL10n.string("work_routines_all_rooms", language: store.languagePreference),
                    selected: ctrl.routineRoomFilter.isEmpty,
                    count: ctrl.routines.count > 0 ? ctrl.routines.count : nil
                ) {
                    ctrl.setRoutineRoomFilter("")
                }

                let roomIds = Array(Set(ctrl.routines.map(\.roomId).filter { !$0.isEmpty })).sorted()
                ForEach(roomIds, id: \.self) { rid in
                    let count = ctrl.routines.filter { $0.roomId == rid }.count
                    TownFilterChip(
                        label: store.roomDisplayName(forRoomId: rid),
                        selected: ctrl.routineRoomFilter == rid,
                        count: count
                    ) {
                        ctrl.setRoutineRoomFilter(rid)
                    }
                }
            }
        }
    }

    private var provisioningAlertBanner: some View {
        TownCard(background: colors.warnSoft, borderColor: colors.warn.opacity(0.35)) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    TownIcon(.townAlert, size: 15, tint: colors.warnText)
                    let count = ctrl.routineProvisioningAlerts.count
                    Text(
                        count == 1
                            ? TownL10n.string("work_routines_webhook_alert_summary_one", language: store.languagePreference)
                            : TownL10n.formatted("work_routines_webhook_alert_summary", language: store.languagePreference, count)
                    )
                    .font(TownTypography.meta.weight(.semibold))
                    .foregroundStyle(colors.warnText)
                    Spacer()
                }
                HStack(spacing: 8) {
                    TownCompactButton(
                        label: TownL10n.string("work_routines_webhook_alert_details_btn", language: store.languagePreference)
                    ) {
                        store.workShowProvisioningAlertSheet = true
                    }
                    TownCompactButton(
                        label: TownL10n.string("work_routines_webhook_alert_dismiss_btn", language: store.languagePreference)
                    ) {
                        ctrl.dismissProvisioningAlerts()
                    }
                }
            }
        }
    }

    private func agentDisplayName(actorId: String?) -> String? {
        guard let actorId, !actorId.isEmpty else { return nil }
        return store.workAvailableActors.first(where: { $0.id == actorId })?.displayName
    }
}

// MARK: - Routine Row Card

private struct WorkRoutineRowView: View {
    @Environment(\.townColors) private var colors

    let routine: RoutineRecordDTO
    let roomName: String
    let agentName: String?
    let busy: Bool
    let language: AppLanguagePreference
    let onToggleEnabled: (Bool) -> Void
    let onRunNow: () -> Void
    let onTap: () -> Void

    var body: some View {
        TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 10) {
                    Button(action: onTap) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(routine.name)
                                    .font(TownTypography.cardTitle)
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                            }
                            Text(
                                RoutineCadenceCodec.formatSummary(
                                    routine,
                                    labels: WorkUIFormatters.summaryLabels(language: language)
                                )
                            )
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Toggle(
                        "",
                        isOn: Binding(
                            get: { routine.enabled },
                            set: { onToggleEnabled($0) }
                        )
                    )
                    .labelsHidden()
                    .tint(colors.successDot)
                    .disabled(busy)
                }

                // Meta badges
                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    TownBadge(
                        text: TownL10n.string(
                            routine.enabled ? "work_routines_enabled" : "work_routines_paused",
                            language: language
                        ),
                        tint: routine.enabled ? colors.successText : colors.inkMuted,
                        background: routine.enabled ? colors.successSoft : colors.muted
                    )
                    if !roomName.isEmpty {
                        TownBadge(text: roomName, tint: colors.inkSecondary, background: colors.muted)
                    }
                    if let agentName, !agentName.isEmpty {
                        TownBadge(text: "@\(agentName)", tint: colors.info, background: colors.muted)
                    }
                    if routine.quietWhenUnchanged == true {
                        TownBadge(
                            text: TownL10n.string("work_routines_badge_quiet_mode", language: language),
                            tint: colors.inkSecondary,
                            background: colors.muted
                        )
                    }
                    if routine.failLoudOnMissingSource == true {
                        TownBadge(
                            text: TownL10n.string("work_routines_badge_fail_loud", language: language),
                            tint: colors.warnText,
                            background: colors.warnSoft
                        )
                    }
                    if let fire = RoutineFireStatus.fromApi(routine.lastFireStatus) {
                        let isErr = fire == .failedMissingSource
                        TownBadge(
                            text: WorkUIFormatters.fireStatusLabel(fire, language: language),
                            tint: isErr ? colors.danger : colors.inkSecondary,
                            background: isErr ? colors.dangerSoft : colors.muted
                        )
                    }
                }

                // Next run & quick action bar
                HStack(spacing: 8) {
                    if let next = routine.nextRunAt, !next.isEmpty, routine.enabled {
                        let formatted = RoutineCadenceCodec.formatIsoShortDateTime(next, locale: language.locale)
                        Text(TownL10n.formatted("work_routines_next_run", language: language, formatted))
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                    } else if let last = routine.lastFireAt, !last.isEmpty {
                        let formatted = RoutineCadenceCodec.formatIsoShortDateTime(last, locale: language.locale)
                        Text(formatted)
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                    }

                    Spacer()

                    TownCompactButton(
                        label: TownL10n.string("work_routines_run_now", language: language),
                        leadingIcon: .townPlay,
                        enabled: !busy,
                        action: onRunNow
                    )

                    TownCompactButton(
                        label: TownL10n.string("work_routines_history_btn", language: language),
                        leadingIcon: .townHistory,
                        action: onTap
                    )
                }
            }
        }
    }
}

// MARK: - Routine Detail & Execution History Sheet (With Strictly Gated Source Jump Round-Trip)

public struct WorkRoutineDetailSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dismiss) private var dismiss
    @Bindable public var store: LingerAppStore

    @State private var showRunConfirm = false
    @State private var showDeleteConfirm = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WorkController { store.workController }
    private var routine: RoutineRecordDTO? {
        ctrl.routines.first { $0.id == (store.workPresentedRoutineDetailId ?? ctrl.activeRoutineDetailId) }
    }

    public var body: some View {
        NavigationStack {
            Group {
                if let routine {
                    detailScroll(routine: routine)
                } else {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("work_routines_detail_title", language: store.languagePreference))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("work_dismiss", language: store.languagePreference)) {
                        dismiss()
                    }
                }
            }
            .alert(
                TownL10n.string("work_routines_run_confirm_title", language: store.languagePreference),
                isPresented: $showRunConfirm
            ) {
                Button(TownL10n.string("work_cancel", language: store.languagePreference), role: .cancel) {}
                Button(TownL10n.string("work_routines_run_now", language: store.languagePreference)) {
                    if let routine {
                        Task { await ctrl.runRoutineNow(routine) }
                    }
                }
            } message: {
                if let routine {
                    Text(TownL10n.formatted("work_routines_run_confirm_body", language: store.languagePreference, routine.name))
                }
            }
            .alert(
                TownL10n.string("work_routines_delete_title", language: store.languagePreference),
                isPresented: $showDeleteConfirm
            ) {
                Button(TownL10n.string("work_cancel", language: store.languagePreference), role: .cancel) {}
                Button(TownL10n.string("work_routines_delete_confirm", language: store.languagePreference), role: .destructive) {
                    if let routine {
                        Task {
                            let deleted = await ctrl.deleteRoutine(routine)
                            if deleted { dismiss() }
                        }
                    }
                }
            } message: {
                Text(TownL10n.string("work_routines_delete_body", language: store.languagePreference))
            }
        }
    }

    private func detailScroll(routine: RoutineRecordDTO) -> some View {
        let lang = store.languagePreference
        let runs = ctrl.routineRunsById[routine.id] ?? []

        return ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    // Read-only notices
                    if routine.isAppListener {
                        TownNoticeBanner(message: TownL10n.string("work_routines_readonly_app_listener", language: lang), isWarning: true)
                    } else if routine.isWatchPr {
                        TownNoticeBanner(message: TownL10n.string("work_routines_readonly_watch_pr", language: lang), isWarning: true)
                    } else if routine.isQuotaReset {
                        TownNoticeBanner(message: TownL10n.string("work_routines_readonly_quota_reset", language: lang), isWarning: true)
                    }

                    // Overview Card
                    TownCard {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(alignment: .top) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(routine.name)
                                        .font(TownTypography.subScreenTitle)
                                        .foregroundStyle(colors.ink)
                                    Text(
                                        RoutineCadenceCodec.formatSummary(
                                            routine,
                                            labels: WorkUIFormatters.summaryLabels(language: lang)
                                        )
                                    )
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkSecondary)
                                }
                                Spacer()
                                Toggle(
                                    "",
                                    isOn: Binding(
                                        get: { routine.enabled },
                                        set: { next in Task { await ctrl.toggleRoutineEnabled(routine, enabled: next) } }
                                    )
                                )
                                .labelsHidden()
                                .tint(colors.successDot)
                            }

                            if !routine.instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Text(routine.instruction)
                                    .font(TownTypography.body)
                                    .foregroundStyle(colors.ink)
                                    .padding(10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(
                                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                            .fill(colors.muted)
                                    )
                            }

                            // Primary actions
                            TownFlowLayout(spacing: 8, lineSpacing: 8) {
                                TownCompactButton(
                                    label: TownL10n.string("work_routines_run_now", language: lang),
                                    leadingIcon: .townPlay,
                                    primary: true,
                                    loading: ctrl.routineRunBusyId == routine.id
                                ) {
                                    showRunConfirm = true
                                }

                                if !routine.cadenceKindValue.isReadOnly && !routine.isWatchPr && !routine.isQuotaReset {
                                    TownCompactButton(
                                        label: TownL10n.string("work_routines_edit_btn", language: lang),
                                        leadingIcon: .townCompose
                                    ) {
                                        dismiss()
                                        store.presentEditRoutineEditor(routine)
                                    }

                                    TownCompactButton(
                                        label: TownL10n.string("ios_work_routine_duplicate_btn", language: lang),
                                        leadingIcon: .townCopy
                                    ) {
                                        dismiss()
                                        store.presentDuplicateRoutineEditor(routine)
                                    }
                                }

                                TownCompactButton(
                                    label: TownL10n.string("work_delete", language: lang),
                                    leadingIcon: .townTrash,
                                    destructive: true,
                                    loading: ctrl.routineDeleteBusyId == routine.id
                                ) {
                                    showDeleteConfirm = true
                                }
                            }
                        }
                    }

                    // Watch PR metadata card
                    if let wp = routine.watchPr {
                        TownCard {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(TownL10n.string("work_routines_watch_pr_title", language: lang))
                                    .font(TownTypography.eyebrow)
                                    .foregroundStyle(colors.inkSecondary)
                                Text(TownL10n.formatted("work_routines_watch_pr_target", language: lang, wp.prSubject))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.ink)
                                Text(TownL10n.formatted("work_routines_watch_pr_attempts", language: lang, wp.attempt, wp.maxAttempts))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                                if let sha = wp.lastHeadSha, !sha.isEmpty {
                                    Text(TownL10n.formatted("work_routines_watch_pr_head", language: lang, String(sha.prefix(8))))
                                        .font(TownTypography.code)
                                        .foregroundStyle(colors.inkMuted)
                                }
                            }
                        }
                    }

                    // Metadata & Quiet Contract card
                    TownCard {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(TownL10n.string("work_routines_detail_meta_section", language: lang))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)

                            metaRow(
                                label: TownL10n.string("work_routines_room_label", language: lang),
                                value: store.roomDisplayName(forRoomId: routine.roomId)
                            )
                            if let tz = routine.parsedCadence()?.timezone, !tz.isEmpty {
                                metaRow(
                                    label: TownL10n.string("work_routines_timezone_label", language: lang),
                                    value: tz
                                )
                            }
                            if let next = routine.nextRunAt, !next.isEmpty, routine.enabled {
                                let formatted = RoutineCadenceCodec.formatIsoShortDateTime(next, locale: lang.locale)
                                Text(TownL10n.formatted("work_routines_next_run", language: lang, formatted))
                                    .font(TownTypography.meta.weight(.medium))
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkSecondary)
                            }
                            if let runsIn = routine.runsInMode, !runsIn.isEmpty {
                                metaRow(
                                    label: TownL10n.string("work_routines_runs_in_label", language: lang),
                                    value: runsInLabel(runsIn, language: lang)
                                )
                            }
                            if let resultsTo = routine.resultsToMode, !resultsTo.isEmpty {
                                metaRow(
                                    label: TownL10n.string("work_routines_results_to_label", language: lang),
                                    value: resultsToLabel(resultsTo, language: lang)
                                )
                            }
                        }
                    }

                    // Execution History section
                    TownCard {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text(TownL10n.string("work_routines_runs_section", language: lang))
                                    .font(TownTypography.eyebrow)
                                    .foregroundStyle(colors.inkSecondary)
                                Spacer()
                                Button {
                                    Task { await ctrl.loadRoutineRuns(routineId: routine.id, reset: true) }
                                } label: {
                                    TownIcon(.townRefresh, size: 14, tint: colors.inkMuted)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(TownL10n.string("work_routines_runs_refresh_a11y", language: lang))
                            }

                            if let runErr = ctrl.routineRunsErrorById[routine.id], !runErr.isEmpty {
                                TownNoticeBanner(message: runErr, isError: true)
                            }

                            if ctrl.routineRunsLoadingId == routine.id && runs.isEmpty {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text(TownL10n.string("work_routines_runs_loading", language: lang))
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.inkMuted)
                                }
                            } else if runs.isEmpty {
                                Text(TownL10n.string("work_routines_runs_empty", language: lang))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            } else {
                                ForEach(runs) { run in
                                    routineRunCard(routine: routine, run: run, language: lang)
                                        .id(run.id)
                                }

                                if ctrl.routineRunsNextCursorById[routine.id] != nil {
                                    TownSecondaryButton(
                                        label: TownL10n.string("work_routines_runs_load_more", language: lang),
                                        loading: ctrl.routineRunsLoadingMoreId == routine.id
                                    ) {
                                        Task { await ctrl.loadRoutineRuns(routineId: routine.id, reset: false) }
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .onAppear {
                if let anchor = store.workScrollAnchorId, !anchor.isEmpty {
                    proxy.scrollTo(anchor, anchor: .center)
                }
            }
        }
    }

    @ViewBuilder
    private func routineRunCard(
        routine: RoutineRecordDTO,
        run: RoutineRunDTO,
        language: AppLanguagePreference
    ) -> some View {
        let status = RoutineRunStatus.fromApi(run.status)
        let stColors = WorkUIFormatters.runStatusColors(status, colors: colors)
        let trigger = RoutineRunTriggerKind.fromApi(run.triggerKind)
        let explicitSource = run.explicitMessageSource(forRoutineId: routine.id)
        let duration = WorkUIFormatters.formatRunDuration(startedAt: run.startedAt, finishedAt: run.finishedAt)

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                TownBadge(
                    text: WorkUIFormatters.runStatusLabel(status, language: language),
                    tint: stColors.fg,
                    background: stColors.bg
                )
                TownBadge(
                    text: WorkUIFormatters.triggerKindLabel(trigger, language: language),
                    tint: colors.inkSecondary,
                    background: colors.muted
                )
                if run.foldedEventCount > 0 {
                    let foldText = run.foldedEventCount == 1
                        ? TownL10n.string("work_routines_run_folded_event_one", language: language)
                        : TownL10n.formatted("work_routines_run_folded_events", language: language, run.foldedEventCount)
                    TownBadge(text: foldText, tint: colors.info, background: colors.muted)
                }
                Spacer()
                Text(RoutineCadenceCodec.formatIsoShortDateTime(run.startedAt, locale: language.locale))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
            }

            if let duration {
                Text(TownL10n.formatted("ios_work_routine_run_duration", language: language, duration))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
            }

            if let summary = run.summary, !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(summary)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let errMsg = run.errorMessage, !errMsg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(errMsg)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let extStatus = RoutineExternalDeliveryStatus.fromApi(run.externalDeliveryStatus) {
                let extKey: String = switch extStatus {
                case .pending: "work_routines_ext_delivery_pending"
                case .delivered: "work_routines_ext_delivery_delivered"
                case .failed: "work_routines_ext_delivery_failed"
                case .blockedAirgap: "work_routines_ext_delivery_blocked_airgap"
                case .blockedForbidden: "work_routines_ext_delivery_blocked_forbidden"
                case .unknown: "work_routines_run_status_unknown"
                }
                TownBadge(
                    text: TownL10n.string(extKey, language: language),
                    tint: extStatus == .delivered ? colors.successText : colors.warnText,
                    background: extStatus == .delivered ? colors.successSoft : colors.warnSoft
                )
            }

            HStack(spacing: 8) {
                if run.isRunning {
                    if run.isCancellationRequested {
                        TownBadge(
                            text: TownL10n.string("work_routines_run_cancel_requested", language: language),
                            tint: colors.warnText,
                            background: colors.warnSoft
                        )
                    } else {
                        TownCompactButton(
                            label: TownL10n.string("work_routines_run_cancel_btn", language: language),
                            destructive: true,
                            loading: ctrl.routineRunCancelingIds.contains(run.id)
                        ) {
                            Task { await ctrl.cancelRoutineRun(routineId: routine.id, runId: run.id) }
                        }
                    }
                }

                // Strict PR #1386 & #1802 source jump guard:
                // Only render jump button when explicit (roomId, messageId) exists and matches this routine;
                // otherwise stay inside run details with clear non-jumping caption.
                if explicitSource != nil {
                    TownCompactButton(
                        label: TownL10n.string("ios_work_routine_run_view_source", language: language),
                        leadingIcon: .townLink,
                        primary: false
                    ) {
                        Task { _ = await store.openRoutineRunSource(routine: routine, run: run) }
                    }
                } else {
                    Text(TownL10n.string("ios_work_routine_run_no_source_hint", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }

                Spacer()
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

    private func metaRow(label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
            Spacer()
            Text(value)
                .font(TownTypography.meta.weight(.medium))
                .foregroundStyle(colors.ink)
                .multilineTextAlignment(.trailing)
        }
    }

    private func runsInLabel(_ raw: String, language: AppLanguagePreference) -> String {
        switch raw.lowercased() {
        case "new_thread": return TownL10n.string("work_routines_runs_in_new_thread", language: language)
        case "fresh_session": return TownL10n.string("work_routines_runs_in_fresh_session", language: language)
        default: return TownL10n.string("work_routines_runs_in_room", language: language)
        }
    }

    private func resultsToLabel(_ raw: String, language: AppLanguagePreference) -> String {
        switch raw.lowercased() {
        case "thread": return TownL10n.string("work_routines_results_to_thread", language: language)
        case "none": return TownL10n.string("work_routines_results_to_none", language: language)
        case "external_channel": return TownL10n.string("work_routines_results_to_external_channel", language: language)
        case "linear_issue": return TownL10n.string("work_routines_results_to_linear_issue", language: language)
        default: return TownL10n.string("work_routines_results_to_room", language: language)
        }
    }
}

// MARK: - Webhook Provisioning Alert Details Sheet

private struct RoutineProvisioningAlertSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: LingerAppStore

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(store.workController.routineProvisioningAlerts, id: \.routineId) { alert in
                        TownCard {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(alert.routineName)
                                    .font(TownTypography.cardTitle)
                                    .foregroundStyle(colors.ink)
                                ForEach(alert.items) { item in
                                    let detail = item.hint.isEmpty
                                        ? "\(item.provider) (\(item.target)): \(item.statusLabel)"
                                        : "\(item.provider) (\(item.target)): \(item.statusLabel) — \(item.hint)"
                                    Text("• \(detail)")
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.warnText)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("work_routines_webhook_alert_sheet_title", language: store.languagePreference))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(TownL10n.string("work_dismiss", language: store.languagePreference)) {
                        dismiss()
                    }
                }
            }
        }
    }
}
