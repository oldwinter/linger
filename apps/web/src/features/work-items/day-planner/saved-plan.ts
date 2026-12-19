import { ACCOUNT_PREFERENCE_KEY_PREFIXES } from "@/lib/local-preference-keys";
import {
  block,
  fits,
  validTask,
  workingHours,
  type Task,
  type WorkDay,
} from "./schedule";

export interface SavedPlan {
  day: WorkDay;
  tasks: Task[];
  zone: string;
  uid: string;
}

export function storageKey(account: string, tenant: string, actor: string) {
  return (
    ACCOUNT_PREFERENCE_KEY_PREFIXES.dayPlanner +
    [account, tenant, actor].map(encodeURIComponent).join(":")
  );
}

export function savePlan(key: string, plan: SavedPlan) {
  window.localStorage.setItem(key, JSON.stringify(plan));
}

export function removePlan(key: string) {
  window.localStorage.removeItem(key);
}

// Only task references and scheduling choices survive confirmation. Titles
// always come from the current authorized list. Calendar files stay in memory.
export function readPlan(key: string): SavedPlan | undefined {
  try {
    const value = window.localStorage.getItem(key);
    if (!value) return;
    const plan: SavedPlan = JSON.parse(value);
    const { day, tasks } = plan;
    if (
      plan.zone !== Intl.DateTimeFormat().resolvedOptions().timeZone ||
      !/^[\da-f-]{36}$/i.test(plan.uid) ||
      !Array.isArray(tasks) ||
      !tasks.length ||
      new Set(tasks.map((task) => task.id)).size !== tasks.length ||
      typeof day.lunch !== "boolean" ||
      ![day.date, day.from, day.until, day.pause, day.resume].every(
        (field) => typeof field === "string",
      )
    )
      return;
    const hours = workingHours(day);
    let last = -Infinity;
    const placed = tasks
      .filter((task) => task.start !== undefined)
      .sort((a, b) => block(a).start - block(b).start);
    if (
      !placed.length ||
      tasks.some(
        (task) =>
          typeof task.id !== "string" ||
          typeof task.locked !== "boolean" ||
          typeof task.deadline !== "string" ||
          (task.locked && task.start === undefined) ||
          !validTask(day.date, task),
      )
    )
      return;
    for (const task of placed) {
      if (
        typeof task.start !== "number" ||
        task.start < last ||
        !fits(day, task, hours)
      )
        return;
      last = block(task).end;
    }
    return plan;
  } catch {
    return;
  }
}

export async function exportCalendar(
  plan: SavedPlan,
  titles: Map<string, string>,
) {
  const { default: ICAL } = await import("ical.js");
  const calendar = new ICAL.Component("vcalendar");
  calendar.updatePropertyWithValue("prodid", "-//LingerX//Day Planner//EN");
  calendar.updatePropertyWithValue("version", "2.0");
  const stamp = ICAL.Time.fromJSDate(new Date(), true);
  for (const [index, task] of plan.tasks.entries()) {
    if (task.start === undefined) continue;
    const title = titles.get(task.id);
    if (!title) throw new Error("Task unavailable");
    const event = new ICAL.Event();
    event.uid = `${plan.uid}-${index}@lingerx.local`;
    event.summary = title.replace(/\r\n?/g, "\n");
    event.startDate = ICAL.Time.fromJSDate(new Date(task.start), true);
    event.endDate = ICAL.Time.fromJSDate(new Date(block(task).end), true);
    event.component.updatePropertyWithValue("dtstamp", stamp);
    calendar.addSubcomponent(event.component);
  }
  return calendar.toString() + "\r\n";
}
