import { errorMessage } from "@linger/service-kit";

import type { ModelCallKind, RunKind, RunPriority } from "../model-tasks.js";
import { redactSensitiveText } from "../sensitive-text.js";

/** Linger workload categories supported by the task-granularity hybrid router. */
export const HYBRID_TASK_KINDS = [
  "background_memory",
  "wiki_refresh",
  "proactive_shadow",
  "meeting_notes",
  "title_generation",
  "tool_review",
  "interactive_chat",
  "deep_coding",
  "task_delegation",
] as const;

export type HybridTaskKind = (typeof HYBRID_TASK_KINDS)[number];

/** Execution routing tiers selectable per task kind. */
export const ROUTING_TIERS = [
  "local_only",
  "local_first_escalate",
  "cloud_with_airlock",
  "cloud_direct",
] as const;

export type RoutingTier = (typeof ROUTING_TIERS)[number];

/** Structured trigger reasons for escalating a local-first attempt to cloud. */
export type EscalationReason =
  | "low_confidence"
  | "schema_validation_failed"
  | "consecutive_tool_errors"
  | "latency_budget_exceeded"
  | "local_unavailable";

export interface TaskRoutingPolicy {
  readonly taskKind: HybridTaskKind;
  readonly tier: RoutingTier;
  /** Maximum acceptable local attempt duration in milliseconds before escalating. */
  readonly latencyBudgetMs: number;
  /** Minimum structured confidence score (0..1) required to accept a local result. */
  readonly minConfidence: number;
  /** Consecutive tool-call errors before escalating a local-first run to cloud. */
  readonly maxConsecutiveToolErrors: number;
  /** Number of local schema-validation retries permitted before escalating. */
  readonly maxSchemaRetries: number;
  /** Whether cloud hops triggered by this policy must transit the Privacy Airlock. */
  readonly requirePrivacyAirlockOnCloud: boolean;
}

export interface TaskRoutingPolicyPatch {
  readonly tier?: RoutingTier;
  readonly latencyBudgetMs?: number;
  readonly minConfidence?: number;
  readonly maxConsecutiveToolErrors?: number;
  readonly maxSchemaRetries?: number;
  readonly requirePrivacyAirlockOnCloud?: boolean;
}

export interface HybridRouterConfig {
  readonly policies: Readonly<Record<HybridTaskKind, TaskRoutingPolicy>>;
  readonly localModelAvailable: boolean;
  readonly privacyAirlockEnabled: boolean;
  readonly defaultCloudReferenceModel: string;
}

export interface RouteRequest {
  readonly taskKind: HybridTaskKind;
  readonly requestId?: string;
  readonly sessionId?: string;
  /** Accepts either a numeric priority or a live RunPriority from model-tasks. */
  readonly priority?: number | RunPriority;
  readonly localModelId?: string;
  readonly localModelReady?: boolean;
  readonly cloudModelId?: string;
  /** Marks prompts containing sensitive local context so cloud_direct still engages the airlock. */
  readonly privacySensitive?: boolean;
}

export interface RouteDecision {
  readonly taskKind: HybridTaskKind;
  readonly tier: RoutingTier;
  readonly target: "local" | "cloud";
  readonly available: boolean;
  readonly usePrivacyAirlock: boolean;
  readonly fallbackAllowed: boolean;
  readonly latencyBudgetMs: number;
  readonly queuePriority: number;
  readonly reason: string;
  readonly policy: TaskRoutingPolicy;
}

export interface LocalAttemptOutcome {
  readonly latencyMs: number;
  /** Structured self-reported confidence score in [0, 1] when provided by the model/caller. */
  readonly confidence?: number;
  /** Explicit structured low-confidence signal from the local model wrapper. */
  readonly lowConfidenceMarker?: boolean;
  /** Result of JSON schema validation against the caller's output specification. */
  readonly schemaValid?: boolean;
  /** Structured schema validation error identifiers (not raw prose matching). */
  readonly schemaErrorCodes?: readonly string[];
  /** True when the local model produced an invalid or failed tool call on this turn. */
  readonly toolErrorOccurred?: boolean;
  /** Structured local runtime failure code when the local call could not complete. */
  readonly localErrorCode?: string;
}

export interface EscalationDecision {
  readonly escalate: boolean;
  readonly target: "local" | "cloud";
  readonly usePrivacyAirlock: boolean;
  readonly reasons: readonly EscalationReason[];
  readonly attemptNumber: number;
  readonly consecutiveToolErrors: number;
  readonly schemaFailures: number;
  readonly shouldRetryLocal: boolean;
  readonly summary: string;
}

export interface HybridTaskResolutionInput {
  readonly modelCallKind?: ModelCallKind;
  readonly runKind?: RunKind;
  readonly isTitleGeneration?: boolean;
  readonly isDeepCoding?: boolean;
  readonly effort?: "none" | "low" | "medium" | "high";
}

export interface ModelPricingRate {
  readonly modelId: string;
  readonly displayName: string;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly cachedInputUsdPerMillion?: number;
}

export interface TokenUsageRecord {
  readonly taskKind: HybridTaskKind;
  readonly executedOn: "local" | "cloud";
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly localModelId?: string;
  readonly referenceCloudModelId?: string;
  readonly escalatedFromLocal?: boolean;
  readonly timestamp?: number;
}

export interface TaskSavingsBreakdown {
  readonly taskKind: HybridTaskKind;
  readonly localCalls: number;
  readonly cloudCalls: number;
  readonly escalatedCalls: number;
  readonly localInputTokens: number;
  readonly localOutputTokens: number;
  readonly cloudInputTokens: number;
  readonly cloudOutputTokens: number;
  readonly savedUsd: number;
  readonly cloudSpentUsd: number;
}

export interface SavingsCockpitSnapshot {
  readonly monthKey: string;
  readonly referenceModelId: string;
  readonly month_saved_usd: number;
  readonly total_saved_tokens: number;
  readonly local_offload_ratio_pct: number;
  readonly month_cloud_spent_usd: number;
  readonly total_local_calls: number;
  readonly total_cloud_calls: number;
  readonly total_escalated_calls: number;
  readonly per_task: readonly TaskSavingsBreakdown[];
  readonly updated_at: string;
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const MAX_ROUTER_HTTP_BODY_BYTES = 64 * 1024;
const MAX_ROUTER_ERROR_LENGTH = 300;

export function isHybridTaskKind(value: unknown): value is HybridTaskKind {
  return (
    typeof value === "string" &&
    (HYBRID_TASK_KINDS as readonly string[]).includes(value)
  );
}

export function isRoutingTier(value: unknown): value is RoutingTier {
  return (
    typeof value === "string" &&
    (ROUTING_TIERS as readonly string[]).includes(value)
  );
}

/** Reports whether a key is a prototype-pollution property name. */
export function isDangerousKey(value: string): boolean {
  return DANGEROUS_KEYS.has(value);
}

/** Reports whether a string contains ASCII control characters (`0x00-0x1F`, `0x7F`). */
export function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Sanitizes an identifier before emitting it into structured logs. */
export function sanitizeLogIdentifier(value: string, maxLength = 128): string {
  const redacted = redactSensitiveText(value);
  let out = "";
  for (let i = 0; i < redacted.length && out.length < maxLength; i += 1) {
    const code = redacted.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : redacted[i]!;
  }
  return out.trim();
}

/** Sanitizes an error message for HTTP responses (redacted, bounded, no control chars). */
export function sanitizeRouterErrorMessage(error: unknown): string {
  const cleaned = sanitizeLogIdentifier(
    errorMessage(error),
    MAX_ROUTER_ERROR_LENGTH,
  );
  return cleaned || "Hybrid router request failed";
}

export class HybridRouterPayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(
      `Request body exceeds maximum allowed size of ${String(maxBytes)} bytes`,
    );
    this.name = "HybridRouterPayloadTooLargeError";
  }
}

/** Reads and parses a JSON request body while enforcing a hard byte limit. */
export async function readBoundedRouterJson(
  request: Request,
  maxBytes: number = MAX_ROUTER_HTTP_BODY_BYTES,
): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsedLen = Number(declared);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new HybridRouterPayloadTooLargeError(maxBytes);
    }
  }
  if (!request.body) {
    throw new SyntaxError("Empty JSON request body");
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HybridRouterPayloadTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
  return JSON.parse(rawText) as unknown;
}
