// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import {
  block,
  explain,
  fits,
  gaps,
  instant,
  merged,
  schedule,
  workingHours,
  type Task,
} from "./schedule";
import { readPlan, removePlan, savePlan, storageKey } from "./saved-plan";
import { clearAccountPreferenceKeys } from "@/lib/local-preference-keys";

const day = {
  date: "2030-04-09",
  from: "09:00",
  until: "17:00",
  lunch: true,
  pause: "12:00",
  resume: "13:00",
};
const at = (time: string) => instant(day.date, time);
const lunchMeeting = { start: at("11:30"), end: at("13:30") };
const tasks: Task[] = [
  { id: "draft", minutes: 60, deadline: "11:00", locked: false },
  { id: "review", minutes: 90, deadline: "", locked: false },
  { id: "outline", minutes: 240, deadline: "", locked: false },
];

describe("day planner", () => {
  it("subtracts a meeting across lunch once, honors deadlines and replans around a locked task without changing the source", () => {
    const original = structuredClone(tasks);
    const first = schedule(day, tasks, [lunchMeeting, lunchMeeting], 0);
    expect(first.map((task) => task.start)).toEqual([
      at("09:00"),
      at("10:00"),
      undefined,
    ]);
    const locked = { ...first[0]!, locked: true };
    const extra = { start: at("10:15"), end: at("11:00") };
    const busy = [extra, lunchMeeting];
    const next = schedule(day, [locked, ...first.slice(1)], busy, 0);
    expect(next[0]).toEqual(locked);
    expect(next[1]?.start).toBe(at("13:30"));
    expect(next[2]?.start).toBeUndefined();
    const free = gaps(
      workingHours(day),
      [...busy, block(locked), block(next[1]!)],
      0,
    );
    expect(explain(day, next[2]!, free)).toBe("noRoom");
    expect(tasks).toEqual(original);
    expect(first[1]?.start).toBe(at("10:00"));
    const conflict = schedule(
      day,
      next,
      [{ start: at("08:00"), end: at("09:45") }],
      0,
    );
    expect(conflict[0]).toEqual(locked);
    expect(fits(day, locked, [{ start: at("09:45"), end: at("12:00") }])).toBe(
      false,
    );
  });
  it("uses half-open, minute-safe slots and explains deadlines and fragmented time", () => {
    const slots = gaps(workingHours(day), [lunchMeeting], at("09:00") + 1);
    expect(slots).toEqual([
      { start: at("09:01"), end: at("11:30") },
      { start: at("13:30"), end: at("17:00") },
    ]);
    expect(explain(day, tasks[2]!, slots)).toBe("fragmented");
    expect(explain(day, { ...tasks[0]!, deadline: "09:55" }, slots)).toBe(
      "beforeDeadline",
    );
    expect(fits(day, { ...tasks[0]!, start: at("10:00") }, slots)).toBe(true);
    expect(merged([...slots, ...slots])).toEqual(slots);
    expect(workingHours({ ...day, until: "08:00" })).toEqual([]);
    expect(
      schedule(day, tasks, [], at("17:00")).every(
        (task) => task.start === undefined,
      ),
    ).toBe(true);
  });
  it("makes room for two short tasks before a large flexible one", () => {
    expect(
      schedule(
        { ...day, until: "11:30" },
        [
          { ...tasks[0]!, id: "large", deadline: "", minutes: 140 },
          tasks[0]!,
          tasks[1]!,
        ],
        [],
        0,
      ).map((task) => task.start),
    ).toEqual([undefined, at("09:00"), at("10:00")]);
  });
  it("isolates saved plans and clears them on logout, ignoring damaged records", () => {
    const key = storageKey("a", "s", "p");
    const plan = {
      day,
      tasks: schedule(day, tasks, [], 0),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      uid: crypto.randomUUID(),
    };
    savePlan(key, plan);
    expect(readPlan(key)).toEqual(plan);
    for (const other of [
      storageKey("b", "s", "p"),
      storageKey("a", "s2", "p"),
      storageKey("a", "s", "p2"),
    ])
      expect(readPlan(other)).toBeUndefined();
    removePlan(key);
    expect(window.localStorage.getItem(key)).toBeNull();
    savePlan(key, plan);
    clearAccountPreferenceKeys();
    expect(readPlan(key)).toBeUndefined();
    window.localStorage.setItem(key, "{");
    expect(readPlan(key)).toBeUndefined();
    window.localStorage.removeItem(key);
  });
});
