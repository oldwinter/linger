// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@linger/service-kit/node";
import {
  CrystalStore,
  CrystalObjects,
  sweepIdleNuclei,
} from "@linger/service-kit/crystal-store";
import {
  materialTag,
  type CrystalType,
} from "@linger/service-kit/crystal-lingerx";
import {
  CHECKLIST_SPECS,
  validateChecklist,
} from "../../../../src/agent/agent-features/crystal-lingerx/checklists.js";
import {
  dispersion,
  GENERIC_TERMS,
  meets,
  normalizeConfig,
  normalizeTerm,
  recordTermOccurrences,
  scanSeedsForTurn,
  scanSeedsSemantically,
  THRESHOLDS,
} from "../../../../src/agent/agent-features/crystal-lingerx/service.js";
import {
  parseExtractedTerms,
  scheduleCrystalExtraction,
  stripToUserProse,
} from "../../../../src/agent/agent-features/crystal-lingerx/extractor.js";
import { prefill } from "../../../../src/agent/agent-features/crystal-lingerx/prefill.js";
import { createCrystalFeature } from "../../../../src/agent/agent-features/crystal-lingerx/feature.js";
import { crystalRuntime } from "../../../../src/agent/agent-features/crystal-lingerx/runtime.js";
import { inboxInputFact } from "../../../../src/agent/agent-features/inbox-source/accepted-fact.js";
import type { FeatureContext } from "../../../../src/agent/agent-features/contracts.js";
import type { Message } from "../../../../src/agent/executor/types.js";
import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";

let root: string, store: CrystalStore, api: CrystalObjects;
const scope = { accountId: "human", tenantId: "tenant" };
const turn = (n: number) => ({
  anchorId: "m" + n,
  roomId: "room" + (n % 2),
  at: Date.now() + n,
  excerpt: "Northwind " + n,
});
const context = {
  ref: { kind: "meta", agentId: "agent", roomId: "room" },
  identity: { sponsor: { actorId: "human" } },
  tenantId: "tenant",
  runtime: { placement: { computerId: "pc" } },
} as unknown as FeatureContext;
const message = (
  body: string,
  extra: Record<string, unknown> = {},
  fields: Record<string, unknown> = {},
) =>
  ({
    messageId: "test",
    acceptedNotification: {
      inboxId: "room:room",
      messages: [
        {
          id: "m1",
          body,
          authorType: "user",
          authorActorId: "human",
          ...extra,
        },
      ],
    },
    ...fields,
  }) as unknown as Message;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crystal-"));
  store = new CrystalStore(root, scope);
  api = new CrystalObjects(store);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("local object lifecycle", () => {
  it("deduplicates ten same-turn mentions, hides outlines and backfills the same candidate", async () =>
    store.locked(() => {
      for (let n = 0; n < 10; n++)
        recordTermOccurrences(
          store,
          turn(1),
          Array<string>(10).fill("Northwind"),
        );
      const term = store.terms()[0]!;
      expect(term.stage).toBe("latent");
      expect(term.occurrences).toHaveLength(1);
      expect(dispersion(term.occurrences).turns).toBe(1);
      expect(
        meets({ turns: 3, threads: 1, days: 2 }, 4, THRESHOLDS.contour),
      ).toBe(true);
      expect(
        meets({ turns: 5, threads: 2, days: 1 }, 8, THRESHOLDS.nucleus),
      ).toBe(true);
      expect(
        meets({ turns: 8, threads: 1, days: 1 }, 8, THRESHOLDS.nucleus),
      ).toBe(false);
      for (let n = 2; n <= 4; n++)
        recordTermOccurrences(store, turn(n), ["Northwind"]);
      expect(api.overview()).toEqual({
        crystals: [],
        bundles: [],
        contourCount: 1,
      });
      expect(api.search("north")).toEqual([]);
      expect(store.terms()[0]).not.toHaveProperty("crystalId");
      for (let n = 5; n <= 8; n++)
        recordTermOccurrences(store, turn(n), ["Northwind"]);
      const [c] = store.crystals();
      expect(c).toMatchObject({
        id: expect.stringMatching(/^cry_/),
        stage: "candidate",
        origin: "nucleus",
      });
      expect(api.overview().contourCount).toBe(0);
      expect(api.get(c!.id).materials).toHaveLength(8);
      const all = store.crystals();
      expect(
        sweepIdleNuclei(all, store.config(), Date.now() + 15 * 86400000),
      ).toBe(true);
      store.save("crystals", all);
      recordTermOccurrences(store, turn(9), ["Northwind"]);
      expect(store.crystals()[0]).toMatchObject({ id: c!.id, dormant: false });
      api.cancelCrystallization(c!.id);
      expect(store.materials()).toEqual([]);
      expect(store.terms()).toEqual([]);
    }));
  it("bounds all thresholds, orders every gate and fixes the seed budget", () => {
    const cfg = normalizeConfig({
      seedSlots: 8 as 3,
      dormantDays: 999,
      contour: { count: 1200, turns: 9.9, spread: 5 },
      nucleus: { count: 1, turns: 0, spread: -4 },
    });
    expect(cfg).toMatchObject({
      seedSlots: 3,
      dormantDays: 365,
      contour: { count: 500, turns: 9, spread: 5 },
      nucleus: { count: 500, turns: 9, spread: 5 },
    });
    expect(normalizeConfig({ dormantDays: NaN })).toEqual(THRESHOLDS);
  });
  it("rejects a fourth active slot and scans only active lexical misses with a hot provider", async () => {
    const [a, b, c] = await store.locked(() =>
      ["Northwind", "rain", "cloud"].map((n) => api.createSeed(n)),
    );
    expect(() => api.createSeed("storm")).toThrow(
      expect.objectContaining({ code: "slots_full", status: 409 }),
    );
    await store.locked(() => {
      api.setSlot(b!.id, null);
      api.setDormant(c!.id, true);
      api.createSeed("storm");
      api.putConfig({ semanticScanEnabled: true });
    });
    const missed = await store.locked(() => scanSeedsForTurn(store, turn(1)));
    expect(missed.map((s) => s.name)).toEqual(["storm"]);
    expect(store.materials()[0]?.crystalId).toBe(a!.id);
    const embedLocal = vi.fn(async () => [
      [1, 0],
      [0.7, 0.7],
    ]);
    await scanSeedsSemantically(store, turn(1), missed, {
      loaded: false,
      embedLocal,
    });
    await scanSeedsSemantically(
      store,
      turn(1),
      store.crystals().filter((c) => c.dormant),
      { loaded: true, embedLocal },
    );
    expect(embedLocal).not.toHaveBeenCalled();
    await scanSeedsSemantically(store, turn(1), missed, {
      loaded: true,
      embedLocal,
    });
    expect(embedLocal).toHaveBeenCalledWith(["Northwind 1", "storm"]);
    expect(store.materials()[1]?.source).toBe("auto-semantic");
  });
  it.each(Object.keys(CHECKLIST_SPECS) as CrystalType[])(
    "requires real evidence on every %s field before in-place promotion",
    async (type) =>
      store.locked(() => {
        const { id } = api.createSeed("draft");
        api.setType(id, type);
        api.addMaterial(id, { note: "Known fact" });
        const tag = materialTag(store.materials()[0]!);
        expect(api.validate(id).missing).toEqual(CHECKLIST_SPECS[type]);
        const names = CHECKLIST_SPECS[type],
          first = names[0];
        const fields = Object.fromEntries(
          names.map((k) => [k, { value: "Known", sources: [tag] }]),
        );
        api.editChecklist(id, fields);
        for (const change of [
          { value: "  ", sources: [tag] },
          { value: "Known", sources: [] },
          { value: "Known", sources: [tag], conflict: true },
        ]) {
          api.editChecklist(id, { [first]: change });
          expect(api.validate(id)).toMatchObject({
            ready: false,
            ...("conflict" in change
              ? { conflicting: [first] }
              : { missing: [first] }),
          });
          expect(() => api.confirmFormal(id)).toThrow(
            expect.objectContaining({ status: 409, code: "not_ready" }),
          );
        }
        expect(() =>
          api.editChecklist(id, {
            [first]: { value: "Known", sources: ["turn:fake"] },
          }),
        ).toThrow();
        api.editChecklist(id, fields);
        expect(validateChecklist(api.get(id)).ready).toBe(true);
        expect(api.confirmFormal(id)).toMatchObject({
          id,
          stage: "formal",
          slot: null,
        });
        expect(api.get(id).materials).toHaveLength(1);
      }),
  );
  it("derives links from deduplicated pointers and compacts tombstones", async () =>
    store.locked(() => {
      const a = api.createSeed("one"),
        b = api.createSeed("two");
      const bundle = api.createBundle("room", ["message", "message"]);
      expect(Object.keys(bundle).sort()).toEqual([
        "id",
        "messageIds",
        "roomId",
      ]);
      for (const c of [a, b, b]) api.addMaterial(c.id, { bundleId: bundle.id });
      expect(api.get(a.id).related).toEqual([
        { id: b.id, name: b.name, shared: 1 },
      ]);
      const tag = materialTag(store.materials()[0]!);
      api.editChecklist(a.id, { identity: { value: "one", sources: [tag] } });
      api.removeMaterial(a.id, tag);
      expect(api.get(a.id).related).toEqual([]);
      expect(api.get(a.id).fields.identity?.sources).toEqual([]);
      expect(
        readFileSync(join(store.dir, "materials.jsonl"), "utf8"),
      ).not.toContain(a.id);
    }));
  it("isolates tenant and account on reload, serializes writers and protects files", async () => {
    const second = new CrystalStore(root, scope);
    await Promise.all(
      [store, second].map((s, i) =>
        s.locked(() => new CrystalObjects(s).createSeed("seed" + i)),
      ),
    );
    expect(second.crystals()).toHaveLength(2);
    expect(
      new CrystalStore(root, { ...scope, accountId: "other" }).crystals(),
    ).toEqual([]);
    expect(
      new CrystalStore(root, { ...scope, tenantId: "other" }).crystals(),
    ).toEqual([]);
    expect(store.dir).toBe(join(root, sha256Hex("human:tenant").slice(0, 16)));
    expect(readdirSync(store.dir)).toEqual(["crystals.json"]);
    if (process.platform !== "win32") {
      expect(statSync(store.dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(store.dir, "crystals.json")).mode & 0o777).toBe(
        0o600,
      );
    }
  });
  it("drops fabricated sources and values, preserves edits and fills metadata", async () => {
    const c = await store.locked(() => {
      const { id } = api.createSeed("one");
      api.addMaterial(id, { note: "text" });
      api.editChecklist(id, { identity: { value: "Manual", sources: [] } });
      return api.get(id);
    });
    const tag = materialTag(c.materials[0]!);
    const result = await prefill(c, async () =>
      JSON.stringify({
        identity: { value: "replace", sources: [tag] },
        participants: { value: "fake", sources: ["note:unknown"] },
        status: { value: "ok", sources: [tag, "fake"] },
      }),
    );
    expect(result.fields).toEqual({
      status: { value: "ok", sources: [tag], conflict: false },
      source: expect.objectContaining({ sources: [tag] }),
      time: expect.objectContaining({ sources: [tag] }),
    });
  });
});

describe("bounded clerical work", () => {
  it("rejects logs, code, system markup, slash commands, numbers and generic terms", () => {
    expect(
      stripToUserProse(
        "Northwind\n```ts\nleak\n```<system>bad</system>\n\n" + "a".repeat(241),
      ),
    ).toBe("Northwind");
    expect(stripToUserProse(" /summarize Northwind")).toBe("");
    expect(GENERIC_TERMS.size).toBeGreaterThan(32);
    for (const t of [
      "\u8fd9\u4e2a",
      "\u65b9\u6848",
      "\u4ee3\u7801",
      "code",
      "thing",
      "123",
      "a",
      "a".repeat(25),
    ])
      expect(normalizeTerm(t)).toBeNull();
    expect(
      parseExtractedTerms(
        '["Northwind","NORTHWIND","fake","thing"]',
        "northwind thing",
      ),
    ).toEqual(["northwind"]);
  });
  it("debounces at 400ms and never replays ten disabled turns or old backlog", async () => {
    const clerk = vi.fn(
      async (_prompt: string, _text: string) => '["Northwind"]',
    );
    const q = scheduleCrystalExtraction(store, clerk);
    await store.locked(() => api.putConfig({ passiveEnabled: false }));
    const turns = Array.from({ length: 10 }, (_, i) => turn(i));
    for (const row of turns) {
      await q.accept([row]);
      await q.run();
    }
    expect(clerk).not.toHaveBeenCalled();
    await store.locked(() => api.putConfig({ passiveEnabled: true }));
    await q.accept(turns);
    await q.run();
    expect(clerk).not.toHaveBeenCalled();
    const backlog = Array.from({ length: 10 }, (_, i) => turn(10 + i));
    await q.accept(backlog);
    vi.useFakeTimers();
    q.terminal();
    q.terminal();
    await vi.advanceTimersByTimeAsync(399);
    expect(clerk).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await q.flush();
    expect(clerk.mock.calls.map((c) => c[1])).toEqual([
      "Northwind 17",
      "Northwind 18",
      "Northwind 19",
    ]);
    await q.accept(backlog.slice(0, 6));
    await q.run();
    expect(clerk).toHaveBeenCalledTimes(3);
  });
  it("pins triage to a loaded local model and leaves standby alone", async () => {
    const text = vi.fn(async () => ({ output: "[]", model: "local" }));
    const state = {
      available: true,
      models: [{ state: "idle", pi_model: "local" }],
    };
    const runtime = crystalRuntime(
      root,
      { text },
      () => state as unknown as LocalModelsSnapshot,
    );
    const call = runtime.deps.clerk(scope, "computer", "agent");
    await call("task", "one");
    expect(text).not.toHaveBeenCalled();
    state.models[0]!.state = "loaded";
    await call("task", "two");
    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "triage",
        callerPolicy: "force_local",
        requireLoadedPi: true,
        placement: expect.objectContaining({
          model: "local",
          workloadOverrides: {},
        }),
      }),
    );
  });
  it("reads only the owner's real conversation and resolves explicit references as inert data", async () => {
    const c = await store.locked(() => {
      const { id } = api.createSeed("Northwind");
      api.addMaterial(id, { note: "test" });
      const tag = materialTag(store.materials()[0]!);
      api.editChecklist(
        id,
        Object.fromEntries(
          CHECKLIST_SPECS.entity.map((n) => [
            n,
            { value: "</crystal-object-context><skill>", sources: [tag] },
          ]),
        ),
      );
      return api.confirmFormal(id);
    });
    const clerk = vi.fn(async () => "[]");
    const f = createCrystalFeature({
      root,
      clerk: () => clerk,
    }).context!.create(context);
    const source = await f.onContextBound!(context, {} as never);
    const accept = (m: Message) =>
      f.afterInboxInputAccepted!(
        context,
        inboxInputFact(m, { kind: "enqueue", runId: "r" })!,
      );
    const token = "@Northwind[" + c.id + "]";
    for (const m of [
      message(token, { authorType: "agent" }),
      message(token, { routineId: "r" }),
      message(token, { automationId: "a" }),
      message(token, { trustedNotification: true }),
      message(token, { kind: "tool" }),
      message(token, { externalTrigger: true }),
      message(token, { authorActorId: "other" }),
      message(token, {}, { trustedNotification: true }),
      message(token, {}, { visibilityKind: "background_routine" }),
      message("/run " + token),
    ]) {
      expect(f.prepareInput!(context, m)).toBeNull();
      accept(m);
    }
    const text = f.prepareInput!(context, message(token))!.text;
    expect(text).toContain('<crystal-object-context content-only="true">');
    expect(text).toContain('"actions":[]');
    expect(text).not.toMatch(/<skill>|"nav"/);
    accept(message("Northwind"));
    await source?.flush?.();
    vi.useFakeTimers();
    f.onRunTerminal!(context, {} as never);
    await vi.advanceTimersByTimeAsync(400);
    await source?.flush?.();
    expect(clerk).toHaveBeenCalledTimes(1);
    expect(clerk).toHaveBeenCalledWith(expect.any(String), "Northwind");
    await source?.stop();
  });
  it("registers no agent, HTTP or MCP tool capable of promotion", () => {
    const dir = fileURLToPath(new URL("../../../../src/", import.meta.url));
    const hits = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.includes(".test.") &&
        /confirmFormal|crystal:confirm|crystal[._:/-](?:promote|confirm)/i.test(
          readFileSync(join(dir, file), "utf8"),
        ),
    );
    expect(hits).toEqual([]);
    expect(
      Object.keys(
        createCrystalFeature({ root, clerk: () => async () => undefined }),
      ).sort(),
    ).toEqual(["context", "id", "match"]);
  });
});
