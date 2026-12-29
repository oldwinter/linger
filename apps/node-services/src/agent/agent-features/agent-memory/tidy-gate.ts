import { sha256Hex } from "@linger/service-kit/node";
import { InvalidMemoryOutputError } from "./sections.js";

// Minimum interval between manual `teamhub memory tidy` calls for the same Agent.
const MANUAL_TIDY_COOLDOWN_MS = 60_000;

export type MemoryTidyStatus =
  | "started"
  | "already_running"
  | "rate_limited"
  | "noop";

export interface MemoryTidyResult {
  readonly status: MemoryTidyStatus;
  readonly message: string;
  readonly retryAfterSeconds?: number;
}

/**
 * Enforces single-flight deduplication and per-Agent cooldown for manual
 * `teamhub memory tidy` invocations.
 */
export class MemoryTidyGate {
  readonly #lastManualTidyAt = new Map<string, number>();

  evaluate(params: {
    readonly agentId: string;
    readonly aborted: boolean;
    readonly running: boolean;
    readonly now: number;
    readonly onStart: (trimmedAgentId: string) => void;
  }): MemoryTidyResult {
    const trimmed = params.agentId.trim();
    if (!trimmed) {
      return { status: "noop", message: "Agent ID is empty" };
    }
    if (params.aborted) {
      return {
        status: "noop",
        message: "Agent memory maintenance is shutting down",
      };
    }
    if (params.running) {
      return {
        status: "already_running",
        message: "Memory consolidation is already running for this Agent",
      };
    }
    const lastManual = this.#lastManualTidyAt.get(trimmed);
    if (
      lastManual !== undefined &&
      params.now - lastManual < MANUAL_TIDY_COOLDOWN_MS
    ) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((MANUAL_TIDY_COOLDOWN_MS - (params.now - lastManual)) / 1000),
      );
      return {
        status: "rate_limited",
        message: "Memory tidy was triggered recently; retry after cooldown",
        retryAfterSeconds,
      };
    }
    this.#lastManualTidyAt.set(trimmed, params.now);
    params.onStart(trimmed);
    return {
      status: "started",
      message: "Memory consolidation pass started",
    };
  }
}

export const MAX_DIAGNOSTICS_DEFERRAL_AGE_MS = 10 * 60_000;

export interface DeferredDiagnosticsPass<
  TMode extends string,
  TTrigger extends string,
  TRuntime extends string,
> {
  readonly agentId: string;
  readonly computerId: string | undefined;
  readonly runtimeType: TRuntime | undefined;
  readonly mode: TMode;
  readonly signature: string | undefined;
  readonly trigger: TTrigger | undefined;
  readonly recordedAtMs: number;
}

/**
 * Tracks per-Agent passes deferred pre-dispatch while a connected Computer's
 * initial Runtime diagnostics are backfilling, and atomically drains matching
 * entries once that Runtime becomes ready so duplicate readiness events never
 * cause double dispatches.
 */
export class InitialDiagnosticsDeferrals<
  TMode extends string,
  TTrigger extends string,
  TRuntime extends string,
> {
  readonly #entries = new Map<
    string,
    DeferredDiagnosticsPass<TMode, TTrigger, TRuntime>
  >();

  record(entry: DeferredDiagnosticsPass<TMode, TTrigger, TRuntime>): void {
    this.#entries.set(entry.agentId, entry);
  }

  delete(agentId: string): void {
    this.#entries.delete(agentId);
  }

  prune(
    activeAgents: { has(agentId: string): boolean },
    nowMs: number,
    maxAgeMs = MAX_DIAGNOSTICS_DEFERRAL_AGE_MS,
  ): void {
    for (const [agentId, entry] of this.#entries) {
      if (!activeAgents.has(agentId) || nowMs - entry.recordedAtMs > maxAgeMs) {
        this.#entries.delete(agentId);
      }
    }
  }

  drainReady(
    computerId: string,
    readyRuntimeTypes?: readonly TRuntime[],
    nowMs?: number,
    maxAgeMs = MAX_DIAGNOSTICS_DEFERRAL_AGE_MS,
  ): DeferredDiagnosticsPass<TMode, TTrigger, TRuntime>[] {
    const matched: DeferredDiagnosticsPass<TMode, TTrigger, TRuntime>[] = [];
    for (const [agentId, entry] of [...this.#entries]) {
      if (nowMs !== undefined && nowMs - entry.recordedAtMs > maxAgeMs) {
        this.#entries.delete(agentId);
        continue;
      }
      if (entry.computerId !== undefined && entry.computerId !== computerId) {
        continue;
      }
      if (
        entry.runtimeType !== undefined &&
        readyRuntimeTypes !== undefined &&
        !readyRuntimeTypes.includes(entry.runtimeType)
      ) {
        continue;
      }
      this.#entries.delete(agentId);
      matched.push(entry);
    }
    return matched;
  }
}

export function memoryTargetKey(
  computerId: string,
  runtime: string,
  model: string,
): string {
  const encoded = JSON.stringify([computerId, runtime, model]);
  if (Buffer.byteLength(encoded, "utf8") <= 512) return encoded;
  return sha256Hex(encoded);
}

export function outputText(
  value: Record<string, unknown>,
  field: string,
  limit: number,
): string {
  const text = value[field];
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > limit)
    throw new InvalidMemoryOutputError(`Invalid memory output: ${field}`);
  return text;
}
