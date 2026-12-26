import type { TeamHubUsageUpdatedEvent } from "@/features/teamhub/teamhub-types";

import type { ParsedModelRetryInfo } from "../../runtime-status/runtime-tool-presentation";
import type { SteerPlanStep } from "../../steer-run";
import { liveRunCalmMessages } from "./live-run-calm.messages";

export type LiveRunDisplayMode = "simple" | "expert";
export type LiveRunCalmStage = 0 | 1 | 2 | 3;

export interface LiveRunCalmProgress {
  readonly total: number;
  readonly completed: number;
  readonly percent: number;
  readonly allDone: boolean;
  readonly activeStepSummary: string | null;
}

export interface LiveRunCalmTelemetrySummary {
  readonly usageTokens: number;
  readonly requestCount: number;
  readonly toolCount: number;
  readonly hasUsage: boolean;
  readonly hasKvDegraded: boolean;
  readonly hasTechnicalDetails: boolean;
  readonly compacting: boolean;
  readonly retry?: ParsedModelRetryInfo;
}

const MAX_SCAN_CODE_UNITS = 4096;
const DEFAULT_MAX_CODE_POINTS = 120;
const MACHINE_RESPONSE_PHASE_TITLES: ReadonlySet<string> = new Set([
  "awaiting_model",
  "prefilling_context",
  "responding",
]);

/**
 * Resolves Simple vs Expert display mode for the live run details panel.
 * Real workspaces provide InterfaceContext (Simple Mode defaults to "simple"),
 * while standalone unit tests without InterfaceContext fall back to "expert"
 * to preserve existing test expectations.
 */
export function resolveLiveRunDisplayMode(
  explicitMode: LiveRunDisplayMode | undefined,
  interfaceSimple: boolean | undefined,
): LiveRunDisplayMode {
  if (explicitMode !== undefined) return explicitMode;
  if (interfaceSimple !== undefined) {
    return interfaceSimple ? "simple" : "expert";
  }
  return "expert";
}

function isControlCodePoint(cp: number): boolean {
  return cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f);
}

function isCollapsibleWhitespace(cp: number): boolean {
  return (
    cp === 0x20 ||
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0x00a0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0xfeff
  );
}

function isLoneSurrogate(cp: number): boolean {
  return cp >= 0xd800 && cp <= 0xdfff;
}

/**
 * Single-pass O(n) text sanitizer with zero backtracking regexes and strict
 * UTF-16 surrogate-pair safety. Bounds prefix scanning to 4096 code units,
 * strips control characters and lone surrogates, collapses whitespace, and
 * truncates by Unicode code points with an ellipsis when exceeded.
 */
export function sanitizeCalmRunText(
  raw: string | null | undefined,
  maxCodePoints = DEFAULT_MAX_CODE_POINTS,
): string {
  if (typeof raw !== "string" || raw.length === 0 || maxCodePoints <= 0) {
    return "";
  }

  let scanLimit = Math.min(raw.length, MAX_SCAN_CODE_UNITS);
  if (scanLimit < raw.length && scanLimit > 0) {
    const boundaryUnit = raw.charCodeAt(scanLimit - 1);
    if (boundaryUnit >= 0xd800 && boundaryUnit <= 0xdbff) {
      scanLimit -= 1;
    }
  }

  const normalized: string[] = [];
  let pendingSpace = false;
  let truncated = false;

  for (let index = 0; index < scanLimit; ) {
    const cp = raw.codePointAt(index);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    index += step;

    if (isLoneSurrogate(cp)) {
      continue;
    }

    if (isCollapsibleWhitespace(cp) || isControlCodePoint(cp)) {
      if (normalized.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      if (normalized.length >= maxCodePoints) {
        truncated = true;
        break;
      }
      normalized.push(" ");
      pendingSpace = false;
    }

    if (normalized.length >= maxCodePoints) {
      truncated = true;
      break;
    }

    normalized.push(String.fromCodePoint(cp));
  }

  if (!truncated && scanLimit < raw.length) {
    // Check if there is at least one visible character beyond the scan cap.
    for (let index = scanLimit; index < raw.length; ) {
      const cp = raw.codePointAt(index);
      if (cp === undefined) break;
      index += cp > 0xffff ? 2 : 1;
      if (
        !isLoneSurrogate(cp) &&
        !isCollapsibleWhitespace(cp) &&
        !isControlCodePoint(cp)
      ) {
        truncated = true;
        break;
      }
    }
  }

  while (normalized.length > 0 && normalized[normalized.length - 1] === " ") {
    normalized.pop();
  }

  if (normalized.length === 0) return "";
  const joined = normalized.join("");
  return truncated ? `${joined}\u2026` : joined;
}

function safeNonNegativeInt(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Projects step plan completion and a safe single-line summary for the calm
 * progress strip.
 */
export function deriveCalmRunProgress(
  steps: readonly SteerPlanStep[],
  activeToolTitle?: string | null,
): LiveRunCalmProgress {
  const total = steps.length;
  let completed = 0;
  let inProgressContent: string | undefined;
  let firstPendingContent: string | undefined;

  for (const step of steps) {
    if (step.status === "completed") {
      completed += 1;
    } else if (
      step.status === "in_progress" &&
      inProgressContent === undefined
    ) {
      inProgressContent = step.content;
    } else if (step.status === "pending" && firstPendingContent === undefined) {
      firstPendingContent = step.content;
    }
  }

  const allDone = total > 0 && completed === total;
  const percent =
    total > 0
      ? Math.min(100, Math.max(0, Math.round((completed / total) * 100)))
      : 0;

  const fallbackActiveTitle =
    activeToolTitle &&
    !MACHINE_RESPONSE_PHASE_TITLES.has(activeToolTitle.trim())
      ? activeToolTitle
      : undefined;
  const rawSummary =
    total > 0
      ? (inProgressContent ?? (allDone ? undefined : firstPendingContent))
      : fallbackActiveTitle;
  const sanitized = sanitizeCalmRunText(rawSummary, DEFAULT_MAX_CODE_POINTS);

  return {
    activeStepSummary: sanitized.length > 0 ? sanitized : null,
    allDone,
    completed,
    percent,
    total,
  };
}

/**
 * Summarizes runtime telemetry so Simple Mode can hide raw engine metrics
 * behind an optional read-only disclosure while Expert Mode surfaces them
 * directly.
 */
export function deriveCalmRunTelemetry(input: {
  readonly compacting: boolean;
  readonly latestUsage?: TeamHubUsageUpdatedEvent;
  readonly retryInfo?: ParsedModelRetryInfo;
}): LiveRunCalmTelemetrySummary {
  const usage = input.latestUsage;
  const usageTokens = usage
    ? safeNonNegativeInt(usage.last_usage?.input) +
      safeNonNegativeInt(usage.last_usage?.cache_read) +
      safeNonNegativeInt(usage.last_usage?.cache_write) +
      safeNonNegativeInt(usage.last_usage?.output)
    : 0;
  const requestCount = safeNonNegativeInt(usage?.request_count);
  const toolCount = safeNonNegativeInt(usage?.tool_count);
  const hasUsage = Boolean(usage && (usageTokens > 0 || requestCount > 0));
  const hasKvDegraded = Boolean(usage?.kv_degraded_reason);
  const hasTechnicalDetails = Boolean(
    hasUsage || hasKvDegraded || input.retryInfo || input.compacting,
  );

  return {
    compacting: input.compacting,
    hasKvDegraded,
    hasTechnicalDetails,
    hasUsage,
    requestCount,
    ...(input.retryInfo ? { retry: input.retryInfo } : {}),
    toolCount,
    usageTokens,
  };
}

export function resolveCalmStageNarrativeMessage(stage: LiveRunCalmStage) {
  if (stage === 0) return liveRunCalmMessages.stageNarrativeQueued;
  if (stage === 2) return liveRunCalmMessages.stageNarrativeTools;
  if (stage === 3) return liveRunCalmMessages.stageNarrativeWriting;
  return liveRunCalmMessages.stageNarrativeThinking;
}
