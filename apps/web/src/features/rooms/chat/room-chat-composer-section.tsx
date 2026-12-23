import {
  BubbleChatLockIcon,
  JudgeIcon,
  Layers01Icon,
  MagicWand01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { Link } from "react-router";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";

import { localJuryEntryMessages } from "@/features/local-jury/local-jury-entry.messages";
import type { PrivacyChannelStatus } from "@/features/local-jury/privacy-channel";
import type { AirlockRedactionPreview } from "@/features/local-jury/redaction-preview";
import { useRoomAirlockReceiptAttribution } from "@/features/local-jury/use-room-airlock-receipts";
import type { PrivacyRouterOverview } from "@/features/privacy-router/api";
import {
  readRecentSkillKeys,
  recordRecentSkillKey,
} from "@/features/skills/skill-recent-storage";
import { useRoomLocalSkillOptions } from "@/features/skills/skills-queries";
import { isRunWorking } from "@/features/teamhub/run-status";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { BrandMark } from "@/components/ui/brand-mark";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { useRoomTeachTask } from "@/features/teach-task/teach-task-context-value";
import { teachTaskEntryMessages } from "@/features/teach-task/teach-task-entry.messages";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { ReplyRhythmToggle } from "../interface-mode/reply-rhythm-toggle";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { modeMessages as m } from "../interface-mode/mode.messages";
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
  hasStoredLocalQueue,
  readRoomComposerDraft,
  resolveQueuedSubmissionRoute,
  writeRoomComposerDraft,
} from "../room-drafts";
import { roomDocumentsQueryKey, roomMessagesQueryKey } from "../room-queries";
import { useRoomComposeWarmup } from "../use-room-presence";
import { latestRuntimeUsageEvent } from "../runtime-status/runtime-presentation-events";
import { btwCabinShortcutLabel } from "../side-chat/btw-side-cabin-shortcut";
import { btwSideCabinMessages } from "../side-chat/btw-side-cabin.messages";
import { ChatComposerNotice, ChatNoticeRetryButton } from "./chat-notice-bar";
import { MessageComposer, type MessageComposition } from "./message-composer";
import {
  parseSlashCommandSubmission,
  skillOptionRecentKey,
  type ComposerSlashCommand,
  type MessageDocumentOption,
  type MessageSkillOption,
} from "./message-composer-references";
import { RoomChatComposerNotices } from "./room-chat-composer-notices";
import { RoomExecutionDock } from "./message-timeline";

const StreamingScrollToggle = lazy(async () => ({
  default: (await import("./chat-ux-lingerx/streaming-scroll-toggle"))
    .StreamingScrollToggle,
}));
const LazyRoomArchivedBanner = lazy(async () => ({
  default: (await import("../room-archived-banner")).RoomArchivedBanner,
}));
import { QueuedMessagesBar } from "./queued-messages-bar";
import { useRoomQueuedMessages } from "./use-room-queued-messages";
import { roomOffersVoiceMaterials } from "./voice-mode/voice-materials-context";
import { RoomComposerDock } from "./room-composer-dock";
import { composerMessages } from "./composer.messages";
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

const ComposerHighRiskSendGuard = lazy(async () => ({
  default: (await import("@/features/local-jury/airlock-room-feedback"))
    .ComposerHighRiskSendGuard,
}));

const RoomAirlockDecisionBanner = lazy(async () => ({
  default: (await import("@/features/local-jury/airlock-room-feedback"))
    .RoomAirlockDecisionBanner,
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
              | "storage_error";
          })
    | null
  >(null);
  const sharedModelSwitchInFlightRef = useRef(false);
  const [modelSwitcherOpenNonce, setModelSwitcherOpenNonce] = useState(0);
  const localQueueScopeKey = `${localQueueScope.accountId}:${localQueueScope.tenantId}:${localQueueScope.roomId}:${localQueueScope.sideChatId ?? "main"}`;
  const [activatedQueueScopeKey, setActivatedQueueScopeKey] = useState<
    string | null
  >(null);
  const [localQueueItemsState, setLocalQueueItemsState] = useState<{
    readonly hasItems: boolean;
    readonly scopeKey: string;
  }>(() => ({ hasItems: false, scopeKey: localQueueScopeKey }));
  const hasStoredQueueForScope = useMemo(
    () => hasStoredLocalQueue(localQueueScope),
    [localQueueScope],
  );
  const localQueueActivated =
    activatedQueueScopeKey === localQueueScopeKey || hasStoredQueueForScope;
  const hasLocalQueueItems =
    localQueueItemsState.scopeKey === localQueueScopeKey &&
    localQueueItemsState.hasItems;
  const handleHasLocalQueueItemsChange = useCallback(
    (hasItems: boolean) => {
      setLocalQueueItemsState((current) =>
        current.scopeKey === localQueueScopeKey && current.hasItems === hasItems
          ? current
          : { hasItems, scopeKey: localQueueScopeKey },
      );
    },
    [localQueueScopeKey],
  );
  // Narrow lazy-load trigger: mount only when the LATEST foreground run in this
  // Room ended in an active (non-superseded) failure, or a local queue exists.
  const roomRunStatuses = agentStreaming.runStatuses;
  const hasCurrentForegroundFailure = useMemo(() => {
    const targetId = directAgentPeer?.id;
    let latest: (typeof roomRunStatuses)[number] | undefined;
    for (let i = roomRunStatuses.length - 1; i >= 0; i -= 1) {
      const run = roomRunStatuses[i];
      if (!run || run.visibility_kind?.startsWith("background_")) continue;
      if (targetId && run.agent.id !== targetId) continue;
      latest = run;
      break;
    }
    if (
      !latest ||
      isRunWorking(latest) ||
      latest.replied ||
      latest.resume_available ||
      latest.stop_reason === "canceled" ||
      latest.stop_reason === "cancelled"
    ) {
      return false;
    }
    const anchorMs = Date.parse(latest.finished_at ?? latest.updated_at);
    for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
      const msg = orderedMessages[i];
      if (!msg || msg.message_kind !== "conversation" || msg.card) continue;
      const msgMs = Date.parse(msg.created_at);
      if (Number.isFinite(msgMs) && Number.isFinite(anchorMs)) {
        return msgMs <= anchorMs;
      }
      break;
    }
    return true;
  }, [directAgentPeer?.id, orderedMessages, roomRunStatuses]);
  const shouldMountModelRecoverySlot =
    localQueueActivated || hasLocalQueueItems || hasCurrentForegroundFailure;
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
      offersVoiceMaterials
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
      draftScope.accountId,
      offersVoiceMaterials,
      roomId,
      tenantId,
      voiceRoomName,
    ],
  );
  // A Direct Room wakes its Agent without a mention, so only a collaboration
  // Room needs the "nobody will run" reminder. Another Me wakes on every
  // unmentioned message in a Room, and an Agent that is offline or missing
  // from the directory is not offered by @, so neither gets the warning.
  const agentRegistrations = new Map(
    (agentDirectory.data?.items ?? []).map((agent) => [agent.actor.id, agent]),
  );
  const localComputers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: members.items.some((member) => member.actor.kind === "agent"),
    retry: false,
  });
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
    ((body: string) => AirlockRedactionPreview) | null
  >(null);
  const [pendingHighRiskSend, setPendingHighRiskSend] = useState<{
    readonly composition: MessageComposition;
    readonly preview: AirlockRedactionPreview;
    readonly channel: PrivacyChannelStatus;
    readonly clearComposerDraft?: boolean;
  } | null>(null);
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
    (checker: ((body: string) => AirlockRedactionPreview) | null) => {
      draftCheckerRef.current = checker;
    },
    [],
  );
  const handleReplaceDraftBody = useCallback(
    (nextBody: string) => {
      setPendingHighRiskSend(null);
      interactions.composerRef.current?.replaceBody(nextBody);
    },
    [interactions.composerRef],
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

  const btwShortcut = btwCabinShortcutLabel();
  const slashCommands = useMemo<readonly ComposerSlashCommand[]>(
    () => [
      ...(openBtwCabin
        ? [
            {
              id: "btw",
              command: t(btwSideCabinMessages.slashCommand),
              title: t(btwSideCabinMessages.slashTitle),
              description: t(btwSideCabinMessages.slashDescription),
              hint: t(btwSideCabinMessages.slashHint, {
                shortcut: btwShortcut,
              }),
              icon: BubbleChatLockIcon,
              shortcut: btwShortcut,
              keywords: [
                "btw",
                "side",
                "cabin",
                "private",
                "stealth",
                "whisper",
              ],
              onSelect: (remainder: string) =>
                openBtwCabin({
                  ...(remainder ? { initialPrompt: remainder } : {}),
                  ...(activeSteerableAgentId
                    ? { targetAgentActorId: activeSteerableAgentId }
                    : {}),
                }),
            },
          ]
        : []),
      ...(localJuryEnabled
        ? [
            {
              id: "jury",
              command: t(localJuryEntryMessages.slashJuryCommand),
              title: t(localJuryEntryMessages.slashJuryTitle),
              description: t(localJuryEntryMessages.slashJuryDescription),
              hint: t(localJuryEntryMessages.slashJuryHint),
              icon: JudgeIcon,
              keywords: ["jury", "debate", "vote", "verdict", "arena"],
              onSelect: (remainder: string) => openJuryDialog(remainder),
            },
          ]
        : []),
      ...(openTeachTaskFromComposer
        ? [
            {
              id: "teach",
              command: t(teachTaskEntryMessages.slashCommand),
              title: t(teachTaskEntryMessages.slashTitle),
              description: t(teachTaskEntryMessages.slashDescription),
              hint: t(teachTaskEntryMessages.slashHint),
              icon: MagicWand01Icon,
              keywords: [
                "teach",
                "record",
                "demo",
                "show",
                "skill",
                "automation",
                "workflow",
              ],
              onSelect: () => openTeachTaskFromComposer("composer_slash"),
            },
          ]
        : []),
      {
        id: "skills",
        command: t(composerMessages.slashSkillsCommand),
        title: t(composerMessages.slashSkillsTitle),
        description: t(composerMessages.slashSkillsDescription),
        hint: t(composerMessages.slashSkillsHint),
        icon: Layers01Icon,
        keywords: ["skills", "skill", "manage", "upload", "library", "install"],
        onSelect: () => openManageSkills(),
      },
    ],
    [
      activeSteerableAgentId,
      btwShortcut,
      localJuryEnabled,
      openBtwCabin,
      openJuryDialog,
      openManageSkills,
      openTeachTaskFromComposer,
      t,
    ],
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
      const upstreamCommitted = (id: string) => {
        originalCommit?.(id);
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
          onCommitted: (messageId: string) => {
            upstreamCommitted?.(messageId);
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
    (composition: MessageComposition) => {
      const route = resolveQueuedSubmissionRoute(
        composition,
        hasLocalQueueItems || hasStoredLocalQueue(localQueueScope),
      );
      if (route === "local_queue") {
        if (localQueueEnqueueRef.current) {
          if (!localQueueEnqueueRef.current(composition).ok) return false;
          setActivatedQueueScopeKey(localQueueScopeKey);
          return undefined;
        }
        return loadModelRecoverySlot().then((mod) => {
          const res = mod.enqueueLocalQueueItem(localQueueScope, composition);
          if (!res.ok) {
            mod.notifyQueueEnqueueFailure(res.reason);
            return false;
          }
          setActivatedQueueScopeKey(localQueueScopeKey);
          return undefined;
        });
      }
      if (route === "block_mixed") {
        void loadModelRecoverySlot().then((mod) =>
          mod.notifyQueueMixedOrderBlocked(),
        );
        return false;
      }
      return commitSend(composition);
    },
    [commitSend, hasLocalQueueItems, localQueueScope, localQueueScopeKey],
  );

  const sendGuardedMessage = useCallback(
    (
      composition: MessageComposition,
      options?: {
        readonly clearComposerDraft?: boolean;
        readonly targetIsLocalOverride?: boolean;
        readonly targetRuntimeLabel?: string;
      },
    ) => {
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
        overview &&
        channel.kind !== "local" &&
        (channel.kind === "direct" || overview.policy?.mode !== "off") &&
        composition.body.trim().length > 0
      ) {
        const preview = checker(composition.body);
        if (preview.blockedCount > 0) {
          setPendingHighRiskSend({
            channel,
            clearComposerDraft: options?.clearComposerDraft ?? false,
            composition,
            preview,
          });
          return "blocked_high_risk" as const;
        }
      }
      setPendingHighRiskSend(null);
      return deliverConfirmedComposition(composition);
    },
    [deliverConfirmedComposition],
  );

  const handleSend = useCallback(
    (composition: MessageComposition) => {
      const matched = parseSlashCommandSubmission(
        composition.body,
        slashCommands,
      );
      if (
        matched &&
        composition.files.length === 0 &&
        !(composition.documentContexts?.length ?? 0)
      ) {
        setLiveDraftBody("");
        setPendingHighRiskSend(null);
        matched.command.onSelect(matched.remainder);
        return;
      }
      const outcome = sendGuardedMessage(composition, {
        clearComposerDraft: true,
      });
      return outcome === "blocked_high_risk" ? false : outcome;
    },
    [sendGuardedMessage, slashCommands],
  );

  const handleAutoResumeAfterDecision = useCallback(async () => {
    const reversedRuns = [...agentStreaming.runStatuses].reverse();
    const latestStopped =
      reversedRuns.find((run) => run.status === "aborted") ??
      reversedRuns.find((run) => !isRunWorking(run));
    if (latestStopped && dock.redeliverRoomRun) {
      try {
        const result = await dock.redeliverRoomRun(latestStopped.run_id);
        if (result.status === "redelivered") {
          return;
        }
      } catch {
        // Fall through to sending a clean resume prompt when redeliver is unavailable.
      }
    }
    const basePrompt = translate(
      localJuryEntryMessages.shieldInlineDecisionAutoResumePrompt,
    );
    if (room.kind === "direct") {
      await sendMessage({
        body: basePrompt,
        files: [],
        mentions: [],
      });
      return;
    }
    const targetAgent =
      (latestStopped
        ? memberMentionOptions.find(
            (actor) =>
              actor.kind === "agent" && actor.id === latestStopped.agent.id,
          )
        : undefined) ??
      memberMentionOptions.find((actor) => actor.kind === "agent");
    if (targetAgent) {
      await sendMessage({
        body: `@${targetAgent.display_name} ${basePrompt}`,
        files: [],
        mentions: [targetAgent],
      });
      return;
    }
    await sendMessage({
      body: basePrompt,
      files: [],
      mentions: [],
    });
  }, [
    agentStreaming.runStatuses,
    dock,
    memberMentionOptions,
    room.kind,
    sendMessage,
  ]);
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
              onSendSteer: sendMessage,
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
  const pendingAirlockDecisions = Array.isArray(
    airlockOverview?.pending_decisions,
  )
    ? airlockOverview.pending_decisions
    : [];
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
    hasCurrentRunFailure(
      orderedMessages,
      agentStreaming.runStatuses,
      currentActorId,
      directAgentPeer?.id,
    ),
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
  if (room.participation === "left") return null;
  if (room.channel) {
    return (
      <div className="shrink-0">
        {statusDock}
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
      <Suspense fallback={null}>
        <LazyRoomArchivedBanner
          onRestoreHelper={onRequestRestoreHelper}
          owner={isRoomOwner && !isActiveSideChat}
          room={room}
        />
      </Suspense>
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
  return (
    <RoomComposerDock
      onRetry={() => void agentDirectory.refetch()}
      outboxError={delivery.outboxError}
      state={directPeerState}
    >
      {showShareableDocumentsError ? (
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
      ) : null}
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
      {reserveDockSlot ? (
        // Keep the status-dock slot steady while dictation runs so starting and
        // finishing Agent Runs do not shift the timeline/composer boundary.
        <div className="min-h-8">{statusDock}</div>
      ) : (
        statusDock
      )}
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
      {shouldMountModelRecoverySlot ? (
        <Suspense fallback={null}>
          <ModelRecoveryComposerSlot
            agentWorking={agentWorking}
            canCompose={
              !directPeerState.deleted && !directPeerState.directoryUnavailable
            }
            client={client}
            computers={localComputers.data?.items}
            currentActorId={currentActorId}
            directAgentRegistration={directAgentRegistration}
            directPeerDeleted={directPeerState.deleted}
            directPeerUnavailable={directPeerState.directoryUnavailable}
            enqueueRef={localQueueEnqueueRef}
            eventsByRunStatusId={dock.runtimePresentationEventsByRunStatusId}
            onHasLocalQueueItemsChange={handleHasLocalQueueItemsChange}
            onNavigate={(href) => void navigate(href)}
            onOpenModelSwitcher={
              directAgentRegistration &&
              currentActorId &&
              directAgentRegistration.created_by?.id === currentActorId
                ? () => setModelSwitcherOpenNonce((n) => n + 1)
                : undefined
            }
            onSendGuardedMessage={sendGuardedMessage}
            orderedMessages={orderedMessages}
            queueScope={localQueueScope}
            room={room}
            roomStatus={status}
            runStatuses={agentStreaming.runStatuses}
            runStatusesSynchronized={agentStreaming.synchronized}
            sharedUpdateInFlightRef={sharedModelSwitchInFlightRef}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {airlockOverview &&
      airlockOverview.computer_id &&
      pendingAirlockDecisions.length > 0 ? (
        <Suspense fallback={null}>
          <RoomAirlockDecisionBanner
            computerId={airlockOverview.computer_id}
            decisions={pendingAirlockDecisions}
            onAutoResume={handleAutoResumeAfterDecision}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {pendingHighRiskSend ? (
        <Suspense fallback={null}>
          <ComposerHighRiskSendGuard
            channel={pendingHighRiskSend.channel}
            onEditDraft={() => {
              setPendingHighRiskSend(null);
              interactions.composerRef.current?.focus();
            }}
            onMaskAndSend={() => {
              const { clearComposerDraft, composition, preview } =
                pendingHighRiskSend;
              setPendingHighRiskSend(null);
              const result = deliverConfirmedComposition({
                ...composition,
                body: preview.redactedText,
              });
              if (clearComposerDraft !== false && result !== false) {
                interactions.composerRef.current?.clearDraft();
              }
            }}
            onSendOriginal={() => {
              const { clearComposerDraft, composition } = pendingHighRiskSend;
              setPendingHighRiskSend(null);
              const result = deliverConfirmedComposition(composition);
              if (clearComposerDraft !== false && result !== false) {
                interactions.composerRef.current?.clearDraft();
              }
            }}
            preview={pendingHighRiskSend.preview}
          />
        </Suspense>
      ) : null}
      {!mode?.simple && mode?.renderCrewProactiveCard?.(suggestionBusy)}
      {mode?.simple && (
        <>
          <mode.Invitation busy={!allowOtherSuggestions} />
          <Suspense fallback={null}>
            <SimpleModeCheckupNotice
              busy={suggestionBusy}
              renderSuggestion={mode.renderCrewProactiveCard}
              tenantId={tenantId}
            />
          </Suspense>
          {initialChat && (
            <div className="mb-6 flex flex-col items-center gap-4">
              <BrandMark decorative className="size-11 rounded-xl shadow-sm" />
              <h2 className="text-center text-2xl font-medium tracking-tight">
                {t(m.start)}
              </h2>
            </div>
          )}
          {issue &&
            needsModel &&
            directAgentRegistration?.created_by?.id === currentActorId && (
              <Suspense fallback={null}>
                <ModelSetup
                  computerId={issue.computer_id}
                  computer={issue.display_name}
                  tenantId={tenantId}
                />
              </Suspense>
            )}
        </>
      )}
      {directAgentPeer && orderedMessages.length >= 2 && (
        <Suspense fallback={null}>
          <CorrectionRuleCard
            currentActorId={currentActorId}
            directAgent={directAgentRegistration}
            hidden={
              !allowOtherSuggestions ||
              offerMode ||
              last?.author.id !== currentActorId
            }
            messages={orderedMessages}
            roomId={roomId}
            tenantId={tenantId}
          />
        </Suspense>
      )}
      {directAgentPeer && routinesEnabled && mode && (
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
        key={draftScope.accountId}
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
          setLiveDraftBody(draft.body);
          setPendingHighRiskSend((current) =>
            current && draft.body.trim() !== current.composition.body.trim()
              ? null
              : current,
          );
          const stored = readRoomComposerDraft(draftScope);
          writeRoomComposerDraft(draftScope, {
            ...draft,
            // Reply context and material selection own their own fields.
            contextMessages: stored.contextMessages,
            voiceMaterials: stored.voiceMaterials,
          });
        }}
        composerHeaderAddon={
          airlockOverview &&
          privacyChannel.kind !== "local" &&
          (privacyChannel.kind === "direct" ||
            airlockOverview.policy?.mode !== "off") &&
          deferredDraftBody.length > 0 ? (
            <Suspense fallback={null}>
              <ComposerLiveAirlockBar
                channel={privacyChannel}
                draftBody={deferredDraftBody}
                onMaskInDraft={handleReplaceDraftBody}
                overview={airlockOverview}
              />
            </Suspense>
          ) : undefined
        }
        onHasFilesChange={setHasFiles}
        commandHints={!mode?.simple && !busy}
        slashCommands={slashCommands}
        slashSectionLabel={t(localJuryEntryMessages.slashSectionRoomActions)}
        toolbarAddon={
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            <Suspense fallback={null}>
              <ComposerPrivacyShield
                agentWorking={agentWorking}
                directAgentRuntime={directAgentRegistration?.runtime}
                draftBody={deferredDraftBody}
                onChannelSync={handleChannelSync}
                onDraftCheckerSync={handleDraftCheckerSync}
                onOpenJury={localJuryEnabled ? openJuryDialog : undefined}
                onOverviewSync={handleOverviewSync}
                onReplaceDraftBody={handleReplaceDraftBody}
                roomId={roomId}
                teamHubClient={client}
                tenantId={tenantId}
              />
            </Suspense>
            {!initialChat && !room.channel ? (
              <Suspense fallback={null}>
                <StreamingScrollToggle />
              </Suspense>
            ) : null}
          </div>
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
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1 gap-y-1">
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
                    client={client}
                    currentActorId={currentActorId}
                    externalOpenNonce={modelSwitcherOpenNonce}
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
        ref={interactions.composerRef}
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
                    ? t(m.directRuntime, {
                        runtime: privacyChannel.runtimeLabel,
                      })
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
  const channelLabel = channelDisplayName(channel, t, roomName);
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
