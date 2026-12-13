import { Notification, app } from "electron";

import {
  DEFAULT_WORLD_RADIO_STATE,
  WORLD_RADIO_STAGE_NAVIGATE_PATH,
  type WorldRadioBridgeInfo,
  type WorldRadioCommand,
  type WorldRadioDesktopState,
  type WorldRadioPowerEvent,
  type WorldRadioRecallPayload,
} from "../../shared/world-radio.js";
import {
  createConfigAirGapAdapter,
  type CompanionAirGapAdapter,
} from "../companion-vault-keys.js";
import type { ComputerDaemonModule } from "../computer-daemon.js";
import type { Module, ModuleContext } from "../modules.js";
import { retainNotification } from "../notification-lifecycle.js";
import { ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH } from "../tray-menu.js";
import type { WindowManagerModule } from "../window-manager.js";
import {
  WorldRadioGatewayReader,
  type ReadWorldRadioGatewayOptions,
} from "./gateway-reader.js";

export interface WorldRadioHost {
  state(): WorldRadioDesktopState;
  getBridge(options?: {
    readonly refresh?: boolean;
  }): WorldRadioBridgeInfo | null;
  syncState(next: WorldRadioDesktopState): void;
  notifyBreakRecall(payload: WorldRadioRecallPayload): void;
  dispatchCommand(command: WorldRadioCommand): void;
  setAirGapped(enabled: boolean): void;
  isAirGapped(): boolean;
}

export interface WorldRadioModuleOptions extends ReadWorldRadioGatewayOptions {
  readonly stateDir?: string | (() => string);
  readonly airGap?: CompanionAirGapAdapter;
  readonly isMainWindowFocused?: () => boolean;
  readonly isDoNotDisturb?: () => boolean;
  readonly focusApp?: () => void;
  readonly showNotification?: (
    payload: WorldRadioRecallPayload,
    onClick: () => void,
  ) => void;
}

export class WorldRadioModule implements Module, WorldRadioHost {
  readonly name = "WorldRadio";
  readonly dependsOn = ["Config", "ComputerDaemon"];
  readonly startAfter = ["WindowManager", "PowerGuard", "PocketHandoff"];

  readonly #options: WorldRadioModuleOptions;
  #ctx: ModuleContext | undefined;
  #reader: WorldRadioGatewayReader | undefined;
  #airGap: CompanionAirGapAdapter | undefined;
  #state: WorldRadioDesktopState = DEFAULT_WORLD_RADIO_STATE;
  #rendererAirGapped = false;
  #lastForwardedAirGapped: boolean | undefined;
  #recallMeta: WorldRadioRecallPayload | undefined;
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: WorldRadioModuleOptions = {}) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const daemon = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    this.#airGap =
      this.#options.airGap ?? createConfigAirGapAdapter(() => ctx.config.get());

    const resolveStateDir = (): string => {
      if (typeof this.#options.stateDir === "function") {
        return this.#options.stateDir();
      }
      if (typeof this.#options.stateDir === "string") {
        return this.#options.stateDir;
      }
      return daemon.stateDirectory();
    };

    this.#reader = new WorldRadioGatewayReader({
      stateDir: resolveStateDir,
      isDaemonOnline: () => {
        const runtime = daemon.state?.();
        return runtime !== "stopped" && runtime !== "crashed";
      },
      ...(this.#options.expectedUid !== undefined
        ? { expectedUid: this.#options.expectedUid }
        : {}),
      ...(this.#options.platform !== undefined
        ? { platform: this.#options.platform }
        : {}),
      ...(this.#options.isPidAlive !== undefined
        ? { isPidAlive: this.#options.isPidAlive }
        : {}),
    });

    this.#state = {
      ...DEFAULT_WORLD_RADIO_STATE,
      airGapped: this.isAirGapped(),
    };
    this.#lastForwardedAirGapped = undefined;

    this.#unsubscribe.push(
      ctx.bus.on("computer.bridge_connected", () => {
        this.#reader?.invalidate();
        this.#forwardAirGapToDaemon(this.isAirGapped(), true);
      }),
      ctx.bus.on("airgap.changed", () => {
        const effective = this.isAirGapped();
        this.#forwardAirGapToDaemon(effective, true);
        if (this.#state.airGapped !== effective) {
          this.#state = { ...this.#state, airGapped: effective };
          this.#ctx?.bus.emit("world-radio.state-changed", this.#state);
        }
      }),
      ctx.bus.on("runtime.state", (runtimeState) => {
        if (runtimeState === "stopped" || runtimeState === "crashed") {
          this.#reader?.invalidate();
        }
      }),
      ctx.bus.on("power.suspend", () => {
        this.#emitPowerEvent("suspend");
      }),
      ctx.bus.on("power.resume", () => {
        this.#emitPowerEvent("resume");
      }),
      ctx.bus.on("pocket-handoff.lock-changed", ({ locked }) => {
        this.#emitPowerEvent(locked ? "lock" : "unlock");
      }),
    );

    if (daemon.isBridgeConnected?.()) {
      this.#forwardAirGapToDaemon(this.isAirGapped(), true);
    }
  }

  async stop(): Promise<void> {
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#reader?.invalidate();
    this.#reader = undefined;
    this.#airGap = undefined;
    this.#recallMeta = undefined;
    this.#lastForwardedAirGapped = undefined;
    this.#ctx = undefined;
  }

  state(): WorldRadioDesktopState {
    return this.#state;
  }

  isAirGapped(): boolean {
    return Boolean(this.#airGap?.isAirGapped()) || this.#rendererAirGapped;
  }

  setAirGapped(enabled: boolean): void {
    this.#rendererAirGapped = enabled;
    const effective = this.isAirGapped();
    this.#forwardAirGapToDaemon(effective, false);
    if (this.#state.airGapped !== effective) {
      this.#state = { ...this.#state, airGapped: effective };
      this.#ctx?.bus.emit("world-radio.state-changed", this.#state);
    }
  }

  getBridge(options?: {
    readonly refresh?: boolean;
  }): WorldRadioBridgeInfo | null {
    const airGapped = this.isAirGapped();
    this.#forwardAirGapToDaemon(airGapped, false);
    const descriptor = this.#reader?.read(options) ?? null;
    if (!descriptor) return null;
    return {
      baseUrl: descriptor.baseUrl,
      token: descriptor.token,
      airGapped,
    };
  }

  syncState(next: WorldRadioDesktopState): void {
    this.#rendererAirGapped = next.airGapped;
    const effectiveAirGapped = this.isAirGapped();
    this.#forwardAirGapToDaemon(effectiveAirGapped, false);

    if (!next.labEnabled || next.breakMode?.recalled === false) {
      this.#recallMeta = undefined;
    }

    const mergedBreakMode =
      next.breakMode !== undefined
        ? next.breakMode
        : next.labEnabled && this.#recallMeta
          ? {
              active: true,
              watchingCount: Math.max(
                1,
                this.#state.breakMode?.watchingCount ?? 1,
              ),
              recalled: true,
              recallReason: this.#recallMeta.body,
            }
          : undefined;

    this.#state = {
      labEnabled: next.labEnabled,
      playing: next.playing,
      buffering: next.buffering,
      muted: next.muted,
      sourceMode: next.sourceMode,
      airGapped: effectiveAirGapped,
      stationId: next.stationId,
      stationName: next.stationName,
      city: next.city,
      countryCode: next.countryCode,
      localTime: next.localTime,
      ...(next.bitrateKbps !== undefined
        ? { bitrateKbps: next.bitrateKbps }
        : {}),
      ...(next.icyTitle !== undefined ? { icyTitle: next.icyTitle } : {}),
      ...(next.weatherLabel !== undefined
        ? { weatherLabel: next.weatherLabel }
        : {}),
      ...(mergedBreakMode !== undefined ? { breakMode: mergedBreakMode } : {}),
    };
    this.#ctx?.bus.emit("world-radio.state-changed", this.#state);
  }

  notifyBreakRecall(payload: WorldRadioRecallPayload): void {
    this.#recallMeta = payload;
    const prevBreak = this.#state.breakMode;
    this.#state = {
      ...this.#state,
      breakMode: {
        active: prevBreak?.active ?? true,
        watchingCount: Math.max(1, prevBreak?.watchingCount ?? 1),
        recalled: true,
        recallReason: payload.body,
      },
    };
    this.#ctx?.bus.emit("world-radio.state-changed", this.#state);

    if (this.#isMainWindowFocused() || this.#options.isDoNotDisturb?.()) {
      return;
    }

    const onClick = (): void => {
      this.dispatchCommand({ action: "break_recall" });
    };

    if (this.#options.showNotification) {
      this.#options.showNotification(payload, onClick);
      return;
    }

    try {
      if (
        typeof Notification?.isSupported === "function" &&
        !Notification.isSupported()
      ) {
        return;
      }
      const notice = new Notification({
        title: payload.title,
        body: payload.body,
      });
      retainNotification(notice, onClick);
      notice.show();
    } catch (error) {
      this.#ctx?.log.warn("world_radio.recall_notification_failed", {
        error: String(error),
      });
    }
  }

  dispatchCommand(command: WorldRadioCommand): void {
    const ctx = this.#ctx;
    if (!ctx) return;

    if (command.action === "open_stage") {
      this.#focusMainWindow();
      this.#windows()?.navigate(WORLD_RADIO_STAGE_NAVIGATE_PATH);
    } else if (command.action === "break_recall") {
      const meta = this.#recallMeta;
      this.#clearRecallState();
      this.#focusMainWindow();
      const tenantId = ctx.config.get().tenantId;
      if (meta?.roomId && tenantId) {
        this.#windows()?.navigate(
          `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(meta.roomId)}`,
        );
      } else if (meta?.reason === "needs_you") {
        this.#windows()?.navigate(ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH);
      }
    } else if (command.action === "dismiss_recall") {
      this.#clearRecallState();
    }

    ctx.bus.emit("world-radio.command", command);
  }

  #clearRecallState(): void {
    this.#recallMeta = undefined;
    if (!this.#state.breakMode?.recalled) return;
    this.#state = {
      ...this.#state,
      breakMode: {
        active: this.#state.breakMode.active,
        watchingCount: this.#state.breakMode.watchingCount,
        recalled: false,
      },
    };
    this.#ctx?.bus.emit("world-radio.state-changed", this.#state);
  }

  #emitPowerEvent(event: WorldRadioPowerEvent): void {
    this.#ctx?.log.info("world_radio.power_event", { event });
    this.#ctx?.bus.emit("world-radio.power", event);
  }

  #forwardAirGapToDaemon(enabled: boolean, force: boolean): void {
    const ctx = this.#ctx;
    if (!ctx) return;
    if (!force && this.#lastForwardedAirGapped === enabled) return;
    let daemon: ComputerDaemonModule | undefined;
    try {
      daemon = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    } catch {
      daemon = undefined;
    }
    if (!daemon || typeof daemon.setWorldRadioAirGapped !== "function") return;
    const sent = daemon.setWorldRadioAirGapped(enabled);
    if (sent) {
      this.#lastForwardedAirGapped = enabled;
      ctx.log.info("world_radio.air_gap_forwarded", { enabled });
    }
  }

  #windows(): WindowManagerModule | undefined {
    try {
      return this.#ctx?.get<WindowManagerModule>("WindowManager");
    } catch {
      return undefined;
    }
  }

  #isMainWindowFocused(): boolean {
    if (this.#options.isMainWindowFocused) {
      return this.#options.isMainWindowFocused();
    }
    const win = this.#windows()?.window?.();
    if (!win || win.isDestroyed?.()) return false;
    return Boolean(win.isVisible?.() && win.isFocused?.());
  }

  #focusMainWindow(): void {
    this.#windows()?.show?.();
    if (this.#options.focusApp) {
      this.#options.focusApp();
      return;
    }
    if (process.platform === "darwin" && typeof app?.focus === "function") {
      app.focus({ steal: true });
    }
  }
}
