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
import {
  ensureAndPinConfinedDirectory,
  ensureChildDirectory,
  isSafeSingleBasename,
  openRegularFileInPinnedDir,
  pinExistingConfinedDirectory,
  readRegularFileInPinnedDir,
  writeFileAtomicInPinnedDir,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import { sanitizeErrorForRenderer } from "./desktop-ipc-sanitizers.js";

const MARK_OK: RearviewMark = "\u2713";
const MARK_UNKNOWN: RearviewMark = "?";
const MARK_ERROR: RearviewMark = "!";

const REARVIEW_MILESTONES = [100, 500, 1000, 5000, 10000, 50000] as const;
const MAX_REARVIEW_MILESTONE = 50_000;
const MAX_LEDGER_LINE_BYTES = 512;
const MAX_READ_ARCHIVE_FILES = 12;
const MAX_REARVIEW_META_BYTES = 64 * 1024;
const MAX_REARVIEW_LEDGER_FILE_BYTES = 52 * 1024 * 1024;

const REARVIEW_ID_REGEX = /^rv_[0-9a-z]{8}$/;
const REARVIEW_TIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const REARVIEW_CHAIN_REGEX = /^[a-z_]+([!?])?(>[a-z_]+([!?])?)*$/;
const SAFE_PRIVATE_ID_REGEX = /^[A-Za-z0-9._:@/-]{1,96}$/;
const ARCHIVE_FILE_REGEX = /^ledger-(\d{6})(?:-([0-9a-z]+))?\.jsonl$/;
const SNAPSHOT_FILENAME_REGEX =
  /^rearview-\d{4}-\d{2}-\d{2}-\d{4}-[0-9a-f]{8}\.txt$/;

const CLOSED_WAYPOINTS: ReadonlySet<string> = new Set(
  "turn agent provider reference airlock bash read edit write glob grep task skill websearch webfetch browser computer_use local_vault wiki memory send_file image todo mail mcp plugin_tool tool".split(
    " ",
  ),
);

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

export const parseRearviewEntriesRequest = (value: unknown) =>
  entriesRequestSchema.parse(value);
export const parseRearviewEntryRequest = (value: unknown) =>
  entryRequestSchema.parse(value);
export const parseRearviewFreezeRequest = (value: unknown) =>
  freezeRequestSchema.parse(value);
export const parseRearviewAckRequest = (value: unknown) =>
  ackRequestSchema.parse(value);
export const parseRearviewOpenSnapshotsRequest = (value: unknown) =>
  openSnapshotsRequestSchema.parse(value);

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

function formatUtcMinute(epochMs: number, compact = false): string {
  const d = new Date(epochMs);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const datePart = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hm = `${pad(d.getUTCHours())}${compact ? "" : ":"}${pad(d.getUTCMinutes())}`;
  return compact ? `${datePart}-${hm}` : `${datePart}T${hm}Z`;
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

function nonNegInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function normalizeAckFile(raw: unknown): number {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return 0;
  return Math.min(
    nonNegInt((raw as Record<string, unknown>).ackedMilestone),
    MAX_REARVIEW_MILESTONE,
  );
}

function normalizeMeta(raw: unknown): RearviewMeta {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { count: 0, lastMilestone: 0, ackedMilestone: 0 };
  }
  const obj = raw as Record<string, unknown>;
  const count = nonNegInt(obj.count);
  const lastMilestone = Math.max(
    nonNegInt(obj.lastMilestone, milestoneForCount(count)),
    milestoneForCount(count),
  );
  const ackedMilestone = Math.min(
    nonNegInt(obj.ackedMilestone),
    MAX_REARVIEW_MILESTONE,
  );
  return { count, lastMilestone, ackedMilestone };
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

async function withPinnedRearviewDir<T>(
  root: string,
  needSnapshots: boolean,
  fn: (dir: PinnedConfinedDirectory) => Promise<T>,
): Promise<T> {
  const pinnedRoot = await ensureAndPinConfinedDirectory(root, {
    mode: 0o700,
    enforceMode: true,
  });
  if (!pinnedRoot) throw new Error("Rearview directory failed confinement");
  let pinnedSnap: PinnedConfinedDirectory | null = null;
  try {
    if (!needSnapshots) return await fn(pinnedRoot);
    pinnedSnap = await ensureChildDirectory(pinnedRoot, "snapshots", {
      mode: 0o700,
      enforceMode: true,
    });
    if (!pinnedSnap) {
      throw new Error("Rearview snapshots directory failed confinement");
    }
    return await fn(pinnedSnap);
  } finally {
    if (pinnedSnap) await pinnedSnap.close();
    await pinnedRoot.close();
  }
}

const assertSnapshotsConfined = async (snap: PinnedConfinedDirectory) => {
  if (!(await snap.verifyStillConfined())) {
    throw new Error("Rearview snapshots directory failed confinement");
  }
};

async function readRearviewJsonInDir(
  dir: PinnedConfinedDirectory,
  filename: string,
): Promise<unknown> {
  const res = await readRegularFileInPinnedDir(
    dir,
    filename,
    MAX_REARVIEW_META_BYTES,
  );
  if (!res.ok) return undefined;
  try {
    return JSON.parse(res.data.toString("utf8"));
  } catch {
    return undefined;
  }
}

async function readRearviewMetaFromDir(root: string): Promise<RearviewMeta> {
  const pinnedRoot = await pinExistingConfinedDirectory(root);
  if (!pinnedRoot) return { count: 0, lastMilestone: 0, ackedMilestone: 0 };
  try {
    const [rawMeta, rawAck] = await Promise.all([
      readRearviewJsonInDir(pinnedRoot, "meta.json"),
      readRearviewJsonInDir(pinnedRoot, "ack.json"),
    ]);
    const diskMeta = normalizeMeta(rawMeta);
    return {
      count: diskMeta.count,
      lastMilestone: diskMeta.lastMilestone,
      ackedMilestone: Math.max(
        normalizeAckFile(rawAck),
        diskMeta.ackedMilestone,
      ),
    };
  } finally {
    await pinnedRoot.close();
  }
}

async function readRearviewLedgerChronological(
  root: string,
): Promise<RearviewEntry[]> {
  const pinnedRoot = await pinExistingConfinedDirectory(root);
  if (!pinnedRoot) return [];
  try {
    const names = await pinnedRoot.readdir();
    const files = names
      .filter((name) => ARCHIVE_FILE_REGEX.test(name))
      .sort(compareArchiveFilenames)
      .slice(-MAX_READ_ARCHIVE_FILES);
    if (names.includes("ledger.jsonl")) files.push("ledger.jsonl");
    const entries: RearviewEntry[] = [];
    for (const filename of files) {
      if (!isSafeSingleBasename(filename)) continue;
      const res = await readRegularFileInPinnedDir(
        pinnedRoot,
        filename,
        MAX_REARVIEW_LEDGER_FILE_BYTES,
        { allowGrowWithinLimit: true },
      );
      if (!res.ok) continue;
      for (const line of res.data.toString("utf8").split("\n")) {
        const parsed = parseLedgerLine(line);
        if (parsed) entries.push(parsed);
      }
    }
    return entries;
  } finally {
    await pinnedRoot.close();
  }
}

function summarizeRearviewStats(all: readonly RearviewEntry[]): RearviewStats {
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

function filterRearviewEntries(
  all: readonly RearviewEntry[],
  request: {
    readonly limit?: number;
    readonly offset?: number;
    readonly filter?: "all" | "issues" | RearviewMark;
    readonly query?: string;
  },
): readonly RearviewEntry[] {
  const filter = request.filter ?? "all";
  const query = request.query?.trim().toLowerCase() ?? "";
  const filtered: RearviewEntry[] = [];
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const entry = all[index]!;
    if (filter === "issues") {
      if (entry.m !== MARK_ERROR && entry.m !== MARK_UNKNOWN) continue;
    } else if (filter !== "all" && entry.m !== filter) {
      continue;
    }
    if (query) {
      const haystack =
        `${entry.i} ${entry.t} ${entry.c} ${entry.m}`.toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    filtered.push(entry);
  }
  const offset = request.offset ?? 0;
  return filtered.slice(offset, offset + (request.limit ?? 50));
}

function formatRearviewSnapshot(
  all: readonly RearviewEntry[],
  filter: "all" | "issues",
  nowMs: number,
) {
  const selected =
    filter === "issues"
      ? all.filter(
          (entry) => entry.m === MARK_ERROR || entry.m === MARK_UNKNOWN,
        )
      : all;
  const header = [
    "# LingerX Rearview Public Trail Snapshot",
    "# Public columns only: UTC_MINUTE ID CHAIN RECEIPT (no prompts, paths, identities, or room pointers)",
    `# Filter: ${filter} | Entries: ${selected.length} | Exported: ${formatUtcMinute(nowMs)}`,
  ];
  // Strictly 4 public columns only; private `x` NEVER leaves ledger.jsonl.
  const allLines = [
    ...header,
    ...selected.map((e) => `${e.t} ${e.i} ${e.c} ${e.m}`),
  ];
  return {
    lineCount: selected.length,
    previewLines: allLines.slice(0, 20),
    content: `${allLines.join("\n")}\n`,
    filename: `rearview-${formatUtcMinute(nowMs, true)}-${randomBytes(4).toString("hex")}.txt`,
  };
}

async function ackRearviewMilestone(
  root: string,
  milestone?: number,
): Promise<RearviewAckResult> {
  const [current, all] = await Promise.all([
    readRearviewMetaFromDir(root),
    readRearviewLedgerChronological(root),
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
  const ackedMilestone = Math.max(
    current.ackedMilestone,
    Math.min(requested, lastMilestone),
  );
  // Single-writer separation: Desktop writes ONLY `ack.json`, never `meta.json`.
  await withPinnedRearviewDir(root, false, (dir) =>
    writeFileAtomicInPinnedDir(
      dir,
      "ack.json",
      `${JSON.stringify({ ackedMilestone })}\n`,
      { mode: 0o600 },
    ),
  );
  return {
    count: effectiveCount,
    lastMilestone,
    ackedMilestone,
    pendingMilestoneAck: lastMilestone > ackedMilestone,
  };
}

async function openRearviewSnapshotsInPinnedDir(
  root: string,
  filename: string | undefined,
  openPath: (targetPath: string) => Promise<string>,
  showItemInFolder: (targetPath: string) => void,
): Promise<RearviewOpenSnapshotsResult> {
  const fallbackPath = path.join(root, "snapshots");
  try {
    return await withPinnedRearviewDir(root, true, async (snap) => {
      const canonical = snap.expectedDir;
      if (filename) {
        const invalid = {
          ok: false as const,
          path: canonical,
          error: "Invalid snapshot path",
        };
        if (
          !isSafeSingleBasename(filename) ||
          !SNAPSHOT_FILENAME_REGEX.test(filename)
        ) {
          return invalid;
        }
        const opened = await openRegularFileInPinnedDir(snap, filename);
        if (opened.ok) {
          await opened.handle.close().catch(() => undefined);
          await assertSnapshotsConfined(snap);
          showItemInFolder(opened.realPath);
          return { ok: true, path: opened.realPath };
        }
        if (opened.reason !== "not_found") return invalid;
      }
      await assertSnapshotsConfined(snap);
      const openError = await openPath(canonical);
      return openError
        ? {
            ok: false,
            path: canonical,
            error: sanitizeErrorForRenderer(openError),
          }
        : { ok: true, path: canonical };
    });
  } catch (error) {
    return {
      ok: false,
      path: fallbackPath,
      error: sanitizeErrorForRenderer(error),
    };
  }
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
  const rootDir = () => path.resolve(options.getRearviewDir());
  const ack = (milestone?: number) =>
    ackRearviewMilestone(rootDir(), milestone);

  return {
    async status(): Promise<RearviewStatus> {
      const root = rootDir();
      const [meta, all] = await Promise.all([
        readRearviewMetaFromDir(root),
        readRearviewLedgerChronological(root),
      ]);
      const stats = summarizeRearviewStats(all);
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
        snapshotsDir: path.join(root, "snapshots"),
      };
    },
    async entries(request = {}): Promise<readonly RearviewEntry[]> {
      return filterRearviewEntries(
        await readRearviewLedgerChronological(rootDir()),
        request,
      );
    },
    async entry(id: string): Promise<RearviewEntry | null> {
      const all = await readRearviewLedgerChronological(rootDir());
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (all[i]!.i === id) return all[i]!;
      }
      return null;
    },
    async stats(): Promise<RearviewStats> {
      return summarizeRearviewStats(
        await readRearviewLedgerChronological(rootDir()),
      );
    },
    async freeze(request = {}): Promise<RearviewFreezeResult> {
      const root = rootDir();
      const filter = request.filter === "issues" ? "issues" : "all";
      const snap = formatRearviewSnapshot(
        await readRearviewLedgerChronological(root),
        filter,
        now(),
      );
      const filePath = await withPinnedRearviewDir(root, true, async (dir) => {
        await writeFileAtomicInPinnedDir(dir, snap.filename, snap.content, {
          mode: 0o600,
        });
        await assertSnapshotsConfined(dir);
        return path.join(dir.expectedDir, snap.filename);
      });
      await ack();
      return { path: filePath, ...snap, filter };
    },
    ack,
    openSnapshotsFolder(filename?: string) {
      return openRearviewSnapshotsInPinnedDir(
        rootDir(),
        filename,
        openPath,
        showItemInFolder,
      );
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

  const parseOpt = <T>(
    req: unknown,
    parse: (v: unknown) => T,
  ): T | undefined =>
    req === undefined ? undefined : parse(rejectForbiddenKeys(req));

  handleMainFrame(REARVIEW_IPC.status, () => store.status());
  handleMainFrame(REARVIEW_IPC.entries, (req) =>
    store.entries(parseOpt(req, parseRearviewEntriesRequest)),
  );
  handleMainFrame(REARVIEW_IPC.entry, (req) =>
    store.entry(parseRearviewEntryRequest(rejectForbiddenKeys(req)).id),
  );
  handleMainFrame(REARVIEW_IPC.stats, () => store.stats());
  handleMainFrame(REARVIEW_IPC.freeze, (req) =>
    store.freeze(parseOpt(req, parseRearviewFreezeRequest)),
  );
  handleMainFrame(REARVIEW_IPC.ack, (req) =>
    store.ack(parseOpt(req, parseRearviewAckRequest)?.milestone),
  );
  handleMainFrame(REARVIEW_IPC.openSnapshotsFolder, (req) =>
    store.openSnapshotsFolder(
      parseOpt(req, parseRearviewOpenSnapshotsRequest)?.filename,
    ),
  );

  return () => {};
}
