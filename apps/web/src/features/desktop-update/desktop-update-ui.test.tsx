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
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  DesktopUpdateEntry,
  DesktopUpdateErrorBoundary,
} from "./desktop-update-entry";
import {
  DESKTOP_UPDATE_PANEL_OPEN_EVENT,
  openDesktopUpdatePanel,
} from "./desktop-update-panel-trigger";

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
  const install = vi.fn(async () => {});
  const check = vi.fn(async () => {});
  const dismissRollbackNotice = vi.fn(async () => {
    currentInfo = { ...currentInfo, rollbackNotice: undefined };
  });
  const getChangelog = vi.fn(
    options.getChangelog ?? (async () => options.changelog ?? null),
  );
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
    },
  };

  return {
    install,
    check,
    dismissRollbackNotice,
    getChangelog,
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

  it("hides the orb when idle or checking, and opens an up-to-date sheet via openDesktopUpdatePanel()", async () => {
    const mock = installMockUpdater({
      initialState: { kind: "idle" },
      changelog: SAMPLE_FEED,
    });
    render(<DesktopUpdateEntry />);

    await waitFor(() => expect(openDesktopUpdatePanel()).toBe(true));
    const dialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.16",
    });
    expect(screen.queryByTestId("desktop-update-orb")).toBeNull();
    expect(within(dialog).getByText("LingerX is up to date")).toBeVisible();
    expect(within(dialog).getByText("Current 0.1.16")).toBeVisible();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Check for Updates" }),
    );
    expect(mock.check).toHaveBeenCalledOnce();

    mock.push({ kind: "checking" });
    expect(
      within(dialog).getByRole("button", { name: "Checking…" }),
    ).toBeDisabled();
    expect(screen.queryByTestId("desktop-update-orb")).toBeNull();

    // Reopening directly via the window event bridge focuses an enabled button
    // inside the dialog rather than no-oping on the disabled Checking CTA.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => {
      const notCancelled = window.dispatchEvent(
        new CustomEvent(DESKTOP_UPDATE_PANEL_OPEN_EVENT, { cancelable: true }),
      );
      expect(notCancelled).toBe(false);
    });
    const checkingDialog = await screen.findByRole("dialog", {
      name: "LingerX 0.1.16",
    });
    expect(checkingDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBeDisabled();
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
    expect(orb).toHaveAccessibleName("LingerX 0.1.17 available");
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

    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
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
    fireEvent.click(await screen.findByTestId("desktop-update-orb"));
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
    expect(orb).toHaveAccessibleName("Downloading 0.1.17 · 54%");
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
    expect(alert).toHaveTextContent(/Package verification did not complete/);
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
    expect(orb).toHaveAccessibleName("LingerX 0.1.16 available");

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
      expect(orb).toHaveAccessibleName("Downloading 0.4.0");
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
    fireEvent.click(cancelWaitBtn);
    expect(installNow).toHaveBeenCalledOnce();
    expect(cancelWait).toHaveBeenCalledOnce();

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
    expect(cancelDownload).toHaveBeenCalledOnce();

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
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Download in Browser" }),
    );
    expect(openDownloadPage).toHaveBeenCalledOnce();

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
});
