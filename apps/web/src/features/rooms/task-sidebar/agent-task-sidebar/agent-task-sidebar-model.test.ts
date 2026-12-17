import { beforeEach, describe, expect, it } from "vitest";

import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouInbox,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  buildAgentSidebarGroups,
  computeAgentSidebarSnoozeUntil,
  DEFAULT_AGENT_SIDEBAR_FILTER,
  extractFirstLineSummary,
  formatCompactRelativeTime,
  readAgentTaskSidebarPinned,
  writeAgentTaskSidebarPinned,
} from "./agent-task-sidebar-model";

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> & {
    id: string;
    number: number;
    title: string;
  },
): TeamHubWorkItem {
  const actor = {
    display_name: "Codex",
    id: "actor-codex",
    kind: "agent" as const,
    tenant_id: "tenant-1",
  };
  return {
    assignees: [
      {
        actor,
        assigned_at: "2026-12-12T08:00:00Z",
        assigned_by: actor,
      },
    ],
    created_at: "2026-12-12T08:00:00Z",
    created_by: actor,
    description: "",
    explicit_access_grants: [],
    kind: "issue",
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-1",
    updated_at: "2026-12-12T09:00:00Z",
    updated_by: actor,
    version: 1,
    ...overrides,
  };
}

function makeDecision(
  overrides: Partial<TeamHubNeedsYouDecisionItem> & { decision_id: string },
): TeamHubNeedsYouDecisionItem {
  const { card: cardOverride, ...rest } = overrides;
  return {
    card: {
      card_type: "personal_notice",
      decision_id: overrides.decision_id,
      decision_owner: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
      },
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "q1",
            input: "radio",
            options: [
              { id: "opt-a", label: "Proceed with option A" },
              { id: "opt-b", label: "Wait for review" },
            ],
            prompt: "How should I proceed?",
          },
        ],
      },
      requester: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent",
      },
      status: "pending",
      title: "Choose deployment strategy",
      version: 1,
      ...cardOverride,
    },
    created_at: "2026-12-12T09:10:00Z",
    message_id: `msg-${overrides.decision_id}`,
    room_id: "room-dm",
    room_kind: "direct",
    room_member_decision_allowed: false,
    room_name: "Codex",
    snoozed: false,
    ...rest,
  };
}

describe("agent-task-sidebar-model", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    defineGlobalProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        clear: () => store.clear(),
        getItem: (key: string) => store.get(key) ?? null,
        key: (index: number) => [...store.keys()][index] ?? null,
        get length() {
          return store.size;
        },
        removeItem: (key: string) => store.delete(key),
        setItem: (key: string, value: string) => store.set(key, value),
      } satisfies Storage,
    });
  });

  it("groups items in strict Orca priority order and links pending decisions", () => {
    const nowMs = Date.parse("2026-12-12T09:30:00Z");
    const items: TeamHubWorkItem[] = [
      makeWorkItem({
        id: "wi-closed",
        number: 66,
        resolution: "completed",
        state: "resolved",
        title: "Ship release",
        updated_at: "2026-12-12T08:30:00Z",
      }),
      makeWorkItem({
        id: "wi-planned",
        number: 75,
        state: "open",
        title: "Draft follow-up plan",
        updated_at: "2026-12-12T09:05:00Z",
      }),
      makeWorkItem({
        id: "wi-waiting",
        number: 72,
        state: "waiting",
        title: "Wait for CI check",
        updated_at: "2026-12-12T09:10:00Z",
        wait_reason: "GitHub Actions CI",
      }),
      makeWorkItem({
        id: "wi-progress",
        number: 71,
        state: "in_progress",
        title: "Implement sidebar rows",
        updated_at: "2026-12-12T09:25:00Z",
      }),
      makeWorkItem({
        id: "wi-needs-you",
        number: 69,
        state: "in_progress",
        title: "Confirm rollout window",
        updated_at: "2026-12-12T09:20:00Z",
      }),
      makeWorkItem({
        archived_at: "2026-12-12T08:00:00Z",
        id: "wi-archived",
        number: 10,
        state: "resolved",
        title: "Archived item",
      }),
    ];

    const inbox: TeamHubNeedsYouInbox = {
      counts: { needs_you: 2, snoozed: 0, waiting: 1 },
      decisions: [
        makeDecision({
          alter_ego_task_id: "wi-needs-you",
          decision_id: "dec-linked",
        }),
        makeDecision({
          decision_id: "dec-standalone",
          room_id: "room-dm",
        }),
      ],
      generated_at: "2026-12-12T09:30:00Z",
      herdr_terminals: [],
      waiting_work_items: [],
    };

    const result = buildAgentSidebarGroups({
      agentActorId: "actor-codex",
      filter: DEFAULT_AGENT_SIDEBAR_FILTER,
      inbox,
      items,
      nowMs,
      roomId: "room-dm",
    });

    expect(result.groups.needs_you.map((e) => e.item.id)).toEqual([
      "wi-needs-you",
    ]);
    expect(result.groups.needs_you[0]?.decisions).toHaveLength(1);
    expect(result.groups.in_progress.map((e) => e.item.id)).toEqual([
      "wi-progress",
    ]);
    expect(result.groups.waiting.map((e) => e.item.id)).toEqual(["wi-waiting"]);
    expect(result.groups.planned.map((e) => e.item.id)).toEqual(["wi-planned"]);
    expect(result.groups.closed.map((e) => e.item.id)).toEqual(["wi-closed"]);
    expect(result.unattachedDecisions.map((d) => d.decision_id)).toEqual([
      "dec-standalone",
    ]);
    expect(result.all.map((e) => e.item.id)).toEqual([
      "wi-needs-you",
      "wi-progress",
      "wi-waiting",
      "wi-planned",
      "wi-closed",
    ]);
    expect(result.maxNumberChars).toBe(3);
  });

  it("filters by status, snoozed visibility, and title or #number search", () => {
    const nowMs = Date.parse("2026-12-12T09:30:00Z");
    const items: TeamHubWorkItem[] = [
      makeWorkItem({
        id: "wi-1",
        number: 101,
        snoozed_until: "2026-12-12T18:00:00Z",
        state: "waiting",
        title: "Check vendor invoice",
      }),
      makeWorkItem({
        id: "wi-2",
        number: 102,
        state: "in_progress",
        title: "Sync upstream fixes",
      }),
    ];

    const hiddenSnoozed = buildAgentSidebarGroups({
      filter: { query: "", showSnoozed: false, status: "all" },
      items,
      nowMs,
      roomId: "room-dm",
    });
    expect(hiddenSnoozed.all.map((e) => e.item.id)).toEqual(["wi-2"]);
    expect(hiddenSnoozed.snoozedCount).toBe(1);

    const byNumber = buildAgentSidebarGroups({
      filter: { query: "#101", showSnoozed: true, status: "all" },
      items,
      nowMs,
      roomId: "room-dm",
    });
    expect(byNumber.all.map((e) => e.item.id)).toEqual(["wi-1"]);

    const byStatus = buildAgentSidebarGroups({
      filter: { query: "", showSnoozed: true, status: "in_progress" },
      items,
      nowMs,
      roomId: "room-dm",
    });
    expect(byStatus.all.map((e) => e.item.id)).toEqual(["wi-2"]);
  });

  it("computes deterministic snooze presets and compact relative times", () => {
    const morning = new Date(2026, 11, 12, 10, 15, 0);
    const laterToday = new Date(
      computeAgentSidebarSnoozeUntil("later_today", morning),
    );
    expect(laterToday.getHours()).toBe(18);
    expect(laterToday.getMinutes()).toBe(0);

    const evening = new Date(2026, 11, 12, 18, 20, 0);
    const laterEvening = new Date(
      computeAgentSidebarSnoozeUntil("later_today", evening),
    );
    expect(laterEvening.getHours()).toBe(22);

    const tomorrow = new Date(
      computeAgentSidebarSnoozeUntil("tomorrow", morning),
    );
    expect(tomorrow.getDate()).toBe(13);
    expect(tomorrow.getHours()).toBe(9);

    const nextWeek = new Date(
      computeAgentSidebarSnoozeUntil("next_week", morning),
    );
    expect(nextWeek.getDate()).toBe(19);
    expect(nextWeek.getHours()).toBe(9);

    const nowMs = Date.parse("2026-12-12T10:00:00Z");
    expect(
      formatCompactRelativeTime("2026-12-12T09:59:45Z", nowMs, "en-US"),
    ).toBe("1m");
    expect(
      formatCompactRelativeTime("2026-12-12T09:56:00Z", nowMs, "en-US"),
    ).toBe("4m");
    expect(
      formatCompactRelativeTime("2026-12-12T08:00:00Z", nowMs, "en-US"),
    ).toBe("2h");
    expect(
      formatCompactRelativeTime("2026-12-09T10:00:00Z", nowMs, "en-US"),
    ).toBe("3d");
  });

  it("persists pinned sidebar state and extracts clean header summaries", () => {
    expect(readAgentTaskSidebarPinned("acct-1")).toBe(false);
    writeAgentTaskSidebarPinned("acct-1", true);
    expect(readAgentTaskSidebarPinned("acct-1")).toBe(true);
    writeAgentTaskSidebarPinned("acct-1", false);
    expect(readAgentTaskSidebarPinned("acct-1")).toBe(false);

    expect(extractFirstLineSummary("\n# Focus\nDo work")).toBe("Focus");
    expect(extractFirstLineSummary("- Handle triage")).toBe("Handle triage");
    expect(extractFirstLineSummary("   ")).toBeNull();
    expect(
      extractFirstLineSummary(
        "\n- You are **LingerX** __reviewer__ *on duty* with `snake_case` and [docs](https://example.com).\nOther",
      ),
    ).toBe("You are LingerX reviewer on duty with snake_case and docs.");
  });

  it("filters null work items and inbox entries without throwing (#1732)", () => {
    const nowMs = Date.parse("2026-12-12T09:30:00Z");
    const validItem = makeWorkItem({
      id: "wi-valid",
      number: 88,
      state: "in_progress",
      title: "Valid work item",
    });

    const result = buildAgentSidebarGroups({
      agentActorId: "actor-codex",
      filter: DEFAULT_AGENT_SIDEBAR_FILTER,
      inbox: {
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [null as unknown as TeamHubNeedsYouDecisionItem],
        generated_at: "2026-12-12T09:30:00Z",
        herdr_terminals: [],
        waiting_work_items: [null as unknown as never],
      },
      items: [null as unknown as TeamHubWorkItem, validItem],
      nowMs,
      roomId: "room-dm",
    });

    expect(result.groups.in_progress.map((entry) => entry.item.id)).toEqual([
      "wi-valid",
    ]);
    expect(result.all).toHaveLength(1);
  });
});
