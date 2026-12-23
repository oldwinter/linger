import { isRecord } from "@linger/service-kit";

import type {
  TeamHubMessageDocumentReference,
  TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import { clearAllModelRecoveryTurnState } from "./model-recovery-turn-store";

export const LOCAL_QUEUE_STORAGE_PREFIX = "linger.local-queued-prompts.v1:";
export const LOCAL_QUEUE_OWNER_KEY = "linger.local-queued-prompts-owner.v1";
export const LOCAL_QUEUE_SCHEMA_VERSION = 1;
export const LOCAL_QUEUE_MAX_ITEMS = 20;
export const LOCAL_QUEUE_MAX_ITEM_CHARS = 16_000;
export const LOCAL_QUEUE_MAX_TOTAL_BYTES = 64_000;

export interface LocalQueueScope {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly sideChatId?: string | null;
}

export type LocalQueuePauseReason =
  | "reply_failed"
  | "restored_after_reload"
  | "send_failed"
  | "high_risk_blocked";

export type LocalQueueWriteErrorReason =
  | "empty"
  | "invalid_scope"
  | "limit_exceeded"
  | "storage_error";

export interface LocalQueuedPromptItem {
  readonly id: string;
  readonly body: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly mentions: readonly TeamHubActorRef[];
  readonly mentionTokens?: Readonly<Record<string, string>>;
  readonly documentReferences: readonly TeamHubMessageDocumentReference[];
  readonly skillReferences: readonly TeamHubMessageSkillReference[];
}

export interface PersistedLocalQueueRecord {
  readonly schemaVersion: typeof LOCAL_QUEUE_SCHEMA_VERSION;
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly sideChatId: string | null;
  readonly pausedReason: LocalQueuePauseReason | null;
  readonly items: readonly LocalQueuedPromptItem[];
}

export interface LocalQueueSnapshot {
  readonly items: readonly LocalQueuedPromptItem[];
  readonly pauseReason: LocalQueuePauseReason | null;
}

export interface TrackedDispatchedTurn {
  readonly baselineRunId: string | null;
  readonly baselineRunRevision: number;
  readonly committedMessageId: string | null;
  readonly dispatchedAtMs: number;
  readonly observedWorking: boolean;
}

/**
 * Per-scope runtime gating state kept outside the React tree so route switches
 * and remounts preserve unsaved inline edits, in-flight dispatch tracking, and
 * re-confirmation pause invariants. Cleared on logout and account/tenant switch.
 */
export interface LocalQueueRuntimeState {
  readonly acknowledgedRunKey: string | null;
  readonly editingDraft: string;
  readonly editingItemId: string | null;
  readonly inFlightItemId: string | null;
  readonly inFlightTrackingKey: string | null;
  readonly trackedDispatchedTurn: TrackedDispatchedTurn | null;
}

const EMPTY_SNAPSHOT: LocalQueueSnapshot = Object.freeze({
  items: [],
  pauseReason: null,
});

const EMPTY_RUNTIME_STATE: LocalQueueRuntimeState = Object.freeze({
  acknowledgedRunKey: null,
  editingDraft: "",
  editingItemId: null,
  inFlightItemId: null,
  inFlightTrackingKey: null,
  trackedDispatchedTurn: null,
});

type LocalQueueListener = () => void;
const listenersByKey = new Map<string, Set<LocalQueueListener>>();
const memorySnapshots = new Map<string, LocalQueueSnapshot>();
const runtimeStateByKey = new Map<string, LocalQueueRuntimeState>();
const hydratedKeys = new Set<string>();
let activeMemoryOwner: {
  readonly accountId: string;
  readonly tenantId: string;
} | null = null;

function resolveStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export function isValidLocalQueueScope(scope: LocalQueueScope): boolean {
  return Boolean(
    scope.accountId.trim() && scope.tenantId.trim() && scope.roomId.trim(),
  );
}

export function normalizeSideChatId(sideChatId?: string | null): string | null {
  if (typeof sideChatId !== "string") return null;
  const trimmed = sideChatId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeQueuedBody(body: string): string {
  return body.trim();
}

export function localQueueStorageKey(scope: LocalQueueScope): string {
  const sideChat = normalizeSideChatId(scope.sideChatId) ?? "main";
  return `${LOCAL_QUEUE_STORAGE_PREFIX}${[
    scope.accountId,
    scope.tenantId,
    scope.roomId,
    sideChat,
  ]
    .map(encodeURIComponent)
    .join(":")}`;
}

function notifyKey(key: string): void {
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function notifyAllKeys(): void {
  for (const listeners of listenersByKey.values()) {
    for (const listener of listeners) {
      listener();
    }
  }
}

function isActorRef(value: unknown): value is TeamHubActorRef {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.display_name === "string" &&
    (value.kind === "agent" || value.kind === "human") &&
    typeof value.tenant_id === "string"
  );
}

function isDocumentRef(
  value: unknown,
): value is TeamHubMessageDocumentReference {
  return (
    isRecord(value) &&
    typeof value.documentId === "string" &&
    value.documentId.length > 0 &&
    typeof value.token === "string"
  );
}

function isSkillRef(value: unknown): value is TeamHubMessageSkillReference {
  return (
    isRecord(value) &&
    typeof value.skillId === "string" &&
    value.skillId.length > 0 &&
    typeof value.manifestVersion === "string" &&
    typeof value.target === "string" &&
    typeof value.token === "string"
  );
}

function parseMentionTokens(
  value: unknown,
): Readonly<Record<string, string>> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] =>
      typeof entry[0] === "string" &&
      entry[0].length > 0 &&
      typeof entry[1] === "string" &&
      entry[1].startsWith("@") &&
      entry[1].length > 1 &&
      entry[1].length <= 256,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function parsePauseReason(value: unknown): LocalQueuePauseReason | null {
  if (
    value === "reply_failed" ||
    value === "restored_after_reload" ||
    value === "send_failed" ||
    value === "high_risk_blocked"
  ) {
    return value;
  }
  return null;
}

function parseItem(value: unknown): LocalQueuedPromptItem | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    value.id.trim().length === 0 ||
    value.id.length > 128
  ) {
    return null;
  }
  if (typeof value.body !== "string") return null;
  const normalizedBody = normalizeQueuedBody(value.body);
  if (
    normalizedBody.length === 0 ||
    normalizedBody.length > LOCAL_QUEUE_MAX_ITEM_CHARS
  ) {
    return null;
  }
  const createdAt =
    typeof value.createdAt === "number" && Number.isFinite(value.createdAt)
      ? value.createdAt
      : Date.now();
  const updatedAt =
    typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)
      ? value.updatedAt
      : createdAt;
  const mentionTokens = parseMentionTokens(value.mentionTokens);
  return {
    body: normalizedBody,
    createdAt,
    documentReferences: Array.isArray(value.documentReferences)
      ? value.documentReferences.filter(isDocumentRef).slice(0, 32)
      : [],
    id: value.id,
    ...(mentionTokens ? { mentionTokens } : {}),
    mentions: Array.isArray(value.mentions)
      ? value.mentions.filter(isActorRef).slice(0, 32)
      : [],
    skillReferences: Array.isArray(value.skillReferences)
      ? value.skillReferences.filter(isSkillRef).slice(0, 16)
      : [],
    updatedAt,
  };
}

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length * 2;
}

function safeRemoveKey(storage: Storage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Ignore restricted storage cleanup errors.
  }
}

function readPersistedSnapshot(
  scope: LocalQueueScope,
  key: string,
): LocalQueueSnapshot {
  const storage = resolveStorage();
  if (!storage) return EMPTY_SNAPSHOT;
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return EMPTY_SNAPSHOT;
  }
  if (!raw) return EMPTY_SNAPSHOT;
  // Enforce the exact same 64,000 UTF-8 byte ceiling on read and write.
  if (utf8ByteLength(raw) > LOCAL_QUEUE_MAX_TOTAL_BYTES) {
    safeRemoveKey(storage, key);
    return EMPTY_SNAPSHOT;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== LOCAL_QUEUE_SCHEMA_VERSION ||
      parsed.accountId !== scope.accountId ||
      parsed.tenantId !== scope.tenantId ||
      parsed.roomId !== scope.roomId ||
      normalizeSideChatId(
        typeof parsed.sideChatId === "string" ? parsed.sideChatId : null,
      ) !== normalizeSideChatId(scope.sideChatId) ||
      !Array.isArray(parsed.items)
    ) {
      safeRemoveKey(storage, key);
      return EMPTY_SNAPSHOT;
    }

    const items: LocalQueuedPromptItem[] = [];
    const seenIds = new Set<string>();
    for (const rawItem of parsed.items) {
      if (items.length >= LOCAL_QUEUE_MAX_ITEMS) break;
      const item = parseItem(rawItem);
      if (!item || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }

    if (items.length === 0) {
      safeRemoveKey(storage, key);
      return EMPTY_SNAPSHOT;
    }

    // Reload-safe invariant: any non-empty queue restored from storage MUST
    // start in a paused state so a page refresh or desktop restart NEVER
    // blind-sends queued prompts without explicit confirmation.
    const persistedReason = parsePauseReason(parsed.pausedReason);
    return {
      items,
      pauseReason: persistedReason ?? "restored_after_reload",
    };
  } catch {
    safeRemoveKey(storage, key);
    return EMPTY_SNAPSHOT;
  }
}

function persistSnapshot(
  scope: LocalQueueScope,
  key: string,
  snapshot: LocalQueueSnapshot,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "limit_exceeded" | "storage_error";
    } {
  const storage = resolveStorage();
  if (!storage) {
    return { ok: false, reason: "storage_error" };
  }
  if (snapshot.items.length === 0) {
    try {
      storage.removeItem(key);
      return { ok: true };
    } catch {
      return { ok: false, reason: "storage_error" };
    }
  }
  const record: PersistedLocalQueueRecord = {
    accountId: scope.accountId,
    items: snapshot.items.slice(0, LOCAL_QUEUE_MAX_ITEMS),
    pausedReason: snapshot.pauseReason,
    roomId: scope.roomId,
    schemaVersion: LOCAL_QUEUE_SCHEMA_VERSION,
    sideChatId: normalizeSideChatId(scope.sideChatId),
    tenantId: scope.tenantId,
  };
  const serialized = JSON.stringify(record);
  if (utf8ByteLength(serialized) > LOCAL_QUEUE_MAX_TOTAL_BYTES) {
    return { ok: false, reason: "limit_exceeded" };
  }
  try {
    storage.setItem(key, serialized);
    storage.setItem(
      LOCAL_QUEUE_OWNER_KEY,
      JSON.stringify({
        accountId: scope.accountId,
        schemaVersion: LOCAL_QUEUE_SCHEMA_VERSION,
        tenantId: scope.tenantId,
      }),
    );
    activeMemoryOwner = {
      accountId: scope.accountId,
      tenantId: scope.tenantId,
    };
    return { ok: true };
  } catch {
    return { ok: false, reason: "storage_error" };
  }
}

function ensureHydrated(scope: LocalQueueScope): LocalQueueSnapshot {
  if (!isValidLocalQueueScope(scope)) {
    return EMPTY_SNAPSHOT;
  }
  const key = localQueueStorageKey(scope);
  if (hydratedKeys.has(key)) {
    return memorySnapshots.get(key) ?? EMPTY_SNAPSHOT;
  }
  hydratedKeys.add(key);
  const restored = readPersistedSnapshot(scope, key);
  memorySnapshots.set(key, restored);
  if (restored.items.length > 0) {
    persistSnapshot(scope, key, restored);
  }
  return restored;
}

/**
 * Ensures both in-memory and persisted local queues belong strictly to the
 * active `(accountId, tenantId)`. Purges all state on account/tenant switches
 * (even when storage is unavailable) and self-heals corrupt owner entries.
 */
export function reconcileLocalQueueOwner(
  accountId: string,
  tenantId: string,
): boolean {
  const cleanAccount = accountId.trim();
  const cleanTenant = tenantId.trim();
  if (!cleanAccount || !cleanTenant) return false;

  let purged = false;
  if (
    activeMemoryOwner &&
    (activeMemoryOwner.accountId !== cleanAccount ||
      activeMemoryOwner.tenantId !== cleanTenant)
  ) {
    clearAllLocalQueuedPrompts();
    purged = true;
  }

  const storage = resolveStorage();
  if (!storage) {
    activeMemoryOwner = { accountId: cleanAccount, tenantId: cleanTenant };
    return purged;
  }

  let raw: string | null;
  try {
    raw = storage.getItem(LOCAL_QUEUE_OWNER_KEY);
  } catch {
    activeMemoryOwner = { accountId: cleanAccount, tenantId: cleanTenant };
    return purged;
  }

  if (raw !== null) {
    let sameOwner: boolean;
    try {
      const parsed: unknown = JSON.parse(raw);
      sameOwner =
        isRecord(parsed) &&
        parsed.schemaVersion === LOCAL_QUEUE_SCHEMA_VERSION &&
        parsed.accountId === cleanAccount &&
        parsed.tenantId === cleanTenant;
    } catch {
      // Corrupt owner record: treat as mismatched and scrub everything.
      sameOwner = false;
    }
    if (!sameOwner) {
      clearAllLocalQueuedPrompts();
      purged = true;
    }
  }

  try {
    storage.setItem(
      LOCAL_QUEUE_OWNER_KEY,
      JSON.stringify({
        accountId: cleanAccount,
        schemaVersion: LOCAL_QUEUE_SCHEMA_VERSION,
        tenantId: cleanTenant,
      }),
    );
  } catch {
    // Ignore write failure in privacy-restricted browser contexts.
  }
  activeMemoryOwner = { accountId: cleanAccount, tenantId: cleanTenant };
  return purged;
}

export function getLocalQueueSnapshot(
  scope: LocalQueueScope,
): LocalQueueSnapshot {
  if (!isValidLocalQueueScope(scope)) {
    return EMPTY_SNAPSHOT;
  }
  return ensureHydrated(scope);
}

export function getLocalQueueRuntimeState(
  scope: LocalQueueScope,
): LocalQueueRuntimeState {
  if (!isValidLocalQueueScope(scope)) return EMPTY_RUNTIME_STATE;
  const key = localQueueStorageKey(scope);
  return runtimeStateByKey.get(key) ?? EMPTY_RUNTIME_STATE;
}

export function updateLocalQueueRuntimeState(
  scope: LocalQueueScope,
  updater: (current: LocalQueueRuntimeState) => LocalQueueRuntimeState,
): void {
  if (!isValidLocalQueueScope(scope)) return;
  const key = localQueueStorageKey(scope);
  const current = runtimeStateByKey.get(key) ?? EMPTY_RUNTIME_STATE;
  const next = updater(current);
  if (next === current) return;
  runtimeStateByKey.set(key, next);
  notifyKey(key);
}

export function subscribeLocalQueue(
  scope: LocalQueueScope,
  listener: LocalQueueListener,
): () => void {
  const key = localQueueStorageKey(scope);
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

function createQueuedPromptId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return `lq-${randomUuid}`;
  return `lq-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function enqueueLocalQueueItem(
  scope: LocalQueueScope,
  input: {
    readonly body: string;
    readonly documentReferences?: readonly TeamHubMessageDocumentReference[];
    readonly mentions?: readonly TeamHubActorRef[];
    readonly mentionTokens?: Readonly<Record<string, string>>;
    readonly skillReferences?: readonly TeamHubMessageSkillReference[];
  },
):
  | { readonly ok: true; readonly item: LocalQueuedPromptItem }
  | { readonly ok: false; readonly reason: LocalQueueWriteErrorReason } {
  if (!isValidLocalQueueScope(scope)) {
    return { ok: false, reason: "invalid_scope" };
  }
  reconcileLocalQueueOwner(scope.accountId, scope.tenantId);
  const normalizedBody = normalizeQueuedBody(input.body);
  if (!normalizedBody) {
    return { ok: false, reason: "empty" };
  }
  if (normalizedBody.length > LOCAL_QUEUE_MAX_ITEM_CHARS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const key = localQueueStorageKey(scope);
  const current = ensureHydrated(scope);
  if (current.items.length >= LOCAL_QUEUE_MAX_ITEMS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const now = Date.now();
  const item: LocalQueuedPromptItem = {
    body: normalizedBody,
    createdAt: now,
    documentReferences: input.documentReferences
      ? [...input.documentReferences]
      : [],
    id: createQueuedPromptId(),
    ...(input.mentionTokens && Object.keys(input.mentionTokens).length > 0
      ? { mentionTokens: { ...input.mentionTokens } }
      : {}),
    mentions: input.mentions ? [...input.mentions] : [],
    skillReferences: input.skillReferences ? [...input.skillReferences] : [],
    updatedAt: now,
  };
  const next: LocalQueueSnapshot = {
    items: [...current.items, item],
    pauseReason: current.pauseReason,
  };
  const persisted = persistSnapshot(scope, key, next);
  if (!persisted.ok) {
    return persisted;
  }
  memorySnapshots.set(key, next);
  notifyKey(key);
  return { item, ok: true };
}

export function updateLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
  nextBody: string,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: LocalQueueWriteErrorReason } {
  if (!isValidLocalQueueScope(scope)) {
    return { ok: false, reason: "invalid_scope" };
  }
  const normalizedBody = normalizeQueuedBody(nextBody);
  if (!normalizedBody) return { ok: false, reason: "empty" };
  if (normalizedBody.length > LOCAL_QUEUE_MAX_ITEM_CHARS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const key = localQueueStorageKey(scope);
  const current = ensureHydrated(scope);
  if (!current.items.some((item) => item.id === itemId)) {
    return { ok: false, reason: "empty" };
  }
  const now = Date.now();
  const next: LocalQueueSnapshot = {
    items: current.items.map((item) =>
      item.id === itemId
        ? { ...item, body: normalizedBody, updatedAt: now }
        : item,
    ),
    pauseReason: current.pauseReason,
  };
  const persisted = persistSnapshot(scope, key, next);
  if (!persisted.ok) return persisted;
  memorySnapshots.set(key, next);
  notifyKey(key);
  return { ok: true };
}

export function removeLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
): LocalQueuedPromptItem | undefined {
  if (!isValidLocalQueueScope(scope)) return undefined;
  const key = localQueueStorageKey(scope);
  const current = ensureHydrated(scope);
  const removed = current.items.find((item) => item.id === itemId);
  if (!removed) return undefined;
  const remaining = current.items.filter((item) => item.id !== itemId);
  const next: LocalQueueSnapshot =
    remaining.length === 0
      ? EMPTY_SNAPSHOT
      : { items: remaining, pauseReason: current.pauseReason };
  persistSnapshot(scope, key, next);
  memorySnapshots.set(key, next);
  const runtime = runtimeStateByKey.get(key);
  if (runtime && runtime.editingItemId === itemId) {
    runtimeStateByKey.set(key, {
      ...runtime,
      editingDraft: "",
      editingItemId: null,
    });
  }
  notifyKey(key);
  return removed;
}

export function setLocalQueuePauseReason(
  scope: LocalQueueScope,
  pauseReason: LocalQueuePauseReason | null,
): boolean {
  if (!isValidLocalQueueScope(scope)) return false;
  const key = localQueueStorageKey(scope);
  const current = ensureHydrated(scope);
  if (current.items.length === 0) {
    if (current.pauseReason !== null) {
      memorySnapshots.set(key, EMPTY_SNAPSHOT);
      persistSnapshot(scope, key, EMPTY_SNAPSHOT);
      notifyKey(key);
    }
    return true;
  }
  if (current.pauseReason === pauseReason) return true;
  const next: LocalQueueSnapshot = {
    items: current.items,
    pauseReason,
  };
  const persisted = persistSnapshot(scope, key, next);
  // Keep paused state in memory even on storage quota errors (fail-safe), but
  // never drop a pause on unpause failure without persisting.
  if (!persisted.ok && pauseReason === null) {
    return false;
  }
  memorySnapshots.set(key, next);
  notifyKey(key);
  return persisted.ok;
}

export function clearLocalQueueScope(scope: LocalQueueScope): void {
  if (!isValidLocalQueueScope(scope)) return;
  const key = localQueueStorageKey(scope);
  const storage = resolveStorage();
  if (storage) {
    safeRemoveKey(storage, key);
  }
  hydratedKeys.add(key);
  memorySnapshots.set(key, EMPTY_SNAPSHOT);
  runtimeStateByKey.delete(key);
  notifyKey(key);
}

/**
 * Purges every persisted and in-memory local queued prompt, runtime gating
 * state, and model recovery turn state across all rooms and side chats. Invoked
 * automatically on logout (`clearLocalAuthenticatedStorage`) and account/tenant
 * switches (`reconcileLocalQueueOwner`).
 */
export function clearAllLocalQueuedPrompts(): void {
  const storage = resolveStorage();
  if (storage) {
    try {
      for (let i = storage.length - 1; i >= 0; i -= 1) {
        const key = storage.key(i);
        if (
          key?.startsWith(LOCAL_QUEUE_STORAGE_PREFIX) ||
          key === LOCAL_QUEUE_OWNER_KEY
        ) {
          storage.removeItem(key);
        }
      }
    } catch {
      // Ignore restricted browser storage during logout scrubbing.
    }
  }
  memorySnapshots.clear();
  runtimeStateByKey.clear();
  hydratedKeys.clear();
  activeMemoryOwner = null;
  clearAllModelRecoveryTurnState();
  notifyAllKeys();
}

/**
 * Test helper: resets in-memory hydration cache without touching `localStorage`
 * so unit tests can simulate a full browser page reload deterministically.
 */
export function resetLocalQueueMemoryForReloadTest(): void {
  memorySnapshots.clear();
  runtimeStateByKey.clear();
  hydratedKeys.clear();
  activeMemoryOwner = null;
  clearAllModelRecoveryTurnState();
  notifyAllKeys();
}
