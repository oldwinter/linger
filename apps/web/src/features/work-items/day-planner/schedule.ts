export interface Interval {
  start: number;
  end: number;
}

export interface WorkDay {
  date: string;
  from: string;
  until: string;
  lunch: boolean;
  pause: string;
  resume: string;
}

export interface Task {
  id: string;
  minutes: number;
  deadline: string;
  start?: number;
  locked: boolean;
}

export const minute = 60_000;

function two(value: number) {
  return String(value).padStart(2, "0");
}

export function localDay(date: Date) {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function clock(time: number) {
  const date = new Date(time);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

// Round-trip wall times to reject spring-forward gaps. The first occurrence
// wins in a fold, while all interval arithmetic uses actual elapsed time.
export function instant(date: string, time: string) {
  const value = new Date(`${date}T${time}:00`);
  return localDay(value) === date && clock(+value) === time ? +value : NaN;
}

export function workingHours(day: WorkDay): Interval[] {
  const start = instant(day.date, day.from);
  const end = instant(day.date, day.until);
  if (!(start < end)) return [];
  if (!day.lunch) return [{ start, end }];
  const pause = instant(day.date, day.pause);
  const resume = instant(day.date, day.resume);
  if (!(pause < resume)) return [];
  return [
    { start, end: Math.min(end, pause) },
    { start: Math.max(start, resume), end },
  ].filter((slot) => slot.start < slot.end);
}

export function validTask(date: string, task: Task) {
  return (
    Number.isInteger(task.minutes) &&
    task.minutes > 0 &&
    task.minutes <= 1440 &&
    (task.deadline === "" || Number.isFinite(instant(date, task.deadline)))
  );
}

export function block(task: Task): Interval {
  const start = task.start ?? NaN;
  return { start, end: start + task.minutes * minute };
}

export function merged(intervals: readonly Interval[]) {
  const result: Interval[] = [];
  for (const { start, end } of intervals
    .slice()
    .sort((a, b) => a.start - b.start)) {
    const last = result.at(-1);
    if (last && last.end >= start) last.end = Math.max(last.end, end);
    else if (start < end) result.push({ start, end });
  }
  return result;
}

export function gaps(
  hours: readonly Interval[],
  occupied: readonly Interval[],
  now: number,
) {
  const busy = merged(occupied);
  const result: Interval[] = [];
  for (const window of hours) {
    let start = Math.max(window.start, Math.ceil(now / minute) * minute);
    for (const entry of busy) {
      if (entry.start >= window.end) break;
      if (start < entry.start) result.push({ start, end: entry.start });
      start = Math.max(start, Math.ceil(entry.end / minute) * minute);
    }
    if (start < window.end) result.push({ start, end: window.end });
  }
  return result;
}

function due(day: WorkDay, task: Task) {
  return instant(day.date, task.deadline || day.until);
}

export function fits(day: WorkDay, task: Task, slots: readonly Interval[]) {
  const { start, end } = block(task);
  return (
    end <= due(day, task) &&
    slots.some((slot) => slot.start <= start && end <= slot.end)
  );
}

export function explain(day: WorkDay, task: Task, slots: readonly Interval[]) {
  const deadline = due(day, task);
  const sizes = slots.map((slot) =>
    Math.max(
      0,
      Math.floor((Math.min(deadline, slot.end) - slot.start) / minute),
    ),
  );
  const longest = Math.max(0, ...sizes);
  if (
    task.deadline &&
    slots.some((slot) => slot.end - slot.start >= task.minutes * minute) &&
    task.minutes > longest
  )
    return "beforeDeadline";
  if (sizes.reduce((sum, size) => sum + size, 0) >= task.minutes)
    return "fragmented";
  return "noRoom";
}

// Try both earliest deadline and shortest job first. Keep more complete tasks,
// preferring deadline order on ties. A task is never split across gaps.
export function schedule(
  day: WorkDay,
  tasks: readonly Task[],
  busy: readonly Interval[],
  now: number,
) {
  const hours = workingHours(day);
  const locked = tasks.filter((task) => task.locked);
  const available = gaps(hours, [...busy, ...locked.map(block)], now);
  const movable = tasks.filter((task) => !task.locked);
  function place(order: Task[]) {
    const slots = available.map((slot) => ({ ...slot }));
    const starts = new Map<string, number>();
    for (const task of order) {
      const limit = due(day, task);
      const slot = slots.find(
        (slot) =>
          slot.start + task.minutes * minute <= Math.min(slot.end, limit),
      );
      if (!slot) continue;
      starts.set(task.id, slot.start);
      slot.start += task.minutes * minute;
    }
    return starts;
  }
  const urgent = place(movable.sort((a, b) => due(day, a) - due(day, b)));
  const shortest = place(movable.sort((a, b) => a.minutes - b.minutes));
  const starts = shortest.size > urgent.size ? shortest : urgent;
  return tasks.map((task) =>
    task.locked ? task : { ...task, start: starts.get(task.id) },
  );
}
