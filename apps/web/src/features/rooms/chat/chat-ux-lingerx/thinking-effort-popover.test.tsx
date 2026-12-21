import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { TestRouteHandler } from "@/test/teamhub-test-server";

import { DirectAgentModelSwitch } from "../direct-agent-model-switch";

const timestamp = "2026-12-22T04:00:00Z";

function createAgent(
  overrides: Partial<TeamHubTenantAgent["runtime"]> = {},
): TeamHubTenantAgent {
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
      model: "qwen3-14b",
      placement: {
        computer_id: "computer-1",
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: "grant-1",
      },
      reasoning_effort: "medium",
      ...overrides,
    },
    skill_bindings: [],
    updated_at: timestamp,
    visibility_scope: "sponsor",
  };
}

function renderSwitcher({
  allowedEfforts = ["off", "low", "medium", "high"],
  busy = false,
  defaultEffort = "medium",
  registration = createAgent(),
  roomId = "room-1",
  updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
    ...registration,
    configuration_revision: registration.configuration_revision + 1,
    runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
  })),
}: {
  allowedEfforts?: string[];
  busy?: boolean;
  defaultEffort?: string;
  registration?: TeamHubTenantAgent;
  roomId?: string;
  updateTenantAgent?: TestRouteHandler;
} = {}) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on(
    "PATCH",
    "/v0/tenants/{tenantId}/agents/{agentId}",
    updateTenantAgent,
  );
  runtime.server.on("POST", "/v0/rooms/{roomId}/presence", () => null);
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [
      {
        computer_id: "computer-1",
        display_name: "Mac Studio",
        runtimes: [
          {
            models: [
              {
                allowed_reasoning_effort: allowedEfforts,
                ...(defaultEffort
                  ? { default_reasoning_effort: defaultEffort }
                  : {}),
                id: "qwen3-14b",
                label: "Qwen3 14B",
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

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const rendered = render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <DirectAgentModelSwitch
          busy={busy}
          client={runtime.client}
          currentActorId="actor-jenny"
          registration={registration}
          roomId={roomId}
          tenantId="tenant-northstar"
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );

  return { ...rendered, queryClient, updateTenantAgent };
}

describe("ThinkingEffortPopover", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("switches reasoning effort in one click using only model-allowed enums without opening the full dialog", async () => {
    let resolvePatch!: (value: unknown) => void;
    const agent = createAgent();
    const updateTenantAgent = vi.fn(
      ({ body }: { body: unknown }) =>
        new Promise((resolve) => {
          resolvePatch = () =>
            resolve({
              ...agent,
              configuration_revision: 5,
              runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
            });
        }),
    );

    renderSwitcher({ registration: agent, updateTenantAgent });

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    expect(trigger).toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute("data-effort", "medium");

    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    expect(
      within(popover)
        .getAllByRole("menuitemradio")
        .map((item) => item.getAttribute("data-effort-option")),
    ).toEqual(["off", "low", "medium", "high"]);

    // Default badge appears on the model's advertised default effort.
    expect(
      within(popover).getByRole("menuitemradio", { name: /Medium.*Default/i }),
    ).toHaveAttribute("aria-checked", "true");

    // Pick High -> optimistic label updates immediately while PATCH is in flight.
    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "High" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));
    expect(trigger).toHaveTextContent("High");
    expect(trigger).toHaveAttribute("data-effort", "high");

    expect(updateTenantAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          expected_configuration_revision: 4,
          runtime: {
            model: "qwen3-14b",
            placement: {
              computer_id: "computer-1",
              runtime_type: "pi",
              type: "local",
              workspace_grant_id: "grant-1",
            },
            reasoning_effort: "high",
          },
          source_room_id: "room-1",
        },
      }),
    );

    resolvePatch(undefined);
    await waitFor(() =>
      expect(trigger).not.toHaveAttribute("aria-busy", "true"),
    );
  });

  it("rolls back optimistic effort and shows an error alert when the update fails", async () => {
    const updateTenantAgent = vi.fn(() => {
      return new Response(
        JSON.stringify({
          error: { code: "conflict", message: "Configuration revision stale" },
        }),
        {
          headers: { "content-type": "application/json" },
          status: 409,
        },
      );
    });

    renderSwitcher({ updateTenantAgent });

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "Off" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Configuration revision stale");
    expect(trigger).toHaveTextContent("Medium");
    expect(trigger).toHaveAttribute("data-effort", "medium");
  });

  it("hides the quick switcher when the model has fewer than two allowed efforts", async () => {
    renderSwitcher({ allowedEfforts: ["medium"] });
    await screen.findByRole("button", { name: /Qwen3 14B/i });
    expect(screen.queryByTestId("thinking-effort-trigger")).toBeNull();
  });

  it("disables options while busy and preserves full runtime settings access", async () => {
    const updateTenantAgent = vi.fn();
    renderSwitcher({ busy: true, updateTenantAgent });

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    for (const option of within(popover).getAllByRole("menuitemradio")) {
      expect(option).toBeDisabled();
    }
    expect(within(popover).getByRole("status")).toHaveTextContent(
      /Wait for this Agent/i,
    );

    // Footer shortcut opens the full runtime settings dialog.
    fireEvent.click(screen.getByTestId("thinking-effort-open-settings"));
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
    expect(updateTenantAgent).not.toHaveBeenCalled();
  });

  it("supports keyboard navigation and zh-CN localization", async () => {
    await setLanguage("zh-CN");
    renderSwitcher();

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    expect(trigger.getAttribute("aria-label")).not.toMatch(/Thinking:/i);
    fireEvent.click(trigger);

    const popover = await screen.findByTestId("thinking-effort-popover");
    const items = within(popover).getAllByRole("menuitemradio");
    expect(items[2]).toHaveFocus();
    fireEvent.keyDown(popover, { key: "ArrowDown" });
    expect(items[3]).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("thinking-effort-popover")).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
