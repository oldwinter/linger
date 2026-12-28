import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { redactCommandText } from "@linger/service-kit/command-redaction";

import { LINUX_ATSPI_PYTHON_SCRIPT } from "./linux-atspi-helper.js";
import type { PointNativeBridgeOptions } from "./native-ax-protocol.js";
import {
  buildWindowsUiaChildEnv,
  cleanupWindowsUiaCacheArtifactsForPid,
  resolveExpectedWindowsPowerShellArch,
  resolveWindowsUiaCacheDir,
  resolveWindowsUiaReadyTimeoutMs,
  WINDOWS_UIA_PS_SCRIPT,
} from "./windows-uia-helper.js";

export interface ReadyBudget {
  readonly timeoutMs: number;
  readonly budgetKind: "cold" | "warm" | "fixed";
}

export interface HelperSpawnSpec {
  readonly platform: NodeJS.Platform;
  readonly command: string;
  readonly args: readonly string[];
  readonly bootstrapStdin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveReadyBudget: (forceCold: boolean) => ReadyBudget;
  readonly cleanupForPid?: (pid: number) => void;
  readonly failPermanentlyOnSpawnError: boolean;
}

const DARWIN_READY_TIMEOUT_MS = 2_000;
const TASKKILL_FALLBACK_TIMEOUT_MS = 2_500;
const MAX_STDERR_RAW_LINE_CHARS = 16_384;
const NODE_SCRIPT_EXTENSIONS = new Set([".mjs", ".cjs", ".js"]);
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/iu;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/iu;
const LOOPBACK_URL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const URL_PORT_RE = /^\d{1,5}$/u;
const INCOMPLETE_URL_USERINFO_RE =
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)(\[[^\s\]/@"'<>]+\]|[^\s/@"'<>:[]+):([^\s/@"'<>]+)(?!@)/giu;

function isWaylandSession(env: NodeJS.ProcessEnv): boolean {
  const sessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase();
  if (sessionType === "wayland") return true;
  if (sessionType === "x11") return false;
  return Boolean(env.WAYLAND_DISPLAY) && !env.DISPLAY;
}

function normalizeFixedReadyTimeout(
  override: number | undefined,
  fallback: number,
): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return Math.max(50, Math.trunc(override));
  }
  return fallback;
}

function spawnSpecForBinary(
  platform: NodeJS.Platform,
  binaryPath: string,
  readyTimeoutMs: number,
): HelperSpawnSpec {
  const ext = path.extname(binaryPath).toLowerCase();
  const resolveReadyBudget = (): ReadyBudget => ({
    timeoutMs: readyTimeoutMs,
    budgetKind: "fixed",
  });
  if (NODE_SCRIPT_EXTENSIONS.has(ext)) {
    return {
      platform,
      command: process.execPath,
      args: [binaryPath, "--query-daemon"],
      resolveReadyBudget,
      failPermanentlyOnSpawnError: true,
    };
  }
  return {
    platform,
    command: binaryPath,
    args: ["--query-daemon"],
    resolveReadyBudget,
    failPermanentlyOnSpawnError: true,
  };
}

export function resolveSpawnSpec(
  options: PointNativeBridgeOptions,
): HelperSpawnSpec | null {
  const helperPath = options.helperBinaryPath?.trim() ?? "";
  const fixedTimeoutMs = normalizeFixedReadyTimeout(
    options.readyTimeoutMs,
    DARWIN_READY_TIMEOUT_MS,
  );
  if (options.platform === "darwin") {
    if (!helperPath || !existsSync(helperPath)) {
      return null;
    }
    return spawnSpecForBinary(options.platform, helperPath, fixedTimeoutMs);
  }
  if (options.platform === "win32") {
    if (helperPath && existsSync(helperPath)) {
      return spawnSpecForBinary(options.platform, helperPath, fixedTimeoutMs);
    }
    const cacheDir = resolveWindowsUiaCacheDir({ cacheDir: options.cacheDir });
    const expectedArch = resolveExpectedWindowsPowerShellArch();
    return {
      platform: options.platform,
      command: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        "-",
      ],
      bootstrapStdin: WINDOWS_UIA_PS_SCRIPT,
      env: buildWindowsUiaChildEnv(process.env, cacheDir),
      resolveReadyBudget: (forceCold) =>
        resolveWindowsUiaReadyTimeoutMs({
          cacheDir,
          expectedArch,
          forceCold,
          readyTimeoutMs: options.readyTimeoutMs,
          coldReadyTimeoutMs: options.coldReadyTimeoutMs,
          warmReadyTimeoutMs: options.warmReadyTimeoutMs,
        }),
      ...(cacheDir
        ? {
            cleanupForPid: (pid: number) =>
              cleanupWindowsUiaCacheArtifactsForPid(cacheDir, pid),
          }
        : {}),
      failPermanentlyOnSpawnError: true,
    };
  }
  if (options.platform === "linux") {
    if (isWaylandSession(process.env)) {
      return null;
    }
    if (helperPath && existsSync(helperPath)) {
      return spawnSpecForBinary(options.platform, helperPath, fixedTimeoutMs);
    }
    return {
      platform: options.platform,
      command: "python3",
      args: ["-u", "-c", LINUX_ATSPI_PYTHON_SCRIPT],
      resolveReadyBudget: () => ({
        timeoutMs: fixedTimeoutMs,
        budgetKind: "fixed",
      }),
      failPermanentlyOnSpawnError: true,
    };
  }
  return null;
}

function redactIncompleteUrlUserinfo(value: string): string {
  return value.replace(
    INCOMPLETE_URL_USERINFO_RE,
    (match, scheme: string, userOrHost: string, secretOrPort: string) => {
      if (
        /^https?:\/\/$/iu.test(scheme) &&
        LOOPBACK_URL_HOSTS.has(userOrHost.toLowerCase()) &&
        URL_PORT_RE.test(secretOrPort)
      ) {
        return match;
      }
      return `${scheme}${userOrHost}:[REDACTED]`;
    },
  );
}

/**
 * Redacts authorization/cookie headers, bearer/basic tokens, embedded URL
 * credentials (including incomplete/interrupted `scheme://user:pass` before
 * `@`), query/flag secrets, and home prefixes from helper stderr output.
 */
export function sanitizeHelperStderr(raw: string): string {
  if (!raw) return "";
  return redactIncompleteUrlUserinfo(redactCommandText(raw))
    .replace(
      /(\b(?:proxy-)?authorization[ \t]*[:=][ \t]*(?:(?:Bearer|Basic|Token)[ \t]+)?)[^\r\n]+/giu,
      "$1[REDACTED]",
    )
    .replace(/(\b(?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]+/giu, "$1[REDACTED]")
    .replace(
      /(\bBasic[ \t]+)(?!\[REDACTED\])[^\s,;"'&<>)}\]]+/giu,
      "$1[REDACTED]",
    )
    .replace(/\[REDACTED\](?!@)[^\s,;"'&<>)}\]\r\n]+/gu, "[REDACTED]");
}

/**
 * Line-buffered rolling stderr tail that sanitizes `currentLine` immediately
 * on every chunk append so unterminated lines never retain raw secret tokens
 * in memory, while still redacting secrets split across streamed `data` events
 * (mid-header, mid-scheme, mid-token, or across tail boundaries).
 */
export class StderrTailBuffer {
  private readonly maxTailChars: number;
  private sanitizedLines = "";
  private currentLine = "";
  private currentLineTruncated = false;
  private inPemBlock = false;

  constructor(maxTailChars = 2_048) {
    this.maxTailChars = Math.max(64, Math.trunc(maxTailChars));
  }

  append(chunk: string): void {
    if (!chunk) return;
    let offset = 0;
    while (offset < chunk.length) {
      const nlIndex = chunk.indexOf("\n", offset);
      if (nlIndex === -1) {
        this.appendPartialLine(chunk.slice(offset));
        return;
      }
      this.appendPartialLine(chunk.slice(offset, nlIndex));
      this.flushCurrentLine();
      offset = nlIndex + 1;
    }
  }

  read(): string {
    const trailing = this.currentLine
      ? this.inPemBlock
        ? "[REDACTED]"
        : sanitizeHelperStderr(this.currentLine)
      : "";
    const combined = sanitizeHelperStderr(this.sanitizedLines + trailing);
    const trimmed = combined.trim();
    return trimmed.length > this.maxTailChars
      ? trimmed.slice(-this.maxTailChars)
      : trimmed;
  }

  clear(): void {
    this.sanitizedLines = "";
    this.currentLine = "";
    this.currentLineTruncated = false;
    this.inPemBlock = false;
  }

  private appendPartialLine(segment: string): void {
    if (!segment || this.currentLineTruncated) return;
    if (this.inPemBlock) {
      if (PEM_END_RE.test(segment)) {
        this.inPemBlock = false;
      }
      this.currentLine = "[REDACTED]";
      return;
    }
    const remaining = MAX_STDERR_RAW_LINE_CHARS - this.currentLine.length;
    if (remaining <= 0) {
      this.currentLineTruncated = true;
      return;
    }
    const combined =
      segment.length <= remaining
        ? this.currentLine + segment
        : this.currentLine + segment.slice(0, remaining);
    if (segment.length > remaining) {
      this.currentLineTruncated = true;
    }
    if (PEM_BEGIN_RE.test(combined) && !PEM_END_RE.test(combined)) {
      this.inPemBlock = true;
    }
    this.currentLine = sanitizeHelperStderr(combined);
  }

  private flushCurrentLine(): void {
    const safeLine = this.inPemBlock
      ? "[REDACTED]"
      : sanitizeHelperStderr(this.currentLine);
    this.currentLine = "";
    this.currentLineTruncated = false;

    const next = `${this.sanitizedLines}${safeLine}\n`;
    this.sanitizedLines =
      next.length > this.maxTailChars ? next.slice(-this.maxTailChars) : next;
  }
}

/**
 * Terminates a helper process cleanly. On Windows, runs `taskkill /PID <pid> /T /F`
 * BEFORE falling back to `child.kill()` so the parent stays alive long enough
 * for `taskkill` to walk and terminate child compiler processes (`csc.exe`).
 */
export function terminateHelperProcess(
  child: ChildProcessWithoutNullStreams,
  platform: NodeJS.Platform,
  onFinished?: () => void,
): void {
  const closeStdinAndFinish = (): void => {
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    onFinished?.();
  };

  if (child.exitCode !== null || child.killed) {
    closeStdinAndFinish();
    return;
  }

  if (
    platform === "win32" &&
    typeof child.pid === "number" &&
    Number.isInteger(child.pid) &&
    child.pid > 0
  ) {
    let settled = false;
    const finalize = (killFallback: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      if (killFallback && child.exitCode === null && !child.killed) {
        try {
          child.kill();
        } catch {
          // Process already exited.
        }
      }
      closeStdinAndFinish();
    };

    const fallbackTimer = setTimeout(() => {
      finalize(true);
    }, TASKKILL_FALLBACK_TIMEOUT_MS);
    fallbackTimer.unref();

    try {
      const killer = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      killer.once("error", () => {
        finalize(true);
      });
      killer.once("exit", (code) => {
        finalize(code !== 0);
      });
      killer.unref();
      return;
    } catch {
      finalize(true);
      return;
    }
  }

  try {
    child.stdin.end();
  } catch {
    // Ignore already-closed stdin.
  }
  try {
    child.kill();
  } catch {
    // Process already exited.
  }
  onFinished?.();
}
