import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Live Compute & System Telemetry Section View (1:1 parity with Android LiveComputeSection.kt)

public struct LiveComputeSectionView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var controller: OpsController { store.opsController }
    private var ui: OpsUiState { controller.state }

    public var body: some View {
        let modelTargetId = ui.modelTargetId

        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                if let err = ui.computeError, !err.isEmpty {
                    let msg = ui.selectedComputerId.isEmpty
                        ? err
                        : TownL10n.format(
                            "ops_compute_target_error",
                            language: language,
                            (ui.activeComputer?.displayName.isEmpty == false) ? ui.activeComputer!.displayName : ui.selectedComputerId
                        )
                    TownNoticeBanner(message: msg, isError: true)
                }

                if ui.computeLoading && !ui.computeLoaded && ui.computers.isEmpty && ui.companionStatus == nil {
                    HStack {
                        Spacer()
                        ProgressView().tint(colors.ink)
                        Spacer()
                    }
                    .padding(.vertical, 48)
                } else {
                    // 1. Desktop Companion Host Health Card
                    if ui.companionStatus != nil || ui.companionHealth != nil {
                        desktopCompanionHostCard(status: ui.companionStatus, health: ui.companionHealth, rttMs: ui.rttMs)
                    }

                    // 1b. 7-Day Usage & Local Savings Strip
                    if let summary = ui.usageSummary {
                        UsageSummaryStripView(summary: summary)
                    }

                    // 2. Local Computers Selector & Actions
                    localComputersCard

                    // 3. Model Source & BYOK Switcher
                    if ui.computeLoading {
                        HStack {
                            Spacer()
                            ProgressView().tint(colors.ink)
                            Spacer()
                        }
                        .padding(.vertical, 16)
                    } else if let targetId = modelTargetId, let modelSource = ui.modelSource {
                        modelSourceCard(targetId: targetId, view: modelSource)
                    }

                    // 3b. Proactive Local Model Health Checkup Card
                    if let targetId = modelTargetId, let healthOverview = ui.localHealthOverview {
                        LocalModelCheckupCardView(
                            overview: healthOverview,
                            modelSource: ui.modelSource,
                            localModels: ui.localModels,
                            computerOnline: ui.activeComputer?.isOnline ?? healthOverview.online,
                            simpleMode: store.isSimpleMode,
                            runBusy: ui.localHealthRunBusy,
                            rollbackBusy: ui.localHealthRollbackBusy,
                            onOpenSheet: {
                                Task { await controller.openLocalHealthSheet(computerId: targetId) }
                            },
                            onRunNow: { force in
                                Task {
                                    await controller.runLocalHealthCheckup(
                                        computerId: targetId,
                                        force: force,
                                        doneToast: TownL10n.string("local_health_run_done_toast", language: language)
                                    )
                                }
                            },
                            onQuickRollback: { snapshotId in
                                Task {
                                    await controller.rollbackLocalHealthTuning(
                                        computerId: targetId,
                                        snapshotId: snapshotId,
                                        rolledBackToast: TownL10n.string("local_health_rolled_back_toast", language: language)
                                    )
                                }
                            }
                        )
                    }

                    // 4. Local Models Manager + Hardware Memory Ledger + oMLX Cache + Inference Telemetry
                    if let targetId = modelTargetId, let localModels = ui.localModels {
                        localModelsCard(targetId: targetId, view: localModels, systemTelemetry: ui.systemTelemetry)
                            .id("compute_local_models")
                    }
                }

                Spacer(minLength: 24)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
        }
        .onChange(of: store.debugScrollComputeToModelsTrigger) { _, _ in
            withAnimation(.easeOut(duration: 0.25)) {
                proxy.scrollTo("compute_local_models", anchor: .top)
            }
        }
        .onAppear {
            if store.debugScrollComputeToModelsOnLaunch {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
                    proxy.scrollTo("compute_local_models", anchor: .top)
                }
            }
        }
        }
        .sheet(
            isPresented: Binding(
                get: { ui.permissionsComputerId != nil },
                set: { if !$0 { controller.dismissPermissionsSheet() } }
            )
        ) {
            if let cid = ui.permissionsComputerId {
                ComputerPermissionsSheetView(
                    computerId: cid,
                    loading: ui.permissionsLoading,
                    status: ui.permissionsStatus,
                    busyKey: ui.permissionsBusyKey,
                    appGrants: ui.appGrants,
                    revokingGrantId: ui.revokingGrantId,
                    error: ui.permissionsError,
                    onDismiss: { controller.dismissPermissionsSheet() },
                    onActPermission: { subj, permId, action in
                        Task { await controller.actOnPermission(computerId: cid, subject: subj, permissionId: permId, action: action) }
                    },
                    onRevokeGrant: { grantId in
                        Task {
                            await controller.revokeAppGrant(
                                computerId: cid,
                                grantId: grantId,
                                successToast: TownL10n.string("ops_grants_revoked_toast", language: language)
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
                get: { ui.browserComputerId != nil },
                set: { if !$0 { controller.dismissBrowserSheet() } }
            )
        ) {
            if let cid = ui.browserComputerId {
                ComputerBrowserSheetView(
                    computerId: cid,
                    loading: ui.browserLoading,
                    status: ui.browserStatus,
                    busy: ui.browserBusy,
                    error: ui.browserError,
                    notice: ui.browserNotice,
                    onDismiss: { controller.dismissBrowserSheet() },
                    onRefresh: { Task { await controller.refreshBrowserStatus(computerId: cid) } },
                    onStartPairing: { profile in
                        Task {
                            await controller.startBrowserPairing(
                                computerId: cid,
                                profile: profile,
                                startedNotice: TownL10n.string("ops_browser_notice_pairing_started", language: language)
                            )
                        }
                    },
                    onCancelPairing: { Task { await controller.cancelBrowserPairing(computerId: cid) } },
                    onConnectToken: { token, profile in
                        Task {
                            await controller.connectBrowserWithToken(
                                computerId: cid,
                                extensionToken: token,
                                profile: profile,
                                connectedNotice: TownL10n.string("ops_browser_notice_connected", language: language)
                            )
                        }
                    },
                    onDisconnect: { Task { await controller.disconnectBrowser(computerId: cid) } }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { ui.byokSheetOpen && ui.modelTargetId != nil },
                set: { if !$0 { controller.dismissByokSheet() } }
            )
        ) {
            if let targetId = ui.modelTargetId {
                ByokConfigSheetView(
                    status: ui.modelSource?.status,
                    busy: ui.byokBusy,
                    testResult: ui.byokTestResult,
                    error: ui.byokError,
                    providerModels: ui.byokProviderModels,
                    detectedBackend: ui.byokDetectedBackend,
                    browserOpen: ui.byokBrowserSheetOpen,
                    onDismiss: { controller.dismissByokSheet() },
                    onDismissBrowser: { controller.dismissByokBrowserSheet() },
                    onTestConnection: { draft in
                        Task { await controller.testByokConnection(computerId: targetId, draft: draft) }
                    },
                    onBrowseModels: { draft in
                        Task { await controller.fetchByokProviderModels(computerId: targetId, draft: draft) }
                    },
                    onApplyByok: { draft in
                        Task {
                            await controller.switchModelSource(
                                computerId: targetId,
                                mode: "byok",
                                runtime: draft.runtime,
                                byok: draft.toByokInput(),
                                closeByokOnSuccess: true,
                                successToast: TownL10n.format(
                                    "ops_compute_toast_source_updated",
                                    language: language,
                                    TownL10n.string("ops_compute_source_byok", language: language)
                                )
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
                get: { ui.localHealthSheetOpen && ui.modelTargetId != nil && ui.localHealthOverview != nil },
                set: { if !$0 { controller.dismissLocalHealthSheet() } }
            )
        ) {
            if let targetId = ui.modelTargetId, let overview = ui.localHealthOverview {
                LocalModelCheckupSheetView(
                    overview: overview,
                    computerOnline: ui.activeComputer?.isOnline ?? overview.online,
                    isGlobalSimple: store.isSimpleMode,
                    loading: ui.localHealthLoading,
                    runBusy: ui.localHealthRunBusy,
                    applyBusy: ui.localHealthApplyBusy,
                    applyStage: ui.localHealthApplyStage,
                    rollbackBusy: ui.localHealthRollbackBusy,
                    dismissBusy: ui.localHealthDismissBusy,
                    error: ui.localHealthError,
                    applyConflict: ui.localHealthApplyConflict,
                    driftDialog: ui.localHealthRollbackDriftDialog,
                    onDismiss: { controller.dismissLocalHealthSheet() },
                    onRunCheckup: { force in
                        Task {
                            await controller.runLocalHealthCheckup(
                                computerId: targetId,
                                force: force,
                                doneToast: TownL10n.string("local_health_run_done_toast", language: language)
                            )
                        }
                    },
                    onApplyFindings: { reportId, findingIds, expectedGen in
                        Task {
                            await controller.applyLocalHealthTuning(
                                computerId: targetId,
                                reportId: reportId,
                                findingIds: findingIds,
                                expectedDaemonConfigGen: expectedGen,
                                appliedToast: TownL10n.string("local_health_applied_toast", language: language)
                            )
                        }
                    },
                    onRollbackSnapshot: { snapId, force, skipDrifted in
                        Task {
                            await controller.rollbackLocalHealthTuning(
                                computerId: targetId,
                                snapshotId: snapId,
                                force: force,
                                skipDriftedKeys: skipDrifted,
                                rolledBackToast: TownL10n.string("local_health_rolled_back_toast", language: language)
                            )
                        }
                    },
                    onDismissDriftDialog: { controller.dismissLocalHealthRollbackDriftDialog() },
                    onDismissFinding: { reportId, action, findingId, ruleId, dedup, snoozeDays in
                        Task {
                            await controller.dismissLocalHealthFinding(
                                computerId: targetId,
                                reportId: reportId,
                                action: action,
                                findingId: findingId,
                                ruleId: ruleId,
                                dedupFingerprint: dedup,
                                snoozeDays: snoozeDays,
                                doneToast: TownL10n.string("local_health_dismissed_toast", language: language)
                            )
                        }
                    },
                    onCopyCommandToast: {
                        store.showToast(TownL10n.string("local_health_cmd_copied_toast", language: language))
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { ui.makeRoomDialog != nil && ui.makeRoomDialog?.computerId == ui.modelTargetId },
                set: { if !$0 { controller.dismissMakeRoomDialog() } }
            )
        ) {
            if let dlg = ui.makeRoomDialog {
                MakeRoomLoadSheetView(
                    dialog: dlg,
                    busy: ui.modelBusyActions[dlg.modelId] != nil,
                    onDismiss: { controller.dismissMakeRoomDialog() },
                    onConfirm: {
                        Task {
                            await controller.actOnLocalModel(
                                computerId: dlg.computerId,
                                modelId: dlg.modelId,
                                modelName: dlg.modelName,
                                action: "load",
                                unloadFirst: dlg.unloadIds,
                                force: false,
                                acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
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
                get: { ui.forceLoadDialog != nil && ui.forceLoadDialog?.computerId == ui.modelTargetId },
                set: { if !$0 { controller.dismissForceLoadDialog() } }
            )
        ) {
            if let dlg = ui.forceLoadDialog {
                ForceLoadConfirmSheetView(
                    dialog: dlg,
                    busy: ui.modelBusyActions[dlg.modelId] != nil,
                    onDismiss: { controller.dismissForceLoadDialog() },
                    onConfirm: {
                        Task {
                            await controller.actOnLocalModel(
                                computerId: dlg.computerId,
                                modelId: dlg.modelId,
                                modelName: dlg.modelName,
                                action: "load",
                                unloadFirst: [],
                                force: true,
                                acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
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
                get: { ui.removeModelDialog != nil && ui.removeModelDialog?.computerId == ui.modelTargetId },
                set: { if !$0 { controller.dismissRemoveModelDialog() } }
            )
        ) {
            if let dlg = ui.removeModelDialog {
                RemoveModelConfirmSheetView(
                    dialog: dlg,
                    busy: ui.modelBusyActions[dlg.modelId] != nil,
                    onDismiss: { controller.dismissRemoveModelDialog() },
                    onConfirm: {
                        Task {
                            await controller.actOnLocalModel(
                                computerId: dlg.computerId,
                                modelId: dlg.modelId,
                                modelName: dlg.modelName,
                                action: "remove",
                                acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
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
                get: { ui.removeComputerTarget != nil },
                set: { if !$0 { controller.dismissRemoveComputer() } }
            )
        ) {
            if let comp = ui.removeComputerTarget {
                TownConfirmSheet(
                    title: TownL10n.format("ops_compute_remove_computer_title", language: language, comp.displayName),
                    bodyText: TownL10n.string("ops_compute_remove_computer_body", language: language),
                    confirmLabel: TownL10n.string("ops_compute_remove_computer_confirm", language: language),
                    destructive: true,
                    loading: ui.removeComputerBusy,
                    onCancel: { controller.dismissRemoveComputer() },
                    onConfirm: {
                        Task {
                            await controller.confirmRemoveComputer { name in
                                TownL10n.format("ops_compute_toast_computer_removed", language: language, name)
                            }
                        }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .task(id: store.currentWorkspace?.id) {
            if let workspace = store.currentWorkspace, !ui.computeLoaded && !ui.computeLoading {
                await controller.refreshCompute(workspace: workspace)
            }
        }
    }

    // MARK: - 1. Desktop Companion Host Health Card

    private func desktopCompanionHostCard(
        status: CompanionStatusDTO?,
        health: CompanionHealthDTO?,
        rttMs: Int
    ) -> some View {
        let hostName = (status?.hostName.isEmpty == false ? status!.hostName : nil)
            ?? (health?.hostName.isEmpty == false ? health!.hostName : nil)
            ?? store.headerHostLabel
        let version = (status?.desktopVersion.isEmpty == false ? status!.desktopVersion : nil)
            ?? health?.desktopVersion
            ?? ""
        let serviceOnline = status?.isDaemonConnected ?? (health?.ok == true)
        let hostTel = health?.hostTelemetry

        return TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    TownIcon(.graphiteMonitor, size: 18, tint: colors.ink)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(TownL10n.string("ops_compute_desktop_title", language: language))
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.ink)
                        Text([hostName, version.isEmpty ? nil : "v\(version)"].compactMap { $0 }.joined(separator: " · "))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                    Spacer()
                    TownBadge(
                        label: TownL10n.string(serviceOnline ? "status_online" : "status_offline", language: language),
                        dotColor: serviceOnline ? colors.successDot : colors.dangerDot
                    )
                    .fixedSize(horizontal: true, vertical: false)
                }

                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    if rttMs > 0 {
                        TownBadge(
                            label: TownL10n.format("ops_compute_rtt_ms", language: language, Int64(rttMs)),
                            dotColor: rttMs < 80 ? colors.successDot : colors.warn
                        )
                    }
                    if let activeOps = status?.activeOperations, activeOps > 0 {
                        TownBadge(
                            label: TownL10n.format("ops_compute_active_ops", language: language, Int64(activeOps)),
                            dotColor: colors.infoDot
                        )
                    }
                    if status?.preventSleep == true {
                        TownBadge(
                            label: TownL10n.string("ops_compute_awake_guard", language: language),
                            dotColor: colors.successDot
                        )
                    }
                    if status?.localModelsDegraded == true {
                        TownBadge(
                            label: TownL10n.string("ops_compute_models_degraded", language: language),
                            dotColor: colors.warn
                        )
                    }
                    if let paired = status?.pairedDevicesCount, paired > 0 {
                        let key = paired == 1 ? "ops_compute_paired_device_one" : "ops_compute_paired_devices"
                        TownBadge(label: TownL10n.format(key, language: language, Int64(paired)))
                    }
                }

                if let tel = hostTel, tel.cpuCount > 0 || tel.memoryTotalBytes > 0 {
                    let loadStr = String(format: "%.2f", locale: Locale(identifier: "en_US_POSIX"), tel.loadAvg1m)
                    Text(TownL10n.format(
                        "ops_compute_host_telemetry",
                        language: language,
                        Int64(tel.cpuCount),
                        loadStr,
                        OpsMemoryMath.formatBytes(tel.memoryUsedBytes),
                        OpsMemoryMath.formatBytes(tel.memoryTotalBytes)
                    ))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkSecondary)
                }
            }
        }
    }

    // MARK: - 2. Local Computers Card

    private var localComputersCard: some View {
        TownCard {
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(TownL10n.format("ops_compute_computers_title", language: language, Int64(ui.computers.count)))
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                    Text(TownL10n.string("ops_compute_computers_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }

                if ui.computers.isEmpty {
                    Text(TownL10n.string("ops_compute_computers_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSubtle)
                } else {
                    if ui.computers.count > 1 {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(ui.computers) { comp in
                                    TownFilterChip(
                                        label: comp.displayName.isEmpty ? comp.computerId : comp.displayName,
                                        selected: comp.computerId == ui.activeComputerId,
                                        dotColor: comp.isOnline ? colors.successDot : colors.dangerDot
                                    ) {
                                        Task { await controller.selectComputer(comp.computerId) }
                                    }
                                }
                            }
                        }
                    }

                    if let comp = ui.activeComputer ?? ui.computers.first {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                Text(comp.displayName.isEmpty ? comp.computerId : comp.displayName)
                                    .font(TownTypography.rowTitle.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                Spacer()
                                TownBadge(
                                    label: TownL10n.string(comp.isOnline ? "status_online" : "status_offline", language: language),
                                    dotColor: comp.isOnline ? colors.successDot : colors.dangerDot
                                )
                            }

                            let metaKey: String = {
                                if comp.activeOperations == 1 && comp.runtimes.count == 1 {
                                    return "ops_compute_computer_meta_singular"
                                } else if comp.activeOperations == 1 {
                                    return "ops_compute_computer_meta_task_singular_runtime_plural"
                                } else if comp.runtimes.count == 1 {
                                    return "ops_compute_computer_meta_task_plural_runtime_singular"
                                }
                                return "ops_compute_computer_meta"
                            }()
                            Text(TownL10n.format(metaKey, language: language, Int64(comp.activeOperations), Int64(comp.runtimes.count)))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)

                            if !comp.runtimes.isEmpty {
                                TownFlowLayout(spacing: 6, lineSpacing: 5) {
                                    ForEach(comp.runtimes, id: \.type) { rt in
                                        let ready = rt.status.lowercased() == "ready" || rt.status.lowercased() == "available"
                                        TownBadge(
                                            label: rt.type,
                                            dotColor: ready ? colors.successDot : colors.inkSubtle
                                        )
                                    }
                                }
                            }

                            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                                TownCompactButton(
                                    label: TownL10n.string("ops_compute_permissions_btn", language: language),
                                    leadingIcon: .townShield
                                ) {
                                    Task { await controller.openPermissionsSheet(computerId: comp.computerId) }
                                }
                                TownCompactButton(
                                    label: TownL10n.string("ops_compute_chrome_link_btn", language: language),
                                    leadingIcon: .townGlobe
                                ) {
                                    Task { await controller.openBrowserSheet(computerId: comp.computerId) }
                                }
                                TownCompactButton(
                                    label: TownL10n.string("ops_compute_scan_skills_btn", language: language),
                                    leadingIcon: .townSparkles,
                                    loading: ui.scanBusyComputerId == comp.computerId
                                ) {
                                    Task {
                                        await controller.scanComputerSkills(computerId: comp.computerId) { count in
                                            TownL10n.format("ops_compute_scan_done", language: language, Int64(count))
                                        }
                                    }
                                }
                                TownCompactButton(
                                    label: TownL10n.string("ops_compute_remove_computer_btn", language: language),
                                    destructive: true
                                ) {
                                    controller.requestRemoveComputer(comp)
                                }
                            }
                        }
                        .padding(12)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                .fill(colors.muted)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.5)
                                )
                        )
                    }
                }
            }
        }
    }

    // MARK: - 3. Model Source & BYOK Switcher Card

    private func modelSourceCard(targetId: String, view: ModelSourceViewDTO) -> some View {
        let mode = view.status?.mode.lowercased() ?? "local"
        let subRuntime = OpsModelSourceHelper.effectiveSubscriptionRuntime(
            modelSource: view,
            computers: ui.computers,
            selectedComputerId: targetId,
            savedRuntime: ui.savedSubscriptionRuntime
        )
        let activeModel = OpsMemoryMath.resolveFriendlyModelName(
            view.status?.runtimeModel ?? "",
            localModels: ui.localModels,
            fallback: TownL10n.string("ops_compute_not_configured", language: language)
        )
        let detectedBackend = ui.byokDetectedBackend ?? inferLocalByokBackend(baseUrl: view.status?.byok.baseUrl)

        return TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(TownL10n.string("ops_compute_source_title", language: language))
                        .font(TownTypography.cardTitle)
                        .foregroundStyle(colors.ink)
                    Spacer()
                    if ui.modelSourceBusy {
                        ProgressView().controlSize(.small)
                    }
                }

                Text(TownL10n.format("ops_compute_source_active", language: language, view.status?.runtime ?? "pi", activeModel))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(2)

                if let err = ui.modelSourceError, !err.isEmpty {
                    TownNoticeBanner(message: err, isError: true)
                }

                TownSegmentedPill(
                    options: [
                        ("local", TownL10n.string("ops_compute_source_local", language: language)),
                        ("subscription", TownL10n.string("ops_compute_source_subscription", language: language)),
                        ("byok", TownL10n.string("ops_compute_source_byok", language: language)),
                    ],
                    selectedKey: mode
                ) { nextMode in
                    guard !ui.modelSourceBusy else { return }
                    switch nextMode {
                    case "local":
                        Task {
                            await controller.switchModelSource(
                                computerId: targetId,
                                mode: "local",
                                runtime: "pi",
                                successToast: TownL10n.format("ops_compute_toast_source_updated", language: language, TownL10n.string("ops_compute_source_local", language: language))
                            )
                        }
                    case "subscription":
                        Task {
                            await controller.switchModelSource(
                                computerId: targetId,
                                mode: "subscription",
                                runtime: subRuntime,
                                successToast: TownL10n.format("ops_compute_toast_source_updated", language: language, TownL10n.string("ops_compute_source_subscription", language: language))
                            )
                        }
                    case "byok":
                        controller.openByokSheet(computerId: targetId)
                    default:
                        break
                    }
                }

                if mode == "subscription" {
                    HStack(spacing: 8) {
                        Text(TownL10n.string("ops_compute_harness_label", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        Spacer()
                        TownFilterChip(
                            label: TownL10n.string("ops_compute_harness_claude", language: language),
                            selected: subRuntime == "claude"
                        ) {
                            Task {
                                await controller.switchModelSource(
                                    computerId: targetId,
                                    mode: "subscription",
                                    runtime: "claude",
                                    successToast: TownL10n.format("ops_compute_toast_source_updated", language: language, "Claude")
                                )
                            }
                        }
                        TownFilterChip(
                            label: TownL10n.string("ops_compute_harness_codex", language: language),
                            selected: subRuntime == "codex"
                        ) {
                            Task {
                                await controller.switchModelSource(
                                    computerId: targetId,
                                    mode: "subscription",
                                    runtime: "codex",
                                    successToast: TownL10n.format("ops_compute_toast_source_updated", language: language, "Codex")
                                )
                            }
                        }
                    }
                }

                if mode == "byok" || view.status?.byok.configured == true {
                    HStack(spacing: 8) {
                        if let backend = detectedBackend {
                            TownBadge(
                                label: TownL10n.format("telemetry_byok_backend_badge", language: language, formatByokBackendLabel(backend)),
                                dotColor: TownTelemetryColors(colors: colors).weights
                            )
                        }
                        Spacer()
                        TownCompactButton(
                            label: TownL10n.string("ops_compute_configure_byok", language: language),
                            leadingIcon: .townSettings
                        ) {
                            controller.openByokSheet(computerId: targetId)
                        }
                    }
                }
            }
        }
    }

    // MARK: - 4. Local Models Manager + Hardware Memory Ledger + Inference & Thermal Telemetry

    private func localModelsCard(
        targetId: String,
        view: LocalModelsViewDTO,
        systemTelemetry: SystemTelemetryViewDTO?
    ) -> some View {
        let ledger = MemoryLedgerMapper.build(
            memory: systemTelemetry?.telemetry?.hardware.memory,
            pools: view.pools,
            isUnifiedHint: systemTelemetry?.telemetry?.hardware.architecture.lowercased() == "unified" || view.pools.first?.kind.lowercased() == "unified"
        )
        let inference = systemTelemetry?.telemetry?.inference
        let hardware = systemTelemetry?.telemetry?.hardware
        let loaded = OpsMemoryMath.loadedModels(view)

        return TownCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("ops_models_title", language: language))
                            .font(TownTypography.cardTitle)
                            .foregroundStyle(colors.ink)
                        let compName = view.computer.displayName.isEmpty ? view.computer.computerId : view.computer.displayName
                        Text(TownL10n.format("ops_models_subtitle", language: language, compName, Int64(view.models.count)))
                            .font(TownTypography.meta)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    TownCompactButton(
                        label: TownL10n.string(ui.recheckBusy ? "ops_models_checking" : "ops_models_recheck", language: language),
                        leadingIcon: .townRefresh,
                        loading: ui.recheckBusy,
                        enabled: !ui.recheckBusy
                    ) {
                        Task {
                            await controller.recheckLocalModels(
                                computerId: targetId,
                                doneToast: TownL10n.string("ops_models_recheck_done", language: language)
                            )
                        }
                    }
                }

                // Hardware Chip / Thermal / Power / Live Slots & Throughput Strip (Engineering Mode only)
                if store.layoutPolicy.showHardwareTelemetry {
                    if let hw = hardware, !hw.chipName.isEmpty || (inference?.totalSlots ?? 0) > 0 {
                        liveHardwareAndInferenceStrip(hardware: hw, inference: inference)
                    }

                    // 9-Segment Reconciled Unified Memory / VRAM Ledger
                    if let ledger {
                        HardwareMemoryLedgerSectionView(ledger: ledger)
                    }

                    // oMLX Prefix Cache Strip (for loaded oMLX models)
                    if let omlxModel = inference?.loadedModels.first(where: \.hasOmlxCacheTelemetry) {
                        OmlxCacheStripView(model: omlxModel)
                    }
                }

                TownHairline()

                if view.models.isEmpty {
                    Text(TownL10n.string("ops_models_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSubtle)
                } else {
                    ForEach(Array(view.models.enumerated()), id: \.element.id) { idx, item in
                        localModelRow(targetId: targetId, item: item, pools: view.pools, loaded: loaded)
                        if idx < view.models.count - 1 {
                            TownHairline()
                        }
                    }
                }
            }
        }
    }

    private func liveHardwareAndInferenceStrip(
        hardware: SystemTelemetryHardwareDTO,
        inference: SystemTelemetryInferenceDTO?
    ) -> some View {
        let t = TownTelemetryColors(colors: colors)
        return VStack(alignment: .leading, spacing: 6) {
            TownFlowLayout(spacing: 6, lineSpacing: 5) {
                if !hardware.chipName.isEmpty {
                    TownBadge(label: hardware.chipName, dotColor: t.pinned)
                }
                if let inf = inference, inf.totalSlots > 0 {
                    TownBadge(
                        label: "Slots \(inf.activeSlots)/\(inf.totalSlots)",
                        dotColor: inf.activeSlots > 0 ? colors.infoDot : colors.inkSubtle
                    )
                }
                if let inf = inference, inf.decodeTokS > 0 {
                    TownBadge(
                        label: TelemetryFormat.tokPerSec(Double(inf.decodeTokS)),
                        dotColor: t.kv
                    )
                }
                if let ttft = inference?.ttftP50Ms, ttft > 0 {
                    TownBadge(
                        label: "TTFT \(TelemetryFormat.durationMs(Int64(ttft)))",
                        dotColor: t.weights
                    )
                }
                if let temp = hardware.thermal.socTempC ?? hardware.thermal.gpuTempC, temp > 0 {
                    TownBadge(
                        label: "\(Int(temp.rounded()))°C",
                        dotColor: hardware.thermal.throttling ? colors.dangerDot : colors.successDot
                    )
                }
                if let pkgW = hardware.power.packageW, pkgW > 0 {
                    TownBadge(
                        label: String(format: "%.1fW", locale: Locale(identifier: "en_US_POSIX"), pkgW),
                        dotColor: t.apps
                    )
                }
                if let bw = hardware.bandwidth.effectiveDecodeGbS, bw > 0 {
                    TownBadge(
                        label: String(format: "%.0f GB/s", locale: Locale(identifier: "en_US_POSIX"), bw),
                        dotColor: t.compute
                    )
                }
            }
        }
    }

    private func localModelRow(
        targetId: String,
        item: LocalModelViewDTO,
        pools: [LocalModelPoolDTO],
        loaded: [LocalModelDTO]
    ) -> some View {
        let mod = item.model
        let state = mod.state.lowercased()
        let busyAction = ui.modelBusyActions[mod.id]
        let fit = OpsMemoryMath.assessMemoryFit(model: mod, pools: pools, loaded: loaded)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(mod.displayName)
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)

                    let engineLabel = mod.engineDisplayName ?? mod.engineLabel ?? mod.engine ?? mod.quant
                    Text(TownL10n.format(
                        "ops_models_specs",
                        language: language,
                        engineLabel.isEmpty ? "-" : engineLabel,
                        OpsMemoryMath.formatBytes(mod.downloadBytes),
                        OpsMemoryMath.formatBytes(mod.memoryBytes)
                    ))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                TownBadge(
                    label: localModelStateLabel(state),
                    dotColor: localModelStateDot(state)
                )
            }

            LocalModelSpecChipsView(item: item)

            // Posture degradation / forced load / memory pressure badges
            if mod.hasPostureStepDown || mod.forced == true || mod.memoryPressureWarning != nil {
                TownFlowLayout(spacing: 6, lineSpacing: 5) {
                    if mod.hasPostureStepDown {
                        let ctx = mod.effectivePosture?.contextTokens ?? 0
                        let label = ctx > 0
                            ? TownL10n.format("ops_models_badge_degraded_ctx", language: language, ctx)
                            : TownL10n.string("ops_models_badge_degraded", language: language)
                        TownBadge(label: label, dotColor: colors.warn)
                    }
                    if mod.forced == true {
                        TownBadge(label: TownL10n.string("ops_models_badge_forced", language: language), dotColor: colors.warn)
                    }
                    if mod.memoryPressureWarning != nil {
                        TownBadge(label: TownL10n.string("ops_models_badge_mem_pressure", language: language), dotColor: colors.dangerDot)
                    }
                }
            }

            // Download progress bar
            if state == "downloading", let progress = mod.download {
                let pct = OpsMemoryMath.downloadPercent(progress)
                let frac = OpsMemoryMath.downloadFraction(progress)
                VStack(alignment: .leading, spacing: 4) {
                    Text(TownL10n.format(
                        "ops_models_downloading_pct",
                        language: language,
                        Int64(pct),
                        OpsMemoryMath.formatBytes(progress.doneBytes),
                        OpsMemoryMath.formatBytes(progress.totalBytes)
                    ))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.info)

                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(colors.muted).frame(height: 5)
                            Capsule()
                                .fill(colors.info)
                                .frame(width: max(6, geo.size.width * CGFloat(frac)), height: 5)
                        }
                    }
                    .frame(height: 6)
                }
            } else if state == "loading" {
                Text(TownL10n.string("ops_models_loading_status", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.info)
            }

            if let err = mod.error, !err.displayMessage.isEmpty {
                Text(err.displayMessage)
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.danger)
            } else if state == "idle" && !fit.fitsDirectly {
                let hintKey = fit.fitsAfterMakeRoom ? "ops_models_mem_make_room_hint" : "ops_models_mem_tight_hint"
                Text(TownL10n.format(
                    hintKey,
                    language: language,
                    OpsMemoryMath.formatBytes(mod.memoryBytes),
                    OpsMemoryMath.formatBytes(fit.maxFreeBytes)
                ))
                .font(TownTypography.badge)
                .foregroundStyle(colors.warnText)
            }

            // Action Buttons
            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                switch state {
                case "loaded":
                    TownCompactButton(
                        label: TownL10n.string(busyAction == "unload" ? "ops_models_unloading" : "ops_models_unload", language: language),
                        loading: busyAction == "unload",
                        enabled: busyAction == nil
                    ) {
                        Task {
                            await controller.actOnLocalModel(
                                computerId: targetId,
                                modelId: mod.id,
                                modelName: mod.displayName,
                                action: "unload",
                                acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
                            )
                        }
                    }

                case "idle":
                    if fit.fitsDirectly {
                        TownCompactButton(
                            label: TownL10n.string(busyAction == "load" ? "ops_models_loading" : "ops_models_load", language: language),
                            primary: true,
                            loading: busyAction == "load",
                            enabled: busyAction == nil
                        ) {
                            Task {
                                await controller.actOnLocalModel(
                                    computerId: targetId,
                                    modelId: mod.id,
                                    modelName: mod.displayName,
                                    action: "load",
                                    acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
                                )
                            }
                        }
                    } else if fit.fitsAfterMakeRoom {
                        TownCompactButton(
                            label: TownL10n.string("ops_models_make_room_load", language: language),
                            primary: true,
                            loading: busyAction == "make_room_load",
                            enabled: busyAction == nil
                        ) {
                            controller.openMakeRoomDialog(
                                MakeRoomDialogState(
                                    computerId: targetId,
                                    modelId: mod.id,
                                    modelName: mod.displayName,
                                    unloadIds: fit.makeRoomUnloadIds,
                                    unloadNames: fit.makeRoomUnloadNames,
                                    shortfallBytes: fit.shortfallBytes
                                )
                            )
                        }
                    } else {
                        TownCompactButton(
                            label: TownL10n.string("ops_models_load_anyway", language: language),
                            loading: busyAction == "force_load",
                            enabled: busyAction == nil
                        ) {
                            controller.openForceLoadDialog(
                                ForceLoadDialogState(
                                    computerId: targetId,
                                    modelId: mod.id,
                                    modelName: mod.displayName,
                                    shortfallBytes: fit.shortfallBytes,
                                    pool: mod.pool ?? ""
                                )
                            )
                        }
                    }

                    TownCompactButton(
                        label: TownL10n.string("ops_models_remove", language: language),
                        destructive: true,
                        enabled: busyAction == nil
                    ) {
                        controller.openRemoveModelDialog(
                            RemoveModelDialogState(computerId: targetId, modelId: mod.id, modelName: mod.displayName)
                        )
                    }

                case "downloading":
                    TownCompactButton(
                        label: TownL10n.string(busyAction == "cancel" ? "ops_models_canceling" : "ops_models_cancel_download", language: language),
                        destructive: true,
                        loading: busyAction == "cancel",
                        enabled: busyAction == nil
                    ) {
                        Task {
                            await controller.actOnLocalModel(
                                computerId: targetId,
                                modelId: mod.id,
                                modelName: mod.displayName,
                                action: "cancel",
                                acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
                            )
                        }
                    }

                case "failed":
                    if mod.canForceLoad {
                        TownCompactButton(
                            label: TownL10n.string("ops_models_load_anyway", language: language),
                            primary: true,
                            enabled: busyAction == nil
                        ) {
                            controller.openForceLoadDialog(
                                ForceLoadDialogState(
                                    computerId: targetId,
                                    modelId: mod.id,
                                    modelName: mod.displayName,
                                    shortfallBytes: mod.errorShortfallBytes,
                                    pool: mod.error?.pool ?? ""
                                )
                            )
                        }
                    } else {
                        TownCompactButton(
                            label: TownL10n.string(mod.storage?.filesPresent == true ? "ops_models_retry_load" : "ops_models_retry_download", language: language),
                            primary: true,
                            enabled: busyAction == nil
                        ) {
                            let action = mod.storage?.filesPresent == true ? "load" : "download"
                            Task {
                                await controller.actOnLocalModel(
                                    computerId: targetId,
                                    modelId: mod.id,
                                    modelName: mod.displayName,
                                    action: action,
                                    acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
                                )
                            }
                        }
                    }

                default:
                    if mod.availability.downloadable {
                        TownCompactButton(
                            label: TownL10n.string(busyAction == "download" ? "ops_models_downloading" : "ops_models_download", language: language),
                            primary: true,
                            loading: busyAction == "download",
                            enabled: busyAction == nil
                        ) {
                            Task {
                                await controller.actOnLocalModel(
                                    computerId: targetId,
                                    modelId: mod.id,
                                    modelName: mod.displayName,
                                    action: "download",
                                    acceptedToast: { TownL10n.format("ops_models_toast_accepted", language: language, $0) }
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    private func localModelStateLabel(_ state: String) -> String {
        switch state {
        case "loaded": return TownL10n.string("ops_models_state_loaded", language: language)
        case "loading": return TownL10n.string("ops_models_state_loading", language: language)
        case "downloading": return TownL10n.string("ops_models_state_downloading", language: language)
        case "idle": return TownL10n.string("ops_models_state_idle", language: language)
        case "failed": return TownL10n.string("ops_models_state_failed", language: language)
        default: return TownL10n.string("ops_models_state_absent", language: language)
        }
    }

    private func localModelStateDot(_ state: String) -> Color {
        switch state {
        case "loaded": return colors.successDot
        case "loading", "downloading": return colors.infoDot
        case "failed": return colors.dangerDot
        case "idle": return colors.warn
        default: return colors.inkSubtle
        }
    }
}
