import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import os
import UIKit
import UserNotifications

/// Manages iOS APNs registration, `UNUserNotificationCenter` categories/permissions,
/// Quiet Hours (DND) suppression, Go `corebridge` token sync (`push.tokenRefreshed`),
/// and active-host-isolated cold-start/foreground tap routing (Relay PR #372).
@MainActor
@Observable
public final class APNsNotificationManager {
    public typealias NotificationCategoryRegistrar = @MainActor (Set<UNNotificationCategory>) -> Void

    public private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    public private(set) var deviceTokenHex: String?
    public private(set) var lastRegistrationError: String?
    public private(set) var deferredPayload: NotificationRoutePayload?
    public private(set) var lastRegisteredLanguageCode: String?

    private let tokenLock = OSAllocatedUnfairLock<String?>(initialState: nil)
    private var categoryRegistrar: NotificationCategoryRegistrar?
    private var isConfigured = false
    private var onTokenReady: (@MainActor (String) async -> Void)?
    private var onRemoteMessage: (@MainActor (NotificationRoutePayload) async -> Void)?
    private var onRouteTap: (@MainActor (NotificationRoutePayload) -> Void)?
    private var isQuietNowProvider: (@MainActor () -> Bool)?

    public init(categoryRegistrar: NotificationCategoryRegistrar? = nil) {
        self.categoryRegistrar = categoryRegistrar
    }

    public var isAuthorized: Bool {
        switch authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            return true
        default:
            return false
        }
    }

    public var canonicalAPNsToken: String? {
        guard let hex = deviceTokenHex, !hex.isEmpty else { return nil }
        return "apns:\(hex)"
    }

    /// Thread-safe snapshot of the latest canonical APNs token (`apns:<hex>`) readable
    /// synchronously from Go `HostBridgeRouter` worker goroutines without blocking MainActor.
    public nonisolated func latestCanonicalTokenThreadSafe() -> String? {
        tokenLock.withLock { $0 }
    }

    public var deviceTokenPreview: String? {
        guard let token = canonicalAPNsToken else { return nil }
        return PushTokenHelper.mask(token)
    }

    public static let openActionIdentifier = "linger.action.open"

    public static func localizedOpenActionTitle(language: AppLanguagePreference = .system) -> String {
        TownL10n.string("notif_action_open", language: language)
    }

    public static func buildNotificationCategories(
        language: AppLanguagePreference = .system
    ) -> Set<UNNotificationCategory> {
        let openAction = UNNotificationAction(
            identifier: openActionIdentifier,
            title: localizedOpenActionTitle(language: language),
            options: [.foreground]
        )
        return Set(
            [
                LingerNotificationCategory.decision,
                LingerNotificationCategory.runCompleted,
                LingerNotificationCategory.voiceReminder,
                LingerNotificationCategory.liveActivity,
            ].map { category in
                UNNotificationCategory(
                    identifier: category.rawValue,
                    actions: [openAction],
                    intentIdentifiers: [],
                    options: [.customDismissAction]
                )
            }
        )
    }

    public func configure(
        onTokenReady: @escaping @MainActor (String) async -> Void,
        onRemoteMessage: (@MainActor (NotificationRoutePayload) async -> Void)? = nil,
        onRouteTap: @escaping @MainActor (NotificationRoutePayload) -> Void,
        isQuietNow: @escaping @MainActor () -> Bool,
        language: AppLanguagePreference = .system,
        categoryRegistrar: NotificationCategoryRegistrar? = nil
    ) {
        self.onTokenReady = onTokenReady
        self.onRemoteMessage = onRemoteMessage
        self.onRouteTap = onRouteTap
        self.isQuietNowProvider = isQuietNow
        self.isConfigured = true
        if let categoryRegistrar {
            self.categoryRegistrar = categoryRegistrar
        } else if self.categoryRegistrar == nil {
            self.categoryRegistrar = { categories in
                UNUserNotificationCenter.current().setNotificationCategories(categories)
            }
        }
        registerNotificationCategories(language: language)
    }

    /// Re-registers localized notification categories only after `configure(...)` has run
    /// and when the resolved language code has changed since the last registration.
    public func refreshLocalizedCategoriesIfNeeded(language: AppLanguagePreference) {
        guard isConfigured, let registrar = categoryRegistrar else { return }
        let resolvedCode = language.resolvedCode
        guard lastRegisteredLanguageCode != resolvedCode else { return }
        lastRegisteredLanguageCode = resolvedCode
        registrar(Self.buildNotificationCategories(language: language))
    }

    /// Registers the core LingerX iOS notification categories (Pending Decisions, Run Updates, Voice Alerts, Live Activity).
    public func registerNotificationCategories(language: AppLanguagePreference = .system) {
        guard isConfigured, let registrar = categoryRegistrar else { return }
        lastRegisteredLanguageCode = language.resolvedCode
        registrar(Self.buildNotificationCategories(language: language))
    }

    public func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorizationStatus = settings.authorizationStatus
    }

    @discardableResult
    public func requestPermissionAndRegister() async -> Bool {
        do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(
                options: [.alert, .badge, .sound]
            )
            await refreshAuthorizationStatus()
            if granted {
                UIApplication.shared.registerForRemoteNotifications()
            }
            return granted
        } catch {
            lastRegistrationError = error.localizedDescription
            return false
        }
    }

    /// Called by `LingerAppDelegate` when Apple returns a raw APNs device token.
    public func didRegisterDeviceToken(_ tokenData: Data) {
        let hex = tokenData.map { String(format: "%02x", $0) }.joined()
        guard !hex.isEmpty else { return }
        deviceTokenHex = hex
        lastRegistrationError = nil
        let canonical = "apns:\(hex)"
        tokenLock.withLock { $0 = canonical }
        Task { [weak self] in
            await self?.onTokenReady?(canonical)
        }
    }

    public func didFailToRegisterForRemoteNotifications(_ error: any Error) {
        lastRegistrationError = error.localizedDescription
    }

    /// Decides foreground presentation options while honoring the user's Quiet Hours DND schedule.
    public func foregroundPresentationOptions() -> UNNotificationPresentationOptions {
        if isQuietNowProvider?() == true {
            return [.list]
        }
        return [.banner, .list, .sound, .badge]
    }

    /// Handles a notification tap (cold start or foreground/background resume) by parsing `userInfo`
    /// and passing it to the host-isolated route resolver.
    public func handleNotificationResponse(userInfo: [AnyHashable: Any]) {
        let payload = NotificationRoutePayload.parse(userInfo: userInfo)
        handleNotificationPayload(payload)
    }

    public func handleNotificationPayload(_ payload: NotificationRoutePayload) {
        onRouteTap?(payload)
    }

    public func handleRemoteNotificationPayload(_ payload: NotificationRoutePayload) async {
        await onRemoteMessage?(payload)
    }

    public func stashDeferredPayload(_ payload: NotificationRoutePayload) {
        deferredPayload = payload
    }

    public func consumeDeferredPayload() -> NotificationRoutePayload? {
        let pending = deferredPayload
        deferredPayload = nil
        return pending
    }

    public func clearDeferredPayload() {
        deferredPayload = nil
    }

    /// Schedules a local test alert with a valid decision deep-link payload for QA & settings verification.
    public func scheduleLocalTestAlert(hostId: String?, language: AppLanguagePreference) async -> Bool {
        let content = UNMutableNotificationContent()
        content.title = TownL10n.string("sdepth_push_test_notif_title", language: language)
        content.body = TownL10n.string("sdepth_push_test_notif_body", language: language)
        content.sound = .default
        content.categoryIdentifier = LingerNotificationCategory.decision.rawValue
        var info: [String: String] = [
            "category": LingerNotificationCategory.decision.rawValue,
            "deep_link": "lingerx://approval",
        ]
        if let hostId, !hostId.isEmpty {
            info["host_id"] = hostId
        }
        content.userInfo = info
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 1.0, repeats: false)
        let req = UNNotificationRequest(
            identifier: "linger.test.\(UUID().uuidString)",
            content: content,
            trigger: trigger
        )
        do {
            try await UNUserNotificationCenter.current().add(req)
            return true
        } catch {
            lastRegistrationError = error.localizedDescription
            return false
        }
    }
}
