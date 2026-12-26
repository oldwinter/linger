/**
 * Local-only Desktop main-process IPC handlers for LingerX Rearview.
 *
 * Adapted from Alma (yetone/alma, MIT License) two-column trail ledger and
 * public snapshot export model.
 *
 * Hard invariants:
 * - Zero runtime `"electron"` imports (host shell/notification adapters injected
 *   by `desktop-ipc.ts`, satisfying `ipc-boundaries.test.ts`).
 * - Zero network or telemetry upload primitives.
 * - Strict zod `.strict()` + `rejectForbiddenKeys` input validation.
 * - Strictly 4 public columns in frozen snapshots (`x` NEVER leaves `ledger.jsonl`).
 * - Single-writer separation: Desktop NEVER writes `meta.json` (owned solely by
 *   `node-services`); milestone acknowledgements are atomically written to `ack.json`.
 * - `0o700` directory / `0o600` file permissions.
 */
import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  REARVIEW_IPC,
  type RearviewAckResult,
  type RearviewEntry,
  type RearviewFreezeResult,
  type RearviewMark,
  type RearviewOpenSnapshotsResult,
  type RearviewPrivateMeta,
  type RearviewStats,
  type RearviewStatus,
} from "../shared/rearview-lingerx.js";
import { sanitizeErrorForRenderer } from "./desktop-ipc-sanitizers.js";

const MARK_OK: RearviewMark = "\u2713";
const MARK_UNKNOWN: RearviewMark = "?";
const MARK_ERROR: RearviewMark = "!";

const REARVIEW_MILESTONES = [100, 500, 1000, 5000, 10000, 50000] as const;
const MAX_REARVIEW_MILESTONE = 50_000;
const MAX_LEDGER_LINE_BYTES = 512;
const MAX_READ_ARCHIVE_FILES = 12;

const REARVIEW_ID_REGEX = /^rv_[0-9a-z]{8}$/;
const REARVIEW_TIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const REARVIEW_CHAIN_REGEX = /^[a-z_]+([!?])?(>[a-z_]+([!?])?)*$/;
const SAFE_PRIVATE_ID_REGEX = /^[A-Za-z0-9._:@/-]{1,96}$/;
const ARCHIVE_FILE_REGEX = /^ledger-(\d{6})(?:-([0-9a-z]+))?\.jsonl$/;
const SNAPSHOT_FILENAME_REGEX =
  /^rearview-\d{4}-\d{2}-\d{2}-\d{4}-[0-9a-f]{8}\.txt$/;

const CLOSED_WAYPOINTS: ReadonlySet<string> = new Set([
  "turn",
  "agent",
  "provider",
  "reference",
  "airlock",
  "bash",
  "read",
  "edit",
  "write",
  "glob",
  "grep",
  "task",
  "skill",
  "websearch",
  "webfetch",
  "browser",
  "computer_use",
  "local_vault",
  "wiki",
  "memory",
  "send_file",
  "image",
  "todo",
  "mail",
  "mcp",
  "plugin_tool",
  "tool",
]);

const entriesRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).max(100_000).optional(),
    filter: z
      .enum(["all", "issues", MARK_OK, MARK_UNKNOWN, MARK_ERROR])
      .optional(),
    query: z.string().max(120).optional(),
  })
  .strict()
  .optional();

const entryRequestSchema = z
  .object({
    id: z.string().regex(REARVIEW_ID_REGEX, "Invalid Rearview entry ID"),
  })
  .strict();

const freezeRequestSchema = z
  .object({
    filter: z.enum(["all", "issues"]).optional(),
  })
  .strict()
  .optional();

const ackRequestSchema = z
  .object({
    milestone: z.number().int().min(0).max(MAX_REARVIEW_MILESTONE).optional(),
  })
  .strict()
  .optional();

const openSnapshotsRequestSchema = z
  .object({
    filename: z
      .string()
      .regex(SNAPSHOT_FILENAME_REGEX, "Invalid snapshot filename")
      .optional(),
  })
  .strict()
  .optional();

export function parseRearviewEntriesRequest(value: unknown) {
  return entriesRequestSchema.parse(value);
}

export function parseRearviewEntryRequest(value: unknown) {
  return entryRequestSchema.parse(value);
}

export function parseRearviewFreezeRequest(value: unknown) {
  return freezeRequestSchema.parse(value);
}

export function parseRearviewAckRequest(value: unknown) {
  return ackRequestSchema.parse(value);
}

export function parseRearviewOpenSnapshotsRequest(value: unknown) {
  return openSnapshotsRequestSchema.parse(value);
}

interface RearviewMeta {
  readonly count: number;
  readonly lastMilestone: number;
  readonly ackedMilestone: number;
}

function milestoneForCount(count: number): number {
  let highest = 0;
  for (const milestone of REARVIEW_MILESTONES) {
    if (count >= milestone) highest = milestone;
  }
  return highest;
}

function formatUtcMinute(epochMs: number): string {
  const date = new Date(epochMs);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}Z`;
}

function formatUtcDateMinuteCompact(epochMs: number): string {
  const date = new Date(epochMs);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}-${hour}${minute}`;
}

export function compareArchiveFilenames(left: string, right: string): number {
  const matchLeft = ARCHIVE_FILE_REGEX.exec(left);
  const matchRight = ARCHIVE_FILE_REGEX.exec(right);
  if (!matchLeft || !matchRight) {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  const monthLeft = matchLeft[1]!;
  const monthRight = matchRight[1]!;
  if (monthLeft !== monthRight) {
    return monthLeft < monthRight ? -1 : 1;
  }
  const suffixLeft = matchLeft[2];
  const suffixRight = matchRight[2];
  const hasLeft = suffixLeft !== undefined ? 1 : 0;
  const hasRight = suffixRight !== undefined ? 1 : 0;
  if (hasLeft !== hasRight) {
    return hasLeft - hasRight;
  }
  if (suffixLeft === undefined || suffixRight === undefined) {
    return 0;
  }
  if (/^\d+$/.test(suffixLeft) && /^\d+$/.test(suffixRight)) {
    const numDiff = Number(suffixLeft) - Number(suffixRight);
    if (numDiff !== 0) return numDiff;
  }
  return suffixLeft < suffixRight ? -1 : suffixLeft > suffixRight ? 1 : 0;
}

function isValidMark(value: unknown): value is RearviewMark {
  return value === MARK_OK || value === MARK_UNKNOWN || value === MARK_ERROR;
}

function parseChainSteps(
  chain: string,
): Array<{ readonly name: string; readonly mark: RearviewMark }> {
  if (!REARVIEW_CHAIN_REGEX.test(chain)) return [];
  return chain.split(">").map((segment) => {
    const tail = segment.at(-1);
    if (tail === MARK_ERROR || tail === MARK_UNKNOWN) {
      return { name: segment.slice(0, -1), mark: tail };
    }
    return { name: segment, mark: MARK_OK };
  });
}

function sanitizePrivateId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && SAFE_PRIVATE_ID_REGEX.test(trimmed) ? trimmed : undefined;
}

function parseLedgerLine(line: string): RearviewEntry | null {
  const trimmed = line.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_LEDGER_LINE_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const raw = parsed as Record<string, unknown>;
  if (
    typeof raw.i !== "string" ||
    !REARVIEW_ID_REGEX.test(raw.i) ||
    typeof raw.t !== "string" ||
    !REARVIEW_TIME_REGEX.test(raw.t) ||
    typeof raw.c !== "string" ||
    !REARVIEW_CHAIN_REGEX.test(raw.c) ||
    !isValidMark(raw.m)
  ) {
    return null;
  }
  for (const step of parseChainSteps(raw.c)) {
    if (!CLOSED_WAYPOINTS.has(step.name)) return null;
  }

  let privateMeta: RearviewPrivateMeta | undefined;
  if (raw.x && typeof raw.x === "object" && !Array.isArray(raw.x)) {
    const rawX = raw.x as Record<string, unknown>;
    const roomId = sanitizePrivateId(rawX.roomId);
    const runId = sanitizePrivateId(rawX.runId);
    const agentActorId = sanitizePrivateId(rawX.agentActorId);
    if (roomId || runId || agentActorId) {
      privateMeta = {
        ...(roomId ? { roomId } : {}),
        ...(runId ? { runId } : {}),
        ...(agentActorId ? { agentActorId } : {}),
      };
    }
  }

  return {
    i: raw.i,
    t: raw.t,
    c: raw.c,
    m: raw.m,
    ...(privateMeta ? { x: privateMeta } : {}),
  };
}

function normalizeAckFile(raw: unknown): number {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return 0;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.ackedMilestone === "number" &&
    Number.isFinite(obj.ackedMilestone) &&
    obj.ackedMilestone >= 0
  ) {
    return Math.min(Math.floor(obj.ackedMilestone), MAX_REARVIEW_MILESTONE);
  }
  return 0;
}

function normalizeMeta(raw: unknown): RearviewMeta {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { count: 0, lastMilestone: 0, ackedMilestone: 0 };
  }
  const obj = raw as Record<string, unknown>;
  const count =
    typeof obj.count === "number" &&
    Number.isFinite(obj.count) &&
    obj.count >= 0
      ? Math.floor(obj.count)
      : 0;
  const lastMilestone =
    typeof obj.lastMilestone === "number" &&
    Number.isFinite(obj.lastMilestone) &&
    obj.lastMilestone >= 0
      ? Math.floor(obj.lastMilestone)
      : milestoneForCount(count);
  const ackedMilestone =
    typeof obj.ackedMilestone === "number" &&
    Number.isFinite(obj.ackedMilestone) &&
    obj.ackedMilestone >= 0
      ? Math.min(Math.floor(obj.ackedMilestone), MAX_REARVIEW_MILESTONE)
      : 0;
  return {
    count,
    lastMilestone: Math.max(lastMilestone, milestoneForCount(count)),
    ackedMilestone,
  };
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirPath, 0o700).catch(() => undefined);
  }
}

async function writePrivateFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  await ensurePrivateDir(path.dirname(filePath));
  const tempPath = `${filePath}.tmp.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(tempPath, 0o600).catch(() => undefined);
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export interface RearviewLocalStoreOptions {
  readonly getRearviewDir: () => string;
  readonly now?: () => number;
  readonly notifyMilestone?: (milestone: number) => void;
  readonly openPath?: (targetPath: string) => Promise<string>;
  readonly showItemInFolder?: (targetPath: string) => void;
}

export interface RearviewLocalStore {
  status(): Promise<RearviewStatus>;
  entries(request?: {
    readonly limit?: number;
    readonly offset?: number;
    readonly filter?: "all" | "issues" | RearviewMark;
    readonly query?: string;
  }): Promise<readonly RearviewEntry[]>;
  entry(id: string): Promise<RearviewEntry | null>;
  stats(): Promise<RearviewStats>;
  freeze(request?: {
    readonly filter?: "all" | "issues";
  }): Promise<RearviewFreezeResult>;
  ack(milestone?: number): Promise<RearviewAckResult>;
  openSnapshotsFolder(filename?: string): Promise<RearviewOpenSnapshotsResult>;
}

export function createRearviewLocalStore(
  options: RearviewLocalStoreOptions,
): RearviewLocalStore {
  const now = options.now ?? (() => Date.now());
  const notifyMilestone = options.notifyMilestone ?? (() => {});
  const openPath =
    options.openPath ?? (async () => "Desktop shell unavailable");
  const showItemInFolder = options.showItemInFolder ?? (() => {});
  let lastNotifiedMilestone = 0;

  function resolvePaths() {
    const root = path.resolve(options.getRearviewDir());
    return {
      root,
      metaPath: path.join(root, "meta.json"),
      ackPath: path.join(root, "ack.json"),
      snapshotsDir: path.join(root, "snapshots"),
    };
  }

  async function readAckFile(): Promise<number> {
    const { ackPath } = resolvePaths();
    try {
      const text = await readFile(ackPath, "utf8");
      return normalizeAckFile(JSON.parse(text));
    } catch {
      return 0;
    }
  }

  async function readMeta(): Promise<RearviewMeta> {
    const { metaPath } = resolvePaths();
    const [diskMeta, ackFileMilestone] = await Promise.all([
      readFile(metaPath, "utf8")
        .then((text) => normalizeMeta(JSON.parse(text)))
        .catch(() => ({ count: 0, lastMilestone: 0, ackedMilestone: 0 })),
      readAckFile(),
    ]);
    return {
      count: diskMeta.count,
      lastMilestone: diskMeta.lastMilestone,
      ackedMilestone: Math.max(ackFileMilestone, diskMeta.ackedMilestone),
    };
  }

  async function readAllChronological(): Promise<RearviewEntry[]> {
    const { root } = resolvePaths();
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      return [];
    }
    const files = names
      .filter((name) => ARCHIVE_FILE_REGEX.test(name))
      .sort(compareArchiveFilenames)
      .slice(-MAX_READ_ARCHIVE_FILES)
      .map((name) => path.join(root, name));
    if (names.includes("ledger.jsonl")) {
      files.push(path.join(root, "ledger.jsonl"));
    }

    const entries: RearviewEntry[] = [];
    for (const filePath of files) {
      let text: string;
      try {
        const info = await lstat(filePath);
        if (info.isSymbolicLink() || !info.isFile()) continue;
        text = await readFile(filePath, "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        const parsed = parseLedgerLine(line);
        if (parsed) entries.push(parsed);
      }
    }
    return entries;
  }

  async function computeStats(): Promise<RearviewStats> {
    const all = await readAllChronological();
    const byMark: Record<RearviewMark, number> = {
      "\u2713": 0,
      "?": 0,
      "!": 0,
    };
    const byRoot: Record<string, number> = Object.create(null);
    const byWaypoint: Record<
      string,
      { total: number; error: number; unknown: number }
    > = Object.create(null);

    for (const entry of all) {
      byMark[entry.m] += 1;
      const steps = parseChainSteps(entry.c);
      if (steps.length > 0) {
        const rootName = steps[0]!.name;
        byRoot[rootName] = (byRoot[rootName] ?? 0) + 1;
      }
      for (const step of steps) {
        const bucket = (byWaypoint[step.name] ??= {
          total: 0,
          error: 0,
          unknown: 0,
        });
        bucket.total += 1;
        if (step.mark === MARK_ERROR) bucket.error += 1;
        else if (step.mark === MARK_UNKNOWN) bucket.unknown += 1;
      }
    }
    return {
      total: all.length,
      byMark,
      byRoot: { ...byRoot },
      byWaypoint: { ...byWaypoint },
    };
  }

  async function ack(milestone?: number): Promise<RearviewAckResult> {
    const { ackPath } = resolvePaths();
    const [current, all] = await Promise.all([
      readMeta(),
      readAllChronological(),
    ]);
    const effectiveCount = Math.max(current.count, all.length);
    const lastMilestone = Math.max(
      current.lastMilestone,
      milestoneForCount(effectiveCount),
    );
    const requested =
      milestone !== undefined
        ? Math.min(Math.floor(milestone), MAX_REARVIEW_MILESTONE)
        : lastMilestone;
    const clampedTarget = Math.min(requested, lastMilestone);
    const ackedMilestone = Math.max(current.ackedMilestone, clampedTarget);
    // Single-writer separation: Desktop writes ONLY `ack.json`, never `meta.json`.
    await writePrivateFileAtomic(
      ackPath,
      `${JSON.stringify({ ackedMilestone })}\n`,
    );
    return {
      count: effectiveCount,
      lastMilestone,
      ackedMilestone,
      pendingMilestoneAck: lastMilestone > ackedMilestone,
    };
  }

  return {
    async status(): Promise<RearviewStatus> {
      const { snapshotsDir } = resolvePaths();
      const [meta, stats] = await Promise.all([readMeta(), computeStats()]);
      const effectiveCount = Math.max(meta.count, stats.total);
      const lastMilestone = Math.max(
        meta.lastMilestone,
        milestoneForCount(effectiveCount),
      );
      const pendingMilestoneAck = lastMilestone > meta.ackedMilestone;
      if (pendingMilestoneAck && lastMilestone > lastNotifiedMilestone) {
        lastNotifiedMilestone = lastMilestone;
        notifyMilestone(lastMilestone);
      }
      return {
        available: true,
        count: effectiveCount,
        lastMilestone,
        ackedMilestone: meta.ackedMilestone,
        pendingMilestoneAck,
        okCount: stats.byMark[MARK_OK],
        errorCount: stats.byMark[MARK_ERROR],
        unknownCount: stats.byMark[MARK_UNKNOWN],
        snapshotsDir,
      };
    },

    async entries(request = {}): Promise<readonly RearviewEntry[]> {
      const all = await readAllChronological();
      const filter = request.filter ?? "all";
      const query = request.query?.trim().toLowerCase() ?? "";
      const filtered: RearviewEntry[] = [];
      for (let index = all.length - 1; index >= 0; index -= 1) {
        const entry = all[index]!;
        if (filter === "issues") {
          if (entry.m !== MARK_ERROR && entry.m !== MARK_UNKNOWN) continue;
        } else if (filter !== "all") {
          if (entry.m !== filter) continue;
        }
        if (query) {
          const haystack =
            `${entry.i} ${entry.t} ${entry.c} ${entry.m}`.toLowerCase();
          if (!haystack.includes(query)) continue;
        }
        filtered.push(entry);
      }
      const offset = request.offset ?? 0;
      const limit = request.limit ?? 50;
      return filtered.slice(offset, offset + limit);
    },

    async entry(id: string): Promise<RearviewEntry | null> {
      const all = await readAllChronological();
      for (let index = all.length - 1; index >= 0; index -= 1) {
        if (all[index]!.i === id) return all[index]!;
      }
      return null;
    },

    stats: computeStats,

    async freeze(request = {}): Promise<RearviewFreezeResult> {
      const { snapshotsDir } = resolvePaths();
      const filter = request.filter === "issues" ? "issues" : "all";
      const all = await readAllChronological();
      const selected =
        filter === "issues"
          ? all.filter(
              (entry) => entry.m === MARK_ERROR || entry.m === MARK_UNKNOWN,
            )
          : all;
      const nowMs = now();
      const header = [
        "# LingerX Rearview Public Trail Snapshot",
        "# Public columns only: UTC_MINUTE ID CHAIN RECEIPT (no prompts, paths, identities, or room pointers)",
        `# Filter: ${filter} | Entries: ${selected.length} | Exported: ${formatUtcMinute(nowMs)}`,
      ];
      // Strictly 4 public columns only; private `x` NEVER leaves ledger.jsonl.
      const dataLines = selected.map(
        (entry) => `${entry.t} ${entry.i} ${entry.c} ${entry.m}`,
      );
      const allLines = [...header, ...dataLines];
      const content = `${allLines.join("\n")}\n`;

      const token = randomBytes(4).toString("hex");
      const filename = `rearview-${formatUtcDateMinuteCompact(nowMs)}-${token}.txt`;
      const filePath = path.join(snapshotsDir, filename);

      await ensurePrivateDir(snapshotsDir);
      await writePrivateFileAtomic(filePath, content);
      await ack();

      return {
        path: filePath,
        filename,
        lineCount: selected.length,
        previewLines: allLines.slice(0, 20),
        content,
        filter,
      };
    },

    ack,

    async openSnapshotsFolder(
      filename?: string,
    ): Promise<RearviewOpenSnapshotsResult> {
      const { snapshotsDir } = resolvePaths();
      try {
        await ensurePrivateDir(snapshotsDir);
        if (filename) {
          const targetPath = path.join(snapshotsDir, filename);
          const resolvedSnapshots = path.resolve(snapshotsDir);
          const resolvedTarget = path.resolve(targetPath);
          if (!resolvedTarget.startsWith(`${resolvedSnapshots}${path.sep}`)) {
            return {
              ok: false,
              path: snapshotsDir,
              error: "Invalid snapshot path",
            };
          }
          const info = await lstat(resolvedTarget).catch(() => undefined);
          if (info && !info.isSymbolicLink() && info.isFile()) {
            showItemInFolder(resolvedTarget);
            return { ok: true, path: resolvedTarget };
          }
        }
        const openError = await openPath(snapshotsDir);
        if (openError) {
          return {
            ok: false,
            path: snapshotsDir,
            error: sanitizeErrorForRenderer(openError),
          };
        }
        return { ok: true, path: snapshotsDir };
      } catch (error) {
        return {
          ok: false,
          path: snapshotsDir,
          error: sanitizeErrorForRenderer(error),
        };
      }
    },
  };
}

export interface RegisterRearviewIpcOptions {
  readonly handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly rejectForbiddenKeys: (value: unknown) => unknown;
  readonly getRearviewDir: () => string;
  readonly notifyMilestone?: (milestone: number) => void;
  readonly openPath?: (targetPath: string) => Promise<string>;
  readonly showItemInFolder?: (targetPath: string) => void;
  readonly store?: RearviewLocalStore;
}

export function registerRearviewIpcHandlers(
  options: RegisterRearviewIpcOptions,
): () => void {
  const { handleMainFrame, rejectForbiddenKeys } = options;
  const store =
    options.store ??
    createRearviewLocalStore({
      getRearviewDir: options.getRearviewDir,
      notifyMilestone: options.notifyMilestone,
      openPath: options.openPath,
      showItemInFolder: options.showItemInFolder,
    });

  handleMainFrame(REARVIEW_IPC.status, () => store.status());

  handleMainFrame(REARVIEW_IPC.entries, (request) => {
    const parsed =
      request === undefined
        ? undefined
        : parseRearviewEntriesRequest(rejectForbiddenKeys(request));
    return store.entries(parsed);
  });

  handleMainFrame(REARVIEW_IPC.entry, (request) => {
    const parsed = parseRearviewEntryRequest(rejectForbiddenKeys(request));
    return store.entry(parsed.id);
  });

  handleMainFrame(REARVIEW_IPC.stats, () => store.stats());

  handleMainFrame(REARVIEW_IPC.freeze, (request) => {
    const parsed =
      request === undefined
        ? undefined
        : parseRearviewFreezeRequest(rejectForbiddenKeys(request));
    return store.freeze(parsed);
  });

  handleMainFrame(REARVIEW_IPC.ack, (request) => {
    const parsed =
      request === undefined
        ? undefined
        : parseRearviewAckRequest(rejectForbiddenKeys(request));
    return store.ack(parsed?.milestone);
  });

  handleMainFrame(REARVIEW_IPC.openSnapshotsFolder, (request) => {
    const parsed =
      request === undefined
        ? undefined
        : parseRearviewOpenSnapshotsRequest(rejectForbiddenKeys(request));
    return store.openSnapshotsFolder(parsed?.filename);
  });

  return () => {};
}
