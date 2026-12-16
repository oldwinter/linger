import type { ReactNode } from "react";

import { Select, SelectItem } from "@/components/ui/select";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  browserTimeZone,
  formatHour,
  KNOWN_EDITABLE_WAIT_SOURCES,
  localDateTime,
  normalizeGitHubWorkflowRunKey,
  type RoutineDraft,
  sanitizeExternalTargetDisplay,
  type WaitDeadlinePreset,
  type WatchPrDurationPreset,
  WEEKDAYS,
  weekdayName,
  WORKFLOW_CONCLUSIONS,
  type WorkflowConclusion,
} from "./routine-cadence";
import { RoutineTimeField } from "./routine-time-field";
import { routineP2Messages as pm } from "./routine-p2.messages";
import { RRULE_PRESET_EXPRESSIONS } from "./routine-rrule";
import { routinesMessages as m } from "./routines.messages";

export type OnceMode = "today" | "tomorrow" | "date";

type RecurringWhen =
  | "daily"
  | "weekdays"
  | "weekly"
  | "hours"
  | "minutes"
  | "rrule"
  | "cron";

const RECURRING_WHENS: readonly (readonly [RecurringWhen, Message<string>])[] =
  [
    ["daily", m.whenDaily],
    ["weekdays", m.whenWeekdays],
    ["weekly", m.whenWeekly],
    ["hours", m.whenHours],
    ["minutes", m.whenMinutes],
    ["rrule", pm.whenRrule],
    ["cron", m.whenCron],
  ];

const ONCE_WHENS: readonly (readonly [OnceMode, Message<string>])[] = [
  ["today", m.today],
  ["tomorrow", m.whenTomorrow],
  ["date", m.whenDate],
];

const MON_FRI = WEEKDAYS.slice(0, 5);
const QUICK_HOURS = [8, 9, 12, 18];
const HOUR_INTERVALS = [1, 2, 3, 4, 6, 12];
const MINUTE_INTERVALS = [10, 20, 30, 60, 120, 240];
const CRON_PRESETS: readonly (readonly [string, string])[] = [
  ["0 9 * * 1-5", "0 9 * * 1-5"],
  ["*/30 * * * *", "*/30 * * * *"],
  ["0 9 1 * *", "0 9 1 * *"],
];
const GITHUB_EVENT_KIND_PRESETS = [
  "workflow_finished",
  "ci_finished",
  "ci_passed",
  "ci_failed",
  "pr_opened",
  "pr_merged",
  "review",
] as const;
const LINEAR_EVENT_KIND_PRESETS = ["issue.update", "comment.create"] as const;

export const DIALOG_FIELD_CLASS =
  "rounded-md border border-input bg-card px-3 text-sm font-normal text-foreground transition-colors duration-150 placeholder:text-app-placeholder hover:border-border-hover focus:border-foreground focus:outline-none focus:ring-2 focus:ring-ring";

export const DIALOG_SMALL_FIELD_CLASS =
  "rounded-md border border-input bg-card px-2.5 text-xs font-normal text-foreground transition-colors duration-150 placeholder:text-app-placeholder hover:border-border-hover focus:border-foreground focus:outline-none focus:ring-2 focus:ring-ring";

export function localDay(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function recurringWhenOf(draft: RoutineDraft): RecurringWhen {
  if (draft.kind === "rrule" || draft.mode === "rrule") return "rrule";
  if (draft.kind === "every_n_hours") return "hours";
  if (draft.kind === "every_n_minutes") return "minutes";
  if (draft.kind === "cron") return "cron";
  if (draft.kind === "daily") return "daily";
  return draft.weekdays.length === 5 &&
    MON_FRI.every((day) => draft.weekdays.includes(day))
    ? "weekdays"
    : "weekly";
}

export function RecurringEditor({
  allowRruleSelection = true,
  cronPreview,
  cronValidationError,
  disabled,
  draft,
  rruleSlot,
  timezoneEdited = false,
  update,
}: {
  allowRruleSelection?: boolean;
  cronPreview: string | null;
  cronValidationError: string | null;
  disabled: boolean;
  draft: RoutineDraft;
  rruleSlot?: ReactNode;
  timezoneEdited?: boolean;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const when = recurringWhenOf(draft);
  const whenOptions = allowRruleSelection
    ? RECURRING_WHENS
    : RECURRING_WHENS.filter(([value]) => value !== "rrule");

  function choose(next: RecurringWhen) {
    const localClockTimezone =
      draft.kind === "every_n_hours" && !timezoneEdited
        ? { timezone: browserTimeZone() }
        : {};
    if (next === "daily") {
      update({ mode: "recurring", kind: "daily", ...localClockTimezone });
    } else if (next === "weekdays") {
      update({
        mode: "recurring",
        kind: "weekly",
        weekdays: [...MON_FRI],
        ...localClockTimezone,
      });
    } else if (next === "weekly") {
      update({
        mode: "recurring",
        kind: "weekly",
        weekdays:
          when === "weekly"
            ? draft.weekdays
            : [WEEKDAYS[(new Date().getDay() + 6) % 7]!],
        ...localClockTimezone,
      });
    } else if (next === "hours") {
      update({
        mode: "recurring",
        kind: "every_n_hours",
        intervalHours: Math.max(draft.intervalHours, 2),
      });
    } else if (next === "minutes") {
      const snapped = Math.max(
        10,
        Math.min(10_080, Math.round(draft.intervalMinutes / 10) * 10 || 30),
      );
      update({
        mode: "recurring",
        kind: "every_n_minutes",
        intervalMinutes: snapped,
      });
    } else if (next === "rrule") {
      update({
        mode: "rrule",
        kind: "rrule",
        rruleExpression:
          draft.rruleExpression.trim() ||
          RRULE_PRESET_EXPRESSIONS.every_weekday,
      });
    } else {
      update({
        mode: "recurring",
        kind: "cron",
        cronExpression: draft.cronExpression.trim() || "0 9 * * 1-5",
      });
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      <span className="block text-xs font-medium text-foreground">
        {t(m.when)}
      </span>
      <Select
        aria-label={t(m.when)}
        className="w-full font-normal"
        disabled={disabled}
        onValueChange={(value) => {
          if (!disabled) choose(value as RecurringWhen);
        }}
        value={when}
      >
        {whenOptions.map(([value, label]) => (
          <SelectItem key={value} value={value}>
            {t(label)}
          </SelectItem>
        ))}
      </Select>

      {draft.kind === "weekly" ? (
        <fieldset className="flex flex-wrap gap-1.5">
          <legend className="sr-only">{t(m.weekdays)}</legend>
          {WEEKDAYS.map((weekday) => (
            <label className="cursor-pointer" key={weekday}>
              <input
                aria-label={weekdayName(weekday, "long")}
                checked={draft.weekdays.includes(weekday)}
                className="sr-only"
                onChange={(event) =>
                  update({
                    weekdays: event.target.checked
                      ? [...draft.weekdays, weekday]
                      : draft.weekdays.filter(
                          (selected) => selected !== weekday,
                        ),
                  })
                }
                type="checkbox"
              />
              <span className="select-pill w-11 justify-center px-0">
                {weekdayName(weekday, "short")}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}

      {draft.kind === "every_n_hours" ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-muted-foreground">
            {t(m.every)}
          </span>
          {[...new Set([...HOUR_INTERVALS, draft.intervalHours])]
            .sort((left, right) => left - right)
            .map((hours) => (
              <button
                aria-pressed={draft.intervalHours === hours}
                className="select-pill"
                key={hours}
                onClick={() => update({ intervalHours: hours })}
                type="button"
              >
                {t(m.hoursShort, { count: hours })}
              </button>
            ))}
        </div>
      ) : draft.kind === "every_n_minutes" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-muted-foreground">
              {t(m.every)}
            </span>
            {MINUTE_INTERVALS.map((mins) => (
              <button
                aria-pressed={draft.intervalMinutes === mins}
                className="select-pill"
                key={mins}
                onClick={() => update({ intervalMinutes: mins })}
                type="button"
              >
                {mins >= 60 && mins % 60 === 0
                  ? t(m.hoursShort, { count: mins / 60 })
                  : t(m.minutesShort, { count: mins })}
              </button>
            ))}
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.intervalMinutesLabel)}
            </span>
            <input
              aria-label={t(m.intervalMinutesLabel)}
              className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-40 tabular-nums`}
              max={10080}
              min={10}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (Number.isFinite(parsed)) {
                  update({ intervalMinutes: parsed });
                }
              }}
              step={10}
              type="number"
              value={draft.intervalMinutes}
            />
            <span className="text-[11px] font-normal text-muted-foreground">
              {t(m.intervalMinutesHint)}
            </span>
          </label>
        </div>
      ) : draft.kind === "rrule" ? (
        (rruleSlot ?? null)
      ) : draft.kind === "cron" ? (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.cronExpressionLabel)}
            </span>
            <input
              aria-invalid={cronValidationError ? true : undefined}
              className={cn(
                DIALOG_FIELD_CLASS,
                "h-9 w-full font-mono text-xs",
                cronValidationError && "border-destructive",
              )}
              maxLength={120}
              onChange={(event) =>
                update({ cronExpression: event.target.value })
              }
              placeholder={t(m.cronExpressionPlaceholder)}
              type="text"
              value={draft.cronExpression}
            />
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            {CRON_PRESETS.map(([expr, label]) => (
              <button
                aria-pressed={draft.cronExpression.trim() === expr}
                className="select-pill font-mono text-[11px]"
                key={expr}
                onClick={() => update({ cronExpression: expr })}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
          {cronValidationError ? (
            <p className="text-xs text-destructive" role="alert">
              {cronValidationError}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {cronPreview
                ? t(m.cronPreviewLabel, { summary: cronPreview })
                : t(m.cronCustomPreview)}
            </p>
          )}
          <p className="text-[11px] text-muted-foreground">
            {t(m.cronMinIntervalHint)}
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="w-32 [&>div]:mt-0">
            <RoutineTimeField
              onChange={(time) => update({ time })}
              value={draft.time}
            />
          </div>
          {QUICK_HOURS.map((hour) => {
            const time = `${String(hour).padStart(2, "0")}:00`;
            return (
              <button
                aria-pressed={draft.time === time}
                className="select-pill"
                key={time}
                onClick={() => update({ time })}
                type="button"
              >
                {formatHour(hour)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function OnceEditor({
  disabled,
  draft,
  onOnceMode,
  onceMode,
  pastTimeHint,
  update,
}: {
  disabled: boolean;
  draft: RoutineDraft;
  onOnceMode: (onceMode: OnceMode) => void;
  onceMode: OnceMode;
  pastTimeHint: string | null;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const day = draft.runAt.slice(0, 10) || localDay(0);

  function setTime(time: string) {
    update({ time, runAt: `${day}T${time}` });
  }

  function applyRelativeDate(target: Date) {
    const formatted = localDateTime(target);
    const targetDay = formatted.slice(0, 10);
    const targetTime = formatted.slice(11, 16);
    onOnceMode(
      targetDay === localDay(0)
        ? "today"
        : targetDay === localDay(1)
          ? "tomorrow"
          : "date",
    );
    update({ kind: "once", runAt: formatted, time: targetTime });
  }

  function applyQuick(preset: "15m" | "1h" | "tonight" | "tomorrow9") {
    const now = new Date();
    if (preset === "15m") {
      applyRelativeDate(new Date(now.getTime() + 15 * 60 * 1000));
      return;
    }
    if (preset === "1h") {
      applyRelativeDate(new Date(now.getTime() + 60 * 60 * 1000));
      return;
    }
    if (preset === "tonight") {
      const tonight = new Date(now);
      if (now.getHours() < 20) {
        tonight.setHours(20, 0, 0, 0);
      } else {
        tonight.setTime(now.getTime() + 2 * 60 * 60 * 1000);
      }
      applyRelativeDate(tonight);
      return;
    }
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(9, 0, 0, 0);
    applyRelativeDate(tomorrow);
  }

  function chooseOnceMode(next: OnceMode) {
    onOnceMode(next);
    const nextDay =
      next === "today"
        ? localDay(0)
        : next === "tomorrow"
          ? localDay(1)
          : onceMode === "date"
            ? day
            : localDay(0);
    update({
      kind: "once",
      runAt: `${nextDay}T${draft.time}`,
    });
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          className="select-pill"
          onClick={() => applyQuick("15m")}
          type="button"
        >
          {t(m.quickIn15Min)}
        </button>
        <button
          className="select-pill"
          onClick={() => applyQuick("1h")}
          type="button"
        >
          {t(m.quickIn1Hour)}
        </button>
        <button
          className="select-pill"
          onClick={() => applyQuick("tonight")}
          type="button"
        >
          {t(m.quickTonight)}
        </button>
        <button
          className="select-pill"
          onClick={() => applyQuick("tomorrow9")}
          type="button"
        >
          {t(m.quickTomorrow9am)}
        </button>
      </div>

      <span className="block text-xs font-medium text-foreground">
        {t(m.when)}
      </span>
      <Select
        aria-label={t(m.when)}
        className="w-full font-normal"
        disabled={disabled}
        onValueChange={(value) => {
          if (!disabled) chooseOnceMode(value as OnceMode);
        }}
        value={onceMode}
      >
        {ONCE_WHENS.map(([value, label]) => (
          <SelectItem key={value} value={value}>
            {t(label)}
          </SelectItem>
        ))}
      </Select>

      {onceMode === "date" ? (
        <input
          aria-label={t(m.date)}
          className="ui-field-control h-9 w-44 text-sm text-foreground"
          min={localDay()}
          onChange={(event) =>
            event.target.value &&
            update({ runAt: `${event.target.value}T${draft.time}` })
          }
          required
          type="date"
          value={day}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        <div className="w-32 [&>div]:mt-0">
          <RoutineTimeField onChange={setTime} value={draft.time} />
        </div>
        {QUICK_HOURS.map((hour) => {
          const time = `${String(hour).padStart(2, "0")}:00`;
          return (
            <button
              aria-pressed={draft.time === time}
              className="select-pill"
              key={time}
              onClick={() => setTime(time)}
              type="button"
            >
              {formatHour(hour)}
            </button>
          );
        })}
      </div>

      {pastTimeHint ? (
        <p className="text-xs text-app-warning">{pastTimeHint}</p>
      ) : null}
    </div>
  );
}

export function EventWaitEditor({
  disabled,
  draft,
  normalizedRunKeyHint,
  update,
}: {
  disabled: boolean;
  draft: RoutineDraft;
  normalizedRunKeyHint: string | null;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const activeKinds = draft.waitEventKindsText
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const showConclusionFilter =
    draft.waitEventSource === "github" &&
    (activeKinds.includes("workflow_finished") ||
      Boolean(normalizedRunKeyHint) ||
      Boolean(draft.waitWorkflowConclusion));

  const kindPresets =
    draft.waitEventSource === "github"
      ? GITHUB_EVENT_KIND_PRESETS
      : draft.waitEventSource === "linear"
        ? LINEAR_EVENT_KIND_PRESETS
        : [];

  function toggleKindPreset(kind: string) {
    const exists = activeKinds.includes(kind);
    const next = exists
      ? activeKinds.filter((item) => item !== kind)
      : [...activeKinds, kind];
    update({
      waitEventKindsText: next.join(", "),
      ...(kind === "workflow_finished" && exists
        ? { waitWorkflowConclusion: "" }
        : {}),
    });
  }

  const keyPlaceholder =
    draft.waitEventSource === "github"
      ? t(m.waitEventKeyPlaceholderGithub)
      : draft.waitEventSource === "linear"
        ? t(m.waitEventKeyPlaceholderLinear)
        : draft.waitEventSource === "channel"
          ? t(m.waitEventKeyPlaceholderChannel)
          : t(m.waitEventKeyPlaceholderWebhook);

  const deadlinePresets: readonly (readonly [
    WaitDeadlinePreset,
    Message<string>,
  ])[] = [
    ["default", m.waitTimeoutDefault],
    ["2h", m.waitTimeout2h],
    ["24h", m.waitTimeout24h],
    ["7d", m.waitTimeout7d],
    ["custom", m.waitTimeoutCustom],
  ];

  const conclusionLabels: Record<WorkflowConclusion, Message<string>> = {
    failure: m.conclusionFailure,
    success: m.conclusionSuccess,
    cancelled: m.conclusionCancelled,
    timed_out: m.conclusionTimedOut,
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 text-xs">
        <span className="font-medium text-foreground">
          {t(m.waitEventSourceLabel)}
        </span>
        <Select
          aria-label={t(m.waitEventSourceLabel)}
          className="w-full font-normal"
          disabled={disabled}
          onValueChange={(value) =>
            update({
              waitEventSource: value,
              ...(value !== "github" ? { waitWorkflowConclusion: "" } : {}),
            })
          }
          value={draft.waitEventSource}
        >
          <SelectItem value="github">{t(m.eventSourceGithub)}</SelectItem>
          <SelectItem value="linear">{t(m.eventSourceLinear)}</SelectItem>
          <SelectItem value="webhook">{t(m.eventSourceWebhook)}</SelectItem>
          <SelectItem value="channel">{t(m.eventSourceChannel)}</SelectItem>
          {draft.waitEventSource &&
          !KNOWN_EDITABLE_WAIT_SOURCES.has(draft.waitEventSource) ? (
            <SelectItem value={draft.waitEventSource}>
              {draft.waitEventSource}
            </SelectItem>
          ) : null}
        </Select>
      </div>

      <div className="flex flex-col gap-1 text-xs">
        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">
            {t(m.waitEventKeyLabel)}
          </span>
          <input
            className={`${DIALOG_FIELD_CLASS} h-9 w-full font-mono text-xs`}
            maxLength={512}
            onChange={(event) => {
              const nextKey = event.target.value;
              const detectedRun =
                draft.waitEventSource === "github" &&
                Boolean(normalizeGitHubWorkflowRunKey(nextKey));
              update({
                waitEventKey: nextKey,
                ...(detectedRun && !activeKinds.includes("workflow_finished")
                  ? {
                      waitEventKindsText: [
                        ...activeKinds,
                        "workflow_finished",
                      ].join(", "),
                    }
                  : {}),
              });
            }}
            placeholder={keyPlaceholder}
            required
            type="text"
            value={draft.waitEventKey}
          />
        </label>
        {normalizedRunKeyHint ? (
          <span className="font-mono text-[11px] font-normal text-muted-foreground">
            {t(m.waitEventKeyNormalizedHint, { key: normalizedRunKeyHint })}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5 text-xs">
        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">
            {t(m.waitEventKindsLabel)}
          </span>
          <input
            className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full font-mono`}
            onChange={(event) =>
              update({ waitEventKindsText: event.target.value })
            }
            placeholder={t(m.waitEventKindsPlaceholder)}
            type="text"
            value={draft.waitEventKindsText}
          />
        </label>
        {kindPresets.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {kindPresets.map((kind) => (
              <button
                aria-pressed={activeKinds.includes(kind)}
                className="select-pill font-mono text-[11px]"
                key={kind}
                onClick={() => toggleKindPreset(kind)}
                type="button"
              >
                {kind}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {showConclusionFilter ? (
        <div className="flex flex-col gap-1.5 text-xs">
          <span className="font-medium text-foreground">
            {t(m.waitWorkflowConclusionLabel)}
          </span>
          <div className="flex flex-wrap gap-1.5">
            <button
              aria-pressed={draft.waitWorkflowConclusion === ""}
              className="select-pill"
              onClick={() => {
                if (
                  draft.waitWorkflowConclusion &&
                  !activeKinds.includes("workflow_finished")
                ) {
                  update({
                    waitEventKindsText: [
                      ...activeKinds,
                      "workflow_finished",
                    ].join(", "),
                    waitWorkflowConclusion: "",
                  });
                  return;
                }
                update({ waitWorkflowConclusion: "" });
              }}
              type="button"
            >
              {t(m.conclusionAny)}
            </button>
            {WORKFLOW_CONCLUSIONS.map((conclusion) => (
              <button
                aria-pressed={draft.waitWorkflowConclusion === conclusion}
                className="select-pill"
                key={conclusion}
                onClick={() =>
                  update({
                    waitWorkflowConclusion: conclusion,
                    ...(!activeKinds.includes("workflow_finished")
                      ? {
                          waitEventKindsText: [
                            ...activeKinds,
                            "workflow_finished",
                          ].join(", "),
                        }
                      : {}),
                  })
                }
                type="button"
              >
                {t(conclusionLabels[conclusion])}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5 text-xs">
        <span className="font-medium text-foreground">
          {t(m.waitTimeoutLabel)}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {deadlinePresets.map(([preset, label]) => (
            <button
              aria-pressed={draft.waitDeadlinePreset === preset}
              className="select-pill"
              key={preset}
              onClick={() =>
                update({
                  waitDeadlinePreset: preset,
                  ...(preset === "custom" && !draft.runAt
                    ? {
                        runAt: localDateTime(
                          new Date(Date.now() + 24 * 60 * 60 * 1000),
                        ),
                      }
                    : {}),
                })
              }
              type="button"
            >
              {t(label)}
            </button>
          ))}
        </div>
        {draft.waitDeadlinePreset === "custom" ? (
          <input
            aria-label={t(m.waitTimeoutLabel)}
            className="ui-field-control h-9 w-56 text-xs text-foreground"
            onChange={(event) => update({ runAt: event.target.value })}
            required
            type="datetime-local"
            value={draft.runAt}
          />
        ) : null}
      </div>
    </div>
  );
}

export function WatchPrEditor({
  disabled,
  draft,
  isEditing = false,
  normalizedPrPreview,
  update,
}: {
  disabled: boolean;
  draft: RoutineDraft;
  isEditing?: boolean;
  normalizedPrPreview: string | null;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const durationPresets: readonly (readonly [
    WatchPrDurationPreset,
    Message<string>,
  ])[] = [
    ["2h", m.waitTimeout2h],
    ["6h", m.waitTimeout6h],
    ["24h", m.waitTimeout24h],
    ["7d", m.waitTimeout7d],
    ["custom", m.waitTimeoutCustom],
  ];

  return (
    <div className="flex flex-col gap-3">
      {isEditing ? (
        <p className="rounded-md border border-border bg-app-surface-soft px-2.5 py-1.5 text-[11px] leading-4 text-muted-foreground">
          {t(m.watchPrEditLockedHint)}
        </p>
      ) : null}

      <div className="flex flex-col gap-1 text-xs">
        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">
            {t(m.watchPrLabel)}
          </span>
          <input
            className={`${DIALOG_FIELD_CLASS} h-9 w-full font-mono text-xs disabled:cursor-not-allowed disabled:opacity-60`}
            disabled={disabled || isEditing}
            maxLength={512}
            onChange={(event) => {
              if (!isEditing) update({ watchPr: event.target.value });
            }}
            placeholder={t(m.watchPrPlaceholder)}
            readOnly={isEditing}
            required
            type="text"
            value={draft.watchPr}
          />
        </label>
        {normalizedPrPreview ? (
          <span className="font-mono text-[11px] font-normal text-muted-foreground">
            {t(m.waitEventKeyNormalizedHint, { key: normalizedPrPreview })}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5 text-xs">
        <span className="font-medium text-foreground">
          {t(m.watchPrTimeoutLabel)}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {durationPresets.map(([preset, label]) => (
            <button
              aria-pressed={draft.watchPrDurationPreset === preset}
              className="select-pill"
              key={preset}
              onClick={() =>
                update({
                  watchPrDurationPreset: preset,
                  ...(preset === "custom" && !draft.runAt
                    ? {
                        runAt: localDateTime(
                          new Date(Date.now() + 24 * 60 * 60 * 1000),
                        ),
                      }
                    : {}),
                })
              }
              type="button"
            >
              {t(label)}
            </button>
          ))}
        </div>
        {draft.watchPrDurationPreset === "custom" ? (
          <input
            aria-label={t(m.watchPrTimeoutLabel)}
            className="ui-field-control h-9 w-56 text-xs text-foreground"
            onChange={(event) => update({ runAt: event.target.value })}
            required
            type="datetime-local"
            value={draft.runAt}
          />
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5 text-xs">
        <span className="font-medium text-foreground">
          {t(m.watchPrMaxAttemptsLabel)}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {([1, 2, 3] as const).map((count) => (
            <button
              aria-pressed={draft.watchPrMaxAttempts === count}
              className="select-pill tabular-nums disabled:cursor-not-allowed disabled:opacity-60"
              disabled={disabled || isEditing}
              key={count}
              onClick={() => {
                if (!isEditing) update({ watchPrMaxAttempts: count });
              }}
              type="button"
            >
              {t(m.watchPrAttemptsCount, { count })}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function formatExternalResultsToOptionLabel(
  mode: string,
  target: string | null | undefined,
  t: ReturnType<typeof useT>,
): string {
  if (mode === "external_channel") {
    const safe = sanitizeExternalTargetDisplay(target, "external_channel");
    return safe
      ? t(m.resultsToExternalChannelTarget, { target: safe })
      : t(m.resultsToExternalChannel);
  }
  if (mode === "linear_issue") {
    const safe = sanitizeExternalTargetDisplay(target, "linear_issue");
    return safe
      ? t(m.resultsToLinearIssueTarget, { target: safe })
      : t(m.resultsToLinearIssue);
  }
  return mode;
}

export function RoutineWorkItemSelector({
  busy,
  noneOption,
  onSearchChange,
  onSelectWorkItem,
  tenantId,
  workItemId,
  workItemSearch,
  workItems,
}: {
  busy: boolean;
  noneOption: string;
  onSearchChange: (value: string) => void;
  onSelectWorkItem: (workItemId: string) => void;
  tenantId?: string;
  workItemId: string;
  workItemSearch: string;
  workItems: readonly TeamHubWorkItem[];
}) {
  const t = useT();
  if (!tenantId && !workItemId) {
    return null;
  }
  return (
    <div className="flex flex-col gap-1.5 text-xs">
      <span className="font-medium text-foreground">{t(m.workItemLabel)}</span>
      {tenantId ? (
        <input
          aria-label={t(m.workItemSearchPlaceholder)}
          className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-full`}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder={t(m.workItemSearchPlaceholder)}
          type="search"
          value={workItemSearch}
        />
      ) : null}
      <Select
        aria-label={t(m.workItemLabel)}
        className="h-8 w-full text-xs font-normal"
        disabled={busy}
        onValueChange={(value) =>
          onSelectWorkItem(value === noneOption ? "" : value)
        }
        value={workItemId || noneOption}
      >
        <SelectItem value={noneOption}>{t(m.workItemNone)}</SelectItem>
        {workItems.map((item) => (
          <SelectItem key={item.id} value={item.id}>
            #{item.number} {item.title}
          </SelectItem>
        ))}
        {workItemId && !workItems.some((item) => item.id === workItemId) ? (
          <SelectItem value={workItemId}>
            {t(m.workItemCurrentFallback, { id: workItemId })}
          </SelectItem>
        ) : null}
      </Select>
    </div>
  );
}
