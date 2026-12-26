import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { REARVIEW_IPC } from "../shared/rearview-lingerx.js";
import {
  compareArchiveFilenames,
  createRearviewLocalStore,
  parseRearviewAckRequest,
  parseRearviewEntriesRequest,
  parseRearviewEntryRequest,
  parseRearviewFreezeRequest,
  parseRearviewOpenSnapshotsRequest,
  registerRearviewIpcHandlers,
} from "./desktop-ipc-rearview-lingerx.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), "lingerx-desktop-rearview-"),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("desktop-ipc-rearview-lingerx security validation", () => {
  it("rejects extra keys, forbidden prototype keys, and malformed IDs/filenames", () => {
    expect(() =>
      parseRearviewEntriesRequest({ limit: 10, extra: true }),
    ).toThrow();
    expect(() => parseRearviewEntriesRequest({ limit: 501 })).toThrow();
    expect(() => parseRearviewEntryRequest({ id: "../escape" })).toThrow();
    expect(() => parseRearviewEntryRequest({ id: "rv_SHORT" })).toThrow();
    expect(parseRearviewEntryRequest({ id: "rv_a1b2c3d4" })).toEqual({
      id: "rv_a1b2c3d4",
    });

    expect(() => parseRearviewFreezeRequest({ filter: "private" })).toThrow();
    expect(() => parseRearviewAckRequest({ milestone: -1 })).toThrow();
    expect(() => parseRearviewAckRequest({ milestone: 50_001 })).toThrow();
    expect(parseRearviewAckRequest({ milestone: 50_000 })).toEqual({
      milestone: 50_000,
    });
    expect(() =>
      parseRearviewOpenSnapshotsRequest({ filename: "../ledger.jsonl" }),
    ).toThrow();
    expect(() =>
      parseRearviewOpenSnapshotsRequest({
        filename: "rearview-2026-12-26-0810-a1b2c3d4.txt",
      }),
    ).not.toThrow();
    // Rejects legacy millisecond-epoch base36 filenames without minute+hex format.
    expect(() =>
      parseRearviewOpenSnapshotsRequest({
        filename: "rearview-2026-12-26-mj4xyz.txt",
      }),
    ).toThrow();

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerRearviewIpcHandlers({
      handleMainFrame: (channel, handler) => handlers.set(channel, handler),
      rejectForbiddenKeys,
      getRearviewDir: () => "/tmp/nonexistent-rearview",
    });

    expect([...handlers.keys()].sort()).toEqual(
      Object.values(REARVIEW_IPC).sort(),
    );

    const poisoned = JSON.parse('{"__proto__":{"polluted":true},"limit":5}');
    expect(() => handlers.get(REARVIEW_IPC.entries)!(poisoned)).toThrow(
      "Invalid IPC payload",
    );
  });
});

describe("desktop-ipc-rearview-lingerx local store & two-column isolation", () => {
  it("reads entries, computes stats, triggers local milestone notice, and freezes public-only snapshots", async () => {
    const dir = await makeTempDir();
    await mkdir(dir, { recursive: true });
    const lines = [
      JSON.stringify({
        i: "rv_11111111",
        t: "2026-12-26T08:00Z",
        c: "turn>read>provider",
        m: "\u2713",
        x: { roomId: "room-secret-1", runId: "run-secret-1" },
      }),
      JSON.stringify({
        i: "rv_22222222",
        t: "2026-12-26T08:05Z",
        c: "turn>bash!>provider",
        m: "!",
        x: { roomId: "room-secret-2", agentActorId: "actor-secret-2" },
      }),
      // Malformed / non-closed-vocabulary line must be silently ignored.
      JSON.stringify({
        i: "rv_33333333",
        t: "2026-12-26T08:06Z",
        c: "turn>secret_unknown_waypoint>provider",
        m: "\u2713",
      }),
    ];
    await writeFile(path.join(dir, "ledger.jsonl"), `${lines.join("\n")}\n`);
    await writeFile(
      path.join(dir, "meta.json"),
      JSON.stringify({ count: 100, lastMilestone: 100, ackedMilestone: 0 }),
    );

    const notified: number[] = [];
    const opened: string[] = [];
    const revealed: string[] = [];
    const nowMs = Date.UTC(2026, 11, 26, 8, 10, 45);
    const store = createRearviewLocalStore({
      getRearviewDir: () => dir,
      now: () => nowMs,
      notifyMilestone: (m) => notified.push(m),
      openPath: async (p) => {
        opened.push(p);
        return "";
      },
      showItemInFolder: (p) => revealed.push(p),
    });

    const status = await store.status();
    expect(status.count).toBe(100);
    expect(status.lastMilestone).toBe(100);
    expect(status.pendingMilestoneAck).toBe(true);
    expect(status.okCount).toBe(1);
    expect(status.errorCount).toBe(1);
    expect(status.unknownCount).toBe(0);
    expect(notified).toEqual([100]);

    // Renderer cannot spoof a future milestone beyond lastMilestone; ack writes ONLY ack.json.
    const clampedAck = await store.ack(50_000);
    expect(clampedAck.ackedMilestone).toBe(100);
    expect(clampedAck.pendingMilestoneAck).toBe(false);
    const metaAfterAck = JSON.parse(
      await readFile(path.join(dir, "meta.json"), "utf8"),
    ) as Record<string, unknown>;
    // Desktop MUST NEVER overwrite meta.json.
    expect(metaAfterAck.ackedMilestone).toBe(0);
    const ackFile = JSON.parse(
      await readFile(path.join(dir, "ack.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(ackFile).toEqual({ ackedMilestone: 100 });

    const allEntries = await store.entries({ limit: 10 });
    expect(allEntries.map((e) => e.i)).toEqual(["rv_22222222", "rv_11111111"]);
    expect(await store.entry("rv_22222222")).toMatchObject({
      i: "rv_22222222",
      x: { roomId: "room-secret-2" },
    });

    const frozen = await store.freeze({ filter: "all" });
    expect(frozen.lineCount).toBe(2);
    expect(frozen.filename).toMatch(
      /^rearview-2026-12-26-0810-[0-9a-f]{8}\.txt$/,
    );
    expect(frozen.filename).not.toContain(Math.floor(nowMs).toString(36));
    expect(frozen.content).not.toContain("room-secret");
    expect(frozen.content).not.toContain("run-secret");
    expect(frozen.content).not.toContain("actor-secret");
    expect(frozen.content).not.toContain(":45");
    // Chronological order in snapshot.
    const dataLines = frozen.content.trimEnd().split("\n").slice(3);
    expect(dataLines).toEqual([
      "2026-12-26T08:00Z rv_11111111 turn>read>provider \u2713",
      "2026-12-26T08:05Z rv_22222222 turn>bash!>provider !",
    ]);

    // Freeze automatically clears pending milestone ack.
    const statusAfterFreeze = await store.status();
    expect(statusAfterFreeze.pendingMilestoneAck).toBe(false);
    expect(statusAfterFreeze.ackedMilestone).toBe(100);

    const openFileRes = await store.openSnapshotsFolder(frozen.filename);
    expect(openFileRes.ok).toBe(true);
    expect(revealed).toEqual([frozen.path]);

    const openDirRes = await store.openSnapshotsFolder();
    expect(openDirRes.ok).toBe(true);
    expect(opened).toEqual([path.join(dir, "snapshots")]);
  });

  it("sorts same-month rollover archives chronologically (base before suffixed)", async () => {
    const dir = await makeTempDir();
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "ledger-202612.jsonl"),
      `${JSON.stringify({ i: "rv_aaaa0001", t: "2026-12-26T08:00Z", c: "turn>provider", m: "\u2713" })}\n`,
    );
    await writeFile(
      path.join(dir, "ledger-202612-0001.jsonl"),
      `${JSON.stringify({ i: "rv_aaaa0002", t: "2026-12-26T08:01Z", c: "turn>provider", m: "\u2713" })}\n`,
    );
    await writeFile(
      path.join(dir, "ledger-202612-0002.jsonl"),
      `${JSON.stringify({ i: "rv_aaaa0003", t: "2026-12-26T08:02Z", c: "turn>provider", m: "\u2713" })}\n`,
    );
    await writeFile(
      path.join(dir, "ledger.jsonl"),
      `${JSON.stringify({ i: "rv_aaaa0004", t: "2026-12-26T08:03Z", c: "turn>provider", m: "\u2713" })}\n`,
    );

    expect(
      [
        "ledger-202612-0002.jsonl",
        "ledger-202612.jsonl",
        "ledger-202612-0001.jsonl",
        "ledger-202611.jsonl",
      ].sort(compareArchiveFilenames),
    ).toEqual([
      "ledger-202611.jsonl",
      "ledger-202612.jsonl",
      "ledger-202612-0001.jsonl",
      "ledger-202612-0002.jsonl",
    ]);

    const store = createRearviewLocalStore({ getRearviewDir: () => dir });
    const newestFirst = await store.entries({ limit: 10 });
    expect(newestFirst.map((entry) => entry.i)).toEqual([
      "rv_aaaa0004",
      "rv_aaaa0003",
      "rv_aaaa0002",
      "rv_aaaa0001",
    ]);

    const frozen = await store.freeze({ filter: "all" });
    const ids = frozen.content
      .trimEnd()
      .split("\n")
      .slice(3)
      .map((line) => line.split(" ")[1]);
    expect(ids).toEqual([
      "rv_aaaa0001",
      "rv_aaaa0002",
      "rv_aaaa0003",
      "rv_aaaa0004",
    ]);
  });

  it("contains zero runtime electron imports or network/upload primitives in desktop Rearview IPC source", async () => {
    const source = await readFile(
      path.join(import.meta.dirname, "desktop-ipc-rearview-lingerx.ts"),
      "utf8",
    );
    expect(/^\s*import\s+(?!type\b).*["']electron["']/m.test(source)).toBe(
      false,
    );
    for (const pattern of [
      /\bfetch\s*\(/,
      /\bhttp\.request\b/,
      /\bhttps\.request\b/,
      /\bnet\.request\b/,
      /\baxios\b/,
      /setup-telemetry/,
    ]) {
      expect(pattern.test(source)).toBe(false);
    }
  });
});
