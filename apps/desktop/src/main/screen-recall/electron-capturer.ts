import { execFile } from "node:child_process";

import type { Logger } from "../log.js";
import { hasControlChars } from "../navigation.js";
import {
  evaluatePrivacyGuard,
  normalizePrivacyText,
} from "./privacy-exclusions.js";
import type {
  ActiveWindowInfo,
  CapturedFrame,
  ScreenCapturer,
} from "./types.js";

const DEFAULT_THUMBNAIL_WIDTH = 1280;
const DEFAULT_THUMBNAIL_HEIGHT = 720;
const DEFAULT_JPEG_QUALITY = 80;
const DEFAULT_PROBE_TIMEOUT_MS = 750;
const MIN_PROBE_TIMEOUT_MS = 50;
const MAX_PROBE_TIMEOUT_MS = 800;
const PROBE_MAX_BUFFER_BYTES = 64 * 1024;
const LUMA_GRID_DIMENSION = 8;
const LUMA_GRID_SIZE = LUMA_GRID_DIMENSION * LUMA_GRID_DIMENSION;
const BYTES_PER_BGRA_PIXEL = 4;

const PRIVATE_WINDOW_TITLE_PATTERNS = [
  "incognito",
  "inprivate",
  "private browsing",
  "private window",
  "private tab",
  "private mode",
  "guest profile",
  "tor browser",
  // Localized incognito / private browsing labels (zh-Hans, ja).
  "\u65e0\u75d5", // zh-Hans: incognito
  "\u9690\u79c1\u6d4f\u89c8", // zh-Hans: private browsing
  "\u79c1\u5bc6\u6d4f\u89c8", // zh-Hans: private browsing (Safari)
  "\u9690\u8eab\u6a21\u5f0f", // zh-Hans: incognito mode
  "プライバシー",
] as const;

const BRACKETED_PRIVATE_RE = /[[(]\s*private\s*[\])]/i;
const TITLE_APP_SEPARATOR_RE = /\s+[—–-]\s+/;
const XPROP_WINDOW_ID_RE = /0x([0-9a-fA-F]+)/;
const SAFE_X11_WINDOW_ID_RE = /^(?:0x[0-9a-fA-F]{1,16}|\d{1,20})$/;

const MACOS_ACTIVE_WINDOW_SCRIPT = [
  'tell application "System Events"',
  "  set frontProc to first application process whose frontmost is true",
  "  set appName to name of frontProc",
  '  set bundleId to ""',
  "  try",
  "    set rawBundle to bundle identifier of frontProc",
  "    if rawBundle is not missing value then set bundleId to rawBundle as text",
  "  end try",
  '  set winTitle to ""',
  "  try",
  "    set rawTitle to name of front window of frontProc",
  "    if rawTitle is not missing value then set winTitle to rawTitle as text",
  "  end try",
  "  return appName & linefeed & bundleId & linefeed & winTitle",
  "end tell",
].join("\n");

const WINDOWS_ACTIVE_WINDOW_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  'Add-Type -Namespace Linger -Name NativeWindow -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);\'',
  "$hwnd = [Linger.NativeWindow]::GetForegroundWindow()",
  "if ($hwnd -eq [IntPtr]::Zero) { exit 0 }",
  "$sb = New-Object System.Text.StringBuilder 512",
  "[void][Linger.NativeWindow]::GetWindowText($hwnd, $sb, $sb.Capacity)",
  "$procId = 0",
  "[void][Linger.NativeWindow]::GetWindowThreadProcessId($hwnd, [ref]$procId)",
  "$proc = Get-Process -Id $procId -ErrorAction SilentlyContinue",
  '$app = if ($proc) { $proc.ProcessName } else { "" }',
  "[Console]::WriteLine($hwnd.ToInt64())",
  "[Console]::WriteLine($app)",
  "[Console]::WriteLine($sb.ToString())",
].join("; ");

export interface DesktopCapturerSourcesOptions {
  types: ("window" | "screen")[];
  thumbnailSize?: { width: number; height: number };
  fetchWindowIcons?: boolean;
}

export interface DesktopCapturerResizedImage {
  isEmpty?(): boolean;
  toBitmap(): Buffer;
}

export interface DesktopCapturerThumbnail {
  isEmpty(): boolean;
  getSize(): { readonly width: number; readonly height: number };
  toJPEG?(quality: number): Buffer;
  toPNG(): Buffer;
  resize(options: {
    width?: number;
    height?: number;
  }): DesktopCapturerResizedImage;
  toBitmap(): Buffer;
}

export interface DesktopCapturerSourceLike {
  readonly id: string;
  readonly name: string;
  readonly display_id?: string;
  readonly thumbnail: DesktopCapturerThumbnail;
}

export interface DesktopCapturerApi {
  getSources(
    options: DesktopCapturerSourcesOptions,
  ): Promise<readonly DesktopCapturerSourceLike[]>;
}

export type CommandExecutor = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string | null>;

export interface ElectronScreenCapturerOptions {
  readonly desktopCapturer: DesktopCapturerApi;
  readonly platform?: NodeJS.Platform;
  /** macOS Screen Recording status (`systemPreferences.getMediaAccessStatus("screen")`). */
  readonly screenAccessStatus?: () => string;
  /** Optional foreground-window probe override; falls back to `desktopCapturer` windows when returning `null`. */
  readonly activeWindowProbe?: () => Promise<ActiveWindowInfo | null>;
  /** Optional command runner override for built-in OS foreground-window probes. */
  readonly execCommand?: CommandExecutor;
  readonly now?: () => number;
  readonly jpegQuality?: number;
  readonly thumbnailSize?: {
    readonly width: number;
    readonly height: number;
  };
  readonly probeTimeoutMs?: number;
  readonly log?: Logger;
}

export interface SelectedCaptureSource {
  readonly source: DesktopCapturerSourceLike;
  readonly matchedWindow: boolean;
}

const SAFE_WIN_DIR_RE = /^[A-Za-z]:\\[^;\r\n\0]+$/;

/**
 * Builds a minimal, secret-free environment for OS foreground-window probe
 * subprocesses (`osascript`, `powershell.exe`, `xdotool`, `xprop`).
 */
export function buildMinimalProbeEnv(
  platform: NodeJS.Platform = process.platform,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (platform === "win32") {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["SystemRoot", "WINDIR", "ComSpec", "TEMP", "TMP"]) {
      const value = sourceEnv[key];
      if (value && !hasControlChars(value) && !value.includes(";")) {
        env[key] = value;
      }
    }
    const candidateRoot = env.SystemRoot || env.WINDIR || "";
    const systemRoot = SAFE_WIN_DIR_RE.test(candidateRoot)
      ? candidateRoot
      : "C:\\Windows";
    env.PATH = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0;${systemRoot}\\System32;${systemRoot}`;
    return env;
  }

  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "C.UTF-8",
  };
  if (platform === "linux") {
    for (const key of [
      "DISPLAY",
      "XAUTHORITY",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
    ]) {
      const value = sourceEnv[key];
      if (value && !hasControlChars(value)) env[key] = value;
    }
  }
  return env;
}

function defaultExecCommand(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: "utf8",
        env: buildMinimalProbeEnv(platform),
      },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : null);
      },
    );
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function inferAppNameFromTitle(title: string): string {
  const trimmed = title.trim();
  if (!trimmed) return "";
  const parts = trimmed
    .split(TITLE_APP_SEPARATOR_RE)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length >= 2) {
    const candidate = parts[parts.length - 1] ?? "";
    if (candidate.length > 0 && candidate.length <= 64) {
      return candidate;
    }
  }
  return trimmed;
}

/**
 * Checks whether a window title indicates a private or incognito browsing session.
 */
export function isPrivateWindowTitle(title: string): boolean {
  const normalized = normalizePrivacyText(title);
  if (!normalized) return false;
  for (const pattern of PRIVATE_WINDOW_TITLE_PATTERNS) {
    if (normalized.includes(pattern)) {
      return true;
    }
  }
  return BRACKETED_PRIVATE_RE.test(normalized);
}

function withPrivateFlag(window: ActiveWindowInfo): ActiveWindowInfo {
  if (window.isPrivate) return window;
  if (isPrivateWindowTitle(window.windowTitle)) {
    return { ...window, isPrivate: true };
  }
  return window;
}

function extractQuotedStrings(line: string): string[] {
  const results: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (!inQuotes) {
      if (ch === '"') {
        inQuotes = true;
        current = "";
      }
      continue;
    }
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      results.push(current);
      inQuotes = false;
      continue;
    }
    current += ch;
  }
  return results;
}

function parseXpropWmClass(output: string): string {
  for (const rawLine of output.split(/\r?\n/)) {
    const eqIndex = rawLine.indexOf("=");
    if (eqIndex < 0) continue;
    const key = rawLine.slice(0, eqIndex);
    if (!key.startsWith("WM_CLASS")) continue;
    const quoted = extractQuotedStrings(rawLine.slice(eqIndex + 1));
    const className = (quoted[1] ?? quoted[0] ?? "").trim();
    if (className) return className;
  }
  return "";
}

function parseXpropWindowTitle(output: string): string {
  let fallbackTitle = "";
  for (const rawLine of output.split(/\r?\n/)) {
    const eqIndex = rawLine.indexOf("=");
    if (eqIndex < 0) continue;
    const key = rawLine.slice(0, eqIndex);
    const quoted = extractQuotedStrings(rawLine.slice(eqIndex + 1));
    const title = (quoted[0] ?? "").trim();
    if (!title) continue;
    if (key.startsWith("_NET_WM_NAME")) {
      return title;
    }
    if (key.startsWith("WM_NAME") && !fallbackTitle) {
      fallbackTitle = title;
    }
  }
  return fallbackTitle;
}

async function probeMacActiveWindow(
  execCommand: CommandExecutor,
  timeoutMs: number,
): Promise<ActiveWindowInfo | null> {
  const stdout = await execCommand(
    "osascript",
    ["-e", MACOS_ACTIVE_WINDOW_SCRIPT],
    timeoutMs,
  );
  if (!stdout) return null;

  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  const appName = (lines[0] ?? "").trim();
  const bundleId = (lines[1] ?? "").trim();
  const windowTitle = lines.slice(2).join(" ").replace(/\s+/g, " ").trim();

  if (!appName && !windowTitle) return null;

  const effectiveAppName = appName || inferAppNameFromTitle(windowTitle);
  const windowId = `darwin:${bundleId || effectiveAppName}`;
  return withPrivateFlag({
    windowId,
    appName: effectiveAppName,
    windowTitle,
    ...(bundleId ? { bundleId } : {}),
  });
}

async function probeWindowsActiveWindow(
  execCommand: CommandExecutor,
  timeoutMs: number,
): Promise<ActiveWindowInfo | null> {
  const stdout = await execCommand(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      WINDOWS_ACTIVE_WINDOW_SCRIPT,
    ],
    timeoutMs,
  );
  if (!stdout) return null;

  const lines = stdout.replace(/\r\n/g, "\n").split("\n");
  const hwnd = (lines[0] ?? "").trim();
  const appName = (lines[1] ?? "").trim();
  const windowTitle = lines.slice(2).join(" ").replace(/\s+/g, " ").trim();

  if (!appName && !windowTitle) return null;

  const effectiveAppName = appName || inferAppNameFromTitle(windowTitle);
  const windowId = `win32:${hwnd || effectiveAppName}`;
  return withPrivateFlag({
    windowId,
    appName: effectiveAppName,
    windowTitle,
  });
}

async function probeLinuxActiveWindow(
  execCommand: CommandExecutor,
  timeoutMs: number,
  now: () => number,
): Promise<ActiveWindowInfo | null> {
  const startedAt = now();
  const remaining = (): number => Math.max(0, timeoutMs - (now() - startedAt));

  const firstBudget = Math.max(
    MIN_PROBE_TIMEOUT_MS,
    Math.min(timeoutMs, Math.ceil(timeoutMs * 0.55)),
  );
  const xdotoolOut = await execCommand(
    "xdotool",
    ["getactivewindow", "getwindowname"],
    firstBudget,
  );
  if (xdotoolOut) {
    const lines = xdotoolOut.replace(/\r\n/g, "\n").split("\n");
    const rawId = (lines[0] ?? "").trim();
    const windowTitle = lines.slice(1).join(" ").replace(/\s+/g, " ").trim();
    if (rawId && SAFE_X11_WINDOW_ID_RE.test(rawId)) {
      let appName = "";
      const classBudget = remaining();
      if (classBudget >= MIN_PROBE_TIMEOUT_MS) {
        const classOut = await execCommand(
          "xprop",
          ["-id", rawId, "WM_CLASS"],
          classBudget,
        );
        if (classOut) {
          appName = parseXpropWmClass(classOut);
        }
      }
      if (appName || windowTitle) {
        return withPrivateFlag({
          windowId: `linux:${rawId}`,
          appName: appName || inferAppNameFromTitle(windowTitle),
          windowTitle,
        });
      }
    }
  }

  const rootBudget = remaining();
  if (rootBudget < MIN_PROBE_TIMEOUT_MS) return null;

  const rootOut = await execCommand(
    "xprop",
    ["-root", "_NET_ACTIVE_WINDOW"],
    Math.max(MIN_PROBE_TIMEOUT_MS, Math.ceil(rootBudget * 0.5)),
  );
  if (!rootOut) return null;

  const idMatch = XPROP_WINDOW_ID_RE.exec(rootOut);
  if (!idMatch?.[1]) return null;
  const numericId = Number.parseInt(idMatch[1], 16);
  if (!Number.isFinite(numericId) || numericId === 0) return null;
  const hexId = `0x${idMatch[1]}`;

  const propBudget = remaining();
  if (propBudget < MIN_PROBE_TIMEOUT_MS) return null;

  const propOut = await execCommand(
    "xprop",
    ["-id", hexId, "WM_CLASS", "_NET_WM_NAME", "WM_NAME"],
    propBudget,
  );
  if (!propOut) return null;

  const windowTitle = parseXpropWindowTitle(propOut);
  const wmClass = parseXpropWmClass(propOut);
  if (!windowTitle && !wmClass) return null;

  return withPrivateFlag({
    windowId: `linux:${hexId}`,
    appName: wmClass || inferAppNameFromTitle(windowTitle),
    windowTitle,
  });
}

function isScreenSource(source: DesktopCapturerSourceLike): boolean {
  return source.id.startsWith("screen:");
}

function scoreWindowSource(
  source: DesktopCapturerSourceLike,
  window: ActiveWindowInfo,
): number {
  if (source.id === window.windowId) {
    return 1_000;
  }

  const sourceName = source.name.trim().toLowerCase();
  if (!sourceName) return 0;

  const targetTitle = window.windowTitle.trim().toLowerCase();
  const targetApp = window.appName.trim().toLowerCase();

  let score = 0;

  if (targetTitle.length > 0) {
    if (sourceName === targetTitle) {
      score = 500;
    } else if (
      (targetTitle.length >= 2 && sourceName.includes(targetTitle)) ||
      (sourceName.length >= 2 && targetTitle.includes(sourceName))
    ) {
      const ratio =
        Math.min(sourceName.length, targetTitle.length) /
        Math.max(sourceName.length, targetTitle.length);
      score = 300 + Math.round(ratio * 40);
    }
  }

  if (targetApp.length > 0) {
    if (sourceName === targetApp) {
      score = Math.max(score, 200);
    } else if (
      (targetApp.length >= 2 && sourceName.includes(targetApp)) ||
      (sourceName.length >= 2 && targetApp.includes(sourceName))
    ) {
      if (score > 0) {
        score += 50;
      } else {
        score = 100;
      }
    }
  }

  return score;
}

/**
 * Selects the best non-empty `window` source matching the active window by ID,
 * title, or application name, falling back to the primary non-empty `screen` source.
 */
export function selectBestCaptureSource(
  sources: readonly DesktopCapturerSourceLike[],
  window: ActiveWindowInfo,
): SelectedCaptureSource | null {
  const nonEmptySources = sources.filter(
    (source) => source.thumbnail && !source.thumbnail.isEmpty(),
  );
  if (nonEmptySources.length === 0) return null;

  let bestWindow: DesktopCapturerSourceLike | null = null;
  let bestScore = 0;
  let primaryScreen: DesktopCapturerSourceLike | null = null;

  for (const source of nonEmptySources) {
    if (isScreenSource(source)) {
      primaryScreen ??= source;
      continue;
    }
    const score = scoreWindowSource(source, window);
    if (score > bestScore) {
      bestScore = score;
      bestWindow = source;
    }
  }

  if (bestWindow) {
    return { source: bestWindow, matchedWindow: true };
  }
  if (primaryScreen) {
    return { source: primaryScreen, matchedWindow: false };
  }
  return null;
}

/**
 * Computes a 64-element (8x8) grayscale luminance vector in `[0, 255]` from an
 * Electron `NativeImage.toBitmap()` BGRA buffer using ITU-R BT.601 weights.
 */
export function computeLumaGridFromBgraBitmap(
  bitmap: Buffer,
): readonly number[] | undefined {
  const pixelCount = Math.floor(bitmap.length / BYTES_PER_BGRA_PIXEL);
  if (pixelCount === 0) return undefined;

  const grid = new Array<number>(LUMA_GRID_SIZE);

  if (pixelCount === LUMA_GRID_SIZE) {
    for (let i = 0; i < LUMA_GRID_SIZE; i += 1) {
      const offset = i * BYTES_PER_BGRA_PIXEL;
      const b = bitmap[offset] ?? 0;
      const g = bitmap[offset + 1] ?? 0;
      const r = bitmap[offset + 2] ?? 0;
      grid[i] = clamp(Math.round(0.114 * b + 0.587 * g + 0.299 * r), 0, 255);
    }
    return grid;
  }

  for (let i = 0; i < LUMA_GRID_SIZE; i += 1) {
    const startPixel = Math.floor((i * pixelCount) / LUMA_GRID_SIZE);
    const endPixel = Math.max(
      startPixel + 1,
      Math.floor(((i + 1) * pixelCount) / LUMA_GRID_SIZE),
    );
    let sum = 0;
    let count = 0;
    for (let p = startPixel; p < endPixel && p < pixelCount; p += 1) {
      const offset = p * BYTES_PER_BGRA_PIXEL;
      const b = bitmap[offset] ?? 0;
      const g = bitmap[offset + 1] ?? 0;
      const r = bitmap[offset + 2] ?? 0;
      sum += 0.114 * b + 0.587 * g + 0.299 * r;
      count += 1;
    }
    grid[i] = count > 0 ? clamp(Math.round(sum / count), 0, 255) : 0;
  }
  return grid;
}

function computeThumbnailLumaGrid(
  thumbnail: DesktopCapturerThumbnail,
): readonly number[] | undefined {
  try {
    const resized = thumbnail.resize({
      width: LUMA_GRID_DIMENSION,
      height: LUMA_GRID_DIMENSION,
    });
    if (resized.isEmpty?.()) return undefined;
    const bitmap = resized.toBitmap();
    return computeLumaGridFromBgraBitmap(bitmap);
  } catch {
    return undefined;
  }
}

interface EncodedThumbnail {
  readonly imageBytes: Buffer;
  readonly mimeType: "image/jpeg" | "image/png";
}

function encodeThumbnail(
  thumbnail: DesktopCapturerThumbnail,
  jpegQuality: number,
): EncodedThumbnail | null {
  if (typeof thumbnail.toJPEG === "function") {
    try {
      const jpegBytes = thumbnail.toJPEG(jpegQuality);
      if (jpegBytes.length > 0) {
        return { imageBytes: jpegBytes, mimeType: "image/jpeg" };
      }
    } catch {
      // Fall back to PNG encoding below.
    }
  }

  try {
    const pngBytes = thumbnail.toPNG();
    if (pngBytes.length > 0) {
      return { imageBytes: pngBytes, mimeType: "image/png" };
    }
  } catch {
    return null;
  }

  return null;
}

export interface ProbeForegroundAppOptions {
  readonly platform?: NodeJS.Platform;
  readonly execCommand?: CommandExecutor;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Probes the OS foreground application name using minimal, secret-free bounded
 * subprocesses (`osascript`, `powershell.exe` with `windowsHide: true`, or
 * `xdotool`/`xprop`), returning `undefined` when unavailable.
 */
export async function probeForegroundAppName(
  options: ProbeForegroundAppOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? (() => Date.now());
  const execCommand: CommandExecutor =
    options.execCommand ??
    ((file, args, timeoutMs) =>
      defaultExecCommand(file, args, timeoutMs, platform));
  const timeoutMs = clamp(
    Math.round(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    MIN_PROBE_TIMEOUT_MS,
    MAX_PROBE_TIMEOUT_MS,
  );
  try {
    let windowInfo: ActiveWindowInfo | null = null;
    switch (platform) {
      case "darwin":
        windowInfo = await probeMacActiveWindow(execCommand, timeoutMs);
        break;
      case "win32":
        windowInfo = await probeWindowsActiveWindow(execCommand, timeoutMs);
        break;
      case "linux":
        windowInfo = await probeLinuxActiveWindow(execCommand, timeoutMs, now);
        break;
      default:
        return undefined;
    }
    const appName = windowInfo?.appName.trim();
    return appName ? appName : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates a `ScreenCapturer` backed by Electron's `desktopCapturer` with
 * macOS Screen Recording permission gating, lightweight cross-platform active
 * window resolution, JPEG/PNG encoding, and native 8x8 BGRA luma grid computation.
 */
export function createElectronScreenCapturer(
  options: ElectronScreenCapturerOptions,
): ScreenCapturer {
  const platform = options.platform ?? process.platform;
  const execCommand: CommandExecutor =
    options.execCommand ??
    ((file, args, timeoutMs) =>
      defaultExecCommand(file, args, timeoutMs, platform));
  const now = options.now ?? (() => Date.now());
  const jpegQuality = clamp(
    Math.round(options.jpegQuality ?? DEFAULT_JPEG_QUALITY),
    1,
    100,
  );
  const thumbnailSize = {
    width: Math.max(
      1,
      Math.round(options.thumbnailSize?.width ?? DEFAULT_THUMBNAIL_WIDTH),
    ),
    height: Math.max(
      1,
      Math.round(options.thumbnailSize?.height ?? DEFAULT_THUMBNAIL_HEIGHT),
    ),
  };
  const probeTimeoutMs = clamp(
    Math.round(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    MIN_PROBE_TIMEOUT_MS,
    MAX_PROBE_TIMEOUT_MS,
  );

  // On macOS, calling desktopCapturer.getSources triggers an OS Screen Recording
  // prompt if access is not already granted, so fail closed unless verified granted.
  function hasScreenRecordingAccess(): boolean {
    if (platform !== "darwin") return true;
    if (!options.screenAccessStatus) return false;
    try {
      return options.screenAccessStatus() === "granted";
    } catch {
      return false;
    }
  }

  async function probeActiveWindowByOs(): Promise<ActiveWindowInfo | null> {
    if (options.activeWindowProbe) {
      return await options.activeWindowProbe();
    }
    switch (platform) {
      case "darwin":
        return await probeMacActiveWindow(execCommand, probeTimeoutMs);
      case "win32":
        return await probeWindowsActiveWindow(execCommand, probeTimeoutMs);
      case "linux":
        return await probeLinuxActiveWindow(execCommand, probeTimeoutMs, now);
      default:
        return null;
    }
  }

  async function fallbackWindowFromDesktopCapturer(): Promise<ActiveWindowInfo | null> {
    if (!hasScreenRecordingAccess()) return null;

    let sources: readonly DesktopCapturerSourceLike[];
    try {
      sources = await options.desktopCapturer.getSources({
        types: ["window"],
        thumbnailSize: { width: 0, height: 0 },
        fetchWindowIcons: false,
      });
    } catch (error) {
      options.log?.warn("screen_recall.window_fallback_failed", {
        error: String(error),
      });
      return null;
    }

    for (const source of sources) {
      if (isScreenSource(source)) continue;
      const title = source.name.trim();
      if (!title) continue;
      return withPrivateFlag({
        windowId: source.id,
        appName: inferAppNameFromTitle(title),
        windowTitle: title,
      });
    }

    return null;
  }

  return {
    async getActiveWindow(): Promise<ActiveWindowInfo | null> {
      if (!hasScreenRecordingAccess()) return null;

      try {
        const probed = await probeActiveWindowByOs();
        if (probed) {
          return withPrivateFlag(probed);
        }
      } catch (error) {
        options.log?.warn("screen_recall.active_window_probe_failed", {
          platform,
          error: String(error),
        });
      }

      return await fallbackWindowFromDesktopCapturer();
    },

    async captureActiveWindow(
      window: ActiveWindowInfo,
    ): Promise<CapturedFrame | null> {
      if (!hasScreenRecordingAccess()) return null;

      let sources: readonly DesktopCapturerSourceLike[];
      try {
        sources = await options.desktopCapturer.getSources({
          types: ["window", "screen"],
          thumbnailSize: {
            width: thumbnailSize.width,
            height: thumbnailSize.height,
          },
          fetchWindowIcons: false,
        });
      } catch (error) {
        options.log?.warn("screen_recall.desktop_capturer_failed", {
          error: String(error),
        });
        return null;
      }

      const selected = selectBestCaptureSource(sources, window);
      if (!selected) return null;

      // Fail closed when falling back to a full-screen source if the active
      // window title could not be verified OR if any visible window on screen
      // is a private/incognito window, password manager, or sensitive surface.
      if (!selected.matchedWindow) {
        if (!window.windowTitle.trim()) {
          return null;
        }
        const hasVisibleSensitiveWindow = sources.some((source) => {
          if (
            isScreenSource(source) ||
            !source.thumbnail ||
            source.thumbnail.isEmpty()
          ) {
            return false;
          }
          const title = source.name.trim();
          if (!title) return false;
          if (isPrivateWindowTitle(title)) return true;
          const inferredApp = inferAppNameFromTitle(title) || title;
          const builtinGuard = {
            enabled: true,
            paused: false,
            exclusions: { blockedApps: [], blockedTitlePatterns: [] },
          } as const;
          const inferredVerdict = evaluatePrivacyGuard(
            {
              windowId: source.id,
              appName: inferredApp,
              windowTitle: title,
            },
            builtinGuard,
          );
          if (!inferredVerdict.allowed) return true;
          // Also evaluate with the full window title as appName so titles
          // formatted as "AppName - Document" (e.g. "KeePassXC - Database.kdbx")
          // cannot evade password-manager app exclusions.
          const fullTitleVerdict = evaluatePrivacyGuard(
            {
              windowId: source.id,
              appName: title,
              windowTitle: title,
            },
            builtinGuard,
          );
          return !fullTitleVerdict.allowed;
        });
        if (hasVisibleSensitiveWindow) {
          return null;
        }
      }

      const { thumbnail } = selected.source;
      const encoded = encodeThumbnail(thumbnail, jpegQuality);
      if (!encoded) return null;

      const size = thumbnail.getSize();
      const lumaGrid = computeThumbnailLumaGrid(thumbnail);

      // Enrich window metadata when the matched window source reveals a title
      // that the OS probe could not read (e.g. macOS without Accessibility),
      // allowing CapturePipeline's post-capture privacy guard to re-verify it.
      const matchedTitle = selected.matchedWindow
        ? selected.source.name.trim()
        : "";
      const effectiveWindow = withPrivateFlag({
        ...window,
        ...(window.windowTitle.trim().length === 0 && matchedTitle.length > 0
          ? { windowTitle: matchedTitle }
          : {}),
        ...(selected.matchedWindow && isPrivateWindowTitle(matchedTitle)
          ? { isPrivate: true }
          : {}),
      });

      return {
        window: effectiveWindow,
        capturedAtMs: now(),
        mimeType: encoded.mimeType,
        imageBytes: encoded.imageBytes,
        ...(lumaGrid ? { lumaGrid } : {}),
        ...(size.width > 0 && size.height > 0
          ? { width: size.width, height: size.height }
          : {}),
      };
    },
  };
}
