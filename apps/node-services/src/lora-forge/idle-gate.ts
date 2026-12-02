import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import type { PowerSourceState, ThermalState } from "./types.js";

export interface HostTelemetrySnapshot {
  readonly powerSource: PowerSourceState;
  readonly batteryPercent?: number;
  readonly activeInferenceSlots: number;
  readonly activeUserSessions: number;
  readonly userIdleSeconds: number;
  readonly thermalState: ThermalState;
  readonly gpuTempCelsius?: number;
  readonly freeMemoryBytes: number;
  readonly totalMemoryBytes: number;
  readonly observedAt: string;
}

export interface IdleGatePolicy {
  /** Require AC/desktop plugged-in power (default true). */
  readonly requireAcPower: boolean;
  /** Maximum permitted active interactive inference slots (default 0). */
  readonly maxActiveInferenceSlots: number;
  /** Minimum host user idle time in seconds (default 300s = 5 min). */
  readonly minUserIdleSeconds: number;
  /** Maximum permitted thermal state (default "fair"; trips on "serious"/"critical"). */
  readonly maxThermalState: "nominal" | "fair";
  /** Optional GPU temperature ceiling in Celsius (default 80). */
  readonly maxGpuTempCelsius: number;
  /** Minimum free memory headroom in bytes (default 4 GiB). */
  readonly minFreeMemoryBytes: number;
}

export type IdleGateCheckId =
  | "power"
  | "idle_slots"
  | "user_idle"
  | "thermal"
  | "memory";

export interface IdleGateCheck {
  readonly id: IdleGateCheckId;
  readonly passed: boolean;
  readonly detail: string;
}

export interface IdleGateEvaluation {
  readonly permitted: boolean;
  readonly checks: readonly IdleGateCheck[];
  readonly blockingReasons: readonly string[];
  readonly evaluatedAt: string;
}

export type TelemetryProvider = () =>
  | HostTelemetrySnapshot
  | Promise<HostTelemetrySnapshot>;

export interface IdleGateMonitorOptions {
  readonly telemetryProvider: TelemetryProvider;
  readonly policy?: Partial<IdleGatePolicy>;
  readonly pollIntervalMs?: number;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
}

const GIB = 1024 ** 3;

export const DEFAULT_IDLE_GATE_POLICY: IdleGatePolicy = {
  requireAcPower: true,
  maxActiveInferenceSlots: 0,
  minUserIdleSeconds: 300,
  maxThermalState: "fair",
  maxGpuTempCelsius: 80,
  minFreeMemoryBytes: 4 * GIB,
};

const THERMAL_RANK: Readonly<Record<ThermalState, number>> = {
  nominal: 0,
  fair: 1,
  serious: 2,
  critical: 3,
};

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

/**
 * Evaluates whether local hardware telemetry permits starting or continuing
 * a background Personal LoRA training job.
 */
export function evaluateIdleGate(
  snapshot: HostTelemetrySnapshot,
  policyOverrides?: Partial<IdleGatePolicy>,
  now: () => Date = () => new Date(),
): IdleGateEvaluation {
  const policy: IdleGatePolicy = {
    ...DEFAULT_IDLE_GATE_POLICY,
    ...policyOverrides,
  };

  const powerPassed = !policy.requireAcPower || snapshot.powerSource === "ac";
  const powerDetail = powerPassed
    ? "Plugged into AC power"
    : snapshot.powerSource === "battery"
      ? `Running on battery${snapshot.batteryPercent !== undefined ? ` (${String(snapshot.batteryPercent)}%)` : ""}`
      : "Power source unknown; AC power required";

  const slotsPassed =
    snapshot.activeInferenceSlots <= policy.maxActiveInferenceSlots;
  const slotsDetail = slotsPassed
    ? "All local inference slots are idle"
    : `${String(snapshot.activeInferenceSlots)} interactive inference slot(s) currently active`;

  const userIdlePassed =
    snapshot.activeUserSessions === 0 ||
    snapshot.userIdleSeconds >= policy.minUserIdleSeconds;
  const userIdleDetail = userIdlePassed
    ? `Host idle for ${String(snapshot.userIdleSeconds)}s`
    : `User active (idle ${String(snapshot.userIdleSeconds)}s < required ${String(policy.minUserIdleSeconds)}s)`;

  const thermalRankOk =
    THERMAL_RANK[snapshot.thermalState] <= THERMAL_RANK[policy.maxThermalState];
  const gpuTempOk =
    snapshot.gpuTempCelsius === undefined ||
    snapshot.gpuTempCelsius <= policy.maxGpuTempCelsius;
  const thermalPassed = thermalRankOk && gpuTempOk;
  const thermalDetail = thermalPassed
    ? snapshot.gpuTempCelsius !== undefined
      ? `Thermal ${snapshot.thermalState} (${String(snapshot.gpuTempCelsius)} C)`
      : `Thermal state ${snapshot.thermalState}`
    : !thermalRankOk
      ? `Thermal state "${snapshot.thermalState}" exceeds threshold "${policy.maxThermalState}"`
      : `GPU temperature ${String(snapshot.gpuTempCelsius)} C exceeds ceiling ${String(policy.maxGpuTempCelsius)} C`;

  const memoryPassed = snapshot.freeMemoryBytes >= policy.minFreeMemoryBytes;
  const memoryDetail = memoryPassed
    ? `${formatGiB(snapshot.freeMemoryBytes)} free memory headroom`
    : `Free memory ${formatGiB(snapshot.freeMemoryBytes)} below required ${formatGiB(policy.minFreeMemoryBytes)}`;

  const checks: readonly IdleGateCheck[] = [
    { id: "power", passed: powerPassed, detail: powerDetail },
    { id: "idle_slots", passed: slotsPassed, detail: slotsDetail },
    { id: "user_idle", passed: userIdlePassed, detail: userIdleDetail },
    { id: "thermal", passed: thermalPassed, detail: thermalDetail },
    { id: "memory", passed: memoryPassed, detail: memoryDetail },
  ];

  const blockingReasons = checks
    .filter((check) => !check.passed)
    .map((check) => `${check.id}: ${check.detail}`);

  return {
    permitted: blockingReasons.length === 0,
    checks,
    blockingReasons,
    evaluatedAt: now().toISOString(),
  };
}

/**
 * Continuously guards an active training run and aborts its AbortController
 * immediately if power unplugs, the user returns, memory drops, or thermals trip.
 */
export class IdleGateMonitor {
  readonly #telemetryProvider: TelemetryProvider;
  readonly #policy: Partial<IdleGatePolicy>;
  readonly #pollIntervalMs: number;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;

  constructor(options: IdleGateMonitorOptions) {
    this.#telemetryProvider = options.telemetryProvider;
    this.#policy = options.policy ?? {};
    this.#pollIntervalMs = Math.max(
      50,
      Math.trunc(options.pollIntervalMs ?? 5_000),
    );
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "lora-forge",
        component: "idle-gate",
      });
    this.#now = options.now ?? (() => new Date());
  }

  /** Performs a single pre-flight evaluation against live telemetry. */
  async checkNow(): Promise<IdleGateEvaluation> {
    const snapshot = await this.#telemetryProvider();
    return evaluateIdleGate(snapshot, this.#policy, this.#now);
  }

  /**
   * Starts polling telemetry and aborts `controller` if any idle-gate check
   * fails during execution. Returns a stop function to clear the poll timer.
   */
  watch(
    controller: AbortController,
    onTrip?: (evaluation: IdleGateEvaluation) => void,
  ): () => void {
    let stopped = false;
    let checking = false;

    const poll = async (): Promise<void> => {
      if (stopped || checking || controller.signal.aborted) return;
      checking = true;
      try {
        const evaluation = await this.checkNow();
        if (!evaluation.permitted && !stopped && !controller.signal.aborted) {
          this.#logger.log("warn", "lora_forge.idle_gate_tripped", {
            blocking_reasons: evaluation.blockingReasons,
          });
          onTrip?.(evaluation);
          controller.abort(
            new Error(
              `Idle gate tripped: ${evaluation.blockingReasons.join("; ")}`,
            ),
          );
        }
      } catch (error) {
        if (!stopped && !controller.signal.aborted) {
          this.#logger.log("warn", "lora_forge.idle_gate_telemetry_failed", {
            error,
          });
          controller.abort(
            error instanceof Error
              ? error
              : new Error("Idle gate telemetry probe failed"),
          );
        }
      } finally {
        checking = false;
      }
    };

    const timer = setInterval(() => {
      void poll();
    }, this.#pollIntervalMs);
    timer.unref?.();

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }
}
