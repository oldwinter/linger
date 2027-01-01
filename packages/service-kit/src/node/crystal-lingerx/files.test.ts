// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CrystalStore } from "./files.js";
import { CrystalObjects } from "./objects.js";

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
