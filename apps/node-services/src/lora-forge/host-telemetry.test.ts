import { describe, expect, it, vi } from "vitest";

import {
  createHostTelemetryProbe,
  parseDarwinIdleSeconds,
  parseDarwinPowerSource,
  parseDarwinThermalState,
  parseLinuxPowerOnline,
} from "./host-telemetry.js";
import { evaluateIdleGate } from "./idle-gate.js";

const GIB = 1024 ** 3;

describe("host telemetry parsers", () => {
  it("parses macOS pmset -g batt output for AC desktop, AC laptop, battery laptop, and unknown", () => {
    expect(parseDarwinPowerSource("Now drawing from 'AC Power'\n")).toEqual({
      powerSource: "ac",
    });

    expect(
      parseDarwinPowerSource(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t98%; charged; 0:00 remaining present: true\n",
      ),
    ).toEqual({
      powerSource: "ac",
      batteryPercent: 98,
    });

    expect(
      parseDarwinPowerSource(
        "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t64%; discharging; 3:42 remaining present: true\n",
      ),
    ).toEqual({
      powerSource: "battery",
      batteryPercent: 64,
    });

    expect(parseDarwinPowerSource("unexpected output")).toEqual({
      powerSource: "unknown",
    });
  });

  it("parses macOS ioreg HIDIdleTime nanoseconds into whole seconds", () => {
    expect(
      parseDarwinIdleSeconds('    | |     "HIDIdleTime" = 2335178923541\n'),
    ).toBe(2335);
    expect(parseDarwinIdleSeconds('  "HIDIdleTime" = 999999999')).toBe(0);
    expect(parseDarwinIdleSeconds("no idle time present")).toBeNull();
  });

  it("parses macOS pmset -g therm output including nominal desktop Macs and throttled states", () => {
    expect(
      parseDarwinThermalState(
        [
          "Note: No thermal warning level has been recorded",
          "Note: No performance warning level has been recorded",
          "Note: No CPU power status has been recorded",
        ].join("\n"),
      ),
    ).toBe("nominal");

    expect(parseDarwinThermalState("CPU_Speed_Limit = 100")).toBe("nominal");
    expect(parseDarwinThermalState("CPU_Speed_Limit = 95")).toBe("fair");
    expect(parseDarwinThermalState("CPU_Speed_Limit = 80")).toBe("serious");
    expect(parseDarwinThermalState("CPU_Speed_Limit = 60")).toBe("critical");
    expect(parseDarwinThermalState("Thermal_Level = 120")).toBe("critical");
    expect(parseDarwinThermalState("Thermal_Level = 55")).toBe("serious");
    expect(parseDarwinThermalState("Thermal_Level = 20")).toBe("fair");
    expect(parseDarwinThermalState("unrecognized output")).toBeNull();
  });

  it("parses Linux power_supply online flag", () => {
    expect(parseLinuxPowerOnline("1\n")).toBe("ac");
    expect(parseLinuxPowerOnline("0\n")).toBe("battery");
    expect(parseLinuxPowerOnline("invalid")).toBe("unknown");
  });
});

describe("createHostTelemetryProbe", () => {
  it("combines macOS power, HID idle, thermal, memory, and live inference slot signals", async () => {
    let activeSlots = 0;
    const probe = createHostTelemetryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      now: () => Date.parse("2026-12-07T20:00:00Z"),
      memoryProbe: { readAvailableMemoryBytes: async () => 12 * GIB },
      totalMemoryBytes: () => 24 * GIB,
      getActiveInferenceSlots: () => activeSlots,
      readDarwinPower: async () => "Now drawing from 'AC Power'\n",
      readDarwinHidIdle: async () => '  "HIDIdleTime" = 600000000000\n',
      readDarwinThermal: async () =>
        "Note: No thermal warning level has been recorded\n",
    });

    const healthy = await probe.readSnapshot();
    expect(healthy).toEqual({
      powerSource: "ac",
      activeInferenceSlots: 0,
      activeUserSessions: 1,
      userIdleSeconds: 600,
      thermalState: "nominal",
      freeMemoryBytes: 12 * GIB,
      totalMemoryBytes: 24 * GIB,
      observedAt: "2026-12-07T20:00:00.000Z",
    });
    expect(evaluateIdleGate(healthy).permitted).toBe(true);

    activeSlots = 1;
    const busy = await probe.readSnapshot();
    const busyGate = evaluateIdleGate(busy);
    expect(busyGate.permitted).toBe(false);
    expect(busyGate.checks.find((c) => c.id === "idle_slots")?.passed).toBe(
      false,
    );
  });

  it("fails closed when macOS probes throw or return malformed output", async () => {
    const probe = createHostTelemetryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      now: () => Date.parse("2026-12-07T20:00:00Z"),
      memoryProbe: { readAvailableMemoryBytes: async () => 14 * GIB },
      totalMemoryBytes: () => 24 * GIB,
      readDarwinPower: async () => {
        throw new Error("pmset unavailable");
      },
      readDarwinHidIdle: async () => "malformed",
      readDarwinThermal: async () => "malformed",
    });

    const snapshot = await probe.readSnapshot();
    expect(snapshot.powerSource).toBe("unknown");
    expect(snapshot.activeUserSessions).toBe(1);
    expect(snapshot.userIdleSeconds).toBe(0);
    expect(snapshot.thermalState).toBe("serious");

    const gate = evaluateIdleGate(snapshot);
    expect(gate.permitted).toBe(false);
    expect(gate.checks.find((c) => c.id === "power")?.passed).toBe(false);
    expect(gate.checks.find((c) => c.id === "user_idle")?.passed).toBe(false);
    expect(gate.checks.find((c) => c.id === "thermal")?.passed).toBe(false);
  });

  it("blocks training on an active Mac laptop even on AC power until user idle passes 5 minutes", async () => {
    const probe = createHostTelemetryProbe({
      platform: "darwin",
      cacheTtlMs: 0,
      memoryProbe: { readAvailableMemoryBytes: async () => 12 * GIB },
      totalMemoryBytes: () => 24 * GIB,
      readDarwinPower: async () =>
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged;\n",
      readDarwinHidIdle: async () => '  "HIDIdleTime" = 15000000000\n',
      readDarwinThermal: async () =>
        "Note: No thermal warning level has been recorded\n",
    });

    const gate = evaluateIdleGate(await probe.readSnapshot());
    expect(gate.permitted).toBe(false);
    expect(gate.checks.find((c) => c.id === "user_idle")?.passed).toBe(false);
  });

  it("caches snapshots within TTL and coalesces concurrent reads", async () => {
    let clock = 10_000;
    const readPower = vi.fn(async () => "Now drawing from 'AC Power'\n");
    const probe = createHostTelemetryProbe({
      platform: "darwin",
      cacheTtlMs: 2_000,
      now: () => clock,
      memoryProbe: { readAvailableMemoryBytes: async () => 12 * GIB },
      totalMemoryBytes: () => 24 * GIB,
      readDarwinPower: readPower,
      readDarwinHidIdle: async () => '  "HIDIdleTime" = 600000000000\n',
      readDarwinThermal: async () =>
        "Note: No thermal warning level has been recorded\n",
    });

    const [a, b] = await Promise.all([
      probe.readSnapshot(),
      probe.readSnapshot(),
    ]);
    expect(a).toBe(b);
    expect(readPower).toHaveBeenCalledTimes(1);

    clock += 1_000;
    await probe.readSnapshot();
    expect(readPower).toHaveBeenCalledTimes(1);

    clock += 1_500;
    await probe.readSnapshot();
    expect(readPower).toHaveBeenCalledTimes(2);
  });

  it("supports Linux power and thermal probes and fails closed without idle telemetry", async () => {
    const probe = createHostTelemetryProbe({
      platform: "linux",
      cacheTtlMs: 0,
      memoryProbe: { readAvailableMemoryBytes: async () => 16 * GIB },
      totalMemoryBytes: () => 32 * GIB,
      readLinuxPower: async () => ({ powerSource: "ac" }),
      readLinuxThermal: async () => ({
        thermalState: "nominal",
        gpuTempCelsius: 54,
      }),
    });

    const snapshot = await probe.readSnapshot();
    expect(snapshot.powerSource).toBe("ac");
    expect(snapshot.thermalState).toBe("nominal");
    expect(snapshot.gpuTempCelsius).toBe(54);
    expect(snapshot.userIdleSeconds).toBe(0);
    expect(evaluateIdleGate(snapshot).permitted).toBe(false);
  });
});
