import { describe, expect, it } from "vitest";

import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";

import {
  isSameAgentIdentity,
  resolveAllTabCount,
  resolveLiveCenterHeaderVisibility,
  resolveLiveCenterRowAgentPresentation,
} from "./live-center-row-meta";

const coordinator = {
  display_name: "LingerX",
  id: "actor-coordinator",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

const perfEngineer = {
  display_name: "LingerX Performance Engineer",
  id: "actor-perf",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

const securityAuditor = {
  display_name: "LingerX Security Auditor",
  id: "actor-security",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  return {
    assignees: [
      {
        actor: perfEngineer,
        assigned_at: "2026-12-21T02:00:00Z",
        assigned_by: coordinator,
      },
    ],
    created_at: "2026-12-21T02:00:00Z",
    created_by: coordinator,
    description: "",
    explicit_access_grants: [],
    external_links: [],
    id: "wi-637",
    kind: "task",
    number: 637,
    priority: "high",
    referenced_actors: [],
    state: "in_progress",
    tenant_id: "tenant-1",
    title: "Raise per-agent parallel task limit",
    updated_at: "2026-12-21T02:16:00Z",
    updated_by: perfEngineer,
    version: 1,
    ...overrides,
  };
}

describe("isSameAgentIdentity", () => {
  it("matches by normalized ID when both IDs are present", () => {
    expect(
      isSameAgentIdentity(
        { displayName: "Perf Eng", id: " Actor-Perf " },
        { displayName: "Renamed Perf Eng", id: "actor-perf" },
      ),
    ).toBe(true);

    expect(
      isSameAgentIdentity(
        { displayName: "Same Label", id: "actor-1" },
        { displayName: "Same Label", id: "actor-2" },
      ),
    ).toBe(false);
  });

  it("falls back to normalized display name when either ID is missing", () => {
    expect(
      isSameAgentIdentity(
        { displayName: "  LingerX Security Auditor ", id: "" },
        { displayName: "lingerx security auditor", id: "actor-security" },
      ),
    ).toBe(true);

    expect(
      isSameAgentIdentity(
        { displayName: "Agent A" },
        { displayName: "Agent B", id: "actor-b" },
      ),
    ).toBe(false);
  });
});

describe("resolveLiveCenterRowAgentPresentation", () => {
  it("deduplicates same-agent delegated and running tasks while preserving live execution and tooltip attribution", () => {
    const result = resolveLiveCenterRowAgentPresentation({
      agentActor: perfEngineer,
      item: makeWorkItem({
        task_execution: {
          control_revision: 1,
          control_settled_revision: 1,
          desired_control: "run",
          execution_revision: 1,
          execution_updated_at: "2026-12-21T02:16:00Z",
          generation: 1,
          pending_control: false,
          status: "running",
        },
      }),
      roomName: "LingerX Performance Engineer",
      runningTask: {
        assignee_agent_id: "ACTOR-PERF",
        assignee_name: "LingerX Performance Engineer",
        origin_room_id: "room-perf",
        started_at: "2026-12-21T02:16:00Z",
        status: "running",
        task_id: "rt-637",
        title: "Raise per-agent parallel task limit",
        work_item_id: "wi-637",
      },
    });

    expect(result.primaryAgent).toEqual(perfEngineer);
    expect(result.delegatedExecutor).toBeUndefined();
    expect(result.delegatedSpecialistId).toBe(perfEngineer.id);
    expect(result.delegatedCoordinatorName).toBe("LingerX");
    expect(result.liveExecutionState).toBe("running");
    expect(result.liveExecutionStartedAt).toBe("2026-12-21T02:16:00Z");
    expect(result.distinctRoomName).toBeUndefined();
  });

  it("exposes delegatedExecutor only when the executing Agent differs from the primary Agent", () => {
    const result = resolveLiveCenterRowAgentPresentation({
      agentActor: coordinator,
      item: makeWorkItem({
        assignees: [
          {
            actor: coordinator,
            assigned_at: "2026-12-21T02:00:00Z",
            assigned_by: coordinator,
          },
          {
            actor: securityAuditor,
            assigned_at: "2026-12-21T02:01:00Z",
            assigned_by: coordinator,
          },
        ],
      }),
      roomName: "Release Ops",
    });

    expect(result.primaryAgent).toEqual(coordinator);
    expect(result.delegatedExecutor).toEqual(securityAuditor);
    expect(result.delegatedSpecialistId).toBe(securityAuditor.id);
    expect(result.distinctRoomName).toBe("Release Ops");
    expect(result.liveExecutionState).toBeNull();
  });

  it("deduplicates roomName against both primary and delegated executor display names", () => {
    const result = resolveLiveCenterRowAgentPresentation({
      agentActor: coordinator,
      item: makeWorkItem({
        assignees: [
          {
            actor: securityAuditor,
            assigned_at: "2026-12-21T02:01:00Z",
            assigned_by: coordinator,
          },
        ],
      }),
      roomName: "  lingerx security auditor ",
    });

    expect(result.delegatedExecutor).toEqual(securityAuditor);
    expect(result.distinctRoomName).toBeUndefined();
  });

  it("clears live execution state on resolved work items without an active runningTask", () => {
    const result = resolveLiveCenterRowAgentPresentation({
      agentActor: perfEngineer,
      item: makeWorkItem({
        state: "resolved",
        task_execution: {
          control_revision: 1,
          control_settled_revision: 1,
          desired_control: "run",
          execution_revision: 1,
          execution_updated_at: "2026-12-21T02:16:00Z",
          generation: 1,
          pending_control: false,
          status: "running",
        },
      }),
    });

    expect(result.liveExecutionState).toBeNull();
  });
});

describe("resolveAllTabCount and resolveLiveCenterHeaderVisibility", () => {
  it("omits the All tab badge when totalOpen duplicates a single status tab and keeps it when statuses coexist", () => {
    expect(resolveAllTabCount({ live: 59, needsYou: 0, totalOpen: 59 })).toBe(
      undefined,
    );
    expect(resolveAllTabCount({ live: 0, needsYou: 3, totalOpen: 3 })).toBe(
      undefined,
    );
    expect(resolveAllTabCount({ live: 0, needsYou: 0, totalOpen: 0 })).toBe(
      undefined,
    );
    expect(resolveAllTabCount({ live: 4, needsYou: 2, totalOpen: 7 })).toBe(7);
    expect(resolveAllTabCount({ live: 2, needsYou: 0, totalOpen: 3 })).toBe(3);
  });

  it("hides redundant single-group headers and preserves headers when multiple groups or filters are active", () => {
    // Sole in_progress group on All tab -> hide redundant In progress header.
    expect(
      resolveLiveCenterHeaderVisibility({
        actionHomeActive: false,
        filterActive: false,
        hasInProgressContent: true,
        hasNeedsYouContent: false,
        hasPlannedContent: false,
        hasRecentlyCompleted: false,
        hasSnoozedExtras: false,
        hasWaitingContent: false,
        view: "all",
      }),
    ).toEqual({ hideInProgressHeader: true, hideNeedsYouHeader: false });

    // Multi-group on All tab (Needs you + In progress) -> keep both headers.
    expect(
      resolveLiveCenterHeaderVisibility({
        actionHomeActive: false,
        filterActive: false,
        hasInProgressContent: true,
        hasNeedsYouContent: true,
        hasPlannedContent: false,
        hasRecentlyCompleted: false,
        hasSnoozedExtras: false,
        hasWaitingContent: false,
        view: "all",
      }),
    ).toEqual({ hideInProgressHeader: false, hideNeedsYouHeader: false });

    // Live tab without recently completed -> hide redundant In progress header.
    expect(
      resolveLiveCenterHeaderVisibility({
        actionHomeActive: false,
        filterActive: false,
        hasInProgressContent: true,
        hasNeedsYouContent: true,
        hasPlannedContent: false,
        hasRecentlyCompleted: false,
        hasSnoozedExtras: false,
        hasWaitingContent: false,
        view: "live",
      }),
    ).toEqual({ hideInProgressHeader: true, hideNeedsYouHeader: false });

    // Live tab with recently completed -> keep header to separate sections.
    expect(
      resolveLiveCenterHeaderVisibility({
        actionHomeActive: false,
        filterActive: false,
        hasInProgressContent: true,
        hasNeedsYouContent: false,
        hasPlannedContent: false,
        hasRecentlyCompleted: true,
        hasSnoozedExtras: false,
        hasWaitingContent: false,
        view: "live",
      }),
    ).toEqual({ hideInProgressHeader: false, hideNeedsYouHeader: false });

    // Active search/filter -> always show headers with matched counts.
    expect(
      resolveLiveCenterHeaderVisibility({
        actionHomeActive: false,
        filterActive: true,
        hasInProgressContent: true,
        hasNeedsYouContent: false,
        hasPlannedContent: false,
        hasRecentlyCompleted: false,
        hasSnoozedExtras: false,
        hasWaitingContent: false,
        view: "all",
      }),
    ).toEqual({ hideInProgressHeader: false, hideNeedsYouHeader: false });
  });
});
