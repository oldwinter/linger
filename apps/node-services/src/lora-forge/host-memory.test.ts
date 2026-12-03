import os from "node:os";

import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it, vi } from "vitest";

import {
  createHostMemoryProbe,
  parseDarwinVmStatAvailableBytes,
  parseLinuxMeminfoAvailableBytes,
  readAvailableHostMemoryBytes,
} from "./host-memory.js";
import { IdleGateMonitor } from "./idle-gate.js";

const GIB = 1024 ** 3;

const SAMPLE_APPLE_SILICON_VM_STAT = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                                    19661.",
  "Pages active:                                 441954.",
  "Pages inactive:                               557056.",
  "Pages speculative:                             13107.",
  "Pages throttled:                                   0.",
  "Pages wired down:                             202535.",
  '"Translation faults":                    12336811766.',
  "Pages occupied by compressor:                 231963.",
].join("\n");

const SAMPLE_INTEL_MAC_VM_STAT = [
  "Mach Virtual Memory Statistics: (page size of 4096 bytes)",
  "Pages free:                                    81920.",
  "Pages active:                                 900000.",
  "Pages inactive:                              1572864.",
  "Pages speculative:                             40960.",
  "Pages wired down:                             450000.",
].join("\n");

const SAMPLE_LINUX_MEMINFO = [
  "MemTotal:       32768000 kB",
  "MemFree:          512000 kB",
  "MemAvailable:   16384000 kB",
  "Buffers:          256000 kB",
  "Cached:         12000000 kB",
].join("\n");

describe("parseDarwinVmStatAvailableBytes", () => {
  it("sums free, inactive, and speculative pages using 16384-byte Apple Silicon pages", () => {
    const bytes = parseDarwinVmStatAvailableBytes(SAMPLE_APPLE_SILICON_VM_STAT);
    expect(bytes).toBe((19661 + 557056 + 13107) * 16384);
  });

  it("supports 4096-byte Intel macOS pages and CRLF output", () => {
    const crlf = SAMPLE_INTEL_MAC_VM_STAT.replaceAll("\n", "\r\n");
    const bytes = parseDarwinVmStatAvailableBytes(crlf);
    expect(bytes).toBe((81920 + 1572864 + 40960) * 4096);
  });

  it("treats Pages speculative as optional when omitted", () => {
    const withoutSpeculative = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                    10000.",
      "Pages inactive:                               300000.",
    ].join("\n");
    expect(parseDarwinVmStatAvailableBytes(withoutSpeculative)).toBe(
      310000 * 16384,
    );
  });

  it("returns null for malformed, incomplete, or zero-page-size output", () => {
    expect(parseDarwinVmStatAvailableBytes("")).toBeNull();
    expect(
      parseDarwinVmStatAvailableBytes(
        "Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages free: 100.\nPages inactive: 200.\n",
      ),
    ).toBeNull();
    expect(
      parseDarwinVmStatAvailableBytes(
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\n",
      ),
    ).toBeNull();
    expect(
      parseDarwinVmStatAvailableBytes(
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: not-a-number.\nPages inactive: 200.\n",
      ),
    ).toBeNull();
    expect(
      parseDarwinVmStatAvailableBytes("unexpected output without header"),
    ).toBeNull();
  });
});

describe("parseLinuxMeminfoAvailableBytes", () => {
  it("parses MemAvailable from kB into bytes", () => {
    expect(parseLinuxMeminfoAvailableBytes(SAMPLE_LINUX_MEMINFO)).toBe(
      16384000 * 1024,
    );
  });

  it("supports uppercase units, plain byte values, and zero availability", () => {
    expect(parseLinuxMeminfoAvailableBytes("MemAvailable:\t4096 KB\r\n")).toBe(
      4096 * 1024,
    );
    expect(parseLinuxMeminfoAvailableBytes("MemAvailable: 8589934592\n")).toBe(
      8589934592,
    );
    expect(parseLinuxMeminfoAvailableBytes("MemAvailable: 0 kB\n")).toBe(0);
  });

  it("returns null when MemAvailable is missing or malformed", () => {
    expect(
      parseLinuxMeminfoAvailableBytes(
        "MemTotal: 32768000 kB\nMemFree: 512000 kB\n",
      ),
    ).toBeNull();
    expect(
      parseLinuxMeminfoAvailableBytes("MemAvailable: -100 kB\n"),
    ).toBeNull();
    expect(
      parseLinuxMeminfoAvailableBytes("MemAvailable: 1024 blocks\n"),
    ).toBeNull();
    expect(parseLinuxMeminfoAvailableBytes("")).toBeNull();
  });
});

describe("createHostMemoryProbe", () => {
  it("uses vm_stat on darwin and clamps to totalMemoryBytes", async () => {
    const readDarwinVmStat = vi.fn(async () => SAMPLE_APPLE_SILICON_VM_STAT);
    const probe = createHostMemoryProbe({
      platform: "darwin",
      timeoutMs: 1200,
      cacheTtlMs: 0,
      readDarwinVmStat,
      fallbackFreeMemoryBytes: () => Math.round(0.3 * GIB),
      totalMemoryBytes: () => 24 * GIB,
    });

    const available = await probe.readAvailableMemoryBytes();
    expect(readDarwinVmStat).toHaveBeenCalledWith(1200);
    expect(available).toBe((19661 + 557056 + 13107) * 16384);

    // Clamps if page counters transiently exceed total physical RAM.
    const clampedProbe = createHostMemoryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      readDarwinVmStat: async () => SAMPLE_APPLE_SILICON_VM_STAT,
      totalMemoryBytes: () => 6 * GIB,
    });
    expect(await clampedProbe.readAvailableMemoryBytes()).toBe(6 * GIB);
  });

  it("falls back to os.freemem() when darwin vm_stat throws or returns malformed output", async () => {
    const fallbackBytes = Math.round(1.5 * GIB);
    const failedProbe = createHostMemoryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      readDarwinVmStat: async () => {
        throw new Error("ETIMEDOUT");
      },
      fallbackFreeMemoryBytes: () => fallbackBytes,
      totalMemoryBytes: () => 24 * GIB,
    });
    expect(await failedProbe.readAvailableMemoryBytes()).toBe(fallbackBytes);

    const malformedProbe = createHostMemoryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      readDarwinVmStat: async () => "garbage output",
      fallbackFreeMemoryBytes: () => fallbackBytes,
      totalMemoryBytes: () => 24 * GIB,
    });
    expect(await malformedProbe.readAvailableMemoryBytes()).toBe(fallbackBytes);
  });

  it("reads /proc/meminfo on linux and falls back on error or missing MemAvailable", async () => {
    const linuxProbe = createHostMemoryProbe({
      platform: "linux",
      cacheTtlMs: 0,
      readLinuxMeminfo: async () => SAMPLE_LINUX_MEMINFO,
      fallbackFreeMemoryBytes: () => 512 * 1024 * 1024,
      totalMemoryBytes: () => 32 * GIB,
    });
    expect(await linuxProbe.readAvailableMemoryBytes()).toBe(16384000 * 1024);

    const fallbackLinuxProbe = createHostMemoryProbe({
      platform: "linux",
      cacheTtlMs: 0,
      readLinuxMeminfo: async () => {
        throw new Error("ENOENT");
      },
      fallbackFreeMemoryBytes: () => 2 * GIB,
      totalMemoryBytes: () => 32 * GIB,
    });
    expect(await fallbackLinuxProbe.readAvailableMemoryBytes()).toBe(2 * GIB);

    const oldKernelProbe = createHostMemoryProbe({
      platform: "linux",
      cacheTtlMs: 0,
      readLinuxMeminfo: async () =>
        "MemTotal: 32768000 kB\nMemFree: 512000 kB\n",
      fallbackFreeMemoryBytes: () => 3 * GIB,
      totalMemoryBytes: () => 32 * GIB,
    });
    expect(await oldKernelProbe.readAvailableMemoryBytes()).toBe(3 * GIB);
  });

  it("uses fallbackFreeMemoryBytes directly on other platforms", async () => {
    const readDarwinVmStat = vi.fn(async () => SAMPLE_APPLE_SILICON_VM_STAT);
    const readLinuxMeminfo = vi.fn(async () => SAMPLE_LINUX_MEMINFO);
    const probe = createHostMemoryProbe({
      platform: "win32",
      cacheTtlMs: 0,
      readDarwinVmStat,
      readLinuxMeminfo,
      fallbackFreeMemoryBytes: () => 9 * GIB,
      totalMemoryBytes: () => 32 * GIB,
    });

    expect(await probe.readAvailableMemoryBytes()).toBe(9 * GIB);
    expect(readDarwinVmStat).not.toHaveBeenCalled();
    expect(readLinuxMeminfo).not.toHaveBeenCalled();
  });

  it("caches results within TTL, refreshes after expiry, and coalesces concurrent calls", async () => {
    let currentTime = 10_000;
    let callCount = 0;
    let resolveFirst: ((value: string) => void) | null = null;

    const readDarwinVmStat = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        [
          "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
          "Pages free:                                    65536.",
          "Pages inactive:                               393216.",
          "Pages speculative:                                 0.",
        ].join("\n"),
      );
    });

    const probe = createHostMemoryProbe({
      platform: "darwin",
      cacheTtlMs: 2_000,
      now: () => currentTime,
      readDarwinVmStat,
      totalMemoryBytes: () => 24 * GIB,
    });

    // Two concurrent calls share one in-flight vm_stat execution.
    const firstPromise = probe.readAvailableMemoryBytes();
    const secondPromise = probe.readAvailableMemoryBytes();
    expect(readDarwinVmStat).toHaveBeenCalledTimes(1);

    resolveFirst!(SAMPLE_APPLE_SILICON_VM_STAT);
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    const expectedFirst = (19661 + 557056 + 13107) * 16384;
    expect(first).toBe(expectedFirst);
    expect(second).toBe(expectedFirst);

    // Within 2000ms TTL, cached value is returned without re-invoking vm_stat.
    currentTime = 11_999;
    expect(await probe.readAvailableMemoryBytes()).toBe(expectedFirst);
    expect(readDarwinVmStat).toHaveBeenCalledTimes(1);

    // Once TTL expires, probe re-reads fresh memory counters.
    currentTime = 12_000;
    expect(await probe.readAvailableMemoryBytes()).toBe(
      (65536 + 393216) * 16384,
    );
    expect(readDarwinVmStat).toHaveBeenCalledTimes(2);
  });

  it("unblocks IdleGateMonitor on macOS when inactive pages provide headroom despite low os.freemem()", async () => {
    const logger = createJsonLogger({ service: "node-services", level: "off" });

    // Reproduces a 24 GiB Apple Silicon Mac with ~0.3 GiB strictly free pages
    // and ~9.0 GiB total reclaimable (free + inactive + speculative) pages.
    const healthyProbe = createHostMemoryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      readDarwinVmStat: async () => SAMPLE_APPLE_SILICON_VM_STAT,
      fallbackFreeMemoryBytes: () => Math.round(0.3 * GIB),
      totalMemoryBytes: () => 24 * GIB,
    });

    const healthyMonitor = new IdleGateMonitor({
      telemetryProvider: async () => ({
        powerSource: "ac",
        activeInferenceSlots: 0,
        activeUserSessions: 0,
        userIdleSeconds: 600,
        thermalState: "nominal",
        freeMemoryBytes: await healthyProbe.readAvailableMemoryBytes(),
        totalMemoryBytes: 24 * GIB,
        observedAt: "2026-12-04T00:00:00Z",
      }),
      logger,
    });

    const passedEvaluation = await healthyMonitor.checkNow();
    expect(passedEvaluation.permitted).toBe(true);
    expect(passedEvaluation.blockingReasons).toEqual([]);
    const memoryCheck = passedEvaluation.checks.find((c) => c.id === "memory");
    expect(memoryCheck?.passed).toBe(true);
    expect(memoryCheck?.detail).toContain("9.0 GiB free memory headroom");

    // Still holds when reclaimable memory is genuinely below the 4.0 GiB floor.
    const constrainedProbe = createHostMemoryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      readDarwinVmStat: async () =>
        [
          "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
          "Pages free:                                    16384.",
          "Pages inactive:                               147456.",
          "Pages speculative:                                 0.",
        ].join("\n"),
      fallbackFreeMemoryBytes: () => Math.round(0.25 * GIB),
      totalMemoryBytes: () => 24 * GIB,
    });

    const constrainedMonitor = new IdleGateMonitor({
      telemetryProvider: async () => ({
        powerSource: "ac",
        activeInferenceSlots: 0,
        activeUserSessions: 0,
        userIdleSeconds: 600,
        thermalState: "nominal",
        freeMemoryBytes: await constrainedProbe.readAvailableMemoryBytes(),
        totalMemoryBytes: 24 * GIB,
        observedAt: "2026-12-04T00:00:00Z",
      }),
      logger,
    });

    const heldEvaluation = await constrainedMonitor.checkNow();
    expect(heldEvaluation.permitted).toBe(false);
    expect(heldEvaluation.checks.find((c) => c.id === "memory")?.passed).toBe(
      false,
    );
    expect(
      heldEvaluation.blockingReasons.some((reason) =>
        reason.startsWith("memory:"),
      ),
    ).toBe(true);
  });

  it("reads live host memory cleanly via readAvailableHostMemoryBytes", async () => {
    const available = await readAvailableHostMemoryBytes();
    expect(Number.isSafeInteger(available)).toBe(true);
    expect(available).toBeGreaterThan(0);
    expect(available).toBeLessThanOrEqual(os.totalmem());
  });
});
