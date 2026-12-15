import "@/app/network-activity.css";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import { useT } from "@/i18n/use-translation";
import { histogram, offDevice, type FlowGroup } from "./network-activity";
import { label, Transfer } from "./network-activity-shared";
import { networkMessages as m } from "./network-activity.messages";

const colors = {
  local: "var(--telemetry-ok)",
  lan: "var(--telemetry-kv)",
  internet: "var(--telemetry-apps)",
  blocked: "var(--telemetry-bad)",
  unknown: "hsl(var(--town-muted-foreground))",
  proxy: "hsl(var(--town-muted-foreground))",
};
export function flowColor(boundary: string) {
  return Object.hasOwn(colors, boundary)
    ? colors[boundary as keyof typeof colors]
    : colors.unknown;
}

function Branch({ group, paused }: { group: FlowGroup; paused: boolean }) {
  const t = useT();
  const { event, active } = group;
  const uncertain = event.boundary === "unknown";
  const blocked = event.boundary === "blocked";
  const moving = !blocked && !uncertain && Boolean(active.up || active.down);
  return (
    <span className="network-branch" data-crossing={offDevice(event)}>
      <svg
        className="size-full"
        aria-hidden="true"
        viewBox="0 0 100 40"
        preserveAspectRatio="none"
        fill="none"
      >
        <path
          d="M0 30 C45 30 55 10 100 10"
          stroke="currentColor"
          strokeWidth={moving ? 2.5 : 1.4}
          vectorEffect="non-scaling-stroke"
          opacity={moving ? 1 : 0.52}
          strokeDasharray={uncertain ? "3 4" : undefined}
        />
      </svg>
      {moving &&
        (["up", "down"] as const).map((direction) => {
          const bytes = active[direction];
          if (!bytes) return null;
          const size = Math.min(12, 5 + Math.log2(1 + bytes) / 2);
          return (
            <span key={direction} data-direction={direction}>
              <span
                className="network-direction"
                title={t(direction === "up" ? m.activeSend : m.receiving)}
              >
                <span className="sr-only">
                  {t(m.lastSecond)} ·{" "}
                  {t(direction === "up" ? m.sent : m.received)}
                </span>
                <span aria-hidden="true">{direction === "up" ? "→" : "←"}</span>
              </span>
              {!paused && (
                <span
                  key={event.at}
                  aria-hidden="true"
                  className="network-pulse"
                  style={{ width: size, height: size }}
                />
              )}
            </span>
          );
        })}
    </span>
  );
}

function Lane({
  group,
  paused,
  selected,
  select,
}: {
  group: FlowGroup;
  paused: boolean;
  selected: boolean;
  select: () => void;
}) {
  const t = useT();
  const { event: e, usage, count } = group;
  const proxy = e.boundary === "proxy";
  const blocked = e.boundary === "blocked";
  const identity = group.current
    ? t(m.turn)
    : e.turn
      ? t(m.run, { id: e.turn.slice(-8) })
      : e.room
        ? t(m.room, { id: e.room.slice(-7) })
        : e.source === "download" || e.source === "update"
          ? t(m.background)
          : t(m.other);
  const unknown = e.boundary === "unknown";
  return (
    <button
      type="button"
      className="network-row focus-visible:ring-2 focus-visible:ring-ring"
      style={{ color: flowColor(e.boundary) }}
      aria-pressed={selected}
      onClick={select}
      data-boundary={e.boundary}
      data-voice-risk={blocked ? "never" : undefined}
    >
      <span className="network-source rounded-lg border border-border bg-background px-2.5 py-1.5 text-foreground">
        <span className="block font-medium">{t(label(e.source))}</span>
        <span className="block text-muted-foreground">
          {identity} ·{" "}
          {count === 1 ? t(m.oneRequest) : t(m.requestCount, { count })}
        </span>
      </span>
      <Branch group={group} paused={paused} />
      <span className="network-end">
        <span className="flex flex-wrap items-center gap-x-1.5 font-medium">
          {proxy || unknown ? (
            <span className="network-question">?</span>
          ) : (
            <span
              aria-hidden="true"
              className={
                blocked ? "network-halt" : "size-2 rounded-full bg-current"
              }
            />
          )}
          {t(label(e.boundary))}
          {e.target !== "…" && !proxy && !unknown && (
            <span className="text-muted-foreground font-normal break-all">
              {e.target}
            </span>
          )}
        </span>
        {proxy && <span className="network-next">{t(m.nextHop)}</span>}
        {unknown && <span className="block">{t(m.noPeer)}</span>}
        {offDevice(e) && e.kind === "unknown" && (
          <span className="block">{t(m.unknownContent)}</span>
        )}
        <span className="block text-muted-foreground">
          {blocked ? (
            t(m.noSend)
          ) : usage.up || usage.down ? (
            <Transfer {...usage} />
          ) : (
            t(m.idle)
          )}
        </span>
      </span>
    </button>
  );
}

export function Flow({
  groups,
  paused,
  select,
  selected,
}: {
  groups: FlowGroup[];
  paused: boolean;
  select: (id: string) => void;
  selected?: string;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  if (!groups.length)
    return (
      <p className="rounded-xl border border-border bg-card p-4 text-muted-foreground">
        {t(m.empty)}
      </p>
    );
  const shown = groups.filter(
    (g, i) =>
      i < 7 ||
      g.key === selected ||
      (g.priority < 5 && (g.active.up || g.active.down)),
  );
  const hidden = groups.length - shown.length;
  return (
    <section
      aria-label={t(m.flow)}
      className="rounded-xl border border-border bg-card p-2"
    >
      <div className="network-graph">
        <div className="network-boundary text-muted-foreground">
          <span className="bg-card px-2">{t(m.boundary)}</span>
        </div>
        {(expanded ? groups : shown).map((group) => (
          <Lane
            key={group.key}
            group={group}
            paused={paused}
            selected={group.key === selected}
            select={() => select(group.key)}
          />
        ))}
      </div>
      {hidden > 0 && (
        <Button
          tone="ghost"
          size="compact"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t(m.less) : t(m.more, { count: hidden })}
        </Button>
      )}
    </section>
  );
}

export function Timeline({
  events,
  end,
  offset,
  clock,
  seek,
  disabled,
}: {
  events: ActivityEvent[];
  end: number;
  offset: number;
  clock: string;
  seek: (offset: number) => void;
  disabled: boolean;
}) {
  const t = useT();
  const bins = histogram(events, end);
  const max = Math.max(1, ...bins.flatMap((b) => [b.up, b.down]));
  const height = (n: number) =>
    n ? Math.max(3, Math.round((18 * Math.log1p(n)) / Math.log1p(max))) : 0;
  return (
    <div className="min-w-36 flex-1">
      <div className="relative flex h-11 items-center gap-px">
        {bins.map(({ up, down }, i) => (
          <span
            key={i}
            aria-hidden="true"
            className="relative h-full flex-1 border-b border-border"
          >
            <span
              className="absolute inset-x-0 bottom-1/2 rounded-t-sm"
              style={{
                height: height(up),
                background: "var(--telemetry-apps)",
              }}
            />
            <span
              className="absolute inset-x-0 top-1/2 rounded-b-sm"
              style={{
                height: height(down),
                background: "var(--telemetry-kv)",
              }}
            />
          </span>
        ))}
        <span
          className="absolute inset-y-0 border-l border-foreground"
          style={{ left: 100 - (offset * 100) / 60 + "%" }}
        />
        <input
          aria-label={t(m.scrub)}
          aria-valuetext={clock}
          className="network-scrub absolute inset-0 h-full w-full cursor-ew-resize focus-visible:ring-2 focus-visible:ring-ring"
          type="range"
          min={-60}
          max={0}
          value={-offset}
          disabled={disabled}
          onChange={(e) => seek(-Number(e.target.value))}
        />
      </div>
      <div className="flex flex-wrap justify-between gap-x-2 text-muted-foreground">
        <span>{t(m.timeline)}</span>
        <span>
          <span style={{ color: "var(--telemetry-apps)" }}>↑</span> {t(m.sent)}{" "}
          <span style={{ color: "var(--telemetry-kv)" }}>↓</span>{" "}
          {t(m.received)}
        </span>
      </div>
    </div>
  );
}
