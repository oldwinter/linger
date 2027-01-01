import { readFileSync } from "node:fs";
import path from "node:path";

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopChangelogFeed,
  DesktopUpdateGuardReport,
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  DesktopUpdateEntry,
  DesktopUpdateErrorBoundary,
} from "./desktop-update-entry";
import { desktopUpdateMessages } from "./desktop-update.messages";
import {
  DESKTOP_UPDATE_PANEL_OPEN_EVENT,
  openDesktopUpdatePanel,
  openDesktopWhatsNewPanel,
} from "./desktop-update-panel-trigger";
import {
  MODULE_ACTIVITY_STORAGE_KEY,
  recordModuleVisit,
} from "./release-unbox-model";

const desktopWindow = window as { lingerDesktop?: Record<string, unknown> };

const SAMPLE_FEED: DesktopChangelogFeed = {
  schema: 1,
  generatedAt: "2026-12-04T10:00:00Z",
  releases: [
    {
      version: "0.1.17",
      publishedAt: "2026-12-04",
      zh: {
        headline: "ZH lead improvements and fixes",
        highlights: [
          {
            title: "ZH incremental hot updates",
            summary: "ZH small releases apply in seconds.",
          },
        ],
        fixes: ["ZH fixed local voice memory fallback notice."],
      },
      en: {
        headline: "This update includes the following improvements and fixes:",
        highlights: [
          {
            title: "Incremental hot updates",
            summary:
              "Small releases apply in seconds without restarting background services.",
          },
        ],
        fixes: ["Fixed local voice memory fallback notice under load."],
      },
    },
    {
      version: "0.1.15",
      publishedAt: "2026-11-28",
      zh: {
        headline: "ZH older archive heading must stay hidden",
        highlights: [
          { title: "ZH old feature", summary: "ZH history must not render." },
        ],
        fixes: [],
      },
      en: {
        headline: "Older archive heading must stay hidden",
        highlights: [
          { title: "Old feature", summary: "History must not render." },
        ],
        fixes: [],
      },
    },
  ],
};

function installMockUpdater(options: {
  initialState: DesktopUpdateState;
  info?: Partial<DesktopVersionInfo>;
  changelog?: DesktopChangelogFeed | null;
  getChangelog?: () => Promise<DesktopChangelogFeed | null>;
  guardReport?: DesktopUpdateGuardReport;
  markChangelogSeen?: (version: string) => Promise<DesktopVersionInfo>;
  install?: () => Promise<void>;
  download?: () => Promise<void>;
  installNow?: () => Promise<void>;
  cancelWait?: () => Promise<void>;
  cancelDownload?: () => Promise<void>;
  openDownloadPage?: () => Promise<void>;
}) {
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  let currentInfo: DesktopVersionInfo = {
    appVersion: "0.1.16",
    shellVersion: "0.1.16",
    channel: "stable",
    ...options.info,
  };
  const install = vi.fn(options.install ?? (async () => {}));
  const check = vi.fn(async () => {});
  const dismissRollbackNotice = vi.fn(async () => {
    currentInfo = { ...currentInfo, rollbackNotice: undefined };
  });
  const getChangelog = vi.fn(
    options.getChangelog ?? (async () => options.changelog ?? null),
  );
  const markChangelogSeen = vi.fn(
    options.markChangelogSeen ??
      (async (version: string) => {
        currentInfo = {
          ...currentInfo,
          lastSeenChangelogVersion: version,
          completedUpdate:
            currentInfo.completedUpdate?.version === version
              ? undefined
              : currentInfo.completedUpdate,
        };
        return currentInfo;
      }),
  );
  const getGuardReport = options.guardReport
    ? vi.fn(async () => options.guardReport!)
    : undefined;
  const getState = vi.fn(async () => options.initialState);
  const getInfo = vi.fn(async () => currentInfo);
  const onState = vi.fn((cb: (next: DesktopUpdateState) => void) => {
    listener = cb;
    return () => {
      if (listener === cb) listener = undefined;
    };
  });

  desktopWindow.lingerDesktop = {
    version: currentInfo.appVersion ?? "0.1.16",
    platform: "darwin",
    update: {
      getState,
      getInfo,
      onState,
      install,
      ...(options.download ? { download: options.download } : {}),
      ...(options.installNow ? { installNow: options.installNow } : {}),
      ...(options.cancelWait ? { cancelWait: options.cancelWait } : {}),
      ...(options.cancelDownload
        ? { cancelDownload: options.cancelDownload }
        : {}),
      ...(options.openDownloadPage
        ? { openDownloadPage: options.openDownloadPage }
        : {}),
      check,
      dismissRollbackNotice,
      getChangelog,
      markChangelogSeen,
      ...(getGuardReport ? { getGuardReport } : {}),
    },
  };

  return {
    install,
    check,
    dismissRollbackNotice,
    getChangelog,
    markChangelogSeen,
    getGuardReport,
    setInfo: (next: DesktopVersionInfo) => {
      currentInfo = next;
    },
    push: (next: DesktopUpdateState) => act(() => listener?.(next)),
  };
}

// jsdom does not implement showModal() focus movement; mimic Chromium so focus
// capture and restoration tests cover real top-layer <dialog> behavior.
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
  delete desktopWindow.lingerDesktop;
  window.localStorage.removeItem(MODULE_ACTIVITY_STORAGE_KEY);
  window.history.replaceState({}, "", "/");
  await setLanguage("en");
});

describe("DesktopUpdate v12 orb and macOS sheet", () => {
  it("renders nothing in browsers and reports false from openDesktopUpdatePanel()", () => {
    const { container } = render(<DesktopUpdateEntry />);
    expect(container).toBeEmptyDOMElement();
    expect(openDesktopUpdatePanel()).toBe(false);
    expect(
      window.dispatchEvent(
        new CustomEvent(DESKTOP_UPDATE_PANEL_OPEN_EVENT, { cancelable: true }),
      ),
    ).toBe(true);
  });

  it("silently checks when idle via openDesktopUpdatePanel(), shows an auto-dismissing up-to-date capsule instead of a dialog, and opens the dialog only if an update or error arrives", async () => {
    let resolveCheck!: () => void;
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      changelog: SAMPLE_FEED,
    });
    mock.check.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const { unmount } = render(<DesktopUpdateEntry />);

    // Wait for runtime to subscribe, then trigger manual check while idle.
    await waitFor(() => expect(openDesktopUpdatePanel()).toBe(true));
    expect(screen.queryByTestId("desktop-update-orb")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mock.check).toHaveBeenCalledOnce();

    // Settling back to idle shows the lightweight top capsule without opening the sheet.
    mock.push({ kind: "checking" });
    expect(screen.queryByRole("dialog")).toBeNull();
    mock.push({ kind: "idle" });
    await act(async () => {
      resolveCheck();
    });

    const toast = await screen.findByTestId("desktop-update-uptodate-toast");
    expect(toast).toHaveTextContent("You're up to date (v0.1.16)");
    expect(toast.parentElement).toBe(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();

    // A second manual check that finds an update opens the sheet automatically.
    mock.check.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    mock.push({ kind: "checking" });
    mock.push({
      kind: "ready",
      version: "0.1.17",
      scope: "web",
      action: "reload-page",
    });
    await act(async () => {
      resolveCheck();
    });

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(within(dialog).getByText("Current v0.1.16")).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Update Now" }),
    ).toBeVisible();
    unmount();

    // When a check fails on an already-current version, opening the sheet hides
    // duplicate current-version footer metadata and offers Try Again.
    const failedMock = installMockUpdater({
      initialState: { kind: "failed", error: "Network timeout" },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const failedOrb = await screen.findByTestId("desktop-update-orb");
    expect(failedOrb).toHaveAccessibleName("Update failed · Click to retry");
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    const failedDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.16",
    });
    expect(within(failedDialog).queryByText("Current v0.1.16")).toBeNull();
    fireEvent.click(
      within(failedDialog).getByRole("button", { name: "Try Again" }),
    );
    expect(failedMock.check).toHaveBeenCalledOnce();
    failedMock.push({ kind: "checking" });
    expect(
      within(failedDialog).getByRole("button", { name: "Checking…" }),
    ).toBeDisabled();
    // If retry settles back to idle, the open sheet switches to read-only Close.
    failedMock.push({ kind: "idle" });
    expect(
      within(failedDialog).queryByRole("button", { name: "Check for Updates" }),
    ).toBeNull();
    expect(
      within(failedDialog).getAllByRole("button", { name: "Close" }),
    ).toHaveLength(2);
  });

  it("renders the ready orb, single-version notes (no history), and installs on Update Now", async () => {
    const mock = installMockUpdater({
      initialState: {
        kind: "ready",
        version: "0.1.17",
        scope: "web",
        action: "reload-page",
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAttribute("data-state", "ready");
    expect(orb).toHaveAccessibleName("Update v0.1.17 ready · Click to update");
    expect(screen.getByTestId("desktop-update-orb-signal")).toHaveAttribute(
      "data-tone",
      "amber",
    );

    orb.focus();
    fireEvent.click(orb);
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(
      within(dialog).queryByTestId("desktop-update-icon-badge"),
    ).toBeNull();
    expect(
      within(dialog).getByRole("button", { name: "Update Now" }),
    ).toHaveFocus();
    expect(
      within(dialog).getByText("Ready to install with a quick page reload"),
    ).toBeVisible();
    expect(
      await within(dialog).findByText(/Incremental hot updates:/),
    ).toBeVisible();
    expect(
      within(dialog).getByText(
        "Fixed local voice memory fallback notice under load.",
      ),
    ).toBeVisible();
    // Never renders historical releases from the feed.
    expect(
      within(dialog).queryByText(/Older archive heading/),
    ).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Update Now" }));
    expect(mock.install).toHaveBeenCalledOnce();

    // Native dialog cancel (Esc) closes the sheet and restores focus to the orb.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(orb).toHaveFocus();
  });

  it("shows localized Chinese notes and falls back to a single sentence when a release lacks notes", async () => {
    await setLanguage("zh-CN");
    installMockUpdater({
      initialState: {
        kind: "ready",
        version: "0.1.17",
        scope: "backend",
        action: "restart-services",
      },
      changelog: SAMPLE_FEED,
    });
    const { unmount } = render(<DesktopUpdateEntry />);

    const readyOrb = await screen.findByTestId("desktop-update-orb");
    expect(readyOrb).toHaveAccessibleName(
      zhCN.desktopUpdate.tooltipReady.replace("{version}", "0.1.17"),
    );
    fireEvent.click(readyOrb);
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(
      within(dialog).getByText(zhCN.desktopUpdate.subReadyServices),
    ).toBeVisible();
    expect(
      await within(dialog).findByText("ZH incremental hot updates\uff1a"),
    ).toBeVisible();
    expect(
      within(dialog).getByText(
        zhCN.desktopUpdate.currentVersion.replace("{version}", "0.1.16"),
      ),
    ).toBeVisible();
    expect(
      within(dialog).queryByText(/ZH older archive heading/),
    ).not.toBeInTheDocument();
    unmount();

    // Missing release entry (e.g. shell update 0.2.0) shows single fallback line + Download CTA.
    const shellMock = installMockUpdater({
      initialState: {
        kind: "available",
        version: "0.2.0",
        scope: "shell",
        action: "download-shell",
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const shellOrb = await screen.findByTestId("desktop-update-orb");
    expect(shellOrb).toHaveAccessibleName(
      zhCN.desktopUpdate.tooltipAvailable.replace("{version}", "0.2.0"),
    );
    fireEvent.click(shellOrb);
    const shellDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.2.0",
    });
    expect(
      await within(shellDialog).findByText(
        zhCN.desktopUpdate.notesEmptyFallback,
      ),
    ).toBeVisible();
    fireEvent.click(
      within(shellDialog).getByRole("button", {
        name: zhCN.desktopUpdate.download,
      }),
    );
    expect(shellMock.install).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows circular progress ring in downloading state, Hide-only footer, and disabled CTA in waiting state", async () => {
    const mock = installMockUpdater({
      initialState: {
        kind: "downloading",
        version: "0.1.17",
        scope: "web",
        progress: {
          bytesDownloaded: Math.round(5.2 * 1024 * 1024),
          bytesTotal: Math.round(9.6 * 1024 * 1024),
          changedModules: ["web"],
        },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAccessibleName("Downloading update v0.1.17 · 54%");
    expect(screen.queryByTestId("desktop-update-orb-signal")).toBeNull();

    fireEvent.click(orb);
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    const bar = within(dialog).getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "54");
    expect(within(dialog).getByText("54% — 5.2 of 9.6 MB")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Hide" })).toBeVisible();
    expect(
      within(dialog).queryByRole("button", { name: "Update Now" }),
    ).toBeNull();

    // Transition to task-waiting state.
    mock.push({ kind: "waiting", version: "0.1.17", scope: "backend" });
    expect(
      within(dialog).getByText("Ready once your active task finishes"),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Waiting…" }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "Not Now" }),
    ).toBeEnabled();

    // Clicking inside sheet padding keeps it open; clicking dialog backdrop closes it.
    fireEvent.click(screen.getByTestId("desktop-update-sheet-inner"));
    expect(screen.getByRole("dialog")).toBeVisible();
    fireEvent.click(dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows error-toned orb and banner for rollback, preserves notice on Esc/close, dismisses on Not Now/Try Again, and supersedes rollback on active update", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.1.16",
        rollbackNotice: {
          fromVersion: "0.1.17",
          toVersion: "0.1.16",
          reason: "healthcheck failed",
        },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAttribute("data-state", "rollback");
    expect(orb).toHaveAccessibleName(
      "Last update didn't finish · Click for details",
    );
    expect(screen.getByTestId("desktop-update-orb-signal")).toHaveAttribute(
      "data-tone",
      "error",
    );

    // Active state supersedes stale rollback notice.
    mock.push({ kind: "ready", version: "0.1.18", scope: "web" });
    expect(orb).toHaveAttribute("data-state", "ready");
    expect(screen.getByTestId("desktop-update-orb-signal")).toHaveAttribute(
      "data-tone",
      "amber",
    );

    // Back to idle brings rollback notice back until acknowledged.
    mock.push({ kind: "idle" });
    await waitFor(() => expect(orb).toHaveAttribute("data-state", "rollback"));

    fireEvent.click(orb);
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(
      within(dialog).getByTestId("desktop-update-icon-badge"),
    ).toBeVisible();
    const alert = within(dialog).getByRole("alert");
    expect(alert).toHaveTextContent(/Update verification did not finish/);
    expect(within(dialog).getByText("Current v0.1.16")).toBeVisible();
    // v12 renders the understated error footnote below the white notes plate,
    // never inside a tinted box inside the plate.
    expect(alert.closest(".linger-upd-group")).toBeNull();

    // Closing with × preserves the rollback notice so user can return.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mock.dismissRollbackNotice).not.toHaveBeenCalled();
    expect(screen.getByTestId("desktop-update-orb")).toBeVisible();

    // Reopen and click Try Again -> dismisses notice & calls check().
    fireEvent.click(screen.getByTestId("desktop-update-orb"));
    const reopened = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    fireEvent.click(
      within(reopened).getByRole("button", { name: "Try Again" }),
    );
    expect(mock.dismissRollbackNotice).toHaveBeenCalledOnce();
    expect(mock.check).toHaveBeenCalledOnce();
  });

  it("retries changelog loading on reopen after null, stale feed, or rejected fetch, and caches once matched", async () => {
    const staleFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-11-28T10:00:00Z",
      releases: [SAMPLE_FEED.releases[1]!],
    };
    const getChangelog = vi
      .fn<() => Promise<DesktopChangelogFeed | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(staleFeed)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(SAMPLE_FEED);
    installMockUpdater({
      initialState: { kind: "ready", version: "0.1.17", scope: "web" },
      getChangelog,
    });
    render(<DesktopUpdateEntry />);

    const orb = await screen.findByTestId("desktop-update-orb");

    // 1. Offline null response shows fallback without looping, then retries on reopen.
    for (const attempt of [1, 2, 3]) {
      fireEvent.click(orb);
      const dialog = await screen.findByRole("dialog", {
        name: "LingerX 0.1.17",
      });
      expect(
        await within(dialog).findByText(
          /Detailed release notes aren't available/,
        ),
      ).toBeVisible();
      expect(getChangelog).toHaveBeenCalledTimes(attempt);
      fireEvent.click(within(dialog).getByRole("button", { name: "Not Now" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }

    // 4. Matching feed renders notes for 0.1.17 and settles the cache.
    fireEvent.click(orb);
    const matchedDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(
      await within(matchedDialog).findByText(/Incremental hot updates:/),
    ).toBeVisible();
    expect(getChangelog).toHaveBeenCalledTimes(4);

    // 5. Reopening once matched reuses cached notes without re-fetching.
    fireEvent.click(
      within(matchedDialog).getByRole("button", { name: "Not Now" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(orb);
    const cachedDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(
      await within(cachedDialog).findByText(/Incremental hot updates:/),
    ).toBeVisible();
    expect(getChangelog).toHaveBeenCalledTimes(4);
  });

  it("defines Town Dark overrides, non-truncating menu width, wrapping footer, and scrollable error footnote (#627)", () => {
    const globalsCss = readFileSync(
      path.resolve(import.meta.dirname, "../../app/globals.css"),
      "utf8",
    );
    const updateCss = readFileSync(
      path.resolve(import.meta.dirname, "./desktop-update.css"),
      "utf8",
    );

    // Porcelain menus, Finder rename, inline name input, and confirm dialogs have Town Dark overrides.
    expect(globalsCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.app-dialog\.porcelain-confirm-dialog\s*\{/,
    );
    expect(globalsCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.app-dialog\.porcelain-confirm-dialog::backdrop\s*\{/,
    );
    expect(globalsCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.room-nav-action-menu\s*\{/,
    );
    expect(globalsCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.room-nav-row-renaming\s*\{/,
    );
    expect(globalsCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.inline-name-input\s*\{/,
    );
    // Sidebar context menu is wide enough not to truncate distinct snooze items into identical labels.
    expect(globalsCss).not.toMatch(
      /\.room-nav-action-menu\s*\{[^}]*width:\s*172px/,
    );
    expect(globalsCss).toMatch(
      /\.room-nav-action-menu\s*\{[^}]*min-width:\s*224px/,
    );
    // Confirm rename button uses semantic foreground contrast on hover instead of hardcoded white.
    expect(globalsCss).toMatch(
      /\.room-nav-rename-btn-confirm:hover\s*\{[^}]*hsl\(var\(--town-primary-foreground\)\)/,
    );

    // v12 desktop updater orb, tooltip, and sheet support Town Dark and responsive layout safety.
    expect(updateCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.linger-upd-orb\s*\{/,
    );
    expect(updateCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.app-dialog\.linger-upd-sheet\s*\{/,
    );
    expect(updateCss).toMatch(
      /:root\[data-theme="dark"\]\s+\.app-dialog\.linger-upd-sheet::backdrop\s*\{/,
    );
    expect(updateCss).toMatch(/\.linger-upd-footer\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(updateCss).toMatch(
      /\.linger-upd-err-footnote\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/s,
    );
    expect(updateCss).toMatch(/\.linger-upd-close::before\s*\{/);
  });

  it("survives malformed IPC state missing version, null onState payloads, and partial remote changelog blocks (#628)", async () => {
    const partialFeed = {
      schema: 1,
      generatedAt: "2026-12-08T00:00:00Z",
      releases: [
        null,
        { version: undefined, publishedAt: "2026-12-08", en: {}, zh: {} },
        {
          version: "0.1.16",
          publishedAt: "2026-12-08",
          en: {
            headline: "Headline without arrays",
          },
          zh: {
            highlights: [
              null,
              { summary: "Summary without title" },
              { title: "Title without summary" },
            ],
            fixes: [null, "Valid fix item"],
          },
        },
      ],
    } as unknown as DesktopChangelogFeed;

    const mock = installMockUpdater({
      initialState: {
        kind: "ready",
        scope: "shell",
      } as unknown as DesktopUpdateState,
      changelog: partialFeed,
    });
    const { unmount } = render(<DesktopUpdateEntry />);

    // Missing state.version falls back cleanly to currentVersion without throwing.
    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAttribute("data-state", "ready");
    expect(orb).toHaveAccessibleName("Update v0.1.16 ready · Click to update");

    // Null onState payloads are ignored safely.
    mock.push(null as unknown as DesktopUpdateState);
    expect(screen.getByTestId("desktop-update-orb")).toBeVisible();

    // Opening the sheet with partial English block (missing highlights/fixes) renders headline cleanly.
    fireEvent.click(orb);
    const enDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.16",
    });
    expect(
      await within(enDialog).findByText("Headline without arrays"),
    ).toBeVisible();
    unmount();

    // Chinese block missing headline and containing null/incomplete highlight items also renders cleanly.
    await setLanguage("zh-CN");
    installMockUpdater({
      initialState: {
        kind: "ready",
        version: "0.1.16",
        scope: "shell",
      },
      changelog: partialFeed,
    });
    render(<DesktopUpdateEntry />);
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const zhDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.16",
    });
    expect(
      await within(zhDialog).findByText("Summary without title"),
    ).toBeVisible();
    expect(within(zhDialog).getByText("Valid fix item")).toBeVisible();
  });

  it("never renders NaN%, width: NaN%, aria-valuenow=NaN, or strokeDashoffset=NaN for malformed progress (#628)", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const mock = installMockUpdater({
        initialState: {
          kind: "downloading",
          version: "0.4.0",
          progress: {
            bytesTotal: 52_428_800,
          } as unknown as NonNullable<
            Extract<DesktopUpdateState, { kind: "downloading" }>["progress"]
          >,
        },
        changelog: SAMPLE_FEED,
      });
      const { container } = render(<DesktopUpdateEntry />);

      const orb = await screen.findByTestId("desktop-update-orb");
      expect(orb).toHaveAccessibleName("Downloading update v0.4.0…");
      expect(orb.getAttribute("aria-label")).not.toContain("NaN");
      const arc = container.querySelector(".linger-upd-orb-ring-arc");
      expect(arc?.getAttribute("stroke-dashoffset")).not.toContain("NaN");

      fireEvent.click(orb);
      const dialog = await screen.findByRole("dialog", {
        name: "LingerX 0.4.0",
      });
      expect(dialog.textContent).not.toContain("NaN");
      expect(within(dialog).getByText("Preparing…")).toBeVisible();
      const bar = within(dialog).getByRole("progressbar");
      expect(bar.getAttribute("aria-valuenow")).toBeNull();
      const fill = dialog.querySelector<HTMLElement>(".linger-upd-fill");
      expect(fill?.getAttribute("data-indeterminate")).toBe("true");
      expect(fill?.style.width).toBe("");

      // Out-of-range progress clamps cleanly to [0, 100].
      mock.push({
        kind: "downloading",
        version: "0.4.0",
        progress: {
          bytesDownloaded: 150 * 1024 * 1024,
          bytesTotal: 100 * 1024 * 1024,
        },
      });
      expect(within(dialog).getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "100",
      );
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("wires waiting installNow/cancelWait, shell downloading cancelDownload, and failed openDownloadPage actions (#628)", async () => {
    const installNow = vi.fn(async () => {});
    const cancelWait = vi.fn(async () => {});
    const cancelDownload = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});

    const mock = installMockUpdater({
      initialState: {
        kind: "waiting",
        version: "0.4.0",
        scope: "backend",
      },
      changelog: SAMPLE_FEED,
      installNow,
      cancelWait,
      cancelDownload,
      openDownloadPage,
    });
    render(<DesktopUpdateEntry />);

    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });

    const stopAndUpdateBtn = within(dialog).getByRole("button", {
      name: "Stop Tasks & Update Now",
    });
    const cancelWaitBtn = within(dialog).getByRole("button", {
      name: "Cancel Waiting",
    });
    expect(stopAndUpdateBtn).toBeEnabled();
    expect(cancelWaitBtn).toBeEnabled();
    fireEvent.click(stopAndUpdateBtn);
    await waitFor(() => expect(installNow).toHaveBeenCalledOnce());
    await waitFor(() => expect(cancelWaitBtn).toBeEnabled());
    fireEvent.click(cancelWaitBtn);
    await waitFor(() => expect(cancelWait).toHaveBeenCalledOnce());
    await waitFor(() => expect(stopAndUpdateBtn).toBeEnabled());

    // Shell downloading exposes Cancel Download alongside Hide.
    mock.push({
      kind: "downloading",
      version: "0.4.0",
      scope: "shell",
      progress: {
        bytesDownloaded: 25 * 1024 * 1024,
        bytesTotal: 100 * 1024 * 1024,
      },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Cancel Download" }),
    );
    await waitFor(() => expect(cancelDownload).toHaveBeenCalledOnce());

    // Service downloading (web/backend) hides shell-only Cancel Download.
    mock.push({
      kind: "downloading",
      version: "0.4.0",
      scope: "web",
      progress: {
        bytesDownloaded: 5 * 1024 * 1024,
        bytesTotal: 10 * 1024 * 1024,
      },
    });
    expect(
      within(dialog).queryByRole("button", { name: "Cancel Download" }),
    ).toBeNull();

    // Failed state wires Download in Browser alongside Try Again.
    mock.push({ kind: "failed", error: "network timeout" });
    const downloadInBrowserBtn = within(dialog).getByRole("button", {
      name: "Download in Browser",
    });
    await waitFor(() => expect(downloadInBrowserBtn).toBeEnabled());
    fireEvent.click(downloadInBrowserBtn);
    await waitFor(() => expect(openDownloadPage).toHaveBeenCalledOnce());

    // Verify zh-CN translations render cleanly for waiting actions.
    await setLanguage("zh-CN");
    mock.push({ kind: "waiting", version: "0.4.0", scope: "backend" });
    expect(
      within(dialog).getByRole("button", {
        name: zhCN.desktopUpdate.stopTasksAndUpdateNow,
      }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", {
        name: zhCN.desktopUpdate.cancelWaiting,
      }),
    ).toBeVisible();
  });

  it("isolates unexpected render throws inside DesktopUpdateErrorBoundary without crashing the host shell (#628)", () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      function ExplodingChild(): never {
        throw new Error("boom from malformed updater payload");
      }
      render(
        <div data-testid="host-shell">
          <span>Workspace stays mounted</span>
          <DesktopUpdateErrorBoundary>
            <ExplodingChild />
          </DesktopUpdateErrorBoundary>
        </div>,
      );
      expect(screen.getByTestId("host-shell")).toBeVisible();
      expect(screen.getByText("Workspace stays mounted")).toBeVisible();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("stays 100% silent on pure bug-fix upgrades and silently advances markChangelogSeen", async () => {
    const bugFixOnlyFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-09T00:00:00Z",
      releases: [
        {
          version: "0.4.1",
          publishedAt: "2026-12-09",
          zh: {
            headline: "Stability fixes",
            highlights: [],
            fixes: ["Fixed transient reconnect notice."],
          },
          en: {
            headline: "Stability fixes",
            highlights: [],
            fixes: ["Fixed transient reconnect notice."],
          },
        },
      ],
    };

    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.4.1",
        shellVersion: "0.4.1",
        lastSeenChangelogVersion: "0.4.0",
      },
      guardReport: {
        currentVersion: "0.4.1",
        shellVersion: "0.4.1",
        channel: "stable",
        upgradedFrom: "0.4.0",
        lastSeenChangelogVersion: "0.4.0",
        daemonTelemetry: {
          attached: false,
          detachedDaemonsKept: 0,
          keptActiveOperations: 0,
          pendingBinaryRotation: false,
          autoResumedTasks: 0,
        },
        rollback: {
          available: false,
          rollbackSafe: false,
          bundleVerified: false,
          reason: "no_previous_release",
        },
        history: [],
      },
      changelog: bugFixOnlyFeed,
    });

    render(<DesktopUpdateEntry />);

    await waitFor(() =>
      expect(mock.markChangelogSeen).toHaveBeenCalledExactlyOnceWith("0.4.1"),
    );
    expect(screen.queryByTestId("desktop-whats-new-card")).toBeNull();
    expect(screen.queryByTestId("desktop-whats-new-orb")).toBeNull();
    expect(screen.queryByTestId("desktop-update-orb")).toBeNull();
  });

  it("merges multi-version highlights into 1 personalized Top-1 Gift Card with live Try it, Guard Report, and restraint watermark semantics", async () => {
    window.history.replaceState({}, "", "/t/tenant-42/rooms");
    // Seed recent local usage favoring Voice Mode over Models.
    recordModuleVisit("/t/tenant-42/settings/voice", Date.now());
    recordModuleVisit("/t/tenant-42/settings/voice", Date.now());
    recordModuleVisit("/t/tenant-42/settings/voice", Date.now());

    const multiVersionFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-09T00:00:00Z",
      releases: [
        {
          version: "0.4.0",
          publishedAt: "2026-12-09",
          zh: {
            headline: "Release 0.4.0",
            highlights: [
              {
                icon: "cpu",
                title: "Dual-engine local models",
                summary: "Faster startup on Apple silicon.",
              },
              {
                icon: "message",
                title: "<b>Streaming Voice Mode</b> javascript:alert(1)",
                summary:
                  "Low-latency local TTS replies with <script>x</script>.",
                module: "voice",
              },
            ],
            fixes: ["Fixed minor jitter"],
          },
          en: {
            headline: "Release 0.4.0",
            highlights: [
              {
                icon: "cpu",
                title: "Dual-engine local models",
                summary: "Faster startup on Apple silicon.",
              },
              {
                icon: "message",
                title: "<b>Streaming Voice Mode</b> javascript:alert(1)",
                summary:
                  "Low-latency local TTS replies with <script>x</script>.",
                module: "voice",
              },
            ],
            fixes: ["Fixed minor jitter"],
          },
        },
        {
          version: "0.3.9",
          publishedAt: "2026-12-06",
          zh: {
            headline: "Release 0.3.9",
            highlights: [
              {
                icon: "sparkles",
                title: "Wiki report heatmap",
                summary: "Monthly activity view in Wiki.",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "Release 0.3.9",
            highlights: [
              {
                icon: "sparkles",
                title: "Wiki report heatmap",
                summary: "Monthly activity view in Wiki.",
              },
            ],
            fixes: [],
          },
        },
      ],
    };

    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.4.0",
        shellVersion: "0.4.0",
        lastSeenChangelogVersion: "0.3.8",
      },
      guardReport: {
        currentVersion: "0.4.0",
        shellVersion: "0.4.0",
        channel: "stable",
        upgradedFrom: "0.3.9",
        lastSeenChangelogVersion: "0.3.8",
        daemonTelemetry: {
          attached: true,
          detachedDaemonsKept: 1,
          keptActiveOperations: 2,
          pendingBinaryRotation: false,
          autoResumedTasks: 0,
        },
        rollback: {
          available: true,
          rollbackSafe: true,
          targetVersion: "0.3.9",
          bundleVerified: true,
        },
        history: [],
      },
      changelog: multiVersionFeed,
    });

    render(<DesktopUpdateEntry />);

    // Single merged Gift Card auto-opens with personalized Top-1 (Voice Mode) expanded.
    const card = await screen.findByTestId("desktop-whats-new-card");
    expect(card).toBeVisible();
    expect(within(card).getByText("What's New Highlight")).toBeVisible();
    expect(within(card).getByText("0.3.8 \u2192 0.4.0")).toBeVisible();

    const topCard = within(card).getByTestId("desktop-whats-new-top-highlight");
    expect(topCard).toHaveTextContent("Streaming Voice Mode");
    // Personalized Top-1 (score > 0) displays subtle "For you" micro-badge.
    expect(
      within(topCard).getByTestId("desktop-whats-new-for-you"),
    ).toHaveTextContent("For you");
    // HTML tags and javascript: URIs are stripped cleanly.
    expect(topCard.innerHTML).not.toContain("<script");
    expect(topCard.textContent).not.toContain("javascript:");

    // Popover mode portals to document.body so it survives hidden drawer parents.
    const popoverEl = card.closest("aside.linger-gift-popover");
    expect(popoverEl?.parentElement).toBe(document.body);

    // Remaining highlights from both 0.4.0 and 0.3.9 are clickable buttons in the folded list.
    const folded = within(card).getByTestId("desktop-whats-new-folded-list");
    const modelBtn = within(folded).getByRole("button", {
      name: "Dual-engine local models",
    });
    expect(modelBtn).toBeVisible();
    expect(
      within(folded).getByRole("button", { name: "Wiki report heatmap" }),
    ).toBeVisible();

    // Clicking a folded item swaps it into the featured preview box in-place and hides "For you" (score === 0).
    fireEvent.click(modelBtn);
    expect(
      within(card).getByTestId("desktop-whats-new-top-highlight"),
    ).toHaveTextContent("Dual-engine local models");
    expect(
      within(card).getByTestId("desktop-whats-new-top-highlight"),
    ).toHaveTextContent("Faster startup on Apple silicon.");
    expect(within(card).queryByTestId("desktop-whats-new-for-you")).toBeNull();
    // Previously featured Voice Mode moved into the folded list; clicking it swaps back cleanly.
    const swappedBackBtn = within(
      within(card).getByTestId("desktop-whats-new-folded-list"),
    ).getByRole("button", { name: /Streaming Voice Mode/ });
    fireEvent.click(swappedBackBtn);
    expect(
      within(card).getByTestId("desktop-whats-new-for-you"),
    ).toHaveTextContent("For you");

    // Real 1-line Guard Report is displayed at the bottom.
    expect(
      within(card).getByTestId("desktop-whats-new-guard-report"),
    ).toHaveTextContent(
      "Guard report: 2 active tasks stayed online during upgrade.",
    );

    // Restraint watermark: closing with Close keeps Gift orb visible and does NOT mark seen.
    fireEvent.click(within(card).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-whats-new-card")).toBeNull(),
    );
    expect(mock.markChangelogSeen).not.toHaveBeenCalled();
    const giftOrb = screen.getByTestId("desktop-whats-new-orb");
    expect(giftOrb).toBeVisible();

    // Reopening via Gift orb moves focus into popover; Escape restores focus back to Gift orb.
    fireEvent.click(giftOrb);
    const reopenedCard = await screen.findByTestId("desktop-whats-new-card");
    const reopenedPopover = reopenedCard.closest("aside.linger-gift-popover");
    expect(document.activeElement).toBe(reopenedPopover);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-whats-new-card")).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(giftOrb));

    // Reopening again and clicking Try it navigates to the live route & marks seen.
    fireEvent.click(giftOrb);
    const reopenedAgain = await screen.findByTestId("desktop-whats-new-card");
    fireEvent.click(
      within(reopenedAgain).getByTestId("desktop-whats-new-try-btn"),
    );
    await waitFor(() => {
      expect(window.location.pathname).toBe("/t/tenant-42/settings/voice");
      expect(mock.markChangelogSeen).toHaveBeenCalledExactlyOnceWith("0.4.0");
      expect(screen.queryByTestId("desktop-whats-new-card")).toBeNull();
      expect(screen.queryByTestId("desktop-whats-new-orb")).toBeNull();
    });

    // Replay anytime via openDesktopWhatsNewPanel() opens the modal Gift Card.
    act(() => {
      expect(openDesktopWhatsNewPanel()).toBe(true);
    });
    const replayed = await screen.findByTestId("desktop-whats-new-card");
    expect(replayed).toBeVisible();
    fireEvent.click(within(replayed).getByTestId("desktop-whats-new-got-it"));
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-whats-new-card")).toBeNull(),
    );
  });

  it("uses only semantic CSS variables for Gift Rail styles and contains zero exclamation marks in new update copy", () => {
    const updateCss = readFileSync(
      path.resolve(import.meta.dirname, "./desktop-update.css"),
      "utf8",
    );
    const giftCssStart = updateCss.indexOf(".linger-gift-orb");
    expect(giftCssStart).toBeGreaterThan(-1);
    const giftCss = updateCss.slice(giftCssStart);

    expect(giftCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(giftCss).not.toMatch(/\brgba?\s*\(/i);
    expect(giftCss).toContain("-webkit-app-region: no-drag");
    expect(giftCss).toContain("prefers-reduced-motion: reduce");
    expect(giftCss).toMatch(
      /\.app-dialog\.linger-gift-modal[\s\S]*?overflow-y:\s*auto/,
    );

    const giftMsgKeys = Object.keys(desktopUpdateMessages).filter((k) =>
      k.startsWith("gift"),
    ) as Array<keyof typeof desktopUpdateMessages>;
    expect(giftMsgKeys.length).toBeGreaterThan(0);
    for (const key of giftMsgKeys) {
      const enVal = desktopUpdateMessages[key].source;
      const enForms =
        typeof enVal === "string" ? [enVal] : Object.values(enVal);
      for (const form of enForms) {
        expect(form).not.toMatch(/[!\uff01]/);
      }
      const zhVal = zhCN.desktopUpdate[key];
      const zhForms =
        typeof zhVal === "string" ? [zhVal] : Object.values(zhVal);
      for (const form of zhForms) {
        expect(form).not.toMatch(/[!\uff01]/);
      }
    }
    expect(desktopUpdateMessages.giftTitle.source).toBe("What's New Highlight");
    expect(zhCN.desktopUpdate.giftTitle).toBe("\u65b0\u7248\u672c\u4eae\u70b9");
    expect(desktopUpdateMessages.giftForYou.source).toBe("For you");
    expect(zhCN.desktopUpdate.giftForYou).toBe("\u4e3a\u4f60\u7cbe\u9009");
  });

  it("preserves multi-version replay highlights after marking seen and shows explicit loading & error states", async () => {
    const replayFeed: DesktopChangelogFeed = {
      schema: 1,
      generatedAt: "2026-12-09T00:00:00Z",
      releases: [
        {
          version: "0.3.11",
          publishedAt: "2026-12-09",
          zh: { headline: "0.3.11 fixes", highlights: [], fixes: ["Bug fix"] },
          en: { headline: "0.3.11 fixes", highlights: [], fixes: ["Bug fix"] },
        },
        {
          version: "0.3.9",
          publishedAt: "2026-12-07",
          zh: {
            headline: "0.3.9 features",
            highlights: [
              {
                icon: "sparkles",
                title: "Knowledge Graph Canvas",
                summary: "Visual map of linked Wiki pages.",
                module: "wiki",
              },
            ],
            fixes: [],
          },
          en: {
            headline: "0.3.9 features",
            highlights: [
              {
                icon: "sparkles",
                title: "Knowledge Graph Canvas",
                summary: "Visual map of linked Wiki pages.",
                module: "wiki",
              },
            ],
            fixes: [],
          },
        },
      ],
    };

    let resolveChangelog!: (feed: DesktopChangelogFeed | null) => void;
    let rejectNext = false;
    const getChangelog = vi.fn(
      () =>
        new Promise<DesktopChangelogFeed | null>((resolve, reject) => {
          if (rejectNext) {
            reject(new Error("offline"));
            return;
          }
          resolveChangelog = resolve;
        }),
    );

    installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.3.11",
        shellVersion: "0.3.11",
        lastSeenChangelogVersion: "0.3.11",
      },
      guardReport: {
        currentVersion: "0.3.11",
        shellVersion: "0.3.11",
        channel: "stable",
        upgradedFrom: "0.3.7",
        lastSeenChangelogVersion: "0.3.11",
        daemonTelemetry: {
          attached: false,
          detachedDaemonsKept: 0,
          keptActiveOperations: 0,
          pendingBinaryRotation: false,
          autoResumedTasks: 0,
        },
        rollback: {
          available: false,
          rollbackSafe: false,
          bundleVerified: false,
          reason: "no_previous_release",
        },
        history: [],
      },
    });
    const host = (
      window as { lingerDesktop?: { update: Record<string, unknown> } }
    ).lingerDesktop!;
    host.update.getChangelog = getChangelog;

    render(<DesktopUpdateEntry />);
    await waitFor(() => expect(openDesktopWhatsNewPanel()).toBe(true));

    // While replay changelog fetch is pending, shows loading indicator (NOT bug-fix fallback copy).
    const loadingCard = await screen.findByTestId("desktop-whats-new-card");
    expect(
      within(loadingCard).getByTestId("desktop-whats-new-loading"),
    ).toBeVisible();
    expect(
      within(loadingCard).queryByTestId("desktop-whats-new-fallback"),
    ).toBeNull();

    // Once resolved, merges (0.3.7, 0.3.11] and renders the intermediate 0.3.9 highlight.
    await act(async () => {
      resolveChangelog(replayFeed);
    });
    expect(
      await within(loadingCard).findByTestId("desktop-whats-new-top-highlight"),
    ).toHaveTextContent("Knowledge Graph Canvas");
    expect(within(loadingCard).getByText("0.3.7 \u2192 0.3.11")).toBeVisible();

    fireEvent.click(
      within(loadingCard).getByTestId("desktop-whats-new-got-it"),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-whats-new-card")).toBeNull(),
    );

    // When replay changelog fetch fails, displays explicit error copy rather than bug-fix fallback.
    rejectNext = true;
    act(() => {
      expect(openDesktopWhatsNewPanel()).toBe(true);
    });
    const errorCard = await screen.findByTestId("desktop-whats-new-card");
    expect(
      await within(errorCard).findByTestId("desktop-whats-new-error"),
    ).toHaveTextContent(desktopUpdateMessages.giftLoadError.source);
    expect(
      within(errorCard).queryByTestId("desktop-whats-new-fallback"),
    ).toBeNull();
  });

  it("renders the deferred background engine strip across phases with drain, cancel-drain, and two-step force-switch confirmation", async () => {
    installMockUpdater({
      initialState: { kind: "idle" },
      info: { appVersion: "0.16.20", shellVersion: "0.16.20" },
    });
    let deferredListener: ((next: unknown) => void) | undefined;
    const drainAndSwitch = vi.fn(async () => {});
    const cancelDrain = vi.fn(async () => {});
    const forceSwitch = vi.fn(async () => {});

    const host = (
      window as { lingerDesktop?: { update: Record<string, unknown> } }
    ).lingerDesktop!;
    host.update.getDeferredBackgroundUpgrade = vi.fn(async () => ({
      phase: "pending",
      mode: "natural_idle",
      runningVersion: "0.16.19",
      targetVersion: "0.16.20",
      activeOperations: 2,
      activeModelInvokes: 1,
      pendingComponents: ["local_server", "daemon"],
    }));
    host.update.onDeferredBackgroundUpgrade = vi.fn(
      (cb: (next: unknown) => void) => {
        deferredListener = cb;
        return () => {
          deferredListener = undefined;
        };
      },
    );
    host.update.drainAndSwitchBackgroundEngine = drainAndSwitch;
    host.update.cancelBackgroundEngineDrain = cancelDrain;
    host.update.forceSwitchBackgroundEngine = forceSwitch;

    const { container } = render(
      <aside
        data-testid="collapsed-nav-aside"
        style={{ width: "62px", transform: "translateX(0px)" }}
      >
        <DesktopUpdateEntry />
      </aside>,
    );

    // Pending with 3 active tasks -> portals to document.body (outside the
    // transformed 62px <aside> containing block) so it docks cleanly in the
    // viewport bottom-right even in Simple/Collapsed sidebar modes.
    const strip = await screen.findByTestId("desktop-deferred-upgrade-strip");
    expect(strip).toBeVisible();
    expect(strip.parentElement).toBe(document.body);
    expect(
      container
        .querySelector('[data-testid="collapsed-nav-aside"]')
        ?.contains(strip),
    ).toBe(false);
    expect(strip).toHaveTextContent(/3/);
    expect(strip).toHaveTextContent(/0\.16\.20/);

    // Clicking Drain triggers drainAndSwitchBackgroundEngine.
    fireEvent.click(within(strip).getByTestId("desktop-deferred-drain"));
    expect(drainAndSwitch).toHaveBeenCalledOnce();

    // Switching to draining mode replaces Drain with Cancel Drain.
    await act(async () => {
      deferredListener?.({
        phase: "pending",
        mode: "draining",
        runningVersion: "0.16.19",
        targetVersion: "0.16.20",
        activeOperations: 1,
        activeModelInvokes: 0,
        pendingComponents: ["daemon"],
      });
    });
    fireEvent.click(within(strip).getByTestId("desktop-deferred-cancel-drain"));
    await waitFor(() => expect(cancelDrain).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(within(strip).getByTestId("desktop-deferred-force")).toBeEnabled(),
    );

    // Force switch requires explicit two-step confirmation.
    fireEvent.click(within(strip).getByTestId("desktop-deferred-force"));
    expect(forceSwitch).not.toHaveBeenCalled();
    fireEvent.click(within(strip).getByTestId("desktop-deferred-cancel-force"));
    expect(forceSwitch).not.toHaveBeenCalled();

    fireEvent.click(within(strip).getByTestId("desktop-deferred-force"));
    fireEvent.click(
      within(strip).getByTestId("desktop-deferred-confirm-force"),
    );
    expect(forceSwitch).toHaveBeenCalledOnce();

    // Switching phase hides action buttons.
    await act(async () => {
      deferredListener?.({
        phase: "switching",
        mode: "natural_idle",
        targetVersion: "0.16.20",
        activeOperations: 0,
        activeModelInvokes: 0,
        pendingComponents: ["daemon"],
      });
    });
    expect(within(strip).queryByTestId("desktop-deferred-force")).toBeNull();

    // Failed phase shows retry button.
    await act(async () => {
      deferredListener?.({
        phase: "failed",
        mode: "natural_idle",
        targetVersion: "0.16.20",
        activeOperations: 0,
        activeModelInvokes: 0,
        pendingComponents: ["daemon"],
        lastError: "switch failed",
      });
    });
    fireEvent.click(within(strip).getByTestId("desktop-deferred-retry"));
    expect(drainAndSwitch).toHaveBeenCalledTimes(2);

    // Returning to idle hides the strip completely.
    await act(async () => {
      deferredListener?.({
        phase: "idle",
        mode: "natural_idle",
        activeOperations: 0,
        activeModelInvokes: 0,
        pendingComponents: [],
      });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-deferred-upgrade-strip")).toBeNull(),
    );
  });

  it("explains breaking_update waitingReason inside DesktopUpdateSheet", async () => {
    installMockUpdater({
      initialState: {
        kind: "waiting",
        version: "0.17.0",
        waitingReason: "breaking_update",
      },
      info: { appVersion: "0.16.20", shellVersion: "0.16.20" },
    });

    render(<DesktopUpdateEntry />);
    const orb = await screen.findByRole("button");
    fireEvent.click(orb);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      desktopUpdateMessages.subWaitingBreaking.source,
    );
  });

  it("explains desktop_owned_runtime_proxy waitingReason inside DesktopUpdateSheet", async () => {
    installMockUpdater({
      initialState: {
        kind: "waiting",
        version: "0.17.0",
        waitingReason: "desktop_owned_runtime_proxy",
      },
      info: { appVersion: "0.16.20", shellVersion: "0.16.20" },
    });

    render(<DesktopUpdateEntry />);
    const orb = await screen.findByRole("button");
    fireEvent.click(orb);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      desktopUpdateMessages.subWaitingCleanRestart.source,
    );
  });

  it("shows a one-time completion toast after a 2+1 hot-update, opens release notes with installed clarity, and acknowledges via markChangelogSeen", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.1.17",
        shellVersion: "0.1.16",
        completedUpdate: { version: "0.1.17", fromVersion: "0.1.16" },
      },
      changelog: SAMPLE_FEED,
    });
    const { unmount } = render(<DesktopUpdateEntry />);

    const toast = await screen.findByTestId("desktop-update-completed-toast");
    expect(toast).toHaveTextContent("Updated to LingerX 0.1.17");
    expect(toast.parentElement).toBe(document.body);

    fireEvent.click(
      within(toast).getByRole("button", { name: "Release notes" }),
    );
    expect(mock.markChangelogSeen).toHaveBeenCalledWith("0.1.17");
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull(),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(within(dialog).getByText("Just updated — up to date")).toBeVisible();
    expect(
      await within(dialog).findByTestId("desktop-update-installed-eyebrow"),
    ).toHaveTextContent("Installed version 0.1.17 · Release notes");
    expect(within(dialog).getByText(/Incremental hot updates:/)).toBeVisible();
    // Read-only release notes card hides duplicate current-version footer and Check for Updates CTA.
    expect(within(dialog).queryByText("Current v0.1.17")).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Check for Updates" }),
    ).toBeNull();
    // Only the top-right X close icon and the single bottom-right Close button exist.
    expect(within(dialog).getAllByRole("button")).toHaveLength(2);
    expect(
      within(dialog).getAllByRole("button", { name: "Close" }),
    ).toHaveLength(2);

    // Closing and triggering openDesktopUpdatePanel() while idle runs a silent check
    // rather than reopening an empty up-to-date dialog.
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Close" })[1]!,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      await screen.findByTestId("desktop-update-uptodate-toast"),
    ).toHaveTextContent("You're up to date (v0.1.17)");
    unmount();

    // Dismissing the completion toast directly marks the version seen without opening the dialog.
    await setLanguage("zh-CN");
    const zhMock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.1.17",
        shellVersion: "0.1.16",
        completedUpdate: { version: "0.1.17", fromVersion: "0.1.16" },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const zhToast = await screen.findByTestId("desktop-update-completed-toast");
    expect(zhToast).toHaveTextContent(
      zhCN.desktopUpdate.completedToast.replace("{version}", "0.1.17"),
    );
    fireEvent.click(
      within(zhToast).getByRole("button", {
        name: zhCN.desktopUpdate.dismissNotice,
      }),
    );
    expect(zhMock.markChangelogSeen).toHaveBeenCalledWith("0.1.17");
    await waitFor(() =>
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("auto-dismisses the completion toast after 8s while pausing on hover", async () => {
    vi.useFakeTimers();
    try {
      const mock = installMockUpdater({
        initialState: { kind: "idle" },
        info: {
          appVersion: "0.1.17",
          shellVersion: "0.1.16",
          completedUpdate: { version: "0.1.17", fromVersion: "0.1.16" },
        },
        changelog: SAMPLE_FEED,
      });
      render(<DesktopUpdateEntry />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const toast = screen.getByTestId("desktop-update-completed-toast");
      expect(toast).toBeVisible();

      // Hover pauses auto-dismiss so users can click Release notes comfortably.
      fireEvent.mouseEnter(toast);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(
        screen.getByTestId("desktop-update-completed-toast"),
      ).toBeVisible();
      expect(mock.markChangelogSeen).not.toHaveBeenCalled();

      // Focusing a button keeps pause active even if the pointer crosses and leaves.
      const notesBtn = within(toast).getByRole("button", {
        name: "Release notes",
      });
      fireEvent.focus(notesBtn);
      fireEvent.mouseLeave(toast);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(
        screen.getByTestId("desktop-update-completed-toast"),
      ).toBeVisible();
      expect(mock.markChangelogSeen).not.toHaveBeenCalled();

      // Transient non-idle state unmounts the toast while focused; returning to
      // idle remounts it with fresh hover/focus flags so auto-dismiss runs cleanly.
      mock.push({ kind: "failed", error: "transient" });
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull();
      mock.push({ kind: "idle" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(
        screen.getByTestId("desktop-update-completed-toast"),
      ).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(screen.queryByTestId("desktop-update-completed-toast")).toBeNull();
      expect(mock.markChangelogSeen).toHaveBeenCalledWith("0.1.17");
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-dismisses the manual up-to-date capsule after 4s", async () => {
    vi.useFakeTimers();
    try {
      installMockUpdater({
        initialState: { kind: "idle" },
        changelog: SAMPLE_FEED,
      });
      render(<DesktopUpdateEntry />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      act(() => {
        expect(openDesktopUpdatePanel()).toBe(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(
        screen.getByTestId("desktop-update-uptodate-toast"),
      ).toHaveTextContent("You're up to date (v0.1.16)");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores intermediate idle while api.check() is in flight and opens the sheet when ready arrives", async () => {
    let resolveCheck!: () => void;
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      changelog: SAMPLE_FEED,
    });
    mock.check.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    render(<DesktopUpdateEntry />);
    await vi.waitFor(() => {
      let opened = false;
      act(() => {
        opened = openDesktopUpdatePanel();
      });
      expect(opened).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();

    // Intermediate checking -> idle while api.check() is still pending (e.g.
    // concurrent updater finishing first or async staging) must NOT flash
    // "You're up to date" or drop manualCheckRef — even if the user re-clicks
    // Check for Updates while checking is in progress.
    mock.push({ kind: "checking" });
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();
    mock.push({ kind: "idle" });
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Once the real update arrives before check() resolves, open the sheet.
    mock.push({
      kind: "ready",
      version: "0.1.17",
      scope: "web",
      action: "reload-page",
    });
    await act(async () => {
      resolveCheck();
    });

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(
      within(dialog).getByRole("button", { name: "Update Now" }),
    ).toBeVisible();
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
  });

  it("still calls api.check() when manually triggered during an existing background check", async () => {
    let resolveCheck!: () => void;
    const mock = installMockUpdater({
      initialState: { kind: "checking" },
      changelog: SAMPLE_FEED,
    });
    mock.check.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    render(<DesktopUpdateEntry />);
    await vi.waitFor(() => {
      let opened = false;
      act(() => {
        opened = openDesktopUpdatePanel();
      });
      expect(opened).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledOnce();

    // Intermediate idle while api.check() is pending is ignored; settling in
    // idle once api.check() resolves shows the up-to-date capsule.
    mock.push({ kind: "idle" });
    expect(screen.queryByTestId("desktop-update-uptodate-toast")).toBeNull();
    await act(async () => {
      resolveCheck();
    });
    expect(
      await screen.findByTestId("desktop-update-uptodate-toast"),
    ).toHaveTextContent("You're up to date (v0.1.16)");
  });

  it("falls back to currentVersion for non-numeric rollback sentinel toVersion and normalizes v-prefixed downloading labels", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "v0.1.16",
        rollbackNotice: {
          fromVersion: "0.1.17",
          toVersion: "baseline",
          reason: "Health check failed",
        },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);
    const orb = await screen.findByTestId("desktop-update-orb");
    fireEvent.click(orb);

    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(dialog).toHaveTextContent(
      "Last update didn't finish; still on v0.1.16",
    );
    expect(dialog).not.toHaveTextContent("vbaseline");

    mock.push({
      kind: "downloading",
      version: "v0.1.17",
      scope: "shell",
      progress: {
        bytesDownloaded: 5 * 1024 * 1024,
        bytesTotal: 10 * 1024 * 1024,
        changedModules: ["shell"],
      },
    });
    expect(dialog).toHaveTextContent("Downloading LingerX 0.1.17");
    expect(dialog).not.toHaveTextContent("Downloading LingerX v0.1.17");
  });

  it("displays cached .part resume progress, inline auto-retry status, distinct network vs verification download failure callouts, and native menu onOpenPanel feedback", async () => {
    let openPanelListener:
      | ((payload: {
          readonly source: "app-menu" | "tray";
          readonly checkStarted?: boolean;
        }) => void)
      | undefined;
    const download = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: { appVersion: "0.10.3", shellVersion: "0.10.3" },
      changelog: SAMPLE_FEED,
      openDownloadPage,
    });
    const updateApi = (
      desktopWindow.lingerDesktop as { update: Record<string, unknown> }
    ).update;
    updateApi.download = download;
    updateApi.onOpenPanel = vi.fn((cb: typeof openPanelListener) => {
      openPanelListener = cb;
      return () => {
        openPanelListener = undefined;
      };
    });

    render(<DesktopUpdateEntry />);
    await waitFor(() => expect(openPanelListener).toBeDefined());

    // 1. Native App Menu triggers Check for Updates -> immediately opens centered modal
    // showing checking, then up-to-date badge with timestamp on idle.
    act(() => {
      openPanelListener?.({ source: "app-menu", checkStarted: true });
    });
    mock.push({ kind: "checking" });
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Checking for updates…");
    mock.push({ kind: "idle" });
    expect(
      await within(dialog).findByTestId("desktop-update-uptodate-badge"),
    ).toBeInTheDocument();
    expect(dialog).toHaveTextContent(/LingerX is up to date · Checked at/);

    // 2. Downloading with pre-existing .part bytes and proxy retry state shows cached %
    // (never stuck at 0%) plus retry banner in EN and zh-CN.
    mock.push({
      kind: "downloading",
      version: "0.10.4",
      scope: "shell",
      progress: {
        bytesDownloaded: Math.round(84.2 * 1024 * 1024),
        bytesTotal: Math.round(193 * 1024 * 1024),
        resumedBytes: Math.round(84.2 * 1024 * 1024),
        retrying: true,
        attempt: 3,
        maxAttempts: 64,
        retryDelayMs: 2_000,
        errorKind: "network",
        errorMessage: "read ECONNRESET",
        changedModules: ["shell"],
      },
    });
    expect(dialog).toHaveTextContent("44% — 84.2 of 193 MB");
    const retryBanner = within(dialog).getByTestId(
      "desktop-update-retry-banner",
    );
    expect(retryBanner).toHaveTextContent(
      "Connection interrupted — resuming automatically (retry 3)…",
    );

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(retryBanner).toHaveTextContent(
      zhCN.desktopUpdate.downloadingRetrying.replace("{attempt}", "3"),
    );

    // 3. Exhausted network retries distinguish network interruption, show cached bytes,
    // and wire Retry Download to api.download() + Open Release Page.
    mock.push({
      kind: "failed",
      phase: "download",
      version: "0.10.4",
      errorKind: "network",
      resumedBytes: Math.round(84.2 * 1024 * 1024),
      bytesTotal: Math.round(193 * 1024 * 1024),
      attempts: 9,
      error: "read ECONNRESET",
    });
    const networkCallout = within(dialog).getByTestId(
      "desktop-update-error-callout",
    );
    expect(networkCallout).toHaveAttribute("data-error-kind", "network");
    expect(networkCallout).toHaveTextContent(
      zhCN.desktopUpdate.failedNetworkTitle,
    );
    expect(networkCallout).toHaveTextContent("84.2 / 193 MB");
    const retryBtn = within(dialog).getByRole("button", {
      name: zhCN.desktopUpdate.retryDownload,
    });
    const releasePageBtn = within(dialog).getByRole("button", {
      name: zhCN.desktopUpdate.openReleasePage,
    });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    await waitFor(() => expect(releasePageBtn).toBeEnabled());
    fireEvent.click(releasePageBtn);
    await waitFor(() => expect(openDownloadPage).toHaveBeenCalledOnce());

    // 4. Verification failure clearly distinguishes checksum/signature failure with Redownload CTA.
    mock.push({
      kind: "failed",
      phase: "download",
      version: "0.10.4",
      errorKind: "verification",
      error: "Update package does not match its checksum",
    });
    const verifyCallout = within(dialog).getByTestId(
      "desktop-update-error-callout",
    );
    expect(verifyCallout).toHaveAttribute("data-error-kind", "verification");
    expect(verifyCallout).toHaveTextContent(
      zhCN.desktopUpdate.failedVerificationTitle,
    );
    expect(
      within(dialog).getByRole("button", {
        name: zhCN.desktopUpdate.redownload,
      }),
    ).toBeVisible();
  });

  it("replays a cold-start or reload-buffered open_panel request once via consumePendingOpenPanel without duplicating live events (P1-4)", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      info: { appVersion: "0.10.3", shellVersion: "0.10.3" },
      changelog: SAMPLE_FEED,
    });
    const consumePendingOpenPanel = vi
      .fn()
      .mockResolvedValueOnce({ source: "app-menu", checkStarted: true })
      .mockResolvedValue(null);
    const updateApi = (
      desktopWindow.lingerDesktop as { update: Record<string, unknown> }
    ).update;
    let openPanelListener:
      | ((payload: {
          source: "app-menu" | "tray";
          checkStarted?: boolean;
        }) => void)
      | undefined;
    updateApi.onOpenPanel = vi.fn((cb: typeof openPanelListener) => {
      openPanelListener = cb;
      return () => {
        openPanelListener = undefined;
      };
    });
    updateApi.consumePendingOpenPanel = consumePendingOpenPanel;

    render(<DesktopUpdateEntry />);

    // Cold-start buffered event opens the dialog once with confirmed up-to-date badge.
    const dialog = await screen.findByRole("dialog");
    expect(consumePendingOpenPanel).toHaveBeenCalledTimes(1);
    expect(
      await within(dialog).findByTestId("desktop-update-uptodate-badge"),
    ).toBeVisible();
    expect(dialog).toHaveTextContent(/LingerX is up to date · Checked at/);

    // Dismissing the dialog keeps it closed (no duplicate replay).
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: "Close" })[0]!,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Subsequent live native menu trigger still opens immediately via onOpenPanel.
    act(() => {
      openPanelListener?.({ source: "tray", checkStarted: true });
      mock.push({ kind: "checking" });
    });
    const reopened = await screen.findByRole("dialog");
    expect(reopened).toHaveTextContent("Checking for updates…");
    expect(consumePendingOpenPanel).toHaveBeenCalledTimes(1);
  });

  it("shows distinct friendly EN and zh-CN copy for check vs install failures without exposing raw network or HTTP errors", async () => {
    try {
      // 1. English: manual check network failure must never expose net::ERR_* or "Could not complete update".
      await setLanguage("en");
      const mock = installMockUpdater({
        initialState: {
          kind: "failed",
          phase: "check",
          errorCode: "network",
          error: "net::ERR_INTERNET_DISCONNECTED",
        },
        changelog: SAMPLE_FEED,
      });
      const { unmount } = render(<DesktopUpdateEntry />);
      // Check failures keep the sidebar orb hidden; opening the sheet surfaces check-failed copy.
      await waitFor(() => {
        expect(screen.queryByTestId("desktop-update-orb")).toBeNull();
      });
      act(() => {
        expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
      });
      const dialog = await screen.findByRole("dialog", {
        name: "Unable to Check for Updates",
      });
      expect(dialog).toHaveTextContent(
        "Currently running 0.1.16. Could not reach the update server.",
      );
      expect(dialog).not.toHaveTextContent("Could not complete update");
      const alert = within(dialog).getByRole("alert");
      expect(alert).toHaveTextContent(
        "Unable to reach the update server. Check your internet connection and try again.",
      );
      expect(alert).not.toHaveAttribute("title");
      expect(dialog.textContent).not.toContain("ERR_INTERNET_DISCONNECTED");

      // 2. English: install failure uses install subtitle and never leaks HTTP 502.
      mock.push({
        kind: "failed",
        phase: "install",
        errorCode: "server",
        error: "HTTP 502 Bad Gateway",
      });
      expect(dialog).toHaveTextContent(
        "Could not complete update; staying on v0.1.16",
      );
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Could not complete the update. Please try again later.",
      );
      expect(dialog.textContent).not.toContain("502");

      // 3. Backward-compatible desktop bridge omitting phase/errorCode falls back to
      // generic localized copy without ever parsing or leaking raw net::ERR_* strings.
      mock.push({
        kind: "failed",
        error: "net::ERR_NAME_NOT_RESOLVED",
      });
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Could not complete the update. Please try again later.",
      );
      expect(dialog.textContent).not.toContain("ERR_NAME_NOT_RESOLVED");

      // 4. zh-CN localized copy for check vs install failure.
      await act(async () => {
        await setLanguage("zh-CN");
      });
      mock.push({
        kind: "failed",
        phase: "check",
        errorCode: "network",
        error: "net::ERR_INTERNET_DISCONNECTED",
      });
      expect(screen.queryByTestId("desktop-update-orb")).toBeNull();
      expect(dialog).toHaveTextContent(
        zhCN.desktopUpdate.subCheckFailed.replace("{version}", "0.1.16"),
      );
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        zhCN.desktopUpdate.checkFailedNetworkBanner,
      );
      expect(dialog.textContent).not.toContain("ERR_INTERNET_DISCONNECTED");

      mock.push({
        kind: "failed",
        phase: "install",
        errorCode: "unknown",
        error: "EACCES permission denied",
      });
      const installOrb = await screen.findByTestId("desktop-update-orb");
      expect(installOrb).toHaveAccessibleName(zhCN.desktopUpdate.tooltipFailed);
      expect(dialog).toHaveTextContent(
        zhCN.desktopUpdate.subFailed.replace("{version}", "0.1.16"),
      );
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        zhCN.desktopUpdate.installFailedGenericBanner,
      );
      expect(dialog.textContent).not.toContain("EACCES");
      unmount();
    } finally {
      await setLanguage("en");
    }
  });

  it("promotes an in-flight background download when the user opens its progress sheet via the orb or AccountMenu and shows failure instead of up-to-date", async () => {
    const mock = installMockUpdater({
      initialState: {
        kind: "downloading",
        version: "0.1.17",
        scope: "web",
        progress: {
          bytesDownloaded: 2 * 1024 * 1024,
          bytesTotal: 10 * 1024 * 1024,
          changedModules: ["web"],
        },
      },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    // 1. Opening via the downloading progress orb promotes the active download.
    const orb = await screen.findByTestId("desktop-update-orb");
    fireEvent.click(orb);
    expect(mock.check).toHaveBeenCalledTimes(1);
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });
    expect(within(dialog).getByRole("progressbar")).toBeVisible();

    // Closing and opening via AccountMenu while still downloading also promotes.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });
    expect(mock.check).toHaveBeenCalledTimes(2);
    const reopened = await screen.findByRole("dialog", {
      name: "LingerX 0.1.17",
    });

    // 2. When the promoted download fails offline, the open sheet surfaces a
    // retryable download-interrupted banner rather than "LingerX is up to date".
    mock.push({
      kind: "failed",
      phase: "install",
      errorCode: "network",
      error: "net::ERR_INTERNET_DISCONNECTED",
    });
    expect(reopened).not.toHaveTextContent("LingerX is up to date");
    expect(within(reopened).getByRole("alert")).toHaveTextContent(
      "The update download was interrupted. Check your internet connection and try again.",
    );
    expect(
      within(reopened).getByRole("button", { name: "Try Again" }),
    ).toBeVisible();
  });

  it("deduplicates concurrent waiting-sheet IPC actions with a synchronous lock, disables buttons while busy, and surfaces visible role=alert errors on IPC rejection", async () => {
    let rejectInstallNow!: (err: Error) => void;
    let rejectCancelWait!: (err: Error) => void;
    const installNow = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInstallNow = reject;
        }),
    );
    const cancelWait = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCancelWait = reject;
        }),
    );

    installMockUpdater({
      initialState: {
        kind: "waiting",
        version: "0.4.0",
        scope: "backend",
      },
      changelog: SAMPLE_FEED,
      installNow,
      cancelWait,
    });

    render(<DesktopUpdateEntry />);
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });

    const stopAndUpdateBtn = within(dialog).getByRole("button", {
      name: "Stop Tasks & Update Now",
    });
    const cancelWaitBtn = within(dialog).getByRole("button", {
      name: "Cancel Waiting",
    });

    // Rapid same-tick double click + conflicting Cancel Waiting (before React
    // paints disabled) must fire only 1 installNow IPC via the synchronous ref lock.
    act(() => {
      stopAndUpdateBtn.click();
      stopAndUpdateBtn.click();
      cancelWaitBtn.click();
    });
    expect(installNow).toHaveBeenCalledTimes(1);
    expect(cancelWait).not.toHaveBeenCalled();
    expect(stopAndUpdateBtn).toBeDisabled();
    expect(cancelWaitBtn).toBeDisabled();

    // IPC rejection surfaces a visible role=alert and re-enables controls for retry.
    await act(async () => {
      rejectInstallNow(new Error("IPC_DAEMON_BUSY"));
    });
    const alert = await within(dialog).findByTestId(
      "desktop-update-action-error",
    );
    expect(alert).toHaveAttribute("role", "alert");
    expect(alert).toHaveTextContent(
      "Could not complete this update action. Please try again.",
    );
    expect(stopAndUpdateBtn).toBeEnabled();
    expect(cancelWaitBtn).toBeEnabled();

    // Subsequent Cancel Waiting works once unlocked and also surfaces rejection errors.
    fireEvent.click(cancelWaitBtn);
    expect(cancelWait).toHaveBeenCalledTimes(1);
    expect(cancelWaitBtn).toBeDisabled();
    await act(async () => {
      rejectCancelWait(new Error("IPC_DAEMON_BUSY"));
    });
    expect(
      await within(dialog).findByTestId("desktop-update-action-error"),
    ).toHaveAttribute("role", "alert");
    expect(cancelWaitBtn).toBeEnabled();
  });

  it("locks deferred background engine strip IPC actions against concurrent clicks and surfaces a visible role=alert on rejection", async () => {
    installMockUpdater({
      initialState: { kind: "idle" },
      info: { appVersion: "0.16.20", shellVersion: "0.16.20" },
    });
    let rejectDrain!: (err: Error) => void;
    const drainAndSwitch = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDrain = reject;
        }),
    );
    const forceSwitch = vi.fn(async () => {});

    const host = (
      window as { lingerDesktop?: { update: Record<string, unknown> } }
    ).lingerDesktop!;
    host.update.getDeferredBackgroundUpgrade = vi.fn(async () => ({
      phase: "pending",
      mode: "natural_idle",
      runningVersion: "0.16.19",
      targetVersion: "0.16.20",
      activeOperations: 2,
      activeModelInvokes: 0,
      pendingComponents: ["daemon"],
    }));
    host.update.onDeferredBackgroundUpgrade = vi.fn(() => () => undefined);
    host.update.drainAndSwitchBackgroundEngine = drainAndSwitch;
    host.update.forceSwitchBackgroundEngine = forceSwitch;

    render(<DesktopUpdateEntry />);
    const strip = await screen.findByTestId("desktop-deferred-upgrade-strip");
    const drainBtn = within(strip).getByTestId("desktop-deferred-drain");
    const forceBtn = within(strip).getByTestId("desktop-deferred-force");

    // Rapid same-tick double-click (before React paints disabled) must only
    // dispatch one drain IPC via the synchronous ref lock.
    act(() => {
      drainBtn.click();
      drainBtn.click();
    });
    expect(drainAndSwitch).toHaveBeenCalledTimes(1);
    expect(drainBtn).toBeDisabled();
    expect(forceBtn).toBeDisabled();

    // Rejecting drain IPC surfaces a visible role=alert and re-enables strip buttons.
    await act(async () => {
      rejectDrain(new Error("IPC_DAEMON_BUSY"));
    });
    const errorEl = await within(strip).findByTestId(
      "desktop-deferred-action-error",
    );
    expect(errorEl).toHaveAttribute("role", "alert");
    expect(errorEl).toHaveTextContent(
      "Could not switch the background engine right now. Please try again.",
    );
    expect(drainBtn).toBeEnabled();
    expect(forceBtn).toBeEnabled();
    expect(forceSwitch).not.toHaveBeenCalled();
    expect(drainBtn).toHaveAttribute("data-voice-risk", "never");
    expect(forceBtn).toHaveAttribute("data-voice-risk", "never");
  });

  it("allows Cancel Download during a hanging retry-download IPC and deduplicates rapid double-clicks to 1 IPC call (P2-1)", async () => {
    const download = vi.fn(
      () =>
        new Promise<void>(() => {
          // Intentionally pending while transfer runs.
        }),
    );
    let resolveCancel!: () => void;
    const cancelDownload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );

    const mock = installMockUpdater({
      initialState: {
        kind: "failed",
        phase: "download",
        errorKind: "network",
        version: "0.4.0",
        error: "Connection reset",
      },
      changelog: SAMPLE_FEED,
      download,
      cancelDownload,
    });

    render(<DesktopUpdateEntry />);
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Retry Download" }),
    );
    expect(download).toHaveBeenCalledTimes(1);

    // Updater moves to downloading while retry-download promise is still pending.
    mock.push({ kind: "downloading", version: "0.4.0" });

    const cancelBtn = await within(dialog).findByRole("button", {
      name: "Cancel Download",
    });
    expect(cancelBtn).toBeEnabled();

    // Clicking Cancel Download twice fires strictly 1 cancelDownload IPC call.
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

  it("ignores stale sheet install settlements from modal A so they never close or pollute newly opened modal B (P2-3)", async () => {
    let resolveInstallA!: () => void;
    let rejectInstallB!: (err: Error) => void;
    let installCall = 0;
    const install = vi.fn(() => {
      installCall += 1;
      if (installCall === 1) {
        return new Promise<void>((resolve) => {
          resolveInstallA = resolve;
        });
      }
      return new Promise<void>((_resolve, reject) => {
        rejectInstallB = reject;
      });
    });

    const mock = installMockUpdater({
      initialState: {
        kind: "available",
        version: "0.4.0",
        downloadPending: false,
      },
      changelog: SAMPLE_FEED,
      install,
    });

    render(<DesktopUpdateEntry />);

    // 1. Open modal A -> start install A -> close modal A -> open modal B -> resolve install A.
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialogA = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    fireEvent.click(within(dialogA).getByRole("button", { name: "Download" }));
    expect(install).toHaveBeenCalledTimes(1);

    fireEvent.click(within(dialogA).getByRole("button", { name: "Not Now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    mock.push({ kind: "ready", version: "0.5.0" });
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialogB = await screen.findByRole("dialog", {
      name: "LingerX 0.5.0",
    });
    expect(dialogB).toBeVisible();

    await act(async () => {
      resolveInstallA();
    });
    // Stale install A resolution MUST NOT close modal B.
    expect(screen.getByRole("dialog", { name: "LingerX 0.5.0" })).toBeVisible();

    // 2. Start action on modal B -> close modal B -> reopen modal C -> reject action from modal B.
    fireEvent.click(
      within(dialogB).getByRole("button", { name: "Update Now" }),
    );
    expect(install).toHaveBeenCalledTimes(2);
    fireEvent.click(within(dialogB).getByRole("button", { name: "Not Now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialogC = await screen.findByRole("dialog", {
      name: "LingerX 0.5.0",
    });

    await act(async () => {
      rejectInstallB(new Error("STALE_IPC_FAILURE"));
    });
    // Stale rejection MUST NOT pollute modal C's error banner.
    expect(
      within(dialogC).queryByTestId("desktop-update-action-error"),
    ).toBeNull();
  });

  it("handles numeric, object, and null rollbackNotice.toVersion without crashing when opening rollback UI (P2-5)", async () => {
    for (const malformedToVersion of [123, { version: "0.1.0" }, null]) {
      installMockUpdater({
        initialState: { kind: "idle" },
        info: {
          appVersion: "0.1.16",
          shellVersion: "0.1.16",
          rollbackNotice: {
            fromVersion: "0.1.17",
            toVersion: malformedToVersion as unknown as string,
            reason: "Health check failed",
          },
        },
        changelog: SAMPLE_FEED,
      });

      const { unmount } = render(<DesktopUpdateEntry />);
      const orb = await screen.findByTestId("desktop-update-orb");
      fireEvent.click(orb);
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent(
        "Last update didn't finish; still on v0.1.16",
      );
      unmount();
    }
  });

  it("ignores late initial getState() after live onState downloading push", async () => {
    let resolveInitialState!: (state: DesktopUpdateState) => void;
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      changelog: SAMPLE_FEED,
    });
    const updateApi = (
      desktopWindow.lingerDesktop as { update: Record<string, unknown> }
    ).update;
    updateApi.getState = vi.fn(
      () =>
        new Promise<DesktopUpdateState>((resolve) => {
          resolveInitialState = resolve;
        }),
    );

    render(<DesktopUpdateEntry />);
    await waitFor(() => expect(updateApi.getState).toHaveBeenCalledOnce());

    // Live downloading push arrives before initial getState() settles.
    mock.push({
      kind: "downloading",
      version: "0.4.0",
      scope: "shell",
      progress: {
        bytesDownloaded: 2 * 1024 * 1024,
        bytesTotal: 10 * 1024 * 1024,
        changedModules: ["shell"],
      },
    });
    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAttribute("data-state", "downloading");

    // Late initial getState() resolving idle must NOT overwrite live downloading.
    await act(async () => {
      resolveInitialState({ kind: "idle" });
    });
    expect(screen.getByTestId("desktop-update-orb")).toHaveAttribute(
      "data-state",
      "downloading",
    );
  });

  it("keeps Cancel Download deduplicated past cancelDownload resolution and releases action lock on idle while download hangs", async () => {
    const download = vi.fn(
      () =>
        new Promise<void>(() => {
          // Intentionally hangs forever.
        }),
    );
    let resolveCancel!: () => void;
    const cancelDownload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );

    const mock = installMockUpdater({
      initialState: {
        kind: "failed",
        phase: "download",
        errorKind: "network",
        version: "0.4.0",
        error: "Connection reset",
      },
      changelog: SAMPLE_FEED,
      download,
      cancelDownload,
    });

    render(<DesktopUpdateEntry />);
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    const retryBtn = within(dialog).getByRole("button", {
      name: "Retry Download",
    });
    expect(retryBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(retryBtn);
    expect(download).toHaveBeenCalledTimes(1);

    mock.push({ kind: "downloading", version: "0.4.0", scope: "shell" });
    const cancelBtn = await within(dialog).findByRole("button", {
      name: "Cancel Download",
    });
    fireEvent.click(cancelBtn);
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    // After cancelDownload resolves while download still hangs, button stays disabled & deduplicated.
    await act(async () => {
      resolveCancel();
    });
    expect(cancelBtn).toBeDisabled();
    act(() => {
      cancelBtn.click();
    });
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    // Once state returns to idle, hung download promise does not block subsequent sheet actions.
    mock.push({ kind: "idle" });
    mock.push({
      kind: "failed",
      phase: "check",
      error: "Offline",
    });
    const checkBtn = await within(dialog).findByRole("button", {
      name: "Check Again",
    });
    expect(checkBtn).toBeEnabled();
    fireEvent.click(checkBtn);
    await waitFor(() => expect(mock.check).toHaveBeenCalledOnce());
  });

  it("isolates same-version scope and mode target changes so stale settlements cannot close or pollute target B", async () => {
    let resolveInstallA!: () => void;
    let rejectInstallB!: (err: Error) => void;
    let calls = 0;
    const install = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          resolveInstallA = resolve;
        });
      }
      return new Promise<void>((_resolve, reject) => {
        rejectInstallB = reject;
      });
    });

    const mock = installMockUpdater({
      initialState: {
        kind: "available",
        version: "0.4.0",
        scope: "shell",
        downloadPending: false,
      },
      changelog: SAMPLE_FEED,
      install,
    });

    render(<DesktopUpdateEntry />);
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Download" }));
    expect(install).toHaveBeenCalledTimes(1);

    // Transition to the SAME version 0.4.0 with different scope & mode (web / ready).
    mock.push({
      kind: "ready",
      version: "0.4.0",
      scope: "web",
      action: "reload-page",
    });
    expect(
      await within(dialog).findByRole("button", { name: "Update Now" }),
    ).toBeVisible();

    // Resolving stale target A (available/shell 0.4.0) MUST NOT close target B (ready/web 0.4.0).
    await act(async () => {
      resolveInstallA();
    });
    expect(screen.getByRole("dialog", { name: "LingerX 0.4.0" })).toBeVisible();

    // Start install on target B (ready/web 0.4.0), then transition to same-version ready/backend 0.4.0.
    fireEvent.click(within(dialog).getByRole("button", { name: "Update Now" }));
    expect(install).toHaveBeenCalledTimes(2);
    mock.push({
      kind: "ready",
      version: "0.4.0",
      scope: "backend",
      action: "restart-services",
    });

    // Rejecting target B (web 0.4.0) MUST NOT pollute target C (backend 0.4.0).
    await act(async () => {
      rejectInstallB(new Error("STALE_WEB_TARGET_ERROR"));
    });
    expect(
      within(dialog).queryByTestId("desktop-update-action-error"),
    ).toBeNull();
  });

  it("preserves deferred background engine action errors across routine active-operation count ticks", async () => {
    installMockUpdater({
      initialState: { kind: "idle" },
      info: { appVersion: "0.16.20", shellVersion: "0.16.20" },
    });
    let pushDeferred:
      | ((next: {
          readonly phase: "pending" | "switching" | "failed" | "idle";
          readonly mode: "natural_idle" | "draining";
          readonly runningVersion: string;
          readonly targetVersion: string;
          readonly activeOperations: number;
          readonly activeModelInvokes: number;
          readonly pendingComponents: readonly string[];
        }) => void)
      | undefined;
    let rejectDrain!: (err: Error) => void;
    const drainAndSwitch = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDrain = reject;
        }),
    );

    const host = (
      window as { lingerDesktop?: { update: Record<string, unknown> } }
    ).lingerDesktop!;
    host.update.getDeferredBackgroundUpgrade = vi.fn(async () => ({
      phase: "pending",
      mode: "natural_idle",
      runningVersion: "0.16.19",
      targetVersion: "0.16.20",
      activeOperations: 2,
      activeModelInvokes: 0,
      pendingComponents: ["daemon"],
    }));
    host.update.onDeferredBackgroundUpgrade = vi.fn(
      (cb: typeof pushDeferred) => {
        pushDeferred = cb;
        return () => {
          pushDeferred = undefined;
        };
      },
    );
    host.update.drainAndSwitchBackgroundEngine = drainAndSwitch;
    host.update.forceSwitchBackgroundEngine = vi.fn(async () => {});

    render(<DesktopUpdateEntry />);
    const strip = await screen.findByTestId("desktop-deferred-upgrade-strip");
    fireEvent.click(within(strip).getByTestId("desktop-deferred-drain"));
    expect(drainAndSwitch).toHaveBeenCalledOnce();

    // Routine activeOperations count tick while drain IPC is in flight must NOT bump deferredGenerationRef.
    act(() => {
      pushDeferred?.({
        phase: "pending",
        mode: "natural_idle",
        runningVersion: "0.16.19",
        targetVersion: "0.16.20",
        activeOperations: 1,
        activeModelInvokes: 0,
        pendingComponents: ["daemon"],
      });
    });

    await act(async () => {
      rejectDrain(new Error("DRAIN_IPC_FAILED"));
    });
    const err = await within(strip).findByTestId(
      "desktop-deferred-action-error",
    );
    expect(err).toHaveAttribute("role", "alert");
    expect(err).toHaveTextContent(
      "Could not switch the background engine right now. Please try again.",
    );
  });

  it("prevents stale superseded cancelDownload and sheet action settlements from unlocking newer active operations", async () => {
    let resolveDownload1!: () => void;
    let resolveDownload2!: () => void;
    let downloadCalls = 0;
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

    const mock = installMockUpdater({
      initialState: {
        kind: "failed",
        phase: "download",
        errorKind: "network",
        version: "0.4.0",
        error: "Connection reset",
      },
      changelog: SAMPLE_FEED,
      download,
      cancelDownload,
    });

    render(<DesktopUpdateEntry />);
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.4.0",
    });

    // 1. Start action 1 (download 1) -> downloading -> click Cancel Download (cancel 1 hangs).
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Retry Download" }),
    );
    expect(download).toHaveBeenCalledTimes(1);

    mock.push({ kind: "downloading", version: "0.4.0", scope: "shell" });
    const cancelBtn1 = await within(dialog).findByRole("button", {
      name: "Cancel Download",
    });
    fireEvent.click(cancelBtn1);
    expect(cancelDownload).toHaveBeenCalledTimes(1);

    // 2. State returns to idle while download 1 and cancel 1 are still unsettled -> action lock releases cleanly.
    mock.push({ kind: "idle" });
    mock.push({
      kind: "failed",
      phase: "download",
      errorKind: "network",
      version: "0.4.1",
      error: "Connection reset again",
    });

    // 3. Start action 2 (download 2) -> holds sheetAction lock.
    const retryBtn2 = await within(dialog).findByRole("button", {
      name: "Retry Download",
    });
    fireEvent.click(retryBtn2);
    expect(download).toHaveBeenCalledTimes(2);

    // 4. Stale action 1 settles late -> MUST NOT unlock action 2!
    await act(async () => {
      resolveDownload1();
    });
    expect(retryBtn2).toBeDisabled();
    act(() => {
      retryBtn2.click();
    });
    expect(download).toHaveBeenCalledTimes(2);

    // 5. Download 2 begins and user clicks Cancel Download (cancel 2 hangs).
    mock.push({ kind: "downloading", version: "0.4.1", scope: "shell" });
    const cancelBtn2 = await within(dialog).findByRole("button", {
      name: "Cancel Download",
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

    await act(async () => {
      resolveCancel2();
      resolveDownload2();
    });
  });

  it("opens the Update Sheet via mode: sheet while downloading without issuing a duplicate check()", async () => {
    const mock = installMockUpdater({
      initialState: {
        kind: "downloading",
        version: "0.4.0",
        scope: "shell",
        progress: {
          bytesDownloaded: 5 * 1024 * 1024,
          bytesTotal: 20 * 1024 * 1024,
        },
      },
      changelog: SAMPLE_FEED,
    });

    render(<DesktopUpdateEntry />);
    await screen.findByTestId("desktop-update-orb");

    act(() => {
      expect(openDesktopUpdatePanel({ mode: "sheet" })).toBe(true);
    });
    await screen.findByRole("dialog", { name: "LingerX 0.4.0" });
    expect(mock.check).not.toHaveBeenCalled();
  });

  it("renders structured Windows apply-failure banners (locked with/without apps, disk_full, permission) in EN and zh-CN without leaking raw OS errors", async () => {
    try {
      await setLanguage("en");
      const mock = installMockUpdater({
        initialState: {
          kind: "failed",
          phase: "install",
          errorCode: "locked",
          lockingApps: ["Google Chrome", "Microsoft Edge"],
          failedVersion: "0.1.17",
          error: "rename C:\\Users\\alice\\Linger: Access is denied.",
        },
        changelog: SAMPLE_FEED,
      });
      const { unmount } = render(<DesktopUpdateEntry />);
      const orb = await screen.findByTestId("desktop-update-orb");
      fireEvent.click(orb);
      const dialog = await screen.findByRole("dialog", {
        name: "LingerX 0.1.17",
      });
      expect(dialog).toHaveTextContent(
        "Could not complete update; staying on v0.1.16",
      );
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Couldn't finish installing because Google Chrome, Microsoft Edge is using LingerX files. Close Google Chrome, Microsoft Edge and try again.",
      );
      expect(dialog.textContent).not.toContain("Access is denied");
      expect(dialog.textContent).not.toContain("C:\\Users");

      mock.push({
        kind: "failed",
        phase: "install",
        errorCode: "locked",
        failedVersion: "0.1.17",
        error: "sharing violation",
      });
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Couldn't finish installing because another app is using LingerX files. Close running apps and try again.",
      );

      mock.push({
        kind: "failed",
        phase: "install",
        errorCode: "disk_full",
        failedVersion: "0.1.17",
        error: "ERROR_DISK_FULL",
      });
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Not enough free disk space to complete the update. Free up space and try again.",
      );

      mock.push({
        kind: "failed",
        phase: "install",
        errorCode: "permission",
        failedVersion: "0.1.17",
        error: "ERROR_ACCESS_DENIED",
      });
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Access to the installation folder was blocked. Check your antivirus or folder permissions and try again.",
      );

      await act(async () => {
        await setLanguage("zh-CN");
      });
      mock.push({
        kind: "failed",
        phase: "install",
        errorCode: "locked",
        lockingApps: ["Google Chrome", "Microsoft Edge"],
        failedVersion: "0.1.17",
        error: "rename C:\\Users\\alice\\Linger: Access is denied.",
      });
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        zhCN.desktopUpdate.installFailedLockedWithAppsBanner.replaceAll(
          "{apps}",
          "Google Chrome\u3001Microsoft Edge",
        ),
      );
      expect(dialog.textContent).not.toContain("Access is denied");
      unmount();
    } finally {
      await setLanguage("en");
    }
  });
});
