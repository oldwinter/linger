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
  clearArrivalNotificationPositions,
  readArrivalNotificationPosition,
  writeArrivalNotificationPosition,
} from "@/features/rooms/arrival-notification-position";
import {
  clearDesktopNotificationPauses,
  setDesktopNotificationPause,
} from "@/features/rooms/desktop-notification-pause";
import { beginTeamHubSignOut } from "@/features/teamhub/teamhub-authentication";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import arrivalPositionZhCN from "@/i18n/locales/lingerx/arrival-notification-position.zh-CN.json";
import subsessionZhCN from "@/i18n/locales/lingerx/subsession-notifications.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  clearAccountPreferenceKeys,
  storedPreferenceKeys,
} from "@/lib/local-preference-keys";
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
  clearArrivalNotificationPositions();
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
        /Off by default to keep automatic background sub-tasks quiet/u,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Turn on to receive completion and failure notifications; approvals and questions always notify immediately/u,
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

  it("serializes rapid toggles so PUT requests never race on the server and stale failures do not clobber a newer desired state", async () => {
    stubNotification("granted");
    const runtime = createTestTeamHubRuntime();
    let inFlight = 0;
    let maxConcurrent = 0;
    let serverValue = false;
    const sentValues: boolean[] = [];
    const pendingResolvers: Array<{
      reject: (error: Error) => void;
      resolve: (value: {
        subsession_completion_notifications: boolean;
      }) => void;
      value: boolean;
    }> = [];

    runtime.server
      .on("GET", "/v0/account/notification-preferences", () => ({
        subsession_completion_notifications: serverValue,
      }))
      .on("PUT", "/v0/account/notification-preferences", ({ body }) => {
        const value = Boolean(
          (body as { subsession_completion_notifications?: boolean })
            ?.subsession_completion_notifications,
        );
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        sentValues.push(value);
        return new Promise((resolve, reject) => {
          pendingResolvers.push({
            reject: (error) => {
              inFlight -= 1;
              reject(error);
            },
            resolve: (result) => {
              inFlight -= 1;
              serverValue = result.subsession_completion_notifications;
              resolve(result);
            },
            value,
          });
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

    // Rapid double-click: toggle true, then toggle back false while PUT #1 is still in flight.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.setSubsessionCompletionNotifications(true);
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(1));

    act(() => {
      p2 = result.current.setSubsessionCompletionNotifications(false);
    });
    // UI updates optimistically immediately, and PUT #2 is queued (NOT sent concurrently).
    expect(result.current.subsessionCompletionNotifications).toBe(false);
    expect(pendingResolvers).toHaveLength(1);
    expect(maxConcurrent).toBe(1);

    // Stale PUT #1 fails late: MUST NOT roll back or flash saveError; instead it flushes PUT #2 (false).
    await act(async () => {
      pendingResolvers[0]!.reject(new Error("late timeout"));
      await p1;
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(2));
    expect(pendingResolvers[1]!.value).toBe(false);
    expect(result.current.saveError).toBe(false);
    expect(result.current.saving).toBe(true);

    // PUT #2 resolves -> client and server converge to false.
    await act(async () => {
      pendingResolvers[1]!.resolve({
        subsession_completion_notifications: false,
      });
      await p2;
    });
    expect(sentValues).toEqual([true, false]);
    expect(maxConcurrent).toBe(1);
    expect(serverValue).toBe(false);
    expect(result.current.subsessionCompletionNotifications).toBe(false);
    expect(result.current.saveError).toBe(false);
    expect(result.current.saving).toBe(false);
  });

  it("coalesces rapid repeated toggles while a PUT is in flight so final server state matches the latest choice", async () => {
    stubNotification("granted");
    const runtime = createTestTeamHubRuntime();
    let inFlight = 0;
    let maxConcurrent = 0;
    let serverValue = false;
    const sentValues: boolean[] = [];
    const pendingResolvers: Array<() => void> = [];

    runtime.server
      .on("GET", "/v0/account/notification-preferences", () => ({
        subsession_completion_notifications: serverValue,
      }))
      .on("PUT", "/v0/account/notification-preferences", ({ body }) => {
        const value = Boolean(
          (body as { subsession_completion_notifications?: boolean })
            ?.subsession_completion_notifications,
        );
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        sentValues.push(value);
        return new Promise((resolve) => {
          pendingResolvers.push(() => {
            inFlight -= 1;
            serverValue = value;
            resolve({ subsession_completion_notifications: value });
          });
        });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { useAccountNotificationPreferences } =
      await import("./notification-preferences");
    const { renderHook } = await import("@testing-library/react");

    const { result } = renderHook(
      () => useAccountNotificationPreferences("account-rapid"),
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

    // Toggle #1 (false -> true): dispatches PUT #1.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    let p3!: Promise<void>;
    let p4!: Promise<void>;
    act(() => {
      p1 = result.current.setSubsessionCompletionNotifications(true);
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(1));
    expect(result.current.subsessionCompletionNotifications).toBe(true);

    // Rapid toggles while PUT #1 is in flight: false -> true -> false.
    // All intermediate values coalesce so at most one follow-up PUT (false) is sent.
    act(() => {
      p2 = result.current.setSubsessionCompletionNotifications(false);
      p3 = result.current.setSubsessionCompletionNotifications(true);
      p4 = result.current.setSubsessionCompletionNotifications(false);
    });
    expect(result.current.subsessionCompletionNotifications).toBe(false);
    expect(pendingResolvers).toHaveLength(1);
    expect(maxConcurrent).toBe(1);

    // Complete PUT #1 -> flush loop sends exactly one follow-up PUT with final desired false.
    await act(async () => {
      pendingResolvers[0]!();
      await p1;
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(2));
    expect(sentValues).toEqual([true, false]);

    await act(async () => {
      pendingResolvers[1]!();
      await Promise.all([p2, p3, p4]);
    });
    expect(maxConcurrent).toBe(1);
    expect(serverValue).toBe(false);
    expect(result.current.subsessionCompletionNotifications).toBe(false);
    expect(result.current.saveError).toBe(false);
    expect(result.current.saving).toBe(false);
  });

  it("does not resurrect localStorage or dispatch follow-up PUTs when an in-flight PUT resolves or rejects after sign-out", async () => {
    stubNotification("granted");
    const runtime = createTestTeamHubRuntime();
    const pendingResolvers: Array<{
      reject: (error: Error) => void;
      resolve: (value: {
        subsession_completion_notifications: boolean;
      }) => void;
    }> = [];

    runtime.server
      .on("GET", "/v0/account/notification-preferences", () => ({
        subsession_completion_notifications: false,
      }))
      .on("PUT", "/v0/account/notification-preferences", () => {
        return new Promise((resolve, reject) => {
          pendingResolvers.push({ reject, resolve });
        });
      });

    const { useAccountNotificationPreferences } =
      await import("./notification-preferences");
    const { renderHook } = await import("@testing-library/react");

    // 1. In-flight PUT resolves AFTER sign-out clears localStorage, with a queued follow-up toggle.
    const queryClientResolve = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result: res1, unmount: unmount1 } = renderHook(
      () => useAccountNotificationPreferences("account-logout-resolve"),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClientResolve}>
            <TeamHubRuntimeProvider runtime={runtime}>
              {children}
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        ),
      },
    );
    await waitFor(() =>
      expect(res1.current.subsessionCompletionNotifications).toBe(false),
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = res1.current.setSubsessionCompletionNotifications(true);
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(1));
    act(() => {
      p2 = res1.current.setSubsessionCompletionNotifications(false);
    });

    // Sign out clears account preferences and unmounts settings.
    const endSignOut1 = beginTeamHubSignOut();
    clearAccountPreferenceKeys();
    queryClientResolve.clear();
    unmount1();
    endSignOut1();

    expect(
      storedPreferenceKeys([
        ACCOUNT_PREFERENCE_KEY_PREFIXES.subsessionCompletionNotifications,
      ]),
    ).toEqual([]);

    // Late resolution MUST NOT resurrect localStorage or dispatch a second PUT!
    await act(async () => {
      pendingResolvers[0]!.resolve({
        subsession_completion_notifications: true,
      });
      await Promise.all([p1, p2]);
    });
    expect(pendingResolvers).toHaveLength(1);
    expect(
      storedPreferenceKeys([
        ACCOUNT_PREFERENCE_KEY_PREFIXES.subsessionCompletionNotifications,
      ]),
    ).toEqual([]);

    // 2. In-flight PUT rejects AFTER sign-out clears localStorage.
    const queryClientReject = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result: res2, unmount: unmount2 } = renderHook(
      () => useAccountNotificationPreferences("account-logout-reject"),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClientReject}>
            <TeamHubRuntimeProvider runtime={runtime}>
              {children}
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        ),
      },
    );
    await waitFor(() =>
      expect(res2.current.subsessionCompletionNotifications).toBe(false),
    );

    let p3!: Promise<void>;
    act(() => {
      p3 = res2.current.setSubsessionCompletionNotifications(true);
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(2));

    const endSignOut2 = beginTeamHubSignOut();
    clearAccountPreferenceKeys();
    queryClientReject.clear();
    unmount2();
    endSignOut2();

    // Late rejection MUST NOT write rollback value back into localStorage!
    await act(async () => {
      pendingResolvers[1]!.reject(new Error("aborted on logout"));
      await p3;
    });
    expect(
      storedPreferenceKeys([
        ACCOUNT_PREFERENCE_KEY_PREFIXES.subsessionCompletionNotifications,
      ]),
    ).toEqual([]);
  });

  it("aborts in-flight flush without resurrecting storage when accountId switches mid-flight", async () => {
    stubNotification("granted");
    const runtime = createTestTeamHubRuntime();
    const pendingResolvers: Array<() => void> = [];

    runtime.server
      .on("GET", "/v0/account/notification-preferences", () => ({
        subsession_completion_notifications: false,
      }))
      .on("PUT", "/v0/account/notification-preferences", () => {
        return new Promise((resolve) => {
          pendingResolvers.push(() =>
            resolve({ subsession_completion_notifications: true }),
          );
        });
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { useAccountNotificationPreferences } =
      await import("./notification-preferences");
    const { renderHook } = await import("@testing-library/react");

    const { rerender, result } = renderHook(
      ({ accountId }: { accountId: string }) =>
        useAccountNotificationPreferences(accountId),
      {
        initialProps: { accountId: "account-first" },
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

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.setSubsessionCompletionNotifications(true);
    });
    await waitFor(() => expect(pendingResolvers).toHaveLength(1));
    act(() => {
      p2 = result.current.setSubsessionCompletionNotifications(false);
    });

    // Switch account mid-flight and clear prior account's storage.
    rerender({ accountId: "account-second" });
    clearAccountPreferenceKeys();

    await act(async () => {
      pendingResolvers[0]!();
      await Promise.all([p1, p2]);
    });

    // Prior account's storage must stay empty and no follow-up PUT should fire.
    expect(pendingResolvers).toHaveLength(1);
    expect(
      localStorage.getItem(
        `${ACCOUNT_PREFERENCE_KEY_PREFIXES.subsessionCompletionNotifications}account-first`,
      ),
    ).toBeNull();
  });
});

describe("Arrival notification position setting", () => {
  it("defaults to Top right, persists changes across remount, supports keyboard navigation, and stays visible when browser notifications are unsupported", () => {
    vi.stubGlobal("Notification", undefined);

    const { unmount } = render(
      <DesktopNotificationsSettings accountId="account-pos" embedded />,
    );

    const group = screen.getByRole("radiogroup", {
      name: "Notification position",
    });
    const topRight = within(group).getByRole("radio", { name: "Top right" });
    const bottomBanner = within(group).getByRole("radio", {
      name: "Bottom banner",
    });

    expect(topRight).toHaveAttribute("aria-checked", "true");
    expect(topRight).toHaveAttribute("tabindex", "0");
    expect(bottomBanner).toHaveAttribute("aria-checked", "false");
    expect(bottomBanner).toHaveAttribute("tabindex", "-1");

    // Keyboard ArrowRight switches immediately and moves focus.
    topRight.focus();
    fireEvent.keyDown(topRight, { key: "ArrowRight" });
    expect(bottomBanner).toHaveAttribute("aria-checked", "true");
    expect(document.activeElement).toBe(bottomBanner);
    expect(readArrivalNotificationPosition("account-pos")).toBe("bottom");

    // Remounting preserves the persisted choice.
    unmount();
    render(<DesktopNotificationsSettings accountId="account-pos" embedded />);
    const reloadedGroup = screen.getByRole("radiogroup", {
      name: "Notification position",
    });
    expect(
      within(reloadedGroup).getByRole("radio", { name: "Bottom banner" }),
    ).toHaveAttribute("aria-checked", "true");

    // Clicking Top right switches back immediately.
    fireEvent.click(
      within(reloadedGroup).getByRole("radio", { name: "Top right" }),
    );
    expect(
      within(reloadedGroup).getByRole("radio", { name: "Top right" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(readArrivalNotificationPosition("account-pos")).toBe("top-right");
  });

  it("falls back safely to Top right on invalid stored value and localizes in zh-CN", async () => {
    localStorage.setItem(
      `${ACCOUNT_PREFERENCE_KEY_PREFIXES.arrivalNotificationPosition}account-zh`,
      "invalid-value",
    );
    await setLanguage("zh-CN");

    render(<DesktopNotificationsSettings accountId="account-zh" embedded />);

    const group = screen.getByRole("radiogroup", {
      name: arrivalPositionZhCN.arrivalNotificationPosition.label,
    });
    expect(
      screen.getByText(
        arrivalPositionZhCN.arrivalNotificationPosition.description,
      ),
    ).toBeVisible();
    const topRight = within(group).getByRole("radio", {
      name: arrivalPositionZhCN.arrivalNotificationPosition.topRight,
    });
    const bottomBanner = within(group).getByRole("radio", {
      name: arrivalPositionZhCN.arrivalNotificationPosition.bottomBanner,
    });
    expect(topRight).toHaveAttribute("aria-checked", "true");
    expect(bottomBanner).toHaveAttribute("aria-checked", "false");

    act(() => {
      writeArrivalNotificationPosition("account-zh", "bottom");
    });
    expect(bottomBanner).toHaveAttribute("aria-checked", "true");
  });
});
