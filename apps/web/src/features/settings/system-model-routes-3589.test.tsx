import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalComputer } from "@/features/rooms/members/agent-move-target";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubSystemModelRouteItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  systemModelRoutesQueryOptions,
  systemModelRoutesQueryKey,
  useUpdateSystemModelRoute,
} from "./system-model-routes-queries";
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

const wikiTarget = {
  computer_id: COMP_ID,
  local_runtime_type: "pi",
  runtime_model: "ollama/qwen",
} as const;

function wikiRoute(temperature: number) {
  const configured = { ...wikiTarget, runtime_temperature: temperature };
  return {
    configured,
    effective: { ...configured, computer_name: "Test Mac", source: "custom" },
    mode: "custom",
    workload_kind: "wiki",
  } as const;
}

const previous = { items: [wikiRoute(0.42)] };
const saved = wikiRoute(0.65);
const update = {
  input: { ...saved.configured, mode: "custom" },
  workloadKind: "wiki",
} as const;
const routesPath = "/v0/tenants/{tenantId}/system-model-routes";
const putPath = `${routesPath}/{workloadKind}`;
const queryKey = systemModelRoutesQueryKey(TENANT_ID);
const malformed = [
  ["empty object", {}],
  ["null", null],
  ["wrong workload", { ...saved, workload_kind: "memory" }],
  ["wrong mode", { mode: "follow_another_me", workload_kind: "wiki" }],
] as const;

describe("System model route PUT confirmation (#3589)", () => {
  it.each([
    ["array", [saved]],
    ["primitive", "ok"],
    ["missing workload", { ...saved, workload_kind: undefined }],
    ["missing mode", { ...saved, mode: undefined }],
    ["invalid mode", { ...saved, mode: "preset" }],
    ["missing override", { ...saved, configured: undefined }],
    ["empty override", { ...saved, configured: {} }],
    [
      "wrong computer",
      { ...saved, configured: { ...saved.configured, computer_id: "other" } },
    ],
    [
      "wrong runtime",
      {
        ...saved,
        configured: { ...saved.configured, local_runtime_type: "codex" },
      },
    ],
    [
      "wrong model",
      { ...saved, configured: { ...saved.configured, runtime_model: "other" } },
    ],
    ["unconfirmed temperature", wikiRoute(0.42)],
    ["missing source", { ...saved, effective: wikiTarget }],
    [
      "bad source",
      { ...saved, effective: { ...saved.effective, source: "unknown" } },
    ],
    [
      "bad name",
      { ...saved, effective: { ...saved.effective, computer_name: {} } },
    ],
    [
      "bad temperature",
      {
        ...saved,
        effective: { ...saved.effective, runtime_temperature: "hot" },
      },
    ],
  ])("rejects a successful HTTP response with %s", async (_, response) => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("PUT", putPath, () => response);
    await expect(
      runtime.client.putSystemModelRoute(TENANT_ID, "wiki", update.input),
    ).rejects.toMatchObject({
      code: "INVALID_SYSTEM_MODEL_ROUTE_RESPONSE",
      status: 502,
    });
  });

  it.each([
    { mode: "follow_another_me", workload_kind: "wiki" },
    {
      mode: "follow_another_me",
      workload_kind: "wiki",
      effective: { ...wikiTarget, source: "another_me" },
    },
    { ...saved, effective: undefined },
    {
      ...saved,
      effective: {
        computer_id: "other",
        local_runtime_type: "claude",
        source: "another_me_fallback",
        fallback_reason: "computer_removed",
      },
    },
  ] as const)("accepts the TeamHub projection %#", async (response) => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("PUT", putPath, () => response);
    const input =
      response.mode === "custom" ? update.input : { mode: response.mode };
    await expect(
      runtime.client.putSystemModelRoute(TENANT_ID, "wiki", input),
    ).resolves.toEqual(response);
  });

  it.each([
    ...malformed.map(([name, response]) => ({
      name,
      response,
      failGet: false,
      reset: false,
    })),
    {
      name: "a failed recovery GET",
      response: {},
      failGet: true,
      reset: false,
    },
    { name: "an unconfirmed reset", response: {}, failGet: false, reset: true },
  ])(
    "keeps the Wiki draft after $name and retries",
    async ({ response, failGet, reset }) => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = createQueryClient();
      const get = vi
        .fn()
        .mockReturnValueOnce(previous)
        .mockReturnValue(
          failGet ? new Response(null, { status: 503 }) : previous,
        );
      const put = vi.fn().mockReturnValueOnce(response).mockReturnValue(saved);
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
          items: [
            {
              computer_id: COMP_ID,
              display_name: "Test Mac",
              runtimes: [
                {
                  models: [
                    {
                      id: wikiTarget.runtime_model,
                      label: "Qwen",
                      is_default: true,
                    },
                  ],
                  status: "ready",
                  type: "pi",
                },
              ],
              status: "online",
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
        .on("GET", routesPath, get)
        .on("PUT", putPath, ({ body }) => put(body));

      const page = render(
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
      const temperature = await page.findByRole("spinbutton", {
        name: "Sampling temperature for Wiki compiler",
      });
      const save = page.getByRole("button", {
        name: "Save route for Wiki compiler",
      });
      expect(temperature).toHaveValue(0.42);
      fireEvent.change(temperature, { target: { value: "0.65" } });
      fireEvent.click(
        reset
          ? page.getByRole("button", {
              name: "Restore Wiki compiler to Follow Another Me",
            })
          : save,
      );
      await waitFor(() =>
        expect(put).toHaveBeenCalledWith(
          reset ? { mode: "follow_another_me" } : update.input,
        ),
      );
      expect(await page.findByRole("alert")).toHaveTextContent(
        "Couldn't save route",
      );
      expect(save).toBeEnabled();
      expect(page.queryByText(/Saved route/)).toBeNull();
      expect(page.getByText(/Test Mac.*Pi.*ollama\/qwen/)).toBeVisible();
      expect(page.queryByText("Not placed yet")).toBeNull();
      expect(temperature).toHaveValue(0.65);
      expect(get).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryData(queryKey)).toEqual(previous);

      fireEvent.click(save);
      expect(
        await page.findByText("Saved route for Wiki compiler."),
      ).toBeVisible();
      expect(page.queryByRole("alert")).toBeNull();
      expect(put).toHaveBeenNthCalledWith(2, update.input);
      expect(queryClient.getQueryData(queryKey)).toEqual({ items: [saved] });
      expect(temperature).toHaveValue(0.65);
      expect(get).toHaveBeenCalledTimes(2);
    },
  );

  it.each(malformed)(
    "invalidates the intact cache on %s from a client",
    async (_, response) => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = createQueryClient();
      queryClient.setQueryData(queryKey, previous);
      vi.spyOn(runtime.client, "putSystemModelRoute")
        .mockResolvedValueOnce(
          response as unknown as TeamHubSystemModelRouteItem,
        )
        .mockResolvedValueOnce(saved);
      const { result } = renderHook(
        () => useUpdateSystemModelRoute(TENANT_ID),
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
      await expect(result.current.mutateAsync(update)).rejects.toBeInstanceOf(
        TeamHubError,
      );
      expect(queryClient.getQueryData(queryKey)).toEqual(previous);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
      await expect(result.current.mutateAsync(update)).resolves.toEqual(saved);
      expect(queryClient.getQueryData(queryKey)).toEqual({ items: [saved] });
    },
  );
});
