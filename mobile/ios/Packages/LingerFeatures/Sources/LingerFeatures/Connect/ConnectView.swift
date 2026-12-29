import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import PhotosUI
import SwiftUI
import UIKit

public enum ConnectActiveSheet: String, Identifiable, Equatable, Sendable {
    case pin
    case manualUrl
    case directLogin

    public var id: String { rawValue }
}

private enum QrScanNotice: Equatable {
    case none
    case detected
    case unrecognized
    case photoNoCode
}

/// Native SwiftUI Connect & Pairing Hub mirroring Android `ConnectScreen.kt` in Scheme A Graphite Workbench.
/// Features a live AVFoundation QR camera viewfinder (with torch, denied-permission Settings CTA,
/// and simulator Photo QR / paste fallback), Bonjour LAN discovery, 3-tier route transparency,
/// Noise_XK 6-digit relay approval, PIN TOFU probe, Manual URI/JSON, and Direct sign-in.
public struct ConnectView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openURL) private var openURL

    @Bindable public var store: LingerAppStore

    @State private var cameraPermission: CameraPermissionState = CameraPermissionState.current()
    @State private var torchEnabled = false
    @State private var selectedPinHost: DiscoveredHostDTO?
    @State private var autoProbePin = false
    @State private var scanNotice: QrScanNotice = .none
    @State private var scanNoticeToken = 0
    @State private var showPhotoPicker = false
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var waitElapsedForIcebreaker = false
    @State private var sweepPhase = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var discovered: [DiscoveredHostDTO] {
        store.mergedDiscoveredHosts
    }

    private var activeRouteBadge: TransparentRouteBadgeState {
        store.activeRouteBadge
    }

    private var activeConnectionHost: HostProfileDTO? {
        guard let host = store.activeHostProfile else { return nil }
        guard activeRouteBadge.tier != .unknown else { return nil }
        let relevantPhase = store.core.phase == "connected"
            || store.core.phase == "connecting"
            || store.core.phase == "reconnecting"
            || !store.core.online
        return relevantPhase ? host : nil
    }

    public var body: some View {
        Group {
            if horizontalSizeClass == .regular {
                regularLayout
            } else {
                compactLayout
            }
        }
        .background(colors.viewfinderBot.ignoresSafeArea())
        .onAppear {
            cameraPermission = CameraPermissionState.current()
            store.startBonjourDiscovery()
        }
        .onDisappear {
            torchEnabled = false
            store.stopBonjourDiscovery()
        }
        .onChange(of: store.effectiveRelayPendingCode) { _, newCode in
            if !newCode.isEmpty {
                store.activeConnectSheet = nil
            }
        }
        .task(id: scanNoticeToken) {
            guard scanNotice != .none else { return }
            try? await Task.sleep(for: .milliseconds(2500))
            guard !Task.isCancelled else { return }
            scanNotice = .none
        }
        .task(id: "\(discovered.isEmpty)-\(store.effectiveRelayPendingCode.isEmpty)") {
            guard discovered.isEmpty && store.effectiveRelayPendingCode.isEmpty else {
                waitElapsedForIcebreaker = false
                return
            }
            waitElapsedForIcebreaker = false
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            if discovered.isEmpty && store.effectiveRelayPendingCode.isEmpty {
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                    waitElapsedForIcebreaker = true
                }
            }
        }
        .onChange(of: selectedPhotoItem) { _, item in
            guard let item else { return }
            Task {
                await handleImportedQRPhoto(item)
                selectedPhotoItem = nil
            }
        }
        .sheet(item: $store.activeConnectSheet) { sheet in
            switch sheet {
            case .pin:
                PinPairSheet(
                    defaultUrl: selectedPinHost?.baseUrl ?? "",
                    autoProbe: autoProbePin && !(selectedPinHost?.baseUrl.isEmpty ?? true),
                    busy: store.isBusy,
                    probe: store.pinProbe,
                    probeBusy: store.isPinProbeBusy,
                    errorMessage: store.bannerError,
                    onProbe: { url, allowHttp in
                        Task { await store.probePin(baseUrl: url, allowPlainHttp: allowHttp) }
                    },
                    onDismiss: {
                        if !store.isBusy {
                            store.activeConnectSheet = nil
                            store.clearPinProbe()
                        }
                    },
                    onConfirm: { url, pin, confirmedFp, allowHttp in
                        Task {
                            await store.pairWithPin(
                                baseUrl: url,
                                pin: pin,
                                confirmedFp: confirmedFp,
                                allowPlainHttp: allowHttp
                            )
                        }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)

            case .manualUrl:
                ManualURISheet(
                    busy: store.isBusy,
                    errorMessage: store.bannerError,
                    onDismiss: {
                        if !store.isBusy { store.activeConnectSheet = nil }
                    },
                    onConfirm: { uri, allowHttp in
                        Task { await store.pairWithManualInput(uri, allowPlainHttp: allowHttp) }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)

            case .directLogin:
                DirectLoginSheet(
                    busy: store.isBusy,
                    errorMessage: store.bannerError,
                    onDismiss: {
                        if !store.isBusy { store.activeConnectSheet = nil }
                    },
                    onConfirm: { url, email, pass, allowHttp in
                        Task {
                            await store.loginDirect(
                                url: url,
                                email: email,
                                password: pass,
                                allowPlainHttp: allowHttp
                            )
                        }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
    }

    // MARK: - Responsive Layouts

    private var compactLayout: some View {
        GeometryReader { geo in
            ZStack(alignment: .bottom) {
                viewfinderPane(compactVertical: true)
                    .frame(width: geo.size.width, height: geo.size.height * 0.49)
                    .frame(maxHeight: .infinity, alignment: .top)

                pairingSheetPane(showGrabber: true)
                    .frame(width: geo.size.width, height: geo.size.height * 0.56)
                    .clipShape(
                        UnevenRoundedRectangle(
                            topLeadingRadius: TownRadius.sheet,
                            bottomLeadingRadius: 0,
                            bottomTrailingRadius: 0,
                            topTrailingRadius: TownRadius.sheet,
                            style: .continuous
                        )
                    )
                    .background(
                        UnevenRoundedRectangle(
                            topLeadingRadius: TownRadius.sheet,
                            bottomLeadingRadius: 0,
                            bottomTrailingRadius: 0,
                            topTrailingRadius: TownRadius.sheet,
                            style: .continuous
                        )
                        .fill(colors.surface)
                        .ignoresSafeArea(edges: .bottom)
                    )
            }
        }
    }

    private var regularLayout: some View {
        HStack(spacing: 0) {
            viewfinderPane(compactVertical: false)
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            VStack {
                pairingSheetPane(showGrabber: false)
                    .frame(maxWidth: 460, maxHeight: .infinity)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.sheet, style: .continuous)
                            .fill(colors.surface)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.sheet, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                    .clipShape(RoundedRectangle(cornerRadius: TownRadius.sheet, style: .continuous))
            }
            .padding(18)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: - Viewfinder Pane

    private func viewfinderPane(compactVertical: Bool) -> some View {
        ZStack {
            LinearGradient(
                colors: [colors.viewfinderTop, colors.viewfinderMid, colors.viewfinderBot],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .top)

            if cameraPermission == .authorized {
                QRScannerCameraView(
                    isActive: store.route == .connect,
                    scanningEnabled: shouldScanQrFrames(
                        isOnConnectRoute: store.route == .connect,
                        isBusy: store.isBusy,
                        relayPendingCode: store.effectiveRelayPendingCode,
                        hasActiveSheet: store.activeConnectSheet != nil
                    ),
                    torchEnabled: torchEnabled,
                    onDetectedPayload: { raw in
                        handleDecodedQRPayload(raw)
                    }
                )
                .ignoresSafeArea(edges: .top)
            }

            VStack(spacing: 8) {
                // Top chrome: optional back + brand pill + torch + photo QR + paste link
                HStack(spacing: 8) {
                    if store.canNavigateBackFromConnect {
                        viewfinderCircleButton(icon: .townBack, label: TownL10n.string("common_back", language: language)) {
                            store.navigateBackFromConnect()
                        }
                    }

                    HStack(spacing: 8) {
                        Image("linger_brand_mark", bundle: TownL10n.resourceBundle)
                            .resizable()
                            .scaledToFill()
                            .frame(width: 24, height: 24)
                            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                        Text(TownL10n.string("app_name", language: language))
                            .font(TownTypography.button)
                            .foregroundStyle(colors.viewfinderInk)
                    }
                    .padding(.leading, 5)
                    .padding(.trailing, 12)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(colors.viewfinderInk.opacity(0.11)))

                    Spacer(minLength: 4)

                    if cameraPermission == .authorized {
                        viewfinderCircleButton(
                            icon: .townFlash,
                            label: TownL10n.string("connect_flash_a11y", language: language),
                            active: torchEnabled
                        ) {
                            torchEnabled.toggle()
                        }
                    }

                    Button {
                        showPhotoPicker = true
                    } label: {
                        ZStack {
                            Circle()
                                .fill(colors.viewfinderInk.opacity(0.14))
                                .frame(width: 36, height: 36)
                            TownIcon(.townImage, size: 17, tint: colors.viewfinderInk)
                        }
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(TownL10n.string("ios_qr_import_photo", language: language))
                    .photosPicker(isPresented: $showPhotoPicker, selection: $selectedPhotoItem, matching: .images)

                    viewfinderCircleButton(
                        icon: .townLink,
                        label: TownL10n.string("connect_paste_link", language: language)
                    ) {
                        store.clearBannerError()
                        store.activeConnectSheet = .manualUrl
                    }
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)

                if let host = activeConnectionHost {
                    ConnectTopConnectionStatusBar(
                        hostName: host.name.isEmpty ? host.id : host.name,
                        phase: store.core.phase,
                        online: store.core.online,
                        route: activeRouteBadge
                    )
                    .padding(.horizontal, 16)
                }

                Spacer(minLength: 4)

                // Center QR reticle + interactive permission / simulator fallback prompt
                VStack(spacing: compactVertical ? 8 : 14) {
                    reticleView(size: compactVertical ? 122 : 188)

                    viewfinderStatusPill
                }
                .padding(.bottom, compactVertical ? 54 : 16)

                Spacer(minLength: 4)
            }
        }
    }

    private func reticleView(size: CGFloat) -> some View {
        let showPlaceholder = cameraPermission != .authorized
        return Button {
            if cameraPermission == .notDetermined {
                Task { cameraPermission = await CameraPermissionState.requestAccess() }
            } else if cameraPermission == .denied {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    openURL(url)
                }
            } else if cameraPermission == .unavailableOnDevice {
                store.clearBannerError()
                store.activeConnectSheet = .manualUrl
            }
        } label: {
            ZStack {
                if showPlaceholder {
                    RoundedRectangle(cornerRadius: 22, style: .continuous)
                        .fill(colors.viewfinderInk.opacity(0.05))
                }

                ReticleBracketsShape()
                    .stroke(
                        colors.viewfinderInk.opacity(0.90),
                        style: StrokeStyle(lineWidth: 2.8, lineCap: .round, lineJoin: .round)
                    )

                if cameraPermission == .authorized && store.effectiveRelayPendingCode.isEmpty && !reduceMotion {
                    Rectangle()
                        .fill(
                            LinearGradient(
                                colors: [.clear, colors.viewfinderInk.opacity(0.55), .clear],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                        )
                        .frame(height: 2)
                        .padding(.horizontal, 18)
                        .offset(y: sweepPhase ? size * 0.28 : -size * 0.28)
                        .onAppear {
                            withAnimation(.linear(duration: 2.6).repeatForever(autoreverses: true)) {
                                sweepPhase = true
                            }
                        }
                        .onDisappear { sweepPhase = false }
                }

                if showPlaceholder {
                    ZStack {
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .fill(colors.viewfinderInk.opacity(0.08))
                            .frame(width: 44, height: 44)
                        TownIcon(.townQr, size: 22, tint: colors.viewfinderInk.opacity(0.50))
                    }
                }
            }
            .frame(width: size, height: size)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var viewfinderStatusPill: some View {
        if cameraPermission == .denied {
            VStack(spacing: 6) {
                Text(TownL10n.string("ios_camera_denied_title", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.viewfinderInk)
                Text(TownL10n.string("ios_camera_denied_body", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.viewfinderInk.opacity(0.78))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                Button {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        openURL(url)
                    }
                } label: {
                    Text(TownL10n.string("ios_camera_open_settings", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.viewfinderTop)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(colors.viewfinderInk))
                }
                .buttonStyle(.plain)
            }
        } else {
            let label: String = {
                switch scanNotice {
                case .detected:
                    return TownL10n.string("connect_qr_detected", language: language)
                case .unrecognized:
                    return TownL10n.string("connect_qr_unrecognized", language: language)
                case .photoNoCode:
                    return TownL10n.string("ios_qr_photo_no_code", language: language)
                case .none:
                    if !store.effectiveRelayPendingCode.isEmpty {
                        return TownL10n.string("connect_relay_verify_waiting", language: language)
                    }
                    switch cameraPermission {
                    case .authorized:
                        return TownL10n.string("connect_camera_active_hint", language: language)
                    case .notDetermined:
                        return TownL10n.string("connect_camera_tap_prompt", language: language)
                    case .unavailableOnDevice:
                        return TownL10n.string("ios_camera_unavailable_hint", language: language)
                    case .denied:
                        return TownL10n.string("ios_camera_denied_title", language: language)
                    }
                }
            }()

            Text(label)
                .font(TownTypography.meta)
                .foregroundStyle(colors.viewfinderInk.opacity(0.92))
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 16, style: .continuous).fill(
                        cameraPermission == .authorized
                            ? colors.scrim
                            : colors.viewfinderInk.opacity(0.14)
                    )
                )
                .padding(.horizontal, 16)
        }
    }

    private func viewfinderCircleButton(
        icon: TownIconName,
        label: String,
        active: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .fill(colors.viewfinderInk.opacity(active ? 0.28 : 0.14))
                    .frame(width: 36, height: 36)
                TownIcon(icon, size: 17, tint: colors.viewfinderInk)
            }
            .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    // MARK: - Pairing Sheet Pane

    private func pairingSheetPane(showGrabber: Bool) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if showGrabber {
                    Capsule()
                        .fill(colors.ink.opacity(0.16))
                        .frame(width: 34, height: 3.5)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 8)
                }

                if !store.effectiveRelayPendingCode.isEmpty {
                    RelayPendingVerificationCard(
                        code: store.effectiveRelayPendingCode,
                        onCancel: {
                            Task { await store.cancelRelayPairing() }
                        }
                    )
                }

                if let host = activeConnectionHost {
                    Text(TownL10n.string("connect_current_host_heading", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                    ActiveConnectionHostCard(
                        host: host,
                        phase: store.core.phase,
                        online: store.core.online,
                        route: activeRouteBadge,
                        busy: store.isBusy,
                        onTryLanUpgrade: {
                            Task { await store.tryLanUpgrade() }
                        }
                    )
                }

                // Nearby desktop section
                HStack {
                    Text(TownL10n.string("connect_nearby_heading", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)
                    Spacer()
                    if !discovered.isEmpty {
                        HStack(spacing: 5) {
                            Circle().fill(colors.successDot).frame(width: 6, height: 6)
                            Text(
                                discovered.count > 1
                                    ? TownL10n.format("settings_connect_nearby_count", language: language, Int64(discovered.count))
                                    : TownL10n.string("status_online", language: language)
                            )
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.successText)
                        }
                    }
                }

                if !discovered.isEmpty {
                    VStack(spacing: 8) {
                        ForEach(discovered) { found in
                            DiscoveredHostRow(host: found, busy: store.isBusy) {
                                selectedPinHost = found
                                if found.hostId == "host_studio_mac",
                                   found.tlsFingerprint?.hasPrefix("DEMO-") == true
                                {
                                    Task { await store.enterDemoMode() }
                                } else {
                                    store.clearBannerError()
                                    autoProbePin = true
                                    store.activeConnectSheet = .pin
                                }
                            }
                        }
                    }
                } else if store.effectiveRelayPendingCode.isEmpty {
                    if waitElapsedForIcebreaker {
                        ConnectNoDesktopIcebreakerCard {
                            Task { await store.enterDemoMode() }
                        }
                    } else {
                        Text(TownL10n.string("connect_title", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.vertical, 4)
                    }
                }

                if let error = store.bannerError, !error.isEmpty, store.activeConnectSheet == nil {
                    TownNoticeBanner(message: error, isError: true) {
                        store.clearBannerError()
                    }
                }

                // Flush 0.5pt alternative pairing rows
                VStack(spacing: 0) {
                    connectActionRow(
                        icon: .townLock,
                        label: TownL10n.string("connect_pair_code", language: language),
                        trailingHint: "PIN"
                    ) {
                        store.clearBannerError()
                        selectedPinHost = discovered.first
                        autoProbePin = false
                        store.activeConnectSheet = .pin
                    }
                    TownHairline(startInset: 44)
                    connectActionRow(
                        icon: .townGlobe,
                        label: TownL10n.string("connect_manual_url", language: language),
                        trailingHint: "ts.net"
                    ) {
                        store.clearBannerError()
                        store.activeConnectSheet = .manualUrl
                    }
                    TownHairline(startInset: 44)
                    connectActionRow(
                        icon: .townShield,
                        label: TownL10n.string("connect_direct_login", language: language),
                        trailingHint: nil
                    ) {
                        store.clearBannerError()
                        store.activeConnectSheet = .directLogin
                    }
                    TownHairline(startInset: 44)
                    connectActionRow(
                        icon: .townSparkles,
                        label: TownL10n.string("connect_demo_mode", language: language),
                        trailingHint: TownL10n.string("connect_demo_badge", language: language)
                    ) {
                        Task { await store.enterDemoMode() }
                    }
                }

                // Inline Appearance & Language switches (preserve sheet state across theme changes)
                appearanceAndLanguageFooter
                    .padding(.top, 6)
                    .padding(.bottom, 12)
            }
            .padding(.horizontal, 18)
        }
    }

    private func connectActionRow(
        icon: TownIconName,
        label: String,
        trailingHint: String?,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(colors.muted)
                        .frame(width: 30, height: 30)
                    TownIcon(icon, size: 16, tint: colors.inkSecondary)
                }
                Text(label)
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let trailingHint, !trailingHint.isEmpty {
                    Text(trailingHint)
                        .font(TownTypography.code)
                        .foregroundStyle(colors.inkSubtle)
                }
                TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
            }
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var appearanceAndLanguageFooter: some View {
        let selectedTheme = colors.isDark ? "dark" : "light"
        let selectedLang = language.resolvedCode == "zh-Hans" ? "zh-Hans" : "en"

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                HStack(spacing: 6) {
                    Text(TownL10n.string("connect_theme_label", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                    TownSegmentedPill(
                        options: [
                            ("light", TownL10n.string("connect_theme_light", language: language)),
                            ("dark", TownL10n.string("connect_theme_dark", language: language)),
                        ],
                        selectedKey: selectedTheme
                    ) { key in
                        if let pref = AppThemePreference(rawValue: key) {
                            Task { await store.setTheme(pref) }
                        }
                    }
                }
                Spacer(minLength: 4)
                HStack(spacing: 6) {
                    Text(TownL10n.string("connect_language_label", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                    TownSegmentedPill(
                        options: [
                            ("en", TownL10n.string("lang_en", language: language)),
                            ("zh-Hans", TownL10n.string("lang_zh", language: language)),
                        ],
                        selectedKey: selectedLang
                    ) { key in
                        if let pref = AppLanguagePreference(rawValue: key) {
                            Task { await store.setLanguage(pref) }
                        }
                    }
                }
            }

            VStack(spacing: 8) {
                HStack {
                    Text(TownL10n.string("connect_theme_label", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                    Spacer()
                    TownSegmentedPill(
                        options: [
                            ("light", TownL10n.string("connect_theme_light", language: language)),
                            ("dark", TownL10n.string("connect_theme_dark", language: language)),
                        ],
                        selectedKey: selectedTheme
                    ) { key in
                        if let pref = AppThemePreference(rawValue: key) {
                            Task { await store.setTheme(pref) }
                        }
                    }
                }
                HStack {
                    Text(TownL10n.string("connect_language_label", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                    Spacer()
                    TownSegmentedPill(
                        options: [
                            ("en", TownL10n.string("lang_en", language: language)),
                            ("zh-Hans", TownL10n.string("lang_zh", language: language)),
                        ],
                        selectedKey: selectedLang
                    ) { key in
                        if let pref = AppLanguagePreference(rawValue: key) {
                            Task { await store.setLanguage(pref) }
                        }
                    }
                }
            }
        }
    }

    // MARK: - QR Payload Handling

    private func handleDecodedQRPayload(_ raw: String) {
        if let parsed = PairUriPreviewParser.parse(raw) {
            scanNotice = .detected
            scanNoticeToken += 1
            Task {
                if parsed.isRelayUri {
                    await store.pairWithRelayUri(parsed.rawUri)
                } else {
                    await store.pairWithUri(parsed.rawUri, allowPlainHttp: false)
                }
            }
        } else {
            scanNotice = .unrecognized
            scanNoticeToken += 1
        }
    }

    private func handleImportedQRPhoto(_ item: PhotosPickerItem) async {
        guard let data = try? await item.loadTransferable(type: Data.self), !data.isEmpty else {
            scanNotice = .photoNoCode
            scanNoticeToken += 1
            return
        }
        if let visionText = VisionQRImageDecoder.decodeQRString(from: data) {
            handleDecodedQRPayload(visionText)
            return
        }
        if let coreResult = await store.decodeQrImage(data), coreResult.found {
            if coreResult.isPairingUri && !coreResult.text.isEmpty {
                scanNotice = .detected
                scanNoticeToken += 1
                if coreResult.isRelayPairing {
                    await store.pairWithRelayUri(coreResult.text)
                } else {
                    await store.pairWithUri(coreResult.text, allowPlainHttp: false)
                }
            } else {
                scanNotice = .unrecognized
                scanNoticeToken += 1
            }
        } else {
            scanNotice = .photoNoCode
            scanNoticeToken += 1
        }
    }
}

private struct ReticleBracketsShape: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        let inset: CGFloat = 6
        let arm: CGFloat = 24
        let r: CGFloat = 12
        let minX = rect.minX + inset
        let maxX = rect.maxX - inset
        let minY = rect.minY + inset
        let maxY = rect.maxY - inset

        // Top-left
        path.move(to: CGPoint(x: minX, y: minY + arm))
        path.addLine(to: CGPoint(x: minX, y: minY + r))
        path.addQuadCurve(to: CGPoint(x: minX + r, y: minY), control: CGPoint(x: minX, y: minY))
        path.addLine(to: CGPoint(x: minX + arm, y: minY))

        // Top-right
        path.move(to: CGPoint(x: maxX - arm, y: minY))
        path.addLine(to: CGPoint(x: maxX - r, y: minY))
        path.addQuadCurve(to: CGPoint(x: maxX, y: minY + r), control: CGPoint(x: maxX, y: minY))
        path.addLine(to: CGPoint(x: maxX, y: minY + arm))

        // Bottom-left
        path.move(to: CGPoint(x: minX, y: maxY - arm))
        path.addLine(to: CGPoint(x: minX, y: maxY - r))
        path.addQuadCurve(to: CGPoint(x: minX + r, y: maxY), control: CGPoint(x: minX, y: maxY))
        path.addLine(to: CGPoint(x: minX + arm, y: maxY))

        // Bottom-right
        path.move(to: CGPoint(x: maxX - arm, y: maxY))
        path.addLine(to: CGPoint(x: maxX - r, y: maxY))
        path.addQuadCurve(to: CGPoint(x: maxX, y: maxY - r), control: CGPoint(x: maxX, y: maxY))
        path.addLine(to: CGPoint(x: maxX, y: maxY - arm))

        return path
    }
}
