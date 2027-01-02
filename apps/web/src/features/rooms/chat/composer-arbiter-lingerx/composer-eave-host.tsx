import { useQuery } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import type {
  AirlockAutoResumeResult,
  AirlockManualContinueNotice,
} from "@/features/local-jury/airlock-decision-scope";
import type { ComposerPrivacyShieldStatus } from "@/features/local-jury/composer-privacy-shield-status";
import type { PrivacyChannelStatus } from "@/features/local-jury/privacy-channel";
import type { AirlockRedactionPreview } from "@/features/local-jury/redaction-preview";
import type {
  AirlockDecisionReceipt,
  PendingAirlockDecision,
  PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubActorRef,
  TeamHubLocalComputerPage,
  TeamHubMessage,
  TeamHubRoomQueuedMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  findEditableSavedMeetingRoutine,
  isMeetingRoutineVisible,
  readMeetingRoutineDismissed,
  readStoredMeetingRoutineId,
} from "../../interface-mode/meeting-routine-visibility";
import { roomRoutinesQueryOptions } from "../../room-queries";
import { ChatComposerNotice, ChatNoticeRetryButton } from "../chat-notice-bar";
import { composerMessages } from "../composer.messages";
import {
  ComposerActiveSelectionChips,
  ComposerPlusMenuLingerx,
  type ComposerActiveSelectionChipsProps,
  type ComposerPlusMenuComputerConfig,
} from "../composer-plus-menu-lingerx";
import type { ComposerPlusMenuRenderContext } from "../message-composer";
import { QueuedMessagesBar } from "../queued-messages-bar";
import { QuoteExpiredNotice } from "../retracted-quote-lingerx/notice";
import { RoomChatComposerNotices } from "../room-chat-composer-notices";
import { ActiveGoalBar } from "../runtime-slash-lingerx/active-goal-bar";
import { RuntimeSlashNoticeBanner } from "../runtime-slash-lingerx/runtime-slash-notice-banner";
import type { RuntimeSlashNotice } from "../runtime-slash-lingerx/use-room-runtime-slash-commands";
import { composerArbiterMessages } from "./composer-arbiter-lingerx.messages";
import {
  arbitrateComposerEave,
  type ComposerEaveArbitrationResult,
  type ComposerEaveWinner,
} from "./composer-eave-arbiter";
import {
  ComposerEaveQueueControls,
  composerEaveRegionProps,
  ComposerEaveStrip,
} from "./composer-eave-strip";

// Code-splitting boundaries keeping secondary eave surfaces out of the Room Chat static closure.
const MeetingRoutine = lazy(async () => ({
  default: (await import("../../interface-mode/meeting-routine"))
    .MeetingRoutine,
}));
const CorrectionRuleCard = lazy(async () => ({
  default: (await import("@/features/memory-governance/correction-rule-card"))
    .CorrectionRuleCard,
}));
const ModelSetup = lazy(async () => ({
  default: (await import("../../interface-mode/model-setup")).ModelSetup,
}));
const SimpleModeCheckupNotice = lazy(() =>
  import("@/features/local-models/health-checkup/checkup-global-surfaces").then(
    (mod) => ({ default: mod.SimpleModeCheckupNotice }),
  ),
);
const ComposerLiveAirlockBar = lazy(async () => ({
  default: (await import("@/features/local-jury/composer-privacy-shield"))
    .ComposerLiveAirlockBar,
}));
const RoomSharing = lazy(
  () => import("../../privacy-hold-lingerx/share-review"),
);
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

export function useModelRecoveryEaveVisibility(scopeKey: string) {
  const [state, setState] = useState<{
    readonly hasPrivacyReview: boolean;
    readonly hasVisibleContent: boolean;
    readonly scopeKey: string;
  } | null>(null);
  const onVisibilityChange = useCallback(
    (next: {
      readonly hasPrivacyReview: boolean;
      readonly hasVisibleContent: boolean;
    }) => {
      setState((current) => {
        if (
          current &&
          current.scopeKey === scopeKey &&
          current.hasVisibleContent === next.hasVisibleContent &&
          current.hasPrivacyReview === next.hasPrivacyReview
        ) {
          return current;
        }
        return { ...next, scopeKey };
      });
    },
    [scopeKey],
  );
  const reported = state?.scopeKey === scopeKey ? state : null;
  return { onVisibilityChange, reported };
}

export function arbitrateRoomComposerEave(input: {
  readonly activeGoalError: string | null;
  readonly activeGoalRunId?: string;
  readonly activeGoalStatus?: string;
  readonly agentDirectoryErrorUpdatedAt: number;
  readonly airlockDecisionId?: string;
  readonly airlockPolicyMode?: string;
  readonly canComposeInRoom: boolean;
  readonly computerNoticeActive: boolean;
  readonly computerNoticeKey: string;
  readonly cycleOffset: number;
  readonly deferredDraftBody: string;
  readonly dismissedTokens: ReadonlySet<string>;
  readonly dockedApprovalActive?: boolean;
  readonly dockedApprovalDecisionKey?: string | null;
  readonly expiredQuoteId?: string;
  readonly hasActiveGoal: boolean;
  readonly hasAirlockDecision: boolean;
  readonly hasHighRiskSendGuard: boolean;
  readonly hasLocalQueueItems: boolean;
  readonly hasMeetingRoutine: boolean;
  readonly hasModelRecovery: boolean;
  readonly hasModelSetup: boolean;
  readonly hasQueuedMessages: boolean;
  readonly highRiskSendMessage: string | null;
  readonly highRiskSendNoticeActive: boolean;
  readonly lastMessageId?: string;
  readonly latestRunRevision?: number;
  readonly latestRunId?: string;
  readonly latestRunUpdatedAt?: string;
  readonly manualContinueActive: boolean;
  readonly modelSetupComputerId?: string;
  readonly modelSetupDisplayName?: string;
  readonly pendingOutboxReviewClientId?: string;
  readonly privacyChannelKind: PrivacyChannelStatus["kind"];
  readonly privacyHoldActive: boolean;
  readonly queuedActionError: string | null;
  readonly queuedMessageIds: readonly string[];
  readonly quoteExpiredActive: boolean;
  readonly recoveredEditActive: boolean;
  readonly recoveredEditId?: string;
  readonly runtimeSlashNotice: RuntimeSlashNotice | null;
  readonly savedRoutineId: string | null;
  readonly shareableDocumentsErrorUpdatedAt: number;
  readonly showAgentDirectoryError: boolean;
  readonly showLiveAirlockBar: boolean;
  readonly showShareableDocumentsError: boolean;
}): ComposerEaveArbitrationResult {
  return arbitrateComposerEave(
    [
      { kind: "high_risk_send_guard", active: input.hasHighRiskSendGuard },
      { kind: "airlock_manual_continue", active: input.manualContinueActive },
      {
        kind: "airlock_decision",
        active: input.hasAirlockDecision,
        token: input.airlockDecisionId,
      },
      {
        kind: "outbox_review",
        active: Boolean(input.pendingOutboxReviewClientId),
        token: input.pendingOutboxReviewClientId,
      },
      { kind: "privacy_hold", active: input.privacyHoldActive },
      {
        kind: "live_airlock_bar",
        active: input.showLiveAirlockBar,
        token: `${input.privacyChannelKind}:${input.airlockPolicyMode ?? ""}:${input.deferredDraftBody}`,
      },
      {
        kind: "high_risk_send_notice",
        active: input.highRiskSendNoticeActive,
        token: input.highRiskSendMessage ?? "",
      },
      {
        kind: "docked_approval",
        active: Boolean(input.dockedApprovalActive),
        token: input.dockedApprovalDecisionKey ?? "",
      },
      {
        kind: "queued_messages",
        active: input.hasQueuedMessages,
        token: `${input.queuedMessageIds.join(",")}:${input.queuedActionError ?? ""}`,
      },
      {
        kind: "active_goal",
        active: input.hasActiveGoal,
        token: `${input.activeGoalRunId ?? ""}:${input.activeGoalStatus ?? ""}:${input.activeGoalError ?? ""}`,
      },
      {
        kind: "recovered_edit_draft",
        active: input.recoveredEditActive,
        token: input.recoveredEditId,
      },
      {
        kind: "model_recovery",
        active: input.hasModelRecovery,
        token: `${input.hasLocalQueueItems ? "q" : ""}:${input.latestRunId ?? ""}:${input.latestRunRevision ?? ""}:${input.latestRunUpdatedAt ?? ""}`,
      },
      {
        kind: "target_computer_notice",
        active: input.computerNoticeActive,
        token: input.computerNoticeKey,
      },
      {
        kind: "runtime_slash_notice",
        active: Boolean(input.canComposeInRoom && input.runtimeSlashNotice),
        token: input.runtimeSlashNotice
          ? JSON.stringify(input.runtimeSlashNotice)
          : "",
      },
      {
        kind: "quote_expired",
        active: input.quoteExpiredActive,
        token: input.expiredQuoteId ?? "",
      },
      {
        kind: "shareable_documents_error",
        active: input.showShareableDocumentsError,
        token: String(input.shareableDocumentsErrorUpdatedAt),
      },
      {
        kind: "agent_directory_error",
        active: input.showAgentDirectoryError,
        token: String(input.agentDirectoryErrorUpdatedAt),
      },
      {
        kind: "model_setup",
        active: input.hasModelSetup,
        token: input.modelSetupComputerId
          ? `${input.modelSetupComputerId}:${input.modelSetupDisplayName ?? ""}`
          : "",
      },
      {
        kind: "meeting_routine",
        active: input.hasMeetingRoutine,
        token: input.savedRoutineId
          ? `saved:${input.savedRoutineId}`
          : `suggest:${input.lastMessageId ?? ""}`,
      },
    ],
    {
      cycleOffset: input.cycleOffset,
      dismissedTokens: input.dismissedTokens,
    },
  );
}

export function useComposerEaveControls(scopeKey: string) {
  const [dismissedState, setDismissedState] = useState<{
    readonly scopeKey: string;
    readonly tokens: readonly string[];
  }>(() => ({ scopeKey, tokens: [] }));
  const [cycleState, setCycleState] = useState<{
    readonly offset: number;
    readonly scopeKey: string;
  }>(() => ({ offset: 0, scopeKey }));

  const dismissedTokens = useMemo(
    () =>
      dismissedState.scopeKey === scopeKey
        ? new Set(dismissedState.tokens)
        : new Set<string>(),
    [dismissedState, scopeKey],
  );
  const cycleOffset = cycleState.scopeKey === scopeKey ? cycleState.offset : 0;

  const cycleNext = useCallback(() => {
    setCycleState((current) => ({
      offset: current.scopeKey === scopeKey ? current.offset + 1 : 1,
      scopeKey,
    }));
  }, [scopeKey]);

  const deferCurrent = useCallback(
    (winner: ComposerEaveWinner) => {
      if (!winner.deferrable) return;
      setCycleState({ offset: 0, scopeKey });
      setDismissedState((current) => {
        const base = current.scopeKey === scopeKey ? current.tokens : [];
        if (base.includes(winner.token)) return current;
        return { scopeKey, tokens: [...base, winner.token] };
      });
    },
    [scopeKey],
  );

  return { cycleNext, cycleOffset, deferCurrent, dismissedTokens };
}

export function useMeetingRoutineEaveState(input: {
  readonly accountId: string;
  readonly busy: boolean;
  readonly client: TeamHubClient;
  readonly enabled: boolean;
  readonly offerRoutine: boolean;
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const scopeKey = `${input.accountId}:${input.tenantId}:${input.roomId}`;
  const [savedState, setSavedState] = useState<{
    readonly id: string | null;
    readonly scopeKey: string;
  }>(() => ({
    id: readStoredMeetingRoutineId(
      input.accountId,
      input.tenantId,
      input.roomId,
    ),
    scopeKey,
  }));
  const [dismissedState, setDismissedState] = useState<{
    readonly dismissed: boolean;
    readonly scopeKey: string;
  }>(() => ({
    dismissed: readMeetingRoutineDismissed(
      input.accountId,
      input.tenantId,
      input.roomId,
    ),
    scopeKey,
  }));
  const [editingState, setEditingState] = useState<{
    readonly editing: boolean;
    readonly scopeKey: string;
  }>(() => ({ editing: false, scopeKey }));

  const savedId =
    savedState.scopeKey === scopeKey
      ? savedState.id
      : readStoredMeetingRoutineId(
          input.accountId,
          input.tenantId,
          input.roomId,
        );
  const dismissed =
    dismissedState.scopeKey === scopeKey
      ? dismissedState.dismissed
      : readMeetingRoutineDismissed(
          input.accountId,
          input.tenantId,
          input.roomId,
        );
  const editing =
    editingState.scopeKey === scopeKey ? editingState.editing : false;

  const query = useQuery({
    ...roomRoutinesQueryOptions(input.client, input.tenantId, input.roomId),
    enabled: Boolean(input.enabled && savedId),
  });
  const hasSavedRoutine = Boolean(
    findEditableSavedMeetingRoutine(query.data?.items, savedId),
  );
  const active = Boolean(
    input.enabled &&
    isMeetingRoutineVisible({
      busy: input.busy,
      dismissed,
      editing,
      hasSavedRoutine,
      loadingSavedRoutine: Boolean(savedId && query.isLoading),
      suggest: input.offerRoutine,
    }),
  );

  const markDismissed = useCallback(() => {
    setDismissedState({ dismissed: true, scopeKey });
  }, [scopeKey]);
  const setEditing = useCallback(
    (next: boolean) => {
      setEditingState({ editing: next, scopeKey });
    },
    [scopeKey],
  );
  const setSavedId = useCallback(
    (next: string | null) => {
      setSavedState({ id: next, scopeKey });
    },
    [scopeKey],
  );

  return { active, markDismissed, savedId, setEditing, setSavedId };
}

export function buildComposerActiveChipsNode(input: {
  readonly computerBlocked: boolean;
  readonly computerCopyLabel: string;
  readonly computerId?: string;
  readonly computerSelectedName?: string;
  readonly computerShortId?: string;
  readonly onClearComputer: () => void;
  readonly onOpenPrivacy: () => void;
  readonly privacyStatus: ComposerPrivacyShieldStatus;
  readonly t: Translate;
}): ReactNode {
  const { privacyStatus, t } = input;
  const privacyChip: ComposerActiveSelectionChipsProps["privacyChip"] =
    privacyStatus.hasDanger
      ? {
          label:
            privacyStatus.labelText ??
            t(composerArbiterMessages.privacyChipReview),
          onOpen: input.onOpenPrivacy,
          tone: "danger",
        }
      : privacyStatus.hasDirectDraftWarning
        ? {
            label:
              privacyStatus.labelText ??
              t(composerArbiterMessages.privacyChipDirect),
            onOpen: input.onOpenPrivacy,
            tone: "warning",
          }
        : privacyStatus.hasDraftRedaction
          ? {
              label:
                privacyStatus.labelText ??
                t(composerArbiterMessages.privacyChipStrict),
              onOpen: input.onOpenPrivacy,
              tone: "success",
            }
          : privacyStatus.isPaused
            ? {
                label: t(composerArbiterMessages.privacyChipPaused),
                onOpen: input.onOpenPrivacy,
                tone: "warning",
              }
            : privacyStatus.isStrict
              ? {
                  label: t(composerArbiterMessages.privacyChipStrict),
                  onOpen: input.onOpenPrivacy,
                  tone: "success",
                }
              : undefined;

  const targetComputer: ComposerActiveSelectionChipsProps["targetComputer"] =
    input.computerId
      ? {
          blocked: input.computerBlocked,
          id: input.computerId,
          label: input.computerSelectedName ?? input.computerCopyLabel,
          onClear: input.onClearComputer,
          shortId: input.computerShortId || undefined,
        }
      : undefined;

  if (!targetComputer && !privacyChip) return undefined;
  return (
    <ComposerActiveSelectionChips
      privacyChip={privacyChip}
      targetComputer={targetComputer}
    />
  );
}

type ComputerOption = Pick<
  TeamHubLocalComputerPage["items"][number],
  "computer_id" | "display_name" | "status" | "upgrade_required"
>;

export function renderComposerPlusMenuNode(input: {
  readonly airlockOverviewAvailable: boolean;
  readonly computer: {
    readonly choose: (id?: string) => void;
    readonly computers: readonly ComputerOption[];
    readonly copy: {
      readonly automatic: string;
      readonly offline: string;
      readonly online: string;
    };
    readonly id?: string;
    readonly selected?: { readonly display_name: string };
  };
  readonly localJuryEnabled: boolean;
  readonly onOpenJury: () => void;
  readonly onOpenPrivacy: () => void;
  readonly plusCtx: ComposerPlusMenuRenderContext;
  readonly privacyStatus: ComposerPrivacyShieldStatus;
}): ReactNode {
  const { computer, plusCtx, privacyStatus } = input;
  const computerConfig: ComposerPlusMenuComputerConfig | undefined =
    computer.id || computer.computers.length > 0
      ? {
          automaticLabel: computer.copy.automatic,
          items: computer.computers.map((item) => ({
            id: item.computer_id,
            label: item.display_name,
            onSelect: () => computer.choose(item.computer_id),
            online: item.status === "online" && !item.upgrade_required,
            selected: item.computer_id === computer.id,
            shortId: item.computer_id.slice(-8),
          })),
          offlineLabel: computer.copy.offline,
          onSelectAutomatic: () => computer.choose(undefined),
          onlineLabel: computer.copy.online,
          selectedId: computer.id,
          selectedLabel: computer.selected?.display_name,
        }
      : undefined;

  return (
    <ComposerPlusMenuLingerx
      computer={computerConfig}
      disabled={plusCtx.disabled}
      expandWritingDisabled={!plusCtx.expandWritingAvailable}
      onAttachFiles={plusCtx.onAttachFiles}
      onExpandWriting={
        plusCtx.expandWritingAvailable ? plusCtx.onExpandWriting : undefined
      }
      onOpenJury={input.localJuryEnabled ? input.onOpenJury : undefined}
      onOpenTemplates={plusCtx.onOpenTemplates}
      onReferenceDocument={plusCtx.onReferenceDocument}
      privacy={{
        attention: privacyStatus.attention,
        available: privacyStatus.available || input.airlockOverviewAvailable,
        isDirect: privacyStatus.isDirect,
        isPaused: privacyStatus.isPaused,
        isStrict: privacyStatus.isStrict,
        onOpen: input.onOpenPrivacy,
      }}
      promptOptimize={plusCtx.promptOptimize}
    />
  );
}

export interface ComposerEaveHostProps {
  readonly accountId: string;
  readonly activeEave: ComposerEaveWinner | null;
  readonly activeGoal: {
    readonly activeGoal: Parameters<typeof ActiveGoalBar>[0]["activeGoal"];
    readonly dismissErrorNotice: () => void;
    readonly dismissTerminalState: () => void;
    readonly errorNotice: string | null;
    readonly forceStopEscalated: boolean;
    readonly forceStopPending: boolean;
    readonly requestForceStop: () => void;
    readonly requestSoftCancel: () => void;
    readonly showForceStop: boolean;
    readonly softCancelPending: boolean;
  };
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly agentDirectoryError: {
    readonly dismissed: boolean;
    readonly errorKey: number;
    readonly isError: boolean;
    readonly onDismiss: () => void;
    readonly onRetry: () => void;
  };
  readonly airlockOverview: PrivacyRouterOverview | undefined;
  readonly busy: boolean;
  readonly canCycleEave?: boolean;
  readonly client: TeamHubClient;
  readonly computerNotice: ReactNode;
  readonly currentActorId?: string;
  readonly deferredDraftBody: string;
  readonly directAgentPeer?: TeamHubActorRef;
  readonly directAgentRegistration?: TeamHubTenantAgent;
  readonly hasCorrectionRule: boolean;
  readonly highRiskSendNotice: ReactNode;
  readonly isDirectRoom: boolean;
  readonly isRoomOwner: boolean;
  readonly liveDraftBody: string;
  readonly localQueueScopeKey: string;
  readonly manualContinueNotice:
    | (AirlockManualContinueNotice & { readonly shownInRoomId: string })
    | null;
  readonly manualContinueOriginRoomId?: string;
  readonly manualContinueOriginRoomName?: string;
  readonly meetingRoutine: {
    readonly busy: boolean;
    readonly enabled: boolean;
    readonly onDismiss: () => void;
    readonly onEditingChange: (editing: boolean) => void;
    readonly onSavedIdChange: (id: string | null) => void;
    readonly roomName: string;
    readonly suggest: boolean;
  };
  readonly modelRecoveryHasPrivacyReview: boolean;
  readonly modelRecoveryNode: ReactNode;
  readonly modelSetupIssue?: {
    readonly computer_id: string;
    readonly display_name: string;
  };
  readonly onAutoResumeAfterDecision: (
    decision: PendingAirlockDecision,
    receipt: AirlockDecisionReceipt,
  ) => Promise<AirlockAutoResumeResult>;
  readonly onConfirmHighRiskSend: (masked: boolean) => void;
  readonly onCycleNextEave: () => void;
  readonly onDeferCurrentEave: (winner: ComposerEaveWinner) => void;
  readonly onDismissManualContinue: () => void;
  readonly onDismissQuoteExpired: () => void;
  readonly onDismissShareableDocumentsError: () => void;
  readonly onEditHighRiskDraft: () => void;
  readonly onManualContinueRequired: (
    notice: AirlockManualContinueNotice,
  ) => void;
  readonly onNavigateToRoom: (roomId: string) => void;
  readonly onReplaceDraftBody: (body: string) => void;
  readonly onRetryShareableDocuments: () => void;
  readonly orderedMessages: readonly TeamHubMessage[];
  readonly outboxReviewNode: ReactNode;
  readonly pendingAirlockDecisions: readonly PendingAirlockDecision[];
  readonly pendingHighRiskSend: {
    readonly channel: PrivacyChannelStatus;
    readonly preview: AirlockRedactionPreview;
  } | null;
  readonly privacyBannerNode: ReactNode;
  readonly privacyChannel: PrivacyChannelStatus;
  readonly privacyHeld: boolean;
  readonly queuedCount: number;
  readonly queuedMessages: {
    readonly actionError: string | null;
    readonly cancelMessage: (messageId: string) => void;
    readonly dismissError: () => void;
    readonly pendingActionByMessageId: Readonly<
      Record<string, "steer" | "cancel">
    >;
    readonly steerMessage: (messageId: string) => void;
    readonly visibleItems: readonly TeamHubRoomQueuedMessage[];
  };
  readonly recoveredEditBanner: ReactNode;
  readonly renderCrewProactiveCard?: (busy: boolean) => ReactNode;
  readonly renderDockedApproval?: (controls: ReactNode) => ReactNode;
  readonly roomId: string;
  readonly roomSharingText: string;
  readonly runtimeSlash: {
    readonly confirmFreshChat: () => void;
    readonly dismissNotice: () => void;
    readonly notice: RuntimeSlashNotice | null;
  };
  readonly shouldMountRecovery: boolean;
  readonly showRoomSharing: boolean;
  readonly simpleMode: boolean;
  readonly suggestionBusy: boolean;
  readonly tenantId: string;
}

/**
 * Single-slot eave host mounted above `MessageComposer`.
 *
 * Keeps `ModelRecoveryComposerSlot` mounted at one stable React tree position
 * so queue timers and edit state never remount across eave transitions, while
 * rendering strictly one visible eave strip at a time (co-showing queued-item
 * privacy review alongside a held composer draft when both need Tier-1 consent).
 */
export function ComposerEaveHost(props: ComposerEaveHostProps) {
  const t = useT();
  const { activeEave, queuedCount } = props;
  const isModelRecoveryActive = activeEave?.kind === "model_recovery";
  const isDockedApprovalActive = activeEave?.kind === "docked_approval";
  const showDualPrivacyQueueReview =
    activeEave?.kind === "privacy_hold" && props.modelRecoveryHasPrivacyReview;
  const recoverySlotVisible =
    isModelRecoveryActive || showDualPrivacyQueueReview;

  let stripContent: ReactNode = null;
  if (activeEave && !isModelRecoveryActive && !isDockedApprovalActive) {
    switch (activeEave.kind) {
      case "high_risk_send_guard":
        stripContent = props.pendingHighRiskSend ? (
          <ComposerHighRiskSendGuard
            channel={props.pendingHighRiskSend.channel}
            onEditDraft={props.onEditHighRiskDraft}
            onMaskAndSend={() => props.onConfirmHighRiskSend(true)}
            onSendOriginal={() => props.onConfirmHighRiskSend(false)}
            preview={props.pendingHighRiskSend.preview}
          />
        ) : null;
        break;
      case "airlock_manual_continue":
        stripContent = props.manualContinueNotice ? (
          <AirlockManualContinueBanner
            onDismiss={props.onDismissManualContinue}
            onNavigateToOriginRoom={
              props.manualContinueOriginRoomId &&
              props.manualContinueOriginRoomName
                ? () => {
                    props.onDismissManualContinue();
                    if (props.manualContinueOriginRoomId) {
                      props.onNavigateToRoom(props.manualContinueOriginRoomId);
                    }
                  }
                : undefined
            }
            originRoomName={props.manualContinueOriginRoomName}
          />
        ) : null;
        break;
      case "airlock_decision":
        stripContent = props.airlockOverview?.computer_id ? (
          <RoomAirlockDecisionBanner
            computerId={props.airlockOverview.computer_id}
            currentRoomId={props.roomId}
            decisions={props.pendingAirlockDecisions}
            onAutoResume={props.onAutoResumeAfterDecision}
            onManualContinueRequired={props.onManualContinueRequired}
            tenantId={props.tenantId}
          />
        ) : null;
        break;
      case "outbox_review":
        stripContent = props.outboxReviewNode;
        break;
      case "privacy_hold":
        stripContent = props.privacyBannerNode;
        break;
      case "live_airlock_bar":
        stripContent = props.airlockOverview ? (
          <ComposerLiveAirlockBar
            channel={props.privacyChannel}
            draftBody={props.deferredDraftBody}
            onMaskInDraft={props.onReplaceDraftBody}
            overview={props.airlockOverview}
          />
        ) : null;
        break;
      case "high_risk_send_notice":
        stripContent = props.highRiskSendNotice;
        break;
      case "queued_messages":
        stripContent = (
          <QueuedMessagesBar
            actionError={props.queuedMessages.actionError}
            actorDisplayNames={props.actorDisplayNames}
            canManageAll={props.isDirectRoom || props.isRoomOwner}
            currentActorId={props.currentActorId}
            embedded
            items={props.queuedMessages.visibleItems}
            onCancel={props.queuedMessages.cancelMessage}
            onDismissError={props.queuedMessages.dismissError}
            onSteer={props.queuedMessages.steerMessage}
            pendingActionByMessageId={
              props.queuedMessages.pendingActionByMessageId
            }
            showTargetAgents={!props.isDirectRoom}
          />
        );
        break;
      case "active_goal":
        stripContent = (
          <ActiveGoalBar
            activeGoal={props.activeGoal.activeGoal}
            embedded
            errorNotice={props.activeGoal.errorNotice}
            forceStopEscalated={props.activeGoal.forceStopEscalated}
            forceStopPending={props.activeGoal.forceStopPending}
            onDismissError={props.activeGoal.dismissErrorNotice}
            onDismissTerminal={props.activeGoal.dismissTerminalState}
            onForceStop={props.activeGoal.requestForceStop}
            onSoftCancel={props.activeGoal.requestSoftCancel}
            showForceStop={props.activeGoal.showForceStop}
            softCancelPending={props.activeGoal.softCancelPending}
          />
        );
        break;
      case "recovered_edit_draft":
        stripContent = props.recoveredEditBanner;
        break;
      case "target_computer_notice":
        stripContent = props.computerNotice;
        break;
      case "runtime_slash_notice":
        stripContent = props.runtimeSlash.notice ? (
          <RuntimeSlashNoticeBanner
            notice={props.runtimeSlash.notice}
            onConfirmFreshChat={props.runtimeSlash.confirmFreshChat}
            onDismiss={props.runtimeSlash.dismissNotice}
          />
        ) : null;
        break;
      case "quote_expired":
        stripContent = (
          <QuoteExpiredNotice onDismiss={props.onDismissQuoteExpired} />
        );
        break;
      case "shareable_documents_error":
        stripContent = (
          <ChatComposerNotice
            action={
              <ChatNoticeRetryButton
                onClick={props.onRetryShareableDocuments}
              />
            }
            onDismiss={props.onDismissShareableDocumentsError}
            role="alert"
            tone="danger"
          >
            {t(composerMessages.documentsOutsideRoomFailed)}
          </ChatComposerNotice>
        );
        break;
      case "agent_directory_error":
        stripContent = (
          <RoomChatComposerNotices
            agentDirectoryError={props.agentDirectoryError.isError}
            dismissed={props.agentDirectoryError.dismissed}
            errorKey={props.agentDirectoryError.errorKey}
            onDismiss={props.agentDirectoryError.onDismiss}
            onRetryAgents={props.agentDirectoryError.onRetry}
          />
        );
        break;
      case "model_setup":
        stripContent = props.modelSetupIssue ? (
          <ModelSetup
            computerId={props.modelSetupIssue.computer_id}
            computer={props.modelSetupIssue.display_name}
            tenantId={props.tenantId}
          />
        ) : null;
        break;
      case "meeting_routine":
        stripContent =
          props.directAgentPeer && props.meetingRoutine.enabled ? (
            <MeetingRoutine
              key={JSON.stringify([
                props.accountId,
                props.tenantId,
                props.roomId,
              ])}
              suggest={props.meetingRoutine.suggest}
              onDismiss={props.meetingRoutine.onDismiss}
              onEditingChange={props.meetingRoutine.onEditingChange}
              onSavedIdChange={props.meetingRoutine.onSavedIdChange}
              busy={props.meetingRoutine.busy}
              accountId={props.accountId}
              roomId={props.roomId}
              tenantId={props.tenantId}
              roomName={props.meetingRoutine.roomName}
              agent={props.directAgentPeer}
            />
          ) : null;
        break;
      default:
        stripContent = null;
    }
  }

  const regionLabel = t(composerArbiterMessages.eaveRegionLabel);

  return (
    <>
      {props.shouldMountRecovery ? (
        <div
          {...(isModelRecoveryActive && activeEave
            ? composerEaveRegionProps(activeEave, queuedCount, regionLabel)
            : { "aria-hidden": recoverySlotVisible ? undefined : true })}
          className={
            recoverySlotVisible
              ? isModelRecoveryActive
                ? "room-readable relative mb-1.5 transition-opacity duration-150 motion-reduce:transition-none"
                : "mb-1.5"
              : "hidden"
          }
        >
          <div
            className={
              isModelRecoveryActive
                ? "mx-2.5 flex flex-col gap-1 rounded-xl border border-border bg-app-surface-soft px-2.5 py-1.5 text-xs transition-colors duration-150 motion-reduce:transition-none"
                : undefined
            }
          >
            <div
              className={
                isModelRecoveryActive
                  ? "flex min-h-6 min-w-0 items-center justify-between gap-2"
                  : undefined
              }
            >
              <div className="min-w-0 flex-1">{props.modelRecoveryNode}</div>
              {isModelRecoveryActive && activeEave ? (
                <ComposerEaveQueueControls
                  activeEave={activeEave}
                  canCycle={props.canCycleEave}
                  onCycleNext={props.onCycleNextEave}
                  onDeferCurrent={props.onDeferCurrentEave}
                  queuedCount={queuedCount}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {props.renderDockedApproval ? (
        <div
          {...(isDockedApprovalActive && activeEave
            ? composerEaveRegionProps(activeEave, queuedCount, regionLabel)
            : { "aria-hidden": true, className: "hidden" })}
        >
          {props.renderDockedApproval(
            isDockedApprovalActive && activeEave ? (
              <ComposerEaveQueueControls
                activeEave={activeEave}
                queuedCount={queuedCount}
              />
            ) : null,
          )}
        </div>
      ) : null}

      {activeEave &&
      !isModelRecoveryActive &&
      !isDockedApprovalActive &&
      stripContent ? (
        <Suspense fallback={null}>
          <ComposerEaveStrip
            activeEave={activeEave}
            canCycle={props.canCycleEave}
            onCycleNext={props.onCycleNextEave}
            onDeferCurrent={props.onDeferCurrentEave}
            queuedCount={queuedCount}
          >
            {stripContent}
          </ComposerEaveStrip>
        </Suspense>
      ) : !activeEave ? (
        /* Tier 5 self-gating suggestions mount only when no higher-priority eave is active. */
        <>
          {!props.simpleMode &&
            props.renderCrewProactiveCard?.(props.suggestionBusy)}
          {props.simpleMode ? (
            <Suspense fallback={null}>
              <SimpleModeCheckupNotice
                busy={props.suggestionBusy}
                renderSuggestion={props.renderCrewProactiveCard}
                tenantId={props.tenantId}
              />
            </Suspense>
          ) : null}
          {props.hasCorrectionRule && props.directAgentPeer ? (
            <Suspense fallback={null}>
              <CorrectionRuleCard
                currentActorId={props.currentActorId}
                directAgent={props.directAgentRegistration}
                hidden={false}
                messages={props.orderedMessages}
                roomId={props.roomId}
                tenantId={props.tenantId}
              />
            </Suspense>
          ) : null}
          {props.showRoomSharing && !props.privacyHeld ? (
            <Suspense fallback={null}>
              <RoomSharing
                key={props.localQueueScopeKey}
                client={props.client}
                accountId={props.accountId}
                tenantId={props.tenantId}
                roomId={props.roomId}
                text={props.roomSharingText}
              />
            </Suspense>
          ) : null}
        </>
      ) : null}
    </>
  );
}
