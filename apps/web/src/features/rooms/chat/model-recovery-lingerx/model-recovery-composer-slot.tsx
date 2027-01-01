import type { usePrivacyHold } from "../../privacy-hold-lingerx/use-privacy-hold";
import { useQuery } from "@tanstack/react-query";
import { type MutableRefObject, useEffect, useMemo, useState } from "react";

import { showToast } from "@/components/ui/toast-store";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import { getLocalQueueAuthEpoch } from "@/features/rooms/room-drafts";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import type { LocalComputer } from "../../members/agent-move-target";
import type { MessageComposition } from "../message-composer";
import type { RoomChatConversationState } from "../use-room-chat-conversation-state";
import type { RoomChatData } from "../use-room-chat-data";
import type { RoomChatTimelineActions } from "../use-room-chat-timeline-actions";
import {
  LocalQueueBar,
  type LocalQueueEnqueueFn,
  type LocalQueueSendResult,
} from "./local-queue-bar";
import {
  enqueueLocalQueueItem,
  localQueueStorageKey,
  type LocalQueueScope,
  type TrackedDispatchedTurn,
} from "./local-queue-storage";
import {
  isLocalModelTarget,
  resolveQueueBlockingRunState,
} from "./model-recovery-classifier";
import { modelRecoveryLingerxMessages as m } from "./model-recovery-lingerx.messages";
import {
  buildLocalModelsCenterHref,
  ModelRecoveryStrip,
} from "./model-recovery-strip";

export { enqueueLocalQueueItem };

export function notifyQueueMixedOrderBlocked(): void {
  showToast({
    message: translate(m.queueMixedOrderBlockedError),
    tone: "neutral",
  });
}

export function notifyQueueEnqueueFailure(
  reason:
    | "empty"
    | "invalid_scope"
    | "limit_exceeded"
    | "stale_epoch"
    | "storage_error",
): void {
  if (reason === "limit_exceeded") {
    showToast({ message: translate(m.queueFullError), tone: "neutral" });
  } else if (reason === "storage_error") {
    showToast({ message: translate(m.queueStorageError), tone: "neutral" });
  }
}

/**
 * Epoch-guarded async enqueue invoked after lazy-loading this chunk on the
 * first queued submission. Discards stale enqueues if the user logged out or
 * switched account/room while the dynamic import was in flight.
 */
export function enqueueDeferredLocalQueue(input: {
  readonly agentWorking?: boolean;
  readonly capturedAuthEpoch: number;
  readonly capturedScopeKey: string;
  readonly composition: MessageComposition;
  readonly directAgentId?: string;
  readonly getLatestScopeKey: () => string;
  readonly roomId?: string;
  readonly runStatuses?: readonly TeamHubRunStatus[];
  readonly scope: LocalQueueScope;
}): boolean {
  if (
    getLocalQueueAuthEpoch() !== input.capturedAuthEpoch ||
    input.getLatestScopeKey() !== input.capturedScopeKey
  ) {
    return false;
  }
  // Cold-path parity with LocalQueueBar hot enqueue: compute the active-run
  // tracker up front and install it ATOMICALLY inside `enqueueLocalQueueItem`
  // after owner reconciliation (so cross-tenant/foreign-owner reconciliation
  // that bumps `authEpoch` never drops tracker X).
  const blocking = resolveQueueBlockingRunState({
    agentId: input.directAgentId,
    roomId: input.roomId,
    runStatuses: input.runStatuses ?? [],
  });
  const initialTrackedTurn: TrackedDispatchedTurn | null =
    input.agentWorking || blocking.kind === "working"
      ? {
          kind: "existing_active_run",
          targetRunId: blocking.kind === "working" ? blocking.runId : null,
        }
      : null;
  const res = enqueueLocalQueueItem(
    input.scope,
    {
      ...input.composition,
      initialTrackedTurn,
    },
    input.capturedAuthEpoch,
  );
  if (!res.ok) {
    notifyQueueEnqueueFailure(res.reason);
    return false;
  }
  return true;
}

export interface ModelRecoveryComposerSlotProps {
  readonly privacy?: ReturnType<typeof usePrivacyHold>;
  readonly actions: RoomChatTimelineActions;
  readonly agentWorking: boolean;
  readonly computers: readonly LocalComputer[] | undefined;
  readonly data: RoomChatData;
  readonly enqueueRef: MutableRefObject<LocalQueueEnqueueFn | null>;
  readonly onHasLocalQueueItemsChange: (hasItems: boolean) => void;
  readonly onVisibilityChange?: (state: {
    readonly hasPrivacyReview: boolean;
    readonly hasVisibleContent: boolean;
  }) => void;
  readonly onNavigate?: (href: string) => void;
  readonly onOpenModelSwitcher?: () => void;
  readonly onSendGuardedMessage: (
    composition: MessageComposition,
    options?: {
      readonly bypassLocalQueueRouting?: boolean;
      readonly confirmStillValid?: () => boolean;
      readonly targetIsLocalOverride?: boolean;
      readonly targetRuntimeLabel?: string;
    },
  ) => Promise<LocalQueueSendResult> | LocalQueueSendResult;
  readonly queueScope: LocalQueueScope;
  readonly roomStatus?: string;
  readonly sharedUpdateInFlightRef?: MutableRefObject<boolean>;
  readonly state: RoomChatConversationState;
}

/**
 * Single React.lazy() entry point rendered above the Room composer only when
 * a current foreground failure or local queued prompts exist. Keeps the entire
 * feature (UI, classifier, local queue persistence, i18n messages, and turn
 * store) out of the Initial JS/CSS and Room Chat static closure budgets.
 */
export function ModelRecoveryComposerSlot({
  actions,
  agentWorking,
  computers,
  data,
  enqueueRef,
  onHasLocalQueueItemsChange,
  onVisibilityChange,
  onNavigate,
  onOpenModelSwitcher,
  onSendGuardedMessage,
  privacy,
  queueScope,
  roomStatus,
  sharedUpdateInFlightRef,
  state,
}: ModelRecoveryComposerSlotProps) {
  const { client, room, tenantId } = data;
  const { agentStreaming, currentActorId, delivery, dock, orderedMessages } =
    state;
  const { directAgentRegistration, directPeerState } = actions;
  const scopeKey = localQueueStorageKey(queueScope);
  const canCompose =
    !directPeerState.deleted && !directPeerState.directoryUnavailable;

  const outgoingInFlightKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const msg of delivery.outgoing) {
      if (msg.status === "sending" && msg.idempotencyKey) {
        keys.add(msg.idempotencyKey);
      }
    }
    return keys;
  }, [delivery.outgoing]);

  const placement = directAgentRegistration?.runtime?.placement;
  const runtimeType =
    placement?.type === "local" ? placement.runtime_type : undefined;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const cachedLocalModels = useQuery({
    ...localModelsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: false,
  });
  const cachedLocalCatalog = useMemo(
    () =>
      (cachedLocalModels.data?.models ?? []).flatMap((item) =>
        item?.model?.id ? [{ id: item.model.id, name: item.model.name }] : [],
      ),
    [cachedLocalModels.data],
  );
  const configuredModel = directAgentRegistration?.runtime?.model ?? "";
  const targetIsLocal = directAgentRegistration
    ? isLocalModelTarget(
        runtimeType,
        configuredModel,
        cachedLocalCatalog,
        directAgentRegistration.actor.id,
      )
    : undefined;
  const targetModelIdentity = directAgentRegistration
    ? `${directAgentRegistration.actor.id}:${directAgentRegistration.configuration_revision}:${runtimeType ?? "remote"}:${configuredModel}`
    : "";

  const [queueVisibility, setQueueVisibility] = useState({
    hasPrivacyReview: false,
    hasVisibleContent: false,
  });
  const [stripVisible, setStripVisible] = useState(false);

  useEffect(() => {
    onVisibilityChange?.({
      hasPrivacyReview: queueVisibility.hasPrivacyReview,
      hasVisibleContent: queueVisibility.hasVisibleContent || stripVisible,
    });
  }, [
    onVisibilityChange,
    queueVisibility.hasPrivacyReview,
    queueVisibility.hasVisibleContent,
    stripVisible,
  ]);

  return (
    <>
      <LocalQueueBar
        privacy={privacy}
        agentWorking={agentWorking}
        canCompose={canCompose}
        client={client}
        directAgentId={directAgentRegistration?.actor.id}
        enqueueRef={enqueueRef}
        eventsByRunStatusId={dock.runtimePresentationEventsByRunStatusId}
        onHasItemsChange={onHasLocalQueueItemsChange}
        onVisibilityChange={setQueueVisibility}
        onSendMessage={(composition, options) =>
          onSendGuardedMessage(composition, {
            bypassLocalQueueRouting: true,
            confirmStillValid: options?.confirmStillValid,
          })
        }
        outgoingInFlightKeys={outgoingInFlightKeys}
        roomId={room.id}
        roomStatus={roomStatus}
        runStatuses={agentStreaming.runStatuses}
        runStatusesSynchronized={agentStreaming.synchronized}
        scope={queueScope}
        sharedUpdateInFlightRef={sharedUpdateInFlightRef}
        targetIsLocal={targetIsLocal}
        targetModelIdentity={targetModelIdentity}
      />
      <ModelRecoveryStrip
        accountId={queueScope.accountId}
        agentWorking={agentWorking}
        client={client}
        computers={computers}
        currentActorId={currentActorId}
        directAgentRegistration={directAgentRegistration}
        directPeerDeleted={directPeerState.deleted}
        directPeerUnavailable={directPeerState.directoryUnavailable}
        eventsByRunStatusId={dock.runtimePresentationEventsByRunStatusId}
        onHasVisibleContentChange={setStripVisible}
        onOpenLocalModels={(targetComputerId) => {
          const href = buildLocalModelsCenterHref(tenantId, targetComputerId);
          if (onNavigate) {
            onNavigate(href);
          } else if (typeof window !== "undefined") {
            window.location.assign(href);
          }
        }}
        onOpenModelSwitcher={
          directAgentRegistration &&
          currentActorId &&
          directAgentRegistration.created_by?.id === currentActorId
            ? onOpenModelSwitcher
            : undefined
        }
        onResendPrompt={(request) =>
          onSendGuardedMessage(
            {
              body: request.body,
              contextMessages: [],
              documentContexts: [],
              files: [],
              mentions: [],
              messageIdempotencyKey: request.messageIdempotencyKey,
              onCommitted: request.onCommitted,
            },
            {
              bypassLocalQueueRouting: true,
              confirmStillValid: request.confirmStillValid,
              targetIsLocalOverride: request.targetIsLocal,
              targetRuntimeLabel: request.targetRuntimeLabel,
            },
          )
        }
        orderedMessages={orderedMessages}
        room={room}
        roomStatus={roomStatus}
        runStatuses={agentStreaming.runStatuses}
        scopeKey={scopeKey}
        sharedUpdateInFlightRef={sharedUpdateInFlightRef}
        tenantId={tenantId}
      />
    </>
  );
}
