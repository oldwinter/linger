import { errorMessage } from "@linger/service-kit";

import type { ModelCallKind, RunKind } from "../model-tasks.js";
import type {
  LocalRuntimeType,
  SystemWorkloadKind,
  WorkloadReasoningEffort,
} from "../runtime-model-call-teamhub.js";
import { redactSensitiveText } from "../sensitive-text.js";

/**
 * Default background workloads redirected onto a cheaper or local Runtime
 * target when applying the opt-in token-saving routing preset.
 */
export const TOKEN_SAVING_BACKGROUND_WORKLOADS: readonly SystemWorkloadKind[] =
  [
    "agent_memory",
    "memory",
    "wiki",
    "wiki_lint",
    "profile_insight",
    "approval",
    "look_around",
    "triage",
    "routine_default",
  ] as const;

export interface TokenSavingRouteTarget {
  readonly computerId: string;
  readonly localRuntimeType: LocalRuntimeType;
  readonly runtimeModel?: string;
  readonly runtimeReasoningEffort?: WorkloadReasoningEffort;
}

export interface TokenSavingPresetPayload {
  readonly preset: "token_saving" | "follow_another_me";
  readonly computer_id?: string;
  readonly local_runtime_type?: LocalRuntimeType;
  readonly runtime_model?: string;
  readonly runtime_reasoning_effort?: WorkloadReasoningEffort;
  readonly workloads: readonly SystemWorkloadKind[];
}

/**
 * Builds an opt-in TeamHub system-model-routes preset payload. When no lower-
 * cost target is available, returns `follow_another_me` so callers stay
 * backward-compatible with Another Me as the default target.
 */
export function buildTokenSavingPresetPayload(
  target: TokenSavingRouteTarget | null | undefined,
  workloads: readonly SystemWorkloadKind[] = TOKEN_SAVING_BACKGROUND_WORKLOADS,
): TokenSavingPresetPayload {
  if (!target || !target.computerId.trim()) {
    return {
      preset: "follow_another_me",
      workloads: [...workloads],
    };
  }
  const model = target.runtimeModel?.trim();
  return {
    preset: "token_saving",
    computer_id: target.computerId.trim(),
    local_runtime_type: target.localRuntimeType,
    ...(model ? { runtime_model: model } : {}),
    ...(target.runtimeReasoningEffort
      ? { runtime_reasoning_effort: target.runtimeReasoningEffort }
      : {}),
    workloads: [...workloads],
  };
}

/** Linger workload categories tracked by the Savings Cockpit ledger. */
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

export type HybridReasoningEffort = "none" | "low" | "medium" | "high";

export interface HybridTaskResolutionInput {
  readonly modelCallKind?: ModelCallKind;
  readonly runKind?: RunKind;
  readonly isTitleGeneration?: boolean;
  readonly isDeepCoding?: boolean;
  readonly effort?: HybridReasoningEffort;
}

/**
 * Normalizes a LocalReasoningEffort wire value (`none` / `minimal` / `low` /
 * `medium` / `high` / `xhigh` / `max`) into the coarse effort bucket used for
 * Savings Cockpit task attribution.
 */
export function normalizeHybridReasoningEffort(
  effort: string | undefined,
): HybridReasoningEffort | undefined {
  if (typeof effort !== "string") return undefined;
  switch (effort.trim().toLowerCase()) {
    case "none":
      return "none";
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
    case "xhigh":
    case "max":
      return "high";
    default:
      return undefined;
  }
}

/**
 * Maps Linger's native ModelCallKind / RunKind identifiers and effort bucket
 * into the corresponding HybridTaskKind used by the Savings Cockpit ledger.
 */
export function resolveHybridTaskKind(
  input: HybridTaskResolutionInput,
): HybridTaskKind {
  if (input.isTitleGeneration) {
    return "title_generation";
  }
  if (input.isDeepCoding) {
    return "deep_coding";
  }
  if (input.modelCallKind) {
    switch (input.modelCallKind) {
      case "approval":
        return "tool_review";
      case "meeting_notes":
      case "voice_ask":
        return "meeting_notes";
      case "wiki":
        return "wiki_refresh";
      case "memory":
      case "agent_memory":
      case "profile":
      case "insight":
        return "background_memory";
    }
  }
  if (input.runKind) {
    switch (input.runKind) {
      case "chat":
      case "agent_message":
        return input.effort === "high" ? "deep_coding" : "interactive_chat";
      case "proactive":
      case "routine":
      case "follow_up":
        return "proactive_shadow";
      case "task":
      case "task_callback":
      case "document":
        return input.effort === "high" ? "deep_coding" : "task_delegation";
    }
  }
  return "interactive_chat";
}

export interface ModelPricingRate {
  readonly modelId: string;
  readonly displayName: string;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
  readonly cachedInputUsdPerMillion?: number;
  readonly cacheWriteUsdPerMillion?: number;
}

export interface TokenUsageRecord {
  readonly taskKind: HybridTaskKind;
  readonly executedOn: "local" | "cloud";
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteTokens?: number;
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
