import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentToDaemonEnvelope,
  ModelInvoke,
  ModelInvoked,
  RunnerHello,
  RuntimeDiagnostic,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  AgentMemoryCoordinator,
  type AgentMemoryHost,
} from "../../../../src/agent/agent-features/agent-memory/coordinator.js";
import type {
  MemoryClient,
  MemoryDocument,
} from "../../../../src/agent/agent-features/agent-memory/client.js";
import {
  AgentMemoryDreamScheduler,
  inspectMemoryMetrics,
} from "../../../../src/agent/agent-features/agent-memory/dream-schedule.js";
import { encodeExecutionContextRef } from "../../../../src/agent/executor/context-ref.js";
import type { TeamHubRuntimeStateClient } from "../../../../src/agent/executor/teamhub-runtime-state-client.js";
import { runtimeModelGateway } from "../../../../src/agent/runner-gateway/runtime-model-gateway.js";
import type {
  RunnerGatewayConnection,
  RunnerGatewayPeer,
} from "../../../../src/agent/runner-gateway/runner-gateway.js";
import { createRuntimeModelCall } from "../../../../src/runtime-model-call.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../../test-support/runner-gateway.js";
import { sequenceIds } from "../../runner-gateway/runner-gateway-fixtures.js";

const OWNER = { tenantId: "tenant-acme", ownerActorId: "actor-alice" };
const COMPUTER_ID = "runner-local";
const TEN_AM = new Date("2026-12-29T10:00:00+08:00").getTime();
const TWENTY_ONE_OH_ONE = new Date("2026-12-28T21:01:00+08:00").getTime();
const TWO_FIFTY_EIGHT_AM = new Date("2026-12-29T02:58:00+08:00").getTime();

const diag = (
  type: RuntimeDiagnostic["type"],
  contextWindow?: number,
): RuntimeDiagnostic => ({
  type,
  status: "ready",
  protocol: type === "pi" ? "rpc" : "acp",
  checked_at: "2026-12-29T02:00:00.000Z",
  models: [
    {
      id: `${type}-default`,
      label: `${type} default`,
      allowed_reasoning_effort: [],
      link: "subscription",
      ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    },
  ],
});

const makeHello = (
  nowMs: number,
  diagnostics: RunnerHello["runtime_diagnostics"],
  nonce: string,
): RunnerHello => ({
  type: "runner.hello",
  platform: "darwin",
  protocol_version: "2",
  daemon_version: "0.88.0",
  ...currentRunnerIdentity(),
  capabilities: [...CURRENT_RUNNER_CAPABILITIES],
  runner_id: COMPUTER_ID,
  connection_nonce: nonce,
  sent_at: new Date(nowMs).toISOString(),
  capacity: 4,
  runtimes: diagnostics.map((row) => row.type),
  runtime_diagnostics: diagnostics,
  workspace_grants: [
    {
      grant_id: "grant-owner",
      tenant_id: OWNER.tenantId,
      mode: "workspace-write",
      scope: "owner",
    },
  ],
  agent_runners: [],
  active_operations: [],
});

interface InvokeAnswer {
  readonly outcome: ModelInvoked["outcome"];
  readonly text?: string;
  readonly reason?: string;
}

class ControlledPeer implements RunnerGatewayPeer {
  readonly dispatches: Array<{ atMs: number; command: ModelInvoke }> = [];
  connection?: RunnerGatewayConnection;

  constructor(
    private readonly now: () => number,
    private readonly reply: (command: ModelInvoke) => InvokeAnswer,
  ) {}

  async send(envelope: AgentToDaemonEnvelope): Promise<void> {
    if (envelope.type !== "execute" || envelope.kind !== "model_invoke") return;
    this.dispatches.push({ atMs: this.now(), command: envelope });
    const answer = this.reply(envelope);
    queueMicrotask(() => {
      void this.connection?.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: envelope.command_id,
        runner_id: envelope.runner_id,
        invoke_id: envelope.invoke_id,
        outcome: answer.outcome,
        ...(answer.text !== undefined ? { text: answer.text } : {}),
        ...(answer.reason !== undefined ? { reason: answer.reason } : {}),
        duration_ms: 10,
      });
    });
  }

  close(): void {}
}

const makeBloatedMemory = (count = 220): string =>
  [
    "## Facts",
    "",
    ...Array.from(
      { length: count },
      (_, i) => `- fact-${i}: distinct durable item ${"x".repeat(120)}`,
    ),
    "",
  ].join("\n");

const makeFencedOnlyMemory = (count = 220): string =>
  [
    "## Code Archive",
    "",
    "```text",
    ...Array.from({ length: count }, (_, i) => `line-${i}: ${"z".repeat(120)}`),
    "```",
    "",
  ].join("\n");

const makeDeduplicable240Memory = (): string => {
  const unique120 = Array.from(
    { length: 120 },
    (_, i) =>
      `- unique-${String(i).padStart(3, "0")}: durable note ${"n".repeat(40)}`,
  );
  return ["## Notes", "", ...unique120, ...unique120, ""].join("\n");
};

const flushMicrotasks = async (rounds = 64): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

async function createEdgeHarness(options: {
  readonly startMs?: number;
  readonly agentIds?: readonly string[];
  readonly memoryText: string;
  readonly initialDiagnostics: RunnerHello["runtime_diagnostics"];
  readonly sendPendingFrame?: boolean;
  readonly reply?: (command: ModelInvoke) => InvokeAnswer;
}) {
  const startMs = options.startMs ?? TEN_AM;
  const agentIds = options.agentIds ?? ["A"];
  vi.useFakeTimers();
  vi.setSystemTime(startMs);

  const recordFailedSpy = vi.spyOn(
    AgentMemoryDreamScheduler.prototype,
    "recordFailed",
  );
  const gateway = createTestRunnerGateway({
    createId: sequenceIds(),
    now: () => Date.now(),
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 24 * 60 * 60_000,
  });
  const peer = new ControlledPeer(
    () => Date.now(),
    options.reply ??
      (() => ({
        outcome: "completed",
        text: JSON.stringify({ summary: "ok", edits: [], ops: [] }),
      })),
  );
  const conn = await gateway.acceptConnection(
    { runnerId: COMPUTER_ID, credentialGeneration: 0, tenantOwners: [OWNER] },
    makeHello(startMs, options.initialDiagnostics, "nonce-1"),
    peer,
  );
  peer.connection = conn;
  if (options.sendPendingFrame) {
    await conn.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: COMPUTER_ID,
      sent_at: new Date(startMs).toISOString(),
      revision: 1,
      runtime_diagnostics: options.initialDiagnostics,
      runtime_diagnostics_pending: true,
    });
  }

  let activeIds = [...agentIds];
  const documents = new Map<string, MemoryDocument>(
    agentIds.map((id) => [
      id,
      {
        revision: 5,
        summary: "Initial",
        memory: options.memoryText,
        sessions: {},
        cursors: {},
      },
    ]),
  );
  const memory: MemoryClient = {
    read: vi.fn(async (id: string) => structuredClone(documents.get(id)!)),
    commit: vi.fn(async (id: string, next: MemoryDocument) => {
      const saved = structuredClone({ ...next, revision: next.revision + 1 });
      documents.set(id, saved);
      return structuredClone(saved);
    }),
  };
  const getGhost = vi.fn(async () => ({
    runtime: {
      type: "local",
      placement: {
        ...OWNER,
        computerId: COMPUTER_ID,
        runtimeType: "antigravity",
      },
    },
  }));
  const runtimeState = {
    listContexts: async () =>
      activeIds.map((agentId) => ({
        ref: { kind: "meta" as const, agent_id: agentId, room_id: agentId },
        context_key: encodeExecutionContextRef({
          kind: "meta",
          agentId,
          roomId: agentId,
        }),
        next_input_sequence: "1",
      })),
    getWorkState: vi.fn(async () => ({ has_pending_work: false })),
  } as unknown as TeamHubRuntimeStateClient;

  const modelCall = createRuntimeModelCall({
    gateway: runtimeModelGateway(gateway),
    placements: async () => [],
    logger: { log: vi.fn() },
    now: () => Date.now(),
  });
  const coordinator = new AgentMemoryCoordinator({
    host: {
      getGhost,
      inspectDebugContextHistory: vi.fn(),
    } as unknown as AgentMemoryHost,
    runtimeState,
    memory,
    modelCall,
    logger: { log: vi.fn() },
    canReadHistory: () => false,
    now: () => Date.now(),
  });
  const unsub = gateway.subscribeLocalComputerReady((cid, runtimes) => {
    coordinator.notifyRuntimeReady(cid, runtimes);
  });
  for (const id of agentIds) coordinator.observeMemory(id, options.memoryText);

  return {
    gateway,
    peer,
    documents,
    memory,
    getGhost,
    coordinator,
    recordFailedSpy,
    setActiveIds: (ids: readonly string[]) => {
      activeIds = [...ids];
    },
    cleanup: async () => {
      unsub();
      await coordinator.close();
      modelCall.close();
      gateway.close();
    },
  };
}

describe("Dream initial-diagnostics edge cases (Codex R1 P2-1..4)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("R1-P2-1: dispatched attempt timeout followed by 100ms reconnect diagnostics_pending records 1 Dream failure + cooldown and never re-dispatches at 5.2s", async () => {
    const h = await createEdgeHarness({
      memoryText: makeBloatedMemory(220),
      initialDiagnostics: [diag("pi"), diag("antigravity")],
      reply: () => ({ outcome: "timed_out", reason: "Upstream timeout" }),
    });
    try {
      const reconcilePromise = h.coordinator.reconcile();
      await flushMicrotasks();
      expect(h.peer.dispatches).toHaveLength(1);

      // t = 100ms: runner reconnects with antigravity pending initial diagnostics.
      await vi.advanceTimersByTimeAsync(100);
      const peer2 = new ControlledPeer(
        () => Date.now(),
        () => ({
          outcome: "completed",
          text: JSON.stringify({ summary: "ok", edits: [], ops: [] }),
        }),
      );
      const conn2 = await h.gateway.acceptConnection(
        {
          runnerId: COMPUTER_ID,
          credentialGeneration: 0,
          tenantOwners: [OWNER],
        },
        makeHello(Date.now(), [diag("pi")], "nonce-2"),
        peer2,
      );
      peer2.connection = conn2;
      await conn2.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: COMPUTER_ID,
        sent_at: new Date(Date.now()).toISOString(),
        revision: 1,
        runtime_diagnostics: [diag("pi")],
        runtime_diagnostics_pending: true,
      });

      // t = 5.0s: retry #2 wakes and hits diagnostics_pending -> real failure + cooldown.
      await vi.advanceTimersByTimeAsync(5_000);
      await reconcilePromise;
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
      expect(peer2.dispatches).toHaveLength(0);

      // t = 5.2s: antigravity becomes ready -> MUST NOT re-dispatch.
      await vi.advanceTimersByTimeAsync(100);
      await conn2.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: COMPUTER_ID,
        sent_at: new Date(Date.now()).toISOString(),
        revision: 2,
        runtime_diagnostics: [diag("pi"), diag("antigravity")],
        runtime_diagnostics_pending: false,
      });
      await flushMicrotasks();
      expect(peer2.dispatches).toHaveLength(0);

      for (const sec of [30, 60, 120]) {
        vi.setSystemTime(TEN_AM + sec * 1_000);
        await h.coordinator.reconcile();
      }
      expect(h.peer.dispatches).toHaveLength(1);
      expect(peer2.dispatches).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    {
      label: "4096-token constrained context window",
      memoryText: makeBloatedMemory(220),
      contextWindow: 4_096,
    },
    {
      label: "fenced-only bloated memory",
      memoryText: makeFencedOnlyMemory(220),
      contextWindow: 128_000,
    },
  ])(
    "R1-P2-2: $label reads once in 120s without reread storm",
    async ({ memoryText, contextWindow }) => {
      expect(inspectMemoryMetrics(memoryText).isBloated).toBe(true);
      const h = await createEdgeHarness({
        memoryText,
        initialDiagnostics: [diag("antigravity", contextWindow)],
      });
      try {
        for (const sec of [0, 30, 60, 90, 120]) {
          vi.setSystemTime(TEN_AM + sec * 1_000);
          await h.coordinator.reconcile();
        }
        expect(h.memory.read).toHaveBeenCalledTimes(1);
        expect(h.peer.dispatches).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it("R1-P2-3: 02:58 Stage-0 dedup (240 -> 120 lines, 0 model calls) still runs the 03:00 daily_schedule model review", async () => {
    const initial240 = makeDeduplicable240Memory();
    expect(inspectMemoryMetrics(initial240).isBloated).toBe(true);
    const h = await createEdgeHarness({
      startMs: TWO_FIFTY_EIGHT_AM,
      memoryText: initial240,
      initialDiagnostics: [diag("antigravity")],
      reply: () => ({
        outcome: "completed",
        text: JSON.stringify({
          summary: "03:00 daily model review",
          edits: [],
          ops: [],
        }),
      }),
    });
    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      const afterStage0 = inspectMemoryMetrics(h.documents.get("A")!.memory);
      expect(afterStage0.durableLines).toBe(120);
      expect(afterStage0.isBloated).toBe(false);

      vi.setSystemTime(TWO_FIFTY_EIGHT_AM + 120_000);
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(1);
      expect(h.coordinator.lastDreamSummary("A")?.reason).toBe(
        "daily_schedule",
      );

      vi.setSystemTime(TWO_FIFTY_EIGHT_AM + 150_000);
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it("R1-P2-4: 24 deferred agents removed from subsequent scan are evicted immediately with 0 stale getGhost lookups on readiness", async () => {
    const agentIds = Array.from({ length: 24 }, (_, i) => `agent-${i}`);
    const h = await createEdgeHarness({
      agentIds,
      memoryText: makeBloatedMemory(220),
      initialDiagnostics: [diag("pi")],
      sendPendingFrame: true,
    });
    try {
      await h.coordinator.reconcile();
      expect(h.getGhost).toHaveBeenCalledTimes(24);
      h.getGhost.mockClear();

      // Remove all 24 agents from active scan -> evicted immediately on next reconcile.
      h.setActiveIds([]);
      vi.setSystemTime(TEN_AM + 30_000);
      await h.coordinator.reconcile();

      // Readiness arriving immediately (t=35s, inside TTL) triggers 0 stale getGhost lookups.
      vi.setSystemTime(TEN_AM + 35_000);
      h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
      await flushMicrotasks();
      expect(h.getGhost).toHaveBeenCalledTimes(0);

      // Re-defer all 24 agents, skip scanning, and advance a simulated week -> TTL evicts all 24.
      h.setActiveIds(agentIds);
      vi.setSystemTime(TEN_AM + 120_000);
      await h.coordinator.reconcile();
      expect(h.getGhost).toHaveBeenCalledTimes(24);
      h.getGhost.mockClear();

      vi.setSystemTime(TEN_AM + 7 * 24 * 60 * 60_000);
      h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
      await flushMicrotasks();
      expect(h.getGhost).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });

  it("R2-P2-1: 03:00 duplicate daily_schedule skip preserves 21:01 bloat cooldown so a 03:00:15 bloated revision dispatches at 03:01 (21600s)", async () => {
    const h = await createEdgeHarness({
      startMs: TWENTY_ONE_OH_ONE,
      memoryText: makeBloatedMemory(220),
      initialDiagnostics: [diag("antigravity")],
      reply: () => ({
        outcome: "completed",
        text: JSON.stringify({ summary: "ok", edits: [], ops: [] }),
      }),
    });
    try {
      // 21:01 (t = 0s): over-budget Dream succeeds; memory stays bloated.
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(1);
      expect(h.coordinator.lastDreamSummary("A")?.reason).toBe("over_budget");

      // 03:00 (t = 21,540s): daily_schedule skips on same revision with 0 extra frames.
      vi.setSystemTime(TWENTY_ONE_OH_ONE + 21_540_000);
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(1);

      // 03:00:15 (t = 21,555s): new bloated revision arrives.
      const nextMemory = makeBloatedMemory(225);
      const current = h.documents.get("A")!;
      h.documents.set("A", {
        ...current,
        revision: current.revision + 1,
        memory: nextMemory,
      });
      h.coordinator.observeMemory("A", nextMemory);

      // 03:00:30 (t = 21,570s): daily_schedule does NOT re-trigger; 30s remain in cooldown.
      const readsBefore030030 = vi.mocked(h.memory.read).mock.calls.length;
      vi.setSystemTime(TWENTY_ONE_OH_ONE + 21_570_000);
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(1);
      expect(vi.mocked(h.memory.read).mock.calls.length).toBe(
        readsBefore030030,
      );

      // 03:01:00 (t = 21,600s): 6h cooldown from 21:01 expires -> over_budget dispatches.
      vi.setSystemTime(TWENTY_ONE_OH_ONE + 21_600_000);
      await h.coordinator.reconcile();
      expect(
        h.peer.dispatches.map((d) => (d.atMs - TWENTY_ONE_OH_ONE) / 1_000),
      ).toEqual([0, 21_600]);
      expect(h.coordinator.lastDreamSummary("A")?.reason).toBe("over_budget");
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });
});
