import { describe, expect, it } from "vitest";

import type {
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { loadTranslation } from "@/i18n/language";

import {
  buildRoutineRoomLabels,
  compareUpcomingRoutines,
  computeRoutineStats,
  filterRoutines,
  groupRoutinesByRoom,
  isEventWaitRoutine,
  isListenerRoutine,
  isRoutineDone,
  resolveRoutineRoomContext,
  roomLabelFor,
  routineDisplayName,
  selectableCreationRooms,
} from "./routines-model";

const NOW_MS = Date.parse("2026-12-13T10:00:00Z");

function makeRoom(
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    id: "room-1",
    tenant_id: "tenant-1",
    name: "Engineering",
    description: "",
    kind: "room",
    created_by: {
      id: "actor-human",
      tenant_id: "tenant-1",
      kind: "human",
      display_name: "Alice",
    },
    latest_room_seq: 1,
    read_through_room_seq: 1,
    unread_mention_count: 0,
    unread_message_count: 0,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function makeRoutine(overrides: Partial<TeamHubRoutine> = {}): TeamHubRoutine {
  return {
    id: "routine-1",
    room_id: "room-1",
    created_by_actor_id: "actor-human",
    name: "Daily Standup",
    instruction: "Post a concise status update",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: true,
    next_run_at: "2026-12-13T12:00:00Z",
    revision: 1,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    ...overrides,
  };
}

describe("routines-model", () => {
  it("localizes only built-in target names and keeps raw two-argument labels", async () => {
    const { t } = await loadTranslation("zh-CN");
    const peer = { ...makeRoom().created_by, display_name: "New Agent" };
    const direct = makeRoom({
      kind: "direct",
      direct_peer: { ...peer, kind: "agent" },
    });
    const wechat = makeRoom({ channel: "wechat", name: "WeChat" });
    expect(roomLabelFor(direct, direct.id)).toBe("New Agent");
    expect(roomLabelFor(wechat, wechat.id)).toBe("WeChat");
    expect(roomLabelFor(direct, direct.id, t)).toBe("\u65b0 Agent");
    expect(roomLabelFor(wechat, wechat.id, t)).toBe("\u5fae\u4fe1");
    expect(roomLabelFor({ ...direct, direct_peer: peer }, direct.id, t)).toBe(
      "New Agent",
    );
    const renamed = { ...peer, kind: "agent" as const, display_name: "Pilot" };
    expect(
      roomLabelFor({ ...direct, direct_peer: renamed }, direct.id, t),
    ).toBe("Pilot");
    expect(roomLabelFor({ ...wechat, name: "Team inbox" }, wechat.id, t)).toBe(
      "Team inbox",
    );
    expect(roomLabelFor(makeRoom({ name: "WeChat" }), "id", t)).toBe("WeChat");
    expect(
      roomLabelFor(
        makeRoom({ channel: "feishu", name: "Feishu / Lark" }),
        "id",
        t,
      ),
    ).toBe("\u98de\u4e66");
    expect(roomLabelFor(makeRoom({ name: "" }), "id", t)).toBe("id");
  });

  it("computes accurate stats across active, paused, event_wait, listener, and done buckets", () => {
    const routines: TeamHubRoutine[] = [
      makeRoutine({ id: "r-active", enabled: true }),
      makeRoutine({ id: "r-paused", enabled: false, next_run_at: undefined }),
      makeRoutine({
        id: "r-wait",
        enabled: true,
        cadence: {
          kind: "once_wait",
          timezone: "UTC",
          wait_event_source: "github",
          wait_event_key: "oldwinter/linger#42",
          run_at: "2026-12-14T10:00:00Z",
        },
        next_run_at: "2026-12-14T10:00:00Z",
      }),
      makeRoutine({
        id: "r-listener",
        cadence: undefined,
        listener: { app: "gmail" },
        enabled: true,
        next_run_at: undefined,
      }),
      makeRoutine({
        id: "r-done",
        enabled: false,
        cadence: {
          kind: "once",
          timezone: "UTC",
          run_at: "2026-12-12T08:00:00Z",
        },
        next_run_at: undefined,
      }),
    ];

    expect(isRoutineDone(routines[4]!, NOW_MS)).toBe(true);
    expect(isRoutineDone(routines[1]!, NOW_MS)).toBe(false);
    expect(computeRoutineStats(routines, NOW_MS)).toEqual({
      total: 5,
      active: 3,
      paused: 1,
      eventWait: 1,
      listeners: 1,
      watching: 2,
      done: 1,
    });
  });

  it("counts only enabled event waits and listeners in watching stat (#1366)", () => {
    const completedWait = makeRoutine({
      id: "r-done-wait",
      enabled: false,
      last_fire_status: "event_triggered",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        run_at: "2026-12-20T08:00:00Z",
        wait_event_source: "quota_reset",
        wait_event_key: "workitem_1",
      },
      next_run_at: undefined,
    });
    const pausedListener = makeRoutine({
      id: "r-paused-listener",
      enabled: false,
      cadence: undefined,
      listener: { app: "slack" },
      next_run_at: undefined,
    });
    const activeListener = makeRoutine({
      id: "r-active-listener",
      enabled: true,
      cadence: undefined,
      listener: { app: "gmail" },
      next_run_at: undefined,
    });

    expect(
      computeRoutineStats(
        [completedWait, pausedListener, activeListener],
        NOW_MS,
      ),
    ).toEqual({
      total: 3,
      active: 1,
      paused: 1,
      eventWait: 1,
      listeners: 2,
      watching: 1,
      done: 1,
    });
  });

  it("filters by status, room, and search query across name, instruction, cron, PR watch, model, and room name", () => {
    const roomsById = new Map<string, TeamHubRoomListItem>([
      [
        "room-bot",
        makeRoom({
          id: "room-bot",
          kind: "direct",
          name: "DM",
          direct_peer: {
            id: "actor-bot",
            tenant_id: "tenant-1",
            kind: "agent",
            display_name: "Code Reviewer",
          },
        }),
      ],
      ["room-ops", makeRoom({ id: "room-ops", name: "Release Ops" })],
    ]);
    const agentsByActorId = new Map<string, TeamHubTenantAgent>();

    const rCron = makeRoutine({
      id: "r-cron",
      room_id: "room-ops",
      name: "Nightly Audit",
      instruction: "Verify backup checksums",
      cadence: {
        kind: "cron",
        timezone: "UTC",
        cron_expression: "30 2 * * *",
      },
      model_override: "claude-sonnet",
      precheck_command: "test -f /tmp/ready",
    });
    const rWatch = makeRoutine({
      id: "r-watch",
      room_id: "room-bot",
      name: "Watch PR #900",
      instruction: "Fix CI if red",
      cadence: {
        kind: "once_wait",
        timezone: "UTC",
        wait_event_source: "github",
        wait_event_key: "oldwinter/linger#900",
        run_at: "2026-12-14T10:00:00Z",
      },
      watch_pr: {
        pr_subject: "oldwinter/linger#900",
        attempt: 1,
        max_attempts: 2,
        awaiting_push: false,
      },
    });
    const all = [rCron, rWatch];

    expect(
      filterRoutines({
        agentsByActorId,
        nowMs: NOW_MS,
        roomFilter: "all",
        roomsById,
        routines: all,
        searchQuery: "code reviewer",
        statusFilter: "all",
      }).map((r) => r.id),
    ).toEqual(["r-watch"]);

    expect(
      filterRoutines({
        agentsByActorId,
        nowMs: NOW_MS,
        roomFilter: "all",
        roomsById,
        routines: all,
        searchQuery: "claude-sonnet",
        statusFilter: "all",
      }).map((r) => r.id),
    ).toEqual(["r-cron"]);

    expect(
      filterRoutines({
        agentsByActorId,
        nowMs: NOW_MS,
        roomFilter: "room-ops",
        roomsById,
        routines: all,
        searchQuery: "",
        statusFilter: "active",
      }).map((r) => r.id),
    ).toEqual(["r-cron"]);

    expect(
      filterRoutines({
        agentsByActorId,
        nowMs: NOW_MS,
        roomFilter: "all",
        roomsById,
        routines: all,
        searchQuery: "",
        statusFilter: "event_wait",
      }).map((r) => r.id),
    ).toEqual(["r-watch"]);
  });

  it("orders chronological list soonest-first and places archived rooms last in grouped view", () => {
    const roomsById = new Map<string, TeamHubRoomListItem>([
      ["room-soon", makeRoom({ id: "room-soon", name: "Beta" })],
      ["room-later", makeRoom({ id: "room-later", name: "Alpha" })],
      [
        "room-arch",
        makeRoom({
          id: "room-arch",
          name: "AAA Archived",
          archived_at: "2026-12-11T00:00:00Z",
        }),
      ],
    ]);

    const rLater = makeRoutine({
      id: "r-later",
      room_id: "room-later",
      next_run_at: "2026-12-13T16:00:00Z",
    });
    const rSoon = makeRoutine({
      id: "r-soon",
      room_id: "room-soon",
      next_run_at: "2026-12-13T10:30:00Z",
    });
    const rPaused = makeRoutine({
      id: "r-paused",
      room_id: "room-soon",
      enabled: false,
      next_run_at: undefined,
    });
    const rArch = makeRoutine({
      id: "r-arch",
      room_id: "room-arch",
      next_run_at: "2026-12-13T10:05:00Z",
    });

    const sorted = [rArch, rPaused, rLater, rSoon].sort((a, b) =>
      compareUpcomingRoutines(a, b, NOW_MS, roomsById),
    );
    expect(sorted.map((r) => r.id)).toEqual([
      "r-soon",
      "r-later",
      "r-paused",
      "r-arch",
    ]);

    const groups = groupRoutinesByRoom(
      [rArch, rPaused, rLater, rSoon],
      roomsById,
      NOW_MS,
    );
    expect(groups.map((g) => g.roomId)).toEqual([
      "room-soon",
      "room-later",
      "room-arch",
    ]);
    expect(groups[2]!.isArchived).toBe(true);
  });

  it("resolves direct peer name and filters creation rooms to active non-thread participating rooms", () => {
    const directActive = makeRoom({
      id: "dm-1",
      kind: "direct",
      name: "Direct",
      direct_peer: {
        id: "actor-agent",
        tenant_id: "tenant-1",
        kind: "agent",
        display_name: "Another Me",
      },
      direct_peer_active: true,
    });
    const groupActive = makeRoom({ id: "grp-1", name: "Ops" });
    const archived = makeRoom({
      id: "arch-1",
      name: "Old",
      archived_at: "2026-12-01T00:00:00Z",
    });
    const thread = makeRoom({ id: "thr-1", kind: "thread", name: "Thread" });
    const leftRoom = makeRoom({
      id: "left-1",
      name: "Left",
      participation: "left",
    });
    const inactiveDirect = makeRoom({
      id: "dm-dead",
      kind: "direct",
      name: "Old Bot",
      direct_peer_active: false,
    });

    expect(
      selectableCreationRooms([
        groupActive,
        archived,
        thread,
        leftRoom,
        inactiveDirect,
        directActive,
      ]).map((r) => r.id),
    ).toEqual(["dm-1", "grp-1"]);

    const ctx = resolveRoutineRoomContext(
      makeRoutine({ room_id: "dm-1", mention_actor_id: "actor-agent" }),
      new Map([[directActive.id, directActive]]),
      new Map(),
    );
    expect(ctx.roomName).toBe("Another Me");
    expect(ctx.wakeTargetName).toBe("Another Me");
    expect(ctx.isDirect).toBe(true);
  });

  it("handles Go JSON null fields across cadence, name, instruction, room.name, and agent.actor without throwing", () => {
    const nullRoom = makeRoom({
      id: "room-null-name",
      name: null as unknown as string,
      direct_peer: undefined,
      member_preview: null as unknown as TeamHubRoomListItem["member_preview"],
    });
    const nullCadenceRoutine = makeRoutine({
      id: "rt-null-cadence",
      room_id: "room-null-name",
      cadence: null as unknown as TeamHubRoutine["cadence"],
      listener: undefined,
      name: null as unknown as string,
      instruction: null as unknown as string,
      mention_actor_id: "actor-null",
    });
    const nullListenerRoutine = makeRoutine({
      id: "rt-null-listener",
      room_id: "room-null-name",
      cadence: null as unknown as TeamHubRoutine["cadence"],
      listener: { app: "gmail" },
      name: null as unknown as string,
      instruction: "Watch Gmail inbox",
    });

    const roomsById = new Map<string, TeamHubRoomListItem>([
      [nullRoom.id, nullRoom],
    ]);
    const agentsByActorId = new Map<string, TeamHubTenantAgent>([
      [
        "actor-null",
        {
          actor: null as unknown as TeamHubTenantAgent["actor"],
          agent_management_id: "mgmt-null",
          status: "active",
        } as unknown as TeamHubTenantAgent,
      ],
    ]);

    expect(roomLabelFor(nullRoom, nullRoom.id)).toBe("room-null-name");
    expect(selectableCreationRooms([nullRoom]).map((r) => r.id)).toEqual([
      "room-null-name",
    ]);
    expect(isEventWaitRoutine(nullCadenceRoutine)).toBe(false);
    expect(isListenerRoutine(nullCadenceRoutine)).toBe(false);
    expect(isListenerRoutine(nullListenerRoutine)).toBe(true);
    expect(isRoutineDone(nullCadenceRoutine, NOW_MS)).toBe(false);
    expect(routineDisplayName(nullCadenceRoutine, "Untitled automation")).toBe(
      "Untitled automation",
    );
    expect(routineDisplayName(nullListenerRoutine, "Untitled automation")).toBe(
      "Watch Gmail inbox",
    );

    expect(
      computeRoutineStats([nullCadenceRoutine, nullListenerRoutine], NOW_MS),
    ).toEqual({
      total: 2,
      active: 2,
      paused: 0,
      eventWait: 0,
      listeners: 1,
      watching: 1,
      done: 0,
    });

    const ctx = resolveRoutineRoomContext(
      nullCadenceRoutine,
      roomsById,
      agentsByActorId,
    );
    expect(ctx.roomName).toBe("room-null-name");
    expect(ctx.wakeTargetName).toBeUndefined();

    expect(
      filterRoutines({
        agentsByActorId,
        nowMs: NOW_MS,
        roomFilter: "all",
        roomsById,
        routines: [nullCadenceRoutine, nullListenerRoutine],
        searchQuery: "gmail",
        statusFilter: "all",
      }).map((r) => r.id),
    ).toEqual(["rt-null-listener"]);

    const groups = groupRoutinesByRoom(
      [nullCadenceRoutine, nullListenerRoutine],
      roomsById,
      NOW_MS,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.roomName).toBe("room-null-name");
  });

  it("disambiguates colliding room labels deterministically without suffixing unique rooms", async () => {
    const { t: zhT } = await loadTranslation("zh-CN");
    const peer = { ...makeRoom().created_by, kind: "agent" as const };
    const roomsById = new Map<string, TeamHubRoomListItem>([
      [
        "room-agent-a",
        makeRoom({
          id: "room-agent-a",
          kind: "direct",
          direct_peer: { ...peer, id: "a1", display_name: "New Agent" },
        }),
      ],
      [
        "room-agent-b",
        makeRoom({
          id: "room-agent-b",
          kind: "direct",
          direct_peer: { ...peer, id: "a2", display_name: "New Agent" },
        }),
      ],
      [
        "room-agent-literal",
        makeRoom({
          id: "room-agent-literal",
          name: "\u65b0 Agent #1",
        }),
      ],
      [
        "room-wechat-ch",
        makeRoom({
          id: "room-wechat-ch",
          channel: "wechat",
          name: "WeChat",
        }),
      ],
      [
        "room-wechat-plain-1",
        makeRoom({
          id: "room-wechat-plain-1",
          name: "\u5fae\u4fe1",
        }),
      ],
      [
        "room-wechat-plain-2",
        makeRoom({
          id: "room-wechat-plain-2",
          name: "\u5fae\u4fe1",
        }),
      ],
      [
        "room-unique",
        makeRoom({
          id: "room-unique",
          name: "Release Ops",
        }),
      ],
    ]);

    const routines = [...roomsById.keys()].map((roomId, index) =>
      makeRoutine({ id: `rt-${index}`, room_id: roomId }),
    );

    const zhLabels = buildRoutineRoomLabels(routines, roomsById, zhT);
    expect(zhLabels.get("room-unique")).toBe("Release Ops");
    expect(zhLabels.get("room-wechat-ch")).toBe(
      "\u5fae\u4fe1\uff08\u6e20\u9053\uff09",
    );
    expect(zhLabels.get("room-wechat-plain-1")).toBe(
      "\u5fae\u4fe1\uff08\u5bf9\u8bdd\uff09 #1",
    );
    expect(zhLabels.get("room-wechat-plain-2")).toBe(
      "\u5fae\u4fe1\uff08\u5bf9\u8bdd\uff09 #2",
    );
    // Skips "#1" because room-agent-literal already claims "\u65b0 Agent #1".
    expect(zhLabels.get("room-agent-literal")).toBe("\u65b0 Agent #1");
    expect(zhLabels.get("room-agent-a")).toBe("\u65b0 Agent #2");
    expect(zhLabels.get("room-agent-b")).toBe("\u65b0 Agent #3");
    expect(new Set(zhLabels.values()).size).toBe(roomsById.size);
  });

  it("matches raw, localized, and disambiguated room and wake-target names in filterRoutines", async () => {
    const { t: zhT } = await loadTranslation("zh-CN");
    const peer = {
      ...makeRoom().created_by,
      id: "actor-new",
      kind: "agent" as const,
      display_name: "New Agent",
    };
    const roomsById = new Map<string, TeamHubRoomListItem>([
      [
        "room-agent",
        makeRoom({
          id: "room-agent",
          kind: "direct",
          name: "Direct",
          direct_peer: peer,
        }),
      ],
      [
        "room-wechat",
        makeRoom({
          id: "room-wechat",
          channel: "wechat",
          name: "WeChat",
        }),
      ],
      [
        "room-wechat-plain",
        makeRoom({
          id: "room-wechat-plain",
          name: "\u5fae\u4fe1",
        }),
      ],
    ]);
    const routines = [
      makeRoutine({
        id: "r-agent",
        room_id: "room-agent",
        mention_actor_id: "actor-new",
        name: "Briefing",
      }),
      makeRoutine({
        id: "r-wechat-ch",
        room_id: "room-wechat",
        name: "Channel Sync",
      }),
      makeRoutine({
        id: "r-wechat-room",
        room_id: "room-wechat-plain",
        name: "Team Sync",
      }),
    ];
    const roomDisplayNamesById = buildRoutineRoomLabels(
      routines,
      roomsById,
      zhT,
    );

    const search = (query: string) =>
      filterRoutines({
        agentsByActorId: new Map(),
        nowMs: NOW_MS,
        roomDisplayNamesById,
        roomFilter: "all",
        roomsById,
        routines,
        searchQuery: query,
        statusFilter: "all",
        t: zhT,
      }).map((item) => item.id);

    expect(search("\u65b0 agent")).toEqual(["r-agent"]);
    expect(search("New Agent")).toEqual(["r-agent"]);
    expect(search("\u5fae\u4fe1")).toEqual(["r-wechat-ch", "r-wechat-room"]);
    expect(search("WeChat")).toEqual(["r-wechat-ch"]);
    expect(search("\u5fae\u4fe1\uff08\u6e20\u9053\uff09")).toEqual([
      "r-wechat-ch",
    ]);
  });
});
