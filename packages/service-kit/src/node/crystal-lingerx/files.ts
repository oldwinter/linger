// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isNodeError } from "../../index.js";
import { sha256Hex } from "../../node.js";
import {
  materialTag,
  normalizeConfig,
  type Budget,
  type Bundle,
  type Crystal,
  type Material,
} from "../../crystal-lingerx.js";

export interface Occurrence {
  anchorId: string;
  roomId: string;
  at: number;
  excerpt: string;
}
export interface Term {
  name: string;
  stage: "latent" | "contour" | "nucleus";
  occurrences: Occurrence[];
  crystalId?: string;
}
export interface Scope {
  accountId: string;
  tenantId: string;
}
export const scopeKey = ({ accountId, tenantId }: Scope) => {
  if (
    !accountId.trim() ||
    !tenantId.trim() ||
    accountId.includes(":") ||
    tenantId.includes(":")
  )
    throw Error("invalid_scope");
  return sha256Hex(accountId + ":" + tenantId).slice(0, 16);
};
export function crystalDirectory(root: string, scope: Scope) {
  return join(root, scopeKey(scope));
}
function read(file: string) {
  try {
    if (!lstatSync(file).isFile()) throw Error("invalid_file");
    return readFileSync(file, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return;
    throw error;
  }
}
function atomic(file: string, text: string) {
  const tmp = file + "." + randomUUID();
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
// Fixed on-disk row and byte budgets per scope to keep local ledgers bounded.
export const MAX_TERMS_ROWS = 5_000;
export const MAX_TERMS_BYTES = 4 * 1024 * 1024;
export const MAX_MATERIALS_BYTES = 8 * 1024 * 1024;
export const MAX_PROCESSED_ANCHORS = 50_000;
export const PROCESSED_ANCHORS_COMPACT_TRIGGER = 55_000;
export const MATERIALS_COMPACT_WATERMARK = 0.8;

export interface CrystalStoreLimits {
  readonly maxTermsRows?: number;
  readonly maxTermsBytes?: number;
  readonly maxMaterialsBytes?: number;
}

const VALID_MATERIAL_SOURCES: Record<Material["source"], true> = {
  historical: true,
  "auto-lexical": true,
  "auto-semantic": true,
  manual: true,
};

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const prop of Object.keys(value)) {
    if (prop === "__proto__" || prop === "constructor" || prop === "prototype")
      return false;
  }
  return true;
}

function parseMaterial(value: unknown): Material | undefined {
  if (!isSafePlainRecord(value)) return undefined;
  if (
    typeof value.crystalId !== "string" ||
    !value.crystalId ||
    (value.kind !== "turn" && value.kind !== "note") ||
    typeof value.refHash !== "string" ||
    !value.refHash ||
    typeof value.at !== "number" ||
    !Number.isFinite(value.at) ||
    typeof value.excerpt !== "string" ||
    typeof value.source !== "string" ||
    !Object.hasOwn(VALID_MATERIAL_SOURCES, value.source)
  )
    return undefined;
  if (value.roomId !== undefined && typeof value.roomId !== "string")
    return undefined;
  if (value.messageId !== undefined && typeof value.messageId !== "string")
    return undefined;
  return {
    crystalId: value.crystalId,
    kind: value.kind,
    refHash: value.refHash,
    at: value.at,
    excerpt: value.excerpt,
    source: value.source as Material["source"],
    ...(typeof value.roomId === "string" ? { roomId: value.roomId } : {}),
    ...(typeof value.messageId === "string"
      ? { messageId: value.messageId }
      : {}),
  };
}

interface Tombstone {
  type: "tombstone";
  removed: string;
}

function parseTombstone(value: unknown): Tombstone | undefined {
  if (!isSafePlainRecord(value)) return undefined;
  if (
    typeof value.removed !== "string" ||
    !value.removed ||
    "crystalId" in value ||
    "kind" in value
  )
    return undefined;
  const keys = Object.keys(value);
  const isLegacy = keys.length === 1 && keys[0] === "removed";
  const isTyped =
    keys.length === 2 && value.type === "tombstone" && keys.includes("removed");
  return isLegacy || isTyped
    ? { type: "tombstone", removed: value.removed }
    : undefined;
}

type MaterialLedgerRow =
  | { entry: "material"; material: Material }
  | { entry: "tombstone"; removed: string };

function parseMaterialLedgerRow(value: unknown): MaterialLedgerRow | undefined {
  // Always validate as a Material before checking Tombstone so a material row
  // with an extraneous `removed` property is never misclassified as deleted.
  const material = parseMaterial(value);
  if (material) return { entry: "material", material };
  const tombstone = parseTombstone(value);
  if (tombstone) return { entry: "tombstone", removed: tombstone.removed };
  return undefined;
}

function appendMany(file: string, items: readonly unknown[]) {
  if (!items.length) return;
  if (existsSync(file) && !lstatSync(file).isFile())
    throw Error("invalid_file");
  appendFileSync(
    file,
    items.map((item) => JSON.stringify(item) + "\n").join(""),
    { mode: 0o600 },
  );
}

interface FileStamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface AnchorCache {
  stamp: FileStamp | null;
  seen: Set<string>;
  lineCount: number;
}

function readFileStamp(file: string): FileStamp | null {
  let st: BigIntStats;
  try {
    st = lstatSync(file, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return null;
    throw error;
  }
  if (!st.isFile()) throw Error("invalid_file");
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

function sameFileStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function parseAnchorHash(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 128
    ? value
    : undefined;
}

interface ReplayResult<T> {
  rows: T[];
  needsRepair: boolean;
  rawBytes: number;
}

// Strictly read-only: never mutate disk on read paths. Torn or corrupted lines
// are ignored in memory and repaired atomically on the next locked write path.
function replay<T>(
  file: string,
  parse: (value: unknown) => T | undefined,
): ReplayResult<T> {
  const raw = read(file);
  if (raw === undefined || raw.length === 0)
    return { rows: [], needsRepair: false, rawBytes: 0 };
  const rawBytes = Buffer.byteLength(raw, "utf8");
  const endsWithNewline = raw.endsWith("\n");
  const lines = raw.split("\n");
  if (endsWithNewline) lines.pop();
  const rows: T[] = [];
  let needsRepair = !endsWithNewline;
  for (const line of lines) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      const item = parse(parsed);
      if (item !== undefined) rows.push(item);
      else needsRepair = true;
    } catch {
      needsRepair = true;
    }
  }
  return { rows, needsRepair, rawBytes };
}

function compact(file: string, values: unknown[]) {
  atomic(file, values.map((v) => JSON.stringify(v) + "\n").join(""));
}

function clampBudget(override: number | undefined, ceiling: number, floor = 1) {
  if (override === undefined || !Number.isFinite(override)) return ceiling;
  return Math.max(floor, Math.min(ceiling, Math.trunc(override)));
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function jsonBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitTermToBudget(term: Term, maxBytes: number): Term | undefined {
  // Reserve 2 bytes for the enclosing JSON array brackets `[]`.
  const maxItemBytes = maxBytes - 2;
  if (maxItemBytes <= 0) return undefined;
  if (jsonBytes(term) <= maxItemBytes) return term;
  const occurrences = Array.isArray(term.occurrences) ? term.occurrences : [];
  const bare: Term = { ...term, occurrences: [] };
  if (jsonBytes(bare) > maxItemBytes) return undefined;
  if (!occurrences.length) return bare;
  let lo = 0;
  let hi = occurrences.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate: Term = { ...term, occurrences: occurrences.slice(-mid) };
    if (jsonBytes(candidate) <= maxItemBytes) lo = mid;
    else hi = mid - 1;
  }
  return { ...term, occurrences: lo ? occurrences.slice(-lo) : [] };
}

function termArrayBytes(entries: { bytes: number }[]) {
  if (!entries.length) return 2;
  let total = 1;
  for (const entry of entries) total += entry.bytes + 1;
  return total;
}

export interface ReducedTerms {
  kept: Term[];
  evictedCrystalIds: Set<string>;
}

// Deterministically reduce terms to satisfy both `maxRows` and `maxBytes`.
// Eviction order:
// 1. Standalone rows that cannot fit within `maxBytes` even with empty occurrences
//    (oversized occurrence histories are trimmed to their newest fitting suffix first).
// 2. Coldest non-nucleus rows (latent 1-hit < latent repeated < contour).
// 3. Coldest nucleus rows not backed by a protected active (non-dormant) crystal.
// 4. Trimming oldest occurrences from remaining active nuclei (byte pressure).
// 5. Coldest remaining active nucleus rows deterministically until <= budget.
export function reduceTerms(
  terms: readonly Term[],
  crystals: readonly Crystal[],
  maxRows: number,
  maxBytes: number,
  unprotectedNames?: ReadonlySet<string>,
): ReducedTerms {
  const rowCap = Math.max(1, Math.trunc(maxRows));
  const byteCap = Math.max(2, Math.trunc(maxBytes));
  const activeCrystalIds = new Set(
    crystals.filter((c) => !c.dormant).map((c) => c.id),
  );
  const crystalUpdatedAt = new Map(crystals.map((c) => [c.id, c.updatedAt]));

  interface Entry {
    term: Term;
    bytes: number;
    bucket: 0 | 1 | 2;
    evicted: boolean;
  }

  const evictedCrystalIds = new Set<string>();
  const entries: Entry[] = [];
  for (const raw of terms) {
    const fitted = fitTermToBudget(raw, byteCap);
    if (!fitted) {
      if (raw.stage === "nucleus" && raw.crystalId)
        evictedCrystalIds.add(raw.crystalId);
      continue;
    }
    const isProtected =
      fitted.stage === "nucleus" &&
      Boolean(fitted.crystalId && activeCrystalIds.has(fitted.crystalId)) &&
      !unprotectedNames?.has(fitted.name);
    const bucket: 0 | 1 | 2 =
      fitted.stage !== "nucleus" ? 0 : isProtected ? 2 : 1;
    entries.push({
      term: fitted,
      bytes: jsonBytes(fitted),
      bucket,
      evicted: false,
    });
  }

  const rankOf = (t: Term) =>
    t.stage === "contour" ? 2 : Number(t.occurrences.length > 1);
  const firstSeen = (t: Term) => t.occurrences[0]?.at ?? 0;
  const lastSeen = (t: Term) => t.occurrences.at(-1)?.at ?? 0;
  const lastActivity = (t: Term) =>
    Math.max(
      lastSeen(t),
      t.crystalId ? (crystalUpdatedAt.get(t.crystalId) ?? 0) : 0,
    );

  const nonNucleus = entries
    .filter((e) => e.bucket === 0)
    .sort(
      (a, b) =>
        rankOf(a.term) - rankOf(b.term) ||
        lastSeen(a.term) - lastSeen(b.term) ||
        firstSeen(a.term) - firstSeen(b.term) ||
        compareText(a.term.name, b.term.name),
    );
  const evictableNucleus = entries
    .filter((e) => e.bucket === 1)
    .sort(
      (a, b) =>
        lastActivity(a.term) - lastActivity(b.term) ||
        firstSeen(a.term) - firstSeen(b.term) ||
        compareText(a.term.name, b.term.name),
    );
  const protectedNucleus = entries
    .filter((e) => e.bucket === 2)
    .sort(
      (a, b) =>
        lastActivity(a.term) - lastActivity(b.term) ||
        firstSeen(a.term) - firstSeen(b.term) ||
        compareText(a.term.name, b.term.name),
    );

  let remainingCount = entries.length;
  let totalBytes = termArrayBytes(entries);
  const evict = (entry: Entry) => {
    if (entry.evicted) return;
    entry.evicted = true;
    remainingCount--;
    totalBytes = remainingCount === 0 ? 2 : totalBytes - (entry.bytes + 1);
    if (entry.term.stage === "nucleus" && entry.term.crystalId)
      evictedCrystalIds.add(entry.term.crystalId);
  };

  let nonIdx = 0;
  let nucIdx = 0;
  let proIdx = 0;
  while (remainingCount > rowCap && nonIdx < nonNucleus.length)
    evict(nonNucleus[nonIdx++]!);
  while (remainingCount > rowCap && nucIdx < evictableNucleus.length)
    evict(evictableNucleus[nucIdx++]!);
  while (remainingCount > rowCap && proIdx < protectedNucleus.length)
    evict(protectedNucleus[proIdx++]!);

  while (totalBytes > byteCap && nonIdx < nonNucleus.length)
    evict(nonNucleus[nonIdx++]!);
  while (totalBytes > byteCap && nucIdx < evictableNucleus.length)
    evict(evictableNucleus[nucIdx++]!);

  if (remainingCount > 0 && totalBytes > byteCap) {
    const survivors = entries
      .filter((e) => !e.evicted && e.term.occurrences.length > 0)
      .sort(
        (a, b) =>
          b.term.occurrences.length - a.term.occurrences.length ||
          lastActivity(a.term) - lastActivity(b.term) ||
          compareText(a.term.name, b.term.name),
      );
    for (const entry of survivors) {
      if (totalBytes <= byteCap) break;
      let occ = entry.term.occurrences;
      let bytes = entry.bytes;
      while (occ.length > 0 && totalBytes > byteCap) {
        const drop = Math.max(1, Math.ceil(occ.length / 2));
        occ = occ.slice(drop);
        const nextTerm: Term = { ...entry.term, occurrences: occ };
        const after = jsonBytes(nextTerm);
        totalBytes -= bytes - after;
        bytes = after;
        entry.term = nextTerm;
        entry.bytes = after;
      }
    }
  }

  while (totalBytes > byteCap && proIdx < protectedNucleus.length)
    evict(protectedNucleus[proIdx++]!);

  const kept = entries.filter((e) => !e.evicted).map((e) => e.term);
  return { kept, evictedCrystalIds };
}

function fitNewestMaterials(
  rows: readonly Material[],
  maxBytes: number,
): { kept: Material[]; totalBytes: number; dropped: boolean } {
  const keptReversed: Material[] = [];
  let totalBytes = 0;
  let dropped = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const lineBytes = Buffer.byteLength(JSON.stringify(row) + "\n", "utf8");
    if (lineBytes > maxBytes) {
      dropped = true;
      continue;
    }
    if (totalBytes + lineBytes > maxBytes) {
      dropped = true;
      break;
    }
    keptReversed.push(row);
    totalBytes += lineBytes;
  }
  keptReversed.reverse();
  return { kept: keptReversed, totalBytes, dropped };
}

function trimNewestMaterialsToWatermark(
  rows: readonly Material[],
  targetBytes: number,
): Material[] {
  const keptReversed: Material[] = [];
  let totalBytes = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const lineBytes = Buffer.byteLength(JSON.stringify(row) + "\n", "utf8");
    if (totalBytes + lineBytes > targetBytes) break;
    keptReversed.push(row);
    totalBytes += lineBytes;
  }
  keptReversed.reverse();
  return keptReversed;
}

const key = (m: Material) => m.crystalId + "/" + materialTag(m);

const STALE_LOCK_MS = 30_000;
function abandoned(contents: string) {
  const pid = Number(contents);
  if (
    !/^\d+$/.test(contents) ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    pid > 0x7fffffff
  )
    return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return isNodeError(err, "ESRCH");
  }
}

// Two processes may observe the same dead owner. Never unlink by the shared
// name after a stale read. Check both identity and owner after moving the file.
function recoverAbandonedLock(lock: string) {
  const stale = lock + ".stale." + randomUUID();
  try {
    const before = lstatSync(lock);
    if (!before.isFile() || Date.now() - before.mtimeMs < STALE_LOCK_MS) return;
    const contents = read(lock);
    if (contents === undefined || !abandoned(contents)) return;
    if (lstatSync(lock).ino !== before.ino) return;
    renameSync(lock, stale);
    const moved = lstatSync(stale);
    if (
      moved.ino !== before.ino ||
      moved.mtimeMs !== before.mtimeMs ||
      read(stale) !== contents ||
      !abandoned(contents)
    ) {
      // A replacement won the race. Restore it without overwriting a newer lock.
      linkSync(stale, lock);
    }
    rmSync(stale, { force: true });
  } catch (err) {
    if (!isNodeError(err, "ENOENT") && !isNodeError(err, "EEXIST")) throw err;
  }
}

// Desktop and the Agent live in separate processes. Link a fully written
// owner record atomically. Never await a model, network or UI under the lock.
export class CrystalStore {
  readonly dir: string;
  readonly maxTermsRows: number;
  readonly maxTermsBytes: number;
  readonly maxMaterialsBytes: number;
  private anchorCache: AnchorCache | undefined;
  constructor(root: string, scope: Scope, limits?: CrystalStoreLimits) {
    this.dir = crystalDirectory(root, scope);
    this.maxTermsRows = clampBudget(limits?.maxTermsRows, MAX_TERMS_ROWS);
    this.maxTermsBytes = clampBudget(limits?.maxTermsBytes, MAX_TERMS_BYTES, 2);
    this.maxMaterialsBytes = clampBudget(
      limits?.maxMaterialsBytes,
      MAX_MATERIALS_BYTES,
    );
  }
  read<T>(file: string, fallback: T): T {
    const raw = read(join(this.dir, file + ".json"));
    return raw === undefined ? fallback : (JSON.parse(raw) as T);
  }
  config() {
    return normalizeConfig(this.read<Partial<Budget>>("config", {}));
  }
  crystals() {
    return this.read<Crystal[]>("crystals", []);
  }
  terms() {
    return this.read<Term[]>("terms", []);
  }
  bundles() {
    return this.read<Bundle[]>("bundles", []);
  }
  save(file: "terms" | "config" | "crystals" | "bundles", value: unknown) {
    if (file === "terms" && Array.isArray(value)) {
      const terms = value as Term[];
      let text = JSON.stringify(terms);
      if (
        terms.length > this.maxTermsRows ||
        Buffer.byteLength(text, "utf8") > this.maxTermsBytes
      ) {
        let crystals: Crystal[];
        try {
          crystals = this.crystals();
        } catch {
          crystals = [];
        }
        const { kept } = reduceTerms(
          terms,
          crystals,
          this.maxTermsRows,
          this.maxTermsBytes,
        );
        text = JSON.stringify(kept);
      }
      atomic(join(this.dir, "terms.json"), text);
      return;
    }
    atomic(join(this.dir, file + ".json"), JSON.stringify(value));
  }
  async locked<T>(operation: () => T | Promise<T>): Promise<T> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.dir).isDirectory()) throw Error("invalid_scope");
    chmodSync(this.dir, 0o700);
    const lock = join(this.dir, "writer.lock"),
      ticket = lock + "." + randomUUID();
    writeFileSync(ticket, String(process.pid), { mode: 0o600, flag: "wx" });
    try {
      for (let i = 0; i < 200; i++) {
        try {
          linkSync(ticket, lock);
        } catch (error) {
          if (!isNodeError(error, "EEXIST")) throw error;
          recoverAbandonedLock(lock);
          await delay(10);
          continue;
        }
        try {
          return await operation();
        } finally {
          // A recovered or externally replaced path is no longer our ticket.
          const current = lstatSync(lock, { throwIfNoEntry: false });
          if (current && current.ino === lstatSync(ticket).ino)
            rmSync(lock, { force: true });
        }
      }
      throw Error("store_busy");
    } finally {
      rmSync(ticket, { force: true });
    }
  }
  claim(ids: string[]) {
    const file = join(this.dir, "processed-anchors.jsonl");
    const cached = this.anchorCache;
    // Drop cached state up front so any stat/replay/write error never leaves stale entries.
    this.anchorCache = undefined;
    const currentStamp = readFileStamp(file);
    const cacheHit = Boolean(
      cached && sameFileStamp(cached.stamp, currentStamp),
    );
    let seen: Set<string>;
    let lineCount: number;
    let needsRepair = false;
    if (cacheHit && cached) {
      seen = cached.seen;
      lineCount = cached.lineCount;
    } else if (currentStamp === null) {
      seen = new Set();
      lineCount = 0;
    } else {
      const replayed = replay(file, parseAnchorHash);
      seen = new Set(replayed.rows);
      lineCount = replayed.rows.length;
      needsRepair = replayed.needsRepair;
    }
    const fresh: string[] = [];
    const addedHashes: string[] = [];
    for (const id of ids) {
      const hash = sha256Hex(id).slice(0, 32);
      if (seen.has(hash)) continue;
      seen.add(hash);
      fresh.push(id);
      addedHashes.push(hash);
    }
    const nextLineCount = lineCount + addedHashes.length;
    let finalStamp = currentStamp;
    if (
      needsRepair ||
      seen.size > PROCESSED_ANCHORS_COMPACT_TRIGGER ||
      nextLineCount > PROCESSED_ANCHORS_COMPACT_TRIGGER
    ) {
      const retained =
        seen.size > MAX_PROCESSED_ANCHORS
          ? [...seen].slice(-MAX_PROCESSED_ANCHORS)
          : [...seen];
      compact(file, retained);
      seen = new Set(retained);
      lineCount = retained.length;
      finalStamp = readFileStamp(file);
    } else if (addedHashes.length > 0) {
      appendMany(file, addedHashes);
      lineCount = nextLineCount;
      finalStamp = readFileStamp(file);
    } else if (!cacheHit) {
      // Re-verify stat after replay() before caching a read-only miss.
      const afterStamp = readFileStamp(file);
      if (!sameFileStamp(currentStamp, afterStamp)) return fresh;
      finalStamp = afterStamp;
    }
    this.anchorCache = { stamp: finalStamp, seen, lineCount };
    return fresh;
  }
  private readMaterialsState() {
    const file = join(this.dir, "materials.jsonl");
    const { rows, needsRepair, rawBytes } = replay(
      file,
      parseMaterialLedgerRow,
    );
    const live = new Map<string, Material>();
    for (const row of rows) {
      if (row.entry === "tombstone") live.delete(row.removed);
      else live.set(key(row.material), row.material);
    }
    return { file, live, rawCount: rows.length, needsRepair, rawBytes };
  }
  materials() {
    return [...this.readMaterialsState().live.values()];
  }
  addMaterials(rows: Material[]) {
    const { file, live, rawCount, needsRepair, rawBytes } =
      this.readMaterialsState();
    const existingLive = [...live.values()];
    let liveBytes = 0;
    for (const item of existingLive)
      liveBytes += Buffer.byteLength(JSON.stringify(item) + "\n", "utf8");
    const accepted: Material[] = [];
    let addedBytes = 0;
    for (const rawRow of rows) {
      const row = parseMaterial(rawRow);
      if (!row) continue;
      const lineBytes = Buffer.byteLength(JSON.stringify(row) + "\n", "utf8");
      if (lineBytes > this.maxMaterialsBytes) continue;
      const rowKey = key(row);
      if (live.has(rowKey)) continue;
      live.set(rowKey, row);
      accepted.push(row);
      addedBytes += lineBytes;
    }
    const liveOverBudget =
      liveBytes > this.maxMaterialsBytes ||
      liveBytes + addedBytes > this.maxMaterialsBytes;
    const overBudget =
      liveOverBudget ||
      rawBytes > this.maxMaterialsBytes ||
      rawBytes + addedBytes > this.maxMaterialsBytes;
    const shouldCompact =
      overBudget || needsRepair || rawCount - existingLive.length >= 64;
    if (shouldCompact) {
      const allLive = [...live.values()];
      let { kept } = fitNewestMaterials(allLive, this.maxMaterialsBytes);
      if (liveOverBudget && kept.length > 0) {
        const lowWatermark = Math.floor(
          this.maxMaterialsBytes * MATERIALS_COMPACT_WATERMARK,
        );
        const incomingBytes = fitNewestMaterials(
          accepted,
          this.maxMaterialsBytes,
        ).totalBytes;
        const compactBudget = Math.min(
          this.maxMaterialsBytes,
          Math.max(lowWatermark, incomingBytes),
        );
        if (compactBudget < this.maxMaterialsBytes) {
          const trimmed = trimNewestMaterialsToWatermark(kept, compactBudget);
          kept = trimmed.length > 0 ? trimmed : kept.slice(-1);
        }
      }
      compact(file, kept);
      return;
    }
    appendMany(file, accepted);
  }
  removeMaterials(rows: readonly (Material | string)[]) {
    const { file, live, needsRepair, rawBytes } = this.readMaterialsState();
    const existingLive = [...live.values()];
    let liveBytes = 0;
    for (const item of existingLive)
      liveBytes += Buffer.byteLength(JSON.stringify(item) + "\n", "utf8");
    let removedAny = false;
    for (const target of rows) {
      if (typeof target === "string") {
        if (live.delete(target)) {
          removedAny = true;
          continue;
        }
        for (const [entryKey, item] of live) {
          if (item.crystalId === target || materialTag(item) === target) {
            live.delete(entryKey);
            removedAny = true;
          }
        }
      } else if (live.delete(key(target))) {
        removedAny = true;
      }
    }
    const overBudget =
      rawBytes > this.maxMaterialsBytes || liveBytes > this.maxMaterialsBytes;
    if (!removedAny && !overBudget && !needsRepair) return;
    // Atomically compact so erased excerpts and over-budget rows leave disk in one rename.
    const { kept } = fitNewestMaterials(
      [...live.values()],
      this.maxMaterialsBytes,
    );
    compact(file, kept);
  }
  relatedCrystals(id: string, materials = this.materials()) {
    const tags = new Set(
      materials.filter((m) => m.crystalId === id).map(materialTag),
    );
    const counts = new Map<string, number>();
    for (const m of materials)
      if (m.crystalId !== id && tags.has(materialTag(m)))
        counts.set(m.crystalId, (counts.get(m.crystalId) ?? 0) + 1);
    return this.crystals()
      .filter((c) => counts.has(c.id))
      .map((c) => ({ id: c.id, name: c.name, shared: counts.get(c.id)! }))
      .sort((a, b) => b.shared - a.shared || a.id.localeCompare(b.id));
  }
}
export function turnMaterial(
  id: string,
  o: Occurrence,
  source: Material["source"],
): Material {
  return {
    crystalId: id,
    kind: "turn",
    source,
    at: o.at,
    roomId: o.roomId,
    messageId: o.anchorId,
    excerpt: o.excerpt.slice(0, 160),
    refHash: sha256Hex(JSON.stringify([o.roomId, o.anchorId])).slice(0, 24),
  };
}
