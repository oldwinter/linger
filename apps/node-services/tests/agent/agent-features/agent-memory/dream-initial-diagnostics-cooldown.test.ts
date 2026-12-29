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
const TEN_AM = new Date("2026-12-29T10:00:00+08:00").getTime();
const TWO_FIFTY_EIGHT_AM = new Date("2026-12-29T02:58:00+08:00").getTime();
const BLOATED_MEMORY = [
  "## Synthetic Memories",
  "",
  ...Array.from(
    { length: 220 },
    (_, i) =>
      `- 2026-12-${String((i % 28) + 1).padStart(2, "0")} fact-${String(i).padStart(3, "0")}: unique durable record payload ${"k".repeat(120)}`,
  ),
  "",
].join("\n");

const META_CONTEXT_A = encodeExecutionContextRef({
  kind: "meta",
  agentId: "A",
  roomId: "room-A",
});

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

const PI_ONLY = (): RunnerHello["runtime_diagnostics"] => [
  diagnosticRow("pi", "ready"),
];
const PI_AND_AGY = (): RunnerHello["runtime_diagnostics"] => [
  diagnosticRow("pi", "ready"),
  diagnosticRow("antigravity", "ready"),
];
const scanRange = (startSec: number, endSec: number, stepSec = 30): number[] =>
  Array.from(
    { length: Math.floor((endSec - startSec) / stepSec) + 1 },
    (_, i) => startSec + i * stepSec,
  );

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
    if (envelope.type !== "execute" || envelope.kind !== "model_invoke") return;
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
  revision = 5,
): AgentSetup => ({
  agentId,
  ghostRuntimeType,
  document: {
    revision,
    summary: `Summary for ${agentId}`,
    memory: BLOATED_MEMORY,
    sessions: {},
    cursors: {},
  },
});

const explicitAgyOverride = (agentId = "A"): ModelPlacement[] => [
  {
    ...OWNER,
    agentId,
    computerId: COMPUTER_ID,
    runtimeType: "pi",
    workloadOverrides: {
      agent_memory: { computerId: COMPUTER_ID, runtimeType: "antigravity" },
    },
  },
];

interface ScenarioHarnessOptions {
  readonly startMs?: number;
  readonly agents: readonly AgentSetup[];
  readonly initialDiagnostics?: RunnerHello["runtime_diagnostics"];
  readonly initialPendingFrame?: boolean;
  readonly ownerPlacements?: readonly ModelPlacement[];
  readonly wireReadinessHook?: boolean;
  readonly initialRuntimeDiagnosticsSyncTimeoutMs?: number;
  readonly answer?: (command: ModelInvoke) => MockInvokeReply;
}

async function createScenarioHarness(options: ScenarioHarnessOptions) {
  const startMs = options.startMs ?? TEN_AM;
  vi.useFakeTimers();
  vi.setSystemTime(startMs);

  const initialDiagnostics = options.initialDiagnostics ?? PI_ONLY();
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
  const peer = new AutoAnsweringPeer(
    () => Date.now(),
    options.answer ??
      (() => ({
        outcome: "completed" as const,
        text: JSON.stringify({
          summary: "Dream compact summary",
          edits: [],
          ops: [],
        }),
      })),
  );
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
      sent_at: new Date(startMs).toISOString(),
      capacity: 4,
      runtimes: initialDiagnostics
        .filter((row) => row.status === "ready")
        .map((row) => row.type),
      runtime_diagnostics: initialDiagnostics,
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
    await pushDiagnostics(initialDiagnostics, true);
  }

  const documents = new Map<string, MemoryDocument>(
    options.agents.map((a) => [a.agentId, structuredClone(a.document)]),
  );
  const ghostByAgent = new Map<string, LocalRuntimeType>(
    options.agents.map((a) => [a.agentId, a.ghostRuntimeType]),
  );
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
      return runtimeType
        ? {
            runtime: {
              type: "local",
              placement: { ...OWNER, computerId: COMPUTER_ID, runtimeType },
            },
          }
        : null;
    }),
    inspectDebugContextHistory: vi.fn(),
  } as unknown as AgentMemoryHost;
  const runtimeState = {
    listContexts: async (id?: string) =>
      (id ? [id] : options.agents.map((a) => a.agentId)).map((agentId) => ({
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
      })),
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

  const setOffsetSec = (sec: number): void => {
    vi.setSystemTime(startMs + sec * 1_000);
  };
  const flushMicrotasks = async (rounds = 64): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };
  const pushAt = async (
    sec: number,
    rows: RunnerHello["runtime_diagnostics"],
    pending: boolean,
  ): Promise<void> => {
    setOffsetSec(sec);
    await pushDiagnostics(rows, pending);
  };
  const scanAt = async (offsetsSec: readonly number[]): Promise<void> => {
    for (const sec of offsetsSec) {
      setOffsetSec(sec);
      await coordinator.reconcile();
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
    flushMicrotasks,
    pushAt,
    scanAt,
    dispatchOffsetsSec: (agentId?: string) =>
      peer.dispatches
        .filter((d) => (agentId ? d.command.agent_id === agentId : true))
        .map((d) => (d.atMs - startMs) / 1_000),
    cleanup: async () => {
      unsubscribeReady();
      await coordinator.close();
      modelCall.close();
      gateway.close();
    },
  };
}

type ScenarioHarness = Awaited<ReturnType<typeof createScenarioHarness>>;

async function withHarness(
  options: ScenarioHarnessOptions,
  body: (h: ScenarioHarness) => Promise<void>,
): Promise<void> {
  const h = await createScenarioHarness(options);
  try {
    await body(h);
  } finally {
    await h.cleanup();
  }
}

describe("Dream over-budget cooldown during initial runtime diagnostics pending (#3233)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("(1a) explicit antigravity target defers at t=0 without recordFailed, dispatches once at t=4s on readiness, ignores duplicate readiness, and obeys 6h cooldown thereafter", async () => {
    expect(inspectMemoryMetrics(BLOATED_MEMORY).isBloated).toBe(true);
    await withHarness(
      {
        agents: [bloatedAgent("A", "pi")],
        ownerPlacements: explicitAgyOverride("A"),
      },
      async (h) => {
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

        // t = 4s: antigravity ready; in-flight duplicate readiness must not double-dispatch.
        await h.pushAt(4, PI_AND_AGY(), true);
        h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.peer.dispatches[0]!.command.runtime_type).toBe("antigravity");

        // t = 5s: backfill completes + post-completion duplicate readiness must not double-dispatch.
        await h.pushAt(5, PI_AND_AGY(), false);
        h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
        h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);

        await h.scanAt([30, 60, 90, 3_600, 21_570, 21_600]);
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);

        await h.scanAt([4 + DREAM_BLOAT_COOLDOWN_MS / 1_000]);
        expect(h.dispatchOffsetsSec("A")).toEqual([4, 21_604]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      },
    );
  });

  it("(1b) explicit antigravity target recovers on scan at t=60s (not 21,600s) even without readiness notifications", async () => {
    await withHarness(
      {
        agents: [bloatedAgent("A", "pi")],
        ownerPlacements: explicitAgyOverride("A"),
        wireReadinessHook: false,
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.peer.dispatches).toHaveLength(0);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.pushAt(5, PI_AND_AGY(), false);
        await h.scanAt([30, 60, 90, 120]);
        expect(h.dispatchOffsetsSec("A")).toEqual([60]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      },
    );
  });

  it("(2) implicit antigravity placement with no Claude/Codex fallback recovers once without 6h cooldown or spurious background failure", async () => {
    await withHarness(
      {
        agents: [bloatedAgent("A", "antigravity", 7)],
        ownerPlacements: [
          {
            ...OWNER,
            agentId: "A",
            agentActorId: "agent-actor-A",
            computerId: COMPUTER_ID,
            runtimeType: "antigravity",
          },
        ],
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.peer.dispatches).toHaveLength(0);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
        expect(h.backgroundOutcomes).toHaveLength(0);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.peer.dispatches[0]!.command.runtime_type).toBe("antigravity");

        await h.pushAt(5, PI_AND_AGY(), false);
        h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["antigravity"]);
        await h.flushMicrotasks();
        await h.scanAt([30, 60, 90]);
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      },
    );
  });

  it("(3) control: initially ready antigravity dispatches at t=0 and obeys normal 6h (21,600s) cooldown while memory stays over budget", async () => {
    await withHarness(
      {
        agents: [bloatedAgent("A", "antigravity", 3)],
        initialDiagnostics: PI_AND_AGY(),
        initialPendingFrame: false,
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.dispatchOffsetsSec("A")).toEqual([0]);

        await h.scanAt([30, 60, 3_600, 10_800, 21_570]);
        expect(h.dispatchOffsetsSec("A")).toEqual([0]);

        await h.scanAt([21_600]);
        expect(h.dispatchOffsetsSec("A")).toEqual([0, 21_600]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      },
    );
  });

  it("(4a) pending extract checkpoint preserves attempt=1 across initial-diagnostics deferral and recovers cleanly once ready", async () => {
    await withHarness(
      {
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
                  source_context: META_CONTEXT_A,
                  previous: null,
                  records: [
                    {
                      ordinal: 0,
                      category: "message",
                      nativeRecord: {
                        role: "user",
                        text: "Remember lantern-42",
                      },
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
        answer: () => ({
          outcome: "completed",
          text: JSON.stringify({
            session_summary: "Lantern release note",
            raw_memory: "- Release code is lantern-42",
          }),
        }),
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.peer.dispatches).toHaveLength(0);
        expect(h.memory.commit).not.toHaveBeenCalled();
        expect(h.documents.get("A")!.pending?.attempt).toBe(1);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.documents.get("A")!.pending).toBeUndefined();
        expect(
          h.documents.get("A")!.sessions["source-a"]?.raw_memory,
        ).toContain("lantern-42");
        expect(h.documents.get("A")!.cursors["source-a"]).toEqual({
          thread_id: "thread-1",
          through: 0,
        });
      },
    );
  });

  it("(4b) pending consolidate checkpoint preserves attempt=1 across initial-diagnostics deferral and recovers cleanly once ready", async () => {
    await withHarness(
      {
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
                  context_key: META_CONTEXT_A,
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
                      context_key: META_CONTEXT_A,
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
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.peer.dispatches).toHaveLength(0);
        expect(h.memory.commit).not.toHaveBeenCalled();
        expect(h.documents.get("A")!.pending?.attempt).toBe(1);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.documents.get("A")!.pending).toBeUndefined();
        expect(h.documents.get("A")!.memory).toContain("lantern-42");
        expect(h.documents.get("A")!.sessions["source-a"]?.raw_memory).toBe("");
      },
    );
  });

  it("(5a) 02:58 deferral recovery before 03:00 deduplicates across the 03:00 daily-schedule boundary without double dispatch even when memory stays bloated after commit", async () => {
    await withHarness(
      {
        startMs: TWO_FIFTY_EIGHT_AM,
        agents: [bloatedAgent("A", "antigravity", 9)],
        answer: (command) => {
          const { annotated_memory } = JSON.parse(command.input) as {
            annotated_memory: string;
          };
          const refs = [
            ...annotated_memory.matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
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
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.peer.dispatches).toHaveLength(0);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.documents.get("A")!.revision).toBe(10);
        expect(
          inspectMemoryMetrics(h.documents.get("A")!.memory).isBloated,
        ).toBe(true);

        await h.pushAt(5, PI_AND_AGY(), false);
        await h.scanAt([30, 60, 90, 120, 150, 180, 300]);
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      },
    );
  });

  it("(5b) deferral crossing 03:00 recovers once as daily_schedule and does not double-dispatch over_budget at 03:00:30", async () => {
    await withHarness(
      {
        startMs: new Date("2026-12-29T02:59:58+08:00").getTime(),
        agents: [bloatedAgent("A", "antigravity", 9)],
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.peer.dispatches).toHaveLength(0);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.coordinator.lastDreamSummary("A")?.reason).toBe(
          "daily_schedule",
        );

        await h.pushAt(5, PI_AND_AGY(), false);
        await h.scanAt([32, 62, 92, 302]);
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);
      },
    );
  });

  it("(6a) isolation: already-ready sibling runtime (pi) dispatches at t=0 without waiting on pending antigravity", async () => {
    await withHarness(
      {
        agents: [
          bloatedAgent("A", "antigravity", 1),
          bloatedAgent("B", "pi", 1),
        ],
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.dispatchOffsetsSec("B")).toEqual([0]);
        expect(h.dispatchOffsetsSec("A")).toEqual([]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        h.coordinator.notifyRuntimeReady(COMPUTER_ID, ["pi"]);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([]);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.dispatchOffsetsSec("B")).toEqual([0]);
      },
    );
  });

  it.each(["absent", "not_installed"] as const)(
    "(6b) permanent unavailability (%s) after runtime_diagnostics_pending=false engages recordFailed and 6h cooldown without spinning",
    async (finalState) => {
      await withHarness(
        { agents: [bloatedAgent("A", "antigravity", 2)] },
        async (h) => {
          await h.coordinator.reconcile();
          expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

          await h.pushAt(
            5,
            finalState === "absent"
              ? PI_ONLY()
              : [
                  diagnosticRow("pi", "ready"),
                  diagnosticRow("antigravity", "not_installed"),
                ],
            false,
          );
          await h.scanAt([30]);
          expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

          await h.scanAt([60]);
          expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
          expect(h.peer.dispatches).toHaveLength(0);

          await h.scanAt(scanRange(90, 3_600));
          expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
          expect(h.peer.dispatches).toHaveLength(0);
        },
      );
    },
  );

  it("(6c) stuck/timed-out diagnostics backfill falls back to recordFailed and bounded cooldown after sync timeout", async () => {
    await withHarness(
      {
        agents: [bloatedAgent("A", "antigravity", 2)],
        initialRuntimeDiagnosticsSyncTimeoutMs: 10_000,
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        await vi.advanceTimersByTimeAsync(11_000);
        expect(
          h.gateway.modelInvokeAvailability(COMPUTER_ID, "antigravity"),
        ).toEqual({ status: "unknown" });

        await h.scanAt([60]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);

        await h.scanAt(scanRange(90, 3_600));
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
        expect(h.peer.dispatches).toHaveLength(0);
      },
    );
  });

  it("(6d) real post-dispatch execution failure still triggers recordFailed and 6h cooldown without spinning", async () => {
    await withHarness(
      {
        agents: [bloatedAgent("A", "antigravity", 2)],
        answer: () => ({
          outcome: "runtime_unavailable",
          reason: "Upstream Antigravity execution failed after dispatch",
        }),
      },
      async (h) => {
        await h.coordinator.reconcile();
        expect(h.peer.dispatches).toHaveLength(0);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(0);

        await h.pushAt(4, PI_AND_AGY(), true);
        await h.flushMicrotasks();
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);

        await h.scanAt(scanRange(30, 3_600));
        expect(h.dispatchOffsetsSec("A")).toEqual([4]);
        expect(h.recordFailedSpy).toHaveBeenCalledTimes(1);
      },
    );
  });
});
