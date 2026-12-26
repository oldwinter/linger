import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import {
  clearDesktopNotificationPauses,
  setDesktopNotificationPause,
} from "@/features/rooms/desktop-notification-pause";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import subsessionZhCN from "@/i18n/locales/lingerx/subsession-notifications.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { DesktopNotificationsSettings } from "./desktop-notifications-settings";

function stubNotification(
  permission: NotificationPermission,
  requestPermission?: () => Promise<NotificationPermission>,
) {
  vi.stubGlobal("Notification", { permission, requestPermission });
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetLanguageForTest();
});

describe("Desktop notifications setting", () => {
  it("says the browser cannot show notifications and offers nothing", () => {
    vi.stubGlobal("Notification", undefined);

    render(<DesktopNotificationsSettings />);

    expect(
      screen.getByRole("heading", { name: "Desktop notifications" }),
    ).toBeVisible();
    expect(
      screen.getByText(/cannot show desktop notifications/u),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Pause for 1 hour" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Pause until tomorrow morning" }),
    ).toBeNull();
  });

  it("offers Enable until the browser has decided and hides pause controls", () => {
    stubNotification("default");

    render(<DesktopNotificationsSettings />);

    expect(screen.getByText(/Notifications are off/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Enable" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Pause for 1 hour" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Pause until tomorrow morning" }),
    ).toBeNull();
  });

  it("says notifications are on once granted and offers no action", () => {
    stubNotification("granted");

    render(<DesktopNotificationsSettings />);

    expect(screen.getByText("Notifications are on.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  });

  it("explains how to allow blocked notifications without a dead action", () => {
    stubNotification("denied");

    render(<DesktopNotificationsSettings />);

    expect(
      screen.getByText(/Allow notifications for this site/u),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Pause for 1 hour" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Pause until tomorrow morning" }),
    ).toBeNull();
  });

  it("asks for permission and shows the answer in place", async () => {
    const requestPermission = vi.fn(async () => "granted" as const);
    stubNotification("default", requestPermission);

    render(<DesktopNotificationsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Enable" }));

    expect(await screen.findByText("Notifications are on.")).toBeVisible();
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  });

  it("keeps Enable when the browser refuses to answer", async () => {
    const requestPermission = vi.fn(() =>
      Promise.reject(new Error("blocked by policy")),
    );
    stubNotification("default", requestPermission);

    render(<DesktopNotificationsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Enable" }));

    await waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Enable" })).toBeVisible();
    expect(screen.getByText(/Notifications are off/u)).toBeVisible();
  });

  it("falls back to unsupported copy when Notification.permission is an unknown value", () => {
    stubNotification("future_state" as NotificationPermission);

    render(<DesktopNotificationsSettings />);

    expect(
      screen.getByText(/cannot show desktop notifications/u),
    ).toBeVisible();
  });

  it("renders as an embedded SettingRow without a standalone section card when embedded is true", async () => {
    const requestPermission = vi.fn(async () => "granted" as const);
    stubNotification("default", requestPermission);

    const { container } = render(
      <DesktopNotificationsSettings accountId="account-a" embedded />,
    );

    expect(container.querySelector("section")).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Desktop notifications" }),
    ).toBeNull();
    expect(screen.getByText("Desktop notifications")).toBeVisible();
    expect(screen.getByText(/Notifications are off/u)).toBeVisible();
    expect(
      screen.getByText(/Unread mentions in Rooms you are not looking at/u),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Enable" }));
    expect(await screen.findByText("Notifications are on.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Pause for 1 hour" }),
    ).toBeVisible();
  });
});

const pauseEnd = (iso: string) =>
  new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short",
  }).format(new Date(iso));

describe("Desktop notifications pause", () => {
  it("pauses for an hour and says when the pause ends", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 15, 9, 30));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    stubNotification("granted");

    render(<DesktopNotificationsSettings accountId="account-a" />);
    expect(
      screen.getByRole("button", { name: "Pause until tomorrow morning" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Pause for 1 hour" }));

    const until = new Date(2026, 10, 15, 10, 30).toISOString();
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(`Paused until ${pauseEnd(until)}.`);
    expect(within(status).getByText(pauseEnd(until))).toHaveAttribute(
      "datetime",
      until,
    );
    expect(screen.getByRole("button", { name: "Resume now" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Pause for 1 hour" }),
    ).toBeNull();
  });

  it("shows a stored pause on open and resumes it", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 15, 9, 30));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    stubNotification("granted");
    setDesktopNotificationPause("account-a", new Date(2026, 10, 15, 10, 30));

    render(<DesktopNotificationsSettings accountId="account-a" />);

    expect(screen.getByRole("status")).toHaveTextContent("Paused until");
    fireEvent.click(screen.getByRole("button", { name: "Resume now" }));

    expect(
      screen.getByRole("button", { name: "Pause for 1 hour" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume now" })).toBeNull();
    expect(
      localStorage.getItem("desktop-notification-pause.v1:account-a"),
    ).toBeNull();
  });

  it("returns to unpaused when this browser's preferences are cleared", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 15, 9, 30));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    stubNotification("granted");
    setDesktopNotificationPause("account-a", new Date(2026, 10, 15, 10, 30));

    render(<DesktopNotificationsSettings accountId="account-a" />);
    expect(screen.getByRole("button", { name: "Resume now" })).toBeVisible();

    act(() => clearDesktopNotificationPauses());

    expect(
      screen.getByRole("button", { name: "Pause for 1 hour" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume now" })).toBeNull();
    expect(
      localStorage.getItem("desktop-notification-pause.v1:account-a"),
    ).toBeNull();
  });

  it("formats the paused-until time using the active zh-CN locale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 15, 9, 30));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await setLanguage("zh-CN");
    stubNotification("granted");
    const target = new Date(2026, 10, 15, 10, 30);
    setDesktopNotificationPause("account-a", target);

    render(<DesktopNotificationsSettings accountId="account-a" />);

    const formatted = new Intl.DateTimeFormat("zh-CN", {
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      month: "short",
    }).format(target);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(
      `${zhCN.accountSettings.pausedUntil} ${formatted}${zhCN.accountSettings.pausedUntilEnd}`,
    );
    expect(within(status).getByText(formatted)).toHaveClass("tabular-nums");
  });
});

describe("Sub-session completion notifications setting", () => {
  it("defaults off with Everyday Mode EN and zh-CN copy and stays visible even when browser notifications are unsupported", async () => {
    vi.stubGlobal("Notification", undefined);

    const { rerender } = render(
      <DesktopNotificationsSettings accountId="account-sub" embedded />,
    );

    const toggle = screen.getByTestId(
      "subsession-completion-notifications-switch",
    );
    expect(toggle).toHaveAttribute("role", "switch");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByText("Sub-session completion notifications"),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Keep automatic background sub-tasks quiet when they finish or fail/u,
      ),
    ).toBeVisible();

    await setLanguage("zh-CN");
    rerender(<DesktopNotificationsSettings accountId="account-sub" embedded />);
    expect(
      screen.getByText(subsessionZhCN.subsessionNotifications.toggleLabel),
    ).toBeVisible();
    expect(
      screen.getByText(
        subsessionZhCN.subsessionNotifications.toggleDescription,
      ),
    ).toBeVisible();
  });

  it("persists toggles to TeamHub across remount and rolls back cleanly on save error", async () => {
    stubNotification("granted");
    const runtime = createTestTeamHubRuntime();
    const putBodies: Array<{ subsession_completion_notifications?: boolean }> =
      [];
    let persisted = false;
    let shouldFail = false;

    runtime.server
      .on("GET", "/v0/account/notification-preferences", () => ({
        subsession_completion_notifications: persisted,
      }))
      .on("PUT", "/v0/account/notification-preferences", ({ body }) => {
        if (shouldFail) {
          return teamHubErrorResponse(500, "INTERNAL_ERROR", "save failed");
        }
        const payload = (body ?? {}) as {
          subsession_completion_notifications?: boolean;
        };
        putBodies.push(payload);
        persisted = Boolean(payload.subsession_completion_notifications);
        return { subsession_completion_notifications: persisted };
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DesktopNotificationsSettings accountId="account-sub" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = screen.getByTestId(
      "subsession-completion-notifications-switch",
    );
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(putBodies).toEqual([
        { subsession_completion_notifications: true },
      ]),
    );
    expect(toggle).toHaveAttribute("aria-checked", "true");

    // Remount with a fresh QueryClient to simulate full reload/restart.
    unmount();
    const freshQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={freshQueryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DesktopNotificationsSettings accountId="account-sub" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const reloadedToggle = screen.getByTestId(
      "subsession-completion-notifications-switch",
    );
    await waitFor(() =>
      expect(reloadedToggle).toHaveAttribute("aria-checked", "true"),
    );

    // Server error rolls back the optimistic flip and shows an alert.
    shouldFail = true;
    fireEvent.click(reloadedToggle);
    expect(
      await screen.findByTestId("subsession-completion-notifications-error"),
    ).toBeVisible();
    expect(reloadedToggle).toHaveAttribute("aria-checked", "true");
  });

  it("prevents stale out-of-order PUT responses or errors from clobbering a newer toggle", async () => {
    stubNotification("granted");
    const runtime = createTestTeamHubRuntime();
    const pendingResolvers: Array<{
      reject: (error: Error) => void;
      resolve: (value: {
        subsession_completion_notifications: boolean;
      }) => void;
      value: boolean;
    }> = [];

    runtime.server
      .on("GET", "/v0/account/notification-preferences", () => ({
        subsession_completion_notifications: false,
      }))
      .on("PUT", "/v0/account/notification-preferences", ({ body }) => {
        const value = Boolean(
          (body as { subsession_completion_notifications?: boolean })
            ?.subsession_completion_notifications,
        );
        return new Promise((resolve, reject) => {
          pendingResolvers.push({ reject, resolve, value });
        });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { useAccountNotificationPreferences } =
      await import("./notification-preferences");
    const { renderHook } = await import("@testing-library/react");

    const { result } = renderHook(
      () => useAccountNotificationPreferences("account-race"),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              {children}
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        ),
      },
    );

    await waitFor(() =>
      expect(result.current.subsessionCompletionNotifications).toBe(false),
    );

    // Fire two overlapping mutations: req #1 (true, slow) then req #2 (false, fast).
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.setSubsessionCompletionNotifications(true);
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(1));

    act(() => {
      p2 = result.current.setSubsessionCompletionNotifications(false);
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(2));
    expect(result.current.subsessionCompletionNotifications).toBe(false);

    // Req #2 resolves first with false.
    await act(async () => {
      pendingResolvers[1]!.resolve({
        subsession_completion_notifications: false,
      });
      await p2;
    });
    expect(result.current.subsessionCompletionNotifications).toBe(false);

    // Stale Req #1 fails late: MUST NOT roll back or flash an error for the newer toggle!
    await act(async () => {
      pendingResolvers[0]!.reject(new Error("late timeout"));
      await p1;
    });
    expect(result.current.subsessionCompletionNotifications).toBe(false);
    expect(result.current.saveError).toBe(false);
    expect(result.current.saving).toBe(false);
  });
});
