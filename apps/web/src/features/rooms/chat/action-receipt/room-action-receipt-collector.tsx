import { useEffect, useMemo } from "react";

import { useActivity } from "@/features/system-monitor/network-activity";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

import { deriveRoomActionReceipts } from "./action-receipt-model";
import { upsertMessageActionReceipts } from "./action-receipt-store";

const EMPTY_NETWORK_EVENTS: readonly never[] = [];

/**
 * Lazy-loaded zero-DOM collector that links runtime presentation activity
 * records, settled decision cards, and LingerX Network Activity into the
 * volatile per-message Action Receipt store. Shares the TanStack Query cache
 * key with ComposerNetwork so no extra network polling occurs.
 */
export function RoomActionReceiptCollector({
  client,
  messages,
  roomId,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly messages: readonly TeamHubMessage[];
  readonly roomId: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly tenantId: string;
}) {
  const hasActiveRun = runStatuses.some((run) => run.status === "active");
  const activity = useActivity(client, tenantId, {
    pollIntervalMs: hasActiveRun ? 1000 : false,
  });
  const activityData = activity.query.data;
  const networkEvents = Array.isArray(activityData?.events)
    ? activityData.events
    : EMPTY_NETWORK_EVENTS;
  const networkObserved = Boolean(
    activity.local && activityData?.server && !activityData.interrupted,
  );

  const receipts = useMemo(
    () =>
      deriveRoomActionReceipts({
        messages,
        networkEvents,
        networkObserved,
        roomId,
        runStatuses,
        runtimePresentationEventsByRunStatusId,
      }),
    [
      messages,
      networkEvents,
      networkObserved,
      roomId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
    ],
  );

  useEffect(() => {
    if (receipts.length > 0) {
      upsertMessageActionReceipts(receipts);
    }
  }, [receipts]);

  return null;
}
