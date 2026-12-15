import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import {
  WRAPPED_IPC,
  type DesktopWrappedSetWallpaperResult,
} from "../shared/wrapped.js";

const execFileAsync = promisify(execFile);

export const MAX_WALLPAPER_PNG_BYTES = 15 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil((MAX_WALLPAPER_PNG_BYTES * 4) / 3) + 128;
const PNG_MAGIC_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const setWallpaperInput = z.object({
  dataUrl: z.string().min(16).max(MAX_BASE64_LENGTH),
  filenameHint: z.string().max(80).optional(),
});

// Constant AppleScript using argv parameter passing (zero string interpolation).
const MACOS_SET_WALLPAPER_SCRIPT = [
  "on run argv",
  "  set wallpaperFile to POSIX file (item 1 of argv)",
  '  tell application "System Events"',
  "    tell every desktop",
  "      set picture to wallpaperFile",
  "    end tell",
  "  end tell",
  "end run",
].join("\n");

// Constant PowerShell script reading the saved path from environment (zero string interpolation).
const WINDOWS_SET_WALLPAPER_SCRIPT = [
  "$target = $env:LINGERX_WALLPAPER_PATH",
  'if ([string]::IsNullOrWhiteSpace($target)) { throw "Missing wallpaper path" }',
  'Add-Type -TypeDefinition @"',
  "using System.Runtime.InteropServices;",
  "public static class LingerXWallpaperNative {",
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  "  public static extern bool SystemParametersInfo(int uAction, int uParam, string lpvParam, int fuWinIni);",
  "}",
  '"@',
  "$ok = [LingerXWallpaperNative]::SystemParametersInfo(20, 0, $target, 3)",
  'if (-not $ok) { throw "SystemParametersInfo failed" }',
].join("\n");

export interface SetWallpaperDeps {
  readonly userDataDir: string;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly applyPlatformWallpaper?: (
    filePath: string,
    platform: NodeJS.Platform,
  ) => Promise<void>;
}

export function sanitizeWallpaperSlug(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .toLowerCase()
    .replace(/\.png$/u, "")
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return cleaned || "lingerx-wrapped";
}

export function decodeValidatedPngPayload(dataUrl: string): Buffer {
  const trimmed = dataUrl.trim();
  const prefix = "data:image/png;base64,";
  const base64Body = trimmed.startsWith(prefix)
    ? trimmed.slice(prefix.length).trim()
    : trimmed;

  if (!base64Body || base64Body.length > MAX_BASE64_LENGTH) {
    throw new Error("Wallpaper payload exceeds the 15 MB limit or is empty.");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(base64Body)) {
    throw new Error("Wallpaper payload is not valid base64 PNG data.");
  }

  const buffer = Buffer.from(base64Body, "base64");
  if (buffer.byteLength < PNG_MAGIC_BYTES.byteLength) {
    throw new Error("Wallpaper payload is too small to be a valid PNG.");
  }
  if (buffer.byteLength > MAX_WALLPAPER_PNG_BYTES) {
    throw new Error("Wallpaper PNG exceeds the 15 MB size limit.");
  }
  if (!buffer.subarray(0, PNG_MAGIC_BYTES.byteLength).equals(PNG_MAGIC_BYTES)) {
    throw new Error("Wallpaper payload does not contain a valid PNG header.");
  }
  return buffer;
}

async function applyWallpaperOnPlatform(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<void> {
  if (platform === "darwin") {
    await execFileAsync(
      "osascript",
      ["-e", MACOS_SET_WALLPAPER_SCRIPT, filePath],
      {
        timeout: 15_000,
        windowsHide: true,
      },
    );
    return;
  }
  if (platform === "win32") {
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_SET_WALLPAPER_SCRIPT,
      ],
      {
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          LINGERX_WALLPAPER_PATH: filePath,
        },
      },
    );
    return;
  }
  throw new Error(
    "Automatic desktop wallpaper assignment is supported on macOS and Windows.",
  );
}

export async function setWrappedWallpaper(
  payload: unknown,
  deps: SetWallpaperDeps,
): Promise<DesktopWrappedSetWallpaperResult> {
  const parsed = setWallpaperInput.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid wallpaper request payload.",
    };
  }

  let pngBytes: Buffer;
  try {
    pngBytes = decodeValidatedPngPayload(parsed.data.dataUrl);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid PNG payload.",
    };
  }

  const wallpapersDir = path.resolve(deps.userDataDir, "wallpapers");
  const slug = sanitizeWallpaperSlug(parsed.data.filenameHint);
  const stamp = (deps.now ?? Date.now)();
  const filename = `${slug}-${stamp}.png`;
  const targetPath = path.resolve(wallpapersDir, filename);

  // Guard against any path escape outside <userData>/wallpapers/.
  const rel = path.relative(wallpapersDir, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return {
      ok: false,
      error: "Resolved wallpaper path is outside the wallpapers directory.",
    };
  }

  try {
    await mkdir(wallpapersDir, { recursive: true });
    await writeFile(targetPath, pngBytes);
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Failed to save wallpaper file: ${err.message}`
          : "Failed to save wallpaper file.",
    };
  }

  const platform = deps.platform ?? process.platform;
  const apply = deps.applyPlatformWallpaper ?? applyWallpaperOnPlatform;
  try {
    await apply(targetPath, platform);
    return { ok: true, path: targetPath };
  } catch (err) {
    return {
      ok: false,
      path: targetPath,
      error:
        err instanceof Error
          ? err.message
          : "Failed to apply desktop wallpaper.",
    };
  }
}

export function registerWrappedIpc(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  getUserDataDir: () => string,
): void {
  handleMainFrame(WRAPPED_IPC.setWallpaper, (payload) =>
    setWrappedWallpaper(payload, {
      userDataDir: getUserDataDir(),
    }),
  );
}
