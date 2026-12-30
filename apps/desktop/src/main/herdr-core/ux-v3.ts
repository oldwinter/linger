import { execFile } from "node:child_process";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  createGitHardeningSession,
  hardenedGitEnv,
  hardenedGitPrefixArgs,
  resolveHardenedGitPrefixArgs,
  type GitHardeningSession,
} from "../companion/git-hardening.js";
import {
  terminalStatusWord,
  type HerdrCorePtyUsage,
  type HerdrCoreTerminal,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const FEATURE_HERDR_CORE_SLEEP_V1 = "herdr_core_sleep_v1";
export const FEATURE_HERDR_CORE_ARCHIVE_V1 = "herdr_core_archive_v1";
export const FEATURE_HERDR_CORE_REWIND_V1 = "herdr_core_rewind_v1";
export const FEATURE_HERDR_CORE_SEARCH_V1 = "herdr_core_search_v1";

export const VALID_ARCHIVE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
export const SAFE_SESSION_ID_RE =
  /^(?!.{0,126}\.\.)[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/u;

const MAX_SYMREF_DEPTH = 16;
const MAX_GIT_REF_FILE_BYTES = 64 * 1024;
const MAX_GIT_PACKED_REFS_BYTES = 8 * 1024 * 1024;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const ROOT_GIT_PSEUDOREFS = new Set([
  "HEAD",
  "FETCH_HEAD",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_HEAD",
]);

const MAX_ARCHIVE_ENTRIES = 512;
const MAX_PAST_SESSIONS_CACHE = 256;
const MAX_PAST_SESSIONS_PER_ENGINE = 80;
const MAX_PAST_SESSION_PROBE_BYTES = 32 * 1024;
const MAX_INDEXED_SESSIONS = 256;
const SNIPPET_MAX_RUNES = 90;
const MAX_CHECKPOINT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CHECKPOINT_UNTRACKED_FILES = 20_000;
const MAX_CHECKPOINTS_PER_REPO = 256;
const MAX_LANDED_CACHE_ENTRIES = 256;
const MAX_LANDED_DIFF_PATHS = 200;
const MAX_PARKED_HOLDS = 32;
const MOBILE_DISCONNECT_GRACE_MS = 15_000;
const DESKTOP_PARK_TTL_MS = 10 * 60_000;
const RECAP_MIN_AWAY_SECONDS = 300;
const SCHEDULED_SEND_RECHECK_MS = 3_000;
const RESUME_RESET_BUFFER_MS = 30_000;
const RESUME_ANTI_BOUNCE_MS = 60_000;
const USER_TYPED_GRACE_MS = 60_000;
const WAKE_CARRY_MS = 60_000;
const MODEL_FRESH_TTL_MS = 120_000;

export interface HerdrCoreSleepSettings {
  readonly auto_sleep_enabled: boolean;
  readonly pty_emergency_archive_enabled: boolean;
  readonly idle_timeout_seconds: number;
  readonly rest_shell_timeout_seconds: number;
}

export interface HerdrCoreArchiveEntry {
  readonly id: string;
  readonly source: "archive" | "past_session";
  readonly address?: string;
  readonly name?: string;
  readonly title?: string;
  readonly preview?: string;
  readonly agent?: string;
  readonly session_id?: string;
  readonly cwd?: string;
  readonly resume_cmd?: string;
  readonly archived_at: string;
  readonly updated_at?: string;
  readonly read_only: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}

interface InternalArchiveRecord extends HerdrCoreArchiveEntry {
  readonly source_path?: string;
}

export interface HerdrCoreMutesPinsSnapshot {
  readonly muted_panes: readonly string[];
  readonly muted_workspaces: readonly string[];
  readonly pinned_panes: readonly string[];
  readonly updated_at: string;
}

export interface HerdrCoreScheduledSendItem {
  readonly id: string;
  readonly address: string;
  readonly text: string;
  readonly scheduled_for: string;
  readonly next_check_at: string;
  readonly status: "pending" | "deferred_busy" | "deferred_blocked" | "sent";
  readonly attempts: number;
  readonly created_at: string;
  readonly last_checked_at?: string;
}

export interface HerdrCoreScheduledResumeItem {
  readonly address: string;
  readonly resume_cmd: string;
  readonly window_kind?: string;
  readonly reset_at?: string;
  readonly resume_at: string;
  readonly snoozed_until?: string;
  readonly last_fired_at?: string;
  readonly status: "scheduled" | "snoozed" | "resumed";
  readonly created_at: string;
}

export interface HerdrCoreCheckpointPoint {
  readonly id: string;
  readonly address: string;
  readonly message_id: string;
  readonly label?: string;
  readonly commit_oid: string;
  readonly tree_oid: string;
  readonly repo_root: string;
  readonly created_at: string;
  readonly skipped_large_files?: number;
  readonly skipped_untracked?: boolean;
  readonly captured_file_count: number;
  readonly is_undo_before_rewind?: boolean;
}

export interface HerdrCoreRewindPreview {
  readonly checkpoint_id: string;
  readonly message_id: string;
  readonly affected_files: number;
  readonly lines_added: number;
  readonly lines_removed: number;
  readonly files: readonly string[];
}

export interface HerdrCoreSearchHit {
  readonly session_key: string;
  readonly address?: string;
  readonly archive_id?: string;
  readonly message_id?: string;
  readonly title?: string;
  readonly agent?: string;
  readonly cwd?: string;
  readonly snippet: string;
  readonly updated_at?: string;
  readonly score: number;
}

export interface HerdrCoreLandedResult {
  readonly repo_root: string;
  readonly branch: string;
  readonly base: string;
  readonly branch_oid: string;
  readonly base_oid: string;
  readonly landed: boolean;
  readonly status:
    | "merged"
    | "squashed"
    | "diverged"
    | "not_landed"
    | "unknown";
  readonly conflict_files?: readonly string[];
  readonly cached: boolean;
  readonly checked_at: string;
}

export interface HerdrCoreParkedHold {
  readonly address: string;
  readonly cols: number;
  readonly rows: number;
  readonly mobile: boolean;
  readonly parked_at: number;
  readonly expires_at: number;
}

export interface HerdrCoreSleepCandidate {
  readonly address: string;
  readonly workspace: string;
  readonly cwd: string;
  readonly agent: string;
  readonly lastActivityMs: number;
  readonly isWorking: boolean;
  readonly isViewed: boolean;
  readonly hasChildProcess: boolean;
}

export interface HerdrCoreUxV3Options {
  readonly stateDir?: string;
  readonly homeDir?: string;
  readonly agyHomeDir?: string;
  readonly now?: () => number;
  readonly hmacKey?: Buffer;
  readonly onBackgroundWorkChanged?: () => void;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk|ak|ghp|gho|glpat|xoxb|xoxp|hf)_[A-Za-z0-9_-]{8,}\b/gu,
  /\bsk-(?:live|test|proj|ant)-[A-Za-z0-9_-]{8,}\b/gu,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu,
  /((?:password|passwd|secret|api_?key|api_?token|access_?token|auth_?token|authorization)\s*[:=]\s*["']?)[^\s"',}]+/giu,
];

export function redactSensitiveText(raw: string): string {
  if (!raw) return "";
  let out = raw;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, (...args) => {
      const prefix = typeof args[1] === "string" ? args[1] : "";
      return `${prefix}[REDACTED]`;
    });
  }
  return out;
}

export function foldAccentNfd(raw: string): string {
  if (!raw) return "";
  return raw
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase();
}

export function isValidSafeSessionId(sid: string): boolean {
  if (
    !sid ||
    sid.includes("..") ||
    sid.includes("\0") ||
    sid.includes("\r") ||
    sid.includes("\n")
  ) {
    return false;
  }
  return SAFE_SESSION_ID_RE.test(sid);
}

export function posixSingleQuote(raw: string): string | null {
  if (!raw || raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) {
    return null;
  }
  return `'${raw.replace(/'/gu, `'\\''`)}'`;
}

export function buildResumeArgv(
  agent: string | undefined,
  sessionId: string | undefined,
): readonly string[] | null {
  const sid = sessionId?.trim() ?? "";
  if (!isValidSafeSessionId(sid)) return null;
  switch (agent?.trim().toLowerCase()) {
    case "claude":
      return ["claude", "--resume", sid];
    case "codex":
      return ["codex", "resume", "--", sid];
    case "pi":
      return ["pi", "--resume", sid];
    default:
      return null;
  }
}

export function formatSafeResumeCommand(argv: readonly string[]): string {
  if (argv.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (
      i === 0 ||
      (i === 1 && (arg === "--resume" || arg === "resume")) ||
      (i === 2 && arg === "--" && argv[0] === "codex" && argv[1] === "resume")
    ) {
      parts.push(arg);
      continue;
    }
    const quoted = posixSingleQuote(arg);
    if (!quoted) return "";
    parts.push(quoted);
  }
  return parts.join(" ");
}

function stripOuterSingleQuotes(token: string): string {
  return token.length >= 2 && token.startsWith("'") && token.endsWith("'")
    ? token.slice(1, -1)
    : token;
}

export function resolveReopenArgv(entry: {
  readonly agent?: string;
  readonly session_id?: string;
  readonly resume_cmd?: string;
}):
  | { readonly ok: true; readonly argv: readonly string[] | null }
  | { readonly ok: false; readonly message: string } {
  const sid = entry.session_id?.trim() ?? "";
  if (sid) {
    if (!isValidSafeSessionId(sid)) {
      return {
        ok: false,
        message: "Archive entry contains an unsafe session_id.",
      };
    }
    return { ok: true, argv: buildResumeArgv(entry.agent, sid) };
  }
  const rawCmd = entry.resume_cmd?.trim() ?? "";
  if (!rawCmd) {
    return { ok: true, argv: null };
  }
  if (/[\0\r\n;|&$`<>\\]/u.test(rawCmd)) {
    return {
      ok: false,
      message: "Archive entry contains an unsafe resume command.",
    };
  }
  const fields = rawCmd.split(/\s+/u);
  if (
    fields.length === 4 &&
    fields[0] === "codex" &&
    fields[1] === "resume" &&
    fields[2] === "--"
  ) {
    const unquotedSid = stripOuterSingleQuotes(fields[3]!);
    if (!isValidSafeSessionId(unquotedSid)) {
      return {
        ok: false,
        message: "Archive entry resume command contains an unsafe session_id.",
      };
    }
    return { ok: true, argv: ["codex", "resume", "--", unquotedSid] };
  }
  if (fields.length !== 3) {
    return {
      ok: false,
      message:
        "Archive entry resume command is not an allowlisted resume invocation.",
    };
  }
  const unquotedSid = stripOuterSingleQuotes(fields[2]!);
  if (!isValidSafeSessionId(unquotedSid)) {
    return {
      ok: false,
      message: "Archive entry resume command contains an unsafe session_id.",
    };
  }
  if (fields[0] === "claude" && fields[1] === "--resume") {
    return { ok: true, argv: ["claude", "--resume", unquotedSid] };
  }
  if (fields[0] === "codex" && fields[1] === "resume") {
    return { ok: true, argv: ["codex", "resume", "--", unquotedSid] };
  }
  if (fields[0] === "pi" && fields[1] === "--resume") {
    return { ok: true, argv: ["pi", "--resume", unquotedSid] };
  }
  return {
    ok: false,
    message: "Archive entry resume command is not allowlisted.",
  };
}

export function resolveHerdrCoreStateDir(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (overrideDir && overrideDir.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(path.resolve(xdg), "linger", "herdr-core");
  }
  const home = homedir();
  if (process.platform === "win32") {
    return path.join(home, "AppData", "Local", "linger", "herdr-core");
  }
  return path.join(home, ".local", "state", "linger", "herdr-core");
}

async function writeFileAtomic0600(
  targetPath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function defaultSleepSettings(): HerdrCoreSleepSettings {
  return {
    auto_sleep_enabled: false,
    pty_emergency_archive_enabled: false,
    idle_timeout_seconds: 1800,
    rest_shell_timeout_seconds: 3600,
  };
}

function clampTimeout(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(86400, Math.max(60, Math.trunc(value)));
}

function clipText(raw: string, maxLen: number): string {
  const chars = [...raw];
  if (chars.length <= maxLen) return raw;
  return chars.slice(0, maxLen).join("");
}

function buildCenteredSnippet(
  raw: string,
  firstFoldedToken: string,
  maxChars: number,
): string {
  const collapsed = raw.replace(/\s+/gu, " ").trim();
  const chars = [...collapsed];
  if (chars.length <= maxChars) return collapsed;
  const folded = foldAccentNfd(collapsed);
  const idx = folded.indexOf(firstFoldedToken);
  const center = idx >= 0 ? [...folded.slice(0, idx)].length : 0;
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, center - half);
  let end = start + maxChars;
  if (end > chars.length) {
    end = chars.length;
    start = Math.max(0, end - maxChars);
  }
  let snippet = chars.slice(start, end).join("");
  if (start > 0) snippet = `...${snippet.trimStart()}`;
  if (end < chars.length) snippet = `${snippet.trimEnd()}...`;
  return clipText(snippet, maxChars);
}

interface IndexedSearchSession {
  readonly session_key: string;
  readonly address?: string;
  readonly archive_id?: string;
  readonly title: string;
  readonly agent?: string;
  readonly cwd?: string;
  readonly updated_at: string;
  readonly docs: readonly {
    readonly message_id: string;
    readonly text: string;
    readonly folded: string;
  }[];
}

interface PastSessionMetaCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly record: InternalArchiveRecord;
}

interface SleepPaneRuntime {
  sleeping: boolean;
  restingShell: boolean;
  sleptAtMs: number;
  wakeCarryEndsMs: number;
}

export function hasActiveTerminalChild(t: HerdrCoreTerminal): boolean {
  const child = t.foreground;
  return Boolean(
    child?.pid &&
    child.pid !== t.pid &&
    child.name &&
    !["sh", "zsh", "bash", "fish", "claude", "codex", "pi", "omp"].includes(
      child.name.toLowerCase(),
    ),
  );
}
export class HerdrCoreUxV3Service {
  readonly #stateDir: string;
  readonly #homeDir: string;
  readonly #agyHomeDir: string;
  readonly #now: () => number;
  readonly #hmacKey: Buffer;
  readonly #onBackgroundWorkChanged?: () => void;
  #loading?: Promise<void>;
  #archiveWrite = Promise.resolve();
  #scheduleWrite = Promise.resolve();
  readonly #checkpointQueues = new Map<string, Promise<void>>();
  #disposed = false;

  #sleepSettings: HerdrCoreSleepSettings = defaultSleepSettings();
  readonly #sleepPanes = new Map<string, SleepPaneRuntime>();
  readonly #lastTypedAt = new Map<string, number>();
  readonly #seenRestNonces = new Map<string, Map<string, number>>();
  readonly #viewedPanes = new Map<string, number>();
  readonly #parkedHolds = new Map<string, HerdrCoreParkedHold>();

  readonly #mutedPanes = new Set<string>();
  readonly #mutedWorkspaces = new Set<string>();
  readonly #pinnedPanes = new Map<string, number>();
  #mutesUpdatedAt = new Date().toISOString();
  readonly #permissionModes = new Map<string, "ask" | "auto" | "bypass">();
  #archives = new Map<string, InternalArchiveRecord>();
  readonly #pastSessions = new Map<string, InternalArchiveRecord>();
  readonly #pastSessionMetaCache = new Map<string, PastSessionMetaCacheEntry>();
  readonly #scheduledSends = new Map<string, HerdrCoreScheduledSendItem>();
  readonly #scheduledResumes = new Map<string, HerdrCoreScheduledResumeItem>();
  readonly #lastResumeFiredAt = new Map<string, number>();
  readonly #searchLru = new Map<string, IndexedSearchSession>();
  readonly #modelCache = new Map<
    string,
    {
      readonly fetchedAt: number;
      readonly models: readonly Record<string, unknown>[];
    }
  >();
  readonly #inFlightReplies = new Map<
    string,
    Promise<Record<string, unknown>>
  >();
  readonly #landedCache = new Map<string, HerdrCoreLandedResult>();

  constructor(options: HerdrCoreUxV3Options = {}) {
    this.#stateDir = resolveHerdrCoreStateDir(options.stateDir);
    this.#homeDir = options.homeDir?.trim() || homedir();
    this.#agyHomeDir =
      options.agyHomeDir?.trim() ||
      path.join(this.#homeDir, ".gemini", "antigravity");
    this.#now = options.now ?? Date.now;
    this.#hmacKey =
      options.hmacKey && options.hmacKey.byteLength >= 32
        ? Buffer.from(options.hmacKey)
        : randomBytes(32);
    this.#onBackgroundWorkChanged = options.onBackgroundWorkChanged;
  }

  dispose(): void {
    this.#disposed = true;
    this.#inFlightReplies.clear();
    try {
      this.#onBackgroundWorkChanged?.();
    } catch {
      // Ignore scheduler listener errors during disposal.
    }
  }

  async ensureLoaded(): Promise<void> {
    if (this.#disposed) return;
    await this.#ensureLoaded();
  }

  hasActiveBackgroundWorkSync(): boolean {
    if (this.#disposed) return false;
    if (
      this.#sleepSettings.auto_sleep_enabled ||
      this.#sleepSettings.pty_emergency_archive_enabled
    ) {
      return true;
    }
    for (const item of this.#scheduledSends.values()) {
      if (item.status !== "sent") return true;
    }
    for (const item of this.#scheduledResumes.values()) {
      if (
        item.status !== "resumed" &&
        Number.isFinite(Date.parse(item.resume_at))
      ) {
        return true;
      }
    }
    return false;
  }

  hasDueBackgroundWorkSync(): boolean {
    if (this.#disposed) return false;
    if (
      this.#sleepSettings.auto_sleep_enabled ||
      this.#sleepSettings.pty_emergency_archive_enabled
    ) {
      return true;
    }
    const nowMs = this.#now();
    for (const item of this.#scheduledSends.values()) {
      if (item.status === "sent") continue;
      const nextMs = Date.parse(item.next_check_at);
      if (!Number.isFinite(nextMs) || nowMs >= nextMs) {
        return true;
      }
    }
    for (const item of this.#scheduledResumes.values()) {
      if (item.status === "resumed") continue;
      const targetMs = Date.parse(item.resume_at);
      if (!Number.isFinite(targetMs) || nowMs < targetMs) continue;
      const lastFired = this.#lastResumeFiredAt.get(item.address) ?? 0;
      if (lastFired > 0 && nowMs - lastFired < RESUME_ANTI_BOUNCE_MS) {
        continue;
      }
      return true;
    }
    return false;
  }

  #notifyBackgroundWorkChanged(): void {
    if (this.#disposed) return;
    try {
      this.#onBackgroundWorkChanged?.();
    } catch {
      // Never let a scheduler listener break UX v3 state transitions.
    }
  }

  pastSessionCacheSize(): number {
    return this.#pastSessions.size;
  }

  parkedHoldCount(): number {
    return this.#parkedHolds.size;
  }

  setViewed(address: string, viewed: boolean): void {
    const addr = address.trim();
    if (!addr) return;
    const prev = this.#viewedPanes.get(addr) ?? 0;
    if (viewed) {
      this.#viewedPanes.set(addr, prev + 1);
    } else if (prev <= 1) {
      this.#viewedPanes.delete(addr);
    } else {
      this.#viewedPanes.set(addr, prev - 1);
    }
  }

  isViewed(address: string): boolean {
    return (this.#viewedPanes.get(address.trim()) ?? 0) > 0;
  }

  parkHold(
    address: string,
    cols: number,
    rows: number,
    mobile: boolean,
  ): HerdrCoreParkedHold | null {
    const addr = address.trim();
    if (!addr || cols <= 0 || rows <= 0) return null;
    const nowMs = this.#now();
    const hold: HerdrCoreParkedHold = {
      address: addr,
      cols: Math.trunc(cols),
      rows: Math.trunc(rows),
      mobile,
      parked_at: nowMs,
      expires_at:
        nowMs + (mobile ? MOBILE_DISCONNECT_GRACE_MS : DESKTOP_PARK_TTL_MS),
    };
    if (this.#parkedHolds.has(addr)) {
      this.#parkedHolds.delete(addr);
    }
    this.#parkedHolds.set(addr, hold);
    while (this.#parkedHolds.size > MAX_PARKED_HOLDS) {
      const oldest = this.#parkedHolds.keys().next().value;
      if (!oldest) break;
      this.#parkedHolds.delete(oldest);
    }
    return hold;
  }

  activeHold(address: string): HerdrCoreParkedHold | null {
    const addr = address.trim();
    if (!addr) return null;
    const hold = this.#parkedHolds.get(addr);
    if (!hold) return null;
    if (this.#now() >= hold.expires_at) {
      this.#parkedHolds.delete(addr);
      return null;
    }
    this.#parkedHolds.delete(addr);
    this.#parkedHolds.set(addr, hold);
    return hold;
  }

  releaseHold(address: string): boolean {
    return this.#parkedHolds.delete(address.trim());
  }

  recordTypedInto(address: string): void {
    const addr = address.trim();
    if (!addr) return;
    const now = this.#now();
    this.#lastTypedAt.set(addr, now);
    const st = this.#sleepPanes.get(addr);
    if (st) {
      st.sleeping = false;
      st.restingShell = false;
      st.wakeCarryEndsMs = now + USER_TYPED_GRACE_MS;
    }
  }

  isSleeping(address: string): boolean {
    const st = this.#sleepPanes.get(address.trim());
    return Boolean(st && (st.sleeping || st.restingShell));
  }

  signRestBeacon(
    paneAddr: string,
    state: "resting" | "waking",
    nonce = randomBytes(12).toString("hex"),
  ): string {
    const mac = this.#computeRestMac(paneAddr, state, nonce);
    return `\x1b]7577;state=${state};pane=${paneAddr};nonce=${nonce};mac=${mac}\x07`;
  }

  verifyRestBeacon(
    expectedPane: string,
    rawOsc: string,
  ): "resting" | "waking" | null {
    const pane = expectedPane.trim();
    if (!pane) return null;
    const prefix = "\x1b]7577;";
    const start = rawOsc.indexOf(prefix);
    if (start < 0) return null;
    const rest = rawOsc.slice(start + prefix.length);
    let body: string | null = null;
    for (let i = 0; i < rest.length; i += 1) {
      const ch = rest[i];
      if (ch === "\x07") {
        body = rest.slice(0, i);
        break;
      }
      if (ch === "\x1b" && rest[i + 1] === "\\") {
        body = rest.slice(0, i);
        break;
      }
      if (ch === "\n" || ch === "\r") return null;
    }
    if (!body) return null;
    const fields = new Map<string, string>();
    for (const part of body.split(";")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      fields.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    const state = fields.get("state");
    const beaconPane = fields.get("pane");
    const nonce = fields.get("nonce") ?? "";
    const macHex = (fields.get("mac") ?? "").toLowerCase();
    if (
      (state !== "resting" && state !== "waking") ||
      beaconPane !== pane ||
      nonce.length < 8 ||
      nonce.length > 128 ||
      !/^[0-9a-f]{64}$/u.test(macHex)
    ) {
      return null;
    }
    const expectedHex = this.#computeRestMac(beaconPane, state, nonce);
    if (
      !timingSafeEqual(
        Buffer.from(macHex, "hex"),
        Buffer.from(expectedHex, "hex"),
      )
    ) {
      return null;
    }
    let nonces = this.#seenRestNonces.get(beaconPane);
    if (!nonces) {
      nonces = new Map<string, number>();
      this.#seenRestNonces.set(beaconPane, nonces);
    }
    if (nonces.has(nonce)) return null;
    const nowMs = this.#now();
    if (nonces.size >= 256) {
      const oldest = nonces.keys().next().value;
      if (oldest) nonces.delete(oldest);
    }
    nonces.set(nonce, nowMs);

    const existing = this.#sleepPanes.get(beaconPane) ?? {
      sleeping: false,
      restingShell: false,
      sleptAtMs: 0,
      wakeCarryEndsMs: 0,
    };
    if (state === "resting") {
      existing.sleeping = true;
      existing.restingShell = true;
      if (existing.sleptAtMs === 0) existing.sleptAtMs = nowMs;
    } else {
      existing.sleeping = false;
      existing.restingShell = false;
      existing.wakeCarryEndsMs = nowMs + WAKE_CARRY_MS;
    }
    this.#sleepPanes.set(beaconPane, existing);
    return state;
  }

  #computeRestMac(
    paneAddr: string,
    state: "resting" | "waking",
    nonce: string,
  ): string {
    return createHmac("sha256", this.#hmacKey)
      .update(`osc7577\x00${paneAddr}\x00${state}\x00${nonce}`)
      .digest("hex");
  }

  async evaluateIdleSleepTick(
    candidates: readonly HerdrCoreSleepCandidate[],
    ops: {
      readonly sendGracefulExit?: (
        address: string,
        agent: string,
      ) => Promise<void>;
    } = {},
  ): Promise<{
    readonly slept: readonly string[];
    readonly closedTabs: 0;
  }> {
    await this.#ensureLoaded();
    if (!this.#sleepSettings.auto_sleep_enabled) {
      return { slept: [], closedTabs: 0 };
    }
    const nowMs = this.#now();
    const idleMs = this.#sleepSettings.idle_timeout_seconds * 1000;
    const slept: string[] = [];

    for (const c of candidates) {
      if (
        c.isWorking ||
        c.isViewed ||
        c.hasChildProcess ||
        c.lastActivityMs <= 0
      ) {
        continue;
      }
      if (nowMs - c.lastActivityMs < idleMs) continue;
      const typedAt = this.#lastTypedAt.get(c.address) ?? 0;
      if (typedAt > 0 && nowMs - typedAt <= USER_TYPED_GRACE_MS) continue;
      const existing = this.#sleepPanes.get(c.address);
      if (existing?.sleeping) continue;
      if (existing && existing.wakeCarryEndsMs > nowMs) continue;

      if (ops.sendGracefulExit) {
        try {
          await ops.sendGracefulExit(c.address, c.agent);
        } catch {
          continue;
        }
        if (
          this.#disposed ||
          this.isViewed(c.address) ||
          (this.#lastTypedAt.get(c.address) ?? 0) !== typedAt
        )
          continue;
      }
      this.#sleepPanes.set(c.address, {
        sleeping: true,
        restingShell: false,
        sleptAtMs: nowMs,
        wakeCarryEndsMs: 0,
      });
      slept.push(c.address);
    }
    return { slept, closedTabs: 0 };
  }

  async selectPtyEmergencyArchiveCandidate(
    usage: HerdrCorePtyUsage | null,
    terminals: readonly HerdrCoreTerminal[],
  ): Promise<HerdrCoreTerminal | null> {
    await this.#ensureLoaded();
    if (!this.#sleepSettings.pty_emergency_archive_enabled) return null;
    if (!usage || usage.max <= 0) return null;
    const reserve =
      usage.reserve > 0
        ? usage.reserve
        : Math.min(usage.max, Math.max(96, Math.floor(usage.max / 5)));
    const freePtys = Math.max(0, usage.max - usage.used);
    if (freePtys >= reserve) return null;

    const liveTerminals = terminals.filter((t) => t.state === "live");
    const wsCounts = new Map<string, number>();
    for (const t of liveTerminals) {
      const ws =
        t.labels?.["herdr.space"] ||
        t.labels?.["linger.room"] ||
        t.cwd ||
        "_default";
      wsCounts.set(ws, (wsCounts.get(ws) ?? 0) + 1);
    }

    let oldest: HerdrCoreTerminal | null = null;
    let oldestSleptMs = Number.POSITIVE_INFINITY;
    for (const t of liveTerminals) {
      const st = this.#sleepPanes.get(t.address);
      if (!st || !st.sleeping) continue;
      if (
        this.isViewed(t.address) ||
        ["working", "blocked"].includes(terminalStatusWord(t) ?? "") ||
        hasActiveTerminalChild(t)
      )
        continue;
      const ws =
        t.labels?.["herdr.space"] ||
        t.labels?.["linger.room"] ||
        t.cwd ||
        "_default";
      if ((wsCounts.get(ws) ?? 0) <= 1) continue;
      const sleptAt = st.sleptAtMs || t.created_ms;
      if (sleptAt < oldestSleptMs) {
        oldestSleptMs = sleptAt;
        oldest = t;
      }
    }
    return oldest;
  }

  #ensureLoaded(): Promise<void> {
    return (this.#loading ??= this.#load());
  }
  async #load(): Promise<void> {
    const sleep = await readJsonFile<Partial<HerdrCoreSleepSettings>>(
      path.join(this.#stateDir, "sleep-settings.json"),
    );
    if (sleep) {
      this.#sleepSettings = {
        auto_sleep_enabled: sleep.auto_sleep_enabled === true,
        pty_emergency_archive_enabled:
          sleep.pty_emergency_archive_enabled === true,
        idle_timeout_seconds: clampTimeout(
          Number(sleep.idle_timeout_seconds ?? 1800),
          1800,
        ),
        rest_shell_timeout_seconds: clampTimeout(
          Number(sleep.rest_shell_timeout_seconds ?? 3600),
          3600,
        ),
      };
    }

    const mp = await readJsonFile<HerdrCoreMutesPinsSnapshot>(
      path.join(this.#stateDir, "mutes-pins.json"),
    );
    if (mp) {
      for (const p of mp.muted_panes ?? []) this.#mutedPanes.add(p);
      for (const w of mp.muted_workspaces ?? []) this.#mutedWorkspaces.add(w);
      (mp.pinned_panes ?? []).forEach((p, idx) =>
        this.#pinnedPanes.set(p, idx + 1),
      );
      if (typeof mp.updated_at === "string")
        this.#mutesUpdatedAt = mp.updated_at;
    }

    const perms = await readJsonFile<
      Record<string, { readonly mode?: string }>
    >(path.join(this.#stateDir, "permission-modes.json"));
    if (perms && typeof perms === "object") {
      for (const [addr, rec] of Object.entries(perms)) {
        if (
          rec?.mode === "ask" ||
          rec?.mode === "auto" ||
          rec?.mode === "bypass"
        ) {
          this.#permissionModes.set(addr, rec.mode);
        }
      }
    }

    const arcs = await readJsonFile<InternalArchiveRecord[]>(
      path.join(this.#stateDir, "archive.json"),
    );
    if (Array.isArray(arcs)) {
      for (const item of arcs) {
        if (item?.id && item.source === "archive") {
          this.#archives.set(item.id, { ...item, read_only: false });
          this.#indexArchive(item);
        }
      }
    }

    const sends = await readJsonFile<HerdrCoreScheduledSendItem[]>(
      path.join(this.#stateDir, "scheduled-sends.json"),
    );
    if (Array.isArray(sends)) {
      for (const item of sends) {
        if (item?.id) this.#scheduledSends.set(item.id, item);
      }
    }

    const resumes = await readJsonFile<HerdrCoreScheduledResumeItem[]>(
      path.join(this.#stateDir, "scheduled-resumes.json"),
    );
    if (Array.isArray(resumes)) {
      for (const item of resumes) {
        if (item?.address) {
          this.#scheduledResumes.set(item.address, item);
          if (item.last_fired_at) {
            const parsedFiredAt = Date.parse(item.last_fired_at);
            if (Number.isFinite(parsedFiredAt)) {
              this.#lastResumeFiredAt.set(item.address, parsedFiredAt);
            }
          }
        }
      }
    }

    const landed = await readJsonFile<
      { readonly key: string; readonly result: HerdrCoreLandedResult }[]
    >(path.join(this.#stateDir, "landed-commits.json"));
    if (Array.isArray(landed)) {
      for (const entry of landed) {
        if (entry?.key && entry?.result) {
          this.#landedCache.set(entry.key, entry.result);
        }
      }
    }
    this.#notifyBackgroundWorkChanged();
  }

  enrichTerminal(terminal: HerdrCoreTerminal): HerdrCoreTerminal {
    const workspace =
      terminal.labels?.["herdr.space"] ||
      terminal.labels?.["linger.room"] ||
      terminal.cwd ||
      "";
    const muted =
      this.#mutedPanes.has(terminal.address) ||
      (workspace !== "" && this.#mutedWorkspaces.has(workspace));
    const pinned = this.#pinnedPanes.has(terminal.address);
    const sleeping = this.isSleeping(terminal.address);
    const permissionMode = this.#permissionModes.get(terminal.address);
    if (!muted && !pinned && !sleeping && !permissionMode) {
      return terminal;
    }
    return {
      ...terminal,
      ...(muted ? { muted: true } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(sleeping ? { sleeping: true } : {}),
      ...(permissionMode ? { permission_mode: permissionMode } : {}),
    };
  }

  async getSleepSettings(): Promise<HerdrCoreSleepSettings> {
    await this.#ensureLoaded();
    return { ...this.#sleepSettings };
  }

  async updateSleepSettings(
    patch: Partial<HerdrCoreSleepSettings>,
  ): Promise<HerdrCoreSleepSettings> {
    await this.#ensureLoaded();
    const next: HerdrCoreSleepSettings = {
      auto_sleep_enabled:
        typeof patch.auto_sleep_enabled === "boolean"
          ? patch.auto_sleep_enabled
          : this.#sleepSettings.auto_sleep_enabled,
      pty_emergency_archive_enabled:
        typeof patch.pty_emergency_archive_enabled === "boolean"
          ? patch.pty_emergency_archive_enabled
          : this.#sleepSettings.pty_emergency_archive_enabled,
      idle_timeout_seconds: clampTimeout(
        patch.idle_timeout_seconds ?? this.#sleepSettings.idle_timeout_seconds,
        1800,
      ),
      rest_shell_timeout_seconds: clampTimeout(
        patch.rest_shell_timeout_seconds ??
          this.#sleepSettings.rest_shell_timeout_seconds,
        3600,
      ),
    };
    await writeFileAtomic0600(
      path.join(this.#stateDir, "sleep-settings.json"),
      `${JSON.stringify(next, null, 2)}\n`,
    );
    this.#sleepSettings = next;
    this.#notifyBackgroundWorkChanged();
    return { ...next };
  }

  async listArchive(): Promise<{
    readonly entries: readonly HerdrCoreArchiveEntry[];
  }> {
    await this.#ensureLoaded();
    const past = await this.#scanReadOnlyPastSessions();
    const entries: HerdrCoreArchiveEntry[] = [
      ...[...this.#archives.values()].map(stripInternalArchive),
      ...past.map(stripInternalArchive),
    ];
    entries.sort((a, b) =>
      (b.updated_at ?? b.archived_at).localeCompare(
        a.updated_at ?? a.archived_at,
      ),
    );
    const keys = new Set(past.map((entry) => "archive:" + entry.id));
    for (const key of this.#searchLru.keys()) {
      if (key.startsWith("archive:ps-") && !keys.has(key))
        this.#searchLru.delete(key);
    }
    for (const entry of [...entries].reverse()) this.#indexArchive(entry);
    return { entries };
  }
  #indexArchive(entry: HerdrCoreArchiveEntry): void {
    this.#upsertSearchSession({
      session_key: `archive:${entry.id}`,
      archive_id: entry.id,
      address: entry.address,
      title: redactSensitiveText(entry.title ?? entry.name ?? ""),
      agent: entry.agent,
      cwd: entry.cwd,
      updated_at: entry.updated_at ?? entry.archived_at,
      docs: [
        {
          message_id: "preview",
          text: redactSensitiveText(
            `${entry.title ?? ""} ${entry.preview ?? ""}`.trim(),
          ),
          folded: foldAccentNfd(
            redactSensitiveText(`${entry.title ?? ""} ${entry.preview ?? ""}`),
          ),
        },
      ],
    });
  }

  // Commit changes in order and publish them only after the atomic rename.
  #updateArchives(
    change: (next: Map<string, InternalArchiveRecord>) => boolean,
  ): Promise<boolean> {
    const operation = this.#archiveWrite.then(async () => {
      const next = new Map(this.#archives);
      if (!change(next)) return false;
      await writeFileAtomic0600(
        path.join(this.#stateDir, "archive.json"),
        JSON.stringify([...next.values()], null, 2) + "\n",
      );
      for (const id of this.#archives.keys())
        if (!next.has(id)) this.#searchLru.delete("archive:" + id);
      for (const [id, entry] of next)
        if (this.#archives.get(id) !== entry) this.#indexArchive(entry);
      this.#archives = next;
      return true;
    });
    this.#archiveWrite = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
  async createArchive(input: {
    readonly address: string;
    readonly name?: string;
    readonly title?: string;
    readonly preview?: string;
    readonly agent?: string;
    readonly session_id?: string;
    readonly cwd?: string;
    readonly resume_cmd?: string;
    readonly labels?: Readonly<Record<string, string>>;
  }): Promise<
    | { readonly ok: true; readonly entry: HerdrCoreArchiveEntry }
    | { readonly ok: false; readonly message: string }
  > {
    await this.#ensureLoaded();
    const sid = input.session_id?.trim() ?? "";
    if (sid && !isValidSafeSessionId(sid)) {
      return { ok: false, message: "session_id contains unsafe characters." };
    }
    let normalizedResumeCmd: string | undefined;
    if (input.resume_cmd?.trim()) {
      const checked = resolveReopenArgv({
        ...(input.agent ? { agent: input.agent } : {}),
        ...(sid ? { session_id: sid } : {}),
        resume_cmd: input.resume_cmd.trim(),
      });
      if (!checked.ok) {
        return { ok: false, message: checked.message };
      }
      if (checked.argv) {
        normalizedResumeCmd = formatSafeResumeCommand(checked.argv);
      }
    } else if (sid) {
      const argv = buildResumeArgv(input.agent, sid);
      if (argv) normalizedResumeCmd = formatSafeResumeCommand(argv);
    }

    const nowIso = new Date(this.#now()).toISOString();
    const id = `arc-${createHash("sha256")
      .update(`${input.address}|${sid}|${this.#now()}`)
      .digest("hex")
      .slice(0, 16)}`;
    const record: InternalArchiveRecord = {
      id,
      source: "archive",
      address: input.address.trim(),
      ...(input.name ? { name: redactSensitiveText(input.name) } : {}),
      ...(input.title ? { title: redactSensitiveText(input.title) } : {}),
      ...(input.preview
        ? { preview: clipText(redactSensitiveText(input.preview), 280) }
        : {}),
      ...(input.agent ? { agent: input.agent.trim() } : {}),
      ...(sid ? { session_id: sid } : {}),
      ...(input.cwd ? { cwd: input.cwd.trim() } : {}),
      ...(normalizedResumeCmd ? { resume_cmd: normalizedResumeCmd } : {}),
      archived_at: nowIso,
      updated_at: nowIso,
      read_only: false,
      ...(input.labels ? { labels: input.labels } : {}),
    };
    await this.#updateArchives((next) => {
      if (!next.has(id) && next.size >= MAX_ARCHIVE_ENTRIES) {
        const oldest = [...next.values()].sort(
          (a, b) => Date.parse(a.archived_at) - Date.parse(b.archived_at),
        )[0];
        if (oldest) next.delete(oldest.id);
      }
      next.set(id, record);
      return true;
    });
    return { ok: true, entry: stripInternalArchive(record) };
  }

  async getArchiveEntry(id: string): Promise<InternalArchiveRecord | null> {
    await this.#ensureLoaded();
    if (!VALID_ARCHIVE_ID_RE.test(id)) return null;
    const internal = this.#archives.get(id);
    if (internal) return internal;
    const cachedPast = this.#pastSessions.get(id);
    if (cachedPast) {
      this.#pastSessions.delete(id);
      this.#pastSessions.set(id, cachedPast);
      return cachedPast;
    }
    await this.#scanReadOnlyPastSessions();
    return this.#pastSessions.get(id) ?? null;
  }

  async getArchiveConversation(
    id: string,
    limit: number,
    before?: number,
  ): Promise<Record<string, unknown> | null> {
    const entry = await this.getArchiveEntry(id);
    if (!entry) return null;
    const safeLimit = Math.min(200, Math.max(1, limit || 60));
    const page =
      entry.source_path && before !== 0
        ? await withRegularFile(entry.source_path, async (fh, size) => {
            const end = Math.min(before ?? size, size);
            const items: Record<string, unknown>[] = [];
            let start = 0;
            let earliest = 0;
            for await (const { offset, line } of reverseArchiveLines(fh, end)) {
              if (!line.startsWith("{")) continue;
              try {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                const rawText = extractPastLineText(parsed);
                if (!rawText) continue;
                // Only advertise earlier history after seeing an actual extra item.
                if (items.length === safeLimit) {
                  start = earliest;
                  break;
                }
                earliest = offset;
                items.push({
                  id: `arc.${offset}`,
                  kind: parsed.type === "user" ? "user" : "assistant",
                  time:
                    typeof parsed.timestamp === "string"
                      ? parsed.timestamp
                      : entry.archived_at,
                  text: redactSensitiveText(rawText),
                });
              } catch {
                // Skip malformed JSONL lines without losing the byte boundary.
              }
            }
            return { start, end, items: items.reverse() };
          })
        : null;
    const start = page?.start ?? 0;
    const items = page?.items ?? [];
    let end = page?.end ?? 0;
    if (items.length === 0 && entry.preview && before === undefined) {
      end = 1;
      items.push({
        id: "snapshot.0",
        kind: "assistant",
        time: entry.archived_at,
        text: redactSensitiveText(entry.preview),
      });
    }
    return {
      supported: items.length > 0,
      ...(entry.agent ? { agent: entry.agent } : {}),
      ...(entry.session_id ? { session_id: entry.session_id } : {}),
      start,
      end,
      has_more: start > 0,
      items,
    };
  }

  async deleteArchive(id: string): Promise<
    | { readonly ok: true; readonly deleted: true; readonly id: string }
    | {
        readonly ok: false;
        readonly status: number;
        readonly code: string;
        readonly message: string;
      }
  > {
    await this.#ensureLoaded();
    if (!VALID_ARCHIVE_ID_RE.test(id)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "Invalid archive id.",
      };
    }
    if (id.startsWith("ps-")) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN",
        message: "External past sessions are read-only and cannot be deleted.",
      };
    }
    if (!(await this.#updateArchives((next) => next.delete(id)))) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Archive entry not found.",
      };
    }
    return { ok: true, deleted: true, id };
  }

  async validateReopenCwd(cwd: string): Promise<string | null> {
    const trimmed = cwd.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return null;
    try {
      const info = await stat(trimmed);
      if (!info.isDirectory()) return null;
      return path.resolve(trimmed);
    } catch {
      return null;
    }
  }

  #putPastSessionLru(rec: InternalArchiveRecord): void {
    if (this.#pastSessions.has(rec.id)) {
      this.#pastSessions.delete(rec.id);
    }
    this.#pastSessions.set(rec.id, rec);
    while (this.#pastSessions.size > MAX_PAST_SESSIONS_CACHE) {
      const oldest = this.#pastSessions.keys().next().value;
      if (!oldest) break;
      this.#pastSessions.delete(oldest);
    }
  }

  #putPastMetaLru(fullPath: string, entry: PastSessionMetaCacheEntry): void {
    if (this.#pastSessionMetaCache.has(fullPath)) {
      this.#pastSessionMetaCache.delete(fullPath);
    }
    this.#pastSessionMetaCache.set(fullPath, entry);
    while (this.#pastSessionMetaCache.size > MAX_PAST_SESSIONS_CACHE) {
      const oldest = this.#pastSessionMetaCache.keys().next().value;
      if (!oldest) break;
      this.#pastSessionMetaCache.delete(oldest);
    }
  }

  async #scanReadOnlyPastSessions(): Promise<InternalArchiveRecord[]> {
    const [claude, codex, pi, agy] = await Promise.all([
      this.#scanTwoLevelJsonl(
        path.join(this.#homeDir, ".claude", "projects"),
        "claude",
      ),
      this.#scanCodexSessions(),
      this.#scanTwoLevelJsonl(
        path.join(this.#homeDir, ".pi", "agent", "sessions"),
        "pi",
      ),
      this.#scanAgySessions(),
    ]);
    const all = [...claude, ...codex, ...pi, ...agy];
    for (const rec of all) {
      this.#putPastSessionLru(rec);
    }
    return all;
  }

  async #scanTwoLevelJsonl(
    rootDir: string,
    agent: "claude" | "pi",
  ): Promise<InternalArchiveRecord[]> {
    const projects = await readdir(rootDir, { withFileTypes: true }).catch(
      () => [],
    );
    const candidates: {
      readonly fullPath: string;
      readonly relPath: string;
      readonly mtimeMs: number;
      readonly size: number;
    }[] = [];
    for (const proj of projects) {
      if (!proj.isDirectory() || proj.isSymbolicLink()) continue;
      const subDir = path.join(rootDir, proj.name);
      const files = await readdir(subDir, { withFileTypes: true }).catch(
        () => [],
      );
      for (const f of files) {
        if (!f.isFile() || f.isSymbolicLink() || !f.name.endsWith(".jsonl")) {
          continue;
        }
        const fullPath = path.join(subDir, f.name);
        const linfo = await lstat(fullPath).catch(() => null);
        if (!linfo || !linfo.isFile() || linfo.isSymbolicLink()) continue;
        candidates.push({
          fullPath,
          relPath: path.join(proj.name, f.name),
          mtimeMs: linfo.mtimeMs,
          size: linfo.size,
        });
        if (candidates.length >= MAX_PAST_SESSIONS_PER_ENGINE * 2) break;
      }
      if (candidates.length >= MAX_PAST_SESSIONS_PER_ENGINE * 2) break;
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results: InternalArchiveRecord[] = [];
    for (const c of candidates.slice(0, MAX_PAST_SESSIONS_PER_ENGINE)) {
      const rec = await this.#inspectPastCandidate(
        c.fullPath,
        c.relPath,
        agent,
        c.mtimeMs,
        c.size,
      );
      if (rec) results.push(rec);
    }
    return results;
  }

  async #scanCodexSessions(): Promise<InternalArchiveRecord[]> {
    const rootDir = path.join(this.#homeDir, ".codex", "sessions");
    const years = await readdir(rootDir, { withFileTypes: true }).catch(
      () => [],
    );
    const candidates: {
      readonly fullPath: string;
      readonly relPath: string;
      readonly mtimeMs: number;
      readonly size: number;
    }[] = [];
    for (const y of years) {
      if (!y.isDirectory() || y.isSymbolicLink()) continue;
      const months = await readdir(path.join(rootDir, y.name), {
        withFileTypes: true,
      }).catch(() => []);
      for (const m of months) {
        if (!m.isDirectory() || m.isSymbolicLink()) continue;
        const days = await readdir(path.join(rootDir, y.name, m.name), {
          withFileTypes: true,
        }).catch(() => []);
        for (const d of days) {
          if (!d.isDirectory() || d.isSymbolicLink()) continue;
          const dayDir = path.join(rootDir, y.name, m.name, d.name);
          const files = await readdir(dayDir, { withFileTypes: true }).catch(
            () => [],
          );
          for (const f of files) {
            if (
              !f.isFile() ||
              f.isSymbolicLink() ||
              !f.name.endsWith(".jsonl")
            ) {
              continue;
            }
            const fullPath = path.join(dayDir, f.name);
            const linfo = await lstat(fullPath).catch(() => null);
            if (!linfo || !linfo.isFile() || linfo.isSymbolicLink()) continue;
            candidates.push({
              fullPath,
              relPath: path.join(y.name, m.name, d.name, f.name),
              mtimeMs: linfo.mtimeMs,
              size: linfo.size,
            });
            if (candidates.length >= MAX_PAST_SESSIONS_PER_ENGINE * 2) break;
          }
          if (candidates.length >= MAX_PAST_SESSIONS_PER_ENGINE * 2) break;
        }
        if (candidates.length >= MAX_PAST_SESSIONS_PER_ENGINE * 2) break;
      }
      if (candidates.length >= MAX_PAST_SESSIONS_PER_ENGINE * 2) break;
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results: InternalArchiveRecord[] = [];
    for (const c of candidates.slice(0, MAX_PAST_SESSIONS_PER_ENGINE)) {
      const rec = await this.#inspectPastCandidate(
        c.fullPath,
        c.relPath,
        "codex",
        c.mtimeMs,
        c.size,
      );
      if (rec) results.push(rec);
    }
    return results;
  }

  async #scanAgySessions(): Promise<InternalArchiveRecord[]> {
    if (!this.#agyHomeDir) return [];
    const rootDir = path.join(this.#agyHomeDir, "brain");
    const convDirs = await readdir(rootDir, { withFileTypes: true }).catch(
      () => [],
    );
    const candidates: {
      readonly fullPath: string;
      readonly relPath: string;
      readonly mtimeMs: number;
      readonly size: number;
    }[] = [];
    for (const d of convDirs) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      const relPath = path.join(
        d.name,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const fullPath = path.join(rootDir, relPath);
      const linfo = await lstat(fullPath).catch(() => null);
      if (!linfo || !linfo.isFile() || linfo.isSymbolicLink()) continue;
      candidates.push({
        fullPath,
        relPath,
        mtimeMs: linfo.mtimeMs,
        size: linfo.size,
      });
      if (candidates.length >= MAX_PAST_SESSIONS_PER_ENGINE * 2) break;
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results: InternalArchiveRecord[] = [];
    for (const c of candidates.slice(0, MAX_PAST_SESSIONS_PER_ENGINE)) {
      const rec = await this.#inspectPastCandidate(
        c.fullPath,
        c.relPath,
        "agy",
        c.mtimeMs,
        c.size,
      );
      if (rec) results.push(rec);
    }
    return results;
  }

  async #inspectPastCandidate(
    fullPath: string,
    relPath: string,
    agent: "claude" | "codex" | "pi" | "agy",
    mtimeMs: number,
    size: number,
  ): Promise<InternalArchiveRecord | null> {
    const cached = this.#pastSessionMetaCache.get(fullPath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      this.#putPastMetaLru(fullPath, cached);
      return cached.record;
    }
    const headBuf = await withRegularFile(fullPath, async (fh, size) => {
      const buf = Buffer.alloc(Math.min(MAX_PAST_SESSION_PROBE_BYTES, size));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead);
    });
    if (!headBuf) return null;

    const meta = extractPastSessionMetadata(agent, relPath, headBuf);
    const id = `ps-${createHash("sha256")
      .update(`${agent}|${fullPath}`)
      .digest("hex")
      .slice(0, 16)}`;
    const argv = buildResumeArgv(agent, meta.sessionId);
    const resumeCmd = argv ? formatSafeResumeCommand(argv) : "";
    const title = redactSensitiveText(
      meta.preview
        ? clipText(meta.preview.split("\n")[0]!.trim(), 80)
        : meta.cwd
          ? path.basename(meta.cwd)
          : meta.sessionId || id,
    );
    const mtimeIso = new Date(mtimeMs).toISOString();
    const record: InternalArchiveRecord = {
      id,
      source: "past_session",
      name: title,
      title,
      ...(meta.preview
        ? { preview: clipText(redactSensitiveText(meta.preview), 240) }
        : {}),
      agent,
      ...(meta.sessionId ? { session_id: meta.sessionId } : {}),
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      ...(resumeCmd ? { resume_cmd: resumeCmd } : {}),
      archived_at: mtimeIso,
      updated_at: mtimeIso,
      read_only: true,
      source_path: fullPath,
    };
    this.#putPastMetaLru(fullPath, { mtimeMs, size, record });
    return record;
  }

  #upsertSearchSession(session: IndexedSearchSession): void {
    if (this.#searchLru.has(session.session_key)) {
      this.#searchLru.delete(session.session_key);
    }
    this.#searchLru.set(session.session_key, session);
    while (this.#searchLru.size > MAX_INDEXED_SESSIONS) {
      const oldest = this.#searchLru.keys().next().value;
      if (!oldest) break;
      this.#searchLru.delete(oldest);
    }
  }

  indexLiveTerminals(terminals: readonly HerdrCoreTerminal[]): void {
    const live = terminals.filter((t) => t.state === "live");
    const liveKeys = new Set(live.map((t) => "pane:" + t.address));
    for (const key of this.#searchLru.keys()) {
      if (key.startsWith("pane:") && !liveKeys.has(key))
        this.#searchLru.delete(key);
    }
    for (const t of live) {
      const key = `pane:${t.address}`;
      const text = redactSensitiveText(
        `${t.title ?? ""} ${t.name ?? ""} ${t.status?.msg ?? ""}`.trim(),
      );
      if (!text) {
        this.#searchLru.delete(key);
        continue;
      }
      this.#upsertSearchSession({
        session_key: key,
        address: t.address,
        title: redactSensitiveText(t.title ?? t.name ?? t.address),
        cwd: t.cwd,
        updated_at: new Date(
          t.status_ms ?? t.created_ms ?? this.#now(),
        ).toISOString(),
        docs: [
          {
            message_id: "status",
            text,
            folded: foldAccentNfd(text),
          },
        ],
      });
    }
  }

  async searchSessions(
    query: string,
    limit = 30,
  ): Promise<{
    readonly query: string;
    readonly hits: readonly HerdrCoreSearchHit[];
  }> {
    await this.#ensureLoaded();
    const trimmed = query.trim();
    const folded = foldAccentNfd(trimmed);
    const tokens = folded.split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) return { query: trimmed, hits: [] };
    const safeLimit = Math.min(100, Math.max(1, limit || 30));
    const hits: HerdrCoreSearchHit[] = [];

    for (const sess of this.#searchLru.values()) {
      for (const doc of sess.docs) {
        if (!tokens.every((tok) => doc.folded.includes(tok))) continue;
        hits.push({
          session_key: sess.session_key,
          ...(sess.address ? { address: sess.address } : {}),
          ...(sess.archive_id ? { archive_id: sess.archive_id } : {}),
          message_id: doc.message_id,
          title: redactSensitiveText(sess.title),
          ...(sess.agent ? { agent: sess.agent } : {}),
          ...(sess.cwd ? { cwd: sess.cwd } : {}),
          snippet: redactSensitiveText(
            buildCenteredSnippet(doc.text, tokens[0]!, SNIPPET_MAX_RUNES),
          ),
          updated_at: sess.updated_at,
          score: doc.folded.includes(folded) ? 20 : 10,
        });
        break;
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return { query: trimmed, hits: hits.slice(0, safeLimit) };
  }

  async updateMutes(input: {
    readonly address?: string;
    readonly workspace?: string;
    readonly muted: boolean;
  }): Promise<HerdrCoreMutesPinsSnapshot> {
    await this.#ensureLoaded();
    const addr = input.address?.trim() ?? "";
    const ws = input.workspace?.trim() ?? "";
    if (addr) {
      if (input.muted) this.#mutedPanes.add(addr);
      else this.#mutedPanes.delete(addr);
    }
    if (ws) {
      if (input.muted) this.#mutedWorkspaces.add(ws);
      else this.#mutedWorkspaces.delete(ws);
    }
    return this.#saveMutesPins();
  }

  async updatePins(input: {
    readonly address: string;
    readonly pinned: boolean;
  }): Promise<HerdrCoreMutesPinsSnapshot> {
    await this.#ensureLoaded();
    const addr = input.address.trim();
    if (input.pinned) {
      if (!this.#pinnedPanes.has(addr)) {
        this.#pinnedPanes.set(addr, this.#now());
      }
    } else {
      this.#pinnedPanes.delete(addr);
    }
    return this.#saveMutesPins();
  }

  async #saveMutesPins(): Promise<HerdrCoreMutesPinsSnapshot> {
    this.#mutesUpdatedAt = new Date(this.#now()).toISOString();
    const snap: HerdrCoreMutesPinsSnapshot = {
      muted_panes: [...this.#mutedPanes].sort(),
      muted_workspaces: [...this.#mutedWorkspaces].sort(),
      pinned_panes: [...this.#pinnedPanes.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([k]) => k),
      updated_at: this.#mutesUpdatedAt,
    };
    await writeFileAtomic0600(
      path.join(this.#stateDir, "mutes-pins.json"),
      `${JSON.stringify(snap, null, 2)}\n`,
    );
    return snap;
  }

  #saveSchedule(file: string, items: Iterable<unknown>): Promise<void> {
    const content = JSON.stringify([...items], null, 2) + "\n";
    const result = this.#scheduleWrite.then(() =>
      writeFileAtomic0600(path.join(this.#stateDir, file), content),
    );
    this.#scheduleWrite = result.catch(() => undefined);
    return result;
  }
  async listScheduledSends(address?: string): Promise<{
    readonly items: readonly HerdrCoreScheduledSendItem[];
  }> {
    await this.#ensureLoaded();
    const filter = address?.trim() ?? "";
    const items = [...this.#scheduledSends.values()].filter(
      (i) => !filter || i.address === filter,
    );
    items.sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for));
    return { items };
  }

  async putScheduledSend(input: {
    readonly id?: string;
    readonly address: string;
    readonly text: string;
    readonly scheduled_for?: string;
  }): Promise<{ readonly item: HerdrCoreScheduledSendItem }> {
    await this.#ensureLoaded();
    const nowIso = new Date(this.#now()).toISOString();
    const scheduledFor = input.scheduled_for?.trim() || nowIso;
    const id =
      input.id?.trim() ||
      `ss-${createHash("sha256")
        .update(`${input.address}|${input.text}|${this.#now()}`)
        .digest("hex")
        .slice(0, 16)}`;
    const old = this.#scheduledSends.get(id);
    if (
      old &&
      old.address === input.address.trim() &&
      old.text === input.text &&
      (!input.scheduled_for?.trim() || old.scheduled_for === scheduledFor)
    )
      return { item: old };
    const item: HerdrCoreScheduledSendItem = {
      id,
      address: input.address.trim(),
      text: input.text,
      scheduled_for: scheduledFor,
      next_check_at: scheduledFor,
      status: "pending",
      attempts: 0,
      created_at: nowIso,
    };
    this.#scheduledSends.set(id, item);
    this.#notifyBackgroundWorkChanged();
    await this.#saveSchedule(
      "scheduled-sends.json",
      this.#scheduledSends.values(),
    );
    return { item };
  }

  async deleteScheduledSend(
    id?: string,
    address?: string,
  ): Promise<{ readonly deleted: boolean; readonly removed_count: number }> {
    await this.#ensureLoaded();
    let removed = 0;
    if (id?.trim()) {
      if (this.#scheduledSends.delete(id.trim())) removed = 1;
    } else if (address?.trim()) {
      const target = address.trim();
      for (const [k, v] of [...this.#scheduledSends.entries()]) {
        if (v.address === target) {
          this.#scheduledSends.delete(k);
          removed += 1;
        }
      }
    }
    if (removed > 0) {
      this.#notifyBackgroundWorkChanged();
      await this.#saveSchedule(
        "scheduled-sends.json",
        this.#scheduledSends.values(),
      );
    }
    return { deleted: removed > 0, removed_count: removed };
  }

  async tickScheduledSends(
    getStatus: (address: string) => Promise<string | null>,
    dispatch: (address: string, text: string) => Promise<boolean>,
    recheckIntervalMs = SCHEDULED_SEND_RECHECK_MS,
  ): Promise<readonly HerdrCoreScheduledSendItem[]> {
    await this.#ensureLoaded();
    if (this.#disposed || this.#scheduledSends.size === 0) return [];
    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    const dispatched: HerdrCoreScheduledSendItem[] = [];
    let dirty = false;

    for (const item of [...this.#scheduledSends.values()]) {
      if (this.#disposed) break;
      if (item.status === "sent") continue;
      const nextMs = Date.parse(item.next_check_at);
      if (Number.isFinite(nextMs) && nowMs < nextMs) continue;

      const state = await getStatus(item.address).catch(() => null);
      if (
        state === null ||
        this.#disposed ||
        this.#scheduledSends.get(item.id) !== item
      )
        continue;
      const norm = state.trim().toLowerCase();
      if (norm === "blocked" || norm === "working") {
        const nextStatus =
          norm === "blocked" ? "deferred_blocked" : "deferred_busy";
        this.#scheduledSends.set(item.id, {
          ...item,
          status: nextStatus,
          attempts: item.attempts + 1,
          last_checked_at: nowIso,
          next_check_at: new Date(nowMs + recheckIntervalMs).toISOString(),
        });
        dirty = true;
        continue;
      }
      if (norm === "idle" || norm === "done" || norm === "") {
        const ok = await dispatch(item.address, item.text).catch(() => false);
        if (this.#scheduledSends.get(item.id) !== item) continue;
        if (!ok) {
          this.#scheduledSends.set(item.id, {
            ...item,
            status: "deferred_busy",
            attempts: item.attempts + 1,
            last_checked_at: nowIso,
            next_check_at: new Date(nowMs + recheckIntervalMs).toISOString(),
          });
          dirty = true;
          continue;
        }
        const sentItem: HerdrCoreScheduledSendItem = {
          ...item,
          status: "sent",
          attempts: item.attempts + 1,
          last_checked_at: nowIso,
        };
        this.#scheduledSends.set(item.id, sentItem);
        dispatched.push(sentItem);
        dirty = true;
      }
    }
    if (dirty && !this.#disposed) {
      this.#notifyBackgroundWorkChanged();
      await this.#saveSchedule(
        "scheduled-sends.json",
        this.#scheduledSends.values(),
      ).catch(() => undefined);
    }
    return dispatched;
  }

  async scheduleResume(input: {
    readonly address: string;
    readonly resume_cmd?: string;
    readonly reset_at?: string;
    readonly window_kind?: string;
    readonly snooze_seconds?: number;
  }): Promise<{ readonly resume: HerdrCoreScheduledResumeItem }> {
    await this.#ensureLoaded();
    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    let resumeMs = nowMs + 600_000;
    let status: "scheduled" | "snoozed" = "scheduled";
    let snoozedUntil: string | undefined;

    if (input.snooze_seconds && input.snooze_seconds > 0) {
      resumeMs = nowMs + input.snooze_seconds * 1000;
      snoozedUntil = new Date(resumeMs).toISOString();
      status = "snoozed";
    } else if (input.reset_at?.trim()) {
      const parsed = Date.parse(input.reset_at.trim());
      if (Number.isFinite(parsed)) {
        resumeMs = parsed + RESUME_RESET_BUFFER_MS;
      }
    }
    const last = this.#lastResumeFiredAt.get(input.address.trim());
    const resume: HerdrCoreScheduledResumeItem = {
      ...(last ? { last_fired_at: new Date(last).toISOString() } : {}),
      address: input.address.trim(),
      resume_cmd: input.resume_cmd?.trim() || "continue",
      ...(input.window_kind ? { window_kind: input.window_kind.trim() } : {}),
      ...(input.reset_at ? { reset_at: input.reset_at.trim() } : {}),
      resume_at: new Date(resumeMs).toISOString(),
      ...(snoozedUntil ? { snoozed_until: snoozedUntil } : {}),
      status,
      created_at: nowIso,
    };
    this.#scheduledResumes.set(resume.address, resume);
    this.#notifyBackgroundWorkChanged();
    await this.#saveSchedule(
      "scheduled-resumes.json",
      this.#scheduledResumes.values(),
    );
    return { resume };
  }

  async deleteScheduledResume(
    address: string,
  ): Promise<{ readonly deleted: boolean }> {
    await this.#ensureLoaded();
    const deleted = this.#scheduledResumes.delete(address.trim());
    if (deleted) {
      this.#notifyBackgroundWorkChanged();
      await this.#saveSchedule(
        "scheduled-resumes.json",
        this.#scheduledResumes.values(),
      );
    }
    return { deleted };
  }

  async tickScheduledResumes(
    dispatch: (address: string, resumeCmd: string) => Promise<boolean>,
  ): Promise<readonly HerdrCoreScheduledResumeItem[]> {
    await this.#ensureLoaded();
    if (this.#disposed || this.#scheduledResumes.size === 0) return [];
    const nowMs = this.#now();
    const nowIso = new Date(nowMs).toISOString();
    const fired: HerdrCoreScheduledResumeItem[] = [];
    let dirty = false;

    for (const item of [...this.#scheduledResumes.values()]) {
      if (this.#disposed) break;
      if (
        item.status === "resumed" ||
        this.#scheduledResumes.get(item.address) !== item
      )
        continue;
      const targetMs = Date.parse(item.resume_at);
      if (!Number.isFinite(targetMs) || nowMs < targetMs) continue;
      const lastFired = this.#lastResumeFiredAt.get(item.address) ?? 0;
      if (lastFired > 0 && nowMs - lastFired < RESUME_ANTI_BOUNCE_MS) continue;

      const ok = await dispatch(item.address, item.resume_cmd).catch(
        () => false,
      );
      if (!ok) continue;
      this.#lastResumeFiredAt.set(item.address, nowMs);
      if (this.#scheduledResumes.get(item.address) !== item) continue;
      const updated: HerdrCoreScheduledResumeItem = {
        ...item,
        status: "resumed",
        last_fired_at: nowIso,
      };
      this.#scheduledResumes.set(item.address, updated);
      fired.push(updated);
      dirty = true;
    }
    if (dirty && !this.#disposed) {
      this.#notifyBackgroundWorkChanged();
      await this.#saveSchedule(
        "scheduled-resumes.json",
        this.#scheduledResumes.values(),
      ).catch(() => undefined);
    }
    return fired;
  }

  listModels(agent = "", cwd = "", fast = false): Record<string, unknown> {
    const key = `${agent.trim().toLowerCase()}|${cwd.trim()}`;
    const nowMs = this.#now();
    const cached = this.#modelCache.get(key);
    if (cached && nowMs - cached.fetchedAt <= MODEL_FRESH_TTL_MS) {
      return {
        ...(agent ? { agent: agent.trim().toLowerCase() } : {}),
        models: cached.models,
        cached: true,
        stale: false,
        fetched_at: new Date(cached.fetchedAt).toISOString(),
      };
    }
    const all = [
      {
        id: "claude-opus-4-6",
        display_name: "Claude Opus 4.6",
        agent: "claude",
        efforts: ["low", "medium", "high", "max"],
        default_effort: "high",
      },
      {
        id: "claude-sonnet-4-6",
        display_name: "Claude Sonnet 4.6",
        agent: "claude",
        efforts: ["low", "medium", "high"],
        default_effort: "medium",
        fast: true,
      },
      {
        id: "gpt-5.4",
        display_name: "GPT-5.4",
        agent: "codex",
        efforts: ["low", "medium", "high", "xhigh"],
        default_effort: "high",
      },
      {
        id: "gpt-5.4-mini",
        display_name: "GPT-5.4 Mini",
        agent: "codex",
        efforts: ["low", "medium", "high"],
        default_effort: "medium",
        fast: true,
      },
      {
        id: "pi-default",
        display_name: "Pi Default",
        agent: "pi",
        efforts: ["low", "medium", "high"],
        default_effort: "medium",
      },
      {
        id: "omp-default",
        display_name: "OMP Default",
        agent: "omp",
        efforts: ["low", "medium", "high"],
        default_effort: "medium",
      },
      {
        id: "gemini-3.1-pro",
        display_name: "Gemini 3.1 Pro",
        agent: "agy",
        efforts: ["low", "medium", "high"],
        default_effort: "high",
      },
    ];
    const agentNorm = agent.trim().toLowerCase();
    const models = agentNorm ? all.filter((m) => m.agent === agentNorm) : all;
    this.#modelCache.set(key, { fetchedAt: nowMs, models });
    return {
      ...(agentNorm ? { agent: agentNorm } : {}),
      models,
      cached: Boolean(cached && fast),
      stale: false,
      fetched_at: new Date(nowMs).toISOString(),
    };
  }

  async setPermissionMode(
    address: string,
    mode: "ask" | "auto" | "bypass",
  ): Promise<Record<string, unknown>> {
    await this.#ensureLoaded();
    const addr = address.trim();
    const updatedAt = new Date(this.#now()).toISOString();
    this.#permissionModes.set(addr, mode);
    const out: Record<
      string,
      {
        readonly address: string;
        readonly mode: string;
        readonly updated_at: string;
      }
    > = {};
    for (const [k, v] of this.#permissionModes.entries()) {
      out[k] = { address: k, mode: v, updated_at: updatedAt };
    }
    await writeFileAtomic0600(
      path.join(this.#stateDir, "permission-modes.json"),
      `${JSON.stringify(out, null, 2)}\n`,
    );
    return { address: addr, mode, updated_at: updatedAt };
  }

  buildRecap(input: {
    readonly address: string;
    readonly away_seconds: number;
    readonly force: boolean;
    readonly status_state?: string;
    readonly status_msg?: string;
  }): Record<string, unknown> {
    const nowIso = new Date(this.#now()).toISOString();
    if (!input.force && input.away_seconds < RECAP_MIN_AWAY_SECONDS) {
      return {
        address: input.address,
        eligible: false,
        summary: "",
        away_seconds: input.away_seconds,
        generated_at: nowIso,
      };
    }
    const cleanMsg = redactSensitiveText(input.status_msg ?? "").trim();
    let summary = "The session is idle and ready for your next instruction.";
    if (input.status_state === "blocked") {
      summary = cleanMsg
        ? `Waiting for your input: ${clipText(cleanMsg, 120)}.`
        : "The terminal is waiting for your confirmation.";
    } else if (input.status_state === "working") {
      summary = "The agent is still working in the background.";
    } else if (input.status_state === "error") {
      summary = cleanMsg
        ? `Stopped with error: ${clipText(cleanMsg, 120)}.`
        : "The last step reported an error.";
    }
    return {
      address: input.address,
      eligible: true,
      summary: redactSensitiveText(summary),
      away_seconds: input.away_seconds,
      generated_at: nowIso,
    };
  }

  async suggestReplies(input: {
    readonly address: string;
    readonly turn: number;
    readonly status_state?: string;
  }): Promise<Record<string, unknown>> {
    const key = `${input.address}#${input.turn}`;
    const existing = this.#inFlightReplies.get(key);
    if (existing) {
      const res = await existing;
      return { ...res, deduped: true };
    }
    const promise = (async (): Promise<Record<string, unknown>> => {
      const state = (input.status_state ?? "").toLowerCase();
      let replies: string[] = [];
      if (state === "blocked") {
        replies = [
          "Yes, go ahead",
          "Show the diff first",
          "Stop and explain the tradeoff",
        ];
      } else if (state === "error") {
        replies = [
          "Inspect the failing test output",
          "Revert the last edit and retry",
        ];
      } else if (state === "done" || state === "idle") {
        replies = ["Run the verification checks", "Summarize what changed"];
      }
      return {
        address: input.address,
        turn: input.turn,
        replies: replies.slice(0, 3).map(redactSensitiveText),
        generated_at: new Date(this.#now()).toISOString(),
      };
    })();
    this.#inFlightReplies.set(key, promise);
    try {
      return await promise;
    } finally {
      this.#inFlightReplies.delete(key);
    }
  }

  #withCheckpointLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = this.#shadowDirForRepo(repoRoot);
    const prev = this.#checkpointQueues.get(key) ?? Promise.resolve();
    const result = prev.then(fn);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#checkpointQueues.set(key, tail);
    void tail.finally(() => {
      if (this.#checkpointQueues.get(key) === tail) {
        this.#checkpointQueues.delete(key);
      }
    });
    return result;
  }

  async createCheckpoint(
    repoRoot: string,
    address: string,
    messageId: string,
    label = "",
    isUndoBefore = false,
  ): Promise<HerdrCoreCheckpointPoint> {
    const absRepo = path.resolve(repoRoot);
    return this.#withCheckpointLock(absRepo, () =>
      this.#createCheckpointLocked(
        absRepo,
        address,
        messageId,
        label,
        isUndoBefore,
      ),
    );
  }

  async #createCheckpointLocked(
    absRepo: string,
    address: string,
    messageId: string,
    label = "",
    isUndoBefore = false,
    probeSession: GitHardeningSession = createGitHardeningSession(),
  ): Promise<HerdrCoreCheckpointPoint> {
    const { shadowDir } = await this.#ensureShadowRepo(absRepo, probeSession);
    const { treeOid, capturedCount, skippedLarge, skippedUntracked } =
      await this.#snapshotTreeIntoShadow(shadowDir, absRepo, probeSession);
    const msg = label.trim() || `checkpoint ${messageId}`;
    const commitOid = (
      await runShadowGitAsync(
        shadowDir,
        absRepo,
        ["commit-tree", treeOid, "-m", msg],
        probeSession,
      )
    ).trim();

    const nowMs = this.#now();
    const id = `cp-${createHash("sha256")
      .update(`${address}|${messageId}|${commitOid}|${nowMs}`)
      .digest("hex")
      .slice(0, 16)}`;

    const point: HerdrCoreCheckpointPoint = {
      id,
      address: address.trim(),
      message_id: messageId.trim(),
      label: msg,
      commit_oid: commitOid,
      tree_oid: treeOid,
      repo_root: absRepo,
      created_at: new Date(nowMs).toISOString(),
      ...(skippedLarge > 0 ? { skipped_large_files: skippedLarge } : {}),
      ...(skippedUntracked ? { skipped_untracked: true } : {}),
      captured_file_count: capturedCount,
      ...(isUndoBefore ? { is_undo_before_rewind: true } : {}),
    };

    const existing =
      (await readJsonFile<HerdrCoreCheckpointPoint[]>(
        path.join(shadowDir, "points.json"),
      )) ?? [];
    const next = [...existing, point].slice(-MAX_CHECKPOINTS_PER_REPO);
    await writeFileAtomic0600(
      path.join(shadowDir, "points.json"),
      `${JSON.stringify(next, null, 2)}\n`,
    );
    return point;
  }

  async listRewindPoints(
    repoRoot: string,
    address: string,
  ): Promise<{
    readonly address: string;
    readonly points: readonly HerdrCoreCheckpointPoint[];
  }> {
    const absRepo = path.resolve(repoRoot);
    return this.#withCheckpointLock(absRepo, () =>
      this.#listRewindPointsLocked(absRepo, address),
    );
  }

  async #listRewindPointsLocked(
    absRepo: string,
    address: string,
  ): Promise<{
    readonly address: string;
    readonly points: readonly HerdrCoreCheckpointPoint[];
  }> {
    const shadowDir = this.#shadowDirForRepo(absRepo);
    const points =
      (await readJsonFile<HerdrCoreCheckpointPoint[]>(
        path.join(shadowDir, "points.json"),
      )) ?? [];
    return {
      address,
      points: points.filter((p) => !address || p.address === address),
    };
  }

  async previewRewind(
    repoRoot: string,
    address: string,
    messageId: string,
  ): Promise<HerdrCoreRewindPreview | null> {
    const absRepo = path.resolve(repoRoot);
    return this.#withCheckpointLock(absRepo, async () => {
      const { points } = await this.#listRewindPointsLocked(absRepo, address);
      const target = [...points]
        .reverse()
        .find((p) => p.message_id === messageId || p.id === messageId);
      if (!target) return null;
      const probeSession = createGitHardeningSession();
      const { shadowDir } = await this.#ensureShadowRepo(absRepo, probeSession);
      const { treeOid: currentTree } = await this.#snapshotTreeIntoShadow(
        shadowDir,
        absRepo,
        probeSession,
      );
      const diffOut = await runShadowGitAsync(
        shadowDir,
        absRepo,
        ["diff-tree", "-r", "--numstat", "-z", currentTree, target.tree_oid],
        probeSession,
      );
      return parseNumstatDiff(diffOut, target.id, target.message_id);
    });
  }

  async executeRewind(input: {
    readonly repo_root: string;
    readonly address: string;
    readonly message_id: string;
    readonly mode: "both" | "conversation" | "code";
  }): Promise<Record<string, unknown> | null> {
    if (input.mode === "conversation") {
      return {
        address: input.address,
        message_id: input.message_id,
        mode: input.mode,
        affected_files: 0,
        lines_added: 0,
        lines_removed: 0,
        conversation_cut: true,
        code_restored: false,
        rewound_at: new Date(this.#now()).toISOString(),
      };
    }

    const absRepo = path.resolve(input.repo_root);
    return this.#withCheckpointLock(absRepo, async () => {
      const nowIso = new Date(this.#now()).toISOString();
      const { points } = await this.#listRewindPointsLocked(
        absRepo,
        input.address,
      );
      const target = [...points]
        .reverse()
        .find(
          (p) => p.message_id === input.message_id || p.id === input.message_id,
        );
      if (!target) return null;

      const probeSession = createGitHardeningSession();
      // Mandatory undo safety: create a REAL "before" checkpoint prior to ANY working tree edit.
      // If this fails, throw immediately so the working tree stays 100% untouched.
      const undoPoint = await this.#createCheckpointLocked(
        absRepo,
        input.address,
        `before-${input.message_id}`,
        "before-rewind",
        true,
        probeSession,
      );

      const { shadowDir } = await this.#ensureShadowRepo(absRepo, probeSession);
      const runShadow = (args: readonly string[]): Promise<string> =>
        runShadowGitAsync(shadowDir, absRepo, args, probeSession);
      const diffOut = await runShadow([
        "diff-tree",
        "-r",
        "--numstat",
        "-z",
        undoPoint.tree_oid,
        target.tree_oid,
      ]);
      const diff = parseNumstatDiff(diffOut, target.id, target.message_id);

      // Safely remove files present in undoPoint that did not exist in target.tree_oid,
      // strictly validating containment inside absRepo (no .., no .git, no symlink escape).
      const delOut = await runShadow([
        "diff-tree",
        "-r",
        "--name-only",
        "-z",
        "--diff-filter=D",
        undoPoint.tree_oid,
        target.tree_oid,
      ]);
      for (const rel of delOut.split("\0")) {
        if (!rel) continue;
        const safeFull = await resolveContainedRepoPath(absRepo, rel);
        if (safeFull) {
          await rm(safeFull, { force: true });
        }
      }

      // Validate all target tree paths before restoring via shadow index ONLY (zero writes to main .git/index!).
      const targetList = await runShadow([
        "ls-tree",
        "-r",
        "--name-only",
        "-z",
        target.tree_oid,
      ]);
      for (const rel of targetList.split("\0")) {
        if (!rel) continue;
        const okPath = await resolveContainedRepoPath(absRepo, rel);
        if (!okPath) {
          throw new Error(
            `Refusing to restore path outside repository root: ${rel}`,
          );
        }
      }

      await runShadow(["read-tree", target.tree_oid]);
      await runShadow(["checkout-index", "-a", "-f"]);

      return {
        address: input.address,
        message_id: input.message_id,
        mode: input.mode,
        undo_checkpoint_id: undoPoint.id,
        affected_files: diff.affected_files,
        lines_added: diff.lines_added,
        lines_removed: diff.lines_removed,
        conversation_cut: input.mode === "both",
        code_restored: true,
        rewound_at: nowIso,
      };
    });
  }

  async #ensureShadowRepo(
    absRepo: string,
    probeSession?: GitHardeningSession,
  ): Promise<{ readonly shadowDir: string; readonly mainObjectsDir: string }> {
    const { commonDir } = await resolveGitDirsAsync(absRepo);
    const mainObjectsDir = await realpath(path.join(commonDir, "objects"));
    const objStat = await stat(mainObjectsDir);
    if (!objStat.isDirectory()) {
      throw new Error("Directory is not a git repository");
    }
    const shadowDir = this.#shadowDirForRepo(absRepo);
    const headPath = path.join(shadowDir, "HEAD");
    const hasHead = await stat(headPath)
      .then(() => true)
      .catch(() => false);
    if (!hasHead) {
      await mkdir(shadowDir, { recursive: true, mode: 0o700 });
      const env = buildReadOnlyGitEnv();
      const prefix = await resolveSafeGitArgsForRepo(
        shadowDir,
        env,
        probeSession,
      );
      await execFileAsync("git", [...prefix, "init", "--bare", shadowDir], {
        cwd: shadowDir,
        env,
        windowsHide: true,
      });
    }
    const altPath = path.join(shadowDir, "objects", "info", "alternates");
    const wantAlt = `${mainObjectsDir}\n`;
    const curAlt = await readFile(altPath, "utf8").catch(() => "");
    if (curAlt !== wantAlt) {
      await writeFileAtomic0600(altPath, wantAlt);
    }
    return { shadowDir, mainObjectsDir };
  }

  async #snapshotTreeIntoShadow(
    shadowDir: string,
    absRepo: string,
    probeSession?: GitHardeningSession,
  ): Promise<{
    readonly treeOid: string;
    readonly capturedCount: number;
    readonly skippedLarge: number;
    readonly skippedUntracked: boolean;
  }> {
    const shadowIndex = path.join(shadowDir, "shadow.index");
    await rm(shadowIndex, { force: true }).catch(() => undefined);

    const trackedSet = await readTrackedFilesAsync(absRepo, probeSession);
    const collected: {
      readonly relSlash: string;
      readonly tracked: boolean;
    }[] = [];
    let untrackedCount = 0;
    let skippedLarge = 0;
    let skippedUntracked = false;

    const walk = async (dirPath: string, relPrefix: string): Promise<void> => {
      const entries = await readdir(dirPath, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        if (entry.isSymbolicLink()) continue;
        const relSlash = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          await walk(full, relSlash);
          continue;
        }
        const tracked = trackedSet.has(relSlash);
        if (!tracked) {
          untrackedCount += 1;
          if (untrackedCount > MAX_CHECKPOINT_UNTRACKED_FILES) {
            skippedUntracked = true;
            continue;
          }
        }
        const linfo = await lstat(full).catch(() => null);
        if (!linfo || !linfo.isFile() || linfo.isSymbolicLink()) continue;
        if (linfo.size > MAX_CHECKPOINT_FILE_BYTES) {
          skippedLarge += 1;
          continue;
        }
        collected.push({ relSlash, tracked });
      }
    };
    await walk(absRepo, "");

    const paths = collected
      .filter((c) => !skippedUntracked || c.tracked)
      .map((c) => c.relSlash)
      .sort();

    const batchSize = 200;
    for (let i = 0; i < paths.length; i += batchSize) {
      const batch = paths.slice(i, i + batchSize);
      await runShadowGitAsync(
        shadowDir,
        absRepo,
        ["add", "-f", "--", ...batch],
        probeSession,
      );
    }
    const treeOid = (
      await runShadowGitAsync(shadowDir, absRepo, ["write-tree"], probeSession)
    ).trim();
    return {
      treeOid,
      capturedCount: paths.length,
      skippedLarge,
      skippedUntracked,
    };
  }

  async checkLanded(
    repoRoot: string,
    branch?: string,
    base?: string,
  ): Promise<HerdrCoreLandedResult> {
    await this.#ensureLoaded();
    const absRepo = path.resolve(repoRoot);
    const { gitDir, commonDir } = await resolveGitDirsAsync(absRepo);
    const branchName = branch?.trim() || (await readHeadBranchAsync(gitDir));
    const baseName =
      base?.trim() || (await detectBaseRefAsync(gitDir, commonDir));
    const branchOid = await resolveRefAsync(gitDir, commonDir, branchName);
    const baseOid = await resolveRefAsync(gitDir, commonDir, baseName);
    const key = `${absRepo}|${baseOid}|${branchOid}`;
    const cached = this.#landedCache.get(key);
    if (cached) {
      return { ...cached, branch: branchName, base: baseName, cached: true };
    }
    const checkedAt = new Date(this.#now()).toISOString();
    let status: HerdrCoreLandedResult["status"];
    let landed = false;
    let conflictFiles: string[] | undefined;

    const probeSession = createGitHardeningSession();
    if (
      branchOid === baseOid ||
      (await isGitAncestorAsync(absRepo, branchOid, baseOid, probeSession))
    ) {
      status = "merged";
      landed = true;
    } else {
      const mergeBase = await gitReadOnlyOutput(
        absRepo,
        ["merge-base", baseOid, branchOid],
        probeSession,
      );
      if (mergeBase) {
        const evaluated = await evaluateSquashZeroWriteAsync(
          absRepo,
          mergeBase,
          baseOid,
          branchOid,
          probeSession,
        );
        status = evaluated.status;
        landed = status === "squashed" || status === "merged";
        conflictFiles = evaluated.conflictFiles;
      } else {
        status = "unknown";
      }
    }

    const result: HerdrCoreLandedResult = {
      repo_root: absRepo,
      branch: branchName,
      base: baseName,
      branch_oid: branchOid,
      base_oid: baseOid,
      landed,
      status,
      ...(conflictFiles && conflictFiles.length > 0
        ? { conflict_files: conflictFiles }
        : {}),
      cached: false,
      checked_at: checkedAt,
    };
    this.#landedCache.set(key, result);
    while (this.#landedCache.size > MAX_LANDED_CACHE_ENTRIES) {
      const oldest = this.#landedCache.keys().next().value;
      if (!oldest) break;
      this.#landedCache.delete(oldest);
    }
    if (!this.#disposed) {
      const serialized = [...this.#landedCache.entries()].map(([k, r]) => ({
        key: k,
        result: r,
      }));
      await writeFileAtomic0600(
        path.join(this.#stateDir, "landed-commits.json"),
        `${JSON.stringify(serialized, null, 2)}\n`,
      ).catch(() => undefined);
    }
    return result;
  }

  #shadowDirForRepo(repoRoot: string): string {
    const abs = path.resolve(repoRoot);
    const hash = createHash("sha256").update(abs).digest("hex").slice(0, 32);
    return path.join(this.#stateDir, "checkpoints", hash);
  }
}

function stripInternalArchive(
  rec: InternalArchiveRecord,
): HerdrCoreArchiveEntry {
  const { source_path: _ignored, ...publicFields } = rec;
  return publicFields;
}

// Read backwards on one open file. A window boundary is not a JSONL
// boundary. Carry undecoded bytes so a split UTF-8 sequence stays intact.
async function* reverseArchiveLines(fh: FileHandle, end: number) {
  const chunkBytes = 1024 * 1024;
  const maxLineBytes = 16 * chunkBytes;
  let parts: Buffer[] = [];
  let length = 0;
  let cursor = end;
  while (cursor > 0) {
    const size = Math.min(chunkBytes, cursor);
    cursor -= size;
    const buf = Buffer.alloc(size);
    const { bytesRead } = await fh.read(buf, 0, size, cursor);
    if (bytesRead !== size) throw new Error("Archive changed during read");
    let right = size;
    while (right > 0) {
      const newline = buf.lastIndexOf(10, right - 1);
      const left = newline + 1;
      length += right - left;
      if (length <= maxLineBytes && right > left)
        parts.push(buf.subarray(left, right));
      if (newline < 0 && cursor > 0) break;
      if (length > 0 && length <= maxLineBytes) {
        const bytes =
          parts.length === 1
            ? parts[0]!
            : Buffer.concat(parts.reverse(), length);
        yield { offset: cursor + left, line: bytes.toString("utf8").trim() };
      }
      parts = [];
      length = 0;
      right = newline;
    }
  }
}

async function withRegularFile<T>(
  fullPath: string,
  read: (fh: FileHandle, size: number) => Promise<T>,
): Promise<T | null> {
  try {
    const linfo = await lstat(fullPath);
    if (!linfo.isFile() || linfo.isSymbolicLink()) return null;
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    const fh = await open(fullPath, flags);
    try {
      const finfo = await fh.stat();
      if (
        !finfo.isFile() ||
        finfo.ino !== linfo.ino ||
        finfo.dev !== linfo.dev
      ) {
        return null;
      }
      return await read(fh, finfo.size);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

function extractPastSessionMetadata(
  agent: "claude" | "codex" | "pi" | "agy",
  relPath: string,
  headBuf: Buffer,
): {
  readonly cwd: string;
  readonly sessionId: string;
  readonly preview: string;
} {
  const base = path.basename(relPath).replace(/\.jsonl$/u, "");
  let sessionId = "";
  if (agent === "agy") {
    const first = relPath.split(/[\\/]/u)[0] ?? "";
    if (isValidSafeSessionId(first)) sessionId = first;
  } else if (isValidSafeSessionId(base)) {
    sessionId = base;
  }

  let cwd = "";
  let preview = "";
  const lines = headBuf.toString("utf8").split("\n").slice(0, 30);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (!cwd) {
        if (typeof obj.cwd === "string" && obj.cwd.trim()) {
          cwd = obj.cwd.trim();
        } else if (
          obj.payload &&
          typeof obj.payload === "object" &&
          typeof (obj.payload as Record<string, unknown>).cwd === "string"
        ) {
          cwd = ((obj.payload as Record<string, unknown>).cwd as string).trim();
        }
      }
      const rawSid =
        typeof obj.sessionId === "string"
          ? obj.sessionId.trim()
          : typeof obj.session_id === "string"
            ? obj.session_id.trim()
            : "";
      if (rawSid) {
        sessionId = isValidSafeSessionId(rawSid) ? rawSid : "";
      }
      if (!preview) {
        preview = extractPastLineText(obj);
      }
      if (cwd && preview) break;
    } catch {
      // Ignore malformed line.
    }
  }
  return { cwd, sessionId, preview };
}

function extractPastLineText(obj: Record<string, unknown>): string {
  for (const key of ["text", "prompt", "content"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim();
  }
  const msg = obj.message as Record<string, unknown> | undefined;
  if (msg && typeof msg === "object") {
    if (typeof msg.content === "string" && msg.content.trim()) {
      return msg.content.trim();
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          part &&
          typeof part === "object" &&
          typeof (part as Record<string, unknown>).text === "string"
        ) {
          const t = ((part as Record<string, unknown>).text as string).trim();
          if (t) return t;
        }
      }
    }
  }
  if (
    obj.payload &&
    typeof obj.payload === "object" &&
    typeof (obj.payload as Record<string, unknown>).message === "string"
  ) {
    return ((obj.payload as Record<string, unknown>).message as string).trim();
  }
  return "";
}

async function resolveContainedRepoPath(
  absRepo: string,
  relSlash: string,
): Promise<string | null> {
  const normalized = path.posix.normalize(relSlash);
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    normalized === ".git" ||
    normalized.startsWith(".git/")
  ) {
    return null;
  }
  const parts = normalized.split("/");
  let acc = absRepo;
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part === ".git") return null;
    acc = path.join(acc, part);
    const info = await lstat(acc).catch(() => null);
    if (info?.isSymbolicLink()) return null;
  }
  const finalRel = path.relative(absRepo, acc);
  if (!finalRel || finalRel.startsWith("..") || path.isAbsolute(finalRel)) {
    return null;
  }
  return acc;
}

function parseNumstatDiff(
  raw: string,
  checkpointId: string,
  messageId: string,
): HerdrCoreRewindPreview {
  const files: string[] = [];
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of raw.split("\0")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = Number.parseInt(parts[0]!, 10);
    const del = Number.parseInt(parts[1]!, 10);
    if (Number.isFinite(add)) linesAdded += add;
    if (Number.isFinite(del)) linesRemoved += del;
    files.push(parts.slice(2).join("\t"));
  }
  return {
    checkpoint_id: checkpointId,
    message_id: messageId,
    affected_files: files.length,
    lines_added: linesAdded,
    lines_removed: linesRemoved,
    files,
  };
}

export function safeGitConfigArgs(): readonly string[] {
  return hardenedGitPrefixArgs(process.platform);
}

async function resolveSafeGitArgsForRepo(
  cwd: string,
  env: NodeJS.ProcessEnv,
  probeSession?: GitHardeningSession,
): Promise<readonly string[]> {
  const resolved = await resolveHardenedGitPrefixArgs(cwd, {
    exactEnv: env,
    probeSession,
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  if (resolved.gitUnavailable) throw new Error("spawn git ENOENT");
  return resolved.args;
}

export function buildReadOnlyGitEnv(): NodeJS.ProcessEnv {
  return {
    ...hardenedGitEnv(),
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

export function buildShadowGitEnv(
  shadowDir: string,
  absRepo: string,
): NodeJS.ProcessEnv {
  return {
    ...hardenedGitEnv(),
    GIT_DIR: shadowDir,
    GIT_WORK_TREE: absRepo,
    GIT_INDEX_FILE: path.join(shadowDir, "shadow.index"),
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_AUTHOR_NAME: "Linger Shadow Checkpoint",
    GIT_AUTHOR_EMAIL: "shadow@linger.local",
    GIT_COMMITTER_NAME: "Linger Shadow Checkpoint",
    GIT_COMMITTER_EMAIL: "shadow@linger.local",
  };
}

async function runShadowGitAsync(
  shadowDir: string,
  absRepo: string,
  args: readonly string[],
  probeSession?: GitHardeningSession,
): Promise<string> {
  const env = buildShadowGitEnv(shadowDir, absRepo);
  const prefix = await resolveSafeGitArgsForRepo(absRepo, env, probeSession);
  const { stdout } = await execFileAsync("git", [...prefix, ...args], {
    cwd: absRepo,
    env,
    maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
    windowsHide: true,
  });
  return stdout;
}

async function readTrackedFilesAsync(
  absRepo: string,
  probeSession?: GitHardeningSession,
): Promise<Set<string>> {
  try {
    const env = buildReadOnlyGitEnv();
    const prefix = await resolveSafeGitArgsForRepo(absRepo, env, probeSession);
    const { stdout } = await execFileAsync(
      "git",
      [...prefix, "ls-files", "-z"],
      {
        cwd: absRepo,
        env,
        maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
        windowsHide: true,
      },
    );
    return new Set(stdout.split("\0").filter(Boolean));
  } catch {
    return new Set();
  }
}

function isPathWithinDir(realBaseDir: string, candidatePath: string): boolean {
  const rel = path.relative(realBaseDir, candidatePath);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isValidGitRefName(ref: string): boolean {
  if (!ref || ref.length > 1024) return false;
  if (
    ref === "@" ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.includes("//") ||
    ref.includes("..") ||
    ref.includes("@{")
  ) {
    return false;
  }
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
    const ch = ref[i]!;
    if (
      ch === "~" ||
      ch === "^" ||
      ch === ":" ||
      ch === "?" ||
      ch === "*" ||
      ch === "[" ||
      ch === "\\"
    ) {
      return false;
    }
  }
  for (const seg of ref.split("/")) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) {
      return false;
    }
  }
  return true;
}

async function readBoundedRegularFileUtf8(
  fullPath: string,
  maxBytes: number,
): Promise<string | null> {
  const linfo = await lstat(fullPath).catch(() => null);
  if (!linfo) return null;
  if (linfo.isSymbolicLink()) {
    throw new Error("Unexpected symlink while reading git ref file");
  }
  if (!linfo.isFile()) return null;
  if (linfo.size > maxBytes) {
    throw new Error("Git ref file exceeds maximum allowed size");
  }
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
  const fh = await open(fullPath, flags);
  try {
    const finfo = await fh.stat();
    if (!finfo.isFile() || finfo.ino !== linfo.ino || finfo.dev !== linfo.dev) {
      throw new Error("Git ref file changed during read");
    }
    if (finfo.size > maxBytes) {
      throw new Error("Git ref file exceeds maximum allowed size");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(maxBytes + 1, 64 * 1024);
    for (;;) {
      const remaining = maxBytes + 1 - total;
      const buf = Buffer.alloc(Math.min(chunkSize, remaining));
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error("Git ref file exceeds maximum allowed size");
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await fh.close();
  }
}

async function readContainedRefFile(
  realBaseDir: string,
  relRefPath: string,
  maxBytes: number = MAX_GIT_REF_FILE_BYTES,
): Promise<string | null> {
  const fullPath = path.resolve(realBaseDir, ...relRefPath.split("/"));
  if (!isPathWithinDir(realBaseDir, fullPath)) {
    throw new Error("Git ref path escapes repository git directory");
  }
  let realTarget: string;
  try {
    realTarget = await realpath(fullPath);
  } catch {
    return null;
  }
  if (!isPathWithinDir(realBaseDir, realTarget)) {
    throw new Error("Git ref symlink escapes repository git directory");
  }
  return readBoundedRegularFileUtf8(realTarget, maxBytes);
}

async function isResolvedDirectory(
  realBaseDir: string,
  relName: string,
): Promise<boolean> {
  const fullPath = path.resolve(realBaseDir, relName);
  if (!isPathWithinDir(realBaseDir, fullPath)) return false;
  const realTarget = await realpath(fullPath).catch(() => null);
  if (!realTarget) return false;
  const targetInfo = await stat(realTarget).catch(() => null);
  return Boolean(targetInfo?.isDirectory());
}

async function hasContainedRegularFile(
  realBaseDir: string,
  relName: string,
  maxBytes: number,
): Promise<boolean> {
  const fullPath = path.resolve(realBaseDir, relName);
  if (!isPathWithinDir(realBaseDir, fullPath)) return false;
  const realTarget = await realpath(fullPath).catch(() => null);
  if (!realTarget || !isPathWithinDir(realBaseDir, realTarget)) return false;
  const linfo = await lstat(realTarget).catch(() => null);
  return Boolean(
    linfo &&
    !linfo.isSymbolicLink() &&
    linfo.isFile() &&
    linfo.size <= maxBytes,
  );
}

async function isPlausibleCommonGitDir(realDir: string): Promise<boolean> {
  const dirInfo = await stat(realDir).catch(() => null);
  if (!dirInfo?.isDirectory()) return false;
  if (!(await isResolvedDirectory(realDir, "objects"))) return false;
  if (await hasContainedRegularFile(realDir, "HEAD", MAX_GIT_REF_FILE_BYTES)) {
    return true;
  }
  return hasContainedRegularFile(
    realDir,
    "packed-refs",
    MAX_GIT_PACKED_REFS_BYTES,
  );
}

async function resolveGitDirsAsync(
  repoRoot: string,
): Promise<{ readonly gitDir: string; readonly commonDir: string }> {
  const dotGit = path.join(repoRoot, ".git");
  const info = await lstat(dotGit);
  let gitDir = dotGit;
  if (info.isFile()) {
    const rawFile = await readBoundedRegularFileUtf8(
      dotGit,
      MAX_GIT_REF_FILE_BYTES,
    );
    const raw = rawFile?.trim() ?? "";
    if (!raw.startsWith("gitdir:")) throw new Error("Not a git repository");
    const target = raw.slice("gitdir:".length).trim();
    if (!target) throw new Error("Not a git repository");
    gitDir = path.isAbsolute(target) ? target : path.resolve(repoRoot, target);
  }
  const realGitDir = await realpath(gitDir);
  const gitDirInfo = await stat(realGitDir).catch(() => null);
  if (
    !gitDirInfo?.isDirectory() ||
    !(await hasContainedRegularFile(realGitDir, "HEAD", MAX_GIT_REF_FILE_BYTES))
  ) {
    throw new Error("Not a valid git directory");
  }
  let realCommonDir = realGitDir;
  const rawCommon = await readContainedRefFile(realGitDir, "commondir");
  if (rawCommon?.trim()) {
    const commonTarget = rawCommon.trim();
    const resolvedCommon = path.isAbsolute(commonTarget)
      ? commonTarget
      : path.resolve(realGitDir, commonTarget);
    realCommonDir = await realpath(resolvedCommon);
  }
  if (!(await isPlausibleCommonGitDir(realCommonDir))) {
    throw new Error("Not a valid git common directory");
  }
  return { gitDir: realGitDir, commonDir: realCommonDir };
}

async function readHeadBranchAsync(gitDir: string): Promise<string> {
  const realGitDir = await realpath(gitDir);
  const rawHead = await readContainedRefFile(realGitDir, "HEAD");
  if (rawHead === null) throw new Error("Git HEAD not found");
  const head = rawHead.trim();
  if (head.startsWith("ref:")) {
    const target = head.slice("ref:".length).trim();
    if (!isValidGitRefName(target)) {
      throw new Error("Invalid symbolic HEAD ref");
    }
    return target.replace(/^refs\/heads\//u, "");
  }
  return head;
}

async function detectBaseRefAsync(
  gitDir: string,
  commonDir: string,
): Promise<string> {
  for (const cand of ["main", "master"]) {
    try {
      await resolveRefAsync(gitDir, commonDir, cand);
      return cand;
    } catch {
      // Try next.
    }
  }
  return "main";
}

function isHexOid(s: string): boolean {
  return /^[0-9a-f]{40,64}$/iu.test(s);
}

async function resolveRefAsync(
  gitDir: string,
  commonDir: string,
  ref: string,
  depth = 0,
  visited: Set<string> = new Set(),
): Promise<string> {
  if (depth > MAX_SYMREF_DEPTH) {
    throw new Error("Symbolic ref resolution exceeded maximum depth");
  }
  const trimmed = ref.trim();
  if (isHexOid(trimmed)) return trimmed.toLowerCase();
  if (!isValidGitRefName(trimmed)) {
    throw new Error("Invalid git ref name");
  }
  if (visited.has(trimmed)) {
    throw new Error("Cyclic symbolic ref detected");
  }
  visited.add(trimmed);

  const realGitDir = await realpath(gitDir);
  const realCommonDir =
    commonDir === gitDir ? realGitDir : await realpath(commonDir);
  const dirs =
    realCommonDir === realGitDir ? [realGitDir] : [realGitDir, realCommonDir];

  const candidates = ROOT_GIT_PSEUDOREFS.has(trimmed)
    ? [trimmed]
    : trimmed.startsWith("refs/")
      ? [trimmed]
      : [
          `refs/heads/${trimmed}`,
          `refs/remotes/${trimmed}`,
          `refs/tags/${trimmed}`,
        ];

  for (const cand of candidates) {
    for (const dir of dirs) {
      const raw = await readContainedRefFile(dir, cand);
      if (raw === null) continue;
      const val = raw.trim();
      if (!val) continue;
      if (val.startsWith("ref:")) {
        visited.add(cand);
        const target = val.slice("ref:".length).trim();
        if (!isValidGitRefName(target)) {
          throw new Error("Invalid symbolic ref target");
        }
        if (visited.has(target)) {
          throw new Error("Cyclic symbolic ref detected");
        }
        return resolveRefAsync(
          realGitDir,
          realCommonDir,
          target,
          depth + 1,
          visited,
        );
      }
      if (isHexOid(val)) return val.toLowerCase();
    }
  }
  const packed =
    (await readContainedRefFile(
      realCommonDir,
      "packed-refs",
      MAX_GIT_PACKED_REFS_BYTES,
    )) ?? "";
  for (const line of packed.split("\n")) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#") || clean.startsWith("^")) continue;
    const [oid, refName] = clean.split(/\s+/u);
    if (oid && refName && candidates.includes(refName) && isHexOid(oid)) {
      return oid.toLowerCase();
    }
  }
  throw new Error(`Ref not found: ${trimmed}`);
}

function parseDiffTreeNameStatusZ(
  raw: Buffer,
):
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false } {
  if (raw.length === 0) return { ok: true, paths: [] };
  const tokens: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 0) {
      tokens.push(raw.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < raw.length) {
    tokens.push(raw.subarray(start));
  }
  const decodeStrict = (buf: Buffer): string | null => {
    try {
      return STRICT_UTF8_DECODER.decode(buf);
    } catch {
      return null;
    }
  };
  const paths: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const statusBuf = tokens[i]!;
    i += 1;
    if (statusBuf.length === 0) continue;
    const status = decodeStrict(statusBuf);
    if (status === null) return { ok: false };
    const firstBuf = tokens[i];
    i += 1;
    if (!firstBuf || firstBuf.length === 0) break;
    const firstPath = decodeStrict(firstBuf);
    if (firstPath === null) return { ok: false };
    if (status.startsWith("R") || status.startsWith("C")) {
      const secondBuf = tokens[i];
      i += 1;
      if (status.startsWith("R")) paths.push(firstPath);
      if (secondBuf && secondBuf.length > 0) {
        const secondPath = decodeStrict(secondBuf);
        if (secondPath === null) return { ok: false };
        paths.push(secondPath);
      }
    } else {
      paths.push(firstPath);
    }
  }
  return { ok: true, paths };
}

async function gitReadOnlyOutput(
  cwd: string,
  args: readonly string[],
  probeSession?: GitHardeningSession,
): Promise<string> {
  try {
    const env = buildReadOnlyGitEnv();
    const prefix = await resolveSafeGitArgsForRepo(cwd, env, probeSession);
    const { stdout } = await execFileAsync("git", [...prefix, ...args], {
      cwd,
      env,
      maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

async function isGitAncestorAsync(
  cwd: string,
  ancestor: string,
  descendant: string,
  probeSession?: GitHardeningSession,
): Promise<boolean> {
  try {
    const env = buildReadOnlyGitEnv();
    const prefix = await resolveSafeGitArgsForRepo(cwd, env, probeSession);
    await execFileAsync(
      "git",
      [...prefix, "merge-base", "--is-ancestor", ancestor, descendant],
      { cwd, env, windowsHide: true },
    );
    return true;
  } catch {
    return false;
  }
}

async function evaluateSquashZeroWriteAsync(
  repoRoot: string,
  mergeBase: string,
  baseOid: string,
  branchOid: string,
  probeSession?: GitHardeningSession,
): Promise<{
  readonly status: HerdrCoreLandedResult["status"];
  readonly conflictFiles?: string[];
}> {
  let diffOut: Buffer;
  let safePrefix: readonly string[];
  const readOnlyEnv = buildReadOnlyGitEnv();
  try {
    safePrefix = await resolveSafeGitArgsForRepo(
      repoRoot,
      readOnlyEnv,
      probeSession,
    );
    const { stdout } = await execFileAsync(
      "git",
      [
        ...safePrefix,
        "diff-tree",
        "--no-ext-diff",
        "--no-textconv",
        "--no-commit-id",
        "-r",
        "--name-status",
        "-z",
        mergeBase,
        branchOid,
      ],
      {
        cwd: repoRoot,
        env: readOnlyEnv,
        encoding: "buffer",
        maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
        windowsHide: true,
      },
    );
    diffOut = stdout;
  } catch {
    return { status: "unknown" };
  }
  const parsedDiff = parseDiffTreeNameStatusZ(diffOut);
  if (!parsedDiff.ok) {
    return { status: "unknown" };
  }
  const filePaths = parsedDiff.paths;
  if (filePaths.length === 0) return { status: "squashed" };
  if (filePaths.length > MAX_LANDED_DIFF_PATHS) {
    return { status: "unknown" };
  }

  let allLanded = true;
  let hasUnresolved = false;
  const conflicts: string[] = [];
  const readBlobOid = (spec: string): Promise<string> =>
    gitReadOnlyOutput(
      repoRoot,
      ["rev-parse", "--verify", "--quiet", spec],
      probeSession,
    );
  for (const filePath of filePaths) {
    if (!filePath) continue;
    const ancBlob = await readBlobOid(`${mergeBase}:${filePath}`);
    const branchBlob = await readBlobOid(`${branchOid}:${filePath}`);
    const baseBlob = await readBlobOid(`${baseOid}:${filePath}`);
    if (!ancBlob && !branchBlob && !baseBlob) {
      allLanded = false;
      hasUnresolved = true;
      continue;
    }
    if (!branchBlob) {
      if (baseBlob) {
        allLanded = false;
        if (baseBlob !== ancBlob) conflicts.push(filePath);
      }
      continue;
    }
    if (branchBlob === baseBlob) continue;
    if (!baseBlob) {
      allLanded = false;
      continue;
    }
    if (!ancBlob) {
      allLanded = false;
      conflicts.push(filePath);
      continue;
    }
    try {
      const { stdout: merged } = await execFileAsync(
        "git",
        [
          ...safePrefix,
          "merge-file",
          "-p",
          "--object-id",
          baseBlob,
          ancBlob,
          branchBlob,
        ],
        {
          cwd: repoRoot,
          env: readOnlyEnv,
          encoding: "buffer",
          maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
          windowsHide: true,
        },
      );
      const { stdout: baseContent } = await execFileAsync(
        "git",
        [...safePrefix, "cat-file", "blob", baseBlob],
        {
          cwd: repoRoot,
          env: readOnlyEnv,
          encoding: "buffer",
          maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
          windowsHide: true,
        },
      );
      if (!merged.equals(baseContent)) allLanded = false;
    } catch {
      allLanded = false;
      conflicts.push(filePath);
    }
  }
  if (conflicts.length > 0) {
    return { status: "diverged", conflictFiles: conflicts.sort() };
  }
  if (hasUnresolved) {
    return { status: "unknown" };
  }
  return { status: allLanded ? "squashed" : "not_landed" };
}
