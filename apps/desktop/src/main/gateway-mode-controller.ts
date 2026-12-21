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
    getDaemonMode?(): Promise<"full" | "gateway_only" | undefined>;
  };
  readonly localServer?: {
    suspendRecovery(reason?: string): Promise<() => void>;
    stopLocalServicesForGatewayMode(options?: {
      readonly timeoutMs?: number;
    }): Promise<void>;
    reconcileGatewayModeStrayServices?(options?: {
      readonly timeoutMs?: number;
    }): Promise<void>;
    resumeLocalServicesFromGatewayMode(): Promise<boolean>;
  };
  readonly coreModules?: {
    setGatewayModeSuspended(suspended: boolean): Promise<void>;
  };
  readonly windows?: {
    hasVoiceWindow(): boolean;
    showGatewayConsole(options?: {
      readonly respectBackground?: boolean;
    }): void;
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
    getDaemonMode?(): Promise<"full" | "gateway_only" | undefined>;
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
  readonly getDaemonMode?: () => Promise<"full" | "gateway_only" | undefined>;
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
  #stopping = false;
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

  start(ctx: ModuleContext): Promise<void> {
    this.#stopping = false;
    const run = this.#transitionChain.then(() => this.#startSerialized(ctx));
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  async #startSerialized(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    if (this.#stopping) return;
    const savedAppMode = ctx.config.get().appMode ?? "full";
    if (savedAppMode === "gateway") {
      const targets = this.#resolveTargets();
      this.#releaseRecoveryHold =
        await targets.localServer?.suspendRecovery("gateway_mode");
      targets.windows?.showGatewayConsole({ respectBackground: true });
      await targets.coreModules?.setGatewayModeSuspended(true);
      await targets.localServer
        ?.reconcileGatewayModeStrayServices?.()
        .catch((error) => {
          ctx.log.warn("gateway_mode.cold_boot_reconcile_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      await this.#setDaemonModeWithReadback(targets, "gateway_only").catch(
        () => undefined,
      );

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

  stop(): Promise<void> {
    this.#stopping = true;
    const run = this.#transitionChain.then(() => {
      this.#releaseRecoveryHold?.();
      this.#releaseRecoveryHold = undefined;
      this.#ctx = undefined;
    });
    this.#transitionChain = run.catch(() => undefined);
    return run;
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
    if (this.#stopping) {
      return Promise.resolve({
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is stopping.",
        state: this.#state,
      });
    }
    const run = this.#transitionChain.then(() =>
      this.#enterSerialized(options),
    );
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  exit(
    options?: DesktopGatewayModeExitOptions,
  ): Promise<DesktopGatewayModeResult> {
    if (this.#stopping) {
      return Promise.resolve({
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is stopping.",
        state: this.#state,
      });
    }
    const run = this.#transitionChain.then(() => this.#exitSerialized(options));
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  async #readActualDaemonMode(
    targets: GatewayModeTargets,
  ): Promise<"full" | "gateway_only" | undefined> {
    const reader =
      targets.daemon?.getDaemonMode ??
      this.#options.getDaemonMode ??
      this.#options.unifiedGateway?.getDaemonMode;
    if (!reader) return undefined;
    try {
      const mode = await reader();
      return mode === "full" || mode === "gateway_only" ? mode : undefined;
    } catch {
      return undefined;
    }
  }

  async #setDaemonModeWithReadback(
    targets: GatewayModeTargets,
    desired: "full" | "gateway_only",
  ): Promise<{
    readonly ok: boolean;
    readonly actualMode?: "full" | "gateway_only";
    readonly error?: string;
  }> {
    if (!targets.daemon) return { ok: true, actualMode: desired };
    const res = await targets.daemon.setDaemonMode(desired);
    if (res.ok) return { ok: true, actualMode: desired };
    // ACK may have been lost over the bridge even though the daemon applied the
    // transition; read back the authoritative daemon mode before deciding
    // whether to proceed or compensate.
    const actualMode = await this.#readActualDaemonMode(targets);
    if (actualMode === desired) {
      this.#ctx?.log.warn("gateway_mode.daemon_mode_ack_recovered", {
        desired,
        error: res.error,
      });
      return { ok: true, actualMode };
    }
    return {
      ok: false,
      ...(actualMode ? { actualMode } : {}),
      error:
        res.error ??
        `Failed to switch Local Computer Daemon to ${desired} mode.`,
    };
  }

  async #enterSerialized(
    options?: DesktopGatewayModeEnterOptions,
  ): Promise<DesktopGatewayModeResult> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopping) {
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
    if (this.#stopping || !this.#ctx) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is stopping.",
        state: this.#state,
      };
    }
    // Re-check busy guard AFTER the async baseline probe window (up to 1.5s)
    // and BEFORE any destructive window swap, module suspension, or stop call.
    const postSampleBusy = this.checkBusy();
    if (postSampleBusy.busy && !options?.force) {
      return {
        ok: false,
        code: "BUSY_TASKS",
        message:
          "Active tasks, voice sessions, or updates started while preparing Gateway Mode. Confirm before switching.",
        state: this.#state,
        busyDetails: postSampleBusy,
      };
    }

    let windowSwitched = false;
    let modulesSuspended = false;
    let daemonSlimmed = false;
    let daemonRollbackCheckNeeded = false;
    let recoveryHeld = false;
    let servicesStopped = false;
    let configCommitted = false;

    try {
      this.#updateTransition("entering_gateway", "checking", baseline);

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
        const modeRes = await this.#setDaemonModeWithReadback(
          targets,
          "gateway_only",
        );
        if (!modeRes.ok) {
          daemonRollbackCheckNeeded = modeRes.actualMode !== "full";
          throw new Error(
            modeRes.error ??
              "Failed to switch Local Computer Daemon to gateway_only mode.",
          );
        }
        daemonSlimmed = true;
      }

      this.#updateTransition("entering_gateway", "starting_gateway", baseline);
      let gatewayAutoStartError: string | undefined;
      if (ctx.config.get().gatewayConsole?.autoStartGateway !== false) {
        gatewayAutoStartError = await this.#ensureGatewayRunning();
      }

      this.#updateTransition("entering_gateway", "stopping_services", baseline);
      if (targets.localServer) {
        this.#releaseRecoveryHold?.();
        this.#releaseRecoveryHold =
          await targets.localServer.suspendRecovery("gateway_mode");
        recoveryHeld = true;
        await targets.localServer.stopLocalServicesForGatewayMode();
        servicesStopped = true;
      }

      // Persist appMode = "gateway" ONLY after stop-services & daemon slim-mode
      // have both converged cleanly.
      ctx.config.update({ appMode: "gateway" });
      configCommitted = true;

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
      ctx.log.info("gateway_mode.entered", {
        stopped_services: GATEWAY_STOPPED_SERVICES.length,
        estimated_saved_bytes: baseline.savedBytes,
        ...(gatewayAutoStartError
          ? { gateway_autostart_error: gatewayAutoStartError }
          : {}),
      });
      return { ok: true, state: this.#state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log.error("gateway_mode.enter_failed", { error: message });

      // Strict reverse-order compensation for every completed step so LingerX
      // never strands the user or diverges config.json from live runtime state.
      if (configCommitted) {
        try {
          ctx.config.update({ appMode: "full" });
        } catch {
          // Best-effort rollback.
        }
      }
      if (recoveryHeld) {
        this.#releaseRecoveryHold?.();
        this.#releaseRecoveryHold = undefined;
      }
      if (servicesStopped) {
        await targets.localServer
          ?.resumeLocalServicesFromGatewayMode()
          .catch(() => undefined);
      }
      if (daemonSlimmed || daemonRollbackCheckNeeded) {
        const actual = daemonSlimmed
          ? "gateway_only"
          : await this.#readActualDaemonMode(targets);
        if (actual !== "full") {
          await this.#setDaemonModeWithReadback(targets, "full").catch(
            () => undefined,
          );
        }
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
    const ctx = this.#ctx;
    if (!ctx || this.#stopping) {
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
    let recoveryReleased = false;
    let servicesResumed = false;
    let daemonResumed = false;
    let daemonRollbackCheckNeeded = false;
    let modulesRestored = false;
    let windowRestored = false;
    let configCommitted = false;

    try {
      this.#setState({
        ...previousState,
        phase: "exiting_gateway",
        step: "starting_services",
        lastError: undefined,
        updatedAt: this.#now(),
      });

      if (this.#releaseRecoveryHold) {
        this.#releaseRecoveryHold();
        this.#releaseRecoveryHold = undefined;
        recoveryReleased = true;
      }
      if (targets.localServer) {
        const resumed =
          await targets.localServer.resumeLocalServicesFromGatewayMode();
        if (!resumed) {
          throw new Error(
            "Local backend services could not be resumed from Gateway Mode.",
          );
        }
        servicesResumed = true;
      }

      this.#setState({
        ...this.#state,
        phase: "exiting_gateway",
        step: "resuming_daemon",
        updatedAt: this.#now(),
      });
      if (targets.daemon) {
        const modeRes = await this.#setDaemonModeWithReadback(targets, "full");
        if (!modeRes.ok) {
          daemonRollbackCheckNeeded = modeRes.actualMode !== "gateway_only";
          throw new Error(
            modeRes.error ??
              "Failed to resume Local Computer Daemon into full mode.",
          );
        }
        daemonResumed = true;
      }

      this.#setState({
        ...this.#state,
        phase: "exiting_gateway",
        step: "restoring_modules",
        updatedAt: this.#now(),
      });
      await targets.coreModules?.setGatewayModeSuspended(false);
      modulesRestored = true;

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
      windowRestored = true;

      // Persist appMode = "full" ONLY after services, daemon, modules, and
      // window restoration have all succeeded.
      ctx.config.update({ appMode: "full" });
      configCommitted = true;

      this.#setState({
        appMode: "full",
        phase: "full",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: this.#now(),
      });
      ctx.log.info("gateway_mode.exited", {
        ...(options?.preferredInterfaceMode
          ? { preferred_interface_mode: options.preferredInterfaceMode }
          : {}),
      });
      return { ok: true, state: this.#state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log.error("gateway_mode.exit_failed", { error: message });

      // Strict reverse-order compensation back to Gateway Mode.
      if (configCommitted) {
        try {
          ctx.config.update({ appMode: "gateway" });
        } catch {
          // Best-effort rollback.
        }
      }
      if (windowRestored) {
        targets.windows?.showGatewayConsole();
      }
      if (modulesRestored) {
        await targets.coreModules
          ?.setGatewayModeSuspended(true)
          .catch(() => undefined);
      }
      if (daemonResumed || daemonRollbackCheckNeeded) {
        const actual = daemonResumed
          ? "full"
          : await this.#readActualDaemonMode(targets);
        if (actual !== "gateway_only") {
          await this.#setDaemonModeWithReadback(targets, "gateway_only").catch(
            () => undefined,
          );
        }
      }
      if (targets.localServer && !this.#releaseRecoveryHold) {
        if (servicesResumed || recoveryReleased) {
          this.#releaseRecoveryHold = await targets.localServer
            .suspendRecovery("gateway_mode")
            .catch(() => undefined);
        }
      }
      if (servicesResumed) {
        await targets.localServer
          ?.stopLocalServicesForGatewayMode()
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
