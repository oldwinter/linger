import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalComputer } from "@/features/rooms/members/agent-move-target";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { systemModelRoutesQueryOptions } from "./system-model-routes-queries";
import { SystemModelsPage } from "./system-models-page";
import { TokenSavingPresetCard } from "./token-saving-preset-card";

const TENANT_ID = "tenant-qa";
const COMP_ID = "comp-mac-qa";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

class TestErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly error: Error | null }
> {
  override state: { readonly error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      return (
        <div data-test-error-boundary="">
          {this.state.error.name}: {this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Chaos QA #3589 P1-1 & P1-2: SystemModelsPage routing and TokenSavingPresetCard resilience", () => {
  it("P1-1: normalizes object-typed system-model-routes at query boundary and renders SystemModelsPage without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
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
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
        () => ({
          airlock_active: false,
          computer_id: COMP_ID,
          online: true,
          supported: false,
        }),
      )
      .on("GET", "/v0/tenants/{tenantId}/system-model-routes", () => ({
        another_me: {
          agent_actor_id: { bad: 1 },
          computer_id: COMP_ID,
          computer_name: { bad: 1 },
          local_runtime_type: "codex",
          runtime_model: { bad: 1 },
        },
        items: [
          null,
          "bad-entry",
          {
            configured: {
              computer_id: COMP_ID,
              local_runtime_type: "pi",
              model_id: { bad: 1 },
              provider_id: { bad: 1 },
              runtime_model: { bad: 1 },
              runtime_reasoning_effort: { bad: 1 },
              runtime_temperature: "not-a-number",
            },
            effective: {
              computer_id: COMP_ID,
              computer_name: { bad: 1 },
              local_runtime_type: { bad: 1 },
              model_id: { bad: 1 },
              provider_id: { bad: 1 },
              route: { bad: 1 },
              runtime_model: { bad: 1 },
              source: "custom",
            },
            mode: "custom",
            workload_kind: "wiki",
          },
        ],
      }));

    const queryClient = createQueryClient();
    const fetched = await queryClient.fetchQuery(
      systemModelRoutesQueryOptions(runtime.client, TENANT_ID),
    );
    expect(fetched.items).toHaveLength(1);
    expect(fetched.items[0]?.effective?.runtime_model).toBeUndefined();
    expect(fetched.items[0]?.effective?.computer_name).toBeUndefined();
    expect(fetched.items[0]?.configured?.runtime_model).toBeUndefined();
    expect(fetched.another_me?.runtime_model).toBeUndefined();

    const { container } = render(
      <MemoryRouter
        initialEntries={[`/t/${TENANT_ID}/settings/models?tab=routing`]}
      >
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <Routes>
                <Route
                  element={<SystemModelsPage />}
                  path="/t/:tenantId/settings/models"
                />
              </Routes>
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        container.querySelector('[data-workload-kind="wiki"]'),
      ).not.toBeNull();
    });
    expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
    expect(container.textContent ?? "").not.toContain("[object Object]");
  });

  it("P1-2: filters null/object runtime.models in listTenantLocalComputers and guards TokenSavingPresetCard", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [
          {
            active_operations: 0,
            computer_id: COMP_ID,
            display_name: "Mac mini QA",
            runtimes: [
              null,
              {
                models: [
                  null,
                  { id: { bad: 1 }, is_default: true },
                  {
                    id: "localmodels-lib-qwen3-4b/Qwen3-4B",
                    is_default: false,
                    label: { bad: 1 },
                  },
                ],
                name: { bad: 1 },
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
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
        () => ({
          airlock_active: false,
          computer_id: COMP_ID,
          online: true,
          supported: false,
        }),
      )
      .on("GET", "/v0/tenants/{tenantId}/system-model-routes", () => ({
        items: [
          {
            mode: "follow_another_me",
            workload_kind: "wiki",
          },
        ],
      }));

    const page = await runtime.client.listTenantLocalComputers(TENANT_ID);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.runtimes).toHaveLength(1);
    expect(page.items[0]?.runtimes[0]?.models).toEqual([
      {
        id: "localmodels-lib-qwen3-4b/Qwen3-4B",
        is_default: false,
        label: "localmodels-lib-qwen3-4b/Qwen3-4B",
      },
    ]);

    // Also render TokenSavingPresetCard directly with raw unnormalized props.
    const rawComputers = [
      {
        computer_id: COMP_ID,
        display_name: "Mac mini QA",
        runtimes: [
          null,
          {
            models: [null, { id: { bad: 1 }, is_default: true }],
            status: "ready",
            type: "pi",
          },
        ],
        status: "online",
      },
    ] as unknown as LocalComputer[];

    const { container: cardContainer } = render(
      <TestErrorBoundary>
        <TokenSavingPresetCard
          computers={rawComputers}
          items={[]}
          onApplyPreset={vi.fn()}
          pending={false}
        />
      </TestErrorBoundary>,
    );
    expect(
      cardContainer.querySelector("[data-token-saving-preset-card]"),
    ).not.toBeNull();
    expect(
      cardContainer.querySelector("[data-test-error-boundary]"),
    ).toBeNull();
    expect(cardContainer.textContent ?? "").not.toContain("[object Object]");

    // And render full SystemModelsPage through the client query path.
    const queryClient = createQueryClient();
    const { container } = render(
      <MemoryRouter
        initialEntries={[`/t/${TENANT_ID}/settings/models?tab=routing`]}
      >
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <Routes>
                <Route
                  element={<SystemModelsPage />}
                  path="/t/:tenantId/settings/models"
                />
              </Routes>
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        container.querySelector("[data-token-saving-preset-card]"),
      ).not.toBeNull();
    });
    expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
    expect(container.textContent ?? "").not.toContain("[object Object]");
  });
});
