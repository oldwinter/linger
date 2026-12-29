import type { AgentLogger } from "../observability/agent-log.js";
import type { RunEvent, RuntimeExecutionFailure } from "./provider.js";
import type {
  RuntimeCumulativeUsageSource,
  RuntimeLastUsageSource,
  RuntimeTruncatedReason,
  RuntimeTurnMetricsGranularity,
  RuntimeTurnMetricsStep,
  RuntimeUsageTokenCounts,
  RuntimeUsageUpdatedEvent,
} from "./runtime-status.js";

/** The Run's own agent in `agent.model_request`; a sub-agent logs its id. */
const MAIN_AGENT = "main";
const MAX_TURN_METRICS_STEPS = 32;
export const DEFAULT_MID_TURN_USAGE_THROTTLE_MS = 2_000;
const ACP_RUNTIME_TYPES = new Set([
  "antigravity",
  "acp",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
]);
const TRANSCRIPT_STEP_MESSAGE_ID_PREFIX = "transcript-step-";
const USAGE_STEP_MESSAGE_ID_PREFIX = "usage-step-";
const USAGE_VERIFIED_STEP_MESSAGE_ID_PREFIX = "usage-verified-step-";
const CONTEXT_USED_STEP_MESSAGE_ID_PREFIX = "context-used-step-";
const MIN_CLIENT_DECODE_MS = 50;
const MIN_CLIENT_DECODE_OUTPUT_TOKENS = 2;
const MAX_TOKENS_PER_SECOND = 1e7;
const MAX_TELEMETRY_DURATION_MS = 31_536_000_000;
const LOCAL_INFERENCE_ENGINES = new Set([
  "llama.cpp",
  "polystrata",
  "omlx",
  "mlx",
]);

function sanitizeTokensPerSecond(value: unknown): number | undefined {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TOKENS_PER_SECOND
  ) {
    return undefined;
  }
  const rounded = Math.round(value * 100) / 100;
  if (
    !Number.isFinite(rounded) ||
    rounded <= 0 ||
    rounded > MAX_TOKENS_PER_SECOND
  ) {
    return undefined;
  }
  return rounded;
}

function sanitizeDurationMs(
  value: unknown,
  allowZero: boolean,
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  if (allowZero ? value < 0 : value <= 0) {
    return undefined;
  }
  if (value > MAX_TELEMETRY_DURATION_MS) {
    return undefined;
  }
  return value;
}

function isLocalModelIdentifier(model: string | undefined): boolean {
  if (!model) return false;
  const lower = model.trim().toLowerCase();
  return (
    lower === "pi-default" ||
    lower === "localmodels/localmodels-agent" ||
    lower.startsWith("localmodels-lib-") ||
    lower.startsWith("localmodels-library/") ||
    lower.startsWith("omlx/") ||
    lower.startsWith("mlx/")
  );
}

function resolveIsLocalInference(
  engine: string | undefined,
  model: string | undefined,
): boolean | undefined {
  if (engine !== undefined) {
    return (
      LOCAL_INFERENCE_ENGINES.has(engine.trim().toLowerCase()) ||
      isLocalModelIdentifier(model)
    );
  }
  if (isLocalModelIdentifier(model)) {
    return true;
  }
  return undefined;
}

export function normalizeLocalRuntimeType(
  runtimeName: string | undefined,
): RuntimeExecutionFailure["runtime_type"] | undefined {
  switch (runtimeName) {
    case "codex":
    case "claude":
    case "pi":
    case "antigravity":
    case "acp":
    case "gemini":
    case "cursor":
    case "opencode":
    case "hermes":
    case "dsh":
      return runtimeName;
    default:
      return undefined;
  }
}

function isACPRuntimeType(runtimeType: string | undefined): boolean {
  return (
    typeof runtimeType === "string" && ACP_RUNTIME_TYPES.has(runtimeType.trim())
  );
}

function isUsedOnlyUsage(usage: RuntimeUsageTokenCounts): boolean {
  return (
    usage.input > 0 &&
    usage.cacheRead <= 0 &&
    usage.cacheWrite <= 0 &&
    usage.output <= 0
  );
}

function nonNegativeInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function clampUnitRatio(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function parseKVCacheDegradedActivity(
  event: Extract<RunEvent, { type: "activity.started" }>,
): {
  kvHitRatio?: number;
  cumulativeKvHitRatio?: number;
  kvDegradedReason?: string;
} | null {
  if (event.kind !== "recovery" || event.title !== "kv_cache_degraded") {
    return null;
  }
  const block = event.content?.find((item) => item.format === "json");
  if (!block) return null;
  try {
    const parsed = JSON.parse(block.content) as Record<string, unknown>;
    const reason =
      typeof parsed.kv_degraded_reason === "string" &&
      parsed.kv_degraded_reason.trim().length > 0
        ? parsed.kv_degraded_reason.trim().slice(0, 64)
        : undefined;
    const kvHitRatio = clampUnitRatio(parsed.kv_hit_ratio);
    const cumulativeKvHitRatio = clampUnitRatio(parsed.cumulative_kv_hit_ratio);
    if (
      reason === undefined &&
      kvHitRatio === undefined &&
      cumulativeKvHitRatio === undefined
    ) {
      return null;
    }
    return {
      ...(kvHitRatio === undefined ? {} : { kvHitRatio }),
      ...(cumulativeKvHitRatio === undefined ? {} : { cumulativeKvHitRatio }),
      ...(reason === undefined ? {} : { kvDegradedReason: reason }),
    };
  } catch {
    return null;
  }
}

const TRUNCATED_REPLY_CALL_ID_PREFIX = "truncated-reply-";

function parseTruncatedReplyMessageId(
  event: Extract<RunEvent, { type: "tool.returned" }>,
): string | undefined {
  if (
    event.isError ||
    typeof event.callId !== "string" ||
    !event.callId.startsWith(TRUNCATED_REPLY_CALL_ID_PREFIX) ||
    typeof event.output !== "string"
  ) {
    return undefined;
  }
  const trimmed = event.output.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return undefined;
    const rawId = (parsed as { truncated_message_id?: unknown })
      .truncated_message_id;
    if (typeof rawId !== "string") return undefined;
    const id = rawId.trim();
    if (!id || [...id].length > 128 || /\s/u.test(id)) return undefined;
    return id;
  } catch {
    return undefined;
  }
}

/**
 * Logs each model request and tool call of one Run attempt under its run_id,
 * aggregates compact numeric turn metrics for phase waterfalls, and produces
 * throttled mid-turn and final `usage.updated` presentation snapshots.
 */
export class RunTimeline {
  readonly #logger: AgentLogger;
  readonly #runId: string;
  readonly #attempt: number;
  readonly #midTurnThrottleMs: number;
  readonly #runtimeType: string | undefined;
  readonly #sequences = new Map<string, number>();
  readonly #calledAt = new Map<string, number | undefined>();
  readonly #openTools = new Set<string>();
  #toolWaves = 0;
  #waveOpen = false;
  #mainRequestCount = 0;
  #returnedToolsSinceLastMainResponse = 0;
  #returnedToolsSincePrevMainResponse = 0;
  #returnedToolsAtLastMainResponse = 0;
  #wavesAtLastMainResponse = 0;
  #lastMainResponseTranscriptVerified = false;
  #lastMainResponseUsageVerified = false;
  #lastMainResponseContextUsed = false;
  #lastMainResponseUsageSource: "usage" | "context_used" | undefined;
  #hasContextUsedOnlyStep = false;
  #hasRealUsedOnlyStep = false;
  #firstStartedAtUnixMs: number | undefined;
  #firstItemAtUnixMs: number | undefined;
  #firstStepGranularity: RuntimeTurnMetricsGranularity | undefined;
  #lastRespondedAtUnixMs: number | undefined;
  #lastModel: string | undefined;
  #lastEngine: string | undefined;
  #lastUsage: RuntimeUsageTokenCounts | undefined;
  #hasSubAgentRequests = false;
  #hasRecovered = false;
  #cumulativeInput = 0;
  #cumulativeCacheRead = 0;
  #cumulativeCacheWrite = 0;
  #cumulativeOutput = 0;
  #cumulativeReasoning = 0;
  #hasReasoning = false;
  #requestCount = 0;
  #toolCount = 0;
  #toolErrorCount = 0;
  #toolTotalMs = 0;
  #totalPromptMs = 0;
  #hasPromptMs = false;
  #observedDecodeMs = 0;
  #weightedDecodeMs = 0;
  #weightedOutputTokens = 0;
  #weightedDecodeSteps = 0;
  #singleStepExplicitTps: number | undefined;
  #fallbackExplicitTps: number | undefined;
  #kvHitRatio: number | undefined;
  #cumulativeKvHitRatio: number | undefined;
  #kvDegradedReason: string | undefined;
  #lastTruncatedReason: RuntimeTruncatedReason | undefined;
  #truncatedMessageId: string | undefined;
  #promptCacheExpiresAt: string | undefined;
  #promptCacheEstimated: boolean | undefined;
  #promptCacheTokens: number | undefined;
  #promptCacheTtlSeconds: number | undefined;
  readonly #steps: RuntimeTurnMetricsStep[] = [];
  #lastEmittedRequestCount = 0;
  #lastEmittedToolCount = 0;
  #lastEmittedAtMs = 0;
  #lastEmittedKvDegradedReason: string | undefined;
  #lastEmittedTruncatedReason: RuntimeTruncatedReason | undefined;
  #lastEmittedTruncatedMessageId: string | undefined;
  #finalEmitted = false;

  constructor(
    logger: AgentLogger,
    runId: string,
    attempt: number,
    options?: {
      readonly midTurnThrottleMs?: number;
      readonly runtimeType?: string;
    },
  ) {
    this.#logger = logger;
    this.#runId = runId;
    this.#attempt = attempt;
    this.#midTurnThrottleMs =
      options?.midTurnThrottleMs ?? DEFAULT_MID_TURN_USAGE_THROTTLE_MS;
    this.#runtimeType = options?.runtimeType?.trim() || undefined;
  }

  /**
   * Reopens the timeline before an empty-turn recovery or resumed yield turn
   * for the same `local_run_id` so subsequent provider steps accumulate onto
   * the initial turn and recompute run-wide cache hit ratio instead of
   * resetting counts or inheriting a provider-local 0% ratio.
   */
  reopenForRecovery(): void {
    this.#finalEmitted = false;
    this.#hasRecovered = true;
  }

  observe(event: RunEvent): void {
    switch (event.type) {
      case "model.responded": {
        const agent = event.agent?.id ?? MAIN_AGENT;
        const sequence = (this.#sequences.get(agent) ?? 0) + 1;
        this.#sequences.set(agent, sequence);
        const input = nonNegativeInt(event.usage.input);
        const cacheRead = nonNegativeInt(event.usage.cacheRead);
        const cacheWrite = nonNegativeInt(event.usage.cacheWrite);
        const output = nonNegativeInt(event.usage.output);
        const reasoning =
          event.usage.reasoning === undefined
            ? undefined
            : nonNegativeInt(event.usage.reasoning);
        const promptTokens = input + cacheRead + cacheWrite;

        const usageRecord: RuntimeUsageTokenCounts = {
          input,
          cacheRead,
          cacheWrite,
          output,
          ...(reasoning === undefined ? {} : { reasoning }),
        };
        // Strictly distinguish per-step context-window occupancy readings
        // (`context_used`) from real token consumption:
        // - Explicit `usageSource` (or daemon messageId prefix `usage-step-`,
        //   `usage-verified-step-`, `transcript-step-`, `context-used-step-`)
        //   is authoritative, so real input-only usage (150 in / 0 out) is
        //   preserved.
        // - For older Local Daemons that omit `usageSource` / step prefixes on
        //   ACP runtimes, conservatively isolate used-only readings (input > 0,
        //   output/cache == 0) as window occupancy so legacy 8192 context_used
        //   is never summed with real 100/50 consumption into 8342.
        const explicitUsageSource: "usage" | "context_used" | undefined =
          event.usageSource ??
          (typeof event.messageId === "string"
            ? event.messageId.startsWith(CONTEXT_USED_STEP_MESSAGE_ID_PREFIX)
              ? "context_used"
              : event.messageId.startsWith(USAGE_STEP_MESSAGE_ID_PREFIX) ||
                  event.messageId.startsWith(
                    USAGE_VERIFIED_STEP_MESSAGE_ID_PREFIX,
                  ) ||
                  event.messageId.startsWith(TRANSCRIPT_STEP_MESSAGE_ID_PREFIX)
                ? "usage"
                : undefined
            : undefined);
        const isContextUsedOnlyStep =
          explicitUsageSource === "context_used" ||
          (explicitUsageSource === undefined &&
            isACPRuntimeType(this.#runtimeType) &&
            isUsedOnlyUsage(usageRecord));

        this.#requestCount += 1;
        if (agent !== MAIN_AGENT) {
          this.#hasSubAgentRequests = true;
        }
        if (isContextUsedOnlyStep) {
          this.#hasContextUsedOnlyStep = true;
        } else {
          if (isUsedOnlyUsage(usageRecord)) {
            this.#hasRealUsedOnlyStep = true;
          }
          this.#cumulativeInput += input;
          this.#cumulativeCacheRead += cacheRead;
          this.#cumulativeCacheWrite += cacheWrite;
          this.#cumulativeOutput += output;
          if (reasoning !== undefined) {
            this.#hasReasoning = true;
            this.#cumulativeReasoning += reasoning;
          }
        }
        const cumPromptTokens =
          this.#cumulativeInput +
          this.#cumulativeCacheRead +
          this.#cumulativeCacheWrite;
        const derivedKvHitRatio = isContextUsedOnlyStep
          ? undefined
          : (clampUnitRatio(event.kvHitRatio) ??
            (promptTokens > 0
              ? clampUnitRatio(cacheRead / promptTokens)
              : undefined));
        const mustRecomputeRunWideKvRatio =
          this.#hasSubAgentRequests || this.#hasRecovered;
        const derivedCumKvHitRatio = isContextUsedOnlyStep
          ? undefined
          : mustRecomputeRunWideKvRatio
            ? cumPromptTokens > 0
              ? clampUnitRatio(this.#cumulativeCacheRead / cumPromptTokens)
              : undefined
            : (clampUnitRatio(event.cumulativeKvHitRatio) ??
              (cumPromptTokens > 0
                ? clampUnitRatio(this.#cumulativeCacheRead / cumPromptTokens)
                : undefined));
        const degradedReason =
          typeof event.kvDegradedReason === "string" &&
          event.kvDegradedReason.trim().length > 0
            ? event.kvDegradedReason.trim().slice(0, 64)
            : undefined;
        const stepTruncatedReason: RuntimeTruncatedReason | undefined =
          event.truncatedReason === "max_tokens" ? "max_tokens" : undefined;
        const stepUsageRecord: RuntimeUsageTokenCounts = isContextUsedOnlyStep
          ? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
          : usageRecord;
        const startedAt = nonNegativeInt(event.startedAtUnixMs);
        const respondedAt = Math.max(
          startedAt,
          nonNegativeInt(event.respondedAtUnixMs),
        );
        const firstItemAt =
          event.firstItemAtUnixMs === undefined
            ? undefined
            : Math.min(
                respondedAt,
                Math.max(startedAt, nonNegativeInt(event.firstItemAtUnixMs)),
              );
        const trimmedModel = event.model?.trim().slice(0, 200) || undefined;
        const trimmedEngine =
          typeof event.engine === "string" && event.engine.trim().length > 0
            ? event.engine.trim().slice(0, 64)
            : undefined;
        const rawPromptMs = sanitizeDurationMs(event.promptMs, true);
        const stepPromptMs =
          rawPromptMs === undefined ? undefined : Math.round(rawPromptMs);
        if (rawPromptMs !== undefined) {
          this.#hasPromptMs = true;
          this.#totalPromptMs += rawPromptMs;
        }
        const rawEngineDecodeMs = sanitizeDurationMs(event.decodeMs, false);
        const explicitEngineTps = sanitizeTokensPerSecond(
          event.tokensPerSecond,
        );
        const hasUnisolatedToolSpan =
          isACPRuntimeType(this.#runtimeType) &&
          (this.#returnedToolsSinceLastMainResponse > 0 ||
            this.#openTools.size > 0);
        let stepDecodeMs: number | undefined;
        let stepTokensPerSecond: number | undefined;
        if (rawEngineDecodeMs !== undefined) {
          stepDecodeMs = Math.max(1, Math.round(rawEngineDecodeMs));
          if (explicitEngineTps !== undefined) {
            stepTokensPerSecond = explicitEngineTps;
          } else if (output > 0) {
            stepTokensPerSecond = sanitizeTokensPerSecond(
              output / (rawEngineDecodeMs / 1000),
            );
          }
          if (output > 0) {
            this.#observedDecodeMs += rawEngineDecodeMs;
            this.#weightedDecodeMs += rawEngineDecodeMs;
            this.#weightedOutputTokens += output;
            this.#weightedDecodeSteps += 1;
            this.#singleStepExplicitTps =
              this.#weightedDecodeSteps === 1 ? explicitEngineTps : undefined;
          } else if (
            explicitEngineTps !== undefined &&
            this.#requestCount === 1
          ) {
            this.#fallbackExplicitTps = explicitEngineTps;
          }
        } else if (explicitEngineTps !== undefined) {
          stepTokensPerSecond = explicitEngineTps;
          if (output > 0) {
            const inferredDecodeMs = sanitizeDurationMs(
              (output / explicitEngineTps) * 1000,
              false,
            );
            if (inferredDecodeMs !== undefined) {
              this.#weightedDecodeMs += inferredDecodeMs;
              this.#weightedOutputTokens += output;
              this.#weightedDecodeSteps += 1;
              this.#singleStepExplicitTps =
                this.#weightedDecodeSteps === 1 ? explicitEngineTps : undefined;
            }
          } else if (this.#requestCount === 1) {
            this.#fallbackExplicitTps = explicitEngineTps;
          }
        } else if (
          event.granularity === "delta" &&
          !hasUnisolatedToolSpan &&
          !isContextUsedOnlyStep &&
          firstItemAt !== undefined &&
          respondedAt - firstItemAt >= MIN_CLIENT_DECODE_MS &&
          output >= MIN_CLIENT_DECODE_OUTPUT_TOKENS
        ) {
          const observedDecodeMs = sanitizeDurationMs(
            respondedAt - firstItemAt,
            false,
          );
          if (observedDecodeMs !== undefined) {
            const derivedTps = sanitizeTokensPerSecond(
              output / (observedDecodeMs / 1000),
            );
            if (derivedTps !== undefined) {
              stepDecodeMs = Math.max(1, Math.round(observedDecodeMs));
              stepTokensPerSecond = derivedTps;
              this.#observedDecodeMs += observedDecodeMs;
              this.#weightedDecodeMs += observedDecodeMs;
              this.#weightedOutputTokens += output;
              this.#weightedDecodeSteps += 1;
              this.#singleStepExplicitTps = undefined;
            }
          }
        }

        // Keep run-wide timing bounds, first-step granularity/firstItemAt
        // provenance, and cumulative KV ratio consistent across main, sub-agent,
        // and recovery steps.
        if (
          this.#firstStartedAtUnixMs === undefined ||
          startedAt < this.#firstStartedAtUnixMs
        ) {
          this.#firstStartedAtUnixMs = startedAt;
          this.#firstItemAtUnixMs = firstItemAt;
          this.#firstStepGranularity = event.granularity;
        }
        if (
          this.#lastRespondedAtUnixMs === undefined ||
          respondedAt > this.#lastRespondedAtUnixMs
        ) {
          this.#lastRespondedAtUnixMs = respondedAt;
        }
        if (derivedCumKvHitRatio !== undefined) {
          this.#cumulativeKvHitRatio = derivedCumKvHitRatio;
        }

        if (agent === MAIN_AGENT || this.#lastUsage === undefined) {
          if (agent === MAIN_AGENT) {
            this.#mainRequestCount += 1;
            this.#returnedToolsSincePrevMainResponse =
              this.#returnedToolsSinceLastMainResponse;
            this.#returnedToolsSinceLastMainResponse = 0;
            this.#returnedToolsAtLastMainResponse = this.#toolCount;
            this.#wavesAtLastMainResponse = this.#toolWaves;
            this.#lastMainResponseTranscriptVerified =
              typeof event.messageId === "string" &&
              event.messageId.startsWith(TRANSCRIPT_STEP_MESSAGE_ID_PREFIX);
            this.#lastMainResponseUsageVerified =
              typeof event.messageId === "string" &&
              event.messageId.startsWith(USAGE_VERIFIED_STEP_MESSAGE_ID_PREFIX);
            this.#lastMainResponseContextUsed = isContextUsedOnlyStep;
            this.#lastMainResponseUsageSource = explicitUsageSource;
            // Reflect the main agent's latest step truncation status and clear
            // any prior truncated-message binding so an earlier complete reply
            // is never mis-labeled by a subsequent private cutoff.
            this.#lastTruncatedReason = stepTruncatedReason;
            this.#truncatedMessageId = undefined;
          }
          this.#lastUsage = usageRecord;
          if (trimmedModel) this.#lastModel = trimmedModel;
          if (trimmedEngine) this.#lastEngine = trimmedEngine;
          if (derivedKvHitRatio !== undefined) {
            this.#kvHitRatio = derivedKvHitRatio;
          }
          if (degradedReason !== undefined) {
            this.#kvDegradedReason = degradedReason;
          }
          const stepCachedPromptTokens = cacheRead + cacheWrite;
          const stepIsLocal = resolveIsLocalInference(
            trimmedEngine ?? this.#lastEngine,
            trimmedModel ?? this.#lastModel,
          );
          if (
            !isContextUsedOnlyStep &&
            stepIsLocal !== true &&
            stepCachedPromptTokens > 0 &&
            typeof event.promptCacheTtlSeconds === "number" &&
            Number.isInteger(event.promptCacheTtlSeconds) &&
            event.promptCacheTtlSeconds > 0 &&
            event.promptCacheTtlSeconds <= 86_400
          ) {
            const explicitExpires =
              typeof event.promptCacheExpiresAt === "string" &&
              Number.isFinite(Date.parse(event.promptCacheExpiresAt))
                ? new Date(Date.parse(event.promptCacheExpiresAt)).toISOString()
                : respondedAt > 0
                  ? new Date(
                      respondedAt + event.promptCacheTtlSeconds * 1000,
                    ).toISOString()
                  : undefined;
            this.#promptCacheExpiresAt = explicitExpires;
            this.#promptCacheEstimated = event.promptCacheEstimated === true;
            this.#promptCacheTokens = stepCachedPromptTokens;
            this.#promptCacheTtlSeconds = event.promptCacheTtlSeconds;
          } else {
            this.#promptCacheExpiresAt = undefined;
            this.#promptCacheEstimated = undefined;
            this.#promptCacheTokens = undefined;
            this.#promptCacheTtlSeconds = undefined;
          }
        }

        const step: RuntimeTurnMetricsStep = {
          sequence: this.#requestCount,
          ...(trimmedModel === undefined ? {} : { model: trimmedModel }),
          granularity: event.granularity,
          startedAtUnixMs: startedAt,
          ...(firstItemAt === undefined
            ? {}
            : { firstItemAtUnixMs: firstItemAt }),
          respondedAtUnixMs: respondedAt,
          usage: stepUsageRecord,
          ...(derivedKvHitRatio === undefined
            ? {}
            : { kvHitRatio: derivedKvHitRatio }),
          ...(derivedCumKvHitRatio === undefined
            ? {}
            : { cumulativeKvHitRatio: derivedCumKvHitRatio }),
          ...(degradedReason === undefined
            ? {}
            : { kvDegradedReason: degradedReason }),
          ...(trimmedEngine === undefined ? {} : { engine: trimmedEngine }),
          ...(stepPromptMs === undefined ? {} : { promptMs: stepPromptMs }),
          ...(stepDecodeMs === undefined ? {} : { decodeMs: stepDecodeMs }),
          ...(stepTokensPerSecond === undefined
            ? {}
            : { tokensPerSecond: stepTokensPerSecond }),
          ...(stepTruncatedReason === undefined
            ? {}
            : { truncatedReason: stepTruncatedReason }),
        };
        if (this.#steps.length >= MAX_TURN_METRICS_STEPS) {
          this.#steps.shift();
        }
        this.#steps.push(step);

        this.#logger.log("info", "agent.model_request", {
          run_id: this.#runId,
          execution_attempt_count: this.#attempt,
          agent,
          ...(event.agent?.parentCallId === undefined
            ? {}
            : { parent_call_id: event.agent.parentCallId }),
          sequence,
          ...(event.model === undefined ? {} : { model: event.model }),
          ...(event.messageId === undefined
            ? {}
            : { message_id: event.messageId }),
          granularity: event.granularity,
          started_at_unix_ms: event.startedAtUnixMs,
          ...(event.firstItemAtUnixMs === undefined
            ? {}
            : {
                first_item_at_unix_ms: event.firstItemAtUnixMs,
                first_item_ms: event.firstItemAtUnixMs - event.startedAtUnixMs,
              }),
          responded_at_unix_ms: event.respondedAtUnixMs,
          duration_ms: event.respondedAtUnixMs - event.startedAtUnixMs,
          // The logger redacts any field named like a token, so the counts
          // are named after their usage bucket.
          usage_input: event.usage.input,
          usage_cache_read: event.usage.cacheRead,
          usage_cache_write: event.usage.cacheWrite,
          usage_output: event.usage.output,
          ...(event.usage.reasoning === undefined
            ? {}
            : { usage_reasoning: event.usage.reasoning }),
          ...(event.kvHitRatio === undefined
            ? {}
            : { kv_hit_ratio: clampUnitRatio(event.kvHitRatio) }),
          ...(event.cumulativeKvHitRatio === undefined
            ? {}
            : {
                cumulative_kv_hit_ratio: clampUnitRatio(
                  event.cumulativeKvHitRatio,
                ),
              }),
          ...(degradedReason === undefined
            ? {}
            : { kv_degraded_reason: degradedReason }),
        });
        return;
      }
      case "activity.started": {
        const kv = parseKVCacheDegradedActivity(event);
        if (!kv) return;
        if (kv.kvHitRatio !== undefined) this.#kvHitRatio = kv.kvHitRatio;
        const mustRecomputeRunWideKvRatio =
          this.#hasSubAgentRequests || this.#hasRecovered;
        const cumPromptTokens =
          this.#cumulativeInput +
          this.#cumulativeCacheRead +
          this.#cumulativeCacheWrite;
        const effectiveCumulativeKvHitRatio = mustRecomputeRunWideKvRatio
          ? cumPromptTokens > 0
            ? clampUnitRatio(this.#cumulativeCacheRead / cumPromptTokens)
            : this.#cumulativeKvHitRatio
          : kv.cumulativeKvHitRatio;
        if (effectiveCumulativeKvHitRatio !== undefined) {
          this.#cumulativeKvHitRatio = effectiveCumulativeKvHitRatio;
        }
        if (kv.kvDegradedReason !== undefined) {
          this.#kvDegradedReason = kv.kvDegradedReason;
        }
        const latestStep = this.#steps[this.#steps.length - 1];
        if (latestStep) {
          this.#steps[this.#steps.length - 1] = {
            ...latestStep,
            ...(kv.kvHitRatio === undefined
              ? {}
              : { kvHitRatio: kv.kvHitRatio }),
            ...(effectiveCumulativeKvHitRatio === undefined
              ? {}
              : { cumulativeKvHitRatio: effectiveCumulativeKvHitRatio }),
            ...(kv.kvDegradedReason === undefined
              ? {}
              : { kvDegradedReason: kv.kvDegradedReason }),
          };
        }
        return;
      }
      case "tool.called":
        this.#calledAt.set(event.callId, event.observedAtUnixMs);
        if (!this.#waveOpen) {
          this.#toolWaves += 1;
          this.#waveOpen = true;
        }
        this.#openTools.add(event.callId);
        return;
      case "tool.returned": {
        const calledAt = this.#calledAt.get(event.callId);
        this.#calledAt.delete(event.callId);
        this.#openTools.delete(event.callId);
        if (this.#openTools.size === 0) {
          this.#waveOpen = false;
        }
        const durationMs =
          calledAt !== undefined && event.observedAtUnixMs !== undefined
            ? Math.max(0, Math.trunc(event.observedAtUnixMs - calledAt))
            : undefined;
        this.#toolCount += 1;
        this.#returnedToolsSinceLastMainResponse += 1;
        if (event.isError) this.#toolErrorCount += 1;
        if (durationMs !== undefined) this.#toolTotalMs += durationMs;
        if (this.#lastTruncatedReason === "max_tokens") {
          const deliveredMessageId = parseTruncatedReplyMessageId(event);
          if (deliveredMessageId !== undefined) {
            this.#truncatedMessageId = deliveredMessageId;
          }
        }
        this.#logger.log("info", "agent.tool_call", {
          run_id: this.#runId,
          execution_attempt_count: this.#attempt,
          call_id: event.callId,
          tool_name: event.toolName,
          is_error: event.isError,
          ...(calledAt === undefined ? {} : { called_at_unix_ms: calledAt }),
          ...(event.observedAtUnixMs === undefined
            ? {}
            : { returned_at_unix_ms: event.observedAtUnixMs }),
          ...(calledAt === undefined || event.observedAtUnixMs === undefined
            ? {}
            : { duration_ms: event.observedAtUnixMs - calledAt }),
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * Returns a throttled mid-turn `usage.updated` snapshot when new LLM or KV
   * telemetry is ready to surface live in the composer ring.
   */
  takeMidTurnUsageUpdate(
    nowMs: number = Date.now(),
  ): RuntimeUsageUpdatedEvent | undefined {
    if (this.#requestCount === 0 || !this.#lastUsage) return undefined;
    const isFirstEmit = this.#lastEmittedRequestCount === 0;
    const kvDegradedChanged =
      this.#kvDegradedReason !== undefined &&
      this.#kvDegradedReason !== this.#lastEmittedKvDegradedReason;
    const boundTruncated = this.#boundTruncatedReply();
    const truncatedReasonChanged =
      boundTruncated.reason !== this.#lastEmittedTruncatedReason ||
      boundTruncated.messageId !== this.#lastEmittedTruncatedMessageId;
    const hasProgress =
      this.#requestCount > this.#lastEmittedRequestCount ||
      this.#toolCount > this.#lastEmittedToolCount;
    const throttleElapsed =
      nowMs - this.#lastEmittedAtMs >= this.#midTurnThrottleMs;
    if (
      !isFirstEmit &&
      !kvDegradedChanged &&
      !truncatedReasonChanged &&
      (!hasProgress || !throttleElapsed)
    ) {
      return undefined;
    }
    this.#lastEmittedRequestCount = this.#requestCount;
    this.#lastEmittedToolCount = this.#toolCount;
    this.#lastEmittedAtMs = nowMs;
    this.#lastEmittedKvDegradedReason = this.#kvDegradedReason;
    this.#lastEmittedTruncatedReason = boundTruncated.reason;
    this.#lastEmittedTruncatedMessageId = boundTruncated.messageId;
    return this.#snapshotUsageEvent(false);
  }

  /**
   * Returns a non-final `usage.updated` snapshot when a provider turn ends
   * with unemitted requests or tools before the Run reaches its true terminal
   * state (e.g. before empty-turn recovery or a yield).
   */
  takePendingUsageUpdate(
    nowMs: number = Date.now(),
  ): RuntimeUsageUpdatedEvent | undefined {
    if (this.#requestCount === 0 && this.#toolCount === 0) {
      return undefined;
    }
    const boundTruncated = this.#boundTruncatedReply();
    if (
      this.#requestCount === this.#lastEmittedRequestCount &&
      this.#toolCount === this.#lastEmittedToolCount &&
      this.#kvDegradedReason === this.#lastEmittedKvDegradedReason &&
      boundTruncated.reason === this.#lastEmittedTruncatedReason &&
      boundTruncated.messageId === this.#lastEmittedTruncatedMessageId
    ) {
      return undefined;
    }
    this.#lastEmittedRequestCount = this.#requestCount;
    this.#lastEmittedToolCount = this.#toolCount;
    this.#lastEmittedAtMs = nowMs;
    this.#lastEmittedKvDegradedReason = this.#kvDegradedReason;
    this.#lastEmittedTruncatedReason = boundTruncated.reason;
    this.#lastEmittedTruncatedMessageId = boundTruncated.messageId;
    return this.#snapshotUsageEvent(false);
  }

  /**
   * Returns the final bounded turn metrics summary once at run end so Activity
   * and Waterfall drawers can render exact phase breakdowns.
   */
  takeFinalUsageUpdate(): RuntimeUsageUpdatedEvent | undefined {
    if (
      this.#finalEmitted ||
      (this.#requestCount === 0 && this.#toolCount === 0)
    ) {
      return undefined;
    }
    const boundTruncated = this.#boundTruncatedReply();
    this.#finalEmitted = true;
    this.#lastEmittedRequestCount = this.#requestCount;
    this.#lastEmittedToolCount = this.#toolCount;
    this.#lastEmittedKvDegradedReason = this.#kvDegradedReason;
    this.#lastEmittedTruncatedReason = boundTruncated.reason;
    this.#lastEmittedTruncatedMessageId = boundTruncated.messageId;
    return this.#snapshotUsageEvent(true);
  }

  #boundTruncatedReply(): {
    readonly reason: RuntimeTruncatedReason | undefined;
    readonly messageId: string | undefined;
  } {
    if (
      this.#lastTruncatedReason === "max_tokens" &&
      this.#truncatedMessageId !== undefined
    ) {
      return {
        reason: this.#lastTruncatedReason,
        messageId: this.#truncatedMessageId,
      };
    }
    return { reason: undefined, messageId: undefined };
  }

  /** Never trigger maintenance from a cumulative or unverified tool-loop total. */
  lastContextTokens(): number | undefined {
    // Usage reporting can fall back to a child's first response. Its window
    // says nothing about the parent session we would compact.
    if (this.#mainRequestCount === 0) return undefined;
    const usage = this.#lastUsage;
    if (!usage || !this.#hasTrustedSingleStepLastUsage()) return undefined;
    return usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
  }

  #hasTrustedSingleStepLastUsage(): boolean {
    if (!this.#lastUsage) return false;
    if (this.#lastMainResponseContextUsed) return true;
    if (!isACPRuntimeType(this.#runtimeType)) return true;
    if (isUsedOnlyUsage(this.#lastUsage)) return true;
    if (
      this.#lastMainResponseTranscriptVerified ||
      this.#lastMainResponseUsageVerified
    ) {
      return true;
    }
    const returnedAtLast = this.#returnedToolsAtLastMainResponse;
    if (returnedAtLast < 2 && this.#returnedToolsSincePrevMainResponse < 2) {
      return true;
    }
    if (this.#returnedToolsSincePrevMainResponse >= 2) {
      return false;
    }
    const effectiveWaves =
      this.#wavesAtLastMainResponse > 0
        ? this.#wavesAtLastMainResponse
        : returnedAtLast;
    return (
      this.#mainRequestCount > effectiveWaves &&
      this.#mainRequestCount > returnedAtLast
    );
  }

  #resolveLastUsageSource(
    exposeLastUsage: boolean,
  ): RuntimeLastUsageSource | undefined {
    if (!exposeLastUsage || !this.#lastUsage) return undefined;
    const total =
      this.#lastUsage.input +
      this.#lastUsage.cacheRead +
      this.#lastUsage.cacheWrite +
      this.#lastUsage.output;
    if (total <= 0) return undefined;
    if (this.#lastMainResponseTranscriptVerified) {
      return "transcript_step";
    }
    if (
      this.#lastMainResponseContextUsed ||
      this.#lastMainResponseUsageVerified
    ) {
      return "context_used";
    }
    if (this.#lastMainResponseUsageSource === "usage") {
      return undefined;
    }
    if (isUsedOnlyUsage(this.#lastUsage)) {
      return "context_used";
    }
    if (this.#runtimeType && !isACPRuntimeType(this.#runtimeType)) {
      return "native_step";
    }
    return undefined;
  }

  #snapshotUsageEvent(final: boolean): RuntimeUsageUpdatedEvent {
    const zeroUsage: RuntimeUsageTokenCounts = {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    };
    const exposeLastUsage = this.#hasTrustedSingleStepLastUsage();
    const lastUsageSource = this.#resolveLastUsageSource(exposeLastUsage);
    const cumulativeUsage: RuntimeUsageTokenCounts = {
      input: this.#cumulativeInput,
      cacheRead: this.#cumulativeCacheRead,
      cacheWrite: this.#cumulativeCacheWrite,
      output: this.#cumulativeOutput,
      ...(this.#hasReasoning ? { reasoning: this.#cumulativeReasoning } : {}),
    };
    const hasCumulativeRealUsage =
      this.#cumulativeInput > 0 ||
      this.#cumulativeOutput > 0 ||
      this.#cumulativeCacheRead > 0 ||
      this.#cumulativeCacheWrite > 0;
    const hasTruncatedSteps = this.#requestCount > this.#steps.length;
    const needsExplicitCumulativeSource =
      this.#hasContextUsedOnlyStep ||
      this.#hasRealUsedOnlyStep ||
      hasTruncatedSteps ||
      lastUsageSource === "context_used";
    const cumulativeUsageSource: RuntimeCumulativeUsageSource | undefined =
      needsExplicitCumulativeSource
        ? hasCumulativeRealUsage
          ? "usage"
          : "context_used"
        : undefined;
    const isLocal = resolveIsLocalInference(this.#lastEngine, this.#lastModel);
    const aggregatePromptMs = this.#hasPromptMs
      ? sanitizeDurationMs(Math.round(this.#totalPromptMs), true)
      : undefined;
    const aggregateDecodeMs =
      this.#observedDecodeMs > 0
        ? sanitizeDurationMs(
            Math.max(1, Math.round(this.#observedDecodeMs)),
            false,
          )
        : undefined;
    const aggregateTokensPerSecond =
      this.#weightedDecodeMs > 0 && this.#weightedOutputTokens > 0
        ? sanitizeTokensPerSecond(
            this.#singleStepExplicitTps ??
              this.#weightedOutputTokens / (this.#weightedDecodeMs / 1000),
          )
        : this.#requestCount === 1
          ? this.#fallbackExplicitTps
          : undefined;
    return {
      type: "usage.updated",
      ...(this.#lastModel === undefined ? {} : { model: this.#lastModel }),
      ...(this.#firstStepGranularity === undefined
        ? {}
        : { granularity: this.#firstStepGranularity }),
      ...(this.#firstStartedAtUnixMs === undefined
        ? {}
        : { startedAtUnixMs: this.#firstStartedAtUnixMs }),
      ...(this.#firstItemAtUnixMs === undefined
        ? {}
        : { firstItemAtUnixMs: this.#firstItemAtUnixMs }),
      ...(this.#lastRespondedAtUnixMs === undefined
        ? {}
        : { respondedAtUnixMs: this.#lastRespondedAtUnixMs }),
      lastUsage:
        exposeLastUsage && this.#lastUsage ? { ...this.#lastUsage } : zeroUsage,
      ...(lastUsageSource === undefined ? {} : { lastUsageSource }),
      cumulativeUsage,
      ...(cumulativeUsageSource === undefined ? {} : { cumulativeUsageSource }),
      requestCount: this.#requestCount,
      toolCount: this.#toolCount,
      toolErrorCount: this.#toolErrorCount,
      toolTotalMs: this.#toolTotalMs,
      ...(exposeLastUsage && this.#kvHitRatio !== undefined
        ? { kvHitRatio: this.#kvHitRatio }
        : {}),
      ...(this.#cumulativeKvHitRatio === undefined
        ? {}
        : { cumulativeKvHitRatio: this.#cumulativeKvHitRatio }),
      ...(this.#kvDegradedReason === undefined
        ? {}
        : { kvDegradedReason: this.#kvDegradedReason }),
      ...(this.#lastEngine === undefined ? {} : { engine: this.#lastEngine }),
      ...(isLocal === undefined ? {} : { isLocal }),
      ...(aggregatePromptMs === undefined
        ? {}
        : { promptMs: aggregatePromptMs }),
      ...(aggregateDecodeMs === undefined
        ? {}
        : { decodeMs: aggregateDecodeMs }),
      ...(aggregateTokensPerSecond === undefined
        ? {}
        : { tokensPerSecond: aggregateTokensPerSecond }),
      ...(() => {
        const bound = this.#boundTruncatedReply();
        if (!bound.reason || !bound.messageId) return {};
        return {
          truncatedReason: bound.reason,
          truncatedMessageId: bound.messageId,
        };
      })(),
      ...(this.#promptCacheExpiresAt !== undefined &&
      this.#promptCacheTtlSeconds !== undefined &&
      this.#promptCacheTokens !== undefined &&
      this.#promptCacheTokens > 0
        ? {
            promptCacheExpiresAt: this.#promptCacheExpiresAt,
            promptCacheEstimated: this.#promptCacheEstimated ?? false,
            promptCacheTokens: this.#promptCacheTokens,
            promptCacheTtlSeconds: this.#promptCacheTtlSeconds,
          }
        : {}),
      ...(final ? { final: true } : {}),
      ...(this.#steps.length > 0
        ? {
            steps: this.#steps.map((step) => ({
              ...step,
              usage: { ...step.usage },
            })),
          }
        : {}),
    };
  }
}

export function shouldCheckMidTurnUsage(event: RunEvent): boolean {
  return (
    event.type === "model.responded" ||
    event.type === "tool.returned" ||
    (event.type === "activity.started" &&
      event.kind === "recovery" &&
      event.title === "kv_cache_degraded")
  );
}
