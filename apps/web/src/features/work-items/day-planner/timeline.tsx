import {
  SquareLock02Icon,
  SquareUnlock02Icon,
  Calendar03Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { dayPlannerMessages as m } from "./day-planner.messages";
import {
  block,
  clock,
  explain,
  gaps,
  instant,
  minute,
  workingHours,
  type Interval,
  type Task,
  type WorkDay,
} from "./schedule";

interface Row extends Interval {
  kind: "free" | "busy" | "lunch" | "task";
  task?: Task;
}

function StartTime({
  task,
  title,
  move,
  day,
}: {
  task: Task;
  title: string;
  day: WorkDay;
  move: (task: Task, start: number) => void;
}) {
  const t = useT();
  const start = clock(block(task).start);
  const [time, setTime] = useState(start);
  return (
    <input
      type="time"
      aria-label={t(m.move, { title })}
      className="ui-field-control min-w-0 px-1 text-xs tabular-nums"
      value={time}
      onChange={(event) => setTime(event.target.value)}
      onBlur={() => {
        if (time !== start) {
          move(task, instant(day.date, time));
          setTime(start);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

export function Timeline({
  day,
  tasks,
  titles,
  busy,
  now,
  move,
  toggle,
  conflicts,
}: {
  day: WorkDay;
  tasks: Task[];
  titles: Map<string, string>;
  busy: Interval[];
  now: number;
  move: (task: Task, start: number) => void;
  toggle: (task: Task) => void;
  conflicts: Set<string>;
}) {
  const t = useT();
  const [dragging, setDragging] = useState<Task>();
  const placed = tasks.filter((task) => task.start !== undefined);
  const remaining = tasks.filter((task) => task.start === undefined);
  const hours = workingHours(day);
  const free = gaps(hours, [...busy, ...placed.map(block)], now);
  const from = instant(day.date, day.from),
    until = instant(day.date, day.until);
  const rows: Row[] = [
    ...free.map((slot) => ({ ...slot, kind: "free" as const })),
    ...busy
      .map((slot) => ({
        start: Math.max(slot.start, from),
        end: Math.min(until, slot.end),
        kind: "busy" as const,
      }))
      .filter((slot) => slot.start < slot.end && slot.end > now),
    ...placed.map((task) => ({ ...block(task), task, kind: "task" as const })),
  ];
  if (
    day.lunch &&
    hours.length === 2 &&
    now < instant(day.date, day.resume) &&
    !busy.some(
      (slot) =>
        slot.start <= instant(day.date, day.pause) &&
        slot.end >= instant(day.date, day.resume),
    )
  )
    rows.push({
      start: instant(day.date, day.pause),
      end: instant(day.date, day.resume),
      kind: "lunch",
    });
  const length = (slot: Interval) =>
    Math.floor((slot.end - slot.start) / minute);
  return (
    <>
      <p className="mt-1 font-medium text-app-ink" role="status">
        {t(m.summary, {
          placed: placed.length,
          total: tasks.length,
          minutes: free.reduce((sum, slot) => sum + length(slot), 0),
        })}
      </p>
      {now >= until ? (
        <p className="mt-2 text-app-muted">{t(m.empty)}</p>
      ) : null}
      {placed.length ? (
        <p className="mt-1 text-app-muted">{t(m.drag)}</p>
      ) : null}
      <ol className="mt-3 flex flex-col gap-1.5">
        {rows
          .sort((a, b) => a.start - b.start)
          .map(({ task, kind, start, end }) => {
            const range = `${clock(start)}–${clock(end)}`;
            if (!task)
              return (
                <li
                  key={kind + start}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 tabular-nums text-app-muted",
                    kind === "free"
                      ? "border border-dashed border-app-border"
                      : "bg-app-surface-soft",
                    kind === "free" && dragging
                      ? "border-primary bg-accent"
                      : "",
                  )}
                  onDragOver={(event) => {
                    if (kind === "free" && dragging) event.preventDefault();
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (kind === "free" && dragging) move(dragging, start);
                    setDragging(undefined);
                  }}
                >
                  <span>{range}</span>
                  <span>
                    {kind === "free"
                      ? t(m.free, { minutes: length({ start, end }) })
                      : t(kind === "busy" ? m.busy : m.lunch)}
                  </span>
                </li>
              );
            const title = titles.get(task.id)!;
            const conflict = conflicts.has(task.id);
            return (
              <li
                key={task.id}
                draggable={!task.locked}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData(
                    "application/x-linger-day-task",
                    "1",
                  );
                  setDragging(task);
                }}
                onDragEnd={() => setDragging(undefined)}
                className={cn(
                  "rounded-lg border-l-4 px-3 py-2",
                  conflict
                    ? "border-destructive bg-destructive/10"
                    : "border-app-info bg-app-info/10",
                  task.locked ? "" : "cursor-grab",
                )}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-medium text-app-ink [overflow-wrap:anywhere]">
                    {title}
                  </span>
                  <Button
                    aria-label={t(task.locked ? m.unlock : m.lock, { title })}
                    title={t(task.locked ? m.unlock : m.lock, { title })}
                    aria-pressed={task.locked}
                    size="compactIcon"
                    tone={task.locked ? "primary" : "ghost"}
                    onClick={() => toggle(task)}
                  >
                    <Icon
                      icon={task.locked ? SquareLock02Icon : SquareUnlock02Icon}
                      size={16}
                    />
                  </Button>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                  <span>{range}</span>
                  {!task.locked ? (
                    <label className="flex items-center gap-2 text-app-muted">
                      {t(m.from)}
                      <StartTime
                        key={start}
                        day={day}
                        task={task}
                        title={title}
                        move={move}
                      />
                    </label>
                  ) : null}
                </div>
                {conflict ? (
                  <p role="alert" className="mt-1 text-destructive">
                    {t(m.conflict)}
                  </p>
                ) : null}
              </li>
            );
          })}
      </ol>
      {remaining.length ? (
        <div className="mt-3 rounded-lg bg-(--app-status-warning-surface) p-3 text-(--app-status-warning-text)">
          <h4 className="flex items-center gap-2 font-semibold">
            <Icon icon={Calendar03Icon} size={14} />
            {t(m.unscheduled)}
          </h4>
          {remaining.map((task) => (
            <div className="mt-2 [overflow-wrap:anywhere]" key={task.id}>
              <strong>{titles.get(task.id)}</strong>
              <p>{t(m[explain(day, task, free)], { minutes: task.minutes })}</p>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
