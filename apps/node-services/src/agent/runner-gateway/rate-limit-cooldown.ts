import {
  RuntimeExecutionError,
  type RuntimeExecutionFailure,
} from "../executor/provider.js";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  findRuntimeModel,
  type LocalRuntimeModelCatalog,
  type LocalRuntimeType,
} from "./local-computer-management.js";
import type { ModelSignal } from "./adaptive-limit.js";

/** Minimum parsed cooldown window to guard against clock skew. */
export const MIN_RATE_LIMIT_COOLDOWN_MS = 60_000;
/** Default proactive cooldown when `rate_limited` omits an explicit reset time. */
export const DEFAULT_PROACTIVE_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
/** Maximum explicit cooldown window honored from an upstream reset timestamp. */
export const MAX_RATE_LIMIT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1_000;
/** Maximum explicit cooldown window applied to a BYOK ModelQueue gate. */
export const GATE_EXPLICIT_COOLDOWN_MAX_MS = 15 * 60_000;
/** Throttle interval for repeated proactive cooldown block logs per scope. */
const COOLDOWN_BLOCKED_LOG_THROTTLE_MS = 60_000;

export interface QuotaCooldownTiming {
  readonly cooldownUntilMs: number;
  readonly quotaResetsAt: string;
  readonly retryAfterSeconds: number;
}

export interface ProactiveRateLimitScope {
  readonly runnerId: string;
  readonly agentId: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model?: string;
}

export interface ActiveProactiveRateLimitCooldown {
  readonly cooldownUntilMs: number;
  readonly quotaResetsAt: string;
  readonly retryAfterSeconds: number;
  readonly blockedCount: number;
  readonly shouldLog: boolean;
  readonly detail?: string;
}

interface StoredCooldownEntry {
  cooldownUntilMs: number;
  quotaResetsAt: string;
  detail?: string;
  blockedCount: number;
  lastBlockedLogAt: number;
}

export type FailureWithOptionalCooldown = Pick<
  RuntimeExecutionFailure,
  "code" | "detail" | "quota_resets_at" | "runtime_type"
> & {
  readonly cooldown_until?: unknown;
  readonly retry_after_seconds?: unknown;
};

function clampCooldownUntil(candidateMs: number, nowMs: number): number {
  const minUntil = nowMs + MIN_RATE_LIMIT_COOLDOWN_MS;
  const maxUntil = nowMs + MAX_RATE_LIMIT_COOLDOWN_MS;
  if (candidateMs < minUntil) return minUntil;
  if (candidateMs > maxUntil) return maxUntil;
  return candidateMs;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Extracts explicit cooldown timing from a structured runtime failure payload
 * (`quota_resets_at`, `cooldown_until`, or `retry_after_seconds`) without
 * parsing natural-language error prose.
 */
export function parseQuotaCooldownTiming(
  failure: FailureWithOptionalCooldown | undefined,
  nowMs: number,
): QuotaCooldownTiming | undefined {
  if (!failure) return undefined;
  const parsedAt =
    parseTimestampMs(failure.quota_resets_at) ??
    parseTimestampMs(failure.cooldown_until);
  if (parsedAt !== undefined) {
    const cooldownUntilMs = clampCooldownUntil(parsedAt, nowMs);
    return {
      cooldownUntilMs,
      quotaResetsAt: new Date(cooldownUntilMs).toISOString(),
      retryAfterSeconds: Math.max(
        0,
        Math.round((cooldownUntilMs - nowMs) / 1_000),
      ),
    };
  }
  const retryAfter = failure.retry_after_seconds;
  if (
    typeof retryAfter === "number" &&
    Number.isFinite(retryAfter) &&
    retryAfter > 0
  ) {
    const cooldownUntilMs = clampCooldownUntil(
      nowMs + retryAfter * 1_000,
      nowMs,
    );
    return {
      cooldownUntilMs,
      quotaResetsAt: new Date(cooldownUntilMs).toISOString(),
      retryAfterSeconds: Math.max(
        0,
        Math.round((cooldownUntilMs - nowMs) / 1_000),
      ),
    };
  }
  return undefined;
}

export function buildOverloadModelSignal(
  failure: FailureWithOptionalCooldown,
  nowMs: number,
): Extract<ModelSignal, { readonly type: "overload" }> {
  const cooldown = parseQuotaCooldownTiming(failure, nowMs);
  return {
    type: "overload",
    reason: failure.code === "rate_limited" ? "rate_limit" : "transient",
    ...(cooldown
      ? {
          cooldownUntilMs: cooldown.cooldownUntilMs,
          retryAfterSeconds: cooldown.retryAfterSeconds,
        }
      : {}),
  };
}

export function resolveRateLimitScope(
  runnerId: string,
  agentId: string,
  runtimeType: LocalRuntimeType,
  requestedModel: string | undefined,
  catalog: LocalRuntimeModelCatalog,
): ProactiveRateLimitScope {
  const model = requestedModel?.trim()
    ? (findRuntimeModel(catalog, runtimeType, requestedModel)?.id ??
      requestedModel.trim())
    : (catalog[runtimeType]?.find((entry) => entry.isDefault)?.id ??
      catalog[runtimeType]?.[0]?.id);
  return {
    runnerId,
    agentId,
    runtimeType,
    ...(model ? { model } : {}),
  };
}

export function proactiveRateLimitScopeKey(
  scope: ProactiveRateLimitScope,
): string {
  const normalizedModel = scope.model?.trim().toLowerCase() || "default";
  return `${scope.runnerId}\n${scope.agentId}\n${scope.runtimeType}\n${normalizedModel}`;
}

/**
 * Tracks active per-(computer, agent, runtime, model) rate-limit cooldowns in
 * RunnerOperations so automated `proactive` / `look_around` runs respect
 * explicit `quota_resets_at` windows without spamming retries while interactive
 * user runs, runtime/model switches, and expiry recover immediately.
 */
export class ProactiveRateLimitCooldownTracker {
  readonly #entries = new Map<string, StoredCooldownEntry>();

  record(
    scope: ProactiveRateLimitScope,
    failure: FailureWithOptionalCooldown,
    nowMs: number,
  ): {
    readonly entered: boolean;
    readonly cooldownUntilMs: number;
    readonly quotaResetsAt: string;
    readonly retryAfterSeconds: number;
  } {
    const key = proactiveRateLimitScopeKey(scope);
    const parsed = parseQuotaCooldownTiming(failure, nowMs);
    const cooldownUntilMs =
      parsed?.cooldownUntilMs ??
      nowMs + DEFAULT_PROACTIVE_RATE_LIMIT_COOLDOWN_MS;
    const quotaResetsAt =
      parsed?.quotaResetsAt ?? new Date(cooldownUntilMs).toISOString();
    const detail = failure.detail?.trim() || undefined;

    const existing = this.#entries.get(key);
    if (!existing || existing.cooldownUntilMs <= nowMs) {
      this.#entries.set(key, {
        cooldownUntilMs,
        quotaResetsAt,
        ...(detail ? { detail } : {}),
        blockedCount: 0,
        lastBlockedLogAt: 0,
      });
      return {
        entered: true,
        cooldownUntilMs,
        quotaResetsAt,
        retryAfterSeconds: Math.max(
          0,
          Math.round((cooldownUntilMs - nowMs) / 1_000),
        ),
      };
    }

    let entered = false;
    if (cooldownUntilMs > existing.cooldownUntilMs) {
      existing.cooldownUntilMs = cooldownUntilMs;
      existing.quotaResetsAt = quotaResetsAt;
      entered = true;
    }
    if (detail) {
      existing.detail = detail;
    }
    return {
      entered,
      cooldownUntilMs: existing.cooldownUntilMs,
      quotaResetsAt: existing.quotaResetsAt,
      retryAfterSeconds: Math.max(
        0,
        Math.round((existing.cooldownUntilMs - nowMs) / 1_000),
      ),
    };
  }

  observeOperationOutcome(
    scope: ProactiveRateLimitScope,
    outcome: string,
    failure: FailureWithOptionalCooldown | undefined,
    nowMs: number,
  ): void {
    if (failure?.code === "rate_limited") {
      const recorded = this.record(scope, failure, nowMs);
      if (recorded.entered) {
        logAgentEvent("warn", "runner.operation.rate_limit_cooldown_entered", {
          runnerId: scope.runnerId,
          agentId: scope.agentId,
          runtimeType: scope.runtimeType,
          ...(scope.model ? { model: scope.model } : {}),
          cooldownUntil: recorded.quotaResetsAt,
          retryAfterSeconds: recorded.retryAfterSeconds,
        });
      }
      return;
    }
    if (outcome === "operation.completed") {
      this.clear(scope);
    }
  }

  assertStartReady(
    target: {
      readonly runKind?: string;
      readonly runnerId: string;
      readonly agentId: string;
      readonly request: { readonly kind: string };
    },
    endpoint: {
      readonly runtimeType: LocalRuntimeType;
      readonly model?: string;
    },
    catalog: LocalRuntimeModelCatalog,
    nowMs: number,
  ): void {
    if (target.runKind !== "proactive" || target.request.kind !== "run.start")
      return;
    const scope = resolveRateLimitScope(
      target.runnerId,
      target.agentId,
      endpoint.runtimeType,
      endpoint.model,
      catalog,
    );
    this.assertProactiveReady(scope, nowMs);
  }

  observeRelease(
    operation: {
      readonly start: {
        readonly runner_id: string;
        readonly agent_id: string;
        readonly runtime_type: LocalRuntimeType;
        readonly request: {
          readonly kind: string;
          readonly runtime: { readonly model?: string };
        };
      };
      readonly failure?: FailureWithOptionalCooldown;
    },
    outcome: string,
    catalog: LocalRuntimeModelCatalog,
    nowMs: number,
  ): void {
    if (operation.start.request.kind !== "run.start") return;
    const scope = resolveRateLimitScope(
      operation.start.runner_id,
      operation.start.agent_id,
      operation.start.runtime_type,
      operation.start.request.runtime.model,
      catalog,
    );
    this.observeOperationOutcome(scope, outcome, operation.failure, nowMs);
  }

  assertProactiveReady(scope: ProactiveRateLimitScope, nowMs: number): void {
    const active = this.checkAndNoteBlocked(scope, nowMs);
    if (!active) return;
    if (active.shouldLog) {
      logAgentEvent("info", "runner.operation.proactive_cooldown_blocked", {
        runnerId: scope.runnerId,
        agentId: scope.agentId,
        runtimeType: scope.runtimeType,
        ...(scope.model ? { model: scope.model } : {}),
        cooldownUntil: active.quotaResetsAt,
        retryAfterSeconds: active.retryAfterSeconds,
        blockedCount: active.blockedCount,
      });
    }
    throw buildProactiveCooldownBlockedError(scope, active);
  }

  checkAndNoteBlocked(
    scope: ProactiveRateLimitScope,
    nowMs: number,
  ): ActiveProactiveRateLimitCooldown | undefined {
    const key = proactiveRateLimitScopeKey(scope);
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.cooldownUntilMs <= nowMs) {
      this.#entries.delete(key);
      return undefined;
    }
    entry.blockedCount += 1;
    const shouldLog =
      entry.lastBlockedLogAt === 0 ||
      nowMs - entry.lastBlockedLogAt >= COOLDOWN_BLOCKED_LOG_THROTTLE_MS;
    if (shouldLog) {
      entry.lastBlockedLogAt = nowMs;
    }
    return {
      cooldownUntilMs: entry.cooldownUntilMs,
      quotaResetsAt: entry.quotaResetsAt,
      retryAfterSeconds: Math.max(
        0,
        Math.round((entry.cooldownUntilMs - nowMs) / 1_000),
      ),
      blockedCount: entry.blockedCount,
      shouldLog,
      ...(entry.detail ? { detail: entry.detail } : {}),
    };
  }

  clear(scope: ProactiveRateLimitScope): boolean {
    return this.#entries.delete(proactiveRateLimitScopeKey(scope));
  }

  clearForComputer(runnerId: string): void {
    const prefix = `${runnerId}\n`;
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) {
        this.#entries.delete(key);
      }
    }
  }
}

export function buildProactiveCooldownBlockedError(
  scope: ProactiveRateLimitScope,
  active: ActiveProactiveRateLimitCooldown,
): RuntimeExecutionError {
  return new RuntimeExecutionError({
    code: "rate_limited",
    runtime_type: scope.runtimeType,
    quota_resets_at: active.quotaResetsAt,
    detail:
      active.detail ??
      `${scope.runtimeType} rate limit cooldown active until ${active.quotaResetsAt}`,
  });
}

export function resolveExplicitGateCooldownUntil(
  cooldownUntilMs: number | undefined,
  nowMs: number,
): number {
  if (
    typeof cooldownUntilMs !== "number" ||
    !Number.isFinite(cooldownUntilMs) ||
    cooldownUntilMs <= nowMs
  ) {
    return 0;
  }
  return Math.min(cooldownUntilMs, nowMs + GATE_EXPLICIT_COOLDOWN_MAX_MS);
}
