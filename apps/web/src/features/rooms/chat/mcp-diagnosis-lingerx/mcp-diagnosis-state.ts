import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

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
  readonly settingsAgentActorId?: string;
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
  computerId?: string,
): string {
  const trimmed = route?.trim() ?? "";
  let safePath =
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
  const trimmedComputerId = computerId?.trim() ?? "";
  if (
    trimmedComputerId &&
    safePath.startsWith("/settings/mcp") &&
    !/(?:[?&])computerId=/u.test(safePath)
  ) {
    const hashIndex = safePath.indexOf("#");
    const base = hashIndex >= 0 ? safePath.slice(0, hashIndex) : safePath;
    const hash = hashIndex >= 0 ? safePath.slice(hashIndex) : "";
    const sep = base.includes("?") ? "&" : "?";
    safePath = `${base}${sep}computerId=${encodeURIComponent(trimmedComputerId)}${hash}`;
  }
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

/**
 * Projects the active missing/failed MCP server diagnosis for a Room from its
 * Run statuses and presentation event streams. Automatically clears stale
 * diagnoses when a later healthy signal or completed healthy Run arrives for
 * the same Agent. Returns null when every bound MCP server is healthy (or none
 * are configured).
 */
export function selectActiveRoomMcpDiagnosis(input: {
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
}): ActiveRoomMcpDiagnosis | null {
  const orderedRuns = [...input.runStatuses].sort((left, right) => {
    const leftTime = parseTimestampMs(left.updated_at ?? left.created_at);
    const rightTime = parseTimestampMs(right.updated_at ?? right.created_at);
    if (leftTime !== rightTime) return leftTime - rightTime;
    return left.id.localeCompare(right.id);
  });

  const activeByAgent = new Map<string, AgentDiagnosisEntry>();

  for (const runStatus of orderedRuns) {
    const agentId = runStatus.agent.id;
    const records =
      input.runtimePresentationEventsByRunStatusId[runStatus.id] ?? [];
    const orderedRecords = [...records].sort((left, right) => {
      const a = BigInt(left.event_ordinal);
      const b = BigInt(right.event_ordinal);
      return a < b ? -1 : a > b ? 1 : 0;
    });

    let runHasDegraded = false;
    let runCleared = false;
    let latestDegraded:
      | { readonly diagnosis: McpDiagnosis; readonly ordinal: string }
      | undefined;

    for (const record of orderedRecords) {
      const { event } = record;
      if (event.type !== "status.changed") continue;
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
            ordinal: record.event_ordinal,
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
      } else if (
        diag.status === "degraded" &&
        (diag.servers?.length ?? 0) > 0
      ) {
        runHasDegraded = true;
        runCleared = false;
        latestDegraded = { diagnosis: diag, ordinal: record.event_ordinal };
      }
    }

    if (runCleared || (runStatus.status === "completed" && !runHasDegraded)) {
      activeByAgent.delete(agentId);
      continue;
    }

    if (latestDegraded) {
      activeByAgent.set(agentId, {
        agentActorId: latestDegraded.diagnosis.agent_actor_id ?? agentId,
        diagnosis: latestDegraded.diagnosis,
        eventOrdinal: latestDegraded.ordinal,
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
  let settingsEntry: AgentDiagnosisEntry | undefined;

  for (const entry of entries) {
    if (
      !settingsEntry &&
      entry.diagnosis.settings_route &&
      entry.diagnosis.settings_route !== DEFAULT_SETTINGS_ROUTE
    ) {
      settingsEntry = entry;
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
  const settingsTarget = settingsEntry ?? primary;
  const settingsRoute =
    settingsTarget.diagnosis.settings_route || DEFAULT_SETTINGS_ROUTE;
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
    settingsAgentActorId: settingsTarget.agentActorId,
    settingsRoute,
    signature,
  };
}
