import { INTERACTIVE_PRIORITY } from "../../model-tasks.js";
import { logAgentEvent } from "../observability/agent-log.js";

export type HostMemoryPressureTier = "normal" | "warning" | "critical";

export interface HostMemoryPressurePolicyInput {
  readonly staggerEnabled: boolean;
  readonly swapWarningBytes?: number;
  readonly swapWarningExitBytes?: number;
  readonly swapCriticalBytes?: number;
  readonly swapCriticalExitBytes?: number;
  readonly ramWarningAvailPct?: number;
  readonly ramWarningExitAvailPct?: number;
  readonly ramCriticalAvailPct?: number;
  readonly ramCriticalExitAvailPct?: number;
}

export interface HostMemoryHeartbeatSample {
  readonly platform?: string;
  readonly pressure?: HostMemoryPressureTier;
  readonly pressureSource?: "native" | "derived";
  readonly swapUsedBytes?: number;
  readonly ramTotalBytes?: number;
  readonly ramAvailableBytes?: number;
  readonly policy?: HostMemoryPressurePolicyInput;
}

export interface HostLoadSnapshot {
  readonly active: number;
  readonly suspended: number;
  readonly activeInteractive: number;
}

export interface HostAdmissionWork {
  readonly kind: string;
  readonly priority: number;
  readonly isResume: boolean;
  readonly runtimeType?: string;
  readonly passthrough?: boolean;
}

export type HostAdmissionDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "host_memory_pressure";
      readonly tier: "warning" | "critical";
    };

export interface HostAdmissionTransition {
  readonly previousTier: HostMemoryPressureTier;
  readonly tier: HostMemoryPressureTier;
  readonly relaxed: boolean;
}

export interface HostAdmissionGate {
  effectiveTier(computerId: string, now?: number): HostMemoryPressureTier;
  stalenessExpiryAt(computerId: string, now?: number): number;
  canAdmit(
    computerId: string,
    work: HostAdmissionWork,
    load: HostLoadSnapshot,
    now?: number,
  ): HostAdmissionDecision;
}

export interface HostAdmissionOptions {
  readonly stalenessMs?: number;
  readonly warningMaxBackgroundInFlight?: number;
  readonly normalExitConsecutiveBeats?: number;
}

const GIB = 1024 ** 3;

export const DEFAULT_HOST_MEMORY_STALENESS_MS = 60_000;
export const HOST_SWAP_WARNING_BYTES = 4 * GIB;
export const HOST_SWAP_NORMAL_EXIT_BYTES = 3 * GIB;
export const HOST_SWAP_CRITICAL_BYTES = 8 * GIB;
export const HOST_SWAP_CRITICAL_EXIT_BYTES = 6 * GIB;
export const HOST_AVAIL_PCT_WARNING = 15;
export const HOST_AVAIL_PCT_NORMAL_EXIT = 20;
export const HOST_AVAIL_PCT_CRITICAL = 8;
export const HOST_AVAIL_PCT_CRITICAL_EXIT = 12;
export const WINDOWS_PAGEFILE_RAM_GATE_HEADROOM_PCT = 5;
export const DEFAULT_WARNING_MAX_BACKGROUND_IN_FLIGHT = 2;
export const DEFAULT_NORMAL_EXIT_CONSECUTIVE_BEATS = 2;

const TIER_RANK: Readonly<Record<HostMemoryPressureTier, number>> = {
  normal: 0,
  warning: 1,
  critical: 2,
};

interface HostMemoryState {
  tier: HostMemoryPressureTier;
  updatedAt: number;
  consecutiveNormalExitBeats: number;
  lastSample: HostMemoryHeartbeatSample;
}

/**
 * Classifies foreground interactive work (user chat, permission approvals, and
 * live voice) that must keep a guaranteed priority lane under host memory
 * pressure so user conversations never stall behind background work.
 */
export function isForegroundInteractiveWork(
  work: Pick<HostAdmissionWork, "kind" | "priority">,
): boolean {
  return (
    work.kind === "chat" ||
    work.kind === "approval" ||
    work.kind === "voice_live" ||
    work.kind === "voice_ask" ||
    work.kind === "meeting_notes" ||
    work.priority < INTERACTIVE_PRIORITY
  );
}

function computeAvailablePct(
  sample: HostMemoryHeartbeatSample,
): number | undefined {
  if (
    sample.ramTotalBytes === undefined ||
    sample.ramAvailableBytes === undefined ||
    !Number.isFinite(sample.ramTotalBytes) ||
    !Number.isFinite(sample.ramAvailableBytes) ||
    sample.ramTotalBytes <= 0
  ) {
    return undefined;
  }
  const pct = (sample.ramAvailableBytes / sample.ramTotalBytes) * 100;
  return Math.max(0, Math.min(100, pct));
}

interface EffectivePressureThresholds {
  readonly swapWarningBytes: number;
  readonly swapNormalExitBytes: number;
  readonly swapCriticalBytes: number;
  readonly swapCriticalExitBytes: number;
  readonly ramWarningAvailPct: number;
  readonly ramNormalExitAvailPct: number;
  readonly ramCriticalAvailPct: number;
  readonly ramCriticalExitAvailPct: number;
  readonly windowsSwapGateEnterAvailPct: number;
  readonly windowsSwapGateExitAvailPct: number;
}

export function isWindowsHostPlatform(platform: string | undefined): boolean {
  const normalized = platform?.trim().toLowerCase();
  return normalized === "win32" || normalized === "windows";
}

function finiteNonNeg(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function finitePct(value: number | undefined, fallback: number): number {
  return value !== undefined &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= 99
    ? value
    : fallback;
}

function resolveEffectiveThresholds(
  policy: HostMemoryPressurePolicyInput | undefined,
): EffectivePressureThresholds {
  if (!policy) {
    const windowsSwapGateEnterAvailPct = Math.min(
      99,
      HOST_AVAIL_PCT_WARNING + WINDOWS_PAGEFILE_RAM_GATE_HEADROOM_PCT,
    );
    const windowsSwapGateExitAvailPct = Math.min(
      99,
      Math.max(HOST_AVAIL_PCT_NORMAL_EXIT, windowsSwapGateEnterAvailPct) +
        WINDOWS_PAGEFILE_RAM_GATE_HEADROOM_PCT,
    );
    return {
      swapWarningBytes: HOST_SWAP_WARNING_BYTES,
      swapNormalExitBytes: HOST_SWAP_NORMAL_EXIT_BYTES,
      swapCriticalBytes: HOST_SWAP_CRITICAL_BYTES,
      swapCriticalExitBytes: HOST_SWAP_CRITICAL_EXIT_BYTES,
      ramWarningAvailPct: HOST_AVAIL_PCT_WARNING,
      ramNormalExitAvailPct: HOST_AVAIL_PCT_NORMAL_EXIT,
      ramCriticalAvailPct: HOST_AVAIL_PCT_CRITICAL,
      ramCriticalExitAvailPct: HOST_AVAIL_PCT_CRITICAL_EXIT,
      windowsSwapGateEnterAvailPct,
      windowsSwapGateExitAvailPct,
    };
  }
  const swapWarningBytes = finiteNonNeg(
    policy.swapWarningBytes,
    HOST_SWAP_WARNING_BYTES,
  );
  const rawSwapCritical = finiteNonNeg(
    policy.swapCriticalBytes,
    HOST_SWAP_CRITICAL_BYTES,
  );
  const swapCriticalBytes =
    rawSwapCritical > swapWarningBytes
      ? rawSwapCritical
      : swapWarningBytes + GIB;
  const defaultWarnExit = Math.max(0, Math.round(swapWarningBytes * 0.75));
  const rawWarnExit = finiteNonNeg(
    policy.swapWarningExitBytes,
    defaultWarnExit,
  );
  const swapNormalExitBytes = Math.min(rawWarnExit, swapWarningBytes);

  const defaultCritExit = Math.max(
    swapNormalExitBytes,
    Math.min(swapCriticalBytes, Math.round(swapCriticalBytes * 0.75)),
  );
  const rawCritExit = finiteNonNeg(
    policy.swapCriticalExitBytes,
    defaultCritExit,
  );
  const swapCriticalExitBytes = Math.min(rawCritExit, swapCriticalBytes);

  const ramWarningAvailPct = finitePct(
    policy.ramWarningAvailPct,
    HOST_AVAIL_PCT_WARNING,
  );
  const rawRamCritical = finitePct(
    policy.ramCriticalAvailPct,
    HOST_AVAIL_PCT_CRITICAL,
  );
  const ramCriticalAvailPct =
    rawRamCritical < ramWarningAvailPct
      ? rawRamCritical
      : Math.max(1, ramWarningAvailPct - 1);
  const ramNormalExitAvailPct = Math.max(
    ramWarningAvailPct,
    finitePct(
      policy.ramWarningExitAvailPct,
      Math.min(99, ramWarningAvailPct + 5),
    ),
  );
  const ramCriticalExitAvailPct = Math.max(
    ramCriticalAvailPct,
    Math.min(
      ramNormalExitAvailPct,
      finitePct(
        policy.ramCriticalExitAvailPct,
        Math.min(ramNormalExitAvailPct, ramCriticalAvailPct + 4),
      ),
    ),
  );

  const windowsSwapGateEnterAvailPct = Math.min(
    99,
    ramWarningAvailPct + WINDOWS_PAGEFILE_RAM_GATE_HEADROOM_PCT,
  );
  const windowsSwapGateExitAvailPct = Math.min(
    99,
    Math.max(ramNormalExitAvailPct, windowsSwapGateEnterAvailPct) +
      WINDOWS_PAGEFILE_RAM_GATE_HEADROOM_PCT,
  );

  return {
    swapWarningBytes,
    swapNormalExitBytes,
    swapCriticalBytes,
    swapCriticalExitBytes,
    ramWarningAvailPct,
    ramNormalExitAvailPct,
    ramCriticalAvailPct,
    ramCriticalExitAvailPct,
    windowsSwapGateEnterAvailPct,
    windowsSwapGateExitAvailPct,
  };
}

function shouldEvaluateSwapOnEnter(
  sample: HostMemoryHeartbeatSample,
  availPct: number | undefined,
  thresholds: EffectivePressureThresholds,
): boolean {
  // On Windows, pagefile.sys TotalInUse retains historical backing allocations
  // long after physical RAM recovers. Only escalate on pagefile usage while
  // physical RAM headroom is tight.
  if (
    isWindowsHostPlatform(sample.platform) &&
    availPct !== undefined &&
    availPct >= thresholds.windowsSwapGateEnterAvailPct
  ) {
    return false;
  }
  return true;
}

function shouldEvaluateSwapOnExit(
  sample: HostMemoryHeartbeatSample,
  availPct: number | undefined,
  thresholds: EffectivePressureThresholds,
): boolean {
  // Mirror the Windows pagefile gate with a hysteresis margin on exit so a
  // sticky historical pagefile never pins a recovered Windows host in
  // warning/critical while still avoiding oscillation around the enter gate.
  if (
    isWindowsHostPlatform(sample.platform) &&
    availPct !== undefined &&
    availPct >= thresholds.windowsSwapGateExitAvailPct
  ) {
    return false;
  }
  return true;
}

function nativePressureOf(
  sample: HostMemoryHeartbeatSample,
): HostMemoryPressureTier | undefined {
  if (sample.pressureSource === "derived") {
    return undefined;
  }
  return sample.pressure;
}

function rawTierFromSample(
  sample: HostMemoryHeartbeatSample,
  thresholds: EffectivePressureThresholds,
): HostMemoryPressureTier {
  const nativePressure = nativePressureOf(sample);
  const availPct = computeAvailablePct(sample);
  const swap =
    shouldEvaluateSwapOnEnter(sample, availPct, thresholds) &&
    sample.swapUsedBytes !== undefined &&
    Number.isFinite(sample.swapUsedBytes)
      ? Math.max(0, sample.swapUsedBytes)
      : undefined;

  if (
    nativePressure === "critical" ||
    (swap !== undefined && swap >= thresholds.swapCriticalBytes) ||
    (availPct !== undefined && availPct < thresholds.ramCriticalAvailPct)
  ) {
    return "critical";
  }
  if (
    nativePressure === "warning" ||
    (swap !== undefined && swap >= thresholds.swapWarningBytes) ||
    (availPct !== undefined && availPct < thresholds.ramWarningAvailPct)
  ) {
    return "warning";
  }
  return "normal";
}

function meetsNormalExitHysteresis(
  sample: HostMemoryHeartbeatSample,
  thresholds: EffectivePressureThresholds,
): boolean {
  const nativePressure = nativePressureOf(sample);
  if (nativePressure === "warning" || nativePressure === "critical") {
    return false;
  }
  const availPct = computeAvailablePct(sample);
  if (
    shouldEvaluateSwapOnExit(sample, availPct, thresholds) &&
    sample.swapUsedBytes !== undefined &&
    Number.isFinite(sample.swapUsedBytes) &&
    sample.swapUsedBytes >= thresholds.swapNormalExitBytes
  ) {
    return false;
  }
  if (availPct !== undefined && availPct < thresholds.ramNormalExitAvailPct) {
    return false;
  }
  return true;
}

function meetsCriticalExitHysteresis(
  sample: HostMemoryHeartbeatSample,
  thresholds: EffectivePressureThresholds,
): boolean {
  const nativePressure = nativePressureOf(sample);
  if (nativePressure === "critical") {
    return false;
  }
  const availPct = computeAvailablePct(sample);
  if (
    shouldEvaluateSwapOnExit(sample, availPct, thresholds) &&
    sample.swapUsedBytes !== undefined &&
    Number.isFinite(sample.swapUsedBytes) &&
    sample.swapUsedBytes >= thresholds.swapCriticalExitBytes
  ) {
    return false;
  }
  if (availPct !== undefined && availPct < thresholds.ramCriticalExitAvailPct) {
    return false;
  }
  return true;
}

/**
 * Adaptive per-Computer host memory backpressure controller.
 *
 * - Normal pressure: completely pass-through with zero fixed concurrency cap.
 * - Warning pressure: blocks suspended waiting_background slots from admitting
 *   additional background tasks, caps total background in-flight work, and
 *   guarantees an independent foreground lane for chat / approval.
 * - Critical pressure: pauses all new background task admission while keeping
 *   running work intact and reserving at least 1 foreground interactive lane
 *   (plus unconditional approval / resume progress).
 */
export class HostAdmissionController implements HostAdmissionGate {
  readonly #hosts = new Map<string, HostMemoryState>();
  readonly #stalenessMs: number;
  readonly #warningMaxBackgroundInFlight: number;
  readonly #normalExitConsecutiveBeats: number;

  constructor(
    private readonly now: () => number = Date.now,
    options?: HostAdmissionOptions,
  ) {
    this.#stalenessMs = Math.max(
      1_000,
      options?.stalenessMs ?? DEFAULT_HOST_MEMORY_STALENESS_MS,
    );
    this.#warningMaxBackgroundInFlight = Math.max(
      1,
      options?.warningMaxBackgroundInFlight ??
        DEFAULT_WARNING_MAX_BACKGROUND_IN_FLIGHT,
    );
    this.#normalExitConsecutiveBeats = Math.max(
      1,
      options?.normalExitConsecutiveBeats ??
        DEFAULT_NORMAL_EXIT_CONSECUTIVE_BEATS,
    );
  }

  observeHeartbeat(
    computerId: string,
    sample: HostMemoryHeartbeatSample,
    now: number = this.now(),
  ): HostAdmissionTransition {
    const existing = this.#hosts.get(computerId);
    const previousTier =
      existing && now - existing.updatedAt <= this.#stalenessMs
        ? existing.tier
        : "normal";

    // When the Computer's Resource Manager policy explicitly disables pressure
    // staggering, never gate or queue admissions based on swap or RAM pressure.
    if (sample.policy?.staggerEnabled === false) {
      this.#hosts.set(computerId, {
        tier: "normal",
        updatedAt: now,
        consecutiveNormalExitBeats: 0,
        lastSample: sample,
      });
      return {
        previousTier,
        tier: "normal",
        relaxed: previousTier !== "normal",
      };
    }

    const thresholds = resolveEffectiveThresholds(sample.policy);
    const raw = rawTierFromSample(sample, thresholds);

    let nextTier: HostMemoryPressureTier = previousTier;
    let consecutiveNormal = existing?.consecutiveNormalExitBeats ?? 0;

    if (TIER_RANK[raw] >= TIER_RANK[previousTier]) {
      // Escalate immediately; keep pressure latched while raw stays at/above tier.
      nextTier = raw;
      consecutiveNormal = 0;
    } else if (previousTier === "critical") {
      if (meetsCriticalExitHysteresis(sample, thresholds)) {
        nextTier = "warning";
        consecutiveNormal = meetsNormalExitHysteresis(sample, thresholds)
          ? 1
          : 0;
        if (
          consecutiveNormal >= this.#normalExitConsecutiveBeats &&
          meetsNormalExitHysteresis(sample, thresholds)
        ) {
          nextTier = "normal";
          consecutiveNormal = 0;
        }
      } else {
        nextTier = "critical";
        consecutiveNormal = 0;
      }
    } else if (previousTier === "warning") {
      if (meetsNormalExitHysteresis(sample, thresholds)) {
        consecutiveNormal += 1;
        if (consecutiveNormal >= this.#normalExitConsecutiveBeats) {
          nextTier = "normal";
          consecutiveNormal = 0;
        } else {
          nextTier = "warning";
        }
      } else {
        nextTier = "warning";
        consecutiveNormal = 0;
      }
    }

    this.#hosts.set(computerId, {
      tier: nextTier,
      updatedAt: now,
      consecutiveNormalExitBeats: consecutiveNormal,
      lastSample: sample,
    });

    return {
      previousTier,
      tier: nextTier,
      relaxed: TIER_RANK[nextTier] < TIER_RANK[previousTier],
    };
  }

  clearComputer(computerId: string): void {
    this.#hosts.delete(computerId);
  }

  effectiveTier(
    computerId: string,
    now: number = this.now(),
  ): HostMemoryPressureTier {
    const state = this.#hosts.get(computerId);
    if (!state) return "normal";
    if (now - state.updatedAt > this.#stalenessMs) {
      this.#hosts.delete(computerId);
      return "normal";
    }
    return state.tier;
  }

  stalenessExpiryAt(computerId: string, now: number = this.now()): number {
    const state = this.#hosts.get(computerId);
    if (!state || state.tier === "normal") return Infinity;
    if (now - state.updatedAt > this.#stalenessMs) {
      this.#hosts.delete(computerId);
      return Infinity;
    }
    return state.updatedAt + this.#stalenessMs + 1;
  }

  canAdmit(
    computerId: string,
    work: HostAdmissionWork,
    load: HostLoadSnapshot,
    now: number = this.now(),
  ): HostAdmissionDecision {
    // Cloud and proxy runtimes always pass through and are never staggered by
    // host memory pressure; only protected local Pi work participates when
    // pressure staggering is explicitly enabled.
    if (
      work.passthrough === true ||
      (work.runtimeType !== undefined && work.runtimeType !== "pi")
    ) {
      return { allowed: true };
    }

    const tier = this.effectiveTier(computerId, now);
    if (tier === "normal") {
      return { allowed: true };
    }

    // Resuming a suspended Operation and answering permission approvals must
    // always pass to guarantee forward progress and prevent deadlocks.
    if (work.isResume || work.kind === "approval") {
      return { allowed: true };
    }

    const interactive = isForegroundInteractiveWork(work);

    if (tier === "warning") {
      if (interactive) {
        return { allowed: true };
      }
      // Under warning pressure, suspended waiting_background Operations no
      // longer free capacity for new background tasks, and total in-flight
      // work is gently throttled so memory pressure can subside smoothly.
      const totalInFlight = load.active + load.suspended;
      if (
        load.suspended > 0 ||
        totalInFlight >= this.#warningMaxBackgroundInFlight
      ) {
        return {
          allowed: false,
          reason: "host_memory_pressure",
          tier: "warning",
        };
      }
      return { allowed: true };
    }

    // Critical pressure: reserve 1 guaranteed foreground interactive lane and
    // pause all new background task admissions until pressure relaxes.
    if (interactive && load.activeInteractive < 1) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: "host_memory_pressure",
      tier: "critical",
    };
  }
}

export interface HeartbeatMemoryPolicyFields {
  readonly stagger_enabled: boolean;
  readonly swap_warning_bytes?: number;
  readonly swap_warning_exit_bytes?: number;
  readonly swap_critical_bytes?: number;
  readonly swap_critical_exit_bytes?: number;
  readonly ram_warning_avail_pct?: number;
  readonly ram_warning_exit_avail_pct?: number;
  readonly ram_critical_avail_pct?: number;
  readonly ram_critical_exit_avail_pct?: number;
}

export interface HeartbeatMemoryFields {
  readonly host_memory_pressure?: HostMemoryPressureTier;
  readonly host_swap_used_bytes?: number;
  readonly host_ram_total_bytes?: number;
  readonly host_ram_available_bytes?: number;
  readonly host_memory_pressure_policy?: HeartbeatMemoryPolicyFields;
}

export function observeHostHeartbeat(
  owners: {
    hostAdmission(): HostAdmissionController;
    queue(): { refreshComputer(computerId: string): void };
  },
  computerId: string,
  envelope: HeartbeatMemoryFields,
  platform?: string,
): void {
  if (
    envelope.host_memory_pressure === undefined &&
    envelope.host_swap_used_bytes === undefined &&
    envelope.host_ram_total_bytes === undefined &&
    envelope.host_ram_available_bytes === undefined &&
    envelope.host_memory_pressure_policy === undefined
  ) {
    return;
  }
  const rawPolicy = envelope.host_memory_pressure_policy;
  const policy: HostMemoryPressurePolicyInput | undefined = rawPolicy
    ? {
        staggerEnabled: rawPolicy.stagger_enabled,
        ...(rawPolicy.swap_warning_bytes !== undefined
          ? { swapWarningBytes: rawPolicy.swap_warning_bytes }
          : {}),
        ...(rawPolicy.swap_warning_exit_bytes !== undefined
          ? { swapWarningExitBytes: rawPolicy.swap_warning_exit_bytes }
          : {}),
        ...(rawPolicy.swap_critical_bytes !== undefined
          ? { swapCriticalBytes: rawPolicy.swap_critical_bytes }
          : {}),
        ...(rawPolicy.swap_critical_exit_bytes !== undefined
          ? { swapCriticalExitBytes: rawPolicy.swap_critical_exit_bytes }
          : {}),
        ...(rawPolicy.ram_warning_avail_pct !== undefined
          ? { ramWarningAvailPct: rawPolicy.ram_warning_avail_pct }
          : {}),
        ...(rawPolicy.ram_warning_exit_avail_pct !== undefined
          ? { ramWarningExitAvailPct: rawPolicy.ram_warning_exit_avail_pct }
          : {}),
        ...(rawPolicy.ram_critical_avail_pct !== undefined
          ? { ramCriticalAvailPct: rawPolicy.ram_critical_avail_pct }
          : {}),
        ...(rawPolicy.ram_critical_exit_avail_pct !== undefined
          ? { ramCriticalExitAvailPct: rawPolicy.ram_critical_exit_avail_pct }
          : {}),
      }
    : undefined;
  const transition = owners.hostAdmission().observeHeartbeat(computerId, {
    ...(platform !== undefined ? { platform } : {}),
    ...(envelope.host_memory_pressure !== undefined
      ? { pressure: envelope.host_memory_pressure }
      : {}),
    ...(envelope.host_swap_used_bytes !== undefined
      ? { swapUsedBytes: envelope.host_swap_used_bytes }
      : {}),
    ...(envelope.host_ram_total_bytes !== undefined
      ? { ramTotalBytes: envelope.host_ram_total_bytes }
      : {}),
    ...(envelope.host_ram_available_bytes !== undefined
      ? { ramAvailableBytes: envelope.host_ram_available_bytes }
      : {}),
    ...(policy !== undefined ? { policy } : {}),
  });
  if (transition.previousTier !== transition.tier) {
    logAgentEvent("info", "runner.host_memory_pressure.changed", {
      computer_id: computerId,
      previous_tier: transition.previousTier,
      tier: transition.tier,
      swap_used_bytes: envelope.host_swap_used_bytes,
      ram_total_bytes: envelope.host_ram_total_bytes,
      ram_available_bytes: envelope.host_ram_available_bytes,
    });
  }
  if (transition.relaxed) {
    owners.queue().refreshComputer(computerId);
  }
}

export interface HostEndpointLoadEntry {
  readonly endpoint: {
    readonly computerId: string;
    readonly runtimeType: string;
  };
  readonly active: number;
  readonly suspended: number;
  readonly activeInteractiveLeases: ReadonlySet<symbol>;
}

export interface HostPressureWaiterView {
  readonly kind: string;
  readonly priority: () => number;
  readonly resumeLeaseId?: symbol;
  loggedHostPressure?: boolean;
}

export function isHostUnderPressure(
  gate: HostAdmissionGate | undefined,
  computerId: string,
  now: number,
): boolean {
  return gate !== undefined && gate.effectiveTier(computerId, now) !== "normal";
}

export function shouldDeferForHostPressure(
  gate: HostAdmissionGate | undefined,
  endpoints: Iterable<HostEndpointLoadEntry>,
  endpoint: { readonly computerId: string; readonly runtimeType: string },
  waiter: HostPressureWaiterView,
  now: number,
): boolean {
  if (!gate || endpoint.runtimeType !== "pi") return false;
  let active = 0;
  let suspended = 0;
  let activeInteractive = 0;
  for (const state of endpoints) {
    if (state.endpoint.computerId !== endpoint.computerId) continue;
    active += state.active;
    suspended += state.suspended;
    activeInteractive += state.activeInteractiveLeases.size;
  }
  const decision = gate.canAdmit(
    endpoint.computerId,
    {
      kind: waiter.kind,
      priority: waiter.priority(),
      isResume: waiter.resumeLeaseId !== undefined,
      runtimeType: endpoint.runtimeType,
    },
    { active, suspended, activeInteractive },
    now,
  );
  if (decision.allowed) return false;
  if (!waiter.loggedHostPressure) {
    waiter.loggedHostPressure = true;
    logAgentEvent("info", "model_queue.host_memory_pressure_queued", {
      computer_id: endpoint.computerId,
      runtime_type: endpoint.runtimeType,
      kind: waiter.kind,
      wait_reason: decision.reason,
      pressure_tier: decision.tier,
      host_active: active,
      host_suspended: suspended,
      host_active_interactive: activeInteractive,
    });
  }
  return true;
}
