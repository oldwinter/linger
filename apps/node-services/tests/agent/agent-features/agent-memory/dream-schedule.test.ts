import { describe, expect, it, vi } from "vitest";
import {
  AgentMemoryCoordinator,
  type AgentMemoryHost,
} from "../../../../src/agent/agent-features/agent-memory/coordinator.js";
import {
  createMemoryClient,
  type MemoryClient,
  type MemoryDocument,
} from "../../../../src/agent/agent-features/agent-memory/client.js";
import {
  AgentMemoryDreamScheduler,
  dreamSlotAt,
  inspectMemoryMetrics,
} from "../../../../src/agent/agent-features/agent-memory/dream-schedule.js";
import {
  buildBoundedAnnotatedMemory,
  makeRetiredMemoryEntry,
} from "../../../../src/agent/agent-features/agent-memory/tidyup.js";
import { MemoryTurnGuard } from "../../../../src/agent/agent-features/agent-memory/guardrail.js";
import { encodeExecutionContextRef } from "../../../../src/agent/executor/context-ref.js";
import {
  createRuntimeModelCall,
  ModelCallError,
  type ModelCall,
  type ModelCallRequest,
  type RuntimeModelGateway,
} from "../../../../src/runtime-model-call.js";
import type { TeamHubRuntimeStateClient } from "../../../../src/agent/executor/teamhub-runtime-state-client.js";
import { modelCallPolicies } from "../../../../src/model-tasks.js";
import { stubModelCall } from "../../../model-call-stub.js";

const OWNER = { tenantId: "tenant-1", ownerActorId: "owner-1" };
const ATTEMPTS = modelCallPolicies.agent_memory.attempts;

function createDreamFixture(options: {
  readonly startNow: number;
  readonly hasPendingWork?: () => boolean;
  readonly contextWindow?: () => number | undefined;
  readonly memoryTurnGuard?: MemoryTurnGuard;
  readonly dream?: Parameters<
    typeof AgentMemoryDreamScheduler extends new (c?: infer C) => unknown
      ? (c?: C) => void
      : never
  >[0];
}) {
  const clock = { now: options.startNow };
  const documents = new Map<string, MemoryDocument>();
  const host = {
    getGhost: vi.fn(async () => ({
      runtime: {
        type: "local",
        placement: {
          ...OWNER,
          computerId: "computer-1",
          runtimeType: "codex",
        },
      },
    })),
    inspectDebugContextHistory: vi.fn(),
  } as unknown as AgentMemoryHost;
  const runtimeState = {
    listContexts: async (id?: string) => [
      {
        ref: {
          kind: "meta" as const,
          agent_id: id ?? "A",
          room_id: `room-${id ?? "A"}`,
        },
        context_key: encodeExecutionContextRef({
          kind: "meta",
          agentId: id ?? "A",
          roomId: `room-${id ?? "A"}`,
        }),
        next_input_sequence: "1",
      },
    ],
    getWorkState: vi.fn(async () => ({
      has_pending_work: options.hasPendingWork?.() ?? false,
    })),
  } as unknown as TeamHubRuntimeStateClient;
  const memory: MemoryClient = {
    read: vi.fn(async (id: string) =>
      structuredClone(
        documents.get(id) ?? {
          revision: 0,
          summary: "",
          memory: "",
          sessions: {},
          cursors: {},
        },
      ),
    ),
    commit: vi.fn(async (id, document) => {
      if ((documents.get(id)?.revision ?? 0) !== document.revision) {
        throw new Error("CAS conflict");
      }
      const next = structuredClone({
        ...document,
        revision: document.revision + 1,
      });
      documents.set(id, next);
      return next;
    }),
  };
  const respond = vi.fn<
    (request: ModelCallRequest) => Promise<Record<string, unknown>>
  >(async () => ({
    summary: "Compact index summary",
    edits: [],
    ops: [],
  }));
  const modelCall: ModelCall = stubModelCall({
    contextWindow: async () => options.contextWindow?.(),
    call: async (request) => {
      for (let attempt = 1; ; attempt += 1) {
        const output = await respond(request);
        const problem = await request.validate?.(output);
        if (problem === undefined) return { output, model: "codex" };
        if (attempt >= ATTEMPTS) {
          throw new ModelCallError("invalid_output", problem);
        }
      }
    },
  });
  const logger = { log: vi.fn() };
  const coordinator = new AgentMemoryCoordinator({
    host,
    runtimeState,
    memory,
    modelCall,
    logger,
    canReadHistory: () => false,
    now: () => clock.now,
    ...(options.memoryTurnGuard
      ? { memoryTurnGuard: options.memoryTurnGuard }
      : {}),
    ...(options.dream ? { dream: options.dream } : {}),
  });
  return {
    coordinator,
    documents,
    memory,
    logger,
    respond,
    advance: (ms: number) => {
      clock.now += ms;
    },
    setNow: (ms: number) => {
      clock.now = ms;
    },
  };
}

function makeBloatedMemory(lineCount: number, lineWidth = 220): string {
  const lines = ["## Release History", ""];
  for (let i = 0; i < lineCount; i += 1) {
    lines.push(
      `- 2026-12-${String((i % 20) + 1).padStart(2, "0")} entry-${i}: ${"x".repeat(lineWidth)}`,
    );
  }
  lines.push(
    "",
    "## User Preferences",
    "",
    "- Always answer with conclusion first and keep replies concise.",
    "",
  );
  return lines.join("\n");
}

describe("Orca-aligned daily Dream scheduling and pruning", () => {
  it("computes local daily slots and catches up after host sleep", () => {
    const before3am = new Date(2026, 11, 20, 2, 15, 0).getTime();
    const after3am = new Date(2026, 11, 20, 9, 45, 0).getTime();
    const prevDay3am = new Date(2026, 11, 19, 3, 0, 0).getTime();
    const today3am = new Date(2026, 11, 20, 3, 0, 0).getTime();

    expect(dreamSlotAt(before3am, "03:00")).toBe(prevDay3am);
    expect(dreamSlotAt(after3am, "03:00")).toBe(today3am);

    const scheduler = new AgentMemoryDreamScheduler({ at: "03:00" });
    // First observation before 3 AM seeds the open slot (no startup stampede).
    expect(scheduler.evaluateDue("A", before3am)).toEqual({
      due: false,
      slot: prevDay3am,
    });
    // Host sleeps through 03:00 and wakes at 09:45 -> catches up once.
    expect(scheduler.evaluateDue("A", after3am)).toEqual({
      due: true,
      reason: "daily_schedule",
      slot: today3am,
    });
    scheduler.recordChecked("A", today3am, 5);
    expect(scheduler.evaluateDue("A", after3am + 60_000)).toEqual({
      due: false,
      slot: today3am,
    });
  });

  it("runs nightly scheduled Dream after crossing 03:00, skips busy agents, and prunes via ops-only mode", async () => {
    let busy = true;
    const before3am = new Date(2026, 11, 20, 2, 30, 0).getTime();
    const after3am = new Date(2026, 11, 20, 3, 15, 0).getTime();
    const f = createDreamFixture({
      startNow: before3am,
      hasPendingWork: () => busy,
    });
    const memoryText = [
      "## Operations",
      "",
      ...Array.from(
        { length: 16 },
        (_, i) =>
          `- Operational note ${i}: detailed historical trace ${"a".repeat(140)}`,
      ),
      "- Operational note 0: detailed historical trace " + "a".repeat(140),
      "- 2026-12-18 PR #1400 commit 9f8a2b1 CI green and merged",
      "",
      "## User Preferences",
      "",
      "- Always prefer pnpm over npm.",
      "",
    ].join("\n");

    f.documents.set("A", {
      revision: 10,
      summary: "Ops and prefs",
      memory: memoryText,
      sessions: {},
      cursors: {},
    });

    f.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as {
        mode: string;
        annotated_memory: string;
      };
      expect(parsed.mode).toBe("dream");
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      return {
        summary: "Compact ops & prefs index",
        edits: [],
        ops: [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: `[${refs[0]!}]`, // bracketed ref tolerated!
            reason: null,
            month_key: "2026-12",
          },
          {
            op: "retire",
            keep: null,
            drop: null,
            merged_text: null,
            target: refs[1]!,
            reason: "stale",
            month_key: null,
          },
        ],
      };
    });

    try {
      // Boot scan observes memory and settles without running LLM.
      await f.coordinator.reconcile();
      expect(f.respond).not.toHaveBeenCalled();

      // Advance past 03:00 while agent is busy -> defers cleanly with 0 LLM calls.
      f.setNow(after3am);
      await f.coordinator.reconcile();
      expect(f.respond).not.toHaveBeenCalled();

      // Agent becomes idle -> daily Dream fires, runs Stage-0 dedup+salvage, then ops-only Dream LLM.
      busy = false;
      await f.coordinator.reconcile();
      expect(f.respond).toHaveBeenCalledOnce();

      const after = f.documents.get("A")!;
      expect(after.memory).not.toContain("PR #1400");
      expect(after.memory).not.toContain("Operational note 0:");
      expect(after.memory).not.toContain("Operational note 1:");
      expect(after.memory).toContain("Always prefer pnpm over npm.");
      expect(Buffer.byteLength(after.memory, "utf8")).toBeLessThan(
        Buffer.byteLength(memoryText, "utf8"),
      );

      const summary = f.coordinator.lastDreamSummary("A");
      expect(summary).toMatchObject({
        reason: "daily_schedule",
        dedupedCount: 1,
        salvagedCount: 1,
        mergedOrRetiredCount: 1,
        demotedCount: 1,
      });

      // Another reconcile in the same daily slot is an idempotent no-op.
      await f.coordinator.reconcile();
      expect(f.respond).toHaveBeenCalledOnce();
    } finally {
      await f.coordinator.close();
    }
  });

  it("triggers over-budget Dream immediately for bloated MEMORY.md, recovers exhausted checkpoints, and respects cooldown", async () => {
    const start = new Date(2026, 11, 20, 14, 0, 0).getTime();
    const f = createDreamFixture({
      startNow: start,
      contextWindow: () => 65_536,
    });
    const bloated = makeBloatedMemory(220, 240); // ~57 KB, > 200 lines
    expect(inspectMemoryMetrics(bloated).isBloated).toBe(true);

    f.documents.set("A", {
      revision: 12,
      summary: "Bloated agent",
      memory: bloated,
      sessions: {},
      cursors: {},
      // Simulate stuck exhausted consolidate checkpoint (as observed on live DB).
      pending: {
        stage: "consolidate",
        prompt: JSON.stringify({
          previous: { summary: "", memory: "" },
          memory_sections: [],
          extractions: [],
        }),
        attempt: 3,
        target: JSON.stringify(["computer-1", "codex", ""]),
      },
    });

    f.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as {
        annotated_memory: string;
        annotated_truncated: boolean;
      };
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      expect(refs.length).toBeGreaterThan(10);
      // Demote 30 historical lines to monthly journal (uncapped).
      return {
        summary: "Trimmed release index",
        edits: [],
        ops: refs.slice(0, 30).map((ref) => ({
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: ref,
          reason: null,
          month_key: "2026-12",
        })),
      };
    });

    try {
      // Tick 1 discovers the bloated memory and exhausted checkpoint.
      await f.coordinator.reconcile();
      expect(f.respond).not.toHaveBeenCalled();

      // Tick 2 triggers over-budget Dream, resets exhausted checkpoint, and prunes cleanly.
      await f.coordinator.reconcile();
      expect(f.respond).toHaveBeenCalledOnce();
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.pending_reset",
        expect.objectContaining({
          agentId: "A",
          stage: "consolidate",
          reason: "scheduled_dream",
        }),
      );
      const after = f.documents.get("A")!;
      expect(after.pending).toBeUndefined();
      expect(Buffer.byteLength(after.memory, "utf8")).toBeLessThan(
        Buffer.byteLength(bloated, "utf8"),
      );
      expect(after.memory).toContain("Always answer with conclusion first");

      // Within the 6-hour over-budget cooldown, another reconcile does not spam LLM calls.
      f.advance(60 * 60_000);
      await f.coordinator.reconcile();
      expect(f.respond).toHaveBeenCalledOnce();
    } finally {
      await f.coordinator.close();
    }
  });

  it("allows manual tidy to run ops-only Dream when no waiting extractions exist and rejects non-empty edits", async () => {
    const start = new Date(2026, 11, 20, 15, 0, 0).getTime();
    const f = createDreamFixture({ startNow: start });
    f.documents.set("A", {
      revision: 3,
      summary: "Small summary",
      memory: "## Notes\n\n- Old release note\n- Durable rule\n",
      sessions: {},
      cursors: {},
    });

    let callCount = 0;
    f.respond.mockImplementation(async (req) => {
      callCount += 1;
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      if (callCount === 1) {
        // Attempted edit in ops-only dream mode must be rejected by validator.
        return {
          summary: "Bad rewrite",
          edits: [{ op: "replace", heading: "Notes", content: "- Rewritten" }],
          ops: [],
        };
      }
      return {
        summary: "Clean summary",
        edits: [],
        ops: [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refs[0]!,
            reason: null,
            month_key: "2026-12",
          },
        ],
      };
    });

    try {
      const result = f.coordinator.tidy("A");
      expect(result.status).toBe("started");
      await vi.waitFor(() =>
        expect(f.documents.get("A")!.memory).not.toContain("Old release note"),
      );
      expect(callCount).toBe(2);
      expect(f.documents.get("A")!.memory).toContain("Durable rule");
    } finally {
      await f.coordinator.close();
    }
  });

  it("trips the Dream failure circuit breaker after max consecutive failures and resets on the next daily slot", async () => {
    const start = new Date(2026, 11, 20, 10, 0, 0).getTime();
    const f = createDreamFixture({
      startNow: start,
      dream: {
        maxConsecutiveFailures: 2,
        bloatCooldownMs: 0,
      },
    });
    f.documents.set("A", {
      revision: 1,
      summary: "Bloated",
      memory: makeBloatedMemory(220, 200),
      sessions: {},
      cursors: {},
    });
    f.respond.mockRejectedValue(new ModelCallError("timed_out", "timeout"));

    try {
      await f.coordinator.reconcile(); // Observe bloated memory
      await f.coordinator.reconcile(); // Failure 1
      f.advance(2 * 60_000);
      await f.coordinator.reconcile(); // Failure 2 -> trips circuit breaker
      expect(f.respond).toHaveBeenCalledTimes(2);
      expect(f.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.dream_circuit_broken",
        expect.objectContaining({ agentId: "A", maxConsecutiveFailures: 2 }),
      );

      // Subsequent ticks in the same daily slot do NOT call the model again.
      f.advance(2 * 60 * 60_000);
      await f.coordinator.reconcile();
      expect(f.respond).toHaveBeenCalledTimes(2);

      // Next day after 03:00 opens a fresh slot and resumes cleanly.
      f.respond.mockResolvedValue({
        summary: "Recovered",
        edits: [],
        ops: [],
      });
      f.setNow(new Date(2026, 11, 21, 3, 5, 0).getTime());
      await f.coordinator.reconcile();
      expect(f.respond).toHaveBeenCalledTimes(3);
    } finally {
      await f.coordinator.close();
    }
  });

  it("always produces authoritative L<n>#<hash> refs for 150 KB bloated memories under tight input budgets", () => {
    const huge = [
      "## Small Preferences",
      "",
      "- Always keep output concise.",
      "",
      "## Giant Historical Log",
      "",
      ...Array.from(
        { length: 400 },
        (_, i) => `- 2026-12-01 log-${i}: ${"z".repeat(350)}`,
      ),
      "",
    ].join("\n");
    expect(Buffer.byteLength(huge, "utf8")).toBeGreaterThan(140_000);

    const bounded = buildBoundedAnnotatedMemory(huge, 12_000);
    expect(bounded.truncated).toBe(true);
    expect(
      Buffer.byteLength(JSON.stringify(bounded.text), "utf8"),
    ).toBeLessThanOrEqual(12_000);
    expect(bounded.text).toContain("## Giant Historical Log");
    const refs = [...bounded.text.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu)].map(
      (m) => m[1]!,
    );
    expect(refs.length).toBeGreaterThan(10);
    // Every shown ref matches an exact authoritative line in the full 150 KB document.
    for (const ref of refs) {
      expect(bounded.annotated.byRef.has(ref)).toBe(true);
    }
  });

  it("rejects Spark-4B Dream retire ops that set keep=drop on permanent toolchain rules and retries cleanly", async () => {
    const start = new Date(2026, 11, 21, 15, 0, 0).getTime();
    const f = createDreamFixture({ startNow: start });
    const memory = [
      "## Environment & Tooling",
      "",
      "- Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
      "- Pin GOTOOLCHAIN=go1.26.5 for golangci-lint.",
      "- Always run pnpm typecheck before opening a PR.",
      "- Keep secrets in ignored root .env.",
      "",
    ].join("\n");
    f.documents.set("A", {
      revision: 3,
      summary: "Toolchain rules",
      memory,
      sessions: {},
      cursors: {},
    });

    let calls = 0;
    f.respond.mockImplementation(async (req) => {
      calls += 1;
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      if (calls === 1) {
        return {
          summary: "Toolchain rules",
          edits: [],
          ops: [
            {
              op: "retire",
              keep: refs[0]!,
              drop: [refs[0]!],
              merged_text:
                "- Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
              target: refs[0]!,
              reason: "stale",
              month_key: null,
            },
          ],
        };
      }
      return {
        summary: "Toolchain rules",
        edits: [],
        ops: [],
      };
    });

    try {
      const result = f.coordinator.tidy("A");
      expect(result.status).toBe("started");
      await vi.waitFor(() => expect(calls).toBe(2));
      await vi.waitFor(() =>
        expect(f.logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_completed",
          expect.objectContaining({ agentId: "A", mergedOrRetiredCount: 0 }),
        ),
      );
      expect(f.documents.get("A")!.memory).toContain(
        "Linger repo requires Node >=26.5.0 <27",
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("rejects syntactically valid Dream retire ops targeting permanent toolchain or [permanent] rules", async () => {
    const start = new Date(2026, 11, 21, 16, 0, 0).getTime();
    const f = createDreamFixture({ startNow: start });
    const memory = [
      "## Environment & Tooling",
      "",
      "- Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
      "- Pin GOTOOLCHAIN=go1.26.5 for golangci-lint.",
      "- [permanent] Keep secrets in ignored root .env.",
      "- Temporary scratch note about an old experiment.",
      "",
    ].join("\n");
    f.documents.set("A", {
      revision: 3,
      summary: "Toolchain rules",
      memory,
      sessions: {},
      cursors: {},
    });

    let calls = 0;
    f.respond.mockImplementation(async (req) => {
      calls += 1;
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      if (calls === 1) {
        // Syntactically valid retire op targeting permanent Node constraint must be rejected!
        return {
          summary: "Toolchain rules",
          edits: [],
          ops: [
            {
              op: "retire",
              keep: null,
              drop: null,
              merged_text: null,
              target: refs[0]!,
              reason: "stale",
              month_key: null,
            },
          ],
        };
      }
      if (calls === 3) {
        // Syntactically valid retire op targeting [permanent] rule must also be rejected!
        return {
          summary: "Toolchain rules",
          edits: [],
          ops: [
            {
              op: "retire",
              keep: null,
              drop: null,
              merged_text: null,
              target: refs[2]!,
              reason: "stale",
              month_key: null,
            },
          ],
        };
      }
      return {
        summary: "Toolchain rules",
        edits: [],
        ops: [],
      };
    });

    try {
      const first = f.coordinator.tidy("A");
      expect(first.status).toBe("started");
      await vi.waitFor(() => expect(calls).toBe(2));
      await vi.waitFor(() =>
        expect(f.logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_completed",
          expect.objectContaining({ agentId: "A", mergedOrRetiredCount: 0 }),
        ),
      );

      // Advance past manual tidy cooldown and test the [permanent] line too.
      f.advance(10 * 60_000);
      const second = f.coordinator.tidy("A");
      expect(second.status).toBe("started");
      await vi.waitFor(() => expect(calls).toBe(4));

      const after = f.documents.get("A")!.memory;
      expect(after).toContain("Linger repo requires Node >=26.5.0 <27");
      expect(after).toContain("GOTOOLCHAIN=go1.26.5");
      expect(after).toContain("[permanent] Keep secrets in ignored root .env.");
    } finally {
      await f.coordinator.close();
    }
  });

  it("marks protected permanent lines in Dream prompts, skips persistent protected-rule violations in mixed batches, and avoids false dream_circuit_broken", async () => {
    const start = new Date(2026, 11, 20, 10, 0, 0).getTime();
    const f = createDreamFixture({
      startNow: start,
      dream: {
        maxConsecutiveFailures: 2,
        bloatCooldownMs: 0,
      },
    });
    const protectedRule1 =
      "- [permanent] Keep secrets in ignored root .env and never print credentials.";
    const protectedRule2 =
      "- Pin GOTOOLCHAIN=go1.26.5 for local Go lint checks.";
    const protectedRule3 =
      "- Always run typecheck before opening a pull request.";
    const memory = [
      "## Standing Rules",
      "",
      protectedRule1,
      protectedRule2,
      protectedRule3,
      "",
      "## Release History",
      "",
      ...Array.from(
        { length: 210 },
        (_, i) =>
          `- 2026-12-${String((i % 20) + 1).padStart(2, "0")} release note ${i}: ${"d".repeat(180)}`,
      ),
      "",
    ].join("\n");
    f.documents.set("A", {
      revision: 5,
      summary: "Rules and bloated release notes",
      memory,
      sessions: {},
      cursors: {},
    });

    let sawProtectedPromptTag = false;
    let sawUnprotectedWithoutTag = false;
    let sawProtectedInstruction = false;
    f.respond.mockImplementation(async (req) => {
      if (req.instructions?.includes("[PROTECTED]")) {
        sawProtectedInstruction = true;
      }
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const lines = parsed.annotated_memory.split("\n");
      const protectedAnnotated = lines.filter((line) =>
        line.includes("GOTOOLCHAIN=go1.26.5"),
      );
      if (
        protectedAnnotated.length > 0 &&
        protectedAnnotated.every((line) => line.includes("[PROTECTED]"))
      ) {
        sawProtectedPromptTag = true;
      }
      const ordinaryAnnotated = lines.filter((line) =>
        line.includes("release note 0:"),
      );
      if (
        ordinaryAnnotated.length > 0 &&
        ordinaryAnnotated.every((line) => !line.includes("[PROTECTED]"))
      ) {
        sawUnprotectedWithoutTag = true;
      }

      const refFor = (needle: string): string => {
        const matched = lines.find((line) => line.includes(needle));
        const ref = matched?.match(/\[(L\d+#[a-f0-9]{4})\]/u)?.[1];
        if (!ref) throw new Error(`Missing ref for ${needle}`);
        return ref;
      };
      const p1 = refFor("Keep secrets in ignored root .env");
      const p2 = refFor("GOTOOLCHAIN=go1.26.5");
      const p3 = refFor("Always run typecheck");
      const ordinaryRefs = Array.from({ length: 10 }, (_, i) =>
        refFor(`release note ${i}:`),
      );

      // Stubborn model repeatedly emits a mixed batch on every attempt:
      // 10 valid demotes on ordinary release notes + 3 protected-rule violations
      // (demote, merge.drop, and merge.merged_text rewrite).
      return {
        summary: "Compact rules and release index",
        edits: [],
        ops: [
          ...ordinaryRefs.map((target) => ({
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target,
            reason: null,
            month_key: "2026-12",
          })),
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: p2,
            reason: null,
            month_key: "2026-12",
          },
          {
            op: "merge",
            keep: refFor("release note 11:"),
            drop: [p1],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
          {
            op: "merge",
            keep: p3,
            drop: [refFor("release note 10:")],
            merged_text: "- Run checks when convenient.",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      };
    });

    try {
      await f.coordinator.reconcile(); // observe bloated memory
      await f.coordinator.reconcile(); // over_budget Dream runs and salvages mixed batch

      expect(sawProtectedInstruction).toBe(true);
      expect(sawProtectedPromptTag).toBe(true);
      expect(sawUnprotectedWithoutTag).toBe(true);

      const after = f.documents.get("A")!;
      // Every protected permanent rule survived byte-for-byte intact.
      expect(after.memory).toContain(protectedRule1);
      expect(after.memory).toContain(protectedRule2);
      expect(after.memory).toContain(protectedRule3);
      // All 10 valid non-protected demotes landed cleanly.
      for (let i = 0; i < 10; i += 1) {
        expect(after.memory).not.toContain(`release note ${i}:`);
      }
      // The ordinary line attached to the skipped protected merge stayed untouched.
      expect(after.memory).toContain("release note 10:");

      // Completed cleanly without tripping dream_circuit_broken.
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.dream_completed",
        expect.objectContaining({
          agentId: "A",
          demotedCount: 10,
          mergedOrRetiredCount: 0,
          skippedProtectedOpsCount: 3,
        }),
      );
      expect(f.logger.log).not.toHaveBeenCalledWith(
        "warn",
        "agent_memory.dream_circuit_broken",
        expect.anything(),
      );
      const skippedEvent = f.logger.log.mock.calls.find(
        ([, event]) => event === "agent_memory.dream_protected_ops_skipped",
      )?.[2] as Record<string, unknown> | undefined;
      expect(skippedEvent).toMatchObject({
        agentId: "A",
        skippedCount: 3,
        survivingOpsCount: 10,
      });
      // Telemetry logs refs/kinds only, never raw memory text.
      expect(JSON.stringify(skippedEvent)).not.toContain("Keep secrets");
    } finally {
      await f.coordinator.close();
    }
  });

  it("settles cleanly without infinite loop or circuit break when Dream only emits protected-rule ops", async () => {
    const before3am = new Date(2026, 11, 20, 2, 30, 0).getTime();
    const after3am = new Date(2026, 11, 20, 3, 15, 0).getTime();
    const f = createDreamFixture({
      startNow: before3am,
      dream: { maxConsecutiveFailures: 2 },
    });
    const memory = [
      "## Standing Rules",
      "",
      ...Array.from(
        { length: 14 },
        (_, i) =>
          `- [permanent] Standing policy ${i}: always keep invariant ${"p".repeat(160)}`,
      ),
      "",
    ].join("\n");
    f.documents.set("A", {
      revision: 8,
      summary: "All permanent rules",
      memory,
      sessions: {},
      cursors: {},
    });

    f.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      return {
        summary: "All permanent rules",
        edits: [],
        ops: [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refs[0]!,
            reason: null,
            month_key: "2026-12",
          },
        ],
      };
    });

    try {
      await f.coordinator.reconcile(); // seed slot
      f.setNow(after3am);
      await f.coordinator.reconcile(); // daily Dream runs once (2 attempts -> salvaged as 0-op pass)
      expect(f.respond).toHaveBeenCalledTimes(ATTEMPTS);
      expect(f.documents.get("A")!.memory).toBe(memory);
      expect(f.logger.log).not.toHaveBeenCalledWith(
        "warn",
        "agent_memory.dream_circuit_broken",
        expect.anything(),
      );
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.dream_completed",
        expect.objectContaining({
          agentId: "A",
          mergedOrRetiredCount: 0,
          demotedCount: 0,
          skippedProtectedOpsCount: 1,
        }),
      );

      // Reconciling again in the same daily slot does NOT re-invoke the LLM.
      f.advance(5 * 60_000);
      await f.coordinator.reconcile();
      expect(f.respond).toHaveBeenCalledTimes(ATTEMPTS);
    } finally {
      await f.coordinator.close();
    }
  });

  it("still trips dream_circuit_broken on genuine structural errors like unknown refs or non-empty edits", async () => {
    const start = new Date(2026, 11, 20, 10, 0, 0).getTime();
    const f = createDreamFixture({
      startNow: start,
      dream: { maxConsecutiveFailures: 2, bloatCooldownMs: 0 },
    });
    f.documents.set("A", {
      revision: 1,
      summary: "Bloated",
      memory: makeBloatedMemory(220, 200),
      sessions: {},
      cursors: {},
    });
    f.respond.mockResolvedValue({
      summary: "Broken",
      edits: [],
      ops: [
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: "L9999#dead",
          reason: null,
          month_key: "2026-12",
        },
      ],
    });

    try {
      await f.coordinator.reconcile(); // observe bloated
      await f.coordinator.reconcile(); // failure 1
      f.advance(2 * 60_000);
      await f.coordinator.reconcile(); // failure 2 -> trips circuit breaker
      expect(f.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.dream_circuit_broken",
        expect.objectContaining({ agentId: "A", maxConsecutiveFailures: 2 }),
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("never commits stale attempt-1 protected candidates when final attempt fails JSON/schema/unknown-ref under real createRuntimeModelCall (P1-2)", async () => {
    const cases: readonly {
      readonly name: string;
      readonly secondText: string;
    }[] = [
      { name: "invalid JSON", secondText: "{broken json" },
      { name: "empty response", secondText: "" },
      {
        name: "missing ops field",
        secondText: JSON.stringify({ summary: "Missing ops", edits: [] }),
      },
      {
        name: "extra schema field",
        secondText: JSON.stringify({
          summary: "Extra field",
          edits: [],
          ops: [],
          unexpected: true,
        }),
      },
      {
        name: "unknown ref in validate",
        secondText: JSON.stringify({
          summary: "Unknown ref",
          edits: [],
          ops: [
            {
              op: "demote",
              keep: null,
              drop: null,
              merged_text: null,
              target: "L9999#dead",
              reason: null,
              month_key: "2026-12",
            },
          ],
        }),
      },
    ];

    for (const scenario of cases) {
      let clock = new Date(2026, 11, 20, 10, 0, 0).getTime();
      const bloated = makeBloatedMemory(220, 200);
      const documents = new Map<string, MemoryDocument>([
        [
          "A",
          {
            revision: 4,
            summary: "Bloated baseline",
            memory: bloated,
            sessions: {},
            cursors: {},
          },
        ],
      ]);
      const commitSpy = vi.fn(
        async (id: string, doc: MemoryDocument): Promise<MemoryDocument> => {
          const next = structuredClone({ ...doc, revision: doc.revision + 1 });
          documents.set(id, next);
          return next;
        },
      );
      const memory: MemoryClient = {
        read: vi.fn(async (id: string) => structuredClone(documents.get(id)!)),
        commit: commitSpy,
      };

      let invokeCount = 0;
      const gateway: RuntimeModelGateway = {
        supportsModelInvoke: () => true,
        runtimeModels: () => [],
        acquireModelCall: async () => ({
          borrow: () => ({ release: () => {} }),
          suspend: () => {},
          resume: async () => {},
          release: () => {},
        }),
        invokeModel: async (_computerId, { input }) => {
          invokeCount += 1;
          const isFirstAttemptOfPass = invokeCount % ATTEMPTS === 1;
          if (isFirstAttemptOfPass) {
            const parsed = JSON.parse(input) as { annotated_memory: string };
            const lines = parsed.annotated_memory.split("\n");
            const protectedRef = lines
              .find((l) => l.includes("[PROTECTED]"))!
              .match(/\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
            const ordinaryRef = lines
              .find((l) => l.includes("entry-0:"))!
              .match(/\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
            return {
              outcome: "completed",
              duration_ms: 5,
              model: "codex",
              text: JSON.stringify({
                summary: "Attempt 1 mixed batch",
                edits: [],
                ops: [
                  {
                    op: "demote",
                    keep: null,
                    drop: null,
                    merged_text: null,
                    target: ordinaryRef,
                    reason: null,
                    month_key: "2026-12",
                  },
                  {
                    op: "retire",
                    keep: null,
                    drop: null,
                    merged_text: null,
                    target: protectedRef,
                    reason: "stale",
                    month_key: null,
                  },
                ],
              }),
            };
          }
          return {
            outcome: "completed",
            duration_ms: 5,
            model: "codex",
            text: scenario.secondText,
          };
        },
      };

      const logger = { log: vi.fn() };
      const modelCall = createRuntimeModelCall({
        gateway,
        placements: async () => [
          {
            ...OWNER,
            agentId: "A",
            computerId: "computer-1",
            runtimeType: "codex",
          },
        ],
        logger,
        now: () => clock,
      });

      const coordinator = new AgentMemoryCoordinator({
        host: {
          getGhost: vi.fn(async () => ({
            runtime: {
              type: "local",
              placement: {
                ...OWNER,
                computerId: "computer-1",
                runtimeType: "codex",
              },
            },
          })),
          inspectDebugContextHistory: vi.fn(),
        } as unknown as AgentMemoryHost,
        runtimeState: {
          listContexts: async () => [
            {
              ref: {
                kind: "meta" as const,
                agent_id: "A",
                room_id: "room-A",
              },
              context_key: encodeExecutionContextRef({
                kind: "meta",
                agentId: "A",
                roomId: "room-A",
              }),
              next_input_sequence: "1",
            },
          ],
          getWorkState: vi.fn(async () => ({ has_pending_work: false })),
        } as unknown as TeamHubRuntimeStateClient,
        memory,
        modelCall,
        logger,
        canReadHistory: () => false,
        now: () => clock,
        dream: { maxConsecutiveFailures: 2, bloatCooldownMs: 0 },
      });

      try {
        await coordinator.reconcile(); // observe bloated
        await coordinator.reconcile(); // pass 1 fails
        clock += 2 * 60_000;
        await coordinator.reconcile(); // pass 2 fails -> trips circuit breaker

        expect(
          commitSpy,
          `expected 0 commits for ${scenario.name}`,
        ).not.toHaveBeenCalled();
        expect(documents.get("A")!.memory).toBe(bloated);
        expect(logger.log).toHaveBeenCalledWith(
          "warn",
          "agent_memory.dream_circuit_broken",
          expect.objectContaining({ agentId: "A", maxConsecutiveFailures: 2 }),
        );
      } finally {
        await coordinator.close();
      }
    }
  });

  it("keeps 8K small-model Dream operational after adaptive shrink to 4,096 B and reports multi-drop skippedOpsCount accurately (P2-2, P3-2)", async () => {
    const start = new Date(2026, 11, 20, 10, 0, 0).getTime();
    const f = createDreamFixture({
      startNow: start,
      contextWindow: () => 8_192,
      dream: { maxConsecutiveFailures: 2, bloatCooldownMs: 0 },
    });
    const memory = [
      "## Standing Rules",
      "",
      "- [permanent] Keep secrets out of logs.",
      "- [permanent] Always verify tests.",
      "",
      "## Work Log",
      "",
      ...Array.from(
        { length: 210 },
        (_, i) => `- 2026-12-10 log-${i}: concise historical record ${i}`,
      ),
      "",
    ].join("\n");
    f.documents.set("A", {
      revision: 2,
      summary: "Short summary",
      memory,
      sessions: {},
      cursors: {},
    });

    let callCount = 0;
    let refsAfterShrink = 0;
    f.respond.mockImplementation(async (req) => {
      callCount += 1;
      if (callCount === 1) {
        throw new ModelCallError("invalid_request", "context_too_long");
      }
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      refsAfterShrink = refs.length;
      return {
        summary: "Short summary",
        edits: [],
        ops: [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refs[0]!,
            reason: null,
            month_key: "2026-12",
          },
        ],
      };
    });

    try {
      await f.coordinator.reconcile(); // observe bloated
      await f.coordinator.reconcile(); // call 1 shrinks to 4096 B, call 2 still gets multiple refs & succeeds!
      expect(callCount).toBe(2);
      expect(refsAfterShrink).toBeGreaterThanOrEqual(5);
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.dream_completed",
        expect.objectContaining({ agentId: "A", demotedCount: 1 }),
      );
    } finally {
      await f.coordinator.close();
    }

    // Also verify multi-drop single merge op reports skippedOpsCount=1 and skippedRefCount=2.
    const f2 = createDreamFixture({
      startNow: start,
      dream: { maxConsecutiveFailures: 2, bloatCooldownMs: 0 },
    });
    f2.documents.set("A", {
      revision: 1,
      summary: "Multi-drop check",
      memory: [
        "## Standing Rules",
        "",
        "- [permanent] Rule alpha.",
        "- [permanent] Rule beta.",
        "",
        "## Notes",
        "",
        "- Ordinary note 1.",
        "- Ordinary note 2.",
        "",
      ].join("\n"),
      sessions: {},
      cursors: {},
    });
    f2.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const lines = parsed.annotated_memory.split("\n");
      const refFor = (needle: string): string =>
        lines
          .find((l) => l.includes(needle))!
          .match(/\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
      return {
        summary: "Multi-drop check",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: refFor("Ordinary note 1."),
            drop: [refFor("Rule alpha."), refFor("Rule beta.")],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("Ordinary note 2."),
            reason: null,
            month_key: "2026-12",
          },
        ],
      };
    });
    try {
      const started = f2.coordinator.tidy("A");
      expect(started.status).toBe("started");
      await vi.waitFor(() =>
        expect(f2.logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_protected_ops_skipped",
          expect.objectContaining({
            agentId: "A",
            skippedOpsCount: 1,
            skippedCount: 1,
            skippedRefCount: 2,
            survivingOpsCount: 1,
          }),
        ),
      );
      expect(f2.documents.get("A")!.memory).toContain(
        "- [permanent] Rule alpha.",
      );
      expect(f2.documents.get("A")!.memory).toContain(
        "- [permanent] Rule beta.",
      );
      expect(f2.documents.get("A")!.memory).not.toContain("- Ordinary note 2.");
    } finally {
      await f2.coordinator.close();
    }
  });

  it("commits long multibyte demoted journals through real createMemoryClient without tripping TeamHub 1000-byte UTF-8 limit or losing journals (P1-4)", async () => {
    const start = new Date(2026, 11, 20, 12, 0, 0).getTime();
    const longMultibyteLine = `- 2026-12-20 ${"\u4e2d".repeat(400)}`; // 1,213 UTF-8 bytes
    let stored: MemoryDocument = {
      revision: 3,
      summary: "Multibyte notes",
      memory: [
        "## Standing Rules",
        "",
        "- [permanent] Keep secrets private.",
        "",
        "## Notes",
        "",
        longMultibyteLine,
        "",
      ].join("\n"),
      sessions: {},
      cursors: {},
    };
    const committedJournals: { month_key: string; entry_line: string }[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        if (!init?.method || init.method === "GET") {
          return Response.json(stored);
        }
        const body = JSON.parse(
          typeof init.body === "string" ? init.body : "{}",
        ) as MemoryDocument;
        // Enforce TeamHub's exact Go validAgentMemory UTF-8 byte limits.
        for (const item of body.salvaged_journals ?? []) {
          if (Buffer.byteLength(item.entry_line, "utf8") > 1_000) {
            return Response.json(
              {
                error: {
                  code: "INVALID_REQUEST",
                  message: "Invalid Agent memory limits",
                },
              },
              { status: 400 },
            );
          }
        }
        for (const item of body.retired_entries ?? []) {
          if (Buffer.byteLength(item.normalized_text, "utf8") > 2_000) {
            return Response.json(
              {
                error: {
                  code: "INVALID_REQUEST",
                  message: "Invalid Agent memory limits",
                },
              },
              { status: 400 },
            );
          }
        }
        committedJournals.push(...(body.salvaged_journals ?? []));
        stored = { ...body, revision: body.revision + 1 };
        return Response.json(stored);
      });

    const realClient = createMemoryClient({
      baseUrl: "http://teamhub.test",
      serviceToken: "token-1",
    });
    const f = createDreamFixture({ startNow: start });
    const coordinator = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "codex",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: realClient,
      modelCall: stubModelCall({
        call: async (req) => {
          const parsed = JSON.parse(req.input) as { annotated_memory: string };
          const lines = parsed.annotated_memory.split("\n");
          const protectedRef = lines
            .find((l) => l.includes("Keep secrets private"))!
            .match(/\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
          const longRef = lines
            .find((l) => l.includes("2026-12-20"))!
            .match(/\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
          const output = {
            summary: "Multibyte notes",
            edits: [],
            ops: [
              {
                op: "demote",
                keep: null,
                drop: null,
                merged_text: null,
                target: longRef,
                reason: null,
                month_key: "2026-12",
              },
              {
                op: "retire",
                keep: null,
                drop: null,
                merged_text: null,
                target: protectedRef,
                reason: "stale",
                month_key: null,
              },
            ],
          };
          const problem = await req.validate?.(output);
          if (problem !== undefined) {
            throw new ModelCallError("invalid_output", problem);
          }
          return { output, model: "codex" };
        },
      }),
      logger: f.logger,
      canReadHistory: () => false,
      now: () => start,
    });

    try {
      const started = coordinator.tidy("A");
      expect(started.status).toBe("started");
      await vi.waitFor(() =>
        expect(f.logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_completed",
          expect.objectContaining({ agentId: "A", demotedCount: 1 }),
        ),
      );
      expect(committedJournals).toHaveLength(1);
      expect(
        Buffer.byteLength(committedJournals[0]!.entry_line, "utf8"),
      ).toBeLessThanOrEqual(1_000);
      expect(stored.memory).toContain("- [permanent] Keep secrets private.");
      expect(stored.memory).not.toContain(longMultibyteLine);
    } finally {
      fetchSpy.mockRestore();
      await coordinator.close();
      await f.coordinator.close();
    }
  });

  it("keeps all 5 protected duplicates and inline-space variants intact through Stage-0 even when Dream model returns bad JSON, and rejects >500 demotes atomically (R2 P1-1, P1-2)", async () => {
    const start = new Date(2026, 11, 20, 12, 0, 0).getTime();
    const fiveProtectedDoc = [
      "## Standing Rules",
      "",
      "- [pinned] Keep \uff21.txt untouched.",
      "- [pinned] Keep \uff21.txt untouched.",
      "  - [pinned] Keep \uff21.txt untouched.",
      "- [pinned] Preserve `\u03b1  \u03b2` literally.",
      "- [pinned] Preserve `\u03b1 \u03b2` literally.",
      "",
    ].join("\n");
    const f = createDreamFixture({ startNow: start });
    f.documents.set("A", {
      revision: 3,
      summary: "Five protected rules",
      memory: fiveProtectedDoc,
      sessions: {},
      cursors: {},
    });
    f.respond.mockRejectedValue(
      new ModelCallError("invalid_output", "it is not valid JSON"),
    );

    try {
      const started = f.coordinator.tidy("A");
      expect(started.status).toBe("started");
      await vi.waitFor(() =>
        expect(f.logger.log).toHaveBeenCalledWith(
          "warn",
          "agent_memory.reconcile_failed",
          expect.objectContaining({ agentId: "A" }),
        ),
      );
      expect(f.memory.commit).not.toHaveBeenCalled();
      expect(f.documents.get("A")!.memory).toBe(fiveProtectedDoc);
    } finally {
      await f.coordinator.close();
    }

    // R2 P1-2: 1,001 demote ops in one Dream response must fail closed with 0 lines lost.
    const f2 = createDreamFixture({ startNow: start });
    const hugeDoc = [
      "## Logs",
      "",
      ...Array.from({ length: 1_005 }, (_, i) => `- 2026-12-01 entry-${i}`),
      "",
    ].join("\n");
    f2.documents.set("A", {
      revision: 1,
      summary: "Huge logs",
      memory: hugeDoc,
      sessions: {},
      cursors: {},
    });
    f2.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refs = [
        ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      return {
        summary: "Huge logs",
        edits: [],
        ops: refs.slice(0, 1_001).map((target) => ({
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target,
          reason: null,
          month_key: "2026-12",
        })),
      };
    });

    try {
      const started = f2.coordinator.tidy("A");
      expect(started.status).toBe("started");
      await vi.waitFor(() =>
        expect(f2.logger.log).toHaveBeenCalledWith(
          "warn",
          "agent_memory.reconcile_failed",
          expect.objectContaining({ agentId: "A" }),
        ),
      );
      expect(f2.memory.commit).not.toHaveBeenCalled();
      expect(f2.documents.get("A")!.memory).toBe(hugeDoc);
    } finally {
      await f2.coordinator.close();
    }
  });

  it("does not drop ordinary indented or double-space sibling lines in Stage-0 during consolidation forget or 205-line bad-JSON Dream (R3 P1-A)", async () => {
    const start = new Date(2026, 11, 25, 10, 0, 0).getTime();

    // 1. Coordinator consolidation: forget only `"  - note"` when `- Parent`, `  - note`, `- note` coexist.
    const nestedInitial = "## Notes\n\n- Parent\n  - note\n- note\n";
    const f1 = createDreamFixture({ startNow: start });
    f1.documents.set("A", {
      revision: 1,
      summary: "Notes",
      memory: nestedInitial,
      sessions: {
        s1: {
          context_key: encodeExecutionContextRef({
            kind: "meta",
            agentId: "A",
            roomId: "room-A",
          }),
          thread_id: "thread-1",
          through: 1,
          summary: "Forget nested note",
          raw_memory: "- User asked to forget nested note",
          updated_revision: 1,
        },
      },
      cursors: {},
    });
    f1.respond.mockResolvedValue({
      summary: "Forgot nested note",
      edits: [{ op: "forget", heading: "Notes", content: "  - note" }],
      ops: [],
    });
    try {
      expect(f1.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f1.documents.get("A")!.sessions.s1?.raw_memory).toBe(""),
      );
      // Stage-0 must NOT have committed a salvage pass that deleted `- note`.
      const commitCalls = (f1.memory.commit as ReturnType<typeof vi.fn>).mock
        .calls;
      expect(
        commitCalls.some(
          ([, doc]) =>
            (doc as { revision_source?: string }).revision_source === "salvage",
        ),
      ).toBe(false);
      expect(f1.documents.get("A")!.memory.split("\n")).toContain("- Parent");
      expect(f1.documents.get("A")!.memory.split("\n")).toContain("- note");
      expect(f1.documents.get("A")!.memory.split("\n")).not.toContain(
        "  - note",
      );
    } finally {
      await f1.coordinator.close();
    }

    // 2. Coordinator consolidation: forget only single-space `` - `α β` `` keeps `` - `α  β` ``.
    const spaceInitial = "## Notes\n\n- `\u03b1 \u03b2`\n- `\u03b1  \u03b2`\n";
    const f2 = createDreamFixture({ startNow: start });
    f2.documents.set("A", {
      revision: 1,
      summary: "Space notes",
      memory: spaceInitial,
      sessions: {
        s1: {
          context_key: encodeExecutionContextRef({
            kind: "meta",
            agentId: "A",
            roomId: "room-A",
          }),
          thread_id: "thread-1",
          through: 1,
          summary: "Forget single space",
          raw_memory: "- Forget single-space variant",
          updated_revision: 1,
        },
      },
      cursors: {},
    });
    f2.respond.mockResolvedValue({
      summary: "Forgot single space",
      edits: [{ op: "forget", heading: "Notes", content: "- `\u03b1 \u03b2`" }],
      ops: [],
    });
    try {
      expect(f2.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f2.documents.get("A")!.sessions.s1?.raw_memory).toBe(""),
      );
      expect(f2.documents.get("A")!.memory.split("\n")).toContain(
        "- `\u03b1  \u03b2`",
      );
      expect(f2.documents.get("A")!.memory.split("\n")).not.toContain(
        "- `\u03b1 \u03b2`",
      );
    } finally {
      await f2.coordinator.close();
    }

    // 3. Dream mode with 205 ordinary lines including single & double space + bad JSON twice -> 0 commits, 0 deletions.
    const bloatedOrdinary = [
      "## Notes",
      "",
      "- `\u03b1 \u03b2`",
      "- `\u03b1  \u03b2`",
      ...Array.from({ length: 203 }, (_, i) => `- ordinary durable fact ${i}`),
      "",
    ].join("\n");
    const f3 = createDreamFixture({ startNow: start });
    f3.documents.set("A", {
      revision: 5,
      summary: "205 ordinary lines",
      memory: bloatedOrdinary,
      sessions: {},
      cursors: {},
    });
    f3.respond.mockRejectedValue(
      new ModelCallError("invalid_output", "malformed JSON"),
    );
    try {
      expect(f3.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f3.logger.log).toHaveBeenCalledWith(
          "warn",
          "agent_memory.reconcile_failed",
          expect.objectContaining({ agentId: "A" }),
        ),
      );
      expect(f3.memory.commit).not.toHaveBeenCalled();
      expect(f3.documents.get("A")!.memory).toBe(bloatedOrdinary);
    } finally {
      await f3.coordinator.close();
    }
  });

  it("blocks forgotten spacing/indent variants and whole-section forgotten lines across two real AgentMemoryCoordinator turns while keeping exact surviving baseline lines (R3 P1-B, P2-B)", async () => {
    const start = new Date(2026, 11, 25, 10, 0, 0).getTime();

    // 1. Two-turn coordinator test for double-space vs single-space pinned variants.
    const f = createDreamFixture({ startNow: start });
    const initialDoc = [
      "## Notes",
      "",
      "- Parent",
      "- [pinned] Keep `\u03b1  \u03b2`",
      "- [pinned] Keep `\u03b1 \u03b2`",
      "- [pinned] child",
      "  - [pinned] child",
      "",
      "## Legacy",
      "",
      "- Deprecated legacy webhook secret",
      "",
    ].join("\n");
    f.documents.set("A", {
      revision: 1,
      summary: "Initial",
      memory: initialDoc,
      sessions: {
        s1: {
          context_key: encodeExecutionContextRef({
            kind: "meta",
            agentId: "A",
            roomId: "room-A",
          }),
          thread_id: "thread-1",
          through: 1,
          summary: "Forget single-space, top-level child, and Legacy section",
          raw_memory:
            "- Forget single-space variant, top-level child, and Legacy section",
          updated_revision: 1,
        },
      },
      cursors: {},
    });
    let callCount = 0;
    f.respond.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          summary: "Turn 1 forgot single-space, top-level child, and Legacy",
          edits: [
            {
              op: "forget",
              heading: "Notes",
              content: "- [pinned] Keep `\u03b1 \u03b2`\n- [pinned] child",
            },
            { op: "forget", heading: "Legacy", content: "*" },
          ],
          ops: [],
        };
      }
      return {
        summary: "Turn 2 attempts ungrounded resurrection",
        edits: [
          {
            op: "replace",
            heading: "Notes",
            content:
              "- Parent\n- [pinned] Keep `\u03b1 \u03b2`\n- [pinned] child",
          },
          {
            op: "add",
            heading: "Legacy",
            content: "- Deprecated legacy webhook secret",
          },
        ],
        ops: [],
      };
    });

    try {
      expect(f.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f.documents.get("A")!.sessions.s1?.raw_memory).toBe(""),
      );
      const afterTurn1 = f.documents.get("A")!;
      expect(afterTurn1.memory.split("\n")).toContain(
        "- [pinned] Keep `\u03b1  \u03b2`",
      );
      expect(afterTurn1.memory.split("\n")).not.toContain(
        "- [pinned] Keep `\u03b1 \u03b2`",
      );
      expect(afterTurn1.memory.split("\n")).toContain("  - [pinned] child");
      expect(afterTurn1.memory.split("\n")).not.toContain("- [pinned] child");
      expect(afterTurn1.memory).not.toContain(
        "Deprecated legacy webhook secret",
      );
      expect(afterTurn1.retired_entries).toHaveLength(3);

      // Turn 2: advance clock by 1 minute with unrelated waiting extraction (no fresh evidence).
      f.setNow(start + 60_000);
      f.documents.set("A", {
        ...afterTurn1,
        sessions: {
          ...afterTurn1.sessions,
          s2: {
            context_key: encodeExecutionContextRef({
              kind: "meta",
              agentId: "A",
              roomId: "room-A",
            }),
            thread_id: "thread-2",
            through: 1,
            summary: "Unrelated topic",
            raw_memory: "- Discussed lunch menu",
            updated_revision: afterTurn1.revision,
          },
        },
      });
      expect(f.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f.documents.get("A")!.sessions.s2?.raw_memory).toBe(""),
      );
      const afterTurn2 = f.documents.get("A")!;
      expect(afterTurn2.memory.split("\n")).toContain(
        "- [pinned] Keep `\u03b1  \u03b2`",
      );
      expect(afterTurn2.memory.split("\n")).not.toContain(
        "- [pinned] Keep `\u03b1 \u03b2`",
      );
      expect(afterTurn2.memory.split("\n")).toContain("  - [pinned] child");
      expect(afterTurn2.memory.split("\n")).not.toContain("- [pinned] child");
      expect(afterTurn2.memory).not.toContain(
        "Deprecated legacy webhook secret",
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("reports distinct source-line vs outbound-record telemetry on `- note`/`* note` demote and preserves C vs C++ retired entries, plus accurate survivingOpsCount for multi-drop merge (R3 P2-C, P3-A)", async () => {
    const start = new Date(2026, 11, 25, 10, 0, 0).getTime();

    // 1. P2-C: `- note` and `* note` simultaneously demoted + `C` and `C++` simultaneously retired.
    const doc = [
      "## Notes",
      "",
      "- note",
      "* note",
      "- compiled using C",
      "- compiled using C++",
      ...Array.from({ length: 16 }, (_, i) => `- filler fact ${i}`),
      "",
    ].join("\n");
    const f = createDreamFixture({ startNow: start });
    f.documents.set("A", {
      revision: 2,
      summary: "Notes",
      memory: doc,
      sessions: {},
      cursors: {},
    });
    const committedPayloads: MemoryDocument[] = [];
    const baseCommit = f.memory.commit;
    f.memory.commit = vi.fn(async (id, nextDoc, signal) => {
      committedPayloads.push(structuredClone(nextDoc));
      return baseCommit(id, nextDoc, signal);
    });
    f.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refFor = (raw: string): string => {
        const line = parsed.annotated_memory
          .split("\n")
          .find((l) => l.endsWith(` ${raw}`));
        return line!.match(/^\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
      };
      return {
        summary: "Pruned C/C++ and demoted note bullets",
        edits: [],
        ops: [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("- note"),
            reason: null,
            month_key: "2026-12",
          },
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("* note"),
            reason: null,
            month_key: "2026-12",
          },
          {
            op: "retire",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("- compiled using C"),
            reason: "obsolete",
            month_key: null,
          },
          {
            op: "retire",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("- compiled using C++"),
            reason: "obsolete",
            month_key: null,
          },
        ],
      };
    });
    try {
      expect(f.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f.logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_completed",
          expect.objectContaining({
            agentId: "A",
            demotedCount: 2,
            mergedOrRetiredCount: 2,
            outboundJournalCount: 1,
            outboundRetiredCount: 4,
          }),
        ),
      );
      expect(committedPayloads).toHaveLength(1);
      expect(committedPayloads[0]!.salvaged_journals).toHaveLength(1);
      expect(committedPayloads[0]!.retired_entries).toHaveLength(4);
      expect(
        committedPayloads[0]!.retired_entries!.map((e) => e.normalized_text),
      ).toEqual(
        expect.arrayContaining([
          "- compiled using C",
          "- compiled using C++",
          "- note",
          "* note",
        ]),
      );
      expect(f.coordinator.lastDreamSummary("A")).toMatchObject({
        demotedCount: 2,
        mergedOrRetiredCount: 2,
        outboundJournalCount: 1,
        outboundRetiredCount: 4,
      });
    } finally {
      await f.coordinator.close();
    }

    // 2. P3-A: 1 skipped protected op + 1 surviving merge with 2 drops -> survivingOpsCount=1, mergedOrRetiredCount=2.
    const mergeDoc = [
      "## Standing Rules",
      "",
      "- [permanent] Keep secrets private.",
      "- Keep merged summary",
      "- Duplicate note one",
      "- Duplicate note two",
      ...Array.from({ length: 12 }, (_, i) => `- ordinary fact ${i}`),
      "",
    ].join("\n");
    const f2 = createDreamFixture({ startNow: start });
    f2.documents.set("A", {
      revision: 3,
      summary: "Merge test",
      memory: mergeDoc,
      sessions: {},
      cursors: {},
    });
    f2.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refFor = (needle: string): string => {
        const line = parsed.annotated_memory
          .split("\n")
          .find((l) => l.includes(needle));
        return line!.match(/^\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
      };
      return {
        summary: "Mixed protected retire + 2-drop merge",
        edits: [],
        ops: [
          {
            op: "retire",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("Keep secrets private."),
            reason: "should skip",
            month_key: null,
          },
          {
            op: "merge",
            keep: refFor("Keep merged summary"),
            drop: [refFor("Duplicate note one"), refFor("Duplicate note two")],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      };
    });
    try {
      expect(f2.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f2.logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_protected_ops_skipped",
          expect.objectContaining({
            agentId: "A",
            skippedOpsCount: 1,
            survivingOpsCount: 1,
          }),
        ),
      );
      await vi.waitFor(() =>
        expect(f2.logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_completed",
          expect.objectContaining({
            agentId: "A",
            mergedOrRetiredCount: 2,
            skippedProtectedOpsCount: 1,
          }),
        ),
      );
    } finally {
      await f2.coordinator.close();
    }
  });

  it("preserves both merge source lines and guard baseline across two-turn Consolidate when merged_text hits retired ledger (R4 P1-1)", async () => {
    const start = new Date(2026, 11, 25, 10, 0, 0).getTime();
    const initialDoc = [
      "## Notes",
      "",
      "- north orchard uses terracotta",
      "",
      "## Other",
      "",
      "- north orchard uses terracotta pots",
      "- north orchard uses terracotta pots.",
      "- [pinned] separate rule",
      "- other fact",
      "",
    ].join("\n");
    const guard = new MemoryTurnGuard();
    guard.captureBaseline("A", initialDoc);

    const f = createDreamFixture({ startNow: start, memoryTurnGuard: guard });
    f.documents.set("A", {
      revision: 1,
      summary: "Initial orchard notes",
      memory: initialDoc,
      sessions: {
        s1: {
          context_key: encodeExecutionContextRef({
            kind: "meta",
            agentId: "A",
            roomId: "room-A",
          }),
          thread_id: "thread-1",
          through: 1,
          summary: "Forget Notes section",
          raw_memory: "- User asked to forget Notes section",
          updated_revision: 1,
        },
      },
      cursors: {},
    });

    const publishedDocs: MemoryDocument[] = [];
    const baseCommit = f.memory.commit;
    f.memory.commit = vi.fn(async (id, nextDoc, signal) => {
      if (!nextDoc.pending) {
        publishedDocs.push(structuredClone(nextDoc));
      }
      return baseCommit(id, nextDoc, signal);
    });

    let turn = 0;
    f.respond.mockImplementation(async (req) => {
      turn += 1;
      if (turn === 1) {
        return {
          summary: "Forgot Notes section",
          edits: [{ op: "forget", heading: "Notes", content: "*" }],
          ops: [],
        };
      }
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refFor = (raw: string): string => {
        const line = parsed.annotated_memory
          .split("\n")
          .find((l) => l.endsWith(` ${raw}`));
        return line!.match(/^\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
      };
      return {
        summary: "Merged pots lines",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: refFor("- north orchard uses terracotta pots"),
            drop: [refFor("- north orchard uses terracotta pots.")],
            merged_text: "- North orchard uses terracotta pots.",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      };
    });

    try {
      // Turn 1: whole-section forget Notes.
      expect(f.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f.documents.get("A")!.sessions.s1?.raw_memory).toBe(""),
      );
      expect(f.documents.get("A")!.retired_entries).toHaveLength(1);

      // Turn 2: no fresh grounding for terracotta; model emits resurrecting merge.
      const afterTurn1 = f.documents.get("A")!;
      f.documents.set("A", {
        ...afterTurn1,
        sessions: {
          ...afterTurn1.sessions,
          s2: {
            context_key: encodeExecutionContextRef({
              kind: "meta",
              agentId: "A",
              roomId: "room-A",
            }),
            thread_id: "thread-2",
            through: 1,
            summary: "Unrelated chat",
            raw_memory: "- Checked weather forecast for Friday",
            updated_revision: afterTurn1.revision,
          },
        },
      });
      f.advance(60_000);
      expect(f.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f.documents.get("A")!.sessions.s2?.raw_memory).toBe(""),
      );

      const finalPublished = publishedDocs.at(-1)!;
      expect(finalPublished.memory.split("\n")).toContain(
        "- north orchard uses terracotta pots",
      );
      expect(finalPublished.memory.split("\n")).toContain(
        "- north orchard uses terracotta pots.",
      );
      expect(finalPublished.memory).not.toContain(
        "- North orchard uses terracotta pots.",
      );
      expect(guard.getBaseline("A")).toBe(finalPublished.memory);
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.anti_resurrection_blocked",
        expect.objectContaining({ agentId: "A", blockedCount: 1 }),
      );
    } finally {
      await f.coordinator.close();
    }

    // Also verify double-space source lines merged into a just-forgotten single-space variant end-to-end.
    const spacingInitial = [
      "## Notes",
      "",
      "- `alpha beta`",
      "- `alpha  beta`",
      "- `alpha  beta`.",
      "- [pinned] keep rule",
      "- unrelated line",
      "",
    ].join("\n");
    const spacingGuard = new MemoryTurnGuard();
    spacingGuard.captureBaseline("A", spacingInitial);
    const fSpace = createDreamFixture({
      startNow: start,
      memoryTurnGuard: spacingGuard,
    });
    fSpace.documents.set("A", {
      revision: 1,
      summary: "Spacing notes",
      memory: spacingInitial,
      sessions: {
        s1: {
          context_key: encodeExecutionContextRef({
            kind: "meta",
            agentId: "A",
            roomId: "room-A",
          }),
          thread_id: "thread-s1",
          through: 1,
          summary: "Forget single-space variant",
          raw_memory: "- Forget single-space alpha beta",
          updated_revision: 1,
        },
      },
      cursors: {},
    });
    const spacingPublished: MemoryDocument[] = [];
    const baseSpaceCommit = fSpace.memory.commit;
    fSpace.memory.commit = vi.fn(async (id, nextDoc, signal) => {
      if (!nextDoc.pending) {
        spacingPublished.push(structuredClone(nextDoc));
      }
      return baseSpaceCommit(id, nextDoc, signal);
    });
    let spaceTurn = 0;
    fSpace.respond.mockImplementation(async (req) => {
      spaceTurn += 1;
      if (spaceTurn === 1) {
        return {
          summary: "Forgot single-space variant",
          edits: [
            { op: "forget", heading: "Notes", content: "- `alpha beta`" },
          ],
          ops: [],
        };
      }
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refFor = (raw: string): string => {
        const line = parsed.annotated_memory
          .split("\n")
          .find((l) => l.endsWith(` ${raw}`));
        return line!.match(/^\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
      };
      return {
        summary: "Merged double-space variants",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: refFor("- `alpha  beta`"),
            drop: [refFor("- `alpha  beta`.")],
            merged_text: "- `alpha beta`",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      };
    });
    try {
      expect(fSpace.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(fSpace.documents.get("A")!.sessions.s1?.raw_memory).toBe(""),
      );
      const afterSpaceTurn1 = fSpace.documents.get("A")!;
      fSpace.documents.set("A", {
        ...afterSpaceTurn1,
        sessions: {
          ...afterSpaceTurn1.sessions,
          s2: {
            context_key: encodeExecutionContextRef({
              kind: "meta",
              agentId: "A",
              roomId: "room-A",
            }),
            thread_id: "thread-s2",
            through: 1,
            summary: "Unrelated chat",
            raw_memory: "- Discussed lunch menu",
            updated_revision: afterSpaceTurn1.revision,
          },
        },
      });
      fSpace.advance(60_000);
      expect(fSpace.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(fSpace.documents.get("A")!.sessions.s2?.raw_memory).toBe(""),
      );
      const finalSpacePublished = spacingPublished.at(-1)!;
      expect(finalSpacePublished.memory.split("\n")).toContain(
        "- `alpha  beta`",
      );
      expect(finalSpacePublished.memory.split("\n")).toContain(
        "- `alpha  beta`.",
      );
      expect(finalSpacePublished.memory.split("\n")).not.toContain(
        "- `alpha beta`",
      );
      expect(spacingGuard.getBaseline("A")).toBe(finalSpacePublished.memory);
    } finally {
      await fSpace.coordinator.close();
    }
  });

  it("blocks resurrecting merges in automatic Dream on both normal path and final-attempt protected-violation salvage path (R4 P2-1)", async () => {
    const start = new Date(2026, 11, 25, 10, 0, 0).getTime();
    const forgottenLine = "- north orchard uses terracotta";
    const baseMemory = [
      "## Other",
      "",
      "- north orchard uses terracotta pots",
      "- north orchard uses terracotta pots.",
      "- [pinned] separate rule",
      "- other fact",
      ...Array.from({ length: 12 }, (_, i) => `- steady item ${i}`),
      "",
    ].join("\n");

    // 1. Normal automatic Dream path (bloat-triggered 60s after Turn 1 forget).
    const fNormal = createDreamFixture({
      startNow: start,
      dream: {
        bloatBytesThreshold: 100,
        bloatLinesThreshold: 5,
        bloatCooldownMs: 0,
      },
    });
    fNormal.documents.set("A", {
      revision: 2,
      summary: "After Turn 1 forget",
      memory: baseMemory,
      retired_entries: [
        makeRetiredMemoryEntry(forgottenLine, "forgotten", start),
      ],
      sessions: {},
      cursors: {},
    });
    const normalCommits: MemoryDocument[] = [];
    const baseNormalCommit = fNormal.memory.commit;
    fNormal.memory.commit = vi.fn(async (id, nextDoc, signal) => {
      normalCommits.push(structuredClone(nextDoc));
      return baseNormalCommit(id, nextDoc, signal);
    });
    fNormal.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refFor = (raw: string): string => {
        const line = parsed.annotated_memory
          .split("\n")
          .find((l) => l.endsWith(` ${raw}`));
        return line!.match(/^\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
      };
      return {
        summary: "Dream normal pass",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: refFor("- north orchard uses terracotta pots"),
            drop: [refFor("- north orchard uses terracotta pots.")],
            merged_text: forgottenLine,
            target: null,
            reason: null,
            month_key: null,
          },
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("- other fact"),
            reason: null,
            month_key: "2026-12",
          },
        ],
      };
    });
    try {
      await fNormal.coordinator.reconcile(); // observe bloated
      fNormal.advance(60_000);
      await fNormal.coordinator.reconcile(); // automatic Dream runs
      expect(fNormal.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.anti_resurrection_blocked",
        expect.objectContaining({ agentId: "A", blockedCount: 1 }),
      );
      expect(fNormal.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.dream_completed",
        expect.objectContaining({
          agentId: "A",
          mergedOrRetiredCount: 0,
          demotedCount: 1,
        }),
      );
      expect(normalCommits).toHaveLength(1);
      const publishedNormal = normalCommits[0]!.memory.split("\n");
      expect(publishedNormal).not.toContain(forgottenLine);
      expect(publishedNormal).toContain("- north orchard uses terracotta pots");
      expect(publishedNormal).toContain(
        "- north orchard uses terracotta pots.",
      );
      expect(publishedNormal).not.toContain("- other fact");
    } finally {
      await fNormal.coordinator.close();
    }

    // 2. Final-attempt protected-violation salvage Dream path:
    //    protected demote + resurrecting merge + valid ordinary demote.
    const fSalvage = createDreamFixture({
      startNow: start,
      dream: {
        bloatBytesThreshold: 100,
        bloatLinesThreshold: 5,
        bloatCooldownMs: 0,
      },
    });
    fSalvage.documents.set("A", {
      revision: 2,
      summary: "After Turn 1 forget",
      memory: baseMemory,
      retired_entries: [
        makeRetiredMemoryEntry(forgottenLine, "forgotten", start),
      ],
      sessions: {},
      cursors: {},
    });
    const salvageCommits: MemoryDocument[] = [];
    const baseSalvageCommit = fSalvage.memory.commit;
    fSalvage.memory.commit = vi.fn(async (id, nextDoc, signal) => {
      salvageCommits.push(structuredClone(nextDoc));
      return baseSalvageCommit(id, nextDoc, signal);
    });
    fSalvage.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory: string };
      const refFor = (raw: string): string => {
        const line = parsed.annotated_memory
          .split("\n")
          .find((l) => l.endsWith(` ${raw}`));
        return line!.match(/^\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
      };
      return {
        summary: "Dream mixed protected + resurrecting merge",
        edits: [],
        ops: [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("- [pinned] separate rule"),
            reason: null,
            month_key: "2026-12",
          },
          {
            op: "merge",
            keep: refFor("- north orchard uses terracotta pots"),
            drop: [refFor("- north orchard uses terracotta pots.")],
            merged_text: forgottenLine,
            target: null,
            reason: null,
            month_key: null,
          },
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: refFor("- other fact"),
            reason: null,
            month_key: "2026-12",
          },
        ],
      };
    });
    try {
      await fSalvage.coordinator.reconcile(); // observe bloated
      fSalvage.advance(60_000);
      await fSalvage.coordinator.reconcile(); // automatic Dream -> final-attempt salvage
      expect(fSalvage.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.dream_protected_ops_skipped",
        expect.objectContaining({
          agentId: "A",
          skippedOpsCount: 1,
          survivingOpsCount: 1,
        }),
      );
      expect(fSalvage.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.anti_resurrection_blocked",
        expect.objectContaining({ agentId: "A", blockedCount: 1 }),
      );
      expect(salvageCommits).toHaveLength(1);
      const publishedSalvage = salvageCommits[0]!.memory.split("\n");
      expect(publishedSalvage).not.toContain(forgottenLine);
      expect(publishedSalvage).toContain("- [pinned] separate rule");
      expect(publishedSalvage).toContain(
        "- north orchard uses terracotta pots",
      );
      expect(publishedSalvage).toContain(
        "- north orchard uses terracotta pots.",
      );
      expect(publishedSalvage).not.toContain("- other fact");
    } finally {
      await fSalvage.coordinator.close();
    }
  });

  it("counts carried retired entries on both a dedupe-only and a summary-only commit", async () => {
    const start = new Date(2026, 11, 25, 10).getTime();
    const f = createDreamFixture({ startNow: start });
    const entry = makeRetiredMemoryEntry(
      "- old note",
      "retired",
      start - 60_000,
    );
    f.documents.set("A", {
      revision: 2,
      summary: "Notes",
      memory: "## Notes\n\n- durable fact\n- durable fact\n- another fact\n",
      retired_entries: [entry],
      sessions: {},
      cursors: {},
    });
    f.respond.mockResolvedValue({ summary: "Updated", edits: [], ops: [] });

    try {
      expect(f.coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(f.coordinator.lastDreamSummary("A")).toBeDefined(),
      );
      const bodies = vi
        .mocked(f.memory.commit)
        .mock.calls.map(([, doc]) => doc);
      expect(bodies.map((doc) => doc.retired_entries)).toEqual([
        [entry],
        [entry],
      ]);
      expect(bodies[0]?.revision_source).toBe("salvage");
      expect(bodies[1]?.summary).toBe("Updated");
      expect(f.coordinator.lastDreamSummary("A")).toMatchObject({
        newlyRetiredCount: 0,
        outboundRetiredCount: 2,
      });
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.stage0_salvaged",
        expect.objectContaining({
          newlyRetiredCount: 0,
          outboundRetiredCount: 1,
        }),
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("aligns outboundRetiredCount with actual HTTP retired_entries.length alongside newlyRetiredCount when pre-existing active retired entries exist (R4 P3-1)", async () => {
    const start = new Date(2026, 11, 25, 10, 0, 0).getTime();
    const existingActive = makeRetiredMemoryEntry(
      "- pre-existing active retired entry",
      "retired",
      start - 60_000,
    );
    const doc = [
      "## Notes",
      "",
      "- note",
      "* note",
      ...Array.from({ length: 10 }, (_, i) => `- stable fact ${i}`),
      "",
    ].join("\n");
    let stored: MemoryDocument = {
      revision: 2,
      summary: "Notes",
      memory: doc,
      retired_entries: [existingActive],
      sessions: {},
      cursors: {},
    };
    const committedBodies: MemoryDocument[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        if (!init?.method || init.method === "GET") {
          return Response.json(stored);
        }
        const body = JSON.parse(
          typeof init.body === "string" ? init.body : "{}",
        ) as MemoryDocument;
        committedBodies.push(structuredClone(body));
        stored = { ...body, revision: body.revision + 1 };
        return Response.json(stored);
      });

    const realClient = createMemoryClient({
      baseUrl: "http://teamhub.test",
      serviceToken: "token-1",
    });
    const logger = { log: vi.fn() };
    const coordinator = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "codex",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: realClient,
      modelCall: stubModelCall({
        call: async (req) => {
          const parsed = JSON.parse(req.input) as { annotated_memory: string };
          const refFor = (raw: string): string => {
            const line = parsed.annotated_memory
              .split("\n")
              .find((l) => l.endsWith(` ${raw}`));
            return line!.match(/^\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
          };
          const output = {
            summary: "Demoted mixed note bullets",
            edits: [],
            ops: [
              {
                op: "demote",
                keep: null,
                drop: null,
                merged_text: null,
                target: refFor("- note"),
                reason: null,
                month_key: "2026-12",
              },
              {
                op: "demote",
                keep: null,
                drop: null,
                merged_text: null,
                target: refFor("* note"),
                reason: null,
                month_key: "2026-12",
              },
            ],
          };
          const problem = await req.validate?.(output);
          if (problem !== undefined) {
            throw new ModelCallError("invalid_output", problem);
          }
          return { output, model: "codex" };
        },
      }),
      logger,
      canReadHistory: () => false,
      now: () => start,
    });

    try {
      expect(coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_completed",
          expect.objectContaining({
            agentId: "A",
            demotedCount: 2,
            outboundJournalCount: 1,
            newlyRetiredCount: 2,
            outboundRetiredCount: 3,
          }),
        ),
      );
      expect(committedBodies).toHaveLength(1);
      expect(committedBodies[0]!.retired_entries).toHaveLength(3);
      expect(committedBodies[0]!.salvaged_journals).toHaveLength(1);
      expect(coordinator.lastDreamSummary("A")).toMatchObject({
        demotedCount: 2,
        outboundJournalCount: 1,
        newlyRetiredCount: 2,
        outboundRetiredCount: 3,
      });
    } finally {
      fetchSpy.mockRestore();
      await coordinator.close();
    }
  });

  it("salvages final-attempt protected violations by structured candidate identity under real createRuntimeModelCall even with >8 violations and <think> wrappers (R4 P3-2)", async () => {
    const clock = new Date(2026, 11, 25, 10, 0, 0).getTime();
    const memory = [
      "## Standing Rules",
      "",
      ...Array.from(
        { length: 10 },
        (_, i) =>
          `- [permanent] Standing policy rule number ${i} must never be dropped.`,
      ),
      "",
      "## Work Log",
      "",
      "- 2026-12-01 transient log line to demote",
      "",
    ].join("\n");
    const documents = new Map<string, MemoryDocument>([
      [
        "A",
        {
          revision: 3,
          summary: "Rules and log",
          memory,
          sessions: {},
          cursors: {},
        },
      ],
    ]);
    const commitSpy = vi.fn(
      async (id: string, doc: MemoryDocument): Promise<MemoryDocument> => {
        const next = structuredClone({ ...doc, revision: doc.revision + 1 });
        documents.set(id, next);
        return next;
      },
    );
    const memoryClient: MemoryClient = {
      read: vi.fn(async (id: string) => structuredClone(documents.get(id)!)),
      commit: commitSpy,
    };

    const gateway: RuntimeModelGateway = {
      supportsModelInvoke: () => true,
      runtimeModels: () => [],
      acquireModelCall: async () => ({
        borrow: () => ({ release: () => {} }),
        suspend: () => {},
        resume: async () => {},
        release: () => {},
      }),
      invokeModel: async (_computerId, { input }) => {
        const jsonPart = input.split("\n\n## Required Correction")[0]!;
        const parsed = JSON.parse(jsonPart) as { annotated_memory: string };
        const lines = parsed.annotated_memory.split("\n");
        const protectedRefs = lines
          .filter((l) => l.includes("[PROTECTED]"))
          .map((l) => l.match(/\[(L\d+#[a-f0-9]{4})\]/u)![1]!);
        const logRef = lines
          .find((l) => l.includes("transient log line"))!
          .match(/\[(L\d+#[a-f0-9]{4})\]/u)![1]!;
        const payload = {
          summary: "Rules and log pruned",
          edits: [],
          ops: [
            ...protectedRefs.map((target) => ({
              op: "retire",
              keep: null,
              drop: null,
              merged_text: null,
              target,
              reason: "stale",
              month_key: null,
            })),
            {
              op: "demote",
              keep: null,
              drop: null,
              merged_text: null,
              target: logRef,
              reason: null,
              month_key: "2026-12",
            },
          ],
        };
        return {
          outcome: "completed",
          duration_ms: 5,
          model: "codex",
          text: `<think>evaluating 10 rules</think>\n${JSON.stringify(payload)}`,
        };
      },
    };
    const logger = { log: vi.fn() };
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [
        {
          ...OWNER,
          agentId: "A",
          computerId: "computer-1",
          runtimeType: "codex",
        },
      ],
      logger,
      now: () => clock,
    });
    const coordinator = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "codex",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: memoryClient,
      modelCall,
      logger,
      canReadHistory: () => false,
      now: () => clock,
    });

    try {
      expect(coordinator.tidy("A").status).toBe("started");
      await vi.waitFor(() =>
        expect(logger.log).toHaveBeenCalledWith(
          "info",
          "agent_memory.dream_protected_ops_skipped",
          expect.objectContaining({
            agentId: "A",
            skippedOpsCount: 10,
            survivingOpsCount: 1,
          }),
        ),
      );
      expect(commitSpy).toHaveBeenCalledTimes(1);
      const after = documents.get("A")!.memory;
      expect(after).not.toContain("transient log line to demote");
      for (let i = 0; i < 10; i += 1) {
        expect(after).toContain(
          `- [permanent] Standing policy rule number ${i} must never be dropped.`,
        );
      }
    } finally {
      await coordinator.close();
    }
  });
});
