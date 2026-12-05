import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";

import { splitActiveDuration } from "./queries";
import type { TimelapseThemePalette } from "./timelapse-palette";
import type {
  LiveStudioTimelapseEvent,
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
  summary: LiveStudioTimelapseSummary,
  formatters: TimelapseMetricFormatters,
): TimelapseMetricItem[] {
  const items: TimelapseMetricItem[] = [];
  if (summary.completed_work_items > 0) {
    items.push({
      id: "completed_work_items",
      text: formatters.completedItems(summary.completed_work_items),
    });
  }
  if (summary.merged_prs > 0) {
    items.push({
      id: "merged_prs",
      text: formatters.mergedPrs(summary.merged_prs),
    });
  }
  if (summary.look_around_sweeps > 0) {
    items.push({
      id: "look_around_sweeps",
      text: formatters.lookAroundSweeps(summary.look_around_sweeps),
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
  if (summary.quota_waits > 0) {
    items.push({
      id: "quota_waits",
      text: formatters.quotaWaits(summary.quota_waits),
    });
  }
  return items;
}

/** Sample layout fixture shown only when the user opts into layout preview on an empty night. */
export function createSampleTimelapseData(): LiveStudioTimelapseResponse {
  const end = new Date();
  const start = new Date(end.getTime() - 6 * 60 * 60 * 1_000);
  const at = (ratio: number) =>
    new Date(
      start.getTime() + (end.getTime() - start.getTime()) * ratio,
    ).toISOString();

  return {
    events: [
      {
        actor_id: "sample-architect",
        avatar_key: "figure:fox:356B70",
        display_name: "Architect",
        event_kind: "look_around",
        id: "sample-1",
        label: "Scanned main workspace for regressions",
        occurred_at: at(0.12),
        redacted_label: "Completed read-only Look Around sweep",
      },
      {
        actor_id: "sample-architect",
        avatar_key: "figure:fox:356B70",
        display_name: "Architect",
        event_kind: "handoff",
        id: "sample-2",
        label: "Handed off build checklist to Reviewer",
        occurred_at: at(0.28),
        redacted_label: "Handed off task packet to teammate",
        target_actor_id: "sample-reviewer",
      },
      {
        actor_id: "sample-reviewer",
        avatar_key: "figure:pelican:3D618B",
        display_name: "Reviewer",
        event_kind: "working",
        id: "sample-3",
        label: "Verified unit checks and patch integrity",
        occurred_at: at(0.46),
        redacted_label: "Verified test suite and patch checks",
      },
      {
        actor_id: "sample-builder",
        avatar_key: "figure:axolotl:4B6188",
        display_name: "Builder",
        event_kind: "compacting",
        id: "sample-4",
        label: "Compacted session context window",
        occurred_at: at(0.62),
        redacted_label: "Compacted workspace context cleanly",
      },
      {
        actor_id: "sample-builder",
        avatar_key: "figure:axolotl:4B6188",
        display_name: "Builder",
        event_kind: "waiting_quota",
        id: "sample-5",
        label: "Paused briefly for provider quota window",
        occurred_at: at(0.75),
        redacted_label: "Waited in night-light quota cooldown",
      },
      {
        actor_id: "sample-reviewer",
        avatar_key: "figure:pelican:3D618B",
        display_name: "Reviewer",
        event_kind: "done",
        id: "sample-6",
        label: "Finished overnight checks cleanly",
        occurred_at: at(0.92),
        redacted_label: "Completed overnight verification pass",
      },
    ],
    redacted: true,
    summary: {
      active_duration_sec: 15_120,
      completed_work_items: 4,
      look_around_sweeps: 2,
      merged_prs: 2,
      quota_waits: 1,
    },
    window_end: end.toISOString(),
    window_start: start.toISOString(),
  };
}

interface DeskAnchor {
  readonly actorId: string;
  readonly color: string;
  readonly displayName: string;
  readonly x: number;
  readonly y: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function easeOutCubic(t: number): number {
  const x = clamp01(t);
  return 1 - (1 - x) ** 3;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function formatClockLabel(startIso: string, endIso: string, ratio: number) {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    endMs <= startMs
  ) {
    return "03:00";
  }
  const current = new Date(startMs + (endMs - startMs) * clamp01(ratio));
  const hh = String(current.getHours()).padStart(2, "0");
  const mm = String(current.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function collectDeskAnchors(
  events: readonly LiveStudioTimelapseEvent[],
  width: number,
  height: number,
  aspectRatio: TimelapseAspectRatio,
): DeskAnchor[] {
  const seen = new Map<string, { displayName: string; avatarKey: string }>();
  for (const event of events) {
    if (!seen.has(event.actor_id)) {
      seen.set(event.actor_id, {
        avatarKey: event.avatar_key,
        displayName: event.display_name,
      });
    }
    if (event.target_actor_id && !seen.has(event.target_actor_id)) {
      seen.set(event.target_actor_id, {
        avatarKey: "",
        displayName: event.target_actor_id.slice(0, 12),
      });
    }
  }
  const actors = [...seen.entries()].slice(0, 6);
  if (actors.length === 0) return [];

  const isPortrait = aspectRatio === "9:16";
  const cols = isPortrait
    ? Math.min(2, actors.length)
    : Math.min(3, Math.max(2, actors.length));
  const rows = Math.max(1, Math.ceil(actors.length / cols));

  const areaLeft = width * 0.1;
  const areaRight = width * 0.9;
  const areaTop = isPortrait ? height * 0.23 : height * 0.27;
  const areaBottom = isPortrait ? height * 0.67 : height * 0.72;
  const areaW = areaRight - areaLeft;
  const areaH = areaBottom - areaTop;

  return actors.map(([actorId, info], index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const key = resolveAgentAvatarKey({
      actorId,
      avatarKey: info.avatarKey,
      name: info.displayName,
    });
    const appearance = agentAvatarAppearance(key);
    return {
      actorId,
      color: appearance.color,
      displayName: info.displayName,
      x: areaLeft + ((col + 0.5) / cols) * areaW,
      y: areaTop + ((row + 0.5) / rows) * areaH,
    };
  });
}

function drawWallClock(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  turns: number,
  timeText: string,
  palette: TimelapseThemePalette,
) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = palette.surface;
  ctx.fill();
  ctx.lineWidth = Math.max(1.5, radius * 0.08);
  ctx.strokeStyle = palette.border;
  ctx.stroke();

  // Minute hand spins 20x faster than hour hand during Act 2.
  const minuteAngle = turns * Math.PI * 2 * 12 - Math.PI / 2;
  const hourAngle = turns * Math.PI * 2 - Math.PI / 2;

  ctx.strokeStyle = palette.ink;
  ctx.lineCap = "round";
  ctx.lineWidth = Math.max(1.5, radius * 0.1);
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(
    cx + Math.cos(hourAngle) * radius * 0.48,
    cy + Math.sin(hourAngle) * radius * 0.48,
  );
  ctx.stroke();

  ctx.strokeStyle = palette.info;
  ctx.lineWidth = Math.max(1.2, radius * 0.07);
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(
    cx + Math.cos(minuteAngle) * radius * 0.72,
    cy + Math.sin(minuteAngle) * radius * 0.72,
  );
  ctx.stroke();

  ctx.font = `600 ${Math.round(radius * 0.52)}px ${palette.fontSans}`;
  ctx.fillStyle = palette.muted;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText(timeText, cx, cy + radius + 6);
  ctx.restore();
}

export interface RenderTimelapseFrameOptions {
  readonly aspectRatio: TimelapseAspectRatio;
  readonly data: LiveStudioTimelapseResponse;
  readonly height: number;
  readonly labels: TimelapseCanvasLabels;
  readonly palette: TimelapseThemePalette;
  readonly progress: number;
  readonly redact: boolean;
  readonly width: number;
}

/**
 * Paints one deterministic frame of the 10-second 3-act overnight timelapse:
 * - `0.00–0.15` (0.0s–1.5s): Night studio opening title card
 * - `0.15–0.80` (1.5s–8.0s): 20x spinning clock replaying real timeline events
 * - `0.80–1.00` (8.0s–10.0s): Dawn brighten freeze frame + non-zero metrics watermark
 */
export function renderTimelapseFrame(
  ctx: CanvasRenderingContext2D,
  options: RenderTimelapseFrameOptions,
): void {
  const { aspectRatio, data, height, labels, palette, redact, width } = options;
  const p = clamp01(options.progress);
  const scale = Math.min(width, height) / 540;
  const isPortrait = aspectRatio === "9:16";

  ctx.save();
  ctx.clearRect(0, 0, width, height);

  // Base background using live Town theme surface/canvas tokens
  ctx.fillStyle = palette.canvas;
  ctx.fillRect(0, 0, width, height);

  // Subtle architectural studio dot grid
  const gridStep = Math.max(16, Math.round(28 * scale));
  ctx.fillStyle = palette.border;
  for (let gx = gridStep; gx < width; gx += gridStep) {
    for (let gy = gridStep; gy < height; gy += gridStep) {
      ctx.fillRect(gx, gy, 1.5, 1.5);
    }
  }

  // Night vs Dawn lighting wash derived from theme tokens
  const act2Progress = p <= 0.15 ? 0 : p >= 0.8 ? 1 : (p - 0.15) / 0.65;
  const act3Progress = p <= 0.8 ? 0 : (p - 0.8) / 0.2;

  const events = data.events;
  const activeEventIndex =
    events.length > 0 && p >= 0.15
      ? Math.min(events.length - 1, Math.floor(act2Progress * events.length))
      : -1;
  const activeEvent =
    activeEventIndex >= 0 ? events[activeEventIndex] : undefined;
  const isQuotaMoment = activeEvent?.event_kind === "waiting_quota" && p < 0.8;

  if (p < 0.8) {
    ctx.fillStyle = isQuotaMoment ? palette.dawnGlow : palette.nightVeil;
    ctx.fillRect(0, 0, width, height);
  } else {
    ctx.globalAlpha = easeOutCubic(act3Progress) * 0.85;
    ctx.fillStyle = palette.dawnGlow;
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = 1;
  }

  // Top header bar: studio label + redacted indicator + spinning wall clock
  const pad = Math.round(28 * scale);
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.font = `600 ${Math.round(14 * scale)}px ${palette.fontSans}`;
  ctx.fillStyle = palette.muted;
  ctx.fillText(labels.titleNight, pad, pad);

  ctx.font = `600 ${Math.round(22 * scale)}px ${palette.fontSlab}`;
  ctx.fillStyle = palette.ink;
  ctx.fillText(labels.activeWindow, pad, pad + Math.round(20 * scale));

  if (redact) {
    const badgeText = labels.redactedBadge;
    ctx.font = `500 ${Math.round(11 * scale)}px ${palette.fontSans}`;
    const badgeW = ctx.measureText(badgeText).width + Math.round(18 * scale);
    const badgeH = Math.round(22 * scale);
    const badgeX = pad;
    const badgeY = pad + Math.round(50 * scale);
    drawRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, badgeH / 2);
    ctx.fillStyle = palette.surfaceSoft;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = palette.muted;
    ctx.textBaseline = "middle";
    ctx.fillText(
      badgeText,
      badgeX + Math.round(9 * scale),
      badgeY + badgeH / 2,
    );
  }

  const clockRadius = Math.round(26 * scale);
  const clockX = width - pad - clockRadius;
  const clockY = pad + clockRadius;
  const clockLabel = formatClockLabel(
    data.window_start,
    data.window_end,
    act2Progress,
  );
  drawWallClock(
    ctx,
    clockX,
    clockY,
    clockRadius,
    act2Progress * 1.8,
    clockLabel,
    palette,
  );

  // Act 1 Opening Title Card (0.0s - 1.5s)
  if (p < 0.15) {
    const fadeIn = easeOutCubic(p / 0.15);
    ctx.save();
    ctx.globalAlpha = fadeIn;
    const cardW = Math.min(
      width - pad * 2,
      Math.round((isPortrait ? 440 : 540) * scale),
    );
    const cardH = Math.round(150 * scale);
    const cardX = (width - cardW) / 2;
    const cardY = (height - cardH) / 2;

    drawRoundedRect(ctx, cardX, cardY, cardW, cardH, Math.round(18 * scale));
    ctx.fillStyle = palette.surface;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `600 ${Math.round(28 * scale)}px ${palette.fontSlab}`;
    ctx.fillStyle = palette.ink;
    ctx.fillText(labels.titleNight, width / 2, cardY + cardH * 0.38);

    ctx.font = `500 ${Math.round(16 * scale)}px ${palette.fontSans}`;
    ctx.fillStyle = palette.muted;
    ctx.fillText(labels.activeWindow, width / 2, cardY + cardH * 0.68);
    ctx.restore();
  } else {
    // Act 2 & Act 3: Micro-office desks + real timeline events
    const anchors = collectDeskAnchors(events, width, height, aspectRatio);
    const anchorById = new Map(anchors.map((a) => [a.actorId, a]));

    // Draw active handoff paper-plane arc if the current event is a handoff
    if (activeEvent?.event_kind === "handoff" && activeEvent.target_actor_id) {
      const from = anchorById.get(activeEvent.actor_id);
      const to = anchorById.get(activeEvent.target_actor_id);
      if (from && to) {
        const localT = clamp01(act2Progress * events.length - activeEventIndex);
        const ctrlX = (from.x + to.x) / 2;
        const ctrlY = Math.min(from.y, to.y) - Math.round(68 * scale);

        ctx.save();
        ctx.setLineDash([6 * scale, 5 * scale]);
        ctx.strokeStyle = palette.info;
        ctx.lineWidth = Math.max(1.5, 2 * scale);
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.quadraticCurveTo(ctrlX, ctrlY, to.x, to.y);
        ctx.stroke();
        ctx.setLineDash([]);

        // Minimalist paper plane gliding along quadratic Bezier
        const u = 1 - localT;
        const px =
          u * u * from.x + 2 * u * localT * ctrlX + localT * localT * to.x;
        const py =
          u * u * from.y + 2 * u * localT * ctrlY + localT * localT * to.y;
        const r = Math.round(8 * scale);
        ctx.fillStyle = palette.info;
        ctx.beginPath();
        ctx.moveTo(px + r, py);
        ctx.lineTo(px - r, py - r * 0.6);
        ctx.lineTo(px - r * 0.4, py);
        ctx.lineTo(px - r, py + r * 0.6);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }

    // Draw each Agent workstation desk
    const deskW = Math.round((isPortrait ? 196 : 210) * scale);
    const deskH = Math.round(92 * scale);
    for (const anchor of anchors) {
      const isActiveActor = activeEvent?.actor_id === anchor.actorId;
      const dx = anchor.x - deskW / 2;
      const dy = anchor.y - deskH / 2;

      ctx.save();
      drawRoundedRect(ctx, dx, dy, deskW, deskH, Math.round(14 * scale));
      ctx.fillStyle = palette.surface;
      ctx.fill();
      ctx.lineWidth = isActiveActor ? 2 : 1;
      ctx.strokeStyle =
        isActiveActor && activeEvent
          ? activeEvent.event_kind === "error"
            ? palette.danger
            : activeEvent.event_kind === "done"
              ? palette.success
              : activeEvent.event_kind === "waiting_quota" ||
                  activeEvent.event_kind === "needs_you"
                ? palette.warning
                : palette.info
          : palette.border;
      ctx.stroke();

      // Avatar color square badge with initial glyph
      const avatarSize = Math.round(38 * scale);
      const ax = dx + Math.round(14 * scale);
      const ay = dy + Math.round(14 * scale);
      drawRoundedRect(
        ctx,
        ax,
        ay,
        avatarSize,
        avatarSize,
        Math.round(9 * scale),
      );
      ctx.fillStyle = anchor.color;
      ctx.fill();

      ctx.fillStyle = palette.primaryForeground;
      ctx.font = `600 ${Math.round(16 * scale)}px ${palette.fontSans}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(
        anchor.displayName.slice(0, 1).toUpperCase(),
        ax + avatarSize / 2,
        ay + avatarSize / 2,
      );

      // Agent name
      ctx.fillStyle = palette.ink;
      ctx.font = `600 ${Math.round(13 * scale)}px ${palette.fontSans}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(
        anchor.displayName.slice(0, 18),
        ax + avatarSize + Math.round(10 * scale),
        ay + Math.round(4 * scale),
      );

      // Event-kind visual cue on the active desk
      if (isActiveActor && activeEvent) {
        const cueY = dy + deskH - Math.round(20 * scale);
        if (activeEvent.event_kind === "look_around") {
          ctx.beginPath();
          ctx.arc(
            dx + deskW - Math.round(22 * scale),
            ay + Math.round(14 * scale),
            Math.round(9 * scale),
            0,
            Math.PI * 2,
          );
          ctx.strokeStyle = palette.info;
          ctx.lineWidth = 2;
          ctx.stroke();
        } else if (activeEvent.event_kind === "compacting") {
          const sweepX =
            dx +
            Math.round(18 * scale) +
            Math.abs(Math.sin(p * Math.PI * 16)) *
              (deskW - Math.round(46 * scale));
          ctx.fillStyle = palette.ink;
          ctx.beginPath();
          ctx.ellipse(
            sweepX,
            cueY + Math.round(4 * scale),
            Math.round(9 * scale),
            Math.round(5 * scale),
            0,
            0,
            Math.PI * 2,
          );
          ctx.fill();
        } else if (activeEvent.event_kind === "done") {
          const cx = dx + deskW - Math.round(22 * scale);
          const cy = ay + Math.round(14 * scale);
          ctx.fillStyle = palette.success;
          ctx.beginPath();
          ctx.arc(cx, cy, Math.round(7 * scale), 0, Math.PI * 2);
          ctx.fill();
        } else {
          // Subtle progress bar
          drawRoundedRect(
            ctx,
            ax,
            cueY,
            deskW - Math.round(28 * scale),
            Math.round(4 * scale),
            2,
          );
          ctx.fillStyle = palette.surfaceSoft;
          ctx.fill();
          drawRoundedRect(
            ctx,
            ax,
            cueY,
            Math.max(12, (deskW - Math.round(28 * scale)) * 0.55),
            Math.round(4 * scale),
            2,
          );
          ctx.fillStyle =
            activeEvent.event_kind === "error"
              ? palette.danger
              : activeEvent.event_kind === "waiting_quota" ||
                  activeEvent.event_kind === "needs_you"
                ? palette.warning
                : palette.info;
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // Bottom ticker (Act 2) OR Dawn Achievement Watermark Bar (Act 3)
    const footerH = Math.round((isPortrait ? 148 : 96) * scale);
    const footerY = height - pad - footerH;
    const footerW = width - pad * 2;

    drawRoundedRect(
      ctx,
      pad,
      footerY,
      footerW,
      footerH,
      Math.round(16 * scale),
    );
    ctx.fillStyle = palette.surface;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    if (p < 0.8 && activeEvent) {
      const eventText = getTimelapseEventDisplayText(activeEvent, redact);
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.font = `600 ${Math.round(13 * scale)}px ${palette.fontSans}`;
      ctx.fillStyle = palette.info;
      ctx.fillText(
        `${activeEvent.display_name} · ${clockLabel}`,
        pad + Math.round(18 * scale),
        footerY + Math.round(16 * scale),
      );

      ctx.font = `500 ${Math.round(15 * scale)}px ${palette.fontSans}`;
      ctx.fillStyle = palette.ink;
      const truncated =
        eventText.length > (isPortrait ? 38 : 74)
          ? `${eventText.slice(0, isPortrait ? 37 : 73)}…`
          : eventText;
      ctx.fillText(
        truncated,
        pad + Math.round(18 * scale),
        footerY + Math.round(40 * scale),
      );
    } else {
      // Act 3 Dawn Freeze Frame: non-zero summary metrics + LingerX corner mark
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.font = `600 ${Math.round(15 * scale)}px ${palette.fontSlab}`;
      ctx.fillStyle = palette.ink;
      ctx.fillText(
        labels.dawnTitle,
        pad + Math.round(18 * scale),
        footerY + Math.round(16 * scale),
      );

      const metricLine =
        labels.metrics.length > 0
          ? labels.metrics.map((item) => item.text).join("  ·  ")
          : labels.idleReplayNote;
      ctx.font = `500 ${Math.round(13 * scale)}px ${palette.fontSans}`;
      ctx.fillStyle = palette.muted;
      ctx.fillText(
        metricLine,
        pad + Math.round(18 * scale),
        footerY + Math.round(44 * scale),
      );
    }

    // Subtle LingerX corner watermark inside footer
    ctx.textAlign = "right";
    ctx.textBaseline = "bottom";
    ctx.font = `600 ${Math.round(12 * scale)}px ${palette.fontSans}`;
    ctx.fillStyle = palette.muted;
    ctx.fillText(
      labels.brandMark,
      pad + footerW - Math.round(16 * scale),
      footerY + footerH - Math.round(14 * scale),
    );
  }

  // Bottom progress rail
  const barY = height - Math.max(4, Math.round(6 * scale));
  ctx.fillStyle = palette.border;
  ctx.fillRect(0, barY, width, Math.max(4, Math.round(6 * scale)));
  ctx.fillStyle = p >= 0.8 ? palette.success : palette.info;
  ctx.fillRect(
    0,
    barY,
    Math.round(width * p),
    Math.max(4, Math.round(6 * scale)),
  );

  ctx.restore();
}

export function formatTimelapseTitleWindow(
  activeDurationSec: number,
  formatWindow: (hours: number, mins: number) => string,
): string {
  const { hours, mins } = splitActiveDuration(activeDurationSec);
  return formatWindow(hours, mins);
}
