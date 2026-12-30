import type {
  InfiniteData,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import { isRecord } from "@linger/service-kit";

import type { TeamHubMessagePage } from "@/features/teamhub/teamhub-types";

import type {
  PersistedRoomMessageIntent,
  RoomMessageOutboxScope,
} from "./room-message-intent";

export const SYNC_DELIVERY_RECEIPT_PREFIX = "linger.room-delivery-receipts.v1:";
const RECEIPT_FORMAT = "linger-room-delivery-receipts-v1";
export const SYNC_DELIVERY_RECEIPT_TTL_MS = 60 * 60 * 1000;
export const MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE = 64;

/** Strictly PII-free HTTP 201 delivery receipt persisted in sessionStorage. */
export interface SyncDeliveryReceipt {
  readonly clientId: string;
  readonly idempotencyKey: string;
  readonly recordedAtMs: number;
  readonly serverMessageId: string;
}

export interface SyncDeliveryReceiptInput {
  readonly clientId: string;
  readonly idempotencyKey: string;
  readonly serverMessageId: string;
}

export function syncDeliveryReceiptStorageKey(
  scope: RoomMessageOutboxScope,
): string {
  return `${SYNC_DELIVERY_RECEIPT_PREFIX}${[
    scope.accountId,
    scope.tenantId,
    scope.roomId,
  ]
    .map(encodeURIComponent)
    .join(":")}`;
}

function isUsableScope(scope: RoomMessageOutboxScope): boolean {
  return (
    !scope.memoryOnly &&
    Boolean(scope.accountId && scope.tenantId && scope.roomId)
  );
}

function resolveSessionStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

function parseStoredReceipts(
  raw: string,
  now: number,
): { pruned: boolean; receipts: SyncDeliveryReceipt[] } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.format !== RECEIPT_FORMAT ||
      !Array.isArray(parsed.receipts)
    ) {
      return { pruned: true, receipts: [] };
    }
    const valid: SyncDeliveryReceipt[] = [];
    let pruned = false;
    for (const entry of parsed.receipts) {
      if (
        !isRecord(entry) ||
        typeof entry.clientId !== "string" ||
        !entry.clientId ||
        typeof entry.idempotencyKey !== "string" ||
        !entry.idempotencyKey ||
        typeof entry.serverMessageId !== "string" ||
        !entry.serverMessageId ||
        typeof entry.recordedAtMs !== "number" ||
        !Number.isFinite(entry.recordedAtMs)
      ) {
        pruned = true;
        continue;
      }
      if (now - entry.recordedAtMs > SYNC_DELIVERY_RECEIPT_TTL_MS) {
        pruned = true;
        continue;
      }
      valid.push({
        clientId: entry.clientId,
        idempotencyKey: entry.idempotencyKey,
        recordedAtMs: entry.recordedAtMs,
        serverMessageId: entry.serverMessageId,
      });
    }
    valid.sort((left, right) => left.recordedAtMs - right.recordedAtMs);
    if (valid.length > MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE) {
      pruned = true;
      return {
        pruned,
        receipts: valid.slice(-MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE),
      };
    }
    return { pruned, receipts: valid };
  } catch {
    return { pruned: true, receipts: [] };
  }
}

function writeReceipts(
  storage: Storage,
  key: string,
  receipts: readonly SyncDeliveryReceipt[],
): void {
  if (receipts.length === 0) {
    try {
      storage.removeItem(key);
    } catch {
      // Storage can be restricted or read-only in sandboxed contexts.
    }
    return;
  }
  let kept = receipts.slice(-MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE);
  while (kept.length > 0) {
    try {
      storage.setItem(
        key,
        JSON.stringify({
          format: RECEIPT_FORMAT,
          receipts: kept,
        }),
      );
      return;
    } catch {
      if (kept.length === 1) return;
      kept = kept.slice(Math.ceil(kept.length / 2));
    }
  }
}

export function readSyncDeliveryReceipts(
  scope: RoomMessageOutboxScope,
  now = Date.now(),
): SyncDeliveryReceipt[] {
  if (!isUsableScope(scope)) return [];
  const storage = resolveSessionStorage();
  if (!storage) return [];
  const key = syncDeliveryReceiptStorageKey(scope);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return [];
  }
  if (!raw) return [];
  const { pruned, receipts } = parseStoredReceipts(raw, now);
  if (pruned) {
    writeReceipts(storage, key, receipts);
  }
  return receipts;
}

export function recordSyncDeliveryReceipt(
  scope: RoomMessageOutboxScope,
  input: SyncDeliveryReceiptInput,
  now = Date.now(),
): void {
  if (
    !isUsableScope(scope) ||
    !input.clientId ||
    !input.idempotencyKey ||
    !input.serverMessageId
  ) {
    return;
  }
  const storage = resolveSessionStorage();
  if (!storage) return;
  const key = syncDeliveryReceiptStorageKey(scope);
  const existing = readSyncDeliveryReceipts(scope, now).filter(
    (entry) =>
      !(
        entry.clientId === input.clientId &&
        entry.idempotencyKey === input.idempotencyKey
      ),
  );
  const next: SyncDeliveryReceipt = {
    clientId: input.clientId,
    idempotencyKey: input.idempotencyKey,
    recordedAtMs: now,
    serverMessageId: input.serverMessageId,
  };
  writeReceipts(storage, key, [...existing, next]);
}

export function findMatchingSyncDeliveryReceipt(
  scope: RoomMessageOutboxScope,
  intent: Pick<PersistedRoomMessageIntent, "clientId" | "idempotencyKey">,
  now = Date.now(),
): SyncDeliveryReceipt | undefined {
  if (!intent.clientId || !intent.idempotencyKey) return undefined;
  return readSyncDeliveryReceipts(scope, now).find(
    (entry) =>
      entry.clientId === intent.clientId &&
      entry.idempotencyKey === intent.idempotencyKey,
  );
}

export function removeSyncDeliveryReceipt(
  scope: RoomMessageOutboxScope,
  clientId: string,
  expectedIdempotencyKey: string,
  now = Date.now(),
): void {
  if (!isUsableScope(scope) || !clientId || !expectedIdempotencyKey) return;
  const storage = resolveSessionStorage();
  if (!storage) return;
  const key = syncDeliveryReceiptStorageKey(scope);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return;
  }
  if (!raw) return;
  const { receipts } = parseStoredReceipts(raw, now);
  const remaining = receipts.filter(
    (entry) =>
      entry.clientId !== clientId ||
      entry.idempotencyKey !== expectedIdempotencyKey,
  );
  writeReceipts(storage, key, remaining);
}

export function pruneOrphanSyncDeliveryReceipts(
  scope: RoomMessageOutboxScope,
  keep: (receipt: SyncDeliveryReceipt) => boolean,
  now = Date.now(),
): void {
  if (!isUsableScope(scope)) return;
  const storage = resolveSessionStorage();
  if (!storage) return;
  const key = syncDeliveryReceiptStorageKey(scope);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return;
  }
  if (!raw) return;
  const { pruned, receipts } = parseStoredReceipts(raw, now);
  const kept = receipts.filter(keep);
  if (pruned || kept.length !== receipts.length) {
    writeReceipts(storage, key, kept);
  }
}

export function clearSyncDeliveryReceiptsForAccount(accountId: string): void {
  if (!accountId) return;
  removeReceiptKeysMatching((key) =>
    key.startsWith(
      `${SYNC_DELIVERY_RECEIPT_PREFIX}${encodeURIComponent(accountId)}:`,
    ),
  );
}

export function clearAllSyncDeliveryReceipts(): void {
  removeReceiptKeysMatching((key) =>
    key.startsWith(SYNC_DELIVERY_RECEIPT_PREFIX),
  );
}

function removeReceiptKeysMatching(predicate: (key: string) => boolean): void {
  const storage = resolveSessionStorage();
  if (!storage) return;
  try {
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key && predicate(key)) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Storage access can throw SecurityError in restricted browser contexts.
  }
}

export function refreshMissingServerMessage(
  queryClient: QueryClient,
  messagesQueryKey: QueryKey,
  serverMessageId: string,
): void {
  const cached =
    queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(
      messagesQueryKey,
    );
  if (!cached || !Array.isArray(cached.pages) || cached.pages.length === 0) {
    return;
  }
  const alreadyLoaded = cached.pages.some((page) =>
    page.items.some((item) => item.id === serverMessageId),
  );
  if (!alreadyLoaded) {
    void queryClient
      .invalidateQueries({ queryKey: messagesQueryKey })
      .catch(() => undefined);
  }
}
