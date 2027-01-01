import "@/app/reading-flow-lingerx.css";
import { readingFlowMessages as rfm } from "../chat/reading-flow-lingerx/reading-flow.messages";
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowDown02Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Clock01Icon,
  CommandLineIcon,
  Loading03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubMessage,
  TeamHubRuntimePresentationEventRecord,
  TeamHubRunVisibilityKind,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ActivityMessageOutput } from "./activity-message-output";
import { ActivityThoughtBlock } from "./activity-thought-block";
import {
  CopyDiagnosticsButton,
  useQuotaResetRemaining,
} from "./failure-diagnostics-card";
import {
  activityStepTooltip,
  hasActivityDetails,
} from "./runtime-activity-details";
import {
  ActivityPureCard,
  ActivityStatusBadge,
  RuntimeActivityEntries,
} from "./runtime-activity-entries";
import { ActivityAccordion, ActivityMorphLine } from "./runtime-activity-morph";
import {
  buildActivityDisplayBlocks,
  projectRuntimeActivityPath,
  type ActivityClusterStep,
  type RuntimeActivityDisplayBlock,
  type RuntimeActivityLifecycle,
  type RuntimeActivityPathItem,
} from "./runtime-activity-path";
import { liveCenterDismissMessages as dm } from "../action-center/live-center-dismiss.messages";
import {
  formatFailureTimestamp,
  formatRuntimeFailureDiagnostics,
  isQuotaResetInPast,
  runtimeExecutableOverrideHint,
  runtimeFailureDiagnostic,
  runtimeFailureMessage,
  runtimeRunTriggerLabel,
} from "./runtime-failure-message";
import {
  isAbnormalActivityOutcome,
  runtimeActivityOutcomeLabel,
  runtimeFollowUpWarning,
  runtimeQueueLabel,
  runtimeQueuedStatusLabel,
} from "./runtime-live-status";
import {
  runtimeStoppedEvent,
  type RuntimeExecutionFailure,
} from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import {
  activityPhaseLabel,
  toolGroupPresentation,
  toolPresentation,
} from "./runtime-tool-presentation";
import { TaskActivityBlock } from "./task-activity-block";
import {
  isTeamHubActivityEntries,
  teamHubErrorBadgeKind,
  teamHubOperationKey,
} from "./teamhub-error";
import {
  useWaitingBackgroundLiveElapsed,
  waitingBackgroundCommandPreview,
  waitingBackgroundPrimaryLabel,
  waitingBackgroundUnresponsiveLabel,
  type WaitingBackgroundSummary,
} from "./waiting-background-presentation";

const EMPTY_MESSAGES: readonly TeamHubMessage[] = [];
const RECENT_BLOCK_LIMIT = 8;
const FOLLOW_BOTTOM_THRESHOLD_PX = 32;
const SCROLL_FAB_THRESHOLD_PX = 36;

export interface RuntimeActivityRunMetadata {
  agentDisplayName?: string;
  attemptCount?: number;
  failedAt?: string;
  failure?: RuntimeExecutionFailure;
  roomId?: string;
  runId?: string;
  stopReason?: string;
  visibilityKind?: TeamHubRunVisibilityKind;
  visibilityTitle?: string;
}

function stripHiddenWaitingNotices(
  blocks: RuntimeActivityDisplayBlock[],
  hideWaitingStatusNotice: boolean,
): RuntimeActivityDisplayBlock[] {
  if (!hideWaitingStatusNotice) return blocks;
  return blocks.filter(
    (block) =>
      !(block.kind === "status_notice" && block.stateKind !== "thinking"),
  );
}

export function RuntimeActivityPath({
  messages = EMPTY_MESSAGES,
  records,
  lifecycle = "active",
  embedded = false,
  emptyLiveStatus,
  emptyLiveStatusWarning = false,
  focusActivityId,
  focusActivityNonce,
  hideWaitingStatusNotice = false,
  now,
  queueAhead,
  roomId,
  runMetadata,
  startedAt,
  updatedAt,
  useTaskQueueStatus = false,
  waitingBackgroundStaleThresholdMs,
  waitingForDecision = false,
  onSelectMessage,
}: {
  messages?: readonly TeamHubMessage[];
  lifecycle?: RuntimeActivityLifecycle;
  embedded?: boolean;
  emptyLiveStatus?: string;
  emptyLiveStatusWarning?: boolean;
  focusActivityId?: string;
  focusActivityNonce?: number;
  hideWaitingStatusNotice?: boolean;
  /** Optional clock override (unix ms) for deterministic wait-duration tests. */
  now?: number;
  queueAhead?: number;
  roomId?: string;
  records: readonly TeamHubRuntimePresentationEventRecord[];
  runMetadata?: RuntimeActivityRunMetadata;
  startedAt?: string;
  updatedAt?: string;
  useTaskQueueStatus?: boolean;
  /** Optional override for the silent waiting_background soft-warning threshold. */
  waitingBackgroundStaleThresholdMs?: number;
  waitingForDecision?: boolean;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
}) {
  const t = useT();
  const messagesById = useMemo(
    () => new Map(messages.map((message) => [message.id, message])),
    [messages],
  );
  const items = useMemo(() => {
    const path = projectRuntimeActivityPath(
      records,
      replyTextById(messages),
      waitingForDecision ? "paused" : lifecycle,
    );
    if (!waitingForDecision) return path;
    return path.flatMap((item): RuntimeActivityPathItem[] =>
      item.kind !== "outcome" || item.tone === "attention"
        ? [item]
        : item.unconfirmedFollowUps
          ? [{ key: item.key, kind: "outcome", tone: "attention" }]
          : [],
    );
  }, [messages, records, lifecycle, waitingForDecision]);
  const stopped = useMemo(() => runtimeStoppedEvent(records), [records]);
  const isRunActive = lifecycle === "active" && !waitingForDecision && !stopped;
  const frontierWaiting = useMemo(
    () =>
      isRunActive &&
      items.some(
        (item) =>
          item.kind === "status_notice" &&
          item.active &&
          item.stateKind !== "thinking",
      ),
    [isRunActive, items],
  );

  const containerRef = useRef<HTMLOListElement>(null);
  const shouldFollowLatestRef = useRef(true);
  const [showEarlier, setShowEarlier] = useState(false);
  const [showScrollFab, setShowScrollFab] = useState(false);
  const [localFocus, setLocalFocus] = useState<{
    activityId: string;
    nonce: number;
    baseExternalKey?: string;
  } | null>(null);
  const [highlightedActivityId, setHighlightedActivityId] = useState<
    string | null
  >(null);
  const localFocusNonceRef = useRef(0);

  const externalFocusKey = focusActivityId
    ? `ext:${focusActivityId}:${focusActivityNonce ?? 0}`
    : undefined;

  const locateActivity = useCallback(
    (activityId: string) => {
      localFocusNonceRef.current += 1;
      setLocalFocus({
        activityId,
        nonce: localFocusNonceRef.current,
        baseExternalKey: externalFocusKey,
      });
    },
    [externalFocusKey],
  );

  const effectiveLocalFocus =
    localFocus && localFocus.baseExternalKey === externalFocusKey
      ? localFocus
      : null;
  const activeFocus = effectiveLocalFocus
    ? {
        activityId: effectiveLocalFocus.activityId,
        key: `loc:${effectiveLocalFocus.activityId}:${effectiveLocalFocus.nonce}`,
      }
    : focusActivityId && externalFocusKey
      ? { activityId: focusActivityId, key: externalFocusKey }
      : undefined;

  const conciseBlocks = useMemo(
    () =>
      stripHiddenWaitingNotices(
        buildActivityDisplayBlocks(items, {
          includeIntermediate: false,
          isRunActive,
        }),
        hideWaitingStatusNotice,
      ),
    [items, isRunActive, hideWaitingStatusNotice],
  );
  const fullBlocks = useMemo(
    () =>
      stripHiddenWaitingNotices(
        buildActivityDisplayBlocks(items, {
          includeIntermediate: true,
          isRunActive,
        }),
        hideWaitingStatusNotice,
      ),
    [items, isRunActive, hideWaitingStatusNotice],
  );
  const blocks = showEarlier ? fullBlocks : conciseBlocks;
  const conciseTrailing = conciseBlocks.at(-1);
  const hasConciseTrailingLiveBlock =
    conciseTrailing?.kind === "phase" ||
    conciseTrailing?.kind === "status_notice";
  // Reserve one slot in the recent-history window when the fallback live notice
  // stands in for a trailing phase across split snapshots so row count and
  // "Show all activity" never jump during phase handoffs.
  const reserveFallbackSlot =
    isRunActive &&
    !frontierWaiting &&
    Boolean(emptyLiveStatus) &&
    !hasConciseTrailingLiveBlock &&
    !conciseBlocks.some(
      (block) =>
        (block.kind === "action_cluster" && block.live) ||
        ((block.kind === "thinking" || block.kind === "task") && block.active),
    );
  const recentLimit = reserveFallbackSlot
    ? RECENT_BLOCK_LIMIT - 1
    : RECENT_BLOCK_LIMIT;
  const recentBlocks = conciseBlocks.filter(
    (block, index) =>
      index >= conciseBlocks.length - recentLimit ||
      block.kind === "plan" ||
      (block.kind === "task" && isAbnormalActivityOutcome(block.outcome)) ||
      (block.kind === "action_cluster" &&
        (block.live ||
          block.steps.some(
            (step) =>
              isAbnormalActivityOutcome(step.outcome) &&
              !(
                step.outcome === "failed" &&
                isTeamHubActivityEntries(step.entries)
              ),
          ))),
  );
  const omittedOlderBlocks = conciseBlocks.length - recentBlocks.length;
  const omittedIntermediateSteps = Math.max(
    0,
    countDisplayEntries(fullBlocks) - countDisplayEntries(conciseBlocks),
  );
  const earlierCount = omittedOlderBlocks + omittedIntermediateSteps;
  const visibleBlocks = showEarlier ? fullBlocks : recentBlocks;
  const showLiveNotice =
    isRunActive &&
    !frontierWaiting &&
    Boolean(emptyLiveStatus) &&
    !visibleBlocks.some(
      (block) =>
        block.kind === "phase" ||
        block.kind === "status_notice" ||
        (block.kind === "action_cluster" && block.live) ||
        ((block.kind === "thinking" || block.kind === "task") && block.active),
    );
  const trailingBlock = visibleBlocks.at(-1);
  const hasTrailingLiveBlock =
    trailingBlock?.kind === "phase" || trailingBlock?.kind === "status_notice";
  const bodyBlocks = hasTrailingLiveBlock
    ? visibleBlocks.slice(0, -1)
    : visibleBlocks;
  const trailingWaitingBackground =
    trailingBlock?.kind === "status_notice" &&
    trailingBlock.stateKind === "waiting_background"
      ? trailingBlock
      : undefined;
  const trailingLiveNotice = trailingWaitingBackground
    ? undefined
    : trailingBlock?.kind === "phase" || trailingBlock?.kind === "status_notice"
      ? liveNoticePresentation(t, trailingBlock, queueAhead, useTaskQueueStatus)
      : showLiveNotice && emptyLiveStatus
        ? {
            text: emptyLiveStatus,
            thinking: false,
            warning: emptyLiveStatusWarning,
          }
        : undefined;
  const latestKey = blocks.at(-1)?.key;

  const focusTargetActivityId = activeFocus?.activityId;
  const focusTargetKey = activeFocus?.key;
  const targetNeedsEarlier = useMemo(() => {
    if (!focusTargetActivityId || showEarlier) return false;
    const inVisible = visibleBlocks.some(
      (block) =>
        block.kind === "action_cluster" &&
        block.steps.some((step) => step.id === focusTargetActivityId),
    );
    if (inVisible) return false;
    return fullBlocks.some(
      (block) =>
        block.kind === "action_cluster" &&
        block.steps.some((step) => step.id === focusTargetActivityId),
    );
  }, [focusTargetActivityId, fullBlocks, showEarlier, visibleBlocks]);

  useEffect(() => {
    if (targetNeedsEarlier) {
      setShowEarlier(true);
    }
  }, [targetNeedsEarlier]);

  useEffect(() => {
    if (!focusTargetActivityId || !focusTargetKey) return;
    const container = containerRef.current;
    if (!container) return;
    const targetNode = Array.from(
      container.querySelectorAll<HTMLElement>("[data-activity-id]"),
    ).find((node) => node.dataset.activityId === focusTargetActivityId);
    if (!targetNode) return;
    shouldFollowLatestRef.current = false;
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof targetNode.scrollIntoView === "function") {
      targetNode.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "center",
      });
    }
    setHighlightedActivityId(focusTargetActivityId);
    const timer = window.setTimeout(() => {
      setHighlightedActivityId((current) =>
        current === focusTargetActivityId ? null : current,
      );
    }, 2_200);
    return () => window.clearTimeout(timer);
  }, [focusTargetActivityId, focusTargetKey, showEarlier, blocks.length]);

  const updateScrollState = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    shouldFollowLatestRef.current =
      distanceFromBottom <= FOLLOW_BOTTOM_THRESHOLD_PX;
    setShowScrollFab(!embedded && distanceFromBottom > SCROLL_FAB_THRESHOLD_PX);
  }, [embedded]);

  useEffect(() => {
    if (embedded) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => updateScrollState());
    observer.observe(container);
    return () => observer.disconnect();
  }, [embedded, updateScrollState]);

  useEffect(() => {
    if (embedded || !shouldFollowLatestRef.current) return;
    const container = containerRef.current;
    if (!container) return;
    const animationFrame = requestAnimationFrame(() => {
      if (!container.lastElementChild) return;
      const reduceMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const top = Math.max(0, container.scrollHeight - container.clientHeight);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({
          behavior: reduceMotion ? "auto" : "smooth",
          top,
        });
      } else {
        container.scrollTop = top;
      }
      setShowScrollFab(false);
    });
    return () => cancelAnimationFrame(animationFrame);
  }, [latestKey, blocks.length, showLiveNotice, showEarlier, embedded]);

  const scrollToBottom = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    shouldFollowLatestRef.current = true;
    const reduceMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const top = Math.max(0, container.scrollHeight - container.clientHeight);
    if (typeof container.scrollTo === "function") {
      container.scrollTo({
        behavior: reduceMotion ? "auto" : "smooth",
        top,
      });
    } else {
      container.scrollTop = top;
    }
    setShowScrollFab(false);
  }, []);

  const list = (
    <ol
      aria-label={t(m.activityLog)}
      className={
        embedded
          ? "reading-flow-timeline-list bg-card px-4 py-3 text-[13px] font-normal text-app-muted"
          : "reading-flow-timeline-list workspace-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain bg-card px-[26px] pt-2 pb-[76px] text-[13px] font-normal text-app-muted"
      }
      data-unified-activity-rail="true"
      onScroll={updateScrollState}
      ref={containerRef}
    >
      {startedAt &&
      !frontierWaiting &&
      !(showLiveNotice && emptyLiveStatusWarning) ? (
        <ActivityElapsedBar
          isRunActive={isRunActive}
          startedAt={startedAt}
          toolCallCount={countToolCallSteps(fullBlocks)}
          updatedAt={updatedAt}
        />
      ) : null}
      {earlierCount > 0 || showEarlier ? (
        <li className="mb-3" data-timeline-earlier-toggle="true">
          <button
            className="inline-flex min-h-7 cursor-pointer items-center rounded-md px-1 text-[12px] font-normal text-app-activity-muted transition-colors hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
            onClick={() => {
              const next = !showEarlier;
              shouldFollowLatestRef.current = !next;
              setShowEarlier(next);
            }}
            type="button"
          >
            {showEarlier
              ? t(m.showLessActivity)
              : t(m.showAllActivity, { count: earlierCount })}
          </button>
        </li>
      ) : null}
      {bodyBlocks.map((block) => (
        <RuntimeActivityDisplayRow
          block={block}
          focusActivityId={focusTargetActivityId}
          focusTargetKey={focusTargetKey}
          highlightedActivityId={highlightedActivityId}
          key={block.key}
          message={
            block.kind === "reply" && block.messageId
              ? messagesById.get(block.messageId)
              : undefined
          }
          onSelectMessage={onSelectMessage}
          queueAhead={queueAhead}
          roomId={roomId}
          runMetadata={runMetadata}
          useTaskQueueStatus={useTaskQueueStatus}
        />
      ))}
      {waitingForDecision ? (
        <li className="flex items-center gap-2 text-app-muted">
          <span
            aria-hidden="true"
            className="inline-block size-1.5 shrink-0 rounded-full bg-app-warning ring-2 ring-(--app-status-warning-border)"
            data-calm-status="attention"
          />
          {t(m.waitingForDecision)}
        </li>
      ) : null}
      {trailingWaitingBackground ? (
        <WaitingBackgroundActivityNotice
          active={isRunActive}
          clockNowOverride={now}
          key="live-waiting-background-notice"
          noticeKey={trailingWaitingBackground.key}
          onLocateActivity={locateActivity}
          staleThresholdMs={waitingBackgroundStaleThresholdMs}
          summary={trailingWaitingBackground.waitingBackground}
        />
      ) : trailingLiveNotice ? (
        <ActivityStatusNotice
          key="live-status-notice"
          morphKey={trailingLiveNotice.morphKey}
          text={trailingLiveNotice.text}
          thinking={trailingLiveNotice.thinking}
          warning={trailingLiveNotice.warning}
        />
      ) : null}
    </ol>
  );

  if (embedded) return list;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-card">
      {list}
      <button
        aria-hidden={!showScrollFab || undefined}
        aria-label={t(m.scrollToBottom)}
        className={cn(
          "activity-scroll-fab absolute bottom-5 left-1/2 z-10 flex size-9 -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-app-activity-hairline bg-card text-app-activity-muted-hover hover:text-app-ink active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus",
          showScrollFab
            ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
            : "pointer-events-none translate-y-2.5 scale-[0.92] opacity-0",
        )}
        data-testid="activity-scroll-to-bottom"
        onClick={scrollToBottom}
        tabIndex={showScrollFab ? 0 : -1}
        title={t(m.scrollToBottom)}
        type="button"
      >
        <Icon icon={ArrowDown02Icon} size={16} />
      </button>
    </div>
  );
}

function countDisplayEntries(blocks: readonly RuntimeActivityDisplayBlock[]) {
  let count = 0;
  for (const block of blocks) {
    count += block.kind === "action_cluster" ? block.steps.length : 1;
  }
  return count;
}

function countToolCallSteps(
  blocks: readonly RuntimeActivityDisplayBlock[],
): number {
  let count = 0;
  for (const block of blocks) {
    if (block.kind === "action_cluster") {
      count += block.steps.length;
    }
  }
  return count;
}

function ActivityElapsedBar({
  isRunActive,
  startedAt,
  toolCallCount = 0,
  updatedAt,
}: {
  isRunActive: boolean;
  startedAt: string;
  toolCallCount?: number;
  updatedAt?: string;
}) {
  const t = useT();
  const startMs = Date.parse(startedAt);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunActive || !Number.isFinite(startMs)) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRunActive, startMs]);

  if (!Number.isFinite(startMs)) return null;

  const settledMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  const endMs = !isRunActive && Number.isFinite(settledMs) ? settledMs : nowMs;
  const seconds = Math.max(0, Math.round((endMs - startMs) / 1000));

  return (
    <li
      className="mb-5 border-b border-dashed border-app-activity-dashed pb-3 text-[13px] leading-[1.4] font-normal text-app-activity-muted tabular-nums"
      data-testid="activity-elapsed-bar"
    >
      <span className={isRunActive ? "activity-shimmer" : undefined}>
        {isRunActive
          ? t(m.elapsedWorking, { seconds })
          : t(m.elapsedWorked, { seconds })}
      </span>
      {!isRunActive && toolCallCount > 0 ? (
        <span className="ml-1.5 text-app-muted">
          · {t(rfm.toolCallsCount, { count: toolCallCount })}
        </span>
      ) : null}
    </li>
  );
}

function ActivityStatusNotice({
  morphKey,
  text,
  thinking = false,
  warning = false,
}: {
  morphKey?: string;
  text: string;
  thinking?: boolean;
  warning?: boolean;
}) {
  return (
    <li className="mb-5 last:mb-0">
      <ActivityMorphLine
        className={warning ? "text-app-warning" : undefined}
        icon={thinking ? Loading03Icon : Clock01Icon}
        morphKey={morphKey}
        shimmer={!warning}
        text={text}
      />
    </li>
  );
}

function WaitingBackgroundActivityNotice({
  active,
  clockNowOverride,
  noticeKey,
  onLocateActivity,
  staleThresholdMs,
  summary,
}: {
  active: boolean;
  clockNowOverride?: number;
  noticeKey: string;
  onLocateActivity?: (activityId: string) => void;
  staleThresholdMs?: number;
  summary?: WaitingBackgroundSummary;
}) {
  const t = useT();
  const elapsed = useWaitingBackgroundLiveElapsed({
    active,
    clockNowOverride,
    scopeKey: noticeKey,
    staleThresholdMs,
    t,
    timing: summary?.timing,
  });
  const primaryLabel = waitingBackgroundPrimaryLabel(t, summary);
  const commandPreview = waitingBackgroundCommandPreview(t, summary, "panel");
  const primaryActivityId = summary?.primaryActivityId;
  const commandTooltip = summary?.fullCommandTooltip ?? commandPreview;

  if (elapsed.isStale) {
    return (
      <li
        className="mb-5 last:mb-0"
        data-testid="activity-waiting-background-stale"
      >
        <div className="rounded-lg border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-3 py-2 text-(--app-status-warning-text)">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 inline-flex size-[15px] shrink-0 items-center justify-center">
              <Icon icon={Alert02Icon} size={14} />
            </span>
            <span className="min-w-0 flex-1 text-[12.5px] leading-[18px] font-medium">
              {waitingBackgroundUnresponsiveLabel(
                t,
                summary,
                elapsed.durationLabel,
              )}
            </span>
          </div>
          {commandPreview ? (
            <div className="mt-1.5 pl-[23px]">
              {primaryActivityId && onLocateActivity ? (
                <button
                  aria-label={t(m.waitingBackgroundLocateCommand)}
                  className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-(--app-status-warning-border)/45 bg-card/70 px-2 py-0.5 text-left text-[11.5px] leading-4 text-(--app-status-warning-text) transition-colors hover:bg-card focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                  data-testid="activity-waiting-bg-locate"
                  onClick={() => onLocateActivity(primaryActivityId)}
                  title={commandTooltip}
                  type="button"
                >
                  <Icon className="shrink-0" icon={CommandLineIcon} size={12} />
                  <code className="min-w-0 truncate font-mono">
                    {commandPreview}
                  </code>
                </button>
              ) : (
                <span
                  className="inline-flex max-w-full items-center gap-1.5 text-[11.5px] leading-4 opacity-90"
                  title={commandTooltip}
                >
                  <Icon className="shrink-0" icon={CommandLineIcon} size={12} />
                  <code className="min-w-0 truncate font-mono">
                    {commandPreview}
                  </code>
                </span>
              )}
            </div>
          ) : null}
        </div>
      </li>
    );
  }

  return (
    <li className="mb-5 last:mb-0" data-testid="activity-waiting-background">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <ActivityMorphLine icon={Clock01Icon} shimmer text={primaryLabel} />
        {elapsed.durationLabel ? (
          <span
            className="shrink-0 text-[12px] leading-[21px] text-app-activity-muted tabular-nums"
            data-testid="activity-waiting-bg-duration"
          >
            ·{" "}
            {t(m.waitingBackgroundWaitedFor, {
              duration: elapsed.durationLabel,
            })}
          </span>
        ) : null}
      </div>
      {commandPreview ? (
        <div className="mt-1.5 pl-[22px]">
          {primaryActivityId && onLocateActivity ? (
            <button
              aria-label={t(m.waitingBackgroundLocateCommand)}
              className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border/70 bg-app-surface-soft/70 px-2 py-0.5 text-left text-[12px] leading-4 text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
              data-testid="activity-waiting-bg-locate"
              onClick={() => onLocateActivity(primaryActivityId)}
              title={commandTooltip}
              type="button"
            >
              <Icon
                className="shrink-0 text-app-muted"
                icon={CommandLineIcon}
                size={12}
              />
              <code className="min-w-0 truncate font-mono text-[11.5px]">
                {commandPreview}
              </code>
            </button>
          ) : (
            <span
              className="inline-flex max-w-full items-center gap-1.5 text-[12px] leading-4 text-app-activity-muted"
              title={commandTooltip}
            >
              <Icon className="shrink-0" icon={CommandLineIcon} size={12} />
              <code className="min-w-0 truncate font-mono text-[11.5px]">
                {commandPreview}
              </code>
            </span>
          )}
        </div>
      ) : null}
    </li>
  );
}

function liveNoticePresentation(
  t: ReturnType<typeof useT>,
  block: Extract<
    RuntimeActivityDisplayBlock,
    { kind: "phase" | "status_notice" }
  >,
  queueAhead?: number,
  useTaskQueueStatus = false,
): { morphKey?: string; text: string; thinking: boolean; warning: boolean } {
  if (block.kind === "phase") {
    return {
      morphKey:
        block.activity.kind === "response" &&
        block.activity.title === "prefilling_context"
          ? `prefilling_context:${block.activity.activityId}`
          : undefined,
      text: activityPhaseLabel(t, block.activity) ?? block.activity.title,
      thinking: false,
      warning: false,
    };
  }
  const state = block.stateKind;
  return {
    text:
      state === "queued"
        ? useTaskQueueStatus
          ? runtimeQueuedStatusLabel(t, block.queueAhead ?? queueAhead)
          : runtimeQueueLabel(t, block.queueAhead ?? queueAhead)
        : state === "yielded"
          ? runtimeQueuedStatusLabel(t, block.queueAhead)
          : t(
              state === "thinking"
                ? m.stateThinking
                : state === "loading_local_model"
                  ? m.loadingLocalModel
                  : m.stateWaitingBackground,
            ),
    thinking: state === "thinking",
    warning:
      useTaskQueueStatus &&
      (state === "queued" ||
        state === "yielded" ||
        state === "loading_local_model"),
  };
}

function RuntimeActivityDisplayRow({
  block,
  focusActivityId,
  focusTargetKey,
  highlightedActivityId,
  message,
  onSelectMessage,
  queueAhead,
  roomId,
  runMetadata,
  useTaskQueueStatus = false,
}: {
  block: RuntimeActivityDisplayBlock;
  focusActivityId?: string;
  focusTargetKey?: string;
  highlightedActivityId?: string | null;
  message?: TeamHubMessage;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  queueAhead?: number;
  roomId?: string;
  runMetadata?: RuntimeActivityRunMetadata;
  useTaskQueueStatus?: boolean;
}) {
  const t = useT();
  if (block.kind === "phase" || block.kind === "status_notice") {
    const notice = liveNoticePresentation(
      t,
      block,
      queueAhead,
      useTaskQueueStatus,
    );
    return (
      <ActivityStatusNotice
        morphKey={notice.morphKey}
        text={notice.text}
        thinking={notice.thinking}
        warning={notice.warning}
      />
    );
  }
  if (block.kind === "thinking") {
    return (
      <ActivityThoughtBlock
        active={block.active}
        className="mb-3 last:mb-0"
        text={block.title}
      />
    );
  }
  if (block.kind === "action_cluster") {
    return (
      <ActionClusterRow
        block={block}
        focusActivityId={focusActivityId}
        focusTargetKey={focusTargetKey}
        highlightedActivityId={highlightedActivityId}
      />
    );
  }
  if (block.kind === "task") {
    return (
      <TaskActivityBlock
        active={block.active}
        command={block.command}
        outcome={block.outcome}
        taskId={block.taskId}
      />
    );
  }
  if (block.kind === "plan") {
    return <PlanRow item={block} />;
  }
  if (block.kind === "reply") {
    return (
      <ReplyRow
        item={block}
        message={message}
        onSelectMessage={onSelectMessage}
        roomId={roomId}
      />
    );
  }
  return <OutcomeRow item={block} runMetadata={runMetadata} />;
}

function ActionClusterRow({
  block,
  focusActivityId,
  focusTargetKey,
  highlightedActivityId,
}: {
  block: Extract<RuntimeActivityDisplayBlock, { kind: "action_cluster" }>;
  focusActivityId?: string;
  focusTargetKey?: string;
  highlightedActivityId?: string | null;
}) {
  const t = useT();
  const panelId = useId();
  const containsFocusTarget = Boolean(
    focusActivityId && block.steps.some((step) => step.id === focusActivityId),
  );
  const [open, setOpen] = useState(containsFocusTarget);

  useEffect(() => {
    if (containsFocusTarget && focusTargetKey) {
      setOpen(true);
    }
  }, [containsFocusTarget, focusTargetKey]);

  const presentedSteps = block.steps.map((step) => ({
    step,
    presentation: toolPresentation(t, step.kind, step.name, step.entries, {
      activityId: step.id,
      active: step.active,
      outcome: step.outcome,
    }),
  }));

  const isRetriedTeamHubStep = (index: number) => {
    const current = block.steps[index];
    if (
      !current ||
      current.outcome !== "failed" ||
      !isTeamHubActivityEntries(current.entries)
    ) {
      return false;
    }
    const opKey = teamHubOperationKey(current.entries);
    if (!opKey) return false;
    return block.steps
      .slice(index + 1)
      .some(
        (later) =>
          later.outcome === "succeeded" &&
          teamHubOperationKey(later.entries) === opKey,
      );
  };

  if (block.live) {
    const activeSteps = presentedSteps.filter((entry) => entry.step.active);
    const frontierEntry = activeSteps.at(-1) ?? presentedSteps.at(-1)!;
    const singleStep =
      presentedSteps.length === 1 ? presentedSteps[0] : undefined;
    const singleStepFocused = Boolean(
      singleStep && focusActivityId === singleStep.step.id,
    );
    const canPeek =
      presentedSteps.length > 1 ||
      (singleStep !== undefined &&
        (hasActivityDetails(
          singleStep.step.entries,
          singleStep.step.kind,
          singleStep.step.outcome,
        ) ||
          (singleStepFocused && singleStep.step.entries.length > 0)));

    const singleStepHighlighted = Boolean(
      singleStep && highlightedActivityId === singleStep.step.id,
    );

    return (
      <li
        className={cn(
          "mb-3 last:mb-0",
          singleStepHighlighted &&
            "-mx-1.5 rounded-lg bg-(--app-status-warning-surface)/50 px-1.5 py-0.5 ring-1 ring-(--app-status-warning-border)/60 transition-colors",
        )}
        data-activity-id={singleStep?.step.id}
        data-activity-live="true"
        data-timeline-node="tool"
      >
        <button
          aria-controls={canPeek ? panelId : undefined}
          aria-expanded={canPeek ? open : undefined}
          className="inline-flex max-w-full cursor-pointer items-center rounded-[6px] py-[1px] pr-1.5 pl-0 text-left transition-colors duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:cursor-default disabled:hover:bg-transparent"
          disabled={!canPeek}
          onClick={() => {
            if (canPeek) setOpen((current) => !current);
          }}
          type="button"
        >
          <ActivityMorphLine
            messageDelivery={frontierEntry.step.kind === "message"}
            icon={frontierEntry.presentation.glyph}
            liveLabel={activeSteps.length ? t(m.inProgress) : undefined}
            shimmer={activeSteps.length > 0}
            text={frontierEntry.presentation.summary}
          />
          {activeSteps.length > 1 ? (
            <span className="ml-2 shrink-0 text-xs text-app-muted">
              {t(m.parallelToolsActive, { count: activeSteps.length })}
            </span>
          ) : null}
        </button>
        {canPeek ? (
          <ActivityAccordion id={panelId} open={open}>
            {singleStep ? (
              <div className="ml-6">
                <RuntimeActivityEntries
                  entries={singleStep.step.entries}
                  kind={singleStep.step.kind}
                  outcome={singleStep.step.outcome}
                  title={t(m.labeled, {
                    label: singleStep.presentation.label,
                    value: singleStep.step.tool,
                  })}
                  tool={singleStep.step.tool}
                />
              </div>
            ) : (
              <ul
                className="reading-flow-timeline-subrail mt-1 flex flex-col gap-1.5"
                data-unified-rail="true"
              >
                {presentedSteps.map(({ step, presentation }, index) => (
                  <SettledStepRow
                    focusActivityId={focusActivityId}
                    focusTargetKey={focusTargetKey}
                    highlightedActivityId={highlightedActivityId}
                    key={step.id}
                    presentation={presentation}
                    retried={isRetriedTeamHubStep(index)}
                    step={step}
                  />
                ))}
              </ul>
            )}
          </ActivityAccordion>
        ) : null}
      </li>
    );
  }

  // Settled single tool call: show directly without redundant group wrapper.
  if (presentedSteps.length === 1) {
    const only = presentedSteps[0]!;
    return (
      <SettledStepRow
        className="mb-3 last:mb-0"
        focusActivityId={focusActivityId}
        focusTargetKey={focusTargetKey}
        highlightedActivityId={highlightedActivityId}
        presentation={only.presentation}
        step={only.step}
      />
    );
  }

  // Settled multi-step cluster: default-collapsed to one quiet summary row.
  const firstStep = presentedSteps[0];
  const leadStep =
    firstStep && isAbnormalActivityOutcome(firstStep.step.outcome)
      ? (presentedSteps.find(
          (entry) =>
            !isAbnormalActivityOutcome(entry.step.outcome) &&
            entry.step.kind === firstStep.step.kind,
        ) ??
        presentedSteps.find(
          (entry) => !isAbnormalActivityOutcome(entry.step.outcome),
        ) ??
        firstStep)
      : firstStep;
  const groupPresentations = leadStep
    ? [
        leadStep.presentation,
        ...presentedSteps
          .filter((entry) => entry !== leadStep)
          .map((entry) => entry.presentation),
      ]
    : [];
  const { glyph: groupGlyph, label: groupLabel } = toolGroupPresentation(
    t,
    groupPresentations,
  );

  return (
    <li className="mb-3 last:mb-0" data-timeline-node="tool">
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className="group inline-flex min-h-7 max-w-full cursor-pointer items-center gap-2 rounded-[6px] py-1 pr-1.5 pl-0 text-left text-[13px] leading-5 font-normal text-app-activity-muted transition-colors duration-150 hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        onClick={() => setOpen((current) => !current)}
        title={groupLabel}
        type="button"
      >
        <span
          className="inline-flex size-4 shrink-0 items-center justify-center text-app-muted transition-colors duration-150 group-hover:text-app-ink"
          data-timeline-node-icon="true"
        >
          <Icon icon={groupGlyph} size={14} />
        </span>
        <span className="min-w-0 truncate">{groupLabel}</span>
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-[14px] shrink-0 items-center justify-center text-app-activity-chevron transition-[transform,color] duration-150 group-hover:text-app-ink motion-reduce:transition-none",
            open && "rotate-90",
          )}
        >
          <Icon icon={ArrowRight01Icon} size={13} />
        </span>
      </button>
      <ActivityAccordion id={panelId} open={open}>
        <ul
          className="reading-flow-timeline-subrail mt-1 flex flex-col gap-1.5"
          data-unified-rail="true"
        >
          {presentedSteps.map(({ step, presentation }, index) => (
            <SettledStepRow
              focusActivityId={focusActivityId}
              focusTargetKey={focusTargetKey}
              highlightedActivityId={highlightedActivityId}
              key={step.id}
              presentation={presentation}
              retried={isRetriedTeamHubStep(index)}
              step={step}
            />
          ))}
        </ul>
      </ActivityAccordion>
    </li>
  );
}

function SettledStepRow({
  className,
  focusActivityId,
  focusTargetKey,
  highlightedActivityId,
  presentation,
  retried = false,
  step,
}: {
  className?: string;
  focusActivityId?: string;
  focusTargetKey?: string;
  highlightedActivityId?: string | null;
  presentation: ReturnType<typeof toolPresentation>;
  retried?: boolean;
  step: ActivityClusterStep;
}) {
  const t = useT();
  const panelId = useId();
  const isFocusTarget = focusActivityId === step.id;
  const isHighlighted = highlightedActivityId === step.id;
  const [open, setOpen] = useState(isFocusTarget);

  useEffect(() => {
    if (isFocusTarget && focusTargetKey) {
      setOpen(true);
    }
  }, [isFocusTarget, focusTargetKey]);
  const expandable =
    hasActivityDetails(step.entries, step.kind, step.outcome) ||
    (isFocusTarget && step.entries.length > 0);
  const labeledName = t(m.labeled, {
    label: presentation.label,
    value: step.tool,
  });
  const outcomeLabel = (() => {
    if (!isAbnormalActivityOutcome(step.outcome)) return undefined;
    if (step.outcome === "failed" && isTeamHubActivityEntries(step.entries)) {
      const badgeKind = teamHubErrorBadgeKind(step.entries);
      if (badgeKind === "skipped") return t(m.outcomeSkipped);
      if (badgeKind === "waiting") return t(m.outcomeWaiting);
      if (retried) return t(m.outcomeRetried);
    }
    return runtimeActivityOutcomeLabel(t, step.outcome);
  })();
  const status = outcomeLabel ? (
    <ActivityStatusBadge label={outcomeLabel} />
  ) : null;

  const highlightClass = isHighlighted
    ? "-mx-1.5 rounded-lg bg-(--app-status-warning-surface)/50 px-1.5 py-0.5 ring-1 ring-(--app-status-warning-border)/60 transition-colors"
    : undefined;

  const messageDelivery = step.kind === "message";
  if (!expandable) {
    return (
      <li
        className={cn("min-w-0", highlightClass, className)}
        data-activity-id={step.id}
        data-timeline-node="tool"
      >
        <div
          className={cn(
            "inline-flex min-h-7 max-w-full cursor-default items-center gap-2 rounded-[6px] py-1 pr-1.5 pl-0 text-left text-[13px] leading-5 font-normal",
            messageDelivery ? "text-app-ink" : "text-app-activity-muted",
          )}
          title={activityStepTooltip(step.entries, step.kind) ?? labeledName}
        >
          <span
            aria-label={presentation.label}
            className="inline-flex size-4 shrink-0 items-center justify-center"
            data-timeline-node-icon="true"
            role="img"
          >
            <Icon icon={presentation.glyph} size={14} />
          </span>
          <span className="min-w-0 truncate">{presentation.summary}</span>
          {status}
          {step.unconfirmed ? (
            <span className="shrink-0 text-[11px] text-app-muted">
              {t(m.unconfirmed)}
            </span>
          ) : null}
        </div>
      </li>
    );
  }

  return (
    <li
      className={cn("min-w-0", highlightClass, className)}
      data-activity-id={step.id}
      data-timeline-node="tool"
    >
      <button
        aria-controls={panelId}
        aria-expanded={open}
        className={cn(
          "group inline-flex min-h-7 max-w-full cursor-pointer items-center gap-2 rounded-[6px] py-1 pr-1.5 pl-0 text-left text-[13px] leading-5 font-normal transition-colors duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
          messageDelivery
            ? "text-app-ink"
            : "text-app-activity-muted hover:text-app-activity-muted-hover",
        )}
        onClick={() => setOpen((current) => !current)}
        title={labeledName}
        type="button"
      >
        <span
          aria-label={presentation.label}
          className="inline-flex size-4 shrink-0 items-center justify-center"
          data-timeline-node-icon="true"
          role="img"
        >
          <Icon icon={presentation.glyph} size={14} />
        </span>
        <span className="min-w-0 truncate">{presentation.summary}</span>
        {status}
        {step.unconfirmed ? (
          <span className="shrink-0 text-[11px] text-app-muted">
            {t(m.unconfirmed)}
          </span>
        ) : null}
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-[14px] shrink-0 items-center justify-center text-app-activity-chevron transition-[transform,color] duration-150 group-hover:text-app-ink motion-reduce:transition-none",
            open && "rotate-90",
          )}
        >
          <Icon icon={ArrowRight01Icon} size={13} />
        </span>
      </button>
      <ActivityAccordion id={panelId} open={open}>
        <div className="ml-6">
          <RuntimeActivityEntries
            entries={step.entries}
            kind={step.kind}
            outcome={step.outcome}
            title={labeledName}
            tool={step.tool}
          />
        </div>
      </ActivityAccordion>
    </li>
  );
}

function ReplyRow({
  item,
  message,
  onSelectMessage,
  roomId,
}: {
  item: Extract<RuntimeActivityPathItem, { kind: "reply" }>;
  message?: TeamHubMessage;
  onSelectMessage?: (messageId: string, roomId?: string) => void;
  roomId?: string;
}) {
  const t = useT();
  const { text, messageId, outputKind } = item;
  const selectMessage =
    onSelectMessage && messageId
      ? () =>
          onSelectMessage(
            messageId,
            item.messageRoomId ?? message?.room_id ?? roomId,
          )
      : undefined;
  if (text) {
    return <ActivityMessageOutput className="mb-5 last:mb-0" text={text} />;
  }

  const label = t(outputKind === "card" ? m.sentCard : m.preparedReply);
  const filenames = message ? replyFilenames(message) : "";
  const rowClass =
    "-ml-0.5 inline-flex max-w-full items-center gap-[7px] rounded-[6px] py-[3px] pr-1.5 pl-0.5 text-left text-[13.5px] leading-[21px] font-normal text-app-ink";
  const interactiveClass =
    "cursor-pointer transition-colors duration-150 hover:bg-app-activity-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus";
  const summary = (
    <>
      <span className="inline-flex size-[15px] shrink-0 items-center justify-center">
        <Icon icon={BubbleChatIcon} size={14} />
      </span>
      <span className="min-w-0 truncate">{label}</span>
      {filenames ? (
        <span className="min-w-0 truncate" title={filenames}>
          {filenames}
        </span>
      ) : null}
    </>
  );

  return (
    <li className="mb-5 last:mb-0">
      {selectMessage ? (
        <button
          className={cn(rowClass, interactiveClass)}
          onClick={selectMessage}
          type="button"
        >
          {summary}
        </button>
      ) : (
        <span className={rowClass}>{summary}</span>
      )}
    </li>
  );
}

function PlanRow({
  item,
}: {
  item: Extract<RuntimeActivityPathItem, { kind: "plan" }>;
}) {
  const t = useT();
  return (
    <li className="activity-stage-enter mb-5 last:mb-0">
      <ActivityPureCard headerText={t(m.plan)}>
        <div className="px-4 py-3">
          {item.explanation ? (
            <p className="mb-2.5 text-[13px] leading-[1.55] whitespace-pre-wrap break-words text-app-activity-muted">
              {item.explanation}
            </p>
          ) : null}
          <ol aria-label={t(m.runPlan)} className="flex flex-col gap-2">
            {item.steps.map((step) => (
              <li
                className="flex min-w-0 items-start gap-2 text-[13px] leading-[1.5]"
                key={`${step.status}:${step.content}`}
              >
                <PlanMark status={step.status} />
                <span className="min-w-0 break-words">{step.content}</span>
              </li>
            ))}
          </ol>
        </div>
      </ActivityPureCard>
    </li>
  );
}

function PlanMark({
  status,
}: {
  status: Extract<
    RuntimeActivityPathItem,
    { kind: "plan" }
  >["steps"][number]["status"];
}) {
  const t = useT();
  if (status === "completed") {
    return (
      <span
        aria-label={t(m.stateCompleted)}
        className="mt-[3px] inline-flex shrink-0 text-app-activity-muted"
        role="img"
      >
        <Icon icon={Tick02Icon} size={13} />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <Icon
        className="mt-[3px] shrink-0 animate-spin text-app-activity-muted motion-reduce:animate-none"
        icon={Loading03Icon}
        size={13}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-[7px] size-1.5 shrink-0 rounded-full bg-app-activity-dot-pending"
    />
  );
}

function OutcomeRow({
  item,
  runMetadata,
}: {
  item: Extract<RuntimeActivityPathItem, { kind: "outcome" }>;
  runMetadata?: RuntimeActivityRunMetadata;
}) {
  const { language, t } = useTranslation();
  const technicalId = useId();
  // The Runtime's raw error is for whoever diagnoses it; the message above
  // already says what happened in words. An interrupted Run did not fail, so
  // it has nothing to diagnose.
  const [technicalOpen, setTechnicalOpen] = useState(false);
  const effectiveFailure =
    item.tone === "attention"
      ? undefined
      : (item.failure ?? runMetadata?.failure);
  const failed = item.tone === "failed";
  const detail = failed ? effectiveFailure?.detail?.trim() : undefined;
  const diagnostic = failed
    ? runtimeFailureDiagnostic(effectiveFailure)
    : undefined;
  const isFailureOutcome = item.tone === "failed" || Boolean(effectiveFailure);
  const baseMessage = isFailureOutcome
    ? runtimeFailureMessage(t, effectiveFailure)
    : t(m.runCanceled);
  const message =
    item.tone === "attention"
      ? t(m.followUpUnconfirmed)
      : item.unconfirmedFollowUps
        ? runtimeFollowUpWarning(t, baseMessage)
        : baseMessage;
  const locale = formatLocale(language);
  const formattedFailedAt = formatFailureTimestamp(
    runMetadata?.failedAt,
    locale,
  );
  const formattedQuotaReset = formatFailureTimestamp(
    effectiveFailure?.quota_resets_at,
    locale,
  );
  const quotaResetRemaining = useQuotaResetRemaining(
    effectiveFailure?.quota_resets_at,
    t,
  );
  const quotaAlreadyReset = Boolean(
    formattedQuotaReset &&
    !quotaResetRemaining &&
    isQuotaResetInPast(effectiveFailure?.quota_resets_at),
  );
  const quotaResetLine = formattedQuotaReset
    ? quotaResetRemaining
      ? t(m.failureQuotaResetsAtWithRemaining, {
          remaining: quotaResetRemaining,
          time: formattedQuotaReset,
        })
      : quotaAlreadyReset
        ? t(dm.failureQuotaAlreadyResetAt, { time: formattedQuotaReset })
        : t(m.failureQuotaResetsAt, { time: formattedQuotaReset })
    : undefined;
  const triggerLabel = runtimeRunTriggerLabel(
    t,
    runMetadata?.visibilityKind,
    runMetadata?.visibilityTitle,
  );
  const trimmedAccountEmail = effectiveFailure?.account_email?.trim();
  const trimmedExecutableOverride =
    effectiveFailure?.executable_override?.trim();
  const executableOverrideHint = runtimeExecutableOverrideHint(
    t,
    effectiveFailure,
  );
  const trimmedProfile = effectiveFailure?.profile_id?.trim();
  const diagnosticsText = isFailureOutcome
    ? formatRuntimeFailureDiagnostics({
        agentDisplayName: runMetadata?.agentDisplayName,
        attemptCount: runMetadata?.attemptCount,
        failedAt: runMetadata?.failedAt,
        failure: effectiveFailure,
        reason: message,
        roomId: runMetadata?.roomId,
        runId: runMetadata?.runId,
        stopReason: runMetadata?.stopReason,
        visibilityKind: runMetadata?.visibilityKind,
        visibilityTitle: runMetadata?.visibilityTitle,
      })
    : "";
  const hasMetadata = Boolean(
    formattedFailedAt ||
    (runMetadata?.attemptCount !== undefined && runMetadata.attemptCount > 1) ||
    trimmedAccountEmail ||
    quotaResetLine ||
    trimmedExecutableOverride ||
    trimmedProfile ||
    triggerLabel ||
    runMetadata?.runId,
  );

  return (
    <li className="activity-stage-enter mb-5 last:mb-0">
      <ActivityPureCard>
        <div className="px-4 py-3">
          <p
            className={cn(
              "text-[13px] leading-[1.5]",
              item.tone === "failed"
                ? "text-app-danger"
                : item.tone === "attention"
                  ? "flex items-center gap-2 text-app-activity-muted"
                  : "text-app-activity-muted",
            )}
          >
            {item.tone === "attention" ? (
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-app-warning"
              />
            ) : null}
            {message}
          </p>
          {diagnostic || detail ? (
            <div className="mt-1.5">
              <button
                aria-controls={technicalId}
                aria-expanded={technicalOpen}
                className="group -ml-0.5 inline-flex cursor-pointer items-center gap-1 rounded-[6px] py-0.5 pr-1 pl-0.5 text-[12px] leading-4 text-app-activity-muted transition-colors duration-150 hover:bg-app-activity-hover hover:text-app-activity-muted-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                onClick={() => setTechnicalOpen((current) => !current)}
                type="button"
              >
                {t(m.technicalDetails)}
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-flex size-[13px] shrink-0 items-center justify-center text-app-activity-chevron transition-[transform,color] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-app-activity-muted-hover motion-reduce:transition-none",
                    technicalOpen && "rotate-180",
                  )}
                >
                  <Icon icon={ArrowDown01Icon} size={12} />
                </span>
              </button>
              <ActivityAccordion id={technicalId} open={technicalOpen}>
                {diagnostic ? (
                  <p
                    className="mt-1 font-mono text-[11.5px] leading-4 text-app-activity-muted select-text"
                    data-runtime-failure-diagnostic=""
                  >
                    {diagnostic}
                  </p>
                ) : null}
                {detail ? (
                  <p
                    className={cn(
                      diagnostic
                        ? "mt-2 border-t border-app-activity-hairline-inner pt-2"
                        : "mt-1",
                      "font-mono text-[12px] leading-[1.6] break-words text-app-body select-text",
                    )}
                    data-runtime-failure-detail=""
                  >
                    {detail}
                  </p>
                ) : null}
              </ActivityAccordion>
            </div>
          ) : null}
          {isFailureOutcome && hasMetadata ? (
            <dl
              className="mt-2 space-y-0.5 rounded-sm border border-app-border/70 bg-app-surface-soft/50 px-2 py-1.5 text-[11px] leading-4 text-app-muted"
              data-runtime-failure-metadata=""
            >
              {triggerLabel ? (
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-app-subtle">
                    {t(m.failureTriggerLabel)}
                  </dt>
                  <dd className="min-w-0 truncate text-right">
                    {triggerLabel}
                  </dd>
                </div>
              ) : null}
              {formattedFailedAt ? (
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-app-subtle">
                    {t(m.failureFailedAt)}
                  </dt>
                  <dd className="min-w-0 truncate text-right tabular-nums">
                    {formattedFailedAt}
                    {runMetadata?.attemptCount !== undefined &&
                    runMetadata.attemptCount > 1
                      ? ` · ${t(m.failureAttempts, { count: runMetadata.attemptCount })}`
                      : null}
                  </dd>
                </div>
              ) : runMetadata?.attemptCount !== undefined &&
                runMetadata.attemptCount > 1 ? (
                <div className="tabular-nums">
                  {t(m.failureAttempts, { count: runMetadata.attemptCount })}
                </div>
              ) : null}
              {trimmedAccountEmail ? (
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-app-subtle">
                    {t(
                      effectiveFailure?.code === "rate_limited"
                        ? m.failureRateLimitAccountLabel
                        : m.failureAccountLabel,
                    )}
                  </dt>
                  <dd
                    className="min-w-0 truncate text-right font-mono font-medium text-foreground select-text"
                    data-runtime-failure-account=""
                    title={trimmedAccountEmail}
                  >
                    {trimmedAccountEmail}
                  </dd>
                </div>
              ) : null}
              {quotaResetLine ? (
                <div
                  className={
                    quotaAlreadyReset
                      ? "text-app-muted"
                      : "text-(--app-status-warning-text)"
                  }
                  data-runtime-failure-quota-reset=""
                  data-runtime-failure-quota-reset-state={
                    quotaAlreadyReset ? "elapsed" : "pending"
                  }
                >
                  {quotaResetLine}
                </div>
              ) : null}
              {trimmedExecutableOverride ? (
                <div
                  className="space-y-0.5 pt-0.5"
                  data-runtime-failure-executable-override=""
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="shrink-0 text-app-subtle">
                      {t(m.failureExecutableOverrideLabel)}
                    </dt>
                    <dd
                      className="min-w-0 truncate text-right font-mono text-foreground select-text"
                      title={trimmedExecutableOverride}
                    >
                      {trimmedExecutableOverride}
                    </dd>
                  </div>
                  {executableOverrideHint ? (
                    <p className="text-[10.5px] leading-4 text-app-subtle">
                      {executableOverrideHint}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {trimmedProfile ? (
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-app-subtle">
                    {t(m.failureProfileId)}
                  </dt>
                  <dd className="min-w-0 truncate text-right font-mono select-text">
                    {trimmedProfile}
                  </dd>
                </div>
              ) : null}
              {runMetadata?.runId ? (
                <div className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-app-subtle">
                    {t(m.failureRunId)}
                  </dt>
                  <dd className="min-w-0 truncate text-right font-mono text-[10px] text-app-subtle select-text">
                    {runMetadata.runId}
                  </dd>
                </div>
              ) : null}
            </dl>
          ) : null}
          {isFailureOutcome && diagnosticsText ? (
            <div className="mt-2">
              <CopyDiagnosticsButton
                compact
                diagnosticsText={diagnosticsText}
              />
            </div>
          ) : null}
        </div>
      </ActivityPureCard>
    </li>
  );
}

function replyTextById(messages: readonly TeamHubMessage[]) {
  return new Map(
    messages.map((message) => [
      message.id,
      message.raw_message.trim() ||
        message.segments
          .flatMap((segment) =>
            segment.type === "text" ? [segment.content] : [],
          )
          .join("\n")
          .trim(),
    ]),
  );
}

function replyFilenames(message: TeamHubMessage) {
  const names = [
    ...message.attachments.map((attachment) => attachment.filename),
    ...message.segments.flatMap((segment) =>
      segment.type === "file"
        ? [segment.filename ?? segment.content]
        : segment.type === "document"
          ? [segment.content]
          : [],
    ),
  ];
  const cleaned = names.flatMap((name) => {
    const trimmed = name.trim();
    return trimmed ? [trimmed] : [];
  });
  return [...new Set(cleaned)].join(", ");
}
