import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { resolveTieredPresetPlan } from "@linger/service-kit/local-model-sampling";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setThemePreference } from "@/app/theme";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubLocalComputerPage,
  TeamHubSystemModelRouteItem,
  TeamHubSystemModelRouteList,
  TeamHubSystemWorkloadKind,
  TeamHubUpdateSystemModelRouteRequest,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { TOKEN_SAVING_BACKGROUND_WORKLOADS } from "./system-model-routes-queries";
import { SystemModelsPage } from "./system-models-page";
import { RUNTIME_DEFAULT_SENTINEL } from "./system-models-shared";
import { isTokenSavingPresetActive } from "./token-saving-preset-card";

const computersFixture: TeamHubLocalComputerPage = {
  items: [
    {
      active_operations: 0,
      computer_id: "comp_studio",
      display_name: "Mac Studio",
      runtimes: [
        {
          models: [
            {
              id: "gemini-4-neon",
              is_default: true,
              label: "Gemini 4 Neon",
            },
          ],
          status: "ready",
          type: "antigravity",
        },
        {
          models: [
            {
              id: "gpt-5.4",
              is_default: true,
              label: "GPT-5.4",
            },
            {
              id: "gpt-5.4-mini",
              label: "GPT-5.4 Mini",
            },
          ],
          status: "ready",
          type: "codex",
        },
      ],
      status: "online",
      upgrade_required: false,
      workspace_grants: [],
    },
  ],
};

function routesFixture(): TeamHubSystemModelRouteList {
  return {
    another_me: {
      agent_actor_id: "actor_another_me",
      computer_id: "comp_studio",
      computer_name: "Mac Studio",
      local_runtime_type: "antigravity",
      runtime_model: "gemini-4-neon",
    },
    items: [
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "wiki",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "wiki_lint",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "memory",
      },
      {
        configured: {
          computer_id: "comp_removed",
          local_runtime_type: "codex",
          runtime_model: "gpt-5.4",
        },
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          fallback_reason: "computer_removed",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me_fallback",
        },
        mode: "custom",
        workload_kind: "profile_insight",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "voice",
      },
      {
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "another_me",
        },
        mode: "follow_another_me",
        workload_kind: "approval",
      },
    ],
  };
}

function privacyRouterOverviewFixture(referenceModelId = "claude-sonnet-4-6") {
  const monthSaved = referenceModelId === "gpt-5.4" ? 19.25 : 14.8;
  return {
    computer_id: "comp_studio",
    glossary: [],
    pending_decisions: [],
    policy: {
      block_categories: [],
      local_classifier_enabled: false,
      max_high_risk_before_block: 1,
      mode: "standard",
    },
    pricing_models: [
      {
        displayName: "Claude Sonnet 4.6",
        inputUsdPerMillion: 3,
        modelId: "claude-sonnet-4-6",
        outputUsdPerMillion: 15,
      },
      {
        displayName: "GPT-5.4",
        inputUsdPerMillion: 5,
        modelId: "gpt-5.4",
        outputUsdPerMillion: 20,
      },
    ],
    savings: {
      local_offload_ratio_pct: 78,
      monthKey: "2026-12",
      month_cloud_spent_usd: 4.15,
      month_saved_usd: monthSaved,
      per_task: [
        {
          cloudCalls: 2,
          cloudInputTokens: 12_000,
          cloudOutputTokens: 2_000,
          cloudSpentUsd: 1.15,
          escalatedCalls: 0,
          localCalls: 42,
          localInputTokens: 680_000,
          localOutputTokens: 95_000,
          savedUsd: 9.4,
          taskKind: "background_memory",
        },
        {
          cloudCalls: 1,
          cloudInputTokens: 8_000,
          cloudOutputTokens: 1_500,
          cloudSpentUsd: 0.75,
          escalatedCalls: 0,
          localCalls: 18,
          localInputTokens: 320_000,
          localOutputTokens: 45_000,
          savedUsd: 5.4,
          taskKind: "wiki_refresh",
        },
      ],
      referenceModelId,
      total_cloud_calls: 12,
      total_escalated_calls: 1,
      total_local_calls: 60,
      total_saved_tokens: 1_140_000,
      updated_at: "2026-12-12T10:00:00Z",
    },
    session_audit: {
      allowed_count: 10,
      blocked_count: 0,
      entity_counts: {},
      last_activity: "2026-12-12T10:00:00Z",
      pseudonymized_count: 2,
      session_id: "sess_1",
      total_masked: 2,
      total_rehydrated: 2,
      total_requests: 12,
    },
  };
}

function allTenRoutesFixture(): TeamHubSystemModelRouteList {
  const anotherMe = {
    agent_actor_id: "actor_another_me",
    computer_id: "comp_studio",
    computer_name: "Mac Studio",
    local_runtime_type: "antigravity" as const,
    runtime_model: "gemini-4-neon",
  };
  const allKinds: readonly TeamHubSystemWorkloadKind[] = [
    "wiki",
    "wiki_lint",
    "memory",
    "agent_memory",
    "profile_insight",
    "voice",
    "approval",
    "look_around",
    "triage",
    "routine_default",
  ];
  return {
    another_me: anotherMe,
    items: allKinds.map((workload_kind) => ({
      effective: {
        computer_id: anotherMe.computer_id,
        computer_name: anotherMe.computer_name,
        local_runtime_type: anotherMe.local_runtime_type,
        runtime_model: anotherMe.runtime_model,
        source: "another_me" as const,
      },
      mode: "follow_another_me" as const,
      workload_kind,
    })),
  };
}

function renderSystemModelsPage(
  onPut?: (
    workloadKind: string,
    body: TeamHubUpdateSystemModelRouteRequest,
  ) => unknown,
  options?: {
    readonly computers?: TeamHubLocalComputerPage;
    readonly onPreset?: (
      body: TeamHubApplySystemModelRoutePresetRequest,
    ) => unknown;
    readonly onReferenceModel?: (modelId: string) => unknown;
    readonly routes?: TeamHubSystemModelRouteList;
    readonly simple?: boolean;
  },
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers",
    () => options?.computers ?? computersFixture,
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/system-model-routes",
    () => options?.routes ?? routesFixture(),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
    () => privacyRouterOverviewFixture(),
  );
  if (options?.onReferenceModel) {
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/savings/reference-model",
      ({ body }) => {
        const modelId = (body as { model_id: string }).model_id;
        return options.onReferenceModel!(modelId);
      },
    );
  }
  if (onPut) {
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/system-model-routes/{workloadKind}",
      ({ body, params }) =>
        onPut(
          params.workloadKind ?? "",
          body as TeamHubUpdateSystemModelRouteRequest,
        ),
    );
  }
  if (options?.onPreset) {
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/system-model-routes/preset",
      ({ body }) =>
        options.onPreset!(body as TeamHubApplySystemModelRoutePresetRequest),
    );
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        element: <SystemModelsPage />,
        path: "/t/:tenantId/settings/system-models",
      },
    ],
    { initialEntries: ["/t/tenant-northstar/settings/system-models"] },
  );
  const content = options?.simple ? (
    <InterfaceContext.Provider
      value={
        {
          simple: true,
        } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>
      }
    >
      <RouterProvider router={router} />
    </InterfaceContext.Provider>
  ) : (
    <RouterProvider router={router} />
  );
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {content}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...rendered, queryClient, runtime };
}

async function selectOption(label: string, optionName: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  const option = await screen.findByRole("option", { name: optionName });
  fireEvent.click(option);
}

describe("SystemModelsPage", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("only marks a token-saving preset active when every route matches its target and plan", () => {
    const target = {
      computerId: "comp_pi",
      model: "localmodels/nanbeige4.3-3b",
      runtimeType: "pi" as const,
    };
    const smartPlan = resolveTieredPresetPlan({
      isLocalModel: true,
      modelId: target.model,
      modelLabel: "Nanbeige4.3 3B",
      strategy: "smart_tiered",
    });
    const routesForPlan = (
      plan: typeof smartPlan,
      model = target.model,
      computerId = target.computerId,
    ): TeamHubSystemModelRouteItem[] =>
      TOKEN_SAVING_BACKGROUND_WORKLOADS.map((workload_kind) => {
        const routed = plan.routedWorkloads.includes(workload_kind);
        return routed
          ? {
              configured: {
                computer_id: computerId,
                local_runtime_type: "pi",
                runtime_model: model,
              },
              effective: {
                computer_id: computerId,
                local_runtime_type: "pi",
                runtime_model: model,
                source: "custom",
              },
              mode: "custom",
              workload_kind,
            }
          : {
              mode: "follow_another_me",
              workload_kind,
            };
      });

    const unrelatedCloudRoutes = routesForPlan(
      resolveTieredPresetPlan({
        isLocalModel: false,
        modelId: "gemini-helium",
        strategy: "all_local",
      }),
      "gemini-helium",
      "comp_cloud",
    );
    expect(
      isTokenSavingPresetActive(
        unrelatedCloudRoutes,
        target,
        target.model,
        smartPlan,
      ),
    ).toBe(false);

    expect(
      isTokenSavingPresetActive(
        routesForPlan(smartPlan),
        target,
        target.model,
        smartPlan,
      ),
    ).toBe(true);

    const allLocalPlan = resolveTieredPresetPlan({
      isLocalModel: true,
      modelId: target.model,
      modelLabel: "Nanbeige4.3 3B",
      strategy: "all_local",
    });
    expect(
      isTokenSavingPresetActive(
        routesForPlan(allLocalPlan),
        target,
        target.model,
        allLocalPlan,
      ),
    ).toBe(true);
    const runtimeDefaultRoutes = routesForPlan(allLocalPlan).map((item) =>
      item.mode === "custom" && item.configured && item.effective
        ? {
            ...item,
            configured: {
              computer_id: item.configured.computer_id,
              local_runtime_type: item.configured.local_runtime_type,
              runtime_model: undefined,
            },
            effective: {
              computer_id: item.effective.computer_id,
              computer_name: item.effective.computer_name,
              local_runtime_type: item.effective.local_runtime_type,
              runtime_model: undefined,
              source: item.effective.source,
            },
          }
        : item,
    );
    expect(
      isTokenSavingPresetActive(
        runtimeDefaultRoutes,
        { ...target, model: RUNTIME_DEFAULT_SENTINEL },
        target.model,
        allLocalPlan,
      ),
    ).toBe(true);
    expect(
      isTokenSavingPresetActive(
        routesForPlan(allLocalPlan),
        { ...target, model: "other-model" },
        "other-model",
        allLocalPlan,
      ),
    ).toBe(false);
  });

  it("includes each workload name in custom route save and reset button labels", async () => {
    const routes = allTenRoutesFixture();
    const customRoutes: TeamHubSystemModelRouteList = {
      ...routes,
      items: routes.items.map((item) => ({
        ...item,
        configured: {
          computer_id: "comp_studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
        },
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: "antigravity",
          runtime_model: "gemini-4-neon",
          source: "custom",
        },
        mode: "custom",
      })),
    };
    renderSystemModelsPage(undefined, { routes: customRoutes });

    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });
    for (const card of workloadsRegion.querySelectorAll(
      "article[data-workload-kind]",
    )) {
      const workload = card.querySelector("h3")?.textContent;
      expect(workload).toBeTruthy();
      expect(
        within(card as HTMLElement).getByRole("button", {
          name: `Save route for ${workload}`,
        }),
      ).toBeVisible();
      expect(
        within(card as HTMLElement).getByRole("button", {
          name: `Restore ${workload} to Follow Another Me`,
        }),
      ).toBeVisible();
    }
  });

  it("lists all six system workloads, displays Another Me default and fallback state, and saves a custom Wiki route", async () => {
    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => ({
        configured:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
                ...(body.runtime_reasoning_effort
                  ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
                  : {}),
              }
            : undefined,
        effective:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                computer_name: "Mac Studio",
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
                ...(body.runtime_reasoning_effort
                  ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
                  : {}),
                source: "custom" as const,
              }
            : {
                computer_id: "comp_studio",
                computer_name: "Mac Studio",
                local_runtime_type: "antigravity" as const,
                runtime_model: "gemini-4-neon",
                source: "another_me" as const,
              },
        mode: body.mode,
        updated_at: "2026-12-09T12:30:00Z",
        workload_kind: workloadKind,
      }),
    );

    renderSystemModelsPage(putSpy);

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "Background models",
      }),
    ).toBeVisible();
    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });
    expect(within(workloadsRegion).getByText("Wiki compiler")).toBeVisible();
    expect(
      within(workloadsRegion).getByText("Wiki nightly lint"),
    ).toBeVisible();
    expect(within(workloadsRegion).getByText("Personal Memory")).toBeVisible();
    expect(
      within(workloadsRegion).getByText("Profile & insights"),
    ).toBeVisible();
    expect(
      within(workloadsRegion).getByText("Voice & meeting notes"),
    ).toBeVisible();
    expect(
      within(workloadsRegion).getByText("Permission review"),
    ).toBeVisible();

    // Default target summary card shows the shared Another Me route once.
    const defaultSection = screen.getByRole("region", {
      name: "Default target (Another Me)",
    });
    expect(
      within(defaultSection).getByText(
        "Mac Studio · Antigravity · gemini-4-neon",
      ),
    ).toBeVisible();

    // Inherited rows omit the redundant badge and repeated Active target line.
    const wikiCard = within(workloadsRegion)
      .getByText("Wiki compiler")
      .closest("article") as HTMLElement;
    expect(within(wikiCard).queryByText("Following Another Me")).toBeNull();
    expect(within(wikiCard).queryByText("Active target:")).toBeNull();
    expect(
      within(wikiCard).queryByText("Mac Studio · Antigravity · gemini-4-neon"),
    ).toBeNull();
    expect(wikiCard).not.toHaveClass("bg-muted/20");

    // Fallback state on Profile & insights is surfaced clearly with explicit target and accent tint.
    const profileCard = within(workloadsRegion)
      .getByText("Profile & insights")
      .closest("article") as HTMLElement;
    expect(profileCard).toHaveClass("bg-muted/20");
    expect(
      within(profileCard).getByText("Fallback to Another Me"),
    ).toBeVisible();
    expect(within(profileCard).getByText("Active target:")).toBeVisible();
    expect(
      within(profileCard).getByText("Mac Studio · Antigravity · gemini-4-neon"),
    ).toBeVisible();
    expect(
      within(profileCard).getByText(
        "Configured Computer is no longer available; running on Another Me instead.",
      ),
    ).toBeVisible();

    // Switch Wiki compiler to a custom Codex + GPT-5.4 + Medium route.
    await selectOption(
      "Routing mode for Wiki compiler",
      "Custom Runtime & model",
    );
    await selectOption("Runtime for Wiki compiler", "Codex");
    await selectOption("Model for Wiki compiler", "GPT-5.4");
    await selectOption("Thinking effort for Wiki compiler", "Medium");

    fireEvent.click(
      within(wikiCard).getByRole("button", { name: /Save route for/ }),
    );

    expect(
      await within(wikiCard).findByText("Saved route for Wiki compiler."),
    ).toBeVisible();
    expect(putSpy).toHaveBeenCalledWith("wiki", {
      computer_id: "comp_studio",
      local_runtime_type: "codex",
      mode: "custom",
      runtime_model: "gpt-5.4",
      runtime_reasoning_effort: "medium",
    });
    expect(wikiCard).toHaveClass("bg-muted/20");
    expect(within(wikiCard).getByText("Custom route")).toBeVisible();
    expect(within(wikiCard).getByText("Active target:")).toBeVisible();
    expect(
      within(wikiCard).getByText("Mac Studio · Codex · gpt-5.4"),
    ).toBeVisible();

    // Reset back to Follow Another Me: redundant badge, Active target, and accent tint disappear.
    fireEvent.click(
      within(wikiCard).getByRole("button", {
        name: /Restore .*Follow Another Me/,
      }),
    );
    await vi.waitFor(() =>
      expect(putSpy).toHaveBeenLastCalledWith("wiki", {
        mode: "follow_another_me",
      }),
    );
    await vi.waitFor(() =>
      expect(
        within(wikiCard).getByRole("combobox", {
          name: "Routing mode for Wiki compiler",
        }),
      ).toHaveValue("follow_another_me"),
    );
    expect(within(wikiCard).queryByText("Custom route")).toBeNull();
    expect(within(wikiCard).queryByText("Following Another Me")).toBeNull();
    expect(within(wikiCard).queryByText("Active target:")).toBeNull();
    expect(wikiCard).not.toHaveClass("bg-muted/20");
  });

  it("rolls back to server state without wedging when resetting a custom route to Follow Another Me fails, and allows immediate retry", async () => {
    let attempts = 0;
    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => {
        attempts += 1;
        if (attempts === 1) {
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL", message: "boom" },
            }),
            {
              headers: { "content-type": "application/json" },
              status: 500,
            },
          );
        }
        return {
          effective: {
            computer_id: "comp_studio",
            computer_name: "Mac Studio",
            local_runtime_type: "antigravity" as const,
            runtime_model: "gemini-4-neon",
            source: "another_me" as const,
          },
          mode: body.mode,
          updated_at: "2026-12-10T02:20:00Z",
          workload_kind: workloadKind,
        };
      },
    );

    renderSystemModelsPage(putSpy);

    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });
    const profileCard = within(workloadsRegion)
      .getByText("Profile & insights")
      .closest("article") as HTMLElement;
    const modeSelect = within(profileCard).getByRole("combobox", {
      name: "Routing mode for Profile & insights",
    });
    expect(modeSelect).toHaveValue("custom");

    // Attempt reset via the mode dropdown -> server fails with HTTP 500.
    await selectOption(
      "Routing mode for Profile & insights",
      "Follow Another Me",
    );

    expect(await within(profileCard).findByRole("alert")).toHaveTextContent(
      "Couldn't save route. Check the selected Computer and try again.",
    );
    // Card must roll back to confirmed server state instead of wedging.
    expect(modeSelect).toHaveValue("custom");
    expect(
      within(profileCard).getByRole("button", {
        name: /Restore .*Follow Another Me/,
      }),
    ).toBeEnabled();
    expect(
      within(profileCard).getByRole("combobox", {
        name: "Computer for Profile & insights",
      }),
    ).toBeVisible();

    // Retry immediately via the mode dropdown and confirm recovery.
    await selectOption(
      "Routing mode for Profile & insights",
      "Follow Another Me",
    );

    await vi.waitFor(() => expect(modeSelect).toHaveValue("follow_another_me"));
    expect(
      within(profileCard).queryByText("Fallback to Another Me"),
    ).toBeNull();
    expect(within(profileCard).queryByText("Following Another Me")).toBeNull();
    expect(within(profileCard).queryByText("Active target:")).toBeNull();
    expect(profileCard).not.toHaveClass("bg-muted/20");
    expect(putSpy).toHaveBeenCalledTimes(2);
  });

  it("renders associated visible field labels in a 2-column grid and uses localized punctuation in EN and zh-CN", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          ...computersFixture.items[0]!,
          display_name: "E2E Computer",
          runtimes: [
            {
              models: [],
              status: "not_installed" as const,
              type: "codex" as const,
            },
          ],
          status: "offline" as const,
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/system-model-routes", () =>
      routesFixture(),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: <SystemModelsPage />,
          path: "/t/:tenantId/settings/system-models",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/settings/system-models"] },
    );

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });
    const profileCard = within(workloadsRegion)
      .getByText("Profile & insights")
      .closest("article") as HTMLElement;
    expect(within(profileCard).getByText("Active target:")).toBeVisible();

    for (const labelText of [
      "Computer",
      "Runtime",
      "Model",
      "Thinking effort",
    ]) {
      const label = within(profileCard).getByText(labelText, {
        selector: "label",
      });
      const htmlFor = label.getAttribute("for");
      expect(htmlFor).toBeTruthy();
      expect(profileCard.querySelector(`#${CSS.escape(htmlFor!)}`)).toHaveRole(
        "combobox",
      );
    }

    const customGrid = profileCard.querySelector(".sm\\:grid-cols-2");
    expect(customGrid).not.toBeNull();
    expect(customGrid).not.toHaveClass("lg:grid-cols-4");

    expect(
      within(profileCard).getByRole("combobox", {
        name: "Computer for Profile & insights",
      }),
    ).toHaveTextContent("E2E Computer (offline)");
    expect(
      within(profileCard).getByRole("combobox", {
        name: "Runtime for Profile & insights",
      }),
    ).toHaveTextContent("Codex (not ready)");

    unmount();

    await setLanguage("zh-CN");
    try {
      const zhQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const zhRouter = createMemoryRouter(
        [
          {
            element: <SystemModelsPage />,
            path: "/t/:tenantId/settings/system-models",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/settings/system-models"] },
      );
      render(
        <QueryClientProvider client={zhQueryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={zhRouter} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const zhWorkloadsRegion = await screen.findByRole("region", {
        name: zhCN.systemModels.workloadsHeading,
      });
      const zhCard = within(zhWorkloadsRegion)
        .getByText(zhCN.systemModels.workloadProfileInsightTitle)
        .closest("article") as HTMLElement;
      expect(
        within(zhCard).getByText(zhCN.systemModels.effectiveTargetLabel),
      ).toBeVisible();
      expect(zhCN.systemModels.effectiveTargetLabel).toContain("\uff1a");
      expect(zhCN.systemModels.effectiveTargetLabel).not.toContain(":");
      expect(
        within(zhCard).getByText(zhCN.systemModels.computerFieldLabel, {
          selector: "label",
        }),
      ).toBeVisible();
      expect(
        within(zhCard).getByText(zhCN.systemModels.effortFieldLabel, {
          selector: "label",
        }),
      ).toBeVisible();

      const computerSelect = within(zhCard).getByRole("combobox", {
        name: zhCN.systemModels.computerLabel.replace(
          "{workload}",
          zhCN.systemModels.workloadProfileInsightTitle,
        ),
      });
      expect(computerSelect).toHaveTextContent(
        "E2E Computer\uff08\u79bb\u7ebf\uff09",
      );
      expect(computerSelect.textContent).not.toContain(" \uff08");
      // Offline computer renders calm SavingsLedger offline hint in zh-CN.
      expect(
        screen.getByText(zhCN.systemModels.savingsOfflineHint),
      ).toBeVisible();
    } finally {
      resetLanguageForTest();
    }
  });

  it("applies the 1-click token-saving preset, resets to follow Another Me, handles errors, and surfaces live SavingsLedger telemetry", async () => {
    const computersWithLocalPi: TeamHubLocalComputerPage = {
      items: [
        {
          ...computersFixture.items[0]!,
          runtimes: [
            {
              models: [
                {
                  id: "localmodels/qwen3-8b-omlx",
                  is_default: true,
                  label: "Qwen3 8B (oMLX)",
                },
              ],
              status: "ready",
              type: "pi",
            },
            ...computersFixture.items[0]!.runtimes,
          ],
        },
      ],
    };

    let currentRoutes = allTenRoutesFixture();
    let failNextPreset = false;
    const presetSpy = vi.fn(
      (body: TeamHubApplySystemModelRoutePresetRequest) => {
        if (failNextPreset) {
          failNextPreset = false;
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL", message: "preset failed" },
            }),
            {
              headers: { "content-type": "application/json" },
              status: 500,
            },
          );
        }
        const workloads =
          body.preset === "follow_another_me"
            ? (body.workloads ??
              currentRoutes.items.map((item) => item.workload_kind))
            : (body.workloads ?? [...TOKEN_SAVING_BACKGROUND_WORKLOADS]);
        const affectedSet = new Set(workloads);
        const nextItems: TeamHubSystemModelRouteItem[] =
          currentRoutes.items.map((item) => {
            if (!affectedSet.has(item.workload_kind)) return item;
            if (body.preset === "follow_another_me") {
              return {
                effective: {
                  computer_id: "comp_studio",
                  computer_name: "Mac Studio",
                  local_runtime_type: "antigravity",
                  runtime_model: "gemini-4-neon",
                  source: "another_me",
                },
                mode: "follow_another_me",
                updated_at: "2026-12-12T10:15:00Z",
                workload_kind: item.workload_kind,
              };
            }
            return {
              configured: {
                computer_id: body.computer_id!,
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
              },
              effective: {
                computer_id: body.computer_id!,
                computer_name: "Mac Studio",
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
                source: "custom",
              },
              mode: "custom",
              updated_at: "2026-12-12T10:10:00Z",
              workload_kind: item.workload_kind,
            };
          });
        currentRoutes = { ...currentRoutes, items: nextItems };
        return {
          preset: body.preset,
          routes: currentRoutes,
          updated_workloads: workloads,
        };
      },
    );

    const referenceModelSpy = vi.fn(
      (modelId: string) => privacyRouterOverviewFixture(modelId).savings,
    );

    setThemePreference("dark");
    renderSystemModelsPage(undefined, {
      computers: computersWithLocalPi,
      onPreset: presetSpy,
      onReferenceModel: referenceModelSpy,
      routes: currentRoutes,
    });

    const presetCard = await screen.findByRole("region", {
      name: "Token-saving preset",
    });
    expect(presetCard).toBeVisible();
    expect(document.documentElement.dataset.theme).toBe("dark");

    // All 9 background workloads are listed clearly; voice is excluded.
    const workloadsList = presetCard.querySelector(
      "[data-preset-workloads-list]",
    ) as HTMLElement;
    expect(workloadsList.querySelectorAll("li")).toHaveLength(9);
    for (const kind of TOKEN_SAVING_BACKGROUND_WORKLOADS) {
      expect(
        workloadsList.querySelector(`[data-preset-workload="${kind}"]`),
      ).not.toBeNull();
    }
    expect(
      workloadsList.querySelector('[data-preset-workload="voice"]'),
    ).toBeNull();

    // Defaults smartly to ready Pi runtime with local oMLX model.
    expect(
      within(presetCard).getByRole("combobox", {
        name: "Runtime for token-saving preset",
      }),
    ).toHaveValue("pi");
    expect(
      within(presetCard).getByRole("combobox", {
        name: "Target model for token-saving preset",
      }),
    ).toHaveValue("localmodels/qwen3-8b-omlx");

    // Reset button is disabled while everything already follows Another Me.
    const resetBtn = within(presetCard).getByTestId(
      "reset-token-saving-preset-btn",
    );
    expect(resetBtn).toBeDisabled();

    // Apply default Smart Tiered preset for 8B local model -> 6 local + 3 reset to Another Me.
    expect(
      within(presetCard).getByText("Temp 0.4 (Qwen3 / Qwen4 recommended)"),
    ).toBeVisible();
    fireEvent.click(
      within(presetCard).getByTestId("apply-token-saving-preset-btn"),
    );

    expect(
      await within(presetCard).findByText(
        /Applied smart tiered preset: 6 local \(Mac Studio · Pi · localmodels\/qwen3-8b-omlx\), 3 kept on Another Me\./u,
      ),
    ).toBeVisible();
    expect(presetSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        computer_id: "comp_studio",
        local_runtime_type: "pi",
        preset: "token_saving",
        reset_workloads: ["wiki", "wiki_lint", "look_around"],
        runtime_model: "localmodels/qwen3-8b-omlx",
        workloads: [
          "triage",
          "approval",
          "agent_memory",
          "memory",
          "profile_insight",
          "routine_default",
        ],
      }),
    );
    expect(within(presetCard).getByText("Preset active")).toBeVisible();
    expect(resetBtn).toBeEnabled();

    // Switch strategy to All Local (all 9 tasks) and apply -> all 9 routed.
    fireEvent.click(
      within(presetCard).getByTestId("preset-strategy-all-local"),
    );
    fireEvent.click(
      within(presetCard).getByTestId("apply-token-saving-preset-btn"),
    );
    expect(
      await within(presetCard).findByText(
        /Routed 9 background workloads to Mac Studio · Pi · localmodels\/qwen3-8b-omlx\./u,
      ),
    ).toBeVisible();
    expect(within(presetCard).getByText("Preset active")).toBeVisible();

    // Switch to a low-cost cloud model (Codex + GPT-5.4 Mini), simulate error first, then succeed.
    await selectOption("Runtime for token-saving preset", "Codex");
    await selectOption("Target model for token-saving preset", "GPT-5.4 Mini");
    expect(within(presetCard).queryByText("Preset active")).toBeNull();
    failNextPreset = true;
    fireEvent.click(
      within(presetCard).getByTestId("apply-token-saving-preset-btn"),
    );
    expect(await within(presetCard).findByRole("alert")).toHaveTextContent(
      "Couldn't apply the token-saving preset. Check the selected Computer and try again.",
    );

    fireEvent.click(
      within(presetCard).getByTestId("apply-token-saving-preset-btn"),
    );
    expect(
      await within(presetCard).findByText(
        /Routed 9 background workloads to Mac Studio · Codex · gpt-5\.4-mini\./u,
      ),
    ).toBeVisible();
    expect(within(presetCard).getByText("Preset active")).toBeVisible();

    // Reset back to Follow Another Me in one click (explicitly scoped to the 9 background workloads).
    fireEvent.click(resetBtn);
    expect(
      await within(presetCard).findByText(
        "Reset 9 workloads to follow Another Me.",
      ),
    ).toBeVisible();
    expect(presetSpy).toHaveBeenLastCalledWith({
      preset: "follow_another_me",
      workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
    });
    expect(resetBtn).toBeDisabled();

    // SavingsLedger impact surface renders live savings and updates on reference model switch.
    const savingsSection = screen.getByRole("region", {
      name: "Background cost savings",
    });
    expect(await within(savingsSection).findByText("$14.80")).toBeVisible();
    expect(within(savingsSection).getByText("Local 78%")).toBeVisible();
    expect(within(savingsSection).getByText("Background memory")).toBeVisible();
    expect(within(savingsSection).getByText("Wiki refresh")).toBeVisible();

    await selectOption("Select reference cloud pricing model", "GPT-5.4");
    await vi.waitFor(() =>
      expect(referenceModelSpy).toHaveBeenCalledWith("gpt-5.4"),
    );

    setThemePreference("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("renders and saves an unknown forward-enum workload_kind without crashing (#1214)", async () => {
    const unknownKind =
      "future_quantum_workload" as unknown as TeamHubSystemWorkloadKind;
    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => ({
        configured:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                local_runtime_type: body.local_runtime_type!,
              }
            : undefined,
        effective: {
          computer_id: "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: body.local_runtime_type ?? "antigravity",
          source: body.mode === "custom" ? "custom" : "another_me",
        },
        mode: body.mode,
        updated_at: "2026-12-14T10:00:00Z",
        workload_kind: workloadKind,
      }),
    );

    const baseRoutes = routesFixture();
    renderSystemModelsPage(putSpy, {
      routes: {
        ...baseRoutes,
        items: [
          ...baseRoutes.items,
          {
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "antigravity",
              runtime_model: "gemini-4-neon",
              source: "another_me",
            },
            mode: "follow_another_me",
            workload_kind: unknownKind,
          },
        ],
      },
    });

    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });
    const unknownHeading = within(workloadsRegion).getByRole("heading", {
      level: 3,
      name: "Future Quantum Workload",
    });
    expect(unknownHeading).toBeVisible();

    const unknownCard = unknownHeading.closest("article") as HTMLElement;
    await selectOption(
      "Routing mode for Future Quantum Workload",
      "Custom Runtime & model",
    );
    fireEvent.click(
      within(unknownCard).getByRole("button", { name: /Save route for/ }),
    );

    expect(
      await within(unknownCard).findByText(
        "Saved route for Future Quantum Workload.",
      ),
    ).toBeVisible();
    expect(putSpy).toHaveBeenCalledWith(
      "future_quantum_workload",
      expect.objectContaining({ mode: "custom" }),
    );
  });

  it("blocks same-frame rapid double-clicks on Reset and Save for workload routes (#1335)", async () => {
    let resolvePut!: (value: unknown) => void;
    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) =>
        new Promise((resolve) => {
          resolvePut = () =>
            resolve({
              effective: {
                computer_id: "comp_studio",
                computer_name: "Mac Studio",
                local_runtime_type: "antigravity",
                runtime_model: "gemini-4-neon",
                source: "another_me",
              },
              mode: body.mode,
              updated_at: "2026-12-14T11:00:00Z",
              workload_kind: workloadKind,
            });
        }),
    );

    const customRoutes = routesFixture();
    const wikiRoute = customRoutes.items.find(
      (item) => item.workload_kind === "wiki",
    )!;
    const routesWithCustomWiki: TeamHubSystemModelRouteList = {
      ...customRoutes,
      items: customRoutes.items.map((item) =>
        item === wikiRoute
          ? {
              ...item,
              configured: {
                computer_id: "comp_studio",
                local_runtime_type: "codex",
                runtime_model: "gpt-5.4-mini",
              },
              effective: {
                computer_id: "comp_studio",
                computer_name: "Mac Studio",
                local_runtime_type: "codex",
                runtime_model: "gpt-5.4-mini",
                source: "custom",
              },
              mode: "custom",
            }
          : item,
      ),
    };

    renderSystemModelsPage(putSpy, { routes: routesWithCustomWiki });

    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });
    const wikiCard = within(workloadsRegion)
      .getByText("Wiki compiler")
      .closest("article") as HTMLElement;

    const resetButton = within(wikiCard).getByRole("button", {
      name: /Restore .*Follow Another Me/,
    });
    fireEvent.click(resetButton);
    fireEvent.click(resetButton);
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    expect(putSpy).toHaveBeenCalledWith("wiki", {
      mode: "follow_another_me",
    });

    resolvePut(undefined);
    await waitFor(() =>
      expect(
        within(wikiCard).getByText("Saved route for Wiki compiler."),
      ).toBeVisible(),
    );
    expect(putSpy).toHaveBeenCalledTimes(1);
  });

  it("updates explicit per-model recommended temperature live, warns on <=6B All Local, saves custom temperature overrides, and adapts to Simple mode", async () => {
    const computersWithFamilies: TeamHubLocalComputerPage = {
      items: [
        {
          ...computersFixture.items[0]!,
          runtimes: [
            {
              models: [
                {
                  id: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
                  is_default: true,
                  label: "Spark-X2.6 4B (Q4_K_M)",
                },
                {
                  id: "localmodels-lib-qwen/Qwen3.5-9B-Q4_K_M",
                  label: "Qwen3.5 9B (Q4_K_M)",
                },
                {
                  id: "localmodels-lib-deepseek/DeepSeek-R1-Distill-14B",
                  label: "DeepSeek-R1 Distill 14B",
                },
                {
                  id: "localmodels-lib-custom/MyCustomLocal",
                  label: "MyCustomLocal",
                },
              ],
              status: "ready",
              type: "pi",
            },
            ...computersFixture.items[0]!.runtimes,
          ],
        },
      ],
    };

    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => ({
        configured:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
                ...(body.runtime_reasoning_effort
                  ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
                  : {}),
                ...(body.runtime_temperature !== undefined
                  ? { runtime_temperature: body.runtime_temperature }
                  : {}),
              }
            : undefined,
        effective: {
          computer_id: body.computer_id ?? "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: body.local_runtime_type ?? "antigravity",
          ...(body.runtime_model ? { runtime_model: body.runtime_model } : {}),
          ...(body.runtime_reasoning_effort
            ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
            : {}),
          ...(body.runtime_temperature !== undefined
            ? { runtime_temperature: body.runtime_temperature }
            : {}),
          source: body.mode === "custom" ? "custom" : "another_me",
        },
        mode: body.mode,
        updated_at: "2026-12-22T01:00:00Z",
        workload_kind: workloadKind,
      }),
    );

    const baseRoutes = allTenRoutesFixture();
    const routesWithSparkTriage: TeamHubSystemModelRouteList = {
      ...baseRoutes,
      items: baseRoutes.items.map((item) =>
        item.workload_kind === "triage"
          ? {
              ...item,
              configured: {
                computer_id: "comp_studio",
                local_runtime_type: "pi",
                runtime_model: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
                runtime_reasoning_effort: "none",
              },
              effective: {
                computer_id: "comp_studio",
                computer_name: "Mac Studio",
                local_runtime_type: "pi",
                runtime_model: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
                runtime_reasoning_effort: "none",
                source: "custom",
              },
              mode: "custom",
            }
          : item,
      ),
    };

    renderSystemModelsPage(putSpy, {
      computers: computersWithFamilies,
      routes: routesWithSparkTriage,
    });

    const presetCard = await screen.findByRole("region", {
      name: "Token-saving preset",
    });

    // Spark-X2.6 4B defaults to Smart Tiered (3 local, 6 Another Me) and Temp 0.2.
    expect(
      within(presetCard).getByText("Temp 0.2 (Spark-X2.6 recommended)"),
    ).toBeVisible();
    expect(
      within(presetCard).getByText(/Different local models work best/u),
    ).toBeVisible();
    expect(
      within(presetCard).getByTestId("preset-strategy-smart-tiered"),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(presetCard).queryByTestId("preset-small-model-warning"),
    ).toBeNull();

    // Selecting All Local on <=6B Spark-X2.6 surfaces the gentle compact-model warning.
    fireEvent.click(
      within(presetCard).getByTestId("preset-strategy-all-local"),
    );
    expect(
      within(presetCard).getByTestId("preset-small-model-warning"),
    ).toBeVisible();

    // Switching models updates recommended temperature live across model families.
    await selectOption(
      "Target model for token-saving preset",
      "Qwen3.5 9B (Q4_K_M)",
    );
    expect(
      within(presetCard).getByText("Temp 0.4 (Qwen3 / Qwen4 recommended)"),
    ).toBeVisible();

    await selectOption(
      "Target model for token-saving preset",
      "DeepSeek-R1 Distill 14B",
    );
    expect(
      within(presetCard).getByText("Temp 0.5 (DeepSeek-R1 recommended)"),
    ).toBeVisible();

    await selectOption("Target model for token-saving preset", "MyCustomLocal");
    expect(
      within(presetCard).getByText("Temp 0.3 (General default)"),
    ).toBeVisible();

    // Per-workload temperature editor: override temperature, save, then reset to recommended.
    const triageCard = screen
      .getByRole("region", { name: "System & background workers" })
      .querySelector('[data-workload-kind="triage"]') as HTMLElement;
    expect(
      within(triageCard).getByText("Temp 0.2 (Spark-X2.6 recommended)"),
    ).toBeVisible();
    expect(within(triageCard).getByText("Thinking: Off")).toBeVisible();

    const tempInput = within(triageCard).getByTestId(
      "workload-temperature-input",
    );
    fireEvent.change(tempInput, { target: { value: "0.45" } });
    expect(
      within(triageCard).getByTestId("workload-temperature-reset"),
    ).toBeVisible();

    fireEvent.click(
      within(triageCard).getByRole("button", { name: /Save route for/ }),
    );
    await waitFor(() =>
      expect(putSpy).toHaveBeenCalledWith(
        "triage",
        expect.objectContaining({
          mode: "custom",
          runtime_temperature: 0.45,
        }),
      ),
    );
    expect(
      await within(triageCard).findByText("Temp 0.45 (Custom)"),
    ).toBeVisible();

    fireEvent.click(
      within(triageCard).getByTestId("workload-temperature-reset"),
    );
    fireEvent.click(
      within(triageCard).getByRole("button", { name: /Save route for/ }),
    );
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(2));
    expect(putSpy.mock.calls[1]![1]).not.toHaveProperty("runtime_temperature");
  });

  it("renders plain-human labels with zero Runtime jargon in EN and zh-CN Simple mode", async () => {
    const computersWithSpark: TeamHubLocalComputerPage = {
      items: [
        {
          ...computersFixture.items[0]!,
          runtimes: [
            {
              models: [
                {
                  allowed_reasoning_effort: ["none", "low", "medium", "high"],
                  id: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
                  is_default: true,
                  label: "Spark-X2.6 4B (Q4_K_M)",
                },
              ],
              status: "ready",
              type: "pi",
            },
            ...computersFixture.items[0]!.runtimes,
          ],
        },
      ],
    };
    const baseRoutes = allTenRoutesFixture();
    const routesWithCustomTriage: TeamHubSystemModelRouteList = {
      ...baseRoutes,
      items: baseRoutes.items.map((item) =>
        item.workload_kind === "triage"
          ? {
              ...item,
              configured: {
                computer_id: "comp_studio",
                local_runtime_type: "pi",
                runtime_model: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
                runtime_reasoning_effort: "none",
              },
              effective: {
                computer_id: "comp_studio",
                computer_name: "Mac Studio",
                local_runtime_type: "pi",
                runtime_model: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
                runtime_reasoning_effort: "none",
                source: "custom",
              },
              mode: "custom",
            }
          : item,
      ),
    };

    const { container, unmount } = renderSystemModelsPage(undefined, {
      computers: computersWithSpark,
      routes: routesWithCustomTriage,
      simple: true,
    });
    expect(
      await screen.findByRole("heading", { name: "Smart local model preset" }),
    ).toBeVisible();
    expect(
      screen.getAllByText(
        /Each local model works best at a slightly different/u,
      ).length,
    ).toBeGreaterThanOrEqual(2);
    expect(container.textContent).not.toMatch(/\bruntime\b/i);
    for (const el of container.querySelectorAll("[aria-label]")) {
      expect(el.getAttribute("aria-label")).not.toMatch(/\bruntime\b/i);
    }
    unmount();

    await setLanguage("zh-CN");
    try {
      const zhRender = renderSystemModelsPage(undefined, {
        computers: computersWithSpark,
        routes: routesWithCustomTriage,
        simple: true,
      });
      expect(
        await screen.findByRole("heading", {
          name: zhCN.systemModels.presetHeadingSimple,
        }),
      ).toBeVisible();
      expect(zhRender.container.textContent).not.toMatch(/runtime/i);
      for (const el of zhRender.container.querySelectorAll("[aria-label]")) {
        expect(el.getAttribute("aria-label")).not.toMatch(/runtime/i);
      }
      zhRender.unmount();
    } finally {
      resetLanguageForTest();
    }
  });

  it("disables temperature for fixed-temp/non-Pi/Look Around routes, filters allowed efforts, aligns local tiers, and guards voice & concurrent mutations", async () => {
    const computersWithEdgeModels: TeamHubLocalComputerPage = {
      items: [
        {
          ...computersFixture.items[0]!,
          runtimes: [
            {
              models: [
                {
                  allowed_reasoning_effort: ["none", "low", "medium", "high"],
                  id: "localmodels-lib-qwen3-1-7b/Qwen3-1.7B",
                  is_default: true,
                  label: "Qwen3 1.7B",
                },
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "localmodels-byok/o3",
                  label: "OpenAI o3 (BYOK)",
                },
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "ollama/qwen3-4b",
                  label: "Ollama Qwen3 4B",
                },
                {
                  allowed_reasoning_effort: ["low", "medium"],
                  id: "localmodels-lib-custom/UnknownLocal",
                  label: "UnknownLocal",
                },
              ],
              status: "ready",
              type: "pi",
            },
            {
              models: [
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "claude-sonnet-4-6",
                  is_default: true,
                  label: "Claude Sonnet 4.6",
                },
              ],
              status: "ready",
              type: "claude",
            },
          ],
        },
      ],
    };

    const baseRoutes = allTenRoutesFixture();
    const initialRoutes: TeamHubSystemModelRouteList = {
      ...baseRoutes,
      items: baseRoutes.items.map((item) => {
        if (item.workload_kind === "voice") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "claude",
              runtime_model: "claude-sonnet-4-6",
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "claude",
              runtime_model: "claude-sonnet-4-6",
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "triage") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/o3",
              runtime_temperature: 0.27,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/o3",
              runtime_temperature: 0.27,
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "look_around") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-lib-qwen3-1-7b/Qwen3-1.7B",
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-lib-qwen3-1-7b/Qwen3-1.7B",
              source: "custom",
            },
            mode: "custom",
          };
        }
        return item;
      }),
    };

    let resolvePendingPut!: () => void;
    let holdNextPut = false;
    const putSpy = vi.fn(
      async (
        workloadKind: string,
        body: TeamHubUpdateSystemModelRouteRequest,
      ) => {
        if (holdNextPut) {
          holdNextPut = false;
          await new Promise<void>((resolve) => {
            resolvePendingPut = resolve;
          });
        }
        return {
          configured:
            body.mode === "custom"
              ? {
                  computer_id: body.computer_id!,
                  local_runtime_type: body.local_runtime_type!,
                  ...(body.runtime_model
                    ? { runtime_model: body.runtime_model }
                    : {}),
                  ...(body.runtime_reasoning_effort
                    ? {
                        runtime_reasoning_effort: body.runtime_reasoning_effort,
                      }
                    : {}),
                  ...(body.runtime_temperature !== undefined
                    ? { runtime_temperature: body.runtime_temperature }
                    : {}),
                }
              : undefined,
          effective: {
            computer_id: body.computer_id ?? "comp_studio",
            computer_name: "Mac Studio",
            local_runtime_type: body.local_runtime_type ?? "antigravity",
            ...(body.runtime_model
              ? { runtime_model: body.runtime_model }
              : {}),
            ...(body.runtime_reasoning_effort
              ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
              : {}),
            ...(body.runtime_temperature !== undefined
              ? { runtime_temperature: body.runtime_temperature }
              : {}),
            source: body.mode === "custom" ? "custom" : "another_me",
          },
          mode: body.mode,
          updated_at: "2026-12-22T02:00:00Z",
          workload_kind: workloadKind,
        };
      },
    );

    let currentRoutes = initialRoutes;
    const presetSpy = vi.fn(
      (body: TeamHubApplySystemModelRoutePresetRequest) => {
        const workloads = body.workloads ?? [
          ...TOKEN_SAVING_BACKGROUND_WORKLOADS,
        ];
        const affected = new Set(workloads);
        currentRoutes = {
          ...currentRoutes,
          items: currentRoutes.items.map((item) => {
            if (!affected.has(item.workload_kind)) return item;
            return {
              effective: {
                computer_id: "comp_studio",
                computer_name: "Mac Studio",
                local_runtime_type: "antigravity",
                runtime_model: "gemini-4-neon",
                source: "another_me",
              },
              mode: "follow_another_me",
              updated_at: "2026-12-22T02:05:00Z",
              workload_kind: item.workload_kind,
            };
          }),
        };
        return {
          preset: body.preset,
          routes: currentRoutes,
          updated_workloads: workloads,
        };
      },
    );

    renderSystemModelsPage(putSpy, {
      computers: computersWithEdgeModels,
      onPreset: presetSpy,
      routes: currentRoutes,
    });

    const presetCard = await screen.findByRole("region", {
      name: "Token-saving preset",
    });

    // P2-5: Qwen3-1.7B parses as 1.7B Compact (<=6B) with 3 local tasks (NOT 7B/6 tasks).
    expect(within(presetCard).getByText("1.7B · Compact (<=6B)")).toBeVisible();
    expect(
      within(presetCard).getByText(
        "Apply smart tiered (3 local, 6 Another Me)",
      ),
    ).toBeVisible();

    // P2-6 & P2-4: ollama/qwen3-4b is recognized as local 4B and clamps banner effort to allowed "Low" (not "Off").
    await selectOption(
      "Target model for token-saving preset",
      "Ollama Qwen3 4B",
    );
    expect(within(presetCard).getByText("4B · Compact (<=6B)")).toBeVisible();
    expect(
      within(presetCard).getByText("Temp 0.4 (Qwen3 / Qwen4 recommended)"),
    ).toBeVisible();
    expect(
      within(presetCard).getByText("Thinking · Light: Low · Synthesis: Low"),
    ).toBeVisible();

    // P2-5: Unknown-size local model gets conservative local badge + description (not >=20B).
    await selectOption("Target model for token-saving preset", "UnknownLocal");
    expect(
      within(presetCard).getByText("Local model (size unknown)"),
    ).toBeVisible();
    expect(
      within(presetCard).getByText(/Unknown local model size:/u),
    ).toBeVisible();

    // P1-3 & P2-4: Fixed-temperature o3 BYOK disables temp controls, omits temperature on save, and hides "Off" effort.
    const workloadsRegion = screen.getByRole("region", {
      name: "System & background workers",
    });
    const triageCard = workloadsRegion.querySelector(
      '[data-workload-kind="triage"]',
    ) as HTMLElement;
    expect(
      within(triageCard).getByTestId("workload-temperature-panel"),
    ).toHaveAttribute("data-temperature-supported", "false");
    expect(
      within(triageCard).getByTestId("workload-temperature-input"),
    ).toBeDisabled();
    expect(within(triageCard).queryByRole("slider")).toBeNull();
    expect(
      within(triageCard).getByText(/fixed sampling temperature/u),
    ).toBeVisible();
    const effortSelect = within(triageCard).getByRole("combobox", {
      name: "Thinking effort for Event triage",
    });
    expect(
      within(effortSelect).queryByRole("option", { name: "Off" }),
    ).toBeNull();

    // P1-3: Look Around and non-Pi Claude (voice) also disable temperature controls.
    const lookAroundCard = workloadsRegion.querySelector(
      '[data-workload-kind="look_around"]',
    ) as HTMLElement;
    expect(
      within(lookAroundCard).getByTestId("workload-temperature-panel"),
    ).toHaveAttribute("data-temperature-supported", "false");
    expect(
      within(lookAroundCard).getByTestId("workload-temperature-input"),
    ).toBeDisabled();

    const voiceCard = workloadsRegion.querySelector(
      '[data-workload-kind="voice"]',
    ) as HTMLElement;
    expect(
      within(voiceCard).getByTestId("workload-temperature-panel"),
    ).toHaveAttribute("data-temperature-supported", "false");
    expect(
      within(voiceCard).getByTestId("workload-temperature-input"),
    ).toBeDisabled();

    // P2-7: While a single background save is in flight, bulk preset buttons are disabled (mutual exclusion).
    holdNextPut = true;
    fireEvent.click(
      within(triageCard).getByRole("button", { name: /Save route for/ }),
    );
    await waitFor(() =>
      expect(
        within(presetCard).getByTestId("reset-token-saving-preset-btn"),
      ).toBeDisabled(),
    );
    expect(
      within(presetCard).getByTestId("apply-token-saving-preset-btn"),
    ).toBeDisabled();
    resolvePendingPut();
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    // Saving o3 omitted stale runtime_temperature.
    expect(putSpy.mock.calls[0]![1]).not.toHaveProperty("runtime_temperature");

    // P2-7: Preset reset clears ONLY the 9 background workloads; custom Voice stays intact and Reset disables afterward.
    const resetBtn = within(presetCard).getByTestId(
      "reset-token-saving-preset-btn",
    );
    await waitFor(() => expect(resetBtn).toBeEnabled());
    fireEvent.click(resetBtn);
    await waitFor(() =>
      expect(presetSpy).toHaveBeenCalledWith({
        preset: "follow_another_me",
        workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
      }),
    );
    await waitFor(() => expect(resetBtn).toBeDisabled());
    // Voice remains custom!
    expect(within(voiceCard).getByText("Custom route")).toBeVisible();
  });

  it("omits temperature for gpt-5-mini/nano and unknown cloud models, supports ollama colon tags, and preserves concurrent voice updates across preset merges", async () => {
    const computersWithAllowlistModels: TeamHubLocalComputerPage = {
      items: [
        {
          ...computersFixture.items[0]!,
          runtimes: [
            {
              models: [
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "ollama/qwen3:4b",
                  is_default: true,
                  label: "Ollama Qwen3:4B",
                },
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "localmodels-byok/gpt-5-mini",
                  label: "GPT-5 Mini (BYOK)",
                },
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "localmodels-byok/gpt-5-nano",
                  label: "GPT-5 Nano (BYOK)",
                },
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "localmodels-byok/unknown-cloud-v1",
                  label: "Unknown Cloud v1 (BYOK)",
                },
              ],
              status: "ready",
              type: "pi",
            },
            {
              models: [
                {
                  id: "claude-sonnet-4-6",
                  is_default: true,
                  label: "Claude Sonnet 4.6",
                },
              ],
              status: "ready",
              type: "claude",
            },
          ],
        },
      ],
    };

    const baseRoutes = allTenRoutesFixture();
    const initialRoutes: TeamHubSystemModelRouteList = {
      ...baseRoutes,
      items: baseRoutes.items.map((item) => {
        if (item.workload_kind === "triage") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/gpt-5-mini",
              runtime_temperature: 0.27,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/gpt-5-mini",
              runtime_temperature: 0.27,
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "approval") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/gpt-5-nano",
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/gpt-5-nano",
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "agent_memory") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/unknown-cloud-v1",
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/unknown-cloud-v1",
              source: "custom",
            },
            mode: "custom",
          };
        }
        return item;
      }),
    };

    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => ({
        configured:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
              }
            : undefined,
        effective: {
          computer_id: body.computer_id ?? "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: body.local_runtime_type ?? "antigravity",
          ...(body.runtime_model ? { runtime_model: body.runtime_model } : {}),
          source: body.mode === "custom" ? "custom" : "another_me",
        },
        mode: body.mode,
        updated_at: "2026-12-22T06:10:00Z",
        workload_kind: workloadKind,
      }),
    );

    let resolvePreset!: () => void;
    const presetSpy = vi.fn(
      async (body: TeamHubApplySystemModelRoutePresetRequest) => {
        await new Promise<void>((resolve) => {
          resolvePreset = resolve;
        });
        const affected = new Set(body.workloads ?? []);
        // Server snapshot returned by preset deliberately carries an older
        // follow_another_me voice row to prove client cache merge preserves
        // only affected background rows and never clobbers a newer voice PUT.
        return {
          preset: body.preset,
          routes: {
            ...initialRoutes,
            items: initialRoutes.items.map((item) => {
              if (!affected.has(item.workload_kind)) return item;
              return {
                configured: {
                  computer_id: body.computer_id!,
                  local_runtime_type: body.local_runtime_type!,
                  runtime_model: body.runtime_model,
                },
                effective: {
                  computer_id: body.computer_id!,
                  computer_name: "Mac Studio",
                  local_runtime_type: body.local_runtime_type!,
                  runtime_model: body.runtime_model,
                  source: "custom" as const,
                },
                mode: "custom" as const,
                updated_at: "2026-12-22T06:05:00Z",
                workload_kind: item.workload_kind,
              };
            }),
          },
          updated_workloads: body.workloads ?? [],
        };
      },
    );

    renderSystemModelsPage(putSpy, {
      computers: computersWithAllowlistModels,
      onPreset: presetSpy,
      routes: initialRoutes,
    });

    const presetCard = await screen.findByRole("region", {
      name: "Token-saving preset",
    });

    // P2-4: Colon-delimited Ollama tag ollama/qwen3:4b parses as 4B Compact + Qwen3 Temp 0.4.
    expect(within(presetCard).getByText("4B · Compact (<=6B)")).toBeVisible();
    expect(
      within(presetCard).getByText("Temp 0.4 (Qwen3 / Qwen4 recommended)"),
    ).toBeVisible();

    // P1-2: gpt-5-mini, gpt-5-nano, and unknown-cloud-v1 all disable temperature controls.
    const workloadsRegion = screen.getByRole("region", {
      name: "System & background workers",
    });
    for (const kind of ["triage", "approval", "agent_memory"]) {
      const card = workloadsRegion.querySelector(
        `[data-workload-kind="${kind}"]`,
      ) as HTMLElement;
      expect(
        within(card).getByTestId("workload-temperature-panel"),
      ).toHaveAttribute("data-temperature-supported", "false");
      expect(
        within(card).getByTestId("workload-temperature-input"),
      ).toBeDisabled();
      // P2-3: Unsupported cloud models (o3, Claude Opus 4.7, Sonnet 4.6, etc.)
      // hide the range slider so no misleading 0.3/0.4 thumb is rendered.
      expect(within(card).queryByRole("slider")).toBeNull();
    }

    // Saving gpt-5-mini omits stale runtime_temperature.
    const triageCard = workloadsRegion.querySelector(
      '[data-workload-kind="triage"]',
    ) as HTMLElement;
    fireEvent.click(
      within(triageCard).getByRole("button", { name: /Save route for/ }),
    );
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(1));
    expect(putSpy.mock.calls[0]![1]).not.toHaveProperty("runtime_temperature");

    // P2-6: Start a background preset request, concurrently save a custom voice route
    // while the preset is in flight, then resolve the preset returning a stale voice row.
    // The cached voice route MUST stay custom!
    fireEvent.click(
      within(presetCard).getByTestId("apply-token-saving-preset-btn"),
    );
    await waitFor(() => expect(presetSpy).toHaveBeenCalledTimes(1));

    const voiceCard = workloadsRegion.querySelector(
      '[data-workload-kind="voice"]',
    ) as HTMLElement;
    await selectOption(
      "Routing mode for Voice & meeting notes",
      "Custom Runtime & model",
    );
    fireEvent.click(
      within(voiceCard).getByRole("button", { name: /Save route for/ }),
    );
    await waitFor(() =>
      expect(putSpy).toHaveBeenCalledWith(
        "voice",
        expect.objectContaining({ mode: "custom" }),
      ),
    );
    await waitFor(() =>
      expect(within(voiceCard).getByText("Custom route")).toBeVisible(),
    );

    resolvePreset();
    await waitFor(() =>
      expect(
        within(presetCard).getByText(/Applied smart tiered preset/u),
      ).toBeVisible(),
    );
    // Voice row was NOT clobbered back to Follow Another Me by the stale preset payload!
    expect(within(voiceCard).getByText("Custom route")).toBeVisible();
  });

  it("disables temperature for hybrid Claude 4.x (even Off), gpt-4o-unknown, deepseek-v3-thinking, and labeled unknown cloud models while capping classic Claude 3.5 at 1.0", async () => {
    const computersWithStrictCloudModels: TeamHubLocalComputerPage = {
      items: [
        {
          ...computersFixture.items[0]!,
          runtimes: [
            {
              models: [
                {
                  allowed_reasoning_effort: ["none", "low", "medium", "high"],
                  id: "localmodels-byok/claude-opus-4-7",
                  is_default: true,
                  label: "Claude Opus 4.7 (BYOK)",
                },
                {
                  allowed_reasoning_effort: ["none", "low", "medium", "high"],
                  id: "localmodels-byok/claude-sonnet-4-6",
                  label: "Claude Sonnet 4.6 (BYOK)",
                },
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "localmodels-byok/unknown-cloud-v1",
                  label: "Qwen3-4B",
                },
                {
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  id: "localmodels-byok/gpt-4o-unknown",
                  label: "GPT-4o Unknown (BYOK)",
                },
                {
                  allowed_reasoning_effort: ["none", "low", "medium", "high"],
                  id: "localmodels-byok/deepseek-v3-thinking",
                  label: "DeepSeek V3 Thinking (BYOK)",
                },
                {
                  allowed_reasoning_effort: ["none", "low", "medium", "high"],
                  id: "localmodels-byok/claude-3-5-sonnet-20241022",
                  label: "Claude 3.5 Sonnet (BYOK)",
                },
              ],
              status: "ready",
              type: "pi",
            },
          ],
        },
      ],
    };

    const baseRoutes = allTenRoutesFixture();
    const routes: TeamHubSystemModelRouteList = {
      ...baseRoutes,
      items: baseRoutes.items.map((item) => {
        if (item.workload_kind === "triage") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/claude-opus-4-7",
              runtime_reasoning_effort: "none",
              runtime_temperature: 0.27,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/claude-opus-4-7",
              runtime_reasoning_effort: "none",
              runtime_temperature: 0.27,
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "approval") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/claude-sonnet-4-6",
              runtime_reasoning_effort: "low",
              runtime_temperature: 1.7,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/claude-sonnet-4-6",
              runtime_reasoning_effort: "low",
              runtime_temperature: 1.7,
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "agent_memory") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/unknown-cloud-v1",
              runtime_temperature: 0.27,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/unknown-cloud-v1",
              runtime_temperature: 0.27,
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "memory") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/gpt-4o-unknown",
              runtime_temperature: 0.4,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/gpt-4o-unknown",
              runtime_temperature: 0.4,
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "wiki") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/deepseek-v3-thinking",
              runtime_reasoning_effort: "medium",
              runtime_temperature: 0.4,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/deepseek-v3-thinking",
              runtime_reasoning_effort: "medium",
              runtime_temperature: 0.4,
              source: "custom",
            },
            mode: "custom",
          };
        }
        if (item.workload_kind === "wiki_lint") {
          return {
            ...item,
            configured: {
              computer_id: "comp_studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/claude-3-5-sonnet-20241022",
              runtime_temperature: 1.7,
            },
            effective: {
              computer_id: "comp_studio",
              computer_name: "Mac Studio",
              local_runtime_type: "pi",
              runtime_model: "localmodels-byok/claude-3-5-sonnet-20241022",
              runtime_temperature: 1.7,
              source: "custom",
            },
            mode: "custom",
          };
        }
        return item;
      }),
    };

    const putSpy = vi.fn(
      (workloadKind: string, body: TeamHubUpdateSystemModelRouteRequest) => ({
        configured:
          body.mode === "custom"
            ? {
                computer_id: body.computer_id!,
                local_runtime_type: body.local_runtime_type!,
                ...(body.runtime_model
                  ? { runtime_model: body.runtime_model }
                  : {}),
                ...(body.runtime_reasoning_effort
                  ? { runtime_reasoning_effort: body.runtime_reasoning_effort }
                  : {}),
                ...(body.runtime_temperature !== undefined
                  ? { runtime_temperature: body.runtime_temperature }
                  : {}),
              }
            : undefined,
        effective: {
          computer_id: body.computer_id ?? "comp_studio",
          computer_name: "Mac Studio",
          local_runtime_type: body.local_runtime_type ?? "antigravity",
          ...(body.runtime_model ? { runtime_model: body.runtime_model } : {}),
          source: body.mode === "custom" ? "custom" : "another_me",
        },
        mode: body.mode,
        updated_at: "2026-12-22T08:00:00Z",
        workload_kind: workloadKind,
      }),
    );

    renderSystemModelsPage(putSpy, {
      computers: computersWithStrictCloudModels,
      routes,
    });

    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });

    // Claude Opus 4.7, Claude Sonnet 4.6, unknown-cloud-v1 wearing "Qwen3-4B",
    // gpt-4o-unknown, and deepseek-v3-thinking ALL disable temperature controls.
    for (const kind of [
      "triage",
      "approval",
      "agent_memory",
      "memory",
      "wiki",
    ]) {
      const card = workloadsRegion.querySelector(
        `[data-workload-kind="${kind}"]`,
      ) as HTMLElement;
      expect(
        within(card).getByTestId("workload-temperature-panel"),
      ).toHaveAttribute("data-temperature-supported", "false");
      expect(
        within(card).getByTestId("workload-temperature-input"),
      ).toBeDisabled();
      // P2-3: Unsupported cloud models (o3, Claude Opus 4.7, Sonnet 4.6, etc.)
      // hide the range slider so no misleading 0.3/0.4 thumb is rendered.
      expect(within(card).queryByRole("slider")).toBeNull();
      fireEvent.click(
        within(card).getByRole("button", { name: /Save route for/ }),
      );
    }

    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(5));
    for (const call of putSpy.mock.calls) {
      expect(call[1]).not.toHaveProperty("runtime_temperature");
    }

    // Round 4 P1-3 & P2-3: Switching Claude Sonnet 4.6 thinking effort to Off
    // keeps temperature disabled (consistent across UI, Node, Go, and Pi BYOK).
    await selectOption("Thinking effort for Permission review", "Off");
    const approvalCard = workloadsRegion.querySelector(
      '[data-workload-kind="approval"]',
    ) as HTMLElement;
    expect(
      within(approvalCard).getByTestId("workload-temperature-panel"),
    ).toHaveAttribute("data-temperature-supported", "false");
    expect(
      within(approvalCard).getByTestId("workload-temperature-input"),
    ).toBeDisabled();

    // Classic Claude 3.5 enables temperature with protocol cap max="1", displays
    // "Temp: model default" / "Model default" (NEVER misleading "0.3 General default")
    // when stale 1.7 is stripped or no override is set, omits 1.7 on save, and
    // saves valid 0.8 + resets cleanly back to "Model default".
    const wikiLintCard = workloadsRegion.querySelector(
      '[data-workload-kind="wiki_lint"]',
    ) as HTMLElement;
    expect(
      within(wikiLintCard).getByTestId("workload-temperature-panel"),
    ).toHaveAttribute("data-temperature-supported", "true");
    expect(within(wikiLintCard).getByText("Temp: model default")).toBeVisible();
    expect(within(wikiLintCard).getByText("Model default")).toBeVisible();
    expect(within(wikiLintCard).queryByText(/General default/u)).toBeNull();
    const tempInput = within(wikiLintCard).getByTestId(
      "workload-temperature-input",
    );
    // P2-4: In cloud model-default state (no valid override), do NOT render a
    // misleading slider showing 0.3/0.4 until the user sets a custom number.
    expect(within(wikiLintCard).queryByRole("slider")).toBeNull();
    expect(tempInput).toBeEnabled();
    expect(tempInput).toHaveAttribute("max", "1");
    expect(tempInput).toHaveValue(null);
    expect(tempInput).toHaveAttribute("placeholder", "Model default");
    fireEvent.click(
      within(wikiLintCard).getByRole("button", { name: /Save route for/ }),
    );
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(6));
    expect(putSpy.mock.calls[5]![1]).not.toHaveProperty("runtime_temperature");

    fireEvent.change(tempInput, { target: { value: "0.8" } });
    expect(within(wikiLintCard).getByText("Custom")).toBeVisible();
    const customSlider = within(wikiLintCard).getByRole("slider");
    expect(customSlider).toBeEnabled();
    expect(customSlider).toHaveAttribute("max", "1");
    expect(customSlider).toHaveValue("0.8");
    expect(
      within(wikiLintCard).getByTestId("workload-temperature-reset"),
    ).toHaveTextContent("Reset to model default");
    fireEvent.click(
      within(wikiLintCard).getByRole("button", { name: /Save route for/ }),
    );
    await waitFor(() => expect(putSpy).toHaveBeenCalledTimes(7));
    expect(putSpy.mock.calls[6]![1]).toEqual(
      expect.objectContaining({ runtime_temperature: 0.8 }),
    );

    // Resetting cloud override hides the slider again and restores "Model default" & empty input.
    fireEvent.click(
      within(wikiLintCard).getByTestId("workload-temperature-reset"),
    );
    expect(within(wikiLintCard).getByText("Model default")).toBeVisible();
    expect(within(wikiLintCard).queryByRole("slider")).toBeNull();
    expect(tempInput).toHaveValue(null);
    expect(within(wikiLintCard).queryByText(/General default/u)).toBeNull();
  });

  it("excludes runtimes without model_invoke support (including dsh) from custom system model selectors", async () => {
    const putSpy = vi.fn().mockResolvedValue(undefined);
    const computersWithDsh: TeamHubLocalComputerPage = {
      items: [
        {
          ...computersFixture.items[0]!,
          runtimes: [
            {
              models: [
                { id: "gpt-5.4-mini", is_default: true, label: "GPT-5.4 Mini" },
              ],
              status: "ready",
              type: "codex",
            },
            {
              models: [
                {
                  id: "deepseek-official/deepseek-chat",
                  is_default: true,
                  label: "DeepSeek Chat",
                },
              ],
              status: "ready",
              type: "dsh",
            },
            {
              models: [
                { id: "gemini-default", is_default: true, label: "Gemini" },
              ],
              status: "ready",
              type: "gemini",
            },
          ],
        },
      ],
    };
    renderSystemModelsPage(putSpy, { computers: computersWithDsh });

    const workloadsRegion = await screen.findByRole("region", {
      name: "System & background workers",
    });
    const wikiCard = within(workloadsRegion)
      .getByText("Wiki compiler")
      .closest("article") as HTMLElement;
    await selectOption(
      "Routing mode for Wiki compiler",
      "Custom Runtime & model",
    );

    const runtimeTrigger = await within(wikiCard).findByRole("combobox", {
      name: "Runtime for Wiki compiler",
    });
    fireEvent.click(runtimeTrigger);
    const options = await screen.findAllByRole("option");
    const optionTexts = options.map((opt) => opt.textContent ?? "");
    expect(optionTexts.some((txt) => txt.includes("Codex"))).toBe(true);
    expect(optionTexts.some((txt) => txt.includes("DeepSeek Harness"))).toBe(
      false,
    );
    expect(optionTexts.some((txt) => txt.includes("Gemini"))).toBe(false);
  });
});
