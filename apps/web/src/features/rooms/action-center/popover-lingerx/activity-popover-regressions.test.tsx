import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { actionHomeFeedQueryKey } from "@/features/action-home/action-home-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhPopover from "@/i18n/locales/lingerx/activity-popover.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  composerAttachmentStore,
  resetComposerAttachmentDraftsForTest,
} from "../../chat/composer-attachment-drafts";
import { decodeLocalImage } from "../../files/local-message-images";
import { InterfaceContext } from "../../interface-mode/workspace-context";
import { roomMessagesQueryKey } from "../../room-queries";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../../use-room-activity";
import { ActionCenterDrawer } from "../action-center-drawer";
import {
  buildLiveCenterModel,
  type LiveCenterModel,
} from "../live-center-model";
import { LiveCenterPanel } from "../live-center-panel";
import {
  useLiveCenterActions,
  type LiveCenterActions,
} from "../use-live-center-actions";
import {
  useNeedsYouInbox,
  type NeedsYouInboxController,
} from "../use-needs-you-inbox";
import {
  LiveCenterActiveRoomRow,
  LiveCenterAttentionRoomRow,
  LiveCenterDueTrackingRow,
  LiveCenterWorkItemRow,
  resolveTrackingItemSourceLink,
} from "../live-center-rows";
import { ActivityPopoverComposer } from "./activity-popover-composer";
import {
  activityPopoverAttachmentKey,
  clearActivityPopoverDraft,
  clearActivityPopoverDraftIfUnchanged,
  getActivityPopoverDraft,
  getActivityPopoverStoreSizesForTest,
  getPendingSuggestionNoteRetry,
  getPromotedSuggestionWorkItem,
  hasUnsentActivityPopoverDraft,
  markTrackingItemConfirmedGone,
  recordTrackingItemRejectedRevision,
  resetActivityPopoverDraftsForTest,
  setActivityPopoverDraft,
} from "./activity-popover-drafts";
import { ActivityPopoverHost } from "./activity-popover-host";
import { ActivityPopoverShell } from "./activity-popover-shell";
import { resolveTrackingRoomTarget } from "./activity-popover-types";
import { activityPopoverMessages as pm } from "./activity-popover.messages";
import {
  sendPopoverRoomMessage,
  usePopoverRoomMessages,
} from "./use-popover-room-messages";
import { AttentionPopoverView } from "./views/attention-view";
import { DecisionPopoverView } from "./views/decision-view";
import {
  resetPromotedSuggestionsForTest,
  RoutinePopoverView,
  SuggestionPopoverView,
} from "./views/routine-view";
import { RunningTaskPopoverView } from "./views/run-view";
import { TrackingPopoverView } from "./views/tracking-view";
import { WorkItemPopoverView } from "./views/work-item-view";

function LocationEcho() {
  const location = useLocation();
  return (
    <div data-testid="current-location">
      {location.pathname}
      {location.search}
    </div>
  );
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function makeRoom(
  tenantId: string,
  ownerActor: TeamHubRoomListItem["created_by"],
  overrides: Partial<TeamHubRoomListItem> & { id: string; name: string },
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-01T00:00:00Z",
    created_by: ownerActor,
    kind: "room",
    latest_room_seq: 5,
    read_through_room_seq: 5,
    tenant_id: tenantId,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-12T10:00:00Z",
    ...overrides,
  };
}

function makeTaskExecution(
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
): NonNullable<TeamHubWorkItem["task_execution"]> {
  return {
    control_revision: 1,
    control_settled_revision: 1,
    desired_control: "run",
    execution_revision: 2,
    execution_updated_at: "2026-12-12T11:45:00Z",
    generation: 1,
    pending_control: false,
    status,
  };
}

function makeEmptyInbox(): NeedsYouInboxController["data"] {
  return {
    counts: { needs_you: 0, snoozed: 0, waiting: 0 },
    decisions: [],
    due_tracking_items: [],
    generated_at: "2026-12-12T12:00:00Z",
    herdr_terminals: [],
    waiting_work_items: [],
  };
}

function makeMockInbox(): NeedsYouInboxController {
  return {
    data: makeEmptyInbox(),
    error: null,
    isAvailable: false,
    isLoading: false,
    isRefreshing: false,
    pendingKeys: new Set(),
    refresh: vi.fn(),
    resumeWorkItem: vi.fn(),
    sendTerminalReply: vi.fn(),
    snoozeItem: vi.fn(),
    unsnoozeItem: vi.fn(),
  };
}

function makeMockActions(): LiveCenterActions {
  return {
    actionError: null,
    actionStatus: null,
    busyWorkItemIds: new Set(),
    dismissedRunIds: new Set(),
    dismissingAllFailed: false,
    dismissingRunIds: new Set(),
    handleDecisionSubmitted: vi.fn(),
    handleDismissFailedRun: vi.fn(),
    handleDismissFailedRuns: vi.fn(),
    handleMarkRoomRead: vi.fn(),
    handleQuickSnoozeWorkItem: vi.fn(),
    handleQuickTransition: vi.fn(),
    handleRefreshAll: vi.fn(),
    handleSnooze: () => vi.fn(),
    handleStopBackgroundTask: vi.fn(),
    handleStopRoomRuns: vi.fn(),
    handleUnsnooze: () => vi.fn(),
    markingReadRoomIds: new Set(),
    refreshing: false,
    stoppingRoomIds: new Set(),
    stoppingTaskIds: new Set(),
  };
}

function makeModel(overrides: Partial<LiveCenterModel> = {}): LiveCenterModel {
  const base = buildLiveCenterModel({
    failedRoomIds: [],
    filter: {
      agentActorId: null,
      kind: "all",
      query: "",
      showSnoozed: true,
      snoozedOnly: false,
      status: "all",
    },
    inbox: makeEmptyInbox(),
    nowMs: Date.parse("2026-12-12T12:00:00Z"),
    rooms: [],
    runningRoomIds: [],
    runningTasks: [],
    workItems: [],
  });
  return { ...base, ...overrides };
}

function makeWorkItem(
  tenantId: string,
  ownerActor: TeamHubWorkItem["created_by"],
  overrides: Partial<TeamHubWorkItem> & { id: string; number: number },
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-12-12T08:00:00Z",
    created_by: ownerActor,
    description: "Details",
    explicit_access_grants: [],
    external_links: [],
    kind: "issue",
    origin_room_id: undefined,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: tenantId,
    title: `Work Item #${overrides.number}`,
    updated_at: "2026-12-12T11:00:00Z",
    updated_by: ownerActor,
    version: 1,
    ...overrides,
  };
}

describe("Activity Popover regressions (Codex Round 1)", () => {
  beforeEach(async () => {
    await setLanguage("en");
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
      writable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("P0-1: disables composer & attachments until running task work_room_id loads and never falls back to origin_room_id", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const postedRooms: string[] = [];

    let resolveActivities: ((value: unknown) => void) | undefined;
    const activitiesPromise = new Promise((resolve) => {
      resolveActivities = resolve;
    });

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () =>
        makeWorkItem(tenantId, owner, {
          id: "task-bg-p01",
          kind: "task",
          number: 51,
          origin_room_id: "room-origin",
          state: "in_progress",
          task_execution: makeTaskExecution("running"),
          title: "Generate report",
          work_room_id: undefined,
        }),
      )
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        agent_actor_id: "actor-ops",
        status: "running",
        task_id: "task-bg-p01",
      }))
      .on(
        "GET",
        "/v0/tasks/{taskId}/runtime-presentation-runs",
        () => activitiesPromise,
      )
      .on("GET", "/v0/tasks/{taskId}/conversation", () => ({
        inputs: [],
        runs: [],
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return {
          message: {
            author: owner,
            created_at: "2026-12-12T12:00:00Z",
            id: "msg-task-reply",
            raw_message: "ok",
            room_id: params.roomId!,
            room_seq: 1,
            segments: [{ content: "ok", type: "text" }],
            tenant_id: tenantId,
          },
        };
      });

    const task: TenantRunningTask = {
      assignee_agent_id: "actor-ops",
      origin_room_id: "room-origin",
      started_at: "2026-12-12T11:55:00Z",
      status: "running",
      task_id: "task-bg-p01",
      title: "Generate report",
      work_item_id: "task-bg-p01",
    };

    const roomsById = new Map([
      [
        "room-origin",
        makeRoom(tenantId, owner, { id: "room-origin", name: "Origin" }),
      ],
      [
        "room-work-bg",
        makeRoom(tenantId, owner, { id: "room-work-bg", name: "Task Room" }),
      ],
    ]);

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RunningTaskPopoverView
              itemKey="running_task:task-bg-p01"
              now={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              roomsById={roomsById}
              task={task}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // While execution/work_room_id is pending, composer and attach are disabled
    expect(screen.getByTestId("activity-popover-input")).toBeDisabled();
    expect(screen.queryByTestId("activity-popover-attach")).toBeNull();
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();

    // Resolve work_room_id -> composer enables and sends strictly to work_room_id
    await act(async () => {
      resolveActivities?.({
        active_items: [],
        history_items: [],
        work_room_id: "room-work-bg",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-input")).not.toBeDisabled();
    });

    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Focus on Q4 metrics" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));

    await waitFor(() => {
      expect(postedRooms).toEqual(["room-work-bg"]);
    });
    expect(postedRooms).not.toContain("room-origin");
  });

  it("P0-2a: keeps a draft locked to Note only when origin_room_id arrives after typing starts", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const postedRooms: string[] = [];
    const postedComments: string[] = [];

    let resolveDetail: ((value: unknown) => void) | undefined;
    const detailPromise = new Promise((resolve) => {
      resolveDetail = resolve;
    });

    const fallbackItem = makeWorkItem(tenantId, owner, {
      id: "wi-p02a",
      number: 201,
      origin_room_id: undefined,
      title: "Draft note locking check",
    });

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => detailPromise)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return { message: {} };
      })
      .on("POST", "/v0/work-items/{workItemId}/comments", ({ body }) => {
        postedComments.push((body as { body: string }).body);
        return {
          comment: {
            author: owner,
            body: (body as { body: string }).body,
            created_at: "2026-12-12T12:00:00Z",
            id: "cmt-p02a",
            work_item_id: "wi-p02a",
          },
        };
      });

    const queryClient = makeQueryClient();
    const roomsById = new Map([
      [
        "room-origin-late",
        makeRoom(tenantId, owner, {
          id: "room-origin-late",
          name: "Origin Late",
        }),
      ],
    ]);

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={fallbackItem}
              itemKey="work_item:wi-p02a"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId="wi-p02a"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Initially no origin_room_id -> forced Note only
    expect(
      screen.getByTestId("activity-popover-note-only-toggle"),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Internal work item record note" },
    });

    // Now full item arrives WITH origin_room_id
    await act(async () => {
      resolveDetail?.({
        ...fallbackItem,
        origin_room_id: "room-origin-late",
      });
    });

    // Wait for detail query to settle; Note only MUST stay locked true!
    await waitFor(() => {
      expect(
        screen.getByTestId("activity-popover-note-only-toggle"),
      ).not.toBeDisabled();
    });
    expect(
      screen.getByTestId("activity-popover-note-only-toggle"),
    ).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByTestId("activity-popover-send"));

    await waitFor(() => {
      expect(postedComments).toEqual(["Internal work item record note"]);
    });
    expect(postedRooms).toEqual([]);
  });

  it("P0-2b: blocks silent retargeting when a running managed task becomes idle mid-draft until user explicitly confirms", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const postedRooms: string[] = [];

    const runningItem = makeWorkItem(tenantId, owner, {
      id: "wi-p02b",
      kind: "task",
      number: 202,
      origin_room_id: "room-origin-202",
      state: "in_progress",
      task_execution: makeTaskExecution("running"),
      title: "Running task turning idle",
      work_room_id: "room-work-202",
    });

    let currentItem: TeamHubWorkItem = runningItem;
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => currentItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        status: currentItem.task_execution?.status ?? "idle",
        task_id: "wi-p02b",
        work_room_id: "room-work-202",
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        active_items: [],
        history_items: [],
        work_room_id: "room-work-202",
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return {
          message: {
            author: owner,
            created_at: "2026-12-12T12:00:00Z",
            id: "msg-retargeted",
            raw_message: "ok",
            room_id: params.roomId!,
            room_seq: 1,
            segments: [{ content: "ok", type: "text" }],
            tenant_id: tenantId,
          },
        };
      });

    const queryClient = makeQueryClient();
    const roomsById = new Map([
      [
        "room-work-202",
        makeRoom(tenantId, owner, { id: "room-work-202", name: "Task Room" }),
      ],
      [
        "room-origin-202",
        makeRoom(tenantId, owner, {
          id: "room-origin-202",
          name: "Origin Room",
        }),
      ],
    ]);

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={runningItem}
              itemKey="work_item:wi-p02b"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId="wi-p02b"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // User begins drafting while task is running -> locks target to room-work-202
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Steer the worker step 2" },
    });

    // Task transitions to idle -> default wakeRoomId changes to room-origin-202
    currentItem = {
      ...runningItem,
      state: "waiting",
      task_execution: makeTaskExecution("idle"),
    };
    queryClient.setQueryData(
      ["teamhub", tenantId, "work-item", "wi-p02b"],
      currentItem,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={currentItem}
              itemKey="work_item:wi-p02b"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId="wi-p02b"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Must warn and block Send instead of silently sending to room-origin-202
    expect(
      await screen.findByTestId("activity-popover-target-changed-banner"),
    ).toBeVisible();
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();
    expect(postedRooms).toEqual([]);

    // User explicitly confirms switching to current chat
    fireEvent.click(
      screen.getByTestId("activity-popover-confirm-retarget-chat"),
    );
    expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("activity-popover-send"));

    await waitFor(() => {
      expect(postedRooms).toEqual(["room-origin-202"]);
    });
  });

  it("P0-3: never falls back to parent room when a thread attention item disappears", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const postedRooms: string[] = [];

    runtime.server
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return { message: {} };
      });

    const parentRoom = makeRoom(tenantId, owner, {
      id: "room-parent-p03",
      name: "Parent Channel",
    });
    const threadRoom = makeRoom(tenantId, owner, {
      id: "room-thread-p03",
      kind: "thread",
      name: "Thread Alpha",
      parent_room_id: parentRoom.id,
      root_message_id: "msg-root-p03",
    });

    setActivityPopoverDraft("attention_room:room-thread-p03", {
      lockedTarget: { mode: "room", roomId: threadRoom.id },
      text: "Thread-only secret reply",
    });

    const emptyModel = makeModel({
      attentionEntries: [
        {
          failed: false,
          mentions: 1,
          room: parentRoom,
          threads: [], // child thread disappeared!
        },
      ],
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActivityPopoverHost
              actions={makeMockActions()}
              inbox={makeMockInbox()}
              mode="sidebar"
              model={emptyModel}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onExplicitJump={vi.fn()}
              onJumpToRoom={vi.fn()}
              onOpenFailedRunLogs={vi.fn()}
              onSelectTarget={vi.fn()}
              roomsById={new Map([[parentRoom.id, parentRoom]])}
              routines={[]}
              selectableTargets={[]}
              sinceByRoomId={{}}
              target={{
                kind: "attention_room",
                roomId: parentRoom.id,
                threadId: threadRoom.id,
              }}
              tenantId={tenantId}
              workItems={[]}
              workingNow={Date.parse("2026-12-12T12:00:00Z")}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByTestId("activity-popover-thread-unavailable"),
    ).toBeVisible();
    expect(screen.getByTestId("activity-popover-input")).toHaveValue(
      "Thread-only secret reply",
    );
    expect(screen.getByTestId("activity-popover-input")).toBeDisabled();
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();
    expect(postedRooms).toEqual([]);
  });

  it("P0-4: preserves ?thread=root semantics in resolveTrackingRoomTarget and blocks sending to parent room when thread is unresolved", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const fetchedRooms: string[] = [];
    const postedRooms: string[] = [];

    const parentRoom = makeRoom(tenantId, owner, {
      id: "room-parent-p04",
      name: "Engineering",
    });
    const resolvedThreadRoom = makeRoom(tenantId, owner, {
      id: "room-thread-p04",
      kind: "thread",
      name: "Release Thread",
      parent_room_id: parentRoom.id,
      root_message_id: "root-known",
    });

    const roomsWithThread = new Map([
      [parentRoom.id, parentRoom],
      [resolvedThreadRoom.id, resolvedThreadRoom],
    ]);
    const roomsWithoutThread = new Map([[parentRoom.id, parentRoom]]);

    // 1. Resolved thread maps strictly to thread Room ID
    expect(
      resolveTrackingRoomTarget(
        `teamhub://rooms/${parentRoom.id}/messages/msg-12?thread=root-known`,
        roomsWithThread,
      ),
    ).toEqual({
      kind: "resolved",
      messageId: "msg-12",
      roomId: resolvedThreadRoom.id,
      threadRootId: "root-known",
    });

    // 2. Unresolved thread refuses to fall back to parent room
    expect(
      resolveTrackingRoomTarget(
        `teamhub://rooms/${parentRoom.id}/messages/msg-12?thread=root-missing`,
        roomsWithoutThread,
      ),
    ).toEqual({
      kind: "unresolved_thread",
      messageId: "msg-12",
      parentRoomId: parentRoom.id,
      threadRootId: "root-missing",
    });
    expect(
      resolveTrackingRoomTarget(
        `room:${parentRoom.id}?thread=root-missing`,
        roomsWithoutThread,
      ),
    ).toEqual({
      kind: "unresolved_thread",
      messageId: undefined,
      parentRoomId: parentRoom.id,
      threadRootId: "root-missing",
    });
    expect(
      resolveTrackingRoomTarget(
        `/t/${tenantId}/rooms/${parentRoom.id}/chat?thread=root-missing&message=msg-12`,
        roomsWithoutThread,
        tenantId,
      ),
    ).toEqual({
      kind: "unresolved_thread",
      messageId: "msg-12",
      parentRoomId: parentRoom.id,
      threadRootId: "root-missing",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => {
        fetchedRooms.push(params.roomId!);
        return { items: [] };
      })
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return { message: {} };
      });

    const unresolvedTracking: TeamHubNeedsYouTrackingItem = {
      content: "Reply in missing thread",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-unresolved",
      kind: "question",
      overdue: true,
      snoozed: false,
      source_ref: `teamhub://rooms/${parentRoom.id}/messages/msg-12?thread=root-missing`,
      updated_at: "2026-12-12T10:00:00Z",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={unresolvedTracking}
              itemKey="tracking:trk-unresolved"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              roomsById={roomsWithoutThread}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const notice = screen.getByTestId(
      "activity-popover-tracking-thread-unresolved",
    );
    expect(notice).toBeVisible();
    expect(within(notice).getByRole("link")).toHaveAttribute(
      "href",
      expect.stringContaining("thread=root-missing"),
    );
    expect(screen.queryByTestId("activity-popover-composer")).toBeNull();
    expect(fetchedRooms).toEqual([]);
    expect(postedRooms).toEqual([]);
  });

  it("P1-1: inspects resume HTTP 200 status and shows non-resumable guidance instead of success toast when status is not_resumable", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;

    runtime.server
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v1/rooms/{roomId}/runs/{runId}/resume", ({ params }) => ({
        source_run_id: params.runId!,
        status: "not_resumable",
      }));

    const room = makeRoom(tenantId, owner, {
      id: "room-p11",
      name: "Ops Room",
    });
    const failedRun: TenantFailedRoomRun = {
      agent_actor_id: "actor-ops",
      agent_display_name: "Ops Helper",
      attempt_count: 2,
      event_ordinal: 1,
      failed_at: "2026-12-12T11:30:00Z",
      failure: { code: "model_service_error", detail: "502" },
      room_id: room.id,
      run_id: "run-p11",
      status_room_id: room.id,
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <AttentionPopoverView
              failed
              failedRun={failedRun}
              itemKey={`attention_room:${room.id}`}
              mentions={0}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              room={room}
              roomHref={`/t/${tenantId}/rooms/${room.id}/chat`}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("activity-popover-retry-run"));

    expect(
      await screen.findByTestId("activity-popover-resume-hint"),
    ).toHaveTextContent(/cannot resume automatically/i);
    expect(
      getToastsSnapshot().some((toast) => /Retrying run/i.test(toast.message)),
    ).toBe(false);
  });

  it("P1-2: locks submission across remounts, guards draft clear by version, and surfaces attachment conflict in Note only mode", async () => {
    let resolveSubmit: (() => void) | undefined;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    const { rerender } = render(
      <ActivityPopoverComposer
        attachmentRoomId="room-p12"
        canSendToRoom
        itemKey="work_item:wi-p12"
        onSubmit={onSubmit}
        placeholder="Reply"
        showNoteOnlyToggle
      />,
    );

    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "First submit" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Switch away to item B and switch back while item A's submit is still pending
    rerender(
      <ActivityPopoverComposer
        attachmentRoomId="room-p12-b"
        canSendToRoom
        itemKey="work_item:wi-p12-b"
        onSubmit={onSubmit}
        placeholder="Reply"
        showNoteOnlyToggle
      />,
    );
    rerender(
      <ActivityPopoverComposer
        attachmentRoomId="room-p12"
        canSendToRoom
        itemKey="work_item:wi-p12"
        onSubmit={onSubmit}
        placeholder="Reply"
        showNoteOnlyToggle
      />,
    );

    // Cross-mount lock MUST keep item A disabled so a duplicate submit is impossible
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Version guard check: if draft was mutated before completion, clearIfUnchanged does not wipe it
    const staleVersion = getActivityPopoverDraft("work_item:wi-p12").version;
    setActivityPopoverDraft("work_item:wi-p12", { text: "Newer draft text" });
    expect(
      clearActivityPopoverDraftIfUnchanged("work_item:wi-p12", staleVersion),
    ).toBe(false);
    expect(getActivityPopoverDraft("work_item:wi-p12").text).toBe(
      "Newer draft text",
    );

    await act(async () => {
      resolveSubmit?.();
    });
    // Late completion must NOT have wiped the newer draft text!
    expect(getActivityPopoverDraft("work_item:wi-p12").text).toBe(
      "Newer draft text",
    );

    // Stage an attachment and switch to Note only -> must show conflict + remove button & block Send
    const store = composerAttachmentStore(
      activityPopoverAttachmentKey("work_item:wi-p12"),
    );
    act(() => {
      store.set([
        {
          clientId: "att-1",
          file: new File(["hello"], "spec.pdf", { type: "application/pdf" }),
          progress: 1,
          status: "ready",
        },
      ]);
    });

    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    expect(
      await screen.findByTestId("activity-popover-attachment-conflict"),
    ).toBeVisible();
    expect(screen.getByTestId("activity-popover-attachments")).toBeVisible();
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();

    fireEvent.click(
      screen.getByTestId("activity-popover-remove-all-attachments"),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("activity-popover-attachment-conflict"),
      ).toBeNull();
    });
    expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled();
  });

  it("P1-3: unifies suggestion Start + composer note, preserves draft on comment failure, and retries ONLY comment without double-promoting", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    let promoteCalls = 0;
    let commentCalls = 0;

    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        () => {
          promoteCalls += 1;
          return { work_item_id: "wi-promoted-p13" };
        },
      )
      .on("POST", "/v0/work-items/{workItemId}/comments", ({ body }) => {
        commentCalls += 1;
        if (commentCalls === 1) {
          return Response.json(
            {
              error: {
                code: "INTERNAL",
                message: "temporary comment failure",
              },
            },
            { status: 500 },
          );
        }
        return {
          comment: {
            author: owner,
            body: (body as { body: string }).body,
            created_at: "2026-12-12T12:00:00Z",
            id: "cmt-p13",
            work_item_id: "wi-promoted-p13",
          },
        };
      });

    const onPromoted = vi.fn();

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <SuggestionPopoverView
              itemKey="suggestion:actor-ops:sug-p13"
              onClose={vi.fn()}
              onPromoted={onPromoted}
              suggestion={{
                agentActorId: "actor-ops",
                agentName: "Ops Helper",
                canManage: true,
                id: "sug-p13",
                kind: "suggestion",
                summary: "Clean up stale flags",
                title: "Clean up stale flags",
              }}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Type extra instructions in bottom composer, then click TOP "Start" button
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Keep billing flags untouched" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-suggestion-start"));

    // Promote succeeded, comment failed -> dedicated pending-note retry record
    // is saved per workItemId without overwriting the Work Item main draft.
    expect(
      await screen.findByTestId("activity-popover-suggestion-retry-hint"),
    ).toBeVisible();
    expect(promoteCalls).toBe(1);
    expect(commentCalls).toBe(1);
    expect(onPromoted).toHaveBeenCalledWith("wi-promoted-p13");
    const pendingNote = getPendingSuggestionNoteRetry("wi-promoted-p13");
    expect(pendingNote?.body).toBe("Keep billing flags untouched");
    expect(pendingNote?.idempotencyKey).toBeTruthy();
    // Main composer draft of the created Work Item was NOT touched.
    expect(getActivityPopoverDraft("work_item:wi-promoted-p13").text).toBe("");

    // Even if retried via the suggestion view before unmounting, it reuses the
    // already-created workItemId with zero duplicate promote call.
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Keep billing flags untouched" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));

    await waitFor(() => {
      expect(commentCalls).toBe(2);
    });
    expect(promoteCalls).toBe(1);
  });

  it("P1-4: never guesses revision 1 on due tracking items and refreshes real revision on 409 conflict", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const actRevisions: number[] = [];
    let currentFeedRevision: number | "error" = "error";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        if (currentFeedRevision === "error") {
          return Response.json(
            { error: { code: "INTERNAL", message: "feed unavailable" } },
            { status: 500 },
          );
        }
        return {
          items: [
            {
              can_mute: false,
              category: "tracking_todo",
              created_at: "2026-12-12T08:00:00Z",
              fact: "Check vendor quote",
              id: "ah-trk-p14",
              priority: "high",
              source: "due_followup",
              tracking_item: {
                kind: "todo",
                revision: currentFeedRevision,
                tracking_item_id: "trk-p14",
              },
            },
          ],
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const rev = (body as { expected_revision: number }).expected_revision;
          actRevisions.push(rev);
          if (rev === 5) {
            currentFeedRevision = 6;
            return Response.json(
              { error: { code: "CONFLICT", message: "stale revision" } },
              { status: 409 },
            );
          }
          return {
            revision: rev + 1,
            status: "completed",
            tracking_item_id: "trk-p14",
          };
        },
      );

    const trackingItem: TeamHubNeedsYouTrackingItem = {
      content: "Check vendor quote",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-p14",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "wiki:ops",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const queryClient = makeQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={trackingItem}
              itemKey="tracking:trk-p14"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              roomsById={new Map()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Missing revision (feed failed) -> refuses to guess expected_revision: 1
    await waitFor(() => {
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled();
    });
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/unavailable/i);
    expect(actRevisions).toEqual([]);

    // 2. Real revision 5 loaded -> sends 5, gets 409, refreshes to 6, retry sends 6
    currentFeedRevision = 5;
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/refreshed/i);
    expect(actRevisions).toEqual([5]);

    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() => {
      expect(actRevisions).toEqual([5, 6]);
    });
  });

  it("P1-5 & P2-2: moves focus into popover, traps Tab inside popover above ActionCenterDrawer, uses --app-overlay, and restores focus on Escape", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <div>
          <button data-testid="background-page-btn" type="button">
            Background chat control
          </button>
          <button
            data-testid="open-popover-btn"
            onClick={() => setOpen(true)}
            ref={triggerRef}
            type="button"
          >
            Trigger row
          </button>
          {open ? (
            <ActivityPopoverShell
              onClose={() => setOpen(false)}
              panelMode="overlay"
              targetKey="work_item:wi-focus"
              titleId="focus-title"
            >
              <h2 id="focus-title">Focus Popover</h2>
              <button data-testid="popover-first-btn" type="button">
                First
              </button>
              <button data-testid="popover-last-btn" type="button">
                Last
              </button>
            </ActivityPopoverShell>
          ) : null}
        </div>
      );
    }

    render(<Harness />);
    const trigger = screen.getByTestId("open-popover-btn");
    trigger.focus();
    fireEvent.click(trigger);

    // P2-2: Backdrop uses defined --app-overlay, never undefined --app-backdrop
    const backdrop = screen.getByTestId("activity-popover-backdrop");
    expect(backdrop.className).toContain("bg-(--app-overlay)");
    expect(backdrop.className).not.toContain("--app-backdrop");

    // P1-5: Focus enters popover on open
    const firstBtn = screen.getByTestId("popover-first-btn");
    const lastBtn = screen.getByTestId("popover-last-btn");
    expect(document.activeElement).toBe(firstBtn);

    // Shift+Tab from first wraps to last (never escaping to background-page-btn)
    fireEvent.keyDown(firstBtn, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastBtn);

    // Tab from last wraps back to first
    fireEvent.keyDown(lastBtn, { key: "Tab" });
    expect(document.activeElement).toBe(firstBtn);

    // Escape closes popover and restores focus to trigger
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("activity-popover-panel")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it("P1-5 (ActionCenterDrawer coexistence): ActionCenterDrawer does not hijack Tab when ActivityPopoverShell is open", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, {
      id: "room-drawer-tab",
      name: "Drawer Room",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [
          makeWorkItem(tenantId, owner, {
            id: "wi-drawer-tab",
            number: 88,
            origin_room_id: room.id,
            state: "open",
            title: "Drawer Focus Work Item",
          }),
        ],
      }))
      .on("GET", "/v0/work-items/{workItemId}", () =>
        makeWorkItem(tenantId, owner, {
          id: "wi-drawer-tab",
          number: 88,
          origin_room_id: room.id,
          state: "open",
          title: "Drawer Focus Work Item",
        }),
      )
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        due_tracking_items: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionCenterDrawer
              failedRoomIds={[]}
              onClose={vi.fn()}
              rooms={[room]}
              runningRoomIds={[]}
              runningTasks={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const rowBtn = await screen.findByRole("button", {
      name: /#88 Drawer Focus Work Item/i,
    });
    fireEvent.click(rowBtn);

    const popover = await screen.findByTestId("activity-popover-panel");
    expect(popover.contains(document.activeElement)).toBe(true);

    // Tabbing from inside popover must stay inside popover, not get pulled back into ActionCenterDrawer
    const lastFocusable = popover.querySelector<HTMLElement>(
      '[data-testid="activity-popover-input"]',
    )!;
    lastFocusable.focus();
    fireEvent.keyDown(lastFocusable, { key: "Tab" });
    expect(popover.contains(document.activeElement)).toBe(true);
  });

  it("P1-6: catches stop-run rejection in WorkItemPopoverView and renders an alert", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;

    const runningWorkItem = makeWorkItem(tenantId, owner, {
      id: "wi-stop-err",
      kind: "task",
      number: 303,
      origin_room_id: "room-stop-err",
      state: "in_progress",
      task_execution: makeTaskExecution("running"),
      title: "Managed task stop failure",
      work_room_id: "room-work-stop-err",
    });

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => runningWorkItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        status: "running",
        task_id: runningWorkItem.id,
        work_room_id: "room-work-stop-err",
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        active_items: [],
        history_items: [],
        work_room_id: "room-work-stop-err",
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel", () =>
        Response.json(
          {
            error: {
              code: "INTERNAL",
              message: "Unable to cancel task on daemon",
            },
          },
          { status: 500 },
        ),
      );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={runningWorkItem}
              itemKey="work_item:wi-stop-err"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={new Map()}
              tenantId={tenantId}
              workItemId={runningWorkItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const stopBtn = await screen.findByRole("button", { name: /^Stop$/i });
    fireEvent.click(stopBtn);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Unable to cancel task on daemon/i,
    );
  });

  it("P1-7: Note only copy never calls shared Work Item comments private", () => {
    expect(pm.composerNoteOnlyHint.source.toLowerCase()).not.toContain(
      "private",
    );
    expect(zhPopover.activityPopover.composerNoteOnlyHint).not.toContain(
      "\u79c1\u5bc6",
    );
  });

  it("P1-8: RoutinePopoverView caps running-run polling at 20, pauses when hidden, and sanitizes technical errors in Simple Mode", async () => {
    vi.useFakeTimers();
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    let runsFetches = 0;

    runtime.server.on("GET", "/v0/routines/{routineId}/runs", () => {
      runsFetches += 1;
      return {
        items: [
          {
            error_message: "ECONNREFUSED 127.0.0.1:5432 pg_hba reject",
            id: "rrun-1",
            routine_id: "rtn-p18",
            started_at: "2026-12-12T11:55:00Z",
            status: "running",
            trigger_kind: "scheduled",
          },
        ],
      };
    });

    const routine: TeamHubRoutine = {
      cadence: {
        kind: "rrule",
        rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
        timezone: "UTC",
      },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: owner.id,
      enabled: true,
      id: "rtn-p18",
      instruction: "Daily check",
      name: "Daily check",
      revision: 1,
      room_id: "room-rtn-p18",
      updated_at: "2026-12-12T11:00:00Z",
    };

    const originalVisibility = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );

    try {
      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={{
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
                rooms: [],
                setRequest: vi.fn(),
                showExplore: false,
                simple: true,
              }}
            >
              <MemoryRouter>
                <RoutinePopoverView
                  itemKey="routine:rtn-p18"
                  nowMs={Date.parse("2026-12-12T12:00:00Z")}
                  routine={routine}
                  tenantId={tenantId}
                />
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // Flush initial query
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(runsFetches).toBe(1);

      // Simple mode hides raw technical error string
      const errNode = screen.getByTestId(
        "activity-popover-routine-run-error-rrun-1",
      );
      expect(errNode.textContent).not.toContain("ECONNREFUSED");
      expect(errNode.textContent).not.toContain("5432");
      expect(errNode.textContent).toMatch(/could not finish/i);

      // Pause while tab is hidden
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500 * 5);
      });
      expect(runsFetches).toBe(1);

      // Visible again -> polls strictly up to 20 times and stops (1 initial + 20 = 21)
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500 * 30);
      });
      expect(runsFetches).toBe(21);
    } finally {
      if (originalVisibility) {
        Object.defineProperty(
          Document.prototype,
          "visibilityState",
          originalVisibility,
        );
      }
    }
  });

  it("P1-9: hides Stop button and delivery toggle for idle conversations opened from Shift Handover", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [],
    }));

    const idleRoom = makeRoom(tenantId, owner, {
      id: "room-idle-handoff",
      name: "Idle Handoff Room",
    });

    const modelWithNoActiveRun = makeModel();

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActivityPopoverHost
              actions={makeMockActions()}
              inbox={makeMockInbox()}
              mode="sidebar"
              model={modelWithNoActiveRun}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onExplicitJump={vi.fn()}
              onJumpToRoom={vi.fn()}
              onOpenFailedRunLogs={vi.fn()}
              onSelectTarget={vi.fn()}
              roomsById={new Map([[idleRoom.id, idleRoom]])}
              routines={[]}
              selectableTargets={[]}
              sinceByRoomId={{}}
              target={{ kind: "active_room", roomId: idleRoom.id }}
              tenantId={tenantId}
              workItems={[]}
              workingNow={Date.parse("2026-12-12T12:00:00Z")}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("activity-popover-stop-room")).toBeNull();
    expect(screen.queryByTestId("activity-popover-mode-steer")).toBeNull();
    expect(screen.queryByRole("button", { name: /Stop/i })).toBeNull();
  });

  it("P1-10: does not call onDecisionSubmitted when a decision hits 409 PAYLOAD_DIGEST_MISMATCH refresh", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const agent = {
      display_name: "Ops Helper",
      id: "actor-ops",
      kind: "agent" as const,
      tenant_id: tenantId,
    };

    const decision: TeamHubNeedsYouDecisionItem = {
      card: {
        card_type: "personal_notice",
        decision_id: "dec-p110",
        decision_owner: {
          display_name: owner.display_name,
          id: owner.id,
          kind: "human",
        },
        intent: "decision_requested",
        kind: "question",
        question: {
          questions: [
            {
              id: "q1",
              input: "radio",
              options: [{ id: "opt-1", label: "Proceed" }],
              prompt: "Approve deployment?",
            },
          ],
        },
        requester: agent,
        status: "pending",
        title: "Approve deployment?",
        version: 1,
      },
      created_at: "2026-12-12T11:00:00Z",
      decision_id: "dec-p110",
      message_id: "msg-dec-p110",
      room_id: "room-dec-p110",
      room_kind: "room",
      room_member_decision_allowed: true,
      room_name: "Deployments",
      snoozed: false,
    };

    runtime.server
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/decisions/{decisionId}", () =>
        Response.json(
          {
            error: {
              code: "PAYLOAD_DIGEST_MISMATCH",
              message: "digest mismatch",
            },
          },
          { status: 409 },
        ),
      )
      .on("GET", "/v0/rooms/{roomId}/messages/{messageId}", () => ({
        author: agent,
        card: { ...decision.card, version: 2 },
        created_at: "2026-12-12T11:00:00Z",
        id: decision.message_id,
        raw_message: "Updated draft",
        room_id: decision.room_id,
        room_seq: 3,
        segments: [{ content: "Updated draft", type: "text" }],
        tenant_id: tenantId,
      }));

    const onDecisionSubmitted = vi.fn();

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <DecisionPopoverView
              currentActorId={owner.id}
              decision={decision}
              itemKey="decision:dec-p110"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onDecisionSubmitted={onDecisionSubmitted}
              roomsById={new Map()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Proceed/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeVisible();
    });
    expect(onDecisionSubmitted).not.toHaveBeenCalled();
  });

  it("P1-11: subscribes once across re-renders and invalidates canonical roomMessagesQueryKey on send", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const subscribeSpy = vi.spyOn(runtime.events, "subscribeSignals");

    runtime.server
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => ({
        message: {
          author: owner,
          created_at: "2026-12-12T12:00:00Z",
          id: "msg-p111",
          raw_message: "hello",
          room_id: params.roomId!,
          room_seq: 1,
          segments: [{ content: "hello", type: "text" }],
          tenant_id: tenantId,
        },
      }));

    function SubscriberProbe({ tick }: { tick: number }) {
      const state = usePopoverRoomMessages({
        roomId: "room-p111",
        tenantId,
      });
      return (
        <div data-testid="probe">
          {tick}:{state.messages.length}
        </div>
      );
    }

    const queryClient = makeQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SubscriberProbe tick={1} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SubscriberProbe tick={2} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <SubscriberProbe tick={3} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    await sendPopoverRoomMessage({
      attachments: [],
      body: "hello",
      client: runtime.client,
      queryClient,
      roomId: "room-p111",
      tenantId,
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: roomMessagesQueryKey(tenantId, "room-p111"),
    });
  });

  it("P2-1 & P2-3: supports middle-click & Cmd/Ctrl+Click across thread/tracking rows and disables hover Done/Close on running managed tasks", () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const parentRoom = makeRoom(tenantId, owner, {
      id: "room-p21",
      name: "Parent",
    });
    const threadRoom = makeRoom(tenantId, owner, {
      id: "room-thread-p21",
      kind: "thread",
      name: "Sub-thread",
      parent_room_id: parentRoom.id,
      root_message_id: "root-p21",
    });

    const onJumpToRoom = vi.fn();
    const onSelectRoom = vi.fn();
    const onSelectAttention = vi.fn();
    const onJumpToHref = vi.fn();
    const onSelectTracking = vi.fn();
    const onDoneItem = vi.fn();
    const onCloseItem = vi.fn();

    const runningManagedItem = makeWorkItem(tenantId, owner, {
      id: "wi-p23",
      kind: "task",
      number: 99,
      origin_room_id: parentRoom.id,
      state: "in_progress",
      task_execution: makeTaskExecution("running"),
      title: "Running Managed Task",
      work_room_id: "room-work-p23",
    });

    render(
      <MemoryRouter>
        <LiveCenterActiveRoomRow
          entry={{ room: parentRoom, roomRunning: true, threads: [threadRoom] }}
          now={Date.parse("2026-12-12T12:00:00Z")}
          onJumpToRoom={onJumpToRoom}
          onNavigate={vi.fn()}
          onSelectRoom={onSelectRoom}
          sinceByRoomId={{}}
          stoppingRoomIds={new Set()}
          tenantId={tenantId}
        />
        <LiveCenterAttentionRoomRow
          canMarkRead={() => false}
          entry={{
            failed: false,
            mentions: 1,
            room: parentRoom,
            threads: [{ failed: false, mentions: 1, room: threadRoom }],
          }}
          markingReadRoomIds={new Set()}
          onJumpToRoom={onJumpToRoom}
          onMarkRead={vi.fn()}
          onNavigate={vi.fn()}
          onOpenFailedRunLogs={vi.fn()}
          onSelectAttention={onSelectAttention}
          tenantId={tenantId}
        />
        <LiveCenterDueTrackingRow
          item={{
            content: "Follow up on launch",
            created_at: "2026-12-11T00:00:00Z",
            due_at: "2026-12-12T10:00:00Z",
            id: "trk-p21",
            kind: "todo",
            overdue: true,
            snoozed: false,
            source_ref: `teamhub://rooms/${parentRoom.id}`,
            updated_at: "2026-12-12T10:00:00Z",
          }}
          locale="en-US"
          onJumpToHref={onJumpToHref}
          onSelectTracking={onSelectTracking}
          roomsById={new Map([[parentRoom.id, parentRoom]])}
          tenantId={tenantId}
        />
        <LiveCenterWorkItemRow
          entry={{
            decisions: [],
            group: "in_progress",
            id: runningManagedItem.id,
            item: runningManagedItem,
            snoozed: false,
            snoozedUntil: null,
          }}
          locale="en-US"
          nowMs={Date.parse("2026-12-12T12:00:00Z")}
          onCloseItem={onCloseItem}
          onDoneItem={onDoneItem}
          onOpen={vi.fn()}
          tenantId={tenantId}
        />
      </MemoryRouter>,
    );

    // P2-1: Middle-click on ActiveRoom thread & AttentionRoom thread jumps directly
    const threadButtons = screen.getAllByRole("button", {
      name: /Sub-thread/i,
    });
    fireEvent(
      threadButtons[0]!,
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    fireEvent(
      threadButtons[1]!,
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    expect(onJumpToRoom).toHaveBeenCalledTimes(2);
    expect(onSelectRoom).not.toHaveBeenCalled();
    expect(onSelectAttention).not.toHaveBeenCalled();

    // P2-1: Cmd+Click and middle-click on Due Tracking row jumps directly
    const trackingBtn = screen.getByRole("button", {
      name: /Follow up on launch/i,
    });
    fireEvent.click(trackingBtn, { metaKey: true });
    fireEvent(
      trackingBtn,
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    expect(onJumpToHref).toHaveBeenCalledTimes(2);
    expect(onSelectTracking).not.toHaveBeenCalled();

    // P2-3: Hover Done & Close buttons are disabled on running managed task
    const actions = screen.getByTestId("live-center-work-item-actions-wi-p23");
    const doneBtn = within(actions).getByRole("button", {
      name: "Mark completed #99 · Running Managed Task",
    });
    const closeBtn = within(actions).getByRole("button", {
      name: "Close as not planned #99 · Running Managed Task",
    });
    expect(doneBtn).toBeDisabled();
    expect(closeBtn).toBeDisabled();
    fireEvent.click(doneBtn);
    fireEvent.click(closeBtn);
    expect(onDoneItem).not.toHaveBeenCalled();
    expect(onCloseItem).not.toHaveBeenCalled();
  });

  it("P2-4: ArrowUp/ArrowDown only traverses currently visible rows and does not double-step", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, { id: "room-p24", name: "Core" });

    const wiWaiting = makeWorkItem(tenantId, owner, {
      id: "wi-waiting-1",
      number: 11,
      origin_room_id: room.id,
      state: "waiting",
      title: "Waiting Hidden Item",
    });
    const wiPlannedA = makeWorkItem(tenantId, owner, {
      id: "wi-planned-1",
      number: 12,
      origin_room_id: room.id,
      state: "open",
      title: "Planned Visible A",
      updated_at: "2026-12-12T11:10:00Z",
    });
    const wiPlannedB = makeWorkItem(tenantId, owner, {
      id: "wi-planned-2",
      number: 13,
      origin_room_id: room.id,
      state: "open",
      title: "Planned Visible B",
      updated_at: "2026-12-12T11:00:00Z",
    });

    const itemsById = new Map([
      [wiWaiting.id, wiWaiting],
      [wiPlannedA.id, wiPlannedA],
      [wiPlannedB.id, wiPlannedB],
    ]);

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [wiWaiting, wiPlannedA, wiPlannedB],
      }))
      .on("GET", "/v0/work-items/{workItemId}", ({ params }) => {
        return itemsById.get(params.workItemId!) ?? wiPlannedA;
      })
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 1 },
        decisions: [],
        due_tracking_items: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/${room.id}/chat`]}
          >
            <LocationEcho />
            <LiveCenterPanel
              activeRoomId={room.id}
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[room]}
              runningRoomIds={[]}
              runningTasks={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Wait for Planned items and collapse Waiting group
    const plannedBtnA = await screen.findByRole("button", {
      name: /#12 Planned Visible A/i,
    });
    const waitingRegion = screen.getByRole("region", { name: /^Waiting$/i });
    const waitingToggle = within(waitingRegion).getByRole("button", {
      expanded: true,
    });
    fireEvent.click(waitingToggle);
    expect(
      screen.queryByRole("button", { name: /#11 Waiting Hidden Item/i }),
    ).toBeNull();

    // Open Planned Visible A -> popover stepper should only see 2 visible items (1 / 2)
    fireEvent.click(plannedBtnA);
    const popover = await screen.findByTestId("activity-popover-panel");
    expect(popover).toHaveAttribute(
      "data-popover-target-key",
      "work_item:wi-planned-1",
    );
    expect(within(popover).getByText("1/2")).toBeVisible();

    // Press ArrowDown -> steps cleanly by 1 to Planned Visible B (never skipping or landing on collapsed Waiting)
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        "work_item:wi-planned-2",
      );
    });
    expect(
      within(screen.getByTestId("activity-popover-panel")).getByText("2/2"),
    ).toBeVisible();
  });
});

function simpleInterfaceContextValue() {
  return {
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
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple: true,
  };
}

describe("Activity Popover regressions (Codex Round 2)", () => {
  beforeEach(async () => {
    await setLanguage("en");
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("R2-P0-1: blocks failed-attachment retry when target room drifts from work_room_id to origin_room_id", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const uploadedRooms: string[] = [];

    runtime.client.uploadMessageAttachment = vi.fn(async (roomId: string) => {
      uploadedRooms.push(roomId);
      throw new Error("upload failed 500");
    });

    const runningItem = makeWorkItem(tenantId, owner, {
      id: "wi-r2-p01",
      kind: "task",
      number: 501,
      origin_room_id: "room-origin-501",
      state: "in_progress",
      task_execution: makeTaskExecution("running"),
      title: "Upload retry drift test",
      work_room_id: "room-work-501",
    });

    let currentItem: TeamHubWorkItem = runningItem;
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => currentItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        status: currentItem.task_execution?.status ?? "idle",
        task_id: runningItem.id,
        work_room_id: "room-work-501",
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        active_items: [],
        history_items: [],
        work_room_id: "room-work-501",
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }));

    const queryClient = makeQueryClient();
    const roomsById = new Map([
      [
        "room-work-501",
        makeRoom(tenantId, owner, { id: "room-work-501", name: "Work Room" }),
      ],
      [
        "room-origin-501",
        makeRoom(tenantId, owner, {
          id: "room-origin-501",
          name: "Origin Room",
        }),
      ],
    ]);

    const { container, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={runningItem}
              itemKey="work_item:wi-r2-p01"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Stage a file while running -> attempts upload to work_room_id and fails
    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["payload"], "report.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(uploadedRooms).toEqual(["room-work-501"]);
    });

    const retryBtn = await screen.findByRole("button", {
      name: /^Retry$/i,
    });
    expect(retryBtn).not.toBeDisabled();

    // Task turns idle -> default room switches to room-origin-501
    currentItem = {
      ...runningItem,
      state: "waiting",
      task_execution: makeTaskExecution("idle"),
    };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={currentItem}
              itemKey="work_item:wi-r2-p01"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("activity-popover-target-changed-banner"),
    ).toBeVisible();
    const driftedRetryBtn = screen.getByRole("button", {
      name: /^Retry$/i,
    });
    expect(driftedRetryBtn).toBeDisabled();
    fireEvent.click(driftedRetryBtn);

    // Also attempt paste & drop while drifted -> zero uploads to room-origin-501
    fireEvent.drop(screen.getByTestId("activity-popover-composer"), {
      dataTransfer: { files: [file] },
    });
    expect(uploadedRooms).toEqual(["room-work-501"]);
    expect(uploadedRooms).not.toContain("room-origin-501");
  });

  it("R2-P0-2: rejects malformed/conflicting ?thread= and cross-tenant URLs in both jump and send parsers", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const fetchedRooms: string[] = [];
    const postedRooms: string[] = [];

    const parentRoom = makeRoom(tenantId, owner, {
      id: "room-parent-r2",
      name: "Parent",
    });
    const threadRoom = makeRoom(tenantId, owner, {
      id: "room-thread-r2",
      kind: "thread",
      name: "Sub-thread",
      parent_room_id: parentRoom.id,
      root_message_id: "root",
    });
    const roomsById = new Map([
      [parentRoom.id, parentRoom],
      [threadRoom.id, threadRoom],
    ]);

    // Malformed empty + valid, conflicting, duplicate, and cross-tenant URLs
    const malformedUrls = [
      `teamhub://rooms/${parentRoom.id}/chat?thread=&thread=root`,
      `teamhub://rooms/${parentRoom.id}/chat?thread=a&thread=b`,
      `teamhub://rooms/${parentRoom.id}/chat?thread=root&thread=root`,
      `room:${parentRoom.id}?thread=&thread=root`,
      `/t/${tenantId}/rooms/${parentRoom.id}/chat?thread=&thread=root`,
      `/rooms/${parentRoom.id}/chat?thread=a&thread=b`,
    ];
    for (const url of malformedUrls) {
      expect(resolveTrackingRoomTarget(url, roomsById, tenantId)).toEqual({
        kind: "invalid_target",
        reason: "malformed_thread",
      });
      expect(
        resolveTrackingItemSourceLink(url, tenantId, roomsById),
      ).toBeNull();
    }

    const crossTenantUrl = `/t/other-tenant/rooms/${parentRoom.id}/chat`;
    expect(
      resolveTrackingRoomTarget(crossTenantUrl, roomsById, tenantId),
    ).toEqual({
      kind: "invalid_target",
      reason: "cross_tenant",
    });
    expect(resolveTrackingRoomTarget(crossTenantUrl, roomsById)).toEqual({
      kind: "invalid_target",
      reason: "cross_tenant",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => {
        fetchedRooms.push(params.roomId!);
        return { items: [] };
      })
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return { message: {} };
      });

    const badTrackingItems: TeamHubNeedsYouTrackingItem[] = [
      {
        content: "Malformed thread link",
        created_at: "2026-12-11T00:00:00Z",
        due_at: "2026-12-12T10:00:00Z",
        id: "trk-bad-thread",
        kind: "question",
        overdue: true,
        snoozed: false,
        source_ref: `teamhub://rooms/${parentRoom.id}/chat?thread=&thread=root`,
        updated_at: "2026-12-12T10:00:00Z",
      },
      {
        content: "Cross-tenant link",
        created_at: "2026-12-11T00:00:00Z",
        due_at: "2026-12-12T10:00:00Z",
        id: "trk-cross-tenant",
        kind: "question",
        overdue: true,
        snoozed: false,
        source_ref: crossTenantUrl,
        updated_at: "2026-12-12T10:00:00Z",
      },
    ];

    for (const trackingItem of badTrackingItems) {
      const { unmount } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <ActivityPopoverHost
                actions={makeMockActions()}
                inbox={makeMockInbox()}
                mode="sidebar"
                model={makeModel({ dueTrackingItems: [trackingItem] })}
                nowMs={Date.parse("2026-12-12T12:00:00Z")}
                onClose={vi.fn()}
                onExplicitJump={vi.fn()}
                onJumpToRoom={vi.fn()}
                onOpenFailedRunLogs={vi.fn()}
                onSelectTarget={vi.fn()}
                roomsById={roomsById}
                routines={[]}
                selectableTargets={[]}
                sinceByRoomId={{}}
                target={{
                  item: trackingItem,
                  kind: "tracking",
                  trackingItemId: trackingItem.id,
                }}
                tenantId={tenantId}
                workItems={[]}
                workingNow={Date.parse("2026-12-12T12:00:00Z")}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        screen.getByTestId("activity-popover-tracking-source-invalid"),
      ).toBeVisible();
      expect(screen.queryByTestId("activity-popover-composer")).toBeNull();
      expect(screen.queryByTestId("activity-popover-open-chat")).toBeNull();
      unmount();
    }

    expect(fetchedRooms).toEqual([]);
    expect(postedRooms).toEqual([]);
  });

  it("R2-P1-1: double-toggling Note only cannot carry room-W attachments into room-O; confirming switch cancels on room-W", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const canceledRooms: string[] = [];
    const sentPayloads: Array<{
      attachmentCount: number;
      roomId: string;
    }> = [];

    runtime.client.uploadMessageAttachment = vi.fn(async () => ({
      content_type: "text/plain",
      filename: "notes.txt",
      id: "upload-w-1",
      sha256: "abc",
      size_bytes: 3,
      storage_key: "k1",
    })) as unknown as typeof runtime.client.uploadMessageAttachment;

    const runningItem = makeWorkItem(tenantId, owner, {
      id: "wi-r2-p11",
      kind: "task",
      number: 511,
      origin_room_id: "room-o-p11",
      state: "in_progress",
      task_execution: makeTaskExecution("running"),
      title: "Cross-room attachment toggle guard",
      work_room_id: "room-w-p11",
    });

    let currentItem: TeamHubWorkItem = runningItem;
    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => currentItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        status: currentItem.task_execution?.status ?? "idle",
        task_id: runningItem.id,
        work_room_id: "room-w-p11",
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        active_items: [],
        history_items: [],
        work_room_id: "room-w-p11",
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on(
        "DELETE",
        "/v0/rooms/{roomId}/message-attachment-uploads/{attachmentUploadId}",
        ({ params }) => {
          canceledRooms.push(params.roomId!);
          return new Response(null, { status: 204 });
        },
      )
      .on("POST", "/v0/rooms/{roomId}/messages", ({ body, params }) => {
        const payload = body as { attachment_upload_ids?: unknown[] };
        sentPayloads.push({
          attachmentCount: payload.attachment_upload_ids?.length ?? 0,
          roomId: params.roomId!,
        });
        return {
          message: {
            author: owner,
            created_at: "2026-12-12T12:00:00Z",
            id: "msg-r2-p11",
            raw_message: "ok",
            room_id: params.roomId!,
            room_seq: 1,
            segments: [{ content: "ok", type: "text" }],
            tenant_id: tenantId,
          },
        };
      });

    const queryClient = makeQueryClient();
    const roomsById = new Map([
      [
        "room-w-p11",
        makeRoom(tenantId, owner, { id: "room-w-p11", name: "Room W" }),
      ],
      [
        "room-o-p11",
        makeRoom(tenantId, owner, { id: "room-o-p11", name: "Room O" }),
      ],
    ]);

    const { container, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={runningItem}
              itemKey="work_item:wi-r2-p11"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Stage file in Room W and type message
    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["doc"], "notes.txt", { type: "text/plain" })],
      },
    });
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "See attached" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled();
    });

    // Task transitions to idle -> current room becomes Room O
    currentItem = {
      ...runningItem,
      state: "waiting",
      task_execution: makeTaskExecution("idle"),
    };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={currentItem}
              itemKey="work_item:wi-r2-p11"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Toggle Note only ON, then OFF -> MUST STILL show cross-room attachment conflict and block Send!
    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));

    expect(
      screen.getByTestId("activity-popover-target-changed-banner"),
    ).toBeVisible();
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();

    // Confirming switch cancels staged attachment on Room W and clears it before allowing send to Room O
    fireEvent.click(
      screen.getByTestId("activity-popover-confirm-retarget-chat"),
    );
    await waitFor(() => {
      expect(canceledRooms).toEqual(["room-w-p11"]);
    });
    expect(screen.queryByTestId("activity-popover-attachments")).toBeNull();
    expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => {
      expect(sentPayloads).toEqual([
        { attachmentCount: 0, roomId: "room-o-p11" },
      ]);
    });
  });

  it("R2-P1-2: freezes all draft mutations while submitting and ignores no-op mode clicks so completion clears the draft", async () => {
    let resolveSubmit: (() => void) | undefined;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        }),
    );

    render(
      <ActivityPopoverComposer
        attachmentRoomId="room-r2-p12"
        canSendToRoom
        itemKey="active_room:room-r2-p12"
        onSubmit={onSubmit}
        placeholder="Send update"
        showDeliveryModeToggle
        showNoteOnlyToggle
      />,
    );

    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Deliver once" },
    });
    const versionBeforeNoOp = getActivityPopoverDraft(
      "active_room:room-r2-p12",
    ).version;

    // Clicking already-selected Queue button must NOT bump draft version
    fireEvent.click(screen.getByTestId("activity-popover-mode-queue"));
    expect(getActivityPopoverDraft("active_room:room-r2-p12").version).toBe(
      versionBeforeNoOp,
    );

    // Stage an attachment, then submit -> all controls freeze during in-flight submit
    const store = composerAttachmentStore(
      activityPopoverAttachmentKey("active_room:room-r2-p12"),
    );
    act(() => {
      store.set([
        {
          clientId: "att-freeze-1",
          file: new File(["x"], "freeze.txt", { type: "text/plain" }),
          progress: 1,
          status: "ready",
        },
      ]);
    });

    fireEvent.click(screen.getByTestId("activity-popover-send"));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    const versionDuringSubmit = getActivityPopoverDraft(
      "active_room:room-r2-p12",
    ).version;
    expect(screen.getByTestId("activity-popover-mode-queue")).toBeDisabled();
    expect(screen.getByTestId("activity-popover-mode-steer")).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-note-only-toggle"),
    ).toBeDisabled();
    expect(screen.getByTestId("activity-popover-input")).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Remove freeze\.txt/i }),
    ).toBeDisabled();

    // Clicking disabled controls while submitting cannot bump version
    fireEvent.click(screen.getByTestId("activity-popover-mode-steer"));
    fireEvent.click(
      screen.getByRole("button", { name: /Remove freeze\.txt/i }),
    );
    expect(getActivityPopoverDraft("active_room:room-r2-p12").version).toBe(
      versionDuringSubmit,
    );

    // When submit resolves, draft MUST clear completely so duplicate send is impossible
    await act(async () => {
      resolveSubmit?.();
    });
    expect(getActivityPopoverDraft("active_room:room-r2-p12").text).toBe("");
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();
  });

  it("R2-P1-3: reuses the exact same Idempotency-Key across timeout/error retries and rotates only after edits", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const roomIdemKeys: string[] = [];
    let roomAttempts = 0;

    runtime.server
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params, request }) => {
        roomAttempts += 1;
        roomIdemKeys.push(request.headers.get("Idempotency-Key") ?? "");
        if (roomAttempts === 1) {
          return Response.json(
            { error: { code: "TIMEOUT", message: "gateway timeout" } },
            { status: 504 },
          );
        }
        return {
          message: {
            author: owner,
            created_at: "2026-12-12T12:00:00Z",
            id: `msg-idem-${roomAttempts}`,
            raw_message: "ok",
            room_id: params.roomId!,
            room_seq: roomAttempts,
            segments: [{ content: "ok", type: "text" }],
            tenant_id: tenantId,
          },
        };
      });

    const queryClient = makeQueryClient();
    const room = makeRoom(tenantId, owner, {
      id: "room-r2-p13",
      name: "Idem Room",
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActivityPopoverComposer
            attachmentRoomId={room.id}
            canSendToRoom
            itemKey="active_room:room-r2-p13"
            onSubmit={async (payload) => {
              await sendPopoverRoomMessage({
                attachments: payload.attachments,
                body: payload.body,
                client: runtime.client,
                idempotencyKey: payload.idempotencyKey,
                queryClient,
                roomId: room.id,
                tenantId,
              });
            }}
            placeholder="Reply"
            targetRoomId={room.id}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1st attempt fails (504)
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Charge once" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    expect(
      await screen.findByTestId("activity-popover-composer-error"),
    ).toBeVisible();

    // 2nd attempt (retry unchanged draft) -> MUST reuse exact same Idempotency-Key
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => {
      expect(roomIdemKeys).toHaveLength(2);
    });
    expect(roomIdemKeys[0]).toBeTruthy();
    expect(roomIdemKeys[1]).toBe(roomIdemKeys[0]);

    // Fresh message after success -> MUST get a fresh Idempotency-Key
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Second distinct message" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => {
      expect(roomIdemKeys).toHaveLength(3);
    });
    expect(roomIdemKeys[2]).toBeTruthy();
    expect(roomIdemKeys[2]).not.toBe(roomIdemKeys[0]);
  });

  it("R2-P1-4: migrates failed suggestion follow-up note onto created Work Item and survives switching away and back", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    let promoteCalls = 0;
    const commentIdemKeys: string[] = [];

    const createdWorkItem = makeWorkItem(tenantId, owner, {
      id: "wi-migrated-r2",
      number: 707,
      origin_room_id: "room-mig-r2",
      title: "Clean up stale flags",
    });
    const otherWorkItem = makeWorkItem(tenantId, owner, {
      id: "wi-other-r2",
      number: 708,
      origin_room_id: "room-mig-r2",
      title: "Unrelated item B",
    });

    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        () => {
          promoteCalls += 1;
          return { work_item_id: createdWorkItem.id };
        },
      )
      .on(
        "POST",
        "/v0/work-items/{workItemId}/comments",
        ({ body, request }) => {
          commentIdemKeys.push(request.headers.get("Idempotency-Key") ?? "");
          if (commentIdemKeys.length === 1) {
            return Response.json(
              { error: { code: "INTERNAL", message: "comment failed" } },
              { status: 500 },
            );
          }
          return {
            comment: {
              author: owner,
              body: (body as { body: string }).body,
              created_at: "2026-12-12T12:00:00Z",
              id: "cmt-mig-ok",
              work_item_id: createdWorkItem.id,
            },
          };
        },
      )
      .on("GET", "/v0/work-items/{workItemId}", ({ params }) =>
        params.workItemId === otherWorkItem.id
          ? otherWorkItem
          : createdWorkItem,
      )
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }));

    const room = makeRoom(tenantId, owner, {
      id: "room-mig-r2",
      name: "Ops Chat",
    });

    function HostHarness() {
      const [target, setTarget] = useState<
        Parameters<typeof ActivityPopoverHost>[0]["target"]
      >({
        agentActorId: "actor-ops",
        agentName: "Ops Helper",
        canManage: true,
        id: "sug-mig-r2",
        kind: "suggestion",
        summary: "Clean up stale flags",
        title: "Clean up stale flags",
      });

      return (
        <>
          <button
            data-testid="switch-to-other"
            onClick={() =>
              setTarget({ kind: "work_item", workItemId: otherWorkItem.id })
            }
            type="button"
          >
            Other
          </button>
          <button
            data-testid="switch-back-migrated"
            onClick={() =>
              setTarget({ kind: "work_item", workItemId: createdWorkItem.id })
            }
            type="button"
          >
            Back
          </button>
          <ActivityPopoverHost
            actions={makeMockActions()}
            inbox={makeMockInbox()}
            mode="sidebar"
            model={makeModel()}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onClose={vi.fn()}
            onExplicitJump={vi.fn()}
            onJumpToRoom={vi.fn()}
            onOpenFailedRunLogs={vi.fn()}
            onSelectTarget={setTarget}
            roomsById={new Map([[room.id, room]])}
            routines={[]}
            selectableTargets={[]}
            sinceByRoomId={{}}
            target={target}
            tenantId={tenantId}
            workItems={[createdWorkItem, otherWorkItem]}
            workingNow={Date.parse("2026-12-12T12:00:00Z")}
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <HostHarness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Submit suggestion with note -> promote succeeds, comment fails, host switches to created Work Item
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Skip billing flags" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-suggestion-start"));

    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        `work_item:${createdWorkItem.id}`,
      );
    });
    expect(
      screen.getByTestId("activity-popover-suggestion-retry-hint"),
    ).toBeVisible();
    expect(
      screen.getByTestId("activity-popover-suggestion-retry-preview"),
    ).toHaveTextContent("Skip billing flags");
    // Work Item main composer draft and Note only mode remain untouched
    expect(screen.getByTestId("activity-popover-input")).toHaveValue("");
    expect(
      screen.getByTestId("activity-popover-note-only-toggle"),
    ).toHaveAttribute("aria-checked", "false");

    // Switch away to item B, then return to created Work Item -> retry entry is preserved!
    fireEvent.click(screen.getByTestId("switch-to-other"));
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        `work_item:${otherWorkItem.id}`,
      );
    });
    fireEvent.click(screen.getByTestId("switch-back-migrated"));
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        `work_item:${createdWorkItem.id}`,
      );
    });
    expect(
      screen.getByTestId("activity-popover-suggestion-retry-hint"),
    ).toBeVisible();
    expect(
      screen.getByTestId("activity-popover-suggestion-retry-preview"),
    ).toHaveTextContent("Skip billing flags");

    // Retry via dedicated Retry note button -> sends exact same Idempotency-Key with ZERO second promote
    fireEvent.click(
      screen.getByTestId("activity-popover-suggestion-retry-send"),
    );
    await waitFor(() => {
      expect(commentIdemKeys).toHaveLength(2);
    });
    expect(promoteCalls).toBe(1);
    expect(commentIdemKeys[0]).toBeTruthy();
    expect(commentIdemKeys[1]).toBe(commentIdemKeys[0]);
    await waitFor(() => {
      expect(
        screen.queryByTestId("activity-popover-suggestion-retry-hint"),
      ).toBeNull();
    });
    expect(
      getPromotedSuggestionWorkItem("suggestion:actor-ops:sug-mig-r2"),
    ).toBeUndefined();
  });

  it("R2-P1-5: late async completion from item A never closes or hijacks newly selected item B", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    let resolveTrackingAct: ((value: unknown) => void) | undefined;
    let resolveSuggestionPromote: ((value: unknown) => void) | undefined;

    const itemB = makeWorkItem(tenantId, owner, {
      id: "wi-target-b",
      number: 808,
      title: "Active Target B",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
        items: [
          {
            can_mute: false,
            category: "tracking_todo",
            created_at: "2026-12-12T08:00:00Z",
            fact: "Slow tracking item A",
            id: "ah-slow-a",
            priority: "high",
            source: "due_followup",
            tracking_item: {
              kind: "todo",
              revision: 3,
              tracking_item_id: "trk-slow-a",
            },
          },
        ],
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        () =>
          new Promise((resolve) => {
            resolveTrackingAct = resolve;
          }),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        () =>
          new Promise((resolve) => {
            resolveSuggestionPromote = resolve;
          }),
      )
      .on("GET", "/v0/work-items/{workItemId}", () => itemB)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }));

    const trackingA: TeamHubNeedsYouTrackingItem = {
      content: "Slow tracking item A",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-slow-a",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "wiki:ops",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const onClose = vi.fn();

    function SwitchHarness() {
      const [target, setTarget] = useState<
        Parameters<typeof ActivityPopoverHost>[0]["target"]
      >({
        item: trackingA,
        kind: "tracking",
        trackingItemId: trackingA.id,
      });
      return (
        <>
          <button
            data-testid="switch-to-b"
            onClick={() =>
              setTarget({ kind: "work_item", workItemId: itemB.id })
            }
            type="button"
          >
            Go B
          </button>
          <button
            data-testid="switch-to-sug"
            onClick={() =>
              setTarget({
                agentActorId: "actor-ops",
                agentName: "Ops Helper",
                canManage: true,
                id: "sug-slow-a",
                kind: "suggestion",
                summary: "Slow suggestion",
                title: "Slow suggestion",
              })
            }
            type="button"
          >
            Go Sug
          </button>
          <ActivityPopoverHost
            actions={makeMockActions()}
            inbox={makeMockInbox()}
            mode="sidebar"
            model={makeModel({ dueTrackingItems: [trackingA] })}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onClose={onClose}
            onExplicitJump={vi.fn()}
            onJumpToRoom={vi.fn()}
            onOpenFailedRunLogs={vi.fn()}
            onSelectTarget={setTarget}
            roomsById={new Map()}
            routines={[]}
            selectableTargets={[]}
            sinceByRoomId={{}}
            target={target}
            tenantId={tenantId}
            workItems={[itemB]}
            workingNow={Date.parse("2026-12-12T12:00:00Z")}
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <SwitchHarness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Trigger complete on Tracking A, then switch to Item B before it settles
    await waitFor(() => {
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled();
    });
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    fireEvent.click(screen.getByTestId("switch-to-b"));
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        `work_item:${itemB.id}`,
      );
    });

    await act(async () => {
      resolveTrackingAct?.({
        revision: 4,
        status: "completed",
        tracking_item_id: trackingA.id,
      });
    });

    // Late tracking completion must NOT close Item B
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
      "data-popover-target-key",
      `work_item:${itemB.id}`,
    );

    // 2. Trigger promote on Suggestion A, then switch to Item B before it settles
    fireEvent.click(screen.getByTestId("switch-to-sug"));
    fireEvent.click(screen.getByTestId("activity-popover-suggestion-start"));
    fireEvent.click(screen.getByTestId("switch-to-b"));
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        `work_item:${itemB.id}`,
      );
    });

    await act(async () => {
      resolveSuggestionPromote?.({ work_item_id: "wi-late-hijack" });
    });

    // Late suggestion promotion must NOT hijack Item B
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
      "data-popover-target-key",
      `work_item:${itemB.id}`,
    );
  });

  it("R2-P1-6: uses newer feed revision (8) over older conflict revision (6) and disables actions when item vanishes", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const sentRevisions: number[] = [];
    let feedRevision: number | null = 5;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
        items:
          feedRevision === null
            ? []
            : [
                {
                  can_mute: false,
                  category: "tracking_todo",
                  created_at: "2026-12-12T08:00:00Z",
                  fact: "Verify revision precedence",
                  id: "ah-trk-r2-p16",
                  priority: "high",
                  source: "due_followup",
                  tracking_item: {
                    kind: "todo",
                    revision: feedRevision,
                    tracking_item_id: "trk-r2-p16",
                  },
                },
              ],
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const rev = (body as { expected_revision: number }).expected_revision;
          sentRevisions.push(rev);
          if (rev === 5) {
            feedRevision = 6;
            return Response.json(
              { error: { code: "CONFLICT", message: "stale" } },
              { status: 409 },
            );
          }
          return {
            revision: rev + 1,
            status: "rescheduled",
            tracking_item_id: "trk-r2-p16",
          };
        },
      );

    const trackingItem: TeamHubNeedsYouTrackingItem = {
      content: "Verify revision precedence",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-r2-p16",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "wiki:ops",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const queryClient = makeQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={trackingItem}
              itemKey="tracking:trk-r2-p16"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              roomsById={new Map()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Send 5 -> 409 refreshes conflictRevision to 6
    await waitFor(() => {
      expect(
        screen.getByTestId("activity-popover-tracking-reschedule"),
      ).not.toBeDisabled();
    });
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/refreshed/i);
    expect(sentRevisions).toEqual([5]);

    // 2. Feed advances to 8 -> clicking must send 8 (NOT stale 6)
    feedRevision = 8;
    await act(async () => {
      await queryClient.refetchQueries();
    });
    await waitFor(() => {
      const cached = queryClient.getQueryData<{
        items?: Array<{ tracking_item?: { revision?: number } }>;
      }>(["teamhub", tenantId, "action-home", "feed"]);
      expect(cached?.items?.[0]?.tracking_item?.revision).toBe(8);
    });
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));
    await waitFor(() => {
      expect(sentRevisions).toEqual([5, 8]);
    });

    // 3. Item disappears from feed -> buttons disable and gone notice appears
    feedRevision = null;
    await act(async () => {
      await queryClient.refetchQueries();
    });
    expect(
      await screen.findByTestId("activity-popover-tracking-gone"),
    ).toBeVisible();
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-tracking-reschedule"),
    ).toBeDisabled();
  });

  it("R2-P1-7: sanitizes raw errors and run_id in Simple Mode across composer and suggestion actions", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
      () =>
        Response.json(
          {
            error: {
              code: "INTERNAL",
              message: "run_id=run_leak_999 SQLSTATE 42P01 crash",
            },
          },
          { status: 500 },
        ),
    );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider value={simpleInterfaceContextValue()}>
            <MemoryRouter>
              <SuggestionPopoverView
                itemKey="suggestion:actor-ops:sug-simple-err"
                onClose={vi.fn()}
                onPromoted={vi.fn()}
                suggestion={{
                  agentActorId: "actor-ops",
                  agentName: "Ops Helper",
                  canManage: true,
                  id: "sug-simple-err",
                  kind: "suggestion",
                  summary: "Check status",
                  title: "Check status",
                }}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Top Start toast must hide raw run_id / SQLSTATE
    fireEvent.click(screen.getByTestId("activity-popover-suggestion-start"));
    await waitFor(() => {
      expect(getToastsSnapshot().length).toBeGreaterThan(0);
    });
    for (const toast of getToastsSnapshot()) {
      expect(toast.message).not.toContain("run_leak_999");
      expect(toast.message).not.toContain("SQLSTATE");
    }

    // Bottom composer inline error must also hide raw run_id / SQLSTATE
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Extra instruction" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    const composerErr = await screen.findByTestId(
      "activity-popover-composer-error",
    );
    expect(composerErr.textContent).not.toContain("run_leak_999");
    expect(composerErr.textContent).not.toContain("SQLSTATE");
  });

  it("R2-P2-1: clicking Open in chat skips restoring focus back to the Live Center sidebar row", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, {
      id: "room-jump-focus",
      name: "Destination Chat",
    });
    const workItem = makeWorkItem(tenantId, owner, {
      id: "wi-jump-focus",
      number: 61,
      origin_room_id: room.id,
      state: "open",
      title: "Jump without stealing focus",
    });

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({
        items: [workItem],
      }))
      .on("GET", "/v0/work-items/{workItemId}", () => workItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        due_tracking_items: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${tenantId}/rooms/room-other/chat`]}
          >
            <LocationEcho />
            <LiveCenterPanel
              activeRoomId="room-other"
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[room]}
              runningRoomIds={[]}
              runningTasks={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const rowBtn = await screen.findByRole("button", {
      name: /#61 Jump without stealing focus/i,
    });
    rowBtn.focus();
    fireEvent.click(rowBtn);

    const openInChatBtn = await screen.findByTestId(
      "activity-popover-open-chat",
    );
    fireEvent.click(openInChatBtn);

    await waitFor(() => {
      expect(screen.getByTestId("current-location")).toHaveTextContent(
        `/t/${tenantId}/rooms/${room.id}/chat`,
      );
    });

    // Wait past animation frames to verify sidebar row did NOT steal focus back
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 40));
    });
    expect(document.activeElement).not.toBe(rowBtn);
  });

  it("R2-P2-2: ArrowUp/ArrowDown keyboard navigation includes visible Up Next suggestion rows", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const agentActor = {
      display_name: "Ops Helper",
      id: "actor-ops-nav",
      kind: "agent" as const,
      tenant_id: tenantId,
    };
    const room = makeRoom(tenantId, owner, {
      direct_peer: agentActor,
      id: "room-nav-upnext",
      kind: "direct",
      name: "Ops Helper",
    });
    const routine: TeamHubRoutine = {
      cadence: {
        kind: "rrule",
        rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
        timezone: "UTC",
      },
      created_at: "2026-12-01T00:00:00Z",
      created_by_actor_id: owner.id,
      enabled: true,
      id: "rtn-nav-1",
      instruction: "Check deploys",
      name: "Morning Deploy Check",
      revision: 1,
      room_id: room.id,
      updated_at: "2026-12-12T11:00:00Z",
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({
        items: [routine],
      }))
      .on("GET", "/v0/routines/{routineId}/runs", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor: agentActor,
            created_by: owner,
            id: agentActor.id,
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/look-around", () => ({
        enabled: true,
        last_status: "idle",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions",
        () => ({
          items: [
            {
              id: "sug-nav-1",
              status: "open",
              summary: "Investigate alert spike overnight",
              title: "Review nightly alert",
            },
          ],
        }),
      )
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        due_tracking_items: [],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              activeRoomId={room.id}
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[room]}
              runningRoomIds={[]}
              runningTasks={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Wait for both routine and Up Next suggestion rows to load
    const routineBtn = await screen.findByRole("button", {
      name: /^Morning Deploy Check\b/,
    });
    expect(await screen.findByText(/Review nightly alert/i)).toBeVisible();

    // Open routine -> stepper shows 1/2 (routine + suggestion)
    fireEvent.click(routineBtn);
    const popover = await screen.findByTestId("activity-popover-panel");
    expect(popover).toHaveAttribute(
      "data-popover-target-key",
      "routine:rtn-nav-1",
    );
    expect(within(popover).getByText("1/2")).toBeVisible();

    // ArrowDown steps directly onto the Up Next suggestion row
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        "suggestion:actor-ops-nav:sug-nav-1",
      );
    });
    expect(
      within(screen.getByTestId("activity-popover-panel")).getByText("2/2"),
    ).toBeVisible();

    // ArrowUp steps back to routine
    fireEvent.keyDown(window, { key: "ArrowUp" });
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        "routine:rtn-nav-1",
      );
    });
  });

  it("R2-P2-3: revokes image ObjectURLs on draft clear and never allocates empty attachment stores on read-only lookups", async () => {
    const createSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-preview-1");
    const revokeSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const originalImage = globalThis.Image;
    class ImmediateImage {
      naturalHeight = 100;
      naturalWidth = 100;
      onerror: (() => void) | null = null;
      onload: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", ImmediateImage);

    try {
      // Read-only draft check must return false without allocating any Map entry
      const mapSetSpy = vi.spyOn(Map.prototype, "set");
      const untouchedKey = "work_item:never-opened-r2-p23";
      expect(hasUnsentActivityPopoverDraft(untouchedKey)).toBe(false);
      expect(mapSetSpy).not.toHaveBeenCalled();
      mapSetSpy.mockRestore();
      // Setting empty text must not leak any draft entry
      setActivityPopoverDraft(untouchedKey, { text: "" });
      expect(hasUnsentActivityPopoverDraft(untouchedKey)).toBe(false);

      // Stage an image file, trigger local preview decode, then clear draft -> revokeObjectURL called
      const activeKey = "work_item:img-revoke-r2-p23";
      const imageFile = new File([new Uint8Array([1, 2, 3])], "shot.png", {
        type: "image/png",
      });
      await decodeLocalImage(imageFile);
      expect(createSpy).toHaveBeenCalledTimes(1);

      const store = composerAttachmentStore(
        activityPopoverAttachmentKey(activeKey),
      );
      store.set([
        {
          clientId: "att-img-1",
          file: imageFile,
          progress: 1,
          status: "ready",
        },
      ]);
      expect(hasUnsentActivityPopoverDraft(activeKey)).toBe(true);

      clearActivityPopoverDraft(activeKey);
      expect(revokeSpy).toHaveBeenCalledWith("blob:mock-preview-1");
      expect(hasUnsentActivityPopoverDraft(activeKey)).toBe(false);
    } finally {
      vi.stubGlobal("Image", originalImage);
    }
  });

  it("R2-P2-4: surfaces unavailable state instead of eternal Connecting when work-item query returns 403", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () =>
        Response.json(
          { error: { code: "FORBIDDEN", message: "access denied" } },
          { status: 403 },
        ),
      )
      .on("GET", "/v0/tasks/{taskId}/conversation", () => ({
        inputs: [],
        runs: [],
      }));

    const task: TenantRunningTask = {
      assignee_agent_id: "actor-ops",
      origin_room_id: "room-origin-403",
      started_at: "2026-12-12T11:55:00Z",
      status: "running",
      task_id: "task-bg-403",
      title: "Restricted background task",
      work_item_id: "task-bg-403",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <RunningTaskPopoverView
              itemKey="running_task:task-bg-403"
              now={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              roomsById={new Map()}
              task={task}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("activity-popover-task-room-unavailable"),
    ).toBeVisible();
    expect(screen.getByTestId("activity-popover-input")).toBeDisabled();
    expect(screen.getByTestId("activity-popover-input")).toHaveAttribute(
      "placeholder",
      expect.not.stringMatching(/Connecting/i),
    );
  });
});

describe("Activity Popover regressions (Codex Round 3)", () => {
  beforeEach(async () => {
    await setLanguage("en");
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("R3-P0-1: double-toggling Note only then deleting the last W attachment STILL keeps origin room lock until explicit retarget", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const uploadedRooms: string[] = [];
    const postedRooms: string[] = [];

    runtime.client.uploadMessageAttachment = vi.fn(async (roomId: string) => {
      uploadedRooms.push(roomId);
      return {
        content_type: "text/plain",
        filename: "w.txt",
        id: `upload-${uploadedRooms.length}`,
        sha256: "abc",
        size_bytes: 3,
        storage_key: "k1",
      };
    }) as unknown as typeof runtime.client.uploadMessageAttachment;

    const runningItem = makeWorkItem(tenantId, owner, {
      id: "wi-r3-p01",
      kind: "task",
      number: 901,
      origin_room_id: "room-o-r3",
      state: "in_progress",
      task_execution: makeTaskExecution("running"),
      title: "Persistent origin room lock check",
      work_room_id: "room-w-r3",
    });
    let currentItem: TeamHubWorkItem = runningItem;

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => currentItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        status: currentItem.task_execution?.status ?? "idle",
        task_id: runningItem.id,
        work_room_id: "room-w-r3",
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        active_items: [],
        history_items: [],
        work_room_id: "room-w-r3",
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on(
        "DELETE",
        "/v0/rooms/{roomId}/message-attachment-uploads/{attachmentUploadId}",
        () => new Response(null, { status: 204 }),
      )
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return {
          message: {
            author: owner,
            created_at: "2026-12-12T12:00:00Z",
            id: "msg-r3-p01",
            raw_message: "ok",
            room_id: params.roomId!,
            room_seq: 1,
            segments: [{ content: "ok", type: "text" }],
            tenant_id: tenantId,
          },
        };
      });

    const queryClient = makeQueryClient();
    const roomsById = new Map([
      [
        "room-w-r3",
        makeRoom(tenantId, owner, { id: "room-w-r3", name: "Work Room W" }),
      ],
      [
        "room-o-r3",
        makeRoom(tenantId, owner, { id: "room-o-r3", name: "Origin Room O" }),
      ],
    ]);

    const { container, rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={runningItem}
              itemKey="work_item:wi-r3-p01"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Draft text + attach file in W
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Private worker steering text" },
    });
    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["w"], "worker-only.txt", { type: "text/plain" })],
      },
    });
    await waitFor(() => {
      expect(uploadedRooms).toEqual(["room-w-r3"]);
    });

    // 2. Task turns idle -> default room becomes O
    currentItem = {
      ...runningItem,
      state: "waiting",
      task_execution: makeTaskExecution("idle"),
    };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={currentItem}
              itemKey="work_item:wi-r3-p01"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 3. Toggle Note only ON -> OFF, then manually delete the last W attachment
    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    fireEvent.click(
      screen.getByRole("button", { name: /Remove worker-only\.txt/i }),
    );

    // 4. MUST STILL show drift banner, block send, and block any new upload to O!
    expect(
      screen.getByTestId("activity-popover-target-changed-banner"),
    ).toBeVisible();
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();
    expect(screen.queryByTestId("activity-popover-attach")).toBeNull();
    fireEvent.drop(screen.getByTestId("activity-popover-composer"), {
      dataTransfer: {
        files: [new File(["new"], "leak.txt", { type: "text/plain" })],
      },
    });
    expect(uploadedRooms).toEqual(["room-w-r3"]);
    expect(postedRooms).toEqual([]);

    // 5. Only explicit confirmation unlocks sending to O
    fireEvent.click(
      screen.getByTestId("activity-popover-confirm-retarget-chat"),
    );
    expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => {
      expect(postedRooms).toEqual(["room-o-r3"]);
    });
  });

  it("R3-P1-1: unifies row jump and popover parsers for cross-tenant links, ?thread=<childRoomId>, and room:parent?m=M", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const postedBodies: Array<{
      context_message_ids?: string[];
      roomId: string;
    }> = [];

    const parentRoom = makeRoom(tenantId, owner, {
      id: "room-parent-r3",
      name: "Parent Ops",
    });
    const childWithRoot = makeRoom(tenantId, owner, {
      id: "room-thread-child-1",
      kind: "thread",
      name: "Thread With Root",
      parent_room_id: parentRoom.id,
      root_message_id: "msg-root-xyz",
    });
    const childWithoutRoot = makeRoom(tenantId, owner, {
      id: "room-thread-child-2",
      kind: "thread",
      name: "Thread Without Root",
      parent_room_id: parentRoom.id,
      root_message_id: undefined,
    });
    const roomsById = new Map([
      [parentRoom.id, parentRoom],
      [childWithRoot.id, childWithRoot],
      [childWithoutRoot.id, childWithoutRoot],
    ]);

    // 1. Cross-tenant link rejected completely (no fallback to /library/remembered)
    const crossTenantRef = `/t/other-tenant/rooms/${parentRoom.id}/chat`;
    expect(
      resolveTrackingItemSourceLink(crossTenantRef, tenantId, roomsById),
    ).toBeNull();
    const onJumpToHref = vi.fn();
    const onSelectTracking = vi.fn();
    const { unmount } = render(
      <MemoryRouter>
        <LiveCenterDueTrackingRow
          item={{
            content: "Cross-tenant item",
            created_at: "2026-12-11T00:00:00Z",
            due_at: "2026-12-12T10:00:00Z",
            id: "trk-cross-row",
            kind: "todo",
            overdue: true,
            snoozed: false,
            source_ref: crossTenantRef,
            updated_at: "2026-12-12T10:00:00Z",
          }}
          locale="en-US"
          onJumpToHref={onJumpToHref}
          onSelectTracking={onSelectTracking}
          roomsById={roomsById}
          tenantId={tenantId}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: /Cross-tenant item/i }),
      { metaKey: true },
    );
    expect(onJumpToHref).not.toHaveBeenCalled();
    unmount();

    // 2. ?thread=<childRoomId> maps identically to canonical ?thread=<root_message_id>
    const childThreadRef = `teamhub://rooms/${parentRoom.id}/chat?thread=${childWithRoot.id}&m=msg-sub-7`;
    expect(
      resolveTrackingRoomTarget(childThreadRef, roomsById, tenantId),
    ).toEqual({
      kind: "resolved",
      messageId: "msg-sub-7",
      roomId: childWithRoot.id,
      threadRootId: "msg-root-xyz",
    });
    expect(
      resolveTrackingItemSourceLink(childThreadRef, tenantId, roomsById)?.href,
    ).toBe(
      `/t/${tenantId}/rooms/${parentRoom.id}/chat?thread=msg-root-xyz&message=msg-sub-7`,
    );

    // Thread room without root_message_id never fabricates threadRootId = childRoomId
    const childNoRootRef = `teamhub://rooms/${parentRoom.id}/chat?thread=${childWithoutRoot.id}`;
    expect(
      resolveTrackingRoomTarget(childNoRootRef, roomsById, tenantId),
    ).toEqual({
      kind: "resolved",
      messageId: undefined,
      roomId: childWithoutRoot.id,
      threadRootId: undefined,
    });
    expect(
      resolveTrackingItemSourceLink(childNoRootRef, tenantId, roomsById)?.href,
    ).toBe(`/t/${tenantId}/rooms/${childWithoutRoot.id}/chat`);

    // 3. room:parent?m=M preserves messageId for both jump href and context_message_ids
    const shortMRef = `room:${parentRoom.id}?m=msg-short-m`;
    expect(resolveTrackingRoomTarget(shortMRef, roomsById, tenantId)).toEqual({
      kind: "resolved",
      messageId: "msg-short-m",
      roomId: parentRoom.id,
    });
    expect(
      resolveTrackingItemSourceLink(shortMRef, tenantId, roomsById)?.href,
    ).toBe(`/t/${tenantId}/rooms/${parentRoom.id}/chat?message=msg-short-m`);

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
        items: [
          {
            can_mute: false,
            category: "tracking_todo",
            created_at: "2026-12-12T08:00:00Z",
            fact: "Reply to short ?m= ref",
            id: "ah-short-m",
            priority: "high",
            source: "due_followup",
            tracking_item: {
              kind: "todo",
              revision: 2,
              tracking_item_id: "trk-short-m",
            },
          },
        ],
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ body, params }) => {
        postedBodies.push({
          context_message_ids: (body as { context_message_ids?: string[] })
            .context_message_ids,
          roomId: params.roomId!,
        });
        return {
          message: {
            author: owner,
            created_at: "2026-12-12T12:00:00Z",
            id: "msg-sent-m",
            raw_message: "Done",
            room_id: params.roomId!,
            room_seq: 1,
            segments: [{ content: "Done", type: "text" }],
            tenant_id: tenantId,
          },
        };
      });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={{
                content: "Reply to short ?m= ref",
                created_at: "2026-12-11T00:00:00Z",
                due_at: "2026-12-12T10:00:00Z",
                id: "trk-short-m",
                kind: "todo",
                overdue: true,
                snoozed: false,
                source_ref: shortMRef,
                updated_at: "2026-12-12T10:00:00Z",
              }}
              itemKey="tracking:trk-short-m"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Followed up" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));

    await waitFor(() => {
      expect(postedBodies).toEqual([
        {
          context_message_ids: ["msg-short-m"],
          roomId: parentRoom.id,
        },
      ]);
    });
  });

  it("R3-P1-2: binds Idempotency-Key strictly to normalized request fingerprint across edits, remount attachment removal, and whitespace-only retries", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    let uploadSeq = 0;
    const sentKeys: string[] = [];

    runtime.client.uploadMessageAttachment = vi.fn(async () => {
      uploadSeq += 1;
      return {
        content_type: "text/plain",
        filename: `f-${uploadSeq}.txt`,
        id: `up-${uploadSeq}`,
        sha256: "abc",
        size_bytes: 2,
        storage_key: `k-${uploadSeq}`,
      };
    }) as unknown as typeof runtime.client.uploadMessageAttachment;

    runtime.server
      .on(
        "DELETE",
        "/v0/rooms/{roomId}/message-attachment-uploads/{attachmentUploadId}",
        () => new Response(null, { status: 204 }),
      )
      .on("POST", "/v0/rooms/{roomId}/messages", ({ request }) => {
        sentKeys.push(request.headers.get("Idempotency-Key") ?? "");
        return Response.json(
          { error: { code: "TIMEOUT", message: "timeout" } },
          { status: 504 },
        );
      });

    const queryClient = makeQueryClient();
    const roomId = "room-r3-p12";

    const renderComposer = (itemKey: string) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActivityPopoverComposer
            attachmentRoomId={roomId}
            canSendToRoom
            itemKey={itemKey}
            onSubmit={async (payload) => {
              await sendPopoverRoomMessage({
                attachments: payload.attachments,
                body: payload.body,
                client: runtime.client,
                idempotencyKey: payload.idempotencyKey,
                queryClient,
                roomId,
                tenantId,
              });
            }}
            placeholder="Reply"
            targetRoomId={roomId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    // Case 1: Pure text trailing-space change MUST reuse the exact same Idempotency-Key
    const first = render(renderComposer("active_room:r3-text"));
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Charge once" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(sentKeys).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );

    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Charge once   " },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(sentKeys).toHaveLength(2));
    expect(sentKeys[1]).toBe(sentKeys[0]);
    first.unmount();

    // Case 2: With attachment -> timeout -> edit body -> MUST rotate key;
    // add second attachment -> MUST rotate key; remount + remove attachment -> MUST rotate key
    sentKeys.length = 0;
    const itemKey = "active_room:r3-att";
    const second = render(renderComposer(itemKey));
    const fileInput =
      second.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(fileInput, {
      target: { files: [new File(["a"], "a.txt", { type: "text/plain" })] },
    });
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Draft v1" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );

    // Attempt 1 (v1 + a.txt) -> 504
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(sentKeys).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );

    // Edit text to v2 (still with a.txt) -> MUST rotate Idempotency-Key!
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Draft v2" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(sentKeys).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );
    expect(sentKeys[1]).not.toBe(sentKeys[0]);

    // Add second file b.txt -> MUST rotate Idempotency-Key!
    const liveFileInput =
      second.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(liveFileInput, {
      target: { files: [new File(["b"], "b.txt", { type: "text/plain" })] },
    });
    expect(await screen.findByText("b.txt")).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(sentKeys).toHaveLength(3));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );
    expect(sentKeys[2]).not.toBe(sentKeys[1]);

    // Unmount and remount composer, then delete b.txt -> MUST rotate Idempotency-Key!
    second.unmount();
    render(renderComposer(itemKey));
    fireEvent.click(screen.getByRole("button", { name: /Remove b\.txt/i }));
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(sentKeys).toHaveLength(4));
    expect(sentKeys[3]).not.toBe(sentKeys[2]);
    expect(sentKeys[3]).not.toBe(sentKeys[0]);
    expect(owner.id).toBeTruthy();
  });

  it("R3-P1-3 & R3-P2-2: late suggestion note failure NEVER overwrites new Work Item draft/mode, and Discard reclaims map state", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    let rejectComment: ((reason?: unknown) => void) | undefined;
    const commentIdemKeys: string[] = [];

    const createdItem = makeWorkItem(tenantId, owner, {
      id: "wi-r3-p13",
      number: 913,
      origin_room_id: "room-r3-p13",
      title: "Late suggestion note target",
    });
    const room = makeRoom(tenantId, owner, {
      id: "room-r3-p13",
      name: "Room 913",
    });

    runtime.server
      .on(
        "POST",
        "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
        () => ({ work_item_id: createdItem.id }),
      )
      .on("POST", "/v0/work-items/{workItemId}/comments", ({ request }) => {
        commentIdemKeys.push(request.headers.get("Idempotency-Key") ?? "");
        return new Promise((_resolve, reject) => {
          rejectComment = reject;
        });
      })
      .on("GET", "/v0/work-items/{workItemId}", () => createdItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }));

    function Harness() {
      const [target, setTarget] = useState<
        Parameters<typeof ActivityPopoverHost>[0]["target"]
      >({
        agentActorId: "actor-ops",
        agentName: "Ops Helper",
        canManage: true,
        id: "sug-r3-p13",
        kind: "suggestion",
        summary: "Late note test",
        title: "Late note test",
      });
      return (
        <>
          <button
            data-testid="open-new-wi"
            onClick={() =>
              setTarget({ kind: "work_item", workItemId: createdItem.id })
            }
            type="button"
          >
            Open WI
          </button>
          <ActivityPopoverHost
            actions={makeMockActions()}
            inbox={makeMockInbox()}
            mode="sidebar"
            model={makeModel()}
            nowMs={Date.parse("2026-12-12T12:00:00Z")}
            onClose={vi.fn()}
            onExplicitJump={vi.fn()}
            onJumpToRoom={vi.fn()}
            onOpenFailedRunLogs={vi.fn()}
            onSelectTarget={setTarget}
            roomsById={new Map([[room.id, room]])}
            routines={[]}
            selectableTargets={[]}
            sinceByRoomId={{}}
            target={target}
            tenantId={tenantId}
            workItems={[createdItem]}
            workingNow={Date.parse("2026-12-12T12:00:00Z")}
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <Harness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Start suggestion with extra note; promote finishes and comment stays pending
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Original suggestion follow-up" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-suggestion-start"));
    await waitFor(() => expect(commentIdemKeys).toHaveLength(1));

    // 2. User opens the created Work Item and writes a brand-new Room reply draft
    fireEvent.click(screen.getByTestId("open-new-wi"));
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-panel")).toHaveAttribute(
        "data-popover-target-key",
        `work_item:${createdItem.id}`,
      );
    });
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "My fresh chat reply" },
    });
    expect(
      screen.getByTestId("activity-popover-note-only-toggle"),
    ).toHaveAttribute("aria-checked", "false");

    // 3. Late suggestion comment now fails -> MUST NOT overwrite user's draft or Note only mode!
    await act(async () => {
      rejectComment?.(new Error("late 500"));
    });
    expect(
      await screen.findByTestId("activity-popover-suggestion-retry-hint"),
    ).toBeVisible();
    expect(
      screen.getByTestId("activity-popover-suggestion-retry-preview"),
    ).toHaveTextContent("Original suggestion follow-up");
    expect(screen.getByTestId("activity-popover-input")).toHaveValue(
      "My fresh chat reply",
    );
    expect(
      screen.getByTestId("activity-popover-note-only-toggle"),
    ).toHaveAttribute("aria-checked", "false");

    // 4. P2-2: Discarding removes banner AND reclaims promotedSuggestionWorkItems entry
    expect(
      getPromotedSuggestionWorkItem("suggestion:actor-ops:sug-r3-p13"),
    ).toBe(createdItem.id);
    fireEvent.click(
      screen.getByTestId("activity-popover-suggestion-retry-discard"),
    );
    expect(
      screen.queryByTestId("activity-popover-suggestion-retry-hint"),
    ).toBeNull();
    expect(getPendingSuggestionNoteRetry(createdItem.id)).toBeUndefined();
    expect(
      getPromotedSuggestionWorkItem("suggestion:actor-ops:sug-r3-p13"),
    ).toBeUndefined();
    // User's main draft is still completely intact
    expect(screen.getByTestId("activity-popover-input")).toHaveValue(
      "My fresh chat reply",
    );
  });

  it("R3-P1-4: does not misclassify snoozed or page-2+ follow-ups as gone, keeps gone locked across refetches, and disables composer when gone", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, {
      id: "room-r3-p14",
      name: "Follow-up Room",
    });

    // 20-item page that does NOT include our item -> must NOT mark item as gone
    const twentyItems = Array.from({ length: 20 }, (_, i) => ({
      can_mute: false,
      category: "tracking_todo",
      created_at: "2026-12-12T08:00:00Z",
      fact: `Other item ${i}`,
      id: `ah-other-${i}`,
      priority: "medium",
      source: "due_followup",
      tracking_item: {
        kind: "todo",
        revision: 1,
        tracking_item_id: `trk-other-${i}`,
      },
    }));

    let feedMode: "truncated" | "empty" | "slow_refetch" = "truncated";
    let resolveSlowRefetch: ((value: unknown) => void) | undefined;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        if (feedMode === "truncated") {
          return {
            counts: { due_followup: 25, total: 25 },
            items: twentyItems,
          };
        }
        if (feedMode === "slow_refetch") {
          return new Promise((resolve) => {
            resolveSlowRefetch = resolve;
          });
        }
        return { counts: { due_followup: 0, total: 0 }, items: [] };
      })
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }));

    const snoozedItem: TeamHubNeedsYouTrackingItem = {
      content: "Snoozed or page-2 follow-up",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-r3-p14",
      kind: "todo",
      overdue: false,
      snoozed: true,
      snoozed_until: "2026-12-13T10:00:00Z",
      source_ref: `teamhub://rooms/${room.id}/chat`,
      updated_at: "2026-12-12T10:00:00Z",
    };

    const queryClient = makeQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={snoozedItem}
              itemKey="tracking:trk-r3-p14"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              onUnsnooze={vi.fn()}
              presentInInbox
              roomsById={new Map([[room.id, room]])}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Truncated 20-item feed + snoozed -> NOT gone, Unsnooze & composer stay enabled!
    await waitFor(() => {
      expect(screen.getByTestId("activity-popover-input")).not.toBeDisabled();
    });
    expect(screen.queryByTestId("activity-popover-tracking-gone")).toBeNull();
    expect(
      screen.getByRole("button", { name: /Unsnooze/i }),
    ).not.toBeDisabled();

    // 2. Confirmed gone (unsnoozed + empty non-truncated feed + absent from inbox)
    feedMode = "empty";
    const unsnoozedGone: TeamHubNeedsYouTrackingItem = {
      ...snoozedItem,
      snoozed: false,
      snoozed_until: undefined,
    };
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={unsnoozedGone}
              itemKey="tracking:trk-r3-p14"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              presentInInbox={false}
              roomsById={new Map([[room.id, room]])}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      await queryClient.refetchQueries();
    });

    expect(
      await screen.findByTestId("activity-popover-tracking-gone"),
    ).toBeVisible();
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(screen.getByTestId("activity-popover-input")).toBeDisabled();
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();
    expect(screen.queryByTestId("activity-popover-attach")).toBeNull();

    // 3. During a background refetch, gone controls MUST stay locked (zero flicker-unlock!)
    feedMode = "slow_refetch";
    void queryClient.refetchQueries();
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(screen.getByTestId("activity-popover-input")).toBeDisabled();
    await act(async () => {
      resolveSlowRefetch?.({
        counts: { due_followup: 0, total: 0 },
        items: [],
      });
    });
  });

  it("R3-P1-5: 409 followed by 503 refresh error never claims refreshed and refuses to resend stale revision 5", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const sentRevisions: number[] = [];
    let feedState: "rev5" | "error503" | "rev6" = "rev5";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        if (feedState === "error503") {
          return Response.json(
            { error: { code: "UNAVAILABLE", message: "503 backend down" } },
            { status: 503 },
          );
        }
        return {
          items: [
            {
              can_mute: false,
              category: "tracking_todo",
              created_at: "2026-12-12T08:00:00Z",
              fact: "Check 503 conflict recovery",
              id: "ah-r3-p15",
              priority: "high",
              source: "due_followup",
              tracking_item: {
                kind: "todo",
                revision: feedState === "rev5" ? 5 : 6,
                tracking_item_id: "trk-r3-p15",
              },
            },
          ],
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const rev = (body as { expected_revision: number }).expected_revision;
          sentRevisions.push(rev);
          if (rev === 5) {
            feedState = "error503";
            return Response.json(
              { error: { code: "CONFLICT", message: "stale" } },
              { status: 409 },
            );
          }
          return {
            revision: rev + 1,
            status: "rescheduled",
            tracking_item_id: "trk-r3-p15",
          };
        },
      );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={{
                content: "Check 503 conflict recovery",
                created_at: "2026-12-11T00:00:00Z",
                due_at: "2026-12-12T10:00:00Z",
                id: "trk-r3-p15",
                kind: "todo",
                overdue: true,
                snoozed: false,
                source_ref: "wiki:ops",
                updated_at: "2026-12-12T10:00:00Z",
              }}
              itemKey="tracking:trk-r3-p15"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              roomsById={new Map()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Click with rev 5 -> 409 -> refresh fails with 503 -> MUST show refresh failure, NOT "refreshed"!
    await waitFor(() => {
      expect(
        screen.getByTestId("activity-popover-tracking-reschedule"),
      ).not.toBeDisabled();
    });
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));

    const errBanner = await screen.findByTestId(
      "activity-popover-tracking-error",
    );
    expect(errBanner).toHaveTextContent(/Could not refresh/i);
    expect(errBanner).not.toHaveTextContent(/We refreshed it/i);
    expect(sentRevisions).toEqual([5]);

    // 2. Retry while refresh still returns 503 -> MUST NOT resend stale rev 5!
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));
    await waitFor(() => {
      expect(
        screen.getByTestId("activity-popover-tracking-reschedule"),
      ).not.toBeDisabled();
    });
    expect(sentRevisions).toEqual([5]);

    // 3. Server recovers with rev 6 -> retry now sends rev 6!
    feedState = "rev6";
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));
    await waitFor(() => {
      expect(sentRevisions).toEqual([5, 6]);
    });
  });

  it("R3-P2-1: switching to Simple Mode mid-flight or after failure dynamically redacts raw run_id errors", async () => {
    let rejectSubmit: ((reason?: unknown) => void) | undefined;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSubmit = reject;
        }),
    );

    function ModeSwitchHarness() {
      const [simple, setSimple] = useState(false);
      return (
        <InterfaceContext.Provider
          value={{ ...simpleInterfaceContextValue(), simple }}
        >
          <button
            data-testid="toggle-simple-mode"
            onClick={() => setSimple((prev) => !prev)}
            type="button"
          >
            Toggle simple
          </button>
          <ActivityPopoverComposer
            canSendToRoom
            itemKey="active_room:r3-p21"
            onSubmit={onSubmit}
            placeholder="Reply"
            targetRoomId="room-r3-p21"
          />
        </InterfaceContext.Provider>
      );
    }

    render(<ModeSwitchHarness />);

    // Submit in Expert Mode, then switch to Simple Mode BEFORE failure returns
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Trigger error" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    fireEvent.click(screen.getByTestId("toggle-simple-mode"));

    await act(async () => {
      rejectSubmit?.(new Error("run_id=run_live_switch_777 ECONNREFUSED"));
    });

    const errNode = await screen.findByTestId(
      "activity-popover-composer-error",
    );
    expect(errNode.textContent).not.toContain("run_live_switch_777");
    expect(errNode.textContent).not.toContain("ECONNREFUSED");

    // Switching back to Expert Mode shows raw detail; back to Simple redacts again immediately
    fireEvent.click(screen.getByTestId("toggle-simple-mode"));
    expect(
      screen.getByTestId("activity-popover-composer-error").textContent,
    ).toContain("run_live_switch_777");

    fireEvent.click(screen.getByTestId("toggle-simple-mode"));
    expect(
      screen.getByTestId("activity-popover-composer-error").textContent,
    ).not.toContain("run_live_switch_777");
  });
});

describe("Activity Popover regressions (Codex Round 4)", () => {
  beforeEach(async () => {
    await setLanguage("en");
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("R4-P0-1: same-tick native Note only toggle followed immediately by Send or Paste never posts or uploads to Room", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const postedRooms: string[] = [];
    const postedComments: string[] = [];
    const uploadedRooms: string[] = [];

    runtime.client.uploadMessageAttachment = vi.fn(async (roomId: string) => {
      uploadedRooms.push(roomId);
      return {
        content_type: "text/plain",
        filename: "pasted.txt",
        id: "up-r4-p01",
        sha256: "abc",
        size_bytes: 3,
        storage_key: "k-r4-p01",
      };
    }) as unknown as typeof runtime.client.uploadMessageAttachment;

    const workItem = makeWorkItem(tenantId, owner, {
      id: "wi-r4-p01",
      number: 940,
      origin_room_id: "room-r4-p01",
      state: "open",
      title: "Same-tick Note only safety check",
    });

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => workItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/rooms/{roomId}/messages", ({ params }) => {
        postedRooms.push(params.roomId!);
        return { message: {} };
      })
      .on("POST", "/v0/work-items/{workItemId}/comments", ({ body }) => {
        postedComments.push((body as { body: string }).body);
        return {
          comment: {
            author: owner,
            body: (body as { body: string }).body,
            created_at: "2026-12-12T12:00:00Z",
            id: "cmt-r4-p01",
            work_item_id: workItem.id,
          },
        };
      });

    const room = makeRoom(tenantId, owner, {
      id: "room-r4-p01",
      name: "Origin Chat",
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={workItem}
              itemKey="work_item:wi-r4-p01"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={new Map([[room.id, room]])}
              tenantId={tenantId}
              workItemId={workItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const input = screen.getByTestId("activity-popover-input");
    const noteToggle = screen.getByTestId("activity-popover-note-only-toggle");
    const sendBtn = screen.getByTestId("activity-popover-send");

    // 1. Type text while in Room mode, then in ONE synchronous JS call stack
    // click Note only toggle IMMEDIATELY followed by clicking Send!
    fireEvent.change(input, { target: { value: "Must stay a note only" } });
    expect(noteToggle).toHaveAttribute("aria-checked", "false");

    act(() => {
      noteToggle.click();
      sendBtn.click();
    });

    await waitFor(() => {
      expect(postedComments).toEqual(["Must stay a note only"]);
    });
    expect(postedRooms).toEqual([]);

    // 2. Draft cleared after note send -> composer is back in Room mode; now
    // in ONE synchronous JS call stack click Note only toggle IMMEDIATELY
    // followed by pasting a file and dropping a file!
    await waitFor(() =>
      expect(noteToggle).toHaveAttribute("aria-checked", "false"),
    );
    fireEvent.change(input, { target: { value: "No paste upload in note" } });

    const pastedFile = new File(["secret"], "secret.txt", {
      type: "text/plain",
    });
    const droppedFile = new File(["drop"], "drop.txt", {
      type: "text/plain",
    });
    act(() => {
      noteToggle.click();
      fireEvent.paste(input, {
        clipboardData: {
          files: [pastedFile],
          items: [],
        },
      });
      fireEvent.drop(screen.getByTestId("activity-popover-composer"), {
        dataTransfer: {
          files: [droppedFile],
        },
      });
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(uploadedRooms).toEqual([]);
    expect(screen.queryByTestId("activity-popover-attachments")).toBeNull();
  });

  it("R4-P1-1: binds Idempotency-Key to final outgoing payload (same key for Note across W->O; new key when async room adds @mention)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const agentActor = {
      display_name: "Ops Helper",
      handle: "ops_helper",
      id: "actor-ops-r4",
      kind: "agent" as const,
      tenant_id: tenantId,
    };

    const commentKeys: string[] = [];
    const roomKeys: string[] = [];
    const roomBodies: string[] = [];

    const runningItem = makeWorkItem(tenantId, owner, {
      assignees: [
        {
          actor: agentActor,
          assigned_at: "2026-12-12T10:00:00Z",
          assigned_by: owner,
        },
      ],
      id: "wi-r4-p11",
      kind: "task",
      number: 941,
      origin_room_id: "room-group-r4",
      state: "in_progress",
      task_execution: makeTaskExecution("running"),
      title: "Final payload idempotency",
      work_room_id: "room-work-r4",
    });
    let currentItem: TeamHubWorkItem = runningItem;

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => currentItem)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({ items: [] }))
      .on("GET", "/v0/tasks/{taskId}/execution", () => ({
        status: currentItem.task_execution?.status ?? "idle",
        task_id: runningItem.id,
        work_room_id: "room-work-r4",
      }))
      .on("GET", "/v0/tasks/{taskId}/runtime-presentation-runs", () => ({
        active_items: [],
        history_items: [],
        work_room_id: "room-work-r4",
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on("POST", "/v0/work-items/{workItemId}/comments", ({ request }) => {
        commentKeys.push(request.headers.get("Idempotency-Key") ?? "");
        return Response.json(
          { error: { code: "TIMEOUT", message: "timeout" } },
          { status: 504 },
        );
      })
      .on("POST", "/v0/rooms/{roomId}/messages", ({ body, request }) => {
        roomKeys.push(request.headers.get("Idempotency-Key") ?? "");
        roomBodies.push((body as { raw_message?: string }).raw_message ?? "");
        return Response.json(
          { error: { code: "TIMEOUT", message: "timeout" } },
          { status: 504 },
        );
      });

    const queryClient = makeQueryClient();

    // Part A: Note-only comment retries across W -> O transition MUST keep exact same Idempotency-Key!
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={runningItem}
              itemKey="work_item:wi-r4-p11"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={new Map()}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Persistent note across W to O" },
    });
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(commentKeys).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );

    // Transition task from running (W) to idle (O)
    currentItem = {
      ...runningItem,
      state: "waiting",
      task_execution: makeTaskExecution("idle"),
    };
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={currentItem}
              itemKey="work_item:wi-r4-p11"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={new Map()}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(commentKeys).toHaveLength(2));
    expect(commentKeys[0]).toBeTruthy();
    expect(commentKeys[1]).toBe(commentKeys[0]);

    // Part B: Room reply where group Room metadata loads asynchronously between
    // retries (prepending @mention to final body) MUST rotate Idempotency-Key!
    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Check build logs" },
    });
    // Attempt 1: roomsById is empty -> room is undefined -> no @mention prepended
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(roomKeys).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );
    expect(roomBodies[0]).toBe("[#941] Check build logs");

    // Group room arrives in roomsById -> buildPopoverRoomReplyPayload now prepends @mention!
    const groupRoom = makeRoom(tenantId, owner, {
      id: "room-group-r4",
      kind: "room",
      name: "Release Squad",
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={currentItem}
              itemKey="work_item:wi-r4-p11"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={new Map([[groupRoom.id, groupRoom]])}
              tenantId={tenantId}
              workItemId={runningItem.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(roomKeys).toHaveLength(2));
    expect(roomBodies[1]).not.toBe(roomBodies[0]);
    expect(roomBodies[1]).toContain("@");
    expect(roomKeys[1]).not.toBe(roomKeys[0]);
  });

  it("R4-P1-2: filtering Live Center search never falsely marks an open tracking item as gone or disables its composer", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, {
      id: "room-r4-p12",
      name: "Finance Room",
    });
    const trackingItem: TeamHubNeedsYouTrackingItem = {
      content: "Verify quarterly invoice",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-r4-p12",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: `teamhub://rooms/${room.id}/chat`,
      updated_at: "2026-12-12T10:00:00Z",
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/work-items", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/routines", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({ items: [] }))
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
        items: [
          {
            can_mute: false,
            category: "tracking_todo",
            created_at: "2026-12-12T08:00:00Z",
            fact: trackingItem.content,
            id: "ah-trk-r4-p12",
            priority: "high",
            source: "due_followup",
            tracking_item: {
              kind: "todo",
              revision: 3,
              tracking_item_id: trackingItem.id,
            },
          },
        ],
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [],
        due_tracking_items: [trackingItem],
        generated_at: "2026-12-12T12:00:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }));

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterPanel
              activeRoomId={room.id}
              currentActorId={owner.id}
              failedRoomIds={[]}
              mode="sidebar"
              rooms={[room]}
              runningRoomIds={[]}
              runningTasks={[]}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const trackingBtn = await screen.findByRole("button", {
      name: /^To-do\s*Overdue\s*Verify quarterly invoice/i,
    });
    fireEvent.click(trackingBtn);
    await screen.findByTestId("activity-popover-tracking-view");

    // Type a search query that hides the row in Live Center's filtered list
    fireEvent.change(screen.getByTestId("live-center-search"), {
      target: { value: "zzzz-no-match" },
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Verify quarterly invoice/i }),
      ).toBeNull();
    });

    // Popover MUST NOT falsely mark the item gone or disable Complete / composer!
    expect(screen.queryByTestId("activity-popover-tracking-gone")).toBeNull();
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).not.toBeDisabled();
    expect(screen.getByTestId("activity-popover-input")).not.toBeDisabled();
  });

  it("R4-P1-3: tracking items beyond the default limit=20 Action Home slice escalate to limit=50 and POST /act with real revision", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const requestedLimits: string[] = [];
    const postedActs: Array<{ action: string; expected_revision: number }> = [];

    const firstTwenty = Array.from({ length: 20 }, (_, i) => ({
      can_mute: false,
      category: "tracking_todo",
      created_at: "2026-12-12T08:00:00Z",
      fact: `Top 20 item ${i}`,
      id: `ah-top-${i}`,
      priority: "medium",
      source: "due_followup",
      tracking_item: {
        kind: "todo",
        revision: 1,
        tracking_item_id: `trk-top-${i}`,
      },
    }));

    const page2Entry = {
      can_mute: false,
      category: "tracking_todo",
      created_at: "2026-12-12T08:00:00Z",
      fact: "Follow-up #23 outside limit=20",
      id: "ah-trk-23",
      priority: "normal",
      source: "due_followup",
      tracking_item: {
        kind: "todo",
        revision: 4,
        tracking_item_id: "trk-item-23",
      },
    };

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", ({ request }) => {
        const limit = new URL(request.url).searchParams.get("limit") ?? "20";
        requestedLimits.push(limit);
        if (Number(limit) >= 50) {
          return {
            counts: { due_followup: 21, total: 21 },
            items: [...firstTwenty, page2Entry],
          };
        }
        return {
          counts: { due_followup: 21, total: 21 },
          items: firstTwenty,
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const payload = body as {
            action: string;
            expected_revision: number;
          };
          postedActs.push(payload);
          return {
            revision: payload.expected_revision + 1,
            status: "rescheduled",
            tracking_item_id: "trk-item-23",
          };
        },
      );

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={{
                content: "Follow-up #23 outside limit=20",
                created_at: "2026-12-11T00:00:00Z",
                due_at: "2026-12-12T10:00:00Z",
                id: "trk-item-23",
                kind: "todo",
                overdue: true,
                snoozed: false,
                source_ref: "wiki:ops",
                updated_at: "2026-12-12T10:00:00Z",
              }}
              itemKey="tracking:trk-item-23"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              presentInInbox
              roomsById={new Map()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(requestedLimits).toContain("50");
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("activity-popover-tracking-reschedule"),
      ).not.toBeDisabled();
    });

    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));

    await waitFor(() => {
      expect(postedActs).toEqual([
        {
          action: "reschedule",
          due_at: expect.any(String),
          expected_revision: 4,
        },
      ]);
    });
  });

  it("R4-P1-4: preserves 409 rejected-revision floor and 404 confirmed-gone lock across unmount/remount item switches", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, {
      id: "room-r4-p14",
      name: "Tracking Room",
    });
    const uploadedRooms: string[] = [];

    runtime.client.uploadMessageAttachment = vi.fn(async (roomId: string) => {
      uploadedRooms.push(roomId);
      return {
        content_type: "text/plain",
        filename: "x.txt",
        id: "up-r4-p14",
        sha256: "abc",
        size_bytes: 1,
        storage_key: "k-r4-p14",
      };
    }) as unknown as typeof runtime.client.uploadMessageAttachment;

    const sentRevisionsA: number[] = [];
    let feedModeA: "rev5" | "error503" | "rev6" = "rev5";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        if (feedModeA === "error503") {
          return Response.json(
            { error: { code: "UNAVAILABLE", message: "503" } },
            { status: 503 },
          );
        }
        return {
          items: [
            {
              can_mute: false,
              category: "tracking_todo",
              created_at: "2026-12-12T08:00:00Z",
              fact: "Conflict item A",
              id: "ah-r4-a",
              priority: "high",
              source: "due_followup",
              tracking_item: {
                kind: "todo",
                revision: feedModeA === "rev5" ? 5 : 6,
                tracking_item_id: "trk-r4-a",
              },
            },
            {
              can_mute: false,
              category: "tracking_todo",
              created_at: "2026-12-12T08:00:00Z",
              fact: "Gone item C",
              id: "ah-r4-c",
              priority: "high",
              source: "due_followup",
              tracking_item: {
                kind: "todo",
                revision: 2,
                tracking_item_id: "trk-r4-c",
              },
            },
          ],
        };
      })
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body, params }) => {
          if (params.trackingItemId === "trk-r4-c") {
            return Response.json(
              { error: { code: "NOT_FOUND", message: "deleted" } },
              { status: 404 },
            );
          }
          const rev = (body as { expected_revision: number }).expected_revision;
          sentRevisionsA.push(rev);
          if (rev === 5) {
            feedModeA = "error503";
            return Response.json(
              { error: { code: "CONFLICT", message: "stale" } },
              { status: 409 },
            );
          }
          return {
            revision: rev + 1,
            status: "rescheduled",
            tracking_item_id: "trk-r4-a",
          };
        },
      );

    const itemA: TeamHubNeedsYouTrackingItem = {
      content: "Conflict item A",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-r4-a",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "wiki:ops",
      updated_at: "2026-12-12T10:00:00Z",
    };
    const itemC: TeamHubNeedsYouTrackingItem = {
      content: "Gone item C",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-r4-c",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: `teamhub://rooms/${room.id}/chat`,
      updated_at: "2026-12-12T10:00:00Z",
    };

    const queryClient = makeQueryClient();
    const renderTracking = (tracking: TeamHubNeedsYouTrackingItem) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={tracking}
              itemKey={`tracking:${tracking.id}`}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              presentInInbox
              roomsById={new Map([[room.id, room]])}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    // Part A: 409 on rev 5 -> 503 refresh -> unmount -> remount -> MUST NOT resend rev 5!
    const viewA1 = render(renderTracking(itemA));
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-reschedule"),
      ).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/Could not refresh/i);
    expect(sentRevisionsA).toEqual([5]);
    viewA1.unmount();

    // Remount A while cached data still had rev 5 and server still returns 503
    const viewA2 = render(renderTracking(itemA));
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/Could not refresh/i);
    expect(sentRevisionsA).toEqual([5]);

    // Once server recovers to rev 6, retry advances cleanly to rev 6
    feedModeA = "rev6";
    fireEvent.click(screen.getByTestId("activity-popover-tracking-reschedule"));
    await waitFor(() => expect(sentRevisionsA).toEqual([5, 6]));
    viewA2.unmount();

    // Part B: 404 on item C -> unmount -> remount (even with stale presentInInbox: true) ->
    // MUST stay locked gone with composer & attachments disabled!
    const viewC1 = render(renderTracking(itemC));
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/no longer open/i);
    viewC1.unmount();

    render(renderTracking(itemC));
    expect(screen.getByTestId("activity-popover-tracking-gone")).toBeVisible();
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(screen.getByTestId("activity-popover-input")).toBeDisabled();
    expect(screen.queryByTestId("activity-popover-attach")).toBeNull();
    fireEvent.drop(screen.getByTestId("activity-popover-composer"), {
      dataTransfer: {
        files: [new File(["x"], "blocked.txt", { type: "text/plain" })],
      },
    });
    expect(uploadedRooms).toEqual([]);
  });

  it("R4-P2-1: switching to Simple Mode while top Suggestion Start is in flight redacts raw run_id from 400 error toast", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolvePromote: ((value: Response) => void) | undefined;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
      () =>
        new Promise((resolve) => {
          resolvePromote = resolve;
        }),
    );

    const queryClient = makeQueryClient();

    function Harness() {
      const [simple, setSimple] = useState(false);
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={{ ...simpleInterfaceContextValue(), simple }}
            >
              <MemoryRouter>
                <button
                  data-testid="r4-toggle-simple"
                  onClick={() => setSimple(true)}
                  type="button"
                >
                  Enable Simple
                </button>
                <SuggestionPopoverView
                  itemKey="suggestion:actor-ops:sug-r4-p21"
                  onClose={vi.fn()}
                  onPromoted={vi.fn()}
                  suggestion={{
                    agentActorId: "actor-ops",
                    agentName: "Ops Helper",
                    canManage: true,
                    id: "sug-r4-p21",
                    kind: "suggestion",
                    summary: "Check toast redaction",
                    title: "Check toast redaction",
                  }}
                  tenantId={tenantId}
                />
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }

    render(<Harness />);

    // Click top Start in Expert Mode, wait for request to be in flight, then
    // switch to Simple Mode BEFORE 400 returns.
    fireEvent.click(screen.getByTestId("activity-popover-suggestion-start"));
    await waitFor(() => {
      expect(resolvePromote).toBeDefined();
    });
    fireEvent.click(screen.getByTestId("r4-toggle-simple"));

    await act(async () => {
      resolvePromote?.(
        Response.json(
          {
            error: {
              code: "INVALID_STATE",
              message: "run_id=run_top_400_secret invalid state",
            },
          },
          { status: 400 },
        ),
      );
    });

    await waitFor(() => {
      expect(getToastsSnapshot().length).toBeGreaterThan(0);
    });
    for (const toast of getToastsSnapshot()) {
      expect(toast.message).not.toContain("run_top_400_secret");
      expect(toast.message).not.toContain("invalid state");
    }
  });

  it("R4-P2-2: removing the final attachment synchronously prunes empty drafts and bound attachment intent maps", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = "room-r4-p22";

    runtime.client.uploadMessageAttachment = vi.fn(async () => ({
      content_type: "text/plain",
      filename: "only.txt",
      id: "up-r4-p22",
      sha256: "abc",
      size_bytes: 4,
      storage_key: "k-r4-p22",
    })) as unknown as typeof runtime.client.uploadMessageAttachment;

    runtime.server
      .on(
        "DELETE",
        "/v0/rooms/{roomId}/message-attachment-uploads/{attachmentUploadId}",
        () => new Response(null, { status: 204 }),
      )
      .on("POST", "/v0/rooms/{roomId}/messages", () =>
        Response.json(
          { error: { code: "TIMEOUT", message: "timeout" } },
          { status: 504 },
        ),
      );

    const queryClient = makeQueryClient();
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActivityPopoverComposer
            attachmentRoomId={roomId}
            canSendToRoom
            itemKey="active_room:r4-p22"
            onSubmit={async (payload) => {
              await sendPopoverRoomMessage({
                attachments: payload.attachments,
                body: payload.body,
                client: runtime.client,
                idempotencyKey: payload.idempotencyKey,
                queryClient,
                roomId,
                tenantId,
              });
            }}
            placeholder="Reply"
            targetRoomId={roomId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["only"], "only.txt", { type: "text/plain" })],
      },
    });
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );

    // Attempt send (attachment-only) -> 504 -> populates drafts, attachmentRooms, boundAttachmentIntents
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    expect(
      await screen.findByTestId("activity-popover-composer-error"),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );

    expect(
      getActivityPopoverStoreSizesForTest().boundAttachmentIntents,
    ).toBeGreaterThan(0);

    // Remove the last attachment -> synchronously reclaims empty draft, room map, and intent binding!
    fireEvent.click(screen.getByRole("button", { name: /Remove only\.txt/i }));
    const sizes = getActivityPopoverStoreSizesForTest();
    expect(sizes.drafts).toBe(0);
    expect(sizes.attachmentRooms).toBe(0);
    expect(sizes.boundAttachmentIntents).toBe(0);
  });
});

describe("Activity Popover regressions (Codex Round 5)", () => {
  beforeEach(() => {
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("R5-P1-1: adding and removing a temporary attachment after a plain-text timeout preserves the original Idempotency-Key on retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = "room-r5-p11";
    const sentKeys: string[] = [];
    let attempt = 0;

    runtime.client.uploadMessageAttachment = vi.fn(async () => ({
      content_type: "text/plain",
      filename: "temp.txt",
      id: "up-r5-temp",
      sha256: "abc",
      size_bytes: 4,
      storage_key: "k-r5-temp",
    })) as unknown as typeof runtime.client.uploadMessageAttachment;

    runtime.server
      .on(
        "DELETE",
        "/v0/rooms/{roomId}/message-attachment-uploads/{attachmentUploadId}",
        () => new Response(null, { status: 204 }),
      )
      .on("POST", "/v0/rooms/{roomId}/messages", ({ request }) => {
        attempt += 1;
        sentKeys.push(request.headers.get("Idempotency-Key") ?? "");
        if (attempt === 1) {
          return Response.json(
            { error: { code: "TIMEOUT", message: "gateway timeout" } },
            { status: 504 },
          );
        }
        return {
          message: {
            body: "Exact retry text",
            created_at: "2026-12-12T12:00:00Z",
            id: "msg-r5-ok",
            room_id: roomId,
            sender_actor_id: runtime.seed.identity.actors[0]!.id,
            sender_kind: "human",
            seq: 1,
          },
        };
      });

    const queryClient = makeQueryClient();
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActivityPopoverComposer
            attachmentRoomId={roomId}
            canSendToRoom
            itemKey="active_room:r5-p11"
            onSubmit={async (payload) => {
              const idempotencyKey = payload.resolveIdempotencyKey({
                attachmentIds: payload.attachments.map((file) => file.clientId),
                body: payload.body,
                kind: "room_message",
                targetId: roomId,
              });
              await sendPopoverRoomMessage({
                attachments: payload.attachments,
                body: payload.body,
                client: runtime.client,
                idempotencyKey,
                queryClient,
                roomId,
                tenantId,
              });
            }}
            placeholder="Reply"
            targetRoomId={roomId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const input = screen.getByTestId("activity-popover-input");
    fireEvent.change(input, { target: { value: "Exact retry text" } });

    // 1. Plain-text send times out -> records Idempotency-Key K1
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    expect(
      await screen.findByTestId("activity-popover-composer-error"),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled(),
    );
    expect(sentKeys).toHaveLength(1);

    // 2. Temporarily add an attachment, then remove it before retrying
    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["temp"], "temp.txt", { type: "text/plain" })],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Remove temp\.txt/i }),
      ).toBeVisible(),
    );
    fireEvent.click(screen.getByRole("button", { name: /Remove temp\.txt/i }));
    await waitFor(() =>
      expect(screen.queryByTestId("activity-popover-attachments")).toBeNull(),
    );

    // 3. Retry exact same plain-text payload -> MUST reuse exact K1!
    fireEvent.click(screen.getByTestId("activity-popover-send"));
    await waitFor(() => expect(sentKeys).toHaveLength(2));
    expect(sentKeys[1]).toBe(sentKeys[0]);
  });

  it("R5-P1-2: follow-ups beyond the 50-item Action Home cap degrade gracefully without GET [20, 50] loops while keeping Snooze and chat reply working", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const room = makeRoom(tenantId, owner, {
      id: "room-r5-p12",
      name: "Follow-up Chat",
    });

    const requestedLimits: number[] = [];
    const postedActs: unknown[] = [];

    const makeActionHomeSlice = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        can_mute: false,
        category: "tracking_todo",
        created_at: "2026-12-12T08:00:00Z",
        fact: `Earlier item ${i + 1}`,
        id: `ah-r5-p12-${i + 1}`,
        priority: "medium",
        source: "due_followup",
        tracking_item: {
          kind: "todo",
          revision: 1,
          tracking_item_id: `trk-r5-earlier-${i + 1}`,
        },
      }));

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", ({ request }) => {
        const limit = Number(
          new URL(request.url).searchParams.get("limit") ?? "20",
        );
        requestedLimits.push(limit);
        return {
          counts: { due_followup: 65, total: 65 },
          items: makeActionHomeSlice(Math.min(limit, 50)),
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          postedActs.push(body);
          return { revision: 2 };
        },
      )
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({ items: [] }));

    const item51: TeamHubNeedsYouTrackingItem = {
      content: "Follow-up #51 outside limit=50",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-r5-item-51",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: `teamhub://rooms/${room.id}/chat`,
      updated_at: "2026-12-12T10:00:00Z",
    };

    const onSnooze = vi.fn(async () => undefined);

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={item51}
              itemKey="tracking:trk-r5-item-51"
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              onSnooze={onSnooze}
              presentInInbox
              roomsById={new Map([[room.id, room]])}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Fetches 20 then 50 ONCE, then immediately shows window-limit guidance and
    // disables Mark done / Move to tomorrow without looping GET [20, 50].
    expect(
      await screen.findByTestId("activity-popover-tracking-window-limit"),
    ).toBeVisible();
    expect(requestedLimits).toEqual([20, 50]);

    const completeBtn = screen.getByTestId(
      "activity-popover-tracking-complete",
    );
    const rescheduleBtn = screen.getByTestId(
      "activity-popover-tracking-reschedule",
    );
    expect(completeBtn).toBeDisabled();
    expect(rescheduleBtn).toBeDisabled();

    // Clicking disabled buttons never triggers extra GETs or POSTs
    fireEvent.click(completeBtn);
    fireEvent.click(rescheduleBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestedLimits).toEqual([20, 50]);
    expect(postedActs).toEqual([]);

    // Quick reply composer remains enabled for linked conversation
    expect(screen.getByTestId("activity-popover-input")).not.toBeDisabled();
  });

  it("R5-P1-3: keeps rejected revision floor monotonically across top-20 rev 6 -> stale extended-page rev 5 fallback so [5, 5] is never sent", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const targetId = "trk-r5-p13";
    const postedRevisions: number[] = [];

    const makeOther = (i: number) => ({
      can_mute: false,
      category: "tracking_todo",
      created_at: "2026-12-12T08:00:00Z",
      fact: `Other ${i}`,
      id: `ah-r5-p13-other-${i}`,
      priority: "medium",
      source: "due_followup",
      tracking_item: {
        kind: "todo",
        revision: 1,
        tracking_item_id: `trk-r5-p13-other-${i}`,
      },
    });

    const makeTargetEntry = (revision: number) => ({
      can_mute: false,
      category: "tracking_todo",
      created_at: "2026-12-12T08:00:00Z",
      fact: "Monotonic floor item",
      id: "ah-r5-p13-target",
      priority: "high",
      source: "due_followup",
      tracking_item: {
        kind: "todo",
        revision,
        tracking_item_id: targetId,
      },
    });

    type Phase =
      | "extended_rev5"
      | "refresh_503"
      | "top20_rev6"
      | "fallback_stale5"
      | "extended_rev6";
    let phase: Phase = "extended_rev5";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", ({ request }) => {
        const limit = Number(
          new URL(request.url).searchParams.get("limit") ?? "20",
        );
        if (phase === "refresh_503") {
          return Response.json(
            { error: { code: "UNAVAILABLE", message: "503 unavailable" } },
            { status: 503 },
          );
        }
        if (phase === "top20_rev6") {
          return {
            counts: { due_followup: 25, total: 25 },
            items: [
              makeTargetEntry(6),
              ...Array.from({ length: 19 }, (_, i) => makeOther(i)),
            ],
          };
        }
        if (limit < 50) {
          return {
            counts: { due_followup: 25, total: 25 },
            items: Array.from({ length: 20 }, (_, i) => makeOther(i)),
          };
        }
        const rev = phase === "extended_rev6" ? 6 : 5;
        return {
          counts: { due_followup: 25, total: 25 },
          items: [
            ...Array.from({ length: 20 }, (_, i) => makeOther(i)),
            makeTargetEntry(rev),
          ],
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const payload = body as { expected_revision: number };
          postedRevisions.push(payload.expected_revision);
          if (payload.expected_revision <= 5) {
            return Response.json(
              { error: { code: "CONFLICT", message: "stale revision" } },
              { status: 409 },
            );
          }
          return { revision: 7 };
        },
      );

    const trackingItem: TeamHubNeedsYouTrackingItem = {
      content: "Monotonic floor item",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: targetId,
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "/library/wiki",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const queryClient = makeQueryClient();
    const renderView = () => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={trackingItem}
              itemKey={`tracking:${targetId}`}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              presentInInbox
              roomsById={new Map()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    // 1. Extended page loads rev 5 -> click Mark done -> 409 -> refresh hits 503
    const v1 = render(renderView());
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    phase = "refresh_503";
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toBeVisible();
    expect(postedRevisions).toEqual([5]);
    v1.unmount();

    // 2. Remount while top-20 briefly returns rev 6 (MUST NOT erase floor 5!)
    phase = "top20_rev6";
    await queryClient.invalidateQueries({
      queryKey: actionHomeFeedQueryKey(tenantId),
    });
    const v2 = render(renderView());
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );

    // 3. Item drops back out of top-20 while extended-page cache still holds rev 5!
    phase = "fallback_stale5";
    await act(async () => {
      await queryClient.refetchQueries({
        exact: true,
        queryKey: actionHomeFeedQueryKey(tenantId),
      });
    });

    // Clicking Mark done while extended page STILL serves stale rev 5 MUST NOT resend 5!
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/Could not refresh/i);
    expect(postedRevisions).toEqual([5]);

    // 4. Once extended page returns real rev 6, clicking Mark done posts 6
    phase = "extended_rev6";
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() => expect(postedRevisions).toEqual([5, 6]));
    v2.unmount();
  });

  it("R5-P2-1: unmounting SuggestionPopoverView mid-flight and switching to Simple Mode redacts raw run_id from late 400 toast", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolvePromote: ((value: Response) => void) | undefined;

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
      () =>
        new Promise((resolve) => {
          resolvePromote = resolve;
        }),
    );

    const queryClient = makeQueryClient();

    function Harness() {
      const [mounted, setMounted] = useState(true);
      const [simple, setSimple] = useState(false);
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={{ ...simpleInterfaceContextValue(), simple }}
            >
              <MemoryRouter>
                <button
                  data-testid="r5-unmount-and-simple"
                  onClick={() => {
                    setMounted(false);
                    setSimple(true);
                  }}
                  type="button"
                >
                  Switch away & enable Simple
                </button>
                {mounted ? (
                  <SuggestionPopoverView
                    itemKey="suggestion:actor-ops:sug-r5-p21"
                    onClose={vi.fn()}
                    onPromoted={vi.fn()}
                    suggestion={{
                      agentActorId: "actor-ops",
                      agentName: "Ops Helper",
                      canManage: true,
                      id: "sug-r5-p21",
                      kind: "suggestion",
                      summary: "Unmounted toast redaction",
                      title: "Unmounted toast redaction",
                    }}
                    tenantId={tenantId}
                  />
                ) : null}
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }

    render(<Harness />);

    // Click top Start in Expert Mode, wait until request is in flight
    fireEvent.click(screen.getByTestId("activity-popover-suggestion-start"));
    await waitFor(() => {
      expect(resolvePromote).toBeDefined();
    });

    // Switch away (unmount SuggestionPopoverView) AND switch to Simple Mode
    fireEvent.click(screen.getByTestId("r5-unmount-and-simple"));
    expect(screen.queryByTestId("activity-popover-suggestion-view")).toBeNull();

    // Now the in-flight 400 returns with raw run_id -> Toast MUST redact it!
    await act(async () => {
      resolvePromote?.(
        Response.json(
          {
            error: {
              code: "INVALID_STATE",
              message: "run_id=run_unmounted_secret_400 leaked detail",
            },
          },
          { status: 400 },
        ),
      );
    });

    await waitFor(() => {
      expect(getToastsSnapshot().length).toBeGreaterThan(0);
    });
    for (const toast of getToastsSnapshot()) {
      expect(toast.message).not.toContain("run_unmounted_secret_400");
      expect(toast.message).not.toContain("leaked detail");
    }
  });
});

describe("Activity Popover regressions (Codex Round 6)", () => {
  beforeEach(() => {
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("R6-P1-1: snoozing a follow-up outside the 50-item window keeps Mark done / Move to tomorrow locked with zero GET [20, 50] loops while keeping Unsnooze and Open source/chat usable", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const requestedLimits: number[] = [];
    const postedActs: unknown[] = [];

    const makeSlice = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        can_mute: false,
        category: "tracking_todo",
        created_at: "2026-12-12T08:00:00Z",
        fact: `Earlier ${i + 1}`,
        id: `ah-r6-p11-${i + 1}`,
        priority: "medium",
        source: "due_followup",
        tracking_item: {
          kind: "todo",
          revision: 1,
          tracking_item_id: `trk-r6-earlier-${i + 1}`,
        },
      }));

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", ({ request }) => {
        const limit = Number(
          new URL(request.url).searchParams.get("limit") ?? "20",
        );
        requestedLimits.push(limit);
        return {
          counts: { due_followup: 65, total: 65 },
          items: makeSlice(Math.min(limit, 50)),
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          postedActs.push(body);
          return { revision: 2 };
        },
      );

    const baseItem: TeamHubNeedsYouTrackingItem = {
      content: "Item #51 snoozed after window exhaustion",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: "trk-r6-item-51",
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "/library/wiki",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const onUnsnooze = vi.fn(async () => undefined);
    const queryClient = makeQueryClient();

    function Harness() {
      const [snoozed, setSnoozed] = useState(false);
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <button
                data-testid="r6-mark-snoozed"
                onClick={() => setSnoozed(true)}
                type="button"
              >
                Apply snooze
              </button>
              <TrackingPopoverView
                item={{
                  ...baseItem,
                  snoozed,
                  snoozed_until: snoozed ? "2026-12-13T10:00:00Z" : undefined,
                }}
                itemKey="tracking:trk-r6-item-51"
                nowMs={Date.parse("2026-12-12T12:00:00Z")}
                onClose={vi.fn()}
                onNavigate={vi.fn()}
                onSnooze={async () => setSnoozed(true)}
                onUnsnooze={onUnsnooze}
                presentInInbox
                roomsById={new Map()}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }

    render(<Harness />);

    // 1. Window exhausted after single [20, 50] fetch
    expect(
      await screen.findByTestId("activity-popover-tracking-window-limit"),
    ).toBeVisible();
    expect(requestedLimits).toEqual([20, 50]);

    // 2. Snooze the 51st follow-up -> Mark done & Move to tomorrow MUST STAY disabled!
    fireEvent.click(screen.getByTestId("r6-mark-snoozed"));
    const unsnoozeBtn = await screen.findByRole("button", {
      name: /Unsnooze/i,
    });
    expect(unsnoozeBtn).not.toBeDisabled();
    expect(screen.getByRole("link", { name: /Open source/i })).toBeVisible();

    const completeBtn = screen.getByTestId(
      "activity-popover-tracking-complete",
    );
    const rescheduleBtn = screen.getByTestId(
      "activity-popover-tracking-reschedule",
    );
    expect(completeBtn).toBeDisabled();
    expect(rescheduleBtn).toBeDisabled();

    // Three clicks after snoozing must produce ZERO extra GET [20, 50] or POSTs
    fireEvent.click(completeBtn);
    fireEvent.click(rescheduleBtn);
    fireEvent.click(completeBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestedLimits).toEqual([20, 50]);
    expect(postedActs).toEqual([]);

    // Unsnooze remains clickable and functional
    fireEvent.click(unsnoozeBtn);
    await waitFor(() => expect(onUnsnooze).toHaveBeenCalledTimes(1));
  });

  it("R6-P1-2: locks tracking actions across unmount/remount while in flight and re-reads fresh confirmedGone & rejectedRevisionFloor synchronously right before POST /act", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    // --- Part A: Cross-mount in-flight lock + mid-await 409 floor re-read ---
    const targetA = "trk-r6-p12-a";
    const postedRevsA: number[] = [];
    let actionHomeCallsA = 0;
    let resolveFirstPostA: ((value: Response) => void) | undefined;
    let feedStatusA: "rev5" | "503" = "rev5";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        actionHomeCallsA += 1;
        if (feedStatusA === "503") {
          return Response.json(
            { error: { code: "UNAVAILABLE", message: "503" } },
            { status: 503 },
          );
        }
        return {
          counts: { due_followup: 1, total: 1 },
          items: [
            {
              can_mute: false,
              category: "tracking_todo",
              created_at: "2026-12-12T08:00:00Z",
              fact: "Concurrent lock item A",
              id: "ah-r6-a",
              priority: "high",
              source: "due_followup",
              tracking_item: {
                kind: "todo",
                revision: 5,
                tracking_item_id: targetA,
              },
            },
          ],
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body, params }) => {
          const payload = body as { expected_revision: number };
          if (params.trackingItemId === targetA) {
            postedRevsA.push(payload.expected_revision);
            if (postedRevsA.length === 1) {
              return new Promise((resolve) => {
                resolveFirstPostA = resolve;
              });
            }
          }
          return { revision: payload.expected_revision + 1 };
        },
      );

    const itemA: TeamHubNeedsYouTrackingItem = {
      content: "Concurrent lock item A",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: targetA,
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "/library/wiki",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const queryClientA = makeQueryClient();
    const renderA = () => (
      <QueryClientProvider client={queryClientA}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TrackingPopoverView
              item={itemA}
              itemKey={`tracking:${targetA}`}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              presentInInbox
              roomsById={new Map()}
              tenantId={tenantId}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    // 1. Mount A1 starts v5 POST /act (remains in flight)
    const a1 = render(renderA());
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() => expect(resolveFirstPostA).toBeDefined());
    expect(postedRevsA).toEqual([5]);

    // 2. Unmount A1 and remount A2 WHILE first POST is STILL in flight ->
    //    buttons MUST be disabled across mounts and clicks trigger zero duplicate POST/GET!
    a1.unmount();
    const callsBeforeRemount = actionHomeCallsA;
    const a2 = render(renderA());
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-tracking-reschedule"),
    ).toBeDisabled();
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    expect(postedRevsA).toEqual([5]);
    expect(actionHomeCallsA).toBe(callsBeforeRemount);

    // 3. First POST resolves 409, its refresh hits 503 -> lock releases, floor stays 5
    feedStatusA = "503";
    await act(async () => {
      resolveFirstPostA?.(
        Response.json(
          { error: { code: "CONFLICT", message: "stale rev 5" } },
          { status: 409 },
        ),
      );
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    a2.unmount();

    // 4. Mid-await pre-POST re-read: start action when revision is unknown (refresh awaits),
    //    raise rejectedRevisionFloor to 5 WHILE awaiting, then refresh returns stale 5 ->
    //    synchronous pre-POST check MUST abort with zero POST!
    const targetB = "trk-r6-p12-b";
    const postedRevsB: number[] = [];
    let phaseB: "initial_503" | "pending_refresh" = "initial_503";
    let resolveRefreshB: ((value: unknown) => void) | undefined;

    const runtimeB = createTestTeamHubRuntime();
    const tenantB = runtimeB.seed.tenant.id;
    runtimeB.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        if (phaseB === "initial_503") {
          return Response.json(
            { error: { code: "UNAVAILABLE", message: "503" } },
            { status: 503 },
          );
        }
        return new Promise((resolve) => {
          resolveRefreshB = resolve;
        });
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const payload = body as { expected_revision: number };
          postedRevsB.push(payload.expected_revision);
          return { revision: payload.expected_revision + 1 };
        },
      );

    const itemB: TeamHubNeedsYouTrackingItem = {
      content: "Mid-await floor update item B",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: targetB,
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "/library/wiki",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const bView = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtimeB}>
          <MemoryRouter>
            <TrackingPopoverView
              item={itemB}
              itemKey={`tracking:${targetB}`}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              presentInInbox
              roomsById={new Map()}
              tenantId={tenantB}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    phaseB = "pending_refresh";
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() => expect(resolveRefreshB).toBeDefined());

    // Simulate concurrent 409 updating rejectedRevisionFloor = 5 WHILE refresh awaits!
    act(() => {
      recordTrackingItemRejectedRevision(tenantB, targetB, 5);
    });
    await act(async () => {
      resolveRefreshB?.({
        counts: { due_followup: 1, total: 1 },
        items: [
          {
            can_mute: false,
            category: "tracking_todo",
            created_at: "2026-12-12T08:00:00Z",
            fact: "Mid-await floor update item B",
            id: "ah-r6-b",
            priority: "high",
            source: "due_followup",
            tracking_item: {
              kind: "todo",
              revision: 5,
              tracking_item_id: targetB,
            },
          },
        ],
      });
    });
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/Could not refresh/i);
    expect(postedRevsB).toEqual([]);
    bView.unmount();

    // --- Part B: Mid-await 404 confirmedGone blocks late POST even if refresh resolves rev 7 ---
    const targetC = "trk-r6-p12-c";
    const postedRevsC: number[] = [];
    let phaseC: "initial_503" | "pending_refresh" = "initial_503";
    let resolveRefreshC: ((value: unknown) => void) | undefined;

    const runtimeC = createTestTeamHubRuntime();
    const tenantC = runtimeC.seed.tenant.id;
    runtimeC.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        if (phaseC === "initial_503") {
          return Response.json(
            { error: { code: "UNAVAILABLE", message: "503" } },
            { status: 503 },
          );
        }
        return new Promise((resolve) => {
          resolveRefreshC = resolve;
        });
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const payload = body as { expected_revision: number };
          postedRevsC.push(payload.expected_revision);
          return { revision: payload.expected_revision + 1 };
        },
      );

    const itemC: TeamHubNeedsYouTrackingItem = {
      content: "Mid-await 404 gone item C",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: targetC,
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "/library/wiki",
      updated_at: "2026-12-12T10:00:00Z",
    };

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtimeC}>
          <MemoryRouter>
            <TrackingPopoverView
              item={itemC}
              itemKey={`tracking:${targetC}`}
              nowMs={Date.parse("2026-12-12T12:00:00Z")}
              onClose={vi.fn()}
              onNavigate={vi.fn()}
              presentInInbox
              roomsById={new Map()}
              tenantId={tenantC}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    phaseC = "pending_refresh";
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() => expect(resolveRefreshC).toBeDefined());

    // Simulate concurrent 404 marking confirmedGone WHILE refresh awaits!
    act(() => {
      markTrackingItemConfirmedGone(tenantC, targetC);
    });
    await act(async () => {
      resolveRefreshC?.({
        counts: { due_followup: 1, total: 1 },
        items: [
          {
            can_mute: false,
            category: "tracking_todo",
            created_at: "2026-12-12T08:00:00Z",
            fact: "Mid-await 404 gone item C",
            id: "ah-r6-c",
            priority: "high",
            source: "due_followup",
            tracking_item: {
              kind: "todo",
              revision: 7,
              tracking_item_id: targetC,
            },
          },
        ],
      });
    });
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/no longer open/i);
    expect(postedRevsC).toEqual([]);
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
  });
});

describe("Activity Popover regressions (Codex Round 7)", () => {
  beforeEach(() => {
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("R7-P1-1 & R7-P2-1: persists windowExhausted across snooze refetch + limit=50 503 + top-20 refresh + unmount, shows snoozed-specific copy without suggesting snooze again, and unlocks ONLY once a real revision arrives", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const targetId = "trk-r7-item-51";
    const requestedLimits: number[] = [];
    const postedActs: Array<{ action: string; expected_revision: number }> = [];

    const makeEarlierSlice = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        can_mute: false,
        category: "tracking_todo",
        created_at: "2026-12-12T08:00:00Z",
        fact: `Earlier ${i + 1}`,
        id: `ah-r7-${i + 1}`,
        priority: "medium",
        source: "due_followup",
        tracking_item: {
          kind: "todo",
          revision: 1,
          tracking_item_id: `trk-r7-earlier-${i + 1}`,
        },
      }));

    let limit50Mode: "absent" | "503" | "rev4" = "absent";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", ({ request }) => {
        const limit = Number(
          new URL(request.url).searchParams.get("limit") ?? "20",
        );
        requestedLimits.push(limit);
        if (limit >= 50) {
          if (limit50Mode === "503") {
            return Response.json(
              { error: { code: "UNAVAILABLE", message: "503 limit=50" } },
              { status: 503 },
            );
          }
          if (limit50Mode === "rev4") {
            return {
              counts: { due_followup: 50, total: 50 },
              items: [
                ...makeEarlierSlice(49),
                {
                  can_mute: false,
                  category: "tracking_todo",
                  created_at: "2026-12-12T08:00:00Z",
                  fact: "Item #51 moved into window",
                  id: "ah-r7-target",
                  priority: "high",
                  source: "due_followup",
                  tracking_item: {
                    kind: "todo",
                    revision: 4,
                    tracking_item_id: targetId,
                  },
                },
              ],
            };
          }
          return {
            counts: { due_followup: 65, total: 65 },
            items: makeEarlierSlice(50),
          };
        }
        return {
          counts: { due_followup: 65, total: 65 },
          items: makeEarlierSlice(20),
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const payload = body as { action: string; expected_revision: number };
          postedActs.push(payload);
          return { revision: payload.expected_revision + 1 };
        },
      );

    const baseItem: TeamHubNeedsYouTrackingItem = {
      content: "Item #51 real snooze + 503 persistence",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: targetId,
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "/library/wiki",
      updated_at: "2026-12-12T10:00:00Z",
    };

    const queryClient = makeQueryClient();
    const onUnsnooze = vi.fn(async () => undefined);

    function Harness({ initialSnoozed }: { readonly initialSnoozed: boolean }) {
      const [snoozed, setSnoozed] = useState(initialSnoozed);
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <TrackingPopoverView
                item={{
                  ...baseItem,
                  snoozed,
                  snoozed_until: snoozed ? "2026-12-13T10:00:00Z" : undefined,
                }}
                itemKey={`tracking:${targetId}`}
                nowMs={Date.parse("2026-12-12T12:00:00Z")}
                onClose={vi.fn()}
                onNavigate={vi.fn()}
                onSnooze={async () => {
                  // Simulate real use-needs-you-inbox.ts snooze invalidating action-home
                  setSnoozed(true);
                  await queryClient.invalidateQueries({
                    queryKey: actionHomeFeedQueryKey(tenantId),
                  });
                }}
                onUnsnooze={onUnsnooze}
                presentInInbox
                roomsById={new Map()}
                tenantId={tenantId}
              />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }

    const v1 = render(<Harness initialSnoozed={false} />);

    // 1. Exhausts 50-item window once and shows unsnoozed hint (suggests snoozing)
    const initialNotice = await screen.findByTestId(
      "activity-popover-tracking-window-limit",
    );
    expect(initialNotice).toHaveTextContent(/snooze it here/i);
    expect(requestedLimits).toEqual([20, 50]);
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-tracking-reschedule"),
    ).toBeDisabled();

    // 2. Real snooze triggers action-home invalidation while limit=50 returns 503!
    limit50Mode = "503";
    fireEvent.click(screen.getByRole("button", { name: /Snooze/i }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Snooze until Tomorrow/i }),
    );

    // Wait for snoozed state + refetch cycle to settle (limit=20 200, limit=50 503)
    const unsnoozeBtn = await screen.findByRole("button", {
      name: /Unsnooze/i,
    });
    await waitFor(() =>
      expect(requestedLimits.length).toBeGreaterThanOrEqual(4),
    );

    // P2-1: Snoozed notice must NOT tell user to snooze again; guides Open in chat / unsnooze
    const snoozedNotice = screen.getByTestId(
      "activity-popover-tracking-window-limit",
    );
    expect(snoozedNotice).toHaveTextContent(/is snoozed/i);
    expect(snoozedNotice).toHaveTextContent(/unsnooze/i);
    expect(snoozedNotice.textContent).not.toMatch(/or snooze it/i);
    expect(
      zhPopover.activityPopover.trackingOutsideWindowSnoozedHint,
    ).not.toContain("\u5148\u6682\u7f13");
    expect(unsnoozeBtn).not.toBeDisabled();

    // P1-1: Even after limit=50 returned 503 AND another top-20 refresh succeeds,
    // Mark done & Move to tomorrow MUST stay locked!
    await act(async () => {
      await queryClient.refetchQueries({
        exact: true,
        queryKey: actionHomeFeedQueryKey(tenantId),
      });
    });
    const limitsAfterRefetch = requestedLimits.length;
    const completeBtn = screen.getByTestId(
      "activity-popover-tracking-complete",
    );
    const rescheduleBtn = screen.getByTestId(
      "activity-popover-tracking-reschedule",
    );
    expect(completeBtn).toBeDisabled();
    expect(rescheduleBtn).toBeDisabled();

    // Clicking three times under sustained 503 triggers ZERO GET [20, 50] and ZERO POST
    fireEvent.click(completeBtn);
    fireEvent.click(rescheduleBtn);
    fireEvent.click(completeBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestedLimits.length).toBe(limitsAfterRefetch);
    expect(postedActs).toEqual([]);

    // 3. Unmount & remount while limit=50 still returns 503 -> STILL locked!
    v1.unmount();
    const v2 = render(<Harness initialSnoozed />);
    expect(
      screen.getByTestId("activity-popover-tracking-window-limit"),
    ).toHaveTextContent(/is snoozed/i);
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-tracking-reschedule"),
    ).toBeDisabled();

    // 4. Once server returns a real valid revision (rev 4) for this trackingItemId,
    //    windowExhausted clears and Mark done succeeds with expected_revision: 4!
    limit50Mode = "rev4";
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: actionHomeFeedQueryKey(tenantId),
      });
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    expect(
      screen.queryByTestId("activity-popover-tracking-window-limit"),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() =>
      expect(postedActs).toEqual([
        { action: "complete", expected_revision: 4 },
      ]),
    );
    v2.unmount();
  });
});

describe("Activity Popover regressions (Codex Round 8)", () => {
  beforeEach(() => {
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    resetPromotedSuggestionsForTest();
  });

  it("R8-P1-1 & R8-P2-1: late rejected v5 from delayed limit=50 response never clears windowExhausted lock, declarative window copy updates cleanly on snooze and vanishes on valid v6", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const targetId = "trk-r8-item-21";
    const requestedLimits: number[] = [];
    const postedRevisions: number[] = [];

    const makeEarlierSlice = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        can_mute: false,
        category: "tracking_todo",
        created_at: "2026-12-12T08:00:00Z",
        fact: `Earlier ${i + 1}`,
        id: `ah-r8-${i + 1}`,
        priority: "medium",
        source: "due_followup",
        tracking_item: {
          kind: "todo",
          revision: 1,
          tracking_item_id: `trk-r8-earlier-${i + 1}`,
        },
      }));

    const makeTargetEntry = (revision: number) => ({
      can_mute: false,
      category: "tracking_todo",
      created_at: "2026-12-12T08:00:00Z",
      fact: "Item #21 pushed out after 409",
      id: "ah-r8-target",
      priority: "high",
      source: "due_followup",
      tracking_item: {
        kind: "todo",
        revision,
        tracking_item_id: targetId,
      },
    });

    type Limit50Mode =
      | "initial_rev5"
      | "delayed_stale5"
      | "absent_51"
      | "503"
      | "rev6";
    let limit50Mode: Limit50Mode = "initial_rev5";
    let resolveDelayedStale5: ((value: unknown) => void) | undefined;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", ({ request }) => {
        const limit = Number(
          new URL(request.url).searchParams.get("limit") ?? "20",
        );
        requestedLimits.push(limit);
        if (limit >= 50) {
          if (limit50Mode === "initial_rev5") {
            return {
              counts: { due_followup: 25, total: 25 },
              items: [...makeEarlierSlice(20), makeTargetEntry(5)],
            };
          }
          if (limit50Mode === "delayed_stale5") {
            limit50Mode = "absent_51";
            return new Promise((resolve) => {
              resolveDelayedStale5 = resolve;
            });
          }
          if (limit50Mode === "absent_51") {
            return {
              counts: { due_followup: 65, total: 65 },
              items: makeEarlierSlice(50),
            };
          }
          if (limit50Mode === "503") {
            return Response.json(
              { error: { code: "UNAVAILABLE", message: "503 limit=50" } },
              { status: 503 },
            );
          }
          return {
            counts: { due_followup: 50, total: 50 },
            items: [...makeEarlierSlice(49), makeTargetEntry(6)],
          };
        }
        return {
          counts: { due_followup: 65, total: 65 },
          items: makeEarlierSlice(20),
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body }) => {
          const payload = body as { expected_revision: number };
          postedRevisions.push(payload.expected_revision);
          if (payload.expected_revision <= 5) {
            return Response.json(
              { error: { code: "CONFLICT", message: "stale v5" } },
              { status: 409 },
            );
          }
          return { revision: 7 };
        },
      );

    const baseItem: TeamHubNeedsYouTrackingItem = {
      content: "Item #21 delayed stale v5 race",
      created_at: "2026-12-11T00:00:00Z",
      due_at: "2026-12-12T10:00:00Z",
      id: targetId,
      kind: "todo",
      overdue: true,
      snoozed: false,
      source_ref: "/library/wiki",
      updated_at: "2026-12-12T10:00:00Z",
    };

    let serverSnoozedUntil: string | undefined;
    const snoozeRequests: Array<Record<string, unknown>> = [];
    const unsnoozeRequests: Array<Record<string, unknown>> = [];
    let inboxGetCount = 0;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => {
        inboxGetCount += 1;
        return {
          counts: {
            needs_you: serverSnoozedUntil ? 0 : 1,
            snoozed: serverSnoozedUntil ? 1 : 0,
            waiting: 0,
          },
          decisions: [],
          due_tracking_items: [
            {
              ...baseItem,
              snoozed: Boolean(serverSnoozedUntil),
              ...(serverSnoozedUntil
                ? { snoozed_until: serverSnoozedUntil }
                : {}),
            },
          ],
          generated_at: "2026-12-12T12:00:00Z",
          herdr_terminals: [],
          waiting_work_items: [],
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/inbox/needs-you/snooze",
        ({ body }) => {
          const payload = (body ?? {}) as {
            item_id: string;
            item_kind: string;
            snoozed_until: string;
          };
          snoozeRequests.push(payload);
          serverSnoozedUntil = payload.snoozed_until;
          return {
            item_id: payload.item_id,
            item_kind: payload.item_kind,
            snoozed_until: payload.snoozed_until,
          };
        },
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
        ({ body }) => {
          const payload = (body ?? {}) as {
            item_id: string;
            item_kind: string;
          };
          unsnoozeRequests.push(payload);
          serverSnoozedUntil = undefined;
          return {
            item_id: payload.item_id,
            item_kind: payload.item_kind,
          };
        },
      );

    const queryClient = makeQueryClient();

    function ConnectedTrackingHarness() {
      const inbox = useNeedsYouInbox(tenantId, true);
      const actions = useLiveCenterActions({
        canFetch: true,
        inbox,
        markIgnoredTask: vi.fn(),
        queryClient,
        refetchWorkItems: vi.fn(async () => undefined),
        runtime,
        tenantId,
        unignoreTask: vi.fn(),
      });
      const liveItem =
        inbox.data.due_tracking_items?.find(
          (candidate) => candidate.id === targetId,
        ) ?? baseItem;
      const presentInInbox =
        inbox.isAvailable && !inbox.isLoading && !inbox.error
          ? Boolean(
              inbox.data.due_tracking_items?.some(
                (candidate) => candidate.id === targetId,
              ),
            )
          : undefined;
      return (
        <TrackingPopoverView
          item={liveItem}
          itemKey={`tracking:${targetId}`}
          nowMs={Date.parse("2026-12-12T12:00:00Z")}
          onClose={vi.fn()}
          onNavigate={vi.fn()}
          onSnooze={
            inbox.isAvailable && !liveItem.snoozed
              ? actions.handleSnooze("tracking_item", liveItem.id)
              : undefined
          }
          onUnsnooze={
            inbox.isAvailable && liveItem.snoozed
              ? actions.handleUnsnooze("tracking_item", liveItem.id)
              : undefined
          }
          pending={
            inbox.pendingKeys.has(`snooze:tracking_item:${liveItem.id}`) ||
            inbox.pendingKeys.has(`unsnooze:tracking_item:${liveItem.id}`)
          }
          presentInInbox={presentInInbox}
          roomsById={new Map()}
          tenantId={tenantId}
        />
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ConnectedTrackingHarness />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Wait for real useNeedsYouInbox initial load + Item #21 revision 5 via limit=50
    await waitFor(() => expect(inboxGetCount).toBeGreaterThanOrEqual(1));
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );

    // 2. Start a background limit=50 refetch whose stale v5 response is delayed
    limit50Mode = "delayed_stale5";
    void queryClient.refetchQueries({
      exact: true,
      queryKey: [...actionHomeFeedQueryKey(tenantId), "limit", 50],
    });
    await waitFor(() => expect(resolveDelayedStale5).toBeDefined());

    // 3. Click Mark done (v5) -> 409 Conflict -> refresh hits absent_51 ->
    //    locks windowExhausted AND renders declarative window-limit notice (NOT actionError!)
    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    expect(
      await screen.findByTestId("activity-popover-tracking-window-limit"),
    ).toHaveTextContent(/snooze it here/i);
    expect(screen.queryByTestId("activity-popover-tracking-error")).toBeNull();
    expect(postedRevisions).toEqual([5]);
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();

    // 4. Delayed older limit=50 response carrying rejected v5 arrives late ->
    //    MUST NOT clear windowExhausted or re-enable Mark done / Move to tomorrow!
    await act(async () => {
      resolveDelayedStale5?.({
        counts: { due_followup: 25, total: 25 },
        items: [...makeEarlierSlice(20), makeTargetEntry(5)],
      });
    });
    expect(
      screen.getByTestId("activity-popover-tracking-window-limit"),
    ).toBeVisible();
    expect(
      screen.getByTestId("activity-popover-tracking-complete"),
    ).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-tracking-reschedule"),
    ).toBeDisabled();

    // 5. Real useNeedsYouInbox + useLiveCenterActions Snooze hits real POST /snooze,
    //    triggers real inbox + action-home invalidation while limit=50 returns 503 ->
    //    declarative notice switches to snoozed copy (no "or snooze it"),
    //    and subsequent top-20 refresh + 3 clicks emit ZERO extra GET [20, 50] and ZERO POST!
    limit50Mode = "503";
    const inboxGetsBeforeSnooze = inboxGetCount;
    fireEvent.click(screen.getByRole("button", { name: /Snooze/i }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Snooze until Tomorrow/i }),
    );
    await screen.findByRole("button", { name: /Unsnooze/i });

    expect(snoozeRequests).toHaveLength(1);
    expect(snoozeRequests[0]).toMatchObject({
      item_id: targetId,
      item_kind: "tracking_item",
    });
    expect(inboxGetCount).toBeGreaterThan(inboxGetsBeforeSnooze);
    expect(unsnoozeRequests).toEqual([]);

    const snoozedNotice = screen.getByTestId(
      "activity-popover-tracking-window-limit",
    );
    expect(snoozedNotice).toHaveTextContent(/is snoozed/i);
    expect(snoozedNotice.textContent).not.toMatch(/or snooze it/i);
    expect(screen.queryByTestId("activity-popover-tracking-error")).toBeNull();

    await act(async () => {
      await queryClient.refetchQueries({
        exact: true,
        queryKey: actionHomeFeedQueryKey(tenantId),
      });
    });
    const requestsBeforeThreeClicks = requestedLimits.length;
    const completeBtn = screen.getByTestId(
      "activity-popover-tracking-complete",
    );
    const rescheduleBtn = screen.getByTestId(
      "activity-popover-tracking-reschedule",
    );
    expect(completeBtn).toBeDisabled();
    expect(rescheduleBtn).toBeDisabled();

    fireEvent.click(completeBtn);
    fireEvent.click(rescheduleBtn);
    fireEvent.click(completeBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(requestedLimits.length).toBe(requestsBeforeThreeClicks);
    expect(postedRevisions).toEqual([5]);

    // 6. Genuine valid v6 (> rejectedFloor 5) arrives -> unlocks Mark done,
    //    completely removes the window-limit notice AND any stale error, and POSTs v6!
    limit50Mode = "rev6";
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: actionHomeFeedQueryKey(tenantId),
      });
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-complete"),
      ).not.toBeDisabled(),
    );
    expect(
      screen.queryByTestId("activity-popover-tracking-window-limit"),
    ).toBeNull();
    expect(screen.queryByTestId("activity-popover-tracking-error")).toBeNull();

    fireEvent.click(screen.getByTestId("activity-popover-tracking-complete"));
    await waitFor(() => expect(postedRevisions).toEqual([5, 6]));
  });
});
