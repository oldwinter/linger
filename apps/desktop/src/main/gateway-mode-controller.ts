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
import { isStandaloneGatewayInstall, type DesktopConfig } from "./config.js";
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
const DEFAULT_PER_SERVICE_SAVED_BYTES = Math.round(
  DEFAULT_ESTIMATED_SAVED_BYTES / GATEWAY_STOPPED_SERVICES.length,
);
const SPA_RENDERER_SAVED_BYTES = 180 * 1024 * 1024;
const BASELINE_PROBE_TIMEOUT_MS = 1_500;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hasEnrolledComputerId(
  config: Pick<DesktopConfig, "computerId">,
): boolean {
  return (
    typeof config.computerId === "string" && config.computerId.trim().length > 0
  );
}

/**
 * Distinguishes an explicit remote/external server configuration (where local
 * server services are intentionally disabled or `serverUrl` targets a
 * non-loopback host) from a local-server configuration where `targets.localServer`
 * readiness is required.
 */
function isExplicitRemoteServerConfig(
  config: Pick<DesktopConfig, "localServer" | "serverUrl">,
): boolean {
  if (config.localServer === false) return true;
  if (config.localServer === true) return false;
  if (!config.serverUrl) return false;
  try {
    const hostname = new URL(config.serverUrl).hostname.toLowerCase();
    return !LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

export interface GatewayModeResourceSnapshot {
  readonly summary?: {
    readonly totalLingerXMemoryBytes?: number;
    readonly totalMemoryBytes?: number;
  };
  readonly coreServices?: ReadonlyArray<{
    readonly id: string;
    readonly running: boolean;
    readonly status?: "running" | "stopped" | "unknown";
    readonly inspectionError?: string;
    readonly memoryBytes: number | null;
  }>;
}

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
      readonly errorCode?:
        | "DAEMON_NOT_RUNNING"
        | "NOT_SENT"
        | "ACK_TIMEOUT"
        | "ACK_LOST"
        | "REJECTED";
      readonly error?: string;
    }>;
    getDaemonMode?(): Promise<"full" | "gateway_only" | undefined>;
    ensureStandaloneGatewayStarted?(timeoutMs?: number): Promise<boolean>;
    stopStandaloneGateway?(reason?: string): Promise<void>;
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
    prepareStandaloneLocalModelsRuntime?(): Promise<void>;
    status?(): { readonly phase: string; readonly message?: string };
  };
  readonly coreModules?: {
    setGatewayModeSuspended(suspended: boolean): Promise<void>;
    isGatewayModeSuspended?(): boolean;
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
  readonly setupWindow?: {
    openForStandaloneUpgrade(): void;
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
    getSnapshot(): Promise<GatewayModeResourceSnapshot>;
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
  #degradedFullRecoveryPending = false;
  #degradedDaemonModePendingFull = false;
  #serviceBaselineBytes: ReadonlyMap<string, number> | undefined;
  #spaSavedBaselineBytes = 0;
  #nextResourceSnapshotSeq = 0;
  #latestAppliedResourceSnapshotSeq = 0;
  #pendingGatewaySnapshot:
    | {
        readonly snapshot: GatewayModeResourceSnapshot;
        readonly seq: number;
      }
    | undefined;
  #transitionChain: Promise<unknown> = Promise.resolve();
  #transitionEpoch = 0;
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
    this.#transitionEpoch += 1;
    this.#ctx = ctx;
    this.#degradedFullRecoveryPending = false;
    this.#degradedDaemonModePendingFull = false;
    this.#serviceBaselineBytes = undefined;
    this.#spaSavedBaselineBytes = 0;
    if (this.#stopping) return;
    const currentConfig = ctx.config.get();
    const savedAppMode = currentConfig.appMode ?? "full";
    if (
      savedAppMode === "gateway" &&
      isStandaloneGatewayInstall(currentConfig)
    ) {
      const targets = this.#resolveTargets();
      const coldBootErrors: string[] = [];
      targets.windows?.showGatewayConsole({ respectBackground: true });
      try {
        await targets.coreModules?.setGatewayModeSuspended(true);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        coldBootErrors.push(`Core modules suspend failed: ${msg}`);
        ctx.log.warn("gateway_mode.standalone_cold_boot_modules_failed", {
          error: msg,
        });
      }
      if (targets.localServer?.prepareStandaloneLocalModelsRuntime) {
        await targets.localServer
          .prepareStandaloneLocalModelsRuntime()
          .catch(() => undefined);
      }
      if (targets.daemon?.ensureStandaloneGatewayStarted) {
        try {
          const started = await targets.daemon.ensureStandaloneGatewayStarted();
          if (!started) {
            coldBootErrors.push(
              "Standalone Local Computer Daemon did not reach ready state.",
            );
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          coldBootErrors.push(`Standalone daemon failed: ${msg}`);
          ctx.log.warn("gateway_mode.standalone_cold_boot_daemon_failed", {
            error: msg,
          });
        }
      }
      let gatewayAutoStartError: string | undefined;
      if (ctx.config.get().gatewayConsole?.autoStartGateway !== false) {
        gatewayAutoStartError = await this.#ensureGatewayRunning();
      }
      const coldBootError =
        coldBootErrors.length > 0 ? coldBootErrors.join("; ") : undefined;
      this.#pendingGatewaySnapshot = undefined;
      this.#transitionEpoch += 1;
      this.#setState({
        appMode: "gateway",
        installKind: "standalone",
        phase: "gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        serviceReconcileVerified: true,
        estimatedSavedBytes: 0,
        ...(coldBootError ? { lastError: coldBootError } : {}),
        ...(gatewayAutoStartError ? { gatewayAutoStartError } : {}),
        updatedAt: this.#now(),
      });
      return;
    }
    if (savedAppMode === "gateway") {
      const targets = this.#resolveTargets();
      const coldBootErrors: string[] = [];
      let servicesVerifiedStopped = true;
      try {
        this.#releaseRecoveryHold =
          await targets.localServer?.suspendRecovery("gateway_mode");
      } catch (error) {
        servicesVerifiedStopped = false;
        const msg = error instanceof Error ? error.message : String(error);
        coldBootErrors.push(`Recovery hold failed: ${msg}`);
        ctx.log.warn("gateway_mode.cold_boot_recovery_hold_failed", {
          error: msg,
        });
      }
      targets.windows?.showGatewayConsole({ respectBackground: true });
      try {
        await targets.coreModules?.setGatewayModeSuspended(true);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        coldBootErrors.push(`Core modules suspend failed: ${msg}`);
        ctx.log.warn("gateway_mode.cold_boot_modules_suspend_failed", {
          error: msg,
        });
      }
      if (targets.localServer?.reconcileGatewayModeStrayServices) {
        try {
          await targets.localServer.reconcileGatewayModeStrayServices();
        } catch (error) {
          servicesVerifiedStopped = false;
          const msg = error instanceof Error ? error.message : String(error);
          coldBootErrors.push(`Service reconciliation failed: ${msg}`);
          ctx.log.warn("gateway_mode.cold_boot_reconcile_failed", {
            error: msg,
          });
        }
      }
      if (targets.daemon) {
        try {
          const modeRes = await this.#setDaemonModeWithReadback(
            targets,
            "gateway_only",
          );
          if (!modeRes.ok) {
            const msg =
              modeRes.error ??
              "Failed to switch Local Computer Daemon to gateway_only mode.";
            coldBootErrors.push(`Daemon mode failed: ${msg}`);
            ctx.log.warn("gateway_mode.cold_boot_daemon_mode_failed", {
              error: msg,
              ...(modeRes.actualMode
                ? { actual_mode: modeRes.actualMode }
                : {}),
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          coldBootErrors.push(`Daemon mode failed: ${msg}`);
          ctx.log.warn("gateway_mode.cold_boot_daemon_mode_failed", {
            error: msg,
          });
        }
      }

      let gatewayAutoStartError: string | undefined;
      if (ctx.config.get().gatewayConsole?.autoStartGateway !== false) {
        gatewayAutoStartError = await this.#ensureGatewayRunning();
      }
      let stoppedServices: string[] = servicesVerifiedStopped
        ? [...GATEWAY_STOPPED_SERVICES]
        : [];
      let estimatedSavedBytes = servicesVerifiedStopped
        ? DEFAULT_ESTIMATED_SAVED_BYTES
        : 0;
      let coldBootCandidate:
        | {
            readonly snapshot: GatewayModeResourceSnapshot;
            readonly seq: number;
          }
        | undefined;
      if (servicesVerifiedStopped && this.#options.resourceManager) {
        const coldBootSeq = this.beginResourceSnapshotSync();
        const snap = await this.#probeResourceSnapshot();
        const hasManagedServiceRows = Boolean(
          snap?.coreServices?.some((svc) =>
            (GATEWAY_STOPPED_SERVICES as readonly string[]).includes(svc.id),
          ),
        );
        // Only promote the cold-boot probe as an applied snapshot when it
        // actually succeeded with managed service rows; timed-out or failed
        // probes MUST NEVER advance latestAppliedResourceSnapshotSeq.
        if (snap && hasManagedServiceRows) {
          coldBootCandidate = { snapshot: snap, seq: coldBootSeq };
        }
      }
      const pendingSnapshot = this.#takePendingGatewaySnapshot();
      let winningCandidate = coldBootCandidate;
      if (
        pendingSnapshot &&
        (!winningCandidate || pendingSnapshot.seq > winningCandidate.seq)
      ) {
        winningCandidate = pendingSnapshot;
      }
      if (servicesVerifiedStopped && winningCandidate) {
        stoppedServices = this.#extractVerifiedStoppedServices(
          winningCandidate.snapshot.coreServices,
        );
        estimatedSavedBytes =
          this.#computeSavingsForStoppedServices(stoppedServices);
        this.#latestAppliedResourceSnapshotSeq = Math.max(
          this.#latestAppliedResourceSnapshotSeq,
          winningCandidate.seq,
        );
      }
      const coldBootError =
        coldBootErrors.length > 0 ? coldBootErrors.join("; ") : undefined;
      const appliedSeq = this.#latestAppliedResourceSnapshotSeq;
      this.#setState({
        appMode: "gateway",
        installKind: "managed",
        phase: "gateway",
        stoppedServicesCount: stoppedServices.length,
        stoppedServices,
        serviceReconcileVerified: servicesVerifiedStopped,
        ...(appliedSeq > 0 ? { resourceSnapshotSeq: appliedSeq } : {}),
        estimatedSavedBytes,
        ...(coldBootError ? { lastError: coldBootError } : {}),
        ...(gatewayAutoStartError ? { gatewayAutoStartError } : {}),
        updatedAt: this.#now(),
      });
      return;
    }

    this.#pendingGatewaySnapshot = undefined;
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
    this.#transitionEpoch += 1;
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

  /**
   * Allocates a monotonic sequence number before starting an async resource
   * snapshot fetch so out-of-order stale responses can never overwrite newer
   * controller state.
   */
  beginResourceSnapshotSync(): number {
    this.#nextResourceSnapshotSeq += 1;
    return this.#nextResourceSnapshotSeq;
  }

  /**
   * Reconciles cached Gateway Mode stopped-service counts and estimated saved
   * bytes strictly against a live resource snapshot. Services reported as
   * `unknown`, `running`, missing, or carrying an `inspectionError` are never
   * counted as stopped or credited toward estimated savings.
   */
  syncResourceSnapshot(
    snapshot: GatewayModeResourceSnapshot | undefined,
    seq?: number,
  ): DesktopGatewayModeState {
    if (!snapshot) return this.#state;
    const effectiveSeq =
      typeof seq === "number" && Number.isFinite(seq)
        ? seq
        : this.beginResourceSnapshotSync();
    if (effectiveSeq <= this.#latestAppliedResourceSnapshotSeq) {
      return this.#state;
    }
    if (this.#state.phase !== "gateway") {
      if (
        !this.#pendingGatewaySnapshot ||
        effectiveSeq > this.#pendingGatewaySnapshot.seq
      ) {
        this.#pendingGatewaySnapshot = { snapshot, seq: effectiveSeq };
      }
      return this.#state;
    }
    this.#latestAppliedResourceSnapshotSeq = effectiveSeq;
    if (this.#state.installKind === "standalone") {
      if (this.#state.resourceSnapshotSeq !== effectiveSeq) {
        this.#setState({
          ...this.#state,
          stoppedServicesCount: 0,
          stoppedServices: [],
          estimatedSavedBytes: 0,
          resourceSnapshotSeq: effectiveSeq,
          updatedAt: this.#now(),
        });
      }
      return this.#state;
    }
    if (this.#state.serviceReconcileVerified === false) {
      if (
        this.#state.stoppedServicesCount !== 0 ||
        this.#state.stoppedServices.length !== 0 ||
        this.#state.estimatedSavedBytes !== 0 ||
        this.#state.resourceSnapshotSeq !== effectiveSeq
      ) {
        this.#setState({
          ...this.#state,
          stoppedServicesCount: 0,
          stoppedServices: [],
          resourceSnapshotSeq: effectiveSeq,
          estimatedSavedBytes: 0,
          updatedAt: this.#now(),
        });
      }
      return this.#state;
    }
    const stoppedServices = this.#extractVerifiedStoppedServices(
      snapshot.coreServices,
    );
    const estimatedSavedBytes =
      this.#computeSavingsForStoppedServices(stoppedServices);
    const sameList =
      stoppedServices.length === this.#state.stoppedServices.length &&
      stoppedServices.every(
        (id, idx) => this.#state.stoppedServices[idx] === id,
      );
    if (
      !sameList ||
      this.#state.stoppedServicesCount !== stoppedServices.length ||
      this.#state.estimatedSavedBytes !== estimatedSavedBytes ||
      this.#state.resourceSnapshotSeq !== effectiveSeq
    ) {
      this.#setState({
        ...this.#state,
        stoppedServicesCount: stoppedServices.length,
        stoppedServices,
        resourceSnapshotSeq: effectiveSeq,
        estimatedSavedBytes,
        updatedAt: this.#now(),
      });
    }
    return this.#state;
  }

  async refreshResourceState(): Promise<DesktopGatewayModeState> {
    if (this.#state.phase !== "gateway" || !this.#options.resourceManager) {
      return this.#state;
    }
    const seq = this.beginResourceSnapshotSync();
    const snap = await this.#probeResourceSnapshot();
    if (!snap) {
      // Never clear valid stats or advance latestAppliedResourceSnapshotSeq
      // when a direct resource probe times out or fails.
      return this.#state;
    }
    return this.syncResourceSnapshot(snap, seq);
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

  /**
   * Cold-installs zero-database Standalone Local Model Gateway mode from the
   * first-run Setup screen without initializing PostgreSQL, TeamHub, or a
   * local account. Serialized through `#transitionChain` with full rollback if
   * the standalone daemon fails to launch.
   */
  enterStandaloneGateway(): Promise<DesktopGatewayModeResult> {
    if (this.#stopping) {
      return Promise.resolve({
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is stopping.",
        state: this.#state,
      });
    }
    const run = this.#transitionChain.then(() =>
      this.#enterStandaloneGatewaySerialized(),
    );
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Opens the standard Setup wizard from Standalone Gateway mode so the user
   * can initialize full LingerX while preserving downloaded local models,
   * gateway port, and 0600 API key. Closing/cancelling Setup leaves standalone
   * config untouched and returns cleanly to Gateway Console.
   */
  upgradeStandaloneToFull(): Promise<DesktopGatewayModeResult> {
    if (this.#stopping) {
      return Promise.resolve({
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is stopping.",
        state: this.#state,
      });
    }
    const run = this.#transitionChain.then(() =>
      this.#upgradeStandaloneToFullSerialized(),
    );
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Finalizes a Standalone -> Full LingerX upgrade once Setup has completed
   * full installation and enrollment: stops any standalone daemon, verifies
   * local server readiness and enrollment stability, restores desktop core
   * modules, swaps the Gateway Console view to full LingerX, and commits
   * `appMode: "full"` + `standaloneGatewaySetup: false` atomically on success.
   */
  completeStandaloneUpgrade(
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
    const run = this.#transitionChain.then(() =>
      this.#completeStandaloneUpgradeSerialized(options),
    );
    this.#transitionChain = run.catch(() => undefined);
    return run;
  }

  async #readActualDaemonMode(targets: GatewayModeTargets): Promise<{
    readonly mode?: "full" | "gateway_only";
    readonly error?: string;
  }> {
    try {
      let mode: "full" | "gateway_only" | undefined;
      if (typeof targets.daemon?.getDaemonMode === "function") {
        mode = await targets.daemon.getDaemonMode();
      } else if (typeof this.#options.getDaemonMode === "function") {
        mode = await this.#options.getDaemonMode();
      } else if (
        typeof this.#options.unifiedGateway?.getDaemonMode === "function"
      ) {
        mode = await this.#options.unifiedGateway.getDaemonMode();
      } else {
        return {};
      }
      return mode === "full" || mode === "gateway_only" ? { mode } : {};
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#ctx?.log.warn("gateway_mode.daemon_mode_readback_failed", {
        error: message,
      });
      return { error: message };
    }
  }

  async #setDaemonModeWithReadback(
    targets: GatewayModeTargets,
    desired: "full" | "gateway_only",
  ): Promise<{
    readonly ok: boolean;
    readonly actualMode?: "full" | "gateway_only";
    readonly notSent?: boolean;
    readonly rejected?: boolean;
    readonly error?: string;
  }> {
    if (!targets.daemon) return { ok: true, actualMode: desired };
    const res = await targets.daemon.setDaemonMode(desired);
    if (res.ok) return { ok: true, actualMode: desired };
    // Never mask a command that was never transmitted (no active daemon child
    // or failed bridge write) by reading back an external control socket.
    if (
      res.errorCode === "DAEMON_NOT_RUNNING" ||
      res.errorCode === "NOT_SENT"
    ) {
      return {
        ok: false,
        notSent: true,
        error:
          res.error ??
          `Local Computer Daemon is not running; could not switch to ${desired} mode.`,
      };
    }
    if (res.errorCode === "REJECTED") {
      const reportedMode =
        res.mode === "full" || res.mode === "gateway_only"
          ? res.mode
          : undefined;
      return {
        ok: false,
        rejected: true,
        ...(reportedMode ? { actualMode: reportedMode } : {}),
        error:
          res.error ??
          `Local Computer Daemon rejected switching to ${desired} mode.`,
      };
    }
    // ACK may have been lost over the bridge even though the daemon applied the
    // transition; read back the authoritative daemon mode before deciding
    // whether to proceed or compensate.
    const readback = await this.#readActualDaemonMode(targets);
    if (readback.mode === desired) {
      this.#ctx?.log.warn("gateway_mode.daemon_mode_ack_recovered", {
        desired,
        error: res.error,
      });
      return { ok: true, actualMode: readback.mode };
    }
    const baseError =
      res.error ?? `Failed to switch Local Computer Daemon to ${desired} mode.`;
    return {
      ok: false,
      ...(readback.mode ? { actualMode: readback.mode } : {}),
      error: readback.error
        ? `${baseError} (Readback failed: ${readback.error})`
        : baseError,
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
    let attemptedModulesSuspend = false;
    let attemptedDaemonSlim = false;
    let daemonSlimmed = false;
    let daemonConfirmedFull = false;
    let recoveryHeld = false;
    let attemptedStopServices = false;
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
      if (targets.coreModules) {
        attemptedModulesSuspend = true;
        await targets.coreModules.setGatewayModeSuspended(true);
      }
      targets.pinnedCards?.closeAll?.();
      await targets.piPrewarmer?.stop?.();

      this.#updateTransition("entering_gateway", "slimming_daemon", baseline);
      if (targets.daemon) {
        attemptedDaemonSlim = true;
        const modeRes = await this.#setDaemonModeWithReadback(
          targets,
          "gateway_only",
        );
        if (!modeRes.ok) {
          if (modeRes.notSent || modeRes.rejected) {
            // Command was either never sent or explicitly rejected by daemon:
            // daemon did not transition, so rollback must never probe or revert.
            attemptedDaemonSlim = false;
          } else {
            daemonConfirmedFull = modeRes.actualMode === "full";
          }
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
        attemptedStopServices = true;
        await targets.localServer.stopLocalServicesForGatewayMode();
        servicesStopped = true;
      }

      // Persist appMode = "gateway" ONLY after stop-services & daemon slim-mode
      // have both converged cleanly.
      ctx.config.update({ appMode: "gateway" });
      configCommitted = true;
      this.#transitionEpoch += 1;
      this.#degradedFullRecoveryPending = false;
      this.#degradedDaemonModePendingFull = false;
      this.#serviceBaselineBytes = baseline.perServiceBytes;
      this.#spaSavedBaselineBytes = baseline.spaSavedBytes;
      this.#pendingGatewaySnapshot = undefined;
      this.#latestAppliedResourceSnapshotSeq = this.beginResourceSnapshotSync();

      this.#setState({
        appMode: "gateway",
        installKind: "managed",
        phase: "gateway",
        stoppedServicesCount: GATEWAY_STOPPED_SERVICES.length,
        stoppedServices: [...GATEWAY_STOPPED_SERVICES],
        serviceReconcileVerified: true,
        resourceSnapshotSeq: this.#latestAppliedResourceSnapshotSeq,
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

      // Strict reverse-order compensation for every attempted step so LingerX
      // never strands the user or diverges config.json from live runtime state.
      const compensationErrors: string[] = [];
      let confirmedDaemonMode: "full" | "gateway_only" | undefined;

      if (attemptedDaemonSlim && !daemonConfirmedFull && targets.daemon) {
        const preRollback = daemonSlimmed
          ? { mode: "gateway_only" as const }
          : await this.#readActualDaemonMode(targets);
        if (preRollback.mode === "full") {
          confirmedDaemonMode = "full";
        } else {
          try {
            const restoreRes = await this.#setDaemonModeWithReadback(
              targets,
              "full",
            );
            // Preserve previously confirmed live daemon mode ("gateway_only")
            // when rollback was NOT_SENT or explicitly REJECTED so we never
            // strand a confirmed gateway_only daemon behind a full UI/config.
            confirmedDaemonMode =
              restoreRes.actualMode ??
              (restoreRes.notSent || restoreRes.rejected
                ? preRollback.mode
                : undefined);
            if (!restoreRes.ok) {
              compensationErrors.push(
                restoreRes.error ??
                  "Failed to restore Local Computer Daemon to full mode.",
              );
            }
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to restore Local Computer Daemon to full mode: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
      }

      const daemonRollbackUnconfirmed =
        attemptedDaemonSlim &&
        !daemonConfirmedFull &&
        Boolean(targets.daemon) &&
        confirmedDaemonMode !== "full";
      const daemonStuckInGatewayOnly = confirmedDaemonMode === "gateway_only";

      if (!daemonStuckInGatewayOnly) {
        if (recoveryHeld) {
          this.#releaseRecoveryHold?.();
          this.#releaseRecoveryHold = undefined;
        }
        if (attemptedStopServices && targets.localServer) {
          try {
            const resumed =
              await targets.localServer.resumeLocalServicesFromGatewayMode();
            if (!resumed) {
              compensationErrors.push(
                "Local backend services did not resume during rollback.",
              );
            }
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to resume local backend services: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
        if (attemptedModulesSuspend && targets.coreModules) {
          try {
            await targets.coreModules.setGatewayModeSuspended(false);
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to restore desktop core modules: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
        if (configCommitted) {
          try {
            ctx.config.update({ appMode: "full" });
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to revert appMode config to full: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
        if (windowSwitched) {
          targets.windows?.exitGatewayConsole();
        }
      } else {
        // Daemon was explicitly confirmed still in gateway_only after failed
        // rollback: keep recovery hold, modules suspended, Gateway Console
        // visible with the error banner, and config aligned with gateway_only.
        try {
          if (ctx.config.get().appMode !== "gateway") {
            ctx.config.update({ appMode: "gateway" });
          }
        } catch (rollbackErr) {
          compensationErrors.push(
            `Failed to align appMode config with gateway_only daemon: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
          );
        }
      }

      const finalMessage =
        compensationErrors.length > 0
          ? `${message} (Rollback incomplete: ${compensationErrors.join("; ")})`
          : message;
      if (compensationErrors.length > 0) {
        ctx.log.error("gateway_mode.enter_rollback_incomplete", {
          error: finalMessage,
          ...(confirmedDaemonMode
            ? { actual_daemon_mode: confirmedDaemonMode }
            : {}),
        });
      }

      if (daemonStuckInGatewayOnly) {
        this.#degradedDaemonModePendingFull = true;
        this.#serviceBaselineBytes = baseline.perServiceBytes;
        this.#spaSavedBaselineBytes = baseline.spaSavedBytes;
        this.#pendingGatewaySnapshot = undefined;
        this.#latestAppliedResourceSnapshotSeq =
          this.beginResourceSnapshotSync();
        this.#setState({
          appMode: "gateway",
          phase: "gateway",
          stoppedServicesCount: servicesStopped
            ? GATEWAY_STOPPED_SERVICES.length
            : 0,
          stoppedServices: servicesStopped ? [...GATEWAY_STOPPED_SERVICES] : [],
          serviceReconcileVerified: servicesStopped,
          resourceSnapshotSeq: this.#latestAppliedResourceSnapshotSeq,
          estimatedSavedBytes: servicesStopped ? baseline.savedBytes : 0,
          lastError: finalMessage,
          updatedAt: this.#now(),
        });
      } else {
        if (confirmedDaemonMode === "full") {
          this.#degradedDaemonModePendingFull = false;
        } else if (daemonRollbackUnconfirmed) {
          this.#degradedDaemonModePendingFull = true;
        }
        this.#pendingGatewaySnapshot = undefined;
        this.#setState({
          appMode: "full",
          phase: "full",
          stoppedServicesCount: 0,
          stoppedServices: [],
          estimatedSavedBytes: 0,
          lastError: finalMessage,
          updatedAt: this.#now(),
        });
      }
      return {
        ok: false,
        code: "TRANSITION_FAILED",
        message: finalMessage,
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
    if (this.#state.installKind === "standalone") {
      const currentConfig = ctx.config.get();
      if (
        isStandaloneGatewayInstall(currentConfig) ||
        !hasEnrolledComputerId(currentConfig)
      ) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          message:
            "Initialize full LingerX before switching out of standalone gateway mode.",
          state: this.#state,
        };
      }
      return this.#completeStandaloneUpgradeSerialized(options);
    }
    const modulesStillSuspended = Boolean(
      targets.coreModules?.isGatewayModeSuspended?.(),
    );
    if (
      this.#state.phase === "full" &&
      !this.#degradedFullRecoveryPending &&
      !this.#degradedDaemonModePendingFull &&
      !modulesStillSuspended
    ) {
      if (options?.preferredInterfaceMode) {
        targets.windows?.exitGatewayConsole({
          preferredInterfaceMode: options.preferredInterfaceMode,
        });
      }
      return { ok: true, state: this.#state };
    }
    if (this.#state.phase === "full") {
      return this.#completeDegradedFullExit(ctx, targets, options);
    }

    const previousState = this.#state;
    let recoveryReleased = false;
    let attemptedResumeServices = false;
    let servicesResumed = false;
    let attemptedDaemonResume = false;
    let daemonResumed = false;
    let daemonConfirmedGatewayOnly = false;
    let attemptedModulesRestore = false;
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
        attemptedResumeServices = true;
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
        attemptedDaemonResume = true;
        const modeRes = await this.#setDaemonModeWithReadback(targets, "full");
        if (!modeRes.ok) {
          if (modeRes.notSent || modeRes.rejected) {
            // Command was either never sent or explicitly rejected by daemon:
            // daemon did not transition, so rollback must never probe or revert.
            attemptedDaemonResume = false;
          } else {
            daemonConfirmedGatewayOnly = modeRes.actualMode === "gateway_only";
          }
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
      if (targets.coreModules) {
        attemptedModulesRestore = true;
        await targets.coreModules.setGatewayModeSuspended(false);
      }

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
      ctx.config.update({
        appMode: "full",
        ...(ctx.config.get().standaloneGatewaySetup
          ? { standaloneGatewaySetup: false }
          : {}),
      });
      configCommitted = true;
      this.#transitionEpoch += 1;
      this.#degradedFullRecoveryPending = false;
      this.#degradedDaemonModePendingFull = false;
      this.#serviceBaselineBytes = undefined;
      this.#spaSavedBaselineBytes = 0;
      this.#pendingGatewaySnapshot = undefined;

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

      // Strict reverse-order compensation back to Gateway Mode unless the
      // daemon is explicitly confirmed stuck in "full" while services are running.
      const compensationErrors: string[] = [];
      let confirmedDaemonMode: "full" | "gateway_only" | undefined;
      let servicesReStopped = false;

      if (
        attemptedDaemonResume &&
        !daemonConfirmedGatewayOnly &&
        targets.daemon
      ) {
        const preRollback = daemonResumed
          ? { mode: "full" as const }
          : await this.#readActualDaemonMode(targets);
        if (preRollback.mode === "gateway_only") {
          confirmedDaemonMode = "gateway_only";
        } else {
          try {
            const restoreRes = await this.#setDaemonModeWithReadback(
              targets,
              "gateway_only",
            );
            // Preserve previously confirmed live daemon mode ("full") when
            // rollback was NOT_SENT or explicitly REJECTED so we never lose
            // track of a confirmed full daemon and split-brain running services!
            confirmedDaemonMode =
              restoreRes.actualMode ??
              (restoreRes.notSent || restoreRes.rejected
                ? preRollback.mode
                : undefined);
            if (!restoreRes.ok) {
              compensationErrors.push(
                restoreRes.error ??
                  "Failed to restore Local Computer Daemon to gateway_only mode.",
              );
            }
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to restore Local Computer Daemon to gateway_only mode: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
      }

      const daemonConfirmedStuckInFull =
        confirmedDaemonMode === "full" &&
        (!targets.localServer || servicesResumed);

      if (daemonConfirmedStuckInFull) {
        // Daemon is explicitly confirmed running in "full" AND local backend
        // services are already running: DO NOT re-stop services or re-acquire
        // recovery hold (which would split daemon=full from stopped services).
        // Converge window and persisted config to "full" while surfacing the
        // explicit degraded/incomplete-rollback error.
        if (!windowRestored) {
          try {
            targets.windows?.exitGatewayConsole(
              options?.preferredInterfaceMode
                ? { preferredInterfaceMode: options.preferredInterfaceMode }
                : undefined,
            );
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to open full workspace window: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
        try {
          if (ctx.config.get().appMode !== "full") {
            ctx.config.update({ appMode: "full" });
          }
        } catch (rollbackErr) {
          compensationErrors.push(
            `Failed to align appMode config with full daemon: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
          );
        }
      } else {
        if (attemptedModulesRestore && targets.coreModules) {
          try {
            await targets.coreModules.setGatewayModeSuspended(true);
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to re-suspend desktop core modules: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
        if (targets.localServer && !this.#releaseRecoveryHold) {
          if (attemptedResumeServices || recoveryReleased) {
            try {
              this.#releaseRecoveryHold =
                await targets.localServer.suspendRecovery("gateway_mode");
            } catch (rollbackErr) {
              compensationErrors.push(
                `Failed to re-acquire recovery hold: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
              );
            }
          }
        }
        if (attemptedResumeServices && targets.localServer) {
          try {
            await targets.localServer.stopLocalServicesForGatewayMode();
            servicesReStopped = true;
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to re-stop local backend services: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
        if (configCommitted) {
          try {
            ctx.config.update({ appMode: "gateway" });
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to revert appMode config to gateway: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
            );
          }
        }
        if (windowRestored) {
          targets.windows?.showGatewayConsole();
        }
      }

      const finalMessage =
        compensationErrors.length > 0
          ? `${message} (Rollback incomplete: ${compensationErrors.join("; ")})`
          : message;
      if (compensationErrors.length > 0) {
        ctx.log.error("gateway_mode.exit_rollback_incomplete", {
          error: finalMessage,
          ...(confirmedDaemonMode
            ? { actual_daemon_mode: confirmedDaemonMode }
            : {}),
        });
      }

      if (daemonConfirmedStuckInFull) {
        this.#degradedFullRecoveryPending = true;
        this.#degradedDaemonModePendingFull = false;
        this.#serviceBaselineBytes = undefined;
        this.#spaSavedBaselineBytes = 0;
        this.#pendingGatewaySnapshot = undefined;
        this.#setState({
          appMode: "full",
          phase: "full",
          stoppedServicesCount: 0,
          stoppedServices: [],
          serviceReconcileVerified: true,
          estimatedSavedBytes: 0,
          lastError: finalMessage,
          updatedAt: this.#now(),
        });
      } else {
        const servicesVerifiedStopped =
          !attemptedResumeServices || servicesReStopped;
        this.#setState({
          ...previousState,
          appMode: "gateway",
          phase: "gateway",
          step: undefined,
          stoppedServicesCount: servicesVerifiedStopped
            ? previousState.stoppedServicesCount
            : 0,
          stoppedServices: servicesVerifiedStopped
            ? previousState.stoppedServices
            : [],
          serviceReconcileVerified: servicesVerifiedStopped,
          estimatedSavedBytes: servicesVerifiedStopped
            ? previousState.estimatedSavedBytes
            : 0,
          lastError: finalMessage,
          updatedAt: this.#now(),
        });
      }
      return {
        ok: false,
        code: "TRANSITION_FAILED",
        message: finalMessage,
        state: this.#state,
      };
    }
  }

  async #completeDegradedFullExit(
    ctx: ModuleContext,
    targets: GatewayModeTargets,
    options?: DesktopGatewayModeExitOptions,
  ): Promise<DesktopGatewayModeResult> {
    try {
      if (this.#degradedDaemonModePendingFull && targets.daemon) {
        this.#setState({
          ...this.#state,
          phase: "exiting_gateway",
          step: "resuming_daemon",
          lastError: undefined,
          updatedAt: this.#now(),
        });
        const modeRes = await this.#setDaemonModeWithReadback(targets, "full");
        if (!modeRes.ok) {
          throw new Error(
            modeRes.error ??
              "Failed to resume Local Computer Daemon into full mode.",
          );
        }
        this.#degradedDaemonModePendingFull = false;
      }
      this.#setState({
        ...this.#state,
        phase: "exiting_gateway",
        step: "restoring_modules",
        lastError: undefined,
        updatedAt: this.#now(),
      });
      if (targets.coreModules) {
        await targets.coreModules.setGatewayModeSuspended(false);
      }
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
      const curAfterDegraded = ctx.config.get();
      if (
        curAfterDegraded.appMode !== "full" ||
        curAfterDegraded.standaloneGatewaySetup
      ) {
        ctx.config.update({
          appMode: "full",
          ...(curAfterDegraded.standaloneGatewaySetup
            ? { standaloneGatewaySetup: false }
            : {}),
        });
      }
      this.#transitionEpoch += 1;
      this.#degradedFullRecoveryPending = false;
      this.#degradedDaemonModePendingFull = false;
      this.#serviceBaselineBytes = undefined;
      this.#spaSavedBaselineBytes = 0;
      this.#pendingGatewaySnapshot = undefined;
      this.#setState({
        appMode: "full",
        phase: "full",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: this.#now(),
      });
      ctx.log.info("gateway_mode.degraded_exit_recovered", {
        ...(options?.preferredInterfaceMode
          ? { preferred_interface_mode: options.preferredInterfaceMode }
          : {}),
      });
      return { ok: true, state: this.#state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log.error("gateway_mode.degraded_exit_retry_failed", {
        error: message,
      });
      this.#degradedFullRecoveryPending =
        this.#degradedFullRecoveryPending ||
        Boolean(targets.coreModules?.isGatewayModeSuspended?.());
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

  async #enterStandaloneGatewaySerialized(): Promise<DesktopGatewayModeResult> {
    const ctx = this.#ctx;
    if (!ctx || this.#stopping) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Gateway Mode controller is not initialized.",
        state: this.#state,
      };
    }
    const current = ctx.config.get();
    if (current.computerId || current.localServer === true) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message:
          "Standalone gateway setup is only available on an uninitialized machine.",
        state: this.#state,
      };
    }
    if (
      this.#state.phase === "gateway" &&
      this.#state.installKind === "standalone"
    ) {
      this.#resolveTargets().windows?.showGatewayConsole();
      return { ok: true, state: this.#state };
    }

    const targets = this.#resolveTargets();
    const prevAppMode = current.appMode;
    const prevStandalone = current.standaloneGatewaySetup;
    let configCommitted = false;
    let daemonStartAttempted = false;
    let modulesSuspended = false;

    try {
      this.#setState({
        appMode: "gateway",
        installKind: "standalone",
        phase: "entering_gateway",
        step: "starting_gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: this.#now(),
      });

      ctx.config.update({
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      configCommitted = true;

      if (targets.localServer?.prepareStandaloneLocalModelsRuntime) {
        await targets.localServer
          .prepareStandaloneLocalModelsRuntime()
          .catch(() => undefined);
      }

      if (targets.daemon?.ensureStandaloneGatewayStarted) {
        daemonStartAttempted = true;
        const started = await targets.daemon.ensureStandaloneGatewayStarted();
        if (!started) {
          throw new Error(
            "Local Computer Daemon did not become ready in standalone gateway mode.",
          );
        }
      }

      if (targets.coreModules) {
        await targets.coreModules.setGatewayModeSuspended(true);
        modulesSuspended = true;
      }
      targets.pinnedCards?.closeAll?.();
      await targets.piPrewarmer?.stop?.();

      targets.windows?.showGatewayConsole();

      let gatewayAutoStartError: string | undefined;
      if (ctx.config.get().gatewayConsole?.autoStartGateway !== false) {
        gatewayAutoStartError = await this.#ensureGatewayRunning();
      }

      this.#pendingGatewaySnapshot = undefined;
      this.#transitionEpoch += 1;
      this.#setState({
        appMode: "gateway",
        installKind: "standalone",
        phase: "gateway",
        stoppedServicesCount: 0,
        stoppedServices: [],
        serviceReconcileVerified: true,
        estimatedSavedBytes: 0,
        ...(gatewayAutoStartError ? { gatewayAutoStartError } : {}),
        updatedAt: this.#now(),
      });
      ctx.log.info("gateway_mode.standalone_entered", {
        ...(gatewayAutoStartError
          ? { gateway_autostart_error: gatewayAutoStartError }
          : {}),
      });
      return { ok: true, state: this.#state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log.error("gateway_mode.standalone_enter_failed", { error: message });
      if (modulesSuspended && targets.coreModules) {
        await targets.coreModules
          .setGatewayModeSuspended(false)
          .catch(() => undefined);
      }
      if (configCommitted) {
        try {
          ctx.config.update({
            appMode: prevAppMode,
            standaloneGatewaySetup: prevStandalone,
          });
        } catch {
          // Best-effort rollback of standalone flags.
        }
      }
      if (daemonStartAttempted && targets.daemon?.stopStandaloneGateway) {
        await targets.daemon
          .stopStandaloneGateway("standalone_enter_rollback")
          .catch(() => undefined);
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

  async #upgradeStandaloneToFullSerialized(): Promise<DesktopGatewayModeResult> {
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
    const currentConfig = ctx.config.get();
    if (!isStandaloneGatewayInstall(currentConfig)) {
      if (this.#state.installKind === "standalone") {
        if (hasEnrolledComputerId(currentConfig)) {
          return this.#completeStandaloneUpgradeSerialized();
        }
      } else {
        return this.#exitSerialized();
      }
    }
    if (!targets.setupWindow) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        message: "Setup window is unavailable for full LingerX initialization.",
        state: this.#state,
      };
    }
    targets.setupWindow.openForStandaloneUpgrade();
    ctx.log.info("gateway_mode.standalone_upgrade_opened");
    return { ok: true, state: this.#state };
  }

  async #completeStandaloneUpgradeSerialized(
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
    const prevConfig = ctx.config.get();
    const prevState = this.#state;

    // Fail closed if full enrollment has not completed yet so we never switch
    // to full/managed mode or clear standaloneGatewaySetup without an enrolled computerId.
    if (!hasEnrolledComputerId(prevConfig)) {
      ctx.log.warn("gateway_mode.standalone_upgrade_rejected_unenrolled", {
        has_local_server: prevConfig.localServer === true,
        standalone_gateway_setup: prevConfig.standaloneGatewaySetup === true,
      });
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message:
          "Complete full LingerX enrollment before finishing standalone gateway upgrade.",
        state: this.#state,
      };
    }

    const wasModulesSuspended =
      targets.coreModules?.isGatewayModeSuspended?.() ?? true;
    const isStandaloneActive =
      prevState.installKind === "standalone" ||
      prevConfig.standaloneGatewaySetup === true;

    if (!isStandaloneActive) {
      if (
        prevState.phase === "full" &&
        prevConfig.appMode === "full" &&
        !wasModulesSuspended
      ) {
        if (options?.preferredInterfaceMode) {
          targets.windows?.exitGatewayConsole({
            preferredInterfaceMode: options.preferredInterfaceMode,
          });
        }
        return { ok: true, state: this.#state };
      }
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Standalone gateway upgrade is not active.",
        state: this.#state,
      };
    }

    const expectedComputerId = prevConfig.computerId!.trim();
    const expectedServerUrl = prevConfig.serverUrl;
    const expectedLocalServer = prevConfig.localServer;
    const expectedAppMode = prevConfig.appMode;
    const expectedStandaloneSetup = prevConfig.standaloneGatewaySetup;
    const expectedEpoch = this.#transitionEpoch;
    const isRemoteServer = isExplicitRemoteServerConfig(prevConfig);

    let concurrentIdentityMutation = false;
    const offComputerChanged = ctx.bus.on("computer.changed", (nextId) => {
      if (!nextId || nextId.trim() !== expectedComputerId) {
        concurrentIdentityMutation = true;
      }
    });
    const offServerChanged = ctx.bus.on("server.changed", () => {
      concurrentIdentityMutation = true;
    });
    const offLocalReset = ctx.bus.on("local-server.reset", () => {
      concurrentIdentityMutation = true;
    });

    let attemptedModulesRestore = false;
    let exitedConsole = false;
    let configCommitted = false;

    const rollbackPartialUpgrade = async (): Promise<string[]> => {
      const compensationErrors: string[] = [];
      if (configCommitted) {
        try {
          ctx.config.update({
            standaloneGatewaySetup: prevConfig.standaloneGatewaySetup,
            appMode: prevConfig.appMode,
          });
        } catch (rollbackErr) {
          compensationErrors.push(
            `Failed to revert standalone config flags: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
          );
        }
      }
      if (exitedConsole) {
        try {
          targets.windows?.showGatewayConsole();
        } catch (rollbackErr) {
          compensationErrors.push(
            `Failed to restore Gateway Console window: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
          );
        }
      }
      if (attemptedModulesRestore && targets.coreModules) {
        try {
          await targets.coreModules.setGatewayModeSuspended(true);
        } catch (rollbackErr) {
          compensationErrors.push(
            `Failed to re-suspend desktop core modules: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
          );
        }
      }
      return compensationErrors;
    };

    const verifyUnchangedAfterAwait = async (
      stage: string,
    ): Promise<DesktopGatewayModeResult | undefined> => {
      if (this.#stopping || !this.#ctx) {
        await rollbackPartialUpgrade();
        return {
          ok: false,
          code: "UNAVAILABLE",
          message: "Gateway Mode controller is stopping.",
          state: this.#state,
        };
      }
      const cur = ctx.config.get();
      const enrollmentCleared = !hasEnrolledComputerId(cur);
      const enrollmentDrifted =
        concurrentIdentityMutation ||
        cur.computerId?.trim() !== expectedComputerId ||
        cur.serverUrl !== expectedServerUrl ||
        cur.localServer !== expectedLocalServer;
      const modeDrifted =
        this.#transitionEpoch !== expectedEpoch ||
        this.#state.phase !== prevState.phase ||
        this.#state.installKind !== prevState.installKind ||
        this.#state.appMode !== prevState.appMode ||
        cur.appMode !== expectedAppMode ||
        cur.standaloneGatewaySetup !== expectedStandaloneSetup;

      if (!enrollmentCleared && !enrollmentDrifted && !modeDrifted) {
        return undefined;
      }

      await rollbackPartialUpgrade();
      if (enrollmentCleared) {
        ctx.log.warn(
          "gateway_mode.standalone_upgrade_aborted_enrollment_cleared",
          { stage },
        );
        return {
          ok: false,
          code: "INVALID_REQUEST",
          message:
            "Enrollment was cleared before standalone gateway upgrade completed.",
          state: this.#state,
        };
      }
      ctx.log.warn("gateway_mode.standalone_upgrade_aborted_state_mutated", {
        stage,
        enrollment_drifted: enrollmentDrifted,
        mode_drifted: modeDrifted,
      });
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message:
          "Enrollment or gateway state changed before standalone gateway upgrade completed.",
        state: this.#state,
      };
    };

    try {
      // Fail closed if the standalone daemon stop handler is missing/unwired
      // when standalone teardown is required.
      if (
        !targets.daemon ||
        typeof targets.daemon.stopStandaloneGateway !== "function"
      ) {
        throw new Error(
          "Standalone gateway daemon stop handler is unavailable.",
        );
      }

      // Distinguish explicit remote server mode from a missing localServer
      // target dependency when local server readiness is required.
      if (!isRemoteServer && !targets.localServer) {
        throw new Error(
          "Local server controller is unavailable for standalone gateway upgrade.",
        );
      }

      // Stop any standalone_gateway_only daemon BEFORE restoring modules,
      // exiting Gateway Console, or committing appMode="full". Fail closed if
      // stopping fails or times out so a standalone daemon never split-brains
      // alongside full mode.
      await targets.daemon.stopStandaloneGateway("standalone_upgrade_complete");

      const postStopAbort = await verifyUnchangedAfterAwait("post_stop");
      if (postStopAbort) return postStopAbort;

      // When local server mode is expected (not an explicit remote server),
      // verify local backend services are ready before restoring modules.
      if (!isRemoteServer && targets.localServer) {
        const alreadyReady =
          typeof targets.localServer.status === "function" &&
          targets.localServer.status().phase === "ready";
        if (!alreadyReady) {
          const resumed =
            await targets.localServer.resumeLocalServicesFromGatewayMode();
          if (!resumed) {
            throw new Error(
              "Local backend services are not ready for standalone gateway upgrade.",
            );
          }
          const postLocalAbort =
            await verifyUnchangedAfterAwait("post_local_server");
          if (postLocalAbort) return postLocalAbort;
        }
      }

      if (targets.coreModules) {
        attemptedModulesRestore = true;
        await targets.coreModules.setGatewayModeSuspended(false);
      }

      const postModulesAbort = await verifyUnchangedAfterAwait("post_modules");
      if (postModulesAbort) return postModulesAbort;

      targets.windows?.exitGatewayConsole(
        options?.preferredInterfaceMode
          ? { preferredInterfaceMode: options.preferredInterfaceMode }
          : undefined,
      );
      exitedConsole = true;

      const preCommitAbort = await verifyUnchangedAfterAwait("pre_commit");
      if (preCommitAbort) return preCommitAbort;

      const cur = ctx.config.get();
      if (cur.standaloneGatewaySetup || cur.appMode !== "full") {
        ctx.config.update({
          standaloneGatewaySetup: false,
          appMode: "full",
        });
        configCommitted = true;
      }
      this.#transitionEpoch += 1;
      this.#degradedFullRecoveryPending = false;
      this.#degradedDaemonModePendingFull = false;
      this.#serviceBaselineBytes = undefined;
      this.#spaSavedBaselineBytes = 0;
      this.#pendingGatewaySnapshot = undefined;
      this.#setState({
        appMode: "full",
        installKind: "managed",
        phase: "full",
        stoppedServicesCount: 0,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: this.#now(),
      });
      ctx.log.info("gateway_mode.standalone_upgrade_completed", {
        ...(options?.preferredInterfaceMode
          ? { preferred_interface_mode: options.preferredInterfaceMode }
          : {}),
      });
      return { ok: true, state: this.#state };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.log.error("gateway_mode.standalone_upgrade_complete_failed", {
        error: message,
      });
      const compensationErrors = await rollbackPartialUpgrade();
      const finalMessage =
        compensationErrors.length > 0
          ? `${message} (Rollback incomplete: ${compensationErrors.join("; ")})`
          : message;
      this.#setState({
        ...prevState,
        lastError: finalMessage,
        updatedAt: this.#now(),
      });
      return {
        ok: false,
        code: "TRANSITION_FAILED",
        message: finalMessage,
        state: this.#state,
      };
    } finally {
      offComputerChanged();
      offServerChanged();
      offLocalReset();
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

  #takePendingGatewaySnapshot():
    | {
        readonly snapshot: GatewayModeResourceSnapshot;
        readonly seq: number;
      }
    | undefined {
    const pending = this.#pendingGatewaySnapshot;
    this.#pendingGatewaySnapshot = undefined;
    return pending;
  }

  async #probeResourceSnapshot(): Promise<
    GatewayModeResourceSnapshot | undefined
  > {
    const rm = this.#options.resourceManager;
    if (!rm) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        rm.getSnapshot(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(
            () => resolve(undefined),
            BASELINE_PROBE_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #extractVerifiedStoppedServices(
    coreServices: GatewayModeResourceSnapshot["coreServices"],
  ): string[] {
    if (!Array.isArray(coreServices)) return [];
    const byId = new Map<
      string,
      NonNullable<GatewayModeResourceSnapshot["coreServices"]>[number]
    >();
    for (const svc of coreServices) {
      byId.set(svc.id, svc);
    }
    const stopped: string[] = [];
    for (const id of GATEWAY_STOPPED_SERVICES) {
      const row = byId.get(id);
      if (
        row &&
        row.status !== "unknown" &&
        !row.inspectionError &&
        row.running === false &&
        row.status !== "running"
      ) {
        stopped.push(id);
      }
    }
    return stopped;
  }

  #computeSavingsForStoppedServices(
    stoppedServices: readonly string[],
  ): number {
    if (stoppedServices.length === 0) return 0;
    if (this.#serviceBaselineBytes && this.#serviceBaselineBytes.size > 0) {
      let sum = 0;
      for (const id of stoppedServices) {
        sum += this.#serviceBaselineBytes.get(id) ?? 0;
      }
      const spaShare = Math.round(
        (this.#spaSavedBaselineBytes * stoppedServices.length) /
          GATEWAY_STOPPED_SERVICES.length,
      );
      return sum + spaShare;
    }
    return stoppedServices.length * DEFAULT_PER_SERVICE_SAVED_BYTES;
  }

  async #sampleMemoryBaseline(): Promise<{
    readonly totalBytes?: number;
    readonly savedBytes: number;
    readonly perServiceBytes?: ReadonlyMap<string, number>;
    readonly spaSavedBytes: number;
  }> {
    const snap = await this.#probeResourceSnapshot();
    if (!snap) {
      return { savedBytes: DEFAULT_ESTIMATED_SAVED_BYTES, spaSavedBytes: 0 };
    }
    let servicesSum = 0;
    const perServiceBytes = new Map<string, number>();
    for (const svc of snap.coreServices ?? []) {
      if (
        svc.running &&
        (GATEWAY_STOPPED_SERVICES as readonly string[]).includes(svc.id) &&
        typeof svc.memoryBytes === "number" &&
        Number.isFinite(svc.memoryBytes) &&
        svc.memoryBytes > 0
      ) {
        servicesSum += svc.memoryBytes;
        perServiceBytes.set(svc.id, svc.memoryBytes);
      }
    }
    // Include estimated ~180 MiB full SPA renderer memory reclaimed when swapping
    // from the full Web SPA to the ultra-lightweight shell console.
    const spaSavedBytes = servicesSum > 0 ? SPA_RENDERER_SAVED_BYTES : 0;
    const savedBytes =
      servicesSum > 0
        ? servicesSum + spaSavedBytes
        : DEFAULT_ESTIMATED_SAVED_BYTES;
    const totalBytes =
      snap.summary?.totalLingerXMemoryBytes ?? snap.summary?.totalMemoryBytes;
    return {
      ...(typeof totalBytes === "number" && totalBytes > 0
        ? { totalBytes }
        : {}),
      savedBytes,
      ...(perServiceBytes.size > 0 ? { perServiceBytes } : {}),
      spaSavedBytes,
    };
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
      setupWindow: getOptional("SetupWindow"),
      releaseOrchestrator: getOptional("ReleaseOrchestrator"),
      pinnedCards: getOptional("PinnedCards"),
      piPrewarmer: getOptional("BundledPiPrewarm"),
    };
  }
}
