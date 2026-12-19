import type { Citation, Scope } from "./model";

const database = (accountId: string) =>
  "linger.vault-citations.v1:" + encodeURIComponent(accountId);
const store = "citations";
export class CitationConflict extends Error {}

export function clearVaultCitations(accountId: string) {
  if (typeof indexedDB !== "undefined")
    indexedDB.deleteDatabase(database(accountId));
}

// One short transaction per edit. Reads and network checks happen outside the
// transaction, so compare the row token again before committing across windows.
function transaction(
  scope: Scope,
  edit?: (rows: Citation[]) => Citation[],
  signal?: AbortSignal,
): Promise<Citation[]> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const open = indexedDB.open(database(scope.accountId), 1);
    open.onupgradeneeded = () => open.result.createObjectStore(store);
    open.onerror = () => reject(open.error ?? new Error("Storage unavailable"));
    open.onsuccess = () => {
      const db = open.result;
      try {
        signal?.throwIfAborted();
        const tx = db.transaction(store, edit ? "readwrite" : "readonly");
        const bucket = tx.objectStore(store);
        const key = [scope.tenantId, scope.actorId];
        const request = bucket.get(key);
        let rows: Citation[];
        const abort = () => tx.abort();
        signal?.addEventListener("abort", abort, { once: true });
        tx.onabort = () => {
          signal?.removeEventListener("abort", abort);
          reject(tx.error ?? new Error("Aborted"));
        };
        tx.oncomplete = () => {
          signal?.removeEventListener("abort", abort);
          resolve(rows);
        };
        request.onsuccess = () => {
          try {
            rows = request.result ?? [];
            if (edit) {
              rows = edit(rows);
              bucket.put(rows, key);
            }
          } catch (error) {
            reject(error);
            tx.abort();
          }
        };
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export function listCitations(scope: Scope) {
  return transaction(scope);
}

export function saveCitation(
  scope: Scope,
  previous: Citation | undefined,
  next: Citation | undefined,
  signal?: AbortSignal,
) {
  return transaction(
    scope,
    (rows) => {
      if (
        previous &&
        !rows.some(
          (row) => row.id === previous.id && row.changeId === previous.changeId,
        )
      ) {
        throw new CitationConflict();
      }
      const remaining = rows.filter((row) => row.id !== previous?.id);
      if (!next) return remaining;
      const sameClaim = (row: Citation) =>
        row.target.id === next.target.id &&
        row.target.kind === next.target.kind &&
        row.targetVersion === next.targetVersion &&
        row.claim.start === next.claim.start;
      const duplicate = remaining.some(
        (row) =>
          sameClaim(row) &&
          row.source.vaultId === next.source.vaultId &&
          row.source.relativePath === next.source.relativePath &&
          row.current.quote.start === next.current.quote.start,
      );
      if (duplicate) throw new CitationConflict();
      // A conclusion can cite several files. A second link cannot bypass a lock.
      const locked = previous
        ? next.locked
        : remaining.some((row) => sameClaim(row) && row.locked);
      const siblings = remaining.map((row) =>
        sameClaim(row) && row.locked !== locked
          ? { ...row, locked, changeId: crypto.randomUUID() }
          : row,
      );
      return [{ ...next, locked, changeId: crypto.randomUUID() }, ...siblings];
    },
    signal,
  );
}
