import {
  cleanIntent,
  emptyAfterWithdrawal,
  intentQuoteIds,
} from "./retracted-quote-lingerx/quotes";
import type { PendingRoomMessage } from "./pending-room-message";
import { clearSyncDeliveryReceiptsForAccount } from "./room-message-delivery-receipts";
import type {
  PersistedRoomMessageIntent,
  RoomMessageOutboxScope,
} from "./room-message-intent";

export type { PersistedRoomMessageIntent, RoomMessageOutboxScope };

const databaseName = "linger-room-message-outbox-v1";
const databaseVersion = 2;
const intentStore = "message-intents";
const accountIndex = "account-id";
const createdAtIndex = "created-at";
// An unsent intent is dropped after seven days, so its idempotency key never
// outlives TeamHub's replay record and a late retry cannot post it twice.
const intentRetentionMs = 7 * 24 * 60 * 60 * 1000;

// Replace this exact intent before deletion. A reload between the two writes
// can finish cleanup without retaining the text, reply context or files.
export function roomMessageReceipt(
  { clientId, createdAt, idempotencyKey, scope }: PersistedRoomMessageIntent,
  confirmedMessageId: string,
): PersistedRoomMessageIntent {
  return {
    clientId,
    confirmedMessageId,
    createdAt,
    idempotencyKey,
    scope,
    // Older clients must not retry this record on visibility changes.
    heldByPerson: true,
    status: "unknown",
    body: "",
    wireBody: "",
    attachments: [],
    attachmentInputs: [],
    contextDocumentVersionIds: [],
    contextMessages: [],
    documentReferences: [],
    mentions: [],
    skillReferences: [],
  };
}

type Guard = PendingRoomMessage["status"] | PersistedRoomMessageIntent;

/** Atomic receipt cleanup guard: deletes only when stored idempotencyKey matches. */
export interface ReceiptRemovalGuard {
  readonly idempotencyKey: string;
  readonly kind: "receipt";
}

function isReceiptRemovalGuard(
  expected: Guard | ReceiptRemovalGuard | "update" | undefined,
): expected is ReceiptRemovalGuard {
  return (
    typeof expected === "object" &&
    expected !== null &&
    "kind" in expected &&
    expected.kind === "receipt"
  );
}

export interface RoomMessageOutbox {
  expireQuote?(scope: RoomMessageOutboxScope, id: string): Promise<void>;
  clearAccount(accountId: string): Promise<void>;
  list(scope: RoomMessageOutboxScope): Promise<PersistedRoomMessageIntent[]>;
  get?(
    scope: RoomMessageOutboxScope,
    clientId: string,
  ): Promise<PersistedRoomMessageIntent | undefined>;
  put(
    intent: PersistedRoomMessageIntent,
    guard?: "update" | Guard | ReceiptRemovalGuard,
  ): Promise<void>;
  remove(
    scope: RoomMessageOutboxScope,
    clientId: string,
    expected?: Guard | ReceiptRemovalGuard,
    /** Synchronously accept a draft while the deletion can still be rolled back. */
    takeDraft?: () => boolean,
  ): Promise<boolean | void>;
  renew?(intent: PersistedRoomMessageIntent, until: number): Promise<void>;
  onRemoval?(listener: () => void): () => void;
}

type StoredIntent = PersistedRoomMessageIntent & { key: string };

export class StaleRoomMessageIntent extends Error {}

function checkIntent(
  saved: PersistedRoomMessageIntent | undefined,
  expected?: Guard,
) {
  if (
    !saved ||
    saved.confirmedMessageId ||
    (typeof expected === "string" && saved.status !== expected) ||
    (typeof expected === "object" &&
      (saved.status !== expected.status ||
        saved.idempotencyKey !== expected.idempotencyKey ||
        saved.uploadAttempts?.length !== expected.uploadAttempts?.length ||
        saved.uploadAttempts?.some(
          (attempt, i) => attempt !== expected.uploadAttempts?.[i],
        ) ||
        saved.heldByPerson !== expected.heldByPerson ||
        saved.deliveryLease?.owner !== expected.deliveryLease?.owner ||
        saved.deliveryLease?.until !== expected.deliveryLease?.until))
  ) {
    throw new StaleRoomMessageIntent();
  }
}

export function createMemoryRoomMessageOutbox(): RoomMessageOutbox {
  const intents = new Map<string, PersistedRoomMessageIntent>();
  return {
    async expireQuote(scope, id) {
      for (const [key, item] of intents)
        if (sameScope(scope, item.scope)) {
          const clean = cleanIntent(item, new Set([id]));
          if (clean === item) continue;
          if (emptyAfterWithdrawal(clean)) intents.delete(key);
          else intents.set(key, clean);
        }
    },
    async clearAccount(accountId) {
      for (const [key, intent] of intents) {
        if (intent.scope.accountId === accountId) intents.delete(key);
      }
      clearSyncDeliveryReceiptsForAccount(accountId);
    },
    async list(scope) {
      const cutoff = expiryCutoff();
      for (const [key, intent] of intents) {
        if (intent.createdAt < cutoff) intents.delete(key);
      }
      return [...intents.values()].flatMap((intent) =>
        sameScope(intent.scope, scope) ? [cloneIntent(intent)] : [],
      );
    },
    async get(scope, clientId) {
      const intent = intents.get(intentKey(scope, clientId));
      return intent && cloneIntent(intent);
    },
    async put(intent, guard) {
      const key = intentKey(intent.scope, intent.clientId);
      const saved = intents.get(key);
      if (guard) {
        checkIntent(
          saved,
          guard === "update" || isReceiptRemovalGuard(guard)
            ? undefined
            : guard,
        );
        if (
          saved!.idempotencyKey !== intent.idempotencyKey ||
          (isReceiptRemovalGuard(guard) &&
            saved!.idempotencyKey !== guard.idempotencyKey)
        ) {
          throw new StaleRoomMessageIntent();
        }
        if (
          guard === "update" &&
          !intent.confirmedMessageId &&
          saved!.deliveryLease?.owner !== intent.deliveryLease?.owner
        ) {
          throw new StaleRoomMessageIntent();
        }
        intents.set(key, cloneIntent(retainRemovals(intent, saved!)));
        return;
      }
      if (
        intent.confirmedMessageId &&
        saved &&
        saved.idempotencyKey !== intent.idempotencyKey
      ) {
        throw new StaleRoomMessageIntent();
      }
      intents.set(key, cloneIntent(intent));
    },
    async remove(scope, clientId, expected, takeDraft) {
      const key = intentKey(scope, clientId);
      if (isReceiptRemovalGuard(expected)) {
        const saved = intents.get(key);
        if (!saved) return true;
        if (saved.idempotencyKey !== expected.idempotencyKey) return false;
        intents.delete(key);
        return true;
      }
      if (expected || takeDraft) checkIntent(intents.get(key), expected);
      if (takeDraft && !takeDraft()) throw new StaleRoomMessageIntent();
      intents.delete(key);
    },
  };
}

// A delayed upload callback or failed POST must not restore a quote
// that another tab removed from this immutable intent.
function retainRemovals(
  intent: PersistedRoomMessageIntent,
  saved: PersistedRoomMessageIntent,
) {
  const allowed = new Set(intentQuoteIds(saved));
  return cleanIntent(
    intent,
    new Set(intentQuoteIds(intent).filter((id) => !allowed.has(id))),
  );
}

export function createBrowserRoomMessageOutbox(): RoomMessageOutbox {
  if (typeof indexedDB === "undefined") {
    return createMemoryRoomMessageOutbox();
  }
  const transaction = createOutboxTransactionFactory();
  // Only signal invalidation. Neither message content nor identifiers leave IndexedDB.
  let changes: BroadcastChannel | undefined;
  try {
    if (typeof window !== "undefined" && window.BroadcastChannel)
      changes = new window.BroadcastChannel("linger-room-outbox");
  } catch {
    // Restricted browser contexts can deny the channel but allow IndexedDB.
  }
  return {
    async expireQuote(scope, id) {
      const tx = await transaction("readwrite");
      let changed = false;
      await new Promise<void>((resolve, reject) => {
        const cursor = tx
          .objectStore(intentStore)
          .index(accountIndex)
          .openCursor(IDBKeyRange.only(scope.accountId));
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          const item = row.value as StoredIntent;
          if (sameScope(scope, item.scope)) {
            const clean = cleanIntent(item, new Set([id]));
            if (clean !== item) {
              if (emptyAfterWithdrawal(clean)) row.delete();
              else row.update(clean);
              changed = true;
            }
          }
          row.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () =>
          reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
      if (changed) changes?.postMessage(null);
    },
    onRemoval(listener) {
      changes?.addEventListener("message", listener);
      return () => changes?.removeEventListener("message", listener);
    },
    async clearAccount(accountId) {
      await deleteIntents(
        transaction,
        accountIndex,
        IDBKeyRange.only(accountId),
      );
      clearSyncDeliveryReceiptsForAccount(accountId);
      changes?.postMessage(null);
    },
    async list(scope) {
      await deleteIntents(
        transaction,
        createdAtIndex,
        IDBKeyRange.upperBound(expiryCutoff(), true),
      );
      const records = await runRequest<StoredIntent[]>(
        transaction("readonly"),
        (store) => store.getAll(),
      );
      return records.flatMap((record) => {
        if (!sameScope(record.scope, scope)) return [];
        const intent = { ...record };
        delete (intent as Partial<StoredIntent>).key;
        return [intent];
      });
    },
    async get(scope, clientId) {
      const record = await runRequest<StoredIntent | undefined>(
        transaction("readonly"),
        (store) => store.get(intentKey(scope, clientId)),
      );
      if (!record) return;
      const intent = { ...record };
      delete (intent as Partial<StoredIntent>).key;
      return intent;
    },
    async renew(intent, until) {
      const key = intentKey(intent.scope, intent.clientId);
      await changeExisting(transaction, key, "sending", (store, saved) => {
        if (
          !saved.deliveryLease ||
          saved.deliveryLease.owner !== intent.deliveryLease?.owner
        )
          throw new StaleRoomMessageIntent();
        store.put({
          ...saved,
          deliveryLease: { ...saved.deliveryLease, until },
        });
      });
    },
    async put(intent, guard) {
      const key = intentKey(intent.scope, intent.clientId);
      const write = (store: IDBObjectStore) =>
        store.put({ ...intent, key } satisfies StoredIntent);
      if (guard) {
        await changeExisting(
          transaction,
          key,
          guard === "update" || isReceiptRemovalGuard(guard)
            ? undefined
            : guard,
          (store, saved) => {
            if (
              saved.idempotencyKey !== intent.idempotencyKey ||
              (isReceiptRemovalGuard(guard) &&
                saved.idempotencyKey !== guard.idempotencyKey)
            )
              throw new StaleRoomMessageIntent();
            if (
              guard === "update" &&
              !intent.confirmedMessageId &&
              saved.deliveryLease?.owner !== intent.deliveryLease?.owner
            )
              throw new StaleRoomMessageIntent();
            store.put({
              ...retainRemovals(intent, saved),
              key,
            } satisfies StoredIntent);
          },
        );
      } else if (intent.confirmedMessageId) {
        await putReceiptIfMatching(transaction, key, intent);
      } else {
        await runRequest(transaction("readwrite"), write);
      }
      if (intent.status !== "sending") changes?.postMessage(null);
    },
    async remove(scope, clientId, expected, takeDraft) {
      const key = intentKey(scope, clientId);
      if (isReceiptRemovalGuard(expected)) {
        const removed = await removeMatchingIdempotencyKey(
          transaction,
          key,
          expected.idempotencyKey,
        );
        if (removed) changes?.postMessage(null);
        return removed;
      }
      const remove = (store: IDBObjectStore) => {
        const request = store.delete(key);
        if (takeDraft) {
          request.onsuccess = () => {
            // A failed delete must never append text. A missing editor must
            // roll back this delete without recreating a stale row later.
            try {
              if (takeDraft()) return;
            } catch {
              // The editor failed to accept the draft.
            }
            store.transaction.abort();
          };
        }
        return request;
      };
      if (expected || takeDraft)
        await changeExisting(transaction, key, expected, remove);
      else await runRequest(transaction("readwrite"), remove);
      changes?.postMessage(null);
    },
  };
}

export const browserRoomMessageOutbox = createBrowserRoomMessageOutbox();

// Atomically write a receipt only if no newer intent with a different
// idempotencyKey now owns this clientId.
async function putReceiptIfMatching(
  transaction: OutboxTransactionFactory,
  key: string,
  intent: PersistedRoomMessageIntent,
): Promise<void> {
  const tx = await transaction("readwrite");
  await new Promise<void>((resolve, reject) => {
    const store = tx.objectStore(intentStore);
    const read = store.get(key);
    read.onsuccess = () => {
      const saved = read.result as StoredIntent | undefined;
      if (saved && saved.idempotencyKey !== intent.idempotencyKey) {
        reject(new StaleRoomMessageIntent());
        return;
      }
      store.put({ ...intent, key } satisfies StoredIntent);
    };
    read.onerror = () =>
      reject(read.error ?? tx.error ?? new Error("IndexedDB request failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.oncomplete = () => resolve();
  });
}

// Atomically delete a durable intent only if its stored idempotencyKey matches.
// Returns true if the row was deleted or already absent, and false if a newer
// intent with a different idempotencyKey now owns this clientId.
async function removeMatchingIdempotencyKey(
  transaction: OutboxTransactionFactory,
  key: string,
  expectedIdempotencyKey: string,
): Promise<boolean> {
  const tx = await transaction("readwrite");
  return new Promise<boolean>((resolve, reject) => {
    let removed = true;
    const store = tx.objectStore(intentStore);
    const read = store.get(key);
    read.onsuccess = () => {
      const saved = read.result as StoredIntent | undefined;
      if (!saved) {
        removed = true;
        return;
      }
      if (saved.idempotencyKey !== expectedIdempotencyKey) {
        removed = false;
        return;
      }
      store.delete(key);
    };
    read.onerror = () =>
      reject(read.error ?? tx.error ?? new Error("IndexedDB request failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.oncomplete = () => resolve(removed);
  });
}

// Read and mutate in one transaction. An old snapshot cannot recreate a
// deleted row, overwrite a receipt, or cancel another tab's active retry.
async function changeExisting(
  transaction: OutboxTransactionFactory,
  key: string,
  expected: Guard | undefined,
  change: (store: IDBObjectStore, saved: StoredIntent) => void,
) {
  const tx = await transaction("readwrite");
  await new Promise<void>((resolve, reject) => {
    const store = tx.objectStore(intentStore);
    const read = store.get(key);
    read.onsuccess = () => {
      try {
        checkIntent(read.result, expected);
        change(store, read.result);
      } catch (error) {
        reject(error);
      }
    };
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.oncomplete = () => resolve();
  });
}

type OutboxTransactionFactory = (
  mode: IDBTransactionMode,
) => Promise<IDBTransaction>;

function createOutboxTransactionFactory(): OutboxTransactionFactory {
  let database: Promise<IDBDatabase> | undefined;
  function getDatabase() {
    if (!database) {
      const invalidate = () => {
        if (database === pending) database = undefined;
      };
      const pending = openDatabase(invalidate).catch((error: unknown) => {
        invalidate();
        throw error;
      });
      database = pending;
    }
    return database;
  }
  return async (mode) => {
    for (let attempt = 0; ; attempt += 1) {
      const pending = getDatabase();
      const connection = await pending;
      try {
        return connection.transaction(intentStore, mode);
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("name" in error) ||
          error.name !== "InvalidStateError"
        )
          throw error;
        if (database === pending) database = undefined;
        connection.close();
        if (attempt >= 1) throw error;
      }
    }
  };
}

function openDatabase(invalidate: () => void) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, databaseVersion);
    request.onupgradeneeded = () => {
      const database = request.result;
      // Version 1 intents have no creation time and could never expire.
      if (database.objectStoreNames.contains(intentStore)) {
        database.deleteObjectStore(intentStore);
      }
      const store = database.createObjectStore(intentStore, {
        keyPath: "key",
      });
      store.createIndex(accountIndex, "scope.accountId", { unique: false });
      store.createIndex(createdAtIndex, "createdAt", { unique: false });
    };
    request.onsuccess = () => {
      const connection = request.result;
      connection.onclose = invalidate;
      connection.onversionchange = () => {
        invalidate();
        connection.close();
      };
      resolve(connection);
    };
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function deleteIntents(
  createTransaction: OutboxTransactionFactory,
  index: string,
  range: IDBKeyRange,
) {
  return createTransaction("readwrite").then(
    (transaction) =>
      new Promise<void>((resolve, reject) => {
        const store = transaction.objectStore(intentStore);
        const request = store.index(index).openKeyCursor(range);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          store.delete(cursor.primaryKey);
          cursor.continue();
        };
        request.onerror = () =>
          reject(
            request.error ??
              transaction.error ??
              new Error("IndexedDB request failed"),
          );
        transaction.onabort = () =>
          reject(
            transaction.error ?? new Error("IndexedDB transaction aborted"),
          );
        transaction.oncomplete = () => resolve();
      }),
  );
}

function runRequest<T = IDBValidKey>(
  pendingTransaction: Promise<IDBTransaction>,
  createRequest: (store: IDBObjectStore) => IDBRequest<T>,
) {
  return pendingTransaction.then(
    (transaction) =>
      new Promise<T>((resolve, reject) => {
        const request = createRequest(transaction.objectStore(intentStore));
        let result: T;
        request.onsuccess = () => {
          result = request.result;
        };
        request.onerror = () =>
          reject(
            request.error ??
              transaction.error ??
              new Error("IndexedDB request failed"),
          );
        transaction.onabort = () =>
          reject(
            transaction.error ?? new Error("IndexedDB transaction aborted"),
          );
        transaction.oncomplete = () => resolve(result);
      }),
  );
}

function cloneIntent(intent: PersistedRoomMessageIntent) {
  return {
    ...structuredClone({ ...intent, attachmentInputs: [] }),
    attachmentInputs: intent.attachmentInputs.map(({ clientId, file }) => ({
      clientId,
      file: new File([file], file.name, {
        lastModified: file.lastModified,
        type: file.type,
      }),
    })),
  } satisfies PersistedRoomMessageIntent;
}

function expiryCutoff() {
  return Date.now() - intentRetentionMs;
}

export function sameScope(
  first: RoomMessageOutboxScope,
  second: RoomMessageOutboxScope,
) {
  return (
    first.accountId === second.accountId &&
    first.tenantId === second.tenantId &&
    first.roomId === second.roomId
  );
}

function intentKey(scope: RoomMessageOutboxScope, clientId: string) {
  return [scope.accountId, scope.tenantId, scope.roomId, clientId]
    .map(encodeURIComponent)
    .join(":");
}
