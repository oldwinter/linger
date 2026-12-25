import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  HerdrCoreTerminal,
  HerdrCoreTerminalHealth,
  HerdrCoreTerminalHealthWindowKind,
} from "./types.js";

export const FEATURE_HERDR_CORE_PANE_HEALTH_V1 = "herdr_core_pane_health_v1";

const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const DEFAULT_SCREEN_INTERVAL_MS = 4_000;
const DEFAULT_MAX_CACHE_ENTRIES = 512;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const USAGE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\b(?:usage|rate|quota|session|weekly|daily|monthly|5-?hour|5h)\s+limit\s+(?:reached|exceeded|hit)\b/iu,
  /\byou['’]ve\s+hit\s+your\s+(?:limit|usage\s+limit|5-?hour\s+limit|weekly\s+limit|daily\s+limit)\b/iu,
  /\b(?:rate_limit_error|usage_limit_reached|quota_exceeded)\b/iu,
  /\b(?:hit|reached)\s+(?:your|the)\s+(?:claude|codex|api|plan)\s+(?:usage\s+)?limit\b/iu,
];
const DISCONNECTED_PATTERNS: readonly RegExp[] = [
  /\b(?:connection\s+lost|disconnected\s+from\s+(?:server|host|session|api)|api\s+connection\s+error|reconnection\s+failed|stream\s+disconnected|websocket\s+(?:closed|disconnected)|remote\s+host\s+closed\s+connection)\b/iu,
  /\b(?:ECONNRESET|EPIPE|ETIMEDOUT|session_disconnected)\b/iu,
];
const ISO_TIMESTAMP_PATTERN =
  /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/u;
const RESET_TIME_PATTERN =
  /\bresets?\s+(?:at|in)\s+([A-Za-z0-9:.,+\-/ ]{2,40})/iu;
const RESUME_CMD_PATTERN =
  /\b((?:claude|codex|pi)\s+(?:--resume|resume|--session)\s+[A-Za-z0-9._:-]+)\b/u;
const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const BARE_SHELL_PROMPT_PATTERN = /^[^\n]{0,120}(?:[$%#❯➜>])\s*$/u;

const KNOWN_INTERACTIVE_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "tcsh",
  "csh",
  "nu",
  "nushell",
  "pwsh",
  "powershell",
]);

export interface PaneHealthEvaluation {
  readonly health: HerdrCoreTerminalHealth;
  readonly clearedBlocked: boolean;
}

export interface PaneHealthEvaluatorOptions {
  readonly now?: () => number;
  readonly homeDir?: string;
  readonly screenIntervalMs?: number;
  readonly maxCacheEntries?: number;
}

interface CacheEntry {
  createdMs: number;
  lastScreenCheckMs: number;
  lastAccessMs: number;
  screenText: string;
  hasScreen: boolean;
}

export type PaneScreenReader = (
  address: string,
  lines: number,
) => Promise<string | null>;

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_ESCAPE_PATTERN, "");
}

function nonEmptyLines(text: string): string[] {
  return text
    .replace(/\r\n/gu, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0);
}

function lastNonEmptyLines(text: string, count: number): string {
  const lines = nonEmptyLines(text);
  if (lines.length === 0) return "";
  return lines.slice(-count).join("\n");
}

function extractLineContaining(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return text.slice(start, end === -1 ? text.length : end).trim();
}

function extractResetAt(text: string): string | undefined {
  const iso = ISO_TIMESTAMP_PATTERN.exec(text);
  if (iso?.[0]) return iso[0];
  const reset = RESET_TIME_PATTERN.exec(text);
  if (reset?.[1]) return reset[1].trim().replace(/[.)\];,]+$/u, "");
  return undefined;
}

function extractWindowKind(
  text: string,
): HerdrCoreTerminalHealthWindowKind | undefined {
  const lower = text.toLowerCase();
  if (
    lower.includes("5-hour") ||
    lower.includes("5 hour") ||
    lower.includes("5h")
  ) {
    return "5h";
  }
  if (lower.includes("weekly") || lower.includes("week")) return "weekly";
  if (lower.includes("monthly") || lower.includes("month")) return "monthly";
  if (
    lower.includes("daily") ||
    lower.includes("24h") ||
    lower.includes("today")
  ) {
    return "daily";
  }
  if (lower.includes("session")) return "session";
  return undefined;
}

function detectTerminalAgent(term: HerdrCoreTerminal): {
  readonly agent: string;
  readonly sessionId: string;
} {
  let argv: readonly string[] = term.argv ?? [];
  if (argv.length === 3 && (argv[1] === "-c" || argv[1] === "-lc")) {
    const parts = argv[2]!.trim().split(/\s+/u);
    argv = parts.length === 3 && parts[1] === "--session-id" ? parts : [];
  }
  let agent =
    argv.length > 0
      ? path
          .basename(argv[0]!)
          .replace(/\.exe$/iu, "")
          .toLowerCase()
      : "";
  const fgName = term.foreground?.name
    ? path
        .basename(term.foreground.name)
        .replace(/\.exe$/iu, "")
        .toLowerCase()
    : "";
  if (fgName === "claude" || fgName === "pi" || fgName === "codex") {
    if (fgName !== agent || argv.length < 2) {
      argv = term.foreground?.argv ?? [];
    }
    agent = fgName;
  }
  const app = term.status?.app?.trim().toLowerCase();
  if (app === "claude" || app === "claude-code" || app === "claude code") {
    agent = "claude";
  } else if (app === "codex" || app === "pi") {
    agent = app;
  }
  for (let i = 0; i + 1 < argv.length; i += 1) {
    const flag = argv[i];
    if (
      flag === "--session-id" ||
      (agent === "claude" && flag === "--resume") ||
      (agent === "pi" && flag === "--session")
    ) {
      return { agent, sessionId: argv[i + 1] ?? "" };
    }
  }
  return { agent, sessionId: "" };
}

function buildResumeCmd(agent: string, sessionId: string): string | undefined {
  if (!UUID_PATTERN.test(sessionId)) return undefined;
  if (agent === "claude") return `claude --resume ${sessionId}`;
  if (agent === "pi") return `pi --session ${sessionId}`;
  if (agent === "codex") return `codex resume ${sessionId}`;
  return undefined;
}

function readBoundedFileTail(filePath: string): string {
  let fd: number | undefined;
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size === 0) return "";
    const start = Math.max(0, info.size - TRANSCRIPT_TAIL_BYTES);
    const length = info.size - start;
    const buffer = Buffer.allocUnsafe(length);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buffer, 0, length, start);
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      if (nl !== -1) text = text.slice(nl + 1);
    }
    return text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function readClaudeSessionId(
  homeDir: string,
  pid: number,
  cwd: string,
): string {
  try {
    const raw = readBoundedFileTail(
      path.join(homeDir, ".claude", "sessions", `${pid}.json`),
    );
    if (!raw) return "";
    const parsed = JSON.parse(raw) as {
      readonly sessionId?: unknown;
      readonly SessionID?: unknown;
      readonly cwd?: unknown;
      readonly pid?: unknown;
    };
    const sid =
      typeof parsed.sessionId === "string"
        ? parsed.sessionId
        : typeof parsed.SessionID === "string"
          ? parsed.SessionID
          : "";
    if (parsed.pid !== pid || parsed.cwd !== cwd) return "";
    return sid;
  } catch {
    return "";
  }
}

function readTranscriptTail(
  homeDir: string,
  term: HerdrCoreTerminal,
  agent: string,
  initialSessionId: string,
): string {
  if (!homeDir || term.address.includes("/")) return "";
  const cwd =
    term.foreground?.cwd && path.isAbsolute(term.foreground.cwd)
      ? term.foreground.cwd
      : term.cwd;
  if (!cwd || !path.isAbsolute(cwd)) return "";

  if (agent === "claude") {
    let sid = initialSessionId;
    if (
      !sid &&
      typeof term.foreground?.pid === "number" &&
      term.foreground.pid > 0
    ) {
      sid = readClaudeSessionId(homeDir, term.foreground.pid, cwd);
    }
    if (!UUID_PATTERN.test(sid)) return "";
    const project = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
    return readBoundedFileTail(
      path.join(homeDir, ".claude", "projects", project, `${sid}.jsonl`),
    );
  }

  if (agent === "pi") {
    if (!UUID_PATTERN.test(initialSessionId)) return "";
    const project = `--${cwd.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;
    const projectDir = path.join(homeDir, ".pi", "agent", "sessions", project);
    try {
      const suffix = `_${initialSessionId}.jsonl`;
      const entries = readdirSync(projectDir).filter((name) =>
        name.endsWith(suffix),
      );
      if (entries.length !== 1) return "";
      return readBoundedFileTail(path.join(projectDir, entries[0]!));
    } catch {
      return "";
    }
  }

  // Never fork lsof/ps/pgrep inside pane_health.
  return "";
}

export function classifyPaneHealthText(
  raw: string,
  defaultResumeCmd?: string,
): HerdrCoreTerminalHealth {
  if (!raw.trim()) return { kind: "ok" };
  const tail = lastNonEmptyLines(stripAnsi(raw), 30);
  if (!tail) return { kind: "ok" };

  const resumeCmd =
    RESUME_CMD_PATTERN.exec(tail)?.[1]?.trim() ?? defaultResumeCmd;

  for (const pattern of USAGE_LIMIT_PATTERNS) {
    const match = pattern.exec(tail);
    if (match) {
      const resetAt = extractResetAt(tail);
      const windowKind = extractWindowKind(tail);
      const message = extractLineContaining(tail, match.index).slice(0, 500);
      return {
        kind: "usage_limit",
        ...(resetAt ? { reset_at: resetAt } : {}),
        ...(windowKind ? { window_kind: windowKind } : {}),
        ...(resumeCmd ? { resume_cmd: resumeCmd } : {}),
        ...(message ? { message } : {}),
      };
    }
  }

  for (const pattern of DISCONNECTED_PATTERNS) {
    const match = pattern.exec(tail);
    if (match) {
      const message = extractLineContaining(tail, match.index).slice(0, 500);
      return {
        kind: "disconnected",
        ...(resumeCmd ? { resume_cmd: resumeCmd } : {}),
        ...(message ? { message } : {}),
      };
    }
  }

  return { kind: "ok" };
}

function mergeHealth(
  primary: HerdrCoreTerminalHealth,
  secondary: HerdrCoreTerminalHealth,
): HerdrCoreTerminalHealth {
  const rank = (kind: HerdrCoreTerminalHealth["kind"]): number =>
    kind === "usage_limit" ? 2 : kind === "disconnected" ? 1 : 0;
  if (rank(secondary.kind) > rank(primary.kind)) return secondary;
  if (rank(primary.kind) > 0) {
    if (primary.kind === secondary.kind) {
      return {
        kind: primary.kind,
        ...((primary.reset_at ?? secondary.reset_at)
          ? { reset_at: primary.reset_at ?? secondary.reset_at }
          : {}),
        ...((primary.window_kind ?? secondary.window_kind)
          ? { window_kind: primary.window_kind ?? secondary.window_kind }
          : {}),
        ...((primary.resume_cmd ?? secondary.resume_cmd)
          ? { resume_cmd: primary.resume_cmd ?? secondary.resume_cmd }
          : {}),
        ...((primary.message ?? secondary.message)
          ? { message: primary.message ?? secondary.message }
          : {}),
      };
    }
    return primary;
  }
  return { kind: "ok" };
}

function isBareShellConfirm(
  term: HerdrCoreTerminal,
  screenText: string,
  transcriptTail: string,
): boolean {
  const fgName = term.foreground?.name
    ? path
        .basename(term.foreground.name)
        .replace(/\.exe$/iu, "")
        .toLowerCase()
    : "";
  if (!KNOWN_INTERACTIVE_SHELLS.has(fgName)) return false;
  if (!screenText.trim()) return false;
  const cleaned = stripAnsi(screenText);
  const lines = nonEmptyLines(cleaned);
  if (lines.length === 0) return false;
  const lastLine = lines[lines.length - 1]!.replace(/[ \t\r]+$/u, "");
  if (!BARE_SHELL_PROMPT_PATTERN.test(lastLine)) return false;
  const recent = lastNonEmptyLines(cleaned, 6).toLowerCase();
  if (
    recent.includes("allow once") ||
    recent.includes("do you want to proceed") ||
    recent.includes("esc to cancel") ||
    recent.includes("enter to confirm")
  ) {
    return false;
  }
  if (transcriptTail) {
    const tailLower = lastNonEmptyLines(transcriptTail, 4).toLowerCase();
    if (
      tailLower.includes('"approval_requested"') ||
      tailLower.includes('"permission_required"')
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Dual-channel pane health evaluator (bounded 64 KiB transcript tail +
 * 4s rate-limited screen inspection) with live-set pruning and single-entry
 * LRU eviction (never cliff-clearing) and zero subprocess forks.
 */
export class PaneHealthEvaluator {
  readonly #now: () => number;
  readonly #homeDir: string;
  readonly #screenIntervalMs: number;
  readonly #maxCacheEntries: number;
  readonly #cache = new Map<string, CacheEntry>();

  constructor(options: PaneHealthEvaluatorOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#homeDir = options.homeDir ?? os.homedir();
    this.#screenIntervalMs = Math.max(
      1,
      options.screenIntervalMs ?? DEFAULT_SCREEN_INTERVAL_MS,
    );
    this.#maxCacheEntries = Math.max(
      1,
      options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES,
    );
  }

  get cacheSize(): number {
    return this.#cache.size;
  }

  prune(liveAddresses: ReadonlySet<string>): void {
    for (const key of this.#cache.keys()) {
      if (!liveAddresses.has(key)) {
        this.#cache.delete(key);
      }
    }
  }

  async evaluate(
    term: HerdrCoreTerminal,
    readScreen?: PaneScreenReader,
  ): Promise<PaneHealthEvaluation> {
    if (term.state !== "live") {
      return { health: { kind: "ok" }, clearedBlocked: false };
    }
    const { agent, sessionId } = detectTerminalAgent(term);
    const defaultResumeCmd = buildResumeCmd(agent, sessionId);

    const transcriptTail = readTranscriptTail(
      this.#homeDir,
      term,
      agent,
      sessionId,
    );
    const transcriptHealth = classifyPaneHealthText(
      transcriptTail,
      defaultResumeCmd,
    );

    const screenText = await this.#readRateLimitedScreen(term, readScreen);
    const screenHealth = classifyPaneHealthText(screenText, defaultResumeCmd);

    const health = mergeHealth(screenHealth, transcriptHealth);
    const statusState = term.status?.state ?? term.status?.status;
    const clearedBlocked =
      statusState === "blocked" &&
      isBareShellConfirm(term, screenText, transcriptTail);

    return { health, clearedBlocked };
  }

  async #readRateLimitedScreen(
    term: HerdrCoreTerminal,
    readScreen?: PaneScreenReader,
  ): Promise<string> {
    const now = this.#now();
    const existing = this.#cache.get(term.address);
    if (existing && existing.createdMs === term.created_ms) {
      existing.lastAccessMs = now;
      if (
        existing.hasScreen &&
        now - existing.lastScreenCheckMs < this.#screenIntervalMs
      ) {
        return existing.screenText;
      }
    }

    let screenText = "";
    let fetched = false;
    if (readScreen) {
      try {
        const text = await readScreen(term.address, 60);
        if (typeof text === "string") {
          screenText = text;
          fetched = true;
        }
      } catch {
        // Keep cached screen text on transient read failure.
      }
    }

    if (existing) {
      existing.createdMs = term.created_ms;
      existing.lastAccessMs = now;
      if (fetched) {
        existing.lastScreenCheckMs = now;
        existing.screenText = screenText;
        existing.hasScreen = true;
      }
      return existing.screenText;
    }

    this.#evictOneLruIfNeeded();
    this.#cache.set(term.address, {
      createdMs: term.created_ms,
      lastScreenCheckMs: fetched ? now : 0,
      lastAccessMs: now,
      screenText: fetched ? screenText : "",
      hasScreen: fetched,
    });
    return fetched ? screenText : "";
  }

  #evictOneLruIfNeeded(): void {
    if (this.#cache.size < this.#maxCacheEntries) return;
    let oldestKey: string | undefined;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.#cache) {
      if (entry.lastAccessMs < oldestAccess) {
        oldestAccess = entry.lastAccessMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) {
      this.#cache.delete(oldestKey);
    }
  }
}

export function applyPaneHealthToTerminal(
  term: HerdrCoreTerminal,
  evaluation: PaneHealthEvaluation,
): HerdrCoreTerminal {
  if (!evaluation.clearedBlocked) {
    return { ...term, health: evaluation.health };
  }
  const clearedStatus = term.status
    ? {
        ...term.status,
        state: "idle",
        kind: null,
        msg: null,
      }
    : term.status;
  return {
    ...term,
    status: clearedStatus,
    health: evaluation.health,
  };
}
