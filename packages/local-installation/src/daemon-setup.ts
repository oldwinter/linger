import type { InstallerEvent } from "./events.js";
import {
  resolveDaemonExecutable,
  resolveSourceDaemonExecutable,
} from "./daemon-executable.js";
import { instanceRoot } from "./instance.js";
import {
  ensureLocalmodelsTool,
  localmodelsBaseDirectory,
  localmodelsStateDirectory,
  type LocalmodelsToolLocation,
} from "./localmodels-tool.js";
import { runProcess } from "./process.js";

export const SETUP_INSPECT_SCHEMA = "linger.localmodels-setup-inspect/v1";
export const SETUP_CHECK_SCHEMA = "linger.localmodels-setup-check/v1";
export const PREPARE_EVENT_SCHEMA = "linger.localmodels-prepare/v1";

const UNSUPPORTED_LOCALMODELS_SUBCOMMAND =
  /requires --config|unknown command|flag provided but not defined|Unsupported localmodels subcommand/i;

export interface DaemonSetupRun {
  (
    executable: string,
    args: string[],
    options: {
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
      timeoutMs?: number;
      idleTimeoutMs?: number;
      onOutput?: (chunk: string, stream?: "stdout" | "stderr") => void;
      capture?: boolean;
    },
  ): Promise<{ stdout: string; stderr: string; code: number }>;
}

export interface DaemonSetupOptions {
  readonly home: string;
  readonly baseDir?: string;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly daemonExecutable?: string;
  readonly daemonStateDirectory?: string;
  readonly shareGpu?: boolean;
  readonly tool?: LocalmodelsToolLocation;
  readonly run?: DaemonSetupRun;
  readonly onEvent?: (event: InstallerEvent) => void;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly onOutput?: (chunk: string, stream?: "stdout" | "stderr") => void;
  readonly capture?: boolean;
}

export interface DaemonSetupInspectPayload {
  readonly ok: boolean;
  readonly forks?: number;
  readonly report?: Record<string, unknown>;
  readonly library?: Record<string, unknown>;
  readonly hardware?: Record<string, unknown>;
  readonly error?: { code?: string; message?: string };
}

export async function runDaemonSetup(
  args: string[],
  options: DaemonSetupOptions,
): Promise<{ code: number; stdout: string; stderr: string } | undefined> {
  options.signal?.throwIfAborted();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const daemon = options.run
    ? (options.daemonExecutable ??
      env.LINGER_COMPUTER_DAEMON ??
      "linger-computer-daemon")
    : options.daemonExecutable
      ? resolveDaemonExecutable(env, options.daemonExecutable, platform)
      : resolveSourceDaemonExecutable(
          { root: instanceRoot({ home: options.home, name: "default" }) },
          env,
          platform,
        );
  if (!daemon) return undefined;
  let tool = options.tool;
  if (!options.run && !tool) {
    tool = await ensureLocalmodelsTool(options.home, {
      signal: options.signal,
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
  }
  if (!options.run && !tool) return undefined;
  const stateDir = localmodelsStateDirectory(options.home);
  const baseDir = options.baseDir ?? localmodelsBaseDirectory(options.home);
  const tail = ["--state-dir", stateDir, "--base-dir", baseDir];
  if (tool) {
    tail.push("--python", tool.python, "--module-dir", tool.moduleDir);
  }
  if (options.daemonStateDirectory) {
    tail.push("--daemon-state-dir", options.daemonStateDirectory);
  }
  if (options.shareGpu === false) tail.push("--no-share-gpu");
  const command = setupCommand(args, tail);
  const run = options.run ?? runProcess;
  const result = await run(daemon, command, {
    env,
    signal: options.signal,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
    ...(options.capture === undefined ? {} : { capture: options.capture }),
  });
  const combined = `${result.stdout}\n${result.stderr}`;
  if (
    result.code !== 0 &&
    UNSUPPORTED_LOCALMODELS_SUBCOMMAND.test(combined) &&
    !result.stdout.includes(SETUP_INSPECT_SCHEMA) &&
    !result.stdout.includes(SETUP_CHECK_SCHEMA) &&
    !result.stdout.includes(PREPARE_EVENT_SCHEMA)
  ) {
    return undefined;
  }
  return result;
}

const MAX_JSONL_LINE_LENGTH = 131_072;

const SETUP_VALUE_FLAGS = new Set([
  "--state-dir",
  "--base-dir",
  "--python",
  "--module-dir",
  "--daemon-state-dir",
  "--config",
]);

/**
 * Splits chunked process output into complete `\n`-delimited lines while
 * ignoring interleaved `stderr` chunks and bounding any single unterminated
 * line so oversized non-newline output cannot exhaust memory or drop valid
 * JSONL lines.
 */
export function createJsonlLineBuffer(
  onLine: (line: string) => void,
  maxLineLength = MAX_JSONL_LINE_LENGTH,
): {
  push: (chunk: string, stream?: "stdout" | "stderr") => void;
  flush: () => void;
} {
  let buffer = "";
  let dropping = false;
  return {
    push(chunk: string, stream?: "stdout" | "stderr") {
      if (stream === "stderr" || !chunk) return;
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf("\n", start);
        if (newline < 0) break;
        if (dropping) {
          dropping = false;
          buffer = "";
        } else {
          const piece = chunk.slice(start, newline);
          if (buffer.length + piece.length <= maxLineLength) {
            onLine(buffer + piece);
          }
          buffer = "";
        }
        start = newline + 1;
      }
      const tail = start > 0 ? chunk.slice(start) : chunk;
      if (!tail || dropping) return;
      if (buffer.length + tail.length > maxLineLength) {
        dropping = true;
        buffer = "";
        return;
      }
      buffer += tail;
    },
    flush() {
      if (!dropping && buffer.trim()) {
        onLine(buffer);
      }
      buffer = "";
      dropping = false;
    },
  };
}

// Every flag, including path flags, precedes the model id. Go's flag parser
// stops at the first positional argument.
function setupCommand(args: string[], tail: string[]): string[] {
  const command = args[0] ?? "localmodels";
  const flags: string[] = [];
  const positionals: string[] = [];
  const rest = args.slice(1);
  let sawDoubleDash = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") {
      sawDoubleDash = true;
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (arg.startsWith("-") && arg !== "-") {
      flags.push(arg);
      if (
        !arg.includes("=") &&
        SETUP_VALUE_FLAGS.has(arg) &&
        i + 1 < rest.length
      ) {
        flags.push(rest[++i]!);
      }
    } else {
      positionals.push(arg);
    }
  }
  return [
    "localmodels",
    command,
    ...flags,
    ...tail,
    ...(sawDoubleDash ? ["--"] : []),
    ...positionals,
  ];
}

export function parseSetupInspect(
  stdout: string,
): DaemonSetupInspectPayload | undefined {
  const value = parseLastJsonObject(stdout);
  if (!value || value.schema !== SETUP_INSPECT_SCHEMA) return undefined;
  return {
    ok: value.ok === true,
    ...(typeof value.forks === "number" ? { forks: value.forks } : {}),
    ...(record(value.report) ? { report: record(value.report) } : {}),
    ...(record(value.library) ? { library: record(value.library) } : {}),
    ...(record(value.hardware) ? { hardware: record(value.hardware) } : {}),
    ...(record(value.error)
      ? {
          error: {
            ...(typeof record(value.error)?.code === "string"
              ? { code: record(value.error)?.code as string }
              : {}),
            ...(typeof record(value.error)?.message === "string"
              ? { message: record(value.error)?.message as string }
              : {}),
          },
        }
      : {}),
  };
}

export function parseLastJsonObject(
  stdout: string | undefined,
): Record<string, unknown> | undefined {
  const trimmed = stdout?.trim();
  if (!trimmed) return undefined;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return record(value);
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = lines[i]!.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        const parsed = record(JSON.parse(candidate));
        if (parsed) return parsed;
      } catch {
        // Keep scanning upward past trailing non-JSON diagnostic noise.
      }
    }
    const start = trimmed.lastIndexOf("\n{");
    if (start < 0) return undefined;
    try {
      return record(JSON.parse(trimmed.slice(start + 1)));
    } catch {
      return undefined;
    }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
