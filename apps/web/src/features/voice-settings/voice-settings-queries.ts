import { type QueryClient, queryOptions } from "@tanstack/react-query";

import {
  publishSpeechConfigChanged,
  publishVoiceMediaPolicy,
} from "@/features/rooms/voice-control/use-voice-media-policy";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalSpeechActionRequest,
  TeamHubLocalSpeechModel,
  TeamHubLocalSpeechView,
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";

import { voiceInventoryItems } from "./voice-inventory";
import { legacySpeechModelId } from "./voice-model-choice";

const voiceSettingsPath = "/v0/tenants/{tenantId}/voice-settings";
const localSpeechPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech";
const localSpeechActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions";

export const DEFAULT_VOICE_SETTINGS: TeamHubVoiceSettings = {
  keep_loaded_seconds: 900,
  language: "auto",
  silence_timeout_seconds: 0,
  speech_provider: "auto",
  tts_auto_read_reply: false,
  tts_coexist_policy: "yield_to_llm",
  tts_engine: "local",
  tts_show_read_button: true,
  tts_speed: 1,
  tts_volume: 100,
  use_gpu: true,
};

/**
 * Keep existing downloads and retries manageable after Tiny. Only hide a
 * legacy model when it is absent, without changing the dispatch order.
 */
export function visibleLocalSpeechModels(
  entries: readonly TeamHubLocalSpeechModel[],
): TeamHubLocalSpeechModel[] {
  const models = voiceInventoryItems(entries);
  const legacyId = legacySpeechModelId(models);
  function rank(model: TeamHubLocalSpeechModel): number {
    if (model.id === legacyId) return -1;
    if (model.quality_rating === "high-multilingual") return 2;
    if (model.quality_rating === "fast-cjk") return 0;
    return 1;
  }
  return models
    .filter((model) => model.id !== legacyId || model.state !== "absent")
    .sort(
      (left, right) =>
        rank(right) - rank(left) ||
        right.disk_size_bytes - left.disk_size_bytes,
    );
}

export type SpeechInventoryComputer = TeamHubLocalComputerPage["items"][number];

export interface ResolveSpeechComputerInput {
  computers: readonly SpeechInventoryComputer[];
  configuredComputerId?: string | null;
  desktopComputerId?: string | null;
}

/**
 * Picks the target Computer for local speech using consistent online-preferred
 * rules across Settings → Voice and the voice quick-setup dialog:
 * 1. Online Computer: configured -> desktop -> first online
 * 2. Offline fallback (configured -> desktop -> first) only when none are online
 */
export function resolveSpeechComputer({
  computers,
  configuredComputerId,
  desktopComputerId,
}: ResolveSpeechComputerInput): SpeechInventoryComputer | undefined {
  const online = computers.filter((item) => item.status === "online");
  if (online.length > 0) {
    if (configuredComputerId) {
      const configured = online.find(
        (item) => item.computer_id === configuredComputerId,
      );
      if (configured) return configured;
    }
    if (desktopComputerId) {
      const desktop = online.find(
        (item) => item.computer_id === desktopComputerId,
      );
      if (desktop) return desktop;
    }
    return online[0];
  }
  if (configuredComputerId) {
    const configured = computers.find(
      (item) => item.computer_id === configuredComputerId,
    );
    if (configured) return configured;
  }
  if (desktopComputerId) {
    const desktop = computers.find(
      (item) => item.computer_id === desktopComputerId,
    );
    if (desktop) return desktop;
  }
  return computers[0];
}

import {
  localSpeechQueryKey,
  localTtsQueryKey,
  tenantLocalSpeechQueryKey,
  tenantLocalTtsQueryKey,
  voiceSettingsQueryKey,
} from "./voice-settings-query-keys";

export {
  localSpeechQueryKey,
  localTtsQueryKey,
  tenantLocalSpeechQueryKey,
  tenantLocalTtsQueryKey,
  voiceSettingsQueryKey,
};

// Remote Kit publishes installed models. Selection is a user preference,
// while configuration and model lifecycle belong to the deployment host.
export function isRemoteAudio(
  client: QueryClient | undefined,
  key: ReturnType<typeof localSpeechQueryKey | typeof localTtsQueryKey>,
) {
  return client?.getQueryData<{ remote?: boolean }>(key)?.remote === true;
}

export function localSpeechActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-speech-action", computerId] as const;
}

let globalVoiceSettingsWriteEpoch = 0;
let globalLocalModelLifecycleSeq = 0;
let nextLocalModelCleanupId = 0;
let nextLocalModelActionLockId = 0;

interface TenantVoiceSettingsCoordinator {
  activeReaders: number;
  inFlightWriters: number;
  tail: Promise<void> | null;
  writeEpoch: number;
}

const voiceSettingsCoordinatorByTenant = new Map<
  string,
  TenantVoiceSettingsCoordinator
>();

function cloneVoiceSettingsSnapshot<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneVoiceSettingsSnapshot(item)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      Object.defineProperty(out, key, {
        configurable: true,
        enumerable: true,
        value: cloneVoiceSettingsSnapshot(entry),
        writable: true,
      });
    }
  }
  return out as T;
}

function getOrCreateVoiceSettingsCoordinator(
  tenantId: string,
): TenantVoiceSettingsCoordinator {
  let state = voiceSettingsCoordinatorByTenant.get(tenantId);
  if (!state) {
    state = {
      activeReaders: 0,
      inFlightWriters: 0,
      tail: null,
      writeEpoch: globalVoiceSettingsWriteEpoch,
    };
    voiceSettingsCoordinatorByTenant.set(tenantId, state);
  }
  return state;
}

function bumpWriteEpoch(state: TenantVoiceSettingsCoordinator): void {
  globalVoiceSettingsWriteEpoch += 1;
  state.writeEpoch = globalVoiceSettingsWriteEpoch;
}

function maybeEvictVoiceSettingsCoordinator(tenantId: string): void {
  const entry = voiceSettingsCoordinatorByTenant.get(tenantId);
  if (!entry) return;
  if (
    entry.activeReaders === 0 &&
    entry.inFlightWriters === 0 &&
    entry.tail === null
  ) {
    voiceSettingsCoordinatorByTenant.delete(tenantId);
  }
}

async function fetchVoiceSettingsRaw(
  client: TeamHubClient,
  tenantId: string,
  signal?: AbortSignal,
): Promise<TeamHubVoiceSettings> {
  return teamHubData(
    client.api.GET(voiceSettingsPath, {
      params: { path: { tenantId } },
      signal,
    }),
  );
}

export interface VoiceSettingsMutationContext {
  ensureFreshSettings: (
    client: TeamHubClient,
    fallback: TeamHubVoiceSettings,
  ) => Promise<TeamHubVoiceSettings>;
  getLatestSettings: (fallback: TeamHubVoiceSettings) => TeamHubVoiceSettings;
  publishSettings: (updated: TeamHubVoiceSettings) => Promise<void>;
}

/**
 * Serializes all voice-settings writes per tenant in strict FIFO order,
 * cancels overlapping GET refetches, and performs an unconditional fresh
 * server GET with an unaliased local deep clone for every read-modify-write
 * operation so stale caches, cross-tab edits, or mutating QueryCache
 * subscribers / structuralSharing callbacks can never corrupt writes.
 */
export function enqueueVoiceSettingsMutation<T>(
  queryClient: QueryClient | undefined,
  tenantId: string,
  task: (context: VoiceSettingsMutationContext) => Promise<T>,
): Promise<T> {
  const state = getOrCreateVoiceSettingsCoordinator(tenantId);
  const queryKey = voiceSettingsQueryKey(tenantId);
  state.inFlightWriters += 1;
  bumpWriteEpoch(state);

  const run = async (): Promise<T> => {
    bumpWriteEpoch(state);
    if (queryClient) {
      await queryClient.cancelQueries({ queryKey });
    }
    const context: VoiceSettingsMutationContext = {
      ensureFreshSettings: async (client) => {
        const raw = await fetchVoiceSettingsRaw(client, tenantId);
        // Capture an independent unaliased deep clone before touching
        // QueryCache so in-place structuralSharing or mutating subscribers
        // cannot alter the authoritative snapshot used by this write.
        const authoritative = cloneVoiceSettingsSnapshot(raw);
        if (queryClient) {
          await queryClient.cancelQueries({ queryKey });
          queryClient.setQueryData(queryKey, cloneVoiceSettingsSnapshot(raw));
        }
        return authoritative;
      },
      getLatestSettings: (fallback) =>
        queryClient?.getQueryData<TeamHubVoiceSettings>(queryKey) ?? fallback,
      publishSettings: async (updated) => {
        bumpWriteEpoch(state);
        if (queryClient) {
          await queryClient.cancelQueries({ queryKey });
          queryClient.setQueryData(
            queryKey,
            cloneVoiceSettingsSnapshot(updated),
          );
        }
      },
    };
    let failed = false;
    try {
      return await task(context);
    } catch (error) {
      failed = true;
      bumpWriteEpoch(state);
      throw error;
    } finally {
      state.inFlightWriters = Math.max(0, state.inFlightWriters - 1);
      if (failed && queryClient) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
  };

  const previous = state.tail ?? Promise.resolve();
  const result = previous.then(run, run);
  const nextTail = result.then(
    () => undefined,
    () => undefined,
  );
  state.tail = nextTail;
  void nextTail.finally(() => {
    if (state.tail === nextTail) {
      state.tail = null;
    }
    maybeEvictVoiceSettingsCoordinator(tenantId);
  });
  return result;
}

export type LocalModelInFlightActionKind = "download" | "remove" | "use";

export interface LocalModelInFlightActionLock {
  readonly action: LocalModelInFlightActionKind;
  cancelled?: boolean;
  readonly computerId: string;
  readonly lockId: number;
  readonly modelId: string;
  readonly startedAtSeq: number;
  superseded?: boolean;
  readonly tenantId: string;
}

export interface AcceptedLocalModelActionSnapshot {
  readonly modelError: string | undefined;
  readonly modelState: string | undefined;
  readonly observedAt: string | undefined;
}

export interface AcceptedLocalModelActionRecord {
  readonly action: "download" | "remove";
  readonly computerId: string;
  readonly expiresAtMs: number;
  readonly modelId: string;
  readonly requestedFrom: AcceptedLocalModelActionSnapshot;
  readonly startedAtSeq: number;
}

export interface PendingRemovedModelCleanup {
  readonly cleanupId: number;
  readonly computerId: string;
  readonly createdAtSeq: number;
  readonly modelId: string;
  readonly removedObservedAt?: string;
  readonly tenantId: string;
}

export interface LocalModelCleanupSnapshot {
  readonly acceptedByTarget: ReadonlyMap<
    string,
    AcceptedLocalModelActionRecord
  >;
  readonly inFlightByTarget: ReadonlyMap<string, LocalModelInFlightActionKind>;
  readonly pending: readonly PendingRemovedModelCleanup[];
  readonly retrying: boolean;
}

interface DirectActivationRecord {
  readonly opId: number;
  readonly startedAtSeq: number;
}

interface TenantLocalModelStoreEntry {
  readonly acceptedActions: Map<string, AcceptedLocalModelActionRecord>;
  readonly activeDirectActivations: Map<string, Map<number, number>>;
  readonly activeInitialCleanups: Map<number, PendingRemovedModelCleanup>;
  readonly inFlightActions: Map<string, LocalModelInFlightActionLock>;
  inFlightCleanups: number;
  readonly listeners: Set<() => void>;
  pending: PendingRemovedModelCleanup[];
  retrying: boolean;
  snapshot: LocalModelCleanupSnapshot;
}

const ACCEPTED_ACTION_TTL_MS = 60_000;

const EMPTY_IN_FLIGHT_MAP: ReadonlyMap<string, LocalModelInFlightActionKind> =
  new Map();
const EMPTY_ACCEPTED_MAP: ReadonlyMap<string, AcceptedLocalModelActionRecord> =
  new Map();

const EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT: LocalModelCleanupSnapshot = {
  acceptedByTarget: EMPTY_ACCEPTED_MAP,
  inFlightByTarget: EMPTY_IN_FLIGHT_MAP,
  pending: [],
  retrying: false,
};

const localModelStoreByQueryClient = new WeakMap<
  QueryClient,
  Map<string, TenantLocalModelStoreEntry>
>();

const weakRefByQueryClient = new WeakMap<QueryClient, WeakRef<QueryClient>>();
const mutationCacheBoundByQueryClient = new WeakMap<QueryClient, boolean>();
const expiryTimerByQueryClient = new WeakMap<
  QueryClient,
  {
    readonly expiresAtMs: number;
    readonly timer: ReturnType<typeof setTimeout>;
  }
>();
const activeExpiryTimers = new Set<ReturnType<typeof setTimeout>>();
const knownCleanupClientRefs = new Set<WeakRef<QueryClient>>();
const cleanupClientFinalizer =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<WeakRef<QueryClient>>((ref) => {
        knownCleanupClientRefs.delete(ref);
      })
    : undefined;

/**
 * Ephemeral fallback ONLY for direct `activateLocalSpeechModel` calls made
 * without a QueryClient (always cleaned in finally; holds zero QueryClients).
 */
const activeStatelessActivationsByTenantTarget = new Map<
  string,
  Map<number, DirectActivationRecord>
>();

function localModelTargetKey(computerId: string, modelId: string): string {
  return `${computerId}\u0000${modelId}`;
}

function localModelActionKey(
  computerId: string,
  modelId: string,
  action: LocalModelInFlightActionKind,
): string {
  return `${computerId}\u0000${modelId}\u0000${action}`;
}

function globalTenantTargetKey(
  tenantId: string,
  computerId: string,
  modelId: string,
): string {
  return `${tenantId}\u0000${computerId}\u0000${modelId}`;
}

function registerWeakQueryClient(queryClient: QueryClient): void {
  let ref = weakRefByQueryClient.get(queryClient);
  if (!ref) {
    ref = new WeakRef(queryClient);
    weakRefByQueryClient.set(queryClient, ref);
    cleanupClientFinalizer?.register(queryClient, ref);
  }
  knownCleanupClientRefs.add(ref);
  bindMutationCacheLockCleanup(queryClient, ref);
}

function bindMutationCacheLockCleanup(
  queryClient: QueryClient,
  clientRef: WeakRef<QueryClient>,
): void {
  if (
    mutationCacheBoundByQueryClient.get(queryClient) ||
    typeof queryClient.getMutationCache !== "function"
  ) {
    return;
  }
  mutationCacheBoundByQueryClient.set(queryClient, true);
  queryClient.getMutationCache().subscribe((event) => {
    if (event.type !== "removed") {
      return;
    }
    const liveClient = clientRef.deref();
    if (!liveClient) {
      return;
    }
    const vars = event.mutation.state.variables as
      | { readonly inFlightLock?: LocalModelInFlightActionLock }
      | undefined;
    if (vars?.inFlightLock) {
      if (event.mutation.state.status === "pending") {
        vars.inFlightLock.cancelled = true;
      }
      releaseLocalModelInFlightAction(liveClient, vars.inFlightLock);
    }
  });
}

function pruneDeadWeakQueryClients(): void {
  for (const ref of knownCleanupClientRefs) {
    if (ref.deref() === undefined) {
      knownCleanupClientRefs.delete(ref);
    }
  }
}

function liveKnownQueryClients(
  originatingQueryClient?: QueryClient,
): Set<QueryClient> {
  pruneDeadWeakQueryClients();
  const clients = new Set<QueryClient>();
  for (const ref of knownCleanupClientRefs) {
    const client = ref.deref();
    if (client) {
      clients.add(client);
    }
  }
  if (originatingQueryClient) {
    clients.add(originatingQueryClient);
  }
  return clients;
}

function extractSpeechModelSnapshot(
  view: TeamHubLocalSpeechView | undefined,
  modelId: string,
): AcceptedLocalModelActionSnapshot {
  const model = voiceInventoryItems(view?.models).find(
    (item) => item.id === modelId,
  );
  return {
    modelError: model?.error?.message ?? undefined,
    modelState: model?.state,
    observedAt: view?.observed_at ?? undefined,
  };
}

function isAcceptedActionStillUnreported(
  record: AcceptedLocalModelActionRecord,
  view: TeamHubLocalSpeechView | undefined,
  nowMs = Date.now(),
): boolean {
  if (nowMs >= record.expiresAtMs) {
    return false;
  }
  if (!view) {
    return true;
  }
  const now = extractSpeechModelSnapshot(view, record.modelId);
  const unmoved =
    now.modelState === record.requestedFrom.modelState &&
    now.modelError === record.requestedFrom.modelError;
  if (record.action === "download") {
    return unmoved;
  }
  return unmoved && now.observedAt === record.requestedFrom.observedAt;
}

function clearClientExpiryTimer(queryClient: QueryClient): void {
  const scheduled = expiryTimerByQueryClient.get(queryClient);
  if (!scheduled) return;
  clearTimeout(scheduled.timer);
  activeExpiryTimers.delete(scheduled.timer);
  expiryTimerByQueryClient.delete(queryClient);
}

function scheduleClientExpirySweep(
  queryClient: QueryClient,
  nowMs = Date.now(),
): void {
  const tenantMap = localModelStoreByQueryClient.get(queryClient);
  if (!tenantMap) {
    clearClientExpiryTimer(queryClient);
    return;
  }
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of tenantMap.values()) {
    for (const record of entry.acceptedActions.values()) {
      if (record.expiresAtMs < earliest) {
        earliest = record.expiresAtMs;
      }
    }
  }
  if (!Number.isFinite(earliest)) {
    clearClientExpiryTimer(queryClient);
    return;
  }
  const existing = expiryTimerByQueryClient.get(queryClient);
  if (
    existing &&
    existing.expiresAtMs > nowMs &&
    existing.expiresAtMs <= earliest
  ) {
    return;
  }
  clearClientExpiryTimer(queryClient);
  const clientRef = weakRefByQueryClient.get(queryClient);
  if (!clientRef) return;
  const delayMs = Math.max(0, earliest - nowMs);
  const timer = setTimeout(() => {
    activeExpiryTimers.delete(timer);
    const liveClient = clientRef.deref();
    if (!liveClient) return;
    if (expiryTimerByQueryClient.get(liveClient)?.timer === timer) {
      expiryTimerByQueryClient.delete(liveClient);
    }
    sweepExpiredLocalModelEntries(liveClient);
  }, delayMs);
  (timer as { unref?: () => void }).unref?.();
  activeExpiryTimers.add(timer);
  expiryTimerByQueryClient.set(queryClient, { expiresAtMs: earliest, timer });
}

function pruneExpiredAcceptedActionsOnEntry(
  entry: TenantLocalModelStoreEntry,
  nowMs = Date.now(),
): boolean {
  let changed = false;
  for (const [key, record] of entry.acceptedActions) {
    if (nowMs >= record.expiresAtMs) {
      entry.acceptedActions.delete(key);
      changed = true;
    }
  }
  return changed;
}

/**
 * Sweeps expired accepted-action records across EVERY tenant entry on this
 * QueryClient and evicts idle empty tenant maps so expired entries never linger.
 */
export function sweepExpiredLocalModelEntries(
  queryClient: QueryClient,
  nowMs = Date.now(),
): void {
  const tenantMap = localModelStoreByQueryClient.get(queryClient);
  if (!tenantMap) {
    clearClientExpiryTimer(queryClient);
    return;
  }
  for (const [tid, entry] of [...tenantMap.entries()]) {
    const changed = pruneExpiredAcceptedActionsOnEntry(entry, nowMs);
    if (changed && entry.listeners.size > 0) {
      commitLocalModelSnapshot(entry);
    }
    maybeEvictLocalModelEntry(queryClient, tid);
  }
  scheduleClientExpirySweep(queryClient, nowMs);
}

export function nextLocalModelLifecycleSeq(): number {
  globalLocalModelLifecycleSeq += 1;
  return globalLocalModelLifecycleSeq;
}

function hasNewerInFlightReinstallOrActivation(
  tenantId: string,
  computerId: string,
  modelId: string,
  cleanupCreatedAtSeq: number,
  originatingQueryClient?: QueryClient,
): boolean {
  const globalKey = globalTenantTargetKey(tenantId, computerId, modelId);
  const statelessOps = activeStatelessActivationsByTenantTarget.get(globalKey);
  if (statelessOps) {
    for (const record of statelessOps.values()) {
      if (record.startedAtSeq > cleanupCreatedAtSeq) {
        return true;
      }
    }
  }
  const targetKey = localModelTargetKey(computerId, modelId);
  for (const client of liveKnownQueryClients(originatingQueryClient)) {
    const entry = localModelStoreByQueryClient.get(client)?.get(tenantId);
    if (!entry) continue;
    for (const lock of entry.inFlightActions.values()) {
      if (
        (lock.action === "download" || lock.action === "use") &&
        lock.computerId === computerId &&
        lock.modelId === modelId &&
        lock.startedAtSeq > cleanupCreatedAtSeq
      ) {
        return true;
      }
    }
    const directActivations = entry.activeDirectActivations.get(targetKey);
    if (directActivations) {
      for (const startedAtSeq of directActivations.values()) {
        if (startedAtSeq > cleanupCreatedAtSeq) {
          return true;
        }
      }
    }
  }
  return false;
}

function getOrCreateLocalModelEntry(
  queryClient: QueryClient,
  tenantId: string,
): TenantLocalModelStoreEntry {
  registerWeakQueryClient(queryClient);
  sweepExpiredLocalModelEntries(queryClient);
  let tenantMap = localModelStoreByQueryClient.get(queryClient);
  if (!tenantMap) {
    tenantMap = new Map<string, TenantLocalModelStoreEntry>();
    localModelStoreByQueryClient.set(queryClient, tenantMap);
  }
  let entry = tenantMap.get(tenantId);
  if (!entry) {
    entry = {
      acceptedActions: new Map<string, AcceptedLocalModelActionRecord>(),
      activeDirectActivations: new Map<string, Map<number, number>>(),
      activeInitialCleanups: new Map<number, PendingRemovedModelCleanup>(),
      inFlightActions: new Map<string, LocalModelInFlightActionLock>(),
      inFlightCleanups: 0,
      listeners: new Set<() => void>(),
      pending: [],
      retrying: false,
      snapshot: EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT,
    };
    tenantMap.set(tenantId, entry);
  }
  return entry;
}

export function recordAcceptedLocalModelAction(
  queryClient: QueryClient,
  tenantId: string,
  {
    action,
    computerId,
    modelId,
    requestedFrom,
    startedAtSeq,
  }: {
    readonly action: "download" | "remove";
    readonly computerId: string;
    readonly modelId: string;
    readonly requestedFrom: AcceptedLocalModelActionSnapshot;
    readonly startedAtSeq?: number;
  },
): void {
  const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
  const seq = startedAtSeq ?? ++globalLocalModelLifecycleSeq;
  const key = localModelTargetKey(computerId, modelId);
  const existing = entry.acceptedActions.get(key);
  if (existing && existing.startedAtSeq > seq) {
    return;
  }
  entry.acceptedActions.set(key, {
    action,
    computerId,
    expiresAtMs: Date.now() + ACCEPTED_ACTION_TTL_MS,
    modelId,
    requestedFrom,
    startedAtSeq: seq,
  });
  commitLocalModelSnapshot(entry);
  scheduleClientExpirySweep(queryClient);
}

export function clearAcceptedLocalModelAction(
  tenantId: string,
  computerId: string,
  modelId: string,
  options?: {
    readonly actions?: readonly ("download" | "remove")[];
    readonly maxStartedAtSeq?: number;
    readonly originatingQueryClient?: QueryClient;
  },
): void {
  const key = localModelTargetKey(computerId, modelId);
  const allowedActionSet = options?.actions
    ? new Set(options.actions)
    : undefined;
  const maxSeq = options?.maxStartedAtSeq;
  for (const client of liveKnownQueryClients(options?.originatingQueryClient)) {
    const entry = localModelStoreByQueryClient.get(client)?.get(tenantId);
    if (!entry) continue;
    const record = entry.acceptedActions.get(key);
    if (!record) continue;
    if (allowedActionSet && !allowedActionSet.has(record.action)) {
      continue;
    }
    if (maxSeq !== undefined && record.startedAtSeq > maxSeq) {
      continue;
    }
    entry.acceptedActions.delete(key);
    commitLocalModelSnapshot(entry);
    maybeEvictLocalModelEntry(client, tenantId);
  }
}

export function clearConfirmedAcceptedLocalModelActions(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  view: TeamHubLocalSpeechView | undefined,
): void {
  const entry = localModelStoreByQueryClient.get(queryClient)?.get(tenantId);
  if (!entry || entry.acceptedActions.size === 0) return;
  const nowMs = Date.now();
  let changed = false;
  for (const [key, record] of [...entry.acceptedActions.entries()]) {
    if (nowMs >= record.expiresAtMs) {
      entry.acceptedActions.delete(key);
      changed = true;
      continue;
    }
    if (
      record.computerId === computerId &&
      view &&
      !isAcceptedActionStillUnreported(record, view, nowMs)
    ) {
      entry.acceptedActions.delete(key);
      changed = true;
    }
  }
  if (changed) {
    commitLocalModelSnapshot(entry);
    maybeEvictLocalModelEntry(queryClient, tenantId);
  }
}

function hasNewerUnconfirmedDownload(
  tenantId: string,
  computerId: string,
  modelId: string,
  cleanupCreatedAtSeq: number,
  originatingQueryClient?: QueryClient,
): boolean {
  const key = localModelTargetKey(computerId, modelId);
  const nowMs = Date.now();
  for (const client of liveKnownQueryClients(originatingQueryClient)) {
    sweepExpiredLocalModelEntries(client, nowMs);
    const entry = localModelStoreByQueryClient.get(client)?.get(tenantId);
    if (!entry) continue;
    const record = entry.acceptedActions.get(key);
    if (!record || record.action !== "download") continue;
    if (nowMs >= record.expiresAtMs) {
      entry.acceptedActions.delete(key);
      if (entry.listeners.size > 0) {
        commitLocalModelSnapshot(entry);
      }
      maybeEvictLocalModelEntry(client, tenantId);
      continue;
    }
    if (record.startedAtSeq > cleanupCreatedAtSeq) {
      return true;
    }
  }
  return false;
}

function buildInFlightByTargetMap(
  inFlightActions: ReadonlyMap<string, LocalModelInFlightActionLock>,
): ReadonlyMap<string, LocalModelInFlightActionKind> {
  if (inFlightActions.size === 0) {
    return EMPTY_IN_FLIGHT_MAP;
  }
  const map = new Map<string, LocalModelInFlightActionKind>();
  for (const lock of inFlightActions.values()) {
    const targetKey = localModelTargetKey(lock.computerId, lock.modelId);
    const existing = map.get(targetKey);
    // Prioritize remove > download > use when rendering a row's pending badge.
    if (
      !existing ||
      lock.action === "remove" ||
      (lock.action === "download" && existing === "use")
    ) {
      map.set(targetKey, lock.action);
    }
  }
  return map;
}

function commitLocalModelSnapshot(entry: TenantLocalModelStoreEntry): void {
  const inFlightByTarget = buildInFlightByTargetMap(entry.inFlightActions);
  const acceptedByTarget: ReadonlyMap<string, AcceptedLocalModelActionRecord> =
    entry.acceptedActions.size === 0
      ? EMPTY_ACCEPTED_MAP
      : new Map(entry.acceptedActions);
  entry.snapshot =
    entry.pending.length === 0 &&
    !entry.retrying &&
    inFlightByTarget.size === 0 &&
    acceptedByTarget.size === 0
      ? EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT
      : {
          acceptedByTarget,
          inFlightByTarget,
          pending: [...entry.pending],
          retrying: entry.retrying,
        };
  for (const listener of entry.listeners) {
    listener();
  }
}

function maybeEvictLocalModelEntry(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const tenantMap = localModelStoreByQueryClient.get(queryClient);
  const entry = tenantMap?.get(tenantId);
  if (!entry) return;
  pruneExpiredAcceptedActionsOnEntry(entry);
  if (
    entry.pending.length === 0 &&
    entry.activeInitialCleanups.size === 0 &&
    entry.activeDirectActivations.size === 0 &&
    !entry.retrying &&
    entry.inFlightCleanups === 0 &&
    entry.inFlightActions.size === 0 &&
    entry.acceptedActions.size === 0 &&
    entry.listeners.size === 0
  ) {
    tenantMap?.delete(tenantId);
    if (tenantMap && tenantMap.size === 0) {
      clearClientExpiryTimer(queryClient);
      localModelStoreByQueryClient.delete(queryClient);
      const ref = weakRefByQueryClient.get(queryClient);
      if (ref) {
        knownCleanupClientRefs.delete(ref);
      }
    }
  }
}

export function getInFlightLocalModelAction(
  snapshot: LocalModelCleanupSnapshot,
  computerId: string,
  modelId: string,
): LocalModelInFlightActionKind | undefined {
  return snapshot.inFlightByTarget.get(
    localModelTargetKey(computerId, modelId),
  );
}

export function getAcceptedLocalModelAction(
  snapshot: LocalModelCleanupSnapshot,
  computerId: string,
  modelId: string,
  view: TeamHubLocalSpeechView | undefined,
): "download" | "remove" | undefined {
  const record = snapshot.acceptedByTarget.get(
    localModelTargetKey(computerId, modelId),
  );
  if (!record) return undefined;
  return isAcceptedActionStillUnreported(record, view)
    ? record.action
    : undefined;
}

export function hasUnreportedAcceptedLocalModelAction(
  snapshot: LocalModelCleanupSnapshot,
  computerId: string | undefined,
  view: TeamHubLocalSpeechView | undefined,
): boolean {
  if (!computerId || snapshot.acceptedByTarget.size === 0) {
    return false;
  }
  const nowMs = Date.now();
  for (const record of snapshot.acceptedByTarget.values()) {
    if (
      record.computerId === computerId &&
      isAcceptedActionStillUnreported(record, view, nowMs)
    ) {
      return true;
    }
  }
  return false;
}

export function nextAcceptedLocalModelExpiryMs(
  snapshot: LocalModelCleanupSnapshot,
): number | null {
  if (snapshot.acceptedByTarget.size === 0) {
    return null;
  }
  let earliest = Number.POSITIVE_INFINITY;
  for (const record of snapshot.acceptedByTarget.values()) {
    if (record.expiresAtMs < earliest) {
      earliest = record.expiresAtMs;
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export function acquireLocalModelInFlightAction(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  action: LocalModelInFlightActionKind,
  view?: TeamHubLocalSpeechView,
): LocalModelInFlightActionLock | null {
  const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
  // Reject ANY incompatible concurrent action (download, remove, or use) on
  // the same (tenantId, computerId, modelId) target — both while transport is
  // in flight and while an accepted action awaits inventory confirmation.
  for (const existing of entry.inFlightActions.values()) {
    if (existing.computerId === computerId && existing.modelId === modelId) {
      return null;
    }
  }
  const targetKey = localModelTargetKey(computerId, modelId);
  const existingAccepted = entry.acceptedActions.get(targetKey);
  if (
    existingAccepted &&
    isAcceptedActionStillUnreported(existingAccepted, view)
  ) {
    return null;
  }
  globalLocalModelLifecycleSeq += 1;
  const startedAtSeq = globalLocalModelLifecycleSeq;
  const lockId = ++nextLocalModelActionLockId;
  const lock: LocalModelInFlightActionLock = {
    action,
    computerId,
    lockId,
    modelId,
    startedAtSeq,
    tenantId,
  };
  entry.inFlightActions.set(
    localModelActionKey(computerId, modelId, action),
    lock,
  );
  commitLocalModelSnapshot(entry);
  return lock;
}

export function releaseLocalModelInFlightAction(
  queryClient: QueryClient,
  lock: LocalModelInFlightActionLock,
): void {
  const entry = localModelStoreByQueryClient
    .get(queryClient)
    ?.get(lock.tenantId);
  if (!entry) return;
  const actionKey = localModelActionKey(
    lock.computerId,
    lock.modelId,
    lock.action,
  );
  const existing = entry.inFlightActions.get(actionKey);
  if (existing && existing.lockId === lock.lockId) {
    entry.inFlightActions.delete(actionKey);
    commitLocalModelSnapshot(entry);
  }
  maybeEvictLocalModelEntry(queryClient, lock.tenantId);
}

export function getLocalModelCleanupSnapshot(
  queryClient: QueryClient,
  tenantId: string,
): LocalModelCleanupSnapshot {
  return (
    localModelStoreByQueryClient.get(queryClient)?.get(tenantId)?.snapshot ??
    EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT
  );
}

export function subscribeLocalModelCleanup(
  queryClient: QueryClient,
  tenantId: string,
  listener: () => void,
): () => void {
  const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    maybeEvictLocalModelEntry(queryClient, tenantId);
  };
}

export function recordLocalModelRemoval(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  options?: {
    readonly removedObservedAt?: string;
    readonly startedAtSeq?: number;
  },
): PendingRemovedModelCleanup {
  const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
  const createdAtSeq = options?.startedAtSeq ?? ++globalLocalModelLifecycleSeq;
  const cleanupId = ++nextLocalModelCleanupId;
  const target: PendingRemovedModelCleanup = {
    cleanupId,
    computerId,
    createdAtSeq,
    modelId,
    removedObservedAt: options?.removedObservedAt,
    tenantId,
  };
  for (const [id, existing] of entry.activeInitialCleanups) {
    if (existing.computerId === computerId && existing.modelId === modelId) {
      entry.activeInitialCleanups.delete(id);
    }
  }
  const previousCount = entry.pending.length;
  entry.pending = entry.pending.filter(
    (item) => !(item.computerId === computerId && item.modelId === modelId),
  );
  entry.activeInitialCleanups.set(cleanupId, target);
  if (entry.pending.length !== previousCount) {
    commitLocalModelSnapshot(entry);
  }
  return target;
}

/**
 * Supersedes live cleanup targets AND in-flight remove locks strictly older
 * than `operationStartedAtSeq` across all weakly known QueryClients, evicting
 * every affected idle entry.
 */
function supersedeLocalModelCleanupsStartedBefore(
  tenantId: string,
  computerId: string,
  modelId: string,
  operationStartedAtSeq: number,
  originatingQueryClient?: QueryClient,
): void {
  for (const client of liveKnownQueryClients(originatingQueryClient)) {
    const entry = localModelStoreByQueryClient.get(client)?.get(tenantId);
    if (!entry) continue;
    for (const lock of entry.inFlightActions.values()) {
      if (
        lock.action === "remove" &&
        lock.computerId === computerId &&
        lock.modelId === modelId &&
        lock.startedAtSeq < operationStartedAtSeq
      ) {
        lock.superseded = true;
      }
    }
    let initialRemoved = false;
    for (const [id, existing] of entry.activeInitialCleanups) {
      if (
        existing.computerId === computerId &&
        existing.modelId === modelId &&
        existing.createdAtSeq < operationStartedAtSeq
      ) {
        entry.activeInitialCleanups.delete(id);
        initialRemoved = true;
      }
    }
    const before = entry.pending.length;
    entry.pending = entry.pending.filter(
      (item) =>
        !(
          item.computerId === computerId &&
          item.modelId === modelId &&
          item.createdAtSeq < operationStartedAtSeq
        ),
    );
    if (entry.pending.length !== before) {
      commitLocalModelSnapshot(entry);
    }
    if (entry.pending.length !== before || initialRemoved) {
      maybeEvictLocalModelEntry(client, tenantId);
    }
  }
}

function isCleanupTargetLive(
  entry: TenantLocalModelStoreEntry,
  target: PendingRemovedModelCleanup,
  isRetry: boolean,
): boolean {
  if (isRetry) {
    return entry.pending.some((item) => item.cleanupId === target.cleanupId);
  }
  return entry.activeInitialCleanups.has(target.cleanupId);
}

type RetryInventoryVerdict = "absent" | "installed" | "uncertain";

function classifyRetryInventoryModel(
  view: TeamHubLocalSpeechView | undefined,
  targetComputerId: string,
  modelId: string,
): RetryInventoryVerdict {
  if (!view?.available || !Array.isArray(view.models)) {
    return "uncertain";
  }
  // Reject contradictory responses for another computer or an offline computer.
  if (
    view.computer?.computer_id !== targetComputerId ||
    view.computer?.status !== "online"
  ) {
    return "uncertain";
  }
  // Require exactly ONE unambiguous row for modelId (reject duplicate rows).
  const matchingRows = voiceInventoryItems(view.models).filter(
    (item) => item.id === modelId,
  );
  if (matchingRows.length !== 1) {
    return "uncertain";
  }
  const model = matchingRows[0]!;
  if (model.state === "absent") {
    return "absent";
  }
  if (
    model.state === "idle" ||
    model.state === "loaded" ||
    model.state === "loading"
  ) {
    return "installed";
  }
  // Provisional downloading/deleting/failed/unknown states fail closed so we
  // neither clear a reinstalling model nor silently discard recovery.
  return "uncertain";
}

function isObservedAtNewer(
  candidate: string | undefined,
  baseline: string | undefined,
): boolean {
  if (!candidate || !baseline || candidate === baseline) {
    return false;
  }
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (Number.isFinite(candidateMs) && Number.isFinite(baselineMs)) {
    return candidateMs > baselineMs;
  }
  return candidate > baseline;
}

type InitialCleanupInventoryVerdict = "defer" | "installed" | "proceed";

function classifyInitialCleanupInventory(
  view: TeamHubLocalSpeechView | undefined,
  target: PendingRemovedModelCleanup,
): InitialCleanupInventoryVerdict {
  if (!view?.available || !Array.isArray(view.models)) {
    return "proceed";
  }
  if (
    view.computer?.computer_id !== target.computerId ||
    view.computer?.status !== "online"
  ) {
    return "proceed";
  }
  const matchingRows = voiceInventoryItems(view.models).filter(
    (item) => item.id === target.modelId,
  );
  if (matchingRows.length !== 1) {
    return "proceed";
  }
  const model = matchingRows[0]!;
  if (model.state === "downloading") {
    return "defer";
  }
  if (
    isObservedAtNewer(
      view.observed_at ?? undefined,
      target.removedObservedAt,
    ) &&
    (model.state === "idle" ||
      model.state === "loaded" ||
      model.state === "loading")
  ) {
    return "installed";
  }
  return "proceed";
}

export async function reconcileRemovedModelsCleanup({
  client,
  fallbackSettings,
  isRetry,
  queryClient,
  targets,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly fallbackSettings: TeamHubVoiceSettings;
  readonly isRetry: boolean;
  readonly queryClient: QueryClient;
  readonly targets: readonly PendingRemovedModelCleanup[];
  readonly tenantId: string;
}): Promise<void> {
  sweepExpiredLocalModelEntries(queryClient);
  const existingEntry = localModelStoreByQueryClient
    .get(queryClient)
    ?.get(tenantId);
  if (!existingEntry) {
    return;
  }
  if (isRetry && existingEntry.retrying) {
    return;
  }
  const candidateTargets =
    isRetry && targets.length === 0 ? existingEntry.pending : targets;
  const liveTargets = candidateTargets.filter((target) =>
    isCleanupTargetLive(existingEntry, target, isRetry),
  );
  if (liveTargets.length === 0) {
    maybeEvictLocalModelEntry(queryClient, tenantId);
    return;
  }
  if (isRetry) {
    existingEntry.retrying = true;
    commitLocalModelSnapshot(existingEntry);
  }
  existingEntry.inFlightCleanups += 1;
  try {
    const resolvedCleanupIds = await enqueueVoiceSettingsMutation<
      readonly number[]
    >(
      queryClient,
      tenantId,
      async ({ ensureFreshSettings, publishSettings }) => {
        const liveBeforeGet = liveTargets.filter((target) =>
          isCleanupTargetLive(existingEntry, target, isRetry),
        );
        if (liveBeforeGet.length === 0) {
          return [];
        }
        const initialSettings = await ensureFreshSettings(
          client,
          fallbackSettings,
        );
        const liveAfterFirstGet = liveBeforeGet.filter((target) =>
          isCleanupTargetLive(existingEntry, target, isRetry),
        );
        const matchedTarget = liveAfterFirstGet.find((target) => {
          const matchesConfiguredComputer =
            !initialSettings.local_computer_id ||
            initialSettings.local_computer_id === target.computerId;
          return (
            matchesConfiguredComputer &&
            initialSettings.local_model_id === target.modelId
          );
        });
        if (!matchedTarget) {
          // Fresh server settings do not select any of these live targets.
          return liveAfterFirstGet.map((target) => target.cleanupId);
        }
        if (
          hasNewerInFlightReinstallOrActivation(
            tenantId,
            matchedTarget.computerId,
            matchedTarget.modelId,
            matchedTarget.createdAtSeq,
            queryClient,
          ) ||
          hasNewerUnconfirmedDownload(
            tenantId,
            matchedTarget.computerId,
            matchedTarget.modelId,
            matchedTarget.createdAtSeq,
            queryClient,
          )
        ) {
          throw new Error("LOCAL_MODEL_CLEANUP_DEFERRED_IN_FLIGHT");
        }

        const verifyFreshRetryInventory = async (): Promise<boolean> => {
          const inventoryStartedAtSeq = ++globalLocalModelLifecycleSeq;
          const freshView = await teamHubData(
            client.api.GET(localSpeechPath, {
              params: {
                path: {
                  computerId: matchedTarget.computerId,
                  tenantId,
                },
              },
            }),
          );
          const verdict = classifyRetryInventoryModel(
            freshView,
            matchedTarget.computerId,
            matchedTarget.modelId,
          );
          if (verdict === "uncertain") {
            throw new Error("LOCAL_MODEL_CLEANUP_UNCERTAIN_INVENTORY");
          }
          if (verdict === "installed") {
            clearAcceptedLocalModelAction(
              tenantId,
              matchedTarget.computerId,
              matchedTarget.modelId,
              {
                maxStartedAtSeq: inventoryStartedAtSeq,
                originatingQueryClient: queryClient,
              },
            );
            supersedeLocalModelCleanupsStartedBefore(
              tenantId,
              matchedTarget.computerId,
              matchedTarget.modelId,
              inventoryStartedAtSeq,
              queryClient,
            );
            return false;
          }
          return true;
        };

        if (isRetry) {
          const stillAbsentFirst = await verifyFreshRetryInventory();
          if (!stillAbsentFirst) {
            return [matchedTarget.cleanupId];
          }
          // Re-verify fresh voice settings AFTER the first inventory GET so a
          // concurrent switch to another model Y never clears Y or discards Y's
          // independent pending cleanup entry.
          const recheckedSettings = await ensureFreshSettings(
            client,
            fallbackSettings,
          );
          const stillTargetsMatchedModel =
            (!recheckedSettings.local_computer_id ||
              recheckedSettings.local_computer_id ===
                matchedTarget.computerId) &&
            recheckedSettings.local_model_id === matchedTarget.modelId;
          if (!stillTargetsMatchedModel) {
            return [matchedTarget.cleanupId];
          }
          // Re-verify authoritative absence AFTER the settings recheck so a
          // cross-tab select Y -> reinstall X -> reselect X while the first
          // inventory GET was held cannot be cleared.
          const stillAbsentSecond = await verifyFreshRetryInventory();
          if (!stillAbsentSecond) {
            return [matchedTarget.cleanupId];
          }
        } else {
          const freshView = await teamHubData(
            client.api.GET(localSpeechPath, {
              params: {
                path: {
                  computerId: matchedTarget.computerId,
                  tenantId,
                },
              },
            }),
          ).catch(() => undefined);
          const initialVerdict = classifyInitialCleanupInventory(
            freshView,
            matchedTarget,
          );
          if (initialVerdict === "defer") {
            throw new Error("LOCAL_MODEL_CLEANUP_DEFERRED_IN_FLIGHT");
          }
          if (initialVerdict === "installed") {
            return [matchedTarget.cleanupId];
          }
        }

        if (!isCleanupTargetLive(existingEntry, matchedTarget, isRetry)) {
          return [];
        }
        if (
          hasNewerInFlightReinstallOrActivation(
            tenantId,
            matchedTarget.computerId,
            matchedTarget.modelId,
            matchedTarget.createdAtSeq,
            queryClient,
          ) ||
          hasNewerUnconfirmedDownload(
            tenantId,
            matchedTarget.computerId,
            matchedTarget.modelId,
            matchedTarget.createdAtSeq,
            queryClient,
          )
        ) {
          throw new Error("LOCAL_MODEL_CLEANUP_DEFERRED_IN_FLIGHT");
        }
        // The Human's Cloud or Local choice stays; only the removed model
        // stops being the saved one.
        const updated = await putVoiceSettings(client, tenantId, {
          local_model_id: "",
        });
        await publishSettings(updated);
        await refreshVoiceMediaPolicy(client, tenantId);
        // Clearing local_model_id to "" resolves every live target checked in
        // this FIFO turn (none of them are selected anymore).
        return liveAfterFirstGet.map((target) => target.cleanupId);
      },
    );
    const resolvedIds = new Set(resolvedCleanupIds);
    for (const id of resolvedIds) {
      existingEntry.activeInitialCleanups.delete(id);
    }
    const before = existingEntry.pending.length;
    existingEntry.pending = existingEntry.pending.filter(
      (item) => !resolvedIds.has(item.cleanupId),
    );
    if (existingEntry.pending.length !== before) {
      commitLocalModelSnapshot(existingEntry);
    }
  } catch {
    let changed = false;
    for (const target of liveTargets) {
      if (!isCleanupTargetLive(existingEntry, target, isRetry)) {
        continue;
      }
      if (!isRetry) {
        existingEntry.activeInitialCleanups.delete(target.cleanupId);
      }
      const alreadyPending = existingEntry.pending.some(
        (item) => item.cleanupId === target.cleanupId,
      );
      if (!alreadyPending) {
        existingEntry.pending = [
          ...existingEntry.pending.filter(
            (item) =>
              !(
                item.computerId === target.computerId &&
                item.modelId === target.modelId
              ),
          ),
          target,
        ];
        changed = true;
      }
    }
    if (changed) {
      commitLocalModelSnapshot(existingEntry);
    }
  } finally {
    existingEntry.inFlightCleanups = Math.max(
      0,
      existingEntry.inFlightCleanups - 1,
    );
    if (isRetry) {
      existingEntry.retrying = false;
      commitLocalModelSnapshot(existingEntry);
    }
    maybeEvictLocalModelEntry(queryClient, tenantId);
  }
}

export function getVoiceSettingsCoordinatorCountForTests(): number {
  return voiceSettingsCoordinatorByTenant.size;
}

export function getLocalModelStoreStatsForTests(queryClient?: QueryClient): {
  readonly activeInFlightOps: number;
  readonly clientTenantEntries: number;
  readonly weakClientRefs: number;
} {
  pruneDeadWeakQueryClients();
  let activeInFlightOps = activeStatelessActivationsByTenantTarget.size;
  for (const client of liveKnownQueryClients(queryClient)) {
    const tenantMap = localModelStoreByQueryClient.get(client);
    if (!tenantMap) continue;
    for (const entry of tenantMap.values()) {
      activeInFlightOps +=
        entry.inFlightActions.size + entry.activeDirectActivations.size;
    }
  }
  return {
    activeInFlightOps,
    clientTenantEntries: queryClient
      ? (localModelStoreByQueryClient.get(queryClient)?.size ?? 0)
      : 0,
    weakClientRefs: knownCleanupClientRefs.size,
  };
}

export function resetVoiceSettingsQueueForTests(): void {
  for (const timer of activeExpiryTimers) {
    clearTimeout(timer);
  }
  activeExpiryTimers.clear();
  voiceSettingsCoordinatorByTenant.clear();
  knownCleanupClientRefs.clear();
  activeStatelessActivationsByTenantTarget.clear();
  globalVoiceSettingsWriteEpoch = 0;
  globalLocalModelLifecycleSeq = 0;
  nextLocalModelCleanupId = 0;
  nextLocalModelActionLockId = 0;
}

export function voiceSettingsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async ({ client: queryClient, signal }) => {
      const state = getOrCreateVoiceSettingsCoordinator(tenantId);
      const startedWhileWriting = state.inFlightWriters > 0;
      const startWriteEpoch = state.writeEpoch;
      state.activeReaders += 1;
      try {
        const fetched = await fetchVoiceSettingsRaw(client, tenantId, signal);
        const isStale =
          startedWhileWriting ||
          state.inFlightWriters > 0 ||
          state.writeEpoch !== startWriteEpoch;
        if (isStale) {
          const cached = queryClient.getQueryData<TeamHubVoiceSettings>(
            voiceSettingsQueryKey(tenantId),
          );
          if (cached !== undefined) {
            return cached;
          }
        }
        return fetched;
      } finally {
        state.activeReaders = Math.max(0, state.activeReaders - 1);
        maybeEvictVoiceSettingsCoordinator(tenantId);
      }
    },
    queryKey: voiceSettingsQueryKey(tenantId),
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 30_000,
  });
}

export async function putVoiceSettings(
  client: TeamHubClient,
  tenantId: string,
  body: TeamHubUpdateVoiceSettingsRequest,
) {
  const updated = await teamHubData(
    client.api.PUT(voiceSettingsPath, {
      body,
      params: { path: { tenantId } },
    }),
  );
  if (
    body.speech_provider !== undefined ||
    body.local_computer_id !== undefined ||
    body.local_model_id !== undefined ||
    body.language !== undefined ||
    body.use_gpu !== undefined
  ) {
    publishSpeechConfigChanged(tenantId);
  }
  return updated;
}

export async function updateVoiceSettings(
  client: TeamHubClient,
  tenantId: string,
  body: TeamHubUpdateVoiceSettingsRequest,
  queryClient?: QueryClient,
) {
  return enqueueVoiceSettingsMutation(
    queryClient,
    tenantId,
    async ({ publishSettings }) => {
      const updated = await putVoiceSettings(client, tenantId, body);
      await publishSettings(updated);
      return updated;
    },
  );
}

export function localSpeechQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(localSpeechPath, {
          params: { path: { computerId, tenantId } },
          signal,
        }),
      ),
    queryKey: localSpeechQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function refreshLocalComputerSpeech(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.POST(localSpeechPath, {
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function actOnLocalComputerSpeech(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: TeamHubLocalSpeechActionRequest,
) {
  return teamHubData(
    client.api.POST(localSpeechActionPath, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

/**
 * Forwards persisted voice settings to an online Computer's local speech
 * runtime. Transport errors are ignored because the Computer reconciles from
 * TeamHub settings on reconnect.
 */
export async function configureLocalComputerSpeech(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  settings: TeamHubVoiceSettings,
  modelId?: string,
) {
  const resolvedModelId = modelId ?? settings.local_model_id;
  await actOnLocalComputerSpeech(client, tenantId, computerId, {
    action: "configure",
    keep_loaded_seconds: DEFAULT_VOICE_SETTINGS.keep_loaded_seconds,
    language: settings.language,
    ...(resolvedModelId ? { model_id: resolvedModelId } : {}),
    use_gpu: settings.use_gpu,
  }).catch(() => undefined);
}

/**
 * Persists a local speech model as active, forwards the runtime configure
 * action to the target Computer, triggers a non-blocking background prewarm
 * (`load`) so the sidecar and weights initialize before the first recording,
 * updates the shared React Query settings cache, and refreshes the workspace
 * VoiceMediaPolicy.
 */
export async function activateLocalSpeechModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  queryClient?: QueryClient,
) {
  // Capture lifecycle ordering when activation BEGINS so a delayed older
  // activation response can never supersede a newer removal cleanup (P2-7)
  // or clear a newer unconfirmed Download guard (P2-2). Store activation
  // ownership weakly on queryClient when present so client disposal never
  // leaves orphaned global locks (P2-7).
  globalLocalModelLifecycleSeq += 1;
  const startedAtSeq = globalLocalModelLifecycleSeq;
  const opId = ++nextLocalModelActionLockId;
  const targetKey = localModelTargetKey(computerId, modelId);
  const releaseInFlight = (() => {
    if (queryClient) {
      const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
      let ops = entry.activeDirectActivations.get(targetKey);
      if (!ops) {
        ops = new Map<number, number>();
        entry.activeDirectActivations.set(targetKey, ops);
      }
      ops.set(opId, startedAtSeq);
      return () => {
        const currentEntry = localModelStoreByQueryClient
          .get(queryClient)
          ?.get(tenantId);
        const currentOps = currentEntry?.activeDirectActivations.get(targetKey);
        if (currentOps) {
          currentOps.delete(opId);
          if (currentOps.size === 0) {
            currentEntry?.activeDirectActivations.delete(targetKey);
          }
        }
        maybeEvictLocalModelEntry(queryClient, tenantId);
      };
    }
    const globalKey = globalTenantTargetKey(tenantId, computerId, modelId);
    let ops = activeStatelessActivationsByTenantTarget.get(globalKey);
    if (!ops) {
      ops = new Map<number, DirectActivationRecord>();
      activeStatelessActivationsByTenantTarget.set(globalKey, ops);
    }
    ops.set(opId, { opId, startedAtSeq });
    return () => {
      const current = activeStatelessActivationsByTenantTarget.get(globalKey);
      if (!current) return;
      current.delete(opId);
      if (current.size === 0) {
        activeStatelessActivationsByTenantTarget.delete(globalKey);
      }
    };
  })();
  try {
    return await enqueueVoiceSettingsMutation(
      queryClient,
      tenantId,
      async ({ publishSettings }) => {
        const settings = await putVoiceSettings(client, tenantId, {
          local_computer_id: computerId,
          local_model_id: modelId,
          speech_provider: "local",
        });
        await publishSettings(settings);
        clearAcceptedLocalModelAction(tenantId, computerId, modelId, {
          maxStartedAtSeq: startedAtSeq,
          originatingQueryClient: queryClient,
        });
        supersedeLocalModelCleanupsStartedBefore(
          tenantId,
          computerId,
          modelId,
          startedAtSeq,
          queryClient,
        );
        if (
          !isRemoteAudio(queryClient, localSpeechQueryKey(tenantId, computerId))
        ) {
          await configureLocalComputerSpeech(
            client,
            tenantId,
            computerId,
            settings,
            modelId,
          );
          // Best-effort non-blocking prewarm so first-time runtime setup and weight
          // loading happen before the user presses record.
          void actOnLocalComputerSpeech(client, tenantId, computerId, {
            action: "load",
            model_id: modelId,
            use_gpu: settings.use_gpu,
          }).catch(() => undefined);
        }
        const policy = await refreshVoiceMediaPolicy(client, tenantId);
        return { policy, settings };
      },
    );
  } finally {
    releaseInFlight();
  }
}

/**
 * Reads the latest VoiceMediaPolicy and broadcasts it to every in-tab
 * subscriber so Voice Mode, Pocket Notes, and Meeting Recording reflect
 * local/cloud speech changes immediately.
 */
export async function refreshVoiceMediaPolicy(
  client: TeamHubClient,
  tenantId: string,
  signal?: AbortSignal,
) {
  const policy = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/voice-media-policy", {
      params: { path: { tenantId } },
      signal,
    }),
  ).catch(() => undefined);
  if (policy) publishVoiceMediaPolicy(tenantId, policy);
  return policy;
}
