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
import type { GatewayModeController } from "./gateway-mode-controller.js";
import type { LocalServerModule } from "./local-server.js";
import type { Module, ModuleContext } from "./modules.js";
import type { OptionalPackManager } from "./optional-packs/index.js";
import type {
  LiveRunningPreviewItem,
  PocketHandoffModule,
} from "./pocket-handoff.js";
import type { UnifiedGatewayBridge } from "./unified-gateway.js";

export const DEFAULT_RELEASE_DEBOUNCE_MS = 4_000;
export const DEFAULT_RECONCILE_INTERVAL_MS = 5_000;
export const DEFAULT_BATTERY_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_RENDERER_LEASE_TTL_MS = 45_000;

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

export interface PowerAwakeLingerxOptions {
  readonly host: PowerAwakeHostApi;
  readonly releaseDebounceMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly batteryPollIntervalMs?: number;
  readonly lowBatteryThresholdPercent?: number;
  readonly rendererLeaseTtlMs?: number;
  readonly unifiedGateway?: Pick<
    UnifiedGatewayBridge,
    "getStatus" | "listModels"
  >;
  readonly optionalPacks?: Pick<OptionalPackManager, "snapshot">;
  readonly probeExternal?: () => Promise<PowerAwakeExternalProbeResult | null>;
  readonly now?: () => number;
}

interface ActiveRunEntry {
  readonly id: string;
  readonly source: string;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number | null;
}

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
  const percent = clampPercent(Number(pctMatch[1]));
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
 * Empty output (desktop PC with no battery) degrades to `supported: false`.
 */
export function parseWindowsBattery(
  stdout: string,
  fallbackOnBattery?: boolean,
): PowerAwakeBatteryReading {
  const trimmed = stdout.trim();
  if (!trimmed) return UNKNOWN_BATTERY;
  const [statusRaw, pctRaw] = trimmed.split("|");
  const percent = clampPercent(Number(pctRaw));
  if (percent === null) return UNKNOWN_BATTERY;
  const statusCode = Number(statusRaw);
  // Win32_Battery.BatteryStatus === 1 means discharging (on battery power).
  const onBattery =
    fallbackOnBattery !== undefined
      ? fallbackOnBattery
      : Number.isFinite(statusCode)
        ? statusCode === 1
        : false;
  return { supported: true, onBattery, percent };
}

/**
 * Reads battery capacity and discharging state from Linux sysfs without
 * spawning a subprocess. Desktops without a Battery entry degrade gracefully.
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
      const capRaw = await readFile(path.join(base, "capacity"), "utf8").catch(
        () => "",
      );
      const cap = clampPercent(Number(capRaw.trim()));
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
 * list while explicitly excluding items waiting for human approval or input.
 */
export function extractActivePocketRunIds(
  runningItems: readonly LiveRunningPreviewItem[] | undefined,
): readonly string[] {
  if (!Array.isArray(runningItems) || runningItems.length === 0) return [];
  const ids: string[] = [];
  for (const item of runningItems) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "task") {
      // Tasks paused awaiting human approval must NOT hold a sleep blocker.
      if (item.status === "waiting_for_approval") continue;
      ids.push(`pocket:${item.id}`);
      continue;
    }
    if (item.kind === "room") {
      ids.push(`pocket:room:${item.roomId}`);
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
 * switching without leaking blocker IDs, low-battery auto-pause (< 20% on
 * battery), single-run temporary pause with automatic zero-run reset,
 * periodic orphan self-checks, and forced release on quit.
 */
export class PowerAwakeLingerxModule implements Module {
  readonly name = "PowerAwakeGuard";
  readonly dependsOn = ["Config", "ComputerDaemon"];
  readonly startAfter = [
    "LocalServer",
    "PocketHandoff",
    "GatewayModeController",
  ];

  readonly #host: PowerAwakeHostApi;
  readonly #releaseDebounceMs: number;
  readonly #reconcileIntervalMs: number;
  readonly #batteryPollIntervalMs: number;
  readonly #lowBatteryThresholdPercent: number;
  readonly #rendererLeaseTtlMs: number;
  readonly #unifiedGateway:
    | Pick<UnifiedGatewayBridge, "getStatus" | "listModels">
    | undefined;
  readonly #optionalPacks: Pick<OptionalPackManager, "snapshot"> | undefined;
  readonly #probeExternal:
    | (() => Promise<PowerAwakeExternalProbeResult | null>)
    | undefined;
  readonly #now: () => number;

  #ctx: ModuleContext | undefined;
  #started = false;
  #stopped = false;
  #blockerId: number | undefined;
  #blockerMode: PowerAwakeActiveBlockerMode | undefined;
  #releaseTimer: NodeJS.Timeout | undefined;
  #reconcileTimer: NodeJS.Timeout | undefined;
  #temporarilyPaused = false;
  #battery: PowerAwakeBatteryReading = UNKNOWN_BATTERY;
  #lastBatteryProbeAtMs = 0;
  #batteryProbeInFlight: Promise<void> | undefined;
  #externalProbeInFlight: Promise<void> | undefined;
  #lastEmitted: PowerAwakeStateSnapshot | undefined;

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
    this.#unifiedGateway = options.unifiedGateway;
    this.#optionalPacks = options.optionalPacks;
    this.#probeExternal = options.probeExternal;
    this.#now = options.now ?? (() => Date.now());
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = true;
    this.#stopped = false;
    this.#temporarilyPaused = false;
    this.#lastEmitted = undefined;
    this.#runsBySource.clear();

    const daemon = ctx.get<ComputerDaemonModule>("ComputerDaemon");
    this.#reconcileDaemonCounts(daemon.running(), daemon.modelInvokes());
    this.#reconcileLocalServer();
    this.#reconcilePocketHandoff();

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
      ctx.bus.on("runtime.activity", (running) => {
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
      ctx.bus.on("computer.connection", (state) => {
        if (state === "disconnected" || state === "stopped") {
          this.#reconcileDaemonCounts(daemon.running(), daemon.modelInvokes());
        }
      }),
      ctx.bus.on("pocket-handoff.updated", () => {
        this.#reconcilePocketHandoff();
      }),
      ctx.bus.on("local-server.changed", () => {
        this.#reconcileLocalServer();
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
      ctx.bus.on("gateway-mode.changed", () => {
        const gw = this.#optional<GatewayModeController>(
          "GatewayModeController",
        );
        if (gw?.isGatewayMode()) {
          // Full-mode Web SPA and PocketHandoff pause in Gateway Mode; keep
          // daemon/gateway/download sources active seamlessly.
          this.clearSource("renderer:runs");
          this.clearSource("pocket:runs");
        }
        void this.reconcileNow();
      }),
    );

    if (this.#host.battery?.onBatterySourceChange) {
      const offBattery = this.#host.battery.onBatterySourceChange(
        (onBattery) => {
          this.#battery = {
            ...this.#battery,
            onBattery,
          };
          this.#evaluate({ immediateRelease: true });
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
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#clearTimers();
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#runsBySource.clear();
    this.#temporarilyPaused = false;
    this.#releaseBlockerNow("stop");
    this.#emitIfChanged();
    this.#ctx = undefined;
  }

  /**
   * Synchronous hard cleanup hook for `app.on("before-quit")` and abnormal exit
   * handlers so no orphan Electron `powerSaveBlocker` ever outlives the app.
   */
  forceRelease(reason = "before_quit"): void {
    this.#clearTimers();
    this.#runsBySource.clear();
    this.#temporarilyPaused = false;
    this.#releaseBlockerNow(reason);
    this.#emitIfChanged();
  }

  snapshot(): PowerAwakeStateSnapshot {
    const mode = this.#configuredMode();
    const pauseOnLowBattery = this.#configuredPauseOnLowBattery();
    const activeRunCount = this.#countUniqueActiveRuns();
    const isLow = this.#isLowBattery();
    const battery: PowerAwakeBatterySnapshot = {
      supported: this.#battery.supported,
      onBattery: this.#battery.onBattery,
      percent: this.#battery.percent,
      isLow,
    };
    const blocking = this.#isBlockerLive();
    let effectiveState: PowerAwakeEffectiveState;
    if (mode === "off") {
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
      blockingMode: blocking ? (this.#blockerMode ?? null) : null,
      activeRunCount,
      temporarilyPaused: this.#temporarilyPaused,
      battery,
      debouncingRelease: this.#releaseTimer !== undefined,
    };
  }

  updatePreferences(
    patch: PowerAwakePreferencesPatch,
  ): PowerAwakeStateSnapshot {
    if (!this.#ctx) return this.snapshot();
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
    // Mode change to "off" or enabling low-battery protection takes effect immediately.
    this.#evaluate({ immediateRelease: true });
    if (nextPause && !currentPause) {
      void this.refreshBatteryStatus(true);
    }
    return this.snapshot();
  }

  setTemporaryPause(paused: boolean): PowerAwakeStateSnapshot {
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
   */
  syncRendererActiveRuns(runIds: readonly string[]): PowerAwakeStateSnapshot {
    this.reconcileSource("renderer:runs", runIds, {
      ttlMs: this.#rendererLeaseTtlMs,
    });
    return this.snapshot();
  }

  /**
   * Replaces the full snapshot of active run IDs for `source` (reconciliation).
   */
  reconcileSource(
    source: string,
    runIds: Iterable<string>,
    options?: { readonly ttlMs?: number },
  ): void {
    const nowMs = this.#now();
    const expiresAtMs =
      options?.ttlMs !== undefined && Number.isFinite(options.ttlMs)
        ? nowMs + Math.max(0, options.ttlMs)
        : null;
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
    this.#evaluate();
  }

  /**
   * Idempotently registers a single active run ID under `source`.
   */
  addActiveRun(
    runId: string,
    source = "manual",
    options?: { readonly ttlMs?: number },
  ): void {
    const id = runId.trim();
    if (!id) return;
    const nowMs = this.#now();
    const expiresAtMs =
      options?.ttlMs !== undefined && Number.isFinite(options.ttlMs)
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

  clearSource(source: string): void {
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
    this.#battery = {
      supported: Boolean(reading.supported),
      onBattery: Boolean(reading.onBattery),
      percent: clampPercent(reading.percent),
    };
    this.#lastBatteryProbeAtMs = this.#now();
    this.#evaluate({ immediateRelease: true });
  }

  async refreshBatteryStatus(force = false): Promise<void> {
    if (this.#stopped) return;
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
    if (this.#batteryProbeInFlight) return this.#batteryProbeInFlight;
    const run = Promise.resolve().then(async () => {
      try {
        const reading = await reader();
        if (this.#stopped) return;
        this.#battery = {
          supported: Boolean(reading.supported),
          onBattery: Boolean(reading.onBattery),
          percent: clampPercent(reading.percent),
        };
        this.#lastBatteryProbeAtMs = this.#now();
        this.#evaluate({ immediateRelease: true });
      } catch {
        // Graceful fallback on unsupported platforms or probe failure.
        if (!this.#stopped) {
          this.#lastBatteryProbeAtMs = this.#now();
        }
      } finally {
        if (this.#batteryProbeInFlight === run) {
          this.#batteryProbeInFlight = undefined;
        }
      }
    });
    this.#batteryProbeInFlight = run;
    return run;
  }

  /**
   * Periodic self-check reconciliation: expires stale leased runs, re-syncs
   * authoritative daemon / local-server / PocketHandoff / Unified Gateway
   * sources, and refreshes battery state when needed.
   */
  async reconcileNow(): Promise<void> {
    if (!this.#started || this.#stopped || !this.#ctx) return;
    this.#pruneExpiredRuns();
    const daemon = this.#optional<ComputerDaemonModule>("ComputerDaemon");
    if (daemon) {
      this.#reconcileDaemonCounts(daemon.running(), daemon.modelInvokes());
    }
    this.#reconcileLocalServer();
    this.#reconcilePocketHandoff();
    await this.#runExternalProbe();
    if (
      this.#configuredPauseOnLowBattery() &&
      (this.#countUniqueActiveRuns() > 0 || this.#battery.onBattery)
    ) {
      await this.refreshBatteryStatus(false);
    }
    this.#evaluate();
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

  #isLowBattery(): boolean {
    return (
      this.#battery.supported &&
      this.#battery.onBattery &&
      this.#battery.percent !== null &&
      this.#battery.percent < this.#lowBatteryThresholdPercent
    );
  }

  #reconcileDaemonCounts(running: number, modelInvokes: number): void {
    this.reconcileSource("daemon:ops", syntheticCountIds("daemon:op", running));
    this.reconcileSource(
      "daemon:model",
      syntheticCountIds("daemon:model", modelInvokes),
    );
  }

  #reconcileLocalServer(): void {
    const localServer = this.#optional<LocalServerModule>("LocalServer");
    const bg = localServer?.status?.()?.backgroundModel;
    if (bg?.state === "downloading") {
      const id = `local-server:download:${bg.model || "default"}`;
      this.reconcileSource("local-server:download", [id]);
    } else {
      this.clearSource("local-server:download");
    }
  }

  #reconcilePocketHandoff(): void {
    const gw = this.#optional<GatewayModeController>("GatewayModeController");
    if (gw?.isGatewayMode()) {
      this.clearSource("pocket:runs");
      return;
    }
    const handoff = this.#optional<PocketHandoffModule>("PocketHandoff");
    if (!handoff || typeof handoff.snapshot !== "function") return;
    const activeIds = extractActivePocketRunIds(
      handoff.snapshot().trayActivity?.runningItems,
    );
    this.reconcileSource("pocket:runs", activeIds);
  }

  async #runExternalProbe(): Promise<void> {
    if (this.#stopped) return;
    if (this.#externalProbeInFlight) return this.#externalProbeInFlight;
    const run = Promise.resolve().then(async () => {
      try {
        if (this.#probeExternal) {
          const result = await this.#probeExternal();
          if (this.#stopped || !result) return;
          if (result.gatewayRequestCount !== undefined) {
            this.reconcileSource(
              "gateway:requests",
              syntheticCountIds("gateway:req", result.gatewayRequestCount),
            );
          }
          if (result.activeGatewayModelIds !== undefined) {
            this.reconcileSource(
              "gateway:models",
              result.activeGatewayModelIds.map((id) => `gateway:model:${id}`),
            );
          }
          if (result.activeDownloadIds !== undefined) {
            this.reconcileSource(
              "external:downloads",
              result.activeDownloadIds.map((id) => `download:${id}`),
            );
          }
          return;
        }

        if (this.#unifiedGateway) {
          const status = await this.#unifiedGateway
            .getStatus()
            .catch(() => undefined);
          if (this.#stopped) return;
          const activeRequests =
            status && status.running ? status.activeRequests : 0;
          this.reconcileSource(
            "gateway:requests",
            syntheticCountIds("gateway:req", activeRequests),
          );
          const gwController = this.#optional<GatewayModeController>(
            "GatewayModeController",
          );
          if (
            status?.daemonReachable &&
            (status.running || gwController?.isGatewayMode())
          ) {
            const models = await this.#unifiedGateway
              .listModels()
              .catch(() => []);
            if (this.#stopped) return;
            const busyModels = models
              .filter(
                (model) =>
                  model.activeRequests > 0 ||
                  model.state === "downloading" ||
                  model.state === "loading",
              )
              .map((model) => `gateway:model:${model.id}`);
            this.reconcileSource("gateway:models", busyModels);
          } else {
            this.clearSource("gateway:models");
          }
        }

        if (this.#optionalPacks) {
          const packs = await this.#optionalPacks
            .snapshot()
            .catch(() => undefined);
          if (this.#stopped) return;
          const downloadingPacks = (packs?.packs ?? [])
            .filter((pack) => pack.state === "downloading")
            .map((pack) => `optional-pack:${pack.id}`);
          this.reconcileSource("optional-packs:download", downloadingPacks);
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

  #isBlockerLive(): boolean {
    if (this.#blockerId === undefined) return false;
    try {
      return Boolean(this.#host.blocker.isStarted(this.#blockerId));
    } catch {
      return false;
    }
  }

  #clearReleaseTimer(): void {
    if (!this.#releaseTimer) return;
    clearTimeout(this.#releaseTimer);
    this.#releaseTimer = undefined;
  }

  #clearTimers(): void {
    this.#clearReleaseTimer();
    if (this.#reconcileTimer) {
      clearInterval(this.#reconcileTimer);
      this.#reconcileTimer = undefined;
    }
  }

  #evaluate(options?: { readonly immediateRelease?: boolean }): void {
    if (this.#stopped) return;
    this.#pruneExpiredRuns();
    const activeRunCount = this.#countUniqueActiveRuns();

    // Auto-reset single-run temporary pause as soon as all active runs finish.
    if (activeRunCount === 0 && this.#temporarilyPaused) {
      this.#temporarilyPaused = false;
    }

    const mode = this.#configuredMode();
    const pausedByLowBattery =
      this.#configuredPauseOnLowBattery() && this.#isLowBattery();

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
      // Cancel any pending idle release debounce and ensure blocker matches mode.
      this.#clearReleaseTimer();
      this.#ensureBlocker(mode);
      this.#emitIfChanged();
      return;
    }

    // activeRunCount === 0 and mode !== "off": release after debounce window.
    if (this.#blockerId === undefined) {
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
    if (this.#blockerMode !== mode) {
      this.#ensureBlocker(mode);
    }

    if (!this.#releaseTimer) {
      this.#releaseTimer = setTimeout(() => {
        this.#releaseTimer = undefined;
        if (this.#stopped) return;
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
    const live = this.#isBlockerLive();
    if (live && this.#blockerMode === mode) return;

    const previousId = this.#blockerId;
    try {
      const nextId = this.#host.blocker.start(mode);
      this.#blockerId = nextId;
      this.#blockerMode = mode;
      if (previousId !== undefined && previousId !== nextId) {
        this.#stopBlockerIdSafe(previousId);
      }
      this.#ctx?.log.info("power_awake.blocking", {
        mode,
        active_runs: this.#countUniqueActiveRuns(),
        switched: previousId !== undefined,
      });
    } catch (error) {
      this.#ctx?.log.warn("power_awake.start_failed", {
        mode,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #releaseBlockerNow(reason: string): void {
    const id = this.#blockerId;
    this.#blockerId = undefined;
    this.#blockerMode = undefined;
    if (id === undefined) return;
    this.#stopBlockerIdSafe(id);
    this.#ctx?.log.info("power_awake.released", { reason });
  }

  #stopBlockerIdSafe(id: number): void {
    try {
      if (this.#host.blocker.isStarted(id)) {
        this.#host.blocker.stop(id);
      }
    } catch (error) {
      this.#ctx?.log.warn("power_awake.stop_failed", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #emitIfChanged(): void {
    if (!this.#ctx) return;
    const next = this.snapshot();
    if (sameSnapshot(this.#lastEmitted, next)) return;
    this.#lastEmitted = next;
    this.#ctx.bus.emit("power-awake.changed", next);
  }
}
