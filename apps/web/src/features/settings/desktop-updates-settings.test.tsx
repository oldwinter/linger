import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DesktopUpdatesSettings } from "./desktop-updates-settings";

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  resetLanguageForTest();
});

describe("DesktopUpdatesSettings", () => {
  it("renders nothing when the desktop bridge is absent", () => {
    const { container } = render(<DesktopUpdatesSettings />);
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing on older desktop builds that lack autoInstallUpdatesWhenIdle", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ preventSleep: false })),
        set: vi.fn(async () => ({ preventSleep: false })),
      },
    };
    const { container } = render(<DesktopUpdatesSettings />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.firstChild).toBeNull();
  });

  it("reads, toggles, and syncs autoInstallUpdatesWhenIdle via desktop IPC", async () => {
    let listener:
      | ((settings: { autoInstallUpdatesWhenIdle?: boolean }) => void)
      | undefined;
    const set = vi.fn(
      async (patch: { autoInstallUpdatesWhenIdle: boolean }) => ({
        autoInstallUpdatesWhenIdle: patch.autoInstallUpdatesWhenIdle,
      }),
    );
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set,
        onChange: (
          cb: (settings: { autoInstallUpdatesWhenIdle?: boolean }) => void,
        ) => {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
      },
    };

    render(<DesktopUpdatesSettings />);
    const toggle = await screen.findByRole("switch", {
      name: "Auto-install updates when idle",
    });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(set).toHaveBeenCalledWith({ autoInstallUpdatesWhenIdle: false });
      expect(toggle).not.toBeChecked();
    });

    act(() => {
      listener?.({ autoInstallUpdatesWhenIdle: true });
    });
    expect(toggle).toBeChecked();
  });

  it("shows waiting-for-idle banner with Update now and Cancel waiting actions", async () => {
    const installNow = vi.fn(async () => {});
    const cancelWait = vi.fn(async () => {});
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "waiting",
          version: "0.4.0",
        })),
        installNow,
        cancelWait,
      },
    };

    render(<DesktopUpdatesSettings />);
    expect(
      await screen.findByText(
        "Waiting for running tasks to become idle before automatically updating to 0.4.0.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(installNow).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: "Cancel waiting" }));
    await waitFor(() => expect(cancelWait).toHaveBeenCalledOnce());
  });

  it("renders Chinese localized copy when language is zh-CN", async () => {
    await setLanguage("zh-CN");
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      settings: {
        get: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
        set: vi.fn(async () => ({ autoInstallUpdatesWhenIdle: true })),
      },
      update: {
        getState: vi.fn(async () => ({
          kind: "waiting",
          version: "0.4.0",
          scope: "backend",
        })),
      },
    };

    render(<DesktopUpdatesSettings />);
    expect(
      await screen.findByRole("switch", {
        name: zhCN.desktopUpdatesSettings.autoInstallLabel,
      }),
    ).toBeChecked();
    expect(
      screen.getByText(zhCN.desktopUpdatesSettings.waitingForIdleServices),
    ).toBeInTheDocument();
  });
});
