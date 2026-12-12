import { describe, expect, it, vi } from "vitest";
import {
  createRuntimeModelCall,
  createTeamHubAnotherMePlacementSource,
  workloadKindForModelCall,
  type ModelPlacement,
  type RuntimeModelGateway,
  type RuntimeModelInfo,
} from "../src/runtime-model-call.js";

const alice: ModelPlacement = {
  tenantId: "tenant_1",
  ownerActorId: "alice",
  agentId: "agent_alice",
  computerId: "computer_alice",
  runtimeType: "codex",
  agentActorId: "another_me_alice",
};

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["answer"],
  properties: { answer: { type: "string" } },
};

describe("runtime-model-call expanded workload routing", () => {
  it("parses expanded background workload_overrides from TeamHub placements responses", async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      Response.json({
        items: [
          {
            tenant_id: "tenant_1",
            owner_actor_id: "alice",
            agent_id: "agent_alice",
            agent_actor_id: "another_me_alice",
            computer_id: "computer_alice",
            local_runtime_type: "antigravity",
            runtime_model: "gemini-4-neon",
            status: "active",
            workload_overrides: {
              wiki: {
                computer_id: "computer_worker",
                local_runtime_type: "codex",
                runtime_model: "gpt-5.4",
                runtime_reasoning_effort: "medium",
              },
              agent_memory: {
                computer_id: "computer_local",
                local_runtime_type: "pi",
                runtime_model: "local/qwen3-8b",
                runtime_reasoning_effort: "low",
              },
              look_around: {
                computer_id: "computer_local",
                local_runtime_type: "pi",
              },
              triage: {
                computer_id: "computer_local",
                local_runtime_type: "pi",
              },
              routine_default: {
                computer_id: "computer_local",
                local_runtime_type: "pi",
              },
              ignored_unknown: {
                computer_id: "computer_worker",
                local_runtime_type: "codex",
              },
            },
          },
        ],
      }),
    );
    const source = createTeamHubAnotherMePlacementSource({
      baseUrl: "http://teamhub.test",
      serviceToken: "tok",
      fetch: mockFetch,
    });
    const list = await source(alice);
    expect(list).toHaveLength(1);
    expect(list[0]?.workloadOverrides).toEqual({
      wiki: {
        computerId: "computer_worker",
        runtimeType: "codex",
        model: "gpt-5.4",
        reasoningEffort: "medium",
      },
      agent_memory: {
        computerId: "computer_local",
        runtimeType: "pi",
        model: "local/qwen3-8b",
        reasoningEffort: "low",
      },
      look_around: {
        computerId: "computer_local",
        runtimeType: "pi",
      },
      triage: {
        computerId: "computer_local",
        runtimeType: "pi",
      },
      routine_default: {
        computerId: "computer_local",
        runtimeType: "pi",
      },
    });
  });

  it("routes agent_memory calls and contextWindow lookups through system_model_routes instead of returning undefined", async () => {
    expect(workloadKindForModelCall("agent_memory")).toBe("agent_memory");

    const aliceWithAgentMemoryOverride: ModelPlacement = {
      ...alice,
      workloadOverrides: {
        agent_memory: {
          computerId: "computer_cheap",
          runtimeType: "pi",
          model: "local/qwen3-8b",
          reasoningEffort: "low",
        },
      },
    };
    const runtimeModels = (
      computerId: string,
      runtimeType: string,
    ): readonly RuntimeModelInfo[] | undefined => {
      if (computerId === "computer_cheap" && runtimeType === "pi") {
        return [
          {
            id: "local/qwen3-8b",
            runtimeModel: "local/qwen3-8b",
            isDefault: true,
            contextWindow: 32_768,
          },
        ];
      }
      if (computerId === "computer_alice" && runtimeType === "codex") {
        return [
          {
            id: "gpt-5.4",
            runtimeModel: "gpt-5.4",
            isDefault: true,
            contextWindow: 200_000,
          },
        ];
      }
      return undefined;
    };

    const invokeModel = vi.fn<RuntimeModelGateway["invokeModel"]>(async () => ({
      outcome: "completed",
      text: '{"answer":"yes"}',
      duration_ms: 10,
    }));
    const modelCall = createRuntimeModelCall({
      gateway: {
        invokeModel,
        supportsModelInvoke: vi.fn(() => true),
        runtimeModels,
        acquireModelCall: vi.fn(async () => ({
          release: () => {},
          borrow: () => ({ release: () => {} }),
          suspend: () => {},
          resume: async () => {},
        })),
      },
      placements: vi.fn(async () => [aliceWithAgentMemoryOverride]),
      logger: { log: vi.fn() },
    });

    // Direct Agent placement without pre-attached overrides resolves owner's
    // agent_memory route override for both contextWindow and call.
    const directPlacement: ModelPlacement = {
      tenantId: alice.tenantId,
      ownerActorId: alice.ownerActorId,
      agentId: "agent_specialist",
      computerId: "computer_alice",
      runtimeType: "codex",
      model: "gpt-5.4",
    };

    await expect(
      modelCall.contextWindow!({
        placement: directPlacement,
        workloadKind: "agent_memory",
      }),
    ).resolves.toBe(32_768);

    await modelCall.call({
      kind: "agent_memory",
      key: "agent-memory:agent_specialist:consolidate",
      placement: directPlacement,
      input: "{}",
      schemaName: "answer",
      outputSchema: schema,
    });

    expect(invokeModel).toHaveBeenCalledTimes(1);
    expect(invokeModel.mock.calls[0]![0]).toBe("computer_cheap");
    expect(invokeModel.mock.calls[0]![1]).toMatchObject({
      runtimeType: "pi",
      model: "local/qwen3-8b",
      reasoningEffort: "low",
    });
  });

  it("routes triage calls through system_model_routes['triage']", async () => {
    expect(workloadKindForModelCall("triage")).toBe("triage");

    const aliceWithTriageOverride: ModelPlacement = {
      ...alice,
      workloadOverrides: {
        triage: {
          computerId: "computer_triage",
          runtimeType: "pi",
          model: "local/qwen3-4b-triage",
          reasoningEffort: "low",
        },
      },
    };
    const invokeModel = vi.fn<RuntimeModelGateway["invokeModel"]>(async () => ({
      outcome: "completed",
      text: '{"action":"NO_REPLY","reason":"routine chatter"}',
      duration_ms: 8,
    }));
    const modelCall = createRuntimeModelCall({
      gateway: {
        invokeModel,
        supportsModelInvoke: vi.fn(() => true),
        runtimeModels: vi.fn((computerId: string, runtimeType: string) =>
          computerId === "computer_triage" && runtimeType === "pi"
            ? [
                {
                  id: "local/qwen3-4b-triage",
                  runtimeModel: "local/qwen3-4b-triage",
                  isDefault: true,
                  contextWindow: 32_768,
                },
              ]
            : undefined,
        ),
        acquireModelCall: vi.fn(async () => ({
          release: () => {},
          borrow: () => ({ release: () => {} }),
          suspend: () => {},
          resume: async () => {},
        })),
      },
      placements: vi.fn(async () => [aliceWithTriageOverride]),
      logger: { log: vi.fn() },
    });

    await modelCall.call({
      kind: "triage",
      key: "proactive-triage:room_1",
      owner: { tenantId: alice.tenantId, ownerActorId: alice.ownerActorId },
      input: "{}",
      schemaName: "proactive_triage",
      outputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["action", "reason"],
        properties: {
          action: { type: "string" },
          reason: { type: "string" },
        },
      },
    });

    expect(invokeModel).toHaveBeenCalledTimes(1);
    expect(invokeModel.mock.calls[0]![0]).toBe("computer_triage");
    expect(invokeModel.mock.calls[0]![1]).toMatchObject({
      runtimeType: "pi",
      model: "local/qwen3-4b-triage",
      reasoningEffort: "low",
    });
  });
});
