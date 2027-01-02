import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalComputer } from "@/features/rooms/members/agent-move-target";
import { confirmSystemModelRoutePreset } from "@/features/teamhub/teamhub-agent-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
  TeamHubSystemModelRouteItem,
  TeamHubSystemModelRouteList,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  systemModelRoutesQueryKey,
  TOKEN_SAVING_BACKGROUND_WORKLOADS,
  useApplySystemModelRoutePreset,
} from "./system-model-routes-queries";
import { SystemModelsPage } from "./system-models-page";
import { TokenSavingPresetCard } from "./token-saving-preset-card";

const TENANT_ID = "tenant-qa";
const COMP_ID = "comp-mac-qa";
const ROUTES_PATH = "/v0/tenants/{tenantId}/system-model-routes";
const PRESET_PATH = "/v0/tenants/{tenantId}/system-model-routes/preset";
const COMPUTERS_PATH = "/v0/tenants/{tenantId}/local-computers";
const PRIVACY_ROUTER_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function makeInitialRoutes(): TeamHubSystemModelRouteList {
  const customWiki: TeamHubSystemModelRouteItem = {
    configured: {
      computer_id: COMP_ID,
      local_runtime_type: "pi",
      runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
    },
    effective: {
      computer_id: COMP_ID,
      computer_name: "Mac mini QA",
      local_runtime_type: "pi",
      runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
      source: "custom",
    },
    mode: "custom",
    workload_kind: "wiki",
  };
  const rest: TeamHubSystemModelRouteItem[] = [
    "agent_memory",
    "memory",
    "wiki_lint",
    "profile_insight",
    "approval",
    "look_around",
    "triage",
    "routine_default",
    "voice",
  ].map((kind) => ({
    effective: {
      computer_id: COMP_ID,
      computer_name: "Mac mini QA",
      local_runtime_type: "claude",
      runtime_model: "claude-sonnet-4-5",
      source: "another_me",
    },
    mode: "follow_another_me",
    workload_kind: kind as TeamHubSystemModelRouteItem["workload_kind"],
  }));
  return {
    another_me: {
      agent_actor_id: "actor-another-me",
      computer_id: COMP_ID,
      computer_name: "Mac mini QA",
      local_runtime_type: "claude",
      runtime_model: "claude-sonnet-4-5",
    },
    items: [customWiki, ...rest],
  };
}

function makeComputersPayload() {
  return {
    items: [
      {
        active_operations: 0,
        computer_id: COMP_ID,
        display_name: "Mac mini QA",
        runtimes: [
          {
            models: [
              {
                id: "localmodels-lib-qwen3-4b/Qwen3-4B",
                is_default: true,
                label: "Qwen3 4B",
              },
            ],
            status: "ready",
            type: "pi",
          },
        ],
        status: "online",
        upgrade_required: false,
        workspace_grants: [],
      },
    ],
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Chaos QA #3673 P1-3: POST /system-model-routes/preset strict response confirmation and onError cache refresh", () => {
  const applyInput: TeamHubApplySystemModelRoutePresetRequest = {
    computer_id: COMP_ID,
    local_runtime_type: "pi",
    preset: "token_saving",
    runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
    workloads: ["triage", "approval", "agent_memory"],
  };
  const resetInput: TeamHubApplySystemModelRoutePresetRequest = {
    preset: "follow_another_me",
    workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
  };

  it.each([
    ["empty object", {}],
    ["null", null],
    ["array", []],
    ["primitive", "ok"],
    [
      "mismatched preset",
      {
        preset: "token_saving",
        routes: makeInitialRoutes(),
        updated_workloads: ["wiki"],
      },
    ],
    [
      "missing routes",
      {
        preset: "follow_another_me",
        updated_workloads: ["wiki"],
      },
    ],
    [
      "routes without items array",
      {
        preset: "follow_another_me",
        routes: { another_me: makeInitialRoutes().another_me },
        updated_workloads: ["wiki"],
      },
    ],
    [
      "routes as array",
      {
        preset: "follow_another_me",
        routes: [],
        updated_workloads: ["wiki"],
      },
    ],
    [
      "routes.another_me as array",
      {
        preset: "follow_another_me",
        routes: {
          another_me: [],
          items: [{ mode: "follow_another_me", workload_kind: "wiki" }],
        },
        updated_workloads: ["wiki"],
      },
    ],
    [
      "missing updated_workloads",
      {
        preset: "follow_another_me",
        routes: makeInitialRoutes(),
      },
    ],
    [
      "malformed updated_workloads entry",
      {
        preset: "follow_another_me",
        routes: makeInitialRoutes(),
        updated_workloads: [null, "wiki"],
      },
    ],
    [
      "malformed route item inside routes.items",
      {
        preset: "follow_another_me",
        routes: { items: [{ mode: "invalid", workload_kind: "wiki" }] },
        updated_workloads: ["wiki"],
      },
    ],
    [
      "unrequested workload echoed in updated_workloads",
      {
        preset: "follow_another_me",
        routes: {
          items: [{ mode: "follow_another_me", workload_kind: "voice" }],
        },
        updated_workloads: ["voice"],
      },
    ],
    [
      "updated_workloads entry contradicting preset mode in routes.items",
      {
        preset: "follow_another_me",
        routes: makeInitialRoutes(),
        updated_workloads: ["wiki"],
      },
    ],
    [
      "updated_workloads entry missing from routes.items",
      {
        preset: "follow_another_me",
        routes: { items: [] },
        updated_workloads: ["wiki"],
      },
    ],
  ])(
    "rejects malformed POST /system-model-routes/preset payload (%s) with INVALID_SYSTEM_MODEL_ROUTE_RESPONSE",
    async (_, payload) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("POST", PRESET_PATH, () => payload);

      await expect(
        runtime.client.applySystemModelRoutePreset(TENANT_ID, resetInput),
      ).rejects.toMatchObject({
        code: "INVALID_SYSTEM_MODEL_ROUTE_RESPONSE",
        status: 502,
      });
    },
  );

  it("rejects token_saving responses whose updated_workloads contradict requested workloads or custom mode", () => {
    const initialRoutes = makeInitialRoutes();
    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "token_saving",
          routes: initialRoutes,
          updated_workloads: ["triage"],
        },
        applyInput,
      ),
    ).toThrowError(TeamHubError);

    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "token_saving",
          routes: initialRoutes,
          updated_workloads: ["wiki"],
        },
        applyInput,
      ),
    ).toThrowError(TeamHubError);
  });

  it("is strictly idempotent across legitimate Go TeamHub preset responses including empty updated_workloads no-op, tiered apply, and reset", () => {
    const initialRoutes = makeInitialRoutes();

    // Legitimate Go response when token_saving auto-select finds no online Pi runtime.
    const autoSelectNoop: TeamHubApplySystemModelRoutePresetResponse = {
      preset: "token_saving",
      routes: { items: initialRoutes.items },
      updated_workloads: [],
    };
    const noopFirst = confirmSystemModelRoutePreset(autoSelectNoop, {
      preset: "token_saving",
    });
    expect(noopFirst).toEqual(autoSelectNoop);
    expect(
      confirmSystemModelRoutePreset(noopFirst, { preset: "token_saving" }),
    ).toEqual(noopFirst);

    // Legitimate Go response for token_saving smart tiered apply (including blank updated_at and empty another_me normalization).
    const tieredRoutes: TeamHubSystemModelRouteList = {
      another_me: {} as TeamHubSystemModelRouteList["another_me"],
      items: initialRoutes.items.map((item) =>
        applyInput.workloads!.includes(item.workload_kind)
          ? {
              configured: {
                computer_id: ` ${COMP_ID} `,
                local_runtime_type: "pi",
                runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
                runtime_temperature: 0.4,
              },
              effective: {
                computer_id: COMP_ID,
                computer_name: "Mac mini QA",
                local_runtime_type: "pi",
                runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
                source: "custom",
              },
              mode: "custom",
              updated_at: "",
              workload_kind: item.workload_kind,
            }
          : {
              mode: "follow_another_me",
              workload_kind: item.workload_kind,
            },
      ),
    };
    const tieredResponse: TeamHubApplySystemModelRoutePresetResponse = {
      preset: "token_saving",
      routes: tieredRoutes,
      updated_workloads: [" triage ", "approval", "agent_memory"] as never,
    };
    const tieredFirst = confirmSystemModelRoutePreset(
      tieredResponse,
      applyInput,
    );
    expect(tieredFirst.updated_workloads).toEqual([
      "triage",
      "approval",
      "agent_memory",
    ]);
    expect(confirmSystemModelRoutePreset(tieredFirst, applyInput)).toEqual(
      tieredFirst,
    );

    // Legitimate Go response for reset to follow_another_me with another_me omitted and custom voice preserved.
    const resetResponse: TeamHubApplySystemModelRoutePresetResponse = {
      preset: "follow_another_me",
      routes: {
        items: initialRoutes.items.map((item) =>
          item.workload_kind === "voice"
            ? {
                configured: {
                  computer_id: COMP_ID,
                  local_runtime_type: "pi",
                  runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
                },
                mode: "custom",
                workload_kind: "voice",
              }
            : {
                mode: "follow_another_me",
                workload_kind: item.workload_kind,
              },
        ),
      },
      updated_workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
    };
    const resetFirst = confirmSystemModelRoutePreset(resetResponse, resetInput);
    expect(resetFirst).toEqual(resetResponse);
    expect(confirmSystemModelRoutePreset(resetFirst, resetInput)).toEqual(
      resetFirst,
    );
  });

  it("invalidates systemModelRoutesQueryKey on malformed preset responses in useApplySystemModelRoutePreset", async () => {
    const initialRoutes = makeInitialRoutes();
    const queryKey = systemModelRoutesQueryKey(TENANT_ID);

    for (const badResponse of [{}, null]) {
      const runtime = createTestTeamHubRuntime();
      const queryClient = createQueryClient();
      queryClient.setQueryData(queryKey, initialRoutes);
      vi.spyOn(runtime.client, "applySystemModelRoutePreset").mockResolvedValue(
        badResponse as unknown as TeamHubApplySystemModelRoutePresetResponse,
      );

      const { result } = renderHook(
        () => useApplySystemModelRoutePreset(TENANT_ID),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                {children}
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          ),
        },
      );

      await expect(
        result.current.mutateAsync(resetInput),
      ).rejects.toBeInstanceOf(TeamHubError);
      expect(queryClient.getQueryData(queryKey)).toEqual(initialRoutes);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
  });

  it.each([
    ["empty object {}", {}],
    ["null", null],
  ])(
    "shows role=alert error, never renders false status success, and refetches GET /system-model-routes on Reset/Apply with %s",
    async (_, badResponse) => {
      const initialRoutes = makeInitialRoutes();
      const getRoutes = vi.fn(() => initialRoutes);
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on("GET", COMPUTERS_PATH, () => makeComputersPayload())
        .on("GET", PRIVACY_ROUTER_PATH, () => ({
          airlock_active: false,
          computer_id: COMP_ID,
          online: true,
          supported: false,
        }))
        .on("GET", ROUTES_PATH, getRoutes)
        .on("POST", PRESET_PATH, () => badResponse);

      const queryClient = createQueryClient();
      render(
        <MemoryRouter
          initialEntries={[`/t/${TENANT_ID}/settings/models?tab=routing`]}
        >
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <Routes>
                <Route
                  element={<SystemModelsPage />}
                  path="/t/:tenantId/settings/models"
                />
              </Routes>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const resetBtn = await screen.findByTestId(
        "reset-token-saving-preset-btn",
      );
      const presetCard = resetBtn.closest(
        '[data-token-saving-preset-card="true"]',
      ) as HTMLElement;
      const getsBeforeReset = getRoutes.mock.calls.length;

      fireEvent.click(resetBtn);
      const resetAlert = await within(presetCard).findByRole("alert");
      expect(resetAlert).toHaveTextContent(
        "Couldn't apply the token-saving preset",
      );
      expect(within(presetCard).queryByRole("status")).toBeNull();
      expect(presetCard.textContent ?? "").not.toContain("Reset 0 workloads");
      await waitFor(() => {
        expect(getRoutes.mock.calls.length).toBeGreaterThan(getsBeforeReset);
      });

      const getsBeforeApply = getRoutes.mock.calls.length;
      const applyBtn = within(presetCard).getByTestId(
        "apply-token-saving-preset-btn",
      );
      fireEvent.click(applyBtn);
      const applyAlert = await within(presetCard).findByRole("alert");
      expect(applyAlert).toHaveTextContent(
        "Couldn't apply the token-saving preset",
      );
      expect(within(presetCard).queryByRole("status")).toBeNull();
      expect(presetCard.textContent ?? "").not.toContain(
        "No eligible target was found",
      );
      await waitFor(() => {
        expect(getRoutes.mock.calls.length).toBeGreaterThan(getsBeforeApply);
      });
    },
  );

  it("defends TokenSavingPresetCard directly when onApplyPreset resolves with an empty object", async () => {
    const computers = makeComputersPayload()
      .items as unknown as LocalComputer[];
    const onApplyPreset = vi.fn().mockResolvedValue({});

    render(
      <TokenSavingPresetCard
        computers={computers}
        items={makeInitialRoutes().items}
        onApplyPreset={onApplyPreset}
        pending={false}
      />,
    );

    fireEvent.click(screen.getByTestId("reset-token-saving-preset-btn"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't apply the token-saving preset",
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(applyInput.preset).toBe("token_saving");
  });
});
