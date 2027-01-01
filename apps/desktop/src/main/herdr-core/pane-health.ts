import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  HerdrCoreTerminal,
  HerdrCoreTerminalHealth,
  HerdrCoreTerminalHealthWindowKind,
} from "./types.js";
import {
  resolveContainedSubdir,
  withContainedRegularFile,
  type ContainedSubdirAnchor,
  type WithContainedRegularFileOptions,
} from "./ux-v3-file-io.js";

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
const RESET_JSON_FIELD_PATTERN =
  /"(?:resets?_at|resetAt|retry_after)"\s*:\s*"([^"\r\n]{2,64})"/iu;
const RESET_PHRASE_ISO_PATTERN =
  /\bresets?\s+(?:at|in|on)\s+(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/iu;
const RESET_TIME_PATTERN =
  /\bresets?\s+(?:at|in|on)\s+([A-Za-z0-9:.,+\-/ ]{2,40})/iu;
const RESUME_CMD_PATTERN =
  /\b((?:claude|codex|pi)\s+(?:--resume|resume|--session)\s+[A-Za-z0-9._:-]+)\b/u;
const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;
const BARE_SHELL_PROMPT_PATTERN = /^[^\n]{0,120}(?:[$%#❯➜>])\s*$/u;

const CREDENTIAL_EXACT_NAMES = new Set([
  "auth",
  "authorization",
  "proxy_authorization",
  "cookie",
  "set_cookie",
  "password",
  "passwd",
  "secret",
  "token",
  "credentials",
  "credential",
  "database_url",
  "db_url",
  "redis_url",
  "private_key",
  "gateway_key",
  "magpie_key",
  "caller_key",
  "callerkey",
  "totp_secret",
  "totp_input",
  "totp_code",
  "vault_master_key",
  "master_key_base64",
]);

const CREDENTIAL_SUFFIXES: readonly string[] = [
  "_api_key",
  "_apikey",
  "_secret",
  "_secret_key",
  "_secret_access_key",
  "_access_key",
  "_token",
  "_pass",
  "_passwd",
  "_password",
  "_private_key",
  "_gateway_key",
  "_magpie_key",
  "_caller_key",
  "_callerkey",
  "_totp_secret",
  "_master_key",
];

function isCredentialFieldName(rawName: string): boolean {
  const normalized = rawName.toLowerCase().replace(/[-.]/gu, "_");
  if (CREDENTIAL_EXACT_NAMES.has(normalized)) return true;
  const prefixed = `_${normalized}`;
  return CREDENTIAL_SUFFIXES.some((suffix) => prefixed.endsWith(suffix));
}

const REDACT_PATTERNS: readonly {
  readonly re: RegExp;
  readonly rep: string;
}[] = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/giu,
    rep: "[REDACTED]",
  },
  {
    re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu,
    rep: "$1[REDACTED]",
  },
  {
    re: /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/gu,
    rep: "[REDACTED]",
  },
  {
    re: /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/giu,
    rep: "$1[REDACTED]$3",
  },
  // JSON / quoted key-value pairs: `"password": "value"`, `\"token\":\"value\"`
  {
    re: /((?:\\?["'])(?:[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|access[_-]?key|secret(?:[_-]?key)?|token|pass(?:wd|word)?|private[_-]?key|gateway[_-]?key|magpie[_-]?key|caller[_-]?key|master[_-]?key)|auth(?:orization)?|proxy[_-]?authorization|(?:set[_-])?cookie|credentials?|(?:database|db|redis)[_-]?url)(?:\\?["'])\s*:\s*(?:\\?["']))((?:\\.|[^"'\\\r\n])*)/giu,
    rep: "$1[REDACTED]",
  },
  // Plain / unquoted key=value or key: value pairs
  {
    re: /(\b(?:[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|access[_-]?key|secret(?:[_-]?key)?|token|pass(?:wd|word)?|private[_-]?key|gateway[_-]?key|magpie[_-]?key|caller[_-]?key|master[_-]?key)|auth(?:orization)?|proxy[_-]?authorization|(?:set[_-])?cookie|credentials?|(?:database|db|redis)[_-]?url)\s*[:=]\s*["']?)([^\s"',;}{]+)/giu,
    rep: "$1[REDACTED]",
  },
];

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
  readonly fileIoOptions?: WithContainedRegularFileOptions;
}

interface CacheEntry {
  revisionKey: string;
  lastScreenCheckMs: number;
  lastAccessMs: number;
  screenText: string;
  hasScreen: boolean;
  health?: HerdrCoreTerminalHealth;
  clearedBlocked: boolean;
  hasEval: boolean;
}

export type PaneScreenReader = (
  address: string,
  lines: number,
  signal?: AbortSignal,
) => Promise<string | null>;

function terminalRevisionKey(term: HerdrCoreTerminal): string {
  const statusState = term.status?.state ?? term.status?.status ?? "";
  const statusMs =
    typeof term.status_ms === "number" && Number.isFinite(term.status_ms)
      ? term.status_ms
      : 0;
  const turn =
    typeof term.turn === "number" && Number.isFinite(term.turn) ? term.turn : 0;
  const fgPid =
    typeof term.foreground?.pid === "number" ? term.foreground.pid : 0;
  const fgName = term.foreground?.name?.trim() ?? "";
  return `${term.created_ms}:${turn}:${statusMs}:${statusState}:${fgPid}:${fgName}`;
}

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_ESCAPE_PATTERN, "");
}

function applyRedactPatterns(text: string): string {
  let clean = text;
  for (const { re, rep } of REDACT_PATTERNS) {
    clean = clean.replace(re, rep);
  }
  return clean;
}

function redactJsonValue(value: unknown, depth = 0): unknown {
  if (depth >= 16) return "[REDACTED DEPTH LIMIT]";
  if (typeof value === "string") return applyRedactPatterns(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (isCredentialFieldName(key)) {
        out[key] = typeof item === "string" && item === "" ? "" : "[REDACTED]";
      } else {
        out[key] = redactJsonValue(item, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function redactHealthMessage(raw: string): string {
  const stripped = stripAnsi(raw).trim();
  if (!stripped) return "";
  if (stripped.startsWith("{") && stripped.endsWith("}")) {
    try {
      const parsed = JSON.parse(stripped) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const redacted = redactJsonValue(parsed);
        return applyRedactPatterns(JSON.stringify(redacted)).trim();
      }
    } catch {
      // Fall through to line-level regex redaction on malformed/truncated JSON.
    }
  }
  return applyRedactPatterns(stripped).trim();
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

/**
 * Extracts ONLY time values explicitly tied to reset semantics (structured
 * reset_at/resets_at/retry_after fields or "resets at/in/on ..." phrases) so
 * outer JSONL log timestamps are never mistaken for quota reset times.
 */
function extractResetAt(text: string): string | undefined {
  const jsonField = RESET_JSON_FIELD_PATTERN.exec(text);
  if (jsonField?.[1]) return jsonField[1].trim();
  const isoReset = RESET_PHRASE_ISO_PATTERN.exec(text);
  if (isoReset?.[1]) return isoReset[1].trim();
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

/**
 * Asynchronously reads up to the trailing 64 KiB of a single-link regular file
 * strictly confined inside `rootOrAnchor`, reusing `withContainedRegularFile`
 * for ancestor symlink verification, `realpath` confinement, `O_NOFOLLOW |
 * O_NONBLOCK`, 64-bit `dev`/`ino` + `nlink === 1` checks, and Linux
 * `/proc/self/fd` dentry parity.
 */
async function readContainedFileTailAsync(
  rootOrAnchor: ContainedSubdirAnchor,
  filePath: string,
  fileIoOptions?: WithContainedRegularFileOptions,
): Promise<string> {
  const result = await withContainedRegularFile(
    rootOrAnchor,
    filePath,
    async (fh, fileSize) => {
      if (fileSize <= 0) return "";
      const start = Math.max(0, fileSize - TRANSCRIPT_TAIL_BYTES);
      const length = fileSize - start;
      const buffer = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const { bytesRead } = await fh.read(
          buffer,
          total,
          length - total,
          start + total,
        );
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      let text = buffer.subarray(0, total).toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl !== -1) text = text.slice(nl + 1);
      }
      return text;
    },
    fileIoOptions,
  );
  return result ?? "";
}

async function readClaudeSessionIdAsync(
  homeDir: string,
  pid: number,
  cwd: string,
  fileIoOptions?: WithContainedRegularFileOptions,
): Promise<string> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  try {
    const sessionsAnchor = await resolveContainedSubdir(homeDir, [
      ".claude",
      "sessions",
    ]);
    if (!sessionsAnchor) return "";
    const raw = await readContainedFileTailAsync(
      sessionsAnchor,
      path.join(sessionsAnchor.rootReal, `${pid}.json`),
      fileIoOptions,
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

async function readTranscriptTailAsync(
  homeDir: string,
  term: HerdrCoreTerminal,
  agent: string,
  initialSessionId: string,
  fileIoOptions?: WithContainedRegularFileOptions,
): Promise<string> {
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
      sid = await readClaudeSessionIdAsync(
        homeDir,
        term.foreground.pid,
        cwd,
        fileIoOptions,
      );
    }
    if (!UUID_PATTERN.test(sid)) return "";
    const project = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
    const projectsAnchor = await resolveContainedSubdir(homeDir, [
      ".claude",
      "projects",
      project,
    ]);
    if (!projectsAnchor) return "";
    return readContainedFileTailAsync(
      projectsAnchor,
      path.join(projectsAnchor.rootReal, `${sid}.jsonl`),
      fileIoOptions,
    );
  }

  if (agent === "pi") {
    if (!UUID_PATTERN.test(initialSessionId)) return "";
    const project = `--${cwd.replace(/^[/\\]+/u, "").replace(/[/\\:]/gu, "-")}--`;
    const projectAnchor = await resolveContainedSubdir(homeDir, [
      ".pi",
      "agent",
      "sessions",
      project,
    ]);
    if (!projectAnchor) return "";
    try {
      const suffix = `_${initialSessionId}.jsonl`;
      const allEntries = await readdir(projectAnchor.rootReal);
      const entries = allEntries.filter((name) => name.endsWith(suffix));
      if (entries.length !== 1) return "";
      return readContainedFileTailAsync(
        projectAnchor,
        path.join(projectAnchor.rootReal, entries[0]!),
        fileIoOptions,
      );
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
      const message = redactHealthMessage(
        extractLineContaining(tail, match.index),
      ).slice(0, 500);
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
      const message = redactHealthMessage(
        extractLineContaining(tail, match.index),
      ).slice(0, 500);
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
 * revision-aware 4s rate-limited screen inspection) with authoritative
 * live-set pruning, explicit per-terminal removal, single-entry LRU eviction
 * (never cliff-clearing), and zero subprocess forks.
 */
export class PaneHealthEvaluator {
  readonly #now: () => number;
  readonly #homeDir: string;
  readonly #screenIntervalMs: number;
  readonly #maxCacheEntries: number;
  readonly #fileIoOptions: WithContainedRegularFileOptions | undefined;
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
    this.#fileIoOptions = options.fileIoOptions;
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

  remove(address: string): void {
    if (!address) return;
    this.#cache.delete(address);
  }

  /**
   * Applies an already-cached health evaluation (including cleared stale
   * blocked status) when the terminal revision matches exactly. Zero I/O.
   */
  applyCached(term: HerdrCoreTerminal): HerdrCoreTerminal {
    if (term.state !== "live") return term;
    const revKey = terminalRevisionKey(term);
    const entry = this.#cache.get(term.address);
    if (
      !entry ||
      !entry.hasEval ||
      !entry.health ||
      entry.revisionKey !== revKey
    ) {
      return term;
    }
    entry.lastAccessMs = this.#now();
    return applyPaneHealthToTerminal(term, {
      health: entry.health,
      clearedBlocked: entry.clearedBlocked,
    });
  }

  async evaluate(
    term: HerdrCoreTerminal,
    readScreen?: PaneScreenReader,
    signal?: AbortSignal,
  ): Promise<PaneHealthEvaluation> {
    if (term.state !== "live") {
      return { health: { kind: "ok" }, clearedBlocked: false };
    }
    const { agent, sessionId } = detectTerminalAgent(term);
    const defaultResumeCmd = buildResumeCmd(agent, sessionId);

    const transcriptTail = await readTranscriptTailAsync(
      this.#homeDir,
      term,
      agent,
      sessionId,
      this.#fileIoOptions,
    );
    const transcriptHealth = classifyPaneHealthText(
      transcriptTail,
      defaultResumeCmd,
    );

    const { screenText, freshForRevision } = await this.#readRateLimitedScreen(
      term,
      readScreen,
      signal,
    );
    const screenHealth = classifyPaneHealthText(screenText, defaultResumeCmd);

    const health = mergeHealth(screenHealth, transcriptHealth);
    const statusState = term.status?.state ?? term.status?.status;
    const clearedBlocked =
      freshForRevision &&
      statusState === "blocked" &&
      isBareShellConfirm(term, screenText, transcriptTail);

    this.#recordEvaluation(term, health, clearedBlocked);

    return { health, clearedBlocked };
  }

  #recordEvaluation(
    term: HerdrCoreTerminal,
    health: HerdrCoreTerminalHealth,
    clearedBlocked: boolean,
  ): void {
    const revKey = terminalRevisionKey(term);
    const now = this.#now();
    let entry = this.#cache.get(term.address);
    if (!entry) {
      this.#evictOneLruIfNeeded();
      entry = {
        revisionKey: revKey,
        lastScreenCheckMs: 0,
        lastAccessMs: now,
        screenText: "",
        hasScreen: false,
        clearedBlocked: false,
        hasEval: false,
      };
      this.#cache.set(term.address, entry);
    }
    if (entry.revisionKey === revKey) {
      entry.lastAccessMs = now;
      entry.health = health;
      entry.clearedBlocked = clearedBlocked;
      entry.hasEval = true;
    }
  }

  async #readRateLimitedScreen(
    term: HerdrCoreTerminal,
    readScreen?: PaneScreenReader,
    signal?: AbortSignal,
  ): Promise<{
    readonly screenText: string;
    readonly freshForRevision: boolean;
  }> {
    const now = this.#now();
    const revKey = terminalRevisionKey(term);
    const existing = this.#cache.get(term.address);
    if (existing && existing.revisionKey === revKey) {
      existing.lastAccessMs = now;
      if (
        existing.hasScreen &&
        now - existing.lastScreenCheckMs < this.#screenIntervalMs
      ) {
        return { screenText: existing.screenText, freshForRevision: true };
      }
    }

    let screenText = "";
    let fetched = false;
    if (readScreen && !signal?.aborted) {
      try {
        const text = await readScreen(term.address, 60, signal);
        if (typeof text === "string") {
          screenText = text;
          fetched = true;
        }
      } catch {
        // Never reuse a previous turn's cached prompt on read failure.
      }
    }

    const current = this.#cache.get(term.address);
    if (current) {
      const sameRev = current.revisionKey === revKey;
      current.lastAccessMs = now;
      if (fetched) {
        current.revisionKey = revKey;
        current.lastScreenCheckMs = now;
        current.screenText = screenText;
        current.hasScreen = true;
        return { screenText, freshForRevision: true };
      }
      if (!sameRev) {
        current.revisionKey = revKey;
        current.screenText = "";
        current.hasScreen = false;
        current.hasEval = false;
        current.clearedBlocked = false;
      }
      return { screenText: "", freshForRevision: false };
    }

    this.#evictOneLruIfNeeded();
    this.#cache.set(term.address, {
      revisionKey: revKey,
      lastScreenCheckMs: fetched ? now : 0,
      lastAccessMs: now,
      screenText: fetched ? screenText : "",
      hasScreen: fetched,
      clearedBlocked: false,
      hasEval: false,
    });
    return { screenText: fetched ? screenText : "", freshForRevision: fetched };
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

/**
 * Evaluates pane health across terminals with bounded concurrency and a strict
 * total wall-clock budget so initial SSE snapshots and terminal lists never
 * stall behind serial per-pane timeouts.
 */
export async function evaluateTerminalsBounded(options: {
  readonly terminals: readonly HerdrCoreTerminal[];
  readonly paneHealth: PaneHealthEvaluator;
  readonly readScreen?: PaneScreenReader;
  readonly totalBudgetMs: number;
  readonly maxConcurrency?: number;
}): Promise<HerdrCoreTerminal[]> {
  const { terminals, paneHealth, readScreen, totalBudgetMs } = options;
  const result = [...terminals];
  const liveIndices: number[] = [];
  for (let i = 0; i < terminals.length; i += 1) {
    if (terminals[i]!.state === "live") {
      liveIndices.push(i);
    }
  }
  if (liveIndices.length === 0) return result;

  const controller = new AbortController();
  const budgetTimer =
    totalBudgetMs > 0
      ? setTimeout(() => controller.abort(), totalBudgetMs)
      : undefined;
  budgetTimer?.unref?.();

  let cursor = 0;
  const workers = Math.min(options.maxConcurrency ?? 4, liveIndices.length);
  const runWorker = async (): Promise<void> => {
    while (cursor < liveIndices.length) {
      const idx = liveIndices[cursor]!;
      cursor += 1;
      const term = terminals[idx]!;
      if (controller.signal.aborted) {
        result[idx] = paneHealth.applyCached(term);
        continue;
      }
      const evalPromise = paneHealth
        .evaluate(term, readScreen, controller.signal)
        .then((evaluation) => applyPaneHealthToTerminal(term, evaluation))
        .catch(() => paneHealth.applyCached(term));
      const raceResult = await Promise.race([
        evalPromise,
        new Promise<HerdrCoreTerminal>((resolve) => {
          if (controller.signal.aborted) {
            resolve(paneHealth.applyCached(term));
            return;
          }
          controller.signal.addEventListener(
            "abort",
            () => resolve(paneHealth.applyCached(term)),
            { once: true },
          );
        }),
      ]);
      result[idx] = raceResult;
    }
  };

  try {
    await Promise.all(Array.from({ length: workers }, () => runWorker()));
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
  }
  return result;
}
