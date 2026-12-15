import { describe, expect, it, vi } from "vitest";
import { createLocalContextRuntimeBackend } from "../../../src/agent/executor/local-backend.js";
import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import {
  RunnerGatewayError,
  RunnerGatewayProtocolError,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createTestRunnerGateway,
  testRegistrationId,
} from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

import {
  hello,
  contextHello,
  authenticatedPrincipal,
  RecordingPeer,
  defaultAgentPlacement,
  localContextViewIdentity,
  acceptReadyConnection,
  sequenceIds,
} from "./runner-gateway-fixtures.js";

describe("RunnerGateway", () => {
  it("reads the ready revision without changing stale assignments or placement", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      contextHello(),
      defaultAgentPlacement({
        assignmentRevision: 2,
        workspaceGrantId: "grant-owner",
      }),
    );
    const options = {
      agentId: "agent-reviewer",
      modelId: "codex-default",
      placement: {
        type: "local" as const,
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        runtimeType: "codex" as const,
        workspaceGrantId: "grant-owner",
        assignmentRevision: 2,
      },
    };
    try {
      const sent = structuredClone(peer.sent);
      const revision = gateway.readReadyLocalAgentRunnerRevision(options);
      expect(revision).toBeGreaterThan(0);
      expect(() =>
        gateway.readReadyLocalAgentRunnerRevision({
          ...options,
          placement: { ...options.placement, assignmentRevision: 1 },
        }),
      ).toThrow("assignment");
      expect(() =>
        gateway.readReadyLocalAgentRunnerRevision({
          ...options,
          placement: { ...options.placement, workspaceGrantId: "old-grant" },
        }),
      ).toThrow();
      expect(() =>
        gateway.readReadyLocalAgentRunnerRevision({
          ...options,
          placement: { ...options.placement, computerId: "old-computer" },
        }),
      ).toThrow();
      expect(gateway.readReadyLocalAgentRunnerRevision(options)).toBe(revision);
      expect(peer.sent).toEqual(sent);
    } finally {
      connection.disconnect();
    }
    expect(() => gateway.readReadyLocalAgentRunnerRevision(options)).toThrow();
  });

  it("fails only the inspection whose result violates the Runner contract", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const greeting = hello();
    const connection = await acceptReadyConnection(gateway, peer, {
      ...greeting,
    });
    try {
      const pending = gateway.inspectDetachedLocalHistory({
        placement: {
          type: "local",
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          runtimeType: "codex",
          workspaceGrantId: "grant-repo",
          assignmentRevision: 1,
        },
        agentId: "agent-reviewer",
        executionContextKey: "context-detached",
        runtimeInstanceId: "context-detached",
        request: {
          runtime: { type: "codex" },
          session: { threadId: "thread-1" },
        },
      });
      await vi.waitFor(() =>
        expect(peer.sent.at(-1)).toMatchObject({
          type: "execute",
          kind: "debug_history",
        }),
      );
      const command = peer.sent.at(-1);
      if (command?.type !== "execute" || command?.kind !== "debug_history")
        throw new Error("Missing inspection");
      connection.receiveInvalidDebugInspection("inspection-unknown");
      connection.receiveInvalidDebugInspection(command.command_id);
      const error = await pending.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(RunnerGatewayError);
      expect(error).not.toBeInstanceOf(RunnerGatewayProtocolError);
      expect(peer.closed).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("reads detached History without Context preparation or execution admission", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const greeting = hello();
    const connection = await acceptReadyConnection(gateway, peer, {
      ...greeting,
    });
    const history = gateway.inspectDetachedLocalHistory({
      placement: {
        type: "local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        computerId: "runner-local",
        runtimeType: "codex",
        workspaceGrantId: "grant-repo",
        assignmentRevision: 1,
      },
      agentId: "agent-reviewer",
      executionContextKey: "context-detached",
      runtimeInstanceId: "context-detached",
      request: {
        runtime: { type: "codex" },
        session: { threadId: "thread-1" },
      },
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "execute",
        kind: "debug_history",
      }),
    );
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "execute",
        kind: "debug_history",
      }),
    );
    const command = peer.sent.at(-1);
    if (command?.type !== "execute" || command?.kind !== "debug_history")
      throw new Error("Missing debug command");
    expect(command).toMatchObject({ detached_history: true });
    expect(command).not.toHaveProperty("view_digest");
    expect(peer.sent.some((item) => item.type === "operation.start")).toBe(
      false,
    );
    const { request: _request, ...identity } = command;
    await connection.receive({
      ...identity,
      type: "executed",
      kind: "debug_history",
      result: {
        status: "unavailable",
        provider_kind: "codex",
        reason: "missing",
        instructions: {
          status: "unavailable",
          source: "codex_rollout",
          reason: "missing",
          blocks: [],
        },
        records: [],
      },
    });
    expect(await history).toMatchObject({
      status: "unavailable",
    });
  });

  it("reads detached History for a cold Context without an in-process Runner identity", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const greeting = hello();
    // No Agent Runner placement: this Agent Service process has never materialized
    // the Context, so it holds no Agent Runner desired state to quote.
    await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...greeting,
      },
      peer,
    );
    void gateway
      .inspectDetachedLocalHistory({
        placement: {
          type: "local",
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          runtimeType: "codex",
          workspaceGrantId: "grant-repo",
          assignmentRevision: 1,
        },
        agentId: "agent-reviewer",
        executionContextKey: "context-cold",
        runtimeInstanceId: "context-cold",
        request: {
          runtime: { type: "codex" },
          session: { threadId: "thread-1" },
        },
      })
      .catch(() => undefined);

    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "execute",
        kind: "debug_history",
      }),
    );
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "execute",
        kind: "debug_history",
      }),
    );
    const command = peer.sent.at(-1);
    if (command?.type !== "execute" || command?.kind !== "debug_history")
      throw new Error("Missing debug command");
    expect(command).toMatchObject({
      detached_history: true,
      execution_context_key: "context-cold",
    });
    // The Runner identity is all-or-nothing: the Runner authorizes this read
    // from its own ready Assignment instead of reconciling a partial one.
    expect(command).not.toHaveProperty("registration_id");
    expect(command).not.toHaveProperty("assignment_revision");
    expect(command).not.toHaveProperty("runner_revision");
  });

  it("binds Debug inspection to the Context View it names", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const placement = defaultAgentPlacement({
      workspaceGrantId: "grant-owner",
    });
    const peer = new RecordingPeer();
    const value = contextHello();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      value,
      placement,
    );
    const context = localContextViewIdentity();

    const inspecting = gateway.inspectLocalContext({
      context,
      request: {
        runtime: { type: "codex", model: "gpt-test" },
        session: { threadId: "thread-debug" },
        cursor: "cursor-debug",
        limit: 50,
      },
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "execute",
        kind: "debug_history",
      }),
    );
    const command = peer.sent.at(-1);
    if (command?.type !== "execute" || command?.kind !== "debug_history") {
      throw new Error("Expected debug.inspect");
    }
    expect(command).toMatchObject({
      view_digest: context.viewDigest,
      request: {
        session: { threadId: "thread-debug" },
        cursor: "cursor-debug",
        limit: 50,
      },
    });
    const { request: _request, ...identity } = command;
    await connection.receive({
      ...identity,
      type: "executed",
      kind: "debug_history",
      result: {
        status: "available",
        provider_kind: "codex",
        source: "codex_rollout",
        snapshot: {
          id: "snapshot-debug",
          thread_id: "thread-debug",
          captured_at: "2026-08-24T12:00:00.000Z",
          record_count: 0,
          tail_state: "clean",
        },
        instructions: {
          status: "unavailable",
          source: "codex_rollout",
          reason: "none",
          blocks: [],
        },
        records: [],
      },
    });

    await expect(inspecting).resolves.toEqual({
      status: "available",
      provider_kind: "codex",
      source: "codex_rollout",
      snapshot: {
        id: "snapshot-debug",
        thread_id: "thread-debug",
        captured_at: "2026-08-24T12:00:00.000Z",
        record_count: 0,
        tail_state: "clean",
      },
      instructions: {
        status: "unavailable",
        source: "codex_rollout",
        reason: "none",
        blocks: [],
      },
      records: [],
    });
  });

  it("gates detached Antigravity history on 0.67.0+ and accepts antigravity_transcript responses", async () => {
    const legacyGateway = createTestRunnerGateway({ createId: sequenceIds() });
    const legacyPeer = new RecordingPeer();
    const legacyConnection = await acceptReadyConnection(
      legacyGateway,
      legacyPeer,
      {
        ...hello(),
        daemon_version: "0.66.0",
        runtimes: ["codex", "antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
      },
    );
    try {
      expect(
        legacyGateway.canReadDetachedHistory("runner-local", "antigravity"),
      ).toBe(false);
    } finally {
      legacyConnection.disconnect();
    }

    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(gateway, peer, {
      ...hello(),
      daemon_version: "0.67.0",
      runtimes: ["codex", "antigravity"],
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["codex", "antigravity"],
      }),
    });
    try {
      expect(
        gateway.canReadDetachedHistory("runner-local", "antigravity"),
      ).toBe(true);
      const history = gateway.inspectDetachedLocalHistory({
        placement: {
          type: "local",
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          runtimeType: "antigravity",
          workspaceGrantId: "grant-repo",
          assignmentRevision: 1,
        },
        agentId: "agent-reviewer",
        executionContextKey: "context-agy",
        runtimeInstanceId: "context-agy",
        request: {
          runtime: { type: "antigravity" },
          session: { threadId: "conv-agy-1" },
        },
      });
      await vi.waitFor(() =>
        expect(peer.sent.at(-1)).toMatchObject({
          type: "execute",
          kind: "debug_history",
        }),
      );
      const command = peer.sent.at(-1);
      if (command?.type !== "execute" || command?.kind !== "debug_history")
        throw new Error("Missing debug command");
      const { request: _request, ...identity } = command;
      await connection.receive({
        ...identity,
        type: "executed",
        kind: "debug_history",
        result: {
          status: "available",
          provider_kind: "antigravity",
          source: "antigravity_transcript",
          snapshot: {
            id: "snapshot-agy",
            thread_id: "conv-agy-1",
            captured_at: "2026-11-20T10:00:00.000Z",
            record_count: 1,
            tail_state: "clean",
          },
          instructions: {
            status: "unavailable",
            source: "antigravity_transcript",
            reason: "instructions_unavailable",
            blocks: [],
          },
          records: [
            {
              ordinal: 0,
              turn_id: "step-0",
              category: "message",
              native_type: "USER_INPUT",
              role: "user",
              native_record: { type: "USER_INPUT", content: "hello" },
              redacted_fields: [],
            },
          ],
        },
      });
      await expect(history).resolves.toMatchObject({
        status: "available",
        provider_kind: "antigravity",
        source: "antigravity_transcript",
        records: [{ ordinal: 0, native_type: "USER_INPUT" }],
      });
    } finally {
      connection.disconnect();
    }
  });

  it("supports warm detached inspectLocalContext with verified Runner identity and no view_digest", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const placement = defaultAgentPlacement({
      workspaceGrantId: "grant-owner",
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      contextHello(),
      placement,
    );
    const context = localContextViewIdentity();

    try {
      // Stale runner revision or mismatched grant must fail closed before send.
      await expect(
        gateway.inspectLocalContext({
          context: { ...context, runnerRevision: context.runnerRevision + 1 },
          detachedHistory: true,
          request: {
            runtime: { type: "codex", model: "gpt-test" },
            session: { threadId: "thread-debug" },
          },
        }),
      ).rejects.toBeInstanceOf(RunnerGatewayError);
      await expect(
        gateway.inspectLocalContext({
          context: { ...context, workspaceGrantId: "grant-other" },
          detachedHistory: true,
          request: {
            runtime: { type: "codex", model: "gpt-test" },
            session: { threadId: "thread-debug" },
          },
        }),
      ).rejects.toBeInstanceOf(RunnerGatewayError);
      expect(
        peer.sent.some(
          (item) => item.type === "execute" && item.kind === "debug_history",
        ),
      ).toBe(false);

      const inspecting = gateway.inspectLocalContext({
        context,
        detachedHistory: true,
        request: {
          runtime: { type: "codex", model: "gpt-test" },
          session: { threadId: "thread-debug" },
          limit: 25,
        },
      });
      await vi.waitFor(() =>
        expect(peer.sent.at(-1)).toMatchObject({
          type: "execute",
          kind: "debug_history",
        }),
      );
      const command = peer.sent.at(-1);
      if (command?.type !== "execute" || command?.kind !== "debug_history") {
        throw new Error("Expected warm detached debug_history command");
      }
      expect(command).toMatchObject({
        detached_history: true,
        registration_id: placement.registrationId,
        assignment_revision: placement.assignmentRevision,
        runner_revision: context.runnerRevision,
        workspace_grant_id: context.workspaceGrantId,
      });
      expect(command).not.toHaveProperty("view_digest");

      const { request: _request, ...identity } = command;
      await connection.receive({
        ...identity,
        type: "executed",
        kind: "debug_history",
        result: {
          status: "available",
          provider_kind: "codex",
          source: "codex_rollout",
          snapshot: {
            id: "snapshot-warm",
            thread_id: "thread-debug",
            captured_at: "2026-12-15T03:11:56.000Z",
            record_count: 1,
            tail_state: "clean",
          },
          instructions: {
            status: "unavailable",
            source: "codex_rollout",
            reason: "none",
            blocks: [],
          },
          records: [
            {
              ordinal: 0,
              turn_id: "turn-1",
              category: "message",
              native_type: "user_message",
              role: "user",
              native_record: { text: "hello" },
              redacted_fields: [],
            },
          ],
        },
      });

      await expect(inspecting).resolves.toMatchObject({
        status: "available",
        source: "codex_rollout",
        records: [{ ordinal: 0, native_type: "user_message" }],
      });
    } finally {
      connection.disconnect();
    }
  });

  it("reads active Local Context history via warm detached command after activation without materializing Context View", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const placement = defaultAgentPlacement({
      workspaceGrantId: "grant-owner",
      registrationId: testRegistrationId("antigravity"),
      runtime: { type: "antigravity", model: "antigravity-default" },
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        daemon_version: "0.82.0",
        runtimes: ["codex", "antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
      },
      placement,
    );

    const ref = {
      kind: "meta" as const,
      agentId: placement.agentId,
      roomId: "room-upgrade",
    };
    const contextKey = encodeExecutionContextRef(ref);
    let viewDigest = "a".repeat(64);
    const contextViewContent = {
      snapshot: vi.fn(async () => ({
        viewDigest,
        byteSummary: { totalBytes: 128, skillBytes: 64, inlineBytes: 64 },
        release: vi.fn(),
      })),
    };
    const backend = createLocalContextRuntimeBackend({
      gateway,
      contextViewContent: contextViewContent as never,
      mcpRelay: { register: vi.fn(() => []), rebind: vi.fn(), revoke: vi.fn() },
    });

    const logger = {
      log: vi.fn(),
      child() {
        return logger;
      },
    };
    const activation = await backend.activate({
      ref,
      tenantId: placement.tenantId,
      actorId: "actor-agent",
      runtimeInstanceKey: contextKey,
      viewPlan: { ref, contextKey, mappings: [] },
      agent: { name: "Maintained Agent", instructions: "Help." },
      runtime: {
        type: "local",
        model: "antigravity-default",
        placement: {
          type: "local",
          tenantId: placement.tenantId,
          ownerActorId: "actor-alice",
          computerId: placement.computerId,
          runtimeType: "antigravity",
          workspaceGrantId: placement.workspaceGrantId,
          assignmentRevision: placement.assignmentRevision,
        },
      },
      resources: { skills: [], mcpServers: [] },
      logger,
      signal: new AbortController().signal,
    });

    try {
      // Simulate maintenance/upgrade view change computed locally without any
      // prepare:provider or operation.start sent to the Daemon.
      viewDigest = "b".repeat(64);
      await activation.synchronize({ ref, contextKey, mappings: [] });

      const pending = activation.provider.inspectHistory!(
        { threadId: "conv-after-upgrade" },
        { limit: 200 },
      );
      await vi.waitFor(() =>
        expect(peer.sent.at(-1)).toMatchObject({
          type: "execute",
          kind: "debug_history",
        }),
      );
      const command = peer.sent.at(-1);
      if (command?.type !== "execute" || command?.kind !== "debug_history") {
        throw new Error("Expected debug_history command");
      }
      expect(command).toMatchObject({
        detached_history: true,
        tenant_id: placement.tenantId,
        agent_id: placement.agentId,
        registration_id: placement.registrationId,
        assignment_revision: placement.assignmentRevision,
        workspace_grant_id: placement.workspaceGrantId,
        execution_context_key: contextKey,
        request: {
          runtime: { type: "antigravity", model: "antigravity-default" },
          session: { threadId: "conv-after-upgrade" },
          limit: 200,
        },
      });
      expect(command.runner_revision).toBeGreaterThan(0);
      expect(command).not.toHaveProperty("view_digest");
      expect(
        peer.sent.some(
          (item) => item.type === "prepare" || item.type === "operation.start",
        ),
      ).toBe(false);

      const { request: _request, ...identity } = command;
      await connection.receive({
        ...identity,
        type: "executed",
        kind: "debug_history",
        result: {
          status: "available",
          provider_kind: "antigravity",
          source: "antigravity_transcript",
          snapshot: {
            id: "snapshot-upgrade",
            thread_id: "conv-after-upgrade",
            captured_at: "2026-12-15T03:39:13.000Z",
            record_count: 1,
            tail_state: "clean",
          },
          instructions: {
            status: "unavailable",
            source: "antigravity_transcript",
            reason: "instructions_unavailable",
            blocks: [],
          },
          records: [
            {
              ordinal: 0,
              turn_id: "step-0",
              category: "message",
              native_type: "USER_INPUT",
              role: "user",
              native_record: { type: "USER_INPUT", content: "remember this" },
              redacted_fields: [],
            },
          ],
        },
      });

      await expect(pending).resolves.toMatchObject({
        status: "available",
        providerKind: "antigravity",
        source: "antigravity_transcript",
        records: [{ ordinal: 0, nativeType: "USER_INPUT" }],
      });
    } finally {
      await activation.deactivate();
      connection.disconnect();
    }
  });
});
