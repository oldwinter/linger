import { geoCircle, geoGraticule10, geoOrthographic, geoPath } from "d3-geo";

import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import {
  computeSubsolarPoint,
  formatCoordinates,
  formatCountryName,
} from "./geo-math";
import { stationClock } from "./station-clock";
import type { WorldRadioResolvedGlobeTheme, WorldRadioStation } from "./types";
import {
  getFibonacciLandDots,
  loadWorldRadioAtlas,
  type WorldRadioAtlasData,
} from "./world-radio-atlas";
import { WORLD_RADIO_THEME_PALETTES } from "./world-radio-themes";

export type WorldRadioPostcardFormat = "landscape" | "portrait";

export interface WorldRadioPostcardOptions {
  readonly station: WorldRadioStation;
  readonly theme: WorldRadioResolvedGlobeTheme;
  readonly format: WorldRadioPostcardFormat;
  readonly exploredCountriesCount: number;
  readonly icyTitle?: string | null;
  readonly weatherLabel?: string | null;
  readonly locale?: string;
  readonly now?: Date;
}

export const POSTCARD_DIMENSIONS: Readonly<
  Record<
    WorldRadioPostcardFormat,
    { readonly width: number; readonly height: number }
  >
> = {
  landscape: { width: 1_200, height: 630 },
  portrait: { width: 1_080, height: 1_350 },
};

function createPaperGrainCanvas(
  size = 128,
  isDark = false,
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const tile = document.createElement("canvas");
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext("2d");
  if (!tctx) return null;
  const img = tctx.createImageData(size, size);
  const data = img.data;
  // Deterministic linear-congruential pseudo-random noise (~2.5% subtle grain).
  let seed = 1337;
  for (let i = 0; i < data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const v = isDark ? 255 : 24;
    const alpha = Math.floor(((seed >>> 24) / 255) * 7); // ~0..2.7% opacity
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
    data[i + 3] = alpha;
  }
  tctx.putImageData(img, 0, 0);
  return tile;
}

function drawArcText(
  ctx: CanvasRenderingContext2D,
  text: string,
  cx: number,
  cy: number,
  radius: number,
  startAngle: number,
  endAngle: number,
  bottom = false,
): void {
  const chars = [...text];
  if (chars.length === 0) return;
  const totalAngle = endAngle - startAngle;
  const step = chars.length > 1 ? totalAngle / (chars.length - 1) : 0;
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i < chars.length; i += 1) {
    const angle = startAngle + i * step;
    ctx.save();
    ctx.translate(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius);
    ctx.rotate(bottom ? angle - Math.PI / 2 : angle + Math.PI / 2);
    ctx.fillText(chars[i]!, 0, 0);
    ctx.restore();
  }
  ctx.restore();
}

export interface WorldRadioPostcardCopy {
  readonly isZh: boolean;
  readonly sealTop: string;
  readonly sealBottom: string;
  readonly dispatchLabel: string;
  readonly footerAttribution: string;
}

// Repository source files are English-only; Simplified Chinese postcard copy uses \uXXXX escapes.
export function formatWorldRadioPostcardCopy(
  locale: string | undefined,
  exploredCountriesCount: number,
  dateStamp: string | null,
): WorldRadioPostcardCopy {
  const isZh = (locale ?? "").trim().toLowerCase().startsWith("zh");
  const count = Math.max(1, Math.floor(exploredCountriesCount));
  const stamp = dateStamp ? ` \u00b7 ${dateStamp}` : "";
  if (isZh) {
    return {
      isZh: true,
      sealTop: "LingerX \u00b7 \u8fdc\u65b9\u7535\u6ce2",
      sealBottom: `\u5df2\u62b5\u8fbe ${count} \u56fd${stamp}`,
      dispatchLabel: "\u8fdc\u65b9\u7535\u6ce2\u90ae\u6233",
      footerAttribution: "LingerX \u00b7 \u8fdc\u65b9\u7535\u6ce2\u56fe\u96c6",
    };
  }
  const unit = count === 1 ? "COUNTRY" : "COUNTRIES";
  return {
    isZh: false,
    sealTop: "LINGERX WORLD RADIO",
    sealBottom: `${count} ${unit}${stamp}`,
    dispatchLabel: "ARCHIVAL DISPATCH",
    footerAttribution: "LINGERX \u00b7 WORLD RADIO ATLAS",
  };
}

function drawSpecimenSeal(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  copy: WorldRadioPostcardCopy,
  strokeColor: string,
): void {
  ctx.save();
  ctx.strokeStyle = strokeColor;
  ctx.fillStyle = strokeColor;

  // Outer & inner architectural seal rings
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.lineWidth = 0.75;
  ctx.beginPath();
  ctx.arc(cx, cy, radius - 5, 0, Math.PI * 2);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy, radius - 22, 0, Math.PI * 2);
  ctx.stroke();

  // Centered minimal meridian glyph
  ctx.lineWidth = 0.85;
  ctx.beginPath();
  ctx.arc(cx, cy, 11, 0, Math.PI * 2);
  ctx.moveTo(cx - 11, cy);
  ctx.lineTo(cx + 11, cy);
  ctx.moveTo(cx, cy - 11);
  ctx.lineTo(cx, cy + 11);
  ctx.stroke();

  ctx.font = copy.isZh
    ? '500 8px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif'
    : "500 8.5px ui-monospace, SFMono-Regular, Menlo, monospace";
  drawArcText(
    ctx,
    copy.sealTop,
    cx,
    cy,
    radius - 13.5,
    -Math.PI * 0.84,
    -Math.PI * 0.16,
    false,
  );
  drawArcText(
    ctx,
    copy.sealBottom,
    cx,
    cy,
    radius - 13.5,
    Math.PI * 0.81,
    Math.PI * 0.19,
    true,
  );
  ctx.restore();
}

function drawGlobeOnContext(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  station: WorldRadioStation,
  theme: WorldRadioResolvedGlobeTheme,
  atlas: WorldRadioAtlasData | null,
  now: Date,
): void {
  const palette = WORLD_RADIO_THEME_PALETTES[theme];
  const rotLon = -station.lon;
  const rotLat = Math.max(-72, Math.min(72, -station.lat));
  const projection = geoOrthographic()
    .translate([cx, cy])
    .scale(radius)
    .rotate([rotLon, rotLat, 0])
    .clipAngle(90);
  const path = geoPath(projection, ctx);

  const grad = ctx.createRadialGradient(
    cx - radius * 0.25,
    cy - radius * 0.25,
    radius * 0.1,
    cx,
    cy,
    radius,
  );
  grad.addColorStop(0, palette.oceanCenter);
  grad.addColorStop(1, palette.oceanEdge);

  ctx.beginPath();
  path({ type: "Sphere" });
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.save();
  ctx.beginPath();
  path({ type: "Sphere" });
  ctx.clip();

  ctx.beginPath();
  path(geoGraticule10());
  ctx.strokeStyle = palette.graticule;
  ctx.lineWidth = 0.75;
  ctx.stroke();

  const sun = computeSubsolarPoint(now);
  if (atlas) {
    if (theme === "dotscape-glass") {
      ctx.beginPath();
      path(atlas.countriesCollection);
      ctx.strokeStyle = palette.landStroke;
      ctx.lineWidth = 0.6;
      ctx.stroke();

      const dots = getFibonacciLandDots(atlas);
      ctx.fillStyle = palette.landDotDay;
      for (const [lon, lat] of dots) {
        const p = projection([lon, lat]);
        if (!p) continue;
        ctx.fillRect(p[0] - 0.8, p[1] - 0.8, 1.6, 1.6);
      }
    } else {
      ctx.beginPath();
      path(atlas.countriesCollection);
      ctx.fillStyle = palette.landFill;
      ctx.fill();
      ctx.strokeStyle = palette.landStroke;
      ctx.lineWidth = 0.85;
      ctx.stroke();
    }
  }

  const antipodeLon = ((((sun.lon + 180 + 180) % 360) + 360) % 360) - 180;
  const nightPoly = geoCircle().center([antipodeLon, -sun.lat]).radius(90)();
  ctx.beginPath();
  path(nightPoly);
  ctx.fillStyle = palette.nightOverlay;
  ctx.fill();
  ctx.strokeStyle = palette.terminatorStroke;
  ctx.lineWidth = 1;
  ctx.stroke();

  const pin = projection([station.lon, station.lat]);
  if (pin) {
    // Precision cartographic crosshair ticks around active station beacon
    ctx.beginPath();
    ctx.arc(pin[0], pin[1], 18, 0, Math.PI * 2);
    ctx.strokeStyle = palette.reticleStroke;
    ctx.lineWidth = 0.9;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(pin[0] - 24, pin[1]);
    ctx.lineTo(pin[0] - 15, pin[1]);
    ctx.moveTo(pin[0] + 15, pin[1]);
    ctx.lineTo(pin[0] + 24, pin[1]);
    ctx.moveTo(pin[0], pin[1] - 24);
    ctx.lineTo(pin[0], pin[1] - 15);
    ctx.moveTo(pin[0], pin[1] + 15);
    ctx.lineTo(pin[0], pin[1] + 24);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(pin[0], pin[1], 10, 0, Math.PI * 2);
    ctx.strokeStyle = palette.activeRing;
    ctx.lineWidth = 1.25;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(pin[0], pin[1], 4.5, 0, Math.PI * 2);
    ctx.fillStyle = palette.activeDot;
    ctx.fill();
  }

  ctx.restore();

  ctx.beginPath();
  path({ type: "Sphere" });
  ctx.strokeStyle = palette.rimStroke;
  ctx.lineWidth = 1.25;
  ctx.stroke();
}

function truncateCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  // Search by whole graphemes. UTF-16 length is an upper bound on their count.
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const prefix = sliceUnicodeCodePoints(text, mid);
    if (ctx.measureText(`${prefix}\u2026`).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return `${sliceUnicodeCodePoints(text, low)}\u2026`;
}

/**
 * Renders a high-DPI 2x Canvas2D archival travel postcard (Landscape 1200x630
 * or Portrait 1080x1350) with live globe crop, astronomical terminator,
 * editorial typography, circular Exploration Specimen Seal, and 2.5% paper grain.
 */
interface WorldRadioPostcardHandlersForTest {
  readonly exportPostcardPngBlob?: typeof exportPostcardPngBlob;
  readonly postcardFilename?: typeof postcardFilename;
  readonly renderWorldRadioPostcard?: typeof renderWorldRadioPostcard;
}

let postcardHandlersForTest: WorldRadioPostcardHandlersForTest | null = null;

export function setWorldRadioPostcardHandlersForTest(
  handlers: WorldRadioPostcardHandlersForTest | null,
): void {
  postcardHandlersForTest = handlers;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    postcardHandlersForTest = null;
  });
}

export async function renderWorldRadioPostcard(
  canvas: HTMLCanvasElement,
  options: WorldRadioPostcardOptions,
): Promise<void> {
  if (
    import.meta.env.MODE === "test" &&
    postcardHandlersForTest?.renderWorldRadioPostcard
  ) {
    return postcardHandlersForTest.renderWorldRadioPostcard(canvas, options);
  }
  const { width, height } = POSTCARD_DIMENSIONS[options.format];
  const dpr = 2;
  canvas.width = width * dpr;
  canvas.height = height * dpr;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const atlas = await loadWorldRadioAtlas().catch(() => null);
  const now = options.now ?? new Date();
  const palette = WORLD_RADIO_THEME_PALETTES[options.theme];
  const localClock = stationClock(options.station, now, options.locale);
  if (localClock) canvas.setAttribute("aria-description", localClock.label);
  else canvas.removeAttribute("aria-description");
  const coordsText = formatCoordinates(
    options.station.lat,
    options.station.lon,
  );
  const countryName = formatCountryName(
    options.station.countryCode,
    options.locale ?? "en",
  );
  const copy = formatWorldRadioPostcardCopy(
    options.locale,
    options.exploredCountriesCount,
    localClock?.dateStamp ?? null,
  );
  const sansFont = copy.isZh
    ? '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Geist Variable", system-ui, sans-serif'
    : '"Geist Variable", system-ui, sans-serif';
  const metaFont = copy.isZh
    ? '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", ui-monospace, SFMono-Regular, Menlo, monospace'
    : "ui-monospace, SFMono-Regular, Menlo, monospace";

  ctx.save();
  ctx.scale(dpr, dpr);

  // Background paper / obsidian stage
  const bgGrad = ctx.createRadialGradient(
    width * 0.65,
    height * 0.45,
    40,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.78,
  );
  bgGrad.addColorStop(0, palette.stageVignette);
  bgGrad.addColorStop(1, palette.stageBg);
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // Outer archival border hairline + subtle observatory corner registration marks
  ctx.strokeStyle = palette.rimStroke;
  ctx.lineWidth = 1;
  ctx.strokeRect(24, 24, width - 48, height - 48);

  const mk = 10;
  const inset = 30;
  ctx.strokeStyle = palette.reticleStroke;
  ctx.lineWidth = 1;
  ctx.beginPath();
  // Top-left
  ctx.moveTo(inset, inset + mk);
  ctx.lineTo(inset, inset);
  ctx.lineTo(inset + mk, inset);
  // Top-right
  ctx.moveTo(width - inset - mk, inset);
  ctx.lineTo(width - inset, inset);
  ctx.lineTo(width - inset, inset + mk);
  // Bottom-left
  ctx.moveTo(inset, height - inset - mk);
  ctx.lineTo(inset, height - inset);
  ctx.lineTo(inset + mk, height - inset);
  // Bottom-right
  ctx.moveTo(width - inset - mk, height - inset);
  ctx.lineTo(width - inset, height - inset);
  ctx.lineTo(width - inset, height - inset - mk);
  ctx.stroke();

  if (options.format === "landscape") {
    // Right-hand hero orthographic globe
    drawGlobeOnContext(
      ctx,
      width - 310,
      height / 2,
      235,
      options.station,
      options.theme,
      atlas,
      now,
    );

    // Left editorial column
    const leftX = 68;
    const colWidth = 530;

    // Eyebrow ISO keycap + country
    ctx.strokeStyle = palette.rimStroke;
    ctx.lineWidth = 1;
    ctx.strokeRect(leftX, 66, 38, 24);
    ctx.fillStyle = palette.ink;
    ctx.font = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(options.station.countryCode, leftX + 19, 78);

    ctx.textAlign = "left";
    ctx.fillStyle = palette.inkMuted;
    ctx.font = `500 13px ${sansFont}`;
    ctx.fillText(
      `${copy.isZh ? countryName : countryName.toUpperCase()}  \u00b7  ${coordsText}`,
      leftX + 52,
      78,
    );

    // City headline (Roboto Slab 300)
    ctx.fillStyle = palette.ink;
    ctx.font = '300 64px "Roboto Slab Variable", Georgia, serif';
    ctx.textBaseline = "alphabetic";
    ctx.fillText(
      truncateCanvasText(ctx, options.station.city, colWidth),
      leftX,
      196,
    );

    // Station name
    ctx.font = '500 22px "Geist Variable", system-ui, sans-serif';
    ctx.fillStyle = palette.ink;
    ctx.fillText(
      truncateCanvasText(ctx, options.station.name, colWidth),
      leftX,
      244,
    );

    // Live ICY StreamTitle if present
    if (options.icyTitle) {
      ctx.font = '400 16px "Geist Variable", system-ui, sans-serif';
      ctx.fillStyle = palette.inkMuted;
      ctx.fillText(
        truncateCanvasText(ctx, options.icyTitle, colWidth),
        leftX,
        278,
      );
    }

    // Hairline rule
    ctx.beginPath();
    const ruleY = localClock ? 330 : options.icyTitle ? 312 : 272;
    ctx.moveTo(leftX, ruleY);
    ctx.lineTo(leftX + colWidth, ruleY);
    ctx.strokeStyle = palette.rimStroke;
    ctx.lineWidth = 1;
    ctx.stroke();

    // Telemetry strip: local clock + weather + bitrate
    ctx.font = "500 32px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = palette.ink;
    if (localClock) ctx.fillText(localClock.text, leftX, 386);

    ctx.font = `400 13px ${metaFont}`;
    ctx.fillStyle = palette.inkMuted;
    const telemetry = [
      options.weatherLabel,
      `${options.station.bitrate} kbps ${options.station.codec}`,
      copy.dispatchLabel,
    ]
      .filter(Boolean)
      .join("  \u00b7  ");
    ctx.fillText(telemetry, leftX, localClock ? 418 : ruleY + 38);

    // Circular Exploration Specimen Seal bottom-left
    drawSpecimenSeal(
      ctx,
      leftX + 62,
      height - 108,
      54,
      copy,
      palette.sealStroke,
    );

    // Subtle footer attribution
    ctx.font = `400 11px ${metaFont}`;
    ctx.fillStyle = palette.inkMuted;
    ctx.fillText(copy.footerAttribution, leftX + 140, height - 104);
  } else {
    // Portrait 1080x1350 archival poster layout
    drawGlobeOnContext(
      ctx,
      width / 2,
      465,
      365,
      options.station,
      options.theme,
      atlas,
      now,
    );

    const leftX = 76;
    const colWidth = width - 152;

    // Top-left eyebrow
    ctx.strokeStyle = palette.rimStroke;
    ctx.lineWidth = 1;
    ctx.strokeRect(leftX, 62, 42, 26);
    ctx.fillStyle = palette.ink;
    ctx.font = "600 13px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(options.station.countryCode, leftX + 21, 75);

    ctx.textAlign = "left";
    ctx.fillStyle = palette.inkMuted;
    ctx.font = `500 14px ${sansFont}`;
    ctx.fillText(
      `${copy.isZh ? countryName : countryName.toUpperCase()}  \u00b7  ${coordsText}`,
      leftX + 56,
      75,
    );

    // Hairline divider beneath globe
    ctx.beginPath();
    ctx.moveTo(leftX, 888);
    ctx.lineTo(width - leftX, 888);
    ctx.strokeStyle = palette.rimStroke;
    ctx.lineWidth = 1;
    ctx.stroke();

    // City headline
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = palette.ink;
    ctx.font = '300 76px "Roboto Slab Variable", Georgia, serif';
    ctx.fillText(
      truncateCanvasText(ctx, options.station.city, colWidth),
      leftX,
      982,
    );

    ctx.font = '500 26px "Geist Variable", system-ui, sans-serif';
    ctx.fillText(
      truncateCanvasText(ctx, options.station.name, colWidth),
      leftX,
      1034,
    );

    if (options.icyTitle) {
      ctx.font = '400 19px "Geist Variable", system-ui, sans-serif';
      ctx.fillStyle = palette.inkMuted;
      ctx.fillText(
        truncateCanvasText(ctx, options.icyTitle, colWidth),
        leftX,
        1074,
      );
    }

    ctx.font = "500 42px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = palette.ink;
    if (localClock) ctx.fillText(localClock.text, leftX, 1172);

    ctx.font = `400 15px ${metaFont}`;
    ctx.fillStyle = palette.inkMuted;
    const telemetry = [
      options.weatherLabel,
      `${options.station.bitrate} kbps ${options.station.codec}`,
      copy.dispatchLabel,
    ]
      .filter(Boolean)
      .join("  \u00b7  ");
    ctx.fillText(
      telemetry,
      leftX,
      localClock ? 1212 : options.icyTitle ? 1134 : 1094,
    );

    drawSpecimenSeal(
      ctx,
      width - 148,
      height - 154,
      64,
      copy,
      palette.sealStroke,
    );

    ctx.font = `400 12px ${metaFont}`;
    ctx.fillStyle = palette.inkMuted;
    ctx.fillText(copy.footerAttribution, leftX, height - 76);
  }

  // Subtle 2.5% procedural paper grain overlay
  const grainTile = createPaperGrainCanvas(128, palette.isDark);
  if (grainTile) {
    const pattern = ctx.createPattern(grainTile, "repeat");
    if (pattern) {
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, width, height);
    }
  }

  ctx.restore();
}

export async function exportPostcardPngBlob(
  options: WorldRadioPostcardOptions,
): Promise<Blob | null> {
  if (
    import.meta.env.MODE === "test" &&
    postcardHandlersForTest?.exportPostcardPngBlob
  ) {
    return postcardHandlersForTest.exportPostcardPngBlob(options);
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  await renderWorldRadioPostcard(canvas, options);
  return await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => {
      canvas.width = 0;
      canvas.height = 0;
      resolve(blob);
    }, "image/png");
  });
}

export function postcardFilename(
  station: WorldRadioStation,
  format: WorldRadioPostcardFormat,
): string {
  if (
    import.meta.env.MODE === "test" &&
    postcardHandlersForTest?.postcardFilename
  ) {
    return postcardHandlersForTest.postcardFilename(station, format);
  }
  const safeCity =
    station.city
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, "")
      .slice(0, 28) || "station";
  return `lingerx-radio-${station.countryCode.toLowerCase()}-${safeCity}-${format}.png`;
}
