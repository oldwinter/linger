import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { modelSourceQueryKey } from "./model-source-queries";
import { normalizeHubSearchResponse } from "./hub-search-normalize";
import { normalizeLocalModelsViewPools } from "./topology-normalize";

type Schemas = components["schemas"];
export type LocalModelsView = Schemas["LocalModelsView"];
export type LocalModelView = Schemas["LocalModelView"];
export type LocalModel = Schemas["LocalModel"];
export type LocalModelPool = Schemas["LocalModelPool"];
export type LocalModelHost = Schemas["LocalModelHost"];
export type LocalModelStorage = Schemas["LocalModelStorage"];
export type LocalModelStorageFile = Schemas["LocalModelStorageFile"];
export type LocalModelEngineUpdate = Schemas["LocalModelEngineUpdate"];
export type LocalModelActionRequest = Schemas["LocalModelActionRequest"];
export type LocalModelAction = LocalModelActionRequest["action"];
export type LocalModelsRefreshAccepted = Schemas["LocalModelsRefreshAccepted"];
export type LocalMultimodalStatusView = Schemas["LocalMultimodalStatusView"];
export type LocalMultimodalArbiterStatus =
  Schemas["LocalMultimodalArbiterStatus"];
export type LocalMultimodalImageStatus = Schemas["LocalMultimodalImageStatus"];
export type LocalMultimodalVideoStatus = Schemas["LocalMultimodalVideoStatus"];
export type LocalMultimodalOcrStatus = Schemas["LocalMultimodalOcrStatus"];
export type LocalMultimodalEngineView = Schemas["LocalMultimodalEngineView"];
export type LocalMultimodalModelView = Schemas["LocalMultimodalModelView"];
export type LocalMultimodalJobStatus = Schemas["LocalMultimodalJobStatus"];
export type LocalMultimodalError = Schemas["LocalMultimodalError"];
export type LocalMultimodalActionRequest =
  Schemas["LocalMultimodalActionRequest"];
export type LocalMultimodalActionResponse =
  Schemas["LocalMultimodalActionResponse"];
type LocalCustomModelView = Schemas["LocalCustomModelView"];
export type HubSearchFitGrade = Schemas["HubSearchFitGrade"];
export type HubSearchMemoryBudget = Schemas["HubSearchMemoryBudget"];
export type HubSearchResult = Schemas["HubSearchResult"];
export type HubSearchWarning = Schemas["HubSearchWarning"];
export type LocalModelsHubSearchResponse =
  Schemas["LocalModelsHubSearchResponse"];

const localModelsPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
export const localModelsHubSearchPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/hub-search";
const localMultimodalStatusPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-status";
const localMultimodalActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/multimodal-actions";
const localModelActionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";

/** Every Computer's local-models view of a Tenant: the prefix a computers hint refreshes. */
export function tenantLocalModelsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "local-models"] as const;
}

export function localModelsQueryKey(tenantId: string, computerId: string) {
  return [...tenantLocalModelsQueryKey(tenantId), computerId] as const;
}

export function localMultimodalStatusQueryKey(
  tenantId: string,
  computerId: string,
) {
  return [
    ...localModelsQueryKey(tenantId, computerId),
    "multimodal-status",
  ] as const;
}

/** Invalidates the Computer's inventory, library, and model-source queries after an offline refusal. */
export function invalidateOfflineComputer(
  queryClient: QueryClient,
  tenantId: string,
  computerId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({
      queryKey: localComputersQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: localModelsQueryKey(tenantId, computerId),
    }),
    queryClient.invalidateQueries({
      queryKey: modelSourceQueryKey(tenantId, computerId),
    }),
  ]);
}

/**
 * One Computer's model library as it last reported it. A local-models hint
 * with the Computer ID refreshes it while a download or load runs.
 */
export function localModelsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) =>
      normalizeLocalModelsViewPools(
        await teamHubData(
          client.api.GET(localModelsPath, {
            params: { path: { computerId, tenantId } },
            signal,
          }),
        ),
      ),
    queryKey: localModelsQueryKey(tenantId, computerId),
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
  });
}

const VALID_ENGINE_STATES = new Set<LocalMultimodalEngineView["state"]>([
  "absent",
  "installing",
  "installed",
  "uninstalling",
  "failed",
]);
const VALID_ENGINE_MODALITIES = new Set<LocalMultimodalEngineView["modality"]>([
  "retrieval",
  "image",
  "video",
  "ocr",
  "onnx",
  "audio",
]);
const VALID_MODEL_STATES = new Set<LocalMultimodalModelView["state"]>([
  "absent",
  "downloading",
  "installed",
  "removing",
  "failed",
]);
const VALID_MODEL_MODALITIES = new Set<LocalMultimodalModelView["modality"]>([
  "retrieval",
  "image",
  "video",
  "ocr",
  "audio",
]);
const VALID_MULTIMODAL_ORIGINS = new Set<LocalMultimodalEngineView["origin"]>([
  "none",
  "managed",
  "external",
]);
const VALID_CUSTOM_CATEGORIES = new Set<LocalCustomModelView["category"]>([
  "llm",
  "vlm",
  "embedding",
  "reranker",
  "asr",
  "tts",
  "ocr",
  "image",
  "video",
  "other",
]);
const VALID_CUSTOM_STATES = new Set<LocalCustomModelView["state"]>([
  "absent",
  "downloading",
  "installed",
  "removing",
  "failed",
  "missing",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Matches Go's unicode.IsSpace / strings.TrimSpace across all of Unicode
// (includes U+0085 NEL and excludes U+FEFF BOM) so target ID normalization
// stays aligned with TeamHub's actOnLocalComputerMultimodal.
const GO_UNICODE_SPACE_EDGE_RE =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

// Strips both JS String.prototype.trim() whitespace (including U+FEFF BOM)
// and Go's U+0085 NEL for non-ID tokens (states, boolean flags, reasons).
const MULTIMODAL_TOKEN_EDGE_RE = /^[\s\u0085]+|[\s\u0085]+$/g;

export function trimMultimodalTargetId(value: string): string {
  return value.replace(GO_UNICODE_SPACE_EDGE_RE, "");
}

export function trimMultimodalToken(value: string): string {
  return value.replace(MULTIMODAL_TOKEN_EDGE_RE, "");
}

function multimodalModelDedupKey(
  engine: string | undefined,
  id: string,
): string {
  const trimmedEngine =
    engine !== undefined ? trimMultimodalTargetId(engine) : "";
  return `${trimmedEngine}\0${trimMultimodalTargetId(id)}`;
}

export function normalizeMultimodalActionTargetKey(
  targetKey: string | null | undefined,
): string | null {
  if (typeof targetKey !== "string") return null;
  const colonIndex = targetKey.indexOf(":");
  if (colonIndex < 0) return trimMultimodalTargetId(targetKey);
  return `${trimMultimodalTargetId(targetKey.slice(0, colonIndex)).toLowerCase()}:${trimMultimodalTargetId(targetKey.slice(colonIndex + 1))}`;
}

export function isExplicitFalseMultimodalFlag(value: unknown): boolean {
  return (
    value === false ||
    (typeof value === "string" &&
      trimMultimodalToken(value).toLowerCase() === "false")
  );
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNonEmptyTargetId(value: unknown): string | undefined {
  return typeof value === "string" && trimMultimodalTargetId(value).length > 0
    ? value
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function asNonEmptyStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === "string" && trimMultimodalToken(item).length > 0,
      )
    : [];
}

function isEngineState(
  value: unknown,
): value is LocalMultimodalEngineView["state"] {
  return (
    typeof value === "string" &&
    VALID_ENGINE_STATES.has(value as LocalMultimodalEngineView["state"])
  );
}

function isEngineModality(
  value: unknown,
): value is LocalMultimodalEngineView["modality"] {
  return (
    typeof value === "string" &&
    VALID_ENGINE_MODALITIES.has(value as LocalMultimodalEngineView["modality"])
  );
}

function isModelState(
  value: unknown,
): value is LocalMultimodalModelView["state"] {
  return (
    typeof value === "string" &&
    VALID_MODEL_STATES.has(value as LocalMultimodalModelView["state"])
  );
}

function isModelModality(
  value: unknown,
): value is LocalMultimodalModelView["modality"] {
  return (
    typeof value === "string" &&
    VALID_MODEL_MODALITIES.has(value as LocalMultimodalModelView["modality"])
  );
}

function isMultimodalOrigin(
  value: unknown,
): value is LocalMultimodalEngineView["origin"] {
  return (
    typeof value === "string" &&
    VALID_MULTIMODAL_ORIGINS.has(value as LocalMultimodalEngineView["origin"])
  );
}

function isCustomCategory(
  value: unknown,
): value is LocalCustomModelView["category"] {
  return (
    typeof value === "string" &&
    VALID_CUSTOM_CATEGORIES.has(value as LocalCustomModelView["category"])
  );
}

function isCustomState(value: unknown): value is LocalCustomModelView["state"] {
  return (
    typeof value === "string" &&
    VALID_CUSTOM_STATES.has(value as LocalCustomModelView["state"])
  );
}

function normalizeMultimodalError(
  raw: unknown,
): LocalMultimodalError | undefined {
  if (!isPlainObject(raw)) return undefined;
  const code = asString(raw.code) ?? "";
  const message = asString(raw.message) ?? "";
  if (!code && !message) return undefined;
  return { code, message };
}

function normalizeMultimodalJob(
  raw: unknown,
): LocalMultimodalJobStatus | undefined {
  if (!isPlainObject(raw)) return undefined;
  const status =
    raw.status === "running" ||
    raw.status === "completed" ||
    raw.status === "failed"
      ? raw.status
      : undefined;
  const id = asString(raw.id) ?? "";
  const action = asString(raw.action) ?? "";
  const phase = asString(raw.phase) ?? "";
  const message = asString(raw.message);
  const doneBytes = asFiniteNumber(raw.done_bytes);
  const totalBytes = asFiniteNumber(raw.total_bytes);
  const bytesPerSecond = asFiniteNumber(raw.bytes_per_second);
  const source = asString(raw.source);
  const startedAt = asString(raw.started_at);
  if (
    !status &&
    !id &&
    !action &&
    !phase &&
    message === undefined &&
    doneBytes === undefined &&
    totalBytes === undefined &&
    bytesPerSecond === undefined &&
    source === undefined &&
    startedAt === undefined
  ) {
    return undefined;
  }
  return {
    id,
    action,
    status: status ?? "failed",
    phase,
    ...(message !== undefined ? { message } : {}),
    ...(doneBytes !== undefined ? { done_bytes: doneBytes } : {}),
    ...(totalBytes !== undefined ? { total_bytes: totalBytes } : {}),
    ...(bytesPerSecond !== undefined
      ? { bytes_per_second: bytesPerSecond }
      : {}),
    ...(source !== undefined ? { source } : {}),
    ...(startedAt !== undefined ? { started_at: startedAt } : {}),
  };
}

interface NormalizedMultimodalHost {
  readonly platform?: string;
  readonly os?: string;
  readonly arch?: string;
  readonly os_label?: string;
  readonly engine_label?: string;
  readonly ram_total_bytes?: number;
  readonly disk_free_bytes?: number;
  readonly models_dir?: string;
  readonly models_dir_exists?: boolean;
  readonly gpus?: readonly Record<string, unknown>[];
}

function normalizeMultimodalHost(
  raw: unknown,
): NormalizedMultimodalHost | null {
  if (!isPlainObject(raw)) return null;
  const platform = asString(raw.platform);
  const os = asString(raw.os);
  const arch = asString(raw.arch);
  const osLabel = asString(raw.os_label);
  const engineLabel = asString(raw.engine_label);
  const ramTotalBytes = asFiniteNumber(raw.ram_total_bytes);
  const diskFreeBytes = asFiniteNumber(raw.disk_free_bytes);
  const modelsDir = asString(raw.models_dir);
  const modelsDirExists =
    typeof raw.models_dir_exists === "boolean"
      ? raw.models_dir_exists
      : undefined;
  const gpus = Array.isArray(raw.gpus)
    ? raw.gpus.filter(isPlainObject)
    : undefined;
  return {
    ...(platform !== undefined ? { platform } : {}),
    ...(os !== undefined ? { os } : {}),
    ...(arch !== undefined ? { arch } : {}),
    ...(osLabel !== undefined ? { os_label: osLabel } : {}),
    ...(engineLabel !== undefined ? { engine_label: engineLabel } : {}),
    ...(ramTotalBytes !== undefined ? { ram_total_bytes: ramTotalBytes } : {}),
    ...(diskFreeBytes !== undefined ? { disk_free_bytes: diskFreeBytes } : {}),
    ...(modelsDir !== undefined ? { models_dir: modelsDir } : {}),
    ...(modelsDirExists !== undefined
      ? { models_dir_exists: modelsDirExists }
      : {}),
    ...(gpus !== undefined ? { gpus } : {}),
  };
}

function normalizeMultimodalImageStatus(
  raw: unknown,
): LocalMultimodalImageStatus | undefined {
  if (!isPlainObject(raw)) return undefined;
  const activeModel = asString(raw.active_model);
  const idleTtlSeconds = asFiniteNumber(raw.idle_ttl_seconds);
  let presetAvailability: Record<string, boolean> | undefined;
  if (isPlainObject(raw.preset_availability)) {
    presetAvailability = {};
    for (const [key, value] of Object.entries(raw.preset_availability)) {
      presetAvailability[key] = value === true;
    }
  }
  return {
    installed: raw.installed === true,
    running: raw.running === true,
    attached: raw.attached === true,
    ...(activeModel !== undefined ? { active_model: activeModel } : {}),
    ...(idleTtlSeconds !== undefined
      ? { idle_ttl_seconds: idleTtlSeconds }
      : {}),
    ...(presetAvailability !== undefined
      ? { preset_availability: presetAvailability }
      : {}),
  };
}

function normalizeMultimodalVideoStatus(
  raw: unknown,
): LocalMultimodalVideoStatus | undefined {
  if (!isPlainObject(raw)) return undefined;
  const activeModel = asString(raw.active_model);
  return {
    installed: raw.installed === true,
    running: raw.running === true,
    attached: raw.attached === true,
    ...(activeModel !== undefined ? { active_model: activeModel } : {}),
  };
}

function normalizeMultimodalOcrStatus(
  raw: unknown,
): LocalMultimodalOcrStatus | undefined {
  if (!isPlainObject(raw)) return undefined;
  const installed = asBoolean(raw.installed);
  const engineReady = asBoolean(raw.engine_ready);
  const modelInstalled = asBoolean(raw.model_installed);
  const running = asBoolean(raw.running);
  const activeProvider = asString(raw.active_provider);
  const model = asString(raw.model);
  const normalized: Partial<LocalMultimodalOcrStatus> = {
    ...(installed !== undefined ? { installed } : {}),
    ...(engineReady !== undefined ? { engine_ready: engineReady } : {}),
    ...(modelInstalled !== undefined
      ? { model_installed: modelInstalled }
      : {}),
    ...(running !== undefined ? { running } : {}),
    ...(activeProvider !== undefined
      ? { active_provider: activeProvider }
      : {}),
    ...(model !== undefined ? { model } : {}),
  };
  return normalized as LocalMultimodalOcrStatus;
}

function normalizeMultimodalArbiterStatus(
  raw: unknown,
): LocalMultimodalArbiterStatus | undefined {
  if (!isPlainObject(raw)) return undefined;
  const parsedPinnedBytes = asFiniteNumber(raw.pinned_bytes);
  const validPinnedBytes =
    parsedPinnedBytes !== undefined && parsedPinnedBytes >= 0
      ? parsedPinnedBytes
      : undefined;
  const hasExplicitPinnedResident =
    Object.prototype.hasOwnProperty.call(raw, "pinned_resident_bytes") &&
    raw.pinned_resident_bytes !== undefined;
  const parsedPinnedResident = asFiniteNumber(raw.pinned_resident_bytes);
  const validPinnedResident =
    parsedPinnedResident !== undefined && parsedPinnedResident >= 0
      ? parsedPinnedResident
      : undefined;
  let pinnedResidentBasis:
    | LocalMultimodalArbiterStatus["pinned_resident_basis"]
    | undefined;
  if (raw.pinned_resident_basis !== undefined) {
    pinnedResidentBasis =
      raw.pinned_resident_basis === "measured" ||
      raw.pinned_resident_basis === "estimated" ||
      raw.pinned_resident_basis === "unavailable"
        ? raw.pinned_resident_basis
        : "unavailable";
  } else if (hasExplicitPinnedResident && validPinnedResident === undefined) {
    pinnedResidentBasis = "unavailable";
  }

  const activeModality = asString(raw.active_modality);
  const yieldedToModality = asString(raw.yielded_to_modality);
  const onnxResidentBytes = asFiniteNumber(raw.onnx_resident_bytes);
  const onnxRetrievalResidentBytes = asFiniteNumber(
    raw.onnx_retrieval_resident_bytes,
  );
  const audioResidentBytes = asFiniteNumber(raw.audio_resident_bytes);

  const normalized: Partial<LocalMultimodalArbiterStatus> &
    Omit<LocalMultimodalArbiterStatus, "pinned_bytes"> = {
    safe_budget_bytes: asFiniteNumber(raw.safe_budget_bytes) ?? 0,
    host_total_memory_bytes: asFiniteNumber(raw.host_total_memory_bytes) ?? 0,
    ...(validPinnedBytes !== undefined
      ? { pinned_bytes: validPinnedBytes }
      : {}),
    ...(validPinnedResident !== undefined
      ? { pinned_resident_bytes: validPinnedResident }
      : {}),
    ...(pinnedResidentBasis !== undefined
      ? { pinned_resident_basis: pinnedResidentBasis }
      : {}),
    ...(raw.pinned_active_models !== undefined
      ? { pinned_active_models: asStringArray(raw.pinned_active_models) }
      : {}),
    loaded_llm_bytes: asFiniteNumber(raw.loaded_llm_bytes) ?? 0,
    active_multimodal_bytes: asFiniteNumber(raw.active_multimodal_bytes) ?? 0,
    ...(activeModality !== undefined
      ? { active_modality: activeModality }
      : {}),
    ...(onnxResidentBytes !== undefined
      ? { onnx_resident_bytes: onnxResidentBytes }
      : {}),
    ...(onnxRetrievalResidentBytes !== undefined
      ? { onnx_retrieval_resident_bytes: onnxRetrievalResidentBytes }
      : {}),
    ...(audioResidentBytes !== undefined
      ? { audio_resident_bytes: audioResidentBytes }
      : {}),
    ...(raw.onnx_active_models !== undefined
      ? { onnx_active_models: asStringArray(raw.onnx_active_models) }
      : {}),
    ...(raw.audio_active_models !== undefined
      ? { audio_active_models: asStringArray(raw.audio_active_models) }
      : {}),
    ...(raw.resident_memory_estimated !== undefined
      ? { resident_memory_estimated: raw.resident_memory_estimated === true }
      : {}),
    ...(yieldedToModality !== undefined
      ? { yielded_to_modality: yieldedToModality }
      : {}),
    ...(raw.yielded_models !== undefined
      ? { yielded_models: asStringArray(raw.yielded_models) }
      : {}),
    active_leases: asFiniteNumber(raw.active_leases) ?? 0,
    exclusive_active: raw.exclusive_active === true,
    queued_waiters: asFiniteNumber(raw.queued_waiters) ?? 0,
  };
  return normalized as LocalMultimodalArbiterStatus;
}

interface RankedMultimodalEntry<T> {
  readonly activePriority: number;
  readonly blocksDestructive: boolean;
  readonly canonicalKeyPriority: number;
  readonly key: string;
  readonly rank: number;
  readonly statePriority: number;
  readonly targetId: string;
  readonly value: T;
}

const COMPLETE_MULTIMODAL_ROW_RANK = 100;

const BUSY_MULTIMODAL_STATES = new Set([
  "downloading",
  "installing",
  "removing",
  "uninstalling",
  "loading",
  "starting",
]);

const INERT_MULTIMODAL_STATES = new Set(["absent", "idle"]);

function normalizeStateToken(rawState: unknown): string {
  return typeof rawState === "string"
    ? trimMultimodalToken(rawState).toLowerCase()
    : "";
}

function isBusyMultimodalStateToken(rawState: unknown): boolean {
  const token = normalizeStateToken(rawState);
  return token.length > 0 && BUSY_MULTIMODAL_STATES.has(token);
}

export function isBusyMultimodalRow(row: {
  readonly job?: unknown;
  readonly state?: unknown;
}): boolean {
  const job = row.job;
  if (isPlainObject(job) && job.status === "running") {
    return true;
  }
  return isBusyMultimodalStateToken(row.state);
}

export function isModelDownloadRowRestricted(row: {
  readonly can_download?: unknown;
  readonly job?: unknown;
  readonly state?: unknown;
  readonly supported?: unknown;
}): boolean {
  return (
    !isModelState(row.state) ||
    isBusyMultimodalRow(row) ||
    isExplicitFalseMultimodalFlag(row.supported) ||
    isExplicitFalseMultimodalFlag(row.can_download)
  );
}

interface NormalizedMultimodalDownloadRestrictions {
  readonly download_blocked_model_ids?: readonly string[];
  readonly download_blocked_model_reasons?: Readonly<Record<string, string>>;
}

export function getMultimodalDownloadBlockedModelIds(
  status: LocalMultimodalStatusView | null | undefined,
): ReadonlySet<string> {
  const blocked = new Set<string>();
  if (!isPlainObject(status)) return blocked;
  const rawIds = (status as NormalizedMultimodalDownloadRestrictions)
    .download_blocked_model_ids;
  if (Array.isArray(rawIds)) {
    for (const item of rawIds) {
      if (typeof item !== "string") continue;
      const trimmed = trimMultimodalTargetId(item);
      if (trimmed.length > 0) {
        blocked.add(trimmed);
      }
    }
  }
  return blocked;
}

export function isMultimodalModelDownloadBlocked(
  status: LocalMultimodalStatusView | null | undefined,
  targetId: string,
): boolean {
  const normalizedTargetId = trimMultimodalTargetId(targetId);
  if (normalizedTargetId.length === 0) return false;
  return getMultimodalDownloadBlockedModelIds(status).has(normalizedTargetId);
}

export function getMultimodalModelDownloadBlockedReason(
  status: LocalMultimodalStatusView | null | undefined,
  targetId: string,
): string | undefined {
  const normalizedTargetId = trimMultimodalTargetId(targetId);
  if (normalizedTargetId.length === 0 || !isPlainObject(status)) {
    return undefined;
  }
  const rawReasons = (status as NormalizedMultimodalDownloadRestrictions)
    .download_blocked_model_reasons;
  if (!isPlainObject(rawReasons)) return undefined;
  const direct = rawReasons[normalizedTargetId];
  if (typeof direct === "string") {
    const trimmed = trimMultimodalToken(direct);
    if (trimmed.length > 0) return trimmed;
  }
  for (const [key, value] of Object.entries(rawReasons)) {
    if (
      trimMultimodalTargetId(key) === normalizedTargetId &&
      typeof value === "string"
    ) {
      const trimmed = trimMultimodalToken(value);
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

interface PreDedupEngineInstallRestrictions {
  readonly blockedIds: ReadonlySet<string>;
  readonly unsupportedIds: ReadonlySet<string>;
  readonly unsupportedReason: ReadonlyMap<string, string>;
}

function collectPreDedupEngineInstallRestrictions(
  raw: Record<string, unknown>,
): PreDedupEngineInstallRestrictions {
  const blockedIds = new Set<string>();
  const unsupportedIds = new Set<string>();
  const unsupportedReason = new Map<string, string>();

  if (Array.isArray(raw.engines)) {
    for (const rawEngine of raw.engines) {
      if (!isPlainObject(rawEngine)) continue;
      const rawId = asNonEmptyTargetId(rawEngine.id);
      if (!rawId) continue;
      const targetId = trimMultimodalTargetId(rawId);

      const hasUnknownNonMissingState =
        rawEngine.state !== undefined && !isEngineState(rawEngine.state);
      const isBusy = isBusyMultimodalRow(rawEngine);
      const explicitUnsupported = isExplicitFalseMultimodalFlag(
        rawEngine.supported,
      );
      const isInstalledSnapshot =
        rawEngine.installed === true || rawEngine.state === "installed";
      const explicitCannotInstall =
        !isInstalledSnapshot &&
        isExplicitFalseMultimodalFlag(rawEngine.can_install);
      const rawReason =
        typeof rawEngine.unsupported_reason === "string"
          ? trimMultimodalToken(rawEngine.unsupported_reason)
          : "";

      if (
        hasUnknownNonMissingState ||
        isBusy ||
        explicitUnsupported ||
        explicitCannotInstall
      ) {
        blockedIds.add(targetId);
        if (explicitUnsupported) {
          unsupportedIds.add(targetId);
        }
        if (rawReason.length > 0 && !unsupportedReason.has(targetId)) {
          unsupportedReason.set(targetId, rawReason);
        }
      }
    }
  }

  return {
    blockedIds,
    unsupportedIds,
    unsupportedReason,
  };
}

interface PreDedupModelDownloadRestrictions {
  readonly sameKeyBlocked: ReadonlySet<string>;
  readonly sameKeyUnsupported: ReadonlySet<string>;
  readonly sameKeyUnsupportedReason: ReadonlyMap<string, string>;
  readonly targetBlockedIds: ReadonlySet<string>;
  readonly targetUnsupportedReason: ReadonlyMap<string, string>;
}

function collectPreDedupModelDownloadRestrictions(
  raw: Record<string, unknown>,
): PreDedupModelDownloadRestrictions {
  const sameKeyBlocked = new Set<string>();
  const sameKeyUnsupported = new Set<string>();
  const sameKeyUnsupportedReason = new Map<string, string>();
  const targetBlockedIds = new Set<string>();
  const targetUnsupportedReason = new Map<string, string>();

  const priorBlockedIds = raw.download_blocked_model_ids;
  if (Array.isArray(priorBlockedIds)) {
    for (const item of priorBlockedIds) {
      if (typeof item !== "string") continue;
      const trimmed = trimMultimodalTargetId(item);
      if (trimmed.length > 0) {
        targetBlockedIds.add(trimmed);
      }
    }
  }
  const priorBlockedReasons = raw.download_blocked_model_reasons;
  if (isPlainObject(priorBlockedReasons)) {
    for (const [key, value] of Object.entries(priorBlockedReasons)) {
      if (typeof value !== "string") continue;
      const trimmedKey = trimMultimodalTargetId(key);
      const trimmedValue = trimMultimodalToken(value);
      if (
        trimmedKey.length > 0 &&
        trimmedValue.length > 0 &&
        !targetUnsupportedReason.has(trimmedKey)
      ) {
        targetUnsupportedReason.set(trimmedKey, trimmedValue);
      }
    }
  }

  if (Array.isArray(raw.models)) {
    for (const rawModel of raw.models) {
      if (!isPlainObject(rawModel)) continue;
      const rawId = asNonEmptyTargetId(rawModel.id);
      if (!rawId) continue;
      const targetId = trimMultimodalTargetId(rawId);
      const rawEngine = asNonEmptyTargetId(rawModel.engine);
      const sameKey = multimodalModelDedupKey(rawEngine, rawId);

      const hasMissingState = rawModel.state === undefined;
      const hasUnknownNonMissingState =
        rawModel.state !== undefined && !isModelState(rawModel.state);
      const isBusy = isBusyMultimodalRow(rawModel);
      const explicitUnsupported = isExplicitFalseMultimodalFlag(
        rawModel.supported,
      );
      const explicitCannotDownload = isExplicitFalseMultimodalFlag(
        rawModel.can_download,
      );
      const rawReason =
        typeof rawModel.unsupported_reason === "string"
          ? trimMultimodalToken(rawModel.unsupported_reason)
          : "";

      const blocksTargetDownload =
        hasMissingState ||
        hasUnknownNonMissingState ||
        isBusy ||
        explicitUnsupported ||
        explicitCannotDownload;
      if (blocksTargetDownload) {
        targetBlockedIds.add(targetId);
        if (rawReason.length > 0 && !targetUnsupportedReason.has(targetId)) {
          targetUnsupportedReason.set(targetId, rawReason);
        }
      }

      const blocksSameKeyDownload =
        hasUnknownNonMissingState ||
        isBusy ||
        explicitUnsupported ||
        explicitCannotDownload;
      if (blocksSameKeyDownload) {
        sameKeyBlocked.add(sameKey);
        if (explicitUnsupported) {
          sameKeyUnsupported.add(sameKey);
        }
        if (rawReason.length > 0 && !sameKeyUnsupportedReason.has(sameKey)) {
          sameKeyUnsupportedReason.set(sameKey, rawReason);
        }
      }
    }
  }

  return {
    sameKeyBlocked,
    sameKeyUnsupported,
    sameKeyUnsupportedReason,
    targetBlockedIds,
    targetUnsupportedReason,
  };
}

function multimodalActivePriority(
  rawState: unknown,
  hasValidState: boolean,
  normalizedState: string,
  job: LocalMultimodalJobStatus | undefined,
): number {
  if (
    (hasValidState && BUSY_MULTIMODAL_STATES.has(normalizedState)) ||
    job?.status === "running"
  ) {
    return 2;
  }
  if (isBusyMultimodalStateToken(rawState)) {
    return 1;
  }
  return 0;
}

function multimodalStatePriority(
  rawState: unknown,
  normalizedState: string,
  job: LocalMultimodalJobStatus | undefined,
): number {
  const rawToken = normalizeStateToken(rawState);
  if (
    BUSY_MULTIMODAL_STATES.has(normalizedState) ||
    BUSY_MULTIMODAL_STATES.has(rawToken) ||
    job?.status === "running"
  ) {
    return 2;
  }
  if (
    INERT_MULTIMODAL_STATES.has(normalizedState) ||
    INERT_MULTIMODAL_STATES.has(rawToken)
  ) {
    return 0;
  }
  return 1;
}

interface RankedMultimodalPriority {
  readonly activePriority: number;
  readonly canonicalKeyPriority: number;
  readonly rank: number;
  readonly statePriority: number;
}

function isHigherRankedEntry(
  candidate: RankedMultimodalPriority,
  existing: RankedMultimodalPriority,
): boolean {
  if (candidate.activePriority !== existing.activePriority) {
    return candidate.activePriority > existing.activePriority;
  }
  if (candidate.rank !== existing.rank) {
    return candidate.rank > existing.rank;
  }
  if (candidate.statePriority !== existing.statePriority) {
    return candidate.statePriority > existing.statePriority;
  }
  return candidate.canonicalKeyPriority > existing.canonicalKeyPriority;
}

function normalizeRankedEntries<T>(
  rawList: unknown,
  normalize: (item: unknown) => RankedMultimodalEntry<T> | undefined,
): { readonly blockedTargetIds: ReadonlySet<string>; readonly entries: T[] } {
  if (!Array.isArray(rawList)) {
    return { blockedTargetIds: new Set<string>(), entries: [] };
  }
  const entries: T[] = [];
  const blockedTargetIds = new Set<string>();
  const bestByKey = new Map<
    string,
    {
      activePriority: number;
      canonicalKeyPriority: number;
      index: number;
      rank: number;
      statePriority: number;
    }
  >();
  for (const rawItem of rawList) {
    const candidate = normalize(rawItem);
    if (!candidate) continue;
    if (candidate.blocksDestructive) {
      blockedTargetIds.add(candidate.targetId);
    }
    const existing = bestByKey.get(candidate.key);
    if (!existing) {
      bestByKey.set(candidate.key, {
        activePriority: candidate.activePriority,
        canonicalKeyPriority: candidate.canonicalKeyPriority,
        index: entries.length,
        rank: candidate.rank,
        statePriority: candidate.statePriority,
      });
      entries.push(candidate.value);
    } else if (isHigherRankedEntry(candidate, existing)) {
      entries[existing.index] = candidate.value;
      existing.activePriority = candidate.activePriority;
      existing.canonicalKeyPriority = candidate.canonicalKeyPriority;
      existing.rank = candidate.rank;
      existing.statePriority = candidate.statePriority;
    }
  }
  return { blockedTargetIds, entries };
}

function normalizeMultimodalEngineEntry(
  raw: unknown,
): RankedMultimodalEntry<LocalMultimodalEngineView> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const id = asNonEmptyTargetId(raw.id);
  if (!id) return undefined;
  const targetId = trimMultimodalTargetId(id);

  const state = isEngineState(raw.state) ? raw.state : undefined;
  const hasValidState = state !== undefined;
  const rawStateToken = normalizeStateToken(raw.state);
  const normalizedBusyState =
    !hasValidState &&
    isEngineState(rawStateToken) &&
    BUSY_MULTIMODAL_STATES.has(rawStateToken)
      ? rawStateToken
      : undefined;
  const hasValidInstalled = typeof raw.installed === "boolean";
  const hasValidCanInstall = typeof raw.can_install === "boolean";
  const hasExplicitBooleanSupported = typeof raw.supported === "boolean";
  const hasValidSupported =
    raw.supported === undefined || hasExplicitBooleanSupported;
  const isComplete =
    hasValidState &&
    hasValidInstalled &&
    hasValidCanInstall &&
    hasValidSupported;
  const rank = isComplete
    ? COMPLETE_MULTIMODAL_ROW_RANK
    : (hasValidState ? 1 : 0) +
      (hasValidInstalled ? 1 : 0) +
      (hasValidCanInstall ? 1 : 0) +
      (hasExplicitBooleanSupported ? 1 : 0);

  const supported =
    raw.supported === undefined ? undefined : raw.supported === true;
  const unsupportedReason = asString(raw.unsupported_reason);
  const supportedPlatforms =
    raw.supported_platforms !== undefined
      ? asNonEmptyStringArray(raw.supported_platforms)
      : undefined;
  const version = asString(raw.version);
  const installHint = asString(raw.install_hint);
  const description = asString(raw.description);
  const job = normalizeMultimodalJob(raw.job);
  const error = normalizeMultimodalError(raw.error);
  const normalizedState = state ?? normalizedBusyState ?? "absent";
  const activePriority = multimodalActivePriority(
    raw.state,
    hasValidState,
    normalizedState,
    job,
  );
  const engineBusy = activePriority > 0;
  const canInstall =
    isComplete &&
    hasValidState &&
    !engineBusy &&
    supported !== false &&
    raw.can_install === true;
  const canUninstall =
    hasValidState &&
    !engineBusy &&
    state !== "absent" &&
    raw.installed === true &&
    raw.can_uninstall === true;

  return {
    activePriority,
    blocksDestructive: !hasValidState || engineBusy,
    canonicalKeyPriority: id === targetId ? 1 : 0,
    key: targetId,
    rank,
    statePriority: multimodalStatePriority(raw.state, normalizedState, job),
    targetId,
    value: {
      id: targetId as LocalMultimodalEngineView["id"],
      name: asString(raw.name) ?? "",
      modality: isEngineModality(raw.modality) ? raw.modality : "audio",
      state: normalizedState,
      origin: isMultimodalOrigin(raw.origin) ? raw.origin : "none",
      installed: raw.installed === true,
      running: raw.running === true,
      ...(supported !== undefined ? { supported } : {}),
      ...(unsupportedReason !== undefined
        ? { unsupported_reason: unsupportedReason }
        : {}),
      ...(supportedPlatforms !== undefined
        ? { supported_platforms: supportedPlatforms }
        : {}),
      can_install: canInstall,
      can_uninstall: canUninstall,
      supports_service_control: raw.supports_service_control === true,
      ...(version !== undefined ? { version } : {}),
      ...(installHint !== undefined ? { install_hint: installHint } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(job !== undefined ? { job } : {}),
      ...(error !== undefined ? { error } : {}),
    },
  };
}

function normalizeMultimodalModelEntry(
  raw: unknown,
): RankedMultimodalEntry<LocalMultimodalModelView> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const id = asNonEmptyTargetId(raw.id);
  if (!id) return undefined;
  const targetId = trimMultimodalTargetId(id);

  const engine = asNonEmptyTargetId(raw.engine);
  const trimmedEngine =
    engine !== undefined ? trimMultimodalTargetId(engine) : "";
  const hasValidEngine = engine !== undefined;
  const state = isModelState(raw.state) ? raw.state : undefined;
  const hasValidState = state !== undefined;
  const rawStateToken = normalizeStateToken(raw.state);
  const normalizedBusyState =
    !hasValidState &&
    isModelState(rawStateToken) &&
    BUSY_MULTIMODAL_STATES.has(rawStateToken)
      ? rawStateToken
      : undefined;
  const hasValidInstalled = typeof raw.installed === "boolean";
  const hasValidCanDownload = typeof raw.can_download === "boolean";
  const hasExplicitBooleanSupported = typeof raw.supported === "boolean";
  const hasValidSupported =
    raw.supported === undefined || hasExplicitBooleanSupported;
  const isComplete =
    hasValidEngine &&
    hasValidState &&
    hasValidInstalled &&
    hasValidCanDownload &&
    hasValidSupported;
  const rank = isComplete
    ? COMPLETE_MULTIMODAL_ROW_RANK
    : (hasValidEngine ? 1 : 0) +
      (hasValidState ? 1 : 0) +
      (hasValidInstalled ? 1 : 0) +
      (hasValidCanDownload ? 1 : 0) +
      (hasExplicitBooleanSupported ? 1 : 0);

  const upstreamRepoId = asString(raw.upstream_repo_id);
  const artifactRepoId = asString(raw.artifact_repo_id);
  const artifactsCount = asFiniteNumber(raw.artifacts_count);
  const supported =
    raw.supported === undefined ? undefined : raw.supported === true;
  const unsupportedReason = asString(raw.unsupported_reason);
  const supportedPlatforms =
    raw.supported_platforms !== undefined
      ? asNonEmptyStringArray(raw.supported_platforms)
      : undefined;
  const description = asString(raw.description);
  const job = normalizeMultimodalJob(raw.job);
  const error = normalizeMultimodalError(raw.error);
  const normalizedState = state ?? normalizedBusyState ?? "absent";
  const activePriority = multimodalActivePriority(
    raw.state,
    hasValidState,
    normalizedState,
    job,
  );
  const modelBusy = activePriority > 0;
  const canDownload =
    isComplete &&
    hasValidState &&
    !modelBusy &&
    supported !== false &&
    raw.can_download === true;
  const canRemove =
    hasValidState &&
    !modelBusy &&
    state !== "absent" &&
    raw.installed === true &&
    raw.can_remove === true;

  return {
    activePriority,
    blocksDestructive: !hasValidState || modelBusy,
    canonicalKeyPriority:
      id === targetId && (engine ?? "") === trimmedEngine ? 1 : 0,
    key: multimodalModelDedupKey(engine, id),
    rank,
    statePriority: multimodalStatePriority(raw.state, normalizedState, job),
    targetId,
    value: {
      id: targetId,
      name: asString(raw.name) ?? "",
      engine: trimmedEngine as LocalMultimodalModelView["engine"],
      modality: isModelModality(raw.modality) ? raw.modality : "audio",
      role: asString(raw.role) ?? "",
      license: asString(raw.license) ?? "",
      quantization: asString(raw.quantization) ?? "",
      repo_id: asString(raw.repo_id) ?? "",
      ...(upstreamRepoId !== undefined
        ? { upstream_repo_id: upstreamRepoId }
        : {}),
      ...(artifactRepoId !== undefined
        ? { artifact_repo_id: artifactRepoId }
        : {}),
      ...(artifactsCount !== undefined
        ? { artifacts_count: artifactsCount }
        : {}),
      ...(supported !== undefined ? { supported } : {}),
      ...(unsupportedReason !== undefined
        ? { unsupported_reason: unsupportedReason }
        : {}),
      ...(supportedPlatforms !== undefined
        ? { supported_platforms: supportedPlatforms }
        : {}),
      estimated_disk_bytes: asFiniteNumber(raw.estimated_disk_bytes) ?? 0,
      estimated_peak_bytes: asFiniteNumber(raw.estimated_peak_bytes) ?? 0,
      disk_bytes: asFiniteNumber(raw.disk_bytes) ?? 0,
      state: normalizedState,
      origin: isMultimodalOrigin(raw.origin) ? raw.origin : "none",
      installed: raw.installed === true,
      can_download: canDownload,
      can_remove: canRemove,
      resident: raw.resident === true,
      supports_edit: raw.supports_edit === true,
      requires_exclusive_lease: raw.requires_exclusive_lease === true,
      ...(description !== undefined ? { description } : {}),
      ...(job !== undefined ? { job } : {}),
      ...(error !== undefined ? { error } : {}),
    },
  };
}

function normalizeCustomModel(raw: unknown): LocalCustomModelView | undefined {
  if (!isPlainObject(raw)) return undefined;
  const id = asNonEmptyTargetId(raw.id);
  if (!id) return undefined;
  const source = asString(raw.source);
  const repoId = asString(raw.repo_id);
  const localPath = asString(raw.local_path);
  const estimatedPeakBytes = asFiniteNumber(raw.estimated_peak_bytes);
  const fileCount = asFiniteNumber(raw.file_count);
  const createdAt = asString(raw.created_at);
  const job = normalizeMultimodalJob(raw.job);
  const error = normalizeMultimodalError(raw.error);
  const state = isCustomState(raw.state) ? raw.state : undefined;
  const rawStateToken = normalizeStateToken(raw.state);
  const normalizedBusyState =
    state === undefined &&
    isCustomState(rawStateToken) &&
    BUSY_MULTIMODAL_STATES.has(rawStateToken)
      ? rawStateToken
      : undefined;
  const customBusy =
    isBusyMultimodalStateToken(raw.state) || job?.status === "running";
  const canRemove =
    state !== undefined &&
    !customBusy &&
    state !== "absent" &&
    raw.can_remove === true;

  return {
    id,
    name: asString(raw.name) ?? "",
    origin: raw.origin === "local_import" ? "local_import" : "remote",
    category: isCustomCategory(raw.category) ? raw.category : "other",
    format: asString(raw.format) ?? "",
    engine: asString(raw.engine) ?? "",
    ...(source !== undefined ? { source } : {}),
    ...(repoId !== undefined ? { repo_id: repoId } : {}),
    ...(localPath !== undefined ? { local_path: localPath } : {}),
    disk_bytes: asFiniteNumber(raw.disk_bytes) ?? 0,
    estimated_disk_bytes: asFiniteNumber(raw.estimated_disk_bytes) ?? 0,
    ...(estimatedPeakBytes !== undefined
      ? { estimated_peak_bytes: estimatedPeakBytes }
      : {}),
    ...(fileCount !== undefined ? { file_count: fileCount } : {}),
    state: state ?? normalizedBusyState ?? "absent",
    installed: raw.installed === true,
    can_remove: canRemove,
    ...(raw.deletes_files_on_remove !== undefined
      ? { deletes_files_on_remove: raw.deletes_files_on_remove === true }
      : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(job !== undefined ? { job } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

/**
 * Sanitizes a raw `multimodal-status` payload at the API boundary before it
 * enters TanStack Query cache so malformed `[null]`, primitive, or non-array
 * fields cannot crash downstream Local Models, budget, topology, or Voice UI.
 */
export function normalizeMultimodalStatus(
  raw: unknown,
): LocalMultimodalStatusView {
  if (!isPlainObject(raw)) {
    return {
      computer_id: "",
      online: false,
      available: false,
      engines: [],
      models: [],
      custom_models: [],
    };
  }

  const image = normalizeMultimodalImageStatus(raw.image);
  const video = normalizeMultimodalVideoStatus(raw.video);
  const ocr = normalizeMultimodalOcrStatus(raw.ocr);
  const arbiter = normalizeMultimodalArbiterStatus(raw.arbiter);
  const preDedupEngineRestrictions =
    collectPreDedupEngineInstallRestrictions(raw);
  const preDedupModelRestrictions =
    collectPreDedupModelDownloadRestrictions(raw);
  const { blockedTargetIds: blockedEngineIds, entries: normalizedEngines } =
    normalizeRankedEntries(raw.engines, normalizeMultimodalEngineEntry);
  const { blockedTargetIds: blockedModelIds, entries: normalizedModels } =
    normalizeRankedEntries(raw.models, normalizeMultimodalModelEntry);
  const engines = normalizedEngines.map((engine) => {
    const engineTargetId = trimMultimodalTargetId(engine.id);
    const blockUninstall =
      blockedEngineIds.has(engineTargetId) && engine.can_uninstall;
    const blockInstall =
      preDedupEngineRestrictions.blockedIds.has(engineTargetId);
    const forceUnsupported =
      preDedupEngineRestrictions.unsupportedIds.has(engineTargetId) &&
      engine.supported !== false;
    const existingReason =
      typeof engine.unsupported_reason === "string"
        ? trimMultimodalToken(engine.unsupported_reason)
        : "";
    const fallbackReason =
      existingReason.length === 0 && blockInstall
        ? preDedupEngineRestrictions.unsupportedReason.get(engineTargetId)
        : undefined;

    if (
      !blockUninstall &&
      !(blockInstall && engine.can_install) &&
      !forceUnsupported &&
      fallbackReason === undefined
    ) {
      return engine;
    }

    return {
      ...engine,
      ...(blockUninstall ? { can_uninstall: false } : {}),
      ...(blockInstall ? { can_install: false } : {}),
      ...(forceUnsupported ? { supported: false } : {}),
      ...(fallbackReason !== undefined
        ? { unsupported_reason: fallbackReason }
        : {}),
    };
  });
  const models = normalizedModels.map((model) => {
    const modelTargetId = trimMultimodalTargetId(model.id);
    const sameKey = multimodalModelDedupKey(model.engine, model.id);
    const blockRemove = blockedModelIds.has(modelTargetId) && model.can_remove;
    const blockSameKeyDownload =
      preDedupModelRestrictions.sameKeyBlocked.has(sameKey);
    const forceUnsupported =
      preDedupModelRestrictions.sameKeyUnsupported.has(sameKey) &&
      model.supported !== false;
    const existingReason =
      typeof model.unsupported_reason === "string"
        ? trimMultimodalToken(model.unsupported_reason)
        : "";
    const fallbackReason =
      existingReason.length === 0 && blockSameKeyDownload
        ? preDedupModelRestrictions.sameKeyUnsupportedReason.get(sameKey)
        : undefined;

    if (
      !blockRemove &&
      !(blockSameKeyDownload && model.can_download) &&
      !forceUnsupported &&
      fallbackReason === undefined
    ) {
      return model;
    }

    return {
      ...model,
      ...(blockRemove ? { can_remove: false } : {}),
      ...(blockSameKeyDownload ? { can_download: false } : {}),
      ...(forceUnsupported ? { supported: false } : {}),
      ...(fallbackReason !== undefined
        ? { unsupported_reason: fallbackReason }
        : {}),
    };
  });
  const modelsAlreadyRestrictedTargetIds = new Set<string>();
  for (const model of models) {
    if (
      model.can_download === false ||
      model.supported === false ||
      isBusyMultimodalRow(model)
    ) {
      modelsAlreadyRestrictedTargetIds.add(trimMultimodalTargetId(model.id));
    }
  }
  const carriedDownloadBlockedIds: string[] = [];
  const carriedDownloadBlockedReasons: Record<string, string> = {};
  for (const targetId of preDedupModelRestrictions.targetBlockedIds) {
    if (modelsAlreadyRestrictedTargetIds.has(targetId)) continue;
    carriedDownloadBlockedIds.push(targetId);
    const reason =
      preDedupModelRestrictions.targetUnsupportedReason.get(targetId);
    if (reason) {
      carriedDownloadBlockedReasons[targetId] = reason;
    }
  }
  const customModels = Array.isArray(raw.custom_models)
    ? raw.custom_models
        .map(normalizeCustomModel)
        .filter((item): item is LocalCustomModelView => item !== undefined)
    : [];

  const normalized: LocalMultimodalStatusView &
    NormalizedMultimodalDownloadRestrictions & {
      host?: NormalizedMultimodalHost | null;
      jobs?: LocalMultimodalJobStatus[];
    } = {
    computer_id: asString(raw.computer_id) ?? "",
    online: raw.online === true,
    available: raw.available === true,
    ...(raw.management_available !== undefined
      ? { management_available: raw.management_available === true }
      : {}),
    ...(raw.platform_supported !== undefined
      ? { platform_supported: raw.platform_supported === true }
      : {}),
    ...(image !== undefined ? { image } : {}),
    ...(video !== undefined ? { video } : {}),
    ...(ocr !== undefined ? { ocr } : {}),
    ...(arbiter !== undefined ? { arbiter } : {}),
    engines,
    models,
    custom_models: customModels,
    ...(carriedDownloadBlockedIds.length > 0
      ? { download_blocked_model_ids: carriedDownloadBlockedIds }
      : {}),
    ...(Object.keys(carriedDownloadBlockedReasons).length > 0
      ? { download_blocked_model_reasons: carriedDownloadBlockedReasons }
      : {}),
  };

  if (Object.prototype.hasOwnProperty.call(raw, "jobs")) {
    normalized.jobs = Array.isArray(raw.jobs)
      ? raw.jobs
          .map(normalizeMultimodalJob)
          .filter(
            (item): item is LocalMultimodalJobStatus => item !== undefined,
          )
      : [];
  }
  if (Object.prototype.hasOwnProperty.call(raw, "host")) {
    normalized.host = normalizeMultimodalHost(raw.host);
  }

  return normalized;
}

export function normalizeMultimodalActionResponse(
  raw: unknown,
): LocalMultimodalActionResponse {
  if (!isPlainObject(raw)) {
    return {
      accepted: false,
      status: normalizeMultimodalStatus(undefined),
    };
  }
  return {
    accepted: raw.accepted === true,
    status: normalizeMultimodalStatus(raw.status),
  };
}

export function hasActiveMultimodalJob(
  status: LocalMultimodalStatusView | undefined,
): boolean {
  if (!isPlainObject(status) || status.available !== true) return false;
  const engines = Array.isArray(status.engines) ? status.engines : [];
  const engineBusy = engines.some(
    (eng) => isPlainObject(eng) && isBusyMultimodalRow(eng),
  );
  if (engineBusy) return true;
  const models = Array.isArray(status.models) ? status.models : [];
  const modelBusy = models.some(
    (mdl) => isPlainObject(mdl) && isBusyMultimodalRow(mdl),
  );
  if (modelBusy) return true;
  const rawJobs = (status as { readonly jobs?: unknown }).jobs;
  if (Array.isArray(rawJobs)) {
    return rawJobs.some(
      (job) => isPlainObject(job) && job.status === "running",
    );
  }
  return false;
}

/**
 * Live local multimodal engine and 24 GiB unified-memory MemoryArbiter status
 * from an online owned Local Computer. Polls faster while an engine install or
 * model download is running.
 */
export function localMultimodalStatusQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) =>
      normalizeMultimodalStatus(
        await teamHubData(
          client.api.GET(localMultimodalStatusPath, {
            params: { path: { computerId, tenantId } },
            signal,
          }),
        ),
      ),
    queryKey: localMultimodalStatusQueryKey(tenantId, computerId),
    refetchInterval: (query) =>
      hasActiveMultimodalJob(query.state.data) ? 1_500 : 10_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 1_000,
  });
}

export function localMultimodalActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-multimodal-action", computerId] as const;
}

/** Installs/uninstalls a non-LLM engine or downloads/removes a non-LLM model. */
export async function actOnLocalComputerMultimodal(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: LocalMultimodalActionRequest,
): Promise<LocalMultimodalActionResponse> {
  return normalizeMultimodalActionResponse(
    await teamHubData(
      client.api.POST(localMultimodalActionPath, {
        body,
        params: { path: { computerId, tenantId } },
      }),
    ),
  );
}

/** Identifies pending memory/model refreshes for one Computer. */
export function localModelsRefreshMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-models-refresh", computerId] as const;
}

/** Asks the Computer to recheck free memory and report a fresh snapshot. */
export function refreshLocalComputerModels(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
) {
  return teamHubData(
    client.api.POST(localModelsPath, {
      params: { path: { computerId, tenantId } },
    }),
  );
}

/** Identifies pending actions of one Computer, so each row can show its own. */
export function localModelActionMutationKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "local-model-action", computerId] as const;
}

export interface LocalModelActionInput {
  action: LocalModelAction;
  deferUntilIdle?: boolean;
  force?: boolean;
  forceTerminate?: boolean;
  modelId: string;
  unloadFirst?: string[];
}

/** Asks the Computer to start an action; the outcome arrives as a new snapshot. */
export type HubSearchModality =
  | "all"
  | "llm"
  | "vlm"
  | "embedding"
  | "reranker"
  | "asr"
  | "tts"
  | "ocr"
  | "image"
  | "video";

export interface LocalModelsHubSearchQueryInput {
  readonly query: string;
  readonly hub: "all" | "huggingface" | "modelscope";
  readonly format:
    | "auto"
    | "compatible"
    | "gguf"
    | "mlx"
    | "omlx"
    | "onnx"
    | "sherpa-onnx"
    | "all";
  readonly modality?: HubSearchModality;
  readonly limit?: number;
}

export function localModelsHubSearchQueryKey(
  tenantId: string,
  computerId: string,
  input: LocalModelsHubSearchQueryInput,
) {
  return [
    ...localModelsQueryKey(tenantId, computerId),
    "hub-search",
    input.hub,
    input.format,
    input.modality ?? "all",
    input.query,
    input.limit ?? 20,
  ] as const;
}

export function localModelsHubSearchQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  input: LocalModelsHubSearchQueryInput,
) {
  return queryOptions({
    queryFn: async ({ signal }) =>
      normalizeHubSearchResponse(
        await teamHubData(
          client.api.GET(localModelsHubSearchPath, {
            params: {
              path: { computerId, tenantId },
              query: {
                q: input.query,
                hub: input.hub,
                format: input.format,
                ...(input.modality && input.modality !== "all"
                  ? { modality: input.modality }
                  : {}),
                limit: input.limit ?? 20,
              },
            },
            signal,
          }),
        ),
        computerId,
      ),
    queryKey: localModelsHubSearchQueryKey(tenantId, computerId, input),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });
}

export function actOnLocalComputerModel(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  {
    action,
    deferUntilIdle,
    force,
    forceTerminate,
    modelId,
    unloadFirst,
  }: LocalModelActionInput,
) {
  const body: LocalModelActionRequest = {
    action,
    ...(unloadFirst?.length ? { unload_first: unloadFirst } : {}),
    ...(force ? { force: true } : {}),
    ...(deferUntilIdle ? { defer_until_idle: true } : {}),
    ...(forceTerminate ? { force_terminate: true } : {}),
  };
  return teamHubData(
    client.api.POST(localModelActionPath, {
      body,
      params: { path: { computerId, modelId, tenantId } },
    }),
  );
}
