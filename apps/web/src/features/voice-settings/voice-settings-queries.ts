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

let globalVoiceSettingsRevision = 1;
let globalVoiceSettingsWriteEpoch = 0;
let evictedHighWaterRevision = 1;
let globalLocalModelLifecycleGen = 0;

interface TenantVoiceSettingsCoordinator {
  activeReaders: number;
  authoritativeRevision: number;
  inFlightWriters: number;
  needsReconcile: boolean;
  tail: Promise<void> | null;
  writeEpoch: number;
}

const voiceSettingsCoordinatorByTenant = new Map<
  string,
  TenantVoiceSettingsCoordinator
>();

interface InstalledVoiceSettingsRevision {
  readonly data: TeamHubVoiceSettings;
  readonly dataUpdatedAt: number;
  readonly revision: number;
}

interface TrackedVoiceSettingsQuery {
  readonly state: {
    readonly data?: unknown;
    readonly dataUpdatedAt: number;
    readonly fetchStatus?: string;
    readonly isInvalidated?: boolean;
  };
}

/**
 * Binds each authoritative revision directly to the TanStack Query object
 * instance and its verified installed data identity/timestamp. Removing or
 * replacing a query produces a new Query instance (letting the old WeakMap
 * entry be GC'd even on a long-lived QueryClient), while invalidation,
 * external setQueryData, resetQueries, custom structuralSharing, or
 * reentrant QueryCache subscribers fail verification so subsequent writes
 * always reconcile from the server.
 */
const revisionByVoiceSettingsQuery = new WeakMap<
  object,
  InstalledVoiceSettingsRevision
>();

function cloneVoiceSettingsSnapshot(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneVoiceSettingsSnapshot(item));
  }
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      out[key] = cloneVoiceSettingsSnapshot(entry);
    }
  }
  return out;
}

function areVoiceSettingsEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false;
    }
    if (left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!areVoiceSettingsEqual(left[index], right[index])) {
        return false;
      }
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter(
    (key) => leftRecord[key] !== undefined,
  );
  const rightKeys = Object.keys(rightRecord).filter(
    (key) => rightRecord[key] !== undefined,
  );
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) {
      return false;
    }
    if (!areVoiceSettingsEqual(leftRecord[key], rightRecord[key])) {
      return false;
    }
  }
  return true;
}

function findVoiceSettingsQuery(
  queryClient: QueryClient,
  tenantId: string,
): TrackedVoiceSettingsQuery | undefined {
  if (typeof queryClient.getQueryCache !== "function") {
    return undefined;
  }
  return queryClient.getQueryCache().find({
    exact: true,
    queryKey: voiceSettingsQueryKey(tenantId),
  });
}

function getOrCreateVoiceSettingsCoordinator(
  tenantId: string,
): TenantVoiceSettingsCoordinator {
  let state = voiceSettingsCoordinatorByTenant.get(tenantId);
  if (!state) {
    state = {
      activeReaders: 0,
      authoritativeRevision: evictedHighWaterRevision,
      inFlightWriters: 0,
      needsReconcile: false,
      tail: null,
      writeEpoch: globalVoiceSettingsWriteEpoch,
    };
    voiceSettingsCoordinatorByTenant.set(tenantId, state);
  }
  return state;
}

function bumpAuthoritativeRevision(
  state: TenantVoiceSettingsCoordinator,
): number {
  globalVoiceSettingsRevision += 1;
  state.authoritativeRevision = globalVoiceSettingsRevision;
  return state.authoritativeRevision;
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
    !entry.needsReconcile &&
    entry.tail === null
  ) {
    if (entry.authoritativeRevision > evictedHighWaterRevision) {
      evictedHighWaterRevision = entry.authoritativeRevision;
    }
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

export interface EnsureFreshVoiceSettingsOptions {
  readonly forceFresh?: boolean;
}

export interface VoiceSettingsMutationContext {
  ensureFreshSettings: (
    client: TeamHubClient,
    fallback: TeamHubVoiceSettings,
    options?: EnsureFreshVoiceSettingsOptions,
  ) => Promise<TeamHubVoiceSettings>;
  getLatestSettings: (fallback: TeamHubVoiceSettings) => TeamHubVoiceSettings;
  publishSettings: (updated: TeamHubVoiceSettings) => Promise<void>;
}

/**
 * Serializes all voice-settings writes per tenant in strict FIFO order,
 * cancels overlapping GET refetches, binds authoritative revisions to the
 * installed Query instance and verified data identity so invalidated,
 * unverified, lagging, restored, or reentrantly replaced caches cannot
 * overwrite acknowledged writes, and reconciles ambiguous failures before
 * subsequent replacement writes.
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
    const preCancelQuery = queryClient
      ? findVoiceSettingsQuery(queryClient, tenantId)
      : undefined;
    const hadInvalidationOrFetchBeforeCancel = Boolean(
      preCancelQuery?.state.isInvalidated ||
      preCancelQuery?.state.fetchStatus === "fetching",
    );
    if (hadInvalidationOrFetchBeforeCancel && preCancelQuery) {
      revisionByVoiceSettingsQuery.delete(preCancelQuery);
    }
    if (queryClient) {
      await queryClient.cancelQueries({ queryKey });
    }
    const installAuthoritativeIntoCache = async (
      updated: TeamHubVoiceSettings,
      revision: number,
    ): Promise<boolean> => {
      if (!queryClient) {
        return false;
      }
      await queryClient.cancelQueries({ queryKey });
      const expectedSnapshot = cloneVoiceSettingsSnapshot(updated);
      const epochBeforeSet = globalVoiceSettingsWriteEpoch;
      queryClient.setQueryData(queryKey, updated);
      const installedQuery = findVoiceSettingsQuery(queryClient, tenantId);
      const installedData =
        queryClient.getQueryData<TeamHubVoiceSettings>(queryKey);
      const verified =
        globalVoiceSettingsWriteEpoch === epochBeforeSet &&
        installedQuery !== undefined &&
        !installedQuery.state.isInvalidated &&
        installedQuery.state.fetchStatus !== "fetching" &&
        installedData !== undefined &&
        installedQuery.state.data === installedData &&
        areVoiceSettingsEqual(installedData, expectedSnapshot);
      if (verified) {
        revisionByVoiceSettingsQuery.set(installedQuery, {
          data: installedData,
          dataUpdatedAt: installedQuery.state.dataUpdatedAt,
          revision,
        });
        return true;
      }
      if (installedQuery) {
        revisionByVoiceSettingsQuery.delete(installedQuery);
      }
      state.needsReconcile = true;
      return false;
    };
    const context: VoiceSettingsMutationContext = {
      ensureFreshSettings: async (client, _fallback, options) => {
        const cached =
          queryClient?.getQueryData<TeamHubVoiceSettings>(queryKey);
        const requiredRevision = Math.max(
          1,
          state.authoritativeRevision,
          evictedHighWaterRevision,
        );
        const currentQuery = queryClient
          ? findVoiceSettingsQuery(queryClient, tenantId)
          : undefined;
        const installedEntry = currentQuery
          ? revisionByVoiceSettingsQuery.get(currentQuery)
          : undefined;
        const cacheMatchesAuthoritative =
          !options?.forceFresh &&
          !hadInvalidationOrFetchBeforeCancel &&
          currentQuery !== undefined &&
          !currentQuery.state.isInvalidated &&
          currentQuery.state.fetchStatus !== "fetching" &&
          installedEntry !== undefined &&
          installedEntry.revision >= requiredRevision &&
          installedEntry.data === cached &&
          installedEntry.dataUpdatedAt === currentQuery.state.dataUpdatedAt;
        const requiresReconcile =
          Boolean(options?.forceFresh) ||
          state.needsReconcile ||
          !queryClient ||
          cached === undefined ||
          !cacheMatchesAuthoritative;
        if (!requiresReconcile) {
          return cached;
        }
        const fresh = await fetchVoiceSettingsRaw(client, tenantId);
        const installed = await installAuthoritativeIntoCache(
          fresh,
          requiredRevision,
        );
        if (installed) {
          state.needsReconcile = false;
        }
        return fresh;
      },
      getLatestSettings: (fallback) =>
        queryClient?.getQueryData<TeamHubVoiceSettings>(queryKey) ?? fallback,
      publishSettings: async (updated) => {
        const revision = bumpAuthoritativeRevision(state);
        bumpWriteEpoch(state);
        const installed = await installAuthoritativeIntoCache(
          updated,
          revision,
        );
        if (installed) {
          state.needsReconcile = false;
        }
      },
    };
    let failed = false;
    try {
      return await task(context);
    } catch (error) {
      failed = true;
      state.needsReconcile = true;
      bumpAuthoritativeRevision(state);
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

export interface PendingRemovedModelCleanup {
  readonly computerId: string;
  readonly generation: number;
  readonly modelId: string;
  readonly observedAbsent?: boolean;
  readonly removedObservedAt?: string;
  readonly tenantId: string;
}

export interface LocalModelCleanupSnapshot {
  readonly pending: readonly PendingRemovedModelCleanup[];
  readonly retrying: boolean;
}

interface TenantLocalModelCleanupEntry {
  inFlightCleanups: number;
  readonly latestGenByTarget: Map<string, number>;
  readonly listeners: Set<() => void>;
  pending: PendingRemovedModelCleanup[];
  retrying: boolean;
  snapshot: LocalModelCleanupSnapshot;
  readonly tenantId: string;
}

const EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT: LocalModelCleanupSnapshot = {
  pending: [],
  retrying: false,
};

const cleanupStoreByQueryClient = new WeakMap<
  QueryClient,
  Map<string, TenantLocalModelCleanupEntry>
>();

const activeCleanupEntriesByTenant = new Map<
  string,
  Set<TenantLocalModelCleanupEntry>
>();

function localModelTargetKey(computerId: string, modelId: string): string {
  return `${computerId}\u0000${modelId}`;
}

function getOrCreateCleanupEntry(
  queryClient: QueryClient,
  tenantId: string,
): TenantLocalModelCleanupEntry {
  let tenantMap = cleanupStoreByQueryClient.get(queryClient);
  if (!tenantMap) {
    tenantMap = new Map<string, TenantLocalModelCleanupEntry>();
    cleanupStoreByQueryClient.set(queryClient, tenantMap);
  }
  let entry = tenantMap.get(tenantId);
  if (!entry) {
    entry = {
      inFlightCleanups: 0,
      latestGenByTarget: new Map<string, number>(),
      listeners: new Set<() => void>(),
      pending: [],
      retrying: false,
      snapshot: EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT,
      tenantId,
    };
    tenantMap.set(tenantId, entry);
  }
  return entry;
}

function syncActiveCleanupTracking(entry: TenantLocalModelCleanupEntry): void {
  const isActive = entry.pending.length > 0 || entry.inFlightCleanups > 0;
  let activeSet = activeCleanupEntriesByTenant.get(entry.tenantId);
  if (isActive) {
    if (!activeSet) {
      activeSet = new Set<TenantLocalModelCleanupEntry>();
      activeCleanupEntriesByTenant.set(entry.tenantId, activeSet);
    }
    activeSet.add(entry);
    return;
  }
  if (activeSet) {
    activeSet.delete(entry);
    if (activeSet.size === 0) {
      activeCleanupEntriesByTenant.delete(entry.tenantId);
    }
  }
}

function commitCleanupSnapshot(entry: TenantLocalModelCleanupEntry): void {
  entry.snapshot =
    entry.pending.length === 0 && !entry.retrying
      ? EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT
      : {
          pending: [...entry.pending],
          retrying: entry.retrying,
        };
  syncActiveCleanupTracking(entry);
  for (const listener of entry.listeners) {
    listener();
  }
}

function maybeEvictCleanupEntry(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const tenantMap = cleanupStoreByQueryClient.get(queryClient);
  const entry = tenantMap?.get(tenantId);
  if (!entry) return;
  syncActiveCleanupTracking(entry);
  if (
    entry.pending.length === 0 &&
    !entry.retrying &&
    entry.inFlightCleanups === 0 &&
    entry.listeners.size === 0
  ) {
    tenantMap?.delete(tenantId);
  }
}

function isCleanupTargetCurrent(
  entry: TenantLocalModelCleanupEntry,
  target: PendingRemovedModelCleanup,
): boolean {
  const key = localModelTargetKey(target.computerId, target.modelId);
  const latestGen = entry.latestGenByTarget.get(key);
  return latestGen === undefined || latestGen === target.generation;
}

export function getLocalModelCleanupSnapshot(
  queryClient: QueryClient,
  tenantId: string,
): LocalModelCleanupSnapshot {
  return (
    cleanupStoreByQueryClient.get(queryClient)?.get(tenantId)?.snapshot ??
    EMPTY_LOCAL_MODEL_CLEANUP_SNAPSHOT
  );
}

export function subscribeLocalModelCleanup(
  queryClient: QueryClient,
  tenantId: string,
  listener: () => void,
): () => void {
  const entry = getOrCreateCleanupEntry(queryClient, tenantId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    maybeEvictCleanupEntry(queryClient, tenantId);
  };
}

export function recordLocalModelRemoval(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  modelId: string,
  removedObservedAt?: string,
): PendingRemovedModelCleanup {
  const entry = getOrCreateCleanupEntry(queryClient, tenantId);
  globalLocalModelLifecycleGen += 1;
  const generation = globalLocalModelLifecycleGen;
  const key = localModelTargetKey(computerId, modelId);
  entry.latestGenByTarget.set(key, generation);
  const previousCount = entry.pending.length;
  entry.pending = entry.pending.filter(
    (item) => !(item.computerId === computerId && item.modelId === modelId),
  );
  if (entry.pending.length !== previousCount) {
    commitCleanupSnapshot(entry);
  }
  return {
    computerId,
    generation,
    modelId,
    removedObservedAt,
    tenantId,
  };
}

export function markLocalModelCleanupObservedAbsent(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
  modelId: string,
): void {
  const entry = cleanupStoreByQueryClient.get(queryClient)?.get(tenantId);
  if (!entry || entry.pending.length === 0) return;
  let changed = false;
  entry.pending = entry.pending.map((item) => {
    if (
      item.computerId === computerId &&
      item.modelId === modelId &&
      !item.observedAbsent
    ) {
      changed = true;
      return { ...item, observedAbsent: true };
    }
    return item;
  });
  if (changed) {
    commitCleanupSnapshot(entry);
  }
}

export function supersedeLocalModelCleanup(
  tenantId: string,
  computerId: string,
  modelId: string,
  queryClient?: QueryClient,
): void {
  globalLocalModelLifecycleGen += 1;
  const nextGen = globalLocalModelLifecycleGen;
  const key = localModelTargetKey(computerId, modelId);
  const entries = new Set<TenantLocalModelCleanupEntry>();
  const activeSet = activeCleanupEntriesByTenant.get(tenantId);
  if (activeSet) {
    for (const item of activeSet) {
      entries.add(item);
    }
  }
  if (queryClient) {
    const direct = cleanupStoreByQueryClient.get(queryClient)?.get(tenantId);
    if (direct) {
      entries.add(direct);
    }
  }
  for (const entry of entries) {
    entry.latestGenByTarget.set(key, nextGen);
    const before = entry.pending.length;
    entry.pending = entry.pending.filter(
      (item) => !(item.computerId === computerId && item.modelId === modelId),
    );
    if (entry.pending.length !== before) {
      commitCleanupSnapshot(entry);
    } else {
      syncActiveCleanupTracking(entry);
    }
  }
  if (queryClient) {
    maybeEvictCleanupEntry(queryClient, tenantId);
  }
}

function isRemovedModelReinstalledInView(
  view: TeamHubLocalSpeechView | undefined,
  target: PendingRemovedModelCleanup,
): boolean {
  if (!view?.available) return false;
  const model = voiceInventoryItems(view.models).find(
    (item) => item.id === target.modelId,
  );
  if (!model) return false;
  if (model.state === "downloading") {
    return true;
  }
  if (target.observedAbsent && model.state !== "absent") {
    return true;
  }
  if (
    target.removedObservedAt !== undefined &&
    view.observed_at !== undefined &&
    view.observed_at > target.removedObservedAt &&
    (model.state === "idle" ||
      model.state === "loaded" ||
      model.state === "loading")
  ) {
    return true;
  }
  return false;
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
  const entry = getOrCreateCleanupEntry(queryClient, tenantId);
  if (isRetry) {
    if (entry.retrying) return;
  }
  const activeTargets = (
    isRetry && targets.length === 0 ? entry.pending : targets
  ).filter((target) => isCleanupTargetCurrent(entry, target));
  if (activeTargets.length === 0) {
    maybeEvictCleanupEntry(queryClient, tenantId);
    return;
  }
  if (isRetry) {
    entry.retrying = true;
    commitCleanupSnapshot(entry);
  }
  entry.inFlightCleanups += 1;
  syncActiveCleanupTracking(entry);
  try {
    await enqueueVoiceSettingsMutation(
      queryClient,
      tenantId,
      async ({ ensureFreshSettings, publishSettings }) => {
        const currentTargetsBeforeGet = activeTargets.filter((target) =>
          isCleanupTargetCurrent(entry, target),
        );
        if (currentTargetsBeforeGet.length === 0) {
          return;
        }
        const latestSettings = await ensureFreshSettings(
          client,
          fallbackSettings,
          { forceFresh: true },
        );
        const currentTargets = currentTargetsBeforeGet.filter((target) =>
          isCleanupTargetCurrent(entry, target),
        );
        const matchedTarget = currentTargets.find((target) => {
          const matchesConfiguredComputer =
            !latestSettings.local_computer_id ||
            latestSettings.local_computer_id === target.computerId;
          return (
            matchesConfiguredComputer &&
            latestSettings.local_model_id === target.modelId
          );
        });
        if (!matchedTarget) {
          return;
        }
        const latestPendingEntry = entry.pending.find(
          (item) =>
            item.computerId === matchedTarget.computerId &&
            item.modelId === matchedTarget.modelId &&
            item.generation === matchedTarget.generation,
        );
        const effectiveTarget = latestPendingEntry ?? matchedTarget;
        if (isRetry) {
          const freshView = await teamHubData(
            client.api.GET(localSpeechPath, {
              params: {
                path: {
                  computerId: effectiveTarget.computerId,
                  tenantId,
                },
              },
            }),
          ).catch(() => undefined);
          if (isRemovedModelReinstalledInView(freshView, effectiveTarget)) {
            supersedeLocalModelCleanup(
              tenantId,
              effectiveTarget.computerId,
              effectiveTarget.modelId,
              queryClient,
            );
            return;
          }
        }
        if (!isCleanupTargetCurrent(entry, effectiveTarget)) {
          return;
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
    const resolvedByKey = new Map<string, number>();
    for (const target of activeTargets) {
      resolvedByKey.set(
        localModelTargetKey(target.computerId, target.modelId),
        target.generation,
      );
    }
    const before = entry.pending.length;
    entry.pending = entry.pending.filter((item) => {
      const resolvedGen = resolvedByKey.get(
        localModelTargetKey(item.computerId, item.modelId),
      );
      return resolvedGen === undefined || item.generation > resolvedGen;
    });
    if (entry.pending.length !== before) {
      commitCleanupSnapshot(entry);
    }
  } catch {
    let changed = false;
    for (const target of activeTargets) {
      if (!isCleanupTargetCurrent(entry, target)) {
        continue;
      }
      const existingIndex = entry.pending.findIndex(
        (item) =>
          item.computerId === target.computerId &&
          item.modelId === target.modelId,
      );
      if (existingIndex === -1) {
        entry.pending = [...entry.pending, target];
        changed = true;
      } else if (entry.pending[existingIndex]!.generation < target.generation) {
        const next = [...entry.pending];
        next[existingIndex] = target;
        entry.pending = next;
        changed = true;
      }
    }
    if (changed) {
      commitCleanupSnapshot(entry);
    }
  } finally {
    entry.inFlightCleanups = Math.max(0, entry.inFlightCleanups - 1);
    if (isRetry) {
      entry.retrying = false;
      commitCleanupSnapshot(entry);
    } else {
      syncActiveCleanupTracking(entry);
    }
    maybeEvictCleanupEntry(queryClient, tenantId);
  }
}

export function getVoiceSettingsCoordinatorCountForTests(): number {
  return voiceSettingsCoordinatorByTenant.size;
}

export function resetVoiceSettingsQueueForTests(): void {
  voiceSettingsCoordinatorByTenant.clear();
  activeCleanupEntriesByTenant.clear();
  globalVoiceSettingsRevision = 1;
  globalVoiceSettingsWriteEpoch = 0;
  evictedHighWaterRevision = 1;
  globalLocalModelLifecycleGen = 0;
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
      const startAuthoritativeRevision = state.authoritativeRevision;
      state.activeReaders += 1;
      try {
        const fetched = await fetchVoiceSettingsRaw(client, tenantId, signal);
        const isStale =
          startedWhileWriting ||
          state.inFlightWriters > 0 ||
          state.writeEpoch !== startWriteEpoch ||
          state.authoritativeRevision !== startAuthoritativeRevision;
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
  return enqueueVoiceSettingsMutation(
    queryClient,
    tenantId,
    async ({ publishSettings }) => {
      supersedeLocalModelCleanup(tenantId, computerId, modelId, queryClient);
      const settings = await putVoiceSettings(client, tenantId, {
        local_computer_id: computerId,
        local_model_id: modelId,
        speech_provider: "local",
      });
      await publishSettings(settings);
      supersedeLocalModelCleanup(tenantId, computerId, modelId, queryClient);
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
