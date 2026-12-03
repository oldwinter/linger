// Shows a main-process system notification without letting its click run
// inside the platform's native callback.
//
// On Linux, Electron delivers a notification click from libnotify's
// synchronous `activate_action`: Electron's handler emits "click" and then
// destroys its native notification, all while libnotify is still in the
// middle of dispatching the D-Bus ActionInvoked signal. Running app work
// there (opening a URL, starting an update, quitting) re-enters Electron and
// GLib from inside that callback, which crashed the app with SIGSEGV on KDE
// Plasma 6 (#1068). The click handler therefore runs on a later turn of the
// event loop, after the native callback has returned.
//
// A notification is also kept referenced until it is clicked, closed or
// fails. Electron documents that an unreferenced Notification can be
// garbage-collected while its toast is still on screen; the click is then
// dropped, and the native object is left without the JavaScript side that
// owns it.

export type NotificationEvent = "click" | "close" | "failed";

// The part of Electron's Notification used here.
export interface ShowableNotification {
  on(event: "click", listener: () => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "failed", listener: () => void): unknown;
  show(): void;
}

// Notifications shown and not yet clicked, closed or failed.
const live = new Set<ShowableNotification>();

export interface ShowNotificationOptions {
  // Runs once per notification, after the native click callback returned.
  readonly onClick?: () => void;
  // How the click is deferred; tests pass a synchronous queue.
  readonly defer?: (run: () => void) => void;
}

export function showNotification(
  notification: ShowableNotification,
  options: ShowNotificationOptions = {},
): ShowableNotification {
  const defer = options.defer ?? ((run) => void setImmediate(run));
  let clicked = false;
  const release = () => {
    live.delete(notification);
  };
  live.add(notification);
  notification.on("click", () => {
    // A desktop can report one activation more than once (the toast and its
    // entry in the notification history); act on the first only.
    if (clicked) return;
    clicked = true;
    defer(() => {
      release();
      options.onClick?.();
    });
  });
  notification.on("close", release);
  notification.on("failed", release);
  notification.show();
  return notification;
}

// For tests: how many notifications are still referenced.
export function liveNotificationCount(): number {
  return live.size;
}
