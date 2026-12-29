import { useRoomRunStatusCollection } from "../runtime-status/use-room-run-statuses";
import {
  normalizeRuntimePresentationMessageIds,
  useRoomMessageRunStatuses,
} from "../runtime-status/use-room-message-run-statuses";
import { useRoomRuntimePresentations } from "../runtime-status/use-room-runtime-presentations";
import { useMemo } from "react";

import {
  compareActiveRunStatusPriority,
  compareRunStatusSnapshotRecency,
} from "@/features/teamhub/run-status";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

const emptyRunStatuses: readonly TeamHubRunStatus[] = [];

export function useRoomAgentStreamingStatus({
  enabled = true,
  messages,
  roomId,
  tenantId,
}: {
  enabled?: boolean;
  messages: readonly TeamHubMessage[];
  roomId: string;
  tenantId: string;
}) {
  const runStatusCollection = useRoomRunStatusCollection({
    enabled,
    roomId,
    tenantId,
  });
  const liveRunStatuses = runStatusCollection.synchronized
    ? runStatusCollection.items
    : emptyRunStatuses;
  const historicalMessageIds = useMemo(
    () =>
      normalizeRuntimePresentationMessageIds(
        messages.map((message) => message.id),
      ),
    [messages],
  );
  const historicalRunStatuses = useRoomMessageRunStatuses({
    messageIds: historicalMessageIds,
    roomId,
    tenantId,
  });
  const visibleRunStatuses = useMemo(
    () => mergeRunStatuses(liveRunStatuses, historicalRunStatuses),
    [historicalRunStatuses, liveRunStatuses],
  );
  const runStatusesToSync = useMemo(
    () =>
      visibleRunStatuses.filter((runStatus) => runStatus.status === "active"),
    [visibleRunStatuses],
  );
  const runtimePresentations = useRoomRuntimePresentations({
    activeRunStatuses: runStatusesToSync,
    runStatuses: visibleRunStatuses,
    roomId,
    tenantId,
  });
  const runStatusVersion = useMemo(
    () =>
      visibleRunStatuses
        .map((runStatus) => `${runStatus.id}:${runStatus.revision}`)
        .join("|"),
    [visibleRunStatuses],
  );
  const progressVersion = runStatusVersion
    ? `${runStatusVersion}|${runtimePresentations.progressVersion}`
    : runtimePresentations.progressVersion;

  return {
    runStatuses: visibleRunStatuses,
    progressVersion,
    runtimePresentationEventsByRunStatusId:
      runtimePresentations.eventsByRunStatusId,
    synchronized:
      runStatusCollection.initialSnapshotLoaded ??
      runStatusCollection.synchronized,
  };
}

function isValidRunStatusEntry(
  runStatus: TeamHubRunStatus | null | undefined,
): runStatus is TeamHubRunStatus {
  return (
    runStatus != null &&
    typeof runStatus === "object" &&
    typeof runStatus.id === "string" &&
    runStatus.id.trim().length > 0 &&
    runStatus.agent != null &&
    typeof runStatus.agent === "object" &&
    typeof runStatus.agent.id === "string" &&
    runStatus.agent.id.trim().length > 0
  );
}

export function mergeRunStatuses(
  liveRunStatuses: readonly (TeamHubRunStatus | null | undefined)[],
  historicalRunStatuses: readonly (TeamHubRunStatus | null | undefined)[],
) {
  const runStatusesById = new Map<string, TeamHubRunStatus>();
  for (const runStatus of historicalRunStatuses ?? []) {
    if (!isValidRunStatusEntry(runStatus) || runStatus.status === "active") {
      continue;
    }
    mergeRunStatusSnapshot(runStatusesById, runStatus);
  }
  for (const runStatus of liveRunStatuses ?? []) {
    if (!isValidRunStatusEntry(runStatus)) continue;
    mergeRunStatusSnapshot(runStatusesById, runStatus);
  }

  const latestActiveRunStatusByAgentId = new Map<string, TeamHubRunStatus>();
  for (const runStatus of runStatusesById.values()) {
    if (runStatus.status !== "active") continue;
    const current = latestActiveRunStatusByAgentId.get(runStatus.agent.id);
    if (!current || compareActiveRunStatusPriority(current, runStatus) < 0) {
      latestActiveRunStatusByAgentId.set(runStatus.agent.id, runStatus);
    }
  }

  return [...runStatusesById.values()]
    .filter(
      (runStatus) =>
        runStatus.status !== "active" ||
        latestActiveRunStatusByAgentId.get(runStatus.agent.id)?.id ===
          runStatus.id,
    )
    .sort((left, right) => {
      const leftCreatedAt =
        typeof left.created_at === "string" ? left.created_at : "";
      const rightCreatedAt =
        typeof right.created_at === "string" ? right.created_at : "";
      return leftCreatedAt === rightCreatedAt
        ? left.id.localeCompare(right.id)
        : leftCreatedAt.localeCompare(rightCreatedAt);
    });
}

function mergeRunStatusSnapshot(
  runStatusesById: Map<string, TeamHubRunStatus>,
  runStatus: TeamHubRunStatus,
) {
  const current = runStatusesById.get(runStatus.id);
  if (!current || compareRunStatusSnapshotRecency(current, runStatus) < 0) {
    runStatusesById.set(runStatus.id, runStatus);
  }
}
