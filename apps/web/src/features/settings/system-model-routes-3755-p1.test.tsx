import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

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

import { TOKEN_SAVING_BACKGROUND_WORKLOADS } from "./system-model-routes-queries";
import { SystemModelsPage } from "./system-models-page";

const TENANT_ID = "tenant-qa";
const COMP_ID = "comp-mac-qa";
const ROUTES_PATH = "/v0/tenants/{tenantId}/system-model-routes";
const PRESET_PATH = "/v0/tenants/{tenantId}/system-model-routes/preset";
const COMPUTERS_PATH = "/v0/tenants/{tenantId}/local-computers";
const PRIVACY_ROUTER_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router";

function makeRoutes(
  overrides: Partial<
    Record<
      TeamHubSystemModelRouteItem["workload_kind"],
      Partial<TeamHubSystemModelRouteItem>
    >
  > = {},
): TeamHubSystemModelRouteList {
  const kinds: TeamHubSystemModelRouteItem["workload_kind"][] = [
    "wiki",
    "agent_memory",
    "memory",
    "wiki_lint",
    "profile_insight",
    "approval",
    "look_around",
    "triage",
    "routine_default",
    "voice",
  ];
  return {
    another_me: {
      agent_actor_id: "actor-another-me",
      computer_id: COMP_ID,
      computer_name: "Mac mini QA",
      local_runtime_type: "claude",
      runtime_model: "claude-sonnet-4-5",
    },
    items: kinds.map((kind) => ({
      effective: {
        computer_id: COMP_ID,
        computer_name: "Mac mini QA",
        local_runtime_type: "claude",
        runtime_model: "claude-sonnet-4-5",
        source: "another_me",
      },
      mode: "follow_another_me",
      workload_kind: kind,
      ...overrides[kind],
    })),
  };
}

function makeCustomItem(
  workloadKind: TeamHubSystemModelRouteItem["workload_kind"],
  computerId = COMP_ID,
  runtimeType: "pi" | "claude" = "pi",
  model = "localmodels-lib-qwen3-4b/Qwen3-4B",
): TeamHubSystemModelRouteItem {
  return {
    configured: {
      computer_id: computerId,
      local_runtime_type: runtimeType,
      runtime_model: model,
    },
    effective: {
      computer_id: computerId,
      computer_name: "Mac mini QA",
      local_runtime_type: runtimeType,
      runtime_model: model,
      source: "custom",
    },
    mode: "custom",
    workload_kind: workloadKind,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Chaos QA #3755 P1-4: confirmSystemModelRoutePreset strict validation", () => {
  const resetInput: TeamHubApplySystemModelRoutePresetRequest = {
    preset: "follow_another_me",
    workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
  };

  it("rejects follow_another_me empty-reset response when a requested workload remains custom", () => {
    const routesWithCustomWiki = makeRoutes({
      wiki: makeCustomItem("wiki"),
    });
    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "follow_another_me",
          routes: routesWithCustomWiki,
          updated_workloads: [],
        },
        resetInput,
      ),
    ).toThrowError(TeamHubError);
  });

  it("rejects duplicate entries in updated_workloads", () => {
    const allFollow = makeRoutes();
    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "follow_another_me",
          routes: allFollow,
          updated_workloads: ["wiki", "wiki", "wiki"],
        },
        resetInput,
      ),
    ).toThrowError(TeamHubError);
  });

  it("rejects token_saving responses with wrong computer_id, runtime, model, or unreset reset_workloads", () => {
    const tieredInput: TeamHubApplySystemModelRoutePresetRequest = {
      computer_id: COMP_ID,
      local_runtime_type: "pi",
      preset: "token_saving",
      reset_workloads: ["wiki"],
      runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
      workloads: ["triage", "approval"],
    };

    // Wrong computer_id
    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "token_saving",
          routes: makeRoutes({
            approval: makeCustomItem("approval", "comp-wrong"),
            triage: makeCustomItem("triage", "comp-wrong"),
          }),
          updated_workloads: ["triage", "approval"],
        },
        tieredInput,
      ),
    ).toThrowError(TeamHubError);

    // Wrong runtime_type
    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "token_saving",
          routes: makeRoutes({
            approval: makeCustomItem("approval", COMP_ID, "claude"),
            triage: makeCustomItem("triage", COMP_ID, "claude"),
          }),
          updated_workloads: ["triage", "approval"],
        },
        tieredInput,
      ),
    ).toThrowError(TeamHubError);

    // Wrong runtime_model
    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "token_saving",
          routes: makeRoutes({
            approval: makeCustomItem("approval", COMP_ID, "pi", "wrong-model"),
            triage: makeCustomItem("triage", COMP_ID, "pi", "wrong-model"),
          }),
          updated_workloads: ["triage", "approval"],
        },
        tieredInput,
      ),
    ).toThrowError(TeamHubError);

    // Failed to reset reset_workloads ("wiki" still custom!)
    expect(() =>
      confirmSystemModelRoutePreset(
        {
          preset: "token_saving",
          routes: makeRoutes({
            approval: makeCustomItem("approval"),
            triage: makeCustomItem("triage"),
            wiki: makeCustomItem("wiki"),
          }),
          updated_workloads: ["triage", "approval"],
        },
        tieredInput,
      ),
    ).toThrowError(TeamHubError);

    // Valid tiered response passes and is idempotent
    const validResponse: TeamHubApplySystemModelRoutePresetResponse = {
      preset: "token_saving",
      routes: makeRoutes({
        approval: makeCustomItem("approval"),
        triage: makeCustomItem("triage"),
      }),
      updated_workloads: ["triage", "approval"],
    };
    const confirmed = confirmSystemModelRoutePreset(validResponse, tieredInput);
    expect(confirmed).toEqual(validResponse);
    expect(confirmSystemModelRoutePreset(confirmed, tieredInput)).toEqual(
      confirmed,
    );
  });

  it("rejects explicit-target token_saving responses with empty updated_workloads even when input.workloads is omitted or empty, while preserving auto-select no-op", () => {
    const routes = makeRoutes();
    const explicitInputs: TeamHubApplySystemModelRoutePresetRequest[] = [
      {
        computer_id: COMP_ID,
        local_runtime_type: "pi",
        preset: "token_saving",
      },
      {
        computer_id: COMP_ID,
        local_runtime_type: "pi",
        preset: "token_saving",
        workloads: [],
      },
      {
        preset: "token_saving",
        runtime_model: "localmodels-lib-qwen3-4b/Qwen3-4B",
      },
      {
        preset: "token_saving",
        workload_models: { triage: "localmodels-lib-qwen3-4b/Qwen3-4B" },
      } as unknown as TeamHubApplySystemModelRoutePresetRequest,
    ];
    for (const explicitInput of explicitInputs) {
      expect(() =>
        confirmSystemModelRoutePreset(
          {
            preset: "token_saving",
            routes,
            updated_workloads: [],
          },
          explicitInput,
        ),
      ).toThrowError(TeamHubError);
    }

    // Legitimate Go auto-select no-op (no explicit target) still passes and is idempotent.
    const autoNoopResponse: TeamHubApplySystemModelRoutePresetResponse = {
      preset: "token_saving",
      routes,
      updated_workloads: [],
    };
    const autoNoopInput: TeamHubApplySystemModelRoutePresetRequest = {
      preset: "token_saving",
    };
    const confirmedNoop = confirmSystemModelRoutePreset(
      autoNoopResponse,
      autoNoopInput,
    );
    expect(confirmedNoop).toEqual(autoNoopResponse);
    expect(confirmSystemModelRoutePreset(confirmedNoop, autoNoopInput)).toEqual(
      confirmedNoop,
    );

    // Legitimate Go explicit-target response with omitted workloads returns all 9 updated workloads.
    const allCustomRoutes = makeRoutes(
      Object.fromEntries(
        TOKEN_SAVING_BACKGROUND_WORKLOADS.map((kind) => [
          kind,
          makeCustomItem(kind),
        ]),
      ),
    );
    const validExplicitResponse: TeamHubApplySystemModelRoutePresetResponse = {
      preset: "token_saving",
      routes: allCustomRoutes,
      updated_workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
    };
    const confirmedExplicit = confirmSystemModelRoutePreset(
      validExplicitResponse,
      explicitInputs[0]!,
    );
    expect(confirmedExplicit).toEqual(validExplicitResponse);
    expect(
      confirmSystemModelRoutePreset(confirmedExplicit, explicitInputs[0]!),
    ).toEqual(confirmedExplicit);
  });

  it("shows role=alert and refetches routes in UI when Reset returns empty updated_workloads while wiki stays custom", async () => {
    const initialRoutes = makeRoutes({ wiki: makeCustomItem("wiki") });
    const getRoutes = vi.fn(() => initialRoutes);
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", COMPUTERS_PATH, () => ({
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
      }))
      .on("GET", PRIVACY_ROUTER_PATH, () => ({
        airlock_active: false,
        computer_id: COMP_ID,
        online: true,
        supported: false,
      }))
      .on("GET", ROUTES_PATH, getRoutes)
      .on("POST", PRESET_PATH, () => ({
        preset: "follow_another_me",
        routes: initialRoutes,
        updated_workloads: [],
      }));

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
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

    const resetBtn = await screen.findByTestId("reset-token-saving-preset-btn");
    const presetCard = resetBtn.closest(
      '[data-token-saving-preset-card="true"]',
    ) as HTMLElement;
    const getsBefore = getRoutes.mock.calls.length;

    fireEvent.click(resetBtn);
    const alert = await within(presetCard).findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't apply the token-saving preset");
    expect(within(presetCard).queryByRole("status")).toBeNull();
    expect(presetCard.textContent ?? "").not.toContain("Reset 0 workloads");
    await waitFor(() => {
      expect(getRoutes.mock.calls.length).toBeGreaterThan(getsBefore);
    });
  });
});
