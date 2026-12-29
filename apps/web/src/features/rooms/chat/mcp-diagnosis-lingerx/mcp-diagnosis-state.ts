import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { type QueryClient, QueryObserver } from "@tanstack/react-query";

import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import {
  normalizeEventOrdinalLabel,
  sortRecordsByEventOrdinal,
} from "@/features/rooms/runtime-status/runtime-event-ordinal";
import { registerTeamHubCacheCleaner } from "@/features/rooms/teamhub-cache-cleanup";
import {
  subscribeTeamHubSignOut,
  teamHubAuthenticationSignals,
} from "@/features/teamhub/teamhub-authentication";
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
  readonly runAgentId?: string;
  readonly runUpdatedAtMs?: number;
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
  readonly agentId: string;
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

export interface ConfirmedMcpRunRecovery {
  readonly agentKey: string;
  readonly hasExplicitEventEvidence: boolean;
  readonly roomKey: string;
  readonly runId?: string;
  readonly runStatusId: string;
  readonly updatedAtMs: number;
}

export interface LiveMcpRunTimestamp {
  readonly runId?: string;
  readonly runStatusId: string;
  readonly updatedAtMs: number;
}

export interface RoomMcpDiagnosisSelectionResult {
  readonly confirmedRecoveries: readonly ConfirmedMcpRunRecovery[];
  readonly diagnosis: ActiveRoomMcpDiagnosis | null;
  readonly hasConfirmedRecovery: boolean;
  readonly liveRunTimestamps: readonly LiveMcpRunTimestamp[];
  readonly recoveredRunKeys: readonly string[];
}

export interface RoomMcpDiagnosisSelector {
  clear(): void;
  getCachedRunStatusIds(): readonly string[];
  mount(): () => void;
  select(
    input: SelectActiveRoomMcpDiagnosisInput,
  ): ActiveRoomMcpDiagnosis | null;
  selectWithRecovery(
    input: SelectActiveRoomMcpDiagnosisInput,
  ): RoomMcpDiagnosisSelectionResult;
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
        agentId,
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
    runAgentId: primary.agentId,
    runUpdatedAtMs: primary.updatedAtMs,
    servers,
    settingsAgentActorId: settingsTarget.agentActorId,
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

  function selectWithRecovery(
    input: SelectActiveRoomMcpDiagnosisInput,
  ): RoomMcpDiagnosisSelectionResult {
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
      return {
        confirmedRecoveries: [],
        diagnosis: null,
        hasConfirmedRecovery: false,
        liveRunTimestamps: [],
        recoveredRunKeys: [],
      };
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

    // Associate confirmed healthy recovery STRICTLY with runs that carry
    // affirmative healthy-event evidence (`mcp_diagnosis.status === "healthy"`
    // or explicit non-degraded `stopped/completed` event) — NEVER allowing a
    // completed run with empty `[]` or omitted events to confirm recovery over
    // itself OR over another run's Retry entry. Also emit live run timestamps
    // (0 extra event reads) so existing Retry entries refresh their timestamps
    // before supersession checks.
    const orderedRuns = [...input.runStatuses].sort((left, right) => {
      const leftTime = parseTimestampMs(left.updated_at ?? left.created_at);
      const rightTime = parseTimestampMs(right.updated_at ?? right.created_at);
      if (leftTime !== rightTime) return leftTime - rightTime;
      return left.id.localeCompare(right.id);
    });
    const recoveredRunKeySet = new Set<string>();
    const confirmedRecoveries: ConfirmedMcpRunRecovery[] = [];
    const liveRunTimestamps: LiveMcpRunTimestamp[] = [];
    const earlierRunsByAgent = new Map<string, TeamHubRunStatus[]>();

    for (const runStatus of orderedRuns) {
      const cached = perRunCache.get(runStatus.id);
      const agentId = runStatus.agent.id;
      const updatedAtMs = parseTimestampMs(
        runStatus.updated_at ?? runStatus.created_at,
      );
      liveRunTimestamps.push({
        runId: runStatus.run_id,
        runStatusId: runStatus.id,
        updatedAtMs,
      });
      const hasExplicitEventEvidence = Boolean(cached?.summary.runCleared);
      if (hasExplicitEventEvidence) {
        const runRoomKey =
          (typeof runStatus.room_id === "string" && runStatus.room_id) ||
          effectiveRoomKey ||
          "";
        confirmedRecoveries.push({
          agentKey: agentId,
          hasExplicitEventEvidence: true,
          roomKey: runRoomKey,
          runId: runStatus.run_id,
          runStatusId: runStatus.id,
          updatedAtMs,
        });
        if (runStatus.run_id) recoveredRunKeySet.add(runStatus.run_id);
        if (runStatus.id) recoveredRunKeySet.add(runStatus.id);
        const priorForAgent = earlierRunsByAgent.get(agentId);
        if (priorForAgent) {
          for (const earlier of priorForAgent) {
            if (earlier.run_id) recoveredRunKeySet.add(earlier.run_id);
            if (earlier.id) recoveredRunKeySet.add(earlier.id);
          }
          priorForAgent.length = 0;
        }
      } else {
        let priorForAgent = earlierRunsByAgent.get(agentId);
        if (!priorForAgent) {
          priorForAgent = [];
          earlierRunsByAgent.set(agentId, priorForAgent);
        }
        priorForAgent.push(runStatus);
      }
    }

    for (const cachedRunStatusId of perRunCache.keys()) {
      if (!activeRunStatusIds.has(cachedRunStatusId)) {
        perRunCache.delete(cachedRunStatusId);
      }
    }

    const recoveredRunKeys = [...recoveredRunKeySet];
    return {
      confirmedRecoveries,
      diagnosis,
      hasConfirmedRecovery:
        diagnosis === null && confirmedRecoveries.length > 0,
      liveRunTimestamps,
      recoveredRunKeys,
    };
  }

  function select(
    input: SelectActiveRoomMcpDiagnosisInput,
  ): ActiveRoomMcpDiagnosis | null {
    return selectWithRecovery(input).diagnosis;
  }

  function getCachedRunStatusIds(): readonly string[] {
    return [...perRunCache.keys()];
  }

  return {
    clear,
    getCachedRunStatusIds,
    mount,
    select,
    selectWithRecovery,
  };
}

// ---------------------------------------------------------------------------
// Authenticated, QueryClient-scoped MCP Retry store (survives parent RoomChatImpl
// conditional Host unmounts, isolates accounts across sign-out/clearTeamHubQueries,
// keys locks by stable runId rather than mutable room_id, and evicts settled
// failed entries immediately on confirmed healthy recovery).
// ---------------------------------------------------------------------------

const MAX_RETAINED_FAILED_MCP_RETRIES = 32;

let globalMcpRetryAuthGeneration = 0;
const mcpRetryAuthBoundaryListeners = new Set<() => void>();

function notifyMcpRetryAuthBoundary(): void {
  globalMcpRetryAuthGeneration += 1;
  for (const listener of [...mcpRetryAuthBoundaryListeners]) {
    listener();
  }
}

registerTeamHubCacheCleaner(notifyMcpRetryAuthBoundary);
subscribeTeamHubSignOut(notifyMcpRetryAuthBoundary);
teamHubAuthenticationSignals.subscribe(notifyMcpRetryAuthBoundary);

export interface McpRetryErrorRecord {
  readonly diagnosisSignature: string;
  readonly message: string;
  readonly nonNullEpoch: number;
  readonly runId: string;
}

export interface McpRunRetryEntry {
  agentKey: string;
  readonly authGeneration: number;
  inFlight: boolean;
  lastError: McpRetryErrorRecord | null;
  lastNonNullSignature: string | null;
  nonNullEpoch: number;
  roomKey: string;
  runStatusId: string;
  runUpdatedAtMs: number;
  readonly tenantId: string;
}

interface McpPinnedQueryBinding {
  readonly query: object | undefined;
  readonly unsubscribe: () => void;
}

interface McpRetryClientStore {
  authGeneration: number;
  readonly entries: Map<string, McpRunRetryEntry>;
  lastGlobalAuthGeneration: number;
  lastKnownAccountId: string;
  lastKnownSessionId: string;
  readonly lastNonNullByRoom: Map<
    string,
    { readonly entryKey: string; readonly signature: string }
  >;
  readonly listeners: Set<() => void>;
  pinnedIdentityBinding: McpPinnedQueryBinding | null;
  pinnedRefCount: number;
  pinnedSessionBinding: McpPinnedQueryBinding | null;
  readonly rebindingSlots: Set<"identity" | "session">;
  unsubscribePinCache: (() => void) | null;
  version: number;
}

export const DEFAULT_MCP_RETRY_STORE_OWNER: object = {};
const mcpRetryClientStores = new WeakMap<object, McpRetryClientStore>();

function isQueryClient(owner: object): owner is QueryClient {
  return (
    typeof (owner as QueryClient).getQueryData === "function" &&
    typeof (owner as QueryClient).getQueryCache === "function"
  );
}

function getOrCreateMcpRetryClientStore(owner: object): McpRetryClientStore {
  let store = mcpRetryClientStores.get(owner);
  if (!store) {
    store = {
      authGeneration: 0,
      entries: new Map(),
      lastGlobalAuthGeneration: globalMcpRetryAuthGeneration,
      lastKnownAccountId: "",
      lastKnownSessionId: "",
      lastNonNullByRoom: new Map(),
      listeners: new Set(),
      pinnedIdentityBinding: null,
      pinnedRefCount: 0,
      pinnedSessionBinding: null,
      rebindingSlots: new Set(),
      unsubscribePinCache: null,
      version: 0,
    };
    mcpRetryClientStores.set(owner, store);
  }
  return store;
}

function notifyMcpRetryStore(store: McpRetryClientStore): void {
  store.version += 1;
  for (const listener of [...store.listeners]) {
    listener();
  }
}

function clearStoreEntriesForAuthBoundary(store: McpRetryClientStore): void {
  store.entries.clear();
  store.lastNonNullByRoom.clear();
}

export function syncMcpRetryStoreAuth(owner: object): McpRetryClientStore {
  const store = getOrCreateMcpRetryClientStore(owner);
  let generationChanged = false;

  if (store.lastGlobalAuthGeneration !== globalMcpRetryAuthGeneration) {
    store.lastGlobalAuthGeneration = globalMcpRetryAuthGeneration;
    store.authGeneration += 1;
    store.lastKnownAccountId = "";
    store.lastKnownSessionId = "";
    clearStoreEntriesForAuthBoundary(store);
    generationChanged = true;
  }

  if (!isQueryClient(owner)) {
    return store;
  }

  const session = owner.getQueryData<{
    readonly account_id?: string;
    readonly id?: string;
    readonly identity?: { readonly account?: { readonly id?: string } };
  } | null>(teamHubSessionQueryKey);
  const identity = owner.getQueryData<{
    readonly account?: { readonly id?: string };
  } | null>(teamHubIdentityQueryKey);

  if (session === null || identity === null) {
    if (store.lastKnownAccountId !== "" || store.lastKnownSessionId !== "") {
      store.lastKnownAccountId = "";
      store.lastKnownSessionId = "";
      clearStoreEntriesForAuthBoundary(store);
      if (!generationChanged) {
        store.authGeneration += 1;
      }
    }
    return store;
  }

  const accountId =
    (typeof identity?.account?.id === "string" && identity.account.id) ||
    (typeof session?.identity?.account?.id === "string" &&
      session.identity.account.id) ||
    (typeof session?.account_id === "string" && session.account_id) ||
    "";
  const sessionId = typeof session?.id === "string" ? session.id : "";

  if (accountId !== "") {
    if (
      store.lastKnownAccountId !== "" &&
      store.lastKnownAccountId !== accountId
    ) {
      store.lastKnownAccountId = accountId;
      store.lastKnownSessionId = sessionId;
      clearStoreEntriesForAuthBoundary(store);
      if (!generationChanged) {
        store.authGeneration += 1;
        generationChanged = true;
      }
    } else if (store.lastKnownAccountId === "") {
      store.lastKnownAccountId = accountId;
    }
  }

  if (sessionId !== "") {
    if (
      store.lastKnownSessionId !== "" &&
      store.lastKnownSessionId !== sessionId
    ) {
      store.lastKnownSessionId = sessionId;
      clearStoreEntriesForAuthBoundary(store);
      if (!generationChanged) {
        store.authGeneration += 1;
      }
    } else if (store.lastKnownSessionId === "") {
      store.lastKnownSessionId = sessionId;
    }
  }

  return store;
}

function isExactTeamHubSlotKey(
  key: unknown,
  slot: "identity" | "session",
): boolean {
  return (
    Array.isArray(key) &&
    key.length === 2 &&
    key[0] === "teamhub" &&
    key[1] === slot
  );
}

function rebindMcpPinnedObserver(
  queryClient: QueryClient,
  store: McpRetryClientStore,
  slot: "identity" | "session",
): void {
  // Guard against synchronous QueryCache `added` reentrancy triggered when
  // `new QueryObserver(...)` creates a missing Query entry during delayed
  // replacement-session hydration.
  if (store.rebindingSlots.has(slot)) {
    return;
  }
  const queryKey =
    slot === "session" ? teamHubSessionQueryKey : teamHubIdentityQueryKey;
  const currentBinding =
    slot === "session"
      ? store.pinnedSessionBinding
      : store.pinnedIdentityBinding;
  const liveQuery = queryClient.getQueryCache().find({ exact: true, queryKey });
  if (currentBinding && currentBinding.query === liveQuery && liveQuery) {
    return;
  }
  store.rebindingSlots.add(slot);
  try {
    if (currentBinding) {
      currentBinding.unsubscribe();
      if (slot === "session") {
        store.pinnedSessionBinding = null;
      } else {
        store.pinnedIdentityBinding = null;
      }
    }
    const observer = new QueryObserver(queryClient, {
      enabled: false,
      queryKey,
    });
    const unsubscribe = observer.subscribe(() => {});
    const boundQuery = queryClient
      .getQueryCache()
      .find({ exact: true, queryKey });
    const nextBinding: McpPinnedQueryBinding = {
      query: boundQuery,
      unsubscribe,
    };
    if (slot === "session") {
      store.pinnedSessionBinding = nextBinding;
    } else {
      store.pinnedIdentityBinding = nextBinding;
    }
  } finally {
    store.rebindingSlots.delete(slot);
  }
}

function teardownMcpPinnedObservers(store: McpRetryClientStore): void {
  if (store.unsubscribePinCache) {
    store.unsubscribePinCache();
    store.unsubscribePinCache = null;
  }
  if (store.pinnedSessionBinding) {
    store.pinnedSessionBinding.unsubscribe();
    store.pinnedSessionBinding = null;
  }
  if (store.pinnedIdentityBinding) {
    store.pinnedIdentityBinding.unsubscribe();
    store.pinnedIdentityBinding = null;
  }
}

export function attachMcpRetryStorePin(owner: object): () => void {
  const store = syncMcpRetryStoreAuth(owner);
  if (!isQueryClient(owner)) {
    return () => {};
  }
  store.pinnedRefCount += 1;
  rebindMcpPinnedObserver(owner, store, "session");
  rebindMcpPinnedObserver(owner, store, "identity");
  if (!store.unsubscribePinCache) {
    store.unsubscribePinCache = owner.getQueryCache().subscribe((event) => {
      if (store.pinnedRefCount <= 0) return;
      if (event?.type !== "added" && event?.type !== "removed") return;
      const key = event.query?.queryKey;
      if (isExactTeamHubSlotKey(key, "session")) {
        if (event.type === "removed") {
          if (store.pinnedSessionBinding?.query === event.query) {
            store.pinnedSessionBinding.unsubscribe();
            store.pinnedSessionBinding = null;
          }
        } else {
          rebindMcpPinnedObserver(owner, store, "session");
        }
      } else if (isExactTeamHubSlotKey(key, "identity")) {
        if (event.type === "removed") {
          if (store.pinnedIdentityBinding?.query === event.query) {
            store.pinnedIdentityBinding.unsubscribe();
            store.pinnedIdentityBinding = null;
          }
        } else {
          rebindMcpPinnedObserver(owner, store, "identity");
        }
      }
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    store.pinnedRefCount = Math.max(0, store.pinnedRefCount - 1);
    if (store.pinnedRefCount === 0) {
      teardownMcpPinnedObservers(store);
    }
  };
}

export function subscribeMcpRetryStore(
  owner: object,
  onStoreChange: () => void,
): () => void {
  const releasePin = attachMcpRetryStorePin(owner);
  const store = syncMcpRetryStoreAuth(owner);
  store.listeners.add(onStoreChange);

  const onAuthBoundary = () => {
    const current = syncMcpRetryStoreAuth(owner);
    notifyMcpRetryStore(current);
  };
  mcpRetryAuthBoundaryListeners.add(onAuthBoundary);

  const unsubscribeCache = isQueryClient(owner)
    ? owner.getQueryCache().subscribe((event) => {
        if (
          event?.type !== "added" &&
          event?.type !== "updated" &&
          event?.type !== "removed"
        ) {
          return;
        }
        const key = event.query?.queryKey;
        if (
          Array.isArray(key) &&
          key[0] === "teamhub" &&
          (key[1] === "session" || key[1] === "identity")
        ) {
          const prevGen = store.authGeneration;
          const next = syncMcpRetryStoreAuth(owner);
          if (next.authGeneration !== prevGen) {
            notifyMcpRetryStore(next);
          }
        }
      })
    : () => {};

  return () => {
    store.listeners.delete(onStoreChange);
    mcpRetryAuthBoundaryListeners.delete(onAuthBoundary);
    unsubscribeCache();
    releasePin();
  };
}

export function getMcpRetryStoreVersion(owner: object): number {
  const store = syncMcpRetryStoreAuth(owner);
  return store.version * 1_000_003 + store.authGeneration;
}

export function buildMcpRetryEntryKey(
  tenantId: string,
  runLockKey: string,
): string {
  return JSON.stringify([tenantId, runLockKey]);
}

export function peekMcpRetryEntry(
  owner: object,
  entryKey: string,
): McpRunRetryEntry | undefined {
  const store = syncMcpRetryStoreAuth(owner);
  const entry = store.entries.get(entryKey);
  if (!entry || entry.authGeneration !== store.authGeneration) {
    return undefined;
  }
  return entry;
}

export interface McpRetryRunMetadata {
  readonly agentKey?: string;
  readonly roomKey: string;
  readonly runStatusId?: string;
  readonly runUpdatedAtMs?: number;
  readonly tenantId: string;
}

export function getOrCreateMcpRetryEntry(
  owner: object,
  entryKey: string,
  metadata: McpRetryRunMetadata,
): { readonly entry: McpRunRetryEntry; readonly store: McpRetryClientStore } {
  const store = syncMcpRetryStoreAuth(owner);
  let entry = store.entries.get(entryKey);
  if (!entry || entry.authGeneration !== store.authGeneration) {
    entry = {
      agentKey: metadata.agentKey ?? "",
      authGeneration: store.authGeneration,
      inFlight: false,
      lastError: null,
      lastNonNullSignature: null,
      nonNullEpoch: 0,
      roomKey: metadata.roomKey,
      runStatusId: metadata.runStatusId ?? "",
      runUpdatedAtMs: metadata.runUpdatedAtMs ?? 0,
      tenantId: metadata.tenantId,
    };
    store.entries.set(entryKey, entry);
  } else {
    if (metadata.roomKey && !entry.roomKey) {
      entry.roomKey = metadata.roomKey;
    }
    if (metadata.agentKey) {
      entry.agentKey = metadata.agentKey;
    }
    if (metadata.runStatusId) {
      entry.runStatusId = metadata.runStatusId;
    }
    if (typeof metadata.runUpdatedAtMs === "number") {
      entry.runUpdatedAtMs = metadata.runUpdatedAtMs;
    }
  }
  return { entry, store };
}

function deleteRoomMappingsForEntryKey(
  store: McpRetryClientStore,
  entryKey: string,
): void {
  for (const [roomScope, record] of store.lastNonNullByRoom) {
    if (record.entryKey === entryKey) {
      store.lastNonNullByRoom.delete(roomScope);
    }
  }
}

function pruneExcessFailedEntries(store: McpRetryClientStore): void {
  let retainedFailed = 0;
  for (const entry of store.entries.values()) {
    if (!entry.inFlight && entry.lastError !== null) {
      retainedFailed += 1;
    }
  }
  if (retainedFailed <= MAX_RETAINED_FAILED_MCP_RETRIES) return;
  for (const [key, entry] of store.entries) {
    if (retainedFailed <= MAX_RETAINED_FAILED_MCP_RETRIES) break;
    if (!entry.inFlight && entry.lastError !== null) {
      store.entries.delete(key);
      deleteRoomMappingsForEntryKey(store, key);
      retainedFailed -= 1;
    }
  }
}

export function maybeEvictMcpRetryEntry(
  store: McpRetryClientStore,
  entryKey: string,
): void {
  const entry = store.entries.get(entryKey);
  if (!entry) return;
  if (!entry.inFlight && entry.lastError === null) {
    store.entries.delete(entryKey);
    deleteRoomMappingsForEntryKey(store, entryKey);
  } else {
    pruneExcessFailedEntries(store);
  }
}

export function registerMcpRetryRoomMapping(
  store: McpRetryClientStore,
  tenantId: string,
  roomKey: string,
  entryKey: string,
  signature: string,
): void {
  if (!roomKey) return;
  const roomScope = JSON.stringify([tenantId, roomKey]);
  store.lastNonNullByRoom.set(roomScope, { entryKey, signature });
}

export function syncActiveMcpDiagnosisTransition(
  owner: object,
  tenantId: string,
  roomKey: string,
  entryKey: string,
  signature: string,
  metadata?: {
    readonly agentKey?: string;
    readonly runStatusId?: string;
    readonly runUpdatedAtMs?: number;
  },
): void {
  const store = syncMcpRetryStoreAuth(owner);
  const roomScope = roomKey ? JSON.stringify([tenantId, roomKey]) : null;
  const prevForRoom = roomScope
    ? store.lastNonNullByRoom.get(roomScope)
    : undefined;
  let changed = false;

  if (prevForRoom && prevForRoom.signature !== signature) {
    const prevEntry = store.entries.get(prevForRoom.entryKey);
    if (prevEntry && prevEntry.authGeneration === store.authGeneration) {
      prevEntry.nonNullEpoch += 1;
      prevEntry.lastError = null;
      maybeEvictMcpRetryEntry(store, prevForRoom.entryKey);
      changed = true;
    }
    if (roomScope) {
      store.lastNonNullByRoom.delete(roomScope);
    }
  }

  const existing = store.entries.get(entryKey);
  if (existing && existing.authGeneration === store.authGeneration) {
    if (roomKey && !existing.roomKey) {
      existing.roomKey = roomKey;
    }
    if (metadata?.agentKey) {
      existing.agentKey = metadata.agentKey;
    }
    if (metadata?.runStatusId) {
      existing.runStatusId = metadata.runStatusId;
    }
    if (typeof metadata?.runUpdatedAtMs === "number") {
      existing.runUpdatedAtMs = metadata.runUpdatedAtMs;
    }
    if (
      existing.lastNonNullSignature !== null &&
      existing.lastNonNullSignature !== signature
    ) {
      existing.nonNullEpoch += 1;
      existing.lastError = null;
      existing.lastNonNullSignature = signature;
      maybeEvictMcpRetryEntry(store, entryKey);
      changed = true;
    } else if (existing.lastNonNullSignature !== signature) {
      existing.lastNonNullSignature = signature;
    }
    // Retain room mapping ONLY when this run has an active pending or failed
    // Retry entry (never merely from visiting degraded rooms without Retry).
    if (roomScope && store.entries.has(entryKey)) {
      store.lastNonNullByRoom.set(roomScope, { entryKey, signature });
    }
  }

  if (changed) {
    notifyMcpRetryStore(store);
  }
}

export function syncLiveMcpRunTimestamps(
  owner: object,
  tenantId: string,
  liveRunTimestamps: readonly LiveMcpRunTimestamp[],
): void {
  if (liveRunTimestamps.length === 0) return;
  const store = syncMcpRetryStoreAuth(owner);
  for (const live of liveRunTimestamps) {
    const keys = [
      ...(live.runId ? [buildMcpRetryEntryKey(tenantId, live.runId)] : []),
      buildMcpRetryEntryKey(tenantId, live.runStatusId),
    ];
    for (const key of keys) {
      const entry = store.entries.get(key);
      if (
        entry &&
        entry.authGeneration === store.authGeneration &&
        live.updatedAtMs > entry.runUpdatedAtMs
      ) {
        entry.runUpdatedAtMs = live.updatedAtMs;
      }
    }
  }
}

export function evictRecoveredMcpRetryEntries(
  owner: object,
  tenantId: string,
  recoveredRunKeys: readonly string[],
  confirmedRecoveries: readonly ConfirmedMcpRunRecovery[] = [],
  liveRunTimestamps: readonly LiveMcpRunTimestamp[] = [],
): void {
  // Synchronize live run timestamps BEFORE supersession comparisons so an
  // active run updated in the same or a split render (e.g. A@10:10 -> A@10:20
  // before healthy B@10:15) is never compared against its stale timestamp.
  syncLiveMcpRunTimestamps(owner, tenantId, liveRunTimestamps);
  const store = syncMcpRetryStoreAuth(owner);
  let changed = false;

  const evictKey = (entryKey: string) => {
    const entry = store.entries.get(entryKey);
    if (!entry || entry.authGeneration !== store.authGeneration) return;
    // Unconditionally advance feedback epoch on confirmed recovery of this
    // run—even while Retry is still pending—so a stale in-flight rejection
    // cannot publish an error after recovery, while keeping entry.inFlight
    // armed until settlement.
    entry.lastError = null;
    entry.nonNullEpoch += 1;
    maybeEvictMcpRetryEntry(store, entryKey);
    changed = true;
  };

  for (const runKey of recoveredRunKeys) {
    evictKey(buildMcpRetryEntryKey(tenantId, runKey));
  }

  for (const recovery of confirmedRecoveries) {
    // Require affirmative healthy-event evidence (`mcp_diagnosis.status ===
    // "healthy"` or explicit non-degraded `stopped/completed` event) before
    // evicting either this run itself OR superseding another run's Retry entry.
    if (!recovery.hasExplicitEventEvidence) {
      continue;
    }

    const recRunIdKey = recovery.runId
      ? buildMcpRetryEntryKey(tenantId, recovery.runId)
      : null;
    const recStatusKey = buildMcpRetryEntryKey(tenantId, recovery.runStatusId);

    if (recRunIdKey) evictKey(recRunIdKey);
    evictKey(recStatusKey);

    // Supersede older omitted (or present) Retry entries for the same
    // `(tenantId, roomKey, agentKey)` whose timestamp/ID precedes this newer
    // affirmatively confirmed healthy run.
    if (!recovery.roomKey || !recovery.agentKey) continue;
    for (const [entryKey, entry] of [...store.entries]) {
      if (entry.authGeneration !== store.authGeneration) continue;
      if (entry.tenantId !== tenantId) continue;
      if (
        entryKey === recRunIdKey ||
        entryKey === recStatusKey ||
        (entry.runStatusId !== "" && entry.runStatusId === recovery.runStatusId)
      ) {
        continue;
      }
      if (entry.roomKey !== recovery.roomKey) continue;
      if (entry.agentKey !== recovery.agentKey) continue;
      const isStrictlyNewer =
        recovery.updatedAtMs > entry.runUpdatedAtMs ||
        (recovery.updatedAtMs === entry.runUpdatedAtMs &&
          entry.runStatusId !== "" &&
          recovery.runStatusId.localeCompare(entry.runStatusId) > 0);
      if (isStrictlyNewer) {
        evictKey(entryKey);
      }
    }
  }

  if (changed) {
    notifyMcpRetryStore(store);
  }
}

export function clearMcpRetryEntryError(owner: object, entryKey: string): void {
  const store = syncMcpRetryStoreAuth(owner);
  const entry = store.entries.get(entryKey);
  if (!entry || entry.authGeneration !== store.authGeneration) return;
  entry.lastError = null;
  entry.nonNullEpoch += 1;
  maybeEvictMcpRetryEntry(store, entryKey);
  notifyMcpRetryStore(store);
}

export function notifyMcpRetryMutation(store: McpRetryClientStore): void {
  notifyMcpRetryStore(store);
}

/** Test-only inspection helper verifying recovered/cleared MCP retry entries are evicted. */
export function getMcpRetryStoreEntryCountForTest(owner: object): number {
  const store = syncMcpRetryStoreAuth(owner);
  return store.entries.size;
}

/** Test-only inspection helper verifying room metadata map stays bounded and clean. */
export function getMcpRetryRoomMapSizeForTest(owner: object): number {
  const store = syncMcpRetryStoreAuth(owner);
  return store.lastNonNullByRoom.size;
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
