import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { createAppQueryClient } from "@/app/query-client";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type { HelperProfileSummary } from "./helper-model";
import { HelperSaveSnippetDialog } from "./helper-snippet-saver";

function makeHelper(
  overrides: Partial<HelperProfileSummary> = {},
): HelperProfileSummary {
  return {
    actorId: "actor-1",
    roomId: "room-1",
    name: "Recipe Advisor",
    description: "Family recipes",
    purpose: "reference",
    archived: false,
    isAnotherMe: false,
    canEdit: true,
    canArchive: true,
    canWriteMaterials: true,
    configurationRevision: 1,
    ...overrides,
  };
}

describe("HelperSaveSnippetDialog", () => {
  it("saves a direct note into an authorized active helper via knowledge-sources with provenance", async () => {
    const runtime = createTestTeamHubRuntime();
    const writes: Array<{
      agentId: string;
      content: string;
      provenance_label?: string;
      source_kind: string;
      title: string;
    }> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      ({ body, params }) => {
        const parsed = body as {
          content: string;
          provenance_label?: string;
          source_kind: string;
          title: string;
        };
        writes.push({
          agentId: params.agentId ?? "",
          ...parsed,
        });
        return {
          agent_actor_id: params.agentId ?? "",
          content: parsed.content,
          created_at: "2026-12-01T00:00:00Z",
          id: "ks-1",
          provenance_label: parsed.provenance_label,
          source_kind: parsed.source_kind,
          title: parsed.title,
          updated_at: "2026-12-01T00:00:00Z",
        };
      },
    );
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperSaveSnippetDialog
            draft={{
              content: "Roast sweet potatoes at 200C for 35 minutes",
              initialTopic: "Roast sweet potatoes",
              sourceLabel: "Dinner Chat",
            }}
            helpers={[
              makeHelper({
                actorId: "actor-archived",
                name: "Archived Kitchen",
                archived: true,
              }),
              makeHelper({
                actorId: "actor-readonly",
                name: "Shared Kitchen",
                canWriteMaterials: false,
              }),
              makeHelper({
                actorId: "actor-ref",
                name: "Recipe Advisor",
                purpose: "reference",
              }),
            ]}
            onClose={onClose}
            tenantId="t-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Source: Dinner Chat")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save material" }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      agentId: "actor-ref",
      content: "Roast sweet potatoes at 200C for 35 minutes",
      provenance_label: "Dinner Chat",
      source_kind: "note",
      title: "Roast sweet potatoes",
    });
  });

  it("uses consent-gated from-conversation when saving a selected chat message snippet", async () => {
    const runtime = createTestTeamHubRuntime();
    const requests: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/helpers/from-conversation",
      ({ body }) => {
        requests.push(body);
        return {
          action: "reuse_helper",
          agent: { actor: { id: "actor-ref", display_name: "Recipe Advisor" } },
          direct_room_id: "room-ref",
        };
      },
    );
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperSaveSnippetDialog
            draft={{
              content: "Add ginger at the end for brighter aroma",
              initialTopic: "Ginger tip",
              sourceLabel: "Chef",
              sourceMessageId: "msg-42",
              sourceRoomId: "room-chat",
            }}
            helpers={[makeHelper({ actorId: "actor-ref" })]}
            onClose={onClose}
            tenantId="t-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Save material" }));

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(requests[0]).toMatchObject({
      action: "reuse_helper",
      confirmed: true,
      confirmed_summary: "Add ginger at the end for brighter aroma",
      note_title: "Ginger tip",
      reuse_mode: "add_knowledge_note",
      source_message_ids: ["msg-42"],
      source_room_id: "room-chat",
      target_agent_actor_id: "actor-ref",
    });
  });

  it("shows an explicit error when saving snippet fails", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      () => teamHubErrorResponse(500, "INTERNAL", "Storage unavailable"),
    );

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperSaveSnippetDialog
            draft={{
              content: "Keep receipts in tax folder",
              initialTopic: "Tax receipts",
              sourceLabel: "Owner",
            }}
            helpers={[makeHelper()]}
            onClose={vi.fn()}
            tenantId="t-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Save material" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Storage unavailable",
    );
  });

  it("plans intake via planHelperIntake, requires preview and confirmation, and creates a new helper carrying only the selected snippet", async () => {
    function LocationEcho() {
      const location = useLocation();
      return <div data-testid="snippet-location">{location.pathname}</div>;
    }

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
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
              models: [{ id: "gpt-5", label: "GPT-5" }],
            },
          ],
        },
      ],
    }));

    const intakeRequests: unknown[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/helpers/intake-plan",
      ({ body }) => {
        intakeRequests.push(body);
        return {
          consent_required: true,
          conversation_extracts: [
            {
              author_display_name: "Owner",
              created_at: "2026-12-01T00:00:00Z",
              excerpt: "UNSELECTED_SECRET_TOKEN_FROM_OTHER_CHAT",
              message_id: "msg-99",
            },
          ],
          default_runtime_available: true,
          purpose_options: [
            {
              creates_enabled_routine_by_default: false,
              follow_up_field: "reminder_preference",
              purpose: "ongoing_help",
            },
          ],
          selected_purpose: "ongoing_help",
          similar_helpers: [
            {
              helper: {
                actor_id: "actor-existing",
                name: "Recipe Advisor",
              },
              match_reason: "name_match",
            },
          ],
        };
      },
    );

    const createRequests: Array<Record<string, unknown>> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/helpers/from-conversation",
      ({ body }) => {
        createRequests.push(body as Record<string, unknown>);
        return {
          action: "create_helper",
          agent: {
            actor: {
              id: "actor-created-from-snippet",
              display_name: "Sunday Dinner Coach",
            },
          },
          direct_room_id: "room-created-from-snippet",
        };
      },
    );

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t-1/rooms/room-chat/chat"]}>
            <Routes>
              <Route
                path="/t/:tenantId/rooms/:roomId/chat"
                element={
                  <>
                    <LocationEcho />
                    <HelperSaveSnippetDialog
                      draft={{
                        content:
                          "Confirm vegetarian option before ordering groceries",
                        initialTopic: "Sunday Dinner Coach",
                        sourceLabel: "Family Chat",
                        sourceMessageId: "msg-99",
                        sourceRoomId: "room-chat",
                      }}
                      helpers={[makeHelper({ actorId: "actor-existing" })]}
                      onClose={onClose}
                      tenantId="t-1"
                    />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Switch to Create new helper mode
    fireEvent.click(screen.getByRole("tab", { name: "Create new helper" }));

    // planHelperIntake runs with exact source room + message id
    await waitFor(() => {
      expect(intakeRequests).toHaveLength(1);
    });
    expect(intakeRequests[0]).toMatchObject({
      intent: "Sunday Dinner Coach",
      source_message_ids: ["msg-99"],
      source_room_id: "room-chat",
    });

    // Server-recommended purpose (ongoing_help) and similar helper suggestion appear
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Ongoing help" }),
      ).toHaveAttribute("aria-pressed", "true");
    });
    expect(screen.getByTestId("snippet-similar-helpers")).toHaveTextContent(
      "Use Recipe Advisor instead",
    );

    // Wait for local computer placement summary
    expect(await screen.findByText(/Runs on Studio Mac · GPT-5/)).toBeVisible();

    // First submit opens Preview & Confirmation step — does NOT post yet
    fireEvent.click(
      screen.getByRole("button", { name: "Preview and confirm" }),
    );
    expect(createRequests).toHaveLength(0);
    const preview = screen.getByTestId("helper-snippet-create-preview");
    expect(preview).toHaveTextContent(
      "Confirm vegetarian option before ordering groceries",
    );
    expect(preview).toHaveTextContent(
      "Carries only the confirmed snippet above. Other chat history, permissions, and reminders stay behind.",
    );
    expect(preview.textContent).not.toContain(
      "UNSELECTED_SECRET_TOKEN_FROM_OTHER_CHAT",
    );

    // Explicit confirm creates helper carrying ONLY the confirmed snippet
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm and create helper" }),
    );

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
      action: "create_helper",
      confirmed: true,
      confirmed_summary: "Confirm vegetarian option before ordering groceries",
      helper_purpose: "ongoing_help",
      name: "Sunday Dinner Coach",
      source_message_ids: ["msg-99"],
      source_room_id: "room-chat",
    });
    expect(JSON.stringify(createRequests[0])).not.toContain(
      "UNSELECTED_SECRET_TOKEN_FROM_OTHER_CHAT",
    );
    await waitFor(() => {
      expect(screen.getByTestId("snippet-location")).toHaveTextContent(
        "/t/t-1/rooms/room-created-from-snippet/chat",
      );
    });
  });

  it("never pre-selects a same-name recipient, distinguishes long shared prefixes, and blocks saving into truly indistinguishable helpers", async () => {
    const runtime = createTestTeamHubRuntime();
    const longPrefix =
      "\u8d1f\u8d23\u8bb0\u5f55\u5bb6\u5ead\u65e5\u5e38\u7528\u54c1\u548c\u5927\u4ef6\u91c7\u8d2d\u6e05\u5355\uff0c\u4ee5\u53ca\u6240\u6709\u5bb6\u5ead\u6210\u5458\u751f\u6d3b\u6d88\u8d39\u8bb0\u5f55\uff0c\u8d1f\u8d23\u533a\u57df\u4e3a";
    const writes: string[] = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      ({ params }) => {
        writes.push(params.agentId ?? "");
        return {
          agent_actor_id: params.agentId ?? "",
          content: "ok",
          created_at: "2026-12-01T00:00:00Z",
          id: "ks-1",
          source_kind: "note",
          title: "ok",
          updated_at: "2026-12-01T00:00:00Z",
        };
      },
    );

    const onClose = vi.fn();
    const { unmount } = render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperSaveSnippetDialog
            draft={{
              content:
                "\u5ba2\u5385\u626b\u5730\u673a\u5668\u4eba\u6ee4\u7f51\u6bcf\u4e24\u5468\u66f4\u6362\u4e00\u6b21",
              initialTopic: "\u6ee4\u7f51\u66f4\u6362\u5468\u671f",
              sourceLabel: "\u5bb6\u5ead\u7fa4",
            }}
            helpers={[
              makeHelper({
                actorId: "actor_home_1111",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u53a8\u623f`,
              }),
              makeHelper({
                actorId: "actor_home_2222",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u5ba2\u5385`,
              }),
            ]}
            onClose={onClose}
            tenantId="t-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Must NOT auto-select a same-name helper
    const saveBtn = screen.getByRole("button", { name: "Save material" });
    expect(saveBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("combobox", { name: "Save to helper" }));
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toContain("\u53a8\u623f");
    expect(options[1]!.textContent).toContain("\u5ba2\u5385");
    expect(options[0]!.textContent).not.toContain("1111");
    expect(options[1]!.textContent).not.toContain("2222");

    fireEvent.click(options[1]!);
    expect(saveBtn).not.toBeDisabled();
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledOnce();
    });
    expect(writes).toEqual(["actor_home_2222"]);
    unmount();

    // Truly indistinguishable helpers: never auto-select, block write, never expose internal ID
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HelperSaveSnippetDialog
            draft={{
              content:
                "\u53a8\u623f\u51c0\u6c34\u5668\u6ee4\u82af\u534a\u5e74\u66f4\u6362",
              initialTopic: "\u6ee4\u82af\u5468\u671f",
              sourceLabel: "\u5bb6\u5ead\u7fa4",
            }}
            helpers={[
              makeHelper({
                actorId: "actor_dup_7711",
                roomId: "room-dup-1",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u53a8\u623f`,
              }),
              makeHelper({
                actorId: "actor_dup_7722",
                roomId: "room-dup-2",
                name: "\u5bb6\u5ead\u52a9\u624b",
                purpose: "reference",
                description: `${longPrefix}\u53a8\u623f`,
              }),
            ]}
            onClose={vi.fn()}
            tenantId="t-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const saveBtnBlocked = screen.getByRole("button", {
      name: "Save material",
    });
    expect(saveBtnBlocked).toBeDisabled();
    fireEvent.click(screen.getByRole("combobox", { name: "Save to helper" }));
    const dupOptions = await screen.findAllByRole("option");
    expect(dupOptions[0]!.textContent).not.toContain("7711");
    expect(dupOptions[1]!.textContent).not.toContain("7722");
    fireEvent.click(dupOptions[0]!);

    expect(
      screen.getByTestId("snippet-ambiguous-target-warning"),
    ).toBeVisible();
    expect(saveBtnBlocked).toBeDisabled();
    expect(writes).toEqual(["actor_home_2222"]);
  });

  it("never auto-selects whitespace or NFC/NFD-equivalent same-name helpers and exposes both inspect actions when blocked", async () => {
    const runtime = createTestTeamHubRuntime();
    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HelperSaveSnippetDialog
              defaultTargetActorId="actor_ws_1"
              draft={{
                content: "Keep extra filters in top cabinet",
                initialTopic: "Filters",
                sourceLabel: "Home Chat",
              }}
              helpers={[
                makeHelper({
                  actorId: "actor_ws_1",
                  roomId: "room-ws-1",
                  name: "Caf\u00e9 Guide",
                  purpose: "reference",
                  expectation: undefined,
                  description: "\u6bcf\u5468\u4e94 \u6838\u5bf9",
                }),
                makeHelper({
                  actorId: "actor_ws_2",
                  roomId: "room-ws-2",
                  name: "Cafe\u0301  Guide",
                  purpose: "reference",
                  expectation: undefined,
                  description: "\u6bcf\u5468\u4e94\n\u6838\u5bf9",
                }),
              ]}
              onClose={vi.fn()}
              tenantId="t-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const saveBtn = screen.getByRole("button", { name: "Save material" });
    expect(saveBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("combobox", { name: "Save to helper" }));
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(2);
    fireEvent.click(options[1]!);

    expect(
      screen.getByTestId("snippet-ambiguous-target-warning"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Inspect helper 1" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Inspect helper 2" }),
    ).toBeVisible();
    expect(saveBtn).toBeDisabled();
  });
});
