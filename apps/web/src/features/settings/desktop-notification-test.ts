import {
  desktopPlatform,
  focusDesktopWindow,
  type DesktopPlatform,
} from "@/app/desktop-shell";

import {
  desktopNotificationPermission,
  requestDesktopNotificationPermission,
  type DesktopNotificationPermission,
} from "./desktop-notification-permission";

export type DesktopNotificationTestPlatform = DesktopPlatform | "web";

export type DesktopNotificationTestDiagnosticKind =
  | "sent"
  | "sent_while_paused"
  | "permission_prompt_dismissed"
  | "denied"
  | "blocked"
  | "unsupported";

export interface DesktopNotificationTestResult {
  readonly kind: DesktopNotificationTestDiagnosticKind;
  readonly pausedUntil?: string;
  readonly permission: DesktopNotificationPermission;
  readonly platform: DesktopNotificationTestPlatform;
}

export interface SendTestDesktopNotificationOptions {
  readonly body: string;
  readonly onAsyncBlocked?: () => void;
  readonly pausedUntil?: string;
  readonly title: string;
}

/** Stable tag used outside Linux Desktop so repeated test cards coalesce cleanly. */
export const TEST_DESKTOP_NOTIFICATION_TAG = "lingerx-test-notification";

export function resolveDesktopNotificationTestPlatform(): DesktopNotificationTestPlatform {
  return desktopPlatform() ?? "web";
}

/**
 * Dispatches an explicit user-initiated test desktop notification and returns a
 * structured 6-state diagnostic result.
 *
 * - Intentionally bypasses `document.hasFocus()` so testing works while the
 *   Settings window is in the foreground.
 * - Omits `tag` on Linux Desktop (`desktopPlatform() === "linux"`) where
 *   Electron's libnotify bridge maps non-empty tags to `replaces_id` GQuarks.
 * - Focuses the desktop window on click and closes the notification cleanly on
 *   the next macrotask (`setTimeout(() => notification.close(), 0)`).
 */
export async function sendTestDesktopNotification({
  body,
  onAsyncBlocked,
  pausedUntil,
  title,
}: SendTestDesktopNotificationOptions): Promise<DesktopNotificationTestResult> {
  const platform = resolveDesktopNotificationTestPlatform();

  if (typeof Notification === "undefined") {
    return {
      kind: "unsupported",
      permission: "unsupported",
      platform,
    };
  }

  let permission = desktopNotificationPermission();
  if (permission === "unsupported") {
    return {
      kind: "unsupported",
      permission,
      platform,
    };
  }

  if (permission === "denied") {
    return {
      kind: "denied",
      permission,
      platform,
    };
  }

  if (permission === "default") {
    permission = await requestDesktopNotificationPermission();
    if (permission === "unsupported") {
      return {
        kind: "unsupported",
        permission,
        platform,
      };
    }
    if (permission === "denied") {
      return {
        kind: "denied",
        permission,
        platform,
      };
    }
    if (permission !== "granted") {
      return {
        kind: "permission_prompt_dismissed",
        permission,
        platform,
      };
    }
  } else if (permission !== "granted") {
    return {
      kind: "unsupported",
      permission: "unsupported",
      platform,
    };
  }

  const options: NotificationOptions =
    platform === "linux"
      ? { body }
      : {
          body,
          tag: TEST_DESKTOP_NOTIFICATION_TAG,
        };

  let notification: Notification;
  try {
    notification = new Notification(title, options);
  } catch {
    return {
      kind: "blocked",
      permission: "granted",
      platform,
    };
  }

  notification.onclick = () => {
    try {
      focusDesktopWindow();
    } catch {
      // Ensure notification cleanup still runs even if focusing throws synchronously.
    }
    setTimeout(() => {
      try {
        notification.close();
      } catch {
        // Ignore OS notifications already dismissed by the platform shell.
      }
    }, 0);
  };

  notification.onerror = () => {
    onAsyncBlocked?.();
  };

  if (pausedUntil) {
    return {
      kind: "sent_while_paused",
      pausedUntil,
      permission: "granted",
      platform,
    };
  }

  return {
    kind: "sent",
    permission: "granted",
    platform,
  };
}
