import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopChangelogFeed,
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { setLanguage } from "@/i18n/language";

import { DesktopUpdateEntry } from "./desktop-update-entry";
import { desktopUpdateMessages } from "./desktop-update.messages";
import { MODULE_ACTIVITY_STORAGE_KEY } from "./release-unbox-model";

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
        fixes: [],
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
        fixes: [],
      },
    },
  ],
};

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

function installMockUpdater(options: {
  initialState: DesktopUpdateState;
  info: DesktopVersionInfo;
  changelog: DesktopChangelogFeed | null;
  openDownloadPage: () => Promise<void>;
}) {
  desktopWindow.lingerDesktop = {
    version: options.info.appVersion ?? "0.9.0",
    platform: "darwin",
    update: {
      getState: vi.fn(async () => options.initialState),
      getInfo: vi.fn(async () => options.info),
      onState: vi.fn(() => () => {}),
      install: vi.fn(async () => {}),
      check: vi.fn(async () => {}),
      dismissRollbackNotice: vi.fn(async () => {}),
      getChangelog: vi.fn(async () => options.changelog),
      markChangelogSeen: vi.fn(async (version: string) => ({
        ...options.info,
        lastSeenChangelogVersion: version,
      })),
      openDownloadPage: options.openDownloadPage,
    },
  };
}

describe("DesktopUpdate idle Changelog fallback (#1572)", () => {
  it("falls back to latest available release notes and offers View Release Notes when idle Changelog lacks exact version", async () => {
    const openDownloadPage = vi.fn(async () => {});
    installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.9.0",
        shellVersion: "0.9.0",
        completedUpdate: { version: "0.9.0", fromVersion: "0.8.9" },
      },
      changelog: SAMPLE_FEED,
      openDownloadPage,
    });

    render(<DesktopUpdateEntry />);
    const toast = await screen.findByTestId("desktop-update-completed-toast");
    fireEvent.click(
      within(toast).getByRole("button", {
        name: desktopUpdateMessages.viewReleaseNotes.source,
      }),
    );

    const dialog = await screen.findByRole("dialog", { name: "LingerX 0.9.0" });
    expect(
      await within(dialog).findByText(
        /Showing latest release notes \(v0\.1\.17\)/,
      ),
    ).toBeVisible();
    expect(within(dialog).getByText(/Incremental hot updates:/)).toBeVisible();
    const notesBtn = within(dialog).getByRole("button", {
      name: desktopUpdateMessages.viewReleaseNotes.source,
    });
    expect(notesBtn).toBeVisible();
    fireEvent.click(notesBtn);
    expect(openDownloadPage).toHaveBeenCalledOnce();
  });

  it("still provides View Release Notes button in idle Changelog sheet when feed is completely empty", async () => {
    const openDownloadPage = vi.fn(async () => {});
    installMockUpdater({
      initialState: { kind: "idle" },
      info: {
        appVersion: "0.9.0",
        shellVersion: "0.9.0",
        completedUpdate: { version: "0.9.0", fromVersion: "0.8.9" },
      },
      changelog: null,
      openDownloadPage,
    });

    render(<DesktopUpdateEntry />);
    const toast = await screen.findByTestId("desktop-update-completed-toast");
    fireEvent.click(
      within(toast).getByRole("button", {
        name: desktopUpdateMessages.viewReleaseNotes.source,
      }),
    );

    const dialog = await screen.findByRole("dialog", { name: "LingerX 0.9.0" });
    expect(
      await within(dialog).findByText(
        desktopUpdateMessages.notesUpToDate.source,
      ),
    ).toBeVisible();
    const notesBtn = within(dialog).getByRole("button", {
      name: desktopUpdateMessages.viewReleaseNotes.source,
    });
    fireEvent.click(notesBtn);
    expect(openDownloadPage).toHaveBeenCalledOnce();
  });
});
