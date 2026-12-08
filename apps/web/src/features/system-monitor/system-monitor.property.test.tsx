import { cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import { MemoryPoolPanel } from "./memory-pool-panel";
import { SiliconInspectorPanel } from "./silicon-inspector-panel";
import { formatGiB, formatInteger } from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import type {
  SystemTelemetryHardware,
  SystemTelemetryInference,
  SystemTelemetryMemory,
} from "./system-monitor-queries";

// Covers commits:
// - 9fcc94042 (memory-pool-three-mode-host-fallback)
// - ecca72544 (discrete-vram-segment-conservation, silicon-inspector-power-fallback-and-smt-label)

const GIB = 1024 ** 3;

function makeInference(): SystemTelemetryInference {
  return {
    kv_cache_tokens_capacity: 0,
    kv_cache_used_pct: null,
    loaded_models: [],
    queue_depth: 0,
    requests_per_min: 0,
    tokens_per_sec: 0,
  } as unknown as SystemTelemetryInference;
}

function makeHardware(
  overrides: Omit<
    Partial<SystemTelemetryHardware>,
    "cpu" | "memory" | "power"
  > & {
    cpu?: Partial<SystemTelemetryHardware["cpu"]>;
    memory?: Partial<SystemTelemetryMemory>;
    power?: Partial<SystemTelemetryHardware["power"]>;
  } = {},
): SystemTelemetryHardware {
  const { cpu, memory, power, ...rest } = overrides;
  return {
    architecture: "uma",
    chip_name: "Test Silicon",
    cpu: {
      clusters: [],
      load_pct: 20,
      logical_threads: 8,
      total_cores: 8,
      ...cpu,
    },
    disk: { free_bytes: 100 * GIB, model_cache_bytes: 5 * GIB },
    gpu: { freq_mhz: null, util_pct: 10 },
    gpu_core_count: 16,
    memory: {
      active_apps_bytes: 4 * GIB,
      compressed_bytes: 1 * GIB,
      compute_buffer_bytes: 1 * GIB,
      free_headroom_bytes: 8 * GIB,
      kv_cache_bytes: 1 * GIB,
      memory_pressure: "normal",
      model_weights_bytes: 4 * GIB,
      os_wired_bytes: 2 * GIB,
      system_ram_available_bytes: 16 * GIB,
      system_ram_total_bytes: 32 * GIB,
      system_ram_used_bytes: 16 * GIB,
      total_bytes: 32 * GIB,
      used_bytes: 16 * GIB,
      vram_total_bytes: null,
      vram_used_bytes: null,
      ...memory,
    },
    os_label: "macOS",
    power: {
      ane_w: null,
      cpu_w: null,
      gpu_w: null,
      limit_w: null,
      package_w: null,
      ...power,
    },
    thermal: {
      cpu_speed_limit_pct: null,
      fan_max_rpm: null,
      fan_pct: null,
      fan_rpm: null,
      gpu_temp_c: 55,
      soc_temp_c: null,
      state: "nominal",
      throttle_temp_c: 100,
      throttling: false,
    },
    ...rest,
  } as unknown as SystemTelemetryHardware;
}

describe("MemoryPoolPanel three-mode host fallback and discrete VRAM conservation [9fcc94042, ecca72544]", () => {
  afterEach(() => {
    cleanup();
  });

  it("classifies uma / discrete / host modes accurately and renders mode-specific segments and HostSystemRamBar", () => {
    const inference = makeInference();

    fc.assert(
      fc.property(
        fc.constantFrom("uma" as const, "discrete" as const, "host" as const),
        fc.oneof(
          fc.constant(null),
          fc.constant(0),
          fc.integer({ min: 4, max: 48 }).map((g) => g * GIB),
        ),
        fc.constantFrom(0, 2 * GIB),
        fc.constantFrom(0, 1 * GIB),
        (architecture, vramTotal, osWired, compressed) => {
          cleanup();
          const hardware = makeHardware({
            architecture,
            memory: {
              compressed_bytes: compressed,
              os_wired_bytes: osWired,
              system_ram_total_bytes: 64 * GIB,
              vram_total_bytes: vramTotal,
              vram_used_bytes: vramTotal ? Math.floor(vramTotal / 2) : 0,
            },
          });

          const { container } = render(
            <MemoryPoolPanel hardware={hardware} inference={inference} />,
          );

          const effectiveMode: "uma" | "discrete" | "host" =
            architecture === "uma"
              ? "uma"
              : architecture === "discrete" && (vramTotal ?? 0) > 0
                ? "discrete"
                : "host";

          const heading = container.querySelector("h2")?.textContent;
          const expectedHeading =
            effectiveMode === "uma"
              ? translate(m.unifiedMemoryTitle)
              : effectiveMode === "discrete"
                ? translate(m.discreteVramTitle)
                : translate(m.systemMemoryTitle);
          expect(heading).toBe(expectedHeading);

          const hostRamBar = container.querySelector(
            "[data-discrete-host-ram]",
          );
          expect(Boolean(hostRamBar)).toBe(effectiveMode === "discrete");

          const textContent = container.textContent ?? "";
          const otherGpuLabel = translate(m.segmentOtherGpu);
          const wiredLabel = translate(m.segmentWired);
          const compressedLabel = translate(m.segmentCompressed);

          expect(textContent.includes(otherGpuLabel)).toBe(
            effectiveMode === "discrete",
          );
          if (effectiveMode === "uma") {
            expect(textContent.includes(wiredLabel)).toBe(true);
            expect(textContent.includes(compressedLabel)).toBe(true);
          } else if (effectiveMode === "host") {
            expect(textContent.includes(wiredLabel)).toBe(osWired > 0);
            expect(textContent.includes(compressedLabel)).toBe(compressed > 0);
          } else {
            expect(textContent.includes(wiredLabel)).toBe(false);
            expect(textContent.includes(compressedLabel)).toBe(false);
          }
        },
      ),
      { numRuns: 24 },
    );
  });

  it("clamps discrete primaryUsed to [0, vram_total_bytes] and conserves VRAM segments", () => {
    const inference = makeInference();

    fc.assert(
      fc.property(
        fc.integer({ min: 8, max: 48 }),
        fc.integer({ min: 0, max: 64 }),
        fc.option(fc.integer({ min: 0, max: 64 }), { nil: null }),
        fc.integer({ min: 0, max: 16 }),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 4 }),
        (totalGb, usedGb, vramUsedGb, weightsGb, kvGb, computeGb) => {
          cleanup();
          const primaryTotal = totalGb * GIB;
          const usedBytes = usedGb * GIB;
          const vramUsedBytes = vramUsedGb === null ? null : vramUsedGb * GIB;
          const weightsBytes = weightsGb * GIB;
          const kvBytes = kvGb * GIB;
          const computeBytes = computeGb * GIB;

          const hardware = makeHardware({
            architecture: "discrete",
            memory: {
              compute_buffer_bytes: computeBytes,
              kv_cache_bytes: kvBytes,
              model_weights_bytes: weightsBytes,
              used_bytes: usedBytes,
              vram_total_bytes: primaryTotal,
              vram_used_bytes: vramUsedBytes,
            },
          });

          const { container } = render(
            <MemoryPoolPanel hardware={hardware} inference={inference} />,
          );

          const expectedPrimaryUsed = Math.min(
            primaryTotal,
            Math.max(usedBytes, vramUsedBytes ?? 0),
          );
          const modelTotal = weightsBytes + kvBytes + computeBytes;
          const expectedOtherGpu = Math.max(
            0,
            expectedPrimaryUsed - modelTotal,
          );
          const expectedAllocated = Math.min(
            primaryTotal,
            modelTotal + expectedOtherGpu,
          );
          const expectedFreeVram = Math.max(
            0,
            primaryTotal - expectedAllocated,
          );

          expect(expectedAllocated + expectedFreeVram).toBe(primaryTotal);
          expect(expectedOtherGpu).toBeGreaterThanOrEqual(0);
          expect(expectedFreeVram).toBeGreaterThanOrEqual(0);

          const summaryText = container.querySelector("p")?.textContent ?? "";
          expect(summaryText).toContain(
            translate(m.memoryUsedOfTotal, {
              total: formatGiB(primaryTotal, "en"),
              used: formatGiB(expectedPrimaryUsed, "en"),
            }),
          );

          // Verify legend pills display exact conserved Other GPU & Free VRAM GiB figures
          const legendButtons = [...container.querySelectorAll("button")];
          const otherGpuBtn = legendButtons.find((btn) =>
            btn.textContent?.includes(translate(m.segmentOtherGpu)),
          );
          const freeVramBtn = legendButtons.find((btn) =>
            btn.textContent?.includes(translate(m.segmentFreeVram)),
          );
          expect(otherGpuBtn?.textContent).toContain(
            formatGiB(expectedOtherGpu, "en"),
          );
          expect(freeVramBtn?.textContent).toContain(
            formatGiB(expectedFreeVram, "en"),
          );
        },
      ),
      { numRuns: 24 },
    );
  });
});

describe("SiliconInspectorPanel power fallback and SMT CPU label [ecca72544]", () => {
  afterEach(() => {
    cleanup();
  });

  it("falls back from package_w to gpu_w, clamps power progressbar pct to [0, 100], and formats SMT cores+threads", () => {
    const inference = makeInference();

    fc.assert(
      fc.property(
        fc.option(fc.double({ min: 0, max: 400, noNaN: true }), { nil: null }),
        fc.option(fc.double({ min: 0, max: 400, noNaN: true }), { nil: null }),
        fc.oneof(
          fc.constant(null),
          fc.constant(0),
          fc.double({ min: 10, max: 350, noNaN: true }),
        ),
        fc.integer({ min: 0, max: 32 }),
        fc.option(fc.integer({ min: 0, max: 64 }), { nil: null }),
        (packageW, gpuW, limitW, totalCores, logicalThreads) => {
          cleanup();
          const hardware = makeHardware({
            cpu: {
              logical_threads: logicalThreads,
              total_cores: totalCores,
            },
            power: {
              gpu_w: gpuW,
              limit_w: limitW,
              package_w: packageW,
            },
          });

          const { container } = render(
            <SiliconInspectorPanel
              hardware={hardware}
              inference={inference}
              verbose={false}
            />,
          );

          const text = container.textContent ?? "";

          // Power fallback: package_w wins; gpu_w fallback iff package_w == null && gpu_w != null
          const hasPackage = packageW !== null;
          const hasGpuFallback = !hasPackage && gpuW !== null;
          const activePowerW = hasPackage
            ? packageW
            : hasGpuFallback
              ? gpuW
              : null;
          const expectedPowerLabel = hasGpuFallback
            ? translate(m.meterGpuPower)
            : translate(m.meterPackagePower);
          expect(text).toContain(expectedPowerLabel);

          if (activePowerW !== null) {
            expect(text).toContain(`${activePowerW.toFixed(1)}`);
          }

          const powerBar = container.querySelector(
            `[role="progressbar"][aria-label="${expectedPowerLabel}"]`,
          );
          if (activePowerW !== null && limitW !== null && limitW > 0) {
            expect(powerBar).not.toBeNull();
            const valNow = Number(powerBar?.getAttribute("aria-valuenow"));
            expect(valNow).toBeGreaterThanOrEqual(0);
            expect(valNow).toBeLessThanOrEqual(100);
          } else {
            expect(powerBar).toBeNull();
          }

          // SMT CPU label: cores+threads iff total_cores > 0 && (logical_threads ?? 0) > total_cores
          const expectedCpuLabel =
            totalCores > 0
              ? logicalThreads !== null && logicalThreads > totalCores
                ? translate(m.meterCpuLoadCoresThreads, {
                    cores: formatInteger(totalCores, "en"),
                    threads: formatInteger(logicalThreads, "en"),
                  })
                : translate(m.meterCpuLoad, {
                    cores: formatInteger(totalCores, "en"),
                  })
              : translate(m.meterCpuLoadSimple);
          expect(text).toContain(expectedCpuLabel);
        },
      ),
      { numRuns: 24 },
    );
  });
});
