import { isRecord } from "@linger/service-kit";

import type {
  TeamHubLocalRuntimeType,
  TeamHubRoomAgentContextTelemetry,
  TeamHubRoomContextEstimatedBreakdown,
  TeamHubRoomContextTelemetryList,
} from "@/features/teamhub/teamhub-types";

const VALID_AVAILABILITY = new Set<
  TeamHubRoomAgentContextTelemetry["availability"]
>(["exact", "stale_post_compaction", "unavailable"]);

const VALID_TIERS = new Set<
  TeamHubRoomAgentContextTelemetry["instruction_tier"]
>(["full", "compact", "minimal"]);

const VALID_RUNTIMES = new Set<TeamHubLocalRuntimeType>([
  "acp",
  "antigravity",
  "claude",
  "codex",
  "cursor",
  "dsh",
  "gemini",
  "hermes",
  "opencode",
  "pi",
]);

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

function optPosInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

function optNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function optNonNegFloat(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function optNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

/** Normalizes a pre-send estimated context breakdown so non-numeric fields never throw ToPrimitive. */
export function normalizeEstimatedContextBreakdown(
  raw: unknown,
): TeamHubRoomContextEstimatedBreakdown | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    estimated: raw.estimated === true,
    history_and_inbox_tokens: nonNegInt(raw.history_and_inbox_tokens),
    mcp_tools_tokens: nonNegInt(raw.mcp_tools_tokens),
    memory_tokens: nonNegInt(raw.memory_tokens),
    method: "char_estimate_v1",
    skills_tokens: nonNegInt(raw.skills_tokens),
    system_instructions_tokens: nonNegInt(raw.system_instructions_tokens),
    total_estimated_tokens: nonNegInt(raw.total_estimated_tokens),
  };
}

/** Normalizes one room agent context-telemetry entry strictly at the boundary. */
export function normalizeRoomContextTelemetryItem(
  raw: unknown,
): TeamHubRoomAgentContextTelemetry | null {
  if (!isRecord(raw)) return null;
  const agentActorId = optNonEmptyString(raw.agent_actor_id);
  if (!agentActorId) return null;

  const availability: TeamHubRoomAgentContextTelemetry["availability"] =
    typeof raw.availability === "string" &&
    VALID_AVAILABILITY.has(
      raw.availability as TeamHubRoomAgentContextTelemetry["availability"],
    )
      ? (raw.availability as TeamHubRoomAgentContextTelemetry["availability"])
      : "unavailable";
  const instructionTier: TeamHubRoomAgentContextTelemetry["instruction_tier"] =
    typeof raw.instruction_tier === "string" &&
    VALID_TIERS.has(
      raw.instruction_tier as TeamHubRoomAgentContextTelemetry["instruction_tier"],
    )
      ? (raw.instruction_tier as TeamHubRoomAgentContextTelemetry["instruction_tier"])
      : "full";
  const runtimeType =
    typeof raw.runtime_type === "string" &&
    VALID_RUNTIMES.has(raw.runtime_type as TeamHubLocalRuntimeType)
      ? (raw.runtime_type as TeamHubLocalRuntimeType)
      : undefined;

  const rawLast = isRecord(raw.last_usage) ? raw.last_usage : null;
  const lastUsage = rawLast
    ? {
        cache_read: nonNegInt(rawLast.cache_read),
        cache_write: nonNegInt(rawLast.cache_write),
        context_used_tokens: nonNegInt(rawLast.context_used_tokens),
        input: nonNegInt(rawLast.input),
        output: nonNegInt(rawLast.output),
        ...(optNonNegInt(rawLast.reasoning) !== undefined
          ? { reasoning: optNonNegInt(rawLast.reasoning) }
          : {}),
        ...(optNonNegFloat(rawLast.occupancy_pct) !== undefined
          ? { occupancy_pct: optNonNegFloat(rawLast.occupancy_pct) }
          : {}),
        ...(optNonNegFloat(rawLast.cache_hit_pct) !== undefined
          ? { cache_hit_pct: optNonNegFloat(rawLast.cache_hit_pct) }
          : {}),
        ...(optNonNegFloat(rawLast.kv_hit_ratio) !== undefined
          ? { kv_hit_ratio: optNonNegFloat(rawLast.kv_hit_ratio) }
          : {}),
        ...(optNonNegFloat(rawLast.cumulative_kv_hit_ratio) !== undefined
          ? {
              cumulative_kv_hit_ratio: optNonNegFloat(
                rawLast.cumulative_kv_hit_ratio,
              ),
            }
          : {}),
        ...(optNonEmptyString(rawLast.kv_degraded_reason)
          ? {
              kv_degraded_reason: optNonEmptyString(rawLast.kv_degraded_reason),
            }
          : {}),
      }
    : undefined;

  const rawSession = isRecord(raw.session_usage) ? raw.session_usage : null;
  const sessionUsage = rawSession
    ? {
        cache_read: nonNegInt(rawSession.cache_read),
        cache_write: nonNegInt(rawSession.cache_write),
        input: nonNegInt(rawSession.input),
        output: nonNegInt(rawSession.output),
        reasoning: nonNegInt(rawSession.reasoning),
        run_count: nonNegInt(rawSession.run_count),
        total_tokens: nonNegInt(rawSession.total_tokens),
      }
    : undefined;

  const rawCompaction = isRecord(raw.compaction_state)
    ? raw.compaction_state
    : null;
  const compactionState = rawCompaction
    ? {
        ...(optNonEmptyString(rawCompaction.last_compacted_at)
          ? {
              last_compacted_at: optNonEmptyString(
                rawCompaction.last_compacted_at,
              ),
            }
          : {}),
        ...(typeof rawCompaction.notice_pending === "boolean"
          ? { notice_pending: rawCompaction.notice_pending }
          : {}),
        ...(optNonNegInt(rawCompaction.period_started_at_ms) !== undefined
          ? {
              period_started_at_ms: optNonNegInt(
                rawCompaction.period_started_at_ms,
              ),
            }
          : {}),
        ...(optNonNegInt(rawCompaction.succeeded_runs) !== undefined
          ? { succeeded_runs: optNonNegInt(rawCompaction.succeeded_runs) }
          : {}),
      }
    : undefined;

  const agentDisplayName = optNonEmptyString(raw.agent_display_name);
  const model = optNonEmptyString(raw.model);
  const link = optNonEmptyString(raw.link);
  const updatedAt = optNonEmptyString(raw.updated_at);
  const contextWindow = optPosInt(raw.context_window);
  const compactionThreshold = optPosInt(raw.compaction_threshold_tokens);
  const thresholdPercent = optNonNegFloat(raw.threshold_percent);
  const promptCacheTokens = optNonNegInt(raw.prompt_cache_tokens);
  const promptCacheTtl = optNonNegInt(raw.prompt_cache_ttl_seconds);
  const estimatedBreakdown = normalizeEstimatedContextBreakdown(
    raw.estimated_context_breakdown,
  );
  const promptCacheExpiresAt =
    typeof raw.prompt_cache_expires_at === "string"
      ? raw.prompt_cache_expires_at
      : raw.prompt_cache_expires_at === null
        ? null
        : undefined;

  return {
    agent_actor_id: agentActorId,
    ...(agentDisplayName ? { agent_display_name: agentDisplayName } : {}),
    availability,
    ...(typeof raw.can_manage_compaction === "boolean"
      ? { can_manage_compaction: raw.can_manage_compaction }
      : {}),
    compaction_count: nonNegInt(raw.compaction_count),
    ...(compactionState ? { compaction_state: compactionState } : {}),
    ...(compactionThreshold !== undefined
      ? { compaction_threshold_tokens: compactionThreshold }
      : {}),
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    ...(estimatedBreakdown
      ? { estimated_context_breakdown: estimatedBreakdown }
      : {}),
    instruction_tier: instructionTier,
    is_local: raw.is_local === true,
    ...(lastUsage ? { last_usage: lastUsage } : {}),
    ...(link ? { link } : {}),
    ...(model ? { model } : {}),
    ...(typeof raw.pi_threshold_control === "boolean"
      ? { pi_threshold_control: raw.pi_threshold_control }
      : {}),
    ...(typeof raw.prompt_cache_estimated === "boolean"
      ? { prompt_cache_estimated: raw.prompt_cache_estimated }
      : {}),
    ...(promptCacheExpiresAt !== undefined
      ? { prompt_cache_expires_at: promptCacheExpiresAt }
      : {}),
    ...(promptCacheTokens !== undefined
      ? { prompt_cache_tokens: promptCacheTokens }
      : {}),
    ...(promptCacheTtl !== undefined
      ? { prompt_cache_ttl_seconds: promptCacheTtl }
      : {}),
    ...(runtimeType ? { runtime_type: runtimeType } : {}),
    ...(sessionUsage ? { session_usage: sessionUsage } : {}),
    ...(thresholdPercent !== undefined
      ? { threshold_percent: thresholdPercent }
      : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  };
}

/** Normalizes a `GET /v0/rooms/:roomId/context-telemetry` list payload. */
export function normalizeRoomContextTelemetryResponse(
  raw: unknown,
  fallbackRoomId = "",
): TeamHubRoomContextTelemetryList {
  const roomId =
    isRecord(raw) && typeof raw.room_id === "string"
      ? raw.room_id
      : fallbackRoomId;
  const rawItems = isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
  const items: TeamHubRoomAgentContextTelemetry[] = [];
  for (const entry of rawItems) {
    const normalized = normalizeRoomContextTelemetryItem(entry);
    if (normalized) items.push(normalized);
  }
  return { items, room_id: roomId };
}
