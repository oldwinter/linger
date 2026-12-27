import {
  findRuntimeModelMatch,
  normalizeDshModelId,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";

import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { createPreferenceStorage } from "@/lib/preference-storage";

import type { LocalComputer } from "./agent-move-target";

export const AGENT_MODEL_REASONING_EFFORT_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.agentModelReasoningEffort;

export const MAX_REMEMBERED_EFFORT_ENTRIES = 64;

const AGENT_MODEL_REASONING_EFFORT_CHANGED =
  "lingerx:agent-model-effort-changed";

const storage = createPreferenceStorage(() => window.localStorage);

interface StoredEffortEnvelope {
  readonly v: 1;
  readonly entries: readonly (readonly [string, string])[];
}

function agentStorageKey(tenantId: string, agentId: string): string {
  return `${AGENT_MODEL_REASONING_EFFORT_PREFIX}${tenantId}:${agentId}`;
}

/**
 * Canonicalizes a model identifier per runtime so equivalent aliases (e.g.
 * local Pi library forms or DeepSeek Harness JSON pairs / legacy aliases) share
 * one remembered reasoning effort slot.
 */
export function canonicalizeReasoningEffortModelId(
  runtimeType: TeamHubLocalRuntimeType,
  modelId: string,
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  if (runtimeType === "pi") {
    return normalizeLocalPiModel(trimmed) || trimmed;
  }
  if (runtimeType === "dsh") {
    return normalizeDshModelId(trimmed) || trimmed;
  }
  return trimmed;
}

export function reasoningEffortEntryKey(
  runtimeType: TeamHubLocalRuntimeType,
  modelId: string,
): string {
  const canonical = canonicalizeReasoningEffortModelId(runtimeType, modelId);
  return canonical ? `${runtimeType}::${canonical}` : "";
}

function parseStoredLruMap(
  raw: string | null,
): Map<string, TeamHubAgentReasoningEffort> {
  const map = new Map<string, TeamHubAgentReasoningEffort>();
  if (!raw) return map;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return map;
    const candidate = parsed as Partial<StoredEffortEnvelope>;
    if (candidate.v !== 1 || !Array.isArray(candidate.entries)) return map;
    for (const item of candidate.entries) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, value] = item as [unknown, unknown];
      if (
        typeof key !== "string" ||
        !key.includes("::") ||
        typeof value !== "string"
      ) {
        continue;
      }
      const trimmedValue = value.trim();
      if (!trimmedValue) continue;
      map.delete(key);
      map.set(key, trimmedValue);
    }
    while (map.size > MAX_REMEMBERED_EFFORT_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  } catch {
    return new Map<string, TeamHubAgentReasoningEffort>();
  }
  return map;
}

function serializeLruMap(
  map: ReadonlyMap<string, TeamHubAgentReasoningEffort>,
): string | null {
  if (map.size === 0) return null;
  const payload: StoredEffortEnvelope = {
    v: 1,
    entries: Array.from(map.entries()),
  };
  return JSON.stringify(payload);
}

/**
 * Reads the remembered reasoning effort for one `(tenant, agent, runtime, model)`.
 * Never writes to storage on read so opening pickers or dialogs stays side-effect free.
 */
export function getRememberedAgentModelReasoningEffort({
  agentId,
  modelId,
  runtimeType,
  tenantId,
}: {
  readonly agentId: string;
  readonly modelId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly tenantId: string;
}): TeamHubAgentReasoningEffort | undefined {
  if (!tenantId || !agentId || !runtimeType || !modelId.trim()) {
    return undefined;
  }
  const entryKey = reasoningEffortEntryKey(runtimeType, modelId);
  if (!entryKey) return undefined;
  const map = parseStoredLruMap(
    storage.read(agentStorageKey(tenantId, agentId)),
  );
  return map.get(entryKey);
}

/**
 * Records a confirmed reasoning effort for one `(tenant, agent, runtime, model)`
 * inside a bounded 64-entry LRU map. Call ONLY after a server PATCH succeeds.
 */
export function rememberAgentModelReasoningEffort({
  agentId,
  effort,
  modelId,
  runtimeType,
  tenantId,
}: {
  readonly agentId: string;
  readonly effort: TeamHubAgentReasoningEffort;
  readonly modelId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly tenantId: string;
}): boolean {
  const trimmedEffort = effort.trim();
  if (
    !tenantId ||
    !agentId ||
    !runtimeType ||
    !modelId.trim() ||
    !trimmedEffort
  ) {
    return false;
  }
  const entryKey = reasoningEffortEntryKey(runtimeType, modelId);
  if (!entryKey) return false;

  const key = agentStorageKey(tenantId, agentId);
  const map = parseStoredLruMap(storage.read(key));
  map.delete(entryKey);
  map.set(entryKey, trimmedEffort);
  while (map.size > MAX_REMEMBERED_EFFORT_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  const ok = storage.write(key, serializeLruMap(map));
  notifyPreferenceChange(AGENT_MODEL_REASONING_EFFORT_CHANGED);
  return ok;
}

function resolveCatalogModelId(
  computers: readonly LocalComputer[] | undefined,
  computerId: string | undefined,
  runtimeType: TeamHubLocalRuntimeType,
  modelId: string,
): string | undefined {
  if (!computers || !computerId || !modelId.trim()) return undefined;
  const computer = computers.find((item) => item.computer_id === computerId);
  const runtime = computer?.runtimes?.find((item) => item.type === runtimeType);
  if (runtime?.status !== "ready" || !Array.isArray(runtime.models)) {
    return undefined;
  }
  return findRuntimeModelMatch(runtime.models, runtimeType, modelId)?.id;
}

function recordForModelAndCatalogMatch({
  agentId,
  computerId,
  computers,
  effort,
  modelId,
  runtimeType,
  tenantId,
}: {
  readonly agentId: string;
  readonly computerId?: string;
  readonly computers?: readonly LocalComputer[];
  readonly effort?: TeamHubAgentReasoningEffort;
  readonly modelId?: string;
  readonly runtimeType?: TeamHubLocalRuntimeType;
  readonly tenantId: string;
}): void {
  if (!runtimeType || !modelId?.trim() || !effort?.trim()) return;
  rememberAgentModelReasoningEffort({
    agentId,
    effort,
    modelId,
    runtimeType,
    tenantId,
  });
  const catalogId = resolveCatalogModelId(
    computers,
    computerId,
    runtimeType,
    modelId,
  );
  if (
    catalogId &&
    reasoningEffortEntryKey(runtimeType, catalogId) !==
      reasoningEffortEntryKey(runtimeType, modelId)
  ) {
    rememberAgentModelReasoningEffort({
      agentId,
      effort,
      modelId: catalogId,
      runtimeType,
      tenantId,
    });
  }
}

/**
 * Persists confirmed reasoning effort after an Agent runtime PATCH succeeds.
 * Also stashes the outgoing confirmed model's effort before switching away so
 * first-time `Model A -> Model B -> Model A` restores Model A immediately.
 */
export function rememberConfirmedAgentRuntimeTransition({
  computers,
  previousRegistration,
  tenantId,
  updated,
}: {
  readonly computers?: readonly LocalComputer[];
  readonly previousRegistration?: TeamHubTenantAgent;
  readonly tenantId: string;
  readonly updated: TeamHubTenantAgent;
}): void {
  const agentId = updated.actor.id;
  const nextPlacement = updated.runtime?.placement;
  const nextRuntimeType =
    nextPlacement?.type === "local" ? nextPlacement.runtime_type : undefined;
  const nextComputerId =
    nextPlacement?.type === "local" ? nextPlacement.computer_id : undefined;
  const nextModel = updated.runtime?.model;
  const nextEffort = updated.runtime?.reasoning_effort;

  if (previousRegistration && previousRegistration.actor.id === agentId) {
    const prevPlacement = previousRegistration.runtime?.placement;
    const prevRuntimeType =
      prevPlacement?.type === "local" ? prevPlacement.runtime_type : undefined;
    const prevComputerId =
      prevPlacement?.type === "local" ? prevPlacement.computer_id : undefined;
    const prevModel = previousRegistration.runtime?.model;
    const prevEffort = previousRegistration.runtime?.reasoning_effort;
    const switchedModel =
      prevRuntimeType !== nextRuntimeType ||
      (prevRuntimeType !== undefined &&
        prevModel !== undefined &&
        nextModel !== undefined &&
        reasoningEffortEntryKey(prevRuntimeType, prevModel) !==
          reasoningEffortEntryKey(prevRuntimeType, nextModel));
    if (switchedModel) {
      recordForModelAndCatalogMatch({
        agentId,
        computerId: prevComputerId,
        computers,
        effort: prevEffort,
        modelId: prevModel,
        runtimeType: prevRuntimeType,
        tenantId,
      });
    }
  }

  recordForModelAndCatalogMatch({
    agentId,
    computerId: nextComputerId,
    computers,
    effort: nextEffort,
    modelId: nextModel,
    runtimeType: nextRuntimeType,
    tenantId,
  });
}

export function hasRememberedAgentModelReasoningEfforts(): boolean {
  return storage.hasAny(AGENT_MODEL_REASONING_EFFORT_PREFIX);
}

export function clearRememberedAgentModelReasoningEfforts(): void {
  storage.clear(AGENT_MODEL_REASONING_EFFORT_PREFIX);
  notifyPreferenceChange(AGENT_MODEL_REASONING_EFFORT_CHANGED);
}

export function subscribeRememberedAgentModelReasoningEfforts(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(
    AGENT_MODEL_REASONING_EFFORT_CHANGED,
    listener,
  );
}
