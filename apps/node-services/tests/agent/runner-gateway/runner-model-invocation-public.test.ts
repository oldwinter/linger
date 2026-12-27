import type {
  ModelInvoke,
  ModelInvokeCancel,
  ModelInvoked,
  OperationStart,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  createRuntimeModelCall,
  isComputerOffline,
} from "../../../src/runtime-model-call.js";
import { runtimeModelGateway } from "../../../src/agent/runner-gateway/runtime-model-gateway.js";
import { describe, expect, it, vi } from "vitest";
import { LocalComputerOfflineError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import type {
  RunnerGateway,
  RunnerGatewayConnection,
  RunnerGatewayOptions,
  RunnerModelInvokeRequest,
  RunnerModelInvokeUsageEvent,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import { RunnerModelInvokeUnavailableError } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS,
  ModelQueueSkippedError,
} from "../../../src/agent/runner-gateway/model-queue.js";
import {
  modelSignal,
  RunnerModelInvokeYieldedError,
} from "../../../src/agent/runner-gateway/runner-model-invocation.js";
import {
  modelCallPolicies,
  RunPriority,
  runPriorities,
  type ModelCallKind,
} from "../../../src/model-tasks.js";
import { CURRENT_RUNNER_CAPABILITIES } from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { readyContextScope } from "../test-support/ready-context-view.js";
import {
  acceptReadyConnection,
  acknowledgeEnsuredAgent,
  authenticatedPrincipal,
  BlockingWelcomePeer,
  defaultAgentPlacement,
  hello,
  placeAgent,
  RecordingPeer,
  event,
  settlesWithin,
  sequenceIds,
  sessionTarget,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

/** A Computer whose local Pi Runtime runs one unit at a time, alongside a ready Codex runtime. */
const invokingHello = (): RunnerHello => ({
  ...hello(),
  runtimes: ["pi", "codex"],
  capabilities: [...CURRENT_RUNNER_CAPABILITIES],
  runtime_diagnostics: runtimeDiagnostics({
    ready: ["pi", "codex"],
    link: "api",
  }),
});

const piSessionTarget = () => {
  const base = sessionTarget();
  return {
    ...base,
    request: {
      ...base.request,
      runtime: { type: "pi" as const },
    },
  };
};

const queued = (kind: ModelCallKind, runOperationId?: string) => ({
  priority: modelCallPolicies[kind].priority,
  kind,
  key: `${kind}:test`,
  ...(runOperationId ? { runOperationId } : {}),
});

const request = (
  overrides: Partial<RunnerModelInvokeRequest> = {},
): RunnerModelInvokeRequest => ({
  tenantId: "tenant-acme",
  ownerActorId: "human-alice",
  agentId: "agent-another-me",
  runtimeType: "pi",
  mode: "structured",
  reasoningEffort: "low",
  instructions: "Summarize.",
  input: "Notes",
  outputSchema: { type: "object" },
  timeoutMs: 60_000,
  queue: queued("memory"),
  signal: new AbortController().signal,
  ...overrides,
});

const sentInvocations = (peer: RecordingPeer): ModelInvoke[] =>
  peer.sent.filter(
    (envelope): envelope is ModelInvoke =>
      envelope.type === "execute" && envelope.kind === "model_invoke",
  );

const sentCancels = (peer: RecordingPeer): ModelInvokeCancel[] =>
  peer.sent.filter(
    (envelope): envelope is ModelInvokeCancel =>
      envelope.type === "cancel" && envelope.target === "model_invoke",
  );

const invoked = (
  connection: RunnerGatewayConnection,
  command: Pick<ModelInvoke, "command_id" | "invoke_id">,
  outcome: "completed" | "unavailable" | "canceled" = "completed",
  usage?: ModelInvoked["usage"],
) =>
  connection.receive({
    type: "executed",
    kind: "model_invoke",
    command_id: command.command_id,
    runner_id: "runner-local",
    invoke_id: command.invoke_id,
    outcome,
    ...(outcome === "completed" ? { text: '{"summary":"ok"}' } : {}),
    duration_ms: 900,
    ...(usage ? { usage } : {}),
  });

const connect = async (
  value: RunnerHello = invokingHello(),
  placement = defaultAgentPlacement({ runtime: { type: "pi" } }),
  gatewayOptions: Omit<Partial<RunnerGatewayOptions>, "computerRegistry"> = {},
): Promise<{
  gateway: RunnerGateway;
  peer: RecordingPeer;
  connection: RunnerGatewayConnection;
}> => {
  const gateway = createTestRunnerGateway({
    createId: sequenceIds(),
    ...gatewayOptions,
  });
  const peer = new RecordingPeer();
  const connection = await acceptReadyConnection(
    gateway,
    peer,
    value,
    placement,
  );
  return { gateway, peer, connection };
};

describe("RunnerGateway model invocation", () => {
  it.each([
    ["0.66.0", "ready", "unsupported", "0.67.0"],
    ["0.86.0", "authentication_required", "auth_required", "Sign in"],
    ["0.86.0", "not_installed", "runtime_unavailable", "Install"],
    ["0.86.0", "error", "runtime_unavailable", "diagnostics"],
    ["0.86.0", "unknown", "runtime_unavailable", "readiness is unknown"],
    ["0.86.0", "incompatible", "runtime_incompatible", "Update"],
  ] as const)(
    "checks explicit Antigravity routes before dispatch (%s, %s) and honors recovery",
    async (version, status, runtimeOutcome, guidance) => {
      const diagnostics = runtimeDiagnostics({
        ready: status === "ready" ? ["codex", "antigravity"] : ["codex"],
        authenticationRequired:
          status === "authentication_required" ? ["antigravity"] : [],
      });
      if (status === "error" || status === "incompatible") {
        diagnostics[3].status = status;
        diagnostics[3].error = {
          code:
            status === "error"
              ? "RUNTIME_DIAGNOSTIC_FAILED"
              : "RUNTIME_INCOMPATIBLE",
          message: "Private diagnostic detail",
        };
      }
      const { gateway, peer, connection } = await connect(
        {
          ...invokingHello(),
          daemon_version: version,
          runtimes:
            status === "ready" || status === "authentication_required"
              ? ["codex", "antigravity"]
              : ["codex"],
          runtime_diagnostics:
            status === "unknown"
              ? [diagnostics[0], diagnostics[1], diagnostics[2]]
              : diagnostics,
        },
        defaultAgentPlacement(),
      );
      const owner = { tenantId: "tenant-acme", ownerActorId: "human-alice" };
      const placement = {
        ...owner,
        agentActorId: "actor-another-me",
        agentId: "agent-another-me",
        computerId: "runner-local",
        runtimeType: "codex",
      } as const;
      const route = {
        computerId: placement.computerId,
        runtimeType: "antigravity",
      } as const;
      const acquire = vi.spyOn(gateway, "acquireModelCall");
      const report = vi.fn();
      const model = createRuntimeModelCall({
        onBackgroundOutcome: report,
        gateway: runtimeModelGateway(gateway),
        placements: async () => [
          {
            ...placement,
            workloadOverrides: {
              memory: route,
              agent_memory: route,
              triage: route,
            },
          },
        ],
      });
      const prompt = {
        input: "Synthetic event",
        schemaName: "decision",
        outputSchema: { type: "object" },
      };
      const extract = () =>
        model.chain({ kind: "memory", key: "facts", owner }, (chain) =>
          chain.call({ ...prompt, step: "extract" }),
        );
      try {
        for (const call of [
          extract,
          () =>
            model.call({
              ...prompt,
              kind: "agent_memory",
              key: "pending",
              placement,
              workloadKind: "agent_memory",
            }),
          () => model.call({ ...prompt, kind: "triage", key: "event", owner }),
        ]) {
          await expect(call()).rejects.toMatchObject({
            kind: "runtime_unavailable",
            runtimeOutcome,
            message: expect.stringContaining(guidance),
          });
        }
        expect(report).not.toHaveBeenCalled();
        expect(acquire).not.toHaveBeenCalled();
        expect(sentInvocations(peer)).toEqual([]);
        if (status !== "ready") {
          await connection.receive({
            type: "runner.runtime_diagnostics",
            protocol_version: "2",
            runner_id: "runner-local",
            sent_at: "2026-07-29T00:00:20.000Z",
            revision: 2,
            runtime_diagnostics: runtimeDiagnostics({
              ready: ["codex", "antigravity"],
            }),
          });
          const pending = extract();
          await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
          const command = sentInvocations(peer)[0]!;
          expect(command.runtime_type).toBe("antigravity");
          await invoked(connection, command);
          await expect(pending).resolves.toMatchObject({
            output: { summary: "ok" },
          });
        }
      } finally {
        model.close();
        connection.disconnect();
      }
    },
  );

  it("reports one actionable failure per blocked follow call or chain and recovers on the same Runtime", async () => {
    const { gateway, peer, connection } = await connect({
      ...invokingHello(),
      runtimes: ["pi", "antigravity"],
      runtime_diagnostics: runtimeDiagnostics({
        ready: ["pi"],
        authenticationRequired: ["antigravity"],
      }),
    });
    const placement = {
      tenantId: "tenant-acme",
      ownerActorId: "human-alice",
      agentActorId: "actor-another-me",
      agentId: "agent-another-me",
      computerId: "runner-local",
      runtimeType: "antigravity",
    } as const;
    const report = vi.fn();
    const model = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [placement],
      onBackgroundOutcome: report,
    });
    const run = (key: string) =>
      model.text({ kind: "memory", key, placement, input: "sample" });
    try {
      await expect(run("single")).rejects.toMatchObject({
        runtimeOutcome: "auth_required",
      });
      await expect(
        model.chain({ kind: "memory", key: "chain", placement }, (chain) =>
          chain.text({ step: "extract", input: "sample" }),
        ),
      ).rejects.toMatchObject({ runtimeOutcome: "auth_required" });
      await expect(run("third")).rejects.toMatchObject({
        runtimeOutcome: "auth_required",
      });
      await expect(
        model.text({
          kind: "approval",
          key: "ask",
          placement,
          input: "sample",
        }),
      ).rejects.toMatchObject({ runtimeOutcome: "auth_required" });
      const failure = {
        tenantId: placement.tenantId,
        agentActorId: placement.agentActorId,
        kind: "memory",
        failure: "runtime_auth_required",
      };
      expect(report.mock.calls).toEqual([[failure], [failure], [failure]]);
      expect(sentInvocations(peer)).toEqual([]);
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-07-29T00:00:20.000Z",
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["antigravity", "codex"],
        }),
      });
      const recovered = run("ready");
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const command = sentInvocations(peer)[0]!;
      expect(command.runtime_type).toBe("antigravity");
      await invoked(connection, command);
      await recovered;
      expect(report).toHaveBeenCalledTimes(4);
      expect(report.mock.lastCall![0]).not.toHaveProperty("failure");
      connection.disconnect();
      await expect(run("offline")).rejects.toMatchObject({
        kind: "computer_offline",
      });
      expect(report).toHaveBeenCalledTimes(4);
    } finally {
      model.close();
      connection.disconnect();
    }
  });

  it.each(["single", "second step", "retry"] as const)(
    "preserves the live diagnostic when a queued %s becomes unavailable",
    async (mode) => {
      const { gateway, peer, connection } = await connect();
      const report = vi.fn();
      const placement = {
        tenantId: "tenant-acme",
        ownerActorId: "human-alice",
        agentId: "agent-another-me",
        agentActorId: "actor-another-me",
        computerId: "runner-local",
        runtimeType: "pi",
      } as const;
      const model = createRuntimeModelCall({
        gateway: runtimeModelGateway(gateway),
        placements: async () => [placement],
        onBackgroundOutcome: report,
      });
      const hold = () =>
        gateway.acquireModelCall(
          { computerId: "runner-local", runtimeType: "pi" },
          { priority: 10, kind: "chat", key: "hold" },
          AbortSignal.timeout(10_000),
        );
      let holder: Awaited<ReturnType<typeof hold>> | undefined;
      try {
        const target = { kind: "memory", key: "queue", placement } as const;
        if (mode === "single") holder = await hold();
        const pending = (
          mode === "second step"
            ? model.chain(target, async (chain) => {
                await chain.text({ step: "one", input: "first" });
                holder = await hold();
                return chain.text({ step: "two", input: "second" });
              })
            : model.text({ ...target, input: "sample" })
        ).catch((error: unknown) => error);
        if (mode !== "single") {
          await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
          const first = sentInvocations(peer)[0]!;
          if (mode === "retry") {
            vi.useFakeTimers();
            await connection.receive({
              type: "executed",
              kind: "model_invoke",
              command_id: first.command_id,
              runner_id: "runner-local",
              invoke_id: first.invoke_id,
              outcome: "timed_out",
              duration_ms: 1,
            });
            holder = await hold();
            await vi.advanceTimersByTimeAsync(5_000);
            vi.useRealTimers();
          } else await invoked(connection, first);
        }
        await vi.waitFor(() =>
          expect(gateway.queueHealthSummary("runner-local").total_waiting).toBe(
            1,
          ),
        );
        const diagnostics = runtimeDiagnostics({
          ready: ["codex"],
          authenticationRequired: ["pi"],
        });
        diagnostics[2].error = {
          code: "RUNTIME_AUTHENTICATION_REQUIRED",
          message: "Private diagnostic detail",
        };
        if (mode === "second step") {
          diagnostics[2].status = "incompatible";
          diagnostics[2].error = {
            code: "RUNTIME_INCOMPATIBLE",
            message: "Private diagnostic detail",
          };
        }
        await connection.receive({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: "runner-local",
          sent_at: "2026-07-29T00:00:20.000Z",
          revision: 2,
          runtime_diagnostics: diagnostics,
        });
        holder!.release({ outcome: "completed" });
        holder = undefined;
        const error = await pending;
        expect(error).toMatchObject({
          kind: "runtime_unavailable",
          runtimeOutcome:
            mode === "second step" ? "runtime_incompatible" : "auth_required",
          message: expect.stringContaining(
            mode === "second step" ? "Update" : "Sign in",
          ),
        });
        expect(String(error)).not.toContain("Private diagnostic detail");
        expect(sentInvocations(peer)).toHaveLength(mode === "single" ? 0 : 1);
        expect(report.mock.calls.filter(([result]) => result.failure)).toEqual([
          [
            expect.objectContaining({
              failure:
                mode === "second step"
                  ? "runtime_incompatible"
                  : "runtime_auth_required",
            }),
          ],
        ]);
        const probe = await hold();
        probe.release({ outcome: "completed" });
      } finally {
        if (mode === "retry") vi.useRealTimers();
        holder?.release({ outcome: "completed" });
        model.close();
        connection.disconnect();
      }
    },
  );

  it("keeps the version floor when the invocation reaches an older Computer", async () => {
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        daemon_version: "0.66.0",
        runtimes: ["codex", "antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex", "antigravity"],
        }),
      },
      defaultAgentPlacement(),
    );
    try {
      await expect(
        runtimeModelGateway(gateway).invokeModel("runner-local", {
          ...request({ runtimeType: "antigravity" }),
          queue: queued("memory"),
        }),
      ).rejects.toMatchObject({
        runtimeOutcome: "unsupported",
        message: expect.stringContaining("0.67.0"),
      });
      expect(sentInvocations(peer)).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("waits for reconciliation before queuing a follow route, then uses its own Runtime", async () => {
    const gateway = createTestRunnerGateway({ createId: sequenceIds() });
    const peer = new BlockingWelcomePeer();
    placeAgent(gateway, defaultAgentPlacement());
    const accepting = gateway.acceptConnection(
      authenticatedPrincipal(),
      hello(),
      peer,
    );
    await peer.welcomeStarted.promise;
    const acquire = vi.spyOn(gateway, "acquireModelCall");
    const model = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [],
    });
    const call = () =>
      model.chain(
        {
          kind: "memory",
          key: "facts",
          placement: {
            tenantId: "tenant-acme",
            ownerActorId: "human-alice",
            agentId: "agent-another-me",
            computerId: "runner-local",
            runtimeType: "codex",
          },
        },
        (chain) => chain.text({ step: "extract", input: "Synthetic event" }),
      );
    try {
      const error = await call().catch((error: unknown) => error);
      if (!(error instanceof Error))
        throw new Error("Expected an offline error");
      expect(error).toMatchObject({
        kind: "computer_offline",
        message: expect.stringContaining("reconnecting"),
      });
      // Memory scheduler receives only the subject failure message.
      expect(isComputerOffline(new Error(error.message))).toBe(true);
      expect(acquire).not.toHaveBeenCalled();
      peer.releaseWelcome.resolve(undefined);
      const connection = await accepting;
      await acknowledgeEnsuredAgent(connection, peer);
      const pending = call();
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const command = sentInvocations(peer)[0]!;
      expect(command.runtime_type).toBe("codex");
      await invoked(connection, command);
      await expect(pending).resolves.toMatchObject({
        output: '{"summary":"ok"}',
      });
      connection.disconnect();
      await expect(call()).rejects.toMatchObject({ kind: "computer_offline" });
      expect(acquire).toHaveBeenCalledTimes(1);
    } finally {
      model.close();
      peer.releaseWelcome.resolve(undefined);
      (await accepting).disconnect();
    }
  });

  it("runs Memory and Wiki on a Pi-only Computer", async () => {
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        runtimes: ["pi"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"], link: "api" }),
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
    );
    const owner = { tenantId: "tenant-acme", ownerActorId: "human-alice" };
    const anotherMe = {
      tenantId: "tenant-acme",
      agentActorId: "actor-another-me",
    };
    const model = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [
        {
          ...owner,
          agentId: "agent-another-me",
          agentActorId: anotherMe.agentActorId,
          computerId: "runner-local",
          runtimeType: "pi",
        },
      ],
    });
    try {
      expect(gateway.supportsModelInvoke("runner-local", "pi")).toBe(true);
      const memory = model.chain(
        { kind: "memory", key: "facts", owner },
        (chain) =>
          chain.call({
            step: "extract",
            schemaName: "facts",
            outputSchema: { type: "object" },
            input: "Room fact",
          }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      expect(sentInvocations(peer)[0]).toMatchObject({
        runtime_type: "pi",
        mode: "structured",
      });
      await invoked(connection, sentInvocations(peer)[0]!);
      await expect(memory).resolves.toMatchObject({
        output: { summary: "ok" },
      });

      const wiki = model.chain(
        { kind: "wiki", key: "refresh", anotherMe },
        (chain) => chain.text({ step: "write", input: "Wiki evidence" }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      expect(sentInvocations(peer)[1]).toMatchObject({
        runtime_type: "pi",
        mode: "text",
      });
      await invoked(connection, sentInvocations(peer)[1]!);
      await expect(wiki).resolves.toMatchObject({ output: '{"summary":"ok"}' });
    } finally {
      model.close();
      connection.disconnect();
    }
  });

  it.each([
    { daemonVersion: "0.54.0", piReady: true },
    { daemonVersion: "0.87.0", piReady: false },
  ])(
    "never routes an unsupported Pi placement to ready Codex ($daemonVersion, $piReady)",
    async ({ daemonVersion, piReady }) => {
      const { gateway, peer, connection } = await connect(
        {
          ...invokingHello(),
          daemon_version: daemonVersion,
          runtimes: piReady ? ["codex", "pi"] : ["codex"],
          runtime_diagnostics: runtimeDiagnostics({
            ready: piReady ? ["codex", "pi"] : ["codex"],
          }),
        },
        defaultAgentPlacement(),
      );
      const model = createRuntimeModelCall({
        gateway: runtimeModelGateway(gateway),
        placements: async () => [],
      });
      try {
        expect(gateway.supportsModelInvoke("runner-local", "codex")).toBe(true);
        await expect(
          model.text({
            kind: "memory",
            key: "facts",
            input: "Room fact",
            placement: {
              tenantId: "tenant-acme",
              ownerActorId: "human-alice",
              agentId: "agent-reviewer",
              computerId: "runner-local",
              runtimeType: "pi",
            },
          }),
        ).rejects.toMatchObject({
          kind: "runtime_unavailable",
          message: expect.stringContaining("Pi"),
        });
        expect(sentInvocations(peer)).toEqual([]);
      } finally {
        model.close();
        connection.disconnect();
      }
    },
  );

  it("runs Memory on Antigravity on 0.67.0+ and gates older Computers to fallback or upgrade guidance", async () => {
    const current = await connect(
      {
        ...invokingHello(),
        daemon_version: "0.67.0",
        runtimes: ["antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["antigravity"],
          link: "api",
        }),
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "antigravity" },
      }),
    );
    try {
      expect(
        current.gateway.supportsModelInvoke("runner-local", "antigravity"),
      ).toBe(true);
      const pending = current.gateway.invokeModel(
        "runner-local",
        request({ runtimeType: "antigravity" }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(1),
      );
      expect(sentInvocations(current.peer)[0]).toMatchObject({
        runtime_type: "antigravity",
        mode: "structured",
      });
      await invoked(current.connection, sentInvocations(current.peer)[0]!);
      await expect(pending).resolves.toMatchObject({
        outcome: "completed",
        text: '{"summary":"ok"}',
      });
    } finally {
      current.connection.disconnect();
    }

    const legacy = await connect(
      {
        ...invokingHello(),
        daemon_version: "0.66.0",
        runtimes: ["antigravity"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["antigravity"],
          link: "api",
        }),
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "antigravity" },
      }),
    );
    try {
      expect(
        legacy.gateway.supportsModelInvoke("runner-local", "antigravity"),
      ).toBe(false);
      await expect(
        legacy.gateway.invokeModel(
          "runner-local",
          request({ runtimeType: "antigravity" }),
        ),
      ).rejects.toThrow(/Antigravity/);
      expect(sentInvocations(legacy.peer)).toEqual([]);
    } finally {
      legacy.connection.disconnect();
    }
  });

  it("sends model.invoke and resolves with the Daemon's outcome", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      expect(gateway.supportsModelInvoke("runner-local", "codex")).toBe(true);
      const pending = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "codex",
          sessionKey: "permission-review:abc",
          maxOutputChars: 24_000,
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const [command] = sentInvocations(peer);
      expect(command).toEqual({
        type: "execute",
        kind: "model_invoke",
        protocol_version: "2",
        command_id: expect.any(String),
        invoke_id: expect.any(String),
        runner_id: "runner-local",
        connection_epoch: expect.any(Number),
        tenant_id: "tenant-acme",
        owner_actor_id: "human-alice",
        agent_id: "agent-another-me",
        runtime_type: "codex",
        mode: "structured",
        reasoning_effort: "low",
        instructions: "Summarize.",
        input: "Notes",
        output_schema: { type: "object" },
        session_key: "permission-review:abc",
        wake_local_model: false,
        queue_wait_ms: expect.any(Number),
        timeout_ms: 60_000,
        max_output_chars: 24_000,
      });
      // A reply for another call is not this one's answer.
      await invoked(connection, { ...command!, invoke_id: "invoke-other" });
      await invoked(connection, command!);
      await expect(pending).resolves.toEqual({
        outcome: "completed",
        text: '{"summary":"ok"}',
        duration_ms: 900,
      });
      expect(peer.closed).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("starts queued calls by priority as the endpoint frees", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const results = [
        request({ input: "wiki", queue: queued("wiki") }),
        request({ input: "profile", queue: queued("profile") }),
        request({ input: "memory", queue: queued("memory") }),
      ].map((value) => gateway.invokeModel("runner-local", value));
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      expect(sentInvocations(peer)[0]!.input).toBe("wiki");
      // A reply nobody waits for still frees its place.
      await invoked(connection, sentInvocations(peer)[0]!, "unavailable");
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      expect(sentInvocations(peer)[1]!.input).toBe("memory");
      await invoked(connection, sentInvocations(peer)[1]!);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(3));
      expect(sentInvocations(peer)[2]!.input).toBe("profile");
      await invoked(connection, sentInvocations(peer)[2]!);
      await expect(Promise.all(results)).resolves.toMatchObject([
        { outcome: "unavailable" },
        { outcome: "completed" },
        { outcome: "completed" },
      ]);
    } finally {
      connection.disconnect();
    }
  });

  it("promotes concurrency after a silent background probe stays as fast, and aborts a probe when interactive work arrives", async () => {
    let now = 10_000;
    const { gateway, peer, connection } = await connect(
      invokingHello(),
      defaultAgentPlacement(),
      { now: () => now },
    );
    try {
      const usage = {
        input_tokens: 4_000,
        cached_input_tokens: 0,
        output_tokens: 100,
      };
      // Build the single-unit baseline with three background calls.
      for (let i = 0; i < 3; i++) {
        const pending = gateway.invokeModel(
          "runner-local",
          request({ input: `base ${i}`, queue: queued("memory") }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(peer)).toHaveLength(i + 1),
        );
        now += 900;
        await invoked(
          connection,
          sentInvocations(peer)[i]!,
          "completed",
          usage,
        );
        await pending;
      }

      // Two waiting background calls trigger a silent probe for two.
      const probeA = gateway.invokeModel(
        "runner-local",
        request({ input: "probe A", queue: queued("memory") }),
      );
      const probeB = gateway.invokeModel(
        "runner-local",
        request({ input: "probe B", queue: queued("memory") }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(5));
      const [cmdA, cmdB] = sentInvocations(peer).slice(3);

      // Interactive work arriving mid-probe aborts it and yields both probing calls.
      probeA.catch(() => undefined);
      probeB.catch(() => undefined);
      const ask = gateway.invokeModel(
        "runner-local",
        request({ input: "urgent ask", queue: queued("voice_ask") }),
      );
      await vi.waitFor(() => expect(sentCancels(peer)).toHaveLength(2));
      expect(sentCancels(peer).map((cancel) => cancel.invoke_id)).toEqual(
        expect.arrayContaining([cmdA!.invoke_id, cmdB!.invoke_id]),
      );
      await invoked(connection, cmdA!, "canceled");
      await invoked(connection, cmdB!, "canceled");
      await expect(probeA).rejects.toBeInstanceOf(
        RunnerModelInvokeYieldedError,
      );
      await expect(probeB).rejects.toBeInstanceOf(
        RunnerModelInvokeYieldedError,
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(6));
      expect(sentInvocations(peer)[5]!.input).toBe("urgent ask");
      now += 900;
      await invoked(connection, sentInvocations(peer)[5]!, "completed", usage);
      await ask;

      // Once foreground work finishes, a clean background probe promotes to two.
      const p1 = gateway.invokeModel(
        "runner-local",
        request({ input: "probe 1", queue: queued("memory") }),
      );
      const p2 = gateway.invokeModel(
        "runner-local",
        request({ input: "probe 2", queue: queued("memory") }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(8));
      const [run1, run2] = sentInvocations(peer).slice(6);
      now += 900;
      await invoked(connection, run1!, "completed", usage);
      await invoked(connection, run2!, "completed", usage);
      await Promise.all([p1, p2]);

      // Confirmed limit is now two: two interactive calls run at once.
      const a1 = gateway.invokeModel(
        "runner-local",
        request({ input: "ask 1", queue: queued("approval") }),
      );
      const a2 = gateway.invokeModel(
        "runner-local",
        request({ input: "ask 2", queue: queued("approval") }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(10));
      for (const command of sentInvocations(peer).slice(8))
        await invoked(connection, command, "completed", usage);
      await Promise.all([a1, a2]);
    } finally {
      connection.disconnect();
    }
  });

  it("swaps out a background call holding the only place so recording work starts", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const memory = gateway.invokeModel(
        "runner-local",
        request({ input: "memory" }),
      );
      memory.catch(() => undefined);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const background = sentInvocations(peer)[0]!;
      const notes = gateway.invokeModel(
        "runner-local",
        request({ input: "notes", queue: queued("meeting_notes") }),
      );
      const ask = gateway.invokeModel(
        "runner-local",
        request({ input: "voice", queue: queued("voice_ask") }),
      );
      await vi.waitFor(() =>
        expect(sentCancels(peer)).toEqual([
          expect.objectContaining({
            invoke_id: background.invoke_id,
            connection_epoch: background.connection_epoch,
            reason: "scheduler_yield",
          }),
        ]),
      );
      // The place frees once the Computer answers that the call stopped.
      expect(sentInvocations(peer)).toHaveLength(1);
      await invoked(connection, background, "canceled");
      await expect(memory).rejects.toBeInstanceOf(
        RunnerModelInvokeYieldedError,
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      expect(sentInvocations(peer)[1]!.input).toBe("notes");
      await invoked(connection, sentInvocations(peer)[1]!);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(3));
      expect(sentInvocations(peer)[2]!.input).toBe("voice");
      await invoked(connection, sentInvocations(peer)[2]!);
      await Promise.all([notes, ask]);
      // Recording work never swaps out other recording work.
      expect(sentCancels(peer)).toHaveLength(1);
    } finally {
      connection.disconnect();
    }
  });

  it.each([
    { pending: [], claimPending: false, order: ["chat-run"] },
    {
      pending: ["task", "document"],
      claimPending: false,
      order: ["chat-run", "task", "document"],
    },
    {
      pending: ["task", "routine"],
      claimPending: false,
      order: ["chat-run", "routine", "task"],
    },
    {
      pending: ["task", "routine"],
      claimPending: true,
      order: ["routine", "chat-run", "task"],
    },
  ] as const)(
    "dispatches $order with a pending chat claim of $claimPending",
    async ({ pending, claimPending, order }) => {
      const { gateway, peer, connection } = await connect();
      const requests = new AbortController();
      const starts = () =>
        peer.sent.filter(
          (command): command is OperationStart =>
            command.type === "operation.start",
        );
      const finish = async (start: OperationStart) => {
        await connection.receive(
          event(start, 1, {
            type: "operation.accepted",
            command_id: start.command_id,
            runner_pid: 100,
          }),
        );
        await connection.receive(
          event(start, 2, {
            type: "operation.completed",
            result: { type: "run", final_response: "done", session: {} },
          }),
        );
      };
      try {
        const background = gateway.invokeModel(
          "runner-local",
          request({ signal: requests.signal }),
        );
        void background.catch(() => undefined);
        await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));

        const target = piSessionTarget();
        const queuedRuns = new Map<
          string,
          ReturnType<typeof gateway.startOperation>
        >();
        for (const kind of pending) {
          const runTarget = {
            ...target,
            ...readyContextScope(kind),
            priority: new RunPriority(runPriorities[kind]),
          };
          const run = gateway.startOperation({
            ...runTarget,
            signal: requests.signal,
            runKind: kind,
            request: {
              ...target.request,
              run_context: { execution_run_ref: kind, source_inbox_ids: [] },
            },
          });
          void run.catch(() => undefined);
          queuedRuns.set(kind, run);
        }
        expect(starts()).toHaveLength(0);

        const chatTarget = { ...target, ...readyContextScope("another-room") };
        const capacityPermit = await gateway.acquireOperationCapacity(
          chatTarget,
          requests.signal,
        );
        const startChat = () => {
          const chat = gateway.startOperation({
            ...chatTarget,
            capacityPermit,
            runKind: "chat",
            signal: requests.signal,
            request: {
              ...target.request,
              run_context: {
                execution_run_ref: "chat-run",
                source_inbox_ids: [],
              },
            },
          });
          void chat.catch(() => undefined);
          queuedRuns.set("chat-run", chat);
        };
        if (!claimPending) startChat();
        const active = sentInvocations(peer)[0]!;
        await vi.waitFor(() =>
          expect(sentCancels(peer)).toEqual([
            expect.objectContaining({
              invoke_id: active.invoke_id,
              reason: "scheduler_yield",
            }),
          ]),
        );
        expect(starts()).toHaveLength(0);

        await invoked(connection, active, "canceled");
        await expect(background).rejects.toBeInstanceOf(
          RunnerModelInvokeYieldedError,
        );
        if (claimPending) startChat();
        for (const [index, kind] of order.entries()) {
          await vi.waitFor(() => expect(starts()).toHaveLength(index + 1));
          expect(starts()[index]!.request.run_context.execution_run_ref).toBe(
            kind,
          );
          const operation = await queuedRuns.get(kind)!;
          await finish(starts()[index]!);
          await operation.result;
        }
      } finally {
        requests.abort();
        connection.disconnect();
      }
    },
  );

  it("keeps the answer of a background call that finished before its cancel", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const memory = gateway.invokeModel(
        "runner-local",
        request({ input: "memory" }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const notes = gateway.invokeModel(
        "runner-local",
        request({ input: "notes", queue: queued("meeting_notes") }),
      );
      await vi.waitFor(() => expect(sentCancels(peer)).toHaveLength(1));
      await invoked(connection, sentInvocations(peer)[0]!);
      await expect(memory).resolves.toMatchObject({ outcome: "completed" });
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      await invoked(connection, sentInvocations(peer)[1]!);
      await notes;
    } finally {
      connection.disconnect();
    }
  });

  it("runs cloud recording work alongside background work without cancel on a Computer before 0.53.0", async () => {
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        daemon_version: "0.52.0",
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex"],
          link: "api",
        }),
      },
      defaultAgentPlacement(),
    );
    try {
      const memory = gateway.invokeModel(
        "runner-local",
        request({ runtimeType: "codex", input: "memory" }),
      );
      const notes = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "codex",
          input: "notes",
          queue: queued("meeting_notes"),
        }),
      );
      const ask = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "codex",
          input: "voice",
          queue: queued("voice_ask"),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(3));
      expect(sentCancels(peer)).toEqual([]);
      for (const cmd of sentInvocations(peer)) {
        await invoked(connection, cmd);
      }
      await Promise.all([memory, notes, ask]);
      expect(sentCancels(peer)).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("swaps out a chat Run holding the only place so recording notes complete", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const chat = await gateway.startOperation({
        ...piSessionTarget(),
        runKind: "chat",
      });
      const start = peer.sent.find(
        (envelope): envelope is OperationStart =>
          envelope.type === "operation.start",
      )!;
      await connection.receive(
        event(start, 1, {
          type: "operation.accepted",
          command_id: start.command_id,
          runner_pid: 100,
        }),
      );
      await connection.receive(
        event(start, 2, {
          type: "operation.event",
          event: {
            type: "run.started",
            turn_id: "turn-chat",
            session: { threadId: "chat-session", canYield: true },
          },
        }),
      );
      await connection.receive(
        event(start, 3, {
          type: "operation.event",
          event: {
            type: "tool.called",
            call_id: "read",
            tool_name: "read",
            input: {},
          },
        }),
      );
      const notes = gateway.invokeModel(
        "runner-local",
        request({
          input: "notes",
          timeoutMs: 20_000,
          queue: queued("meeting_notes"),
        }),
      );
      await vi.waitFor(() =>
        expect(
          peer.sent.filter((command) => command.type === "cancel"),
        ).toHaveLength(1),
      );
      expect(
        peer.sent.find((command) => command.type === "cancel"),
      ).toMatchObject({
        operation_id: start.operation_id,
        reason: "scheduler_yield",
      });
      expect(sentInvocations(peer)).toHaveLength(0);
      const yielded = expect(chat.result).rejects.toMatchObject({
        session: { provider: "pi", sessionId: "chat-session" },
      });
      await connection.receive(
        event(start, 4, {
          type: "operation.cancelled",
          reason: "scheduler_yield",
        }),
      );
      await yielded;
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      expect(sentInvocations(peer)[0]).toMatchObject({
        input: "notes",
        timeout_ms: 20_000,
      });
      await invoked(connection, sentInvocations(peer)[0]!);
      await expect(notes).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      connection.disconnect();
    }
  });

  it.each(["next step", "schema correction"] as const)(
    "at one place a chat runs before the Wiki chain's %s",
    async (next) => {
      const { gateway, peer, connection } = await connect();
      const model = createRuntimeModelCall({
        gateway: runtimeModelGateway(gateway),
        placements: async () => [],
      });
      const target = piSessionTarget();
      const wiki = model.chain(
        {
          kind: "wiki",
          key: "wiki:interleave",
          placement: {
            tenantId: target.tenantId,
            ownerActorId: target.ownerActorId,
            agentId: target.agentId,
            computerId: target.runnerId,
            runtimeType: "pi",
          },
        },
        async (chain) => {
          if (next === "schema correction") {
            return (
              await chain.call({
                step: "write",
                input: "first",
                schemaName: "page",
                outputSchema: { type: "object", required: ["summary"] },
              })
            ).output;
          }
          const first = await chain.text({ step: "read", input: "first" });
          return (await chain.text({ step: "write", input: first.output }))
            .output;
        },
      );
      try {
        await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
        const chat = gateway.startOperation({ ...target, runKind: "chat" });
        expect(await settlesWithin(chat, 10)).toBe(false);
        const first = sentInvocations(peer)[0]!;
        await connection.receive({
          type: "executed",
          kind: "model_invoke",
          command_id: first.command_id,
          invoke_id: first.invoke_id,
          runner_id: first.runner_id,
          outcome: "completed",
          text: next === "schema correction" ? "{}" : "first result",
          duration_ms: 900,
        });
        const operation = await chat;
        const start = peer.sent.find(
          (envelope): envelope is OperationStart =>
            envelope.type === "operation.start" &&
            envelope.operation_id === operation.operationId,
        )!;
        expect(start.request.run_context.execution_run_ref).toBe(
          target.request.run_context.execution_run_ref,
        );
        expect(sentInvocations(peer)).toHaveLength(1);
        await connection.receive(
          event(start, 1, {
            type: "operation.accepted",
            command_id: start.command_id,
            runner_pid: 100,
          }),
        );
        await connection.receive(
          event(start, 2, {
            type: "operation.completed",
            result: {
              type: "run",
              final_response: "done",
              session: { thread_id: "thread-chat" },
            },
          }),
        );
        await operation.result;
        await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
        const second = sentInvocations(peer)[1]!;
        expect(second.input).toContain(
          next === "schema correction" ? "Required Correction" : "first result",
        );
        await invoked(connection, second);
        await expect(wiki).resolves.toEqual(
          next === "schema correction" ? { summary: "ok" } : '{"summary":"ok"}',
        );
      } finally {
        model.close();
        connection.disconnect();
      }
    },
  );

  it("lets a summary take the only local model slot from Wiki, then resumes both follow-ups", async () => {
    const local = "localmodels-lib-qwen4/qwen4";
    const diagnostics = runtimeDiagnostics({ ready: ["pi"], link: "api" });
    const pi = diagnostics.find((entry) => entry.type === "pi")!;
    pi.models = [
      { ...pi.models[0]!, id: local, concurrency: 1, is_default: true },
    ];
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        runtimes: ["pi"],
        runtime_diagnostics: diagnostics,
      },
      defaultAgentPlacement({ runtime: { type: "pi", model: local } }),
    );
    const model = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [],
    });
    const placement = {
      tenantId: "tenant-acme",
      ownerActorId: "human-alice",
      agentId: "agent-another-me",
      computerId: "runner-local",
      runtimeType: "pi" as const,
      model: local,
    };
    const run = (kind: "wiki" | "memory" | "meeting_notes") =>
      model.chain({ kind, key: kind, placement }, (chain) =>
        chain.call({
          step: "write",
          input: kind,
          schemaName: "page",
          outputSchema: { type: "object", required: ["summary"] },
        }),
      );
    try {
      const wiki = run("wiki");
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const tracking = run("memory");
      const summary = run("meeting_notes");
      await vi.waitFor(() => expect(sentCancels(peer)).toHaveLength(1));
      expect(sentInvocations(peer)).toHaveLength(1);
      await invoked(connection, sentInvocations(peer)[0]!, "canceled");
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      const notes = sentInvocations(peer)[1]!;
      expect(notes.input).toBe("meeting_notes");
      await invoked(connection, notes);
      await expect(summary).resolves.toMatchObject({
        output: { summary: "ok" },
      });
      for (const count of [3, 4]) {
        await vi.waitFor(() =>
          expect(sentInvocations(peer)).toHaveLength(count),
        );
        await invoked(connection, sentInvocations(peer)[count - 1]!);
      }
      await Promise.all([wiki, tracking]);
      expect(
        sentInvocations(peer)
          .slice(2)
          .map((call) => call.input)
          .sort(),
      ).toEqual(["memory", "wiki"]);
    } finally {
      model.close();
      connection.disconnect();
    }
  });

  it("runs a swapped-out Wiki step again without spending one of its attempts", async () => {
    const { gateway, peer, connection } = await connect();
    const model = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [],
    });
    const target = piSessionTarget();
    const wiki = model.chain(
      {
        kind: "wiki",
        key: "wiki:yield",
        placement: {
          tenantId: target.tenantId,
          ownerActorId: target.ownerActorId,
          agentId: target.agentId,
          computerId: target.runnerId,
          runtimeType: "pi",
        },
      },
      async (chain) =>
        (await chain.text({ step: "write", input: "page" })).output,
    );
    try {
      // More swaps than the kind's attempts: a swap is not a failed attempt.
      const swaps = modelCallPolicies.wiki.attempts + 1;
      for (let swap = 0; swap < swaps; swap += 1) {
        await vi.waitFor(() =>
          expect(sentInvocations(peer)).toHaveLength(2 * swap + 1),
        );
        const step = sentInvocations(peer)[2 * swap]!;
        expect(step.input).toBe("page");
        const ask = gateway.invokeModel(
          "runner-local",
          request({ input: `ask ${swap}`, queue: queued("voice_ask") }),
        );
        await vi.waitFor(() =>
          expect(sentCancels(peer)).toHaveLength(swap + 1),
        );
        await invoked(connection, step, "canceled");
        await vi.waitFor(() =>
          expect(sentInvocations(peer)).toHaveLength(2 * swap + 2),
        );
        await invoked(connection, sentInvocations(peer)[2 * swap + 1]!);
        await ask;
      }
      await vi.waitFor(() =>
        expect(sentInvocations(peer)).toHaveLength(2 * swaps + 1),
      );
      await invoked(connection, sentInvocations(peer)[2 * swaps]!);
      await expect(wiki).resolves.toBe('{"summary":"ok"}');
    } finally {
      model.close();
      connection.disconnect();
    }
  });

  it("holds the chain's place for a sent step after the caller stops waiting", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const stop = new AbortController();
      const chain = await gateway.acquireModelCall(
        { computerId: "runner-local", runtimeType: "pi" },
        queued("wiki"),
        stop.signal,
      );
      const step = gateway.invokeModel(
        "runner-local",
        request({
          callLease: chain,
          queue: queued("wiki"),
          signal: stop.signal,
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const observed = expect(step).rejects.toThrow("caller left");
      stop.abort(new Error("caller left"));
      await observed;
      chain.release({ outcome: "aborted" });
      const ask = gateway.invokeModel(
        "runner-local",
        request({ queue: queued("voice_ask") }),
      );
      expect(await settlesWithin(ask, 10)).toBe(false);
      expect(sentInvocations(peer)).toHaveLength(1);
      await invoked(connection, sentInvocations(peer)[0]!);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      await invoked(connection, sentInvocations(peer)[1]!);
      await ask;
    } finally {
      connection.disconnect();
    }
  });

  it("runs an approval in the place of the Run it reviews, and queues one for any other Run first", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      await gateway.startOperation(piSessionTarget());
      const start = peer.sent.find(
        (command): command is OperationStart =>
          command.type === "operation.start",
      )!;
      const background = gateway.invokeModel(
        "runner-local",
        request({ input: "memory" }),
      );
      const other = gateway.invokeModel(
        "runner-local",
        request({
          input: "other review",
          queue: queued("approval", "operation-elsewhere"),
        }),
      );
      const review = gateway.invokeModel(
        "runner-local",
        request({
          input: "review",
          queue: queued("approval", start.operation_id),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      expect(sentInvocations(peer)[0]!.input).toBe("review");
      await invoked(connection, sentInvocations(peer)[0]!);
      await expect(review).resolves.toMatchObject({ outcome: "completed" });
      connection.disconnect();
      await expect(other).rejects.toBeInstanceOf(LocalComputerOfflineError);
      await expect(background).rejects.toBeInstanceOf(
        LocalComputerOfflineError,
      );
    } finally {
      connection.disconnect();
    }
  });

  it("drops a queued call whose caller stops waiting", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const running = gateway.invokeModel("runner-local", request());
      const controller = new AbortController();
      const queued = gateway.invokeModel(
        "runner-local",
        request({ input: "abandoned", signal: controller.signal }),
      );
      const next = gateway.invokeModel(
        "runner-local",
        request({ input: "next" }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      controller.abort(new Error("caller gave up"));
      await expect(queued).rejects.toThrow("caller gave up");
      await invoked(connection, sentInvocations(peer)[0]!);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      expect(sentInvocations(peer)[1]!.input).toBe("next");
      await invoked(connection, sentInvocations(peer)[1]!);
      await Promise.all([running, next]);
    } finally {
      connection.disconnect();
    }
  });

  it("rejects running and queued calls when the Computer disconnects", async () => {
    const { gateway, peer, connection } = await connect();
    const calls = [1, 2, 3].map(() =>
      gateway.invokeModel("runner-local", request()),
    );
    await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
    connection.disconnect();
    for (const call of calls) {
      await expect(call).rejects.toBeInstanceOf(LocalComputerOfflineError);
    }
    await expect(
      gateway.invokeModel("runner-local", request()),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("refuses a Runtime that is not ready", async () => {
    const current = await connect(
      {
        ...invokingHello(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["codex"],
          link: "api",
        }),
      },
      defaultAgentPlacement(),
    );
    try {
      for (const runtimeType of ["claude", "pi"] as const) {
        expect(
          current.gateway.supportsModelInvoke("runner-local", runtimeType),
        ).toBe(false);
      }
      await expect(
        current.gateway.invokeModel(
          "runner-local",
          request({ runtimeType: "claude" }),
        ),
      ).rejects.toBeInstanceOf(RunnerModelInvokeUnavailableError);
      expect(sentInvocations(current.peer)).toEqual([]);
    } finally {
      current.connection.disconnect();
    }
  });

  it("sends Skill-sized instructions within the 3 MiB prompt", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const instructions = "i".repeat(250_000);
      const pending = gateway.invokeModel(
        "runner-local",
        request({ instructions }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const [command] = sentInvocations(peer);
      expect(command!.instructions).toBe(instructions);
      await invoked(connection, command!);
      await expect(pending).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      connection.disconnect();
    }
  });

  it("sends explicit model only to Computers at or above 0.62.0", async () => {
    const current = await connect({
      ...invokingHello(),
      daemon_version: "0.62.0",
    });
    try {
      const pending = current.gateway.invokeModel(
        "runner-local",
        request({ model: "gpt-5.4" }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(1),
      );
      const [command] = sentInvocations(current.peer);
      expect(command!.model).toBe("gpt-5.4");
      await invoked(current.connection, command!);
      await expect(pending).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      current.connection.disconnect();
    }

    const older = await connect({
      ...invokingHello(),
      daemon_version: "0.61.0",
    });
    try {
      const pending = older.gateway.invokeModel(
        "runner-local",
        request({ model: "gpt-5.4" }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(older.peer)).toHaveLength(1),
      );
      const [command] = sentInvocations(older.peer);
      expect(command!.model).toBeUndefined();
      await invoked(older.connection, command!);
      await expect(pending).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      older.connection.disconnect();
    }
  });

  it("sets wake_local_model by call kind and sends it only to Computers at or above 0.69.0", async () => {
    const current = await connect({
      ...invokingHello(),
      daemon_version: "0.69.0",
    });
    try {
      const bg = current.gateway.invokeModel(
        "runner-local",
        request({ queue: queued("wiki") }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(1),
      );
      expect(sentInvocations(current.peer)[0]!.wake_local_model).toBe(false);
      await invoked(current.connection, sentInvocations(current.peer)[0]!);
      await expect(bg).resolves.toMatchObject({ outcome: "completed" });

      const interactive = current.gateway.invokeModel(
        "runner-local",
        request({ queue: queued("approval") }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(2),
      );
      expect(sentInvocations(current.peer)[1]!.wake_local_model).toBe(true);
      await invoked(current.connection, sentInvocations(current.peer)[1]!);
      await expect(interactive).resolves.toMatchObject({
        outcome: "completed",
      });
    } finally {
      current.connection.disconnect();
    }

    const older = await connect({
      ...invokingHello(),
      daemon_version: "0.68.0",
    });
    try {
      const pending = older.gateway.invokeModel(
        "runner-local",
        request({ queue: queued("memory") }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(older.peer)).toHaveLength(1),
      );
      expect(sentInvocations(older.peer)[0]!.wake_local_model).toBeUndefined();
      await invoked(older.connection, sentInvocations(older.peer)[0]!);
      await expect(pending).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      older.connection.disconnect();
    }
  });

  it("forwards none reasoning_effort on 0.72.0+ or dev and downgrades to low on older Daemons", async () => {
    for (const daemonVersion of ["0.72.0", "0.87.0"]) {
      const supported = await connect({
        ...invokingHello(),
        daemon_version: daemonVersion,
      });
      try {
        const pending = supported.gateway.invokeModel(
          "runner-local",
          request({ reasoningEffort: "none" }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(supported.peer)).toHaveLength(1),
        );
        expect(sentInvocations(supported.peer)[0]!.reasoning_effort).toBe(
          "none",
        );
        await invoked(
          supported.connection,
          sentInvocations(supported.peer)[0]!,
        );
        await expect(pending).resolves.toMatchObject({ outcome: "completed" });
      } finally {
        supported.connection.disconnect();
      }
    }

    const older = await connect({
      ...invokingHello(),
      daemon_version: "0.71.0",
    });
    try {
      const pending = older.gateway.invokeModel(
        "runner-local",
        request({ reasoningEffort: "none" }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(older.peer)).toHaveLength(1),
      );
      expect(sentInvocations(older.peer)[0]!.reasoning_effort).toBe("low");
      await invoked(older.connection, sentInvocations(older.peer)[0]!);
      await expect(pending).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      older.connection.disconnect();
    }
  });

  it("grants extra cold-load wait grace to interactive Pi calls targeting a standby local model", async () => {
    const standbyPiModel = "localmodels-lib-qwen3-4b/Qwen3-4B-Q4_K_M";
    const legacyStandbyPiModel = `localmodels-library/${standbyPiModel}`;
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        daemon_version: "0.69.0",
        runtimes: ["pi"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"], link: "api" }),
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
    );
    try {
      await connection.receive({
        type: "runner.local_models",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-11-25T10:00:00.000Z",
        revision: 1,
        local_models: {
          available: true,
          observed_at: "2026-11-25T10:00:00.000Z",
          tool_version: "0.9.0",
          pools: [],
          models: [
            {
              id: "qwen3-4b:Q4_K_M",
              name: "Qwen3 4B",
              description: "",
              quant: "Q4_K_M",
              vision: false,
              fit: "unified",
              pool: "unified",
              state: "idle",
              pi_model: standbyPiModel,
              download_bytes: 1,
              memory_bytes: 1,
              context_tokens: 32768,
              recommended: true,
              availability: { downloadable: true },
            },
          ],
        },
      });
      vi.useFakeTimers();
      try {
        const pending = gateway.invokeModel(
          "runner-local",
          request({
            runtimeType: "pi",
            model: legacyStandbyPiModel,
            timeoutMs: 15_000,
            queue: queued("approval"),
          }),
        );
        await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
        expect(sentInvocations(peer)[0]!.wake_local_model).toBe(true);

        // Past the default timeout + 30s reply grace (45s), still waiting inside the +120s cold-load grace.
        let settled = false;
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        await vi.advanceTimersByTimeAsync(90_000);
        expect(settled).toBe(false);

        await invoked(connection, sentInvocations(peer)[0]!);
        await expect(pending).resolves.toMatchObject({ outcome: "completed" });
      } finally {
        vi.useRealTimers();
      }
    } finally {
      connection.disconnect();
    }
  });

  it("rejects a prompt over 3 MiB before it reaches the Computer", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      await expect(
        gateway.invokeModel(
          "runner-local",
          request({ input: "€".repeat(1_048_577) }),
        ),
      ).rejects.toThrow("Model invocation prompt exceeds 3 MiB");
      expect(sentInvocations(peer)).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("isolates live model invocations and ModelQueue waiters from delayed disconnect of a replaced connection", async () => {
    const { gateway, peer: firstPeer, connection: first } = await connect();
    const staleCall = gateway
      .invokeModel("runner-local", request({ input: "epoch-1" }))
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(sentInvocations(firstPeer)).toHaveLength(1));

    // Replace the connection while first's socket close is still pending asynchronously.
    const secondPeer = new RecordingPeer();
    const second = await acceptReadyConnection(
      gateway,
      secondPeer,
      invokingHello(),
    );
    try {
      expect(firstPeer.closed).toEqual([
        { code: 1012, reason: "Runner connection replaced" },
      ]);
      // The epoch-1 in-flight call fails on replacement and releases its ModelQueue slot.
      await expect(staleCall).resolves.toBeInstanceOf(
        LocalComputerOfflineError,
      );

      // Start a live call and queue a second waiter on the replacement connection.
      const liveCall = gateway.invokeModel(
        "runner-local",
        request({ input: "epoch-2-live", queue: queued("voice_ask") }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(secondPeer)).toHaveLength(1),
      );
      const queuedCall = gateway.invokeModel(
        "runner-local",
        request({ input: "epoch-2-queued", queue: queued("voice_ask") }),
      );
      expect(await settlesWithin(queuedCall, 10)).toBe(false);

      // Delayed close of the replaced socket must not abort live work or reject queued waiters.
      first.disconnect();
      expect(await settlesWithin(liveCall, 10)).toBe(false);
      expect(await settlesWithin(queuedCall, 10)).toBe(false);

      await invoked(second, sentInvocations(secondPeer)[0]!);
      await expect(liveCall).resolves.toMatchObject({ outcome: "completed" });
      await vi.waitFor(() =>
        expect(sentInvocations(secondPeer)).toHaveLength(2),
      );
      expect(sentInvocations(secondPeer)[1]!.input).toBe("epoch-2-queued");
      await invoked(second, sentInvocations(secondPeer)[1]!);
      await expect(queuedCall).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      second.disconnect();
    }
  });

  it("aborts an active background probe and yields probing calls when a waiting_background Run resumes", async () => {
    const { gateway, peer, connection } = await connect();
    try {
      const usage = {
        input_tokens: 4_000,
        cached_input_tokens: 0,
        output_tokens: 100,
      };
      // Build the lone-unit baseline so ModelQueue allows silent background probing.
      for (let i = 0; i < 3; i++) {
        const base = gateway.invokeModel(
          "runner-local",
          request({ input: `base ${i}`, queue: queued("memory") }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(peer)).toHaveLength(i + 1),
        );
        await invoked(
          connection,
          sentInvocations(peer)[i]!,
          "completed",
          usage,
        );
        await base;
      }

      const run = await gateway.startOperation({
        ...piSessionTarget(),
        ...readyContextScope("bg-probe-isolation"),
        runKind: "chat",
      });
      const start = peer.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      )!;
      await connection.receive(
        event(start, 1, {
          type: "operation.accepted",
          command_id: start.command_id,
          runner_pid: 100,
        }),
      );
      // Entering waiting_background suspends the foreground lease and allows a silent probe.
      await connection.receive(
        event(start, 2, {
          type: "operation.event",
          event: {
            type: "run.background_waiting",
            observed_at_unix_ms: 1000,
            tools: [
              {
                call_id: "bg-1",
                tool_name: "schedule",
                started_at_unix_ms: 1000,
              },
            ],
          },
        }),
      );

      const probeA = gateway.invokeModel(
        "runner-local",
        request({ input: "probe-a", queue: queued("memory") }),
      );
      const probeB = gateway.invokeModel(
        "runner-local",
        request({ input: "probe-b", queue: queued("memory") }),
      );
      probeA.catch(() => undefined);
      probeB.catch(() => undefined);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(5));
      const [cmdA, cmdB] = sentInvocations(peer).slice(3);

      // Resuming the foreground Run must abort the probe and yield both probing background calls.
      await connection.receive(
        event(start, 3, {
          type: "operation.event",
          event: {
            type: "run.background_resumed",
            observed_at_unix_ms: 1100,
            trigger: "user_input",
          },
        }),
      );
      await vi.waitFor(() => expect(sentCancels(peer)).toHaveLength(2));
      expect(sentCancels(peer).map((cancel) => cancel.invoke_id)).toEqual(
        expect.arrayContaining([cmdA!.invoke_id, cmdB!.invoke_id]),
      );
      await invoked(connection, cmdA!, "canceled");
      await invoked(connection, cmdB!, "canceled");
      await expect(probeA).rejects.toBeInstanceOf(
        RunnerModelInvokeYieldedError,
      );
      await expect(probeB).rejects.toBeInstanceOf(
        RunnerModelInvokeYieldedError,
      );

      await connection.receive(
        event(start, 4, {
          type: "operation.completed",
          result: {
            type: "run",
            final_response: "done",
            session: { thread_id: "thread-1" },
          },
        }),
      );
      await expect(run.result).resolves.toMatchObject({ type: "run" });
    } finally {
      connection.disconnect();
    }
  });

  it("accounts for cache writes while distinguishing legacy uncached Claude/Pi payloads in modelSignal", () => {
    expect(
      modelSignal(
        {
          outcome: "completed",
          duration_ms: 420,
          usage: {
            input_tokens: 10_800,
            cached_input_tokens: 10_000,
            cache_write_input_tokens: 300,
            input_includes_cached: true,
            output_tokens: 20,
            reasoning_tokens: 5,
          },
        },
        "claude",
      ),
    ).toEqual({
      type: "latency",
      source: "call",
      latencyMs: 420,
      endedMsAgo: 0,
      // 10_800 - 10_000 = 800 (500 uncached + 300 cache write), plus 10 * 20 output = 1000.
      workTokens: 1_000,
    });

    // Legacy Daemon on Claude/Pi without input_includes_cached reports uncached input_tokens.
    expect(
      modelSignal(
        {
          outcome: "completed",
          duration_ms: 210,
          usage: {
            input_tokens: 500,
            cached_input_tokens: 10_000,
            output_tokens: 10,
          },
        },
        "claude",
      ),
    ).toEqual({
      type: "latency",
      source: "call",
      latencyMs: 210,
      endedMsAgo: 0,
      workTokens: 600,
    });
  });

  it("records model_invoke receipt usage once for completed, yielded, and caller-aborted calls", async () => {
    const usageEvents: RunnerModelInvokeUsageEvent[] = [];
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        runtimes: ["pi"],
        runtime_diagnostics: runtimeDiagnostics({
          ready: ["pi"],
          link: "api",
        }),
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
      { onModelInvokeUsage: (entry) => usageEvents.push(entry) },
    );
    try {
      // 1. Completed call with usage.
      const firstPromise = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          model: "localmodels/qwen-sonnet",
          queue: queued("memory"),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const firstCmd = sentInvocations(peer)[0]!;
      await invoked(connection, firstCmd, "completed", {
        input_tokens: 550,
        cached_input_tokens: 400,
        cache_write_input_tokens: 50,
        input_includes_cached: true,
        output_tokens: 30,
        reasoning_tokens: 10,
      });
      await expect(firstPromise).resolves.toMatchObject({
        outcome: "completed",
      });
      // Duplicate receipt for same invoke_id is ignored.
      await invoked(connection, firstCmd, "completed", {
        input_tokens: 999,
        cached_input_tokens: 0,
        output_tokens: 1,
      });

      // 2. Caller aborts before receipt arrives; receipt must still account usage once.
      const abortController = new AbortController();
      const abortedPromise = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          model: "localmodels/qwen-haiku",
          signal: abortController.signal,
          queue: queued("agent_memory"),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(2));
      const abortedCmd = sentInvocations(peer)[1]!;
      abortController.abort(new Error("caller gave up"));
      await expect(abortedPromise).rejects.toThrow("caller gave up");
      await invoked(connection, abortedCmd, "completed", {
        input_tokens: 120,
        cached_input_tokens: 20,
        input_includes_cached: true,
        output_tokens: 15,
      });

      // 3. Yielded background call canceled with usage records before rejecting with YieldedError.
      const yieldPromise = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          queue: queued("wiki"),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(3));
      const yieldCmd = sentInvocations(peer)[2]!;
      const blocking = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          queue: queued("approval", "op-yield"),
        }),
      );
      await vi.waitFor(() => expect(sentCancels(peer)).toHaveLength(1));
      await invoked(connection, yieldCmd, "canceled", {
        input_tokens: 300,
        cached_input_tokens: 100,
        input_includes_cached: true,
        output_tokens: 8,
      });
      await expect(yieldPromise).rejects.toBeInstanceOf(
        RunnerModelInvokeYieldedError,
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(4));
      await invoked(connection, sentInvocations(peer)[3]!, "completed");
      await expect(blocking).resolves.toMatchObject({ outcome: "completed" });

      const base = { runtimeType: "pi", tenantId: "tenant-acme" };
      const usageEntry = (
        input_tokens: number,
        cached_input_tokens: number,
        output_tokens: number,
        extra: Record<string, number> = {},
      ) => ({
        input_tokens,
        cached_input_tokens,
        input_includes_cached: true,
        output_tokens,
        ...extra,
      });
      expect(usageEvents).toEqual([
        {
          ...base,
          kind: "memory",
          model: "localmodels/qwen-sonnet",
          outcome: "completed",
          usage: usageEntry(550, 400, 30, {
            cache_write_input_tokens: 50,
            reasoning_tokens: 10,
          }),
        },
        {
          ...base,
          kind: "agent_memory",
          model: "localmodels/qwen-haiku",
          outcome: "completed",
          usage: usageEntry(120, 20, 15),
        },
        {
          ...base,
          kind: "wiki",
          outcome: "canceled",
          usage: usageEntry(300, 100, 8),
        },
      ]);
    } finally {
      connection.disconnect();
    }
  });

  it("keeps a two-slot local Pi model at confirmed limit two and clamps background medium effort to low so interactive Room Runs are not starved", async () => {
    const piDiagnostics = runtimeDiagnostics({
      ready: ["pi"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: "local/qwen-27b",
                label: "Qwen 27B",
                allowed_reasoning_effort: ["none", "low", "high"] as (
                  | "none"
                  | "low"
                  | "high"
                )[],
                is_default: true,
                link: "api" as const,
              },
            ],
          }
        : diag,
    ) as RunnerHello["runtime_diagnostics"];
    let now = 10_000;
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        runtimes: ["pi"],
        runtime_diagnostics: piDiagnostics,
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi", model: "local/qwen-27b" },
      }),
      { now: () => now },
    );
    const model = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [],
    });
    const placement = {
      tenantId: "tenant-acme",
      ownerActorId: "human-alice",
      agentId: "agent-another-me",
      computerId: "runner-local",
      runtimeType: "pi" as const,
    };
    const usage = {
      input_tokens: 4_000,
      cached_input_tokens: 0,
      output_tokens: 100,
    };
    const replyWithDuration = (
      command: Pick<ModelInvoke, "command_id" | "invoke_id">,
      durationMs: number,
    ) =>
      connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: command.command_id,
        runner_id: "runner-local",
        invoke_id: command.invoke_id,
        outcome: "completed",
        text: '{"summary":"ok"}',
        duration_ms: durationMs,
        usage,
      });
    try {
      // Three lone background calls establish the baseline.
      for (let i = 0; i < 3; i++) {
        const base = model.text({
          kind: "memory",
          key: `base:${i}`,
          placement,
          effort: "medium",
          input: `base ${i}`,
        });
        await vi.waitFor(() =>
          expect(sentInvocations(peer)).toHaveLength(i + 1),
        );
        expect(sentInvocations(peer)[i]!.reasoning_effort).toBe("low");
        now += 900;
        await replyWithDuration(sentInvocations(peer)[i]!, 900);
        await base;
      }

      // Two concurrent background calls pass the two-slot probe -> confirmed = 2.
      const p1 = model.text({
        kind: "memory",
        key: "probe2:1",
        placement,
        effort: "medium",
        input: "p1",
      });
      const p2 = model.text({
        kind: "wiki",
        key: "probe2:2",
        placement,
        effort: "medium",
        input: "p2",
      });
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(5));
      now += 950;
      await replyWithDuration(sentInvocations(peer)[3]!, 950);
      await replyWithDuration(sentInvocations(peer)[4]!, 950);
      await Promise.all([p1, p2]);

      // Four concurrent background calls trigger a fixed wave of 3 for probe 3.
      const b1 = model.text({
        kind: "memory",
        key: "burst:1",
        placement,
        effort: "medium",
        input: "b1",
      });
      const b2 = model.text({
        kind: "memory",
        key: "burst:2",
        placement,
        effort: "medium",
        input: "b2",
      });
      const b3 = model.text({
        kind: "wiki",
        key: "burst:3",
        placement,
        effort: "medium",
        input: "b3",
      });
      const b4 = model.text({
        kind: "wiki",
        key: "burst:4",
        placement,
        effort: "medium",
        input: "b4",
      });
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(8));
      const [cmd1, cmd2, cmd3] = sentInvocations(peer).slice(5);
      expect([cmd1, cmd2, cmd3].map((c) => c!.reasoning_effort)).toEqual([
        "low",
        "low",
        "low",
      ]);

      // Two fast slots finish; b4 stays queued until b3 settles.
      now += 900;
      await replyWithDuration(cmd1!, 900);
      await replyWithDuration(cmd2!, 900);
      expect(sentInvocations(peer)).toHaveLength(8);

      // b3 queued on the 2-slot server (1.56x slowdown): probe 3 fails and
      // confirmed limit stays at 2.
      now += 500;
      await replyWithDuration(cmd3!, 1_400);
      await Promise.all([b1, b2, b3]);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(9));
      const cmd4 = sentInvocations(peer)[8]!;

      // With b4 occupying slot 1, a second background Wiki call waits instead
      // of saturating slot 2, while an interactive Room chat Run starts at once.
      const b5 = model.text({
        kind: "wiki",
        key: "burst:5",
        placement,
        effort: "medium",
        input: "b5",
      });
      const baseTarget = sessionTarget();
      const chat = gateway.startOperation({
        ...baseTarget,
        agentId: "agent-another-me",
        runKind: "chat",
        request: {
          ...baseTarget.request,
          runtime: { type: "pi", model: "local/qwen-27b" },
        },
      });
      await expect(settlesWithin(chat, 100)).resolves.toBe(true);
      expect(sentInvocations(peer)).toHaveLength(9);

      const chatOp = await chat;
      const start = peer.sent.find(
        (envelope): envelope is OperationStart =>
          envelope.type === "operation.start" &&
          envelope.operation_id === chatOp.operationId,
      )!;
      await connection.receive(
        event(start, 1, {
          type: "operation.accepted",
          command_id: start.command_id,
          runner_pid: 200,
        }),
      );
      await connection.receive(
        event(start, 2, {
          type: "operation.completed",
          result: {
            type: "run",
            final_response: "hi",
            session: { thread_id: "thread-chat" },
          },
        }),
      );
      await chatOp.result;
      await replyWithDuration(cmd4, 900);
      await b4;
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(10));
      now += 900;
      await replyWithDuration(sentInvocations(peer)[9]!, 900);
      await b5;
    } finally {
      model.close();
      connection.disconnect();
    }
  });

  it("defers starting the next probe wave until the finishing background call releases its lease", async () => {
    let now = 10_000;
    const { gateway, peer, connection } = await connect(
      invokingHello(),
      defaultAgentPlacement(),
      { now: () => now },
    );
    const usage = {
      input_tokens: 4_000,
      cached_input_tokens: 0,
      output_tokens: 100,
    };
    try {
      // Establish the first two baseline samples cleanly.
      for (let i = 0; i < 2; i++) {
        const pending = gateway.invokeModel(
          "runner-local",
          request({ input: `base ${i}`, queue: queued("memory") }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(peer)).toHaveLength(i + 1),
        );
        now += 900;
        await invoked(
          connection,
          sentInvocations(peer)[i]!,
          "completed",
          usage,
        );
        await pending;
      }

      // Queue two background calls behind the 3rd baseline call, plus two more
      // behind that wave so promotion 1 -> 2 finishes with exactly 2 waiters.
      const base3 = gateway.invokeModel(
        "runner-local",
        request({ input: "base 2", queue: queued("memory") }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(3));
      const p1 = gateway.invokeModel(
        "runner-local",
        request({ input: "probe 1", queue: queued("memory") }),
      );
      const p2 = gateway.invokeModel(
        "runner-local",
        request({ input: "probe 2", queue: queued("memory") }),
      );
      const tail1 = gateway.invokeModel(
        "runner-local",
        request({ input: "tail 1", queue: queued("wiki") }),
      );
      const tail2 = gateway.invokeModel(
        "runner-local",
        request({ input: "tail 2", queue: queued("wiki") }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentInvocations(peer)).toHaveLength(3);

      // Finishing base3 must release its lease before launching probe 2 so BOTH
      // p1 and p2 start together in a real P=2 wave (not just p1 alone).
      now += 900;
      await invoked(connection, sentInvocations(peer)[2]!, "completed", usage);
      await base3;
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(5));
      const [cmdP1, cmdP2] = sentInvocations(peer).slice(3);

      // Both probe-2 calls complete at baseline speed -> confirmed promotes to 2.
      // Only two background calls [tail1, tail2] remain queued, so NO phantom
      // P=3 wave may start: only tail1 is admitted under softLimit(2) = 1.
      now += 900;
      await invoked(connection, cmdP1!, "completed", usage);
      await invoked(connection, cmdP2!, "completed", usage);
      await Promise.all([p1, p2]);
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(6));
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentInvocations(peer)).toHaveLength(6);
      expect(sentInvocations(peer)[5]!.input).toBe("tail 1");

      now += 900;
      await invoked(connection, sentInvocations(peer)[5]!, "completed", usage);
      await tail1;
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(7));
      now += 900;
      await invoked(connection, sentInvocations(peer)[6]!, "completed", usage);
      await tail2;
    } finally {
      connection.disconnect();
    }
  });

  it("gates stream_deltas and expected_session_instance_id behind 0.78.0, fails fast with session_mismatch on older Daemons, and forwards model_invoke.delta frames to onDelta", async () => {
    for (const daemonVersion of ["0.78.0", "0.87.0"]) {
      const current = await connect({
        ...invokingHello(),
        daemon_version: daemonVersion,
      });
      try {
        const received: string[] = [];
        const pending = current.gateway.invokeModel(
          "runner-local",
          request({
            queue: queued("voice_live"),
            sessionKey: "voice-sess-1",
            expectedSessionInstanceId: "inst-abc",
            onDelta: (delta) => received.push(delta),
          }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(current.peer)).toHaveLength(1),
        );
        const cmd = sentInvocations(current.peer)[0]!;
        expect(cmd.stream_deltas).toBe(true);
        expect(cmd.expected_session_instance_id).toBe("inst-abc");

        await current.connection.receive({
          type: "model_invoke.delta",
          command_id: cmd.command_id,
          runner_id: "runner-local",
          invoke_id: cmd.invoke_id,
          seq: 1,
          delta: '{"speech":"Hi',
        });
        await current.connection.receive({
          type: "model_invoke.delta",
          command_id: cmd.command_id,
          runner_id: "runner-local",
          invoke_id: cmd.invoke_id,
          seq: 2,
          delta: ' there"}',
        });
        expect(received).toEqual(['{"speech":"Hi', ' there"}']);

        await invoked(current.connection, cmd);
        await expect(pending).resolves.toMatchObject({ outcome: "completed" });
      } finally {
        current.connection.disconnect();
      }
    }

    for (const legacyVersion of ["0.74.0", "0.76.0", "0.77.0"]) {
      const legacy = await connect({
        ...invokingHello(),
        daemon_version: legacyVersion,
      });
      try {
        // Without expectedSessionInstanceId, legacy Daemons omit stream_deltas
        // and execute normally.
        const pending = legacy.gateway.invokeModel(
          "runner-local",
          request({
            queue: queued("voice_live"),
            sessionKey: "voice-sess-1",
            onDelta: () => undefined,
          }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(legacy.peer)).toHaveLength(1),
        );
        expect(sentInvocations(legacy.peer)[0]!.stream_deltas).toBeUndefined();
        expect(
          sentInvocations(legacy.peer)[0]!.expected_session_instance_id,
        ).toBeUndefined();
        await invoked(legacy.connection, sentInvocations(legacy.peer)[0]!);
        await pending;

        // With expectedSessionInstanceId set on < 0.78.0, fail fast with
        // session_mismatch without sending any frame to the Daemon.
        const mismatch = await legacy.gateway.invokeModel(
          "runner-local",
          request({
            queue: queued("voice_live"),
            sessionKey: "voice-sess-1",
            expectedSessionInstanceId: "inst-abc",
            onDelta: () => undefined,
          }),
        );
        expect(mismatch).toEqual({
          outcome: "failed",
          duration_ms: 0,
          reason: "Resident model session is no longer active",
          session_mismatch: true,
        });
        expect(sentInvocations(legacy.peer)).toHaveLength(1);
      } finally {
        legacy.connection.disconnect();
      }
    }
  });

  it("cancels an abandoned interactive voice_live invocation on the Computer so a replacement turn is not blocked", async () => {
    const current = await connect();
    try {
      const abort = new AbortController();
      const first = current.gateway.invokeModel(
        "runner-local",
        request({
          input: "first turn",
          queue: queued("voice_live"),
          signal: abort.signal,
        }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(1),
      );
      const firstCmd = sentInvocations(current.peer)[0]!;

      const second = current.gateway.invokeModel(
        "runner-local",
        request({
          input: "barge-in replacement",
          queue: queued("voice_live"),
        }),
      );
      abort.abort(new Error("barge-in"));
      await expect(first).rejects.toThrow("barge-in");

      await vi.waitFor(() => expect(sentCancels(current.peer)).toHaveLength(1));
      expect(sentCancels(current.peer)[0]).toMatchObject({
        type: "cancel",
        target: "model_invoke",
        invoke_id: firstCmd.invoke_id,
        reason: "scheduler_yield",
      });

      await invoked(current.connection, firstCmd, "canceled");
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(2),
      );
      const secondCmd = sentInvocations(current.peer)[1]!;
      expect(secondCmd.input).toBe("barge-in replacement");
      await invoked(current.connection, secondCmd);
      await expect(second).resolves.toMatchObject({ outcome: "completed" });
    } finally {
      current.connection.disconnect();
    }
  });

  it("defers cancel:model_invoke until execute send finishes and avoids unhandledRejection when aborted during in-flight send", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const current = await connect();
    try {
      const originalSend = current.peer.send.bind(current.peer);
      let releaseExecuteSend!: () => void;
      let rejectExecuteSend!: (error: Error) => void;
      let holdNextExecute: "resolve" | "reject" | undefined = "resolve";
      let executeSendStarted!: () => void;
      let executeStarted = new Promise<void>((resolve) => {
        executeSendStarted = resolve;
      });
      const frameOrder: string[] = [];

      current.peer.send = async (envelope) => {
        if (
          envelope.type === "execute" &&
          envelope.kind === "model_invoke" &&
          holdNextExecute !== undefined
        ) {
          const mode = holdNextExecute;
          holdNextExecute = undefined;
          executeSendStarted();
          await new Promise<void>((resolve, reject) => {
            releaseExecuteSend = resolve;
            rejectExecuteSend = reject;
          });
          if (mode === "resolve") {
            frameOrder.push(`execute:${envelope.invoke_id}`);
            await originalSend(envelope);
          }
          return;
        }
        if (envelope.type === "cancel" && envelope.target === "model_invoke") {
          frameOrder.push(`cancel:${envelope.invoke_id}`);
        }
        await originalSend(envelope);
      };

      // 1. Abort while execute send is in-flight; cancel must wait until execute resolves.
      const abort1 = new AbortController();
      const first = current.gateway.invokeModel(
        "runner-local",
        request({
          input: "in-flight abort",
          queue: queued("voice_live"),
          signal: abort1.signal,
        }),
      );
      await executeStarted;
      abort1.abort(new Error("aborted while sending"));
      // Yield to the event loop so any premature cancel or unhandledRejection would fire.
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentCancels(current.peer)).toHaveLength(0);
      expect(unhandled).toEqual([]);

      releaseExecuteSend();
      await expect(first).rejects.toThrow("aborted while sending");
      await vi.waitFor(() => expect(sentCancels(current.peer)).toHaveLength(1));
      const firstCmd = sentInvocations(current.peer)[0]!;
      expect(frameOrder).toEqual([
        `execute:${firstCmd.invoke_id}`,
        `cancel:${firstCmd.invoke_id}`,
      ]);
      await invoked(current.connection, firstCmd, "canceled");

      // 2. Abort while execute send is in-flight and execute send fails: never send cancel.
      holdNextExecute = "reject";
      executeStarted = new Promise<void>((resolve) => {
        executeSendStarted = resolve;
      });
      const abort2 = new AbortController();
      const second = current.gateway.invokeModel(
        "runner-local",
        request({
          input: "in-flight send failure",
          queue: queued("voice_live"),
          signal: abort2.signal,
        }),
      );
      await executeStarted;
      abort2.abort(new Error("aborted before transport failure"));
      await new Promise((resolve) => setImmediate(resolve));
      rejectExecuteSend(new Error("socket closed"));
      await expect(second).rejects.toThrow("aborted before transport failure");
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentCancels(current.peer)).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      current.connection.disconnect();
    }
  });

  it("resolves Pi aliases onto one lane across RunnerOperations and RunnerSessionCompaction", async () => {
    const localModel = "localmodels-lib-qwen4/qwen4";
    const byokModel = "localmodels-byok/grok";
    const piDiagnostics = runtimeDiagnostics({
      ready: ["pi"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: localModel,
                label: "Qwen4",
                allowed_reasoning_effort: [],
                is_default: true,
                link: "api" as const,
              },
              {
                id: byokModel,
                label: "Grok",
                allowed_reasoning_effort: [],
                is_default: false,
                link: "api" as const,
              },
            ],
          }
        : diag,
    ) as RunnerHello["runtime_diagnostics"];
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        runtimes: ["pi"],
        runtime_diagnostics: piDiagnostics,
      },
      defaultAgentPlacement({
        runtime: { type: "pi", model: localModel },
      }),
      { heartbeatTimeoutMs: 60_000, now: () => Date.now() },
    );
    try {
      const sentCompactions = () =>
        peer.sent.filter(
          (envelope) =>
            envelope.type === "execute" && envelope.kind === "session_compact",
        );

      const opTarget = sessionTarget();
      const localRun = await gateway.startOperation({
        ...opTarget,
        runKind: "chat",
        request: {
          ...opTarget.request,
          runtime: { type: "pi", model: "localmodels/localmodels-agent" },
        },
      });
      const start = peer.sent.find(
        (envelope): envelope is OperationStart =>
          envelope.type === "operation.start",
      )!;
      await connection.receive(
        event(start, 1, {
          type: "operation.accepted",
          command_id: start.command_id,
          runner_pid: 101,
        }),
      );

      // Compaction targeting pi-default resolves to localModel and must wait behind the 1-slot local Run.
      const localCompaction = gateway.compactParkedSession(
        {
          runnerId: "runner-local",
          agentId: "agent-reviewer",
          executionContextKey: "context-compact-local",
        },
        {
          runtimeType: "pi",
          fallbackModel: "pi-default",
          signal: new AbortController().signal,
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentCompactions()).toHaveLength(0);

      // Compaction targeting BYOK runs in its own lane immediately.
      const byokCompaction = gateway.compactParkedSession(
        {
          runnerId: "runner-local",
          agentId: "agent-reviewer",
          executionContextKey: "context-compact-byok",
        },
        {
          runtimeType: "pi",
          fallbackModel: byokModel,
          signal: new AbortController().signal,
        },
      );
      await vi.waitFor(() => expect(sentCompactions()).toHaveLength(1));
      const byokCompactCmd = sentCompactions()[0]!;
      expect(byokCompactCmd).toMatchObject({
        type: "execute",
        kind: "session_compact",
        execution_context_key: "context-compact-byok",
      });
      if (
        byokCompactCmd.type === "execute" &&
        byokCompactCmd.kind === "session_compact"
      ) {
        await connection.receive({
          type: "executed",
          kind: "session_compact",
          command_id: byokCompactCmd.command_id,
          runner_id: "runner-local",
          compact_id: byokCompactCmd.compact_id,
          execution_context_key: "context-compact-byok",
          outcome: "compacted",
          pre_tokens: 10_000,
          duration_ms: 100,
        });
      }
      await expect(byokCompaction).resolves.toMatchObject({
        outcome: "compacted",
      });
      // Still held while localRun holds the 1 local slot.
      expect(sentCompactions()).toHaveLength(1);

      // Finishing localRun leaves the single-slot local lane warm for the
      // foreground quiet window before admitting the pi-default compaction.
      vi.useFakeTimers();
      try {
        await connection.receive(
          event(start, 2, {
            type: "operation.completed",
            result: { type: "run", final_response: "done", session: {} },
          }),
        );
        await localRun.result;
        expect(sentCompactions()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(
          CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS,
        );
        expect(sentCompactions()).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
      const localCompactCmd = sentCompactions()[1]!;
      expect(localCompactCmd).toMatchObject({
        type: "execute",
        kind: "session_compact",
        execution_context_key: "context-compact-local",
      });
      if (
        localCompactCmd.type === "execute" &&
        localCompactCmd.kind === "session_compact"
      ) {
        await connection.receive({
          type: "executed",
          kind: "session_compact",
          command_id: localCompactCmd.command_id,
          runner_id: "runner-local",
          compact_id: localCompactCmd.compact_id,
          execution_context_key: "context-compact-local",
          outcome: "compacted",
          pre_tokens: 12_000,
          duration_ms: 120,
        });
      }
      await expect(localCompaction).resolves.toMatchObject({
        outcome: "compacted",
      });
    } finally {
      connection.disconnect();
    }
  });

  it("isolates yieldCall, yieldFor, and borrowModelPlace across Pi local, BYOK, and unmodeled lanes", async () => {
    const localModel = "localmodels-lib-qwen4/qwen4";
    const byokModel = "localmodels-byok/grok";
    const piDiagnostics = runtimeDiagnostics({
      ready: ["pi"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: byokModel,
                label: "Grok",
                allowed_reasoning_effort: [],
                is_default: true,
                link: "api" as const,
              },
              {
                id: localModel,
                label: "Qwen4",
                allowed_reasoning_effort: [],
                is_default: false,
                link: "api" as const,
              },
            ],
          }
        : diag,
    ) as RunnerHello["runtime_diagnostics"];
    const { gateway, peer, connection } = await connect(
      {
        ...invokingHello(),
        runtimes: ["pi"],
        runtime_diagnostics: piDiagnostics,
      },
      defaultAgentPlacement({
        runtime: { type: "pi", model: localModel },
      }),
    );
    try {
      // 1. Background wiki call on the BYOK lane.
      const byokBg = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          model: byokModel,
          input: "byok wiki",
          queue: queued("wiki"),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(1));
      const byokBgCmd = sentInvocations(peer)[0]!;

      // 2. Yieldable chat Run on the local lane.
      const opTarget = sessionTarget();
      const localRun = await gateway.startOperation({
        ...opTarget,
        runKind: "chat",
        request: {
          ...opTarget.request,
          runtime: { type: "pi", model: localModel },
        },
      });
      const start = peer.sent.find(
        (envelope): envelope is OperationStart =>
          envelope.type === "operation.start",
      )!;
      await connection.receive(
        event(start, 1, {
          type: "operation.accepted",
          command_id: start.command_id,
          runner_pid: 102,
        }),
      );
      await connection.receive(
        event(start, 2, {
          type: "operation.event",
          event: {
            type: "run.started",
            turn_id: "turn-local",
            session: { threadId: "local-session", canYield: true },
          },
        }),
      );
      await connection.receive(
        event(start, 3, {
          type: "operation.event",
          event: {
            type: "tool.called",
            call_id: "read",
            tool_name: "read",
            input: {},
          },
        }),
      );

      // 3. Unmodeled base Pi inherits the BYOK default so both calls pass through without canceling BYOK wiki or yielding the local Run.
      const baseFirst = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          input: "base first",
          queue: queued("voice_ask"),
        }),
      );
      const baseSecond = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          input: "base second",
          queue: queued("voice_live"),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(3));
      const baseFirstCmd = sentInvocations(peer)[1]!;
      const baseSecondCmd = sentInvocations(peer)[2]!;
      expect(
        peer.sent.filter((command) => command.type === "cancel"),
      ).toHaveLength(0);

      // 4. Local approval using legacy alias borrows the local Run's lease and runs immediately.
      const localApproval = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          model: "localmodels/localmodels-agent",
          input: "local approval",
          queue: queued("approval", start.operation_id),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(4));
      const localApprovalCmd = sentInvocations(peer)[3]!;
      expect(
        peer.sent.filter((command) => command.type === "cancel"),
      ).toHaveLength(0);
      await invoked(connection, localApprovalCmd, "completed");
      await expect(localApproval).resolves.toMatchObject({
        outcome: "completed",
      });

      // 5. BYOK approval naming the local Run does NOT borrow the local lane; BYOK passes through concurrently without yielding BYOK wiki.
      const byokApproval = gateway.invokeModel(
        "runner-local",
        request({
          runtimeType: "pi",
          model: byokModel,
          input: "byok approval",
          queue: queued("approval", start.operation_id),
        }),
      );
      await vi.waitFor(() => expect(sentInvocations(peer)).toHaveLength(5));
      expect(sentCancels(peer)).toHaveLength(0);
      await invoked(connection, sentInvocations(peer)[4]!, "completed");
      await expect(byokApproval).resolves.toMatchObject({
        outcome: "completed",
      });
      await invoked(connection, byokBgCmd, "completed");
      await expect(byokBg).resolves.toMatchObject({ outcome: "completed" });

      // Drain remaining unmodeled calls and local Run cleanly.
      await invoked(connection, baseFirstCmd, "completed");
      await expect(baseFirst).resolves.toMatchObject({ outcome: "completed" });
      await invoked(connection, baseSecondCmd, "completed");
      await expect(baseSecond).resolves.toMatchObject({ outcome: "completed" });
      await connection.receive(
        event(start, 4, {
          type: "operation.completed",
          result: { type: "run", final_response: "done", session: {} },
        }),
      );
      await localRun.result;
    } finally {
      connection.disconnect();
    }
  });

  it("does not abort in-flight work on a replacement connection when the replaced connection closes later", async () => {
    const gateway = createTestRunnerGateway();
    const placement = defaultAgentPlacement({
      workspaceGrantId: "grant-owner",
    });
    const firstPeer = new RecordingPeer();
    const first = await acceptReadyConnection(
      gateway,
      firstPeer,
      invokingHello(),
      placement,
    );
    const secondPeer = new RecordingPeer();
    let second: Awaited<ReturnType<typeof acceptReadyConnection>> | undefined;
    try {
      const staleCall = gateway.invokeModel(
        "runner-local",
        request({ input: "stale" }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(firstPeer)).toHaveLength(1),
      );
      const queuedStaleCall = gateway.invokeModel(
        "runner-local",
        request({ input: "queued-stale" }),
      );

      // Replace the connection without synchronously triggering first.disconnect(),
      // mirroring an asynchronous WebSocket close on a half-open peer.
      second = await acceptReadyConnection(
        gateway,
        secondPeer,
        invokingHello(),
        placement,
      );
      await expect(staleCall).rejects.toBeInstanceOf(LocalComputerOfflineError);
      await expect(queuedStaleCall).rejects.toBeInstanceOf(
        LocalComputerOfflineError,
      );
      expect(sentInvocations(secondPeer)).toHaveLength(0);

      const activeCall = gateway.invokeModel(
        "runner-local",
        request({ input: "active" }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(secondPeer)).toHaveLength(1),
      );
      const queuedCall = gateway.invokeModel(
        "runner-local",
        request({ input: "queued" }),
      );

      // Delayed close of the replaced connection must not fail active or queued work on second.
      first.disconnect();
      await invoked(second, sentInvocations(secondPeer)[0]!);
      await expect(activeCall).resolves.toMatchObject({
        outcome: "completed",
        text: '{"summary":"ok"}',
      });
      await vi.waitFor(() =>
        expect(sentInvocations(secondPeer)).toHaveLength(2),
      );
      await invoked(second, sentInvocations(secondPeer)[1]!);
      await expect(queuedCall).resolves.toMatchObject({
        outcome: "completed",
        text: '{"summary":"ok"}',
      });
    } finally {
      first.disconnect();
      second?.disconnect();
    }
  });

  it("gates warmup on execute:model_invoke behind 0.87.0 and skips single-slot warmup when busy without yielding active work", async () => {
    for (const daemonVersion of ["0.86.0", "0.87.0"] as const) {
      const current = await connect({
        ...invokingHello(),
        daemon_version: daemonVersion,
      });
      try {
        // When idle on a 1-slot endpoint, warmup runs and sends `warmup: true` only to >= 0.87.0 / dev.
        const idleWarmup = current.gateway.invokeModel(
          "runner-local",
          request({
            input: "warmup probe",
            warmup: true,
            queue: queued("voice_live"),
          }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(current.peer)).toHaveLength(1),
        );
        const cmd = sentInvocations(current.peer)[0]!;
        if (daemonVersion === "0.86.0") {
          expect(cmd).not.toHaveProperty("warmup");
        } else {
          expect(cmd.warmup).toBe(true);
        }
        await invoked(current.connection, cmd);
        await expect(idleWarmup).resolves.toMatchObject({
          outcome: "completed",
        });

        // When a background call already holds the sole slot, warmup skips immediately without sending cancel.
        const background = current.gateway.invokeModel(
          "runner-local",
          request({
            input: "background work",
            queue: queued("memory"),
          }),
        );
        await vi.waitFor(() =>
          expect(sentInvocations(current.peer)).toHaveLength(2),
        );
        await expect(
          current.gateway.invokeModel(
            "runner-local",
            request({
              input: "busy warmup",
              warmup: true,
              queue: queued("voice_live"),
            }),
          ),
        ).rejects.toBeInstanceOf(ModelQueueSkippedError);
        expect(sentCancels(current.peer)).toHaveLength(0);
        await invoked(current.connection, sentInvocations(current.peer)[1]!);
        await expect(background).resolves.toMatchObject({
          outcome: "completed",
        });
      } finally {
        current.connection.disconnect();
      }
    }
  });

  it("cancels an abandoned voice_live_summary invocation on the Computer when its caller aborts", async () => {
    const current = await connect();
    try {
      const abort = new AbortController();
      const summary = current.gateway.invokeModel(
        "runner-local",
        request({
          input: "summarize older turns",
          queue: queued("voice_live_summary"),
          signal: abort.signal,
        }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(1),
      );
      const cmd = sentInvocations(current.peer)[0]!;
      abort.abort(new Error("user spoke"));
      await expect(summary).rejects.toThrow("user spoke");
      await vi.waitFor(() => expect(sentCancels(current.peer)).toHaveLength(1));
      expect(sentCancels(current.peer)[0]).toMatchObject({
        invoke_id: cmd.invoke_id,
      });
      await invoked(current.connection, cmd, "canceled");
    } finally {
      current.connection.disconnect();
    }
  });

  it("wires warmGroup so same-agent voice_live_summary shares a single-slot voice_live warm hold while other agents wait", async () => {
    const localModel = "localmodels-library/grok";
    const piDiagnostics = runtimeDiagnostics({
      ready: ["pi"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: localModel,
                label: "Grok",
                allowed_reasoning_effort: [],
                is_default: true,
                link: "api" as const,
                concurrency: 1,
              },
            ],
          }
        : diag,
    ) as RunnerHello["runtime_diagnostics"];
    const current = await connect(
      {
        ...invokingHello(),
        runtimes: ["pi"],
        runtime_diagnostics: piDiagnostics,
      },
      defaultAgentPlacement({ runtime: { type: "pi", model: localModel } }),
    );
    try {
      const liveTurn = current.gateway.invokeModel(
        "runner-local",
        request({
          agentId: "agent-alpha",
          runtimeType: "pi",
          model: localModel,
          sessionKey: "voice-live:s1:c1:0",
          input: "hello",
          queue: queued("voice_live"),
        }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(1),
      );
      await invoked(current.connection, sentInvocations(current.peer)[0]!);
      await expect(liveTurn).resolves.toMatchObject({ outcome: "completed" });

      // Another agent's summary is held by agent-alpha's 20s single-slot quiet window.
      const otherAgentAbort = new AbortController();
      const otherSummary = current.gateway.invokeModel(
        "runner-local",
        request({
          agentId: "agent-beta",
          runtimeType: "pi",
          model: localModel,
          sessionKey: "voice-live-summary:s2:c2:1",
          input: "summarize other agent",
          queue: queued("voice_live_summary"),
          signal: otherAgentAbort.signal,
        }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(sentInvocations(current.peer)).toHaveLength(1);

      // Same agent's summary runs immediately on agent-alpha's idle warm hold.
      const ownSummary = current.gateway.invokeModel(
        "runner-local",
        request({
          agentId: "agent-alpha",
          runtimeType: "pi",
          model: localModel,
          sessionKey: "voice-live-summary:s1:c1:1",
          input: "summarize alpha",
          queue: queued("voice_live_summary"),
        }),
      );
      await vi.waitFor(() =>
        expect(sentInvocations(current.peer)).toHaveLength(2),
      );
      await invoked(current.connection, sentInvocations(current.peer)[1]!);
      await expect(ownSummary).resolves.toMatchObject({ outcome: "completed" });

      otherAgentAbort.abort(new Error("cleanup"));
      await expect(otherSummary).rejects.toThrow("cleanup");
    } finally {
      current.connection.disconnect();
    }
  });
});
