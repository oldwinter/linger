import { describe, expect, it, vi } from "vitest";

import type {
  OperationResult,
  RunEvent,
} from "@linger/wire-contracts/runner-gateway/types";

import { createLocalContextRuntimeBackend } from "../../../src/agent/executor/local-backend.js";
import type { ContextRuntimeBackendRequest } from "../../../src/agent/executor/activation.js";
import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import type { ContextViewContent } from "../../../src/agent/runner-gateway/context-view-content.js";
import {
  LocalComputerModelError,
  LocalComputerOfflineError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import type {
  AntigravityModelRecoveryBudget,
  RunnerOperation,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import type { LocalRuntimeSettings } from "../../../src/agent/runtime-settings.js";

const CONTEXT_KEY = encodeExecutionContextRef({
  kind: "meta",
  agentId: "agent-1",
  roomId: "room-1",
});

const FIRST = "a".repeat(64);

function requestFixture(): ContextRuntimeBackendRequest<LocalRuntimeSettings> {
  return {
    ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    tenantId: "tenant-1",
    actorId: "actor-1",
    runtimeInstanceKey: CONTEXT_KEY,
    viewPlan: {
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
      contextKey: CONTEXT_KEY,
      mappings: [],
    },
    agent: { name: "Local Agent", instructions: "Be useful." },
    runtime: {
      type: "local",
      model: "codex-default",
      placement: {
        type: "local",
        tenantId: "tenant-1",
        ownerActorId: "owner-1",
        computerId: "computer-1",
        runtimeType: "codex",
        workspaceGrantId: "workspace-1",
        assignmentRevision: 1,
      },
    },
    resources: { skills: [] },
    signal: new AbortController().signal,
    logger: {
      child() {
        return this;
      },
      log() {},
    },
  };
}

function viewContent(...digests: string[]): ContextViewContent {
  return {
    async snapshot() {
      const viewDigest = digests.shift();
      if (!viewDigest) throw new Error("unexpected Context View snapshot");
      return { viewDigest, release: () => undefined };
    },
    publishMedia: () => ({ sha256: "0".repeat(64), release: () => undefined }),
    contentUrl: () => "https://agent.example/v1/context-content/token",
    handle: async () => new Response(null, { status: 404 }),
  };
}

function completedOperation(
  result: OperationResult,
  events: readonly RunEvent[] = [],
): RunnerOperation {
  return {
    operationId: "operation-1",
    events: {
      async *[Symbol.asyncIterator]() {
        yield* events;
      },
    },
    result: Promise.resolve(result),
    input: async () => ({ turnId: "turn-1" }),
    cancel: async () => undefined,
  };
}

describe("Local Context Runtime backend Antigravity recovery and gateway forwarding", () => {
  it("reuses cold-start budget through first-turn resolveInstructionTier into startOperation without double-waiting", async () => {
    let modelOffered = false;
    const seenBudgets: Array<AntigravityModelRecoveryBudget | undefined> = [];
    const recoverAntigravityModelCatalog = vi.fn(
      async (options: { readonly budget?: AntigravityModelRecoveryBudget }) => {
        if (options.budget?.consumed) {
          return false;
        }
        if (options.budget) {
          options.budget.consumed = true;
        }
        modelOffered = true;
        return true;
      },
    );
    const backend = createLocalContextRuntimeBackend({
      gateway: {
        requireLocalPlacement: () => {
          if (!modelOffered) {
            throw new LocalComputerModelError("antigravity", "gemini-4-neon");
          }
          return {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            contextWindow: 1_000_000,
          };
        },
        recoverAntigravityModelCatalog,
        ensureReadyLocalAgentRunner: async () => 7,
        readReadyLocalAgentRunnerRevision: () => 7,
        async startOperation(target) {
          seenBudgets.push(target.antigravityModelRecoveryBudget);
          return completedOperation(
            {
              type: "run",
              final_response: "done",
              session: { threadId: "thread-1" },
            },
            [
              {
                type: "run.started",
                turn_id: "turn-1",
                session: { threadId: "thread-1" },
              },
              {
                type: "message.delta",
                message_id: "message-1",
                delta: "done",
              },
              { type: "run.completed" },
            ],
          );
        },
      },
      contextViewContent: viewContent(FIRST),
      mcpRelay: { register: vi.fn(() => []), rebind: vi.fn(), revoke: vi.fn() },
    });

    const sharedSignal = new AbortController().signal;
    const baseReq = requestFixture();
    const agyRuntime: LocalRuntimeSettings = {
      type: "local",
      model: "gemini-4-neon",
      placement: {
        ...baseReq.runtime.placement,
        runtimeType: "antigravity",
      },
    };
    await backend.preflight?.({
      ref: baseReq.ref,
      runtime: agyRuntime,
      signal: sharedSignal,
    });
    expect(recoverAntigravityModelCatalog).toHaveBeenCalledTimes(1);

    const activation = await backend.activate({
      ...baseReq,
      runtime: agyRuntime,
      signal: sharedSignal,
    });
    try {
      // First-turn prepareNextRun sees healthy catalog and MUST NOT replace
      // the already-consumed cold-start budget before startOperation runs.
      const firstTier = await activation.resolveInstructionTier?.(
        new AbortController().signal,
      );
      expect(firstTier).toBe("compact");
      const session = await activation.provider.createSession(
        activation.sessionSpec,
      );
      activation.setActiveRunContext({ runId: "run-1", sourceInboxIds: [] });
      const run = await activation.provider.startRun(
        session,
        { type: "text", text: "hello" },
        { runContext: { executionRunRef: "run-1", sourceInboxIds: [] } },
      );
      await run.wait();
      activation.setActiveRunContext(null);
      expect(seenBudgets[0]?.consumed).toBe(true);
      expect(recoverAntigravityModelCatalog).toHaveBeenCalledTimes(1);
    } finally {
      await activation.deactivate();
    }
  });

  it.each(["codex", "antigravity"] as const)(
    "forwards awaitLocalComputerReconnect on %s during capacity acquisition and offline retry",
    async (runtimeType) => {
      const reconnectCalls: string[] = [];
      let capacityAttempts = 0;
      const backend = createLocalContextRuntimeBackend({
        gateway: {
          requireLocalPlacement: (_placement, modelId) => ({
            id: modelId,
            label: modelId,
            contextWindow: 128_000,
          }),
          ensureReadyLocalAgentRunner: async () => 7,
          readReadyLocalAgentRunnerRevision: () => 7,
          async awaitLocalComputerReconnect(computerId) {
            reconnectCalls.push(computerId);
          },
          async acquireOperationCapacity() {
            capacityAttempts += 1;
            if (capacityAttempts === 1) {
              throw new LocalComputerOfflineError();
            }
            return { id: "permit-1", release: vi.fn() };
          },
          async startOperation() {
            return completedOperation(
              {
                type: "run",
                final_response: "done",
                session: { threadId: "thread-1" },
              },
              [
                {
                  type: "run.started",
                  turn_id: "turn-1",
                  session: { threadId: "thread-1" },
                },
                { type: "run.completed" },
              ],
            );
          },
        },
        contextViewContent: viewContent(FIRST),
        mcpRelay: {
          register: vi.fn(() => []),
          rebind: vi.fn(),
          revoke: vi.fn(),
        },
      });

      const base = requestFixture();
      const activation = await backend.activate({
        ...base,
        runtime: {
          ...base.runtime,
          placement: {
            ...base.runtime.placement,
            runtimeType,
          },
        },
      });
      try {
        const release = await activation.provider.acquireRunCapacity!(
          new AbortController().signal,
        );
        release();
        expect(capacityAttempts).toBe(2);
        expect(reconnectCalls).toEqual(["computer-1", "computer-1"]);
      } finally {
        await activation.deactivate();
      }
    },
  );

  it("never invokes Antigravity model recovery for non-Antigravity runtimes", async () => {
    const recoverAntigravityModelCatalog = vi.fn(async () => true);
    let throwMissing = true;
    const backend = createLocalContextRuntimeBackend({
      gateway: {
        requireLocalPlacement: (_placement, modelId) => {
          if (throwMissing) {
            throw new LocalComputerModelError("codex", modelId);
          }
          return {
            id: modelId,
            label: "Codex default",
            contextWindow: 128_000,
          };
        },
        recoverAntigravityModelCatalog,
        ensureReadyLocalAgentRunner: async () => 7,
        readReadyLocalAgentRunnerRevision: () => 7,
        async startOperation() {
          return completedOperation({
            type: "run",
            final_response: "done",
            session: { threadId: "thread-1" },
          });
        },
      },
      contextViewContent: viewContent(FIRST),
      mcpRelay: { register: vi.fn(() => []), rebind: vi.fn(), revoke: vi.fn() },
    });

    const req = requestFixture();
    await expect(
      backend.preflight?.({
        ref: req.ref,
        runtime: req.runtime,
        signal: req.signal,
      }),
    ).rejects.toBeInstanceOf(LocalComputerModelError);
    expect(recoverAntigravityModelCatalog).not.toHaveBeenCalled();

    throwMissing = false;
    const activation = await backend.activate(req);
    try {
      throwMissing = true;
      await expect(
        activation.resolveInstructionTier?.(new AbortController().signal),
      ).rejects.toBeInstanceOf(LocalComputerModelError);
      expect(recoverAntigravityModelCatalog).not.toHaveBeenCalled();
    } finally {
      await activation.deactivate();
    }
  });
});
