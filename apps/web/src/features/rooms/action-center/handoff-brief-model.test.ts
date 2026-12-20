import { describe, expect, it } from "vitest";

import type {
  TeamHubNeedsYouInbox,
  TeamHubTenantFailedRoomRun,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import { buildHandoffBrief, buildHandoffDraft } from "./handoff-brief-model";

const tenantId = "tenant-handoff";
const human = {
  display_name: "Owner",
  id: "human-owner",
  kind: "human" as const,
  tenant_id: tenantId,
};
const agent = {
  display_name: "Atlas",
  id: "agent-atlas",
  kind: "agent" as const,
  tenant_id: tenantId,
};
const sinceMs = Date.parse("2026-12-20T08:00:00Z");

function workItem(
  id: string,
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [
      {
        actor: agent,
        assigned_at: "2026-12-20T08:00:00Z",
        assigned_by: human,
      },
    ],
    created_at: "2026-12-20T07:00:00Z",
    created_by: human,
    description: "Recorded activity",
    explicit_access_grants: [],
    external_links: [],
    goal_id: "goal-release",
    goal_title: "Release readiness",
    id,
    kind: "task",
    number: 1,
    origin_room_id: "room-atlas",
    priority: "medium",
    referenced_actors: [],
    state: "in_progress",
    tenant_id: tenantId,
    title: id,
    updated_at: "2026-12-20T09:00:00Z",
    updated_by: agent,
    version: 1,
    ...overrides,
  };
}

const emptyInbox: TeamHubNeedsYouInbox = {
  counts: { needs_you: 0, snoozed: 0, waiting: 0 },
  decisions: [],
  generated_at: "2026-12-20T12:00:00Z",
  herdr_terminals: [],
  waiting_work_items: [],
};

describe("handoff brief model", () => {
  it("groups attempts by goal and classifies completion, failure, approval, and external evidence", () => {
    const approval = {
      alter_ego_task_id: "waiting",
      card: {
        card_type: "personal_notice" as const,
        decision_id: "decision-1",
        decision_owner: human,
        intent: "decision_requested" as const,
        kind: "question" as const,
        requester: agent,
        status: "pending" as const,
        title: "Ship the release?",
        version: 1,
      },
      created_at: "2026-12-20T10:00:00Z",
      decision_id: "decision-1",
      message_id: "message-1",
      room_id: "room-atlas",
      room_kind: "direct" as const,
      room_member_decision_allowed: false,
      room_name: "Atlas",
      snoozed: false,
    };
    const inbox: TeamHubNeedsYouInbox = {
      ...emptyInbox,
      counts: { needs_you: 1, snoozed: 0, waiting: 0 },
      decisions: [approval],
    };
    const brief = buildHandoffBrief({
      inbox,
      sinceMs,
      workItems: [
        workItem("completed", {
          resolution: "completed",
          state: "resolved",
          updated_at: "2026-12-20T08:30:00Z",
        }),
        workItem("waiting", {
          state: "waiting",
          wait_reason: "Waiting for release approval",
          updated_at: "2026-12-20T10:00:00Z",
        }),
        workItem("evidence", {
          external_links: [
            {
              kind: "pr",
              label: "PR #42",
              url: "https://github.com/example/repo/pull/42",
            },
          ],
          state: "in_progress",
          updated_at: "2026-12-20T09:30:00Z",
        }),
        workItem("old-unresolved", {
          state: "waiting",
          updated_at: "2026-12-19T08:00:00Z",
          wait_reason: "Waiting for a vendor response",
        }),
        workItem("old-completed", {
          resolution: "completed",
          state: "resolved",
          updated_at: "2026-12-19T08:00:00Z",
        }),
      ],
    });

    expect(brief.goals).toHaveLength(1);
    expect(brief.goals[0]?.title).toBe("Release readiness");
    expect(brief.goals[0]?.attempts.map((attempt) => attempt.status)).toEqual([
      "needs_decision",
      "external_action",
      "completed",
      "external_action",
    ]);
    expect(brief.totals).toEqual({
      completed: 1,
      failed: 0,
      needs_decision: 1,
      external_action: 2,
    });
    expect(
      brief.goals[0]?.attempts.find(
        (attempt) => attempt.workItemId === "waiting",
      )?.decisionIds,
    ).toEqual(["decision-1"]);
  });

  it("keeps failed run evidence separate and writes a local-only draft without approval language", () => {
    const failed: TeamHubTenantFailedRoomRun = {
      agent_actor_id: agent.id,
      agent_display_name: agent.display_name,
      attempt_count: 2,
      failed_at: "2026-12-20T11:00:00Z",
      event_ordinal: 4,
      failure: { code: "execution_failed", detail: "Build failed" },
      room_id: "room-atlas",
      run_id: "run-failed",
      visibility_title: "Publish release",
    };
    const brief = buildHandoffBrief({
      failedRooms: [failed],
      inbox: emptyInbox,
      sinceMs,
    });
    const draft = buildHandoffDraft(brief);

    expect(brief.totals.failed).toBe(1);
    expect(draft).toContain("[failed] Publish release failed: Build failed");
    expect(draft).not.toMatch(/auto.?approv|approve now/iu);
  });

  it("retains unresolved standalone decisions and failed runs before the window", () => {
    const oldDecision = {
      card: {
        card_type: "personal_notice" as const,
        decision_id: "decision-old",
        decision_owner: human,
        intent: "decision_requested" as const,
        kind: "question" as const,
        requester: agent,
        status: "pending" as const,
        title: "Choose a rollout path",
        version: 1,
      },
      created_at: "2026-12-19T08:00:00Z",
      decision_id: "decision-old",
      message_id: "message-old",
      room_id: "room-atlas",
      room_kind: "direct" as const,
      room_member_decision_allowed: false,
      room_name: "Atlas",
      snoozed: false,
    };
    const oldFailed: TeamHubTenantFailedRoomRun = {
      agent_actor_id: agent.id,
      agent_display_name: agent.display_name,
      attempt_count: 1,
      failed_at: "2026-12-19T08:00:00Z",
      event_ordinal: 1,
      failure: { code: "execution_failed", detail: "Old failure" },
      room_id: "room-atlas",
      run_id: "run-old-failed",
      visibility_title: "Old run",
    };
    const brief = buildHandoffBrief({
      failedRooms: [oldFailed],
      inbox: { ...emptyInbox, decisions: [oldDecision] },
      sinceMs,
    });

    expect(brief.totals.needs_decision).toBe(1);
    expect(brief.totals.failed).toBe(1);
  });
});
