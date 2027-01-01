// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  CrystalStore,
  CrystalObjects,
  newCandidate,
  turnMaterial,
} from "@linger/service-kit/crystal-store";
import {
  materialTag,
  CHECKLIST_SPECS,
} from "@linger/service-kit/crystal-lingerx";
import { recordTermOccurrences } from "../../../../src/agent/agent-features/crystal-lingerx/service.js";
import { parseExtractedTerms } from "../../../../src/agent/agent-features/crystal-lingerx/extractor.js";
import { parsePrefillJSON } from "../../../../src/agent/agent-features/crystal-lingerx/prefill.js";

let root: string, store: CrystalStore, api: CrystalObjects;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crystal-names-"));
  store = new CrystalStore(root, { accountId: "one", tenantId: "t" });
  api = new CrystalObjects(store);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const turn = (n: number) => ({
  roomId: "room" + (n % 2),
  anchorId: "turn" + n,
  at: n,
  excerpt: "Orion",
});
function repeat(from: number, count: number) {
  for (let n = from; n < from + count; n++)
    recordTermOccurrences(store, turn(n), ["orion"]);
}

it.each(["```json\n", "```\n", "Here is the output:\n```JSON\n", "Results:\n"])(
  "accepts one outer JSON payload and checks its evidence (%s)",
  async (prefix) => {
    await store.locked(() => {
      const wrap = (payload: unknown) =>
        prefix +
        JSON.stringify(payload) +
        (prefix.includes("`") ? "\n```" : "") +
        "\nDone.";
      expect(
        parseExtractedTerms(wrap(["Orion", "Phantom"]), "Look at Orion"),
      ).toEqual(["orion"]);
      const { id } = api.createSeed("Orion");
      api.addMaterial(id, { note: "star group" });
      const detail = api.get(id),
        tag = materialTag(detail.materials[0]!);
      const field = { value: "Group [A]", sources: [tag] };
      expect(
        parsePrefillJSON(
          wrap({
            identity: field,
            time: { value: "no", sources: ["note:unknown"] },
          }),
          detail,
        ),
      ).toEqual({ identity: { ...field, conflict: false } });
      expect(parsePrefillJSON(wrap([{ identity: field }]), detail)).toEqual({});
      expect(parseExtractedTerms(wrap({ terms: ["Orion"] }), "Orion")).toEqual(
        [],
      );
      expect(parseExtractedTerms("```json\n[broken]\n```", "Orion")).toEqual(
        [],
      );
    });
  },
);
it("prevents a seed, its backpack entry and its formal object from gaining duplicate nuclei", async () => {
  await store.locked(() => {
    repeat(1, 4);
    expect(api.overview().contourCount).toBe(1);
    const { id } = api.createSeed("Orion");
    expect(() => api.createSeed(" 'ORION' ")).toThrow("duplicate_name");
    repeat(5, 8);
    api.setSlot(id, null);
    repeat(13, 8);
    api.addMaterial(id, { note: "verified" });
    const sources = [materialTag(api.get(id).materials[0]!)];
    api.editChecklist(
      id,
      Object.fromEntries(
        CHECKLIST_SPECS.entity.map((k) => [k, { value: "known", sources }]),
      ),
    );
    api.confirmFormal(id);
    repeat(21, 8);
    expect(() => api.createSeed("oRIon")).toThrow("duplicate_name");
    expect(api.overview().contourCount).toBe(0);
    expect(store.terms()).toEqual([]);
    expect(api.search("ORION").map((c) => c.id)).toEqual([id]);
  });
});
it("keeps an existing nucleus and refuses a seed with its name", async () => {
  await store.locked(() => {
    repeat(1, 8);
    const { id } = store.crystals()[0]!;
    expect(() => api.createSeed("Orion")).toThrow("duplicate_name");
    api.setDormant(id, true);
    repeat(9, 1);
    expect(store.crystals()).toMatchObject([{ id, dormant: false }]);
    expect(api.get(id).materials).toHaveLength(9);
  });
});
it("evicts the oldest one-hit name before a contour or a repeated term", async () => {
  await store.locked(() => {
    store.save(
      "terms",
      Array.from({ length: 5000 }, (_, i) => ({
        name: "item" + i,
        stage: i === 0 ? "contour" : "latent",
        occurrences: i === 1 ? [turn(0), turn(1)] : [turn(i)],
      })),
    );
    repeat(5001, 1);
    const names = store.terms().map((t) => t.name);
    expect(names).toHaveLength(5000);
    expect(names).toContain("item0");
    expect(names).toContain("item1");
    expect(names).not.toContain("item2");
    expect(names).toContain("orion");
  });
});

it("bounds total term rows including nucleus terms and drops evicted nucleus materials in-lock", async () => {
  await store.locked(() => {
    const now = Date.now();
    const activeCrystal = newCandidate("activekeep", "nucleus", now);
    const dormantCrystal = {
      ...newCandidate("dormantdrop", "nucleus", 5),
      dormant: true,
    };
    const orphanCrystalId = "cry_orphan_coldest";

    // Build 5,002 nucleus rows:
    // - 1 active non-dormant crystal (must stay protected)
    // - 1 dormant crystal with old timestamp (evictable)
    // - 1 orphaned nucleus with oldest timestamp (evictable)
    // - 4,999 dormant/unreferenced nuclei with newer timestamps
    const seededTerms = [
      {
        name: "activekeep",
        stage: "nucleus" as const,
        crystalId: activeCrystal.id,
        occurrences: [{ ...turn(1), at: 1 }],
      },
      {
        name: "orphandrop",
        stage: "nucleus" as const,
        crystalId: orphanCrystalId,
        occurrences: [{ ...turn(2), at: 2 }],
      },
      {
        name: "dormantdrop",
        stage: "nucleus" as const,
        crystalId: dormantCrystal.id,
        occurrences: [{ ...turn(5), at: 5 }],
      },
      ...Array.from({ length: 4999 }, (_, i) => ({
        name: "nuc" + i,
        stage: "nucleus" as const,
        crystalId: "cry_other_" + i,
        occurrences: [{ ...turn(100 + i), at: 100 + i }],
      })),
    ];

    store.save("crystals", [activeCrystal, dormantCrystal]);
    // Write legacy pre-cap 5,002-row file directly to verify recordTermOccurrences
    // bounds preexisting oversized nucleus ledgers and drops evicted materials in-lock.
    writeFileSync(join(store.dir, "terms.json"), JSON.stringify(seededTerms), {
      mode: 0o600,
    });
    store.addMaterials([
      turnMaterial(activeCrystal.id, turn(1), "historical"),
      turnMaterial(orphanCrystalId, turn(2), "historical"),
      turnMaterial(dormantCrystal.id, turn(5), "historical"),
    ]);

    // Trigger recordTermOccurrences with a mention of the active nucleus.
    recordTermOccurrences(
      store,
      {
        roomId: "room1",
        anchorId: "turn-new",
        at: now + 1,
        excerpt: "activekeep",
      },
      ["activekeep"],
    );

    const remaining = store.terms();
    const names = new Set(remaining.map((t) => t.name));
    expect(remaining).toHaveLength(5000);
    // Active non-dormant crystal's nucleus row and materials are protected.
    expect(names.has("activekeep")).toBe(true);
    // The two coldest unreferenced/dormant nucleus rows were evicted.
    expect(names.has("orphandrop")).toBe(false);
    expect(names.has("dormantdrop")).toBe(false);
    // Their associated materials were dropped in the same locked transaction.
    const materialIds = new Set(store.materials().map((m) => m.crystalId));
    expect(materialIds.has(activeCrystal.id)).toBe(true);
    expect(materialIds.has(orphanCrystalId)).toBe(false);
    expect(materialIds.has(dormantCrystal.id)).toBe(false);
  });
});

it("enforces the on-disk terms.json byte budget inside the locked transaction", async () => {
  const budget = 1024;
  const bounded = new CrystalStore(
    root,
    { accountId: "bounded", tenantId: "t" },
    { maxTermsBytes: budget },
  );
  await bounded.locked(() => {
    for (let i = 0; i < 40; i++) {
      recordTermOccurrences(
        bounded,
        {
          roomId: "room" + (i % 2),
          anchorId: "anchor-" + i,
          at: 1000 + i,
          excerpt: "alpha" + i + " " + "x".repeat(140),
        },
        ["alpha" + i],
      );
    }
    const size = statSync(join(bounded.dir, "terms.json")).size;
    expect(size).toBeLessThanOrEqual(budget);
    expect(bounded.terms().length).toBeGreaterThan(0);
    expect(bounded.terms().length).toBeLessThan(40);
  });

  // Also verify occurrence trimming keeps active non-dormant nuclei within budget.
  const activeOnly = new CrystalStore(
    root,
    { accountId: "active-bounded", tenantId: "t" },
    { maxTermsBytes: 1200 },
  );
  await activeOnly.locked(() => {
    const now = Date.now();
    const active = newCandidate("aurora", "nucleus", now);
    activeOnly.save("crystals", [active]);
    activeOnly.save("terms", [
      {
        name: "aurora",
        stage: "nucleus",
        crystalId: active.id,
        occurrences: Array.from({ length: 12 }, (_, i) => ({
          roomId: "room" + (i % 2),
          anchorId: "a-" + i,
          at: now + i,
          excerpt: "aurora " + "z".repeat(120),
        })),
      },
    ]);
    recordTermOccurrences(
      activeOnly,
      {
        roomId: "room1",
        anchorId: "a-final",
        at: now + 99,
        excerpt: "aurora " + "z".repeat(120),
      },
      ["aurora"],
    );
    expect(
      statSync(join(activeOnly.dir, "terms.json")).size,
    ).toBeLessThanOrEqual(1200);
    expect(activeOnly.terms()[0]?.name).toBe("aurora");
    expect(activeOnly.terms()[0]!.occurrences.length).toBeLessThan(13);
  });
});

it("refuses dormant-nucleus resurrection when 5,000 protected active nuclei already fill the cap", async () => {
  await store.locked(() => {
    const now = Date.now();
    const activeCrystals = Array.from({ length: 5000 }, (_, i) =>
      newCandidate("active" + i, "nucleus", now - 5000 + i),
    );
    const dormantCrystal = {
      ...newCandidate("dormantphoenix", "nucleus", now - 20_000),
      dormant: true,
    };
    const activeTerms = activeCrystals.map((c, i) => ({
      name: c.name,
      stage: "nucleus" as const,
      crystalId: c.id,
      occurrences: [
        {
          roomId: "room" + (i % 2),
          anchorId: "seed-" + i,
          at: now - 5000 + i,
          excerpt: c.name,
        },
      ],
    }));

    store.save("crystals", [...activeCrystals, dormantCrystal]);
    store.save("terms", activeTerms);

    recordTermOccurrences(
      store,
      {
        roomId: "room1",
        anchorId: "turn-resurrect-attempt",
        at: now + 1000,
        excerpt: "dormantphoenix resurfaced",
      },
      ["dormantphoenix"],
    );

    const persistedTerms = store.terms();
    expect(persistedTerms).toHaveLength(5000);
    expect(persistedTerms.some((t) => t.name === "dormantphoenix")).toBe(false);
    const reloadedDormant = store
      .crystals()
      .find((c) => c.id === dormantCrystal.id);
    expect(reloadedDormant?.dormant).toBe(true);
    expect(
      store.materials().filter((m) => m.crystalId === dormantCrystal.id),
    ).toHaveLength(0);
  });
});
