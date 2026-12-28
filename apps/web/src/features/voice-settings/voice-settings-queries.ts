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
  readonly computerId: string;
  readonly lockId: number;
  readonly modelId: string;
  readonly startedAtSeq: number;
  readonly tenantId: string;
}

export interface PendingRemovedModelCleanup {
  readonly cleanupId: number;
  readonly computerId: string;
  readonly createdAtSeq: number;
  readonly modelId: string;
  readonly tenantId: string;
}

export interface LocalModelCleanupSnapshot {
  readonly inFlightByTarget: ReadonlyMap<string, LocalModelInFlightActionKind>;
  readonly pending: readonly PendingRemovedModelCleanup[];
  readonly retrying: boolean;
}

interface UnconfirmedDownloadRecord {
  readonly acceptedAtMs: number;
  readonly startedAtSeq: number;
}

interface TenantLocalModelStoreEntry {
  readonly activeInitialCleanups: Map<number, PendingRemovedModelCleanup>;
  readonly inFlightActions: Map<string, LocalModelInFlightActionLock>;
  inFlightCleanups: number;
  readonly listeners: Set<() => void>;
  pending: PendingRemovedModelCleanup[];
  retrying: boolean;
  snapshot: LocalModelCleanupSnapshot;
  readonly unconfirmedDownloads: Map<string, UnconfirmedDownloadRecord>;
}

const UNCONFIRMED_DOWNLOAD_TTL_MS = 60_000;

const EMPTY_IN_FLIGHT_MAP: ReadonlyMap<string, LocalModelInFlightActionKind> =
  new Map();

const EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT: LocalModelCleanupSnapshot = {
  inFlightByTarget: EMPTY_IN_FLIGHT_MAP,
  pending: [],
  retrying: false,
};

const localModelStoreByQueryClient = new WeakMap<
  QueryClient,
  Map<string, TenantLocalModelStoreEntry>
>();

const weakRefByQueryClient = new WeakMap<QueryClient, WeakRef<QueryClient>>();
const knownCleanupClientRefs = new Set<WeakRef<QueryClient>>();
const cleanupClientFinalizer =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<WeakRef<QueryClient>>((ref) => {
        knownCleanupClientRefs.delete(ref);
      })
    : undefined;

interface InFlightReinstallOrActivationRecord {
  readonly opId: number;
  readonly startedAtSeq: number;
}

/**
 * Tracks ONLY actively executing download/activation operations (deleted in
 * finally so idle count is strictly 0) for cross-client Fail-Closed gating.
 */
const activeReinstallOrActivationByTenantTarget = new Map<
  string,
  Map<number, InFlightReinstallOrActivationRecord>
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
}

function pruneDeadWeakQueryClients(): void {
  for (const ref of knownCleanupClientRefs) {
    if (ref.deref() === undefined) {
      knownCleanupClientRefs.delete(ref);
    }
  }
}

function trackInFlightReinstallOrActivation(
  tenantId: string,
  computerId: string,
  modelId: string,
  startedAtSeq: number,
): () => void {
  const key = globalTenantTargetKey(tenantId, computerId, modelId);
  const opId = ++nextLocalModelActionLockId;
  let ops = activeReinstallOrActivationByTenantTarget.get(key);
  if (!ops) {
    ops = new Map<number, InFlightReinstallOrActivationRecord>();
    activeReinstallOrActivationByTenantTarget.set(key, ops);
  }
  ops.set(opId, { opId, startedAtSeq });
  return () => {
    const current = activeReinstallOrActivationByTenantTarget.get(key);
    if (!current) return;
    current.delete(opId);
    if (current.size === 0) {
      activeReinstallOrActivationByTenantTarget.delete(key);
    }
  };
}

function hasNewerInFlightReinstallOrActivation(
  tenantId: string,
  computerId: string,
  modelId: string,
  cleanupCreatedAtSeq: number,
): boolean {
  const ops = activeReinstallOrActivationByTenantTarget.get(
    globalTenantTargetKey(tenantId, computerId, modelId),
  );
  if (!ops) return false;
  for (const record of ops.values()) {
    if (record.startedAtSeq > cleanupCreatedAtSeq) {
      return true;
    }
  }
  return false;
}

function getOrCreateLocalModelEntry(
  queryClient: QueryClient,
  tenantId: string,
): TenantLocalModelStoreEntry {
  registerWeakQueryClient(queryClient);
  let tenantMap = localModelStoreByQueryClient.get(queryClient);
  if (!tenantMap) {
    tenantMap = new Map<string, TenantLocalModelStoreEntry>();
    localModelStoreByQueryClient.set(queryClient, tenantMap);
  }
  let entry = tenantMap.get(tenantId);
  if (!entry) {
    entry = {
      activeInitialCleanups: new Map<number, PendingRemovedModelCleanup>(),
      inFlightActions: new Map<string, LocalModelInFlightActionLock>(),
      inFlightCleanups: 0,
      listeners: new Set<() => void>(),
      pending: [],
      retrying: false,
      snapshot: EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT,
      unconfirmedDownloads: new Map<string, UnconfirmedDownloadRecord>(),
    };
    tenantMap.set(tenantId, entry);
  }
  return entry;
}

function pruneExpiredUnconfirmedDownloads(
  entry: TenantLocalModelStoreEntry,
): void {
  const now = Date.now();
  for (const [key, record] of entry.unconfirmedDownloads) {
    if (now - record.acceptedAtMs > UNCONFIRMED_DOWNLOAD_TTL_MS) {
      entry.unconfirmedDownloads.delete(key);
    }
  }
}

export function recordUnconfirmedLocalModelDownload(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  startedAtSeq?: number,
): void {
  const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
  pruneExpiredUnconfirmedDownloads(entry);
  const seq = startedAtSeq ?? ++globalLocalModelLifecycleSeq;
  entry.unconfirmedDownloads.set(localModelTargetKey(computerId, modelId), {
    acceptedAtMs: Date.now(),
    startedAtSeq: seq,
  });
}

export function clearUnconfirmedLocalModelDownload(
  tenantId: string,
  computerId: string,
  modelId: string,
  originatingQueryClient?: QueryClient,
): void {
  pruneDeadWeakQueryClients();
  const key = localModelTargetKey(computerId, modelId);
  const clientsToVisit = new Set<QueryClient>();
  for (const ref of knownCleanupClientRefs) {
    const client = ref.deref();
    if (client) {
      clientsToVisit.add(client);
    }
  }
  if (originatingQueryClient) {
    clientsToVisit.add(originatingQueryClient);
  }
  for (const client of clientsToVisit) {
    const entry = localModelStoreByQueryClient.get(client)?.get(tenantId);
    if (!entry) continue;
    if (entry.unconfirmedDownloads.delete(key)) {
      maybeEvictLocalModelEntry(client, tenantId);
    }
  }
}

function hasNewerUnconfirmedDownload(
  tenantId: string,
  computerId: string,
  modelId: string,
  cleanupCreatedAtSeq: number,
  originatingQueryClient?: QueryClient,
): boolean {
  pruneDeadWeakQueryClients();
  const key = localModelTargetKey(computerId, modelId);
  const clientsToVisit = new Set<QueryClient>();
  for (const ref of knownCleanupClientRefs) {
    const client = ref.deref();
    if (client) {
      clientsToVisit.add(client);
    }
  }
  if (originatingQueryClient) {
    clientsToVisit.add(originatingQueryClient);
  }
  const now = Date.now();
  for (const client of clientsToVisit) {
    const entry = localModelStoreByQueryClient.get(client)?.get(tenantId);
    if (!entry) continue;
    const record = entry.unconfirmedDownloads.get(key);
    if (!record) continue;
    if (now - record.acceptedAtMs > UNCONFIRMED_DOWNLOAD_TTL_MS) {
      entry.unconfirmedDownloads.delete(key);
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
  entry.snapshot =
    entry.pending.length === 0 && !entry.retrying && inFlightByTarget.size === 0
      ? EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT
      : {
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
  pruneExpiredUnconfirmedDownloads(entry);
  if (
    entry.pending.length === 0 &&
    entry.activeInitialCleanups.size === 0 &&
    !entry.retrying &&
    entry.inFlightCleanups === 0 &&
    entry.inFlightActions.size === 0 &&
    entry.unconfirmedDownloads.size === 0 &&
    entry.listeners.size === 0
  ) {
    tenantMap?.delete(tenantId);
    if (tenantMap && tenantMap.size === 0) {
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

const releaseGlobalOpByLockId = new Map<number, () => void>();

export function acquireLocalModelInFlightAction(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  action: LocalModelInFlightActionKind,
): LocalModelInFlightActionLock | null {
  const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
  const actionKey = localModelActionKey(computerId, modelId, action);
  if (entry.inFlightActions.has(actionKey)) {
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
  entry.inFlightActions.set(actionKey, lock);
  if (action === "download" || action === "use") {
    const releaseGlobal = trackInFlightReinstallOrActivation(
      tenantId,
      computerId,
      modelId,
      startedAtSeq,
    );
    releaseGlobalOpByLockId.set(lockId, releaseGlobal);
  }
  commitLocalModelSnapshot(entry);
  return lock;
}

export function releaseLocalModelInFlightAction(
  queryClient: QueryClient,
  lock: LocalModelInFlightActionLock,
): void {
  const releaseGlobal = releaseGlobalOpByLockId.get(lock.lockId);
  if (releaseGlobal) {
    releaseGlobalOpByLockId.delete(lock.lockId);
    releaseGlobal();
  }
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
): PendingRemovedModelCleanup {
  const entry = getOrCreateLocalModelEntry(queryClient, tenantId);
  globalLocalModelLifecycleSeq += 1;
  const createdAtSeq = globalLocalModelLifecycleSeq;
  const cleanupId = ++nextLocalModelCleanupId;
  const target: PendingRemovedModelCleanup = {
    cleanupId,
    computerId,
    createdAtSeq,
    modelId,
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
 * Supersedes live cleanup targets strictly older than `operationStartedAtSeq`
 * across all weakly known QueryClients, evicting every affected idle entry.
 */
function supersedeLocalModelCleanupsStartedBefore(
  tenantId: string,
  computerId: string,
  modelId: string,
  operationStartedAtSeq: number,
  originatingQueryClient?: QueryClient,
): void {
  pruneDeadWeakQueryClients();
  const clientsToVisit = new Set<QueryClient>();
  for (const ref of knownCleanupClientRefs) {
    const client = ref.deref();
    if (client) {
      clientsToVisit.add(client);
    }
  }
  if (originatingQueryClient) {
    clientsToVisit.add(originatingQueryClient);
  }
  for (const client of clientsToVisit) {
    const entry = localModelStoreByQueryClient.get(client)?.get(tenantId);
    if (!entry) continue;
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
  modelId: string,
): RetryInventoryVerdict {
  if (!view?.available || !Array.isArray(view.models)) {
    return "uncertain";
  }
  const model = voiceInventoryItems(view.models).find(
    (item) => item.id === modelId,
  );
  if (!model) {
    return "uncertain";
  }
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
    await enqueueVoiceSettingsMutation(
      queryClient,
      tenantId,
      async ({ ensureFreshSettings, publishSettings }) => {
        const liveBeforeGet = liveTargets.filter((target) =>
          isCleanupTargetLive(existingEntry, target, isRetry),
        );
        if (liveBeforeGet.length === 0) {
          return;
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
          return;
        }
        if (
          hasNewerInFlightReinstallOrActivation(
            tenantId,
            matchedTarget.computerId,
            matchedTarget.modelId,
            matchedTarget.createdAtSeq,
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
        if (isRetry) {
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
            matchedTarget.modelId,
          );
          if (verdict === "uncertain") {
            throw new Error("LOCAL_MODEL_CLEANUP_UNCERTAIN_INVENTORY");
          }
          if (verdict === "installed") {
            clearUnconfirmedLocalModelDownload(
              tenantId,
              matchedTarget.computerId,
              matchedTarget.modelId,
              queryClient,
            );
            supersedeLocalModelCleanupsStartedBefore(
              tenantId,
              matchedTarget.computerId,
              matchedTarget.modelId,
              inventoryStartedAtSeq,
              queryClient,
            );
            return;
          }
          // Re-verify fresh voice settings AFTER the inventory GET returns so
          // a concurrent switch to another model Y is never overwritten.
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
            return;
          }
        }
        if (!isCleanupTargetLive(existingEntry, matchedTarget, isRetry)) {
          return;
        }
        if (
          hasNewerInFlightReinstallOrActivation(
            tenantId,
            matchedTarget.computerId,
            matchedTarget.modelId,
            matchedTarget.createdAtSeq,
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
      },
    );
    const resolvedIds = new Set(liveTargets.map((target) => target.cleanupId));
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
  return {
    activeInFlightOps: activeReinstallOrActivationByTenantTarget.size,
    clientTenantEntries: queryClient
      ? (localModelStoreByQueryClient.get(queryClient)?.size ?? 0)
      : 0,
    weakClientRefs: knownCleanupClientRefs.size,
  };
}

export function resetVoiceSettingsQueueForTests(): void {
  voiceSettingsCoordinatorByTenant.clear();
  knownCleanupClientRefs.clear();
  activeReinstallOrActivationByTenantTarget.clear();
  releaseGlobalOpByLockId.clear();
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
  // activation response can never supersede a newer removal cleanup (P2-7),
  // and track the in-flight activation so concurrent retries fail closed.
  globalLocalModelLifecycleSeq += 1;
  const startedAtSeq = globalLocalModelLifecycleSeq;
  const releaseInFlight = trackInFlightReinstallOrActivation(
    tenantId,
    computerId,
    modelId,
    startedAtSeq,
  );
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
        clearUnconfirmedLocalModelDownload(
          tenantId,
          computerId,
          modelId,
          queryClient,
        );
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
