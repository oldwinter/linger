import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { resetComposerAttachmentDraftsForTest } from "../../chat/composer-attachment-drafts";
import { InterfaceContext } from "../../interface-mode/workspace-context";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../../use-room-activity";
import { ActionCenterDrawer } from "../action-center-drawer";
import { LiveCenterPanel } from "../live-center-panel";
import { resetActivityPopoverDraftsForTest } from "./activity-popover-drafts";

function LocationEcho() {
  const location = useLocation();
  return (
    <div data-testid="current-location">
      {location.pathname}
      {location.search}
    </div>
  );
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
    writable: true,
  });
}

function buildFixture() {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const ownerActor = runtime.seed.identity.actors[0]!;
  const researchActor = {
    display_name: "Research Helper",
    id: "actor-research",
    kind: "agent" as const,
    tenant_id: tenantId,
  };
  const opsActor = {
    display_name: "Ops Helper",
    id: "actor-ops",
    kind: "agent" as const,
    tenant_id: tenantId,
  };

  const rooms: TeamHubRoomListItem[] = [
    {
      created_at: "2026-12-01T00:00:00Z",
      created_by: ownerActor,
      id: "room-active",
      kind: "room",
      latest_room_seq: 5,
      name: "Q4 Planning",
      read_through_room_seq: 5,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-12T10:00:00Z",
    },
    {
      created_at: "2026-12-01T00:00:00Z",
      created_by: ownerActor,
      direct_peer: researchActor,
      id: "room-research",
      kind: "direct",
      latest_room_seq: 10,
      name: "Research Helper",
      read_through_room_seq: 10,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-12T11:00:00Z",
    },
    {
      created_at: "2026-12-01T00:00:00Z",
      created_by: ownerActor,
      direct_peer: opsActor,
      id: "room-ops",
      kind: "direct",
      latest_room_seq: 12,
      name: "Ops Helper",
      read_through_room_seq: 11,
      tenant_id: tenantId,
      unread_mention_count: 1,
      unread_message_count: 1,
      updated_at: "2026-12-12T11:30:00Z",
    },
    {
      created_at: "2026-12-01T00:00:00Z",
      created_by: ownerActor,
      id: "room-work-41",
      kind: "room",
      latest_room_seq: 3,
      name: "Backup Audit",
      read_through_room_seq: 3,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-12-12T11:45:00Z",
    },
  ];

  const workItems: TeamHubWorkItem[] = [
    {
      assignees: [
        {
          actor: researchActor,
          assigned_at: "2026-12-12T09:00:00Z",
          assigned_by: ownerActor,
        },
      ],
      created_at: "2026-12-12T09:00:00Z",
      created_by: ownerActor,
      description: "### Goal\n\nPrepare **launch comparison** summary.",
      explicit_access_grants: [],
      external_links: [
        {
          kind: "pr",
          label: "PR #1900",
          url: "https://github.com/oldwinter/linger/pull/1900",
        },
      ],
      id: "wi-42",
      kind: "issue",
      number: 42,
      origin_message_id: "msg-origin-42",
      origin_room_id: "room-research",
      origin_room_name: "Research Helper",
      priority: "high",
      referenced_actors: [],
      state: "waiting",
      tenant_id: tenantId,
      title: "Launch comparison outline",
      updated_at: "2026-12-12T11:30:00Z",
      updated_by: researchActor,
      version: 2,
      wait_reason: "Waiting for angle selection",
    },
    {
      assignees: [
        {
          actor: opsActor,
          assigned_at: "2026-12-12T10:00:00Z",
          assigned_by: ownerActor,
        },
      ],
      created_at: "2026-12-12T10:00:00Z",
      created_by: ownerActor,
      description: "Verify backup archive hashes.",
      explicit_access_grants: [],
      external_links: [],
      id: "wi-41",
      kind: "task",
      number: 41,
      origin_room_id: "room-ops",
      origin_room_name: "Ops Helper",
      priority: "medium",
      referenced_actors: [],
      state: "in_progress",
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 2,
        execution_updated_at: "2026-12-12T11:45:00Z",
        generation: 1,
        pending_control: false,
        status: "running",
      },
      tenant_id: tenantId,
      title: "Verify backup integrity",
      updated_at: "2026-12-12T11:45:00Z",
      updated_by: opsActor,
      version: 3,
      work_room_id: "room-work-41",
    },
    {
      assignees: [
        {
          actor: researchActor,
          assigned_at: "2026-12-12T08:00:00Z",
          assigned_by: ownerActor,
        },
      ],
      created_at: "2026-12-12T08:00:00Z",
      created_by: ownerActor,
      description: "Done earlier.",
      explicit_access_grants: [],
      external_links: [],
      id: "wi-40",
      kind: "issue",
      number: 40,
      origin_room_id: "room-research",
      origin_room_name: "Research Helper",
      priority: "low",
      referenced_actors: [],
      resolution: "completed",
      state: "resolved",
      tenant_id: tenantId,
      title: "Monthly billing check",
      updated_at: "2026-12-12T08:30:00Z",
      updated_by: researchActor,
      version: 4,
    },
  ];

  const standaloneDecision: TeamHubNeedsYouDecisionItem = {
    card: {
      card_type: "personal_notice",
      decision_id: "dec-standalone",
      decision_owner: {
        display_name: ownerActor.display_name,
        id: ownerActor.id,
        kind: "human" as const,
      },
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "q1",
            input: "radio",
            options: [
              { id: "opt-a", label: "Send full brief" },
              { id: "opt-b", label: "Summary only" },
            ],
            prompt: "How should we share the evening check?",
          },
        ],
      },
      requester: opsActor,
      status: "pending",
      title: "Confirm evening brief scope",
      version: 1,
    },
    created_at: "2026-12-12T11:10:00Z",
    decision_id: "dec-standalone",
    message_id: "msg-ops-dec",
    room_id: "room-ops",
    room_kind: "direct",
    room_member_decision_allowed: true,
    room_name: "Ops Helper",
    snoozed: false,
  };

  const trackingItem: TeamHubNeedsYouTrackingItem = {
    content: "Share demo video link before Thursday review",
    created_at: "2026-12-11T10:00:00Z",
    due_at: "2026-12-12T10:00:00Z",
    due_text: "Today 18:00",
    id: "track-1",
    kind: "todo",
    overdue: true,
    snoozed: false,
    source_ref: "teamhub://rooms/room-research/messages/msg-origin-42",
    updated_at: "2026-12-12T10:00:00Z",
  };

  const failedRun: TenantFailedRoomRun = {
    agent_actor_id: opsActor.id,
    agent_display_name: "Ops Helper",
    attempt_count: 2,
    event_ordinal: 1,
    failed_at: "2026-12-12T11:40:00Z",
    failure: {
      code: "rate_limited",
    },
    latest_activity: "searching",
    room_id: "room-ops",
    run_id: "run-failed-1",
    status_room_id: "room-ops",
  };

  const runningTask: TenantRunningTask = {
    assignee_agent_id: opsActor.id,
    assignee_name: "Ops Helper",
    latest_summary: "4 of 5 snapshot batches verified",
    origin_room_id: "room-ops",
    started_at: "2026-12-12T11:40:00Z",
    status: "running",
    task_id: "task-standalone-bg",
    title: "Background log scan",
    work_item_id: "",
  };

  const routines: TeamHubRoutine[] = [
    {
      cadence: { hour: 9, kind: "daily", minute: 0, timezone: "UTC" },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: ownerActor.id,
      enabled: true,
      id: "rt-morning",
      instruction: "Summarize yesterday highlights.",
      name: "Daily morning brief",
      next_run_at: "2026-12-13T09:00:00Z",
      revision: 2,
      room_id: "room-research",
      tenant_id: tenantId,
      updated_at: "2026-12-12T09:00:00Z",
    } as TeamHubRoutine,
    {
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: ownerActor.id,
      enabled: true,
      id: "rt-listener",
      instruction: "Watch urgent inbox messages.",
      listener: { app: "gmail" },
      name: "Urgent inbox watch",
      revision: 1,
      room_id: "room-ops",
      tenant_id: tenantId,
      updated_at: "2026-12-12T09:00:00Z",
    } as TeamHubRoutine,
  ];

  const postedMessages: Array<{
    body: Record<string, unknown>;
    roomId: string;
  }> = [];
  const postedComments: Array<{
    body: Record<string, unknown>;
    workItemId: string;
  }> = [];
  const transitions: Array<{
    body: Record<string, unknown>;
    workItemId: string;
  }> = [];
  const resumedRuns: Array<{ roomId: string; runId: string }> = [];
  const trackingActs: Array<{
    body: Record<string, unknown>;
    trackingItemId: string;
  }> = [];
  const markReadRooms: string[] = [];

  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
      items: workItems,
      page: { has_more: false },
    }))
    .on("GET", "/v0/work-items/{workItemId}", ({ params }) => {
      return workItems.find((item) => item.id === params.workItemId)!;
    })
    .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
      items: [],
      page: { has_more: false },
    }))
    .on("POST", "/v0/work-items/{workItemId}/comments", ({ body, params }) => {
      const payload = (body ?? {}) as Record<string, unknown>;
      const commentText = typeof payload.body === "string" ? payload.body : "";
      postedComments.push({
        body: payload,
        workItemId: params.workItemId!,
      });
      return {
        author: ownerActor,
        body: commentText,
        created_at: "2026-12-12T12:00:00Z",
        id: `cmt-${postedComments.length}`,
        segments: [{ content: commentText, type: "text" }],
        tenant_id: tenantId,
        updated_at: "2026-12-12T12:00:00Z",
        version: 1,
        work_item_id: params.workItemId!,
      };
    })
    .on(
      "POST",
      "/v0/work-items/{workItemId}/transitions",
      ({ body, params }) => {
        const payload = (body ?? {}) as Record<string, unknown>;
        transitions.push({ body: payload, workItemId: params.workItemId! });
        const item = workItems.find((w) => w.id === params.workItemId)!;
        return {
          ...item,
          resolution: payload.resolution,
          state: payload.state,
          version: item.version + 1,
        };
      },
    )
    .on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => ({
      items: [
        {
          author: params.roomId === "room-ops" ? opsActor : researchActor,
          created_at: "2026-12-12T11:00:00Z",
          id: params.roomId === "room-ops" ? "msg-ops-dec" : "msg-origin-42",
          message_kind: "conversation",
          raw_message:
            params.roomId === "room-ops"
              ? "Evening check ready to share."
              : "Initial comparison draft ready.",
          room_id: params.roomId!,
          room_seq: 1,
          segments: [
            {
              content:
                params.roomId === "room-ops"
                  ? "Evening check ready to share."
                  : "Initial comparison draft ready.",
              type: "text",
            },
          ],
          tenant_id: tenantId,
        },
      ],
      page: { has_more: false },
      snapshot_room_seq: 1,
    }))
    .on("POST", "/v0/rooms/{roomId}/messages", ({ body, params }) => {
      const payload = (body ?? {}) as Record<string, unknown>;
      const rawMessage =
        typeof payload.raw_message === "string" ? payload.raw_message : "";
      postedMessages.push({ body: payload, roomId: params.roomId! });
      return {
        author: ownerActor,
        created_at: "2026-12-12T12:00:00Z",
        id: `msg-posted-${postedMessages.length}`,
        message_kind: "conversation",
        raw_message: rawMessage,
        room_id: params.roomId!,
        room_seq: 99,
        segments: [{ content: rawMessage, type: "text" }],
        tenant_id: tenantId,
      };
    })
    .on("POST", "/v1/rooms/{roomId}/runs/{runId}/resume", ({ params }) => {
      resumedRuns.push({ roomId: params.roomId!, runId: params.runId! });
      return { resumed: true, status: "running" };
    })
    .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: { needs_you: 2, snoozed: 0, waiting: 1 },
      decisions: [standaloneDecision],
      due_tracking_items: [trackingItem],
      generated_at: "2026-12-12T12:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    }))
    .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
      items: [
        {
          can_mute: false,
          category: "due_followup",
          created_at: "2026-12-12T10:00:00Z",
          fact: trackingItem.content,
          id: "ah-track-1",
          priority: "high",
          source: "due_followup",
          tracking_item: {
            kind: "todo",
            revision: 3,
            tracking_item_id: trackingItem.id,
          },
          verb_kind: "archive_done",
        },
      ],
      muted_rules: [],
    }))
    .on(
      "POST",
      "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
      ({ body, params }) => {
        const payload = (body ?? {}) as Record<string, unknown>;
        trackingActs.push({
          body: payload,
          trackingItemId: params.trackingItemId!,
        });
        return {
          revision: 4,
          status: payload.action === "complete" ? "completed" : "open",
          tracking_item_id: params.trackingItemId!,
        };
      },
    )
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        { actor: researchActor, created_by: ownerActor },
        { actor: opsActor, created_by: ownerActor },
      ],
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
      items: routines,
      page: { has_more: false },
    }))
    .on("GET", "/v0/routines/{routineId}/runs", ({ params }) => ({
      items: [
        {
          finished_at: "2026-12-12T09:00:25Z",
          id: `run-${params.routineId}`,
          room_id: "room-research",
          routine_id: params.routineId!,
          started_at: "2026-12-12T09:00:00Z",
          status: "succeeded",
          summary: "Delivered morning highlights cleanly.",
          tenant_id: tenantId,
          trigger_kind:
            params.routineId === "rt-listener" ? "app_listener" : "scheduled",
          updated_at: "2026-12-12T09:00:25Z",
        },
      ],
      page: { has_more: false },
    }))
    .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
      enabled: true,
      interval_minutes: 60,
      last_status: "idle",
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
      ({ params }) => ({
        items:
          params.agentId === researchActor.id
            ? [
                {
                  created_at: "2026-12-12T10:00:00Z",
                  id: "sug-faq",
                  status: "open",
                  summary: "Compile customer interview FAQ.",
                  title: "Build Q4 customer FAQ",
                },
              ]
            : [],
        page: { has_more: false },
      }),
    )
    .on("GET", "/v0/tasks/{taskId}/execution", ({ params }) => ({
      execution: null,
      task_id: params.taskId!,
      work_room_id: "room-work-41",
    }))
    .on("GET", "/v0/tasks/{taskId}/conversation", () => ({
      cards: [],
      inputs: [],
    }))
    .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
      items: [],
      page: { has_more: false },
    }));

  return {
    failedRun,
    markReadRooms,
    ownerActor,
    postedComments,
    postedMessages,
    resumedRuns,
    rooms,
    routines,
    runningTask,
    runtime,
    tenantId,
    trackingActs,
    transitions,
  };
}

describe("Activity Center Interactive Popover (Phase 1)", () => {
  beforeEach(() => {
    setViewportWidth(1280);
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
  });

  afterEach(async () => {
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    await setLanguage("en");
  });

  it("opens all 6 item categories in-place without navigating away, preserves unsent drafts across seamless left-list switching, and supports Cmd/Ctrl+Click direct jump", async () => {
    const fx = buildFixture();
    const onNavigate = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fx.runtime}>
          <MemoryRouter
            initialEntries={[`/t/${fx.tenantId}/rooms/room-active/chat`]}
          >
            <Routes>
              <Route
                element={
                  <>
                    <LiveCenterPanel
                      activeRoomId="room-active"
                      currentActorId={fx.ownerActor.id}
                      failedRoomIds={["room-ops"]}
                      failedRoomsByRoomId={
                        new Map([["room-ops", fx.failedRun]])
                      }
                      mode="sidebar"
                      onNavigate={onNavigate}
                      rooms={fx.rooms}
                      runningRoomIds={["room-research"]}
                      runningTasks={[fx.runningTask]}
                      tenantId={fx.tenantId}
                    />
                    <LocationEcho />
                  </>
                }
                path="*"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const workItemRow = await screen.findByTestId(
      "live-center-work-item-wi-42",
    );

    // PR #1912 hover action tray remains intact
    expect(
      screen.getByTestId("live-center-work-item-actions-wi-42"),
    ).toBeInTheDocument();

    // 1. Click Work Item #42 -> opens anchored floating popover beside Live Center
    fireEvent.click(within(workItemRow).getByText("Launch comparison outline"));
    const popover = await screen.findByTestId("activity-popover-panel");
    expect(popover).toHaveAttribute("data-popover-mode", "anchored");
    expect(screen.getByTestId("activity-popover-backdrop")).toHaveAttribute(
      "data-popover-backdrop",
      "anchored",
    );
    expect(screen.getByTestId("live-center-feed")).toBeVisible();
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${fx.tenantId}/rooms/room-active/chat`,
    );
    expect(onNavigate).not.toHaveBeenCalled();

    // Type an unsent draft into Work Item #42
    const input = await within(popover).findByTestId("activity-popover-input");
    fireEvent.change(input, {
      target: { value: "Keep efficiency angle first." },
    });

    // 2. Click Failed Run directly on left list -> seamless in-place switch while preserving draft!
    const failedRow = screen.getByTestId("live-center-attention-room-room-ops");
    fireEvent.click(within(failedRow).getByText("Ops Helper"));
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-attention-view"),
      ).toBeVisible(),
    );
    // Work Item #42 row shows draft badge
    expect(
      within(workItemRow).getByTestId("live-center-row-draft"),
    ).toBeVisible();

    // Retry failed run in-place
    fireEvent.click(screen.getByTestId("activity-popover-retry-run"));
    await waitFor(() =>
      expect(fx.resumedRuns).toEqual([
        { roomId: "room-ops", runId: "run-failed-1" },
      ]),
    );

    // 3. Click Standalone Decision -> opens decision view with surrounding context
    const decisionRow = screen.getByTestId(
      "live-center-decision-dec-standalone",
    );
    fireEvent.click(within(decisionRow).getByText("Ops Helper"));
    expect(
      await screen.findByTestId("activity-popover-decision-view"),
    ).toBeVisible();

    // 4. Click Active Room Run -> opens active room view with Queue / Steer toggle
    const activeRoomRow = screen.getByTestId(
      "live-center-active-room-room-research",
    );
    fireEvent.click(within(activeRoomRow).getByText("Research Helper"));
    expect(
      await screen.findByTestId("activity-popover-active-room-view"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("activity-popover-mode-steer"));
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Focus on Q4 launch metrics" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() =>
      expect(fx.postedMessages).toContainEqual(
        expect.objectContaining({
          body: expect.objectContaining({
            delivery_mode: "steer",
            raw_message: "Focus on Q4 launch metrics",
          }),
          roomId: "room-research",
        }),
      ),
    );

    // 5. Click Running Background Task -> opens running task view
    const runningTaskRow = screen.getByTestId(
      "live-center-running-task-task-standalone-bg",
    );
    fireEvent.click(within(runningTaskRow).getByText("Background log scan"));
    expect(
      await screen.findByTestId("activity-popover-running-task-view"),
    ).toBeVisible();

    // 6. Click Due Tracking Item -> opens tracking view and executes Mark done with revision
    const trackingRow = screen.getByTestId("live-center-tracking-track-1");
    fireEvent.click(
      within(trackingRow).getByText(
        "Share demo video link before Thursday review",
      ),
    );
    expect(
      await screen.findByTestId("activity-popover-tracking-view"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() =>
      expect(fx.trackingActs).toEqual([
        {
          body: { action: "complete", expected_revision: 3 },
          trackingItemId: "track-1",
        },
      ]),
    );

    // 7. Open Schedule view via Filter popover -> click App Listener automation + Suggestion
    fireEvent.click(screen.getByTestId("live-center-filter-button"));
    fireEvent.click(screen.getByTestId("live-center-filter-view-schedule"));
    const listenerRow = await screen.findByTestId(
      "live-center-routine-rt-listener",
    );
    fireEvent.click(within(listenerRow).getByText("Urgent inbox watch"));
    expect(
      await screen.findByTestId("activity-popover-routine-view"),
    ).toBeVisible();
    expect(
      await screen.findByText("Delivered morning highlights cleanly."),
    ).toBeVisible();

    const suggestionRow = await screen.findByTestId(
      "live-center-suggestion-sug-faq",
    );
    fireEvent.click(within(suggestionRow).getByText("Build Q4 customer FAQ"));
    expect(
      await screen.findByTestId("activity-popover-suggestion-view"),
    ).toBeVisible();

    // 8. Switch back to All tab and verify Work Item #42 draft survived intact + Escape closes with toast
    fireEvent.click(screen.getByTestId("live-center-tab-all"));
    fireEvent.click(
      within(
        await screen.findByTestId("live-center-work-item-wi-42"),
      ).getByText("Launch comparison outline"),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId<HTMLTextAreaElement>("activity-popover-input").value,
      ).toBe("Keep efficiency angle first."),
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("activity-popover-panel")).toBeNull();
    expect(
      getToastsSnapshot().some((toast) => toast.message === "Draft saved"),
    ).toBe(true);

    // Still on original active chat!
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${fx.tenantId}/rooms/room-active/chat`,
    );

    // 9. Cmd+Click on Work Item #42 jumps directly without opening popover
    const rowButton = within(
      screen.getByTestId("live-center-work-item-wi-42"),
    ).getByRole("button", { name: "Open #42 Launch comparison outline" });
    fireEvent.click(rowButton, { metaKey: true });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${fx.tenantId}/rooms/room-research/chat?message=msg-origin-42`,
    );
  });

  it("defaults Work Item composer to waking linked chat (origin_room_id / work_room_id), switches to Work Item comment on Note only, and reopens ordinary resolved items via open", async () => {
    const fx = buildFixture();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fx.runtime}>
          <MemoryRouter
            initialEntries={[`/t/${fx.tenantId}/rooms/room-active/chat`]}
          >
            <LiveCenterPanel
              activeRoomId="room-active"
              currentActorId={fx.ownerActor.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={fx.rooms}
              runningRoomIds={[]}
              tenantId={fx.tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Ordinary Work Item #42 default send -> wakes origin_room_id with context_message_ids
    fireEvent.click(await screen.findByText("Launch comparison outline"));
    const input = await screen.findByTestId("activity-popover-input");
    fireEvent.change(input, { target: { value: "Proceed with option 1" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });

    await waitFor(() =>
      expect(fx.postedMessages).toContainEqual(
        expect.objectContaining({
          body: expect.objectContaining({
            context_message_ids: ["msg-origin-42"],
            raw_message: "Proceed with option 1",
          }),
          roomId: "room-research",
        }),
      ),
    );
    expect(fx.postedComments).toHaveLength(0);

    // 2. Toggle "Note only" -> saves Work Item comment without posting to Room
    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Private checklist note" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));

    await waitFor(() =>
      expect(fx.postedComments).toContainEqual(
        expect.objectContaining({
          body: expect.objectContaining({ body: "Private checklist note" }),
          workItemId: "wi-42",
        }),
      ),
    );

    // 3. Running managed Task #41 default send -> targets work_room_id directly
    fireEvent.click(screen.getByText("Verify backup integrity"));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        "work_item:wi-41",
      ),
    );
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Also verify batch 5 checksum" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));

    await waitFor(() =>
      expect(fx.postedMessages).toContainEqual(
        expect.objectContaining({
          roomId: "room-work-41",
        }),
      ),
    );

    // 4. Ordinary resolved Work Item #40 reopens legally via state: "open" (not invalid in_progress)
    const closedSection = screen.getByTestId("live-center-group-closed");
    fireEvent.click(
      within(closedSection).getByRole("button", { name: /Closed/ }),
    );
    fireEvent.click(screen.getByText("Monthly billing check"));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        "work_item:wi-40",
      ),
    );
    fireEvent.click(screen.getByTestId("activity-popover-status-trigger"));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu).queryByRole("menuitemradio", { name: /In progress/i }),
    ).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /Todo/i }));

    await waitFor(() =>
      expect(fx.transitions).toContainEqual({
        body: expect.objectContaining({ state: "open" }),
        workItemId: "wi-40",
      }),
    );
  });

  it("hides technical run_id/codes in Simple Mode, renders centered modal above ActionCenterDrawer, and dismisses popover before drawer on Escape", async () => {
    const fx = buildFixture();
    const onCloseDrawer = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const mockSimpleWorkspace = {
      busy: false,
      choose: vi.fn(),
      completed: vi.fn(),
      ComposerTools: () => null,
      createRoom: vi.fn(),
      direct: true,
      explore: vi.fn(),
      inChat: true,
      invitation: undefined,
      Invitation: () => null,
      invite: vi.fn(),
      markExplored: vi.fn(),
      openActions: vi.fn(),
      openSearch: vi.fn(),
      openSettings: vi.fn(),
      pending: 0,
      preview: false,
      reason: undefined,
      request: undefined,
      returnToChat: vi.fn(),
      rooms: fx.rooms,
      setRequest: vi.fn(),
      showExplore: false,
      simple: true,
    };

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fx.runtime}>
          <InterfaceContext value={mockSimpleWorkspace}>
            <MemoryRouter
              initialEntries={[`/t/${fx.tenantId}/rooms/room-active/chat`]}
            >
              <ActionCenterDrawer
                activeRoomId="room-active"
                currentActorId={fx.ownerActor.id}
                failedRoomIds={["room-ops"]}
                failedRoomsByRoomId={new Map([["room-ops", fx.failedRun]])}
                onClose={onCloseDrawer}
                rooms={fx.rooms}
                runningRoomIds={[]}
                tenantId={fx.tenantId}
              />
            </MemoryRouter>
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const failedRow = await screen.findByTestId(
      "live-center-attention-room-room-ops",
    );
    fireEvent.click(within(failedRow).getByText("Ops Helper"));
    const popover = await screen.findByTestId("activity-popover-panel");
    expect(popover).toHaveAttribute("data-popover-mode", "centered");
    expect(
      screen.getByTestId("activity-popover-simple-failure-summary"),
    ).toBeVisible();
    // Raw run_id & error code are hidden in Simple Mode
    expect(within(popover).queryByText("run-failed-1")).toBeNull();
    expect(within(popover).queryByText("rate_limited")).toBeNull();

    // First Escape closes ONLY the popover, NOT ActionCenterDrawer
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("activity-popover-panel")).toBeNull();
    expect(onCloseDrawer).not.toHaveBeenCalled();

    // Second Escape closes ActionCenterDrawer
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseDrawer).toHaveBeenCalledTimes(1);
  });

  it("opens handoff brief links in the interactive popover instead of jumping away from active chat", async () => {
    const fx = buildFixture();
    const onNavigate = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fx.runtime}>
          <MemoryRouter
            initialEntries={[`/t/${fx.tenantId}/rooms/room-active/chat`]}
          >
            <Routes>
              <Route
                element={
                  <>
                    <LiveCenterPanel
                      activeRoomId="room-active"
                      currentActorId={fx.ownerActor.id}
                      failedRoomIds={["room-ops"]}
                      failedRoomsByRoomId={
                        new Map([["room-ops", fx.failedRun]])
                      }
                      mode="sidebar"
                      onNavigate={onNavigate}
                      rooms={fx.rooms}
                      runningRoomIds={[]}
                      tenantId={fx.tenantId}
                    />
                    <LocationEcho />
                  </>
                }
                path="*"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("live-center-work-item-wi-42");
    fireEvent.click(screen.getByTestId("live-center-handoff-button"));
    fireEvent.change(screen.getByLabelText("Choose a start time"), {
      target: { value: "2026-12-12T00:00" },
    });
    fireEvent.click(screen.getByTestId("handoff-brief-generate"));

    const attempt = await screen.findByTestId(
      "handoff-attempt-work-item:wi-42",
    );
    fireEvent.click(within(attempt).getByRole("button", { name: /Result/i }));

    expect(await screen.findByTestId("activity-popover-panel")).toHaveAttribute(
      "data-popover-target-key",
      "work_item:wi-42",
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId("current-location")).toHaveTextContent(
      `/t/${fx.tenantId}/rooms/room-active/chat`,
    );
  });
});
