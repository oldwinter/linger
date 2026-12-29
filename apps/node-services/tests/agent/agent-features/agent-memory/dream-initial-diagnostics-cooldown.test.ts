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
  DREAM_BLOAT_COOLDOWN_MS,
  inspectMemoryMetrics,
} from "../../../../src/agent/agent-features/agent-memory/dream-schedule.js";
import { encodeExecutionContextRef } from "../../../../src/agent/executor/context-ref.js";
import type { TeamHubRuntimeStateClient } from "../../../../src/agent/executor/teamhub-runtime-state-client.js";
import { runtimeModelGateway } from "../../../../src/agent/runner-gateway/runtime-model-gateway.js";
import type {
  RunnerGatewayConnection,
  RunnerGatewayPeer,
} from "../../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createRuntimeModelCall,
  type BackgroundCallOutcome,
  type LocalRuntimeType,
  type ModelPlacement,
} from "../../../../src/runtime-model-call.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../../test-support/runner-gateway.js";
import { sequenceIds } from "../../runner-gateway/runner-gateway-fixtures.js";

const OWNER = { tenantId: "tenant-acme", ownerActorId: "actor-alice" };
const COMPUTER_ID = "runner-local";
const TEN_AM_SHANGHAI = new Date("2026-12-29T10:00:00+08:00").getTime();
const TWO_FIFTY_EIGHT_AM_SHANGHAI = new Date(
  "2026-12-29T02:58:00+08:00",
).getTime();

function makeSyntheticBloatedMemory(count = 220): string {
  const lines = ["## Synthetic Memories", ""];
  for (let i = 0; i < count; i += 1) {
    lines.push(
      `- 2026-12-${String((i % 28) + 1).padStart(2, "0")} fact-${String(i).padStart(3, "0")}: unique durable record payload ${"k".repeat(120)}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function diagnosticRow(
  type: RuntimeDiagnostic["type"],
  status: RuntimeDiagnostic["status"] = "ready",
): RuntimeDiagnostic {
  const protocol =
    type === "codex"
      ? "app-server"
      : type === "claude"
        ? "stream-json"
        : type === "pi"
          ? "rpc"
          : "acp";
  return {
    type,
    status,
    protocol,
    checked_at: "2026-12-29T02:00:00.000Z",
    models:
      status === "ready"
        ? [
            {
              id: `${type}-default`,
              label: `${type} default`,
              allowed_reasoning_effort: [],
              link: "subscription",
            },
          ]
        : [],
    ...(status !== "ready"
      ? {
          error: {
            code:
              status === "not_installed"
                ? "RUNTIME_NOT_INSTALLED"
                : "RUNTIME_DIAGNOSTIC_FAILED",
            message: `${type} is ${status}`,
          },
        }
      : {}),
  };
}

interface MockInvokeReply {
  readonly outcome: ModelInvoked["outcome"];
  readonly text?: string;
  readonly reason?: string;
}

class AutoAnsweringPeer implements RunnerGatewayPeer {
  readonly dispatches: Array<{
    readonly atMs: number;
    readonly command: ModelInvoke;
  }> = [];
  connection?: RunnerGatewayConnection;

  constructor(
    private readonly now: () => number,
    private readonly answer: (command: ModelInvoke) => MockInvokeReply,
  ) {}

  async send(envelope: AgentToDaemonEnvelope): Promise<void> {
    if (envelope.type !== "execute" || envelope.kind !== "model_invoke") {
      return;
    }
    this.dispatches.push({ atMs: this.now(), command: envelope });
    const reply = this.answer(envelope);
    queueMicrotask(() => {
      void this.connection?.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: envelope.command_id,
        runner_id: envelope.runner_id,
        invoke_id: envelope.invoke_id,
        outcome: reply.outcome,
        ...(reply.text !== undefined ? { text: reply.text } : {}),
        ...(reply.reason !== undefined ? { reason: reply.reason } : {}),
        duration_ms: 10,
      });
    });
  }

  close(): void {}
}

interface AgentSetup {
  readonly agentId: string;
  readonly ghostRuntimeType: LocalRuntimeType;
  readonly document: MemoryDocument;
  readonly observeInitially?: boolean;
}

const bloatedAgent = (
  agentId: string,
  ghostRuntimeType: LocalRuntimeType,
  memory: string,
  revision = 5,
): AgentSetup => ({
  agentId,
  ghostRuntimeType,
  document: {
    revision,
    summary: `Summary for ${agentId}`,
    memory,
    sessions: {},
    cursors: {},
  },
});

const explicitAntigravityOverride = (agentId = "A"): ModelPlacement[] => [
  {
    ...OWNER,
    agentId,
    computerId: COMPUTER_ID,
    runtimeType: "pi",
    workloadOverrides: {
      agent_memory: {
        computerId: COMPUTER_ID,
        runtimeType: "antigravity",
      },
    },
  },
];

interface ScenarioHarnessOptions {
  readonly startMs: number;
  readonly agents: readonly AgentSetup[];
  readonly initialDiagnostics: RunnerHello["runtime_diagnostics"];
  readonly initialPendingFrame?: boolean;
  readonly ownerPlacements?: readonly ModelPlacement[];
  readonly wireReadinessHook?: boolean;
  readonly initialRuntimeDiagnosticsSyncTimeoutMs?: number;
  readonly answer?: (command: ModelInvoke) => MockInvokeReply;
}

async function createScenarioHarness(options: ScenarioHarnessOptions) {
  vi.useFakeTimers();
  vi.setSystemTime(options.startMs);

  const recordFailedSpy = vi.spyOn(
    AgentMemoryDreamScheduler.prototype,
    "recordFailed",
  );
  const backgroundOutcomes: BackgroundCallOutcome[] = [];
  const gateway = createTestRunnerGateway({
    createId: sequenceIds(),
    now: () => Date.now(),
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 24 * 60 * 60_000,
    ...(options.initialRuntimeDiagnosticsSyncTimeoutMs !== undefined
      ? {
          initialRuntimeDiagnosticsSyncTimeoutMs:
            options.initialRuntimeDiagnosticsSyncTimeoutMs,
        }
      : {}),
  });
  const answer =
    options.answer ??
    (() => ({
      outcome: "completed" as const,
      text: JSON.stringify({
        summary: "Dream compact summary",
        edits: [],
        ops: [],
      }),
    }));
  const peer = new AutoAnsweringPeer(() => Date.now(), answer);
  const initialReadyRuntimes = options.initialDiagnostics
    .filter((row) => row.status === "ready")
    .map((row) => row.type);

  const connection = await gateway.acceptConnection(
    { runnerId: COMPUTER_ID, credentialGeneration: 0, tenantOwners: [OWNER] },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: "0.88.0",
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: COMPUTER_ID,
      connection_nonce: "nonce-1",
      sent_at: new Date(options.startMs).toISOString(),
      capacity: 4,
      runtimes: initialReadyRuntimes,
      runtime_diagnostics: options.initialDiagnostics,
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
    },
    peer,
  );
  peer.connection = connection;

  let diagnosticsRevision = 0;
  const pushDiagnostics = async (
    rows: RunnerHello["runtime_diagnostics"],
    pending: boolean,
  ): Promise<void> => {
    diagnosticsRevision += 1;
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: COMPUTER_ID,
      sent_at: new Date(Date.now()).toISOString(),
      revision: diagnosticsRevision,
      runtime_diagnostics: rows,
      runtime_diagnostics_pending: pending,
    });
  };
  if (options.initialPendingFrame !== false) {
    await pushDiagnostics(options.initialDiagnostics, true);
  }

  const documents = new Map<string, MemoryDocument>();
  const ghostByAgent = new Map<string, LocalRuntimeType>();
  for (const agent of options.agents) {
    documents.set(agent.agentId, structuredClone(agent.document));
    ghostByAgent.set(agent.agentId, agent.ghostRuntimeType);
  }

  const memory: MemoryClient = {
    read: vi.fn(async (id: string) => structuredClone(documents.get(id)!)),
    commit: vi.fn(async (id: string, doc: MemoryDocument) => {
      if ((documents.get(id)?.revision ?? 0) !== doc.revision) {
        throw new Error("CAS conflict");
      }
      const next = structuredClone({ ...doc, revision: doc.revision + 1 });
      documents.set(id, next);
      return next;
    }),
  };
  const host = {
    getGhost: vi.fn(async (agentId: string) => {
      const runtimeType = ghostByAgent.get(agentId);
      if (!runtimeType) return null;
      return {
        runtime: {
          type: "local",
          placement: { ...OWNER, computerId: COMPUTER_ID, runtimeType },
        },
      };
    }),
    inspectDebugContextHistory: vi.fn(),
  } as unknown as AgentMemoryHost;
  const runtimeState = {
    listContexts: async (id?: string) => {
      const ids = id ? [id] : options.agents.map((agent) => agent.agentId);
      return ids.map((agentId) => ({
        ref: {
          kind: "meta" as const,
          agent_id: agentId,
          room_id: `room-${agentId}`,
        },
        context_key: encodeExecutionContextRef({
          kind: "meta",
          agentId,
          roomId: `room-${agentId}`,
        }),
        next_input_sequence: "1",
      }));
    },
    getWorkState: vi.fn(async () => ({ has_pending_work: false })),
  } as unknown as TeamHubRuntimeStateClient;

  const logger = { log: vi.fn() };
  const modelCall = createRuntimeModelCall({
    gateway: runtimeModelGateway(gateway),
    placements: async () => options.ownerPlacements ?? [],
    onBackgroundOutcome: (outcome) => {
      backgroundOutcomes.push(outcome);
    },
    logger,
    now: () => Date.now(),
  });
  const coordinator = new AgentMemoryCoordinator({
    host,
    runtimeState,
    memory,
    modelCall,
    logger,
    canReadHistory: () => false,
    now: () => Date.now(),
  });
  const unsubscribeReady =
    options.wireReadinessHook === false
      ? () => {}
      : gateway.subscribeLocalComputerReady((computerId, readyRuntimeTypes) => {
          coordinator.notifyRuntimeReady(computerId, readyRuntimeTypes);
        });
  for (const agent of options.agents) {
    if (agent.observeInitially !== false) {
      coordinator.observeMemory(agent.agentId, agent.document.memory);
    }
  }

  const flushMicrotasks = async (rounds = 64): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  };

  return {
    gateway,
    peer,
    documents,
    memory,
    logger,
    coordinator,
    recordFailedSpy,
    backgroundOutcomes,
    pushDiagnostics,
    flushMicrotasks,
    setOffsetSec: (sec: number) => {
      vi.setSystemTime(options.startMs + sec * 1_000);
    },
    dispatchOffsetsSec: (agentId?: string) =>
      peer.dispatches
        .filter((d) => (agentId ? d.command.agent_id === agentId : true))
        .map((d) => (d.atMs - options.startMs) / 1_000),
    cleanup: async () => {
      unsubscribeReady();
      await coordinator.close();
      modelCall.close();
      gateway.close();
    },
  };
}

describe("Dream over-budget cooldown during initial runtime diagnostics pending (#3233)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("(1a) explicit antigravity target defers at t=0 without recordFailed, dispatches once at t=4s on readiness, ignores duplicate readiness, and obeys 6h cooldown thereafter", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    expect(inspectMemoryMetrics(bloated).isBloated).toBe(true);

    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [bloatedAgent("A", "pi", bloated)],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      ownerPlacements: explicitAntigravityOverride("A"),
      wireReadinessHook: true,
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      expect(h.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.reconcile_deferred_diagnostics_pending",
        expect.objectContaining({ agentId: "A" }),
      );
      expect(h.logger.log).not.toHaveBeenCalledWith(
        "warn",
        "agent_memory.reconcile_failed",
        expect.anything(),
      );

      // t = 4s: antigravity becomes ready; duplicate readiness while in flight must not double-dispatch.
      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.peer.dispatches[0]!.command.runtime_type).toBe("antigravity");

      // t = 5s: backfill completes + post-completion duplicate readiness must not double-dispatch.
      h.setOffsetSec(5);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        false,
      );
      h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
      h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);

      for (const sec of [30, 60, 90, 3_600, 21_570, 21_600]) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);

      h.setOffsetSec(4 + DREAM_BLOAT_COOLDOWN_MS / 1_000);
      await h.coordinator.reconcile();
      expect(h.dispatchOffsetsSec("A")).toEqual([4, 21_604]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });

  it("(1b) explicit antigravity target recovers on scan at t=60s (not 21,600s) even without readiness notifications", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [bloatedAgent("A", "pi", bloated)],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      ownerPlacements: explicitAntigravityOverride("A"),
      wireReadinessHook: false,
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      h.setOffsetSec(5);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        false,
      );

      for (const sec of [30, 60, 90, 120]) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.dispatchOffsetsSec("A")).toEqual([60]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });

  it("(2) implicit antigravity placement with no Claude/Codex fallback recovers once without 6h cooldown or spurious background failure", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [bloatedAgent("A", "antigravity", bloated, 7)],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      ownerPlacements: [
        {
          ...OWNER,
          agentId: "A",
          agentActorId: "agent-actor-A",
          computerId: COMPUTER_ID,
          runtimeType: "antigravity",
        },
      ],
      wireReadinessHook: true,
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      expect(h.backgroundOutcomes).toHaveLength(0);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.peer.dispatches[0]!.command.runtime_type).toBe("antigravity");

      h.setOffsetSec(5);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        false,
      );
      h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
      await h.flushMicrotasks();

      for (const sec of [30, 60, 90]) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });

  it("(3) control: initially ready antigravity dispatches at t=0 and obeys normal 6h (21,600s) cooldown while memory stays over budget", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [bloatedAgent("A", "antigravity", bloated, 3)],
      initialDiagnostics: [
        diagnosticRow("pi", "ready"),
        diagnosticRow("antigravity", "ready"),
      ],
      initialPendingFrame: false,
      wireReadinessHook: true,
    });

    try {
      await h.coordinator.reconcile();
      expect(h.dispatchOffsetsSec("A")).toEqual([0]);

      for (const sec of [30, 60, 3_600, 10_800, 21_570]) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.dispatchOffsetsSec("A")).toEqual([0]);

      h.setOffsetSec(21_600);
      await h.coordinator.reconcile();
      expect(h.dispatchOffsetsSec("A")).toEqual([0, 21_600]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });

  it("(4a) pending extract checkpoint preserves attempt=1 across initial-diagnostics deferral and recovers cleanly once ready", async () => {
    const contextKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "A",
      roomId: "room-A",
    });
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [
        {
          agentId: "A",
          ghostRuntimeType: "antigravity",
          observeInitially: false,
          document: {
            revision: 4,
            summary: "Existing summary",
            memory: "## Notes\n\n- Stable note\n",
            sessions: {},
            cursors: {},
            pending: {
              stage: "extract",
              prompt: JSON.stringify({
                source_context: contextKey,
                previous: null,
                records: [
                  {
                    ordinal: 0,
                    category: "message",
                    nativeRecord: { role: "user", text: "Remember lantern-42" },
                  },
                ],
              }),
              source_key: "source-a",
              thread_id: "thread-1",
              through: 0,
              attempt: 1,
            },
          },
        },
      ],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      wireReadinessHook: true,
      answer: () => ({
        outcome: "completed",
        text: JSON.stringify({
          session_summary: "Lantern release note",
          raw_memory: "- Release code is lantern-42",
        }),
      }),
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.memory.commit).not.toHaveBeenCalled();
      expect(h.documents.get("A")!.pending?.attempt).toBe(1);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.documents.get("A")!.pending).toBeUndefined();
      expect(h.documents.get("A")!.sessions["source-a"]?.raw_memory).toContain(
        "lantern-42",
      );
      expect(h.documents.get("A")!.cursors["source-a"]).toEqual({
        thread_id: "thread-1",
        through: 0,
      });
    } finally {
      await h.cleanup();
    }
  });

  it("(4b) pending consolidate checkpoint preserves attempt=1 across initial-diagnostics deferral and recovers cleanly once ready", async () => {
    const contextKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "A",
      roomId: "room-A",
    });
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [
        {
          agentId: "A",
          ghostRuntimeType: "antigravity",
          observeInitially: false,
          document: {
            revision: 6,
            summary: "Existing summary",
            memory: "## Notes\n\n- Existing durable note\n",
            sessions: {
              "source-a": {
                context_key: contextKey,
                thread_id: "thread-1",
                through: 0,
                summary: "Lantern summary",
                raw_memory: "- Release code is lantern-42",
                updated_revision: 5,
              },
            },
            cursors: { "source-a": { thread_id: "thread-1", through: 0 } },
            pending: {
              stage: "consolidate",
              prompt: JSON.stringify({
                previous: {
                  summary: "Existing summary",
                  memory: "## Notes\n\n- Existing durable note\n",
                },
                memory_sections: ["Notes"],
                memory_limit_bytes: 50_000,
                extractions: [
                  {
                    key: "source-a",
                    context_key: contextKey,
                    summary: "Lantern summary",
                    raw_memory: "- Release code is lantern-42",
                  },
                ],
              }),
              attempt: 1,
            },
          },
        },
      ],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      wireReadinessHook: true,
      answer: () => ({
        outcome: "completed",
        text: JSON.stringify({
          summary: "Consolidated lantern summary",
          edits: [
            {
              op: "add",
              heading: "Releases",
              content: "- Release code is lantern-42",
            },
          ],
          ops: [],
        }),
      }),
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.memory.commit).not.toHaveBeenCalled();
      expect(h.documents.get("A")!.pending?.attempt).toBe(1);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.documents.get("A")!.pending).toBeUndefined();
      expect(h.documents.get("A")!.memory).toContain("lantern-42");
      expect(h.documents.get("A")!.sessions["source-a"]?.raw_memory).toBe("");
    } finally {
      await h.cleanup();
    }
  });

  it("(5a) 02:58 deferral recovery before 03:00 deduplicates across the 03:00 daily-schedule boundary without double dispatch even when memory stays bloated after commit", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: TWO_FIFTY_EIGHT_AM_SHANGHAI,
      agents: [bloatedAgent("A", "antigravity", bloated, 9)],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      wireReadinessHook: true,
      answer: (command) => {
        const parsed = JSON.parse(command.input) as {
          annotated_memory: string;
        };
        const refs = [
          ...parsed.annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
        ].map((match) => match[1]!);
        return {
          outcome: "completed",
          text: JSON.stringify({
            summary: "Partially trimmed pre-3am summary",
            edits: [],
            ops: refs.slice(0, 10).map((target) => ({
              op: "demote",
              keep: null,
              drop: null,
              merged_text: null,
              target,
              reason: null,
              month_key: "2026-12",
            })),
          }),
        };
      },
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.documents.get("A")!.revision).toBe(10);
      expect(inspectMemoryMetrics(h.documents.get("A")!.memory).isBloated).toBe(
        true,
      );

      h.setOffsetSec(5);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        false,
      );

      for (const sec of [30, 60, 90, 120, 150, 180, 300]) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });

  it("(5b) deferral crossing 03:00 recovers once as daily_schedule and does not double-dispatch over_budget at 03:00:30", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: new Date("2026-12-29T02:59:58+08:00").getTime(),
      agents: [bloatedAgent("A", "antigravity", bloated, 9)],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      wireReadinessHook: true,
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.coordinator.lastDreamSummary("A")?.reason).toBe(
        "daily_schedule",
      );

      h.setOffsetSec(5);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        false,
      );

      for (const sec of [32, 62, 92, 302]) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
    } finally {
      await h.cleanup();
    }
  });

  it("(6a) isolation: already-ready sibling runtime (pi) dispatches at t=0 without waiting on pending antigravity", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [
        bloatedAgent("A", "antigravity", bloated, 1),
        bloatedAgent("B", "pi", bloated, 1),
      ],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      wireReadinessHook: true,
    });

    try {
      await h.coordinator.reconcile();
      expect(h.dispatchOffsetsSec("B")).toEqual([0]);
      expect(h.dispatchOffsetsSec("A")).toEqual([]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

      // Unrelated pi readiness notification does not wake A.
      h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["pi"]);
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([]);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.dispatchOffsetsSec("B")).toEqual([0]);
    } finally {
      await h.cleanup();
    }
  });

  it.each(["absent", "not_installed"] as const)(
    "(6b) permanent unavailability (%s) after runtime_diagnostics_pending=false engages recordFailed and 6h cooldown without spinning",
    async (finalState) => {
      const bloated = makeSyntheticBloatedMemory(220);
      const h = await createScenarioHarness({
        startMs: TEN_AM_SHANGHAI,
        agents: [bloatedAgent("A", "antigravity", bloated, 2)],
        initialDiagnostics: [diagnosticRow("pi", "ready")],
        wireReadinessHook: true,
      });

      try {
        await h.coordinator.reconcile();
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        h.setOffsetSec(5);
        await h.pushDiagnostics(
          finalState === "absent"
            ? [diagnosticRow("pi", "ready")]
            : [
                diagnosticRow("pi", "ready"),
                diagnosticRow("antigravity", "not_installed"),
              ],
          false,
        );

        h.setOffsetSec(30);
        await h.coordinator.reconcile();
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        h.setOffsetSec(60);
        await h.coordinator.reconcile();
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
        expect(h.peer.dispatches).toHaveLength(0);

        for (let sec = 90; sec <= 3_600; sec += 30) {
          h.setOffsetSec(sec);
          await h.coordinator.reconcile();
        }
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
        expect(h.peer.dispatches).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it("(6c) stuck/timed-out diagnostics backfill falls back to recordFailed and bounded cooldown after sync timeout", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [bloatedAgent("A", "antigravity", bloated, 2)],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      wireReadinessHook: true,
    });

    try {
      await h.coordinator.reconcile();
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(11_000);
      expect(
        h.gateway.modelInvokeAvailability(COMPUTER_ID, "antigravity"),
      ).toEqual({ status: "unknown" });

      h.setOffsetSec(60);
      await h.coordinator.reconcile();
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);

      for (let sec = 90; sec <= 3_600; sec += 30) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
      expect(h.peer.dispatches).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it("(6d) real post-dispatch execution failure still triggers recordFailed and 6h cooldown without spinning", async () => {
    const bloated = makeSyntheticBloatedMemory(220);
    const h = await createScenarioHarness({
      startMs: TEN_AM_SHANGHAI,
      agents: [bloatedAgent("A", "antigravity", bloated, 2)],
      initialDiagnostics: [diagnosticRow("pi", "ready")],
      wireReadinessHook: true,
      answer: () => ({
        outcome: "runtime_unavailable",
        reason: "Upstream Antigravity execution failed after dispatch",
      }),
    });

    try {
      await h.coordinator.reconcile();
      expect(h.peer.dispatches).toHaveLength(0);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

      h.setOffsetSec(4);
      await h.pushDiagnostics(
        [diagnosticRow("pi", "ready"), diagnosticRow("antigravity", "ready")],
        true,
      );
      await h.flushMicrotasks();
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);

      for (let sec = 30; sec <= 3_600; sec += 30) {
        h.setOffsetSec(sec);
        await h.coordinator.reconcile();
      }
      expect(h.dispatchOffsetsSec("A")).toEqual([4]);
      expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
    } finally {
      await h.cleanup();
    }
  });
});
