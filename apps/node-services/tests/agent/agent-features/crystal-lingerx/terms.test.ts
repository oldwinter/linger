// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  CrystalStore,
  CrystalObjects,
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
