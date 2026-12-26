// High-resolution PNG snapshot (2560x1412) & wallpaper (2560x1440) exporter.
// Zero external dependencies; respects Privacy Blur mode, marks Sample Preview
// exports clearly, shares display rules with the UI, and propagates real errors.

import {
  computeDailyPace,
  formatInstalledDisplayText,
  formatLocalPurityDisplay,
  formatPeakHourDisplay,
  formatPeakWeekdayDisplay,
  formatPeriodPillText,
  redactText,
  type FlutedShaderConfig,
  type WrappedPaletteId,
  type WrappedSummary,
} from "./wrapped-model";
import {
  FlutedRibbonRenderer,
  WrappedExportError,
  renderFlutedWallpaperDataURL,
} from "./wrapped-shaders";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { getLoadedTranslation, isLanguage } from "@/i18n/language";

export { WrappedExportError } from "./wrapped-shaders";

export interface SummaryExportLabels {
  readonly wrappedWord: string;
  readonly periodPill30d: string;
  readonly samplePreviewWatermark: string;
  readonly installedEyebrow: string;
  readonly installedUnknown: string;
  readonly messagesLabel: string;
  readonly automationsLabel: string;
  readonly collaborationsLabel: string;
  readonly peakHourLabel: string;
  readonly peakDayLabel: string;
  readonly topAgentEyebrow: string;
  readonly topAgentName?: string;
  readonly topRoomShort: string;
  readonly topRoomTitle?: string;
  readonly activeDaysLabel: string;
  readonly localPurityLabel: string;
  readonly streakLabel: string;
  readonly streakUnit: string;
  readonly dailyPaceLabel: string;
  readonly nightWatchLabel: string;
  readonly archetypeEyebrow: string;
  readonly archetypeTitle: string;
  readonly archetypeDesc: string;
  readonly peakWeekdayText: string;
  readonly redactedAgent: string;
  readonly redactedRoom: string;
  readonly redactedDate: string;
  readonly locale: string;
}

export function triggerPngDownload(dataUrl: string, filename: string): void {
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function renderWallpaperPngDataUrl(
  source: FlutedShaderConfig | FlutedRibbonRenderer,
  width = 2560,
  height = 1440,
): string {
  if (source instanceof FlutedRibbonRenderer) {
    return source.renderHighResDataURL(width, height);
  }
  return renderFlutedWallpaperDataURL(source, width, height);
}

export function downloadWallpaperPng(
  source: FlutedShaderConfig | FlutedRibbonRenderer,
  year: number,
  paletteId: WrappedPaletteId,
): string {
  const dataUrl = renderWallpaperPngDataUrl(source, 2560, 1440);
  triggerPngDownload(
    dataUrl,
    `lingerx-wrapped-${year}-wallpaper-${paletteId}.png`,
  );
  return dataUrl;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawMetric(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  value: string,
  label: string,
  maxWidth: number,
): void {
  ctx.fillStyle = "#F5F5F7";
  ctx.font =
    '600 50px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(value, x, y, maxWidth);
  ctx.fillStyle = "#7A7C84";
  ctx.font =
    '400 22px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(label, x, y + 36, maxWidth);
}

async function copyOrDownloadCanvas(
  canvas: HTMLCanvasElement,
  filename: string,
): Promise<"copied" | "downloaded"> {
  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob(resolve, "image/png");
    } catch {
      resolve(null);
    }
  });

  if (
    blob &&
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof window !== "undefined" &&
    "ClipboardItem" in window
  ) {
    try {
      await navigator.clipboard.write([
        new window.ClipboardItem({ "image/png": blob }),
      ]);
      return "copied";
    } catch {
      // Clipboard write unavailable; fall back to direct PNG download.
    }
  }

  const dataUrl = canvas.toDataURL("image/png");
  if (!dataUrl || !dataUrl.startsWith("data:image/png;")) {
    throw new WrappedExportError(
      "png_encode_failed",
      "Failed to encode summary PNG",
    );
  }
  triggerPngDownload(dataUrl, filename);
  return "downloaded";
}

export async function exportSummarySnapshot({
  summary,
  labels,
  privacy,
  isSamplePreview = false,
  shaderCanvas,
}: {
  readonly summary: WrappedSummary;
  readonly labels: SummaryExportLabels;
  readonly privacy: boolean;
  readonly isSamplePreview?: boolean;
  readonly shaderCanvas: HTMLCanvasElement | null;
}): Promise<"copied" | "downloaded"> {
  const W = 2560;
  const H = 1412;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new WrappedExportError(
      "canvas_2d_unavailable",
      "Canvas 2D context unavailable for summary export",
    );
  }

  ctx.fillStyle = "#08080A";
  ctx.fillRect(0, 0, W, H);

  const colW = W / 6;
  const rowH = H / 4;

  // Center fluted crimson medallion background
  if (shaderCanvas && shaderCanvas.width > 0 && shaderCanvas.height > 0) {
    ctx.drawImage(shaderCanvas, colW * 2, rowH, colW * 2, rowH * 2);
  } else {
    const grad = ctx.createLinearGradient(colW * 2, rowH, colW * 4, rowH * 3);
    grad.addColorStop(0, "#24080a");
    grad.addColorStop(0.5, "#b31312");
    grad.addColorStop(1, "#180507");
    ctx.fillStyle = grad;
    ctx.fillRect(colW * 2, rowH, colW * 2, rowH * 2);
  }

  ctx.strokeStyle = "rgba(255, 99, 99, 0.42)";
  ctx.lineWidth = 2;
  ctx.strokeRect(colW * 2 + 1, rowH + 1, colW * 2 - 2, rowH * 2 - 2);

  // Architectural 6x4 hairline borders
  ctx.strokeStyle = "rgba(255,255,255,0.10)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(colW * 2, 0);
  ctx.lineTo(colW * 2, H);
  ctx.moveTo(colW * 4, 0);
  ctx.lineTo(colW * 4, H);
  ctx.moveTo(colW * 3, 0);
  ctx.lineTo(colW * 3, rowH);
  ctx.moveTo(colW * 5, 0);
  ctx.lineTo(colW * 5, rowH);
  ctx.moveTo(colW, rowH * 3);
  ctx.lineTo(colW, H);
  ctx.moveTo(colW * 3, rowH * 3);
  ctx.lineTo(colW * 3, H);
  ctx.moveTo(colW * 2, rowH);
  ctx.lineTo(W, rowH);
  ctx.moveTo(0, rowH * 2);
  ctx.lineTo(colW * 2, rowH * 2);
  ctx.moveTo(colW * 4, rowH * 2);
  ctx.lineTo(W, rowH * 2);
  ctx.moveTo(0, rowH * 3);
  ctx.lineTo(colW * 4, rowH * 3);
  ctx.stroke();

  // Sample Preview watermark badge when exporting synthetic sample data
  if (isSamplePreview) {
    ctx.save();
    ctx.font = "700 22px ui-monospace, SFMono-Regular, monospace";
    const watermark = labels.samplePreviewWatermark;
    const textWidth = Math.max(
      220,
      Math.ceil(ctx.measureText(watermark).width),
    );
    const badgeW = textWidth + 48;
    const badgeH = 52;
    const badgeX = 48;
    const badgeY = 40;
    ctx.fillStyle = "rgba(253, 230, 138, 0.14)";
    drawRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, 26);
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 196, 92, 0.72)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#FDE68A";
    ctx.textAlign = "left";
    ctx.fillText(watermark, badgeX + 24, badgeY + 34, badgeW - 48);
    ctx.restore();
  }

  // Center Medallion Copy
  ctx.textAlign = "center";
  ctx.fillStyle = "#FFFFFF";
  ctx.font =
    '600 72px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText("LingerX", W / 2, rowH * 2 + 16);
  ctx.fillStyle = "#C2C3CC";
  ctx.fillText(labels.wrappedWord, W / 2, rowH * 2 + 96);
  ctx.fillStyle = "rgba(255,255,255,0.16)";
  drawRoundedRect(ctx, W / 2 - 86, rowH * 2 + 132, 172, 46, 23);
  ctx.fill();
  ctx.fillStyle = "#F5F5F7";
  ctx.font = "600 22px ui-monospace, SFMono-Regular, monospace";
  const periodPill = formatPeriodPillText(
    summary.meta.period,
    summary.meta.year,
    labels.periodPill30d,
  );
  ctx.fillText(periodPill, W / 2, rowH * 2 + 163, 152);
  ctx.textAlign = "left";

  // Top-left Installed Date block (never substitutes activeDays when installedAt is absent)
  const installedStr = formatInstalledDisplayText(
    summary,
    labels.locale,
    privacy,
    labels.installedUnknown,
    labels.redactedDate,
  );
  ctx.fillStyle = "#7A7C84";
  ctx.font = "600 20px ui-monospace, SFMono-Regular, monospace";
  ctx.fillText(labels.installedEyebrow, 48, rowH * 2 - 150);
  ctx.fillStyle = "#F5F5F7";
  ctx.font =
    '600 54px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(installedStr, 48, rowH * 2 - 86, colW * 2 - 96);
  ctx.fillStyle = "#8E9098";
  ctx.font =
    '400 22px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(
    `${labels.activeDaysLabel}: ${redactText(String(summary.meta.activeDays), privacy)}`,
    48,
    rowH * 2 - 42,
    colW * 2 - 96,
  );

  // Top row KPI tiles
  drawMetric(
    ctx,
    colW * 2 + 40,
    rowH - 80,
    redactText(summary.rhythm.totalMessages.toLocaleString(), privacy),
    labels.messagesLabel,
    colW - 80,
  );
  drawMetric(
    ctx,
    colW * 3 + 40,
    rowH - 80,
    redactText(
      summary.localAutonomy.automationsExecuted.toLocaleString(),
      privacy,
    ),
    labels.automationsLabel,
    colW - 80,
  );
  drawMetric(
    ctx,
    colW * 4 + 40,
    rowH - 80,
    redactText(summary.crew.totalCollaborations.toLocaleString(), privacy),
    labels.collaborationsLabel,
    colW - 80,
  );
  drawMetric(
    ctx,
    colW * 5 + 40,
    rowH - 80,
    formatPeakHourDisplay(summary, labels.locale, privacy),
    labels.peakHourLabel,
    colW - 80,
  );

  // Mid-right Peak Weekday
  drawMetric(
    ctx,
    colW * 4 + 48,
    rowH * 2 - 80,
    formatPeakWeekdayDisplay(summary, labels.peakWeekdayText, privacy),
    labels.peakDayLabel,
    colW * 2 - 96,
  );

  // Mid-left Top Agent & Highlight Thread
  const translation = isLanguage(labels.locale)
    ? getLoadedTranslation(labels.locale)
    : undefined;
  const localizeName = (name: string): string =>
    translation ? agentDisplayName(name, translation.t) : name;
  const topAgentName =
    labels.topAgentName ?? localizeName(summary.crew.topAgents[0]?.name ?? "—");
  ctx.fillStyle = "#7A7C84";
  ctx.font = "600 20px ui-monospace, SFMono-Regular, monospace";
  ctx.fillText(labels.topAgentEyebrow, 48, rowH * 3 - 156);
  ctx.fillStyle = "#F5F5F7";
  ctx.font =
    '600 52px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(
    privacy && topAgentName !== "—" ? labels.redactedAgent : topAgentName,
    48,
    rowH * 3 - 94,
    colW * 2 - 96,
  );
  if (summary.crew.highlightRoom) {
    const roomTitle = privacy
      ? labels.redactedRoom
      : (labels.topRoomTitle ?? localizeName(summary.crew.highlightRoom.title));
    ctx.fillStyle = "#8E9098";
    ctx.font =
      '400 22px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
    ctx.fillText(
      `${labels.topRoomShort}: ${roomTitle}`,
      48,
      rowH * 3 - 48,
      colW * 2 - 96,
    );
  }

  // Bottom row 4 compact KPI tiles (matching Act 5 DOM 1-to-1: Local-first, Best streak, Pace, Night watch)
  drawMetric(
    ctx,
    40,
    rowH * 4 - 80,
    formatLocalPurityDisplay(summary, privacy),
    labels.localPurityLabel,
    colW - 80,
  );
  drawMetric(
    ctx,
    colW + 40,
    rowH * 4 - 80,
    `${redactText(String(summary.meta.longestStreakDays), privacy)} ${labels.streakUnit}`,
    labels.streakLabel,
    colW - 80,
  );
  drawMetric(
    ctx,
    colW * 2 + 40,
    rowH * 4 - 80,
    redactText(
      computeDailyPace(summary.meta.totalEvents, summary.meta.activeDays),
      privacy,
    ),
    labels.dailyPaceLabel,
    colW - 80,
  );
  drawMetric(
    ctx,
    colW * 3 + 40,
    rowH * 4 - 80,
    redactText(
      summary.rhythm.afterHoursAutonomyCount.toLocaleString(),
      privacy,
    ),
    labels.nightWatchLabel,
    colW - 80,
  );

  // Bottom-right Archetype tile
  ctx.fillStyle = "#7A7C84";
  ctx.font = "600 20px ui-monospace, SFMono-Regular, monospace";
  ctx.fillText(labels.archetypeEyebrow, colW * 4 + 48, H - 180);
  ctx.fillStyle = "#F5F5F7";
  ctx.font =
    '600 50px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(labels.archetypeTitle, colW * 4 + 48, H - 118, colW * 2 - 96);
  ctx.fillStyle = "#8E9098";
  ctx.font =
    '400 22px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(labels.archetypeDesc, colW * 4 + 48, H - 72, colW * 2 - 96);

  return copyOrDownloadCanvas(
    canvas,
    `lingerx-wrapped-${summary.meta.year}-archive.png`,
  );
}
