import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import {
  formatAdaptiveTimestamp,
  formatDateTime,
  parseValidTimestamp,
} from "@/lib/date-format";

import {
  asNonEmptyString,
  asRecord,
  asString,
  finiteNumber,
} from "./system-monitor-format";
import { systemMonitorMessages as m } from "./system-monitor.messages";
import type {
  SystemTelemetryEvent,
  SystemTelemetryEventKind,
  SystemTelemetryEventSeverity,
} from "./system-monitor-queries";

type TimelineFilter = "all" | "memory" | "thermal" | "fallbacks" | "alerts";

function matchesFilter(
  ev: SystemTelemetryEvent,
  filter: TimelineFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "memory":
      return (
        ev.kind === "soft_yield" ||
        ev.kind === "exclusive_lease" ||
        ev.kind === "oom_stepdown" ||
        ev.kind === "forced_overcommit"
      );
    case "thermal":
      return ev.kind === "thermal_throttle" || ev.kind === "omlx_stall";
    case "fallbacks":
      return ev.kind === "device_fallback" || ev.kind === "airlock_hot_skip";
    case "alerts":
      return ev.severity === "warn" || ev.severity === "error";
  }
}

function severityBadgeClass(severity: SystemTelemetryEventSeverity): string {
  switch (severity) {
    case "error":
      return "town-badge town-badge-danger";
    case "warn":
      return "town-badge town-badge-warning";
    default:
      return "town-badge town-badge-neutral";
  }
}

function formatEventClock(timestampMs: number, locale: string): string {
  return formatAdaptiveTimestamp(timestampMs, { locale, seconds: true }) || "—";
}

export interface IncidentTimelineStripProps {
  readonly events: readonly SystemTelemetryEvent[];
  readonly defaultExpanded?: boolean;
}

/**
 * Calm, collapsible 64-entry structured local AI lifecycle and incident event
 * strip inside MagpieCockpit (SoftYield, ExclusiveLease, OOM step-downs,
 * forced overcommits, thermal throttles, oMLX stalls, device fallbacks, and
 * Privacy Airlock hot-LLM skips).
 */
export function IncidentTimelineStrip({
  defaultExpanded,
  events,
}: IncidentTimelineStripProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const safeEvents = useMemo(
    () =>
      Array.isArray(events)
        ? events.filter(
            (ev): ev is SystemTelemetryEvent => asRecord(ev) !== null,
          )
        : [],
    [events],
  );
  const alertCount = useMemo(
    () =>
      safeEvents.filter(
        (ev) => ev.severity === "warn" || ev.severity === "error",
      ).length,
    [safeEvents],
  );
  const [expanded, setExpanded] = useState<boolean>(
    defaultExpanded ?? alertCount > 0,
  );
  const [filter, setFilter] = useState<TimelineFilter>("all");

  const filteredEvents = useMemo(() => {
    // Display newest events first.
    return [...safeEvents]
      .sort(
        (a, b) =>
          (finiteNumber(b.timestamp_ms) ?? 0) -
          (finiteNumber(a.timestamp_ms) ?? 0),
      )
      .filter((ev) => matchesFilter(ev, filter));
  }, [safeEvents, filter]);

  function kindLabel(kind: SystemTelemetryEventKind): string {
    switch (kind) {
      case "soft_yield":
        return t(m.eventKindSoftYield);
      case "exclusive_lease":
        return t(m.eventKindExclusiveLease);
      case "oom_stepdown":
        return t(m.eventKindOomStepdown);
      case "forced_overcommit":
        return t(m.eventKindForcedOvercommit);
      case "thermal_throttle":
        return t(m.eventKindThermalThrottle);
      case "omlx_stall":
        return t(m.eventKindOmlxStall);
      case "device_fallback":
        return t(m.eventKindDeviceFallback);
      case "airlock_hot_skip":
        return t(m.eventKindAirlockHotSkip);
      default:
        return asString(kind);
    }
  }

  function severityLabel(severity: SystemTelemetryEventSeverity): string {
    switch (severity) {
      case "error":
        return t(m.eventSeverityError);
      case "warn":
        return t(m.eventSeverityWarn);
      default:
        return t(m.eventSeverityInfo);
    }
  }

  const filterPills: readonly {
    readonly id: TimelineFilter;
    readonly label: string;
  }[] = [
    { id: "all", label: t(m.timelineFilterAll) },
    { id: "memory", label: t(m.timelineFilterMemory) },
    { id: "thermal", label: t(m.timelineFilterThermal) },
    { id: "fallbacks", label: t(m.timelineFilterFallbacks) },
    { id: "alerts", label: t(m.timelineFilterWarningsOnly) },
  ];

  return (
    <section
      aria-label={t(m.timelineRegion)}
      className="rounded-xl border border-border bg-card shadow-2xs"
      data-incident-timeline=""
    >
      <button
        aria-expanded={expanded}
        aria-label={expanded ? t(m.timelineCollapse) : t(m.timelineExpand)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        data-incident-timeline-toggle=""
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium text-foreground">
              {t(m.timelineTitle)}
            </h2>
            <span className="town-badge town-badge-neutral tabular-nums">
              {t(m.timelineCountBadge, { count: safeEvents.length })}
            </span>
            {alertCount > 0 ? (
              <span
                className="town-badge town-badge-warning tabular-nums"
                data-incident-alert-count={alertCount}
              >
                {t(m.timelineAlertsBadge, { count: alertCount })}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {t(m.timelineSubtitle)}
          </p>
        </div>

        <Icon
          className={cn(
            "shrink-0 text-muted-foreground transition-transform",
            "duration-150 motion-reduce:transition-none",
            expanded && "rotate-180",
          )}
          icon={ArrowDown01Icon}
          size={15}
        />
      </button>

      {expanded ? (
        <div className="border-t border-border/70 px-4 py-3">
          <div
            aria-label={t(m.timelineTitle)}
            className="mb-3 flex flex-wrap items-center gap-1.5"
            role="group"
          >
            {filterPills.map((pill) => {
              const active = filter === pill.id;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "rounded-md border px-2 py-0.5 text-[11px] font-medium",
                    "transition-colors focus-visible:outline-none",
                    "focus-visible:ring-2 focus-visible:ring-ring",
                    "motion-reduce:transition-none",
                    active
                      ? "border-border-hover bg-muted text-foreground"
                      : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                  )}
                  data-timeline-filter={pill.id}
                  key={pill.id}
                  onClick={() => setFilter(pill.id)}
                  type="button"
                >
                  {pill.label}
                </button>
              );
            })}
          </div>

          {filteredEvents.length === 0 ? (
            <p className="py-2 text-xs text-muted-foreground">
              {t(m.timelineEmpty)}
            </p>
          ) : (
            <ol className="max-h-64 divide-y divide-border/60 overflow-y-auto pr-1">
              {filteredEvents.map((ev, index) => {
                const eventId = asNonEmptyString(ev.id) ?? `event-${index}`;
                const eventKind = asString(ev.kind);
                const eventModelId = asNonEmptyString(ev.model_id);
                const eventSubsystem = asString(ev.subsystem);
                const eventSummary = asString(ev.summary);
                const eventTimestampMs = finiteNumber(ev.timestamp_ms);
                const eventDate =
                  eventTimestampMs != null
                    ? parseValidTimestamp(eventTimestampMs)
                    : null;
                return (
                  <li
                    className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 py-2 text-xs first:pt-0 last:pb-0"
                    data-incident-event-kind={eventKind}
                    key={eventId}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={severityBadgeClass(ev.severity)}>
                          {severityLabel(ev.severity)}
                        </span>
                        <span className="font-medium text-foreground">
                          {kindLabel(ev.kind)}
                        </span>
                        {eventModelId ? (
                          <span className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {eventModelId}
                          </span>
                        ) : null}
                        <span className="text-[10px] text-muted-foreground">
                          {eventSubsystem}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {eventSummary}
                      </p>
                    </div>
                    <time
                      className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground"
                      dateTime={eventDate?.toISOString()}
                      title={
                        eventDate
                          ? formatDateTime(eventDate, undefined, locale)
                          : undefined
                      }
                    >
                      {eventTimestampMs != null
                        ? formatEventClock(eventTimestampMs, locale)
                        : "\u2014"}
                    </time>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      ) : null}
    </section>
  );
}
