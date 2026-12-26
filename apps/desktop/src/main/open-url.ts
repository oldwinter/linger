import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { hasControlChars, sanitizeExternalHttpUrl } from "./navigation.js";

const MAX_XDG_TARGET_LENGTH = 8192;
const DEFAULT_WAIT_MS = 5000;

// Extensions that can execute commands, launch desktop entries/bundles, or run
// scripts when passed to OS open handlers (`xdg-open`, `open`, `ShellExecute`).
const DANGEROUS_BUNDLE_EXTENSIONS = new Set([
  ".app",
  ".pkg",
  ".bundle",
  ".prefpane",
  ".workflow",
  ".action",
  ".kext",
  ".xpc",
]);

const DANGEROUS_FILE_EXTENSIONS = new Set([
  ...DANGEROUS_BUNDLE_EXTENSIONS,
  ".command",
  ".bat",
  ".cmd",
  ".com",
  ".exe",
  ".msi",
  ".msp",
  ".ps1",
  ".psm1",
  ".vbs",
  ".vbe",
  ".wsf",
  ".wsh",
  ".hta",
  ".scr",
  ".lnk",
  ".jar",
  ".jnlp",
  ".desktop",
  ".sh",
  ".bash",
  ".zsh",
  ".csh",
  ".ksh",
  ".fish",
  ".appimage",
  ".dmg",
  ".deb",
  ".rpm",
  ".flatpakref",
  ".snap",
  ".url",
  ".webloc",
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".xml",
  ".py",
  ".rb",
  ".pl",
  ".run",
  ".bin",
  ".elf",
  ".so",
  ".dylib",
  ".dll",
  ".reg",
  ".inf",
  ".pif",
  ".scf",
]);

const STRIPPED_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "ELECTRON_RUN_AS_NODE",
  "LD_PRELOAD",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "CDPATH",
  "IFS",
  "LINGER_COMPUTER_TOKEN",
  "TEAMHUB_LOCAL_IDENTITY_KEY",
]);

const SECRET_ENV_KEY_RE =
  /(?:^DYLD_|_API_KEY$|_SECRET$|_SECRET_KEY$|_TOKEN$|_PASSWORD$|_PRIVATE_KEY$)/i;

const MAILTO_ADDRESS_RE = /^[^@\s/\\]+@[^@\s/\\]+\.[^@\s/\\]+$/;

/**
 * Strips loader hooks, Electron runtime overrides, and sensitive tokens from
 * the environment passed to `xdg-open` and the external app it launches.
 */
export const sanitizeXdgEnv = (
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_KEYS.has(key) || SECRET_ENV_KEY_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
};

/**
 * Validates an external URL against a strict protocol allowlist (`http:`,
 * `https:`, and optionally `mailto:` when `allowMailto` is true). Rejects
 * `file:`, `javascript:`, `vbscript:`, `data:`, `smb:`, `search-ms:`,
 * `ms-msdt:`, Windows UNC paths, embedded credentials, and control characters.
 */
export const sanitizeExternalUrl = (
  rawUrl: string,
  options: { readonly allowMailto?: boolean } = {},
): string | undefined => {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_XDG_TARGET_LENGTH ||
    hasControlChars(rawUrl)
  ) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    return undefined;
  }
  const httpUrl = sanitizeExternalHttpUrl(trimmed);
  if (httpUrl) return httpUrl;
  if (options.allowMailto) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "mailto:" &&
        !parsed.username &&
        !parsed.password
      ) {
        const recipients = decodeURIComponent(parsed.pathname)
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (
          recipients.length > 0 &&
          recipients.every(
            (addr) => !hasControlChars(addr) && MAILTO_ADDRESS_RE.test(addr),
          )
        ) {
          return parsed.href;
        }
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
};

function isSafePosixDirectoryTarget(target: string): boolean {
  // Reject double-slash network/UNC-style paths (`//host/share`), backslashes,
  // and path traversal segments (`..`).
  if (target.startsWith("//") || target.includes("\\")) return false;
  const segments = target.split("/").filter(Boolean);
  if (segments.includes("..")) return false;
  for (let i = 0; i < segments.length; i += 1) {
    const ext = path.posix.extname(segments[i]!).toLowerCase();
    if (!ext) continue;
    if (DANGEROUS_BUNDLE_EXTENSIONS.has(ext)) return false;
    if (i === segments.length - 1 && DANGEROUS_FILE_EXTENSIONS.has(ext)) {
      return false;
    }
  }
  return true;
}

function normalizePosixDirectoryTarget(target: string): string {
  const normalized = path.posix.normalize(target);
  if (normalized === "/") return "/";
  // Strip trailing slashes so POSIX lstat inspects the path itself instead of
  // dereferencing a symlink when given `symlink/`.
  const stripped = normalized.replace(/\/+$/u, "");
  return stripped || "/";
}

/**
 * Validates a target passed to Linux `xdg-open`: allows only normalized
 * `http:` / `https:` URLs (without userinfo or control characters) or safe
 * absolute POSIX directory paths (never leading `-` flags, Windows UNC paths,
 * `..` traversals, executable/bundle extensions, or dangerous URL schemes such
 * as `file:`, `javascript:`, `vbscript:`, `data:`, `smb:`, `search-ms:`, or
 * `ms-msdt:`).
 */
export const sanitizeXdgTarget = (target: string): string => {
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    target.length > MAX_XDG_TARGET_LENGTH ||
    hasControlChars(target)
  ) {
    throw new Error("Invalid xdg-open target");
  }
  if (target.startsWith("-")) {
    throw new Error("Refusing option-like xdg-open target");
  }
  if (target.startsWith("\\\\") || target.startsWith("//")) {
    throw new Error("Refusing network UNC xdg-open target");
  }
  if (target.startsWith("/")) {
    if (!isSafePosixDirectoryTarget(target)) {
      throw new Error("Refusing unsafe local xdg-open path");
    }
    return normalizePosixDirectoryTarget(target);
  }
  const safeUrl = sanitizeExternalUrl(target);
  if (!safeUrl) {
    throw new Error("Refusing unsupported xdg-open URL");
  }
  return safeUrl;
};

// Electron's shell.openExternal on Linux starts xdg-open without waiting for
// it, so it reports success even with no xdg-open or no browser to open.
// This runs xdg-open the same way and waits for its verdict: it fails when
// xdg-open is missing or exits with an error, and counts as opened when it
// exits cleanly or is still running (the browser it started) after waitMs.
// Linux only: other platforms keep shell.openExternal.
export const openWithXdg = async (
  url: string,
  options: { readonly command?: string; readonly waitMs?: number } = {},
): Promise<void> => {
  let safeTarget = sanitizeXdgTarget(url);
  if (safeTarget.startsWith("/")) {
    const info = await lstat(safeTarget);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("Refusing non-directory local xdg-open target");
    }
    const resolved = await realpath(safeTarget);
    safeTarget = sanitizeXdgTarget(resolved);
  }
  const waitMs =
    typeof options.waitMs === "number" &&
    Number.isFinite(options.waitMs) &&
    options.waitMs >= 0
      ? options.waitMs
      : DEFAULT_WAIT_MS;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawn(options.command ?? "xdg-open", [safeTarget], {
      detached: true,
      stdio: "ignore",
      env: sanitizeXdgEnv(),
    });
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.unref();
      finish();
    }, waitMs);
    timer.unref?.();
    child.on("error", (error) => {
      finish(error);
    });
    child.once("exit", (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(`xdg-open exited with ${code ?? signal}`));
    });
  });
};
