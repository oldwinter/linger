import * as THREE from "three";

export type ScreenChannel =
  | "work"
  | "terminal"
  | "chart"
  | "needs_you"
  | "error"
  | "meeting"
  | "idle_coffee"
  | "idle_game";

export const SCREEN_ATLAS_WIDTH = 1024;
export const SCREEN_ATLAS_HEIGHT = 512;
export const SCREEN_ATLAS_COLS = 4;
export const SCREEN_ATLAS_ROWS = 2;

export const SCREEN_CHANNELS: readonly ScreenChannel[] = [
  "work",
  "terminal",
  "chart",
  "needs_you",
  "error",
  "meeting",
  "idle_coffee",
  "idle_game",
];

export interface ScreenChannelUvRect {
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

/**
 * Computes normalized WebGL UV coordinates (bottom-left origin) for one channel
 * inside the shared 4x2 screen atlas.
 */
export function getScreenChannelUvRect(
  channel: ScreenChannel,
): ScreenChannelUvRect {
  const index = Math.max(0, SCREEN_CHANNELS.indexOf(channel));
  const col = index % SCREEN_ATLAS_COLS;
  const row = Math.floor(index / SCREEN_ATLAS_COLS);
  const cellW = 1 / SCREEN_ATLAS_COLS;
  const cellH = 1 / SCREEN_ATLAS_ROWS;
  const pad = 0.004;
  const u0 = col * cellW + pad;
  const u1 = (col + 1) * cellW - pad;
  // Canvas row 0 is top of image => WebGL v in [0.5, 1.0]
  const v1 = 1 - row * cellH - pad;
  const v0 = 1 - (row + 1) * cellH + pad;
  return { u0, v0, u1, v1 };
}

/**
 * Remaps a PlaneGeometry's UV attribute onto a single channel of the shared
 * procedural CanvasTexture atlas so every monitor shares one texture/material.
 */
export function mapPlaneGeometryToChannel(
  geometry: THREE.BufferGeometry,
  channel: ScreenChannel,
): THREE.BufferGeometry {
  const uv = geometry.getAttribute("uv");
  if (!uv) return geometry;
  const rect = getScreenChannelUvRect(channel);
  for (let i = 0; i < uv.count; i += 1) {
    const u = uv.getX(i);
    const v = uv.getY(i);
    uv.setXY(
      i,
      rect.u0 + u * (rect.u1 - rect.u0),
      rect.v0 + v * (rect.v1 - rect.v0),
    );
  }
  uv.needsUpdate = true;
  return geometry;
}

export interface ScreenAtlasController {
  readonly texture: THREE.CanvasTexture;
  update(
    elapsedSec: number,
    mode: "live" | "ambient",
    reducedMotion: boolean,
  ): boolean;
  dispose(): void;
}

/**
 * Single 1024x512 procedural CanvasTexture atlas serving all 8 animated screen
 * channels at 12 fps (live) / 6 fps (ambient) with zero external assets.
 */
export function createScreenAtlas(): ScreenAtlasController {
  const canvas = document.createElement("canvas");
  canvas.width = SCREEN_ATLAS_WIDTH;
  canvas.height = SCREEN_ATLAS_HEIGHT;
  const ctx = canvas.getContext("2d");

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;

  const cellW = SCREEN_ATLAS_WIDTH / SCREEN_ATLAS_COLS;
  const cellH = SCREEN_ATLAS_HEIGHT / SCREEN_ATLAS_ROWS;
  let lastDrawSec = -10;
  let frameCounter = 0;

  const drawAll = (t: number) => {
    if (!ctx) return;
    frameCounter += 1;
    drawWorkChannel(ctx, 0, 0, cellW, cellH, t);
    drawTerminalChannel(ctx, cellW, 0, cellW, cellH, t);
    drawChartChannel(ctx, cellW * 2, 0, cellW, cellH, t);
    drawNeedsYouChannel(ctx, cellW * 3, 0, cellW, cellH, t);
    drawErrorChannel(ctx, 0, cellH, cellW, cellH, t);
    drawMeetingChannel(ctx, cellW, cellH, cellW, cellH, t);
    drawIdleCoffeeChannel(ctx, cellW * 2, cellH, cellW, cellH, t);
    drawIdleGameChannel(ctx, cellW * 3, cellH, cellW, cellH, t);
    texture.needsUpdate = true;
  };

  // Draw initial frame immediately so first render is never blank.
  drawAll(0);

  return {
    texture,
    update(elapsedSec, mode, reducedMotion) {
      if (reducedMotion && frameCounter >= 1) {
        return false;
      }
      const minInterval = mode === "live" ? 1 / 12 : 1 / 6;
      if (elapsedSec - lastDrawSec < minInterval) {
        return false;
      }
      lastDrawSec = elapsedSec;
      drawAll(elapsedSec);
      return true;
    },
    dispose() {
      texture.dispose();
    },
  };
}

function drawWorkChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  ctx.fillStyle = "#18202B";
  ctx.fillRect(x, y, w, h);
  // Subtle editor top bar
  ctx.fillStyle = "#222C3B";
  ctx.fillRect(x, y, w, 24);
  ctx.fillStyle = "#E07A5F";
  ctx.fillRect(x + 12, y + 8, 8, 8);
  ctx.fillStyle = "#F2CC8F";
  ctx.fillRect(x + 26, y + 8, 8, 8);
  ctx.fillStyle = "#81B29A";
  ctx.fillRect(x + 40, y + 8, 8, 8);

  const colors = ["#7CC6FE", "#F4A261", "#81B29A", "#E9C46A", "#CBD5E1"];
  const scroll = Math.floor(t * 2.4);
  for (let row = 0; row < 12; row += 1) {
    const lineIdx = row + scroll;
    const indent = ((lineIdx * 7) % 4) * 14;
    const lineY = y + 36 + row * 17;
    const seg1 = 36 + ((lineIdx * 23) % 58);
    const seg2 = 28 + ((lineIdx * 37) % 72);
    ctx.fillStyle = colors[lineIdx % colors.length]!;
    ctx.fillRect(x + 16 + indent, lineY, seg1, 7);
    ctx.fillStyle = colors[(lineIdx + 2) % colors.length]!;
    ctx.fillRect(
      x + 24 + indent + seg1,
      lineY,
      Math.min(seg2, w - 40 - indent - seg1),
      7,
    );
  }
  // Blinking cursor
  if (Math.floor(t * 2.5) % 2 === 0) {
    ctx.fillStyle = "#F8FAFC";
    ctx.fillRect(x + 18, y + 36 + 9 * 17, 6, 10);
  }
}

function drawTerminalChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  ctx.fillStyle = "#111A17";
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = "#1A2B24";
  ctx.fillRect(x, y, w, 22);
  const step = Math.floor(t * 3);
  for (let row = 0; row < 11; row += 1) {
    const lineY = y + 34 + row * 19;
    const isOk = (row + step) % 4 === 0;
    ctx.fillStyle = isOk ? "#4ADE80" : "#5EEAD4";
    ctx.fillRect(x + 14, lineY, 18, 6);
    ctx.fillStyle = isOk ? "#BBF7D0" : "#86EFAC";
    const len = 54 + (((row + step) * 41) % 135);
    ctx.fillRect(x + 40, lineY, Math.min(len, w - 56), 6);
  }
}

function drawChartChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  ctx.fillStyle = "#192334";
  ctx.fillRect(x, y, w, h);
  // Soft gridlines
  ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
  ctx.lineWidth = 1;
  for (let i = 1; i <= 4; i += 1) {
    const gy = y + (h / 5) * i;
    ctx.beginPath();
    ctx.moveTo(x + 14, gy);
    ctx.lineTo(x + w - 14, gy);
    ctx.stroke();
  }
  // Animated metric bars
  const barCount = 7;
  const gap = 10;
  const barW = (w - 36 - gap * (barCount - 1)) / barCount;
  for (let i = 0; i < barCount; i += 1) {
    const wave = 0.4 + 0.45 * Math.abs(Math.sin(t * 1.1 + i * 0.72));
    const barH = wave * (h - 70);
    ctx.fillStyle = i % 2 === 0 ? "#60A5FA" : "#34D399";
    ctx.fillRect(x + 18 + i * (barW + gap), y + h - 22 - barH, barW, barH);
  }
  // Sparkline wave
  ctx.strokeStyle = "#FBBF24";
  ctx.lineWidth = 3;
  ctx.beginPath();
  for (let i = 0; i <= 12; i += 1) {
    const px = x + 18 + (i / 12) * (w - 36);
    const py = y + 66 + Math.sin(t * 1.6 + i * 0.65) * 20;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();
}

function drawNeedsYouChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  const pulse = 0.5 + 0.5 * Math.sin(t * 4.2);
  ctx.fillStyle = "#3A2510";
  ctx.fillRect(x, y, w, h);
  // Warm glowing border
  ctx.strokeStyle = `rgba(251, 191, 36, ${0.45 + pulse * 0.5})`;
  ctx.lineWidth = 10;
  ctx.strokeRect(x + 12, y + 12, w - 24, h - 24);
  // Center warm amber circle + exclamation mark
  const cx = x + w / 2;
  const cy = y + h / 2;
  ctx.fillStyle = `rgba(245, 158, 11, ${0.75 + pulse * 0.25})`;
  ctx.beginPath();
  ctx.arc(cx, cy, 52 + pulse * 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#FFFBEB";
  ctx.fillRect(cx - 8, cy - 32, 16, 42);
  ctx.beginPath();
  ctx.arc(cx, cy + 24, 9, 0, Math.PI * 2);
  ctx.fill();
}

function drawErrorChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  const pulse = 0.5 + 0.5 * Math.sin(t * 3.5);
  ctx.fillStyle = "#36181A";
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = `rgba(248, 113, 113, ${0.4 + pulse * 0.5})`;
  ctx.lineWidth = 8;
  ctx.strokeRect(x + 14, y + 14, w - 28, h - 28);
  const cx = x + w / 2;
  const cy = y + h / 2;
  ctx.strokeStyle = "#FCA5A5";
  ctx.lineWidth = 14;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(cx - 30, cy - 30);
  ctx.lineTo(cx + 30, cy + 30);
  ctx.moveTo(cx + 30, cy - 30);
  ctx.lineTo(cx - 30, cy + 30);
  ctx.stroke();
}

function drawMeetingChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  ctx.fillStyle = "#F8F4EC";
  ctx.fillRect(x, y, w, h);
  // Presentation slide layout
  ctx.fillStyle = "#D97757";
  ctx.fillRect(x + 18, y + 20, w - 36, 26);
  ctx.fillStyle = "#475569";
  ctx.fillRect(x + 22, y + 62, 110, 12);
  ctx.fillStyle = "#94A3B8";
  ctx.fillRect(x + 22, y + 84, 92, 8);
  ctx.fillRect(x + 22, y + 100, 104, 8);
  ctx.fillRect(x + 22, y + 116, 78, 8);
  // Animated sticky notes on whiteboard
  const noteColors = ["#FDE68A", "#BFDBFE", "#BBF7D0", "#FECDD3"];
  const shift = Math.sin(t * 1.3) * 3;
  for (let i = 0; i < 4; i += 1) {
    ctx.fillStyle = noteColors[i]!;
    const nx = x + 144 + (i % 2) * 46;
    const ny = y + 64 + Math.floor(i / 2) * 52 + (i % 2 === 0 ? shift : -shift);
    ctx.fillRect(nx, ny, 38, 38);
  }
  // Bottom progress bar
  const progress = ((t * 0.12) % 1) * (w - 44);
  ctx.fillStyle = "#E2E8F0";
  ctx.fillRect(x + 22, y + h - 30, w - 44, 8);
  ctx.fillStyle = "#D97757";
  ctx.fillRect(x + 22, y + h - 30, progress, 8);
}

function drawIdleCoffeeChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  ctx.fillStyle = "#29231F";
  ctx.fillRect(x, y, w, h);
  const cx = x + w / 2;
  const cy = y + h / 2 + 24;
  // Warm pixel coffee mug
  ctx.fillStyle = "#F5E6D3";
  ctx.fillRect(cx - 32, cy - 26, 64, 52);
  ctx.strokeStyle = "#F5E6D3";
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.arc(cx + 34, cy, 14, -Math.PI / 2, Math.PI / 2);
  ctx.stroke();
  // Animated rising steam wisps
  ctx.strokeStyle = "#FBBF24";
  ctx.lineWidth = 5;
  for (let i = -1; i <= 1; i += 1) {
    const phase = t * 2 + i * 1.1;
    ctx.beginPath();
    ctx.moveTo(cx + i * 18, cy - 36);
    ctx.quadraticCurveTo(
      cx + i * 18 + Math.sin(phase) * 10,
      cy - 56,
      cx + i * 18 - Math.sin(phase) * 8,
      cy - 78,
    );
    ctx.stroke();
  }
}

function drawIdleGameChannel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
) {
  ctx.fillStyle = "#16132A";
  ctx.fillRect(x, y, w, h);
  // Retro pixel blocks / breakout game
  const rowColors = ["#FB7185", "#FBBF24", "#34D399", "#60A5FA"];
  for (let r = 0; r < 4; r += 1) {
    ctx.fillStyle = rowColors[r]!;
    for (let c = 0; c < 6; c += 1) {
      ctx.fillRect(x + 20 + c * 36, y + 26 + r * 18, 30, 12);
    }
  }
  // Moving paddle & bouncing ball
  const paddleX = x + w / 2 + Math.sin(t * 2.2) * 62 - 28;
  ctx.fillStyle = "#F8FAFC";
  ctx.fillRect(paddleX, y + h - 34, 56, 10);
  const bx = x + w / 2 + Math.sin(t * 3.1) * 78;
  const by = y + h / 2 + Math.abs(Math.cos(t * 2.7)) * 56;
  ctx.fillStyle = "#FDE047";
  ctx.fillRect(bx - 6, by - 6, 12, 12);
}
