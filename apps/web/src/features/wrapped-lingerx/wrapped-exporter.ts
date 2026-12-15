// High-resolution PNG snapshot (2560x1412) & wallpaper (2560x1440) exporter.
// Zero external dependencies; respects Privacy Blur mode in exported PNGs.

import {
  computeDailyPace,
  formatHourLabel,
  formatInstalledDate,
  redactText,
  type WrappedPaletteId,
  type WrappedSummary,
} from "./wrapped-model";
import type { FlutedRibbonRenderer } from "./wrapped-shaders";

export interface SummaryExportLabels {
  readonly wrappedWord: string;
  readonly installedEyebrow: string;
  readonly messagesLabel: string;
  readonly automationsLabel: string;
  readonly collaborationsLabel: string;
  readonly peakHourLabel: string;
  readonly peakDayLabel: string;
  readonly topAgentEyebrow: string;
  readonly activeDaysLabel: string;
  readonly localPurityLabel: string;
  readonly dailyPaceLabel: string;
  readonly nightWatchLabel: string;
  readonly archetypeEyebrow: string;
  readonly archetypeTitle: string;
  readonly archetypeDesc: string;
  readonly peakWeekdayText: string;
  readonly redactedAgent: string;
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
  renderer: FlutedRibbonRenderer,
  width = 2560,
  height = 1440,
): string {
  return renderer.renderHighResDataURL(width, height);
}

export function downloadWallpaperPng(
  renderer: FlutedRibbonRenderer,
  year: number,
  paletteId: WrappedPaletteId,
): string {
  const dataUrl = renderWallpaperPngDataUrl(renderer, 2560, 1440);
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
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!blob) {
    triggerPngDownload(canvas.toDataURL("image/png"), filename);
    return "downloaded";
  }

  if (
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
      // Clipboard write unavailable; fall back to direct download.
    }
  }
  triggerPngDownload(canvas.toDataURL("image/png"), filename);
  return "downloaded";
}

export async function exportSummarySnapshot({
  summary,
  labels,
  privacy,
  shaderCanvas,
}: {
  readonly summary: WrappedSummary;
  readonly labels: SummaryExportLabels;
  readonly privacy: boolean;
  readonly shaderCanvas: HTMLCanvasElement | null;
}): Promise<"copied" | "downloaded"> {
  const W = 2560;
  const H = 1412;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "downloaded";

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

  // Center Medallion Copy
  ctx.textAlign = "center";
  ctx.fillStyle = "#FFFFFF";
  ctx.font =
    '600 72px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText("LingerX", W / 2, rowH * 2 + 16);
  ctx.fillStyle = "#C2C3CC";
  ctx.fillText(labels.wrappedWord, W / 2, rowH * 2 + 96);
  ctx.fillStyle = "rgba(255,255,255,0.16)";
  drawRoundedRect(ctx, W / 2 - 72, rowH * 2 + 132, 144, 46, 23);
  ctx.fill();
  ctx.fillStyle = "#F5F5F7";
  ctx.font = "600 22px ui-monospace, SFMono-Regular, monospace";
  const periodPill =
    summary.meta.period === "30d" ? "30 DAYS" : String(summary.meta.year);
  ctx.fillText(periodPill, W / 2, rowH * 2 + 163);
  ctx.textAlign = "left";

  // Top-left Installed Date block
  const installed = formatInstalledDate(
    summary.meta.installedAt ?? undefined,
    labels.locale,
  );
  const installedStr = privacy
    ? labels.redactedDate
    : installed
      ? `${installed.primary} ${installed.secondary}`
      : `${summary.meta.activeDays}`;
  ctx.fillStyle = "#7A7C84";
  ctx.font = "600 20px ui-monospace, SFMono-Regular, monospace";
  ctx.fillText(labels.installedEyebrow, 48, rowH * 2 - 150);
  ctx.fillStyle = "#F5F5F7";
  ctx.font =
    '600 54px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(installedStr, 48, rowH * 2 - 86, colW * 2 - 96);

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
    summary.meta.coverage.hasMessages
      ? formatHourLabel(summary.rhythm.peakHour, labels.locale)
      : "—",
    labels.peakHourLabel,
    colW - 80,
  );

  // Mid-right Peak Weekday
  drawMetric(
    ctx,
    colW * 4 + 48,
    rowH * 2 - 80,
    summary.meta.coverage.hasMessages ? labels.peakWeekdayText : "—",
    labels.peakDayLabel,
    colW * 2 - 96,
  );

  // Mid-left Top Agent
  const topAgentName = summary.crew.topAgents[0]?.name ?? "—";
  ctx.fillStyle = "#7A7C84";
  ctx.font = "600 20px ui-monospace, SFMono-Regular, monospace";
  ctx.fillText(labels.topAgentEyebrow, 48, rowH * 3 - 148);
  ctx.fillStyle = "#F5F5F7";
  ctx.font =
    '600 52px -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif';
  ctx.fillText(
    privacy && topAgentName !== "—" ? labels.redactedAgent : topAgentName,
    48,
    rowH * 3 - 86,
    colW * 2 - 96,
  );

  // Bottom row 4 compact KPI tiles
  drawMetric(
    ctx,
    40,
    rowH * 4 - 80,
    redactText(String(summary.meta.activeDays), privacy),
    labels.activeDaysLabel,
    colW - 80,
  );
  drawMetric(
    ctx,
    colW + 40,
    rowH * 4 - 80,
    summary.meta.coverage.hasModelUsage
      ? `${Math.round(summary.localAutonomy.localRatio * 100)}%`
      : "—",
    labels.localPurityLabel,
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
    redactText(String(summary.rhythm.afterHoursAutonomyCount), privacy),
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
