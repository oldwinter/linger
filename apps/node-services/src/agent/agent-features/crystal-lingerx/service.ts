// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  newCandidate,
  sweepIdleNuclei,
  turnMaterial,
  type CrystalStore,
  type Occurrence,
  type Term,
} from "@linger/service-kit/crystal-store";
import { crystalNameKey } from "@linger/service-kit/crystal-lingerx";
import type {
  Crystal,
  Gate,
  Material,
} from "@linger/service-kit/crystal-lingerx";
import { attachSeedMatches } from "./store.js";
export {
  THRESHOLDS,
  normalizeConfig,
} from "@linger/service-kit/crystal-lingerx";
export const GENERIC_TERMS = new Set([
  "\u8fd9\u4e2a",
  "\u90a3\u4e2a",
  "\u8fd9\u4e9b",
  "\u90a3\u4e9b",
  "\u4ec0\u4e48",
  "\u600e\u4e48",
  "\u4e3a\u4ec0\u4e48",
  "\u8c01",
  "\u6211\u4eec",
  "\u4f60\u4eec",
  "\u4ed6\u4eec",
  "\u81ea\u5df1",
  "\u65b9\u6848",
  "\u4ee3\u7801",
  "\u95ee\u9898",
  "\u65b9\u6cd5",
  "\u4e8b\u60c5",
  "\u7ed3\u679c",
  "\u4efb\u52a1",
  "\u9879\u76ee",
  "\u9700\u6c42",
  "\u5de5\u4f5c",
  "\u65f6\u95f4",
  "\u4eca\u5929",
  "\u660e\u5929",
  "\u6628\u5929",
  "\u73b0\u5728",
  "\u8fd9\u91cc",
  "\u90a3\u91cc",
  "\u4e4b\u524d",
  "\u4e4b\u540e",
  "\u7136\u540e",
  "\u8fd8\u662f",
  "\u9700\u8981",
  "\u53ef\u4ee5",
  "\u4e00\u4e2a",
  "\u6709\u4e2a",
  "\u8fd9\u662f",
  "\u90a3\u662f",
  "\u5e2e\u6211",
  "\u770b\u770b",
  "\u5185\u5bb9",
  "\u4fe1\u606f",
  "\u6587\u6863",
  "\u7cfb\u7edf",
  "\u529f\u80fd",
  "\u4e1c\u897f",
  "thing",
  "things",
  "code",
  "issue",
  "problem",
  "this",
  "that",
  "these",
  "those",
  "here",
  "there",
  "them",
  "they",
  "you",
  "your",
  "our",
  "help",
  "please",
  "what",
  "when",
  "where",
  "why",
  "how",
  "project",
  "plan",
  "solution",
  "work",
  "today",
  "tomorrow",
]);
export function normalizeTerm(raw: string) {
  const term = crystalNameKey(raw);
  const length = Array.from(term).length;
  return length >= 2 &&
    length <= 24 &&
    /\p{L}/u.test(term) &&
    !/[\r\n<>[\]{}]/.test(term) &&
    !GENERIC_TERMS.has(term)
    ? term
    : null;
}
export function meets(
  sets: { turns: number; threads: number; days: number },
  count: number,
  gate: Gate,
) {
  return (
    count >= gate.count &&
    sets.turns >= gate.turns &&
    Math.max(sets.threads, sets.days) >= gate.spread
  );
}
export function dispersion(rows: Occurrence[]) {
  return {
    turns: new Set(rows.map((o) => o.anchorId)).size,
    threads: new Set(rows.map((o) => o.roomId)).size,
    days: new Set(rows.map((o) => Math.floor(o.at / 86400000))).size,
  };
}
export function recordTermOccurrences(
  store: CrystalStore,
  turn: Occurrence,
  raw: string[],
) {
  const config = store.config();
  if (!config.passiveEnabled) return;
  const all = store.crystals(),
    terms = store.terms();
  const byName = new Map(all.map((c) => [crystalNameKey(c.name), c]));
  const rows: Material[] = [];
  let changed = sweepIdleNuclei(all, config, turn.at);
  for (const name of new Set(raw.map(normalizeTerm))) {
    if (!name) continue;
    const existing = byName.get(name);
    // A seed owns its name even while it is in the backpack.
    if (existing && (existing.origin === "seed" || existing.stage === "formal"))
      continue;
    let term: Term | undefined = terms.find((t) => t.name === name);
    if (!term) {
      term = existing
        ? { name, stage: "nucleus", crystalId: existing.id, occurrences: [] }
        : { name, stage: "latent", occurrences: [] };
      terms.push(term);
    }
    if (term.occurrences.some((o) => o.anchorId === turn.anchorId)) continue;
    const pointer = { ...turn, excerpt: turn.excerpt.slice(0, 160) };
    term.occurrences = [...term.occurrences.slice(-499), pointer];
    const sets = dispersion(term.occurrences);
    if (
      term.stage === "latent" &&
      meets(sets, term.occurrences.length, config.contour)
    )
      term.stage = "contour";
    if (
      term.stage === "contour" &&
      meets(sets, term.occurrences.length, config.nucleus)
    ) {
      const c = newCandidate(name, "nucleus", turn.at);
      term.stage = "nucleus";
      term.crystalId = c.id;
      all.push(c);
      changed = true;
      rows.push(
        ...term.occurrences.map((o) => turnMaterial(c.id, o, "historical")),
      );
    } else if (term.crystalId) {
      const c = all.find((c) => c.id === term.crystalId);
      if (c?.stage === "candidate") {
        c.dormant = false;
        c.updatedAt = turn.at;
        changed = true;
        rows.push(turnMaterial(c.id, turn, "historical"));
      }
    }
  }
  const { kept, evictedCrystalIds } = pruneTerms(
    terms,
    all,
    store.maxTermsBytes,
  );
  // Free evicted nucleus materials before appending so reclaimed budget is usable.
  if (evictedCrystalIds.size) {
    const staleMaterials = store
      .materials()
      .filter((m) => evictedCrystalIds.has(m.crystalId));
    if (staleMaterials.length) store.removeMaterials(staleMaterials);
  }
  store.addMaterials(rows);
  if (changed) store.save("crystals", all);
  store.save("terms", kept);
}

export const MAX_TERM_ROWS = 5_000;

function arraySerializedBytes(itemBytes: Map<Term, number>, rows: Term[]) {
  if (!rows.length) return 2;
  let total = 1;
  for (const row of rows) total += (itemBytes.get(row) ?? 0) + 1;
  return total;
}

// Cap all term rows (including nucleus) at MAX_TERM_ROWS and maxTermsBytes.
// Evict coldest non-nucleus rows first, then coldest nucleus rows not referenced
// by a non-dormant crystal (returning their crystalIds for in-lock material cleanup).
function pruneTerms(terms: Term[], crystals: Crystal[], maxTermsBytes: number) {
  const activeCrystalIds = new Set(
    crystals.filter((c) => !c.dormant).map((c) => c.id),
  );
  const crystalUpdatedAt = new Map(crystals.map((c) => [c.id, c.updatedAt]));
  const rankOf = (t: Term) =>
    t.stage === "contour" ? 2 : Number(t.occurrences.length > 1);
  const lastActivity = (t: Term) =>
    Math.max(
      t.occurrences.at(-1)?.at ?? 0,
      t.crystalId ? (crystalUpdatedAt.get(t.crystalId) ?? 0) : 0,
    );

  const nonNucleus = terms
    .filter((t) => t.stage !== "nucleus")
    .sort(
      (a, b) =>
        rankOf(a) - rankOf(b) ||
        (a.occurrences.at(-1)?.at ?? 0) - (b.occurrences.at(-1)?.at ?? 0) ||
        a.name.localeCompare(b.name),
    );
  const evictableNucleus = terms
    .filter(
      (t) =>
        t.stage === "nucleus" &&
        (!t.crystalId || !activeCrystalIds.has(t.crystalId)),
    )
    .sort(
      (a, b) =>
        lastActivity(a) - lastActivity(b) || a.name.localeCompare(b.name),
    );

  const evicted = new Set<Term>();
  const evictedCrystalIds = new Set<string>();
  const evict = (t: Term) => {
    evicted.add(t);
    if (t.stage === "nucleus" && t.crystalId)
      evictedCrystalIds.add(t.crystalId);
  };

  let remainingCount = terms.length;
  let nonIdx = 0;
  let nucIdx = 0;
  while (remainingCount > MAX_TERM_ROWS && nonIdx < nonNucleus.length) {
    evict(nonNucleus[nonIdx++]!);
    remainingCount--;
  }
  while (remainingCount > MAX_TERM_ROWS && nucIdx < evictableNucleus.length) {
    evict(evictableNucleus[nucIdx++]!);
    remainingCount--;
  }

  let kept = evicted.size ? terms.filter((t) => !evicted.has(t)) : [...terms];
  const itemBytes = new Map<Term, number>();
  for (const row of kept)
    itemBytes.set(row, Buffer.byteLength(JSON.stringify(row), "utf8"));
  let totalBytes = arraySerializedBytes(itemBytes, kept);

  while (totalBytes > maxTermsBytes && nonIdx < nonNucleus.length) {
    const victim = nonNucleus[nonIdx++]!;
    if (evicted.has(victim)) continue;
    evict(victim);
    totalBytes -= (itemBytes.get(victim) ?? 0) + 1;
  }
  while (totalBytes > maxTermsBytes && nucIdx < evictableNucleus.length) {
    const victim = evictableNucleus[nucIdx++]!;
    if (evicted.has(victim)) continue;
    evict(victim);
    totalBytes -= (itemBytes.get(victim) ?? 0) + 1;
  }
  if (evicted.size) kept = terms.filter((t) => !evicted.has(t));

  // If protected active nucleus rows still exceed maxTermsBytes because of
  // long occurrence histories, trim oldest occurrences before saving.
  totalBytes = arraySerializedBytes(itemBytes, kept);
  if (kept.length && totalBytes > maxTermsBytes) {
    const byOccurrences = [...kept].sort(
      (a, b) => b.occurrences.length - a.occurrences.length,
    );
    for (const row of byOccurrences) {
      if (totalBytes <= maxTermsBytes) break;
      if (!row.occurrences.length) continue;
      let before =
        itemBytes.get(row) ?? Buffer.byteLength(JSON.stringify(row), "utf8");
      while (row.occurrences.length > 0 && totalBytes > maxTermsBytes) {
        const drop = Math.max(1, Math.ceil(row.occurrences.length / 2));
        row.occurrences = row.occurrences.slice(drop);
        const after = Buffer.byteLength(JSON.stringify(row), "utf8");
        totalBytes -= before - after;
        before = after;
        itemBytes.set(row, after);
      }
    }
  }

  return { kept, evictedCrystalIds };
}
export function activeSeeds(all: Crystal[]) {
  return all
    .filter(
      (c) =>
        c.stage === "candidate" &&
        c.origin === "seed" &&
        c.slot !== null &&
        !c.dormant,
    )
    .slice(0, 3);
}
export function scanSeedsForTurn(store: CrystalStore, turn: Occurrence) {
  const seeds = activeSeeds(store.crystals());
  if (!seeds.length) return [];
  const prose = turn.excerpt.toLowerCase();
  const hits = seeds.filter((s) => prose.includes(crystalNameKey(s.name)));
  attachSeedMatches(
    store,
    hits.map((s) => s.id),
    turn,
    "auto-lexical",
  );
  return seeds.filter((s) => !hits.includes(s));
}
export interface HotEmbeddings {
  readonly loaded: boolean;
  embedLocal(texts: string[]): Promise<number[][]>;
}
function cosine(a: number[], b: number[]) {
  if (!a.length || a.length !== b.length) return 0;
  return (
    a.reduce((sum, x, i) => sum + x * b[i]!, 0) /
    (Math.hypot(...a) * Math.hypot(...b) || 1)
  );
}
export async function scanSeedsSemantically(
  store: CrystalStore,
  turn: Occurrence,
  misses: Crystal[],
  provider?: HotEmbeddings,
) {
  const active = activeSeeds(misses);
  if (
    !active.length ||
    !store.config().semanticScanEnabled ||
    !provider?.loaded
  )
    return;
  const [input, ...vectors] = await provider.embedLocal([
    turn.excerpt,
    ...active.map((s) => s.name),
  ]);
  if (!input) return;
  const hits = active.filter((_, i) => cosine(input, vectors[i] ?? []) >= 0.62);
  if (hits.length)
    await store.locked(() => {
      if (store.config().semanticScanEnabled)
        attachSeedMatches(
          store,
          hits.map((h) => h.id),
          turn,
          "auto-semantic",
        );
    });
}
