import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@linger/service-kit";
import { sha256Hex } from "@linger/service-kit/node";
import type { LocalRuntimeType } from "../../../runtime-model-call-teamhub.js";
import {
  clearInitialRuntimeDiagnosticsPending,
  isInitialRuntimeDiagnosticsPending,
  ModelCallError,
  type ModelInvokeBlockedError,
} from "../../../runtime-model-call-diagnostics.js";
import { InvalidMemoryOutputError } from "./sections.js";
import { ProtectedRuleViolationError } from "./tidyup.js";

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

  drainReadyWakes(params: {
    readonly computerId: string;
    readonly readyRuntimeTypes?: readonly TRuntime[];
    readonly nowMs: number;
    readonly dreamMode: TMode;
    readonly resolveDreamTrigger: (agentId: string) => TTrigger | undefined;
    readonly maxAgeMs?: number;
  }): Array<{
    readonly agentId: string;
    readonly signature: string | undefined;
    readonly trigger: TTrigger | undefined;
  }> {
    const wakes: Array<{
      readonly agentId: string;
      readonly signature: string | undefined;
      readonly trigger: TTrigger | undefined;
    }> = [];
    for (const deferred of this.drainReady(
      params.computerId,
      params.readyRuntimeTypes,
      params.nowMs,
      params.maxAgeMs,
    )) {
      const trigger =
        deferred.mode === params.dreamMode
          ? params.resolveDreamTrigger(deferred.agentId)
          : deferred.trigger;
      if (deferred.mode === params.dreamMode && trigger === undefined) continue;
      wakes.push({
        agentId: deferred.agentId,
        signature: deferred.signature,
        trigger,
      });
    }
    return wakes;
  }
}

export function classifyWakeFailure<
  TMode extends string,
  TTrigger extends string,
>(params: {
  readonly deferrals: InitialDiagnosticsDeferrals<
    TMode,
    TTrigger,
    LocalRuntimeType
  >;
  readonly error: unknown;
  readonly agentId: string;
  readonly mode: TMode;
  readonly dreamMode: TMode;
  readonly signature: string | undefined;
  readonly trigger: TTrigger | undefined;
  readonly nowMs: number;
  readonly previousFailures: number | undefined;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
  readonly onDreamFailure: () => void;
}): { readonly failures: number; readonly until: number } {
  if (isInitialRuntimeDiagnosticsPending(params.error)) {
    params.deferrals.record({
      agentId: params.agentId,
      computerId: params.error.computerId,
      runtimeType: params.error.runtimeType,
      mode: params.mode,
      signature: params.signature,
      trigger: params.trigger,
      recordedAtMs: params.nowMs,
    });
  } else {
    params.deferrals.delete(params.agentId);
    if (params.mode === params.dreamMode) params.onDreamFailure();
  }
  const failures = (params.previousFailures ?? 0) + 1;
  return {
    failures,
    until:
      params.nowMs +
      Math.min(params.retryBaseMs * 2 ** (failures - 1), params.retryMaxMs),
  };
}

export function remapDreamDiagnosticsError(
  error: unknown,
  shrinkSteps: number,
  restoreBloatAttemptAt: () => void,
): ModelInvokeBlockedError | undefined {
  if (!isInitialRuntimeDiagnosticsPending(error)) return undefined;
  if (shrinkSteps === 0) {
    restoreBloatAttemptAt();
    return error;
  }
  return clearInitialRuntimeDiagnosticsPending(error);
}

export function reconcileFailureLogDescriptor(error: unknown): {
  readonly level: "info" | "warn";
  readonly event:
    | "agent_memory.reconcile_deferred_standby"
    | "agent_memory.reconcile_deferred_diagnostics_pending"
    | "agent_memory.reconcile_failed";
} {
  if (error instanceof ModelCallError && error.kind === "local_model_standby") {
    return {
      level: "info",
      event: "agent_memory.reconcile_deferred_standby",
    };
  }
  if (isInitialRuntimeDiagnosticsPending(error)) {
    return {
      level: "info",
      event: "agent_memory.reconcile_deferred_diagnostics_pending",
    };
  }
  return { level: "warn", event: "agent_memory.reconcile_failed" };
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

function tryParseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function unfenceCandidateText(text: string): string {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/iu.exec(text);
  return fenced?.[1] ?? text.trim();
}

function extractBalancedJsonRecord(
  text: string,
): Record<string, unknown> | undefined {
  let start = text.indexOf("{");
  while (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    if (closedAt < 0) return undefined;
    const parsed = tryParseJsonRecord(text.slice(start, closedAt + 1));
    if (parsed !== undefined) return parsed;
    start = text.indexOf("{", closedAt + 1);
  }
  return undefined;
}

/**
 * Parses the raw structured candidate object from a final-attempt
 * `ModelCallError.output` using the same extraction rules as `runtime-model-call`
 * so Dream salvage eligibility compares structured candidate identity rather
 * than matching error message prose.
 */
function parseStructuredCandidateRecord(
  raw: string,
): Record<string, unknown> | undefined {
  const direct = tryParseJsonRecord(raw);
  if (direct !== undefined) return direct;
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/giu, "").trim();
  if (/<think\b/iu.test(cleaned)) return undefined;
  if (cleaned !== raw) {
    const afterThink = tryParseJsonRecord(unfenceCandidateText(cleaned));
    if (afterThink !== undefined) return afterThink;
  }
  if (cleaned.startsWith("{")) return undefined;
  for (const match of cleaned.matchAll(
    /```(?:json)?\s*\n([\s\S]*?)\n\s*```/giu,
  )) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    const parsed = tryParseJsonRecord(inner);
    if (parsed !== undefined) return parsed;
  }
  return extractBalancedJsonRecord(cleaned);
}

export function isEligibleFinalProtectedRejection(
  error: unknown,
  rejection:
    | {
        readonly raw: Record<string, unknown>;
        readonly sanitized: Record<string, unknown>;
        readonly error: ProtectedRuleViolationError;
      }
    | undefined,
  outputSchema: Readonly<Record<string, unknown>>,
  checkSchemaProblem: (
    schema: Readonly<Record<string, unknown>>,
    candidate: unknown,
  ) => string | undefined,
): boolean {
  if (!rejection) return false;
  if (!(rejection.error instanceof ProtectedRuleViolationError)) return false;
  if (checkSchemaProblem(outputSchema, rejection.sanitized) !== undefined) {
    return false;
  }
  if (error instanceof ProtectedRuleViolationError) return true;
  if (!(error instanceof ModelCallError) || error.kind !== "invalid_output") {
    return false;
  }
  if (error.output !== undefined) {
    const finalRaw = parseStructuredCandidateRecord(error.output);
    return finalRaw !== undefined && isDeepStrictEqual(finalRaw, rejection.raw);
  }
  return true;
}
