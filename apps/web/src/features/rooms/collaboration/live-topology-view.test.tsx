// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { seedTeamMd } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomChromeProvider } from "../room-connectivity";
import { CollaborationPanel } from "../task-sidebar/collaboration-panel";

describe("CollaborationPanel Live Topology View", () => {
  it("switches to Live topology, renders live status and tasks, and opens Agent profile on click", async () => {
    const runtime = createTestTeamHubRuntime();
    const coordinatorId = seedTeamMd.orchestrator.actor_id;
    const verifierId = seedTeamMd.members[0]!.actor_id;

    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => seedTeamMd);
    runtime.server.on("GET", "/v0/rooms/{roomId}/background-tasks", () => ({
      items: [
        {
          id: "bg-task-1",
          title: "Run integration verification",
          requirement: "Check all tests pass.",
          created_at: "2026-12-04T10:00:00Z",
        },
      ],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      generated_at: "2026-12-04T10:00:00Z",
      counts: {
        total: 0,
        decisions: 0,
        waiting_work_items: 0,
        herdr_terminals: 0,
        snoozed: 0,
      },
      decisions: [],
      waiting_work_items: [],
      herdr_terminals: [],
    }));

    const onOpenProfile = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomChromeProvider
            value={{
              focusPanelMessageId: null,
              insertComposerDraft: vi.fn(() => true),
              lastAppliedRoomSeq: 0,
              messagePresentations: {},
              openPanelTab: vi.fn(),
              openProfile: onOpenProfile,
              recordMessagePresentation: vi.fn(),
              status: "connected",
            }}
          >
            <CollaborationPanel
              actors={[
                {
                  id: "actor-human",
                  tenant_id: "tenant-1",
                  kind: "human",
                  display_name: "Alice",
                },
                {
                  id: coordinatorId,
                  tenant_id: "tenant-1",
                  kind: "agent",
                  display_name: "Codex Lead",
                },
                {
                  id: verifierId,
                  tenant_id: "tenant-1",
                  kind: "agent",
                  display_name: "Verifier Bot",
                },
              ]}
              hidden={false}
              onOpenProfile={onOpenProfile}
              roomId="room-1"
              tenantId="tenant-1"
            />
          </RoomChromeProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText(seedTeamMd.task_goal);
    fireEvent.click(screen.getByRole("tab", { name: "Live topology" }));

    await screen.findByTestId("live-topology-view");
    await waitFor(() =>
      expect(screen.getByText("1 working")).toBeInTheDocument(),
    );

    const leadButton = screen.getByRole("button", {
      name: /Codex Lead · Coordinator · Working/i,
    });
    fireEvent.click(leadButton);

    expect(
      screen.getByText("Run integration verification"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open Agent profile" }));
    expect(onOpenProfile).toHaveBeenCalledWith(coordinatorId);

    queryClient.clear();
  });
});
