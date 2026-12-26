import { describe, expect, it, vi } from "vitest";
import type { RunnerHello } from "@linger/wire-contracts/runner-gateway/types";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

import {
  hello,
  contextHello,
  authenticatedPrincipal,
  RecordingPeer,
  deferred,
  assignmentFence,
  defaultAgentPlacement,
  localContextViewIdentity,
  acknowledgeEnsuredAgent,
  acceptReadyConnection,
  placeAgent,
  runTarget,
  contextRunTarget,
  sequenceIds,
} from "./runner-gateway-fixtures.js";

const ownerPlacement = {
  type: "local" as const,
  computerId: "runner-local",
  tenantId: "tenant-acme",
  ownerActorId: "actor-alice",
  runtimeType: "codex" as const,
  workspaceGrantId: "grant-owner",
  assignmentRevision: 1,
};

describe("RunnerGateway", () => {
  const options = {
    placement: ownerPlacement,
    modelId: "codex-default",
    agentId: "agent-reviewer",
  };

  it("removes a deleted Agent's Runner from its connected Computer", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      contextHello(),
      defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
    );
    const removal = gateway.finalizeDeletedLocalAgentRunner("agent-reviewer");
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.remove",
        agent_id: "agent-reviewer",
        runner_revision: 2,
      }),
    );
    const remove = peer.sent.at(-1);
    if (remove?.type !== "agent_runner.remove")
      throw new Error("Expected agent_runner.remove");
    await connection.receive({
      type: "agent_runner.state",
      state: "removed",
      protocol_version: remove.protocol_version,
      command_id: remove.command_id,
      runner_id: remove.runner_id,
      ...assignmentFence(remove),
      tenant_id: remove.tenant_id,
      agent_id: remove.agent_id,
      connection_epoch: remove.connection_epoch,
      runner_revision: remove.runner_revision,
    });
    await removal;
    await expect(
      gateway.startOperation(contextRunTarget(localContextViewIdentity())),
    ).rejects.toThrow("Agent Runner desired state is not ready");
    connection.disconnect();
  });

  it.each(["disconnect", "replace"])(
    "releases an Agent while the old ensure send is blocked on %s",
    async (mode) => {
      const gateway = createTestRunnerGateway({ createId: sequenceIds() });
      const peer = new RecordingPeer();
      const old = await gateway.acceptConnection(
        authenticatedPrincipal(),
        contextHello(),
        peer,
      );
      const send = deferred<void>();
      const sending = deferred<void>();
      vi.spyOn(peer, "send").mockImplementationOnce(async (command) => {
        peer.sent.push(command);
        sending.resolve();
        await send.promise;
      });
      const stale = gateway.ensureReadyLocalAgentRunner(options);
      const rejected = expect(stale).rejects.toThrow(/disconnected/);
      await sending.promise;
      if (mode === "disconnect") old.disconnect();
      const next = new RecordingPeer();
      const current = await gateway.acceptConnection(
        authenticatedPrincipal(),
        contextHello(),
        next,
      );
      try {
        const retry = gateway.ensureReadyLocalAgentRunner(options);
        await vi.waitFor(() =>
          expect(next.sent.at(-1)?.type).toBe("agent_runner.ensure"),
        );
        await rejected;
        send.resolve();
        await expect(acknowledgeEnsuredAgent(old, peer)).rejects.toThrow();
        expect(() =>
          gateway.readReadyLocalAgentRunnerRevision(options),
        ).toThrow();
        await acknowledgeEnsuredAgent(current, next);
        await expect(retry).resolves.toBe(2);
      } finally {
        send.resolve();
        current.disconnect();
      }
    },
  );

  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

  const replaceDuringHandshake = async (
    stage: "runner.welcome" | "runtime.registration.snapshot",
    ready: boolean,
  ) => {
    const gateway = createTestRunnerGateway({
      createId: sequenceIds(),
      agentRunnerReadyTimeoutMs: 1_000,
    });
    const oldPeer = new RecordingPeer();
    const old = await gateway.acceptConnection(
      authenticatedPrincipal(),
      contextHello(),
      oldPeer,
    );
    const initial = gateway.ensureReadyLocalAgentRunner(options);
    await nextTurn();
    expect(oldPeer.sent.at(-1)).toMatchObject({
      type: "agent_runner.ensure",
      runner_revision: 1,
    });
    if (ready) {
      await acknowledgeEnsuredAgent(old, oldPeer);
      await expect(initial).resolves.toBe(1);
    }
    placeAgent(
      gateway,
      defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
    );
    const peer = new RecordingPeer();
    const blocked = deferred<void>();
    const send = deferred<void>();
    const record = peer.send.bind(peer);
    vi.spyOn(peer, "send").mockImplementation(async (command) => {
      await record(command);
      if (command.type === stage) {
        blocked.resolve();
        await send.promise;
      }
    });
    const retired = ready
      ? undefined
      : expect(initial).rejects.toThrow(/disconnected/);
    const accepting = gateway.acceptConnection(
      authenticatedPrincipal(),
      contextHello(),
      peer,
    );
    await blocked.promise;
    await retired;
    return { gateway, old, oldPeer, peer, send, accepting };
  };

  it.each([
    ["runner.welcome", false],
    ["runner.welcome", true],
    ["runtime.registration.snapshot", true],
  ] as const)(
    "waits for the replacement revision during %s (old ready: %s)",
    async (stage, ready) => {
      const { gateway, old, oldPeer, peer, send, accepting } =
        await replaceDuringHandshake(stage, ready);
      const settled = vi.fn();
      const retry = gateway.ensureReadyLocalAgentRunner(options);
      void retry.then(settled, settled);
      try {
        await nextTurn();
        expect(settled).not.toHaveBeenCalled();
        expect(() =>
          gateway.readReadyLocalAgentRunnerRevision(options),
        ).toThrow();
        expect(peer.sent.map(({ type }) => type)).toEqual(["runner.welcome"]);
        send.resolve();
        const current = await accepting;
        expect(peer.sent.at(-1)).toMatchObject({
          type: "agent_runner.ensure",
          runner_revision: 2,
        });
        await expect(acknowledgeEnsuredAgent(old, oldPeer)).rejects.toThrow();
        await nextTurn();
        expect(settled).not.toHaveBeenCalled();
        await acknowledgeEnsuredAgent(current, peer);
        await nextTurn();
        expect(settled).toHaveBeenCalledExactlyOnceWith(2);
        await expect(retry).resolves.toBe(2);
        expect(gateway.readReadyLocalAgentRunnerRevision(options)).toBe(2);
      } finally {
        send.resolve();
        await accepting.catch(() => undefined);
        gateway.close();
      }
    },
  );

  it.each(["abort", "failure", "close"])(
    "releases the Agent on %s during the replacement handshake",
    async (mode) => {
      const { gateway, peer, send, accepting } = await replaceDuringHandshake(
        "runner.welcome",
        true,
      );
      const controller = new AbortController();
      const result = vi.fn();
      const retry = gateway.ensureReadyLocalAgentRunner({
        ...options,
        signal: controller.signal,
      });
      void retry.then(result, result);
      try {
        await nextTurn();
        expect(result).not.toHaveBeenCalled();
        if (mode === "abort") controller.abort();
        else if (mode === "failure") {
          send.reject(new Error("welcome failed"));
          await expect(accepting).rejects.toThrow("welcome failed");
        } else gateway.close();
        await nextTurn();
        expect(result).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            name:
              mode === "abort"
                ? "AbortError"
                : "LocalAgentRunnerReadinessError",
          }),
        );
        await gateway.noteAgentPlacement(
          options.agentId,
          ownerPlacement.computerId,
        );
        if (mode === "abort") {
          const next = gateway.ensureReadyLocalAgentRunner(options);
          send.resolve();
          const current = await accepting;
          await acknowledgeEnsuredAgent(current, peer);
          await expect(next).resolves.toBe(2);
        }
      } finally {
        send.resolve();
        await accepting.catch(() => undefined);
        gateway.close();
      }
    },
  );

  it.each(["welcome", "acknowledgement"])(
    "uses one readiness deadline while blocked on %s",
    async (stage) => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      });
      try {
        const { gateway, peer, send, accepting } = await replaceDuringHandshake(
          "runner.welcome",
          true,
        );
        try {
          const settled = vi.fn();
          void gateway
            .ensureReadyLocalAgentRunner(options)
            .then(settled, settled);
          await nextTurn();
          await vi.advanceTimersByTimeAsync(750);
          if (stage === "acknowledgement") {
            send.resolve();
            await accepting;
            await nextTurn();
          }
          await vi.advanceTimersByTimeAsync(249);
          expect(settled).not.toHaveBeenCalled();
          if (stage === "acknowledgement") {
            // The readiness budget starts after the diagnostics and handshake
            // waits, so acknowledgement receives the full one-second budget.
            await vi.advanceTimersByTimeAsync(9_000);
          }
          await vi.advanceTimersByTimeAsync(1);
          expect(settled).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: "LocalAgentRunnerReadinessError" }),
          );
          send.resolve();
          await acknowledgeEnsuredAgent(await accepting, peer);
          await expect(
            gateway.ensureReadyLocalAgentRunner(options),
          ).resolves.toBe(2);
          expect(settled).toHaveBeenCalledTimes(1);
        } finally {
          send.resolve();
          await accepting.catch(() => undefined);
          gateway.close();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("releases an acknowledged ensure even when its send callback is still pending", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const old = await gateway.acceptConnection(
      authenticatedPrincipal(),
      contextHello(),
      peer,
    );
    const send = deferred<void>();
    vi.spyOn(peer, "send").mockImplementationOnce(async (command) => {
      peer.sent.push(command);
      await send.promise;
    });
    const settled = vi.fn();
    const first = gateway.ensureReadyLocalAgentRunner(options);
    void first.then(settled, settled);
    try {
      await nextTurn();
      await acknowledgeEnsuredAgent(old, peer);
      await nextTurn();
      expect(settled).toHaveBeenCalledExactlyOnceWith(1);
      await expect(first).resolves.toBe(1);
      const next = new RecordingPeer();
      const current = await gateway.acceptConnection(
        authenticatedPrincipal(),
        contextHello(),
        next,
      );
      const retry = gateway.ensureReadyLocalAgentRunner(options);
      await nextTurn();
      send.reject(new Error("old send failed late"));
      await nextTurn();
      await acknowledgeEnsuredAgent(current, next);
      await expect(retry).resolves.toBe(2);
    } finally {
      send.resolve();
      gateway.close();
    }
  });

  it("reuses a confirmed ready Runner without another ensure", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      contextHello(),
      peer,
    );
    const first = gateway.ensureReadyLocalAgentRunner(options);
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)?.type).toBe("agent_runner.ensure"),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(first).resolves.toBe(1);

    const sent = peer.sent.length;
    await expect(gateway.ensureReadyLocalAgentRunner(options)).resolves.toBe(1);
    expect(peer.sent).toHaveLength(sent);
    connection.disconnect();
  });

  it("keeps Computer reconciliation and healthy Runners available after a scoped Runner failure", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const bad = defaultAgentPlacement({ workspaceGrantId: "grant-owner" });
    const good = defaultAgentPlacement({
      agentId: "agent-healthy",
      workspaceGrantId: "grant-owner",
    });
    placeAgent(gateway, bad);
    placeAgent(gateway, good);
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      contextHello(),
      peer,
    );
    for (const command of [...peer.sent]) {
      if (command.type !== "agent_runner.ensure") continue;
      const identity = {
        protocol_version: command.protocol_version,
        command_id: command.command_id,
        runner_id: command.runner_id,
        tenant_id: command.tenant_id,
        ...assignmentFence(command),
        agent_id: command.agent_id,
        connection_epoch: command.connection_epoch,
        runner_revision: command.runner_revision,
      };
      await connection.receive(
        command.agent_id === bad.agentId
          ? {
              ...identity,
              type: "agent_runner.state",
              state: "failed",
              error: {
                code: "AGENT_RUNNER_FAILED",
                message: "Agent Runner lifecycle failed",
                retryable: false,
              },
            }
          : {
              ...identity,
              type: "agent_runner.state",
              state: "ready",
              runner_pid: 100,
            },
      );
    }
    expect(peer.closed).toEqual([]);
    const requirement = {
      type: "local" as const,
      computerId: bad.computerId,
      tenantId: bad.tenantId,
      ownerActorId: "actor-alice",
      runtimeType: "codex" as const,
      workspaceGrantId: bad.workspaceGrantId,
      assignmentRevision: 1,
    };
    await expect(
      gateway.ensureReadyLocalAgentRunner({
        placement: requirement,
        modelId: "codex-default",
        agentId: good.agentId,
      }),
    ).resolves.toBe(1);
    await expect(
      gateway.startOperation({
        ...runTarget(),
        ownerActorId: "actor-alice",
        workspaceGrantId: "grant-owner",
      }),
    ).rejects.toThrow("Agent Runner desired state is not ready");
    // The failed Runner is retried under a newer revision, not reused.
    const retry = gateway.ensureReadyLocalAgentRunner({
      placement: requirement,
      modelId: "codex-default",
      agentId: bad.agentId,
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: bad.agentId,
        runner_revision: 2,
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(retry).resolves.toBe(2);
    connection.disconnect();
  });

  it("keeps a Computer offline until desired Agent Runners reconcile", async () => {
    const gateway = createTestRunnerGateway();
    placeAgent(gateway, defaultAgentPlacement());
    const peer = new RecordingPeer();
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        workspace_grants: [
          {
            grant_id: "grant-repo",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      peer,
    );

    expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(false);
    await connection.receive({
      type: "runner.heartbeat",
      protocol_version: "2",
      runner_id: "runner-local",
      sent_at: "2026-07-29T00:00:01.000Z",
      active_operation_ids: [],
    });
    expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(false);

    await acknowledgeEnsuredAgent(connection, peer);
    expect(gateway.isLocalComputerExecutionReady("runner-local")).toBe(true);
  });

  it("keeps a ready Agent available while another Agent Runner reconciles", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const placement = defaultAgentPlacement({
      workspaceGrantId: "grant-owner",
    });
    const peer = new RecordingPeer();
    await acceptReadyConnection(gateway, peer, contextHello(), placement);
    const context = localContextViewIdentity();

    const second = gateway.ensureReadyLocalAgentRunner({
      placement: ownerPlacement,
      modelId: "codex-default",
      agentId: "agent-second",
    });
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        agent_id: "agent-second",
      }),
    );

    await expect(
      gateway.startOperation(contextRunTarget(context)),
    ).resolves.toBeDefined();
    void second.catch(() => undefined);
  });

  it("uses the selected Computer Runtime model and reasoning catalog", async () => {
    const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 1_000 });
    const peer = new RecordingPeer();
    const diagnostics = runtimeDiagnostics().map((diagnostic) =>
      diagnostic.type === "codex"
        ? {
            ...diagnostic,
            models: [
              {
                id: "gpt-5.6",
                label: "GPT-5.6",
                allowed_reasoning_effort: ["medium", "high"] as const,
                default_reasoning_effort: "medium" as const,
              },
            ],
          }
        : { ...diagnostic, models: [] },
    ) as unknown as RunnerHello["runtime_diagnostics"];
    const connection = await gateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtime_diagnostics: diagnostics,
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Linger workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      peer,
    );
    expect(
      gateway.requireLocalPlacement(
        {
          type: "local",
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          runtimeType: "codex",
          workspaceGrantId: "grant-owner",
          assignmentRevision: 1,
        },
        "gpt-5.6",
        "ultra",
      ),
    ).toMatchObject({
      id: "gpt-5.6",
    });

    const options = {
      placement: {
        type: "local" as const,
        computerId: "runner-local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "codex" as const,
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
      agentId: "agent-reviewer",
      modelId: "gpt-5.6",
      reasoningEffort: "high" as const,
    };
    const ensuring = gateway.ensureReadyLocalAgentRunner(options);
    await vi.waitFor(() =>
      expect(peer.sent.at(-1)).toMatchObject({
        type: "agent_runner.ensure",
        runtime: {
          type: "codex",
          model: "gpt-5.6",
          reasoning_effort: "high",
        },
      }),
    );
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(ensuring).resolves.toBe(1);
    connection.disconnect();
  });
});
