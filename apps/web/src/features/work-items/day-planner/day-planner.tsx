import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import * as artifacts from "@/features/rooms/files/artifact-preview-loader";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { fileBusy, googleBusy } from "./availability";
import { CalendarPicker, type Source } from "./calendar-picker";
import { dayPlannerMessages as m } from "./day-planner.messages";
import { formatPlanDate } from "./day-planner-date";
import {
  exportCalendar,
  readPlan,
  removePlan,
  savePlan,
  storageKey,
  type SavedPlan,
} from "./saved-plan";
import {
  block,
  clock,
  fits,
  gaps,
  localDay,
  merged,
  minute,
  schedule,
  validTask,
  workingHours,
  type Interval,
  type Task,
  type WorkDay,
} from "./schedule";
import { Timeline } from "./timeline";

interface Preview {
  busy: Interval[];
  now: number;
  confirmed?: SavedPlan;
  restored?: boolean;
}

export default function DayPlanner({
  account,
  tenant,
  actor,
  items,
  selected,
  onClose,
}: {
  account: string;
  tenant: string;
  actor: string;
  items: readonly TeamHubWorkItem[];
  selected: readonly TeamHubWorkItem[];
  onClose: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const key = storageKey(account, tenant, actor);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const titles = new Map(items.map((item) => [item.id, item.title]));
  const [saved, setSaved] = useState(() => readPlan(key));
  const [day, setDay] = useState<WorkDay>(() => ({
    date: localDay(new Date()),
    from: "09:00",
    until: "17:00",
    lunch: true,
    pause: "12:00",
    resume: "13:00",
  }));
  const [tasks, setTasks] = useState<Task[]>(() =>
    selected.map(({ id }) => ({
      id,
      minutes: 30,
      deadline: "",
      locked: false,
    })),
  );
  const [source, setSource] = useState<Source>({ kind: "hours" });
  const [preview, setPreview] = useState<Preview>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const request = useRef<AbortController | null>(null);
  const result = useRef<HTMLElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  const previewTime = preview?.now;
  useEffect(() => {
    if (previewTime !== undefined) {
      result.current?.focus({ preventScroll: true });
      result.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [previewTime]);

  const hours = workingHours(day);
  const locale = formatLocale();
  const locked = tasks.some((task) => task.locked);
  const placed = tasks.filter((task) => task.start !== undefined);
  const missing = tasks.some((task) => !titles.has(task.id));
  const conflicts = new Set<string>();
  if (preview) {
    const slots = gaps(hours, preview.busy, preview.now);
    for (const task of placed)
      if (!fits(day, task, slots)) conflicts.add(task.id);
  }

  function invalidate() {
    setDeleting(false);
    setError("");
    setPreview(undefined);
  }

  function changeTask(task: Task, patch: Partial<Task>) {
    setTasks(
      tasks.map((entry) => (entry === task ? { ...entry, ...patch } : entry)),
    );
    setPreview(
      preview && !preview.restored
        ? { ...preview, confirmed: undefined }
        : undefined,
    );
    setError("");
  }

  function move(task: Task, start: number) {
    if (!preview || task.locked) return;
    const slots = gaps(
      hours,
      [...preview.busy, ...placed.filter((entry) => entry !== task).map(block)],
      preview.now,
    );
    if (!fits(day, { ...task, start }, slots)) {
      setError(t(m.invalidMove));
      return;
    }
    changeTask(task, { start });
  }

  function cancel() {
    request.current?.abort();
    request.current = null;
    setPending(false);
  }

  async function run(action: "draft" | "save" | "export") {
    if (pending || missing) return;
    if (
      action !== "export" &&
      (!hours.length ||
        day.date < localDay(new Date()) ||
        !tasks.every((task) => validTask(day.date, task)))
    ) {
      setError(t(m.invalid));
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPending(true);
    setError("");
    try {
      if (action === "export") {
        if (!preview?.confirmed) return;
        const text = await exportCalendar(preview.confirmed, titles);
        if (!signal.aborted)
          artifacts.triggerArtifactDownload(
            new Blob([text], { type: "text/calendar;charset=utf-8" }),
            `plan-${day.date}.ics`,
          );
        return;
      }
      const busy = merged(
        source.kind === "file"
          ? await fileBusy(source.file, day.date, signal)
          : source.kind === "google"
            ? await googleBusy(client, source.id, day, signal)
            : [],
      );
      if (signal.aborted) return;
      const now = Date.now();
      if (
        action === "save" &&
        preview &&
        placed.length &&
        !conflicts.size &&
        busy.length === preview.busy.length &&
        busy.every(
          ({ start, end }, i) =>
            start === preview.busy[i]?.start && end === preview.busy[i]?.end,
        ) &&
        placed.every((task) => block(task).start >= now)
      ) {
        try {
          const plan = { day, tasks, zone, uid: crypto.randomUUID() };
          savePlan(key, plan);
          setSaved(plan);
          setPreview({ ...preview, confirmed: plan });
        } catch {
          setError(t(m.storageError));
        }
      } else {
        setTasks(schedule(day, tasks, busy, now));
        setPreview({ busy, now });
        if (action === "save") setError(t(m.changed));
      }
    } catch {
      if (signal.aborted) return;
      if (action !== "export") setPreview(undefined);
      setError(
        t(
          action === "export"
            ? m.downloadError
            : source.kind === "file"
              ? m.fileError
              : m.calendarError,
        ),
      );
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setPending(false);
      }
    }
  }

  function restore(plan: SavedPlan) {
    if (plan.tasks.some((task) => !titles.has(task.id))) {
      setError(t(m.unavailable));
      return;
    }
    setSource({ kind: "hours" });
    setTasks(plan.tasks);
    setDay(plan.day);
    setPreview({ busy: [], now: 0, confirmed: plan, restored: true });
    setError("");
    setDeleting(false);
  }

  function forget() {
    if (!deleting) {
      setDeleting(true);
      return;
    }
    try {
      removePlan(key);
      setSaved(undefined);
      setDeleting(false);
      invalidate();
    } catch {
      setError(t(m.storageError));
    }
  }

  function dayField(field: "date" | "from" | "until" | "pause" | "resume") {
    return (
      <label className="min-w-0 text-app-muted">
        {t(m[field])}
        <input
          className="ui-field-control mt-1 w-full min-w-0 px-1.5 text-app-ink"
          type={field === "date" ? "date" : "time"}
          disabled={field === "date" && locked}
          min={field === "date" ? localDay(new Date()) : undefined}
          value={day[field]}
          onChange={(event) => {
            setDay({ ...day, [field]: event.target.value });
            invalidate();
          }}
        />
      </label>
    );
  }

  const confirmed = preview?.confirmed;
  const available = hours.reduce(
    (sum, slot) => sum + (slot.end - slot.start) / minute,
    0,
  );
  const required = tasks.reduce((sum, task) => sum + task.minutes, 0);
  return (
    <ModalDialog
      title={t(m.title)}
      description={t(m.subtitle, { zone })}
      size="xl"
      onClose={onClose}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <div className="mr-auto min-w-0 basis-full text-xs text-app-muted sm:basis-auto">
            {error || missing ? (
              <p role="alert" className="text-destructive">
                {missing ? t(m.unavailable) : error}
              </p>
            ) : (
              <p role="status">
                {pending
                  ? t(m.pending)
                  : confirmed
                    ? t(m.saved, { date: formatPlanDate(day.date, locale) })
                    : t(saved ? m.replacePlan : m.privacy)}
              </p>
            )}
          </div>
          {pending ? (
            <Button onClick={cancel}>{t(m.cancel)}</Button>
          ) : (
            <>
              <Button
                disabled={missing || (source.kind === "google" && !source.id)}
                tone={preview ? "secondary" : "primary"}
                onClick={() => void run("draft")}
              >
                {t(preview || placed.length ? m.replan : m.generate)}
              </Button>
              {confirmed ? (
                <Button
                  data-voice-risk="never"
                  tone="primary"
                  disabled={missing}
                  onClick={() => void run("export")}
                >
                  {t(m.export)}
                </Button>
              ) : preview ? (
                <Button
                  data-voice-risk="never"
                  tone="primary"
                  disabled={missing || !placed.length || !!conflicts.size}
                  onClick={() => void run("save")}
                >
                  {t(m.save)}
                </Button>
              ) : null}
            </>
          )}
        </div>
      }
    >
      <fieldset
        disabled={pending}
        className="grid min-w-0 gap-5 border-y border-app-border px-5 py-4 text-xs md:grid-cols-2"
      >
        <div className="min-w-0 space-y-4">
          {saved && !confirmed ? (
            <div className="flex flex-wrap items-center gap-1">
              <Button size="compact" onClick={() => restore(saved)}>
                {t(m.load, { date: formatPlanDate(saved.day.date, locale) })}
              </Button>
              <Button
                size="compact"
                tone="ghost"
                data-voice-risk="never"
                onClick={forget}
              >
                {t(m.forget)}
              </Button>
              {deleting ? (
                <p role="alert">
                  {t(m.forgetConfirm)}{" "}
                  <Button
                    size="compact"
                    tone="ghost"
                    onClick={() => setDeleting(false)}
                  >
                    {t(m.cancel)}
                  </Button>
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-[1.2fr_1fr_1fr]">
            <div className="col-span-2 grid min-w-0 sm:col-span-1">
              {dayField("date")}
            </div>
            {dayField("from")}
            {dayField("until")}
            <label className="col-span-2 flex items-center gap-2 sm:col-span-1">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={day.lunch}
                onChange={(event) => {
                  setDay({ ...day, lunch: event.target.checked });
                  invalidate();
                }}
              />
              {t(m.lunch)}
            </label>
            {day.lunch ? (
              <>
                {dayField("pause")}
                {dayField("resume")}
              </>
            ) : null}
          </div>
          <CalendarPicker
            source={source}
            change={(value) => {
              setSource(value);
              invalidate();
            }}
          />
          <section className="space-y-2 border-t border-app-border pt-3">
            <div className="grid grid-cols-[minmax(0,1fr)_4.25rem_7.25rem] items-center gap-2 text-app-muted">
              <h3 className="text-sm font-semibold text-app-ink">
                {t(m.tasks)}
              </h3>
              <span>{t(m.minutes)}</span>
              <span>{t(m.deadline)}</span>
            </div>
            {tasks.map((task) => {
              const title = titles.get(task.id) ?? "";
              return (
                <div
                  key={task.id}
                  className="grid grid-cols-[minmax(0,1fr)_4.25rem_7.25rem] items-center gap-2"
                >
                  <span className="text-app-ink [overflow-wrap:anywhere]">
                    {title}
                    {task.locked && (!preview || preview.restored) ? (
                      <Button
                        size="compact"
                        tone="ghost"
                        onClick={() => changeTask(task, { locked: false })}
                      >
                        {t(m.unlock, { title: clock(block(task).start) })}
                      </Button>
                    ) : null}
                  </span>
                  <input
                    type="number"
                    className="ui-field-control w-full min-w-0 px-1.5"
                    disabled={task.locked}
                    min={1}
                    max={1440}
                    value={task.minutes || ""}
                    aria-label={t(m.estimateFor, { title })}
                    onChange={(event) => {
                      changeTask(task, { minutes: Number(event.target.value) });
                      invalidate();
                    }}
                  />
                  <input
                    type="time"
                    className="ui-field-control w-full min-w-0 px-1"
                    disabled={task.locked}
                    value={task.deadline}
                    aria-label={t(m.deadlineFor, { title })}
                    onChange={(event) => {
                      changeTask(task, { deadline: event.target.value });
                      invalidate();
                    }}
                  />
                </div>
              );
            })}
          </section>
        </div>
        <section
          ref={result}
          tabIndex={-1}
          className="min-w-0 scroll-mt-3 border-t border-app-border pt-3 outline-none md:border-t-0 md:border-l md:pt-0 md:pl-5"
        >
          <h3 className="text-sm font-semibold text-app-ink">
            {t(confirmed ? m.plan : m.draft)}
          </h3>
          {preview?.restored ? (
            <p className="mt-2 text-app-muted">{t(m.restored)}</p>
          ) : null}
          {preview?.restored && !missing ? (
            <ul className="mt-3 space-y-2">
              {tasks.map((task) => (
                <li
                  key={task.id}
                  className="flex flex-wrap justify-between gap-2 rounded-lg bg-app-surface-soft p-3 [overflow-wrap:anywhere]"
                >
                  <span>{titles.get(task.id)}</span>
                  <span className="tabular-nums">
                    {task.start === undefined
                      ? t(m.unscheduled)
                      : clock(task.start) + "–" + clock(block(task).end)}
                  </span>
                </li>
              ))}
            </ul>
          ) : preview && !missing ? (
            <Timeline
              day={day}
              tasks={tasks}
              titles={titles}
              busy={preview.busy}
              now={preview.now}
              move={move}
              toggle={(task) => changeTask(task, { locked: !task.locked })}
              conflicts={conflicts}
            />
          ) : (
            <div className="mt-3 space-y-3">
              <p className="text-app-muted">{t(m.guide)}</p>
              {hours.length &&
              tasks.every((task) => validTask(day.date, task)) ? (
                <div className="space-y-2 rounded-lg bg-app-surface-soft p-3">
                  <p className="font-medium text-app-ink">
                    {t(m.estimate, { minutes: required, available })}
                  </p>
                  <div className="flex h-2 overflow-hidden rounded-full bg-app-border">
                    <div
                      className="bg-app-info"
                      style={{
                        width:
                          Math.min(100, (required / available) * 100) + "%",
                      }}
                    />
                  </div>
                  <p className="text-app-muted tabular-nums">
                    {hours
                      .map((slot) => clock(slot.start) + "–" + clock(slot.end))
                      .join(" · ")}
                  </p>
                </div>
              ) : null}
            </div>
          )}
        </section>
      </fieldset>
    </ModalDialog>
  );
}
