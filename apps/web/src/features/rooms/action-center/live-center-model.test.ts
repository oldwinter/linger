import { describe, expect, it } from "vitest";

import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import {
  buildLiveCenterModel,
  DEFAULT_LIVE_CENTER_FILTER,
  isLiveCenterFilterActive,
  resolveLiveCenterTargetForTab,
} from "./live-center-model";

const TENANT_ID = "tenant-northstar";
const NOW_MS = Date.parse("2026-12-12T12:00:00Z");

const humanActor = {
  display_name: "Jenny",
  id: "actor-human",
  kind: "human" as const,
  tenant_id: TENANT_ID,
};

const codexActor = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent" as const,
  tenant_id: TENANT_ID,
};

const atlasActor = {
  display_name: "Atlas",
  id: "actor-atlas",
  kind: "agent" as const,
  tenant_id: TENANT_ID,
};

function makeWorkItem(
  id: string,
  number: number,
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [
      {
        actor: codexActor,
        assigned_at: "2026-12-12T09:00:00Z",
        assigned_by: humanActor,
      },
    ],
    created_at: "2026-12-12T09:00:00Z",
    created_by: humanActor,
    description: "",
    explicit_access_grants: [],
    external_links: [],
    id,
    kind: "task",
    number,
    origin_room_id: "room-codex",
    origin_room_name: "Codex",
    priority: "medium",
    referenced_actors: [],
    state: "in_progress",
    tenant_id: TENANT_ID,
    title: `Item ${number}`,
    updated_at: "2026-12-12T11:00:00Z",
    updated_by: codexActor,
    version: 1,
    ...overrides,
  };
}

const rooms: TeamHubRoomListItem[] = [
  {
    created_at: "2026-12-01T00:00:00Z",
    created_by: humanActor,
    direct_peer: codexActor,
    id: "room-codex",
    kind: "direct",
    latest_room_seq: 5,
    name: "Codex",
    read_through_room_seq: 5,
    tenant_id: TENANT_ID,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-12T11:00:00Z",
  },
  {
    created_at: "2026-12-01T00:00:00Z",
    created_by: humanActor,
    direct_peer: atlasActor,
    id: "room-atlas",
    kind: "direct",
    latest_room_seq: 5,
    name: "Atlas",
    read_through_room_seq: 5,
    tenant_id: TENANT_ID,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-12T11:00:00Z",
  },
];

const agents = [
  { actor: codexActor },
  { actor: atlasActor },
] as unknown as TeamHubTenantAgent[];

const emptyInbox: TeamHubNeedsYouInbox = {
  counts: { needs_you: 0, snoozed: 0, waiting: 0 },
  decisions: [],
  generated_at: "2026-12-12T12:00:00Z",
  herdr_terminals: [],
  waiting_work_items: [],
};

describe("live-center-model", () => {
  it("groups cross-agent work items into Orca status buckets, attaches decisions, and builds agent directory counts", () => {
    const waitingWithDecision = makeWorkItem("wi-1", 101, {
      state: "waiting",
      title: "Approve release deploy",
      wait_reason: "Needs approval",
    });
    const inProgress = makeWorkItem("wi-2", 102, {
      state: "in_progress",
      title: "Run nightly checks",
    });
    const waitingOnly = makeWorkItem("wi-3", 103, {
      assignees: [
        {
          actor: atlasActor,
          assigned_at: "2026-12-12T09:00:00Z",
          assigned_by: humanActor,
        },
      ],
      origin_room_id: "room-atlas",
      origin_room_name: "Atlas",
      state: "waiting",
      title: "Wait for upstream PR",
      wait_reason: "Waiting on CI",
    });
    const planned = makeWorkItem("wi-4", 104, {
      state: "open",
      title: "Refactor notifications",
    });
    const closed = makeWorkItem("wi-5", 105, {
      resolution: "completed",
      state: "resolved",
      title: "Ship telemetry card",
    });

    const inbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 2, snoozed: 0, waiting: 0 },
      decisions: [
        {
          alter_ego_task_id: "wi-1",
          card: {
            card_type: "personal_notice",
            decision_id: "dec-attached",
            decision_owner: humanActor,
            intent: "decision_requested",
            kind: "question",
            requester: codexActor,
            status: "pending",
            title: "Ship now?",
            version: 1,
          },
          created_at: "2026-12-12T11:30:00Z",
          decision_id: "dec-attached",
          message_id: "msg-1",
          room_id: "room-codex",
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Codex",
          snoozed: false,
        },
        {
          card: {
            card_type: "personal_notice",
            decision_id: "dec-standalone",
            decision_owner: humanActor,
            intent: "decision_requested",
            kind: "question",
            requester: atlasActor,
            status: "pending",
            title: "Pick region",
            version: 1,
          },
          created_at: "2026-12-12T11:35:00Z",
          decision_id: "dec-standalone",
          message_id: "msg-2",
          room_id: "room-atlas",
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Atlas",
          snoozed: false,
        },
      ],
      generated_at: "2026-12-12T12:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };

    const model = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [
        waitingWithDecision,
        inProgress,
        waitingOnly,
        planned,
        closed,
      ],
    });

    // wi-1 has an attached pending decision, so it elevates into needs_you and is deduplicated from unattachedDecisions.
    expect(model.groups.needs_you.map((e) => e.id)).toEqual(["wi-1"]);
    expect(model.groups.needs_you[0]!.decisions).toHaveLength(1);
    expect(model.unattachedDecisions.map((d) => d.decision_id)).toEqual([
      "dec-standalone",
    ]);
    expect(model.groups.in_progress.map((e) => e.id)).toEqual(["wi-2"]);
    expect(model.groups.waiting.map((e) => e.id)).toEqual(["wi-3"]);
    expect(model.groups.planned.map((e) => e.id)).toEqual(["wi-4"]);
    expect(model.groups.closed.map((e) => e.id)).toEqual(["wi-5"]);
    expect(model.counts.needsYou).toBe(2);
    expect(model.counts.inProgress).toBe(1);
    expect(model.counts.waiting).toBe(1);
    expect(model.counts.planned).toBe(1);
    expect(model.counts.closed).toBe(1);

    // Agent directory reflects open counts across both agents.
    expect(model.agentOptions).toEqual([
      {
        actorId: "actor-codex",
        count: 3,
        displayName: "Codex",
        roomId: "room-codex",
      },
      {
        actorId: "actor-atlas",
        count: 2,
        displayName: "Atlas",
        roomId: "room-atlas",
      },
    ]);
  });

  it("filters cleanly by agent, status, query (#number or text), and snooze visibility", () => {
    const codexSnoozed = makeWorkItem("wi-snoozed", 201, {
      snoozed_until: "2026-12-13T09:00:00Z",
      state: "waiting",
      title: "Deferred billing audit",
    });
    const atlasActive = makeWorkItem("wi-atlas", 202, {
      assignees: [
        {
          actor: atlasActor,
          assigned_at: "2026-12-12T09:00:00Z",
          assigned_by: humanActor,
        },
      ],
      origin_room_id: "room-atlas",
      origin_room_name: "Atlas",
      state: "in_progress",
      title: "Migrate OAuth tokens",
    });

    const byAgent = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: { ...DEFAULT_LIVE_CENTER_FILTER, agentActorId: "actor-atlas" },
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [codexSnoozed, atlasActive],
    });
    expect(byAgent.allWorkItems.map((e) => e.id)).toEqual(["wi-atlas"]);

    const byNumber = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: { ...DEFAULT_LIVE_CENTER_FILTER, query: "#201" },
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [codexSnoozed, atlasActive],
    });
    expect(byNumber.allWorkItems.map((e) => e.id)).toEqual(["wi-snoozed"]);

    const hideSnoozed = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: { ...DEFAULT_LIVE_CENTER_FILTER, showSnoozed: false },
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [codexSnoozed, atlasActive],
    });
    expect(hideSnoozed.allWorkItems.map((e) => e.id)).toEqual(["wi-atlas"]);

    const snoozedOnly = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: { ...DEFAULT_LIVE_CENTER_FILTER, snoozedOnly: true },
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [codexSnoozed, atlasActive],
    });
    expect(snoozedOnly.allWorkItems.map((e) => e.id)).toEqual(["wi-snoozed"]);
    expect(isLiveCenterFilterActive(DEFAULT_LIVE_CENTER_FILTER)).toBe(false);
    expect(
      isLiveCenterFilterActive({
        ...DEFAULT_LIVE_CENTER_FILTER,
        agentActorId: "actor-atlas",
      }),
    ).toBe(true);
  });

  it("does not duplicate shared-DM decisions onto unrelated in-progress or resolved work items", () => {
    const sharedRoomNeedsYou = makeWorkItem("wi-needs", 201, {
      origin_room_id: "room-codex",
      state: "waiting",
      work_room_id: "room-codex",
    });
    const sharedRoomInProgress = makeWorkItem("wi-active", 202, {
      origin_room_id: "room-codex",
      state: "in_progress",
      work_room_id: "room-codex",
    });
    const sharedRoomClosed = makeWorkItem("wi-done", 203, {
      origin_room_id: "room-codex",
      resolution: "completed",
      state: "resolved",
      work_room_id: "room-codex",
    });

    const inbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 1, snoozed: 0, waiting: 0 },
      decisions: [
        {
          alter_ego_task_id: "wi-needs",
          card: {
            card_type: "personal_notice",
            decision_id: "dec-shared-dm",
            decision_owner: humanActor,
            intent: "decision_requested",
            kind: "question",
            requester: codexActor,
            status: "pending",
            title: "Approve rollout?",
            version: 1,
          },
          created_at: "2026-12-12T11:30:00Z",
          decision_id: "dec-shared-dm",
          message_id: "msg-shared-1",
          room_id: "room-codex",
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Codex",
          snoozed: false,
        },
      ],
      generated_at: "2026-12-12T12:00:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };

    const model = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [sharedRoomNeedsYou, sharedRoomInProgress, sharedRoomClosed],
    });

    expect(model.groups.needs_you.map((e) => e.id)).toEqual(["wi-needs"]);
    expect(model.groups.in_progress.map((e) => e.id)).toEqual(["wi-active"]);
    expect(model.groups.closed.map((e) => e.id)).toEqual(["wi-done"]);
    expect(model.groups.in_progress[0]!.decisions).toHaveLength(0);
    expect(model.groups.closed[0]!.decisions).toHaveLength(0);
    expect(model.unattachedDecisions).toHaveLength(0);
  });

  it("maps legacy Action Center tab deep links into unified Live Center view & filter targets", () => {
    expect(resolveLiveCenterTargetForTab("running").view).toBe("live");
    expect(resolveLiveCenterTargetForTab("needs-you").view).toBe("needs-you");
    expect(resolveLiveCenterTargetForTab("waiting").filter.status).toBe(
      "waiting",
    );
    expect(resolveLiveCenterTargetForTab("snoozed").filter.snoozedOnly).toBe(
      true,
    );
    expect(resolveLiveCenterTargetForTab(undefined).view).toBe("all");
  });

  it("tolerates Go null slices and missing nested actors without throwing", () => {
    const nullishWorkItem = {
      ...makeWorkItem("wi-null", 77, { state: "in_progress" }),
      assignees: null,
    } as unknown as TeamHubWorkItem;
    const nullishInbox = {
      counts: { needs_you: 1, snoozed: 0, waiting: 1 },
      decisions: [
        {
          card: {
            card_type: "personal_notice",
            decision_id: "dec-null-req",
            intent: "decision_requested",
            kind: "question",
            requester: undefined,
            status: "pending",
            title: "Missing requester",
            version: 1,
          },
          created_at: "2026-12-12T11:30:00Z",
          decision_id: "dec-null-req",
          message_id: "msg-null",
          room_id: "room-codex",
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Codex",
          snoozed: false,
        },
      ],
      generated_at: "2026-12-12T12:00:00Z",
      herdr_terminals: null,
      waiting_work_items: [
        {
          pending_decision_ids: null,
          work_item: makeWorkItem("wi-wait-null", 78, { state: "waiting" }),
        },
      ],
    } as unknown as TeamHubNeedsYouInbox;

    const model = buildLiveCenterModel({
      agents: [{ actor: null } as unknown as TeamHubTenantAgent],
      failedRoomIds: [],
      filter: { ...DEFAULT_LIVE_CENTER_FILTER, agentActorId: codexActor.id },
      inbox: nullishInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [nullishWorkItem],
    });

    expect(model.groups.in_progress.map((entry) => entry.id)).toEqual([
      "wi-null",
    ]);
    expect(model.groups.waiting.map((entry) => entry.id)).toEqual([
      "wi-wait-null",
    ]);
    expect(model.unattachedDecisions.map((d) => d.decision_id)).toEqual([
      "dec-null-req",
    ]);
  });

  it("survives Go JSON null slices and nested null fields in inbox decisions, waiting items, and work items", () => {
    const nullPayloadInbox = {
      counts: { needs_you: 2, snoozed: 0, waiting: 1 },
      decisions: [
        {
          card: null,
          created_at: "2026-12-12T11:30:00Z",
          decision_id: "dec-null-card",
          message_id: "msg-null-card",
          room_id: "room-codex",
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Codex",
          snoozed: false,
        },
        {
          card: {
            card_type: "personal_notice",
            decision_id: "dec-null-requester",
            intent: "decision_requested",
            kind: "question",
            requester: null,
            status: "pending",
            title: "Approve migration?",
            version: 1,
          },
          created_at: "2026-12-12T11:35:00Z",
          decision_id: "dec-null-requester",
          message_id: "msg-null-requester",
          room_id: "room-codex",
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Codex",
          snoozed: false,
        },
      ],
      due_tracking_items: null,
      generated_at: "2026-12-12T12:00:00Z",
      herdr_terminals: null,
      waiting_work_items: [
        {
          needs_approval: false,
          pending_decision_ids: null,
          snoozed: false,
          work_item: {
            ...makeWorkItem("wi-null-pending", 301, {
              state: "waiting",
              title: "Waiting with null pending_decision_ids",
            }),
            assignees: null,
          },
        },
      ],
    } as unknown as TeamHubNeedsYouInbox;

    const workItemWithNullAssignees = {
      ...makeWorkItem("wi-null-assignees", 302, {
        state: "in_progress",
        title: "Active item with null assignees",
      }),
      assignees: null,
    } as unknown as TeamHubWorkItem;

    const unfiltered = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: nullPayloadInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [workItemWithNullAssignees],
    });

    expect(unfiltered.groups.waiting.map((entry) => entry.id)).toEqual([
      "wi-null-pending",
    ]);
    expect(unfiltered.groups.in_progress.map((entry) => entry.id)).toEqual([
      "wi-null-assignees",
    ]);
    expect(
      unfiltered.unattachedDecisions.map((decision) => decision.decision_id),
    ).toEqual(["dec-null-requester"]);
    expect(unfiltered.counts.needsYou).toBe(1);
    expect(unfiltered.counts.inProgress).toBe(1);
    expect(unfiltered.counts.live).toBe(1);

    // Filtering by agent and query against a null-requester decision must not throw.
    const filteredByAgent = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: {
        ...DEFAULT_LIVE_CENTER_FILTER,
        agentActorId: "actor-codex",
        query: "migration",
      },
      inbox: nullPayloadInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: [],
      runningTasks: [],
      workItems: [workItemWithNullAssignees],
    });
    expect(
      filteredByAgent.unattachedDecisions.map(
        (decision) => decision.decision_id,
      ),
    ).toEqual(["dec-null-requester"]);
  });

  it("unifies counts.live with deduplicated counts.inProgress so overlapping running tasks are never double-counted", () => {
    const activeWithTask = makeWorkItem("wi-active-1", 401, {
      origin_room_id: "room-codex",
      state: "in_progress",
      title: "Run integration tests",
    });
    const activeWithoutTask = makeWorkItem("wi-active-2", 402, {
      assignees: [
        {
          actor: atlasActor,
          assigned_at: "2026-12-12T09:00:00Z",
          assigned_by: humanActor,
        },
      ],
      origin_room_id: "room-atlas",
      origin_room_name: "Atlas",
      state: "in_progress",
      title: "Draft rollout checklist",
    });

    const overlappingModel = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: ["room-codex"],
      runningTasks: [
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:50:00Z",
          status: "running",
          task_id: "task-overlap-1",
          title: "Run integration tests",
          work_item_id: "wi-active-1",
        },
      ],
      workItems: [activeWithTask, activeWithoutTask],
    });

    // 2 in-progress work items where 1 overlaps with a running task -> exact count 2 (not 3).
    expect(overlappingModel.counts.inProgress).toBe(2);
    expect(overlappingModel.counts.live).toBe(2);
    expect(overlappingModel.counts.totalOpen).toBe(2);
    expect(overlappingModel.runningTasks).toEqual([]);
    expect(overlappingModel.groups.in_progress).toHaveLength(2);

    // Adding an unlinked running task and an active room run increments both counts 1:1.
    const withExtrasModel = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: ["room-codex", "room-atlas"],
      runningTasks: [
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:50:00Z",
          status: "running",
          task_id: "task-overlap-1",
          title: "Run integration tests",
          work_item_id: "wi-active-1",
        },
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:55:00Z",
          status: "running",
          task_id: "task-unlinked-2",
          title: "Standalone background sweep",
          work_item_id: "wi-unloaded-external",
        },
      ],
      workItems: [activeWithTask, activeWithoutTask],
    });

    // 2 in-progress items + 1 unlinked task + 1 uncovered active room (room-atlas) = 4.
    expect(withExtrasModel.counts.inProgress).toBe(4);
    expect(withExtrasModel.counts.live).toBe(4);
    expect(withExtrasModel.counts.totalOpen).toBe(4);
    expect(withExtrasModel.runningTasks.map((task) => task.task_id)).toEqual([
      "task-unlinked-2",
    ]);
    expect(withExtrasModel.activeRoomRuns).toHaveLength(1);
    expect(withExtrasModel.groups.in_progress).toHaveLength(2);
  });

  it("counts and retains running tasks linked to non-in_progress work items consistently with active runs (#1182)", () => {
    const waitingItem = makeWorkItem("wi-waiting-1", 501, {
      origin_room_id: "room-codex",
      state: "waiting",
      title: "Await partner sign-off",
      wait_reason: "Pending external reply",
    });
    const plannedItem = makeWorkItem("wi-planned-1", 502, {
      origin_room_id: "room-codex",
      state: "open",
      title: "Queued follow-up",
    });

    const waitingModel = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: ["room-atlas"],
      runningTasks: [
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:50:00Z",
          status: "running",
          task_id: "rt-linked-waiting",
          title: "Linked running task on waiting item",
          work_item_id: "wi-waiting-1",
        },
      ],
      workItems: [waitingItem],
    });

    // 1 running task linked to a waiting Work Item + 1 active room run = 2 everywhere.
    expect(waitingModel.counts.inProgress).toBe(2);
    expect(waitingModel.counts.live).toBe(2);
    expect(waitingModel.counts.waiting).toBe(1);
    expect(waitingModel.runningTasks.map((task) => task.task_id)).toEqual([
      "rt-linked-waiting",
    ]);
    expect(waitingModel.activeRoomRuns).toHaveLength(1);
    expect(waitingModel.groups.in_progress).toHaveLength(0);

    const plannedModel = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: ["room-atlas"],
      runningTasks: [
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:50:00Z",
          status: "running",
          task_id: "rt-linked-planned",
          title: "Linked running task on planned item",
          work_item_id: "wi-planned-1",
        },
      ],
      workItems: [plannedItem],
    });

    expect(plannedModel.counts.inProgress).toBe(2);
    expect(plannedModel.counts.live).toBe(2);
    expect(plannedModel.counts.planned).toBe(1);
    expect(plannedModel.runningTasks.map((task) => task.task_id)).toEqual([
      "rt-linked-planned",
    ]);
    expect(plannedModel.activeRoomRuns).toHaveLength(1);
    expect(plannedModel.groups.in_progress).toHaveLength(0);

    // When linked to an in_progress Work Item, deduplicate consistently everywhere (1).
    const inProgressItem = makeWorkItem("wi-inprog-1", 503, {
      origin_room_id: "room-codex",
      state: "in_progress",
      title: "Already in progress item",
    });
    const deduplicatedModel = buildLiveCenterModel({
      agents,
      failedRoomIds: [],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms,
      runningRoomIds: ["room-codex"],
      runningTasks: [
        {
          assignee_agent_id: "actor-codex",
          assignee_name: "Codex",
          origin_room_id: "room-codex",
          started_at: "2026-12-12T11:50:00Z",
          status: "running",
          task_id: "rt-linked-inprog",
          title: "Already in progress item",
          work_item_id: "wi-inprog-1",
        },
      ],
      workItems: [inProgressItem],
    });

    expect(deduplicatedModel.counts.inProgress).toBe(1);
    expect(deduplicatedModel.counts.live).toBe(1);
    expect(deduplicatedModel.runningTasks).toEqual([]);
    expect(deduplicatedModel.activeRoomRuns).toEqual([]);
    expect(deduplicatedModel.groups.in_progress.map((e) => e.id)).toEqual([
      "wi-inprog-1",
    ]);
  });

  it("excludes archived and inactive direct-peer assistants from attentionEntries and agentOptions (#1654)", () => {
    const archivedPeerActor = {
      display_name: "Retired Bot",
      id: "actor-retired",
      kind: "agent" as const,
      tenant_id: "tenant-a",
    };
    const inactivePeerActor = {
      display_name: "Paused Bot",
      id: "actor-paused",
      kind: "agent" as const,
      tenant_id: "tenant-a",
    };
    const archivedDirectRoom: TeamHubRoomListItem = {
      ...rooms[0]!,
      direct_peer: archivedPeerActor,
      direct_peer_active: false,
      direct_peer_archived: true,
      id: "room-retired",
      name: "Retired Bot",
    };
    const inactiveDirectRoom: TeamHubRoomListItem = {
      ...rooms[0]!,
      direct_peer: inactivePeerActor,
      direct_peer_active: false,
      id: "room-paused",
      name: "Paused Bot",
    };

    const model = buildLiveCenterModel({
      agents: [
        ...agents,
        {
          actor: archivedPeerActor,
          archived_at: "2026-12-10T00:00:00Z",
          status: "archived",
        } as unknown as TeamHubTenantAgent,
        {
          actor: inactivePeerActor,
        } as unknown as TeamHubTenantAgent,
      ],
      failedRoomIds: ["room-retired", "room-paused"],
      filter: DEFAULT_LIVE_CENTER_FILTER,
      inbox: emptyInbox,
      nowMs: NOW_MS,
      rooms: [...rooms, archivedDirectRoom, inactiveDirectRoom],
      runningRoomIds: [],
      runningTasks: [],
      workItems: [],
    });

    expect(model.attentionEntries).toEqual([]);
    expect(model.counts.needsYou).toBe(0);
    expect(model.agentOptions.map((option) => option.actorId)).not.toContain(
      "actor-retired",
    );
    expect(model.agentOptions.map((option) => option.actorId)).not.toContain(
      "actor-paused",
    );
    expect(model.agentOptions.map((option) => option.actorId)).toEqual(
      expect.arrayContaining(["actor-codex", "actor-atlas"]),
    );
  });
});
