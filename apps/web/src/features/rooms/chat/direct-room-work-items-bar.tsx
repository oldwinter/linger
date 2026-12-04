import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  workItemStatusBadgeClassName,
  workItemStatusDotClassName,
} from "./direct-room-work-item-inspector";
import { directRoomWorkItemsMessages as m } from "./direct-room-work-items.messages";
import {
  formatWorkItemRecentActivity,
  roomWorkItemStatusKind,
  roomWorkItemStatusLabel,
} from "./use-room-work-items";

const RELATIVE_TIME_TICK_MS = 30_000;

/**
 * Sleek, non-intrusive live status strip pinned at the top of a specialist
 * Agent's Direct Room chat whenever the Agent has active assigned Work Items.
 */
export function DirectRoomWorkItemsBar({
  items,
  now,
  onInspect,
}: {
  items: readonly TeamHubWorkItem[];
  now?: number;
  onInspect: (item: TeamHubWorkItem) => void;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const [expanded, setExpanded] = useState(false);
  const [clockNow, setClockNow] = useState(Date.now);
  const trackTime = now === undefined && items.length > 0;

  useEffect(() => {
    if (!trackTime) return;
    const timer = window.setInterval(
      () => setClockNow(Date.now()),
      RELATIVE_TIME_TICK_MS,
    );
    return () => window.clearInterval(timer);
  }, [trackTime]);

  if (items.length === 0) return null;

  const currentNow = now ?? clockNow;
  const visibleItems = expanded ? items : items.slice(0, 1);

  return (
    <section
      aria-label={t(m.activeTasksRegion)}
      className="shrink-0 border-b border-border/60 bg-app-surface/95 px-4 py-2"
      data-testid="direct-room-active-work-items-bar"
    >
      <div className="room-readable flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2 text-xs text-app-muted">
          <span className="font-medium text-app-ink">
            {t(m.activeTasksCount, { count: items.length })}
          </span>
          {items.length > 1 ? (
            <button
              aria-expanded={expanded}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-app-muted transition-colors hover:bg-muted hover:text-app-ink focus-visible:outline-2 focus-visible:outline-app-focus"
              onClick={() => setExpanded((current) => !current)}
              type="button"
            >
              <span>
                {expanded
                  ? t(m.collapseTasks)
                  : t(m.showAllTasks, { count: items.length })}
              </span>
              <Icon
                icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
                size={12}
              />
            </button>
          ) : null}
        </div>
        <ul className="flex flex-col gap-1">
          {visibleItems.map((item) => {
            const statusKind = roomWorkItemStatusKind(item);
            const statusLabel = roomWorkItemStatusLabel(item, t);
            const recentTime = formatWorkItemRecentActivity(
              item.updated_at,
              currentNow,
              t,
              locale,
            );
            return (
              <li key={item.id}>
                <button
                  aria-label={t(m.inspectTask, { title: item.title })}
                  className="flex w-full items-center gap-2.5 rounded-lg border border-border/70 bg-card px-3 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus"
                  onClick={() => onInspect(item)}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      workItemStatusDotClassName(statusKind),
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-app-ink">
                        {item.title}
                      </span>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium leading-4",
                          workItemStatusBadgeClassName(statusKind),
                        )}
                      >
                        {statusLabel}
                      </span>
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-app-muted">
                      {item.origin_room_name ? (
                        <span className="truncate">
                          {t(m.fromRoom, { room: item.origin_room_name })}
                        </span>
                      ) : item.assigned_externally ? (
                        <span>{t(m.externalAssignment)}</span>
                      ) : null}
                      <time className="tabular-nums" dateTime={item.updated_at}>
                        {t(m.updatedAgo, { time: recentTime })}
                      </time>
                    </span>
                  </span>
                  <Icon
                    className="shrink-0 text-app-muted"
                    icon={ArrowRight01Icon}
                    size={14}
                  />
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
