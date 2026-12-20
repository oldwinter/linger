import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopAboutInfo,
  DesktopUpdatePreferencesPatch,
  DesktopUpdateState,
} from "@/features/auth/desktop-update";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  AboutSettingsPage,
  buildTroubleshootingSummary,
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

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

describe("AboutSettingsPage", () => {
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
    expect(screen.getByText("macOS · arm64 · Desktop app")).toBeVisible();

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
    await waitFor(() =>
      expect(setPreferences).toHaveBeenCalledWith({ channel: "daily" }),
    );
    expect(screen.getByText(/One version a day at 04:00 CST/i)).toBeVisible();

    // Toggle automatic background download off.
    const autoDownloadSwitch = screen.getByRole("switch", {
      name: "Download updates automatically",
    });
    fireEvent.click(autoDownloadSwitch);
    await waitFor(() =>
      expect(setPreferences).toHaveBeenCalledWith({
        autoDownloadUpdates: false,
      }),
    );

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
    const logsRow = screen
      .getByText("Logs folder")
      .closest("div")?.parentElement;
    expect(logsRow).toBeTruthy();
    fireEvent.click(within(logsRow!).getByRole("button", { name: "Open" }));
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
});
