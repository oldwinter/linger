import type {
  LocalModelsSnapshot,
  ModelInvoke,
  OperationStart,
} from "@linger/wire-contracts/runner-gateway/types";
import { parseAgentToDaemonEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerAiControlRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalAiControlError,
  LocalComputerCapabilityError,
  type LocalAiControlCommand,
  type LocalAiControlResult,
  type LocalComputerManagement,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS,
  endpointLocality,
  ModelQueue,
} from "../../../src/agent/runner-gateway/model-queue.js";
import { LOCAL_HEALTH_CONTROL_ACTIONS } from "../../../src/agent/runner-gateway/standby-policy.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
  runTarget,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const localSnapshot = (
  totalGiB: number,
  foregroundQuietMs?: number,
): LocalModelsSnapshot => ({
  available: true,
  observed_at: "2026-12-13T10:00:00.000Z",
  tool_version: "1.0.0",
  pools: [
    {
      id: "gpu:0",
      kind: "gpu",
      gpu_index: 0,
      total_bytes: totalGiB * 1024 ** 3,
      used_bytes: 4 * 1024 ** 3,
      holders: [],
    },
  ],
  models: [
    {
      id: "qwen3-8b:Q4_K_M",
      name: "Qwen3 8B",
      description: "",
      quant: "Q4_K_M",
      context_tokens: 32_768,
      vision: false,
      download_bytes: 5 * 1024 ** 3,
      memory_bytes: 5 * 1024 ** 3,
      fit: "gpu",
      recommended: true,
      availability: { downloadable: true },
      pool: "gpu:0",
      pi_model: "localmodels/qwen3-8b:Q4_K_M",
      state: "loaded",
      concurrency: 1,
    },
  ],
  ...(foregroundQuietMs !== undefined
    ? { foreground_quiet_ms: foregroundQuietMs }
    : {}),
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ModelQueue foreground_quiet_ms hot tuning and queuedMs passthrough", () => {
  const models = [
    {
      id: "localmodels/qwen3-8b:Q4_K_M",
      isDefault: true,
      link: "api" as const,
    },
  ];

  it("falls back to CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS when unset and hot-applies explicit foreground_quiet_ms", () => {
    expect(
      endpointLocality(models, localSnapshot(16), models[0]!.id)
        .foregroundHoldMs,
    ).toBe(CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS);
    expect(
      endpointLocality(models, localSnapshot(32), models[0]!.id)
        .foregroundHoldMs,
    ).toBe(0);

    // Explicit 60s stagger applies even on unconstrained 32 GiB GPU.
    expect(
      endpointLocality(models, localSnapshot(32, 60_000), models[0]!.id)
        .foregroundHoldMs,
    ).toBe(60_000);

    // Explicit 0 disables quiet window even on constrained 8 GiB GPU.
    expect(
      endpointLocality(models, localSnapshot(8, 0), models[0]!.id)
        .foregroundHoldMs,
    ).toBe(0);
  });

  it("exposes queuedMs on ModelLease and wakes background calls when foreground_quiet_ms drops to 0", async () => {
    vi.useFakeTimers();
    let now = 1_000;
    let snapshot = localSnapshot(16, 45_000);
    const endpoint = {
      computerId: "computer-1",
      runtimeType: "pi" as const,
      model: models[0]!.id,
    };
    const queue = new ModelQueue(
      () => ({ initial: 1, max: 1, pinned: true }),
      () => now,
      undefined,
      undefined,
      () => true,
      (ep) => endpointLocality(models, snapshot, ep.model),
    );

    const fgLease = await queue.acquire(
      endpoint,
      { priority: 10, kind: "chat", key: "chat-1", affinity: "room-1" },
      new AbortController().signal,
    );
    expect(fgLease.queuedMs).toBe(0);

    now += 2_500;
    let bgAdmitted = false;
    const bgPromise = queue
      .acquire(
        endpoint,
        { priority: 40, kind: "memory", key: "bg-1" },
        new AbortController().signal,
      )
      .then((lease) => {
        bgAdmitted = true;
        return lease;
      });

    // Releasing fgLease starts a 45s quiet window; background stays queued.
    fgLease.release({ outcome: "operation.completed" });
    await Promise.resolve();
    expect(bgAdmitted).toBe(false);

    // Advance 10s (still within 45s quiet window) -> still blocked.
    now += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bgAdmitted).toBe(false);

    // Hot-update snapshot to foreground_quiet_ms=0 and refreshEndpoint -> admitted immediately!
    snapshot = localSnapshot(16, 0);
    queue.refreshEndpoint({ computerId: "computer-1", runtimeType: "pi" });
    const bgLease = await bgPromise;
    expect(bgAdmitted).toBe(true);
    expect(bgLease.queuedMs).toBe(10_000);
    bgLease.release({ outcome: "completed" });
  });

  it("forwards queue_wait_ms on ModelInvoke and OperationStart to >=0.83.0 Daemons and omits it on legacy Daemons", async () => {
    let now = 5_000;
    const connect = async (daemonVersion: string) => {
      const gateway = createTestRunnerGateway({ now: () => now });
      const peer = new RecordingPeer();
      const diagnostics = runtimeDiagnostics({ ready: ["pi"], link: "api" });
      const piDiag = diagnostics.find((d) => d.type === "pi")!;
      piDiag.models = [
        {
          id: "localmodels/qwen3-8b:Q4_K_M",
          label: "Qwen3 8B",
          allowed_reasoning_effort: ["none", "low", "medium", "high"],
          link: "api",
          concurrency: 1,
        },
      ];
      const connection = await acceptReadyConnection(
        gateway,
        peer,
        {
          ...hello(),
          daemon_version: daemonVersion,
          runtimes: ["pi"],
          runtime_diagnostics: diagnostics,
        },
        defaultAgentPlacement({
          agentId: "agent-1",
          runtime: {
            type: "pi",
            model: "localmodels/qwen3-8b:Q4_K_M",
            reasoning_effort: "low",
          },
          workspaceGrantId: "grant-repo",
        }),
      );
      return { gateway, sent: peer.sent, connection };
    };

    const modern = await connect("0.87.0");
    const legacy = await connect("0.82.0");
    try {
      // Queue two ModelInvoke calls on modern (concurrency=1): second waits 1750ms.
      const first = modern.gateway.invokeModel("runner-local", {
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        agentId: "agent-1",
        runtimeType: "pi",
        model: "localmodels/qwen3-8b:Q4_K_M",
        mode: "text",
        reasoningEffort: "low",
        input: "first",
        timeoutMs: 30_000,
        queue: { priority: 5, kind: "voice_ask", key: "first" },
        signal: new AbortController().signal,
      });
      await vi.waitFor(() =>
        expect(
          modern.sent.filter(
            (frame) =>
              frame.type === "execute" && frame.kind === "model_invoke",
          ),
        ).toHaveLength(1),
      );
      const firstCmd = modern.sent.find(
        (frame): frame is ModelInvoke =>
          frame.type === "execute" && frame.kind === "model_invoke",
      )!;
      expect(firstCmd.queue_wait_ms).toBe(0);

      const second = modern.gateway.invokeModel("runner-local", {
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        agentId: "agent-1",
        runtimeType: "pi",
        model: "localmodels/qwen3-8b:Q4_K_M",
        mode: "text",
        reasoningEffort: "low",
        input: "second",
        timeoutMs: 30_000,
        queue: { priority: 5, kind: "voice_ask", key: "second" },
        signal: new AbortController().signal,
      });
      now += 1_750;
      await modern.connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: firstCmd.command_id,
        runner_id: "runner-local",
        invoke_id: firstCmd.invoke_id,
        outcome: "completed",
        text: "done-1",
        duration_ms: 1_750,
      });
      await first;

      await vi.waitFor(() =>
        expect(
          modern.sent.filter(
            (frame) =>
              frame.type === "execute" && frame.kind === "model_invoke",
          ),
        ).toHaveLength(2),
      );
      const secondCmd = modern.sent
        .filter(
          (frame): frame is ModelInvoke =>
            frame.type === "execute" && frame.kind === "model_invoke",
        )
        .at(-1)!;
      expect(secondCmd.queue_wait_ms).toBe(1_750);
      await modern.connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: secondCmd.command_id,
        runner_id: "runner-local",
        invoke_id: secondCmd.invoke_id,
        outcome: "completed",
        text: "done-2",
        duration_ms: 100,
      });
      await second;

      // Legacy 0.82.0 Daemon must NOT receive queue_wait_ms on ModelInvoke.
      const legacyCall = legacy.gateway.invokeModel("runner-local", {
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        agentId: "agent-1",
        runtimeType: "pi",
        model: "localmodels/qwen3-8b:Q4_K_M",
        mode: "text",
        reasoningEffort: "low",
        input: "legacy",
        timeoutMs: 30_000,
        queue: { priority: 5, kind: "voice_ask", key: "legacy" },
        signal: new AbortController().signal,
      });
      await vi.waitFor(() =>
        expect(
          legacy.sent.filter(
            (frame) =>
              frame.type === "execute" && frame.kind === "model_invoke",
          ),
        ).toHaveLength(1),
      );
      const legacyCmd = legacy.sent.find(
        (frame): frame is ModelInvoke =>
          frame.type === "execute" && frame.kind === "model_invoke",
      )!;
      expect(legacyCmd.queue_wait_ms).toBeUndefined();
      await legacy.connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: legacyCmd.command_id,
        runner_id: "runner-local",
        invoke_id: legacyCmd.invoke_id,
        outcome: "completed",
        text: "ok",
        duration_ms: 10,
      });
      await legacyCall;

      // OperationStart on modern includes queue_wait_ms on ContextRunStartRequest,
      // while legacy omits it.
      const baseRun = runTarget();
      const piRunRequest = {
        ...baseRun.request,
        runtime: {
          type: "pi" as const,
          model: "localmodels/qwen3-8b:Q4_K_M",
          reasoning_effort: "low" as const,
        },
      };
      const op = await modern.gateway.startOperation({
        ...baseRun,
        agentId: "agent-1",
        ownerActorId: "actor-alice",
        request: piRunRequest,
      });
      const opStart = modern.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      )!;
      expect(opStart.request.queue_wait_ms).toBe(0);
      op.result.catch(() => undefined);

      const legacyOp = await legacy.gateway.startOperation({
        ...baseRun,
        agentId: "agent-1",
        ownerActorId: "actor-alice",
        request: piRunRequest,
      });
      const legacyOpStart = legacy.sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      )!;
      expect(legacyOpStart.request.queue_wait_ms).toBeUndefined();
      legacyOp.result.catch(() => undefined);
    } finally {
      modern.connection.disconnect();
      legacy.connection.disconnect();
    }
  });
});

describe("local_health_* control action forwarding and legacy gating", () => {
  const path =
    "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-ai-control";

  const createApp = (
    localAiControl: (
      command: LocalAiControlCommand,
    ) => Promise<LocalAiControlResult>,
  ) => {
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        localAiControl,
      } as unknown as LocalComputerManagement,
      pathId: (context, name) => context.req.param(name) ?? "",
      readJsonBody: (context) => context.req.json(),
    });
    const app = new Hono();
    registerLocalComputerAiControlRoutes(app, handlers);
    app.onError((error, context) =>
      error instanceof LocalComputerHttpError
        ? context.json(
            { error: { code: error.errorCode, message: error.message } },
            error.status,
          )
        : context.json({ error: { code: "internal" } }, 500),
    );
    return app;
  };

  it("accepts all 9 local_health_* control actions in HTTP handler and wire validator", async () => {
    expect(LOCAL_HEALTH_CONTROL_ACTIONS).toHaveLength(9);
    const mockControl = vi.fn(
      async (
        command: LocalAiControlCommand,
      ): Promise<LocalAiControlResult> => ({
        action: command.action,
        result: { ok: true, action: command.action },
      }),
    );
    const app = createApp(mockControl);

    for (const action of LOCAL_HEALTH_CONTROL_ACTIONS) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          payload: { computer_id: "computer-1" },
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        action,
        result: { ok: true, action },
      });

      const envelope = parseAgentToDaemonEnvelope({
        type: "execute",
        kind: "local_ai_control",
        protocol_version: "2",
        command_id: `cmd-${action}`,
        runner_id: "computer-1",
        tenant_id: "tenant-1",
        owner_actor_id: "actor-1",
        connection_epoch: 1,
        expires_at: "2026-12-13T12:00:00.000Z",
        action,
        payload: { computer_id: "computer-1" },
      });
      expect(envelope.type).toBe("execute");
    }
  });

  it("rejects local_health_* on pre-0.83.0 Daemons with LocalComputerCapabilityError without disconnecting", async () => {
    const gateway = createTestRunnerGateway();
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(gateway, peer, {
      ...hello(),
      daemon_version: "0.82.0",
    });
    try {
      await expect(
        gateway.localAiControl({
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          computerId: "runner-local",
          action: "local_health_overview",
          payload: { computer_id: "runner-local" },
        }),
      ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
      expect(
        peer.sent.filter(
          (frame) =>
            frame.type === "execute" && frame.kind === "local_ai_control",
        ),
      ).toHaveLength(0);
      expect(peer.closed).toEqual([]);
    } finally {
      connection.disconnect();
    }
  });

  it("maps local_health conflict and validation error codes to expected HTTP statuses", async () => {
    const cases: readonly { code: string; status: number }[] = [
      { code: "APPLY_IN_PROGRESS", status: 409 },
      { code: "CONFIG_DRIFTED", status: 409 },
      { code: "MANUAL_DRIFT_DETECTED", status: 409 },
      { code: "ROLLBACK_IN_PROGRESS", status: 409 },
      { code: "LOCAL_HEALTH_UNSUPPORTED", status: 409 },
      { code: "LOCAL_HEALTH_INVALID", status: 400 },
      { code: "LOCAL_HEALTH_NOT_FOUND", status: 404 },
    ];
    for (const tc of cases) {
      const app = createApp(async () => {
        throw new LocalAiControlError(tc.code, "conflict", false);
      });
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "local_health_prepare_apply" }),
      });
      expect(response.status).toBe(tc.status);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe(tc.code);
    }
  });
});
