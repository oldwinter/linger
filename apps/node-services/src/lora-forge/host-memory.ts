import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Default cache TTL to avoid spawning `/usr/bin/vm_stat` on rapid polls. */
export const DEFAULT_HOST_MEMORY_CACHE_TTL_MS = 2_000;

/** Default subprocess timeout for `/usr/bin/vm_stat` on macOS. */
export const DEFAULT_VM_STAT_TIMEOUT_MS = 1_500;

const DARWIN_VM_STAT_PATH = "/usr/bin/vm_stat";
const LINUX_MEMINFO_PATH = "/proc/meminfo";
const VM_STAT_MAX_BUFFER_BYTES = 64 * 1024;
const VM_STAT_PAGE_SIZE_RE = /page size of (\d+) bytes\)/;
const UNSIGNED_INT_RE = /^\d+$/;

export interface HostMemoryProbeOptions {
  /** Override host platform (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** Cache TTL in milliseconds (defaults to 2000; set 0 to disable caching). */
  readonly cacheTtlMs?: number;
  /** Timeout in milliseconds for macOS `/usr/bin/vm_stat` (defaults to 1500). */
  readonly timeoutMs?: number;
  /** Monotonic/wall clock in milliseconds (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Injectable macOS `vm_stat` reader for unit tests. */
  readonly readDarwinVmStat?: (timeoutMs: number) => Promise<string>;
  /** Injectable Linux `/proc/meminfo` reader for unit tests. */
  readonly readLinuxMeminfo?: () => Promise<string>;
  /** Fallback free memory reader (defaults to `os.freemem`). */
  readonly fallbackFreeMemoryBytes?: () => number;
  /** Total physical memory reader used for upper-bound clamping (defaults to `os.totalmem`). */
  readonly totalMemoryBytes?: () => number;
}

export interface HostMemoryProbe {
  /** Returns currently available host memory in bytes, including reclaimable pages. */
  readAvailableMemoryBytes(): Promise<number>;
}

function parseUnsignedSafeInt(raw: string): number | null {
  if (!UNSIGNED_INT_RE.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function clampAvailableBytes(bytes: number, totalMemoryBytes: number): number {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return 0;
  }
  const normalized = Math.floor(bytes);
  if (Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0) {
    return Math.min(normalized, Math.floor(totalMemoryBytes));
  }
  return normalized;
}

async function defaultReadDarwinVmStat(timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(DARWIN_VM_STAT_PATH, [], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: VM_STAT_MAX_BUFFER_BYTES,
  });
  return stdout;
}

function defaultReadLinuxMeminfo(): Promise<string> {
  return fs.readFile(LINUX_MEMINFO_PATH, "utf8");
}

/**
 * Parses macOS `/usr/bin/vm_stat` output into available memory bytes using the
 * same formula as `apps/computer/local-daemon/internal/telemetry/host_darwin.go`:
 * `(Pages free + Pages inactive + Pages speculative) * pageSize`.
 */
export function parseDarwinVmStatAvailableBytes(text: string): number | null {
  const pageSizeMatch = VM_STAT_PAGE_SIZE_RE.exec(text);
  const pageSizeRaw = pageSizeMatch?.[1];
  if (!pageSizeRaw) {
    return null;
  }
  const pageSize = parseUnsignedSafeInt(pageSizeRaw);
  if (pageSize === null || pageSize <= 0) {
    return null;
  }

  let freePages = 0;
  let inactivePages = 0;
  let speculativePages = 0;
  let hasFree = false;
  let hasInactive = false;

  for (const line of text.split(/\r?\n/u)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      continue;
    }
    const key = line
      .slice(0, colonIdx)
      .trim()
      .replace(/^"+|"+$/gu, "")
      .trim();
    const rawValue = line
      .slice(colonIdx + 1)
      .trim()
      .replace(/\.$/u, "");
    const parsed = parseUnsignedSafeInt(rawValue);
    if (parsed === null) {
      continue;
    }

    switch (key) {
      case "Pages free":
        freePages = parsed;
        hasFree = true;
        break;
      case "Pages inactive":
        inactivePages = parsed;
        hasInactive = true;
        break;
      case "Pages speculative":
        speculativePages = parsed;
        break;
      default:
        break;
    }
  }

  if (!hasFree || !hasInactive) {
    return null;
  }

  const availablePages = freePages + inactivePages + speculativePages;
  const availableBytes = availablePages * pageSize;
  if (!Number.isSafeInteger(availableBytes) || availableBytes < 0) {
    return null;
  }
  return availableBytes;
}

/**
 * Parses Linux `/proc/meminfo` for the `MemAvailable` counter and converts it
 * to bytes. Returns `null` when absent or malformed so callers can fall back.
 */
export function parseLinuxMeminfoAvailableBytes(text: string): number | null {
  for (const line of text.split(/\r?\n/u)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      continue;
    }
    const key = line.slice(0, colonIdx).trim();
    if (key !== "MemAvailable") {
      continue;
    }
    const fields = line
      .slice(colonIdx + 1)
      .trim()
      .split(/\s+/u)
      .filter((part) => part.length > 0);
    const amountRaw = fields[0];
    if (!amountRaw) {
      return null;
    }
    const amount = parseUnsignedSafeInt(amountRaw);
    if (amount === null) {
      return null;
    }

    const unit = fields[1]?.toLowerCase();
    let multiplier: number;
    if (unit === undefined || unit === "b") {
      multiplier = 1;
    } else if (unit === "kb") {
      multiplier = 1024;
    } else if (unit === "mb") {
      multiplier = 1024 * 1024;
    } else {
      return null;
    }

    const availableBytes = amount * multiplier;
    if (!Number.isSafeInteger(availableBytes) || availableBytes < 0) {
      return null;
    }
    return availableBytes;
  }
  return null;
}

/**
 * Creates an async host memory probe that reports realistic reclaimable memory
 * across platforms (`vm_stat` on macOS, `/proc/meminfo` `MemAvailable` on
 * Linux, and `os.freemem()` fallback elsewhere) with short TTL caching and
 * in-flight request coalescing.
 */
export function createHostMemoryProbe(
  options: HostMemoryProbeOptions = {},
): HostMemoryProbe {
  const platform = options.platform ?? process.platform;
  const cacheTtlMs =
    options.cacheTtlMs !== undefined && Number.isFinite(options.cacheTtlMs)
      ? Math.max(0, Math.trunc(options.cacheTtlMs))
      : DEFAULT_HOST_MEMORY_CACHE_TTL_MS;
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.trunc(options.timeoutMs)
      : DEFAULT_VM_STAT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const readDarwinVmStat = options.readDarwinVmStat ?? defaultReadDarwinVmStat;
  const readLinuxMeminfo = options.readLinuxMeminfo ?? defaultReadLinuxMeminfo;
  const fallbackFreeMemoryBytes =
    options.fallbackFreeMemoryBytes ?? (() => os.freemem());
  const totalMemoryBytes = options.totalMemoryBytes ?? (() => os.totalmem());

  let cached: { readonly bytes: number; readonly expiresAt: number } | null =
    null;
  let inFlight: Promise<number> | null = null;

  const sampleOnce = async (): Promise<number> => {
    const totalBytes = totalMemoryBytes();
    let measured: number | null = null;

    if (platform === "darwin") {
      try {
        const raw = await readDarwinVmStat(timeoutMs);
        measured = parseDarwinVmStatAvailableBytes(raw);
      } catch {
        measured = null;
      }
    } else if (platform === "linux") {
      try {
        const raw = await readLinuxMeminfo();
        measured = parseLinuxMeminfoAvailableBytes(raw);
      } catch {
        measured = null;
      }
    }

    const bytes = measured ?? fallbackFreeMemoryBytes();
    return clampAvailableBytes(bytes, totalBytes);
  };

  return {
    async readAvailableMemoryBytes(): Promise<number> {
      if (cacheTtlMs > 0 && cached !== null && now() < cached.expiresAt) {
        return cached.bytes;
      }
      if (inFlight !== null) {
        return inFlight;
      }

      const pending = sampleOnce()
        .then((bytes) => {
          if (cacheTtlMs > 0) {
            cached = { bytes, expiresAt: now() + cacheTtlMs };
          }
          return bytes;
        })
        .finally(() => {
          inFlight = null;
        });

      inFlight = pending;
      return pending;
    },
  };
}

/** Reads available host memory once without retaining a cross-call cache. */
export async function readAvailableHostMemoryBytes(
  options: HostMemoryProbeOptions = {},
): Promise<number> {
  const probe = createHostMemoryProbe({ cacheTtlMs: 0, ...options });
  return probe.readAvailableMemoryBytes();
}
