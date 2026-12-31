import { usePrivacyHold } from "../privacy-hold-lingerx/use-privacy-hold";
import { OutboxReview } from "../privacy-hold-lingerx/outbox-review";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type ComponentProps,
  lazy,
  type PropsWithChildren,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useNavigate } from "react-router";

import { Search01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { localJuryEntryMessages } from "@/features/local-jury/local-jury-entry.messages";
import {
  readRecentSkillKeys,
  recordRecentSkillKey,
} from "@/features/skills/skill-recent-storage";
import {
  skillManifestsQueryOptions,
  useRoomLocalSkillOptions,
} from "@/features/skills/skills-queries";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { isRunWorking } from "@/features/teamhub/run-status";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubRoom,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  AgentAvatarStatusContext,
  type AgentAvatarStatusContextValue,
} from "../members/agent-avatar-status-context";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { RoomArchivedBanner } from "../room-archived-banner";
import {
  noopOpenPanelTab,
  RoomChromeProvider,
  useRoomOutletContext,
} from "../room-connectivity";

import { createRoomCardDecisionController } from "../cards/room-card-decision-controller";
import type { RoomCardDecision } from "../cards/room-message-card-contract";
import {
  MessageComposer,
  type MessageComposerHandle,
  type MessageComposition,
} from "./message-composer";
import {
  skillOptionRecentKey,
  type MessageSkillOption,
} from "./message-composer-references";
import {
  MessageSkillOpenProvider,
  type MessageSkillReference,
} from "./message-markdown";
import {
  resolveRoomSkillsDrawerAgent,
  shouldWarnNoAgentMentionInThread,
} from "./room-chat-composer-section";

const LazySkillReferenceModal = lazy(
  () => import("@/features/skills/skill-reference-modal"),
);
const DirectAgentModelSwitch = lazy(async () => ({
  default: (await import("./direct-agent-model-switch")).DirectAgentModelSwitch,
}));
import { useRoomComposerOptions } from "./use-room-chat-conversation-state";
import {
  createDirectRoomMessagePresenter,
  withDirectRoomWireBody,
} from "./direct-room-message";
import { chatMessages } from "./chat.messages";
import { isTimelineMessage } from "./message-grouping";
import { MessageRow, PendingMessageRow } from "./message-row";
import { ChatComposerNotice, ChatTimelineNotice } from "./chat-notice-bar";
import {
  AgentStreamingStatusDock,
  type RuntimeTimelineViewCache,
} from "./message-timeline";
import {
  EMPTY_AGENT_RUNTIME_UPDATED_AT,
  timelineTerminalRunStatuses,
} from "./agent-streaming-status-dock";
import { QueuedMessagesBar } from "./queued-messages-bar";
import { useRoomQueuedMessages } from "./use-room-queued-messages";
import {
  mergePresentationActors,
  useRoomMessagePresentations,
} from "./room-message-presentations";
import {
  createRoomProjection,
  replaceLoadedRoomMessage,
} from "./room-projection";
import { useMessageFilePreview } from "./use-message-file-preview";
import { useRoomChatNavigation } from "./use-room-chat-navigation";
import {
  orderRoomMessages,
  useRoomConversation,
} from "./use-room-conversation";
import { createLocalMessageId } from "./use-room-message-delivery";
import { useRoomTimelineScroll } from "./use-room-timeline-scroll";
import { useDocumentCardMetadata } from "../files/use-document-card-metadata";
import {
  isMemoryOnlyRoom,
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "../room-drafts";
import { QuoteExpiredNotice } from "./retracted-quote-lingerx/notice";
import { roomChatPath } from "../room-routes";
import { panelTabTitle } from "../task-sidebar/panel-tab-title";
import {
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomMessagesQueryKey,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
  tenantAgentsQueryOptions,
} from "../room-queries";
import { useAgentComputerDirectory } from "../use-agent-computer-directory";
import {
  requestThreadComposerFocus,
  subscribeThreadComposerFocus,
  threadComposerFocusRequest,
} from "./thread-composer-focus";
import { ThreadTimeline } from "./thread-timeline";
import { ThreadCopyAction, ThreadLinkCopyAction } from "./thread-copy";
import { threadReplyLabel, threadSummary } from "./thread-summary";
import { roomMessageSender } from "./room-message-sender";
import { ActiveGoalBar } from "./runtime-slash-lingerx/active-goal-bar";
import { RuntimeSlashNoticeBanner } from "./runtime-slash-lingerx/runtime-slash-notice-banner";
import { useActiveGoalState } from "./runtime-slash-lingerx/use-active-goal-state";
import { useRoomRuntimeSlashCommands } from "./runtime-slash-lingerx/use-room-runtime-slash-commands";
import { MediaAnnotationHost } from "../media-annotation-lingerx/media-annotation-context";

const emptyAgentStatuses = new Map();
const emptyActors: TeamHubActorRef[] = [];
const emptyMessages: TeamHubMessage[] = [];
const emptyDocuments: never[] = [];
const ignoreProfile = () => undefined;
const ignoreJuryDialog = () => undefined;

interface ThreadPanelProps {
  accountId: string;
  /** True while this keep-alive tab is hidden behind another task sidebar tab. */
  hidden?: boolean;
  /** Monotonic nonce bumped on repeated explicit source jumps to the same reply. */
  linkedJumpNonce?: number | null;
  /** Keyword matched by global search to highlight in the linked reply. */
  linkedMessageHighlight?: string | null;
  /** Reply ID targeted by a `?thread=...&message=...` deep link. */
  linkedMessageId?: string | null;
  mentionOptions?: TeamHubActorRef[];
  onOpenProfile?: (actorId: string) => void;
  onRoomResolved?: (roomId: string | undefined) => void;
  /** Mentions the parent Room presented for the root Message. */
  rootMentions?: TeamHubActorRef[];
  rootMessage: TeamHubMessage;
  tenantId: string;
}

export function ThreadPanel(props: ThreadPanelProps) {
  return <ThreadPanelContent {...props} key={props.rootMessage.id} />;
}

function ThreadPanelContent({
  accountId,
  hidden = false,
  linkedJumpNonce = null,
  linkedMessageHighlight = null,
  linkedMessageId = null,
  mentionOptions = emptyActors,
  onOpenProfile = ignoreProfile,
  onRoomResolved,
  rootMentions = emptyActors,
  rootMessage,
  tenantId,
}: ThreadPanelProps) {
  const t = useT();
  const mode = useInterfaceMode();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { client } = useTeamHubRuntime();
  const [modelSwitcherOpenNonce, setModelSwitcherOpenNonce] = useState(0);
  const composition = roomMessageSender(client);
  const parentRoomId = rootMessage.room_id;
  const parentRoom = useQuery(roomQueryOptions(client, tenantId, parentRoomId));
  const directPeer = parentRoom.data?.direct_peer;
  const directAgentPeer =
    parentRoom.data?.kind === "direct" && directPeer?.kind === "agent"
      ? directPeer
      : undefined;
  const participating = parentRoom.data?.participation !== "left";
  const [recentSkillsState, setRecentSkillsState] = useState<{
    readonly keys: string[];
    readonly tenantId: string;
  }>(() => ({ keys: readRecentSkillKeys(tenantId), tenantId }));
  const recentSkillKeys =
    recentSkillsState.tenantId === tenantId
      ? recentSkillsState.keys
      : readRecentSkillKeys(tenantId);
  const handleSkillSelected = useCallback(
    (skill: MessageSkillOption) => {
      setRecentSkillsState({
        keys: recordRecentSkillKey(tenantId, skillOptionRecentKey(skill)),
        tenantId,
      });
    },
    [tenantId],
  );
  const [inspectedSkill, setInspectedSkill] =
    useState<MessageSkillReference | null>(null);
  const { retryOpenThread, threadOpenError, threadRoomId } = useThreadRoom(
    rootMessage,
    participating,
    tenantId,
  );
  useEffect(() => {
    onRoomResolved?.(threadRoomId);
  }, [onRoomResolved, threadRoomId]);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const roomOutletContext = useRoomOutletContext();
  const { openPanelTab, openRoomSearch } = roomOutletContext;
  // The Thread Room is searched like a Room; the chip says which Thread by the
  // Message that started it, the same title the panel's tab carries.
  const threadTitle = panelTabTitle(markdownPlainText(rootMessage.raw_message));
  const composerRef = useRef<MessageComposerHandle>(null);
  const insertThreadComposerDraft = useCallback(
    (text: string) => {
      if (!participating || !composerRef.current) return false;
      composerRef.current.restoreDraft({ body: text });
      return true;
    },
    [participating],
  );
  const threadOutletContext = useMemo(
    () => ({
      ...roomOutletContext,
      insertComposerDraft: participating
        ? insertThreadComposerDraft
        : undefined,
    }),
    [insertThreadComposerDraft, participating, roomOutletContext],
  );
  const composerFocusRequested =
    useSyncExternalStore(
      subscribeThreadComposerFocus,
      threadComposerFocusRequest,
    ) === rootMessage.id;
  const identity = useQuery(teamHubIdentityQueryOptions(client)).data;
  const currentActorId = identity?.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const rowContext = useThreadRowContext(
    client,
    tenantId,
    parentRoomId,
    mentionOptions,
  );
  const directAgentRegistration = useMemo(
    () =>
      directAgentPeer
        ? rowContext.agents.find(
            (agent) => agent.actor.id === directAgentPeer.id,
          )
        : undefined,
    [directAgentPeer, rowContext.agents],
  );
  const skillManifests = useQuery({
    ...skillManifestsQueryOptions(client, tenantId),
    enabled: participating,
    retry: false,
  });
  const localComputers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled:
      participating &&
      rowContext.members.some((member) => member.actor.kind === "agent"),
    retry: false,
  });
  const { skillOptions: boundSkillOptions } = useRoomComposerOptions(
    emptyDocuments,
    rowContext.agents,
    rowContext.members,
    skillManifests.data ?? [],
    localComputers.data?.items ?? [],
    tenantId,
  );
  const localSkillOptions = useRoomLocalSkillOptions({
    agents: rowContext.agents,
    client,
    computers: localComputers.data?.items ?? [],
    enabled: participating && !parentRoom.data?.archived_at,
    members: rowContext.members,
    tenantId,
  });
  const threadSkillOptions = useMemo(
    () =>
      localSkillOptions.length > 0
        ? [...boundSkillOptions, ...localSkillOptions]
        : boundSkillOptions,
    [boundSkillOptions, localSkillOptions],
  );
  const { agentComputerByActorId } = useAgentComputerDirectory({
    agents: rowContext.agents,
    client,
    currentActorId,
    enabled:
      rowContext.agents.length > 0 ||
      mentionOptions.some((actor) => actor.kind === "agent"),
    tenantId,
  });
  const navigation = useRoomChatNavigation(client, tenantId, parentRoomId);
  const openManageSkills = useCallback(
    (scopedAgent?: TeamHubActorRef | null) => {
      const targetAgent = resolveRoomSkillsDrawerAgent({
        directAgentPeer,
        roomMembers: rowContext.members,
        scopedAgent,
      });
      if (targetAgent && openPanelTab !== noopOpenPanelTab) {
        navigation.openAgentInfo(targetAgent, "skills");
        return;
      }
      const query = targetAgent
        ? `?tab=agents&agent=${encodeURIComponent(targetAgent.id)}`
        : "";
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/settings/skills${query}`,
      );
    },
    [
      directAgentPeer,
      navigate,
      navigation,
      openPanelTab,
      rowContext.members,
      tenantId,
    ],
  );
  const handleOpenSkillAgentDrawer = useCallback(
    (targetActorId?: string) => {
      const scoped = targetActorId
        ? rowContext.members.find(
            (member) =>
              member.actor.id === targetActorId &&
              member.actor.kind === "agent",
          )?.actor
        : undefined;
      openManageSkills(scoped);
    },
    [openManageSkills, rowContext.members],
  );
  const { filePreviewError, previewMessageFile } = useMessageFilePreview(
    navigation.openMessageFile,
  );
  const memoryOnly = isMemoryOnlyRoom(parentRoom.data);
  const draftScope = useMemo(
    () => ({
      accountId,
      memoryOnly,
      roomId: parentRoomId,
      tenantId,
      threadId: rootMessage.id,
    }),
    [accountId, memoryOnly, parentRoomId, rootMessage.id, tenantId],
  );
  const initialDraft = useMemo(
    () => readRoomComposerDraft(draftScope),
    [draftScope],
  );
  const messagesQuery = useInfiniteQuery({
    ...roomMessagesInfiniteQueryOptions(client, tenantId, threadRoomId ?? ""),
    enabled: Boolean(threadRoomId),
  });
  const threadOpening =
    !threadOpenError && (!threadRoomId || messagesQuery.isPending);
  const messages = useMemo(
    () =>
      threadRoomId && messagesQuery.data
        ? orderRoomMessages(messagesQuery.data.pages)
        : emptyMessages,
    [messagesQuery.data, threadRoomId],
  );
  const conversation = useRoomConversation({
    draftScope,
    onQuoteExpired: (_id, body) => {
      if (body !== undefined) composerRef.current?.replaceBody(body);
    },
    client,
    composition,
    currentActorId,
    directPeerAgentId:
      parentRoom.data?.kind === "direct" &&
      parentRoom.data.direct_peer?.kind === "agent"
        ? parentRoom.data.direct_peer.id
        : undefined,
    enabled: participating,
    messages,
    messagesQueryKey: roomMessagesQueryKey(tenantId, threadRoomId ?? ""),
    openLiveActivity: (
      agent,
      runStatusId,
      runId,
      _activityRoomId,
      _sourceMessageId,
      focusActivityId,
    ) =>
      navigation.openLiveActivity(
        agent,
        runStatusId,
        runId,
        threadRoomId,
        rootMessage.id,
        focusActivityId,
      ),
    membershipRoomId: parentRoomId,
    outboxScope: {
      accountId,
      memoryOnly,
      roomId: threadRoomId ?? "",
      tenantId,
    },
    roomId: threadRoomId ?? "",
    tenantId,
  });
  const decideCard = useThreadCardDecision(threadRoomId, tenantId);
  useEffect(() => {
    // A restored Thread can finish loading after the user starts typing.
    if (
      document.activeElement?.matches(
        "input, textarea, [contenteditable='true']",
      )
    )
      return;
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    // "Reply to thread" asks to write; wait until the composer is enabled.
    if (!composerFocusRequested || !threadRoomId) return;
    requestThreadComposerFocus(null);
    if (window.matchMedia("(pointer: coarse)").matches) return;
    composerRef.current?.focus();
  }, [composerFocusRequested, threadRoomId]);

  const replies = useMemo(() => messages.filter(isTimelineMessage), [messages]);
  // The app's other participant lists keep the viewer (Room Document presence,
  // reactions), so this one counts every author and names them as the rows do.
  const headerSummary = useMemo(() => {
    if (!messagesQuery.data) return undefined;
    const participant = (author: TeamHubMessage["author"]) => ({
      id: author.id,
      name: rowContext.actorDisplayNames[author.id] ?? author.display_name,
    });
    return threadSummary({
      replies: replies.map((message) => participant(message.author)),
      rootAuthor: participant(rootMessage.author),
    });
  }, [
    messagesQuery.data,
    replies,
    rootMessage.author,
    rowContext.actorDisplayNames,
  ]);
  const present = useMemo(
    () => createDirectRoomMessagePresenter(directPeer),
    [directPeer],
  );
  const presentedRoot = useMemo(
    () => present(rootMessage),
    [present, rootMessage],
  );
  const presentedReplies = useMemo(
    () => replies.map(present),
    [present, replies],
  );
  const threadMessages = useMemo(
    () => [rootMessage, ...replies],
    [replies, rootMessage],
  );
  const rootPresentations = useMemo(
    () => ({ [rootMessage.id]: { attachments: [], mentions: rootMentions } }),
    [rootMentions, rootMessage.id],
  );
  const presentations = useRoomMessagePresentations({
    deliveryPresentations: conversation.delivery.presentations,
    mentionOptions: rowContext.presentationActors,
    messages: threadMessages,
    roomMessagePresentations: rootPresentations,
  });
  const { metadata: documentMetadata, loadingIds: loadingDocumentIds } =
    useDocumentCardMetadata(client, tenantId, [], threadMessages);
  const documentTitles = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(documentMetadata).map(([id, document]) => [
          id,
          document.title,
        ]),
      ),
    [documentMetadata],
  );
  const linkedInThread = Boolean(
    linkedMessageId &&
    (linkedMessageId === rootMessage.id ||
      replies.some((message) => message.id === linkedMessageId)),
  );
  useEffect(() => {
    if (
      linkedMessageId &&
      !linkedInThread &&
      messagesQuery.hasNextPage &&
      !messagesQuery.isFetchingNextPage &&
      !messagesQuery.isFetchNextPageError
    ) {
      void messagesQuery.fetchNextPage();
    }
  }, [linkedInThread, linkedMessageId, messagesQuery]);
  const timeline = useRoomTimelineScroll({
    firstMessageId: replies[0]?.id,
    linkedJumpNonce,
    linkedMessageId,
    linkedMessageReady: linkedInThread,
    messageCount: threadMessages.length,
    pendingMessageCount: conversation.pendingMessages.length,
  });

  async function loadEarlierReplies() {
    timeline.prepareForOlderMessages();
    const result = await messagesQuery.fetchNextPage();
    timeline.cancelOlderMessagesIfUnchanged(
      result.data
        ? orderRoomMessages(result.data.pages).find(isTimelineMessage)?.id
        : undefined,
    );
  }

  const [threadDraft, setThreadDraft] = useState(Boolean(initialDraft.body));
  const [threadFiles, setThreadFiles] = useState(false);
  const privacy = usePrivacyHold({
    ...draftScope,
    actorId: currentActorId,
    enabled: parentRoom.data?.kind !== "direct",
    members: rowContext.members,
    hasDraft: threadDraft || threadFiles,
    composer: composerRef,
    onDismiss: () => undefined,
  });
  const agentRegistrations = useMemo(
    () => new Map(rowContext.agents.map((agent) => [agent.actor.id, agent])),
    [rowContext.agents],
  );
  const threadAgentWorking =
    conversation.streamingRunStatuses.some(isRunWorking);
  const activeThreadSteerableRun = useMemo(
    () =>
      conversation.streamingRunStatuses.find(
        (runStatus) => isRunWorking(runStatus) && !runStatus.queued,
      ) ?? null,
    [conversation.streamingRunStatuses],
  );
  const slashRoom = useMemo<TeamHubRoom>(
    () =>
      parentRoom.data ?? {
        created_at: rootMessage.created_at,
        created_by: rootMessage.author,
        id: threadRoomId ?? parentRoomId,
        kind: "thread",
        name: threadTitle,
        parent_room_id: parentRoomId,
        participation: "joined",
        tenant_id: tenantId,
        updated_at: rootMessage.created_at,
      },
    [
      parentRoom.data,
      parentRoomId,
      rootMessage.author,
      rootMessage.created_at,
      tenantId,
      threadRoomId,
      threadTitle,
    ],
  );
  const focusThreadComposerFromSlash = useCallback(() => {
    composerRef.current?.focus();
  }, []);
  const openThreadModelSwitcherFromSlash = useCallback(() => {
    setModelSwitcherOpenNonce((n) => n + 1);
  }, []);
  const runtimeSlash = useRoomRuntimeSlashCommands({
    activeSteerableAgentId: activeThreadSteerableRun?.agent.id ?? null,
    agentRegistrations,
    agentWorking: threadAgentWorking,
    client,
    currentActorId,
    directAgentRegistration,
    focusComposer: focusThreadComposerFromSlash,
    localComputers: localComputers.data?.items,
    localJuryEnabled: false,
    navigate,
    openBtwCabin: roomOutletContext.openBtwCabin,
    openJuryDialog: ignoreJuryDialog,
    openManageSkills,
    openModelSwitcher: openThreadModelSwitcherFromSlash,
    openTeachTaskFromComposer: null,
    queryClient,
    room: slashRoom,
    roomId: threadRoomId ?? parentRoomId,
    roomMembers: rowContext.members,
    scopeDiscriminator: rootMessage.id,
    simpleMode: Boolean(mode?.simple),
    tenantId,
  });
  const activeGoalState = useActiveGoalState({
    cancelRoomRun: conversation.dock.cancelRoomRun,
    client,
    expectedMembership: privacy.audience,
    roomId: threadRoomId ?? "",
    roomKind: parentRoom.data?.kind === "direct" ? "direct" : "thread",
    runStatuses: conversation.streamingRunStatuses,
    tenantId,
    threadRootMessageId: rootMessage.id,
  });
  const showActiveGoalBar = Boolean(
    activeGoalState.activeGoal || activeGoalState.errorNotice,
  );
  function commitThreadReply(value: MessageComposition) {
    if (!privacy.allowed()) return false;
    if (!threadRoomId || !participating) return;
    const clientId =
      value.clientId ?? value.messageIdempotencyKey ?? createLocalMessageId();
    const anchorToken = timeline.scrollAfterSend({ clientId });
    const upstreamOnCommitted = value.onCommitted;
    void conversation.delivery.sendMessage(
      withDirectRoomWireBody(
        {
          ...value,
          expectedMembership: privacy.audience,
          clientId,
          onCommitted: (messageId) => {
            timeline.bindSentPromptMessageId(anchorToken, messageId);
            upstreamOnCommitted?.(messageId);
          },
        },
        directPeer,
      ),
    );
  }
  function sendReply(value: MessageComposition) {
    if (!privacy.allowed()) return false;
    if (!threadRoomId || !participating) return;
    const hasAttachmentsOrDocs =
      value.files.length > 0 || (value.documentContexts?.length ?? 0) > 0;
    const slashDecision = runtimeSlash.resolveSubmission(
      value.body,
      value.mentions,
    );
    if (slashDecision.kind === "layer2_action" && !hasAttachmentsOrDocs) {
      runtimeSlash.executeLayer2Action(
        slashDecision.command,
        slashDecision.remainder,
      );
      return;
    }
    if (slashDecision.kind === "layer3_unsupported" && !hasAttachmentsOrDocs) {
      runtimeSlash.showLayer3Guidance(
        slashDecision.command,
        slashDecision.guidanceCategory,
      );
      return false;
    }
    runtimeSlash.clearNotice();
    const nextValue: MessageComposition =
      slashDecision.kind === "layer1_passthrough"
        ? {
            ...value,
            runtimeDirectives: {
              runtime: slashDecision.runtime,
              commands: [...slashDecision.commands],
              ...(slashDecision.promptBody
                ? { prompt_body: slashDecision.promptBody }
                : {}),
            },
          }
        : value;
    return commitThreadReply(nextValue);
  }

  const threadRuntimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const threadTerminalRunNotices = useMemo(
    () =>
      threadRoomId
        ? timelineTerminalRunStatuses(
            conversation.streamingRunStatuses,
            conversation.agentStreaming.runtimePresentationEventsByRunStatusId,
            threadRuntimeViewCache.current,
            t,
            conversation.dock.agentRuntimeUpdatedAtByActorId ??
              EMPTY_AGENT_RUNTIME_UPDATED_AT,
            conversation.dock.waitingDecisionSince,
          )
        : [],
    [
      conversation.agentStreaming.runtimePresentationEventsByRunStatusId,
      conversation.dock.agentRuntimeUpdatedAtByActorId,
      conversation.dock.waitingDecisionSince,
      conversation.streamingRunStatuses,
      t,
      threadRoomId,
    ],
  );
  const handleRestorePendingReply = useCallback(
    async (clientId: string) => {
      const pending = conversation.pendingMessages.find(
        (item) => item.clientId === clientId,
      );
      if (!pending || !composerRef.current) return;
      await conversation.delivery.cancelMessage(clientId, () => {
        if (!composerRef.current) return false;
        composerRef.current.restoreDraft({
          body: pending.body,
          mentions: pending.mentions,
          mentionTokens: pending.mentionTokens,
        });
        return true;
      });
    },
    [conversation.delivery, conversation.pendingMessages],
  );
  const {
    onViewActivity: openThreadActivity,
    redeliverRoomRun: redeliverThreadRun,
    resumeRoomRun: resumeThreadRun,
    scopeKey: threadDockScopeKey,
  } = conversation.dock;
  const threadTerminalRunConfig = useMemo(
    () =>
      threadRoomId
        ? {
            onOpenAgentActivity: (
              _actorId: string,
              runStatusId?: string,
              runId?: string,
            ) => {
              const target = conversation.streamingRunStatuses.find(
                (item) => item.id === runStatusId,
              );
              if (target && runStatusId) {
                openThreadActivity?.(runStatusId, target.agent, runId);
              }
            },
            redeliverRoomRun: redeliverThreadRun,
            resumeRoomRun: resumeThreadRun,
            rows: threadTerminalRunNotices,
            scopeKey: threadDockScopeKey,
          }
        : undefined,
    [
      conversation.streamingRunStatuses,
      openThreadActivity,
      redeliverThreadRun,
      resumeThreadRun,
      threadDockScopeKey,
      threadRoomId,
      threadTerminalRunNotices,
    ],
  );
  const pendingRepliesById = useMemo(
    () =>
      new Map(
        conversation.pendingMessages.map((pending) => [
          pending.clientId,
          pending,
        ]),
      ),
    [conversation.pendingMessages],
  );
  const queuedMessages = useRoomQueuedMessages({
    draftScope,
    client,
    enabled: participating && Boolean(threadRoomId),
    roomId: threadRoomId ?? "",
    runStatuses: conversation.streamingRunStatuses,
    tenantId,
  });
  const threadDock:
    | ComponentProps<typeof AgentStreamingStatusDock>
    | undefined = threadRoomId
    ? {
        ...conversation.dock,
        liveRunControls: {
          client,
          onSendSteer: (value) => {
            commitThreadReply(value);
          },
          roomId: threadRoomId,
          roomKind: parentRoom.data?.kind === "direct" ? "direct" : "thread",
          tenantId,
        },
      }
    : undefined;

  const avatarStatus = useMemo(() => {
    function forRoom(roomId: string): AgentAvatarStatusContextValue {
      return {
        statuses: emptyAgentStatuses,
        onOpenProfile,
        onOpenActivityLog: (id) =>
          navigation.openAgentActivity(
            { id, display_name: rowContext.actorDisplayNames[id] ?? "Agent" },
            roomId,
          ),
      };
    }
    return {
      root: forRoom(parentRoomId),
      replies: forRoom(threadRoomId ?? parentRoomId),
    };
  }, [
    navigation,
    onOpenProfile,
    parentRoomId,
    rowContext.actorDisplayNames,
    threadRoomId,
  ]);
  const mentionAuthor = useCallback((actor: TeamHubActorRef) => {
    composerRef.current?.insertMention(actor);
  }, []);

  function renderMessage(
    message: TeamHubMessage,
    showAuthor: boolean,
    reply: boolean,
  ) {
    return (
      <AgentAvatarStatusContext.Provider
        value={reply ? avatarStatus.replies : avatarStatus.root}
      >
        <MessageRow
          actorDisplayNames={rowContext.actorDisplayNames}
          actorKinds={rowContext.actorKinds}
          authorComputerIdentity={agentComputerByActorId.get(message.author.id)}
          canMentionAuthor={rowContext.mentionableIds.has(message.author.id)}
          currentActorId={currentActorId}
          directAgentPeer={directPeer}
          documentMetadata={documentMetadata}
          loadingDocumentIds={loadingDocumentIds}
          documentTitles={documentTitles}
          focused={Boolean(linkedMessageId && message.id === linkedMessageId)}
          focusHighlight={
            linkedMessageId && message.id === linkedMessageId
              ? linkedMessageHighlight
              : undefined
          }
          focusNonce={
            linkedMessageId && message.id === linkedMessageId
              ? linkedJumpNonce
              : undefined
          }
          isAuthorMember={rowContext.memberIds.has(message.author.id)}
          message={message}
          onCardDecision={decideCard}
          onMentionAuthor={participating ? mentionAuthor : undefined}
          onOpenArtifact={navigation.previewArtifact}
          onOpenMessageFile={previewMessageFile}
          onOpenProfile={onOpenProfile}
          onToggleReaction={
            reply && threadRoomId && participating
              ? conversation.toggleReaction
              : undefined
          }
          presentation={presentations[message.id]}
          showAuthor={showAuthor}
          tenantId={tenantId}
          workspaceAgentIds={rowContext.workspaceAgentIds}
        />
      </AgentAvatarStatusContext.Provider>
    );
  }

  const canAnnotateThreadMedia = Boolean(
    !hidden && threadRoomId && participating && !parentRoom.data?.archived_at,
  );

  return (
    <MediaAnnotationHost
      composerRef={composerRef}
      enabled={canAnnotateThreadMedia}
    >
      <aside
        aria-label={t(chatMessages.messageThread)}
        className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col app-work-surface"
      >
        <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-app-border px-3">
          <h2
            className="min-w-0 truncate text-xs font-medium text-app-ink outline-none"
            ref={headingRef}
            tabIndex={-1}
          >
            {t(chatMessages.thread)}
          </h2>
          {headerSummary ? (
            <p
              className="min-w-0 flex-1 truncate text-xs text-app-subtle"
              title={`${threadReplyLabel(headerSummary.replyCount, t)} · ${headerSummary.participants.join(", ")}`}
            >
              {`${threadReplyLabel(headerSummary.replyCount, t)} · ${headerSummary.short}`}
            </p>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          <div className="flex shrink-0 items-center gap-1">
            {threadRoomId && openRoomSearch ? (
              <Button
                aria-label={t(chatMessages.searchThread)}
                className="!rounded-lg border-0 text-app-muted"
                onClick={() =>
                  openRoomSearch({
                    id: threadRoomId,
                    label: `${t(chatMessages.thread)} · ${threadTitle}`,
                    name: threadTitle,
                  })
                }
                size="compactIcon"
                title={t(chatMessages.searchThread)}
                tone="ghost"
              >
                <Icon icon={Search01Icon} size={16} />
              </Button>
            ) : null}
            <ThreadCopyAction
              actorDisplayNames={rowContext.actorDisplayNames}
              messages={messagesQuery.data ? threadMessages : emptyMessages}
            />
            <ThreadLinkCopyAction
              path={
                threadRoomId ? roomChatPath(tenantId, threadRoomId) : undefined
              }
            />
          </div>
        </header>
        <RoomChromeProvider value={threadOutletContext}>
          <MessageSkillOpenProvider onOpenSkill={setInspectedSkill}>
            <ThreadTimeline
              agentWorking={threadAgentWorking}
              canLoadEarlier={messagesQuery.hasNextPage}
              currentActorId={currentActorId}
              hasPending={conversation.pendingMessages.length > 0}
              isError={messagesQuery.isError}
              loadingEarlier={messagesQuery.isFetchingNextPage}
              onLoadEarlier={() => void loadEarlierReplies()}
              onRetry={() => void messagesQuery.refetch()}
              onRetryOpen={retryOpenThread}
              openError={threadOpenError}
              opening={threadOpening}
              pendingAnchors={conversation.pendingMessages}
              renderMessage={renderMessage}
              renderPendingMessage={(clientId, index, hasLeadingNotice) => {
                const message = pendingRepliesById.get(clientId);
                if (!message) return null;
                return (
                  <div
                    className="contents"
                    data-pending-client-id={message.clientId}
                  >
                    <PendingMessageRow
                      actorId={currentActorId}
                      actorName={
                        rowContext.actorDisplayNames[currentActorId ?? ""] ??
                        t(commonMessages.you)
                      }
                      directAgentPeer={directPeer}
                      message={message}
                      onCancel={conversation.delivery.cancelMessage}
                      onOpenProfile={onOpenProfile}
                      onRestoreToDraft={
                        message.contextMessages.length
                          ? undefined
                          : handleRestorePendingReply
                      }
                      onRetry={conversation.delivery.retryMessage}
                      startsGroup={
                        hasLeadingNotice ||
                        (index === 0 &&
                          replies.at(-1)?.author.id !== currentActorId)
                      }
                    />
                  </div>
                );
              }}
              replies={presentedReplies}
              rootMessage={presentedRoot}
              terminalRunNotices={threadTerminalRunConfig}
              timeline={timeline}
            >
              {parentRoom.data?.participation === "left" ? (
                <ChatTimelineNotice role="status">
                  {t(chatMessages.leftRoom)}
                </ChatTimelineNotice>
              ) : null}
            </ThreadTimeline>
          </MessageSkillOpenProvider>
        </RoomChromeProvider>
        {inspectedSkill ? (
          <Suspense fallback={null}>
            <LazySkillReferenceModal
              onClose={() => setInspectedSkill(null)}
              onOpenAgentSkills={handleOpenSkillAgentDrawer}
              skill={inspectedSkill}
              tenantId={tenantId}
            />
          </Suspense>
        ) : null}
        <ThreadReplyDock
          dock={threadDock}
          filePreviewError={filePreviewError}
          outboxError={conversation.delivery.outboxError}
          parentRoom={parentRoom.data}
          parentRoomIsOwner={Boolean(
            currentActorId && rowContext.ownerIds.has(currentActorId),
          )}
        >
          <QueuedMessagesBar
            actionError={queuedMessages.actionError}
            actorDisplayNames={rowContext.actorDisplayNames}
            canManageAll={
              parentRoom.data?.kind === "direct" ||
              (Boolean(currentActorId) &&
                rowContext.ownerIds.has(currentActorId!))
            }
            currentActorId={currentActorId}
            items={queuedMessages.visibleItems}
            key={threadRoomId ?? rootMessage.id}
            onCancel={queuedMessages.cancelMessage}
            onDismissError={queuedMessages.dismissError}
            onRestoreDraft={insertThreadComposerDraft}
            onSteer={queuedMessages.steerMessage}
            pendingActionByMessageId={queuedMessages.pendingActionByMessageId}
            showTargetAgents={parentRoom.data?.kind !== "direct"}
          />
          <OutboxReview
            privacy={privacy}
            delivery={conversation.delivery}
            composer={composerRef}
            draftScope={draftScope}
          />
          {conversation.delivery.quoteExpired && (
            <QuoteExpiredNotice
              onDismiss={conversation.delivery.dismissQuoteNotice}
            />
          )}
          {privacy.banner}
          {participating &&
          !parentRoom.data?.archived_at &&
          runtimeSlash.notice ? (
            <RuntimeSlashNoticeBanner
              notice={runtimeSlash.notice}
              onConfirmFreshChat={runtimeSlash.confirmFreshChat}
              onDismiss={runtimeSlash.dismissNotice}
            />
          ) : null}
          <MessageComposer
            onHasFilesChange={setThreadFiles}
            agentWorking={threadAgentWorking}
            ariaLabel={t(chatMessages.replyInThread)}
            attachmentDraftKey={
              threadRoomId
                ? `${accountId}:${tenantId}:${threadRoomId}`
                : undefined
            }
            attachmentEnabled={Boolean(threadRoomId)}
            composerHeaderAddon={
              showActiveGoalBar ? (
                <ActiveGoalBar
                  activeGoal={activeGoalState.activeGoal}
                  errorNotice={activeGoalState.errorNotice}
                  forceStopEscalated={activeGoalState.forceStopEscalated}
                  forceStopPending={activeGoalState.forceStopPending}
                  onDismissError={activeGoalState.dismissErrorNotice}
                  onDismissTerminal={activeGoalState.dismissTerminalState}
                  onForceStop={activeGoalState.requestForceStop}
                  onSoftCancel={activeGoalState.requestSoftCancel}
                  showForceStop={activeGoalState.showForceStop}
                  softCancelPending={activeGoalState.softCancelPending}
                />
              ) : undefined
            }
            directAgent={directAgentPeer}
            disabled={!threadRoomId}
            // Threads skip even Another Me and the root author unless they are
            // mentioned, so a collaboration Thread keeps the warning.
            hasAgentMembers={shouldWarnNoAgentMentionInThread({
              direct: parentRoom.data?.kind === "direct",
              mentionOptionKinds: mentionOptions.map((actor) => actor.kind),
            })}
            historyScope={draftScope}
            initialMentions={initialDraft.mentions}
            initialMentionTokens={initialDraft.mentionTokens}
            initialSkillReferences={initialDraft.skillReferences}
            initialValue={initialDraft.body}
            mentionComputerIdentities={agentComputerByActorId}
            mentionOptions={mentionOptions}
            modelSwitch={
              directAgentRegistration ? (
                <Suspense fallback={null}>
                  <DirectAgentModelSwitch
                    accountId={accountId}
                    busy={threadAgentWorking}
                    client={client}
                    currentActorId={currentActorId}
                    externalOpenNonce={modelSwitcherOpenNonce}
                    registration={directAgentRegistration}
                    roomId={threadRoomId ?? parentRoomId}
                    tenantId={tenantId}
                  />
                </Suspense>
              ) : undefined
            }
            onCancelAttachment={conversation.delivery.cancelAttachment}
            onDraftStateChange={(draft) => {
              setThreadDraft(
                Boolean(draft.body.trim() || draft.documentContexts.length),
              );
              const stored = readRoomComposerDraft(draftScope);
              writeRoomComposerDraft(draftScope, {
                ...draft,
                inlineQuotes: stored.inlineQuotes,
                contextMessages: stored.contextMessages,
                voiceMaterials: stored.voiceMaterials,
              });
            }}
            onManageSkills={openManageSkills}
            onSend={sendReply}
            onSkillSelected={handleSkillSelected}
            onStageAttachment={conversation.delivery.stageAttachment}
            placeholder={
              threadRoomId
                ? t(chatMessages.replyInThisThread)
                : threadOpenError
                  ? t(chatMessages.threadCouldNotBeOpened)
                  : t(chatMessages.openingThread)
            }
            recentSkillKeys={recentSkillKeys}
            ref={composerRef}
            skillOptions={threadSkillOptions}
            slashCommands={runtimeSlash.slashCommands}
            slashSectionLabel={t(
              localJuryEntryMessages.slashSectionRoomActions,
            )}
          />
        </ThreadReplyDock>
      </aside>
    </MediaAnnotationHost>
  );
}

function ThreadReplyDock({
  children,
  dock,
  filePreviewError,
  outboxError,
  parentRoom,
  parentRoomIsOwner = false,
}: PropsWithChildren<{
  /** Present once the Thread Room exists. */
  dock?: ComponentProps<typeof AgentStreamingStatusDock>;
  filePreviewError?: string;
  outboxError?: string;
  parentRoom?: TeamHubRoom;
  parentRoomIsOwner?: boolean;
}>) {
  const [dismissedOutboxError, setDismissedOutboxError] = useState<
    string | undefined
  >();
  if (!outboxError && dismissedOutboxError !== undefined) {
    setDismissedOutboxError(undefined);
  }
  if (parentRoom?.participation === "left") {
    return filePreviewError ? (
      <p className="px-3 pb-2 text-xs text-app-danger" role="alert">
        {filePreviewError}
      </p>
    ) : null;
  }
  if (parentRoom?.archived_at) {
    const isActiveSideChat = Boolean(
      parentRoom.side_chat_of_room_id &&
      parentRoom.direct_peer_active !== false,
    );
    return (
      <>
        {filePreviewError ? (
          <p className="px-3 pb-1 text-xs text-app-danger" role="alert">
            {filePreviewError}
          </p>
        ) : null}
        <RoomArchivedBanner
          compact
          owner={parentRoomIsOwner && !isActiveSideChat}
          room={parentRoom}
        />
      </>
    );
  }
  return (
    <div className="room-composer-dock shrink-0 px-3">
      {filePreviewError ? (
        <p className="mb-2 text-xs text-app-danger" role="alert">
          {filePreviewError}
        </p>
      ) : null}
      {outboxError && dismissedOutboxError !== outboxError ? (
        <ChatComposerNotice
          onDismiss={() => setDismissedOutboxError(outboxError)}
          role="alert"
          tone="danger"
        >
          {outboxError}
        </ChatComposerNotice>
      ) : null}
      {dock ? <AgentStreamingStatusDock {...dock} /> : null}
      {children}
    </div>
  );
}

/** Opens the Thread Room on first view and follows its Room Events. */
function useThreadRoom(
  rootMessage: TeamHubMessage,
  participating: boolean,
  tenantId: string,
) {
  const { client, events } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [threadRoomId, setThreadRoomId] = useState(rootMessage.thread?.room_id);
  const [threadOpenError, setThreadOpenError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const projection = useMemo(
    () =>
      threadRoomId
        ? createRoomProjection({
            initialRoomSeq: 0,
            messages: client,
            queryClient,
            roomId: threadRoomId,
            tenantId,
          })
        : null,
    [client, queryClient, tenantId, threadRoomId],
  );

  useEffect(() => {
    if (threadRoomId || !participating) return;
    let cancelled = false;
    void teamHubData(
      client.api.POST("/v0/rooms/{roomId}/messages/{messageId}/thread", {
        params: {
          path: { roomId: rootMessage.room_id, messageId: rootMessage.id },
        },
      }),
    )
      .then((result) => {
        if (!cancelled) {
          setThreadOpenError(null);
          setThreadRoomId(result.room.id);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setThreadOpenError(
            cause instanceof Error && cause.message.trim()
              ? cause.message
              : translate(chatMessages.couldNotOpenThisThread),
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    client,
    participating,
    retryCount,
    rootMessage.id,
    rootMessage.room_id,
    threadRoomId,
  ]);

  useEffect(() => {
    if (!threadRoomId || !projection || !participating) return;
    return events.subscribeRoom({
      applyEvent: (event) => projection.applyEvent(event),
      getLastAppliedRoomSeq: projection.getLastAppliedRoomSeq,
      onRoomInvalidated: () => undefined,
      onRoomResync: (roomSeq) => projection.resync(roomSeq),
      roomId: threadRoomId,
    });
  }, [events, participating, projection, threadRoomId]);

  function retryOpenThread() {
    setThreadOpenError(null);
    setRetryCount((count) => count + 1);
  }

  return { retryOpenThread, threadOpenError, threadRoomId };
}

/** A Thread's cards belong to its replies, so they are decided in the Thread
 * Room. */
function useThreadCardDecision(
  threadRoomId: string | undefined,
  tenantId: string,
) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const controller = useMemo(
    () =>
      threadRoomId
        ? createRoomCardDecisionController({
            client,
            onResolved: (message) =>
              replaceLoadedRoomMessage(
                queryClient,
                tenantId,
                threadRoomId,
                message,
              ),
            roomId: threadRoomId,
            tenantId,
          })
        : undefined,
    [client, queryClient, tenantId, threadRoomId],
  );

  return async (decision: RoomCardDecision) => {
    if (!controller)
      throw new Error(translate(chatMessages.threadStillOpening));
    await controller.decide(decision);
  };
}

/** Thread rows read the parent Room's actors, members, and Agents. */
function useThreadRowContext(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
  mentionOptions: TeamHubActorRef[],
) {
  const actors = useQuery(tenantActorsQueryOptions(client, tenantId)).data
    ?.items;
  const agents = useQuery(tenantAgentsQueryOptions(client, tenantId)).data
    ?.items;
  const members = useQuery(roomMembersQueryOptions(client, tenantId, roomId))
    .data?.items;
  return useMemo(
    () => ({
      actorDisplayNames: Object.fromEntries(
        (actors ?? []).map((actor) => [actor.id, actor.display_name]),
      ),
      actorKinds: Object.fromEntries(
        (actors ?? []).map((actor) => [actor.id, actor.kind]),
      ),
      agents: agents ?? [],
      members: members ?? [],
      memberIds: new Set((members ?? []).map((member) => member.actor.id)),
      mentionableIds: new Set(mentionOptions.map((actor) => actor.id)),
      ownerIds: new Set(
        (members ?? []).flatMap((member) =>
          member.role === "owner" ? [member.actor.id] : [],
        ),
      ),
      presentationActors: mergePresentationActors(
        (members ?? []).map((member) => member.actor),
        actors ?? [],
        mentionOptions,
      ),
      workspaceAgentIds: new Set(
        (agents ?? []).flatMap((agent) =>
          agent.visibility_scope === "workspace" ? [agent.actor.id] : [],
        ),
      ),
    }),
    [actors, agents, members, mentionOptions],
  );
}
