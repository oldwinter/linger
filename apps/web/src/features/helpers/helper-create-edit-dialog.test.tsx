import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { readRoomComposerDraft } from "@/features/rooms/room-drafts";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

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
    vi.restoreAllMocks();
  });

  it("recommends purpose locally, allows manual override with dynamic follow-up, and creates a real helper", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      makeReadyComputerResponse(),
    );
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
    expect(patchedAgents[0]).toMatchObject({
      helper_purpose: "on_demand_qa",
      pause_routines_on_purpose_change: true,
    });
  });

  it("carries only explicitly checked experience entries in reuse mode", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      makeReadyComputerResponse(),
    );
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

    fireEvent.click(screen.getByRole("button", { name: "Create new helper" }));

    await waitFor(() => {
      expect(commitRequests).toHaveLength(1);
    });
    expect(previewRequests.length).toBeGreaterThanOrEqual(1);
    expect(commitRequests[0]?.mode).toBe("to_new_helper");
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
});
