import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { localModelsQueryKey } from "@/features/local-models/local-models-queries";
import {
  gb,
  labView,
  localModel,
  macView,
  modelView,
} from "@/features/local-models/local-models-test-support";
import type { TestRouteHandler } from "@/test/teamhub-test-server";
import type {
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";

import { reasoningEffortShortLabel } from "../members/use-agent-model-selection";
import { DirectAgentModelSwitch } from "./direct-agent-model-switch";
import {
  clearAllModelRecoveryTurnState,
  isModelSwitchInFlight,
} from "./model-recovery-lingerx/model-recovery-turn-store";

const runtimeModels = [
  {
    allowed_reasoning_effort: ["low", "medium", "high"],
    id: "gpt-5.4",
    label: "5.4 Sol",
  },
  {
    allowed_reasoning_effort: ["low", "high"],
    id: "gpt-5.4-luna",
    label: "5.4 Luna",
  },
];

describe("Direct Agent runtime settings", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
    clearAllModelRecoveryTurnState();
  });

  it("renders a read-only summary pill without interactive buttons for another Agent sponsor (S9)", async () => {
    renderSwitch({ currentActorId: "someone-else" });
    expect(screen.queryByRole("button")).toBeNull();
    const readonlyPill = await screen.findByTestId("agent-model-readonly-pill");
    expect(readonlyPill).toHaveAttribute("role", "group");
    expect(readonlyPill).toHaveAttribute("data-readonly", "true");
    expect(
      readonlyPill.querySelector('svg[data-runtime-logo="codex"]'),
    ).not.toBeNull();
    await waitFor(() => expect(readonlyPill).toHaveTextContent("5.4 Sol"));
    expect(
      within(readonlyPill).getByTestId("model-switch-effort-text"),
    ).toHaveTextContent("Medium");
    expect(
      readonlyPill.querySelector(".agent-model-switch-trigger-chevron"),
    ).toBeNull();
  });
  it("keeps pinning and reselecting the current model local until another choice is confirmed", async () => {
    const updateTenantAgent = vi.fn(() => ({
      ...localAgent(),
      configuration_revision: 5,
    }));
    renderSwitch({
      updateTenantAgent,
      accountId: "demo-owner",
      roomId: "demo-room",
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /5\.4 Sol · Thinking/ }),
    );
    const model = await screen.findByRole("combobox", { name: "Agent model" });
    await waitFor(() => expect(model).toHaveTextContent("5.4 Sol"));
    fireEvent.click(model);
    fireEvent.click(
      await screen.findByRole("button", { name: "Pin 5.4 Luna to favorites" }),
    );
    fireEvent.click(screen.getByRole("option", { name: /5\.4 Sol/ }));
    expect(
      screen.getByRole("combobox", { name: "Agent thinking depth" }),
    ).toHaveTextContent("Medium");
    expect(updateTenantAgent).not.toHaveBeenCalled();
    fireEvent.click(model);
    fireEvent.click(
      await screen.findByRole("button", { name: "Unpin 5.4 Luna" }),
    );
    fireEvent.click(screen.getByRole("option", { name: /5\.4 Luna/ }));
    expect(updateTenantAgent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));
  });
  it("keeps one summary entry and saves only after confirming the full dialog", async () => {
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
      ...localAgent(),
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
      configuration_revision: 5,
    }));
    renderSwitch({ updateTenantAgent });
    fireEvent.click(
      await screen.findByRole("button", { name: "5.4 Sol · Thinking: Medium" }),
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent runtime" }),
      ).toHaveTextContent("Codex"),
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Agent model" }));
    fireEvent.click(await screen.findByRole("option", { name: /5\.4 Luna/u }));
    fireEvent.click(
      screen.getByRole("combobox", { name: "Agent thinking depth" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "High" }));
    expect(updateTenantAgent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    await waitFor(() =>
      expect(updateTenantAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { tenantId: "tenant-northstar", agentId: "actor-sol" },
          body: {
            expected_configuration_revision: 4,
            runtime: {
              model: "gpt-5.4-luna",
              reasoning_effort: "high",
              placement: {
                type: "local",
                computer_id: "computer-1",
                workspace_grant_id: "grant-1",
                runtime_type: "codex",
              },
            },
          },
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
  it("renders the unified Orca compound pill with official runtime icon, model, and effort trigger (S1/S2)", async () => {
    renderSwitch({});
    const trigger = await screen.findByRole("button", {
      name: "5.4 Sol · Thinking: Medium",
    });
    const capsule = await screen.findByTestId("agent-model-switch-capsule");
    const label = within(trigger).getByText("5.4 Sol");
    expect(label).toHaveClass("agent-model-switch-trigger-label");
    expect(
      trigger.querySelector('svg[data-runtime-logo="codex"]'),
    ).not.toBeNull();
    expect(trigger).toHaveTextContent("5.4 Sol");
    expect(trigger).not.toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute("title", "5.4 Sol · Thinking: Medium");
    // Chevron moves onto the right effort segment inside the unified compound capsule.
    expect(
      trigger.querySelector(".agent-model-switch-trigger-chevron"),
    ).toBeNull();
    const effortTrigger = within(capsule).getByTestId(
      "thinking-effort-trigger",
    );
    expect(effortTrigger).toHaveTextContent("Medium");
    // Hovering and focusing silently preloads without rendering inline loading text.
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("allows inspecting while busy but disables saving", async () => {
    const updateTenantAgent = vi.fn();
    renderSwitch({ updateTenantAgent, busy: true });
    fireEvent.click(
      await screen.findByRole("button", { name: "5.4 Sol · Thinking: Medium" }),
    );
    // The settings dialog is a lazy chunk on its first open.
    expect(
      await screen.findByRole("button", { name: "Save Runtime" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(updateTenantAgent).not.toHaveBeenCalled();
  });

  it("resolves Bifrost localmodels-library model names from local-models before Pi lists them", async () => {
    const base = localAgent();
    const piAgent: TeamHubTenantAgent = {
      ...base,
      runtime: {
        model: "localmodels-library/qwen3-coder-30b",
        placement: {
          computer_id: "computer-1",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Computer",
          runtimes: [{ models: [], status: "ready", type: "pi" }],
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
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => labView(),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByRole("button", {
        name: "Qwen3 Coder 30B",
      }),
    ).toBeVisible();
  });

  it("annotates dual-engine Mac local Pi models with engine labels on the trigger and in Runtime settings", async () => {
    const base = localAgent();
    const polyPiModel = "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini";
    const llamaPiModel = "localmodels-lib-inkling-2-mini/Inkling-2-Mini";
    const piAgent: TeamHubTenantAgent = {
      ...base,
      runtime: {
        model: polyPiModel,
        placement: {
          computer_id: "computer-mac",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-mac",
          display_name: "Mac Studio",
          platform: "darwin",
          runtimes: [
            {
              models: [
                {
                  id: llamaPiModel,
                  label: "Inkling 2 Mini (UD-Q4_K_M)",
                },
                {
                  id: polyPiModel,
                  label: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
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
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () =>
        macView({
          models: [
            modelView(
              localModel({
                engine: "llama.cpp",
                engine_label: "llama.cpp b12588 · Metal",
                fit: "unified",
                id: "inkling-2-mini:UD-Q4_K_M",
                memory_bytes: gb(26.2),
                name: "Inkling 2 Mini (UD-Q4_K_M)",
                pi_model: llamaPiModel,
                pool: "unified",
                quant: "UD-Q4_K_M",
                state: "idle",
              }),
            ),
            modelView(
              localModel({
                engine: "polystrata",
                engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
                fit: "unified",
                id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
                memory_bytes: gb(26.2),
                name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                pi_model: polyPiModel,
                pool: "unified",
                quant: "UD-Q4_K_XL",
                state: "loaded",
              }),
            ),
          ],
        }),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", {
      name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
    });
    expect(trigger).toBeVisible();
    const labelSpan = within(trigger).getByText("Inkling 2 Mini (UD-Q4_K_XL)");
    expect(labelSpan).toHaveClass("agent-model-switch-trigger-label");
    expect(labelSpan).not.toHaveTextContent("PolyStrata");
    const engineSpan = within(trigger).getByText("· PolyStrata");
    expect(engineSpan).toHaveClass("agent-model-switch-trigger-engine");
    expect(engineSpan).toHaveAttribute("data-engine", "polystrata");

    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "Runtime settings" });
    const modelCombo = screen.getByRole("combobox", { name: "Agent model" });
    await waitFor(() => expect(modelCombo).toHaveTextContent("PolyStrata"));
    fireEvent.click(modelCombo);

    const llamaOption = await screen.findByRole("option", {
      name: /Inkling 2 Mini \(UD-Q4_K_M\).*llama\.cpp/u,
    });
    const polyOption = screen.getByRole("option", {
      name: /Inkling 2 Mini \(UD-Q4_K_XL\).*PolyStrata/u,
    });
    expect(llamaOption).toBeVisible();
    expect(polyOption).toBeVisible();
  });

  it.each(["pi-default", "localmodels/localmodels-agent"])(
    "resolves engine suffix for %s selector via the matched Pi catalog model",
    async (selectorModel) => {
      const base = localAgent();
      const polyPiModel =
        "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini";
      const llamaPiModel = "localmodels-lib-inkling-2-mini/Inkling-2-Mini";
      const piAgent: TeamHubTenantAgent = {
        ...base,
        runtime: {
          model: selectorModel,
          placement: {
            computer_id: "computer-mac",
            runtime_type: "pi",
            type: "local",
            workspace_grant_id: "grant-1",
          },
        },
      };
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "computer-mac",
              display_name: "Mac Studio",
              platform: "darwin",
              runtimes: [
                {
                  models: [
                    {
                      id: llamaPiModel,
                      is_default: false,
                      label: "Inkling 2 Mini (UD-Q4_K_M)",
                    },
                    {
                      id: polyPiModel,
                      is_default: true,
                      label: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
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
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () =>
          macView({
            models: [
              modelView(
                localModel({
                  engine: "llama.cpp",
                  engine_label: "llama.cpp b12588 · Metal",
                  fit: "unified",
                  id: "inkling-2-mini:UD-Q4_K_M",
                  memory_bytes: gb(26.2),
                  name: "Inkling 2 Mini (UD-Q4_K_M)",
                  pi_model: llamaPiModel,
                  pool: "unified",
                  quant: "UD-Q4_K_M",
                  state: "idle",
                }),
              ),
              modelView(
                localModel({
                  engine: "polystrata",
                  engine_label: "PolyStrata 0.2.20-poly.9 · Metal",
                  fit: "unified",
                  id: "inkling-2-mini-q4-poly:UD-Q4_K_XL",
                  memory_bytes: gb(26.2),
                  name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                  pi_model: polyPiModel,
                  pool: "unified",
                  quant: "UD-Q4_K_XL",
                  state: "loaded",
                }),
              ),
            ],
          }),
      );

      render(
        <MemoryRouter>
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false } },
              })
            }
          >
            <DirectAgentModelSwitch
              client={runtime.client}
              currentActorId="actor-jenny"
              registration={piAgent}
              tenantId="tenant-northstar"
            />
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const trigger = await screen.findByRole("button", {
        name: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
      });
      expect(trigger).toBeVisible();
      expect(trigger).toHaveTextContent(
        "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
      );
    },
  );

  it("displays clean display_name on narrow trigger with full runtime tooltip for local Pi models", async () => {
    const base = localAgent();
    const piAgent: TeamHubTenantAgent = {
      ...base,
      runtime: {
        model: "localmodels-lib-inkling-2-mini-gsq-iq3s-poly/Inkling-2-Mini",
        placement: {
          computer_id: "computer-1",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
        reasoning_effort: "medium",
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Desktop GPU",
          runtimes: [
            {
              models: [
                {
                  id: "localmodels-lib-inkling-2-mini-gsq-iq3s-poly/Inkling-2-Mini",
                  label: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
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
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => ({
        ...labView(),
        models: [
          {
            model: {
              ...labView().models[0]!.model,
              context_tokens: 131_072,
              display_name: "Inkling 2 Mini",
              engine: "polystrata",
              engine_display_name: "PolyStrata",
              id: "inkling-2-mini-gsq-iq3s-poly:GSQ-RCO-IQ3_S",
              name: "Inkling 2 Mini (GSQ-RCO-IQ3_S) · PolyStrata",
              pi_model:
                "localmodels-lib-inkling-2-mini-gsq-iq3s-poly/Inkling-2-Mini",
              quant: "GSQ-RCO-IQ3_S",
              quant_fidelity: "high_fidelity_compact",
              state: "loaded",
            },
            used_by: [],
          },
        ],
      }),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", {
      name: "Inkling 2 Mini · PolyStrata · Thinking: Medium",
    });
    expect(within(trigger).getByText("Inkling 2 Mini")).toHaveClass(
      "agent-model-switch-trigger-label",
    );
    expect(trigger.querySelector('svg[data-runtime-logo="pi"]')).not.toBeNull();
    expect(
      within(trigger).getByTestId("model-switch-effort-text"),
    ).toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute(
      "title",
      "Inkling 2 Mini · High-fidelity compact · GSQ-RCO-IQ3_S · PolyStrata · 128K · Thinking: Medium",
    );
  });
  it("lets Another Me save Runtime=Pi when its saved workspace grant is stale", async () => {
    const anotherMe: TeamHubTenantAgent = {
      ...localAgent(),
      actor: {
        ...localAgent().actor,
        display_name: "Linger",
        id: "actor-another-me",
      },
      agent_type: "anotherme",
      runtime: {
        model: "gpt-5.6-terra",
        placement: {
          computer_id: "computer-1",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-stale",
        },
        reasoning_effort: "medium",
      },
    };
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
      ...anotherMe,
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
      configuration_revision: 5,
    }));
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      updateTenantAgent,
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Windows PC",
          status: "online",
          runtimes: [
            { type: "codex", status: "ready", models: runtimeModels },
            {
              type: "pi",
              status: "ready",
              models: [
                {
                  id: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
                  label: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
                  allowed_reasoning_effort: ["low", "medium"],
                  default_reasoning_effort: "medium",
                },
              ],
            },
          ],
          workspace_grants: [
            {
              grant_id: "grant-current",
              label: "Linger",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => labView(),
    );

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={anotherMe}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "GPT-5.6 Terra · Thinking: Medium",
      }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent model" }),
      ).toHaveTextContent("gpt-5.6-terra · Unavailable"),
    );
    expect(
      screen.queryByText("Runtime options are unavailable."),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("combobox", { name: "Agent runtime" }));
    fireEvent.click(await screen.findByRole("option", { name: /Pi/ }));
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent model" }),
      ).toHaveTextContent("Qwen 3.8 Flash Next NVFP4 NVFP4 Qad"),
    );

    const save = screen.getByRole("button", { name: "Save Runtime" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() =>
      expect(updateTenantAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { tenantId: "tenant-northstar", agentId: "actor-another-me" },
          body: {
            expected_configuration_revision: 4,
            runtime: {
              model: "qwen3.8-flash-next-nvfp4-nvfp4-qad",
              reasoning_effort: "medium",
              placement: {
                type: "local",
                computer_id: "computer-1",
                workspace_grant_id: "grant-current",
                runtime_type: "pi",
              },
            },
          },
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each([
    {
      expectedButtonName: "Neon · Thinking: Extra",
      expectedEffort: "Extra",
      expectedLabel: "Neon",
      expectedTitle: "Neon · Thinking: Extra",
      model: "neon",
      reasoningEffort: "xhigh" as const,
      runtimeType: "antigravity" as const,
    },
    {
      expectedButtonName: "Claude Sonnet 4.6",
      expectedLabel: "Claude Sonnet 4.6",
      model: "claude-sonnet-4-6",
      runtimeType: "claude" as const,
    },
    {
      expectedButtonName: "5.4 Sol · Thinking: Medium",
      expectedEffort: "Medium",
      expectedLabel: "5.4 Sol",
      expectedTitle: "5.4 Sol · Thinking: Medium",
      model: "gpt-5.4",
      reasoningEffort: "medium" as const,
      runtimeType: "codex" as const,
    },
    {
      expectedButtonName: "GPT-5.4",
      expectedLabel: "GPT-5.4",
      model: "localmodels-byok/gpt-5.4",
      runtimeType: "pi" as const,
    },
  ])(
    "ignores cached uninstalled Inkling 2 Mini entries for $runtimeType ($model) agents",
    async ({
      expectedButtonName,
      expectedEffort,
      expectedLabel,
      expectedTitle,
      model,
      reasoningEffort,
      runtimeType,
    }) => {
      const polyPiModel =
        "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini";
      const agent: TeamHubTenantAgent = {
        ...localAgent(),
        runtime: {
          model,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          placement: {
            computer_id: "computer-mac",
            runtime_type: runtimeType,
            type: "local",
            workspace_grant_id: "grant-1",
          },
        },
      };
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "computer-mac",
              display_name: "MacBook Pro",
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
                  models: [
                    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
                  ],
                  status: "ready",
                  type: "claude",
                },
                {
                  models: runtimeModels,
                  status: "ready",
                  type: "codex",
                },
                {
                  models: [
                    {
                      id: polyPiModel,
                      label: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
                    },
                    { id: "localmodels-byok/gpt-5.4", label: "GPT-5.4" },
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
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      queryClient.setQueryData(
        localModelsQueryKey("tenant-northstar", "computer-mac"),
        macView({
          models: [
            modelView(
              localModel({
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
              localModel({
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
        }),
      );

      render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <DirectAgentModelSwitch
              client={runtime.client}
              currentActorId="actor-jenny"
              registration={agent}
              tenantId="tenant-northstar"
            />
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const trigger = await screen.findByRole("button", {
        name: expectedButtonName,
      });
      if (expectedTitle) {
        expect(trigger).toHaveAttribute("title", expectedTitle);
      } else {
        expect(trigger).not.toHaveAttribute("title");
      }
      expect(within(trigger).getByText(expectedLabel)).toHaveClass(
        "agent-model-switch-trigger-label",
      );
      expect(trigger).not.toHaveTextContent("Inkling 2 Mini");
      expect(
        trigger.querySelector(".agent-model-switch-trigger-engine"),
      ).toBeNull();
      if (expectedEffort) {
        expect(trigger).not.toHaveTextContent(expectedEffort);
      }
    },
  );

  it("still resolves real local-library Pi models when uninstalled entries precede them in cache", async () => {
    const polyPiModel = "localmodels-lib-inkling-2-mini-q4-poly/Inkling-2-Mini";
    const piAgent: TeamHubTenantAgent = {
      ...localAgent(),
      runtime: {
        model: polyPiModel,
        placement: {
          computer_id: "computer-mac",
          runtime_type: "pi",
          type: "local",
          workspace_grant_id: "grant-1",
        },
        reasoning_effort: "medium",
      },
    };
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-mac",
          display_name: "MacBook Pro",
          platform: "darwin",
          runtimes: [
            {
              models: [
                {
                  id: polyPiModel,
                  label: "Inkling 2 Mini (UD-Q4_K_XL) · PolyStrata",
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
    }));
    const localModelsPayload = macView({
      models: [
        modelView(
          localModel({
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
          localModel({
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
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => localModelsPayload,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      localModelsQueryKey("tenant-northstar", "computer-mac"),
      localModelsPayload,
    );

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={piAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", {
      name: "Inkling 2 Mini · PolyStrata · Thinking: Medium",
    });
    expect(trigger).toHaveTextContent("Inkling 2 Mini · PolyStrata");
    expect(
      within(trigger).getByTestId("model-switch-effort-text"),
    ).toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute(
      "title",
      "Inkling 2 Mini · High-fidelity compact · UD-Q4_K_XL · PolyStrata · 128K · Thinking: Medium",
    );
  });

  it("localizes the trigger accessible name and tooltip in zh-CN", async () => {
    await setLanguage("zh-CN");
    const { unmount } = renderSwitch({});
    const expectedSummary = `5.4 Sol · ${zhCN.agentRuntime.thinkingTooltip.replace(
      "{effort}",
      zhCN.composer.effortMedium,
    )}`;
    const trigger = await screen.findByRole("button", {
      name: expectedSummary,
    });
    expect(trigger).toHaveAttribute("title", expectedSummary);
    expect(screen.queryByRole("button", { name: /Thinking:/i })).toBeNull();
    unmount();

    const withoutEffort: TeamHubTenantAgent = {
      ...localAgent(),
      runtime: {
        ...localAgent().runtime,
        reasoning_effort: undefined,
      },
    };
    renderSwitch({ registration: withoutEffort });
    const plainTrigger = await screen.findByRole("button", {
      name: "5.4 Sol",
    });
    expect(plainTrigger).not.toHaveAttribute("title");
  });

  it("keeps non-Pi and BYOK Agents on their real labels when local-models cache holds uninstalled absent models", async () => {
    const cachedModels = macView({
      models: [
        modelView(
          localModel({
            display_name: "Ornith 1.5 9B",
            id: "ornith-1.5-9b:Q4_K_M",
            name: "Ornith 1.5 9B (Q4_K_M)",
            state: "absent",
          }),
        ),
      ],
    });
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Computer",
          status: "online",
          runtimes: [
            {
              type: "codex",
              status: "ready",
              models: [
                {
                  allowed_reasoning_effort: ["medium", "xhigh"],
                  id: "gpt-5.4",
                  label: "5.4 Sol",
                },
              ],
            },
            {
              type: "pi",
              status: "ready",
              models: [
                {
                  allowed_reasoning_effort: ["medium"],
                  id: "localmodels-byok/qwen4-35b",
                  label: "Qwen4 35B",
                },
              ],
            },
          ],
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      localModelsQueryKey("tenant-northstar", "computer-1"),
      cachedModels,
    );

    const nonPiAgent: TeamHubTenantAgent = {
      ...localAgent(),
      runtime: {
        ...localAgent().runtime,
        reasoning_effort: "xhigh",
      },
    };
    const { rerender } = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={nonPiAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const nonPiTrigger = await screen.findByRole("button", {
      name: "5.4 Sol · Thinking: Extra",
    });
    expect(nonPiTrigger).toHaveTextContent("5.4 Sol");
    expect(nonPiTrigger).not.toHaveTextContent("Extra");
    expect(nonPiTrigger).not.toHaveTextContent("Ornith 1.5 9B");
    expect(nonPiTrigger).toHaveAttribute("title", "5.4 Sol · Thinking: Extra");

    // Opening the runtime dialog for a non-Pi Agent with an empty model must
    // also ignore absent local-models cache rows.
    const emptyNonPiAgent: TeamHubTenantAgent = {
      ...nonPiAgent,
      runtime: {
        ...nonPiAgent.runtime,
        model: "",
      },
    };
    rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={emptyNonPiAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    expect(screen.queryByText(/Ornith 1\.5 9B/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // A BYOK Pi Agent must also ignore cached absent local-library entries.
    const byokPiAgent: TeamHubTenantAgent = {
      ...localAgent(),
      runtime: {
        model: "localmodels-byok/qwen4-35b",
        placement: {
          type: "local",
          computer_id: "computer-1",
          workspace_grant_id: "grant-1",
          runtime_type: "pi",
        },
        reasoning_effort: "medium",
      },
    };
    rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={byokPiAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const byokTrigger = await screen.findByRole("button", {
      name: "Qwen4 35B · Thinking: Medium",
    });
    expect(byokTrigger).toHaveTextContent("Qwen4 35B");
    expect(
      within(byokTrigger).getByTestId("model-switch-effort-text"),
    ).toHaveTextContent("Medium");
    expect(byokTrigger).not.toHaveTextContent("Ornith 1.5 9B");
    expect(byokTrigger).toHaveAttribute(
      "title",
      "Qwen4 35B · Thinking: Medium",
    );
    // Repeated hover/focus on a BYOK Pi Agent must not spam local-models fetches.
    const localModelsFetch = vi.fn(() => macView());
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      localModelsFetch,
    );
    fireEvent.pointerEnter(byokTrigger);
    fireEvent.focus(byokTrigger);
    expect(localModelsFetch).not.toHaveBeenCalled();
  });

  it("survives null created_by, null runtime, and omitted Pi runtime.model on hover/focus (#631)", () => {
    const nullCreatedBy = {
      ...localAgent(),
      created_by: null,
    } as unknown as TeamHubTenantAgent;
    const { container, unmount } = renderSwitch({
      registration: nullCreatedBy,
    });
    expect(container).toBeEmptyDOMElement();
    unmount();

    const nullRuntime = {
      ...localAgent(),
      runtime: null,
    } as unknown as TeamHubTenantAgent;
    const nullRuntimeRender = renderSwitch({ registration: nullRuntime });
    const nullRuntimeBtn = screen.getByRole("button");
    expect(() => {
      fireEvent.pointerEnter(nullRuntimeBtn);
      fireEvent.focus(nullRuntimeBtn);
    }).not.toThrow();
    nullRuntimeRender.unmount();

    const piMissingModel = {
      ...localAgent(),
      runtime: {
        model: undefined,
        placement: {
          type: "local",
          computer_id: "computer-1",
          workspace_grant_id: "grant-1",
          runtime_type: "pi",
        },
      },
    } as unknown as TeamHubTenantAgent;
    renderSwitch({ registration: piMissingModel });
    const piBtn = screen.getByRole("button");
    expect(() => {
      fireEvent.pointerEnter(piBtn);
      fireEvent.focus(piBtn);
    }).not.toThrow();
  });

  it("blocks same-tick double clicks on Save Runtime to avoid stale-revision 409 (#1445)", async () => {
    let resolvePatch!: (value: unknown) => void;
    const updateTenantAgent = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    );
    const agent = localAgent();
    renderSwitch({ registration: agent, updateTenantAgent });

    fireEvent.click(
      await screen.findByRole("button", {
        name: "5.4 Sol · Thinking: Medium",
      }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    const saveBtn = await screen.findByRole("button", {
      name: "Save Runtime",
    });
    await waitFor(() => expect(saveBtn).toBeEnabled());

    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));
    resolvePatch({ ...agent, configuration_revision: 5 });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("includes source_room_id in the update request when switched from a chat Room", async () => {
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
      ...localAgent(),
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
      configuration_revision: 5,
    }));
    renderSwitch({ roomId: "room-chat-42", updateTenantAgent });
    fireEvent.click(
      await screen.findByRole("button", { name: "5.4 Sol · Thinking: Medium" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("combobox", { name: "Agent model" }));
    fireEvent.click(await screen.findByRole("option", { name: /5\.4 Luna/u }));
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    await waitFor(() =>
      expect(updateTenantAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            source_room_id: "room-chat-42",
          }),
        }),
      ),
    );
  });

  it("blocks Quick Thinking-Depth PATCH across unmount/remount while a full runtime save holds the scope lock (P1-5)", async () => {
    let resolveFullSave!: (value: unknown) => void;
    const updateTenantAgent = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFullSave = resolve;
        }),
    );
    const scopeKey = "scope-p1-5-dialog-vs-quick-effort";
    const first = renderSwitch({
      modelSwitchLockScopeKey: scopeKey,
      roomId: "room-chat-42",
      updateTenantAgent,
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "5.4 Sol · Thinking: Medium" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("combobox", { name: "Agent model" }));
    fireEvent.click(await screen.findByRole("option", { name: /5\.4 Luna/u }));
    fireEvent.click(screen.getByRole("button", { name: "Save Runtime" }));
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));
    expect(isModelSwitchInFlight(scopeKey)).toBe(true);

    // Unmount and remount same scope while full save is still in flight.
    first.unmount();
    renderSwitch({
      modelSwitchLockScopeKey: scopeKey,
      roomId: "room-chat-42",
      updateTenantAgent,
    });

    const effortTrigger = await screen.findByTestId("thinking-effort-trigger");
    expect(effortTrigger).toHaveAttribute("aria-busy", "true");
    fireEvent.click(effortTrigger);
    const highOption = await screen.findByRole("menuitemradio", {
      name: /High/u,
    });
    expect(highOption).toBeDisabled();
    fireEvent.click(highOption);
    expect(updateTenantAgent).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFullSave({
        ...localAgent(),
        configuration_revision: 5,
      });
    });
    await waitFor(() => expect(isModelSwitchInFlight(scopeKey)).toBe(false));
  });

  it("retains saved effort visibly when the computer is offline (S3) and omits effort on non-reasoning models (S4)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "computer-1",
          display_name: "Offline Mac",
          status: "offline",
          runtimes: [
            {
              type: "antigravity",
              status: "unavailable",
              models: [],
            },
          ],
          workspace_grants: [
            {
              grant_id: "grant-1",
              label: "Workspace",
              mode: "workspace-write",
            },
          ],
        },
      ],
    }));

    const offlineAgent: TeamHubTenantAgent = {
      ...localAgent(),
      runtime: {
        model: "gemini-neon",
        placement: {
          type: "local",
          computer_id: "computer-1",
          workspace_grant_id: "grant-1",
          runtime_type: "antigravity",
        },
        reasoning_effort: "xhigh",
      },
    };

    const { rerender } = render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={offlineAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const offlineTrigger = await screen.findByRole("button", {
      name: /Thinking: Extra/i,
    });
    expect(
      offlineTrigger.querySelector('svg[data-runtime-logo="antigravity"]'),
    ).not.toBeNull();
    expect(
      within(offlineTrigger).getByTestId("model-switch-effort-text"),
    ).toHaveTextContent("XHigh");
    expect(screen.queryByTestId("thinking-effort-trigger")).toBeNull();
    expect(
      offlineTrigger.querySelector(".agent-model-switch-trigger-chevron"),
    ).not.toBeNull();

    // S4: non-reasoning model without saved reasoning_effort never fabricates fake effort.
    const nonReasoningAgent: TeamHubTenantAgent = {
      ...offlineAgent,
      runtime: {
        ...offlineAgent.runtime,
        model: "claude-haiku-4-5",
        placement: {
          type: "local",
          computer_id: "computer-1",
          workspace_grant_id: "grant-1",
          runtime_type: "claude",
        },
        reasoning_effort: undefined,
      },
    };
    rerender(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={nonReasoningAgent}
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const plainTrigger = await screen.findByRole("button");
    expect(
      plainTrigger.querySelector('svg[data-runtime-logo="claude"]'),
    ).not.toBeNull();
    expect(screen.queryByTestId("model-switch-effort-text")).toBeNull();
    expect(screen.queryByTestId("thinking-effort-trigger")).toBeNull();
  });

  it("formats custom and non-BMP Emoji effort tokens safely without splitting UTF-16 surrogates", () => {
    expect(reasoningEffortShortLabel("xhigh")).toBe("XHigh");
    expect(reasoningEffortShortLabel("default")).toBe("Default");
    expect(reasoningEffortShortLabel("deep_think-v2")).toBe("Deep Think V2");

    const emojiToken = "🔥".repeat(25);
    const truncated = reasoningEffortShortLabel(emojiToken);
    expect(Array.from(truncated)).toHaveLength(21); // 20 code points + ellipsis
    expect(truncated.endsWith("…")).toBe(true);
    // Ensure zero unpaired UTF-16 surrogates.
    expect(/[\uD800-\uDFFF]/u.test(truncated)).toBe(false);
  });
});

function renderSwitch({
  accountId,
  busy = false,
  currentActorId = "actor-jenny",
  modelSwitchLockScopeKey,
  registration = localAgent(),
  roomId,
  updateTenantAgent = vi.fn(),
}: {
  accountId?: string;
  busy?: boolean;
  currentActorId?: string;
  modelSwitchLockScopeKey?: string;
  registration?: TeamHubTenantAgent;
  roomId?: string;
  updateTenantAgent?: TestRouteHandler;
}) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/agents/{agentId}",
    updateTenantAgent,
  );
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [
      {
        computer_id: "computer-1",
        display_name: "Computer",
        status: "online",
        runtimes: [{ type: "codex", status: "ready", models: runtimeModels }],
        workspace_grants: [
          {
            grant_id: "grant-1",
            label: "Workspace",
            mode: "workspace-write",
          },
        ],
      },
    ],
  }));
  return render(
    <MemoryRouter>
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <DirectAgentModelSwitch
          accountId={accountId}
          busy={busy}
          client={runtime.client}
          currentActorId={currentActorId}
          modelSwitchLockScopeKey={modelSwitchLockScopeKey}
          registration={registration}
          roomId={roomId}
          tenantId="tenant-northstar"
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function localAgent(): TeamHubTenantAgent {
  const timestamp = "2026-09-22T08:00:00Z";
  return {
    actor: {
      created_at: timestamp,
      display_name: "Sol",
      handle: "@sol",
      id: "actor-sol",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    agent_management_id: "agent-sol",
    agent_type: "general",
    configuration_revision: 4,
    created_at: timestamp,
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    description: "",
    instructions: "",
    runtime: {
      model: "gpt-5.4",
      placement: {
        type: "local",
        computer_id: "computer-1",
        workspace_grant_id: "grant-1",
        runtime_type: "codex",
      },
      reasoning_effort: "medium",
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "sponsor",
  };
}
