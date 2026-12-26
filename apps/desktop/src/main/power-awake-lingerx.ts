import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_POWER_AWAKE_MODE,
  DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY,
  POWER_AWAKE_LOW_BATTERY_THRESHOLD_PERCENT,
  type PowerAwakeActiveBlockerMode,
  type PowerAwakeBatterySnapshot,
  type PowerAwakeEffectiveState,
  type PowerAwakeMode,
  type PowerAwakePreferencesPatch,
  type PowerAwakeStateSnapshot,
} from "../shared/power-awake-api.js";
import type { ComputerDaemonModule } from "./computer-daemon.js";
import type { DriverUpdater } from "./driver-updater.js";
import type { GatewayModeController } from "./gateway-mode-controller.js";
import type { LocalServerModule } from "./local-server.js";
import type { Module, ModuleContext } from "./modules.js";
import type { OptionalPackManager } from "./optional-packs/index.js";
import type {
  LiveRunningPreviewItem,
  PocketHandoffModule,
  PocketPowerAwakeSnapshot,
} from "./pocket-handoff.js";
import type { PowerGuardModule } from "./power-guard.js";
import type { UnifiedGatewayBridge } from "./unified-gateway.js";

export const DEFAULT_RELEASE_DEBOUNCE_MS = 4_000;
export const HERDR_CORE_SETTLE_MS = 45_000;
export const DEFAULT_RECONCILE_INTERVAL_MS = 5_000;
export const DEFAULT_GATEWAY_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_GATEWAY_PROBE_LEASE_TTL_MS = 15_000;
export const DEFAULT_BATTERY_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_RENDERER_LEASE_TTL_MS = 45_000;
export const DEFAULT_POCKET_ACTIVITY_MAX_AGE_MS = 120_000;

const BATTERY_PROBE_TIMEOUT_MS = 2_500;
const MAX_ACTIVE_IDS_PER_SOURCE = 256;

export interface PowerAwakeBatteryReading {
  readonly supported: boolean;
  readonly onBattery: boolean;
  readonly percent: number | null;
}

export interface PowerAwakeBlockerApi {
  start(mode: PowerAwakeActiveBlockerMode): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface PowerAwakeBatteryHostApi {
  isOnBatteryPower?(): boolean;
  readBatteryStatus?(): Promise<PowerAwakeBatteryReading>;
  onBatterySourceChange?(listener: (onBattery: boolean) => void): () => void;
}

export interface PowerAwakeHostApi {
  readonly blocker: PowerAwakeBlockerApi;
  readonly battery?: PowerAwakeBatteryHostApi;
}

export interface PowerAwakeExternalProbeResult {
  readonly gatewayRequestCount?: number;
  readonly activeGatewayModelIds?: readonly string[];
  readonly activeDownloadIds?: readonly string[];
}

export type PowerAwakeUnifiedGatewaySource = Pick<
  UnifiedGatewayBridge,
  "getStatus" | "listModels"
> &
  Partial<
    Pick<
      UnifiedGatewayBridge,
      "probeStatus" | "probeModels" | "onActivityChange"
    >
  >;

export type PowerAwakeOptionalPacksSource = Pick<
  OptionalPackManager,
  "activeDownloadPackIds"
> &
  Partial<Pick<OptionalPackManager, "onActiveDownloadsChange">>;

export interface PowerAwakeLingerxOptions {
  readonly host: PowerAwakeHostApi;
  readonly releaseDebounceMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly gatewayPollIntervalMs?: number;
  readonly gatewayProbeLeaseTtlMs?: number;
  readonly batteryPollIntervalMs?: number;
  readonly lowBatteryThresholdPercent?: number;
  readonly rendererLeaseTtlMs?: number;
  readonly pocketActivityMaxAgeMs?: number;
  readonly unifiedGateway?: PowerAwakeUnifiedGatewaySource;
  readonly optionalPacks?: PowerAwakeOptionalPacksSource;
  readonly driverUpdater?: Pick<DriverUpdater, "isBusy">;
  readonly probeExternal?: () => Promise<PowerAwakeExternalProbeResult | null>;
  readonly now?: () => number;
}

interface ActiveRunEntry {
  readonly id: string;
  readonly source: string;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number | null;
}

type BlockerProbeState = "started" | "stopped" | "unknown";

const UNKNOWN_BATTERY: PowerAwakeBatteryReading = {
  supported: false,
  onBattery: false,
  percent: null,
};

function clampPercent(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

/**
 * Parses a strictly non-empty numeric percentage string so empty strings such
 * as `"1|"` on Windows or empty Linux sysfs files resolve to `null` (unknown)
 * rather than coercing via `Number("") === 0` to `0%`.
 */
function parseStrictPercent(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+(?:\.\d+)?$/u.test(trimmed)) return null;
  return clampPercent(Number(trimmed));
}

function parseStrictInteger(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Parses `pmset -g batt` output on macOS. Desktop Macs (Mac mini, Mac Studio,
 * iMac) without an internal battery print only `Now drawing from 'AC Power'`
 * and cleanly resolve to `{ supported: false, onBattery: false, percent: null }`.
 */
export function parseMacPmsetBattery(
  stdout: string,
  fallbackOnBattery?: boolean,
): PowerAwakeBatteryReading {
  const lines = stdout.split(/\r?\n/u);
  let headerOnBattery: boolean | undefined;
  for (const line of lines) {
    if (/Battery Power/i.test(line)) {
      headerOnBattery = true;
      break;
    }
    if (/AC Power/i.test(line)) {
      headerOnBattery = false;
      break;
    }
  }
  const battLine = lines.find((line) =>
    /InternalBattery|Battery-\d+/i.test(line),
  );
  if (!battLine) {
    return UNKNOWN_BATTERY;
  }
  const pctMatch = /(\d{1,3})%/u.exec(battLine);
  if (!pctMatch) {
    return UNKNOWN_BATTERY;
  }
  const percent = parseStrictPercent(pctMatch[1]);
  if (percent === null) return UNKNOWN_BATTERY;
  const lineDischarging =
    /\bdischarging\b/i.test(battLine) && !/\bnot charging\b/i.test(battLine);
  const onBattery =
    headerOnBattery !== undefined
      ? headerOnBattery
      : fallbackOnBattery !== undefined
        ? fallbackOnBattery
        : lineDischarging;
  return { supported: true, onBattery, percent };
}

/**
 * Parses Windows `Win32_Battery` `<BatteryStatus>|<EstimatedChargeRemaining>` output.
 * Empty output (desktop PC with no battery) or missing percentage (`"1|"`)
 * degrades safely to `supported: false` rather than `0%`.
 */
export function parseWindowsBattery(
  stdout: string,
  fallbackOnBattery?: boolean,
): PowerAwakeBatteryReading {
  const trimmed = stdout.trim();
  if (!trimmed) return UNKNOWN_BATTERY;
  const parts = trimmed.split("|");
  if (parts.length < 2) return UNKNOWN_BATTERY;
  const percent = parseStrictPercent(parts[1]);
  if (percent === null) return UNKNOWN_BATTERY;
  const statusCode = parseStrictInteger(parts[0]);
  // Win32_Battery.BatteryStatus === 1 means discharging (on battery power).
  const onBattery =
    fallbackOnBattery !== undefined
      ? fallbackOnBattery
      : statusCode !== null
        ? statusCode === 1
        : false;
  return { supported: true, onBattery, percent };
}

/**
 * Reads system battery capacity and discharging state from Linux sysfs without
 * spawning a subprocess. Excludes peripheral device batteries (`scope=Device`)
 * and rejects empty/non-numeric `capacity` files rather than reading `0%`.
 */
export async function readLinuxBatteryStatus(
  powerSupplyDir = "/sys/class/power_supply",
  fallbackOnBattery?: boolean,
): Promise<PowerAwakeBatteryReading> {
  try {
    const entries = await readdir(powerSupplyDir);
    const percents: number[] = [];
    let anyDischarging = false;
    for (const entry of entries) {
      const base = path.join(powerSupplyDir, entry);
      const typeRaw = await readFile(path.join(base, "type"), "utf8").catch(
        () => "",
      );
      if (typeRaw.trim().toLowerCase() !== "battery") continue;

      // Ignore peripheral batteries (mice, keyboards, headphones, styluses).
      const scopeRaw = await readFile(path.join(base, "scope"), "utf8").catch(
        () => "",
      );
      const scope = scopeRaw.trim().toLowerCase();
      if (scope && scope !== "system") continue;

      const presentRaw = await readFile(
        path.join(base, "present"),
        "utf8",
      ).catch(() => "");
      if (presentRaw.trim() === "0") continue;

      const capRaw = await readFile(path.join(base, "capacity"), "utf8").catch(
        () => "",
      );
      const cap = parseStrictPercent(capRaw);
      if (cap === null) continue;
      percents.push(cap);

      const statusRaw = await readFile(path.join(base, "status"), "utf8").catch(
        () => "",
      );
      if (statusRaw.trim().toLowerCase() === "discharging") {
        anyDischarging = true;
      }
    }
    if (percents.length === 0) return UNKNOWN_BATTERY;
    const avgPercent = clampPercent(
      percents.reduce((sum, value) => sum + value, 0) / percents.length,
    );
    if (avgPercent === null) return UNKNOWN_BATTERY;
    const onBattery =
      fallbackOnBattery !== undefined ? fallbackOnBattery : anyDischarging;
    return { supported: true, onBattery, percent: avgPercent };
  } catch {
    return UNKNOWN_BATTERY;
  }
}

function execFileText(
  command: string,
  args: readonly string[],
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout: BATTERY_PROBE_TIMEOUT_MS,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : "");
      },
    );
  });
}

/**
 * Creates a best-effort local OS battery status reader with graceful fallback
 * on desktops or unsupported hosts (never throws, never performs network I/O).
 */
export function createPlatformBatteryReader(options?: {
  readonly platform?: NodeJS.Platform;
  readonly isOnBatteryPower?: () => boolean;
}): () => Promise<PowerAwakeBatteryReading> {
  const platform = options?.platform ?? process.platform;
  const fallbackOnBattery = (): boolean | undefined => {
    try {
      return options?.isOnBatteryPower?.();
    } catch {
      return undefined;
    }
  };
  return async (): Promise<PowerAwakeBatteryReading> => {
    const onBattHint = fallbackOnBattery();
    if (platform === "darwin") {
      const out = await execFileText("/usr/bin/pmset", ["-g", "batt"]);
      return out === null
        ? UNKNOWN_BATTERY
        : parseMacPmsetBattery(out, onBattHint);
    }
    if (platform === "linux") {
      return readLinuxBatteryStatus("/sys/class/power_supply", onBattHint);
    }
    if (platform === "win32") {
      const out = await execFileText("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        '$b = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1; if ($b) { Write-Output "$($b.BatteryStatus)|$($b.EstimatedChargeRemaining)" }',
      ]);
      return out === null
        ? UNKNOWN_BATTERY
        : parseWindowsBattery(out, onBattHint);
    }
    return UNKNOWN_BATTERY;
  };
}

/**
 * Extracts actively executing run IDs from PocketHandoff's live running preview
 * list while explicitly excluding items waiting for human approval/input and
 * never inferring active execution from coarse room-level activity lamps.
 */
export function extractActivePocketRunIds(
  runningItems: readonly LiveRunningPreviewItem[] | undefined,
): readonly string[] {
  if (!Array.isArray(runningItems) || runningItems.length === 0) return [];
  const ids: string[] = [];
  for (const item of runningItems) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "task") {
      // Tasks paused awaiting human approval or non-running states must NOT hold a sleep blocker.
      if (item.status !== "running") continue;
      ids.push(item.id);
      continue;
    }
    if (item.kind === "terminal") {
      ids.push(`pocket:terminal:${item.id}`);
    }
  }
  return ids;
}

function syntheticCountIds(prefix: string, count: number): readonly string[] {
  const safeCount =
    Number.isFinite(count) && count > 0
      ? Math.min(Math.floor(count), MAX_ACTIVE_IDS_PER_SOURCE)
      : 0;
  if (safeCount === 0) return [];
  const ids: string[] = [];
  for (let i = 1; i <= safeCount; i += 1) {
    ids.push(`${prefix}:${String(i)}`);
  }
  return ids;
}

function sameSnapshot(
  a: PowerAwakeStateSnapshot | undefined,
  b: PowerAwakeStateSnapshot,
): boolean {
  if (!a) return false;
  return (
    a.mode === b.mode &&
    a.pauseOnLowBattery === b.pauseOnLowBattery &&
    a.lowBatteryThresholdPercent === b.lowBatteryThresholdPercent &&
    a.effectiveState === b.effectiveState &&
    a.blocking === b.blocking &&
    a.blockingMode === b.blockingMode &&
    a.activeRunCount === b.activeRunCount &&
    a.temporarilyPaused === b.temporarilyPaused &&
    a.debouncingRelease === b.debouncingRelease &&
    Boolean(a.keepOnlineActive) === Boolean(b.keepOnlineActive) &&
    a.battery.supported === b.battery.supported &&
    a.battery.onBattery === b.battery.onBattery &&
    a.battery.percent === b.battery.percent &&
    a.battery.isLow === b.battery.isLow
  );
}

/**
 * On-demand Smart Power Awake Guard shared by both Full Desktop Mode and
 * Gateway Mode. Uses snapshot reconciliation of unique active run IDs (never
 * bare reference counting), debounced release (default 4 s), hot mode
 * switching with persistent unconfirmed-release tracking (no orphan blocker IDs),
 * low-battery auto-pause (< 20% on battery) with epoch-fenced battery probes,
 * single-run temporary pause reset only when the merged total active set hits 0,
 * zero outbound network calls, and confirmed-quit forced release.
 */
export class PowerAwakeLingerxModule implements Module {
  readonly name = "PowerAwakeGuard";
  readonly dependsOn = ["Config", "ComputerDaemon"];
  readonly startAfter = [
    "LocalServer",
    "PocketHandoff",
    "GatewayModeController",
    "PowerGuard",
  ];

  readonly #host: PowerAwakeHostApi;
  readonly #releaseDebounceMs: number;
  readonly #reconcileIntervalMs: number;
  readonly #gatewayPollIntervalMs: number;
  readonly #gatewayProbeLeaseTtlMs: number;
  readonly #batteryPollIntervalMs: number;
  readonly #lowBatteryThresholdPercent: number;
  readonly #rendererLeaseTtlMs: number;
  readonly #pocketActivityMaxAgeMs: number;
  readonly #unifiedGateway: PowerAwakeUnifiedGatewaySource | undefined;
  readonly #optionalPacks: PowerAwakeOptionalPacksSource | undefined;
  readonly #driverUpdater: Pick<DriverUpdater, "isBusy"> | undefined;
  readonly #probeExternal:
    | (() => Promise<PowerAwakeExternalProbeResult | null>)
    | undefined;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  #started = false;
  #stopped = false;
  #quitting = false;
  #activeBlocker:
    | { readonly id: number; readonly mode: PowerAwakeActiveBlockerMode }
    | undefined;
  // Every started blocker ID not yet confirmed stopped via `isStarted(id) === false`.
  readonly #pendingReleaseIds = new Map<number, PowerAwakeActiveBlockerMode>();
  #releaseTimer: NodeJS.Timeout | undefined;
  #herdrCoreSettleTimer: NodeJS.Timeout | undefined;
  #reconcileTimer: NodeJS.Timeout | undefined;
  #gatewayPollTimer: NodeJS.Timeout | undefined;
  #temporarilyPaused = false;
  #battery: PowerAwakeBatteryReading = UNKNOWN_BATTERY;
  #batteryEpoch = 0;
  #lastBatteryProbeAtMs = 0;
  #batteryProbeInFlight: Promise<void> | undefined;
  #batteryProbeEpoch = -1;
  #externalProbeInFlight: Promise<void> | undefined;
  #probeEpoch = 0;
  #lastEmitted: PowerAwakeStateSnapshot | undefined;

  // Tracks whether the connected daemon actively pushes extended fields so
  // legacy fallback paths do not overwrite authoritative daemon signals.
  #daemonReportsExecuting = false;
  #daemonReportsGatewayActivity = false;
  #daemonReportsLocalModelBusy = false;
  #daemonReportsHerdrCore = false;

  // Legacy PocketHandoff fallback observation tracking (never renews stale previews).
  #legacyPocketKey = "";
  #legacyPocketObservedAtMs: number | undefined;

  // Source-namespaced unique active run sets: Map<source, Map<runId, entry>>
  readonly #runsBySource = new Map<string, Map<string, ActiveRunEntry>>();
  readonly #unsubscribe: (() => void)[] = [];

  constructor(options: PowerAwakeLingerxOptions) {
    this.#host = options.host;
    this.#releaseDebounceMs = Math.max(
      0,
      options.releaseDebounceMs ?? DEFAULT_RELEASE_DEBOUNCE_MS,
    );
    this.#reconcileIntervalMs = Math.max(
      0,
      options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS,
    );
    this.#gatewayPollIntervalMs = Math.max(
      0,
      options.gatewayPollIntervalMs ?? DEFAULT_GATEWAY_POLL_INTERVAL_MS,
    );
    this.#gatewayProbeLeaseTtlMs = Math.max(
      1_000,
      options.gatewayProbeLeaseTtlMs ?? DEFAULT_GATEWAY_PROBE_LEASE_TTL_MS,
    );
    this.#batteryPollIntervalMs = Math.max(
      0,
      options.batteryPollIntervalMs ?? DEFAULT_BATTERY_POLL_INTERVAL_MS,
    );
    this.#lowBatteryThresholdPercent =
      options.lowBatteryThresholdPercent ??
      POWER_AWAKE_LOW_BATTERY_THRESHOLD_PERCENT;
    this.#rendererLeaseTtlMs = Math.max(
      1_000,
      options.rendererLeaseTtlMs ?? DEFAULT_RENDERER_LEASE_TTL_MS,
    );
    this.#pocketActivityMaxAgeMs = Math.max(
      1_000,
      options.pocketActivityMaxAgeMs ?? DEFAULT_POCKET_ACTIVITY_MAX_AGE_MS,
    );
    this.#unifiedGateway = options.unifiedGateway;
    this.#optionalPacks = options.optionalPacks;
    this.#driverUpdater = options.driverUpdater;
    this.#probeExternal = options.probeExternal;
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = true;
    this.#stopped = false;
    this.#quitting = false;
    this.#temporarilyPaused = false;
    this.#lastEmitted = undefined;
    this.#daemonReportsExecuting = false;
    this.#daemonReportsGatewayActivity = false;
    this.#daemonReportsLocalModelBusy = false;
    this.#daemonReportsHerdrCore = false;
    this.#clearHerdrCoreSettleTimer();
    this.#probeEpoch += 1;
    this.#legacyPocketKey = "";
    this.#legacyPocketObservedAtMs = undefined;
    this.#runsBySource.clear();

    // Hydrate every in-memory source before the initial single evaluation so
    // pre-start busy flags and active runs are never missed and zero disk/network
    // I/O runs during startup reconciliation.
    const daemon = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    this.#syncDaemonSources(daemon);
    this.#syncLocalServerAndDriverSources();
    this.#syncOptionalPackSources();
    this.#syncPocketHandoffSources();

    if (this.#host.battery?.isOnBatteryPower) {
      try {
        const onBatt = Boolean(this.#host.battery.isOnBatteryPower());
        if (onBatt) {
          this.#battery = { ...this.#battery, onBattery: true };
        }
      } catch {
        // Ignore unavailable battery hints.
      }
    }

    this.#unsubscribe.push(
      ctx.bus.on("runtime.activity_frame", (frame) => {
        if (frame.executing !== undefined) {
          this.#daemonReportsExecuting = true;
          this.#setSourceRuns(
            "daemon:ops",
            syntheticCountIds("daemon:op", frame.executing),
          );
        } else if (
          !this.#daemonReportsExecuting &&
          !daemon.reportsExecutingOperations?.()
        ) {
          this.#setSourceRuns(
            "daemon:ops",
            syntheticCountIds("daemon:op", frame.running),
          );
        }
        this.#setSourceRuns(
          "daemon:model",
          syntheticCountIds("daemon:model", frame.modelInvokes),
        );
        if (frame.gatewayActiveRequests !== undefined) {
          this.#markDaemonGatewayCapable();
          this.#setSourceRuns(
            "gateway:requests",
            syntheticCountIds("gateway:req", frame.gatewayActiveRequests),
          );
        } else if (this.#daemonReportsGatewayActivity) {
          this.#setSourceRuns("gateway:requests", []);
        }
        if (frame.localModelBusyIds !== undefined) {
          this.#markDaemonLocalModelCapable();
          this.#setSourceRuns("renderer:local-models", []);
          this.#setSourceRuns(
            "gateway:models",
            frame.localModelBusyIds.map((id) => `gateway:model:${id}`),
          );
        } else if (this.#daemonReportsLocalModelBusy) {
          this.#setSourceRuns("gateway:models", []);
        }
        if (
          frame.herdrCoreWorkingIds !== undefined ||
          frame.herdrCoreWatchOnline !== undefined
        ) {
          this.#daemonReportsHerdrCore = true;
          this.#setSourceRuns("pocket:local", []);
          this.#syncDaemonHerdrCoreSource(
            frame.herdrCoreWorkingIds ?? [],
            frame.herdrCoreWatchOnline,
          );
        } else if (this.#daemonReportsHerdrCore) {
          // A reset frame may be the only exit signal when already offline.
          this.#daemonReportsHerdrCore = false;
          const immediateRelease = this.#clearHerdrCoreSource();
          this.#evaluate({ immediateRelease });
          return;
        }
        this.#evaluate();
      }),
      ctx.bus.on("runtime.executing_activity", (executing) => {
        this.#daemonReportsExecuting = true;
        this.reconcileSource(
          "daemon:ops",
          syntheticCountIds("daemon:op", executing),
        );
      }),
      ctx.bus.on("runtime.activity", (running) => {
        if (
          this.#daemonReportsExecuting ||
          daemon.reportsExecutingOperations?.()
        ) {
          return;
        }
        this.reconcileSource(
          "daemon:ops",
          syntheticCountIds("daemon:op", running),
        );
      }),
      ctx.bus.on("runtime.model_activity", (modelInvokes) => {
        this.reconcileSource(
          "daemon:model",
          syntheticCountIds("daemon:model", modelInvokes),
        );
      }),
      ctx.bus.on("runtime.gateway_activity", (activeRequests) => {
        this.#markDaemonGatewayCapable();
        this.reconcileSource(
          "gateway:requests",
          syntheticCountIds("gateway:req", activeRequests),
        );
      }),
      ctx.bus.on("runtime.local_model_activity", (busyModelIds) => {
        this.#markDaemonLocalModelCapable();
        this.#setSourceRuns("renderer:local-models", []);
        this.reconcileSource(
          "gateway:models",
          busyModelIds.map((id) => `gateway:model:${id}`),
        );
      }),
      ctx.bus.on("computer.connection", (state) => {
        if (state === "disconnected" || state === "stopped") {
          this.#daemonReportsExecuting = false;
          this.#daemonReportsGatewayActivity = false;
          this.#daemonReportsLocalModelBusy = false;
          this.#daemonReportsHerdrCore = false;
          this.#clearHerdrCoreSettleTimer();
          this.#setSourceRuns("daemon:herdr-core", []);
          this.#probeEpoch += 1;
          this.#syncDaemonSources(daemon);
          this.#evaluate();
        }
      }),
      ctx.bus.on("pocket-handoff.updated", () => {
        this.#syncPocketHandoffSources();
        this.#evaluate();
      }),
      ctx.bus.on("local-server.changed", () => {
        this.#syncLocalServerAndDriverSources();
        this.#evaluate();
      }),
      ctx.bus.on("local-server.busy", (busy) => {
        this.reconcileSource(
          "local-server:busy",
          busy ? ["local-server:busy"] : [],
        );
      }),
      ctx.bus.on("driver-update.busy", (busy) => {
        this.reconcileSource(
          "driver-update:busy",
          busy ? ["driver-update:busy"] : [],
        );
      }),
      ctx.bus.on("power.changed", () => {
        this.#evaluate();
      }),
      ctx.bus.on("gateway-mode.changed", () => {
        const gw = this.#optional<GatewayModeController>(
          "GatewayModeController",
        );
        if (gw?.isGatewayMode()) {
          // Full-mode Web SPA and PocketHandoff pause in Gateway Mode; keep
          // daemon/gateway/download sources active seamlessly without
          // triggering a premature zero-run evaluation.
          this.#setSourceRuns("renderer:runs", []);
          this.#setSourceRuns("renderer:local-models", []);
          this.#setSourceRuns("pocket:remote", []);
          this.#setSourceRuns("pocket:local", []);
          if (this.#clearHerdrCoreSource()) {
            this.#evaluate({ immediateRelease: true });
          }
        }
        void this.reconcileNow();
      }),
      ctx.bus.on("core-modules.changed", () => {
        if (
          this.#ctx?.config
            .get()
            .coreModules?.disabledIds?.includes("terminal-workspace")
        ) {
          this.#clearHerdrCoreSettleTimer();
          this.#setSourceRuns("daemon:herdr-core", []);
          this.#evaluate({ immediateRelease: true });
        } else {
          void this.reconcileNow();
        }
      }),
    );

    if (this.#optionalPacks?.onActiveDownloadsChange) {
      this.#unsubscribe.push(
        this.#optionalPacks.onActiveDownloadsChange((packIds) => {
          this.reconcileSource(
            "optional-packs:download",
            packIds.map((id) => `optional-pack:${id}`),
          );
        }),
      );
    }

    if (this.#unifiedGateway?.onActivityChange) {
      this.#unsubscribe.push(
        this.#unifiedGateway.onActivityChange(() => {
          void this.#runExternalProbe();
        }),
      );
    }

    const handoff = this.#optional<PocketHandoffModule>("PocketHandoff");
    if (handoff?.onPowerAwakeActivityUpdated) {
      this.#unsubscribe.push(
        handoff.onPowerAwakeActivityUpdated(() => {
          this.#syncPocketHandoffSources();
          this.#evaluate();
        }),
      );
    }

    if (this.#host.battery?.onBatterySourceChange) {
      const offBattery = this.#host.battery.onBatterySourceChange(
        (onBattery) => {
          if (this.#stopped || this.#quitting) return;
          this.#batteryEpoch += 1;
          this.#battery = {
            ...this.#battery,
            onBattery,
          };
          // Low-battery pause already releases immediately inside #evaluate();
          // healthy AC/battery switches must NOT cut short idle release debounce.
          this.#evaluate();
          void this.refreshBatteryStatus(true);
        },
      );
      this.#unsubscribe.push(offBattery);
    }

    this.#evaluate();
    void this.refreshBatteryStatus(true);
    void this.#runExternalProbe();

    if (this.#reconcileIntervalMs > 0) {
      this.#reconcileTimer = setInterval(() => {
        void this.reconcileNow();
      }, this.#reconcileIntervalMs);
      this.#reconcileTimer.unref?.();
    }

    if (
      this.#gatewayPollIntervalMs > 0 &&
      (this.#unifiedGateway || this.#probeExternal)
    ) {
      this.#gatewayPollTimer = setInterval(() => {
        if (this.#stopped || this.#quitting) return;
        if (
          this.#daemonReportsGatewayActivity &&
          this.#daemonReportsLocalModelBusy &&
          !this.#probeExternal
        ) {
          return;
        }
        if (this.#configuredMode() === "off" && !this.#hasAnyOwnBlocker()) {
          return;
        }
        void this.#runExternalProbe();
      }, this.#gatewayPollIntervalMs);
      this.#gatewayPollTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#probeEpoch += 1;
    this.#clearTimers();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#runsBySource.clear();
    this.#temporarilyPaused = false;
    this.#releaseBlockerNow("stop");
    // Perform bounded retries on any blocker whose stop() transiently threw,
    // without dropping unconfirmed IDs if the OS blocker remains stuck.
    for (
      let attempt = 1;
      attempt <= 2 && this.#pendingReleaseIds.size > 0;
      attempt += 1
    ) {
      await Promise.resolve();
      this.#drainPendingReleases(`stop_retry_${String(attempt)}`);
    }
    this.#emitIfChanged();
    this.#ctx = undefined;
  }

  /**
   * Synchronous confirmed-quit cleanup hook invoked from QuitGuard's
   * `prepareQuit` (only after any busy-quit confirmation succeeds) and on
   * `process.once("exit")`. Sets the terminal quitting fence and unsubscribes
   * all listeners BEFORE releasing blockers so late shutdown events can never
   * re-acquire a lock.
   */
  forceRelease(reason = "prepare_quit"): void {
    this.#quitting = true;
    this.#probeEpoch += 1;
    this.#clearTimers();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#runsBySource.clear();
    this.#temporarilyPaused = false;
    this.#releaseBlockerNow(reason);
    if (this.#pendingReleaseIds.size > 0) {
      this.#drainPendingReleases(`${reason}_retry`);
    }
    this.#emitIfChanged();
  }

  snapshot(): PowerAwakeStateSnapshot {
    const mode = this.#configuredMode();
    const pauseOnLowBattery = this.#configuredPauseOnLowBattery();
    const activeRunCount = this.#countUniqueActiveRuns();
    const isLow = this.#isLowBattery();
    const keepOnlineActive = this.#isKeepOnlineActive();
    const battery: PowerAwakeBatterySnapshot = {
      supported: this.#battery.supported,
      onBattery: this.#battery.onBattery,
      percent: this.#battery.percent,
      isLow,
    };
    const ownBlocker = this.#inspectOwnBlockerState();
    const coveredByKeepOnline =
      !this.#stopped &&
      !this.#quitting &&
      keepOnlineActive &&
      mode === "prevent-app-suspension" &&
      activeRunCount > 0 &&
      !(pauseOnLowBattery && isLow) &&
      !this.#temporarilyPaused;

    const blocking = ownBlocker.blocking || coveredByKeepOnline;
    const blockingMode: PowerAwakeActiveBlockerMode | null = ownBlocker.blocking
      ? ownBlocker.mode
      : coveredByKeepOnline
        ? "prevent-app-suspension"
        : null;

    let effectiveState: PowerAwakeEffectiveState;
    if (ownBlocker.blocking && mode === "off") {
      // Honesty invariant: never report non-blocking while an OS blocker failed to stop.
      effectiveState = "blocking";
    } else if (mode === "off") {
      effectiveState = "off";
    } else if (blocking) {
      effectiveState = "blocking";
    } else if (activeRunCount === 0) {
      effectiveState = "idle";
    } else if (pauseOnLowBattery && isLow) {
      effectiveState = "paused_low_battery";
    } else if (this.#temporarilyPaused) {
      effectiveState = "paused_manual";
    } else {
      effectiveState = "idle";
    }
    return {
      mode,
      pauseOnLowBattery,
      lowBatteryThresholdPercent: this.#lowBatteryThresholdPercent,
      effectiveState,
      blocking,
      blockingMode,
      activeRunCount,
      temporarilyPaused: this.#temporarilyPaused,
      battery,
      debouncingRelease: this.#releaseTimer !== undefined,
      keepOnlineActive,
    };
  }

  updatePreferences(
    patch: PowerAwakePreferencesPatch,
  ): PowerAwakeStateSnapshot {
    if (!this.#ctx || this.#stopped || this.#quitting) return this.snapshot();
    const currentMode = this.#configuredMode();
    const currentPause = this.#configuredPauseOnLowBattery();
    const nextMode = patch.mode ?? currentMode;
    const nextPause = patch.pauseOnLowBattery ?? currentPause;
    this.#ctx.config.update({
      powerAwake: {
        mode: nextMode,
        pauseOnLowBattery: nextPause,
      },
    });
    if (nextMode === "off") {
      this.#probeEpoch += 1;
      this.#optional<PocketHandoffModule>(
        "PocketHandoff",
      )?.clearPowerAwakeVerifiedTasks?.();
    }
    // Mode change to "off" or enabling low-battery protection takes effect immediately.
    this.#evaluate({ immediateRelease: nextMode === "off" });
    if (currentMode === "off" && nextMode !== "off") {
      void this.#runExternalProbe();
      void this.#optional<PocketHandoffModule>(
        "PocketHandoff",
      )?.refreshPowerAwakeIfLocal?.();
    }
    if (nextPause && !currentPause) {
      void this.refreshBatteryStatus(true);
    }
    return this.snapshot();
  }

  setTemporaryPause(paused: boolean): PowerAwakeStateSnapshot {
    if (this.#stopped || this.#quitting) return this.snapshot();
    if (paused && this.#herdrCoreSettleTimer) {
      // A settling Herdr frame is only a stale placeholder. Clear it before
      // deciding whether manual pause should remain active for other sources.
      this.#clearHerdrCoreSource();
      if (this.#countUniqueActiveRuns() === 0) {
        this.#temporarilyPaused = false;
        this.#releaseBlockerNow("temporary_pause");
        this.#emitIfChanged();
        return this.snapshot();
      }
    }
    const activeRunCount = this.#countUniqueActiveRuns();
    if (paused && activeRunCount === 0 && this.#releaseTimer !== undefined) {
      // User clicked pause during the idle release debounce window: release immediately.
      this.#clearReleaseTimer();
      this.#releaseBlockerNow("temporary_pause");
      this.#emitIfChanged();
      return this.snapshot();
    }
    // Temporary pause only applies while runs are active; ignore when idle.
    const next = Boolean(paused) && activeRunCount > 0;
    if (next === this.#temporarilyPaused) {
      return this.snapshot();
    }
    this.#temporarilyPaused = next;
    this.#evaluate({ immediateRelease: true });
    return this.snapshot();
  }

  /**
   * Atomically replaces the active run IDs reported by a renderer (Web SPA)
   * with a lease TTL so renderer crashes or reloads never leak orphan locks.
   * When a modern local daemon authoritatively pushes `local_model_busy_ids`,
   * renderer-cached `local-model-download:*` entries are ignored so stale Web
   * Query caches never outlive the daemon's live state.
   */
  syncRendererActiveRuns(runIds: readonly string[]): PowerAwakeStateSnapshot {
    if (this.#stopped || this.#quitting) return this.snapshot();
    const generalIds: string[] = [];
    const localModelIds: string[] = [];
    for (const raw of runIds) {
      const id = typeof raw === "string" ? raw.trim() : "";
      if (!id) continue;
      if (id.startsWith("local-model-download:")) {
        localModelIds.push(id);
      } else {
        generalIds.push(id);
      }
    }
    this.#setSourceRuns("renderer:runs", generalIds, {
      ttlMs: this.#rendererLeaseTtlMs,
    });
    if (this.#daemonReportsLocalModelBusy) {
      this.#setSourceRuns("renderer:local-models", []);
    } else {
      this.#setSourceRuns("renderer:local-models", localModelIds, {
        ttlMs: this.#rendererLeaseTtlMs,
      });
    }
    this.#evaluate();
    return this.snapshot();
  }

  /**
   * Replaces the full snapshot of active run IDs for `source` (reconciliation).
   */
  reconcileSource(
    source: string,
    runIds: Iterable<string>,
    options?: { readonly ttlMs?: number; readonly expiresAtMs?: number | null },
  ): void {
    if (this.#stopped || this.#quitting) return;
    this.#setSourceRuns(source, runIds, options);
    this.#evaluate();
  }

  /**
   * Idempotently registers a single active run ID under `source`.
   */
  addActiveRun(
    runId: string,
    source = "manual",
    options?: { readonly ttlMs?: number; readonly expiresAtMs?: number | null },
  ): void {
    if (this.#stopped || this.#quitting) return;
    const id = runId.trim();
    if (!id) return;
    const nowMs = this.#now();
    const expiresAtMs =
      options?.expiresAtMs !== undefined
        ? options.expiresAtMs
        : options?.ttlMs !== undefined && Number.isFinite(options.ttlMs)
          ? nowMs + Math.max(0, options.ttlMs)
          : null;
    let map = this.#runsBySource.get(source);
    if (!map) {
      map = new Map<string, ActiveRunEntry>();
      this.#runsBySource.set(source, map);
    }
    if (!map.has(id) && map.size >= MAX_ACTIVE_IDS_PER_SOURCE) return;
    map.set(id, { id, source, updatedAtMs: nowMs, expiresAtMs });
    this.#evaluate();
  }

  /**
   * Idempotently removes a single active run ID from `source` (or all sources
   * if `source` is omitted).
   */
  removeActiveRun(runId: string, source?: string): void {
    if (this.#stopped || this.#quitting) return;
    const id = runId.trim();
    if (!id) return;
    if (source !== undefined) {
      const map = this.#runsBySource.get(source);
      if (!map || !map.delete(id)) return;
      if (map.size === 0) this.#runsBySource.delete(source);
    } else {
      let removed = false;
      for (const [src, map] of this.#runsBySource) {
        if (map.delete(id)) {
          removed = true;
          if (map.size === 0) this.#runsBySource.delete(src);
        }
      }
      if (!removed) return;
    }
    this.#evaluate();
  }

  /**
   * Atomically clears both general renderer runs and legacy-daemon local model
   * download leases (e.g. on renderer crash, main-frame navigation, or IPC
   * teardown) before evaluating once.
   */
  clearRendererActiveRuns(): void {
    if (this.#stopped || this.#quitting) return;
    const deletedRuns = this.#runsBySource.delete("renderer:runs");
    const deletedModels = this.#runsBySource.delete("renderer:local-models");
    if (!deletedRuns && !deletedModels) return;
    this.#evaluate();
  }

  clearSource(source: string): void {
    if (this.#stopped || this.#quitting) return;
    if (!this.#runsBySource.delete(source)) return;
    this.#evaluate();
  }

  activeRunIds(): readonly string[] {
    const unique = new Set<string>();
    for (const map of this.#runsBySource.values()) {
      for (const id of map.keys()) unique.add(id);
    }
    return [...unique];
  }

  /**
   * Updates the current battery snapshot directly (primarily for tests or
   * external battery hooks) and immediately reconciles lock state.
   */
  setBatteryReading(reading: PowerAwakeBatteryReading): void {
    if (this.#stopped || this.#quitting) return;
    this.#batteryEpoch += 1;
    this.#battery = {
      supported: Boolean(reading.supported),
      onBattery: Boolean(reading.onBattery),
      percent: clampPercent(reading.percent),
    };
    this.#lastBatteryProbeAtMs = this.#now();
    // Low-battery pause releases immediately inside #evaluate(); healthy
    // readings must not truncate an in-flight idle release debounce.
    this.#evaluate();
  }

  async refreshBatteryStatus(force = false): Promise<void> {
    if (this.#stopped || this.#quitting) return;
    const reader = this.#host.battery?.readBatteryStatus;
    if (!reader) return;
    const nowMs = this.#now();
    if (
      !force &&
      this.#batteryPollIntervalMs > 0 &&
      nowMs - this.#lastBatteryProbeAtMs < this.#batteryPollIntervalMs
    ) {
      return;
    }
    const probeEpoch = this.#batteryEpoch;
    if (this.#batteryProbeInFlight && this.#batteryProbeEpoch === probeEpoch) {
      return this.#batteryProbeInFlight;
    }
    this.#batteryProbeEpoch = probeEpoch;
    const run = Promise.resolve().then(async () => {
      try {
        const reading = await reader();
        if (
          this.#stopped ||
          this.#quitting ||
          probeEpoch !== this.#batteryEpoch
        ) {
          return;
        }
        this.#battery = {
          supported: Boolean(reading.supported),
          onBattery: Boolean(reading.onBattery),
          percent: clampPercent(reading.percent),
        };
        this.#lastBatteryProbeAtMs = this.#now();
        this.#evaluate();
      } catch {
        // Graceful fallback on unsupported platforms or probe failure.
        if (
          !this.#stopped &&
          !this.#quitting &&
          probeEpoch === this.#batteryEpoch
        ) {
          this.#lastBatteryProbeAtMs = this.#now();
        }
      } finally {
        if (this.#batteryProbeInFlight === run) {
          this.#batteryProbeInFlight = undefined;
          this.#batteryProbeEpoch = -1;
        }
      }
    });
    this.#batteryProbeInFlight = run;
    return run;
  }

  /**
   * Periodic self-check reconciliation: retries any unconfirmed blocker
   * releases, expires stale leased runs, merges all authoritative sources
   * atomically before evaluating once, and refreshes battery state when needed.
   */
  async reconcileNow(): Promise<void> {
    if (!this.#started || this.#stopped || this.#quitting || !this.#ctx) return;
    this.#drainPendingReleases("reconcile");
    this.#pruneExpiredRuns();
    const daemon = this.#optional<ComputerDaemonModule>("ComputerDaemon");
    if (daemon) {
      this.#syncDaemonSources(daemon);
    }
    this.#syncLocalServerAndDriverSources();
    this.#syncOptionalPackSources();
    this.#syncPocketHandoffSources();
    await this.#runExternalProbe({ deferEvaluate: true });
    if (this.#stopped || this.#quitting) return;
    if (
      this.#configuredPauseOnLowBattery() &&
      (this.#countUniqueActiveRuns() > 0 || this.#battery.onBattery)
    ) {
      await this.refreshBatteryStatus(false);
    }
    if (this.#stopped || this.#quitting) return;
    this.#evaluate();
  }

  #setSourceRuns(
    source: string,
    runIds: Iterable<string>,
    options?: { readonly ttlMs?: number; readonly expiresAtMs?: number | null },
  ): void {
    const nowMs = this.#now();
    const expiresAtMs =
      options?.expiresAtMs !== undefined
        ? options.expiresAtMs
        : options?.ttlMs !== undefined && Number.isFinite(options.ttlMs)
          ? nowMs + Math.max(0, options.ttlMs)
          : null;
    if (expiresAtMs !== null && expiresAtMs <= nowMs) {
      this.#runsBySource.delete(source);
      return;
    }
    const nextMap = new Map<string, ActiveRunEntry>();
    for (const raw of runIds) {
      const id = typeof raw === "string" ? raw.trim() : "";
      if (!id || nextMap.has(id)) continue;
      if (nextMap.size >= MAX_ACTIVE_IDS_PER_SOURCE) break;
      nextMap.set(id, { id, source, updatedAtMs: nowMs, expiresAtMs });
    }
    if (nextMap.size === 0) {
      this.#runsBySource.delete(source);
    } else {
      this.#runsBySource.set(source, nextMap);
    }
  }

  #setSourceEntries(
    source: string,
    entries: Iterable<{
      readonly id: string;
      readonly expiresAtMs: number | null;
    }>,
  ): void {
    const nowMs = this.#now();
    const nextMap = new Map<string, ActiveRunEntry>();
    for (const item of entries) {
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id) continue;
      if (item.expiresAtMs !== null && item.expiresAtMs <= nowMs) continue;
      const existing = nextMap.get(id);
      if (existing) {
        if (
          existing.expiresAtMs !== null &&
          (item.expiresAtMs === null || item.expiresAtMs > existing.expiresAtMs)
        ) {
          nextMap.set(id, {
            id,
            source,
            updatedAtMs: nowMs,
            expiresAtMs: item.expiresAtMs,
          });
        }
        continue;
      }
      if (nextMap.size >= MAX_ACTIVE_IDS_PER_SOURCE) break;
      nextMap.set(id, {
        id,
        source,
        updatedAtMs: nowMs,
        expiresAtMs: item.expiresAtMs,
      });
    }
    if (nextMap.size === 0) {
      this.#runsBySource.delete(source);
    } else {
      this.#runsBySource.set(source, nextMap);
    }
  }

  #optional<T extends Module>(name: string): T | undefined {
    try {
      return this.#ctx?.get<T>(name);
    } catch {
      return undefined;
    }
  }

  #configuredMode(): PowerAwakeMode {
    return this.#ctx?.config.get().powerAwake?.mode ?? DEFAULT_POWER_AWAKE_MODE;
  }

  #configuredPauseOnLowBattery(): boolean {
    return (
      this.#ctx?.config.get().powerAwake?.pauseOnLowBattery ??
      DEFAULT_POWER_AWAKE_PAUSE_ON_LOW_BATTERY
    );
  }

  #isKeepOnlineActive(): boolean {
    const powerGuard = this.#optional<PowerGuardModule>("PowerGuard");
    if (!powerGuard) return false;
    try {
      return Boolean(powerGuard.alwaysOn?.() && powerGuard.active?.());
    } catch {
      return false;
    }
  }

  #isLowBattery(): boolean {
    return (
      this.#battery.supported &&
      this.#battery.onBattery &&
      this.#battery.percent !== null &&
      this.#battery.percent < this.#lowBatteryThresholdPercent
    );
  }

  #syncDaemonSources(daemon: ComputerDaemonModule): void {
    const reportsExec = Boolean(daemon.reportsExecutingOperations?.());
    if (reportsExec) {
      this.#daemonReportsExecuting = true;
    }
    const executing =
      typeof daemon.executingOperations === "function"
        ? daemon.executingOperations()
        : daemon.running();
    this.#setSourceRuns(
      "daemon:ops",
      syntheticCountIds("daemon:op", executing),
    );
    this.#setSourceRuns(
      "daemon:model",
      syntheticCountIds("daemon:model", daemon.modelInvokes()),
    );
    const gwReqs = daemon.gatewayActiveRequests?.();
    if (typeof gwReqs === "number") {
      this.#markDaemonGatewayCapable();
      this.#setSourceRuns(
        "gateway:requests",
        syntheticCountIds("gateway:req", gwReqs),
      );
    }
    const busyModels = daemon.localModelBusyIds?.();
    if (Array.isArray(busyModels)) {
      this.#markDaemonLocalModelCapable();
      this.#setSourceRuns("renderer:local-models", []);
      this.#setSourceRuns(
        "gateway:models",
        busyModels.map((id) => `gateway:model:${id}`),
      );
    }
    const herdrIDs = daemon.herdrCoreWorkingIds?.();
    const herdrOnline = daemon.herdrCoreWatchOnline?.();
    if (herdrIDs !== undefined || herdrOnline !== undefined) {
      this.#daemonReportsHerdrCore = true;
      this.#setSourceRuns("pocket:local", []);
      this.#syncDaemonHerdrCoreSource(herdrIDs ?? [], herdrOnline);
    }
  }

  #syncDaemonHerdrCoreSource(
    workingIDs: readonly string[],
    watchOnline?: boolean,
  ): void {
    if (
      this.#optional<GatewayModeController>(
        "GatewayModeController",
      )?.isGatewayMode()
    ) {
      this.#clearHerdrCoreSource();
      return;
    }
    if (watchOnline === false) {
      if (this.#clearHerdrCoreSource()) {
        this.#evaluate({ immediateRelease: true });
      }
      return;
    }
    if (
      this.#ctx?.config
        .get()
        .coreModules?.disabledIds?.includes("terminal-workspace")
    ) {
      this.#clearHerdrCoreSettleTimer();
      this.#setSourceRuns("daemon:herdr-core", []);
      return;
    }
    const ids = workingIDs.map((id) => `herdr:${id}`);
    if (ids.length > 0) {
      this.#clearHerdrCoreSettleTimer();
      this.#setSourceRuns("daemon:herdr-core", ids);
      return;
    }
    const current = this.#runsBySource.get("daemon:herdr-core");
    if (!current || current.size === 0) return;
    if (this.#herdrCoreSettleTimer) return;
    this.#herdrCoreSettleTimer = setTimeout(() => {
      this.#herdrCoreSettleTimer = undefined;
      if (this.#stopped || this.#quitting) return;
      this.#setSourceRuns("daemon:herdr-core", []);
      this.#evaluate({ immediateRelease: true });
    }, HERDR_CORE_SETTLE_MS);
    this.#herdrCoreSettleTimer.unref?.();
  }

  #clearHerdrCoreSettleTimer(): void {
    if (!this.#herdrCoreSettleTimer) return;
    clearTimeout(this.#herdrCoreSettleTimer);
    this.#herdrCoreSettleTimer = undefined;
  }

  #clearHerdrCoreSource(): boolean {
    const hadSource =
      (this.#runsBySource.get("daemon:herdr-core")?.size ?? 0) > 0;
    this.#clearHerdrCoreSettleTimer();
    this.#setSourceRuns("daemon:herdr-core", []);
    return hadSource;
  }

  #markDaemonGatewayCapable(): void {
    if (!this.#daemonReportsGatewayActivity) {
      this.#daemonReportsGatewayActivity = true;
      this.#probeEpoch += 1;
    }
  }

  #markDaemonLocalModelCapable(): void {
    if (!this.#daemonReportsLocalModelBusy) {
      this.#daemonReportsLocalModelBusy = true;
      this.#probeEpoch += 1;
    }
  }

  #syncLocalServerAndDriverSources(): void {
    const localServer = this.#optional<LocalServerModule>("LocalServer");
    if (localServer) {
      if (typeof localServer.isBusy === "function") {
        this.#setSourceRuns(
          "local-server:busy",
          localServer.isBusy() ? ["local-server:busy"] : [],
        );
      }
      // Prefer pure in-memory backgroundModelState() to avoid periodic sync disk reads.
      const bg =
        typeof localServer.backgroundModelState === "function"
          ? localServer.backgroundModelState()
          : localServer.status?.()?.backgroundModel;
      if (bg?.state === "downloading") {
        const id = `local-server:download:${bg.model || "default"}`;
        this.#setSourceRuns("local-server:download", [id]);
      } else {
        this.#setSourceRuns("local-server:download", []);
      }
    }
    if (this.#driverUpdater) {
      this.#setSourceRuns(
        "driver-update:busy",
        this.#driverUpdater.isBusy() ? ["driver-update:busy"] : [],
      );
    }
  }

  #syncOptionalPackSources(): void {
    if (!this.#optionalPacks) return;
    const packIds = this.#optionalPacks.activeDownloadPackIds();
    this.#setSourceRuns(
      "optional-packs:download",
      packIds.map((id) => `optional-pack:${id}`),
    );
  }

  #syncPocketHandoffSources(): void {
    const gw = this.#optional<GatewayModeController>("GatewayModeController");
    if (gw?.isGatewayMode()) {
      this.#setSourceRuns("pocket:remote", []);
      this.#setSourceRuns("pocket:local", []);
      return;
    }
    const handoff = this.#optional<PocketHandoffModule>("PocketHandoff");
    if (!handoff) return;

    if (typeof handoff.powerAwakeActivity === "function") {
      const activity: PocketPowerAwakeSnapshot = handoff.powerAwakeActivity();
      if (Array.isArray(activity.remoteActiveEntries)) {
        const entries =
          activity.authenticated && activity.online
            ? activity.remoteActiveEntries.map((entry) => ({
                id: entry.id,
                expiresAtMs: Math.min(
                  entry.expiresAtMs,
                  entry.observedAtMs + this.#pocketActivityMaxAgeMs,
                ),
              }))
            : [];
        this.#setSourceEntries("pocket:remote", entries);
      } else {
        const remoteExpiresAt =
          activity.remoteObservedAtMs !== undefined
            ? activity.remoteObservedAtMs + this.#pocketActivityMaxAgeMs
            : null;
        this.#setSourceRuns(
          "pocket:remote",
          activity.authenticated &&
            activity.online &&
            activity.remoteObservedAtMs !== undefined
            ? activity.remoteActiveRunIds
            : [],
          { expiresAtMs: remoteExpiresAt },
        );
      }
      const localExpiresAt =
        activity.localObservedAtMs !== undefined
          ? activity.localObservedAtMs + this.#pocketActivityMaxAgeMs
          : null;
      this.#setSourceRuns(
        "pocket:local",
        !this.#daemonReportsHerdrCore &&
          activity.localObservedAtMs !== undefined
          ? activity.localTerminalRunIds
          : [],
        { expiresAtMs: localExpiresAt },
      );
      return;
    }

    // Fallback for test stubs implementing only `snapshot().trayActivity`.
    if (typeof handoff.snapshot !== "function") return;
    const snap = handoff.snapshot();
    const activeIds = extractActivePocketRunIds(
      snap.trayActivity?.runningItems,
    );
    const key = activeIds.join("\n");
    if (activeIds.length === 0) {
      this.#legacyPocketKey = "";
      this.#legacyPocketObservedAtMs = undefined;
      this.#setSourceRuns("pocket:remote", []);
      return;
    }
    if (key !== this.#legacyPocketKey) {
      this.#legacyPocketKey = key;
      this.#legacyPocketObservedAtMs = this.#now();
    }
    const expiresAtMs =
      this.#legacyPocketObservedAtMs !== undefined
        ? this.#legacyPocketObservedAtMs + this.#pocketActivityMaxAgeMs
        : null;
    this.#setSourceRuns("pocket:remote", activeIds, { expiresAtMs });
  }

  async #runExternalProbe(options?: {
    readonly deferEvaluate?: boolean;
  }): Promise<void> {
    if (this.#stopped || this.#quitting) return;
    if (!this.#probeExternal) {
      // Short-circuit local HTTP GET probes whenever the guard is turned off
      // or a modern local daemon already pushes authoritative gateway and
      // local model busy fields over the bridge.
      if (
        this.#configuredMode() === "off" ||
        (this.#daemonReportsGatewayActivity &&
          this.#daemonReportsLocalModelBusy)
      ) {
        this.#syncOptionalPackSources();
        if (!options?.deferEvaluate) {
          this.#evaluate();
        }
        return;
      }
    }
    if (this.#externalProbeInFlight) return this.#externalProbeInFlight;
    const probeEpoch = this.#probeEpoch;
    const isStaleProbe = (): boolean =>
      !this.#started ||
      this.#stopped ||
      this.#quitting ||
      probeEpoch !== this.#probeEpoch ||
      (!this.#probeExternal && this.#configuredMode() === "off");
    const run = Promise.resolve().then(async () => {
      try {
        if (this.#probeExternal) {
          const result = await this.#probeExternal();
          if (isStaleProbe() || !result) return;
          if (result.gatewayRequestCount !== undefined) {
            this.#setSourceRuns(
              "gateway:requests",
              syntheticCountIds("gateway:req", result.gatewayRequestCount),
              { ttlMs: this.#gatewayProbeLeaseTtlMs },
            );
          }
          if (result.activeGatewayModelIds !== undefined) {
            this.#setSourceRuns(
              "gateway:models",
              result.activeGatewayModelIds.map((id) => `gateway:model:${id}`),
              { ttlMs: this.#gatewayProbeLeaseTtlMs },
            );
          }
          if (result.activeDownloadIds !== undefined) {
            this.#setSourceRuns(
              "external:downloads",
              result.activeDownloadIds.map((id) => `download:${id}`),
              { ttlMs: this.#gatewayProbeLeaseTtlMs },
            );
          }
          if (!options?.deferEvaluate) {
            this.#evaluate();
          }
          return;
        }

        if (this.#unifiedGateway) {
          let probedStatus:
            | {
                readonly ok: true;
                readonly status: Awaited<
                  ReturnType<UnifiedGatewayBridge["getStatus"]>
                >;
              }
            | { readonly ok: false };
          if (typeof this.#unifiedGateway.probeStatus === "function") {
            probedStatus = await this.#unifiedGateway
              .probeStatus()
              .catch(() => ({ ok: false as const }));
          } else {
            probedStatus = await this.#unifiedGateway
              .getStatus()
              .then((status) =>
                status.daemonReachable
                  ? { ok: true as const, status }
                  : { ok: false as const },
              )
              .catch(() => ({ ok: false as const }));
          }
          if (isStaleProbe()) return;

          // Only mutate gateway:requests on a confirmed healthy daemon response;
          // a single transient probe failure leaves existing bounded leases
          // intact instead of dropping an active lock.
          if (probedStatus.ok && probedStatus.status.daemonReachable) {
            const activeRequests = probedStatus.status.running
              ? probedStatus.status.activeRequests
              : 0;
            if (!this.#daemonReportsGatewayActivity) {
              this.#setSourceRuns(
                "gateway:requests",
                syntheticCountIds("gateway:req", activeRequests),
                { ttlMs: this.#gatewayProbeLeaseTtlMs },
              );
            }

            // Always inspect local model downloading/loading/busy state whenever
            // the daemon is reachable—even in Full Mode with the Unified Gateway
            // HTTP listener turned off.
            if (!this.#daemonReportsLocalModelBusy) {
              let probedModels:
                | {
                    readonly ok: true;
                    readonly models: Awaited<
                      ReturnType<UnifiedGatewayBridge["listModels"]>
                    >;
                  }
                | { readonly ok: false };
              if (typeof this.#unifiedGateway.probeModels === "function") {
                probedModels = await this.#unifiedGateway
                  .probeModels()
                  .catch(() => ({ ok: false as const }));
              } else {
                probedModels = await this.#unifiedGateway
                  .listModels()
                  .then((models) => ({ ok: true as const, models }))
                  .catch(() => ({ ok: false as const }));
              }
              // Re-check epoch and modern daemon capability AFTER await so a
              // late startup probeModels response never overwrites authoritative
              // daemon local_model_busy_ids or resets paused_manual.
              if (isStaleProbe() || this.#daemonReportsLocalModelBusy) return;
              if (probedModels.ok) {
                const busyModels = probedModels.models
                  .filter(
                    (model) =>
                      model.activeRequests > 0 ||
                      model.state === "downloading" ||
                      model.state === "loading",
                  )
                  .map((model) => `gateway:model:${model.id}`);
                this.#setSourceRuns("gateway:models", busyModels, {
                  ttlMs: this.#gatewayProbeLeaseTtlMs,
                });
              }
            }
          }

          if (isStaleProbe()) return;
          // Merge in-memory optional pack downloads in the same atomic batch.
          this.#syncOptionalPackSources();

          if (!options?.deferEvaluate) {
            this.#evaluate();
          }
          return;
        }

        if (isStaleProbe()) return;
        this.#syncOptionalPackSources();
        if (!options?.deferEvaluate) {
          this.#evaluate();
        }
      } catch {
        // Best-effort probe; never destabilize guard loop.
      } finally {
        if (this.#externalProbeInFlight === run) {
          this.#externalProbeInFlight = undefined;
        }
      }
    });
    this.#externalProbeInFlight = run;
    return run;
  }

  #pruneExpiredRuns(): void {
    const nowMs = this.#now();
    for (const [source, map] of this.#runsBySource) {
      for (const [id, entry] of map) {
        if (entry.expiresAtMs !== null && entry.expiresAtMs <= nowMs) {
          map.delete(id);
        }
      }
      if (map.size === 0) {
        this.#runsBySource.delete(source);
      }
    }
  }

  #countUniqueActiveRuns(): number {
    if (this.#runsBySource.size === 0) return 0;
    const unique = new Set<string>();
    for (const map of this.#runsBySource.values()) {
      for (const id of map.keys()) unique.add(id);
    }
    return unique.size;
  }

  #probeBlockerId(id: number): BlockerProbeState {
    try {
      return this.#host.blocker.isStarted(id) ? "started" : "stopped";
    } catch {
      return "unknown";
    }
  }

  #tryStopBlockerId(id: number): boolean {
    const before = this.#probeBlockerId(id);
    if (before === "stopped") return true;
    try {
      this.#host.blocker.stop(id);
    } catch (error) {
      this.#ctx?.log.warn("power_awake.stop_failed", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    return this.#probeBlockerId(id) === "stopped";
  }

  #drainPendingReleases(reason: string): void {
    if (this.#pendingReleaseIds.size === 0) return;
    for (const id of [...this.#pendingReleaseIds.keys()]) {
      if (this.#tryStopBlockerId(id)) {
        this.#pendingReleaseIds.delete(id);
        this.#ctx?.log.info("power_awake.released", { id, reason });
      }
    }
  }

  #hasAnyOwnBlocker(): boolean {
    return (
      this.#activeBlocker !== undefined || this.#pendingReleaseIds.size > 0
    );
  }

  #inspectOwnBlockerState(): {
    readonly blocking: boolean;
    readonly mode: PowerAwakeActiveBlockerMode | null;
  } {
    let strongestMode: PowerAwakeActiveBlockerMode | null = null;
    const mergeMode = (mode: PowerAwakeActiveBlockerMode): void => {
      if (strongestMode === "prevent-display-sleep") return;
      strongestMode = mode;
    };
    if (this.#activeBlocker) {
      const state = this.#probeBlockerId(this.#activeBlocker.id);
      if (state === "stopped") {
        this.#activeBlocker = undefined;
      } else {
        mergeMode(this.#activeBlocker.mode);
      }
    }
    for (const [id, mode] of [...this.#pendingReleaseIds.entries()]) {
      const state = this.#probeBlockerId(id);
      if (state === "stopped") {
        this.#pendingReleaseIds.delete(id);
      } else {
        mergeMode(mode);
      }
    }
    return strongestMode
      ? { blocking: true, mode: strongestMode }
      : { blocking: false, mode: null };
  }

  #clearReleaseTimer(): void {
    if (!this.#releaseTimer) return;
    clearTimeout(this.#releaseTimer);
    this.#releaseTimer = undefined;
  }

  #clearTimers(): void {
    this.#clearReleaseTimer();
    this.#clearHerdrCoreSettleTimer();
    if (this.#reconcileTimer) {
      clearInterval(this.#reconcileTimer);
      this.#reconcileTimer = undefined;
    }
    if (this.#gatewayPollTimer) {
      clearInterval(this.#gatewayPollTimer);
      this.#gatewayPollTimer = undefined;
    }
  }

  #evaluate(options?: { readonly immediateRelease?: boolean }): void {
    if (this.#stopped || this.#quitting) {
      this.#drainPendingReleases("stopped");
      return;
    }
    this.#drainPendingReleases("reconcile");
    this.#pruneExpiredRuns();
    const mode = this.#configuredMode();
    const pausedByLowBattery =
      this.#configuredPauseOnLowBattery() && this.#isLowBattery();

    // A settling Herdr frame is a stale placeholder while an immediate pause
    // fence is active. Clear it before counting runs so a paused task that
    // finished cannot keep the manual-pause flag latched at zero runs.
    if (
      (mode === "off" || pausedByLowBattery || this.#temporarilyPaused) &&
      this.#herdrCoreSettleTimer
    ) {
      this.#clearHerdrCoreSource();
    }
    const activeRunCount = this.#countUniqueActiveRuns();

    // Auto-reset single-run temporary pause ONLY when the merged total active
    // run set across every source truly drops to 0.
    if (activeRunCount === 0 && this.#temporarilyPaused) {
      this.#temporarilyPaused = false;
    }

    // Immediate release conditions (zero debounce): off, low-battery pause, or manual pause.
    if (mode === "off" || pausedByLowBattery || this.#temporarilyPaused) {
      this.#clearReleaseTimer();
      this.#releaseBlockerNow(
        mode === "off"
          ? "mode_off"
          : pausedByLowBattery
            ? "low_battery"
            : "temporary_pause",
      );
      this.#emitIfChanged();
      return;
    }

    if (activeRunCount > 0) {
      this.#clearReleaseTimer();
      // When explicit "Keep Online" (`preventSleep`) already holds a
      // `prevent-app-suspension` blocker, avoid holding a duplicate same-level
      // blocker while still acquiring `prevent-display-sleep` when requested.
      if (mode === "prevent-app-suspension" && this.#isKeepOnlineActive()) {
        this.#releaseBlockerNow("dedup_keep_online");
      } else {
        this.#ensureBlocker(mode);
      }
      this.#emitIfChanged();
      return;
    }

    // activeRunCount === 0 and mode !== "off": release after debounce window.
    if (!this.#activeBlocker) {
      this.#clearReleaseTimer();
      this.#emitIfChanged();
      return;
    }

    if (options?.immediateRelease || this.#releaseDebounceMs === 0) {
      this.#clearReleaseTimer();
      this.#releaseBlockerNow("idle");
      this.#emitIfChanged();
      return;
    }

    // Keep existing blocker through debounce window; if mode changed during
    // debounce, hot-swap cleanly while debounce continues.
    if (mode === "prevent-app-suspension" && this.#isKeepOnlineActive()) {
      this.#clearReleaseTimer();
      this.#releaseBlockerNow("dedup_keep_online");
      this.#emitIfChanged();
      return;
    }
    if (this.#activeBlocker.mode !== mode) {
      this.#ensureBlocker(mode);
    }

    if (!this.#releaseTimer) {
      this.#releaseTimer = setTimeout(() => {
        this.#releaseTimer = undefined;
        if (this.#stopped || this.#quitting) return;
        this.#pruneExpiredRuns();
        if (this.#countUniqueActiveRuns() === 0) {
          this.#releaseBlockerNow("idle_debounce_elapsed");
        }
        this.#emitIfChanged();
      }, this.#releaseDebounceMs);
      this.#releaseTimer.unref?.();
    }
    this.#emitIfChanged();
  }

  #ensureBlocker(mode: PowerAwakeActiveBlockerMode): void {
    this.#drainPendingReleases("ensure_blocker");
    if (this.#activeBlocker) {
      const state = this.#probeBlockerId(this.#activeBlocker.id);
      // Reuse the existing same-mode blocker both when confirmed started AND
      // when isStarted() threw ("unknown") so persistent probe errors never
      // proliferate additional blocker IDs.
      if (state !== "stopped" && this.#activeBlocker.mode === mode) {
        return;
      }
      if (state === "stopped") {
        this.#activeBlocker = undefined;
      }
    }

    const previous = this.#activeBlocker;
    try {
      const nextId = this.#host.blocker.start(mode);
      this.#activeBlocker = { id: nextId, mode };
      if (previous && previous.id !== nextId) {
        this.#pendingReleaseIds.set(previous.id, previous.mode);
        this.#drainPendingReleases("mode_switch");
      }
      this.#ctx?.log.info("power_awake.blocking", {
        mode,
        active_runs: this.#countUniqueActiveRuns(),
        switched: previous !== undefined,
      });
    } catch (error) {
      this.#ctx?.log.warn("power_awake.start_failed", {
        mode,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #releaseBlockerNow(reason: string): void {
    if (this.#activeBlocker) {
      this.#pendingReleaseIds.set(
        this.#activeBlocker.id,
        this.#activeBlocker.mode,
      );
      this.#activeBlocker = undefined;
    }
    this.#drainPendingReleases(reason);
  }

  #emitIfChanged(): void {
    if (!this.#ctx) return;
    const next = this.snapshot();
    if (sameSnapshot(this.#lastEmitted, next)) return;
    this.#lastEmitted = next;
    this.#ctx.bus.emit("power-awake.changed", next);
  }
}
