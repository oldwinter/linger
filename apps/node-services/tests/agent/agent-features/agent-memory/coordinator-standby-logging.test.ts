import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentMemoryCoordinator,
  type AgentMemoryHost,
} from "../../../../src/agent/agent-features/agent-memory/coordinator.js";
import type { MemoryClient } from "../../../../src/agent/agent-features/agent-memory/client.js";
import {
  createAgentLogger,
  setAgentLogOptions,
} from "../../../../src/agent/observability/agent-log.js";
import type { TeamHubRuntimeStateClient } from "../../../../src/agent/executor/teamhub-runtime-state-client.js";
import {
  LOCAL_MODEL_STANDBY_MESSAGE,
  ModelCallError,
  type ModelCall,
} from "../../../../src/runtime-model-call.js";

const OWNER = { tenantId: "tenant-1", ownerActorId: "owner-1" };

function buildCoordinator(errorToThrow: unknown) {
  let nowMs = 1_000_000;
  const committed: unknown[] = [];
  const host: AgentMemoryHost = {
    getGhost: vi.fn(
      async () =>
        ({
          runtime: {
            type: "local",
            model: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "pi",
            },
          },
        }) as never,
    ),
    inspectDebugContextHistory: vi.fn(
      async () =>
        ({
          status: "available",
          snapshot: {
            id: "snap-1",
            threadId: "thread-1",
            tailState: "clean",
            recordCount: 1,
          },
          records: [
            {
              ordinal: 0,
              category: "message",
              role: "user",
              nativeRecord: { text: "Remember my favorite editor is Neovim." },
            },
          ],
        }) as never,
    ),
  };
  const runtimeState = {
    listContexts: vi.fn(async () => [
      {
        context_key: "agent:A:meta:room:1",
        ref: { agent_id: "A", kind: "meta", room_id: "1" },
        next_input_sequence: "1",
      },
    ]),
    getWorkState: vi.fn(async () => ({ has_pending_work: false })),
  } as unknown as TeamHubRuntimeStateClient;
  let doc = {
    revision: 1,
    memory: "",
    summary: "",
    sessions: {},
    cursors: {},
    pending: {
      stage: "extract" as const,
      prompt: JSON.stringify({
        source_context: "agent:A:meta:room:1",
        previous: null,
        records: [],
      }),
      source_key: "src-1",
      thread_id: "thread-1",
      through: 0,
    },
  };
  const memory: MemoryClient = {
    read: vi.fn(async () => doc as never),
    commit: vi.fn(async (_agentId, next) => {
      committed.push(next);
      doc = { ...doc, ...(next as Record<string, unknown>) };
      return doc as never;
    }),
  };
  const modelCall: ModelCall = {
    call: vi.fn(async () => {
      throw errorToThrow;
    }),
    text: vi.fn(async () => {
      throw errorToThrow;
    }),
    workspace: vi.fn(async () => {
      throw errorToThrow;
    }),
    chain: vi.fn(async () => {
      throw errorToThrow;
    }),
    contextWindow: vi.fn(async () => 32_768),
  };
  const logger = createAgentLogger({ component: "agent-memory" });
  const coordinator = new AgentMemoryCoordinator({
    host,
    runtimeState,
    memory,
    modelCall,
    logger,
    now: () => nowMs,
  });
  return {
    coordinator,
    modelCall,
    committed,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("AgentMemoryCoordinator structured error logging and standby deferral (Issue #944)", () => {
  const previousLevel = process.env.AGENT_LOG_LEVEL;

  afterEach(() => {
    if (previousLevel === undefined) delete process.env.AGENT_LOG_LEVEL;
    else process.env.AGENT_LOG_LEVEL = previousLevel;
    setAgentLogOptions();
    vi.restoreAllMocks();
  });

  it("logs raw ModelCallError objects without degrading to NonErrorThrown", async () => {
    process.env.AGENT_LOG_LEVEL = "info";
    setAgentLogOptions({ format: "json", content: "metadata" });
    const warnLines: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      warnLines.push(String(line));
    });

    const failure = new ModelCallError(
      "computer_offline",
      "The owner's Local Computer is offline",
    );
    const h = buildCoordinator(failure);
    try {
      await h.coordinator.wake("A");
    } finally {
      await h.coordinator.close();
    }

    expect(warnLines).toHaveLength(1);
    const parsed = JSON.parse(warnLines[0]!) as {
      level: string;
      event: string;
      agentId: string;
      error: { name: string; reason: string; frames?: string };
    };
    expect(parsed.level).toBe("warn");
    expect(parsed.event).toBe("agent_memory.reconcile_failed");
    expect(parsed.agentId).toBe("A");
    expect(parsed.error.name).toBe("ModelCallError");
    expect(parsed.error.name).not.toBe("NonErrorThrown");
    expect(parsed.error.reason).toContain("offline");
    expect(parsed.error.frames).toBeTruthy();
  });

  it("defers local_model_standby at info level with structured Error, backs off, and preserves stage attempt budget", async () => {
    process.env.AGENT_LOG_LEVEL = "info";
    setAgentLogOptions({ format: "json", content: "metadata" });
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      infoLines.push(String(line));
    });
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
      warnLines.push(String(line));
    });

    const standbyError = new ModelCallError(
      "local_model_standby",
      `${LOCAL_MODEL_STANDBY_MESSAGE}: Local model is on standby`,
      { failureCode: "local_model_standby" },
    );
    const h = buildCoordinator(standbyError);
    try {
      await h.coordinator.wake("A");
      // Second wake within the 60s backoff window is skipped cleanly.
      h.advance(30_000);
      await h.coordinator.wake("A");
    } finally {
      await h.coordinator.close();
    }

    expect(h.modelCall.call).toHaveBeenCalledTimes(1);
    expect(h.committed).toHaveLength(0);
    expect(warnLines).toHaveLength(0);
    expect(infoLines).toHaveLength(1);
    const parsed = JSON.parse(infoLines[0]!) as {
      level: string;
      event: string;
      agentId: string;
      error: { name: string; reason: string };
    };
    expect(parsed.level).toBe("info");
    expect(parsed.event).toBe("agent_memory.reconcile_deferred_standby");
    expect(parsed.agentId).toBe("A");
    expect(parsed.error.name).toBe("ModelCallError");
    expect(parsed.error.reason).toContain("standby");
  });
});
