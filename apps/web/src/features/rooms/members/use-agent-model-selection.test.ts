// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import {
  localModelEngineBadges,
  stripEngineSuffix,
} from "@/features/local-models/local-model-engine";
import {
  localModelsQueryKey,
  type LocalModelsView,
} from "@/features/local-models/local-models-queries";
import {
  gb,
  localModel as buildLocalModel,
  macView,
  modelView,
} from "@/features/local-models/local-models-test-support";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

import { type LocalComputer, resolveModelOnRuntime } from "./agent-move-target";
import { localPiModelMap } from "./runtime-setting-rows";
import {
  isSameLocalPiModel,
  normalizeLocalPiModel,
  reasoningEffortLabel,
  reasoningEffortShortLabel,
  useResolvedAgentModelDisplay,
  useResolvedAgentModelLabel,
} from "./use-agent-model-selection";

afterEach(() => resetLanguageForTest());

describe("reasoningEffortLabel", () => {
  it("translates known reasoning efforts including minimal, off, and persistent (#1573)", async () => {
    expect(reasoningEffortLabel("off")).toBe("Off");
    expect(reasoningEffortLabel("minimal")).toBe("Minimal");
    expect(reasoningEffortLabel("xhigh")).toBe("Extra");
    expect(reasoningEffortLabel("persistent")).toBe("Persistent");

    await setLanguage("zh-CN");
    expect(reasoningEffortLabel("off", translate)).toBe(
      zhCN.composer.effortOff,
    );
    expect(reasoningEffortLabel("minimal", translate)).toBe(
      zhCN.composer.effortMinimal,
    );
    expect(reasoningEffortLabel("xhigh", translate)).toBe(
      zhCN.composer.effortExtraHigh,
    );
    expect(reasoningEffortLabel("persistent", translate)).toBe(
      zhCN.composer.effortPersistent,
    );
  });

  it("formats unknown future effort tokens cleanly without throwing", () => {
    expect(reasoningEffortLabel("super_high")).toBe("Super high");
    expect(reasoningEffortLabel("tier-2")).toBe("Tier 2");
    expect(reasoningEffortLabel("toString")).toBe("ToString");
  });

  it("returns an empty string for null or non-string effort values (#2750)", () => {
    expect(reasoningEffortLabel(null as unknown as string)).toBe("");
    expect(reasoningEffortLabel(undefined as unknown as string)).toBe("");
    expect(reasoningEffortShortLabel(null as unknown as string)).toBe("");
    expect(reasoningEffortShortLabel(undefined as unknown as string)).toBe("");
  });
});

describe("normalizeLocalPiModel", () => {
  it("strips the legacy localmodels-library prefix only for localmodels-lib models", () => {
    expect(
      normalizeLocalPiModel(
        "localmodels-library/localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B",
      ),
    ).toBe("localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B");
    expect(
      normalizeLocalPiModel("localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B"),
    ).toBe("localmodels-lib-qwen3-coder-30b/Qwen3-Coder-30B");
    expect(normalizeLocalPiModel("localmodels-library/qwen3-coder-30b")).toBe(
      "localmodels-library/qwen3-coder-30b",
    );
    expect(normalizeLocalPiModel(undefined)).toBeUndefined();
  });

  it("normalizes localPiModelMap keys across legacy and direct-Pi prefixes", () => {
    const view = {
      available: true,
      models: [
        {
          model: {
            pi_model: "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
            state: "idle",
          },
        },
        {
          model: {
            pi_model: "localmodels-lib-loaded/Loaded",
            state: "loaded",
          },
        },
      ],
    } as unknown as LocalModelsView;
    const byId = localPiModelMap(view);
    expect(byId.get("localmodels-lib-qwen3-4b/Qwen3-4B")?.state).toBe("idle");
    expect(
      byId.get(
        normalizeLocalPiModel(
          "localmodels-library/localmodels-lib-qwen3-4b/Qwen3-4B",
        ),
      )?.state,
    ).toBe("idle");
    expect(byId.get("localmodels-lib-loaded/Loaded")?.state).toBe("loaded");
  });

  it("derives localModelEngineBadges only for multi-engine or accelerated hosts", () => {
    const singleLlama = {
      available: true,
      models: [
        {
          model: {
            engine: "llama.cpp",
            engine_label: "llama.cpp b12588 · Metal",
            pi_model: "localmodels-lib-inkling-2-mini/Inkling-2-Mini",
          },
        },
      ],
    } as unknown as LocalModelsView;
    expect(localModelEngineBadges(singleLlama).size).toBe(0);

    const dualMac = {
      available: true,
      models: [
        {
          model: {
            engine: "llama.cpp",
            engine_label: "llama.cpp b12588 · Metal",
            pi_model:
              "localmodels-library/localmodels-lib-inkling-2-mini/Inkling-2-Mini",
          },
        },
        {
          model: {
            engine: "polystrata",
            engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
            pi_model: "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini",
          },
        },
      ],
    } as unknown as LocalModelsView;
    const badges = localModelEngineBadges(dualMac);
    expect(badges.get("localmodels-lib-inkling-2-mini/Inkling-2-Mini")).toEqual(
      {
        engine: "llama.cpp",
        label: "llama.cpp",
        title: "llama.cpp b12588 · Metal",
      },
    );
    expect(
      badges.get("localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini"),
    ).toEqual({
      engine: "polystrata",
      label: "PolyStrata",
      title: "PolyStrata 0.2.20-poly.9 · Metal",
    });

    const withMlxDisplayName = {
      available: true,
      models: [
        ...dualMac.models,
        {
          model: {
            engine_display_name: "MLX",
            engine_label: "MLX 0.24 · Metal",
            pi_model: "localmodels-lib-inkling-2-mini-mlx/Inkling-2-Mini",
          },
        },
      ],
    } as unknown as LocalModelsView;
    expect(
      localModelEngineBadges(withMlxDisplayName).get(
        "localmodels-lib-inkling-2-mini-mlx/Inkling-2-Mini",
      ),
    ).toEqual({
      label: "MLX",
      title: "MLX 0.24 · Metal",
    });
    expect(
      stripEngineSuffix("Inkling 2 Mini (4-bit) · MLX", {
        engine: undefined,
        engine_display_name: "MLX",
      }),
    ).toBe("Inkling 2 Mini (4-bit)");
  });

  it("never treats missing or empty local Pi selectors as equal", () => {
    expect(isSameLocalPiModel(undefined, undefined)).toBe(false);
    expect(isSameLocalPiModel(null, undefined)).toBe(false);
    expect(isSameLocalPiModel("", "")).toBe(false);
    expect(isSameLocalPiModel("   ", "")).toBe(false);
    expect(
      isSameLocalPiModel(undefined, "localmodels-lib-inkling/Inkling"),
    ).toBe(false);
    expect(
      isSameLocalPiModel(
        "localmodels-library/localmodels-lib-inkling/Inkling",
        "localmodels-lib-inkling/Inkling",
      ),
    ).toBe(true);
  });
});

describe("useResolvedAgentModelDisplay", () => {
  const tenantId = "tenant-northstar";
  const computerId = "computer-mac";
  const polyPiModel = "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini";

  function createSeededClientAndQueryClient() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const computersPage = {
      items: [
        {
          computer_id: computerId,
          display_name: "Mac Studio",
          platform: "darwin",
          runtimes: [
            {
              models: [
                {
                  allowed_reasoning_effort: ["medium", "high", "xhigh"],
                  id: "neon",
                  label: "Neon",
                },
              ],
              status: "ready",
              type: "antigravity",
            },
            {
              models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
              status: "ready",
              type: "claude",
            },
            {
              models: [
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "gpt-5.4",
                  label: "5.4 Sol",
                },
              ],
              status: "ready",
              type: "codex",
            },
            {
              models: [
                {
                  id: polyPiModel,
                  label: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                },
                {
                  id: "localmodels-byok/gpt-5.4",
                  label: "GPT-5.4",
                },
              ],
              status: "ready",
              type: "pi",
            },
          ],
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    };
    const cachedLocalModels = macView({
      models: [
        // Uninstalled local model listed first on 24GB Mac: `pi_model` is absent.
        modelView(
          buildLocalModel({
            display_name: "Inkling 2 Mini",
            engine: "llama.cpp",
            engine_label: "llama.cpp b12588 · Metal",
            fit: "unified",
            id: "inkling-2-mini:UD-Q4_K_M",
            memory_bytes: gb(16),
            name: "Inkling 2 Mini (UD-Q4_K_M)",
            pi_model: undefined,
            pool: "unified",
            quant: "UD-Q4_K_M",
            state: "absent",
          }),
        ),
        modelView(
          buildLocalModel({
            display_name: "Empty Selector Model",
            engine: "llama.cpp",
            fit: "unified",
            id: "empty-selector:Q4_K_M",
            memory_bytes: gb(8),
            name: "Empty Selector Model",
            pi_model: "",
            pool: "unified",
            quant: "Q4_K_M",
            state: "absent",
          }),
        ),
        modelView(
          buildLocalModel({
            context_tokens: 131_072,
            display_name: "Inkling 2 Mini",
            engine: "polystrata",
            engine_display_name: "PolyStrata",
            engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
            fit: "unified",
            id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
            memory_bytes: gb(26.2),
            name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
            pi_model: polyPiModel,
            pool: "unified",
            quant: "UD-Q4_K_XL",
            quant_fidelity: "high_fidelity_compact",
            state: "loaded",
          }),
        ),
      ],
    });
    queryClient.setQueryData(localComputersQueryKey(tenantId), computersPage);
    queryClient.setQueryData(
      localModelsQueryKey(tenantId, computerId),
      cachedLocalModels,
    );
    const client = {
      api: {
        GET: async () => ({
          data: cachedLocalModels,
          response: new Response(null, { status: 200 }),
        }),
      },
      listTenantLocalComputers: async () => computersPage,
    } as unknown as TeamHubClient;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    return { client, wrapper };
  }

  it.each([
    {
      expectedLabel: "Neon",
      model: "neon",
      reasoningEffort: "xhigh" as const,
      runtimeType: "antigravity" as const,
    },
    {
      expectedLabel: "Claude Sonnet 4.6",
      model: "claude-sonnet-4-6",
      runtimeType: "claude" as const,
    },
    {
      expectedLabel: "5.4 Sol",
      model: "gpt-5.4",
      reasoningEffort: "medium" as const,
      runtimeType: "codex" as const,
    },
    {
      expectedLabel: "GPT-5.4",
      model: "localmodels-byok/gpt-5.4",
      runtimeType: "pi" as const,
    },
  ])(
    "does not let cached uninstalled local models hijack $runtimeType ($model) labels",
    async ({ expectedLabel, model, reasoningEffort, runtimeType }) => {
      const { client, wrapper } = createSeededClientAndQueryClient();
      const runtime: TeamHubTenantAgent["runtime"] = {
        model,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        placement: {
          computer_id: computerId,
          runtime_type: runtimeType,
          type: "local",
          workspace_grant_id: "grant-1",
        },
      };

      const { result } = renderHook(
        () => ({
          display: useResolvedAgentModelDisplay(client, tenantId, runtime),
          fullLabel: useResolvedAgentModelLabel(client, tenantId, runtime),
        }),
        { wrapper },
      );

      await waitFor(() =>
        expect(result.current.display.label).toBe(expectedLabel),
      );
      expect(result.current.display.label).not.toContain("Inkling 2 Mini");
      expect(result.current.display.localModel).toBeUndefined();
      expect(result.current.display.engineBadge).toBeUndefined();
      expect(result.current.display.tooltip).toBeUndefined();
      expect(result.current.fullLabel).toBe(expectedLabel);
    },
  );

  it("never matches an empty Pi selector against cached uninstalled or blank pi_model entries", () => {
    const { client, wrapper } = createSeededClientAndQueryClient();
    const runtime: TeamHubTenantAgent["runtime"] = {
      model: "",
      placement: {
        computer_id: computerId,
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: "grant-1",
      },
    };

    const { result } = renderHook(
      () => useResolvedAgentModelDisplay(client, tenantId, runtime),
      { wrapper },
    );

    expect(result.current.localModel).toBeUndefined();
    expect(result.current.engineBadge).toBeUndefined();
    expect(result.current.tooltip).toBeUndefined();
    expect(result.current.label).toBeUndefined();
  });

  it("still resolves display_name, engine badge, and tooltip for real local-library Pi models", async () => {
    const { client, wrapper } = createSeededClientAndQueryClient();
    const runtime: TeamHubTenantAgent["runtime"] = {
      model: polyPiModel,
      placement: {
        computer_id: computerId,
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: "grant-1",
      },
    };

    const { result } = renderHook(
      () => ({
        display: useResolvedAgentModelDisplay(client, tenantId, runtime),
        fullLabel: useResolvedAgentModelLabel(client, tenantId, runtime),
      }),
      { wrapper },
    );

    await waitFor(() =>
      expect(result.current.display.localModel?.id).toBe(
        "inkling-2-mini-q4-poly:UD-Q4_K_XL",
      ),
    );
    expect(result.current.display.label).toBe("Inkling 2 Mini");
    expect(result.current.display.engineBadge).toEqual({
      engine: "polystrata",
      label: "PolyStrata",
      title: "PolyStrata 0.2.20-poly.9 · Metal",
    });
    expect(result.current.display.tooltip).toBe(
      "Inkling 2 Mini · High-fidelity compact · UD-Q4_K_XL · PolyStrata · 128K",
    );
    expect(result.current.fullLabel).toBe("Inkling 2 Mini · PolyStrata");
  });

  it("resolves cleanly under React.StrictMode when computers, runtimes, models, and labels contain nulls (#2750)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const malformedComputersPage = {
      items: [
        null,
        {
          computer_id: computerId,
          display_name: "Mac Studio",
          platform: "darwin",
          runtimes: [
            null,
            {
              models: [null, { id: "claude-sonnet-4-5", label: null }],
              status: "ready",
              type: "claude",
            },
          ],
          status: "online",
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    };
    queryClient.setQueryData(
      localComputersQueryKey(tenantId),
      malformedComputersPage,
    );
    const client = {
      listTenantLocalComputers: async () => malformedComputersPage,
    } as unknown as TeamHubClient;
    const strictWrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        StrictMode,
        null,
        createElement(QueryClientProvider, { client: queryClient }, children),
      );
    const runtime: TeamHubTenantAgent["runtime"] = {
      model: "claude-sonnet-4-5",
      placement: {
        computer_id: computerId,
        runtime_type: "claude",
        type: "local",
        workspace_grant_id: "grant-1",
      },
    };

    const { result } = renderHook(
      () => useResolvedAgentModelDisplay(client, tenantId, runtime),
      { wrapper: strictWrapper },
    );

    await waitFor(() => expect(result.current.label).toBe("Claude Sonnet 4.5"));
  });
});

describe("resolveModelOnRuntime", () => {
  const agentWithModel = (model: string, runtimeType: "acp" | "pi" = "pi") =>
    ({
      runtime: {
        model,
        placement: {
          computer_id: "computer-old",
          runtime_type: runtimeType,
          type: "local",
          workspace_grant_id: "grant-workspace",
        },
      },
    }) as unknown as TeamHubTenantAgent;

  const piRuntime = (
    models: LocalComputer["runtimes"][number]["models"],
  ): LocalComputer["runtimes"][number] => ({
    models,
    status: "ready",
    type: "pi",
  });

  const byokModel = {
    id: "localmodels-byok/gpt-5.4",
    label: "GPT-5.4",
    is_default: true,
  };
  const localModel = {
    id: "localmodels-lib-qwen3-4b/Qwen3-4B",
    label: "Qwen3 4B",
    is_default: false,
  };

  it("keeps ACP moves on the original plugin even when a different one is ready first", () => {
    const agent = agentWithModel("second/old", "acp");
    const first = { id: "first/basic", label: "Basic" };
    const second = { id: "second/new", label: "New" };
    const runtime = { type: "acp", status: "ready" } as const;
    expect(
      resolveModelOnRuntime(agent, { ...runtime, models: [first, second] })
        .model,
    ).toBe(second.id);
    expect(
      resolveModelOnRuntime(agent, { ...runtime, models: [first] }).model,
    ).toBe("");
  });

  it("preserves local and BYOK source categories for legacy sentinels regardless of catalog order", () => {
    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-agent"),
        piRuntime([byokModel, localModel]),
      ).model,
    ).toBe(localModel.id);

    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-byok"),
        piRuntime([
          { ...localModel, is_default: true },
          { ...byokModel, is_default: false },
        ]),
      ).model,
    ).toBe(byokModel.id);

    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels-byok"),
        piRuntime([localModel, byokModel]),
      ).model,
    ).toBe(byokModel.id);
  });

  it("leaves the model empty instead of crossing local and BYOK when the target lacks that source", () => {
    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-agent"),
        piRuntime([byokModel]),
      ).model,
    ).toBe("");

    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels/localmodels-byok"),
        piRuntime([localModel]),
      ).model,
    ).toBe("");
  });

  it("prefers the default model within the same Pi source category over an earlier standby model", () => {
    const standbyLocal = {
      id: "localmodels-lib-gemma3-4b/Gemma-3-4B",
      label: "Gemma 3 4B",
      is_default: false,
    };
    const defaultLocal = {
      ...localModel,
      is_default: true,
    };
    expect(
      resolveModelOnRuntime(
        agentWithModel("localmodels-lib-old/Old-Local"),
        piRuntime([byokModel, standbyLocal, defaultLocal]),
      ).model,
    ).toBe(defaultLocal.id);
  });
});
