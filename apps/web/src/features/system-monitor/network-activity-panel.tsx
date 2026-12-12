import { useState } from "react";
import { useLocation } from "react-router";
import { Button } from "@/components/ui/button";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import {
  activityWindow,
  boundaries,
  byteLabel,
  requests,
  totals,
  useActivity,
  type Boundary,
  type Selection,
} from "./network-activity";
import { Approval, label, Transfer } from "./network-activity-shared";
import { networkMessages as m } from "./network-activity.messages";
import "./network-activity.css";

const colors = {
  local: "var(--telemetry-ok)",
  lan: "var(--telemetry-kv)",
  internet: "var(--telemetry-apps)",
  blocked: "var(--telemetry-bad)",
  unknown: "hsl(var(--town-muted-foreground))",
};
function clock(at: number) {
  return new Date(at).toLocaleTimeString(formatLocale(), { hour12: false });
}
function Pulse({
  events,
  path,
  reverse,
  at,
}: {
  events: ActivityEvent[];
  path: string;
  reverse: boolean;
  at: number;
}) {
  const recent = events.filter(
    (e) => e.at > at - 1000 && (reverse ? e.received : e.sent) > 0,
  );
  const newest = recent.at(-1);
  if (!newest) return null;
  const amount = totals(recent);
  return (
    <path
      key={newest.at}
      className={reverse ? "network-pulse network-in" : "network-pulse"}
      d={path}
      stroke="currentColor"
      strokeLinecap="round"
      pathLength={100}
      strokeDasharray="0.1 101"
      strokeWidth={Math.min(
        10,
        3 + Math.log2(1 + (reverse ? amount.down : amount.up)) / 3,
      )}
    />
  );
}
function Flow({
  events,
  at,
  paused,
  select,
  selected,
}: {
  events: ActivityEvent[];
  at: number;
  paused: boolean;
  select: (b: Boundary) => void;
  selected: Boundary | undefined;
}) {
  const t = useT();
  return (
    <section
      aria-label={t(m.flow)}
      className="network-graph rounded-xl border border-border bg-card"
    >
      <div className="network-boundary text-muted-foreground">
        <span className="bg-card px-2">{t(m.boundary)}</span>
      </div>
      {boundaries.map((b) => {
        const lane = events.filter((e) => e.boundary === b);
        const latest = lane.at(-1);
        const usage = totals(lane);
        const stop = b === "local" || b === "blocked";
        const path = stop
          ? "M0 28 C14 28 14 20 29 20"
          : "M0 28 C36 28 58 12 100 12";
        const sources = [...new Set(lane.map((e) => t(label(e.source))))];
        return (
          <button
            type="button"
            key={b}
            aria-pressed={selected === b}
            disabled={!lane.length}
            className="network-row focus-visible:ring-2 focus-visible:ring-ring"
            style={{ color: colors[b] }}
            onClick={() => select(b)}
          >
            <span className="network-source rounded-lg border border-border bg-background px-2.5 py-2 text-left text-foreground">
              <span className="block truncate font-medium">
                {sources.join(" · ") || t(m.device)}
              </span>
              <span className="block truncate text-muted-foreground">
                {latest
                  ? t(m.requestCount, { count: requests(lane).length })
                  : t(m.idle)}
              </span>
            </span>
            <svg
              className="network-branch"
              aria-hidden="true"
              viewBox="0 0 100 40"
              preserveAspectRatio="none"
              fill="none"
            >
              <path
                d={path}
                stroke="currentColor"
                strokeWidth={latest ? 1.8 : 1}
                vectorEffect="non-scaling-stroke"
                opacity={latest ? 0.8 : 0.23}
                strokeDasharray={b === "unknown" ? "4 4" : undefined}
              />
              {!paused && latest && b !== "blocked" && (
                <>
                  <Pulse events={lane} path={path} at={at} reverse={false} />
                  <Pulse events={lane} path={path} at={at} reverse />
                </>
              )}
            </svg>
            <span className={stop ? "network-end network-stop" : "network-end"}>
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span
                  className="network-dot"
                  style={{ background: colors[b] }}
                />
                {b === "unknown" ? "? " : ""}
                {t(m[b])}
              </span>
              <span className="block text-muted-foreground">
                {latest ? (
                  b === "blocked" ? (
                    "↑ 0 B"
                  ) : (
                    <Transfer {...usage} />
                  )
                ) : (
                  "—"
                )}
              </span>
            </span>
            {b !== "blocked" && latest && (
              <span
                className={
                  stop
                    ? "network-direction network-local-arrow"
                    : "network-direction"
                }
                aria-hidden="true"
              >
                {usage.up && usage.down
                  ? "⇄"
                  : usage.up
                    ? "→"
                    : usage.down
                      ? "←"
                      : "?"}
              </span>
            )}
          </button>
        );
      })}
    </section>
  );
}
function Detail({ event: e }: { event: ActivityEvent }) {
  const t = useT();
  return (
    <details className="py-1">
      <summary className="cursor-pointer rounded-lg px-1 py-2 hover:bg-muted/40">
        <span className="ml-1 inline-flex w-[calc(100%-2rem)] flex-wrap items-center justify-between gap-2 align-middle">
          <span className="flex flex-wrap items-center gap-2">
            <time className="text-muted-foreground tabular-nums">
              {clock(e.at)}
            </time>
            <span className="font-medium">{t(label(e.source))}</span>
            <span className="text-muted-foreground">
              {e.room
                ? t(m.room, { id: e.room.slice(-7) })
                : e.source === "update" || e.source === "download"
                  ? t(m.background)
                  : t(m.other)}
            </span>
            <span style={{ color: colors[e.boundary as Boundary] }}>
              {t(label(e.boundary))}
            </span>
          </span>
          <Transfer {...totals([e])} />
        </span>
      </summary>
      <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/40 p-3 sm:grid-cols-4">
        {[
          [t(m.source), t(label(e.source))],
          [t(m.target), e.target],
          [t(m.type), t(label(e.kind))],
          [t(m.result), t(label(e.state))],
          [t(m.sent), e.state === "blocked" ? "0 B" : byteLabel(e.sent)],
          [t(m.received), byteLabel(e.received)],
          [t(m.evidence), e.estimated ? t(m.estimate) : t(m.measured)],
          [t(m.turn), e.turn ? t(m.run, { id: e.turn.slice(-8) }) : "—"],
        ].map(([key, value]) => (
          <div key={key}>
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
export default function NetworkActivityPanel({
  client,
  tenantId,
}: {
  client: TeamHubClient;
  tenantId: string;
}) {
  const t = useT();
  const activity = useActivity(client, tenantId);
  const { query, control, local } = activity;
  const live = query.data;
  const state = useLocation().state as
    | (Selection & { turnOnly?: boolean })
    | null;
  const [turnOnly, setTurn] = useState(Boolean(state?.turnOnly));
  const [outside, setOutside] = useState(false);
  const [paused, setPaused] = useState<typeof live>();
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Boundary>();
  const data = paused ?? live;
  const at = (data?.at ?? Date.now()) - offset * 1000;
  const current = data?.events
    .slice()
    .reverse()
    .find((e) => e.turn && e.room);
  const selection = state?.room
    ? state
    : { room: current?.room, turn: current?.turn };
  const { filtered, global, rate } = activityWindow(
    data?.events ?? [],
    at,
    selection,
    turnOnly,
    outside,
  );
  const rows = requests(
    filtered.filter((e) => !selected || e.boundary === selected),
  );
  const server = live?.server;
  const reset = () => {
    setPaused(undefined);
    setOffset(0);
  };
  const choose = (only: boolean) => {
    setTurn(only);
    setSelected(undefined);
  };
  return (
    <div
      className="min-w-0 space-y-4 text-xs text-foreground"
      data-testid="network-activity"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-medium">{t(m.title)}</h1>
        <span className="text-muted-foreground">
          {t(m.device)} ·{" "}
          {t(!local ? m.remote : live?.interrupted ? m.interrupted : m.partial)}
        </span>
      </div>
      {server?.pending.map((e) => (
        <Approval key={e.id} activity={activity} request={e} />
      ))}
      <div className="grid grid-cols-2 gap-2 sm:gap-3">
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-muted-foreground">
            {t(m.known)} · {t(m.window)}
          </div>
          <div className="mt-2 text-sm font-medium sm:text-lg">
            {global.up || global.down ? <Transfer {...global} /> : t(m.unknown)}
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-muted-foreground">{t(m.speed)}</div>
          <div className="mt-2 text-sm font-medium sm:text-lg">
            {rate.up || rate.down ? (
              <>
                <Transfer {...rate} />
                /s
              </>
            ) : (
              t(m.unknown)
            )}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="compact"
          tone={!turnOnly ? "primary" : "secondary"}
          aria-pressed={!turnOnly}
          onClick={() => choose(false)}
        >
          {t(m.all)}
        </Button>
        <Button
          size="compact"
          tone={turnOnly ? "primary" : "secondary"}
          aria-pressed={turnOnly}
          onClick={() => choose(true)}
        >
          {t(m.turn)}
        </Button>
        <label className="ml-auto inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={outside}
            onChange={(e) => {
              setOutside(e.target.checked);
              setSelected(undefined);
            }}
          />
          {t(m.scope)}
        </label>
      </div>
      <Flow
        at={at}
        events={filtered}
        paused={Boolean(paused)}
        selected={selected}
        select={(b) => setSelected(selected === b ? undefined : b)}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="compact"
          disabled={!live}
          onClick={() => (paused ? reset() : setPaused(live))}
        >
          {t(paused ? m.resume : m.pause)}
        </Button>
        <span className="text-muted-foreground">
          {t(paused ? m.paused : m.live)}
        </span>
        <input
          aria-label={t(m.scrub)}
          className="min-w-20 flex-1"
          type="range"
          min={-60}
          max={0}
          value={-offset}
          disabled={!live}
          onChange={(e) => {
            setPaused(data);
            setOffset(-Number(e.target.value));
          }}
        />
        <time className="tabular-nums">{clock(at)}</time>
      </div>
      <section className="rounded-xl border border-border bg-card px-3 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">
            {t(m.details)} · {rows.length}
          </h2>
          {selected && (
            <Button size="compact" onClick={() => setSelected(undefined)}>
              {t(m[selected])} ×
            </Button>
          )}
          <Button
            tone="ghost"
            size="compact"
            disabled={control.isPending}
            onClick={() => {
              reset();
              control.mutate({ action: "clear" });
            }}
          >
            {t(m.clear)}
          </Button>
        </div>
        <div className="mt-1 max-h-72 divide-y divide-border overflow-auto">
          {rows.length ? (
            rows.map((e) => <Detail key={e.id} event={e} />)
          ) : (
            <p className="py-4 text-muted-foreground">{t(m.empty)}</p>
          )}
        </div>
      </section>
      <section className="space-y-2 rounded-xl border border-border bg-card p-4">
        <h2 className="text-sm font-medium">{t(m.coverage)}</h2>
        {server && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              disabled={control.isPending}
              checked={server.confirm}
              onChange={(e) =>
                control.mutate({
                  action: e.target.checked ? "enable" : "disable",
                })
              }
            />
            {t(m.confirm)}
          </label>
        )}
        {control.isError && <p role="alert">{t(m.failedAction)}</p>}
        <p className="text-muted-foreground">{t(m.readOnly)}</p>
        <dl className="space-y-1.5 py-2">
          {(
            [
              [m.controlled, Boolean(server)],
              [m.browser, true],
              [m.server, Boolean(server)],
              [m.shell, live?.shell],
              [m.daemon, live?.daemon],
              [m.blind, false],
            ] as const
          ).map(([name, available]) => (
            <div key={t(name)} className="flex justify-between gap-3">
              <dt>{t(name)}</dt>
              <dd className="shrink-0 text-muted-foreground">
                {t(
                  available
                    ? name === m.controlled
                      ? m.connected
                      : m.partial
                    : m.missing,
                )}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-muted-foreground">{t(m.method)}</p>
        <p className="text-muted-foreground">{t(m.retention)}</p>
      </section>
    </div>
  );
}
