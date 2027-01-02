import { Cancel01Icon } from "@hugeicons/core-free-icons";
import {
  formatMessageTime,
  isRoomNotice,
  messageStartsConversation,
  timeStartsConversation,
} from "./message-grouping";
import { sameMomentStarts } from "./same-moment";
import { pairedAgentAnswers } from "./paired-agent-answers";
import { ParallelRepliesGroup } from "./parallel-replies-group";
import {
  consecutiveAnswerReceiptGroups,
  type AnswerReceiptRun,
} from "./decision-answer-receipt";
import { DecisionAnswerReceiptBubble } from "./decision-answer-receipt-bubble";
import {
  buildActivityGroups,
  type ActivityEntry,
  type AgentMemoryActivityEvent,
} from "./activity-group/activity-group-model";
import {
  AgentActivityGroup,
  AgentActivitySingleRow,
} from "./activity-group/agent-activity-group";
import { isActivityGroupSettled } from "./activity-group/summary-lingerx/activity-group-settled";
import type { TenantRunningTask } from "../use-room-activity";
import { Icon } from "@/components/ui/icon";
import { runtimeStatusMessages as m } from "../runtime-status/runtime-status.messages";
import {
  AgentAvatarStatusContext,
  createAgentAvatarStatusStore,
  EMPTY_AGENT_AVATAR_STATUSES,
} from "../members/agent-avatar-status-context";
import {
  Fragment,
  type ComponentProps,
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/cn";
import { commonMessages } from "@/i18n/common.messages";
import { useT, useTranslation } from "@/i18n/use-translation";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  TeamHubDocumentPreviewTarget,
  TeamHubMessagePresentation,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubLocalComputer,
  TeamHubMessage,
  TeamHubMessageDocumentSegment,
  TeamHubRoomRunRedeliverResult,
  TeamHubRoomRunResumeResult,
  TeamHubRunStatus,
  TeamHubMessageFileSegment,
  TeamHubMessageReactionId,
  TeamHubRuntimePresentationEventRecord,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import { ChatTimelineNotice } from "./chat-notice-bar";
import {
  buildVoiceLiveTimelineEntries,
  VoiceLiveDraftRow,
  VoiceLiveReplyRow,
  type VoiceLiveDraft,
  type VoiceLiveReply,
} from "./voice-mode/voice-live-draft";
import { chatMessages } from "./chat.messages";
import { collectPendingVoiceTurnIds } from "./voice-mode/voice-turn-key";
import type { RoomCardDecision } from "../cards/room-message-card-contract";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { displayAgentOpeningGreeting } from "../cards/agent-opening";
import type { DocumentCardMetadata } from "../files/document-card-metadata";
import {
  MessageRow,
  PendingMessageRow,
  type PendingRoomMessage,
} from "./message-row";
import type { StagedQuoteReply } from "./quote-reply";
import {
  resolveLocalModelMetricsTarget as resolveMetricsTarget,
  type LocalModelMetricsMessageContext,
} from "./local-model-message-metrics";
import {
  LoadingOlderMessages,
  MessageTimelineEmptyState,
} from "./message-timeline-placeholders";
import { useMessageFilePreview } from "./use-message-file-preview";
import { useTimelineMessageGroups } from "./use-timeline-message-groups";
import {
  avatarStatus,
  buildRuntimeTimelineViews,
  EMPTY_AGENT_RUNTIME_UPDATED_AT,
  EMPTY_SCOPE_KEY,
  isLiveAgentRunStatus,
  TerminalRunNoticeRows,
  timelineTerminalRunStatuses,
  type AgentRunStatusView,
  type RuntimeTimelineViewCache,
} from "./agent-streaming-status-dock";
import {
  anchorTerminalRunNotices,
  type AnchoredTerminalRunNotice,
} from "./terminal-run-anchoring";

function useTimelineEntries<T>(items: T[], empty: T[]): T[];
function useTimelineEntries<T>(
  items: readonly T[],
  empty: readonly T[],
): readonly T[];
function useTimelineEntries<T>(
  items: readonly T[],
  empty: readonly T[],
): readonly T[] {
  return useMemo(() => {
    if (!Array.isArray(items)) return empty;
    return items.every(Boolean) ? items : items.filter(Boolean);
  }, [items, empty]);
}

const EMPTY_LABELS: Readonly<Record<string, string>> = {};
const EMPTY_ACTOR_KINDS: Readonly<Record<string, "human" | "agent">> = {};
const EMPTY_DOCUMENT_IDS: ReadonlySet<string> = new Set();
const EMPTY_DOCUMENT_METADATA: Readonly<Record<string, DocumentCardMetadata>> =
  {};
const EMPTY_RUN_STATUSES: TeamHubRunStatus[] = [];
const EMPTY_RUNTIME_EVENTS: Readonly<
  Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
> = {};

const EMPTY_MESSAGES: TeamHubMessage[] = [];
const EMPTY_PENDING_MESSAGES: PendingRoomMessage[] = [];
const EMPTY_PRESENTATIONS: Record<string, TeamHubMessagePresentation> = {};
const EMPTY_STATIC_AGENT_ACTOR_IDS: ReadonlySet<string> = new Set();
const EMPTY_VOICE_LIVE_REPLIES: readonly VoiceLiveReply[] = [];
const EMPTY_BACKGROUND_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_WORK_ITEMS: readonly TeamHubWorkItem[] = [];
const EMPTY_MEMORY_REVISIONS: readonly AgentMemoryActivityEvent[] = [];

const LazyAgentActivityDetailDialog = lazy(async () => ({
  default: (await import("./activity-group/agent-activity-detail-dialog"))
    .AgentActivityDetailDialog,
}));

type LinkedSourceMessage =
  | { kind: "error"; retry: () => void }
  | { kind: "loading" }
  | { kind: "ready"; message: TeamHubMessage };

interface MessageTimelineProps {
  actorDisplayNames?: Readonly<Record<string, string>>;
  agentComputerByActorId?: ReadonlyMap<string, AgentComputerIdentity>;
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  backgroundTasks?: readonly TenantRunningTask[];
  canLoadOlder: boolean;
  currentActorId?: string;
  authorizationComputer?: TeamHubLocalComputer;
  /** Direct Room or Side Chat peer Agent whose primary color tints outgoing own bubbles. */
  directAgentPeer?: TeamHubActorRef;
  directPeerId?: string;
  documentTitles?: Readonly<Record<string, string>>;
  documentMetadata?: Readonly<Record<string, DocumentCardMetadata>>;
  emptyState?: ReactNode;
  loadingDocumentIds?: ReadonlySet<string>;
  loadingOlder: boolean;
  linkedSource?: LinkedSourceMessage;
  memoryRevisions?: readonly AgentMemoryActivityEvent[];
  messageFilePreview?: "enabled" | "disabled";
  messages: TeamHubMessage[];
  /** Messages are about to appear, so an empty Room is not a fresh start. */
  messagesArriving?: boolean;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  resumeRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunResumeResult>;
  runStatuses?: readonly TeamHubRunStatus[];
  scopeKey?: readonly string[];
  /** Committed live reply IDs that already streamed in place via VoiceLiveReplyRow. */
  settledLiveReplyMessageIds?: ReadonlySet<string>;
  terminalNotice?: string;
  voiceLiveDraft?: VoiceLiveDraft;
  /** Steps the timeline back to the previous conversation stretch when scrolled up. */
  onEarlierConversation?: () => void;
  voiceLiveReplies?: readonly VoiceLiveReply[];
  waitingDecisionSince?: ReadonlyMap<string, string>;
  memberActorIds?: ReadonlySet<string>;
  mentionableActorIds?: ReadonlySet<string>;
  onCancel: (clientId: string) => Promise<void> | void;
  onCardComposeIntent?: () => void;
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onCloseLinkedSource: () => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => Promise<void>;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onOpenProfile: (actorId: string) => void;
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  onOpenAgentMemory?: (actor: TeamHubActorRef) => void;
  onInspectTask?: (task: TenantRunningTask) => void;
  onInspectWorkItem?: (workItem: TeamHubWorkItem) => void;
  onNavigateWebSearch?: () => void;
  onOpenDirectChat?: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onCreateIssueMessage?: (message: TeamHubMessage) => void;
  onForkToSideChat?: (message: TeamHubMessage) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onSaveToHelper?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  onQuickFollowUp?: (prompt: string) => void;
  onReplyWithQuote?: (reply: StagedQuoteReply) => void;
  onQuoteBlock?: ComponentProps<typeof MessageRow>["onQuoteBlock"];
  onToggleReaction?: (
    message: TeamHubMessage,
    reactionId: TeamHubMessageReactionId,
  ) => Promise<void>;
  onTogglePin?: (message: TeamHubMessage, pinned: boolean) => Promise<void>;
  pinnedMessageIds?: ReadonlySet<string>;
  actorKinds?: Readonly<Record<string, "human" | "agent">>;
  onRestoreToDraft?: (clientId: string) => Promise<void> | void;
  onRetry: (clientId: string) => void;
  pendingMessages: PendingRoomMessage[];
  presentations: Record<string, TeamHubMessagePresentation>;
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  selectedContextMessageIds?: ReadonlySet<string>;
  tenantId: string;
  focusedMessageId?: string | null;
  focusedMessageHighlight?: string | null;
  focusedMessageNonce?: number | null;
  linkedSourceHighlight?: string | null;
  linkedSourceNonce?: number | null;
  /** Index of the first unread Message; the divider renders above it. */
  unreadDividerIndex?: number;
  unreadDividerRef?: RefObject<HTMLDivElement | null>;
  workItems?: readonly TeamHubWorkItem[];
  workspaceAgentIds?: ReadonlySet<string>;
  resolveLocalModelMetricsTarget?: (
    message: TeamHubMessage,
    context?: LocalModelMetricsMessageContext,
  ) =>
    | import("./local-model-message-metrics").LocalModelMetricsTarget
    | undefined;
  roomCreatedAt?: string;
  roomId?: string;
  roomWorking?: boolean;
}

export function MessageTimeline({
  actorDisplayNames = EMPTY_LABELS,
  agentComputerByActorId,
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  backgroundTasks = EMPTY_BACKGROUND_TASKS,
  canLoadOlder,
  currentActorId,
  directAgentPeer,
  directPeerId,
  authorizationComputer,
  documentTitles = EMPTY_LABELS,
  documentMetadata = EMPTY_DOCUMENT_METADATA,
  emptyState,
  loadingDocumentIds = EMPTY_DOCUMENT_IDS,
  loadingOlder,
  linkedSource,
  memoryRevisions = EMPTY_MEMORY_REVISIONS,
  messageFilePreview = "enabled",
  messages,
  messagesArriving = false,
  redeliverRoomRun,
  resumeRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  scopeKey = EMPTY_SCOPE_KEY,
  settledLiveReplyMessageIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  terminalNotice,
  voiceLiveDraft,
  onEarlierConversation,
  voiceLiveReplies = EMPTY_VOICE_LIVE_REPLIES,
  waitingDecisionSince,
  memberActorIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  mentionableActorIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  onCancel,
  onCardComposeIntent,
  onCardDecision,
  onCloseLinkedSource,
  onOpenMessageFile,
  onOpenArtifact,
  onOpenThread,
  onOpenProfile,
  onOpenAgentActivity,
  onOpenAgentMemory,
  onInspectTask,
  onInspectWorkItem,
  onNavigateWebSearch,
  onOpenDirectChat,
  onOpenUrl,
  onMentionAuthor,
  onCreateIssueMessage,
  onForkToSideChat,
  onForwardMessage,
  onSaveToHelper,
  onReply,
  onQuickFollowUp,
  onReplyWithQuote,
  onQuoteBlock,
  onToggleReaction,
  onTogglePin,
  pinnedMessageIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  actorKinds = EMPTY_ACTOR_KINDS,
  onRestoreToDraft,
  onRetry,
  pendingMessages,
  presentations,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  selectedContextMessageIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  tenantId,
  focusedMessageId,
  focusedMessageHighlight,
  focusedMessageNonce,
  linkedSourceHighlight,
  linkedSourceNonce,
  unreadDividerIndex,
  unreadDividerRef,
  workItems = EMPTY_WORK_ITEMS,
  workspaceAgentIds = EMPTY_STATIC_AGENT_ACTOR_IDS,
  resolveLocalModelMetricsTarget = (message, context) =>
    resolveMetricsTarget({
      agents: undefined,
      currentActorId,
      directPeerId,
      message,
      ...context,
    }),
  roomCreatedAt,
  roomId,
  roomWorking = false,
}: MessageTimelineProps) {
  const translation = useTranslation();
  const { t } = translation;
  const { filePreviewError, previewMessageFile } =
    useMessageFilePreview(onOpenMessageFile);
  const referenceTitles = useMemo(
    () => ({
      ...documentTitles,
      ...Object.fromEntries(
        Object.entries(documentMetadata).map(([id, document]) => [
          id,
          document.title,
        ]),
      ),
    }),
    [documentMetadata, documentTitles],
  );
  const safeMessages = useTimelineEntries(messages, EMPTY_MESSAGES);
  const safePendingMessages = useTimelineEntries(
    pendingMessages,
    EMPTY_PENDING_MESSAGES,
  );
  const safeRunStatuses = useTimelineEntries(runStatuses, EMPTY_RUN_STATUSES);
  const safeVoiceLiveReplies = useTimelineEntries(
    voiceLiveReplies,
    EMPTY_VOICE_LIVE_REPLIES,
  );
  const safePresentations = presentations ?? EMPTY_PRESENTATIONS;
  const { candidateMessages, openedAtNewest, startsOwnGroup } =
    useTimelineMessageGroups(safeMessages, currentActorId);
  const [inspectedActivityEntry, setInspectedActivityEntry] =
    useState<ActivityEntry | null>(null);
  const answerReceiptAt = useMemo(() => {
    const runs = consecutiveAnswerReceiptGroups(candidateMessages, {
      breakBeforeIndex: unreadDividerIndex,
      currentActorId,
      t,
    });
    const claimed = new Set<number>();
    const covered = new Set<number>();
    const starts = new Map<number, AnswerReceiptRun>();
    for (const run of runs) {
      starts.set(run.start, run);
      claimed.add(run.start);
      for (let index = run.start + 1; index <= run.end; index += 1) {
        claimed.add(index);
        covered.add(index);
      }
    }
    return { claimed, covered, starts };
  }, [candidateMessages, currentActorId, t, unreadDividerIndex]);
  const activityGroupLayout = useMemo(
    () =>
      buildActivityGroups(candidateMessages, {
        actorDisplayNames,
        actorKinds,
        backgroundTasks,
        breakBeforeIndex: unreadDividerIndex,
        currentActorId,
        directPeerId,
        excludedIndices: answerReceiptAt.claimed,
        memoryRevisions,
        t,
        workItems,
      }),
    [
      actorDisplayNames,
      actorKinds,
      answerReceiptAt.claimed,
      backgroundTasks,
      candidateMessages,
      currentActorId,
      directPeerId,
      memoryRevisions,
      t,
      unreadDividerIndex,
      workItems,
    ],
  );
  const answerPairs = useMemo(
    () =>
      pairedAgentAnswers(candidateMessages, {
        breakBeforeIndex: unreadDividerIndex,
      }).filter((pair) => {
        for (let idx = pair.start; idx <= pair.end; idx += 1) {
          if (
            activityGroupLayout.claimed.has(idx) ||
            answerReceiptAt.claimed.has(idx)
          ) {
            return false;
          }
        }
        return true;
      }),
    [
      activityGroupLayout.claimed,
      answerReceiptAt.claimed,
      candidateMessages,
      unreadDividerIndex,
    ],
  );
  const answerPairAt = useMemo(() => {
    const claimed = new Set<number>();
    const covered = new Set<number>();
    const starts = new Map<
      number,
      { end: number; parentId: string; start: number }
    >();
    for (const pair of answerPairs) {
      starts.set(pair.start, pair);
      claimed.add(pair.start);
      for (let index = pair.start + 1; index <= pair.end; index += 1) {
        claimed.add(index);
        covered.add(index);
      }
    }
    return { claimed, covered, starts };
  }, [answerPairs]);
  const excludedFromSameMoment = useMemo(() => {
    const merged = new Set<number>(answerPairAt.claimed);
    for (const index of activityGroupLayout.claimed) merged.add(index);
    for (const index of answerReceiptAt.claimed) merged.add(index);
    return merged;
  }, [
    activityGroupLayout.claimed,
    answerPairAt.claimed,
    answerReceiptAt.claimed,
  ]);
  // Activity groups and paired agent answers take precedence over same-moment
  // grouping so no two groups claim overlapping indices.
  const momentStarts = useMemo(
    () =>
      new Set(
        sameMomentStarts(
          candidateMessages,
          excludedFromSameMoment,
          unreadDividerIndex,
        ),
      ),
    [candidateMessages, excludedFromSameMoment, unreadDividerIndex],
  );
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const runtimeStatusViews = useMemo(
    () =>
      buildRuntimeTimelineViews({
        cache: runtimeViewCache.current,
        runStatuses: safeRunStatuses,
        runtimePresentationEventsByRunStatusId,
        t,
      }),
    [safeRunStatuses, runtimePresentationEventsByRunStatusId, t],
  );
  const terminalRunNotices = useMemo(
    () =>
      timelineTerminalRunStatuses(
        safeRunStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      safeRunStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  const [expandedTerminalRunIds, setExpandedTerminalRunIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const toggleTerminalRunExpanded = useCallback((runId: string) => {
    setExpandedTerminalRunIds((current) => {
      const next = new Set(current);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }, []);
  const pendingTurnIds = useMemo(
    () => collectPendingVoiceTurnIds(safePendingMessages),
    [safePendingMessages],
  );
  const {
    entries: voiceLiveEntries,
    hasLeadingReplies: hasLeadingLiveReplies,
    repliesBefore,
  } = useMemo(() => {
    const repliesBefore = new Map<string, VoiceLiveReply[]>();
    const tail: VoiceLiveReply[] = [];
    for (const reply of safeVoiceLiveReplies) {
      const id = reply.beforeMessageId;
      if (!id) tail.push(reply);
      else {
        const group = repliesBefore.get(id);
        if (group) group.push(reply);
        else repliesBefore.set(id, [reply]);
      }
    }
    return {
      repliesBefore,
      ...buildVoiceLiveTimelineEntries({
        draft: voiceLiveDraft,
        pendingTurnIds,
        replies: tail,
      }),
    };
  }, [pendingTurnIds, safeVoiceLiveReplies, voiceLiveDraft]);
  const anchoredTerminalRuns = useMemo(() => {
    if (terminalRunNotices.length === 0) {
      return anchorTerminalRunNotices<AgentRunStatusView>({
        blocks: [],
        pendingMessages: [],
        rows: terminalRunNotices,
        voiceDrafts: [],
      });
    }
    const visibleBlocks = candidateMessages.flatMap((message, index) => {
      if (
        answerPairAt.covered.has(index) ||
        momentStarts.has(index - 1) ||
        answerReceiptAt.covered.has(index) ||
        activityGroupLayout.covered.has(index)
      ) {
        return [];
      }
      return [{ createdAt: message.created_at, index }];
    });
    const timestampedVoiceDrafts = voiceLiveEntries.flatMap((entry) =>
      entry.kind === "draft" && entry.draft.startedAt !== undefined
        ? [{ createdAt: entry.draft.startedAt, key: entry.key }]
        : [],
    );
    return anchorTerminalRunNotices({
      blocks: visibleBlocks,
      pendingMessages: safePendingMessages,
      rows: terminalRunNotices,
      voiceDrafts: timestampedVoiceDrafts,
    });
  }, [
    activityGroupLayout.covered,
    answerPairAt.covered,
    answerReceiptAt.covered,
    candidateMessages,
    momentStarts,
    safePendingMessages,
    terminalRunNotices,
    voiceLiveEntries,
  ]);
  const renderTerminalNoticeSlot = (
    slot: readonly AnchoredTerminalRunNotice<AgentRunStatusView>[] | undefined,
  ) =>
    slot && slot.length > 0 ? (
      <TerminalRunNoticeRows
        anchoredRows={slot}
        expandedRunIds={expandedTerminalRunIds}
        onOpenAgentActivity={onOpenAgentActivity}
        onToggleExpanded={toggleTerminalRunExpanded}
        redeliverRoomRun={redeliverRoomRun}
        resumeRoomRun={resumeRoomRun}
        scopeKey={scopeKey}
        t={t}
      />
    ) : null;
  const hasTimelineContent = Boolean(
    candidateMessages.length ||
    safePendingMessages.length ||
    voiceLiveDraft ||
    safeVoiceLiveReplies.length ||
    terminalRunNotices.length ||
    terminalNotice,
  );
  const draftStartsConversation = Boolean(
    voiceLiveDraft &&
    safePendingMessages.length === 0 &&
    !hasLeadingLiveReplies &&
    voiceLiveDraft.startedAt !== undefined &&
    timeStartsConversation(
      voiceLiveDraft.startedAt,
      candidateMessages.at(-1)?.created_at,
    ),
  );
  const hasReplyAction = Boolean(onReply);
  const [avatarStatusStore] = useState(createAgentAvatarStatusStore);
  const liveAvatarStatuses = useMemo(
    () =>
      new Map(
        runtimeStatusViews.flatMap((row) =>
          isLiveAgentRunStatus(row)
            ? [[row.runStatus.agent.id, avatarStatus(row, t)] as const]
            : [],
        ),
      ),
    [runtimeStatusViews, t],
  );
  const runtimeStatusViewsRef = useRef(runtimeStatusViews);
  const onOpenAgentActivityRef = useRef(onOpenAgentActivity);
  useLayoutEffect(() => {
    runtimeStatusViewsRef.current = runtimeStatusViews;
    onOpenAgentActivityRef.current = onOpenAgentActivity;
    avatarStatusStore.update(liveAvatarStatuses);
  }, [
    avatarStatusStore,
    liveAvatarStatuses,
    onOpenAgentActivity,
    runtimeStatusViews,
  ]);
  const onOpenActivityLog = useCallback((actorId: string) => {
    const active = runtimeStatusViewsRef.current.find(
      (row) => row.runStatus.agent.id === actorId && isLiveAgentRunStatus(row),
    );
    onOpenAgentActivityRef.current?.(
      actorId,
      active?.runStatus.id,
      active?.runStatus.run_id,
    );
  }, []);
  const avatarContext = useMemo(
    () => ({
      statuses: EMPTY_AGENT_AVATAR_STATUSES,
      statusStore: avatarStatusStore,
      onOpenProfile,
      onOpenActivityLog,
    }),
    [avatarStatusStore, onOpenActivityLog, onOpenProfile],
  );
  const renderReplies = (
    replies: readonly VoiceLiveReply[] | undefined,
    previousAuthor?: string,
  ) =>
    replies?.map((reply, index) => (
      <VoiceLiveReplyRow
        key={reply.id}
        hasReply={hasReplyAction}
        reply={reply}
        startsGroup={
          (index ? replies[index - 1]!.actor.id : previousAuthor) !==
          reply.actor.id
        }
      />
    ));
  const renderMessageDividers = (
    message: TeamHubMessage,
    index: number,
    hideTime = false,
  ) => {
    const previous = candidateMessages[index - 1];
    const startsConversation =
      !hideTime && messageStartsConversation(message, previous);
    const hasUnreadDivider = index === unreadDividerIndex;
    if (!startsConversation && !hasUnreadDivider) return null;
    return (
      <>
        {startsConversation ? (
          <div className="room-conversation-time text-center text-xs text-app-subtle">
            <time dateTime={message.created_at}>
              {formatMessageTime(message.created_at, translation)}
            </time>
          </div>
        ) : null}
        {hasUnreadDivider ? (
          <div
            aria-label={t(chatMessages.newMessages)}
            className="flex items-center gap-2.5 py-1.5"
            ref={unreadDividerRef}
            role="separator"
          >
            <span
              aria-hidden="true"
              className="h-px flex-1 bg-(--app-unread)/40"
            />
            <span className="shrink-0 text-2xs font-medium text-(--app-unread)">
              {t(chatMessages.newMessages)}
            </span>
            <span
              aria-hidden="true"
              className="h-px flex-1 bg-(--app-unread)/40"
            />
          </div>
        ) : null}
      </>
    );
  };
  const renderMessageRow = (
    message: TeamHubMessage,
    index: number,
    options?: { forceShowAuthor?: boolean; startsConversation?: boolean },
  ) => {
    const previous = candidateMessages[index - 1];
    const before = repliesBefore.get(message.id);
    const previousAuthor =
      previous && !isRoomNotice(previous) ? previous.author.id : undefined;
    const isRecentMessage = index >= candidateMessages.length - 1;
    const offscreenVirtualize =
      index < candidateMessages.length - 12 &&
      message.id !== focusedMessageId &&
      !selectedContextMessageIds.has(message.id);
    return (
      <MessageRow
        entering={
          message.created_at > openedAtNewest &&
          !settledLiveReplyMessageIds.has(message.id)
        }
        isRecentMessage={isRecentMessage}
        offscreenVirtualize={offscreenVirtualize}
        showAuthor={
          options?.forceShowAuthor ||
          Boolean(options?.startsConversation) ||
          (before?.at(-1)?.actor.id ?? previousAuthor) !== message.author.id
        }
        actorDisplayNames={actorDisplayNames}
        authorComputerIdentity={agentComputerByActorId?.get(message.author.id)}
        authorizationComputer={
          message.author.id === directPeerId ? authorizationComputer : undefined
        }
        currentActorId={currentActorId}
        directAgentPeer={directAgentPeer}
        documentTitles={referenceTitles}
        documentMetadata={documentMetadata}
        loadingDocumentIds={loadingDocumentIds}
        message={message}
        localModelMetricsTarget={resolveLocalModelMetricsTarget(message, {
          directPeerId,
          hasEarlierMessages: index > 0,
          isEarliestInRoom: index === 0,
          nextMessage: candidateMessages[index + 1],
          roomCreatedAt,
        })}
        openingGreeting={displayAgentOpeningGreeting(
          message,
          candidateMessages[index + 1],
          directPeerId,
          t,
        )}
        messageFilePreview={messageFilePreview}
        canMentionAuthor={mentionableActorIds.has(message.author.id)}
        isAuthorMember={memberActorIds.has(message.author.id)}
        onCardComposeIntent={onCardComposeIntent}
        onCardDecision={onCardDecision}
        onOpenArtifact={onOpenArtifact}
        onOpenMessageFile={previewMessageFile}
        presentation={safePresentations[message.id]}
        onOpenProfile={onOpenProfile}
        onOpenDirectChat={onOpenDirectChat}
        onOpenUrl={onOpenUrl}
        onOpenThread={onOpenThread}
        onMentionAuthor={onMentionAuthor}
        onCreateIssueMessage={onCreateIssueMessage}
        onForkToSideChat={onForkToSideChat}
        onForwardMessage={onForwardMessage}
        onSaveToHelper={onSaveToHelper}
        onReply={onReply}
        onQuickFollowUp={onQuickFollowUp}
        onReplyWithQuote={onReplyWithQuote}
        onQuoteBlock={onQuoteBlock}
        onToggleReaction={onToggleReaction}
        onTogglePin={onTogglePin}
        isPinned={pinnedMessageIds.has(message.id)}
        actorKinds={actorKinds}
        selectedAsContext={selectedContextMessageIds.has(message.id)}
        tenantId={tenantId}
        focused={message.id === focusedMessageId}
        focusHighlight={
          message.id === focusedMessageId ? focusedMessageHighlight : undefined
        }
        focusNonce={
          message.id === focusedMessageId ? focusedMessageNonce : undefined
        }
        workspaceAgentIds={workspaceAgentIds}
      />
    );
  };
  const renderMessage = (
    message: TeamHubMessage,
    index: number,
    hideTime = false,
    forceShowAuthor = false,
  ) => {
    const previous = candidateMessages[index - 1];
    const startsConversation =
      !hideTime && messageStartsConversation(message, previous);
    const before = repliesBefore.get(message.id);
    const previousAuthor =
      previous && !isRoomNotice(previous) ? previous.author.id : undefined;
    return (
      <Fragment key={message.id}>
        {renderReplies(before, previousAuthor)}
        {renderMessageDividers(message, index, hideTime)}
        {renderMessageRow(message, index, {
          forceShowAuthor,
          startsConversation,
        })}
      </Fragment>
    );
  };

  return (
    <AgentAvatarStatusContext.Provider value={avatarContext}>
      {linkedSource ? (
        <LinkedSourceMessagePanel
          actorDisplayNames={actorDisplayNames}
          agentComputerByActorId={agentComputerByActorId}
          currentActorId={currentActorId}
          directAgentPeer={directAgentPeer}
          directPeerId={directPeerId}
          documentTitles={referenceTitles}
          documentMetadata={documentMetadata}
          focusHighlight={linkedSourceHighlight}
          focusNonce={
            linkedSourceNonce !== undefined
              ? linkedSourceNonce
              : focusedMessageNonce
          }
          loadingDocumentIds={loadingDocumentIds}
          linkedSource={linkedSource}
          messageFilePreview={messageFilePreview}
          memberActorIds={memberActorIds}
          mentionableActorIds={mentionableActorIds}
          onClose={onCloseLinkedSource}
          onCardComposeIntent={onCardComposeIntent}
          onCardDecision={onCardDecision}
          onOpenArtifact={onOpenArtifact}
          onOpenMessageFile={previewMessageFile}
          onOpenProfile={onOpenProfile}
          onOpenUrl={onOpenUrl}
          onOpenThread={onOpenThread}
          onMentionAuthor={onMentionAuthor}
          onReply={onReply}
          onReplyWithQuote={onReplyWithQuote}
          resolveLocalModelMetricsTarget={resolveLocalModelMetricsTarget}
          roomCreatedAt={roomCreatedAt}
          presentations={safePresentations}
          selectedContextMessageIds={selectedContextMessageIds}
          tenantId={tenantId}
          workspaceAgentIds={workspaceAgentIds}
        />
      ) : null}
      <div
        className={cn(
          "room-readable min-w-0 px-0",
          hasTimelineContent || canLoadOlder ? "pt-16 pb-8" : "my-auto py-5",
        )}
      >
        {/* Earlier Messages load as the reader scrolls near the top. */}
        {loadingOlder ? <LoadingOlderMessages /> : null}
        {onEarlierConversation ? (
          <div className="mb-2 flex justify-center">
            <Button onClick={onEarlierConversation} size="compact" tone="ghost">
              {t(chatMessages.earlierConversation)}
            </Button>
          </div>
        ) : null}

        {hasTimelineContent ? (
          <div className="room-message-list flex min-w-0 flex-col gap-1">
            {candidateMessages.map((message, index) => {
              if (
                answerPairAt.covered.has(index) ||
                momentStarts.has(index - 1) ||
                answerReceiptAt.covered.has(index) ||
                activityGroupLayout.covered.has(index)
              )
                return null;
              const leadingNotices =
                anchoredTerminalRuns.beforeBlock.get(index);
              const hasLeadingNotices = Boolean(leadingNotices?.length);
              const leadingSupplemental =
                activityGroupLayout.anchoredBefore.get(index);
              const followsActivityGroup = Boolean(
                leadingSupplemental ||
                activityGroupLayout.claimed.has(index - 1),
              );
              const renderLeadingSupplemental = leadingSupplemental ? (
                <AgentActivityGroup
                  actorDisplayNames={actorDisplayNames}
                  currentActorId={currentActorId}
                  entries={leadingSupplemental.entries}
                  groupKey={leadingSupplemental.key}
                  key={leadingSupplemental.key}
                  onInspectEntry={setInspectedActivityEntry}
                  onInspectTask={onInspectTask}
                  onInspectWorkItem={onInspectWorkItem}
                  onNavigateWebSearch={onNavigateWebSearch}
                  onOpenDirectChat={onOpenDirectChat}
                  onOpenProfile={onOpenProfile}
                  roomId={roomId}
                  settled={isActivityGroupSettled(
                    leadingSupplemental.entries,
                    false,
                  )}
                  tenantId={tenantId}
                />
              ) : null;
              const activityBlock = activityGroupLayout.starts.get(index);
              if (activityBlock) {
                const isLatestTimelineBlock =
                  activityBlock.endMessageIndex >=
                    candidateMessages.length - 1 &&
                  !activityGroupLayout.trailing;
                return (
                  <Fragment key={activityBlock.key}>
                    {renderLeadingSupplemental}
                    {renderTerminalNoticeSlot(leadingNotices)}
                    {renderMessageDividers(message, index)}
                    {activityBlock.mode === "group" ? (
                      <AgentActivityGroup
                        actorDisplayNames={actorDisplayNames}
                        currentActorId={currentActorId}
                        entries={activityBlock.entries}
                        focusedMessageHighlight={focusedMessageHighlight}
                        focusedMessageId={focusedMessageId}
                        focusedMessageNonce={focusedMessageNonce}
                        groupKey={activityBlock.key}
                        onInspectEntry={setInspectedActivityEntry}
                        onInspectTask={onInspectTask}
                        onInspectWorkItem={onInspectWorkItem}
                        onNavigateWebSearch={onNavigateWebSearch}
                        onOpenDirectChat={onOpenDirectChat}
                        onOpenProfile={onOpenProfile}
                        roomId={roomId}
                        settled={isActivityGroupSettled(
                          activityBlock.entries,
                          isLatestTimelineBlock && roomWorking,
                        )}
                        tenantId={tenantId}
                      />
                    ) : (
                      <AgentActivitySingleRow
                        actorDisplayNames={actorDisplayNames}
                        currentActorId={currentActorId}
                        entry={activityBlock.entries[0]!}
                        focusHighlight={
                          focusedMessageId &&
                          activityBlock.messageIds.includes(focusedMessageId)
                            ? focusedMessageHighlight
                            : undefined
                        }
                        focusNonce={
                          focusedMessageId &&
                          activityBlock.messageIds.includes(focusedMessageId)
                            ? focusedMessageNonce
                            : undefined
                        }
                        focused={Boolean(
                          focusedMessageId &&
                          activityBlock.messageIds.includes(focusedMessageId),
                        )}
                        onInspectEntry={setInspectedActivityEntry}
                        onInspectTask={onInspectTask}
                        onInspectWorkItem={onInspectWorkItem}
                        onNavigateWebSearch={onNavigateWebSearch}
                        onOpenDirectChat={onOpenDirectChat}
                        onOpenProfile={onOpenProfile}
                      />
                    )}
                  </Fragment>
                );
              }
              const receiptRun = answerReceiptAt.starts.get(index);
              if (receiptRun) {
                const receiptFocused = Boolean(
                  focusedMessageId &&
                  receiptRun.receipt.messageIds.includes(focusedMessageId),
                );
                return (
                  <Fragment key={message.id}>
                    {renderLeadingSupplemental}
                    {renderTerminalNoticeSlot(leadingNotices)}
                    {renderMessageDividers(message, index)}
                    <DecisionAnswerReceiptBubble
                      focused={receiptFocused}
                      focusNonce={
                        receiptFocused ? focusedMessageNonce : undefined
                      }
                      receipt={receiptRun.receipt}
                    />
                  </Fragment>
                );
              }
              const pair = answerPairAt.starts.get(index);
              if (pair) {
                const groupMessages = candidateMessages.slice(
                  pair.start,
                  pair.end + 1,
                );
                return (
                  <Fragment key={message.id}>
                    {renderLeadingSupplemental}
                    {renderTerminalNoticeSlot(leadingNotices)}
                    {renderMessageDividers(message, index)}
                    <ParallelRepliesGroup
                      items={groupMessages.map((answer, offset) => ({
                        authorId: answer.author.id,
                        authorName:
                          actorDisplayNames[answer.author.id] ??
                          answer.author.display_name,
                        message: answer,
                        node: renderMessageRow(answer, pair.start + offset, {
                          forceShowAuthor: true,
                          startsConversation: false,
                        }),
                      }))}
                      kind="paired-answers"
                      parentId={pair.parentId}
                    />
                  </Fragment>
                );
              }
              const next = candidateMessages[index + 1];
              if (!momentStarts.has(index) || !next) {
                return (
                  <Fragment key={message.id}>
                    {renderLeadingSupplemental}
                    {renderTerminalNoticeSlot(leadingNotices)}
                    {renderMessage(
                      message,
                      index,
                      false,
                      hasLeadingNotices || followsActivityGroup,
                    )}
                  </Fragment>
                );
              }
              return (
                <Fragment key={message.id}>
                  {renderLeadingSupplemental}
                  {renderTerminalNoticeSlot(leadingNotices)}
                  {renderMessageDividers(message, index)}
                  <ParallelRepliesGroup
                    ariaLabel={t(chatMessages.saidAtTheSameMoment)}
                    items={[message, next].map((entry, offset) => ({
                      authorId: entry.author.id,
                      authorName:
                        actorDisplayNames[entry.author.id] ??
                        entry.author.display_name,
                      message: entry,
                      node: renderMessageRow(entry, index + offset, {
                        forceShowAuthor: true,
                        startsConversation: false,
                      }),
                    }))}
                    kind="same-moment"
                  />
                </Fragment>
              );
            })}
            {activityGroupLayout.trailing ? (
              <AgentActivityGroup
                actorDisplayNames={actorDisplayNames}
                currentActorId={currentActorId}
                entries={activityGroupLayout.trailing.entries}
                groupKey={activityGroupLayout.trailing.key}
                key={activityGroupLayout.trailing.key}
                onInspectEntry={setInspectedActivityEntry}
                onInspectTask={onInspectTask}
                onInspectWorkItem={onInspectWorkItem}
                onNavigateWebSearch={onNavigateWebSearch}
                onOpenDirectChat={onOpenDirectChat}
                onOpenProfile={onOpenProfile}
                roomId={roomId}
                settled={isActivityGroupSettled(
                  activityGroupLayout.trailing.entries,
                  roomWorking,
                )}
                tenantId={tenantId}
              />
            ) : null}
            {safePendingMessages.map((message, index) => {
              // A sending Message shows the time line its committed row
              // will show, so the commit does not insert one above it.
              const leadingNotices = anchoredTerminalRuns.beforePending.get(
                message.clientId,
              );
              const hasLeadingNotices = Boolean(leadingNotices?.length);
              const startsConversation = timeStartsConversation(
                message.createdAt,
                index > 0
                  ? safePendingMessages[index - 1]!.createdAt
                  : candidateMessages.at(-1)?.created_at,
              );
              const before = repliesBefore.get(message.clientId);
              const last = candidateMessages.at(-1);
              return (
                <Fragment key={message.clientId}>
                  {renderTerminalNoticeSlot(leadingNotices)}
                  {renderReplies(
                    before,
                    index > 0
                      ? currentActorId
                      : last && !isRoomNotice(last)
                        ? last.author.id
                        : undefined,
                  )}
                  {startsConversation ? (
                    <div className="room-conversation-time text-center text-xs text-app-subtle">
                      <time
                        dateTime={new Date(message.createdAt).toISOString()}
                      >
                        {formatMessageTime(
                          new Date(message.createdAt).toISOString(),
                          translation,
                        )}
                      </time>
                    </div>
                  ) : null}
                  <div
                    className="contents"
                    data-pending-client-id={message.clientId}
                  >
                    <PendingMessageRow
                      actorId={currentActorId}
                      actorName={
                        actorDisplayNames[currentActorId ?? ""] ??
                        t(commonMessages.you)
                      }
                      directAgentPeer={directAgentPeer}
                      hasReply={hasReplyAction}
                      startsGroup={
                        hasLeadingNotices ||
                        startsConversation ||
                        !!before ||
                        (index === 0 && startsOwnGroup)
                      }
                      message={message}
                      onCancel={onCancel}
                      onOpenProfile={onOpenProfile}
                      onRestoreToDraft={onRestoreToDraft}
                      onRetry={onRetry}
                    />
                  </div>
                </Fragment>
              );
            })}
            {(() => {
              const lastCommitted = candidateMessages.at(-1);
              let previousAuthorId =
                safePendingMessages.length > 0
                  ? currentActorId
                  : lastCommitted?.author.id;
              let previousIsNotice = Boolean(
                safePendingMessages.length === 0 &&
                lastCommitted &&
                isRoomNotice(lastCommitted),
              );
              return voiceLiveEntries.map((entry) => {
                if (entry.kind === "reply") {
                  const startsGroup =
                    previousAuthorId !== entry.reply.actor.id ||
                    previousIsNotice;
                  previousAuthorId = entry.reply.actor.id;
                  previousIsNotice = false;
                  return (
                    <VoiceLiveReplyRow
                      hasReply={hasReplyAction}
                      key={entry.key}
                      reply={entry.reply}
                      startsGroup={startsGroup}
                    />
                  );
                }
                const leadingNotices =
                  anchoredTerminalRuns.beforeVoiceDraft.get(entry.key);
                const hasLeadingNotices = Boolean(leadingNotices?.length);
                const showDivider =
                  entry.isFirstDraft &&
                  draftStartsConversation &&
                  entry.draft.startedAt !== undefined;
                const startsGroup =
                  hasLeadingNotices ||
                  showDivider ||
                  previousAuthorId !== entry.draft.actor.id ||
                  previousIsNotice;
                previousAuthorId = entry.draft.actor.id;
                previousIsNotice = false;
                return (
                  <Fragment key={entry.key}>
                    {renderTerminalNoticeSlot(leadingNotices)}
                    {showDivider && entry.draft.startedAt !== undefined ? (
                      <div className="room-conversation-time text-center text-xs text-app-subtle">
                        <time
                          dateTime={new Date(
                            entry.draft.startedAt,
                          ).toISOString()}
                        >
                          {formatMessageTime(
                            new Date(entry.draft.startedAt).toISOString(),
                            translation,
                          )}
                        </time>
                      </div>
                    ) : null}
                    <VoiceLiveDraftRow
                      animateEnter={entry.animateEnter}
                      directAgentPeer={directAgentPeer}
                      draft={entry.draft}
                      hasReply={hasReplyAction}
                      startsGroup={startsGroup}
                      tenantId={tenantId}
                    />
                  </Fragment>
                );
              });
            })()}
            {renderTerminalNoticeSlot(anchoredTerminalRuns.trailing)}
            {terminalNotice ? (
              <ChatTimelineNotice role="status">
                {terminalNotice}
              </ChatTimelineNotice>
            ) : null}
          </div>
        ) : messagesArriving ? null : (
          (emptyState ?? <MessageTimelineEmptyState />)
        )}
      </div>
      {filePreviewError ? (
        <p className="room-readable mb-2 text-xs text-app-danger" role="alert">
          {filePreviewError}
        </p>
      ) : null}
      {inspectedActivityEntry ? (
        <Suspense fallback={null}>
          <LazyAgentActivityDetailDialog
            actorDisplayNames={actorDisplayNames}
            currentActorId={currentActorId}
            directPeerId={directPeerId}
            entry={inspectedActivityEntry}
            onClose={() => setInspectedActivityEntry(null)}
            onOpenAgentActivity={onOpenAgentActivity}
            onOpenAgentMemory={onOpenAgentMemory}
            onOpenDirectChat={onOpenDirectChat}
            onOpenProfile={onOpenProfile}
            onOpenThread={onOpenThread}
            onOpenUrl={onOpenUrl}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </AgentAvatarStatusContext.Provider>
  );
}

export {
  AgentStreamingStatusDock,
  AgentTerminalRunNotices,
  buildRuntimeTimelineViews,
  hasAgentStreamingStatusDockEntries,
  hasRoomExecutionDockEntries,
  RoomExecutionDock,
  type AgentStreamingTypingAgent,
  type RoomExecutionBackgroundTaskControls,
  type RuntimeTimelineViewCache,
} from "./agent-streaming-status-dock";

function LinkedSourceMessagePanel({
  actorDisplayNames,
  agentComputerByActorId,
  currentActorId,
  directAgentPeer,
  directPeerId,
  documentTitles,
  documentMetadata,
  focusHighlight,
  focusNonce,
  loadingDocumentIds,
  linkedSource,
  messageFilePreview,
  memberActorIds,
  mentionableActorIds,
  onClose,
  onCardComposeIntent,
  onCardDecision,
  onOpenArtifact,
  onOpenMessageFile,
  onOpenProfile,
  onOpenUrl,
  onOpenThread,
  onMentionAuthor,
  onReply,
  onQuickFollowUp,
  onReplyWithQuote,
  resolveLocalModelMetricsTarget,
  roomCreatedAt,
  presentations,
  selectedContextMessageIds,
  tenantId,
  workspaceAgentIds,
}: {
  actorDisplayNames: Readonly<Record<string, string>>;
  agentComputerByActorId?: ReadonlyMap<string, AgentComputerIdentity>;
  currentActorId?: string;
  directAgentPeer?: TeamHubActorRef;
  directPeerId?: string;
  documentTitles: Readonly<Record<string, string>>;
  documentMetadata: Readonly<Record<string, DocumentCardMetadata>>;
  focusHighlight?: string | null;
  focusNonce?: number | null;
  loadingDocumentIds: ReadonlySet<string>;
  linkedSource: LinkedSourceMessage;
  messageFilePreview: "enabled" | "disabled";
  memberActorIds: ReadonlySet<string>;
  mentionableActorIds: ReadonlySet<string>;
  onClose: () => void;
  onCardComposeIntent?: () => void;
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => void;
  onOpenProfile: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  onQuickFollowUp?: (prompt: string) => void;
  onReplyWithQuote?: (reply: StagedQuoteReply) => void;
  resolveLocalModelMetricsTarget?: (
    message: TeamHubMessage,
    context?: LocalModelMetricsMessageContext,
  ) =>
    | import("./local-model-message-metrics").LocalModelMetricsTarget
    | undefined;
  roomCreatedAt?: string;
  presentations: Record<string, TeamHubMessagePresentation>;
  selectedContextMessageIds: ReadonlySet<string>;
  tenantId: string;
  workspaceAgentIds: ReadonlySet<string>;
}) {
  const t = useT();
  return (
    <section
      aria-label={t(m.linkedSourceMessage)}
      className="bg-app-surface-soft"
    >
      <div className="room-readable px-4 py-3 md:px-0">
        <div className="mb-2 flex min-h-8 items-center justify-between gap-3">
          <p className="text-xs font-semibold text-app-muted">
            {t(m.linkedSourceMessage)}
          </p>
          <Button
            data-voice-close
            aria-label={t(m.closeLinkedSourceMessage)}
            onClick={onClose}
            size="compactIcon"
            title={t(m.closeLinkedSourceMessage)}
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
        {linkedSource.kind === "loading" ? (
          <div className="flex gap-2.5 py-3" role="status">
            <span className="sr-only">{t(m.loadingSourceMessage)}</span>
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 pt-1">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-2 w-10" />
              </div>
              <Skeleton className="mt-2.5 h-3 w-4/5" />
              <Skeleton className="mt-1.5 h-3 w-2/5" />
            </div>
          </div>
        ) : linkedSource.kind === "error" ? (
          <div
            className="flex min-h-12 items-center justify-between gap-3"
            role="alert"
          >
            <p className="text-sm text-app-muted">
              {t(m.sourceMessageUnavailable)}
            </p>
            <Button onClick={linkedSource.retry} size="compact">
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <MessageRow
            actorDisplayNames={actorDisplayNames}
            authorComputerIdentity={agentComputerByActorId?.get(
              linkedSource.message.author.id,
            )}
            currentActorId={currentActorId}
            directAgentPeer={directAgentPeer}
            documentTitles={documentTitles}
            documentMetadata={documentMetadata}
            focused
            localModelMetricsTarget={resolveLocalModelMetricsTarget?.(
              linkedSource.message,
              {
                directPeerId: directPeerId ?? directAgentPeer?.id,
                hasEarlierMessages: false,
                isEarliestInRoom: false,
                roomCreatedAt,
              },
            )}
            focusHighlight={focusHighlight}
            focusNonce={focusNonce}
            loadingDocumentIds={loadingDocumentIds}
            messageFilePreview={messageFilePreview}
            message={linkedSource.message}
            onOpenUrl={onOpenUrl}
            canMentionAuthor={mentionableActorIds.has(
              linkedSource.message.author.id,
            )}
            isAuthorMember={memberActorIds.has(linkedSource.message.author.id)}
            onCardComposeIntent={onCardComposeIntent}
            onCardDecision={onCardDecision}
            onOpenArtifact={onOpenArtifact}
            onOpenMessageFile={onOpenMessageFile}
            onOpenProfile={onOpenProfile}
            onOpenThread={onOpenThread}
            onMentionAuthor={onMentionAuthor}
            onReply={onReply}
            onQuickFollowUp={onQuickFollowUp}
            onReplyWithQuote={onReplyWithQuote}
            presentation={presentations[linkedSource.message.id]}
            selectedAsContext={selectedContextMessageIds.has(
              linkedSource.message.id,
            )}
            tenantId={tenantId}
            workspaceAgentIds={workspaceAgentIds}
          />
        )}
      </div>
    </section>
  );
}
