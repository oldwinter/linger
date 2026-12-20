import LingerDomain
import LingerFeatures
import UIKit
import UserNotifications

/// Bridges UIKit APNs device-token registration and `UNUserNotificationCenterDelegate`
/// foreground presentation & notification tap routing into `APNsNotificationManager`.
@MainActor
public final class LingerAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    public weak var apnsManager: APNsNotificationManager?

    public func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    public func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        apnsManager?.didRegisterDeviceToken(deviceToken)
    }

    public func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: any Error
    ) {
        apnsManager?.didFailToRegisterForRemoteNotifications(error)
    }

    public func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any]
    ) async -> UIBackgroundFetchResult {
        let payload = NotificationRoutePayload.parse(userInfo: userInfo)
        await apnsManager?.handleRemoteNotificationPayload(payload)
        return .newData
    }

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        await MainActor.run {
            self.apnsManager?.foregroundPresentationOptions() ?? [.banner, .list, .sound]
        }
    }

    public nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let payload = NotificationRoutePayload.parse(userInfo: response.notification.request.content.userInfo)
        await MainActor.run {
            self.apnsManager?.handleNotificationPayload(payload)
        }
    }
}
