import type { TeamHubMessageReplyTelemetry } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { replyTelemetryMessages as m } from "./reply-telemetry.messages";

export interface ReplyTelemetrySegment {
  readonly id: string;
  readonly text: string;
  readonly truncate?: boolean;
  readonly title?: string;
}

const LOCAL_MODEL_PREFIX_RE =
  /^(?:localmodels-lib-[^/]+\/|localmodels-library\/|localmodels-byok\/|localmodels\/|omlx\/|mlx\/)/iu;

const integerFormatterCache = new Map<string, Intl.NumberFormat>();

function getIntegerFormatter(locale: string): Intl.NumberFormat {
  let formatter = integerFormatterCache.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale);
    integerFormatterCache.set(locale, formatter);
  }
  return formatter;
}

/**
 * Formats durations cleanly for compact inline display:
 * - < 100ms: `45ms`
 * - 100ms..59.9s: `0.4s`, `3.2s`, `42.5s`
 * - >= 60s: `1m 12s`
 */
export function formatReplyTelemetryDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 100) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/**
 * Formats token totals using exact integer grouping for single-step turns
 * (< 10,000, e.g. `1,284`) and compact `k`/`M` suffixes for multi-step or
 * large totals (e.g. `6.8k`).
 */
export function formatReplyTelemetryTokens(
  tokens: number,
  options: { readonly compact?: boolean; readonly locale: string },
): string {
  const safe = Math.max(0, Math.round(tokens));
  const useCompact = options.compact ? safe >= 1_000 : safe >= 10_000;
  if (!useCompact) {
    return getIntegerFormatter(options.locale).format(safe);
  }
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
  }
  return `${(safe / 1_000).toFixed(1).replace(/\.0$/u, "")}k`;
}

export function formatReplyTelemetryInteger(
  value: number,
  locale: string,
): string {
  return getIntegerFormatter(locale).format(Math.max(0, Math.round(value)));
}

export function formatReplyTelemetrySpeed(tps: number): string {
  return `${tps.toFixed(1)} tok/s`;
}

export function formatReplyTelemetryCachePercent(ratio: number): number {
  const clamped = Math.min(1, Math.max(0, ratio));
  return Math.round(clamped * 100);
}

/** Strips internal provider transport prefixes so local model names stay crisp. */
export function formatReplyTelemetryModelName(
  rawModel: string | undefined,
): string | undefined {
  if (!rawModel) return undefined;
  const trimmed = rawModel.trim();
  if (!trimmed) return undefined;
  const cleaned = trimmed.replace(LOCAL_MODEL_PREFIX_RE, "");
  return cleaned || trimmed;
}

export function formatReplyTelemetryEngineName(
  engine: string | undefined,
  runtimeType: string | undefined,
): string | undefined {
  const raw = (engine ?? runtimeType ?? "").trim();
  if (!raw) return undefined;
  switch (raw.toLowerCase()) {
    case "llama.cpp":
      return "llama.cpp";
    case "polystrata":
      return "PolyStrata";
    case "omlx":
      return "oMLX";
    case "mlx":
      return "MLX";
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "byok":
    case "localmodels-byok":
      return "BYOK";
    case "gemini":
      return "Gemini CLI";
    case "cursor":
      return "Cursor";
    case "opencode":
      return "OpenCode";
    case "hermes":
      return "Hermes";
    case "pi":
      return "Pi";
    default:
      return raw;
  }
}

export function isMultiStepReplyTelemetry(
  telemetry: TeamHubMessageReplyTelemetry,
): boolean {
  return (
    (telemetry.step_count !== undefined && telemetry.step_count > 1) ||
    (telemetry.tool_count !== undefined && telemetry.tool_count > 0)
  );
}

/**
 * Only returns a speed when the telemetry carries a positive honest rate.
 * Whole-item (`granularity === "item"`) runners without native engine decode_ms
 * omit `tokens_per_second`, so no fabricated rate is ever rendered.
 */
export function resolveHonestTokensPerSecond(
  telemetry: TeamHubMessageReplyTelemetry,
): number | undefined {
  const tps = telemetry.tokens_per_second;
  if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) {
    return undefined;
  }
  return tps;
}

export function resolveDisplayCacheHitPercent(
  telemetry: TeamHubMessageReplyTelemetry,
): number | undefined {
  const ratio = telemetry.cache_hit_ratio;
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) {
    return undefined;
  }
  const hasCacheActivity =
    (telemetry.cache_read_tokens !== undefined &&
      telemetry.cache_read_tokens > 0) ||
    (telemetry.cache_write_tokens !== undefined &&
      telemetry.cache_write_tokens > 0);
  if (!hasCacheActivity && ratio <= 0) {
    return undefined;
  }
  return formatReplyTelemetryCachePercent(ratio);
}

/**
 * Builds the ordered compact inline segments shown beneath an assistant reply.
 * Both Simple Mode and Expert Mode share crisp professional units (`tok`,
 * `TTFT`, `tok/s`, `%`).
 */
export function buildReplyTelemetrySegments(
  telemetry: TeamHubMessageReplyTelemetry,
  t: Translate,
  locale: string,
): readonly ReplyTelemetrySegment[] {
  const segments: ReplyTelemetrySegment[] = [];
  const multiStep = isMultiStepReplyTelemetry(telemetry);
  const totalTokens = telemetry.total_tokens;
  const durationMs = telemetry.duration_ms;
  const ttftMs = telemetry.ttft_ms;
  const tps = resolveHonestTokensPerSecond(telemetry);
  const cachePercent = resolveDisplayCacheHitPercent(telemetry);
  const shortModel = formatReplyTelemetryModelName(telemetry.model);

  if (multiStep) {
    if (durationMs !== undefined && durationMs > 0) {
      segments.push({
        id: "duration",
        text: formatReplyTelemetryDuration(durationMs),
      });
    }
    if (telemetry.step_count !== undefined && telemetry.step_count > 0) {
      segments.push({
        id: "steps",
        text: t(m.stepCount, { count: telemetry.step_count }),
      });
    }
    if (telemetry.tool_count !== undefined && telemetry.tool_count > 0) {
      segments.push({
        id: "tools",
        text: t(m.toolCount, { count: telemetry.tool_count }),
      });
    }
    if (totalTokens !== undefined && totalTokens > 0) {
      segments.push({
        id: "tokens",
        text: `${formatReplyTelemetryTokens(totalTokens, { compact: true, locale })} tok`,
      });
    }
    if (tps !== undefined) {
      segments.push({
        id: "speed",
        text: formatReplyTelemetrySpeed(tps),
      });
    }
    if (cachePercent !== undefined) {
      segments.push({
        id: "cache",
        text: t(m.cacheHit, { percent: cachePercent }),
      });
    }
    if (shortModel) {
      segments.push({
        id: "model",
        text: shortModel,
        title: telemetry.model,
        truncate: true,
      });
    }
    return segments;
  }

  // Single-step reply layout:
  // `1,284 tok · 3.2s (TTFT 0.4s) · 86.4 tok/s · Cache 82% · Qwen3-14B`
  if (totalTokens !== undefined && totalTokens > 0) {
    segments.push({
      id: "tokens",
      text: `${formatReplyTelemetryTokens(totalTokens, { compact: false, locale })} tok`,
    });
  }
  if (durationMs !== undefined && durationMs > 0) {
    const durationText = formatReplyTelemetryDuration(durationMs);
    const showInlineTtft =
      telemetry.granularity === "delta" &&
      ttftMs !== undefined &&
      ttftMs >= 0 &&
      ttftMs <= durationMs;
    segments.push({
      id: "duration",
      text: showInlineTtft
        ? `${durationText} (${t(m.ttftInline, { duration: formatReplyTelemetryDuration(ttftMs) })})`
        : durationText,
    });
  }
  if (tps !== undefined) {
    segments.push({
      id: "speed",
      text: formatReplyTelemetrySpeed(tps),
    });
  }
  if (cachePercent !== undefined) {
    segments.push({
      id: "cache",
      text: t(m.cacheHit, { percent: cachePercent }),
    });
  }
  if (shortModel) {
    segments.push({
      id: "model",
      text: shortModel,
      title: telemetry.model,
      truncate: true,
    });
  }
  return segments;
}
