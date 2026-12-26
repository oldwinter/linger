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
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DesktopUpdateEntry } from "./desktop-update-entry";
import { desktopUpdateMessages } from "./desktop-update.messages";
import { openDesktopUpdatePanel } from "./desktop-update-panel-trigger";
import { MODULE_ACTIVITY_STORAGE_KEY } from "./release-unbox-model";

const desktopWindow = window as { lingerDesktop?: Record<string, unknown> };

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
  openDownloadPage?: () => Promise<void>;
}) {
  const check = vi.fn(async () => {});
  const install = vi.fn(async () => {});
  const getChangelog = vi.fn(async () => null);
  const markChangelogSeen = vi.fn(async (version: string) => ({
    ...options.info,
    lastSeenChangelogVersion: version,
  }));
  desktopWindow.lingerDesktop = {
    version: options.info.appVersion ?? "0.7.0",
    platform: "darwin",
    update: {
      getState: vi.fn(async () => options.initialState),
      getInfo: vi.fn(async () => options.info),
      onState: vi.fn(() => () => {}),
      install,
      check,
      dismissRollbackNotice: vi.fn(async () => {}),
      getChangelog,
      markChangelogSeen,
      ...(options.openDownloadPage
        ? { openDownloadPage: options.openDownloadPage }
        : {}),
    },
  };
  return { check, install, getChangelog, markChangelogSeen };
}

describe("DesktopUpdate check-failed vs download-failed states", () => {
  it("hides the sidebar orb and renders check-failed copy (not a fake 0.7.0 update) when update check fails on 0.7.0 in EN and zh-CN", async () => {
    const restrictedIpError =
      "Error: Refusing direct update connection to restricted IP address";
    const openDownloadPage = vi.fn(async () => {});
    const mock = installMockUpdater({
      initialState: {
        kind: "failed",
        phase: "check",
        error: restrictedIpError,
      },
      info: {
        appVersion: "0.7.0",
        shellVersion: "0.7.0",
        channel: "latest",
        lastSeenChangelogVersion: "0.4.0",
      },
      openDownloadPage,
    });

    render(<DesktopUpdateEntry />);

    // The unseen 0.4.0 -> 0.7.0 unbox check runs once and stays silent when
    // changelog is unavailable; check failure must NOT surface a false update orb.
    await waitFor(() => {
      expect(mock.getChangelog).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("desktop-update-orb")).toBeNull();

    // Opening the update sheet explicitly must report a check failure rather
    // than claiming LingerX 0.7.0 is a new update.
    act(() => {
      expect(openDesktopUpdatePanel()).toBe(true);
    });

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      desktopUpdateMessages.titleCheckFailed.source,
    );
    expect(dialog).not.toHaveTextContent("LingerX 0.7.0");
    expect(dialog).toHaveTextContent("Currently running 0.7.0");
    expect(dialog).toHaveTextContent(
      desktopUpdateMessages.notesCheckFailed.source,
    );
    expect(dialog).not.toHaveTextContent(
      desktopUpdateMessages.notesEmptyFallback.source,
    );
    expect(dialog).toHaveTextContent(
      desktopUpdateMessages.checkFailedGenericBanner.source,
    );
    expect(dialog.textContent).not.toContain(restrictedIpError);
    expect(
      within(dialog).queryByRole("button", { name: "Download in Browser" }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Not Now" }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Try Again" }),
    ).toBeNull();

    const checkAgainBtn = within(dialog).getByRole("button", {
      name: desktopUpdateMessages.checkAgain.source,
    });
    fireEvent.click(checkAgainBtn);
    await waitFor(() => expect(mock.check).toHaveBeenCalledOnce());

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(dialog).toHaveTextContent(zhCN.desktopUpdate.titleCheckFailed);
    expect(dialog).toHaveTextContent(zhCN.desktopUpdate.notesCheckFailed);
    expect(dialog).toHaveTextContent(
      zhCN.desktopUpdate.checkFailedGenericBanner,
    );
    expect(dialog.textContent).not.toContain(restrictedIpError);
    expect(
      within(dialog).getByRole("button", {
        name: zhCN.desktopUpdate.checkAgain,
      }),
    ).toBeVisible();
    expect(mock.getChangelog).toHaveBeenCalledTimes(1);
  });

  it("shows an error-toned orb with target version and retry/download actions when downloading a newer release fails", async () => {
    const openDownloadPage = vi.fn(async () => {});
    installMockUpdater({
      initialState: {
        kind: "failed",
        phase: "download",
        version: "0.8.0",
        error: "HTTP 503",
      },
      info: {
        appVersion: "0.7.0",
        shellVersion: "0.7.0",
        channel: "latest",
      },
      openDownloadPage,
    });

    render(<DesktopUpdateEntry />);
    const orb = await screen.findByTestId("desktop-update-orb");
    expect(orb).toHaveAttribute("data-state", "failed");
    expect(orb).toHaveAttribute("aria-label", "Failed to update to 0.8.0");
    expect(
      within(orb).getByTestId("desktop-update-orb-signal"),
    ).toHaveAttribute("data-tone", "error");

    fireEvent.click(orb);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("LingerX 0.8.0");
    expect(dialog).toHaveTextContent(
      "Could not complete the update. Please try again later.",
    );
    expect(dialog).not.toHaveTextContent("HTTP 503");
    expect(
      within(dialog).getByRole("button", { name: "Download in Browser" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Try Again" }),
    ).toBeVisible();
  });
});
