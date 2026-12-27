import type {
  TeamHubMessageDocumentReference,
  TeamHubMessageSkillReference,
} from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { isRecord } from "@linger/service-kit";

const roomComposerDraftPrefix = "linger.room-composer-draft:";
const composerDraftFormat = "linger-composer-draft-v3";
const roomComposerHistoryPrefix = "linger.room-composer-history:";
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
const draftContextMessagesLimit = 10;
const draftContextMessageBodyMaxLength = 4_000;
export const MAX_PERSISTED_DRAFT_BODY_CHARS = 100_000;
export const MAX_STORED_DRAFTS_TOTAL = 60;
const QUOTA_EVICT_STALE_AGE_MS = 60_000;
const QUOTA_EVICT_COMBINED_CHARS = 16_384;
const QUOTA_EVICT_MIN_ENTRIES = 10;

export interface RoomDraftScope {
  memoryOnly?: boolean;
  accountId: string;
  roomId: string;
  tenantId: string;
  threadId?: string;
}

export interface RoomComposerDraft {
  targetComputerId?: string;
  inlineQuotes?: { messageId: string; text: string }[];
  blockQuote?: RoomBlockQuote;
  contextMessages?: TeamHubMessage[];
  voiceMaterials?: VoiceDocumentSelection[];
  documentContexts: RoomComposerDocumentContext[];
  body: string;
  documentReferences: RoomComposerDocumentReference[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  skillReferences: TeamHubMessageSkillReference[];
}

/** Local draft metadata. Only the quoted Markdown travels with the Message. */
export interface RoomBlockQuote {
  kind: "code" | "diagram" | "table";
  messageId: string;
  start: number;
  markdown: string;
}

/** A sent message the composer can bring back: its text and the references
 * it carried, without attachments, voice materials or Document contexts. */
export interface RoomComposerHistoryEntry {
  body: string;
  documentReferences: RoomComposerDocumentReference[];
  mentions: TeamHubActorRef[];
  mentionTokens?: Record<string, string>;
  skillReferences: TeamHubMessageSkillReference[];
}

/** An explicitly selected excerpt, not a verified Document anchor or read pin.
 * It comes from exactly one source: a Document (`documentId`) or a Message in
 * the same Room (`messageId`, with the author's name as `title`). A Document
 * material with an empty `quote` stands for the whole file. */
export interface VoiceDocumentSelection {
  id: string;
  documentId?: string;
  messageId?: string;
  title: string;
  quote: string;
  versionId?: string;
}

export interface RoomComposerDocumentContext {
  documentId: string;
  documentVersionId: string;
  filename: string;
  sourceRoomId: string;
  sourceRoomName: string;
  versionNumber: number;
}

export type RoomComposerDocumentReference =
  TeamHubMessageDocumentReference & {};

export type DraftPersistenceState = "persisted" | "memory_only";

export interface RoomComposerDraftMeta {
  readonly savedAt?: number;
  readonly persistenceState: DraftPersistenceState;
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
const memoryOnlyDraftKeys = new Set<string>();
const draftRecoveryResetters = new Set<() => void>();

export function registerDraftRecoveryResetter(
  resetter: () => void,
): () => void {
  draftRecoveryResetters.add(resetter);
  return () => {
    draftRecoveryResetters.delete(resetter);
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

export function readRoomComposerDraft(
  scope: RoomDraftScope,
): RoomComposerDraft {
  try {
    const key = roomComposerDraftKey(scope);
    const stored = scope.memoryOnly
      ? privateDrafts.get(key)
      : pendingDrafts.has(key)
        ? pendingDrafts.get(key)
        : resolveLocalStorage()?.getItem(key);
    return stored ? parseComposerDraft(stored) : emptyComposerDraft();
  } catch {
    return emptyComposerDraft();
  }
}

export function readRoomComposerDraftMeta(
  scope: RoomDraftScope,
): RoomComposerDraftMeta {
  const key = roomComposerDraftKey(scope);
  const persistenceState: DraftPersistenceState = scope.memoryOnly || memoryOnlyDraftKeys.has(key)
    ? "memory_only"
    : "persisted";
  try {
    const stored = scope.memoryOnly
      ? privateDrafts.get(key)
      : pendingDrafts.has(key)
        ? pendingDrafts.get(key)
        : resolveLocalStorage()?.getItem(key);
    if (!stored) {
      return { bodyTruncated: false, persistenceState };
    }
    const candidate: unknown = JSON.parse(stored);
    if (!isRecord(candidate) || candidate.format !== composerDraftFormat) {
      return { bodyTruncated: false, persistenceState };
    }
    const savedAt =
      typeof candidate.savedAt === "number" &&
      Number.isFinite(candidate.savedAt)
        ? candidate.savedAt
        : undefined;
    return {
      bodyTruncated: candidate.bodyTruncated === true,
      persistenceState,
      ...(savedAt !== undefined ? { savedAt } : {}),
    };
  } catch {
    return { bodyTruncated: false, persistenceState };
  }
}

function truncateDraftBody(body: string): {
  readonly body: string;
  readonly truncated: boolean;
} {
  if (body.length <= MAX_PERSISTED_DRAFT_BODY_CHARS) {
    return { body, truncated: false };
  }
  let end = MAX_PERSISTED_DRAFT_BODY_CHARS;
  const prevCodeUnit = body.charCodeAt(end - 1);
  if (prevCodeUnit >= 0xd800 && prevCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return { body: body.slice(0, end), truncated: true };
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; name?: unknown };
  return (
    candidate.name === "QuotaExceededError" ||
    candidate.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    candidate.code === 22 ||
    candidate.code === 1014
  );
}

interface StoredDraftCandidate {
  readonly corrupted: boolean;
  readonly key: string;
  readonly rawLength: number;
  readonly savedAt: number | undefined;
}

function inspectStoredOtherDrafts(
  storage: Storage,
  excludeKey: string,
): StoredDraftCandidate[] {
  const others: StoredDraftCandidate[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const candidateKey = storage.key(index);
    if (
      !candidateKey ||
      candidateKey === excludeKey ||
      !isRoomComposerDraftKey(candidateKey)
    ) {
      continue;
    }
    const raw = storage.getItem(candidateKey);
    if (raw === null) continue;
    let savedAt: number | undefined;
    let corrupted = false;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.format !== composerDraftFormat) {
        corrupted = true;
      } else if (
        typeof parsed.savedAt === "number" &&
        Number.isFinite(parsed.savedAt)
      ) {
        savedAt = parsed.savedAt;
      }
    } catch {
      corrupted = true;
    }
    others.push({
      corrupted,
      key: candidateKey,
      rawLength: raw.length,
      savedAt,
    });
  }
  others.sort((a, b) => {
    if (a.corrupted !== b.corrupted) return a.corrupted ? -1 : 1;
    const aTime = a.savedAt ?? 0;
    const bTime = b.savedAt ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    return b.rawLength - a.rawLength || (a.key < b.key ? -1 : 1);
  });
  return others;
}

function enforceDraftCountCap(storage: Storage, targetKey: string): void {
  try {
    if (storage.getItem(targetKey) !== null) return;
    const others = inspectStoredOtherDrafts(storage, targetKey);
    const excess = others.length - MAX_STORED_DRAFTS_TOTAL + 1;
    for (let i = 0; i < excess; i += 1) {
      const victim = others[i];
      if (!victim) break;
      try {
        storage.removeItem(victim.key);
        pendingDrafts.delete(victim.key);
        memoryOnlyDraftKeys.delete(victim.key);
      } catch {
        // Ignore restricted removals during opportunistic LRU trimming.
      }
    }
  } catch {
    // Storage enumeration can fail in privacy-restricted contexts.
  }
}

function storeDraft(key: string, value: string | null, memoryOnly?: boolean) {
  if (memoryOnly) {
    if (value === null) privateDrafts.delete(key);
    else privateDrafts.set(key, value);
    return;
  }
  if (value === null) {
    memoryOnlyDraftKeys.delete(key);
    try {
      window.localStorage.removeItem(key);
      pendingDrafts.delete(key);
    } catch {
      pendingDrafts.set(key, null);
    }
    return;
  }

  let storage: Storage | undefined;
  try {
    storage = resolveLocalStorage();
  } catch {
    storage = undefined;
  }
  if (!storage) {
    pendingDrafts.set(key, value);
    memoryOnlyDraftKeys.add(key);
    return;
  }

  enforceDraftCountCap(storage, key);

  try {
    storage.setItem(key, value);
    pendingDrafts.delete(key);
    memoryOnlyDraftKeys.delete(key);
    return;
  } catch (error) {
    if (!isQuotaError(error)) {
      pendingDrafts.set(key, value);
      memoryOnlyDraftKeys.add(key);
      return;
    }
  }

  // Tier 1: reclaim room composer history (largest entries first).
  try {
    const historyEntries: { readonly key: string; readonly size: number }[] =
      [];
    for (let index = 0; index < storage.length; index += 1) {
      const candidateKey = storage.key(index);
      if (!candidateKey || !candidateKey.startsWith(roomComposerHistoryPrefix))
        continue;
      const raw = storage.getItem(candidateKey);
      historyEntries.push({ key: candidateKey, size: raw?.length ?? 0 });
    }
    historyEntries.sort((a, b) => b.size - a.size || (a.key < b.key ? -1 : 1));
    for (const entry of historyEntries) {
      try {
        storage.removeItem(entry.key);
      } catch {
        continue;
      }
      try {
        storage.setItem(key, value);
        pendingDrafts.delete(key);
        memoryOnlyDraftKeys.delete(key);
        return;
      } catch {
        // Keep reclaiming history until space is sufficient.
      }
    }
  } catch {
    // Fall through to Tier 2 / Tier 3.
  }

  // Tier 2: reclaim stale, corrupted, or sizable drafts from other rooms
  // without wiping tiny recent sibling drafts when setItem unconditionally fails.
  try {
    const otherDrafts = inspectStoredOtherDrafts(storage, key);
    const now = Date.now();
    const hasStaleOrCorrupted = otherDrafts.some(
      (entry) =>
        entry.corrupted ||
        (entry.savedAt !== undefined &&
          now - entry.savedAt > QUOTA_EVICT_STALE_AGE_MS),
    );
    const combinedChars = otherDrafts.reduce(
      (sum, entry) => sum + entry.rawLength,
      0,
    );
    if (
      hasStaleOrCorrupted ||
      combinedChars >= QUOTA_EVICT_COMBINED_CHARS ||
      otherDrafts.length > QUOTA_EVICT_MIN_ENTRIES
    ) {
      for (const candidate of otherDrafts) {
        try {
          storage.removeItem(candidate.key);
          pendingDrafts.delete(candidate.key);
          memoryOnlyDraftKeys.delete(candidate.key);
        } catch {
          continue;
        }
        try {
          storage.setItem(key, value);
          pendingDrafts.delete(key);
          memoryOnlyDraftKeys.delete(key);
          return;
        } catch {
          // Keep evicting oldest drafts until space is sufficient.
        }
      }
    }
  } catch {
    // Fall through to Tier 3.
  }

  // Tier 3: retain in memory for this tab and surface memory-only status.
  pendingDrafts.set(key, value);
  memoryOnlyDraftKeys.add(key);
}

export function flushPendingRoomDrafts(): {
  flushed: number;
  remaining: number;
} {
  if (pendingDrafts.size === 0) {
    return { flushed: 0, remaining: 0 };
  }
  let flushed = 0;
  for (const [key, value] of [...pendingDrafts.entries()]) {
    storeDraft(key, value);
    if (!pendingDrafts.has(key)) {
      flushed += 1;
    }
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
  try {
    if (typeof window === "undefined") return;
    const key = roomComposerDraftKey(scope);
    const contextMessages = draft.contextMessages
      ?.filter(isDraftContextMessage)
      .slice(0, draftContextMessagesLimit)
      .map(sanitizeDraftContextMessage);
    if (
      !draft.body &&
      !draft.targetComputerId &&
      !draft.blockQuote &&
      draft.documentContexts.length === 0 &&
      !draft.voiceMaterials?.length &&
      !contextMessages?.length
    ) {
      storeDraft(key, null, scope.memoryOnly);
      change = { hasText: false, key, persistenceState: "persisted", scope };
    } else {
      const { body: persistedBody, truncated } = scope.memoryOnly
        ? { body: draft.body, truncated: false }
        : truncateDraftBody(draft.body);
      const {
        contextMessages: _discarded,
        inlineQuotes: saved,
        ...rest
      } = draft;
      const inlineQuotes = draftPrefixes(persistedBody, saved ?? []);
      void _discarded;
      storeDraft(
        key,
        JSON.stringify({
          ...rest,
          ...(inlineQuotes.length ? { inlineQuotes } : {}),
          body: persistedBody,
          ...(truncated ? { bodyTruncated: true } : {}),
          ...(contextMessages?.length ? { contextMessages } : {}),
          format: composerDraftFormat,
          savedAt: Date.now(),
        }),
        scope.memoryOnly,
      );
      change = {
        hasText: Boolean(persistedBody.trim()),
        key,
        persistenceState: memoryOnlyDraftKeys.has(key)
          ? "memory_only"
          : "persisted",
        scope,
      };
    }
  } catch {
    // The composer remains usable in memory when browser storage is unavailable.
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

  memoryOnlyDraftKeys.clear();
  for (const resetter of draftRecoveryResetters) {
    resetter();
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

export function localQueueScopeStorageKey(scope: {
  readonly accountId: string;
  readonly roomId: string;
  readonly sideChatId?: string | null;
  readonly tenantId: string;
}): string {
  return roomScopeKey(localQueuedPromptsPrefix, {
    accountId: scope.accountId,
    roomId: scope.roomId,
    tenantId: scope.tenantId,
    threadId: scope.sideChatId?.trim() || "main",
  });
}

export function hasStoredLocalQueue(
  scope: {
    readonly accountId: string;
    readonly roomId: string;
    readonly sideChatId?: string | null;
    readonly tenantId: string;
  },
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

// Only persist provenance for prefixes still present verbatim. Editing
// or removing the prefix must not leave a copy of it in local storage.
function draftPrefixes(body: string, candidates: readonly unknown[]) {
  const quotes: NonNullable<RoomComposerDraft["inlineQuotes"]> = [];
  for (const item of candidates) {
    if (
      !isRecord(item) ||
      typeof item.messageId !== "string" ||
      !item.messageId ||
      typeof item.text !== "string" ||
      !item.text
    )
      break;
    if (body !== item.text && !body.startsWith(item.text + "\n")) break;
    quotes.push({ messageId: item.messageId, text: item.text });
    body = body.slice(
      item.text.length + (body.startsWith(item.text + "\n\n") ? 2 : 1),
    );
  }
  return quotes;
}

function parseComposerDraft(stored: string): RoomComposerDraft {
  try {
    const candidate: unknown = JSON.parse(stored);
    if (!isRecord(candidate) || candidate.format !== composerDraftFormat) {
      return emptyComposerDraft();
    }
    const mentionTokens = parseMentionTokens(candidate.mentionTokens);
    // Older drafts held one inlineQuote rather than a list.
    const inlineQuotes = draftPrefixes(
      typeof candidate.body === "string" ? candidate.body : "",
      Array.isArray(candidate.inlineQuotes)
        ? candidate.inlineQuotes
        : [candidate.inlineQuote],
    );
    return {
      ...(typeof candidate.targetComputerId === "string" &&
      candidate.targetComputerId
        ? { targetComputerId: candidate.targetComputerId }
        : {}),
      ...(inlineQuotes.length ? { inlineQuotes } : {}),
      ...(isBlockQuote(candidate.blockQuote)
        ? { blockQuote: candidate.blockQuote }
        : {}),
      ...(Array.isArray(candidate.contextMessages)
        ? {
            contextMessages: candidate.contextMessages
              .filter(isDraftContextMessage)
              .slice(0, draftContextMessagesLimit)
              .map(sanitizeDraftContextMessage),
          }
        : {}),
      ...(Array.isArray(candidate.voiceMaterials)
        ? {
            voiceMaterials: candidate.voiceMaterials
              .filter(isVoiceDocumentSelection)
              .slice(0, 5),
          }
        : {}),
      documentContexts: Array.isArray(candidate.documentContexts)
        ? candidate.documentContexts.filter(isDocumentContext)
        : [],
      body: typeof candidate.body === "string" ? candidate.body : "",
      documentReferences: Array.isArray(candidate.documentReferences)
        ? candidate.documentReferences.filter(isDocumentReference)
        : [],
      mentions: Array.isArray(candidate.mentions)
        ? candidate.mentions.filter(isActorReference)
        : [],
      ...(mentionTokens ? { mentionTokens } : {}),
      skillReferences: Array.isArray(candidate.skillReferences)
        ? candidate.skillReferences.filter(isSkillReference)
        : [],
    };
  } catch {
    return emptyComposerDraft();
  }
}

function isBlockQuote(value: unknown): value is RoomBlockQuote {
  return (
    isRecord(value) &&
    (value.kind === "table" ||
      value.kind === "diagram" ||
      value.kind === "code") &&
    typeof value.messageId === "string" &&
    !!value.messageId &&
    typeof value.start === "number" &&
    Number.isSafeInteger(value.start) &&
    value.start >= 0 &&
    typeof value.markdown === "string" &&
    !!value.markdown
  );
}

export function isVoiceDocumentSelection(
  value: unknown,
): value is VoiceDocumentSelection {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.id.length <= 128 &&
    (typeof value.documentId === "string"
      ? /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value.documentId) &&
        value.messageId === undefined
      : value.documentId === undefined &&
        typeof value.messageId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value.messageId) &&
        value.versionId === undefined) &&
    typeof value.title === "string" &&
    value.title.trim().length > 0 &&
    value.title.length <= 512 &&
    typeof value.quote === "string" &&
    (value.quote.trim().length > 0 || typeof value.documentId === "string") &&
    value.quote.length <= 10_000 &&
    (value.versionId === undefined ||
      (typeof value.versionId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value.versionId)))
  );
}

function emptyComposerDraft(): RoomComposerDraft {
  return {
    documentContexts: [],
    body: "",
    documentReferences: [],
    mentions: [],
    skillReferences: [],
  };
}

function isDocumentContext(
  value: unknown,
): value is RoomComposerDocumentContext {
  return (
    isRecord(value) &&
    typeof value.documentId === "string" &&
    typeof value.documentVersionId === "string" &&
    typeof value.filename === "string" &&
    typeof value.sourceRoomId === "string" &&
    typeof value.sourceRoomName === "string" &&
    Number.isSafeInteger(value.versionNumber) &&
    (value.versionNumber as number) > 0
  );
}

function parseMentionTokens(
  value: unknown,
): Record<string, string> | undefined {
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

function isActorReference(value: unknown): value is TeamHubActorRef {
  return (
    isRecord(value) &&
    typeof value.display_name === "string" &&
    typeof value.id === "string" &&
    (value.kind === "agent" || value.kind === "human") &&
    typeof value.tenant_id === "string"
  );
}

function isDocumentReference(
  value: unknown,
): value is RoomComposerDocumentReference {
  return (
    isRecord(value) &&
    typeof value.documentId === "string" &&
    typeof value.token === "string"
  );
}

function isSkillReference(
  value: unknown,
): value is TeamHubMessageSkillReference {
  return (
    isRecord(value) &&
    typeof value.manifestVersion === "string" &&
    typeof value.skillId === "string" &&
    typeof value.target === "string" &&
    typeof value.token === "string"
  );
}

function isDraftContextMessage(value: unknown): value is TeamHubMessage {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.tenant_id === "string" &&
    value.tenant_id.length > 0 &&
    typeof value.room_id === "string" &&
    value.room_id.length > 0 &&
    isActorReference(value.author) &&
    (value.message_kind === "conversation" ||
      value.message_kind === "room_notice" ||
      value.message_kind === "agent_runtime") &&
    typeof value.raw_message === "string" &&
    typeof value.created_at === "string"
  );
}

function sanitizeDraftContextMessage(message: TeamHubMessage): TeamHubMessage {
  const rawMessage =
    message.raw_message.length > draftContextMessageBodyMaxLength
      ? message.raw_message.slice(0, draftContextMessageBodyMaxLength)
      : message.raw_message;
  return {
    attachments: [],
    author: {
      display_name: message.author.display_name,
      id: message.author.id,
      kind: message.author.kind,
      tenant_id: message.author.tenant_id,
    },
    created_at: message.created_at,
    id: message.id,
    message_kind: message.message_kind,
    raw_message: rawMessage,
    room_id: message.room_id,
    ...(typeof message.room_seq === "number"
      ? { room_seq: message.room_seq }
      : {}),
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: message.tenant_id,
  };
}
