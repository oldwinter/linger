import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - 5. Edge AI & LingerEdgeBridge Loopback Controls

public struct SettingsEdgeAIView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var showBridgeSettings = false
    @State private var bridgeUrlDraft = ""

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: SettingsDepthController { store.settingsDepthController }

    public var body: some View {
        SettingsDepthScaffold(
            title: TownL10n.string("sdepth_edge_title", language: language),
            subtitle: TownL10n.string("sdepth_edge_subtitle", language: language),
            isLoading: ctrl.edgeLoading,
            onBack: { store.popMoreNavigation() },
            onRefresh: { Task { await ctrl.loadEdge() } }
        ) {
            if let err = ctrl.edgeError {
                TownNoticeBanner(message: err, isError: true)
            }

            let edge = ctrl.edgeData ?? SettingsEdgeResponseDTO()

            // Master Enable + Runtime Status Card
            SettingsDepthCard {
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_edge_enable_label", language: language),
                    subtitle: TownL10n.string("sdepth_edge_enable_sub", language: language),
                    isOn: Binding(
                        get: { edge.prefs.enabled },
                        set: { enabled in Task { await ctrl.setEdgeEnabled(enabled) } }
                    ),
                    enabled: !ctrl.busy
                )

                TownHairline()

                HStack {
                    Text(TownL10n.string("sdepth_edge_runtime_title", language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                    Spacer()
                    TownBadge(
                        label: edge.prefs.enabled ? edge.activeBackendLabel : TownL10n.string("sdepth_edge_status_off", language: language),
                        dotColor: edge.prefs.enabled ? colors.successDot : colors.inkSubtle
                    )
                }

                Text(
                    TownL10n.format(
                        "sdepth_edge_telemetry_summary",
                        language: language,
                        Int64(edge.status.telemetry.batteryPercent),
                        Int64(edge.status.telemetry.availableMemoryMb),
                        edge.status.telemetry.thermal
                    )
                )
                .font(TownTypography.badge)
                .monospacedDigit()
                .foregroundStyle(colors.inkMuted)

                // Execution backend picker
                Picker(
                    TownL10n.string("sdepth_edge_backend_label", language: language),
                    selection: Binding(
                        get: { EdgeGuardrailRules.backendTier(edge.prefs.backend) },
                        set: { next in Task { await ctrl.updateEdgePrefs(["backend": .string(next)]) } }
                    )
                ) {
                    Text(TownL10n.string("sdepth_edge_backend_auto", language: language)).tag("auto")
                    Text(TownL10n.string("sdepth_edge_backend_builtin", language: language)).tag("builtin")
                    Text(TownL10n.string("sdepth_edge_backend_bridge", language: language)).tag("bridge")
                }
                .pickerStyle(.segmented)

                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        showBridgeSettings.toggle()
                    }
                } label: {
                    HStack {
                        Text(TownL10n.string(showBridgeSettings ? "sdepth_edge_bridge_hide" : "sdepth_edge_bridge_show", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                        Spacer()
                        TownIcon(showBridgeSettings ? .townChevronUp : .townChevronDown, size: 14, tint: colors.inkMuted)
                    }
                }
                .buttonStyle(.plain)

                if showBridgeSettings {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text(TownL10n.string("ios_w9_ext_edge_title", language: language))
                                .font(TownTypography.meta.weight(.semibold))
                                .foregroundStyle(colors.ink)
                            Spacer()
                            TownBadge(
                                label: store.edgeBridgeController.isRunning
                                    ? TownL10n.format("ios_w9_ext_edge_running", language: language, Int64(store.edgeBridgeController.listeningPort))
                                    : TownL10n.string("ios_w9_ext_edge_stopped", language: language),
                                dotColor: store.edgeBridgeController.isRunning ? colors.successDot : colors.inkSubtle
                            )
                        }
                        HStack(spacing: 8) {
                            TownCompactButton(
                                label: TownL10n.string(store.edgeBridgeController.isRunning ? "ios_w9_ext_edge_stop" : "ios_w9_ext_edge_start", language: language),
                                fillWidth: true
                            ) {
                                Task {
                                    await store.toggleLocalEdgeBridge()
                                    if let url = store.edgeBridgeController.loopbackURLString {
                                        bridgeUrlDraft = url
                                    }
                                }
                            }
                            TownCompactButton(
                                label: TownL10n.string(ctrl.edgeProbing ? "sdepth_edge_probing" : "sdepth_edge_probe_btn", language: language),
                                loading: ctrl.edgeProbing,
                                enabled: !ctrl.edgeProbing && EdgeGuardrailRules.isLoopbackBridgeUrl(bridgeUrlDraft),
                                fillWidth: true
                            ) {
                                Task {
                                    await ctrl.probeEdgeBridge(
                                        url: bridgeUrlDraft.isEmpty ? store.edgeBridgeController.loopbackURLString : bridgeUrlDraft,
                                        language: language
                                    )
                                }
                            }
                        }

                        TownLabeledTextField(
                            label: TownL10n.string("sdepth_edge_bridge_url_label", language: language),
                            placeholder: edge.defaultBridgeUrl,
                            text: $bridgeUrlDraft,
                            keyboardType: .URL
                        )
                        if !EdgeGuardrailRules.isLoopbackBridgeUrl(bridgeUrlDraft) {
                            Text(TownL10n.string("sdepth_edge_bridge_loopback_warn", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.danger)
                        }
                    }
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.muted)
                    )
                }
            }

            // Mini-Model Catalog
            if !edge.status.models.isEmpty {
                SettingsDepthEyebrow(
                    TownL10n.format("sdepth_edge_models_title", language: language, Int64(edge.status.models.count))
                )
                ForEach(edge.status.models) { model in
                    SettingsDepthCard {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(model.displayName.isEmpty ? model.id : model.displayName)
                                    .font(TownTypography.rowTitle.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                Text(
                                    TownL10n.format(
                                        "sdepth_edge_model_meta",
                                        language: language,
                                        model.quant.isEmpty ? model.family : model.quant,
                                        formatDiskByteSize(model.memoryBytes)
                                    )
                                )
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                            }
                            Spacer()
                            TownCompactButton(
                                label: TownL10n.string(model.isLoaded ? "sdepth_edge_unload_btn" : "sdepth_edge_load_btn", language: language),
                                enabled: !ctrl.busy
                            ) {
                                Task {
                                    if model.isLoaded {
                                        await ctrl.unloadEdgeModel(model.id)
                                    } else {
                                        await ctrl.loadEdgeModel(model.id)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Resource Guardrails Card
            SettingsDepthCard {
                Text(TownL10n.string("sdepth_edge_guardrails_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(TownL10n.string("sdepth_edge_guardrails_sub", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                HStack {
                    Text(TownL10n.string("sdepth_edge_memory_label", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    Picker(
                        TownL10n.string("sdepth_edge_memory_label", language: language),
                        selection: Binding(
                            get: { EdgeGuardrailRules.normalizeMaxMemoryMb(edge.prefs.maxMemoryMb) },
                            set: { mb in Task { await ctrl.updateEdgePrefs(["max_memory_mb": .integer(Int64(mb))]) } }
                        )
                    ) {
                        ForEach(EdgeGuardrailRules.memoryPresetsMb, id: \.self) { mb in
                            Text(TownL10n.format("sdepth_edge_mem_mb", language: language, Int64(mb))).tag(mb)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(maxWidth: 210)
                }

                HStack {
                    Text(TownL10n.string("sdepth_edge_battery_label", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    Picker(
                        TownL10n.string("sdepth_edge_battery_label", language: language),
                        selection: Binding(
                            get: { EdgeGuardrailRules.normalizeMinBatteryPercent(edge.prefs.minBatteryPercent) },
                            set: { pct in Task { await ctrl.updateEdgePrefs(["min_battery_percent": .integer(Int64(pct))]) } }
                        )
                    ) {
                        ForEach(EdgeGuardrailRules.batteryPresetsPct, id: \.self) { pct in
                            Text(TownL10n.format("sdepth_edge_bat_pct", language: language, Int64(pct))).tag(pct)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(maxWidth: 190)
                }

                Picker(
                    TownL10n.string("sdepth_edge_thermal_label", language: language),
                    selection: Binding(
                        get: { EdgeGuardrailRules.normalizeThermalGuard(edge.prefs.thermalGuard) },
                        set: { mode in Task { await ctrl.updateEdgePrefs(["thermal_guard": .string(mode)]) } }
                    )
                ) {
                    Text(TownL10n.string("sdepth_edge_thermal_strict", language: language)).tag("strict")
                    Text(TownL10n.string("sdepth_edge_thermal_balanced", language: language)).tag("balanced")
                    Text(TownL10n.string("sdepth_edge_thermal_off", language: language)).tag("off")
                }
                .pickerStyle(.segmented)
            }

            // On-device Scenarios A..E
            SettingsDepthCard {
                Text(TownL10n.string("sdepth_edge_scenarios_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_edge_sc_voice_label", language: language),
                    subtitle: TownL10n.string("sdepth_edge_sc_voice_sub", language: language),
                    isOn: Binding(
                        get: { !edge.prefs.voiceStructureDisabled },
                        set: { on in Task { await ctrl.updateEdgePrefs(["voice_structure_disabled": .bool(!on)]) } }
                    )
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_edge_sc_search_label", language: language),
                    subtitle: TownL10n.string("sdepth_edge_sc_search_sub", language: language),
                    isOn: Binding(
                        get: { !edge.prefs.hybridSearchDisabled },
                        set: { on in Task { await ctrl.updateEdgePrefs(["hybrid_search_disabled": .bool(!on)]) } }
                    )
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_edge_sc_triage_label", language: language),
                    subtitle: TownL10n.string("sdepth_edge_sc_triage_sub", language: language),
                    isOn: Binding(
                        get: { !edge.prefs.decisionTriageDisabled },
                        set: { on in Task { await ctrl.updateEdgePrefs(["decision_triage_disabled": .bool(!on)]) } }
                    )
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_edge_sc_guard_label", language: language),
                    subtitle: TownL10n.string("sdepth_edge_sc_guard_sub", language: language),
                    isOn: Binding(
                        get: { !edge.prefs.draftGuardDisabled },
                        set: { on in Task { await ctrl.updateEdgePrefs(["draft_guard_disabled": .bool(!on)]) } }
                    )
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_edge_sc_assist_label", language: language),
                    subtitle: TownL10n.string("sdepth_edge_sc_assist_sub", language: language),
                    isOn: Binding(
                        get: { !edge.prefs.emergencyAssistDisabled },
                        set: { on in Task { await ctrl.updateEdgePrefs(["emergency_assist_disabled": .bool(!on)]) } }
                    )
                )
            }

            // Offline Emergency Live Streaming (Seam 5 loopback SSE + built-in fallback)
            if edge.prefs.enabled {
                EdgeOfflineStreamSectionView(
                    store: store,
                    assistEnabled: !edge.prefs.emergencyAssistDisabled
                )
            }

            // Local Vector Index Card
            SettingsDepthCard {
                Text(TownL10n.string("sdepth_edge_vectors_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(
                    TownL10n.format(
                        "sdepth_edge_vectors_summary",
                        language: language,
                        edge.cacheStats.embeddings,
                        edge.cacheStats.memoryEntries,
                        edge.cacheStats.wikiNodes
                    )
                )
                .font(TownTypography.badge)
                .monospacedDigit()
                .foregroundStyle(colors.inkMuted)

                TownSecondaryButton(
                    label: TownL10n.string(ctrl.edgeReindexing ? "sdepth_edge_reindexing" : "sdepth_edge_reindex_btn", language: language),
                    leadingIcon: .townRefresh,
                    enabled: !ctrl.edgeReindexing
                ) {
                    Task { await ctrl.reindexEdgeCache(language: language) }
                }
            }
        }
        .task {
            await ctrl.loadEdge()
            if bridgeUrlDraft.isEmpty {
                bridgeUrlDraft = ctrl.edgeData?.prefs.bridgeUrl.isEmpty == false
                    ? (ctrl.edgeData?.prefs.bridgeUrl ?? "")
                    : (store.edgeBridgeController.loopbackURLString ?? ctrl.edgeData?.defaultBridgeUrl ?? "http://127.0.0.1:11435")
            }
        }
    }
}

// MARK: - 6. Privacy Router (RAM-Only Airlock Policy, Savings Cockpit & Decisions)

public struct SettingsPrivacyRouterView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var confirmDisableAirlock = false
    @State private var confirmAbortDecision: PendingAirlockDecisionDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: SettingsDepthController { store.settingsDepthController }

    public var body: some View {
        SettingsDepthScaffold(
            title: TownL10n.string("sdepth_privacy_title", language: language),
            subtitle: TownL10n.string("sdepth_privacy_subtitle", language: language),
            isLoading: ctrl.privacyLoading,
            onBack: { store.popMoreNavigation() },
            onRefresh: { Task { await ctrl.loadPrivacyOverview(computerId: ctrl.privacyData?.computerId) } }
        ) {
            if let err = ctrl.privacyError {
                TownNoticeBanner(message: err, isError: true)
            }

            if let data = ctrl.privacyData, let overview = data.overview {
                // Computer switcher when multiple computers exist
                if data.computers.count > 1 {
                    SettingsDepthCard {
                        Text(TownL10n.string("sdepth_privacy_computer_label", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(data.computers) { comp in
                                    let selected = comp.computerId == data.computerId
                                    Button {
                                        Task { await ctrl.loadPrivacyOverview(computerId: comp.computerId) }
                                    } label: {
                                        TownBadge(
                                            label: comp.displayName.isEmpty ? comp.computerId : comp.displayName,
                                            dotColor: selected ? colors.successDot : colors.inkSubtle
                                        )
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }

                // Airlock Policy Mode Card
                SettingsDepthCard {
                    Text(TownL10n.string("sdepth_privacy_policy_title", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Text(TownL10n.string("sdepth_privacy_policy_sub", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)

                    Picker(
                        TownL10n.string("sdepth_privacy_policy_title", language: language),
                        selection: Binding(
                            get: { overview.policy.mode },
                            set: { nextMode in
                                if nextMode == PrivacyPolicyMode.off && overview.policy.mode != PrivacyPolicyMode.off {
                                    confirmDisableAirlock = true
                                } else {
                                    Task {
                                        await ctrl.updatePrivacyPolicy(
                                            computerId: data.computerId,
                                            mode: nextMode,
                                            localClassifierEnabled: overview.policy.localClassifierEnabled,
                                            language: language
                                        )
                                    }
                                }
                            }
                        )
                    ) {
                        Text(TownL10n.string("sdepth_privacy_mode_standard", language: language)).tag(PrivacyPolicyMode.standard)
                        Text(TownL10n.string("sdepth_privacy_mode_strict", language: language)).tag(PrivacyPolicyMode.strict)
                        Text(TownL10n.string("sdepth_privacy_mode_permissive", language: language)).tag(PrivacyPolicyMode.permissive)
                        Text(TownL10n.string("sdepth_privacy_mode_off", language: language)).tag(PrivacyPolicyMode.off)
                    }
                    .pickerStyle(.segmented)

                    SettingsDepthToggleRow(
                        title: TownL10n.string("sdepth_privacy_classifier_label", language: language),
                        subtitle: TownL10n.string("sdepth_privacy_classifier_sub", language: language),
                        isOn: Binding(
                            get: { overview.policy.localClassifierEnabled },
                            set: { enabled in
                                Task {
                                    await ctrl.updatePrivacyPolicy(
                                        computerId: data.computerId,
                                        mode: overview.policy.mode,
                                        localClassifierEnabled: enabled,
                                        language: language
                                    )
                                }
                            }
                        ),
                        enabled: !ctrl.busy
                    )

                    if data.glossaryCount > 0 {
                        Text(TownL10n.format("sdepth_privacy_glossary_note", language: language, Int64(data.glossaryCount)))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Text(TownL10n.string("sdepth_privacy_desktop_only_hint", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkSubtle)
                }

                // Savings Cockpit Card
                SettingsDepthCard {
                    HStack {
                        Text(TownL10n.string("sdepth_privacy_savings_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Spacer()
                        if !overview.savings.monthKey.isEmpty {
                            TownBadge(label: overview.savings.monthKey)
                        }
                    }

                    HStack(spacing: 8) {
                        savingsMetricTile(
                            label: TownL10n.string("sdepth_privacy_stat_saved", language: language),
                            value: PrivacySavingsFormat.formatUsd(overview.savings.monthSavedUsd)
                        )
                        savingsMetricTile(
                            label: TownL10n.string("sdepth_privacy_stat_offload", language: language),
                            value: String(format: "%.0f%%", PrivacySavingsFormat.clampOffloadRatioPct(overview.savings.localOffloadRatioPct))
                        )
                        savingsMetricTile(
                            label: TownL10n.string("sdepth_privacy_stat_tokens", language: language),
                            value: PrivacySavingsFormat.formatCompactTokens(overview.savings.totalSavedTokens)
                        )
                    }

                    HStack {
                        Text(
                            TownL10n.format(
                                "sdepth_privacy_calls_summary",
                                language: language,
                                Int64(overview.savings.totalLocalCalls),
                                Int64(overview.savings.totalCloudCalls)
                            )
                        )
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                        Spacer()
                        Text(
                            TownL10n.format(
                                "sdepth_privacy_cloud_spent",
                                language: language,
                                PrivacySavingsFormat.formatUsd(overview.savings.monthCloudSpentUsd)
                            )
                        )
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                    }
                }

                // Pending Airlock Decisions
                if !overview.pendingDecisions.isEmpty {
                    SettingsDepthEyebrow(TownL10n.string("sdepth_privacy_pending_title", language: language))
                    ForEach(overview.pendingDecisions) { dec in
                        SettingsDepthCard {
                            HStack {
                                TownBadge(label: TownL10n.string("sdepth_privacy_pending_badge", language: language), dotColor: colors.warn)
                                Spacer()
                                Text(dec.endpoint)
                                    .font(TownTypography.code)
                                    .foregroundStyle(colors.inkMuted)
                                    .lineLimit(1)
                            }
                            Text(dec.reason)
                                .font(TownTypography.body)
                                .foregroundStyle(colors.ink)

                            HStack(spacing: 8) {
                                TownCompactButton(
                                    label: TownL10n.string("sdepth_privacy_choice_pseudonymize", language: language),
                                    enabled: !ctrl.busy,
                                    fillWidth: true
                                ) {
                                    Task {
                                        await ctrl.submitPrivacyDecision(
                                            computerId: data.computerId,
                                            decisionId: dec.decisionId,
                                            choice: PrivacyDecisionChoice.pseudonymize,
                                            language: language
                                        )
                                    }
                                }
                                TownCompactButton(
                                    label: TownL10n.string("sdepth_privacy_choice_local", language: language),
                                    enabled: !ctrl.busy,
                                    fillWidth: true
                                ) {
                                    Task {
                                        await ctrl.submitPrivacyDecision(
                                            computerId: data.computerId,
                                            decisionId: dec.decisionId,
                                            choice: PrivacyDecisionChoice.fallbackLocal,
                                            language: language
                                        )
                                    }
                                }
                                TownCompactButton(
                                    label: TownL10n.string("sdepth_privacy_choice_abort", language: language),
                                    destructive: true,
                                    enabled: !ctrl.busy
                                ) {
                                    confirmAbortDecision = dec
                                }
                            }
                        }
                    }
                }

                // Session Audit Summary
                SettingsDepthCard {
                    Text(TownL10n.string("sdepth_privacy_audit_title", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    HStack(spacing: 8) {
                        savingsMetricTile(
                            label: TownL10n.string("sdepth_privacy_audit_masked", language: language),
                            value: "\(overview.sessionAudit.totalMasked)"
                        )
                        savingsMetricTile(
                            label: TownL10n.string("sdepth_privacy_audit_rehydrated", language: language),
                            value: "\(overview.sessionAudit.totalRehydrated)"
                        )
                        savingsMetricTile(
                            label: TownL10n.string("sdepth_privacy_audit_blocked", language: language),
                            value: "\(overview.sessionAudit.blockedCount)"
                        )
                    }
                    Text(TownL10n.string("sdepth_privacy_ram_only_footnote", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkSubtle)
                }
            } else if !ctrl.privacyLoading {
                SettingsDepthCard {
                    Text(TownL10n.string("sdepth_privacy_empty_body", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                    TownPrimaryButton(
                        label: TownL10n.string("sdepth_privacy_load_btn", language: language)
                    ) {
                        Task { await ctrl.loadPrivacyOverview() }
                    }
                }
            }
        }
        .task {
            await ctrl.loadPrivacyOverview()
        }
        .sheet(isPresented: $confirmDisableAirlock) {
            TownConfirmSheet(
                title: TownL10n.string("sdepth_privacy_disable_title", language: language),
                bodyText: TownL10n.string("sdepth_privacy_disable_body", language: language),
                confirmLabel: TownL10n.string("sdepth_privacy_disable_confirm", language: language),
                destructive: true,
                loading: ctrl.busy,
                onCancel: { confirmDisableAirlock = false },
                onConfirm: {
                    confirmDisableAirlock = false
                    if let data = ctrl.privacyData, let overview = data.overview {
                        Task {
                            await ctrl.updatePrivacyPolicy(
                                computerId: data.computerId,
                                mode: PrivacyPolicyMode.off,
                                localClassifierEnabled: overview.policy.localClassifierEnabled,
                                language: language
                            )
                        }
                    }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $confirmAbortDecision) { dec in
            TownConfirmSheet(
                title: TownL10n.string("sdepth_privacy_abort_title", language: language),
                bodyText: TownL10n.string("sdepth_privacy_abort_body", language: language),
                confirmLabel: TownL10n.string("sdepth_privacy_abort_confirm", language: language),
                destructive: true,
                loading: ctrl.busy,
                onCancel: { confirmAbortDecision = nil },
                onConfirm: {
                    let cid = ctrl.privacyData?.computerId ?? ""
                    confirmAbortDecision = nil
                    Task {
                        await ctrl.submitPrivacyDecision(
                            computerId: cid,
                            decisionId: dec.decisionId,
                            choice: PrivacyDecisionChoice.abort,
                            language: language
                        )
                    }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    private func savingsMetricTile(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
                .lineLimit(1)
            Text(value)
                .font(TownTypography.rowTitle.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(colors.ink)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                .fill(colors.muted)
        )
    }
}
