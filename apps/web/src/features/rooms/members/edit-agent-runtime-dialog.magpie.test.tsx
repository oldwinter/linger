import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDefaultMagpieInstallSpec } from "@/features/local-models/desktop-local-gateway";
import type { LocalGatewayView } from "@/features/local-models/local-gateway-queries";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { EditAgentRuntimeDialog } from "./edit-agent-runtime-dialog";

const tenantId = "tenant-northstar";
const computerId = "comp-magpie";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setupDialog({
  gatewayView,
  includeRouteGroups = true,
  initialModel = "extgw-magpie/anthropic/claude-sonnet-4",
  runtimeType = "pi",
}: {
  gatewayView: LocalGatewayView;
  includeRouteGroups?: boolean;
  initialModel?: string;
  runtimeType?: "pi" | "codex";
}) {
  const runtime = createTestTeamHubRuntime();
  const computer = {
    ...runtime.seed.localComputers[0]!,
    computer_id: computerId,
    display_name: "Studio Mac",
    runtimes: [
      {
        models: [
          {
            id: "extgw-magpie/coding-pool",
            label: "coding-pool",
          },
          {
            id: "extgw-magpie/anthropic/claude-sonnet-4",
            label: "Claude Sonnet 4",
          },
          {
            id: "localmodels-lib-omlx/qwen3-coder-30b",
            label: "Qwen3 Coder 30B",
          },
        ],
        status: "ready" as const,
        type: "pi" as const,
      },
      {
        models: [{ id: "codex-default", label: "Codex default" }],
        status: "ready" as const,
        type: "codex" as const,
      },
    ],
    status: "online" as const,
  };
  runtime.seed.localComputers = [computer];

  runtime.server
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway",
      () => gatewayView,
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/models",
      () => ({
        computer_id: computerId,
        models: includeRouteGroups
          ? [
              { id: "coding-pool", owned_by: "magpie", reasoning: true },
              {
                id: "anthropic/claude-sonnet-4",
                owned_by: "anthropic",
                reasoning: true,
              },
            ]
          : [
              {
                id: "anthropic/claude-sonnet-4",
                owned_by: "anthropic",
                reasoning: true,
              },
            ],
        port: 3425,
        port_source: "default",
        provider: "extgw-magpie",
        total: includeRouteGroups ? 2 : 1,
      }),
    );

  const registration = {
    ...runtime.seed.tenantAgents[0]!,
    actor: {
      ...runtime.seed.tenantAgents[0]!.actor,
      id: "actor_Alpha_01",
    },
    runtime: {
      model: initialModel,
      placement: {
        computer_id: computerId,
        runtime_type: runtimeType,
        type: "local" as const,
        workspace_grant_id: computer.workspace_grants[0]!.grant_id,
      },
    },
  };

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <EditAgentRuntimeDialog
          client={runtime.client}
          isPending={false}
          onClose={vi.fn()}
          onSave={vi.fn()}
          registration={registration}
          tenantId={tenantId}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function activeGatewayView(): LocalGatewayView {
  return {
    computer_id: computerId,
    online: true,
    status: {
      active_leases: 0,
      airlock_active: true,
      capabilities: [],
      enabled: true,
      fallback_policy: "fail_fast",
      has_pre_takeover_snapshot: true,
      install: {
        disclosures: getDefaultMagpieInstallSpec().disclosures.map((d) => ({
          ...d,
        })),
        homebrew_cask: "homebrew/cask/magpie",
        homebrew_command: ["brew", "install", "--cask", "homebrew/cask/magpie"],
        releases_url: "https://github.com/yetone/magpie-releases",
        shell_pipe_allowed: false,
        sponsor_confirmation_required: true,
      },
      model_count: 2,
      port: 3425,
      port_source: "default",
      probe: {
        attempt: 0,
        code: "ready",
        duration_ms: 10,
        observed_at: "2026-12-08T12:00:00Z",
        port: 3425,
        port_source: "default",
        ready: true,
        timeout_ms: 1500,
      },
      provider: "extgw-magpie",
      proxy_running: true,
      taken_over_runtimes: ["claude", "codex", "pi", "opencode"],
    },
    supported: true,
    viewer_is_owner: true,
  };
}

describe("EditAgentRuntimeDialog Magpie grouping and attribution ID", () => {
  it("groups Pi models into Magpie route groups, Magpie models, and Local oMLX (direct) and displays copyable attribution ID", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container } = setupDialog({
      gatewayView: activeGatewayView(),
      includeRouteGroups: true,
    });

    // Attribution row shows desensitized short Agent ID with zero real port / key leak.
    const attributionCode = await screen.findByText(
      "magpie-lingerx-actor-alpha-01",
    );
    expect(attributionCode).toBeInTheDocument();
    expect(container.textContent).not.toContain("3425");

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("magpie-lingerx-actor-alpha-01"),
    );

    // Open Model combobox and check separated groups preventing #497 collapse.
    const modelTrigger = screen.getByRole("combobox", { name: "Agent model" });
    fireEvent.click(modelTrigger);
    const listbox = await screen.findByRole("listbox");
    expect(
      within(listbox).getByText("Magpie route groups"),
    ).toBeInTheDocument();
    expect(within(listbox).getByText("Magpie models")).toBeInTheDocument();
    expect(
      within(listbox).getByText("Local oMLX (direct)"),
    ).toBeInTheDocument();
  });

  it("omits Magpie route groups honestly when metadata has no route groups and hides attribution for direct local oMLX", async () => {
    setupDialog({
      gatewayView: activeGatewayView(),
      includeRouteGroups: false,
      initialModel: "localmodels-lib-omlx/qwen3-coder-30b",
    });

    const modelTrigger = await screen.findByRole("combobox", {
      name: "Agent model",
    });
    await waitFor(() =>
      expect(modelTrigger).toHaveTextContent("Qwen3 Coder 30B"),
    );

    // Direct local oMLX Pi model bypasses Magpie, so no Magpie attribution ID row is shown.
    expect(
      screen.queryByText("magpie-lingerx-actor-alpha-01"),
    ).not.toBeInTheDocument();

    fireEvent.click(modelTrigger);
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).queryByText("Magpie route groups")).toBeNull();
    expect(within(listbox).getByText("Magpie models")).toBeInTheDocument();
    expect(
      within(listbox).getByText("Local oMLX (direct)"),
    ).toBeInTheDocument();
  });

  it("hides attribution ID for non-Magpie direct Pi models even when Pi is taken over", async () => {
    setupDialog({
      gatewayView: activeGatewayView(),
      includeRouteGroups: false,
      initialModel: "openai/gpt-5-direct",
    });

    const modelTrigger = await screen.findByRole("combobox", {
      name: "Agent model",
    });
    expect(modelTrigger).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.queryByText("magpie-lingerx-actor-alpha-01"),
      ).not.toBeInTheDocument();
    });
  });
});
