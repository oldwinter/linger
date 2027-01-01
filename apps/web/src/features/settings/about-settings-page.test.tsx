import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { lazy, StrictMode } from "react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopAboutInfo,
  DesktopChangelogFeed,
  DesktopUpdatePreferencesPatch,
  DesktopUpdateState,
} from "@/features/auth/desktop-update";
import { DesktopUpdateEntry } from "@/features/desktop-update/desktop-update-entry";
import { DESKTOP_UPDATE_PANEL_OPEN_EVENT } from "@/features/desktop-update/desktop-update-panel-trigger";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { getTranslation, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  AboutSettingsPage,
  buildTroubleshootingSummary,
  formatDaemonStatus,
  formatLastErrorCategory,
} from "./about-settings-page";

function sampleAboutInfo(
  overrides: Partial<DesktopAboutInfo> = {},
): DesktopAboutInfo {
  return {
    shellVersion: "0.3.12",
    appVersion: "0.3.12",
    electronVersion: "36.1.0",
    nodeVersion: "22.14.0",
    chromeVersion: "136.0.0",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.4.0",
    isPackaged: true,
    channel: "stable",
    autoCheckUpdates: true,
    updateCheckIntervalMinutes: 60,
    autoDownloadUpdates: true,
    autoInstallUpdatesWhenIdle: true,
    updateFeedUrl: "https://github.com/oldwinter/linger/releases",
    defaultUpdateFeedUrl: "https://github.com/oldwinter/linger/releases",
    updateFeedFromEnv: false,
    serverUrl: "http://127.0.0.1:8080",
    serverMode: "local",
    computerId: "comp_local_1",
    installId: "inst_abc_123",
    daemonRuntime: "ready",
    daemonBridge: "connected",
    activeOperations: 0,
    paths: {
      userData: "/Users/tester/Library/Application Support/LingerX",
      configFile:
        "/Users/tester/Library/Application Support/LingerX/config.json",
      logsDir: "/Users/tester/Library/Application Support/LingerX/logs",
      updatesDir: "/Users/tester/Library/Application Support/LingerX/updates",
      localHome: "/Users/tester/.lingerx",
    },
    updateDiagnostics: {
      lastCheckedAt: "2026-12-09T09:00:00.000Z",
      lastSucceededAt: "2026-12-09T09:00:01.000Z",
      lastChannel: "stable",
      lastManifestUrl:
        "https://github.com/oldwinter/linger/releases/download/desktop-channel-stable/manifest.json",
      consecutiveFailures: 0,
      suppressedFailures: 0,
      escalated: false,
    },
    canRestartApp: true,
    ...overrides,
  };
}

function renderAboutPage() {
  const runtime = createTestTeamHubRuntime();
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <AboutSettingsPage />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

let restoreShowModal: (() => void) | undefined;

beforeEach(() => {
  const originalShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.open = true;
    this.querySelector<HTMLElement>("button:not(:disabled), input")?.focus();
  };
  restoreShowModal = () => {
    HTMLDialogElement.prototype.showModal = originalShowModal;
  };
});

afterEach(async () => {
  restoreShowModal?.();
  restoreShowModal = undefined;
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
  await setLanguage("en");
});

describe("AboutSettingsPage", () => {
  it("names all 13 compact actions by safe target before and after returning from Evolution Atlas", async () => {
    const info = sampleAboutInfo();
    const revealPath = vi.fn().mockResolvedValue(undefined);
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    const fallback = vi.spyOn(window, "open").mockReturnValue(null);
    vi.stubGlobal("lingerDesktop", {
      about: { getInfo: async () => info, revealPath, openExternal },
    });
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId/settings/about",
          element: <AboutSettingsPage />,
        },
        {
          path: "/t/:tenantId/evolution",
          element: <div data-testid="evolution-atlas-page" />,
        },
      ],
      { initialEntries: ["/t/tenant-1/settings/about"] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
          <ExperimentalFeaturesProvider accountId="test">
            <RouterProvider router={router} />
          </ExperimentalFeaturesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const open = "Open";
    const copy = "Copy";
    const copied = "Copied";
    const openName = (title: string) => `Open ${title}`;
    const copyName = (action: string, title: string) =>
      `${action} ${title} path`;
    const { userData, logsDir, localHome, updatesDir } = info.paths;
    const folders = [
      ["config", "Config folder", userData],
      ["logs", "Logs folder", logsDir],
      ["localHome", "Local data folder", localHome],
      ["updates", "Updates cache", updatesDir],
    ] as const;
    const links = [
      ["upstream", "Open the Upstream Linger repository"],
      ["license", "Open the Open Source License (Section 1(b))"],
      ["notice", "Open the Third-Party & Asset Notices"],
      ["repo", "Open LingerX GitHub repository"],
      ["releases", "Open Releases & downloads"],
    ] as const;
    const button = (name: string) => screen.getByRole("button", { name });

    async function expectActions() {
      await screen.findByText(logsDir);
      expect(screen.queryByRole("button", { name: open })).toBeNull();
      expect(screen.queryByRole("button", { name: copy })).toBeNull();
      expect(button("Copy troubleshooting info")).toBeEnabled();
      const targets = new Set<HTMLElement>();
      for (const [, name] of links) targets.add(button(name));
      for (const [, title] of folders) {
        targets.add(button(openName(title)));
        targets.add(button(copyName(copy, title)));
      }
      expect(targets.size).toBe(13);
      for (const target of targets) {
        expect(target).toBeEnabled();
        expect([copy, open]).toContain(target.textContent);
      }
    }

    await expectActions();
    fireEvent.click(button("Evolution Atlas"));
    await screen.findByTestId("evolution-atlas-page");
    await act(() => router.navigate(-1));
    await expectActions();
    for (const [key, title, path] of folders) {
      fireEvent.click(button(openName(title)));
      expect(revealPath).toHaveBeenLastCalledWith(key);
      fireEvent.click(button(copyName(copy, title)));
      expect(writeText).toHaveBeenLastCalledWith(path);
      expect(
        await screen.findByRole("button", { name: copyName(copied, title) }),
      ).toHaveTextContent(copied);
    }
    for (const [key, name] of links) {
      fireEvent.click(button(name));
      expect(openExternal).toHaveBeenLastCalledWith(key);
    }
    expect(revealPath).toHaveBeenCalledTimes(4);
    expect(writeText).toHaveBeenCalledTimes(4);
    expect(openExternal).toHaveBeenCalledTimes(5);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("omits both actions for unavailable directories", async () => {
    const info = sampleAboutInfo();
    vi.stubGlobal("lingerDesktop", {
      about: {
        getInfo: async () => ({
          ...info,
          paths: { ...info.paths, localHome: "" },
        }),
      },
    });
    renderAboutPage();
    const section = within(
      await screen.findByTestId("about-directories-and-data"),
    );
    expect(section.getAllByRole("button")).toHaveLength(6);
    expect(section.queryByText("Local data folder")).toBeNull();
  });

  it("renders browser mode gracefully and copies troubleshooting details when reporting a problem", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(
      async () => undefined,
    );
    defineGlobalProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    renderAboutPage();

    expect(
      screen.getByRole("heading", { level: 1, name: "About" }),
    ).toBeVisible();
    expect(screen.getByText("Web browser")).toBeVisible();
    expect(screen.queryByText("Directories & Data")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy troubleshooting info" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]?.[0]).toContain("LingerX Web (browser)");

    fireEvent.click(screen.getByRole("button", { name: "Report a problem" }));
    await waitFor(() =>
      expect(openSpy).toHaveBeenCalledWith(
        "https://github.com/oldwinter/linger/issues",
        "_blank",
        "noopener,noreferrer",
      ),
    );
  });

  it("manages release channels, update policies, manual download state, local directories, and restart in Desktop", async () => {
    let currentInfo = sampleAboutInfo();
    let onStateCb: ((next: DesktopUpdateState) => void) | undefined;
    const setPreferences = vi.fn(
      async (patch: DesktopUpdatePreferencesPatch) => {
        currentInfo = {
          ...currentInfo,
          ...(patch.channel ? { channel: patch.channel } : {}),
          ...(patch.autoCheckUpdates !== undefined
            ? { autoCheckUpdates: patch.autoCheckUpdates }
            : {}),
          ...(patch.updateCheckIntervalMinutes !== undefined
            ? {
                updateCheckIntervalMinutes: patch.updateCheckIntervalMinutes,
              }
            : {}),
          ...(patch.autoDownloadUpdates !== undefined
            ? { autoDownloadUpdates: patch.autoDownloadUpdates }
            : {}),
          ...(patch.autoInstallUpdatesWhenIdle !== undefined
            ? {
                autoInstallUpdatesWhenIdle: patch.autoInstallUpdatesWhenIdle,
              }
            : {}),
          ...(patch.updateMirrorUrl !== undefined
            ? { updateMirrorUrl: patch.updateMirrorUrl ?? undefined }
            : {}),
          ...(patch.updateFeedUrl !== undefined
            ? { customUpdateFeedUrl: patch.updateFeedUrl ?? undefined }
            : {}),
        };
        return currentInfo;
      },
    );
    const check = vi.fn(async () => undefined);
    const download = vi.fn(async () => undefined);
    const revealPath = vi.fn(async () => undefined);
    const openExternal = vi.fn(async () => undefined);
    const restartApp = vi.fn(async () => undefined);
    const saveDiagnostics = vi.fn(async () => undefined);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      diagnostics: { save: saveDiagnostics },
      about: {
        getInfo: vi.fn(async () => currentInfo),
        revealPath,
        openExternal,
        restartApp,
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          onStateCb = cb;
          return () => {
            onStateCb = undefined;
          };
        },
        check,
        download,
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();

    expect(await screen.findByText("v0.3.12")).toBeVisible();
    expect(
      await screen.findByText("macOS · arm64 · Desktop app"),
    ).toBeVisible();

    const exportDiagnostics = screen.getByRole("button", {
      name: "Save diagnostics",
    });
    expect(exportDiagnostics).toHaveClass("border-border");
    expect(exportDiagnostics.querySelector("svg")).not.toBeNull();
    fireEvent.click(exportDiagnostics);
    await waitFor(() => expect(saveDiagnostics).toHaveBeenCalledTimes(1));

    // Switch channel from Stable -> Daily.
    const channelGroup = screen.getByRole("radiogroup", {
      name: "Update channel",
    });
    expect(
      within(channelGroup).getByRole("radio", { name: "Stable" }),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(channelGroup).getByRole("radio", { name: "Daily" }));
    expect(
      await screen.findByText(/One version a day at 04:00 CST/i),
    ).toBeVisible();
    expect(setPreferences).toHaveBeenCalledWith({ channel: "daily" });

    // Toggle automatic background download off.
    const autoDownloadSwitch = screen.getByRole("switch", {
      name: "Download updates automatically",
    });
    fireEvent.click(autoDownloadSwitch);
    await waitFor(() => expect(autoDownloadSwitch).not.toBeChecked());
    expect(setPreferences).toHaveBeenCalledWith({
      autoDownloadUpdates: false,
    });

    // Emit a manual-download available update and verify Download button triggers download().
    act(() => {
      onStateCb?.({
        kind: "available",
        version: "0.3.15",
        downloadPending: true,
        packageSize: 42 * 1024 * 1024,
      });
    });
    const dlButton = await screen.findByRole("button", {
      name: "Download update (42.0 MB)",
    });
    fireEvent.click(dlButton);
    await waitFor(() => expect(download).toHaveBeenCalledOnce());

    // Open Logs folder via safe enum IPC.
    fireEvent.click(screen.getByRole("button", { name: "Open Logs folder" }));
    await waitFor(() => expect(revealPath).toHaveBeenCalledWith("logs"));

    // Restart app button sits in the dedicated hero action bar with secondary styling and invokes about.restartApp().
    const heroActions = screen.getByTestId("about-hero-actions");
    const restartBtn = within(heroActions).getByRole("button", {
      name: "Restart app",
    });
    expect(restartBtn).toHaveClass("sm:ml-auto");
    expect(restartBtn).toHaveClass("border");
    fireEvent.click(restartBtn);
    await waitFor(() => expect(restartApp).toHaveBeenCalledOnce());
  });

  it("re-enables the Restart app button without error when the busy confirmation dialog is cancelled", async () => {
    const restartApp = vi.fn(async () => false);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => sampleAboutInfo()),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp,
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        download: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => sampleAboutInfo()),
      },
    };
    renderAboutPage();

    const heroActions = await screen.findByTestId("about-hero-actions");
    const restartBtn = await within(heroActions).findByRole("button", {
      name: "Restart app",
    });
    fireEvent.click(restartBtn);
    await waitFor(() => expect(restartApp).toHaveBeenCalledOnce());
    await waitFor(() => expect(restartBtn).not.toBeDisabled());
    expect(restartBtn).toHaveTextContent("Restart app");
    expect(
      screen.queryByText(
        "Could not restart LingerX. Try quitting and reopening.",
      ),
    ).toBeNull();
  });

  it("formats a structured secret-free troubleshooting summary", () => {
    const text = buildTroubleshootingSummary({
      aboutInfo: sampleAboutInfo({
        updateDiagnostics: {
          lastCheckedAt: "2026-12-09T09:00:00.000Z",
          consecutiveFailures: 2,
          suppressedFailures: 0,
          escalated: false,
          lastErrorCategory: "timeout",
          lastErrorHost: "github.com",
          lastError: "Request timed out",
        },
      }),
      updateState: { kind: "failed", error: "Request timed out" },
      language: "zh-CN",
    });
    expect(text).toContain("LingerX Desktop 0.3.12");
    expect(text).toContain("Channel: stable");
    expect(text).toContain("Platform: darwin arm64");
    expect(text).toContain("category=timeout");
    expect(text).toContain("Language: zh-CN");
  });

  it.each([
    ["stopped", "\u5df2\u505c\u6b62", "Stopped"],
    ["starting", "\u542f\u52a8\u4e2d", "Starting"],
    ["ready", "\u5c31\u7eea", "Ready"],
    ["draining", "\u6392\u7a7a\u4e2d", "Draining"],
    ["crashed", "\u5df2\u5d29\u6e83", "Crashed"],
  ] as const)(
    "localizes daemon runtime status %s in Chinese and English",
    async (status, zhStatus, enStatus) => {
      await setLanguage("zh-CN");
      expect(
        formatDaemonStatus(status, "online", "zh-CN", getTranslation().t),
      ).toBe(`${zhStatus}\uFF08\u5728\u7EBF\uFF09`);
      await setLanguage("en");
      expect(
        formatDaemonStatus(status, "online", "en", getTranslation().t),
      ).toBe(`${enStatus} (Online)`);
    },
  );

  it.each([
    ["online", "\u5728\u7ebf", "Online"],
    ["offline", "\u79bb\u7ebf", "Offline"],
    ["connecting", "\u8fde\u63a5\u4e2d", "Connecting"],
    ["reconnecting", "\u91cd\u65b0\u8fde\u63a5\u4e2d", "Reconnecting"],
    ["disconnected", "\u5df2\u65ad\u5f00", "Disconnected"],
    ["disabled", "\u5df2\u7981\u7528", "Disabled"],
  ] as const)(
    "localizes daemon bridge status %s in Chinese and English",
    async (status, zhStatus, enStatus) => {
      await setLanguage("zh-CN");
      expect(
        formatDaemonStatus("ready", status, "zh-CN", getTranslation().t),
      ).toBe(`\u5C31\u7EEA\uFF08${zhStatus}\uFF09`);
      await setLanguage("en");
      expect(
        formatDaemonStatus("ready", status, "en", getTranslation().t),
      ).toBe(`Ready (${enStatus})`);
    },
  );

  it.each([
    ["timeout", "\u8d85\u65f6", "Timeout"],
    ["dns", "DNS", "DNS"],
    ["http_403", "HTTP 403", "HTTP 403"],
    ["http_4xx", "HTTP 4xx", "HTTP 4xx"],
    ["http_5xx", "HTTP 5xx", "HTTP 5xx"],
    [
      "redirect_blocked",
      "\u91cd\u5b9a\u5411\u88ab\u963b\u6b62",
      "Redirect blocked",
    ],
    ["restricted_ip", "\u53d7\u9650 IP", "Restricted IP"],
    ["tls", "TLS", "TLS"],
    ["network", "\u7f51\u7edc", "Network"],
    ["manifest", "\u6e05\u5355", "Manifest"],
    ["http", "HTTP", "HTTP"],
    ["verification", "\u9a8c\u8bc1", "Verification"],
    ["unknown", "\u672a\u77e5", "Unknown"],
  ] as const)(
    "localizes last error category %s in Chinese and English",
    async (category, zhCategory, enCategory) => {
      await setLanguage("zh-CN");
      expect(formatLastErrorCategory(category, getTranslation().t)).toBe(
        zhCategory,
      );
      await setLanguage("en");
      expect(formatLastErrorCategory(category, getTranslation().t)).toBe(
        enCategory,
      );
    },
  );

  it("keeps unknown diagnostic values unchanged and omits an absent error category", async () => {
    await setLanguage("zh-CN");
    expect(
      formatDaemonStatus(
        "new-runtime",
        "new-bridge",
        "zh-CN",
        getTranslation().t,
      ),
    ).toBe("new-runtime\uFF08new-bridge\uFF09");
    expect(formatLastErrorCategory("new-category", getTranslation().t)).toBe(
      "new-category",
    );
    for (const value of ["constructor", "toString", "__proto__"]) {
      expect(
        formatDaemonStatus(value, value, "zh-CN", getTranslation().t),
      ).toBe(`${value}\uFF08${value}\uFF09`);
      expect(formatLastErrorCategory(value, getTranslation().t)).toBe(value);
    }
    expect(
      formatLastErrorCategory(undefined, getTranslation().t),
    ).toBeUndefined();
  });

  it.each([
    ["auth_failed", "\u8ba4\u8bc1\u5931\u8d25"],
    ["identity_conflict", "\u8eab\u4efd\u51b2\u7a81"],
    ["upgrade_required", "\u9700\u8981\u5347\u7ea7"],
  ] as const)(
    "renders the Chinese daemon bridge status %s in About diagnostics",
    async (bridge, expectedBridge) => {
      await setLanguage("zh-CN");
      vi.stubGlobal("lingerDesktop", {
        about: {
          getInfo: vi
            .fn()
            .mockResolvedValue(sampleAboutInfo({ daemonBridge: bridge })),
          revealPath: vi.fn().mockResolvedValue(undefined),
          openExternal: vi.fn().mockResolvedValue(undefined),
          restartApp: vi.fn().mockResolvedValue(undefined),
        },
      });
      renderAboutPage();
      fireEvent.click(
        await screen.findByText(zhCN.aboutSettings.technicalDetailsSummary),
      );
      expect(
        await screen.findByText(`\u5c31\u7eea\uFF08${expectedBridge}\uFF09`),
      ).toBeVisible();
    },
  );

  it.each([
    ["timeout", "\u8d85\u65f6"],
    ["dns", "DNS"],
    ["http_403", "HTTP 403"],
    ["redirect_blocked", "\u91cd\u5b9a\u5411\u88ab\u963b\u6b62"],
    ["restricted_ip", "\u53d7\u9650 IP"],
    ["tls", "TLS"],
    ["manifest", "\u6e05\u5355"],
  ] as const)(
    "renders the Chinese last error category %s in About diagnostics",
    async (category, expectedCategory) => {
      await setLanguage("zh-CN");
      vi.stubGlobal("lingerDesktop", {
        about: {
          getInfo: vi.fn().mockResolvedValue(
            sampleAboutInfo({
              updateDiagnostics: {
                ...sampleAboutInfo().updateDiagnostics,
                lastError: "demo error",
                lastErrorCategory: category,
              },
            }),
          ),
          revealPath: vi.fn().mockResolvedValue(undefined),
          openExternal: vi.fn().mockResolvedValue(undefined),
          restartApp: vi.fn().mockResolvedValue(undefined),
        },
      });
      renderAboutPage();
      fireEvent.click(
        await screen.findByText(zhCN.aboutSettings.technicalDetailsSummary),
      );
      expect(
        await screen.findByTitle(`${expectedCategory} · demo error`),
      ).toBeVisible();
    },
  );

  it("mounts the update guard report and rollback panel inside About when available", async () => {
    const info = sampleAboutInfo({ channel: "daily" });
    const getGuardReport = vi.fn().mockResolvedValue({
      currentVersion: "0.3.12",
      shellVersion: "0.3.12",
      channel: "daily",
      upgradedFrom: "0.3.11",
      daemonTelemetry: {
        attached: true,
        detachedDaemonsKept: 1,
        keptActiveOperations: 0,
        pendingBinaryRotation: false,
        autoResumedTasks: 0,
      },
      rollback: {
        available: true,
        rollbackSafe: true,
        targetVersion: "0.3.11",
        bundleVerified: true,
      },
      history: [],
    });

    (window as unknown as Record<string, unknown>).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn().mockResolvedValue(info),
        revealPath: vi.fn().mockResolvedValue(undefined),
        openExternal: vi.fn().mockResolvedValue(undefined),
        restartApp: vi.fn().mockResolvedValue(undefined),
      },
      update: {
        state: vi.fn().mockResolvedValue({ kind: "idle" }),
        onState: () => () => {},
        check: vi.fn().mockResolvedValue(undefined),
        install: vi.fn().mockResolvedValue(undefined),
        setPreferences: vi.fn().mockResolvedValue(info),
        getGuardReport,
        rollbackToPreviousVersion: vi.fn().mockResolvedValue({
          ok: true,
          fromVersion: "0.3.12",
          toVersion: "0.3.11",
          scope: "web",
        }),
      },
    };

    render(<AboutSettingsPage />);

    expect(
      await screen.findByTestId("desktop-update-time-machine"),
    ).toBeVisible();
    expect(getGuardReport).toHaveBeenCalledOnce();
    expect(screen.getByTestId("desktop-updates-rollback-btn")).toBeEnabled();
  });

  it("distinguishes check failures from download/install failures in About status and troubleshooting summary", async () => {
    const info = sampleAboutInfo({
      shellVersion: "0.7.0",
      appVersion: "0.7.0",
      channel: "latest",
    });
    const checkFailedState: DesktopUpdateState = {
      kind: "failed",
      phase: "check",
      error:
        "Error: Refusing direct update connection to restricted IP address",
    };
    const downloadFailedState: DesktopUpdateState = {
      kind: "failed",
      phase: "download",
      version: "0.8.0",
      error: "HTTP 503",
    };

    const checkSummary = buildTroubleshootingSummary({
      aboutInfo: info,
      updateState: checkFailedState,
      language: "en",
    });
    expect(checkSummary).toContain(
      "Update state: check_failed (Error: Refusing direct update connection to restricted IP address)",
    );

    const downloadSummary = buildTroubleshootingSummary({
      aboutInfo: info,
      updateState: downloadFailedState,
      language: "en",
    });
    expect(downloadSummary).toContain(
      "Update state: failed (0.8.0) (HTTP 503)",
    );

    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    (window as unknown as Record<string, unknown>).lingerDesktop = {
      version: "0.7.0",
      platform: "darwin",
      about: {
        getInfo: vi.fn().mockResolvedValue(info),
        revealPath: vi.fn().mockResolvedValue(undefined),
        openExternal: vi.fn().mockResolvedValue(undefined),
        restartApp: vi.fn().mockResolvedValue(undefined),
      },
      update: {
        getState: vi.fn().mockResolvedValue(checkFailedState),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {};
        },
        check: vi.fn().mockResolvedValue(undefined),
        install: vi.fn().mockResolvedValue(undefined),
        setPreferences: vi.fn().mockResolvedValue(info),
      },
    };

    renderAboutPage();
    expect(
      await screen.findByText(
        "Update check failed: Error: Refusing direct update connection to restricted IP address",
      ),
    ).toBeVisible();

    act(() => {
      pushState?.(downloadFailedState);
    });
    expect(await screen.findByText("Update failed: HTTP 503")).toBeVisible();
  });

  it("opens the release changelog dialog directly on What's new without triggering checkForUpdates, while Check for updates still checks without opening the changelog", async () => {
    const info = sampleAboutInfo({
      shellVersion: "0.10.4",
      appVersion: "0.10.4",
      channel: "latest",
    });
    const changelogFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-21T00:00:00Z",
      releases: [
        {
          version: "0.11.0",
          publishedAt: "2026-12-21",
          zh: {
            headline: "v0.11.0 ZH headline",
            highlights: [
              { title: "v0.11.0 ZH feature", summary: "ZH feature details" },
            ],
            fixes: ["v0.11.0 ZH fix"],
          },
          en: {
            headline: "v0.11.0 EN headline",
            highlights: [
              { title: "v0.11.0 EN feature", summary: "EN feature details" },
            ],
            fixes: ["v0.11.0 EN fix"],
          },
        },
        {
          version: "0.10.4",
          publishedAt: "2026-12-20",
          zh: {
            headline: "v0.10.4 ZH maintenance",
            highlights: [],
            fixes: ["v0.10.4 ZH sandbox fix"],
          },
          en: {
            headline: "v0.10.4 EN maintenance",
            highlights: [],
            fixes: ["v0.10.4 EN sandbox fix"],
          },
        },
        {
          version: "0.10.3",
          publishedAt: "2026-12-19",
          zh: {
            headline: "v0.10.3 ZH older release",
            highlights: [],
            fixes: ["v0.10.3 ZH historical fix"],
          },
          en: {
            headline: "v0.10.3 EN older release",
            highlights: [],
            fixes: ["v0.10.3 EN historical fix"],
          },
        },
      ],
    };

    const listeners = new Set<(next: DesktopUpdateState) => void>();
    const check = vi.fn(async () => {
      for (const cb of listeners) cb({ kind: "checking" });
      for (const cb of listeners) cb({ kind: "idle" });
    });
    const getChangelog = vi.fn(async () => changelogFeed);
    const openExternal = vi.fn(async () => undefined);
    const updatePanelEvents = vi.fn();
    window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, updatePanelEvents);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.10.4",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal,
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.10.4",
          appVersion: "0.10.4",
          channel: "latest" as const,
          lastSeenChangelogVersion: "0.10.4",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        check,
        install: vi.fn(async () => undefined),
        getChangelog,
        markChangelogSeen: vi.fn(async () => ({})),
        setPreferences: vi.fn(async () => info),
      },
    };

    const runtime = createTestTeamHubRuntime();
    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-1/settings/about"]}>
              <Routes>
                <Route
                  element={
                    <>
                      <DesktopUpdateEntry />
                      <AboutSettingsPage />
                    </>
                  }
                  path="/t/:tenantId/settings/about"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByText("v0.10.4")).toBeVisible();
      expect(
        await screen.findByText(
          "You are up to date on the Every version channel.",
        ),
      ).toBeVisible();

      const heroActions = screen.getByTestId("about-hero-actions");
      const exploreFooter = screen.getByTestId("about-explore-footer");
      const wrappedBtn =
        within(exploreFooter).getByTestId("about-open-wrapped");
      const whatsNewBtn = within(heroActions).getByTestId(
        "about-open-changelog",
      );
      // What's new uses a distinct document icon instead of colliding with Wrapped's SparklesIcon.
      expect(whatsNewBtn.querySelector("svg")?.innerHTML).not.toBe(
        wrappedBtn.querySelector("svg")?.innerHTML,
      );

      // Clicking What's new opens the changelog dialog and NEVER calls check() or triggers the update toast.
      fireEvent.click(whatsNewBtn);
      const changelogDialog = await screen.findByTestId(
        "about-changelog-dialog",
      );
      expect(changelogDialog).toBeVisible();
      expect(
        await within(changelogDialog).findByText("v0.10.4 EN sandbox fix"),
      ).toBeVisible();
      expect(check).not.toHaveBeenCalled();
      expect(updatePanelEvents).not.toHaveBeenCalled();
      expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
      expect(getChangelog).toHaveBeenCalledOnce();

      // Expanding a historical entry displays its details cleanly.
      const olderEntry = within(changelogDialog).getByTestId(
        "about-changelog-release-0.10.3",
      );
      fireEvent.click(within(olderEntry).getByRole("button"));
      expect(
        within(olderEntry).getByText("v0.10.3 EN historical fix"),
      ).toBeVisible();

      // Footer View all releases invokes host.about.openExternal("releases").
      fireEvent.click(screen.getByTestId("about-changelog-view-all"));
      await waitFor(() =>
        expect(openExternal).toHaveBeenCalledWith("releases"),
      );

      // Close the changelog dialog.
      fireEvent.click(screen.getByTestId("about-changelog-close"));
      await waitFor(() =>
        expect(screen.queryByTestId("about-changelog-dialog")).toBeNull(),
      );

      // Clicking Check for updates triggers check() and does NOT open the changelog dialog.
      const checkBtn = within(heroActions).getByRole("button", {
        name: "Check for updates",
      });
      fireEvent.click(checkBtn);
      await waitFor(() => expect(check).toHaveBeenCalledOnce());
      expect(screen.queryByTestId("about-changelog-dialog")).toBeNull();
    } finally {
      window.removeEventListener(
        DESKTOP_UPDATE_PANEL_OPEN_EVENT,
        updatePanelEvents,
      );
    }
  });

  it("gracefully displays latest available release notes with a fallback notice when the installed patch version is not listed separately", async () => {
    await setLanguage("zh-CN");
    const info = sampleAboutInfo({
      shellVersion: "0.10.5",
      appVersion: "0.10.5",
      channel: "latest",
    });
    const check = vi.fn(async () => undefined);
    const getChangelog = vi.fn(
      async (): Promise<DesktopChangelogFeed> => ({
        schema: 1,
        generatedAt: "2026-12-20T00:00:00Z",
        releases: [
          {
            version: "0.10.4",
            publishedAt: "2026-12-20",
            zh: {
              headline: "v0.10.4 sandbox fix release",
              highlights: [],
              fixes: ["v0.10.4 fallback fix line"],
            },
            en: {
              headline: "v0.10.4 sandbox fix release",
              highlights: [],
              fixes: ["v0.10.4 fallback fix line"],
            },
          },
        ],
      }),
    );

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.10.5",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check,
        install: vi.fn(async () => undefined),
        getChangelog,
        setPreferences: vi.fn(async () => info),
      },
    };

    renderAboutPage();
    const whatsNewBtn = await screen.findByRole("button", {
      name: zhCN.aboutSettings.whatsNew,
    });
    fireEvent.click(whatsNewBtn);

    const dialog = await screen.findByTestId("about-changelog-dialog");
    expect(
      await within(dialog).findByTestId("about-changelog-fallback-notice"),
    ).toHaveTextContent("v0.10.5");
    expect(
      within(dialog).getByTestId("about-changelog-fallback-notice"),
    ).toHaveTextContent("v0.10.4");
    expect(within(dialog).getByText("v0.10.4 fallback fix line")).toBeVisible();
    expect(check).not.toHaveBeenCalled();
  });

  it("opens the bundled changelog dialog in Web browser mode without desktop bridges", async () => {
    renderAboutPage();
    const heroActions = screen.getByTestId("about-hero-actions");
    const whatsNewBtn = within(heroActions).getByRole("button", {
      name: "What's new",
    });
    fireEvent.click(whatsNewBtn);

    const dialog = await screen.findByTestId("about-changelog-dialog");
    expect(
      await within(dialog).findByTestId("about-changelog-list"),
    ).toBeVisible();
    expect(
      within(dialog).getByTestId("about-changelog-release-0.10.4"),
    ).toBeVisible();
  });

  it("delivers adjacent inline feedback for all four Check for updates states (checking, up-to-date, check failed + retry, new version found + modal)", async () => {
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    let resolveCheck!: () => void;
    const check = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const openPanelListener = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener(
      "linger:open-desktop-update-panel",
      openPanelListener,
    );

    const info = sampleAboutInfo({
      appVersion: "0.10.3",
      shellVersion: "0.10.3",
    });
    (window as unknown as Record<string, unknown>).lingerDesktop = {
      version: "0.10.3",
      platform: "darwin",
      about: {
        getInfo: vi.fn().mockResolvedValue(info),
        revealPath: vi.fn().mockResolvedValue(undefined),
        openExternal: vi.fn().mockResolvedValue(undefined),
        restartApp: vi.fn().mockResolvedValue(undefined),
      },
      update: {
        getState: vi.fn().mockResolvedValue({ kind: "idle" as const }),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {};
        },
        check,
        download: vi.fn().mockResolvedValue(undefined),
        openDownloadPage: vi.fn().mockResolvedValue(undefined),
        install: vi.fn().mockResolvedValue(undefined),
        setPreferences: vi.fn().mockResolvedValue(info),
      },
    };

    try {
      renderAboutPage();
      const heroActions = await screen.findByTestId("about-hero-actions");
      const checkBtn = await within(heroActions).findByRole("button", {
        name: "Check for updates",
      });

      // 1. Checking state: button disables & shows checking copy; duplicate click ignored.
      fireEvent.click(checkBtn);
      expect(check).toHaveBeenCalledTimes(1);
      expect(checkBtn).toBeDisabled();
      expect(checkBtn).toHaveTextContent("Checking for updates…");
      fireEvent.click(checkBtn);
      expect(check).toHaveBeenCalledTimes(1);

      // 2. Up-to-date state: adjacent status card confirms version + check time cleanly.
      act(() => {
        pushState?.({ kind: "idle" });
        resolveCheck();
      });
      const statusCard = await screen.findByTestId("about-update-status");
      await waitFor(() =>
        expect(statusCard).toHaveAttribute("data-check-result", "up-to-date"),
      );
      expect(statusCard).toHaveTextContent("You're up to date (v0.10.3)");
      expect(statusCard).toHaveTextContent(/Checked at/i);
      expect(openPanelListener).not.toHaveBeenCalled();

      // 3. Check-failed state: adjacent error card shows readable reason + quick inline Retry.
      fireEvent.click(
        within(heroActions).getByRole("button", { name: "Check for updates" }),
      );
      act(() => {
        pushState?.({
          kind: "failed",
          phase: "check",
          errorKind: "network",
          error: "read ECONNRESET",
        });
        resolveCheck();
      });
      const failedCard = await screen.findByTestId("about-update-status");
      expect(failedCard).toHaveAttribute("data-check-result", "failed");
      expect(failedCard).toHaveTextContent(
        "Update check failed: read ECONNRESET",
      );
      const inlineRetry = within(failedCard).getByRole("button", {
        name: "Try again",
      });
      expect(inlineRetry).toBeVisible();
      await waitFor(() => expect(inlineRetry).toBeEnabled());

      // 4. New version found: automatically triggers modal open AND renders prominent upgrade card.
      fireEvent.click(inlineRetry);
      act(() => {
        pushState?.({
          kind: "ready",
          version: "0.10.4",
          scope: "shell",
          action: "restart-app",
        });
        resolveCheck();
      });
      const upgradeCard = await screen.findByTestId(
        "about-update-upgrade-card",
      );
      expect(upgradeCard).toHaveTextContent("Update ready: LingerX 0.10.4");
      expect(
        within(upgradeCard).getByRole("button", { name: "Update now" }),
      ).toBeVisible();
      expect(
        within(upgradeCard).getByRole("button", { name: "View details" }),
      ).toBeVisible();
      expect(openPanelListener).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(
        "linger:open-desktop-update-panel",
        openPanelListener,
      );
    }
  });

  it("elevates Check for updates as primary hero action and collapses technical disclosures in Everyday Mode", async () => {
    const info = sampleAboutInfo();
    vi.stubGlobal("lingerDesktop", {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    });
    const everydayValue = {
      simple: true,
      mode: "simple" as const,
      choose: vi.fn(),
      ComposerTools: () => null,
      rooms: [],
      pending: 0,
      busy: false,
      openSearch: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      direct: false,
      inChat: false,
    } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;

    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider value={everydayValue}>
            <MemoryRouter initialEntries={["/t/tenant-1/settings/about"]}>
              <Routes>
                <Route
                  element={<AboutSettingsPage />}
                  path="/t/:tenantId/settings/about"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const heroActions = await screen.findByTestId("about-hero-actions");
    const heroButtons = within(heroActions).getAllByRole("button");
    expect(heroButtons[0]).toHaveTextContent("Check for updates");
    expect(within(heroActions).queryByTestId("about-open-wrapped")).toBeNull();
    expect(
      within(screen.getByTestId("about-explore-footer")).getByTestId(
        "about-open-wrapped",
      ),
    ).toBeVisible();

    const diagDisclosure = await screen.findByTestId<HTMLDetailsElement>(
      "about-everyday-diagnostics-disclosure",
    );
    const dirsDisclosure = await screen.findByTestId<HTMLDetailsElement>(
      "about-everyday-directories-disclosure",
    );
    const linksDisclosure = await screen.findByTestId<HTMLDetailsElement>(
      "about-everyday-links-disclosure",
    );
    expect(diagDisclosure.open).toBe(false);
    expect(dirsDisclosure.open).toBe(false);
    expect(linksDisclosure.open).toBe(false);
  });

  it("discards stale out-of-order channel switch responses and deduplicates identical in-flight preference patches", async () => {
    const baseInfo = sampleAboutInfo({ channel: "stable" });
    let resolveDaily!: (info: DesktopAboutInfo) => void;
    let resolveLatest!: (info: DesktopAboutInfo) => void;
    const setPreferences = vi.fn((patch: DesktopUpdatePreferencesPatch) => {
      if (patch.channel === "daily") {
        return new Promise<DesktopAboutInfo>((resolve) => {
          resolveDaily = resolve;
        });
      }
      if (patch.channel === "latest") {
        return new Promise<DesktopAboutInfo>((resolve) => {
          resolveLatest = resolve;
        });
      }
      return Promise.resolve(baseInfo);
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => baseInfo),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();
    const channelGroup = await screen.findByRole("radiogroup", {
      name: "Update channel",
    });
    const dailyRadio = within(channelGroup).getByRole("radio", {
      name: "Daily",
    });
    const latestRadio = within(channelGroup).getByRole("radio", {
      name: "Every version",
    });

    // Same-tick clicks before React commits disabled state: duplicate Daily is
    // deduplicated, then Every version supersedes Daily.
    act(() => {
      dailyRadio.click();
      dailyRadio.click();
      latestRadio.click();
    });
    expect(setPreferences).toHaveBeenCalledTimes(2);
    expect(setPreferences).toHaveBeenNthCalledWith(1, { channel: "daily" });
    expect(setPreferences).toHaveBeenNthCalledWith(2, { channel: "latest" });
    expect(dailyRadio).toBeDisabled();
    expect(latestRadio).toBeDisabled();

    // Newer Every version resolves first -> UI reflects Every version.
    await act(async () => {
      resolveLatest({ ...baseInfo, channel: "latest" });
    });
    expect(latestRadio).toHaveAttribute("aria-checked", "true");
    expect(dailyRadio).toHaveAttribute("aria-checked", "false");

    // Stale Daily response arrives late -> must NOT overwrite Every version.
    await act(async () => {
      resolveDaily({ ...baseInfo, channel: "daily" });
    });
    expect(latestRadio).toHaveAttribute("aria-checked", "true");
    expect(dailyRadio).toHaveAttribute("aria-checked", "false");
  });

  it("renders About cleanly without crashing when updateDiagnostics, paths, and time-machine history contain null values", async () => {
    const nullishAboutInfo = {
      ...sampleAboutInfo(),
      updateDiagnostics: null,
      paths: null,
      rollbackNotice: null,
    } as unknown as DesktopAboutInfo;

    const getGuardReport = vi.fn(async () => ({
      currentVersion: "0.3.12",
      shellVersion: "0.3.12",
      channel: "stable",
      daemonTelemetry: null,
      rollback: null,
      history: [null],
    }));

    const check = vi.fn(async () => undefined);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => nullishAboutInfo),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check,
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => nullishAboutInfo),
        getGuardReport,
      },
    };

    renderAboutPage();

    expect(await screen.findByText("v0.3.12")).toBeVisible();
    expect(
      await screen.findByTestId("desktop-updates-history"),
    ).toHaveTextContent("No automatic rollbacks recorded.");

    // Expanding technical details and triggering Check for updates must not throw.
    fireEvent.click(screen.getByText("Technical & update diagnostics"));
    expect(screen.getByText("Last update check")).toBeVisible();

    const heroActions = screen.getByTestId("about-hero-actions");
    fireEvent.click(
      within(heroActions).getByRole("button", { name: "Check for updates" }),
    );
    await waitFor(() => expect(check).toHaveBeenCalledOnce());

    // buildTroubleshootingSummary also handles null updateDiagnostics cleanly.
    const summary = buildTroubleshootingSummary({
      aboutInfo: nullishAboutInfo,
      language: "en",
    });
    expect(summary).toContain("LingerX Desktop 0.3.12");
  });

  it("enforces bidirectional mutual exclusion between channel switching and check/download/install, guards stale getInfo against setPreferences, and re-checks cleanly after channel switch (P1-1)", async () => {
    const baseInfo = sampleAboutInfo({ channel: "stable" });
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    let resolvePendingInfo!: (info: DesktopAboutInfo) => void;
    let infoCallCount = 0;
    const getInfo = vi.fn(() => {
      infoCallCount += 1;
      if (infoCallCount === 1) {
        return Promise.resolve(baseInfo);
      }
      return new Promise<DesktopAboutInfo>((resolve) => {
        resolvePendingInfo = resolve;
      });
    });

    let resolvePrefs!: (info: DesktopAboutInfo) => void;
    const setPreferences = vi.fn(
      () =>
        new Promise<DesktopAboutInfo>((resolve) => {
          resolvePrefs = resolve;
        }),
    );
    const check = vi.fn(async () => undefined);
    const download = vi.fn(async () => undefined);
    const install = vi.fn(async () => undefined);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo,
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check,
        download,
        install,
        setPreferences,
      },
    };

    renderAboutPage();
    const channelGroup = await screen.findByRole("radiogroup", {
      name: "Update channel",
    });
    const dailyRadio = within(channelGroup).getByRole("radio", {
      name: "Daily",
    });
    const heroActions = screen.getByTestId("about-hero-actions");

    // (a) Channel switching is disabled & synchronously ref-guarded during checking, downloading, and installing.
    for (const activeState of [
      { kind: "checking" as const },
      { kind: "downloading" as const, version: "0.4.0" },
      { kind: "installing" as const, version: "0.4.0" },
    ]) {
      act(() => {
        pushState?.(activeState);
      });
      expect(dailyRadio).toBeDisabled();
      act(() => {
        dailyRadio.click();
      });
      expect(setPreferences).not.toHaveBeenCalled();
    }

    // Trigger an available state so getInfo() #2 starts in flight, then switch channel while getInfo() #2 is pending.
    act(() => {
      pushState?.({
        kind: "available",
        version: "0.4.0",
        downloadPending: true,
      });
    });
    expect(getInfo).toHaveBeenCalledTimes(2);
    expect(dailyRadio).toBeEnabled();

    const downloadBtn = within(heroActions).getByRole("button", {
      name: "Download update",
    });
    expect(downloadBtn).toHaveAttribute("data-voice-risk", "never");

    // (b) Clicking Daily while download is idle starts setPreferences and immediately blocks download/check/install.
    act(() => {
      dailyRadio.click();
      downloadBtn.click();
    });
    expect(setPreferences).toHaveBeenCalledExactlyOnceWith({
      channel: "daily",
    });
    expect(download).not.toHaveBeenCalled();
    expect(downloadBtn).toBeDisabled();

    // (c) Stale getInfo() started before setPreferences resolves AFTER setPreferences and must NOT overwrite Daily.
    await act(async () => {
      resolvePrefs({ ...baseInfo, channel: "daily" });
    });
    expect(dailyRadio).toHaveAttribute("aria-checked", "true");
    // (d) Main process drives the post-switch re-check authoritatively; AboutSettingsPage must NOT fire a duplicate renderer check().
    expect(check).not.toHaveBeenCalled();

    await act(async () => {
      resolvePendingInfo({ ...baseInfo, channel: "stable" });
    });
    expect(dailyRadio).toHaveAttribute("aria-checked", "true");
  });

  it("allows Cancel download to preempt a hanging retry-download IPC with strictly 1 cancelDownload call (P2-1)", async () => {
    const info = sampleAboutInfo();
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    const download = vi.fn(
      () =>
        new Promise<void>(() => {
          // Intentionally hangs until transfer completes/aborts.
        }),
    );
    let resolveCancel!: () => void;
    const cancelDownload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "failed" as const,
          phase: "download" as const,
          errorKind: "network" as const,
          error: "Connection reset",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check: vi.fn(async () => undefined),
        download,
        cancelDownload,
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    };

    renderAboutPage();
    const retryBtn = await screen.findByRole("button", {
      name: "Retry download",
    });
    fireEvent.click(retryBtn);
    expect(download).toHaveBeenCalledTimes(1);

    // Updater transitions to downloading while download() promise stays pending.
    act(() => {
      pushState?.({ kind: "downloading", version: "0.4.0" });
    });

    const cancelBtn = await screen.findByRole("button", {
      name: "Cancel download",
    });
    expect(cancelBtn).toBeEnabled();
    expect(cancelBtn).toHaveAttribute("data-voice-risk", "never");

    // Clicking Cancel download twice fires strictly 1 cancelDownload IPC call.
    act(() => {
      cancelBtn.click();
      cancelBtn.click();
    });
    expect(cancelDownload).toHaveBeenCalledTimes(1);
    expect(cancelBtn).toBeDisabled();

    await act(async () => {
      resolveCancel();
    });
  });

  it("handles late idle state after checking settles without stranding subsequent Check for updates clicks (P2-2)", async () => {
    const info = sampleAboutInfo();
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    const check = vi.fn(async () => {
      pushState?.({ kind: "checking" });
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check,
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    };

    renderAboutPage();
    const heroActions = await screen.findByTestId("about-hero-actions");
    const checkBtn = within(heroActions).getByRole("button", {
      name: "Check for updates",
    });

    // Click 1: check() + getInfo() settle while state is still "checking".
    await act(async () => {
      fireEvent.click(checkBtn);
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(
      within(heroActions).getByRole("button", {
        name: "Checking for updates…",
      }),
    ).toBeDisabled();

    // Late "idle" arrives via onState -> settles cleanly to up-to-date.
    act(() => {
      pushState?.({ kind: "idle" });
    });
    expect(screen.getByTestId("about-update-status")).toHaveAttribute(
      "data-check-result",
      "up-to-date",
    );

    // Subsequent Check for updates click fires cleanly (never deadlocked).
    const nextCheckBtn = within(heroActions).getByRole("button", {
      name: "Check for updates",
    });
    expect(nextCheckBtn).toBeEnabled();
    await act(async () => {
      fireEvent.click(nextCheckBtn);
    });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("handles malformed updateMirrorUrl and lastManifestUrl without crashing and reports failure when setPreferences returns empty/non-record (P2-4)", async () => {
    const malformedInfo = {
      ...sampleAboutInfo(),
      updateMirrorUrl: 12345,
      customUpdateFeedUrl: { bad: true },
      updateDiagnostics: {
        ...sampleAboutInfo().updateDiagnostics,
        lastManifestUrl: { url: "https://example.test/manifest.json" },
      },
    } as unknown as DesktopAboutInfo;

    const setPreferences = vi.fn(
      async () => null as unknown as DesktopAboutInfo,
    );

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => malformedInfo),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();
    expect(await screen.findByText("v0.3.12")).toBeVisible();
    expect(
      await screen.findByText("macOS · arm64 · Desktop app"),
    ).toBeVisible();

    // Expanding technical details with object lastManifestUrl does not throw React #31.
    fireEvent.click(screen.getByText("Technical & update diagnostics"));
    expect(screen.getByText("Last manifest URL")).toBeVisible();

    // Empty/null setPreferences response must show failure, NEVER "Update preferences saved."
    const channelGroup = screen.getByRole("radiogroup", {
      name: "Update channel",
    });
    fireEvent.click(within(channelGroup).getByRole("radio", { name: "Daily" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(screen.queryByText("Update preferences saved.")).toBeNull();
  });

  it("keeps technical diagnostics open and renders Last manifest URL once delayed getInfo hydrates", async () => {
    let resolveInfo!: (info: DesktopAboutInfo) => void;
    const malformedInfo = {
      ...sampleAboutInfo(),
      updateDiagnostics: {
        ...sampleAboutInfo().updateDiagnostics,
        lastManifestUrl: { url: "https://example.test/manifest.json" },
      },
    } as unknown as DesktopAboutInfo;

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(
          () =>
            new Promise<DesktopAboutInfo>((resolve) => {
              resolveInfo = resolve;
            }),
        ),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => malformedInfo),
      },
    };

    renderAboutPage();
    expect(await screen.findByText("v0.3.12")).toBeVisible();

    // User expands technical diagnostics before async getInfo() resolves.
    const summary = screen.getByText("Technical & update diagnostics");
    const details = summary.closest("details");
    expect(details).not.toBeNull();
    fireEvent.click(summary);
    expect(details?.open).toBe(true);
    expect(screen.queryByText("Last manifest URL")).toBeNull();

    await act(async () => {
      resolveInfo(malformedInfo);
    });

    expect(details?.open).toBe(true);
    expect(await screen.findByText("Last manifest URL")).toBeVisible();
  });

  it("surfaces localized actionFailed on raw IPC rejection without onState failure and avoids double alerts when onState already reported failure (P2-7)", async () => {
    const info = sampleAboutInfo();
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    let rejectWithState = false;
    const install = vi.fn(async () => {
      if (rejectWithState) {
        pushState?.({
          kind: "failed",
          phase: "install",
          error: "Disk full",
        });
      }
      throw new Error("IPC_RAW_FAILURE");
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "ready" as const,
          version: "0.4.0",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check: vi.fn(async () => undefined),
        install,
        setPreferences: vi.fn(async () => info),
      },
    };

    renderAboutPage();
    const heroActions = await screen.findByTestId("about-hero-actions");
    const restartToUpdateBtn = await within(heroActions).findByRole("button", {
      name: "Restart to update",
    });
    expect(restartToUpdateBtn).toHaveAttribute("data-voice-risk", "never");

    // 1. Raw IPC rejection without onState failure -> visible role="alert" with actionFailed.
    fireEvent.click(restartToUpdateBtn);
    const rawError = await screen.findByTestId("about-update-action-error");
    expect(rawError).toHaveAttribute("role", "alert");
    expect(rawError).toHaveTextContent(
      "Could not complete this update action. Please try again.",
    );

    // 2. Rejection accompanied by structured onState failure -> only the structured alert renders.
    rejectWithState = true;
    fireEvent.click(restartToUpdateBtn);
    await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole("button", { name: "Try again" }),
    ).toBeEnabled();
    expect(screen.queryByTestId("about-update-action-error")).toBeNull();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("ignores late initial getState() after live onState downloading push and keeps channel switching locked during waiting/downloading", async () => {
    const info = sampleAboutInfo({ channel: "stable" });
    let resolveInitialState!: (state: DesktopUpdateState) => void;
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    const setPreferences = vi.fn(async () => info);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(
          () =>
            new Promise<DesktopUpdateState>((resolve) => {
              resolveInitialState = resolve;
            }),
        ),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check: vi.fn(async () => undefined),
        cancelDownload: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();
    const channelGroup = await screen.findByRole("radiogroup", {
      name: "Update channel",
    });
    const dailyRadio = within(channelGroup).getByRole("radio", {
      name: "Daily",
    });

    // Live onState pushes downloading BEFORE initial getState() resolves.
    act(() => {
      pushState?.({ kind: "downloading", version: "0.4.0", scope: "shell" });
    });
    expect(dailyRadio).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Cancel download" }),
    ).toBeVisible();

    // Late initial getState() resolves stale "idle" -> MUST NOT overwrite live downloading or unlock channel switch.
    await act(async () => {
      resolveInitialState({ kind: "idle" });
    });
    expect(dailyRadio).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Cancel download" }),
    ).toBeVisible();
    act(() => {
      dailyRadio.click();
    });
    expect(setPreferences).not.toHaveBeenCalled();

    // Waiting state also disables & ref-guards channel switches.
    act(() => {
      pushState?.({ kind: "waiting", version: "0.4.0", scope: "backend" });
    });
    expect(dailyRadio).toBeDisabled();
    act(() => {
      dailyRadio.click();
    });
    expect(setPreferences).not.toHaveBeenCalled();
  });

  it("keeps Cancel download deduplicated after cancelDownload resolves while download hangs, releases action lock on idle, and hides Cancel download for non-shell web/backend downloads", async () => {
    const info = sampleAboutInfo();
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    const download = vi.fn(
      () =>
        new Promise<void>(() => {
          // Intentionally hangs forever to verify epoch-based cancellation & lock release.
        }),
    );
    let resolveCancel!: () => void;
    const cancelDownload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );
    const check = vi.fn(async () => undefined);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "failed" as const,
          phase: "download" as const,
          errorKind: "network" as const,
          error: "Connection reset",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check,
        download,
        cancelDownload,
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    };

    renderAboutPage();
    const retryBtn = await screen.findByRole("button", {
      name: "Retry download",
    });
    expect(retryBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(retryBtn);
    expect(download).toHaveBeenCalledTimes(1);

    act(() => {
      pushState?.({ kind: "downloading", version: "0.4.0", scope: "shell" });
    });
    const cancelBtn = await screen.findByRole("button", {
      name: "Cancel download",
    });
    fireEvent.click(cancelBtn);
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    // Resolve cancelDownload while state is still "downloading" and download() still hangs.
    await act(async () => {
      resolveCancel();
    });
    expect(cancelBtn).toBeDisabled();
    act(() => {
      cancelBtn.click();
    });
    // Still strictly 1 cancelDownload IPC call.
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    // State transitions to idle while download() promise remains unsettled -> action lock releases cleanly.
    act(() => {
      pushState?.({ kind: "idle" });
    });
    const heroActions = screen.getByTestId("about-hero-actions");
    const checkBtn = within(heroActions).getByRole("button", {
      name: "Check for updates",
    });
    expect(checkBtn).toBeEnabled();
    await act(async () => {
      fireEvent.click(checkBtn);
    });
    expect(check).toHaveBeenCalledTimes(1);

    // Non-shell (web and backend) downloads MUST NOT render a broken Cancel download button.
    for (const nonShellScope of ["web", "backend"] as const) {
      act(() => {
        pushState?.({
          kind: "downloading",
          version: "0.4.1",
          scope: nonShellScope,
        });
      });
      expect(
        screen.queryByRole("button", { name: "Cancel download" }),
      ).toBeNull();
    }
  });

  it("treats empty {} from setPreferences as save failure without resetting channel to stable, and surfaces post-switch check() and raw failed-state retry rejections", async () => {
    const dailyInfo = sampleAboutInfo({ channel: "daily" });
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    let prefMode: "empty" | "ok" = "empty";
    const setPreferences = vi.fn(
      async (patch: DesktopUpdatePreferencesPatch) =>
        prefMode === "empty"
          ? ({} as unknown as DesktopAboutInfo)
          : {
              ...dailyInfo,
              channel: patch.channel ?? dailyInfo.channel,
            },
    );
    const check = vi.fn(async () => {
      throw new Error("POST_SWITCH_CHECK_FAILED");
    });
    const download = vi.fn(async () => {
      // Unrelated identical failed-state tick while retry is in flight must not swallow the raw IPC rejection.
      pushState?.({
        kind: "failed",
        phase: "download",
        errorKind: "network",
        version: "0.4.0",
        error: "Connection reset",
      });
      throw new Error("RAW_RETRY_IPC_ERROR");
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => dailyInfo),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check,
        download,
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();
    const channelGroup = await screen.findByRole("radiogroup", {
      name: "Update channel",
    });
    const stableRadio = within(channelGroup).getByRole("radio", {
      name: "Stable",
    });
    const dailyRadio = within(channelGroup).getByRole("radio", {
      name: "Daily",
    });
    const latestRadio = within(channelGroup).getByRole("radio", {
      name: "Every version",
    });
    expect(dailyRadio).toHaveAttribute("aria-checked", "true");

    // 1. Empty {} from setPreferences must be treated as failure and preserve "daily" (never silently reset to "stable").
    fireEvent.click(latestRadio);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(dailyRadio).toHaveAttribute("aria-checked", "true");
    expect(stableRadio).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText("Update preferences saved.")).toBeNull();
    expect(check).not.toHaveBeenCalled();

    // 2. Valid channel switch saves without firing a duplicate renderer check(), and manual Check raw IPC rejection surfaces localized actionFailed.
    prefMode = "ok";
    fireEvent.click(latestRadio);
    await waitFor(() =>
      expect(screen.getByText("Update preferences saved.")).toBeVisible(),
    );
    expect(check).not.toHaveBeenCalled();

    const checkBtn = within(screen.getByTestId("about-hero-actions")).getByRole(
      "button",
      { name: "Check for updates" },
    );
    fireEvent.click(checkBtn);
    await waitFor(() => expect(check).toHaveBeenCalledOnce());
    const manualCheckAlert = await screen.findByTestId(
      "about-update-action-error",
    );
    expect(manualCheckAlert).toHaveAttribute("role", "alert");
    expect(manualCheckAlert).toHaveTextContent(
      "Could not complete this update action. Please try again.",
    );

    // 3. Raw IPC retry rejection while ALREADY in failed state (with an unrelated identical failed tick) renders action error.
    act(() => {
      pushState?.({
        kind: "failed",
        phase: "download",
        errorKind: "network",
        version: "0.4.0",
        error: "Connection reset",
      });
    });
    const retryBtn = await screen.findByRole("button", {
      name: "Retry download",
    });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const retryAlert = await screen.findByTestId("about-update-action-error");
    expect(retryAlert).toHaveAttribute("role", "alert");
    expect(retryAlert).toHaveTextContent(
      "Could not complete this update action. Please try again.",
    );
  });

  it("releases a hung check() lock when cancel transitions back to idle and prevents stale hung check or cancel settlements from unlocking newer operations", async () => {
    const info = sampleAboutInfo();
    let pushState: ((next: DesktopUpdateState) => void) | undefined;
    let resolveCheck1!: () => void;
    let resolveCheck2!: () => void;
    let checkCalls = 0;
    const check = vi.fn(() => {
      checkCalls += 1;
      if (checkCalls === 1) {
        return new Promise<void>((resolve) => {
          resolveCheck1 = resolve;
        });
      }
      return new Promise<void>((resolve) => {
        resolveCheck2 = resolve;
      });
    });

    let resolveCancel1!: () => void;
    let resolveCancel2!: () => void;
    let cancelCalls = 0;
    const cancelDownload = vi.fn(() => {
      cancelCalls += 1;
      if (cancelCalls === 1) {
        return new Promise<void>((resolve) => {
          resolveCancel1 = resolve;
        });
      }
      return new Promise<void>((resolve) => {
        resolveCancel2 = resolve;
      });
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          pushState = cb;
          return () => {
            pushState = undefined;
          };
        },
        check,
        cancelDownload,
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    };

    renderAboutPage();
    const heroActions = await screen.findByTestId("about-hero-actions");
    const checkBtn = within(heroActions).getByRole("button", {
      name: "Check for updates",
    });

    // 1. Start hung check 1 -> state enters downloading -> click Cancel download (cancel 1 hangs).
    fireEvent.click(checkBtn);
    expect(check).toHaveBeenCalledTimes(1);

    act(() => {
      pushState?.({ kind: "downloading", version: "0.4.0", scope: "shell" });
    });
    const cancelBtn = await screen.findByRole("button", {
      name: "Cancel download",
    });
    fireEvent.click(cancelBtn);
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    // 2. State returns to idle while check 1 and cancel 1 are STILL hung -> check lock releases cleanly!
    act(() => {
      pushState?.({ kind: "idle" });
    });
    const checkBtnAfterCancel = within(
      screen.getByTestId("about-hero-actions"),
    ).getByRole("button", { name: "Check for updates" });
    expect(checkBtnAfterCancel).toBeEnabled();

    // 3. Start check 2 -> holds check lock.
    fireEvent.click(checkBtnAfterCancel);
    expect(check).toHaveBeenCalledTimes(2);

    // 4. Stale check 1 settles late -> MUST NOT unlock check 2!
    await act(async () => {
      resolveCheck1();
    });
    fireEvent.click(checkBtnAfterCancel);
    expect(check).toHaveBeenCalledTimes(2);

    // 5. Download 2 starts and user clicks Cancel download (cancel 2 hangs).
    act(() => {
      pushState?.({ kind: "downloading", version: "0.4.1", scope: "shell" });
    });
    const cancelBtn2 = await screen.findByRole("button", {
      name: "Cancel download",
    });
    fireEvent.click(cancelBtn2);
    expect(cancelDownload).toHaveBeenCalledTimes(2);

    // 6. Stale cancel 1 settles late -> MUST NOT unlock cancel 2!
    await act(async () => {
      resolveCancel1();
    });
    expect(cancelBtn2).toBeDisabled();
    act(() => {
      cancelBtn2.click();
    });
    expect(cancelDownload).toHaveBeenCalledTimes(2);

    // 7. Settle cancel 2 and check 2 cleanly.
    await act(async () => {
      resolveCancel2();
      resolveCheck2();
    });
  });

  it("rejects partial or wrong-typed setPreferences responses missing patched fields instead of reporting Saved", async () => {
    const info = sampleAboutInfo({ autoDownloadUpdates: true });
    const setPreferences = vi.fn(
      async (patch: DesktopUpdatePreferencesPatch) => {
        if (patch.autoDownloadUpdates !== undefined) {
          // Response contains only channel + appVersion, missing patched autoDownloadUpdates.
          return {
            channel: "stable",
            appVersion: "0.3.12",
          } as unknown as DesktopAboutInfo;
        }
        if (patch.updateMirrorUrl !== undefined) {
          // Response contains wrong type for updateMirrorUrl.
          return {
            channel: "stable",
            appVersion: "0.3.12",
            updateMirrorUrl: 999,
          } as unknown as DesktopAboutInfo;
        }
        return info;
      },
    );

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();

    // 1. Toggle autoDownloadUpdates: response omits autoDownloadUpdates -> MUST report save failure, NOT Saved.
    const autoDownloadSwitch = await screen.findByRole("switch", {
      name: "Download updates automatically",
    });
    expect(autoDownloadSwitch).toBeChecked();
    fireEvent.click(autoDownloadSwitch);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(screen.queryByText("Update preferences saved.")).toBeNull();
    // UI state was NOT overwritten.
    expect(autoDownloadSwitch).toBeChecked();

    // 2. Save updateMirrorUrl: response returns wrong type -> MUST report save failure, NOT Saved.
    fireEvent.click(screen.getByText("Technical & update diagnostics"));
    const mirrorInput = screen.getByLabelText("GitHub download mirror");
    fireEvent.change(mirrorInput, {
      target: { value: "https://mirror.example" },
    });
    const mirrorForm = mirrorInput.closest("form")!;
    fireEvent.submit(mirrorForm);

    await waitFor(() =>
      expect(setPreferences).toHaveBeenCalledWith({
        updateMirrorUrl: "https://mirror.example",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(screen.queryByText("Update preferences saved.")).toBeNull();
  });

  it("rejects mismatched preference values and invalid or non-http(s) URLs from setPreferences instead of reporting Saved", async () => {
    const info = sampleAboutInfo({
      channel: "stable",
      autoDownloadUpdates: true,
    });
    let mirrorResponseValue = "not-a-url";
    const setPreferences = vi.fn(
      async (patch: DesktopUpdatePreferencesPatch) => {
        if (patch.channel !== undefined) {
          // Response returns opposite channel ("stable") when "daily" was requested.
          return { ...info, channel: "stable" as const };
        }
        if (patch.autoDownloadUpdates !== undefined) {
          // Response returns opposite boolean (true) when false was requested.
          return { ...info, autoDownloadUpdates: true };
        }
        if (patch.updateMirrorUrl !== undefined) {
          return { ...info, updateMirrorUrl: mirrorResponseValue };
        }
        return info;
      },
    );

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();
    const channelGroup = await screen.findByRole("radiogroup", {
      name: "Update channel",
    });
    const stableRadio = within(channelGroup).getByRole("radio", {
      name: "Stable",
    });
    const dailyRadio = within(channelGroup).getByRole("radio", {
      name: "Daily",
    });

    // (a) Opposite channel returned -> MUST report failure, NOT Saved, and keep Stable selected.
    fireEvent.click(dailyRadio);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(screen.queryByText("Update preferences saved.")).toBeNull();
    expect(stableRadio).toHaveAttribute("aria-checked", "true");
    expect(dailyRadio).toHaveAttribute("aria-checked", "false");

    // (b) Opposite boolean toggle returned -> MUST report failure, NOT Saved, and keep checked.
    const autoDownloadSwitch = screen.getByRole("switch", {
      name: "Download updates automatically",
    });
    expect(autoDownloadSwitch).toBeChecked();
    fireEvent.click(autoDownloadSwitch);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(screen.queryByText("Update preferences saved.")).toBeNull();
    expect(autoDownloadSwitch).toBeChecked();

    // (c) Invalid URL ("not-a-url") and unsafe protocol ("javascript:alert(1)") -> MUST report failure, NOT Saved.
    fireEvent.click(screen.getByText("Technical & update diagnostics"));
    const mirrorInput = screen.getByLabelText("GitHub download mirror");
    const mirrorForm = mirrorInput.closest("form")!;

    for (const badMirror of [
      "not-a-url",
      "javascript:alert(1)",
      "https://different-host.example",
    ]) {
      mirrorResponseValue = badMirror;
      fireEvent.change(mirrorInput, {
        target: { value: "https://mirror.example" },
      });
      fireEvent.submit(mirrorForm);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not save update preferences. Check the input and try again.",
      );
      expect(screen.queryByText("Update preferences saved.")).toBeNull();
    }
  });

  it("opens Update Sheet on downloading without a duplicate check() and releases AboutSettingsPage check lock when Cancel Download runs from the sheet", async () => {
    const info = sampleAboutInfo();
    const listeners = new Set<(next: DesktopUpdateState) => void>();
    let currentState: DesktopUpdateState = { kind: "idle" };
    const pushState = (next: DesktopUpdateState) => {
      currentState = next;
      for (const cb of [...listeners]) cb(next);
    };
    let checkCalls = 0;
    let resolveCheck1!: () => void;
    let resolveCheck2!: () => void;
    const check = vi.fn(() => {
      checkCalls += 1;
      if (checkCalls === 1) {
        return new Promise<void>((resolve) => {
          resolveCheck1 = resolve;
        });
      }
      return new Promise<void>((resolve) => {
        resolveCheck2 = resolve;
      });
    });
    const cancelDownload = vi.fn(async () => undefined);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => currentState),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
          };
        },
        check,
        cancelDownload,
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ExperimentalFeaturesProvider accountId="test">
            <MemoryRouter>
              <DesktopUpdateEntry />
              <AboutSettingsPage />
            </MemoryRouter>
          </ExperimentalFeaturesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const heroActions = await screen.findByTestId("about-hero-actions");
    const checkBtn = within(heroActions).getByRole("button", {
      name: "Check for updates",
    });

    // 1. Start a hung manual check in AboutSettingsPage -> state enters downloading -> sheet opens even before lazy runtime finishes mounting.
    fireEvent.click(checkBtn);
    expect(check).toHaveBeenCalledTimes(1);

    act(() => {
      pushState({ kind: "downloading", version: "0.4.0", scope: "shell" });
    });

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    // Opening the sheet directly on downloading MUST NOT trigger a duplicate check().
    expect(check).toHaveBeenCalledTimes(1);

    // 2. Click Cancel Download inside DesktopUpdateRuntime's Update Sheet -> state returns to idle.
    const sheetCancelBtn = await within(dialog).findByRole("button", {
      name: "Cancel Download",
    });
    await act(async () => {
      fireEvent.click(sheetCancelBtn);
    });
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    act(() => {
      pushState({ kind: "idle" });
    });

    // 3. AboutSettingsPage's hung checkIpcInFlightRef MUST be released so clicking Check fires cleanly!
    const checkBtnAfterSheetCancel = within(
      screen.getByTestId("about-hero-actions"),
    ).getByRole("button", { name: "Check for updates" });
    expect(checkBtnAfterSheetCancel).toBeEnabled();
    fireEvent.click(checkBtnAfterSheetCancel);
    expect(check).toHaveBeenCalledTimes(2);

    // Cleanly settle both checks.
    await act(async () => {
      resolveCheck1();
      resolveCheck2();
    });
  });

  it("buffers a cold-start open-sheet request under StrictMode until DesktopUpdateRuntime mounts and stays closed after dismissing", async () => {
    const info = sampleAboutInfo();
    const listeners = new Set<(next: DesktopUpdateState) => void>();
    let currentState: DesktopUpdateState = { kind: "idle" };
    const pushState = (next: DesktopUpdateState) => {
      currentState = next;
      for (const cb of [...listeners]) cb(next);
    };
    const check = vi.fn(async () => undefined);

    // Deterministically suspend the lazy runtime chunk so this test exercises
    // cold-start buffering regardless of module cache warmth or test order.
    type RuntimeModule =
      typeof import("@/features/desktop-update/desktop-update-runtime");
    let resolveDeferredRuntime!: (mod: {
      default: RuntimeModule["DesktopUpdateRuntime"];
    }) => void;
    const DeferredRuntime = lazy(
      () =>
        new Promise<{ default: RuntimeModule["DesktopUpdateRuntime"] }>(
          (resolve) => {
            resolveDeferredRuntime = resolve;
          },
        ),
    );

    // Hold the runtime's initial getState() call behind a deferred gate to
    // prove replaying the buffered open never flashes a false "up to date" state.
    let deferGetState = false;
    const pendingGetStateResolvers: Array<(state: DesktopUpdateState) => void> =
      [];
    const getState = vi.fn(() => {
      if (!deferGetState) {
        return Promise.resolve(currentState);
      }
      return new Promise<DesktopUpdateState>((resolve) => {
        pendingGetStateResolvers.push(resolve);
      });
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState,
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
          };
        },
        check,
        cancelDownload: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ExperimentalFeaturesProvider accountId="test">
              <MemoryRouter>
                <DesktopUpdateEntry runtimeComponent={DeferredRuntime} />
                <AboutSettingsPage />
              </MemoryRouter>
            </ExperimentalFeaturesProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const heroActions = await screen.findByTestId("about-hero-actions");
    fireEvent.click(
      within(heroActions).getByRole("button", { name: "Check for updates" }),
    );
    expect(check).toHaveBeenCalledTimes(1);

    // Fire downloading while DeferredRuntime is guaranteed suspended.
    act(() => {
      pushState({ kind: "downloading", version: "0.4.0", scope: "shell" });
    });
    expect(
      within(heroActions).getByRole("button", { name: "Cancel download" }),
    ).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("desktop-update-orb")).toBeNull();

    // Release DeferredRuntime while its initial getState() is still pending.
    deferGetState = true;
    const runtimeMod =
      await import("@/features/desktop-update/desktop-update-runtime");
    await act(async () => {
      resolveDeferredRuntime({ default: runtimeMod.DesktopUpdateRuntime });
    });

    const hydratingSheet = await screen.findByTestId(
      "desktop-update-sheet-inner",
    );
    expect(hydratingSheet).toHaveAttribute("data-state", "checking");
    expect(within(hydratingSheet).queryByText(/up to date/i)).toBeNull();

    deferGetState = false;
    await act(async () => {
      for (const resolve of pendingGetStateResolvers.splice(0)) {
        resolve(currentState);
      }
    });

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(check).toHaveBeenCalledTimes(1);

    // Closing the sheet must NOT reopen it on subsequent renders or state updates.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    act(() => {
      pushState({
        kind: "downloading",
        version: "0.4.0",
        scope: "shell",
        progress: {
          bytesDownloaded: 1024,
          bytesTotal: 4096,
        },
      });
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    // Unmounting and remounting must not leak any buffered open request.
    view.unmount();
    getState.mockImplementation(async () => currentState);
    render(
      <StrictMode>
        <DesktopUpdateEntry />
      </StrictMode>,
    );
    await screen.findByTestId("desktop-update-orb");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("prevents a late rejection from a superseded download cancel from clearing a newer cross-component cancel marker", async () => {
    const info = sampleAboutInfo();
    const listeners = new Set<(next: DesktopUpdateState) => void>();
    const pushState = (next: DesktopUpdateState) => {
      for (const cb of [...listeners]) cb(next);
    };

    let downloadCalls = 0;
    let resolveDownload1!: () => void;
    let resolveDownload2!: () => void;
    const download = vi.fn(() => {
      downloadCalls += 1;
      if (downloadCalls === 1) {
        return new Promise<void>((resolve) => {
          resolveDownload1 = resolve;
        });
      }
      return new Promise<void>((resolve) => {
        resolveDownload2 = resolve;
      });
    });

    let cancelCalls = 0;
    let rejectCancelA!: (error: Error) => void;
    let resolveCancelB!: () => void;
    const cancelDownload = vi.fn(() => {
      cancelCalls += 1;
      if (cancelCalls === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectCancelA = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveCancelB = resolve;
      });
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "failed" as const,
          phase: "download" as const,
          errorKind: "network" as const,
          version: "0.4.0",
          error: "Connection reset",
        })),
        getInfo: vi.fn(async () => ({
          shellVersion: "0.3.12",
          appVersion: "0.3.12",
          channel: "stable",
        })),
        onState: (cb: (next: DesktopUpdateState) => void) => {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
          };
        },
        check: vi.fn(async () => undefined),
        download,
        cancelDownload,
        install: vi.fn(async () => undefined),
        setPreferences: vi.fn(async () => info),
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ExperimentalFeaturesProvider accountId="test">
            <MemoryRouter>
              <DesktopUpdateEntry />
              <AboutSettingsPage />
            </MemoryRouter>
          </ExperimentalFeaturesProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("about-hero-actions");

    // 1. Open sheet and start Download A (download 1 hangs -> holds sheetActionInFlightRef).
    // Even if LazyDesktopUpdateRuntime is still loading, DesktopUpdateEntry buffers mode="sheet"
    // and finding dialog1 proves DesktopUpdateRuntime has mounted, subscribed, and hydrated getState().
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DESKTOP_UPDATE_PANEL_OPEN_EVENT, {
          cancelable: true,
          detail: { mode: "sheet" },
        }),
      );
    });
    const dialog1 = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    fireEvent.click(
      within(dialog1).getByRole("button", { name: "Retry Download" }),
    );
    expect(download).toHaveBeenCalledTimes(1);

    // State enters downloading for v0.4.0; user clicks Cancel Download in AboutSettingsPage (Cancel A, gen 1, hangs).
    act(() => {
      pushState({ kind: "downloading", version: "0.4.0", scope: "shell" });
    });
    const aboutCancelA = within(
      screen.getByTestId("about-hero-actions"),
    ).getByRole("button", { name: "Cancel download" });
    fireEvent.click(aboutCancelA);
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    // 2. Download A returns to idle, then a new Download B starts via the sheet and enters downloading.
    act(() => {
      pushState({ kind: "idle" });
      pushState({
        kind: "failed",
        phase: "download",
        errorKind: "network",
        version: "0.4.1",
        error: "Connection reset again",
      });
    });
    const dialog2 = await screen.findByRole("dialog", {
      name: "LingerX 0.4.1",
    });
    fireEvent.click(
      within(dialog2).getByRole("button", { name: "Retry Download" }),
    );
    expect(download).toHaveBeenCalledTimes(2);

    act(() => {
      pushState({ kind: "downloading", version: "0.4.1", scope: "shell" });
    });

    // User clicks Cancel Download in AboutSettingsPage for Download B (Cancel B, gen 2, hangs).
    const aboutCancelB = within(
      screen.getByTestId("about-hero-actions"),
    ).getByRole("button", { name: "Cancel download" });
    fireEvent.click(aboutCancelB);
    expect(cancelDownload).toHaveBeenCalledTimes(2);

    // 3. Stale Cancel A rejects late -> MUST NOT clear Cancel B's cross-component marker!
    await act(async () => {
      rejectCancelA(new Error("Stale cancel A failed"));
    });

    // 4. Download B transitions to idle while download 2 still hangs -> BOTH Sheet and About MUST unlock cleanly!
    act(() => {
      pushState({ kind: "idle" });
    });

    // About page Check button is enabled cleanly.
    const aboutCheckBtn = within(
      screen.getByTestId("about-hero-actions"),
    ).getByRole("button", { name: "Check for updates" });
    expect(aboutCheckBtn).toBeEnabled();

    // Sheet action lock is also released cleanly: if another failed download arrives, Retry Download is enabled & fires!
    act(() => {
      pushState({
        kind: "failed",
        phase: "download",
        errorKind: "network",
        version: "0.4.2",
        error: "Connection reset third time",
      });
    });
    const dialog3 = await screen.findByRole("dialog", {
      name: "LingerX 0.4.2",
    });
    const retryBtn3 = within(dialog3).getByRole("button", {
      name: "Retry Download",
    });
    expect(retryBtn3).toBeEnabled();
    fireEvent.click(retryBtn3);
    expect(download).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveCancelB();
      resolveDownload1();
      resolveDownload2();
    });
  });

  it("rejects trailing-slash or query-string URL mismatches and mismatched effective updateFeedUrl when no env override is active", async () => {
    const info = sampleAboutInfo({
      updateFeedUrl: "https://github.com/oldwinter/linger/releases",
      defaultUpdateFeedUrl: "https://github.com/oldwinter/linger/releases",
      updateFeedFromEnv: false,
    });
    let nextResponse: DesktopAboutInfo = info;
    const setPreferences = vi.fn(async () => nextResponse);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      version: "0.3.12",
      platform: "darwin",
      about: {
        getInfo: vi.fn(async () => info),
        revealPath: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        restartApp: vi.fn(async () => undefined),
      },
      update: {
        getState: vi.fn(async () => ({ kind: "idle" as const })),
        onState: () => () => undefined,
        check: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        setPreferences,
      },
    };

    renderAboutPage();
    await screen.findByRole("switch", {
      name: "Download updates automatically",
    });
    fireEvent.click(screen.getByText("Technical & update diagnostics"));

    const mirrorInput = screen.getByLabelText("GitHub download mirror");
    const mirrorForm = mirrorInput.closest("form")!;

    // (a) Mirror URL differing by trailing slash, query string, or empty `?`/`#` delimiters -> MUST fail validation.
    for (const [submitted, returned] of [
      ["https://mirror.example/a", "https://mirror.example/a/"],
      ["https://mirror.example", "https://mirror.example/"],
      ["https://mirror.example/a?a=1", "https://mirror.example/a?a=2"],
      ["https://mirror.example/a?", "https://mirror.example/a"],
      ["https://mirror.example/a#", "https://mirror.example/a"],
      ["https://mirror.example/a?#", "https://mirror.example/a?"],
      ["https://mirror.example/a?#", "https://mirror.example/a#"],
      ["https://mirror.example/a?x=1#", "https://mirror.example/a?x=1"],
    ] as const) {
      nextResponse = sampleAboutInfo({ updateMirrorUrl: returned });
      fireEvent.change(mirrorInput, { target: { value: submitted } });
      fireEvent.submit(mirrorForm);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not save update preferences. Check the input and try again.",
      );
      expect(screen.queryByText("Update preferences saved.")).toBeNull();
    }

    // Matching empty `?`/`#` delimiters with origin case normalization -> MUST pass validation.
    nextResponse = sampleAboutInfo({
      updateMirrorUrl: "https://mirror.example/a?",
    });
    fireEvent.change(mirrorInput, {
      target: { value: "https://MIRROR.EXAMPLE/a?" },
    });
    fireEvent.submit(mirrorForm);
    expect(
      await screen.findByText("Update preferences saved."),
    ).toBeInTheDocument();

    const feedInput = screen.getByLabelText("Custom update feed URL");
    const feedForm = feedInput.closest("form")!;

    // (b) Custom feed URL differing only by query or trailing slash -> MUST fail validation.
    nextResponse = sampleAboutInfo({
      customUpdateFeedUrl: "https://custom.example/releases/",
      updateFeedUrl: "https://custom.example/releases/",
      updateFeedFromEnv: false,
    });
    fireEvent.change(feedInput, {
      target: { value: "https://custom.example/releases" },
    });
    fireEvent.submit(feedForm);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(screen.queryByText("Update preferences saved.")).toBeNull();

    // (c) Non-env-overridden response where customUpdateFeedUrl matches patch but effective updateFeedUrl stayed on default -> MUST fail validation.
    nextResponse = sampleAboutInfo({
      customUpdateFeedUrl: "https://custom.example/releases",
      updateFeedUrl: "https://github.com/oldwinter/linger/releases",
      defaultUpdateFeedUrl: "https://github.com/oldwinter/linger/releases",
      updateFeedFromEnv: false,
    });
    fireEvent.change(feedInput, {
      target: { value: "https://custom.example/releases" },
    });
    fireEvent.submit(feedForm);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save update preferences. Check the input and try again.",
    );
    expect(screen.queryByText("Update preferences saved.")).toBeNull();

    // (d) Env-overridden response allows effective updateFeedUrl to keep the env URL while customUpdateFeedUrl matches patch.
    nextResponse = sampleAboutInfo({
      customUpdateFeedUrl: "https://custom.example/releases",
      updateFeedUrl: "https://env-override.example/releases",
      defaultUpdateFeedUrl: "https://github.com/oldwinter/linger/releases",
      updateFeedFromEnv: true,
    });
    fireEvent.change(feedInput, {
      target: { value: "https://custom.example/releases" },
    });
    fireEvent.submit(feedForm);
    expect(await screen.findByText("Update preferences saved.")).toBeVisible();
  });
});
