import type { TeamHubRuntimePresentationEventRecord } from "@/features/teamhub/teamhub-types";

/**
 * Bounded live activity category rendered inside AgentActivityLoadingRing.
 * Raw tool arguments and shell commands are never exposed to the UI.
 */
export type RoomRunningActivityKind = "shell" | "python";
export type AgentActivityRingKind = "thinking" | RoomRunningActivityKind;

export interface ToolActivityClassificationInput {
  readonly toolName?: unknown;
  readonly activityKind?: unknown;
  readonly command?: unknown;
}

const PYTHON_TOOL_NAMES = new Set([
  "python",
  "python3",
  "run_python",
  "python_exec",
  "exec_python",
  "execute_python",
  "python_repl",
  "python_interpreter",
  "code_interpreter",
  "jupyter",
  "ipython",
  "py_eval",
  "eval_python",
  "run_python_script",
  "python_runner",
  "python_sandbox",
  "sandbox_python",
]);

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "shell",
  "exec",
  "exec_command",
  "run_command",
  "terminal",
  "local_shell",
  "command",
  "shell_command",
  "run_shell",
  "run_shell_command",
  "run_terminal",
  "run_terminal_command",
  "run_in_terminal",
  "bash_exec",
  "execute_command",
  "powershell",
  "pwsh",
  "cmd",
]);

const PYTHON_RUNNER_BINARIES = new Set([
  "uv",
  "poetry",
  "pipenv",
  "conda",
  "mamba",
  "micromamba",
  "pdm",
  "hatch",
  "rye",
  "pixi",
  "pipx",
]);

const TRANSPARENT_WRAPPERS = new Set([
  "sudo",
  "doas",
  "command",
  "exec",
  "nohup",
  "time",
  "nice",
  "ionice",
  "timeout",
  "stdbuf",
  "caffeinate",
  "watch",
  "xargs",
  "arch",
  "setsid",
  "chrt",
  "taskset",
]);

const WRAPPER_FLAGS_WITH_ARG = new Set([
  "-u",
  "-g",
  "-C",
  "-n",
  "-k",
  "-s",
  "-p",
  "-c",
  "-i",
  "-o",
  "-e",
  "-t",
  "--user",
  "--group",
  "--signal",
  "--kill-after",
  "--adjustment",
  "--interval",
  "--chdir",
]);

const RUNNER_FLAGS_WITH_ARG = new Set([
  "-n",
  "-p",
  "-w",
  "-C",
  "-e",
  "-P",
  "--name",
  "--prefix",
  "--python",
  "--with",
  "--with-requirements",
  "--directory",
  "--project",
  "--env",
  "--from",
  "--group",
  "--extra",
  "--cwd",
  "--env-file",
  "--index",
  "--index-url",
]);

const SHELL_WRAPPER_BINARIES = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "fish",
]);

const IGNORED_ACTIVITY_KINDS = new Set([
  "response",
  "recovery",
  "review",
  "interaction",
]);

const EMPTY_ACTIVITIES_MAP: Readonly<Record<string, RoomRunningActivityKind>> =
  Object.freeze({});

export function normalizeRoomRunningActivityKind(
  raw: unknown,
): RoomRunningActivityKind | undefined {
  if (raw === "shell" || raw === "python") return raw;
  return undefined;
}

export function normalizeRunningRoomActivitiesMap(
  raw: unknown,
): Readonly<Record<string, RoomRunningActivityKind>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return EMPTY_ACTIVITIES_MAP;
  }
  const result: Record<string, RoomRunningActivityKind> = {};
  let count = 0;
  for (const [roomId, value] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (!roomId) continue;
    const normalized = normalizeRoomRunningActivityKind(value);
    if (normalized) {
      result[roomId] = normalized;
      count += 1;
    }
  }
  return count > 0 ? result : EMPTY_ACTIVITIES_MAP;
}

export function classifyToolActivityKind(
  input: ToolActivityClassificationInput | null | undefined,
): RoomRunningActivityKind | undefined {
  if (!input || typeof input !== "object") return undefined;
  const toolName =
    typeof input.toolName === "string" ? normalizeToolName(input.toolName) : "";
  if (toolName && PYTHON_TOOL_NAMES.has(toolName)) {
    return "python";
  }
  const activityKind =
    typeof input.activityKind === "string"
      ? input.activityKind.trim().toLowerCase()
      : "";
  if (SHELL_TOOL_NAMES.has(toolName) || activityKind === "command") {
    const argv = extractArgvCommand(input.command);
    if (argv !== undefined) {
      return classifyCommandArgv(argv);
    }
    const command = extractStringCommand(input.command);
    if (!command) return "shell";
    return classifyCommandString(command);
  }
  return undefined;
}

export function classifyCommandArgv(
  argv: readonly string[],
): RoomRunningActivityKind {
  if (argv.length === 0) return "shell";
  return segmentRunsPython(argv, 0) ? "python" : "shell";
}

export function classifyCommandString(
  command: unknown,
): RoomRunningActivityKind {
  const argv = extractArgvCommand(command);
  if (argv !== undefined) return classifyCommandArgv(argv);
  const normalized = extractStringCommand(command);
  if (!normalized) return "shell";
  return classifyCommandWithDepth(normalized, 0);
}

/**
 * Derives the live ring state from streamed Room presentation events for an
 * active Run. Tracks all concurrently open activities so finishing one sibling
 * tool never prematurely clears another active Python/shell tool, and clears
 * cleanly back to "thinking" once all classified tools finish or the Run stops.
 */
export function deriveLiveActivityKindFromPresentationEvents(
  records:
    | readonly (TeamHubRuntimePresentationEventRecord | null | undefined)[]
    | null
    | undefined,
): AgentActivityRingKind {
  if (!Array.isArray(records) || records.length === 0) return "thinking";

  const openTools = new Map<string, RoomRunningActivityKind>();

  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const event = record.event;
    if (!event || typeof event !== "object") continue;

    if (
      event.type === "status.changed" &&
      (event.status === "stopped" || event.status === "queued")
    ) {
      openTools.clear();
      continue;
    }

    if (event.type === "activity.finished") {
      if (typeof event.activity_id === "string") {
        openTools.delete(event.activity_id);
      }
      continue;
    }

    if (event.type === "activity.started") {
      const activityId =
        typeof event.activity_id === "string" ? event.activity_id : "";
      if (!activityId || activityId.startsWith("phase-")) continue;
      if (
        typeof event.kind === "string" &&
        IGNORED_ACTIVITY_KINDS.has(event.kind)
      ) {
        continue;
      }
      const command = extractCommandFromContentBlocks(event.content);
      const hasExtractedCommand =
        typeof command === "string"
          ? command.length > 0
          : Array.isArray(command) && command.length > 0;
      const preclassified = normalizeRoomRunningActivityKind(
        (event as { tool_activity_kind?: unknown }).tool_activity_kind,
      );
      const classified = hasExtractedCommand
        ? classifyToolActivityKind({
            toolName: event.title,
            activityKind: event.kind,
            command,
          })
        : (preclassified ??
          classifyToolActivityKind({
            toolName: event.title,
            activityKind: event.kind,
            command: undefined,
          }));
      if (classified) {
        // Re-inserting moves the newest open tool to the end of Map iteration.
        openTools.delete(activityId);
        openTools.set(activityId, classified);
      }
    }
  }

  let latest: RoomRunningActivityKind | undefined;
  for (const kind of openTools.values()) {
    latest = kind;
  }
  return latest ?? "thinking";
}

/**
 * Combines live SSE presentation events (zero-lag when viewing the Room) with
 * the room-activity snapshot fallback (when viewing other Rooms).
 */
export function resolveRoomActivityRingKind(options: {
  readonly liveEvents?:
    | readonly (TeamHubRuntimePresentationEventRecord | null | undefined)[]
    | null;
  readonly snapshotKind?: unknown;
}): AgentActivityRingKind {
  if (Array.isArray(options.liveEvents) && options.liveEvents.length > 0) {
    const fromLive = deriveLiveActivityKindFromPresentationEvents(
      options.liveEvents,
    );
    if (fromLive !== "thinking") return fromLive;
    return "thinking";
  }
  return normalizeRoomRunningActivityKind(options.snapshotKind) ?? "thinking";
}

function normalizeToolName(raw: string): string {
  let name = raw.trim().toLowerCase();
  if (!name) return "";
  if (name.startsWith("mcp__")) {
    const idx = name.lastIndexOf("__");
    if (idx >= 0 && idx + 2 < name.length) {
      name = name.slice(idx + 2);
    }
  }
  const colonIdx = name.lastIndexOf(":");
  const slashIdx = name.lastIndexOf("/");
  const sep = Math.max(colonIdx, slashIdx);
  if (sep >= 0 && sep + 1 < name.length) {
    name = name.slice(sep + 1);
  }
  return name;
}

function extractArgvCommand(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const words = raw.filter((item): item is string => typeof item === "string");
  return words.length > 0 ? words : undefined;
}

function extractStringCommand(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  return "";
}

function extractCommandFromContentBlocks(
  content: unknown,
): string | readonly string[] {
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as {
      format?: unknown;
      label?: unknown;
      content?: unknown;
    };
    if (typeof candidate.content !== "string") continue;
    const text = candidate.content.trim();
    if (!text) continue;
    const label =
      typeof candidate.label === "string"
        ? candidate.label.trim().toLowerCase()
        : "";
    if (
      candidate.format === "json" &&
      (label === "" || label === "input" || label === "arguments")
    ) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          continue;
        }
        const record = parsed as Record<string, unknown>;
        for (const key of ["command", "cmd", "script", "code"]) {
          const argv = extractArgvCommand(record[key]);
          if (argv !== undefined) return argv;
          const extracted = extractStringCommand(record[key]);
          if (extracted) return extracted;
        }
      } catch {
        // Ignore malformed JSON content blocks safely.
      }
    } else if (
      label === "command" ||
      (candidate.format === "code" &&
        (label === "" || label === "input" || label === "command"))
    ) {
      return text;
    }
  }
  return "";
}

function classifyCommandWithDepth(
  command: string,
  depth: number,
): RoomRunningActivityKind {
  const trimmed = command.trim();
  if (!trimmed || depth > 4) return "shell";
  const cleaned = stripUnquotedShellComments(trimmed);
  const segments = splitShellSegments(cleaned);
  for (const segment of segments) {
    const tokens = tokenizeShellSegment(segment);
    if (tokens.length === 0) continue;
    if (segmentRunsPython(tokens, depth)) return "python";
  }
  return "shell";
}

function stripUnquotedShellComments(input: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let atWordStart = true;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      atWordStart = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      out += ch;
      atWordStart = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        escaped = true;
        out += ch;
        continue;
      }
      if (ch === '"') inDouble = false;
      out += ch;
      atWordStart = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      out += ch;
      atWordStart = false;
    } else if (ch === "'") {
      inSingle = true;
      out += ch;
      atWordStart = false;
    } else if (ch === '"') {
      inDouble = true;
      out += ch;
      atWordStart = false;
    } else if (ch === "#") {
      if (atWordStart) {
        while (i < input.length && input[i] !== "\n" && input[i] !== "\r") {
          i += 1;
        }
        if (i < input.length) {
          out += input[i]!;
          atWordStart = true;
        }
        continue;
      }
      out += ch;
    } else if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === "{"
    ) {
      out += ch;
      atWordStart = true;
    } else {
      out += ch;
      atWordStart = false;
    }
  }
  return out;
}

function splitShellSegments(input: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flush = () => {
    const text = current.trim();
    if (text) segments.push(text);
    current = "";
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        escaped = true;
        current += ch;
        continue;
      }
      if (ch === '"') inDouble = false;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      current += ch;
    } else if (ch === "'") {
      inSingle = true;
      current += ch;
    } else if (ch === '"') {
      inDouble = true;
      current += ch;
    } else if (ch === ";" || ch === "\n" || ch === "\r") {
      flush();
    } else if (ch === "&") {
      if (i > 0 && input[i - 1] === ">") {
        current += ch;
        continue;
      }
      if (i + 1 < input.length && input[i + 1] === "&") {
        i += 1;
      }
      flush();
    } else if (ch === "|") {
      if (i + 1 < input.length && input[i + 1] === "|") {
        i += 1;
      }
      flush();
    } else {
      current += ch;
    }
  }
  flush();
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flush = () => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      inToken = true;
    } else if (ch === "'") {
      inSingle = true;
      inToken = true;
    } else if (ch === '"') {
      inDouble = true;
      inToken = true;
    } else if (ch === " " || ch === "\t") {
      flush();
    } else if (ch === "#") {
      if (!inToken) return tokens;
      current += ch;
    } else {
      current += ch;
      inToken = true;
    }
  }
  flush();
  return tokens;
}

function segmentRunsPython(tokens: readonly string[], depth: number): boolean {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (
      tok === "!" ||
      tok === "(" ||
      tok === "{" ||
      tok === "then" ||
      tok === "do" ||
      tok === "else"
    ) {
      idx += 1;
      continue;
    }
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    const base = commandBaseName(tok);
    if (base === "env") {
      const envResult = skipEnvWrapper(tokens, idx + 1, depth);
      if (envResult.decision !== undefined) {
        return envResult.decision;
      }
      idx = envResult.nextIdx;
      continue;
    }
    if (TRANSPARENT_WRAPPERS.has(base)) {
      idx = skipTransparentWrapper(tokens, base, idx + 1);
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return false;

  const cmdToken = tokens[idx]!.replace(/^[({]+/, "");
  const base = commandBaseName(cmdToken);

  if (isShellWrapperBinary(cmdToken)) {
    for (let j = idx + 1; j + 1 < tokens.length; j += 1) {
      const flag = tokens[j]!;
      if (isShellExecFlag(flag)) {
        return classifyCommandWithDepth(tokens[j + 1]!, depth + 1) === "python";
      }
      if (!flag.startsWith("-")) break;
    }
    return false;
  }

  if (isDirectPythonExecutable(base) || isPythonScriptPath(cmdToken)) {
    return true;
  }

  if (PYTHON_RUNNER_BINARIES.has(base)) {
    return runnerInvokesPython(tokens.slice(idx + 1), depth);
  }

  return false;
}

function skipEnvWrapper(
  tokens: readonly string[],
  startIdx: number,
  depth: number,
): { readonly nextIdx: number; readonly decision?: boolean } {
  let idx = startIdx;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "--") return { nextIdx: idx + 1 };
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    if (tok.startsWith("--split-string=")) {
      const arg = tok.slice("--split-string=".length);
      return {
        nextIdx: idx + 1,
        decision: classifyCommandWithDepth(arg, depth + 1) === "python",
      };
    }
    if (tok === "-S" || tok === "--split-string") {
      const next = tokens[idx + 1];
      if (next === undefined) return { nextIdx: idx + 1, decision: false };
      if (classifyCommandWithDepth(next, depth + 1) === "python") {
        return { nextIdx: idx + 2, decision: true };
      }
      if (/\s/.test(next)) {
        return { nextIdx: idx + 2, decision: false };
      }
      return { nextIdx: idx + 1 };
    }
    if (tok.startsWith("-")) {
      if (
        tok === "-u" ||
        tok === "-C" ||
        tok === "--unset" ||
        tok === "--chdir"
      ) {
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    break;
  }
  return { nextIdx: idx };
}

function skipTransparentWrapper(
  tokens: readonly string[],
  wrapper: string,
  startIdx: number,
): number {
  let idx = startIdx;
  let needDuration = wrapper === "timeout";
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "--") return idx + 1;
    if (tok.startsWith("-")) {
      if (WRAPPER_FLAGS_WITH_ARG.has(tok)) {
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (needDuration) {
      needDuration = false;
      idx += 1;
      continue;
    }
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function runnerInvokesPython(args: readonly string[], depth: number): boolean {
  let idx = 0;
  let foundRun = false;
  while (idx < args.length) {
    const tok = args[idx]!;
    if (tok === "run") {
      idx += 1;
      foundRun = true;
      break;
    }
    if (tok.startsWith("-")) {
      if (RUNNER_FLAGS_WITH_ARG.has(tok)) {
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    return false;
  }
  if (!foundRun || idx >= args.length) return false;

  while (idx < args.length) {
    const tok = args[idx]!;
    if (tok === "--") {
      idx += 1;
      break;
    }
    if (tok.startsWith("-")) {
      if (!tok.includes("=") && RUNNER_FLAGS_WITH_ARG.has(tok)) {
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= args.length) return false;

  const target = args[idx]!;
  const targetBase = commandBaseName(target);
  if (isDirectPythonExecutable(targetBase) || isPythonScriptPath(target)) {
    return true;
  }
  if (
    isShellWrapperBinary(target) &&
    idx + 2 < args.length &&
    isShellExecFlag(args[idx + 1]!)
  ) {
    return classifyCommandWithDepth(args[idx + 2]!, depth + 1) === "python";
  }
  return false;
}

function isEnvAssignment(tok: string): boolean {
  const eq = tok.indexOf("=");
  if (eq <= 0) return false;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok.slice(0, eq));
}

function commandBaseName(tok: string): string {
  const cleaned = tok.trim().replaceAll("\\", "/");
  if (!cleaned) return "";
  const slash = cleaned.lastIndexOf("/");
  const base = (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function isShellWrapperBinary(tok: string): boolean {
  return SHELL_WRAPPER_BINARIES.has(commandBaseName(tok));
}

function isShellExecFlag(flag: string): boolean {
  return flag.startsWith("-") && !flag.startsWith("--") && flag.includes("c");
}

function isDirectPythonExecutable(base: string): boolean {
  if (
    base === "python" ||
    base === "pythonw" ||
    base === "pypy" ||
    base === "ipython" ||
    base === "pytest" ||
    base === "py.test" ||
    base === "jupyter" ||
    base === "jupyter-lab" ||
    base === "jupyter-notebook"
  ) {
    return true;
  }
  return /^(?:python|pypy|ipython)\d+(?:\.\d+)*$/.test(base);
}

function isPythonScriptPath(tok: string): boolean {
  const lower = tok.trim().toLowerCase();
  return lower.length > 3 && lower.endsWith(".py") && !lower.startsWith("-");
}
