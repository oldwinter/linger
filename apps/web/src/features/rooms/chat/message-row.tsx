import { ComputerLabel } from "./target-computer/computer-label";
/* oxlint-disable react-doctor/no-giant-component -- ConversationMessageRow still owns card, attachment, Thread, and runtime presentation; splitting that ownership is a separate refactor. */
import "@/app/room-chat-surface.css";
import { CollapsibleUserPrompt } from "./reading-flow-lingerx/collapsible-user-prompt";
import { resolveMessageReadingMode } from "./reading-flow-lingerx/reading-flow-mode";
import {
  AlarmClockIcon,
  Bug01Icon,
  Cancel01Icon,
  CheckListIcon,
  Copy01Icon,
  DragDropVerticalIcon,
  GitForkIcon,
  Link01Icon,
  Message01Icon,
  MoreHorizontalIcon,
  NoteEditIcon,
  PinIcon,
  PinOffIcon,
  SentIcon,
  SmilePlusIcon,
  SparklesIcon,
  StopCircleIcon,
  TextQuoteIcon,
  Tick02Icon,
  Undo03Icon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { MessageActionButton, TearOffHandle } from "./message-action-button";

import { openTearOff } from "@/features/pinned-widgets/tear-off";
import { tearOffMessages } from "@/features/pinned-widgets/tear-off-entry.messages";
import { useOptionalDeveloperMode } from "@/features/developer-mode/developer-mode-context";
import type { Message } from "@/i18n/messages";
import {
  MessageReferenceCitationsSlot,
  saveToHelperMenuItem,
} from "@/features/helpers/helper-citations-slot";
import { focusPulseAttributes } from "../source-jump";
import { useCanTearOffMessage } from "./use-can-tear-off-room";
import {
  ActionMenu,
  isEditableContextMenuTarget,
  type ActionMenuItem,
  type MenuSection,
} from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { hasEveryoneMentionToken } from "@/features/teamhub/everyone-mention";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { FileTypeIcon } from "@/features/library/workspace-file-icon";
import { documentFileName } from "@/features/library/document-display-name";
import { isDocumentCardSegment } from "@/features/teamhub/teamhub-message-content";
import {
  useOptionalTeamHubRuntime,
  type TeamHubDocumentPreviewTarget,
  type TeamHubMessagePresentation,
  type TeamHubPresentedAttachment,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubLocalComputer,
  TeamHubMessage,
  TeamHubMessageDocumentSegment,
  TeamHubMessageFileSegment,
  TeamHubMessageReactionId,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";
import { resolvePointChatTextBlock } from "@/features/teamhub/point-chat-envelope";
import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import {
  knownRoomMessageCard,
  type RoomCardDecision,
} from "../cards/room-message-card-contract";
import { RoomMessageCard } from "../cards/room-message-card";
import {
  documentCardPresentation,
  type DocumentCardMetadata,
} from "../files/document-card-metadata";
import { cn } from "@/lib/cn";
import { formatDateTime, formatShortTime } from "@/lib/date-format";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";
import { artifactFileTypeLabel } from "../files/artifact-file-kind";

import { artifactPreviewMaxFileBytes } from "../files/artifact-preview-limits";
import { chatImageSize, useDecodedImage } from "../files/local-message-images";
import { FolderFanCard } from "../files/folder-fan-card";
import {
  MessageFileItemSkeleton,
  fileItemDetail,
} from "../files/message-file-item-skeleton";
import { ActorAvatar } from "../members/actor-avatar";
import { MessageAuthorAvatar } from "./message-author-avatar";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { MessageAuthorHeader } from "./message-author-header";
import { roomMessageUrl } from "../room-routes";
import { useRoomRenderTiming } from "../room-render-timing";
import {
  messageBodyBlocks,
  messageBodyRuns,
  type MessageTextBlock,
} from "./message-body-blocks";
import { ChatNoticeRetryButton, ChatTimelineNotice } from "./chat-notice-bar";
import { composerMessages } from "./composer.messages";
import { messageQuoteText } from "./message-quote";
import { messagePlainText } from "./message-plain-text";
import { chatMessages } from "./chat.messages";
import { OwnMessageReceipts } from "./own-message-receipts";
import { MessageBubble } from "./message-bubble";
import { MessageCard } from "./message-card";
import { AgentMessageReceiptsSlot } from "./action-receipt/action-receipt-slot";
import { MessageReplyTelemetrySlot } from "./reply-telemetry-lingerx/reply-telemetry-slot";
import { readAloudMessages } from "../read-aloud-lingerx/read-aloud.messages";
import { toggleMessageReadAloudLazy } from "../read-aloud-lingerx/read-aloud-launcher";
import {
  MessageReadAloudSlot,
  resolveReadableAssistantText,
} from "../read-aloud-lingerx/read-aloud-slot";
import { useIsMessageReadingAloud } from "../read-aloud-lingerx/read-aloud-store";
import { MessageTruncationContinueSlot } from "./truncation-continue-lingerx/truncation-continue-slot";
import { AdaptiveMessageBody } from "./adaptive-message-body";
import { BlockQuoteSource, MessageMarkdown } from "./message-markdown";
import type { RoomBlockQuote } from "../room-drafts";
import { PointChatContextChip } from "./point-chat-context-chip";
import { useReactionCheer } from "./message-reactions/reaction-cheer";
import {
  hasOwnReaction,
  messageSupportsReactions,
} from "./message-reactions/reaction-state";
import { applySearchTermHighlight } from "./search-term-highlight";
import {
  isDecisionCardSettled,
  supportsApprovalRerequest,
  useEffectiveDecisionCard,
} from "../cards/card-lifecycle";
import { usePrefersReducedMotion } from "../use-prefers-reduced-motion";
import { timelineCardNotice } from "../cards/settled-card-notice";
import { SettledCardNotice } from "./decision-answer-receipt-bubble";
import { SettledCardReceipt } from "../cards/card-receipt";
import { canRestoreFailedDraft } from "./pending-message-failure";
import type { PendingRoomMessage } from "./pending-room-message";
import { ReplyContext } from "./reply-context";
import {
  canQuoteBlocks,
  quoteReplyFromMessage,
  type StagedQuoteReply,
} from "./quote-reply";
import { RoomNoticeRow } from "./room-notice-row";
import { ThreadReplyPreview } from "./thread-reply-preview";
import { OWN_ENTRANCE_MS, ownSendStartedAt } from "./recent-own-sends";
import {
  resolveTargetBotForMessage,
  useOwnBotBubblePresentation,
} from "./bot-bubble-theme";
import { isVoiceTurnIdempotencyKey } from "./voice-mode/voice-turn-key";
import type { LocalModelMetricsTarget } from "./local-model-message-metrics";

const LocalModelRequestMetricsPopover = lazy(async () => ({
  default: (await import("./local-model-request-metrics-popover"))
    .LocalModelRequestMetricsPopover,
}));

import {
  LazyMessageMailCanvas as MessageMailCanvas,
  LazyMessageReactionPicker,
  SuspendedMessageFileAttachment as MessageFileAttachment,
  SuspendedMessageFileItem as MessageFileItem,
  SuspendedMessageHtmlFragment as MessageHtmlFragment,
  SuspendedMessageMeetingNotes as MessageMeetingNotes,
  SuspendedMessageReactionBar as MessageReactionBar,
} from "./message-row-lazy";

export type { PendingRoomMessage } from "./pending-room-message";

const SENDING_NOTICE_DELAY_MS = 1000;
const EMPTY_ACTOR_KINDS: Readonly<Record<string, "human" | "agent">> = {};
const EMPTY_DOCUMENT_IDS: ReadonlySet<string> = new Set();

// References `sideChat.forkToSideChat` and `developerMode.inspectTrace` so
// MessageRow avoids statically pulling both full feature catalogs into Room Chat.
const forkToSideChatMessage: Message<"Continue in Side Chat…"> = {
  id: "sideChat.forkToSideChat",
  source: "Continue in Side Chat…",
};
const inspectTraceMessage: Message<"Inspect trace"> = {
  id: "developerMode.inspectTrace",
  source: "Inspect trace",
};

interface MessageRowProps {
  authorizationComputer?: TeamHubLocalComputer;
  actorDisplayNames: Readonly<Record<string, string>>;
  /** Resolved host computer identity for Agent authors when multi-computer disambiguation applies. */
  authorComputerIdentity?: AgentComputerIdentity;
  currentActorId?: string;
  /** Direct Room or Side Chat peer Agent whose primary color tints outgoing own bubbles. */
  directAgentPeer?: TeamHubActorRef;
  canMentionAuthor?: boolean;
  isAuthorMember?: boolean;
  documentTitles: Readonly<Record<string, string>>;
  documentMetadata: Readonly<Record<string, DocumentCardMetadata>>;
  /** Documents whose metadata is still loading; their cards hold a placeholder. */
  loadingDocumentIds?: ReadonlySet<string>;
  message: TeamHubMessage;
  openingGreeting?: string;
  messageFilePreview?: "enabled" | "disabled";
  onCardComposeIntent?: () => void;
  onCardDecision: (decision: RoomCardDecision) => Promise<void> | void;
  onOpenArtifact: (document: TeamHubDocumentPreviewTarget) => void;
  onOpenMessageFile: (
    segment: TeamHubMessageFileSegment | TeamHubMessageDocumentSegment,
  ) => void;
  onOpenProfile: (actorId: string) => void;
  /** Opens the Direct Room with an Agent a Room notice names. */
  onOpenDirectChat?: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  onMentionAuthor?: (actor: TeamHubActorRef) => void;
  onCreateIssueMessage?: (message: TeamHubMessage) => void;
  onForkToSideChat?: (message: TeamHubMessage) => void;
  onForwardMessage?: (message: TeamHubMessage) => void;
  onSaveToHelper?: (message: TeamHubMessage) => void;
  onReply?: (message: TeamHubMessage) => void;
  /** Fills the Room composer with a quick follow-up prompt (e.g. from concise action chips). */
  onQuickFollowUp?: (prompt: string) => void;
  /** Stages the Message as a Markdown quote in the composer. */
  onReplyWithQuote?: (reply: StagedQuoteReply) => void;
  onQuoteBlock?: (quote: RoomBlockQuote) => void;
  onToggleReaction?: (
    message: TeamHubMessage,
    reactionId: TeamHubMessageReactionId,
  ) => Promise<void>;
  onTogglePin?: (message: TeamHubMessage, pinned: boolean) => Promise<void>;
  isPinned?: boolean;
  actorKinds?: Readonly<Record<string, "human" | "agent">>;
  presentation?: TeamHubMessagePresentation;
  tenantId: string;
  selectedAsContext?: boolean;
  /** Arrived after the Room opened, so it lifts in on its own. */
  entering?: boolean;
  showAuthor?: boolean;
  focused?: boolean;
  /** Keyword the global search matched; shown as selected text while focused. */
  focusHighlight?: string | null;
  /** Present only for owned local-library Pi Agent reply messages. */
  localModelMetricsTarget?: LocalModelMetricsTarget;
  focusNonce?: number | null;
  isRecentMessage?: boolean;
  offscreenVirtualize?: boolean;
  workspaceAgentIds: ReadonlySet<string>;
}

function MessageQuoteProvider({
  message,
  stage,
  body,
  sourceStart,
  children,
}: {
  message: TeamHubMessage;
  stage?: MessageRowProps["onQuoteBlock"];
  body: string;
  sourceStart?: number;
  children: React.ReactNode;
}) {
  const value = useMemo(
    () =>
      stage && sourceStart !== undefined && canQuoteBlocks(message)
        ? { message, stage, body, sourceStart }
        : null,
    [message, stage, body, sourceStart],
  );
  return (
    <BlockQuoteSource.Provider value={value}>
      {children}
    </BlockQuoteSource.Provider>
  );
}

let messageRowRenderObserverForTest: ((messageId: string) => void) | null =
  null;

export function setMessageRowRenderObserverForTest(
  observer: ((messageId: string) => void) | null,
) {
  messageRowRenderObserverForTest = observer;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    messageRowRenderObserverForTest = null;
  });
}

export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { message } = props;
  if (
    import.meta.env.MODE === "test" &&
    messageRowRenderObserverForTest !== null
  ) {
    messageRowRenderObserverForTest(message.id);
  }

  if (message.card_context_message_id) return null;
  if (message.message_kind === "room_notice") {
    return (
      <RoomNoticeRow
        currentActorId={props.currentActorId}
        entering={props.entering}
        message={message}
        onOpenDirectChat={props.onOpenDirectChat}
        onOpenProfile={props.onOpenProfile}
      />
    );
  }

  const card = knownRoomMessageCard(message.card);
  // Preserve settled receipts without bypassing payload validation.
  if (card) {
    return (
      <CardSettlementTransition
        notice={timelineCardNotice(card, props.currentActorId)}
        props={props}
      />
    );
  }
  return <ConversationMessageRow {...props} />;
});

const SETTLED_CARD_TRANSITION_MS = 180;

type CardTransitionPhase = "card" | "exiting" | "notice-entering" | "notice";

interface CardTransitionState {
  exitingProps: MessageRowProps | null;
  phase: CardTransitionPhase;
}

function CardSettlementTransition({
  notice,
  props,
}: {
  notice: ReturnType<typeof timelineCardNotice>;
  props: MessageRowProps;
}) {
  const reduceMotion = usePrefersReducedMotion();
  const [transition, setTransition] = useState<CardTransitionState>(() => ({
    exitingProps: null,
    phase: notice ? "notice" : "card",
  }));
  const lastUnsettledPropsRef = useRef<MessageRowProps>(props);

  useLayoutEffect(() => {
    if (!notice) {
      lastUnsettledPropsRef.current = props;
      setTransition((current) =>
        current.phase === "card" && current.exitingProps === null
          ? current
          : { exitingProps: null, phase: "card" },
      );
      return;
    }
    if (reduceMotion) {
      setTransition((current) =>
        current.phase === "notice" && current.exitingProps === null
          ? current
          : { exitingProps: null, phase: "notice" },
      );
      return;
    }
    setTransition((current) =>
      current.phase === "card"
        ? { exitingProps: lastUnsettledPropsRef.current, phase: "exiting" }
        : current,
    );
  }, [notice, props, reduceMotion]);

  useEffect(() => {
    if (transition.phase !== "exiting") return;
    const timer = window.setTimeout(() => {
      setTransition({ exitingProps: null, phase: "notice-entering" });
    }, SETTLED_CARD_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [transition.phase]);

  useEffect(() => {
    if (transition.phase !== "notice-entering") return;
    const frame = window.requestAnimationFrame(() => {
      setTransition({ exitingProps: null, phase: "notice" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [transition.phase]);

  if (transition.phase === "card") {
    return (
      <div
        className="transition-[opacity,transform] duration-[180ms] ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:transition-none"
        key="card"
      >
        <ConversationMessageRow {...props} />
      </div>
    );
  }

  if (transition.phase === "exiting") {
    return (
      <div
        aria-hidden="true"
        inert
        className="pointer-events-none scale-[0.98] opacity-0 transition-[opacity,transform] duration-[180ms] ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:transition-none"
        key="card"
        onTransitionEnd={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.propertyName !== "opacity") return;
          setTransition({ exitingProps: null, phase: "notice-entering" });
        }}
      >
        <ConversationMessageRow {...(transition.exitingProps ?? props)} />
      </div>
    );
  }

  if (!notice) {
    return <ConversationMessageRow {...props} />;
  }

  return (
    <div
      className={cn(
        "transition-opacity duration-[180ms] ease-out motion-reduce:transition-none",
        transition.phase === "notice-entering" ? "opacity-0" : "opacity-100",
      )}
      key="notice"
    >
      <SettledCardNotice
        focused={props.focused}
        focusNonce={props.focusNonce}
        message={props.message}
        notice={notice}
        tenantId={props.tenantId}
      />
    </div>
  );
}

const EMPTY_MESSAGE_MENTIONS: TeamHubActorRef[] = [];
const EMPTY_ATTACHMENTS: TeamHubPresentedAttachment[] = [];
const EMPTY_SEGMENTS: TeamHubMessageSegment[] = [];
const EMPTY_CONTEXT_MESSAGES: TeamHubMessage[] = [];
const EMPTY_COMMITTED_CONTEXT_MESSAGES: NonNullable<
  TeamHubMessage["context_messages"]
> = [];

function compactItems<T>(
  items: T[] | undefined,
  empty: T[],
  keep: (item: T) => boolean = Boolean,
): T[] {
  if (!Array.isArray(items)) return empty;
  return items.every(keep) ? items : items.filter(keep);
}

function ConversationMessageRow({
  authorizationComputer,
  actorDisplayNames,
  authorComputerIdentity,
  currentActorId,
  directAgentPeer,
  canMentionAuthor = false,
  isAuthorMember = false,
  entering = false,
  showAuthor = true,
  documentTitles,
  documentMetadata,
  loadingDocumentIds = EMPTY_DOCUMENT_IDS,
  message,
  openingGreeting,
  messageFilePreview = "enabled",
  onCardComposeIntent,
  onCardDecision,
  onOpenArtifact,
  onOpenMessageFile,
  onOpenProfile,
  onOpenUrl,
  onOpenThread,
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
  isPinned = false,
  actorKinds = EMPTY_ACTOR_KINDS,
  presentation,
  tenantId,
  selectedAsContext = false,
  focused = false,
  focusHighlight,
  focusNonce,
  isRecentMessage = false,
  offscreenVirtualize = false,
  localModelMetricsTarget,
  workspaceAgentIds,
}: MessageRowProps) {
  const t = useT();
  const rowRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focused || !focusHighlight) return;
    const body = rowRef.current?.querySelector(".message-row-body");
    if (!body) return;
    return applySearchTermHighlight(body, focusHighlight);
  }, [focused, focusHighlight, message.raw_message, message.segments]);
  const safeSegments = useMemo(
    () => compactItems(message.segments, EMPTY_SEGMENTS),
    [message.segments],
  );
  const presentationAttachments = compactItems(
    presentation?.attachments,
    EMPTY_ATTACHMENTS,
    (attachment) => Boolean(attachment?.document),
  );
  const presentationMentions = compactItems(
    presentation?.mentions,
    EMPTY_MESSAGE_MENTIONS,
  );
  const safeContextMessages = compactItems(
    message.context_messages,
    EMPTY_COMMITTED_CONTEXT_MESSAGES,
  );
  const isAgent = message.author.kind === "agent";
  const isOwn = message.author.id === currentActorId;
  const readingMode = resolveMessageReadingMode({
    authorId: message.author.id,
    authorKind: message.author.kind,
    directAgentPeer,
    hasCard: Boolean(message.card || message.card_title),
    isOwn,
  });
  const isBorderlessDirectAi = readingMode === "direct-borderless";
  const targetBot = isOwn
    ? resolveTargetBotForMessage({
        actorDisplayNames,
        directAgentPeer,
        mentions: presentationMentions.length
          ? presentationMentions
          : undefined,
        segments: safeSegments.length ? safeSegments : undefined,
      })
    : undefined;
  const botBubble = useOwnBotBubblePresentation(targetBot);
  // The entrance this browser's own send already began, measured once.
  const [ownEntranceElapsed] = useState(() => {
    const sentAt = isOwn ? ownSendStartedAt(message.id) : undefined;
    const elapsed = sentAt === undefined ? Infinity : Date.now() - sentAt;
    return elapsed < OWN_ENTRANCE_MS ? elapsed : undefined;
  });
  const storedAuthorName =
    actorDisplayNames[message.author.id] ?? message.author.display_name;
  const authorName = isAgent
    ? agentDisplayName(storedAuthorName, t)
    : storedAuthorName;
  const card = knownRoomMessageCard(message.card);
  const { card: displayCard } = useEffectiveDecisionCard(card);
  const cardProps = displayCard && {
    actorDisplayNames,
    card: displayCard,
    currentActorId,
    messageId: message.id,
    onComposeIntent: onCardComposeIntent,
    onDecision: onCardDecision,
    roomId: message.room_id,
    roomMemberDecisionAllowed:
      isAgent && workspaceAgentIds.has(message.author.id),
    tenantId,
  };
  // The owner needs the expired approval view to request a fresh confirmation.
  const canRequestAgain =
    displayCard?.status === "expired" &&
    Boolean(currentActorId) &&
    currentActorId === displayCard.decision_owner?.id &&
    supportsApprovalRerequest(displayCard);
  const settled =
    displayCard && isDecisionCardSettled(displayCard) && !canRequestAgain;
  const [initiallySettled] = useState(Boolean(settled));
  // Only a card sent as the Personal Profile delivery (card_kind) links to
  // Wiki Profile; the body's wording never decides it.
  const profileDelivery =
    isAgent && currentActorId && message.card_kind === "profile"
      ? {
          actorId: currentActorId,
          wikiPath: `/t/${encodeURIComponent(tenantId)}/library/wiki`,
          tenantId,
          roomId: message.room_id,
          authorId: message.author.id,
        }
      : undefined;
  const hasCardPayload = message.card !== undefined;
  const hasProfileDelivery = Boolean(profileDelivery);
  const readAloudText = useMemo(
    () =>
      resolveReadableAssistantText({
        hasCardPayload,
        hasProfileDelivery,
        message,
        openingGreeting,
      }),
    [hasCardPayload, hasProfileDelivery, message, openingGreeting],
  );
  const readAloudEligible = readAloudText.length > 0;
  const [reactionError, setReactionError] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const pinInFlightIdsRef = useRef<Set<string>>(new Set());
  const { cheer, cheerOnAdd } = useReactionCheer();
  const toggleReaction =
    onToggleReaction && currentActorId && messageSupportsReactions(message)
      ? (reactionId: TeamHubMessageReactionId) => {
          setReactionError(false);
          if (isAgent && !hasOwnReaction(message, reactionId, currentActorId)) {
            cheerOnAdd(reactionId);
          }
          void onToggleReaction(message, reactionId).catch(() =>
            setReactionError(true),
          );
        }
      : undefined;
  const bodyBlocks = useMemo(
    () =>
      openingGreeting === undefined
        ? messageBodyBlocks(safeSegments, message.raw_message)
        : [{ kind: "text" as const, body: openingGreeting }],
    [openingGreeting, safeSegments, message.raw_message],
  );
  const firstProfileBlock = profileDelivery && bodyBlocks[0];
  const profileParts =
    firstProfileBlock &&
    firstProfileBlock.kind === "text" &&
    !firstProfileBlock.segments
      ? /^([^\n]{1,120})\n\s*\n([\s\S]+)$/.exec(firstProfileBlock.body)
      : null;
  const renderedTextKey = useMemo(() => {
    if (!isAgent || card) return "";
    let key = "";
    for (const block of bodyBlocks) {
      if (block.kind === "text") {
        if (key) key += "\u0000";
        key += block.body;
      }
    }
    return key;
  }, [bodyBlocks, card, isAgent]);
  useRoomRenderTiming(
    "message",
    isAgent && !card && renderedTextKey.length > 0
      ? { roomId: message.room_id, messageId: message.id, result: "rendered" }
      : null,
    renderedTextKey,
  );
  const hasRichContent = bodyBlocks.some(
    (block) =>
      block.kind === "html_fragment" ||
      block.kind === "meeting_notes" ||
      block.kind === "artifact_tree" ||
      (block.kind === "document_card" &&
        block.segment.presentation === "canvas"),
  );
  // Cards and inline HTML take the full lane on narrow screens.
  const wideCard = Boolean(card || message.card_title || hasRichContent);
  const hasReactions =
    Array.isArray(message.reactions) && message.reactions.length > 0;
  const reactionBar =
    messageSupportsReactions(message) && (hasReactions || reactionError) ? (
      <MessageReactionBar
        actorDisplayNames={actorDisplayNames}
        actorKinds={actorKinds}
        currentActorId={currentActorId}
        error={reactionError}
        message={message}
        onToggle={toggleReaction}
      />
    ) : null;
  const reactionsUnderBubble = Boolean(reactionBar && hasReactions);
  const togglePin = onTogglePin
    ? () => {
        const messageId = message.id;
        if (pinInFlightIdsRef.current.has(messageId)) return;
        pinInFlightIdsRef.current.add(messageId);
        setPinError(null);
        let request: Promise<void>;
        try {
          request = Promise.resolve(onTogglePin(message, isPinned));
        } catch (error) {
          request = Promise.reject(error);
        }
        void request
          .catch(() =>
            setPinError(
              isPinned
                ? translate(chatMessages.couldNotUnpinMessage)
                : translate(chatMessages.couldNotPinMessage),
            ),
          )
          .finally(() => {
            pinInFlightIdsRef.current.delete(messageId);
          });
      }
    : undefined;
  const [contextMenu, setContextMenu] = useState<{
    readonly selectedText: string;
    readonly x: number;
    readonly y: number;
  } | null>(null);

  function handleMessageContextMenu(event: ReactMouseEvent<HTMLElement>) {
    if (event.defaultPrevented || event.shiftKey) return;
    if (isEditableContextMenuTarget(event.target)) return;
    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest(
        '[data-message-file-item], .message-row-actions, [role="menu"]',
      )
    ) {
      return;
    }
    const selection =
      typeof window !== "undefined" ? window.getSelection() : null;
    let selectedText = "";
    if (selection && !selection.isCollapsed && rowRef.current) {
      const anchorInRow =
        selection.anchorNode !== null &&
        rowRef.current.contains(selection.anchorNode);
      const focusInRow =
        selection.focusNode !== null &&
        rowRef.current.contains(selection.focusNode);
      if (anchorInRow || focusInRow) {
        selectedText = selection.toString().trim();
      }
    }
    // Preserve link-specific native or custom context menus when right-clicking
    // an anchor directly without an active message text selection.
    if (target?.closest("a[href]") && !selectedText) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({
      selectedText,
      x: event.clientX,
      y: event.clientY,
    });
  }

  const messageActions = (
    <ConversationMessageActions
      authorName={authorName}
      contextMenu={contextMenu}
      currentActorId={currentActorId}
      hasCardPayload={hasCardPayload}
      localModelMetricsTarget={
        openingGreeting !== undefined ? undefined : localModelMetricsTarget
      }
      isPinned={isPinned}
      message={message}
      onCloseContextMenu={() => setContextMenu(null)}
      onTogglePin={togglePin}
      onToggleReaction={toggleReaction}
      onOpenThread={onOpenThread}
      onCreateIssueMessage={onCreateIssueMessage}
      onForkToSideChat={onForkToSideChat}
      onForwardMessage={onForwardMessage}
      onSaveToHelper={onSaveToHelper}
      onReply={onReply}
      onReplyWithQuote={
        onReplyWithQuote && onQuoteBlock
          ? (reply) =>
              onReplyWithQuote({ ...reply, sourceMessageId: message.id })
          : onReplyWithQuote
      }
      readAloudText={readAloudText}
      restoreFocusTo={rowRef.current}
      tenantId={tenantId}
    />
  );
  const sentAtMs = message.created_at ? Date.parse(message.created_at) : NaN;
  const sentAtLocale = formatLocale();
  const sentAt = Number.isFinite(sentAtMs) ? (
    <time
      className="message-row-sent-at"
      dateTime={message.created_at}
      title={formatDateTime(sentAtMs, undefined, sentAtLocale)}
    >
      {formatShortTime(sentAtMs, sentAtLocale)}
    </time>
  ) : null;
  const messageSideMeta = (
    <div className="message-row-meta">
      {messageActions}
      {sentAt}
    </div>
  );
  const attachmentByDocument = new Map(
    presentationAttachments.map((attachment) => [
      attachment.document.id,
      attachment,
    ]),
  );
  const documentSegments = useMemo(
    () =>
      safeSegments.filter(
        (segment): segment is TeamHubMessageDocumentSegment =>
          segment.type === "document" && !isDocumentCardSegment(segment),
      ),
    [safeSegments],
  );
  // Cards lay out their own text. Keep it out of the surrounding bubbles
  // and let the regular file runs deduplicate inline and attached files.
  const bodyRuns = messageBodyRuns(
    card || message.card_title
      ? bodyBlocks.filter((block) => block.kind !== "text")
      : bodyBlocks,
    presentationAttachments,
  );
  const firstBubbleIndex = bodyRuns.findIndex((run) => run.kind === "bubble");
  // Text sits in a bubble, a Human's and an Agent's alike; its actions center
  // on that bubble alone.
  const bubbled = firstBubbleIndex >= 0;
  // As before: Reactions straddle the text bubble, and anything shown
  // outside it follows below.
  const reactionsOnBubble = bubbled;

  const renderText = (block: MessageTextBlock, index: number) => {
    const { cleanBody, context, segments } = resolvePointChatTextBlock(
      block.body,
      block.segments,
      isAgent,
    );
    const sweep = entering && isAgent && !card && "message-text-sweep";
    return (
      <div
        className={cn("message-row-body min-w-0 text-app-ink", sweep)}
        key={`text:${index}`}
      >
        {context ? <PointChatContextChip context={context} /> : null}
        <MessageQuoteProvider
          stage={onQuoteBlock}
          message={message}
          body={cleanBody}
          sourceStart={block.sourceStart}
        >
          <AdaptiveMessageBody
            authorizationComputer={authorizationComputer}
            authorKind={message.author.kind}
            body={cleanBody}
            documentTitles={documentTitles}
            focused={focused}
            focusNonce={focusNonce}
            hasCard={Boolean(message.card || message.card_title)}
            isRecentMessage={isRecentMessage}
            mentionEveryone={Boolean(message.mention_everyone)}
            mentions={presentationMentions}
            messageId={message.id}
            onOpenActor={onOpenProfile}
            onOpenMessageFile={onOpenMessageFile}
            onOpenUrl={onOpenUrl}
            onQuickFollowUp={onQuickFollowUp}
            segments={segments}
          />
        </MessageQuoteProvider>
      </div>
    );
  };
  // What a Document-backed file shows: its current Document metadata when
  // known, otherwise the name it was attached under.
  const documentFile = (documentId: string, attachedName: string) => {
    const metadata = documentMetadata[documentId];
    const attachment = attachmentByDocument.get(documentId);
    return {
      ...(metadata
        ? documentCardPresentation(metadata, t)
        : { filename: attachedName }),
      disabled: attachment ? !attachment.available : false,
      documentId,
      // A live Document saves as its exported file; a stored file keeps the
      // name it was uploaded under.
      downloadFilename: !metadata
        ? attachedName
        : metadata.format === "blocknote"
          ? documentFileName(metadata)
          : (metadata.version?.filename ?? attachedName),
      previewEnabled: messageFilePreview === "enabled",
      sizeBytes: attachment?.sizeBytes ?? metadata?.version?.size_bytes,
    };
  };
  const renderBlock = (
    block: Exclude<(typeof bodyBlocks)[number], MessageTextBlock>,
  ) => {
    if (block.kind === "artifact_tree") {
      return (
        <FolderFanCard
          key={block.segment.publication_group_id}
          onOpenArtifact={onOpenArtifact}
          roomId={message.room_id}
          segment={block.segment}
        />
      );
    }
    if (block.kind === "html_fragment") {
      const html =
        typeof block.segment.html === "string" ? block.segment.html : "";
      const title =
        typeof block.segment.content === "string" ? block.segment.content : "";
      return (
        <MessageHtmlFragment
          html={html}
          key={`html-fragment:${title}:${html.length}:${sliceUnicodeCodePoints(html, 32)}`}
          pinContext={{
            tenantId,
            sourceRoomId: message.room_id,
            sourceMessageId: message.id,
          }}
          title={title}
        />
      );
    }
    if (block.kind === "meeting_notes") {
      return (
        <MessageMeetingNotes
          key={`meeting-notes:${block.segment.capture_id}`}
          segment={block.segment}
          tenantId={tenantId}
        />
      );
    }
    if (block.kind === "document_card") {
      const metadata = documentMetadata[block.segment.document_id];
      const documentName =
        typeof block.segment.content === "string" ? block.segment.content : "";
      // An attached file already knows its type and version, so it shows as
      // what it is before the Document metadata arrives.
      const attachment = attachmentByDocument.get(block.segment.document_id);
      // Until its metadata arrives the card cannot tell a Markdown file from
      // an Online Document, so it shows no guessed type to change later.
      const file =
        !metadata && loadingDocumentIds.has(block.segment.document_id) ? (
          <MessageFileItemSkeleton
            key={block.segment.document_id}
            name={documentName}
          />
        ) : (
          <MessageFileAttachment
            {...documentFile(block.segment.document_id, documentName)}
            // A live Document opens in its editor rather than previewing.
            actionLabel={metadata?.format === "blocknote" ? "Open" : undefined}
            isOnlineDocument={metadata?.format === "blocknote"}
            key={block.segment.document_id}
            mediaType={metadata?.version?.media_type ?? attachment?.mediaType}
            onOpen={() => onOpenMessageFile(block.segment)}
            sourceFilename={
              metadata?.version?.filename ??
              attachment?.filename ??
              (metadata?.representation_format
                ? `document.${metadata.representation_format}`
                : undefined)
            }
            versionId={
              metadata?.current_version?.id ??
              attachment?.document.current_version?.id
            }
          />
        );
      // A gmail canvas shows as the email itself; other canvases as files.
      return block.segment.presentation === "canvas" ? (
        <Suspense fallback={file} key={block.segment.document_id}>
          <MessageMailCanvas
            documentId={block.segment.document_id}
            fallback={file}
            onOpen={() => onOpenMessageFile(block.segment)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : (
        file
      );
    }
    const attachedName =
      typeof block.segment.filename === "string"
        ? block.segment.filename
        : typeof block.segment.content === "string"
          ? block.segment.content
          : "";
    return (
      <MessageFileAttachment
        {...documentFile(block.segment.document_id, attachedName)}
        key={block.segment.document_version_id}
        mediaType={
          block.segment.media_type ??
          attachmentByDocument.get(block.segment.document_id)?.mediaType
        }
        onOpen={() => onOpenMessageFile(block.segment)}
        sourceFilename={attachedName}
        versionId={block.segment.document_version_id}
      />
    );
  };
  const renderAttachment = (attachment: TeamHubPresentedAttachment) => (
    <MessageFileAttachment
      {...documentFile(attachment.document.id, attachment.filename)}
      key={attachment.id}
      mediaType={attachment.mediaType}
      onOpen={() => onOpenArtifact(attachment.document)}
      sourceFilename={attachment.filename}
      versionId={
        documentMetadata[attachment.document.id]?.current_version?.id ??
        attachment.document.current_version?.id
      }
    />
  );
  const renderOutsideRun = (
    run: Exclude<(typeof bodyRuns)[number], { kind: "bubble" }>,
  ) =>
    run.kind === "block"
      ? renderBlock(run.block)
      : renderAttachment(run.attachment);
  const isFileRun = (run: (typeof bodyRuns)[number]) =>
    run.kind === "attachment" ||
    (run.kind === "block" &&
      (run.block.kind === "file" || run.block.kind === "document_card"));
  // A delivery card lists every file and folder; a Profile delivery keeps
  // its folders and fragments with its text, so it lists only files.
  const cardFileRuns = bodyRuns.filter(
    (run): run is Exclude<(typeof bodyRuns)[number], { kind: "bubble" }> =>
      run.kind !== "bubble" && (!profileDelivery || isFileRun(run)),
  );
  // Ordinary deliveries render non-text runs in their file area. A
  // Profile keeps folders and fragments in its original body order.
  const deliveryText =
    message.card_title && !profileDelivery
      ? bodyBlocks.filter(
          (block): block is MessageTextBlock =>
            block.kind === "text" &&
            Boolean(
              block.segments ||
              block.body.trim() !== message.card_title?.trim(),
            ),
        )
      : [];
  const profileBlocks = bodyBlocks.filter(
    (block) => block.kind !== "document_card" && block.kind !== "file",
  );
  const renderProfileBlock = (
    block: (typeof bodyBlocks)[number],
    index: number,
  ) => (block.kind === "text" ? renderText(block, index) : renderBlock(block));

  const virtualizeOffscreen =
    offscreenVirtualize && !entering && !focused && !contextMenu;

  return (
    <article
      ref={rowRef}
      className={`room-message-card message-row group ${card ? "has-typed-card" : ""} ${wideCard ? "has-wide-card" : ""} ${focused ? "message-row-focused" : ""}`}
      data-entering={
        (entering && !isOwn) || ownEntranceElapsed !== undefined || undefined
      }
      style={{
        animationDelay:
          ownEntranceElapsed === undefined
            ? undefined
            : `-${ownEntranceElapsed}ms`,
        contentVisibility: virtualizeOffscreen ? "auto" : undefined,
        containIntrinsicSize: virtualizeOffscreen ? "auto 140px" : undefined,
      }}
      data-author-kind={message.author.kind}
      data-current-actor={isOwn}
      data-group-start={showAuthor}
      data-has-reply={onReply ? "true" : undefined}
      {...focusPulseAttributes(focused, focusNonce)}
      data-message-author={authorName}
      data-message-id={message.id}
      data-message-kind={message.message_kind}
      data-reading-mode={readingMode}
      data-selected-context={selectedAsContext}
    >
      <div className="room-message-avatar">
        {showAuthor ? (
          <MessageAuthorAvatar
            cheer={cheer}
            message={message}
            name={authorName}
            onOpenProfile={onOpenProfile}
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {message.target_computer_id ? (
          <ComputerLabel id={message.target_computer_id} />
        ) : null}
        {!isOwn && showAuthor ? (
          <MessageAuthorHeader
            author={message.author}
            authorComputerIdentity={authorComputerIdentity}
            authorName={authorName}
            canMentionAuthor={canMentionAuthor}
            isAgent={isAgent}
            isAuthorMember={isAuthorMember}
            onMentionAuthor={onMentionAuthor}
          />
        ) : null}
        {isAgent && message.routine_name ? (
          <div
            aria-label={t(chatMessages.scheduledTask, {
              name: message.routine_name,
            })}
            className="mt-2 flex min-w-0 items-center gap-1 text-xs font-normal leading-[18px] text-app-muted"
            data-testid="message-routine-label"
          >
            <Icon icon={AlarmClockIcon} className="shrink-0" size={14} />
            <span aria-hidden="true">:</span>
            <span className="truncate">{message.routine_name}</span>
          </div>
        ) : null}
        {safeContextMessages.length ? (
          <ReplyContext
            label={t(chatMessages.replyContext)}
            messages={safeContextMessages.map((contextMessage) => ({
              author: contextMessage.author,
              key: contextMessage.message_id,
              rawMessage:
                typeof contextMessage.raw_message === "string"
                  ? contextMessage.raw_message
                  : "",
            }))}
            own={isOwn}
          />
        ) : null}
        <div className="room-message-body-line flex w-full min-w-0 max-w-full items-end">
          <div
            className={cn(
              "room-message-body-main min-w-0 max-w-full",
              wideCard && "w-full",
            )}
          >
            {message.card_title ? (
              <MessageCard
                files={
                  cardFileRuns.length
                    ? cardFileRuns.map(renderOutsideRun)
                    : undefined
                }
                profile={
                  profileDelivery && {
                    ...profileDelivery,
                    subtitle: profileParts?.[1],
                  }
                }
                profileChildren={
                  profileParts
                    ? profileBlocks.map((block, index) =>
                        index === 0 && block.kind === "text"
                          ? renderText(
                              { ...block, body: profileParts[2]! },
                              index,
                            )
                          : renderProfileBlock(block, index),
                      )
                    : undefined
                }
                title={message.card_title}
                wide={hasRichContent}
              >
                {profileDelivery
                  ? profileBlocks.map(renderProfileBlock)
                  : deliveryText.length
                    ? deliveryText.map(renderText)
                    : null}
              </MessageCard>
            ) : (
              bodyRuns.map((run, index) => {
                const spaced = !card && index > 0 && "mt-1.5";
                if (run.kind !== "bubble") {
                  return (
                    <div
                      className={cn(
                        "flex min-w-0",
                        spaced,
                        // Own files line up with the bubble and avatar.
                        isOwn && "justify-end",
                      )}
                      key={`run:${index}`}
                    >
                      {renderOutsideRun(run)}
                    </div>
                  );
                }
                if (!bubbled) {
                  return (
                    <div
                      className={cn("min-w-0", spaced)}
                      key={`run:${index}`}
                      onContextMenu={handleMessageContextMenu}
                    >
                      {run.blocks.map(renderText)}
                    </div>
                  );
                }
                const first = index === firstBubbleIndex;
                const mentionKey =
                  presentationMentions.length > 0
                    ? presentationMentions
                        .map(
                          (mention) =>
                            `${mention.id}:${mention.kind}:${mention.display_name}`,
                        )
                        .join("\u0001")
                    : "";
                const bubbleContentKey = `${run.blocks
                  .map((block) => block.body)
                  .join("\n")}\u0000${
                  documentSegments.length > 0
                    ? documentSegments
                        .map(
                          (segment) =>
                            documentTitles[segment.document_id] ?? "",
                        )
                        .join("\u0001")
                    : ""
                }\u0000${mentionKey}`;
                const foldableUserPrompt =
                  isOwn &&
                  message.author.kind === "human" &&
                  Boolean(targetBot);
                const promptPlainText = foldableUserPrompt
                  ? run.blocks.map((block) => block.body).join("\n")
                  : "";
                return (
                  <Fragment key={`run:${index}`}>
                    <MessageBubble
                      borderless={isBorderlessDirectAi}
                      className={cn("room-message-bubble min-w-0", spaced)}
                      contentKey={bubbleContentKey}
                      data-borderless={
                        isBorderlessDirectAi ? "true" : undefined
                      }
                      data-bot-bubble={botBubble ? "true" : undefined}
                      data-bubble-tone={botBubble?.tone}
                      data-has-reactions={
                        first && reactionsUnderBubble ? "true" : undefined
                      }
                      onContextMenu={handleMessageContextMenu}
                      style={botBubble?.style}
                    >
                      {foldableUserPrompt ? (
                        <CollapsibleUserPrompt plainText={promptPlainText}>
                          {run.blocks.map(renderText)}
                        </CollapsibleUserPrompt>
                      ) : (
                        run.blocks.map(renderText)
                      )}
                      {index === firstBubbleIndex ? messageSideMeta : null}
                    </MessageBubble>
                    {first ? reactionBar : null}
                  </Fragment>
                );
              })
            )}

            {/* Retire pending controls immediately, even while the receipt animates. */}
            {cardProps && !settled ? (
              <RoomMessageCard {...cardProps} showSettled={canRequestAgain} />
            ) : null}
            {cardProps && settled ? (
              <div
                className={
                  initiallySettled
                    ? undefined
                    : "card-step-in motion-reduce:animate-none"
                }
              >
                <SettledCardReceipt {...cardProps} />
              </div>
            ) : null}
          </div>
          {bubbled ? null : messageSideMeta}
        </div>
        {isAgent && !card ? (
          <MessageReferenceCitationsSlot
            message={message}
            onOpenMessageFile={onOpenMessageFile}
            onOpenUrl={onOpenUrl}
          />
        ) : null}
        {isOwn && message.author.kind === "human" ? (
          <OwnMessageReceipts
            message={message}
            allowReplay={
              Boolean(onOpenThread) && tenantId === message.tenant_id
            }
          />
        ) : null}
        {isAgent && message.message_kind === "conversation" ? (
          <>
            <AgentMessageReceiptsSlot
              hasCard={Boolean(card)}
              messageId={message.id}
              tenantId={tenantId}
            />
            <MessageTruncationContinueSlot message={message} />
            <MessageReplyTelemetrySlot message={message} />
            {readAloudEligible ? (
              <MessageReadAloudSlot messageId={message.id} />
            ) : null}
          </>
        ) : null}
        {onOpenThread && message.thread && message.thread.reply_count > 0 ? (
          <ThreadReplyPreview
            message={message}
            onOpen={() => onOpenThread(message)}
          />
        ) : null}
        {message.message_kind === "conversation" &&
        message.author.kind === "human" &&
        message.delivery_mode === "steer" ? (
          <div
            className={cn(
              "mt-0.5 flex items-center text-[10px] font-medium leading-3.5 text-app-subtle",
              isOwn && "justify-end",
            )}
          >
            <span
              className="inline-flex items-center rounded-full border border-border bg-app-surface-soft px-1.5 py-px"
              data-testid="message-steered-badge"
            >
              {t(chatMessages.steeredMessageBadge)}
            </span>
          </div>
        ) : null}

        {reactionsOnBubble ? null : reactionBar}
        {pinError ? (
          <p className="mt-1 text-xs text-app-danger" role="alert">
            {pinError}
          </p>
        ) : null}
      </div>
    </article>
  );
}

function ConversationMessageActions({
  authorName,
  contextMenu,
  currentActorId,
  hasCardPayload,
  localModelMetricsTarget,
  isPinned,
  message,
  onCloseContextMenu,
  onOpenThread,
  onCreateIssueMessage,
  onForkToSideChat,
  onForwardMessage,
  onSaveToHelper,
  onReply,
  onReplyWithQuote,
  onToggleReaction,
  onTogglePin,
  readAloudText,
  restoreFocusTo,
  tenantId,
}: Pick<
  MessageRowProps,
  | "message"
  | "currentActorId"
  | "localModelMetricsTarget"
  | "onOpenThread"
  | "onCreateIssueMessage"
  | "onForkToSideChat"
  | "onForwardMessage"
  | "onSaveToHelper"
  | "onReply"
  | "onReplyWithQuote"
  | "tenantId"
> & {
  /** The name the row shows for the author, quoted with the Message text. */
  authorName: string;
  contextMenu: {
    readonly selectedText: string;
    readonly x: number;
    readonly y: number;
  } | null;
  hasCardPayload: boolean;
  isPinned: boolean;
  onCloseContextMenu: () => void;
  onToggleReaction?: (reactionId: TeamHubMessageReactionId) => void;
  onTogglePin?: () => void;
  readAloudText: string;
  restoreFocusTo?: HTMLElement | null;
}) {
  const { language, t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{
    source: "link" | "message" | "quote" | "selection" | "text";
    status: "copied" | "failed";
  } | null>(null);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const [metricsAnchorEl, setMetricsAnchorEl] = useState<HTMLElement | null>(
    null,
  );
  const metricsAnchorRef = useRef<HTMLSpanElement>(null);
  const closeMetricsPopover = useCallback(() => setMetricsAnchorEl(null), []);
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const [pocketSave, setPocketSave] = useState<
    "idle" | "saving" | "saved" | "failed"
  >("idle");
  // Set before the request, so a second click in the same tick joins it.
  const pocketSaving = useRef(false);
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pocketSave !== "saved" && pocketSave !== "failed") return;
    const timer = window.setTimeout(
      () => setPocketSave("idle"),
      pocketSave === "saved" ? 2000 : 4000,
    );
    return () => window.clearTimeout(timer);
  }, [pocketSave]);

  useEffect(() => {
    if (!copyFeedback) return;
    const timer = window.setTimeout(
      () => setCopyFeedback(null),
      copyFeedback.status === "copied" ? 1200 : 3000,
    );
    return () => window.clearTimeout(timer);
  }, [copyFeedback]);

  function saveToPocketNote() {
    if (!runtime || !queryClient || pocketSaving.current) return;
    pocketSaving.current = true;
    setPocketSave("saving");
    void import("../pocket-notes/save-message-to-pocket-note")
      .then(({ saveMessageToPocketNote }) =>
        saveMessageToPocketNote({
          authorName,
          client: runtime.client,
          createdAt: message.created_at,
          message,
          queryClient,
          tenantId,
        }),
      )
      .then(
        () => setPocketSave("saved"),
        () => setPocketSave("failed"),
      )
      .finally(() => {
        pocketSaving.current = false;
      });
  }

  function copyToClipboard(
    source: "link" | "message" | "quote" | "selection" | "text",
    text: string,
  ) {
    void import("@/lib/clipboard")
      .then(({ writeClipboardText }) => writeClipboardText(text))
      .then(() => {
        setCopyFeedback({ source, status: "copied" });
        if (source === "link") {
          showToast({
            message: translate(chatMessages.linkCopied),
            tone: "success",
          });
        }
      })
      .catch(() => {
        setCopyFeedback({ source, status: "failed" });
        if (source === "link") {
          showToast({
            message: translate(chatMessages.copyFailed),
            tone: "danger",
          });
        }
      });
  }

  const rawMessage =
    typeof message.raw_message === "string" ? message.raw_message : "";
  const readAloudEligible = readAloudText.length > 0;
  const isReadingAloud = useIsMessageReadingAloud(message.id);
  const handleToggleReadAloud = () => {
    if (!readAloudEligible || !queryClient) return;
    toggleMessageReadAloudLazy({
      client: runtime?.client,
      fallbackLanguage: language === "zh-CN" ? "zh" : "en",
      messageId: message.id,
      queryClient,
      rawText: readAloudText,
      roomId: message.room_id,
      tenantId,
    });
  };
  const devMode = useOptionalDeveloperMode();
  const canFork = !hasCardPayload && message.message_kind === "conversation";
  const tearOffEnabled = useCanTearOffMessage(tenantId, message.room_id);
  const tearOff = () =>
    openTearOff({
      tenantId,
      roomId: message.room_id,
      messageId: message.id,
      text: messagePlainText(rawMessage),
    });

  const menuIcon = (icon: Parameters<typeof Icon>[0]["icon"]) => (
    <Icon icon={icon} size={14} />
  );

  // Dynamic selection section (injected at the top only when right-clicking a text selection).
  const selectedText = contextMenu?.selectedText ?? "";
  const selectionItems: ActionMenuItem[] = selectedText
    ? [
        {
          icon: menuIcon(Copy01Icon),
          id: "msg-copy-selection",
          label: t(chatMessages.copySelectedText),
          onSelect: () => copyToClipboard("selection", selectedText),
        },
        ...(onReplyWithQuote
          ? [
              {
                icon: menuIcon(TextQuoteIcon),
                id: "msg-quote-selection",
                label: t(chatMessages.quoteSelectedText),
                onSelect: () =>
                  onReplyWithQuote(
                    quoteReplyFromMessage({
                      authorName,
                      createdAt: message.created_at,
                      message: selectedText,
                    }),
                  ),
              },
            ]
          : []),
      ]
    : [];

  // Section 1: Continue conversation (Read aloud, Quote reply, Reply to thread, Side Chat, Pin).
  const continueItems: ActionMenuItem[] = [];
  if (readAloudEligible) {
    continueItems.push({
      icon: menuIcon(isReadingAloud ? StopCircleIcon : VolumeHighIcon),
      id: "msg-read-aloud",
      label: t(
        isReadingAloud
          ? readAloudMessages.stopReadingAction
          : readAloudMessages.readAloudAction,
      ),
      onSelect: handleToggleReadAloud,
      testId: "message-read-aloud-menu-item",
    });
  }
  if (onReplyWithQuote) {
    continueItems.push({
      icon: menuIcon(TextQuoteIcon),
      id: "msg-reply-quote",
      label: t(chatMessages.replyWithQuote),
      onSelect: () =>
        onReplyWithQuote(
          quoteReplyFromMessage({
            authorName,
            createdAt: message.created_at,
            message: rawMessage,
          }),
        ),
    });
  }
  if (onOpenThread && !hasCardPayload) {
    continueItems.push({
      icon: menuIcon(Message01Icon),
      id: "msg-reply-thread",
      label: t(chatMessages.replyToThread),
      onSelect: () => {
        // The sidebar must restore focus to the persistent trigger, not the removed menu item.
        actionsRef.current
          ?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
          ?.focus({ preventScroll: true });
        onOpenThread(message, { focusComposer: true });
      },
    });
  }
  if (onForkToSideChat && canFork) {
    continueItems.push({
      icon: menuIcon(GitForkIcon),
      id: "msg-fork-side-chat",
      label: t(forkToSideChatMessage),
      onSelect: () => onForkToSideChat(message),
    });
  }
  if (onTogglePin) {
    continueItems.push({
      icon: menuIcon(isPinned ? PinOffIcon : PinIcon),
      id: "msg-toggle-pin",
      label: t(isPinned ? chatMessages.unpinMessage : chatMessages.pinMessage),
      onSelect: onTogglePin,
    });
  }
  if (devMode?.state.enabled && message.author.kind === "agent") {
    continueItems.push({
      icon: menuIcon(Bug01Icon),
      id: "msg-inspect-trace",
      label: t(inspectTraceMessage),
      onSelect: () =>
        devMode.openTraceTarget({
          id: message.id,
          roomId: message.room_id,
          messageId: message.id,
          agentName: authorName,
          title: sliceUnicodeCodePoints(rawMessage, 72) || authorName,
          createdAt: message.created_at,
        }),
    });
  }

  // Section 2: Copy & save (Copy more formats submenu + Save & route submenu).
  const copyMoreChildren: ActionMenuItem[] = [
    {
      icon: menuIcon(Link01Icon),
      id: "msg-copy-link",
      label: t(chatMessages.copyLink),
      // Absolute, so the link opens from a document or another app.
      onSelect: () =>
        copyToClipboard(
          "link",
          roomMessageUrl(window.location.origin, tenantId, message),
        ),
    },
    {
      icon: menuIcon(TextQuoteIcon),
      id: "msg-copy-quote",
      label: t(chatMessages.copyAsQuote),
      onSelect: () =>
        copyToClipboard(
          "quote",
          messageQuoteText({
            authorName,
            createdAt: message.created_at,
            message: rawMessage,
          }),
        ),
    },
    {
      icon: menuIcon(Copy01Icon),
      id: "msg-copy-text",
      label: t(chatMessages.copyText),
      onSelect: () => copyToClipboard("text", messagePlainText(rawMessage)),
    },
  ];

  const saveAndRouteChildren: ActionMenuItem[] = [];
  if (runtime) {
    saveAndRouteChildren.push({
      disabled: pocketSave === "saving",
      icon: menuIcon(NoteEditIcon),
      id: "msg-save-pocket-note",
      label: t(chatMessages.saveToPocketNote),
      onSelect: saveToPocketNote,
    });
  }
  if (onSaveToHelper && !hasCardPayload && rawMessage.trim()) {
    saveAndRouteChildren.push(
      saveToHelperMenuItem(t, () => onSaveToHelper(message)),
    );
  }
  if (onCreateIssueMessage) {
    saveAndRouteChildren.push({
      icon: menuIcon(CheckListIcon),
      id: "msg-create-issue",
      label: t(chatMessages.createIssue),
      onSelect: () => onCreateIssueMessage(message),
    });
  }
  if (onForwardMessage) {
    saveAndRouteChildren.push({
      icon: menuIcon(SentIcon),
      id: "msg-forward",
      label: t(chatMessages.forwardMessage),
      onSelect: () => onForwardMessage(message),
    });
  }
  if (tearOffEnabled && !hasCardPayload && rawMessage) {
    saveAndRouteChildren.push({
      icon: menuIcon(DragDropVerticalIcon),
      id: "msg-tear-off",
      label: t(tearOffMessages.action),
      onSelect: tearOff,
    });
  }

  const copySaveItems: ActionMenuItem[] = [
    {
      children: copyMoreChildren,
      icon: menuIcon(Copy01Icon),
      id: "msg-copy-more",
      label: t(chatMessages.copyMoreFormats),
    },
    ...(saveAndRouteChildren.length > 1
      ? [
          {
            children: saveAndRouteChildren,
            icon: menuIcon(SparklesIcon),
            id: "msg-save-and-route",
            label: t(chatMessages.saveAndRoute),
          },
        ]
      : saveAndRouteChildren),
  ];

  const menuSections: MenuSection[] = [
    ...(selectionItems.length > 0
      ? [
          {
            items: selectionItems,
            label: t(chatMessages.messageMenuSelectionSection),
          },
        ]
      : []),
    ...(continueItems.length > 0
      ? [
          {
            items: continueItems,
            label: t(chatMessages.messageMenuContinueSection),
          },
        ]
      : []),
    {
      items: copySaveItems,
      label: t(chatMessages.messageMenuCopySaveSection),
    },
  ];

  const isMenuOpen = menuOpen || contextMenu !== null;
  const anchorPoint = contextMenu
    ? { x: contextMenu.x, y: contextMenu.y }
    : null;

  const messageCopyStatus =
    copyFeedback?.source === "message" ? copyFeedback.status : "idle";

  return (
    <div
      ref={actionsRef}
      className="message-row-actions message-row-actions-beside z-10 flex shrink-0 items-center gap-0.5"
      data-pocket-note-status={
        pocketSave === "saved" || pocketSave === "failed"
          ? pocketSave
          : undefined
      }
      data-metrics-popover-open={metricsAnchorEl !== null || undefined}
      data-text-copy-status={copyFeedback?.status}
      data-reaction-picker-open={reactionPickerOpen || undefined}
    >
      {tearOffEnabled && !hasCardPayload && rawMessage ? (
        <TearOffHandle
          label={t(tearOffMessages.drag)}
          releaseLabel={t(tearOffMessages.release)}
          onOpen={tearOff}
        />
      ) : null}
      {onToggleReaction ? (
        <MessageActionButton
          aria-label={t(chatMessages.addReaction)}
          aria-pressed={reactionPickerOpen}
          onClick={() => setReactionPickerOpen((open) => !open)}
          tooltip={t(chatMessages.addReaction)}
        >
          <Icon icon={SmilePlusIcon} size={16} />
        </MessageActionButton>
      ) : null}
      {onToggleReaction && reactionPickerOpen && actionsRef.current ? (
        <Suspense fallback={null}>
          <LazyMessageReactionPicker
            anchor={actionsRef.current}
            isSelected={(reactionId) =>
              hasOwnReaction(message, reactionId, currentActorId)
            }
            onClose={() => setReactionPickerOpen(false)}
            reacted={
              new Set(
                (Array.isArray(message.reactions) ? message.reactions : [])
                  .filter(Boolean)
                  .map((reaction) => reaction.reaction_id),
              )
            }
            onSelect={onToggleReaction}
          />
        </Suspense>
      ) : null}
      {onReply ? (
        <MessageActionButton
          aria-label={t(chatMessages.replyToMessage)}
          onClick={() => onReply(message)}
          tooltip={t(chatMessages.replyToMessage)}
        >
          <Icon icon={Undo03Icon} size={16} />
        </MessageActionButton>
      ) : null}
      <MessageActionButton
        aria-label={t(chatMessages.copyMessage)}
        onClick={() => copyToClipboard("message", rawMessage)}
        tooltip={
          messageCopyStatus === "copied"
            ? t(commonMessages.copied)
            : messageCopyStatus === "failed"
              ? t(chatMessages.copyFailed)
              : t(chatMessages.copyMessage)
        }
      >
        {messageCopyStatus === "copied" ? (
          <Icon icon={Tick02Icon} size={16} />
        ) : messageCopyStatus === "failed" ? (
          <Icon icon={Cancel01Icon} size={16} />
        ) : (
          <Icon icon={Copy01Icon} size={16} />
        )}
      </MessageActionButton>
      {localModelMetricsTarget ? (
        <span className="inline-flex items-center" ref={metricsAnchorRef}>
          <MessageActionButton
            aria-label={t(chatMessages.requestMetrics)}
            onClick={() => {
              const targetEl = metricsAnchorRef.current;
              setMetricsAnchorEl((current) => (current ? null : targetEl));
            }}
            tooltip={t(chatMessages.requestMetrics)}
          >
            <svg
              aria-hidden="true"
              fill="none"
              height="16"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.75"
              viewBox="0 0 24 24"
              width="16"
            >
              <path d="M12 14l4-4" />
              <path d="M3.34 19a10 10 0 1 1 17.32 0" />
              <path d="M12 6v1" />
              <path d="M6.34 9.34l.71.71" />
            </svg>
          </MessageActionButton>
          {metricsAnchorEl ? (
            <Suspense fallback={null}>
              <LocalModelRequestMetricsPopover
                anchor={metricsAnchorEl}
                messageCreatedAt={message.created_at}
                onClose={closeMetricsPopover}
                roomId={message.room_id}
                target={localModelMetricsTarget}
                tenantId={tenantId}
              />
            </Suspense>
          ) : null}
        </span>
      ) : null}
      {menuSections.length ? (
        <ActionMenu
          anchorPoint={anchorPoint}
          buttonClassName="message-inline-action-button flex size-8 items-center justify-center rounded-lg p-0.5 text-muted-foreground hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-app-focus"
          iconClassName="flex size-4 shrink-0 items-center justify-center"
          itemClassName="flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left font-(family-name:--app-room-font) text-sm text-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
          label={t(chatMessages.moreMessageActions)}
          menuClassName="app-popover-card fixed z-[100] w-56 p-1 font-(family-name:--app-room-font) text-sm"
          onOpenChange={(nextOpen) => {
            setMenuOpen(nextOpen);
            if (!nextOpen && contextMenu) {
              onCloseContextMenu();
            }
          }}
          open={isMenuOpen}
          restoreFocusTo={contextMenu ? restoreFocusTo : undefined}
          sections={menuSections}
          trigger={<Icon icon={MoreHorizontalIcon} size={16} />}
        />
      ) : null}
      {copyFeedback ? (
        <span
          className={cn(
            "ml-0.5 shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs leading-[18px]",
            copyFeedback.status === "copied"
              ? "bg-primary text-primary-foreground"
              : "border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-destructive",
          )}
          role="status"
        >
          {copyFeedback.status === "copied"
            ? t(commonMessages.copied)
            : t(chatMessages.copyFailed)}
        </span>
      ) : null}
      {pocketSave === "saved" || pocketSave === "failed" ? (
        <span
          className={cn(
            "ml-1 whitespace-nowrap rounded-md px-2 py-1 text-xs leading-[18px]",
            pocketSave === "saved"
              ? "bg-primary text-primary-foreground"
              : "border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-destructive",
          )}
          role="status"
        >
          {pocketSave === "saved"
            ? t(chatMessages.savedToPocketNote)
            : t(chatMessages.saveToPocketNoteFailed)}
        </span>
      ) : null}
    </div>
  );
}

export function PendingMessageRow({
  actorId,
  actorName,
  directAgentPeer,
  hasReply = false,
  startsGroup,
  message,
  onCancel,
  onOpenProfile,
  onOpenUrl,
  onRestoreToDraft,
  onRetry,
}: {
  actorId?: string;
  actorName: string;
  directAgentPeer?: TeamHubActorRef;
  /** Reserves the same action-button lane width as committed MessageRow. */
  hasReply?: boolean;
  startsGroup: boolean;
  message: PendingRoomMessage;
  onCancel: (clientId: string) => Promise<void> | void;
  onOpenProfile: (actorId: string) => void;
  onOpenUrl?: (url: string) => void;
  onRestoreToDraft?: (clientId: string) => Promise<void> | void;
  onRetry: (clientId: string) => void;
}) {
  const t = useT();
  const body = typeof message.body === "string" ? message.body : "";
  const contextMessages = compactItems(
    message.contextMessages,
    EMPTY_CONTEXT_MESSAGES,
  );
  const attachments = compactItems(message.attachments, []);
  const mentions = compactItems(message.mentions, EMPTY_MESSAGE_MENTIONS);
  const canRestore =
    canRestoreFailedDraft(message) &&
    !attachments.length &&
    contextMessages.length <= 1;
  const uncertain = t(composerMessages.deliveryUnconfirmed);
  const actionHint =
    message.failure?.reason === "attachment_unavailable" &&
    attachments.length === 1 &&
    attachments[0]
      ? t(composerMessages.retryUpload, { name: attachments[0].filename })
      : message.failure?.reason === "outbox_cancel_failed" ||
          message.failure?.reason === "attachment_unavailable" ||
          message.failure?.reason === "local_save_failed" ||
          message.failure?.reason === "local_storage_full" ||
          message.failure?.reason === "draft_restore_failed"
        ? message.error
        : undefined;
  const botBubble = useOwnBotBubblePresentation(
    resolveTargetBotForMessage({
      directAgentPeer,
      mentions,
    }),
  );
  // A send that commits quickly never shows a status line, so the committed
  // row replaces it at the same height.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (message.status !== "sending") return;
    const timer = setTimeout(() => setSlow(true), SENDING_NOTICE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [message.status]);
  if (message.failure?.reason === "outbox_cleanup_failed") {
    return (
      <ChatTimelineNotice
        action={
          <ChatNoticeRetryButton onClick={() => onRetry(message.clientId)} />
        }
        role="alert"
        title={message.error}
        tone="warning"
      >
        {t(composerMessages.outboxCleanupFailed)}
      </ChatTimelineNotice>
    );
  }
  return (
    <article
      className="room-message-card"
      data-author-kind="human"
      data-current-actor="true"
      data-entering={
        message.voiceLiveTurn || isVoiceTurnIdempotencyKey(message.clientId)
          ? undefined
          : "true"
      }
      data-group-start={startsGroup}
      data-has-reply={hasReply ? "true" : undefined}
      data-reading-mode="group-bubble"
    >
      <div className="room-message-avatar">
        {startsGroup ? (
          <ActorAvatar
            actorId={actorId}
            kind="human"
            name={actorName}
            size="sm"
          />
        ) : null}
      </div>
      <div className="room-message-content min-w-0 flex-1">
        {message.targetComputerId ? (
          <ComputerLabel id={message.targetComputerId} />
        ) : null}
        {contextMessages.length ? (
          <ReplyContext
            label={t(chatMessages.pendingReplyContext)}
            messages={contextMessages.map((contextMessage) => ({
              author: contextMessage.author,
              key: contextMessage.id,
              rawMessage: contextMessage.raw_message,
            }))}
            own
          />
        ) : null}
        {body ? (
          <div className="room-message-body-line flex min-w-0 items-end">
            <div className="room-message-body-main min-w-0">
              <MessageBubble
                className="room-message-bubble ml-auto w-fit min-w-0 text-app-ink"
                contentKey={body}
                data-bot-bubble={botBubble ? "true" : undefined}
                data-bubble-tone={botBubble?.tone}
                style={botBubble?.style}
              >
                <div className="message-row-body text-app-ink">
                  <MessageMarkdown
                    authorKind="human"
                    body={body}
                    mentionEveryone={
                      !directAgentPeer && hasEveryoneMentionToken(body)
                    }
                    mentions={mentions}
                    mentionTokens={message.mentionTokens}
                    onOpenActor={onOpenProfile}
                    onOpenUrl={onOpenUrl}
                  />
                </div>
              </MessageBubble>
            </div>
          </div>
        ) : null}
        {attachments.map((attachment, index) => (
          // Spaced like the committed row, whose first block has no margin.
          <div
            className={cn(
              "flex min-w-0 justify-end",
              (index > 0 || message.body) && "mt-1.5",
            )}
            key={attachment.clientId}
          >
            {isPendingPreviewableImage(attachment.file) ? (
              <PendingImage file={attachment.file} />
            ) : (
              <MessageFileItem
                detail={fileItemDetail(
                  artifactFileTypeLabel(attachment.filename, undefined, t),
                  attachment.sizeBytes,
                )}
                name={attachment.filename}
                sourceFilename={attachment.filename}
                visual={<FileTypeIcon filename={attachment.filename} />}
              />
            )}
          </div>
        ))}
        {message.status === "sending" && slow ? (
          <div className="mt-1 flex items-center justify-end gap-1.5 leading-[18px]">
            <span className="text-xs text-app-muted">
              {t(chatMessages.sending)}
            </span>
          </div>
        ) : null}
        {message.status === "failed" || message.status === "unknown" ? (
          <div
            className="mt-1 flex items-center justify-end gap-1 text-xs"
            role="alert"
            title={
              message.failure?.reason === "delivery_interrupted"
                ? uncertain
                : message.error
            }
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                message.status === "unknown"
                  ? "bg-app-warning"
                  : "bg-app-danger",
              )}
            />
            <span className="min-w-0 text-right text-app-muted">
              <span className="block">
                {message.status === "unknown"
                  ? uncertain
                  : t(chatMessages.notSent)}
              </span>
              {actionHint ? (
                <span className="block break-words">{actionHint}</span>
              ) : null}
            </span>
            <ChatNoticeRetryButton onClick={() => onRetry(message.clientId)} />
            {canRestore &&
            onRestoreToDraft &&
            (body.trim().length > 0 || contextMessages.length > 0) ? (
              <Button
                aria-label={t(chatMessages.restoreToDraft)}
                className="size-7 shrink-0 text-app-subtle hover:text-app-ink"
                onClick={() => void onRestoreToDraft(message.clientId)}
                size="compactIcon"
                title={t(chatMessages.restoreToDraft)}
                tone="ghost"
                type="button"
              >
                <Icon icon={NoteEditIcon} size={14} />
              </Button>
            ) : null}
            <Button
              aria-label={t(commonMessages.cancel)}
              className="size-7 shrink-0 text-app-subtle hover:text-app-ink"
              onClick={() => void onCancel(message.clientId)}
              size="compactIcon"
              title={t(commonMessages.cancel)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Undo03Icon} size={14} />
            </Button>
          </div>
        ) : null}
      </div>
    </article>
  );
}

const PENDING_IMAGE_MEDIA_BY_EXT: Readonly<Record<string, string>> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

function isPendingPreviewableImage(file: File): boolean {
  const dot = file.name.lastIndexOf(".");
  if (dot < 0 || file.size > artifactPreviewMaxFileBytes) return false;
  const expected =
    PENDING_IMAGE_MEDIA_BY_EXT[file.name.slice(dot + 1).toLowerCase()];
  if (!expected) return false;
  const media = file.type.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  return (
    media === "" || media === "application/octet-stream" || media === expected
  );
}

/** A sending image shows from the local file at the size it will have once sent. */
function PendingImage({ file }: { file: File }) {
  const image = useDecodedImage(file);
  if (!image) return null;
  return (
    <img
      alt={file.name}
      {...chatImageSize(image)}
      className="block h-auto max-h-[360px] w-fit max-w-[min(28rem,100%)] rounded-xl object-contain"
      decoding="async"
      src={image.url}
    />
  );
}
