import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - 3. Account Profile, Personal Markdown & Insights

public struct SettingsProfileView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var nameDraft = ""
    @State private var bioDraft = ""
    @State private var orgDraft = ""
    @State private var markdownDraft = ""
    @State private var pruneTarget: PersonalInsightDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: SettingsDepthController { store.settingsDepthController }

    public var body: some View {
        SettingsDepthScaffold(
            title: TownL10n.string("sdepth_profile_title", language: language),
            subtitle: TownL10n.string("sdepth_more_profile_sub", language: language),
            isLoading: ctrl.profileLoading,
            onBack: { store.popMoreNavigation() },
            onRefresh: {
                Task {
                    await ctrl.loadProfile()
                    syncDraftsFromState()
                }
            }
        ) {
            if let err = ctrl.profileError {
                TownNoticeBanner(message: err, isError: true)
            }

            // Account Profile
            SettingsDepthCard {
                Text(TownL10n.string("sdepth_profile_account_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(TownL10n.string("sdepth_profile_account_sub", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                TownLabeledTextField(
                    label: TownL10n.string("sdepth_profile_display_name", language: language),
                    placeholder: TownL10n.string("sdepth_profile_display_name_ph", language: language),
                    text: $nameDraft,
                    autocapitalization: .words
                )
                TownLabeledTextField(
                    label: TownL10n.string("sdepth_profile_org", language: language),
                    placeholder: TownL10n.string("sdepth_profile_org_ph", language: language),
                    text: $orgDraft,
                    autocapitalization: .words
                )
                TownLabeledTextField(
                    label: TownL10n.string("sdepth_profile_bio", language: language),
                    placeholder: TownL10n.string("sdepth_profile_bio_ph", language: language),
                    text: $bioDraft,
                    autocapitalization: .sentences
                )
                TownPrimaryButton(
                    label: TownL10n.string("sdepth_profile_save_account", language: language),
                    loading: ctrl.busy,
                    enabled: !ctrl.busy
                ) {
                    Task {
                        _ = await ctrl.saveAccountProfile(
                            name: nameDraft,
                            bio: bioDraft,
                            organization: orgDraft,
                            language: language
                        )
                    }
                }
            }

            // Personal Profile Markdown
            SettingsDepthCard {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("sdepth_profile_personal_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("sdepth_profile_personal_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    if let historyCount = ctrl.personalProfile?.history.count, historyCount > 0 {
                        TownBadge(
                            label: TownL10n.format("sdepth_profile_prev_revisions", language: language, Int64(historyCount))
                        )
                    }
                }

                Text(TownL10n.string("sdepth_profile_markdown_label", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                TextEditor(text: $markdownDraft)
                    .font(TownTypography.code)
                    .foregroundStyle(colors.ink)
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .frame(minHeight: 140)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.muted)
                    )

                TownPrimaryButton(
                    label: TownL10n.string("sdepth_profile_publish_revision", language: language),
                    loading: ctrl.busy,
                    enabled: !ctrl.busy && !markdownDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    Task {
                        _ = await ctrl.savePersonalProfile(markdown: markdownDraft, language: language)
                    }
                }
            }

            // Personal Insights
            SettingsDepthEyebrow(
                TownL10n.format("sdepth_profile_insights_title", language: language, Int64(ctrl.insights.count))
            )
            Text(TownL10n.string("sdepth_profile_insights_sub", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

            if ctrl.insights.isEmpty {
                SettingsDepthCard {
                    Text(TownL10n.string("sdepth_profile_insights_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
            } else {
                ForEach(ctrl.insights) { insight in
                    SettingsDepthCard {
                        HStack(alignment: .top, spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                TownBadge(
                                    label: insight.dimension.isEmpty
                                        ? TownL10n.string("sdepth_profile_insight_general", language: language)
                                        : insight.dimension
                                )
                                Text(insight.statement)
                                    .font(TownTypography.body)
                                    .foregroundStyle(colors.ink)
                            }
                            Spacer(minLength: 4)
                            TownCompactButton(
                                label: TownL10n.string("sdepth_profile_prune", language: language),
                                destructive: true,
                                enabled: !ctrl.busy
                            ) {
                                pruneTarget = insight
                            }
                        }
                    }
                }
            }
        }
        .task {
            if !ctrl.profileLoaded {
                await ctrl.loadProfile()
            }
            syncDraftsFromState()
        }
        .sheet(item: $pruneTarget) { target in
            TownConfirmSheet(
                title: TownL10n.string("sdepth_profile_prune_title", language: language),
                bodyText: target.statement,
                confirmLabel: TownL10n.string("sdepth_profile_prune_confirm", language: language),
                destructive: true,
                loading: ctrl.busy,
                onCancel: { pruneTarget = nil },
                onConfirm: {
                    let id = target.id
                    pruneTarget = nil
                    Task { await ctrl.deleteInsight(id, language: language) }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    private func syncDraftsFromState() {
        if let acc = ctrl.accountProfile {
            nameDraft = acc.name
            bioDraft = acc.bio
            orgDraft = acc.organization
        }
        if let md = ctrl.personalProfile?.current?.markdown {
            markdownDraft = md
        }
    }
}

// MARK: - 4. Integrations, Agent Grants, Web Search Keys & Voice Keys

public struct SettingsIntegrationsView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var grantsConnection: ExternalConnectionDTO?
    @State private var disconnectTarget: ExternalConnectionDTO?
    @State private var searchKeyTarget: WebSearchBackendDTO?
    @State private var searchKeyDraft = ""
    @State private var removeKeyTarget: WebSearchBackendDTO?
    @State private var sonioxKeyDraft = ""
    @State private var xaiKeyDraft = ""

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: SettingsDepthController { store.settingsDepthController }

    public var body: some View {
        SettingsDepthScaffold(
            title: TownL10n.string("sdepth_integ_title", language: language),
            subtitle: TownL10n.string("sdepth_more_integ_sub", language: language),
            isLoading: ctrl.integrationsLoading,
            onBack: { store.popMoreNavigation() },
            onRefresh: { Task { await ctrl.loadIntegrations() } }
        ) {
            if let err = ctrl.integrationsError {
                TownNoticeBanner(message: err, isError: true)
            }

            // Connected External Apps
            if !ctrl.connections.isEmpty {
                SettingsDepthEyebrow(TownL10n.string("sdepth_integ_title", language: language))
                ForEach(ctrl.connections) { conn in
                    connectionCard(conn)
                }
            }

            // Web Search Backends
            SettingsDepthEyebrow(TownL10n.string("sdepth_integ_search_title", language: language))
            if ctrl.webSearch.backends.isEmpty {
                SettingsDepthCard {
                    Text(TownL10n.string("sdepth_integ_search_empty", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
            } else {
                Text(
                    TownL10n.format(
                        "sdepth_integ_search_sub",
                        language: language,
                        ctrl.webSearch.defaultSearch.isEmpty
                            ? TownL10n.string("sdepth_common_none", language: language)
                            : ctrl.webSearch.defaultSearch
                    )
                )
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

                ForEach(ctrl.webSearch.backends) { backend in
                    webSearchBackendCard(backend)
                }
            }

            // Voice Media & Provider Keys (Soniox STT + xAI Realtime)
            SettingsDepthEyebrow(TownL10n.string("sdepth_integ_voice_title", language: language))
            voiceKeysCard
        }
        .task {
            if !ctrl.integrationsLoaded {
                await ctrl.loadIntegrations()
            }
        }
        .sheet(item: $grantsConnection) { conn in
            connectionGrantsSheet(conn)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .sheet(item: $disconnectTarget) { conn in
            TownConfirmSheet(
                title: TownL10n.format("sdepth_integ_disconnect_title", language: language, conn.displayTitle.isEmpty ? conn.provider : conn.displayTitle),
                bodyText: TownL10n.string("sdepth_integ_disconnect_body", language: language),
                confirmLabel: TownL10n.string("sdepth_integ_disconnect", language: language),
                destructive: true,
                loading: ctrl.busy,
                onCancel: { disconnectTarget = nil },
                onConfirm: {
                    disconnectTarget = nil
                    Task { await ctrl.disconnectConnection(conn, language: language) }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $searchKeyTarget) { backend in
            NavigationStack {
                VStack(alignment: .leading, spacing: 14) {
                    TownLabeledTextField(
                        label: TownL10n.format("sdepth_integ_api_key_for", language: language, backend.name),
                        placeholder: TownL10n.string("sdepth_integ_api_key_ph", language: language),
                        text: $searchKeyDraft,
                        isSecure: true
                    )
                    TownPrimaryButton(
                        label: TownL10n.string("sdepth_integ_save_key", language: language),
                        loading: ctrl.busy,
                        enabled: !ctrl.busy && !searchKeyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        let key = searchKeyDraft
                        searchKeyTarget = nil
                        searchKeyDraft = ""
                        Task { _ = await ctrl.saveWebSearchKey(backend: backend, apiKey: key, language: language) }
                    }
                    Spacer()
                }
                .padding(16)
                .background(colors.surface)
                .navigationTitle(backend.name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(TownL10n.string("common_cancel", language: language)) {
                            searchKeyTarget = nil
                            searchKeyDraft = ""
                        }
                    }
                }
            }
            .presentationDetents([.medium])
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $removeKeyTarget) { backend in
            TownConfirmSheet(
                title: TownL10n.format("sdepth_integ_remove_key_title", language: language, backend.name),
                bodyText: TownL10n.format("sdepth_integ_remove_key_body", language: language, backend.name),
                confirmLabel: TownL10n.string("sdepth_integ_remove_key", language: language),
                destructive: true,
                loading: ctrl.busy,
                onCancel: { removeKeyTarget = nil },
                onConfirm: {
                    removeKeyTarget = nil
                    Task { await ctrl.deleteWebSearchKey(backend: backend, language: language) }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    private func connectionCard(_ conn: ExternalConnectionDTO) -> some View {
        let isChecking = ctrl.checkingConnectionIds.contains(conn.id)
        let isConn = conn.status.lowercased() == "connected"
        let supportsReminders = conn.provider.lowercased().contains("calendar") || conn.autoReminders
        return SettingsDepthCard {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(conn.formattedProviderTitle)
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    if !conn.accountLabel.isEmpty {
                        Text(conn.accountLabel)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                }
                Spacer()
                TownBadge(
                    label: connectionStatusLabel(conn.status),
                    dotColor: isConn ? colors.successDot : colors.warn
                )
            }

            if supportsReminders {
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_integ_auto_reminders", language: language),
                    isOn: Binding(
                        get: { conn.autoReminders },
                        set: { enabled in Task { await ctrl.toggleAutoReminders(conn, enabled: enabled) } }
                    ),
                    enabled: !ctrl.busy
                )
            }

            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string(isChecking ? "sdepth_integ_checking" : "sdepth_integ_check_status", language: language),
                    loading: isChecking,
                    enabled: !isChecking,
                    fillWidth: true
                ) {
                    Task { await ctrl.checkConnection(conn, language: language) }
                }
                TownCompactButton(
                    label: TownL10n.string("sdepth_integ_agent_grants", language: language),
                    enabled: !ctrl.busy,
                    fillWidth: true
                ) {
                    grantsConnection = conn
                    Task { await ctrl.loadConnectionGrants(conn.id) }
                }
                TownCompactButton(
                    label: TownL10n.string("sdepth_integ_disconnect", language: language),
                    destructive: true,
                    enabled: !ctrl.busy
                ) {
                    disconnectTarget = conn
                }
            }
        }
    }

    private func connectionGrantsSheet(_ conn: ExternalConnectionDTO) -> some View {
        let grants = ctrl.grantsByConnectionId[conn.id] ?? []
        return NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(grants) { grant in
                        SettingsDepthCard {
                            SettingsDepthToggleRow(
                                title: grant.agentDisplayName.isEmpty ? grant.agentActorId : grant.agentDisplayName,
                                isOn: Binding(
                                    get: { grant.granted },
                                    set: { next in
                                        Task {
                                            await ctrl.setConnectionGrant(
                                                connectionId: conn.id,
                                                agentActorId: grant.agentActorId,
                                                granted: next,
                                                writePolicy: grant.effectiveWritePolicy
                                            )
                                        }
                                    }
                                ),
                                enabled: !ctrl.busy
                            )
                            if grant.granted {
                                Text(TownL10n.string("sdepth_integ_write_policy_label", language: language))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                                Picker(
                                    TownL10n.string("sdepth_integ_write_policy_label", language: language),
                                    selection: Binding(
                                        get: { grant.effectiveWritePolicy },
                                        set: { nextPolicy in
                                            Task {
                                                await ctrl.setConnectionGrant(
                                                    connectionId: conn.id,
                                                    agentActorId: grant.agentActorId,
                                                    granted: true,
                                                    writePolicy: nextPolicy
                                                )
                                            }
                                        }
                                    )
                                ) {
                                    Text(TownL10n.string("sdepth_integ_wp_auto", language: language)).tag(ConnectorWritePolicy.auto)
                                    Text(TownL10n.string("sdepth_integ_wp_allow", language: language)).tag(ConnectorWritePolicy.alwaysAllow)
                                    Text(TownL10n.string("sdepth_integ_wp_ask", language: language)).tag(ConnectorWritePolicy.alwaysAsk)
                                }
                                .pickerStyle(.segmented)
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(TownL10n.string("sdepth_integ_agent_grants", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { grantsConnection = nil }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func webSearchBackendCard(_ backend: WebSearchBackendDTO) -> some View {
        let isDefault = ctrl.webSearch.defaultSearch == backend.id
        return SettingsDepthCard {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(backend.name)
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    if !backend.description.isEmpty {
                        Text(backend.description)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                }
                Spacer()
                if isDefault {
                    TownBadge(label: TownL10n.string("sdepth_integ_default_badge", language: language), dotColor: colors.successDot)
                } else {
                    TownBadge(
                        label: TownL10n.string(
                            backend.hasSavedKey || backend.keyless ? "sdepth_integ_key_saved" : "sdepth_integ_key_missing",
                            language: language
                        )
                    )
                }
            }

            HStack(spacing: 8) {
                if backend.canSelectAsDefault && !isDefault {
                    TownCompactButton(
                        label: TownL10n.string("sdepth_integ_set_default", language: language),
                        enabled: !ctrl.busy,
                        fillWidth: true
                    ) {
                        Task { await ctrl.setDefaultWebSearch(backendId: backend.id, displayName: backend.name, language: language) }
                    }
                }
                if !backend.keyless && ctrl.webSearch.canSaveKeys {
                    TownCompactButton(
                        label: TownL10n.string("sdepth_integ_save_key", language: language),
                        enabled: !ctrl.busy,
                        fillWidth: true
                    ) {
                        searchKeyDraft = ""
                        searchKeyTarget = backend
                    }
                    if backend.hasSavedKey {
                        TownCompactButton(
                            label: TownL10n.string("sdepth_integ_remove_key", language: language),
                            destructive: true,
                            enabled: !ctrl.busy
                        ) {
                            removeKeyTarget = backend
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var voiceKeysCard: some View {
        SettingsDepthCard {
            Text(TownL10n.string("sdepth_integ_voice_sub", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

            if let policy = ctrl.voicePolicy {
                HStack(spacing: 8) {
                    TownBadge(
                        label: TownL10n.string(policy.voiceMediaSupported ? "sdepth_integ_stt_ready" : "sdepth_integ_stt_off", language: language),
                        dotColor: policy.voiceMediaSupported ? colors.successDot : colors.inkSubtle
                    )
                    TownBadge(
                        label: TownL10n.string(policy.liveEnabled == true ? "sdepth_integ_live_on" : "sdepth_integ_live_off", language: language),
                        dotColor: policy.liveEnabled == true ? colors.successDot : colors.inkSubtle
                    )
                }

                voiceProviderInputRow(
                    provider: "soniox",
                    label: TownL10n.string("sdepth_integ_soniox_label", language: language),
                    status: policy.sonioxKey,
                    draft: $sonioxKeyDraft
                )
                TownHairline()
                voiceProviderInputRow(
                    provider: "xai",
                    label: TownL10n.string("sdepth_integ_xai_label", language: language),
                    status: policy.xaiKey,
                    draft: $xaiKeyDraft
                )
            } else {
                Text(TownL10n.string("sdepth_integ_voice_unavailable", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            }
        }
    }

    @ViewBuilder
    private func voiceProviderInputRow(
        provider: String,
        label: String,
        status: VoiceProviderKeyStatusDTO?,
        draft: Binding<String>
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(label)
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(colors.ink)
                Spacer()
                TownBadge(
                    label: TownL10n.format("sdepth_integ_key_source", language: language, status?.effectiveSource ?? "none"),
                    dotColor: status?.isReady == true ? colors.successDot : colors.inkSubtle
                )
            }
            if status?.isEnvironmentManaged == true {
                Text(TownL10n.string("sdepth_integ_env_managed", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
            } else {
                TownLabeledTextField(
                    placeholder: TownL10n.string("sdepth_integ_api_key_ph", language: language),
                    text: draft,
                    isSecure: true
                )
                TownCompactButton(
                    label: TownL10n.format("sdepth_integ_save_validate", language: language, label),
                    loading: ctrl.busy,
                    enabled: !ctrl.busy && !draft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                    fillWidth: true
                ) {
                    let key = draft.wrappedValue
                    draft.wrappedValue = ""
                    Task { _ = await ctrl.saveVoiceProviderKey(provider: provider, apiKey: key, language: language) }
                }
            }
        }
    }

    private func connectionStatusLabel(_ status: String) -> String {
        switch status.lowercased() {
        case "connected": return TownL10n.string("sdepth_integ_status_connected", language: language)
        case "pending": return TownL10n.string("sdepth_integ_status_pending", language: language)
        case "error": return TownL10n.string("sdepth_integ_status_error", language: language)
        default: return TownL10n.string("sdepth_integ_status_disconnected", language: language)
        }
    }
}
