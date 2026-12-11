import type { AgentAvatarMotion } from "@/features/rooms/members/agent-avatar";

import {
  computeAvatarMotionTransform,
  getCachedAvatarImage,
  hashActorSeed,
  resolveSafeStudioAvatar,
} from "./avatar-preloader";
import {
  brightenCinemaAccent,
  CINEMA_PALETTE,
  computeHandoffLaneGeometry,
  evalQuadBezier,
  evalQuadBezierTangentRad,
  MAX_SEATED_DESKS,
  type StudioLayoutVariant,
} from "./handoff-lanes";
import { splitActiveDuration } from "./queries";
import type { TimelapseThemePalette } from "./timelapse-palette";
import type {
  LiveStudioTimelapseEvent,
  LiveStudioTimelapseEventKind,
  LiveStudioTimelapseResponse,
  LiveStudioTimelapseSummary,
  TimelapseAspectRatio,
} from "./types";

export const TIMELAPSE_DURATION_MS = 10_000;

export const TIMELAPSE_DIMENSIONS: Record<
  TimelapseAspectRatio,
  { readonly width: number; readonly height: number }
> = {
  "16:9": { height: 540, width: 960 },
  "9:16": { height: 960, width: 540 },
};

export const TIMELAPSE_EXPORT_DIMENSIONS: Record<
  TimelapseAspectRatio,
  { readonly width: number; readonly height: number }
> = {
  "16:9": { height: 270, width: 480 },
  "9:16": { height: 480, width: 270 },
};

export interface TimelapseMetricItem {
  readonly id:
    | "completed_work_items"
    | "merged_prs"
    | "look_around_sweeps"
    | "local_savings_usd"
    | "quota_waits";
  readonly text: string;
}

export interface TimelapseCanvasLabels {
  readonly activeWindow: string;
  readonly brandMark: string;
  readonly dawnTitle: string;
  readonly idleReplayNote: string;
  readonly overflowBadge?: string;
  readonly redactedBadge: string;
  readonly titleNight: string;
  readonly metrics: readonly TimelapseMetricItem[];
}

export interface TimelapseMetricFormatters {
  readonly completedItems: (count: number) => string;
  readonly localSavings: (amount: string) => string;
  readonly lookAroundSweeps: (count: number) => string;
  readonly mergedPrs: (count: number) => string;
  readonly quotaWaits: (count: number) => string;
}

/**
 * Privacy redaction invariant: while `redact` is true, always return the
 * privacy-safe `redacted_label` and never leak `event.label`.
 */
export function getTimelapseEventDisplayText(
  event: Pick<LiveStudioTimelapseEvent, "label" | "redacted_label">,
  redact: boolean,
): string {
  return redact ? event.redacted_label : event.label;
}

/**
 * Zero-value metric hiding invariant: omit every zero or non-positive metric,
 * and strictly never format `$0.00` for `local_savings_usd`.
 */
export function buildTimelapseMetricItems(
  summary: Partial<LiveStudioTimelapseSummary> | null | undefined,
  formatters: TimelapseMetricFormatters,
): TimelapseMetricItem[] {
  const items: TimelapseMetricItem[] = [];
  if (!summary) return items;
  if ((summary.completed_work_items ?? 0) > 0) {
    items.push({
      id: "completed_work_items",
      text: formatters.completedItems(summary.completed_work_items!),
    });
  }
  if ((summary.merged_prs ?? 0) > 0) {
    items.push({
      id: "merged_prs",
      text: formatters.mergedPrs(summary.merged_prs!),
    });
  }
  if ((summary.look_around_sweeps ?? 0) > 0) {
    items.push({
      id: "look_around_sweeps",
      text: formatters.lookAroundSweeps(summary.look_around_sweeps!),
    });
  }
  if (
    typeof summary.local_savings_usd === "number" &&
    Number.isFinite(summary.local_savings_usd) &&
    summary.local_savings_usd > 0
  ) {
    items.push({
      id: "local_savings_usd",
      text: formatters.localSavings(summary.local_savings_usd.toFixed(2)),
    });
  }
  if ((summary.quota_waits ?? 0) > 0) {
    items.push({
      id: "quota_waits",
      text: formatters.quotaWaits(summary.quota_waits!),
    });
  }
  return items;
}

export interface SampleTimelapseCopy {
  readonly architectName: string;
  readonly builderName: string;
  readonly compactingLabel: string;
  readonly compactingRedacted: string;
  readonly doneLabel: string;
  readonly doneRedacted: string;
  readonly errorLabel?: string;
  readonly errorRedacted?: string;
  readonly handoffLabel: string;
  readonly handoffRedacted: string;
  readonly inspectorName?: string;
  readonly lookAroundLabel: string;
  readonly lookAroundRedacted: string;
  readonly needsYouLabel?: string;
  readonly needsYouRedacted?: string;
  readonly quotaLabel: string;
  readonly quotaRedacted: string;
  readonly reviewerName: string;
  readonly runnerName?: string;
  readonly workingLabel: string;
  readonly workingRedacted: string;
}

const DEFAULT_SAMPLE_COPY: Required<SampleTimelapseCopy> = {
  architectName: "Architect",
  builderName: "Builder",
  compactingLabel: "Compacted session context window",
  compactingRedacted: "Compacted workspace context cleanly",
  doneLabel: "Finished overnight checks cleanly",
  doneRedacted: "Completed overnight verification pass",
  errorLabel: "Retried flaky CI build step three times",
  errorRedacted: "Detected repeated task retry alerts",
  handoffLabel: "Handed off build checklist to Reviewer",
  handoffRedacted: "Handed off task packet to teammate",
  inspectorName: "Inspector",
  lookAroundLabel: "Scanned main workspace for regressions",
  lookAroundRedacted: "Completed read-only Look Around sweep",
  needsYouLabel: "Requested review on release checklist",
  needsYouRedacted: "Waiting for quick review confirmation",
  quotaLabel: "Paused briefly for provider quota window",
  quotaRedacted: "Waited in night-light quota cooldown",
  reviewerName: "Reviewer",
  runnerName: "Runner",
  workingLabel: "Verified unit checks and patch integrity",
  workingRedacted: "Verified test suite and patch checks",
};

/**
 * Rich 5-Agent sample layout fixture demonstrating all 7 states + flying
 * paper-plane handoffs + robot vacuum compaction + monitor smoke + quota night
 * light + dawn confetti, 100% localized and privacy-safe.
 */
export function createSampleTimelapseData(
  copy: SampleTimelapseCopy = DEFAULT_SAMPLE_COPY,
): LiveStudioTimelapseResponse {
  const c = { ...DEFAULT_SAMPLE_COPY, ...copy };
  return {
    events: [
      {
        actor_id: "sample-architect",
        avatar_key: "figure:beat_27:698470",
        display_name: c.architectName,
        event_kind: "look_around",
        id: "sample-1",
        label: c.lookAroundLabel,
        occurred_at: "2026-12-06T23:18:00Z",
        redacted_label: c.lookAroundRedacted,
      },
      {
        actor_id: "sample-architect",
        avatar_key: "figure:beat_27:698470",
        display_name: c.architectName,
        event_kind: "handoff",
        id: "sample-2",
        label: c.handoffLabel,
        occurred_at: "2026-12-06T00:42:00Z",
        redacted_label: c.handoffRedacted,
        target_actor_id: "sample-reviewer",
      },
      {
        actor_id: "sample-reviewer",
        avatar_key: "figure:note_03:2B476F",
        display_name: c.reviewerName,
        event_kind: "working",
        id: "sample-3",
        label: c.workingLabel,
        occurred_at: "2026-12-06T01:36:00Z",
        redacted_label: c.workingRedacted,
      },
      {
        actor_id: "sample-runner",
        avatar_key: "figure:note_04:698470",
        display_name: c.runnerName,
        event_kind: "error",
        id: "sample-4",
        label: c.errorLabel,
        occurred_at: "2026-12-06T02:18:00Z",
        redacted_label: c.errorRedacted,
      },
      {
        actor_id: "sample-builder",
        avatar_key: "figure:band_04:698470",
        display_name: c.builderName,
        event_kind: "compacting",
        id: "sample-5",
        label: c.compactingLabel,
        occurred_at: "2026-12-06T03:05:00Z",
        redacted_label: c.compactingRedacted,
      },
      {
        actor_id: "sample-inspector",
        avatar_key: "figure:beat_03:2B476F",
        display_name: c.inspectorName,
        event_kind: "needs_you",
        id: "sample-6",
        label: c.needsYouLabel,
        occurred_at: "2026-12-06T03:54:00Z",
        redacted_label: c.needsYouRedacted,
      },
      {
        actor_id: "sample-builder",
        avatar_key: "figure:band_04:698470",
        display_name: c.builderName,
        event_kind: "waiting_quota",
        id: "sample-7",
        label: c.quotaLabel,
        occurred_at: "2026-12-06T04:40:00Z",
        redacted_label: c.quotaRedacted,
      },
      {
        actor_id: "sample-reviewer",
        avatar_key: "figure:note_03:2B476F",
        display_name: c.reviewerName,
        event_kind: "handoff",
        id: "sample-8",
        label: c.handoffLabel,
        occurred_at: "2026-12-06T05:15:00Z",
        redacted_label: c.handoffRedacted,
        target_actor_id: "sample-builder",
      },
      {
        actor_id: "sample-builder",
        avatar_key: "figure:band_04:698470",
        display_name: c.builderName,
        event_kind: "done",
        id: "sample-9",
        label: c.doneLabel,
        occurred_at: "2026-12-06T06:08:00Z",
        redacted_label: c.doneRedacted,
      },
    ],
    redacted: true,
    summary: {
      active_duration_sec: 7 * 3_600 + 30 * 60,
      completed_work_items: 4,
      local_savings_usd: 1.85,
      look_around_sweeps: 3,
      merged_prs: 2,
      quota_waits: 1,
    },
    window_end: "2026-12-06T06:30:00Z",
    window_start: "2026-12-05T23:00:00Z",
  };
}

export interface DeskAnchor {
  readonly actorId: string;
  readonly color: string;
  readonly depthScale: number;
  readonly displayName: string;
  readonly figure: string;
  readonly motion: AgentAvatarMotion;
  readonly phaseOffset: number;
  readonly x: number;
  readonly y: number;
}

export interface RenderTimelapseFrameOptions {
  readonly anchors?: readonly DeskAnchor[];
  readonly aspectRatio: TimelapseAspectRatio;
  readonly avatarImages?: ReadonlyMap<string, HTMLImageElement | null>;
  readonly backdropCanvas?: HTMLCanvasElement | null;
  readonly data: LiveStudioTimelapseResponse;
  readonly height: number;
  readonly labels: TimelapseCanvasLabels;
  readonly palette: TimelapseThemePalette;
  /** Normalized timeline progress in `[0, 1]` across the 10-second film. */
  readonly progress: number;
  readonly redact: boolean;
  readonly width: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function easeOutCubic(t: number): number {
  const u = 1 - clamp01(t);
  return 1 - u * u * u;
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/u, "");
  if (clean.length !== 6) return [18, 23, 38];
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function lerpHex(a: string, b: string, t: number): string {
  const k = clamp01(t);
  const [r1, g1, b1] = parseHexRgb(a);
  const [r2, g2, b2] = parseHexRgb(b);
  const r = Math.round(lerp(r1, r2, k));
  const g = Math.round(lerp(g1, g2, k));
  const bl = Math.round(lerp(b1, b2, k));
  return `rgb(${r}, ${g}, ${bl})`;
}

/** Measures canvas text width safely across browsers and jsdom mocks. */
export function measureCanvasTextWidth(
  ctx: CanvasRenderingContext2D,
  text: string,
  fontPx: number,
): number {
  if (typeof ctx.measureText === "function") {
    const measured = ctx.measureText(text)?.width;
    if (
      typeof measured === "number" &&
      Number.isFinite(measured) &&
      measured > 0
    ) {
      return measured;
    }
  }
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef);
    width += isWide ? fontPx * 0.96 : fontPx * 0.56;
  }
  return width;
}

/** Truncates text to fit strictly inside `maxWidth` pixels with a single `…`. */
export function truncateTextToWidth(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  fontPx: number,
): string {
  const clean = text.trim();
  if (!clean) return "";
  if (measureCanvasTextWidth(ctx, clean, fontPx) <= maxWidth) return clean;
  const chars = Array.from(clean);
  const ellipsis = "…";
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${chars.slice(0, mid).join("").trimEnd()}${ellipsis}`;
    if (measureCanvasTextWidth(ctx, candidate, fontPx) <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low <= 0
    ? ellipsis
    : `${chars.slice(0, low).join("").trimEnd()}${ellipsis}`;
}

/** Wraps CJK or Latin text into at most `maxLines`, guaranteed <= `maxWidth`. */
export function wrapTextToLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
  fontPx: number,
): string[] {
  const clean = text.trim().replace(/\s+/gu, " ");
  if (!clean || maxLines <= 0) return [];
  if (maxLines === 1) {
    return [truncateTextToWidth(ctx, clean, maxWidth, fontPx)];
  }
  if (measureCanvasTextWidth(ctx, clean, fontPx) <= maxWidth) {
    return [clean];
  }

  const chars = Array.from(clean);
  const lines: string[] = [];
  let start = 0;

  while (start < chars.length && lines.length < maxLines) {
    const remaining = chars.slice(start).join("").trimStart();
    if (!remaining) break;
    if (lines.length === maxLines - 1) {
      lines.push(truncateTextToWidth(ctx, remaining, maxWidth, fontPx));
      break;
    }
    const remChars = Array.from(remaining);
    let fit = 1;
    let lastSpace = -1;
    while (fit <= remChars.length) {
      const slice = remChars.slice(0, fit).join("");
      if (measureCanvasTextWidth(ctx, slice, fontPx) > maxWidth) {
        fit = Math.max(1, fit - 1);
        break;
      }
      if (remChars[fit - 1] === " ") lastSpace = fit - 1;
      fit += 1;
    }
    if (fit > remChars.length) {
      lines.push(remaining);
      break;
    }
    const breakAt =
      lastSpace > 0 && lastSpace >= Math.floor(fit * 0.45) ? lastSpace : fit;
    lines.push(remChars.slice(0, breakAt).join("").trimEnd());
    const leadingSkipped = chars.length - start - remChars.length;
    start += leadingSkipped + breakAt;
    while (start < chars.length && chars[start] === " ") start += 1;
  }

  return lines;
}

/** Packs metric items separated by ` · ` across up to `maxLines` without overflow. */
export function wrapMetricItemsToLines(
  ctx: CanvasRenderingContext2D,
  metrics: readonly TimelapseMetricItem[],
  maxWidth: number,
  maxLines: number,
  fontPx: number,
): string[] {
  if (metrics.length === 0 || maxLines <= 0) return [];
  const sep = " · ";
  const joined = metrics.map((item) => item.text).join(sep);
  if (measureCanvasTextWidth(ctx, joined, fontPx) <= maxWidth) {
    return [joined];
  }
  if (maxLines === 1) {
    return [truncateTextToWidth(ctx, joined, maxWidth, fontPx)];
  }

  const lines: string[] = [];
  let current = "";
  for (let i = 0; i < metrics.length; i += 1) {
    const piece = metrics[i]!.text;
    const candidate = current ? `${current}${sep}${piece}` : piece;
    if (measureCanvasTextWidth(ctx, candidate, fontPx) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (lines.length < maxLines - 1) {
      if (current) {
        lines.push(current);
        current = "";
        if (measureCanvasTextWidth(ctx, piece, fontPx) <= maxWidth) {
          current = piece;
        } else if (lines.length < maxLines - 1) {
          lines.push(truncateTextToWidth(ctx, piece, maxWidth, fontPx));
        } else {
          const rest = metrics
            .slice(i)
            .map((item) => item.text)
            .filter(Boolean)
            .join(sep);
          lines.push(truncateTextToWidth(ctx, rest, maxWidth, fontPx));
          break;
        }
      } else {
        lines.push(truncateTextToWidth(ctx, piece, maxWidth, fontPx));
        current = "";
      }
    } else {
      const rest = [current, ...metrics.slice(i).map((item) => item.text)]
        .filter(Boolean)
        .join(sep);
      lines.push(truncateTextToWidth(ctx, rest, maxWidth, fontPx));
      current = "";
      break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(truncateTextToWidth(ctx, current, maxWidth, fontPx));
  }
  return lines;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * Counts total unique actors in the timelapse so callers can show an overflow
 * `+N` badge when more than 6 Agents were active overnight.
 */
export function countTimelapseOverflowActors(
  events: readonly LiveStudioTimelapseEvent[],
): number {
  const seen = new Set<string>();
  for (const event of events) {
    if (event.actor_id) seen.add(event.actor_id);
    if (event.target_actor_id) seen.add(event.target_actor_id);
  }
  return Math.max(0, seen.size - MAX_SEATED_DESKS);
}

/**
 * Two-pass desk anchor discovery + adaptive 1-3 Compact Loft / 4-6 Open Studio
 * 2.5D coordinates (preserving true display names & real animal figures even
 * when an Agent appears first as a handoff target).
 */
export function collectDeskAnchors(
  events: readonly LiveStudioTimelapseEvent[],
  width: number,
  height: number,
  aspectRatio: TimelapseAspectRatio,
): DeskAnchor[] {
  const counts = new Map<string, number>();
  const info = new Map<
    string,
    {
      readonly avatarKey?: string;
      readonly displayName: string;
      readonly firstIndex: number;
    }
  >();

  // Pass 1: register primary event.actor_id entries first with true display_name & avatar_key
  events.forEach((event, idx) => {
    if (!event.actor_id) return;
    counts.set(event.actor_id, (counts.get(event.actor_id) ?? 0) + 1);
    if (!info.has(event.actor_id)) {
      info.set(event.actor_id, {
        avatarKey: event.avatar_key,
        displayName: event.display_name,
        firstIndex: idx,
      });
    }
  });

  // Pass 2: include target_actor_id-only actors cleanly without clobbering Pass 1 entries
  events.forEach((event, idx) => {
    const targetId = event.target_actor_id;
    if (!targetId) return;
    counts.set(targetId, (counts.get(targetId) ?? 0) + 1);
    if (!info.has(targetId)) {
      info.set(targetId, {
        displayName: targetId.slice(0, 12),
        firstIndex: events.length + idx,
      });
    }
  });

  const orderedIds = [...info.keys()];
  if (orderedIds.length > MAX_SEATED_DESKS) {
    orderedIds.sort((a, b) => {
      const ca = counts.get(a) ?? 0;
      const cb = counts.get(b) ?? 0;
      if (ca !== cb) return cb - ca;
      return info.get(a)!.firstIndex - info.get(b)!.firstIndex;
    });
  }

  const seatedIds = orderedIds.slice(0, MAX_SEATED_DESKS);
  const total = seatedIds.length;
  const isPortrait = aspectRatio === "9:16";

  // Normalized 2.5D stage band inside the canvas (below window header, above bottom caption)
  const stageTop = height * (isPortrait ? 0.28 : 0.34);
  const stageBottom = height * (isPortrait ? 0.77 : 0.76);
  const stageHeight = stageBottom - stageTop;

  const coords: {
    readonly depthScale: number;
    readonly x: number;
    readonly y: number;
  }[] = [];

  if (isPortrait) {
    const cols = total <= 1 ? 1 : 2;
    const rows = Math.max(1, Math.ceil(total / cols));
    for (let i = 0; i < total; i += 1) {
      const row = Math.floor(i / cols);
      const rowItems = Math.min(cols, total - row * cols);
      const col = i % cols;
      const xFrac = rowItems === 1 ? 0.5 : col === 0 ? 0.28 : 0.72;
      const yFrac = rows === 1 ? 0.5 : (row + 0.5) / rows;
      coords.push({
        depthScale: 0.94 + yFrac * 0.12,
        x: width * xFrac,
        y: stageTop + stageHeight * yFrac,
      });
    }
  } else if (total <= 3) {
    // 1-3 bots: Compact Twin-Window Loft
    const xFracs =
      total === 1 ? [0.5] : total === 2 ? [0.33, 0.67] : [0.23, 0.5, 0.77];
    const yFracs = total === 3 ? [0.54, 0.62, 0.54] : [0.56, 0.56];
    for (let i = 0; i < total; i += 1) {
      coords.push({
        depthScale: total === 1 ? 1.12 : 1.04,
        x: width * xFracs[i]!,
        y: stageTop + stageHeight * yFracs[i]!,
      });
    }
  } else {
    // 4-6 bots: Open 6-Desk Miniature Studio (staggered 2 rows with central aisle)
    const backCount = total === 4 ? 2 : 3;
    const frontCount = total - backCount;
    const backFracs = backCount === 2 ? [0.32, 0.68] : [0.21, 0.5, 0.79];
    const frontFracs =
      frontCount === 1
        ? [0.5]
        : frontCount === 2
          ? [0.35, 0.65]
          : [0.24, 0.5, 0.76];
    for (let i = 0; i < backCount; i += 1) {
      coords.push({
        depthScale: 0.94,
        x: width * backFracs[i]!,
        y: stageTop + stageHeight * 0.24,
      });
    }
    for (let i = 0; i < frontCount; i += 1) {
      coords.push({
        depthScale: 1.04,
        x: width * frontFracs[i]!,
        y: stageTop + stageHeight * 0.78,
      });
    }
  }

  return seatedIds.map((actorId, index) => {
    const entry = info.get(actorId)!;
    const avatar = resolveSafeStudioAvatar({
      actorId,
      avatarKey: entry.avatarKey,
      displayName: entry.displayName,
    });
    const pt = coords[index] ?? {
      depthScale: 1,
      x: width * 0.5,
      y: height * 0.55,
    };
    return {
      actorId,
      color: avatar.color,
      depthScale: pt.depthScale,
      displayName: entry.displayName,
      figure: avatar.figure,
      motion: avatar.motion,
      phaseOffset: (hashActorSeed(actorId) % 628) / 100,
      x: pt.x,
      y: pt.y,
    };
  });
}

function formatSimulatedClock(progress: number): string {
  // Lock Act 1 opening at 23:00 (p <= 0.10) and Act 3 dawn finale at 06:30 (p >= 0.90).
  const clamped = clamp01(progress);
  const clockT =
    clamped <= 0.1 ? 0 : clamped >= 0.9 ? 1 : (clamped - 0.1) / 0.8;
  const totalMinutes = (23 * 60 + Math.round(clockT * 450)) % (24 * 60);
  const hh = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
  const mm = String(totalMinutes % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function stateAccentColor(
  kind: LiveStudioTimelapseEventKind,
  palette: TimelapseThemePalette,
): string {
  switch (kind) {
    case "working":
    case "look_around":
    case "handoff":
    case "compacting":
      return palette.info;
    case "needs_you":
    case "waiting_quota":
      return palette.warning;
    case "error":
      return palette.danger;
    case "done":
      return palette.success;
  }
}

/**
 * Draws static 2.5D architectural backdrop (timber walls, warm wood perspective
 * floor planks, aisle rug, bookshelf, potted plant) for offscreen caching.
 */
function paintStaticStudioArchitecture(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  palette: TimelapseThemePalette,
  layoutVariant: StudioLayoutVariant,
) {
  const wallH = Math.round(height * (height > width ? 0.22 : 0.3));
  const scale = Math.min(width, height) / 540;

  // Timber back wall
  ctx.fillStyle = CINEMA_PALETTE.wallUpper;
  ctx.fillRect(0, 0, width, wallH);
  ctx.fillStyle = CINEMA_PALETTE.wallTrim;
  ctx.fillRect(
    0,
    wallH - Math.max(3, Math.round(5 * scale)),
    width,
    Math.max(3, Math.round(5 * scale)),
  );

  // Warm wood floor
  ctx.fillStyle = palette.woodFloor;
  ctx.fillRect(0, wallH, width, height - wallH);

  // Horizontal perspective plank rows
  ctx.strokeStyle = palette.woodFloorSeam;
  ctx.lineWidth = Math.max(1, scale);
  const rows = 7;
  for (let i = 1; i <= rows; i += 1) {
    const t = Math.pow(i / rows, 1.28);
    const y = wallH + (height - wallH) * t;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Perspective vanishing lines on wood planks
  ctx.save();
  ctx.globalAlpha = 0.28;
  for (let i = -3; i <= 3; i += 1) {
    const topX = width * 0.5 + i * width * 0.14;
    const botX = width * 0.5 + i * width * 0.24;
    ctx.beginPath();
    ctx.moveTo(topX, wallH);
    ctx.lineTo(botX, height);
    ctx.stroke();
  }
  ctx.restore();

  // Warm woven central aisle rug (vacuum & patrol lane)
  const rugW = width * 0.72;
  const rugH = Math.round((height > width ? 42 : 44) * scale);
  const rugX = (width - rugW) * 0.5;
  const rugY =
    layoutVariant === "compact-loft"
      ? height * 0.67
      : height * (height > width ? 0.51 : 0.515);
  drawRoundedRect(ctx, rugX, rugY, rugW, rugH, Math.round(12 * scale));
  ctx.fillStyle = CINEMA_PALETTE.aisleRug;
  ctx.fill();
  ctx.strokeStyle = CINEMA_PALETTE.aisleRugBorder;
  ctx.lineWidth = Math.max(1, 1.3 * scale);
  ctx.stroke();

  // Miniature bookshelf on left wall (landscape)
  if (width >= height) {
    const bx = Math.round(24 * scale);
    const by = Math.round(wallH * 0.36);
    const bw = Math.round(64 * scale);
    const bh = Math.round(wallH * 0.62);
    drawRoundedRect(ctx, bx, by, bw, bh, Math.round(4 * scale));
    ctx.fillStyle = CINEMA_PALETTE.bookshelfWood;
    ctx.fill();
    const spines = [
      CINEMA_PALETTE.stateWorking,
      CINEMA_PALETTE.stateNeedsYou,
      CINEMA_PALETTE.stateDone,
      CINEMA_PALETTE.stateError,
      CINEMA_PALETTE.protocolCopper,
    ];
    spines.forEach((color, idx) => {
      ctx.fillStyle = color;
      ctx.fillRect(
        bx + Math.round((8 + idx * 10) * scale),
        by + Math.round(10 * scale),
        Math.round(7 * scale),
        Math.round(16 * scale),
      );
    });

    // Miniature potted plant on right wall
    const px = width - Math.round(62 * scale);
    const py = wallH - Math.round(28 * scale);
    drawRoundedRect(
      ctx,
      px,
      py,
      Math.round(28 * scale),
      Math.round(24 * scale),
      Math.round(4 * scale),
    );
    ctx.fillStyle = CINEMA_PALETTE.plantPot;
    ctx.fill();
    ctx.fillStyle = CINEMA_PALETTE.plantLeaf;
    ctx.beginPath();
    ctx.ellipse(
      px + Math.round(14 * scale),
      py - Math.round(10 * scale),
      Math.round(16 * scale),
      Math.round(12 * scale),
      0,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
}

/**
 * Creates a cached offscreen canvas holding the static 2.5D warm timber studio
 * architecture so `renderTimelapseFrame` stays well under `< 33 ms/frame`.
 */
export function createTimelapseBackdropCanvas(
  width: number,
  height: number,
  palette: TimelapseThemePalette,
  layoutVariant: StudioLayoutVariant = "open-studio",
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const offscreen = document.createElement("canvas");
  offscreen.width = width;
  offscreen.height = height;
  const offCtx = offscreen.getContext("2d");
  if (!offCtx) return null;
  paintStaticStudioArchitecture(offCtx, width, height, palette, layoutVariant);
  return offscreen;
}

function safeLinearGradient(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stops: readonly (readonly [number, string])[],
  fallback: string,
): CanvasGradient | string {
  if (typeof ctx.createLinearGradient !== "function") return fallback;
  const grad = ctx.createLinearGradient(x0, y0, x1, y1);
  for (const [offset, color] of stops) {
    grad.addColorStop(offset, color);
  }
  return grad;
}

function safeRadialGradient(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  r0: number,
  x1: number,
  y1: number,
  r1: number,
  stops: readonly (readonly [number, string])[],
  fallback: string,
): CanvasGradient | string {
  if (typeof ctx.createRadialGradient !== "function") return fallback;
  const grad = ctx.createRadialGradient(x0, y0, r0, x1, y1, r1);
  for (const [offset, color] of stops) {
    grad.addColorStop(offset, color);
  }
  return grad;
}

/** Draws dynamic panoramic window sky (`23:00` starry night -> `05:30` pre-dawn -> `06:30` golden sunrise). */
function drawPanoramicWindows(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  p: number,
  palette: TimelapseThemePalette,
  layoutVariant: StudioLayoutVariant,
) {
  const isPortrait = height > width;
  const wallH = Math.round(height * (isPortrait ? 0.22 : 0.3));
  const scale = Math.min(width, height) / 540;
  const winY = Math.round(wallH * 0.24);
  const winH = Math.round(wallH * 0.62);

  // Interpolate sky colors smoothly across the 3 acts
  let skyTop: string;
  let skyMid: string;
  let skyHor: string;
  if (p < 0.55) {
    const t = clamp01(p / 0.55);
    skyTop = lerpHex(palette.nightSkyTop, palette.preDawnTop, t);
    skyMid = lerpHex(palette.nightSkyMid, palette.preDawnMid, t);
    skyHor = lerpHex(palette.nightSkyHorizon, palette.preDawnHorizon, t);
  } else {
    const t = clamp01((p - 0.55) / 0.35);
    skyTop = lerpHex(palette.preDawnTop, palette.dawnSkyTop, t);
    skyMid = lerpHex(palette.preDawnMid, palette.dawnSkyMid, t);
    skyHor = lerpHex(palette.preDawnHorizon, palette.dawnSkyHorizon, t);
  }

  const skyGrad = safeLinearGradient(
    ctx,
    0,
    winY,
    0,
    winY + winH,
    [
      [0, skyTop],
      [0.62, skyMid],
      [1, skyHor],
    ],
    skyMid,
  );

  const windows =
    layoutVariant === "compact-loft" && !isPortrait
      ? [
          { w: width * 0.28, x: width * 0.16 },
          { w: width * 0.28, x: width * 0.56 },
        ]
      : [
          {
            w: width * (isPortrait ? 0.78 : 0.68),
            x: width * (isPortrait ? 0.11 : 0.16),
          },
        ];

  const starAlpha = clamp01(1 - (p - 0.35) / 0.4);

  for (let winIdx = 0; winIdx < windows.length; winIdx += 1) {
    const win = windows[winIdx]!;
    drawRoundedRect(ctx, win.x, winY, win.w, winH, Math.round(6 * scale));
    ctx.fillStyle = skyGrad;
    ctx.fill();

    // Twinkling stars & single crescent moon (only in the first window for compact-loft)
    if (starAlpha > 0.04) {
      ctx.save();
      if (winIdx === 0) {
        ctx.globalAlpha = starAlpha * 0.9;
        ctx.fillStyle = CINEMA_PALETTE.textPrimary;
        const moonX = win.x + win.w * 0.18;
        const moonY = winY + winH * 0.32;
        const moonR = Math.max(4, 7 * scale);
        ctx.beginPath();
        ctx.arc(moonX, moonY, moonR, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = skyTop;
        ctx.beginPath();
        ctx.arc(
          moonX + moonR * 0.42,
          moonY - moonR * 0.22,
          moonR * 0.88,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }

      const starSeeds = [0.34, 0.47, 0.61, 0.74, 0.86];
      starSeeds.forEach((sx, idx) => {
        const twinkle = 0.5 + 0.5 * Math.sin(p * 18 + idx * 1.9);
        ctx.globalAlpha = starAlpha * (0.35 + twinkle * 0.6);
        ctx.fillStyle = palette.dawnMote;
        ctx.beginPath();
        ctx.arc(
          win.x + win.w * sx,
          winY + winH * (0.2 + ((idx * 17) % 45) / 100),
          Math.max(1, (idx % 2 === 0 ? 1.8 : 1.2) * scale),
          0,
          Math.PI * 2,
        );
        ctx.fill();
      });
      ctx.restore();
    }

    // Window mullions & warm timber frame
    ctx.strokeStyle = CINEMA_PALETTE.windowFrame;
    ctx.lineWidth = Math.max(2, 4 * scale);
    drawRoundedRect(ctx, win.x, winY, win.w, winH, Math.round(6 * scale));
    ctx.stroke();

    ctx.lineWidth = Math.max(1.5, 2.5 * scale);
    const cols = windows.length === 1 ? 3 : 2;
    for (let c = 1; c < cols; c += 1) {
      const mx = win.x + (win.w * c) / cols;
      ctx.beginPath();
      ctx.moveTo(mx, winY);
      ctx.lineTo(mx, winY + winH);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(win.x, winY + winH * 0.55);
    ctx.lineTo(win.x + win.w, winY + winH * 0.55);
    ctx.stroke();
  }
}

/** Draws a 3D warm-wood desk + glowing mini monitor + warm desk lamp pool. */
function drawDeskWorkstation(
  ctx: CanvasRenderingContext2D,
  anchor: DeskAnchor,
  state: LiveStudioTimelapseEventKind | "idle",
  lampPower: number,
  isSpotlight: boolean,
  timeSec: number,
  scale: number,
  palette: TimelapseThemePalette,
) {
  const s = scale * anchor.depthScale;
  const deskW = Math.round(142 * s);
  const deskH = Math.round(36 * s);
  const left = anchor.x - deskW * 0.5;
  const top = anchor.y + Math.round(14 * s);

  // Warm ambient desk lamp pool (stronger for spotlighted hero desk)
  if (lampPower > 0.04) {
    const poolR = deskW * (isSpotlight ? 0.92 : 0.62);
    const grad = safeRadialGradient(
      ctx,
      anchor.x,
      anchor.y + Math.round(10 * s),
      Math.round(6 * s),
      anchor.x,
      anchor.y + Math.round(16 * s),
      poolR,
      [
        [0, `rgba(245, 184, 76, ${(isSpotlight ? 0.34 : 0.2) * lampPower})`],
        [1, "rgba(245, 184, 76, 0)"],
      ],
      `rgba(245, 184, 76, ${(isSpotlight ? 0.18 : 0.1) * lampPower})`,
    );
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(
      anchor.x,
      anchor.y + Math.round(18 * s),
      poolR,
      poolR * 0.58,
      0,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }

  // Soft floor shadow under desk
  ctx.fillStyle = palette.floorShadow;
  ctx.beginPath();
  ctx.ellipse(
    anchor.x,
    top + deskH + Math.round(12 * s),
    deskW * 0.53,
    Math.round(9 * s),
    0,
    0,
    Math.PI * 2,
  );
  ctx.fill();

  // Legs
  ctx.fillStyle = CINEMA_PALETTE.deskLeg;
  ctx.fillRect(
    left + Math.round(10 * s),
    top + deskH - Math.round(3 * s),
    Math.round(6 * s),
    Math.round(16 * s),
  );
  ctx.fillRect(
    left + deskW - Math.round(16 * s),
    top + deskH - Math.round(3 * s),
    Math.round(6 * s),
    Math.round(16 * s),
  );

  // Trapezoidal 2.5D tabletop
  ctx.beginPath();
  ctx.moveTo(left + Math.round(10 * s), top);
  ctx.lineTo(left + deskW - Math.round(10 * s), top);
  ctx.lineTo(left + deskW, top + Math.round(deskH * 0.72));
  ctx.lineTo(left, top + Math.round(deskH * 0.72));
  ctx.closePath();
  ctx.fillStyle = palette.deskSurface;
  ctx.fill();
  ctx.strokeStyle = palette.deskBevel;
  ctx.lineWidth = Math.max(1, 1.4 * s);
  ctx.stroke();

  // Front walnut extrusion
  ctx.fillStyle = palette.deskExtrusion;
  ctx.fillRect(
    left,
    top + Math.round(deskH * 0.7),
    deskW,
    Math.round(deskH * 0.34),
  );

  // Mini monitor on left side of desk with live code shimmer when working
  const monW = Math.round(28 * s);
  const monH = Math.round(20 * s);
  const monX = left + Math.round(12 * s);
  const monY = top - Math.round(14 * s);
  drawRoundedRect(ctx, monX, monY, monW, monH, Math.round(3 * s));
  ctx.fillStyle = CINEMA_PALETTE.monitorBody;
  ctx.fill();
  ctx.strokeStyle = CINEMA_PALETTE.monitorBezel;
  ctx.lineWidth = Math.max(1, 1.2 * s);
  ctx.stroke();

  const screenColor =
    state === "idle"
      ? CINEMA_PALETTE.stateIdle
      : stateAccentColor(state, palette);
  ctx.save();
  ctx.globalAlpha = state === "idle" ? 0.25 : 0.85;
  ctx.fillStyle = screenColor;
  ctx.fillRect(
    monX + Math.round(3 * s),
    monY + Math.round(3 * s),
    monW - Math.round(6 * s),
    monH - Math.round(6 * s),
  );
  if (state === "working") {
    ctx.fillStyle = CINEMA_PALETTE.textPrimary;
    for (let line = 0; line < 3; line += 1) {
      const shimmer =
        0.45 +
        0.5 *
          Math.abs(Math.sin(timeSec * 4.5 + line * 1.4 + anchor.phaseOffset));
      ctx.fillRect(
        monX + Math.round(5 * s),
        monY + Math.round((5 + line * 4) * s),
        Math.round((monW - 10 * s) * shimmer),
        Math.max(1.2, 2 * s),
      );
    }
  }
  ctx.restore();

  // Brass desk lamp on right side of desk
  const lampX = left + deskW - Math.round(18 * s);
  ctx.strokeStyle = palette.deskBevel;
  ctx.lineWidth = Math.max(1.2, 1.8 * s);
  ctx.beginPath();
  ctx.moveTo(lampX, top + Math.round(4 * s));
  ctx.lineTo(lampX - Math.round(5 * s), top - Math.round(14 * s));
  ctx.stroke();
  ctx.fillStyle =
    lampPower > 0.25 ? CINEMA_PALETTE.lampWarm : palette.deskBevel;
  ctx.beginPath();
  ctx.ellipse(
    lampX - Math.round(6 * s),
    top - Math.round(14 * s),
    Math.round(6 * s),
    Math.round(3.5 * s),
    0,
    0,
    Math.PI * 2,
  );
  ctx.fill();

  // Error monitor smoke puffs rising visibly above monitor
  if (state === "error") {
    ctx.save();
    for (let puff = 0; puff < 3; puff += 1) {
      const phase =
        (((timeSec * 0.9 + puff * 0.33 + anchor.phaseOffset) % 1) + 1) % 1;
      const px =
        monX + monW * 0.5 + Math.sin(phase * Math.PI * 2 + puff) * 5 * s;
      const py = monY - Math.round((4 + phase * 22) * s);
      const pr = Math.round((4 + phase * 5.5) * s);
      ctx.globalAlpha = (1 - phase) * 0.72;
      ctx.fillStyle =
        puff === 0 ? CINEMA_PALETTE.smokeDark : CINEMA_PALETTE.smokeLight;
      ctx.beginPath();
      ctx.arc(px, py, pr, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}

/**
 * Draws a three-layer `/agent-avatars/*.webp` circular standee (soft contact
 * shadow + character-color radial glow & porcelain pedestal + circular-clipped
 * WebP portrait) plus unobstructed overhead comedy props.
 */
function drawCharacterStandee(
  ctx: CanvasRenderingContext2D,
  anchor: DeskAnchor,
  state: LiveStudioTimelapseEventKind | "idle",
  isSpotlight: boolean,
  timeSec: number,
  scale: number,
  palette: TimelapseThemePalette,
  avatarImages?: ReadonlyMap<string, HTMLImageElement | null>,
) {
  const s = scale * anchor.depthScale;
  const isPatrol = state === "look_around";
  const motionIntensity = state === "idle" ? 0.35 : isSpotlight ? 1.15 : 0.78;
  const kin = computeAvatarMotionTransform(
    anchor.motion,
    timeSec,
    anchor.phaseOffset,
    motionIntensity,
  );

  // Patrol Agents step gently forward along the aisle
  const patrolDx = isPatrol
    ? Math.sin(timeSec * 1.9 + anchor.phaseOffset) * 20 * s
    : 0;
  const patrolDy = isPatrol ? 10 * s : 0;
  const liftY = state === "needs_you" ? -4 * s : 0;

  const cx = anchor.x + kin.dx * s + patrolDx;
  const cy = anchor.y - Math.round(14 * s) + kin.dy * s + patrolDy + liftY;
  const radius = Math.round((isSpotlight ? 27 : 24) * s);

  ctx.save();

  // Layer 1: soft elliptical contact shadow on chair/desk plane
  ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
  ctx.beginPath();
  ctx.ellipse(
    cx,
    cy + radius + Math.round(3 * s),
    radius * 0.86,
    Math.round(6 * s),
    0,
    0,
    Math.PI * 2,
  );
  ctx.fill();

  // Layer 2: character-color soft radial glow + circular porcelain pedestal ring
  const glowColor = brightenCinemaAccent(anchor.color);
  const glowGrad = safeRadialGradient(
    ctx,
    cx,
    cy,
    radius * 0.65,
    cx,
    cy,
    radius * 1.6,
    [
      [0, `${glowColor}66`],
      [1, "rgba(0, 0, 0, 0)"],
    ],
    `${glowColor}33`,
  );
  ctx.fillStyle = glowGrad;
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 1.6, 0, Math.PI * 2);
  ctx.fill();

  const canTransform =
    typeof ctx.translate === "function" &&
    typeof ctx.rotate === "function" &&
    typeof ctx.scale === "function";
  if (canTransform) {
    ctx.translate(cx, cy);
    ctx.rotate(kin.rotationRad);
    ctx.scale(kin.scaleX, kin.scaleY);
  }
  const ox = canTransform ? 0 : cx;
  const oy = canTransform ? 0 : cy;

  // Pedestal backing & circular clip
  ctx.beginPath();
  ctx.arc(ox, oy, radius, 0, Math.PI * 2);
  ctx.fillStyle = anchor.color;
  ctx.fill();

  // Layer 3: Real preloaded `/agent-avatars/<figure>.webp` circular portrait
  const img =
    avatarImages?.get(anchor.figure) ?? getCachedAvatarImage(anchor.figure);
  if (
    img &&
    typeof ctx.clip === "function" &&
    typeof ctx.drawImage === "function"
  ) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(ox, oy, radius - Math.max(1.5, 2 * s), 0, Math.PI * 2);
    ctx.clip();
    const d = (radius - Math.max(1.5, 2 * s)) * 2;
    ctx.drawImage(img, ox - d / 2, oy - d / 2, d, d);
    ctx.restore();
  } else {
    // Stylized minimal animal silhouette fallback ONLY when jsdom cannot load images
    ctx.fillStyle = "rgba(255, 255, 255, 0.2)";
    ctx.beginPath();
    ctx.arc(ox, oy + Math.round(4 * s), radius * 0.56, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = palette.avatarInitialForeground;
    ctx.font = `700 ${Math.round(15 * s)}px ${palette.fontSans}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(anchor.displayName.slice(0, 1).toUpperCase(), ox, oy + 1);
  }

  // Warm porcelain rim highlight (amber ring if spotlighted)
  ctx.beginPath();
  ctx.arc(ox, oy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = isSpotlight
    ? CINEMA_PALETTE.stateNeedsYou
    : state === "idle"
      ? "rgba(248, 245, 238, 0.28)"
      : stateAccentColor(state, palette);
  ctx.lineWidth = Math.max(1.8, (isSpotlight ? 3 : 2.2) * s);
  ctx.stroke();

  ctx.restore();

  // Overhead / top-right comedy props (strictly above portrait, NEVER covering eyes)
  if (isPatrol) {
    // Magnifying glass + scanning ring at top-right
    const mx = cx + radius * 0.85;
    const my = cy - radius * 0.72;
    ctx.save();
    ctx.strokeStyle = CINEMA_PALETTE.stateWorking;
    ctx.lineWidth = Math.max(1.8, 2.2 * s);
    ctx.beginPath();
    ctx.arc(mx, my, Math.round(7 * s), 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(mx + Math.round(5 * s), my + Math.round(5 * s));
    ctx.lineTo(mx + Math.round(10 * s), my + Math.round(10 * s));
    ctx.stroke();
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    ctx.arc(
      mx,
      my,
      Math.round((11 + Math.sin(timeSec * 5) * 2.5) * s),
      0,
      Math.PI * 2,
    );
    ctx.stroke();
    ctx.restore();
  }

  if (state === "needs_you") {
    // Raised warm amber placard above head
    const pw = Math.round(28 * s);
    const ph = Math.round(16 * s);
    const px = cx - pw * 0.5;
    const py = cy - radius - ph - Math.round(6 * s);
    drawRoundedRect(ctx, px, py, pw, ph, Math.round(5 * s));
    ctx.fillStyle = "#2B2112";
    ctx.fill();
    ctx.strokeStyle = CINEMA_PALETTE.stateNeedsYou;
    ctx.lineWidth = Math.max(1.4, 1.8 * s);
    ctx.stroke();
    ctx.fillStyle = CINEMA_PALETTE.stateNeedsYou;
    ctx.font = `700 ${Math.round(11 * s)}px ${palette.fontSans}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("?", cx, py + ph * 0.5 + 0.5);
  }

  if (state === "done") {
    // Restrained gravity confetti burst above head
    const colors = [
      CINEMA_PALETTE.stateDone,
      CINEMA_PALETTE.stateNeedsYou,
      CINEMA_PALETTE.stateWorking,
      CINEMA_PALETTE.stateError,
      CINEMA_PALETTE.textPrimary,
    ];
    ctx.save();
    colors.forEach((col, idx) => {
      const ang = -Math.PI * 0.85 + idx * 0.42;
      const dist = (14 + ((timeSec * 16 + idx * 5) % 14)) * s;
      const dx = Math.cos(ang) * dist;
      const dy = Math.sin(ang) * dist - radius * 0.8;
      ctx.fillStyle = col;
      ctx.fillRect(
        cx + dx,
        cy + dy,
        Math.max(2.5, 4 * s),
        Math.max(2.5, 4 * s),
      );
    });
    ctx.restore();
  }

  // Compact dark frosted nameplate tucked below desk apron
  const plateW = Math.round(126 * s);
  const plateH = Math.round(21 * s);
  const plateX = anchor.x - plateW * 0.5;
  const plateY = anchor.y + Math.round(27 * s);
  drawRoundedRect(ctx, plateX, plateY, plateW, plateH, Math.round(7 * s));
  ctx.fillStyle = palette.cardBgAlpha;
  ctx.fill();
  ctx.strokeStyle = isSpotlight ? CINEMA_PALETTE.stateNeedsYou : palette.border;
  ctx.lineWidth = Math.max(1, 1.1 * s);
  ctx.stroke();

  const nameFontPx = Math.max(9, Math.round(11 * s));
  ctx.font = `600 ${nameFontPx}px ${palette.fontSans}`;
  ctx.fillStyle = palette.ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(
    truncateTextToWidth(
      ctx,
      anchor.displayName,
      plateW - Math.round(12 * s),
      nameFontPx,
    ),
    anchor.x,
    plateY + plateH * 0.5,
  );
}

/**
 * Renders one deterministic frame of the 10-second Three-Act 2.5D Cinematic
 * Overnight Timelapse (`Act 1: 0.00-0.20`, `Act 2: 0.20-0.72`, `Act 3: 0.72-1.00`).
 */
export function renderTimelapseFrame(
  ctx: CanvasRenderingContext2D,
  options: RenderTimelapseFrameOptions,
): void {
  const {
    aspectRatio,
    avatarImages,
    backdropCanvas,
    data,
    height,
    labels,
    palette,
    progress,
    redact,
    width,
  } = options;
  const p = clamp01(progress);
  const timeSec = p * (TIMELAPSE_DURATION_MS / 1_000);
  const isPortrait = aspectRatio === "9:16";
  const scale = Math.min(width, height) / 540;
  const pad = Math.round(20 * scale);

  const events = Array.isArray(data?.events) ? data.events : [];
  const anchors =
    options.anchors ?? collectDeskAnchors(events, width, height, aspectRatio);
  const layoutVariant: StudioLayoutVariant =
    anchors.length <= 3 ? "compact-loft" : "open-studio";

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // Subtle Act 1 camera push-in (0.96 -> 1.00 across 0.00-0.20)
  const pushIn = p < 0.2 ? lerp(0.96, 1, easeOutCubic(p / 0.2)) : 1;
  ctx.save();
  if (
    pushIn < 0.999 &&
    typeof ctx.translate === "function" &&
    typeof ctx.scale === "function"
  ) {
    ctx.translate(width * 0.5, height * 0.5);
    ctx.scale(pushIn, pushIn);
    ctx.translate(-width * 0.5, -height * 0.5);
  }

  // Layer 1: Cached 2.5D warm timber studio architecture
  if (
    backdropCanvas &&
    backdropCanvas.width === width &&
    backdropCanvas.height === height &&
    typeof ctx.drawImage === "function"
  ) {
    ctx.drawImage(backdropCanvas, 0, 0);
  } else {
    paintStaticStudioArchitecture(ctx, width, height, palette, layoutVariant);
  }

  // Layer 2: Dynamic panoramic windows (23:00 starry night -> 05:30 pre-dawn -> 06:30 golden sunrise)
  drawPanoramicWindows(ctx, width, height, p, palette, layoutVariant);

  // Reconstruct concurrent multi-desk persistent state tracks across all events
  const act2Span = 0.52; // 0.20 -> 0.72
  const activeEventIndex =
    events.length === 0
      ? -1
      : p < 0.2
        ? 0
        : p >= 0.72
          ? events.length - 1
          : Math.min(
              events.length - 1,
              Math.floor(((p - 0.2) / act2Span) * events.length),
            );
  const activeEvent =
    activeEventIndex >= 0 ? events[activeEventIndex] : undefined;

  const deskStates = new Map<string, LiveStudioTimelapseEventKind | "idle">();
  for (const anchor of anchors) {
    deskStates.set(anchor.actorId, p < 0.08 ? "idle" : "working");
  }
  if (events.length > 0 && activeEventIndex >= 0) {
    for (let i = 0; i <= activeEventIndex; i += 1) {
      const ev = events[i]!;
      deskStates.set(ev.actor_id, ev.event_kind);
      if (ev.event_kind === "handoff" && ev.target_actor_id) {
        deskStates.set(ev.target_actor_id, "working");
      }
    }
  }
  if (p >= 0.72) {
    // Act 3 dawn resolution: team settles into celebratory done state
    for (const anchor of anchors) {
      deskStates.set(anchor.actorId, "done");
    }
  }

  // Waiting-quota room night-light dip during quota events in Act 2
  const quotaActive =
    p >= 0.2 && p < 0.72 && activeEvent?.event_kind === "waiting_quota";

  // Layer 3: 3D Extruded Desks + Warm Lamp Pools (staggered lights-up in Act 1, cross-fade down in Act 3)
  const dawnStrength = p >= 0.72 ? easeOutCubic((p - 0.72) / 0.2) : 0;
  anchors.forEach((anchor, idx) => {
    const lightsUp = clamp01((p - idx * 0.025) / 0.12);
    const lampPower = lightsUp * (1 - dawnStrength * 0.65);
    const state = deskStates.get(anchor.actorId) ?? "idle";
    const isSpotlight =
      p >= 0.2 && p < 0.72 && activeEvent?.actor_id === anchor.actorId;
    drawDeskWorkstation(
      ctx,
      anchor,
      state,
      lampPower,
      isSpotlight,
      timeSec,
      scale,
      palette,
    );
  });

  // Floor robot vacuum gliding across wood aisle rug whenever any desk is compacting in Act 2
  const vacuumActive =
    p >= 0.2 && p < 0.74 && [...deskStates.values()].includes("compacting");
  if (vacuumActive) {
    const rugY =
      layoutVariant === "compact-loft" ? height * 0.695 : height * 0.545;
    const vx = width * (0.24 + 0.52 * (0.5 + 0.5 * Math.sin(timeSec * 1.4)));
    ctx.save();
    ctx.fillStyle = palette.floorShadow;
    ctx.beginPath();
    ctx.ellipse(vx, rugY + 6 * scale, 16 * scale, 5 * scale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#2B3142";
    ctx.strokeStyle = CINEMA_PALETTE.stateWorking;
    ctx.lineWidth = Math.max(1.2, 1.5 * scale);
    ctx.beginPath();
    ctx.ellipse(vx, rugY, 14 * scale, 7 * scale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = CINEMA_PALETTE.stateWorking;
    ctx.beginPath();
    ctx.arc(vx, rugY - 1 * scale, 2.5 * scale, 0, Math.PI * 2);
    ctx.fill();
    // Swept paper bits
    ctx.fillStyle = CINEMA_PALETTE.textPrimary;
    ctx.fillRect(vx + 18 * scale, rugY, 3 * scale, 2.5 * scale);
    ctx.fillStyle = CINEMA_PALETTE.stateNeedsYou;
    ctx.fillRect(vx + 24 * scale, rugY - 2 * scale, 2.5 * scale, 2 * scale);
    ctx.restore();
  }

  // Layer 4: Real 24-Avatar Three-Layer Character Standees
  anchors.forEach((anchor) => {
    const state = deskStates.get(anchor.actorId) ?? "idle";
    const isSpotlight =
      p >= 0.2 && p < 0.72 && activeEvent?.actor_id === anchor.actorId;
    drawCharacterStandee(
      ctx,
      anchor,
      state,
      isSpotlight,
      timeSec,
      scale,
      palette,
      avatarImages,
    );
  });

  // Layer 5: Luminous Handoff Lanes 2.0 (max <= 2 concurrent arcs in Act 2)
  if (p >= 0.2 && p < 0.78 && events.length > 0) {
    const anchorMap = new Map(anchors.map((a) => [a.actorId, a] as const));
    const handoffIndices: number[] = [];
    for (
      let i = Math.max(0, activeEventIndex - 1);
      i <= activeEventIndex;
      i += 1
    ) {
      if (events[i]?.event_kind === "handoff") {
        handoffIndices.push(i);
      }
    }

    handoffIndices.slice(-2).forEach((evIdx, slotIdx) => {
      const ev = events[evIdx]!;
      const from = anchorMap.get(ev.actor_id);
      const to = ev.target_actor_id
        ? anchorMap.get(ev.target_actor_id)
        : undefined;
      if (!from || !to || from.actorId === to.actorId) return;

      const geo = computeHandoffLaneGeometry(
        { x: from.x, y: from.y },
        { x: to.x, y: to.y },
        {
          aerialLift: Math.round(54 * scale),
          floorDropY: Math.round(44 * scale),
          lateralOffset: Math.round(24 * scale),
          parallelIndex: slotIdx,
        },
      );
      const fromGlow = brightenCinemaAccent(from.color);
      const toGlow = brightenCinemaAccent(to.color);

      // Warm wood floor shadow arc
      ctx.save();
      ctx.strokeStyle = palette.floorShadow;
      ctx.lineWidth = Math.max(2, 3.2 * scale);
      ctx.beginPath();
      ctx.moveTo(geo.floorStart.x, geo.floorStart.y);
      ctx.quadraticCurveTo(
        geo.floorControl.x,
        geo.floorControl.y,
        geo.floorEnd.x,
        geo.floorEnd.y,
      );
      ctx.stroke();

      // Dual-actor gradient luminous aerial arch
      const laneGrad = safeLinearGradient(
        ctx,
        geo.start.x,
        geo.start.y,
        geo.end.x,
        geo.end.y,
        [
          [0, fromGlow],
          [1, toGlow],
        ],
        toGlow,
      );

      ctx.globalAlpha = 0.34;
      ctx.strokeStyle = laneGrad;
      ctx.lineWidth = Math.max(4, 6.5 * scale);
      ctx.beginPath();
      ctx.moveTo(geo.start.x, geo.start.y);
      ctx.quadraticCurveTo(geo.control.x, geo.control.y, geo.end.x, geo.end.y);
      ctx.stroke();

      ctx.globalAlpha = 0.95;
      ctx.setLineDash([Math.round(7 * scale), Math.round(5 * scale)]);
      ctx.lineWidth = Math.max(1.8, 2.2 * scale);
      ctx.beginPath();
      ctx.moveTo(geo.start.x, geo.start.y);
      ctx.quadraticCurveTo(geo.control.x, geo.control.y, geo.end.x, geo.end.y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Origami paper plane gliding along tangent + stardust tail + floor shadow + landing ripple
      const span = act2Span / Math.max(1, events.length);
      const evStart = 0.2 + evIdx * span;
      const flightT = clamp01((p - evStart) / Math.max(0.05, span * 1.15));
      const planePt = evalQuadBezier(geo.start, geo.control, geo.end, flightT);
      const planeAngle = evalQuadBezierTangentRad(
        geo.start,
        geo.control,
        geo.end,
        flightT,
      );
      const floorPlane = evalQuadBezier(
        geo.floorStart,
        geo.floorControl,
        geo.floorEnd,
        flightT,
      );

      ctx.fillStyle = palette.floorShadow;
      ctx.beginPath();
      ctx.ellipse(
        floorPlane.x,
        floorPlane.y,
        6 * scale,
        2.6 * scale,
        0,
        0,
        Math.PI * 2,
      );
      ctx.fill();

      [0.04, 0.08, 0.12].forEach((lag, dIdx) => {
        if (flightT - lag < 0.02) return;
        const tail = evalQuadBezier(
          geo.start,
          geo.control,
          geo.end,
          flightT - lag,
        );
        ctx.globalAlpha = 0.7 - dIdx * 0.2;
        ctx.fillStyle = dIdx === 0 ? toGlow : fromGlow;
        ctx.beginPath();
        ctx.arc(
          tail.x,
          tail.y,
          Math.max(1.4, (2.8 - dIdx * 0.6) * scale),
          0,
          Math.PI * 2,
        );
        ctx.fill();
      });

      ctx.save();
      ctx.globalAlpha = 1;
      const r = Math.round(8.5 * scale);
      if (
        typeof ctx.translate === "function" &&
        typeof ctx.rotate === "function"
      ) {
        ctx.translate(planePt.x, planePt.y);
        ctx.rotate(planeAngle);
        ctx.fillStyle = CINEMA_PALETTE.textPrimary;
        ctx.strokeStyle = toGlow;
        ctx.lineWidth = Math.max(1, 1.2 * scale);
        ctx.beginPath();
        ctx.moveTo(r, 0);
        ctx.lineTo(-r * 0.7, -r * 0.58);
        ctx.lineTo(-r * 0.35, 0);
        ctx.lineTo(-r * 0.7, r * 0.58);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = CINEMA_PALETTE.textPrimary;
        ctx.beginPath();
        ctx.moveTo(planePt.x + r, planePt.y);
        ctx.lineTo(planePt.x - r * 0.7, planePt.y - r * 0.58);
        ctx.lineTo(planePt.x - r * 0.35, planePt.y);
        ctx.lineTo(planePt.x - r * 0.7, planePt.y + r * 0.58);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();

      // Concentric landing ripple at target desk near arrival
      if (flightT > 0.76) {
        const rip = (flightT - 0.76) / 0.24;
        ctx.globalAlpha = (1 - rip) * 0.85;
        ctx.strokeStyle = toGlow;
        ctx.lineWidth = Math.max(1.5, 2 * scale);
        ctx.beginPath();
        ctx.arc(geo.end.x, geo.end.y, (10 + rip * 26) * scale, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  // Quota cozy night-light veil
  if (quotaActive) {
    ctx.fillStyle = "rgba(14, 17, 28, 0.34)";
    ctx.fillRect(0, 0, width, height);
  }

  // Layer 6: Act 3 Dramatic 32-deg Golden Dawn Volumetric Sunlight Beam + Floating Dust Motes
  if (dawnStrength > 0.02) {
    ctx.save();
    const beamGrad = safeLinearGradient(
      ctx,
      width * 0.16,
      height * 0.16,
      width * 0.78,
      height * 0.88,
      [
        [0, `rgba(245, 184, 76, ${0.24 * dawnStrength})`],
        [0.65, `rgba(245, 184, 76, ${0.12 * dawnStrength})`],
        [1, "rgba(245, 184, 76, 0)"],
      ],
      `rgba(245, 184, 76, ${0.18 * dawnStrength})`,
    );
    ctx.fillStyle = beamGrad;
    ctx.beginPath();
    ctx.moveTo(width * 0.16, height * 0.16);
    ctx.lineTo(width * 0.56, height * 0.16);
    ctx.lineTo(width * 0.94, height);
    ctx.lineTo(width * 0.34, height);
    ctx.closePath();
    ctx.fill();

    // Drifting golden dust motes caught in the 32-deg dawn beam
    for (let m = 0; m < 12; m += 1) {
      const mx =
        width * (0.28 + ((m * 19) % 52) / 100) +
        Math.sin(timeSec + m) * 8 * scale;
      const my =
        height * (0.24 + ((m * 23) % 54) / 100) - (p - 0.72) * 32 * scale;
      ctx.globalAlpha =
        dawnStrength * (0.35 + 0.5 * Math.abs(Math.sin(timeSec * 2 + m)));
      ctx.fillStyle = palette.dawnMote;
      ctx.beginPath();
      ctx.arc(
        mx,
        my,
        Math.max(1.2, (m % 3 === 0 ? 2.4 : 1.5) * scale),
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
    ctx.restore();
  }

  ctx.restore(); // end camera push-in transform

  // --- HUD Overlays (always unscaled & razor-sharp AA/AAA contrast) ---
  const clockLabel = formatSimulatedClock(p);

  // Top-left rolling clock pill
  const clockFontPx = Math.round(13 * scale);
  ctx.font = `600 ${clockFontPx}px ${palette.fontSans}`;
  const clockPillW = Math.round(
    measureCanvasTextWidth(ctx, clockLabel, clockFontPx) + 26 * scale,
  );
  const pillH = Math.round(28 * scale);
  drawRoundedRect(ctx, pad, pad, clockPillW, pillH, Math.round(14 * scale));
  ctx.fillStyle = palette.cardBgAlpha;
  ctx.fill();
  ctx.strokeStyle = p >= 0.72 ? CINEMA_PALETTE.stateNeedsYou : palette.border;
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = palette.ink;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(clockLabel, pad + clockPillW * 0.5, pad + pillH * 0.5 + 0.5);

  // Top-right Redacted & Overflow pills
  let rightCursor = width - pad;
  if (redact) {
    const redFontPx = Math.round(11 * scale);
    ctx.font = `600 ${redFontPx}px ${palette.fontSans}`;
    const redW = Math.round(
      measureCanvasTextWidth(ctx, labels.redactedBadge, redFontPx) + 22 * scale,
    );
    rightCursor -= redW;
    drawRoundedRect(ctx, rightCursor, pad, redW, pillH, Math.round(14 * scale));
    ctx.fillStyle = palette.cardBgAlpha;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.stroke();
    ctx.fillStyle = palette.muted;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(
      labels.redactedBadge,
      rightCursor + redW * 0.5,
      pad + pillH * 0.5 + 0.5,
    );
    rightCursor -= Math.round(8 * scale);
  }
  if (labels.overflowBadge) {
    const ovFontPx = Math.round(11 * scale);
    ctx.font = `600 ${ovFontPx}px ${palette.fontSans}`;
    const ovW = Math.round(
      measureCanvasTextWidth(ctx, labels.overflowBadge, ovFontPx) + 20 * scale,
    );
    rightCursor -= ovW;
    drawRoundedRect(ctx, rightCursor, pad, ovW, pillH, Math.round(14 * scale));
    ctx.fillStyle = palette.cardBgAlpha;
    ctx.fill();
    ctx.strokeStyle = "rgba(245, 184, 76, 0.45)";
    ctx.stroke();
    ctx.fillStyle = CINEMA_PALETTE.stateNeedsYou;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(
      labels.overflowBadge,
      rightCursor + ovW * 0.5,
      pad + pillH * 0.5 + 0.5,
    );
  }

  // Bottom Cinematic Caption Card (Act 1 Title / Act 2 Story Line / Act 3 Dawn Achievement Card)
  const footerH = Math.round((isPortrait ? 148 : 96) * scale);
  const footerY = height - pad - footerH;
  const footerW = width - pad * 2;
  const footerPadX = Math.round(18 * scale);
  const footerInnerW = Math.max(80, footerW - footerPadX * 2);

  drawRoundedRect(ctx, pad, footerY, footerW, footerH, Math.round(16 * scale));
  ctx.fillStyle = palette.cardBgAlpha;
  ctx.fill();
  ctx.strokeStyle = p >= 0.72 ? "rgba(245, 184, 76, 0.55)" : palette.border;
  ctx.lineWidth = p >= 0.72 ? 1.5 : 1.2;
  ctx.stroke();

  const brandFontPx = Math.round(12 * scale);
  ctx.font = `600 ${brandFontPx}px ${palette.fontSans}`;
  const brandReserveW = isPortrait
    ? 0
    : Math.ceil(measureCanvasTextWidth(ctx, labels.brandMark, brandFontPx)) +
      Math.round(18 * scale);
  const footerLineMaxW = Math.max(80, footerInnerW - brandReserveW);

  if (p < 0.2) {
    // Act 1 Opening Title Bar
    const titlePx = Math.round(18 * scale);
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = `600 ${titlePx}px ${palette.fontSlab}`;
    ctx.fillStyle = palette.ink;
    ctx.fillText(
      truncateTextToWidth(ctx, labels.titleNight, footerLineMaxW, titlePx),
      pad + footerPadX,
      footerY + Math.round(16 * scale),
    );
    const subPx = Math.round(13 * scale);
    ctx.font = `500 ${subPx}px ${palette.fontSans}`;
    ctx.fillStyle = palette.muted;
    ctx.fillText(
      truncateTextToWidth(ctx, labels.activeWindow, footerLineMaxW, subPx),
      pad + footerPadX,
      footerY + Math.round(46 * scale),
    );
  } else if (p < 0.72 && activeEvent) {
    // Act 2 Story Caption Line (AA/AAA verified)
    const eventText = getTimelapseEventDisplayText(activeEvent, redact);
    const headerFontPx = Math.round(13 * scale);
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = `600 ${headerFontPx}px ${palette.fontSans}`;
    ctx.fillStyle = stateAccentColor(activeEvent.event_kind, palette);
    ctx.fillText(
      truncateTextToWidth(
        ctx,
        `${activeEvent.display_name} · ${clockLabel}`,
        footerInnerW,
        headerFontPx,
      ),
      pad + footerPadX,
      footerY + Math.round(15 * scale),
    );

    const bodyFontPx = Math.round(15 * scale);
    ctx.font = `500 ${bodyFontPx}px ${palette.fontSans}`;
    ctx.fillStyle = palette.ink;
    const bodyLines = wrapTextToLines(
      ctx,
      eventText,
      isPortrait ? footerInnerW : footerLineMaxW,
      isPortrait ? 2 : 1,
      bodyFontPx,
    );
    const bodyLineH = Math.round(22 * scale);
    bodyLines.forEach((line, idx) => {
      ctx.fillText(
        line,
        pad + footerPadX,
        footerY + Math.round(40 * scale) + idx * bodyLineH,
      );
    });
  } else {
    // Act 3 Dawn Achievement Freeze-Frame Card (non-zero metrics only, NEVER $0.00)
    const dawnFontPx = Math.round(16 * scale);
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = `600 ${dawnFontPx}px ${palette.fontSlab}`;
    ctx.fillStyle = palette.ink;
    ctx.fillText(
      truncateTextToWidth(ctx, labels.dawnTitle, footerInnerW, dawnFontPx),
      pad + footerPadX,
      footerY + Math.round(15 * scale),
    );

    const metricFontPx = Math.round(13 * scale);
    ctx.font = `500 ${metricFontPx}px ${palette.fontSans}`;
    ctx.fillStyle = palette.muted;
    const metricMaxW = isPortrait ? footerInnerW : footerLineMaxW;
    const metricLines =
      labels.metrics.length > 0
        ? wrapMetricItemsToLines(
            ctx,
            labels.metrics,
            metricMaxW,
            isPortrait ? 2 : 1,
            metricFontPx,
          )
        : wrapTextToLines(
            ctx,
            labels.idleReplayNote,
            metricMaxW,
            isPortrait ? 2 : 1,
            metricFontPx,
          );
    const metricLineH = Math.round(20 * scale);
    metricLines.forEach((line, idx) => {
      ctx.fillText(
        line,
        pad + footerPadX,
        footerY + Math.round(44 * scale) + idx * metricLineH,
      );
    });
  }

  // Subtle LingerX corner mark inside footer
  ctx.textAlign = "right";
  ctx.textBaseline = "bottom";
  ctx.font = `600 ${brandFontPx}px ${palette.fontSans}`;
  ctx.fillStyle = p >= 0.72 ? CINEMA_PALETTE.stateNeedsYou : palette.muted;
  ctx.fillText(
    labels.brandMark,
    pad + footerW - Math.round(16 * scale),
    footerY + footerH - Math.round(14 * scale),
  );

  // Bottom progress rail
  const barH = Math.max(4, Math.round(5 * scale));
  const barY = height - barH;
  ctx.fillStyle = "rgba(248, 245, 238, 0.14)";
  ctx.fillRect(0, barY, width, barH);
  ctx.fillStyle = p >= 0.72 ? palette.warning : palette.info;
  ctx.fillRect(0, barY, Math.round(width * p), barH);

  ctx.restore();
}

export function formatTimelapseTitleWindow(
  activeDurationSec: number,
  formatWindow: (hours: number, mins: number) => string,
): string {
  const { hours, mins } = splitActiveDuration(activeDurationSec);
  return formatWindow(hours, mins);
}
