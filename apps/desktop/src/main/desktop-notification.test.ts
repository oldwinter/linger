import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import {
  liveNotificationCount,
  showNotification,
  type NotificationEvent,
} from "./desktop-notification.js";

// Stands in for Electron's Notification: "click" is emitted synchronously,
// the way Electron emits it from inside libnotify's activate_action.
class FakeNotification extends EventEmitter {
  shown = 0;
  show(): void {
    this.shown += 1;
  }
  fire(event: NotificationEvent): void {
    this.emit(event);
  }
}

describe("showNotification", () => {
  it("shows the notification", () => {
    const notice = new FakeNotification();
    showNotification(notice);
    expect(notice.shown).toBe(1);
    notice.fire("close");
  });

  it("does not run the click handler inside the native click callback (#1068)", () => {
    const queued: Array<() => void> = [];
    const onClick = vi.fn();
    const notice = new FakeNotification();
    showNotification(notice, { onClick, defer: (run) => queued.push(run) });

    notice.fire("click");
    // The native callback has not returned yet: nothing may have run.
    expect(onClick).not.toHaveBeenCalled();

    queued.splice(0).forEach((run) => run());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("defers to a later turn of the event loop by default", async () => {
    const onClick = vi.fn();
    const notice = new FakeNotification();
    showNotification(notice, { onClick });

    notice.fire("click");
    expect(onClick).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("acts on a repeated activation only once", () => {
    const queued: Array<() => void> = [];
    const onClick = vi.fn();
    const notice = new FakeNotification();
    showNotification(notice, { onClick, defer: (run) => queued.push(run) });

    notice.fire("click");
    notice.fire("click");
    queued.splice(0).forEach((run) => run());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("keeps the notification referenced until it is clicked, closed or fails", () => {
    const before = liveNotificationCount();
    const queued: Array<() => void> = [];

    const clicked = new FakeNotification();
    showNotification(clicked, { defer: (run) => queued.push(run) });
    const closed = new FakeNotification();
    showNotification(closed);
    const failed = new FakeNotification();
    showNotification(failed);
    expect(liveNotificationCount()).toBe(before + 3);

    clicked.fire("click");
    // Still referenced until the deferred click has run.
    expect(liveNotificationCount()).toBe(before + 3);
    queued.splice(0).forEach((run) => run());
    closed.fire("close");
    failed.fire("failed");
    expect(liveNotificationCount()).toBe(before);
  });
});
