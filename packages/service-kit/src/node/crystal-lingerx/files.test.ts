// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Material } from "../../crystal-lingerx.js";
import { CrystalStore } from "./files.js";
import {
  CrystalObjects,
  MAX_BUNDLE_MESSAGES,
  MAX_EXCERPT_CHARS,
  newCandidate,
} from "./objects.js";

const scope = { tenantId: "tenant", accountId: "account" };
let root: string, store: CrystalStore, lock: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "crystal-writers-"));
  store = new CrystalStore(root, scope);
  await store.locked(() => undefined);
  lock = join(store.dir, "writer.lock");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function age() {
  const before = new Date(Date.now() - 120_000);
  utimesSync(lock, before, before);
}
it.each(["2147483647", "", "not-a-pid", "0"])(
  "claims and removes an old abandoned ticket (%s)",
  async (pid) => {
    writeFileSync(lock, pid);
    age();
    await store.locked(() =>
      expect(readFileSync(lock, "utf8")).toBe(String(process.pid)),
    );
    expect(readdirSync(store.dir)).toEqual([]);
  },
);
it("leaves a fresh incomplete ticket in place until stale", async () => {
  writeFileSync(lock, "");
  const writer = store.locked(() => 123);
  expect(readFileSync(lock, "utf8")).toBe("");
  age();
  await expect(writer).resolves.toBe(123);
  expect(existsSync(lock)).toBe(false);
});
it("does not reclaim an aged live lock and serializes concurrent transactions", async () => {
  const second = new CrystalStore(root, scope);
  const order: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const a = store.locked(async () => {
    age();
    order.push("a");
    await wait;
    order.push("end-a");
  });
  const b = second.locked(() => order.push("b"));
  expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
  expect(order).toEqual(["a"]);
  release();
  await Promise.all([a, b]);
  expect(order).toEqual(["a", "end-a", "b"]);
  expect(readdirSync(store.dir)).toEqual([]);
});
it("keeps only the latest 500 bundles and never loses material pointers when evicting", async () => {
  await store.locked(() => {
    const o = new CrystalObjects(store);
    const c = o.createSeed("Orion");
    const anchor = o.createBundle("room", ["old"]);
    o.addMaterial(c.id, { bundleId: anchor.id });
    store.save("bundles", [
      anchor,
      ...Array.from({ length: 499 }, (_, i) => ({
        ...anchor,
        id: "bundle-" + i,
      })),
    ]);
    const latest = o.createBundle("room", ["new", "new"]);
    const bundles = store.bundles();
    expect(bundles).toHaveLength(500);
    expect(bundles[0]?.id).toBe("bundle-0");
    expect(bundles.at(-1)).toEqual({ ...latest, messageIds: ["new"] });
    expect(o.get(c.id).materials[0]?.messageId).toBe("old");
  });
});

it("does not remove a replacement ticket during transaction cleanup", async () => {
  await store.locked(() => {
    rmSync(lock);
    writeFileSync(lock, "new-writer");
  });
  expect(readFileSync(lock, "utf8")).toBe("new-writer");
});

const sampleMaterial = (
  id: string,
  refHash: string,
  excerpt = "fact",
): Material => ({
  crystalId: id,
  kind: "note",
  refHash,
  at: 1000,
  excerpt,
  source: "manual",
});

it("does not rewrite materials.jsonl on read when a valid final line lacks a trailing newline", async () => {
  const ledger = join(store.dir, "materials.jsonl");
  const first = sampleMaterial("cry_1", "ref1", "first");
  const second = sampleMaterial("cry_1", "ref2", "second");
  const rawWithoutTrailingNewline =
    JSON.stringify(first) + "\n" + JSON.stringify(second);
  writeFileSync(ledger, rawWithoutTrailingNewline, { mode: 0o600 });
  const past = new Date(Date.now() - 60_000);
  utimesSync(ledger, past, past);
  const mtimeBefore = statSync(ledger).mtimeMs;

  expect(store.materials()).toEqual([first, second]);
  expect(readFileSync(ledger, "utf8")).toBe(rawWithoutTrailingNewline);
  expect(statSync(ledger).mtimeMs).toBe(mtimeBefore);

  // Explicit locked write repairs missing trailing newline without losing records.
  const third = sampleMaterial("cry_1", "ref3", "third");
  await store.locked(() => store.addMaterials([third]));
  expect(store.materials()).toEqual([first, second, third]);
  expect(readFileSync(ledger, "utf8").endsWith("\n")).toBe(true);
});

it("skips corrupt mid-file and torn trailing JSONL lines without throwing or bricking the scope", async () => {
  const ledger = join(store.dir, "materials.jsonl");
  const anchors = join(store.dir, "processed-anchors.jsonl");
  const first = sampleMaterial("cry_1", "ref1", "first");
  const second = sampleMaterial("cry_1", "ref2", "second");
  const brokenLedger = [
    JSON.stringify(first),
    "{not-valid-json",
    JSON.stringify({ crystalId: "cry_1", kind: "invalid" }),
    JSON.stringify(second),
    '{"crystalId":"cry_1","kind":"note","ex',
  ].join("\n");
  writeFileSync(ledger, brokenLedger, { mode: 0o600 });
  writeFileSync(anchors, '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"\n{broken\n"bb', {
    mode: 0o600,
  });

  // Read-only replay skips corrupt lines in memory and does not mutate disk.
  expect(store.materials()).toEqual([first, second]);
  expect(readFileSync(ledger, "utf8")).toBe(brokenLedger);

  // Subsequent locked writes succeed and atomically heal both ledgers.
  const third = sampleMaterial("cry_1", "ref3", "third");
  await store.locked(() => {
    store.addMaterials([third]);
    expect(store.claim(["turn-a", "turn-b"])).toEqual(["turn-a", "turn-b"]);
    expect(store.claim(["turn-a"])).toEqual([]);
  });
  expect(store.materials()).toEqual([first, second, third]);
  const repairedLines = readFileSync(ledger, "utf8").trim().split("\n");
  expect(repairedLines).toHaveLength(3);
});

it("never misclassifies a material row carrying a removed key as a tombstone and rejects unsafe keys", async () => {
  const ledger = join(store.dir, "materials.jsonl");
  const keeper = sampleMaterial("cry_1", "ref1", "keep");
  const victim = sampleMaterial("cry_1", "ref2", "delete-me");
  const ambiguousMaterial = {
    ...keeper,
    removed: "cry_1/note:ref1",
  };
  const unsafeProtoLine =
    '{"__proto__":{"polluted":true},"removed":"cry_1/note:ref1"}';
  writeFileSync(
    ledger,
    [
      JSON.stringify(ambiguousMaterial),
      JSON.stringify(victim),
      unsafeProtoLine,
      JSON.stringify({ type: "tombstone", removed: "cry_1/note:ref2" }),
    ].join("\n") + "\n",
    { mode: 0o600 },
  );

  expect(store.materials()).toEqual([keeper]);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();

  // Compaction strips extraneous keys while keeping the valid material intact.
  const added = sampleMaterial("cry_1", "ref3", "fresh");
  await store.locked(() => store.addMaterials([added]));
  expect(store.materials()).toEqual([keeper, added]);
  expect(readFileSync(ledger, "utf8")).not.toContain('"removed"');
});

it("enforces the fixed on-disk byte budget on materials.jsonl", async () => {
  const first = sampleMaterial("cry_1", "ref1", "a".repeat(120));
  const second = sampleMaterial("cry_1", "ref2", "b".repeat(120));
  const third = sampleMaterial("cry_1", "ref3", "c".repeat(120));
  const lineSize = Buffer.byteLength(JSON.stringify(first) + "\n", "utf8");
  const bounded = new CrystalStore(
    root,
    { tenantId: "t", accountId: "b" },
    {
      maxMaterialsBytes: lineSize * 2 + 10,
    },
  );

  await bounded.locked(() => bounded.addMaterials([first, second, third]));
  expect(bounded.materials()).toEqual([second, third]);
  expect(
    statSync(join(bounded.dir, "materials.jsonl")).size,
  ).toBeLessThanOrEqual(bounded.maxMaterialsBytes);
});

it("enforces the hard 5,000-row cap deterministically in CrystalStore.save('terms')", async () => {
  await store.locked(() => {
    const active = newCandidate("activekeep", "nucleus", 10);
    store.save("crystals", [active]);
    const rows = [
      {
        name: "activekeep",
        stage: "nucleus" as const,
        crystalId: active.id,
        occurrences: [{ roomId: "r", anchorId: "a0", at: 10, excerpt: "keep" }],
      },
      ...Array.from({ length: 5 }, (_, i) => ({
        name: "coldlatent" + i,
        stage: "latent" as const,
        occurrences: [
          { roomId: "r", anchorId: "lat" + i, at: i + 1, excerpt: "cold" },
        ],
      })),
      ...Array.from({ length: 4999 }, (_, i) => ({
        name: "nuc" + i,
        stage: "nucleus" as const,
        crystalId: "cry_" + i,
        occurrences: [
          { roomId: "r", anchorId: "n" + i, at: 100 + i, excerpt: "n" },
        ],
      })),
    ];
    expect(rows).toHaveLength(5005);

    store.save("terms", rows);
    const persisted = store.terms();
    expect(persisted).toHaveLength(5000);
    const names = new Set(persisted.map((t) => t.name));
    expect(names.has("activekeep")).toBe(true);
    for (let i = 0; i < 5; i++) expect(names.has("coldlatent" + i)).toBe(false);
  });
});

it("reduces and atomically writes oversized terms.json payloads within maxTermsBytes without infinite loops", async () => {
  const budget = 800;
  const bounded = new CrystalStore(
    root,
    { tenantId: "t", accountId: "terms-budget" },
    { maxTermsBytes: budget },
  );
  await bounded.locked(() => {
    // Seed an existing stale file to prove save("terms") overwrites instead of silently skipping.
    bounded.save("terms", [
      {
        name: "stale",
        stage: "latent",
        occurrences: [
          { roomId: "r", anchorId: "old", at: 1, excerpt: "stale" },
        ],
      },
    ]);

    const oversizedPayload = Array.from({ length: 20 }, (_, i) => ({
      name: "term" + i,
      stage: "latent" as const,
      occurrences: [
        {
          roomId: "r",
          anchorId: "a" + i,
          at: 100 + i,
          excerpt: "payload-" + i + "-" + "x".repeat(120),
        },
      ],
    }));
    bounded.save("terms", oversizedPayload);

    const filePath = join(bounded.dir, "terms.json");
    expect(statSync(filePath).size).toBeLessThanOrEqual(budget);
    const kept = bounded.terms();
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.some((t) => t.name === "stale")).toBe(false);

    // A single row larger than maxTermsBytes must terminate cleanly and keep fitting rows.
    const giantPlusValid = [
      {
        name: "g".repeat(budget + 200),
        stage: "latent" as const,
        occurrences: [],
      },
      {
        name: "smallsurvivor",
        stage: "latent" as const,
        occurrences: [{ roomId: "r", anchorId: "s1", at: 999, excerpt: "ok" }],
      },
    ];
    bounded.save("terms", giantPlusValid);
    expect(statSync(filePath).size).toBeLessThanOrEqual(budget);
    expect(bounded.terms().map((t) => t.name)).toEqual(["smallsurvivor"]);

    // When every row individually exceeds maxTermsBytes, write valid empty array `[]`.
    bounded.save("terms", [
      {
        name: "h".repeat(budget + 200),
        stage: "latent",
        occurrences: [],
      },
    ]);
    expect(statSync(filePath).size).toBeLessThanOrEqual(budget);
    expect(bounded.terms()).toEqual([]);
  });
});

it("always compacts pre-seeded over-budget materials.jsonl on addMaterials and removeMaterials and rejects oversized single rows", async () => {
  const budget = 300;
  const seedOverBudget = (accountId: string) => {
    const bounded = new CrystalStore(
      root,
      { tenantId: "t", accountId },
      { maxMaterialsBytes: budget },
    );
    const seeded = Array.from({ length: 12 }, (_, i) =>
      sampleMaterial("cry_1", "ref" + i, "m" + i + "-" + "z".repeat(40)),
    );
    return { bounded, seeded };
  };

  // Probe A: removeMaterials with a non-existent ID still compacts pre-seeded over-budget ledger.
  const probeRemove = seedOverBudget("over-remove");
  await probeRemove.bounded.locked(() => {
    const ledger = join(probeRemove.bounded.dir, "materials.jsonl");
    const raw =
      probeRemove.seeded.map((m) => JSON.stringify(m)).join("\n") + "\n";
    writeFileSync(ledger, raw, { mode: 0o600 });
    expect(statSync(ledger).size).toBeGreaterThan(1500);

    probeRemove.bounded.removeMaterials(["non-existent-id"]);

    expect(statSync(ledger).size).toBeLessThanOrEqual(budget);
    const remaining = probeRemove.bounded.materials();
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.at(-1)).toEqual(probeRemove.seeded.at(-1));

    // Re-seed over budget and confirm removeMaterials([]) also shrinks to <= budget.
    writeFileSync(ledger, raw, { mode: 0o600 });
    probeRemove.bounded.removeMaterials([]);
    expect(statSync(ledger).size).toBeLessThanOrEqual(budget);
    expect(probeRemove.bounded.materials().at(-1)).toEqual(
      probeRemove.seeded.at(-1),
    );
  });

  // Probe B: addMaterials on pre-seeded over-budget ledger compacts to newest fitting rows
  // and rejects a single row larger than maxMaterialsBytes.
  const probeAdd = seedOverBudget("over-add");
  await probeAdd.bounded.locked(() => {
    const ledger = join(probeAdd.bounded.dir, "materials.jsonl");
    const raw = probeAdd.seeded.map((m) => JSON.stringify(m)).join("\n") + "\n";
    writeFileSync(ledger, raw, { mode: 0o600 });
    expect(statSync(ledger).size).toBeGreaterThan(1500);

    const fresh = sampleMaterial("cry_1", "ref-fresh", "newest");
    const giant = sampleMaterial("cry_1", "ref-giant", "g".repeat(budget + 50));
    probeAdd.bounded.addMaterials([fresh, giant]);

    expect(statSync(ledger).size).toBeLessThanOrEqual(budget);
    const remaining = probeAdd.bounded.materials();
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.at(-1)).toEqual(fresh);
    expect(remaining.some((m) => m.refHash === "ref-giant")).toBe(false);
  });
});

it("truncates manual note excerpts to 160 chars and caps bundle messageIds at 32", async () => {
  await store.locked(() => {
    const o = new CrystalObjects(store);
    const seed = o.createSeed("Orion");
    const longNote = "  " + "x".repeat(240) + "  ";
    o.addMaterial(seed.id, { note: longNote });
    const [noteMaterial] = o.get(seed.id).materials;
    expect(noteMaterial?.excerpt).toHaveLength(MAX_EXCERPT_CHARS);
    expect(noteMaterial?.excerpt).toBe("x".repeat(MAX_EXCERPT_CHARS));

    // Exactly 32 unique IDs (even with duplicate entries) succeeds.
    const exactIds = Array.from(
      { length: MAX_BUNDLE_MESSAGES },
      (_, i) => "msg-" + i,
    );
    const ok = o.createBundle("room", [...exactIds, "msg-0", "msg-1"]);
    expect(ok.messageIds).toHaveLength(MAX_BUNDLE_MESSAGES);

    // 33 unique IDs throws CrystalError("invalid", 400).
    const tooMany = Array.from(
      { length: MAX_BUNDLE_MESSAGES + 1 },
      (_, i) => "msg-" + i,
    );
    expect(() => o.createBundle("room", tooMany)).toThrow(
      expect.objectContaining({ code: "invalid", status: 400 }),
    );
  });
});

it("computes idle dormancy in overview() without writing crystals.json on disk", async () => {
  const staleAt = Date.now() - 30 * 86_400_000;
  const staleNucleus = newCandidate("StaleOrbit", "nucleus", staleAt);
  await store.locked(() => store.save("crystals", [staleNucleus]));

  const crystalsFile = join(store.dir, "crystals.json");
  const rawBefore = readFileSync(crystalsFile, "utf8");
  const past = new Date(Date.now() - 60_000);
  utimesSync(crystalsFile, past, past);
  const mtimeBefore = statSync(crystalsFile).mtimeMs;

  const o = new CrystalObjects(store);
  const view = o.overview();
  expect(view.crystals).toMatchObject([{ id: staleNucleus.id, dormant: true }]);
  // On-disk crystals.json must remain untouched (no unlocked write).
  expect(readFileSync(crystalsFile, "utf8")).toBe(rawBefore);
  expect(statSync(crystalsFile).mtimeMs).toBe(mtimeBefore);
  expect(store.crystals()[0]?.dormant).toBe(false);
});
