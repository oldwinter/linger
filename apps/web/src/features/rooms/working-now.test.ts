import { describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import {
  buildRoomDisplayNameMap,
  formatTaskElapsed,
  nextRecentlyCompletedTasks,
  RECENTLY_COMPLETED_TTL_MS,
  trackRunsYouStarted,
  workingNowRooms,
  workingPhaseLabel,
} from "./working-now";
import type { TenantRunningTask } from "./use-room-activity";

function room(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-07-24T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 1,
    name: id,
    read_through_room_seq: 1,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-07-24T10:00:00Z",
    ...overrides,
  };
}

describe("working now", () => {
  it("keeps running rooms and follows the latest author's kind", () => {
    const rooms = workingNowRooms(
      [
        room("room-idle"),
        room("room-codex", {
          direct_peer: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
            tenant_id: "tenant-a",
          },
          kind: "direct",
          latest_message: {
            author: {
              display_name: "Jenny",
              id: "actor-jenny",
              kind: "human",
              tenant_id: "tenant-a",
            },
            created_at: "2026-07-24T10:00:00Z",
            id: "message-1",
            raw_message: "**Ship** the brief",
            room_seq: 2,
          },
          name: "Codex",
        }),
        room("room-thread", { kind: "thread", name: "A thread" }),
        room("room-me", {
          latest_message: {
            author: {
              display_name: "Another Me",
              id: "actor-me",
              kind: "agent",
              tenant_id: "tenant-a",
            },
            created_at: "2026-07-24T10:05:00Z",
            id: "message-2",
            raw_message: "On it.",
            room_seq: 3,
          },
          name: "Another Me",
        }),
      ],
      ["room-codex", "room-thread", "room-me"],
    );
    expect(rooms).toEqual([
      {
        id: "room-codex",
        name: "Codex",
        phase: "on-your-message",
        preview: "Ship the brief",
      },
      {
        id: "room-me",
        name: "Another Me",
        phase: "replying",
        preview: "On it.",
      },
    ]);
    expect(workingPhaseLabel("on-your-message")).toBe("On your message");
    expect(workingPhaseLabel("replying")).toBe("Replying");
  });

  it("omits the currently open Room when activeRoomId is given", () => {
    const rooms = workingNowRooms(
      [room("room-open"), room("room-elsewhere")],
      ["room-open", "room-elsewhere"],
      "room-open",
    );
    expect(rooms.map((item) => item.id)).toEqual(["room-elsewhere"]);
  });
});

describe("trackRunsYouStarted", () => {
  const yours = {
    author: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human" as const,
      tenant_id: "tenant-a",
    },
    created_at: "2026-07-24T10:00:00Z",
    id: "message-1",
    raw_message: "Ship the brief",
    room_seq: 2,
  };
  const reply = {
    author: {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: "tenant-a",
    },
    created_at: "2026-07-24T10:05:00Z",
    id: "message-2",
    raw_message: "The brief is shipped.",
    room_seq: 3,
  };

  it("keeps the reply when a run you started finishes in another room", () => {
    const running = trackRunsYouStarted({
      activeRoomId: "room-here",
      actorId: "actor-jenny",
      failedRoomIds: [],
      finished: [],
      rooms: [
        room("room-codex", {
          latest_message: yours,
          name: "Codex",
        }),
      ],
      runningRoomIds: ["room-codex"],
      started: [],
    });
    expect(running.started).toEqual([
      { messageId: "message-1", roomId: "room-codex" },
    ]);
    const done = trackRunsYouStarted({
      activeRoomId: "room-here",
      actorId: "actor-jenny",
      failedRoomIds: [],
      finished: running.finished,
      rooms: [
        room("room-codex", {
          latest_message: reply,
          name: "Codex",
        }),
      ],
      runningRoomIds: [],
      started: running.started,
    });
    expect(done.started).toEqual([]);
    expect(done.finished).toEqual([
      {
        messageId: "message-2",
        name: "Codex",
        reply: "The brief is shipped.",
        roomId: "room-codex",
      },
    ]);
    expect(
      trackRunsYouStarted({
        activeRoomId: "room-codex",
        actorId: "actor-jenny",
        failedRoomIds: [],
        finished: done.finished,
        rooms: [room("room-codex", { latest_message: reply, name: "Codex" })],
        runningRoomIds: [],
        started: [],
      }).finished,
    ).toEqual([]);
  });

  it("leaves the reply out when you are in that room, it failed, or it is Another Me", () => {
    const started = [{ messageId: "message-1", roomId: "room-codex" }];
    const rooms = [
      room("room-codex", { latest_message: reply, name: "Codex" }),
    ];
    expect(
      trackRunsYouStarted({
        activeRoomId: "room-codex",
        actorId: "actor-jenny",
        failedRoomIds: [],
        finished: [],
        rooms,
        runningRoomIds: [],
        started,
      }).finished,
    ).toEqual([]);
    expect(
      trackRunsYouStarted({
        activeRoomId: "room-here",
        actorId: "actor-jenny",
        failedRoomIds: ["room-codex"],
        finished: [],
        rooms,
        runningRoomIds: [],
        started,
      }).finished,
    ).toEqual([]);
    expect(
      trackRunsYouStarted({
        activeRoomId: "room-here",
        actorId: "actor-jenny",
        anotherMeRoomId: "room-codex",
        failedRoomIds: [],
        finished: [],
        rooms,
        runningRoomIds: [],
        started,
      }).finished,
    ).toEqual([]);
  });
});

describe("recently completed tasks & task elapsed formatting", () => {
  const sampleTask: TenantRunningTask = {
    assignee_agent_id: "actor-codex",
    assignee_name: "Codex",
    origin_room_id: "room-origin",
    started_at: "2026-07-24T10:00:00Z",
    status: "running",
    task_id: "task-1",
    title: "Generate sidebar audit",
    work_item_id: "task-1",
  };

  it("tracks completed tasks for 60 seconds, skips dismissed tasks, and drops expired or restarted ones", () => {
    const startMs = Date.parse("2026-07-24T10:05:00Z");
    const completed = nextRecentlyCompletedTasks({
      currentTasks: [],
      dismissedIds: new Set(),
      now: startMs,
      previousCompleted: [],
      previousTasks: [sampleTask],
    });
    expect(completed).toEqual([
      {
        assigneeName: "Codex",
        completedAt: startMs,
        originRoomId: "room-origin",
        taskId: "task-1",
        title: "Generate sidebar audit",
        workItemId: "task-1",
      },
    ]);

    expect(
      nextRecentlyCompletedTasks({
        currentTasks: [],
        dismissedIds: new Set(),
        now: startMs + RECENTLY_COMPLETED_TTL_MS - 1_000,
        previousCompleted: completed,
        previousTasks: [],
      }),
    ).toHaveLength(1);

    expect(
      nextRecentlyCompletedTasks({
        currentTasks: [],
        dismissedIds: new Set(),
        now: startMs + RECENTLY_COMPLETED_TTL_MS,
        previousCompleted: completed,
        previousTasks: [],
      }),
    ).toEqual([]);

    expect(
      nextRecentlyCompletedTasks({
        currentTasks: [],
        dismissedIds: new Set(["task-1"]),
        now: startMs + 5_000,
        previousCompleted: completed,
        previousTasks: [],
      }),
    ).toEqual([]);

    expect(
      nextRecentlyCompletedTasks({
        currentTasks: [sampleTask],
        dismissedIds: new Set(),
        now: startMs + 5_000,
        previousCompleted: completed,
        previousTasks: [],
      }),
    ).toEqual([]);
  });

  it("formats sub-minute and multi-minute elapsed durations and resolves room display names", () => {
    const base = Date.parse("2026-07-24T10:00:00Z");
    expect(formatTaskElapsed("2026-07-24T10:00:00Z", base + 20_000)).toBe(
      "<1m",
    );
    expect(formatTaskElapsed("2026-07-24T10:00:00Z", base + 4 * 60_000)).toBe(
      "4m",
    );
    expect(formatTaskElapsed("2026-07-24T10:00:00Z", base + 65 * 60_000)).toBe(
      "1h 5m",
    );
    expect(formatTaskElapsed("not-a-date", base)).toBe("");

    const names = buildRoomDisplayNameMap([
      room("room-group", { name: "Release Desk" }),
      room("room-dm", {
        direct_peer: {
          display_name: "Codex",
          id: "actor-codex",
          kind: "agent",
          tenant_id: "tenant-a",
        },
        kind: "direct",
        name: "dm",
      }),
    ]);
    expect(names.get("room-group")).toBe("Release Desk");
    expect(names.get("room-dm")).toBe("Codex");
  });
});
