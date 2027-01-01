import {
  useComputerTarget,
  useDraftComputer,
} from "./target-computer/computer-target";
import { usePrivacyHold } from "../privacy-hold-lingerx/use-privacy-hold";
import { OutboxReview } from "../privacy-hold-lingerx/outbox-review";
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { Link } from "react-router";

import {
  evaluateAirlockAutoResumeGate,
  filterAirlockDecisionsForRoom,
  type AirlockAutoResumeResult,
  type AirlockManualContinueNotice,
} from "@/features/local-jury/airlock-decision-scope";
import { localJuryEntryMessages } from "@/features/local-jury/local-jury-entry.messages";
import type { ComposerPrivacyShieldStatus } from "@/features/local-jury/composer-privacy-shield";
import type { PrivacyChannelStatus } from "@/features/local-jury/privacy-channel";
import type { AirlockRedactionPreview } from "@/features/local-jury/redaction-preview";
import { useRoomAirlockReceiptAttribution } from "@/features/local-jury/use-room-airlock-receipts";
import type {
  AirlockDecisionReceipt,
  PendingAirlockDecision,
  PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import {
  readRecentSkillKeys,
  recordRecentSkillKey,
} from "@/features/skills/skill-recent-storage";
import { useRoomLocalSkillOptions } from "@/features/skills/skills-queries";
import { isRunWorking } from "@/features/teamhub/run-status";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { translate } from "@/i18n/language";
import { channelName } from "@/i18n/channel-name";
import { useT } from "@/i18n/use-translation";

import { BrandMark } from "@/components/ui/brand-mark";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { useRoomTeachTask } from "@/features/teach-task/teach-task-context-value";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { ReplyRhythmToggle } from "../interface-mode/reply-rhythm-toggle";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { modeMessages as m } from "../interface-mode/mode.messages";
import { modelPickerUxMessages } from "../members/model-picker-ux-lingerx/model-picker-ux-lingerx.messages";
import type {
  TeamHubActorRef,
  TeamHubRoomMember,
} from "@/features/teamhub/teamhub-types";
import { ChannelBrandIcon } from "../channel-icon";
import { anotherMeChannelsMessages } from "../side-chat/another-me-channels-lingerx/another-me-channels.messages";
import {
  channelDisplayName,
  channelSettingsHref,
  normalizeChannelProvider,
} from "../side-chat/another-me-channels-lingerx/channel-registry";
import { resolveChannelBannerPresentation } from "../side-chat/another-me-channels-lingerx/channel-room-header-breadcrumb";
import {
  useChannelRuntimeStatusMap,
  type ChannelVisualStatus,
} from "../side-chat/another-me-channels-lingerx/use-channel-runtime-status";
import { cn } from "@/lib/cn";
import { noopOpenPanelTab, useRoomOutletContext } from "../room-connectivity";
import {
  getLocalQueueAuthEpoch,
  hasStoredLocalQueue,
  localQueueScopeStorageKey,
  readRoomComposerDraft,
  resolveQueuedSubmissionRoute,
  writeRoomComposerDraft,
} from "../room-drafts";
import { roomDocumentsQueryKey, roomMessagesQueryKey } from "../room-queries";
import { useRoomComposeWarmup } from "../use-room-presence";
import { latestRuntimeUsageEvent } from "../runtime-status/runtime-presentation-events";
import {
  appendRecoveredDraftText,
  dismissRecoveredEditDraft,
  editRecoveryScopeKey,
  getRecoveredEditDraft,
  registerActiveEditComposerContext,
  setRecoveredEditDraftStatus,
  subscribeRecoveredEditDraft,
} from "./edit-recovery-lingerx/edit-target-recovery-store";
import {
  consumePendingVerificationFollowUp,
  getPendingVerificationFollowUp,
  subscribePendingVerificationFollowUp,
} from "../verification-rollup-lingerx/verification-rollup-followup-store";
import { ChatComposerNotice, ChatNoticeRetryButton } from "./chat-notice-bar";
import {
  arbitrateComposerEave,
  type ComposerEaveWinner,
} from "./composer-arbiter-lingerx/composer-eave-arbiter";
import { ComposerEaveStrip } from "./composer-arbiter-lingerx/composer-eave-strip";
import { composerArbiterMessages } from "./composer-arbiter-lingerx/composer-arbiter-lingerx.messages";
import {
  ComposerActiveSelectionChips,
  ComposerPlusMenuLingerx,
} from "./composer-plus-menu-lingerx";
import { MessageComposer, type MessageComposition } from "./message-composer";
import {
  skillOptionRecentKey,
  type MessageDocumentOption,
  type MessageSkillOption,
} from "./message-composer-references";
import { ActiveGoalBar } from "./runtime-slash-lingerx/active-goal-bar";
import { RuntimeSlashNoticeBanner } from "./runtime-slash-lingerx/runtime-slash-notice-banner";
import { useActiveGoalState } from "./runtime-slash-lingerx/use-active-goal-state";
import { useRoomRuntimeSlashCommands } from "./runtime-slash-lingerx/use-room-runtime-slash-commands";
import { draftQuoteIds } from "./retracted-quote-lingerx/quotes";
import { QuoteExpiredNotice } from "./retracted-quote-lingerx/notice";
import { RoomChatComposerNotices } from "./room-chat-composer-notices";
import { useRoomLocalComputersQuery } from "./use-room-local-computers-query";
import {
  highRiskSendBlockMessage,
  highRiskSendErrorMessage,
  shouldMountModelRecoverySlot,
  useHighRiskSendNotice,
} from "./high-risk-send-notice";
import { RoomExecutionDock } from "./message-timeline";

const LazyRoomArchivedBanner = lazy(async () => ({
  default: (await import("../room-archived-banner")).RoomArchivedBanner,
}));
import { QueuedMessagesBar } from "./queued-messages-bar";
import { useRoomQueuedMessages } from "./use-room-queued-messages";
import { roomOffersVoiceMaterials } from "./voice-mode/voice-materials-context";
import { RoomComposerDock } from "./room-composer-dock";
import { composerMessages } from "./composer.messages";
import { findTimelineMessageElement } from "./use-room-timeline-scroll";
import type { RoomChatData } from "./use-room-chat-data";
import type { RoomChatConversationState } from "./use-room-chat-conversation-state";
import {
  hasAnsweredFileRequest,
  hasCurrentRunFailure,
} from "./answered-file-request";
import type { RoomChatTimelineActions } from "./use-room-chat-timeline-actions";

const MeetingRoutine = lazy(async () => ({
  default: (await import("../interface-mode/meeting-routine")).MeetingRoutine,
}));
const CorrectionRuleCard = lazy(async () => ({
  default: (await import("@/features/memory-governance/correction-rule-card"))
    .CorrectionRuleCard,
}));
const ModelSetup = lazy(async () => ({
  default: (await import("../interface-mode/model-setup")).ModelSetup,
}));
const SimpleModeCheckupNotice = lazy(() =>
  import("@/features/local-models/health-checkup/checkup-global-surfaces").then(
    (mod) => ({ default: mod.SimpleModeCheckupNotice }),
  ),
);
const SimpleHomeActionDesk = lazy(() =>
  import("@/features/action-home/action-home-hosts").then((mod) => ({
    default: mod.SimpleHomeActionDesk,
  })),
);
const StarterCards = lazy(async () => ({
  default: (await import("@/features/onboarding-lx/starter-cards"))
    .StarterCards,
}));
const DirectAgentModelSwitch = lazy(async () => ({
  default: (await import("./direct-agent-model-switch")).DirectAgentModelSwitch,
}));
const loadModelRecoverySlot = () =>
  import("./model-recovery-lingerx/model-recovery-composer-slot");
const ModelRecoveryComposerSlot = lazy(async () => ({
  default: (await loadModelRecoverySlot()).ModelRecoveryComposerSlot,
}));
const RecoveredEditDraftBanner = lazy(async () => ({
  default: (await import("./edit-recovery-lingerx/recovered-edit-draft-banner"))
    .RecoveredEditDraftBanner,
}));

const ComposerNetwork = lazy(
  () => import("@/features/system-monitor/composer-network"),
);
const ComposerContextGauge = lazy(async () => ({
  default: (await import("./composer-context-gauge")).ComposerContextGauge,
}));

const ComposerPrivacyShield = lazy(async () => ({
  default: (await import("@/features/local-jury/composer-privacy-shield"))
    .ComposerPrivacyShield,
}));

const ComposerLiveAirlockBar = lazy(async () => ({
  default: (await import("@/features/local-jury/composer-privacy-shield"))
    .ComposerLiveAirlockBar,
}));

const RoomSharing = lazy(() => import("../privacy-hold-lingerx/share-review"));
const ComposerHighRiskSendGuard = lazy(async () => ({
  default: (await import("@/features/local-jury/airlock-room-feedback"))
    .ComposerHighRiskSendGuard,
}));

const RoomAirlockDecisionBanner = lazy(async () => ({
  default: (await import("@/features/local-jury/airlock-room-feedback"))
    .RoomAirlockDecisionBanner,
}));

const AirlockManualContinueBanner = lazy(async () => ({
  default: (await import("@/features/local-jury/airlock-room-feedback"))
    .AirlockManualContinueBanner,
}));

const JuryComposerDialog = lazy(async () => ({
  default: (await import("@/features/local-jury/jury-composer-dialog"))
    .JuryComposerDialog,
}));

const EMPTY_DOCUMENT_OPTIONS: MessageDocumentOption[] = [];
const EMPTY_BUSY_AGENT_IDS: string[] = [];

/**
 * Whether a collaboration Room has at least one Agent a mention can wake.
 * Another Me wakes on every unmentioned message, and an Agent missing from
 * the directory or offline is not offered by `@`, so neither warns.
 */
export function shouldWarnNoAgentMention(input: {
  agentDirectoryReady: boolean;
  direct: boolean;
  memberAgentTypes: readonly (string | undefined)[];
  mentionOptionKinds: readonly string[];
}): boolean {
  return (
    !input.direct &&
    input.agentDirectoryReady &&
    !input.memberAgentTypes.includes("anotherme") &&
    input.mentionOptionKinds.includes("agent")
  );
}

/**
 * A collaboration Thread also skips even Another Me and the root author unless
 * they are mentioned, so a mentionable Agent is enough to warn there.
 */
export function shouldWarnNoAgentMentionInThread(input: {
  direct: boolean;
  mentionOptionKinds: readonly string[];
}): boolean {
  return !input.direct && input.mentionOptionKinds.includes("agent");
}

/**
 * Whether an unmentioned message in this Room wakes a single known Agent,
 * qualifying a cold Room for compose prefix warm-up.
 */
export function hasSingleWakeableAgentForCompose(input: {
  agentDirectoryReady: boolean;
  direct: boolean;
  directPeerKind?: string;
  memberAgentTypes: readonly (string | undefined)[];
}): boolean {
  if (input.direct) return input.directPeerKind === "agent";
  return (
    input.agentDirectoryReady &&
    input.memberAgentTypes.length === 1 &&
    input.memberAgentTypes[0] === "anotherme"
  );
}

/** Resolves the target Agent whose right-drawer `Skills` tab should open in a Room. */
export function resolveRoomSkillsDrawerAgent(input: {
  readonly directAgentPeer?: TeamHubActorRef;
  readonly roomMembers: readonly Pick<TeamHubRoomMember, "actor">[];
  readonly scopedAgent?: TeamHubActorRef | null;
}): TeamHubActorRef | undefined {
  if (input.scopedAgent?.kind === "agent") return input.scopedAgent;
  if (input.directAgentPeer?.kind === "agent") return input.directAgentPeer;
  const roomAgents = input.roomMembers
    .map((member) => member.actor)
    .filter((actor) => actor.kind === "agent");
  return roomAgents.length === 1 ? roomAgents[0] : undefined;
}

interface RoomChatComposerSectionProps {
  initialChat?: boolean;
  onStarterAvailabilityChange: (available: boolean) => void;
  actions: RoomChatTimelineActions;
  data: RoomChatData;
  state: RoomChatConversationState;
}

/** The Room's main composer, or the rejoin banner once the user has left. */
export function RoomChatComposerSection({
  initialChat,
  onStarterAvailabilityChange,
  actions,
  data,
  state,
}: RoomChatComposerSectionProps) {
  const t = useT();
  const mode = useInterfaceMode();
  const completed = mode?.completed;
  const routinesEnabled = useCoreModuleEnabled("routines-proactive");
  const [hasFiles, setHasFiles] = useState(false);
  const {
    onRequestRestoreHelper,
    openBtwCabin,
    openPanelTab,
    reportMainRunSteerable,
    status,
  } = useRoomOutletContext();
  const {
    client,
    draftDocumentIssues,
    members,
    navigate,
    navigation,
    onDocumentQueryChange,
    onLoadMoreDocuments,
    queryClient,
    room,
    roomDocuments,
    roomId,
    shareableDocuments,
    tenantId,
  } = data;
  const {
    admittableAgentIds,
    agentAvailability,
    agentComputerByActorId,
    agentDirectory,
    agentStreaming,
    backgroundTasks,
    currentActorId,
    delivery,
    dock,
    dockVisible,
    documentOptions,
    draftScope,
    initialDraft,
    interactions,
    memberMentionOptions,
    mentionOptions,
    orderedMessages,
    reserveDockSlot,
    roomNamesById,
    skillOptions,
    updateVoiceLiveDraft,
  } = state;
  const {
    actorDisplayNames,
    directAgentRegistration,
    directPeerState,
    focusComposerOnEntry,
    openActorProfile,
    sendMessage,
  } = actions;
  const roomMemberIds = useMemo(
    () => new Set(members.items.map((member) => member.actor.id)),
    [members.items],
  );
  const peekSuppressed = dockVisible || backgroundTasks.length > 0;
  const directAgentPeer =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? room.direct_peer
      : undefined;
  const busyAgentIdsList: string[] = [];
  let activeSteerableRun: (typeof agentStreaming.runStatuses)[number] | null =
    null;
  for (const runStatus of agentStreaming.runStatuses) {
    if (isRunWorking(runStatus)) {
      busyAgentIdsList.push(runStatus.agent.id);
      if (!activeSteerableRun && !runStatus.queued) {
        activeSteerableRun = runStatus;
      }
    }
  }
  const busyAgentIdsKey = busyAgentIdsList.join("\0");
  const busyAgentIds = useMemo(
    () =>
      busyAgentIdsKey ? busyAgentIdsKey.split("\0") : EMPTY_BUSY_AGENT_IDS,
    [busyAgentIdsKey],
  );
  const agentWorking = busyAgentIds.length > 0;
  const targetContextAgentId = directAgentRegistration?.actor.id;
  const liveContextUsage = useMemo(() => {
    const eventsByRunStatus = dock.runtimePresentationEventsByRunStatusId;
    if (!eventsByRunStatus) return undefined;
    const candidates = agentStreaming.runStatuses.filter((runStatus) =>
      targetContextAgentId
        ? runStatus.agent.id === targetContextAgentId
        : isRunWorking(runStatus),
    );
    const activeCandidate =
      candidates.find((runStatus) => isRunWorking(runStatus)) ??
      candidates.at(-1);
    if (!activeCandidate) return undefined;
    return latestRuntimeUsageEvent(eventsByRunStatus[activeCandidate.id]);
  }, [
    agentStreaming.runStatuses,
    dock.runtimePresentationEventsByRunStatusId,
    targetContextAgentId,
  ]);
  const activeSteerableAgentId = activeSteerableRun?.agent.id ?? null;
  const activeSteerableAgentName =
    activeSteerableRun?.agent.display_name ?? null;
  useEffect(() => {
    reportMainRunSteerable?.(
      activeSteerableAgentId && activeSteerableAgentName
        ? {
            agentId: activeSteerableAgentId,
            agentName: activeSteerableAgentName,
          }
        : null,
    );
  }, [
    activeSteerableAgentId,
    activeSteerableAgentName,
    reportMainRunSteerable,
  ]);
  useEffect(() => {
    return () => {
      reportMainRunSteerable?.(null);
    };
  }, [reportMainRunSteerable]);
  const isRoomOwner = useMemo(
    () =>
      Boolean(currentActorId) &&
      members.items.some(
        (member) =>
          member.actor.id === currentActorId && member.role === "owner",
      ),
    [currentActorId, members.items],
  );
  const queuedMessages = useRoomQueuedMessages({
    draftScope,
    client,
    enabled:
      room.participation !== "left" && !room.archived_at && !room.channel,
    roomId,
    runStatuses: agentStreaming.runStatuses,
    tenantId,
  });
  const localQueueScope = useMemo(
    () => ({
      accountId: draftScope.accountId,
      roomId: room.side_chat_of_room_id ?? roomId,
      sideChatId: room.side_chat_of_room_id ? roomId : null,
      tenantId,
    }),
    [draftScope.accountId, room.side_chat_of_room_id, roomId, tenantId],
  );
  const localQueueEnqueueRef = useRef<
    | ((composition: MessageComposition) =>
        | { readonly ok: true }
        | {
            readonly ok: false;
            readonly reason:
              | "empty"
              | "invalid_scope"
              | "limit_exceeded"
              | "stale_epoch"
              | "storage_error";
          })
    | null
  >(null);
  const sharedModelSwitchInFlightRef = useRef(false);
  const [modelSwitcherOpenNonce, setModelSwitcherOpenNonce] = useState(0);
  const localQueueScopeKey = localQueueScopeStorageKey(localQueueScope);
  const latestQueueScopeKeyRef = useRef(localQueueScopeKey);
  useEffect(() => {
    latestQueueScopeKeyRef.current = localQueueScopeKey;
  }, [localQueueScopeKey]);
  const [queueActiveKey, setQueueActiveKey] = useState("");
  const hasLocalQueueItems = queueActiveKey === localQueueScopeKey;
  const handleHasLocalQueueItemsChange = useCallback(
    (hasItems: boolean) =>
      setQueueActiveKey(hasItems ? localQueueScopeKey : ""),
    [localQueueScopeKey],
  );
  const currentRunFailed = hasCurrentRunFailure(
    orderedMessages,
    agentStreaming.runStatuses,
    currentActorId,
    directAgentPeer?.id,
  );
  const latestRoomRun = agentStreaming.runStatuses.at(-1);
  // prettier-ignore
  const shouldMountRecovery = shouldMountModelRecoverySlot(draftScope.memoryOnly, hasLocalQueueItems, !draftScope.memoryOnly && hasStoredLocalQueue(localQueueScope), currentRunFailed, latestRoomRun?.status === "aborted" && !latestRoomRun.replied);
  const peekSuppressedWithQueue =
    peekSuppressed ||
    queuedMessages.visibleItems.length > 0 ||
    hasLocalQueueItems;
  const agentPeek = useMemo(
    () => ({
      busyAgentIds,
      directAgent: directAgentPeer,
      suppressed: peekSuppressedWithQueue,
    }),
    [busyAgentIds, directAgentPeer, peekSuppressedWithQueue],
  );
  const roomDocumentItems = roomDocuments.data?.items;
  const roomDocumentIds = useMemo(
    () => new Set(roomDocumentItems?.map((document) => document.id)),
    [roomDocumentItems],
  );
  const boundDocumentOptions = useMemo(
    () =>
      documentOptions.length > 0
        ? documentOptions.map((option) => ({
            ...option,
            requiresRoomBinding: !roomDocumentIds.has(option.documentId),
          }))
        : EMPTY_DOCUMENT_OPTIONS,
    [documentOptions, roomDocumentIds],
  );
  const offersVoiceMaterials = roomOffersVoiceMaterials(room);
  const directPeerName = room.direct_peer
    ? actorDisplayName(
        {
          display_name:
            actorDisplayNames[room.direct_peer.id] ??
            room.direct_peer.display_name,
          kind: room.direct_peer.kind,
        },
        t,
      )
    : undefined;
  const voiceRoomName =
    room.kind === "direct" ? (directPeerName ?? room.name) : room.name;
  const voiceModeTarget = useMemo(
    () =>
      !directPeerState.blockedPlugin && offersVoiceMaterials
        ? {
            accountId: draftScope.accountId,
            roomId,
            roomName: voiceRoomName,
            tenantId,
            ...(directAgentPeer ? { recipient: directAgentPeer } : {}),
          }
        : undefined,
    [
      directAgentPeer,
      directPeerState.blockedPlugin,
      draftScope.accountId,
      offersVoiceMaterials,
      roomId,
      tenantId,
      voiceRoomName,
    ],
  );
  const agentRegistrations = useMemo(
    () =>
      new Map(
        (agentDirectory.data?.items ?? []).map((agent) => [
          agent.actor.id,
          agent,
        ]),
      ),
    [agentDirectory.data?.items],
  );
  const targetComputerId = useDraftComputer(draftScope);
  const localComputers = useRoomLocalComputersQuery(
    client,
    tenantId,
    targetComputerId,
    room.direct_peer?.kind,
    members.items,
    mentionOptions,
  );
  const hasAgentMembers = shouldWarnNoAgentMention({
    agentDirectoryReady: agentDirectory.isSuccess,
    direct: room.kind === "direct",
    memberAgentTypes: members.items
      .filter((member) => member.actor.kind === "agent")
      .map((member) => agentRegistrations.get(member.actor.id)?.agent_type),
    mentionOptionKinds: memberMentionOptions.map((actor) => actor.kind),
  });
  const isGroupRoom =
    room.kind === "room" && !room.channel && !room.parent_room_id;
  const everyoneMentionEnabled =
    room.kind !== "direct" && !room.channel && room.side_chat_kind !== "btw";
  const groupMentionableAgentCount = memberMentionOptions.filter(
    (actor) => actor.kind === "agent",
  ).length;
  const memberAgentTypes = members.items
    .filter((member) => member.actor.kind === "agent")
    .map((member) => agentRegistrations.get(member.actor.id)?.agent_type);
  const composeWarmupEnabled =
    room.participation !== "left" &&
    !room.channel &&
    data.messages.data.pages.every((page) => page.items.length === 0) &&
    !state.linkedPresentedMessage &&
    !agentStreaming.runStatuses.some(isRunWorking) &&
    backgroundTasks.length === 0 &&
    hasSingleWakeableAgentForCompose({
      agentDirectoryReady: agentDirectory.isSuccess,
      direct: room.kind === "direct",
      directPeerKind: room.direct_peer?.kind,
      memberAgentTypes,
    });
  const { onUserDraftChange: onComposeWarmupDraftChange } =
    useRoomComposeWarmup({ client, roomId, enabled: composeWarmupEnabled });
  const [dismissedDocsErrorKey, setDismissedDocsErrorKey] = useState<
    number | undefined
  >();
  const [liveDraftBody, setLiveDraftBody] = useState(initialDraft.body);
  const deferredDraftBody = useDeferredValue(liveDraftBody);
  const draftThreadId =
    "threadId" in draftScope && typeof draftScope.threadId === "string"
      ? draftScope.threadId
      : "";
  const editRecoveryScope = useMemo(
    () => ({
      accountId: draftScope.accountId,
      roomId: draftScope.roomId,
      tenantId,
      threadId: draftThreadId,
    }),
    [draftScope.accountId, draftScope.roomId, draftThreadId, tenantId],
  );
  const editRecoveryScopeKeyValue = useMemo(
    () => editRecoveryScopeKey(editRecoveryScope),
    [editRecoveryScope],
  );
  const liveDraftByScopeRef = useRef<{ body: string; scopeKey: string }>({
    body: initialDraft.body,
    scopeKey: editRecoveryScopeKeyValue,
  });
  useLayoutEffect(() => {
    if (liveDraftByScopeRef.current.scopeKey !== editRecoveryScopeKeyValue) {
      liveDraftByScopeRef.current = {
        body: readRoomComposerDraft(draftScope).body,
        scopeKey: editRecoveryScopeKeyValue,
      };
    }
  }, [draftScope, editRecoveryScopeKeyValue]);
  const canComposeInRoom =
    room.participation !== "left" &&
    !room.channel &&
    !room.archived_at &&
    !room.direct_peer_archived &&
    !directPeerState.deleted &&
    !directPeerState.directoryUnavailable;

  useLayoutEffect(() => {
    return registerActiveEditComposerContext(
      editRecoveryScope,
      canComposeInRoom,
    );
  }, [canComposeInRoom, editRecoveryScope]);

  const subscribeEditRecovery = useCallback(
    (listener: () => void) =>
      subscribeRecoveredEditDraft(editRecoveryScope, listener),
    [editRecoveryScope],
  );
  const getEditRecoverySnapshot = useCallback(
    () => getRecoveredEditDraft(editRecoveryScope),
    [editRecoveryScope],
  );
  const recoveredEditEntry = useSyncExternalStore(
    subscribeEditRecovery,
    getEditRecoverySnapshot,
    getEditRecoverySnapshot,
  );

  const verificationFollowUpScope = useMemo(
    () => ({
      accountId: draftScope.accountId,
      roomId: draftScope.roomId,
      tenantId,
    }),
    [draftScope.accountId, draftScope.roomId, tenantId],
  );
  const subscribeVerificationFollowUp = useCallback(
    (listener: () => void) =>
      subscribePendingVerificationFollowUp(verificationFollowUpScope, listener),
    [verificationFollowUpScope],
  );
  const getVerificationFollowUpSnapshot = useCallback(
    () => getPendingVerificationFollowUp(verificationFollowUpScope),
    [verificationFollowUpScope],
  );
  const pendingVerificationFollowUp = useSyncExternalStore(
    subscribeVerificationFollowUp,
    getVerificationFollowUpSnapshot,
    getVerificationFollowUpSnapshot,
  );

  useEffect(() => {
    if (!pendingVerificationFollowUp || !canComposeInRoom) return;
    const consumed = consumePendingVerificationFollowUp(
      verificationFollowUpScope,
      pendingVerificationFollowUp.id,
    );
    if (!consumed) return;
    if (
      !interactions.selectedContextMessages.some(
        (item) => item.id === consumed.message.id,
      )
    ) {
      interactions.holdReply(consumed.message);
    }
    interactions.composerRef.current?.focus();
  }, [
    canComposeInRoom,
    interactions,
    pendingVerificationFollowUp,
    verificationFollowUpScope,
  ]);

  useEffect(() => {
    if (!recoveredEditEntry || recoveredEditEntry.status !== "pending") return;
    const stored = readRoomComposerDraft(draftScope);
    const liveBody =
      liveDraftByScopeRef.current.scopeKey === editRecoveryScopeKeyValue
        ? liveDraftByScopeRef.current.body
        : stored.body;
    const effectiveDraftBody = liveBody.trim() ? liveBody : stored.body;

    if (canComposeInRoom && effectiveDraftBody.trim().length === 0) {
      const nextBody = recoveredEditEntry.editedText;
      liveDraftByScopeRef.current = {
        body: nextBody,
        scopeKey: editRecoveryScopeKeyValue,
      };
      setLiveDraftBody(nextBody);
      writeRoomComposerDraft(draftScope, {
        ...stored,
        body: nextBody,
      });
      interactions.composerRef.current?.replaceBody(nextBody);
      setRecoveredEditDraftStatus(
        editRecoveryScope,
        recoveredEditEntry.id,
        "auto_backfilled",
      );
    } else {
      setRecoveredEditDraftStatus(
        editRecoveryScope,
        recoveredEditEntry.id,
        "needs_action",
      );
    }
  }, [
    canComposeInRoom,
    draftScope,
    editRecoveryScope,
    editRecoveryScopeKeyValue,
    interactions.composerRef,
    recoveredEditEntry,
  ]);

  const handleAppendRecoveredEdit = useCallback(
    (recoveredText: string) => {
      if (!canComposeInRoom) return;
      const stored = readRoomComposerDraft(draftScope);
      const liveBody =
        liveDraftByScopeRef.current.scopeKey === editRecoveryScopeKeyValue
          ? liveDraftByScopeRef.current.body
          : stored.body;
      const baseBody = liveBody.trim() ? liveBody : stored.body;
      const nextBody = appendRecoveredDraftText(baseBody, recoveredText);
      liveDraftByScopeRef.current = {
        body: nextBody,
        scopeKey: editRecoveryScopeKeyValue,
      };
      setLiveDraftBody(nextBody);
      writeRoomComposerDraft(draftScope, {
        ...stored,
        body: nextBody,
      });
      interactions.composerRef.current?.replaceBody(nextBody);
      interactions.composerRef.current?.focus();
      dismissRecoveredEditDraft(editRecoveryScope);
    },
    [
      canComposeInRoom,
      draftScope,
      editRecoveryScope,
      editRecoveryScopeKeyValue,
      interactions.composerRef,
    ],
  );

  const handleDismissRecoveredEdit = useCallback(() => {
    dismissRecoveredEditDraft(editRecoveryScope);
  }, [editRecoveryScope]);

  const recoveredEditBanner =
    recoveredEditEntry && recoveredEditEntry.status !== "pending" ? (
      <Suspense fallback={null}>
        <RecoveredEditDraftBanner
          canCompose={canComposeInRoom}
          entry={recoveredEditEntry}
          onAppendToDraft={
            canComposeInRoom ? handleAppendRecoveredEdit : undefined
          }
          onDiscard={handleDismissRecoveredEdit}
          onDismissNotice={handleDismissRecoveredEdit}
        />
      </Suspense>
    ) : null;
  const [privacyOpenNonce, setPrivacyOpenNonce] = useState(0);
  const [privacyShieldStatus, setPrivacyShieldStatus] =
    useState<ComposerPrivacyShieldStatus>({
      available: false,
      attention: false,
      hasDanger: false,
      hasDirectDraftWarning: false,
      isDirect: false,
      isLocal: false,
      isPaused: false,
      isStrict: false,
      labelText: null,
    });
  const [dismissedEaveState, setDismissedEaveState] = useState<{
    readonly scopeKey: string;
    readonly tokens: readonly string[];
  }>(() => ({ scopeKey: localQueueScopeKey, tokens: [] }));
  const dismissedEaveTokens = useMemo(
    () =>
      dismissedEaveState.scopeKey === localQueueScopeKey
        ? new Set(dismissedEaveState.tokens)
        : new Set<string>(),
    [dismissedEaveState, localQueueScopeKey],
  );
  const handleDeferCurrentEave = useCallback(
    (winner: ComposerEaveWinner) => {
      if (!winner.deferrable) return;
      setDismissedEaveState((current) => {
        const base =
          current.scopeKey === localQueueScopeKey ? current.tokens : [];
        if (base.includes(winner.token)) return current;
        return {
          scopeKey: localQueueScopeKey,
          tokens: [...base, winner.token],
        };
      });
    },
    [localQueueScopeKey],
  );
  const [airlockOverview, setAirlockOverview] = useState<
    PrivacyRouterOverview | undefined
  >(undefined);
  const airlockOverviewRef = useRef<PrivacyRouterOverview | undefined>(
    undefined,
  );
  const [privacyChannel, setPrivacyChannel] = useState<PrivacyChannelStatus>({
    kind: "mixed",
  });
  const privacyChannelRef = useRef<PrivacyChannelStatus>({ kind: "mixed" });
  const draftCheckerRef = useRef<
    | ((
        body: string,
        channelOverride?: PrivacyChannelStatus,
      ) => AirlockRedactionPreview)
    | null
  >(null);
  const [pendingHighRiskSend, setPendingHighRiskSend] = useState<{
    readonly bypassLocalQueueRouting?: boolean;
    readonly composition: MessageComposition;
    readonly confirmStillValid?: () => boolean;
    readonly preview: AirlockRedactionPreview;
    readonly channel: PrivacyChannelStatus;
    readonly clearComposerDraft?: boolean;
  } | null>(null);
  const highRiskSend = useHighRiskSendNotice(localQueueScopeKey);
  useEffect(() => {
    setPendingHighRiskSend(null);
  }, [localQueueScopeKey]);
  const handleOverviewSync = useCallback(
    (next: PrivacyRouterOverview | undefined) => {
      airlockOverviewRef.current = next;
      setAirlockOverview(next);
    },
    [],
  );
  const handleChannelSync = useCallback((next: PrivacyChannelStatus) => {
    privacyChannelRef.current = next;
    setPrivacyChannel(next);
  }, []);
  const handleDraftCheckerSync = useCallback(
    (
      checker:
        | ((
            body: string,
            channelOverride?: PrivacyChannelStatus,
          ) => AirlockRedactionPreview)
        | null,
    ) => {
      draftCheckerRef.current = checker;
    },
    [],
  );
  const handleReplaceDraftBody = useCallback(
    (nextBody: string) => {
      setPendingHighRiskSend(null);
      liveDraftByScopeRef.current = {
        body: nextBody,
        scopeKey: editRecoveryScopeKeyValue,
      };
      interactions.composerRef.current?.replaceBody(nextBody);
    },
    [editRecoveryScopeKeyValue, interactions.composerRef],
  );

  useRoomAirlockReceiptAttribution({
    agentWorking,
    orderedMessages,
    recentEvents: airlockOverview?.recent_events,
    roomId,
  });
  const localJuryEnabled = useExperimentalFeature("local-jury");
  const [juryDialogState, setJuryDialogState] = useState<{
    readonly open: boolean;
    readonly seedTopic: string;
  }>({ open: false, seedTopic: "" });

  const openJuryDialog = useCallback((seedTopic?: string) => {
    setJuryDialogState({ open: true, seedTopic: seedTopic ?? "" });
  }, []);

  const openManageSkills = useCallback(
    (scopedAgent?: TeamHubActorRef | null) => {
      const targetAgent = resolveRoomSkillsDrawerAgent({
        directAgentPeer,
        roomMembers: members.items,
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
      members.items,
      navigate,
      navigation,
      openPanelTab,
      tenantId,
    ],
  );

  const openTeachTaskFromComposer = useRoomTeachTask(
    roomId,
    directAgentPeer?.id,
  );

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

  const localSkillOptions = useRoomLocalSkillOptions({
    agents: agentDirectory.data?.items ?? [],
    client,
    computers: localComputers.data?.items ?? [],
    enabled: room.participation !== "left" && !room.archived_at,
    members: members.items,
    tenantId,
  });

  const combinedSkillOptions = useMemo(
    () =>
      localSkillOptions.length > 0
        ? [...skillOptions, ...localSkillOptions]
        : skillOptions,
    [localSkillOptions, skillOptions],
  );

  const focusComposerFromSlash = useCallback(() => {
    interactions.composerRef.current?.focus();
  }, [interactions.composerRef]);
  const openModelSwitcherFromSlash = useCallback(() => {
    setModelSwitcherOpenNonce((n) => n + 1);
  }, []);
  const runtimeSlash = useRoomRuntimeSlashCommands({
    activeSteerableAgentId,
    agentRegistrations,
    agentWorking,
    client,
    currentActorId,
    directAgentRegistration,
    focusComposer: focusComposerFromSlash,
    localComputers: localComputers.data?.items,
    localJuryEnabled,
    navigate,
    openBtwCabin,
    openJuryDialog,
    openManageSkills,
    openModelSwitcher: openModelSwitcherFromSlash,
    openTeachTaskFromComposer,
    queryClient,
    room,
    roomId,
    roomMembers: members.items,
    simpleMode: Boolean(mode?.simple),
    tenantId,
  });
  const slashCommands = runtimeSlash.slashCommands;

  const [hasDocuments, setHasDocuments] = useState(
    Boolean(initialDraft.documentContexts?.length),
  );
  const [hasBlockQuote, setHasBlockQuote] = useState(
    Boolean(initialDraft.blockQuote),
  );
  useEffect(() => {
    setHasBlockQuote(Boolean(initialDraft.blockQuote));
  }, [initialDraft.blockQuote]);
  const privacy = usePrivacyHold({
    accountId: draftScope.accountId,
    tenantId,
    roomId,
    sideChatId: localQueueScope.sideChatId,
    actorId: currentActorId,
    enabled: room.kind !== "direct" && !room.channel,
    members: members.items,
    hasDraft: Boolean(
      liveDraftBody.trim() ||
      hasFiles ||
      hasDocuments ||
      hasBlockQuote ||
      (pendingHighRiskSend &&
        !pendingHighRiskSend.composition.validateQueuedSend) ||
      interactions.selectedContextMessages.length,
    ),
    composer: interactions.composerRef,
    onDismiss: (action) => {
      setPendingHighRiskSend(null);
      if (action === "cancel")
        interactions.clearContext(
          interactions.selectedContextMessages.map((message) => message.id),
        );
    },
  });
  const activeGoalState = useActiveGoalState({
    cancelRoomRun: dock.cancelRoomRun,
    client,
    expectedMembership: privacy.audience,
    roomId,
    roomKind: room.kind === "direct" ? "direct" : "room",
    runStatuses: agentStreaming.runStatuses,
    tenantId,
  });
  const showActiveGoalBar = Boolean(
    activeGoalState.activeGoal || activeGoalState.errorNotice,
  );
  const showLiveAirlockBar = Boolean(
    airlockOverview &&
    privacyChannel.kind !== "local" &&
    (privacyChannel.kind === "direct" ||
      airlockOverview.policy?.mode !== "off") &&
    deferredDraftBody.length > 0 &&
    (privacyShieldStatus.hasDanger ||
      privacyShieldStatus.hasDirectDraftWarning ||
      Boolean(
        draftCheckerRef.current &&
        (() => {
          const preview = draftCheckerRef.current(
            deferredDraftBody,
            privacyChannel,
          );
          return preview.blockedCount > 0 || preview.totalMasked > 0;
        })(),
      )),
  );
  const commitSend = useCallback(
    (composition: MessageComposition) => {
      window.dispatchEvent(new Event("linger:dl-sent"));
      const snapshotOverview = airlockOverviewRef.current;
      const snapshotChannel = privacyChannelRef.current;
      const originalBody = composition.body;
      const originalCommit = composition.onCommitted;
      const agents = new Set<string>();
      for (const mention of composition.mentions) {
        if (mention.kind === "agent") agents.add(mention.id);
      }
      const collaborative = agents.size > 1;
      const upstreamCommitted = (id: string, createdAt?: string) => {
        originalCommit?.(id, createdAt);
        if (collaborative) completed?.("collaboration", "message:" + id);
      };
      if (
        snapshotOverview &&
        snapshotOverview.policy?.mode !== "off" &&
        snapshotChannel.kind !== "local" &&
        snapshotChannel.kind !== "direct"
      ) {
        return sendMessage({
          ...composition,
          onCommitted: (messageId: string, createdAt?: string) => {
            upstreamCommitted(messageId, createdAt);
            void import("@/features/local-jury/composer-privacy-shield").then(
              ({ recordSentAirlockPreview }) => {
                recordSentAirlockPreview({
                  channel: snapshotChannel,
                  messageId,
                  roomId,
                  originalText: originalBody,
                  overview: snapshotOverview,
                });
              },
            );
          },
        });
      }
      return sendMessage(
        collaborative
          ? { ...composition, onCommitted: upstreamCommitted }
          : composition,
      );
    },
    [roomId, sendMessage, completed],
  );

  const deliverConfirmedComposition = useCallback(
    (composition: MessageComposition, bypassLocalQueueRouting?: boolean) => {
      if (bypassLocalQueueRouting) return commitSend(composition);
      const route = resolveQueuedSubmissionRoute(
        {
          ...composition,
          hasQuote: Boolean(
            composition.contextMessages?.length ||
            draftQuoteIds(readRoomComposerDraft(draftScope)).length,
          ),
        },
        !draftScope.memoryOnly &&
          (hasLocalQueueItems || hasStoredLocalQueue(localQueueScope, false)),
        draftScope.memoryOnly,
      );
      if (route === "direct_send") return commitSend(composition);
      if (route === "block_mixed") {
        void loadModelRecoverySlot().then((mod) =>
          mod.notifyQueueMixedOrderBlocked(),
        );
        return false;
      }
      if (localQueueEnqueueRef.current) {
        if (!localQueueEnqueueRef.current(composition).ok) return false;
        setQueueActiveKey(localQueueScopeKey);
        return undefined;
      }
      const capturedAuthEpoch = getLocalQueueAuthEpoch();
      return loadModelRecoverySlot().then((mod) => {
        const ok = mod.enqueueDeferredLocalQueue({
          agentWorking,
          capturedAuthEpoch,
          capturedScopeKey: localQueueScopeKey,
          composition,
          directAgentId: directAgentPeer?.id,
          getLatestScopeKey: () => latestQueueScopeKeyRef.current,
          roomId,
          runStatuses: agentStreaming.runStatuses,
          scope: localQueueScope,
        });
        if (ok) setQueueActiveKey(localQueueScopeKey);
        return ok ? undefined : false;
      });
    },
    [
      agentStreaming.runStatuses,
      agentWorking,
      commitSend,
      draftScope,
      directAgentPeer?.id,
      hasLocalQueueItems,
      localQueueScope,
      localQueueScopeKey,
      roomId,
    ],
  );

  const sendGuardedMessage = useCallback(
    (
      composition: MessageComposition,
      options?: {
        readonly bypassLocalQueueRouting?: boolean;
        readonly clearComposerDraft?: boolean;
        readonly confirmStillValid?: () => boolean;
        readonly targetIsLocalOverride?: boolean;
        readonly targetRuntimeLabel?: string;
      },
    ) => {
      if (!privacy.allowed(composition.validateQueuedSend)) return false;
      if (privacy.audience)
        composition = { ...composition, expectedMembership: privacy.audience };
      const overview = airlockOverviewRef.current;
      const channel: PrivacyChannelStatus =
        options?.targetIsLocalOverride === false
          ? {
              kind: "direct",
              runtimeLabel: options.targetRuntimeLabel ?? "Cloud",
            }
          : options?.targetIsLocalOverride === true
            ? { kind: "local" }
            : privacyChannelRef.current;
      const checker = draftCheckerRef.current;
      if (
        checker &&
        channel.kind !== "local" &&
        (channel.kind === "direct" ||
          (overview && overview.policy?.mode !== "off")) &&
        composition.body.trim()
      ) {
        const preview = checker(composition.body, channel);
        if (preview.blockedCount > 0) {
          setPendingHighRiskSend({
            ...options,
            channel,
            clearComposerDraft: options?.clearComposerDraft === true,
            composition,
            preview,
          });
          return "blocked_high_risk" as const;
        }
      }
      setPendingHighRiskSend(null);
      return deliverConfirmedComposition(
        composition,
        options?.bypassLocalQueueRouting,
      );
    },
    [deliverConfirmedComposition, privacy],
  );

  const confirmHighRiskSend = async (masked: boolean) => {
    const pending = pendingHighRiskSend;
    if (!pending) return;
    if (!privacy.allowed(pending.composition.validateQueuedSend)) {
      setPendingHighRiskSend(null);
      return;
    }
    const blockedMessage = highRiskSendBlockMessage(
      computer.blocked,
      targetComputerId,
      pending.composition.targetComputerId,
      highRiskSend.language,
    );
    if (blockedMessage) {
      setPendingHighRiskSend(null);
      highRiskSend.setMessage(blockedMessage);
      return;
    }
    setPendingHighRiskSend(null);
    if (pending.confirmStillValid && !pending.confirmStillValid()) return;
    try {
      const result = await deliverConfirmedComposition(
        masked
          ? { ...pending.composition, body: pending.preview.redactedText }
          : pending.composition,
        pending.bypassLocalQueueRouting,
      );
      if (pending.clearComposerDraft === true && result !== false) {
        interactions.composerRef.current?.clearDraft();
      }
    } catch (error) {
      highRiskSend.setMessage(
        highRiskSendErrorMessage(error, highRiskSend.language),
      );
    }
  };

  const computer = useComputerTarget({
    scope: draftScope,
    id: targetComputerId,
    computers: localComputers.data?.items,
    unavailable: localComputers.isError,
    hasFiles,
    directComputerId: directAgentRegistration?.runtime.placement?.computer_id,
    onChange: () => setPendingHighRiskSend(null),
  });
  const handleSend = useCallback(
    (composition: MessageComposition) => {
      if (computer.blocked || !privacy.allowed()) return false;
      if (targetComputerId) composition = { ...composition, targetComputerId };
      const hasAttachmentsOrDocs =
        composition.files.length > 0 ||
        (composition.documentContexts?.length ?? 0) > 0;
      const slashDecision = runtimeSlash.resolveSubmission(
        composition.body,
        composition.mentions,
      );
      if (slashDecision.kind === "layer2_action" && !hasAttachmentsOrDocs) {
        if (targetComputerId) throw new Error(computer.commandError);
        setLiveDraftBody("");
        setPendingHighRiskSend(null);
        runtimeSlash.executeLayer2Action(
          slashDecision.command,
          slashDecision.remainder,
        );
        return;
      }
      if (
        slashDecision.kind === "layer3_unsupported" &&
        !hasAttachmentsOrDocs
      ) {
        setPendingHighRiskSend(null);
        runtimeSlash.showLayer3Guidance(
          slashDecision.command,
          slashDecision.guidanceCategory,
        );
        return false;
      }
      runtimeSlash.clearNotice();
      const nextComposition: MessageComposition =
        slashDecision.kind === "layer1_passthrough"
          ? {
              ...composition,
              runtimeDirectives: {
                runtime: slashDecision.runtime,
                commands: [...slashDecision.commands],
                ...(slashDecision.promptBody
                  ? { prompt_body: slashDecision.promptBody }
                  : {}),
              },
            }
          : composition;
      const outcome = sendGuardedMessage(nextComposition, {
        clearComposerDraft: true,
        confirmStillValid: interactions.composerRef.current?.confirmBlockQuote
          ? () =>
              interactions.composerRef.current?.confirmBlockQuote?.() === true
          : undefined,
      });
      return outcome === "blocked_high_risk" ? false : outcome;
    },
    [
      computer.blocked,
      computer.commandError,
      targetComputerId,
      interactions.composerRef,
      privacy,
      runtimeSlash,
      sendGuardedMessage,
    ],
  );

  const currentRoomIdRef = useRef(roomId);
  useEffect(() => {
    currentRoomIdRef.current = roomId;
  }, [roomId]);

  const [manualContinueNotice, setManualContinueNotice] = useState<
    (AirlockManualContinueNotice & { readonly shownInRoomId: string }) | null
  >(null);
  const handleManualContinueRequired = useCallback(
    (notice: AirlockManualContinueNotice) => {
      setManualContinueNotice({
        ...notice,
        shownInRoomId: currentRoomIdRef.current,
      });
    },
    [],
  );
  useEffect(() => {
    setManualContinueNotice((current) => {
      if (!current) return null;
      if (current.originRoomId && current.originRoomId === roomId) {
        return null;
      }
      if (current.shownInRoomId !== roomId) {
        return null;
      }
      return current;
    });
  }, [roomId]);

  const handleAutoResumeAfterDecision = useCallback(
    async (
      decision: PendingAirlockDecision,
      receipt: AirlockDecisionReceipt,
    ): Promise<AirlockAutoResumeResult> => {
      const initiatedRoomId = roomId;
      if (!privacy.allowed()) {
        return {
          resumed: false,
          originRoomId: receipt.origin_verified ? receipt.room_id : undefined,
        };
      }
      const resumableRunIds = new Set(
        agentStreaming.runStatuses
          .filter((run) => !isRunWorking(run) && Boolean(run.run_id))
          .map((run) => run.run_id),
      );
      const gate = evaluateAirlockAutoResumeGate({
        decision,
        receipt,
        initiatedRoomId,
        currentRoomId: currentRoomIdRef.current,
        resumableRunIds,
      });
      if (!gate.allowed || !dock.redeliverRoomRun) {
        return {
          resumed: false,
          originRoomId: gate.allowed ? gate.roomId : gate.originRoomId,
        };
      }
      try {
        const result = await dock.redeliverRoomRun(gate.runId);
        if (
          result.status === "redelivered" &&
          currentRoomIdRef.current === initiatedRoomId
        ) {
          return { resumed: true };
        }
      } catch {
        // Keep the existing fail-closed behavior when redelivery fails.
      }
      return {
        resumed: false,
        originRoomId: gate.roomId,
      };
    },
    [agentStreaming.runStatuses, dock, privacy, roomId],
  );
  if (!shareableDocuments.isError && dismissedDocsErrorKey !== undefined) {
    setDismissedDocsErrorKey(undefined);
  }
  const showShareableDocumentsError =
    shareableDocuments.isError &&
    dismissedDocsErrorKey !== shareableDocuments.errorUpdatedAt;

  const backgroundTaskControls = useMemo(
    () => ({
      client,
      roomId,
      roomNamesById,
      tenantId,
    }),
    [client, roomId, roomNamesById, tenantId],
  );

  const statusDock = (
    <RoomExecutionDock
      {...dock}
      backgroundTaskControls={backgroundTaskControls}
      backgroundTasks={backgroundTasks}
      liveRunControls={
        room.channel
          ? undefined
          : {
              client,
              onSendSteer: async (value) => {
                if (privacy.allowed())
                  await sendMessage({
                    ...value,
                    expectedMembership: privacy.audience,
                  });
              },
              roomId,
              roomKind: room.kind,
              tenantId,
            }
      }
    />
  );

  const isActiveSideChat = Boolean(
    room.side_chat_of_room_id && room.direct_peer_active !== false,
  );

  const target = directAgentPeer
    ? agentComputerByActorId.get(directAgentPeer.id)?.computer
    : undefined;
  const issue = directPeerState.runtimeIssue;
  const computerName =
    target?.displayName ??
    issue?.display_name ??
    localComputers.data?.items.find(
      (computer) =>
        computer.computer_id ===
        directAgentRegistration?.runtime.placement?.computer_id,
    )?.display_name;
  const needsModel =
    issue &&
    (issue.status === "authentication_required" ||
      issue.status === "not_installed");
  const hasSent =
    mode?.simple &&
    orderedMessages.some((message) => message.author.id === currentActorId);
  const last = orderedMessages.at(-1);
  const onboarding = useOptionalOnboardingLx();
  const registerOnboardingComposer = onboarding?.registerComposer;
  const recordOnboardingMilestone = onboarding?.recordMilestone;
  useEffect(() => {
    if (!registerOnboardingComposer) return;
    registerOnboardingComposer({
      fillAndFocus: (body) => {
        if (body !== undefined) {
          interactions.composerRef.current?.replaceBody(body);
        }
        interactions.composerRef.current?.focus();
      },
    });
    return () => registerOnboardingComposer(null);
  }, [interactions.composerRef, registerOnboardingComposer]);
  useEffect(() => {
    if (hasSent && recordOnboardingMilestone) {
      recordOnboardingMilestone("first_chat");
    }
  }, [hasSent, recordOnboardingMilestone]);
  const pendingAirlockDecisions = useMemo(
    () =>
      filterAirlockDecisionsForRoom(airlockOverview?.pending_decisions, roomId),
    [airlockOverview?.pending_decisions, roomId],
  );
  const manualContinueOriginRoomId =
    manualContinueNotice?.originRoomId &&
    manualContinueNotice.originRoomId !== roomId
      ? manualContinueNotice.originRoomId
      : undefined;
  const manualContinueOriginRoomName =
    manualContinueOriginRoomId &&
    roomNamesById &&
    Object.prototype.hasOwnProperty.call(
      roomNamesById,
      manualContinueOriginRoomId,
    )
      ? roomNamesById[manualContinueOriginRoomId]?.trim() || undefined
      : undefined;
  const busy = Boolean(
    status === "offline" ||
    status === "reconnecting" ||
    issue ||
    directPeerState.runtimeStatusUnavailable ||
    agentDirectory.isError ||
    showShareableDocumentsError ||
    pendingHighRiskSend ||
    pendingAirlockDecisions.length ||
    delivery.outboxError ||
    mode?.busy ||
    mode?.pending ||
    liveDraftBody ||
    hasFiles ||
    directPeerState.directoryUnavailable ||
    directPeerState.deleted ||
    queuedMessages.visibleItems.length ||
    hasLocalQueueItems ||
    agentWorking ||
    backgroundTasks.length ||
    dockVisible ||
    state.conversation.pendingMessages.length ||
    currentRunFailed,
  );
  // The empty timeline and composer share the same safe moment for starting a task.
  const canStart =
    !busy &&
    !room.channel &&
    !room.archived_at &&
    !room.direct_peer_archived &&
    room.participation !== "left";
  useEffect(() => {
    onStarterAvailabilityChange(canStart);
  }, [canStart, onStarterAvailabilityChange]);
  if (room.participation === "left") {
    return recoveredEditBanner ? (
      <div className="room-composer-dock shrink-0 px-3 py-2">
        {recoveredEditBanner}
      </div>
    ) : null;
  }
  if (room.channel) {
    return (
      <div className="shrink-0">
        {statusDock}
        {recoveredEditBanner ? (
          <div className="px-3 pt-2">{recoveredEditBanner}</div>
        ) : null}
        <RoomChannelViewOnlyBanner
          channel={room.channel}
          roomName={room.name}
          tenantId={tenantId}
        />
      </div>
    );
  }
  if (room.archived_at || room.direct_peer_archived) {
    return (
      <>
        {recoveredEditBanner ? (
          <div className="room-composer-dock shrink-0 px-3 pt-2">
            {recoveredEditBanner}
          </div>
        ) : null}
        <Suspense fallback={null}>
          <LazyRoomArchivedBanner
            onRestoreHelper={onRequestRestoreHelper}
            owner={isRoomOwner && !isActiveSideChat}
            room={room}
          />
        </Suspense>
      </>
    );
  }
  const offerRoutine =
    routinesEnabled &&
    !busy &&
    hasAnsweredFileRequest(
      orderedMessages,
      agentStreaming.runStatuses,
      currentActorId,
      directAgentPeer?.id,
    );
  const offerMode = Boolean(mode?.simple && (mode.reason || mode.invitation));
  const allowOtherSuggestions =
    !busy && !initialChat && !offerRoutine && orderedMessages.length > 0;
  const suggestionBusy =
    !allowOtherSuggestions || offerMode || last?.author.id === currentActorId;

  const hasHighRiskSendGuard = Boolean(
    pendingHighRiskSend &&
    (!privacy.held || pendingHighRiskSend.composition.validateQueuedSend),
  );
  const hasAirlockDecision = Boolean(
    airlockOverview &&
    airlockOverview.computer_id &&
    pendingAirlockDecisions.length > 0,
  );
  const hasPrivacyHold = Boolean(privacy.held);
  const hasQueuedMessages = Boolean(
    queuedMessages.visibleItems.length > 0 || queuedMessages.actionError,
  );
  const hasModelSetup = Boolean(
    mode?.simple &&
    issue &&
    needsModel &&
    directAgentRegistration?.created_by?.id === currentActorId,
  );
  const hasCorrectionRule = Boolean(
    directAgentPeer &&
    orderedMessages.length >= 2 &&
    allowOtherSuggestions &&
    !offerMode &&
    last?.author.id === currentActorId,
  );
  const hasMeetingRoutine = Boolean(
    directAgentPeer && routinesEnabled && mode && offerRoutine,
  );

  const eaveArbitration = arbitrateComposerEave(
    [
      { kind: "high_risk_send_guard", active: hasHighRiskSendGuard },
      {
        kind: "airlock_decision",
        active: hasAirlockDecision,
        token: pendingAirlockDecisions[0]?.decision_id,
      },
      { kind: "privacy_hold", active: hasPrivacyHold },
      { kind: "live_airlock_bar", active: showLiveAirlockBar },
      { kind: "high_risk_send_notice", active: Boolean(highRiskSend.message) },
      {
        kind: "airlock_manual_continue",
        active: Boolean(manualContinueNotice),
      },
      {
        kind: "queued_messages",
        active: hasQueuedMessages,
        token: `${queuedMessages.visibleItems.map((item) => item.message_id).join(",")}:${queuedMessages.actionError ?? ""}`,
      },
      {
        kind: "active_goal",
        active: showActiveGoalBar,
        token: `${activeGoalState.activeGoal?.runId ?? ""}:${activeGoalState.activeGoal?.status ?? ""}:${activeGoalState.errorNotice ?? ""}`,
      },
      { kind: "model_recovery", active: shouldMountRecovery },
      {
        kind: "recovered_edit_draft",
        active: Boolean(
          canComposeInRoom &&
          recoveredEditEntry &&
          recoveredEditEntry.status !== "pending",
        ),
        token: recoveredEditEntry?.id,
      },
      { kind: "target_computer_notice", active: Boolean(computer.notice) },
      {
        kind: "runtime_slash_notice",
        active: Boolean(canComposeInRoom && runtimeSlash.notice),
      },
      { kind: "quote_expired", active: Boolean(delivery.quoteExpired) },
      {
        kind: "shareable_documents_error",
        active: showShareableDocumentsError,
        token: String(shareableDocuments.errorUpdatedAt),
      },
      {
        kind: "agent_directory_error",
        active: agentDirectory.isError,
        token: String(agentDirectory.errorUpdatedAt),
      },
      { kind: "model_setup", active: hasModelSetup },
      { kind: "meeting_routine", active: hasMeetingRoutine },
    ],
    { dismissedTokens: dismissedEaveTokens },
  );
  const activeEave = eaveArbitration.activeEave;

  const renderActiveEaveContent = () => {
    if (!activeEave) return null;
    switch (activeEave.kind) {
      case "high_risk_send_guard":
        return pendingHighRiskSend ? (
          <Suspense fallback={null}>
            <ComposerHighRiskSendGuard
              channel={pendingHighRiskSend.channel}
              onEditDraft={() => {
                setPendingHighRiskSend(null);
                interactions.composerRef.current?.focus();
              }}
              onMaskAndSend={() => {
                void confirmHighRiskSend(true);
              }}
              onSendOriginal={() => {
                void confirmHighRiskSend(false);
              }}
              preview={pendingHighRiskSend.preview}
            />
          </Suspense>
        ) : null;
      case "airlock_decision":
        return airlockOverview?.computer_id ? (
          <Suspense fallback={null}>
            <RoomAirlockDecisionBanner
              computerId={airlockOverview.computer_id}
              currentRoomId={roomId}
              decisions={pendingAirlockDecisions}
              onAutoResume={handleAutoResumeAfterDecision}
              onManualContinueRequired={handleManualContinueRequired}
              tenantId={tenantId}
            />
          </Suspense>
        ) : null;
      case "privacy_hold":
        return (
          <>
            <OutboxReview
              privacy={privacy}
              delivery={delivery}
              composer={interactions.composerRef}
              draftScope={draftScope}
            />
            {privacy.banner}
          </>
        );
      case "live_airlock_bar":
        return airlockOverview ? (
          <Suspense fallback={null}>
            <ComposerLiveAirlockBar
              channel={privacyChannel}
              draftBody={deferredDraftBody}
              onMaskInDraft={handleReplaceDraftBody}
              overview={airlockOverview}
            />
          </Suspense>
        ) : null;
      case "high_risk_send_notice":
        return highRiskSend.notice;
      case "airlock_manual_continue":
        return manualContinueNotice ? (
          <Suspense fallback={null}>
            <AirlockManualContinueBanner
              onDismiss={() => setManualContinueNotice(null)}
              onNavigateToOriginRoom={
                manualContinueOriginRoomId && manualContinueOriginRoomName
                  ? () => {
                      setManualContinueNotice(null);
                      void navigate(
                        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(manualContinueOriginRoomId)}/chat`,
                      );
                    }
                  : undefined
              }
              originRoomName={manualContinueOriginRoomName}
            />
          </Suspense>
        ) : null;
      case "queued_messages":
        return (
          <QueuedMessagesBar
            actionError={queuedMessages.actionError}
            actorDisplayNames={actorDisplayNames}
            canManageAll={room.kind === "direct" || isRoomOwner}
            currentActorId={currentActorId}
            items={queuedMessages.visibleItems}
            onCancel={queuedMessages.cancelMessage}
            onDismissError={queuedMessages.dismissError}
            onSteer={queuedMessages.steerMessage}
            pendingActionByMessageId={queuedMessages.pendingActionByMessageId}
            showTargetAgents={room.kind !== "direct"}
          />
        );
      case "active_goal":
        return (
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
        );
      case "model_recovery":
        return (
          <Suspense fallback={null}>
            <ModelRecoveryComposerSlot
              actions={actions}
              agentWorking={agentWorking}
              computers={localComputers.data?.items}
              data={data}
              enqueueRef={localQueueEnqueueRef}
              onHasLocalQueueItemsChange={handleHasLocalQueueItemsChange}
              onNavigate={(href) => void navigate(href)}
              onOpenModelSwitcher={() =>
                setModelSwitcherOpenNonce((n) => n + 1)
              }
              onSendGuardedMessage={sendGuardedMessage}
              queueScope={localQueueScope}
              privacy={privacy}
              roomStatus={status}
              sharedUpdateInFlightRef={sharedModelSwitchInFlightRef}
              state={state}
            />
          </Suspense>
        );
      case "recovered_edit_draft":
        return recoveredEditBanner;
      case "target_computer_notice":
        return computer.notice;
      case "runtime_slash_notice":
        return runtimeSlash.notice ? (
          <RuntimeSlashNoticeBanner
            notice={runtimeSlash.notice}
            onConfirmFreshChat={runtimeSlash.confirmFreshChat}
            onDismiss={runtimeSlash.dismissNotice}
          />
        ) : null;
      case "quote_expired":
        return <QuoteExpiredNotice onDismiss={delivery.dismissQuoteNotice} />;
      case "shareable_documents_error":
        return (
          <ChatComposerNotice
            action={
              <ChatNoticeRetryButton
                onClick={() => void shareableDocuments.refetch()}
              />
            }
            onDismiss={() =>
              setDismissedDocsErrorKey(shareableDocuments.errorUpdatedAt)
            }
            role="alert"
            tone="danger"
          >
            {t(composerMessages.documentsOutsideRoomFailed)}
          </ChatComposerNotice>
        );
      case "agent_directory_error":
        return (
          <RoomChatComposerNotices
            agentDirectoryError={agentDirectory.isError}
            errorKey={agentDirectory.errorUpdatedAt}
            onRetryAgents={() =>
              void Promise.all([
                agentDirectory.refetch(),
                agentAvailability.refetch(),
              ])
            }
          />
        );
      case "model_setup":
        return issue ? (
          <Suspense fallback={null}>
            <ModelSetup
              computerId={issue.computer_id}
              computer={issue.display_name}
              tenantId={tenantId}
            />
          </Suspense>
        ) : null;
      case "meeting_routine":
        return directAgentPeer && mode ? (
          <Suspense fallback={null}>
            <MeetingRoutine
              key={JSON.stringify([draftScope.accountId, tenantId, roomId])}
              suggest={offerRoutine}
              onDismiss={() => interactions.composerRef.current?.focus()}
              busy={busy}
              accountId={draftScope.accountId}
              roomId={roomId}
              tenantId={tenantId}
              roomName={directPeerName || room.name}
              agent={directAgentPeer}
            />
          </Suspense>
        ) : null;
      default:
        return null;
    }
  };

  const activePrivacyChip = privacyShieldStatus.hasDanger
    ? {
        label:
          privacyShieldStatus.labelText ??
          t(composerArbiterMessages.privacyChipReview),
        onOpen: () => setPrivacyOpenNonce((n) => n + 1),
        tone: "danger" as const,
      }
    : privacyShieldStatus.hasDirectDraftWarning
      ? {
          label:
            privacyShieldStatus.labelText ??
            t(composerArbiterMessages.privacyChipDirect),
          onOpen: () => setPrivacyOpenNonce((n) => n + 1),
          tone: "warning" as const,
        }
      : privacyShieldStatus.isPaused
        ? {
            label: t(composerArbiterMessages.privacyChipPaused),
            onOpen: () => setPrivacyOpenNonce((n) => n + 1),
            tone: "warning" as const,
          }
        : privacyShieldStatus.isStrict
          ? {
              label: t(composerArbiterMessages.privacyChipStrict),
              onOpen: () => setPrivacyOpenNonce((n) => n + 1),
              tone: "success" as const,
            }
          : undefined;

  const activeTargetComputerChip = computer.id
    ? {
        blocked: computer.blocked,
        id: computer.id,
        label: computer.selected?.display_name ?? computer.copy.computer,
        onClear: () => computer.choose(undefined),
        shortId: computer.shortId || undefined,
      }
    : undefined;

  return (
    <>
      {!canComposeInRoom && recoveredEditBanner ? (
        <div className="room-composer-dock shrink-0 px-3 pt-2">
          {recoveredEditBanner}
        </div>
      ) : null}
      <RoomComposerDock
        onRetry={() =>
          Promise.all([agentDirectory.refetch(), agentAvailability.refetch()])
        }
        outboxError={delivery.outboxError}
        state={directPeerState}
      >
        {reserveDockSlot ? (
          // Keep the status-dock slot steady while dictation runs so starting and
          // finishing Agent Runs do not shift the timeline/composer boundary.
          <div className="min-h-8">{statusDock}</div>
        ) : (
          statusDock
        )}
        {mode?.simple && initialChat ? (
          <div className="mb-6 flex flex-col items-center gap-4">
            <BrandMark decorative className="size-11 rounded-xl shadow-sm" />
            <h2 className="text-center text-2xl font-medium tracking-tight">
              {t(m.start)}
            </h2>
          </div>
        ) : null}
        {/* Keep LocalQueueBar mounted invisibly when a higher-priority eave wins so queued prompt flushes remain live. */}
        {shouldMountRecovery && activeEave?.kind !== "model_recovery" ? (
          <div aria-hidden="true" className="hidden">
            <Suspense fallback={null}>
              <ModelRecoveryComposerSlot
                actions={actions}
                agentWorking={agentWorking}
                computers={localComputers.data?.items}
                data={data}
                enqueueRef={localQueueEnqueueRef}
                onHasLocalQueueItemsChange={handleHasLocalQueueItemsChange}
                onNavigate={(href) => void navigate(href)}
                onOpenModelSwitcher={() =>
                  setModelSwitcherOpenNonce((n) => n + 1)
                }
                onSendGuardedMessage={sendGuardedMessage}
                queueScope={localQueueScope}
                privacy={privacy}
                roomStatus={status}
                sharedUpdateInFlightRef={sharedModelSwitchInFlightRef}
                state={state}
              />
            </Suspense>
          </div>
        ) : null}
        {activeEave ? (
          <ComposerEaveStrip
            activeEave={activeEave}
            onDeferCurrent={handleDeferCurrentEave}
            queuedCount={eaveArbitration.queuedCount}
          >
            {renderActiveEaveContent()}
          </ComposerEaveStrip>
        ) : (
          /* Tier 5 self-gating suggestions mount only when no higher-priority eave is active. */
          <>
            {!mode?.simple && mode?.renderCrewProactiveCard?.(suggestionBusy)}
            {mode?.simple ? (
              <Suspense fallback={null}>
                <SimpleModeCheckupNotice
                  busy={suggestionBusy}
                  renderSuggestion={mode.renderCrewProactiveCard}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {hasCorrectionRule && directAgentPeer ? (
              <Suspense fallback={null}>
                <CorrectionRuleCard
                  currentActorId={currentActorId}
                  directAgent={directAgentRegistration}
                  hidden={false}
                  messages={orderedMessages}
                  roomId={roomId}
                  tenantId={tenantId}
                />
              </Suspense>
            ) : null}
            {room.supports_chat_sharing &&
            !room.archived_at &&
            !room.direct_peer_archived &&
            !privacy.held ? (
              <Suspense fallback={null}>
                <RoomSharing
                  key={localQueueScopeKey}
                  client={client}
                  accountId={draftScope.accountId}
                  tenantId={tenantId}
                  roomId={roomId}
                  text={
                    liveDraftBody.trim() ||
                    (last?.author.kind === "agent" && !last.card
                      ? last.raw_message
                      : "")
                  }
                />
              </Suspense>
            ) : null}
          </>
        )}
        <MessageComposer
          admittableAgentIds={admittableAgentIds}
          agentPeek={agentPeek}
          agentOptionsReady={agentDirectory.isSuccess}
          agentWorking={agentWorking}
          attachmentDraftKey={`${draftScope.accountId}:${tenantId}:${roomId}`}
          attachmentEnabled
          // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is focused on purpose because the user just opened this dialog or inline editor
          autoFocus={focusComposerOnEntry || Boolean(initialChat)}
          directAgent={directAgentPeer}
          documentOptions={boundDocumentOptions}
          documentOptionsReady={roomDocuments.isSuccess}
          draftDocumentIssues={draftDocumentIssues}
          key={JSON.stringify([draftScope.accountId, tenantId, roomId])}
          blockQuotes={
            interactions.stageBlockQuote && !room.side_chat_of_room_id
              ? {
                  initial: initialDraft.blockQuote,
                  expiredId: delivery.expiredQuoteId,
                  messages: orderedMessages,
                  onChange: (blockQuote) => {
                    setHasBlockQuote(Boolean(blockQuote));
                    setPendingHighRiskSend(null);
                    writeRoomComposerDraft(draftScope, {
                      ...readRoomComposerDraft(draftScope),
                      blockQuote,
                    });
                  },
                  onJump: (id) => {
                    const viewport = state.timeline.timelineElement;
                    const row =
                      viewport && findTimelineMessageElement(viewport, id);
                    row?.scrollIntoView({ block: "start" });
                    return Boolean(row);
                  },
                }
              : undefined
          }
          hasAgentMembers={hasAgentMembers}
          historyScope={draftScope}
          initialDocumentContexts={initialDraft.documentContexts}
          initialDocumentReferences={initialDraft.documentReferences}
          initialMentions={initialDraft.mentions}
          initialMentionTokens={initialDraft.mentionTokens}
          initialSkillReferences={initialDraft.skillReferences}
          initialValue={initialDraft.body}
          mentionComputerIdentities={agentComputerByActorId}
          mentionOptions={mentionOptions}
          onDocumentQueryChange={onDocumentQueryChange}
          onLoadMoreDocuments={onLoadMoreDocuments}
          roomMemberIds={roomMemberIds}
          onDraftStateChange={(draft) => {
            onComposeWarmupDraftChange(draft.body);
            liveDraftByScopeRef.current = {
              body: draft.body,
              scopeKey: editRecoveryScopeKeyValue,
            };
            setLiveDraftBody(draft.body);
            setHasDocuments(draft.documentContexts.length > 0);
            setPendingHighRiskSend((current) =>
              current && draft.body.trim() !== current.composition.body.trim()
                ? null
                : current,
            );
            const stored = readRoomComposerDraft(draftScope);
            writeRoomComposerDraft(draftScope, {
              ...draft,
              // Reply context and material selection own their own fields.
              targetComputerId: stored.targetComputerId,
              inlineQuotes: stored.inlineQuotes,
              blockQuote: stored.blockQuote,
              contextMessages: stored.contextMessages,
              voiceMaterials: stored.voiceMaterials,
            });
          }}
          composerActiveChips={
            activeTargetComputerChip || activePrivacyChip ? (
              <ComposerActiveSelectionChips
                privacyChip={activePrivacyChip}
                targetComputer={activeTargetComputerChip}
              />
            ) : undefined
          }
          renderPlusMenu={(plusCtx) => (
            <ComposerPlusMenuLingerx
              computer={
                computer.id || computer.computers.length > 0
                  ? {
                      automaticLabel: computer.copy.automatic,
                      items: computer.computers.map((item) => ({
                        id: item.computer_id,
                        label: item.display_name,
                        onSelect: () => computer.choose(item.computer_id),
                        online:
                          item.status === "online" && !item.upgrade_required,
                        selected: item.computer_id === computer.id,
                        shortId: item.computer_id.slice(-8),
                      })),
                      offlineLabel: computer.copy.offline,
                      onSelectAutomatic: () => computer.choose(undefined),
                      onlineLabel: computer.copy.online,
                      selectedId: computer.id,
                      selectedLabel: computer.selected?.display_name,
                    }
                  : undefined
              }
              disabled={plusCtx.disabled}
              expandWritingDisabled={!plusCtx.expandWritingAvailable}
              onAttachFiles={plusCtx.onAttachFiles}
              onExpandWriting={
                plusCtx.expandWritingAvailable
                  ? plusCtx.onExpandWriting
                  : undefined
              }
              onOpenJury={localJuryEnabled ? openJuryDialog : undefined}
              onOpenTemplates={plusCtx.onOpenTemplates}
              onReferenceDocument={plusCtx.onReferenceDocument}
              privacy={{
                attention: privacyShieldStatus.attention,
                available:
                  privacyShieldStatus.available || Boolean(airlockOverview),
                isDirect: privacyShieldStatus.isDirect,
                isPaused: privacyShieldStatus.isPaused,
                isStrict: privacyShieldStatus.isStrict,
                onOpen: () => setPrivacyOpenNonce((n) => n + 1),
              }}
              promptOptimize={plusCtx.promptOptimize}
            />
          )}
          onHasFilesChange={setHasFiles}
          commandHints={!mode?.simple && !busy}
          slashCommands={slashCommands}
          slashSectionLabel={t(localJuryEntryMessages.slashSectionRoomActions)}
          toolbarAddon={
            <Suspense fallback={null}>
              <ComposerPrivacyShield
                agentWorking={agentWorking}
                directAgentRuntime={directAgentRegistration?.runtime}
                draftBody={deferredDraftBody}
                externalOpenNonce={privacyOpenNonce}
                hideTrigger
                onChannelSync={handleChannelSync}
                onDraftCheckerSync={handleDraftCheckerSync}
                onOpenJury={localJuryEnabled ? openJuryDialog : undefined}
                onOverviewSync={handleOverviewSync}
                onReplaceDraftBody={handleReplaceDraftBody}
                onStatusSync={setPrivacyShieldStatus}
                roomId={roomId}
                teamHubClient={client}
                tenantId={tenantId}
              />
            </Suspense>
          }
          onVoiceModePresentation={updateVoiceLiveDraft}
          onCancelAttachment={delivery.cancelAttachment}
          onOpenDocumentContext={navigation.openDocumentContext}
          onOpenDocument={navigation.openDocument}
          onOpenProfile={openActorProfile}
          onRemoveContextMessage={interactions.removeContext}
          modelSwitch={
            directAgentRegistration ||
            (!room.archived_at &&
              !room.channel &&
              members.items.some((member) => member.actor.kind === "agent")) ? (
              <div className="flex min-w-0 max-w-full flex-nowrap items-center gap-1">
                <Suspense fallback={null}>
                  <ComposerContextGauge
                    agentActorId={directAgentRegistration?.actor.id}
                    agentWorking={agentWorking}
                    client={client}
                    computerId={
                      directAgentRegistration?.runtime?.placement?.computer_id
                    }
                    enabled={!room.archived_at && !room.channel}
                    liveUsage={liveContextUsage}
                    roomId={roomId}
                    tenantId={tenantId}
                  />
                </Suspense>
                <Suspense fallback={null}>
                  <ComposerNetwork
                    hideWhenIdle
                    localInference={privacyChannel.kind === "local"}
                    model={directAgentRegistration?.runtime?.model ?? undefined}
                    client={client}
                    room={roomId}
                    tenantId={tenantId}
                    turn={
                      (activeSteerableRun ?? agentStreaming.runStatuses.at(-1))
                        ?.run_id
                    }
                  />
                </Suspense>
                {directAgentRegistration ? (
                  <Suspense fallback={null}>
                    <DirectAgentModelSwitch
                      accountId={draftScope.accountId}
                      client={client}
                      currentActorId={currentActorId}
                      externalOpenNonce={modelSwitcherOpenNonce}
                      modelSwitchLockScopeKey={localQueueScopeKey}
                      registration={directAgentRegistration}
                      roomId={roomId}
                      sharedUpdateInFlightRef={sharedModelSwitchInFlightRef}
                      busy={
                        (agentAvailability.data?.items.find(
                          (item) =>
                            item.actor_id === directAgentRegistration.actor.id,
                        )?.availability.active_task_count ?? 0) > 0
                      }
                      tenantId={tenantId}
                    />
                  </Suspense>
                ) : null}
              </div>
            ) : undefined
          }
          onSend={handleSend}
          sendBlocked={
            computer.blocked || Boolean(directPeerState.blockedPlugin)
          }
          isVoiceDraftCurrent={(expected) =>
            readRoomComposerDraft(draftScope).body === expected
          }
          // Every Room's main composer offers Voice Mode and sends turns as
          // ordinary Messages; only an Agent direct Room has a recipient.
          voiceModeTarget={voiceModeTarget}
          onManageSkills={openManageSkills}
          onSkillSelected={handleSkillSelected}
          onStageAttachment={delivery.stageAttachment}
          everyoneMentionEnabled={everyoneMentionEnabled}
          everyoneMentionAgentCount={groupMentionableAgentCount}
          placeholder={
            room.kind === "direct" && directPeerName
              ? t(composerMessages.messagePeer, { name: directPeerName })
              : isGroupRoom
                ? t(composerMessages.messageGroup)
                : t(composerMessages.messageThisRoom)
          }
          recentSkillKeys={recentSkillKeys}
          ref={interactions.attachComposer}
          resolveDocumentLink={(link) => resolveRoomDocumentLink(data, link)}
          selectedContextMessages={interactions.selectedContextMessages}
          skillOptions={combinedSkillOptions}
        />
        {mode?.simple && (
          <>
            <div
              className="mt-2 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center text-xs text-app-muted"
              title={t(m.network)}
            >
              {directAgentPeer &&
              last?.author.id === directAgentPeer.id &&
              !last.card &&
              !busy &&
              !offerRoutine ? (
                <ReplyRhythmToggle />
              ) : null}
              <span>
                {computerName
                  ? t(m.device, { computer: computerName })
                  : t(m.unknownDevice)}
              </span>
              <span>
                {privacyChannel.kind === "local"
                  ? t(m.local)
                  : privacyChannel.kind === "protected"
                    ? t(m.protectedCloud)
                    : privacyChannel.kind === "direct"
                      ? t(modelPickerUxMessages.simpleFallbackCloudModelName)
                      : computerName
                        ? t(m.mixedCloud)
                        : t(m.unknown)}
              </span>
            </div>
            {initialChat && (
              <Suspense fallback={null}>
                <SimpleHomeActionDesk tenantId={tenantId} />
              </Suspense>
            )}
            {initialChat && !busy && (
              <Suspense fallback={null}>
                <StarterCards
                  grantedFolderLabel={
                    onboarding?.desktopState?.grantedFolders[0]?.label
                  }
                  onFillPrompt={(prompt) => {
                    if (prompt !== undefined) {
                      interactions.composerRef.current?.replaceBody(prompt);
                    }
                    interactions.composerRef.current?.focus();
                  }}
                  variant="inline"
                />
              </Suspense>
            )}
          </>
        )}
        {localJuryEnabled && juryDialogState.open ? (
          <Suspense fallback={null}>
            <JuryComposerDialog
              activeLocalModelId={
                airlockOverview?.runtime_availability?.activeLocalModelId ??
                undefined
              }
              initialTopic={juryDialogState.seedTopic}
              onClose={() => setJuryDialogState({ open: false, seedTopic: "" })}
              onPosted={() => {
                void queryClient.invalidateQueries({
                  queryKey: roomMessagesQueryKey(tenantId, roomId),
                });
              }}
              roomId={roomId}
            />
          </Suspense>
        ) : null}
      </RoomComposerDock>
    </>
  );
}

type RoomDocumentLink = Parameters<
  NonNullable<ComponentProps<typeof MessageComposer>["resolveDocumentLink"]>
>[0];

// A pasted Document link becomes a reference only when it is an active,
// context-usable Document of this Tenant, bound to this Room when requested.
async function resolveRoomDocumentLink(
  { client, queryClient, roomId, tenantId }: RoomChatData,
  link: RoomDocumentLink,
) {
  if (link.tenantId !== tenantId) {
    throw new Error(translate(composerMessages.documentCannotBeShared));
  }
  try {
    const document = await teamHubData(
      client.api.GET("/v0/documents/{documentId}", {
        params: { path: { documentId: link.documentId } },
      }),
    );
    if (
      document.id !== link.documentId ||
      document.tenant_id !== tenantId ||
      document.status !== "active" ||
      !document.capabilities.use_as_context
    ) {
      throw new Error(translate(composerMessages.documentNotEligibleForRoom));
    }
    if (link.bindToRoom) {
      const bound = await teamHubData(
        client.api.PUT("/v0/rooms/{roomId}/documents/{documentId}", {
          params: {
            path: { roomId, documentId: document.id },
          },
        }),
      );
      if (
        bound.id !== document.id ||
        bound.tenant_id !== tenantId ||
        !(
          Array.isArray(bound.from) &&
          bound.from.some(
            (source) =>
              source.binding_kind === "room" && source.context_id === roomId,
          )
        )
      ) {
        throw new Error(
          translate(composerMessages.documentBindingNotEstablished),
        );
      }
      await queryClient.invalidateQueries({
        queryKey: roomDocumentsQueryKey(tenantId, roomId),
      });
    }
    return {
      documentId: document.id,
      name: document.title,
      tenantId,
      updatedAt: document.updated_at,
    };
  } catch (error) {
    if (error instanceof Error && error.message.trim()) {
      throw error;
    }
    throw new Error(translate(composerMessages.documentCannotBeShared), {
      cause: error,
    });
  }
}
interface ChannelViewOnlyBannerProps {
  channel: string;
  roomName: string;
  settingsHref?: string;
  status?: ChannelVisualStatus;
}

function RoomChannelViewOnlyBanner({
  channel,
  roomName,
  tenantId,
}: {
  channel: string;
  roomName: string;
  tenantId: string;
}) {
  const provider = normalizeChannelProvider(channel);
  const { byProvider } = useChannelRuntimeStatusMap({
    enabled: Boolean(provider),
    hasIMessageRoom: provider === "imessage",
    hasNetworkChannelRoom: Boolean(provider && provider !== "imessage"),
  });
  const status = provider ? byProvider.get(provider) : undefined;
  return (
    <ChannelViewOnlyBanner
      channel={channel}
      roomName={roomName}
      settingsHref={channelSettingsHref(tenantId, channel)}
      status={status}
    />
  );
}

/** View-only footer shown in external channel Rooms instead of a composer. */
export function ChannelViewOnlyBanner({
  channel,
  roomName,
  settingsHref,
  status,
}: ChannelViewOnlyBannerProps) {
  const t = useT();
  const channelLabel = channelDisplayName(
    channel,
    t,
    channelName(t, channel, roomName),
  );
  const degraded = resolveChannelBannerPresentation({
    channelLabel,
    status,
    t,
  });
  const title = degraded
    ? degraded.title
    : t(composerMessages.channelViewOnlyTitle);
  const description = degraded
    ? degraded.description
    : t(composerMessages.channelViewOnlyDescription, {
        channel: channelLabel,
      });
  const actionLabel = degraded
    ? degraded.actionLabel
    : t(anotherMeChannelsMessages.manageChannelAction);
  return (
    <div className="px-4 pb-4 pt-2">
      <div
        className={cn(
          "mx-auto flex max-w-3xl items-center gap-3 rounded-2xl border px-4 py-3 text-sm shadow-xs",
          degraded?.tone === "danger"
            ? "border-destructive/30 bg-[var(--app-status-danger-surface)]"
            : degraded?.tone === "warning"
              ? "border-app-warning/30 bg-[var(--app-status-warning-surface)]"
              : "border-border bg-card",
        )}
        data-channel-banner-tone={degraded?.tone ?? "neutral"}
        data-testid="channel-view-only-banner"
      >
        <ChannelBrandIcon
          channel={channel}
          className={cn(
            "rounded-lg",
            status?.isHistoricalDisconnected && "opacity-60",
          )}
          size={28}
        />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        {settingsHref ? (
          <Link
            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-border/80 bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="channel-banner-settings-link"
            to={settingsHref}
          >
            {actionLabel}
          </Link>
        ) : null}
      </div>
    </div>
  );
}
