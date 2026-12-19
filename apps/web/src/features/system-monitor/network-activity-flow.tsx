import "@/app/network-activity.css";
import {
  BubbleChatIcon,
  ComputerIcon,
  Globe02Icon,
  Layers01Icon,
  UnavailableIcon,
  CircleQuestionMarkIcon,
} from "@hugeicons/core-free-icons";
import { memo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import { useT } from "@/i18n/use-translation";
import {
  backgroundJob,
  byteLabel,
  histogram,
  inTurn,
  offDevice,
  sentLabel,
  stoppedBeforeSend,
  totals,
  type Selection,
  type FlowGroup,
} from "./network-activity";
import { boundaryCurve, curves, ticks } from "./network-activity-curves";
import { flowColor, identity, sourceIcon } from "./network-activity-format";
import { label, Transfer } from "./network-activity-shared";
import { networkMessages as m } from "./network-activity.messages";

function summaryTitle(
  turn: ActivityEvent[],
  all: ActivityEvent[],
  outside: ReturnType<typeof totals>,
) {
  const observed = turn.length ? turn : all;
  if (!all.length) return m.noRecords;
  if (observed.some((e) => e.boundary === "proxy")) return m.proxyTitle;
  if (observed.some((e) => e.boundary === "unknown")) return m.uncertainTitle;
  const model = turn.filter(
    (e) => e.source === "model" && (e.sent || e.received),
  );
  if (model.some(offDevice)) return m.remoteModelTitle;
  if (outside.up || outside.down) return m.turnOutsideTitle;
  if (turn.some(stoppedBeforeSend)) return m.blockedTitle;
  if (model.some((e) => e.boundary === "local")) return m.localModelTitle;
  return m.observationsTitle;
}

export const ActivitySummary = memo(function ActivitySummary({
  all,
  selection,
}: {
  all: ActivityEvent[];
  selection: Selection;
}) {
  const t = useT();
  const turn = all.filter((e) => inTurn(e, selection));
  const outside = totals(turn.filter(offDevice));
  const updates = totals(
    all.filter(
      (e) => backgroundJob(e) && e.source === "update" && offDevice(e),
    ),
  );
  const heading = summaryTitle(turn, all, outside);
  return (
    <div className="network-summary">
      <h2 className="text-base font-semibold sm:text-lg">{t(heading)}</h2>
      <p className="mt-1 text-muted-foreground">
        {outside.up
          ? t(m.turnUpload, { amount: sentLabel(outside) })
          : t(m.unconfirmedTurn)}{" "}
        {updates.up > 0 && t(m.updateUpload, { amount: sentLabel(updates) })}
      </p>
    </div>
  );
});

const Branch = memo(function Branch({
  group,
  paused,
  raised,
}: {
  group: FlowGroup;
  paused: boolean;
  raised: boolean;
}) {
  const { event: e, usage, active } = group;
  const crossing = offDevice(e);
  const proxy = e.boundary === "proxy";
  const path = raised
    ? curves.raised
    : crossing
      ? curves.crossing
      : proxy
        ? curves.hop
        : curves.local;
  const directed =
    (crossing || proxy || e.boundary === "local") && (usage.up || usage.down);
  return (
    <svg
      className="network-branch"
      data-crossing={crossing}
      viewBox="0 -80 1000 164"
      preserveAspectRatio="none"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      {directed ? (
        (["up", "down"] as const).map((direction) => {
          if (!usage[direction]) return null;
          const curve = path[direction];
          const moving = active[direction] > 0;
          return (
            <g key={direction} data-direction={moving ? direction : undefined}>
              {curve.lines && (
                <path
                  d={curve.lines}
                  className="network-strands"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              <path
                d={curve.path}
                className="network-guide"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-6 -4L0 0L-6 4"
                transform={curve.arrow}
                className="network-arrow"
                data-arrow={direction}
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={curve.path}
                className="network-hit"
                vectorEffect="non-scaling-stroke"
              />
              {moving && !paused && (
                <circle
                  key={e.at}
                  className="network-pulse"
                  r="3.4"
                  fill="currentColor"
                  style={{ offsetPath: `path("${curve.path}")` }}
                />
              )}
            </g>
          );
        })
      ) : (
        <path
          className="network-neutral"
          vectorEffect="non-scaling-stroke"
          d={crossing ? path.up.path : "M120 0H500"}
          strokeDasharray={e.boundary === "unknown" ? "3 6" : undefined}
        />
      )}
      {proxy && (
        <path
          className="network-tail"
          d="M535 0H616"
          strokeDasharray="4 6"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
});

interface Highlight {
  highlighted?: string;
  highlight: (key?: string) => void;
}
interface FlowProps extends Highlight {
  groups: FlowGroup[];
  paused: boolean;
  selected?: string;
  select: (key: string) => void;
  children: ReactNode;
}

function Lane({
  group,
  raised,
  paused,
  highlighted,
  highlight,
  selected,
  select,
}: Omit<FlowProps, "groups" | "children"> & {
  group: FlowGroup;
  raised: boolean;
}) {
  const t = useT();
  const { event: e, count, key, current, usage } = group;
  const localModel = e.boundary === "local" && e.source === "model";
  const proxy = e.boundary === "proxy";
  const blocked = stoppedBeforeSend(e);
  const owner = identity(e, current, t);
  const source = t(label(e.source));
  const destination = localModel ? t(m.localModel) : t(label(e.boundary));
  const countText =
    count === 1 ? t(m.oneRequest) : t(m.requestCount, { count });
  const peer =
    e.target === "…" || proxy || e.boundary === "unknown" ? "" : e.target;
  const endIcon = localModel
    ? Layers01Icon
    : blocked
      ? UnavailableIcon
      : e.boundary === "internet"
        ? Globe02Icon
        : proxy || e.boundary === "unknown"
          ? CircleQuestionMarkIcon
          : ComputerIcon;
  return (
    <button
      type="button"
      className="network-row"
      style={{ color: flowColor(e.boundary) }}
      aria-pressed={selected === key}
      aria-controls="network-requests"
      aria-label={[
        source,
        owner,
        countText,
        t(label(e.kind)),
        destination,
        peer,
        proxy && t(m.nextHop),
        blocked
          ? t(m.noSend)
          : (usage.estimate ? "≈ " : "") +
            t(m.pathBytes, {
              sent: byteLabel(usage.up),
              received: byteLabel(usage.down),
            }),
      ]
        .filter(Boolean)
        .join(" · ")}
      data-boundary={e.boundary}
      data-raised={raised}
      data-highlighted={highlighted === key}
      data-voice-risk={blocked ? "never" : undefined}
      onPointerEnter={() => highlight(key)}
      onPointerLeave={() => highlight()}
      onFocus={() => highlight(key)}
      onBlur={() => highlight()}
      onClick={() => select(key)}
    >
      <Branch group={group} paused={paused} raised={raised} />
      <span
        className="network-node network-source"
        title={source + " · " + owner}
      >
        <span className="network-core">
          <Icon
            icon={
              current && e.source === "model" ? BubbleChatIcon : sourceIcon(e)
            }
            size={20}
          />
        </span>
        <span className="network-label">
          {current && e.source === "model" ? owner : source}
        </span>
        <span className="network-caption">
          {current && e.source === "model" ? source : owner}
          {count > 1 && (
            <>
              {" "}
              · <span>{countText}</span>
            </>
          )}
        </span>
      </span>
      <span
        className="network-node network-end"
        title={proxy ? t(m.proxyHint) : peer || destination}
      >
        <span className="network-core">
          <Icon icon={endIcon} size={20} />
        </span>
        <span className="network-label">{destination}</span>
        <span className="network-caption">
          {blocked
            ? t(m.noSend)
            : proxy
              ? t(m.nextHop)
              : e.boundary === "unknown"
                ? t(m.noPeer)
                : offDevice(e) && e.kind === "unknown"
                  ? t(m.unknownContent)
                  : peer || t(label(e.kind))}
        </span>
      </span>
      {!blocked && (
        <span className="sr-only">
          {usage.up || usage.down ? <Transfer {...usage} /> : t(m.idle)}
        </span>
      )}
    </button>
  );
}

const previewLimit = 7;
const pageSize = 12;
export function Flow({ groups, children, ...interaction }: FlowProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(groups.length / pageSize) - 1);
  const index = expanded ? Math.min(page, lastPage) : 0;
  const shown = groups.slice(
    index * pageSize,
    index * pageSize + (expanded ? pageSize : previewLimit),
  );
  const active = groups.find((g) => g.key === interaction.highlighted);
  // Preview a folded path from its detail row without stealing a slot while paging.
  if (active && active.key !== interaction.selected && !shown.includes(active))
    shown[shown.length - 1] = active;
  return (
    <section className="network-graph" aria-label={t(m.flow)}>
      <div
        className="network-stage"
        data-dense={shown.length > 2}
        data-preview={active && shown.includes(active)}
      >
        <svg
          className="network-boundary"
          viewBox="0 0 1000 400"
          preserveAspectRatio="none"
          aria-hidden="true"
          stroke="currentColor"
          fill="none"
        >
          <path
            d={boundaryCurve + " L1000 400V0Z"}
            stroke="none"
            fill="currentColor"
            opacity=".04"
          />
          {[4, 9, 16, 26, 40, 60].map((gap, i) => (
            <path
              key={gap}
              d={boundaryCurve}
              transform={`translate(-${gap})`}
              vectorEffect="non-scaling-stroke"
              opacity={0.12 - i * 0.019}
            />
          ))}
          <path
            d={boundaryCurve}
            vectorEffect="non-scaling-stroke"
            opacity=".64"
          />
          <path d={ticks} vectorEffect="non-scaling-stroke" opacity=".42" />
        </svg>
        {children}
        <div
          className="network-zones text-muted-foreground"
          title={t(m.boundary)}
        >
          <span>{t(m.device)}</span>
          <span>{t(m.outside)}</span>
        </div>
        {shown.length ? (
          shown.map((group, i) => (
            <Lane
              key={group.key}
              group={group}
              {...interaction}
              raised={
                shown.length === 2 &&
                i === 1 &&
                !offDevice(shown[0]!.event) &&
                offDevice(group.event) &&
                Boolean(group.usage.up || group.usage.down)
              }
            />
          ))
        ) : (
          <p className="network-empty text-muted-foreground">{t(m.empty)}</p>
        )}
      </div>
      {groups.length > previewLimit && (
        <div className="flex flex-wrap items-center justify-center gap-2 py-1">
          <Button
            tone="ghost"
            size="compact"
            aria-expanded={expanded}
            onClick={() => {
              setExpanded(!expanded);
              setPage(0);
            }}
          >
            {expanded
              ? t(m.less)
              : t(m.more, { count: groups.length - previewLimit })}
          </Button>
          {expanded && lastPage > 0 && (
            <>
              <Button
                size="compact"
                disabled={!index}
                onClick={() => setPage(index - 1)}
              >
                {t(m.previous)}
              </Button>
              <span>
                {index + 1} / {lastPage + 1}
              </span>
              <Button
                size="compact"
                disabled={index === lastPage}
                onClick={() => setPage(index + 1)}
              >
                {t(m.next)}
              </Button>
            </>
          )}
        </div>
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
            className="network-bin relative h-full flex-1"
          >
            <span
              className="absolute inset-x-0 bottom-1/2 rounded-t-sm"
              style={{
                height: height(up),
                background: "var(--network-internet)",
              }}
            />
            <span
              className="absolute inset-x-0 top-1/2 rounded-b-sm"
              style={{
                height: height(down),
                background: "var(--network-local)",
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
          <span style={{ color: "var(--network-internet)" }}>↑</span>{" "}
          {t(m.sent)} <span style={{ color: "var(--network-local)" }}>↓</span>{" "}
          {t(m.received)}
        </span>
      </div>
    </div>
  );
}
