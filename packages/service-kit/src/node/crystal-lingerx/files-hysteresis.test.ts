import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../node.js";
import type { Material } from "../../crystal-lingerx.js";
import { CrystalStore } from "./files.js";

const scope = { tenantId: "tenant-hyst", accountId: "account-hyst" };

function sampleMaterial(refHash: string, excerpt = "x".repeat(120)): Material {
  return {
    crystalId: "cry_1",
    kind: "note",
    refHash,
    at: 1000,
    excerpt,
    source: "manual",
  };
}

describe("CrystalStore compaction hysteresis and anchor cache", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "crystal-hysteresis-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("avoids full-file rewrites across 30 single-turn claims at 50,000 anchors and compacts once above 55,000", async () => {
    const store = new CrystalStore(root, scope);
    await store.locked(() => undefined);
    const anchorFile = join(store.dir, "processed-anchors.jsonl");
    const seededHashes = Array.from({ length: 50_000 }, (_, i) =>
      JSON.stringify(sha256Hex("seed-" + i).slice(0, 32)),
    );
    writeFileSync(anchorFile, seededHashes.join("\n") + "\n", { mode: 0o600 });

    let prevIno = statSync(anchorFile).ino;
    const sizeBefore = statSync(anchorFile).size;
    let inodeChanges = 0;

    for (let i = 0; i < 30; i++) {
      const id = "turn-steady-" + i;
      const fresh = await store.locked(() => store.claim([id]));
      expect(fresh).toEqual([id]);
      const duplicate = await store.locked(() => store.claim([id]));
      expect(duplicate).toEqual([]);
      const st = statSync(anchorFile);
      if (st.ino !== prevIno) {
        inodeChanges++;
        prevIno = st.ino;
      }
    }

    expect(inodeChanges).toBe(0);
    const sizeAfter30 = statSync(anchorFile).size;
    // 30 appended 32-char JSON string lines (~35 bytes each), not 30 full rewrites.
    expect(sizeAfter30 - sizeBefore).toBe(30 * 35);

    // Push past the 55,000 hysteresis ceiling with 4,971 more unique IDs (total 55,001).
    const filler = Array.from({ length: 4_970 }, (_, i) => "turn-fill-" + i);
    await store.locked(() => {
      expect(store.claim(filler)).toHaveLength(4_970);
    });
    expect(statSync(anchorFile).ino).toBe(prevIno);

    await store.locked(() => {
      expect(store.claim(["turn-trigger-compact"])).toEqual([
        "turn-trigger-compact",
      ]);
    });
    const afterCompact = statSync(anchorFile);
    expect(afterCompact.ino).not.toBe(prevIno);
    const linesAfterCompact = readFileSync(anchorFile, "utf8")
      .trim()
      .split("\n");
    expect(linesAfterCompact).toHaveLength(50_000);
    // Newest anchor is retained while oldest evicted seed can be claimed again.
    await store.locked(() => {
      expect(store.claim(["turn-trigger-compact"])).toEqual([]);
      expect(store.claim(["seed-0"])).toEqual(["seed-0"]);
    });
  });

  it("keeps two CrystalStore instances coherent across interleaved claims and compaction", async () => {
    const storeA = new CrystalStore(root, scope);
    const storeB = new CrystalStore(root, scope);

    await storeA.locked(() => {
      expect(storeA.claim(["alpha", "beta"])).toEqual(["alpha", "beta"]);
    });
    await storeB.locked(() => {
      expect(storeB.claim(["beta", "gamma"])).toEqual(["gamma"]);
    });
    await storeA.locked(() => {
      expect(storeA.claim(["gamma", "delta"])).toEqual(["delta"]);
    });

    // Seed 54,997 more anchors via storeB so storeB triggers compaction on the next claim.
    const bulk = Array.from({ length: 54_997 }, (_, i) => "bulk-" + i);
    await storeB.locked(() => {
      expect(storeB.claim(bulk)).toHaveLength(54_997);
    });

    // StoreA must detect the inode/size change from storeB's compaction and reload cleanly.
    await storeA.locked(() => {
      expect(storeA.claim(["bulk-54996", "post-compact"])).toEqual([
        "post-compact",
      ]);
      // "alpha" was evicted during compaction back to 50,000, so storeA must not serve stale cache.
      expect(storeA.claim(["alpha"])).toEqual(["alpha"]);
    });
  });

  it("invalidates anchor cache on external ENOENT, truncation, or corrupt tail and still repairs", async () => {
    const store = new CrystalStore(root, scope);
    const anchorFile = join(store.dir, "processed-anchors.jsonl");

    await store.locked(() => {
      expect(store.claim(["k1", "k2"])).toEqual(["k1", "k2"]);
      expect(store.claim(["k1"])).toEqual([]);
    });

    // External deletion (ENOENT): cache must invalidate so previously seen IDs are claimable again.
    rmSync(anchorFile);
    await store.locked(() => {
      expect(store.claim(["k1"])).toEqual(["k1"]);
    });

    // External corruption: trailing torn JSON must invalidate cache and trigger atomic repair.
    const beforeCorrupt = readFileSync(anchorFile, "utf8");
    writeFileSync(anchorFile, beforeCorrupt + "{broken-tail", { mode: 0o600 });
    const inoBeforeRepair = statSync(anchorFile).ino;
    await store.locked(() => {
      expect(store.claim(["k1", "k3"])).toEqual(["k3"]);
    });
    expect(statSync(anchorFile).ino).not.toBe(inoBeforeRepair);
    const repaired = readFileSync(anchorFile, "utf8");
    expect(repaired.endsWith("\n")).toBe(true);
    expect(repaired).not.toContain("broken-tail");
    expect(repaired.trim().split("\n")).toHaveLength(2);

    // External truncation to empty file: cache must invalidate cleanly.
    writeFileSync(anchorFile, "", { mode: 0o600 });
    await store.locked(() => {
      expect(store.claim(["k3"])).toEqual(["k3"]);
    });
  });

  it("applies compaction hysteresis in addMaterials near maxMaterialsBytes while keeping newest items and budget", async () => {
    const lineBytes = Buffer.byteLength(
      JSON.stringify(sampleMaterial("ref-000000")) + "\n",
      "utf8",
    );
    const budget = lineBytes * 50;
    const bounded = new CrystalStore(
      root,
      { tenantId: "tenant-hyst", accountId: "mat-hyst" },
      { maxMaterialsBytes: budget },
    );
    const initial = Array.from({ length: 50 }, (_, i) =>
      sampleMaterial("ref-" + String(i).padStart(6, "0")),
    );
    await bounded.locked(() => bounded.addMaterials(initial));

    const ledger = join(bounded.dir, "materials.jsonl");
    let prevIno = statSync(ledger).ino;
    let rewrites = 0;

    for (let i = 50; i < 80; i++) {
      const next = sampleMaterial("ref-" + String(i).padStart(6, "0"));
      await bounded.locked(() => bounded.addMaterials([next]));
      const st = statSync(ledger);
      expect(st.size).toBeLessThanOrEqual(budget);
      if (st.ino !== prevIno) {
        rewrites++;
        prevIno = st.ino;
      }
    }

    // With 20% headroom (10 items of 50), 30 appends trigger ~3 compactions instead of 30.
    expect(rewrites).toBeLessThanOrEqual(4);
    expect(rewrites).toBeGreaterThanOrEqual(1);

    const remaining = bounded.materials();
    expect(remaining.at(-1)?.refHash).toBe("ref-000079");
    expect(remaining.length).toBeGreaterThanOrEqual(40);
  });

  it("preserves single newest item fitting within maxMaterialsBytes even when larger than low watermark", async () => {
    const large = sampleMaterial("ref-large", "z".repeat(120));
    const lineBytes = Buffer.byteLength(JSON.stringify(large) + "\n", "utf8");
    // Budget fits 1 item (lineBytes + 10), while 80% watermark is smaller than 1 item.
    const budget = lineBytes + 10;
    const bounded = new CrystalStore(
      root,
      { tenantId: "tenant-hyst", accountId: "mat-tiny" },
      { maxMaterialsBytes: budget },
    );
    const older = sampleMaterial("ref-older", "y".repeat(120));

    await bounded.locked(() => bounded.addMaterials([older]));
    await bounded.locked(() => bounded.addMaterials([large]));
    expect(bounded.materials()).toEqual([large]);
    expect(
      statSync(join(bounded.dir, "materials.jsonl")).size,
    ).toBeLessThanOrEqual(budget);

    // Pre-seeded over-budget file with addMaterials([]) must still retain the newest fitting item.
    const ledger = join(bounded.dir, "materials.jsonl");
    writeFileSync(
      ledger,
      JSON.stringify(older) + "\n" + JSON.stringify(large) + "\n",
      { mode: 0o600 },
    );
    await bounded.locked(() => bounded.addMaterials([]));
    expect(bounded.materials()).toEqual([large]);
    expect(statSync(ledger).size).toBeLessThanOrEqual(budget);
  });

  it("never drops a newer legal row in favor of an older smaller row during watermark compaction", async () => {
    const oldTiny = sampleMaterial("ref-old-tiny", "a");
    const newLarge = sampleMaterial("ref-new-large", "b".repeat(390));
    const oldTinyBytes = Buffer.byteLength(
      JSON.stringify(oldTiny) + "\n",
      "utf8",
    );
    const newLargeBytes = Buffer.byteLength(
      JSON.stringify(newLarge) + "\n",
      "utf8",
    );
    // Budget fits newLarge (with 20B margin) while the 80% watermark is smaller than newLarge
    // but still large enough to fit oldTiny.
    const budget = newLargeBytes + 20;
    const lowWatermark = Math.floor(budget * 0.8);
    expect(oldTinyBytes).toBeLessThanOrEqual(lowWatermark);
    expect(newLargeBytes).toBeGreaterThan(lowWatermark);
    expect(newLargeBytes).toBeLessThanOrEqual(budget);
    expect(oldTinyBytes + newLargeBytes).toBeGreaterThan(budget);

    const bounded = new CrystalStore(
      root,
      { tenantId: "tenant-hyst", accountId: "mat-mixed-empty" },
      { maxMaterialsBytes: budget },
    );
    await bounded.locked(() => undefined);
    const ledger = join(bounded.dir, "materials.jsonl");
    writeFileSync(
      ledger,
      JSON.stringify(oldTiny) + "\n" + JSON.stringify(newLarge) + "\n",
      { mode: 0o600 },
    );

    // Calling addMaterials([]) or adding only duplicates must keep newLarge, never oldTiny.
    await bounded.locked(() => bounded.addMaterials([]));
    expect(bounded.materials()).toEqual([newLarge]);
    expect(statSync(ledger).size).toBeLessThanOrEqual(budget);

    // Re-seed over budget and invoke addMaterials with a duplicate of oldTiny.
    writeFileSync(
      ledger,
      JSON.stringify(oldTiny) + "\n" + JSON.stringify(newLarge) + "\n",
      { mode: 0o600 },
    );
    await bounded.locked(() => bounded.addMaterials([oldTiny]));
    expect(bounded.materials()).toEqual([newLarge]);
    expect(statSync(ledger).size).toBeLessThanOrEqual(budget);
  });

  it("stops watermark walk contiguously without skipping a mid-large row to keep an oldest-tiny row", async () => {
    const oldestTiny = sampleMaterial("ref-oldest", "a");
    const midLarge = sampleMaterial("ref-mid", "m".repeat(820));
    const newestTiny = sampleMaterial("ref-newest", "z");
    const oldestBytes = Buffer.byteLength(
      JSON.stringify(oldestTiny) + "\n",
      "utf8",
    );
    const midBytes = Buffer.byteLength(JSON.stringify(midLarge) + "\n", "utf8");
    const newestBytes = Buffer.byteLength(
      JSON.stringify(newestTiny) + "\n",
      "utf8",
    );

    // Budget holds all three legal rows, while midLarge alone exceeds the 80% watermark
    // so a skipping walk would drop midLarge and keep [oldestTiny, newestTiny].
    const budget = oldestBytes + midBytes + newestBytes;
    const lowWatermark = Math.floor(budget * 0.8);
    expect(midBytes).toBeGreaterThan(lowWatermark);
    expect(newestBytes + oldestBytes).toBeLessThanOrEqual(lowWatermark);

    const bounded = new CrystalStore(
      root,
      { tenantId: "tenant-hyst", accountId: "mat-mixed-three" },
      { maxMaterialsBytes: budget },
    );
    await bounded.locked(() => undefined);
    const ledger = join(bounded.dir, "materials.jsonl");
    const evicted = sampleMaterial("ref-evicted", "e");
    writeFileSync(
      ledger,
      [evicted, oldestTiny, midLarge, newestTiny]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
      { mode: 0o600 },
    );

    await bounded.locked(() => bounded.addMaterials([]));
    // Must break at midLarge and keep only [newestTiny], never skipping midLarge to retain oldestTiny.
    expect(bounded.materials()).toEqual([newestTiny]);
    expect(statSync(ledger).size).toBeLessThanOrEqual(budget);
  });
});
