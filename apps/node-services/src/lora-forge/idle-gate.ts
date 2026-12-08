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
  /** Minimum free memory headroom in bytes (default 8 GiB). */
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
const MIN_POLL_INTERVAL_MS = 50;
const MAX_POLL_INTERVAL_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;

/**
 * Minimum reclaimable memory floor (8 GiB) so 4-bit MLX LoRA training with
 * gradient checkpointing does not trigger unified-memory swap storms on 24 GB Macs.
 */
export const DEFAULT_MIN_FREE_MEMORY_BYTES = 8 * GIB;

export const DEFAULT_IDLE_GATE_POLICY: IdleGatePolicy = {
  requireAcPower: true,
  maxActiveInferenceSlots: 0,
  minUserIdleSeconds: 300,
  maxThermalState: "fair",
  maxGpuTempCelsius: 80,
  minFreeMemoryBytes: DEFAULT_MIN_FREE_MEMORY_BYTES,
};

const THERMAL_RANK: Readonly<Record<ThermalState, number>> = {
  nominal: 0,
  fair: 1,
  serious: 2,
  critical: 3,
};

function formatGiB(bytes: number): string {
  if (!Number.isFinite(bytes)) return "unknown";
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sanitizePolicy(overrides?: Partial<IdleGatePolicy>): IdleGatePolicy {
  const maxThermalState =
    overrides?.maxThermalState === "nominal" ||
    overrides?.maxThermalState === "fair"
      ? overrides.maxThermalState
      : DEFAULT_IDLE_GATE_POLICY.maxThermalState;
  return {
    requireAcPower:
      typeof overrides?.requireAcPower === "boolean"
        ? overrides.requireAcPower
        : DEFAULT_IDLE_GATE_POLICY.requireAcPower,
    maxActiveInferenceSlots: isNonNegativeFinite(
      overrides?.maxActiveInferenceSlots,
    )
      ? Math.trunc(overrides.maxActiveInferenceSlots)
      : DEFAULT_IDLE_GATE_POLICY.maxActiveInferenceSlots,
    minUserIdleSeconds: isNonNegativeFinite(overrides?.minUserIdleSeconds)
      ? overrides.minUserIdleSeconds
      : DEFAULT_IDLE_GATE_POLICY.minUserIdleSeconds,
    maxThermalState,
    maxGpuTempCelsius: isNonNegativeFinite(overrides?.maxGpuTempCelsius)
      ? overrides.maxGpuTempCelsius
      : DEFAULT_IDLE_GATE_POLICY.maxGpuTempCelsius,
    minFreeMemoryBytes: isNonNegativeFinite(overrides?.minFreeMemoryBytes)
      ? overrides.minFreeMemoryBytes
      : DEFAULT_IDLE_GATE_POLICY.minFreeMemoryBytes,
  };
}

/**
 * Evaluates whether local hardware telemetry permits starting or continuing
 * a background Personal LoRA training job. Invalid or non-finite telemetry
 * values fail closed.
 */
export function evaluateIdleGate(
  snapshot: HostTelemetrySnapshot,
  policyOverrides?: Partial<IdleGatePolicy>,
  now: () => Date = () => new Date(),
): IdleGateEvaluation {
  const policy = sanitizePolicy(policyOverrides);

  const powerPassed = !policy.requireAcPower || snapshot.powerSource === "ac";
  const powerDetail = powerPassed
    ? "Plugged into AC power"
    : snapshot.powerSource === "battery"
      ? `Running on battery${isNonNegativeFinite(snapshot.batteryPercent) ? ` (${String(snapshot.batteryPercent)}%)` : ""}`
      : "Power source unknown; AC power required";

  const validSlots = isNonNegativeFinite(snapshot.activeInferenceSlots);
  const slotsPassed =
    validSlots &&
    snapshot.activeInferenceSlots <= policy.maxActiveInferenceSlots;
  const slotsDetail = !validSlots
    ? "Invalid active inference slot telemetry"
    : slotsPassed
      ? "All local inference slots are idle"
      : `${String(snapshot.activeInferenceSlots)} interactive inference slot(s) currently active`;

  const validSessions = isNonNegativeFinite(snapshot.activeUserSessions);
  const validIdleSeconds = isNonNegativeFinite(snapshot.userIdleSeconds);
  const userIdlePassed =
    validSessions &&
    validIdleSeconds &&
    (snapshot.activeUserSessions === 0 ||
      snapshot.userIdleSeconds >= policy.minUserIdleSeconds);
  const userIdleDetail =
    !validSessions || !validIdleSeconds
      ? "Invalid user idle telemetry"
      : userIdlePassed
        ? `Host idle for ${String(snapshot.userIdleSeconds)}s`
        : `User active (idle ${String(snapshot.userIdleSeconds)}s < required ${String(policy.minUserIdleSeconds)}s)`;

  const validThermalState =
    typeof snapshot.thermalState === "string" &&
    Object.hasOwn(THERMAL_RANK, snapshot.thermalState);
  const thermalRankOk =
    validThermalState &&
    THERMAL_RANK[snapshot.thermalState] <= THERMAL_RANK[policy.maxThermalState];
  const validGpuTemp =
    snapshot.gpuTempCelsius === undefined ||
    (typeof snapshot.gpuTempCelsius === "number" &&
      Number.isFinite(snapshot.gpuTempCelsius) &&
      snapshot.gpuTempCelsius >= 0);
  const gpuTempOk =
    validGpuTemp &&
    (snapshot.gpuTempCelsius === undefined ||
      snapshot.gpuTempCelsius <= policy.maxGpuTempCelsius);
  const thermalPassed = thermalRankOk && gpuTempOk;
  const thermalDetail = !validThermalState
    ? "Unknown thermal state telemetry"
    : !validGpuTemp
      ? "Invalid GPU temperature telemetry"
      : thermalPassed
        ? snapshot.gpuTempCelsius !== undefined
          ? `Thermal ${snapshot.thermalState} (${String(snapshot.gpuTempCelsius)} C)`
          : `Thermal state ${snapshot.thermalState}`
        : !thermalRankOk
          ? `Thermal state "${snapshot.thermalState}" exceeds threshold "${policy.maxThermalState}"`
          : `GPU temperature ${String(snapshot.gpuTempCelsius)} C exceeds ceiling ${String(policy.maxGpuTempCelsius)} C`;

  const validMemory =
    isNonNegativeFinite(snapshot.freeMemoryBytes) &&
    isNonNegativeFinite(snapshot.totalMemoryBytes) &&
    (snapshot.totalMemoryBytes === 0 ||
      snapshot.freeMemoryBytes <= snapshot.totalMemoryBytes);
  const memoryPassed =
    validMemory && snapshot.freeMemoryBytes >= policy.minFreeMemoryBytes;
  const memoryDetail = !validMemory
    ? "Invalid host memory telemetry"
    : memoryPassed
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
    const requestedPollMs = options.pollIntervalMs;
    this.#pollIntervalMs =
      requestedPollMs !== undefined && Number.isFinite(requestedPollMs)
        ? Math.min(
            MAX_POLL_INTERVAL_MS,
            Math.max(MIN_POLL_INTERVAL_MS, Math.trunc(requestedPollMs)),
          )
        : DEFAULT_POLL_INTERVAL_MS;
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
