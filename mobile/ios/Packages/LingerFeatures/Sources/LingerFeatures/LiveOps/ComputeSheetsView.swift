import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Computer Permissions & App Grants Sheet (1:1 with Android ComputeSheets.kt)

public struct ComputerPermissionsSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let computerId: String
    public let loading: Bool
    public let status: ComputerPermissionStatusDTO?
    public let busyKey: String?
    public let appGrants: [LocalComputerAppGrantDTO]
    public let revokingGrantId: String?
    public let error: String?
    public let onDismiss: () -> Void
    public let onActPermission: (String, String, String) -> Void
    public let onRevokeGrant: (String) -> Void

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("ops_perms_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }

                    if loading && status == nil {
                        HStack {
                            Spacer()
                            ProgressView().tint(colors.ink)
                            Spacer()
                        }
                        .padding(.vertical, 32)
                    } else if let status {
                        ForEach(status.subjects) { subject in
                            TownCard {
                                VStack(alignment: .leading, spacing: 10) {
                                    Text(TownL10n.format("ops_perms_subject_title", language: language, subject.subject))
                                        .font(TownTypography.cardTitle)
                                        .foregroundStyle(colors.ink)

                                    ForEach(Array(subject.permissions.enumerated()), id: \.element.id) { idx, perm in
                                        if idx > 0 { TownHairline() }
                                        let key = "\(subject.subject):\(perm.id)"
                                        let isBusy = busyKey == key
                                        HStack(spacing: 8) {
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(permissionLabel(perm.id))
                                                    .font(TownTypography.rowTitle)
                                                    .foregroundStyle(colors.ink)
                                                TownBadge(
                                                    label: TownL10n.string(perm.isGranted ? "ops_perms_granted" : "ops_perms_denied", language: language),
                                                    dotColor: perm.isGranted ? colors.successDot : colors.warn
                                                )
                                            }
                                            Spacer()
                                            if !perm.isGranted {
                                                if perm.canPrompt {
                                                    TownCompactButton(
                                                        label: TownL10n.string("ops_perms_prompt_btn", language: language),
                                                        primary: true,
                                                        loading: isBusy,
                                                        enabled: busyKey == nil
                                                    ) {
                                                        onActPermission(subject.subject, perm.id, "prompt")
                                                    }
                                                }
                                                TownCompactButton(
                                                    label: TownL10n.string("ops_perms_settings_btn", language: language),
                                                    loading: isBusy && !perm.canPrompt,
                                                    enabled: busyKey == nil
                                                ) {
                                                    onActPermission(subject.subject, perm.id, "open_settings")
                                                }
                                            } else if perm.relaunchRequired {
                                                TownCompactButton(
                                                    label: TownL10n.string("ops_perms_relaunch_btn", language: language),
                                                    loading: isBusy,
                                                    enabled: busyKey == nil
                                                ) {
                                                    onActPermission(subject.subject, perm.id, "relaunch")
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Always-Allowed Apps Grants
                    TownCard {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(TownL10n.format("ops_grants_title", language: language, Int64(appGrants.count)))
                                .font(TownTypography.cardTitle)
                                .foregroundStyle(colors.ink)
                            Text(TownL10n.string("ops_grants_subtitle", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)

                            if appGrants.isEmpty {
                                Text(TownL10n.string("ops_grants_empty", language: language))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkSubtle)
                            } else {
                                ForEach(Array(appGrants.enumerated()), id: \.element.id) { idx, grant in
                                    if idx > 0 { TownHairline() }
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(grant.appName.isEmpty ? grant.bundleId : grant.appName)
                                                .font(TownTypography.rowTitle.weight(.medium))
                                                .foregroundStyle(colors.ink)
                                            Text(TownL10n.format("ops_grants_meta", language: language, grant.agentDisplayName, grant.bundleId))
                                                .font(TownTypography.badge)
                                                .foregroundStyle(colors.inkMuted)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        TownCompactButton(
                                            label: TownL10n.string("ops_grants_revoke", language: language),
                                            destructive: true,
                                            loading: revokingGrantId == grant.id,
                                            enabled: revokingGrantId == nil
                                        ) {
                                            onRevokeGrant(grant.id)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(20)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("ops_perms_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
        }
        .presentationDetents([.large])
    }

    private func permissionLabel(_ id: String) -> String {
        switch id.lowercased() {
        case "accessibility": return TownL10n.string("ops_perms_accessibility", language: language)
        case "screen_recording": return TownL10n.string("ops_perms_screen_recording", language: language)
        case "automation": return TownL10n.string("ops_perms_automation", language: language)
        case "full_disk_access": return TownL10n.string("ops_perms_full_disk_access", language: language)
        case "input_monitoring": return TownL10n.string("ops_perms_input_monitoring", language: language)
        case "camera": return TownL10n.string("ops_perms_camera", language: language)
        case "microphone": return TownL10n.string("ops_perms_microphone", language: language)
        default: return id.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }
}

// MARK: - Chrome Browser Link Sheet

public struct ComputerBrowserSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let computerId: String
    public let loading: Bool
    public let status: BrowserConnectionStatusDTO?
    public let busy: Bool
    public let error: String?
    public let notice: String?
    public let onDismiss: () -> Void
    public let onRefresh: () -> Void
    public let onStartPairing: (String) -> Void
    public let onCancelPairing: () -> Void
    public let onConnectToken: (String, String) -> Void
    public let onDisconnect: () -> Void

    @State private var profile: String = "Default"
    @State private var extensionToken: String = ""

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("ops_browser_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }
                    if let notice, !notice.isEmpty {
                        TownNoticeBanner(message: notice)
                    }

                    TownCard {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(TownL10n.string("ops_browser_title", language: language))
                                    .font(TownTypography.cardTitle)
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                let connected = status?.isConnected == true
                                TownBadge(
                                    label: TownL10n.string(connected ? "ops_browser_state_connected" : "ops_browser_state_not_connected", language: language),
                                    dotColor: connected ? colors.successDot : colors.inkSubtle
                                )
                            }

                            if let msg = status?.message, !msg.isEmpty {
                                Text(msg)
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkSecondary)
                            }

                            if let code = status?.pairing?.code, !code.isEmpty, status?.isPairingActive == true {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(TownL10n.string("ops_browser_pairing_title", language: language))
                                        .font(TownTypography.eyebrow)
                                        .foregroundStyle(colors.inkMuted)
                                    Text(code)
                                        .font(.system(size: 28, weight: .bold, design: .monospaced))
                                        .tracking(6)
                                        .foregroundStyle(colors.ink)
                                    Text(TownL10n.string("ops_browser_pairing_hint", language: language))
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)
                                    TownSecondaryButton(
                                        label: TownL10n.string("ops_browser_cancel_pairing_btn", language: language),
                                        loading: busy,
                                        enabled: !busy,
                                        destructive: true,
                                        action: onCancelPairing
                                    )
                                }
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                        .fill(colors.muted)
                                )
                            } else if status?.isConnected == true {
                                TownSecondaryButton(
                                    label: TownL10n.string("ops_browser_disconnect_btn", language: language),
                                    loading: busy,
                                    enabled: !busy,
                                    destructive: true,
                                    action: onDisconnect
                                )
                            } else {
                                TownPrimaryButton(
                                    label: TownL10n.string("ops_browser_start_pairing_btn", language: language),
                                    loading: busy,
                                    enabled: !busy
                                ) {
                                    onStartPairing(profile)
                                }
                            }
                        }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("ops_browser_profile_label", language: language),
                        placeholder: TownL10n.string("ops_browser_profile_placeholder", language: language),
                        text: $profile,
                        enabled: !busy
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("ops_browser_token_label", language: language),
                        placeholder: TownL10n.string("ops_browser_token_placeholder", language: language),
                        text: $extensionToken,
                        isSecure: true,
                        enabled: !busy,
                        monospaced: true
                    )

                    TownSecondaryButton(
                        label: TownL10n.string("ops_browser_connect_btn", language: language),
                        loading: busy,
                        enabled: !busy && !extensionToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        onConnectToken(extensionToken, profile)
                    }
                }
                .padding(20)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("ops_browser_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .foregroundStyle(colors.inkSecondary)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: onRefresh) {
                        if loading {
                            ProgressView().controlSize(.small)
                        } else {
                            TownIcon(.townRefresh, size: 17, tint: colors.ink)
                        }
                    }
                }
            }
        }
        .presentationDetents([.large])
    }
}

// MARK: - BYOK Provider Config & Models Browser Sheets

public struct ByokConfigSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let status: ModelSourceStatusDTO?
    public let busy: Bool
    public let testResult: ByokTestResultDTO?
    public let error: String?
    public let providerModels: [ByokModelDTO]
    public let detectedBackend: String?
    public let browserOpen: Bool
    public let onDismiss: () -> Void
    public let onDismissBrowser: () -> Void
    public let onTestConnection: (ByokFormDraft) -> Void
    public let onBrowseModels: (ByokFormDraft) -> Void
    public let onApplyByok: (ByokFormDraft) -> Void

    @State private var draft: ByokFormDraft
    @State private var modelQuery: String = ""

    public init(
        status: ModelSourceStatusDTO?,
        busy: Bool,
        testResult: ByokTestResultDTO?,
        error: String?,
        providerModels: [ByokModelDTO],
        detectedBackend: String?,
        browserOpen: Bool,
        onDismiss: @escaping () -> Void,
        onDismissBrowser: @escaping () -> Void,
        onTestConnection: @escaping (ByokFormDraft) -> Void,
        onBrowseModels: @escaping (ByokFormDraft) -> Void,
        onApplyByok: @escaping (ByokFormDraft) -> Void
    ) {
        self.status = status
        self.busy = busy
        self.testResult = testResult
        self.error = error
        self.providerModels = providerModels
        self.detectedBackend = detectedBackend
        self.browserOpen = browserOpen
        self.onDismiss = onDismiss
        self.onDismissBrowser = onDismissBrowser
        self.onTestConnection = onTestConnection
        self.onBrowseModels = onBrowseModels
        self.onApplyByok = onApplyByok
        self._draft = State(initialValue: OpsModelSourceHelper.draftFromStatus(status))
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("ops_byok_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    if let error, !error.isEmpty {
                        TownNoticeBanner(message: error, isError: true)
                    }

                    if let testResult {
                        let msg = testResult.ok
                            ? TownL10n.format("ops_byok_test_ok", language: language, testResult.modelId, Int64(testResult.contextWindow))
                            : TownL10n.string("ops_byok_test_not_ok", language: language)
                        TownNoticeBanner(message: msg, isError: !testResult.ok)
                    }

                    if let backend = detectedBackend ?? inferLocalByokBackend(baseUrl: draft.baseUrl) {
                        TownBadge(
                            label: TownL10n.format("telemetry_byok_backend_badge", language: language, formatByokBackendLabel(backend)),
                            dotColor: TownTelemetryColors(colors: colors).weights
                        )
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("ops_byok_protocol_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)
                        TownSegmentedPill(
                            options: [
                                ("openai-chat", TownL10n.string("ops_byok_protocol_openai_chat", language: language)),
                                ("openai-responses", TownL10n.string("ops_byok_protocol_responses", language: language)),
                                ("anthropic", TownL10n.string("ops_byok_protocol_anthropic", language: language)),
                            ],
                            selectedKey: draft.protocolName
                        ) { draft.protocolName = $0 }
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("ops_byok_base_url", language: language),
                        placeholder: TownL10n.string("ops_byok_base_url_placeholder", language: language),
                        text: $draft.baseUrl,
                        keyboardType: .URL,
                        enabled: !busy,
                        monospaced: true
                    )

                    HStack(spacing: 10) {
                        TownLabeledTextField(
                            label: TownL10n.string("ops_byok_path", language: language),
                            placeholder: TownL10n.string("ops_byok_path_placeholder", language: language),
                            text: $draft.path,
                            enabled: !busy,
                            monospaced: true
                        )
                        TownLabeledTextField(
                            label: TownL10n.string("ops_byok_endpoint", language: language),
                            placeholder: TownL10n.string("ops_byok_endpoint_placeholder", language: language),
                            text: $draft.endpoint,
                            enabled: !busy,
                            monospaced: true
                        )
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("ops_byok_model_id", language: language),
                        placeholder: TownL10n.string("ops_byok_model_id_placeholder", language: language),
                        text: $draft.modelId,
                        enabled: !busy,
                        monospaced: true
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("ops_byok_api_key", language: language),
                        placeholder: TownL10n.string(
                            draft.keySaved ? "ops_byok_api_key_saved_placeholder" : "ops_byok_api_key_placeholder",
                            language: language
                        ),
                        text: $draft.apiKey,
                        isSecure: true,
                        enabled: !busy,
                        monospaced: true
                    )

                    HStack(spacing: 8) {
                        TownSecondaryButton(
                            label: TownL10n.string("ops_byok_browse_models_btn", language: language),
                            loading: busy,
                            enabled: !busy && draft.canBrowseModels
                        ) {
                            onBrowseModels(draft)
                        }
                        TownSecondaryButton(
                            label: TownL10n.string("ops_byok_test_btn", language: language),
                            loading: busy,
                            enabled: !busy && draft.canTestOrApply
                        ) {
                            onTestConnection(draft)
                        }
                    }

                    TownPrimaryButton(
                        label: TownL10n.string("ops_byok_apply_btn", language: language),
                        loading: busy,
                        enabled: !busy && draft.canTestOrApply
                    ) {
                        onApplyByok(draft)
                    }
                }
                .padding(20)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("ops_byok_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
            .sheet(
                isPresented: Binding(
                    get: { browserOpen },
                    set: { if !$0 { onDismissBrowser() } }
                )
            ) {
                providerModelsBrowserSheet
                    .environment(\.townColors, colors)
                    .environment(\.townLanguage, language)
            }
        }
        .presentationDetents([.large])
    }

    private var providerModelsBrowserSheet: some View {
        let filtered = providerModels.filter { m in
            let q = modelQuery.trimmingCharacters(in: .whitespacesAndNewlines)
            if q.isEmpty { return true }
            return m.id.localizedCaseInsensitiveContains(q) || (m.name?.localizedCaseInsensitiveContains(q) == true)
        }

        return NavigationStack {
            VStack(spacing: 10) {
                TownLabeledTextField(
                    placeholder: TownL10n.string("ops_byok_browser_search", language: language),
                    text: $modelQuery,
                    leadingIcon: .townSearch
                )
                .padding(.horizontal, 16)
                .padding(.top, 10)

                if filtered.isEmpty {
                    TownEmptyState(
                        icon: .townSearch,
                        title: TownL10n.string("ops_byok_browser_empty", language: language),
                        subtitle: ""
                    )
                } else {
                    List(filtered) { model in
                        Button {
                            draft.modelId = model.id
                            onDismissBrowser()
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(model.displayLabel)
                                        .font(TownTypography.rowTitle)
                                        .foregroundStyle(colors.ink)
                                    if let ctx = model.effectiveContextWindow, ctx > 0 {
                                        Text(TownL10n.format("ops_byok_browser_ctx", language: language, Int64(ctx)))
                                            .font(TownTypography.badge)
                                            .monospacedDigit()
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                }
                                Spacer()
                                if model.isLoaded {
                                    TownBadge(label: TownL10n.string("ops_models_state_loaded", language: language), dotColor: colors.successDot)
                                }
                            }
                        }
                    }
                    .listStyle(.plain)
                }
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.format("ops_byok_browser_title", language: language, Int64(providerModels.count)))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_close", language: language), action: onDismissBrowser)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Local Models Confirmation Sheets (Make Room / Force Load / Remove)

public struct MakeRoomLoadSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let dialog: MakeRoomDialogState
    public let busy: Bool
    public let onDismiss: () -> Void
    public let onConfirm: () -> Void

    public var body: some View {
        let unloadList = dialog.unloadNames.joined(separator: ", ")
        var bodyText = TownL10n.format("ops_models_make_room_body", language: language, unloadList, dialog.modelName)
        if dialog.shortfallBytes > 0 {
            bodyText += "\n" + TownL10n.format("ops_models_make_room_shortfall", language: language, OpsMemoryMath.formatBytes(dialog.shortfallBytes))
        }
        return TownConfirmSheet(
            title: TownL10n.format("ops_models_make_room_title", language: language, dialog.modelName),
            bodyText: bodyText,
            confirmLabel: TownL10n.string("ops_models_make_room_confirm", language: language),
            destructive: false,
            loading: busy,
            onCancel: onDismiss,
            onConfirm: onConfirm
        )
    }
}

public struct ForceLoadConfirmSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let dialog: ForceLoadDialogState
    public let busy: Bool
    public let onDismiss: () -> Void
    public let onConfirm: () -> Void

    public var body: some View {
        let bodyText = dialog.shortfallBytes > 0
            ? TownL10n.format("ops_models_force_load_shortfall", language: language, OpsMemoryMath.formatBytes(dialog.shortfallBytes))
            : TownL10n.string("ops_models_force_load_body", language: language)
        return TownConfirmSheet(
            title: TownL10n.format("ops_models_force_load_title", language: language, dialog.modelName),
            bodyText: bodyText,
            confirmLabel: TownL10n.string("ops_models_load_anyway", language: language),
            destructive: true,
            loading: busy,
            onCancel: onDismiss,
            onConfirm: onConfirm
        )
    }
}

public struct RemoveModelConfirmSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let dialog: RemoveModelDialogState
    public let busy: Bool
    public let onDismiss: () -> Void
    public let onConfirm: () -> Void

    public var body: some View {
        TownConfirmSheet(
            title: TownL10n.format("ops_models_remove_title", language: language, dialog.modelName),
            bodyText: TownL10n.string("ops_models_remove_body", language: language),
            confirmLabel: TownL10n.string("ops_models_delete_weights", language: language),
            destructive: true,
            loading: busy,
            onCancel: onDismiss,
            onConfirm: onConfirm
        )
    }
}
