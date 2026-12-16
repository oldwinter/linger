import { describe, expect, it, vi } from "vitest";
import { createLocalContextRuntimeBackend } from "../../../src/agent/executor/local-backend.js";
import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import { classifiedRunFailure } from "../../../src/agent/executor/run-failure-classification.js";
import {
  LocalComputerModelError,
  LocalRuntimeAdmissionUnavailableError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { AgentRunnerDesiredStateError } from "../../../src/agent/runner-gateway/agent-runner-desired-state.js";
import { RunnerGatewayError } from "../../../src/agent/runner-gateway/runner-operation.js";
import {
  RunnerWorkspaceGrantReadOnlyError,
  RunnerWorkspaceGrantUnavailableError,
} from "../../../src/agent/runner-gateway/runner-operation-preparation.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  acknowledgeEnsuredAgent,
  contextHello,
  contextRunTarget,
  defaultAgentPlacement,
  localContextViewIdentity,
  RecordingPeer,
  sequenceIds,
} from "./runner-gateway-fixtures.js";

describe("RunnerGateway operation eligibility and placement drift", () => {
  it("throws LocalComputerModelError when the requested model is missing from the Computer catalog", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["pi"],
        runtime_diagnostics: [
          {
            type: "pi",
            status: "ready",
            protocol: "rpc",
            checked_at: "2026-12-14T00:00:00Z",
            models: [
              {
                id: "local/qwen4",
                label: "Qwen4",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "pi", model: "local/qwen4" },
      }),
    );
    const base = contextRunTarget(localContextViewIdentity(), []);
    const missingModelTarget = {
      ...base,
      request: {
        ...base.request,
        runtime: { type: "pi" as const, model: "local/removed-model" },
      },
    };
    await expect(gateway.startOperation(missingModelTarget)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(LocalComputerModelError);
        expect((error as LocalComputerModelError).failure).toEqual({
          code: "model_not_offered",
          runtime_type: "pi",
          detail: "stage=operation_preparation; code=model_not_offered",
        });
        expect((error as Error).message).not.toContain("local/removed-model");
        return true;
      },
    );
  });

  it.each([
    String.raw`D:\Models\private-client\qwen.gguf`,
    "/srv/secret/model.bin",
  ])(
    "never leaks raw local model paths (%s) into public LocalComputerModelError failure.detail or message",
    async (leakyModelId) => {
      const gateway = createTestRunnerGateway({
        heartbeatIntervalMs: 1_000,
        createId: sequenceIds(),
      });
      const peer = new RecordingPeer();
      await acceptReadyConnection(
        gateway,
        peer,
        {
          ...contextHello(),
          runtimes: ["pi"],
          runtime_diagnostics: [
            {
              type: "pi",
              status: "ready",
              protocol: "rpc",
              checked_at: "2026-12-14T00:00:00Z",
              models: [
                {
                  id: "local/qwen4",
                  label: "Qwen4",
                  allowed_reasoning_effort: [],
                },
              ],
            },
          ],
        },
        defaultAgentPlacement({
          workspaceGrantId: "grant-owner",
          runtime: { type: "pi", model: "local/qwen4" },
        }),
      );
      const base = contextRunTarget(localContextViewIdentity(), []);
      const target = {
        ...base,
        request: {
          ...base.request,
          runtime: { type: "pi" as const, model: leakyModelId },
        },
      };
      await expect(gateway.startOperation(target)).rejects.toSatisfy(
        (error: unknown) => {
          expect(error).toBeInstanceOf(LocalComputerModelError);
          const failure = (error as LocalComputerModelError).failure;
          expect(failure).toEqual({
            code: "model_not_offered",
            runtime_type: "pi",
            detail: "stage=operation_preparation; code=model_not_offered",
          });
          for (const forbidden of [
            leakyModelId,
            "private-client",
            "qwen.gguf",
            "secret",
            "model.bin",
          ]) {
            expect(failure.detail ?? "").not.toContain(forbidden);
            expect((error as Error).message).not.toContain(forbidden);
          }
          return true;
        },
      );
    },
  );

  it("throws LocalRuntimeAdmissionUnavailableError with structured diagnostic detail when the Runtime is not ready", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["pi"],
        runtime_diagnostics: [
          {
            type: "pi",
            status: "ready",
            protocol: "rpc",
            checked_at: "2026-12-14T00:00:00Z",
            models: [
              {
                id: "local/qwen4",
                label: "Qwen4",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "pi", model: "local/qwen4" },
      }),
    );

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: 2,
      sent_at: "2026-12-14T00:00:01Z",
      runtime_diagnostics: [
        {
          type: "pi",
          status: "error",
          protocol: "rpc",
          checked_at: "2026-12-14T00:00:01Z",
          models: [],
          error: {
            code: "RUNTIME_DIAGNOSTIC_FAILED",
            message: "probe failed",
          },
        },
      ],
    });

    const base = contextRunTarget(localContextViewIdentity(), []);
    const target = {
      ...base,
      request: {
        ...base.request,
        runtime: { type: "pi" as const, model: "local/qwen4" },
      },
    };
    await expect(gateway.startOperation(target)).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(LocalRuntimeAdmissionUnavailableError);
        expect((error as Error).message).toBe(
          'Local Computer runtime "pi" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
        );
        return true;
      },
    );
  });

  it("detects desired-state drift after runtime diagnostics refresh and recovers once re-ensured", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["pi"],
        runtime_diagnostics: [
          {
            type: "pi",
            status: "ready",
            protocol: "rpc",
            checked_at: "2026-12-14T00:00:00Z",
            models: [
              {
                id: "local/qwen4",
                label: "Qwen4",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "pi", model: "local/qwen4" },
      }),
    );

    const context = localContextViewIdentity();
    const placement = {
      type: "local" as const,
      tenantId: context.tenantId,
      ownerActorId: "actor-alice",
      computerId: context.computerId,
      runtimeType: "pi" as const,
      workspaceGrantId: context.workspaceGrantId,
      assignmentRevision: 1,
    };
    const runnerOptions = {
      placement,
      modelId: "local/qwen4",
      agentId: context.agentId,
    };
    expect(gateway.readReadyLocalAgentRunnerRevision(runnerOptions)).toBe(1);

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: context.computerId,
      revision: 2,
      sent_at: "2026-12-14T00:00:01Z",
      runtime_diagnostics: [
        {
          type: "pi",
          status: "ready",
          protocol: "rpc",
          checked_at: "2026-12-14T00:00:01Z",
          models: [
            {
              id: "local/qwen4",
              label: "Qwen4",
              allowed_reasoning_effort: ["low", "medium"],
              default_reasoning_effort: "medium",
            },
          ],
        },
      ],
    });

    expect(() =>
      gateway.readReadyLocalAgentRunnerRevision(runnerOptions),
    ).toThrow(AgentRunnerDesiredStateError);

    const ensureCommand = [...peer.sent]
      .reverse()
      .find((frame) => frame.type === "agent_runner.ensure");
    if (!ensureCommand || ensureCommand.type !== "agent_runner.ensure") {
      throw new Error("Expected agent_runner.ensure after diagnostics refresh");
    }

    const waitingReady = gateway.ensureReadyLocalAgentRunner(runnerOptions);
    await acknowledgeEnsuredAgent(connection, peer);
    await expect(waitingReady).resolves.toBe(ensureCommand.runner_revision);
    expect(gateway.readReadyLocalAgentRunnerRevision(runnerOptions)).toBe(
      ensureCommand.runner_revision,
    );
  });

  it("distinguishes permanent read-only workspace grant failures from transient computer_unavailable", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        workspace_grants: [
          {
            grant_id: "grant-ro",
            tenant_id: "tenant-acme",
            label: "Read-only Workspace",
            mode: "read-only",
            scope: "bindings",
          },
        ],
        runtimes: ["pi"],
        runtime_diagnostics: [
          {
            type: "pi",
            status: "ready",
            protocol: "rpc",
            checked_at: "2026-12-14T00:00:00Z",
            models: [
              {
                id: "local/qwen4",
                label: "Qwen4",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-ro",
        runtime: { type: "pi", model: "local/qwen4" },
      }),
    );

    const base = contextRunTarget(localContextViewIdentity(), []);
    const readOnlyTarget = {
      ...base,
      workspaceGrantId: "grant-ro",
      request: {
        ...base.request,
        runtime: { type: "pi" as const, model: "local/qwen4" },
      },
    };
    let thrown: unknown;
    try {
      await gateway.startOperation(readOnlyTarget);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RunnerWorkspaceGrantReadOnlyError);
    expect(thrown).toBeInstanceOf(RunnerGatewayError);
    expect(classifiedRunFailure(thrown, "pi")).toEqual({
      code: "execution_failed",
      runtime_type: "pi",
      detail:
        "stage=workspace_authorization; code=workspace_grant_read_only; error=RunnerWorkspaceGrantReadOnlyError",
    });
  });

  it("classifies missing workspace grant as permanent execution_failed (excluded from restartresume)", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["pi"],
        runtime_diagnostics: [
          {
            type: "pi",
            status: "ready",
            protocol: "rpc",
            checked_at: "2026-12-14T00:00:00Z",
            models: [
              {
                id: "local/qwen4",
                label: "Qwen4",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "pi", model: "local/qwen4" },
      }),
    );

    const base = contextRunTarget(localContextViewIdentity(), []);
    const missingGrantTarget = {
      ...base,
      workspaceGrantId: "grant-revoked",
      request: {
        ...base.request,
        runtime: { type: "pi" as const, model: "local/qwen4" },
      },
    };
    let thrown: unknown;
    try {
      await gateway.startOperation(missingGrantTarget);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RunnerWorkspaceGrantUnavailableError);
    expect(thrown).toBeInstanceOf(RunnerGatewayError);
    expect(classifiedRunFailure(thrown, "pi")).toEqual({
      code: "execution_failed",
      runtime_type: "pi",
      detail:
        "stage=workspace_authorization; code=workspace_grant_missing; error=RunnerWorkspaceGrantUnavailableError",
    });
  });

  it("recovers Antigravity startOperation when a stale degraded catalog refreshes to offer the requested model", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 3_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "exhausted-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-neon" },
      }),
    );

    // Account A hits 7-day quota exhaustion and Google degrades its catalog to models=1.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: 2,
      sent_at: "2026-12-16T00:00:01Z",
      runtime_diagnostics: [
        {
          type: "antigravity",
          status: "ready",
          protocol: "acp",
          checked_at: "2026-12-16T00:00:01Z",
          account_email: "exhausted-a@example.com",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ],
    });

    const base = contextRunTarget(localContextViewIdentity(), []);
    const target = {
      ...base,
      request: {
        ...base.request,
        runtime: {
          type: "antigravity" as const,
          model: "gemini-4-neon",
        },
      },
    };
    const permit = await gateway.acquireOperationCapacity(
      target,
      new AbortController().signal,
    );

    let vaultCommands = 0;
    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultCommands += 1;
        // Simulate Daemon pushing refreshed models=2 + Account B diagnostics
        // right after the local account switch completes.
        queueMicrotask(() => {
          void connection.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: envelope.runner_id,
            revision: 3,
            sent_at: "2026-12-16T00:00:02Z",
            runtime_diagnostics: [
              {
                type: "antigravity",
                status: "ready",
                protocol: "acp",
                checked_at: "2026-12-16T00:00:02Z",
                account_email: "healthy-b@example.com",
                models: [
                  {
                    id: "gemini-4-hydrogen",
                    label: "Gemini 4 Hydrogen",
                    allowed_reasoning_effort: [],
                  },
                  {
                    id: "gemini-4-neon",
                    label: "Gemini 4 Neon",
                    allowed_reasoning_effort: [],
                  },
                ],
              },
            ],
          });
        });
      }
      if (envelope.type === "agent_runner.ensure") {
        queueMicrotask(() => {
          void acknowledgeEnsuredAgent(connection, peer);
        });
      }
    };

    const operation = await gateway.startOperation({
      ...target,
      capacityPermit: permit,
    });
    expect(vaultCommands).toBe(1);
    expect(operation.operationId).toBeTruthy();
    expect(
      peer.sent.some(
        (frame) =>
          frame.type === "operation.start" &&
          frame.runtime_type === "antigravity" &&
          frame.request.runtime.model === "gemini-4-neon",
      ),
    ).toBe(true);
    gateway.close();
  });

  it("fails fast with LocalComputerModelError when antigravity_vault confirms the same account still lacks the model", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 5_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "exhausted-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-hydrogen" },
      }),
    );

    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        queueMicrotask(() => {
          void connection.receive({
            type: "executed",
            kind: "antigravity_vault",
            protocol_version: envelope.protocol_version,
            command_id: envelope.command_id,
            runner_id: envelope.runner_id,
            tenant_id: envelope.tenant_id,
            owner_actor_id: envelope.owner_actor_id,
            connection_epoch: envelope.connection_epoch,
            expires_at: envelope.expires_at,
            action: "list",
            outcome: "succeeded",
            snapshot: {
              source: "orca",
              orca_installed: true,
              storage_mode: "orca",
              current_account: {
                present: true,
                email: "exhausted-a@example.com",
                storage_mode: "orca",
              },
              accounts: [],
            },
          });
        });
      }
    };

    const base = contextRunTarget(localContextViewIdentity(), []);
    const target = {
      ...base,
      request: {
        ...base.request,
        runtime: {
          type: "antigravity" as const,
          model: "gemini-4-neon",
        },
      },
    };
    const startedAt = Date.now();
    await expect(gateway.startOperation(target)).rejects.toBeInstanceOf(
      LocalComputerModelError,
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    gateway.close();
  });

  it("terminates old-epoch diagnostics waiters on connection replacement without cross-connection wake or false timeout", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 5_000,
      createId: sequenceIds(),
    });
    const degradedHello = (connectionNonce: string) => ({
      ...contextHello(),
      connection_nonce: connectionNonce,
      runtimes: ["antigravity" as const],
      runtime_diagnostics: [
        {
          type: "antigravity" as const,
          status: "ready" as const,
          protocol: "acp" as const,
          checked_at: "2026-12-16T00:00:00Z",
          account_email: "exhausted-a@example.com",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ] as [
        {
          type: "antigravity";
          status: "ready";
          protocol: "acp";
          checked_at: string;
          account_email: string;
          models: Array<{
            id: string;
            label: string;
            allowed_reasoning_effort: [];
          }>;
        },
      ],
    });
    const peer1 = new RecordingPeer();
    const connection1 = await acceptReadyConnection(
      gateway,
      peer1,
      degradedHello("nonce-1"),
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-hydrogen" },
      }),
    );

    const context = localContextViewIdentity();
    let vaultDispatchedOnPeer1!: () => void;
    const peer1VaultSent = new Promise<void>((resolve) => {
      vaultDispatchedOnPeer1 = resolve;
    });
    const origSend1 = peer1.send.bind(peer1);
    peer1.send = async (envelope) => {
      await origSend1(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultDispatchedOnPeer1();
      }
    };

    const startedAt = Date.now();
    const epoch1Recovery = gateway.recoverAntigravityModelCatalog({
      tenantId: context.tenantId,
      ownerActorId: "actor-alice",
      computerId: context.computerId,
      modelId: "gemini-4-neon",
      agentId: context.agentId,
    });
    await peer1VaultSent;

    // Replace connection epoch 1 with connection epoch 2 BEFORE epoch 1 times out.
    const peer2 = new RecordingPeer();
    const connection2 = await acceptReadyConnection(
      gateway,
      peer2,
      degradedHello("nonce-2"),
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-hydrogen" },
      }),
    );

    // Epoch 1 waiter must settle immediately as false instead of waiting 5s or
    // waking from epoch 2 diagnostics.
    await expect(epoch1Recovery).resolves.toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    // Start a fresh recovery waiter on epoch 2; a late disconnect from epoch 1
    // must NOT cancel epoch 2's waiter.
    let vaultDispatchedOnPeer2!: () => void;
    const peer2VaultSent = new Promise<void>((resolve) => {
      vaultDispatchedOnPeer2 = resolve;
    });
    const origSend2 = peer2.send.bind(peer2);
    peer2.send = async (envelope) => {
      await origSend2(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultDispatchedOnPeer2();
      }
    };
    const epoch2Recovery = gateway.recoverAntigravityModelCatalog({
      tenantId: context.tenantId,
      ownerActorId: "actor-alice",
      computerId: context.computerId,
      modelId: "gemini-4-neon",
      agentId: context.agentId,
    });
    await peer2VaultSent;
    connection1.disconnect();

    await connection2.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: context.computerId,
      revision: 2,
      sent_at: "2026-12-16T00:00:05Z",
      runtime_diagnostics: [
        {
          type: "antigravity",
          status: "ready",
          protocol: "acp",
          checked_at: "2026-12-16T00:00:05Z",
          account_email: "healthy-b@example.com",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ],
    });
    await expect(epoch2Recovery).resolves.toBe(true);
    gateway.close();
  });

  it("waits until same-epoch placement refresh reports agent_runner.ready before retrying startOperation", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 3_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "exhausted-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-neon" },
      }),
    );

    // Degrade catalog to models=1 (gemini-4-neon removed).
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: 2,
      sent_at: "2026-12-16T00:00:01Z",
      runtime_diagnostics: [
        {
          type: "antigravity",
          status: "ready",
          protocol: "acp",
          checked_at: "2026-12-16T00:00:01Z",
          account_email: "exhausted-a@example.com",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ],
    });

    const base = contextRunTarget(localContextViewIdentity(), []);
    const target = {
      ...base,
      request: {
        ...base.request,
        runtime: {
          type: "antigravity" as const,
          model: "gemini-4-neon",
        },
      },
    };

    let releaseEnsureReady!: () => void;
    const ensureSent = new Promise<void>((resolve) => {
      releaseEnsureReady = resolve;
    });
    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        // Restore gemini-4-neon WITH updated default_reasoning_effort so
        // refreshComputerPlacements advances runnerRevision and sends a new
        // agent_runner.ensure that stays pending until acknowledged.
        queueMicrotask(() => {
          void connection.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: envelope.runner_id,
            revision: 3,
            sent_at: "2026-12-16T00:00:02Z",
            runtime_diagnostics: [
              {
                type: "antigravity",
                status: "ready",
                protocol: "acp",
                checked_at: "2026-12-16T00:00:02Z",
                account_email: "healthy-b@example.com",
                models: [
                  {
                    id: "gemini-4-hydrogen",
                    label: "Gemini 4 Hydrogen",
                    allowed_reasoning_effort: [],
                  },
                  {
                    id: "gemini-4-neon",
                    label: "Gemini 4 Neon",
                    allowed_reasoning_effort: ["low", "medium"],
                    default_reasoning_effort: "medium",
                  },
                ],
              },
            ],
          });
        });
      }
      if (envelope.type === "agent_runner.ensure") {
        releaseEnsureReady();
      }
    };

    let settled = false;
    const startPromise = gateway.startOperation(target).then((op) => {
      settled = true;
      return op;
    });

    await ensureSent;
    // Allow microtasks to drain; startOperation MUST still be waiting because
    // agent_runner.ready for the bumped runnerRevision has not arrived yet.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);
    expect(peer.sent.some((frame) => frame.type === "operation.start")).toBe(
      false,
    );

    // Acknowledge the new placement revision; recovery now wakes and retries
    // startOperation once against the ready Runner revision.
    await acknowledgeEnsuredAgent(connection, peer);
    const operation = await startPromise;
    expect(operation.operationId).toBeTruthy();
    const startFrame = peer.sent.find(
      (frame) => frame.type === "operation.start",
    );
    expect(startFrame).toBeDefined();
    expect(
      startFrame?.type === "operation.start"
        ? startFrame.request.runtime
        : undefined,
    ).toEqual({
      type: "antigravity",
      model: "gemini-4-neon",
      reasoning_effort: "medium",
    });
    gateway.close();
  });

  it("enforces shared recovery budget and releases caller-supplied capacityPermit without leaks when recovery fails", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 3_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        capacity: 1,
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "exhausted-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-hydrogen" },
      }),
    );

    let vaultCalls = 0;
    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultCalls += 1;
        queueMicrotask(() => {
          void connection.receive({
            type: "executed",
            kind: "antigravity_vault",
            protocol_version: envelope.protocol_version,
            command_id: envelope.command_id,
            runner_id: envelope.runner_id,
            tenant_id: envelope.tenant_id,
            owner_actor_id: envelope.owner_actor_id,
            connection_epoch: envelope.connection_epoch,
            expires_at: envelope.expires_at,
            action: "list",
            outcome: "succeeded",
            snapshot: {
              source: "orca",
              orca_installed: true,
              storage_mode: "orca",
              current_account: {
                present: true,
                email: "exhausted-a@example.com",
                storage_mode: "orca",
              },
              accounts: [],
            },
          });
        });
      }
    };

    const base = contextRunTarget(localContextViewIdentity(), []);
    const target = {
      ...base,
      request: {
        ...base.request,
        runtime: {
          type: "antigravity" as const,
          model: "gemini-4-neon",
        },
      },
    };
    const sharedBudget = { consumed: false };

    // Preflight spends the single recovery budget and fails fast.
    await expect(
      gateway.recoverAntigravityModelCatalog({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.runnerId,
        modelId: "gemini-4-neon",
        agentId: target.agentId,
        budget: sharedBudget,
      }),
    ).resolves.toBe(false);
    expect(sharedBudget.consumed).toBe(true);
    expect(vaultCalls).toBe(1);

    // Subsequent startOperation with the same shared budget must NOT issue a
    // second vault probe and MUST release its caller-supplied capacityPermit.
    const permit1 = await gateway.acquireOperationCapacity(
      target,
      new AbortController().signal,
    );
    await expect(
      gateway.startOperation({
        ...target,
        capacityPermit: permit1,
        antigravityModelRecoveryBudget: sharedBudget,
      }),
    ).rejects.toBeInstanceOf(LocalComputerModelError);
    expect(vaultCalls).toBe(1);

    // Capacity=1 must be immediately free (proving zero capacityPermit leak).
    let queued = false;
    const permit2 = await gateway.acquireOperationCapacity(
      target,
      new AbortController().signal,
      () => {
        queued = true;
      },
    );
    expect(queued).toBe(false);
    permit2.release();
    gateway.close();
  });

  it("aborts Antigravity catalog recovery promptly when same-epoch placement refresh reports agent_runner.failed", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 5_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "exhausted-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-neon" },
      }),
    );

    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: 2,
      sent_at: "2026-12-16T00:00:01Z",
      runtime_diagnostics: [
        {
          type: "antigravity",
          status: "ready",
          protocol: "acp",
          checked_at: "2026-12-16T00:00:01Z",
          account_email: "exhausted-a@example.com",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ],
    });

    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        queueMicrotask(() => {
          void connection.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: envelope.runner_id,
            revision: 3,
            sent_at: "2026-12-16T00:00:02Z",
            runtime_diagnostics: [
              {
                type: "antigravity",
                status: "ready",
                protocol: "acp",
                checked_at: "2026-12-16T00:00:02Z",
                account_email: "healthy-b@example.com",
                models: [
                  {
                    id: "gemini-4-hydrogen",
                    label: "Gemini 4 Hydrogen",
                    allowed_reasoning_effort: [],
                  },
                  {
                    id: "gemini-4-neon",
                    label: "Gemini 4 Neon",
                    allowed_reasoning_effort: ["low", "medium"],
                    default_reasoning_effort: "medium",
                  },
                ],
              },
            ],
          });
        });
      }
      if (envelope.type === "agent_runner.ensure") {
        queueMicrotask(() => {
          void connection.receive({
            type: "agent_runner.state",
            protocol_version: envelope.protocol_version,
            command_id: envelope.command_id,
            tenant_id: envelope.tenant_id,
            runner_id: envelope.runner_id,
            agent_id: envelope.agent_id,
            registration_id: envelope.registration_id,
            assignment_revision: envelope.assignment_revision,
            connection_epoch: envelope.connection_epoch,
            runner_revision: envelope.runner_revision,
            state: "failed",
            error: {
              code: "AGENT_RUNNER_FAILED",
              message: "runtime failed to start",
              retryable: false,
            },
          });
        });
      }
    };

    const base = contextRunTarget(localContextViewIdentity(), []);
    const target = {
      ...base,
      request: {
        ...base.request,
        runtime: {
          type: "antigravity" as const,
          model: "gemini-4-neon",
        },
      },
    };
    const startedAt = Date.now();
    await expect(gateway.startOperation(target)).rejects.toBeInstanceOf(
      LocalComputerModelError,
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    gateway.close();
  });

  it("recovers cold-start preflight and next-turn resolveInstructionTier end-to-end with real RunnerGateway", async () => {
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      antigravityModelRecoveryWaitMs: 3_000,
      createId: sequenceIds(),
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...contextHello(),
        runtimes: ["antigravity"],
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:00Z",
            account_email: "exhausted-a@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                allowed_reasoning_effort: [],
                context_window: 1_000_000,
              },
            ],
          },
        ],
      },
      defaultAgentPlacement({
        workspaceGrantId: "grant-owner",
        runtime: { type: "antigravity", model: "gemini-4-neon" },
      }),
    );

    let diagRevision = 2;
    // Account A degrades to models=1 before the cold-start message arrives.
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: "runner-local",
      revision: diagRevision,
      sent_at: "2026-12-16T00:00:01Z",
      runtime_diagnostics: [
        {
          type: "antigravity",
          status: "ready",
          protocol: "acp",
          checked_at: "2026-12-16T00:00:01Z",
          account_email: "exhausted-a@example.com",
          models: [
            {
              id: "gemini-4-hydrogen",
              label: "Gemini 4 Hydrogen",
              allowed_reasoning_effort: [],
            },
          ],
        },
      ],
    });
    let vaultCalls = 0;
    const origSend = peer.send.bind(peer);
    peer.send = async (envelope) => {
      await origSend(envelope);
      if (
        envelope.type === "execute" &&
        envelope.kind === "antigravity_vault"
      ) {
        vaultCalls += 1;
        const nextRevision = ++diagRevision;
        queueMicrotask(() => {
          void connection.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: envelope.runner_id,
            revision: nextRevision,
            sent_at: "2026-12-16T00:00:02Z",
            runtime_diagnostics: [
              {
                type: "antigravity",
                status: "ready",
                protocol: "acp",
                checked_at: "2026-12-16T00:00:02Z",
                account_email: `healthy-${vaultCalls}@example.com`,
                models: [
                  {
                    id: "gemini-4-hydrogen",
                    label: "Gemini 4 Hydrogen",
                    allowed_reasoning_effort: [],
                  },
                  {
                    id: "gemini-4-neon",
                    label: "Gemini 4 Neon",
                    allowed_reasoning_effort: [],
                    context_window: 1_000_000,
                  },
                ],
              },
            ],
          });
        });
      }
      if (envelope.type === "agent_runner.ensure") {
        queueMicrotask(() => {
          void acknowledgeEnsuredAgent(connection, peer);
        });
      }
    };

    const viewDigest = "a".repeat(64);
    const backend = createLocalContextRuntimeBackend({
      gateway,
      contextViewContent: {
        snapshot: async () => ({
          viewDigest,
          release: () => undefined,
        }),
        contentUrl: () => "https://agent.example/v1/context-content/token",
        handle: async () => new Response(null, { status: 404 }),
      },
      mcpRelay: { register: vi.fn(() => []), rebind: vi.fn(), revoke: vi.fn() },
    });

    const context = localContextViewIdentity();
    const ref = {
      kind: "meta" as const,
      agentId: context.agentId,
      roomId: "room-1",
    };
    const contextKey = encodeExecutionContextRef(ref);
    const runtime = {
      type: "local" as const,
      model: "gemini-4-neon",
      placement: {
        type: "local" as const,
        tenantId: context.tenantId,
        ownerActorId: "actor-alice",
        computerId: context.computerId,
        runtimeType: "antigravity" as const,
        workspaceGrantId: context.workspaceGrantId,
        assignmentRevision: 1,
      },
    };
    const coldSignal = new AbortController().signal;

    // 1. Cold-start preflight recovers from degraded models=1 catalog once.
    const preflight = await backend.preflight?.({
      ref,
      runtime,
      signal: coldSignal,
    });
    expect(preflight).toEqual({ instructionTier: "compact" });
    expect(vaultCalls).toBe(1);

    const activation = await backend.activate({
      ref,
      tenantId: context.tenantId,
      actorId: "actor-alice",
      runtimeInstanceKey: contextKey,
      viewPlan: { ref, contextKey, mappings: [] },
      agent: { name: "Antigravity Agent", instructions: "Be useful." },
      runtime,
      resources: { skills: [] },
      signal: coldSignal,
      logger: {
        child() {
          return this;
        },
        log() {},
      },
    });
    try {
      // 2. Catalog degrades again before next turn; warm resolveInstructionTier
      // recovers once and waits until placement is ready.
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: context.computerId,
        revision: ++diagRevision,
        sent_at: "2026-12-16T00:00:05Z",
        runtime_diagnostics: [
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-16T00:00:05Z",
            account_email: "exhausted-b@example.com",
            models: [
              {
                id: "gemini-4-hydrogen",
                label: "Gemini 4 Hydrogen",
                allowed_reasoning_effort: [],
              },
            ],
          },
        ],
      });
      const nextTier = await activation.resolveInstructionTier?.(
        new AbortController().signal,
      );
      expect(nextTier).toBe("compact");
      expect(vaultCalls).toBe(2);
      expect(activation.isPlacementCurrent?.()).toBe(true);
    } finally {
      await activation.deactivate();
      gateway.close();
    }
  });
});
