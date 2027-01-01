import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { readAgentServiceConfig } from "../../config.js";
import { createRearviewFeature, REARVIEW_FEATURE_ID } from "./feature.js";
import {
  compareArchiveFilenames,
  formatUtcMinute,
  MAX_LEDGER_LINE_BYTES,
  MAX_PENDING_LINES,
  REARVIEW_CHAIN_REGEX,
  REARVIEW_ID_REGEX,
  REARVIEW_TIME_REGEX,
  RearviewLedger,
} from "./ledger.js";
import {
  isValidWaypoint,
  LINGER_WAYPOINTS,
  MARK_ERROR,
  MARK_OK,
  MARK_UNKNOWN,
  toolToWaypoint,
  WAYPOINT_SET,
} from "./waypoints.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "lingerx-rearview-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("rearview closed vocabulary & prototype defenses", () => {
  it("maps built-ins, collapses MCP and plugins, and rejects prototype keys", () => {
    expect(toolToWaypoint("read_file")).toBe("read");
    expect(toolToWaypoint("apply_patch")).toBe("edit");
    expect(toolToWaypoint("web-search")).toBe("websearch");
    expect(toolToWaypoint("browser_click")).toBe("browser");
    expect(toolToWaypoint("cua_press_key")).toBe("computer_use");
    expect(toolToWaypoint("local_vault_search")).toBe("local_vault");
    expect(toolToWaypoint("wiki_write")).toBe("wiki");
    expect(toolToWaypoint("memory_read")).toBe("memory");

    // Private MCP server and tool names must collapse strictly to "mcp".
    expect(toolToWaypoint("mcp__corp_secret_crm__fetch_deals")).toBe("mcp");
    expect(toolToWaypoint("corp_secret__mcp")).toBe("mcp");
    expect(toolToWaypoint("mcp_private_vault_read")).toBe("mcp");
    expect(toolToWaypoint("mcp:internal:admin")).toBe("mcp");

    // Plugin tools collapse strictly to "plugin_tool".
    expect(toolToWaypoint("plugin_acme_billing")).toBe("plugin_tool");
    expect(toolToWaypoint("plugin:secret:run")).toBe("plugin_tool");
    expect(toolToWaypoint("plugin__private_runner")).toBe("plugin_tool");

    // Prototype pollution keys and arbitrary strings collapse to "tool".
    for (const protoKey of [
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ]) {
      expect(toolToWaypoint(protoKey)).toBe("tool");
      expect(isValidWaypoint(protoKey)).toBe(false);
    }

    expect(toolToWaypoint("sk-live-secret-token-999")).toBe("tool");
    expect(toolToWaypoint("/Users/alice/private/payroll.xlsx")).toBe("tool");
    expect(toolToWaypoint("")).toBe("tool");
    expect(toolToWaypoint(null)).toBe("tool");
    expect(toolToWaypoint(undefined)).toBe("tool");
  });

  it("drops non-vocabulary waypoints fail-closed in visit()", async () => {
    const dir = await makeTempDir();
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
    });
    try {
      ledger.begin("k1", "turn");
      ledger.visit("k1", "__proto__", MARK_ERROR);
      ledger.visit("k1", "constructor", MARK_ERROR);
      ledger.visit("k1", "sk-secret-key", MARK_ERROR);
      ledger.visit("k1", "mcp__private__tool", MARK_OK);
      ledger.visit("k1", "/etc/passwd", MARK_UNKNOWN);
      ledger.visit("k1", "read", MARK_OK);
      const record = ledger.end("k1", MARK_OK);
      expect(record?.c).toBe("turn>read");
      expect(record?.m).toBe(MARK_OK);
    } finally {
      await ledger.close();
    }
  });
});

describe("rearview honest receipts (monotonic downgrade ✓ -> ? -> !)", () => {
  it("counts a replayed pending call only once and keeps distinct calls pending", async () => {
    const ledger = new RearviewLedger({
      directory: await makeTempDir(),
      disableStaleTimer: true,
    });
    try {
      ledger.begin("replay");
      ledger.toolCalled("replay", "c1", "read");
      ledger.toolCalled("replay", "c1", "read");
      ledger.toolCalled("replay", "c2", "read");
      ledger.toolReturned("replay", "c1", "read", false);
      ledger.toolReturned("replay", "c2", "read", false);
      expect(ledger.end("replay", MARK_OK)?.c).toBe("turn>read");
    } finally {
      await ledger.close();
    }
  });

  it("never overwrites ! back to ✓ when a retried tool call succeeds", async () => {
    const dir = await makeTempDir();
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
    });
    try {
      ledger.begin("run-retry", "turn", { roomId: "room-secret-1" });
      ledger.toolCalled("run-retry", "c1", "read_file");
      ledger.toolReturned("run-retry", "c1", "read_file", true);
      // Subsequent retry on the same waypoint succeeds, but ! must stick.
      ledger.toolCalled("run-retry", "c2", "read_file");
      ledger.toolReturned("run-retry", "c2", "read_file", false);
      ledger.modelResponded("run-retry");
      const record = ledger.end("run-retry", MARK_OK);
      expect(record?.c).toBe("turn>read!>provider");
      expect(record?.m).toBe(MARK_OK);
    } finally {
      await ledger.close();
    }
  });

  it("resolves tool ? to ✓ only when the sole remaining pending call returns without error", async () => {
    const dir = await makeTempDir();
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
    });
    try {
      // Two overlapping calls on read: only resolves after both return ok.
      ledger.begin("overlap-ok", "turn");
      ledger.toolCalled("overlap-ok", "c1", "read");
      ledger.toolCalled("overlap-ok", "c2", "read");
      ledger.toolReturned("overlap-ok", "c1", "read", false);
      ledger.toolReturned("overlap-ok", "c2", "read", false);
      ledger.modelResponded("overlap-ok");
      expect(ledger.end("overlap-ok", MARK_OK)?.c).toBe("turn>read>provider");

      // Two overlapping calls where one never returns: stays read?.
      ledger.begin("overlap-hanging", "turn");
      ledger.toolCalled("overlap-hanging", "c1", "bash");
      ledger.toolCalled("overlap-hanging", "c2", "bash");
      ledger.toolReturned("overlap-hanging", "c1", "bash", false);
      ledger.modelResponded("overlap-hanging");
      expect(ledger.end("overlap-hanging", MARK_OK)?.c).toBe(
        "turn>bash?>provider",
      );
    } finally {
      await ledger.close();
    }
  });

  it("settles unclosed chain as ? on repeated begin() and on stale sweep > 60m", async () => {
    const dir = await makeTempDir();
    let nowMs = Date.UTC(2026, 11, 26, 9, 0, 35, 123);
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
      now: () => nowMs,
    });
    try {
      ledger.begin("k-reopen", "turn");
      ledger.toolCalled("k-reopen", "c1", "grep");
      // Second begin on same key settles previous open chain as ?.
      ledger.begin("k-reopen", "turn");
      ledger.modelResponded("k-reopen");
      ledger.end("k-reopen", MARK_OK);

      // Open another chain and advance past 60m stale threshold.
      ledger.begin("k-stale", "agent");
      ledger.toolCalled("k-stale", "c2", "websearch");
      nowMs += 61 * 60 * 1000;
      const swept = ledger.sweepStale();
      expect(swept).toBe(1);

      const entries = await ledger.readAllChronological();
      expect(entries.map((entry) => [entry.c, entry.m])).toEqual([
        ["turn>grep?", MARK_UNKNOWN],
        ["turn>provider", MARK_OK],
        ["agent>websearch?", MARK_UNKNOWN],
      ]);
      // Timestamps are strictly minute-precision UTC with no seconds.
      for (const entry of entries) {
        expect(entry.t).toMatch(REARVIEW_TIME_REGEX);
      }
      expect(formatUtcMinute(Date.UTC(2026, 11, 26, 9, 12, 59, 999))).toBe(
        "2026-12-26T09:12Z",
      );
    } finally {
      await ledger.close();
    }
  });
});

describe("rearview feature lifecycle integration", () => {
  it("tracks references without auto-injecting, separates alter_ego runs, and handles all terminals", async () => {
    const dir = await makeTempDir();
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
    });
    try {
      const feature = createRearviewFeature({ ledger });
      expect(feature.id).toBe(REARVIEW_FEATURE_ID);

      const metaView = {
        ref: { kind: "meta", agentId: "agent-1", roomId: "room-alpha" },
        actorId: "actor-1",
      };
      const metaHandlers = feature.context.create(metaView);

      // 1. Normal turn with document reference (never auto-injects into prompt).
      const contribution = metaHandlers.prepareInput(metaView, {
        documentReferences: [{ documentId: "doc-secret-99" }],
      });
      expect(contribution).toBeNull();
      expect(
        metaHandlers.onRunEvent(metaView, { type: "run.started" }),
      ).toBeNull();
      metaHandlers.onRunEvent(metaView, {
        type: "tool.called",
        callId: "t1",
        toolName: "mcp__private_github__list_prs",
      });
      metaHandlers.onRunEvent(metaView, {
        type: "tool.returned",
        callId: "t1",
        toolName: "mcp__private_github__list_prs",
        isError: false,
      });
      metaHandlers.onRunEvent(metaView, { type: "model.responded" });
      metaHandlers.onRunTerminal(metaView, {
        runId: "run-1",
        terminal: { type: "succeeded" },
      });

      // 2. Succeeded without model.responded -> conservatively marked ?.
      metaHandlers.onRunEvent(metaView, { type: "run.started" });
      metaHandlers.onRunTerminal(metaView, {
        runId: "run-no-provider",
        terminal: { type: "succeeded" },
      });

      // 3. Failed with execution_outcome_unknown -> provider? + ?.
      metaHandlers.onRunEvent(metaView, { type: "run.started" });
      metaHandlers.onRunTerminal(metaView, {
        runId: "run-unknown",
        terminal: {
          type: "failed",
          failure: { code: "execution_outcome_unknown" },
        },
      });

      // 4. Failed with airgap_cloud_model_blocked -> provider! + !.
      metaHandlers.onRunEvent(metaView, { type: "run.started" });
      metaHandlers.onRunTerminal(metaView, {
        runId: "run-airgap",
        terminal: {
          type: "failed",
          failure: { code: "airgap_cloud_model_blocked" },
        },
      });

      // 5. Canceled -> ?.
      metaHandlers.onRunEvent(metaView, { type: "run.started" });
      metaHandlers.onRunTerminal(metaView, {
        runId: "run-canceled",
        terminal: { type: "canceled" },
      });

      // 6. Parallel alter_ego subagent produces independent agent>... row.
      const subView = {
        ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-7" },
        actorId: "actor-1",
      };
      const subHandlers = feature.context.create(subView);
      subHandlers.onRunEvent(subView, { type: "run.started" });
      subHandlers.onRunEvent(subView, {
        type: "tool.called",
        callId: "s1",
        toolName: "read_file",
      });
      subHandlers.onRunEvent(subView, {
        type: "tool.returned",
        callId: "s1",
        toolName: "read_file",
        isError: false,
      });
      subHandlers.onRunEvent(subView, { type: "model.responded" });
      subHandlers.onRunTerminal(subView, {
        runId: "run-sub-1",
        terminal: { type: "succeeded" },
      });

      const entries = await ledger.readAllChronological();
      expect(entries.map((entry) => [entry.c, entry.m])).toEqual([
        ["turn>reference>mcp>provider", MARK_OK],
        ["turn", MARK_UNKNOWN],
        ["turn>provider?", MARK_UNKNOWN],
        ["turn>provider!", MARK_ERROR],
        ["turn", MARK_UNKNOWN],
        ["agent>read>provider", MARK_OK],
      ]);
      expect(entries[0]?.x).toEqual({
        roomId: "room-alpha",
        runId: "run-1",
        agentActorId: "actor-1",
      });
      expect(entries[5]?.x).toEqual({
        runId: "run-sub-1",
        agentActorId: "actor-1",
      });
    } finally {
      await ledger.close();
    }
  });
});

describe("rearview two-column isolation, milestones, permissions, and rollover", () => {
  it("exports strictly 4 public columns in freeze(), preserves ackedMilestone on flush(), and enforces 0700/0600 permissions", async () => {
    const dir = await makeTempDir();
    const reached: Array<[number, number]> = [];
    const nowMs = Date.UTC(2026, 11, 26, 10, 15, 42, 500);
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
      now: () => nowMs,
      onMilestoneReached: (milestone, count) => {
        reached.push([milestone, count]);
      },
    });
    try {
      for (let index = 0; index < 100; index += 1) {
        const key = `k-${index}`;
        ledger.begin(key, "turn", {
          roomId: `room-private-${index}`,
          runId: `run-private-${index}`,
          agentActorId: `actor-private-${index}`,
        });
        if (index % 10 === 0) {
          ledger.toolCalled(key, "c1", "bash");
          ledger.toolReturned(key, "c1", "bash", true);
          ledger.visit(key, "provider", MARK_ERROR);
          ledger.end(key, MARK_ERROR);
        } else {
          ledger.modelResponded(key);
          ledger.end(key, MARK_OK);
        }
      }
      await ledger.flush();

      expect(reached).toEqual([[100, 100]]);
      const statusBeforeAck = await ledger.status();
      expect(statusBeforeAck.count).toBe(100);
      expect(statusBeforeAck.lastMilestone).toBe(100);
      expect(statusBeforeAck.ackedMilestone).toBe(0);
      expect(statusBeforeAck.pendingMilestoneAck).toBe(true);

      // Explicit ack clears pending dot; subsequent flush MUST preserve ackedMilestone.
      await ledger.ack();
      ledger.begin("k-after-ack", "turn", { roomId: "room-after-ack" });
      ledger.modelResponded("k-after-ack");
      ledger.end("k-after-ack", MARK_OK);
      await ledger.flush();

      const metaAfterFlush = await ledger.readMeta();
      expect(metaAfterFlush.count).toBe(101);
      expect(metaAfterFlush.lastMilestone).toBe(100);
      expect(metaAfterFlush.ackedMilestone).toBe(100);
      expect((await ledger.status()).pendingMilestoneAck).toBe(false);

      // Freeze public snapshot: strictly 4 public columns only, zero private metadata,
      // and minute-precision + random hex filename (no millisecond timestamp leak).
      const snapshot = await ledger.freeze({ filter: "all" });
      expect(snapshot.lineCount).toBe(101);
      expect(snapshot.filename).toMatch(
        /^rearview-2026-12-26-1015-[0-9a-f]{8}\.txt$/,
      );
      expect(snapshot.filename).not.toContain(Math.floor(nowMs).toString(36));
      expect(snapshot.filename).not.toContain(String(nowMs));
      const diskSnapshot = await readFile(snapshot.path, "utf8");
      expect(diskSnapshot).toBe(snapshot.content);
      expect(diskSnapshot).not.toContain("room-private");
      expect(diskSnapshot).not.toContain("run-private");
      expect(diskSnapshot).not.toContain("actor-private");
      expect(diskSnapshot).not.toContain("room-after-ack");
      expect(diskSnapshot).not.toContain(":42");
      const lines = diskSnapshot.trimEnd().split("\n");
      expect(lines.slice(0, 3).every((line) => line.startsWith("# "))).toBe(
        true,
      );
      for (const dataLine of lines.slice(3)) {
        const parts = dataLine.split(" ");
        expect(parts).toHaveLength(4);
        expect(parts[0]).toMatch(REARVIEW_TIME_REGEX);
        expect(parts[1]).toMatch(REARVIEW_ID_REGEX);
        expect(parts[2]).toMatch(REARVIEW_CHAIN_REGEX);
        expect([MARK_OK, MARK_UNKNOWN, MARK_ERROR]).toContain(parts[3]);
      }

      // Single-writer separation: meta.json contains strictly { count, lastMilestone },
      // while ack.json owns { ackedMilestone }.
      const rawMetaJson = JSON.parse(
        await readFile(ledger.metaPath, "utf8"),
      ) as Record<string, unknown>;
      expect(Object.keys(rawMetaJson).sort()).toEqual([
        "count",
        "lastMilestone",
      ]);
      const rawAckJson = JSON.parse(
        await readFile(ledger.ackPath, "utf8"),
      ) as Record<string, unknown>;
      expect(rawAckJson).toEqual({ ackedMilestone: 100 });

      // Issues-only freeze contains only ! and ? entries.
      const issuesSnapshot = await ledger.freeze({ filter: "issues" });
      expect(issuesSnapshot.lineCount).toBe(10);

      if (process.platform !== "win32") {
        const dirMode = (await stat(dir)).mode & 0o777;
        const ledgerMode = (await stat(ledger.ledgerPath)).mode & 0o777;
        const metaMode = (await stat(ledger.metaPath)).mode & 0o777;
        const ackMode = (await stat(ledger.ackPath)).mode & 0o777;
        const snapMode = (await stat(snapshot.path)).mode & 0o777;
        expect(dirMode).toBe(0o700);
        expect(ledgerMode).toBe(0o600);
        expect(metaMode).toBe(0o600);
        expect(ackMode).toBe(0o600);
        expect(snapMode).toBe(0o600);
      }
    } finally {
      await ledger.close();
    }
  });

  it("clamps ack() milestone to lastMilestone so future milestones cannot be spoofed", async () => {
    const dir = await makeTempDir();
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
    });
    try {
      for (let index = 0; index < 100; index += 1) {
        ledger.begin(`clamp-${index}`, "turn");
        ledger.modelResponded(`clamp-${index}`);
        ledger.end(`clamp-${index}`, MARK_OK);
      }
      await ledger.flush();

      const acked = await ledger.ack(50_000);
      expect(acked.lastMilestone).toBe(100);
      expect(acked.ackedMilestone).toBe(100);
      expect((await ledger.status()).pendingMilestoneAck).toBe(false);
    } finally {
      await ledger.close();
    }
  });

  it("preserves exact chronological order across multiple same-month rollovers without clobbering", async () => {
    const dir = await makeTempDir();
    const fixedNow = Date.UTC(2026, 11, 26, 12, 0, 0);
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
      maxLedgerFileBytes: MAX_LEDGER_LINE_BYTES * 2,
      now: () => fixedNow,
    });
    try {
      const insertedRoomIds: string[] = [];
      for (let index = 0; index < 30; index += 1) {
        const roomId = `r-${String(index).padStart(2, "0")}`;
        insertedRoomIds.push(roomId);
        ledger.begin(`roll-${index}`, "turn", { roomId });
        ledger.toolCalled(`roll-${index}`, "c1", "websearch");
        ledger.toolReturned(`roll-${index}`, "c1", "websearch", false);
        ledger.modelResponded(`roll-${index}`);
        ledger.end(`roll-${index}`, MARK_OK);
        await ledger.flush();
      }
      const files = await readdir(dir);
      const archives = files
        .filter((name) => /^ledger-202612.*\.jsonl$/.test(name))
        .sort(compareArchiveFilenames);
      // Multiple same-month rollovers must produce base + numbered suffixed archives in order.
      expect(archives.length).toBeGreaterThanOrEqual(3);
      expect(archives[0]).toBe("ledger-202612.jsonl");
      expect(archives[1]).toBe("ledger-202612-0001.jsonl");
      expect(archives[2]).toBe("ledger-202612-0002.jsonl");

      // Chronological order must match exact insertion order across all archives + active file.
      const all = await ledger.readAllChronological();
      expect(all.map((entry) => entry.x?.roomId)).toEqual(insertedRoomIds);
      expect((await ledger.stats()).total).toBe(30);

      // Freeze outputs exact chronological order.
      const frozen = await ledger.freeze({ filter: "all" });
      const frozenIds = frozen.content
        .trimEnd()
        .split("\n")
        .slice(3)
        .map((line) => line.split(" ")[1]);
      expect(frozenIds).toEqual(all.map((entry) => entry.i));

      // readEntries() returns exact newest-first order.
      const newestFirst = await ledger.readEntries({ limit: 30 });
      expect(newestFirst.map((entry) => entry.x?.roomId)).toEqual(
        [...insertedRoomIds].reverse(),
      );

      const diff = await ledger.diff(newestFirst[0]!.i, newestFirst[1]!.i);
      expect(diff?.sameChain).toBe(true);
    } finally {
      await ledger.close();
    }
  });

  it("prevents lost ack updates and count double-counting under concurrent flush() + ack() / freeze()", async () => {
    const dir = await makeTempDir();
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
    });
    try {
      // Seed 100 entries so milestone 100 is reached.
      for (let index = 0; index < 100; index += 1) {
        ledger.begin(`seed-${index}`, "turn");
        ledger.modelResponded(`seed-${index}`);
        ledger.end(`seed-${index}`, MARK_OK);
      }
      await ledger.flush();

      // Interleave 20 concurrent flush batches with external ack.json writes (Desktop writer)
      // and ledger.freeze() calls.
      const ackPath = ledger.ackPath;
      const concurrentOps: Promise<unknown>[] = [];
      for (let round = 0; round < 20; round += 1) {
        ledger.begin(`race-${round}`, "turn", { roomId: `room-race-${round}` });
        ledger.modelResponded(`race-${round}`);
        ledger.end(`race-${round}`, MARK_OK);
        concurrentOps.push(ledger.flush());
        if (round === 3) {
          // Simulate Desktop writing ack.json concurrently while node-services flushes meta.json.
          concurrentOps.push(
            writeFile(ackPath, `${JSON.stringify({ ackedMilestone: 100 })}\n`, {
              mode: 0o600,
            }),
          );
        }
        if (round === 10) {
          concurrentOps.push(ledger.freeze({ filter: "all" }));
        }
      }
      await Promise.all(concurrentOps);
      await ledger.flush();

      const status = await ledger.status();
      const rawMeta = JSON.parse(
        await readFile(ledger.metaPath, "utf8"),
      ) as Record<string, unknown>;
      expect(rawMeta.count).toBe(120);
      expect(status.count).toBe(120);
      expect(status.ackedMilestone).toBe(100);
      expect(status.pendingMilestoneAck).toBe(false);
    } finally {
      await ledger.close();
    }
  });

  it("retains pending lines across failed flush() and persists them on subsequent retry", async () => {
    const dir = await makeTempDir();
    const flushErrors: Array<{ error: unknown; droppedCount: number }> = [];
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
      onFlushError: (error, droppedCount) => {
        flushErrors.push({ error, droppedCount });
      },
    });
    try {
      // Block appendFile deterministically across all OSes/users by placing a directory at ledger.jsonl.
      await mkdir(ledger.ledgerPath, { recursive: true });

      ledger.begin("retry-1", "turn", { roomId: "r-retry-1" });
      ledger.modelResponded("retry-1");
      const first = ledger.end("retry-1", MARK_OK);

      ledger.begin("retry-2", "turn", { roomId: "r-retry-2" });
      ledger.modelResponded("retry-2");
      const second = ledger.end("retry-2", MARK_OK);

      await expect(ledger.flush()).rejects.toThrow();
      expect(flushErrors).toHaveLength(1);
      expect(flushErrors[0]?.droppedCount).toBe(0);

      // Remove the blocking directory and retry flush with a third entry.
      await rm(ledger.ledgerPath, { recursive: true, force: true });
      ledger.begin("retry-3", "turn", { roomId: "r-retry-3" });
      ledger.modelResponded("retry-3");
      const third = ledger.end("retry-3", MARK_OK);

      await ledger.flush();

      const persisted = await ledger.readAllChronological();
      expect(persisted.map((entry) => entry.i)).toEqual([
        first!.i,
        second!.i,
        third!.i,
      ]);
      expect((await ledger.readMeta()).count).toBe(3);

      // Confirm MAX_PENDING_LINES constant stays safely bounded.
      expect(MAX_PENDING_LINES).toBe(2000);
    } finally {
      await rm(ledger.ledgerPath, { recursive: true, force: true }).catch(
        () => undefined,
      );
      await ledger.close();
    }
  });
});

describe("rearview property/fuzz privacy leakage test", () => {
  it("never leaks secrets, file paths, prompts, private MCP names, or prototype keys into ledger or snapshots", async () => {
    const dir = await makeTempDir();
    const ledger = new RearviewLedger({
      directory: dir,
      disableStaleTimer: true,
      flushDelayMs: 0,
    });

    const sensitiveTokens = [
      "sk-proj-ULTRA_SECRET_KEY_987654",
      "/Users/alice/Documents/tax-return-2026.pdf",
      "\u673a\u5bc6\u63d0\u793a\u8bcd\u5185\u5bb9",
      "corp_secret_billing_server",
      "my_private_custom_skill",
    ];

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.record({
              toolName: fc.oneof(
                fc.constantFrom(...sensitiveTokens),
                fc.constant("mcp__corp_secret_billing_server__charge"),
                fc.constant("plugin__my_private_custom_skill"),
                fc.constantFrom(
                  "__proto__",
                  "constructor",
                  "prototype",
                  "toString",
                ),
                fc.string({ minLength: 0, maxLength: 60 }),
              ),
              rawWaypoint: fc.oneof(
                fc.constantFrom(...sensitiveTokens),
                fc.constantFrom("__proto__", "constructor", "prototype"),
                fc.constantFrom(...LINGER_WAYPOINTS),
                fc.string({ minLength: 0, maxLength: 40 }),
              ),
              isError: fc.boolean(),
            }),
            { minLength: 1, maxLength: 8 },
          ),
          async (steps) => {
            const key = `fuzz-${Math.random().toString(36).slice(2)}`;
            ledger.begin(key, "turn", {
              roomId: "room-fuzz-private-id",
              runId: "run-fuzz-private-id",
            });
            for (let idx = 0; idx < steps.length; idx += 1) {
              const step = steps[idx]!;
              ledger.visit(
                key,
                step.rawWaypoint,
                step.isError ? MARK_ERROR : MARK_OK,
              );
              ledger.toolCalled(key, `c${idx}`, step.toolName);
              ledger.toolReturned(key, `c${idx}`, step.toolName, step.isError);
            }
            ledger.modelResponded(key);
            const record = ledger.end(key, MARK_OK);
            expect(record).toBeDefined();
            expect(record!.c).toMatch(REARVIEW_CHAIN_REGEX);
            for (const segment of record!.c.split(">")) {
              const cleanName = segment.replace(/[!?]$/, "");
              expect(WAYPOINT_SET.has(cleanName)).toBe(true);
            }
          },
        ),
        { numRuns: 40 },
      );

      await ledger.flush();
      const ledgerRaw = await readFile(ledger.ledgerPath, "utf8");
      for (const line of ledgerRaw.trim().split("\n")) {
        expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(
          MAX_LEDGER_LINE_BYTES,
        );
      }
      for (const token of sensitiveTokens) {
        expect(ledgerRaw).not.toContain(token);
      }

      const frozen = await ledger.freeze({ filter: "all" });
      for (const token of [
        ...sensitiveTokens,
        "room-fuzz-private-id",
        "run-fuzz-private-id",
      ]) {
        expect(frozen.content).not.toContain(token);
      }
    } finally {
      await ledger.close();
    }
  });
});

describe("rearview hard static zero-upload guard", () => {
  it("contains zero network or telemetry upload primitives in rearview-lingerx/", async () => {
    const featureDir = import.meta.dirname;
    const entries = await readdir(featureDir, { withFileTypes: true });
    const sourceFiles = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.includes(".test."),
      )
      .map((entry) => path.join(featureDir, entry.name));

    expect(sourceFiles.length).toBeGreaterThanOrEqual(3);

    const forbiddenPatterns: readonly [string, RegExp][] = [
      ["fetch(", /\bfetch\s*\(/],
      ["http.request", /\bhttp\.request\b/],
      ["https.request", /\bhttps\.request\b/],
      ["net.request", /\bnet\.request\b/],
      ["axios", /\baxios\b/],
      ["setup-telemetry", /setup-telemetry/],
    ];

    for (const filePath of sourceFiles) {
      const content = await readFile(filePath, "utf8");
      for (const [label, pattern] of forbiddenPatterns) {
        expect(
          pattern.test(content),
          `${path.basename(filePath)} must never contain ${label}`,
        ).toBe(false);
      }
    }
  });
});

describe.skipIf(process.platform === "win32")(
  "rearview POSIX confined file I/O security (#3506 P1-3)",
  () => {
    function countOpenFds(): number {
      const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
      return fs.readdirSync(fdDir).length;
    }

    it("fails fast (<100ms) on mkfifo meta.json, ack.json, and ledger.jsonl without hanging libuv", async () => {
      const dir = await makeTempDir("lingerx-rearview-fifo-");
      const ledger = new RearviewLedger({
        directory: dir,
        disableStaleTimer: true,
        flushDelayMs: 0,
      });
      try {
        execFileSync("mkfifo", [ledger.metaPath], { windowsHide: true });
        execFileSync("mkfifo", [ledger.ackPath], { windowsHide: true });
        execFileSync("mkfifo", [ledger.ledgerPath], { windowsHide: true });

        const fdsBefore = countOpenFds();

        const metaStart = performance.now();
        const meta = await ledger.readMeta();
        expect(performance.now() - metaStart).toBeLessThan(100);
        expect(meta).toEqual({
          count: 0,
          lastMilestone: 0,
          ackedMilestone: 0,
        });

        const readStart = performance.now();
        const records = await ledger.readAllChronological();
        expect(performance.now() - readStart).toBeLessThan(100);
        expect(records).toEqual([]);

        ledger.begin("fifo-flush", "turn");
        ledger.modelResponded("fifo-flush");
        ledger.end("fifo-flush", MARK_OK);

        const flushStart = performance.now();
        await expect(ledger.flush()).rejects.toThrow(/regular file/i);
        expect(performance.now() - flushStart).toBeLessThan(100);
        expect(countOpenFds() - fdsBefore).toBe(0);
      } finally {
        await unlink(ledger.metaPath).catch(() => undefined);
        await unlink(ledger.ackPath).catch(() => undefined);
        await unlink(ledger.ledgerPath).catch(() => undefined);
        await ledger.close().catch(() => undefined);
      }
    });

    it("rejects symlink, hardlink, and FIFO ledger.jsonl / meta.json on flush() leaving external victims untouched and recovers cleanly", async () => {
      const baseDir = await makeTempDir("lingerx-rearview-confined-");
      const ledgerDir = path.join(baseDir, "ledger");
      const outsideDir = path.join(baseDir, "outside");
      await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
      await mkdir(outsideDir, { recursive: true, mode: 0o700 });

      const victimLedger = path.join(outsideDir, "victim-ledger.log");
      const victimMeta = path.join(outsideDir, "victim-meta.json");
      await writeFile(victimLedger, "EXTERNAL_LEDGER_VICTIM\n", {
        mode: 0o600,
      });
      await writeFile(victimMeta, '{"victim":true}\n', { mode: 0o600 });

      const ledger = new RearviewLedger({
        directory: ledgerDir,
        disableStaleTimer: true,
        flushDelayMs: 0,
      });
      try {
        // 1. Symlink ledger.jsonl -> external victim: flush rejects, victim untouched.
        await symlink(victimLedger, ledger.ledgerPath);
        ledger.begin("k-sym", "turn");
        ledger.modelResponded("k-sym");
        const symRecord = ledger.end("k-sym", MARK_OK);
        await expect(ledger.flush()).rejects.toThrow(/symlink/i);
        expect(await readFile(victimLedger, "utf8")).toBe(
          "EXTERNAL_LEDGER_VICTIM\n",
        );

        // 2. Hardlink ledger.jsonl <-> external victim (nlink=2): flush rejects, victim untouched.
        await unlink(ledger.ledgerPath);
        await link(victimLedger, ledger.ledgerPath);
        await expect(ledger.flush()).rejects.toThrow(/hard-?link/i);
        expect(await readFile(victimLedger, "utf8")).toBe(
          "EXTERNAL_LEDGER_VICTIM\n",
        );
        expect((await lstat(victimLedger, { bigint: true })).nlink).toBe(2n);

        // 3. Symlinked ledger directory rejects flush with 0 writes in outsideDir.
        const linkedLedgerDir = path.join(baseDir, "linked-ledger");
        await symlink(outsideDir, linkedLedgerDir);
        const linkedLedger = new RearviewLedger({
          directory: linkedLedgerDir,
          disableStaleTimer: true,
          flushDelayMs: 0,
        });
        try {
          linkedLedger.begin("k-dir", "turn");
          linkedLedger.modelResponded("k-dir");
          linkedLedger.end("k-dir", MARK_OK);
          await expect(linkedLedger.flush()).rejects.toThrow(/symlink/i);
          expect((await readdir(outsideDir)).sort()).toEqual([
            "victim-ledger.log",
            "victim-meta.json",
          ]);
        } finally {
          await linkedLedger.close().catch(() => undefined);
        }

        // 4. Symlink meta.json -> external victim: flush rejects and leaves victimMeta untouched.
        await unlink(ledger.ledgerPath);
        await symlink(victimMeta, ledger.metaPath);
        await expect(ledger.flush()).rejects.toThrow(/symlink/i);
        expect(await readFile(victimMeta, "utf8")).toBe('{"victim":true}\n');

        // 5. Remove poisoned meta.json and verify benign flush + read + ack succeed cleanly.
        await unlink(ledger.metaPath);
        ledger.begin("k-benign", "turn");
        ledger.modelResponded("k-benign");
        const benignRecord = ledger.end("k-benign", MARK_OK);
        await ledger.flush();

        const persisted = await ledger.readAllChronological();
        expect(persisted.map((r) => r.i)).toContain(symRecord!.i);
        expect(persisted.map((r) => r.i)).toContain(benignRecord!.i);
        expect((await lstat(ledger.ledgerPath)).mode & 0o777).toBe(0o600);
        expect((await lstat(ledger.metaPath)).mode & 0o777).toBe(0o600);
      } finally {
        await ledger.close().catch(() => undefined);
      }
    });
  },
);

describe("agent config LINGER_REARVIEW_DIR", () => {
  it("uses LINGER_REARVIEW_DIR when set and falls back to <home>/rearview", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "test-seed-1234567890-abcdef1234567890",
      LINGER_HOME: "/tmp/linger-home-test",
    };
    const fallbackConfig = readAgentServiceConfig(baseEnv);
    expect(fallbackConfig.rearviewDir).toBe(
      path.join(fallbackConfig.home, "rearview"),
    );

    const customConfig = readAgentServiceConfig({
      ...baseEnv,
      LINGER_REARVIEW_DIR: " /tmp/custom-rearview-dir ",
    });
    expect(customConfig.rearviewDir).toBe("/tmp/custom-rearview-dir");
  });
});
