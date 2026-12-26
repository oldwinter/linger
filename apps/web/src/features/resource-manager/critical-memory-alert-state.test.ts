import { describe, expect, it } from "vitest";

import {
  advanceCriticalMemoryAlert,
  createInitialCriticalMemoryAlertState,
  CRITICAL_ENTER_SAMPLES,
  CRITICAL_EXIT_NON_CRITICAL_SAMPLES,
  DEFAULT_SNOOZE_MS,
  EXTREME_AVAIL_PCT,
  EXTREME_SWAP_BYTES,
  isCriticalMemoryAlertVisible,
  snoozeCriticalMemoryAlert,
} from "./critical-memory-alert-state";
import type { ResourceHealth } from "./resource-manager-client";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function makeHealth(overrides: Partial<ResourceHealth> = {}): ResourceHealth {
  return {
    sampledAtMs: 1_000_000,
    daemonReachable: true,
    hostMemoryPressure: "normal",
    hostRamTotalBytes: 24 * GIB,
    hostRamAvailableBytes: 6.5 * GIB,
    hostRamUsedBytes: 17.5 * GIB,
    hostSwapUsedBytes: 1 * GIB,
    hostSwapTotalBytes: 8 * GIB,
    hostCompressedBytes: 1.5 * GIB,
    loadAvg: [1.5, 1.4, 1.2],
    activeOperationsCount: 1,
    parkedResidentsCount: 0,
    loadedModelsCount: 1,
    knownOrphanCount: 0,
    knownOrphanBytes: 0,
    reclaimableEstimateBytes: 0,
    backpressureActive: false,
    electronMemoryBytes: 300 * MIB,
    nativeServicesMemoryBytes: 250 * MIB,
    totalLingerXMemoryBytes: 1.8 * GIB,
    ...overrides,
  };
}

describe("critical-memory-alert-state", () => {
  it("exports the exact spec thresholds", () => {
    expect(CRITICAL_ENTER_SAMPLES).toBe(2);
    expect(CRITICAL_EXIT_NON_CRITICAL_SAMPLES).toBe(3);
    expect(EXTREME_AVAIL_PCT).toBe(5);
    expect(EXTREME_SWAP_BYTES).toBe(12 * GIB);
    expect(DEFAULT_SNOOZE_MS).toBe(15 * 60_000);
  });

  it("stays hidden for normal, warning, and orphan-only samples", () => {
    let state = createInitialCriticalMemoryAlertState();
    const samples: ResourceHealth[] = [
      makeHealth({
        sampledAtMs: 1000,
        hostMemoryPressure: "normal",
        knownOrphanCount: 4,
      }),
      makeHealth({
        sampledAtMs: 11_000,
        hostMemoryPressure: "warning",
        hostRamAvailableBytes: 2.8 * GIB,
        knownOrphanCount: 2,
      }),
      makeHealth({
        sampledAtMs: 21_000,
        hostMemoryPressure: "warning",
        hostRamAvailableBytes: 2.5 * GIB,
      }),
    ];

    for (const sample of samples) {
      state = advanceCriticalMemoryAlert(state, sample, sample.sampledAtMs);
      expect(state.active).toBe(false);
      expect(isCriticalMemoryAlertVisible(state, sample.sampledAtMs)).toBe(
        false,
      );
    }
  });

  it("requires 2 consecutive distinct critical samples for non-extreme pressure and deduplicates repeated sampledAtMs", () => {
    let state = createInitialCriticalMemoryAlertState();
    const nonExtremeCritical1 = makeHealth({
      sampledAtMs: 10_000,
      hostMemoryPressure: "critical",
      hostRamTotalBytes: 24 * GIB,
      hostRamAvailableBytes: 1.8 * GIB, // 7.5% (>= 5%)
      hostRamUsedBytes: 22.2 * GIB,
      hostSwapUsedBytes: 8.5 * GIB, // < 12 GiB
    });

    // First critical sample: debounced, not active yet.
    state = advanceCriticalMemoryAlert(state, nonExtremeCritical1, 10_000);
    expect(state.active).toBe(false);
    expect(state.consecutiveCriticalSamples).toBe(1);

    // Repeated evaluation with the same sampledAtMs MUST NOT double-count as sample 2.
    state = advanceCriticalMemoryAlert(state, nonExtremeCritical1, 10_500);
    expect(state.active).toBe(false);
    expect(state.consecutiveCriticalSamples).toBe(1);

    // Second distinct critical sample activates the alert.
    const nonExtremeCritical2 = makeHealth({
      ...nonExtremeCritical1,
      sampledAtMs: 20_000,
    });
    state = advanceCriticalMemoryAlert(state, nonExtremeCritical2, 20_000);
    expect(state.active).toBe(true);
    expect(state.consecutiveCriticalSamples).toBe(2);
    expect(isCriticalMemoryAlertVisible(state, 20_000)).toBe(true);
  });

  it("fast-paths extreme critical (<5% avail RAM or >=12 GiB Swap) on the very first frame", () => {
    const lowAvail = makeHealth({
      sampledAtMs: 10_000,
      hostMemoryPressure: "critical",
      hostRamTotalBytes: 24 * GIB,
      hostRamAvailableBytes: 1.0 * GIB, // 4.17% < 5%
      hostRamUsedBytes: 23.0 * GIB,
      hostSwapUsedBytes: 2.0 * GIB,
    });
    const stateLowAvail = advanceCriticalMemoryAlert(
      createInitialCriticalMemoryAlertState(),
      lowAvail,
      10_000,
    );
    expect(stateLowAvail.active).toBe(true);
    expect(isCriticalMemoryAlertVisible(stateLowAvail, 10_000)).toBe(true);

    const highSwap = makeHealth({
      sampledAtMs: 10_000,
      hostMemoryPressure: "critical",
      hostRamTotalBytes: 24 * GIB,
      hostRamAvailableBytes: 2.4 * GIB, // 10% >= 5%
      hostRamUsedBytes: 21.6 * GIB,
      hostSwapUsedBytes: 12 * GIB, // exactly 12 GiB
    });
    const stateHighSwap = advanceCriticalMemoryAlert(
      createInitialCriticalMemoryAlertState(),
      highSwap,
      10_000,
    );
    expect(stateHighSwap.active).toBe(true);
    expect(isCriticalMemoryAlertVisible(stateHighSwap, 10_000)).toBe(true);
  });

  it("guards against division by zero, NaN, and Infinity values safely", () => {
    const malformedCritical = makeHealth({
      sampledAtMs: 10_000,
      hostMemoryPressure: "critical",
      hostRamTotalBytes: 0,
      hostRamAvailableBytes: Number.NaN,
      hostSwapUsedBytes: Number.POSITIVE_INFINITY,
    });
    const state1 = advanceCriticalMemoryAlert(
      createInitialCriticalMemoryAlertState(),
      malformedCritical,
      Number.NaN,
    );
    // Does not falsely trigger extreme fast-path on 0/NaN/Infinity.
    expect(state1.active).toBe(false);
    expect(state1.consecutiveCriticalSamples).toBe(1);

    // Snoozing with NaN nowMs is a safe no-op.
    const snoozedInvalid = snoozeCriticalMemoryAlert(state1, Number.NaN);
    expect(snoozedInvalid).toBe(state1);

    // Checking visibility with NaN nowMs while snoozed returns false safely.
    const activeSnoozed = snoozeCriticalMemoryAlert(
      { ...state1, active: true },
      50_000,
    );
    expect(isCriticalMemoryAlertVisible(activeSnoozed, Number.NaN)).toBe(false);
  });

  it("exits immediately on normal and uses 3-sample hysteresis on warning", () => {
    // Activate via extreme critical.
    let state = advanceCriticalMemoryAlert(
      createInitialCriticalMemoryAlertState(),
      makeHealth({
        sampledAtMs: 10_000,
        hostMemoryPressure: "critical",
        hostRamAvailableBytes: 0.8 * GIB,
      }),
      10_000,
    );
    expect(state.active).toBe(true);

    // 1st and 2nd warning samples keep alert active (hysteresis).
    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({ sampledAtMs: 20_000, hostMemoryPressure: "warning" }),
      20_000,
    );
    expect(state.active).toBe(true);
    expect(state.consecutiveNonCriticalSamples).toBe(1);

    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({ sampledAtMs: 30_000, hostMemoryPressure: "warning" }),
      30_000,
    );
    expect(state.active).toBe(true);
    expect(state.consecutiveNonCriticalSamples).toBe(2);

    // A critical spike resets the exit counter.
    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({
        sampledAtMs: 40_000,
        hostMemoryPressure: "critical",
        hostRamAvailableBytes: 1.8 * GIB,
      }),
      40_000,
    );
    expect(state.active).toBe(true);
    expect(state.consecutiveNonCriticalSamples).toBe(0);

    // 3 consecutive warning samples exit the alert.
    for (let i = 1; i <= 3; i += 1) {
      const ts = 40_000 + i * 10_000;
      state = advanceCriticalMemoryAlert(
        state,
        makeHealth({ sampledAtMs: ts, hostMemoryPressure: "warning" }),
        ts,
      );
      expect(state.active).toBe(i < 3);
    }

    // Re-activate and verify immediate exit on "normal".
    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({
        sampledAtMs: 80_000,
        hostMemoryPressure: "critical",
        hostSwapUsedBytes: 13 * GIB,
      }),
      80_000,
    );
    expect(state.active).toBe(true);

    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({ sampledAtMs: 90_000, hostMemoryPressure: "normal" }),
      90_000,
    );
    expect(state.active).toBe(false);
  });

  it("supports 15-minute session snooze and clears snooze after normal recovery for a new critical episode", () => {
    let state = advanceCriticalMemoryAlert(
      createInitialCriticalMemoryAlertState(),
      makeHealth({
        sampledAtMs: 100_000,
        hostMemoryPressure: "critical",
        hostRamAvailableBytes: 0.9 * GIB,
      }),
      100_000,
    );
    expect(isCriticalMemoryAlertVisible(state, 100_000)).toBe(true);

    // Snooze for 15 minutes.
    state = snoozeCriticalMemoryAlert(state, 100_000);
    expect(state.snoozedUntilMs).toBe(100_000 + DEFAULT_SNOOZE_MS);
    expect(isCriticalMemoryAlertVisible(state, 100_000 + 60_000)).toBe(false);

    // Still critical when 15m expires -> resurfaces.
    const afterSnooze = 100_000 + DEFAULT_SNOOZE_MS;
    expect(isCriticalMemoryAlertVisible(state, afterSnooze)).toBe(true);
    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({
        sampledAtMs: afterSnooze,
        hostMemoryPressure: "critical",
        hostRamAvailableBytes: 0.9 * GIB,
      }),
      afterSnooze,
    );
    expect(state.snoozedUntilMs).toBeNull();
    expect(isCriticalMemoryAlertVisible(state, afterSnooze)).toBe(true);

    // Snooze again, recover to normal mid-snooze, then hit a brand-new critical episode.
    state = snoozeCriticalMemoryAlert(state, afterSnooze);
    expect(isCriticalMemoryAlertVisible(state, afterSnooze + 5_000)).toBe(
      false,
    );

    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({
        sampledAtMs: afterSnooze + 10_000,
        hostMemoryPressure: "normal",
      }),
      afterSnooze + 10_000,
    );
    expect(state.active).toBe(false);
    expect(state.snoozedUntilMs).toBeNull();

    // Brand-new non-extreme critical episode resurfaces after 2 samples even though
    // the original 15m window has not elapsed.
    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({
        sampledAtMs: afterSnooze + 20_000,
        hostMemoryPressure: "critical",
        hostRamAvailableBytes: 1.8 * GIB,
        hostSwapUsedBytes: 8.5 * GIB,
      }),
      afterSnooze + 20_000,
    );
    expect(state.active).toBe(false);

    state = advanceCriticalMemoryAlert(
      state,
      makeHealth({
        sampledAtMs: afterSnooze + 30_000,
        hostMemoryPressure: "critical",
        hostRamAvailableBytes: 1.8 * GIB,
        hostSwapUsedBytes: 8.5 * GIB,
      }),
      afterSnooze + 30_000,
    );
    expect(state.active).toBe(true);
    expect(isCriticalMemoryAlertVisible(state, afterSnooze + 30_000)).toBe(
      true,
    );
  });
});
