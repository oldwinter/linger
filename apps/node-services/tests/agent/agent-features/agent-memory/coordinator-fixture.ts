import { vi } from "vitest";
import {
  AgentMemoryCoordinator,
  type AgentMemoryHost,
} from "../../../../src/agent/agent-features/agent-memory/coordinator.js";
import type {
  MemoryClient,
  MemoryDocument,
} from "../../../../src/agent/agent-features/agent-memory/client.js";
import { encodeExecutionContextRef } from "../../../../src/agent/executor/context-ref.js";
import {
  ModelCallError,
  type ModelCall,
  type ModelCallRequest,
} from "../../../../src/runtime-model-call.js";
import { type TeamHubRuntimeStateClient } from "../../../../src/agent/executor/teamhub-runtime-state-client.js";
import { modelCallPolicies } from "../../../../src/model-tasks.js";
import { stubModelCall } from "../../../model-call-stub.js";

export const OWNER = { tenantId: "tenant-1", ownerActorId: "owner-1" };
export const ATTEMPTS = modelCallPolicies.agent_memory.attempts;

export const stageOf = (request: ModelCallRequest) =>
  request.schemaName === "memory_extract" ? "extract" : "consolidate";

export const validOutput = (request: ModelCallRequest) =>
  stageOf(request) === "extract"
    ? {
        session_summary: "Orchard release is lantern-482",
        raw_memory: "release code lantern-482",
      }
    : {
        summary: "Orchard release",
        edits: [
          {
            op: (
              JSON.parse(request.input) as { memory_sections: string[] }
            ).memory_sections.includes("Releases")
              ? "replace"
              : "add",
            heading: "Releases",
            content: "Release code: lantern-482",
          },
        ],
      };

export function fixture(
  options: {
    ghostRuntime?: unknown;
    ghost?: unknown;
    canReadHistory?: (computerId: string, runtimeType: string) => boolean;
    contextWindow?: () => number | undefined;
    inputSequence?: string;
  } = {},
) {
  const clock = { now: 0 };
  const documents = new Map<string, MemoryDocument>();
  let inputSequence = options.inputSequence ?? "1";
  const business = (agentId: string) => ({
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
    next_input_sequence: inputSequence,
  });
  // Maintenance needs no Context lifecycle: the fake host has none.
  const host = {
    getGhost: vi.fn(async () =>
      "ghost" in options
        ? options.ghost
        : {
            runtime: options.ghostRuntime ?? {
              type: "local",
              placement: {
                ...OWNER,
                computerId: "computer-1",
                runtimeType: "codex",
              },
            },
          },
    ),
    subscribeTurnTerminals: () => () => {},
    inspectDebugContextHistory: vi.fn(async () => ({
      status: "available",
      snapshot: {
        id: "snapshot",
        threadId: "thread",
        tailState: "clean",
        recordCount: 1,
      },
      records: [
        {
          ordinal: 0,
          category: "message",
          nativeRecord: {
            role: "user",
            text: "Project Orchard uses release code lantern-482.",
          },
        },
      ],
    })),
  } as unknown as AgentMemoryHost;
  const runtimeState = {
    listContexts: async (id?: string) => [business(id ?? "A")],
    getWorkState: vi.fn(async () => ({ has_pending_work: false })),
  } as unknown as TeamHubRuntimeStateClient;
  const memory = {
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
    commit: async (id, document) => {
      if ((documents.get(id)?.revision ?? 0) !== document.revision)
        throw new Error("CAS conflict");
      const next = structuredClone({
        ...document,
        revision: document.revision + 1,
        // PostgreSQL JSONB does not preserve object insertion order.
        sessions: Object.fromEntries(Object.entries(document.sessions).sort()),
      });
      documents.set(id, next);
      return next;
    },
  } satisfies MemoryClient;
  const respond = vi.fn<
    (request: ModelCallRequest) => Promise<Record<string, unknown>>
  >(async (request) => validOutput(request));
  const contextWindow = vi.fn<NonNullable<ModelCall["contextWindow"]>>(
    async () => options.contextWindow?.(),
  );
  // As the call's attempts would: an answer the request's check rejects
  // gets the next attempt, and a thrown failure passes through.
  const modelCall: ModelCall = stubModelCall({
    call: async (request) => {
      for (let attempt = 1; ; attempt += 1) {
        const output = await respond(request);
        const problem = await request.validate?.(output);
        if (problem === undefined) return { output, model: "codex" };
        if (attempt >= ATTEMPTS)
          throw new ModelCallError("invalid_output", problem);
      }
    },
    contextWindow,
  });
  const logger = { log: vi.fn() };
  const coordinator = new AgentMemoryCoordinator({
    host,
    runtimeState,
    logger,
    now: () => clock.now,
    ...(options.canReadHistory
      ? { canReadHistory: options.canReadHistory }
      : {}),
    memory,
    modelCall,
  });
  return {
    coordinator,
    documents,
    memory,
    host,
    runtimeState,
    logger,
    respond,
    contextWindow,
    stages: () => respond.mock.calls.map(([request]) => stageOf(request)),
    receiveInput: () => {
      inputSequence = String(Number(inputSequence) + 1);
    },
    advance: (ms: number) => {
      clock.now += ms;
    },
  };
}
