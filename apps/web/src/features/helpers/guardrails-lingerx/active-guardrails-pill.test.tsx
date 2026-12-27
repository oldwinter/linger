import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { myRulesQueryKey } from "@/features/settings/my-rules-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubHelperKnowledgeSource,
  TeamHubRoom,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { HelperWorkspaceBar } from "../helper-workspace-bar";
import {
  RoomHelperWorkspaceSlot,
  useRoomHelperSurface,
} from "../room-helper-host";
import { ActiveGuardrailsPill } from "./active-guardrails-pill";

const TENANT_ID = "tenant-northstar";
const HUMAN_ID = "actor-human-owner";
const OTHER_HUMAN_ID = "actor-human-other";

function makeAgent(
  overrides: Partial<TeamHubTenantAgent> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Release Helper",
      handle: "@release_helper",
      id: "actor-helper-1",
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    agent_management_id: "mgmt-1",
    agent_type: "general",
    configuration_revision: 4,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Helps check release notes",
    instructions:
      "Check release drafts carefully.\n\n## Never\n- Never send emails without approval\n\n## Permanent Rules\n- Keep bullets concise",
    runtime: {
      model: "claude-sonnet-4",
    },
    skill_bindings: [],
    status: "active",
    updated_at: "2026-12-20T00:00:00Z",
    visibility_scope: "sponsor",
    ...overrides,
  };
}

function makeDirectRoom(agent: TeamHubTenantAgent): TeamHubRoom {
  return {
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Direct room",
    direct_peer: agent.actor,
    direct_peer_active: true,
    id: "room-direct-1",
    kind: "direct",
    name: agent.actor.display_name,
    tenant_id: TENANT_ID,
    updated_at: "2026-12-20T00:00:00Z",
  };
}

function createWrapper({
  mode = "expert",
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
  runtime = createTestTeamHubRuntime(),
}: {
  readonly mode?: "simple" | "expert";
  readonly queryClient?: QueryClient;
  readonly runtime?: TestTeamHubRuntime;
} = {}) {
  const modeValue = {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    createRoom: vi.fn(),
    direct: true,
    explore: vi.fn(),
    inChat: true,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple: mode === "simple",
  };

  function Wrapper({ children }: { readonly children: ReactNode }) {
    return (
      <MemoryRouter
        initialEntries={[`/t/${TENANT_ID}/rooms/room-direct-1/chat`]}
      >
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider value={modeValue as never}>
              {children}
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  return { Wrapper, queryClient, runtime };
}

function DirectSlotHarness({
  agent,
  currentActorId = HUMAN_ID,
}: {
  readonly agent: TeamHubTenantAgent;
  readonly currentActorId?: string;
}) {
  const room = makeDirectRoom(agent);
  const state = useRoomHelperSurface({
    currentActorId,
    directAgent: agent,
    isMainDirectRoom: true,
    room,
    tenantAgentItems: [agent],
    tenantId: TENANT_ID,
  });
  return (
    <RoomHelperWorkspaceSlot
      accountId="acc-1"
      currentActorId={currentActorId}
      directAgent={agent}
      isRunning={false}
      onOpenRoutines={vi.fn()}
      onOpenTaskPanel={vi.fn()}
      room={room}
      state={state}
      tenantAgentItems={[agent]}
      tenantId={TENANT_ID}
    />
  );
}

describe("ActiveGuardrailsPill and GuardrailsHygienePopover", () => {
  it("renders zero DOM and zero helper-overview requests for unclassified agents with no guardrails", () => {
    const overviewSpy = vi.fn(() => ({}));
    const rulesSpy = vi.fn(() => ({
      clues: [],
      divergences: [],
      mandates: [],
      rules: [],
    }));
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
        overviewSpy,
      )
      .on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", rulesSpy);

    const blankAgent = makeAgent({
      helper_purpose: undefined,
      instructions: "General Q&A assistant.",
    });

    for (const mode of ["simple", "expert"] as const) {
      const { Wrapper } = createWrapper({ mode, runtime });
      const { container } = render(
        <Wrapper>
          <DirectSlotHarness agent={blankAgent} />
        </Wrapper>,
      );
      expect(container.firstChild).toBeNull();
    }
    expect(overviewSpy).not.toHaveBeenCalled();
    expect(rulesSpy).not.toHaveBeenCalled();
  });

  it("renders standalone pill for unclassified agent with redlines without triggering helper-overview", () => {
    const overviewSpy = vi.fn(() => ({}));
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
      overviewSpy,
    );

    const agentWithRedline = makeAgent({
      helper_purpose: undefined,
      instructions: "## Never\n- Never push directly to main",
    });

    const { Wrapper } = createWrapper({ mode: "expert", runtime });
    render(
      <Wrapper>
        <DirectSlotHarness agent={agentWithRedline} />
      </Wrapper>,
    );

    const pill = screen.getByTestId("active-guardrails-pill");
    expect(pill).toHaveTextContent("1 redline");
    expect(pill).not.toHaveAttribute("data-voice-risk");
    expect(overviewSpy).not.toHaveBeenCalled();
  });

  it("embeds inline inside HelperWorkspaceBar and respects Simple vs Expert empty visibility", () => {
    const emptyAgent = makeAgent({
      helper_purpose: "one_time_goal",
      instructions: "Help plan Q4 launch.",
    });
    const helperProfile = {
      actorId: emptyAgent.actor.id,
      archived: false,
      canArchive: true,
      canEdit: true,
      canWriteMaterials: true,
      configurationRevision: 4,
      description: "Launch",
      isAnotherMe: false,
      name: "Release Helper",
      purpose: "goal" as const,
      roomId: "room-direct-1",
    };

    // Simple mode with 0 guardrails: pill returns null.
    const simpleWrap = createWrapper({ mode: "simple" });
    const { unmount } = render(
      <simpleWrap.Wrapper>
        <HelperWorkspaceBar
          guardrailsSlot={
            <ActiveGuardrailsPill
              agent={emptyAgent}
              canEdit
              embeddedInWorkspaceBar
              knowledgeSources={[]}
              tenantId={TENANT_ID}
            />
          }
          helper={helperProfile}
        />
      </simpleWrap.Wrapper>,
    );
    expect(screen.queryByTestId("active-guardrails-pill")).toBeNull();
    unmount();

    // Expert mode with 0 guardrails + canEdit: subtle Add guardrail entry inside single bar.
    const expertWrap = createWrapper({ mode: "expert" });
    render(
      <expertWrap.Wrapper>
        <HelperWorkspaceBar
          guardrailsSlot={
            <ActiveGuardrailsPill
              agent={emptyAgent}
              canEdit
              embeddedInWorkspaceBar
              knowledgeSources={[]}
              tenantId={TENANT_ID}
            />
          }
          helper={helperProfile}
        />
      </expertWrap.Wrapper>,
    );
    const pill = screen.getByTestId("active-guardrails-pill");
    expect(pill).toHaveTextContent("Add guardrail");
    expect(screen.getAllByTestId("helper-workspace-bar")).toHaveLength(1);
    expect(screen.getByTestId("helper-workspace-bar")).toContainElement(pill);
  });

  it("opens lazy popover, adds redline with expected_configuration_revision, deletes with inline confirm, and enforces data-voice-risk markers", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchBodies: Array<Record<string, unknown>> = [];
    const deletedGlobalIds: string[] = [];

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [
          {
            id: "global-rule-1",
            status: "active",
            text: "Confirm budget changes",
          },
        ],
      }))
      .on("PATCH", "/v0/tenants/{tenantId}/agents/{agentId}", ({ body }) => {
        patchBodies.push(body as Record<string, unknown>);
        return {
          ...makeAgent(),
          configuration_revision: 5,
          instructions: (body as { instructions: string }).instructions,
        };
      })
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}",
        ({ params }) => {
          deletedGlobalIds.push(params.ruleId!);
          return {
            clues: [],
            divergences: [],
            mandates: [],
            rules: [],
          };
        },
      );

    const knowledgeSources = [
      {
        id: "ks-style",
        provenance_label: "style-profile.md",
        source_kind: "note",
        title: "Personal Writing Style Profile",
      },
    ] as TeamHubHelperKnowledgeSource[];

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(myRulesQueryKey(TENANT_ID), {
      clues: [],
      divergences: [],
      mandates: [],
      rules: [
        {
          id: "global-rule-1",
          status: "active",
          text: "Confirm budget changes",
        },
      ],
    });

    const { Wrapper } = createWrapper({
      mode: "expert",
      queryClient,
      runtime,
    });
    const agent = makeAgent();

    render(
      <Wrapper>
        <ActiveGuardrailsPill
          agent={agent}
          canEdit
          embeddedInWorkspaceBar
          knowledgeSources={knowledgeSources}
          roomId="room-direct-1"
          tenantId={TENANT_ID}
        />
      </Wrapper>,
    );

    const pill = screen.getByTestId("active-guardrails-pill");
    expect(pill).toHaveTextContent(
      "1 redline \u00b7 2 rules \u00b7 Style active",
    );
    expect(pill).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(pill);

    const popover = await screen.findByTestId("guardrails-hygiene-popover");
    expect(popover).toBeVisible();
    expect(pill).toHaveAttribute("data-voice-close", "");

    // Voice risk marker contract: close button has data-voice-close and omits data-voice-risk.
    const closeBtn = screen.getByTestId("guardrails-close-button");
    expect(closeBtn).toHaveAttribute("data-voice-close", "");
    expect(closeBtn).not.toHaveAttribute("data-voice-risk");

    // Route links omit data-voice-risk.
    const manageLink = screen.getByRole("link", { name: /Manage all rules/i });
    const recoveryLink = screen.getByRole("link", { name: /Time Machine/i });
    expect(manageLink).not.toHaveAttribute("data-voice-risk");
    expect(recoveryLink).not.toHaveAttribute("data-voice-risk");

    // Add a new Never redline.
    const addToggle = screen.getByTestId("guardrails-add-redline-toggle");
    expect(addToggle).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(addToggle);

    const input = screen.getByTestId("guardrails-add-redline-input");
    fireEvent.change(input, {
      target: { value: "Never skip staging checks" },
    });

    const saveBtn = screen.getByTestId("guardrails-save-redline-button");
    expect(saveBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(patchBodies).toHaveLength(1);
    });
    expect(patchBodies[0]).toMatchObject({
      expected_configuration_revision: 4,
    });
    expect(String(patchBodies[0]?.instructions)).toContain(
      "- Never skip staging checks",
    );

    // Inline two-step delete on the global rule.
    const removeTriggers = screen.getAllByTestId("guardrails-remove-trigger");
    for (const btn of removeTriggers) {
      expect(btn).toHaveAttribute("data-voice-risk", "never");
    }
    // Last remove trigger corresponds to the global rule ("Confirm budget changes").
    fireEvent.click(removeTriggers[removeTriggers.length - 1]!);

    const confirmBtn = screen.getByTestId("guardrails-confirm-remove-button");
    expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(deletedGlobalIds).toEqual(["global-rule-1"]);
    });
  });

  it("handles HTTP 409 conflict by auto-refreshing, showing role=alert, and preserving draft", async () => {
    const runtime = createTestTeamHubRuntime();
    const overviewRefreshSpy = vi.fn(() => ({
      agent: makeAgent({ configuration_revision: 5 }),
      knowledge_sources: [],
      routines: [],
    }));
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
        overviewRefreshSpy,
      )
      .on("PATCH", "/v0/tenants/{tenantId}/agents/{agentId}", () =>
        teamHubErrorResponse(409, "AGENT_CONFIGURATION_CONFLICT"),
      );

    const { Wrapper } = createWrapper({ mode: "expert", runtime });
    render(
      <Wrapper>
        <ActiveGuardrailsPill
          agent={makeAgent()}
          canEdit
          embeddedInWorkspaceBar
          knowledgeSources={[]}
          tenantId={TENANT_ID}
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("active-guardrails-pill"));
    await screen.findByTestId("guardrails-hygiene-popover");

    fireEvent.click(screen.getByTestId("guardrails-add-redline-toggle"));
    const input = screen.getByTestId("guardrails-add-redline-input");
    fireEvent.change(input, { target: { value: "Keep my unsaved draft" } });
    fireEvent.click(screen.getByTestId("guardrails-save-redline-button"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Guardrails changed elsewhere/i);
    // Unsaved draft MUST be preserved!
    expect(screen.getByTestId("guardrails-add-redline-input")).toHaveValue(
      "Keep my unsaved draft",
    );
  });

  it("degrades cleanly to read-only when canEdit is false", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
      }),
    );

    const sharedAgent = makeAgent({
      created_by: {
        display_name: "Someone Else",
        id: OTHER_HUMAN_ID,
        kind: "human",
        tenant_id: TENANT_ID,
      },
    });
    const { Wrapper } = createWrapper({ mode: "expert", runtime });
    render(
      <Wrapper>
        <ActiveGuardrailsPill
          agent={sharedAgent}
          canEdit={false}
          embeddedInWorkspaceBar
          knowledgeSources={[]}
          tenantId={TENANT_ID}
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("active-guardrails-pill"));
    await screen.findByTestId("guardrails-hygiene-popover");

    expect(
      screen.getByText("Only the Agent owner can edit these guardrails."),
    ).toBeVisible();
    expect(screen.queryByTestId("guardrails-add-redline-toggle")).toBeNull();
    expect(screen.queryByTestId("guardrails-remove-trigger")).toBeNull();
  });

  it("supports layered Escape (first cancels inline delete confirm, second closes and restores focus) and portals into open dialog", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
      }),
    );

    const { Wrapper } = createWrapper({ mode: "expert", runtime });
    render(
      <Wrapper>
        <dialog data-testid="host-dialog" open>
          <ActiveGuardrailsPill
            agent={makeAgent()}
            canEdit
            embeddedInWorkspaceBar
            knowledgeSources={[]}
            tenantId={TENANT_ID}
          />
        </dialog>
      </Wrapper>,
    );

    const pill = screen.getByTestId("active-guardrails-pill");
    fireEvent.click(pill);

    const popover = await screen.findByTestId("guardrails-hygiene-popover");
    const hostDialog = screen.getByTestId("host-dialog");
    expect(hostDialog).toContainElement(popover);

    // Trigger inline remove confirm.
    const firstRemove = screen.getAllByTestId("guardrails-remove-trigger")[0]!;
    fireEvent.click(firstRemove);
    expect(
      screen.getByTestId("guardrails-confirm-remove-button"),
    ).toBeVisible();

    // First Escape cancels inline delete confirm without closing popover.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("guardrails-confirm-remove-button")).toBeNull();
    expect(screen.getByTestId("guardrails-hygiene-popover")).toBeVisible();

    // Second Escape closes popover and returns focus to trigger pill.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("guardrails-hygiene-popover")).toBeNull();
    expect(document.activeElement).toBe(pill);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });
  });

  it("contains guardrails popover strictly inside 1280x350 short windows, flips upward when bottom is cramped, and preserves downward placement on 1440x900 under StrictMode (#2620)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/me/proactive-rules",
      () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(localComputersQueryKey(TENANT_ID), {
      items: [
        {
          active_operations: 0,
          computer_id: "comp-mac-1",
          display_name: "Workstation",
          platform: "darwin",
          runtimes: [
            {
              health: {
                sandbox_passport: {
                  backend: "seatbelt",
                  denied_categories: ["ssh_keys"],
                  enforced: true,
                  git_gateway_repos: ["demo-org/repo"],
                  network_mode: "loopback_only",
                  read_only_sweep: true,
                  writable_scope_labels: ["workspace"],
                },
              },
              models: [],
              status: "ready",
              type: "antigravity",
            },
          ],
          status: "online",
          upgrade_required: false,
          workspace_grants: [],
        },
      ],
    });
    const agent = makeAgent({
      runtime: {
        model: "claude-sonnet-4",
        placement: {
          computer_id: "comp-mac-1",
          runtime_type: "antigravity",
          type: "local",
          workspace_grant_id: "grant-1",
        },
      },
    });
    const { Wrapper } = createWrapper({
      mode: "expert",
      queryClient,
      runtime,
    });

    const measurePopoverInViewport = async (scenario: {
      readonly anchorRect: DOMRect;
      readonly viewportHeight: number;
      readonly viewportWidth: number;
    }) => {
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: scenario.viewportWidth,
      });
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: scenario.viewportHeight,
      });
      const view = render(
        <StrictMode>
          <Wrapper>
            <ActiveGuardrailsPill
              agent={agent}
              canEdit
              embeddedInWorkspaceBar
              knowledgeSources={[]}
              tenantId={TENANT_ID}
            />
          </Wrapper>
        </StrictMode>,
      );
      const pill = screen.getByTestId("active-guardrails-pill");
      vi.spyOn(pill, "getBoundingClientRect").mockReturnValue(
        scenario.anchorRect,
      );
      fireEvent.click(pill);
      const popover = await screen.findByTestId("guardrails-hygiene-popover");
      const passport = await screen.findByTestId("guardrails-sandbox-passport");
      expect(popover).toContainElement(passport);
      const result = {
        left: Number.parseFloat(popover.style.left),
        maxHeight: Number.parseFloat(popover.style.maxHeight),
        placement: popover.getAttribute("data-placement"),
        top: Number.parseFloat(popover.style.top),
      };
      view.unmount();
      return result;
    };

    // 1. Short 1280x350 viewport with trigger near middle (rect.top=144, rect.bottom=172):
    // must keep 0px bottom overflow so SandboxPassport remains reachable via scroll.
    const shortCoords = await measurePopoverInViewport({
      anchorRect: new DOMRect(70, 144, 136, 28),
      viewportHeight: 350,
      viewportWidth: 1280,
    });
    expect(shortCoords.top).toBeGreaterThanOrEqual(12);
    expect(shortCoords.top + shortCoords.maxHeight).toBeLessThanOrEqual(
      350 - 12,
    );
    expect(shortCoords.maxHeight).toBeLessThanOrEqual(350 - 24);
    expect(shortCoords.left).toBeGreaterThanOrEqual(12);
    expect(shortCoords.left + 352).toBeLessThanOrEqual(1280 - 12);

    // 2. Trigger near bottom of 1280x500 viewport -> flips upward above trigger.
    const flippedCoords = await measurePopoverInViewport({
      anchorRect: new DOMRect(400, 380, 136, 28),
      viewportHeight: 500,
      viewportWidth: 1280,
    });
    expect(flippedCoords.placement).toBe("top");
    expect(flippedCoords.top).toBeGreaterThanOrEqual(12);
    expect(flippedCoords.top + flippedCoords.maxHeight).toBeLessThanOrEqual(
      380 - 6,
    );

    // 3. Normal 1440x900 viewport with ample space below -> preserves downward placement.
    const normalCoords = await measurePopoverInViewport({
      anchorRect: new DOMRect(70, 144, 136, 28),
      viewportHeight: 900,
      viewportWidth: 1440,
    });
    expect(normalCoords.placement).toBe("bottom");
    expect(normalCoords.top).toBe(178);
    expect(normalCoords.maxHeight).toBe(520);

    // 4. Mobile 390x844 viewport -> 0px horizontal overflow.
    const mobileCoords = await measurePopoverInViewport({
      anchorRect: new DOMRect(16, 144, 136, 28),
      viewportHeight: 844,
      viewportWidth: 390,
    });
    expect(mobileCoords.left).toBeGreaterThanOrEqual(12);
    expect(mobileCoords.left + 352).toBeLessThanOrEqual(390 - 12);
  });
});
