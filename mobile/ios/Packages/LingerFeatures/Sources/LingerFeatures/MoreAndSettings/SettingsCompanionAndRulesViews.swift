import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - 1. Companion Status & Network Transparency

public struct SettingsCompanionStatusView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: SettingsDepthController { store.settingsDepthController }

    public var body: some View {
        SettingsDepthScaffold(
            title: TownL10n.string("companion_status_title", language: language),
            subtitle: TownL10n.string("companion_status_subtitle", language: language),
            isLoading: ctrl.companionLoading,
            onBack: { store.popMoreNavigation() },
            onRefresh: { Task { await ctrl.loadCompanionStatus() } }
        ) {
            if let err = ctrl.companionError {
                TownNoticeBanner(message: err, isError: true)
            }

            // Network Activity & Offline / Airplane Mode Preview Card
            SettingsDepthCard {
                SettingsDepthToggleRow(
                    title: TownL10n.string("ios_w9_settings_network_airplane_label", language: language),
                    subtitle: TownL10n.string("ios_w9_settings_network_airplane_hint", language: language),
                    isOn: Binding(
                        get: { store.offlinePreviewEnabled },
                        set: { next in store.setOfflinePreview(next) }
                    )
                )
            }

            let status = ctrl.companionStatus
            let route = store.activeRouteBadge

            // Relay & Route Diagnostics Card
            SettingsDepthCard {
                HStack {
                    Text(TownL10n.string("companion_status_route_card_title", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer()
                    if route.tier != .unknown {
                        TransparentRouteBadge(route: route, onDarkChrome: false, compact: true)
                    }
                }

                SettingsDepthKeyValueRow(
                    label: TownL10n.string("companion_status_active_route_label", language: language),
                    value: routeTierLabel(status?.routeDiagnostics.activeTier ?? store.core.activeRouteTier ?? "")
                )
                SettingsDepthKeyValueRow(
                    label: TownL10n.string("companion_status_rtt_label", language: language),
                    value: route.rttMs > 0
                        ? "\(route.rttMs) ms"
                        : TownL10n.string("companion_status_rtt_unavailable", language: language)
                )
                SettingsDepthKeyValueRow(
                    label: TownL10n.string("companion_status_e2ee_label", language: language),
                    value: TownL10n.string(
                        (status?.routeDiagnostics.e2eEncrypted ?? true) ? "companion_status_e2ee_yes" : "companion_status_e2ee_no",
                        language: language
                    )
                )
                if let diag = status?.routeDiagnostics {
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_counters_label", language: language),
                        value: TownL10n.format(
                            "companion_status_counters_value",
                            language: language,
                            Int64(diag.upgradeCount),
                            Int64(diag.downgradeCount)
                        )
                    )
                    if !diag.relayHost.isEmpty {
                        SettingsDepthKeyValueRow(
                            label: TownL10n.string("companion_status_relay_host_label", language: language),
                            value: diag.relayHost,
                            monospaced: true
                        )
                    }
                }

                if route.canTryLanUpgrade && store.effectiveOnline {
                    TownSecondaryButton(
                        label: TownL10n.string("route_try_lan_upgrade", language: language),
                        leadingIcon: .townRefresh,
                        enabled: !store.isBusy
                    ) {
                        Task {
                            await store.tryLanUpgrade()
                            await ctrl.loadCompanionStatus()
                        }
                    }
                }
            }

            // Companion Plan & Sync Read-Only Summary
            if let comp = status?.companion, comp.available {
                SettingsDepthCard {
                    HStack {
                        Text(TownL10n.string("companion_status_plan_card_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Spacer()
                        if comp.airGapped {
                            TownBadge(label: TownL10n.string("companion_status_air_gapped_badge", language: language), dotColor: colors.warn)
                        } else {
                            TownBadge(label: entitlementStateLabel(comp.entitlementState), dotColor: colors.successDot)
                        }
                    }

                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_plan_label", language: language),
                        value: planLabel(comp.plan)
                    )
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_mode_label", language: language),
                        value: deployModeLabel(comp.mode)
                    )
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_vault_label", language: language),
                        value: TownL10n.string(
                            comp.vaultUnlocked ? "companion_status_vault_unlocked" : "companion_status_vault_locked",
                            language: language
                        )
                    )
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_static_key_label", language: language),
                        value: TownL10n.string(
                            comp.hostRelayKeyPinned ? "companion_status_pinned_yes" : "companion_status_pinned_no",
                            language: language
                        )
                    )
                    if comp.hostRelaySpkiPinCount > 0 {
                        SettingsDepthKeyValueRow(
                            label: TownL10n.string("companion_status_spki_pin_label", language: language),
                            value: TownL10n.format("companion_status_pinned_count", language: language, Int64(comp.hostRelaySpkiPinCount))
                        )
                    }
                    Text(TownL10n.string("companion_status_local_free_note", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }

                SettingsDepthCard {
                    Text(TownL10n.string("companion_status_sync_card_title", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)

                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_sync_state_label", language: language),
                        value: TownL10n.string(
                            comp.syncEnabled ? "companion_status_sync_enabled" : "companion_status_sync_paused",
                            language: language
                        )
                    )
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_last_synced_label", language: language),
                        value: comp.lastSyncedAt?.isEmpty == false
                            ? comp.lastSyncedAt!
                            : TownL10n.string("companion_status_never_synced", language: language)
                    )
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_cloud_snapshots_label", language: language),
                        value: TownL10n.format(
                            "companion_status_snapshots_detail",
                            language: language,
                            Int64(comp.cloudSnapshotCount),
                            Int64(comp.totalSnapshotCount)
                        )
                    )
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_conflicts_label", language: language),
                        value: "\(comp.openConflictCount)"
                    )
                    SettingsDepthKeyValueRow(
                        label: TownL10n.string("companion_status_gardens_label", language: language),
                        value: "\(comp.gardenCount)"
                    )
                    if comp.quotas.snapshotRetentionDays > 0 {
                        SettingsDepthKeyValueRow(
                            label: TownL10n.string("companion_status_retention_label", language: language),
                            value: TownL10n.format("companion_status_retention_days", language: language, Int64(comp.quotas.snapshotRetentionDays))
                        )
                    }
                    Text(TownL10n.string("companion_status_readonly_note", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }
            } else if !ctrl.companionLoading {
                TownNoticeBanner(
                    message: TownL10n.string(
                        store.core.isConnected || store.core.demoMode
                            ? "companion_status_unavailable_notice"
                            : "companion_status_disconnected_notice",
                        language: language
                    ),
                    isWarning: true
                )
            }
        }
        .task {
            await ctrl.loadCompanionStatus()
        }
    }

    private func routeTierLabel(_ tier: String) -> String {
        switch tier.lowercased() {
        case "lan": return TownL10n.string("route_tier_lan", language: language)
        case "tailscale": return TownL10n.string("route_tier_tailscale", language: language)
        case "relay": return TownL10n.string("route_tier_relay", language: language)
        default: return TownL10n.string("sdepth_common_unknown", language: language)
        }
    }

    private func planLabel(_ plan: String) -> String {
        switch plan.lowercased() {
        case "pro": return TownL10n.string("companion_status_plan_pro", language: language)
        case "sync": return TownL10n.string("companion_status_plan_sync", language: language)
        case "self_hosted": return TownL10n.string("companion_status_plan_self_hosted", language: language)
        default: return TownL10n.string("companion_status_plan_free", language: language)
        }
    }

    private func deployModeLabel(_ mode: String) -> String {
        switch mode.lowercased() {
        case "official": return TownL10n.string("companion_status_mode_official", language: language)
        case "self_hosted": return TownL10n.string("companion_status_mode_self_hosted", language: language)
        default: return TownL10n.string("companion_status_mode_local_only", language: language)
        }
    }

    private func entitlementStateLabel(_ state: String) -> String {
        switch state.lowercased() {
        case "active": return TownL10n.string("companion_status_state_active", language: language)
        case "grace": return TownL10n.string("companion_status_state_grace", language: language)
        case "expired": return TownL10n.string("companion_status_state_expired", language: language)
        case "self_hosted": return TownL10n.string("companion_status_state_self_hosted", language: language)
        default: return TownL10n.string("companion_status_state_free", language: language)
        }
    }
}

// MARK: - 2. Proactive Rules (My Rules: Shadow Review + Active Rules)

public struct SettingsRulesView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var filterText = ""
    @State private var editingRule: ProactiveRuleDTO?
    @State private var editDraftText = ""
    @State private var mandateRule: ProactiveRuleDTO?
    @State private var deleteTargetRule: ProactiveRuleDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: SettingsDepthController { store.settingsDepthController }

    public var body: some View {
        let partitioned = partitionProactiveRules(
            rules: ctrl.rules,
            divergences: ctrl.divergences,
            filterQuery: filterText
        )

        SettingsDepthScaffold(
            title: TownL10n.string("sdepth_rules_title", language: language),
            subtitle: ctrl.rulesVersion > 0
                ? TownL10n.format("sdepth_rules_version_meta", language: language, Int64(ctrl.rulesVersion))
                : TownL10n.string("sdepth_more_rules_sub", language: language),
            isLoading: ctrl.rulesLoading,
            onBack: { store.popMoreNavigation() },
            onRefresh: { Task { await ctrl.loadRules() } }
        ) {
            if let err = ctrl.rulesError {
                TownNoticeBanner(message: err, isError: true)
            }

            TownLabeledTextField(
                placeholder: TownL10n.string("graphite_find_settings", language: language),
                text: $filterText,
                leadingIcon: .townSearch
            )

            // Shadow Review section
            if !partitioned.shadow.isEmpty {
                SettingsDepthEyebrow(
                    TownL10n.format("sdepth_rules_shadow_title", language: language, Int64(partitioned.shadow.count))
                )
                Text(TownL10n.string("sdepth_rules_shadow_sub", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                ForEach(partitioned.shadow) { rule in
                    shadowRuleCard(rule, divergences: partitioned.divergencesByRuleId[rule.id] ?? [])
                }
            }

            // Active Rules section
            SettingsDepthEyebrow(
                TownL10n.format("sdepth_rules_active_title", language: language, Int64(partitioned.active.count))
            )
            Text(TownL10n.string("sdepth_rules_active_sub", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

            if partitioned.active.isEmpty && !ctrl.rulesLoading {
                SettingsDepthCard {
                    Text(TownL10n.string("sdepth_rules_active_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
            } else {
                ForEach(partitioned.active) { rule in
                    activeRuleCard(rule)
                }
            }
        }
        .task {
            if !ctrl.rulesLoaded {
                await ctrl.loadRules()
            }
        }
        .sheet(item: $editingRule) { rule in
            NavigationStack {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("sdepth_rules_text_label", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                    TextEditor(text: $editDraftText)
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                        .scrollContentBackground(.hidden)
                        .padding(10)
                        .frame(minHeight: 120)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.muted)
                        )
                    TownPrimaryButton(
                        label: TownL10n.string("sdepth_rules_save_btn", language: language),
                        enabled: !ctrl.busy && !editDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        let text = editDraftText
                        editingRule = nil
                        Task { await ctrl.editRule(rule.id, text: text, language: language) }
                    }
                    Spacer()
                }
                .padding(16)
                .background(colors.surface)
                .navigationTitle(TownL10n.string("sdepth_rules_edit_title", language: language))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(TownL10n.string("common_cancel", language: language)) { editingRule = nil }
                    }
                }
            }
            .presentationDetents([.medium])
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $mandateRule) { rule in
            NavigationStack {
                VStack(spacing: 8) {
                    ForEach(RuleMandate.all, id: \.self) { m in
                        TownSheetActionRow(
                            icon: rule.mandate == m ? .townCheck : .townWork,
                            label: mandateLabel(m),
                            showChevron: false,
                            selected: rule.mandate == m
                        ) {
                            mandateRule = nil
                            Task { await ctrl.setRuleMandate(rule.id, mandate: m, language: language) }
                        }
                    }
                    Spacer()
                }
                .padding(16)
                .background(colors.surface)
                .navigationTitle(TownL10n.string("sdepth_rules_mandate_sheet_title", language: language))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(TownL10n.string("common_done", language: language)) { mandateRule = nil }
                    }
                }
            }
            .presentationDetents([.medium])
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $deleteTargetRule) { rule in
            TownConfirmSheet(
                title: TownL10n.string(rule.isShadow ? "sdepth_rules_dismiss_title" : "sdepth_rules_delete_title", language: language),
                bodyText: rule.isShadow
                    ? TownL10n.format("sdepth_rules_dismiss_body", language: language, rule.text)
                    : rule.text,
                confirmLabel: TownL10n.string(rule.isShadow ? "sdepth_rules_dismiss_confirm" : "sdepth_rules_delete_btn", language: language),
                destructive: true,
                loading: ctrl.busy,
                onCancel: { deleteTargetRule = nil },
                onConfirm: {
                    let id = rule.id
                    deleteTargetRule = nil
                    Task { await ctrl.deleteRule(id, language: language) }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    private func shadowRuleCard(_ rule: ProactiveRuleDTO, divergences: [ProactiveShadowDivergenceDTO]) -> some View {
        SettingsDepthCard {
            HStack(spacing: 6) {
                TownBadge(label: TownL10n.string("sdepth_rules_review_badge", language: language), dotColor: colors.warn)
                Text(TownL10n.format("sdepth_rules_source_prefix", language: language, sourceLabel(rule.source)))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
            }
            Text(rule.text)
                .font(TownTypography.body)
                .foregroundStyle(colors.ink)

            if !divergences.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(divergences.prefix(3)) { d in
                        Text(TownL10n.format("sdepth_rules_divergence", language: language, d.matter, d.takenAction, d.shadowAction))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkSecondary)
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .fill(colors.muted)
                            )
                    }
                }
            }

            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("sdepth_rules_promote", language: language),
                    enabled: !ctrl.busy,
                    fillWidth: true
                ) {
                    Task { await ctrl.promoteRule(rule.id, language: language) }
                }
                TownCompactButton(
                    label: TownL10n.string("sdepth_rules_dismiss", language: language),
                    destructive: true,
                    enabled: !ctrl.busy,
                    fillWidth: true
                ) {
                    deleteTargetRule = rule
                }
            }
        }
    }

    private func activeRuleCard(_ rule: ProactiveRuleDTO) -> some View {
        SettingsDepthCard {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        if rule.pinned {
                            TownBadge(label: TownL10n.string("sdepth_rules_pinned", language: language), dotColor: colors.voiceAction)
                        }
                        Text(TownL10n.format("sdepth_rules_mandate_prefix", language: language, mandateLabel(rule.mandate)))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Text(rule.text)
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                    Text(TownL10n.format("sdepth_rules_source_prefix", language: language, sourceLabel(rule.source)))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkSubtle)
                }
                Spacer(minLength: 4)
                Menu {
                    Button {
                        Task { await ctrl.pinRule(rule.id, pinned: !rule.pinned, language: language) }
                    } label: {
                        Text(TownL10n.string(rule.pinned ? "sdepth_rules_unpin" : "sdepth_rules_pin", language: language))
                    }
                    Button {
                        editDraftText = rule.text
                        editingRule = rule
                    } label: {
                        Text(TownL10n.string("sdepth_common_edit", language: language))
                    }
                    Button {
                        mandateRule = rule
                    } label: {
                        Text(TownL10n.string("sdepth_rules_mandate_action", language: language))
                    }
                    Button(role: .destructive) {
                        deleteTargetRule = rule
                    } label: {
                        Text(TownL10n.string("sdepth_common_delete", language: language))
                    }
                } label: {
                    TownIcon(.townMore, size: 18, tint: colors.inkSecondary)
                        .frame(width: 36, height: 36)
                }
                .accessibilityLabel(TownL10n.string("sdepth_rules_more_a11y", language: language))
            }
        }
    }

    private func mandateLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case RuleMandate.create: return TownL10n.string("sdepth_rules_mandate_create", language: language)
        case RuleMandate.createAndDelegate: return TownL10n.string("sdepth_rules_mandate_delegate", language: language)
        default: return TownL10n.string("sdepth_rules_mandate_none", language: language)
        }
    }

    private func sourceLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "learned": return TownL10n.string("sdepth_rules_source_learned", language: language)
        case "shadow": return TownL10n.string("sdepth_rules_source_shadow", language: language)
        case "system": return TownL10n.string("sdepth_rules_source_system", language: language)
        default: return TownL10n.string("sdepth_rules_source_user", language: language)
        }
    }
}
