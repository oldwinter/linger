import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import type { Ghost } from "../../executor/ghost.js";
import type { TeamHubRuntimeStateClient } from "../../executor/teamhub-runtime-state-client.js";
import type { LocalRuntimeSettings } from "../../runtime-settings.js";
import type { ModelCall } from "../../../runtime-model-call.js";
import type { MemoryClient, MemoryDocument } from "./client.js";
import { AgentMemoryCoordinator, type AgentMemoryHost } from "./coordinator.js";

type Act =
  | { op: "recordRun" }
  | { op: "reconcile" }
  | { op: "wake" }
  | { op: "resolveRead"; id: number }
  | { op: "resolveModelCall"; id: number }
  | { op: "rejectModelCall"; id: number }
  | { op: "advance"; ms: number };

interface Reply {
  op: string;
  detail?: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingRead {
  readonly id: number;
  readonly deferred: Deferred<MemoryDocument>;
  settled: boolean;
}

interface PendingModel {
  readonly id: number;
  readonly stage: "extract" | "consolidate";
  readonly deferred: Deferred<Record<string, unknown>>;
  settled: boolean;
}

interface Snap {
  readonly pendingReads: number;
  readonly pendingModels: number;
  readonly waitingCandidateCount: number;
  readonly wakeSettledCount: number;
  readonly wakeSettledWithUnconsolidatedCandidates: boolean;
  readonly consolidateCalls: number;
  readonly extractCalls: number;
}

const AGENT_ID = "agent-1";

class MemoryCoordHarness {
  readonly coordinator: AgentMemoryCoordinator;
  nowMs = 1_700_000_000_000;
  nextReadId = 1;
  nextModelId = 1;
  readonly reads: PendingRead[] = [];
  readonly models: PendingModel[] = [];
  consolidateCalls = 0;
  extractCalls = 0;
  wakeSettledCount = 0;
  wakeSettledWithUnconsolidatedCandidates = false;
  document: MemoryDocument;

  constructor() {
    this.document = {
      revision: 1,
      summary: "initial",
      memory: "## Notes\n- fact",
      cursors: {},
      sessions: {
        "sess-1": {
          context_key: "ctx:meta:agent-1:room-1",
          thread_id: "thread-1",
          through: 1,
          summary: "discussed project",
          raw_memory: "- user prefers dark mode",
          updated_revision: 1,
        },
      },
    };

    const ghost = {
      runtime: {
        placement: {
          tenantId: "t1",
          ownerActorId: "u1",
          computerId: "c1",
          runtimeType: "codex",
        },
        model: "gpt-5",
      },
    } as unknown as Readonly<Ghost<LocalRuntimeSettings>>;

    const hostApi: AgentMemoryHost = {
      getGhost: async () => ghost,
      inspectDebugContextHistory: async () =>
        ({
          status: "available",
          providerKind: "codex",
          source: { kind: "codex" },
          snapshot: {
            id: "snap-1",
            threadId: "thread-1",
            tailState: "clean",
          },
          instructions: { source: "none" },
          records: [],
        }) as unknown as Awaited<
          ReturnType<AgentMemoryHost["inspectDebugContextHistory"]>
        >,
    };

    const runtimeState = {
      listContexts: async () => [
        {
          context_key: "ctx:meta:agent-1:room-1",
          ref: { kind: "meta", agent_id: AGENT_ID, room_id: "room-1" },
          next_input_sequence: "0",
          terminal_reason: undefined,
        },
      ],
      getWorkState: async () => ({ has_pending_work: false }),
    } as unknown as TeamHubRuntimeStateClient;

    const memory: MemoryClient = {
      read: () => {
        const deferred = createDeferred<MemoryDocument>();
        this.reads.push({
          id: this.nextReadId++,
          deferred,
          settled: false,
        });
        return deferred.promise;
      },
      commit: async (_agentId, nextDoc) => {
        this.document = {
          ...structuredClone(nextDoc),
          revision: this.document.revision + 1,
        };
        return structuredClone(this.document);
      },
    };

    const modelCall = {
      call: (req: { key: string; input: string }) => {
        const stage =
          req.key.includes("consolidate") || req.input.includes("extractions")
            ? ("consolidate" as const)
            : ("extract" as const);
        if (stage === "consolidate") this.consolidateCalls += 1;
        else this.extractCalls += 1;
        const deferred = createDeferred<Record<string, unknown>>();
        this.models.push({
          id: this.nextModelId++,
          stage,
          deferred,
          settled: false,
        });
        return deferred.promise.then((output: Record<string, unknown>) => ({
          output,
          usage: { input_tokens: 10, output_tokens: 10 },
        }));
      },
    } as unknown as ModelCall;

    this.coordinator = new AgentMemoryCoordinator({
      host: hostApi,
      runtimeState,
      memory,
      modelCall,
      logger: { log: () => undefined },
      now: () => this.nowMs,
    });
  }

  private waitingCandidates(): number {
    return Object.values(this.document.sessions).filter((s) =>
      Boolean(s.raw_memory),
    ).length;
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "recordRun": {
        void this.coordinator.recordRun(AGENT_ID);
        await this.settle();
        return { op: "recordRun" };
      }
      case "reconcile": {
        void this.coordinator.reconcile();
        await this.settle();
        return { op: "reconcile" };
      }
      case "wake": {
        // Contract on AgentMemoryCoordinator.wake():
        // "Extracts and consolidates now, without waiting for Runs or idleness."
        // If no model failure/backoff occurred and there are waiting candidates,
        // when wake() resolves those candidates should have been consolidated.
        const hadCandidatesAtCall = this.waitingCandidates() > 0;
        const failedBefore = this.models.some((m) => m.settled);
        void this.coordinator.wake(AGENT_ID).then(() => {
          this.wakeSettledCount += 1;
          if (
            hadCandidatesAtCall &&
            !failedBefore &&
            this.waitingCandidates() > 0 &&
            this.consolidateCalls === 0
          ) {
            this.wakeSettledWithUnconsolidatedCandidates = true;
          }
        });
        await this.settle();
        return { op: "wake" };
      }
      case "resolveRead": {
        const item = this.reads.find((r) => r.id === a.id && !r.settled);
        if (!item) return { op: "resolveRead", detail: "missing" };
        item.settled = true;
        item.deferred.resolve(structuredClone(this.document));
        await this.settle();
        return { op: "resolveRead" };
      }
      case "resolveModelCall": {
        const item = this.models.find((m) => m.id === a.id && !m.settled);
        if (!item) return { op: "resolveModelCall", detail: "missing" };
        item.settled = true;
        if (item.stage === "consolidate") {
          item.deferred.resolve({
            summary: "consolidated summary",
            edits: [
              {
                op: "append_section",
                heading: "Notes",
                content: "- user prefers dark mode",
              },
            ],
          });
        } else {
          item.deferred.resolve({
            summary: "extracted",
            raw_memory: "- extracted item",
          });
        }
        await this.settle();
        return { op: "resolveModelCall", detail: item.stage };
      }
      case "rejectModelCall": {
        const item = this.models.find((m) => m.id === a.id && !m.settled);
        if (!item) return { op: "rejectModelCall", detail: "missing" };
        item.settled = true;
        item.deferred.reject(new Error("model timeout"));
        await this.settle();
        return { op: "rejectModelCall" };
      }
      case "advance": {
        this.nowMs += a.ms;
        return { op: "advance" };
      }
    }
  }

  observe(): Snap {
    return {
      pendingReads: this.reads.filter((r) => !r.settled).length,
      pendingModels: this.models.filter((m) => !m.settled).length,
      waitingCandidateCount: this.waitingCandidates(),
      wakeSettledCount: this.wakeSettledCount,
      wakeSettledWithUnconsolidatedCandidates:
        this.wakeSettledWithUnconsolidatedCandidates,
      consolidateCalls: this.consolidateCalls,
      extractCalls: this.extractCalls,
    };
  }

  async close(): Promise<void> {
    for (const r of this.reads) {
      if (!r.settled) {
        r.settled = true;
        r.deferred.reject(new Error("closed"));
      }
    }
    for (const m of this.models) {
      if (!m.settled) {
        m.settled = true;
        m.deferred.reject(new Error("closed"));
      }
    }
    await this.coordinator.close();
  }
}

const coordHost = host<MemoryCoordHarness, Act, Reply, Snap>({
  open: () => new MemoryCoordHarness(),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { mc: typeof coordHost }>({
  id: "agent-memory-coordinator",
  maxSteps: 12,
  hosts: { mc: coordHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.mc;
    const out: Choice<Act>[] = [
      choice({ op: "reconcile" }, 3),
      choice({ op: "wake" }, 3),
      choice({ op: "recordRun" }, 2),
      choice({ op: "advance", ms: 60_000 }),
    ];
    for (const r of app.reads) {
      if (!r.settled) {
        out.push(choice({ op: "resolveRead", id: r.id }, 4));
      }
    }
    for (const m of app.models) {
      if (!m.settled) {
        out.push(choice({ op: "resolveModelCall", id: m.id }, 3));
        out.push(choice({ op: "rejectModelCall", id: m.id }));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.mc.send(a);
  },
  check(w) {
    const s = w.snapshots.mc;
    assert(
      !s.wakeSettledWithUnconsolidatedCandidates,
      "wake-consolidates-waiting-candidates",
      "wake() resolved without running consolidation even though candidates were waiting and no model failure occurred",
    );
    expect(s.waitingCandidateCount >= 0, "candidates-non-negative").toEqual(
      true,
    );
  },
});
