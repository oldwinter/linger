import { isRecord } from "@linger/service-kit";

import {
  composerDraftFormat,
  isQuotaExceededError,
  PERSIST_OK_EVICTED,
  PERSIST_QUOTA,
  persistRoomDraft,
  roomComposerDraftPrefix,
  roomComposerHistoryPrefix,
} from "./room-draft-storage";
export { MAX_STORED_DRAFTS_TOTAL } from "./room-draft-storage";
import {
  draftContextMessagesLimit,
  draftPrefixes,
  EMPTY_COMPOSER_DRAFT,
  emptyComposerDraft,
  isActorReference,
  isDocumentReference,
  isDraftContextMessage,
  isSkillReference,
  isVoiceDocumentSelection,
  normalizeComposerDraft,
  parseComposerDraft,
  parseMentionTokens,
  sanitizeDraftContextMessage,
  type RoomBlockQuote,
  type RoomComposerDocumentContext,
  type RoomComposerDocumentReference,
  type RoomComposerDraft,
  type RoomComposerHistoryEntry,
  type VoiceDocumentSelection,
} from "./room-draft-codec";

export {
  EMPTY_COMPOSER_DRAFT,
  isVoiceDocumentSelection,
  type RoomBlockQuote,
  type RoomComposerDocumentContext,
  type RoomComposerDocumentReference,
  type RoomComposerDraft,
  type RoomComposerHistoryEntry,
  type VoiceDocumentSelection,
};
const composerHistoryFormat = "linger-composer-history-v1";
const localQueuedPromptsPrefix = "linger.local-queued-prompts.v1:";
const localQueuedPromptsOwnerKey = "linger.local-queued-prompts-owner.v1";
let localQueueAuthEpoch = 0;
let localQueueMemoryResetter: (() => void) | null = null;
interface CommittedKeyEvent {
  readonly createdAt?: string;
  readonly idempotencyKey: string;
  readonly kind?: "committed" | "retry_started" | "retry_ended";
  readonly messageId?: string;
  readonly roomId: string;
}
const committedKeyListeners = new Set<(event: CommittedKeyEvent) => void>();
const composerHistoryLimit = 50;
// Pasted logs and documents stay out of history, so a scope holds at most
// about 100K characters and history cannot crowd drafts out of storage.
const composerHistoryEntryMaxLength = 2_000;
export const MAX_PERSISTED_DRAFT_BODY_CHARS = 100_000;

export interface RoomDraftScope {
  memoryOnly?: boolean;
  accountId: string;
  roomId: string;
  tenantId: string;
  threadId?: string;
}

export interface LocalQueuePresenceScope {
  readonly accountId: string;
  readonly roomId: string;
  readonly sideChatId?: string | null;
  readonly tenantId: string;
}

/**
 * Rooms marked `memory_excluded` or `/btw` side chats keep drafts strictly in
 * memory and never read from or write to browser storage.
 */
export function isMemoryOnlyRoom(
  room:
    | {
        readonly memory_excluded?: boolean;
        readonly side_chat_kind?: string | null;
      }
    | null
    | undefined,
): boolean {
  return room?.memory_excluded === true || room?.side_chat_kind === "btw";
}

export type DraftPersistenceState = "persisted" | "memory_only";

export type DraftStorageFailureReason =
  | "quota_exceeded"
  | "storage_unavailable";

export interface RoomComposerDraftMeta {
  readonly savedAt?: number;
  readonly persistenceState: DraftPersistenceState;
  readonly storageFailure?: DraftStorageFailureReason;
  readonly bodyTruncated: boolean;
}
interface DraftChange {
  scope: RoomDraftScope;
  key: string;
  hasText: boolean;
  persistenceState?: DraftPersistenceState;
}

type DraftListener = (change?: DraftChange) => void;
const draftListeners = new Set<DraftListener>();
// A failed write may leave a readable older draft. Keep the serialized
// replacement local to this tab until the next successful write or clear.
const privateDrafts = new Map<string, string>();
const pendingDrafts = new Map<string, string | null>();
const quotaFailedDrafts = new Set<string>();
const draftRecoveryResetters = new Set<() => void>();

export function registerDraftRecoveryResetter(
  resetter: () => void,
): () => void {
  draftRecoveryResetters.add(resetter);
  return () => {
    draftRecoveryResetters.delete(resetter);
  };
}

interface SubscribedDraftEntry {
  readonly draftKey: string;
  readonly listeners: Set<() => void>;
  readonly memoryOnly: boolean;
  snapshot: RoomComposerDraft;
}

const subscribedDraftEntries = new Map<string, SubscribedDraftEntry>();
let subscribedPersistentDraftCount = 0;
let draftMutationEpoch = 0;

interface SubscribedLocalQueueEntry {
  readonly includeOwnerMismatch: boolean;
  readonly listeners: Set<() => void>;
  readonly scope: LocalQueuePresenceScope;
  value: boolean;
}

const subscribedLocalQueueEntries = new Map<
  string,
  SubscribedLocalQueueEntry
>();
let localQueueMutationEpoch = 0;

function draftCacheKey(draftKey: string, memoryOnly: boolean): string {
  return `${memoryOnly ? "1" : "0"}\u0000${draftKey}`;
}

function localQueueCacheKey(
  storageKey: string,
  includeOwnerMismatch: boolean,
): string {
  return `${includeOwnerMismatch ? "1" : "0"}\u0000${storageKey}`;
}

function readCachedDraftByKey(
  key: string,
  memoryOnly: boolean,
): RoomComposerDraft {
  try {
    const stored = memoryOnly
      ? privateDrafts.get(key)
      : pendingDrafts.has(key)
        ? pendingDrafts.get(key)
        : resolveLocalStorage()?.getItem(key);
    return stored ? parseComposerDraft(stored) : EMPTY_COMPOSER_DRAFT;
  } catch {
    return EMPTY_COMPOSER_DRAFT;
  }
}

function notifyEntryListeners(listeners: ReadonlySet<() => void>): void {
  for (const listener of listeners) listener();
}

function onDraftStorageEvent(event: StorageEvent): void {
  if (event.key === null) {
    draftMutationEpoch += 1;
    for (const entry of subscribedDraftEntries.values()) {
      if (entry.memoryOnly) continue;
      entry.snapshot = readCachedDraftByKey(entry.draftKey, false);
      notifyEntryListeners(entry.listeners);
    }
    return;
  }
  if (!isRoomComposerDraftKey(event.key)) return;
  draftMutationEpoch += 1;
  const entry = subscribedDraftEntries.get(draftCacheKey(event.key, false));
  if (!entry) return;
  entry.snapshot = readCachedDraftByKey(entry.draftKey, false);
  notifyEntryListeners(entry.listeners);
}

function attachDraftStorageListener(): void {
  if (subscribedPersistentDraftCount === 0 && typeof window !== "undefined") {
    window.addEventListener("storage", onDraftStorageEvent);
  }
  subscribedPersistentDraftCount += 1;
}

function detachDraftStorageListener(): void {
  subscribedPersistentDraftCount = Math.max(
    0,
    subscribedPersistentDraftCount - 1,
  );
  if (subscribedPersistentDraftCount === 0 && typeof window !== "undefined") {
    window.removeEventListener("storage", onDraftStorageEvent);
  }
}

function onLocalQueueStorageEvent(event: StorageEvent): void {
  if (
    event.key === null ||
    event.key === localQueuedPromptsOwnerKey ||
    event.key.startsWith(localQueuedPromptsPrefix)
  ) {
    notifyLocalQueueStorageChanged(event.key ?? undefined);
  }
}

export interface RoomComposerDraftStore {
  getSnapshot: () => RoomComposerDraft;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Subscribed parsed-draft snapshot store keyed by `(scopeKey, memoryOnly)`.
 * Hydrates lazily once per mounted scope and avoids synchronous storage reads
 * or JSON parsing during streaming re-renders.
 */
export function createRoomComposerDraftStore(
  scope: RoomDraftScope,
): RoomComposerDraftStore {
  const draftKey = roomComposerDraftKey(scope);
  const memoryOnly = Boolean(scope.memoryOnly);
  const cacheKey = draftCacheKey(draftKey, memoryOnly);
  let initialSnapshot: RoomComposerDraft | undefined;
  let initialEpoch = -1;
  return {
    getSnapshot() {
      const shared = subscribedDraftEntries.get(cacheKey);
      if (shared) return shared.snapshot;
      if (
        initialSnapshot === undefined ||
        initialEpoch !== draftMutationEpoch
      ) {
        initialEpoch = draftMutationEpoch;
        initialSnapshot = readCachedDraftByKey(draftKey, memoryOnly);
      }
      return initialSnapshot;
    },
    subscribe(listener) {
      let entry = subscribedDraftEntries.get(cacheKey);
      if (!entry) {
        const snapshot =
          initialSnapshot !== undefined && initialEpoch === draftMutationEpoch
            ? initialSnapshot
            : readCachedDraftByKey(draftKey, memoryOnly);
        entry = {
          draftKey,
          listeners: new Set(),
          memoryOnly,
          snapshot,
        };
        subscribedDraftEntries.set(cacheKey, entry);
        if (!memoryOnly) attachDraftStorageListener();
      }
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) {
          subscribedDraftEntries.delete(cacheKey);
          if (!memoryOnly) detachDraftStorageListener();
        }
      };
    },
  };
}

/**
 * Refreshes active subscribed local-queue presence snapshots after in-tab
 * mutations, clears, identity switches, or cross-tab storage events.
 */
export function notifyLocalQueueStorageChanged(storageKey?: string): void {
  localQueueMutationEpoch += 1;
  if (storageKey === undefined || storageKey === localQueuedPromptsOwnerKey) {
    for (const entry of subscribedLocalQueueEntries.values()) {
      const next = hasStoredLocalQueue(entry.scope, entry.includeOwnerMismatch);
      if (next !== entry.value) {
        entry.value = next;
        notifyEntryListeners(entry.listeners);
      }
    }
    return;
  }
  for (const includeOwnerMismatch of [false, true]) {
    const entry = subscribedLocalQueueEntries.get(
      localQueueCacheKey(storageKey, includeOwnerMismatch),
    );
    if (!entry) continue;
    const next = hasStoredLocalQueue(entry.scope, entry.includeOwnerMismatch);
    if (next !== entry.value) {
      entry.value = next;
      notifyEntryListeners(entry.listeners);
    }
  }
}

export interface StoredLocalQueueStore {
  getSnapshot: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Subscribed boolean store for `hasStoredLocalQueue` so mounted streaming
 * composers avoid repeated synchronous localStorage reads and JSON parsing.
 */
export function createStoredLocalQueueStore(
  scope: LocalQueuePresenceScope,
  includeOwnerMismatch = true,
): StoredLocalQueueStore {
  const normalizedScope: LocalQueuePresenceScope = {
    accountId: scope.accountId,
    roomId: scope.roomId,
    sideChatId: scope.sideChatId ?? null,
    tenantId: scope.tenantId,
  };
  const storageKey = localQueueScopeStorageKey(normalizedScope);
  const cacheKey = localQueueCacheKey(storageKey, includeOwnerMismatch);
  let initialValue: boolean | undefined;
  let initialEpoch = -1;
  return {
    getSnapshot() {
      const shared = subscribedLocalQueueEntries.get(cacheKey);
      if (shared) return shared.value;
      if (
        initialValue === undefined ||
        initialEpoch !== localQueueMutationEpoch
      ) {
        initialEpoch = localQueueMutationEpoch;
        initialValue = hasStoredLocalQueue(
          normalizedScope,
          includeOwnerMismatch,
        );
      }
      return initialValue;
    },
    subscribe(listener) {
      let entry = subscribedLocalQueueEntries.get(cacheKey);
      if (!entry) {
        const value =
          initialValue !== undefined && initialEpoch === localQueueMutationEpoch
            ? initialValue
            : hasStoredLocalQueue(normalizedScope, includeOwnerMismatch);
        if (
          subscribedLocalQueueEntries.size === 0 &&
          typeof window !== "undefined"
        ) {
          window.addEventListener("storage", onLocalQueueStorageEvent);
        }
        entry = {
          includeOwnerMismatch,
          listeners: new Set(),
          scope: normalizedScope,
          value,
        };
        subscribedLocalQueueEntries.set(cacheKey, entry);
      }
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0) {
          subscribedLocalQueueEntries.delete(cacheKey);
          if (
            subscribedLocalQueueEntries.size === 0 &&
            typeof window !== "undefined"
          ) {
            window.removeEventListener("storage", onLocalQueueStorageEvent);
          }
        }
      };
    },
  };
}

/** Calls `listener` after any Room composer draft in this tab changes. */
export function subscribeRoomComposerDrafts(listener: DraftListener) {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}

function notifyDraftListeners(change?: DraftChange) {
  for (const listener of draftListeners) listener(change);
}

export function roomDraftPersistence(
  scope: RoomDraftScope,
): DraftPersistenceState {
  return scope.memoryOnly ||
    pendingDrafts.get(roomComposerDraftKey(scope)) != null
    ? "memory_only"
    : "persisted";
}

/**
 * Returns the storage failure reason for a persisted scope whose latest write
 * fell back to in-memory storage, or `null` for healthy persisted scopes and
 * intentional `memoryOnly` scopes.
 */
export function roomDraftStorageFailure(
  scope: RoomDraftScope,
): DraftStorageFailureReason | null {
  if (scope.memoryOnly) return null;
  const key = roomComposerDraftKey(scope);
  if (pendingDrafts.get(key) == null) return null;
  return quotaFailedDrafts.has(key) ? "quota_exceeded" : "storage_unavailable";
}

function readSerializedDraft(scope: RoomDraftScope) {
  const key = roomComposerDraftKey(scope);
  if (scope.memoryOnly) return privateDrafts.get(key);
  return pendingDrafts.has(key)
    ? pendingDrafts.get(key)
    : resolveLocalStorage()?.getItem(key);
}

export function readRoomComposerDraft(
  scope: RoomDraftScope,
): RoomComposerDraft {
  try {
    const stored = readSerializedDraft(scope);
    return stored ? parseComposerDraft(stored) : emptyComposerDraft();
  } catch {
    return emptyComposerDraft();
  }
}

export function readRoomComposerDraftMeta(
  scope: RoomDraftScope,
): RoomComposerDraftMeta {
  const storageFailure = roomDraftStorageFailure(scope);
  const base: RoomComposerDraftMeta = {
    bodyTruncated: false,
    persistenceState: roomDraftPersistence(scope),
    ...(storageFailure ? { storageFailure } : {}),
  };
  try {
    const stored = readSerializedDraft(scope);
    const candidate: unknown = stored ? JSON.parse(stored) : null;
    if (!isRecord(candidate) || candidate.format !== composerDraftFormat) {
      return base;
    }
    return {
      ...base,
      bodyTruncated: candidate.bodyTruncated === true,
      ...(typeof candidate.savedAt === "number" &&
      Number.isFinite(candidate.savedAt)
        ? { savedAt: candidate.savedAt }
        : {}),
    };
  } catch {
    return base;
  }
}

function clearPending(key: string) {
  pendingDrafts.delete(key);
  quotaFailedDrafts.delete(key);
}

function storeDraft(
  key: string,
  value: string | null,
  memoryOnly?: boolean,
): boolean {
  if (memoryOnly) {
    if (value === null) privateDrafts.delete(key);
    else privateDrafts.set(key, value);
    clearPending(key);
    return false;
  }
  try {
    const storage = window.localStorage;
    if (value === null) {
      storage.removeItem(key);
      clearPending(key);
      return false;
    }
    const code = persistRoomDraft(storage, key, value);
    if (code <= 0) {
      clearPending(key);
      return code === PERSIST_OK_EVICTED;
    }
    pendingDrafts.set(key, value);
    if (code === PERSIST_QUOTA) quotaFailedDrafts.add(key);
    else quotaFailedDrafts.delete(key);
    return false;
  } catch (error) {
    pendingDrafts.set(key, value);
    if (value !== null && isQuotaExceededError(error))
      quotaFailedDrafts.add(key);
    else quotaFailedDrafts.delete(key);
    return false;
  }
}

function refreshSubscribedPersistentDrafts(excludeKey?: string): void {
  draftMutationEpoch += 1;
  for (const entry of subscribedDraftEntries.values()) {
    if (entry.memoryOnly || entry.draftKey === excludeKey) continue;
    entry.snapshot = readCachedDraftByKey(entry.draftKey, false);
    notifyEntryListeners(entry.listeners);
  }
}

export function flushPendingRoomDrafts(): {
  flushed: number;
  remaining: number;
} {
  if (pendingDrafts.size === 0) {
    return { flushed: 0, remaining: 0 };
  }
  let flushed = 0;
  let evictedSiblingDrafts = false;
  for (const [key, value] of [...pendingDrafts.entries()]) {
    if (storeDraft(key, value)) evictedSiblingDrafts = true;
    if (!pendingDrafts.has(key)) {
      flushed += 1;
    }
  }
  if (evictedSiblingDrafts) {
    refreshSubscribedPersistentDrafts();
  }
  if (flushed > 0) {
    notifyDraftListeners();
  }
  return { flushed, remaining: pendingDrafts.size };
}

export function writeRoomComposerDraft(
  scope: RoomDraftScope,
  draft: RoomComposerDraft,
) {
  let change: DraftChange | undefined;
  let evictedSiblingDrafts = false;
  let updatedEntry: SubscribedDraftEntry | undefined;
  let writtenKey: string | undefined;
  try {
    if (typeof window === "undefined") return;
    const key = roomComposerDraftKey(scope);
    writtenKey = key;
    const memoryOnly = Boolean(scope.memoryOnly);
    const contextMessages = draft.contextMessages
      ?.filter(isDraftContextMessage)
      .slice(0, draftContextMessagesLimit)
      .map(sanitizeDraftContextMessage);
    let hasText = false;
    let nextSnapshot: RoomComposerDraft;
    if (
      !draft.body &&
      !draft.targetComputerId &&
      !draft.blockQuote &&
      draft.documentContexts.length === 0 &&
      !draft.voiceMaterials?.length &&
      !contextMessages?.length
    ) {
      evictedSiblingDrafts = storeDraft(key, null, memoryOnly);
      nextSnapshot = EMPTY_COMPOSER_DRAFT;
    } else {
      const truncated =
        !memoryOnly && draft.body.length > MAX_PERSISTED_DRAFT_BODY_CHARS;
      let persistedBody = draft.body;
      if (truncated) {
        let end = MAX_PERSISTED_DRAFT_BODY_CHARS;
        const prev = draft.body.charCodeAt(end - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
        persistedBody = draft.body.slice(0, end);
      }
      const {
        contextMessages: _discarded,
        inlineQuotes: saved,
        ...rest
      } = draft;
      const inlineQuotes = draftPrefixes(persistedBody, saved ?? []);
      void _discarded;
      const payload = {
        ...rest,
        ...(inlineQuotes.length ? { inlineQuotes } : {}),
        body: persistedBody,
        ...(truncated ? { bodyTruncated: true } : {}),
        ...(contextMessages?.length ? { contextMessages } : {}),
        format: composerDraftFormat,
        savedAt: Date.now(),
      };
      evictedSiblingDrafts = storeDraft(
        key,
        JSON.stringify(payload),
        memoryOnly,
      );
      hasText = Boolean(persistedBody.trim());
      nextSnapshot = normalizeComposerDraft(payload);
    }
    draftMutationEpoch += 1;
    const entry = subscribedDraftEntries.get(draftCacheKey(key, memoryOnly));
    if (entry) {
      entry.snapshot = nextSnapshot;
      updatedEntry = entry;
    }
    change = {
      hasText,
      key,
      persistenceState: roomDraftPersistence(scope),
      scope,
    };
  } catch {
    // The composer remains usable in memory when browser storage is unavailable.
  }
  if (updatedEntry) notifyEntryListeners(updatedEntry.listeners);
  if (evictedSiblingDrafts) {
    refreshSubscribedPersistentDrafts(writtenKey);
    notifyDraftListeners();
  }
  if (change) notifyDraftListeners(change);
}

function removeStorageMatching(predicate: (key: string) => boolean) {
  try {
    const storage = resolveLocalStorage();
    if (!storage) return;
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key && predicate(key)) storage.removeItem(key);
    }
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
}

export function clearRoomDrafts() {
  privateDrafts.clear();
  quotaFailedDrafts.clear();
  const draftKeys = new Set<string>(pendingDrafts.keys());
  const historyKeys: string[] = [];
  let storage: Storage | undefined;
  let storageAccessFailed = false;
  try {
    storage = resolveLocalStorage();
    if (storage) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key) continue;
        if (isRoomComposerDraftKey(key)) draftKeys.add(key);
        else if (key.startsWith(roomComposerHistoryPrefix))
          historyKeys.push(key);
      }
    }
  } catch {
    storageAccessFailed = true;
  }

  if (!storage) {
    if (storageAccessFailed) {
      for (const key of draftKeys) pendingDrafts.set(key, null);
    } else {
      pendingDrafts.clear();
    }
  } else {
    for (const key of draftKeys) {
      try {
        storage.removeItem(key);
        pendingDrafts.delete(key);
      } catch {
        pendingDrafts.set(key, null);
      }
    }
    for (const key of historyKeys) {
      try {
        storage.removeItem(key);
      } catch {
        // Storage can reject individual removals in restricted browser contexts.
      }
    }
  }

  for (const resetter of draftRecoveryResetters) {
    resetter();
  }
  draftMutationEpoch += 1;
  for (const entry of subscribedDraftEntries.values()) {
    entry.snapshot = EMPTY_COMPOSER_DRAFT;
    notifyEntryListeners(entry.listeners);
  }
  notifyDraftListeners();
}

/** Whether this browser holds a Room composer draft for any Account. */
export function hasRoomDrafts(): boolean {
  return draftStorageEntries().length > 0;
}

const authListeners = new Set<() => void>();
export function subscribeQueueAuth(listener: () => void) {
  authListeners.add(listener);
  return () => {
    authListeners.delete(listener);
  };
}
export const getLocalQueueAuthEpoch = (): number => localQueueAuthEpoch;
export const bumpLocalQueueAuthEpoch = (): number => {
  localQueueAuthEpoch += 1;
  notifyLocalQueueStorageChanged();
  for (const listener of authListeners) listener();
  return localQueueAuthEpoch;
};
export const registerLocalQueueResetter = (resetter: () => void): void => {
  localQueueMemoryResetter = resetter;
};

/**
 * Synchronously scrubs persisted local-queue keys, invalidates any in-flight
 * lazy enqueue imports via `localQueueAuthEpoch`, and resets in-memory queue
 * and recovery state when the lazy module is loaded.
 */
export function clearLocalQueuedPromptsStorage(): void {
  bumpLocalQueueAuthEpoch();
  removeStorageMatching(
    (key) =>
      key.startsWith(localQueuedPromptsPrefix) ||
      key === localQueuedPromptsOwnerKey,
  );
  localQueueMemoryResetter?.();
  notifyLocalQueueStorageChanged();
}

export function subscribeCommittedIdempotencyKeys(
  listener: (event: CommittedKeyEvent) => void,
): () => void {
  committedKeyListeners.add(listener);
  return () => {
    committedKeyListeners.delete(listener);
  };
}

export function notifyCommittedIdempotencyKey(event: CommittedKeyEvent): void {
  for (const listener of committedKeyListeners) listener(event);
}

export function localQueueScopeStorageKey(
  scope: LocalQueuePresenceScope,
): string {
  return roomScopeKey(localQueuedPromptsPrefix, {
    accountId: scope.accountId,
    roomId: scope.roomId,
    tenantId: scope.tenantId,
    threadId: scope.sideChatId?.trim() || "main",
  });
}

export function hasStoredLocalQueue(
  scope: LocalQueuePresenceScope,
  includeOwnerMismatch = true,
): boolean {
  if (!scope.accountId.trim() || !scope.tenantId.trim() || !scope.roomId.trim())
    return false;
  try {
    const storage = resolveLocalStorage();
    if (!storage) return false;
    const ownerRaw = storage.getItem(localQueuedPromptsOwnerKey);
    if (ownerRaw !== null) {
      try {
        const owner: unknown = JSON.parse(ownerRaw);
        if (
          !isRecord(owner) ||
          owner.accountId !== scope.accountId ||
          owner.tenantId !== scope.tenantId
        )
          return includeOwnerMismatch;
      } catch {
        return includeOwnerMismatch;
      }
    }
    const raw = storage.getItem(localQueueScopeStorageKey(scope));
    if (raw === null) return false;
    if (includeOwnerMismatch) return true;
    const data: unknown = JSON.parse(raw);
    return Boolean(
      isRecord(data) && Array.isArray(data.items) && data.items.length,
    );
  } catch {
    return false;
  }
}

/**
 * Enforces strict FIFO ordering whenever the client-held local queue is
 * non-empty: only explicit Steer (`deliveryMode === "steer"`) may cut ahead;
 * plain text joins the local queue, while attachments, document contexts, and
 * voice live turns are blocked until the queue resumes or clears.
 */
export function resolveQueuedSubmissionRoute(
  composition: {
    readonly deliveryMode?: string;
    readonly hasQuote?: boolean;
    readonly targetComputerId?: string;
    readonly documentContexts?: readonly unknown[];
    readonly files: readonly unknown[];
    readonly voiceLiveTurn?: unknown;
  },
  hasPendingLocalQueue: boolean,
  memoryOnly = false,
): "local_queue" | "block_mixed" | "direct_send" {
  if (memoryOnly) return "direct_send";
  if (composition.deliveryMode === "steer") return "direct_send";
  const textOnly =
    !composition.targetComputerId &&
    !composition.hasQuote &&
    !composition.files.length &&
    !composition.documentContexts?.length &&
    !composition.voiceLiveTurn;
  return hasPendingLocalQueue
    ? textOnly
      ? "local_queue"
      : "block_mixed"
    : composition.deliveryMode === "queue" && textOnly
      ? "local_queue"
      : "direct_send";
}

/** One snapshot of this tab's saved composer drafts, one entry per storage
 * key. Reading storage can fail in privacy-restricted contexts. */
export function draftStorageEntries(): [string, string][] {
  const entries: [string, string][] = [];
  try {
    const storage = resolveLocalStorage();
    for (let index = 0; storage && index < storage.length; index += 1) {
      const key = storage.key(index);
      if (!key || !isRoomComposerDraftKey(key) || pendingDrafts.has(key))
        continue;
      const value = storage.getItem(key);
      if (value !== null) entries.push([key, value]);
    }
  } catch {
    // Failed writes can still be recovered within this tab.
  }
  for (const [key, value] of pendingDrafts) {
    if (value !== null) entries.push([key, value]);
  }
  return entries;
}

/** Sent messages in this scope, oldest first. */
export function readRoomComposerHistory(
  scope: RoomDraftScope,
): RoomComposerHistoryEntry[] {
  if (scope.memoryOnly) return [];
  try {
    const stored = resolveLocalStorage()?.getItem(
      roomScopeKey(roomComposerHistoryPrefix, scope),
    );
    if (!stored) return [];
    const candidate: unknown = JSON.parse(stored);
    if (!isRecord(candidate) || candidate.format !== composerHistoryFormat) {
      return [];
    }
    return Array.isArray(candidate.entries)
      ? candidate.entries.flatMap((entry: unknown) => {
          if (!isRecord(entry) || typeof entry.body !== "string") return [];
          const mentionTokens = parseMentionTokens(entry.mentionTokens);
          return [
            {
              body: entry.body,
              documentReferences: Array.isArray(entry.documentReferences)
                ? entry.documentReferences.filter(isDocumentReference)
                : [],
              mentions: Array.isArray(entry.mentions)
                ? entry.mentions.filter(isActorReference)
                : [],
              ...(mentionTokens ? { mentionTokens } : {}),
              skillReferences: Array.isArray(entry.skillReferences)
                ? entry.skillReferences.filter(isSkillReference)
                : [],
            },
          ];
        })
      : [];
  } catch {
    return [];
  }
}

/**
 * The Rooms whose own composer or a thread composer holds text, from one
 * snapshot of draft storage. Another Account's or Tenant's drafts are outside
 * this list, whitespace alone is not text, and a key or value this code cannot
 * read simply names no Room.
 */
export function draftKeysByRoom(
  entries: Iterable<readonly [string, string]>,
  accountId: string | undefined,
  tenantId: string,
): Map<string, Set<string>> {
  const byRoom = new Map<string, Set<string>>();
  if (!accountId) return byRoom;
  const account = encodeURIComponent(accountId);
  const tenant = encodeURIComponent(tenantId);
  for (const [key, value] of entries) {
    try {
      if (!key.startsWith(roomComposerDraftPrefix)) continue;
      const [storedAccount, storedTenant, storedRoom] = key
        .slice(roomComposerDraftPrefix.length)
        .split(":");
      if (storedAccount !== account || storedTenant !== tenant || !storedRoom)
        continue;
      if (!parseComposerDraft(value).body.trim()) continue;
      const roomId = decodeURIComponent(storedRoom);
      const keys = byRoom.get(roomId) ?? new Set<string>();
      keys.add(key);
      byRoom.set(roomId, keys);
    } catch {
      // A malformed key or value names no readable draft.
    }
  }
  return byRoom;
}

/**
 * Records a sent message. Repeating the latest one, or a message longer than
 * history keeps, adds nothing.
 */
export function appendRoomComposerHistory(
  scope: RoomDraftScope,
  entry: RoomComposerHistoryEntry,
) {
  if (
    scope.memoryOnly ||
    !entry.body.trim() ||
    entry.body.length > composerHistoryEntryMaxLength
  ) {
    return;
  }
  const entries = readRoomComposerHistory(scope);
  if (entries.at(-1)?.body === entry.body) return;
  let kept = [...entries, entry].slice(-composerHistoryLimit);
  while (kept.length) {
    try {
      resolveLocalStorage()?.setItem(
        roomScopeKey(roomComposerHistoryPrefix, scope),
        JSON.stringify({ entries: kept, format: composerHistoryFormat }),
      );
      return;
    } catch {
      // A full storage quota drops the older half rather than the new
      // message; without browser storage the composer has no history.
      kept = kept.slice(Math.ceil(kept.length / 2));
    }
  }
}

export function isRoomComposerDraftKey(key: string) {
  return key.startsWith(roomComposerDraftPrefix);
}

export function roomComposerDraftKey(scope: RoomDraftScope) {
  return roomScopeKey(roomComposerDraftPrefix, scope);
}

function roomScopeKey(prefix: string, scope: RoomDraftScope) {
  const segments = [scope.accountId, scope.tenantId, scope.roomId];

  if (scope.threadId) {
    segments.push(scope.threadId);
  }

  return `${prefix}${segments.map(encodeURIComponent).join(":")}`;
}

function resolveLocalStorage() {
  return typeof window === "undefined" ? undefined : window.localStorage;
}
