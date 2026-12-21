import type {
  DesktopGatewayModeEnterOptions,
  DesktopGatewayModeExitOptions,
  DesktopGatewayModeResult,
  DesktopGatewayModeState,
  GatewayModeBusyDetails,
  GatewayModeTransitionStep,
} from "../shared/gateway-mode-api.js";
import type {
  DesktopUnifiedGatewayResult,
  DesktopUnifiedGatewayStatus,
} from "../shared/unified-gateway-api.js";
import type { Module, ModuleContext } from "./modules.js";

export const GATEWAY_STOPPED_SERVICES = [
  "postgres",
  "teamhub",
  "node-services",
  "web",
  "livekit",
  "rustxng",
] as const;

// Conservative fallback estimate (in bytes) when pre-switch service RSS
// metrics are unavailable (for example on cold boot straight into Gateway Mode).
const DEFAULT_ESTIMATED_SAVED_BYTES = 720 * 1024 * 1024;
const BASELINE_PROBE_TIMEOUT_MS = 1_500;

export interface GatewayModeTargets {
  readonly daemon?: {
    running(): number;
    modelInvokes(): number;
    setDaemonMode(
      mode: "full" | "gateway_only",
      timeoutMs?: number,
    ): Promise<{
      readonly ok: boolean;
      readonly mode?: string;
      readonly running?: number;
      readonly modelInvokes?: number;
      readonly error?: string;
    }>;
  };
  readonly localServer?: {
    suspendRecovery(reason?: string): Promise<() => void>;
    stopLocalServicesForGatewayMode(options?: {
      readonly timeoutMs?: number;
    }): Promise<void>;
    resumeLocalServicesFromGatewayMode(): Promise<boolean>;
  };
  readonly coreModules?: {
    setGatewayModeSuspended(suspended: boolean): Promise<void>;
  };
  readonly windows?: {
    hasVoiceWindow(): boolean;
    showGatewayConsole(): void;
    exitGatewayConsole(options?: {
      readonly preferredInterfaceMode?: "simple" | "expert";
    }): void;
    show(): void;
  };
  readonly releaseOrchestrator?: {
    isTransitioning(): boolean;
  };
  readonly pinnedCards?: {
    closeAll?: () => void;
  };
  readonly piPrewarmer?: {
    stop?: () => Promise<void> | void;
  };
}

export interface GatewayModeControllerOptions {
  readonly unifiedGateway?: {
    getStatus(): Promise<DesktopUnifiedGatewayStatus>;
    start(): Promise<DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>>;
  };
  readonly resourceManager?: {
    getSnapshot(): Promise<{
      readonly summary?: {
        readonly totalLingerXMemoryBytes?: number;
        readonly totalMemoryBytes?: number;
      };
      readonly coreServices?: ReadonlyArray<{
        readonly id: string;
        readonly running: boolean;
        readonly memoryBytes: number | null;
      }>;
    }>;
  };
  readonly isUpdaterBusy?: () => boolean;
  readonly resolveTargets?: () => GatewayModeTargets;
  readonly now?: () => string;
}

export class GatewayModeController implements Module {
  readonly name = "GatewayModeController";
  readonly dependsOn = ["Config", "ComputerDaemon", "WindowManager"];
  readonly startAfter = [
    "LocalServer",
    "CoreModulesController",
    "AirgapController",
    "Tray",
  ];

  readonly #options: GatewayModeControllerOptions;
  readonly #now: () => string;
  #ctx: ModuleContext | undefined;
  #transitionChain: Promise<unknown> = Promise.resolve();
  #releaseRecoveryHold: (() => void) | undefined;
  #state: DesktopGatewayModeState;

  constructor(options: GatewayModeControllerOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#state = {
      appMode: "full",
      phase: "full",
      stoppedServicesCount: 0,
      stoppedServices: [],
      estimatedSavedBytes: 0,
      updatedAt: this.#now(),
    };
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    const savedAppMode = ctx.config.get().appMode ?? "full";
    if (savedAppMode === "gateway") {
      const targets = this.#resolveTargets();
      this.#releaseRecoveryHold =
        await targets.localServer?.suspendRecovery("gateway_mode");
      targets.windows?.showGatewayConsole();
      await targets.coreModules?.setGatewayModeSuspended(true);
      await targets.daemon
        ?.setDaemonMode("gateway_only")
        .catch(() => undefined);

      let gatewayAutoStartError: string | undefined;
      if (ctx.config.get().gatewayConsole?.autoStartGateway !== false) {
        gatewayAutoStartError = await this.#ensureGatewayRunning();
      }
      this.#setState({
        appMode: "gateway",
        phase: "gateway",
        stoppedServicesCount: GATEWAY_STOPPED_SERVICES.length,
        stoppedServices: [...GATEWAY_STOPPED_SERVICES],
        estimatedSavedBytes: DEFAULT_ESTIMATED_SAVED_BYTES,
        ...(gatewayAutoStartError ? { gatewayAutoStartError } : {}),
        updatedAt: this.#now(),
      });
      return;
    }

    this.#setState({
      appMode: "full",
      phase: "full",
      stoppedServicesCount: 0,
      stoppedServices: [],
      estimatedSavedBytes: 0,
      updatedAt: this.#now(),
    });
  }

  async stop(): Promise<void> {
    this.#releaseRecoveryHold?.();
    this.#releaseRecoveryHold = undefined;
    this.#ctx = undefined;
  }

  getState(): DesktopGatewayModeState {
    return this.#state;
  }

  isGatewayMode(): boolean {
    return (
      this.#state.phase === "gateway" ||
      this.#state.phase === "entering_gateway"
    );
  }

  checkBusy(): GatewayModeBusyDetails {
    const targets = this.#resolveTargets();
    const activeOperations = Math.max(0, targets.daemon?.running() ?? 0);
    const activeModelInvokes = Math.max(0, targets.daemon?.modelInvokes() ?? 0);
    const voiceActive = Boolean(targets.windows?.hasVoiceWindow());
    const updateTransitioning = Boolean(
      targets.releaseOrchestrator?.isTransitioning() ||
      this.#options.isUpdaterBusy?.(),
    );
    const busy =
      activeOperations > 0 ||
      activeModelInvokes > 0 ||
      voiceActive ||
      updateTransitioning;
    return {
      busy,
      activeOperations,
      activeModelInvokes,
      voiceActive,
      updateTransitioning,
    };
  }

  enter(
    options?: DesktopGatewayModeEnterOptions,
  ): Promise<DesktopGatewayModeResult> {
    const run = this.#transitionChain.then(() =>
      this.#enterSerialized(options),
    );
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  exit(
    options?: DesktopGatewayModeExitOptions,
  ): Promise<DesktopGatewayModeResult> {
    const run = this.#transitionChain.then(() => this.#exitSerialized(options));
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  async #enterSerialized(
    options?: DesktopGatewayModeEnterOptions,
  ): Promise<DesktopGatewayModeResult> {
    if (!this.#ctx) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is not initialized.",
        state: this.#state,
      };
    }
    if (this.#state.phase === "gateway") {
      this.#resolveTargets().windows?.showGatewayConsole();
      return { ok: true, state: this.#state };
    }

    const busyDetails = this.checkBusy();
    if (busyDetails.busy && !options?.force) {
      return {
        ok: false,
        code: "BUSY_TASKS",
        message:
          "Active tasks, voice sessions, or updates are running. Confirm before entering Gateway Mode.",
        state: this.#state,
        busyDetails,
      };
    }

    const targets = this.#resolveTargets();
    const baseline = await this.#sampleMemoryBaseline();
    let configCommitted = false;
    let windowSwitched = false;
    let modulesSuspended = false;
    let daemonSlimmed = false;

    try {
      this.#updateTransition("entering_gateway", "checking", baseline);

      this.#ctx.config.update({ appMode: "gateway" });
      configCommitted = true;

      this.#updateTransition("entering_gateway", "switching_console", baseline);
      targets.windows?.showGatewayConsole();
      windowSwitched = true;

      this.#updateTransition(
        "entering_gateway",
        "suspending_modules",
        baseline,
      );
      await targets.coreModules?.setGatewayModeSuspended(true);
      targets.pinnedCards?.closeAll?.();
      await targets.piPrewarmer?.stop?.();
      modulesSuspended = true;

      this.#updateTransition("entering_gateway", "slimming_daemon", baseline);
      if (targets.daemon) {
        const res = await targets.daemon.setDaemonMode("gateway_only");
        if (!res.ok) {
          throw new Error(
            res.error ??
              "Failed to switch Local Computer Daemon to gateway_only mode.",
          );
        }
        daemonSlimmed = true;
      }

      this.#updateTransition("entering_gateway", "starting_gateway", baseline);
      let gatewayAutoStartError: string | undefined;
      if (this.#ctx.config.get().gatewayConsole?.autoStartGateway !== false) {
        gatewayAutoStartError = await this.#ensureGatewayRunning();
      }

      this.#updateTransition("entering_gateway", "stopping_services", baseline);
      if (targets.localServer) {
        this.#releaseRecoveryHold?.();
        this.#releaseRecoveryHold =
          await targets.localServer.suspendRecovery("gateway_mode");
        await targets.localServer.stopLocalServicesForGatewayMode();
      }

      this.#setState({
        appMode: "gateway",
        phase: "gateway",
        stoppedServicesCount: GATEWAY_STOPPED_SERVICES.length,
        stoppedServices: [...GATEWAY_STOPPED_SERVICES],
        estimatedSavedBytes: baseline.savedBytes,
        ...(baseline.totalBytes !== undefined
          ? { memoryBaselineBytes: baseline.totalBytes }
          : {}),
        ...(gatewayAutoStartError ? { gatewayAutoStartError } : {}),
        updatedAt: this.#now(),
      });
      this.#ctx.log.info("gateway_mode.entered", {
        stopped_services: GATEWAY_STOPPED_SERVICES.length,
        estimated_saved_bytes: baseline.savedBytes,
        ...(gatewayAutoStartError
          ? { gateway_autostart_error: gatewayAutoStartError }
          : {}),
      });
      return { ok: true, state: this.#state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#ctx.log.error("gateway_mode.enter_failed", { error: message });

      // Roll back safely so LingerX never strands the user in a half-stopped state.
      this.#releaseRecoveryHold?.();
      this.#releaseRecoveryHold = undefined;
      if (configCommitted) {
        try {
          this.#ctx.config.update({ appMode: "full" });
        } catch {
          // Best-effort rollback.
        }
      }
      if (daemonSlimmed) {
        await targets.daemon?.setDaemonMode("full").catch(() => undefined);
      }
      if (modulesSuspended) {
        await targets.coreModules
          ?.setGatewayModeSuspended(false)
          .catch(() => undefined);
      }
      if (windowSwitched) {
        targets.windows?.exitGatewayConsole();
      }
      this.#setState({
        appMode: "full",
        phase: "full",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        lastError: message,
        updatedAt: this.#now(),
      });
      return {
        ok: false,
        code: "TRANSITION_FAILED",
        message,
        state: this.#state,
      };
    }
  }

  async #exitSerialized(
    options?: DesktopGatewayModeExitOptions,
  ): Promise<DesktopGatewayModeResult> {
    if (!this.#ctx) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is not initialized.",
        state: this.#state,
      };
    }
    const targets = this.#resolveTargets();
    if (this.#state.phase === "full") {
      if (options?.preferredInterfaceMode) {
        targets.windows?.exitGatewayConsole({
          preferredInterfaceMode: options.preferredInterfaceMode,
        });
      }
      return { ok: true, state: this.#state };
    }

    const previousState = this.#state;
    let configCommitted = false;

    try {
      this.#setState({
        ...previousState,
        phase: "exiting_gateway",
        step: "starting_services",
        lastError: undefined,
        updatedAt: this.#now(),
      });

      this.#ctx.config.update({ appMode: "full" });
      configCommitted = true;

      this.#releaseRecoveryHold?.();
      this.#releaseRecoveryHold = undefined;
      if (targets.localServer) {
        await targets.localServer.resumeLocalServicesFromGatewayMode();
      }

      this.#setState({
        ...this.#state,
        phase: "exiting_gateway",
        step: "resuming_daemon",
        updatedAt: this.#now(),
      });
      if (targets.daemon) {
        const res = await targets.daemon.setDaemonMode("full");
        if (!res.ok) {
          throw new Error(
            res.error ??
              "Failed to resume Local Computer Daemon into full mode.",
          );
        }
      }

      this.#setState({
        ...this.#state,
        phase: "exiting_gateway",
        step: "restoring_modules",
        updatedAt: this.#now(),
      });
      await targets.coreModules?.setGatewayModeSuspended(false);

      this.#setState({
        ...this.#state,
        phase: "exiting_gateway",
        step: "restoring_window",
        updatedAt: this.#now(),
      });
      targets.windows?.exitGatewayConsole(
        options?.preferredInterfaceMode
          ? { preferredInterfaceMode: options.preferredInterfaceMode }
          : undefined,
      );

      this.#setState({
        appMode: "full",
        phase: "full",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: this.#now(),
      });
      this.#ctx.log.info("gateway_mode.exited", {
        ...(options?.preferredInterfaceMode
          ? { preferred_interface_mode: options.preferredInterfaceMode }
          : {}),
      });
      return { ok: true, state: this.#state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#ctx.log.error("gateway_mode.exit_failed", { error: message });
      if (configCommitted) {
        try {
          this.#ctx.config.update({ appMode: "gateway" });
        } catch {
          // Best-effort rollback to gateway mode.
        }
      }
      if (targets.localServer && !this.#releaseRecoveryHold) {
        this.#releaseRecoveryHold = await targets.localServer
          .suspendRecovery("gateway_mode")
          .catch(() => undefined);
      }
      this.#setState({
        ...previousState,
        appMode: "gateway",
        phase: "gateway",
        step: undefined,
        lastError: message,
        updatedAt: this.#now(),
      });
      return {
        ok: false,
        code: "TRANSITION_FAILED",
        message,
        state: this.#state,
      };
    }
  }

  async #ensureGatewayRunning(): Promise<string | undefined> {
    const gw = this.#options.unifiedGateway;
    if (!gw) return undefined;
    try {
      const status = await gw.getStatus();
      if (status.running) return undefined;
      const started = await gw.start();
      if (!started.ok) {
        return started.message || started.code;
      }
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async #sampleMemoryBaseline(): Promise<{
    readonly totalBytes?: number;
    readonly savedBytes: number;
  }> {
    const rm = this.#options.resourceManager;
    if (!rm) {
      return { savedBytes: DEFAULT_ESTIMATED_SAVED_BYTES };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snap = await Promise.race([
        rm.getSnapshot(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(
            () => resolve(undefined),
            BASELINE_PROBE_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      if (!snap) {
        return { savedBytes: DEFAULT_ESTIMATED_SAVED_BYTES };
      }
      let servicesSum = 0;
      for (const svc of snap.coreServices ?? []) {
        if (
          svc.running &&
          (GATEWAY_STOPPED_SERVICES as readonly string[]).includes(svc.id) &&
          typeof svc.memoryBytes === "number" &&
          Number.isFinite(svc.memoryBytes) &&
          svc.memoryBytes > 0
        ) {
          servicesSum += svc.memoryBytes;
        }
      }
      // Include estimated ~180 MiB full SPA renderer memory reclaimed when swapping
      // from the full Web SPA to the ultra-lightweight shell console.
      const savedBytes =
        servicesSum > 0
          ? servicesSum + 180 * 1024 * 1024
          : DEFAULT_ESTIMATED_SAVED_BYTES;
      const totalBytes =
        snap.summary?.totalLingerXMemoryBytes ?? snap.summary?.totalMemoryBytes;
      return {
        ...(typeof totalBytes === "number" && totalBytes > 0
          ? { totalBytes }
          : {}),
        savedBytes,
      };
    } catch {
      return { savedBytes: DEFAULT_ESTIMATED_SAVED_BYTES };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #updateTransition(
    phase: "entering_gateway" | "exiting_gateway",
    step: GatewayModeTransitionStep,
    baseline: { readonly totalBytes?: number; readonly savedBytes: number },
  ): void {
    this.#setState({
      appMode: phase === "entering_gateway" ? "gateway" : "full",
      phase,
      step,
      stoppedServicesCount: 0,
      stoppedServices: [],
      estimatedSavedBytes: baseline.savedBytes,
      ...(baseline.totalBytes !== undefined
        ? { memoryBaselineBytes: baseline.totalBytes }
        : {}),
      updatedAt: this.#now(),
    });
  }

  #setState(next: DesktopGatewayModeState): void {
    this.#state = next;
    this.#ctx?.bus.emit("gateway-mode.changed");
  }

  #resolveTargets(): GatewayModeTargets {
    if (this.#options.resolveTargets) return this.#options.resolveTargets();
    const getOptional = <T>(name: string): T | undefined => {
      try {
        return this.#ctx?.get<Module>(name) as unknown as T | undefined;
      } catch {
        return undefined;
      }
    };
    return {
      daemon: getOptional("ComputerDaemon"),
      localServer: getOptional("LocalServer"),
      coreModules: getOptional("CoreModulesController"),
      windows: getOptional("WindowManager"),
      releaseOrchestrator: getOptional("ReleaseOrchestrator"),
      pinnedCards: getOptional("PinnedCards"),
      piPrewarmer: getOptional("BundledPiPrewarm"),
    };
  }
}
