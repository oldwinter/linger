// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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

    // Keyboard navigation moves focus/selection across nodes and Escape clears selection.
    leadButton.focus();
    fireEvent.keyDown(leadButton, { key: "ArrowRight" });
    const verifierButton = screen.getByRole("button", {
      name: /Verifier Bot · Room Agent · Idle/i,
    });
    expect(verifierButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(verifierButton, { key: "Escape" });
    expect(verifierButton).toHaveAttribute("aria-pressed", "false");

    // Edge-kind legend renders alongside status dots.
    expect(screen.getByText("Handoff")).toBeInTheDocument();
    expect(screen.getByText("Report")).toBeInTheDocument();
    expect(screen.getByText("Sponsor")).toBeInTheDocument();

    queryClient.clear();
  });

  it("shows a non-blocking alert with retry when live telemetry fails to load", async () => {
    const runtime = createTestTeamHubRuntime();
    let failWorkItems = true;
    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => seedTeamMd);
    runtime.server.on("GET", "/v0/rooms/{roomId}/background-tasks", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => {
      if (failWorkItems) {
        return new Response(JSON.stringify({ message: "timeout" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return { items: [], page: { has_more: false } };
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      generated_at: "2026-12-04T10:00:00Z",
      counts: { needs_you: 0, waiting: 0, snoozed: 0 },
      decisions: [],
      waiting_work_items: [],
      herdr_terminals: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <CollaborationPanel
            actors={[
              {
                id: seedTeamMd.orchestrator.actor_id,
                tenant_id: "tenant-1",
                kind: "agent",
                display_name: "Codex Lead",
              },
            ]}
            hidden={false}
            roomId="room-1"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText(seedTeamMd.task_goal);
    fireEvent.click(screen.getByRole("tab", { name: "Live topology" }));
    expect(
      await screen.findByText(
        "Live task or approval overlay could not be refreshed.",
      ),
    ).toBeInTheDocument();

    failWorkItems = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        screen.queryByText(
          "Live task or approval overlay could not be refreshed.",
        ),
      ).not.toBeInTheDocument(),
    );

    queryClient.clear();
  });

  it("renders safe http(s) task externalUrl chips (blocking javascript:) and provides zoom, fit-to-width, and overflow indicators for large topologies", async () => {
    const runtime = createTestTeamHubRuntime();
    const coordinatorId = seedTeamMd.orchestrator.actor_id;
    const largeTeamMd = {
      ...seedTeamMd,
      members: [
        {
          actor_id: "agent-a",
          name: "Agent A",
          receive_from: [seedTeamMd.orchestrator.name],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Stage 1",
        },
        {
          actor_id: "agent-b",
          name: "Agent B",
          receive_from: ["Agent A"],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Stage 2",
        },
        {
          actor_id: "agent-c",
          name: "Agent C",
          receive_from: ["Agent B"],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Stage 3",
        },
        {
          actor_id: "agent-d",
          name: "Agent D",
          receive_from: ["Agent C"],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Stage 4",
        },
      ],
    };

    runtime.server.on("GET", "/v0/rooms/{roomId}/team-md", () => largeTeamMd);
    runtime.server.on("GET", "/v0/rooms/{roomId}/background-tasks", () => ({
      items: [],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: [
        {
          id: "wi-ext-1",
          tenant_id: "tenant-1",
          number: 289,
          kind: "task",
          title: "Ship topology fixes",
          description: "Inspect PR links",
          referenced_actors: [],
          priority: "high",
          state: "in_progress",
          external_links: [
            {
              kind: "worktree",
              label: "wt/topology",
              ref: "fix/topology",
            },
            {
              kind: "pr",
              label: "PR #289",
              ref: "oldwinter/linger#289",
              url: "https://github.com/oldwinter/linger/pull/289",
            },
            {
              kind: "url",
              label: "Unsafe link",
              url: "javascript:alert(1)",
            },
          ],
          version: 1,
          created_by: {
            id: "actor-human",
            tenant_id: "tenant-1",
            kind: "human",
            display_name: "Alice",
          },
          updated_by: {
            id: "actor-human",
            tenant_id: "tenant-1",
            kind: "human",
            display_name: "Alice",
          },
          assignees: [
            {
              actor: {
                id: coordinatorId,
                tenant_id: "tenant-1",
                kind: "agent",
                display_name: "Codex Lead",
              },
              assigned_by: {
                id: "actor-human",
                tenant_id: "tenant-1",
                kind: "human",
                display_name: "Alice",
              },
              assigned_at: "2026-12-04T10:00:00Z",
            },
          ],
          explicit_access_grants: [],
          origin_room_id: "room-1",
          created_at: "2026-12-04T10:00:00Z",
          updated_at: "2026-12-04T10:01:00Z",
        },
      ],
      page: { has_more: false },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      generated_at: "2026-12-04T10:00:00Z",
      counts: { needs_you: 0, waiting: 0, snoozed: 0 },
      decisions: [],
      waiting_work_items: [],
      herdr_terminals: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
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
                id: "agent-a",
                tenant_id: "tenant-1",
                kind: "agent",
                display_name: "Agent A",
              },
              {
                id: "agent-b",
                tenant_id: "tenant-1",
                kind: "agent",
                display_name: "Agent B",
              },
              {
                id: "agent-c",
                tenant_id: "tenant-1",
                kind: "agent",
                display_name: "Agent C",
              },
              {
                id: "agent-d",
                tenant_id: "tenant-1",
                kind: "agent",
                display_name: "Agent D",
              },
            ]}
            hidden={false}
            roomId="room-1"
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText(seedTeamMd.task_goal);
    fireEvent.click(screen.getByRole("tab", { name: "Live topology" }));
    await screen.findByTestId("live-topology-view");

    // Large 6-column topology overflows the default narrow 380px viewport and shows scroll affordance.
    expect(
      screen.getByTestId("live-topology-overflow-hint"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("live-topology-overflow-right"),
    ).toBeInTheDocument();

    // Fit to width scales the canvas down.
    const fitButton = screen.getByRole("button", {
      name: "Fit topology to width",
    });
    expect(fitButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(fitButton);
    expect(fitButton).toHaveAttribute("aria-pressed", "true");
    const canvas = screen.getByTestId("live-topology-canvas");
    expect(Number(canvas.getAttribute("data-scale"))).toBeLessThan(1);

    // Clicking 100% returns to actual scale, and Zoom Out reduces scale.
    fireEvent.click(
      screen.getByRole("button", { name: "Show topology at 100%" }),
    );
    expect(canvas.getAttribute("data-scale")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Zoom out topology" }));
    expect(Number(canvas.getAttribute("data-scale"))).toBeLessThan(1);

    // Selecting the coordinator node renders the safe PR external link and blocks javascript: URLs.
    const leadButton = screen.getByRole("button", {
      name: /Codex Lead · Coordinator · Working/i,
    });
    fireEvent.click(leadButton);

    const prLink = await screen.findByRole("link", {
      name: "Open PR #289 in a new tab",
    });
    expect(prLink).toHaveAttribute(
      "href",
      "https://github.com/oldwinter/linger/pull/289",
    );
    expect(prLink).toHaveAttribute("target", "_blank");
    expect(prLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("link", { name: /Unsafe link/i })).toBeNull();

    queryClient.clear();
  });

  it("avoids recomputing topology layout on scroll/zoom/selection and disconnects ResizeObserver on unmount", async () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe;
        disconnect = disconnect;
        unobserve = vi.fn();
      },
    );

    const model = await import("./live-topology-model");
    const buildSpy = vi.spyOn(model, "buildLiveTopologyGraph");
    const { LiveTopologyView } = await import("./live-topology-view");
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/background-tasks", () => ({
      items: [],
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

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const actors = [
      {
        id: seedTeamMd.orchestrator.actor_id,
        tenant_id: "tenant-1",
        kind: "agent" as const,
        display_name: "Codex Lead",
      },
    ];

    try {
      const { container, unmount } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveTopologyView
              actors={actors}
              document={seedTeamMd}
              hidden={false}
              roomId="room-1"
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(observe).toHaveBeenCalledTimes(1);
        expect(queryClient.isFetching()).toBe(0);
      });
      const initialCalls = buildSpy.mock.calls.length;

      // Repeated scroll events, zoom toggles, and node selection must not rebuild the graph.
      const view = within(container);
      const scroller = view.getByRole("group", {
        name: "Live multi-agent collaboration topology",
      });
      for (let i = 0; i < 5; i += 1) {
        fireEvent.scroll(scroller);
      }
      fireEvent.click(view.getByRole("button", { name: "Zoom out topology" }));
      fireEvent.click(
        view.getByRole("button", { name: /Codex Lead · Coordinator/i }),
      );
      expect(buildSpy.mock.calls.length).toBe(initialCalls);

      unmount();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      buildSpy.mockRestore();
      queryClient.clear();
      vi.unstubAllGlobals();
    }
  });
});
