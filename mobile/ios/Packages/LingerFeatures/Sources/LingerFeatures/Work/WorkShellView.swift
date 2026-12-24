import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Work Shell View (Graphite Workbench: Issues · Automations · Pocket Notes)

public struct WorkShellView: View {
    @Environment(\.townColors) private var colors
    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        let status = store.headerStatus(colors: colors)
        NavigationStack(path: Binding(
            get: { store.workNavigationPath },
            set: { store.updateWorkNavigation($0) }
        )) {
            VStack(spacing: 0) {
                WorkspaceHeader(
                    title: TownL10n.string("mode_work", language: store.languagePreference),
                    hostLabel: store.headerHostLabel,
                    statusLabel: status.label,
                    statusDot: status.dot,
                    onHostTap: { store.showHostSwitcher = true },
                    actions: {
                        if store.workActiveSegment == .issues {
                            TownCompactIconButton(
                                icon: .townPlus,
                                accessibilityLabel: TownL10n.string("work_issues_new_btn", language: store.languagePreference)
                            ) {
                                store.workShowCreateIssueSheet = true
                            }
                        } else if store.workActiveSegment == .routines {
                            TownCompactIconButton(
                                icon: .townPlus,
                                accessibilityLabel: TownL10n.string("work_routines_create_btn", language: store.languagePreference)
                            ) {
                                store.presentNewRoutineEditor()
                            }
                        }
                        TownCompactIconButton(
                            icon: .townRefresh,
                            accessibilityLabel: TownL10n.string("work_sync_a11y", language: store.languagePreference)
                        ) {
                            Task { await store.workController.refreshAll() }
                        }
                    },
                    titleActions: {
                        headerStatusBadges
                    }
                )

                TownUnderlineTabs(
                    items: [
                        TownUnderlineTabItem(
                            id: WorkSegmentKey.issues.rawValue,
                            label: TownL10n.string("work_seg_issues", language: store.languagePreference),
                            count: store.workController.issues.filter { !$0.isArchived && $0.state != "resolved" }.count
                        ),
                        TownUnderlineTabItem(
                            id: WorkSegmentKey.routines.rawValue,
                            label: TownL10n.string("work_seg_routines", language: store.languagePreference),
                            count: store.workController.activeRoutinesCount
                        ),
                        TownUnderlineTabItem(
                            id: WorkSegmentKey.pocket.rawValue,
                            label: TownL10n.string("work_seg_pocket", language: store.languagePreference),
                            count: store.workController.pocketOutboxPending > 0 ? store.workController.pocketOutboxPending : nil
                        ),
                    ],
                    selectedId: store.workActiveSegment.rawValue
                ) { raw in
                    if let seg = WorkSegmentKey(rawValue: raw) {
                        store.selectWorkSegment(seg)
                    }
                }

                Group {
                    switch store.workActiveSegment {
                    case .issues:
                        WorkIssuesView(store: store)
                    case .routines:
                        WorkRoutinesView(store: store)
                    case .pocket:
                        WorkPocketView(store: store)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationBarHidden(true)
            .navigationDestination(for: WorkNavDestination.self) { dest in
                switch dest {
                case .sourceChat(let roomId):
                    RoomChatView(
                        store: store,
                        roomId: roomId,
                        onBackOverride: {
                            store.popWorkNavigation()
                        }
                    )
                }
            }
        }
        .task {
            store.syncWave6ControllersWithCurrentScope()
            if !store.workController.issuesLoaded {
                await store.workController.refreshAll()
            }
        }
        .onChange(of: store.languagePreference) { _, _ in
            store.workController.refreshDemoLocalizationIfNeeded()
        }
        .sheet(isPresented: $store.workShowCreateIssueSheet) {
            WorkCreateIssueSheet(store: store)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(
            isPresented: Binding(
                get: { store.workPresentedIssueDetailId != nil },
                set: { if !$0 { store.workPresentedIssueDetailId = nil; store.workController.closeIssueDetail() } }
            )
        ) {
            WorkIssueDetailSheet(store: store)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(
            isPresented: Binding(
                get: { store.workPresentedRoutineDetailId != nil },
                set: { if !$0 { store.workPresentedRoutineDetailId = nil; store.workController.closeRoutineDetail() } }
            )
        ) {
            WorkRoutineDetailSheet(store: store)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $store.workShowRoutineForm) {
            if let draft = store.workRoutineFormDraft,
               let initial = store.workRoutineFormInitialDraft
            {
                WorkRoutineFormSheet(
                    store: store,
                    initialDraft: initial,
                    workingDraft: draft,
                    fromChat: store.workRoutineFormFromChat,
                    onSaved: { _ in
                        store.dismissRoutineEditorWithoutSaving()
                    },
                    onDismiss: {
                        store.dismissRoutineEditorWithoutSaving()
                    }
                )
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .interactiveDismissDisabled(true)
            }
        }
    }

    @ViewBuilder
    private var headerStatusBadges: some View {
        HStack(spacing: 6) {
            if store.workController.issuesOffline || store.workController.routinesOffline || store.isEffectivelyOffline {
                TownBadge(
                    text: TownL10n.string("work_offline_badge", language: store.languagePreference),
                    tint: colors.warnText,
                    background: colors.warnSoft
                )
            }
            if store.workController.pocketOutboxPending > 0 {
                TownBadge(
                    text: TownL10n.formatted(
                        "work_outbox_pending_badge",
                        language: store.languagePreference,
                        store.workController.pocketOutboxPending
                    ),
                    tint: colors.info,
                    background: colors.muted
                )
            }
        }
    }
}

// MARK: - Shared Wave 6 Formatting Helpers

enum WorkUIFormatters {
    static func summaryLabels(language: AppLanguagePreference) -> RoutineSummaryLabels {
        let l = language
        return RoutineSummaryLabels(
            appListener: TownL10n.string("work_routines_summary_app_listener", language: l),
            custom: TownL10n.string("work_routines_summary_custom", language: l),
            scheduled: TownL10n.string("work_routines_summary_scheduled", language: l),
            hourly: TownL10n.string("work_routines_summary_hourly", language: l),
            minutesInterval: TownL10n.string("work_routines_summary_minutes_interval", language: l),
            once: TownL10n.string("work_routines_summary_once", language: l),
            formatDaily: { time, tz in
                TownL10n.formatted("work_routines_summary_daily", language: l, time, tz)
            },
            formatWeekly: { days, time in
                TownL10n.formatted("work_routines_summary_weekly", language: l, days, time)
            },
            formatEveryHours: { n in
                TownL10n.formatted("work_routines_summary_every_hours", language: l, n)
            },
            formatEveryMinutes: { n in
                TownL10n.formatted("work_routines_summary_every_minutes", language: l, n)
            },
            formatOnceAt: { dt in
                TownL10n.formatted("work_routines_summary_once_at", language: l, dt)
            },
            formatCron: { expr, tz in
                TownL10n.formatted("work_routines_summary_cron", language: l, expr, tz)
            },
            weekdayLabel: { day in
                switch day.lowercased() {
                case "mon", "mo": return TownL10n.string("work_weekday_mon", language: l)
                case "tue", "tu": return TownL10n.string("work_weekday_tue", language: l)
                case "wed", "we": return TownL10n.string("work_weekday_wed", language: l)
                case "thu", "th": return TownL10n.string("work_weekday_thu", language: l)
                case "fri", "fr": return TownL10n.string("work_weekday_fri", language: l)
                case "sat", "sa": return TownL10n.string("work_weekday_sat", language: l)
                case "sun", "su": return TownL10n.string("work_weekday_sun", language: l)
                default: return day
                }
            },
            formatAppListener: { app in
                TownL10n.formatted("work_routines_summary_app_listener_app", language: l, app)
            },
            formatOnceWait: { src, key, deadline in
                if let deadline, !deadline.isEmpty {
                    return TownL10n.formatted("work_routines_summary_once_wait_deadline", language: l, src, key, deadline)
                }
                return TownL10n.formatted("work_routines_summary_once_wait", language: l, src, key)
            },
            formatWatchPr: { subject, attempt, maxA in
                TownL10n.formatted("work_routines_summary_watch_pr", language: l, subject, attempt, maxA)
            },
            formatUnknownKind: { kind in
                TownL10n.formatted("work_routines_summary_unknown", language: l, kind)
            },
            waitSourceLabel: { src in
                switch src.lowercased() {
                case "github": return TownL10n.string("work_routines_wait_source_github", language: l)
                case "linear": return TownL10n.string("work_routines_wait_source_linear", language: l)
                case "channel": return TownL10n.string("work_routines_wait_source_channel", language: l)
                case "webhook": return TownL10n.string("work_routines_wait_source_webhook", language: l)
                case "quota_reset": return TownL10n.string("work_routines_wait_source_quota_reset", language: l)
                default: return src
                }
            },
            formatRRule: { rrule, tz in
                let parsed = RoutineRRuleCodec.parseToVisual(rrule)
                if parsed.losslesslyVisualizable {
                    let base = formatVisualRRule(parsed.visual, language: l)
                    return tz.isEmpty ? base : "\(base) (\(tz))"
                }
                return rrule
            },
            formatEventListener: { sources, count in
                let names = sources.map { eventSourceLabel($0, language: l) }.joined(separator: ", ")
                return count > 1 ? "\(names) (\(count))" : names
            }
        )
    }

    static func formatVisualRRule(_ draft: RRuleVisualState, language: AppLanguagePreference) -> String {
        let timeStr = draft.hasExplicitTime
            ? String(format: "%02d:%02d", draft.hour, draft.minute)
            : TownL10n.string("work_routines_rrule_time_default", language: language)
        switch draft.freq {
        case .hourly:
            return TownL10n.formatted("work_routines_rrule_summary_hourly", language: language, draft.interval)
        case .daily:
            return TownL10n.formatted("work_routines_rrule_summary_daily", language: language, draft.interval, timeStr)
        case .weekly:
            let ordered = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"].filter { draft.weekdays.contains($0) }
            let labels = ordered.map { day -> String in
                switch day {
                case "MO": return TownL10n.string("work_weekday_mon", language: language)
                case "TU": return TownL10n.string("work_weekday_tue", language: language)
                case "WE": return TownL10n.string("work_weekday_wed", language: language)
                case "TH": return TownL10n.string("work_weekday_thu", language: language)
                case "FR": return TownL10n.string("work_weekday_fri", language: language)
                case "SA": return TownL10n.string("work_weekday_sat", language: language)
                case "SU": return TownL10n.string("work_weekday_sun", language: language)
                default: return day
                }
            }.joined(separator: ", ")
            return TownL10n.formatted("work_routines_rrule_summary_weekly", language: language, draft.interval, labels, timeStr)
        case .monthly:
            switch draft.monthlyMode {
            case .dayOfMonth:
                if draft.monthDay < 0 {
                    return TownL10n.formatted("work_routines_rrule_summary_monthly_last", language: language, draft.interval, timeStr)
                }
                return TownL10n.formatted("work_routines_rrule_summary_monthly_day", language: language, draft.interval, draft.monthDay, timeStr)
            case .nthWeekday:
                return TownL10n.formatted("work_routines_rrule_summary_monthly_nth", language: language, draft.interval, "\(draft.nthOrdinal)", draft.nthWeekday, timeStr)
            }
        case .yearly:
            return TownL10n.formatted("work_routines_rrule_summary_yearly_day", language: language, draft.interval, draft.monthDay, timeStr)
        }
    }

    static func eventSourceLabel(_ source: String, language: AppLanguagePreference) -> String {
        switch source.lowercased() {
        case "slack": return "Slack"
        case "linear": return "Linear"
        case "github": return "GitHub"
        case "webhook": return "Webhook"
        case "gmail": return "Gmail"
        case "outlook": return "Outlook"
        case "feishu_mail": return TownL10n.string("work_routines_source_feishu_mail", language: language)
        case "calendar": return TownL10n.string("work_routines_source_calendar", language: language)
        default: return source.capitalized
        }
    }

    static func issueStateLabel(_ state: String, archived: Bool, language: AppLanguagePreference) -> String {
        if archived { return TownL10n.string("work_state_archived", language: language) }
        switch state.lowercased() {
        case "in_progress": return TownL10n.string("work_state_in_progress", language: language)
        case "waiting": return TownL10n.string("work_state_waiting", language: language)
        case "resolved": return TownL10n.string("work_state_resolved", language: language)
        default: return TownL10n.string("work_state_open", language: language)
        }
    }

    static func issueStateColors(_ state: String, archived: Bool, colors: TownColors) -> (fg: Color, bg: Color) {
        if archived { return (colors.inkMuted, colors.muted) }
        switch state.lowercased() {
        case "in_progress": return (colors.info, colors.muted)
        case "waiting": return (colors.warnText, colors.warnSoft)
        case "resolved": return (colors.successText, colors.successSoft)
        default: return (colors.inkSecondary, colors.muted)
        }
    }

    static func execStatusLabel(_ status: String, language: AppLanguagePreference) -> String {
        let key: String = switch status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "running": "work_exec_status_running"
        case "waiting": "work_exec_status_waiting"
        case "waiting_approval": "work_exec_status_waiting_approval"
        case "paused": "work_exec_status_paused"
        case "completed": "work_exec_status_completed"
        case "failed": "work_exec_status_failed"
        case "canceled", "cancelled": "work_exec_status_canceled"
        case "pending": "work_exec_status_pending"
        default: "work_exec_status_idle"
        }
        return TownL10n.string(key, language: language)
    }

    static func priorityLabel(_ priority: String, language: AppLanguagePreference) -> String {
        switch priority.lowercased() {
        case "urgent": return TownL10n.string("work_priority_urgent", language: language)
        case "high": return TownL10n.string("work_priority_high", language: language)
        case "low": return TownL10n.string("work_priority_low", language: language)
        default: return TownL10n.string("work_priority_medium", language: language)
        }
    }

    static func priorityColors(_ priority: String, colors: TownColors) -> (fg: Color, bg: Color) {
        switch priority.lowercased() {
        case "urgent": return (colors.danger, colors.dangerSoft)
        case "high": return (colors.warnText, colors.warnSoft)
        case "low": return (colors.inkMuted, colors.muted)
        default: return (colors.inkSecondary, colors.muted)
        }
    }

    static func runStatusLabel(_ status: RoutineRunStatus, language: AppLanguagePreference) -> String {
        switch status {
        case .running: return TownL10n.string("work_routines_run_status_running", language: language)
        case .succeeded: return TownL10n.string("work_routines_run_status_succeeded", language: language)
        case .failed: return TownL10n.string("work_routines_run_status_failed", language: language)
        case .failedMissingSource: return TownL10n.string("work_routines_run_status_failed_missing_source", language: language)
        case .canceled: return TownL10n.string("work_routines_run_status_canceled", language: language)
        case .skippedQuiet: return TownL10n.string("work_routines_run_status_skipped_quiet", language: language)
        case .skippedOverlap: return TownL10n.string("work_routines_run_status_skipped_overlap", language: language)
        case .skippedPrecheck: return TownL10n.string("work_routines_run_status_skipped_precheck", language: language)
        case .skippedMissedGrace: return TownL10n.string("work_routines_run_status_skipped_missed_grace", language: language)
        case .skippedClosed: return TownL10n.string("work_routines_run_status_skipped_closed", language: language)
        case .skippedInactive: return TownL10n.string("work_routines_run_status_skipped_inactive", language: language)
        case .unknown: return TownL10n.string("work_routines_run_status_unknown", language: language)
        }
    }

    static func runStatusColors(_ status: RoutineRunStatus, colors: TownColors) -> (fg: Color, bg: Color) {
        switch status {
        case .running: return (colors.info, colors.muted)
        case .succeeded: return (colors.successText, colors.successSoft)
        case .failed, .failedMissingSource: return (colors.danger, colors.dangerSoft)
        case .canceled, .skippedQuiet, .skippedOverlap, .skippedPrecheck, .skippedMissedGrace, .skippedClosed, .skippedInactive, .unknown:
            return (colors.warnText, colors.warnSoft)
        }
    }

    static func fireStatusLabel(_ status: RoutineFireStatus, language: AppLanguagePreference) -> String {
        switch status {
        case .fired: return TownL10n.string("work_routines_fire_fired", language: language)
        case .eventTriggered: return TownL10n.string("work_routines_fire_event_triggered", language: language)
        case .deadlineTriggered: return TownL10n.string("work_routines_fire_deadline_triggered", language: language)
        case .rruleCompleted: return TownL10n.string("work_routines_fire_rrule_completed", language: language)
        case .skippedQuiet: return TownL10n.string("work_routines_fire_skipped_quiet", language: language)
        case .skippedOverlap: return TownL10n.string("work_routines_fire_skipped_overlap", language: language)
        case .skippedPrecheck: return TownL10n.string("work_routines_fire_skipped_precheck", language: language)
        case .skippedMissedGrace: return TownL10n.string("work_routines_fire_skipped_missed_grace", language: language)
        case .skippedClosed: return TownL10n.string("work_routines_fire_skipped_closed", language: language)
        case .skippedInactive: return TownL10n.string("work_routines_fire_skipped_inactive", language: language)
        case .failedMissingSource: return TownL10n.string("work_routines_fire_failed_missing_source", language: language)
        }
    }

    static func triggerKindLabel(_ kind: RoutineRunTriggerKind, language: AppLanguagePreference) -> String {
        switch kind {
        case .scheduled: return TownL10n.string("work_routines_trigger_scheduled", language: language)
        case .manual: return TownL10n.string("work_routines_trigger_manual", language: language)
        case .webhook: return TownL10n.string("work_routines_trigger_webhook", language: language)
        case .eventListener: return TownL10n.string("work_routines_trigger_event_listener", language: language)
        case .appListener: return TownL10n.string("work_routines_trigger_app_listener", language: language)
        case .onceWait: return TownL10n.string("work_routines_trigger_once_wait", language: language)
        case .watchPr: return TownL10n.string("work_routines_trigger_watch_pr", language: language)
        case .unknown: return TownL10n.string("work_routines_trigger_scheduled", language: language)
        }
    }

    static func formatRunDuration(startedAt: String, finishedAt: String?) -> String? {
        guard let finishedAt, !finishedAt.isEmpty,
              let start = RoutineCadenceCodec.parseIsoDate(startedAt),
              let end = RoutineCadenceCodec.parseIsoDate(finishedAt)
        else { return nil }
        let secs = max(0, Int(end.timeIntervalSince(start)))
        if secs < 60 { return "\(secs)s" }
        let mins = secs / 60
        let rem = secs % 60
        return rem == 0 ? "\(mins)m" : "\(mins)m \(rem)s"
    }

    static func avatarSpec(
        forActor actor: ActorRefDTO,
        avatars: [String: ResolvedAvatarDTO]
    ) -> TownAvatarSpec {
        if let resolved = avatars[actor.id] {
            return TownAvatarSpec.from(
                figure: resolved.figure,
                bgHex: resolved.bgHex,
                fallbackSeed: actor.displayName.isEmpty ? actor.id : actor.displayName
            )
        }
        return TownAvatarSpec.fromSeed(actor.displayName.isEmpty ? actor.id : actor.displayName)
    }
}
