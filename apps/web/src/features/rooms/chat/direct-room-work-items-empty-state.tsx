import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubActorRef,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActorAvatar } from "../members/actor-avatar";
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

const MAX_RECENT_COMPLETED = 5;
const RELATIVE_TIME_TICK_MS = 30_000;

/**
 * Replaces the generic empty timeline in a specialist Agent Direct Room when
 * there are no messages yet, surfacing active and recently completed assigned
 * background tasks with one-click detail inspection.
 */
export function DirectRoomWorkItemsEmptyState({
  activeItems,
  now,
  onInspect,
  peer,
  recentlyCompletedItems,
}: {
  activeItems: readonly TeamHubWorkItem[];
  now?: number;
  onInspect: (item: TeamHubWorkItem) => void;
  peer: TeamHubActorRef;
  recentlyCompletedItems: readonly TeamHubWorkItem[];
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const [clockNow, setClockNow] = useState(Date.now);
  const trackTime = now === undefined && activeItems.length > 0;

  useEffect(() => {
    if (!trackTime) return;
    const timer = window.setInterval(
      () => setClockNow(Date.now()),
      RELATIVE_TIME_TICK_MS,
    );
    return () => window.clearInterval(timer);
  }, [trackTime]);

  const currentNow = now ?? clockNow;
  const recentVisible = recentlyCompletedItems.slice(0, MAX_RECENT_COMPLETED);
  const hasActive = activeItems.length > 0;

  return (
    <div
      className="mx-auto w-full max-w-xl px-4 py-2"
      data-testid="direct-room-work-items-empty-state"
    >
      <div className="flex flex-col items-center text-center">
        <ActorAvatar
          actorId={peer.id}
          kind={peer.kind}
          name={peer.display_name}
          size="md"
        />
        <h2 className="mt-3 text-base font-semibold text-app-ink">
          {hasActive
            ? t(m.emptyActiveHeading, { name: peer.display_name })
            : t(m.emptyRecentHeading, { name: peer.display_name })}
        </h2>
        <p className="mt-1 text-sm text-app-muted">{t(m.emptySubheading)}</p>
      </div>

      <div className="mt-5 flex flex-col gap-4">
        {hasActive ? (
          <EmptyStateTaskGroup
            currentNow={currentNow}
            items={activeItems}
            locale={locale}
            onInspect={onInspect}
            title={t(m.sectionActive)}
          />
        ) : null}
        {recentVisible.length > 0 ? (
          <EmptyStateTaskGroup
            currentNow={currentNow}
            items={recentVisible}
            locale={locale}
            onInspect={onInspect}
            title={t(m.sectionRecent)}
          />
        ) : null}
      </div>
    </div>
  );
}

function EmptyStateTaskGroup({
  currentNow,
  items,
  locale,
  onInspect,
  title,
}: {
  currentNow: number;
  items: readonly TeamHubWorkItem[];
  locale: string;
  onInspect: (item: TeamHubWorkItem) => void;
  title: string;
}) {
  const { t } = useTranslation();

  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h3 className="px-1 text-xs font-medium text-app-muted">{title}</h3>
      <ul className="flex flex-col gap-1.5">
        {items.map((item) => {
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
                className="flex w-full items-center gap-3 rounded-xl border border-border/70 bg-card px-3.5 py-2.5 text-left shadow-xs transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus"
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
                    {item.assigned_externally ? (
                      <span className="inline-flex shrink-0 items-center rounded-full bg-(--app-mention-surface) px-2 py-0.5 text-[11px] font-medium leading-4 text-(--app-mention-text)">
                        {t(m.externalBadge)}
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-app-muted">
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
    </section>
  );
}
