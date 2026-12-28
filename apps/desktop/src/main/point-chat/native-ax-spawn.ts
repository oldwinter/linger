import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { LINUX_ATSPI_PYTHON_SCRIPT } from "./linux-atspi-helper.js";
import type { PointNativeBridgeOptions } from "./native-ax-protocol.js";
import {
  buildWindowsUiaChildEnv,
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
  readonly failPermanentlyOnSpawnError: boolean;
}

const DARWIN_READY_TIMEOUT_MS = 2_000;
const NODE_SCRIPT_EXTENSIONS = new Set([".mjs", ".cjs", ".js"]);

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
          forceCold,
          readyTimeoutMs: options.readyTimeoutMs,
          coldReadyTimeoutMs: options.coldReadyTimeoutMs,
          warmReadyTimeoutMs: options.warmReadyTimeoutMs,
        }),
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

export function terminateWindowsProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {
      // Ignore taskkill errors when the process already exited or is unavailable.
    });
    killer.unref();
  } catch {
    // Ignore spawn errors; child.kill() is also invoked as fallback.
  }
}
