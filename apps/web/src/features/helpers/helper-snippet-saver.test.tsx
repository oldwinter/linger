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
  it("saves a conversation snippet into an authorized active helper with source attribution", async () => {
    const runtime = createTestTeamHubRuntime();
    const writes: Array<{ agentId: string; memory: string; revision: number }> =
      [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      () => ({
        memory: "### Soup Base\nSimmer ginger and scallions",
        revision: 2,
        summary: "Cooking notes",
      }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
      ({ body, params }) => {
        const parsed = body as { expected_revision: number; memory: string };
        writes.push({
          agentId: params.agentId ?? "",
          memory: parsed.memory,
          revision: parsed.expected_revision,
        });
        return { memory: parsed.memory, revision: 3 };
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
    expect(writes[0]?.agentId).toBe("actor-ref");
    expect(writes[0]?.revision).toBe(2);
    expect(writes[0]?.memory).toContain("### Roast sweet potatoes");
    expect(writes[0]?.memory).toContain(
      "Roast sweet potatoes at 200C for 35 minutes",
    );
    expect(writes[0]?.memory).toContain("Source: Dinner Chat");
  });

  it("shows an explicit error when saving snippet fails", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/memory",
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
