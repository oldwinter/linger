import { describe, expect, it, vi } from "vitest";
import type { ModelLease } from "../src/model-tasks.js";
import {
  createRuntimeModelCall,
  inferModelFamily,
  ModelCallError,
  resolveTarget,
  type ModelPlacement,
  type RuntimeModelGateway,
  type RuntimeModelInfo,
} from "../src/runtime-model-call.js";

type Invoke = RuntimeModelGateway["invokeModel"];
type Outcome = Awaited<ReturnType<Invoke>>;

const piPlacement: ModelPlacement = {
  tenantId: "tenant_1",
  ownerActorId: "alice",
  agentId: "agent_alice",
  computerId: "computer_alice",
  runtimeType: "pi",
  model: "localmodels-lib-qwen/qwen3-14b-4bit",
  agentActorId: "another_me_alice",
};

const claudePlacement: ModelPlacement = {
  ...piPlacement,
  ownerActorId: "bob",
  agentId: "agent_bob",
  computerId: "computer_bob",
  runtimeType: "claude",
  model: "claude-sonnet-4-6",
  agentActorId: "another_me_bob",
};

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
};

function makeGateway(options: {
  ready?: (computerId: string, runtime: string) => boolean;
  catalogs?: Partial<Record<string, readonly RuntimeModelInfo[] | undefined>>;
  invoke?: Invoke;
}) {
  const invokeModel = vi.fn<Invoke>(
    options.invoke ??
      (async (_computerId, req) => ({
        outcome: "completed",
        text: '{"ok":true}',
        model: req.model ?? req.runtimeType,
        duration_ms: 5,
      })),
  );
  const supportsModelInvoke = vi.fn(options.ready ?? (() => true));
  const runtimeModels: RuntimeModelGateway["runtimeModels"] = (
    _computerId,
    runtimeType,
  ) =>
    options.catalogs && Object.hasOwn(options.catalogs, runtimeType)
      ? options.catalogs[runtimeType]
      : [];
  const lease: ModelLease = {
    release: () => {},
    borrow: () => ({ release: () => {} }),
    suspend: () => {},
    resume: async () => {},
  };
  const acquireModelCall = vi.fn<RuntimeModelGateway["acquireModelCall"]>(
    async () => lease,
  );
  const gateway: RuntimeModelGateway = {
    invokeModel,
    supportsModelInvoke,
    runtimeModels,
    acquireModelCall,
  };
  return { gateway, invokeModel, supportsModelInvoke, acquireModelCall };
}

describe("inferModelFamily", () => {
  it.each([
    ["claude", "claude-sonnet-4-6", "anthropic"],
    ["claude", undefined, "anthropic"],
    ["codex", "gpt-5.4", "openai"],
    ["codex", "o3-mini", "openai"],
    ["codex", "o4-mini", "openai"],
    ["codex", undefined, "openai"],
    ["gemini", "gemini-2.5-pro", "google"],
    ["gemini", undefined, "google"],
    ["pi", "mlx-community/Qwen3-14B-4bit", "qwen"],
    ["pi", "localmodels-lib-qwen/qwq-32b", "qwen"],
    ["pi", "mlx-community/Llama-3.3-8B-Instruct-4bit", "llama"],
    ["pi", "deepseek-r1-distill-qwen-14b", "deepseek"],
    ["pi", "deepseek-r1-distill-llama-8b", "deepseek"],
    ["pi", "google/gemma-3-27b-it", "gemma"],
    ["pi", "mistral-small-3.1-24b", "mistral"],
    ["pi", "kimi-k2-instruct", "kimi"],
    ["pi", "MiniMax-M1-80k", "minimax"],
    ["pi", "glm-4.5-air", "glm"],
    ["pi", undefined, undefined],
  ] as const)("maps (%s, %s) -> %s", (runtimeType, modelId, expected) => {
    expect(inferModelFamily(runtimeType, modelId)).toBe(expected);
  });
});

describe("Heterogeneous model routing", () => {
  it("picks a different local model family on Pi when localOnly is true", async () => {
    const { gateway, invokeModel } = makeGateway({
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-14b-4bit",
            runtimeModel: "localmodels-lib-qwen/qwen3-14b-4bit",
            isDefault: true,
          },
          {
            id: "localmodels-lib-llama/llama-3.3-8b-4bit",
            runtimeModel: "localmodels-lib-llama/llama-3.3-8b-4bit",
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
    });
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [piPlacement],
    });

    const result = await modelCall.call({
      kind: "wiki",
      key: "wiki:lint:page1",
      owner: { tenantId: "tenant_1", ownerActorId: "alice" },
      preferHeterogeneousFrom: {
        runtimeType: "pi",
        modelId: "localmodels-lib-qwen/qwen3-14b-4bit",
        localOnly: true,
      },
      input: "Lint this page.",
      schemaName: "lint",
      outputSchema: schema,
    });

    expect(result).toEqual({
      output: { ok: true },
      model: "localmodels-lib-llama/llama-3.3-8b-4bit",
      heterogeneous: true,
      runtimeType: "pi",
    });
    expect(invokeModel).toHaveBeenCalledWith(
      "computer_alice",
      expect.objectContaining({
        runtimeType: "pi",
        model: "localmodels-lib-llama/llama-3.3-8b-4bit",
      }),
    );
  });

  it("never jumps to cloud runtimes or BYOK models when local Pi has only one family", async () => {
    const { gateway, invokeModel } = makeGateway({
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-14b-4bit",
            runtimeModel: "localmodels-lib-qwen/qwen3-14b-4bit",
            isDefault: true,
          },
          {
            id: "localmodels-byok/claude-sonnet-4-6",
            runtimeModel: "localmodels-byok/claude-sonnet-4-6",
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
    });
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [piPlacement],
    });

    const result = await modelCall.call({
      kind: "wiki",
      key: "wiki:lint:single-local",
      owner: { tenantId: "tenant_1", ownerActorId: "alice" },
      preferHeterogeneousFrom: {
        runtimeType: "pi",
        modelId: "localmodels-lib-qwen/qwen3-14b-4bit",
        localOnly: true,
      },
      input: "Lint this page.",
      schemaName: "lint",
      outputSchema: schema,
    });

    expect(result).toEqual({
      output: { ok: true },
      model: "localmodels-lib-qwen/qwen3-14b-4bit",
      heterogeneous: false,
      runtimeType: "pi",
    });
    expect(invokeModel).toHaveBeenCalledWith(
      "computer_alice",
      expect.objectContaining({
        runtimeType: "pi",
        model: "localmodels-lib-qwen/qwen3-14b-4bit",
      }),
    );
  });

  it("routes a cloud-placed owner onto ready local Pi when localOnly is true", async () => {
    const { gateway, invokeModel } = makeGateway({
      catalogs: {
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
          },
        ],
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-14b-4bit",
            runtimeModel: "localmodels-lib-qwen/qwen3-14b-4bit",
            isDefault: true,
          },
        ],
      },
    });
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [claudePlacement],
    });

    const result = await modelCall.call({
      kind: "wiki",
      key: "wiki:lint:cloud-to-local",
      owner: { tenantId: "tenant_1", ownerActorId: "bob" },
      preferHeterogeneousFrom: {
        runtimeType: "claude",
        modelId: "claude-sonnet-4-6",
        localOnly: true,
      },
      input: "Lint privately.",
      schemaName: "lint",
      outputSchema: schema,
    });

    expect(result).toEqual({
      output: { ok: true },
      model: "localmodels-lib-qwen/qwen3-14b-4bit",
      heterogeneous: true,
      runtimeType: "pi",
    });
    expect(invokeModel).toHaveBeenCalledWith(
      "computer_bob",
      expect.objectContaining({
        runtimeType: "pi",
        model: "localmodels-lib-qwen/qwen3-14b-4bit",
      }),
    );
  });

  it("fails closed without cloud leakage when localOnly is true and no local Pi runtime is ready", async () => {
    const { gateway, invokeModel } = makeGateway({
      ready: (_computerId, runtime) => runtime === "claude",
      catalogs: {
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
          },
        ],
        pi: undefined,
      },
    });
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [claudePlacement],
    });

    await expect(
      modelCall.call({
        kind: "wiki",
        key: "wiki:lint:blocked",
        owner: { tenantId: "tenant_1", ownerActorId: "bob" },
        preferHeterogeneousFrom: {
          runtimeType: "claude",
          localOnly: true,
        },
        input: "Must never leave local.",
        schemaName: "lint",
        outputSchema: schema,
      }),
    ).rejects.toMatchObject({
      kind: "runtime_unavailable",
    } satisfies Partial<ModelCallError>);
    expect(invokeModel).not.toHaveBeenCalled();
  });

  it("allows cross-runtime cloud heterogeneity when localOnly is explicitly false", async () => {
    const { gateway, invokeModel } = makeGateway({
      ready: (_computerId, runtime) =>
        runtime === "claude" || runtime === "codex",
      catalogs: {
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
    });
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [claudePlacement],
    });

    const result = await modelCall.call({
      kind: "wiki",
      key: "wiki:lint:cloud-optin",
      owner: { tenantId: "tenant_1", ownerActorId: "bob" },
      preferHeterogeneousFrom: {
        runtimeType: "claude",
        modelId: "claude-sonnet-4-6",
        localOnly: false,
      },
      input: "Review with another family.",
      schemaName: "lint",
      outputSchema: schema,
    });

    expect(result).toEqual({
      output: { ok: true },
      model: "gpt-5.4",
      heterogeneous: true,
      runtimeType: "codex",
    });
    expect(invokeModel).toHaveBeenCalledWith(
      "computer_bob",
      expect.objectContaining({
        runtimeType: "codex",
        model: "gpt-5.4",
      }),
    );
  });

  it("honestly flips heterogeneous to false if the Runtime overrides the executed model back to the compiler family", async () => {
    const { gateway } = makeGateway({
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-14b-4bit",
            runtimeModel: "localmodels-lib-qwen/qwen3-14b-4bit",
            isDefault: true,
          },
          {
            id: "localmodels-lib-llama/llama-3.3-8b-4bit",
            runtimeModel: "localmodels-lib-llama/llama-3.3-8b-4bit",
          },
        ],
      },
      invoke: async (): Promise<Outcome> => ({
        outcome: "completed",
        text: '{"ok":true}',
        // Simulate host falling back to the original Qwen family at execution time.
        model: "qwen3-14b-4bit",
        duration_ms: 8,
      }),
    });
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [piPlacement],
    });

    const result = await modelCall.call({
      kind: "wiki",
      key: "wiki:lint:override",
      owner: { tenantId: "tenant_1", ownerActorId: "alice" },
      preferHeterogeneousFrom: {
        modelFamily: "qwen",
        localOnly: true,
      },
      input: "Lint page.",
      schemaName: "lint",
      outputSchema: schema,
    });

    expect(result.heterogeneous).toBe(false);
    expect(result.model).toBe("qwen3-14b-4bit");
  });

  it("propagates heterogeneous routing cleanly through model chains", async () => {
    const { gateway, invokeModel } = makeGateway({
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-14b-4bit",
            runtimeModel: "localmodels-lib-qwen/qwen3-14b-4bit",
            isDefault: true,
          },
          {
            id: "localmodels-lib-gemma/gemma-3-27b-4bit",
            runtimeModel: "localmodels-lib-gemma/gemma-3-27b-4bit",
          },
        ],
      },
    });
    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [piPlacement],
    });

    const result = await modelCall.chain(
      {
        kind: "wiki",
        key: "wiki:lint:chain",
        owner: { tenantId: "tenant_1", ownerActorId: "alice" },
        preferHeterogeneousFrom: { localOnly: true },
      },
      (chain) =>
        chain.call({
          step: "page-1",
          input: "Check page 1.",
          schemaName: "lint",
          outputSchema: schema,
        }),
    );

    expect(result).toEqual({
      output: { ok: true },
      model: "localmodels-lib-gemma/gemma-3-27b-4bit",
      heterogeneous: true,
      runtimeType: "pi",
    });
    expect(invokeModel).toHaveBeenCalledWith(
      "computer_alice",
      expect.objectContaining({
        runtimeType: "pi",
        model: "localmodels-lib-gemma/gemma-3-27b-4bit",
      }),
    );
  });

  it("preserves exact legacy resolveTarget output when preferHeterogeneousFrom is omitted", () => {
    const { gateway } = makeGateway({
      catalogs: {
        claude: [
          {
            id: "claude-sonnet-4-6",
            runtimeModel: "claude-sonnet-4-6",
            isDefault: true,
          },
        ],
      },
    });
    const resolved = resolveTarget(gateway, claudePlacement);
    expect(resolved).toEqual({
      runtimeType: "claude",
      offline: false,
      model: {
        id: "claude-sonnet-4-6",
        runtimeModel: "claude-sonnet-4-6",
        isDefault: true,
      },
      wireModel: "claude-sonnet-4-6",
    });
    expect("heterogeneous" in resolved).toBe(false);
  });

  it.each([
    [
      "extgw-magpie cloud gateway models",
      [
        {
          id: "extgw-magpie/claude-sonnet-4-6",
          runtimeModel: "extgw-magpie/claude-sonnet-4-6",
          isDefault: true,
        },
        {
          id: "extgw-magpie/gpt-5.4",
          runtimeModel: "extgw-magpie/gpt-5.4",
        },
      ],
    ],
    [
      "localmodels-byok-* prefixed BYOK models",
      [
        {
          id: "localmodels-byok-openai/gpt-5.4",
          runtimeModel: "localmodels-byok-openai/gpt-5.4",
          isDefault: true,
        },
        {
          id: "localmodels-byok-anthropic/claude-sonnet-4-6",
          runtimeModel: "localmodels-byok-anthropic/claude-sonnet-4-6",
        },
      ],
    ],
    [
      "direct cloud provider prefixes (anthropic/* and openai/*)",
      [
        {
          id: "anthropic/claude-sonnet-4-6",
          runtimeModel: "anthropic/claude-sonnet-4-6",
          isDefault: true,
        },
        {
          id: "openai/gpt-5.4",
          runtimeModel: "openai/gpt-5.4",
        },
      ],
    ],
    ["empty Pi model catalog", []],
  ] as const)(
    "fails closed with localOnlyBlocked on Pi placement when catalog has only %s",
    async (_label, piCatalog) => {
      const { gateway, invokeModel } = makeGateway({
        catalogs: {
          pi: piCatalog,
          claude: [
            {
              id: "claude-sonnet-4-6",
              runtimeModel: "claude-sonnet-4-6",
              isDefault: true,
            },
          ],
        },
      });
      const resolved = resolveTarget(gateway, piPlacement, {
        runtimeType: "pi",
        modelId: "localmodels-lib-qwen/qwen3-14b-4bit",
        localOnly: true,
      });
      expect(resolved.localOnlyBlocked).toBe(true);
      expect(resolved.model).toBeUndefined();

      const modelCall = createRuntimeModelCall({
        gateway,
        placements: async () => [piPlacement],
      });
      await expect(
        modelCall.call({
          kind: "wiki",
          key: `wiki:lint:blocked:${_label}`,
          owner: { tenantId: "tenant_1", ownerActorId: "alice" },
          preferHeterogeneousFrom: {
            runtimeType: "pi",
            modelId: "localmodels-lib-qwen/qwen3-14b-4bit",
            localOnly: true,
          },
          input: "Must stay strictly local.",
          schemaName: "lint",
          outputSchema: schema,
        }),
      ).rejects.toMatchObject({
        kind: "runtime_unavailable",
      } satisfies Partial<ModelCallError>);
      expect(invokeModel).not.toHaveBeenCalled();
    },
  );

  it("fails closed on Pi placement when localOnly is true and Pi runtime does not support model invoke", async () => {
    const { gateway, invokeModel } = makeGateway({
      ready: (_computerId, runtime) => runtime !== "pi",
      catalogs: {
        pi: [
          {
            id: "localmodels-lib-qwen/qwen3-14b-4bit",
            runtimeModel: "localmodels-lib-qwen/qwen3-14b-4bit",
            isDefault: true,
          },
          {
            id: "localmodels-lib-llama/llama-3.3-8b-4bit",
            runtimeModel: "localmodels-lib-llama/llama-3.3-8b-4bit",
          },
        ],
      },
    });

    const resolved = resolveTarget(gateway, piPlacement, {
      runtimeType: "pi",
      modelId: "localmodels-lib-qwen/qwen3-14b-4bit",
      localOnly: true,
    });
    expect(resolved.localOnlyBlocked).toBe(true);
    expect(resolved.model).toBeUndefined();

    const modelCall = createRuntimeModelCall({
      gateway,
      placements: async () => [piPlacement],
    });
    await expect(
      modelCall.call({
        kind: "wiki",
        key: "wiki:lint:pi-not-ready",
        owner: { tenantId: "tenant_1", ownerActorId: "alice" },
        preferHeterogeneousFrom: {
          runtimeType: "pi",
          modelId: "localmodels-lib-qwen/qwen3-14b-4bit",
          localOnly: true,
        },
        input: "Must require ready Pi.",
        schemaName: "lint",
        outputSchema: schema,
      }),
    ).rejects.toMatchObject({
      kind: "runtime_unavailable",
    } satisfies Partial<ModelCallError>);
    expect(invokeModel).not.toHaveBeenCalled();
  });
});
