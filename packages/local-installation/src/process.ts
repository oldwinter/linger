import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { asError } from "@linger/service-kit";
export function windowsTreeTermination(
  child: {
    pid?: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  },
  systemRoot = process.env.SystemRoot || "C:\\Windows",
): { command: string; args: string[] } | undefined {
  if (
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0)
    throw new Error("Invalid owned process identifier");
  return {
    command: path.win32.join(
      systemRoot || "C:\\Windows",
      "System32",
      "taskkill.exe",
    ),
    args: ["/PID", String(child.pid), "/T", "/F"],
  };
}
export interface CommandTimeoutInfo {
  readonly code: "COMMAND_TIMEOUT";
  readonly substep: string;
  readonly commandName: string;
  readonly elapsedMs: number;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

const SAFE_TOKEN_RE = /[^a-zA-Z0-9_.:-]+/g;

function sanitizeTimeoutToken(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .replace(SAFE_TOKEN_RE, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned ? cleaned.slice(0, 64) : undefined;
}

function sanitizeExecutableName(executable: string): string {
  const base = path.basename(executable).replace(/\.exe$/i, "");
  return sanitizeTimeoutToken(base) ?? "command";
}

function finiteNonNegativeMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

/**
 * Extracts sanitized timeout metadata from a `COMMAND_TIMEOUT` error (walking
 * nested `cause` links). Never exposes paths, arguments, or secrets.
 */
export function extractCommandTimeoutInfo(
  error: unknown,
): CommandTimeoutInfo | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (typeof current === "object" && current !== null) {
      const record = current as Record<string, unknown>;
      if (record.code === "COMMAND_TIMEOUT") {
        const commandName =
          sanitizeTimeoutToken(
            typeof record.commandName === "string"
              ? record.commandName
              : undefined,
          ) ?? "command";
        const substep =
          sanitizeTimeoutToken(
            typeof record.substep === "string" ? record.substep : undefined,
          ) ?? commandName;
        const timeoutMs = finiteNonNegativeMs(record.timeoutMs);
        const idleTimeoutMs = finiteNonNegativeMs(record.idleTimeoutMs);
        const elapsedMs =
          finiteNonNegativeMs(record.elapsedMs) ??
          timeoutMs ??
          idleTimeoutMs ??
          0;
        return {
          code: "COMMAND_TIMEOUT",
          substep,
          commandName,
          elapsedMs,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
        };
      }
      current = record.cause;
    } else {
      break;
    }
  }
  return undefined;
}

export interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Stops the command after this long without any stdout or stderr output. */
  idleTimeoutMs?: number;
  /** Optional sanitized sub-step identifier included in timeout diagnostics. */
  stepName?: string;
  capture?: boolean;
  /** Private data sent directly to child stdin; never included in argv or env. */
  input?: string;
  inputStream?: Readable;
  /** Only terminal-driven system authorization may read from the controlling TTY. */
  inheritInput?: boolean;
  onOutput?: (chunk: string, stream?: "stdout" | "stderr") => void;
  /** Receives only stdout chunks (never interleaved with stderr). */
  onStdout?: (chunk: string) => void;
}
export async function runProcess(
  executable: string,
  args: string[],
  options: ProcessOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  if (options.signal?.aborted)
    throw new DOMException("Interrupted", "AbortError");
  if (
    (options.input !== undefined || options.inputStream) &&
    options.inheritInput
  )
    throw new Error("Command input cannot also inherit terminal input");
  if (options.input !== undefined && options.inputStream)
    throw new Error("Command input sources are mutually exclusive");
  const startedAt = Date.now();
  const commandName = sanitizeExecutableName(executable);
  const explicitStepName = sanitizeTimeoutToken(options.stepName);
  const substep = explicitStepName ?? commandName;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      detached: process.platform !== "win32" && !options.inheritInput,
      windowsHide: true,
      stdio: [
        options.inheritInput
          ? "inherit"
          : options.input !== undefined || options.inputStream
            ? "pipe"
            : "ignore",
        "pipe",
        "pipe",
      ],
    });
    let stdout = "",
      stderr = "",
      failure: Error | undefined,
      killTimer: ReturnType<typeof setTimeout> | undefined,
      idleTimeout: ReturnType<typeof setTimeout> | undefined,
      exited = false,
      settled = false;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform === "win32") {
          const invocation = windowsTreeTermination(child);
          if (!invocation) return;
          // Only the child created above is targeted. /T includes native
          // forwarding launchers' Node children; killing just the wrapper leaks them.
          const cleanup = spawn(invocation.command, invocation.args, {
            shell: false,
            windowsHide: true,
            stdio: "ignore",
          });
          cleanup.once("error", () => {
            try {
              child.kill(signal);
            } catch {
              /* Already gone. */
            }
          });
          return;
        }
        if (child.pid)
          process.kill(options.inheritInput ? child.pid : -child.pid, signal);
      } catch {
        /* The owned process tree has already exited. */
      }
    };
    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      if (idleTimeout) clearTimeout(idleTimeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
    };
    // Settle immediately once the direct child has exited under a failure so
    // detached grandchildren holding inherited stdio pipes cannot hang forever.
    const finishFailure = () => {
      if (settled || !failure) return;
      settled = true;
      kill("SIGKILL");
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      cleanup();
      reject(failure);
    };
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      if (exited) {
        finishFailure();
        return;
      }
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 500);
      killTimer.unref();
    };
    const abort = () => stop(new DOMException("Interrupted", "AbortError"));
    options.signal?.addEventListener("abort", abort, { once: true });
    const timeout = options.timeoutMs
      ? setTimeout(() => {
          const elapsedMs = Math.max(0, Date.now() - startedAt);
          const message = explicitStepName
            ? `Command timed out during ${explicitStepName} after ${elapsedMs}ms (limit ${options.timeoutMs}ms)`
            : "Command timed out";
          stop(
            Object.assign(new Error(message), {
              code: "COMMAND_TIMEOUT",
              substep,
              commandName,
              elapsedMs,
              timeoutMs: options.timeoutMs,
            }),
          );
        }, options.timeoutMs)
      : undefined;
    const armIdleTimeout = () => {
      if (!options.idleTimeoutMs || failure) return;
      if (idleTimeout) clearTimeout(idleTimeout);
      idleTimeout = setTimeout(() => {
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        const idleSeconds = Math.round(options.idleTimeoutMs! / 1000);
        const message = explicitStepName
          ? `Command produced no output during ${explicitStepName} for ${idleSeconds} s (elapsed ${elapsedMs}ms)`
          : `Command produced no output for ${idleSeconds} s`;
        stop(
          Object.assign(new Error(message), {
            code: "COMMAND_TIMEOUT",
            substep,
            commandName,
            elapsedMs,
            idleTimeoutMs: options.idleTimeoutMs,
          }),
        );
      }, options.idleTimeoutMs);
    };
    armIdleTimeout();
    const output = (value: string, stream: "stdout" | "stderr") => {
      if (failure) return;
      armIdleTimeout();
      if (
        options.capture !== false &&
        stdout.length + stderr.length + value.length > 2_000_000
      ) {
        stop(new Error("Command output exceeded limit"));
        return;
      }
      if (options.capture !== false) {
        if (stream === "stdout") stdout += value;
        else stderr += value;
      }
      try {
        if (stream === "stdout") options.onStdout?.(value);
        options.onOutput?.(value, stream);
      } catch (error) {
        stop(asError(error));
      }
    };
    child
      .stdout!.setEncoding("utf8")
      .on("data", (value: string) => output(value, "stdout"));
    child
      .stderr!.setEncoding("utf8")
      .on("data", (value: string) => output(value, "stderr"));
    child.once("error", () => {
      failure ??= Object.assign(new Error("Command executable unavailable"), {
        code: "COMMAND_EXECUTABLE_UNAVAILABLE",
      });
      finishFailure();
    });
    if (options.inputStream) {
      void pipeline(options.inputStream, child.stdin!).catch(() =>
        stop(new Error("Command archive input unavailable")),
      );
    }
    if (options.input !== undefined) {
      child.stdin!.on("error", () =>
        stop(
          Object.assign(new Error("Command stdin unavailable"), {
            code: "COMMAND_STDIN_UNAVAILABLE",
          }),
        ),
      );
      child.stdin!.end(options.input);
    }
    child.once("exit", () => {
      exited = true;
      if (failure) finishFailure();
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      if (failure) kill("SIGKILL");
      cleanup();
      if (failure) reject(failure);
      else resolve({ stdout, stderr, code: code ?? 5 });
    });
  });
}
