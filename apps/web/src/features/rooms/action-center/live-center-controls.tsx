import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ComputerTerminal01Icon,
  Pulse01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import type {
  CSSProperties,
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
  SetStateAction,
} from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useLiveAtmosphere } from "@/app/live-atmosphere";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActorAvatar } from "../members/actor-avatar";
import { navInboxLingerxMessages as nim } from "../nav-inbox-lingerx.messages";
import { SourceJumpLink } from "../source-jump-link";
import type { AgentSidebarStatusFilter } from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import { formatTaskElapsed, type RecentlyCompletedTask } from "../working-now";
import { roomDisplayName } from "./action-center-room-avatar";
import { actionCenterMessages as m } from "./action-center.messages";
import {
  DEFAULT_LIVE_CENTER_FILTER,
  type LiveCenterAgentOption,
  type LiveCenterEntryKindFilter,
  type LiveCenterFilterState,
  type LiveCenterView,
} from "./live-center-model";
import { normalizeAgentIdentityToken } from "./live-center-row-meta";
import {
  AgentTaskStatusIcon,
  LIVE_CENTER_FILTER_ITEM_BTN,
  LIVE_CENTER_LIVE_DOT,
  LIVE_CENTER_SWITCH_BTN,
  LIVE_CENTER_SWITCH_THUMB,
  LIVE_CENTER_SWITCH_TRACK,
  liveCenterRoomChatPath,
  sidebarMessages as tm,
} from "./live-center-ui";
import { isImeComposition } from "@/lib/ime";

export const FILTER_STATUS_OPTIONS: readonly {
  id: AgentSidebarStatusFilter;
  label: Message<string>;
}[] = [
  { id: "all", label: tm.filterAll },
  { id: "needs_you", label: tm.groupNeedsYou },
  { id: "in_progress", label: tm.groupInProgress },
  { id: "waiting", label: tm.groupWaiting },
  { id: "planned", label: tm.groupPlanned },
  { id: "closed", label: tm.groupClosed },
];

export const FILTER_KIND_OPTIONS: readonly {
  id: LiveCenterEntryKindFilter;
  label: Message<string>;
}[] = [
  { id: "all", label: m.filterTypeAll },
  { id: "work_items", label: m.filterTypeWorkItems },
  { id: "decisions", label: m.filterTypeDecisions },
  { id: "runs", label: m.filterTypeRuns },
  { id: "terminals", label: m.filterTypeTerminals },
];

interface FilterPopoverLayout {
  readonly left: number;
  readonly maxHeight: number;
  readonly portalHost: HTMLElement | null;
  readonly top: number;
  readonly width: number;
}

const FILTER_POPOVER_WIDTH_PX = 256;
const FILTER_POPOVER_GAP_PX = 6;
const FILTER_POPOVER_MARGIN_PX = 8;
const FILTER_POPOVER_MIN_BELOW_PX = 220;

function computeFilterPopoverLayout(
  anchor: HTMLElement | null,
): FilterPopoverLayout {
  const portalHost =
    typeof document === "undefined"
      ? null
      : (anchor?.closest<HTMLElement>("dialog[open]") ?? document.body);
  const viewportWidth =
    typeof window === "undefined" ? 1280 : window.innerWidth || 1280;
  const viewportHeight =
    typeof window === "undefined" ? 800 : window.innerHeight || 800;
  const width = Math.min(
    FILTER_POPOVER_WIDTH_PX,
    Math.max(200, viewportWidth - FILTER_POPOVER_MARGIN_PX * 2),
  );
  const rect = anchor?.getBoundingClientRect();
  const hasAnchorRect = Boolean(
    rect &&
    (rect.width > 0 || rect.height > 0 || rect.right > 0 || rect.bottom > 0),
  );
  if (!rect || !hasAnchorRect) {
    return {
      left: FILTER_POPOVER_MARGIN_PX,
      maxHeight: Math.round(viewportHeight * 0.7),
      portalHost,
      top: 48,
      width,
    };
  }
  const left = Math.round(
    Math.max(
      FILTER_POPOVER_MARGIN_PX,
      Math.min(
        rect.right - width,
        viewportWidth - width - FILTER_POPOVER_MARGIN_PX,
      ),
    ),
  );
  const spaceBelow =
    viewportHeight -
    rect.bottom -
    FILTER_POPOVER_GAP_PX -
    FILTER_POPOVER_MARGIN_PX;
  const spaceAbove =
    rect.top - FILTER_POPOVER_GAP_PX - FILTER_POPOVER_MARGIN_PX;
  const maxAllowed = Math.round(viewportHeight * 0.7);
  if (spaceBelow >= FILTER_POPOVER_MIN_BELOW_PX || spaceBelow >= spaceAbove) {
    return {
      left,
      maxHeight: Math.max(160, Math.min(maxAllowed, Math.floor(spaceBelow))),
      portalHost,
      top: Math.round(rect.bottom + FILTER_POPOVER_GAP_PX),
      width,
    };
  }
  const maxHeight = Math.max(160, Math.min(maxAllowed, Math.floor(spaceAbove)));
  return {
    left,
    maxHeight,
    portalHost,
    top: Math.round(
      Math.max(
        FILTER_POPOVER_MARGIN_PX,
        rect.top - FILTER_POPOVER_GAP_PX - maxHeight,
      ),
    ),
    width,
  };
}

export interface LiveCenterSecondaryViewOption {
  readonly count?: number;
  readonly id: Extract<LiveCenterView, "unreads" | "schedule">;
  readonly label: string;
}

export function LiveCenterFilterPopover({
  activeView,
  agentOptions,
  anchorRef,
  counts,
  filter,
  filterActive,
  onSelectView,
  popoverRef,
  secondaryViews = [],
  setFilter,
}: {
  activeView?: LiveCenterView;
  agentOptions: readonly LiveCenterAgentOption[];
  anchorRef?: RefObject<HTMLElement | null>;
  counts: {
    closed: number;
    inProgress: number;
    needsYou: number;
    planned: number;
    totalOpen: number;
    waiting: number;
  };
  filter: LiveCenterFilterState;
  filterActive: boolean;
  onSelectView?: (view: LiveCenterView) => void;
  popoverRef: RefObject<HTMLDivElement | null>;
  secondaryViews?: readonly LiveCenterSecondaryViewOption[];
  setFilter: Dispatch<SetStateAction<LiveCenterFilterState>>;
}) {
  const { t } = useTranslation();
  const [layout, setLayout] = useState<FilterPopoverLayout>(() =>
    computeFilterPopoverLayout(null),
  );

  useLayoutEffect(() => {
    const update = () => {
      setLayout(computeFilterPopoverLayout(anchorRef?.current ?? null));
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchorRef]);

  // A portal moves the filters out of the trigger's tab order. The enclosing
  // drawer yields keyboard handling while this popup is open.
  useLayoutEffect(() => {
    const popup = popoverRef.current;
    if (!popup) return;
    popup.querySelector("button")?.focus({ preventScroll: true });
    const handleTab = (event: KeyboardEvent) => {
      if (
        event.key !== "Tab" ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        isImeComposition(event)
      ) {
        return;
      }
      const buttons =
        popup.querySelectorAll<HTMLButtonElement>("button:enabled");
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (first && last && event.target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    popup.addEventListener("keydown", handleTab);
    return () => popup.removeEventListener("keydown", handleTab);
  }, [layout.portalHost, popoverRef]);

  const statusCount = (id: AgentSidebarStatusFilter) => {
    switch (id) {
      case "all":
        return counts.totalOpen + counts.closed;
      case "needs_you":
        return counts.needsYou;
      case "in_progress":
        return counts.inProgress;
      case "waiting":
        return counts.waiting;
      case "planned":
        return counts.planned;
      case "closed":
        return counts.closed;
    }
  };

  if (!layout.portalHost) return null;

  const style: CSSProperties = {
    left: `${layout.left}px`,
    maxHeight: `${layout.maxHeight}px`,
    top: `${layout.top}px`,
    width: `${layout.width}px`,
  };

  return createPortal(
    <div
      aria-label={t(m.filterButton)}
      className="workspace-scrollbar fixed z-50 overflow-y-auto rounded-xl border border-border bg-popover p-2.5 shadow-lg"
      data-testid="live-center-filter-popover"
      ref={popoverRef}
      role="dialog"
      style={style}
    >
      {secondaryViews.length > 0 && onSelectView ? (
        <>
          <p className="mb-1 px-1 text-[11px] font-medium text-muted-foreground">
            {t(nim.liveCenterFilterViewHeading)}
          </p>
          <div className="flex flex-col gap-0.5">
            {secondaryViews.map((option) => {
              const selected = activeView === option.id;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    LIVE_CENTER_FILTER_ITEM_BTN,
                    selected
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid={`live-center-filter-view-${option.id}`}
                  key={option.id}
                  onClick={() => onSelectView(selected ? "all" : option.id)}
                  type="button"
                >
                  <span>{option.label}</span>
                  {option.count !== undefined && option.count > 0 ? (
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {option.count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="my-2 border-t border-border/70" />
        </>
      ) : null}
      <p className="mb-1 px-1 text-[11px] font-medium text-muted-foreground">
        {t(tm.filterStatusHeading)}
      </p>
      <div className="flex flex-col gap-0.5">
        {FILTER_STATUS_OPTIONS.map((option) => {
          const selected = filter.status === option.id;
          return (
            <button
              aria-pressed={selected}
              className={cn(
                LIVE_CENTER_FILTER_ITEM_BTN,
                selected
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              key={option.id}
              onClick={() =>
                setFilter((current) => ({ ...current, status: option.id }))
              }
              type="button"
            >
              <span className="flex items-center gap-2">
                {option.id !== "all" ? (
                  <AgentTaskStatusIcon group={option.id} />
                ) : (
                  <span aria-hidden="true" className="inline-block size-3" />
                )}
                <span>{t(option.label)}</span>
              </span>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {statusCount(option.id)}
              </span>
            </button>
          );
        })}
      </div>

      {agentOptions.length > 0 ? (
        <>
          <div className="my-2 border-t border-border/70" />
          <p className="mb-1 px-1 text-[11px] font-medium text-muted-foreground">
            {t(m.filterAgentHeading)}
          </p>
          <div className="flex flex-col gap-0.5">
            <button
              aria-pressed={filter.agentActorId === null}
              className={cn(
                LIVE_CENTER_FILTER_ITEM_BTN,
                filter.agentActorId === null
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() =>
                setFilter((current) => ({ ...current, agentActorId: null }))
              }
              type="button"
            >
              <span>{t(m.filterAllAgents)}</span>
            </button>
            {agentOptions.map((agent) => {
              const selected = filter.agentActorId === agent.actorId;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    LIVE_CENTER_FILTER_ITEM_BTN,
                    selected
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  key={agent.actorId}
                  onClick={() =>
                    setFilter((current) => ({
                      ...current,
                      agentActorId: agent.actorId,
                    }))
                  }
                  type="button"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ActorAvatar
                      actorId={agent.actorId}
                      kind="agent"
                      name={agent.displayName}
                      showTitle={false}
                      size="micro"
                    />
                    <span className="truncate">{agent.displayName}</span>
                  </span>
                  {agent.count > 0 ? (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {agent.count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </>
      ) : null}

      <div className="my-2 border-t border-border/70" />
      <p className="mb-1 px-1 text-[11px] font-medium text-muted-foreground">
        {t(m.filterTypeHeading)}
      </p>
      <div className="flex flex-wrap gap-1 px-0.5">
        {FILTER_KIND_OPTIONS.map((option) => {
          const selected = filter.kind === option.id;
          return (
            <button
              aria-pressed={selected}
              className={cn(
                "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                selected
                  ? "border-foreground/30 bg-accent text-foreground"
                  : "border-border bg-card text-muted-foreground hover:text-foreground",
              )}
              key={option.id}
              onClick={() =>
                setFilter((current) => ({ ...current, kind: option.id }))
              }
              type="button"
            >
              {t(option.label)}
            </button>
          );
        })}
      </div>

      <div className="my-2 border-t border-border/70" />
      <div className="flex flex-col gap-1">
        <FilterSwitchRow
          checked={filter.showSnoozed}
          label={t(tm.filterShowSnoozed)}
          onToggle={() =>
            setFilter((current) => ({
              ...current,
              showSnoozed: !current.showSnoozed,
              snoozedOnly: !current.showSnoozed ? current.snoozedOnly : false,
            }))
          }
        />
        <FilterSwitchRow
          checked={filter.snoozedOnly}
          label={t(m.filterSnoozedOnly)}
          onToggle={() =>
            setFilter((current) => ({
              ...current,
              showSnoozed: !current.snoozedOnly ? true : current.showSnoozed,
              snoozedOnly: !current.snoozedOnly,
            }))
          }
        />
      </div>

      {filterActive ? (
        <button
          className={cn(
            "mt-2 flex h-7 w-full items-center justify-center rounded-md border",
            "border-border text-xs font-medium text-muted-foreground",
            "transition-colors hover:bg-accent hover:text-foreground",
          )}
          onClick={() => {
            setFilter(DEFAULT_LIVE_CENTER_FILTER);
            popoverRef.current?.querySelector("button")?.focus();
          }}
          type="button"
        >
          {t(tm.filterClearAll)}
        </button>
      ) : null}
    </div>,
    layout.portalHost,
  );
}

function FilterSwitchRow({
  checked,
  label,
  onToggle,
}: {
  checked: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      aria-checked={checked}
      className={LIVE_CENTER_SWITCH_BTN}
      onClick={onToggle}
      role="switch"
      type="button"
    >
      <span>{label}</span>
      <span
        aria-hidden="true"
        className={cn(
          LIVE_CENTER_SWITCH_TRACK,
          checked ? "bg-foreground/85" : "bg-muted-foreground/30",
        )}
      >
        <span
          className={cn(
            LIVE_CENTER_SWITCH_THUMB,
            checked ? "translate-x-3.5" : "translate-x-0.5",
          )}
        />
      </span>
    </button>
  );
}

export function LiveCenterRecentlyCompletedSection({
  expanded,
  items,
  now,
  onInspectWorkItem,
  onNavigate,
  onToggle,
  roomsById,
  tenantId,
}: {
  expanded: boolean;
  items: readonly RecentlyCompletedTask[];
  now: number;
  onInspectWorkItem?: (workItemId: string) => void;
  onNavigate: () => void;
  onToggle: () => void;
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  tenantId: string;
}) {
  const { t } = useTranslation();
  return (
    <section
      aria-label={t(m.recentlyCompletedTitle)}
      className="flex flex-col gap-1.5"
      data-testid="live-center-recently-completed"
    >
      <button
        aria-expanded={expanded}
        className="flex h-7 w-full items-center justify-between gap-2 rounded-sm px-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={onToggle}
        type="button"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon
            className="shrink-0 text-app-success"
            icon={Tick02Icon}
            size={12}
          />
          <span className="truncate">{t(m.recentlyCompletedTitle)}</span>
          <span className="text-[11px] tabular-nums text-muted-foreground/80">
            {items.length}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
          <span>{t(m.recentlyCompletedHint)}</span>
          <Icon
            icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
            size={12}
          />
        </span>
      </button>

      {expanded ? (
        <ul className="space-y-1.5">
          {items.map((item) => {
            const originRoom = roomsById.get(item.originRoomId);
            const originRoomName = originRoom
              ? roomDisplayName(originRoom)
              : undefined;
            const elapsed = formatTaskElapsed(
              new Date(item.completedAt).toISOString(),
              now,
            );
            const completedLabel = elapsed
              ? t(m.recentlyCompletedAgo, { duration: elapsed })
              : t(m.recentlyCompletedJustNow);
            return (
              <li
                className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-app-surface-soft/40 px-2.5 py-2"
                key={item.taskId}
              >
                <div className="min-w-0 flex-1">
                  {item.workItemId && onInspectWorkItem ? (
                    <button
                      className="max-w-full truncate text-left text-xs font-medium text-foreground hover:underline"
                      onClick={() => onInspectWorkItem(item.workItemId)}
                      type="button"
                    >
                      {item.title}
                    </button>
                  ) : (
                    <p className="truncate text-xs font-medium text-foreground">
                      {item.title}
                    </p>
                  )}
                  <p className="truncate text-[11px] text-muted-foreground">
                    {[
                      item.assigneeName,
                      originRoomName &&
                      normalizeAgentIdentityToken(originRoomName) !==
                        normalizeAgentIdentityToken(item.assigneeName)
                        ? originRoomName
                        : undefined,
                      completedLabel,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <SourceJumpLink
                  aria-label={t(m.openChatAria, {
                    name: originRoomName ?? item.originRoomId,
                  })}
                  className="inline-flex h-7 shrink-0 items-center rounded-md border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
                  onNavigate={onNavigate}
                  to={liveCenterRoomChatPath(tenantId, item.originRoomId)}
                >
                  {t(m.openRoom)}
                </SourceJumpLink>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

export function LiveCenterLoadingSkeleton() {
  const { t } = useTranslation();
  return (
    <div
      aria-busy="true"
      aria-label={t(m.loadingInbox)}
      className="flex flex-col gap-2 py-2"
      data-testid="live-center-loading"
      role="status"
    >
      <Skeleton className="h-4 w-24 rounded-md" />
      <Skeleton className="h-14 w-full rounded-xl" />
      <Skeleton className="h-10 w-full rounded-lg" />
      <Skeleton className="h-10 w-5/6 rounded-lg" />
    </div>
  );
}

export function LiveCenterErrorState({
  onRetry,
  retrying,
}: {
  onRetry: () => void;
  retrying: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="flex flex-col items-center justify-center rounded-xl border border-border/80 bg-app-surface-soft/50 px-4 py-8 text-center"
      role="alert"
    >
      <div className="flex size-9 items-center justify-center rounded-full bg-card text-muted-foreground">
        <Icon icon={ComputerTerminal01Icon} size={16} />
      </div>
      <p className="mt-2.5 text-sm font-medium text-foreground">
        {t(m.loadFailedTitle)}
      </p>
      <p className="mt-1 max-w-64 text-xs leading-5 text-muted-foreground">
        {t(m.loadFailedDescription)}
      </p>
      <button
        className="mt-3 inline-flex h-8 items-center rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
        disabled={retrying}
        onClick={onRetry}
        type="button"
      >
        {retrying ? t(m.retrying) : t(commonMessages.retry)}
      </button>
    </div>
  );
}

export function LiveCenterEmptyState({
  actionLabel,
  avatarSeed = "lingerx-inbox-zero",
  description,
  onAction,
  onClearFilter,
  quiet = false,
  title,
}: {
  actionLabel?: string;
  avatarSeed?: string;
  description?: string;
  onAction?: () => void;
  onClearFilter?: () => void;
  quiet?: boolean;
  title?: string;
}) {
  const { t } = useTranslation();
  const { phase } = useLiveAtmosphere();

  if (quiet && !onClearFilter) {
    const solarGreeting =
      phase === "dawn"
        ? t(nim.inboxZeroMorning)
        : phase === "noon"
          ? t(nim.inboxZeroAfternoon)
          : phase === "dusk"
            ? t(nim.inboxZeroEvening)
            : t(nim.inboxZeroNight);
    return (
      <div
        className="my-6 flex flex-col items-center justify-center px-5 py-8 text-center"
        data-atmosphere-phase={phase}
        data-inbox-zero="quiet"
        data-testid="live-center-empty-state"
      >
        <ActorAvatar
          actorId={avatarSeed}
          kind="agent"
          name="LingerX"
          showTitle={false}
          size="rail"
        />
        <p className="mt-3 text-sm font-medium text-foreground">
          {title ?? t(nim.inboxZeroTitle)}
        </p>
        <p className="mt-1 max-w-64 text-xs leading-5 text-muted-foreground">
          {solarGreeting}
        </p>
      </div>
    );
  }

  return (
    <div
      className="my-2 flex flex-col items-center justify-center rounded-xl border border-border/70 bg-app-surface-soft/35 px-4 py-7 text-center"
      data-testid="live-center-empty-state"
    >
      <div className="flex size-8 items-center justify-center rounded-lg bg-app-surface-soft text-muted-foreground">
        <Icon icon={Pulse01Icon} size={15} />
      </div>
      <p className="mt-2.5 text-sm font-medium text-foreground">{title}</p>
      {description ? (
        <p className="mt-1 max-w-64 text-xs leading-5 text-muted-foreground">
          {description}
        </p>
      ) : null}
      {onClearFilter ? (
        <button
          className="mt-3 inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          onClick={onClearFilter}
          type="button"
        >
          {t(tm.filterClearAll)}
        </button>
      ) : actionLabel && onAction ? (
        <button
          className="mt-3 inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          onClick={onAction}
          type="button"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

export interface LiveCenterTabItem {
  readonly count?: number;
  readonly id: LiveCenterView;
  readonly label: string;
  readonly liveDot?: boolean;
}

export function LiveCenterTabBar({
  onSelectView,
  tabs,
  titleId,
  view,
}: {
  onSelectView: (view: LiveCenterView) => void;
  tabs: readonly LiveCenterTabItem[];
  titleId: string;
  view: LiveCenterView;
}) {
  const { t } = useTranslation();
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hasSelectedTab = tabs.some((tab) => tab.id === view);

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (isImeComposition(event)) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    onSelectView(nextTab.id);
    const button = tabButtonRefs.current[nextIndex];
    button?.focus();
    button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  return (
    <div
      aria-label={t(m.tabsLabel)}
      className="-mx-3 flex items-center gap-4 border-b border-border px-3"
      role="tablist"
    >
      {tabs.map((tab, index) => {
        const selected = view === tab.id;
        return (
          <button
            aria-selected={selected}
            className={cn(
              "relative inline-flex h-8 min-w-0 items-center justify-center gap-1.5 border-b-2 pb-0.5 text-xs font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring -mb-px",
              selected
                ? "border-foreground text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            data-testid={`live-center-tab-${tab.id}`}
            id={`${titleId}-tab-${tab.id}`}
            key={tab.id}
            onClick={() => onSelectView(tab.id)}
            onKeyDown={(event) => handleTabKeyDown(event, index)}
            ref={(node) => {
              tabButtonRefs.current[index] = node;
            }}
            role="tab"
            tabIndex={selected || (!hasSelectedTab && index === 0) ? 0 : -1}
            title={
              tab.count !== undefined && tab.count > 0
                ? `${tab.label} ${tab.count}`
                : tab.label
            }
            type="button"
          >
            {tab.liveDot ? (
              <span aria-hidden="true" className={LIVE_CENTER_LIVE_DOT} />
            ) : null}
            <span className="truncate">{tab.label}</span>
            {tab.count !== undefined && tab.count > 0 ? (
              <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                {tab.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
