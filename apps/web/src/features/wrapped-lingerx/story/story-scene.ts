/**
 * Declarative 2D vector scene engine: one scene description renders both inline
 * SVG on screen and crisp 2x Canvas PNG exports for the Horizon Share Card.
 */

export interface VectorMarkPath {
  readonly d: string;
  readonly fillRule?: "evenodd" | "nonzero";
}

export interface VectorMark {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly paths: readonly VectorMarkPath[];
}

/**
 * Geometric diamond LingerX brand emblem as pure vector paths for crisp
 * rendering in both SVG and Canvas 2D without external asset fetches.
 */
export const LINGERX_VECTOR_MARK: VectorMark = {
  x: 0,
  y: 0,
  w: 28,
  h: 28,
  paths: [
    // Rotated diamond frame (hollow) + center diamond core + 4 cardinal ticks
    {
      d: "M14 1.2L26.8 14L14 26.8L1.2 14L14 1.2ZM14 5.2L5.2 14L14 22.8L22.8 14L14 5.2Z",
      fillRule: "evenodd",
    },
    {
      d: "M14 9.2L18.8 14L14 18.8L9.2 14L14 9.2Z",
    },
  ],
};

export const STORY_SANS =
  '-apple-system,BlinkMacSystemFont,"SF Pro Display","Inter","PingFang SC","Noto Sans SC","Hiragino Sans GB",sans-serif';

export type CardLayout = "land" | "port";
export type CardFrame = "dark" | "light";

export const CARD_INSET = {
  land: { pad: 16, r: 20, width: 1600, height: 900 },
  port: { pad: 18, r: 28, width: 900, height: 1548 },
} as const;

export type ScenePrim =
  | {
      readonly k: "rect";
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly r: number;
      readonly fill: string;
    }
  | {
      readonly k: "text";
      readonly x: number;
      readonly y: number;
      readonly s: string;
      readonly size: number;
      readonly weight: number;
      readonly fill: string;
      readonly anchor: "start" | "middle" | "end";
      readonly track: number;
    }
  | {
      readonly k: "mark";
      readonly mark: VectorMark;
      readonly x: number;
      readonly y: number;
      readonly scale: number;
      readonly fill: string;
    };

export interface VectorScene {
  readonly W: number;
  readonly H: number;
  readonly prims: readonly ScenePrim[];
}

export interface SceneRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function fontSpec(size: number, weight: number): string {
  return `${weight} ${size}px ${STORY_SANS}`;
}

let measureCtx: CanvasRenderingContext2D | null = null;
const measureCache = new Map<string, number>();
const MAX_MEASURE_CACHE = 512;

export function measureSceneText(
  s: string,
  size: number,
  weight: number,
  track: number,
): number {
  const hasCjk = /[\u3040-\u30ff\u4e00-\u9fff]/.test(s);
  if (typeof document === "undefined") {
    return s.length * size * (hasCjk ? 0.96 : 0.54 + track);
  }
  const key = `${weight}\0${size}\0${track}\0${s}`;
  const cached = measureCache.get(key);
  if (cached !== undefined) return cached;
  if (!measureCtx) {
    try {
      measureCtx = document.createElement("canvas").getContext("2d");
    } catch {
      measureCtx = null;
    }
  }
  if (!measureCtx) {
    return s.length * size * (hasCjk ? 0.96 : 0.55);
  }
  measureCtx.font = fontSpec(size, weight);
  const tracked = hasCjk ? 0 : track * size * s.length;
  const width = measureCtx.measureText(s).width + tracked;
  if (measureCache.size >= MAX_MEASURE_CACHE) measureCache.clear();
  measureCache.set(key, width);
  return width;
}

export interface InkBounds {
  readonly left: number;
  readonly ascent: number;
  readonly descent: number;
}

export function sceneInkBounds(
  s: string,
  size: number,
  weight: number,
): InkBounds {
  const fallback: InkBounds = {
    left: size * 0.04,
    ascent: size * 0.74,
    descent: /[gjpqy,;]/.test(s) ? size * 0.2 : 0,
  };
  if (typeof document === "undefined") return fallback;
  if (!measureCtx) {
    try {
      measureCtx = document.createElement("canvas").getContext("2d");
    } catch {
      measureCtx = null;
    }
  }
  if (!measureCtx) return fallback;
  measureCtx.font = fontSpec(size, weight);
  const m = measureCtx.measureText(s);
  if (
    typeof m.actualBoundingBoxAscent !== "number" ||
    !Number.isFinite(m.actualBoundingBoxAscent) ||
    m.actualBoundingBoxAscent === 0
  ) {
    return fallback;
  }
  return {
    left: -(m.actualBoundingBoxLeft ?? 0),
    ascent: m.actualBoundingBoxAscent,
    descent: Math.max(0, m.actualBoundingBoxDescent ?? 0),
  };
}

export function fitSceneText(
  s: string,
  size: number,
  weight: number,
  track: number,
  maxW: number,
): number {
  if (maxW <= 0) return size;
  const width = measureSceneText(s, size, weight, track);
  return width <= maxW ? size : Math.max(12, Math.floor((size * maxW) / width));
}

export function sceneText(
  x: number,
  y: number,
  s: string,
  size: number,
  weight: number,
  fill: string,
  opts: {
    readonly anchor?: "start" | "middle" | "end";
    readonly track?: number;
  } = {},
): ScenePrim {
  return {
    k: "text",
    x,
    y,
    s,
    size,
    weight,
    fill,
    anchor: opts.anchor ?? "start",
    track: opts.track ?? 0,
  };
}

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function drawSceneToCanvas(ctx: CanvasRenderingContext2D, scene: VectorScene) {
  for (const prim of scene.prims) {
    if (prim.k === "rect") {
      drawRoundRect(ctx, prim.x, prim.y, prim.w, prim.h, prim.r);
      ctx.fillStyle = prim.fill;
      ctx.fill();
    } else if (prim.k === "mark") {
      ctx.save();
      ctx.translate(prim.x, prim.y);
      ctx.scale(prim.scale, prim.scale);
      ctx.translate(-prim.mark.x, -prim.mark.y);
      ctx.fillStyle = prim.fill;
      for (const pathItem of prim.mark.paths) {
        if (typeof Path2D !== "undefined") {
          ctx.fill(new Path2D(pathItem.d), pathItem.fillRule);
        }
      }
      ctx.restore();
    } else {
      ctx.font = fontSpec(prim.size, prim.weight);
      if ("letterSpacing" in ctx) {
        (
          ctx as CanvasRenderingContext2D & { letterSpacing: string }
        ).letterSpacing = `${prim.track * prim.size}px`;
      }
      ctx.textAlign =
        prim.anchor === "middle"
          ? "center"
          : prim.anchor === "end"
            ? "right"
            : "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = prim.fill;
      ctx.fillText(prim.s, prim.x, prim.y);
    }
  }
}

export function horizonExportFilename(year: number): string {
  return `lingerx-wrapped-${year}-horizon.png`;
}

export async function exportVectorScenePng(
  build: () => VectorScene,
): Promise<Blob> {
  if (
    typeof document !== "undefined" &&
    "fonts" in document &&
    document.fonts
  ) {
    await document.fonts.ready.catch(() => undefined);
  }
  const scene = build();
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = scene.W * scale;
  canvas.height = scene.H * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D context unavailable");
  }
  ctx.scale(scale, scale);
  drawSceneToCanvas(ctx, scene);
  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
          return;
        }
        const dataUrl = canvas.toDataURL("image/png");
        if (dataUrl.startsWith("data:image/png;base64,")) {
          const bin = atob(dataUrl.split(",")[1] ?? "");
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          resolve(new Blob([bytes], { type: "image/png" }));
          return;
        }
        reject(new Error("PNG encoding failed"));
      }, "image/png");
    } catch (err) {
      reject(err instanceof Error ? err : new Error("PNG encoding failed"));
    }
  });
}
