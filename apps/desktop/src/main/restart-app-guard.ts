import type { BaseWindow, MessageBoxOptions } from "electron";

import type { Translate } from "../i18n/language.js";
import { dialogMessages } from "./dialogs.messages.js";

export interface BusyDialogBox {
  showMessageBox(
    browserWindow: BaseWindow,
    options: MessageBoxOptions,
  ): Promise<{ readonly response: number }>;
  showMessageBox(
    options: MessageBoxOptions,
  ): Promise<{ readonly response: number }>;
}

export interface BusyDialogPrompt {
  readonly dialog: BusyDialogBox;
  readonly getWindow: () => BaseWindow | undefined;
  readonly message: string;
  readonly detail: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

export async function showBusyConfirmDialog(
  prompt: BusyDialogPrompt,
): Promise<boolean> {
  const options: MessageBoxOptions = {
    type: "warning",
    buttons: [prompt.confirmLabel, prompt.cancelLabel],
    defaultId: 1,
    cancelId: 1,
    message: prompt.message,
    detail: prompt.detail,
  };
  const win = prompt.getWindow();
  const { response } = await (win && !win.isDestroyed() && win.isVisible()
    ? prompt.dialog.showMessageBox(win, options)
    : prompt.dialog.showMessageBox(options));
  return response === 0;
}

export interface RestartAppGuardOptions {
  readonly isBusy: () => boolean;
  readonly confirmBusyRestart: () => Promise<boolean>;
  readonly requestRestart: () => void | Promise<void>;
}

/**
 * Guards user-initiated "Restart app" actions (`detachDaemon: false`) so
 * restarting while tasks or background routines are running prompts for
 * explicit confirmation instead of bypassing QuitGuard and silently killing
 * active runs. Returns `false` when cancelled or already confirming.
 */
export function createGuardedRestartApp(
  options: RestartAppGuardOptions,
): () => Promise<boolean> {
  let confirming = false;
  return async () => {
    if (confirming) return false;
    if (options.isBusy()) {
      confirming = true;
      let proceed: boolean;
      try {
        proceed = await options.confirmBusyRestart();
      } catch {
        return false;
      } finally {
        confirming = false;
      }
      if (!proceed) return false;
    }
    await options.requestRestart();
    return true;
  };
}

export interface DesktopBusyRestartWiring {
  readonly dialog: BusyDialogBox;
  readonly getWindow: () => BaseWindow | undefined;
  readonly isBusy: () => boolean;
  readonly message: () => string;
  readonly detail: () => string;
  readonly confirmLabel: () => string;
  readonly cancelLabel: () => string;
  readonly requestRestart: () => void | Promise<void>;
}

export function createDesktopBusyRestartApp(
  wiring: DesktopBusyRestartWiring,
): () => Promise<boolean> {
  return createGuardedRestartApp({
    isBusy: wiring.isBusy,
    confirmBusyRestart: () =>
      showBusyConfirmDialog({
        dialog: wiring.dialog,
        getWindow: wiring.getWindow,
        message: wiring.message(),
        detail: wiring.detail(),
        confirmLabel: wiring.confirmLabel(),
        cancelLabel: wiring.cancelLabel(),
      }),
    requestRestart: wiring.requestRestart,
  });
}

export function createDesktopBusyRestartFromLanguage(wiring: {
  readonly dialog: BusyDialogBox;
  readonly getWindow: () => BaseWindow | undefined;
  readonly isBusy: () => boolean;
  readonly language: { readonly t: Translate };
  readonly requestRestart: () => void | Promise<void>;
}): () => Promise<boolean> {
  return createDesktopBusyRestartApp({
    dialog: wiring.dialog,
    getWindow: wiring.getWindow,
    isBusy: wiring.isBusy,
    message: () => wiring.language.t(dialogMessages.restartConfirm),
    detail: () => wiring.language.t(dialogMessages.restartConfirmDetail),
    confirmLabel: () => wiring.language.t(dialogMessages.restartAndStop),
    cancelLabel: () => wiring.language.t(dialogMessages.keepRunning),
    requestRestart: wiring.requestRestart,
  });
}

export function createDesktopBusyQuitConfirm(wiring: {
  readonly dialog: BusyDialogBox;
  readonly getWindow: () => BaseWindow | undefined;
  readonly language: { readonly t: Translate };
}): (options?: { readonly waitingShellVersion?: string }) => Promise<boolean> {
  return (options) => {
    const waitingShellVersion = options?.waitingShellVersion;
    return showBusyConfirmDialog({
      dialog: wiring.dialog,
      getWindow: wiring.getWindow,
      message: waitingShellVersion
        ? wiring.language.t(dialogMessages.quitAndUpdateConfirm, {
            version: waitingShellVersion,
          })
        : wiring.language.t(dialogMessages.quitConfirm),
      detail: waitingShellVersion
        ? wiring.language.t(dialogMessages.quitAndUpdateConfirmDetail, {
            version: waitingShellVersion,
          })
        : wiring.language.t(dialogMessages.quitConfirmDetail),
      confirmLabel: wiring.language.t(
        waitingShellVersion
          ? dialogMessages.quitAndUpdate
          : dialogMessages.quitAndStop,
      ),
      cancelLabel: wiring.language.t(dialogMessages.keepRunning),
    });
  };
}
