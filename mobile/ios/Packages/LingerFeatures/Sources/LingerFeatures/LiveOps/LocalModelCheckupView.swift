import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

// MARK: - Proactive Local Model Health Checkup Card (1:1 with Android LocalModelCheckupSection.kt)

public struct LocalModelCheckupCardView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let overview: LocalHealthOverviewDTO?
    public let modelSource: ModelSourceViewDTO?
    public let localModels: LocalModelsViewDTO?
    public let computerOnline: Bool
    public let simpleMode: Bool
    public let runBusy: Bool
    public let rollbackBusy: Bool
    public let onOpenSheet: () -> Void
    public let onRunNow: (Bool) -> Void
    public let onQuickRollback: (String) -> Void

    public init(
        overview: LocalHealthOverviewDTO?,
        modelSource: ModelSourceViewDTO?,
        localModels: LocalModelsViewDTO?,
        computerOnline: Bool,
        simpleMode: Bool,
        runBusy: Bool,
        rollbackBusy: Bool,
        onOpenSheet: @escaping () -> Void,
        onRunNow: @escaping (Bool) -> Void,
        onQuickRollback: @escaping (String) -> Void
    ) {
        self.overview = overview
        self.modelSource = modelSource
        self.localModels = localModels
        self.computerOnline = computerOnline
        self.simpleMode = simpleMode
        self.runBusy = runBusy
        self.rollbackBusy = rollbackBusy
        self.onOpenSheet = onOpenSheet
        self.onRunNow = onRunNow
        self.onQuickRollback = onQuickRollback
    }

    public var body: some View {
        let projection = LocalHealthProjection.projectCard(
            overview: overview,
            modelSource: modelSource,
            localModels: localModels,
            computerOnline: computerOnline
        )
        if projection.visible {
            if projection.kind == .healthy {
                healthyCompactRow(projection: projection)
            } else {
                expandedCheckupCard(projection: projection)
            }
        }
    }

    private func healthyCompactRow(projection: LocalHealthCardProjection) -> some View {
        let detailLine: String = simpleMode
            ? TownL10n.string("local_health_card_healthy_simple", language: language)
            : TownL10n.format(
                "local_health_card_healthy_expert",
                language: language,
                Int64(projection.windowDays),
                LocalHealthProjection.formatTokPerSec(projection.decodeTokSAvg),
                LocalHealthProjection.formatTtftSeconds(projection.ttftMsP50)
            )

        return TownCard(padding: 12) {
            HStack(spacing: 10) {
                Circle()
                    .fill(colors.successDot)
                    .frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 2) {
                    Text(TownL10n.string("local_health_status_healthy", language: language))
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(detailLine)
                        .font(TownTypography.meta)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                TownCompactButton(
                    label: TownL10n.string(runBusy ? "local_health_running" : "local_health_card_manual_checkup", language: language),
                    loading: runBusy,
                    enabled: projection.capabilities.canRunCheckup && !runBusy
                ) {
                    onRunNow(true)
                }
            }
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: onOpenSheet)
    }

    private func expandedCheckupCard(projection: LocalHealthCardProjection) -> some View {
        let isAlert = projection.kind == .critical || projection.kind == .regressed
        let t = TownTelemetryColors(colors: colors)

        return TownCard(
            background: isAlert ? colors.dangerSoft.opacity(0.55) : colors.surface,
            borderColor: isAlert ? colors.danger.opacity(0.45) : colors.borderHairline
        ) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Text(TownL10n.string("local_health_card_title", language: language))
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Spacer()
                    TownBadge(
                        label: checkupStatusLabel(projection.kind, language: language),
                        dotColor: checkupStatusDotColor(projection.kind, colors: colors)
                    )
                }

                switch projection.kind {
                case .collecting:
                    let summary = simpleMode
                        ? TownL10n.format("local_health_card_collecting_simple", language: language, Int64(projection.sampleTurns), Int64(projection.minSampleTurns))
                        : TownL10n.format("local_health_card_collecting_summary", language: language, Int64(projection.sampleTurns), Int64(projection.minSampleTurns))
                    Text(summary)
                        .font(TownTypography.meta)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)

                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(colors.muted).frame(height: 4)
                            Capsule()
                                .fill(t.weights)
                                .frame(width: max(6, geo.size.width * CGFloat(max(0.04, projection.sampleProgress))), height: 4)
                        }
                    }
                    .frame(height: 6)

                    HStack {
                        Spacer()
                        TownCompactButton(
                            label: TownL10n.string(runBusy ? "local_health_running" : "local_health_card_try_now", language: language),
                            loading: runBusy,
                            enabled: projection.capabilities.canRunCheckup && !runBusy
                        ) {
                            onRunNow(true)
                        }
                    }

                case .regressed:
                    Text(TownL10n.string(
                        simpleMode ? "local_health_card_regressed_simple" : "local_health_card_regressed_summary",
                        language: language
                    ))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)

                    HStack(spacing: 8) {
                        if let snapId = projection.rollbackSnapshotId, projection.capabilities.canRollback {
                            TownDestructiveButton(
                                label: TownL10n.string(
                                    rollbackBusy ? "local_health_snapshot_rolling_back" : "local_health_card_one_click_rollback",
                                    language: language
                                ),
                                loading: rollbackBusy,
                                enabled: !rollbackBusy
                            ) {
                                onQuickRollback(snapId)
                            }
                        }
                        TownSecondaryButton(
                            label: TownL10n.string("local_health_card_view_details", language: language),
                            action: onOpenSheet
                        )
                    }

                case .advisory, .critical:
                    let count = max(1, projection.actionableCount)
                    let summary = simpleMode
                        ? TownL10n.format("local_health_card_findings_simple", language: language, Int64(count))
                        : TownL10n.format("local_health_card_findings_summary", language: language, Int64(count), Int64(projection.healthScore))
                    Text(summary)
                        .font(TownTypography.meta)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSecondary)

                    TownPrimaryButton(
                        label: TownL10n.format("local_health_card_view_plan", language: language, Int64(count)),
                        action: onOpenSheet
                    )

                case .healthy:
                    EmptyView()
                }
            }
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: onOpenSheet)
    }
}

// MARK: - Local Model Checkup Modal Sheet (Simple & Expert Modes + Apply / Rollback / Drift)

public struct LocalModelCheckupSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let overview: LocalHealthOverviewDTO
    public let computerOnline: Bool
    public let isGlobalSimple: Bool
    public let loading: Bool
    public let runBusy: Bool
    public let applyBusy: Bool
    public let applyStage: LocalHealthApplyStage
    public let rollbackBusy: Bool
    public let dismissBusy: Bool
    public let error: String?
    public let applyConflict: LocalHealthConflictDTO?
    public let driftDialog: LocalHealthRollbackDriftDialogState?
    public let onDismiss: () -> Void
    public let onRunCheckup: (Bool) -> Void
    public let onApplyFindings: (String, [String], Int64) -> Void
    public let onRollbackSnapshot: (String, Bool, Bool) -> Void
    public let onDismissDriftDialog: () -> Void
    public let onDismissFinding: (String, String, String?, String?, String?, Int?) -> Void
    public let onCopyCommandToast: () -> Void

    @State private var revealExpertInSimple = false
    @State private var selectedFindingIds: Set<String> = []
    @State private var initializedSelection = false

    public init(
        overview: LocalHealthOverviewDTO,
        computerOnline: Bool,
        isGlobalSimple: Bool,
        loading: Bool,
        runBusy: Bool,
        applyBusy: Bool,
        applyStage: LocalHealthApplyStage,
        rollbackBusy: Bool,
        dismissBusy: Bool,
        error: String?,
        applyConflict: LocalHealthConflictDTO?,
        driftDialog: LocalHealthRollbackDriftDialogState?,
        onDismiss: @escaping () -> Void,
        onRunCheckup: @escaping (Bool) -> Void,
        onApplyFindings: @escaping (String, [String], Int64) -> Void,
        onRollbackSnapshot: @escaping (String, Bool, Bool) -> Void,
        onDismissDriftDialog: @escaping () -> Void,
        onDismissFinding: @escaping (String, String, String?, String?, String?, Int?) -> Void,
        onCopyCommandToast: @escaping () -> Void
    ) {
        self.overview = overview
        self.computerOnline = computerOnline
        self.isGlobalSimple = isGlobalSimple
        self.loading = loading
        self.runBusy = runBusy
        self.applyBusy = applyBusy
        self.applyStage = applyStage
        self.rollbackBusy = rollbackBusy
        self.dismissBusy = dismissBusy
        self.error = error
        self.applyConflict = applyConflict
        self.driftDialog = driftDialog
        self.onDismiss = onDismiss
        self.onRunCheckup = onRunCheckup
        self.onApplyFindings = onApplyFindings
        self.onRollbackSnapshot = onRollbackSnapshot
        self.onDismissDriftDialog = onDismissDriftDialog
        self.onDismissFinding = onDismissFinding
        self.onCopyCommandToast = onCopyCommandToast
    }

    private var showSimpleView: Bool {
        isGlobalSimple && !revealExpertInSimple
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(
                        showSimpleView
                            ? TownL10n.string("local_health_sheet_subtitle_simple", language: language)
                            : TownL10n.format(
                                "local_health_sheet_subtitle_expert",
                                language: language,
                                Int64(overview.healthScore),
                                Int64(overview.samplingProgress.validTurns),
                                Int64(max(1, overview.samplingProgress.windowDays))
                            )
                    )
                    .font(TownTypography.meta)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)

                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }

                    if let applyConflict {
                        applyConflictBanner(applyConflict)
                    }

                    if applyStage != .idle {
                        applyStageStrip(applyStage)
                    }

                    if showSimpleView {
                        simpleModeContent
                    } else {
                        if isGlobalSimple {
                            HStack {
                                Spacer()
                                TownCompactButton(
                                    label: TownL10n.string("local_health_simple_hide_expert", language: language)
                                ) {
                                    revealExpertInSimple = false
                                }
                            }
                        }
                        expertModeContent
                    }
                }
                .padding(20)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("local_health_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .foregroundStyle(colors.inkSecondary)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        onRunCheckup(true)
                    } label: {
                        if runBusy || loading {
                            ProgressView().controlSize(.small)
                        } else {
                            TownIcon(.townRefresh, size: 17, tint: colors.ink)
                        }
                    }
                    .disabled(runBusy || !LocalHealthProjection.assessCapabilities(overview, computerOnline: computerOnline).canRunCheckup)
                }
            }
            .onAppear {
                if !initializedSelection {
                    selectedFindingIds = Set(LocalHealthProjection.selectableFindings(overview).map(\.findingId))
                    initializedSelection = true
                }
            }
            .sheet(
                isPresented: Binding(
                    get: { driftDialog != nil },
                    set: { if !$0 { onDismissDriftDialog() } }
                )
            ) {
                if let drift = driftDialog {
                    rollbackDriftConfirmationSheet(drift)
                        .environment(\.townColors, colors)
                        .environment(\.townLanguage, language)
                }
            }
        }
        .presentationDetents([.large])
    }

    // MARK: - Simple Mode View (Strictly Jargon-Free Everyday Language)

    private var simpleModeContent: some View {
        let simple = LocalHealthProjection.projectSimpleSheet(overview: overview, computerOnline: computerOnline)
        let reportId = overview.latestReport?.reportId ?? ""

        return VStack(alignment: .leading, spacing: 12) {
            if simple.gateReason != .none {
                gateNoticeBanner(simple.gateReason)
            }

            TownCard {
                VStack(alignment: .leading, spacing: 8) {
                    TownBadge(
                        label: checkupStatusLabel(simple.cardKind, language: language),
                        dotColor: checkupStatusDotColor(simple.cardKind, colors: colors)
                    )
                    Text(simpleSummaryText(simple.summaryKind))
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                }
            }

            if let snapId = simple.rollbackSnapshotId, simple.cardKind == .regressed, simple.canMutate {
                TownDestructiveButton(
                    label: TownL10n.string(
                        rollbackBusy ? "local_health_snapshot_rolling_back" : "local_health_card_one_click_rollback",
                        language: language
                    ),
                    loading: rollbackBusy,
                    enabled: !rollbackBusy
                ) {
                    onRollbackSnapshot(snapId, false, false)
                }
            }

            ForEach(simple.actionCards) { card in
                TownCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(simpleActionHeadline(card.ruleId))
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.ink)
                        if card.writable && !reportId.isEmpty {
                            TownPrimaryButton(
                                label: TownL10n.string("local_health_simple_apply_btn", language: language),
                                loading: applyBusy,
                                enabled: !applyBusy
                            ) {
                                onApplyFindings(reportId, [card.findingId], overview.daemonConfigGen)
                            }
                        } else if !card.manualCommands.isEmpty {
                            manualCommandsList(card.manualCommands)
                        }
                    }
                }
            }

            HStack {
                if !reportId.isEmpty && !simple.actionCards.isEmpty {
                    TownCompactButton(
                        label: TownL10n.string("local_health_snooze_7d", language: language),
                        enabled: !dismissBusy
                    ) {
                        onDismissFinding(reportId, LocalHealthDismissVerb.snooze, nil, nil, nil, 7)
                    }
                }
                Spacer()
                TownCompactButton(
                    label: TownL10n.string("local_health_simple_show_expert", language: language)
                ) {
                    revealExpertInSimple = true
                }
            }
        }
    }

    // MARK: - Expert Mode View

    private var expertModeContent: some View {
        let caps = LocalHealthProjection.assessCapabilities(overview, computerOnline: computerOnline)
        let findings = LocalHealthProjection.activeFindings(overview)
        let selectableIds = Set(LocalHealthProjection.selectableFindings(overview).map(\.findingId))
        let effectiveSelected = selectedFindingIds.intersection(selectableIds)
        let reportId = overview.latestReport?.reportId ?? ""

        return VStack(alignment: .leading, spacing: 14) {
            if caps.gateReason != .none {
                gateNoticeBanner(caps.gateReason)
            }

            if overview.latestReport?.lowSampleWarning == true {
                TownNoticeBanner(
                    message: TownL10n.format(
                        "local_health_low_sample_banner",
                        language: language,
                        Int64(overview.samplingProgress.validTurns),
                        Int64(max(1, overview.samplingProgress.minSampleTurns))
                    ),
                    isWarning: true
                )
            }

            // Active 48h Verification Banner
            if let verification = overview.activeVerification {
                verificationCard(verification, canRollback: caps.canRollback)
            }

            // Active Findings List
            if findings.isEmpty {
                TownEmptyState(
                    icon: .townCheck,
                    title: TownL10n.string("local_health_status_healthy", language: language),
                    subtitle: TownL10n.format(
                        "local_health_card_healthy_expert",
                        language: language,
                        Int64(max(1, overview.samplingProgress.windowDays)),
                        LocalHealthProjection.formatTokPerSec(overview.currentMetrics.decodeTokSAvg),
                        LocalHealthProjection.formatTtftSeconds(overview.currentMetrics.ttftMsP50)
                    )
                )
            } else {
                ForEach(findings) { finding in
                    findingCard(
                        finding,
                        reportId: reportId,
                        selected: effectiveSelected.contains(finding.findingId),
                        canApply: caps.canApplyTuning && finding.canApplyDirectly,
                        canDismiss: caps.canDismiss
                    )
                }

                if caps.canApplyTuning && !effectiveSelected.isEmpty && !reportId.isEmpty {
                    let needsReload = findings.contains { effectiveSelected.contains($0.findingId) && $0.requiresReload }
                    let maxReloadSec = findings.filter { effectiveSelected.contains($0.findingId) }.map(\.estimatedReloadSec).max() ?? 0
                    VStack(alignment: .leading, spacing: 6) {
                        TownPrimaryButton(
                            label: TownL10n.format("local_health_apply_selected", language: language, Int64(effectiveSelected.count)),
                            loading: applyBusy,
                            enabled: !applyBusy
                        ) {
                            onApplyFindings(reportId, Array(effectiveSelected), overview.daemonConfigGen)
                        }
                        Text(
                            needsReload
                                ? TownL10n.format("local_health_apply_reload_hint", language: language, Int64(max(1, maxReloadSec)))
                                : TownL10n.string("local_health_apply_hot_hint", language: language)
                        )
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                    }
                }
            }

            // Snapshot Ledger with Rollback
            if !overview.snapshots.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(TownL10n.format("local_health_section_snapshots", language: language, Int64(overview.snapshots.count)))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)

                    ForEach(overview.snapshots.prefix(5)) { snap in
                        TownCard(padding: 12) {
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(snap.snapshotId)
                                        .font(TownTypography.code)
                                        .foregroundStyle(colors.ink)
                                        .lineLimit(1)
                                    Text("\(snap.status) · \(snap.paramDiffs.count) params")
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)
                                }
                                Spacer()
                                if snap.canRollback && caps.canRollback {
                                    TownCompactButton(
                                        label: TownL10n.string(
                                            rollbackBusy ? "local_health_snapshot_rolling_back" : "local_health_snapshot_rollback_btn",
                                            language: language
                                        ),
                                        destructive: true,
                                        loading: rollbackBusy,
                                        enabled: !rollbackBusy
                                    ) {
                                        onRollbackSnapshot(snap.snapshotId, false, false)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func findingCard(
        _ finding: LocalHealthFindingDTO,
        reportId: String,
        selected: Bool,
        canApply: Bool,
        canDismiss: Bool
    ) -> some View {
        let t = TownTelemetryColors(colors: colors)
        return TownCard(
            borderColor: finding.isCritical ? colors.danger.opacity(0.42) : colors.borderHairline
        ) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 8) {
                    if canApply {
                        Button {
                            if selected {
                                selectedFindingIds.remove(finding.findingId)
                            } else {
                                selectedFindingIds.insert(finding.findingId)
                            }
                        } label: {
                            Image(systemName: selected ? "checkmark.square.fill" : "square")
                                .foregroundStyle(selected ? colors.ink : colors.inkSubtle)
                                .font(.system(size: 18))
                        }
                        .buttonStyle(.plain)
                    }

                    Text(finding.ruleId.replacingOccurrences(of: "_", with: " "))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    TownBadge(
                        label: finding.severity.uppercased(),
                        dotColor: finding.isCritical ? colors.dangerDot : colors.warn
                    )
                }

                // Evidence metrics chips
                if !finding.evidenceMetrics.isEmpty {
                    TownFlowLayout(spacing: 6, lineSpacing: 5) {
                        ForEach(Array(finding.evidenceMetrics.enumerated()), id: \.offset) { _, m in
                            TownBadge(
                                label: "\(m.key): \(LocalHealthProjection.formatMetricValue(m.value, unit: m.unit))",
                                dotColor: t.kv
                            )
                        }
                    }
                }

                // Mini Sparkline
                if finding.sparklinePoints.count >= 2 {
                    EvidenceMiniSparklineView(
                        points: finding.sparklinePoints,
                        threshold: finding.sparklineThreshold,
                        lineColor: finding.isCritical ? colors.danger : t.weights
                    )
                }

                // Before -> After ParamDiffs
                if !finding.paramDiffs.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(Array(finding.paramDiffs.enumerated()), id: \.offset) { _, diff in
                            let before = LocalHealthProjection.formatDiffValueWithUnit(diff.beforeValue, unit: diff.unit)
                            let after = LocalHealthProjection.formatDiffValueWithUnit(diff.afterValue, unit: diff.unit)
                            HStack(spacing: 6) {
                                Text(diff.knobKey)
                                    .font(TownTypography.code)
                                    .foregroundStyle(colors.inkMuted)
                                Text("\(before) → \(after)")
                                    .font(TownTypography.code.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.badge, style: .continuous)
                                    .fill(colors.muted)
                            )
                        }
                    }
                }

                // Benefit & Cost
                if !finding.benefitCode.isEmpty {
                    Text("\(TownL10n.string("local_health_benefit_label", language: language)): \(resolveHealthCopy(code: finding.benefitCode, params: finding.benefitParams, fallbackKey: "local_health_benefit_generic"))")
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.successText)
                }
                if !finding.costCode.isEmpty {
                    Text("\(TownL10n.string("local_health_cost_label", language: language)): \(resolveHealthCopy(code: finding.costCode, params: finding.costParams, fallbackKey: "local_health_cost_generic"))")
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }

                // External holders
                if !finding.externalHolders.isEmpty {
                    let holders = finding.externalHolders
                        .map { "\($0.name) (\(String(format: "%.1f", $0.memoryGb)) GB)" }
                        .joined(separator: ", ")
                    Text(TownL10n.format("local_health_external_holders", language: language, holders))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.warnText)
                }

                // Manual commands for external read-only engines
                if !finding.manualCommands.isEmpty {
                    manualCommandsList(finding.manualCommands)
                }

                if canDismiss && !reportId.isEmpty {
                    HStack {
                        Spacer()
                        LiveTextActionButton(label: TownL10n.string("local_health_dismiss_finding", language: language)) {
                            onDismissFinding(
                                reportId,
                                LocalHealthDismissVerb.dismiss,
                                finding.findingId,
                                finding.ruleId,
                                finding.dedupFingerprint,
                                nil
                            )
                        }
                    }
                }
            }
        }
    }

    private func manualCommandsList(_ commands: [LocalHealthManualCommandDTO]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(TownL10n.string("local_health_manual_commands_title", language: language))
                .font(TownTypography.badge.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)

            ForEach(Array(commands.enumerated()), id: \.offset) { _, cmd in
                HStack(spacing: 8) {
                    Text(cmd.command)
                        .font(TownTypography.code)
                        .foregroundStyle(colors.codePlateInk)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !cmd.isUiInstruction {
                        Button {
                            UIPasteboard.general.string = cmd.command
                            onCopyCommandToast()
                        } label: {
                            Text(TownL10n.string("local_health_copy_cmd_btn", language: language))
                                .font(TownTypography.badge.weight(.semibold))
                                .foregroundStyle(colors.codePlateInk)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.badge, style: .continuous)
                                        .fill(colors.codePlateHeader)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(8)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                        .fill(colors.codePlateBg)
                )
            }
        }
    }

    private func verificationCard(_ verification: LocalHealthVerificationDTO, canRollback: Bool) -> some View {
        let isRegressed = verification.verdict.lowercased() == "regressed" || verification.rollbackRecommended
        return TownCard(
            background: isRegressed ? colors.dangerSoft.opacity(0.45) : colors.muted,
            borderColor: isRegressed ? colors.danger.opacity(0.42) : colors.borderHairline
        ) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(TownL10n.string("local_health_section_verification", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer()
                    TownBadge(
                        label: verification.verdict.uppercased(),
                        dotColor: isRegressed ? colors.dangerDot : (verification.verdict.lowercased() == "improved" ? colors.successDot : colors.infoDot)
                    )
                }

                if !verification.deltas.isEmpty {
                    TownFlowLayout(spacing: 6, lineSpacing: 5) {
                        ForEach(Array(verification.deltas.enumerated()), id: \.offset) { _, d in
                            TownBadge(
                                label: "\(d.metricKey) \(LocalHealthProjection.formatDeltaPercent(d.deltaPct))",
                                dotColor: d.direction == "better" ? colors.successDot : (d.direction == "worse" ? colors.dangerDot : colors.inkSubtle)
                            )
                        }
                    }
                }

                if isRegressed && canRollback && !verification.snapshotId.isEmpty {
                    TownDestructiveButton(
                        label: TownL10n.string("local_health_card_one_click_rollback", language: language),
                        loading: rollbackBusy,
                        enabled: !rollbackBusy
                    ) {
                        onRollbackSnapshot(verification.snapshotId, false, false)
                    }
                }
            }
        }
    }

    private func applyStageStrip(_ stage: LocalHealthApplyStage) -> some View {
        let key: String = {
            switch stage {
            case .snapshot: return "local_health_apply_stage_snapshot"
            case .writing: return "local_health_apply_stage_writing"
            case .reloading: return "local_health_apply_stage_reloading"
            case .done: return "local_health_apply_stage_done"
            case .idle: return ""
            }
        }()
        return HStack(spacing: 8) {
            if stage != .done {
                ProgressView().controlSize(.small)
            } else {
                TownIcon(.townCheck, size: 15, tint: colors.successDot)
            }
            Text(TownL10n.string(key, language: language))
                .font(TownTypography.meta.weight(.medium))
                .foregroundStyle(colors.inkSecondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                .fill(colors.muted)
        )
    }

    private func applyConflictBanner(_ conflict: LocalHealthConflictDTO) -> some View {
        let msg: String = {
            switch conflict.code.uppercased() {
            case LocalHealthConflictCode.applyInProgress:
                return TownL10n.string("local_health_conflict_apply_in_progress", language: language)
            case LocalHealthConflictCode.configDrifted:
                return TownL10n.format("local_health_conflict_config_drifted", language: language, conflict.message.isEmpty ? "config changed" : conflict.message)
            case LocalHealthConflictCode.rollbackInProgress:
                return TownL10n.string("local_health_conflict_rollback_in_progress", language: language)
            default:
                return conflict.message.isEmpty ? conflict.code : conflict.message
            }
        }()
        return VStack(alignment: .leading, spacing: 8) {
            TownNoticeBanner(message: msg, isWarning: true)
            if conflict.code.uppercased() == LocalHealthConflictCode.configDrifted {
                TownCompactButton(
                    label: TownL10n.string("local_health_card_manual_checkup", language: language),
                    loading: runBusy,
                    enabled: !runBusy
                ) {
                    onRunCheckup(true)
                }
            }
        }
    }

    private func gateNoticeBanner(_ reason: LocalHealthGateReason) -> some View {
        let key: String = {
            switch reason {
            case .offline: return "local_health_gate_offline"
            case .nonOwner: return "local_health_gate_non_owner"
            case .externalReadOnly: return "local_health_gate_external_readonly"
            case .none: return ""
            }
        }()
        return TownNoticeBanner(message: TownL10n.string(key, language: language), isWarning: true)
    }

    private func rollbackDriftConfirmationSheet(_ drift: LocalHealthRollbackDriftDialogState) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(TownL10n.string("local_health_conflict_manual_drift_title", language: language))
                .font(TownTypography.subScreenTitle)
                .foregroundStyle(colors.ink)
            Text(TownL10n.format(
                "local_health_conflict_manual_drift_body",
                language: language,
                drift.driftedKeys.joined(separator: ", ")
            ))
            .font(TownTypography.body)
            .foregroundStyle(colors.inkSecondary)

            TownSecondaryButton(
                label: TownL10n.string("local_health_conflict_skip_drifted_btn", language: language),
                loading: rollbackBusy,
                enabled: !rollbackBusy
            ) {
                onRollbackSnapshot(drift.snapshotId, false, true)
            }
            TownDestructiveButton(
                label: TownL10n.string("local_health_conflict_force_rollback_btn", language: language),
                loading: rollbackBusy,
                enabled: !rollbackBusy
            ) {
                onRollbackSnapshot(drift.snapshotId, true, false)
            }
        }
        .padding(20)
        .background(colors.surface)
        .presentationDetents([.height(300)])
        .presentationDragIndicator(.visible)
    }

    private func simpleSummaryText(_ kind: LocalHealthSimpleSummaryKind) -> String {
        switch kind {
        case .collecting:
            return TownL10n.format(
                "local_health_simple_summary_collecting",
                language: language,
                Int64(max(0, overview.samplingProgress.validTurns)),
                Int64(max(1, overview.samplingProgress.minSampleTurns))
            )
        case .healthy: return TownL10n.string("local_health_simple_summary_healthy", language: language)
        case .regressed: return TownL10n.string("local_health_simple_summary_regressed", language: language)
        case .memoryTight: return TownL10n.string("local_health_simple_summary_memory", language: language)
        case .speedSlow: return TownL10n.string("local_health_simple_summary_speed", language: language)
        case .stabilityIssue: return TownL10n.string("local_health_simple_summary_stability", language: language)
        case .qualityUpgrade: return TownL10n.string("local_health_simple_summary_quality", language: language)
        }
    }

    private func simpleActionHeadline(_ ruleId: String) -> String {
        switch ruleId {
        case LocalHealthRuleCode.r01OomStepdown: return TownL10n.string("local_health_rule_r01_simple_title", language: language)
        case LocalHealthRuleCode.r02ExternalVramContention: return TownL10n.string("local_health_rule_r02_simple_title", language: language)
        case LocalHealthRuleCode.r03QueueContention: return TownL10n.string("local_health_rule_r03_simple_title", language: language)
        case LocalHealthRuleCode.r04KvCacheThrash: return TownL10n.string("local_health_rule_r04_simple_title", language: language)
        case LocalHealthRuleCode.r05DecodeTooSlowForTier: return TownL10n.string("local_health_rule_r05_simple_title", language: language)
        case LocalHealthRuleCode.r06ReasoningBloat: return TownL10n.string("local_health_rule_r06_simple_title", language: language)
        case LocalHealthRuleCode.r07TtlTooShortColdChurn: return TownL10n.string("local_health_rule_r07_simple_title", language: language)
        case LocalHealthRuleCode.r08TtlTooLongMemPressure: return TownL10n.string("local_health_rule_r08_simple_title", language: language)
        case LocalHealthRuleCode.r09StandbyBgStarvation: return TownL10n.string("local_health_rule_r09_simple_title", language: language)
        case LocalHealthRuleCode.r10OmlxStallOrErrorSpike: return TownL10n.string("local_health_rule_r10_simple_title", language: language)
        case LocalHealthRuleCode.r11ThermalThrottleSustained: return TownL10n.string("local_health_rule_r11_simple_title", language: language)
        case LocalHealthRuleCode.r12HeadroomUpgradeOpportunity: return TownL10n.string("local_health_rule_r12_simple_title", language: language)
        default: return TownL10n.string("local_health_rule_fallback_simple_title", language: language)
        }
    }

    private func resolveHealthCopy(code: String, params: [String: JSONValue], fallbackKey: String) -> String {
        let normalizedKey = code.replacingOccurrences(of: ".", with: "_")
        let lookedUp = TownL10n.string(normalizedKey, language: language)
        let template = (lookedUp != normalizedKey) ? lookedUp : TownL10n.string(fallbackKey, language: language)
        return LocalHealthProjection.interpolateTemplate(template, params: params)
    }
}

private func checkupStatusLabel(_ kind: LocalHealthCardKind, language: AppLanguagePreference) -> String {
    switch kind {
    case .collecting: return TownL10n.string("local_health_status_collecting", language: language)
    case .healthy: return TownL10n.string("local_health_status_healthy", language: language)
    case .advisory: return TownL10n.string("local_health_status_advisory", language: language)
    case .critical: return TownL10n.string("local_health_status_critical", language: language)
    case .regressed: return TownL10n.string("local_health_status_regressed", language: language)
    }
}

private func checkupStatusDotColor(_ kind: LocalHealthCardKind, colors: TownColors) -> Color {
    switch kind {
    case .collecting: return colors.infoDot
    case .healthy: return colors.successDot
    case .advisory: return colors.warn
    case .critical, .regressed: return colors.dangerDot
    }
}
