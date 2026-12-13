import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});
