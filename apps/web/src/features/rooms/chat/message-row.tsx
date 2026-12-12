/* oxlint-disable react-doctor/no-giant-component -- ConversationMessageRow still owns card, attachment, Thread, and runtime presentation; splitting that ownership is a separate refactor. */
import {
  AlarmClockIcon,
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
  TextQuoteIcon,
  Tick02Icon,
  Undo03Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import {
  openTearOff,
  readBriefingMeasurements,
} from "@/features/pinned-widgets/tear-off";
import { tearOffMessages } from "@/features/pinned-widgets/tear-off.messages";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { FileTypeIcon } from "@/features/library/workspace-file-icon";
import { documentFileName } from "@/features/library/document-display-name";
import { isDocumentCardSegment } from "@/features/teamhub/teamhub-message-content";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocumentPreviewTarget,
  TeamHubMessagePresentation,
  TeamHubPresentedAttachment,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageDocumentSegment,
  TeamHubMessageFileSegment,
  TeamHubMessageReactionId,
  TeamHubMessageSegment,
  TeamHubVoiceLiveTurnMarker,
} from "@/features/teamhub/teamhub-types";

import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import type { RoomCardDecision } from "../cards/room-message-card-contract";
import {
  knownRoomMessageCard,
  RoomMessageCard,
} from "../cards/room-message-card";
import {
  documentCardPresentation,
  type DocumentCardMetadata,
} from "../files/document-card-metadata";
import { cn } from "@/lib/cn";
import { formatDateTime, formatShortTime } from "@/lib/date-format";
import { artifactFileTypeLabel } from "../files/artifact-file-kind";
import { MessageFileAttachment } from "../files/message-file-attachment";
import { usePrefersReducedMotion } from "../use-prefers-reduced-motion";
import { selectArtifactRenderer } from "../files/artifact-renderer-policy";
import { chatImageSize, useDecodedImage } from "../files/local-message-images";
import { FolderFanCard } from "../files/folder-fan-card";
import {
  MessageFileItemSkeleton,
  fileItemDetail,
  MessageFileItem,
} from "../files/message-file-item";
import { ActorAvatar } from "../members/actor-avatar";
import { AgentStatusAvatar } from "../members/agent-status-avatar";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { MessageAuthorHeader } from "./message-author-header";
import { saveMessageToPocketNote } from "../pocket-notes/save-message-to-pocket-note";
import { roomMessageUrl } from "../room-routes";
import { useRoomRenderTiming } from "../room-render-timing";
import {
  messageBodyBlocks,
  messageBodyRuns,
  type MessageTextBlock,
} from "./message-body-blocks";
import { ChatNoticeRetryButton } from "./chat-notice-bar";
import { messageQuoteText } from "./message-quote";
import { messagePlainText } from "./message-plain-text";
import { chatMessages } from "./chat.messages";
import { sideChatMessages } from "../side-chat/side-chat.messages";
import { MessageBubble } from "./message-bubble";
import { MessageCard } from "./message-card";
import { MessageHtmlFragment } from "./message-html-fragment";
import { MessageMeetingNotes } from "./message-meeting-notes";
import {
  useVolatileAirlockMessage,
  useVolatileAirlockRunReceipt,
} from "@/features/local-jury/volatile-airlock-store";
import { MessageMarkdown } from "./message-markdown";

const MessageAirlockDualViewBadge = lazy(async () => ({
  default: (await import("@/features/local-jury/composer-privacy-shield"))
    .MessageAirlockDualViewBadge,
}));

const AgentMessageAirlockReceiptBadge = lazy(async () => ({
  default: (await import("@/features/local-jury/airlock-room-feedback"))
    .AgentMessageAirlockReceiptBadge,
}));

function OwnMessageAirlockSlot({ messageId }: { readonly messageId: string }) {
  const record = useVolatileAirlockMessage(messageId);
  if (!record) return null;
  return (
    <Suspense fallback={null}>
      <MessageAirlockDualViewBadge messageId={messageId} />
    </Suspense>
  );
}

function AgentMessageAirlockReceiptSlot({
  messageId,
}: {
  readonly messageId: string;
}) {
  const receipt = useVolatileAirlockRunReceipt(messageId);
  if (!receipt) return null;
  return (
    <Suspense fallback={null}>
      <AgentMessageAirlockReceiptBadge messageId={messageId} />
    </Suspense>
  );
}
import { MessageReactionBar } from "./message-reactions/message-reaction-bar";
import { MessageReactionPicker } from "./message-reactions/message-reaction-picker";
import {
  ReactionCheerBurst,
  useReactionCheer,
  type ReactionCheer,
} from "./message-reactions/reaction-cheer";
import {
  hasOwnReaction,
  messageSupportsReactions,
} from "./message-reactions/reaction-state";
import { applySearchTermHighlight } from "./search-term-highlight";
import { settledCardNotice } from "../cards/card-notice";
import { CardNoticeRows } from "./card-notice-rows";
import type { PendingMessageFailure } from "./pending-message-failure";
import { ReplyContext } from "./reply-context";
import { quoteReplyFromMessage, type StagedQuoteReply } from "./quote-reply";
import { RoomNoticeRow } from "./room-notice-row";
import { ThreadReplyPreview } from "./thread-reply-preview";
import { OWN_ENTRANCE_MS, ownSendStartedAt } from "./recent-own-sends";
import {
  resolveTargetBotForMessage,
  useOwnBotBubblePresentation,
} from "./bot-bubble-theme";
import { isVoiceTurnIdempotencyKey } from "./voice-mode/voice-turn-key";

const SENDING_NOTICE_DELAY_MS = 1000;
const SETTLED_CARD_TRANSITION_MS = 180;
const EMPTY_ACTOR_KINDS: Readonly<Record<string, "human" | "agent">> = {};
const EMPTY_DOCUMENT_IDS: ReadonlySet<string> = new Set();

const MessageMailCanvas = lazy(async () => ({
  default: (await import("./message-mail-canvas")).MessageMailCanvas,
}));

export interface PendingRoomMessage {
  attachments: Array<{
    clientId: string;
    error?: string;
    file: File;
    filename: string;
    progress: number;
    sizeBytes: number;
    status: "failed" | "ready" | "staging";
  }>;
  body: string;
  contextMessages: TeamHubMessage[];
  clientId: string;
  // Epoch milliseconds of the first send; retries keep it.
  createdAt: number;
  // TeamHub's own words for a refusal, or the sentence an older client stored.
  error?: string;
  // The person stopped this send. Coming back does not try it again.
  heldByPerson?: true;
  // Why this client could not finish the send; worded when it is shown.
  failure?: PendingMessageFailure;
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  status: "failed" | "sending" | "unknown";
  voiceLiveTurn?: TeamHubVoiceLiveTurnMarker;
}

interface MessageRowProps {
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
  onReply?: (message: TeamHubMessage) => void;
  /** Stages the Message as a Markdown quote in the composer. */
  onReplyWithQuote?: (reply: StagedQuoteReply) => void;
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
  workspaceAgentIds: ReadonlySet<string>;
}

export const MessageRow = memo(function MessageRow(props: MessageRowProps) {
  const { message } = props;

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

  // A settled card reads as system lines: the card eases shut, then its line
  // fades in. A card that was settled when it loaded just shows the line.
  const card = knownRoomMessageCard(message.card);
  const notice = card ? settledCardNotice(card, props.currentActorId) : null;
  if (card) {
    return <CardSettlementTransition notice={notice} props={props} />;
  }

  return <ConversationMessageRow {...props} />;
});

type CardTransitionPhase = "card" | "exiting" | "notice-entering" | "notice";

interface CardTransitionState {
  exitingProps: MessageRowProps | null;
  phase: CardTransitionPhase;
}

function CardSettlementTransition({
  notice,
  props,
}: {
  notice: ReturnType<typeof settledCardNotice>;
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
      <CardNotice notice={notice} props={props} />
    </div>
  );
}

/** A settled card's system line. */
function CardNotice({
  notice,
  props,
}: {
  notice: NonNullable<ReturnType<typeof settledCardNotice>>;
  props: MessageRowProps;
}) {
  return <CardNoticeRows notice={notice} tenantId={props.tenantId} />;
}

const EMPTY_MESSAGE_MENTIONS: TeamHubActorRef[] = [];
const EMPTY_ATTACHMENTS: TeamHubPresentedAttachment[] = [];
const EMPTY_SEGMENTS: TeamHubMessageSegment[] = [];

function ConversationMessageRow({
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
  onReply,
  onReplyWithQuote,
  onToggleReaction,
  onTogglePin,
  isPinned = false,
  actorKinds = EMPTY_ACTOR_KINDS,
  presentation,
  tenantId,
  selectedAsContext = false,
  focused = false,
  focusHighlight,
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
    () =>
      Array.isArray(message.segments)
        ? message.segments.every(Boolean)
          ? message.segments
          : message.segments.filter(Boolean)
        : EMPTY_SEGMENTS,
    [message.segments],
  );
  const presentationAttachments = Array.isArray(presentation?.attachments)
    ? presentation.attachments.every((attachment) =>
        Boolean(attachment?.document),
      )
      ? presentation.attachments
      : presentation.attachments.filter((attachment) =>
          Boolean(attachment?.document),
        )
    : EMPTY_ATTACHMENTS;
  const presentationMentions = Array.isArray(presentation?.mentions)
    ? presentation.mentions.every(Boolean)
      ? presentation.mentions
      : presentation.mentions.filter(Boolean)
    : EMPTY_MESSAGE_MENTIONS;
  const safeContextMessages = Array.isArray(message.context_messages)
    ? message.context_messages.every(Boolean)
      ? message.context_messages
      : message.context_messages.filter(Boolean)
    : [];
  const isAgent = message.author.kind === "agent";
  const isOwn = message.author.id === currentActorId;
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
  const [reactionError, setReactionError] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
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
        ? messageBodyBlocks(safeSegments)
        : [{ kind: "text" as const, body: openingGreeting }],
    [openingGreeting, safeSegments],
  );
  const firstProfileBlock = profileDelivery && bodyBlocks[0];
  const profileParts =
    firstProfileBlock &&
    firstProfileBlock.kind === "text" &&
    !firstProfileBlock.segments
      ? /^([^\n]{1,120})\n\s*\n([\s\S]+)$/.exec(firstProfileBlock.body)
      : null;
  useRoomRenderTiming(
    "message",
    isAgent && !card && bodyBlocks.some((block) => block.kind === "text")
      ? { roomId: message.room_id, messageId: message.id, result: "rendered" }
      : null,
    JSON.stringify(
      bodyBlocks.flatMap((block) =>
        block.kind === "text" ? [block.body] : [],
      ),
    ),
  );
  const hasHtmlFragment = bodyBlocks.some(
    (block) => block.kind === "html_fragment" || block.kind === "meeting_notes",
  );
  // Cards and inline HTML take the full lane on narrow screens.
  const wideCard = Boolean(card || message.card_title || hasHtmlFragment);
  const reactionBar = messageSupportsReactions(message) ? (
    <MessageReactionBar
      actorDisplayNames={actorDisplayNames}
      actorKinds={actorKinds}
      currentActorId={currentActorId}
      error={reactionError}
      message={message}
      onToggle={toggleReaction}
    />
  ) : null;
  const reactionsUnderBubble = Boolean(
    reactionBar && Array.isArray(message.reactions) && message.reactions.length,
  );
  const togglePin = onTogglePin
    ? () => {
        setPinError(null);
        void onTogglePin(message, isPinned).catch(() =>
          setPinError(
            isPinned
              ? translate(chatMessages.couldNotUnpinMessage)
              : translate(chatMessages.couldNotPinMessage),
          ),
        );
      }
    : undefined;
  const messageActions = (
    <ConversationMessageActions
      authorName={authorName}
      currentActorId={currentActorId}
      hasCardPayload={hasCardPayload}
      isPinned={isPinned}
      message={message}
      onTogglePin={togglePin}
      onToggleReaction={toggleReaction}
      onOpenThread={onOpenThread}
      onCreateIssueMessage={onCreateIssueMessage}
      onForkToSideChat={onForkToSideChat}
      onForwardMessage={onForwardMessage}
      onReply={onReply}
      onReplyWithQuote={onReplyWithQuote}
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
  // A typed card shows its own content, and a delivery card only its title,
  // so neither shows the Message text; their files still show once each.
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

  // Keyed by position: an edited or streamed body updates in place instead
  // of remounting its Markdown, and equal bodies never collide.
  const renderText = (block: MessageTextBlock, index: number) => (
    <div
      className={cn(
        "message-row-body text-app-ink",
        // A new Agent reply's words sweep in once its bubble has popped; a
        // card and a person's own words only pop.
        entering && isAgent && !card && "message-text-sweep",
      )}
      key={`text:${index}`}
    >
      <MessageMarkdown
        authorKind={message.author.kind}
        body={block.body}
        segments={block.segments}
        documentReferences={documentSegments}
        documentTitles={documentTitles}
        mentions={presentationMentions}
        onOpenActor={onOpenProfile}
        onOpenUrl={onOpenUrl}
        onOpenDocument={(document) =>
          onOpenMessageFile({
            ...document,
            content:
              documentTitles[document.document_id] ??
              (typeof document.content === "string"
                ? document.content.slice(1)
                : ""),
          })
        }
      />
    </div>
  );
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
          key={`html-fragment:${title}:${html.length}:${html.slice(0, 32)}`}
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
            key={block.segment.document_id}
            mediaType={metadata?.version?.media_type ?? attachment?.mediaType}
            onOpen={() => onOpenMessageFile(block.segment)}
            sourceFilename={
              metadata?.version?.filename ??
              attachment?.filename ??
              `document.${metadata?.representation_format}`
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
  // A Profile delivery's text, folders, and fragments read inside its card.
  const profileBlocks = bodyBlocks.filter(
    (block) => block.kind !== "document_card" && block.kind !== "file",
  );
  const renderProfileBlock = (
    block: (typeof bodyBlocks)[number],
    index: number,
  ) => (block.kind === "text" ? renderText(block, index) : renderBlock(block));

  return (
    <article
      ref={rowRef}
      className={`room-message-card message-row group ${card ? "has-typed-card" : ""} ${wideCard ? "has-wide-card" : ""} ${focused ? "message-row-focused" : ""}`}
      data-entering={
        (entering && !isOwn) || ownEntranceElapsed !== undefined || undefined
      }
      style={
        ownEntranceElapsed === undefined
          ? undefined
          : { animationDelay: `-${ownEntranceElapsed}ms` }
      }
      data-author-kind={message.author.kind}
      data-current-actor={isOwn}
      data-group-start={showAuthor}
      data-has-reply={onReply ? "true" : undefined}
      data-focused-message={focused || undefined}
      data-message-author={authorName}
      data-message-id={message.id}
      data-message-kind={message.message_kind}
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
              >
                {profileDelivery ? profileBlocks.map(renderProfileBlock) : null}
              </MessageCard>
            ) : (
              bodyRuns.map((run, index) => {
                const spaced = index > 0 && "mt-1.5";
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
                    <div className={cn("min-w-0", spaced)} key={`run:${index}`}>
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
                return (
                  <Fragment key={`run:${index}`}>
                    <MessageBubble
                      className={cn("room-message-bubble min-w-0", spaced)}
                      contentKey={bubbleContentKey}
                      data-bot-bubble={botBubble ? "true" : undefined}
                      data-bubble-tone={botBubble?.tone}
                      data-has-reactions={
                        first && reactionsUnderBubble ? "true" : undefined
                      }
                      style={botBubble?.style}
                    >
                      {run.blocks.map(renderText)}
                      {index === firstBubbleIndex ? messageSideMeta : null}
                    </MessageBubble>
                    {first ? reactionBar : null}
                  </Fragment>
                );
              })
            )}

            {card ? (
              <RoomMessageCard
                actorDisplayNames={actorDisplayNames}
                card={card}
                currentActorId={currentActorId}
                messageId={message.id}
                onDecision={onCardDecision}
                roomId={message.room_id}
                roomMemberDecisionAllowed={
                  message.author.kind === "agent" &&
                  workspaceAgentIds.has(message.author.id)
                }
                tenantId={tenantId}
              />
            ) : null}
          </div>
          {bubbled ? null : messageSideMeta}
        </div>
        {isOwn && message.author.kind === "human" ? (
          <OwnMessageAirlockSlot messageId={message.id} />
        ) : null}
        {message.author.kind === "agent" &&
        message.message_kind === "conversation" ? (
          <AgentMessageAirlockReceiptSlot messageId={message.id} />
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

function MessageAuthorAvatar({
  cheer,
  message,
  name,
  onOpenProfile,
}: {
  cheer: ReactionCheer;
  message: TeamHubMessage;
  name: string;
  onOpenProfile: (actorId: string) => void;
}) {
  return (
    <div className="relative size-(--chat-avatar-size) shrink-0">
      {message.author.kind === "agent" ? (
        <>
          <AgentStatusAvatar
            actorId={message.author.id}
            cheer={cheer.count}
            name={name}
            onOpenProfile={onOpenProfile}
          />
          <ReactionCheerBurst cheer={cheer} />
        </>
      ) : (
        <ActorAvatar
          actorId={message.author.id}
          kind="human"
          name={name}
          size="sm"
        />
      )}
    </div>
  );
}

function ConversationMessageActions({
  authorName,
  currentActorId,
  hasCardPayload,
  isPinned,
  message,
  onOpenThread,
  onCreateIssueMessage,
  onForkToSideChat,
  onForwardMessage,
  onReply,
  onReplyWithQuote,
  onToggleReaction,
  onTogglePin,
  tenantId,
}: Pick<
  MessageRowProps,
  | "message"
  | "currentActorId"
  | "onOpenThread"
  | "onCreateIssueMessage"
  | "onForkToSideChat"
  | "onForwardMessage"
  | "onReply"
  | "onReplyWithQuote"
  | "tenantId"
> & {
  /** The name the row shows for the author, quoted with the Message text. */
  authorName: string;
  hasCardPayload: boolean;
  isPinned: boolean;
  onToggleReaction?: (reactionId: TeamHubMessageReactionId) => void;
  onTogglePin?: () => void;
}) {
  const t = useT();
  const [copyFeedback, setCopyFeedback] = useState<{
    source: "link" | "message" | "quote" | "text";
    status: "copied" | "failed";
  } | null>(null);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const [pocketSave, setPocketSave] = useState<
    "idle" | "saving" | "saved" | "failed"
  >("idle");
  // Set before the request, so a second click in the same tick joins it.
  const pocketSaving = useRef(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const overflowItems: ActionMenuItem[] = [];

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
    if (!runtime || pocketSaving.current) return;
    pocketSaving.current = true;
    setPocketSave("saving");
    void saveMessageToPocketNote({
      authorName,
      client: runtime.client,
      createdAt: message.created_at,
      message,
      queryClient,
      tenantId,
    })
      .then(
        () => setPocketSave("saved"),
        () => setPocketSave("failed"),
      )
      .finally(() => {
        pocketSaving.current = false;
      });
  }

  function copyToClipboard(
    source: "link" | "message" | "quote" | "text",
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

  overflowItems.push({
    icon: <Icon icon={Link01Icon} size={14} />,
    label: t(chatMessages.copyLink),
    // Absolute, so the link opens from a document or another app.
    onSelect: () =>
      copyToClipboard(
        "link",
        roomMessageUrl(window.location.origin, tenantId, message),
      ),
  });
  overflowItems.push({
    icon: <Icon icon={Copy01Icon} size={14} />,
    label: t(chatMessages.copyText),
    onSelect: () => copyToClipboard("text", messagePlainText(rawMessage)),
  });
  overflowItems.push({
    icon: <Icon icon={TextQuoteIcon} size={14} />,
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
  });
  if (runtime) {
    overflowItems.push({
      disabled: pocketSave === "saving",
      icon: <Icon icon={NoteEditIcon} size={14} />,
      label: t(chatMessages.saveToPocketNote),
      onSelect: saveToPocketNote,
    });
  }

  if (onForwardMessage) {
    overflowItems.push({
      icon: <Icon icon={SentIcon} size={14} />,
      label: t(chatMessages.forwardMessage),
      onSelect: () => onForwardMessage(message),
    });
  }
  if (onCreateIssueMessage) {
    overflowItems.push({
      icon: <Icon icon={CheckListIcon} size={14} />,
      label: t(chatMessages.createIssue),
      onSelect: () => onCreateIssueMessage(message),
    });
  }
  if (onReplyWithQuote) {
    overflowItems.push({
      icon: <Icon icon={TextQuoteIcon} size={14} />,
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
  if (onForkToSideChat && !hasCardPayload) {
    overflowItems.push({
      icon: <Icon icon={GitForkIcon} size={14} />,
      label: t(sideChatMessages.forkToSideChat),
      onSelect: () => onForkToSideChat(message),
    });
  }
  if (onOpenThread && !hasCardPayload) {
    overflowItems.push({
      icon: <Icon icon={Message01Icon} size={14} />,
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
  const tearOff = () =>
    openTearOff({
      tenantId,
      roomId: message.room_id,
      messageId: message.id,
      settings: readBriefingMeasurements(
        messagePlainText(rawMessage),
        message.room_id,
      ),
    });
  if (!hasCardPayload && rawMessage) {
    overflowItems.push({
      icon: <Icon icon={DragDropVerticalIcon} size={14} />,
      label: t(tearOffMessages.action),
      onSelect: tearOff,
    });
  }
  if (onTogglePin) {
    overflowItems.push({
      icon: <Icon icon={isPinned ? PinOffIcon : PinIcon} size={14} />,
      label: t(isPinned ? chatMessages.unpinMessage : chatMessages.pinMessage),
      onSelect: onTogglePin,
    });
  }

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
      data-text-copy-status={copyFeedback?.status}
      data-reaction-picker-open={reactionPickerOpen || undefined}
    >
      {!hasCardPayload && rawMessage ? (
        <TearOffHandle onOpen={tearOff} />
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
        <MessageReactionPicker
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
      {overflowItems.length ? (
        <ActionMenu
          buttonClassName="message-inline-action-button flex items-center justify-center rounded-lg p-0.5 text-muted-foreground hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-app-focus"
          iconClassName="flex size-3.5 shrink-0 items-center justify-center"
          itemClassName="flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left font-(family-name:--app-room-font) text-sm text-foreground outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:pointer-events-none disabled:opacity-50"
          items={overflowItems}
          label={t(chatMessages.moreMessageActions)}
          menuClassName="fixed z-[100] w-48 rounded-md bg-popover p-1 font-(family-name:--app-room-font) text-sm shadow-md"
          trigger={<Icon icon={MoreHorizontalIcon} size={16} />}
        />
      ) : null}
      {copyFeedback ? (
        <span
          className={cn(
            "ml-1 whitespace-nowrap rounded-md px-2 py-1 text-xs leading-[18px]",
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

function TearOffHandle({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const start = useRef<{ x: number; y: number } | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(
    null,
  );
  const opened = useRef(false);
  return (
    <span className="message-action-tooltip-trigger relative inline-flex items-center">
      <Button
        tone="ghost"
        size="compactIcon"
        aria-label={t(tearOffMessages.drag)}
        className="message-inline-action-button touch-none cursor-grab text-muted-foreground active:cursor-grabbing"
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          opened.current = false;
          event.currentTarget.setPointerCapture(event.pointerId);
          start.current = { x: event.clientX, y: event.clientY };
        }}
        onPointerMove={(event) => {
          if (
            start.current &&
            Math.hypot(
              event.clientX - start.current.x,
              event.clientY - start.current.y,
            ) > 12
          )
            setPosition({ x: event.clientX, y: event.clientY });
        }}
        onPointerCancel={() => {
          start.current = null;
          setPosition(null);
        }}
        onPointerUp={(event) => {
          if (!start.current || !event.isPrimary) return;
          opened.current = !!position;
          start.current = null;
          setPosition(null);
          if (opened.current) onOpen();
        }}
        onClick={(event) => {
          if (!opened.current || event.detail === 0) onOpen();
        }}
      >
        <Icon icon={DragDropVerticalIcon} size={16} />
      </Button>
      {position ? (
        createPortal(
          <span
            role="status"
            className="pointer-events-none fixed z-50 flex items-center gap-2 rounded-full border border-border bg-card px-3 py-2 text-sm text-foreground shadow-lg"
            style={{
              left: Math.max(
                4,
                Math.min(position.x + 10, window.innerWidth - 220),
              ),
              top: Math.max(4, position.y - 50),
            }}
          >
            <Icon icon={DragDropVerticalIcon} size={16} />
            {t(tearOffMessages.release)}
          </span>,
          document.body,
        )
      ) : (
        <span className="message-action-tooltip" role="tooltip">
          {t(tearOffMessages.drag)}
        </span>
      )}
    </span>
  );
}

function MessageActionButton({
  "aria-label": ariaLabel,
  "aria-pressed": ariaPressed,
  children,
  onClick,
  tooltip,
}: {
  "aria-label": string;
  "aria-pressed"?: boolean;
  children: React.ReactNode;
  onClick: () => void;
  tooltip: string;
}) {
  return (
    <span className="message-action-tooltip-trigger relative inline-flex items-center leading-none">
      <Button
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        className="message-inline-action-button !border-0 rounded-lg p-0.5 text-muted-foreground shadow-none hover:text-accent-foreground [&_svg]:!size-4 [&_svg]:shrink-0"
        onClick={onClick}
        size="compactIcon"
        tone="ghost"
      >
        {children}
      </Button>
      <span className="message-action-tooltip" role="tooltip">
        {tooltip}
      </span>
    </span>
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
  const contextMessages = Array.isArray(message.contextMessages)
    ? message.contextMessages.filter(Boolean)
    : [];
  const attachments = Array.isArray(message.attachments)
    ? message.attachments.filter(Boolean)
    : [];
  const mentions = Array.isArray(message.mentions)
    ? message.mentions.filter(Boolean)
    : EMPTY_MESSAGE_MENTIONS;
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
            className={cn("flex justify-end", (index > 0 || body) && "mt-1.5")}
            key={attachment.clientId}
          >
            {selectArtifactRenderer({
              filename: attachment.file.name,
              mediaType: attachment.file.type,
              sizeBytes: attachment.file.size,
            }).kind === "image" ? (
              <PendingImage file={attachment.file} />
            ) : (
              <MessageFileItem
                detail={fileItemDetail(
                  artifactFileTypeLabel(attachment.filename, undefined, t),
                  attachment.sizeBytes,
                )}
                name={attachment.filename}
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
            title={message.error}
          >
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-app-danger"
            />
            <span className="text-app-muted">{t(chatMessages.notSent)}</span>
            <ChatNoticeRetryButton onClick={() => onRetry(message.clientId)} />
            {onRestoreToDraft &&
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
