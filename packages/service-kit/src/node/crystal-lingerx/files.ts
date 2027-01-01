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
// Fixed on-disk byte budgets per scope to keep local ledgers bounded.
export const MAX_TERMS_BYTES = 4 * 1024 * 1024;
export const MAX_MATERIALS_BYTES = 8 * 1024 * 1024;

export interface CrystalStoreLimits {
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

function append(file: string, item: unknown) {
  if (existsSync(file) && !lstatSync(file).isFile())
    throw Error("invalid_file");
  appendFileSync(file, JSON.stringify(item) + "\n", { mode: 0o600 });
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

function clampByteBudget(override: number | undefined, ceiling: number) {
  if (override === undefined || !Number.isFinite(override)) return ceiling;
  return Math.max(1, Math.min(ceiling, Math.trunc(override)));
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
  readonly maxTermsBytes: number;
  readonly maxMaterialsBytes: number;
  constructor(root: string, scope: Scope, limits?: CrystalStoreLimits) {
    this.dir = crystalDirectory(root, scope);
    this.maxTermsBytes = clampByteBudget(
      limits?.maxTermsBytes,
      MAX_TERMS_BYTES,
    );
    this.maxMaterialsBytes = clampByteBudget(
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
    const text = JSON.stringify(value);
    if (
      file === "terms" &&
      Buffer.byteLength(text, "utf8") > this.maxTermsBytes
    )
      return;
    atomic(join(this.dir, file + ".json"), text);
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
    const { rows, needsRepair } = replay(file, (value) =>
      typeof value === "string" && value.length > 0 && value.length <= 128
        ? value
        : undefined,
    );
    const seen = new Set(rows);
    const fresh: string[] = [];
    const addedHashes: string[] = [];
    for (const id of ids) {
      const hash = sha256Hex(id).slice(0, 32);
      if (seen.has(hash)) continue;
      seen.add(hash);
      fresh.push(id);
      addedHashes.push(hash);
    }
    if (needsRepair || seen.size > 50000)
      compact(file, [...seen].slice(-50000));
    else for (const hash of addedHashes) append(file, hash);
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
    if (!rows.length) return;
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
      const rowKey = key(row);
      if (live.has(rowKey)) continue;
      const lineBytes = Buffer.byteLength(JSON.stringify(row) + "\n", "utf8");
      if (liveBytes + addedBytes + lineBytes > this.maxMaterialsBytes) continue;
      live.set(rowKey, row);
      accepted.push(row);
      addedBytes += lineBytes;
    }
    const shouldCompact =
      needsRepair ||
      rawCount - existingLive.length >= 64 ||
      rawBytes + addedBytes > this.maxMaterialsBytes;
    if (shouldCompact) {
      if (
        accepted.length ||
        needsRepair ||
        rawCount - existingLive.length >= 64 ||
        (rawBytes > this.maxMaterialsBytes &&
          liveBytes <= this.maxMaterialsBytes)
      )
        compact(file, [...live.values()]);
      return;
    }
    for (const row of accepted) append(file, row);
  }
  removeMaterials(rows: Material[]) {
    if (!rows.length) return;
    const { file, live } = this.readMaterialsState();
    for (const m of rows) live.delete(key(m));
    // Atomically compact so erased excerpts are removed from disk in one rename.
    compact(file, [...live.values()]);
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
