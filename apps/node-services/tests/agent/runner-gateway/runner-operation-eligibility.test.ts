import { describe, expect, it } from "vitest";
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
});
