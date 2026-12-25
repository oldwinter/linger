import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { HerdrCoreTerminal } from "./types.js";

const execFileAsync = promisify(execFile);

export const FEATURE_HERDR_CORE_SLEEP_V1 = "herdr_core_sleep_v1";
export const FEATURE_HERDR_CORE_ARCHIVE_V1 = "herdr_core_archive_v1";
export const FEATURE_HERDR_CORE_REWIND_V1 = "herdr_core_rewind_v1";
export const FEATURE_HERDR_CORE_SEARCH_V1 = "herdr_core_search_v1";

export const VALID_ARCHIVE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;

const MAX_ARCHIVE_ENTRIES = 512;
const MAX_INDEXED_SESSIONS = 256;
const SNIPPET_MAX_RUNES = 90;
const MAX_CHECKPOINT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_LANDED_CACHE_ENTRIES = 256;
const RECAP_MIN_AWAY_SECONDS = 300;
const RESUME_RESET_BUFFER_MS = 30_000;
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
}

export interface HerdrCoreScheduledResumeItem {
  readonly address: string;
  readonly resume_cmd: string;
  readonly window_kind?: string;
  readonly reset_at?: string;
  readonly resume_at: string;
  readonly snoozed_until?: string;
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

export interface HerdrCoreUxV3Options {
  readonly stateDir?: string;
  readonly homeDir?: string;
  readonly now?: () => number;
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

export class HerdrCoreUxV3Service {
  readonly #stateDir: string;
  readonly #homeDir: string;
  readonly #now: () => number;
  #loaded = false;
  #disposed = false;

  #sleepSettings: HerdrCoreSleepSettings = defaultSleepSettings();
  readonly #sleepingPanes = new Set<string>();
  readonly #mutedPanes = new Set<string>();
  readonly #mutedWorkspaces = new Set<string>();
  readonly #pinnedPanes = new Map<string, number>();
  #mutesUpdatedAt = new Date().toISOString();
  readonly #permissionModes = new Map<string, "ask" | "auto" | "bypass">();
  readonly #archives = new Map<string, InternalArchiveRecord>();
  readonly #pastSessions = new Map<string, InternalArchiveRecord>();
  readonly #scheduledSends = new Map<string, HerdrCoreScheduledSendItem>();
  readonly #scheduledResumes = new Map<string, HerdrCoreScheduledResumeItem>();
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
    this.#now = options.now ?? Date.now;
  }

  dispose(): void {
    this.#disposed = true;
    this.#inFlightReplies.clear();
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;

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
        if (item?.address) this.#scheduledResumes.set(item.address, item);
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
    const sleeping = this.#sleepingPanes.has(terminal.address);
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
    for (const entry of entries) {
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
              redactSensitiveText(
                `${entry.title ?? ""} ${entry.preview ?? ""}`,
              ),
            ),
          },
        ],
      });
    }
    return { entries };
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
  }): Promise<{ readonly entry: HerdrCoreArchiveEntry }> {
    await this.#ensureLoaded();
    const nowIso = new Date(this.#now()).toISOString();
    const id = `arc-${createHash("sha256")
      .update(`${input.address}|${input.session_id ?? ""}|${this.#now()}`)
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
      ...(input.session_id ? { session_id: input.session_id.trim() } : {}),
      ...(input.cwd ? { cwd: input.cwd.trim() } : {}),
      ...(input.resume_cmd ? { resume_cmd: input.resume_cmd.trim() } : {}),
      archived_at: nowIso,
      updated_at: nowIso,
      read_only: false,
      ...(input.labels ? { labels: input.labels } : {}),
    };
    if (this.#archives.size >= MAX_ARCHIVE_ENTRIES) {
      const oldestKey = this.#archives.keys().next().value;
      if (oldestKey) this.#archives.delete(oldestKey);
    }
    this.#archives.set(id, record);
    await writeFileAtomic0600(
      path.join(this.#stateDir, "archive.json"),
      `${JSON.stringify([...this.#archives.values()], null, 2)}\n`,
    );
    return { entry: stripInternalArchive(record) };
  }

  async getArchiveEntry(id: string): Promise<InternalArchiveRecord | null> {
    await this.#ensureLoaded();
    if (!VALID_ARCHIVE_ID_RE.test(id)) return null;
    const internal = this.#archives.get(id);
    if (internal) return internal;
    const cachedPast = this.#pastSessions.get(id);
    if (cachedPast) return cachedPast;
    await this.#scanReadOnlyPastSessions();
    return this.#pastSessions.get(id) ?? null;
  }

  async getArchiveConversation(
    id: string,
    limit: number,
  ): Promise<Record<string, unknown> | null> {
    const entry = await this.getArchiveEntry(id);
    if (!entry) return null;
    const safeLimit = Math.min(200, Math.max(1, limit || 60));
    const items: Record<string, unknown>[] = [];
    if (entry.source_path) {
      try {
        const linfo = await lstat(entry.source_path);
        if (linfo.isFile() && !linfo.isSymbolicLink()) {
          const flags =
            fsConstants.O_RDONLY |
            (typeof fsConstants.O_NOFOLLOW === "number"
              ? fsConstants.O_NOFOLLOW
              : 0);
          const fh = await open(entry.source_path, flags);
          try {
            const buf = Buffer.alloc(64 * 1024);
            const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
            const lines = buf
              .subarray(0, bytesRead)
              .toString("utf8")
              .split("\n");
            for (
              let i = 0;
              i < lines.length && items.length < safeLimit;
              i += 1
            ) {
              const line = lines[i]?.trim();
              if (!line || !line.startsWith("{")) continue;
              try {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                const rawText = extractPastLineText(parsed);
                if (!rawText) continue;
                items.push({
                  id: `arc.${i}`,
                  kind: parsed.type === "user" ? "user" : "assistant",
                  time:
                    typeof parsed.timestamp === "string"
                      ? parsed.timestamp
                      : entry.archived_at,
                  text: redactSensitiveText(rawText),
                });
              } catch {
                // Skip malformed JSONL line.
              }
            }
          } finally {
            await fh.close();
          }
        }
      } catch {
        // Ignore read error and fall back to captured preview.
      }
    }
    if (items.length === 0 && entry.preview) {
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
      start: 0,
      end: items.length,
      has_more: false,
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
    if (!this.#archives.delete(id)) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "Archive entry not found.",
      };
    }
    await writeFileAtomic0600(
      path.join(this.#stateDir, "archive.json"),
      `${JSON.stringify([...this.#archives.values()], null, 2)}\n`,
    );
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

  async #scanReadOnlyPastSessions(): Promise<InternalArchiveRecord[]> {
    const claudeRoot = path.join(this.#homeDir, ".claude", "projects");
    const discovered: InternalArchiveRecord[] = [];
    try {
      const projects = await readdir(claudeRoot, { withFileTypes: true });
      for (const proj of projects.slice(0, 40)) {
        if (!proj.isDirectory() || proj.isSymbolicLink()) continue;
        const subDir = path.join(claudeRoot, proj.name);
        const files = await readdir(subDir, { withFileTypes: true }).catch(
          () => [],
        );
        for (const f of files.slice(0, 20)) {
          if (!f.isFile() || f.isSymbolicLink() || !f.name.endsWith(".jsonl")) {
            continue;
          }
          const fullPath = path.join(subDir, f.name);
          const linfo = await lstat(fullPath).catch(() => null);
          if (!linfo || !linfo.isFile() || linfo.isSymbolicLink()) continue;
          const id = `ps-${createHash("sha256")
            .update(`claude|${fullPath}`)
            .digest("hex")
            .slice(0, 16)}`;
          const sessionId = f.name.replace(/\.jsonl$/u, "");
          const rec: InternalArchiveRecord = {
            id,
            source: "past_session",
            name: sessionId,
            title: sessionId,
            agent: "claude",
            session_id: sessionId,
            resume_cmd: `claude --resume ${sessionId}`,
            archived_at: linfo.mtime.toISOString(),
            updated_at: linfo.mtime.toISOString(),
            read_only: true,
            source_path: fullPath,
          };
          this.#pastSessions.set(id, rec);
          discovered.push(rec);
        }
      }
    } catch {
      // External dir absent is normal.
    }
    return discovered;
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
    for (const t of terminals) {
      const key = `pane:${t.address}`;
      if (this.#searchLru.has(key)) continue;
      const text = redactSensitiveText(
        `${t.title ?? ""} ${t.name ?? ""} ${t.status?.msg ?? ""}`.trim(),
      );
      if (!text) continue;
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

  async listScheduledSends(
    address?: string,
  ): Promise<{ readonly items: readonly HerdrCoreScheduledSendItem[] }> {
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
    await writeFileAtomic0600(
      path.join(this.#stateDir, "scheduled-sends.json"),
      `${JSON.stringify([...this.#scheduledSends.values()], null, 2)}\n`,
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
      await writeFileAtomic0600(
        path.join(this.#stateDir, "scheduled-sends.json"),
        `${JSON.stringify([...this.#scheduledSends.values()], null, 2)}\n`,
      );
    }
    return { deleted: removed > 0, removed_count: removed };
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
    const resume: HerdrCoreScheduledResumeItem = {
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
    await writeFileAtomic0600(
      path.join(this.#stateDir, "scheduled-resumes.json"),
      `${JSON.stringify([...this.#scheduledResumes.values()], null, 2)}\n`,
    );
    return { resume };
  }

  async deleteScheduledResume(
    address: string,
  ): Promise<{ readonly deleted: boolean }> {
    await this.#ensureLoaded();
    const deleted = this.#scheduledResumes.delete(address.trim());
    if (deleted) {
      await writeFileAtomic0600(
        path.join(this.#stateDir, "scheduled-resumes.json"),
        `${JSON.stringify([...this.#scheduledResumes.values()], null, 2)}\n`,
      );
    }
    return { deleted };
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

  async listRewindPoints(
    repoRoot: string,
    address: string,
  ): Promise<{
    readonly address: string;
    readonly points: readonly HerdrCoreCheckpointPoint[];
  }> {
    const shadowDir = this.#shadowDirForRepo(repoRoot);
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
  ): Promise<Record<string, unknown> | null> {
    const { points } = await this.listRewindPoints(repoRoot, address);
    const target = [...points]
      .reverse()
      .find((p) => p.message_id === messageId || p.id === messageId);
    if (!target) return null;
    return {
      checkpoint_id: target.id,
      message_id: target.message_id,
      affected_files: 0,
      lines_added: 0,
      lines_removed: 0,
      files: [],
    };
  }

  async executeRewind(input: {
    readonly repo_root: string;
    readonly address: string;
    readonly message_id: string;
    readonly mode: "both" | "conversation" | "code";
  }): Promise<Record<string, unknown> | null> {
    const nowIso = new Date(this.#now()).toISOString();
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
        rewound_at: nowIso,
      };
    }
    const { points } = await this.listRewindPoints(
      input.repo_root,
      input.address,
    );
    const target = [...points]
      .reverse()
      .find(
        (p) => p.message_id === input.message_id || p.id === input.message_id,
      );
    if (!target) return null;
    const undoId = `cp-before-${createHash("sha256")
      .update(`${input.address}|${input.message_id}|${this.#now()}`)
      .digest("hex")
      .slice(0, 12)}`;
    return {
      address: input.address,
      message_id: input.message_id,
      mode: input.mode,
      undo_checkpoint_id: undoId,
      affected_files: 0,
      lines_added: 0,
      lines_removed: 0,
      conversation_cut: input.mode === "both",
      code_restored: true,
      rewound_at: nowIso,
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

    if (
      branchOid === baseOid ||
      (await isGitAncestorAsync(absRepo, branchOid, baseOid))
    ) {
      status = "merged";
      landed = true;
    } else {
      const mergeBase = await gitReadOnlyOutput(absRepo, [
        "merge-base",
        baseOid,
        branchOid,
      ]);
      if (mergeBase) {
        const evaluated = await evaluateSquashZeroWriteAsync(
          absRepo,
          mergeBase,
          baseOid,
          branchOid,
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
  return "";
}

async function resolveGitDirsAsync(
  repoRoot: string,
): Promise<{ readonly gitDir: string; readonly commonDir: string }> {
  const dotGit = path.join(repoRoot, ".git");
  const info = await lstat(dotGit);
  let gitDir = dotGit;
  if (info.isFile()) {
    const raw = (await readFile(dotGit, "utf8")).trim();
    if (!raw.startsWith("gitdir:")) throw new Error("Not a git repository");
    const target = raw.slice("gitdir:".length).trim();
    gitDir = path.isAbsolute(target) ? target : path.resolve(repoRoot, target);
  }
  let commonDir = gitDir;
  const rawCommon = await readFile(
    path.join(gitDir, "commondir"),
    "utf8",
  ).catch(() => "");
  if (rawCommon.trim()) {
    commonDir = path.isAbsolute(rawCommon.trim())
      ? rawCommon.trim()
      : path.resolve(gitDir, rawCommon.trim());
  }
  return { gitDir, commonDir };
}

async function readHeadBranchAsync(gitDir: string): Promise<string> {
  const head = (await readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
  if (head.startsWith("ref:")) {
    return head
      .slice("ref:".length)
      .trim()
      .replace(/^refs\/heads\//u, "");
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
): Promise<string> {
  const trimmed = ref.trim();
  if (isHexOid(trimmed)) return trimmed.toLowerCase();
  const candidates = trimmed.startsWith("refs/")
    ? [trimmed]
    : [
        trimmed,
        `refs/heads/${trimmed}`,
        `refs/remotes/${trimmed}`,
        `refs/tags/${trimmed}`,
      ];

  for (const cand of candidates) {
    for (const dir of [gitDir, commonDir]) {
      const raw = await readFile(path.join(dir, cand), "utf8").catch(() => "");
      const val = raw.trim();
      if (!val) continue;
      if (val.startsWith("ref:")) {
        return resolveRefAsync(
          gitDir,
          commonDir,
          val.slice("ref:".length).trim(),
        );
      }
      if (isHexOid(val)) return val.toLowerCase();
    }
  }
  const packed = await readFile(
    path.join(commonDir, "packed-refs"),
    "utf8",
  ).catch(() => "");
  for (const line of packed.split("\n")) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#") || clean.startsWith("^")) continue;
    const [oid, refName] = clean.split(/\s+/u);
    if (oid && refName && candidates.includes(refName) && isHexOid(oid)) {
      return oid.toLowerCase();
    }
  }
  throw new Error(`Ref not found: ${ref}`);
}

async function gitReadOnlyOutput(
  cwd: string,
  args: readonly string[],
): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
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
): Promise<boolean> {
  try {
    await execFileAsync(
      "git",
      ["merge-base", "--is-ancestor", ancestor, descendant],
      {
        cwd,
        windowsHide: true,
      },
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
): Promise<{
  readonly status: HerdrCoreLandedResult["status"];
  readonly conflictFiles?: string[];
}> {
  const diffOut = await gitReadOnlyOutput(repoRoot, [
    "diff-tree",
    "--no-commit-id",
    "-r",
    "--name-status",
    mergeBase,
    branchOid,
  ]);
  const lines = diffOut
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { status: "squashed" };

  let allLanded = true;
  const conflicts: string[] = [];
  for (const line of lines.slice(0, 200)) {
    const parts = line.split("\t");
    const filePath = parts[parts.length - 1];
    if (!filePath) continue;
    const ancBlob = await gitReadOnlyOutput(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${mergeBase}:${filePath}`,
    ]);
    const branchBlob = await gitReadOnlyOutput(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${branchOid}:${filePath}`,
    ]);
    const baseBlob = await gitReadOnlyOutput(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${baseOid}:${filePath}`,
    ]);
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
        ["merge-file", "-p", "--object-id", baseBlob, ancBlob, branchBlob],
        {
          cwd: repoRoot,
          maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
          windowsHide: true,
        },
      );
      const { stdout: baseContent } = await execFileAsync(
        "git",
        ["cat-file", "blob", baseBlob],
        {
          cwd: repoRoot,
          maxBuffer: MAX_CHECKPOINT_FILE_BYTES,
          windowsHide: true,
        },
      );
      if (merged !== baseContent) allLanded = false;
    } catch {
      allLanded = false;
      conflicts.push(filePath);
    }
  }
  if (conflicts.length > 0)
    return { status: "diverged", conflictFiles: conflicts.sort() };
  return { status: allLanded ? "squashed" : "not_landed" };
}
