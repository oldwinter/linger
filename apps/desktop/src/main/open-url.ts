import { spawn } from "node:child_process";

import { hasControlChars, sanitizeExternalHttpUrl } from "./navigation.js";

const MAX_XDG_TARGET_LENGTH = 8192;

/**
 * Validates a target passed to Linux `xdg-open`: allows only normalized
 * `http:` / `https:` URLs (without userinfo or control characters) or absolute
 * POSIX directory paths (never leading `-` flags or dangerous URL schemes such
 * as `file:`, `javascript:`, `vbscript:`, or `data:`).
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
  if (target.startsWith("/")) {
    return target;
  }
  const safeUrl = sanitizeExternalHttpUrl(target);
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
export const openWithXdg = (
  url: string,
  options: { readonly command?: string; readonly waitMs?: number } = {},
): Promise<void> =>
  new Promise((resolve, reject) => {
    let safeTarget: string;
    try {
      safeTarget = sanitizeXdgTarget(url);
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn(options.command ?? "xdg-open", [safeTarget], {
      detached: true,
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, options.waitMs ?? 5000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`xdg-open exited with ${code ?? signal}`));
    });
  });
