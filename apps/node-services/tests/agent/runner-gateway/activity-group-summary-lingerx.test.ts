import { afterEach, describe, expect, it, vi } from "vitest";

import {
  handleActivityGroupSummary,
  type ActivitySummaryGateway,
} from "../../../src/activity-group-summary-lingerx.js";
import {
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../../src/airgap-runtime.js";
import {
  ModelCallError,
  type ModelCall,
} from "../../../src/runtime-model-call.js";

function failResponder(
  status: 400 | 403 | 502 | 503 | 504,
  code: string,
  message: string,
): Response {
  return Response.json({ error: { code, message } }, { status });
}

function makeModelCall(impl?: Partial<ModelCall>): ModelCall {
  return {
    call: vi.fn(async () => ({
      output: {
        zh: "\u6838\u67e5\u767b\u5f55\u8d85\u65f6\u5e76\u66f4\u65b0\u914d\u7f6e",
        en: "Checked login timeout and updated config",
      },
      model: "openai/gpt-4o-mini",
    })),
    text: vi.fn(async () => ({ output: "", model: "" })),
    workspace: vi.fn(async () => ({ output: [], model: "" })),
    chain: vi.fn(async (_spec, body) =>
      body({
        signal: new AbortController().signal,
        call: vi.fn(),
        text: vi.fn(),
        workspace: vi.fn(),
      }),
    ),
    ...impl,
  };
}

function makeGateway(
  overrides?: Partial<ActivitySummaryGateway>,
): ActivitySummaryGateway {
  return {
    supportsModelInvoke: vi.fn(() => true),
    supportsModelInvokeModel: vi.fn(() => true),
    localModelsSnapshot: vi.fn(() => ({
      available: true,
      observed_at: "2026-12-26T01:00:00Z",
      pools: [],
      models: [
        {
          id: "qwen-fast",
          pi_model: "localmodels/qwen-fast",
          state: "loaded" as const,
        },
      ],
    })),
    runtimeModels: vi.fn(() => [
      {
        id: "localmodels/qwen-fast",
        label: "Qwen Fast",
        runtimeModel: "localmodels/qwen-fast",
        link: "api" as const,
      },
    ]),
    invokeModel: vi.fn(async () => ({
      outcome: "completed" as const,
      duration_ms: 42,
      text: '{"zh":"\u672c\u5730\u5b8c\u6210\u914d\u7f6e\u68c0\u67e5","en":"Completed local config check"}',
      model: "localmodels/qwen-fast",
    })),
    ...overrides,
  };
}

describe("handleActivityGroupSummary", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("redacts inline secrets and routes normal requests via triage with effort none", async () => {
    const modelCall = makeModelCall();
    const response = await handleActivityGroupSummary({
      modelCall,
      gateway: undefined,
      body: {
        tenant_id: "t1",
        owner_actor_id: "u1",
        room_id: "r1",
        segment_key: "linger:f5ae7ce76d1ae8bf",
        instructions:
          "Summarize concisely. Token: Bearer supersecret1234567890",
        prompt: "Step 1: checked auth with sk-live-secret9876543210",
        timeout_ms: 25_000,
      },
      signal: new AbortController().signal,
      fail: failResponder,
    });

    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      zh: string;
      en: string;
      model: string;
    };
    expect(json.en).toBe("Checked login timeout and updated config");
    expect(json.model).toBe("openai/gpt-4o-mini");

    expect(modelCall.call).toHaveBeenCalledTimes(1);
    const callArg = vi.mocked(modelCall.call).mock.calls[0]![0];
    expect(callArg.kind).toBe("triage");
    expect(callArg.workloadKind).toBe("triage");
    expect(callArg.effort).toBe("none");
    expect(callArg.timeoutMs).toBe(25_000);
    expect(callArg.input).not.toContain("sk-live-secret9876543210");
    expect(callArg.instructions).not.toContain("supersecret1234567890");
    expect(callArg.input).toContain("[Redacted]");
  });

  it("blocks cloud calls under Air-Gapped Mode when no loaded local model is available", async () => {
    setNodeAirgapEnabled(true, "test");
    const modelCall = makeModelCall();
    const gateway = makeGateway({
      localModelsSnapshot: vi.fn(() => ({
        available: true,
        observed_at: "2026-12-26T01:00:00Z",
        pools: [],
        models: [
          {
            id: "qwen-fast",
            pi_model: "localmodels/qwen-fast",
            state: "idle" as const,
          },
        ],
      })),
    });

    const response = await handleActivityGroupSummary({
      modelCall,
      gateway,
      body: {
        tenant_id: "t1",
        owner_actor_id: "u1",
        room_id: "r1",
        computer_id: "comp_1",
        agent_id: "agent_1",
        segment_key: "linger:f5ae7ce76d1ae8bf",
        prompt: "Step 1: checked config",
      },
      signal: new AbortController().signal,
      fail: failResponder,
    });

    expect(response.status).toBe(403);
    expect(modelCall.call).not.toHaveBeenCalled();
    expect(gateway.invokeModel).not.toHaveBeenCalled();
  });

  it("routes strictly to a loaded trusted local Pi model when local_only is true", async () => {
    const modelCall = makeModelCall();
    const gateway = makeGateway();

    const response = await handleActivityGroupSummary({
      modelCall,
      gateway,
      body: {
        tenant_id: "t1",
        owner_actor_id: "u1",
        room_id: "r1",
        computer_id: "comp_1",
        agent_id: "agent_1",
        segment_key: "linger:f5ae7ce76d1ae8bf",
        prompt: "Step 1: verified local daemon",
        local_only: true,
      },
      signal: new AbortController().signal,
      fail: failResponder,
    });

    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      zh: string;
      en: string;
      model: string;
    };
    expect(json.en).toBe("Completed local config check");
    expect(json.model).toBe("localmodels/qwen-fast");
    expect(modelCall.call).not.toHaveBeenCalled();
    expect(gateway.invokeModel).toHaveBeenCalledTimes(1);
    const invokeArg = vi.mocked(gateway.invokeModel).mock.calls[0]![1];
    expect(invokeArg.requireBoundLocalModel).toBe(true);
    expect(invokeArg.reasoningEffort).toBe("none");
    expect(invokeArg.model).toBe("localmodels/qwen-fast");
  });

  it("maps invalid output to 502 and timeout to 504", async () => {
    const invalidModel = makeModelCall({
      call: vi.fn(async () => {
        throw new ModelCallError("invalid_output", "malformed");
      }),
    });
    const res502 = await handleActivityGroupSummary({
      modelCall: invalidModel,
      gateway: undefined,
      body: {
        tenant_id: "t1",
        owner_actor_id: "u1",
        room_id: "r1",
        segment_key: "linger:f5ae7ce76d1ae8bf",
        prompt: "Step 1: checked logs",
      },
      signal: new AbortController().signal,
      fail: failResponder,
    });
    expect(res502.status).toBe(502);

    const timeoutModel = makeModelCall({
      call: vi.fn(async () => {
        throw new ModelCallError("timed_out", "slow");
      }),
    });
    const res504 = await handleActivityGroupSummary({
      modelCall: timeoutModel,
      gateway: undefined,
      body: {
        tenant_id: "t1",
        owner_actor_id: "u1",
        room_id: "r1",
        segment_key: "linger:f5ae7ce76d1ae8bf",
        prompt: "Step 1: checked logs",
      },
      signal: new AbortController().signal,
      fail: failResponder,
    });
    expect(res504.status).toBe(504);
  });
});
