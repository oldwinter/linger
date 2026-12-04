import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { seedTeamMd } from "@/test/teamhub-seed";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { RoomChromeProvider } from "../room-connectivity";
import { CollaborationGraph, CollaborationPanel } from "./collaboration-panel";

describe("Collaboration", () => {
  it("selects an avatar, displays the actual assignment and restores all highlights on empty space", () => {
    const document = structuredClone(seedTeamMd);
    document.members.push({
      name: "Second reviewer",
      actor_id: "reviewer-2",
      receive_from: ["Codex"],
      report_to: ["Codex"],
      role: "Check accessibility.",
    });
    render(<CollaborationGraph actors={[]} document={document} />);
    const graph = screen.getByRole("group", {
      name: "Agent collaboration graph",
    });
    const reviewer = within(graph).getByRole("button", {
      name: "Lev8 GTM · Verifier",
    });
    fireEvent.click(within(reviewer).getByRole("img"));
    expect(reviewer).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(document.members[0]!.role!)).toBeVisible();
    expect(
      within(graph).getByRole("button", { name: "Second reviewer · Verifier" }),
    ).toHaveAttribute("data-faded", "true");
    expect(
      within(graph).getByRole("button", { name: "Codex · Coordinator" }),
    ).not.toHaveAttribute("data-faded");
    const handoffs = screen.getByRole("button", { name: "Handoff" });
    expect(handoffs).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(handoffs);
    expect(reviewer).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(graph.querySelector("svg")!);
    expect(reviewer).toHaveAttribute("aria-pressed", "false");
    expect(graph.querySelectorAll('[data-faded="true"]')).toHaveLength(0);
    expect(handoffs).toHaveAttribute("aria-pressed", "false");
    expect(
      graph.querySelectorAll('[data-relationship="handoff"]'),
    ).toHaveLength(0);
    expect(graph.querySelectorAll('[data-relationship="report"]')).toHaveLength(
      2,
    );
    expect(screen.getByText(document.task_goal)).toBeVisible();
  });

  it("handles missing roles and clears a removed selection when the protocol changes", () => {
    const document = structuredClone(seedTeamMd);
    delete document.members[0]!.role;
    const view = render(<CollaborationGraph actors={[]} document={document} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Lev8 GTM · Verifier" }),
    );
    expect(
      screen.getByText("No responsibility specified in team.md."),
    ).toBeVisible();
    document.members = [
      { ...document.members[0]!, name: "New verifier", actor_id: "new" },
    ];
    view.rerender(<CollaborationGraph actors={[]} document={document} />);
    expect(screen.getByText(document.task_goal)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Lev8 GTM · Verifier" }),
    ).toBeNull();
  });

  it("loads only when opened, refreshes revisions and isolates Room data", async () => {
    const runtime = createTestTeamHubRuntime();
    const read = vi.fn<TestRouteHandler>(() => seedTeamMd);
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", read);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const panel = (hidden: boolean, roomId = "room-a") => (
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CollaborationPanel
            actors={[]}
            hidden={hidden}
            roomId={roomId}
            tenantId="tenant-a"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
    const view = render(panel(true));
    expect(read).not.toHaveBeenCalled();
    view.rerender(panel(false));
    await screen.findByText(seedTeamMd.task_goal);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ params: { roomId: "room-a" } }),
    );
    read.mockReturnValue({
      ...seedTeamMd,
      revision: 2,
      task_goal: "Updated goal",
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Refresh collaboration" }),
      ).toBeEnabled(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh collaboration" }),
    );
    await screen.findByText("Updated goal");
    read.mockReturnValue(teamHubErrorResponse(404, "NOT_FOUND", "Missing"));
    view.rerender(panel(false, "room-b"));
    await screen.findByText("No collaboration plan yet");
    expect(screen.queryByText("Updated goal")).toBeNull();
    client.clear();
  });

  it.each([403, 500])(
    "shows %s as an error instead of an empty team and can retry",
    async (status) => {
      const runtime = createTestTeamHubRuntime();
      const read = vi.fn<TestRouteHandler>(() =>
        teamHubErrorResponse(status, "ERROR", "Unavailable"),
      );
      runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", read);
      const client = new QueryClient();
      render(
        <QueryClientProvider client={client}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CollaborationPanel
              actors={[]}
              hidden={false}
              roomId="room-a"
              tenantId="tenant-a"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      await screen.findByRole("alert");
      expect(screen.queryByText("No collaboration plan yet")).toBeNull();
      read.mockReturnValue(seedTeamMd);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByText(seedTeamMd.task_goal);
      client.clear();
    },
  );

  it("offers empty-state CTAs to draft a collaboration plan or open Room settings to add Agents", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () =>
      teamHubErrorResponse(404, "NOT_FOUND", "Missing"),
    );
    const insertComposerDraft = vi.fn(() => true);
    const onOpenRoomSettings = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoomChromeProvider
            value={{
              focusPanelMessageId: null,
              insertComposerDraft,
              lastAppliedRoomSeq: 0,
              messagePresentations: {},
              openPanelTab: vi.fn(),
              openProfile: vi.fn(),
              recordMessagePresentation: vi.fn(),
              status: "connected",
            }}
          >
            <CollaborationPanel
              actors={[
                {
                  display_name: "Codex",
                  id: "actor-codex",
                  kind: "agent",
                  tenant_id: "tenant-a",
                },
              ]}
              hidden={false}
              onOpenRoomSettings={onOpenRoomSettings}
              roomId="room-empty"
              tenantId="tenant-a"
            />
          </RoomChromeProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("No collaboration plan yet");
    fireEvent.click(
      screen.getByRole("button", { name: "Draft collaboration plan" }),
    );
    expect(insertComposerDraft).toHaveBeenCalledWith(
      expect.stringContaining("team.md"),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Draft added to the chat composer. Send it to start.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Add Agents" }));
    expect(onOpenRoomSettings).toHaveBeenCalledOnce();
    client.clear();
  });

  it("supports WAI-ARIA tablist keyboard navigation (ArrowLeft/ArrowRight/Home/End) and aria-controls/aria-labelledby linkage", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => seedTeamMd);
    runtime.server.on("GET", "/v0/rooms/{roomId}/background-tasks", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      generated_at: "2026-12-04T10:00:00Z",
      counts: { needs_you: 0, waiting: 0, snoozed: 0 },
      decisions: [],
      waiting_work_items: [],
      herdr_terminals: [],
    }));

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CollaborationPanel
            actors={[]}
            hidden={false}
            roomId="room-kb"
            tenantId="tenant-a"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText(seedTeamMd.task_goal);

    const protocolTab = screen.getByRole("tab", { name: "Protocol" });
    const topologyTab = screen.getByRole("tab", { name: "Live topology" });
    const initialPanel = screen.getByRole("tabpanel");

    expect(protocolTab).toHaveAttribute("aria-selected", "true");
    expect(protocolTab).toHaveAttribute("tabIndex", "0");
    expect(topologyTab).toHaveAttribute("aria-selected", "false");
    expect(topologyTab).toHaveAttribute("tabIndex", "-1");
    expect(protocolTab.getAttribute("aria-controls")).toBe(initialPanel.id);
    expect(initialPanel.getAttribute("aria-labelledby")).toBe(protocolTab.id);

    // ArrowRight activates and focuses the Live topology tab.
    protocolTab.focus();
    fireEvent.keyDown(protocolTab, { key: "ArrowRight" });
    expect(topologyTab).toHaveAttribute("aria-selected", "true");
    expect(topologyTab).toHaveAttribute("tabIndex", "0");
    expect(topologyTab).toHaveFocus();
    expect(await screen.findByTestId("live-topology-view")).toBeInTheDocument();
    const topologyPanel = screen.getByRole("tabpanel");
    expect(topologyTab.getAttribute("aria-controls")).toBe(topologyPanel.id);
    expect(topologyPanel.getAttribute("aria-labelledby")).toBe(topologyTab.id);

    // ArrowLeft wraps back to Protocol tab.
    fireEvent.keyDown(topologyTab, { key: "ArrowLeft" });
    expect(protocolTab).toHaveAttribute("aria-selected", "true");
    expect(protocolTab).toHaveFocus();

    // End jumps to Live topology, Home jumps back to Protocol.
    fireEvent.keyDown(protocolTab, { key: "End" });
    expect(topologyTab).toHaveAttribute("aria-selected", "true");
    expect(topologyTab).toHaveFocus();

    fireEvent.keyDown(topologyTab, { key: "Home" });
    expect(protocolTab).toHaveAttribute("aria-selected", "true");
    expect(protocolTab).toHaveFocus();

    client.clear();
  });
});
