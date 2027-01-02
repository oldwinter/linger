import { isRecord } from "@linger/service-kit";

import {
  bumpLocalQueueAuthEpoch,
  clearLocalQueuedPromptsStorage,
  getLocalQueueAuthEpoch,
  localQueueScopeStorageKey,
  notifyLocalQueueStorageChanged,
  registerLocalQueueResetter,
} from "@/features/rooms/room-drafts";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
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
  | "stale_epoch"
  | "storage_error";

export interface LocalQueuedPromptItem {
  readonly reviewedRoster?: string;
  readonly id: string;
  /** Persistent per-item idempotency key reused across retries; rotated only when body text changes. */
  readonly idempotencyKey: string;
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

/**
 * Discriminated turn-gate state separating:
 * - `existing_active_run`: waiting for a pre-existing active run (`targetRunId`)
 *   to reach a confirmed completed terminal state before dispatching item A.
 * - `dispatched_item`: waiting for a brand-new post-dispatch run (strictly not
 *   in `baselineRunIds` and created at/after `dispatchedAtMs - 5_000`) to reach
 *   confirmed completion so pre-dispatch replies, historical runs, or
 *   acknowledged prior failures never mis-trigger advancement or re-pausing.
 */
export type TrackedDispatchedTurn =
  | {
      readonly kind: "existing_active_run";
      readonly targetRunId: string | null;
    }
  | {
      readonly kind: "dispatched_item";
      readonly baselineRunIds: readonly string[];
      readonly committedMessageId: string | null;
      readonly dispatchedAtMs: number;
      readonly observedNewRunCreatedAtMs?: number | null;
      readonly observedNewRunId: string | null;
      /**
       * Same-server causal floor (`Date.parse(message.created_at)`, strict 0ms
       * tolerance) when TeamHub returned `message.created_at`. Eliminates
       * cross-clock comparison against browser `Date.now()`.
       */
      readonly serverCausalFloorMs?: number | null;
      /**
       * True when `observedNewRunId` was ONLY observed already terminal
       * `succeeded` during pause (`!observingActiveSend`) without ever being
       * observed in an active send window (R13 P1-1 `still-visible`). Keeps
       * `trackedTurn` held while that pause-only `U` remains visible until an
       * earlier causal run arrives or fails.
       */
      readonly unverifiedPauseCompletion?: boolean;
    };

/**
 * Orthogonal causal-failure guard retained after a committed item's bound run
 * confirms `completed + replied` until the next queued item B actually begins
 * dispatching (or the queue empties / resets / pauses on failure). Kept
 * separate from `trackedDispatchedTurn` so resuming while another run V is
 * active (`existing_active_run(V)`) NEVER overwrites or erases the causal floor
 * protecting B against late-backfilled failures of A.
 */
export interface LocalQueueCompletionCausalGuard {
  readonly baselineRunIds: readonly string[];
  readonly observedNewRunCreatedAtMs: number | null;
  readonly observedNewRunId: string | null;
  readonly serverCausalFloorMs: number;
}

export type LocalQueueObservedRunOutcome =
  | "working"
  | "succeeded"
  | "failed_or_unconfirmed"
  | "user_canceled";

export interface LocalQueueObservedRunRef {
  readonly createdAtMs: number;
  /**
   * True ONLY when this run's latest outcome was observed during an active
   * send window (`observingActiveSend === true`) or in live `runStatuses` at
   * commit time. Pause-only passive observations never trigger positive
   * `alreadySucceeded` auto-release when absent from live `runStatuses`.
   */
  readonly observedDuringActiveSend?: boolean;
  readonly outcome?: LocalQueueObservedRunOutcome;
  readonly runId: string;
}

export interface LocalQueueDispatchPriorAttempt {
  readonly attemptStartedAtMs: number;
  readonly baselineRunIds: readonly string[];
  readonly observedNewRunCreatedAtMs: number | null;
  readonly observedNewRunId: string | null;
  readonly observedRuns: readonly LocalQueueObservedRunRef[];
  readonly seenPostBaselineRuns: readonly LocalQueueObservedRunRef[];
}

export interface LocalQueueDispatchAttemptRecord {
  readonly attemptStartedAtMs: number;
  readonly baselineRunIds: readonly string[];
  readonly baselineRuns: readonly LocalQueueObservedRunRef[];
  readonly observedNewRunCreatedAtMs: number | null;
  readonly observedNewRunId: string | null;
  readonly observedRuns: readonly LocalQueueObservedRunRef[];
  readonly observingActiveSend: boolean;
  /**
   * Non-preFirst-baseline runs observed passively while this attempt was paused
   * (`observingActiveSend === false`). Consumed ONLY when a commit receipt
   * provides an authoritative server `created_at` (never by key-only mocks).
   */
  readonly pauseObservedRuns: readonly LocalQueueObservedRunRef[];
  readonly priorAttempt: LocalQueueDispatchPriorAttempt | null;
}

/**
 * Per-scope runtime gating state kept outside the React tree so route switches
 * and remounts preserve unsaved inline edits, in-flight dispatch tracking, and
 * re-confirmation pause invariants. Cleared on logout and account/tenant switch.
 */
export interface LocalQueueRuntimeState {
  readonly acknowledgedRunKey: string | null;
  readonly dispatchAttemptsByKey: Readonly<
    Record<string, LocalQueueDispatchAttemptRecord>
  >;
  readonly editingDraft: string;
  readonly editingItemId: string | null;
  /** A committed retry can re-key the item without ending its inline edit. */
  readonly editingSessionId?: string;
  readonly inFlightItemId: string | null;
  readonly inFlightTrackingKey: string | null;
  readonly pendingCompletionCausalGuard: LocalQueueCompletionCausalGuard | null;
  readonly trackedDispatchedTurn: TrackedDispatchedTurn | null;
}

type BrowserStorageAccess =
  | { readonly status: "available"; readonly storage: Storage }
  | { readonly status: "unavailable" }
  | { readonly status: "denied" };

type PersistedSnapshotReadResult =
  | { readonly ok: true; readonly snapshot: LocalQueueSnapshot }
  | { readonly ok: false; readonly reason: "denied" | "storage_error" };

const EMPTY_SNAPSHOT: LocalQueueSnapshot = Object.freeze({
  items: [],
  pauseReason: null,
});

const EMPTY_RUNTIME_STATE: LocalQueueRuntimeState = Object.freeze({
  acknowledgedRunKey: null,
  dispatchAttemptsByKey: Object.freeze({}),
  editingDraft: "",
  editingItemId: null,
  inFlightItemId: null,
  inFlightTrackingKey: null,
  pendingCompletionCausalGuard: null,
  trackedDispatchedTurn: null,
});

type LocalQueueListener = () => void;
const listenersByKey = new Map<string, Set<LocalQueueListener>>();
const memorySnapshots = new Map<string, LocalQueueSnapshot>();
const runtimeStateByKey = new Map<string, LocalQueueRuntimeState>();
// The exact record this tab last read or wrote. Only that version can stay
// armed. A different record is restored paused, just like a page reload.
const persistedValues = new Map<string, string | null>();
let activeMemoryOwner: {
  readonly accountId: string;
  readonly tenantId: string;
} | null = null;

function getBrowserStorage(): BrowserStorageAccess {
  if (typeof window === "undefined") {
    return { status: "unavailable" };
  }
  try {
    const storage = window.localStorage;
    return storage
      ? { status: "available", storage }
      : { status: "unavailable" };
  } catch {
    return { status: "denied" };
  }
}

function isStaleAuthEpoch(expectedAuthEpoch?: number): boolean {
  return (
    expectedAuthEpoch !== undefined &&
    getLocalQueueAuthEpoch() !== expectedAuthEpoch
  );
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
  return localQueueScopeStorageKey(scope);
}

function notifyKey(key: string): void {
  notifyLocalQueueStorageChanged(key);
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function notifyAllKeys(): void {
  notifyLocalQueueStorageChanged();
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
  const idempotencyKey =
    typeof value.idempotencyKey === "string" &&
    value.idempotencyKey.trim().length > 0 &&
    value.idempotencyKey.length <= 128
      ? value.idempotencyKey.trim()
      : `lq-idem-${value.id}`;
  const mentionTokens = parseMentionTokens(value.mentionTokens);
  return {
    ...(typeof value.reviewedRoster === "string"
      ? { reviewedRoster: value.reviewedRoster }
      : {}),
    body: normalizedBody,
    createdAt,
    documentReferences: Array.isArray(value.documentReferences)
      ? value.documentReferences.filter(isDocumentRef).slice(0, 32)
      : [],
    id: value.id,
    idempotencyKey,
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
    persistedValues.set(key, null);
    notifyLocalQueueStorageChanged(key);
  } catch {
    // Ignore restricted storage cleanup errors.
  }
}

function scrubStorageKeys(storage: Storage): void {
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
    // Ignore restricted browser storage during purge.
  }
}

function clearMemoryStateOnly(shouldNotify: boolean): void {
  memorySnapshots.clear();
  runtimeStateByKey.clear();
  persistedValues.clear();
  activeMemoryOwner = null;
  clearAllModelRecoveryTurnState();
  if (shouldNotify) {
    notifyAllKeys();
  }
}

registerLocalQueueResetter(() => {
  clearMemoryStateOnly(true);
});

function serializeOwner(accountId: string, tenantId: string): string {
  return JSON.stringify({
    accountId,
    schemaVersion: LOCAL_QUEUE_SCHEMA_VERSION,
    tenantId,
  });
}

function ownerStatus(raw: string, accountId: string, tenantId: string) {
  try {
    const owner: unknown = JSON.parse(raw);
    if (
      isRecord(owner) &&
      owner.schemaVersion === LOCAL_QUEUE_SCHEMA_VERSION &&
      typeof owner.accountId === "string" &&
      owner.accountId.trim() &&
      typeof owner.tenantId === "string" &&
      owner.tenantId.trim()
    ) {
      return owner.accountId === accountId && owner.tenantId === tenantId
        ? "current"
        : "foreign";
    }
  } catch {
    // Treat malformed JSON like a malformed owner record.
  }
  return "corrupt";
}

function reconcileLocalQueueOwnerInternal(
  accountId: string,
  tenantId: string,
  options: { readonly notify: boolean; readonly passive?: boolean },
): boolean {
  const cleanAccount = accountId.trim();
  const cleanTenant = tenantId.trim();
  if (!cleanAccount || !cleanTenant) return false;

  const switching = Boolean(
    activeMemoryOwner &&
    (activeMemoryOwner.accountId !== cleanAccount ||
      activeMemoryOwner.tenantId !== cleanTenant),
  );
  const access = getBrowserStorage();
  const storage = access.status === "available" ? access.storage : undefined;
  let status: ReturnType<typeof ownerStatus> | "missing" | "unreadable" =
    "unreadable";
  if (storage) {
    try {
      const raw = storage.getItem(LOCAL_QUEUE_OWNER_KEY);
      status =
        raw === null ? "missing" : ownerStatus(raw, cleanAccount, cleanTenant);
    } catch {
      // A local switch must still invalidate memory if storage is restricted.
    }
  }

  // A cold render must leave the foreign owner untouched until the mount
  // effect confirms the switch. A warm tab must never reclaim it on remount.
  if (status === "foreign" && options.passive) return false;
  const reset =
    switching ||
    status === "corrupt" ||
    (status === "foreign" && !activeMemoryOwner);
  if (reset) {
    bumpLocalQueueAuthEpoch();
    clearMemoryStateOnly(false);
    if (storage && status !== "current" && status !== "unreadable") {
      scrubStorageKeys(storage);
      try {
        storage.setItem(
          LOCAL_QUEUE_OWNER_KEY,
          serializeOwner(cleanAccount, cleanTenant),
        );
      } catch {
        // Storage may have become read-only.
      }
    }
  }
  if (status !== "unreadable") {
    activeMemoryOwner = { accountId: cleanAccount, tenantId: cleanTenant };
  }
  if (reset && options.notify) notifyAllKeys();
  return reset;
}

function readPersistedSnapshot(
  scope: LocalQueueScope,
  key: string,
): PersistedSnapshotReadResult {
  const access = getBrowserStorage();
  if (access.status !== "available") return { ok: false, reason: "denied" };
  const { storage } = access;
  let raw: string | null;
  try {
    const owner = storage.getItem(LOCAL_QUEUE_OWNER_KEY);
    raw = storage.getItem(key);
    if (
      owner !== null &&
      ownerStatus(owner, scope.accountId, scope.tenantId) !== "current"
    ) {
      persistedValues.delete(key);
      runtimeStateByKey.delete(key);
      memorySnapshots.delete(key);
      return { ok: false, reason: "storage_error" };
    }
    if (owner === null && raw !== null && persistedValues.has(key)) {
      return { ok: false, reason: "storage_error" };
    }
  } catch {
    return { ok: false, reason: "storage_error" };
  }
  if (persistedValues.get(key) === raw) {
    return { ok: true, snapshot: memorySnapshots.get(key) ?? EMPTY_SNAPSHOT };
  }
  persistedValues.set(key, raw);
  if (!raw) return { ok: true, snapshot: EMPTY_SNAPSHOT };
  // Enforce the exact same 64,000 UTF-8 byte ceiling on read and write.
  if (utf8ByteLength(raw) > LOCAL_QUEUE_MAX_TOTAL_BYTES) {
    safeRemoveKey(storage, key);
    return { ok: true, snapshot: EMPTY_SNAPSHOT };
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
      return { ok: true, snapshot: EMPTY_SNAPSHOT };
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
      return { ok: true, snapshot: EMPTY_SNAPSHOT };
    }

    // Reload-safe invariant: any non-empty queue restored from storage MUST
    // start in a paused state so a page refresh or desktop restart NEVER
    // blind-sends queued prompts without explicit confirmation.
    const persistedReason = parsePauseReason(parsed.pausedReason);
    return {
      ok: true,
      snapshot: {
        items,
        pauseReason: persistedReason ?? "restored_after_reload",
      },
    };
  } catch {
    safeRemoveKey(storage, key);
    return { ok: true, snapshot: EMPTY_SNAPSHOT };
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
  const access = getBrowserStorage();
  if (access.status !== "available") {
    return { ok: false, reason: "storage_error" };
  }
  const { storage } = access;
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

  // Snapshot BOTH owner and queue values BEFORE writing either key so any
  // two-step failure rolls back cleanly leaving zero dangling keys on disk.
  const expectedOwner = serializeOwner(scope.accountId, scope.tenantId);
  let previousKeyRaw: string | null;
  let previousOwnerRaw: string | null;
  try {
    previousKeyRaw = storage.getItem(key);
    previousOwnerRaw = storage.getItem(LOCAL_QUEUE_OWNER_KEY);
    if (
      previousKeyRaw !== persistedValues.get(key) ||
      (previousOwnerRaw === null && previousKeyRaw !== null)
    ) {
      return { ok: false, reason: "storage_error" };
    }
    if (
      previousOwnerRaw !== null &&
      ownerStatus(previousOwnerRaw, scope.accountId, scope.tenantId) !==
        "current"
    ) {
      return { ok: false, reason: "storage_error" };
    }
    if (snapshot.items.length === 0) {
      storage.removeItem(key);
      persistedValues.set(key, null);
      return { ok: true };
    }
  } catch {
    return { ok: false, reason: "storage_error" };
  }

  try {
    const ownerChanged = previousOwnerRaw !== expectedOwner;
    if (ownerChanged) {
      storage.setItem(LOCAL_QUEUE_OWNER_KEY, expectedOwner);
    }
    storage.setItem(key, serialized);
    persistedValues.set(key, serialized);
    activeMemoryOwner = {
      accountId: scope.accountId,
      tenantId: scope.tenantId,
    };
    if (ownerChanged) notifyLocalQueueStorageChanged();
    return { ok: true };
  } catch {
    // setItem is atomic on failure. Rewriting the previous queue here could
    // resurrect a withdrawal that landed while the owner write was pending.
    try {
      if (previousOwnerRaw === null) {
        storage.removeItem(LOCAL_QUEUE_OWNER_KEY);
      } else if (previousOwnerRaw !== expectedOwner) {
        storage.setItem(LOCAL_QUEUE_OWNER_KEY, previousOwnerRaw);
      }
    } catch {
      // Best-effort rollback under quota exhaustion.
    }
    return { ok: false, reason: "storage_error" };
  }
}

function ensureHydratedResult(
  scope: LocalQueueScope,
): PersistedSnapshotReadResult {
  if (!isValidLocalQueueScope(scope)) {
    return { ok: true, snapshot: EMPTY_SNAPSHOT };
  }
  if (!activeMemoryOwner) {
    reconcileLocalQueueOwnerInternal(scope.accountId, scope.tenantId, {
      notify: false,
      passive: true,
    });
  }
  const key = localQueueStorageKey(scope);
  const previous = memorySnapshots.get(key);
  const restored = readPersistedSnapshot(scope, key);
  if (restored.ok) {
    memorySnapshots.set(key, restored.snapshot);
  } else if (
    previous?.items.length &&
    previous.pauseReason === null &&
    memorySnapshots.has(key)
  ) {
    // Preserve a recoverable draft, but never arm it on a transient read error.
    memorySnapshots.set(key, { ...previous, pauseReason: "send_failed" });
  }
  if (previous && previous !== memorySnapshots.get(key)) {
    const runtime = runtimeStateByKey.get(key);
    if (restored.ok && !restored.snapshot.items.length) {
      runtimeStateByKey.delete(key);
    } else if (restored.ok && runtime?.editingItemId) {
      const before = previous.items.find(
        (item) => item.id === runtime.editingItemId,
      );
      const after = restored.snapshot.items.find(
        (item) => item.id === runtime.editingItemId,
      );
      if (
        !after ||
        after.idempotencyKey !== before?.idempotencyKey ||
        after.body !== before.body
      ) {
        runtimeStateByKey.set(key, {
          ...runtime,
          editingDraft: "",
          editingItemId: null,
          editingSessionId: undefined,
        });
      }
    }
    // This read can also run inside React's getSnapshot.
    queueMicrotask(() => notifyKey(key));
  }
  return restored;
}

function ensureHydrated(scope: LocalQueueScope): LocalQueueSnapshot {
  const result = ensureHydratedResult(scope);
  return result.ok
    ? result.snapshot
    : (memorySnapshots.get(localQueueStorageKey(scope)) ?? EMPTY_SNAPSHOT);
}

/**
 * Ensures both in-memory and persisted local queues belong strictly to the
 * active `(accountId, tenantId)`. A switch invalidates the old memory even
 * when storage is unavailable, while preserving a matching new owner.
 */
export function reconcileLocalQueueOwner(
  accountId: string,
  tenantId: string,
): boolean {
  return reconcileLocalQueueOwnerInternal(accountId, tenantId, {
    notify: true,
  });
}

export function getLocalQueueSnapshot(
  scope: LocalQueueScope,
  expectedAuthEpoch?: number,
): LocalQueueSnapshot {
  if (isStaleAuthEpoch(expectedAuthEpoch) || !isValidLocalQueueScope(scope)) {
    return EMPTY_SNAPSHOT;
  }
  return ensureHydrated(scope);
}

export function isCurrentLocalQueueItem(
  scope: LocalQueueScope,
  item: LocalQueuedPromptItem,
): boolean {
  const current = ensureHydratedResult(scope);
  // Edits and external replacements create new immutable items, including
  // when the body and timestamp match but the idempotency key rotated.
  return (
    current.ok &&
    current.snapshot.items.includes(item) &&
    (current.snapshot.pauseReason === null ||
      current.snapshot.pauseReason === "high_risk_blocked")
  );
}

function normalizeLocalQueueRuntimeState(
  state: LocalQueueRuntimeState,
): LocalQueueRuntimeState {
  if (state.editingItemId !== null || state.editingSessionId === undefined) {
    return state;
  }
  return {
    ...state,
    editingSessionId: undefined,
  };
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
  expectedAuthEpoch?: number,
): void {
  if (isStaleAuthEpoch(expectedAuthEpoch) || !isValidLocalQueueScope(scope)) {
    return;
  }
  const key = localQueueStorageKey(scope);
  const current = runtimeStateByKey.get(key) ?? EMPTY_RUNTIME_STATE;
  const next = normalizeLocalQueueRuntimeState(updater(current));
  if (next === current) return;
  runtimeStateByKey.set(key, next);
  notifyKey(key);
}

function onQueueStorage(event: StorageEvent): void {
  // Events can arrive out of order. Subscribers read the current value.
  if (event.key === LOCAL_QUEUE_OWNER_KEY || event.key === null)
    notifyAllKeys();
  else notifyKey(event.key);
}

export function subscribeLocalQueue(
  scope: LocalQueueScope,
  listener: LocalQueueListener,
): () => void {
  const key = localQueueStorageKey(scope);
  let set = listenersByKey.get(key);
  if (!set) {
    if (!listenersByKey.size && typeof window !== "undefined") {
      window.addEventListener("storage", onQueueStorage);
    }
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listenersByKey.delete(key);
      if (!listenersByKey.size && typeof window !== "undefined") {
        window.removeEventListener("storage", onQueueStorage);
      }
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
    readonly expectedMembership?: import("../../privacy-hold-lingerx/membership").Audience;
    readonly body: string;
    readonly documentReferences?: readonly TeamHubMessageDocumentReference[];
    /**
     * Optional active-run tracker installed atomically alongside the enqueued
     * item after owner reconciliation (so cross-tenant/foreign-owner cold
     * enqueues that bump `authEpoch` during reconciliation never drop tracker X).
     */
    readonly initialTrackedTurn?: TrackedDispatchedTurn | null;
    readonly mentions?: readonly TeamHubActorRef[];
    readonly mentionTokens?: Readonly<Record<string, string>>;
    readonly skillReferences?: readonly TeamHubMessageSkillReference[];
  },
  expectedAuthEpoch?: number,
):
  | { readonly ok: true; readonly item: LocalQueuedPromptItem }
  | { readonly ok: false; readonly reason: LocalQueueWriteErrorReason } {
  if (isStaleAuthEpoch(expectedAuthEpoch)) {
    return { ok: false, reason: "stale_epoch" };
  }
  if (!isValidLocalQueueScope(scope)) {
    return { ok: false, reason: "invalid_scope" };
  }
  // Never pre-write LOCAL_QUEUE_OWNER_KEY before persistSnapshot snapshots
  // previousOwnerRaw — keeps empty-store write failure 100% atomic (0 residual keys).
  reconcileLocalQueueOwnerInternal(scope.accountId, scope.tenantId, {
    notify: true,
  });
  const normalizedBody = normalizeQueuedBody(input.body);
  if (!normalizedBody) {
    return { ok: false, reason: "empty" };
  }
  if (normalizedBody.length > LOCAL_QUEUE_MAX_ITEM_CHARS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const key = localQueueStorageKey(scope);
  const hydrated = ensureHydratedResult(scope);
  if (!hydrated.ok) {
    return { ok: false, reason: "storage_error" };
  }
  const current = hydrated.snapshot;
  if (current.items.length >= LOCAL_QUEUE_MAX_ITEMS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const now = Date.now();
  const item: LocalQueuedPromptItem = {
    ...(input.expectedMembership
      ? { reviewedRoster: JSON.stringify(input.expectedMembership) }
      : {}),
    body: normalizedBody,
    createdAt: now,
    documentReferences: input.documentReferences
      ? [...input.documentReferences]
      : [],
    id: createQueuedPromptId(),
    idempotencyKey: createTeamHubIdempotencyKey(),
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
  if (input.initialTrackedTurn) {
    const currentRuntime = runtimeStateByKey.get(key) ?? EMPTY_RUNTIME_STATE;
    if (!currentRuntime.trackedDispatchedTurn) {
      runtimeStateByKey.set(key, {
        ...currentRuntime,
        trackedDispatchedTurn: input.initialTrackedTurn,
      });
    }
  }
  notifyKey(key);
  return { item, ok: true };
}

export function updateLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
  nextBody: string,
  expectedAuthEpoch?: number,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: LocalQueueWriteErrorReason } {
  if (isStaleAuthEpoch(expectedAuthEpoch)) {
    return { ok: false, reason: "stale_epoch" };
  }
  if (!isValidLocalQueueScope(scope)) {
    return { ok: false, reason: "invalid_scope" };
  }
  const normalizedBody = normalizeQueuedBody(nextBody);
  if (!normalizedBody) return { ok: false, reason: "empty" };
  if (normalizedBody.length > LOCAL_QUEUE_MAX_ITEM_CHARS) {
    return { ok: false, reason: "limit_exceeded" };
  }
  const key = localQueueStorageKey(scope);
  const hydrated = ensureHydratedResult(scope);
  if (!hydrated.ok) return { ok: false, reason: "storage_error" };
  const current = hydrated.snapshot;
  if (!current.items.some((item) => item.id === itemId)) {
    return { ok: false, reason: "empty" };
  }
  const now = Date.now();
  const next: LocalQueueSnapshot = {
    items: current.items.map((item) =>
      item.id === itemId
        ? {
            ...item,
            body: normalizedBody,
            idempotencyKey:
              normalizedBody !== item.body
                ? createTeamHubIdempotencyKey()
                : item.idempotencyKey,
            updatedAt: now,
          }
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

/**
 * Reconciles a confirmed server delivery for a queued item (from direct
 * `onCommitted` or an outbox retry). Enforces `expectedAuthEpoch` so stale
 * cross-account callbacks can never touch a newer user's queue, and preserves
 * any active unsaved inline edit draft (`editingDraft !== matched.body`) as a
 * fresh paused replacement item instead of wiping the user's in-progress edit.
 */
export function reconcileCommittedLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
  options: {
    readonly expectedAuthEpoch?: number;
    readonly expectedBody?: string;
    readonly expectedIdempotencyKey?: string;
    readonly expectedUpdatedAt?: number;
  } = {},
):
  | {
      readonly ok: true;
      readonly item: LocalQueuedPromptItem;
      readonly preservedEditedDraft: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "limit_exceeded"
        | "not_found"
        | "stale_epoch"
        | "storage_error"
        | "version_mismatch";
    } {
  if (isStaleAuthEpoch(options.expectedAuthEpoch)) {
    return { ok: false, reason: "stale_epoch" };
  }
  if (!isValidLocalQueueScope(scope)) {
    return { ok: false, reason: "not_found" };
  }
  const key = localQueueStorageKey(scope);
  const hydrated = ensureHydratedResult(scope);
  if (!hydrated.ok) {
    return { ok: false, reason: "storage_error" };
  }
  const current = hydrated.snapshot;
  const matched = current.items.find((item) => item.id === itemId);
  if (!matched) {
    return { ok: false, reason: "not_found" };
  }
  if (
    (options.expectedBody !== undefined &&
      matched.body !== options.expectedBody) ||
    (options.expectedUpdatedAt !== undefined &&
      matched.updatedAt !== options.expectedUpdatedAt) ||
    (options.expectedIdempotencyKey !== undefined &&
      matched.idempotencyKey !== options.expectedIdempotencyKey)
  ) {
    return { ok: false, reason: "version_mismatch" };
  }

  const runtime = runtimeStateByKey.get(key);
  const hasUnsavedModifiedDraft = Boolean(
    runtime &&
    runtime.editingItemId === itemId &&
    normalizeQueuedBody(runtime.editingDraft).length > 0 &&
    normalizeQueuedBody(runtime.editingDraft) !== matched.body,
  );

  if (hasUnsavedModifiedDraft && runtime) {
    const trimmedDraft = normalizeQueuedBody(runtime.editingDraft);
    const safeDraftBody =
      trimmedDraft.length > LOCAL_QUEUE_MAX_ITEM_CHARS
        ? trimmedDraft.slice(0, LOCAL_QUEUE_MAX_ITEM_CHARS)
        : trimmedDraft;
    const now = Date.now();
    const replacementId = createQueuedPromptId();
    const replacement: LocalQueuedPromptItem = {
      ...matched,
      body: safeDraftBody,
      createdAt: now,
      id: replacementId,
      idempotencyKey: createTeamHubIdempotencyKey(),
      updatedAt: now,
    };
    const next: LocalQueueSnapshot = {
      items: current.items.map((item) =>
        item.id === itemId ? replacement : item,
      ),
      pauseReason: current.pauseReason ?? "restored_after_reload",
    };
    const persisted = persistSnapshot(scope, key, next);
    if (!persisted.ok) {
      return persisted;
    }
    memorySnapshots.set(key, next);
    runtimeStateByKey.set(key, {
      ...runtime,
      editingDraft: runtime.editingDraft,
      editingItemId: replacementId,
      editingSessionId: runtime.editingSessionId ?? itemId,
    });
    notifyKey(key);
    return { item: matched, ok: true, preservedEditedDraft: true };
  }

  const remaining = current.items.filter((item) => item.id !== itemId);
  const next: LocalQueueSnapshot =
    remaining.length === 0
      ? EMPTY_SNAPSHOT
      : { items: remaining, pauseReason: current.pauseReason };
  const persisted = persistSnapshot(scope, key, next);
  if (!persisted.ok) {
    return persisted;
  }
  memorySnapshots.set(key, next);
  if (
    runtime &&
    (runtime.editingItemId === itemId ||
      (remaining.length === 0 &&
        (runtime.editingItemId !== null ||
          runtime.editingSessionId !== undefined)))
  ) {
    runtimeStateByKey.set(key, {
      ...runtime,
      editingDraft: "",
      editingItemId: null,
      editingSessionId: undefined,
    });
  }
  notifyKey(key);
  return { item: matched, ok: true, preservedEditedDraft: false };
}

export function tryRemoveLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
  expectedAuthEpoch?: number,
):
  | { readonly ok: true; readonly item: LocalQueuedPromptItem }
  | {
      readonly ok: false;
      readonly reason:
        | "limit_exceeded"
        | "not_found"
        | "stale_epoch"
        | "storage_error";
    } {
  if (isStaleAuthEpoch(expectedAuthEpoch)) {
    return { ok: false, reason: "stale_epoch" };
  }
  if (!isValidLocalQueueScope(scope)) {
    return { ok: false, reason: "not_found" };
  }
  const key = localQueueStorageKey(scope);
  const hydrated = ensureHydratedResult(scope);
  if (!hydrated.ok) return { ok: false, reason: "storage_error" };
  const current = hydrated.snapshot;
  const removed = current.items.find((item) => item.id === itemId);
  if (!removed) return { ok: false, reason: "not_found" };
  const remaining = current.items.filter((item) => item.id !== itemId);
  const next: LocalQueueSnapshot =
    remaining.length === 0
      ? EMPTY_SNAPSHOT
      : { items: remaining, pauseReason: current.pauseReason };
  const persisted = persistSnapshot(scope, key, next);
  if (!persisted.ok) {
    return persisted;
  }
  memorySnapshots.set(key, next);
  const runtime = runtimeStateByKey.get(key);
  if (
    runtime &&
    (runtime.editingItemId === itemId ||
      (remaining.length === 0 &&
        (runtime.editingItemId !== null ||
          runtime.editingSessionId !== undefined)))
  ) {
    runtimeStateByKey.set(key, {
      ...runtime,
      editingDraft: "",
      editingItemId: null,
      editingSessionId: undefined,
    });
  }
  notifyKey(key);
  return { item: removed, ok: true };
}

export function removeLocalQueueItem(
  scope: LocalQueueScope,
  itemId: string,
  expectedAuthEpoch?: number,
): LocalQueuedPromptItem | undefined {
  const result = tryRemoveLocalQueueItem(scope, itemId, expectedAuthEpoch);
  return result.ok ? result.item : undefined;
}

export function setLocalQueuePauseReason(
  scope: LocalQueueScope,
  pauseReason: LocalQueuePauseReason | null,
  expectedAuthEpoch?: number,
): boolean {
  if (isStaleAuthEpoch(expectedAuthEpoch) || !isValidLocalQueueScope(scope)) {
    return false;
  }
  const key = localQueueStorageKey(scope);
  const hydrated = ensureHydratedResult(scope);
  if (!hydrated.ok) return false;
  const current = hydrated.snapshot;
  if (current.items.length === 0) {
    if (current.pauseReason !== null) {
      const persisted = persistSnapshot(scope, key, EMPTY_SNAPSHOT);
      if (!persisted.ok) return false;
      memorySnapshots.set(key, EMPTY_SNAPSHOT);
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
  // Fail-safe: keep paused state in memory even on storage quota errors, but
  // never drop a pause on unpause failure without persisting.
  if (!persisted.ok && pauseReason === null) {
    return false;
  }
  memorySnapshots.set(key, next);
  notifyKey(key);
  return persisted.ok;
}

export function clearLocalQueueScope(
  scope: LocalQueueScope,
  expectedAuthEpoch?: number,
): boolean {
  if (isStaleAuthEpoch(expectedAuthEpoch) || !isValidLocalQueueScope(scope)) {
    return false;
  }
  const key = localQueueStorageKey(scope);
  const access = getBrowserStorage();
  // Distinct from non-browser `unavailable`: if `window.localStorage` getter
  // throws (`denied`), disk may still contain items so fail atomically without
  // clearing memory.
  if (access.status === "denied") {
    return false;
  }
  if (access.status === "available") {
    try {
      access.storage.removeItem(key);
    } catch {
      return false;
    }
  }
  persistedValues.set(key, null);
  memorySnapshots.set(key, EMPTY_SNAPSHOT);
  runtimeStateByKey.delete(key);
  notifyKey(key);
  return true;
}

/**
 * Checks whether the active Account + Room (either as a main Room or as a Side
 * Chat Room) holds any pending local queued follow-up messages so off-screen
 * Voice Mode turns never cut ahead of the FIFO queue. Never blocks on foreign
 * account owner residue.
 */
export function hasPendingLocalQueueForVoiceRoom(scope: {
  readonly accountId: string;
  readonly roomId: string;
  readonly tenantId: string;
}): boolean {
  if (
    !scope.accountId.trim() ||
    !scope.tenantId.trim() ||
    !scope.roomId.trim()
  ) {
    return false;
  }
  const exactKey = localQueueStorageKey({ ...scope, sideChatId: null });
  const prefix = `${LOCAL_QUEUE_STORAGE_PREFIX}${encodeURIComponent(scope.accountId)}:${encodeURIComponent(scope.tenantId)}:`;
  const sideChatSuffix =
    scope.roomId !== "main" ? `:${encodeURIComponent(scope.roomId)}` : null;

  if (
    !activeMemoryOwner ||
    (activeMemoryOwner.accountId === scope.accountId &&
      activeMemoryOwner.tenantId === scope.tenantId)
  ) {
    if ((memorySnapshots.get(exactKey)?.items.length ?? 0) > 0) return true;
    if (sideChatSuffix) {
      for (const [key, snap] of memorySnapshots.entries()) {
        if (
          key.startsWith(prefix) &&
          key.endsWith(sideChatSuffix) &&
          snap.items.length > 0
        ) {
          return true;
        }
      }
    }
  }

  const access = getBrowserStorage();
  if (access.status !== "available") return false;
  const { storage } = access;
  try {
    const ownerRaw = storage.getItem(LOCAL_QUEUE_OWNER_KEY);
    if (ownerRaw !== null) {
      let parsedOwner: unknown;
      try {
        parsedOwner = JSON.parse(ownerRaw);
      } catch {
        return false;
      }
      if (
        !isRecord(parsedOwner) ||
        parsedOwner.accountId !== scope.accountId ||
        parsedOwner.tenantId !== scope.tenantId
      ) {
        return false;
      }
    }
    const hasItems = (raw: string | null): boolean => {
      if (!raw) return false;
      try {
        const parsed: unknown = JSON.parse(raw);
        return (
          isRecord(parsed) &&
          Array.isArray(parsed.items) &&
          parsed.items.length > 0
        );
      } catch {
        return false;
      }
    };
    if (hasItems(storage.getItem(exactKey))) return true;
    if (sideChatSuffix) {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (
          key &&
          key.startsWith(prefix) &&
          key.endsWith(sideChatSuffix) &&
          hasItems(storage.getItem(key))
        ) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Purges every persisted and in-memory local queued prompt, runtime gating
 * state, and model recovery turn state across all rooms and side chats. Invoked
 * automatically on logout (`clearLocalAuthenticatedStorage`) and account/tenant
 * switches (`reconcileLocalQueueOwner`).
 */
export function clearAllLocalQueuedPrompts(): void {
  clearLocalQueuedPromptsStorage();
}

/**
 * Test helper: resets in-memory hydration cache without touching `localStorage`
 * so unit tests can simulate a full browser page reload deterministically.
 */
export function resetLocalQueueMemoryForReloadTest(): void {
  clearMemoryStateOnly(true);
}
