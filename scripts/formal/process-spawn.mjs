import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Metacharacters that cmd.exe or .cmd/.bat scripts can reinterpret even when
// wrapped in quotes (env/delayed expansion, quote breakout, chaining, pipes,
// redirection, grouping, caret escapes, or backticks).
const WINDOWS_BATCH_METACHAR_PATTERN = /["%!&|<>^()`]/;
const WINDOWS_BATCH_SAFE_BARE_PATTERN = /^[A-Za-z0-9_./\\:@+-]+$/;
const WINDOWS_BATCH_EXTENSION_PATTERN = /\.(?:cmd|bat)$/i;
const PNPM_JS_BASENAME_PATTERN = /^pnpm\.(?:c?m?js)$/i;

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

export function isWindowsBatchFile(executable) {
  const trimmed = String(executable ?? "")
    .trim()
    .replace(/[. ]+$/, "");
  return WINDOWS_BATCH_EXTENSION_PATTERN.test(trimmed);
}

export function resolvePnpmJsEntrypoint(
  env = process.env,
  existsSync = fs.existsSync,
) {
  const npmExecPath = readEnvCaseInsensitive(env, "npm_execpath")?.trim();
  if (!npmExecPath || hasAsciiControlChar(npmExecPath)) {
    return undefined;
  }
  const baseName = path.win32.basename(npmExecPath);
  if (!PNPM_JS_BASENAME_PATTERN.test(baseName)) {
    return undefined;
  }
  try {
    return existsSync(npmExecPath) ? npmExecPath : undefined;
  } catch {
    return undefined;
  }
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
  if (comspec && !hasAsciiControlChar(comspec)) {
    return comspec;
  }
  return "cmd.exe";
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
    existsSync = fs.existsSync,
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
      const pnpmJs = resolvePnpmJsEntrypoint(env, existsSync);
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
      return {
        command: resolveWindowsComSpec(env),
        args: ["/d", "/s", "/c", `"${commandLine}"`],
        shell: false,
        windowsVerbatimArguments: true,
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

export function spawnFormalProcess(
  command,
  {
    cwd,
    env,
    timeoutMs = 0,
    platform = process.platform,
    execPath = process.execPath,
    existsSync = fs.existsSync,
    spawnImpl = spawn,
  } = {},
) {
  let launch;
  try {
    launch = resolveFormalCommandLaunch(command, {
      platform,
      env: env ?? process.env,
      execPath,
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

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(launch.command, launch.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        ...(launch.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
        windowsHide: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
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
    let spawnError;
    let settled = false;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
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

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore kill failures when the child has already exited.
            }
          }, timeoutMs)
        : undefined;

    child.stdout?.on("data", (chunk) =>
      appendBounded(stdoutChunks, chunk, stdoutState),
    );
    child.stderr?.on("data", (chunk) =>
      appendBounded(stderrChunks, chunk, stderrState),
    );
    child.on("error", (err) => {
      spawnError = err;
      if (child.pid === undefined) {
        finish(null);
      }
    });
    child.on("close", (code) => {
      finish(code);
    });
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
    existsSync = fs.existsSync,
    spawnSyncImpl = spawnSync,
  } = {},
) {
  let launch;
  try {
    launch = resolveFormalCommandLaunch(command, {
      platform,
      env: env ?? process.env,
      execPath,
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

  try {
    return spawnSyncImpl(launch.command, launch.args, {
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
}
