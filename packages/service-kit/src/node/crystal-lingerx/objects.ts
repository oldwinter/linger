// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../node.js";
import {
  CHECKLIST_SPECS,
  crystalNameKey,
  materialTag,
  normalizeConfig,
  validateChecklist,
  type Budget,
  type Checklist,
  type Crystal,
  type CrystalType,
  type Detail,
  type FieldName,
  type Material,
  type Overview,
  type Slot,
  type Summary,
} from "../../crystal-lingerx.js";
import { CrystalStore, turnMaterial } from "./files.js";

export const MAX_EXCERPT_CHARS = 160;
export const MAX_BUNDLE_MESSAGES = 32;

export class CrystalError extends Error {
  constructor(
    readonly code:
      | "duplicate_name"
      | "not_found"
      | "not_ready"
      | "slots_full"
      | "invalid"
      | "formal",
    readonly status = 409,
  ) {
    super(code);
  }
}
export function newCandidate(
  name: string,
  origin: Crystal["origin"],
  at: number,
): Crystal {
  return {
    id: "cry_" + randomUUID(),
    origin,
    name,
    stage: "candidate",
    type: "entity",
    slot: null,
    dormant: false,
    updatedAt: at,
    fields: {},
  };
}
const summary = ({
  id,
  name,
  stage,
  origin,
  slot,
  dormant,
  type,
}: Crystal): Summary => ({ id, name, stage, origin, slot, dormant, type });
export function sweepIdleNuclei(
  all: Crystal[],
  config: Budget,
  now = Date.now(),
) {
  let changed = false;
  for (const c of all)
    if (
      c.stage === "candidate" &&
      c.origin === "nucleus" &&
      !c.dormant &&
      now - c.updatedAt >= config.dormantDays * 86400000
    ) {
      c.dormant = true;
      changed = true;
    }
  return changed;
}
function assignSlot(all: Crystal[], c: Crystal, slot?: Slot | null) {
  if (c.origin !== "seed") throw new CrystalError("invalid", 400);
  const empty = ([1, 2, 3] as const).filter(
    (i) => !all.some((other) => other.id !== c.id && other.slot === i),
  );
  const wanted = slot === undefined ? empty[0] : slot;
  if (wanted !== null && (!wanted || !empty.includes(wanted)))
    throw new CrystalError("slots_full");
  c.slot = wanted;
  c.dormant = wanted === null;
}
function find(all: Crystal[], id: string) {
  const c = all.find((item) => item.id === id);
  if (!c) throw new CrystalError("not_found", 404);
  return c;
}
function tags(rows: Material[], id: string) {
  return new Set(rows.filter((r) => r.crystalId === id).map(materialTag));
}

// Each public operation executes within one CrystalStore.locked transaction.
export class CrystalObjects {
  constructor(readonly store: CrystalStore) {}
  overview(): Overview {
    const all = this.store.crystals();
    // Compute dormancy purely in memory; never write outside CrystalStore.locked().
    sweepIdleNuclei(all, this.store.config());
    const byId = new Map<string, Material[]>();
    for (const row of this.store.materials()) {
      const list = byId.get(row.crystalId) ?? [];
      list.push(row);
      byId.set(row.crystalId, list);
    }
    return {
      bundles: this.store.bundles(),
      contourCount: this.store.terms().filter((t) => t.stage === "contour")
        .length,
      crystals: all.map((c) => {
        const rows = byId.get(c.id) ?? [];
        const turns = rows.filter((r) => r.kind === "turn");
        const preview = rows.at(-1)?.excerpt;
        return {
          ...summary(c),
          turns: turns.length,
          days: new Set(turns.map((r) => Math.floor(r.at / 86400000))).size,
          ...(preview ? { preview } : {}),
          ready: validateChecklist(c, tags(rows, c.id)).ready,
        };
      }),
    };
  }
  search(query: string) {
    return this.store
      .crystals()
      .filter((c) => c.name.toLowerCase().includes(query.trim().toLowerCase()))
      .sort(
        (a, b) =>
          Number(b.stage === "formal") - Number(a.stage === "formal") ||
          b.updatedAt - a.updatedAt,
      )
      .slice(0, 12)
      .map(summary);
  }
  get(id: string): Detail {
    const c = find(this.store.crystals(), id),
      rows = this.store.materials();
    return {
      ...c,
      materials: rows.filter((r) => r.crystalId === id),
      related: this.store.relatedCrystals(id, rows),
    };
  }
  putConfig(patch: Partial<Budget>) {
    const config = normalizeConfig({ ...this.store.config(), ...patch });
    this.store.save("config", config);
    return config;
  }
  createBundle(roomId: string, messageIds: string[]) {
    const unique = [...new Set(messageIds)];
    if (unique.length > MAX_BUNDLE_MESSAGES)
      throw new CrystalError("invalid", 400);
    const bundle = {
      id: "bun_" + randomUUID(),
      roomId,
      messageIds: unique,
    };
    this.store.save("bundles", [...this.store.bundles().slice(-499), bundle]);
    return bundle;
  }
  createSeed(name: string, slot?: Slot | null) {
    if (!name.trim() || name.trim().length > 64 || /[\n\r[\]<>{}]/.test(name))
      throw new CrystalError("invalid", 400);
    const all = this.store.crystals();
    const key = crystalNameKey(name);
    if (!key) throw new CrystalError("invalid", 400);
    if (all.some((c) => crystalNameKey(c.name) === key))
      throw new CrystalError("duplicate_name");
    const c = newCandidate(name.trim(), "seed", Date.now());
    assignSlot(all, c, slot);
    const terms = this.store.terms();
    const others = terms.filter((t) => t.name !== key);
    if (others.length !== terms.length) this.store.save("terms", others);
    this.store.save("crystals", [...all, c]);
    return c;
  }
  private update(id: string, edit: (c: Crystal, all: Crystal[]) => void) {
    const all = this.store.crystals(),
      c = find(all, id);
    if (c.stage === "formal") throw new CrystalError("formal");
    edit(c, all);
    this.store.save("crystals", all);
    return c;
  }
  setSlot(id: string, slot: Slot | null) {
    return this.update(id, (c, all) => assignSlot(all, c, slot));
  }
  setDormant(id: string, dormant: boolean) {
    return this.update(id, (c, all) => {
      if (c.origin === "seed") assignSlot(all, c, dormant ? null : undefined);
      c.dormant = dormant;
      if (!dormant) c.updatedAt = Date.now();
    });
  }
  setType(id: string, type: CrystalType) {
    return this.update(id, (c) => {
      c.type = type;
      c.fields = Object.fromEntries(
        CHECKLIST_SPECS[type].flatMap((key) =>
          c.fields[key] ? [[key, c.fields[key]]] : [],
        ),
      );
    });
  }
  editChecklist(id: string, fields: Checklist) {
    return this.update(id, (c) => {
      const allowed: readonly FieldName[] = CHECKLIST_SPECS[c.type];
      const valid = tags(this.store.materials(), id);
      for (const name of Object.keys(fields) as FieldName[]) {
        const value = fields[name];
        if (
          !allowed.includes(name) ||
          !value ||
          value.sources.some((t) => !valid.has(t))
        )
          throw new CrystalError("invalid", 400);
        c.fields[name] = value;
      }
    });
  }
  addMaterial(id: string, input: { note: string } | { bundleId: string }) {
    this.update(id, (c) => {
      const at = Date.now();
      if ("note" in input) {
        const note = input.note.trim();
        if (!note) throw new CrystalError("invalid", 400);
        this.store.addMaterials([
          {
            crystalId: id,
            kind: "note",
            at,
            source: "manual",
            excerpt: note.slice(0, MAX_EXCERPT_CHARS),
            refHash: sha256Hex(note).slice(0, 24),
          },
        ]);
      } else {
        const b = this.store.bundles().find((b) => b.id === input.bundleId);
        if (!b) throw new CrystalError("not_found", 404);
        this.store.addMaterials(
          b.messageIds
            .slice(0, MAX_BUNDLE_MESSAGES)
            .map((anchorId) =>
              turnMaterial(
                id,
                { anchorId, roomId: b.roomId, at, excerpt: "" },
                "manual",
              ),
            ),
        );
      }
      c.updatedAt = at;
      if (c.origin === "nucleus") c.dormant = false;
    });
  }
  removeMaterial(id: string, tag: string) {
    this.update(id, (c) => {
      const removed = this.store
        .materials()
        .filter((m) => m.crystalId === id && materialTag(m) === tag);
      if (!removed.length) throw new CrystalError("not_found", 404);
      this.store.removeMaterials(removed);
      for (const field of Object.values(c.fields))
        field.sources = field.sources.filter((t) => t !== tag);
      const terms = this.store.terms();
      const term = terms.find((t) => t.crystalId === id);
      if (term) {
        term.occurrences = term.occurrences.filter(
          (o) =>
            !removed.some(
              (r) => r.messageId === o.anchorId && r.roomId === o.roomId,
            ),
        );
        this.store.save("terms", terms);
      }
    });
  }
  validate(id: string) {
    return validateChecklist(
      find(this.store.crystals(), id),
      tags(this.store.materials(), id),
    );
  }
  confirmFormal(id: string) {
    return this.update(id, (c) => {
      if (!validateChecklist(c, tags(this.store.materials(), id)).ready)
        throw new CrystalError("not_ready");
      c.stage = "formal";
      c.slot = null;
      c.dormant = false;
    });
  }
  cancelCrystallization(id: string) {
    const all = this.store.crystals();
    find(all, id);
    this.store.save(
      "crystals",
      all.filter((c) => c.id !== id),
    );
    this.store.save(
      "terms",
      this.store.terms().filter((t) => t.crystalId !== id),
    );
    this.store.removeMaterials(
      this.store.materials().filter((m) => m.crystalId === id),
    );
  }
}
