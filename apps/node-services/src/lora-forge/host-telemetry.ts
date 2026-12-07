import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { createHostMemoryProbe, type HostMemoryProbe } from "./host-memory.js";
import type { HostTelemetrySnapshot } from "./idle-gate.js";
import type { PowerSourceState, ThermalState } from "./types.js";

const execFileAsync = promisify(execFile);

/** Default cache TTL to avoid spawning OS telemetry commands on rapid polls. */
export const DEFAULT_HOST_TELEMETRY_CACHE_TTL_MS = 2_000;

/** Default subprocess timeout for macOS `pmset` and `ioreg` probes. */
export const DEFAULT_TELEMETRY_COMMAND_TIMEOUT_MS = 1_500;

const DARWIN_PMSET_PATH = "/usr/bin/pmset";
const DARWIN_IOREG_PATH = "/usr/sbin/ioreg";
const LINUX_POWER_SUPPLY_DIR = "/sys/class/power_supply";
const LINUX_THERMAL_DIR = "/sys/class/thermal";
const COMMAND_MAX_BUFFER_BYTES = 256 * 1024;
const NANOSECONDS_PER_SECOND = 1_000_000_000;

const DARWIN_POWER_SOURCE_RE = /Now drawing from '([^']+)'/iu;
const DARWIN_BATTERY_PERCENT_RE = /\b(\d{1,3})%/u;
const DARWIN_HID_IDLE_TIME_RE = /"HIDIdleTime"\s*=\s*(\d+)/u;
const DARWIN_CPU_SPEED_LIMIT_RE = /CPU_Speed_Limit\s*=\s*(\d+)/iu;
const DARWIN_THERMAL_LEVEL_RE = /Thermal_Level\s*=\s*(\d+)/iu;
const DARWIN_PERF_WARNING_RE = /Performance_Warning_Level\s*=\s*(\d+)/iu;
const DARWIN_NO_THERMAL_WARNING_RE =
  /No thermal warning level has been recorded/iu;

export interface ParsedPowerSource {
  readonly powerSource: PowerSourceState;
  readonly batteryPercent?: number;
}

export interface ParsedLinuxThermal {
  readonly thermalState: ThermalState;
  readonly gpuTempCelsius?: number;
}

export interface HostTelemetryProbeOptions {
  /** Override host platform (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Cache TTL in milliseconds (defaults to 2000; set 0 to disable caching). */
  readonly cacheTtlMs?: number;
  /** Subprocess timeout in milliseconds for macOS probes (defaults to 1500). */
  readonly timeoutMs?: number;
  /** Wall clock in milliseconds (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Host memory probe used to report reclaimable memory headroom. */
  readonly memoryProbe?: HostMemoryProbe;
  /** Total physical memory reader in bytes (defaults to `os.totalmem`). */
  readonly totalMemoryBytes?: () => number;
  /** Live active interactive local inference slot counter (defaults to 0). */
  readonly getActiveInferenceSlots?: () => number;
  /** Injectable macOS `pmset -g batt` reader for unit tests. */
  readonly readDarwinPower?: (timeoutMs: number) => Promise<string>;
  /** Injectable macOS `ioreg -c IOHIDSystem -d 4` reader for unit tests. */
  readonly readDarwinHidIdle?: (timeoutMs: number) => Promise<string>;
  /** Injectable macOS `pmset -g therm` reader for unit tests. */
  readonly readDarwinThermal?: (timeoutMs: number) => Promise<string>;
  /** Injectable Linux power supply probe for unit tests. */
  readonly readLinuxPower?: () => Promise<ParsedPowerSource>;
  /** Injectable Linux thermal probe for unit tests. */
  readonly readLinuxThermal?: () => Promise<ParsedLinuxThermal>;
  /** Optional platform user idle seconds reader override for non-macOS hosts. */
  readonly readUserIdleSeconds?: () => Promise<number | null>;
}

export interface HostTelemetryProbe {
  /** Samples live host power, HID idle, thermal, inference load, and memory state. */
  readSnapshot(): Promise<HostTelemetrySnapshot>;
}

function parseNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/u.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

/**
 * Parses `/usr/bin/pmset -g batt` output into AC/battery state and optional
 * charge percentage. Returns `unknown` when the power source header is absent.
 */
export function parseDarwinPowerSource(text: string): ParsedPowerSource {
  const sourceMatch = DARWIN_POWER_SOURCE_RE.exec(text);
  const rawSource = sourceMatch?.[1]?.trim().toLowerCase();
  let powerSource: PowerSourceState = "unknown";
  if (rawSource === "ac power") {
    powerSource = "ac";
  } else if (rawSource === "battery power") {
    powerSource = "battery";
  }

  const pctMatch = DARWIN_BATTERY_PERCENT_RE.exec(text);
  const parsedPct = pctMatch?.[1] ? parseNonNegativeInt(pctMatch[1]) : null;
  if (parsedPct !== null && parsedPct <= 100) {
    return { powerSource, batteryPercent: parsedPct };
  }
  return { powerSource };
}

/**
 * Parses `/usr/sbin/ioreg -c IOHIDSystem -d 4` output for `HIDIdleTime`
 * (nanoseconds) and converts it to whole seconds. Returns `null` if absent.
 */
export function parseDarwinIdleSeconds(text: string): number | null {
  const match = DARWIN_HID_IDLE_TIME_RE.exec(text);
  const raw = match?.[1];
  if (!raw) {
    return null;
  }
  const nanos = parseNonNegativeInt(raw);
  if (nanos === null) {
    return null;
  }
  return Math.floor(nanos / NANOSECONDS_PER_SECOND);
}

/**
 * Parses `/usr/bin/pmset -g therm` output into a discrete thermal level.
 * Returns `null` when output is unrecognizable so callers fail closed.
 */
export function parseDarwinThermalState(text: string): ThermalState | null {
  const speedMatch = DARWIN_CPU_SPEED_LIMIT_RE.exec(text);
  if (speedMatch?.[1]) {
    const speedLimit = parseNonNegativeInt(speedMatch[1]);
    if (speedLimit !== null) {
      if (speedLimit < 70) return "critical";
      if (speedLimit < 90) return "serious";
      if (speedLimit < 100) return "fair";
      return "nominal";
    }
  }

  const thermalLevelMatch = DARWIN_THERMAL_LEVEL_RE.exec(text);
  if (thermalLevelMatch?.[1]) {
    const level = parseNonNegativeInt(thermalLevelMatch[1]);
    if (level !== null) {
      if (level >= 100) return "critical";
      if (level >= 50) return "serious";
      if (level > 0) return "fair";
      return "nominal";
    }
  }

  const perfWarningMatch = DARWIN_PERF_WARNING_RE.exec(text);
  if (perfWarningMatch?.[1]) {
    const level = parseNonNegativeInt(perfWarningMatch[1]);
    if (level !== null) {
      if (level >= 100) return "critical";
      if (level >= 50) return "serious";
      if (level > 0) return "fair";
      return "nominal";
    }
  }

  if (DARWIN_NO_THERMAL_WARNING_RE.test(text)) {
    return "nominal";
  }

  return null;
}

/** Parses Linux `/sys/class/power_supply/<ac>/online` into a power source state. */
export function parseLinuxPowerOnline(raw: string): PowerSourceState {
  const trimmed = raw.trim();
  if (trimmed === "1") return "ac";
  if (trimmed === "0") return "battery";
  return "unknown";
}

async function defaultReadDarwinPower(timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(DARWIN_PMSET_PATH, ["-g", "batt"], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: COMMAND_MAX_BUFFER_BYTES,
  });
  return stdout;
}

async function defaultReadDarwinHidIdle(timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(
    DARWIN_IOREG_PATH,
    ["-c", "IOHIDSystem", "-d", "4"],
    {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: COMMAND_MAX_BUFFER_BYTES,
    },
  );
  return stdout;
}

async function defaultReadDarwinThermal(timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(DARWIN_PMSET_PATH, ["-g", "therm"], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: COMMAND_MAX_BUFFER_BYTES,
  });
  return stdout;
}

async function defaultReadLinuxPower(): Promise<ParsedPowerSource> {
  let entries: string[];
  try {
    entries = await fs.readdir(LINUX_POWER_SUPPLY_DIR);
  } catch {
    return { powerSource: "unknown" };
  }

  let powerSource: PowerSourceState = "unknown";
  let batteryPercent: number | undefined;

  for (const name of entries) {
    const supplyDir = path.join(LINUX_POWER_SUPPLY_DIR, name);
    let supplyType: string;
    try {
      supplyType = (
        await fs.readFile(path.join(supplyDir, "type"), "utf8")
      ).trim();
    } catch {
      continue;
    }

    if (supplyType === "Mains") {
      try {
        const online = await fs.readFile(
          path.join(supplyDir, "online"),
          "utf8",
        );
        const parsed = parseLinuxPowerOnline(online);
        if (parsed === "ac") {
          powerSource = "ac";
        } else if (parsed === "battery" && powerSource === "unknown") {
          powerSource = "battery";
        }
      } catch {
        // Ignore unreadable mains device and continue scanning.
      }
    } else if (supplyType === "Battery" && batteryPercent === undefined) {
      try {
        const rawCap = (
          await fs.readFile(path.join(supplyDir, "capacity"), "utf8")
        ).trim();
        const cap = parseNonNegativeInt(rawCap);
        if (cap !== null && cap <= 100) {
          batteryPercent = cap;
        }
      } catch {
        // Ignore unreadable battery capacity.
      }
    }
  }

  return batteryPercent !== undefined
    ? { powerSource, batteryPercent }
    : { powerSource };
}

async function defaultReadLinuxThermal(): Promise<ParsedLinuxThermal> {
  let entries: string[];
  try {
    entries = await fs.readdir(LINUX_THERMAL_DIR);
  } catch {
    return { thermalState: "serious" };
  }

  let maxTempC: number | null = null;
  for (const entry of entries) {
    if (!entry.startsWith("thermal_zone")) {
      continue;
    }
    try {
      const raw = (
        await fs.readFile(path.join(LINUX_THERMAL_DIR, entry, "temp"), "utf8")
      ).trim();
      const milliC = Number(raw);
      if (Number.isFinite(milliC) && milliC > 0 && milliC < 200_000) {
        const tempC = milliC / 1000;
        if (maxTempC === null || tempC > maxTempC) {
          maxTempC = tempC;
        }
      }
    } catch {
      // Ignore unreadable thermal zone.
    }
  }

  if (maxTempC === null) {
    return { thermalState: "serious" };
  }
  const roundedC = Math.round(maxTempC * 10) / 10;
  if (roundedC >= 90) {
    return { thermalState: "critical", gpuTempCelsius: roundedC };
  }
  if (roundedC >= 80) {
    return { thermalState: "serious", gpuTempCelsius: roundedC };
  }
  if (roundedC >= 70) {
    return { thermalState: "fair", gpuTempCelsius: roundedC };
  }
  return { thermalState: "nominal", gpuTempCelsius: roundedC };
}

/**
 * Creates a fail-closed host telemetry probe for the LoRA Forge idle gate.
 * On macOS it queries real AC/battery state (`pmset -g batt`), console HID
 * idle time (`ioreg -c IOHIDSystem`), thermal throttling (`pmset -g therm`),
 * reclaimable memory (`vm_stat`), and active local inference slots. Any probe
 * error or unsupported sensor fails closed so training never runs unsafely.
 */
export function createHostTelemetryProbe(
  options: HostTelemetryProbeOptions = {},
): HostTelemetryProbe {
  const platform = options.platform ?? process.platform;
  const cacheTtlMs =
    options.cacheTtlMs !== undefined && Number.isFinite(options.cacheTtlMs)
      ? Math.max(0, Math.trunc(options.cacheTtlMs))
      : DEFAULT_HOST_TELEMETRY_CACHE_TTL_MS;
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.trunc(options.timeoutMs)
      : DEFAULT_TELEMETRY_COMMAND_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const memoryProbe =
    options.memoryProbe ??
    createHostMemoryProbe({ platform, cacheTtlMs, timeoutMs, now });
  const totalMemoryBytes = options.totalMemoryBytes ?? (() => os.totalmem());
  const getActiveInferenceSlots = options.getActiveInferenceSlots ?? (() => 0);
  const readDarwinPower = options.readDarwinPower ?? defaultReadDarwinPower;
  const readDarwinHidIdle =
    options.readDarwinHidIdle ?? defaultReadDarwinHidIdle;
  const readDarwinThermal =
    options.readDarwinThermal ?? defaultReadDarwinThermal;
  const readLinuxPower = options.readLinuxPower ?? defaultReadLinuxPower;
  const readLinuxThermal = options.readLinuxThermal ?? defaultReadLinuxThermal;
  const readUserIdleSeconds = options.readUserIdleSeconds;

  let cached: {
    readonly snapshot: HostTelemetrySnapshot;
    readonly expiresAt: number;
  } | null = null;
  let inFlight: Promise<HostTelemetrySnapshot> | null = null;

  const sampleOnce = async (): Promise<HostTelemetrySnapshot> => {
    const rawSlots = getActiveInferenceSlots();
    const activeInferenceSlots =
      Number.isFinite(rawSlots) && rawSlots >= 0 ? Math.trunc(rawSlots) : 1;
    const totalBytes = totalMemoryBytes();

    if (platform === "darwin") {
      const [powerResult, idleResult, thermalResult, freeMemoryBytes] =
        await Promise.all([
          readDarwinPower(timeoutMs)
            .then((text) => parseDarwinPowerSource(text))
            .catch((): ParsedPowerSource => ({ powerSource: "unknown" })),
          readDarwinHidIdle(timeoutMs)
            .then((text) => parseDarwinIdleSeconds(text))
            .catch(() => null),
          readDarwinThermal(timeoutMs)
            .then((text) => parseDarwinThermalState(text))
            .catch(() => null),
          memoryProbe.readAvailableMemoryBytes(),
        ]);

      return {
        powerSource: powerResult.powerSource,
        ...(powerResult.batteryPercent !== undefined
          ? { batteryPercent: powerResult.batteryPercent }
          : {}),
        activeInferenceSlots,
        activeUserSessions: 1,
        userIdleSeconds: idleResult ?? 0,
        thermalState: thermalResult ?? "serious",
        freeMemoryBytes,
        totalMemoryBytes: totalBytes,
        observedAt: new Date(now()).toISOString(),
      };
    }

    if (platform === "linux") {
      const [powerResult, thermalResult, idleSeconds, freeMemoryBytes] =
        await Promise.all([
          readLinuxPower().catch(
            (): ParsedPowerSource => ({ powerSource: "unknown" }),
          ),
          readLinuxThermal().catch(
            (): ParsedLinuxThermal => ({
              thermalState: "serious",
            }),
          ),
          readUserIdleSeconds
            ? readUserIdleSeconds().catch(() => null)
            : Promise.resolve(null),
          memoryProbe.readAvailableMemoryBytes(),
        ]);

      return {
        powerSource: powerResult.powerSource,
        ...(powerResult.batteryPercent !== undefined
          ? { batteryPercent: powerResult.batteryPercent }
          : {}),
        activeInferenceSlots,
        activeUserSessions: 1,
        userIdleSeconds:
          idleSeconds !== null &&
          Number.isFinite(idleSeconds) &&
          idleSeconds >= 0
            ? Math.floor(idleSeconds)
            : 0,
        thermalState: thermalResult.thermalState,
        ...(thermalResult.gpuTempCelsius !== undefined
          ? { gpuTempCelsius: thermalResult.gpuTempCelsius }
          : {}),
        freeMemoryBytes,
        totalMemoryBytes: totalBytes,
        observedAt: new Date(now()).toISOString(),
      };
    }

    const freeMemoryBytes = await memoryProbe.readAvailableMemoryBytes();
    const idleSeconds = readUserIdleSeconds
      ? await readUserIdleSeconds().catch(() => null)
      : null;

    return {
      powerSource: "unknown",
      activeInferenceSlots,
      activeUserSessions: 1,
      userIdleSeconds:
        idleSeconds !== null && Number.isFinite(idleSeconds) && idleSeconds >= 0
          ? Math.floor(idleSeconds)
          : 0,
      thermalState: "serious",
      freeMemoryBytes,
      totalMemoryBytes: totalBytes,
      observedAt: new Date(now()).toISOString(),
    };
  };

  return {
    async readSnapshot(): Promise<HostTelemetrySnapshot> {
      if (cacheTtlMs > 0 && cached !== null && now() < cached.expiresAt) {
        return cached.snapshot;
      }
      if (inFlight !== null) {
        return inFlight;
      }

      const pending = sampleOnce()
        .then((snapshot) => {
          if (cacheTtlMs > 0) {
            cached = { snapshot, expiresAt: now() + cacheTtlMs };
          }
          return snapshot;
        })
        .finally(() => {
          inFlight = null;
        });

      inFlight = pending;
      return pending;
    },
  };
}
