import type { BaseWindow } from "electron";
import { describe, expect, it, vi } from "vitest";

import {
  createDesktopBusyRestartApp,
  createGuardedRestartApp,
  showBusyConfirmDialog,
  type BusyDialogBox,
} from "./restart-app-guard.js";

describe("createGuardedRestartApp", () => {
  it("restarts immediately without prompting when no tasks are running", async () => {
    const confirmBusyRestart = vi.fn(async () => false);
    const requestRestart = vi.fn();
    const restartApp = createGuardedRestartApp({
      isBusy: () => false,
      confirmBusyRestart,
      requestRestart,
    });

    await expect(restartApp()).resolves.toBe(true);
    expect(confirmBusyRestart).not.toHaveBeenCalled();
    expect(requestRestart).toHaveBeenCalledOnce();
  });

  it("blocks restart when active tasks or background routines are running and the user keeps running", async () => {
    const confirmBusyRestart = vi.fn(async () => false);
    const requestRestart = vi.fn();
    const restartApp = createGuardedRestartApp({
      isBusy: () => true,
      confirmBusyRestart,
      requestRestart,
    });

    await expect(restartApp()).resolves.toBe(false);
    expect(confirmBusyRestart).toHaveBeenCalledOnce();
    expect(requestRestart).not.toHaveBeenCalled();
  });

  it("restarts only after explicit confirmation while busy and suppresses overlapping prompts", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const confirmBusyRestart = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const requestRestart = vi.fn();
    const restartApp = createGuardedRestartApp({
      isBusy: () => true,
      confirmBusyRestart,
      requestRestart,
    });

    const first = restartApp();
    const second = restartApp();
    await expect(second).resolves.toBe(false);
    expect(confirmBusyRestart).toHaveBeenCalledOnce();

    resolveConfirm(true);
    await expect(first).resolves.toBe(true);
    expect(requestRestart).toHaveBeenCalledOnce();
  });

  it("fails closed when the confirmation dialog throws", async () => {
    const requestRestart = vi.fn();
    const restartApp = createGuardedRestartApp({
      isBusy: () => true,
      confirmBusyRestart: async () => {
        throw new Error("dialog failed");
      },
      requestRestart,
    });

    await expect(restartApp()).resolves.toBe(false);
    expect(requestRestart).not.toHaveBeenCalled();
  });
});

describe("showBusyConfirmDialog and createDesktopBusyRestartApp", () => {
  it("defaults to Keep Running (cancelId=1, defaultId=1) and respects dialog response", async () => {
    const calls: unknown[][] = [];
    const dialog: BusyDialogBox = {
      showMessageBox: vi.fn(async (...args: unknown[]) => {
        calls.push(args);
        return { response: calls.length === 1 ? 1 : 0 };
      }),
    };

    const requestRestart = vi.fn();
    const restartApp = createDesktopBusyRestartApp({
      dialog,
      getWindow: () => undefined,
      isBusy: () => true,
      message: () => "Restart LingerX and stop running tasks?",
      detail: () => "Active tasks and background routines will stop.",
      confirmLabel: () => "Restart and Stop Tasks",
      cancelLabel: () => "Keep Running",
      requestRestart,
    });

    await expect(restartApp()).resolves.toBe(false);
    expect(requestRestart).not.toHaveBeenCalled();

    await expect(restartApp()).resolves.toBe(true);
    expect(requestRestart).toHaveBeenCalledOnce();

    expect(calls[0]?.[0]).toMatchObject({
      type: "warning",
      buttons: ["Restart and Stop Tasks", "Keep Running"],
      defaultId: 1,
      cancelId: 1,
    });
  });

  it("attaches the dialog to a visible, non-destroyed window", async () => {
    const fakeWindow = {
      isDestroyed: () => false,
      isVisible: () => true,
    } as unknown as BaseWindow;
    const showMessageBox = vi.fn(async () => ({ response: 0 }));
    const ok = await showBusyConfirmDialog({
      dialog: { showMessageBox },
      getWindow: () => fakeWindow,
      message: "Confirm?",
      detail: "Detail",
      confirmLabel: "Yes",
      cancelLabel: "No",
    });

    expect(ok).toBe(true);
    expect(showMessageBox).toHaveBeenCalledWith(
      fakeWindow,
      expect.objectContaining({ message: "Confirm?" }),
    );
  });
});
