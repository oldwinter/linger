import type { MutableRefObject } from "react";

import { showToast } from "@/components/ui/toast-store";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import type { LocalComputer } from "../../members/agent-move-target";
import type { MessageComposition } from "../message-composer";
import {
  LocalQueueBar,
  type LocalQueueEnqueueFn,
  type LocalQueueSendResult,
} from "./local-queue-bar";
import {
  enqueueLocalQueueItem,
  localQueueStorageKey,
  type LocalQueueScope,
} from "./local-queue-storage";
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
  reason: "empty" | "invalid_scope" | "limit_exceeded" | "storage_error",
): void {
  if (reason === "limit_exceeded") {
    showToast({ message: translate(m.queueFullError), tone: "neutral" });
  } else if (reason === "storage_error") {
    showToast({ message: translate(m.queueStorageError), tone: "neutral" });
  }
}

export interface ModelRecoveryComposerSlotProps {
  readonly agentWorking: boolean;
  readonly canCompose: boolean;
  readonly client: TeamHubClient;
  readonly computers: readonly LocalComputer[] | undefined;
  readonly currentActorId?: string;
  readonly directAgentRegistration?: TeamHubTenantAgent;
  readonly directPeerDeleted?: boolean;
  readonly directPeerUnavailable?: boolean;
  readonly enqueueRef: MutableRefObject<LocalQueueEnqueueFn | null>;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly onHasLocalQueueItemsChange: (hasItems: boolean) => void;
  readonly onNavigate?: (href: string) => void;
  readonly onOpenModelSwitcher?: () => void;
  readonly onSendGuardedMessage: (
    composition: MessageComposition,
    options?: {
      readonly targetIsLocalOverride?: boolean;
      readonly targetRuntimeLabel?: string;
    },
  ) => Promise<LocalQueueSendResult> | LocalQueueSendResult;
  readonly orderedMessages: readonly TeamHubMessage[];
  readonly queueScope: LocalQueueScope;
  readonly room: Pick<
    TeamHubRoom,
    | "archived_at"
    | "channel"
    | "direct_peer"
    | "direct_peer_archived"
    | "id"
    | "kind"
    | "participation"
  > & { readonly side_chat_of_room_id?: string | null };
  readonly roomStatus?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runStatusesSynchronized?: boolean;
  readonly sharedUpdateInFlightRef?: MutableRefObject<boolean>;
  readonly tenantId: string;
}

/**
 * Single React.lazy() entry point rendered above the Room composer only when
 * a current foreground failure or local queued prompts exist. Keeps the entire
 * feature (UI, classifier, local queue persistence, i18n messages, and turn
 * store) out of the Initial JS/CSS and Room Chat static closure budgets.
 */
export function ModelRecoveryComposerSlot({
  agentWorking,
  canCompose,
  client,
  computers,
  currentActorId,
  directAgentRegistration,
  directPeerDeleted,
  directPeerUnavailable,
  enqueueRef,
  eventsByRunStatusId,
  onHasLocalQueueItemsChange,
  onNavigate,
  onOpenModelSwitcher,
  onSendGuardedMessage,
  orderedMessages,
  queueScope,
  room,
  roomStatus,
  runStatuses,
  runStatusesSynchronized = true,
  sharedUpdateInFlightRef,
  tenantId,
}: ModelRecoveryComposerSlotProps) {
  const scopeKey = localQueueStorageKey(queueScope);
  return (
    <>
      <LocalQueueBar
        agentWorking={agentWorking}
        canCompose={canCompose}
        directAgentId={directAgentRegistration?.actor.id}
        enqueueRef={enqueueRef}
        eventsByRunStatusId={eventsByRunStatusId}
        onHasItemsChange={onHasLocalQueueItemsChange}
        onSendMessage={(composition) => onSendGuardedMessage(composition)}
        orderedMessages={orderedMessages}
        roomId={room.id}
        runStatuses={runStatuses}
        runStatusesSynchronized={runStatusesSynchronized}
        scope={queueScope}
        sharedUpdateInFlightRef={sharedUpdateInFlightRef}
      />
      <ModelRecoveryStrip
        accountId={queueScope.accountId}
        agentWorking={agentWorking}
        client={client}
        computers={computers}
        currentActorId={currentActorId}
        directAgentRegistration={directAgentRegistration}
        directPeerDeleted={directPeerDeleted}
        directPeerUnavailable={directPeerUnavailable}
        eventsByRunStatusId={eventsByRunStatusId}
        onOpenLocalModels={(computerId) => {
          const href = buildLocalModelsCenterHref(tenantId, computerId);
          if (onNavigate) {
            onNavigate(href);
          } else if (typeof window !== "undefined") {
            window.location.assign(href);
          }
        }}
        onOpenModelSwitcher={onOpenModelSwitcher}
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
              targetIsLocalOverride: request.targetIsLocal,
              targetRuntimeLabel: request.targetRuntimeLabel,
            },
          )
        }
        orderedMessages={orderedMessages}
        room={room}
        roomStatus={roomStatus}
        runStatuses={runStatuses}
        scopeKey={scopeKey}
        sharedUpdateInFlightRef={sharedUpdateInFlightRef}
        tenantId={tenantId}
      />
    </>
  );
}
