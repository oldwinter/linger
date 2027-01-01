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
  TeamHubUpdateVoiceSettingsRequest,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";

import {
  normalizeLocalSpeechModels,
  normalizeLocalSpeechView,
} from "./voice-inventory-normalize";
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
  const models = normalizeLocalSpeechModels(entries);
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

interface PendingReconcileClient {
  readonly clientRef: WeakRef<QueryClient>;
  readonly signal?: AbortSignal;
}

interface TenantVoiceSettingsCoordinator {
  activeReaders: number;
  inFlightWriters: number;
  lastPublishedEpoch: number;
  lastPublisher: WeakRef<QueryClient> | null;
  pendingReconcileClients: PendingReconcileClient[];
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
      lastPublishedEpoch: -1,
      lastPublisher: null,
      pendingReconcileClients: [],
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
    entry.tail === null &&
    entry.pendingReconcileClients.length === 0
  ) {
    voiceSettingsCoordinatorByTenant.delete(tenantId);
  }
}

const pendingPostReadUnsubByClient = new WeakMap<
  QueryClient,
  Map<string, () => void>
>();

function clearPendingPostReadReconcile(
  queryClient: QueryClient,
  tenantId: string,
): void {
  const byTenant = pendingPostReadUnsubByClient.get(queryClient);
  const existing = byTenant?.get(tenantId);
  if (!existing) return;
  byTenant?.delete(tenantId);
  if (byTenant && byTenant.size === 0) {
    pendingPostReadUnsubByClient.delete(queryClient);
  }
  existing();
}

function schedulePostReadReconcile(
  queryClient: QueryClient,
  tenantId: string,
  queryKey: ReturnType<typeof voiceSettingsQueryKey>,
  signal?: AbortSignal,
): void {
  clearPendingPostReadReconcile(queryClient, tenantId);
  const invalidateIfLive = () => {
    if (signal?.aborted) return;
    try {
      void queryClient.invalidateQueries({ queryKey });
    } catch {
      // Ignore QueryCache subscriber errors during reconciliation.
    }
  };
  const cache = queryClient.getQueryCache();
  const query = cache.find({ exact: true, queryKey });
  if (!query || query.state.fetchStatus !== "fetching") {
    invalidateIfLive();
    return;
  }
  let byTenant = pendingPostReadUnsubByClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map<string, () => void>();
    pendingPostReadUnsubByClient.set(queryClient, byTenant);
  }
  const unsubscribe = cache.subscribe((event) => {
    if (event.query !== query) return;
    if (event.type === "removed") {
      clearPendingPostReadReconcile(queryClient, tenantId);
      return;
    }
    if (
      event.type === "updated" &&
      event.query.state.fetchStatus !== "fetching"
    ) {
      if (event.action.type === "pause") return;
      clearPendingPostReadReconcile(queryClient, tenantId);
      // Reconcile after normal fetch settlement (success or genuine error);
      // explicit cancelQueries dispatches setState (or aborts signal with
      // revert: false) and must not restart a cancelled request.
      if (event.action.type === "success" || event.action.type === "error") {
        invalidateIfLive();
      }
    }
  });
  byTenant.set(tenantId, unsubscribe);
}

function queueReconcileClient(
  state: TenantVoiceSettingsCoordinator,
  queryClient: QueryClient,
  signal?: AbortSignal,
): void {
  const record: PendingReconcileClient = {
    clientRef: new WeakRef(queryClient),
    signal,
  };
  const existingIndex = state.pendingReconcileClients.findIndex(
    (item) => item.clientRef.deref() === queryClient,
  );
  if (existingIndex >= 0) {
    state.pendingReconcileClients[existingIndex] = record;
  } else {
    state.pendingReconcileClients.push(record);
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
    let failed = false;
    try {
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
            clearPendingPostReadReconcile(queryClient, tenantId);
            await queryClient.cancelQueries({ queryKey });
            queryClient.setQueryData(
              queryKey,
              cloneVoiceSettingsSnapshot(updated),
            );
            state.lastPublisher = new WeakRef(queryClient);
            state.lastPublishedEpoch = state.writeEpoch;
          } else {
            state.lastPublisher = null;
            state.lastPublishedEpoch = -1;
          }
        },
      };
      return await task(context);
    } catch (error) {
      failed = true;
      bumpWriteEpoch(state);
      throw error;
    } finally {
      state.inFlightWriters = Math.max(0, state.inFlightWriters - 1);
      if (failed && queryClient) {
        try {
          void queryClient.invalidateQueries({ queryKey });
        } catch {
          // Ignore QueryCache subscriber errors during invalidation.
        }
      }
      if (
        state.inFlightWriters === 0 &&
        state.pendingReconcileClients.length > 0
      ) {
        const toReconcile = state.pendingReconcileClients.splice(0);
        const latestPublisher = state.lastPublisher?.deref();
        for (const item of toReconcile) {
          const targetClient = item.clientRef.deref();
          if (!targetClient || item.signal?.aborted) continue;
          if (failed && targetClient === queryClient) continue;
          if (
            !failed &&
            targetClient === latestPublisher &&
            state.lastPublishedEpoch === state.writeEpoch
          ) {
            continue;
          }
          schedulePostReadReconcile(
            targetClient,
            tenantId,
            queryKey,
            item.signal,
          );
        }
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

export function getVoiceSettingsCoordinatorCountForTests(): number {
  return voiceSettingsCoordinatorByTenant.size;
}

export function resetVoiceSettingsQueueForTests(): void {
  voiceSettingsCoordinatorByTenant.clear();
  globalVoiceSettingsWriteEpoch = 0;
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
      if (state.pendingReconcileClients.length > 0) {
        const existingIndex = state.pendingReconcileClients.findIndex(
          (item) => item.clientRef.deref() === queryClient,
        );
        if (existingIndex >= 0) {
          state.pendingReconcileClients[existingIndex] = {
            clientRef: new WeakRef(queryClient),
            signal,
          };
        }
      }
      state.activeReaders += 1;
      try {
        const fetched = await fetchVoiceSettingsRaw(client, tenantId, signal);
        const isStale =
          startedWhileWriting ||
          state.inFlightWriters > 0 ||
          state.writeEpoch !== startWriteEpoch;
        if (isStale) {
          const queryKey = voiceSettingsQueryKey(tenantId);
          const alreadyPublishedToClient =
            state.inFlightWriters === 0 &&
            state.lastPublisher?.deref() === queryClient &&
            state.lastPublishedEpoch === state.writeEpoch;
          if (!signal?.aborted && !alreadyPublishedToClient) {
            if (state.inFlightWriters > 0) {
              queueReconcileClient(state, queryClient, signal);
            } else {
              schedulePostReadReconcile(
                queryClient,
                tenantId,
                queryKey,
                signal,
              );
            }
          }
          const cached =
            queryClient.getQueryData<TeamHubVoiceSettings>(queryKey);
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
    queryFn: async ({ signal }) =>
      normalizeLocalSpeechView(
        await teamHubData(
          client.api.GET(localSpeechPath, {
            params: { path: { computerId, tenantId } },
            signal,
          }),
        ),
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
      const settings = await putVoiceSettings(client, tenantId, {
        local_computer_id: computerId,
        local_model_id: modelId,
        speech_provider: "local",
      });
      await publishSettings(settings);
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
