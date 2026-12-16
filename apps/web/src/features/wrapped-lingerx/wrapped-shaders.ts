// Real-time WebGL fluted metallic glass & liquid-obsidian Fresnel orb shaders.
// Uses preserveDrawingBuffer: true for crisp 2560x1440 wallpaper and summary PNG exports,
// handles webglcontextlost/webglcontextrestored recovery, avoids requesting 2D on a
// WebGL-bound canvas, and explicitly deletes buffers, shaders, and programs on dispose.

import type { FlutedShaderConfig } from "./wrapped-model";

const QUAD_VS = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FLUTED_FS = `
precision highp float;
varying vec2 vUv;

uniform vec2 uRes;
uniform float uTime;
uniform vec2 uMouse;
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform vec3 uAccent;
uniform float uRibs;
uniform float uSpotlight;
uniform float uChiaroscuro;
uniform float uGrain;
uniform float uSeed;
uniform float uBrightness;
uniform vec2 uFocusOffset;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash12(i + vec2(0.0, 0.0)), hash12(i + vec2(1.0, 0.0)), u.x),
    mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

void main() {
  vec2 uv = vUv;
  float aspect = uRes.x / max(uRes.y, 1.0);
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);

  float angle = 0.76;
  float c = cos(angle);
  float s = sin(angle);
  float across = p.x * c + p.y * s;
  float along = -p.x * s + p.y * c;

  float drift = sin(uTime * 0.22 + uSeed) * 0.055;
  float ribCoord = (across + 0.5 + drift * 0.35) * uRibs + uSeed * 0.37;
  float ribIdx = floor(ribCoord);
  float f = fract(ribCoord);

  float seamMask = smoothstep(0.0, 0.032, f) * smoothstep(1.0, 0.965, f);
  float bevelEdge = exp(-pow((f - 0.055) / 0.028, 2.0));
  float backEdge = exp(-pow((f - 0.945) / 0.032, 2.0));

  float ribPhase = hash12(vec2(ribIdx, floor(uSeed * 13.0) + 7.0));
  float lightCenter = (uMouse.x - 0.5) * 0.38 + sin(uTime * 0.31 + ribPhase * 4.2) * 0.16;
  float lightPos = along - lightCenter + (ribPhase - 0.5) * 0.26;

  float broadBand = exp(-pow(lightPos / max(uSpotlight, 0.22), 2.0));
  float secondBand = 0.55 * exp(-pow((lightPos + 0.62 - (uMouse.y - 0.5) * 0.25) / (uSpotlight * 0.85), 2.0));
  float softWave = 0.72 + 0.28 * valueNoise(vec2(along * 1.8 + uTime * 0.08, ribIdx * 1.7 + uSeed));

  float slopeFocus = pow(max(0.0, sin(f * 3.14159) * 0.92 + 0.08), 1.35);
  float grazingSpec = pow(max(0.0, 1.0 - abs(f - (0.34 + 0.14 * sin(uTime * 0.25 + ribIdx))) * 2.2), 2.2);

  float rawLight = (broadBand + secondBand) * softWave * (0.48 * slopeFocus + 0.72 * grazingSpec) * seamMask;

  vec2 focusedP = p - uFocusOffset;
  float radialDist = length(focusedP * vec2(0.92, 1.08));
  float vig = mix(1.0, smoothstep(1.12, 0.14, radialDist), uChiaroscuro);
  float focusAcross = focusedP.x * c + focusedP.y * s;
  float diagFocus = mix(1.0, exp(-pow((focusAcross) / 0.36, 2.0)), uChiaroscuro * 0.85);
  float lit = rawLight * vig * diagFocus;

  vec2 grainPx = floor(gl_FragCoord.xy);
  float n1 = hash12(grainPx + fract(uSeed) * 19.0);
  float n2 = hash12(grainPx * 0.5 + 17.3);
  float microGrain = mix(n1, n2, 0.35);

  float dithered = smoothstep(0.08, 0.94, lit + (microGrain - 0.52) * uGrain * smoothstep(0.02, 0.58, lit + 0.06));
  float sparkle = pow(max(0.0, lit * 1.05 + (n1 - 0.52) * uGrain * 1.15), 3.1);

  vec3 obsidian = vec3(0.020, 0.020, 0.026);
  vec3 col = obsidian;
  col += uColorB * smoothstep(0.0, 0.62, lit) * seamMask * 1.35;
  col += uColorA * dithered * 1.05;
  col += uAccent * sparkle * 0.72;

  vec3 prismWarm = mix(uAccent, vec3(1.0, 0.68, 0.44), 0.25);
  vec3 prismCool = mix(uColorA, vec3(0.42, 0.56, 1.0), 0.48);
  float edgeGlow = (bevelEdge * 0.72 + backEdge * 0.42) * (0.24 + 0.90 * broadBand) * vig * diagFocus;
  col += mix(prismCool, prismWarm, smoothstep(-0.35, 0.45, lightPos)) * edgeGlow * (0.45 + 0.55 * n1);

  col *= mix(0.14, 1.0, seamMask);
  col += (n1 - 0.5) * 0.012;
  col *= uBrightness;

  col = col / (col + vec3(0.95));
  col = pow(max(col, 0.0), vec3(1.04)) * 1.48;

  gl_FragColor = vec4(col, 1.0);
}
`;

const ORB_FS = `
precision highp float;
varying vec2 vUv;

uniform vec2 uRes;
uniform float uTime;
uniform float uPulse;
uniform float uMorph;

float hash31(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

float noise3(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);

  return mix(
    mix(
      mix(hash31(i + vec3(0,0,0)), hash31(i + vec3(1,0,0)), f.x),
      mix(hash31(i + vec3(0,1,0)), hash31(i + vec3(1,1,0)), f.x),
      f.y
    ),
    mix(
      mix(hash31(i + vec3(0,0,1)), hash31(i + vec3(1,0,1)), f.x),
      mix(hash31(i + vec3(0,1,1)), hash31(i + vec3(1,1,1)), f.x),
      f.y
    ),
    f.z
  );
}

float fbm(vec3 p) {
  float v = 0.0;
  float a = 0.52;
  for (int i = 0; i < 4; i++) {
    v += a * noise3(p);
    p = p * 2.02 + vec3(1.7, 9.2, 4.3);
    a *= 0.48;
  }
  return v;
}

float orbRadius(vec3 dir, float t) {
  float wave1 = sin(dir.x * 3.1 + t * 0.85) * cos(dir.y * 2.8 - t * 0.62) * 0.024;
  float wave2 = sin((dir.x - dir.y) * 4.2 - t * 1.1) * 0.011;
  float n1 = fbm(dir * 1.32 + vec3(t * 0.28, -t * 0.22, t * 0.18));
  return 0.305 + (n1 - 0.5) * (0.052 + uPulse * 0.018) + wave1 + wave2;
}

void main() {
  float aspect = uRes.x / max(uRes.y, 1.0);
  vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);

  float scale = 1.0 + uMorph * 0.85;
  vec2 q = p / scale;
  float dist = length(q);

  vec3 bg = vec3(0.024, 0.024, 0.028);
  float t = uTime;

  float ang = atan(q.y, q.x);
  vec3 rimDir = normalize(vec3(cos(ang), sin(ang), 0.22));
  float r = orbRadius(rimDir, t);

  float outerHalo = exp(-max(dist - r, 0.0) * 28.0) * 0.58 + exp(-max(dist - r, 0.0) * 9.0) * 0.12;
  vec3 col = bg + vec3(0.96, 0.97, 1.0) * outerHalo * (1.0 - uMorph);

  if (dist < r) {
    float z = sqrt(max(0.0, 1.0 - pow(dist / r, 2.0)));
    vec3 sp = normalize(vec3(q / r, z));

    float eps = 0.055;
    float c0 = fbm(sp * 1.65 + vec3(t * 0.32, -t * 0.24, t * 0.18));
    float cx = fbm((sp + vec3(eps, 0.0, 0.0)) * 1.65 + vec3(t * 0.32, -t * 0.24, t * 0.18));
    float cy = fbm((sp + vec3(0.0, eps, 0.0)) * 1.65 + vec3(t * 0.32, -t * 0.24, t * 0.18));
    vec3 n = normalize(sp + vec3((c0 - cx) * 1.65, (c0 - cy) * 1.65, 0.0));

    vec3 view = vec3(0.0, 0.0, 1.0);
    float ndv = max(dot(n, view), 0.0);

    float fresnel = pow(1.0 - ndv, 3.15);
    float crispRim = pow(smoothstep(0.72, 1.0, dist / r), 2.2);

    vec3 lightDir = normalize(vec3(-0.52, 0.68, 0.48));
    float fold = pow(max(dot(reflect(-lightDir, n), view), 0.0), 12.0) * 0.22 * (1.0 - ndv * 0.72);
    vec3 lightDir2 = normalize(vec3(0.65, -0.45, 0.55));
    float fold2 = pow(max(dot(reflect(-lightDir2, n), view), 0.0), 10.0) * 0.16 * (1.0 - ndv * 0.65);

    vec3 core = vec3(0.018, 0.018, 0.022);
    float rimIntensity = clamp(fresnel * 1.25 + crispRim * 0.92 + fold + fold2, 0.0, 1.2);

    vec3 tint = mix(vec3(1.0, 1.0, 1.0), vec3(1.0, 0.36, 0.26), uMorph * 0.85);
    col = mix(core, tint, rimIntensity);

    float edgeAA = smoothstep(r, r - 0.005, dist);
    col = mix(bg + vec3(0.96, 0.97, 1.0) * outerHalo, col, edgeAA);
  }

  col *= (1.0 - uMorph * 0.92);
  gl_FragColor = vec4(col, 1.0);
}
`;

export type FlutedPresetKey = "intro" | "rhythm" | "crew" | "local" | "summary";

export const SHADER_PRESETS: Readonly<
  Record<FlutedPresetKey, FlutedShaderConfig>
> = {
  intro: {
    colorA: [0.3, 0.29, 0.32],
    colorB: [0.08, 0.08, 0.1],
    accent: [0.72, 0.64, 0.58],
    ribs: 5.0,
    spotlight: 0.56,
    chiaroscuro: 0.48,
    grain: 0.68,
    seed: 0.72,
    brightness: 0.82,
    focusOffset: [0.16, 0.12],
  },
  rhythm: {
    colorA: [0.88, 0.065, 0.045],
    colorB: [0.24, 0.015, 0.018],
    accent: [1.0, 0.34, 0.22],
    ribs: 3.8,
    spotlight: 0.72,
    chiaroscuro: 0.18,
    grain: 0.72,
    seed: 1.45,
    brightness: 1.06,
    focusOffset: [0.0, 0.0],
  },
  crew: {
    colorA: [0.82, 0.075, 0.58],
    colorB: [0.2, 0.025, 0.36],
    accent: [1.0, 0.44, 0.9],
    ribs: 3.8,
    spotlight: 0.72,
    chiaroscuro: 0.18,
    grain: 0.72,
    seed: 2.85,
    brightness: 1.04,
    focusOffset: [0.0, 0.0],
  },
  local: {
    colorA: [0.06, 0.72, 0.49],
    colorB: [0.02, 0.2, 0.17],
    accent: [0.34, 0.96, 0.72],
    ribs: 4.1,
    spotlight: 0.7,
    chiaroscuro: 0.22,
    grain: 0.7,
    seed: 4.12,
    brightness: 1.04,
    focusOffset: [0.0, 0.0],
  },
  summary: {
    colorA: [0.88, 0.06, 0.042],
    colorB: [0.22, 0.014, 0.016],
    accent: [1.0, 0.3, 0.18],
    ribs: 3.0,
    spotlight: 0.62,
    chiaroscuro: 0.38,
    grain: 0.76,
    seed: 3.24,
    brightness: 1.06,
    focusOffset: [0.04, 0.04],
  },
};

export type WrappedExportErrorCode =
  | "canvas_2d_unavailable"
  | "png_encode_failed";

export class WrappedExportError extends Error {
  readonly code: WrappedExportErrorCode;

  constructor(code: WrappedExportErrorCode, message: string) {
    super(message);
    this.name = "WrappedExportError";
    this.code = code;
  }
}

export interface ShaderRendererOptions {
  readonly force2D?: boolean;
  readonly onFallback2DNeeded?: () => void;
}

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(
  gl: WebGLRenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  let attached = false;
  try {
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    attached = true;
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    return program;
  } catch {
    gl.deleteProgram(program);
    return null;
  } finally {
    if (attached) {
      try {
        gl.detachShader(program, vs);
        gl.detachShader(program, fs);
      } catch {
        // Ignore cleanup errors on lost contexts.
      }
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
  }
}

function releaseWebGLResources(
  gl: WebGLRenderingContext,
  program: WebGLProgram | null,
  buffer: WebGLBuffer | null,
  loseContext: boolean,
): void {
  try {
    const alreadyLost =
      typeof gl.isContextLost === "function" && gl.isContextLost();
    if (!alreadyLost) {
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.useProgram(null);
      if (buffer) gl.deleteBuffer(buffer);
      if (program) gl.deleteProgram(program);
      if (loseContext) {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    }
  } catch {
    // Ignore cleanup errors when the GPU context is already lost.
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpVec3(
  a: [number, number, number],
  b: [number, number, number],
  t: number,
): [number, number, number] {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

interface FlutedUniforms {
  readonly uRes: WebGLUniformLocation | null;
  readonly uTime: WebGLUniformLocation | null;
  readonly uMouse: WebGLUniformLocation | null;
  readonly uColorA: WebGLUniformLocation | null;
  readonly uColorB: WebGLUniformLocation | null;
  readonly uAccent: WebGLUniformLocation | null;
  readonly uRibs: WebGLUniformLocation | null;
  readonly uSpotlight: WebGLUniformLocation | null;
  readonly uChiaroscuro: WebGLUniformLocation | null;
  readonly uGrain: WebGLUniformLocation | null;
  readonly uSeed: WebGLUniformLocation | null;
  readonly uBrightness: WebGLUniformLocation | null;
  readonly uFocusOffset: WebGLUniformLocation | null;
}

interface MutableFlutedState {
  colorA: [number, number, number];
  colorB: [number, number, number];
  accent: [number, number, number];
  ribs: number;
  spotlight: number;
  chiaroscuro: number;
  grain: number;
  seed: number;
  brightness: number;
  focusOffset: [number, number];
}

function cloneConfig(cfg: FlutedShaderConfig): MutableFlutedState {
  return {
    colorA: [...cfg.colorA],
    colorB: [...cfg.colorB],
    accent: [...cfg.accent],
    ribs: cfg.ribs,
    spotlight: cfg.spotlight,
    chiaroscuro: cfg.chiaroscuro,
    grain: cfg.grain,
    seed: cfg.seed,
    brightness: cfg.brightness,
    focusOffset: [...cfg.focusOffset],
  };
}

function renderFlutedFallback2D(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  c: MutableFlutedState,
): void {
  const rgbA = `rgb(${Math.round(c.colorA[0] * 255)}, ${Math.round(c.colorA[1] * 255)}, ${Math.round(c.colorA[2] * 255)})`;
  const rgbB = `rgb(${Math.round(c.colorB[0] * 255)}, ${Math.round(c.colorB[1] * 255)}, ${Math.round(c.colorB[2] * 255)})`;
  const rgbAccent = `rgb(${Math.round(c.accent[0] * 255)}, ${Math.round(c.accent[1] * 255)}, ${Math.round(c.accent[2] * 255)})`;

  ctx.fillStyle = "#070709";
  ctx.fillRect(0, 0, w, h);
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.rotate(0.76);
  const bandW = Math.max(w, h) / Math.max(c.ribs, 2);
  for (let i = -7; i <= 7; i++) {
    const x = i * bandW;
    const g = ctx.createLinearGradient(x, 0, x + bandW, 0);
    g.addColorStop(0, "#050507");
    g.addColorStop(0.18, rgbAccent);
    g.addColorStop(0.38, rgbA);
    g.addColorStop(0.74, rgbB);
    g.addColorStop(1, "#040406");
    ctx.fillStyle = g;
    ctx.fillRect(x, -h * 1.5, bandW * 0.96, h * 3.0);
  }
  ctx.restore();

  if (c.chiaroscuro > 0.1) {
    const vig = ctx.createRadialGradient(
      w * (0.5 + c.focusOffset[0] * 0.4),
      h * (0.5 - c.focusOffset[1] * 0.4),
      Math.min(w, h) * 0.12,
      w * 0.5,
      h * 0.5,
      Math.max(w, h) * 0.72,
    );
    vig.addColorStop(0, "rgba(7,7,9,0)");
    vig.addColorStop(1, `rgba(7,7,9,${(c.chiaroscuro * 0.9).toFixed(2)})`);
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
  }
}

/**
 * Deterministically renders a fluted metallic wallpaper PNG data URL directly
 * from a target shader configuration at exact target dimensions (default 2560x1440).
 * Never reuses a WebGL-bound canvas for Canvas2D fallback (HTML spec returns null).
 */
export function renderFlutedWallpaperDataURL(
  config: FlutedShaderConfig,
  width = 2560,
  height = 1440,
  time = 0,
): string {
  const c = cloneConfig(config);
  const off = document.createElement("canvas");
  off.width = width;
  off.height = height;

  const gl = (() => {
    try {
      return off.getContext("webgl", {
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
      });
    } catch {
      return null;
    }
  })();

  if (gl) {
    let program: WebGLProgram | null = null;
    let buf: WebGLBuffer | null = null;
    try {
      program = createProgram(gl, QUAD_VS, FLUTED_FS);
      if (program) {
        buf = gl.createBuffer();
        const loc = buf ? gl.getAttribLocation(program, "aPos") : -1;
        if (buf && loc >= 0) {
          gl.bindBuffer(gl.ARRAY_BUFFER, buf);
          gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
            gl.STATIC_DRAW,
          );
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

          gl.viewport(0, 0, width, height);
          gl.useProgram(program);
          gl.uniform2f(gl.getUniformLocation(program, "uRes"), width, height);
          gl.uniform1f(gl.getUniformLocation(program, "uTime"), time);
          gl.uniform2f(gl.getUniformLocation(program, "uMouse"), 0.5, 0.5);
          gl.uniform3fv(gl.getUniformLocation(program, "uColorA"), c.colorA);
          gl.uniform3fv(gl.getUniformLocation(program, "uColorB"), c.colorB);
          gl.uniform3fv(gl.getUniformLocation(program, "uAccent"), c.accent);
          gl.uniform1f(gl.getUniformLocation(program, "uRibs"), c.ribs);
          gl.uniform1f(
            gl.getUniformLocation(program, "uSpotlight"),
            c.spotlight,
          );
          gl.uniform1f(
            gl.getUniformLocation(program, "uChiaroscuro"),
            c.chiaroscuro,
          );
          gl.uniform1f(gl.getUniformLocation(program, "uGrain"), c.grain);
          gl.uniform1f(gl.getUniformLocation(program, "uSeed"), c.seed);
          gl.uniform1f(
            gl.getUniformLocation(program, "uBrightness"),
            c.brightness,
          );
          gl.uniform2f(
            gl.getUniformLocation(program, "uFocusOffset"),
            c.focusOffset[0],
            c.focusOffset[1],
          );
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          const url = off.toDataURL("image/png");
          if (url.startsWith("data:image/png;")) {
            return url;
          }
        }
      }
    } catch {
      // Fall back cleanly to a fresh Canvas2D surface below after GL cleanup.
    } finally {
      releaseWebGLResources(gl, program, buf, true);
    }
  }

  const fallbackCanvas = gl ? document.createElement("canvas") : off;
  fallbackCanvas.width = width;
  fallbackCanvas.height = height;
  const ctx2d = fallbackCanvas.getContext("2d");
  if (!ctx2d) {
    throw new WrappedExportError(
      "canvas_2d_unavailable",
      "Canvas 2D context unavailable for wallpaper export",
    );
  }
  renderFlutedFallback2D(ctx2d, width, height, c);
  const url = fallbackCanvas.toDataURL("image/png");
  if (!url.startsWith("data:image/png;")) {
    throw new WrappedExportError(
      "png_encode_failed",
      "Canvas 2D failed to encode PNG data URL",
    );
  }
  return url;
}

export class FlutedRibbonRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private fallback2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private buffer: WebGLBuffer | null = null;
  private uniforms: FlutedUniforms | null = null;
  private target: MutableFlutedState;
  private current: MutableFlutedState;
  private mouse: [number, number] = [0.5, 0.5];
  private targetMouse: [number, number] = [0.5, 0.5];
  private time = 0;
  private contextLost = false;
  private requires2DFallback = false;
  private disposed = false;
  private readonly onFallback2DNeeded?: () => void;

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    this.program = null;
    this.buffer = null;
    this.uniforms = null;
  };

  private readonly handleContextRestored = (): void => {
    if (this.disposed || !this.gl) return;
    this.contextLost = false;
    if (this.initGL()) {
      this.render(0);
      return;
    }
    this.failOverToFresh2DCanvas();
  };

  constructor(
    canvas: HTMLCanvasElement,
    config: FlutedShaderConfig,
    options: ShaderRendererOptions = {},
  ) {
    this.canvas = canvas;
    this.target = cloneConfig(config);
    this.current = cloneConfig(config);
    this.onFallback2DNeeded = options.onFallback2DNeeded;

    if (options.force2D) {
      this.fallback2d = canvas.getContext("2d");
      this.resize();
      return;
    }

    try {
      this.gl = canvas.getContext("webgl", {
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
        powerPreference: "high-performance",
      });
    } catch {
      this.gl = null;
    }

    if (this.gl) {
      this.canvas.addEventListener("webglcontextlost", this.handleContextLost);
      this.canvas.addEventListener(
        "webglcontextrestored",
        this.handleContextRestored,
      );
      if (!this.initGL()) {
        this.failOverToFresh2DCanvas();
      }
    } else {
      // Safe because no WebGL context was bound to this canvas element.
      this.fallback2d = canvas.getContext("2d");
    }
    this.resize();
  }

  needs2DFallback(): boolean {
    return this.requires2DFallback;
  }

  private failOverToFresh2DCanvas(): void {
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener(
      "webglcontextrestored",
      this.handleContextRestored,
    );
    if (this.gl) {
      releaseWebGLResources(this.gl, this.program, this.buffer, true);
      this.gl = null;
    }
    this.program = null;
    this.buffer = null;
    this.uniforms = null;
    this.requires2DFallback = true;
    this.onFallback2DNeeded?.();
  }

  private initGL(): boolean {
    const gl = this.gl;
    if (!gl) return false;
    const program = createProgram(gl, QUAD_VS, FLUTED_FS);
    if (!program) {
      return false;
    }
    const buf = gl.createBuffer();
    if (!buf) {
      gl.deleteProgram(program);
      return false;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const loc = gl.getAttribLocation(program, "aPos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.program = program;
    this.buffer = buf;
    this.uniforms = {
      uRes: gl.getUniformLocation(program, "uRes"),
      uTime: gl.getUniformLocation(program, "uTime"),
      uMouse: gl.getUniformLocation(program, "uMouse"),
      uColorA: gl.getUniformLocation(program, "uColorA"),
      uColorB: gl.getUniformLocation(program, "uColorB"),
      uAccent: gl.getUniformLocation(program, "uAccent"),
      uRibs: gl.getUniformLocation(program, "uRibs"),
      uSpotlight: gl.getUniformLocation(program, "uSpotlight"),
      uChiaroscuro: gl.getUniformLocation(program, "uChiaroscuro"),
      uGrain: gl.getUniformLocation(program, "uGrain"),
      uSeed: gl.getUniformLocation(program, "uSeed"),
      uBrightness: gl.getUniformLocation(program, "uBrightness"),
      uFocusOffset: gl.getUniformLocation(program, "uFocusOffset"),
    };
    return true;
  }

  setConfig(config: FlutedShaderConfig, immediate = false): void {
    this.target = cloneConfig(config);
    if (immediate) {
      this.current = cloneConfig(config);
      this.render(0);
    }
  }

  setMouse(nx: number, ny: number): void {
    this.targetMouse[0] = nx;
    this.targetMouse[1] = ny;
  }

  resize(): void {
    if (this.disposed) return;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(
      2,
      Math.floor((rect.width || this.canvas.clientWidth || 640) * dpr),
    );
    const h = Math.max(
      2,
      Math.floor((rect.height || this.canvas.clientHeight || 400) * dpr),
    );
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  render(dt = 0.016): void {
    if (this.disposed) return;
    this.resize();
    if (dt > 0) {
      this.time += dt;
      const ease = Math.min(1, dt * 4.5);

      this.mouse[0] = lerp(this.mouse[0], this.targetMouse[0], ease * 0.9);
      this.mouse[1] = lerp(this.mouse[1], this.targetMouse[1], ease * 0.9);

      const c = this.current;
      const t = this.target;
      c.colorA = lerpVec3(c.colorA, t.colorA, ease);
      c.colorB = lerpVec3(c.colorB, t.colorB, ease);
      c.accent = lerpVec3(c.accent, t.accent, ease);
      c.ribs = lerp(c.ribs, t.ribs, ease);
      c.spotlight = lerp(c.spotlight, t.spotlight, ease);
      c.chiaroscuro = lerp(c.chiaroscuro, t.chiaroscuro, ease);
      c.grain = lerp(c.grain, t.grain, ease);
      c.seed = lerp(c.seed, t.seed, ease);
      c.brightness = lerp(c.brightness, t.brightness, ease);
      c.focusOffset = [
        lerp(c.focusOffset[0], t.focusOffset[0], ease),
        lerp(c.focusOffset[1], t.focusOffset[1], ease),
      ];
    }

    const c = this.current;
    if (this.gl && !this.contextLost && this.program && this.uniforms) {
      const gl = this.gl;
      const u = this.uniforms;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.program);
      gl.uniform2f(u.uRes, this.canvas.width, this.canvas.height);
      gl.uniform1f(u.uTime, this.time);
      gl.uniform2f(u.uMouse, this.mouse[0], this.mouse[1]);
      gl.uniform3fv(u.uColorA, c.colorA);
      gl.uniform3fv(u.uColorB, c.colorB);
      gl.uniform3fv(u.uAccent, c.accent);
      gl.uniform1f(u.uRibs, c.ribs);
      gl.uniform1f(u.uSpotlight, c.spotlight);
      gl.uniform1f(u.uChiaroscuro, c.chiaroscuro);
      gl.uniform1f(u.uGrain, c.grain);
      gl.uniform1f(u.uSeed, c.seed);
      gl.uniform1f(u.uBrightness, c.brightness);
      gl.uniform2f(u.uFocusOffset, c.focusOffset[0], c.focusOffset[1]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else if (this.fallback2d) {
      renderFlutedFallback2D(
        this.fallback2d,
        this.canvas.width,
        this.canvas.height,
        c,
      );
    }
  }

  renderHighResDataURL(width = 2560, height = 1440): string {
    // Always export exact target configuration (never stale interpolated current).
    return renderFlutedWallpaperDataURL(this.target, width, height, this.time);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener(
      "webglcontextrestored",
      this.handleContextRestored,
    );
    if (this.gl) {
      releaseWebGLResources(this.gl, this.program, this.buffer, true);
      this.gl = null;
    }
    this.program = null;
    this.buffer = null;
    this.uniforms = null;
    this.fallback2d = null;
  }
}

interface OrbUniforms {
  readonly uRes: WebGLUniformLocation | null;
  readonly uTime: WebGLUniformLocation | null;
  readonly uPulse: WebGLUniformLocation | null;
  readonly uMorph: WebGLUniformLocation | null;
}

export class FresnelOrbRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private fallback2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private buffer: WebGLBuffer | null = null;
  private uniforms: OrbUniforms | null = null;
  private time = 0;
  private pulse = 0;
  private morph = 0;
  private contextLost = false;
  private requires2DFallback = false;
  private disposed = false;
  private readonly onFallback2DNeeded?: () => void;

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    this.program = null;
    this.buffer = null;
    this.uniforms = null;
  };

  private readonly handleContextRestored = (): void => {
    if (this.disposed || !this.gl) return;
    this.contextLost = false;
    if (this.initGL()) {
      this.render(0);
      return;
    }
    this.failOverToFresh2DCanvas();
  };

  constructor(canvas: HTMLCanvasElement, options: ShaderRendererOptions = {}) {
    this.canvas = canvas;
    this.onFallback2DNeeded = options.onFallback2DNeeded;

    if (options.force2D) {
      this.fallback2d = canvas.getContext("2d");
      this.resize();
      return;
    }

    try {
      this.gl = canvas.getContext("webgl", {
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: true,
      });
    } catch {
      this.gl = null;
    }

    if (this.gl) {
      this.canvas.addEventListener("webglcontextlost", this.handleContextLost);
      this.canvas.addEventListener(
        "webglcontextrestored",
        this.handleContextRestored,
      );
      if (!this.initGL()) {
        this.failOverToFresh2DCanvas();
      }
    } else {
      this.fallback2d = canvas.getContext("2d");
    }
    this.resize();
  }

  needs2DFallback(): boolean {
    return this.requires2DFallback;
  }

  private failOverToFresh2DCanvas(): void {
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener(
      "webglcontextrestored",
      this.handleContextRestored,
    );
    if (this.gl) {
      releaseWebGLResources(this.gl, this.program, this.buffer, true);
      this.gl = null;
    }
    this.program = null;
    this.buffer = null;
    this.uniforms = null;
    this.requires2DFallback = true;
    this.onFallback2DNeeded?.();
  }

  private initGL(): boolean {
    const gl = this.gl;
    if (!gl) return false;
    const program = createProgram(gl, QUAD_VS, ORB_FS);
    if (!program) return false;
    const buf = gl.createBuffer();
    if (!buf) {
      gl.deleteProgram(program);
      return false;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const loc = gl.getAttribLocation(program, "aPos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.program = program;
    this.buffer = buf;
    this.uniforms = {
      uRes: gl.getUniformLocation(program, "uRes"),
      uTime: gl.getUniformLocation(program, "uTime"),
      uPulse: gl.getUniformLocation(program, "uPulse"),
      uMorph: gl.getUniformLocation(program, "uMorph"),
    };
    return true;
  }

  resize(): void {
    if (this.disposed) return;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.floor((rect.width || 900) * dpr));
    const h = Math.max(2, Math.floor((rect.height || 640) * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  triggerPulse(): void {
    this.pulse = 1.0;
  }

  setMorph(value: number, immediate = false): void {
    this.morph = value;
    if (immediate) {
      this.render(0);
    }
  }

  render(dt = 0.016): void {
    if (this.disposed) return;
    this.resize();
    if (dt > 0) {
      this.time += dt;
      this.pulse = Math.max(0, this.pulse - dt * 2.4);
    }

    if (this.gl && !this.contextLost && this.program && this.uniforms) {
      const gl = this.gl;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.program);
      gl.uniform2f(this.uniforms.uRes, this.canvas.width, this.canvas.height);
      gl.uniform1f(this.uniforms.uTime, this.time);
      gl.uniform1f(this.uniforms.uPulse, this.pulse);
      gl.uniform1f(this.uniforms.uMorph, this.morph);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else if (this.fallback2d) {
      const ctx = this.fallback2d;
      const w = this.canvas.width;
      const h = this.canvas.height;
      ctx.fillStyle = "#070709";
      ctx.fillRect(0, 0, w, h);
      const r = Math.min(w, h) * (0.3 + this.pulse * 0.02);
      const g = ctx.createRadialGradient(
        w / 2,
        h / 2,
        r * 0.65,
        w / 2,
        h / 2,
        r * 1.18,
      );
      g.addColorStop(0, "#070709");
      g.addColorStop(0.84, "rgba(255,255,255,0.88)");
      g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(w / 2, h / 2, r * 1.18, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.canvas.removeEventListener(
      "webglcontextrestored",
      this.handleContextRestored,
    );
    if (this.gl) {
      releaseWebGLResources(this.gl, this.program, this.buffer, true);
      this.gl = null;
    }
    this.program = null;
    this.buffer = null;
    this.uniforms = null;
    this.fallback2d = null;
  }
}
