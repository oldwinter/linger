import { skipToken, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import {
  extractSandboxPassportFromComputers,
  type SandboxPassportSummary,
} from "@/features/helpers/guardrails-lingerx/sandbox-passport-model";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { useActivity } from "@/features/system-monitor/network-activity";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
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
  agents,
  client,
  messages,
  roomId,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
  tenantId,
}: {
  readonly agents?: readonly TeamHubTenantAgent[];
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
  // Passive cache subscription: reads local computers inventory already
  // fetched by composer/guardrails/settings without issuing extra requests.
  const cachedComputers = useQuery<TeamHubLocalComputerPage>({
    queryFn: skipToken,
    queryKey: localComputersQueryKey(tenantId),
  });
  const sandboxPassportByActorId = useMemo(() => {
    const passports = new Map<string, SandboxPassportSummary>();
    for (const agent of agents ?? []) {
      const placement = agent.runtime?.placement;
      if (placement?.type !== "local") continue;
      const passport = extractSandboxPassportFromComputers(
        cachedComputers.data?.items,
        placement,
      );
      if (passport) passports.set(agent.actor.id, passport);
    }
    return passports;
  }, [agents, cachedComputers.data?.items]);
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
        sandboxPassportByActorId,
      }),
    [
      messages,
      networkEvents,
      networkObserved,
      roomId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      sandboxPassportByActorId,
    ],
  );

  useEffect(() => {
    if (receipts.length > 0) {
      upsertMessageActionReceipts(receipts);
    }
  }, [receipts]);

  return null;
}
