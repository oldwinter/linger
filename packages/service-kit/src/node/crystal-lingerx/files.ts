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
function append(file: string, item: unknown) {
  if (existsSync(file) && !lstatSync(file).isFile())
    throw Error("invalid_file");
  appendFileSync(file, JSON.stringify(item) + "\n", { mode: 0o600 });
}
function replay<T>(file: string): T[] {
  const raw = read(file) ?? "";
  const lines = raw.split("\n");
  // Only a torn final append may be discarded.
  if (lines.pop()) atomic(file, lines.length ? lines.join("\n") + "\n" : "");
  return lines.filter(Boolean).map((line) => JSON.parse(line) as T);
}
function compact(file: string, values: unknown[]) {
  atomic(file, values.map((v) => JSON.stringify(v) + "\n").join(""));
}
interface Tombstone {
  removed: string;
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
  constructor(root: string, scope: Scope) {
    this.dir = crystalDirectory(root, scope);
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
    const seen = new Set(replay<string>(file));
    const fresh: string[] = [];
    for (const id of ids) {
      const hash = sha256Hex(id).slice(0, 32);
      if (seen.has(hash)) continue;
      seen.add(hash);
      fresh.push(id);
      append(file, hash);
    }
    if (seen.size > 50000) compact(file, [...seen].slice(-50000));
    return fresh;
  }
  materials() {
    const file = join(this.dir, "materials.jsonl");
    const rows = replay<Material | Tombstone>(file);
    const live = new Map<string, Material>();
    for (const row of rows) {
      if ("removed" in row) live.delete(row.removed);
      else live.set(key(row), row);
    }
    if (rows.length - live.size >= 64) compact(file, [...live.values()]);
    return [...live.values()];
  }
  addMaterials(rows: Material[]) {
    if (!rows.length) return;
    const seen = new Set(this.materials().map(key));
    for (const row of rows) {
      if (seen.has(key(row))) continue;
      append(join(this.dir, "materials.jsonl"), row);
      seen.add(key(row));
    }
  }
  removeMaterials(rows: Material[]) {
    const file = join(this.dir, "materials.jsonl");
    for (const m of rows) append(file, { removed: key(m) });
    // Erasure must also remove the old excerpt from disk.
    compact(file, this.materials());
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
