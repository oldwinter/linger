// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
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
  clearDesktopNotificationPause,
  setDesktopNotificationPause,
} from "@/features/rooms/desktop-notification-pause";
import { voiceRiskyTarget } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { globalPinnedAndNotifTestMessages } from "@/features/rooms/sidebar-organization/global-pinned-and-notif-test.messages";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import k3bZhCnShard from "@/i18n/locales/lingerx/global-pinned-and-notif-test.zh-CN.json";

import {
  sendTestDesktopNotification,
  TEST_DESKTOP_NOTIFICATION_TAG,
} from "./desktop-notification-test";
import { DesktopNotificationsSettings } from "./desktop-notifications-settings";

interface FakeNotificationInstance {
  body?: string;
  close: ReturnType<typeof vi.fn>;
  onclick: ((this: Notification, ev: Event) => unknown) | null;
  onerror: ((this: Notification, ev: Event) => unknown) | null;
  options?: NotificationOptions;
  title: string;
}

function installFakeNotification({
  permission = "granted",
  requestPermission,
  throwOnConstruct = false,
}: {
  readonly permission?: NotificationPermission;
  readonly requestPermission?: () => Promise<NotificationPermission>;
  readonly throwOnConstruct?: boolean;
} = {}) {
  const instances: FakeNotificationInstance[] = [];
  let currentPermission = permission;

  class FakeNotification {
    static get permission(): NotificationPermission {
      return currentPermission;
    }

    static set permission(next: NotificationPermission) {
      currentPermission = next;
    }

    static requestPermission = vi.fn(async () => {
      if (requestPermission) {
        currentPermission = await requestPermission();
      }
      return currentPermission;
    });

    close = vi.fn();
    onclick: ((this: Notification, ev: Event) => unknown) | null = null;
    onerror: ((this: Notification, ev: Event) => unknown) | null = null;
    options?: NotificationOptions;
    title: string;

    constructor(title: string, options?: NotificationOptions) {
      if (throwOnConstruct) {
        throw new TypeError("Notification constructor blocked");
      }
      this.title = title;
      this.options = options;
      instances.push(this);
    }
  }

  vi.stubGlobal("Notification", FakeNotification);
  return {
    FakeNotification,
    instances,
    setPermission(next: NotificationPermission) {
      currentPermission = next;
    },
  };
}

function setDesktopPlatform(
  platform: "darwin" | "win32" | "linux" | undefined,
  showAndFocus?: () => Promise<void>,
) {
  const win = window as {
    lingerDesktop?: {
      platform?: string;
      window?: { showAndFocus?: () => Promise<void> };
    };
  };
  if (platform === undefined) {
    delete win.lingerDesktop;
  } else {
    win.lingerDesktop = {
      platform,
      ...(showAndFocus ? { window: { showAndFocus } } : {}),
    };
  }
}

beforeEach(() => {
  localStorage.clear();
  setDesktopPlatform(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setDesktopPlatform(undefined);
  resetLanguageForTest();
});

describe("sendTestDesktopNotification", () => {
  it("bypasses document.hasFocus(), omits tag on Linux, sets stable tag outside Linux, and focuses + closes on next tick on click", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
    const showAndFocus = vi.fn(async () => undefined);

    setDesktopPlatform("linux", showAndFocus);
    const { instances } = installFakeNotification({ permission: "granted" });

    const linuxResult = await sendTestDesktopNotification({
      body: "Test body",
      title: "Test title",
    });

    expect(linuxResult).toEqual({
      kind: "sent",
      permission: "granted",
      platform: "linux",
    });
    expect(instances).toHaveLength(1);
    expect(instances[0]!.options).toEqual({ body: "Test body" });
    expect("tag" in (instances[0]!.options ?? {})).toBe(false);

    // Click focuses the desktop window and defers close() to setTimeout(..., 0).
    instances[0]!.onclick?.call(
      instances[0] as unknown as Notification,
      new Event("click"),
    );
    expect(showAndFocus).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(instances[0]!.close).not.toHaveBeenCalled();

    vi.advanceTimersByTime(0);
    expect(instances[0]!.close).toHaveBeenCalledTimes(1);

    // Non-Linux includes the stable test notification tag.
    setDesktopPlatform("darwin");
    await sendTestDesktopNotification({
      body: "Mac body",
      title: "Mac title",
    });
    expect(instances[1]!.options?.tag).toBe(TEST_DESKTOP_NOTIFICATION_TAG);
  });
});

describe("DesktopNotificationsSettings test notification diagnostics (StrictMode)", () => {
  it("renders test button without voice-risk='never' in both embedded and card variants, preserves subsession toggle and arrival position setting, and covers all 6 diagnostic states in zh-CN", async () => {
    await act(() => setLanguage("zh-CN"));

    // 1. sent (embedded variant) + subsession switch & arrival position controls intact.
    setDesktopPlatform("darwin");
    const fake1 = installFakeNotification({ permission: "granted" });
    const { unmount: unmount1 } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-sent" embedded />
      </StrictMode>,
    );

    expect(
      screen.getByTestId("subsession-completion-notifications-switch"),
    ).toBeVisible();
    expect(
      screen.getByTestId("arrival-notification-position-group"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("desktop-notifications-test-result"),
    ).not.toBeInTheDocument();

    const sendBtn1 = screen.getByTestId("desktop-notifications-test-button");
    expect(sendBtn1).toHaveTextContent("\u6d4b\u8bd5\u901a\u77e5");
    expect(sendBtn1).not.toHaveAttribute("data-voice-risk", "never");
    expect(voiceRiskyTarget(sendBtn1, sendBtn1.textContent ?? "")).toBe(false);

    fireEvent.click(sendBtn1);
    const resultSent = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultSent).toHaveAttribute("role", "status");
    expect(resultSent).toHaveAttribute("aria-live", "polite");
    expect(resultSent).toHaveAttribute("data-diagnostic-kind", "sent");
    expect(resultSent).toHaveTextContent(
      "\u6d4b\u8bd5\u901a\u77e5\u5df2\u53d1\u9001",
    );
    expect(fake1.instances).toHaveLength(1);
    unmount1();

    // 2. sent_while_paused + formatted pause time + one-click Resume now (card variant).
    const pauseUntil = new Date(Date.now() + 3_600_000);
    setDesktopNotificationPause("acct-paused", pauseUntil);
    const { unmount: unmount2 } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-paused" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    const resultPaused = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultPaused).toHaveAttribute(
      "data-diagnostic-kind",
      "sent_while_paused",
    );
    expect(resultPaused).toHaveAttribute("role", "status");
    expect(resultPaused).toHaveAttribute("aria-live", "polite");
    const resumeBtn = screen.getByTestId("desktop-notifications-test-resume");
    expect(resumeBtn).toHaveTextContent("\u7ed3\u675f\u6682\u505c");
    expect(voiceRiskyTarget(resumeBtn, resumeBtn.textContent ?? "")).toBe(
      false,
    );
    fireEvent.click(resumeBtn);
    expect(
      screen.getByTestId("desktop-notifications-test-result"),
    ).toHaveAttribute("data-diagnostic-kind", "sent");
    expect(
      localStorage.getItem("desktop-notification-pause.v1:acct-paused"),
    ).toBeNull();
    unmount2();

    // 2b. External resume (outside diagnostic banner) also syncs sent_while_paused -> sent.
    setDesktopNotificationPause(
      "acct-paused-ext",
      new Date(Date.now() + 3_600_000),
    );
    const { unmount: unmount2b } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-paused-ext" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    await screen.findByTestId("desktop-notifications-test-resume");
    act(() => clearDesktopNotificationPause("acct-paused-ext"));
    expect(
      screen.getByTestId("desktop-notifications-test-result"),
    ).toHaveAttribute("data-diagnostic-kind", "sent");
    expect(
      screen.queryByTestId("desktop-notifications-test-resume"),
    ).not.toBeInTheDocument();
    unmount2b();

    // 3. permission_prompt_dismissed + Retry request.
    let promptAnswer: NotificationPermission = "default";
    installFakeNotification({
      permission: "default",
      requestPermission: async () => promptAnswer,
    });
    const { unmount: unmount3 } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-dismissed" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    const resultDismissed = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultDismissed).toHaveAttribute(
      "data-diagnostic-kind",
      "permission_prompt_dismissed",
    );
    const retryPermBtn = screen.getByTestId(
      "desktop-notifications-test-retry-permission",
    );
    expect(retryPermBtn).toHaveTextContent("\u91cd\u8bd5\u8bf7\u6c42");
    expect(voiceRiskyTarget(retryPermBtn, retryPermBtn.textContent ?? "")).toBe(
      false,
    );

    promptAnswer = "granted";
    fireEvent.click(retryPermBtn);
    await waitFor(() =>
      expect(
        screen.getByTestId("desktop-notifications-test-result"),
      ).toHaveAttribute("data-diagnostic-kind", "sent"),
    );
    unmount3();

    // 4. denied (macOS, Windows, Linux, Web guidance) + Recheck permission.
    setDesktopPlatform("darwin");
    const fakeDenied = installFakeNotification({ permission: "denied" });
    const { unmount: unmount4 } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-denied-mac" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    const resultDeniedMac = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultDeniedMac).toHaveAttribute("role", "alert");
    expect(resultDeniedMac).toHaveAttribute("data-diagnostic-kind", "denied");
    expect(resultDeniedMac).toHaveTextContent("macOS");
    expect(resultDeniedMac).toHaveTextContent("LingerX");

    fakeDenied.setPermission("granted");
    const recheckBtn = screen.getByTestId("desktop-notifications-test-recheck");
    expect(recheckBtn).toHaveTextContent(
      "\u91cd\u65b0\u68c0\u6d4b\u6743\u9650",
    );
    expect(voiceRiskyTarget(recheckBtn, recheckBtn.textContent ?? "")).toBe(
      false,
    );
    fireEvent.click(recheckBtn);
    expect(
      screen.getByTestId("desktop-notifications-test-result"),
    ).toHaveAttribute("data-diagnostic-kind", "recheck_granted");
    unmount4();

    // Windows denied guidance check.
    setDesktopPlatform("win32");
    installFakeNotification({ permission: "denied" });
    const { unmount: unmount4Win } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-denied-win" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    const resultDeniedWin = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultDeniedWin).toHaveTextContent("Windows");
    unmount4Win();

    // Web denied guidance check.
    setDesktopPlatform(undefined);
    installFakeNotification({ permission: "denied" });
    const { unmount: unmount4Web } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-denied-web" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    const resultDeniedWeb = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultDeniedWeb).toHaveAttribute("data-diagnostic-platform", "web");
    unmount4Web();

    // 5. blocked (constructor throws) + Retry.
    setDesktopPlatform(undefined);
    installFakeNotification({
      permission: "granted",
      throwOnConstruct: true,
    });
    const { unmount: unmount5 } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-blocked" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    const resultBlocked = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultBlocked).toHaveAttribute("role", "alert");
    expect(resultBlocked).toHaveAttribute("data-diagnostic-kind", "blocked");
    expect(
      screen.getByTestId("desktop-notifications-test-retry"),
    ).toHaveTextContent("\u91cd\u8bd5");
    const retryBtn = screen.getByTestId("desktop-notifications-test-retry");
    expect(voiceRiskyTarget(retryBtn, retryBtn.textContent ?? "")).toBe(false);
    unmount5();

    // 6. unsupported (Notification undefined).
    vi.stubGlobal("Notification", undefined);
    render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-unsupported" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    const resultUnsupported = await screen.findByTestId(
      "desktop-notifications-test-result",
    );
    expect(resultUnsupported).toHaveAttribute("role", "alert");
    expect(resultUnsupported).toHaveAttribute(
      "data-diagnostic-kind",
      "unsupported",
    );
  });

  it("enforces 1000ms anti-double-click cooldown (including same-tick clicks), resets on accountId switch, and guards stale onerror via generation token", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { instances } = installFakeNotification({ permission: "granted" });

    const { rerender, unmount } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-1" />
      </StrictMode>,
    );

    const btn = screen.getByTestId("desktop-notifications-test-button");
    // Same-tick synchronous double click only dispatches once.
    await act(async () => {
      fireEvent.click(btn);
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(instances).toHaveLength(1);
    expect(btn).toBeDisabled();

    // Click during 1000ms cooldown is ignored.
    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(instances).toHaveLength(1);

    // After 1000ms cooldown, button re-enables and can send again.
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(btn).toBeEnabled();

    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(instances).toHaveLength(2);
    expect(
      screen.getByTestId("desktop-notifications-test-result"),
    ).toHaveAttribute("data-diagnostic-kind", "sent");

    // Stale onerror from notification #1 MUST NOT overwrite newer #2 result!
    act(() => {
      instances[0]!.onerror?.call(
        instances[0] as unknown as Notification,
        new Event("error"),
      );
    });
    expect(
      screen.getByTestId("desktop-notifications-test-result"),
    ).toHaveAttribute("data-diagnostic-kind", "sent");

    // Current notification #2 onerror DOES transition to blocked.
    act(() => {
      instances[1]!.onerror?.call(
        instances[1] as unknown as Notification,
        new Event("error"),
      );
    });
    expect(
      screen.getByTestId("desktop-notifications-test-result"),
    ).toHaveAttribute("data-diagnostic-kind", "blocked");

    // Switching accountId resets diagnostic state, clears cooldown, and invalidates stale onerror.
    rerender(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-2" />
      </StrictMode>,
    );
    expect(
      screen.queryByTestId("desktop-notifications-test-result"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("desktop-notifications-test-button"),
    ).toBeEnabled();

    act(() => {
      instances[1]!.onerror?.call(
        instances[1] as unknown as Notification,
        new Event("error"),
      );
    });
    expect(
      screen.queryByTestId("desktop-notifications-test-result"),
    ).not.toBeInTheDocument();

    // Unmounting mid-cooldown cleans up timer and ignores late async onerror cleanly.
    await act(async () => {
      fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
      await Promise.resolve();
    });
    expect(instances).toHaveLength(3);
    unmount();
    act(() => {
      instances[2]!.onerror?.call(
        instances[2] as unknown as Notification,
        new Event("error"),
      );
      vi.advanceTimersByTime(1_000);
    });
  });

  it("keeps EN and zh-CN non-destructive K3b interactive labels out of voiceRiskyTarget()", async () => {
    const nonDestructiveKeys = [
      "pinSectionToTop",
      "unpinSectionFromTop",
      "pinnedSectionExpand",
      "pinnedSectionCollapse",
      "sendTestNotification",
      "testResultResumeNow",
      "testResultRetryPermission",
      "testResultRecheckPermission",
      "testResultRetry",
    ] as const;

    const zhShard = k3bZhCnShard.globalPinnedAndNotifTestLingerx;
    for (const key of nonDestructiveKeys) {
      const enLabel = globalPinnedAndNotifTestMessages[key].source.replace(
        "{name}",
        "Core Ops",
      );
      const zhLabel = zhShard[key].replace("{name}", "Core Ops");
      const probe = document.createElement("button");
      probe.textContent = enLabel;
      expect(
        voiceRiskyTarget(probe, enLabel),
        `EN label for ${key} ("${enLabel}") should not trigger voiceRiskyTarget`,
      ).toBe(false);
      probe.textContent = zhLabel;
      expect(
        voiceRiskyTarget(probe, zhLabel),
        `zh-CN label for ${key} should not trigger voiceRiskyTarget`,
      ).toBe(false);
    }

    // Verify rendered English button controls directly against voiceRiskyTarget().
    await setLanguage("en");
    installFakeNotification({ permission: "granted" });
    setDesktopNotificationPause(
      "acct-en-voice",
      new Date(Date.now() + 3_600_000),
    );
    const { unmount: unmountEn } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-en-voice" />
      </StrictMode>,
    );
    const enTestBtn = screen.getByTestId("desktop-notifications-test-button");
    expect(enTestBtn).toHaveTextContent("Test notification");
    expect(voiceRiskyTarget(enTestBtn, enTestBtn.textContent ?? "")).toBe(
      false,
    );
    fireEvent.click(enTestBtn);
    const enResumeBtn = await screen.findByTestId(
      "desktop-notifications-test-resume",
    );
    expect(enResumeBtn).toHaveTextContent("Resume now");
    expect(voiceRiskyTarget(enResumeBtn, enResumeBtn.textContent ?? "")).toBe(
      false,
    );
    unmountEn();

    // Verify rendered zh-CN button controls directly against voiceRiskyTarget().
    await setLanguage("zh-CN");
    setDesktopNotificationPause(
      "acct-zh-voice",
      new Date(Date.now() + 3_600_000),
    );
    const { unmount: unmountZh } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-zh-voice" />
      </StrictMode>,
    );
    const zhTestBtn = screen.getByTestId("desktop-notifications-test-button");
    expect(zhTestBtn).toHaveTextContent("\u6d4b\u8bd5\u901a\u77e5");
    expect(voiceRiskyTarget(zhTestBtn, zhTestBtn.textContent ?? "")).toBe(
      false,
    );
    fireEvent.click(zhTestBtn);
    const zhResumeBtn = await screen.findByTestId(
      "desktop-notifications-test-resume",
    );
    expect(zhResumeBtn).toHaveTextContent("\u7ed3\u675f\u6682\u505c");
    expect(voiceRiskyTarget(zhResumeBtn, zhResumeBtn.textContent ?? "")).toBe(
      false,
    );
    unmountZh();
  });

  it("P1-3: never locks Test button on A -> B -> A account switch during cooldown or in-flight sendTest", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    // Case 1: cooldown lockup on A -> B -> A
    const fake1 = installFakeNotification({ permission: "granted" });
    const { rerender, unmount } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-A" />
      </StrictMode>,
    );

    const btn = screen.getByTestId("desktop-notifications-test-button");
    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve();
    });
    expect(fake1.instances).toHaveLength(1);
    expect(btn).toBeDisabled();

    // Switch A -> B -> A while cooldown timer for A was active
    rerender(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-B" />
      </StrictMode>,
    );
    rerender(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-A" />
      </StrictMode>,
    );

    expect(
      screen.getByTestId("desktop-notifications-test-button"),
    ).toBeEnabled();
    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    expect(
      screen.getByTestId("desktop-notifications-test-button"),
    ).toBeEnabled();

    await act(async () => {
      fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
      await Promise.resolve();
    });
    expect(fake1.instances).toHaveLength(2);
    unmount();

    // Case 2: in-flight sendTest spinner lockup on A -> B -> A
    let resolvePerm!: (perm: NotificationPermission) => void;
    installFakeNotification({
      permission: "default",
      requestPermission: () =>
        new Promise<NotificationPermission>((resolve) => {
          resolvePerm = resolve;
        }),
    });

    const { rerender: rerender2, unmount: unmount2 } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-A" />
      </StrictMode>,
    );
    act(() => {
      fireEvent.click(screen.getByTestId("desktop-notifications-test-button"));
    });
    expect(
      screen.getByTestId("desktop-notifications-test-button"),
    ).toBeDisabled();

    rerender2(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-B" />
      </StrictMode>,
    );
    rerender2(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-A" />
      </StrictMode>,
    );

    expect(
      screen.getByTestId("desktop-notifications-test-button"),
    ).toBeEnabled();

    // Late resolution of stale request from prior A visit must NOT lock or mutate new state
    await act(async () => {
      resolvePerm("granted");
      await Promise.resolve();
    });
    expect(
      screen.getByTestId("desktop-notifications-test-button"),
    ).toBeEnabled();
    unmount2();
  });

  it("P2-2: closes notification even when focusDesktopWindow throws synchronously and blocks concurrent requestPermission calls", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const focusSpy = vi.spyOn(window, "focus").mockImplementation(() => {});
    const syncThrowWake = vi.fn(() => {
      throw new Error("preload bridge crashed synchronously");
    });
    setDesktopPlatform("darwin", syncThrowWake);

    const { instances } = installFakeNotification({ permission: "granted" });
    await sendTestDesktopNotification({ body: "Body", title: "Title" });
    expect(() =>
      instances[0]!.onclick?.call(
        instances[0] as unknown as Notification,
        new Event("click"),
      ),
    ).not.toThrow();
    expect(syncThrowWake).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(0);
    expect(instances[0]!.close).toHaveBeenCalledTimes(1);

    // Concurrent permission request guard: clicking Test disables Enable and prevents double requestPermission()
    let resolvePerm!: (perm: NotificationPermission) => void;
    const fakeDefault = installFakeNotification({
      permission: "default",
      requestPermission: () =>
        new Promise<NotificationPermission>((resolve) => {
          resolvePerm = resolve;
        }),
    });

    const { unmount } = render(
      <StrictMode>
        <DesktopNotificationsSettings accountId="acct-perm" />
      </StrictMode>,
    );

    const enableBtn = screen.getByRole("button", { name: /Enable/i });
    const testBtn = screen.getByTestId("desktop-notifications-test-button");
    expect(enableBtn).toBeEnabled();

    act(() => {
      fireEvent.click(testBtn);
    });
    expect(enableBtn).toBeDisabled();
    act(() => {
      fireEvent.click(enableBtn);
    });
    expect(
      fakeDefault.FakeNotification.requestPermission,
    ).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePerm("default");
      await Promise.resolve();
    });
    expect(enableBtn).toBeEnabled();

    // Same-tick double-click on Enable only invokes requestPermission once
    act(() => {
      fireEvent.click(enableBtn);
      fireEvent.click(enableBtn);
    });
    expect(
      fakeDefault.FakeNotification.requestPermission,
    ).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvePerm("granted");
      await Promise.resolve();
    });
    unmount();
  });
});
