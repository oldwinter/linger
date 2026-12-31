/**
 * Local zero-privacy Rearview trail ledger (`ledger.jsonl`, `meta.json`,
 * `ack.json`, `snapshots/rearview-YYYY-MM-DD-HHMM-<hex>.txt`).
 *
 * Adapted from Alma (yetone/alma, MIT License) honest-receipt monotonic state
 * machine and two-column public/private isolation ledger design.
 *
 * Single-writer separation:
 * - `meta.json` (`{ count, lastMilestone }`) is written EXCLUSIVELY by `flush()`.
 * - `ack.json` (`{ ackedMilestone }`) is written EXCLUSIVELY by `ack()` / `freeze()`.
 *
 * Hard invariant: this module contains ZERO network / upload channels.
 */
import { randomBytes } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

import {
  appendConfinedFile,
  ensureConfinedParentDir,
  hardenConfinedDirMode,
  pinParentDir,
  readConfinedRegularFile,
  renameConfinedSiblingFile,
  writeConfinedFileAtomic,
} from "../../../confined-file-io.js";

import {
  isRootWaypoint,
  isValidMark,
  isValidWaypoint,
  MARK_ERROR,
  MARK_OK,
  MARK_RANK,
  MARK_UNKNOWN,
  toolToWaypoint,
  type LingerWaypoint,
  type RearviewMark,
  type RearviewRootWaypoint,
} from "./waypoints.js";

export const REARVIEW_MILESTONES = [
  100, 500, 1000, 5000, 10000, 50000,
] as const;

export const MAX_REARVIEW_MILESTONE = 50_000;

export const MAX_LEDGER_LINE_BYTES = 512;
export const MAX_PENDING_LINES = 2000;
export const DEFAULT_MAX_LEDGER_FILE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_FLUSH_DELAY_MS = 500;
export const DEFAULT_STALE_CHAIN_MS = 60 * 60 * 1000;
export const DEFAULT_STALE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
export const MAX_READ_ARCHIVE_FILES = 12;
const MAX_REARVIEW_META_BYTES = 64 * 1024;
const FLUSH_ERROR_THROTTLE_MS = 60 * 1000;

export const REARVIEW_ID_REGEX = /^rv_[0-9a-z]{8}$/;
export const REARVIEW_TIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
export const REARVIEW_CHAIN_REGEX = /^[a-z_]+([!?])?(>[a-z_]+([!?])?)*$/;

export interface RearviewPrivateMeta {
  readonly roomId?: string;
  readonly runId?: string;
  readonly agentActorId?: string;
}

export interface RearviewPublicRecord {
  readonly i: string;
  readonly t: string;
  readonly c: string;
  readonly m: RearviewMark;
}

export interface RearviewLedgerRecord extends RearviewPublicRecord {
  readonly x?: RearviewPrivateMeta;
}

export interface RearviewMeta {
  readonly count: number;
  readonly lastMilestone: number;
  readonly ackedMilestone: number;
}

export interface RearviewStatus {
  readonly available: boolean;
  readonly count: number;
  readonly lastMilestone: number;
  readonly ackedMilestone: number;
  readonly pendingMilestoneAck: boolean;
  readonly okCount: number;
  readonly errorCount: number;
  readonly unknownCount: number;
  readonly snapshotsDir: string;
}

export interface RearviewWaypointStats {
  readonly total: number;
  readonly error: number;
  readonly unknown: number;
}

export interface RearviewStats {
  readonly total: number;
  readonly byMark: Readonly<Record<RearviewMark, number>>;
  readonly byRoot: Readonly<Record<string, number>>;
  readonly byWaypoint: Readonly<Record<string, RearviewWaypointStats>>;
}

export interface RearviewReadEntriesOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly filter?: "all" | "issues" | RearviewMark;
  readonly query?: string;
}

export interface RearviewFreezeOptions {
  readonly filter?: "all" | "issues";
}

export interface RearviewFreezeResult {
  readonly path: string;
  readonly filename: string;
  readonly lineCount: number;
  readonly previewLines: readonly string[];
  readonly content: string;
  readonly filter: "all" | "issues";
}

export interface RearviewDiffResult {
  readonly left: RearviewPublicRecord;
  readonly right: RearviewPublicRecord;
  readonly sameChain: boolean;
  readonly addedWaypoints: readonly string[];
  readonly removedWaypoints: readonly string[];
  readonly markChanges: readonly {
    readonly waypoint: string;
    readonly leftMark: RearviewMark;
    readonly rightMark: RearviewMark;
  }[];
}

export interface RearviewLedgerOptions {
  readonly directory: string;
  readonly flushDelayMs?: number;
  readonly maxLedgerFileBytes?: number;
  readonly staleChainMs?: number;
  readonly staleSweepIntervalMs?: number;
  readonly disableStaleTimer?: boolean;
  readonly now?: () => number;
  readonly onMilestoneReached?: (milestone: number, count: number) => void;
  readonly onFlushError?: (error: unknown, droppedCount: number) => void;
}

interface WaypointVisit {
  readonly name: LingerWaypoint;
  mark: RearviewMark;
}

interface OpenChain {
  readonly key: string;
  readonly startedAtMs: number;
  readonly waypoints: WaypointVisit[];
  readonly waypointIndex: Map<LingerWaypoint, number>;
  readonly pendingCalls: Map<string, LingerWaypoint>;
  readonly pendingCountByWaypoint: Map<LingerWaypoint, number>;
  readonly everErroredWaypoints: Set<LingerWaypoint>;
  readonly explicitUnknownWaypoints: Set<LingerWaypoint>;
  providerObserved: boolean;
  privateMeta?: RearviewPrivateMeta;
}

const BASE36_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";
const SAFE_PRIVATE_ID_REGEX = /^[A-Za-z0-9._:@/-]{1,96}$/;
const ARCHIVE_FILE_REGEX = /^ledger-(\d{6})(?:-([0-9a-z]+))?\.jsonl$/;

/**
 * Compares rolled monthly archive filenames strictly chronologically:
 * base `ledger-YYYYMM.jsonl` always precedes suffixed `ledger-YYYYMM-<suffix>.jsonl`
 * (avoiding ASCII `'-'` 0x2d < `'.'` 0x2e inversion).
 */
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

function generateRearviewId(): string {
  const bytes = randomBytes(8);
  let suffix = "";
  for (let index = 0; index < 8; index += 1) {
    suffix += BASE36_CHARS[bytes[index]! % 36]!;
  }
  return `rv_${suffix}`;
}

/**
 * Formats a UTC timestamp strictly to minute precision (`YYYY-MM-DDTHH:MMZ`).
 * Seconds and milliseconds are deliberately stripped to prevent sub-minute
 * behavioral fingerprinting.
 */
export function formatUtcMinute(epochMs: number): string {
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

function formatUtcYearMonth(epochMs: number): string {
  const date = new Date(epochMs);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}${month}`;
}

export function milestoneForCount(count: number): number {
  let highest = 0;
  for (const milestone of REARVIEW_MILESTONES) {
    if (count >= milestone) {
      highest = milestone;
    }
  }
  return highest;
}

function sanitizePrivateId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_PRIVATE_ID_REGEX.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizePrivateMeta(
  meta: RearviewPrivateMeta | undefined,
): RearviewPrivateMeta | undefined {
  if (!meta) return undefined;
  const roomId = sanitizePrivateId(meta.roomId);
  const runId = sanitizePrivateId(meta.runId);
  const agentActorId = sanitizePrivateId(meta.agentActorId);
  if (!roomId && !runId && !agentActorId) return undefined;
  return {
    ...(roomId ? { roomId } : {}),
    ...(runId ? { runId } : {}),
    ...(agentActorId ? { agentActorId } : {}),
  };
}

function formatChain(waypoints: readonly WaypointVisit[]): string {
  return waypoints
    .map((step) =>
      step.mark === MARK_OK ? step.name : `${step.name}${step.mark}`,
    )
    .join(">");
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

function toPublicRecord(record: RearviewLedgerRecord): RearviewPublicRecord {
  return {
    i: record.i,
    t: record.t,
    c: record.c,
    m: record.m,
  };
}

function serializeBoundedLedgerLine(record: RearviewLedgerRecord): string {
  const full = JSON.stringify(record);
  if (Buffer.byteLength(full, "utf8") <= MAX_LEDGER_LINE_BYTES) {
    return full;
  }
  // Drop optional private fields first so the four public columns stay intact.
  if (record.x) {
    const roomOnly: RearviewLedgerRecord = record.x.roomId
      ? {
          i: record.i,
          t: record.t,
          c: record.c,
          m: record.m,
          x: { roomId: record.x.roomId },
        }
      : toPublicRecord(record);
    const roomOnlyLine = JSON.stringify(roomOnly);
    if (Buffer.byteLength(roomOnlyLine, "utf8") <= MAX_LEDGER_LINE_BYTES) {
      return roomOnlyLine;
    }
  }
  const publicOnly = JSON.stringify(toPublicRecord(record));
  if (Buffer.byteLength(publicOnly, "utf8") <= MAX_LEDGER_LINE_BYTES) {
    return publicOnly;
  }
  // Extreme fallback: trim trailing waypoints so byte cap is always respected.
  const segments = record.c.split(">");
  while (segments.length > 1) {
    segments.pop();
    const candidate = JSON.stringify({
      i: record.i,
      t: record.t,
      c: segments.join(">"),
      m: record.m,
    });
    if (Buffer.byteLength(candidate, "utf8") <= MAX_LEDGER_LINE_BYTES) {
      return candidate;
    }
  }
  return JSON.stringify({
    i: record.i,
    t: record.t,
    c: "turn",
    m: record.m,
  });
}

export function parseLedgerLine(line: string): RearviewLedgerRecord | null {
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
  // Validate every waypoint in the chain against the closed vocabulary.
  for (const step of parseChainSteps(raw.c)) {
    if (!isValidWaypoint(step.name)) return null;
  }

  let privateMeta: RearviewPrivateMeta | undefined;
  if (raw.x && typeof raw.x === "object" && !Array.isArray(raw.x)) {
    const rawX = raw.x as Record<string, unknown>;
    privateMeta = sanitizePrivateMeta({
      roomId: typeof rawX.roomId === "string" ? rawX.roomId : undefined,
      runId: typeof rawX.runId === "string" ? rawX.runId : undefined,
      agentActorId:
        typeof rawX.agentActorId === "string" ? rawX.agentActorId : undefined,
    });
  }
  return {
    i: raw.i,
    t: raw.t,
    c: raw.c,
    m: raw.m,
    ...(privateMeta ? { x: privateMeta } : {}),
  };
}

const LEDGER_IO_OPTS = {
  label: "Rearview ledger",
  dirMode: 0o700,
  fileMode: 0o600,
  enforceDirMode: true,
} as const;

async function ensurePrivateDir(dirPath: string): Promise<void> {
  const pinned = await ensureConfinedParentDir(
    dirPath,
    "Rearview ledger",
    0o700,
  );
  await hardenConfinedDirMode(pinned, 0o700, "Rearview ledger");
}

interface DiskMetaFile {
  readonly count: number;
  readonly lastMilestone: number;
  readonly legacyAckedMilestone: number;
}

function normalizeDiskMeta(raw: unknown): DiskMetaFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { count: 0, lastMilestone: 0, legacyAckedMilestone: 0 };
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
  const legacyAckedMilestone =
    typeof obj.ackedMilestone === "number" &&
    Number.isFinite(obj.ackedMilestone) &&
    obj.ackedMilestone >= 0
      ? Math.min(Math.floor(obj.ackedMilestone), MAX_REARVIEW_MILESTONE)
      : 0;
  return {
    count,
    lastMilestone: Math.max(lastMilestone, milestoneForCount(count)),
    legacyAckedMilestone,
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

export class RearviewLedger {
  readonly #directory: string;
  readonly #ledgerPath: string;
  readonly #metaPath: string;
  readonly #ackPath: string;
  readonly #snapshotsDir: string;
  readonly #flushDelayMs: number;
  readonly #maxLedgerFileBytes: number;
  readonly #staleChainMs: number;
  readonly #now: () => number;
  readonly #onMilestoneReached?: (milestone: number, count: number) => void;
  readonly #onFlushError?: (error: unknown, droppedCount: number) => void;

  readonly #openChains = new Map<string, OpenChain>();
  #pendingLines: string[] = [];
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #staleTimer: ReturnType<typeof setInterval> | undefined;
  #flushChain: Promise<void> = Promise.resolve();
  #lastFlushErrorAtMs = Number.NEGATIVE_INFINITY;
  #closed = false;

  constructor(options: RearviewLedgerOptions) {
    this.#directory = path.resolve(options.directory);
    this.#ledgerPath = path.join(this.#directory, "ledger.jsonl");
    this.#metaPath = path.join(this.#directory, "meta.json");
    this.#ackPath = path.join(this.#directory, "ack.json");
    this.#snapshotsDir = path.join(this.#directory, "snapshots");
    this.#flushDelayMs = Math.max(
      0,
      options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS,
    );
    this.#maxLedgerFileBytes = Math.max(
      MAX_LEDGER_LINE_BYTES * 2,
      options.maxLedgerFileBytes ?? DEFAULT_MAX_LEDGER_FILE_BYTES,
    );
    this.#staleChainMs = Math.max(
      1_000,
      options.staleChainMs ?? DEFAULT_STALE_CHAIN_MS,
    );
    this.#now = options.now ?? (() => Date.now());
    this.#onMilestoneReached = options.onMilestoneReached;
    this.#onFlushError = options.onFlushError;

    if (!options.disableStaleTimer) {
      const intervalMs = Math.max(
        1_000,
        options.staleSweepIntervalMs ?? DEFAULT_STALE_SWEEP_INTERVAL_MS,
      );
      this.#staleTimer = setInterval(() => {
        this.sweepStale();
      }, intervalMs);
      this.#staleTimer.unref?.();
    }
  }

  get directory(): string {
    return this.#directory;
  }

  get ledgerPath(): string {
    return this.#ledgerPath;
  }

  get metaPath(): string {
    return this.#metaPath;
  }

  get ackPath(): string {
    return this.#ackPath;
  }

  get snapshotsDir(): string {
    return this.#snapshotsDir;
  }

  get openChainCount(): number {
    return this.#openChains.size;
  }

  hasOpenChain(key: string): boolean {
    return this.#openChains.has(key);
  }

  /**
   * Starts a new open chain for `key`. If an unclosed chain already exists
   * under `key`, settles the previous chain honestly with `?` before opening.
   */
  begin(key: string, root: string = "turn", meta?: RearviewPrivateMeta): void {
    if (!key) return;
    if (this.#openChains.has(key)) {
      this.end(key, MARK_UNKNOWN);
    }
    const safeRoot: RearviewRootWaypoint = isRootWaypoint(root) ? root : "turn";
    const chain: OpenChain = {
      key,
      startedAtMs: this.#now(),
      waypoints: [{ name: safeRoot, mark: MARK_OK }],
      waypointIndex: new Map([[safeRoot, 0]]),
      pendingCalls: new Map(),
      pendingCountByWaypoint: new Map(),
      everErroredWaypoints: new Set(),
      explicitUnknownWaypoints: new Set(),
      providerObserved: false,
      privateMeta: sanitizePrivateMeta(meta),
    };
    this.#openChains.set(key, chain);
  }

  /** Updates optional private local navigation metadata on an open chain. */
  mergePrivateMeta(key: string, patch: RearviewPrivateMeta): void {
    const chain = this.#openChains.get(key);
    if (!chain) return;
    const merged = sanitizePrivateMeta({
      ...chain.privateMeta,
      ...patch,
    });
    chain.privateMeta = merged;
  }

  /**
   * Records a waypoint visit with strict fail-closed vocabulary validation
   * and monotonic downgrade (`✓ -> ? -> !`). Unknown waypoint names are
   * silently dropped.
   */
  visit(key: string, waypoint: unknown, mark: RearviewMark = MARK_OK): void {
    if (!isValidWaypoint(waypoint)) return;
    if (!isValidMark(mark)) return;
    const chain = this.#openChains.get(key);
    if (!chain) return;

    if (mark === MARK_ERROR) {
      chain.everErroredWaypoints.add(waypoint);
    } else if (mark === MARK_UNKNOWN) {
      chain.explicitUnknownWaypoints.add(waypoint);
    }

    this.#applyWaypointMark(chain, waypoint, mark);
  }

  /**
   * Records `tool.called`: collapses tool name onto closed vocabulary, records
   * `?` first (never assuming success), and tracks pending call ownership.
   */
  toolCalled(
    key: string,
    callId: string,
    toolName: unknown,
  ): LingerWaypoint | undefined {
    const chain = this.#openChains.get(key);
    if (!chain) return undefined;
    const pending = callId ? chain.pendingCalls.get(callId) : undefined;
    if (pending !== undefined) return pending;
    const waypoint = toolToWaypoint(toolName);
    const normalizedCallId = callId || `anon_${chain.pendingCalls.size + 1}`;
    chain.pendingCalls.set(normalizedCallId, waypoint);
    chain.pendingCountByWaypoint.set(
      waypoint,
      (chain.pendingCountByWaypoint.get(waypoint) ?? 0) + 1,
    );
    this.#applyWaypointMark(chain, waypoint, MARK_UNKNOWN);
    return waypoint;
  }

  /**
   * Records `tool.returned`:
   * - `isError === true` permanently downgrades waypoint to `!`.
   * - `isError === false` resolves `?` to `✓` ONLY when this call was the sole
   *   remaining pending call on that waypoint, `!` has never occurred on it,
   *   and no non-tool explicit `?` was recorded on it.
   */
  toolReturned(
    key: string,
    callId: string,
    toolName: unknown,
    isError: boolean,
  ): void {
    const chain = this.#openChains.get(key);
    if (!chain) return;

    const trackedWaypoint = callId ? chain.pendingCalls.get(callId) : undefined;
    const waypoint = trackedWaypoint ?? toolToWaypoint(toolName);
    if (trackedWaypoint !== undefined) {
      chain.pendingCalls.delete(callId);
      const remaining = Math.max(
        0,
        (chain.pendingCountByWaypoint.get(waypoint) ?? 1) - 1,
      );
      if (remaining === 0) {
        chain.pendingCountByWaypoint.delete(waypoint);
      } else {
        chain.pendingCountByWaypoint.set(waypoint, remaining);
      }
    }

    if (isError) {
      chain.everErroredWaypoints.add(waypoint);
      this.#applyWaypointMark(chain, waypoint, MARK_ERROR);
      return;
    }

    const existingIndex = chain.waypointIndex.get(waypoint);
    if (existingIndex === undefined) {
      // Tool returned without a preceding tool.called; record honest receipt.
      this.#applyWaypointMark(chain, waypoint, MARK_OK);
      return;
    }
    const remainingPending = chain.pendingCountByWaypoint.get(waypoint) ?? 0;
    if (
      trackedWaypoint !== undefined &&
      remainingPending === 0 &&
      !chain.everErroredWaypoints.has(waypoint) &&
      !chain.explicitUnknownWaypoints.has(waypoint) &&
      chain.waypoints[existingIndex]!.mark === MARK_UNKNOWN
    ) {
      chain.waypoints[existingIndex]!.mark = MARK_OK;
    }
  }

  modelResponded(key: string, isError = false): void {
    const chain = this.#openChains.get(key);
    if (!chain) return;
    if (!isError) {
      chain.providerObserved = true;
    } else {
      chain.everErroredWaypoints.add("provider");
    }
    this.#applyWaypointMark(chain, "provider", isError ? MARK_ERROR : MARK_OK);
  }

  hasObservedProvider(key: string): boolean {
    return this.#openChains.get(key)?.providerObserved === true;
  }

  settleOpenAsUnknown(key: string): RearviewLedgerRecord | undefined {
    if (!this.#openChains.has(key)) return undefined;
    return this.end(key, MARK_UNKNOWN);
  }

  /** Closes an open chain with its terminal receipt and queues a batched write. */
  end(key: string, mark: RearviewMark): RearviewLedgerRecord | undefined {
    const chain = this.#openChains.get(key);
    if (!chain) return undefined;
    this.#openChains.delete(key);

    const safeMark: RearviewMark = isValidMark(mark) ? mark : MARK_UNKNOWN;
    const chainText = formatChain(chain.waypoints);
    if (!REARVIEW_CHAIN_REGEX.test(chainText)) return undefined;

    const record: RearviewLedgerRecord = {
      i: generateRearviewId(),
      t: formatUtcMinute(this.#now()),
      c: chainText,
      m: safeMark,
      ...(chain.privateMeta ? { x: chain.privateMeta } : {}),
    };
    const serialized = serializeBoundedLedgerLine(record);
    this.#pendingLines.push(serialized);
    this.#scheduleFlush();
    return record;
  }

  /** Settles any open chain older than `staleChainMs` honestly as `?`. */
  sweepStale(): number {
    const cutoff = this.#now() - this.#staleChainMs;
    const staleKeys: string[] = [];
    for (const [key, chain] of this.#openChains.entries()) {
      if (chain.startedAtMs <= cutoff) {
        staleKeys.push(key);
      }
    }
    for (const key of staleKeys) {
      this.end(key, MARK_UNKNOWN);
    }
    return staleKeys.length;
  }

  /**
   * Flushes all buffered JSONL lines and atomically updates `meta.json`.
   * Single-writer invariant: `flush()` ONLY writes `meta.json` (`{ count,
   * lastMilestone }`) and NEVER touches `ack.json`. If appending fails, the
   * unsent batch is re-prepended (bounded to `MAX_PENDING_LINES`) instead of
   * being silently dropped.
   */
  async flush(): Promise<void> {
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    const batch = this.#pendingLines.splice(0);
    if (batch.length === 0) {
      await this.#flushChain;
      return;
    }

    const work = async () => {
      const payload = `${batch.join("\n")}\n`;
      const payloadBytes = Buffer.byteLength(payload, "utf8");
      let appendedToLedger = false;
      try {
        await ensurePrivateDir(this.#directory);
        await this.#maybeRolloverLedger(payloadBytes);
        await appendConfinedFile(this.#ledgerPath, payload, LEDGER_IO_OPTS);
        appendedToLedger = true;

        const diskMeta = await this.#readDiskMetaFile();
        const nextCount = diskMeta.count + batch.length;
        const computedMilestone = milestoneForCount(nextCount);
        const nextLastMilestone = Math.max(
          diskMeta.lastMilestone,
          computedMilestone,
        );
        await writeConfinedFileAtomic(
          this.#metaPath,
          `${JSON.stringify({ count: nextCount, lastMilestone: nextLastMilestone })}\n`,
          LEDGER_IO_OPTS,
        );
        if (nextLastMilestone > diskMeta.lastMilestone) {
          this.#onMilestoneReached?.(nextLastMilestone, nextCount);
        }
      } catch (error) {
        let droppedCount = 0;
        if (!appendedToLedger) {
          const combined = [...batch, ...this.#pendingLines];
          droppedCount = Math.max(0, combined.length - MAX_PENDING_LINES);
          this.#pendingLines =
            droppedCount > 0 ? combined.slice(droppedCount) : combined;
        }
        const nowMs = this.#now();
        if (nowMs - this.#lastFlushErrorAtMs >= FLUSH_ERROR_THROTTLE_MS) {
          this.#lastFlushErrorAtMs = nowMs;
          this.#onFlushError?.(error, droppedCount);
        }
        throw error;
      }
    };

    const next = this.#flushChain.then(work, work);
    this.#flushChain = next.catch(() => undefined);
    await next;
  }

  async #readDiskMetaFile(): Promise<DiskMetaFile> {
    try {
      const { content } = await readConfinedRegularFile(this.#metaPath, {
        maxBytes: MAX_REARVIEW_META_BYTES,
        label: "Rearview metadata",
      });
      return normalizeDiskMeta(JSON.parse(content));
    } catch {
      return { count: 0, lastMilestone: 0, legacyAckedMilestone: 0 };
    }
  }

  async #readAckFile(): Promise<number> {
    try {
      const { content } = await readConfinedRegularFile(this.#ackPath, {
        maxBytes: MAX_REARVIEW_META_BYTES,
        label: "Rearview ack",
      });
      return normalizeAckFile(JSON.parse(content));
    } catch {
      return 0;
    }
  }

  async readMeta(): Promise<RearviewMeta> {
    const [diskMeta, ackedFromFile] = await Promise.all([
      this.#readDiskMetaFile(),
      this.#readAckFile(),
    ]);
    return {
      count: diskMeta.count,
      lastMilestone: diskMeta.lastMilestone,
      ackedMilestone: Math.max(ackedFromFile, diskMeta.legacyAckedMilestone),
    };
  }

  async ack(milestone?: number): Promise<RearviewMeta> {
    await this.flush();
    const current = await this.readMeta();
    const requested =
      typeof milestone === "number" &&
      Number.isFinite(milestone) &&
      milestone >= 0
        ? Math.min(Math.floor(milestone), MAX_REARVIEW_MILESTONE)
        : current.lastMilestone;
    const clampedTarget = Math.min(requested, current.lastMilestone);
    const ackedMilestone = Math.max(current.ackedMilestone, clampedTarget);
    await writeConfinedFileAtomic(
      this.#ackPath,
      `${JSON.stringify({ ackedMilestone })}\n`,
      LEDGER_IO_OPTS,
    );
    return {
      count: current.count,
      lastMilestone: current.lastMilestone,
      ackedMilestone,
    };
  }

  async readAllChronological(): Promise<RearviewLedgerRecord[]> {
    await this.flush();
    let pinnedDir;
    try {
      pinnedDir = await pinParentDir(this.#directory, "Rearview ledger");
    } catch {
      return [];
    }
    const files = await this.#orderedLedgerFiles();
    const maxReadBytes =
      Math.max(this.#maxLedgerFileBytes, DEFAULT_MAX_LEDGER_FILE_BYTES) +
      MAX_LEDGER_LINE_BYTES * MAX_PENDING_LINES;
    const records: RearviewLedgerRecord[] = [];
    for (const filePath of files) {
      let text: string;
      try {
        text = (
          await readConfinedRegularFile(filePath, {
            maxBytes: maxReadBytes,
            label: "Rearview ledger",
            pinnedParent: pinnedDir,
          })
        ).content;
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        const parsed = parseLedgerLine(line);
        if (parsed) records.push(parsed);
      }
    }
    return records;
  }

  async readEntries(
    options: RearviewReadEntriesOptions = {},
  ): Promise<RearviewLedgerRecord[]> {
    const all = await this.readAllChronological();
    const filter = options.filter ?? "all";
    const query = options.query?.trim().toLowerCase() ?? "";

    const filtered: RearviewLedgerRecord[] = [];
    // Return newest-first for UI inspection and @rearview pickers.
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const record = all[index]!;
      if (filter === "issues") {
        if (record.m !== MARK_ERROR && record.m !== MARK_UNKNOWN) continue;
      } else if (filter !== "all") {
        if (record.m !== filter) continue;
      }
      if (query) {
        const haystack =
          `${record.i} ${record.t} ${record.c} ${record.m}`.toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      filtered.push(record);
    }

    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit =
      options.limit === undefined
        ? filtered.length
        : Math.max(0, Math.floor(options.limit));
    return filtered.slice(offset, offset + limit);
  }

  async getEntryById(id: string): Promise<RearviewLedgerRecord | null> {
    if (!REARVIEW_ID_REGEX.test(id)) return null;
    const all = await this.readAllChronological();
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (all[index]!.i === id) return all[index]!;
    }
    return null;
  }

  async stats(): Promise<RearviewStats> {
    const all = await this.readAllChronological();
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

    for (const record of all) {
      byMark[record.m] += 1;
      const steps = parseChainSteps(record.c);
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

  async status(): Promise<RearviewStatus> {
    const [meta, stats] = await Promise.all([this.readMeta(), this.stats()]);
    const effectiveCount = Math.max(meta.count, stats.total);
    const lastMilestone = Math.max(
      meta.lastMilestone,
      milestoneForCount(effectiveCount),
    );
    return {
      available: true,
      count: effectiveCount,
      lastMilestone,
      ackedMilestone: meta.ackedMilestone,
      pendingMilestoneAck: lastMilestone > meta.ackedMilestone,
      okCount: stats.byMark[MARK_OK],
      errorCount: stats.byMark[MARK_ERROR],
      unknownCount: stats.byMark[MARK_UNKNOWN],
      snapshotsDir: this.#snapshotsDir,
    };
  }

  /**
   * Exports strictly the 4 public columns (`t`, `i`, `c`, `m`) in chronological
   * order with a 3-line plain-text header. Private `x` metadata NEVER leaves
   * `ledger.jsonl`. Automatically acknowledges any pending milestone dot.
   */
  async freeze(
    options: RearviewFreezeOptions = {},
  ): Promise<RearviewFreezeResult> {
    const filter = options.filter === "issues" ? "issues" : "all";
    const all = await this.readAllChronological();
    const selected =
      filter === "issues"
        ? all.filter(
            (record) => record.m === MARK_ERROR || record.m === MARK_UNKNOWN,
          )
        : all;

    const nowMs = this.#now();
    const header = [
      "# LingerX Rearview Public Trail Snapshot",
      "# Public columns only: UTC_MINUTE ID CHAIN RECEIPT (no prompts, paths, identities, or room pointers)",
      `# Filter: ${filter} | Entries: ${selected.length} | Exported: ${formatUtcMinute(nowMs)}`,
    ];
    const dataLines = selected.map(
      (record) => `${record.t} ${record.i} ${record.c} ${record.m}`,
    );
    const allLines = [...header, ...dataLines];
    const content = `${allLines.join("\n")}\n`;

    const token = randomBytes(4).toString("hex");
    const filename = `rearview-${formatUtcDateMinuteCompact(nowMs)}-${token}.txt`;
    const filePath = path.join(this.#snapshotsDir, filename);

    await writeConfinedFileAtomic(filePath, content, LEDGER_IO_OPTS);
    await this.ack();

    return {
      path: filePath,
      filename,
      lineCount: selected.length,
      previewLines: allLines.slice(0, 20),
      content,
      filter,
    };
  }

  async diff(idA: string, idB: string): Promise<RearviewDiffResult | null> {
    const [leftRecord, rightRecord] = await Promise.all([
      this.getEntryById(idA),
      this.getEntryById(idB),
    ]);
    if (!leftRecord || !rightRecord) return null;

    const leftSteps = new Map(
      parseChainSteps(leftRecord.c).map((step) => [step.name, step.mark]),
    );
    const rightSteps = new Map(
      parseChainSteps(rightRecord.c).map((step) => [step.name, step.mark]),
    );

    const addedWaypoints: string[] = [];
    const removedWaypoints: string[] = [];
    const markChanges: {
      readonly waypoint: string;
      readonly leftMark: RearviewMark;
      readonly rightMark: RearviewMark;
    }[] = [];

    for (const [name, rightMark] of rightSteps.entries()) {
      const leftMark = leftSteps.get(name);
      if (leftMark === undefined) {
        addedWaypoints.push(name);
      } else if (leftMark !== rightMark) {
        markChanges.push({ waypoint: name, leftMark, rightMark });
      }
    }
    for (const name of leftSteps.keys()) {
      if (!rightSteps.has(name)) {
        removedWaypoints.push(name);
      }
    }

    return {
      left: toPublicRecord(leftRecord),
      right: toPublicRecord(rightRecord),
      sameChain: leftRecord.c === rightRecord.c,
      addedWaypoints,
      removedWaypoints,
      markChanges,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#staleTimer) {
      clearInterval(this.#staleTimer);
      this.#staleTimer = undefined;
    }
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    // Settle any still-open chains honestly as unknown on process shutdown.
    for (const key of [...this.#openChains.keys()]) {
      this.end(key, MARK_UNKNOWN);
    }
    await this.flush();
  }

  #applyWaypointMark(
    chain: OpenChain,
    waypoint: LingerWaypoint,
    mark: RearviewMark,
  ): void {
    const existingIndex = chain.waypointIndex.get(waypoint);
    if (existingIndex === undefined) {
      chain.waypointIndex.set(waypoint, chain.waypoints.length);
      chain.waypoints.push({ name: waypoint, mark });
      return;
    }
    const existing = chain.waypoints[existingIndex]!;
    if (MARK_RANK[mark] > MARK_RANK[existing.mark]) {
      existing.mark = mark;
    }
  }

  #scheduleFlush(): void {
    if (this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      void this.flush().catch(() => undefined);
    }, this.#flushDelayMs);
    this.#flushTimer.unref?.();
  }

  async #maybeRolloverLedger(incomingBytes: number): Promise<void> {
    let size: number;
    try {
      const info = await lstat(this.#ledgerPath, { bigint: true });
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) return;
      size = Number(info.size);
    } catch {
      return;
    }
    if (size + incomingBytes <= this.#maxLedgerFileBytes) return;

    const ym = formatUtcYearMonth(this.#now());
    let archiveName = `ledger-${ym}.jsonl`;
    const baseExists = await lstat(path.join(this.#directory, archiveName))
      .then(() => true)
      .catch(() => false);
    if (baseExists) {
      const existingNames = await readdir(this.#directory).catch(
        () => [] as string[],
      );
      let maxSeq = 0;
      const monthSeqRegex = new RegExp(`^ledger-${ym}-(\\d+)\\.jsonl$`);
      for (const name of existingNames) {
        const match = monthSeqRegex.exec(name);
        if (match) {
          const parsed = Number.parseInt(match[1]!, 10);
          if (Number.isFinite(parsed) && parsed > maxSeq) maxSeq = parsed;
        }
      }
      for (let seq = maxSeq + 1; ; seq += 1) {
        const candidate = `ledger-${ym}-${String(seq).padStart(4, "0")}.jsonl`;
        const exists = await lstat(path.join(this.#directory, candidate))
          .then(() => true)
          .catch(() => false);
        if (!exists) {
          archiveName = candidate;
          break;
        }
      }
    }
    await renameConfinedSiblingFile(
      this.#ledgerPath,
      archiveName,
      "Rearview ledger",
    ).catch(() => undefined);
  }

  async #orderedLedgerFiles(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.#directory);
    } catch {
      return [];
    }
    const archives = entries
      .filter((name) => ARCHIVE_FILE_REGEX.test(name))
      .sort(compareArchiveFilenames)
      .slice(-MAX_READ_ARCHIVE_FILES)
      .map((name) => path.join(this.#directory, name));
    if (entries.includes("ledger.jsonl")) {
      archives.push(this.#ledgerPath);
    }
    return archives;
  }
}
