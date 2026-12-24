import type {
  LocalModelsSnapshot,
  ModelInvoke,
} from "@linger/wire-contracts/runner-gateway/types";
import { describe, expect, it, vi } from "vitest";
import type { ModelLease } from "../src/model-tasks.js";
import {
  createRuntimeModelCall,
  ModelCallError,
  type BackgroundCallOutcome,
  type LocalRuntimeType,
  type ModelPlacement,
  type RuntimeModelGateway,
  type RuntimeModelInfo,
} from "../src/runtime-model-call.js";
import { runtimeModelGateway } from "../src/agent/runner-gateway/runtime-model-gateway.js";
import { createTestRunnerGateway } from "./agent/test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
} from "./agent/runner-gateway/runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./agent/runner-gateway/runtime-diagnostics-fixture.js";

type Invoke = RuntimeModelGateway["invokeModel"];
type Outcome = Awaited<ReturnType<Invoke>>;

const piPlacement: ModelPlacement = {
  tenantId: "tenant-1",
  ownerActorId: "owner-alice",
  agentId: "agent-another-me",
  agentActorId: "actor-another-me",
  computerId: "computer-1",
  runtimeType: "pi",
  model: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
};

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
};

function makeLocalModelRow(
  id: string,
  piModel: string,
  state: LocalModelsSnapshot["models"][number]["state"],
): LocalModelsSnapshot["models"][number] {
  return {
    id,
    name: id,
    description: "",
    quant: "Q4_K_M",
    context_tokens: 32_768,
    vision: false,
    download_bytes: 4_000_000_000,
    memory_bytes: 6_000_000_000,
    fit: "unified",
    recommended: true,
    availability: { downloadable: true },
    pool: "unified",
    pi_model: piModel,
    state,
  };
}

function makeSnapshot(options: {
  models?: LocalModelsSnapshot["models"];
  standbyPolicy?: LocalModelsSnapshot["standby_policy"];
  available?: boolean;
}): LocalModelsSnapshot {
  return {
    available: options.available ?? true,
    observed_at: "2026-12-14T03:00:00.000Z",
    tool_version: "1.0.0",
    pools: [
      {
        id: "unified",
        kind: "unified",
        total_bytes: 32 * 1024 ** 3,
        used_bytes: 0,
        holders: [],
      },
    ],
    models: options.models ?? [
      makeLocalModelRow(
        "qwen3-8b:Q4_K_M",
        "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
        "idle",
      ),
    ],
    ...(options.standbyPolicy ? { standby_policy: options.standbyPolicy } : {}),
  };
}

function createHarness(options: {
  placement?: ModelPlacement;
  readyRuntimes?: readonly LocalRuntimeType[];
  catalogs?: Partial<Record<LocalRuntimeType, readonly RuntimeModelInfo[]>>;
  snapshot?: () => LocalModelsSnapshot | undefined;
  invoke?: Invoke;
  outcomes?: Outcome[];
}) {
  const ready = new Set<LocalRuntimeType>(
    options.readyRuntimes ?? ["pi", "antigravity"],
  );
  const catalogs: Partial<
    Record<LocalRuntimeType, readonly RuntimeModelInfo[]>
  > = options.catalogs ?? {
    pi: [
      {
        id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
        runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
        contextWindow: 32_768,
        isDefault: true,
        link: "api",
      },
    ],
    antigravity: [
      {
        id: "gemini-2.5-pro",
        runtimeModel: "gemini-2.5-pro",
        contextWindow: 200_000,
        isDefault: true,
        link: "subscription",
      },
    ],
  };
  const queuedOutcomes = [...(options.outcomes ?? [])];
  const invokeModel = vi.fn<Invoke>(
    options.invoke ??
      (async (_computerId, req) => {
        const next = queuedOutcomes.shift();
        if (next) return next;
        return {
          outcome: "completed",
          text: req.mode === "structured" ? '{"ok":true}' : "done",
          model: req.model ?? req.runtimeType,
          duration_ms: 8,
        };
      }),
  );
  const acquiredEndpoints: Array<{
    computerId: string;
    runtimeType: LocalRuntimeType;
  }> = [];
  const lease: ModelLease = {
    borrow: () => ({ release: () => undefined }),
    suspend: () => undefined,
    resume: async () => undefined,
    release: () => undefined,
  };
  const logs: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const backgroundOutcomes: BackgroundCallOutcome[] = [];
  let nowMs = 1_000_000;
  const gateway: RuntimeModelGateway = {
    supportsModelInvoke: (_computerId, runtimeType) => ready.has(runtimeType),
    runtimeModels: (_computerId, runtimeType) => catalogs[runtimeType] ?? [],
    localModelsSnapshot: () => options.snapshot?.(),
    acquireModelCall: async (endpoint) => {
      acquiredEndpoints.push({
        computerId: endpoint.computerId,
        runtimeType: endpoint.runtimeType,
      });
      return lease;
    },
    invokeModel,
  };
  const placement = options.placement ?? piPlacement;
  const modelCall = createRuntimeModelCall({
    gateway,
    placements: async () => [placement],
    logger: {
      log: (level, event, fields) => {
        logs.push({ level, event, fields });
      },
    },
    onBackgroundOutcome: (outcome) => {
      backgroundOutcomes.push(outcome);
    },
    now: () => nowMs,
  });
  return {
    modelCall,
    invokeModel,
    acquiredEndpoints,
    ready,
    logs,
    backgroundOutcomes,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("RuntimeModelCall Issue #944 standby fallback routing and backoff", () => {
  it("proactively falls back real-time triage while waking healthy standby local Pi for offline batch calls and chains", async () => {
    const snap = makeSnapshot({});
    const h = createHarness({
      readyRuntimes: ["pi", "antigravity"],
      snapshot: () => snap,
    });
    try {
      // Real-time triage proactively falls back to a ready non-Pi runtime for low latency.
      const triageWindowTokens = await h.modelCall.contextWindow!({
        placement: piPlacement,
        workloadKind: "triage",
      });
      expect(triageWindowTokens).toBe(200_000);

      const triage = await h.modelCall.call({
        kind: "triage",
        key: "triage:realtime:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "Pre-filter event",
        schemaName: "triage",
        outputSchema: schema,
      });
      expect(triage).toEqual({
        output: { ok: true },
        contextWindow: 200_000,
        model: "gemini-2.5-pro",
      });
      expect(h.invokeModel).toHaveBeenCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "antigravity",
          model: "gemini-2.5-pro",
        }),
      );
      expect(h.logs).toContainEqual(
        expect.objectContaining({
          level: "info",
          event: "model_call.standby_fallback",
          fields: expect.objectContaining({
            kind: "triage",
            from_runtime: "pi",
            to_runtime: "antigravity",
            trigger: "proactive",
          }),
        }),
      );

      // Offline batch workloads (memory, agent_memory, wiki) stay on healthy standby Pi to wake on demand.
      const batchWindowTokens = await h.modelCall.contextWindow!({
        placement: piPlacement,
        workloadKind: "agent_memory",
      });
      expect(batchWindowTokens).toBe(32_768);

      const structured = await h.modelCall.call({
        kind: "memory",
        key: "memory.facts:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "Extract session facts",
        schemaName: "facts",
        outputSchema: schema,
      });
      expect(structured).toEqual({
        output: { ok: true },
        contextWindow: 32_768,
        model: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
      });
      expect(h.invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
        }),
      );

      // Chain admission (used by wiki/memory pipelines) also stays on Pi when healthy standby is wakeable.
      await h.modelCall.chain(
        {
          kind: "wiki",
          key: "wiki:refresh:1",
          owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        },
        async (chain) => {
          const reply = await chain.text({ step: "draft", input: "Refresh" });
          expect(reply.output).toBe("done");
        },
      );
      expect(h.acquiredEndpoints).toEqual([
        { computerId: "computer-1", runtimeType: "pi" },
      ]);
      expect(h.invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
        }),
      );

      // Real-time approval falls back immediately under fallback_route (matching triage)
      // while interactive voice_ask still targets Pi directly to wake the local model.
      await h.modelCall.text({
        kind: "approval",
        key: "approval:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "Approve?",
      });
      expect(h.invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "antigravity",
          model: "gemini-2.5-pro",
        }),
      );

      await h.modelCall.text({
        kind: "voice_ask",
        key: "voice-ask:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "What is on my schedule?",
      });
      expect(h.invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
        }),
      );
    } finally {
      h.modelCall.close();
    }
  });

  it("prefers another already-loaded local Pi model before cloud runtimes and preserves localOnly airlock", async () => {
    const snap = makeSnapshot({
      models: [
        makeLocalModelRow(
          "qwen3-8b:Q4_K_M",
          "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
          "idle",
        ),
        makeLocalModelRow(
          "llama3-8b:Q4_K_M",
          "localmodels-lib-llama/llama3-8b:Q4_K_M",
          "loaded",
        ),
      ],
    });
    const h = createHarness({
      readyRuntimes: ["pi", "claude", "codex"],
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            isDefault: true,
          },
          {
            id: "localmodels-lib-llama/llama3-8b:Q4_K_M",
            runtimeModel: "localmodels-lib-llama/llama3-8b:Q4_K_M",
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
          },
        ],
      },
      snapshot: () => snap,
    });
    try {
      const result = await h.modelCall.text({
        kind: "agent_memory",
        key: "agent-memory:1",
        placement: piPlacement,
        input: "Consolidate memory",
      });
      expect(result.model).toBe("localmodels-lib-llama/llama3-8b:Q4_K_M");
      expect(h.invokeModel).toHaveBeenCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "localmodels-lib-llama/llama3-8b:Q4_K_M",
        }),
      );
    } finally {
      h.modelCall.close();
    }

    // Strict localOnly: true never jumps to cloud runtimes when all local models are idle.
    const idleSnap = makeSnapshot({});
    const airlock = createHarness({
      readyRuntimes: ["pi", "claude", "codex"],
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            isDefault: true,
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
          },
        ],
      },
      snapshot: () => idleSnap,
      outcomes: [
        {
          outcome: "unavailable",
          failure_code: "local_model_standby",
          reason: "Local model is on standby",
          duration_ms: 2,
        },
      ],
    });
    try {
      await expect(
        airlock.modelCall.call({
          kind: "wiki",
          key: "wiki:lint:private",
          owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
          preferHeterogeneousFrom: {
            runtimeType: "pi",
            modelId: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            localOnly: true,
          },
          input: "Private wiki lint",
          schemaName: "lint",
          outputSchema: schema,
        }),
      ).rejects.toMatchObject({ kind: "local_model_standby" });
      expect(airlock.invokeModel).toHaveBeenCalledTimes(1);
      expect(airlock.invokeModel.mock.calls[0]![1].runtimeType).toBe("pi");
    } finally {
      airlock.modelCall.close();
    }
  });

  it("does not misclassify Pi BYOK/cloud-gateway models as standby when a local model is idle", async () => {
    const byokPlacement: ModelPlacement = {
      ...piPlacement,
      model: "localmodels-byok-openai/gpt-5.4",
    };
    const h = createHarness({
      placement: byokPlacement,
      readyRuntimes: ["pi", "claude"],
      catalogs: {
        pi: [
          {
            id: "localmodels-byok-openai/gpt-5.4",
            runtimeModel: "localmodels-byok-openai/gpt-5.4",
            isDefault: true,
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
          },
        ],
      },
      snapshot: () => makeSnapshot({}),
    });
    try {
      const reply = await h.modelCall.text({
        kind: "profile",
        key: "profile:byok",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "Sync profile",
      });
      expect(reply.model).toBe("localmodels-byok-openai/gpt-5.4");
      expect(h.invokeModel).toHaveBeenCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "localmodels-byok-openai/gpt-5.4",
        }),
      );
    } finally {
      h.modelCall.close();
    }
  });

  it("does not carry a blocked Pi route onto a rebound Claude chain with a legacy gateway", async () => {
    const h = createHarness({
      readyRuntimes: ["pi", "claude"],
      catalogs: {
        pi: [
          {
            id: piPlacement.model!,
            runtimeModel: piPlacement.model!,
            isDefault: true,
          },
        ],
        claude: [
          {
            id: "claude-default",
            runtimeModel: "claude-default",
            isDefault: true,
          },
        ],
      },
      snapshot: () => makeSnapshot({}),
      outcomes: [
        {
          outcome: "unavailable",
          failure_code: "local_model_standby",
          duration_ms: 1,
        },
      ],
    });
    try {
      await h.modelCall.chain(
        { kind: "memory", key: "rebound", placement: piPlacement },
        async (chain) => {
          await chain.text({ step: "first", input: "first" });
          h.ready.delete("pi");
          await chain.text({ step: "next", input: "next" });
          h.ready.delete("claude");
          await expect(
            chain.text({ step: "blocked", input: "last" }),
          ).rejects.toMatchObject({ kind: "runtime_unavailable" });
        },
      );
      expect(
        h.invokeModel.mock.calls.map(([, request]) => request.runtimeType),
      ).toEqual(["pi", "claude", "claude"]);
      expect(h.backgroundOutcomes).toEqual([]);
    } finally {
      h.modelCall.close();
    }
  });

  it("skips unavailable standby candidates and uses a recovered Antigravity", async () => {
    const h = createHarness({
      readyRuntimes: ["pi"],
      snapshot: () => makeSnapshot({}),
      outcomes: [
        {
          outcome: "unavailable",
          failure_code: "local_model_standby",
          duration_ms: 1,
        },
      ],
    });
    try {
      const run = (key: string) =>
        h.modelCall.text({
          kind: "triage",
          key,
          placement: piPlacement,
          input: "Event",
        });
      await expect(run("idle")).rejects.toMatchObject({
        kind: "local_model_standby",
      });
      h.ready.add("antigravity");
      await expect(run("ready")).resolves.toMatchObject({ output: "done" });
      expect(
        h.invokeModel.mock.calls.map(([, req]) => req.runtimeType),
      ).toEqual(["pi", "antigravity"]);
      expect(h.backgroundOutcomes).toEqual([]);
    } finally {
      h.modelCall.close();
    }
  });

  it("recovers reactively on a ready fallback runtime when Daemon replies local_model_standby before snapshot sync", async () => {
    // Stale snapshot still claims loaded, yet Daemon rejects with local_model_standby.
    const staleLoaded = makeSnapshot({
      models: [
        makeLocalModelRow(
          "qwen3-8b:Q4_K_M",
          "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
          "loaded",
        ),
      ],
    });
    const h = createHarness({
      readyRuntimes: ["pi", "codex"],
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            isDefault: true,
          },
        ],
        codex: [
          {
            id: "gpt-5.4",
            runtimeModel: "gpt-5.4",
            isDefault: true,
          },
        ],
      },
      snapshot: () => staleLoaded,
      invoke: async (_computerId, req) => {
        if (req.runtimeType === "pi") {
          return {
            outcome: "unavailable",
            failure_code: "local_model_standby",
            reason: "Local model is on standby",
            duration_ms: 3,
          };
        }
        return {
          outcome: "completed",
          text: "recovered on codex",
          model: "gpt-5.4",
          duration_ms: 12,
        };
      },
    });
    try {
      const reply = await h.modelCall.text({
        kind: "triage",
        key: "triage:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "Triage event",
      });
      expect(reply).toEqual({ output: "recovered on codex", model: "gpt-5.4" });
      expect(h.invokeModel).toHaveBeenCalledTimes(2);
      expect(h.invokeModel.mock.calls[0]![1].runtimeType).toBe("pi");
      expect(h.invokeModel.mock.calls[1]![1].runtimeType).toBe("codex");
      expect(h.logs).toContainEqual(
        expect.objectContaining({
          level: "info",
          event: "model_call.standby_fallback",
          fields: expect.objectContaining({
            from_runtime: "pi",
            to_runtime: "codex",
            trigger: "reactive",
          }),
        }),
      );
      // No warn log for the recovered standby rejection.
      expect(h.logs.filter((entry) => entry.level === "warn")).toEqual([]);
    } finally {
      h.modelCall.close();
    }
  });

  it("skips a fallback runtime whose background breaker is open and picks the next healthy runtime", async () => {
    const snap = makeSnapshot({});
    const h = createHarness({
      readyRuntimes: ["pi", "claude", "codex"],
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            isDefault: true,
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
          },
        ],
        codex: [
          {
            id: "gpt-5.4",
            runtimeModel: "gpt-5.4",
            isDefault: true,
          },
        ],
      },
      snapshot: () => snap,
      invoke: async (_computerId, req) => {
        if (req.runtimeType === "claude") {
          return {
            outcome: "auth_required",
            reason: "Claude sign-in expired",
            duration_ms: 4,
          };
        }
        return {
          outcome: "completed",
          text: "codex fallback ok",
          model: "gpt-5.4",
          duration_ms: 9,
        };
      },
    });
    try {
      // First two real-time standby fallback calls hit claude and trip claude's background breaker.
      for (const key of ["bg:1", "bg:2"]) {
        await expect(
          h.modelCall.text({
            kind: "triage",
            key,
            owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
            input: key,
          }),
        ).rejects.toMatchObject({ kind: "runtime_unavailable" });
      }
      // Fallback failures do not falsely blame Another Me's primary Pi runtime.
      expect(h.backgroundOutcomes).toEqual([]);

      // Third call skips breaker-open claude and routes directly to healthy codex.
      const recovered = await h.modelCall.text({
        kind: "triage",
        key: "bg:3",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "bg:3",
      });
      expect(recovered).toEqual({
        output: "codex fallback ok",
        model: "gpt-5.4",
      });
      expect(h.invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({ runtimeType: "codex", model: "gpt-5.4" }),
      );
    } finally {
      h.modelCall.close();
    }
  });

  it("backs off repeated local_model_standby failures without spamming Daemon and resets immediately when snapshot loads or policy switches", async () => {
    let currentSnap = makeSnapshot({ standbyPolicy: "skip_when_standby" });
    const h = createHarness({
      readyRuntimes: ["pi", "antigravity"],
      snapshot: () => currentSnap,
      invoke: async (_computerId, req) => {
        if (
          req.runtimeType === "pi" &&
          currentSnap.models[0]!.state !== "loaded" &&
          currentSnap.standby_policy !== "wake_on_demand" &&
          req.queue.kind !== "approval"
        ) {
          return {
            outcome: "unavailable",
            failure_code: "local_model_standby",
            reason: "Local model is on standby",
            duration_ms: 2,
          };
        }
        return {
          outcome: "completed",
          text: `ok:${req.runtimeType}`,
          model: req.model ?? req.runtimeType,
          duration_ms: 10,
        };
      },
    });
    try {
      // Explicit skip_when_standby disables fallback; 2 failures open standby backoff.
      for (const key of ["s:1", "s:2"]) {
        await expect(
          h.modelCall.text({
            kind: "agent_memory",
            key,
            owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
            input: key,
          }),
        ).rejects.toMatchObject({
          kind: "local_model_standby",
          failureCode: "local_model_standby",
        });
      }
      expect(h.invokeModel).toHaveBeenCalledTimes(2);

      // Subsequent background call during cooldown fails fast with local_model_standby (0 Daemon RPCs).
      await expect(
        h.modelCall.text({
          kind: "memory",
          key: "s:3",
          owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
          input: "s:3",
        }),
      ).rejects.toMatchObject({
        kind: "local_model_standby",
        failureCode: "local_model_standby",
      });
      expect(h.invokeModel).toHaveBeenCalledTimes(2);
      expect(h.backgroundOutcomes).toEqual([]);

      // Interactive call bypasses standby breaker unconditionally.
      const approval = await h.modelCall.text({
        kind: "approval",
        key: "a:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "approve",
      });
      expect(approval.output).toBe("ok:pi");
      expect(h.invokeModel).toHaveBeenCalledTimes(3);

      // Re-open standby breaker, then transition snapshot to loaded -> resets immediately without waiting for cooldown.
      for (const key of ["s:4", "s:5"]) {
        await expect(
          h.modelCall.text({
            kind: "memory",
            key,
            owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
            input: key,
          }),
        ).rejects.toMatchObject({ kind: "local_model_standby" });
      }
      await expect(
        h.modelCall.text({
          kind: "memory",
          key: "s:6",
          owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
          input: "s:6",
        }),
      ).rejects.toMatchObject({ kind: "local_model_standby" });
      expect(h.invokeModel).toHaveBeenCalledTimes(5);

      currentSnap = makeSnapshot({
        standbyPolicy: "skip_when_standby",
        models: [
          makeLocalModelRow(
            "qwen3-8b:Q4_K_M",
            "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            "loaded",
          ),
        ],
      });
      const resumed = await h.modelCall.text({
        kind: "memory",
        key: "s:7",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-alice" },
        input: "s:7",
      });
      expect(resumed.output).toBe("ok:pi");
      expect(h.invokeModel).toHaveBeenCalledTimes(6);
    } finally {
      h.modelCall.close();
    }
  });

  it("integrates RunnerGateway hot runner.local_models snapshots end-to-end across standby, loaded, wake_on_demand, and skip_when_standby", async () => {
    const gateway = createTestRunnerGateway();
    const peer = new RecordingPeer();
    const baseDiagnostics = runtimeDiagnostics({
      ready: ["pi", "antigravity"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
                label: "Qwen3 8B",
                allowed_reasoning_effort: [],
                is_default: true,
                link: "api" as const,
              },
            ],
          }
        : diag.type === "antigravity"
          ? {
              ...diag,
              models: [
                {
                  id: "gemini-2.5-pro",
                  label: "Gemini 2.5 Pro",
                  allowed_reasoning_effort: [],
                  is_default: true,
                  link: "subscription" as const,
                },
              ],
            }
          : diag,
    ) as ReturnType<typeof runtimeDiagnostics>;
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...hello(),
        runtimes: ["pi", "antigravity"],
        runtime_diagnostics: baseDiagnostics,
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
    );

    const modelCall = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [
        {
          ...piPlacement,
          computerId: "runner-local",
          ownerActorId: "actor-alice",
          tenantId: "tenant-acme",
        },
      ],
    });

    const sentModelInvokes = (): ModelInvoke[] =>
      peer.sent.filter(
        (frame): frame is ModelInvoke =>
          frame.type === "execute" && frame.kind === "model_invoke",
      );

    const runBackground = async (
      key: string,
      kind: "memory" | "triage" = "memory",
    ): Promise<ModelInvoke> => {
      const before = sentModelInvokes().length;
      const pending = modelCall.text({
        kind,
        key,
        owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        input: `work:${key}`,
      });
      await vi.waitFor(() =>
        expect(sentModelInvokes()).toHaveLength(before + 1),
      );
      const cmd = sentModelInvokes().at(-1)!;
      await connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: cmd.command_id,
        runner_id: "runner-local",
        invoke_id: cmd.invoke_id,
        outcome: "completed",
        text: "ok",
        model: cmd.model ?? cmd.runtime_type,
        duration_ms: 5,
      });
      await pending;
      return cmd;
    };

    try {
      // 1a. Local model idle with unset standby_policy: real-time triage falls back to antigravity.
      await connection.receive({
        type: "runner.local_models",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-14T03:00:01.000Z",
        revision: 1,
        local_models: makeSnapshot({}),
      });
      const cmdFallback = await runBackground("e2e-1-triage", "triage");
      expect(cmdFallback.runtime_type).toBe("antigravity");
      expect(cmdFallback.model).toBe("gemini-2.5-pro");

      // 1b. Offline batch (memory) on healthy standby Pi wakes local Pi on demand.
      const cmdBatchWake = await runBackground("e2e-1-memory", "memory");
      expect(cmdBatchWake.runtime_type).toBe("pi");
      expect(cmdBatchWake.wake_local_model).toBe(true);

      // 2. Local model loads -> automatically returns to local Pi.
      await connection.receive({
        type: "runner.local_models",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-14T03:00:02.000Z",
        revision: 2,
        local_models: makeSnapshot({
          models: [
            makeLocalModelRow(
              "qwen3-8b:Q4_K_M",
              "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
              "loaded",
            ),
          ],
        }),
      });
      const cmdLoaded = await runBackground("e2e-2");
      expect(cmdLoaded.runtime_type).toBe("pi");
      expect(cmdLoaded.wake_local_model).toBe(false);

      // 3. Standby + wake_on_demand -> stays on Pi with wake_local_model=true.
      await connection.receive({
        type: "runner.local_models",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-14T03:00:03.000Z",
        revision: 3,
        local_models: makeSnapshot({ standbyPolicy: "wake_on_demand" }),
      });
      const cmdWake = await runBackground("e2e-3");
      expect(cmdWake.runtime_type).toBe("pi");
      expect(cmdWake.wake_local_model).toBe(true);

      // 4. Standby + explicit skip_when_standby -> stays on Pi with wake_local_model=false.
      await connection.receive({
        type: "runner.local_models",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-14T03:00:04.000Z",
        revision: 4,
        local_models: makeSnapshot({ standbyPolicy: "skip_when_standby" }),
      });
      const cmdSkip = await runBackground("e2e-4");
      expect(cmdSkip.runtime_type).toBe("pi");
      expect(cmdSkip.wake_local_model).toBe(false);
    } finally {
      modelCall.close();
      connection.disconnect();
    }
  });

  it("enforces localOnly=true across custom overrides, never spills BYOK auth_required or loaded Pi timeout to cloud, and filters sampling/effort on final executing models", async () => {
    // 1. Loaded local Pi wiki_lint with localOnly=true + custom local workload override
    //    must NEVER spill to cloud Claude on timeout.
    const loadedSnap = makeSnapshot({
      models: [
        makeLocalModelRow(
          "qwen3-8b:Q4_K_M",
          "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
          "loaded",
        ),
      ],
    });
    const localOnlyHarness = createHarness({
      readyRuntimes: ["pi", "claude"],
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            isDefault: true,
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
            allowedReasoningEffort: ["low", "medium", "high"],
          },
        ],
      },
      snapshot: () => loadedSnap,
      outcomes: [
        { outcome: "timed_out", reason: "Generation timeout", duration_ms: 50 },
        { outcome: "timed_out", reason: "Generation timeout", duration_ms: 50 },
      ],
    });
    try {
      await expect(
        localOnlyHarness.modelCall.text({
          kind: "wiki",
          workloadKind: "wiki_lint",
          key: "wiki:lint:loaded-timeout",
          placement: {
            ...piPlacement,
            workloadOverrides: {
              wiki_lint: {
                computerId: "computer-1",
                runtimeType: "pi",
                model: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
              },
            },
          },
          preferHeterogeneousFrom: { localOnly: true },
          input: "Private wiki lint",
        }),
      ).rejects.toMatchObject({ kind: "timed_out" });
      for (const call of localOnlyHarness.invokeModel.mock.calls) {
        expect(call[1].runtimeType).toBe("pi");
      }
    } finally {
      localOnlyHarness.modelCall.close();
    }

    // 2. Pi BYOK auth_required must NEVER spill to cloud Claude, and o3 BYOK
    //    must strip explicit custom temperature 0.27 before calling gateway.
    const byokHarness = createHarness({
      readyRuntimes: ["pi", "claude"],
      catalogs: {
        pi: [
          {
            id: "localmodels-byok/o3",
            runtimeModel: "localmodels-byok/o3",
            isDefault: true,
            allowedReasoningEffort: ["low", "medium", "high"],
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
            allowedReasoningEffort: ["low", "medium", "high"],
          },
        ],
      },
      snapshot: () => makeSnapshot({}),
      outcomes: [
        {
          outcome: "auth_required",
          failure_code: "auth_required",
          reason: "Invalid BYOK key",
          duration_ms: 5,
        },
      ],
    });
    try {
      await expect(
        byokHarness.modelCall.text({
          kind: "memory",
          key: "memory:byok-auth",
          placement: {
            ...piPlacement,
            model: "localmodels-byok/o3",
            temperature: 0.27,
            reasoningEffort: "none",
          },
          input: "Summarize",
        }),
      ).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "auth_required",
      });
      expect(byokHarness.invokeModel).toHaveBeenCalledTimes(1);
      const sentReq = byokHarness.invokeModel.mock.calls[0]![1];
      expect(sentReq.runtimeType).toBe("pi");
      expect(sentReq.temperature).toBeUndefined();
      expect(sentReq.reasoningEffort).toBe("low");
    } finally {
      byokHarness.modelCall.close();
    }

    // 3. Proactive/reactive fallback from local Pi (custom temp 0.27 + effort none)
    //    to cloud Claude strips 0.27 and upgrades effort "none" -> "low".
    const fallbackFilterHarness = createHarness({
      readyRuntimes: ["pi", "claude"],
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
            isDefault: true,
            allowedReasoningEffort: ["none", "low", "medium", "high"],
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
            allowedReasoningEffort: ["low", "medium", "high"],
          },
        ],
      },
      snapshot: () => makeSnapshot({}),
    });
    try {
      await fallbackFilterHarness.modelCall.text({
        kind: "triage",
        key: "triage:fallback-strip",
        placement: {
          ...piPlacement,
          temperature: 0.27,
          reasoningEffort: "none",
        },
        input: "Triage event",
      });
      expect(fallbackFilterHarness.invokeModel).toHaveBeenCalledTimes(1);
      const cloudReq = fallbackFilterHarness.invokeModel.mock.calls[0]![1];
      expect(cloudReq.runtimeType).toBe("claude");
      expect(cloudReq.temperature).toBeUndefined();
      expect(cloudReq.maxTokens).toBeUndefined();
      expect(cloudReq.reasoningEffort).toBe("low");
    } finally {
      fallbackFilterHarness.modelCall.close();
    }

    // 4. Unified local model detection: ollama/qwen3-4b receives recommended
    //    Qwen3 background temperature (0.4) and local max_tokens ceiling (512).
    const ollamaHarness = createHarness({
      readyRuntimes: ["pi"],
      catalogs: {
        pi: [
          {
            id: "ollama/qwen3-4b",
            runtimeModel: "ollama/qwen3-4b",
            isDefault: true,
            allowedReasoningEffort: ["none", "low", "medium", "high"],
          },
        ],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    try {
      await ollamaHarness.modelCall.text({
        kind: "triage",
        key: "triage:ollama-local",
        placement: { ...piPlacement, model: "ollama/qwen3-4b" },
        input: "Triage event",
      });
      const ollamaReq = ollamaHarness.invokeModel.mock.calls[0]![1];
      expect(ollamaReq.temperature).toBe(0.4);
      expect(ollamaReq.maxTokens).toBe(512);
    } finally {
      ollamaHarness.modelCall.close();
    }
  });

  it("recovers an idle memory chain once on step-1 local_model_load_failed or gateway timeout with a fresh slot on fallback", async () => {
    const acquiredEndpoints: string[] = [];
    const idleSnap = makeSnapshot({});
    const invokeModel = vi
      .fn<RuntimeModelGateway["invokeModel"]>()
      .mockResolvedValueOnce({
        outcome: "runtime_unavailable",
        failure_code: "local_model_load_failed",
        reason: "OOM during cold load",
        duration_ms: 120,
      })
      .mockResolvedValueOnce({
        outcome: "completed",
        model: "claude-sonnet-4-6",
        text: "Step 1 recovered on Claude",
        duration_ms: 25,
      })
      .mockResolvedValueOnce({
        outcome: "completed",
        model: "claude-sonnet-4-6",
        text: "Step 2 stays on Claude",
        duration_ms: 25,
      });

    const gateway: RuntimeModelGateway = {
      supportsModelInvoke: (_c, rt) => rt === "pi" || rt === "claude",
      runtimeModels: (_c, rt) =>
        rt === "pi"
          ? [
              {
                id: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
                runtimeModel: "localmodels-lib-qwen/qwen3-8b:Q4_K_M",
                isDefault: true,
                allowedReasoningEffort: ["none", "low", "medium", "high"],
              },
            ]
          : rt === "claude"
            ? [
                {
                  id: "claude-sonnet-4-6",
                  runtimeModel: "claude-sonnet-4-6",
                  isDefault: true,
                  allowedReasoningEffort: ["low", "medium", "high"],
                },
              ]
            : undefined,
      localModelsSnapshot: () => idleSnap,
      acquireModelCall: vi.fn(async (endpoint) => {
        acquiredEndpoints.push(endpoint.runtimeType);
        return {
          borrow: () => ({ release: () => {} }),
          suspend: () => {},
          resume: async () => {},
          release: () => {},
        };
      }),
      invokeModel,
    };

    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [piPlacement],
      logger: { log: vi.fn() },
    });
    try {
      const results = await modelCall.chain(
        {
          kind: "memory",
          key: "memory:chain-wake-fail",
          placement: {
            ...piPlacement,
            temperature: 0.25,
            reasoningEffort: "none",
          },
        },
        async (chain) => {
          const r1 = await chain.text({ step: "s1", input: "step 1" });
          const r2 = await chain.text({ step: "s2", input: "step 2" });
          return [r1.output, r2.output];
        },
      );
      expect(results).toEqual([
        "Step 1 recovered on Claude",
        "Step 2 stays on Claude",
      ]);
      // Initial slot was on pi; fallback re-acquired a fresh slot on claude.
      expect(acquiredEndpoints[0]).toBe("pi");
      expect(acquiredEndpoints).toContain("claude");
      // Fallback Claude calls stripped local temperature and upgraded effort "none" -> "low".
      expect(invokeModel.mock.calls[1]![1].runtimeType).toBe("claude");
      expect(invokeModel.mock.calls[1]![1].temperature).toBeUndefined();
      expect(invokeModel.mock.calls[1]![1].reasoningEffort).toBe("low");
      expect(invokeModel.mock.calls[2]![1].runtimeType).toBe("claude");
      expect(invokeModel.mock.calls[2]![1].temperature).toBeUndefined();
      expect(invokeModel.mock.calls[2]![1].reasoningEffort).toBe("low");
    } finally {
      modelCall.close();
    }

    // Also verify gateway wait timeout exception during standby wake falls back cleanly.
    const timeoutInvoke = vi
      .fn<RuntimeModelGateway["invokeModel"]>()
      .mockRejectedValueOnce(
        new ModelCallError(
          "timed_out",
          "Local Computer did not answer the model invocation",
        ),
      )
      .mockResolvedValueOnce({
        outcome: "completed",
        model: "claude-sonnet-4-6",
        text: "Recovered after gateway timeout",
        duration_ms: 20,
      });
    const timeoutModelCall = createRuntimeModelCall({
      gateway: { ...gateway, invokeModel: timeoutInvoke },
      placements: async () => [piPlacement],
      logger: { log: vi.fn() },
    });
    try {
      const res = await timeoutModelCall.text({
        kind: "memory",
        key: "memory:gateway-timeout-wake",
        placement: piPlacement,
        input: "Wake timeout test",
      });
      expect(res.output).toBe("Recovered after gateway timeout");
      expect(timeoutInvoke).toHaveBeenCalledTimes(2);
      expect(timeoutInvoke.mock.calls[1]![1].runtimeType).toBe("claude");
    } finally {
      timeoutModelCall.close();
    }
  });

  it("blocks localOnly=true on removed local overrides (BYOK o3 default) and subscription -FP16 models across single and chain calls, omits temperature on gpt-5-mini/nano/unknown cloud, and aligns alias label & ollama:tag temps", async () => {
    // 1. P1-1: wiki_lint custom route points to a removed local model while Pi
    //    default is BYOK o3 -> BOTH single and chain calls MUST reject BEFORE
    //    acquiring any queue slot or calling BYOK o3.
    const removedOverrideHarness = createHarness({
      readyRuntimes: ["pi", "claude"],
      catalogs: {
        pi: [
          {
            id: "localmodels-byok/o3",
            runtimeModel: "localmodels-byok/o3",
            isDefault: true,
            link: "api",
          },
          {
            id: "subscription/customcloud/reasoning-FP16",
            runtimeModel: "subscription/customcloud/reasoning-FP16",
            link: "subscription",
          },
        ],
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
            link: "subscription",
          },
        ],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    const removedOverridePlacement: ModelPlacement = {
      ...piPlacement,
      model: "localmodels-byok/o3",
      workloadOverrides: {
        wiki_lint: {
          computerId: "computer-1",
          runtimeType: "pi",
          model: "localmodels-lib-removed/old-model",
        },
      },
    };
    try {
      await expect(
        removedOverrideHarness.modelCall.text({
          kind: "wiki",
          workloadKind: "wiki_lint",
          key: "wiki:lint:removed-override-single",
          placement: removedOverridePlacement,
          preferHeterogeneousFrom: { localOnly: true },
          input: "Private wiki lint",
        }),
      ).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "runtime_unavailable",
      });
      await expect(
        removedOverrideHarness.modelCall.chain(
          {
            kind: "wiki",
            workloadKind: "wiki_lint",
            key: "wiki:lint:removed-override-chain",
            placement: removedOverridePlacement,
            preferHeterogeneousFrom: { localOnly: true },
          },
          async (chain) => chain.text({ step: "s1", input: "Private chain" }),
        ),
      ).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "runtime_unavailable",
      });
      // Subscription model carrying `-FP16` suffix must NEVER pass localOnly!
      await expect(
        removedOverrideHarness.modelCall.text({
          kind: "wiki",
          workloadKind: "wiki_lint",
          key: "wiki:lint:sub-fp16",
          placement: {
            ...piPlacement,
            model: "subscription/customcloud/reasoning-FP16",
          },
          preferHeterogeneousFrom: { localOnly: true },
          input: "Private wiki lint",
        }),
      ).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "runtime_unavailable",
      });
      expect(removedOverrideHarness.acquiredEndpoints).toEqual([]);
      expect(removedOverrideHarness.invokeModel).not.toHaveBeenCalled();
    } finally {
      removedOverrideHarness.modelCall.close();
    }

    // 2. P1-2: Pi BYOK gpt-5-mini, gpt-5-nano, and unknown cloud models omit
    //    custom temperature by default (allowlist only).
    const cloudAllowlistHarness = createHarness({
      readyRuntimes: ["pi"],
      catalogs: {
        pi: [
          {
            id: "localmodels-byok/gpt-5-mini",
            runtimeModel: "localmodels-byok/gpt-5-mini",
            link: "api",
          },
          {
            id: "localmodels-byok/gpt-5-nano",
            runtimeModel: "localmodels-byok/gpt-5-nano",
            link: "api",
          },
          {
            id: "localmodels-byok/unknown-cloud-v1",
            runtimeModel: "localmodels-byok/unknown-cloud-v1",
            link: "api",
          },
        ],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    try {
      for (const modelId of [
        "localmodels-byok/gpt-5-mini",
        "localmodels-byok/gpt-5-nano",
        "localmodels-byok/unknown-cloud-v1",
      ]) {
        await cloudAllowlistHarness.modelCall.text({
          kind: "memory",
          key: `memory:temp-omit:${modelId}`,
          placement: {
            ...piPlacement,
            model: modelId,
            temperature: 0.27,
          },
          input: "Summarize",
        });
        const sentReq = cloudAllowlistHarness.invokeModel.mock.calls.at(-1)![1];
        expect(sentReq.temperature).toBeUndefined();
      }
    } finally {
      cloudAllowlistHarness.modelCall.close();
    }

    // 3. P2-4 & P2-5: ollama/qwen3:4b gets 0.4, and catalog alias
    //    localmodels-lib-alias/chat with label "Spark-X2.6-4B" gets 0.2.
    const aliasAndColonHarness = createHarness({
      readyRuntimes: ["pi"],
      catalogs: {
        pi: [
          {
            id: "ollama/qwen3:4b",
            runtimeModel: "ollama/qwen3:4b",
            link: "api",
          },
          {
            id: "localmodels-lib-alias/chat",
            label: "Spark-X2.6-4B",
            runtimeModel: "localmodels-lib-alias/chat",
            link: "api",
          },
        ],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    try {
      await aliasAndColonHarness.modelCall.text({
        kind: "triage",
        key: "triage:ollama-colon",
        placement: { ...piPlacement, model: "ollama/qwen3:4b" },
        input: "Triage",
      });
      expect(
        aliasAndColonHarness.invokeModel.mock.calls[0]![1].temperature,
      ).toBe(0.4);
      expect(aliasAndColonHarness.invokeModel.mock.calls[0]![1].maxTokens).toBe(
        512,
      );

      await aliasAndColonHarness.modelCall.text({
        kind: "triage",
        key: "triage:alias-label",
        placement: { ...piPlacement, model: "localmodels-lib-alias/chat" },
        input: "Triage",
      });
      expect(
        aliasAndColonHarness.invokeModel.mock.calls[1]![1].temperature,
      ).toBe(0.2);
    } finally {
      aliasAndColonHarness.modelCall.close();
    }

    // 4. Round 3 P1-1: localOnly=true pointing to removed local override with
    //    empty Pi catalog OR two non-default BYOK models MUST reject BEFORE
    //    acquiring any queue slot or sending an empty-model Pi invocation.
    for (const scenario of [
      { name: "empty-catalog", piCatalog: [] as const },
      {
        name: "two-non-default-byok",
        piCatalog: [
          {
            id: "localmodels-byok/o3",
            runtimeModel: "localmodels-byok/o3",
            link: "api" as const,
          },
          {
            id: "localmodels-byok/gpt-4o",
            runtimeModel: "localmodels-byok/gpt-4o",
            link: "api" as const,
          },
        ] as const,
      },
    ]) {
      const h = createHarness({
        readyRuntimes: ["pi"],
        catalogs: { pi: scenario.piCatalog },
        snapshot: () => makeSnapshot({ available: false, models: [] }),
      });
      const removedPlacement: ModelPlacement = {
        ...piPlacement,
        model: "localmodels-lib-removed/old-model",
        workloadOverrides: {
          wiki_lint: {
            computerId: "computer-1",
            runtimeType: "pi",
            model: "localmodels-lib-removed/old-model",
          },
        },
      };
      try {
        await expect(
          h.modelCall.text({
            kind: "wiki",
            workloadKind: "wiki_lint",
            key: `wiki:lint:r3-single:${scenario.name}`,
            placement: removedPlacement,
            preferHeterogeneousFrom: { localOnly: true },
            input: "Strictly local single",
          }),
        ).rejects.toMatchObject({
          kind: "runtime_unavailable",
          runtimeOutcome: "runtime_unavailable",
        });
        await expect(
          h.modelCall.chain(
            {
              kind: "wiki",
              workloadKind: "wiki_lint",
              key: `wiki:lint:r3-chain:${scenario.name}`,
              placement: removedPlacement,
              preferHeterogeneousFrom: { localOnly: true },
            },
            async (chain) =>
              chain.text({ step: "s1", input: "Strictly local chain" }),
          ),
        ).rejects.toMatchObject({
          kind: "runtime_unavailable",
          runtimeOutcome: "runtime_unavailable",
        });
        expect(h.acquiredEndpoints).toEqual([]);
        expect(h.invokeModel).not.toHaveBeenCalled();
      } finally {
        h.modelCall.close();
      }
    }

    // 5. Round 3 P1-2 & P2-2: claude-opus-4-7 (any effort), thinking-enabled
    //    claude-sonnet-4-6, and unknown-cloud-v1 labeled "Qwen3-4B" omit temperature.
    const strictCloudTempHarness = createHarness({
      readyRuntimes: ["pi"],
      catalogs: {
        pi: [
          {
            id: "localmodels-byok/claude-opus-4-7",
            runtimeModel: "localmodels-byok/claude-opus-4-7",
            allowedReasoningEffort: ["none", "low", "medium", "high"],
            link: "api",
          },
          {
            id: "localmodels-byok/claude-sonnet-4-6",
            runtimeModel: "localmodels-byok/claude-sonnet-4-6",
            allowedReasoningEffort: ["none", "low", "medium", "high"],
            link: "api",
          },
          {
            id: "localmodels-byok/unknown-cloud-v1",
            label: "Qwen3-4B",
            runtimeModel: "localmodels-byok/unknown-cloud-v1",
            link: "api",
          },
        ],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    try {
      await strictCloudTempHarness.modelCall.text({
        kind: "memory",
        key: "memory:opus-4-7-none",
        placement: {
          ...piPlacement,
          model: "localmodels-byok/claude-opus-4-7",
          reasoningEffort: "none",
          temperature: 0.27,
        },
        input: "Summarize",
      });
      expect(
        strictCloudTempHarness.invokeModel.mock.calls.at(-1)![1].temperature,
      ).toBeUndefined();

      await strictCloudTempHarness.modelCall.text({
        kind: "memory",
        key: "memory:sonnet-4-6-low",
        placement: {
          ...piPlacement,
          model: "localmodels-byok/claude-sonnet-4-6",
          reasoningEffort: "low",
          temperature: 0.27,
        },
        input: "Summarize",
      });
      expect(
        strictCloudTempHarness.invokeModel.mock.calls.at(-1)![1].temperature,
      ).toBeUndefined();

      await strictCloudTempHarness.modelCall.text({
        kind: "memory",
        key: "memory:sonnet-4-6-none",
        placement: {
          ...piPlacement,
          model: "localmodels-byok/claude-sonnet-4-6",
          reasoningEffort: "none",
          temperature: 0.27,
        },
        input: "Summarize",
      });
      // Round 4 P1-3 & P2-3: hybrid Claude 4.x omits temperature even at effort="none"
      // so UI, Node, Go, and Pi OpenAI-compatible BYOK stay 100% consistent.
      expect(
        strictCloudTempHarness.invokeModel.mock.calls.at(-1)![1].temperature,
      ).toBeUndefined();

      await strictCloudTempHarness.modelCall.text({
        kind: "memory",
        key: "memory:unknown-cloud-qwen-label",
        placement: {
          ...piPlacement,
          model: "localmodels-byok/unknown-cloud-v1",
          temperature: 0.27,
        },
        input: "Summarize",
      });
      expect(
        strictCloudTempHarness.invokeModel.mock.calls.at(-1)![1].temperature,
      ).toBeUndefined();
    } finally {
      strictCloudTempHarness.modelCall.close();
    }

    // 6. Round 4 P1-2: localOnly=true stays fail-closed for legacy local prefix
    //    localmodels-llm/retired AND pi-default under BOTH BYOK default o3 and
    //    empty Pi catalog (zero queue slots, zero invokeModel calls).
    for (const overrideModel of ["localmodels-llm/retired", "pi-default"]) {
      for (const scenario of [
        {
          name: "byok-default-o3",
          piCatalog: [
            {
              id: "localmodels-byok/o3",
              runtimeModel: "localmodels-byok/o3",
              isDefault: true,
              link: "api" as const,
            },
          ] as const,
        },
        { name: "empty-catalog", piCatalog: [] as const },
      ]) {
        const h = createHarness({
          readyRuntimes: ["pi", "claude"],
          catalogs: {
            pi: scenario.piCatalog,
            claude: [
              {
                id: "claude-sonnet-4-6",
                runtimeModel: "claude-sonnet-4-6",
                isDefault: true,
                link: "subscription",
              },
            ],
          },
          snapshot: () => makeSnapshot({ available: false, models: [] }),
        });
        const placement: ModelPlacement = {
          ...piPlacement,
          model: overrideModel,
          workloadOverrides: {
            wiki_lint: {
              computerId: "computer-1",
              runtimeType: "pi",
              model: overrideModel,
            },
          },
        };
        try {
          await expect(
            h.modelCall.text({
              kind: "wiki",
              workloadKind: "wiki_lint",
              key: `wiki:lint:r4-single:${overrideModel}:${scenario.name}`,
              placement,
              preferHeterogeneousFrom: { localOnly: true },
              input: "Strictly local single",
            }),
          ).rejects.toMatchObject({
            kind: "runtime_unavailable",
            runtimeOutcome: "runtime_unavailable",
          });
          await expect(
            h.modelCall.chain(
              {
                kind: "wiki",
                workloadKind: "wiki_lint",
                key: `wiki:lint:r4-chain:${overrideModel}:${scenario.name}`,
                placement,
                preferHeterogeneousFrom: { localOnly: true },
              },
              async (chain) =>
                chain.text({ step: "s1", input: "Strictly local chain" }),
            ),
          ).rejects.toMatchObject({
            kind: "runtime_unavailable",
            runtimeOutcome: "runtime_unavailable",
          });
          expect(h.acquiredEndpoints).toEqual([]);
          expect(h.invokeModel).not.toHaveBeenCalled();
        } finally {
          h.modelCall.close();
        }
      }
    }

    // 7. Round 4 P1-3: exact-enumerated cloud allowlist + protocol ceiling
    //    blocks gpt-4o-unknown, deepseek-v3-thinking, and classic Claude > 1.0 (1.7),
    //    while allowing classic Claude 3.5 <= 1.0 (0.8).
    const exactAllowlistHarness = createHarness({
      readyRuntimes: ["pi"],
      catalogs: {
        pi: [
          {
            id: "localmodels-byok/gpt-4o-unknown",
            runtimeModel: "localmodels-byok/gpt-4o-unknown",
            link: "api",
          },
          {
            id: "localmodels-byok/deepseek-v3-thinking",
            runtimeModel: "localmodels-byok/deepseek-v3-thinking",
            link: "api",
          },
          {
            id: "localmodels-byok/claude-3-5-sonnet-20241022",
            runtimeModel: "localmodels-byok/claude-3-5-sonnet-20241022",
            link: "api",
          },
        ],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    try {
      for (const req of [
        { model: "localmodels-byok/gpt-4o-unknown", temperature: 0.4 },
        { model: "localmodels-byok/deepseek-v3-thinking", temperature: 0.4 },
        {
          model: "localmodels-byok/claude-3-5-sonnet-20241022",
          temperature: 1.7,
        },
      ]) {
        await exactAllowlistHarness.modelCall.text({
          kind: "memory",
          key: `memory:r4-block:${req.model}:${req.temperature}`,
          placement: {
            ...piPlacement,
            model: req.model,
            temperature: req.temperature,
          },
          input: "Summarize",
        });
        expect(
          exactAllowlistHarness.invokeModel.mock.calls.at(-1)![1].temperature,
        ).toBeUndefined();
      }

      await exactAllowlistHarness.modelCall.text({
        kind: "memory",
        key: "memory:r4-classic-claude-ok",
        placement: {
          ...piPlacement,
          model: "localmodels-byok/claude-3-5-sonnet-20241022",
          temperature: 0.8,
        },
        input: "Summarize",
      });
      expect(
        exactAllowlistHarness.invokeModel.mock.calls.at(-1)![1].temperature,
      ).toBe(0.8);
    } finally {
      exactAllowlistHarness.modelCall.close();
    }

    // 8. Round 4 P2-1: localOnly=true chain re-verifies the live Pi catalog
    //    AFTER waiting for a queue slot; if the bound local model vanished while
    //    queued, the chain releases its slot ("not_sent") and rejects without
    //    invoking the removed wireModel.
    let livePiCatalog: Array<{
      id: string;
      runtimeModel: string;
      isDefault?: boolean;
      link?: "api" | "subscription";
    }> = [
      {
        id: "localmodels-lib-spark/Spark-X2.6-4B",
        runtimeModel: "localmodels-lib-spark/Spark-X2.6-4B",
        isDefault: true,
        link: "api",
      },
    ];
    let releaseQueueWait!: () => void;
    let resolveWaitEntered!: () => void;
    const waitEntered = new Promise<void>((resolve) => {
      resolveWaitEntered = resolve;
    });
    const releasedOutcomes: string[] = [];
    const postWaitInvoke = vi.fn<RuntimeModelGateway["invokeModel"]>();
    const postWaitGateway: RuntimeModelGateway = {
      supportsModelInvoke: (_c, rt) => rt === "pi",
      runtimeModels: (_c, rt) => (rt === "pi" ? livePiCatalog : undefined),
      localModelsSnapshot: () =>
        makeSnapshot({
          models: [
            makeLocalModelRow(
              "Spark-X2.6-4B",
              "localmodels-lib-spark/Spark-X2.6-4B",
              "loaded",
            ),
          ],
        }),
      acquireModelCall: vi.fn<RuntimeModelGateway["acquireModelCall"]>(
        async () => {
          resolveWaitEntered();
          await new Promise<void>((resolve) => {
            releaseQueueWait = resolve;
          });
          return {
            borrow: () => ({ release: () => {} }),
            suspend: () => {},
            resume: async () => {},
            release: (result) => {
              releasedOutcomes.push(result.outcome);
            },
          };
        },
      ),
      invokeModel: postWaitInvoke,
    };
    const postWaitCall = createRuntimeModelCall({
      gateway: postWaitGateway,
      placements: async () => [
        {
          ...piPlacement,
          model: "localmodels-lib-spark/Spark-X2.6-4B",
        },
      ],
      logger: { log: vi.fn() },
    });
    try {
      const pendingChain = postWaitCall.chain(
        {
          kind: "wiki",
          workloadKind: "wiki_lint",
          key: "wiki:lint:r4-chain-post-wait-vanished",
          placement: {
            ...piPlacement,
            model: "localmodels-lib-spark/Spark-X2.6-4B",
          },
          preferHeterogeneousFrom: { localOnly: true },
        },
        async (chain) => chain.text({ step: "s1", input: "Private lint" }),
      );
      // Wait until the chain is blocked waiting for its queue slot, then remove
      // the local model from the live Pi catalog (leaving only a BYOK model).
      await waitEntered;
      livePiCatalog = [
        {
          id: "localmodels-byok/o3",
          runtimeModel: "localmodels-byok/o3",
          isDefault: true,
          link: "api",
        },
      ];
      releaseQueueWait();

      await expect(pendingChain).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "runtime_unavailable",
      });
      expect(releasedOutcomes).toContain("not_sent");
      expect(postWaitInvoke).not.toHaveBeenCalled();
    } finally {
      postWaitCall.close();
    }

    // 9. Round 5 P2-1: named cloud override targeting a retired model when the
    //    ready cloud runtime catalog is empty ([]) MUST NOT exit localOnly=true
    //    to send a model-less default Claude request (while a live named cloud
    //    model in a populated catalog still works).
    const emptyCloudHarness = createHarness({
      readyRuntimes: ["claude"],
      catalogs: {
        claude: [],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    const retiredCloudOverridePlacement: ModelPlacement = {
      ...piPlacement,
      workloadOverrides: {
        wiki_lint: {
          computerId: "computer-1",
          runtimeType: "claude",
          model: "claude-retired-model",
        },
      },
    };
    try {
      await expect(
        emptyCloudHarness.modelCall.text({
          kind: "wiki",
          workloadKind: "wiki_lint",
          key: "wiki:lint:r5-retired-cloud-single",
          placement: retiredCloudOverridePlacement,
          preferHeterogeneousFrom: { localOnly: true },
          input: "Private wiki lint",
        }),
      ).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "runtime_unavailable",
      });
      await expect(
        emptyCloudHarness.modelCall.chain(
          {
            kind: "wiki",
            workloadKind: "wiki_lint",
            key: "wiki:lint:r5-retired-cloud-chain",
            placement: retiredCloudOverridePlacement,
            preferHeterogeneousFrom: { localOnly: true },
          },
          async (chain) => chain.text({ step: "s1", input: "Private chain" }),
        ),
      ).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "runtime_unavailable",
      });
      expect(emptyCloudHarness.acquiredEndpoints).toEqual([]);
      expect(emptyCloudHarness.invokeModel).not.toHaveBeenCalled();
    } finally {
      emptyCloudHarness.modelCall.close();
    }

    const liveCloudHarness = createHarness({
      readyRuntimes: ["claude"],
      catalogs: {
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
            link: "subscription",
          },
        ],
      },
      snapshot: () => makeSnapshot({ available: false, models: [] }),
    });
    try {
      await liveCloudHarness.modelCall.text({
        kind: "wiki",
        workloadKind: "wiki_lint",
        key: "wiki:lint:r5-live-cloud-override",
        placement: {
          ...piPlacement,
          workloadOverrides: {
            wiki_lint: {
              computerId: "computer-1",
              runtimeType: "claude",
              model: "claude-sonnet-4-6",
            },
          },
        },
        preferHeterogeneousFrom: { localOnly: true },
        input: "Explicit live cloud override",
      });
      expect(liveCloudHarness.invokeModel).toHaveBeenCalledTimes(1);
      expect(liveCloudHarness.invokeModel.mock.calls[0]![1].runtimeType).toBe(
        "claude",
      );
      expect(liveCloudHarness.invokeModel.mock.calls[0]![1].model).toBe(
        "claude-sonnet-4-6",
      );
    } finally {
      liveCloudHarness.modelCall.close();
    }

    // 10. Round 6 P2-2: 2-step localOnly=true chain where step 1 succeeds and
    //     step 2 queues while Pi catalog switches to BYOK-only MUST reject step 2
    //     without calling invokeModel AND release step 2's master lease as
    //     "not_sent" (NOT "failed").
    let step2Catalog: Array<{
      id: string;
      runtimeModel: string;
      isDefault?: boolean;
      link?: "api" | "subscription";
    }> = [
      {
        id: "localmodels-lib-spark/Spark-X2.6-4B",
        runtimeModel: "localmodels-lib-spark/Spark-X2.6-4B",
        isDefault: true,
        link: "api",
      },
    ];
    let acquireCount = 0;
    let releaseStep2Wait!: () => void;
    let resolveStep2Waiting!: () => void;
    const step2Waiting = new Promise<void>((resolve) => {
      resolveStep2Waiting = resolve;
    });
    const stepLeaseReleases: Array<{ step: number; outcome: string }> = [];
    const step2Invoke = vi
      .fn<RuntimeModelGateway["invokeModel"]>()
      .mockResolvedValueOnce({
        outcome: "completed",
        model: "localmodels-lib-spark/Spark-X2.6-4B",
        text: "Step 1 ok",
        duration_ms: 10,
      });
    const step2Gateway: RuntimeModelGateway = {
      supportsModelInvoke: (_c, rt) => rt === "pi",
      supportsModelInvokeModel: () => true,
      runtimeModels: (_c, rt) => (rt === "pi" ? step2Catalog : undefined),
      localModelsSnapshot: () =>
        makeSnapshot({
          models: [
            makeLocalModelRow(
              "Spark-X2.6-4B",
              "localmodels-lib-spark/Spark-X2.6-4B",
              "loaded",
            ),
          ],
        }),
      acquireModelCall: vi.fn<RuntimeModelGateway["acquireModelCall"]>(
        async () => {
          acquireCount += 1;
          const stepNum = acquireCount;
          if (stepNum === 2) {
            resolveStep2Waiting();
            await new Promise<void>((resolve) => {
              releaseStep2Wait = resolve;
            });
          }
          return {
            borrow: () => ({ release: () => {} }),
            suspend: () => {},
            resume: async () => {},
            release: (result) => {
              stepLeaseReleases.push({
                step: stepNum,
                outcome: result.outcome,
              });
            },
          };
        },
      ),
      invokeModel: step2Invoke,
    };
    const step2Call = createRuntimeModelCall({
      gateway: step2Gateway,
      placements: async () => [
        {
          ...piPlacement,
          model: "localmodels-lib-spark/Spark-X2.6-4B",
        },
      ],
      logger: { log: vi.fn() },
    });
    try {
      const chainPromise = step2Call.chain(
        {
          kind: "wiki",
          workloadKind: "wiki_lint",
          key: "wiki:lint:r6-two-step-chain-step2-not-sent",
          placement: {
            ...piPlacement,
            model: "localmodels-lib-spark/Spark-X2.6-4B",
          },
          preferHeterogeneousFrom: { localOnly: true },
        },
        async (chain) => {
          const r1 = await chain.text({ step: "s1", input: "Step 1" });
          expect(r1.output).toBe("Step 1 ok");
          return await chain.text({ step: "s2", input: "Step 2" });
        },
      );
      await step2Waiting;
      // Catalog switches to BYOK-only while step 2 is queued waiting on its lease.
      step2Catalog = [
        {
          id: "localmodels-byok/o3",
          runtimeModel: "localmodels-byok/o3",
          isDefault: true,
          link: "api",
        },
      ];
      releaseStep2Wait();

      await expect(chainPromise).rejects.toMatchObject({
        kind: "runtime_unavailable",
        runtimeOutcome: "runtime_unavailable",
      });
      expect(step2Invoke).toHaveBeenCalledTimes(1);
      expect(stepLeaseReleases).toEqual([
        { step: 1, outcome: "completed" },
        { step: 2, outcome: "not_sent" },
      ]);
    } finally {
      step2Call.close();
    }
  });
});
