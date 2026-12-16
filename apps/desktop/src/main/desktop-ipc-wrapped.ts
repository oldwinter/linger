import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import {
  WRAPPED_IPC,
  type DesktopWrappedSetWallpaperResult,
} from "../shared/wrapped.js";
import {
  hasForbiddenObjectKeys,
  sanitizeErrorForRenderer,
} from "./desktop-ipc-sanitizers.js";
import { hasControlChars } from "./navigation.js";

const execFileAsync = promisify(execFile);

export const MAX_WALLPAPER_PNG_BYTES = 15 * 1024 * 1024;
export const MAX_RETAINED_WALLPAPER_FILES = 2;
const DATA_URL_PREFIX = "data:image/png;base64,";
const MAX_BASE64_BODY_LENGTH = Math.ceil(MAX_WALLPAPER_PNG_BYTES / 3) * 4;
const MAX_DATA_URL_LENGTH = DATA_URL_PREFIX.length + MAX_BASE64_BODY_LENGTH;
const PNG_MAGIC_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const setWallpaperInput = z
  .object({
    dataUrl: z.string().min(16).max(MAX_DATA_URL_LENGTH),
    filenameHint: z
      .string()
      .max(80)
      .refine((value) => !hasControlChars(value), "Invalid filename hint")
      .optional(),
  })
  .strict();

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
  readonly maxRetainedFiles?: number;
  readonly writeTempFile?: (filePath: string, data: Buffer) => Promise<void>;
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
  if (!trimmed.startsWith(DATA_URL_PREFIX)) {
    throw new Error("Wallpaper payload must use a data:image/png;base64, URI.");
  }
  const base64Body = trimmed.slice(DATA_URL_PREFIX.length).trim();

  // Enforce strict pre-decode length check before allocating Buffer.from().
  if (base64Body.length === 0 || base64Body.length > MAX_BASE64_BODY_LENGTH) {
    throw new Error("Wallpaper payload exceeds the 15 MB limit or is empty.");
  }
  if (
    base64Body.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(base64Body)
  ) {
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
  if (hasControlChars(filePath)) {
    throw new Error("Wallpaper path contains invalid control characters.");
  }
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

const wallpaperDirLocks = new Map<string, Promise<void>>();

async function withWallpaperDirLock<T>(
  canonicalDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = wallpaperDirLocks.get(canonicalDir) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next);
  wallpaperDirLocks.set(canonicalDir, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (wallpaperDirLocks.get(canonicalDir) === tail) {
      wallpaperDirLocks.delete(canonicalDir);
    }
  }
}

/**
 * Keeps at most `maxRetained` completed generated PNG wallpapers in
 * `wallpapersDir` (always keeping `keepPath`). Never sweeps `.tmp` files so an
 * operation cannot delete a temporary file belonging to another write.
 */
async function pruneWallpaperDirectory(
  wallpapersDir: string,
  keepPath: string,
  maxRetained: number,
): Promise<void> {
  const cap = Math.max(1, Math.min(maxRetained, MAX_RETAINED_WALLPAPER_FILES));
  const keepName = path.basename(keepPath);
  let entries: string[];
  try {
    entries = await readdir(wallpapersDir);
  } catch {
    return;
  }

  const pngFiles: Array<{ name: string; fullPath: string; mtimeMs: number }> =
    [];
  for (const name of entries) {
    if (name.startsWith(".") || !name.endsWith(".png")) {
      continue;
    }
    const fullPath = path.resolve(wallpapersDir, name);
    const rel = path.relative(wallpapersDir, fullPath);
    if (
      rel.startsWith("..") ||
      path.isAbsolute(rel) ||
      rel.includes(path.sep)
    ) {
      continue;
    }
    try {
      const st = await lstat(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      pngFiles.push({ name, fullPath, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore files removed concurrently.
    }
  }

  // Keep `keepName` first, then newest prior PNGs up to `cap`.
  const others = pngFiles
    .filter((entry) => entry.name !== keepName)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  const keepLimit = Math.max(0, cap - 1);
  for (const stale of others.slice(keepLimit)) {
    await unlink(stale.fullPath).catch(() => {});
  }
}

export async function setWrappedWallpaper(
  payload: unknown,
  deps: SetWallpaperDeps,
): Promise<DesktopWrappedSetWallpaperResult> {
  if (hasForbiddenObjectKeys(payload)) {
    return {
      ok: false,
      error: "Invalid wallpaper request payload.",
    };
  }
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

  const userDataRoot = path.resolve(deps.userDataDir);
  const wallpapersDir = path.resolve(userDataRoot, "wallpapers");
  const slug = sanitizeWallpaperSlug(parsed.data.filenameHint);
  const stamp = (deps.now ?? Date.now)();
  const filename = `${slug}-${stamp}.png`;
  const targetPath = path.resolve(wallpapersDir, filename);

  // Guard against any path escape outside <userData>/wallpapers/.
  const rel = path.relative(wallpapersDir, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    return {
      ok: false,
      error: "Resolved wallpaper path is outside the wallpapers directory.",
    };
  }

  let realWallpapersDir: string;
  try {
    await mkdir(wallpapersDir, { recursive: true });
    // Verify realpath confinement so a symlinked wallpapersDir cannot escape userData.
    const [realRoot, resolvedWallpapersDir] = await Promise.all([
      realpath(userDataRoot),
      realpath(wallpapersDir),
    ]);
    const dirRel = path.relative(realRoot, resolvedWallpapersDir);
    if (dirRel.startsWith("..") || path.isAbsolute(dirRel)) {
      return {
        ok: false,
        error: "Wallpapers directory escapes userData.",
      };
    }
    realWallpapersDir = resolvedWallpapersDir;
  } catch (err) {
    return {
      ok: false,
      error: `Failed to save wallpaper file: ${sanitizeErrorForRenderer(err)}`,
    };
  }

  const writeTmp = deps.writeTempFile ?? writeFile;
  const maxRetained = deps.maxRetainedFiles ?? MAX_RETAINED_WALLPAPER_FILES;
  const platform = deps.platform ?? process.platform;
  const apply = deps.applyPlatformWallpaper ?? applyWallpaperOnPlatform;

  return withWallpaperDirLock(realWallpapersDir, async () => {
    const tempPath = path.resolve(
      wallpapersDir,
      `.${filename}.${process.pid}.${randomUUID()}.tmp`,
    );
    let renamed = false;
    try {
      await writeTmp(tempPath, pngBytes);
      await rename(tempPath, targetPath);
      renamed = true;
    } catch (err) {
      return {
        ok: false,
        error: `Failed to save wallpaper file: ${sanitizeErrorForRenderer(err)}`,
      };
    } finally {
      if (!renamed) {
        await unlink(tempPath).catch(() => {});
      }
    }

    try {
      await apply(targetPath, platform);
      await pruneWallpaperDirectory(wallpapersDir, targetPath, maxRetained);
      return { ok: true, path: targetPath };
    } catch (err) {
      // Still enforce bounded directory rotation so repeated apply failures never
      // accumulate unbounded PNGs, while preserving the just-saved targetPath so
      // the user can apply it manually from the path reported in the toast.
      await pruneWallpaperDirectory(wallpapersDir, targetPath, maxRetained);
      return {
        ok: false,
        path: targetPath,
        error: sanitizeErrorForRenderer(err),
      };
    }
  });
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
