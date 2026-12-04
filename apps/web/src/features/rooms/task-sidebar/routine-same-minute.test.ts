import { describe, expect, it } from "vitest";

import type { TeamHubScheduledRoutine } from "@/features/teamhub/teamhub-types";

import {
  joinedRoutineInstruction,
  routinesInTheSameMinute,
} from "./routine-same-minute";

function routine(
  id: string,
  instruction: string,
  next: string,
  createdAt: string,
  overrides: Partial<TeamHubScheduledRoutine> = {},
): TeamHubScheduledRoutine {
  return {
    cadence: { kind: "once", run_at: next, timezone: "UTC" },
    created_at: createdAt,
    created_by_actor_id: "agent-1",
    enabled: true,
    id,
    instruction,
    name: id,
    next_run_at: next,
    revision: 1,
    room_id: "room-1",
    updated_at: createdAt,
    ...overrides,
  };
}

const atNine = "2026-10-02T09:00:30Z";
const alsoNine = "2026-10-02T09:00:50Z";

describe("routinesInTheSameMinute", () => {
  it("groups compatible routines in a shared minute and keeps the oldest", () => {
    const older = routine(
      "older",
      "Write the brief",
      atNine,
      "2026-09-01T00:00:00Z",
    );
    const newer = routine(
      "newer",
      "Send the notes",
      alsoNine,
      "2026-09-02T00:00:00Z",
    );
    const later = routine(
      "later",
      "Something else",
      "2026-10-02T11:00:00Z",
      "2026-09-01T00:00:00Z",
    );
    const group = routinesInTheSameMinute([newer, later, older]);
    expect(group?.keep.id).toBe("older");
    expect(group?.drop.map((item) => item.id)).toEqual(["newer"]);
    expect(joinedRoutineInstruction(older, [newer])).toBe(
      "Write the brief\n\nSend the notes",
    );
  });

  it("leaves a minute that belongs to one routine", () => {
    expect(
      routinesInTheSameMinute([
        routine("only", "Write the brief", atNine, "2026-09-01T00:00:00Z"),
      ]),
    ).toBeUndefined();
  });

  it("never groups same-minute routines with different cadences", () => {
    const daily = routine(
      "daily",
      "Daily check",
      atNine,
      "2026-09-01T00:00:00Z",
      {
        cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      },
    );
    const once = routine(
      "once",
      "One-time reminder",
      alsoNine,
      "2026-09-02T00:00:00Z",
      {
        cadence: { kind: "once", timezone: "UTC", run_at: alsoNine },
      },
    );
    const weekly = routine(
      "weekly",
      "Weekly sync",
      alsoNine,
      "2026-09-03T00:00:00Z",
      {
        cadence: {
          kind: "weekly",
          timezone: "UTC",
          hour: 9,
          minute: 0,
          weekdays: ["friday"],
        },
      },
    );
    expect(routinesInTheSameMinute([daily, once, weekly])).toBeUndefined();
  });

  it("never groups same-minute routines targeting different agents or rooms", () => {
    const agentA = routine("a", "Ping A", atNine, "2026-09-01T00:00:00Z", {
      mention_actor_id: "agent-a",
    });
    const agentB = routine("b", "Ping B", alsoNine, "2026-09-02T00:00:00Z", {
      mention_actor_id: "agent-b",
    });
    const messageOnly = routine("m", "Note", alsoNine, "2026-09-03T00:00:00Z");
    const otherRoom = routine(
      "r",
      "Other room",
      alsoNine,
      "2026-09-04T00:00:00Z",
      {
        mention_actor_id: "agent-a",
        room_id: "room-2",
      },
    );
    expect(
      routinesInTheSameMinute([agentA, agentB, messageOnly, otherRoom]),
    ).toBeUndefined();
  });

  it("skips non-editable routines even when they fire in the same minute", () => {
    const first = routine("m1", "Check 1", atNine, "2026-09-01T00:00:00Z", {
      cadence: {
        kind: "every_n_minutes",
        timezone: "UTC",
        interval_minutes: 10,
      },
    });
    const second = routine("m2", "Check 2", alsoNine, "2026-09-02T00:00:00Z", {
      cadence: {
        kind: "every_n_minutes",
        timezone: "UTC",
        interval_minutes: 10,
      },
    });
    expect(routinesInTheSameMinute([first, second])).toBeUndefined();
  });

  it("does not repeat an instruction the kept routine already has", () => {
    const older = routine(
      "older",
      "Write the brief",
      atNine,
      "2026-09-01T00:00:00Z",
    );
    const copy = routine(
      "copy",
      "Write the brief",
      alsoNine,
      "2026-09-02T00:00:00Z",
    );
    expect(joinedRoutineInstruction(older, [copy])).toBe("Write the brief");
  });
});
