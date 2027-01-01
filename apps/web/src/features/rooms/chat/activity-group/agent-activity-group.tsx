import "@/app/reading-flow-lingerx.css";
import { CalmProgressRing } from "../reading-flow-lingerx/calm-progress-ring";
import {
  extractActivityGroupSubjectIds,
  makeLiveNarrationRoomKey,
  setThreadTailActivityGroup,
} from "../reading-flow-lingerx/live-narration-sync";
import {
  AiBrain02Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Globe02Icon,
  InformationCircleIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Icon } from "@/components/ui/icon";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubMessage,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import type { Translation } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cardNoticeLines } from "../../cards/card-notice";
import { ActorAvatar } from "../../members/actor-avatar";
import { focusPulseAttributes } from "../../source-jump";
import type { TenantRunningTask } from "../../use-room-activity";
import { applySearchTermHighlight } from "../search-term-highlight";
import {
  activityStatusLabel,
  formatEntrySummaryLine,
  formatMemoryDiffCounts,
  formatRoomNoticePreview,
  selectHeaderIconMarks,
  type ActivityEntry,
  type RoomNoticeActivityEntry,
} from "./activity-group-model";
import { activityGroupMessages as m } from "./activity-group.messages";
import {
  ActivityIconStack,
  ActivityStatusGlyphIcon,
} from "./activity-status-icon";
import { activitySummaryMessages as sm } from "./summary-lingerx/activity-summary.messages";
import { useActivityGroupSummary } from "./summary-lingerx/use-activity-group-summary";

export interface AgentActivityGroupCallbacks {
  readonly onInspectEntry: (entry: ActivityEntry) => void;
  readonly onInspectTask?: (task: TenantRunningTask) => void;
  readonly onInspectWorkItem?: (workItem: TeamHubWorkItem) => void;
  readonly onNavigateWebSearch?: () => void;
  readonly onOpenDirectChat?: (actorId: string) => void;
  readonly onOpenProfile: (actorId: string) => void;
}

interface AgentActivityGroupProps extends AgentActivityGroupCallbacks {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly currentActorId?: string;
  readonly defaultExpanded?: boolean;
  readonly entries: readonly ActivityEntry[];
  readonly focusedMessageHighlight?: string | null;
  readonly focusedMessageId?: string | null;
  readonly focusedMessageNonce?: number | null;
  readonly groupKey: string;
  readonly roomId?: string;
  readonly settled?: boolean;
  readonly tenantId?: string;
}

function entryMessageId(entry: ActivityEntry): string | undefined {
  switch (entry.kind) {
    case "agent_comm":
    case "agent_dispatch":
    case "agent_progress":
    case "room_notice":
    case "settled_card":
      return entry.message.id;
    default:
      return undefined;
  }
}

/**
 * Orca-style collapsible activity updates group for Agent-to-Agent comms,
 * cross-agent dispatches, notices, settled approvals, delegated tasks, and
 * memory updates. Collapsed by default so background coordination never floods
 * the main conversation lane.
 */
export const AgentActivityGroup = memo(function AgentActivityGroup({
  actorDisplayNames,
  currentActorId,
  defaultExpanded = false,
  entries,
  focusedMessageHighlight,
  focusedMessageId,
  focusedMessageNonce,
  groupKey,
  onInspectEntry,
  onInspectTask,
  onInspectWorkItem,
  onNavigateWebSearch,
  onOpenDirectChat,
  onOpenProfile,
  roomId,
  settled,
  tenantId,
}: AgentActivityGroupProps) {
  const translation = useTranslation();
  const { t } = translation;
  const timelineId = useId();
  const [userExpanded, setUserExpanded] = useState(defaultExpanded);
  const [dismissedFocusKey, setDismissedFocusKey] = useState<string | null>(
    null,
  );

  const focusedEntryId = useMemo(() => {
    if (!focusedMessageId) return undefined;
    const match = entries.find(
      (entry) => entryMessageId(entry) === focusedMessageId,
    );
    return match?.id;
  }, [entries, focusedMessageId]);

  const activeFocusKey = focusedEntryId
    ? `${focusedEntryId}:${focusedMessageNonce ?? 0}`
    : null;
  const autoExpandedForFocus = Boolean(
    activeFocusKey && dismissedFocusKey !== activeFocusKey,
  );
  const expanded = userExpanded || autoExpandedForFocus;

  const headerMarks = useMemo(() => selectHeaderIconMarks(entries), [entries]);
  const latestEntry = entries.at(-1);
  const latestSummary = useMemo(
    () =>
      latestEntry
        ? formatEntrySummaryLine(latestEntry, {
            actorDisplayNames,
            currentActorId,
            translation,
          })
        : "",
    [actorDisplayNames, currentActorId, latestEntry, translation],
  );

  const aiSummary = useActivityGroupSummary({
    actorDisplayNames,
    entries,
    roomId,
    settled,
  });
  const displaySummary = aiSummary.text || latestSummary;
  const previewTooltip =
    aiSummary.text && latestSummary
      ? t(sm.latestStepTooltip, { step: latestSummary })
      : undefined;

  const countLabel = t(m.updatesCount, { count: entries.length });
  const headerAriaLabel = displaySummary
    ? t(m.groupAriaLabel, { count: countLabel, preview: displaySummary })
    : countLabel;

  const isLiveGroup = settled === false;
  const narrationRoomKey = useMemo(
    () => makeLiveNarrationRoomKey(tenantId, roomId),
    [roomId, tenantId],
  );
  const subjectIds = useMemo(
    () => (isLiveGroup ? extractActivityGroupSubjectIds(entries) : null),
    [entries, isLiveGroup],
  );
  useEffect(() => {
    if (!narrationRoomKey || !isLiveGroup || !subjectIds) return;
    setThreadTailActivityGroup(narrationRoomKey, groupKey, subjectIds);
    return () => {
      setThreadTailActivityGroup(narrationRoomKey, groupKey, null);
    };
  }, [groupKey, isLiveGroup, narrationRoomKey, subjectIds]);

  const handleToggle = () => {
    if (expanded) {
      setUserExpanded(false);
      if (activeFocusKey) {
        setDismissedFocusKey(activeFocusKey);
      }
    } else {
      setUserExpanded(true);
    }
  };

  if (entries.length === 0) return null;

  return (
    <div
      className="my-1 w-full min-w-0 max-w-full"
      data-activity-group="true"
      data-activity-group-count={entries.length}
      data-activity-group-expanded={expanded ? "true" : "false"}
      data-activity-group-key={groupKey}
      data-unified-timeline="true"
    >
      <button
        aria-controls={timelineId}
        aria-expanded={expanded}
        aria-label={headerAriaLabel}
        className="group/activity-header flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md py-1 pr-1.5 pl-1 text-left text-[13px] leading-5 text-app-muted transition-colors hover:bg-app-activity-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-app-focus"
        data-activity-group-toggle="true"
        onClick={handleToggle}
        type="button"
      >
        {isLiveGroup ? (
          <span
            aria-hidden="true"
            className="flex size-4 shrink-0 items-center justify-center text-app-muted"
            data-timeline-node-icon="true"
          >
            <CalmProgressRing size={14} />
          </span>
        ) : null}
        <ActivityIconStack marks={headerMarks} />
        <span
          aria-hidden="true"
          className="shrink-0 whitespace-nowrap font-medium text-app-ink tabular-nums"
          data-activity-group-count-label="true"
        >
          {countLabel}
        </span>
        {displaySummary ? (
          <>
            <span
              aria-hidden="true"
              className="shrink-0 select-none text-app-muted/70"
            >
              ·
            </span>
            <span
              aria-hidden="true"
              className="min-w-0 flex-1 truncate text-app-muted opacity-100 starting:opacity-0 transition-opacity duration-200 motion-reduce:transition-none"
              data-activity-group-preview="true"
              data-activity-group-summary-source={
                aiSummary.text ? "ai" : "fallback"
              }
              key={
                aiSummary.text ? `ai:${aiSummary.segmentKey}` : latestEntry?.id
              }
              title={previewTooltip}
            >
              {displaySummary}
            </span>
          </>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center text-app-activity-chevron transition-[opacity,transform] duration-150 motion-reduce:transition-none",
            expanded
              ? "rotate-90 opacity-90"
              : "opacity-60 group-hover/activity-header:opacity-100 group-focus-visible/activity-header:opacity-100",
          )}
        >
          <Icon icon={ArrowRight01Icon} size={13} />
        </span>
      </button>

      {expanded ? (
        <div
          aria-label={t(m.timelineAriaLabel)}
          className="reading-flow-activity-rail mt-1 flex min-w-0 flex-col gap-0.5"
          data-activity-group-timeline="true"
          data-unified-rail="true"
          id={timelineId}
          role="list"
        >
          {entries.map((entry) => {
            const msgId = entryMessageId(entry);
            const isFocused = Boolean(
              focusedMessageId && msgId === focusedMessageId,
            );
            return (
              <AgentActivityRow
                actorDisplayNames={actorDisplayNames}
                currentActorId={currentActorId}
                entry={entry}
                focusHighlight={isFocused ? focusedMessageHighlight : undefined}
                focusNonce={isFocused ? focusedMessageNonce : undefined}
                focused={isFocused}
                key={entry.id}
                onInspectEntry={onInspectEntry}
                onInspectTask={onInspectTask}
                onInspectWorkItem={onInspectWorkItem}
                onNavigateWebSearch={onNavigateWebSearch}
                onOpenDirectChat={onOpenDirectChat}
                onOpenProfile={onOpenProfile}
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
});

/**
 * Compact single-line activity row for a standalone Agent-to-Agent message or
 * cross-Agent dispatch so even a single coordination message stays unobtrusive.
 */
export const AgentActivitySingleRow = memo(function AgentActivitySingleRow({
  actorDisplayNames,
  currentActorId,
  entry,
  focused,
  focusHighlight,
  focusNonce,
  onInspectEntry,
  onInspectTask,
  onInspectWorkItem,
  onNavigateWebSearch,
  onOpenDirectChat,
  onOpenProfile,
}: AgentActivityGroupCallbacks & {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly currentActorId?: string;
  readonly entry: ActivityEntry;
  readonly focused?: boolean;
  readonly focusHighlight?: string | null;
  readonly focusNonce?: number | null;
}) {
  return (
    <div
      className="my-1 w-full min-w-0 max-w-full"
      data-activity-single-row="true"
      role="list"
    >
      <AgentActivityRow
        actorDisplayNames={actorDisplayNames}
        currentActorId={currentActorId}
        entry={entry}
        focusHighlight={focusHighlight}
        focusNonce={focusNonce}
        focused={focused}
        onInspectEntry={onInspectEntry}
        onInspectTask={onInspectTask}
        onInspectWorkItem={onInspectWorkItem}
        onNavigateWebSearch={onNavigateWebSearch}
        onOpenDirectChat={onOpenDirectChat}
        onOpenProfile={onOpenProfile}
      />
    </div>
  );
});

function AgentActivityRow({
  actorDisplayNames,
  currentActorId,
  entry,
  focused = false,
  focusHighlight,
  focusNonce,
  onInspectEntry,
  onInspectTask,
  onInspectWorkItem,
  onNavigateWebSearch,
  onOpenDirectChat,
  onOpenProfile,
}: AgentActivityGroupCallbacks & {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly currentActorId?: string;
  readonly entry: ActivityEntry;
  readonly focused?: boolean;
  readonly focusHighlight?: string | null;
  readonly focusNonce?: number | null;
}) {
  const translation = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const msgId = entryMessageId(entry);

  useEffect(() => {
    if (!focused || !focusHighlight || !rowRef.current) return;
    return applySearchTermHighlight(rowRef.current, focusHighlight);
  }, [focused, focusHighlight]);

  useEffect(() => {
    if (!focused || !rowRef.current) return;
    if (typeof rowRef.current.scrollIntoView === "function") {
      rowRef.current.scrollIntoView({
        behavior: navigationScrollBehavior(),
        block: "center",
      });
    }
  }, [focused, focusNonce]);

  const handleActivate = () => {
    if (!entry.clickable) return;
    switch (entry.kind) {
      case "background_task":
        if (onInspectTask) {
          onInspectTask(entry.task);
          return;
        }
        onInspectEntry(entry);
        return;
      case "work_item":
        if (onInspectWorkItem) {
          onInspectWorkItem(entry.workItem);
          return;
        }
        onInspectEntry(entry);
        return;
      case "room_notice":
        handleNoticeActivate(entry, {
          onInspectEntry,
          onNavigateWebSearch,
          onOpenDirectChat,
          onOpenProfile,
        });
        return;
      default:
        onInspectEntry(entry);
    }
  };

  const { accessibleLabel, icon, lead, primary, recipient, secondary, suffix } =
    buildRowPresentation(entry, {
      actorDisplayNames,
      currentActorId,
      translation,
    });

  const pulseProps = focusPulseAttributes(focused, focusNonce);

  const rowContent = (
    <>
      <span
        aria-hidden="true"
        className="flex size-4 shrink-0 items-center justify-center"
      >
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
        {lead ? (
          <span className="shrink-0 whitespace-nowrap text-app-activity-muted">
            {lead}
          </span>
        ) : null}
        {primary ? (
          <span
            className={cn(
              "truncate",
              entry.kind === "memory_update"
                ? "shrink-0 text-app-activity-muted"
                : secondary
                  ? "max-w-[44%] shrink-0 font-medium text-foreground"
                  : "min-w-0 font-medium text-foreground",
            )}
            title={primary}
          >
            {primary}
          </span>
        ) : null}
        {recipient ? (
          <span
            className="hidden shrink-0 whitespace-nowrap text-xs text-app-activity-muted sm:inline"
            data-activity-row-recipient="true"
          >
            → {recipient}
          </span>
        ) : null}
        {secondary ? (
          <span
            className="min-w-0 shrink truncate text-app-activity-muted"
            title={secondary}
          >
            {secondary}
          </span>
        ) : null}
        {suffix ? (
          <span className="shrink-0 whitespace-nowrap text-xs text-app-activity-muted tabular-nums">
            <span aria-hidden="true" className="mr-1.5">
              ·
            </span>
            {suffix}
          </span>
        ) : null}
      </span>
      {entry.clickable ? (
        <span
          aria-hidden="true"
          className="ms-auto flex size-4 shrink-0 items-center justify-center text-app-activity-muted opacity-0 transition-opacity duration-150 group-hover/activity-row:text-foreground group-hover/activity-row:opacity-100 group-focus-visible/activity-row:opacity-100 motion-reduce:transition-none"
          data-activity-row-open-indicator="true"
        >
          <Icon icon={ArrowUpRight01Icon} size={13} />
        </span>
      ) : null}
    </>
  );

  return (
    <div
      className={cn(
        "min-w-0 max-w-full rounded-md",
        focused && "message-row-focused agent-activity-row-focused",
      )}
      data-activity-entry-id={entry.id}
      data-activity-entry-kind={entry.kind}
      data-focused={focused ? "true" : undefined}
      data-message-id={msgId}
      ref={rowRef}
      role="listitem"
      {...pulseProps}
    >
      {entry.clickable ? (
        <button
          aria-label={accessibleLabel}
          className="group/activity-row flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[13px] leading-5 transition-colors hover:bg-app-activity-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-app-focus"
          data-activity-row-interactive="true"
          onClick={handleActivate}
          type="button"
        >
          {rowContent}
        </button>
      ) : (
        <div
          className="flex min-h-7 w-full min-w-0 cursor-default items-center gap-2 rounded-md px-1.5 py-0.5 text-[13px] leading-5"
          data-activity-row-interactive="false"
        >
          {rowContent}
        </div>
      )}
    </div>
  );
}

function handleNoticeActivate(
  entry: RoomNoticeActivityEntry,
  callbacks: Pick<
    AgentActivityGroupCallbacks,
    | "onInspectEntry"
    | "onNavigateWebSearch"
    | "onOpenDirectChat"
    | "onOpenProfile"
  >,
) {
  const notice = entry.notice;
  if (!notice) return;
  if (notice.type === "agent_created") {
    if (notice.approved_by && callbacks.onOpenDirectChat) {
      callbacks.onOpenDirectChat(notice.agent.id);
      return;
    }
    callbacks.onOpenProfile(notice.agent.id);
    return;
  }
  if (notice.type === "member_added") {
    callbacks.onOpenProfile(notice.member.id);
    return;
  }
  if (notice.type === "web_search_tip") {
    if (callbacks.onNavigateWebSearch) {
      callbacks.onNavigateWebSearch();
      return;
    }
  }
  callbacks.onInspectEntry(entry);
}

function buildRowPresentation(
  entry: ActivityEntry,
  context: {
    readonly actorDisplayNames: Readonly<Record<string, string>>;
    readonly currentActorId?: string;
    readonly translation: Translation;
  },
): {
  readonly accessibleLabel: string;
  readonly icon: React.ReactNode;
  readonly lead?: string;
  readonly primary: string;
  readonly recipient?: string;
  readonly secondary?: string;
  readonly suffix?: string;
} {
  const { actorDisplayNames, currentActorId, translation } = context;
  const { t } = translation;
  const summaryLine = formatEntrySummaryLine(entry, context);

  switch (entry.kind) {
    case "agent_comm":
    case "agent_dispatch":
    case "agent_progress": {
      const senderName =
        actorDisplayNames[entry.sender.id] ?? actorDisplayName(entry.sender, t);
      const firstRecipient = entry.recipients[0];
      const recipientName = firstRecipient
        ? (actorDisplayNames[firstRecipient.id] ??
          actorDisplayName(firstRecipient, t))
        : undefined;
      const threadCount = entry.message.thread?.reply_count ?? 0;
      const suffix =
        threadCount > 0
          ? t(m.detailThreadReplies, { count: threadCount })
          : undefined;
      const secondary =
        entry.subject ||
        (entry.kind === "agent_progress"
          ? t(m.progressUpdate)
          : entry.message.raw_message);
      return {
        accessibleLabel: t(m.inspectRowAction, { summary: summaryLine }),
        icon: (
          <span className="block size-4 overflow-hidden rounded-full">
            <ActorAvatar
              actorId={entry.sender.id}
              kind={entry.sender.kind}
              name={senderName}
              showTitle={false}
              size="micro"
            />
          </span>
        ),
        primary: senderName,
        ...(recipientName ? { recipient: recipientName } : {}),
        secondary,
        ...(suffix ? { suffix } : {}),
      };
    }
    case "background_task": {
      const status = activityStatusLabel(entry.statusGlyph, t, {
        waitingApproval: entry.task.status === "waiting_for_approval",
      });
      return {
        accessibleLabel: t(m.openTaskAction, { title: entry.task.title }),
        icon: <ActivityStatusGlyphIcon glyph={entry.statusGlyph} />,
        ...(entry.task.status === "running"
          ? { lead: t(m.taskStartedLead) }
          : {}),
        primary: entry.task.title,
        ...(entry.task.latest_summary?.trim()
          ? { secondary: entry.task.latest_summary.trim() }
          : {}),
        suffix: status,
      };
    }
    case "work_item": {
      const status = activityStatusLabel(entry.statusGlyph, t, {
        waitingApproval: entry.statusKind === "waiting_for_approval",
      });
      return {
        accessibleLabel: t(m.openWorkItemAction, {
          title: entry.workItem.title,
        }),
        icon: <ActivityStatusGlyphIcon glyph={entry.statusGlyph} />,
        primary: entry.workItem.title,
        suffix: status,
      };
    }
    case "memory_update": {
      const diff = formatMemoryDiffCounts(entry.event.revision, t);
      return {
        accessibleLabel: t(m.openMemoryAction, { summary: summaryLine }),
        icon: (
          <Icon
            className="text-app-activity-muted"
            icon={AiBrain02Icon}
            size={14}
          />
        ),
        primary: t(m.memoryUpdated),
        ...(diff ? { suffix: diff } : {}),
      };
    }
    case "room_notice": {
      const parts = formatRoomNoticePreview(entry, actorDisplayNames, t);
      const notice = entry.notice;
      let icon: React.ReactNode = (
        <Icon
          className="text-app-activity-muted"
          icon={InformationCircleIcon}
          size={14}
        />
      );
      if (notice?.type === "agent_created") {
        icon = (
          <span className="block size-4 overflow-hidden rounded-full">
            <ActorAvatar
              actorId={notice.agent.id}
              kind={notice.agent.kind}
              name={notice.agent.display_name}
              showTitle={false}
              size="micro"
            />
          </span>
        );
      } else if (notice?.type === "member_added") {
        icon = (
          <span className="block size-4 overflow-hidden rounded-full">
            <ActorAvatar
              actorId={notice.member.id}
              kind={notice.member.kind}
              name={notice.member.display_name}
              showTitle={false}
              size="micro"
            />
          </span>
        );
      } else if (notice?.type === "agent_profile_changed") {
        icon = (
          <span className="block size-4 overflow-hidden rounded-full">
            <ActorAvatar
              actorId={notice.agent.id}
              kind={notice.agent.kind}
              name={notice.agent.display_name}
              showTitle={false}
              size="micro"
            />
          </span>
        );
      } else if (
        notice?.type === "web_site_access" ||
        notice?.type === "web_search_tip" ||
        notice?.type === "web_local_search_updated"
      ) {
        icon = (
          <Icon
            className="text-app-activity-muted"
            icon={Globe02Icon}
            size={14}
          />
        );
      }
      return {
        accessibleLabel: t(m.inspectRowAction, { summary: summaryLine }),
        icon,
        primary: parts.primary,
        ...(parts.secondary ? { secondary: parts.secondary } : {}),
        ...(parts.suffix ? { suffix: parts.suffix } : {}),
      };
    }
    case "settled_card": {
      const lines = cardNoticeLines(
        { card: entry.card, viewerId: currentActorId },
        translation,
      );
      const text =
        lines[0]?.parts
          .map((part) => part.text)
          .join("")
          .trim() ||
        entry.card.title ||
        entry.message.raw_message;
      const isNegative =
        entry.card.status === "denied" ||
        entry.card.status === "failed" ||
        entry.card.status === "expired";
      return {
        accessibleLabel: t(m.inspectRowAction, { summary: text }),
        icon: (
          <Icon
            className={isNegative ? "text-app-danger" : "text-app-success"}
            icon={isNegative ? Cancel01Icon : Tick02Icon}
            size={14}
          />
        ),
        primary: entry.card.requester
          ? (actorDisplayNames[entry.card.requester.id] ??
            actorDisplayName(entry.card.requester, t))
          : entry.card.title,
        secondary: text,
      };
    }
  }
}

export type ActivityTimelineMessage = TeamHubMessage;
