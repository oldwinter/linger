import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import {
  ContextRingGauge,
  SegmentedBar,
  contextOccupancyTone,
  formatCompactTokens,
  isOverWindowContextUsage,
  type SegmentedBarMarker,
  type SegmentedBarSegment,
} from "@/components/ui/telemetry-viz";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalRuntimeType,
  TeamHubRoomAgentContextTelemetry,
  TeamHubUsageUpdatedEvent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { normalizeRoomContextTelemetryItem } from "../context-telemetry-normalizer";
import {
  roomContextTelemetryQueryKey,
  roomContextTelemetryQueryOptions,
} from "../room-queries";
import { usePiThreshold } from "./context-compaction-lingerx/use-pi-threshold";
import { ContextCompactionFooter } from "./context-compaction-lingerx/context-compaction-footer";
import {
  PromptCacheDetailCard,
  PromptCacheExpiryPill,
} from "./prompt-cache-lingerx/prompt-cache-countdown";
import {
  CLEARED_PROMPT_CACHE_FIELDS,
  resolveLivePromptCacheFields,
  resolvePromptCacheStateFromEntry,
  type ResolvedPromptCacheState,
} from "./prompt-cache-lingerx/prompt-cache-model";
import {
  usePromptCacheCountdown,
  type PromptCacheCountdownSnapshot,
} from "./prompt-cache-lingerx/use-prompt-cache-countdown";
import { composerMessages as m } from "./composer.messages";
import { interfaceLayoutMessages as lm } from "../interface-mode/interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "../interface-mode/layout-policy";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { modeMessages } from "../interface-mode/mode.messages";
import { EstimatedContextSourcesSection } from "./estimated-context-sources";

const BYOR_RUNTIMES = new Set<TeamHubLocalRuntimeType>([
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
]);

const ACP_RUNTIMES = new Set<TeamHubLocalRuntimeType>([
  "acp",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
]);

const RUNTIME_DISPLAY_LABEL: Record<TeamHubLocalRuntimeType, string> = {
  acp: "ACP",
  antigravity: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  dsh: "DeepSeek Harness",
  gemini: "Gemini",
  hermes: "Hermes",
  opencode: "OpenCode",
  pi: "Pi",
};

export const OPEN_COMPOSER_CONTEXT_GAUGE_EVENT =
  "linger:open-composer-context-gauge";

export interface ComposerContextGaugeProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly roomId: string;
  readonly sideChatId?: string;
  readonly agentActorId?: string;
  readonly computerId?: string;
  readonly agentWorking?: boolean;
  readonly liveUsage?: TeamHubUsageUpdatedEvent;
  readonly enabled?: boolean;
}

/**
 * Whisper-quiet 16px circular context occupancy gauge mounted beside the
 * composer model switch. Stays silent when occupancy is below 60% and opens an
 * architectural breakdown popover on click or hover.
 */
export function ComposerContextGauge({
  agentActorId,
  agentWorking = false,
  client,
  computerId,
  enabled = true,
  liveUsage,
  roomId,
  sideChatId,
  tenantId,
}: ComposerContextGaugeProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(interfaceMode);
  const simple = layoutPolicy.layoutKind === "everyday";
  const popoverId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasWorkingRef = useRef(agentWorking);

  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);

  const query = useQuery({
    ...roomContextTelemetryQueryOptions(client, tenantId, roomId, sideChatId),
    enabled: Boolean(enabled && tenantId && roomId),
    networkMode: "always",
  });

  // Refresh telemetry smoothly right after an active run finishes.
  useEffect(() => {
    const previouslyWorking = wasWorkingRef.current;
    wasWorkingRef.current = agentWorking;
    if (previouslyWorking && !agentWorking && enabled && tenantId && roomId) {
      void queryClient.invalidateQueries({
        queryKey: roomContextTelemetryQueryKey(tenantId, roomId, sideChatId),
      });
    }
  }, [agentWorking, enabled, queryClient, roomId, sideChatId, tenantId]);

  const open = pinnedOpen || hoverOpen;

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!enabled) return;
    const handleOpenRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ readonly roomId?: string }>)
        .detail;
      if (detail?.roomId && detail.roomId !== (sideChatId ?? roomId)) {
        return;
      }
      setPinnedOpen(true);
      triggerRef.current?.focus();
    };
    window.addEventListener(
      OPEN_COMPOSER_CONTEXT_GAUGE_EVENT,
      handleOpenRequest,
    );
    return () => {
      window.removeEventListener(
        OPEN_COMPOSER_CONTEXT_GAUGE_EVENT,
        handleOpenRequest,
      );
    };
  }, [enabled, roomId, sideChatId]);

  useEffect(
    () => () => {
      if (hoverCloseTimer.current) clearTimeout(hoverCloseTimer.current);
    },
    [],
  );

  const { entry: baseEntry, isFetching: inspectingThreshold } = usePiThreshold(
    client,
    tenantId,
    sideChatId ?? roomId,
    selectAgentTelemetry(query.data?.items ?? [], agentActorId),
    enabled && open && !agentWorking,
  );
  const resolved =
    enabled && baseEntry
      ? applyLiveUsageToEntry(
          sanitizeEntryOccupancy(baseEntry),
          liveUsage,
          agentWorking,
        )
      : null;
  const promptCache = resolved
    ? resolvePromptCacheStateFromEntry(resolved.entry)
    : null;
  const cacheCountdown = usePromptCacheCountdown(promptCache, open);
  if (!resolved) return null;

  const { entry, liveOverlayApplied } = resolved;
  const isLiveMidTurn = Boolean(agentWorking && liveOverlayApplied);
  const lastUsage = entry.last_usage;
  const contextWindow = entry.context_window;
  const occupancyPct =
    entry.availability === "exact" ? (lastUsage?.occupancy_pct ?? null) : null;
  const roundedPct = occupancyPct != null ? Math.round(occupancyPct) : null;
  const hasKvWarning =
    entry.availability === "exact" && Boolean(lastUsage?.kv_degraded_reason);
  const thresholdPct =
    typeof entry.compaction_threshold_tokens === "number" &&
    Number.isFinite(entry.compaction_threshold_tokens) &&
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    entry.compaction_threshold_tokens > 0 &&
    entry.compaction_threshold_tokens < contextWindow
      ? (entry.compaction_threshold_tokens / contextWindow) * 100
      : null;

  const hasRealTelemetry =
    entry.availability === "exact" && roundedPct != null && roundedPct > 0;
  const showPercentAtGlance =
    hasRealTelemetry && roundedPct >= layoutPolicy.contextGaugeThresholdPercent;
  const nearCompactionThreshold =
    hasRealTelemetry &&
    occupancyPct != null &&
    thresholdPct != null &&
    Number.isFinite(thresholdPct) &&
    thresholdPct > 0 &&
    occupancyPct >= thresholdPct * 0.9;
  const revealPercent =
    roundedPct != null && (showPercentAtGlance || hovered || focused || open);

  const tone =
    occupancyPct != null
      ? contextOccupancyTone(occupancyPct, thresholdPct)
      : "normal";
  const everydayHint = simple
    ? showPercentAtGlance
      ? t(lm.everydayContextCleanupHint)
      : tone !== "normal"
        ? t(modeMessages.context)
        : undefined
    : undefined;

  if (
    !open &&
    !showPercentAtGlance &&
    !nearCompactionThreshold &&
    !hasKvWarning &&
    !cacheCountdown.inWarningWindow
  ) {
    return null;
  }
  const triggerAriaLabel =
    entry.availability === "exact" &&
    lastUsage &&
    contextWindow &&
    roundedPct != null
      ? t(m.contextGaugeAriaExact, {
          percent: String(roundedPct),
          used: formatCompactTokens(lastUsage.context_used_tokens),
          window: formatCompactTokens(contextWindow),
        })
      : entry.availability === "exact" && lastUsage
        ? t(m.contextGaugeAriaUsedOnly, {
            used: formatCompactTokens(lastUsage.context_used_tokens),
          })
        : entry.availability === "stale_post_compaction"
          ? t(m.contextGaugeAriaCompacted)
          : t(m.contextGaugeAriaUnavailable);

  const scheduleHoverClose = () => {
    if (hoverCloseTimer.current) clearTimeout(hoverCloseTimer.current);
    hoverCloseTimer.current = setTimeout(() => {
      setHoverOpen(false);
    }, 140);
  };

  const cancelHoverClose = () => {
    if (hoverCloseTimer.current) {
      clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = null;
    }
  };

  const percentTextClass =
    tone === "bad"
      ? "text-[var(--telemetry-bad)]"
      : tone === "warn"
        ? "text-[var(--telemetry-warn)]"
        : "text-muted-foreground";

  return (
    <div
      className="relative inline-flex shrink-0 items-center"
      data-testid="composer-context-gauge"
      onMouseEnter={() => {
        cancelHoverClose();
        setHovered(true);
        setHoverOpen(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
        scheduleHoverClose();
      }}
      ref={containerRef}
    >
      <button
        aria-controls={open ? popoverId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={everydayHint}
        aria-label={triggerAriaLabel}
        className="relative inline-flex h-7 cursor-pointer items-center gap-1 rounded-[9px] px-1.5 text-[11px] font-medium leading-none text-muted-foreground transition-colors duration-150 hover:bg-app-hover/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus motion-reduce:transition-none"
        data-availability={entry.availability}
        data-live-mid-turn={isLiveMidTurn ? "true" : undefined}
        data-testid="composer-context-gauge-trigger"
        onBlur={() => setFocused(false)}
        onClick={() => {
          cancelHoverClose();
          const next = !pinnedOpen;
          setPinnedOpen(next);
          if (!next) setHoverOpen(false);
        }}
        onFocus={() => setFocused(true)}
        ref={triggerRef}
        type="button"
      >
        <span className="relative inline-flex items-center">
          <ContextRingGauge
            percent={occupancyPct}
            size={16}
            state={entry.availability}
            strokeWidth={2}
            thresholdPct={thresholdPct}
          />
          {hasKvWarning ? (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full ring-1 ring-card"
              data-testid="composer-context-kv-warning-dot"
              style={{ backgroundColor: "var(--telemetry-warn)" }}
            />
          ) : null}
        </span>
        {revealPercent ? (
          <span
            className={cn("tabular-nums", percentTextClass)}
            data-testid="composer-context-gauge-pct"
          >
            {roundedPct}%
          </span>
        ) : null}
        {promptCache ? (
          <PromptCacheExpiryPill
            cache={promptCache}
            snapshot={cacheCountdown}
          />
        ) : null}
      </button>

      {open ? (
        <ComposerContextPopover
          cacheCountdown={cacheCountdown}
          footer={
            <ContextCompactionFooter
              key={JSON.stringify([
                tenantId,
                roomId,
                sideChatId,
                entry.agent_actor_id,
                entry.runtime_type,
                entry.model,
              ])}
              client={client}
              tenantId={tenantId}
              roomId={roomId}
              sideChatId={sideChatId}
              entry={entry}
              working={agentWorking}
              inspectingThreshold={inspectingThreshold}
            />
          }
          warning={everydayHint}
          computerId={computerId}
          entry={entry}
          id={popoverId}
          isLiveMidTurn={isLiveMidTurn}
          onClose={() => {
            setPinnedOpen(false);
            setHoverOpen(false);
          }}
          promptCache={promptCache}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

function sanitizeEntryOccupancy(
  entry: TeamHubRoomAgentContextTelemetry,
): TeamHubRoomAgentContextTelemetry {
  if (
    entry.availability === "exact" &&
    entry.last_usage &&
    isOverWindowContextUsage(entry.last_usage, entry.context_window)
  ) {
    return {
      ...entry,
      availability: "unavailable",
      last_usage: undefined,
    };
  }
  return entry;
}

function isUsedOnlyLiveUsage(
  counts: TeamHubUsageUpdatedEvent["last_usage"],
): boolean {
  return (
    Math.max(0, counts.input) > 0 &&
    Math.max(0, counts.cache_read) <= 0 &&
    Math.max(0, counts.cache_write) <= 0 &&
    Math.max(0, counts.output) <= 0
  );
}

function isConcreteModelId(
  model: string | undefined,
  runtimeType?: TeamHubLocalRuntimeType,
): boolean {
  const trimmed = typeof model === "string" ? model.trim() : "";
  if (!trimmed || trimmed.toLowerCase() === "default") return false;
  if (runtimeType && trimmed.toLowerCase() === `${runtimeType}-default`) {
    return false;
  }
  return true;
}

function normalizeTelemetryModelId(
  model: string,
  runtimeType?: TeamHubLocalRuntimeType,
): string {
  let normalized = typeof model === "string" ? model.trim().toLowerCase() : "";
  if (runtimeType === "antigravity") {
    const slash = normalized.lastIndexOf("/");
    if (slash >= 0 && slash + 1 < normalized.length) {
      normalized = normalized.slice(slash + 1);
    }
    normalized = normalized.replaceAll("_", "-");
    if (normalized.startsWith("model-")) {
      normalized = normalized.slice("model-".length);
    }
  }
  return normalized.trim();
}

function isLiveUsageModelMismatch(
  liveModel: string | undefined,
  entryModel: string | undefined,
  runtimeType?: TeamHubLocalRuntimeType,
): boolean {
  if (
    !isConcreteModelId(liveModel, runtimeType) ||
    !isConcreteModelId(entryModel, runtimeType)
  ) {
    return false;
  }
  return (
    normalizeTelemetryModelId(liveModel ?? "", runtimeType) !==
    normalizeTelemetryModelId(entryModel ?? "", runtimeType)
  );
}

function isVerifiedSingleStepLiveUsage(
  liveUsage: TeamHubUsageUpdatedEvent,
  runtimeType?: TeamHubLocalRuntimeType,
): boolean {
  if (
    liveUsage.last_usage_source === "transcript_step" ||
    liveUsage.last_usage_source === "context_used"
  ) {
    return true;
  }
  if (
    liveUsage.last_usage_source === "native_step" &&
    (!runtimeType || !ACP_RUNTIMES.has(runtimeType))
  ) {
    return true;
  }
  return false;
}

function sameCoreTokenCounts(
  a:
    | {
        readonly input: number;
        readonly cache_read: number;
        readonly cache_write: number;
        readonly output: number;
      }
    | undefined,
  b:
    | {
        readonly input: number;
        readonly cache_read: number;
        readonly cache_write: number;
        readonly output: number;
      }
    | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    Math.max(0, a.input) === Math.max(0, b.input) &&
    Math.max(0, a.cache_read) === Math.max(0, b.cache_read) &&
    Math.max(0, a.cache_write) === Math.max(0, b.cache_write) &&
    Math.max(0, a.output) === Math.max(0, b.output)
  );
}

function hasUntrustedACPMultiToolRatio(
  liveUsage: TeamHubUsageUpdatedEvent,
  runtimeType?: TeamHubLocalRuntimeType,
): boolean {
  if (runtimeType && !ACP_RUNTIMES.has(runtimeType)) {
    return false;
  }
  if (isVerifiedSingleStepLiveUsage(liveUsage, runtimeType)) {
    return false;
  }
  return (
    liveUsage.tool_count >= 2 &&
    liveUsage.request_count > 0 &&
    liveUsage.request_count <= liveUsage.tool_count
  );
}

function isUntrustedACPLiveUsage(
  liveUsage: TeamHubUsageUpdatedEvent,
  runtimeType?: TeamHubLocalRuntimeType,
): boolean {
  if (!hasUntrustedACPMultiToolRatio(liveUsage, runtimeType)) {
    return false;
  }
  return !isUsedOnlyLiveUsage(liveUsage.last_usage);
}

function entryMatchesUntrustedACPLiveUsage(
  entry: TeamHubRoomAgentContextTelemetry,
  liveUsage: TeamHubUsageUpdatedEvent,
  agentWorking: boolean,
): boolean {
  if (entry.availability !== "exact" || !entry.last_usage) {
    return false;
  }
  if (isUsedOnlyLiveUsage(entry.last_usage)) {
    return false;
  }
  if (!hasUntrustedACPMultiToolRatio(liveUsage, entry.runtime_type)) {
    return false;
  }
  if (
    sameCoreTokenCounts(liveUsage.last_usage, entry.last_usage) ||
    sameCoreTokenCounts(liveUsage.cumulative_usage, entry.last_usage)
  ) {
    return true;
  }
  const liveLastTotal =
    Math.max(0, liveUsage.last_usage.input) +
    Math.max(0, liveUsage.last_usage.cache_read) +
    Math.max(0, liveUsage.last_usage.cache_write) +
    Math.max(0, liveUsage.last_usage.output);
  const liveCumTotal =
    Math.max(0, liveUsage.cumulative_usage.input) +
    Math.max(0, liveUsage.cumulative_usage.cache_read) +
    Math.max(0, liveUsage.cumulative_usage.cache_write) +
    Math.max(0, liveUsage.cumulative_usage.output);
  if (liveLastTotal === 0 && liveCumTotal > 0) {
    if (sameCoreTokenCounts(liveUsage.cumulative_usage, entry.session_usage)) {
      return true;
    }
    if (!agentWorking && entry.last_usage.context_used_tokens <= liveCumTotal) {
      return true;
    }
  }
  return false;
}

function clearPromptCacheFields(
  entry: TeamHubRoomAgentContextTelemetry,
): TeamHubRoomAgentContextTelemetry {
  if (
    entry.prompt_cache_expires_at === undefined &&
    entry.prompt_cache_estimated === undefined &&
    entry.prompt_cache_tokens === undefined &&
    entry.prompt_cache_ttl_seconds === undefined
  ) {
    return entry;
  }
  return {
    ...entry,
    ...CLEARED_PROMPT_CACHE_FIELDS,
  };
}

function applyLiveUsageToEntry(
  entry: TeamHubRoomAgentContextTelemetry,
  liveUsage: TeamHubUsageUpdatedEvent | undefined,
  agentWorking: boolean,
): {
  readonly entry: TeamHubRoomAgentContextTelemetry;
  readonly liveOverlayApplied: boolean;
} {
  if (!liveUsage) return { entry, liveOverlayApplied: false };
  if (
    isLiveUsageModelMismatch(liveUsage.model, entry.model, entry.runtime_type)
  ) {
    return {
      entry: clearPromptCacheFields(entry),
      liveOverlayApplied: false,
    };
  }
  const sanitizedEntry = entryMatchesUntrustedACPLiveUsage(
    entry,
    liveUsage,
    agentWorking,
  )
    ? {
        ...entry,
        ...CLEARED_PROMPT_CACHE_FIELDS,
        availability: "unavailable" as const,
        last_usage: undefined,
      }
    : entry;
  const liveCounts = liveUsage.last_usage;
  const input = Math.max(0, liveCounts.input);
  const cacheRead = Math.max(0, liveCounts.cache_read);
  const cacheWrite = Math.max(0, liveCounts.cache_write);
  const output = Math.max(0, liveCounts.output);
  const reasoning = Math.max(0, liveCounts.reasoning ?? 0);
  const contextUsedTokens = input + cacheRead + cacheWrite + output;
  if (
    isOverWindowContextUsage(
      {
        input,
        cache_read: cacheRead,
        cache_write: cacheWrite,
        output,
        context_used_tokens: contextUsedTokens,
      },
      sanitizedEntry.context_window,
    )
  ) {
    return {
      entry: clearPromptCacheFields(sanitizedEntry),
      liveOverlayApplied: false,
    };
  }
  const kvHitRatio =
    liveUsage.kv_hit_ratio ?? sanitizedEntry.last_usage?.kv_hit_ratio;
  const cumulativeKvHitRatio =
    liveUsage.cumulative_kv_hit_ratio ??
    sanitizedEntry.last_usage?.cumulative_kv_hit_ratio;
  const kvDegradedReason =
    liveUsage.kv_degraded_reason ??
    sanitizedEntry.last_usage?.kv_degraded_reason;

  const untrustedLiveUsage =
    contextUsedTokens === 0 ||
    isUntrustedACPLiveUsage(liveUsage, sanitizedEntry.runtime_type);
  const promptCacheFields = untrustedLiveUsage
    ? CLEARED_PROMPT_CACHE_FIELDS
    : resolveLivePromptCacheFields(sanitizedEntry, liveUsage);

  // Overlay live tokens when actively running or when persisted telemetry has
  // no usage yet; otherwise still propagate Pi KV diagnostics and prompt-cache
  // updates/invalidations cleanly.
  if (
    !agentWorking &&
    sanitizedEntry.availability === "exact" &&
    sanitizedEntry.last_usage
  ) {
    const hasPromptCacheUpdate =
      promptCacheFields.prompt_cache_expires_at !==
        sanitizedEntry.prompt_cache_expires_at ||
      promptCacheFields.prompt_cache_estimated !==
        sanitizedEntry.prompt_cache_estimated ||
      promptCacheFields.prompt_cache_tokens !==
        sanitizedEntry.prompt_cache_tokens ||
      promptCacheFields.prompt_cache_ttl_seconds !==
        sanitizedEntry.prompt_cache_ttl_seconds;
    if (
      kvHitRatio === sanitizedEntry.last_usage.kv_hit_ratio &&
      cumulativeKvHitRatio ===
        sanitizedEntry.last_usage.cumulative_kv_hit_ratio &&
      kvDegradedReason === sanitizedEntry.last_usage.kv_degraded_reason &&
      !hasPromptCacheUpdate
    ) {
      return { entry: sanitizedEntry, liveOverlayApplied: false };
    }
    return {
      entry: {
        ...sanitizedEntry,
        ...(hasPromptCacheUpdate ? promptCacheFields : {}),
        last_usage: {
          ...sanitizedEntry.last_usage,
          ...(kvHitRatio !== undefined ? { kv_hit_ratio: kvHitRatio } : {}),
          ...(cumulativeKvHitRatio !== undefined
            ? { cumulative_kv_hit_ratio: cumulativeKvHitRatio }
            : {}),
          ...(kvDegradedReason ? { kv_degraded_reason: kvDegradedReason } : {}),
        },
      },
      liveOverlayApplied: false,
    };
  }

  if (
    !agentWorking &&
    sanitizedEntry.availability === "stale_post_compaction"
  ) {
    return {
      entry: clearPromptCacheFields(sanitizedEntry),
      liveOverlayApplied: false,
    };
  }

  // When idle, never override TeamHub's authoritative unavailable verdict once
  // persisted run totals exist for this room/context.
  if (
    !agentWorking &&
    sanitizedEntry.availability === "unavailable" &&
    ((sanitizedEntry.session_usage?.run_count ?? 0) > 0 ||
      (sanitizedEntry.session_usage?.total_tokens ?? 0) > 0)
  ) {
    return {
      entry: clearPromptCacheFields(sanitizedEntry),
      liveOverlayApplied: false,
    };
  }

  if (untrustedLiveUsage) {
    return {
      entry: clearPromptCacheFields(sanitizedEntry),
      liveOverlayApplied: false,
    };
  }

  const contextWindow = sanitizedEntry.context_window;
  const occupancyPct =
    contextWindow && contextWindow > 0
      ? Math.min(100, (contextUsedTokens / contextWindow) * 100)
      : undefined;
  const promptTotal = input + cacheRead + cacheWrite;
  const cacheHitPct =
    promptTotal > 0 ? (cacheRead / promptTotal) * 100 : undefined;

  return {
    entry: {
      ...sanitizedEntry,
      ...promptCacheFields,
      availability: "exact",
      last_usage: {
        input,
        cache_read: cacheRead,
        cache_write: cacheWrite,
        output,
        ...(reasoning > 0 ? { reasoning } : {}),
        context_used_tokens: contextUsedTokens,
        ...(occupancyPct !== undefined ? { occupancy_pct: occupancyPct } : {}),
        ...(cacheHitPct !== undefined ? { cache_hit_pct: cacheHitPct } : {}),
        ...(kvHitRatio !== undefined ? { kv_hit_ratio: kvHitRatio } : {}),
        ...(cumulativeKvHitRatio !== undefined
          ? { cumulative_kv_hit_ratio: cumulativeKvHitRatio }
          : {}),
        ...(kvDegradedReason ? { kv_degraded_reason: kvDegradedReason } : {}),
      },
    },
    liveOverlayApplied: true,
  };
}

function selectAgentTelemetry(
  items: readonly TeamHubRoomAgentContextTelemetry[],
  agentActorId?: string,
): TeamHubRoomAgentContextTelemetry | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const found = agentActorId
    ? items.find((item) => item?.agent_actor_id === agentActorId)
    : items.length === 1
      ? items[0]
      : undefined;
  return found
    ? (normalizeRoomContextTelemetryItem(found) ?? undefined)
    : undefined;
}

function ComposerContextPopover({
  cacheCountdown,
  footer,
  warning,
  computerId,
  entry,
  id,
  isLiveMidTurn = false,
  onClose,
  promptCache,
  tenantId,
}: {
  readonly cacheCountdown: PromptCacheCountdownSnapshot;
  readonly computerId?: string;
  readonly footer: React.ReactNode;
  readonly warning?: string;
  readonly entry: TeamHubRoomAgentContextTelemetry;
  readonly id: string;
  readonly isLiveMidTurn?: boolean;
  readonly onClose: () => void;
  readonly promptCache: ResolvedPromptCacheState | null;
  readonly tenantId: string;
}) {
  const t = useT();
  const last = entry.last_usage;
  const session = entry.session_usage;
  const contextWindow = entry.context_window;
  const isByor = Boolean(
    entry.runtime_type && BYOR_RUNTIMES.has(entry.runtime_type),
  );

  const hasSessionTotals = Boolean(
    session && (session.total_tokens > 0 || session.run_count > 0),
  );

  const headline =
    entry.availability === "exact" &&
    last &&
    contextWindow &&
    last.occupancy_pct != null
      ? t(m.contextHeadlineExact, {
          percent: String(Math.round(last.occupancy_pct)),
          used: formatCompactTokens(last.context_used_tokens),
          window: formatCompactTokens(contextWindow),
        })
      : entry.availability === "exact" && last
        ? t(m.contextHeadlineUsedOnly, {
            used: formatCompactTokens(last.context_used_tokens),
          })
        : entry.availability === "stale_post_compaction"
          ? t(m.contextHeadlineCompacted)
          : hasSessionTotals
            ? t(m.contextHeadlineUnavailableStep)
            : isByor
              ? t(m.contextHeadlineUnavailableByor)
              : t(m.contextHeadlineUnavailableEmpty);

  const hasCompactionMarker = Boolean(
    typeof entry.compaction_threshold_tokens === "number" &&
    Number.isFinite(entry.compaction_threshold_tokens) &&
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    entry.compaction_threshold_tokens > 0 &&
    entry.compaction_threshold_tokens < contextWindow,
  );

  const segments: SegmentedBarSegment[] = last
    ? [
        {
          id: "cache-read",
          label: t(m.contextSegmentCacheRead),
          value: last.cache_read,
          color: "var(--telemetry-weights)",
          formattedValue: formatCompactTokens(last.cache_read),
        },
        {
          id: "uncached-input",
          label: t(m.contextSegmentUncachedInput),
          value: last.input,
          color: "var(--telemetry-kv)",
          formattedValue: formatCompactTokens(last.input),
        },
        {
          id: "cache-write",
          label: t(m.contextSegmentCacheWrite),
          value: last.cache_write,
          color: "var(--telemetry-apps)",
          formattedValue: formatCompactTokens(last.cache_write),
        },
        {
          id: "output",
          label:
            (last.reasoning ?? 0) > 0
              ? t(m.contextSegmentOutputWithReasoning)
              : t(m.contextSegmentOutput),
          value: last.output,
          color: "var(--telemetry-compute)",
          formattedValue: formatCompactTokens(last.output),
        },
      ].filter((segment) => segment.value > 0)
    : [];

  const markers: SegmentedBarMarker[] =
    hasCompactionMarker && entry.compaction_threshold_tokens
      ? [
          {
            id: "compaction-threshold",
            label: t(m.contextCompactsNear, {
              threshold: formatCompactTokens(entry.compaction_threshold_tokens),
            }),
            value: entry.compaction_threshold_tokens,
          },
        ]
      : [];

  const runtimeLabel = entry.runtime_type
    ? RUNTIME_DISPLAY_LABEL[entry.runtime_type]
    : undefined;
  const channelLabel = entry.is_local
    ? t(m.contextChannelLocal)
    : entry.link === "subscription"
      ? t(m.contextChannelSubscription)
      : entry.link === "api"
        ? t(m.contextChannelApi)
        : undefined;

  const badgeDotColor = entry.is_local
    ? "var(--telemetry-ok)"
    : entry.availability === "unavailable"
      ? "hsl(var(--town-muted-foreground))"
      : "var(--telemetry-kv)";

  const tierLabel =
    entry.instruction_tier === "minimal"
      ? t(m.contextTierMinimal)
      : entry.instruction_tier === "compact"
        ? t(m.contextTierCompact)
        : t(m.contextTierFull);

  const systemMonitorPath = `/t/${encodeURIComponent(tenantId)}/settings/system${
    computerId ? `?computer=${encodeURIComponent(computerId)}` : ""
  }`;

  return (
    <div
      aria-label={headline}
      className="absolute bottom-full left-0 z-40 mb-2 max-h-[min(65dvh,560px)] w-[332px] overflow-y-auto max-w-[min(332px,calc(100vw-24px))] rounded-xl border border-border bg-popover p-3.5 text-xs text-foreground shadow-lg"
      data-testid="composer-context-popover"
      id={id}
      role="dialog"
    >
      {warning && <p className="mb-2 text-app-warning">{warning}</p>}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <div className="font-medium text-foreground tabular-nums">
            {headline}
          </div>
          {isLiveMidTurn ? (
            <span
              className="town-badge h-5 px-1.5 text-[10px] text-secondary-foreground"
              data-testid="composer-context-live-badge"
              style={
                {
                  "--town-badge-dot": "var(--telemetry-compute)",
                } as CSSProperties
              }
            >
              <span>{t(m.contextLiveUpdating)}</span>
            </span>
          ) : null}
        </div>
        {hasCompactionMarker && entry.compaction_threshold_tokens ? (
          <p className="text-[11px] text-muted-foreground tabular-nums">
            {t(m.contextCompactsNear, {
              threshold: formatCompactTokens(entry.compaction_threshold_tokens),
            })}
          </p>
        ) : null}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex max-w-full items-center gap-1.5 rounded-[4px] bg-muted px-1.5 py-0.5 text-[11px] text-secondary-foreground">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: badgeDotColor }}
          />
          <span className="truncate">
            {[entry.model, runtimeLabel, channelLabel]
              .filter(Boolean)
              .join(" · ") || "—"}
          </span>
        </span>
        {entry.is_local ? (
          <Link
            className="shrink-0 text-[11px] font-medium text-app-link underline-offset-2 hover:underline"
            onClick={onClose}
            to={systemMonitorPath}
          >
            {t(m.contextHardwareTelemetryLink)}
          </Link>
        ) : null}
      </div>

      {entry.availability === "exact" && last && segments.length > 0 ? (
        <div className="mt-3">
          <SegmentedBar
            ariaLabel={t(m.contextBarAria)}
            height="md"
            markers={markers}
            segments={segments}
            showLegend
            total={contextWindow ?? last.context_used_tokens}
          />
        </div>
      ) : (
        <p className="mt-2.5 text-[11px] leading-relaxed text-muted-foreground">
          {entry.availability === "stale_post_compaction"
            ? t(m.contextStaleDetail)
            : hasSessionTotals
              ? t(m.contextUnavailableDetailStep)
              : isByor
                ? t(m.contextUnavailableDetailByor)
                : t(m.contextUnavailableDetailEmpty)}
        </p>
      )}

      {entry.availability === "exact" && last?.kv_degraded_reason ? (
        <div
          className="mt-2.5 flex items-center gap-1.5 rounded-lg border border-border/80 bg-muted/50 px-2.5 py-1.5 text-[11px] text-foreground tabular-nums"
          data-testid="composer-context-kv-diagnostic"
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: "var(--telemetry-warn)" }}
          />
          <span className="min-w-0 flex-1 leading-snug">
            {last.kv_hit_ratio != null
              ? t(m.contextKvWarningWithHit, {
                  label:
                    last.kv_degraded_reason === "kv_cache_evicted"
                      ? t(m.contextKvWarningEvicted)
                      : t(m.contextKvWarningDegraded),
                  percent: String(Math.round(last.kv_hit_ratio * 100)),
                })
              : last.kv_degraded_reason === "kv_cache_evicted"
                ? t(m.contextKvWarningEvicted)
                : t(m.contextKvWarningDegraded)}
          </span>
        </div>
      ) : null}

      {promptCache ? (
        <PromptCacheDetailCard
          cache={promptCache}
          isLocal={entry.is_local}
          model={entry.model}
          snapshot={cacheCountdown}
        />
      ) : null}

      {entry.estimated_context_breakdown ? (
        <EstimatedContextSourcesSection
          breakdown={entry.estimated_context_breakdown}
          compact
        />
      ) : null}

      <div className="mt-3 grid grid-cols-2 gap-2 border-t border-border/70 pt-2.5 text-[11px] tabular-nums">
        <div>
          <div className="text-muted-foreground">
            {t(m.contextMetricCacheHit)}
          </div>
          <div className="mt-0.5 font-medium text-foreground">
            {entry.availability === "exact" && last?.cache_hit_pct != null
              ? `${Math.round(last.cache_hit_pct)}%`
              : "—"}
            {entry.availability === "exact" && last?.kv_hit_ratio != null ? (
              <span className="ml-1.5 font-normal text-muted-foreground">
                {t(m.contextKvCacheHit, {
                  percent: String(Math.round(last.kv_hit_ratio * 100)),
                })}
              </span>
            ) : null}
          </div>
        </div>
        <div>
          <div className="text-muted-foreground">
            {t(m.contextMetricSessionTotal)}
          </div>
          <div className="mt-0.5 font-medium text-foreground">
            {session
              ? t(m.contextSessionTokensValue, {
                  tokens: formatCompactTokens(session.total_tokens),
                })
              : "—"}
          </div>
        </div>
        <div>
          <div className="text-muted-foreground">
            {t(m.contextMetricCompactions)}
          </div>
          <div className="mt-0.5 font-medium text-foreground">
            {entry.compaction_count}
          </div>
        </div>
        <div>
          <div className="text-muted-foreground">{t(m.contextMetricTier)}</div>
          <div className="mt-0.5 font-medium text-foreground">{tierLabel}</div>
        </div>
      </div>
      {footer}
    </div>
  );
}
