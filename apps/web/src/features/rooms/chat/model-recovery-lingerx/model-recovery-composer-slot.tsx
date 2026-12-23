import type { MutableRefObject } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import type { LocalComputer } from "../../members/agent-move-target";
import type { MessageComposition } from "../message-composer";
import { LocalQueueBar, type LocalQueueEnqueueFn } from "./local-queue-bar";
import type { LocalQueueScope } from "./local-queue-storage";
import { ModelRecoveryStrip } from "./model-recovery-strip";

export { enqueueLocalQueueItem } from "./local-queue-storage";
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
  readonly onOpenLocalModels?: () => void;
  readonly onOpenModelSwitcher?: () => void;
  readonly onSendMessage: (
    composition: MessageComposition,
  ) => Promise<boolean | void> | boolean | void;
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
  >;
  readonly roomStatus?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly sharedUpdateInFlightRef?: MutableRefObject<boolean>;
  readonly tenantId: string;
}

/**
 * Single React.lazy() entry point rendered above the Room composer only when
 * a failed run or local queued prompts exist. Keeps the entire feature (UI,
 * classifier, local queue persistence, i18n messages, and CSS) out of the
 * Initial JS/CSS and Room Chat static closure budgets.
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
  onOpenLocalModels,
  onOpenModelSwitcher,
  onSendMessage,
  orderedMessages,
  queueScope,
  room,
  roomStatus,
  runStatuses,
  sharedUpdateInFlightRef,
  tenantId,
}: ModelRecoveryComposerSlotProps) {
  return (
    <>
      <LocalQueueBar
        agentWorking={agentWorking}
        canCompose={canCompose}
        directAgentId={directAgentRegistration?.actor.id}
        enqueueRef={enqueueRef}
        eventsByRunStatusId={eventsByRunStatusId}
        onHasItemsChange={onHasLocalQueueItemsChange}
        onSendMessage={onSendMessage}
        runStatuses={runStatuses}
        scope={queueScope}
      />
      <ModelRecoveryStrip
        agentWorking={agentWorking}
        client={client}
        computers={computers}
        currentActorId={currentActorId}
        directAgentRegistration={directAgentRegistration}
        directPeerDeleted={directPeerDeleted}
        directPeerUnavailable={directPeerUnavailable}
        eventsByRunStatusId={eventsByRunStatusId}
        onOpenLocalModels={onOpenLocalModels}
        onOpenModelSwitcher={onOpenModelSwitcher}
        onResendPrompt={(promptText) =>
          onSendMessage({
            body: promptText,
            files: [],
            mentions: [],
          })
        }
        orderedMessages={orderedMessages}
        room={room}
        roomStatus={roomStatus}
        runStatuses={runStatuses}
        sharedUpdateInFlightRef={sharedUpdateInFlightRef}
        tenantId={tenantId}
      />
    </>
  );
}
