import * as Y from "yjs";

import {
  commitDocumentCopy,
  DocumentCopyError,
  readDocumentCopyMetadata,
  ROOM_DOCUMENT_LOCAL_ACK_KEY,
} from "./room-document-local-copies";
import { hasUnconfirmedContent } from "./room-document-save-tracker";

// Same version, stores, raw Yjs updates and trim threshold as y-indexeddb.
const trimSize = 500;

function openCopy(name: string, signal: AbortSignal): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = indexedDB.open(name, 1);
    // IDBOpenDBRequest itself cannot be cancelled. A late success still owns
    // a connection and must release it, even after the viewer has gone away.
    let abandoned = false;
    const fail = (error: unknown) => {
      abandoned = true;
      signal.removeEventListener("abort", cancel);
      reject(error);
    };
    const cancel = () => fail(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    request.onblocked = () => fail(new Error("Local copy is blocked"));
    request.onerror = () => fail(request.error);
    request.onupgradeneeded = () => {
      try {
        if (abandoned) {
          request.transaction?.abort();
          return;
        }
        request.result.createObjectStore("updates", { autoIncrement: true });
        request.result.createObjectStore("custom");
      } catch (error) {
        fail(error);
        request.transaction?.abort();
      }
    };
    request.onsuccess = () => {
      signal.removeEventListener("abort", cancel);
      if (abandoned) request.result.close();
      else resolve(request.result);
    };
  });
}

export class RoomDocumentStore {
  #db?: IDBDatabase;
  #lastKey = 0;
  #size = 0;
  #confirmedStamp: unknown;
  #writes = Promise.resolve();
  #failure?: DocumentCopyError;
  #opening?: AbortSignal;

  constructor(
    readonly name: string,
    readonly document: Y.Doc,
    private readonly onFailure: (error: DocumentCopyError) => void,
    private readonly onVersionChange: () => void,
    private readonly onPeerUpdate: () => void,
  ) {}

  async hydrate(signal: AbortSignal) {
    this.#opening = signal;
    const db = await openCopy(this.name, signal);
    if (signal.aborted) {
      db.close();
      signal.throwIfAborted();
    }
    this.#db = db;
    db.onversionchange = () => {
      db.close();
      this.onVersionChange();
    };
    db.onclose = () => this.#fail(new Error("Local copy connection closed"));
    signal.throwIfAborted();
    const { copyId, confirmedStamp, lastKey, updates } =
      await readDocumentCopyMetadata(
        db,
        Y.encodeStateAsUpdate(this.document),
        signal,
      );
    signal.throwIfAborted();
    this.#lastKey = lastKey;
    this.#size = updates.length + 1;
    this.#confirmedStamp = confirmedStamp;
    this.#apply(updates);
    this.document.on("update", this.#append);
    return { copyId, confirmedStamp };
  }

  #apply(updates: Uint8Array[]) {
    if (!updates.length) return;
    Y.transact(
      this.document,
      () => {
        for (const update of updates) Y.applyUpdate(this.document, update);
      },
      this,
      false,
    );
  }

  readonly #append = (update: Uint8Array, origin: unknown) => {
    if (origin === this) this.onPeerUpdate();
    else this.#enqueue(update);
  };

  checkpoint(stamp: string) {
    if (stamp !== this.#confirmedStamp) this.#enqueue(stamp);
  }

  #fail(cause: unknown) {
    if (this.#failure) return;
    this.#failure = new DocumentCopyError(cause);
    this.onFailure(this.#failure);
  }

  #enqueue(entry: Uint8Array | string) {
    // A checkpoint must never overtake an append or survive its rollback.
    this.#writes = this.#writes
      .then(async () => {
        if (!this.#failure && this.#db) await this.#write(this.#db, entry);
      })
      .catch((error: unknown) => this.#fail(error));
  }

  async #write(db: IDBDatabase, entry: Uint8Array | string) {
    const checkpoint = typeof entry === "string";
    const tx = db.transaction(
      checkpoint ? ["updates", "custom"] : "updates",
      "readwrite",
    );
    let peer: Uint8Array[] = [];
    let lastKey = this.#lastKey;
    let compacted = false;
    let confirmed = false;
    await commitDocumentCopy(
      tx,
      (read) => {
        const log = tx.objectStore("updates");
        // Other tabs (including older clients) append and compact independently.
        // Collect their rows before advancing our high-water mark.
        read(log.getAll(IDBKeyRange.lowerBound(lastKey, true)), (updates) => {
          peer = updates;
          if (checkpoint) {
            if (peer.length) {
              read(log.openKeyCursor(null, "prev"), (cursor) => {
                lastKey = Number(cursor?.key);
              });
            } else if (!hasUnconfirmedContent(this.document, entry)) {
              tx.objectStore("custom").put(entry, ROOM_DOCUMENT_LOCAL_ACK_KEY);
              confirmed = true;
            }
            return;
          }
          read(log.add(entry), (key) => {
            lastKey = Number(key);
          });
          if (this.#size + peer.length + 1 < trimSize) return;
          // Merge exactly this transaction's log, never a snapshot of one tab's
          // live document. Keep the generated key monotonic for legacy readers.
          read(log.getAll(), (rows) => {
            read(log.add(Y.mergeUpdates(rows)), (key) => {
              log.delete(IDBKeyRange.upperBound(key, true));
              lastKey = Number(key);
              compacted = true;
            });
          });
        });
      },
      this.#opening,
    );
    this.#lastKey = lastKey;
    this.#size = compacted ? 1 : this.#size + peer.length + Number(!checkpoint);
    if (confirmed) this.#confirmedStamp = entry;
    this.#apply(peer);
    if (
      checkpoint &&
      peer.length &&
      !hasUnconfirmedContent(this.document, entry)
    ) {
      this.checkpoint(entry);
    }
  }

  async finishHydration() {
    await this.#writes;
    this.#opening = undefined;
    if (this.#failure) throw this.#failure;
  }

  async destroy() {
    this.document.off("update", this.#append);
    // A peer row discovered by a checkpoint can enqueue its final recheck.
    let pending;
    do {
      pending = this.#writes;
      await pending;
    } while (pending !== this.#writes);
    if (this.#db) {
      this.#db.onversionchange = null;
      this.#db.onclose = null;
      this.#db.close();
      this.#db = undefined;
    }
  }
}
