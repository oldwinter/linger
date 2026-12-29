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

function sanitizeControllerErrorText(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("[object Object]")) return "";
  return trimmed;
}

function extractControllerErrorText(value: unknown, seen: Set<object>): string {
  if (value == null) return "";
  if (typeof value === "string") return sanitizeControllerErrorText(value);
  if (typeof value !== "object" || Array.isArray(value)) return "";
  if (seen.has(value)) return "";
  seen.add(value);
  try {
    if ("message" in value) {
      const msg =
        typeof value.message === "string"
          ? sanitizeControllerErrorText(value.message)
          : extractControllerErrorText(value.message, seen);
      if (msg) return msg;
    }
    if ("error" in value) {
      const nestedErr = extractControllerErrorText(value.error, seen);
      if (nestedErr) return nestedErr;
    }
    if ("detail" in value) {
      const detail = extractControllerErrorText(value.detail, seen);
      if (detail) return detail;
    }
    if ("reason" in value) {
      const reason = extractControllerErrorText(value.reason, seen);
      if (reason) return reason;
    }
    if ("code" in value) {
      const code = sanitizeControllerErrorText(value.code);
      if (code) return code;
    }
  } catch {
    return "";
  }
  return "";
}

export function formatControllerError(
  err: unknown,
  fallback = "Unknown error",
): string {
  const extracted = extractControllerErrorText(err, new Set());
  if (extracted) return extracted;
  return sanitizeControllerErrorText(fallback) || "Unknown error";
}

function isIpv4Loopback(addr: string): boolean {
  const parts = addr.split(".");
  if (parts.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    if (value < 0 || value > 255) return false;
    if (i === 0 && value !== 127) return false;
  }
  return true;
}

function parseIpv6Hextets(addr: string): number[] | undefined {
  if (!addr.includes(":")) return undefined;
  const zoneIdx = addr.indexOf("%");
  const clean = zoneIdx === -1 ? addr : addr.slice(0, zoneIdx);
  if (!clean) return undefined;

  const doubleColonParts = clean.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const expandGroup = (
    group: string,
    allowIpv4Tail: boolean,
  ): number[] | undefined => {
    if (group === "") return [];
    const tokens = group.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes(".")) {
        const octets = tok.split(".");
        if (octets.length !== 4) return undefined;
        const nums: number[] = [];
        for (const oct of octets) {
          if (!/^\d{1,3}$/.test(oct)) return undefined;
          const n = Number(oct);
          if (n < 0 || n > 255) return undefined;
          nums.push(n);
        }
        out.push((nums[0]! << 8) | nums[1]!, (nums[2]! << 8) | nums[3]!);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return undefined;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const all = expandGroup(doubleColonParts[0]!, true);
    return all && all.length === 8 ? all : undefined;
  }
  const left = expandGroup(doubleColonParts[0]!, false);
  const right = expandGroup(doubleColonParts[1]!, true);
  if (!left || !right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true for every loopback hostname or IP alias: `localhost`,
 * `localhost.`, `*.localhost` (with optional single trailing dot), IPv4
 * `127.0.0.0/8`, IPv6 `::1` (canonical or expanded), and IPv4-mapped IPv6
 * `::ffff:127.0.0.0/104` (both dotted-quad and hex-normalized forms).
 */
export function isLoopbackHostname(rawHostname: string): boolean {
  let host = rawHostname.trim().toLowerCase();
  if (!host) return false;
  const bracketed = host.startsWith("[") && host.endsWith("]");
  if (bracketed) {
    host = host.slice(1, -1);
  }
  if (!bracketed && host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  if (!host) return false;

  if (host === "localhost") return true;
  if (
    host.endsWith(".localhost") &&
    host.length > ".localhost".length &&
    !host.startsWith(".") &&
    !host.includes("..")
  ) {
    return true;
  }
  if (isIpv4Loopback(host)) return true;

  const hextets = parseIpv6Hextets(host);
  if (!hextets) return false;
  const isIpv6Loopback =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 1;
  if (isIpv6Loopback) return true;

  const isIpv4MappedLoopback =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff &&
    hextets[6]! >> 8 === 127;
  return isIpv4MappedLoopback;
}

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
    const hostname = new URL(config.serverUrl).hostname;
    return !isLoopbackHostname(hostname);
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

export interface GatewayModeDaemonSnapshot {
  readonly generation: number;
  readonly connected: boolean;
  readonly kind?: "standalone" | "managed";
  readonly state: string;
  readonly mode?: "full" | "gateway_only";
  readonly modeEpoch?: number;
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
      readonly daemonGeneration?: number;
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
    daemonInstanceSnapshot?(): GatewayModeDaemonSnapshot;
    confirmObservedDaemonMode?(
      generation: number,
      mode: "full" | "gateway_only",
      expectedModeEpoch?: number,
    ): boolean;
    ensureStandaloneGatewayStarted?(timeoutMs?: number): Promise<boolean>;
    stopStandaloneGateway?(reason?: string): Promise<void>;
    waitForManagedDaemonForUpgrade?(
      timeoutMs?: number,
    ): Promise<"ready" | "not_ready" | "not_configured">;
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
      (isStandaloneGatewayInstall(currentConfig) ||
        currentConfig.standaloneGatewaySetup === true)
    ) {
      const pureStandaloneInstall = isStandaloneGatewayInstall(currentConfig);
      const targets = this.#resolveTargets();
      const coldBootErrors: string[] = [];
      targets.windows?.showGatewayConsole({ respectBackground: true });
      try {
        await targets.coreModules?.setGatewayModeSuspended(true);
      } catch (error) {
        const msg = formatControllerError(error);
        coldBootErrors.push(`Core modules suspend failed: ${msg}`);
        ctx.log.warn("gateway_mode.standalone_cold_boot_modules_failed", {
          error: msg,
        });
      }
      if (
        pureStandaloneInstall &&
        targets.localServer?.prepareStandaloneLocalModelsRuntime
      ) {
        await targets.localServer
          .prepareStandaloneLocalModelsRuntime()
          .catch(() => undefined);
      }
      if (
        pureStandaloneInstall &&
        targets.daemon?.ensureStandaloneGatewayStarted
      ) {
        try {
          const started = await targets.daemon.ensureStandaloneGatewayStarted();
          if (!started) {
            coldBootErrors.push(
              "Standalone Local Computer Daemon did not reach ready state.",
            );
          }
        } catch (error) {
          const msg = formatControllerError(error);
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
        const msg = formatControllerError(error);
        coldBootErrors.push(`Recovery hold failed: ${msg}`);
        ctx.log.warn("gateway_mode.cold_boot_recovery_hold_failed", {
          error: msg,
        });
      }
      targets.windows?.showGatewayConsole({ respectBackground: true });
      try {
        await targets.coreModules?.setGatewayModeSuspended(true);
      } catch (error) {
        const msg = formatControllerError(error);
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
          const msg = formatControllerError(error);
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
          const msg = formatControllerError(error);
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
      const message = formatControllerError(error);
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
    readonly daemonGeneration?: number;
    readonly notSent?: boolean;
    readonly rejected?: boolean;
    readonly error?: string;
  }> {
    if (!targets.daemon) return { ok: true, actualMode: desired };
    const snapBefore = targets.daemon.daemonInstanceSnapshot?.();
    const genBefore = snapBefore?.generation;
    const res = await targets.daemon.setDaemonMode(desired);
    if (res.ok) {
      const ackedMode = typeof res.mode === "string" ? res.mode.trim() : "";
      const snapAfterAck = targets.daemon.daemonInstanceSnapshot?.();
      const ackGen = res.daemonGeneration ?? snapAfterAck?.generation;
      if (
        genBefore !== undefined &&
        ackGen !== undefined &&
        ackGen !== genBefore
      ) {
        return {
          ok: false,
          error: `Local Computer Daemon restarted while switching to ${desired} mode.`,
        };
      }
      if (ackedMode === desired) {
        if (
          snapAfterAck &&
          (!snapAfterAck.connected ||
            (ackGen !== undefined && snapAfterAck.generation !== ackGen) ||
            (snapAfterAck.mode !== undefined && snapAfterAck.mode !== desired))
        ) {
          return {
            ok: false,
            ...(snapAfterAck.mode ? { actualMode: snapAfterAck.mode } : {}),
            error: `Local Computer Daemon changed state immediately after acknowledging ${desired} mode.`,
          };
        }
        return {
          ok: true,
          actualMode: desired,
          ...(ackGen !== undefined ? { daemonGeneration: ackGen } : {}),
        };
      }
      if (!ackedMode) {
        // Legacy or malformed ACK omitted `mode` (or returned an empty string):
        // never commit without an authoritative readback confirming `desired`.
        const modeEpochBeforeReadback = snapAfterAck?.modeEpoch;
        const readback = await this.#readActualDaemonMode(targets);
        const snapAfterReadback = targets.daemon.daemonInstanceSnapshot?.();
        if (
          snapAfterReadback &&
          (!snapAfterReadback.connected ||
            (genBefore !== undefined &&
              snapAfterReadback.generation !== genBefore))
        ) {
          return {
            ok: false,
            ...(snapAfterReadback.mode
              ? { actualMode: snapAfterReadback.mode }
              : {}),
            error: `Local Computer Daemon restarted while verifying ${desired} mode readback.`,
          };
        }
        if (readback.mode === desired) {
          if (snapAfterReadback) {
            if (
              modeEpochBeforeReadback !== undefined &&
              snapAfterReadback.modeEpoch !== undefined &&
              snapAfterReadback.modeEpoch !== modeEpochBeforeReadback &&
              snapAfterReadback.mode !== desired
            ) {
              return {
                ok: false,
                ...(snapAfterReadback.mode
                  ? { actualMode: snapAfterReadback.mode }
                  : {}),
                error: `Local Computer Daemon mode changed during ${desired} readback verification.`,
              };
            }
            if (
              snapAfterReadback.mode !== desired &&
              typeof targets.daemon.confirmObservedDaemonMode === "function"
            ) {
              const confirmed = targets.daemon.confirmObservedDaemonMode(
                snapAfterReadback.generation,
                desired,
                modeEpochBeforeReadback,
              );
              if (!confirmed) {
                return {
                  ok: false,
                  error: `Local Computer Daemon changed generation before ${desired} mode could be bound.`,
                };
              }
            }
          }
          this.#ctx?.log.warn(
            "gateway_mode.daemon_mode_ack_missing_mode_verified",
            { desired },
          );
          const verifiedGen = snapAfterReadback?.generation ?? ackGen;
          return {
            ok: true,
            actualMode: readback.mode,
            ...(verifiedGen !== undefined
              ? { daemonGeneration: verifiedGen }
              : {}),
          };
        }
        const baseError = readback.mode
          ? `Local Computer Daemon remained in ${readback.mode} mode instead of ${desired} after ACK without mode.`
          : `Local Computer Daemon acknowledged ${desired} mode without reporting mode and readback did not confirm ${desired}.`;
        return {
          ok: false,
          ...(readback.mode ? { actualMode: readback.mode } : {}),
          error: readback.error
            ? `${baseError} (Readback failed: ${readback.error})`
            : baseError,
        };
      }
      const reportedMode =
        ackedMode === "full" || ackedMode === "gateway_only"
          ? ackedMode
          : undefined;
      return {
        ok: false,
        ...(reportedMode ? { actualMode: reportedMode } : {}),
        error: `Local Computer Daemon remained in ${ackedMode} mode instead of ${desired}.`,
      };
    }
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
    const modeEpochBeforeReadback =
      targets.daemon.daemonInstanceSnapshot?.().modeEpoch;
    const readback = await this.#readActualDaemonMode(targets);
    const snapAfterReadback = targets.daemon.daemonInstanceSnapshot?.();
    if (readback.mode === desired) {
      if (snapAfterReadback) {
        if (
          !snapAfterReadback.connected ||
          (genBefore !== undefined &&
            snapAfterReadback.generation !== genBefore)
        ) {
          return {
            ok: false,
            ...(snapAfterReadback.mode
              ? { actualMode: snapAfterReadback.mode }
              : {}),
            error: `Local Computer Daemon restarted while recovering ${desired} mode ACK.`,
          };
        }
        if (
          snapAfterReadback.mode !== desired &&
          typeof targets.daemon.confirmObservedDaemonMode === "function"
        ) {
          const confirmed = targets.daemon.confirmObservedDaemonMode(
            snapAfterReadback.generation,
            desired,
            modeEpochBeforeReadback,
          );
          if (!confirmed) {
            return {
              ok: false,
              error: `Local Computer Daemon changed state while recovering ${desired} mode ACK.`,
            };
          }
        }
      }
      this.#ctx?.log.warn("gateway_mode.daemon_mode_ack_recovered", {
        desired,
        error: res.error,
      });
      return {
        ok: true,
        actualMode: readback.mode,
        ...(snapAfterReadback
          ? { daemonGeneration: snapAfterReadback.generation }
          : {}),
      };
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
      const message = formatControllerError(error);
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
              `Failed to restore Local Computer Daemon to full mode: ${formatControllerError(rollbackErr)}`,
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
              `Failed to resume local backend services: ${formatControllerError(rollbackErr)}`,
            );
          }
        }
        if (attemptedModulesSuspend && targets.coreModules) {
          try {
            await targets.coreModules.setGatewayModeSuspended(false);
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to restore desktop core modules: ${formatControllerError(rollbackErr)}`,
            );
          }
        }
        if (configCommitted) {
          try {
            ctx.config.update({ appMode: "full" });
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to revert appMode config to full: ${formatControllerError(rollbackErr)}`,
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
            `Failed to align appMode config with gateway_only daemon: ${formatControllerError(rollbackErr)}`,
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
    const currentConfig = ctx.config.get();
    if (
      this.#state.installKind === "standalone" ||
      currentConfig.standaloneGatewaySetup === true
    ) {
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
      const message = formatControllerError(error);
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
              `Failed to restore Local Computer Daemon to gateway_only mode: ${formatControllerError(rollbackErr)}`,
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
              `Failed to open full workspace window: ${formatControllerError(rollbackErr)}`,
            );
          }
        }
        try {
          if (ctx.config.get().appMode !== "full") {
            ctx.config.update({ appMode: "full" });
          }
        } catch (rollbackErr) {
          compensationErrors.push(
            `Failed to align appMode config with full daemon: ${formatControllerError(rollbackErr)}`,
          );
        }
      } else {
        if (attemptedModulesRestore && targets.coreModules) {
          try {
            await targets.coreModules.setGatewayModeSuspended(true);
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to re-suspend desktop core modules: ${formatControllerError(rollbackErr)}`,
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
                `Failed to re-acquire recovery hold: ${formatControllerError(rollbackErr)}`,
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
              `Failed to re-stop local backend services: ${formatControllerError(rollbackErr)}`,
            );
          }
        }
        if (configCommitted) {
          try {
            ctx.config.update({ appMode: "gateway" });
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to revert appMode config to gateway: ${formatControllerError(rollbackErr)}`,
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
      const message = formatControllerError(error);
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
      const message = formatControllerError(error);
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
    const isStandalonePending =
      this.#state.installKind === "standalone" ||
      currentConfig.standaloneGatewaySetup === true;
    if (!isStandaloneGatewayInstall(currentConfig)) {
      if (isStandalonePending) {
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
    let daemonBridgeSwappedAfterConfirm = false;
    let daemonModeVerifiedPhase = false;
    let requireLiveManagedFullCheck = false;
    let confirmedDaemonGen: number | undefined;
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
    const offBridgeConnected = ctx.bus.on("computer.bridge_connected", () => {
      if (requireLiveManagedFullCheck) {
        daemonBridgeSwappedAfterConfirm = true;
      }
    });

    let attemptedDaemonFull = false;
    let daemonSwitchedToFull = false;
    let daemonConfirmedGatewayOnly = false;
    let attemptedModulesRestore = false;
    let attemptedWindowExit = false;
    let configCommitted = false;

    interface UpgradeRollbackSummary {
      readonly compensationErrors: string[];
      readonly modulesRollbackFailed: boolean;
      readonly daemonRollbackFailed: boolean;
    }

    const rollbackPartialUpgrade =
      async (): Promise<UpgradeRollbackSummary> => {
        const compensationErrors: string[] = [];
        let modulesRollbackFailed = false;
        let daemonRollbackFailed = false;
        if (configCommitted) {
          try {
            ctx.config.update({
              standaloneGatewaySetup: prevConfig.standaloneGatewaySetup,
              appMode: prevConfig.appMode,
            });
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to revert standalone config flags: ${formatControllerError(rollbackErr)}`,
            );
          }
        }
        if (attemptedWindowExit && targets.windows) {
          try {
            targets.windows.showGatewayConsole();
          } catch (rollbackErr) {
            compensationErrors.push(
              `Failed to restore Gateway Console window: ${formatControllerError(rollbackErr)}`,
            );
          }
        }
        if (attemptedModulesRestore && targets.coreModules) {
          try {
            await targets.coreModules.setGatewayModeSuspended(true);
          } catch (rollbackErr) {
            modulesRollbackFailed = true;
            compensationErrors.push(
              `Failed to re-suspend desktop core modules: ${formatControllerError(rollbackErr)}`,
            );
          }
        }
        if (
          attemptedDaemonFull &&
          !daemonConfirmedGatewayOnly &&
          targets.daemon
        ) {
          const liveSnap = targets.daemon.daemonInstanceSnapshot?.();
          const swappedOrDisconnected =
            liveSnap !== undefined &&
            confirmedDaemonGen !== undefined &&
            liveSnap.generation !== confirmedDaemonGen;
          const skipDaemonRevert =
            swappedOrDisconnected &&
            (!liveSnap.connected || liveSnap.mode === "gateway_only");
          if (!skipDaemonRevert) {
            const preRollback =
              daemonSwitchedToFull && !swappedOrDisconnected
                ? { mode: "full" as const }
                : await this.#readActualDaemonMode(targets);
            if (preRollback.mode !== "gateway_only") {
              try {
                const restoreRes = await this.#setDaemonModeWithReadback(
                  targets,
                  "gateway_only",
                );
                if (!restoreRes.ok) {
                  daemonRollbackFailed = true;
                  compensationErrors.push(
                    restoreRes.error ??
                      "Failed to restore Local Computer Daemon to gateway_only mode.",
                  );
                }
              } catch (rollbackErr) {
                daemonRollbackFailed = true;
                compensationErrors.push(
                  `Failed to restore Local Computer Daemon to gateway_only mode: ${formatControllerError(rollbackErr)}`,
                );
              }
            }
          }
        }
        return {
          compensationErrors,
          modulesRollbackFailed,
          daemonRollbackFailed,
        };
      };

    type PreCommitViolation =
      | { readonly kind: "stopping" }
      | { readonly kind: "enrollment_cleared" }
      | {
          readonly kind: "state_mutated";
          readonly enrollmentDrifted: boolean;
          readonly modeDrifted: boolean;
        }
      | {
          readonly kind: "daemon_changed";
          readonly reason: string;
        };

    const checkUnchangedSync = (): PreCommitViolation | undefined => {
      if (this.#stopping || !this.#ctx) {
        return { kind: "stopping" };
      }
      const cur = ctx.config.get();
      if (!hasEnrolledComputerId(cur)) {
        return { kind: "enrollment_cleared" };
      }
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
      if (enrollmentDrifted || modeDrifted) {
        return { kind: "state_mutated", enrollmentDrifted, modeDrifted };
      }
      if (requireLiveManagedFullCheck && targets.daemon) {
        if (daemonBridgeSwappedAfterConfirm) {
          return {
            kind: "daemon_changed",
            reason:
              "Managed Local Computer Daemon restarted or reconnected after full mode confirmation.",
          };
        }
        if (typeof targets.daemon.daemonInstanceSnapshot === "function") {
          const snap = targets.daemon.daemonInstanceSnapshot();
          if (
            !snap.connected ||
            snap.kind === "standalone" ||
            (confirmedDaemonGen !== undefined &&
              snap.generation !== confirmedDaemonGen) ||
            snap.mode !== "full"
          ) {
            return {
              kind: "daemon_changed",
              reason: `Managed Local Computer Daemon changed state before commit (connected=${String(snap.connected)}, kind=${snap.kind ?? "unknown"}, gen=${String(snap.generation)} vs ${String(confirmedDaemonGen)}, mode=${snap.mode ?? "unknown"}).`,
            };
          }
        }
      } else if (
        daemonModeVerifiedPhase &&
        targets.daemon &&
        typeof targets.daemon.daemonInstanceSnapshot === "function"
      ) {
        const snap = targets.daemon.daemonInstanceSnapshot();
        if (
          snap.connected &&
          (snap.kind === "standalone" || snap.mode === "gateway_only")
        ) {
          return {
            kind: "daemon_changed",
            reason: `Local Computer Daemon became active in ${snap.mode ?? snap.kind ?? "non-full"} state before commit.`,
          };
        }
      }
      return undefined;
    };

    const abortOnViolation = async (
      stage: string,
      violation: PreCommitViolation,
    ): Promise<DesktopGatewayModeResult> => {
      const rollback = await rollbackPartialUpgrade();
      let code: "UNAVAILABLE" | "INVALID_REQUEST" | "TRANSITION_FAILED";
      let baseMessage: string;
      switch (violation.kind) {
        case "stopping":
          code = "UNAVAILABLE";
          baseMessage = "Gateway Mode controller is stopping.";
          break;
        case "enrollment_cleared":
          code = "INVALID_REQUEST";
          baseMessage =
            "Enrollment was cleared before standalone gateway upgrade completed.";
          ctx.log.warn(
            "gateway_mode.standalone_upgrade_aborted_enrollment_cleared",
            { stage },
          );
          break;
        case "state_mutated":
          code = "INVALID_REQUEST";
          baseMessage =
            "Enrollment or gateway state changed before standalone gateway upgrade completed.";
          ctx.log.warn(
            "gateway_mode.standalone_upgrade_aborted_state_mutated",
            {
              stage,
              enrollment_drifted: violation.enrollmentDrifted,
              mode_drifted: violation.modeDrifted,
            },
          );
          break;
        case "daemon_changed":
          code = "TRANSITION_FAILED";
          baseMessage = violation.reason;
          ctx.log.warn(
            "gateway_mode.standalone_upgrade_aborted_daemon_changed",
            {
              stage,
              reason: violation.reason,
            },
          );
          break;
      }

      if (rollback.compensationErrors.length > 0) {
        const finalMessage = `${baseMessage} (Rollback incomplete: ${rollback.compensationErrors.join("; ")})`;
        ctx.log.error("gateway_mode.standalone_upgrade_rollback_incomplete", {
          stage,
          error: finalMessage,
          compensation_errors: rollback.compensationErrors,
        });
        if (rollback.modulesRollbackFailed || rollback.daemonRollbackFailed) {
          this.#degradedFullRecoveryPending = true;
        }
        this.#setState({
          ...this.#state,
          lastError: finalMessage,
          updatedAt: this.#now(),
        });
        return {
          ok: false,
          code,
          message: finalMessage,
          state: this.#state,
        };
      }

      return {
        ok: false,
        code,
        message: baseMessage,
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

      const postStopViolation = checkUnchangedSync();
      if (postStopViolation) {
        return abortOnViolation("post_stop", postStopViolation);
      }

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
          const postLocalViolation = checkUnchangedSync();
          if (postLocalViolation) {
            return abortOnViolation("post_local_server", postLocalViolation);
          }
        }
      }

      // Ensure any replacement managed daemon (which starts with --gateway-only
      // while appMode is still "gateway") explicitly transitions to and confirms
      // "full" mode before committing appMode="full" + standaloneGatewaySetup=false.
      const managedDaemonReadiness =
        typeof targets.daemon.waitForManagedDaemonForUpgrade === "function"
          ? await targets.daemon.waitForManagedDaemonForUpgrade()
          : "ready";

      const postDaemonWaitViolation = checkUnchangedSync();
      if (postDaemonWaitViolation) {
        return abortOnViolation("post_daemon_wait", postDaemonWaitViolation);
      }

      if (managedDaemonReadiness === "not_ready") {
        throw new Error(
          "Managed Local Computer Daemon did not become ready for full mode.",
        );
      }
      if (managedDaemonReadiness === "ready") {
        const preSetSnap = targets.daemon.daemonInstanceSnapshot?.();
        if (
          preSetSnap &&
          (!preSetSnap.connected || preSetSnap.kind === "standalone")
        ) {
          throw new Error(
            "Managed Local Computer Daemon is not connected for full mode.",
          );
        }
        attemptedDaemonFull = true;
        const modeRes = await this.#setDaemonModeWithReadback(targets, "full");
        if (!modeRes.ok) {
          if (modeRes.notSent || modeRes.rejected) {
            attemptedDaemonFull = false;
          } else {
            daemonConfirmedGatewayOnly = modeRes.actualMode === "gateway_only";
          }
          throw new Error(
            modeRes.error ??
              "Failed to switch Local Computer Daemon to full mode.",
          );
        }
        daemonSwitchedToFull = true;
        confirmedDaemonGen =
          modeRes.daemonGeneration ??
          targets.daemon.daemonInstanceSnapshot?.().generation;
        requireLiveManagedFullCheck = true;
        daemonModeVerifiedPhase = true;
      } else {
        const readback = await this.#readActualDaemonMode(targets);
        if (readback.mode === "gateway_only") {
          throw new Error(
            "Local Computer Daemon is still running in gateway_only mode.",
          );
        }
        daemonModeVerifiedPhase = true;
      }

      const postDaemonModeViolation = checkUnchangedSync();
      if (postDaemonModeViolation) {
        return abortOnViolation("post_daemon_mode", postDaemonModeViolation);
      }

      if (targets.coreModules) {
        attemptedModulesRestore = true;
        await targets.coreModules.setGatewayModeSuspended(false);
      }

      const postModulesViolation = checkUnchangedSync();
      if (postModulesViolation) {
        return abortOnViolation("post_modules", postModulesViolation);
      }

      if (targets.windows) {
        attemptedWindowExit = true;
        targets.windows.exitGatewayConsole(
          options?.preferredInterfaceMode
            ? { preferredInterfaceMode: options.preferredInterfaceMode }
            : undefined,
        );
      }

      // Perform final identity/mode/epoch validation synchronously with ZERO
      // await before ctx.config.update so late concurrent mutations cannot be
      // overwritten across a microtask yield.
      const preCommitViolation = checkUnchangedSync();
      if (preCommitViolation) {
        return abortOnViolation("pre_commit", preCommitViolation);
      }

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
      const message = formatControllerError(error);
      ctx.log.error("gateway_mode.standalone_upgrade_complete_failed", {
        error: message,
      });
      const rollback = await rollbackPartialUpgrade();
      const finalMessage =
        rollback.compensationErrors.length > 0
          ? `${message} (Rollback incomplete: ${rollback.compensationErrors.join("; ")})`
          : message;
      if (rollback.compensationErrors.length > 0) {
        ctx.log.error("gateway_mode.standalone_upgrade_rollback_incomplete", {
          stage: "catch",
          error: finalMessage,
          compensation_errors: rollback.compensationErrors,
        });
        if (rollback.modulesRollbackFailed || rollback.daemonRollbackFailed) {
          this.#degradedFullRecoveryPending = true;
        }
      }
      this.#setState({
        ...(this.#transitionEpoch === expectedEpoch ? prevState : this.#state),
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
      offBridgeConnected();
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
        return formatControllerError(started);
      }
      return undefined;
    } catch (error) {
      return formatControllerError(error);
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
