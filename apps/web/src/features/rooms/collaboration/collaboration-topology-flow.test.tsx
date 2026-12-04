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

describe("CollaborationPanel Live Topology full keyboard, inspection, URL filtering, and zoom flow", () => {
  it("switches via keyboard to Live topology, exercises zoom/fit controls, navigates nodes & neighbor links, filters unsafe URLs, and returns to Protocol", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = "room-topology-e2e";
    const coordinatorId = seedTeamMd.orchestrator.actor_id;

    const multiStageTeamMd = {
      ...seedTeamMd,
      task_goal: "Deliver Wave-9 regression suite across Web and Mobile",
      members: [
        {
          actor_id: "actor-builder",
          name: "Builder",
          receive_from: [seedTeamMd.orchestrator.name],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Implement regression tests and bug fixes.",
        },
        {
          actor_id: "actor-verifier",
          name: "Verifier",
          receive_from: ["Builder"],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Verify CI pipelines and mobile builds.",
        },
        {
          actor_id: "actor-security",
          name: "Security",
          receive_from: ["Verifier"],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Audit external links and sponsor authorization.",
        },
        {
          actor_id: "actor-release",
          name: "Release",
          receive_from: ["Security"],
          report_to: [seedTeamMd.orchestrator.name],
          role: "Merge green PRs and publish artifacts.",
        },
      ],
    };

    const humanSponsor = {
      id: "actor-sponsor",
      tenant_id: tenantId,
      kind: "human" as const,
      display_name: "Alice Sponsor",
    };

    runtime.server
      .on("GET", "/v0/rooms/{roomId}/team-md", () => multiStageTeamMd)
      .on("GET", "/v0/rooms/{roomId}/background-tasks", () => ({
        items: [],
      }))
      .on("GET", "/v0/rooms/{roomId}/run-statuses", () => ({
        items: [
          {
            id: "rs-builder",
            room_id: roomId,
            run_id: "run-builder-1",
            agent: {
              id: "actor-builder",
              display_name: "Builder",
              kind: "agent",
            },
            status: "active",
            replied: false,
            revision: 1,
            created_at: "2026-12-04T10:00:00Z",
            updated_at: "2026-12-04T10:01:00Z",
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [
          {
            id: "wi-builder-1",
            tenant_id: tenantId,
            number: 304,
            kind: "task",
            title: "Stabilize PDF preview tests",
            description: "Eliminate TextLayer async race in CI.",
            referenced_actors: [],
            priority: "high",
            state: "in_progress",
            external_links: [
              {
                kind: "worktree",
                label: "wt/pdf-fix",
                ref: "test/fix-pdf-flake",
              },
              {
                kind: "pr",
                label: "PR #304",
                ref: "oldwinter/linger#304",
                url: "https://github.com/oldwinter/linger/pull/304",
              },
              {
                kind: "url",
                label: "JS Exploit",
                url: "javascript:alert(1)",
              },
              {
                kind: "url",
                label: "Data Payload",
                url: "data:text/html,<script>alert(1)</script>",
              },
              {
                kind: "url",
                label: "File URI",
                url: "file:///etc/passwd",
              },
              {
                kind: "url",
                label: "Hostless URL",
                url: "https:///evil-hostless",
              },
            ],
            version: 1,
            created_by: humanSponsor,
            updated_by: humanSponsor,
            assignees: [
              {
                actor: {
                  id: "actor-builder",
                  tenant_id: tenantId,
                  kind: "agent",
                  display_name: "Builder",
                },
                assigned_by: humanSponsor,
                assigned_at: "2026-12-04T10:00:00Z",
              },
            ],
            explicit_access_grants: [],
            origin_room_id: roomId,
            created_at: "2026-12-04T10:00:00Z",
            updated_at: "2026-12-04T10:01:00Z",
          },
          {
            id: "wi-verifier-1",
            tenant_id: tenantId,
            number: 305,
            kind: "task",
            title: "Wait for Mobile CI",
            description: "Confirm Android APK and iOS builds stay green.",
            referenced_actors: [],
            priority: "medium",
            state: "waiting",
            wait_reason: "Waiting for GitHub Mobile Companion CI",
            external_links: [],
            version: 1,
            created_by: humanSponsor,
            updated_by: humanSponsor,
            assignees: [
              {
                actor: {
                  id: "actor-verifier",
                  tenant_id: tenantId,
                  kind: "agent",
                  display_name: "Verifier",
                },
                assigned_by: humanSponsor,
                assigned_at: "2026-12-04T10:00:00Z",
              },
            ],
            explicit_access_grants: [],
            origin_room_id: roomId,
            created_at: "2026-12-04T10:00:00Z",
            updated_at: "2026-12-04T10:01:00Z",
          },
        ],
        page: { has_more: false },
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        generated_at: "2026-12-04T10:02:00Z",
        counts: { needs_you: 1, waiting: 1, snoozed: 0 },
        decisions: [
          {
            decision_id: "dec-topology-1",
            message_id: "msg-topology-1",
            room_id: roomId,
            room_kind: "room",
            room_name: "Wave-9",
            room_member_decision_allowed: false,
            snoozed: false,
            created_at: "2026-12-04T10:01:00Z",
            card: {
              card_type: "personal_notice",
              decision_id: "dec-topology-1",
              decision_owner: {
                id: humanSponsor.id,
                kind: "human",
                display_name: humanSponsor.display_name,
              },
              intent: "decision_requested",
              kind: "runtime_permission",
              requester: {
                id: coordinatorId,
                kind: "agent",
                display_name: "Codex Lead",
              },
              runtime_permission: {
                input: "gh pr merge 304",
                kind: "code",
                rationale: "Merge verified PR",
                title: "Merge PR #304",
                tool: "run_command",
              },
              status: "pending",
              title: "Merge PR #304",
              version: 1,
            },
          },
        ],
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
                humanSponsor,
                {
                  id: coordinatorId,
                  tenant_id: tenantId,
                  kind: "agent",
                  display_name: "Codex Lead",
                },
                {
                  id: "actor-builder",
                  tenant_id: tenantId,
                  kind: "agent",
                  display_name: "Builder",
                },
                {
                  id: "actor-verifier",
                  tenant_id: tenantId,
                  kind: "agent",
                  display_name: "Verifier",
                },
                {
                  id: "actor-security",
                  tenant_id: tenantId,
                  kind: "agent",
                  display_name: "Security",
                },
                {
                  id: "actor-release",
                  tenant_id: tenantId,
                  kind: "agent",
                  display_name: "Release",
                },
              ]}
              hidden={false}
              onOpenProfile={onOpenProfile}
              roomId={roomId}
              tenantId={tenantId}
            />
          </RoomChromeProvider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Starts on Protocol tab; ArrowRight activates Live topology tab with WAI-ARIA linkage.
    await screen.findByText(multiStageTeamMd.task_goal);
    const protocolTab = screen.getByRole("tab", { name: "Protocol" });
    const topologyTab = screen.getByRole("tab", { name: "Live topology" });
    protocolTab.focus();
    fireEvent.keyDown(protocolTab, { key: "ArrowRight" });
    expect(topologyTab).toHaveAttribute("aria-selected", "true");
    expect(topologyTab).toHaveFocus();

    await screen.findByTestId("live-topology-view");
    await waitFor(() => {
      expect(screen.getByText("1 working")).toBeInTheDocument();
      expect(screen.getByText("1 waiting")).toBeInTheDocument();
      expect(screen.getByText("1 needs you")).toBeInTheDocument();
      expect(screen.getByText("1 worktree")).toBeInTheDocument();
    });

    // 2. Verify zoom/fit/reset controls on wide multi-stage topology.
    expect(
      screen.getByTestId("live-topology-overflow-hint"),
    ).toBeInTheDocument();
    const canvas = screen.getByTestId("live-topology-canvas");
    expect(canvas.getAttribute("data-scale")).toBe("1");

    const fitButton = screen.getByRole("button", {
      name: "Fit topology to width",
    });
    fireEvent.click(fitButton);
    expect(fitButton).toHaveAttribute("aria-pressed", "true");
    const fitScale = Number(canvas.getAttribute("data-scale"));
    expect(fitScale).toBeLessThan(1);

    fireEvent.click(screen.getByRole("button", { name: "Zoom in topology" }));
    const zoomedInScale = Number(canvas.getAttribute("data-scale"));
    expect(zoomedInScale).toBeGreaterThan(fitScale);

    fireEvent.click(screen.getByRole("button", { name: "Zoom out topology" }));
    expect(Number(canvas.getAttribute("data-scale"))).toBeLessThan(
      zoomedInScale,
    );

    const resetButton = screen.getByRole("button", {
      name: "Show topology at 100%",
    });
    fireEvent.click(resetButton);
    expect(canvas.getAttribute("data-scale")).toBe("1");
    expect(resetButton).toHaveAttribute("aria-pressed", "true");

    // 3. Keyboard navigation across nodes + inspector + neighbor jump + safe externalUrl filtering.
    const sponsorButton = screen.getByRole("button", {
      name: /Alice Sponsor · Human sponsor · Needs you/i,
    });
    sponsorButton.focus();
    fireEvent.keyDown(sponsorButton, { key: "ArrowRight" });

    const coordinatorButton = screen.getByRole("button", {
      name: /Codex Lead · Coordinator · Needs you/i,
    });
    expect(coordinatorButton).toHaveAttribute("aria-pressed", "true");
    expect(coordinatorButton).toHaveFocus();

    const inspector = screen.getByTestId("live-topology-inspector");
    expect(within(inspector).getByText("1 pending approval")).toBeVisible();

    fireEvent.click(
      within(inspector).getByRole("button", { name: "Open Agent profile" }),
    );
    expect(onOpenProfile).toHaveBeenCalledWith(coordinatorId);

    // Jump to Builder via neighbor chip in inspector (appears in both receives-from and sends-to).
    fireEvent.click(
      within(inspector).getAllByRole("button", { name: "Inspect Builder" })[0]!,
    );
    const builderButton = screen.getByRole("button", {
      name: /Builder · Room Agent · Working/i,
    });
    expect(builderButton).toHaveAttribute("aria-pressed", "true");
    expect(builderButton).toHaveFocus();

    // Builder inspector shows task, worktree, safe PR link only, and blocks all unsafe URLs.
    expect(
      within(inspector).getByText("Stabilize PDF preview tests"),
    ).toBeVisible();
    expect(within(inspector).getByText("wt/pdf-fix")).toBeVisible();
    const safePrLink = within(inspector).getByRole("link", {
      name: "Open PR #304 in a new tab",
    });
    expect(safePrLink).toHaveAttribute(
      "href",
      "https://github.com/oldwinter/linger/pull/304",
    );
    expect(safePrLink).toHaveAttribute("target", "_blank");
    expect(safePrLink).toHaveAttribute("rel", "noopener noreferrer");

    expect(
      within(inspector).queryByRole("link", { name: /JS Exploit/i }),
    ).toBeNull();
    expect(
      within(inspector).queryByRole("link", { name: /Data Payload/i }),
    ).toBeNull();
    expect(
      within(inspector).queryByRole("link", { name: /File URI/i }),
    ).toBeNull();
    expect(
      within(inspector).queryByRole("link", { name: /Hostless URL/i }),
    ).toBeNull();

    // Pressing Escape on focused node clears inspector selection.
    fireEvent.keyDown(builderButton, { key: "Escape" });
    expect(builderButton).toHaveAttribute("aria-pressed", "false");
    expect(
      within(inspector).getByText(
        "Select any Human or Agent node to inspect live status, delegated tasks, and worktrees.",
      ),
    ).toBeVisible();

    // 4. Keyboard Home on Live topology tab returns cleanly to Protocol view.
    topologyTab.focus();
    fireEvent.keyDown(topologyTab, { key: "Home" });
    expect(protocolTab).toHaveAttribute("aria-selected", "true");
    expect(protocolTab).toHaveFocus();
    expect(screen.queryByTestId("live-topology-view")).toBeNull();

    queryClient.clear();
  });
});
