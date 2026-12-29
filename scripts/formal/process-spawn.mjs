import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Metacharacters that cmd.exe or .cmd/.bat scripts can reinterpret even when
// wrapped in quotes (env/delayed expansion, quote breakout, chaining, pipes,
// redirection, caret escapes, or backticks). Parentheses are allowed inside
// double-quoted tokens (for paths like C:\Program Files (x86)\...).
const WINDOWS_BATCH_METACHAR_PATTERN = /["%!&|<>^`]/;
const WINDOWS_BATCH_SAFE_BARE_PATTERN = /^[A-Za-z0-9_./\\:@+-]+$/;
const WINDOWS_BATCH_EXTENSION_PATTERN = /\.(?:cmd|bat)$/i;
const PNPM_JS_BASENAME_PATTERN = /^pnpm\.(?:c|m)?js$/i;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;

function hasAsciiControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function readEnvCaseInsensitive(env, name) {
  if (!env || typeof env !== "object") return undefined;
  if (typeof env[name] === "string") return env[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function isPositivePid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function isEnoentError(error) {
  return Boolean(error && typeof error === "object" && error.code === "ENOENT");
}

function isStrictWindowsAbsolutePath(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || hasAsciiControlChar(trimmed)) return false;
  if (!path.win32.isAbsolute(trimmed)) return false;
  if (!WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(trimmed)) return false;
  const segments = trimmed.split(/[\\/]+/);
  return !segments.includes("..") && !segments.includes(".");
}

function checkRegularFile(filePath, { statSync, existsSync } = {}) {
  try {
    if (typeof statSync === "function") {
      return Boolean(statSync(filePath)?.isFile?.());
    }
    if (typeof existsSync === "function" && existsSync !== fs.existsSync) {
      const result = existsSync(filePath);
      return typeof result === "boolean" ? result : Boolean(result?.isFile?.());
    }
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isWindowsBatchFile(executable) {
  const trimmed = String(executable ?? "")
    .trim()
    .replace(/[. ]+$/, "");
  return WINDOWS_BATCH_EXTENSION_PATTERN.test(trimmed);
}

export function resolvePnpmJsEntrypoint(env = process.env, fileCheck) {
  const npmExecPath = readEnvCaseInsensitive(env, "npm_execpath")?.trim();
  if (!npmExecPath || hasAsciiControlChar(npmExecPath)) {
    return undefined;
  }
  const baseName = path.win32.basename(npmExecPath);
  if (!PNPM_JS_BASENAME_PATTERN.test(baseName)) {
    return undefined;
  }
  const checkOptions =
    typeof fileCheck === "function"
      ? fileCheck === fs.statSync
        ? { statSync: fileCheck }
        : { existsSync: fileCheck }
      : fileCheck && typeof fileCheck === "object"
        ? fileCheck
        : undefined;
  return checkRegularFile(npmExecPath, checkOptions) ? npmExecPath : undefined;
}

export function quoteWindowsBatchToken(token, label = "argument") {
  if (typeof token !== "string") {
    throw new Error(`Windows cmd.exe ${label} must be a string`);
  }
  if (
    hasAsciiControlChar(token) ||
    WINDOWS_BATCH_METACHAR_PATTERN.test(token)
  ) {
    throw new Error(
      `Unsafe Windows cmd.exe metacharacter in ${label}: ${JSON.stringify(token)}`,
    );
  }
  if (token.length === 0) {
    return '""';
  }
  if (WINDOWS_BATCH_SAFE_BARE_PATTERN.test(token)) {
    return token;
  }
  const escaped = token.replace(/(\\*)$/, "$1$1");
  return `"${escaped}"`;
}

export function resolveWindowsComSpec(env = process.env) {
  const comspec = readEnvCaseInsensitive(env, "ComSpec")?.trim();
  if (isStrictWindowsAbsolutePath(comspec) && !/[\\/]$/.test(comspec)) {
    return comspec;
  }
  const rawSystemRoot = readEnvCaseInsensitive(env, "SystemRoot")?.trim();
  const rawWindir = readEnvCaseInsensitive(env, "windir")?.trim();
  const systemRoot = isStrictWindowsAbsolutePath(rawSystemRoot)
    ? rawSystemRoot
    : isStrictWindowsAbsolutePath(rawWindir)
      ? rawWindir
      : "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "cmd.exe");
}

/**
 * Resolves a command array into a safe child_process spawn specification.
 * On Windows (Node 26 / CVE-2024-27980), direct spawn() of .cmd/.bat shims
 * with shell: false throws synchronous EINVAL. Prefer direct Node execution of
 * pnpm's JS entrypoint (npm_execpath) when available; otherwise route .cmd/.bat
 * shims through ComSpec (/d /s /c) with shell: false, windowsHide: true,
 * windowsVerbatimArguments: true, and strict metacharacter rejection.
 */
export function resolveFormalCommandLaunch(
  command,
  {
    platform = process.platform,
    env = process.env,
    execPath = process.execPath,
    statSync,
    existsSync,
  } = {},
) {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    typeof command[0] !== "string" ||
    !command[0].trim()
  ) {
    throw new Error("Command must be a non-empty array with an executable");
  }

  const rawExecutable = command[0];
  const rawArgs = command.slice(1).map((arg) => String(arg));

  if (rawExecutable === "node") {
    return {
      command: execPath,
      args: rawArgs,
      shell: false,
      windowsVerbatimArguments: false,
    };
  }

  if (platform === "win32") {
    const normalizedLower = rawExecutable.trim().toLowerCase();
    let batchTarget;
    if (normalizedLower === "pnpm" || normalizedLower === "pnpm.cmd") {
      const pnpmJs = resolvePnpmJsEntrypoint(env, { statSync, existsSync });
      if (pnpmJs) {
        return {
          command: execPath,
          args: [pnpmJs, ...rawArgs],
          shell: false,
          windowsVerbatimArguments: false,
        };
      }
      batchTarget = "pnpm.cmd";
    } else if (isWindowsBatchFile(rawExecutable)) {
      batchTarget = rawExecutable;
    }

    if (batchTarget) {
      const quotedExe = quoteWindowsBatchToken(batchTarget, "executable");
      const quotedArgs = rawArgs.map((arg, index) =>
        quoteWindowsBatchToken(arg, `argument[${index}]`),
      );
      const commandLine = [quotedExe, ...quotedArgs].join(" ");
      const comspec = resolveWindowsComSpec(env);
      return {
        command: comspec,
        args: ["/d", "/s", "/c", `"${commandLine}"`],
        shell: false,
        windowsVerbatimArguments: true,
        ...(comspec.toLowerCase() !== "cmd.exe"
          ? { fallbackCommand: "cmd.exe" }
          : {}),
      };
    }
  }

  return {
    command: rawExecutable,
    args: rawArgs,
    shell: false,
    windowsVerbatimArguments: false,
  };
}

function appendBounded(chunks, chunk, state) {
  if (state.bytes >= MAX_OUTPUT_BYTES) return;
  const remaining = MAX_OUTPUT_BYTES - state.bytes;
  if (chunk.length <= remaining) {
    chunks.push(chunk);
    state.bytes += chunk.length;
  } else {
    chunks.push(chunk.subarray(0, remaining));
    state.bytes = MAX_OUTPUT_BYTES;
  }
}

function destroyChildStreams(child) {
  for (const stream of [child?.stdout, child?.stderr]) {
    if (!stream) continue;
    try {
      stream.removeAllListeners?.("data");
      stream.on?.("error", () => {});
      stream.destroy?.();
    } catch {
      // Ignore stream cleanup failures on timeout.
    }
  }
}

export function terminateProcessTree(
  child,
  {
    platform = process.platform,
    spawnImpl = spawn,
    useProcessGroup = false,
    signal = "SIGKILL",
    killProcessImpl,
    killFallbackMs = 150,
    isChildClosed,
    onTreeCleanupDone,
  } = {},
) {
  const pid = child?.pid;
  if (platform === "win32") {
    const killRootFallback = () => {
      if (isChildClosed?.()) return;
      try {
        child?.kill?.("SIGKILL");
      } catch {
        // Ignore kill failures when the child has already exited.
      }
    };

    if (!isPositivePid(pid)) {
      killRootFallback();
      onTreeCleanupDone?.({ usedFallback: true });
      return () => {};
    }

    let done = false;
    let killerExited = false;
    let killerCleaned = false;
    let fallbackTimer;
    let killer;

    const cleanupKiller = (terminateIfRunning) => {
      if (killerCleaned) return;
      killerCleaned = true;
      destroyChildStreams(killer);
      if (
        terminateIfRunning &&
        !killerExited &&
        killer?.exitCode == null &&
        killer?.signalCode == null
      ) {
        try {
          killer?.kill?.("SIGKILL");
        } catch {
          // Ignore kill failures when the taskkill helper has already exited.
        }
      }
      killer?.unref?.();
    };

    const complete = (triggerFallback, terminateKiller) => {
      if (done) return;
      done = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
      cleanupKiller(terminateKiller);
      if (triggerFallback) {
        killRootFallback();
      }
      onTreeCleanupDone?.({ usedFallback: triggerFallback });
    };

    try {
      killer = spawnImpl("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        shell: false,
        windowsHide: true,
      });
    } catch {
      complete(true, false);
      return () => {};
    }

    if (!killer || typeof killer.on !== "function") {
      complete(true, true);
      return () => {};
    }

    killer.on("exit", () => {
      killerExited = true;
    });
    killer.on("error", () => {
      complete(true, true);
    });
    killer.on("close", (code) => {
      killerExited = true;
      complete(code !== 0, false);
    });
    fallbackTimer = setTimeout(() => {
      complete(true, true);
    }, killFallbackMs);

    return () => {
      done = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
      cleanupKiller(true);
    };
  }

  let killedGroup = false;
  const effectiveKill =
    killProcessImpl ??
    (spawnImpl === spawn ? process.kill.bind(process) : undefined);
  if (
    useProcessGroup &&
    isPositivePid(pid) &&
    typeof effectiveKill === "function"
  ) {
    try {
      effectiveKill(-pid, signal);
      killedGroup = true;
    } catch {
      // Fall back to direct child.kill() on ESRCH/EPERM or non-group processes.
    }
  }
  if (!killedGroup) {
    try {
      child?.kill?.(signal);
    } catch {
      // Ignore kill failures when the child has already exited.
    }
  }
  onTreeCleanupDone?.({ usedFallback: !killedGroup });
  return () => {};
}

export function spawnFormalProcess(
  command,
  {
    cwd,
    env,
    timeoutMs = 0,
    platform = process.platform,
    execPath = process.execPath,
    statSync,
    existsSync,
    spawnImpl = spawn,
    killProcessImpl,
  } = {},
) {
  let launch;
  try {
    launch = resolveFormalCommandLaunch(command, {
      platform,
      env: env ?? process.env,
      execPath,
      statSync,
      existsSync,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Promise.resolve({
      stdout: "",
      stderr: "",
      output: "",
      exitCode: null,
      timedOut: false,
      error: message,
    });
  }

  const useDetachedProcessGroup = platform !== "win32" && timeoutMs > 0;
  const settleGraceMs =
    timeoutMs > 0 ? Math.min(250, Math.max(50, Math.floor(timeoutMs / 2))) : 0;
  const escalationMs =
    settleGraceMs > 0 ? Math.max(10, Math.floor(settleGraceMs / 2)) : 0;
  const win32KillFallbackMs =
    settleGraceMs > 0 ? Math.min(250, Math.max(100, settleGraceMs)) : 0;
  const win32PostCleanupGraceMs =
    settleGraceMs > 0 ? Math.min(100, settleGraceMs) : 0;

  return new Promise((resolve) => {
    let settled = false;

    const runAttempt = (cmd, allowFallback) => {
      const canFallback =
        allowFallback &&
        Boolean(launch.fallbackCommand) &&
        cmd.toLowerCase() !== launch.fallbackCommand.toLowerCase();

      let child;
      try {
        child = spawnImpl(cmd, launch.args, {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
          ...(useDetachedProcessGroup ? { detached: true } : {}),
          ...(launch.windowsVerbatimArguments
            ? { windowsVerbatimArguments: true }
            : {}),
          windowsHide: true,
        });
      } catch (error) {
        if (canFallback && isEnoentError(error)) {
          runAttempt(launch.fallbackCommand, false);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        settled = true;
        resolve({
          stdout: "",
          stderr: "",
          output: "",
          exitCode: null,
          timedOut: false,
          error: message,
        });
        return;
      }

      const stdoutChunks = [];
      const stderrChunks = [];
      const stdoutState = { bytes: 0 };
      const stderrState = { bytes: 0 };
      let timedOut = false;
      let sentSigkill = false;
      let childClosed = false;
      let closedCode = null;
      let waitingForWin32TreeCleanup = false;
      let spawnError;
      let abandoned = false;
      let killTimer;
      let settleTimer;
      let cancelTreeCleanup;

      const clearTimers = () => {
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (settleTimer) clearTimeout(settleTimer);
        cancelTreeCleanup?.();
        cancelTreeCleanup = undefined;
      };

      const finish = (code) => {
        if (abandoned || settled) return;
        settled = true;
        clearTimers();
        if (timedOut && platform !== "win32" && !sentSigkill) {
          sentSigkill = true;
          terminateProcessTree(child, {
            platform,
            spawnImpl,
            useProcessGroup: useDetachedProcessGroup,
            signal: "SIGKILL",
            killProcessImpl,
          });
        }
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        resolve({
          stdout,
          stderr,
          output: `${stdout}${stderr}`,
          exitCode: code,
          timedOut,
          error: spawnError ? spawnError.message : undefined,
        });
      };

      const armSettleTimer = (delayMs) => {
        if (abandoned || settled || settleTimer) return;
        settleTimer = setTimeout(() => {
          finish(childClosed ? closedCode : null);
        }, delayMs);
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (abandoned || settled) return;
              timedOut = true;
              destroyChildStreams(child);
              if (platform === "win32") {
                sentSigkill = true;
                waitingForWin32TreeCleanup = true;
                cancelTreeCleanup = terminateProcessTree(child, {
                  platform,
                  spawnImpl,
                  useProcessGroup: false,
                  signal: "SIGKILL",
                  killProcessImpl,
                  killFallbackMs: win32KillFallbackMs,
                  isChildClosed: () => childClosed,
                  onTreeCleanupDone: () => {
                    waitingForWin32TreeCleanup = false;
                    if (abandoned || settled) return;
                    if (childClosed) {
                      finish(closedCode);
                      return;
                    }
                    armSettleTimer(win32PostCleanupGraceMs);
                  },
                });
                return;
              }

              terminateProcessTree(child, {
                platform,
                spawnImpl,
                useProcessGroup: useDetachedProcessGroup,
                signal: "SIGTERM",
                killProcessImpl,
              });
              if (abandoned || settled) return;
              killTimer = setTimeout(() => {
                if (abandoned || settled) return;
                sentSigkill = true;
                terminateProcessTree(child, {
                  platform,
                  spawnImpl,
                  useProcessGroup: useDetachedProcessGroup,
                  signal: "SIGKILL",
                  killProcessImpl,
                });
              }, escalationMs);
              armSettleTimer(settleGraceMs);
            }, timeoutMs)
          : undefined;

      child.stdout?.on("data", (chunk) => {
        if (!abandoned) appendBounded(stdoutChunks, chunk, stdoutState);
      });
      child.stderr?.on("data", (chunk) => {
        if (!abandoned) appendBounded(stderrChunks, chunk, stderrState);
      });
      child.on("error", (err) => {
        if (abandoned || settled) return;
        if (canFallback && child.pid === undefined && isEnoentError(err)) {
          abandoned = true;
          clearTimers();
          destroyChildStreams(child);
          runAttempt(launch.fallbackCommand, false);
          return;
        }
        spawnError = err;
        if (child.pid === undefined) {
          finish(null);
        }
      });
      child.on("close", (code) => {
        if (abandoned || settled) return;
        childClosed = true;
        closedCode = code;
        if (timedOut && waitingForWin32TreeCleanup) {
          return;
        }
        finish(code);
      });
    };

    runAttempt(launch.command, true);
  });
}

export function spawnSyncFormalProcess(
  command,
  {
    cwd,
    env,
    encoding = "utf8",
    platform = process.platform,
    execPath = process.execPath,
    statSync,
    existsSync,
    spawnSyncImpl = spawnSync,
  } = {},
) {
  let launch;
  try {
    launch = resolveFormalCommandLaunch(command, {
      platform,
      env: env ?? process.env,
      execPath,
      statSync,
      existsSync,
    });
  } catch (error) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  const runSyncAttempt = (cmd) => {
    try {
      return spawnSyncImpl(cmd, launch.args, {
        cwd,
        env,
        encoding,
        shell: false,
        ...(launch.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
        windowsHide: true,
      });
    } catch (error) {
      return {
        status: null,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  };

  const first = runSyncAttempt(launch.command);
  if (
    isEnoentError(first?.error) &&
    launch.fallbackCommand &&
    launch.command.toLowerCase() !== launch.fallbackCommand.toLowerCase()
  ) {
    return runSyncAttempt(launch.fallbackCommand);
  }
  return first;
}
