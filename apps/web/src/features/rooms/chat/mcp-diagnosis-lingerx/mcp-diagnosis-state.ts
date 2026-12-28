import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import {
  normalizeEventOrdinalLabel,
  sortRecordsByEventOrdinal,
} from "@/features/rooms/runtime-status/runtime-event-ordinal";

export type McpFailureReason =
  components["schemas"]["AgentRuntimeMcpFailureReason"];
export type McpServerDiagnosis =
  components["schemas"]["AgentRuntimeMcpServerDiagnosis"];
export type McpDiagnosis = components["schemas"]["AgentRuntimeMcpDiagnosis"];

export interface ActiveRoomMcpDiagnosis {
  readonly agentActorId?: string;
  readonly retryRunId?: string;
  readonly retryRunStatusId?: string;
  readonly retryable: boolean;
  readonly servers: readonly McpServerDiagnosis[];
  readonly settingsRoute: string;
  readonly signature: string;
}

const DEFAULT_SETTINGS_ROUTE = "/settings/services#mcp";

/**
 * Validates that a settings route from a diagnosis payload stays inside the
 * current Tenant's settings or apps surface before the UI links to it.
 */
export function resolveSafeMcpSettingsRoute(
  tenantId: string,
  route?: string,
): string {
  const trimmed = route?.trim() ?? "";
  const safePath =
    trimmed &&
    !trimmed.includes("..") &&
    !trimmed.includes("://") &&
    !trimmed.startsWith("//") &&
    !/[\s\\]/u.test(trimmed) &&
    (trimmed.startsWith("/settings/") ||
      trimmed === "/apps" ||
      trimmed.startsWith("/apps/") ||
      trimmed.startsWith("/apps#"))
      ? trimmed
      : DEFAULT_SETTINGS_ROUTE;
  return `/t/${encodeURIComponent(tenantId)}${safePath}`;
}

interface AgentDiagnosisEntry {
  readonly agentActorId: string;
  readonly diagnosis: McpDiagnosis;
  readonly eventOrdinal: string;
  readonly runId?: string;
  readonly runStatusId: string;
  readonly updatedAtMs: number;
}

function parseTimestampMs(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface SelectActiveRoomMcpDiagnosisInput {
  readonly roomId?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
}

export interface PerRunMcpDiagnosisSummary {
  readonly latestDegraded?: {
    readonly diagnosis: McpDiagnosis;
    readonly ordinal: string;
  };
  readonly runCleared: boolean;
  readonly runHasDegraded: boolean;
}

export interface RoomMcpDiagnosisSelector {
  clear(): void;
  getCachedRunStatusIds(): readonly string[];
  mount(): () => void;
  select(
    input: SelectActiveRoomMcpDiagnosisInput,
  ): ActiveRoomMcpDiagnosis | null;
}

interface CachedRunSummaryEntry {
  readonly eventsRef: readonly TeamHubRuntimePresentationEventRecord[];
  readonly summary: PerRunMcpDiagnosisSummary;
}

const EMPTY_PER_RUN_SUMMARY: PerRunMcpDiagnosisSummary = {
  runCleared: false,
  runHasDegraded: false,
};

function summarizeRunMcpDiagnosisEvents(
  records: readonly TeamHubRuntimePresentationEventRecord[],
): PerRunMcpDiagnosisSummary {
  if (records.length === 0) {
    return EMPTY_PER_RUN_SUMMARY;
  }

  const orderedRecords = sortRecordsByEventOrdinal(records);

  let runHasDegraded = false;
  let runCleared = false;
  let latestDegraded:
    | { readonly diagnosis: McpDiagnosis; readonly ordinal: string }
    | undefined;

  for (let index = 0; index < orderedRecords.length; index += 1) {
    const record = orderedRecords[index];
    const event = record?.event;
    if (!record || !event || event.type !== "status.changed") continue;
    if (event.status === "stopped") {
      const failureDiag =
        event.outcome === "failed" ? event.failure?.mcp_diagnosis : undefined;
      if (
        failureDiag?.status === "degraded" &&
        (failureDiag.servers?.length ?? 0) > 0
      ) {
        runHasDegraded = true;
        runCleared = false;
        latestDegraded = {
          diagnosis: failureDiag,
          ordinal: normalizeEventOrdinalLabel(record.event_ordinal, index),
        };
      } else if (event.outcome === "completed" && !runHasDegraded) {
        runCleared = true;
        latestDegraded = undefined;
      }
      continue;
    }
    const diag = event.mcp_diagnosis;
    if (!diag) continue;
    if (diag.status === "healthy") {
      runHasDegraded = false;
      runCleared = true;
      latestDegraded = undefined;
    } else if (diag.status === "degraded" && (diag.servers?.length ?? 0) > 0) {
      runHasDegraded = true;
      runCleared = false;
      latestDegraded = {
        diagnosis: diag,
        ordinal: normalizeEventOrdinalLabel(record.event_ordinal, index),
      };
    }
  }

  if (!runHasDegraded && !runCleared && !latestDegraded) {
    return EMPTY_PER_RUN_SUMMARY;
  }

  return {
    latestDegraded,
    runCleared,
    runHasDegraded,
  };
}

function projectActiveRoomMcpDiagnosis(
  runStatuses: readonly TeamHubRunStatus[],
  getRunSummary: (runStatusId: string) => PerRunMcpDiagnosisSummary,
): ActiveRoomMcpDiagnosis | null {
  const orderedRuns = [...runStatuses].sort((left, right) => {
    const leftTime = parseTimestampMs(left.updated_at ?? left.created_at);
    const rightTime = parseTimestampMs(right.updated_at ?? right.created_at);
    if (leftTime !== rightTime) return leftTime - rightTime;
    return left.id.localeCompare(right.id);
  });

  const activeByAgent = new Map<string, AgentDiagnosisEntry>();

  for (const runStatus of orderedRuns) {
    const agentId = runStatus.agent.id;
    const summary = getRunSummary(runStatus.id);

    if (
      summary.runCleared ||
      (runStatus.status === "completed" && !summary.runHasDegraded)
    ) {
      activeByAgent.delete(agentId);
      continue;
    }

    if (summary.latestDegraded) {
      activeByAgent.set(agentId, {
        agentActorId:
          summary.latestDegraded.diagnosis.agent_actor_id ?? agentId,
        diagnosis: summary.latestDegraded.diagnosis,
        eventOrdinal: summary.latestDegraded.ordinal,
        runId: runStatus.run_id,
        runStatusId: runStatus.id,
        updatedAtMs: parseTimestampMs(
          runStatus.updated_at ?? runStatus.created_at,
        ),
      });
    }
  }

  if (activeByAgent.size === 0) return null;

  const entries = [...activeByAgent.values()].sort(
    (left, right) => right.updatedAtMs - left.updatedAtMs,
  );
  const serverById = new Map<string, McpServerDiagnosis>();
  let retryable = false;
  let retryEntry: AgentDiagnosisEntry | undefined;
  let settingsRoute = DEFAULT_SETTINGS_ROUTE;

  for (const entry of entries) {
    if (
      settingsRoute === DEFAULT_SETTINGS_ROUTE &&
      entry.diagnosis.settings_route
    ) {
      settingsRoute = entry.diagnosis.settings_route;
    }
    if (entry.diagnosis.retryable && !retryEntry) {
      retryable = true;
      retryEntry = entry;
    }
    for (const server of entry.diagnosis.servers ?? []) {
      if (!serverById.has(server.server_id)) {
        serverById.set(server.server_id, server);
      }
    }
  }

  const servers = [...serverById.values()];
  if (servers.length === 0) return null;

  const primary = retryEntry ?? entries[0]!;
  const signature = [
    primary.runStatusId,
    String(primary.eventOrdinal),
    ...servers.map((server) => `${server.server_id}:${server.reason}`),
  ].join("|");

  return {
    agentActorId: primary.agentActorId,
    retryRunId: retryEntry?.runId,
    retryRunStatusId: retryEntry?.runStatusId,
    retryable,
    servers,
    settingsRoute,
    signature,
  };
}

function readRunEvents(
  eventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  runStatusId: string,
): readonly TeamHubRuntimePresentationEventRecord[] | undefined {
  return Object.hasOwn(eventsByRunStatusId, runStatusId)
    ? eventsByRunStatusId[runStatusId]
    : undefined;
}

function resolveEffectiveRoomKey(
  roomId: string | undefined,
  runStatuses: readonly TeamHubRunStatus[],
): string | undefined {
  if (roomId !== undefined) return roomId;
  return runStatuses[0]?.room_id;
}

/**
 * Creates a lifecycle-scoped incremental selector that caches each Run's
 * reduced MCP diagnosis summary by its event-array reference, evicts deleted
 * Run IDs on every update, and clears all cached state on Room switch or
 * unmount.
 */
export function createRoomMcpDiagnosisSelector(): RoomMcpDiagnosisSelector {
  const perRunCache = new Map<string, CachedRunSummaryEntry>();
  let lastRoomKey: string | undefined;
  let mountedCount = 0;

  function clear(): void {
    perRunCache.clear();
    lastRoomKey = undefined;
  }

  function mount(): () => void {
    mountedCount += 1;
    let cleanedUp = false;
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;
      mountedCount = Math.max(0, mountedCount - 1);
      // Defer unmount cleanup by one microtask so React StrictMode's
      // synchronous simulated unmount+remount keeps the initial cache warm.
      queueMicrotask(() => {
        if (mountedCount === 0) {
          clear();
        }
      });
    };
  }

  function select(
    input: SelectActiveRoomMcpDiagnosisInput,
  ): ActiveRoomMcpDiagnosis | null {
    const effectiveRoomKey = resolveEffectiveRoomKey(
      input.roomId,
      input.runStatuses,
    );
    if (effectiveRoomKey !== lastRoomKey) {
      perRunCache.clear();
      lastRoomKey = effectiveRoomKey;
    }

    if (input.runStatuses.length === 0) {
      perRunCache.clear();
      return null;
    }

    const activeRunStatusIds = new Set<string>();
    const diagnosis = projectActiveRoomMcpDiagnosis(
      input.runStatuses,
      (runStatusId) => {
        const records = readRunEvents(
          input.runtimePresentationEventsByRunStatusId,
          runStatusId,
        );
        if (!records) {
          perRunCache.delete(runStatusId);
          return EMPTY_PER_RUN_SUMMARY;
        }
        activeRunStatusIds.add(runStatusId);
        const cached = perRunCache.get(runStatusId);
        if (cached && cached.eventsRef === records) {
          return cached.summary;
        }
        const summary = summarizeRunMcpDiagnosisEvents(records);
        perRunCache.set(runStatusId, { eventsRef: records, summary });
        return summary;
      },
    );

    for (const cachedRunStatusId of perRunCache.keys()) {
      if (!activeRunStatusIds.has(cachedRunStatusId)) {
        perRunCache.delete(cachedRunStatusId);
      }
    }

    return diagnosis;
  }

  function getCachedRunStatusIds(): readonly string[] {
    return [...perRunCache.keys()];
  }

  return {
    clear,
    getCachedRunStatusIds,
    mount,
    select,
  };
}

/**
 * Projects the active missing/failed MCP server diagnosis for a Room from its
 * Run statuses and presentation event streams. Automatically clears stale
 * diagnoses when a later healthy signal or completed healthy Run arrives for
 * the same Agent. Returns null when every bound MCP server is healthy (or none
 * are configured).
 */
export function selectActiveRoomMcpDiagnosis(
  input: SelectActiveRoomMcpDiagnosisInput,
): ActiveRoomMcpDiagnosis | null {
  return projectActiveRoomMcpDiagnosis(input.runStatuses, (runStatusId) => {
    const records = readRunEvents(
      input.runtimePresentationEventsByRunStatusId,
      runStatusId,
    );
    return records
      ? summarizeRunMcpDiagnosisEvents(records)
      : EMPTY_PER_RUN_SUMMARY;
  });
}
