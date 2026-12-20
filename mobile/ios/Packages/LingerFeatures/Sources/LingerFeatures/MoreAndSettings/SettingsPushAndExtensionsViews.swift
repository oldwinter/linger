import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerPocketHandoff
import SwiftUI
import UIKit

// MARK: - 7. Push Notifications, Quiet Hours (DND), APNs & Live Activity Grants

public struct SettingsPushView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var serviceUrlDraft = ""
    @State private var manualTokenDraft = ""
    @State private var showManualToken = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: SettingsDepthController { store.settingsDepthController }

    public var body: some View {
        let state = ctrl.pushState ?? SettingsPushStateDTO()

        SettingsDepthScaffold(
            title: TownL10n.string("sdepth_push_title", language: language),
            subtitle: TownL10n.string("ios_w9_settings_apns_sub", language: language),
            isLoading: ctrl.pushLoading,
            onBack: { store.popMoreNavigation() },
            onRefresh: {
                Task {
                    await store.apnsManager.refreshAuthorizationStatus()
                    await ctrl.loadPushState()
                    syncDrafts()
                }
            }
        ) {
            if let err = ctrl.pushError {
                TownNoticeBanner(message: err, isError: true)
            }

            if !state.hasActiveHost && !store.core.demoMode {
                TownNoticeBanner(message: TownL10n.string("sdepth_push_no_host", language: language), isWarning: true)
            }

            // APNs System Permission & Categories Card
            SettingsDepthCard {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("ios_w9_settings_apns_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_settings_apns_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    TownBadge(
                        label: apnsPermissionLabel,
                        dotColor: store.apnsManager.isAuthorized ? colors.successDot : colors.warn
                    )
                }

                if let tokenPreview = store.apnsManager.deviceTokenPreview, !tokenPreview.isEmpty {
                    Text(TownL10n.format("sdepth_push_token_saved", language: language, tokenPreview))
                        .font(TownTypography.code)
                        .foregroundStyle(colors.inkMuted)
                }

                Text(TownL10n.string("ios_w9_settings_apns_categories_note", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkSubtle)

                HStack(spacing: 8) {
                    if !store.apnsManager.isAuthorized {
                        TownCompactButton(
                            label: TownL10n.string("ios_w9_settings_apns_request_perm", language: language),
                            fillWidth: true
                        ) {
                            Task { await store.requestAPNsPermission() }
                        }
                    } else {
                        TownCompactButton(
                            label: TownL10n.string("ios_w9_settings_apns_test_btn", language: language),
                            fillWidth: true
                        ) {
                            Task { await store.sendLocalTestNotification() }
                        }
                    }
                    TownCompactButton(
                        label: TownL10n.string("ios_w9_settings_apns_open_settings", language: language),
                        fillWidth: true
                    ) {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            UIApplication.shared.open(url)
                        }
                    }
                }
            }

            // Quiet Hours (Do Not Disturb)
            SettingsDepthCard {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("ios_w9_settings_dnd_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_settings_dnd_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    if ctrl.quietHours.isQuiet() {
                        TownBadge(
                            label: TownL10n.string("ios_w9_settings_dnd_active_badge", language: language),
                            dotColor: colors.warn
                        )
                    }
                }

                SettingsDepthToggleRow(
                    title: TownL10n.string("ios_w9_settings_dnd_enable", language: language),
                    isOn: Binding(
                        get: { ctrl.quietHours.enabled },
                        set: { enabled in
                            var next = ctrl.quietHours
                            next.enabled = enabled
                            ctrl.updateQuietHours(next)
                        }
                    )
                )

                if ctrl.quietHours.enabled {
                    HStack(spacing: 12) {
                        quietHourStepper(
                            label: TownL10n.string("ios_w9_settings_dnd_start", language: language),
                            minutes: ctrl.quietHours.startMinutes
                        ) { newMinutes in
                            var next = ctrl.quietHours
                            next.startMinutes = newMinutes
                            ctrl.updateQuietHours(next)
                        }
                        quietHourStepper(
                            label: TownL10n.string("ios_w9_settings_dnd_end", language: language),
                            minutes: ctrl.quietHours.endMinutes
                        ) { newMinutes in
                            var next = ctrl.quietHours
                            next.endMinutes = newMinutes
                            ctrl.updateQuietHours(next)
                        }
                    }
                }
            }

            // Relay Background Alerts & Channels
            SettingsDepthCard {
                HStack {
                    Text(TownL10n.string("sdepth_push_alerts_title", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer()
                    TownBadge(
                        label: pushGrantStatusLabel(state),
                        dotColor: state.status.grantActive ? colors.successDot : colors.inkSubtle
                    )
                }
                Text(TownL10n.string("sdepth_push_alerts_sub", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_push_enable_label", language: language),
                    subtitle: TownL10n.string("sdepth_push_enable_sub", language: language),
                    isOn: Binding(
                        get: { state.pushEnabled },
                        set: { enabled in savePush(state: state, enabled: enabled) }
                    ),
                    enabled: !ctrl.busy
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_push_decisions_label", language: language),
                    isOn: Binding(
                        get: { state.pushDecisions },
                        set: { decisions in savePush(state: state, decisions: decisions) }
                    ),
                    enabled: !ctrl.busy && state.pushEnabled
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_push_replies_label", language: language),
                    isOn: Binding(
                        get: { state.pushReplies },
                        set: { replies in savePush(state: state, replies: replies) }
                    ),
                    enabled: !ctrl.busy && state.pushEnabled
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("ios_w9_settings_voice_alerts_label", language: language),
                    isOn: Binding(
                        get: { ctrl.voiceAlertsEnabled },
                        set: { enabled in ctrl.setVoiceAlertsEnabled(enabled) }
                    )
                )
                TownHairline()
                SettingsDepthToggleRow(
                    title: TownL10n.string("sdepth_push_when_active_label", language: language),
                    isOn: Binding(
                        get: { state.pushWhenActive },
                        set: { whenActive in savePush(state: state, whenActive: whenActive) }
                    ),
                    enabled: !ctrl.busy && state.pushEnabled
                )

                TownHairline()
                SettingsDepthKeyValueRow(
                    label: TownL10n.string("sdepth_push_transport_label", language: language),
                    value: transportLabel(state.status.effectiveTransport)
                )

                TownLabeledTextField(
                    label: TownL10n.string("sdepth_push_service_url_label", language: language),
                    placeholder: state.defaultPushServiceUrl,
                    text: $serviceUrlDraft,
                    keyboardType: .URL
                )

                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showManualToken.toggle()
                    }
                } label: {
                    HStack {
                        Text(TownL10n.string("sdepth_push_token_label", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        Spacer()
                        TownIcon(showManualToken ? .townChevronUp : .townChevronDown, size: 13, tint: colors.inkSubtle)
                    }
                }
                .buttonStyle(.plain)

                if showManualToken {
                    TownLabeledTextField(
                        placeholder: TownL10n.string("sdepth_push_token_ph", language: language),
                        text: $manualTokenDraft
                    )
                }

                TownPrimaryButton(
                    label: TownL10n.string("sdepth_push_sync_btn", language: language),
                    loading: ctrl.busy,
                    enabled: !ctrl.busy
                ) {
                    savePush(state: state, token: manualTokenDraft.isEmpty ? nil : manualTokenDraft)
                    manualTokenDraft = ""
                }
            }

            // Live Activity Push Grant Card (bridges directly to Wave 9 Go corebridge actions)
            SettingsDepthCard {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("ios_w9_ext_la_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_ext_la_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    TownBadge(
                        label: TownL10n.string(
                            state.status.liveActivityGrantActive ? "ios_w9_ext_la_grant_active" : "ios_w9_ext_la_grant_inactive",
                            language: language
                        ),
                        dotColor: state.status.liveActivityGrantActive ? colors.successDot : colors.inkSubtle
                    )
                }

                HStack(spacing: 8) {
                    TownCompactButton(
                        label: TownL10n.string("ios_w9_ext_la_sync_btn", language: language),
                        enabled: !ctrl.busy,
                        fillWidth: true
                    ) {
                        Task { await store.syncLiveActivityGrantNow() }
                    }
                    if state.status.liveActivityGrantActive {
                        TownCompactButton(
                            label: TownL10n.string("ios_w9_ext_la_clear_btn", language: language),
                            destructive: true,
                            enabled: !ctrl.busy
                        ) {
                            Task { await store.clearLiveActivityGrantNow() }
                        }
                    }
                }
            }
        }
        .task {
            await store.apnsManager.refreshAuthorizationStatus()
            await ctrl.loadPushState()
            syncDrafts()
        }
    }

    private func syncDrafts() {
        if let state = ctrl.pushState {
            serviceUrlDraft = state.pushServiceUrl.isEmpty ? state.defaultPushServiceUrl : state.pushServiceUrl
        }
    }

    private func savePush(
        state: SettingsPushStateDTO,
        enabled: Bool? = nil,
        replies: Bool? = nil,
        decisions: Bool? = nil,
        whenActive: Bool? = nil,
        token: String? = nil
    ) {
        let url = serviceUrlDraft.isEmpty ? state.pushServiceUrl : serviceUrlDraft
        Task {
            await ctrl.configurePush(
                enabled: enabled ?? state.pushEnabled,
                replies: replies ?? state.pushReplies,
                decisions: decisions ?? state.pushDecisions,
                whenActive: whenActive ?? state.pushWhenActive,
                serviceUrl: url,
                token: token,
                syncGrant: true,
                language: language
            )
        }
    }

    private func quietHourStepper(label: String, minutes: Int, onChange: @escaping (Int) -> Void) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
            HStack(spacing: 8) {
                Button {
                    let prev = (minutes - 30 + 1440) % 1440
                    onChange(prev)
                } label: {
                    Text("−")
                        .font(TownTypography.button)
                        .foregroundStyle(colors.ink)
                        .frame(width: 30, height: 30)
                        .background(Circle().fill(colors.muted))
                }
                .buttonStyle(.plain)

                Text(QuietHoursSchedule.formatMinutes(minutes))
                    .font(TownTypography.rowTitle)
                    .monospacedDigit()
                    .foregroundStyle(colors.ink)
                    .frame(minWidth: 50)

                Button {
                    let next = (minutes + 30) % 1440
                    onChange(next)
                } label: {
                    Text("+")
                        .font(TownTypography.button)
                        .foregroundStyle(colors.ink)
                        .frame(width: 30, height: 30)
                        .background(Circle().fill(colors.muted))
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                .fill(colors.muted.opacity(0.6))
        )
    }

    private var apnsPermissionLabel: String {
        switch store.apnsManager.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            return TownL10n.string("ios_w9_settings_apns_perm_allowed", language: language)
        case .denied:
            return TownL10n.string("ios_w9_settings_apns_perm_denied", language: language)
        case .notDetermined:
            return TownL10n.string("ios_w9_settings_apns_perm_not_determined", language: language)
        @unknown default:
            return TownL10n.string("ios_w9_settings_apns_perm_not_determined", language: language)
        }
    }

    private func pushGrantStatusLabel(_ state: SettingsPushStateDTO) -> String {
        if !state.pushEnabled { return TownL10n.string("sdepth_push_status_off", language: language) }
        if state.status.grantActive { return TownL10n.string("sdepth_push_status_active", language: language) }
        return TownL10n.string("sdepth_push_status_pending", language: language)
    }

    private func transportLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "direct_apns", "apns": return TownL10n.string("sdepth_push_transport_apns", language: language)
        case "direct_fcm", "fcm": return TownL10n.string("sdepth_push_transport_fcm", language: language)
        case "expo": return TownL10n.string("sdepth_push_transport_expo", language: language)
        default: return TownL10n.string("sdepth_push_transport_none", language: language)
        }
    }
}

// MARK: - 8. Experimental Features (Labs)

public struct SettingsLabsView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var undoSnapshot: Set<ExperimentalFeatureId> = []

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var session: ExperimentalFeaturesSession {
        store.experimentalFeaturesSession
    }

    public var body: some View {
        SettingsDepthScaffold(
            title: TownL10n.string("labs_title", language: language),
            subtitle: TownL10n.string("labs_subtitle", language: language),
            onBack: { store.popMoreNavigation() }
        ) {
            Text(TownL10n.string("labs_intro", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)

            if store.isSimpleMode {
                TownNoticeBanner(
                    message: TownL10n.string("labs_simple_mode_notice", language: language),
                    isWarning: true
                )
            }

            if !undoSnapshot.isEmpty {
                SettingsDepthCard {
                    HStack {
                        Text(
                            undoSnapshot.count == 1
                                ? TownL10n.string("labs_disabled_one_toast", language: language)
                                : TownL10n.format("labs_disabled_all_toast", language: language, Int64(undoSnapshot.count))
                        )
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.ink)
                        Spacer()
                        TownCompactButton(label: TownL10n.string("labs_undo", language: language)) {
                            session.restore(undoSnapshot)
                            undoSnapshot = []
                        }
                    }
                }
            }

            let previews = ExperimentalFeatureId.allCases.filter { !$0.isDiagnostic }
            let diagnostics = ExperimentalFeatureId.allCases.filter(\.isDiagnostic)

            SettingsDepthEyebrow(TownL10n.string("labs_section_previews", language: language))
            SettingsDepthCard {
                ForEach(Array(previews.enumerated()), id: \.element.id) { idx, feature in
                    if idx > 0 { TownHairline() }
                    SettingsDepthToggleRow(
                        title: TownL10n.string(feature.titleKey, language: language),
                        subtitle: TownL10n.string(feature.descriptionKey, language: language),
                        isOn: Binding(
                            get: { session.isRawEnabled(feature) },
                            set: { on in
                                undoSnapshot = []
                                session.setEnabled(feature, on)
                            }
                        )
                    )
                }
            }

            SettingsDepthEyebrow(TownL10n.string("labs_section_diagnostics", language: language))
            SettingsDepthCard {
                ForEach(Array(diagnostics.enumerated()), id: \.element.id) { idx, feature in
                    if idx > 0 { TownHairline() }
                    SettingsDepthToggleRow(
                        title: TownL10n.string(feature.titleKey, language: language),
                        subtitle: TownL10n.string(feature.descriptionKey, language: language),
                        isOn: Binding(
                            get: { session.isRawEnabled(feature) },
                            set: { on in
                                undoSnapshot = []
                                session.setEnabled(feature, on)
                            }
                        )
                    )
                }
            }

            if session.enabledCount > 0 {
                TownSecondaryButton(
                    label: TownL10n.string("labs_disable_all", language: language),
                    destructive: true
                ) {
                    let prev = session.disableAll()
                    undoSnapshot = prev
                    let toast = prev.count == 1
                        ? TownL10n.string("labs_disabled_one_toast", language: language)
                        : TownL10n.format("labs_disabled_all_toast", language: language, Int64(prev.count))
                    store.showToast(toast)
                }
            }
        }
    }
}

// MARK: - 9. iOS Native Extensions Hub (Live Activity, Widgets, Action Button, EdgeBridge, Share)

public struct SettingsIOSExtensionsView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        let laGrantActive = store.settingsDepthController.pushState?.status.liveActivityGrantActive == true
            || store.liveActivityController.hasSyncedGrant

        SettingsDepthScaffold(
            title: TownL10n.string("ios_w9_ext_title", language: language),
            subtitle: TownL10n.string("ios_w9_ext_sub", language: language),
            onBack: { store.popMoreNavigation() },
            onRefresh: {
                Task {
                    await store.settingsDepthController.loadPushState()
                    store.refreshWidgetSnapshots(showToast: false)
                }
            }
        ) {
            // 1. Live Activity & Dynamic Island Card
            SettingsDepthCard {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("ios_w9_ext_la_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_ext_la_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    TownBadge(
                        label: TownL10n.string(laGrantActive ? "ios_w9_ext_la_grant_active" : "ios_w9_ext_la_grant_inactive", language: language),
                        dotColor: laGrantActive ? colors.successDot : colors.inkSubtle
                    )
                }

                // Live visual preview of Lock Screen / Dynamic Island Live Activity surface
                let previewState = store.currentLiveActivityContentState()
                let previewAttrs = PocketHandoffActivityAttributes(
                    hostId: store.activeHostProfile?.id ?? "host_studio_mac",
                    hostName: store.activeHostProfile?.name ?? "Studio Mac"
                )
                PocketHandoffLockScreenView(
                    attributes: previewAttrs,
                    state: previewState
                )
                .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )

                HStack(spacing: 8) {
                    TownCompactButton(
                        label: TownL10n.string("ios_w9_ext_la_sync_btn", language: language),
                        enabled: !store.settingsDepthController.busy,
                        fillWidth: true
                    ) {
                        Task { await store.syncLiveActivityGrantNow() }
                    }
                    TownCompactButton(
                        label: TownL10n.string(
                            store.liveActivityController.isActivityActive ? "ios_w9_ext_la_end_preview" : "ios_w9_ext_la_start_preview",
                            language: language
                        ),
                        fillWidth: true
                    ) {
                        Task { await store.toggleLiveActivityPreview() }
                    }
                }
                if laGrantActive {
                    TownSecondaryButton(
                        label: TownL10n.string("ios_w9_ext_la_clear_btn", language: language),
                        destructive: true
                    ) {
                        Task { await store.clearLiveActivityGrantNow() }
                    }
                }
            }

            // 2. Home Screen Widgets (WidgetKit) Card
            SettingsDepthCard {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("ios_w9_ext_widgets_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_ext_widgets_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    TownBadge(
                        label: "\(store.totalPendingCount)",
                        dotColor: store.totalPendingCount > 0 ? colors.voiceAction : colors.successDot
                    )
                }

                // Live visual preview of the Home Screen Pinned Card widget
                let widgetSnap = store.buildPinnedWidgetSnapshot()
                VStack(alignment: .leading, spacing: 6) {
                    if let first = widgetSnap.cards.first {
                        HStack {
                            Text(first.title)
                                .font(TownTypography.rowTitle.weight(.semibold))
                                .foregroundStyle(colors.ink)
                            Spacer()
                            if let updated = first.updatedLabel {
                                Text(updated)
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkSubtle)
                            }
                        }
                        if let headline = first.headline, !headline.isEmpty {
                            Text(headline)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(2)
                        }
                        if let metrics = first.metrics, !metrics.isEmpty {
                            HStack(spacing: 12) {
                                ForEach(Array(metrics.prefix(2).enumerated()), id: \.offset) { _, m in
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(m.value)
                                            .font(TownTypography.rowTitle.weight(.bold))
                                            .monospacedDigit()
                                            .foregroundStyle(colors.ink)
                                        Text(m.label)
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                    Spacer(minLength: 0)
                                }
                            }
                        }
                    } else {
                        Text(TownL10n.string("companion_entry_pinned_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_ext_widgets_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .fill(colors.muted.opacity(0.6))
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )

                TownPrimaryButton(
                    label: TownL10n.string("ios_w9_ext_widgets_sync_btn", language: language),
                    leadingIcon: .townRefresh
                ) {
                    store.refreshWidgetSnapshots(showToast: true)
                }
            }

            // 3. Action Button, Siri & Shortcuts Card
            SettingsDepthCard {
                Text(TownL10n.string("ios_w9_ext_action_btn_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(TownL10n.string("ios_w9_ext_action_btn_sub", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                VStack(spacing: 8) {
                    TownSecondaryButton(
                        label: TownL10n.string("ios_w9_ext_action_quicktalk", language: language),
                        leadingIcon: .townWaveform
                    ) {
                        Task { await store.performShortcutAction(.quickTalk) }
                    }
                    TownSecondaryButton(
                        label: TownL10n.string("ios_w9_ext_action_approvals", language: language),
                        leadingIcon: .townLive
                    ) {
                        Task { await store.performShortcutAction(.approvals) }
                    }
                    TownSecondaryButton(
                        label: TownL10n.string("ios_w9_ext_action_voice", language: language),
                        leadingIcon: .townPhone
                    ) {
                        Task { await store.performShortcutAction(.liveVoice) }
                    }
                }
            }

            // 4. LingerEdgeBridge Loopback Card
            SettingsDepthCard {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("ios_w9_ext_edge_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_ext_edge_sub", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }
                    Spacer()
                    TownBadge(
                        label: store.edgeBridgeController.isRunning
                            ? TownL10n.format("ios_w9_ext_edge_running", language: language, Int64(store.edgeBridgeController.listeningPort))
                            : TownL10n.string("ios_w9_ext_edge_stopped", language: language),
                        dotColor: store.edgeBridgeController.isRunning ? colors.successDot : colors.inkSubtle
                    )
                }

                SettingsDepthKeyValueRow(
                    label: TownL10n.string("sdepth_edge_runtime_title", language: language),
                    value: "\(store.edgeBridgeController.backendName) · \(store.extensionsStatus.edgeThermalState)"
                )

                TownSecondaryButton(
                    label: TownL10n.string(
                        store.edgeBridgeController.isRunning ? "ios_w9_ext_edge_stop" : "ios_w9_ext_edge_start",
                        language: language
                    ),
                    leadingIcon: .townCpu
                ) {
                    Task { await store.toggleLocalEdgeBridge() }
                }
            }

            // 5. Share & App Group Handoff Card
            SettingsDepthCard {
                Text(TownL10n.string("ios_w9_ext_share_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(TownL10n.string("ios_w9_ext_share_sub", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                TownSecondaryButton(
                    label: TownL10n.string("ios_w9_ext_share_test_btn", language: language),
                    leadingIcon: .townLink
                ) {
                    store.simulateIncomingShareHandoff()
                }
            }
        }
        .task {
            await store.settingsDepthController.loadPushState()
        }
    }
}
