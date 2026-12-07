import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import {
  evaluateIdleGate,
  IdleGateMonitor,
  type HostTelemetrySnapshot,
} from "./idle-gate.js";

const GIB = 1024 ** 3;

function healthyTelemetry(
  overrides?: Partial<HostTelemetrySnapshot>,
): HostTelemetrySnapshot {
  return {
    powerSource: "ac",
    batteryPercent: 100,
    activeInferenceSlots: 0,
    activeUserSessions: 0,
    userIdleSeconds: 900,
    thermalState: "nominal",
    gpuTempCelsius: 52,
    freeMemoryBytes: 12 * GIB,
    totalMemoryBytes: 32 * GIB,
    observedAt: "2026-12-02T03:00:00Z",
    ...overrides,
  };
}

describe("evaluateIdleGate", () => {
  it("permits training when AC power, idle slots, healthy thermals, and memory headroom all pass", () => {
    const result = evaluateIdleGate(healthyTelemetry());
    expect(result.permitted).toBe(true);
    expect(result.blockingReasons).toEqual([]);
    expect(result.checks.every((check) => check.passed)).toBe(true);
  });

  it("blocks training on battery, active inference slots, active user, thermal throttling, or low memory", () => {
    const battery = evaluateIdleGate(
      healthyTelemetry({ powerSource: "battery", batteryPercent: 64 }),
    );
    expect(battery.permitted).toBe(false);
    expect(battery.checks.find((c) => c.id === "power")?.passed).toBe(false);

    const busySlots = evaluateIdleGate(
      healthyTelemetry({ activeInferenceSlots: 2 }),
    );
    expect(busySlots.permitted).toBe(false);
    expect(busySlots.checks.find((c) => c.id === "idle_slots")?.passed).toBe(
      false,
    );

    const userActive = evaluateIdleGate(
      healthyTelemetry({ activeUserSessions: 1, userIdleSeconds: 20 }),
    );
    expect(userActive.permitted).toBe(false);
    expect(userActive.checks.find((c) => c.id === "user_idle")?.passed).toBe(
      false,
    );

    const hotThermal = evaluateIdleGate(
      healthyTelemetry({ thermalState: "serious" }),
    );
    expect(hotThermal.permitted).toBe(false);
    expect(hotThermal.checks.find((c) => c.id === "thermal")?.passed).toBe(
      false,
    );

    const hotGpu = evaluateIdleGate(healthyTelemetry({ gpuTempCelsius: 87 }));
    expect(hotGpu.permitted).toBe(false);
    expect(hotGpu.checks.find((c) => c.id === "thermal")?.passed).toBe(false);

    const lowMem = evaluateIdleGate(
      healthyTelemetry({ freeMemoryBytes: 2 * GIB }),
    );
    expect(lowMem.permitted).toBe(false);
    expect(lowMem.checks.find((c) => c.id === "memory")?.passed).toBe(false);
  });

  it("enforces an 8 GiB default free memory floor for unified memory safety unless explicitly overridden", () => {
    const tight24Gb = evaluateIdleGate(
      healthyTelemetry({
        freeMemoryBytes: 6 * GIB,
        totalMemoryBytes: 24 * GIB,
      }),
    );
    expect(tight24Gb.permitted).toBe(false);
    expect(tight24Gb.checks.find((c) => c.id === "memory")?.detail).toContain(
      "8.0 GiB",
    );

    const healthy24Gb = evaluateIdleGate(
      healthyTelemetry({
        freeMemoryBytes: 9 * GIB,
        totalMemoryBytes: 24 * GIB,
      }),
    );
    expect(healthy24Gb.permitted).toBe(true);

    const overridden24Gb = evaluateIdleGate(
      healthyTelemetry({
        freeMemoryBytes: 6 * GIB,
        totalMemoryBytes: 24 * GIB,
      }),
      { minFreeMemoryBytes: 6 * GIB },
    );
    expect(overridden24Gb.permitted).toBe(true);
  });

  it("fails closed on NaN, negative, inconsistent, or prototype-key telemetry values", () => {
    const nanMem = evaluateIdleGate(
      healthyTelemetry({ freeMemoryBytes: Number.NaN }),
    );
    expect(nanMem.permitted).toBe(false);
    expect(nanMem.checks.find((c) => c.id === "memory")?.passed).toBe(false);

    const impossibleMem = evaluateIdleGate(
      healthyTelemetry({
        freeMemoryBytes: 64 * GIB,
        totalMemoryBytes: 24 * GIB,
      }),
    );
    expect(impossibleMem.permitted).toBe(false);
    expect(impossibleMem.checks.find((c) => c.id === "memory")?.passed).toBe(
      false,
    );

    const protoThermal = evaluateIdleGate(
      healthyTelemetry({
        thermalState: "__proto__" as unknown as "nominal",
      }),
    );
    expect(protoThermal.permitted).toBe(false);
    expect(protoThermal.checks.find((c) => c.id === "thermal")?.passed).toBe(
      false,
    );

    const negativeSlots = evaluateIdleGate(
      healthyTelemetry({ activeInferenceSlots: -1 }),
    );
    expect(negativeSlots.permitted).toBe(false);
    expect(
      negativeSlots.checks.find((c) => c.id === "idle_slots")?.passed,
    ).toBe(false);

    const nanGpu = evaluateIdleGate(
      healthyTelemetry({ gpuTempCelsius: Number.NaN }),
    );
    expect(nanGpu.permitted).toBe(false);
    expect(nanGpu.checks.find((c) => c.id === "thermal")?.passed).toBe(false);
  });
});

describe("IdleGateMonitor", () => {
  it("aborts the active controller immediately when thermal threshold trips during polling", async () => {
    let snapshot = healthyTelemetry();
    const monitor = new IdleGateMonitor({
      telemetryProvider: () => snapshot,
      pollIntervalMs: 50,
      logger: createJsonLogger({ service: "node-services", level: "off" }),
    });

    const preflight = await monitor.checkNow();
    expect(preflight.permitted).toBe(true);

    const controller = new AbortController();
    let trippedReasons: readonly string[] = [];
    const stop = monitor.watch(controller, (evaluation) => {
      trippedReasons = evaluation.blockingReasons;
    });

    try {
      snapshot = healthyTelemetry({
        thermalState: "critical",
        gpuTempCelsius: 91,
      });
      await new Promise<void>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      expect(controller.signal.aborted).toBe(true);
      expect(
        trippedReasons.some((reason) => reason.startsWith("thermal:")),
      ).toBe(true);
    } finally {
      stop();
    }
  });
});
