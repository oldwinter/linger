// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  MAX_TERMS_ROWS,
  newCandidate,
  reduceTerms,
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
  const byId = new Map(all.map((c) => [c.id, c]));
  const preexistingCrystalIds = new Set(
    terms
      .filter((t) => t.stage === "nucleus" && t.crystalId)
      .map((t) => t.crystalId!),
  );
  const unprotectedNames = new Set<string>();
  const pendingPromotions: {
    termName: string;
    crystal: Crystal;
    materials: Material[];
  }[] = [];
  const pendingActivations: {
    termName: string;
    crystal: Crystal;
    material: Material;
  }[] = [];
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
      // Rows reattached or inserted in this call must not displace existing
      // protected active nuclei when the row cap is full.
      unprotectedNames.add(name);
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
      pendingPromotions.push({
        termName: name,
        crystal: c,
        materials: term.occurrences.map((o) =>
          turnMaterial(c.id, o, "historical"),
        ),
      });
    } else if (term.crystalId) {
      const c = byId.get(term.crystalId);
      if (c?.stage === "candidate") {
        // Defer clearing `dormant` and emitting materials until after pruneTerms
        // confirms this row survives within the row and byte budgets.
        pendingActivations.push({
          termName: name,
          crystal: c,
          material: turnMaterial(c.id, turn, "historical"),
        });
      }
    }
  }
  const { kept, evictedCrystalIds } = reduceTerms(
    terms,
    all,
    store.maxTermsRows,
    store.maxTermsBytes,
    unprotectedNames,
  );
  const keptNames = new Set(kept.map((t) => t.name));
  const rows: Material[] = [];
  if (kept.length <= store.maxTermsRows) {
    for (const promotion of pendingPromotions) {
      if (!keptNames.has(promotion.termName)) continue;
      all.push(promotion.crystal);
      changed = true;
      rows.push(...promotion.materials);
    }
    for (const activation of pendingActivations) {
      if (!keptNames.has(activation.termName)) continue;
      activation.crystal.dormant = false;
      activation.crystal.updatedAt = turn.at;
      changed = true;
      rows.push(activation.material);
    }
  }
  // Free evicted preexisting nucleus materials before appending so reclaimed budget is usable.
  const evictedPreexisting = new Set<string>();
  for (const id of evictedCrystalIds)
    if (preexistingCrystalIds.has(id)) evictedPreexisting.add(id);
  if (evictedPreexisting.size) {
    const staleMaterials = store
      .materials()
      .filter((m) => evictedPreexisting.has(m.crystalId));
    if (staleMaterials.length) store.removeMaterials(staleMaterials);
  }
  if (rows.length) store.addMaterials(rows);
  if (changed) store.save("crystals", all);
  store.save("terms", kept);
}

export const MAX_TERM_ROWS = MAX_TERMS_ROWS;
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
  isStopped?: () => boolean,
) {
  if (isStopped?.()) return;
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
  if (isStopped?.() || !input) return;
  const hits = active.filter((_, i) => cosine(input, vectors[i] ?? []) >= 0.62);
  if (hits.length)
    await store.locked(() => {
      if (!isStopped?.() && store.config().semanticScanEnabled)
        attachSeedMatches(
          store,
          hits.map((h) => h.id),
          turn,
          "auto-semantic",
        );
    });
}
