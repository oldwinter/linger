import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  AgentToDaemonEnvelope,
  LocalModelsSnapshot,
  OperationStart,
} from "@linger/wire-contracts/runner-gateway/types";
import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { handleActivityGroupSummary } from "../src/activity-group-summary-lingerx.js";
import { createModelWindowTriage } from "../src/agent/agent-features/proactive/triage.js";
import { SoulGrowthService } from "../src/agent/agent-features/soul-growth-lingerx/index.js";
import { registerVoiceLiveLlmRoute } from "../src/agent/executor/http/voice-live-llm-http.js";
import { type RunnerGatewayConnection } from "../src/agent/runner-gateway/runner-gateway.js";
import {
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../src/airgap-runtime.js";
import { ephemeralChat } from "../src/ephemeral-chat-lingerx.js";
import { startHttpHost } from "../src/http-host.js";
import {
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  type HybridRouterRuntimeBridge,
} from "../src/hybrid-router/index.js";
import { mountLocalAiLabRoutes } from "../src/local-ai-lab-host.js";
import { LocalDecisionClient } from "../src/memory/local-decision-client.js";
import type { ModelLease } from "../src/model-tasks.js";
import { promptOptimize } from "../src/prompt-optimize-lingerx.js";
import {
  createRuntimeModelCall,
  type LocalRuntimeType,
  type ModelPlacement,
  type RuntimeModelGateway,
  type RuntimeModelInfo,
} from "../src/runtime-model-call.js";
import { Hono } from "hono";
import { runtimeDiagnostics } from "./agent/runner-gateway/runtime-diagnostics-fixture.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "./agent/test-support/runner-capabilities.js";
import { createTestLocalComputerRegistry } from "./agent/test-support/local-computer-registry.js";
import { createTestRunnerGateway } from "./agent/test-support/runner-gateway.js";

const tempDirs: string[] = [];
const activeConnections: RunnerGatewayConnection[] = [];

async function makeTempDir(prefix = "linger-seam4c-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({ service: "seam4c-test", level: "off" });
}

function createBridge(options?: {
  readonly localModelAvailable?: boolean;
  readonly activeLocalModelId?: string | null;
  readonly privacyAirlockEnabled?: boolean;
  readonly privacyAirlockMode?: "off" | "standard" | "strict";
  readonly airGapped?: boolean;
}): HybridRouterRuntimeBridge {
  const ledger = createSavingsLedger({ logger: silentLogger() });
  const bridge = createHybridRouterRuntimeBridge({
    ledger,
    logger: silentLogger(),
    ...(options?.localModelAvailable !== undefined
      ? { localModelAvailable: options.localModelAvailable }
      : {}),
    ...(options?.privacyAirlockEnabled !== undefined
      ? { privacyAirlockEnabled: options.privacyAirlockEnabled }
      : {}),
    ...(options?.privacyAirlockMode !== undefined
      ? { privacyAirlockMode: options.privacyAirlockMode }
      : {}),
    ...(options?.airGapped !== undefined
      ? { airGapped: options.airGapped }
      : {}),
  });
  if (options?.activeLocalModelId !== undefined) {
    bridge.updateAvailability({
      activeLocalModelId: options.activeLocalModelId,
    });
  }
  return bridge;
}

function makeLoadedLocalSnapshot(
  piModel = "omlx/qwen3-8b-4bit",
  state: LocalModelsSnapshot["models"][number]["state"] = "loaded",
): LocalModelsSnapshot {
  return {
    available: true,
    observed_at: "2026-12-30T00:00:00.000Z",
    tool_version: "1.0.0",
    pools: [
      {
        id: "unified",
        kind: "unified",
        total_bytes: 24 * 1024 ** 3,
        used_bytes: 6 * 1024 ** 3,
        holders: [],
      },
    ],
    models: [
      {
        id: "qwen3-8b-4bit",
        name: "Qwen3 8B 4-bit",
        description: "Local oMLX model",
        quant: "4bit",
        context_tokens: 32_768,
        vision: false,
        download_bytes: 5_000_000_000,
        memory_bytes: 6_000_000_000,
        fit: "unified",
        recommended: true,
        availability: { downloadable: true },
        pool: "unified",
        pi_model: piModel,
        state,
      },
    ],
  };
}

const simpleSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
} as const;

afterEach(async () => {
  resetNodeAirgapForTest();
  for (const conn of activeConnections.splice(0)) {
    conn.disconnect();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Seam 4C consumer wiring: task-tier local oMLX offload, <100ms yield failover, and fail-closed privacy", () => {
  it("auto-discovers daemon availabilityEventFile alongside omlx-runtime.json and syncs live Airgap state in mountLocalAiLabRoutes", async () => {
    const dir = await makeTempDir("seam4c-host-");
    const localModelsDir = path.join(dir, "local-models");
    const storageRoot = path.join(dir, "storage");
    const descriptorPath = path.join(localModelsDir, "omlx-runtime.json");
    const signalFile = path.join(localModelsDir, "memory-arbiter-event.json");

    const env: NodeJS.ProcessEnv = {
      LINGER_SECRET_SEED: "seam4c-host-secret-seed-0123456789abcdef",
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
    };
    const token = serviceCredential("node-services-internal", env)!;
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const handle = await mountLocalAiLabRoutes({
      http: httpHost,
      logger: silentLogger(),
      environment: env,
      storageRoot,
      omlxFetchImpl: async () =>
        Response.json({
          model_memory_used: 6 * 1024 ** 3,
          models: [
            {
              id: "qwen3-8b-4bit",
              model_type: "llm",
              loaded: true,
              memory_bytes: 6 * 1024 ** 3,
            },
          ],
        }),
    });
    httpHost.finishStartup();

    try {
      await handle.syncOmlxAvailability();
      expect(handle.runtimeBridge.getAvailability().localModelAvailable).toBe(
        true,
      );
      expect(handle.runtimeBridge.getAvailability().memoryArbiterYielded).toBe(
        false,
      );

      // Atomic write of memory-arbiter-event.json in daemon local-models dir propagates in <100ms.
      const tmpSignal = `${signalFile}.tmp`;
      await writeFile(
        tmpSignal,
        JSON.stringify({
          kind: "memory_arbiter_yield",
          eventSeq: 1,
          updatedAtMs: 2_000,
          ttlMs: 30_000,
        }),
        "utf8",
      );
      const startedAt = performance.now();
      await rename(tmpSignal, signalFile);
      await vi.waitFor(
        () => {
          expect(
            handle.runtimeBridge.getAvailability().memoryArbiterYielded,
          ).toBe(true);
        },
        { timeout: 95, interval: 2 },
      );
      const fsReactionMs = performance.now() - startedAt;
      expect(fsReactionMs).toBeLessThan(100);

      const authHeaders = { authorization: `Bearer ${token}` };
      const cloudFallbackRes = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/task-tier/decide?task=triage`,
        { headers: authHeaders },
      );
      expect(cloudFallbackRes.status).toBe(200);
      const cloudFallbackJson = (await cloudFallbackRes.json()) as {
        selectedTarget: string;
        reason: string;
      };
      expect(cloudFallbackJson.selectedTarget).toBe("cloud");
      expect(cloudFallbackJson.reason).toBe(
        "memory_arbiter_yielded_cloud_fallback",
      );

      // Flip live Node Air-Gapped Mode -> runtimeBridge immediately blocks cloud fallback fail-closed.
      setNodeAirgapEnabled(true, "test");
      const airgapBlockedRes = await fetch(
        `${httpHost.url}/internal/v1/hybrid-router/task-tier/decide?task=triage`,
        { headers: authHeaders },
      );
      expect(airgapBlockedRes.status).toBe(503);
      const airgapBlockedJson = (await airgapBlockedRes.json()) as {
        selectedTarget: string;
        reason: string;
      };
      expect(airgapBlockedJson.selectedTarget).toBe("blocked");
      expect(airgapBlockedJson.reason).toBe(
        "airgap_fail_closed_arbiter_yielded",
      );
    } finally {
      await handle.stop();
      await httpHost.close();
    }
  });

  it("offloads trivial and standard background tasks to healthy local oMLX while preserving cloud primary for interactive, workspace, oversized, and explicit cloud overrides", async () => {
    const bridge = createBridge({
      localModelAvailable: true,
      activeLocalModelId: "qwen3-8b-4bit",
    });
    const claudePlacement: ModelPlacement = {
      tenantId: "tenant-1",
      ownerActorId: "owner-1",
      agentId: "agent-another-me",
      agentActorId: "actor-another-me",
      computerId: "computer-1",
      runtimeType: "claude",
      model: "claude-opus-4-6",
    };

    const catalogs: Partial<
      Record<LocalRuntimeType, readonly RuntimeModelInfo[]>
    > = {
      claude: [
        {
          id: "claude-opus-4-6",
          runtimeModel: "claude-opus-4-6",
          contextWindow: 200_000,
          isDefault: true,
          link: "subscription",
        },
      ],
      pi: [
        {
          id: "omlx/qwen3-8b-4bit",
          runtimeModel: "omlx/qwen3-8b-4bit",
          contextWindow: 32_768,
          isDefault: true,
          link: "api",
        },
      ],
    };

    const lease: ModelLease = {
      borrow: () => ({ release: () => undefined }),
      suspend: () => undefined,
      resume: async () => undefined,
      release: () => undefined,
    };

    const invokeModel = vi.fn<RuntimeModelGateway["invokeModel"]>(
      async (_computerId, req) => {
        if (req.queue.kind === "triage") {
          const props = req.outputSchema?.properties;
          if (props && typeof props === "object" && "action" in props) {
            return {
              outcome: "completed",
              text: '{"action":"NO_REPLY","reason":"routine status","tracking_title":null,"summary":null}',
              model: req.model ?? req.runtimeType,
              duration_ms: 5,
            };
          }
          if (props && typeof props === "object" && "zh" in props) {
            return {
              outcome: "completed",
              text: '{"zh":"jiancha wancheng","en":"Completed check"}',
              model: req.model ?? req.runtimeType,
              duration_ms: 5,
            };
          }
        }
        return {
          outcome: "completed",
          text: req.mode === "structured" ? '{"ok":true}' : "summary output",
          model: req.model ?? req.runtimeType,
          workspace_files:
            req.mode === "workspace"
              ? [{ path: "out.txt", content_base64: "b2s=" }]
              : [],
          duration_ms: 5,
        };
      },
    );

    const gateway: RuntimeModelGateway = {
      supportsModelInvoke: (_cid, rt) => rt === "claude" || rt === "pi",
      supportsModelInvokeModel: () => true,
      runtimeModels: (_cid, rt) => catalogs[rt] ?? [],
      localModelsSnapshot: () => makeLoadedLocalSnapshot("omlx/qwen3-8b-4bit"),
      acquireModelCall: async () => lease,
      invokeModel,
    };

    let currentPlacement = claudePlacement;
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [currentPlacement],
      hybridRouterBridge: () => bridge,
      logger: silentLogger(),
    });

    try {
      // 1. Stage-1 proactive triage (classification / heartbeat) offloads to local oMLX.
      const triageClassifier = createModelWindowTriage(modelCall);
      const triageDecision = await triageClassifier({
        owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        roomId: "room-1",
        now: new Date("2026-12-30T00:00:00.000Z"),
        window: {
          judged_count: 1,
          guideline: {
            version: 1,
            rules: ["Track deadlines"],
            shadow_rules: [],
            mandate_rules: [],
          },
          open_items: [],
          messages: [
            {
              id: "m-1",
              author: "human",
              text: "Hello team",
              created_at: "2026-12-30T00:00:00.000Z",
            },
          ],
        },
      });
      expect(triageDecision.action).toBe("NO_REPLY");
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "omlx/qwen3-8b-4bit",
        }),
      );

      // 2. Activity group short summarization offloads to local oMLX.
      const summaryRes = await handleActivityGroupSummary({
        modelCall,
        gateway: undefined,
        body: {
          tenant_id: "tenant-1",
          owner_actor_id: "owner-1",
          room_id: "room-1",
          segment_key: "seg-1",
          prompt: "Step 1: ran lint checks",
        },
        signal: new AbortController().signal,
        fail: (status, code, message) =>
          Response.json({ error: { code, message } }, { status }),
      });
      expect(summaryRes.status).toBe(200);
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "omlx/qwen3-8b-4bit",
        }),
      );

      // 3. Voice live compaction summary offloads to local oMLX, while live turn stays on cloud Claude.
      const voiceApp = new Hono();
      registerVoiceLiveLlmRoute(voiceApp, {
        modelCall,
        readJsonBody: (c) => c.req.json(),
        writeError: (c, status, code, message) =>
          c.json({ error: { code, message } }, status),
        logEvent: () => undefined,
      });

      const voiceSummaryRes = await voiceApp.request(
        "http://127.0.0.1/internal/v1/voice/live-llm/stream",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tenant_id: "tenant-1",
            owner_actor_id: "owner-1",
            turn_key: "voice-sum-1",
            purpose: "summary",
            instructions: "Summarize recent turns.",
            input: "User asked for weather.",
          }),
        },
      );
      expect(voiceSummaryRes.status).toBe(200);
      await voiceSummaryRes.text();
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "omlx/qwen3-8b-4bit",
        }),
      );

      const voiceTurnRes = await voiceApp.request(
        "http://127.0.0.1/internal/v1/voice/live-llm/stream",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tenant_id: "tenant-1",
            owner_actor_id: "owner-1",
            turn_key: "voice-turn-1",
            purpose: "turn",
            instructions: "Answer live user.",
            input: "What is 2+2?",
          }),
        },
      );
      expect(voiceTurnRes.status).toBe(200);
      await voiceTurnRes.text();
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "claude",
          model: "claude-opus-4-6",
        }),
      );

      // 4. Standard background tasks (agent_memory, memory, profile, insight, personal_pulse, wiki chain) offload to local oMLX.
      for (const kind of [
        "agent_memory",
        "memory",
        "profile",
        "insight",
        "personal_pulse",
      ] as const) {
        await modelCall.call({
          kind,
          key: `bg:${kind}:1`,
          owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
          input: `Run ${kind}`,
          schemaName: "ok",
          outputSchema: simpleSchema,
        });
        expect(invokeModel).toHaveBeenLastCalledWith(
          "computer-1",
          expect.objectContaining({
            runtimeType: "pi",
            model: "omlx/qwen3-8b-4bit",
          }),
        );
      }

      await modelCall.chain(
        {
          kind: "wiki",
          key: "bg:wiki:chain:1",
          owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        },
        async (chain) => {
          await chain.text({ step: "compile", input: "Compile wiki page" });
        },
      );
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "omlx/qwen3-8b-4bit",
        }),
      );

      // 5. Interactive tasks (approval, meeting_notes, voice_ask) and workspace tool calls stay on cloud Claude.
      for (const kind of ["approval", "meeting_notes", "voice_ask"] as const) {
        await modelCall.text({
          kind,
          key: `interactive:${kind}:1`,
          owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
          input: `Interactive ${kind}`,
        });
        expect(invokeModel).toHaveBeenLastCalledWith(
          "computer-1",
          expect.objectContaining({
            runtimeType: "claude",
            model: "claude-opus-4-6",
          }),
        );
      }

      await modelCall.workspace({
        kind: "wiki",
        key: "workspace:wiki:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        input: "Edit workspace files",
        files: [{ path: "in.txt", content: new Uint8Array([65]) }],
      });
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "claude",
          model: "claude-opus-4-6",
        }),
      );

      // 6. Oversized background prompt exceeding local 32,768 context window stays on cloud Claude (200,000).
      await modelCall.text({
        kind: "memory",
        key: "oversized:memory:1",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        input: "x".repeat(160_000),
      });
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "claude",
          model: "claude-opus-4-6",
        }),
      );

      // 7. Explicit user-selected cloud override (workloadOverrides) is NEVER hijacked to local oMLX.
      currentPlacement = {
        ...claudePlacement,
        workloadOverrides: {
          triage: {
            computerId: "computer-1",
            runtimeType: "claude",
            model: "claude-opus-4-6",
          },
        },
      };
      await modelCall.text({
        kind: "triage",
        key: "pinned-cloud:triage:1",
        placement: currentPlacement,
        workloadKind: "triage",
        input: "Explicitly pinned cloud triage",
      });
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "claude",
          model: "claude-opus-4-6",
        }),
      );
    } finally {
      modelCall.close();
    }
  });

  it("reacts in <100ms to memoryArbiterYielded events to fail over active routing decisions to cloud and resumes local offload on memory_arbiter_resume", async () => {
    const bridge = createBridge({
      localModelAvailable: true,
      activeLocalModelId: "qwen3-8b-4bit",
    });

    const piPrimaryPlacement: ModelPlacement = {
      tenantId: "tenant-1",
      ownerActorId: "owner-1",
      agentId: "agent-another-me",
      agentActorId: "actor-another-me",
      computerId: "computer-1",
      runtimeType: "pi",
      model: "omlx/qwen3-8b-4bit",
    };

    const invokeModel = vi.fn<RuntimeModelGateway["invokeModel"]>(
      async (_cid, req) => ({
        outcome: "completed",
        text: req.mode === "structured" ? '{"ok":true}' : "ok",
        model: req.model ?? req.runtimeType,
        duration_ms: 3,
      }),
    );

    const gateway: RuntimeModelGateway = {
      supportsModelInvoke: (_cid, rt) => rt === "pi" || rt === "claude",
      supportsModelInvokeModel: () => true,
      runtimeModels: (_cid, rt) =>
        rt === "pi"
          ? [
              {
                id: "omlx/qwen3-8b-4bit",
                runtimeModel: "omlx/qwen3-8b-4bit",
                contextWindow: 32_768,
                isDefault: true,
                link: "api",
              },
            ]
          : [
              {
                id: "claude-sonnet-4-6",
                runtimeModel: "claude-sonnet-4-6",
                contextWindow: 200_000,
                isDefault: true,
                link: "subscription",
              },
            ],
      localModelsSnapshot: () => makeLoadedLocalSnapshot("omlx/qwen3-8b-4bit"),
      acquireModelCall: async () => ({
        borrow: () => ({ release: () => undefined }),
        suspend: () => undefined,
        resume: async () => undefined,
        release: () => undefined,
      }),
      invokeModel,
    };

    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [piPrimaryPlacement],
      hybridRouterBridge: () => bridge,
      logger: silentLogger(),
    });

    try {
      await modelCall.text({
        kind: "triage",
        key: "yield-test:before",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        input: "Before yield",
      });
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "omlx/qwen3-8b-4bit",
        }),
      );

      // Signal memory_arbiter_yield even while localModelsSnapshot still says state="loaded".
      const t0 = performance.now();
      bridge.publishAvailabilityEvent({
        kind: "memory_arbiter_yield",
        eventSeq: 1,
        updatedAtMs: 5_000,
        ttlMs: 30_000,
      });
      await modelCall.text({
        kind: "triage",
        key: "yield-test:during",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        input: "During yield",
      });
      const failoverElapsedMs = performance.now() - t0;
      expect(failoverElapsedMs).toBeLessThan(100);
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "claude",
          model: "claude-sonnet-4-6",
        }),
      );

      // Signal memory_arbiter_resume -> routes back to local oMLX in <100ms.
      const t1 = performance.now();
      bridge.publishAvailabilityEvent({
        kind: "memory_arbiter_resume",
        eventSeq: 2,
        updatedAtMs: 5_050,
      });
      await modelCall.text({
        kind: "triage",
        key: "yield-test:after",
        owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        input: "After resume",
      });
      const resumeElapsedMs = performance.now() - t1;
      expect(resumeElapsedMs).toBeLessThan(100);
      expect(invokeModel).toHaveBeenLastCalledWith(
        "computer-1",
        expect.objectContaining({
          runtimeType: "pi",
          model: "omlx/qwen3-8b-4bit",
        }),
      );

      // Mid-chain <100ms yield failover: Step 1 runs on local oMLX, yield fires, Step 2 fails over to Claude.
      await modelCall.chain(
        {
          kind: "wiki",
          key: "yield-chain:1",
          owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
        },
        async (chain) => {
          await chain.text({ step: "s1", input: "Step 1 local" });
          expect(invokeModel).toHaveBeenLastCalledWith(
            "computer-1",
            expect.objectContaining({
              runtimeType: "pi",
              model: "omlx/qwen3-8b-4bit",
            }),
          );
          const midYieldStart = performance.now();
          bridge.publishAvailabilityEvent({
            kind: "memory_arbiter_yield",
            eventSeq: 3,
            updatedAtMs: 5_100,
          });
          await chain.text({ step: "s2", input: "Step 2 cloud failover" });
          expect(performance.now() - midYieldStart).toBeLessThan(100);
          expect(invokeModel).toHaveBeenLastCalledWith(
            "computer-1",
            expect.objectContaining({
              runtimeType: "claude",
              model: "claude-sonnet-4-6",
            }),
          );
        },
      );
    } finally {
      modelCall.close();
    }
  });

  it("enforces fail-closed blocking across RuntimeModelCall, activity-group-summary, prompt-optimize, and ephemeral-chat when local is yielded under strict privacy, airgap, or local-only pinning", async () => {
    const bridge = createBridge({
      localModelAvailable: true,
      activeLocalModelId: "qwen3-8b-4bit",
      privacyAirlockEnabled: true,
      privacyAirlockMode: "strict",
    });
    bridge.publishAvailabilityEvent({
      kind: "memory_arbiter_yield",
      eventSeq: 1,
      updatedAtMs: 9_000,
      ttlMs: 30_000,
    });

    const invokeModel = vi.fn<RuntimeModelGateway["invokeModel"]>(async () => ({
      outcome: "completed",
      text: '{"ok":true}',
      model: "claude-sonnet-4-6",
      duration_ms: 4,
    }));

    const localPiId = "localmodels-lib-qwen3/qwen3-8b-4bit";
    const gateway = {
      supportsModelInvoke: (_cid: string, rt: string) =>
        rt === "pi" || rt === "claude",
      supportsModelInvokeModel: () => true,
      supportsModelInvokeDelta: () => true,
      runtimeModels: (_cid: string, rt: string) =>
        rt === "pi"
          ? [
              {
                id: localPiId,
                label: "Qwen3 8B",
                runtimeModel: localPiId,
                contextWindow: 32_768,
                isDefault: true,
                link: "api" as const,
              },
              {
                id: "localmodels-byok/claude-sonnet-4-6",
                label: "BYOK Sonnet",
                runtimeModel: "localmodels-byok/claude-sonnet-4-6",
                contextWindow: 200_000,
                isDefault: false,
                link: "api" as const,
              },
            ]
          : [
              {
                id: "claude-sonnet-4-6",
                label: "Claude Sonnet",
                runtimeModel: "claude-sonnet-4-6",
                contextWindow: 200_000,
                isDefault: true,
                link: "subscription" as const,
              },
            ],
      localModelsSnapshot: () => makeLoadedLocalSnapshot(localPiId),
      acquireModelCall: async () => ({
        borrow: () => ({ release: () => undefined }),
        suspend: () => undefined,
        resume: async () => undefined,
        release: () => undefined,
      }),
      invokeModel,
    };

    const claudePlacement: ModelPlacement = {
      tenantId: "tenant-1",
      ownerActorId: "owner-1",
      agentId: "agent-another-me",
      agentActorId: "actor-another-me",
      computerId: "computer-1",
      runtimeType: "claude",
      model: "claude-sonnet-4-6",
    };

    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [claudePlacement],
      hybridRouterBridge: () => bridge,
      logger: silentLogger(),
    });

    try {
      // 1. RuntimeModelCall under strict Privacy Airlock + memoryArbiterYielded fails closed (0 invocations).
      await expect(
        modelCall.text({
          kind: "triage",
          key: "strict-yielded-triage",
          owner: { tenantId: "tenant-1", ownerActorId: "owner-1" },
          input: "Sensitive prompt",
        }),
      ).rejects.toMatchObject({ kind: "runtime_unavailable" });

      // Explicit forced cloud override is ALSO blocked fail-closed under strict Privacy Airlock.
      await expect(
        modelCall.text({
          kind: "triage",
          key: "strict-forced-cloud",
          placement: {
            ...claudePlacement,
            workloadOverrides: {
              triage: {
                computerId: "computer-1",
                runtimeType: "claude",
                model: "claude-sonnet-4-6",
              },
            },
          },
          workloadKind: "triage",
          input: "Sensitive prompt with cloud override",
        }),
      ).rejects.toMatchObject({ kind: "runtime_unavailable" });

      // 2. handleActivityGroupSummary under strict Privacy Airlock / local_only + yielded fails closed.
      const actRes = await handleActivityGroupSummary({
        modelCall,
        gateway,
        hybridRouterBridge: () => bridge,
        body: {
          tenant_id: "tenant-1",
          owner_actor_id: "owner-1",
          room_id: "room-1",
          computer_id: "computer-1",
          agent_id: "agent-another-me",
          segment_key: "seg-strict",
          prompt: "Step 1: sensitive check",
          local_only: true,
        },
        signal: new AbortController().signal,
        fail: (status, code, message) =>
          Response.json({ error: { code, message } }, { status }),
      });
      expect(actRes.status).toBe(403);

      // 3. promptOptimize under local_only / strict Privacy Airlock + yielded fails closed.
      const optRes = await promptOptimize(
        gateway,
        {
          tenant_id: "tenant-1",
          owner_actor_id: "owner-1",
          agent_id: "agent-another-me",
          computer_id: "computer-1",
          prompt: "Rewrite sensitive draft",
          local_only: true,
        },
        new AbortController().signal,
        (status, code) => Response.json({ error: { code } }, { status }),
        () => bridge,
      );
      expect(optRes.status).toBe(403);

      // 4. ephemeralChat under strict Privacy Airlock blocks BYOK cloud AND blocks yielded local_only.
      const ephCloudRes = ephemeralChat(
        gateway,
        {
          tenant_id: "tenant-1",
          owner_actor_id: "owner-1",
          computer_id: "computer-1",
          agent_id: "agent-another-me",
          chat: {
            local_only: false,
            model: "localmodels-byok/claude-sonnet-4-6",
            messages: [{ role: "user", content: "Hello" }],
          },
        },
        new AbortController().signal,
        (status, code) => Response.json({ error: { code } }, { status }),
        () => bridge,
      );
      expect(ephCloudRes.status).toBe(403);

      const ephLocalYieldedRes = ephemeralChat(
        gateway,
        {
          tenant_id: "tenant-1",
          owner_actor_id: "owner-1",
          computer_id: "computer-1",
          agent_id: "agent-another-me",
          chat: {
            local_only: true,
            model: localPiId,
            messages: [{ role: "user", content: "Hello local" }],
          },
        },
        new AbortController().signal,
        (status, code) => Response.json({ error: { code } }, { status }),
        () => bridge,
      );
      expect(ephLocalYieldedRes.status).toBe(503);

      // Zero outbound or yielded-local calls were ever dispatched!
      expect(invokeModel).not.toHaveBeenCalled();
    } finally {
      modelCall.close();
    }
  });

  it("wires RunnerLookAround, SoulGrowthService, and LocalDecisionClient to task-tier local offload and <100ms yield signals", async () => {
    const dir = await makeTempDir("seam4c-consumers-");
    const bridge = createBridge({
      localModelAvailable: true,
      activeLocalModelId: "qwen3-8b-4bit",
    });

    // Part A: LocalDecisionClient bypasses yielded oMLX without tripping circuit breaker.
    const omlxFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        answers: {
          memory_status: {
            type: "choice",
            choice: "current",
            probabilities: {
              current: 0.9,
              superseded: 0.05,
              conflict: 0.03,
              unrelated: 0.02,
            },
          },
          relevance: {
            type: "score",
            score: 3,
          },
        },
      }),
    );
    const decisionClient = new LocalDecisionClient({
      enabled: true,
      baseUrl: "http://127.0.0.1:8000",
      decisionModel: "qwen3-8b-4bit",
      fetch: omlxFetch,
      isMemoryArbiterYielded: () =>
        bridge.getAvailability().memoryArbiterYielded,
    });

    bridge.publishAvailabilityEvent({
      kind: "memory_arbiter_yield",
      eventSeq: 1,
      updatedAtMs: 10_000,
    });
    const yieldedDecision = await decisionClient.decideMemoryStatus({
      existingMemory: "Uses Go 1.26",
      candidateEvidence: "Still uses Go 1.26",
    });
    expect(yieldedDecision).toBeNull();
    expect(omlxFetch).not.toHaveBeenCalled();
    expect(decisionClient.getStats().consecutiveFailures).toBe(0);

    bridge.publishAvailabilityEvent({
      kind: "memory_arbiter_resume",
      eventSeq: 2,
      updatedAtMs: 10_050,
    });
    const resumedDecision = await decisionClient.decideMemoryStatus({
      existingMemory: "Uses Go 1.26",
      candidateEvidence: "Still uses Go 1.26",
    });
    expect(resumedDecision?.label).toBe("current");
    expect(omlxFetch).toHaveBeenCalledTimes(1);

    // Part B: SoulGrowthService fails closed without calling modelCall when yielded under strict Privacy Airlock.
    const soulDir = path.join(dir, "soul");
    const soulInvoke = vi.fn(async () => ({
      output: { trait: "Keep answers crisp", replaces: null },
      model: "omlx/qwen3-8b-4bit",
    }));
    const soulService = new SoulGrowthService({
      storageDir: soulDir,
      logger: silentLogger(),
      hybridRouterBridge: () => bridge,
      getLocalModelsSnapshot: () =>
        makeLoadedLocalSnapshot("omlx/qwen3-8b-4bit"),
      modelCall: {
        call: soulInvoke,
        text: vi.fn(),
        workspace: vi.fn(),
        chain: vi.fn(),
      },
    });
    for (let i = 1; i <= 5; i += 1) {
      await soulService.recordDirectUserMessage("tenant-1", "anotherme", {
        id: `msg-${String(i)}`,
        text: `Direct message ${String(i)}`,
        at: "2026-12-30T00:00:00.000Z",
      });
    }
    soulService.registerAgent({
      tenantId: "tenant-1",
      agentId: "anotherme",
      agentName: "Another Me",
      agentInstructions: "## Rules\n- Be concise\n",
      agentType: "anotherme",
      ownerActorId: "owner-1",
      computerId: "computer-1",
    });

    bridge.updateAvailability({
      privacyAirlockEnabled: true,
      privacyAirlockMode: "strict",
    });
    bridge.publishAvailabilityEvent({
      kind: "memory_arbiter_yield",
      eventSeq: 3,
      updatedAtMs: 10_100,
    });
    const strictYieldedSoul = await soulService.runNow("tenant-1", "anotherme");
    expect(strictYieldedSoul.outcome).toBe("airgap_no_local_model");
    expect(soulInvoke).not.toHaveBeenCalled();
    await soulService.stop();

    // Part C: RunnerLookAround offloads trivial look_around sweep to loaded local Pi when healthy and not yielded.
    bridge.updateAvailability({
      privacyAirlockEnabled: true,
      privacyAirlockMode: "standard",
    });
    bridge.publishAvailabilityEvent({
      kind: "memory_arbiter_resume",
      eventSeq: 4,
      updatedAtMs: 10_200,
    });

    const computerRegistry = createTestLocalComputerRegistry();
    computerRegistry.enroll({
      computerId: "computer-look",
      tenantId: "tenant-1",
      ownerActorId: "owner-1",
    });
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      computerRegistry,
      hybridRouterBridge: () => bridge,
    });

    const sent: AgentToDaemonEnvelope[] = [];
    const [codexDiag, claudeDiag, piDiag, agyDiag] = runtimeDiagnostics({
      ready: ["codex", "pi"],
      link: "api",
    });
    const diagnostics = [
      codexDiag,
      claudeDiag,
      {
        ...piDiag,
        models: [
          {
            id: "omlx/qwen3-8b-4bit",
            label: "Qwen3 8B",
            allowed_reasoning_effort: ["low" as const],
            is_default: true,
            link: "api" as const,
          },
        ],
      },
      agyDiag,
    ] satisfies [
      typeof codexDiag,
      typeof claudeDiag,
      typeof piDiag,
      typeof agyDiag,
    ];

    const conn = await gateway.acceptConnection(
      {
        runnerId: "computer-look",
        credentialGeneration: 0,
        tenantOwners: [{ tenantId: "tenant-1", ownerActorId: "owner-1" }],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "0.87.0",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: "computer-look",
        display_name: "Look Mac",
        connection_nonce: "nonce-seam4c-look",
        sent_at: new Date().toISOString(),
        runtimes: ["codex", "pi"],
        runtime_diagnostics: diagnostics,
        workspace_grants: [
          {
            grant_id: "grant-1",
            tenant_id: "tenant-1",
            label: "Workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
        agent_runners: [],
        active_operations: [],
      },
      {
        send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
          sent.push(envelope);
          if (envelope.type === "agent_runner.ensure") {
            queueMicrotask(() => {
              void conn.receive({
                type: "agent_runner.state",
                state: "ready",
                protocol_version: "2",
                command_id: envelope.command_id,
                tenant_id: envelope.tenant_id,
                registration_id: envelope.registration_id,
                assignment_revision: envelope.assignment_revision,
                runner_id: envelope.runner_id,
                agent_id: envelope.agent_id,
                connection_epoch: envelope.connection_epoch,
                runner_revision: envelope.runner_revision,
                runner_pid: 101,
              });
            });
          }
        }),
        close: vi.fn(),
      },
    );
    activeConnections.push(conn);
    await conn.receive({
      type: "runner.local_models",
      protocol_version: "2",
      runner_id: "computer-look",
      sent_at: new Date().toISOString(),
      revision: 1,
      local_models: makeLoadedLocalSnapshot("omlx/qwen3-8b-4bit"),
    });

    const sweepPromise = gateway.runLookAroundSweep({
      tenantId: "tenant-1",
      ownerActorId: "owner-1",
      computerId: "computer-look",
      agentId: "agent-look",
      runId: "look-seam4c-1",
      runtimeType: "codex",
      modelId: "codex-default",
      workspaceGrantId: "grant-1",
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Check repo status",
      maxDurationSec: 30,
    });

    await vi.waitFor(() =>
      expect(sent.some((f) => f.type === "operation.start")).toBe(true),
    );
    const opStart = sent.find(
      (f): f is OperationStart => f.type === "operation.start",
    )!;
    expect(opStart.runtime_type).toBe("pi");
    expect(opStart.request.runtime.type).toBe("pi");
    expect(opStart.request.runtime.model).toBe("omlx/qwen3-8b-4bit");

    await conn.receive({
      type: "operation.accepted",
      protocol_version: opStart.protocol_version,
      host_access: opStart.host_access,
      tenant_id: opStart.tenant_id,
      registration_id: opStart.registration_id,
      assignment_revision: opStart.assignment_revision,
      runner_id: opStart.runner_id,
      agent_id: opStart.agent_id,
      operation_id: opStart.operation_id,
      connection_epoch: opStart.connection_epoch,
      runner_revision: opStart.runner_revision,
      generation: opStart.generation,
      execution_lease_id: opStart.execution_lease_id,
      workspace_grant_id: opStart.workspace_grant_id,
      runtime_type: opStart.runtime_type,
      execution_context_key: opStart.execution_context_key,
      runtime_instance_id: opStart.runtime_instance_id,
      context_view_ref: opStart.context_view_ref,
      seq: 1,
      command_id: opStart.command_id,
      runner_pid: 4242,
    });
    await conn.receive({
      type: "operation.completed",
      protocol_version: opStart.protocol_version,
      host_access: opStart.host_access,
      tenant_id: opStart.tenant_id,
      registration_id: opStart.registration_id,
      assignment_revision: opStart.assignment_revision,
      runner_id: opStart.runner_id,
      agent_id: opStart.agent_id,
      operation_id: opStart.operation_id,
      connection_epoch: opStart.connection_epoch,
      runner_revision: opStart.runner_revision,
      generation: opStart.generation,
      execution_lease_id: opStart.execution_lease_id,
      workspace_grant_id: opStart.workspace_grant_id,
      runtime_type: opStart.runtime_type,
      execution_context_key: opStart.execution_context_key,
      runtime_instance_id: opStart.runtime_instance_id,
      context_view_ref: opStart.context_view_ref,
      seq: 2,
      result: {
        type: "run",
        final_response: "Sweep complete",
        session: {},
      },
    });

    const sweepResult = await sweepPromise;
    expect(sweepResult.finalResponse).toBe("Sweep complete");

    // When memoryArbiterYielded + strict Privacy Airlock is active, Look Around sweep fails closed before sending any frame.
    sent.length = 0;
    bridge.updateAvailability({
      privacyAirlockEnabled: true,
      privacyAirlockMode: "strict",
    });
    bridge.publishAvailabilityEvent({
      kind: "memory_arbiter_yield",
      eventSeq: 5,
      updatedAtMs: 10_300,
    });
    await expect(
      gateway.runLookAroundSweep({
        tenantId: "tenant-1",
        ownerActorId: "owner-1",
        computerId: "computer-look",
        agentId: "agent-look",
        runId: "look-seam4c-blocked",
        runtimeType: "codex",
        modelId: "codex-default",
        workspaceGrantId: "grant-1",
        assignmentRevision: 1,
        policyMode: "read_only_sweep",
        prompt: "Check repo status under strict yielded",
        maxDurationSec: 30,
      }),
    ).rejects.toMatchObject({
      code: "LOOK_AROUND_PRIVACY_BLOCKED",
    });
    expect(sent.filter((f) => f.type === "operation.start")).toHaveLength(0);
  });
});
