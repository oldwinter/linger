import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { readRoomComposerDraft } from "@/features/rooms/room-drafts";
import { tenantAgentsQueryKey } from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { HelperArchivedDialog } from "./helper-archived-dialog";
import { helperOverviewQueryKey } from "./helper-overview";
import { HelperCreateEditDialog } from "./helper-create-edit-dialog";
import type { HelperProfileSummary } from "./helper-model";

function LocationEcho() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function makeReadyComputerResponse() {
  return {
    items: [
      {
        computer_id: "comp-1",
        display_name: "Studio Mac",
        platform: "darwin",
        status: "online",
        workspace_grants: [
          {
            grant_id: "grant-1",
            display_name: "Workspace",
            path: "/Users/test/workspace",
          },
        ],
        runtimes: [
          {
            type: "codex",
            status: "ready",
            models: [
              {
                id: "gpt-5",
                label: "GPT-5",
                allowed_reasoning_effort: ["medium", "high"],
              },
            ],
          },
        ],
      },
    ],
  };
}

function serveAnotherMeDefaults(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
) {
  const config = {
    model: "gpt-5",
    reasoning_effort: "high",
    placement: {
      type: "local",
      computer_id: "comp-1",
      runtime_type: "codex",
      workspace_grant_id: "grant-1",
    },
  };
  const me = runtime.seed.tenantAgents.find(
    (item) => item.agent_type === "anotherme",
  )!;
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
    items: [
      {
        ...me,
        actor: { ...me.actor, tenant_id: "t-1" },
        created_by: { ...me.created_by, tenant_id: "t-1" },
        runtime: config,
      },
    ],
    page: { has_more: false },
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
    makeReadyComputerResponse(),
  );
  return config;
}

function makeExistingHelper(
  overrides: Partial<HelperProfileSummary> = {},
): HelperProfileSummary {
  return {
    actorId: "actor-existing",
    roomId: "room-existing",
    name: "Packing Guide",
    description: "Apartment move packing and handover checklist",
    purpose: "goal",
    expectation: "Every room boxed",
    archived: false,
    isAnotherMe: false,
    canEdit: true,
    canArchive: true,
    canWriteMaterials: true,
    configurationRevision: 1,
    ...overrides,
  };
}

describe("HelperCreateEditDialog", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  it.each(["en", "zh-CN"] as const)(
    "shows the conflict in the %s footer and retries with fresh instructions and the draft name",
    async (language) => {
      await setLanguage(language);
      const runtime = createTestTeamHubRuntime();
      const queryClient = createAppQueryClient();
      const agentsKey = tenantAgentsQueryKey("t-1");
      const overviewKey = helperOverviewQueryKey("t-1", "actor-1");
      queryClient.setQueryData(agentsKey, { items: [] });
      const patches: unknown[] = [];
      const onClose = vi.fn();
      const updated = {
        actor: { id: "actor-1", display_name: "Planner" },
        configuration_revision: 7,
        description: "New scope",
        helper_purpose: "one_time_goal",
        instructions: "Fresh instructions\n\n## Never\n- Never delete files",
      };
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
        () => ({
          agent: updated,
          routines: [],
        }),
      );
      runtime.server.on(
        "PATCH",
        "/v0/tenants/{tenantId}/agents/{agentId}",
        ({ body }) => {
          patches.push(body);
          return patches.length === 1
            ? teamHubErrorResponse(
                409,
                "AGENT_CONFIGURATION_CONFLICT",
                "Agent configuration changed; refresh and try again",
              )
            : { configuration_revision: 8 };
        },
      );
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <HelperCreateEditDialog
                editTarget={{
                  actorId: "actor-1",
                  configurationRevision: 4,
                  description: "Original scope",
                  enabledRoutines: [],
                  instructions: "Original instructions",
                  name: "Planner",
                  purpose: "goal",
                }}
                mode="edit"
                onClose={onClose}
                tenantId="t-1"
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      const save = screen.getByRole("button", {
        name:
          language === "en" ? "Save changes" : zhCN.helpers.saveChangesSubmit,
      });
      fireEvent.change(screen.getByDisplayValue("Planner"), {
        target: { value: "My draft" },
      });
      fireEvent.click(save);
      const alert = await screen.findByRole("alert");
      expect(alert.closest("footer")).toBe(save.closest("footer"));
      expect(alert.closest("form")).toBeNull();
      expect(alert).toHaveTextContent(
        language === "en"
          ? "This helper changed elsewhere"
          : zhCN.helpers.configurationConflict,
      );
      expect(alert).not.toHaveTextContent("Agent configuration changed");
      expect(queryClient.getQueryState(agentsKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryData(overviewKey)).toMatchObject({
        agent: updated,
      });
      expect(screen.getByDisplayValue("New scope")).toBeVisible();
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(save);
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(patches).toMatchObject([
        { expected_configuration_revision: 4 },
        {
          expected_configuration_revision: 7,
          description: updated.description,
          instructions: updated.instructions,
          name: "My draft",
        },
      ]);
    },
  );

  it("recommends purpose locally, allows manual override with dynamic follow-up, and creates a real helper", async () => {
    const runtime = createTestTeamHubRuntime();
    const inherited = serveAnotherMeDefaults(runtime);
    const createdBodies: unknown[] = [];
    runtime.server.on("POST", "/v0/tenants/{tenantId}/agents", ({ body }) => {
      createdBodies.push(body);
      return {
        actor: {
          id: "actor-new",
          tenant_id: "t-1",
          kind: "agent",
          display_name: "Recipe Advisor",
          created_at: "2026-12-01T00:00:00Z",
        },
        agent_management_id: "mgmt-1",
        agent_type: "general",
        configuration_revision: 1,
        direct_room_id: "room-new",
      };
    });

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms"
                element={
                  <HelperCreateEditDialog
                    accountId="acc-1"
                    mode="create"
                    onClose={onClose}
                    tenantId="t-1"
                  />
                }
              />
              <Route
                path="/t/:tenantId/rooms/:roomId/chat"
                element={<LocationEcho />}
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Wait for ready placement summary
    expect(await screen.findByText(/Runs on Studio Mac · GPT-5/)).toBeVisible();

    const intentField = screen.getByLabelText(
      "What would you like this helper to do?",
    );
    fireEvent.change(intentField, {
      target: { value: "Remind me every Sunday to plan family dinners" },
    });

    // Local recommender suggests "Ongoing help" and surfaces the reminder follow-up
    const ongoingChoice = screen.getByRole("button", { name: "Ongoing help" });
    expect(ongoingChoice).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("When would you like reminders?")).toBeVisible();

    // User can override manually to "Ask anytime"
    const referenceChoice = screen.getByRole("button", { name: "Ask anytime" });
    fireEvent.click(referenceChoice);
    expect(referenceChoice).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("What should it check first?")).toBeVisible();
    expect(screen.getByText("Selected manually")).toBeVisible();

    fireEvent.change(screen.getByLabelText("What should it check first?"), {
      target: { value: "My recipe notes" },
    });
    fireEvent.change(screen.getByLabelText("Helper name"), {
      target: { value: "Recipe Advisor" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create helper" }));

    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/t-1/rooms/room-new/chat",
      );
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(createdBodies).toHaveLength(1);
    expect(createdBodies[0]).toMatchObject({
      description: "Remind me every Sunday to plan family dinners",
      helper_purpose: "on_demand_qa",
      helper_rule: "My recipe notes",
      name: "Recipe Advisor",
      open_direct_room: true,
      runtime: inherited,
    });
  });

  it("suggests reusing an active similar helper and carries the draft to its room", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      makeReadyComputerResponse(),
    );

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms"
                element={
                  <HelperCreateEditDialog
                    accountId="acc-1"
                    existingHelpers={[
                      makeExistingHelper(),
                      makeExistingHelper({
                        actorId: "actor-arch",
                        roomId: "room-arch",
                        name: "Archived Packing",
                        archived: true,
                      }),
                    ]}
                    mode="create"
                    onClose={onClose}
                    tenantId="t-1"
                  />
                }
              />
              <Route
                path="/t/:tenantId/rooms/:roomId/chat"
                element={<LocationEcho />}
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(
      screen.getByLabelText("What would you like this helper to do?"),
      { target: { value: "Help me with apartment packing checklist" } },
    );

    expect(screen.getByText("You can also ask Packing Guide")).toBeVisible();
    expect(screen.queryByText(/Archived Packing/)).toBeNull();

    fireEvent.click(screen.getByText("You can also ask Packing Guide"));

    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/t-1/rooms/room-existing/chat",
      );
    });
    expect(
      readRoomComposerDraft({
        accountId: "acc-1",
        roomId: "room-existing",
        tenantId: "t-1",
      }).body,
    ).toBe("Help me with apartment packing checklist");
  });

  it("confirms purpose change and requests server routine pause when leaving ongoing help", async () => {
    const runtime = createTestTeamHubRuntime();
    const patchedAgents: unknown[] = [];
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      ({ body }) => {
        patchedAgents.push(body);
        return { configuration_revision: 2 };
      },
    );

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms/r-1/chat"]}>
            <HelperCreateEditDialog
              editTarget={{
                actorId: "actor-1",
                configurationRevision: 1,
                description: "Weekly dinner ideas",
                enabledRoutines: [
                  {
                    id: "rt-1",
                    enabled: true,
                    revision: 1,
                  } as TeamHubRoutine,
                ],
                expectation: "Sunday at 17:00",
                instructions: "Weekly dinner ideas",
                name: "Weekly Menu",
                purpose: "ongoing",
              }}
              mode="edit"
              onClose={onClose}
              tenantId="t-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Ask anytime" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    // Conversion confirmation step appears
    expect(screen.getByText("Change how this helper works?")).toBeVisible();
    expect(
      screen.getByText(
        "Active reminders for this helper will pause until you confirm new ones.",
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Confirm change" }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(patchedAgents).toHaveLength(1);
    expect(patchedAgents[0]).not.toHaveProperty("runtime");
    expect(patchedAgents[0]).toMatchObject({
      helper_purpose: "on_demand_qa",
      pause_routines_on_purpose_change: true,
    });
  });

  it("carries only explicitly checked experience entries in reuse mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const inherited = serveAnotherMeDefaults(runtime);
    const digest = "a".repeat(64);
    const previewRequests: unknown[] = [];
    const commitRequests: Array<{
      confirmed_items?: Array<{ content: string; title: string }>;
      confirmed_payload_sha256?: string;
      mode?: string;
      new_helper?: {
        helper_purpose?: string;
        instructions?: string;
        name?: string;
      };
    }> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/handoffs/preview",
      ({ body }) => {
        previewRequests.push(body);
        const parsed = body as {
          selected_items?: Array<{ content: string; title: string }>;
        };
        return {
          candidate_items: [],
          confirmed_items: parsed.selected_items ?? [],
          isolation_notice: {
            alters_source_helper: false,
            copies_chat_history: false,
            copies_credentials: false,
            copies_routines: false,
          },
          mode: "to_new_helper",
          payload_sha256: digest,
          source_agent_actor_id: "actor-old",
          source_agent_name: "Past Trip",
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/handoffs",
      ({ body }) => {
        commitRequests.push(body as (typeof commitRequests)[number]);
        return {
          direct_room_id: "room-reused",
          handoff: {
            confirmed_payload_sha256: digest,
            created_at: "2026-12-01T00:00:00Z",
            created_knowledge_source_ids: [],
            id: "hof-1",
            items: [],
            mode: "to_new_helper",
            source_agent_actor_id: "actor-old",
            source_agent_name: "Past Trip",
            target_agent_actor_id: "actor-reused",
            target_agent_name: "Next Trip",
            tenant_id: "t-1",
          },
          target_agent: {
            actor: {
              id: "actor-reused",
              tenant_id: "t-1",
              kind: "agent",
              display_name: "Next Trip",
              created_at: "2026-12-01T00:00:00Z",
            },
            agent_management_id: "mgmt-2",
            agent_type: "general",
            configuration_revision: 1,
          },
        };
      },
    );

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms"
                element={
                  <HelperCreateEditDialog
                    mode="reuse"
                    onClose={vi.fn()}
                    reuseSource={{
                      actorId: "actor-old",
                      name: "Past Trip",
                      experienceCandidates: [
                        "Keep one main stop per day",
                        "Private note that stays unchecked",
                      ],
                    }}
                    tenantId="t-1"
                  />
                }
              />
              <Route
                path="/t/:tenantId/rooms/:roomId/chat"
                element={<LocationEcho />}
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(
        "Old chat history, permissions, and reminder schedules are not copied.",
      ),
    ).toBeVisible();

    const firstBox = screen.getByLabelText("Keep one main stop per day");
    const secondBox = screen.getByLabelText(
      "Private note that stays unchecked",
    );
    expect(firstBox).not.toBeChecked();
    expect(secondBox).not.toBeChecked();

    const goal = screen.getByRole("button", { name: "Get something done" });
    expect(goal).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Selected manually")).not.toBeInTheDocument();
    expect(screen.getByText("Changeable anytime")).toBeVisible();
    fireEvent.click(goal);
    expect(screen.getByText("Selected manually")).toBeVisible();

    fireEvent.click(firstBox);
    expect(firstBox).toBeChecked();
    expect(secondBox).not.toBeChecked();

    fireEvent.change(
      screen.getByLabelText("What would you like this helper to do?"),
      { target: { value: "Plan next weekend getaway" } },
    );
    fireEvent.change(screen.getByLabelText("Helper name"), {
      target: { value: "Next Trip" },
    });

    const create = screen.getByRole("button", { name: "Create new helper" });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);

    await waitFor(() => {
      expect(commitRequests).toHaveLength(1);
    });
    expect(previewRequests.length).toBeGreaterThanOrEqual(1);
    expect(commitRequests[0]?.mode).toBe("to_new_helper");
    expect(commitRequests[0]?.new_helper).toMatchObject({ runtime: inherited });
    expect(commitRequests[0]?.confirmed_payload_sha256).toBe(digest);
    expect(commitRequests[0]?.confirmed_items).toEqual([
      expect.objectContaining({ content: "Keep one main stop per day" }),
    ]);
    expect(commitRequests[0]?.new_helper?.instructions).toContain(
      "Keep one main stop per day",
    );
    expect(commitRequests[0]?.new_helper?.instructions).not.toContain(
      "Private note that stays unchecked",
    );
  });

  it("distinguishes long shared-prefix same-name reuse suggestions and warns without staging drafts when two reuse suggestions are indistinguishable", async () => {
    const runtime = createTestTeamHubRuntime();
    const longPrefix =
      "\u8d1f\u8d23\u8bb0\u5f55\u5bb6\u5ead\u65e5\u5e38\u7528\u54c1\u548c\u5927\u4ef6\u91c7\u8d2d\u6e05\u5355\uff0c\u4ee5\u53ca\u6240\u6709\u5bb6\u5ead\u6210\u5458\u751f\u6d3b\u6d88\u8d39\u8bb0\u5f55\uff0c\u8d1f\u8d23\u533a\u57df\u4e3a";

    const { unmount } = render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms"
                element={
                  <HelperCreateEditDialog
                    existingHelpers={[
                      {
                        actorId: "actor_home_1111",
                        roomId: "room-kitchen",
                        name: "\u5bb6\u5ead\u52a9\u624b",
                        description: `${longPrefix}\u53a8\u623f`,
                        purpose: "reference",
                        archived: false,
                        isAnotherMe: false,
                        canEdit: true,
                        canArchive: true,
                        canWriteMaterials: true,
                        configurationRevision: 1,
                      },
                      {
                        actorId: "actor_home_2222",
                        roomId: "room-living",
                        name: "\u5bb6\u5ead\u52a9\u624b",
                        description: `${longPrefix}\u5ba2\u5385`,
                        purpose: "reference",
                        archived: false,
                        isAnotherMe: false,
                        canEdit: true,
                        canArchive: true,
                        canWriteMaterials: true,
                        configurationRevision: 1,
                      },
                    ]}
                    mode="create"
                    onClose={vi.fn()}
                    tenantId="t-1"
                  />
                }
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(
      screen.getByLabelText("What would you like this helper to do?"),
      {
        target: {
          value: "\u5e2e\u6211\u6574\u7406\u5bb6\u5ead\u52a9\u624b\u6e05\u5355",
        },
      },
    );

    const suggestions = await screen.findByTestId(
      "similar-helpers-suggestions",
    );
    expect(suggestions.textContent).toContain("\u53a8\u623f");
    expect(suggestions.textContent).toContain("\u5ba2\u5385");
    expect(suggestions.textContent).not.toContain("1111");
    expect(suggestions.textContent).not.toContain("2222");
    unmount();

    // Truly identical reuse suggestions: show warning, hide internal ID, do not stage draft silently
    window.localStorage.clear();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms"
                element={
                  <HelperCreateEditDialog
                    accountId="acc-1"
                    existingHelpers={[
                      {
                        actorId: "actor_same_5511",
                        roomId: "room-same-1",
                        name: "\u5bb6\u5ead\u52a9\u624b",
                        description: `${longPrefix}\u53a8\u623f`,
                        purpose: "reference",
                        archived: false,
                        isAnotherMe: false,
                        canEdit: true,
                        canArchive: true,
                        canWriteMaterials: true,
                        configurationRevision: 1,
                      },
                      {
                        actorId: "actor_same_5522",
                        roomId: "room-same-2",
                        name: "\u5bb6\u5ead\u52a9\u624b",
                        description: `${longPrefix}\u53a8\u623f`,
                        purpose: "reference",
                        archived: false,
                        isAnotherMe: false,
                        canEdit: true,
                        canArchive: true,
                        canWriteMaterials: true,
                        configurationRevision: 1,
                      },
                    ]}
                    mode="create"
                    onClose={vi.fn()}
                    tenantId="t-1"
                  />
                }
              />
              <Route
                path="/t/:tenantId/rooms/:roomId/chat"
                element={<LocationEcho />}
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(
      screen.getByLabelText("What would you like this helper to do?"),
      {
        target: {
          value: "\u5e2e\u6211\u6574\u7406\u5bb6\u5ead\u52a9\u624b\u6e05\u5355",
        },
      },
    );

    const ambigSuggestions = await screen.findByTestId(
      "similar-helpers-suggestions",
    );
    expect(ambigSuggestions.textContent).not.toContain("5511");
    expect(ambigSuggestions.textContent).not.toContain("5522");
    expect(screen.getByTestId("reuse-ambiguous-helper-warning")).toBeVisible();

    const buttons = ambigSuggestions.querySelectorAll("button");
    expect(buttons.length).toBe(2);
    fireEvent.click(buttons[0]!);
    expect(
      window.localStorage.getItem(
        "linger.room-composer-draft:acc-1:t-1:room-same-1",
      ),
    ).toBeNull();
  });

  it("renders live 4-line brief preview, enforces required Never redlines, and persists structured ## Never in helper instructions", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      makeReadyComputerResponse(),
    );
    const createdBodies: Array<Record<string, unknown>> = [];
    runtime.server.on("POST", "/v0/tenants/{tenantId}/agents", ({ body }) => {
      createdBodies.push(body as Record<string, unknown>);
      return {
        actor: {
          created_at: "2026-12-15T06:00:00Z",
          display_name: "Weekly Brief",
          id: "actor-never-1",
          kind: "agent",
          tenant_id: "t-1",
        },
        agent_management_id: "mgmt-never-1",
        agent_type: "general",
        configuration_revision: 1,
        direct_room_id: "room-never-1",
      };
    });

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms"
                element={
                  <HelperCreateEditDialog
                    accountId="acc-1"
                    mode="create"
                    onClose={vi.fn()}
                    tenantId="t-1"
                  />
                }
              />
              <Route
                path="/t/:tenantId/rooms/:roomId/chat"
                element={<LocationEcho />}
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/Runs on Studio Mac · GPT-5/)).toBeVisible();
    expect(screen.getByTestId("helper-four-line-preview")).toBeVisible();

    // Unchecking the default Never preset disables submit and shows required guidance.
    const defaultChip = document.querySelector(
      '[data-never-preset="no_external_send"]',
    ) as HTMLButtonElement;
    expect(defaultChip).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(defaultChip);
    expect(screen.getByTestId("helper-never-required-warning")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Create helper" }),
    ).toBeDisabled();

    // Dictating / typing a one-sentence brief with a Never clause populates the 4-line card.
    fireEvent.change(
      screen.getByLabelText("What would you like this helper to do?"),
      {
        target: {
          value:
            "Called Weekly Brief, summarize release progress, deliver Friday 5-line recap, never share draft URLs",
        },
      },
    );

    // Toggle an additional preset chip + add a custom Never boundary.
    const noFabricateChip = document.querySelector(
      '[data-never-preset="no_fabricate_data"]',
    ) as HTMLButtonElement;
    fireEvent.click(noFabricateChip);

    const customInput = screen.getByTestId("helper-never-custom-input");
    // Chinese IME composition Enter must not commit raw pinyin (#1502).
    fireEvent.change(customInput, {
      target: { value: "bu yao fa you jian" },
    });
    fireEvent.keyDown(customInput, { isComposing: true, key: "Enter" });
    expect(customInput).toHaveValue("bu yao fa you jian");

    fireEvent.change(customInput, {
      target: { value: "Never change production files" },
    });
    fireEvent.keyDown(customInput, { key: "Enter" });

    const submitButton = screen.getByRole("button", { name: "Create helper" });
    expect(submitButton).not.toBeDisabled();
    fireEvent.click(submitButton);
    // Same-tick duplicate submit must be blocked by synchronous useRef lock (#1502).
    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(createdBodies).toHaveLength(1);
    });
    const rawInstructions = createdBodies[0]?.instructions;
    const instructions =
      typeof rawInstructions === "string" ? rawInstructions : "";
    expect(instructions).toContain("## Never");
    expect(instructions).not.toContain("bu yao fa you jian");
    expect(instructions).toContain("never share draft URLs");
    expect(instructions).toContain("Never fabricate data, numbers, or sources");
    expect(instructions).toContain("Never change production files");
  });

  it("locks same-tick double-clicks on purpose conversion confirm and tolerates null archived helper names (#1384)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchCount = 0;
    let resolvePatch!: (value: unknown) => void;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      makeReadyComputerResponse(),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [],
    }));
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
      () => ({
        agent_actor_id: "actor-conv-1",
        direct_room_id: "room-conv-1",
        routines: [],
        work_items: [],
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/agents/{agentId}",
      () => {
        patchCount += 1;
        return new Promise((resolve) => {
          resolvePatch = resolve;
        });
      },
    );

    const view = render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
            <HelperCreateEditDialog
              editTarget={{
                actorId: "actor-conv-1",
                configurationRevision: 2,
                description: "Monitor release health daily",
                enabledRoutines: [
                  {
                    id: "rt-1",
                    room_id: "room-conv-1",
                    created_by_actor_id: "actor-human",
                    name: "Daily check",
                    instruction: "Check release health",
                    enabled: true,
                    revision: 1,
                    created_at: "2026-12-10T00:00:00Z",
                    updated_at: "2026-12-10T00:00:00Z",
                  },
                ],
                expectation: "Daily digest at 09:00",
                instructions: "Custom instructions",
                isWorking: false,
                name: "Release Monitor",
                purpose: "ongoing",
              }}
              mode="edit"
              onClose={() => {}}
              tenantId="t-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Ask anytime" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const confirmDialog = await screen.findByTestId(
      "helper-convert-confirm-dialog",
    );
    expect(confirmDialog).toBeVisible();

    const confirmBtn = screen.getByRole("button", {
      name: "Confirm change",
    });
    confirmBtn.click();
    confirmBtn.click();
    await waitFor(() => expect(patchCount).toBe(1));
    resolvePatch({
      actor: {
        id: "actor-conv-1",
        display_name: "Release Monitor",
        kind: "agent",
        tenant_id: "t-1",
      },
      configuration_revision: 3,
    });
    view.unmount();

    // HelperArchivedDialog must not throw when item.name is null
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HelperArchivedDialog
              items={[
                {
                  actorId: "actor-null-name",
                  canRestore: false,
                  description: "Null name helper",
                  name: null as unknown as string,
                  roomId: "room-null",
                },
              ]}
              onClose={() => {}}
              tenantId="t-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "null name" } });
    expect(screen.getByRole("button", { name: "View" })).toBeVisible();
  });

  it("renders localized zh-CN handoff labels (no raw Helper guideline: prefix) and Chinese instructions in Start fresh with experience dialog (#1509)", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = createTestTeamHubRuntime();
      const digest = "b".repeat(64);
      const commitRequests: Array<{
        new_helper?: { instructions?: string };
      }> = [];

      runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
        makeReadyComputerResponse(),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/handoffs/preview",
        ({ body }) => {
          const parsed = body as {
            selected_items?: Array<{
              content: string;
              source_kind?: string;
              title: string;
            }>;
          };
          return {
            candidate_items: [
              {
                candidate_id: "rule_1",
                content: "Slice 03 verified",
                selected_by_default: true,
                source_kind: "helper_rule",
                title: "Helper guideline",
              },
              {
                candidate_id: "mem_1",
                content: "Two rounds completed",
                selected_by_default: false,
                source_kind: "memory_summary",
                title: "Working memory summary",
              },
              {
                candidate_id: "deliv_1",
                content: "All checks green",
                selected_by_default: true,
                source_kind: "deliverable",
                title: "Goal completion summary",
              },
              {
                candidate_id: "note_1",
                content: "Keep checklist concise",
                selected_by_default: true,
                source_kind: "knowledge_note",
                title: "Release Checklist",
              },
            ],
            confirmed_items: parsed.selected_items ?? [],
            isolation_notice: {
              alters_source_helper: false,
              copies_chat_history: false,
              copies_credentials: false,
              copies_routines: false,
            },
            mode: "to_new_helper",
            payload_sha256: digest,
            source_agent_actor_id: "actor-old",
            source_agent_name: "Past Helper",
          };
        },
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/handoffs",
        ({ body }) => {
          commitRequests.push(body as (typeof commitRequests)[number]);
          return {
            direct_room_id: "room-zh-reused",
            handoff: {
              confirmed_payload_sha256: digest,
              created_at: "2026-12-01T00:00:00Z",
              created_knowledge_source_ids: [],
              id: "hof-zh-1",
              items: [],
              mode: "to_new_helper",
              source_agent_actor_id: "actor-old",
              source_agent_name: "Past Helper",
              target_agent_actor_id: "actor-zh-new",
              target_agent_name: "Next Helper",
              tenant_id: "t-1",
            },
            target_agent: {
              actor: {
                created_at: "2026-12-01T00:00:00Z",
                display_name: "Next Helper",
                id: "actor-zh-new",
                kind: "agent",
                tenant_id: "t-1",
              },
              agent_management_id: "mgmt-zh-2",
              agent_type: "general",
              configuration_revision: 1,
            },
          };
        },
      );

      render(
        <QueryClientProvider client={createAppQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/t-1/rooms"]}>
              <Routes>
                <Route
                  path="/t/:tenantId/rooms"
                  element={
                    <HelperCreateEditDialog
                      mode="reuse"
                      onClose={vi.fn()}
                      reuseSource={{
                        actorId: "actor-old",
                        experienceCandidates: [],
                        name: "Past Helper",
                      }}
                      tenantId="t-1"
                    />
                  }
                />
                <Route
                  path="/t/:tenantId/rooms/:roomId/chat"
                  element={<LocationEcho />}
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const ruleCheckbox = await screen.findByLabelText(
        `${zhCN.helpers.handoffSourceHelperRule}\uff1aSlice 03 verified`,
      );
      expect(ruleCheckbox).toBeVisible();
      expect(screen.getByText(zhCN.helpers.changeableHint)).toBeVisible();
      expect(
        screen.getByLabelText(
          `${zhCN.helpers.handoffSourceMemorySummary}\uff1aTwo rounds completed`,
        ),
      ).toBeVisible();
      expect(
        screen.getByLabelText(
          `${zhCN.helpers.handoffSourceGoalSummary}\uff1aAll checks green`,
        ),
      ).toBeVisible();
      expect(
        screen.getByLabelText("Release Checklist\uff1aKeep checklist concise"),
      ).toBeVisible();

      // Must never expose raw backend English built-in labels in zh-CN UI.
      expect(screen.queryByText(/Helper guideline:/i)).toBeNull();
      expect(screen.queryByText(/Working memory summary:/i)).toBeNull();
      expect(screen.queryByText(/Goal completion summary:/i)).toBeNull();

      fireEvent.click(ruleCheckbox);
      fireEvent.change(screen.getByLabelText(zhCN.helpers.intentLabel), {
        target: { value: "New goal task" },
      });
      fireEvent.change(screen.getByLabelText(zhCN.helpers.nicknameLabel), {
        target: { value: "Next Helper" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: zhCN.helpers.reuseCreateSubmit }),
      );

      await waitFor(() => {
        expect(commitRequests).toHaveLength(1);
      });
      const generated = commitRequests[0]?.new_helper?.instructions ?? "";
      expect(generated).toContain(zhCN.helpers.instructionPurposeGoal);
      expect(generated).toContain(
        zhCN.helpers.instructionConfirmedExperienceHeading,
      );
      expect(generated).toContain(
        `- ${zhCN.helpers.handoffSourceHelperRule}\uff1aSlice 03 verified`,
      );
      expect(generated).not.toContain("Focus on completing");
      expect(generated).not.toContain("Confirmed reusable experience:");
      expect(generated).not.toContain("Helper guideline:");
    } finally {
      resetLanguageForTest();
    }
  });
});
