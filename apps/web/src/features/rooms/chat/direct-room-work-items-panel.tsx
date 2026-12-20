import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  AGENT_INFO_INTERACTIVE_CARD_CLASS,
  AGENT_INFO_SECTION_HEADER_CLASS,
  AGENT_INFO_SECTION_INSET_CLASS,
} from "../task-sidebar/right-sidebar-layout";
import {
  DirectRoomWorkItemInspector,
  workItemStatusBadgeClassName,
  workItemStatusDotClassName,
} from "./direct-room-work-item-inspector";
import { directRoomWorkItemsMessages as m } from "./direct-room-work-items.messages";
import {
  formatWorkItemRecentActivity,
  roomWorkItemStatusKind,
  roomWorkItemStatusLabel,
  useRoomWorkItems,
} from "./use-room-work-items";

const RELATIVE_TIME_TICK_MS = 30_000;
const INITIAL_RECENT_VISIBLE_COUNT = 5;
const RECENT_PAGE_STEP = 10;

/**
 * Sidebar panel listing Work Items linked to the current Direct Room or
 * externally assigned to its specialist Agent, synchronized live via Room
 * Events and lightweight execution polling.
 */
export function DirectRoomWorkItemsPanel({
  currentActorId,
  roomId,
  tenantId,
}: {
  currentActorId?: string;
  roomId?: string;
  tenantId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const [inspection, setInspection] = useState<{
    item: TeamHubWorkItem;
    roomId: string;
  } | null>(null);
  const [clockNow, setClockNow] = useState(Date.now);
  const [recentVisibleLimit, setRecentVisibleLimit] = useState(
    INITIAL_RECENT_VISIBLE_COUNT,
  );
  const [prevRoomId, setPrevRoomId] = useState(roomId);
  if (prevRoomId !== roomId) {
    setPrevRoomId(roomId);
    setRecentVisibleLimit(INITIAL_RECENT_VISIBLE_COUNT);
  }

  const workItems = useRoomWorkItems({
    client,
    enabled: Boolean(roomId),
    includeAssigned: true,
    roomId: roomId ?? "",
    tenantId,
  });

  const inspectedItem =
    roomId && inspection?.roomId === roomId ? inspection.item : null;
  const inspectWorkItem = (item: TeamHubWorkItem) => {
    if (!roomId) return;
    setInspection({ item, roomId });
  };

  const trackTime = workItems.active.length > 0;
  useEffect(() => {
    if (!trackTime) return;
    const timer = window.setInterval(
      () => setClockNow(Date.now()),
      RELATIVE_TIME_TICK_MS,
    );
    return () => window.clearInterval(timer);
  }, [trackTime]);

  if (!roomId) {
    return (
      <p
        className="px-6 py-8 text-center text-xs text-muted-foreground"
        role="status"
      >
        {t(m.panelNeedsRoom)}
      </p>
    );
  }

  if (workItems.isError) {
    return (
      <div
        className="flex flex-col items-center gap-3 px-6 py-8 text-center"
        role="alert"
      >
        <p className="text-xs text-destructive">{t(m.panelLoadFailed)}</p>
        <Button
          onClick={() => void workItems.refetch()}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.retry)}
        </Button>
      </div>
    );
  }

  const hasItems =
    workItems.active.length > 0 ||
    workItems.recentlyCompleted.length > 0 ||
    workItems.other.length > 0;

  return (
    <section
      aria-label={t(m.panelTitle)}
      className={`flex flex-col gap-5 ${AGENT_INFO_SECTION_INSET_CLASS}`}
      data-testid="direct-room-work-items-panel"
    >
      {workItems.isPending && !hasItems ? (
        <p
          className="py-8 text-center text-xs text-muted-foreground"
          role="status"
        >
          {t(commonMessages.loading)}
        </p>
      ) : !hasItems ? (
        <p
          className="py-8 text-center text-xs text-muted-foreground"
          role="status"
        >
          {t(m.panelEmpty)}
        </p>
      ) : (
        <>
          {workItems.active.length > 0 ? (
            <PanelWorkItemGroup
              clockNow={clockNow}
              items={workItems.active}
              locale={locale}
              onInspect={inspectWorkItem}
              title={t(m.sectionActive)}
            />
          ) : null}
          {workItems.recentlyCompleted.length > 0 ? (
            <PanelWorkItemGroup
              clockNow={clockNow}
              items={workItems.recentlyCompleted.slice(0, recentVisibleLimit)}
              locale={locale}
              onInspect={inspectWorkItem}
              onShowMore={
                workItems.recentlyCompleted.length > recentVisibleLimit
                  ? () =>
                      setRecentVisibleLimit(
                        (current) => current + RECENT_PAGE_STEP,
                      )
                  : undefined
              }
              remainingCount={Math.max(
                0,
                workItems.recentlyCompleted.length - recentVisibleLimit,
              )}
              title={t(m.sectionRecent)}
              totalCount={workItems.recentlyCompleted.length}
            />
          ) : null}
          {workItems.other.length > 0 ? (
            <PanelWorkItemGroup
              clockNow={clockNow}
              items={workItems.other}
              locale={locale}
              onInspect={inspectWorkItem}
              title={t(m.sectionOther)}
            />
          ) : null}
        </>
      )}
      <DirectRoomWorkItemInspector
        currentActorId={currentActorId}
        item={inspectedItem}
        onClose={() => setInspection(null)}
        roomId={roomId}
        tenantId={tenantId}
      />
    </section>
  );
}

function PanelWorkItemGroup({
  clockNow,
  items,
  locale,
  onInspect,
  onShowMore,
  remainingCount = 0,
  title,
  totalCount,
}: {
  clockNow: number;
  items: readonly TeamHubWorkItem[];
  locale: string;
  onInspect: (item: TeamHubWorkItem) => void;
  onShowMore?: () => void;
  remainingCount?: number;
  title: string;
  totalCount?: number;
}) {
  const { t } = useTranslation();
  const displayCount = totalCount ?? items.length;

  return (
    <div className="flex flex-col gap-1.5">
      <div className={AGENT_INFO_SECTION_HEADER_CLASS}>
        <h3 className="text-xs font-medium text-app-muted">{title}</h3>
        <span className="text-xs tabular-nums text-app-muted">
          {displayCount}
        </span>
      </div>
      <ul className="flex flex-col gap-2">
        {items.map((item) => {
          const statusKind = roomWorkItemStatusKind(item);
          const statusLabel = roomWorkItemStatusLabel(item, t);
          const recentTime = formatWorkItemRecentActivity(
            item.updated_at,
            clockNow,
            t,
            locale,
          );
          return (
            <li key={item.id}>
              <button
                aria-label={t(m.inspectTask, { title: item.title })}
                className={`flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left ${AGENT_INFO_INTERACTIVE_CARD_CLASS}`}
                onClick={() => onInspect(item)}
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-1.5 size-2 shrink-0 self-start rounded-full",
                    workItemStatusDotClassName(statusKind),
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-app-ink">
                      {item.title}
                    </span>
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-4",
                        workItemStatusBadgeClassName(statusKind),
                      )}
                    >
                      {statusLabel}
                    </span>
                    {item.assigned_externally ? (
                      <span
                        className="inline-flex shrink-0 items-center rounded-full bg-(--app-mention-surface) px-1.5 py-0.5 text-[11px] font-medium leading-4 text-(--app-mention-text)"
                        data-assigned-externally="true"
                      >
                        {t(m.externalBadge)}
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-app-muted">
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
      {remainingCount > 0 && onShowMore ? (
        <Button
          className="self-start"
          onClick={onShowMore}
          size="compact"
          tone="ghost"
          type="button"
        >
          {t(m.showMoreRecent, { count: remainingCount })}
        </Button>
      ) : null}
    </div>
  );
}
