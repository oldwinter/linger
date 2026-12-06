import { describe, expect, it } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubRunStatus,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { seedTeamMd } from "@/test/teamhub-seed";

import {
  buildLiveTopologyGraph,
  type NeedsYouInboxSnapshot,
} from "./live-topology-model";

const humanActor: TeamHubActorRef = {
  id: "actor-human",
  tenant_id: "tenant-1",
  kind: "human",
  display_name: "Alice",
};

const coordinatorActor: TeamHubActorRef = {
  id: seedTeamMd.orchestrator.actor_id,
  tenant_id: "tenant-1",
  kind: "agent",
  display_name: "Codex Lead",
};

const verifierActor: TeamHubActorRef = {
  id: seedTeamMd.members[0]!.actor_id,
  tenant_id: "tenant-1",
  kind: "agent",
  display_name: "Verifier Bot",
};

const extraObserverActor: TeamHubActorRef = {
  id: "actor-extra",
  tenant_id: "tenant-1",
  kind: "agent",
  display_name: "Release Watcher",
};

describe("buildLiveTopologyGraph", () => {
  it("overlays human sponsor, live working/waiting/needs_you/idle states, tasks, and worktrees", () => {
    const runStatuses: TeamHubRunStatus[] = [
      {
        id: "run-1",
        run_id: "run-1",
        room_id: "room-1",
        agent: {
          id: coordinatorActor.id,
          kind: "agent",
          display_name: "Codex Lead",
        },
        status: "active",
        replied: false,
        revision: 3,
        created_at: "2026-12-04T10:00:00Z",
        updated_at: "2026-12-04T10:01:00Z",
      },
      {
        id: "run-2",
        run_id: "run-2",
        room_id: "room-1",
        agent: {
          id: extraObserverActor.id,
          kind: "agent",
          display_name: "Release Watcher",
        },
        status: "active",
        replied: false,
        queued: true,
        revision: 1,
        created_at: "2026-12-04T10:00:00Z",
        updated_at: "2026-12-04T10:01:00Z",
      },
    ];

    const workItems: TeamHubWorkItem[] = [
      {
        id: "wi-1",
        tenant_id: "tenant-1",
        number: 12,
        kind: "task",
        title: "Verify secret scanner bounds",
        description: "Check zip-slip and secret blocking.",
        referenced_actors: [],
        priority: "high",
        state: "in_progress",
        external_links: [
          {
            kind: "worktree",
            label: "wt/p2-packaging",
            ref: "feat/p2-packaging",
          },
        ],
        version: 1,
        created_by: humanActor,
        updated_by: humanActor,
        assignees: [
          {
            actor: coordinatorActor,
            assigned_by: humanActor,
            assigned_at: "2026-12-04T10:00:00Z",
          },
        ],
        explicit_access_grants: [],
        origin_room_id: "room-1",
        created_at: "2026-12-04T10:00:00Z",
        updated_at: "2026-12-04T10:01:00Z",
      },
    ];

    const needsYou: NeedsYouInboxSnapshot = {
      generated_at: "2026-12-04T10:02:00Z",
      counts: {
        needs_you: 1,
        waiting: 0,
        snoozed: 0,
      },
      decisions: [
        {
          decision_id: "dec-1",
          message_id: "msg-1",
          room_id: "room-1",
          room_name: "Release War Room",
          room_kind: "room",
          created_at: "2026-12-04T10:02:00Z",
          snoozed: false,
          room_member_decision_allowed: false,
          card: {
            card_type: "personal_notice",
            intent: "decision_requested",
            version: 1,
            decision_owner: {
              id: humanActor.id,
              display_name: "Alice",
              kind: "human",
            },
            requester: {
              id: verifierActor.id,
              display_name: "Verifier Bot",
              kind: "agent",
            },
            decision_id: "dec-1",
            kind: "runtime_permission",
            title: "Approve production verification command",
            status: "pending",
          },
        },
      ],
      waiting_work_items: [],
      herdr_terminals: [],
    };

    const graph = buildLiveTopologyGraph({
      document: seedTeamMd,
      actors: [humanActor, coordinatorActor, verifierActor, extraObserverActor],
      runStatuses,
      backgroundTasks: [],
      workItems,
      needsYou,
      roomId: "room-1",
      width: 600,
    });

    expect(graph.nodes).toHaveLength(4);
    const byId = new Map(graph.nodes.map((node) => [node.actorId, node]));

    expect(byId.get(humanActor.id)?.state).toBe("needs_you");
    expect(byId.get(coordinatorActor.id)?.state).toBe("working");
    expect(byId.get(coordinatorActor.id)?.activeTaskCount).toBe(1);
    expect(byId.get(coordinatorActor.id)?.worktreeCount).toBe(1);
    expect(byId.get(verifierActor.id)?.state).toBe("needs_you");
    expect(byId.get(verifierActor.id)?.needsYouCount).toBe(1);
    expect(byId.get(extraObserverActor.id)?.state).toBe("waiting");

    expect(graph.summary).toEqual({
      workingCount: 1,
      waitingCount: 1,
      needsYouCount: 1,
      idleCount: 0,
      totalActiveTasks: 1,
      totalWorktrees: 1,
    });

    // Sponsor edge + handoff/report edges from team.md
    expect(graph.edges.some((edge) => edge.kind === "sponsor")).toBe(true);
    expect(graph.edges.some((edge) => edge.kind === "handoff")).toBe(true);
    expect(graph.edges.some((edge) => edge.kind === "report")).toBe(true);
    expect(graph.paths).toHaveLength(graph.edges.length);
  });

  it("extracts safe http(s) external links on task summaries and ignores unsafe schemes", () => {
    const workItems: TeamHubWorkItem[] = [
      {
        id: "wi-links",
        tenant_id: "tenant-1",
        number: 289,
        kind: "task",
        title: "Review PR #289",
        description: "Verify links",
        referenced_actors: [],
        priority: "medium",
        state: "in_progress",
        external_links: [
          {
            kind: "url",
            label: "Bad JS Link",
            url: "javascript:alert(1)",
          },
          {
            kind: "pr",
            label: "PR #289",
            ref: "oldwinter/linger#289",
            url: "https://github.com/oldwinter/linger/pull/289",
          },
          {
            kind: "issue",
            label: "Issue #289",
            ref: "oldwinter/linger#289",
            url: "https://github.com/oldwinter/linger/issues/289",
          },
        ],
        version: 1,
        created_by: humanActor,
        updated_by: humanActor,
        assignees: [
          {
            actor: coordinatorActor,
            assigned_by: humanActor,
            assigned_at: "2026-12-04T10:00:00Z",
          },
        ],
        explicit_access_grants: [],
        origin_room_id: "room-1",
        created_at: "2026-12-04T10:00:00Z",
        updated_at: "2026-12-04T10:01:00Z",
      },
    ];

    const graph = buildLiveTopologyGraph({
      document: seedTeamMd,
      actors: [humanActor, coordinatorActor, verifierActor],
      runStatuses: [],
      backgroundTasks: [],
      workItems,
      roomId: "room-1",
      width: 600,
    });

    const lead = graph.nodes.find((n) => n.actorId === coordinatorActor.id)!;
    expect(lead.tasks).toHaveLength(1);
    expect(lead.tasks[0]?.externalUrl).toBe(
      "https://github.com/oldwinter/linger/pull/289",
    );
    expect(lead.tasks[0]?.externalLinks).toEqual([
      {
        kind: "pr",
        label: "PR #289",
        url: "https://github.com/oldwinter/linger/pull/289",
      },
      {
        kind: "issue",
        label: "Issue #289",
        url: "https://github.com/oldwinter/linger/issues/289",
      },
    ]);
  });

  it("keeps idle, failed, and canceled delegated tasks from falsely marking Agents working", () => {
    const baseTask = (
      id: string,
      actor: TeamHubActorRef,
      state: TeamHubWorkItem["state"],
      execStatus: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
      waitReason?: string,
    ): TeamHubWorkItem => ({
      id,
      tenant_id: "tenant-1",
      number: 300,
      kind: "task",
      title: `Task ${id}`,
      description: "Delegated task",
      referenced_actors: [],
      priority: "medium",
      state,
      ...(waitReason ? { wait_reason: waitReason } : {}),
      task_execution: {
        control_revision: 1,
        control_settled_revision: 1,
        desired_control: "run",
        execution_revision: 2,
        execution_updated_at: "2026-12-04T10:01:00Z",
        generation: 1,
        pending_control: false,
        status: execStatus,
      },
      version: 1,
      created_by: humanActor,
      updated_by: actor,
      assignees: [
        {
          actor,
          assigned_by: humanActor,
          assigned_at: "2026-12-04T10:00:00Z",
        },
      ],
      explicit_access_grants: [],
      origin_room_id: "room-1",
      created_at: "2026-12-04T10:00:00Z",
      updated_at: "2026-12-04T10:01:00Z",
    });

    const staleGraph = buildLiveTopologyGraph({
      document: seedTeamMd,
      actors: [humanActor, coordinatorActor, verifierActor, extraObserverActor],
      runStatuses: [],
      backgroundTasks: [],
      workItems: [
        baseTask("wi-idle-stale", coordinatorActor, "in_progress", "idle"),
        baseTask("wi-canceled", verifierActor, "in_progress", "canceled"),
        baseTask("wi-failed", extraObserverActor, "in_progress", "failed"),
      ],
      roomId: "room-1",
      width: 600,
    });

    const staleById = new Map(
      staleGraph.nodes.map((node) => [node.actorId, node]),
    );
    expect(staleById.get(coordinatorActor.id)?.state).toBe("idle");
    expect(staleById.get(coordinatorActor.id)?.activeTaskCount).toBe(0);
    expect(staleById.get(verifierActor.id)?.state).toBe("idle");
    expect(staleById.get(verifierActor.id)?.activeTaskCount).toBe(0);
    expect(staleById.get(extraObserverActor.id)?.state).toBe("idle");
    expect(staleGraph.summary.workingCount).toBe(0);
    expect(staleGraph.summary.totalActiveTasks).toBe(0);

    const activeGraph = buildLiveTopologyGraph({
      document: seedTeamMd,
      actors: [humanActor, coordinatorActor, verifierActor, extraObserverActor],
      runStatuses: [],
      backgroundTasks: [],
      workItems: [
        baseTask("wi-running", coordinatorActor, "in_progress", "running"),
        baseTask(
          "wi-quota-wait",
          verifierActor,
          "waiting",
          "idle",
          "Antigravity quota resets in 1h",
        ),
        baseTask(
          "wi-approval",
          extraObserverActor,
          "in_progress",
          "waiting_for_approval",
        ),
      ],
      roomId: "room-1",
      width: 600,
    });

    const activeById = new Map(
      activeGraph.nodes.map((node) => [node.actorId, node]),
    );
    expect(activeById.get(coordinatorActor.id)?.state).toBe("working");
    expect(activeById.get(coordinatorActor.id)?.activeTaskCount).toBe(1);
    expect(activeById.get(verifierActor.id)?.state).toBe("waiting");
    expect(activeById.get(verifierActor.id)?.activeTaskCount).toBe(1);
    expect(activeById.get(extraObserverActor.id)?.state).toBe("waiting");
    expect(activeGraph.summary.workingCount).toBe(1);
    expect(activeGraph.summary.waitingCount).toBe(2);
    expect(activeGraph.summary.totalActiveTasks).toBe(3);
  });

  it("ignores malformed needsYou inbox payloads without throwing", () => {
    const graph = buildLiveTopologyGraph({
      document: seedTeamMd,
      actors: [humanActor, coordinatorActor, verifierActor],
      runStatuses: [],
      backgroundTasks: [],
      workItems: [],
      needsYou: {
        counts: null,
        decisions: null,
        herdr_terminals: "invalid",
        waiting_work_items: null,
      } as unknown as Parameters<typeof buildLiveTopologyGraph>[0]["needsYou"],
      roomId: "room-1",
      width: 600,
    });

    expect(graph.nodes.length).toBeGreaterThan(0);
    expect(graph.summary.needsYouCount).toBe(0);
  });
});
