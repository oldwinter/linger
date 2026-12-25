import { z } from "zod";

import {
  DEFAULT_HIDE_DOCK_ON_CLOSE,
  DOCK_VISIBILITY_IPC,
  type DockVisibilityPreferencesPatch,
  type DockVisibilityStateSnapshot,
} from "../shared/dock-visibility-api.js";
import type { Module, ModuleContext } from "./modules.js";
import type { TrayModule } from "./tray.js";

export interface DockHostApi {
  hide(): void;
  show(): Promise<void> | void;
  isVisible?(): boolean;
}

export interface DockVisibilityLingerxOptions {
  readonly dock?: DockHostApi;
  readonly checkTrayAvailable?: () => boolean | Promise<boolean>;
  readonly isMainWindowVisible?: () => boolean;
  readonly platform?: NodeJS.Platform;
  readonly isNoFocus?: () => boolean;
}

const dockVisibilityPatchInput = z
  .object({
    hideDockOnClose: z.boolean(),
  })
  .strict();

function sameSnapshot(
  a: DockVisibilityStateSnapshot | undefined,
  b: DockVisibilityStateSnapshot,
): boolean {
  if (!a) return false;
  return (
    a.supported === b.supported &&
    a.hideDockOnClose === b.hideDockOnClose &&
    a.dockHidden === b.dockHidden
  );
}

/**
 * Coordinates macOS Dock icon visibility when the user enables hiding the Dock
 * icon after closing the main window so LingerX stays in the menu bar only.
 *
 * Fail-closed guardrails:
 * - Strictly macOS (`darwin`) only; no-op on Windows and Linux.
 * - Never hides the Dock unless `tray.checkAvailable()` resolves to `true`,
 *   preventing an unrecoverable state where both Dock and menu bar icon vanish.
 * - Cancels any in-flight close-to-hide check via a monotonic transition token
 *   whenever the window reopens, the app activates, a deep link arrives, the
 *   setting is turned off, or the app quits.
 * - Respects `LINGER_NO_FOCUS=1` automated test mode by never calling
 *   `app.dock.show()` or mutating the Dock when no-focus mode is active.
 */
export class DockVisibilityLingerxModule implements Module {
  readonly name = "DockVisibility";
  readonly dependsOn = ["Config"];

  readonly #dock: DockHostApi | undefined;
  readonly #checkTrayAvailableOverride:
    | (() => boolean | Promise<boolean>)
    | undefined;
  readonly #isMainWindowVisible: (() => boolean) | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #isNoFocus: () => boolean;

  #ctx: ModuleContext | undefined;
  #started = false;
  #stopped = false;
  #quitting = false;
  #dockHidden = false;
  #transitionSeq = 0;
  #lastEmitted: DockVisibilityStateSnapshot | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: DockVisibilityLingerxOptions = {}) {
    this.#dock = options.dock;
    this.#checkTrayAvailableOverride = options.checkTrayAvailable;
    this.#isMainWindowVisible = options.isMainWindowVisible;
    this.#platform = options.platform ?? process.platform;
    this.#isNoFocus =
      options.isNoFocus ?? (() => process.env.LINGER_NO_FOCUS === "1");
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = true;
    this.#stopped = false;
    this.#quitting = false;
    this.#dockHidden = false;
    this.#lastEmitted = undefined;

    this.#unsubscribe.push(
      ctx.bus.on("setup.open", () => {
        this.restoreDock("setup_open");
      }),
    );
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#quitting = true;
    this.#transitionSeq += 1;
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#ctx = undefined;
  }

  prepareQuit(): void {
    this.#quitting = true;
    this.#transitionSeq += 1;
  }

  snapshot(): DockVisibilityStateSnapshot {
    const supported = this.#platform === "darwin";
    if (!supported) {
      return {
        supported: false,
        hideDockOnClose: false,
        dockHidden: false,
      };
    }
    return {
      supported: true,
      hideDockOnClose: Boolean(this.#ctx?.config.get().hideDockOnClose),
      dockHidden: this.#dockHidden,
    };
  }

  updatePreferences(
    patch: DockVisibilityPreferencesPatch,
  ): DockVisibilityStateSnapshot {
    if (this.#platform !== "darwin") {
      return this.snapshot();
    }
    const hideDockOnClose = Boolean(patch.hideDockOnClose);
    this.#ctx?.config.update({ hideDockOnClose });
    if (!hideDockOnClose) {
      this.restoreDock("setting_disabled");
    }
    this.#emitIfChanged();
    return this.snapshot();
  }

  /**
   * Called after the main window is hidden on close. Hides the macOS Dock icon
   * only when the setting is enabled and the menu bar tray is confirmed live.
   */
  async handleMainWindowClosedToHide(): Promise<boolean> {
    if (this.#platform !== "darwin") return false;
    if (this.#isNoFocus()) return false;
    if (!this.#started || this.#stopped || this.#quitting) return false;
    if (!this.#isEnabled()) return false;

    const seq = ++this.#transitionSeq;
    const trayAvailable = await this.#checkTrayAvailable();

    if (
      seq !== this.#transitionSeq ||
      !this.#started ||
      this.#stopped ||
      this.#quitting ||
      !this.#isEnabled()
    ) {
      return false;
    }

    if (this.#isMainWindowVisible?.() === true) {
      return false;
    }

    if (!trayAvailable) {
      this.#ctx?.log.warn("dock_visibility.hide_skipped_tray_unavailable", {});
      return false;
    }

    if (typeof this.#dock?.hide !== "function") {
      return false;
    }

    try {
      this.#dock.hide();
    } catch (error) {
      this.#ctx?.log.warn("dock_visibility.hide_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    this.#dockHidden = true;
    this.#ctx?.log.info("dock_visibility.hidden", {});
    this.#emitIfChanged();
    return true;
  }

  /**
   * Restores the macOS Dock icon before bringing the app back (menu bar Open,
   * deep link, `activate`, setup open, or disabling the setting), while
   * preserving `LINGER_NO_FOCUS=1` automated test mode.
   */
  restoreDock(reason: string): boolean {
    // Always invalidate any in-flight close-to-hide tray check first.
    this.#transitionSeq += 1;
    if (this.#platform !== "darwin") return false;
    if (this.#isNoFocus()) return false;

    let reportedHidden = false;
    if (typeof this.#dock?.isVisible === "function") {
      try {
        reportedHidden = this.#dock.isVisible() === false;
      } catch {
        reportedHidden = false;
      }
    }
    if (!this.#dockHidden && !reportedHidden) {
      return false;
    }

    this.#dockHidden = false;
    this.#emitIfChanged();

    if (typeof this.#dock?.show !== "function") {
      return false;
    }

    try {
      const pending = this.#dock.show();
      if (pending && typeof pending.then === "function") {
        void pending.catch((error: unknown) => {
          this.#ctx?.log.warn("dock_visibility.show_failed", {
            reason,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } catch (error) {
      this.#ctx?.log.warn("dock_visibility.show_failed", {
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    this.#ctx?.log.info("dock_visibility.restored", { reason });
    return true;
  }

  #isEnabled(): boolean {
    return Boolean(this.#ctx?.config.get().hideDockOnClose);
  }

  async #checkTrayAvailable(): Promise<boolean> {
    try {
      if (this.#checkTrayAvailableOverride) {
        return (await this.#checkTrayAvailableOverride()) === true;
      }
      const tray = this.#optional<TrayModule>("Tray");
      if (!tray || typeof tray.checkAvailable !== "function") {
        return false;
      }
      return (await tray.checkAvailable()) === true;
    } catch (error) {
      this.#ctx?.log.warn("dock_visibility.tray_check_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  #optional<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx?.get<T>(name);
    } catch {
      return undefined;
    }
  }

  #emitIfChanged(): void {
    const next = this.snapshot();
    if (sameSnapshot(this.#lastEmitted, next)) return;
    this.#lastEmitted = next;
    this.#ctx?.bus.emit("dock-visibility.changed", next);
  }
}

function fallbackDockVisibilitySnapshot(
  ctx: ModuleContext,
  platform: NodeJS.Platform = process.platform,
): DockVisibilityStateSnapshot {
  const supported = platform === "darwin";
  return {
    supported,
    hideDockOnClose: supported
      ? Boolean(ctx.config.get().hideDockOnClose ?? DEFAULT_HIDE_DOCK_ON_CLOSE)
      : false,
    dockHidden: false,
  };
}

export interface DockVisibilityIpcOptions {
  readonly ctx: ModuleContext;
  readonly dockVisibility: DockVisibilityLingerxModule | undefined;
  readonly handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow: (channel: string, payload: unknown) => void;
  readonly rejectForbiddenKeys: (value: unknown) => unknown;
  readonly platform?: NodeJS.Platform;
}

export function registerDockVisibilityIpc(
  options: DockVisibilityIpcOptions,
): () => void {
  const {
    ctx,
    dockVisibility,
    handleMainFrame,
    sendToWindow,
    rejectForbiddenKeys,
    platform = process.platform,
  } = options;

  const readSnapshot = (): DockVisibilityStateSnapshot =>
    dockVisibility
      ? dockVisibility.snapshot()
      : fallbackDockVisibilitySnapshot(ctx, platform);

  handleMainFrame(DOCK_VISIBILITY_IPC.dockVisibilityGetState, () =>
    readSnapshot(),
  );

  handleMainFrame(DOCK_VISIBILITY_IPC.dockVisibilityUpdate, (rawPatch) => {
    const parsed = dockVisibilityPatchInput.parse(
      rejectForbiddenKeys(rawPatch),
    );
    if (dockVisibility) {
      return dockVisibility.updatePreferences(parsed);
    }
    if (platform !== "darwin") {
      return fallbackDockVisibilitySnapshot(ctx, platform);
    }
    ctx.config.update({ hideDockOnClose: parsed.hideDockOnClose });
    const next = fallbackDockVisibilitySnapshot(ctx, platform);
    sendToWindow(DOCK_VISIBILITY_IPC.dockVisibilityStateEvent, next);
    return next;
  });

  const offBus = ctx.bus.on("dock-visibility.changed", (state) => {
    sendToWindow(DOCK_VISIBILITY_IPC.dockVisibilityStateEvent, state);
  });

  return () => {
    offBus();
  };
}
