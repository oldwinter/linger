import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubRoutineBacktest,
  TeamHubRoutineCadence,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useTranslation, useT } from "@/i18n/use-translation";

import { backtestMessages as m } from "./routine-backtest.messages";
import {
  type AutomationEditorMode,
  browserTimeZone,
  localDateTime,
} from "./routine-cadence";
import { getEventSourceSpec } from "./routine-event-rules";

interface Props {
  client: TeamHubClient;
  routine: TeamHubScheduledRoutine;
  draft: TeamHubRoutineCadence | null;
  instruction: string;
  disabled: boolean;
}

const day = 86_400_000;
type Item = TeamHubRoutineBacktest["items"][number];
const filters = [
  "all",
  "added",
  "missed",
  "duplicate",
  "unknown",
  "both",
  "neither",
] as const;
type Filter = (typeof filters)[number];

function hit(decision: Item["saved"]) {
  return decision.reason === "match" || decision.reason === "due";
}
function outcome(item: Item): Filter {
  if (item.duplicate_of) return "duplicate";
  if (item.saved.reason === "incomplete" || item.draft.reason === "incomplete")
    return "unknown";
  if (hit(item.saved)) return hit(item.draft) ? "both" : "missed";
  return hit(item.draft) ? "added" : "neither";
}
function explanation(t: Translate, decision: Item["saved"]) {
  const reason = t(m[decision.reason] ?? m.incomplete);
  return decision.rule ? t(m.rule, { index: decision.rule, reason }) : reason;
}

function sourceLabel(t: Translate, source: string, event?: string) {
  if (source === "schedule") return t(m.slot);
  const spec = getEventSourceSpec(source);
  const label = spec ? t(spec.label) : t(m.channel);
  const kind = spec?.events.find((opt) => opt.event === event);
  return kind
    ? t(m.sourceEvent, { source: label, event: t(kind.label) })
    : label;
}

function Results({
  result,
  schedule,
  zones,
}: {
  result: TeamHubRoutineBacktest;
  schedule: boolean;
  zones: string[];
}) {
  const { language, t } = useTranslation();
  const [filter, setFilter] = useState<Filter>("all");
  const [shown, setShown] = useState(15);
  const rows = result.items.map((item, index) => ({
    item,
    index: index + 1,
    status: outcome(item),
  }));
  const visible =
    filter === "all" ? rows : rows.filter((row) => row.status === filter);
  const unique = result.items.filter((item) => !item.duplicate_of);
  const saved = unique.filter((item) => hit(item.saved)).length;
  const draft = unique.filter((item) => hit(item.draft)).length;
  const formatters = zones.map((timeZone) => {
    try {
      return new Intl.DateTimeFormat(formatLocale(language), {
        timeZone,
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName: "shortOffset",
      });
    } catch {
      // TeamHub may have newer time zone data than the device.
      return null;
    }
  });
  return (
    <div className="space-y-2">
      <div className="space-y-1 text-muted-foreground" role="status">
        {schedule ? (
          <p>{t(m.recorded, { count: result.scheduled_runs })}</p>
        ) : null}
        {result.truncated ? (
          <p className="font-medium text-foreground">{t(m.truncated)}</p>
        ) : null}
        {rows.length === 0 ? (
          <p>{t(schedule ? m.noSlots : m.noHistory)}</p>
        ) : (
          <>
            <p className="font-medium tabular-nums text-foreground">
              {t(m.totals, { saved, draft })}
            </p>
            {!saved &&
            !draft &&
            !rows.some((row) => row.status === "unknown") ? (
              <p>{t(m.noMatches)}</p>
            ) : null}
            {result.missing_sources.length ? (
              <p>
                {t(m.missing, {
                  sources: new Intl.ListFormat(formatLocale(language)).format(
                    result.missing_sources.map((source) =>
                      sourceLabel(t, source),
                    ),
                  ),
                })}
              </p>
            ) : null}
          </>
        )}
      </div>
      {rows.length ? (
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label={t(m.filter)}
        >
          {filters.map((name) => {
            const count =
              name === "all"
                ? rows.length
                : rows.filter((row) => row.status === name).length;
            return count ? (
              <button
                type="button"
                key={name}
                className="select-pill"
                aria-pressed={name === filter}
                onClick={() => {
                  setFilter(name);
                  setShown(15);
                }}
              >
                {t(m.count, { label: t(m[name]), count })}
              </button>
            ) : null;
          })}
        </div>
      ) : null}
      <ol className="divide-y divide-border">
        {visible.slice(0, shown).map(({ item, index, status }) => (
          <li key={index} className="space-y-1 py-2 wrap-anywhere">
            <p className="font-medium text-foreground">
              {t(m.row, {
                index,
                source: sourceLabel(t, item.source, item.event),
                status: t(m[status]),
              })}
            </p>
            <time
              className="block tabular-nums text-muted-foreground"
              dateTime={item.at}
            >
              {formatters.map((formatter, i) => (
                <span className="block" key={zones[i]}>
                  {formatter?.format(new Date(item.at)) ?? item.at} · {zones[i]}
                </span>
              ))}
            </time>
            {item.duplicate_of ? (
              <p>{t(m.original, { index: item.duplicate_of })}</p>
            ) : null}
            <p>{t(m.saved, { reason: explanation(t, item.saved) })}</p>
            <p>{t(m.draft, { reason: explanation(t, item.draft) })}</p>
          </li>
        ))}
      </ol>
      {shown < visible.length ? (
        <Button size="compact" onClick={() => setShown((n) => n + 15)}>
          {t(m.more)}
        </Button>
      ) : null}
    </div>
  );
}

function Comparison({
  client,
  routine,
  draft,
  instruction,
  disabled,
  start,
  end,
}: { start: string; end: string } & Props) {
  const t = useT();
  const instance = useId();
  const [run, setRun] = useState(0);
  const from = new Date(start);
  const until = new Date(end);
  const valid =
    !!start &&
    !!end &&
    localDateTime(from) === start &&
    localDateTime(until) === end &&
    from < until &&
    until.getTime() - from.getTime() <= 31 * day &&
    until <= new Date();
  const schedule =
    routine.cadence.kind !== "event_listener" &&
    routine.cadence.kind !== "once_wait";
  // An explicit comparison lives only in this editor. Unmounting the query
  // aborts its fetch on cancel, draft changes, range changes or dialog close.
  const query = useQuery({
    queryKey: ["routine-backtest", routine.id, routine.revision, instance, run],
    enabled: run > 0 && !!draft && valid,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => {
      if (!draft) throw new Error(t(m.invalidDraft));
      return teamHubData(
        client.api.POST("/v0/routines/{routineId}/backtest", {
          params: { path: { routineId: routine.id } },
          signal,
          body: {
            expected_revision: routine.revision,
            draft,
            start: from.toISOString(),
            end: until.toISOString(),
            ...(draft.kind === "once_wait"
              ? { wait_instruction: instruction }
              : {}),
          },
        }),
      );
    },
  });
  const error = query.error;
  const waiting = run > 0 && query.isPending;
  const zones =
    schedule && draft
      ? [...new Set([routine.cadence.timezone, draft.timezone])]
      : [browserTimeZone()];
  return (
    <>
      {!draft || !valid ? (
        <p role="alert">{t(!draft ? m.invalidDraft : m.invalid)}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {waiting ? (
          <>
            <span role="status">{t(m.loading)}</span>
            <Button size="compact" onClick={() => setRun(0)}>
              {t(m.cancel)}
            </Button>
          </>
        ) : (
          <Button
            disabled={!draft || !valid || disabled}
            size="compact"
            onClick={() => setRun((n) => n + 1)}
          >
            {t(error ? m.retry : m.compare)}
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-destructive">
          {error instanceof TeamHubError
            ? error.code === "CONFLICT"
              ? t(m.conflict)
              : error.status === 403
                ? t(m.forbidden)
                : error.message
            : t(m.failed)}
        </p>
      ) : null}
      {query.data ? (
        <Results
          key={run}
          schedule={schedule}
          result={query.data}
          zones={zones}
        />
      ) : null}
    </>
  );
}

export function RoutineBacktest({
  routine,
  mode,
  ...props
}: Omit<Props, "routine"> & {
  routine?: TeamHubScheduledRoutine;
  mode: AutomationEditorMode;
}) {
  if (
    !routine ||
    (routine.cadence.kind === "once_wait") !== (mode === "once_wait")
  ) {
    return null;
  }
  return (
    <BacktestPanel
      key={JSON.stringify([routine.id, routine.revision])}
      routine={routine}
      {...props}
    />
  );
}

function BacktestPanel(props: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [start, setStart] = useState(() =>
    localDateTime(new Date(Date.now() - 7 * day)),
  );
  const [end, setEnd] = useState(() => localDateTime(new Date()));
  const kind = props.routine.cadence.kind;
  const event = kind === "event_listener" || kind === "once_wait";
  return (
    <div className="min-w-0 rounded-lg border border-border/80 bg-app-surface-soft/50 text-xs text-foreground">
      <button
        type="button"
        ref={toggle}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full items-center gap-1.5 rounded-lg px-3 py-2 text-left font-medium hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={13} />
        {t(m.title)}
      </button>
      {open ? (
        <div
          id={id}
          className="space-y-3 border-t border-border/70 p-3 leading-relaxed"
        >
          <div className="space-y-1">
            <p className="font-medium">
              {t(m.revision, { revision: props.routine.revision })}
            </p>
            <p>{t(m.description)}</p>
            <p className="text-muted-foreground">
              {t(event ? m.events : m.schedule)}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["from", start, setStart],
                ["until", end, setEnd],
              ] as const
            ).map(([label, value, set]) => (
              <label
                key={label}
                className="flex min-w-0 flex-1 basis-44 flex-col gap-1"
              >
                {t(m[label])}
                <input
                  type="datetime-local"
                  form={id + "-range"}
                  className="ui-field-control h-8 w-full min-w-0 text-xs text-foreground"
                  value={value}
                  onChange={(e) => set(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.preventDefault();
                  }}
                />
              </label>
            ))}
          </div>
          <p className="text-muted-foreground">
            {t(m.zone, { zone: browserTimeZone() })}
          </p>
          <Comparison
            {...props}
            start={start}
            end={end}
            key={JSON.stringify([
              start,
              end,
              props.draft,
              kind === "once_wait" ? props.instruction : null,
            ])}
          />
          <Button
            size="compact"
            tone="ghost"
            onClick={() => {
              setOpen(false);
              toggle.current?.focus();
            }}
          >
            {t(m.edit)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
