import type { LifeTicket, LifeTicketStampKind } from "./queries";

export interface TicketExportLabels {
  activeDays: string;
  pocketNotes: string;
  meetings: string;
  finished: string;
  selectedLines: string;
  emptyHighlights: string;
  reflectionLabel: string;
  footer: string;
  sampleWatermark: string;
  redactedBadge: string;
  unmaskedBadge: string;
  sourceLabel: (
    kind: LifeTicket["highlights"][number]["source_kind"],
  ) => string;
}

interface PaperPalette {
  backdrop: string;
  paper: string;
  paperEdge: string;
  ink: string;
  muted: string;
  rule: string;
  pillBg: string;
  pillText: string;
  stamp: Record<LifeTicketStampKind, string>;
}

const LIGHT_PALETTE: PaperPalette = {
  backdrop: "#EDE6D8",
  ink: "#1A1816",
  muted: "#5C5347",
  paper: "#FAF6EE",
  paperEdge: "#CBBFA9",
  pillBg: "#EFE8DA",
  pillText: "#3E372E",
  rule: "#C8BBA4",
  stamp: {
    archive: "#47525E",
    compass: "#2B4B7C",
    lantern: "#8A5A10",
    paper: "#5C5347",
    spark: "#9A3B26",
    sprout: "#255B3D",
  },
};

const DARK_PALETTE: PaperPalette = {
  backdrop: "#141210",
  ink: "#F2EFE9",
  muted: "#B5ACA0",
  paper: "#1E1C1A",
  paperEdge: "#474038",
  pillBg: "#2B2723",
  pillText: "#DFD8CE",
  rule: "#474038",
  stamp: {
    archive: "#A9B4C0",
    compass: "#8EB4E6",
    lantern: "#E2B565",
    paper: "#B5ACA0",
    spark: "#E68F75",
    sprout: "#7BC49A",
  },
};

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = Array.from(text.trim());
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = "";
  for (const ch of words) {
    if (ch === "\n") {
      lines.push(current.trim());
      current = "";
      if (lines.length >= maxLines) break;
      continue;
    }
    const next = current + ch;
    if (ctx.measureText(next).width > maxWidth && current.length > 0) {
      // Backtrack to the last ASCII space for clean English word wrapping.
      const lastSpace = current.lastIndexOf(" ");
      if (lastSpace > current.length * 0.45 && /[A-Za-z0-9]/.test(ch)) {
        lines.push(current.slice(0, lastSpace).trim());
        current = current.slice(lastSpace + 1) + ch;
      } else {
        lines.push(current.trim());
        current = ch.trimStart();
      }
      if (lines.length >= maxLines) break;
    } else {
      current = next;
    }
  }
  if (lines.length < maxLines && current.trim()) {
    lines.push(current.trim());
  } else if (lines.length === maxLines && current.trim()) {
    const tail = lines[maxLines - 1] ?? "";
    lines[maxLines - 1] =
      `${tail.replace(/[.\s…]+$/u, "").slice(0, Math.max(1, tail.length - 1))}…`;
  }
  return lines;
}

function drawScallopedTicketPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  toothRadius: number,
  waistY: number,
) {
  const count = Math.max(8, Math.floor(w / (toothRadius * 3)));
  const step = w / count;
  ctx.beginPath();
  ctx.moveTo(x, y);
  for (let i = 0; i < count; i++) {
    const cx = x + step * (i + 0.5);
    ctx.lineTo(cx - toothRadius, y);
    ctx.arc(cx, y, toothRadius, Math.PI, 0, true);
  }
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, waistY - 12);
  ctx.arc(x + w, waistY, 12, -Math.PI / 2, Math.PI / 2, true);
  ctx.lineTo(x + w, y + h);
  for (let i = count - 1; i >= 0; i--) {
    const cx = x + step * (i + 0.5);
    ctx.lineTo(cx + toothRadius, y + h);
    ctx.arc(cx, y + h, toothRadius, 0, Math.PI, true);
  }
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, waistY + 12);
  ctx.arc(x, waistY, 12, Math.PI / 2, -Math.PI / 2, true);
  ctx.closePath();
}

function drawStampGlyph(
  ctx: CanvasRenderingContext2D,
  kind: LifeTicketStampKind,
) {
  ctx.save();
  // Mirror StampEmblem 56x56 SVG geometry centered inside the r=31 canvas ring.
  ctx.translate(0, -5);
  ctx.scale(1.42, 1.42);
  ctx.translate(-28, -24.5);
  ctx.lineWidth = 1.55;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (kind) {
    case "compass":
      ctx.beginPath();
      ctx.arc(28, 24.5, 8.2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(28, 18.2);
      ctx.lineTo(30.8, 24.5);
      ctx.lineTo(28, 30.8);
      ctx.lineTo(25.2, 24.5);
      ctx.closePath();
      ctx.save();
      ctx.globalAlpha *= 0.24;
      ctx.fill();
      ctx.restore();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(28, 24.5, 1.15, 0, Math.PI * 2);
      ctx.fill();
      break;
    case "lantern":
      ctx.beginPath();
      ctx.moveTo(24, 16.5);
      ctx.lineTo(32, 16.5);
      ctx.moveTo(28, 18.5);
      ctx.lineTo(28, 31);
      ctx.moveTo(24.5, 33.2);
      ctx.lineTo(31.5, 33.2);
      ctx.moveTo(18.5, 24.5);
      ctx.lineTo(20.3, 24.5);
      ctx.moveTo(35.7, 24.5);
      ctx.lineTo(37.5, 24.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(22.75, 18.5, 10.5, 12.5, 4.2);
      ctx.stroke();
      break;
    case "sprout":
      ctx.beginPath();
      ctx.moveTo(28, 33.2);
      ctx.lineTo(28, 22.4);
      ctx.moveTo(22.5, 33.2);
      ctx.lineTo(33.5, 33.2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(28, 26.5);
      ctx.bezierCurveTo(23.2, 26.5, 20.4, 23.8, 20.4, 20);
      ctx.bezierCurveTo(24.3, 20, 27.2, 22, 28, 26.5);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(28, 24.2);
      ctx.bezierCurveTo(32.4, 24.2, 35, 21.8, 35, 18.4);
      ctx.bezierCurveTo(31.4, 18.4, 28.8, 20.2, 28, 24.2);
      ctx.closePath();
      ctx.stroke();
      break;
    case "archive":
      ctx.beginPath();
      ctx.roundRect(19.75, 17.5, 16.5, 4.2, 1);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(21.2, 21.7);
      ctx.lineTo(34.8, 21.7);
      ctx.lineTo(34.8, 31.3);
      ctx.quadraticCurveTo(34.8, 32.7, 33.4, 32.7);
      ctx.lineTo(22.6, 32.7);
      ctx.quadraticCurveTo(21.2, 32.7, 21.2, 31.3);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(25.4, 26.4);
      ctx.lineTo(30.6, 26.4);
      ctx.stroke();
      break;
    case "spark":
      ctx.beginPath();
      ctx.moveTo(28, 16);
      ctx.lineTo(30.1, 22.4);
      ctx.lineTo(36.5, 24.5);
      ctx.lineTo(30.1, 26.6);
      ctx.lineTo(28, 33);
      ctx.lineTo(25.9, 26.6);
      ctx.lineTo(19.5, 24.5);
      ctx.lineTo(25.9, 22.4);
      ctx.closePath();
      ctx.save();
      ctx.globalAlpha *= 0.18;
      ctx.fill();
      ctx.restore();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(35.5, 18.3, 1, 0, Math.PI * 2);
      ctx.fill();
      break;
    case "paper":
    default:
      ctx.beginPath();
      ctx.moveTo(21.5, 16.8);
      ctx.lineTo(31, 16.8);
      ctx.lineTo(34.5, 20.3);
      ctx.lineTo(34.5, 32.8);
      ctx.lineTo(21.5, 32.8);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(31, 16.8);
      ctx.lineTo(31, 20.3);
      ctx.lineTo(34.5, 20.3);
      ctx.moveTo(24.2, 24);
      ctx.lineTo(31.4, 24);
      ctx.moveTo(24.2, 27.6);
      ctx.lineTo(29.6, 27.6);
      ctx.stroke();
      break;
  }

  ctx.restore();
}

function drawStampSeal(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  color: string,
  monthCode: string,
  kind: LifeTicketStampKind,
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-0.14);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.88;

  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(0, 0, 38, 0, Math.PI * 2);
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.arc(0, 0, 31, 0, Math.PI * 2);
  ctx.stroke();

  drawStampGlyph(ctx, kind);

  ctx.font = "600 8.5px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(monthCode, 0, 17.5);
  ctx.restore();
}

/**
 * Renders one monthly ticket stub onto an offscreen 2x HiDPI canvas and returns
 * a PNG Blob. Zero external images or network requests are used.
 */
export async function renderTicketStubPngBlob(
  ticket: LifeTicket,
  labels: TicketExportLabels,
  isDark: boolean,
): Promise<Blob> {
  const palette = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  const scale = 2;
  const cardW = 620;
  const marginX = 48;
  const marginY = 48;
  const width = cardW + marginX * 2;

  const safeHighlights = Array.isArray(ticket.highlights)
    ? ticket.highlights
    : [];
  const safeFlippedNote =
    typeof ticket.flipped_note === "string" ? ticket.flipped_note : "";
  const safeStats = ticket.stats_json;
  const shownHighlights = safeHighlights.slice(0, 6);
  const reflectionExtra = safeFlippedNote.trim() ? 92 : 0;
  const highlightH = Math.max(96, shownHighlights.length * 64);
  const cardH = 336 + highlightH + reflectionExtra + 66;
  const height = cardH + marginY * 2;

  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D context is unavailable.");
  }
  ctx.scale(scale, scale);

  // Outer warm archival desk backdrop.
  ctx.fillStyle = palette.backdrop;
  ctx.fillRect(0, 0, width, height);

  const waistY = marginY + 188;
  ctx.save();
  ctx.shadowColor = isDark ? "rgba(0,0,0,0.5)" : "rgba(26,24,22,0.12)";
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 10;
  drawScallopedTicketPath(ctx, marginX, marginY, cardW, cardH, 6, waistY);
  ctx.fillStyle = palette.paper;
  ctx.fill();
  ctx.restore();

  drawScallopedTicketPath(ctx, marginX, marginY, cardW, cardH, 6, waistY);
  ctx.strokeStyle = palette.paperEdge;
  ctx.lineWidth = 1.25;
  ctx.stroke();

  const innerX = marginX + 38;
  const innerW = cardW - 76;

  // Serial header & badge.
  ctx.fillStyle = palette.muted;
  ctx.font = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "top";
  ctx.fillText(
    `${ticket.serial_no}  ·  ${ticket.month_key}`,
    innerX,
    marginY + 34,
  );

  const badgeLabel = ticket.is_sample
    ? labels.sampleWatermark
    : ticket.redacted
      ? labels.redactedBadge
      : labels.unmaskedBadge;
  ctx.font = "600 11px -apple-system, BlinkMacSystemFont, sans-serif";
  const badgeW = ctx.measureText(badgeLabel).width + 18;
  ctx.fillStyle = palette.pillBg;
  ctx.beginPath();
  ctx.roundRect(innerX, marginY + 58, badgeW, 22, 11);
  ctx.fill();
  ctx.fillStyle = palette.pillText;
  ctx.fillText(badgeLabel, innerX + 9, marginY + 63);

  // Stamp seal on right.
  const stampColor = palette.stamp[ticket.stamp_kind] ?? palette.muted;
  drawStampSeal(
    ctx,
    marginX + cardW - 74,
    marginY + 86,
    stampColor,
    ticket.month_key.replace("-", "."),
    ticket.stamp_kind,
  );

  // Title & subtitle.
  ctx.fillStyle = palette.ink;
  ctx.font = "600 24px -apple-system, BlinkMacSystemFont, sans-serif";
  const titleLines = wrapCanvasText(ctx, ticket.title, innerW - 112, 2);
  let cursorY = marginY + 94;
  for (const line of titleLines) {
    ctx.fillText(line, innerX, cursorY);
    cursorY += 30;
  }

  ctx.fillStyle = palette.muted;
  ctx.font = "400 13px -apple-system, BlinkMacSystemFont, sans-serif";
  const subLines = wrapCanvasText(ctx, ticket.subtitle, innerW - 112, 2);
  for (const line of subLines) {
    ctx.fillText(line, innerX, cursorY + 2);
    cursorY += 19;
  }

  // Dashed waist tear line.
  ctx.save();
  ctx.strokeStyle = palette.rule;
  ctx.lineWidth = 1.25;
  ctx.setLineDash([6, 5]);
  ctx.beginPath();
  ctx.moveTo(marginX + 18, waistY);
  ctx.lineTo(marginX + cardW - 18, waistY);
  ctx.stroke();
  ctx.restore();

  // 4-column monospace receipt counters.
  const stats = [
    {
      label: labels.activeDays,
      value: String(safeStats?.active_days ?? 0),
    },
    {
      label: labels.pocketNotes,
      value: String(safeStats?.pocket_notes ?? 0),
    },
    { label: labels.meetings, value: String(safeStats?.meetings ?? 0) },
    {
      label: labels.finished,
      value: String(
        (safeStats?.tasks_resolved ?? 0) + (safeStats?.tracking_done ?? 0),
      ),
    },
  ];
  const colW = innerW / stats.length;
  const statsY = waistY + 28;
  stats.forEach((stat, idx) => {
    const x = innerX + idx * colW;
    ctx.fillStyle = palette.ink;
    ctx.font = "600 26px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(stat.value, x, statsY);
    ctx.fillStyle = palette.muted;
    ctx.font = "500 11px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillText(stat.label, x, statsY + 34);
  });

  // Thin divider above highlights.
  const listTop = statsY + 68;
  ctx.strokeStyle = palette.rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(innerX, listTop);
  ctx.lineTo(innerX + innerW, listTop);
  ctx.stroke();

  ctx.fillStyle = palette.muted;
  ctx.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText(labels.selectedLines.toUpperCase(), innerX, listTop + 16);

  let rowY = listTop + 42;
  if (shownHighlights.length === 0) {
    ctx.fillStyle = palette.muted;
    ctx.font = "400 13px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.fillText(labels.emptyHighlights, innerX, rowY + 6);
  } else {
    for (const h of shownHighlights) {
      ctx.fillStyle = palette.muted;
      ctx.font = "500 11px ui-monospace, SFMono-Regular, Menlo, monospace";
      const meta = `${h.source_date}  ·  ${labels.sourceLabel(h.source_kind)}`;
      ctx.fillText(meta, innerX, rowY);

      ctx.fillStyle = palette.ink;
      ctx.font = "400 13.5px -apple-system, BlinkMacSystemFont, sans-serif";
      const hLines = wrapCanvasText(ctx, h.text, innerW, 2);
      hLines.forEach((ln, lineIdx) => {
        ctx.fillText(ln, innerX, rowY + 17 + lineIdx * 18);
      });
      rowY += 62;
    }
  }

  // Optional back-of-stub reflection quote.
  if (safeFlippedNote.trim()) {
    const noteY = marginY + cardH - 66 - 78;
    ctx.fillStyle = palette.pillBg;
    ctx.beginPath();
    ctx.roundRect(innerX, noteY, innerW, 64, 8);
    ctx.fill();
    ctx.fillStyle = palette.muted;
    ctx.font = "600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(labels.reflectionLabel.toUpperCase(), innerX + 14, noteY + 12);
    ctx.fillStyle = palette.ink;
    ctx.font = "400 12.5px -apple-system, BlinkMacSystemFont, sans-serif";
    const noteLines = wrapCanvasText(ctx, ticket.flipped_note, innerW - 28, 2);
    noteLines.forEach((ln, idx) => {
      ctx.fillText(ln, innerX + 14, noteY + 29 + idx * 16);
    });
  }

  // Footer seal line.
  const footerY = marginY + cardH - 42;
  ctx.strokeStyle = palette.rule;
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  ctx.moveTo(innerX, footerY - 12);
  ctx.lineTo(innerX + innerW, footerY - 12);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = palette.muted;
  ctx.font = "500 11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText(labels.footer, innerX, footerY);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      // Release transient HiDPI backing store immediately once PNG bytes exist.
      canvas.width = 0;
      canvas.height = 0;
      if (!blob) {
        reject(new Error("Canvas PNG encoding returned empty blob."));
        return;
      }
      resolve(blob);
    }, "image/png");
  });
}

export function triggerBlobDownload(blob: Blob, filename: string) {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "-");
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = safeName;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
