// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import composerUxZh from "@/i18n/locales/lingerx/composer-ux.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import type {
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";

import { DirectAgentModelSwitch } from "../direct-agent-model-switch";

const interfaceModeState = vi.hoisted(() => ({ simple: false }));

vi.mock("../../interface-mode/workspace-context", () => ({
  useInterfaceMode: () => ({ simple: interfaceModeState.simple }),
}));

const FORBIDDEN_SIMPLE_JARGON = /\b(reasoning_effort|tokens?|API|LLM)\b/i;

function makeAgent(
  overrides?: Partial<TeamHubTenantAgent>,
): TeamHubTenantAgent {
  return {
    actor: {
      display_name: "Sol",
      id: "actor-sol",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    agent_type: "custom",
    configuration_revision: 4,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    description: "Helpful agent",
    id: "agent-sol",
    instructions: "",
    name: "Sol",
    runtime: {
      model: "gpt-5.4",
      placement: {
        computer_id: "computer-1",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-1",
      },
      reasoning_effort: "medium",
    },
    skill_bindings: [],
    status: "active",
    tenant_id: "tenant-northstar",
    updated_at: "2026-12-01T00:00:00Z",
    visibility_scope: "private",
    ...overrides,
  } as TeamHubTenantAgent;
}

function renderModelSwitch(options?: {
  allowedEfforts?: string[];
  busy?: boolean;
  defaultEffort?: string;
  patchHandler?: (req: { body: unknown }) => unknown;
  registration?: TeamHubTenantAgent;
  roomId?: string;
  writableGrant?: boolean;
}) {
  const {
    allowedEfforts = ["low", "medium", "high"],
    busy = false,
    defaultEffort = "medium",
    patchHandler,
    registration = makeAgent(),
    roomId = "room-direct-1",
    writableGrant = true,
  } = options ?? {};

  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [
      {
        computer_id: "computer-1",
        display_name: "Studio Mac",
        runtimes: [
          {
            models: [
              {
                ...(allowedEfforts.length
                  ? { allowed_reasoning_effort: allowedEfforts }
                  : {}),
                ...(defaultEffort
                  ? { default_reasoning_effort: defaultEffort }
                  : {}),
                id: "gpt-5.4",
                label: "GPT-5.4",
              },
            ],
            status: "ready",
            type: "codex",
          },
        ],
        status: "online",
        upgrade_required: false,
        workspace_grants: writableGrant
          ? [
              {
                grant_id: "grant-1",
                label: "Workspace",
                mode: "workspace-write",
              },
            ]
          : [],
      },
    ],
  }));

  if (patchHandler) {
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      patchHandler,
    );
  }
  runtime.server.on("POST", "/v0/rooms/{roomId}/presence", () => undefined);

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const view = render(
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

  return { queryClient, runtime, view };
}

describe("QuickReasoningEffortPopover", () => {
  afterEach(() => {
    cleanup();
    clearToasts();
    interfaceModeState.simple = false;
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it("hides completely when the current model does not advertise switchable reasoning efforts", async () => {
    const first = renderModelSwitch({ allowedEfforts: [] });
    await screen.findByRole("button", { name: "GPT-5.4 · Thinking: Medium" });
    expect(screen.queryByTestId("quick-reasoning-effort-trigger")).toBeNull();
    first.view.unmount();

    // Also hides when only a single fixed effort tier exists (nothing to toggle).
    renderModelSwitch({ allowedEfforts: ["medium"] });
    await screen.findByRole("button", { name: "GPT-5.4 · Thinking: Medium" });
    expect(screen.queryByTestId("quick-reasoning-effort-trigger")).toBeNull();
  });

  it("applies optimistic feedback immediately, blocks concurrent double-clicks, and persists via PATCH", async () => {
    let resolvePatch!: (value: unknown) => void;
    const patchSpy = vi.fn(
      ({ body }: { body: unknown }) =>
        new Promise((resolve) => {
          resolvePatch = () =>
            resolve({
              ...makeAgent(),
              configuration_revision: 5,
              runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
            });
        }),
    );

    renderModelSwitch({ patchHandler: patchSpy });
    const trigger = await screen.findByTestId("quick-reasoning-effort-trigger");
    expect(trigger).toHaveAttribute("data-effort", "medium");

    fireEvent.click(trigger);
    expect(
      await screen.findByTestId("quick-reasoning-effort-popover"),
    ).toBeVisible();

    const highOption = screen.getByTestId("quick-reasoning-option-high");
    fireEvent.click(highOption);

    // Immediate optimistic update before server responds.
    expect(trigger).toHaveAttribute("data-effort", "high");
    expect(trigger).toHaveAttribute("data-saving", "true");
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    expect(patchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          expected_configuration_revision: 4,
          runtime: {
            model: "gpt-5.4",
            placement: {
              computer_id: "computer-1",
              runtime_type: "codex",
              type: "local",
              workspace_grant_id: "grant-1",
            },
            reasoning_effort: "high",
          },
          source_room_id: "room-direct-1",
        },
      }),
    );

    // Re-opening while saving disables options and blocks concurrent duplicate PATCHes.
    fireEvent.click(trigger);
    const lowOption = await screen.findByTestId("quick-reasoning-option-low");
    expect(lowOption).toBeDisabled();
    fireEvent.click(lowOption);
    expect(patchSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePatch(undefined);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(trigger).not.toHaveAttribute("data-saving", "true"),
    );
  });

  it("rolls back to the true server effort and shows an alert + toast on PATCH failure", async () => {
    const patchSpy = vi.fn(() =>
      teamHubErrorResponse(500, "internal_error", "Server rejected update"),
    );

    renderModelSwitch({ patchHandler: patchSpy });
    const trigger = await screen.findByTestId("quick-reasoning-effort-trigger");
    expect(trigger).toHaveAttribute("data-effort", "medium");

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("quick-reasoning-option-high"));

    // Rolls back from optimistic "high" to true server value "medium".
    await waitFor(() =>
      expect(trigger).toHaveAttribute("data-effort", "medium"),
    );
    expect(
      getToastsSnapshot().some(
        (toast) =>
          toast.tone === "danger" &&
          toast.message.includes("Restored to Medium"),
      ),
    ).toBe(true);

    // Re-opening the popover also displays the inline error alert clearly.
    fireEvent.click(trigger);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Restored to Medium",
    );
  });

  it("ignores stale out-of-order failures when configuration revision advances externally", async () => {
    let rejectStale!: (reason: unknown) => void;
    const patchSpy = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectStale = reject;
        }),
    );

    const { queryClient, runtime, view } = renderModelSwitch({
      patchHandler: patchSpy,
    });
    const trigger = await screen.findByTestId("quick-reasoning-effort-trigger");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("quick-reasoning-option-high"));
    expect(trigger).toHaveAttribute("data-effort", "high");
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));

    // External revision update supersedes generation before stale PATCH fails.
    const newerAgent = makeAgent({
      configuration_revision: 6,
      runtime: {
        ...makeAgent().runtime,
        reasoning_effort: "low",
      },
    });
    view.rerender(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <DirectAgentModelSwitch
            client={runtime.client}
            currentActorId="actor-jenny"
            registration={newerAgent}
            roomId="room-direct-1"
            tenantId="tenant-northstar"
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(trigger).toHaveAttribute("data-effort", "low");

    await act(async () => {
      rejectStale(new Error("stale failure"));
      await Promise.resolve();
    });

    // Must not surface stale error toast or overwrite the newer revision value.
    expect(trigger).toHaveAttribute("data-effort", "low");
    expect(getToastsSnapshot()).toHaveLength(0);
  });

  it("supports full keyboard navigation (ArrowDown, ArrowUp, Enter, Escape)", async () => {
    const patchSpy = vi.fn(({ body }: { body: unknown }) => ({
      ...makeAgent(),
      configuration_revision: 5,
      runtime: (body as TeamHubTenantAgentUpdateInput).runtime!,
    }));

    renderModelSwitch({ patchHandler: patchSpy });
    const trigger = await screen.findByTestId("quick-reasoning-effort-trigger");

    // ArrowDown on trigger opens the listbox at the currently selected tier ("medium").
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = await screen.findByRole("listbox");

    // Escape closes and restores focus to trigger.
    fireEvent.keyDown(listbox, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("quick-reasoning-effort-popover")).toBeNull(),
    );
    expect(trigger).toHaveFocus();

    // Open again, press ArrowDown ("medium" -> "high"), then Enter to commit.
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const reopened = await screen.findByRole("listbox");
    fireEvent.keyDown(reopened, { key: "ArrowDown" });
    fireEvent.keyDown(reopened, { key: "Enter" });

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    expect(trigger).toHaveAttribute("data-effort", "high");
    expect(screen.queryByTestId("quick-reasoning-effort-popover")).toBeNull();
  });

  it("uses natural zero-jargon Chinese copy in Simple Mode", async () => {
    interfaceModeState.simple = true;
    await setLanguage("zh-CN");

    renderModelSwitch({
      allowedEfforts: ["auto", "low", "medium", "high"],
      defaultEffort: "medium",
    });

    const trigger = await screen.findByTestId("quick-reasoning-effort-trigger");
    expect(trigger).toHaveTextContent(
      composerUxZh.composerUx.simpleEffortMedium,
    );
    expect(trigger.getAttribute("aria-label") ?? "").not.toMatch(
      FORBIDDEN_SIMPLE_JARGON,
    );

    fireEvent.click(trigger);
    const popover = await screen.findByTestId("quick-reasoning-effort-popover");
    expect(popover).toHaveTextContent(composerUxZh.composerUx.thinkingTitle);
    expect(popover).toHaveTextContent(composerUxZh.composerUx.simpleEffortAuto);
    expect(popover).toHaveTextContent(composerUxZh.composerUx.simpleEffortLow);
    expect(popover).toHaveTextContent(
      composerUxZh.composerUx.simpleEffortMedium,
    );
    expect(popover).toHaveTextContent(composerUxZh.composerUx.simpleEffortHigh);
    expect(popover.textContent ?? "").not.toMatch(FORBIDDEN_SIMPLE_JARGON);
  });

  it("allows inspecting options while busy without sending PATCH mutations", async () => {
    const patchSpy = vi.fn();
    renderModelSwitch({ busy: true, patchHandler: patchSpy });

    const trigger = await screen.findByTestId("quick-reasoning-effort-trigger");
    fireEvent.click(trigger);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Wait for this reply to finish",
    );
    const highOption = screen.getByTestId("quick-reasoning-option-high");
    expect(highOption).toBeDisabled();
    fireEvent.click(highOption);
    expect(patchSpy).not.toHaveBeenCalled();
  });
});
