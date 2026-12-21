import type {
  LocalModelsSnapshot,
  ModelInvoke,
  ModelInvoked,
  RunnerWelcome,
} from "@linger/wire-contracts/runner-gateway/types";
import { describe, expect, it, vi } from "vitest";
import { createAgentManagerHttpServer } from "../../../src/agent/executor/http/agent-manager-http-server.js";
import type { AgentManagerApi } from "../../../src/agent/executor/agent-manager-api.js";
import {
  classifyModelInvokeFailure,
  DEFAULT_STANDBY_POLICY,
  isLocalPiModelOnStandby,
  isStandbyPolicy,
  loadedLocalPiModels,
  LOCAL_MODEL_STANDBY_MESSAGE,
  localStandbyFingerprint,
  MAX_FOREGROUND_QUIET_MS,
  normalizeForegroundQuietMs,
  resolveForegroundQuietMs,
  resolveStandbyPolicy,
  shouldFallbackWhenStandby,
  shouldWakeLocalModel,
} from "../../../src/agent/runner-gateway/standby-policy.js";
import {
  createRuntimeModelCall,
  isComputerOffline,
  ModelCallError,
  type BackgroundCallOutcome,
  type ModelPlacement,
  type RuntimeModelGateway,
} from "../../../src/runtime-model-call.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const alice: ModelPlacement = {
  tenantId: "tenant-acme",
  ownerActorId: "human-alice",
  agentId: "agent-another-me",
  agentActorId: "actor-another-me",
  computerId: "computer-1",
  runtimeType: "pi",
  model: "localmodels/qwen3-8b:Q4_K_M",
};

const snapshotWithPolicy = (
  standbyPolicy?: LocalModelsSnapshot["standby_policy"],
): LocalModelsSnapshot => ({
  available: true,
  observed_at: "2026-12-13T10:00:00.000Z",
  tool_version: "1.0.0",
  pools: [
    {
      id: "gpu:0",
      kind: "gpu",
      gpu_index: 0,
      total_bytes: 24 * 1024 ** 3,
      used_bytes: 0,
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
      download_bytes: 5_000_000_000,
      memory_bytes: 6_000_000_000,
      fit: "gpu",
      recommended: true,
      availability: { downloadable: true },
      pool: "gpu:0",
      pi_model: "localmodels/qwen3-8b:Q4_K_M",
      state: "idle",
    },
  ],
  ...(standbyPolicy ? { standby_policy: standbyPolicy } : {}),
});

describe("standby-policy pure classification and wake decisions (Issue #944)", () => {
  it("resolves standby policy defaulting to non-waking fallback_route", () => {
    expect(DEFAULT_STANDBY_POLICY).toBe("fallback_route");
    expect(resolveStandbyPolicy(undefined)).toBe("fallback_route");
    expect(resolveStandbyPolicy({})).toBe("fallback_route");
    expect(resolveStandbyPolicy({ standby_policy: "skip_when_standby" })).toBe(
      "skip_when_standby",
    );
    expect(resolveStandbyPolicy({ standby_policy: "wake_on_demand" })).toBe(
      "wake_on_demand",
    );
    expect(resolveStandbyPolicy({ standby_policy: "fallback_route" })).toBe(
      "fallback_route",
    );
    expect(isStandbyPolicy("wake_on_demand")).toBe(true);
    expect(isStandbyPolicy("unknown_policy")).toBe(false);
  });

  it("gates standby fallback to background and real-time approval calls under fallback_route policy only", () => {
    for (const kind of ["voice_live", "voice_ask", "meeting_notes"]) {
      expect(shouldFallbackWhenStandby(kind, undefined)).toBe(false);
      expect(
        shouldFallbackWhenStandby(kind, { standby_policy: "fallback_route" }),
      ).toBe(false);
    }
    for (const kind of [
      "approval",
      "memory",
      "agent_memory",
      "triage",
      "wiki",
      "profile",
      "insight",
    ]) {
      expect(shouldFallbackWhenStandby(kind, undefined)).toBe(true);
      expect(
        shouldFallbackWhenStandby(kind, { standby_policy: "fallback_route" }),
      ).toBe(true);
      expect(
        shouldFallbackWhenStandby(kind, {
          standby_policy: "skip_when_standby",
        }),
      ).toBe(false);
      expect(
        shouldFallbackWhenStandby(kind, { standby_policy: "wake_on_demand" }),
      ).toBe(false);
    }
  });

  it("detects local Pi standby state, loaded local models, and standby fingerprints without misclassifying BYOK models", () => {
    const idleSnap = snapshotWithPolicy();
    expect(
      isLocalPiModelOnStandby(undefined, "localmodels/qwen3-8b:Q4_K_M"),
    ).toBe(false);
    expect(
      isLocalPiModelOnStandby(idleSnap, "localmodels/qwen3-8b:Q4_K_M"),
    ).toBe(true);
    expect(
      isLocalPiModelOnStandby(idleSnap, "localmodels/localmodels-agent"),
    ).toBe(true);
    expect(isLocalPiModelOnStandby(idleSnap, undefined)).toBe(true);
    // BYOK / cloud-gateway models on Pi are not listed in snapshot.models.
    expect(
      isLocalPiModelOnStandby(idleSnap, "localmodels-byok-openai/gpt-5.4"),
    ).toBe(false);
    expect(loadedLocalPiModels(idleSnap)).toEqual([]);

    const loadedSnap: LocalModelsSnapshot = {
      ...idleSnap,
      models: [{ ...idleSnap.models[0]!, state: "loaded" }],
    };
    expect(
      isLocalPiModelOnStandby(loadedSnap, "localmodels/qwen3-8b:Q4_K_M"),
    ).toBe(false);
    expect(loadedLocalPiModels(loadedSnap)).toEqual([
      "localmodels/qwen3-8b:Q4_K_M",
    ]);
    expect(
      localStandbyFingerprint(idleSnap, "pi", "localmodels/qwen3-8b:Q4_K_M"),
    ).not.toBe(
      localStandbyFingerprint(loadedSnap, "pi", "localmodels/qwen3-8b:Q4_K_M"),
    );
    expect(
      localStandbyFingerprint(
        snapshotWithPolicy("skip_when_standby"),
        "pi",
        "localmodels/qwen3-8b:Q4_K_M",
      ),
    ).not.toBe(
      localStandbyFingerprint(
        snapshotWithPolicy("wake_on_demand"),
        "pi",
        "localmodels/qwen3-8b:Q4_K_M",
      ),
    );
  });

  it("wakes voice/meeting calls unconditionally, aligns approval with real-time fallback_route, and gates background calls on standby_policy", () => {
    for (const kind of ["voice_live", "voice_ask", "meeting_notes"]) {
      expect(shouldWakeLocalModel(kind, undefined)).toBe(true);
      expect(
        shouldWakeLocalModel(kind, { standby_policy: "skip_when_standby" }),
      ).toBe(true);
      expect(
        shouldWakeLocalModel(kind, { standby_policy: "fallback_route" }),
      ).toBe(true);
    }
    // Real-time permission review (`approval`) avoids cold local loads under
    // fallback_route so it falls back immediately like `triage`, while staying
    // runnable under explicit skip_when_standby and wake_on_demand.
    expect(shouldWakeLocalModel("approval", undefined)).toBe(false);
    expect(
      shouldWakeLocalModel("approval", { standby_policy: "fallback_route" }),
    ).toBe(false);
    expect(
      shouldWakeLocalModel("approval", { standby_policy: "skip_when_standby" }),
    ).toBe(true);
    expect(
      shouldWakeLocalModel("approval", { standby_policy: "wake_on_demand" }),
    ).toBe(true);
    for (const kind of [
      "memory",
      "agent_memory",
      "triage",
      "wiki",
      "profile",
      "insight",
    ]) {
      expect(shouldWakeLocalModel(kind, undefined)).toBe(false);
      expect(
        shouldWakeLocalModel(kind, { standby_policy: "skip_when_standby" }),
      ).toBe(false);
      expect(
        shouldWakeLocalModel(kind, { standby_policy: "fallback_route" }),
      ).toBe(false);
      expect(
        shouldWakeLocalModel(kind, { standby_policy: "wake_on_demand" }),
      ).toBe(true);
    }
  });

  it("classifies structured failure_code=local_model_standby distinctly from computer_offline", () => {
    const standby = classifyModelInvokeFailure({
      outcome: "unavailable",
      failure_code: "local_model_standby",
      reason: "Local model is on standby",
    });
    expect(standby).toEqual({
      kind: "local_model_standby",
      message: `${LOCAL_MODEL_STANDBY_MESSAGE}: Local model is on standby`,
      failureCode: "local_model_standby",
    });

    // Legacy Daemons that omit failure_code remain conservatively classified
    // without matching natural-language prose.
    const legacy = classifyModelInvokeFailure({
      outcome: "unavailable",
      reason: "Local model is on standby",
    });
    expect(legacy?.kind).toBe("computer_offline");
    expect(legacy?.failureCode).toBeUndefined();

    // Real computer_offline / daemon_draining with structured failure_code stays computer_offline.
    const draining = classifyModelInvokeFailure({
      outcome: "unavailable",
      failure_code: "daemon_draining",
      reason: "Local Computer Daemon is draining",
    });
    expect(draining?.kind).toBe("computer_offline");
    expect(draining?.failureCode).toBe("daemon_draining");
  });
});

describe("RuntimeModelCall Issue #944 standby separation and background reporting", () => {
  it("separates local_model_standby from computer_offline, logs failure_code, preserves placement cache, and reports background outcomes", async () => {
    const placements = vi.fn(async () => [alice]);
    const backgroundOutcomes: BackgroundCallOutcome[] = [];
    const logs: Array<{
      level: string;
      event: string;
      fields?: Record<string, unknown>;
    }> = [];
    const outcomes: Array<
      Omit<
        ModelInvoked,
        "type" | "kind" | "command_id" | "runner_id" | "invoke_id"
      >
    > = [
      {
        outcome: "unavailable",
        failure_code: "local_model_standby",
        reason: "Local model is on standby",
        duration_ms: 3,
      },
      {
        outcome: "unavailable",
        failure_code: "computer_offline",
        reason: "Computer disconnected",
        duration_ms: 0,
      },
    ];
    let index = 0;
    const gateway: RuntimeModelGateway = {
      supportsModelInvoke: () => true,
      runtimeModels: () => [
        { id: "localmodels/qwen3-8b:Q4_K_M", isDefault: true, link: "api" },
      ],
      acquireModelCall: async () => ({
        borrow: () => ({ release: () => undefined }),
        suspend: () => undefined,
        resume: async () => undefined,
        release: () => undefined,
      }),
      invokeModel: async () => outcomes[index++]!,
    };
    const modelCall = createRuntimeModelCall({
      gateway,
      placements,
      logger: {
        log: (level, event, fields) => {
          logs.push({ level, event, fields });
        },
      },
      onBackgroundOutcome: (outcome) => {
        backgroundOutcomes.push(outcome);
      },
    });

    try {
      const standbyError = await modelCall
        .text({
          kind: "memory",
          key: "standby-test",
          owner: { tenantId: alice.tenantId, ownerActorId: alice.ownerActorId },
          input: "Extract facts",
        })
        .catch((error: unknown) => error);

      expect(standbyError).toBeInstanceOf(ModelCallError);
      expect(standbyError).toMatchObject({
        kind: "local_model_standby",
        failureCode: "local_model_standby",
      });
      expect(isComputerOffline(standbyError)).toBe(false);
      // Placement cache was NOT evicted on standby, so the next call reuses it.
      expect(placements).toHaveBeenCalledTimes(1);
      // Expected idle standby MUST NOT report runtime_unavailable to TeamHub Another Me failure alerts.
      expect(backgroundOutcomes).toEqual([]);
      const invokedLog = logs.find(
        (entry) => entry.event === "model_call.invoked",
      );
      expect(invokedLog?.fields).toMatchObject({
        outcome: "unavailable",
        error_kind: "local_model_standby",
        failure_code: "local_model_standby",
      });

      // Second call hits computer_offline -> NOT reported to backgroundOutcomes, DOES evict cache.
      const offlineError = await modelCall
        .text({
          kind: "memory",
          key: "offline-test",
          owner: { tenantId: alice.tenantId, ownerActorId: alice.ownerActorId },
          input: "Extract facts 2",
        })
        .catch((error: unknown) => error);

      expect(offlineError).toBeInstanceOf(ModelCallError);
      expect(offlineError).toMatchObject({
        kind: "computer_offline",
        failureCode: "computer_offline",
      });
      expect(isComputerOffline(offlineError)).toBe(true);
      expect(placements).toHaveBeenCalledTimes(1);
      expect(backgroundOutcomes).toHaveLength(0);
    } finally {
      modelCall.close();
    }
  });

  it("maps ModelCallError(local_model_standby) to HTTP 503 LOCAL_MODEL_STANDBY on /v1/model-calls", async () => {
    const server = createAgentManagerHttpServer({
      api: {} as AgentManagerApi<unknown>,
      serviceToken: "secret-token",
      port: 0,
      modelCall: {
        call: async () => {
          throw new ModelCallError(
            "local_model_standby",
            LOCAL_MODEL_STANDBY_MESSAGE,
            { failureCode: "local_model_standby" },
          );
        },
        text: async () => {
          throw new ModelCallError(
            "local_model_standby",
            LOCAL_MODEL_STANDBY_MESSAGE,
            { failureCode: "local_model_standby" },
          );
        },
        workspace: async () => {
          throw new ModelCallError("failed", "unused");
        },
        chain: async () => {
          throw new ModelCallError("failed", "unused");
        },
      },
    });
    const address = await server.start();
    try {
      const response = await fetch(`${address.url}/v1/model-calls`, {
        method: "POST",
        headers: {
          authorization: "Bearer secret-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "memory",
          key: "memory-1",
          input: "hello",
        }),
      });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBeNull();
      const body = (await response.json()) as {
        error: { code: string; message: string; retryable?: boolean };
      };
      expect(body.error.code).toBe("LOCAL_MODEL_STANDBY");
      expect(body.error.retryable).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});

describe("RunnerGateway hot standby_policy switching", () => {
  it("hot-applies standby_policy from runner.local_models snapshots and advertises service_features", async () => {
    const gateway = createTestRunnerGateway();
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...hello(),
        runtimes: ["pi"],
        runtime_diagnostics: runtimeDiagnostics({ ready: ["pi"], link: "api" }),
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
    );

    const welcome = peer.sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).toContain("model_invoke_failure_code");
    expect(welcome?.service_features).toContain("local_health_tuning");

    const invokeBackground = async (key: string): Promise<ModelInvoke> => {
      const beforeCount = peer.sent.filter(
        (frame) => frame.type === "execute" && frame.kind === "model_invoke",
      ).length;
      const pending = gateway.invokeModel("runner-local", {
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        agentId: "agent-another-me",
        runtimeType: "pi",
        model: "localmodels/qwen3-8b:Q4_K_M",
        mode: "text",
        reasoningEffort: "low",
        input: "Background work",
        timeoutMs: 30_000,
        queue: { priority: 40, kind: "memory", key },
        signal: new AbortController().signal,
      });
      await vi.waitFor(() =>
        expect(
          peer.sent.filter(
            (frame) =>
              frame.type === "execute" && frame.kind === "model_invoke",
          ),
        ).toHaveLength(beforeCount + 1),
      );
      const command = peer.sent
        .filter(
          (frame): frame is ModelInvoke =>
            frame.type === "execute" && frame.kind === "model_invoke",
        )
        .at(-1)!;
      await connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: command.command_id,
        runner_id: "runner-local",
        invoke_id: command.invoke_id,
        outcome: "completed",
        text: "ok",
        duration_ms: 10,
      });
      await pending;
      return command;
    };

    try {
      // 1. Default without snapshot: conservative wake_local_model=false.
      const cmdDefault = await invokeBackground("bg-1");
      expect(cmdDefault.wake_local_model).toBe(false);

      // 2. Snapshot switches policy to wake_on_demand -> wake_local_model=true.
      await connection.receive({
        type: "runner.local_models",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-13T10:00:01.000Z",
        revision: 1,
        local_models: snapshotWithPolicy("wake_on_demand"),
      });
      const cmdWake = await invokeBackground("bg-2");
      expect(cmdWake.wake_local_model).toBe(true);

      // 3. Snapshot switches back to skip_when_standby -> wake_local_model=false.
      await connection.receive({
        type: "runner.local_models",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-13T10:00:02.000Z",
        revision: 2,
        local_models: snapshotWithPolicy("skip_when_standby"),
      });
      const cmdSkip = await invokeBackground("bg-3");
      expect(cmdSkip.wake_local_model).toBe(false);
    } finally {
      connection.disconnect();
    }
  });

  it("clamps foreground_quiet_ms to [0, 600_000] to prevent setTimeout overflow and queue starvation (P2-5)", () => {
    expect(MAX_FOREGROUND_QUIET_MS).toBe(600_000);
    expect(normalizeForegroundQuietMs(-100)).toBe(0);
    expect(normalizeForegroundQuietMs(Number.NaN)).toBe(0);
    expect(normalizeForegroundQuietMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeForegroundQuietMs(45_500.9)).toBe(45_500);
    expect(normalizeForegroundQuietMs(3_000_000_000)).toBe(600_000);
    expect(
      resolveForegroundQuietMs({ foreground_quiet_ms: 2_500_000_000 }, true),
    ).toBe(600_000);
    expect(resolveForegroundQuietMs({ foreground_quiet_ms: 0 }, true)).toBe(0);
  });
});
