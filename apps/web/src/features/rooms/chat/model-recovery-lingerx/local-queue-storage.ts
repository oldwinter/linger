import { isRecord } from "@linger/service-kit";

import type {
  TeamHubMessageDocumentReference,
  TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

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
  | "send_failed";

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

const EMPTY_SNAPSHOT: LocalQueueSnapshot = Object.freeze({
  items: [],
  pauseReason: null,
});

type LocalQueueListener = () => void;
const listenersByKey = new Map<string, Set<LocalQueueListener>>();
const memorySnapshots = new Map<string, LocalQueueSnapshot>();
const hydratedKeys = new Set<string>();

function resolveStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export function normalizeSideChatId(sideChatId?: string | null): string | null {
  if (typeof sideChatId !== "string") return null;
  const trimmed = sideChatId.trim();
  return trimmed.length > 0 ? trimmed : null;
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
  const set = listenersByKey.get(key);
  if (!set) return;
  for (const listener of set) {
    listener();
  }
}

function notifyAllKeys(): void {
  for (const set of listenersByKey.values()) {
    for (const listener of set) {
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
    typeof value.token === "string" &&
    value.token.length > 0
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
    value === "send_failed"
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
  const trimmedBody = value.body.trim();
  if (
    trimmedBody.length === 0 ||
    trimmedBody.length > LOCAL_QUEUE_MAX_ITEM_CHARS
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
    body: value.body.slice(0, LOCAL_QUEUE_MAX_ITEM_CHARS),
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
  if (raw.length > LOCAL_QUEUE_MAX_TOTAL_BYTES * 2) {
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

function safeRemoveKey(storage: Storage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Ignore restricted storage cleanup errors.
  }
}

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length * 2;
}

function persistSnapshot(
  scope: LocalQueueScope,
  key: string,
  snapshot: LocalQueueSnapshot,
): boolean {
  const storage = resolveStorage();
  if (!storage) return true;
  if (snapshot.items.length === 0) {
    safeRemoveKey(storage, key);
    return true;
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
    return false;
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
    return true;
  } catch {
    return false;
  }
}

function ensureHydrated(scope: LocalQueueScope): LocalQueueSnapshot {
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
 * Ensures stored local queues belong strictly to the active `(accountId, tenantId)`.
 * When the user switches accounts or tenants, all persisted local queues from
 * the previous owner are immediately purged to prevent cross-account leaks.
 */
export function reconcileLocalQueueOwner(
  accountId: string,
  tenantId: string,
): boolean {
  if (!accountId || !tenantId) return false;
  const storage = resolveStorage();
  if (!storage) return false;
  try {
    const raw = storage.getItem(LOCAL_QUEUE_OWNER_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      const sameOwner =
        isRecord(parsed) &&
        parsed.schemaVersion === LOCAL_QUEUE_SCHEMA_VERSION &&
        parsed.accountId === accountId &&
        parsed.tenantId === tenantId;
      if (!sameOwner) {
        clearAllLocalQueuedPrompts();
        storage.setItem(
          LOCAL_QUEUE_OWNER_KEY,
          JSON.stringify({
            accountId,
            schemaVersion: LOCAL_QUEUE_SCHEMA_VERSION,
            tenantId,
          }),
        );
        return true;
      }
      return false;
    }
    storage.setItem(
      LOCAL_QUEUE_OWNER_KEY,
      JSON.stringify({
        accountId,
        schemaVersion: LOCAL_QUEUE_SCHEMA_VERSION,
        tenantId,
      }),
    );
    return false;
  } catch {
    return false;
  }
}

export function getLocalQueueSnapshot(
  scope: LocalQueueScope,
): LocalQueueSnapshot {
  if (!scope.accountId || !scope.tenantId || !scope.roomId) {
    return EMPTY_SNAPSHOT;
  }
  return ensureHydrated(scope);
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
  | { readonly ok: false; readonly reason: "empty" | "limit_exceeded" } {
  reconcileLocalQueueOwner(scope.accountId, scope.tenantId);
  const trimmed = input.body.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty" };
  }
  if (trimmed.length > LOCAL_QUEUE_MAX_ITEM_CHARS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const key = localQueueStorageKey(scope);
  const current = ensureHydrated(scope);
  if (current.items.length >= LOCAL_QUEUE_MAX_ITEMS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const now = Date.now();
  const item: LocalQueuedPromptItem = {
    body: input.body,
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
  if (!persistSnapshot(scope, key, next)) {
    return { ok: false, reason: "limit_exceeded" };
  }
  memorySnapshots.set(key, next);
  notifyKey(key);
  return { item, ok: true };
}

export function updateLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
  nextBody: string,
): boolean {
  const trimmed = nextBody.trim();
  if (!trimmed || trimmed.length > LOCAL_QUEUE_MAX_ITEM_CHARS) return false;
  const key = localQueueStorageKey(scope);
  const current = ensureHydrated(scope);
  if (!current.items.some((item) => item.id === itemId)) return false;
  const now = Date.now();
  const next: LocalQueueSnapshot = {
    items: current.items.map((item) =>
      item.id === itemId ? { ...item, body: nextBody, updatedAt: now } : item,
    ),
    pauseReason: current.pauseReason,
  };
  if (!persistSnapshot(scope, key, next)) return false;
  memorySnapshots.set(key, next);
  notifyKey(key);
  return true;
}

export function removeLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
): LocalQueuedPromptItem | undefined {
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
  notifyKey(key);
  return removed;
}

export function setLocalQueuePauseReason(
  scope: LocalQueueScope,
  pauseReason: LocalQueuePauseReason | null,
): void {
  const key = localQueueStorageKey(scope);
  const current = ensureHydrated(scope);
  if (current.items.length === 0) {
    if (current.pauseReason !== null) {
      memorySnapshots.set(key, EMPTY_SNAPSHOT);
      persistSnapshot(scope, key, EMPTY_SNAPSHOT);
      notifyKey(key);
    }
    return;
  }
  if (current.pauseReason === pauseReason) return;
  const next: LocalQueueSnapshot = {
    items: current.items,
    pauseReason,
  };
  persistSnapshot(scope, key, next);
  memorySnapshots.set(key, next);
  notifyKey(key);
}

export function clearLocalQueueScope(scope: LocalQueueScope): void {
  const key = localQueueStorageKey(scope);
  const storage = resolveStorage();
  if (storage) {
    safeRemoveKey(storage, key);
  }
  hydratedKeys.add(key);
  memorySnapshots.set(key, EMPTY_SNAPSHOT);
  notifyKey(key);
}

/**
 * Purges every persisted and in-memory local queued prompt across all rooms
 * and side chats. Invoked automatically on logout (`clearLocalAuthenticatedStorage`)
 * and on account/tenant switches (`reconcileLocalQueueOwner`).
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
  hydratedKeys.clear();
  notifyAllKeys();
}

/**
 * Test helper: resets in-memory hydration cache without touching `localStorage`
 * so unit tests can simulate a full browser page reload deterministically.
 */
export function resetLocalQueueMemoryForReloadTest(): void {
  memorySnapshots.clear();
  hydratedKeys.clear();
  notifyAllKeys();
}
