// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { clearLocalAuthenticatedStorage } from "../../auth/local-authenticated-state";
import { AGENT_AVATAR_KEYS } from "../../rooms/members/agent-avatar";
import { adapt } from "../tower-data-adapter";
import { homeId, plan, type Input, type Signal } from "../plan";
import { readStowed, saveStowed } from "../preferences";
import { deskIdentity, findDesk, pendingFor } from "./return";

const offices: Input = {
  people: [
    { id: "a", name: "Nova", outfit: "mint-robot" },
    { id: "b", name: "Nova", outfit: "codex" },
  ],
  rooms: ["design", "launch"].map((id) => ({
    id,
    title: id,
    members: ["a", "b"],
    state: "idle",
  })),
  home: "Studio",
  signals: [],
};
const task: Signal = {
  actor: "a",
  state: "working",
  room: "launch",
  task: "one",
};
const build = (...signals: Signal[]) => plan({ ...offices, signals }, "tower");
const single = build(task).slots.find(
  (s) => s.id === "a" && s.room === "launch",
)!;

describe("Returning to a live desk", () => {
  it("follows the original task through renumbering and both seat key changes", () => {
    const origin = deskIdentity(single);
    const two = build(
      task,
      { ...task, task: "two" },
      {
        ...task,
        room: "design",
        state: "needs_you",
        decision: "d",
        task: "other",
      },
    );
    const latest = findDesk(two, origin)!;
    expect(latest.key).not.toBe(single.key);
    expect(latest.label).not.toBe(single.label);
    expect(latest).toMatchObject({ room: "launch", id: "a", task: "one" });
    expect(findDesk(build(task), deskIdentity(latest))?.key).toBe(single.key);
  });

  it("never substitutes a namesake, another job or another room", () => {
    const origin = deskIdentity(single);
    expect(findDesk(build({ ...task, task: "new" }), origin)).toBeUndefined();
    expect(findDesk(build({ ...task, actor: "b" }), origin)).toBeUndefined();
    expect(
      findDesk(build({ ...task, room: "design" }), origin),
    ).toBeUndefined();
    expect(
      findDesk(build(task, { ...task, task: "new" }), {
        ...origin,
        task: undefined,
      }),
    ).toBeUndefined();
    expect(
      findDesk(
        plan({ ...offices, rooms: [], signals: [task] }, "auto"),
        origin,
      ),
    ).toBeUndefined();
  });

  it("does not join an approval to a different task sharing the work item", () => {
    const a = { ...task, work: "same" };
    const seats = build(
      a,
      { ...a, task: "two" },
      {
        ...a,
        task: "two",
        decision: "d",
        state: "needs_you",
      },
    ).slots.filter((s) => s.decision);
    expect(seats).toMatchObject([{ task: "two", decision: "d" }]);
  });

  it("prefers explicit task links over duplicate snapshot and waiting item copies", () => {
    const a = { ...task, work: "same" };
    const b = { ...a, task: "two" };
    const card: Signal = { ...b, state: "needs_you", decision: "d" };
    const copy = { ...card, task: undefined };
    const signals: Signal[] = [
      { ...a, state: "needs_you" },
      b,
      card,
      copy,
      { ...copy, active: true },
    ];
    for (const order of [signals, [...signals].reverse()]) {
      const seats = build(...order).slots.filter((s) => s.decision);
      expect(seats).toMatchObject([{ task: "two", decision: "d" }]);
    }
  });

  it("keeps a work-only decision separate if two tasks share its work item", () => {
    const a = { ...task, work: "same" };
    const card: Signal = {
      ...a,
      task: undefined,
      decision: "d",
      state: "needs_you",
    };
    const ambiguous = build(a, { ...a, task: "two" }, card);
    expect(
      ambiguous.slots.find((s) => s.decision === "d")?.task,
    ).toBeUndefined();
    expect(ambiguous.slots.filter((s) => s.task && s.decision)).toHaveLength(0);
    expect(build(a, card).slots.find((s) => s.decision === "d")?.task).toBe(
      "one",
    );
  });

  it("keeps a gallery desk bound to its target and rejects ambiguous decisions", () => {
    const agent = { ...single, room: homeId, target: "offsite", decision: "d" };
    const card = {
      decision_id: "d",
      room_id: "offsite",
      card: { status: "pending", requester: { id: "a" } },
    };
    const match = (...entries: unknown[]) =>
      pendingFor(agent, entries as Parameters<typeof pendingFor>[1]);
    expect(match(card)).toBe(card);
    expect(match({ ...card, alter_ego_task_id: "two" })).toBeUndefined();
    expect(match({ ...card, room_id: "other" })).toBeUndefined();
    expect(
      match({ ...card, card: { ...card.card, requester: { id: "b" } } }),
    ).toBeUndefined();
    expect(match(card, card)).toBeUndefined();
    expect(match({ ...card, card: { status: "resolved" } })).toBeUndefined();
    expect(
      findDesk(
        build({ ...task, room: "elsewhere", decision: "d" }),
        deskIdentity(agent),
      ),
    ).toBeUndefined();
  });
});

describe("Actor appearance", () => {
  function person(avatar_key?: string, snapshotKey?: string) {
    return adapt({
      ...offices,
      agents: [{ actor: { id: "a", display_name: "Nova" }, avatar_key }],
      snapshot: {
        agents: [
          {
            actor_id: "a",
            avatar_key: snapshotKey,
            room_id: "launch",
            state: "working",
          },
        ],
      },
      activity: {
        runningTasks: [],
        failedRooms: [],
        runningRoomIds: [],
        failedRoomIds: [],
      },
      inbox: { decisions: [], waiting_work_items: [] },
      clothes: {},
      simple: true,
    } as unknown as Parameters<typeof adapt>[0]).people[0]!;
  }
  it("maps every built-in by exact figure ID regardless of tint", () => {
    expect(AGENT_AVATAR_KEYS).toHaveLength(81);
    for (const key of AGENT_AVATAR_KEYS) {
      const figure = key.split(":")[1];
      expect(person("figure:" + figure + ":01abEF").figure).toBe(figure);
    }
  });
  it("fills missing roster keys from the snapshot without turning uploaded pictures into sculptures", () => {
    const avatarKey = "figure:beat_12:ABCDEF";
    expect(person(undefined, avatarKey)).toMatchObject({
      avatarKey,
      figure: "beat_12",
    });
    expect(person("invalid", avatarKey).figure).toBe("beat_12");
    const photo = person("image:012345", avatarKey);
    expect(photo.avatarKey).toBe("image:012345");
    expect(photo.figure).toBeUndefined();
  });
  it("persists stowing by actor, isolated from other tenants and outfits", () => {
    try {
      saveStowed("north", new Set(["a", "__proto__"]));
      expect(readStowed("north")).toEqual(new Set(["a", "__proto__"]));
      expect(readStowed("south").size).toBe(0);
      expect(localStorage.getItem("lingerx:tower:outfits:north")).toBeNull();
    } finally {
      saveStowed("north", new Set());
    }
  });
  it("clears stowed figures for every tenant on sign-out", () => {
    saveStowed("north", new Set(["a"]));
    saveStowed("south", new Set(["b"]));
    clearLocalAuthenticatedStorage();
    expect(readStowed("north").size).toBe(0);
    expect(readStowed("south").size).toBe(0);
  });
});
