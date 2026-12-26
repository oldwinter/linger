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
import { useLayoutEffect } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import type {
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import chatUxZh from "@/i18n/locales/lingerx/chat-ux-lingerx.zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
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
  inventoryModelId = "qwen3-14b",
  inventoryModelIsDefault = false,
  inventoryModelLabel = "Qwen3 14B",
  registration = createAgent(),
  roomId = "room-1",
  runtimeType = "pi",
  updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
    ...registration,
    configuration_revision: registration.configuration_revision + 1,
    runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
  })),
  workspaceGrants = [
    {
      grant_id: "grant-1",
      label: "Workspace",
      mode: "workspace-write" as const,
    },
  ],
}: {
  allowedEfforts?: string[];
  busy?: boolean;
  defaultEffort?: string;
  inventoryModelId?: string;
  inventoryModelIsDefault?: boolean;
  inventoryModelLabel?: string;
  registration?: TeamHubTenantAgent;
  roomId?: string;
  runtimeType?: TeamHubLocalRuntimeType;
  updateTenantAgent?: TestRouteHandler;
  workspaceGrants?: ReadonlyArray<{
    readonly grant_id: string;
    readonly label: string;
    readonly mode: "workspace-write" | "read-only";
  }>;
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
                ...(inventoryModelIsDefault ? { is_default: true } : {}),
                id: inventoryModelId,
                label: inventoryModelLabel,
              },
            ],
            status: "ready",
            type: runtimeType,
          },
        ],
        status: "online",
        workspace_grants: workspaceGrants,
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

  return { ...rendered, queryClient, runtime, updateTenantAgent };
}

describe("ThinkingEffortPopover", () => {
  afterEach(() => {
    cleanup();
    clearToasts();
    resetLanguageForTest();
    vi.restoreAllMocks();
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

    await act(async () => {
      resolvePatch(undefined);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(trigger).not.toHaveAttribute("aria-busy", "true"),
    );
  });

  it("preserves logical default model IDs (e.g. codex-default) verbatim when switching effort", async () => {
    const agent = createAgent({
      model: "codex-default",
      placement: {
        computer_id: "computer-1",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-1",
      },
      reasoning_effort: "medium",
    });
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
      ...agent,
      configuration_revision: 5,
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
    }));

    renderSwitcher({
      allowedEfforts: ["low", "medium", "high"],
      inventoryModelId: "gpt-5.4",
      inventoryModelIsDefault: true,
      inventoryModelLabel: "GPT-5.4",
      registration: agent,
      runtimeType: "codex",
      updateTenantAgent,
    });

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "High" }),
    );

    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));
    expect(updateTenantAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          runtime: expect.objectContaining({
            model: "codex-default",
            reasoning_effort: "high",
          }),
        }),
      }),
    );
  });

  it("disables quick switching and never silently falls back to another workspace grant when the bound grant is invalid", async () => {
    const agent = createAgent({
      placement: {
        computer_id: "computer-1",
        runtime_type: "pi",
        type: "local",
        workspace_grant_id: "grant-expired",
      },
    });
    const updateTenantAgent = vi.fn();

    renderSwitcher({
      registration: agent,
      updateTenantAgent,
      workspaceGrants: [
        {
          grant_id: "grant-unrelated",
          label: "Unrelated Workspace",
          mode: "workspace-write",
        },
      ],
    });

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");

    for (const option of within(popover).getAllByRole("menuitemradio")) {
      expect(option).toBeDisabled();
    }
    expect(within(popover).getByRole("status")).toHaveTextContent(
      /Re-authorize in full settings/i,
    );

    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "High" }),
    );
    expect(updateTenantAgent).not.toHaveBeenCalled();

    // Full settings shortcut stays usable so the user can re-authorize.
    fireEvent.click(screen.getByTestId("thinking-effort-open-settings"));
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();
  });

  it("rolls back optimistic effort even if the full settings dialog is opened while PATCH is in flight", async () => {
    let resolvePatch!: (value: Response) => void;
    const updateTenantAgent = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    );

    renderSwitcher({ updateTenantAgent });

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "High" }),
    );
    expect(trigger).toHaveAttribute("data-effort", "high");
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));

    // User clicks the model trigger to open the full runtime dialog while PATCH is still in flight.
    fireEvent.click(screen.getByRole("button", { name: /Qwen3 14B/i }));
    expect(
      await screen.findByRole("dialog", { name: "Runtime settings" }),
    ).toBeVisible();

    // Delayed PATCH failure MUST still roll back trigger from optimistic "high" to "medium".
    await act(async () => {
      resolvePatch(
        new Response(
          JSON.stringify({
            error: { code: "conflict", message: "Revision conflict" },
          }),
          { headers: { "content-type": "application/json" }, status: 409 },
        ),
      );
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(trigger).toHaveAttribute("data-effort", "medium"),
    );
    expect(trigger).toHaveTextContent("Medium");
    expect(getToastsSnapshot().some((toast) => toast.tone === "danger")).toBe(
      true,
    );
  });

  it("rolls back on delayed failure via toast + inline alert without reopening popover or stealing search focus", async () => {
    let resolvePatch!: (value: Response) => void;
    const updateTenantAgent = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    );

    const searchInput = document.createElement("input");
    searchInput.setAttribute("aria-label", "Room search");
    document.body.appendChild(searchInput);

    try {
      renderSwitcher({ updateTenantAgent });

      const trigger = await screen.findByTestId("thinking-effort-trigger");
      fireEvent.click(trigger);
      const popover = await screen.findByTestId("thinking-effort-popover");
      fireEvent.click(
        within(popover).getByRole("menuitemradio", { name: "Off" }),
      );
      expect(trigger).toHaveAttribute("data-effort", "off");
      await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));

      // While request is in flight, user moves focus into an external search field.
      searchInput.focus();
      expect(document.activeElement).toBe(searchInput);

      await act(async () => {
        resolvePatch(
          new Response(
            JSON.stringify({
              error: {
                code: "conflict",
                message: "Configuration revision stale",
              },
            }),
            { headers: { "content-type": "application/json" }, status: 409 },
          ),
        );
        await Promise.resolve();
      });

      await waitFor(() =>
        expect(trigger).toHaveAttribute("data-effort", "medium"),
      );
      // Popover must NOT reopen and must NOT steal focus from searchInput!
      expect(screen.queryByTestId("thinking-effort-popover")).toBeNull();
      expect(document.activeElement).toBe(searchInput);
      expect(
        getToastsSnapshot().some(
          (toast) =>
            toast.tone === "danger" &&
            toast.message.includes("Configuration revision stale"),
        ),
      ).toBe(true);

      // Re-opening manually still shows the inline error alert clearly.
      fireEvent.click(trigger);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Configuration revision stale");
    } finally {
      searchInput.remove();
    }
  });

  it("flips downward in a portal with bounded scrollable maxHeight on short viewports", async () => {
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 640,
    });
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 340,
    });

    renderSwitcher();
    const trigger = await screen.findByTestId("thinking-effort-trigger");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
      new DOMRect(80, 48, 72, 28),
    );

    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    expect(popover.parentElement).toBe(document.body);
    expect(popover).toHaveAttribute("data-placement", "below");
    expect(popover.style.top).toBe("82px");
    expect(Number.parseInt(popover.style.maxHeight, 10)).toBeGreaterThanOrEqual(
      80,
    );
    expect(Number.parseInt(popover.style.maxHeight, 10)).toBeLessThanOrEqual(
      260,
    );
    expect(popover.className).toContain("overflow-y-auto");
  });

  it("clamps top >= 8px and bounded maxHeight on ultra-short 180px viewports so the first item never clips off-screen", async () => {
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 640,
    });
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 180,
    });

    const { unmount } = renderSwitcher();
    const trigger = await screen.findByTestId("thinking-effort-trigger");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
      new DOMRect(80, 76, 72, 28),
    );

    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    expect(popover).toHaveAttribute("data-placement", "below");
    expect(Number.parseInt(popover.style.top, 10)).toBeGreaterThanOrEqual(8);
    expect(Number.parseInt(popover.style.maxHeight, 10)).toBe(164);
    unmount();

    // Also verify upward placement when trigger sits near bottom of a 180px viewport.
    renderSwitcher();
    const bottomTrigger = await screen.findByTestId("thinking-effort-trigger");
    vi.spyOn(bottomTrigger, "getBoundingClientRect").mockReturnValue(
      new DOMRect(80, 112, 72, 28),
    );

    fireEvent.click(bottomTrigger);
    const abovePopover = await screen.findByTestId("thinking-effort-popover");
    const maxHeight = Number.parseInt(abovePopover.style.maxHeight, 10);
    expect(maxHeight).toBeGreaterThanOrEqual(80);
    expect(maxHeight).toBeLessThanOrEqual(164);
    if (abovePopover.getAttribute("data-placement") === "above") {
      const bottom = Number.parseInt(abovePopover.style.bottom, 10);
      expect(180 - bottom - maxHeight).toBeGreaterThanOrEqual(8);
    } else {
      expect(
        Number.parseInt(abovePopover.style.top, 10),
      ).toBeGreaterThanOrEqual(8);
    }
  });

  it("syncs an open full settings dialog to the latest quick-PATCH revision, reasoning_effort, and logical codex-default model", async () => {
    let resolveQuickPatch!: (value: unknown) => void;
    let callCount = 0;
    const baseAgent: TeamHubTenantAgent = {
      ...createAgent({
        model: "codex-default",
        placement: {
          computer_id: "computer-1",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-1",
        },
        reasoning_effort: "medium",
      }),
      configuration_revision: 5,
    };

    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => {
      callCount += 1;
      const payload = body as TeamHubTenantAgentUpdateInput;
      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveQuickPatch = () =>
            resolve({
              ...baseAgent,
              configuration_revision: 6,
              runtime: payload.runtime!,
            });
        });
      }
      return {
        ...baseAgent,
        configuration_revision: 7,
        runtime: payload.runtime!,
      };
    });

    renderSwitcher({
      allowedEfforts: ["low", "medium", "high"],
      inventoryModelId: "gpt-5.4",
      inventoryModelIsDefault: true,
      inventoryModelLabel: "GPT-5.4",
      registration: baseAgent,
      runtimeType: "codex",
      updateTenantAgent,
    });

    // 1. Trigger quick effort switch medium -> high (PATCH #1 stays in flight).
    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "High" }),
    );
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));

    // 2. Open full Runtime Settings dialog while quick PATCH is still in flight.
    fireEvent.click(screen.getByRole("button", { name: /GPT-5\.4/i }));
    const dialog = await screen.findByRole("dialog", {
      name: "Runtime settings",
    });
    expect(
      within(dialog).getByRole("combobox", { name: /thinking/i }),
    ).toHaveTextContent("Medium");

    // 3. Quick PATCH succeeds (revision 5 -> 6, effort -> high, model -> codex-default).
    await act(async () => {
      resolveQuickPatch(undefined);
      await Promise.resolve();
    });

    // The already-open dialog syncs untouched Thinking to High and re-enables Save.
    await waitFor(() =>
      expect(
        within(dialog).getByRole("combobox", { name: /thinking/i }),
      ).toHaveTextContent("High"),
    );
    const saveButton = within(dialog).getByRole("button", {
      name: "Save Runtime",
    });
    await waitFor(() => expect(saveButton).toBeEnabled());

    // 4. Saving from the dialog uses latest revision 6, preserves High and codex-default.
    fireEvent.click(saveButton);
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(2));
    expect(updateTenantAgent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        body: expect.objectContaining({
          expected_configuration_revision: 6,
          runtime: expect.objectContaining({
            model: "codex-default",
            reasoning_effort: "high",
          }),
        }),
      }),
    );
  });

  it("keeps explicit user edits in the full dialog while adopting the latest confirmed revision on save", async () => {
    const baseAgent: TeamHubTenantAgent = {
      ...createAgent({
        model: "codex-default",
        placement: {
          computer_id: "computer-1",
          runtime_type: "codex",
          type: "local",
          workspace_grant_id: "grant-1",
        },
        reasoning_effort: "medium",
      }),
      configuration_revision: 5,
    };

    let revision = 5;
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => {
      revision += 1;
      return {
        ...baseAgent,
        configuration_revision: revision,
        runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
      };
    });

    renderSwitcher({
      allowedEfforts: ["low", "medium", "high"],
      inventoryModelId: "gpt-5.4",
      inventoryModelIsDefault: true,
      inventoryModelLabel: "GPT-5.4",
      registration: baseAgent,
      runtimeType: "codex",
      updateTenantAgent,
    });

    // Quick switch succeeds first (revision 5 -> 6, effort -> high).
    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    fireEvent.click(
      within(popover).getByRole("menuitemradio", { name: "High" }),
    );
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(trigger).not.toHaveAttribute("aria-busy", "true"),
    );

    // Open full dialog (even if parent prop still passes revision 5) and explicitly choose Low.
    fireEvent.click(screen.getByRole("button", { name: /GPT-5\.4/i }));
    const dialog = await screen.findByRole("dialog", {
      name: "Runtime settings",
    });
    const thinkingSelect = within(dialog).getByRole("combobox", {
      name: /thinking/i,
    });
    await waitFor(() => expect(thinkingSelect).toHaveTextContent("High"));
    fireEvent.click(thinkingSelect);
    const listbox = await screen.findByRole("listbox");
    fireEvent.click(within(listbox).getByRole("option", { name: "Low" }));
    expect(thinkingSelect).toHaveTextContent("Low");

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save Runtime" }),
    );
    await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(2));
    expect(updateTenantAgent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        body: expect.objectContaining({
          expected_configuration_revision: 6,
          runtime: expect.objectContaining({
            model: "codex-default",
            reasoning_effort: "low",
          }),
        }),
      }),
    );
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

  it("closes immediately, releases Escape listener when resolved becomes null, and stays closed upon recovery", async () => {
    const supportedAgent = createAgent();
    const unsupportedAgent = createAgent({ model: "unknown-model-no-effort" });
    const view = renderSwitcher({ registration: supportedAgent });

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    expect(
      await screen.findByTestId("thinking-effort-popover"),
    ).toBeInTheDocument();

    // Model changes to one without resolved effort options -> popover unmounts and clears open state.
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={view.queryClient}>
          <DirectAgentModelSwitch
            client={view.runtime.client}
            currentActorId="actor-jenny"
            registration={unsupportedAgent}
            roomId="room-1"
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("thinking-effort-trigger")).toBeNull();
    expect(screen.queryByTestId("thinking-effort-popover")).toBeNull();

    // Global Escape must NOT be intercepted while unavailable.
    const escapeEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    document.dispatchEvent(escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(false);

    // When resolved recovers, the popover must NOT unexpectedly auto-reopen.
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={view.queryClient}>
          <DirectAgentModelSwitch
            client={view.runtime.client}
            currentActorId="actor-jenny"
            registration={supportedAgent}
            roomId="room-1"
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const restoredTrigger = await screen.findByTestId(
      "thinking-effort-trigger",
    );
    expect(restoredTrigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("thinking-effort-popover")).toBeNull();
  });

  it("detaches Escape listener in useLayoutEffect before a parent layout effect fires Escape when resolved becomes null", async () => {
    const supportedAgent = createAgent();
    const unsupportedAgent = createAgent({ model: "unknown-model-no-effort" });
    const layoutEscapeResults: boolean[] = [];

    function ParentWithLayoutEscape({
      client,
      fireEscapeInLayout,
      registration,
    }: {
      readonly client: ReturnType<typeof createTestTeamHubRuntime>["client"];
      readonly fireEscapeInLayout: boolean;
      readonly registration: TeamHubTenantAgent;
    }) {
      useLayoutEffect(() => {
        if (!fireEscapeInLayout) return;
        const escapeEvent = new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "Escape",
        });
        document.dispatchEvent(escapeEvent);
        layoutEscapeResults.push(escapeEvent.defaultPrevented);
      }, [fireEscapeInLayout]);

      return (
        <DirectAgentModelSwitch
          client={client}
          currentActorId="actor-jenny"
          registration={registration}
          roomId="room-1"
          tenantId="tenant-northstar"
        />
      );
    }

    const runtime = createTestTeamHubRuntime();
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
                  allowed_reasoning_effort: ["off", "low", "medium", "high"],
                  default_reasoning_effort: "medium",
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
              mode: "workspace-write" as const,
            },
          ],
        },
      ],
    }));
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });

    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ParentWithLayoutEscape
            client={runtime.client}
            fireEscapeInLayout={false}
            registration={supportedAgent}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);
    expect(
      await screen.findByTestId("thinking-effort-popover"),
    ).toBeInTheDocument();

    // Transition to unsupported model while parent's useLayoutEffect synchronously dispatches Escape.
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ParentWithLayoutEscape
            client={runtime.client}
            fireEscapeInLayout
            registration={unsupportedAgent}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(layoutEscapeResults).toEqual([false]);
    expect(screen.queryByTestId("thinking-effort-popover")).toBeNull();
  });

  it("renders capsule-segment inside the unified Orca pill with exact data-voice-risk markers", async () => {
    renderSwitcher({
      allowedEfforts: ["default", "medium", "high", "xhigh"],
      defaultEffort: "default",
      registration: createAgent({ reasoning_effort: "xhigh" }),
    });

    const capsule = await screen.findByTestId("agent-model-switch-capsule");
    const modelTrigger = within(capsule).getByRole("button", {
      name: /Qwen3 14B/i,
    });
    const effortTrigger = within(capsule).getByTestId(
      "thinking-effort-trigger",
    );

    // Capsule segment shows short "XHigh" label and omits data-voice-risk on triggers.
    expect(effortTrigger).toHaveTextContent("XHigh");
    expect(effortTrigger).not.toHaveAttribute("data-voice-risk");
    expect(modelTrigger).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(effortTrigger);
    const popover = await screen.findByTestId("thinking-effort-popover");
    const items = within(popover).getAllByRole("menuitemradio");
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(item).toHaveAttribute("data-voice-risk", "never");
    }

    const openSettings = within(popover).getByTestId(
      "thinking-effort-open-settings",
    );
    expect(openSettings).not.toHaveAttribute("data-voice-risk");
  });

  it("localizes 'default' and 'xhigh' effort tokens cleanly in EN and zh-CN", async () => {
    const enView = renderSwitcher({
      allowedEfforts: ["default", "xhigh"],
      defaultEffort: "default",
      registration: createAgent({ reasoning_effort: "default" }),
    });
    const enTrigger = await screen.findByTestId("thinking-effort-trigger");
    expect(enTrigger).toHaveTextContent("Default");
    fireEvent.click(enTrigger);
    const enPopover = await screen.findByTestId("thinking-effort-popover");
    expect(
      within(enPopover).getByRole("menuitemradio", { name: "XHigh" }),
    ).toBeVisible();
    enView.unmount();

    await setLanguage("zh-CN");
    renderSwitcher({
      allowedEfforts: ["default", "xhigh"],
      defaultEffort: "default",
      registration: createAgent({ reasoning_effort: "default" }),
    });
    const zhTrigger = await screen.findByTestId("thinking-effort-trigger");
    expect(zhTrigger).toHaveTextContent(
      chatUxZh.chatUxLingerx.effortShortDefault,
    );
    fireEvent.click(zhTrigger);
    const zhPopover = await screen.findByTestId("thinking-effort-popover");
    expect(
      within(zhPopover).getByRole("menuitemradio", {
        name: chatUxZh.chatUxLingerx.effortShortExtraHigh,
      }),
    ).toBeVisible();
  });

  it("mounts segmented slider, supports local ArrowLeft/ArrowRight and 1-4 quick-select, and never intercepts typing in an external composer", async () => {
    const updateTenantAgent = vi.fn(({ body }: { body: unknown }) => ({
      ...createAgent(),
      configuration_revision: 5,
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
    }));

    const composer = document.createElement("textarea");
    composer.setAttribute("aria-label", "Message composer");
    document.body.appendChild(composer);

    try {
      renderSwitcher({ updateTenantAgent });
      const trigger = await screen.findByTestId("thinking-effort-trigger");
      fireEvent.click(trigger);

      const popover = await screen.findByTestId("thinking-effort-popover");
      const slider = within(popover).getByTestId("thinking-effort-slider");
      expect(slider).toBeVisible();
      expect(slider).toHaveAttribute("data-active-effort", "medium");

      // Subtle 1-4 <kbd aria-hidden="true"> badges appear without altering accessible names.
      const badges = Array.from(
        popover.querySelectorAll<HTMLElement>("[data-effort-shortcut]"),
      );
      expect(badges.map((node) => node.textContent)).toEqual([
        "1",
        "2",
        "3",
        "4",
      ]);
      for (const badge of badges) {
        expect(badge).toHaveAttribute("aria-hidden", "true");
      }

      // Typing 1234 in external composer NEVER fires effort updates (zero global listeners).
      composer.focus();
      for (const key of ["1", "2", "3", "4"]) {
        fireEvent.keyDown(composer, { key });
      }
      expect(updateTenantAgent).not.toHaveBeenCalled();

      // Local ArrowLeft / ArrowRight steps focus and syncs slider preview.
      const items = within(popover).getAllByRole("menuitemradio");
      items[2]!.focus();
      fireEvent.keyDown(popover, { key: "ArrowRight" });
      expect(items[3]).toHaveFocus();
      expect(slider).toHaveAttribute("data-active-effort", "high");

      fireEvent.keyDown(popover, { key: "ArrowLeft" });
      expect(items[2]).toHaveFocus();
      expect(slider).toHaveAttribute("data-active-effort", "medium");

      // IME & modifier guards block 1-4 quick-select.
      fireEvent.keyDown(popover, { isComposing: true, key: "1" });
      fireEvent.keyDown(popover, { key: "1", keyCode: 229 });
      for (const modifier of [
        "metaKey",
        "ctrlKey",
        "altKey",
        "shiftKey",
      ] as const) {
        fireEvent.keyDown(popover, { [modifier]: true, key: "1" });
      }
      expect(updateTenantAgent).not.toHaveBeenCalled();

      // Local "4" commits the 4th effort ("high") once.
      fireEvent.keyDown(popover, { key: "4" });
      await waitFor(() => expect(updateTenantAgent).toHaveBeenCalledTimes(1));
      expect(updateTenantAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            runtime: expect.objectContaining({ reasoning_effort: "high" }),
          }),
        }),
      );
    } finally {
      composer.remove();
    }
  });

  it("blocks 1-4 quick-select while busy and hides kbd badges on coarse pointer devices", async () => {
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches:
          query.includes("hover: none") || query.includes("pointer: coarse"),
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });

    const updateTenantAgent = vi.fn();
    renderSwitcher({ busy: true, updateTenantAgent });
    const trigger = await screen.findByTestId("thinking-effort-trigger");
    fireEvent.click(trigger);

    const popover = await screen.findByTestId("thinking-effort-popover");
    expect(popover.querySelector("[data-effort-shortcut]")).toBeNull();
    fireEvent.keyDown(popover, { key: "4" });
    expect(updateTenantAgent).not.toHaveBeenCalled();
  });
});
