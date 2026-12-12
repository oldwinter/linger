import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import {
  ArtifactPreviewCache,
  type CachedArtifactContent,
} from "./artifact-preview-cache";

type Key = "k1" | "k2" | "k3";

type Act =
  | { op: "startGet"; key: Key; payloadBytes: number; textChars: number }
  | { op: "abortReader"; readerId: number }
  | { op: "resolveLoad"; loadId: number }
  | { op: "rejectLoad"; loadId: number }
  | { op: "clear" };

type Reply =
  | {
      op: "startGet";
      hit: boolean;
      readerId?: number;
      loadId?: number;
      generation?: number;
    }
  | { op: "abortReader"; outcome: string }
  | { op: "resolveLoad"; settled: number }
  | { op: "rejectLoad"; settled: number }
  | { op: "clear"; revision: number };

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingLoad {
  readonly id: number;
  readonly key: Key;
  readonly generation: number;
  readonly payloadBytes: number;
  readonly textChars: number;
  readonly signal: AbortSignal;
  readonly deferred: Deferred<CachedArtifactContent>;
  settled: boolean;
}
interface PendingReader {
  readonly id: number;
  readonly key: Key;
  readonly loadId: number;
  readonly generation: number;
  readonly controller: AbortController;
  readonly promise: Promise<{
    ok: boolean;
    errorName?: string;
    revisionTag?: number;
  }>;
  settled: boolean;
  abortedByCaller: boolean;
  result?: { ok: boolean; errorName?: string; revisionTag?: number };
}

interface Snap {
  readonly revision: number;
  readonly entryCount: number;
  readonly reportedBytes: number;
  readonly actualBytes: number;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly transferCount: number;
  readonly danglingUnabortedLoads: number;
  readonly prematurelyAbortedLoads: number;
  readonly staleHitDetected: boolean;
  readonly abortedReaderSucceeded: boolean;
  readonly stuckReaderAfterLoadSettled: boolean;
}

const MAX_BYTES = 100;
const MAX_ENTRIES = 2;

function retainedSize(content: CachedArtifactContent): number {
  return content.blob.size + (content.textContent?.length ?? 0) * 2;
}

function makeContent(
  bytes: number,
  textChars: number,
  tag: number,
): CachedArtifactContent {
  return {
    blob: new Blob([new Uint8Array(bytes)]),
    mediaType: "text/plain",
    ...(textChars > 0 ? { textContent: "x".repeat(textChars) } : {}),
    readingPosition: { pageNumber: tag },
  };
}

class CacheHarness {
  readonly cache = new ArtifactPreviewCache(MAX_BYTES, MAX_ENTRIES);
  nextLoadId = 1;
  nextReaderId = 1;
  readonly loads: PendingLoad[] = [];
  readonly readers: PendingReader[] = [];
  staleHitDetected = false;
  abortedReaderSucceeded = false;

  private internals(): {
    entries: Map<string, CachedArtifactContent>;
    transfers: Map<string, { readers: number }>;
    bytes: number;
  } {
    return this.cache as unknown as {
      entries: Map<string, CachedArtifactContent>;
      transfers: Map<string, { readers: number }>;
      bytes: number;
    };
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "startGet": {
        const ac = new AbortController();
        const gen = this.cache.revision;
        let createdLoad: PendingLoad | undefined;
        const loadStarted = createDeferred<void>();

        const rawPromise = this.cache.get(
          a.key,
          ac.signal,
          (upstreamSignal) => {
            const deferred = createDeferred<CachedArtifactContent>();
            createdLoad = {
              id: this.nextLoadId++,
              key: a.key,
              generation: gen,
              payloadBytes: a.payloadBytes,
              textChars: a.textChars,
              signal: upstreamSignal,
              deferred,
              settled: false,
            };
            this.loads.push(createdLoad);
            loadStarted.resolve();
            return deferred.promise;
          },
        );

        // Flush microtasks so either a cache hit resolves or `load` starts or joins an existing transfer.
        let hitContent: CachedArtifactContent | undefined;
        let hitResolved = false;
        const wrapped = rawPromise.then(
          (content) => {
            hitContent = content;
            hitResolved = true;
            return {
              ok: true,
              revisionTag: content.readingPosition.pageNumber,
            };
          },
          (error: unknown) => ({
            ok: false,
            errorName: error instanceof Error ? error.name : String(error),
          }),
        );

        // Give Promise.resolve().then(() => load(...)) microtasks a chance to fire.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        if (hitResolved && !createdLoad) {
          // A hit from get() called at revision `gen` must never serve an entry
          // created strictly before `gen` (a pre-clear entry).
          if (
            hitContent &&
            hitContent.readingPosition.pageNumber !== undefined &&
            hitContent.readingPosition.pageNumber < gen
          ) {
            this.staleHitDetected = true;
          }
          return {
            op: "startGet",
            hit: true,
            generation: hitContent?.readingPosition.pageNumber,
          };
        }

        const activeLoad =
          createdLoad ??
          [...this.loads]
            .reverse()
            .find((l) => l.key === a.key && !l.settled && !l.signal.aborted);

        const reader: PendingReader = {
          id: this.nextReaderId++,
          key: a.key,
          loadId: activeLoad?.id ?? -1,
          generation: gen,
          controller: ac,
          promise: wrapped,
          settled: false,
          abortedByCaller: false,
        };
        void wrapped.then((res) => {
          reader.settled = true;
          reader.result = res;
          if (reader.abortedByCaller && res.ok) {
            this.abortedReaderSucceeded = true;
          }
        });
        this.readers.push(reader);
        return {
          op: "startGet",
          hit: false,
          readerId: reader.id,
          loadId: reader.loadId,
        };
      }

      case "abortReader": {
        const reader = this.readers.find(
          (r) => r.id === a.readerId && !r.settled,
        );
        if (!reader) return { op: "abortReader", outcome: "missing" };
        reader.abortedByCaller = true;
        reader.controller.abort();
        const res = await reader.promise;
        return {
          op: "abortReader",
          outcome: res.ok ? "ok" : (res.errorName ?? "err"),
        };
      }

      case "resolveLoad": {
        const load = this.loads.find((l) => l.id === a.loadId && !l.settled);
        if (!load) return { op: "resolveLoad", settled: 0 };
        load.settled = true;
        load.deferred.resolve(
          makeContent(load.payloadBytes, load.textChars, load.generation),
        );
        const attached = this.readers.filter(
          (r) => r.loadId === load.id && !r.settled,
        );
        await Promise.all(attached.map((r) => r.promise));
        await Promise.resolve();
        await Promise.resolve();
        return { op: "resolveLoad", settled: attached.length };
      }

      case "rejectLoad": {
        const load = this.loads.find((l) => l.id === a.loadId && !l.settled);
        if (!load) return { op: "rejectLoad", settled: 0 };
        load.settled = true;
        load.deferred.reject(new Error("network failed"));
        const attached = this.readers.filter(
          (r) => r.loadId === load.id && !r.settled,
        );
        await Promise.all(attached.map((r) => r.promise));
        await Promise.resolve();
        await Promise.resolve();
        return { op: "rejectLoad", settled: attached.length };
      }

      case "clear": {
        this.cache.clear();
        const active = this.readers.filter((r) => !r.settled);
        await Promise.all(active.map((r) => r.promise));
        await Promise.resolve();
        return { op: "clear", revision: this.cache.revision };
      }
    }
  }

  observe(): Snap {
    const internal = this.internals();
    let actualBytes = 0;
    for (const content of internal.entries.values()) {
      actualBytes += retainedSize(content);
    }

    let danglingUnabortedLoads = 0;
    let prematurelyAbortedLoads = 0;
    let stuckReaderAfterLoadSettled = false;

    for (const load of this.loads) {
      const liveReaders = this.readers.filter(
        (r) => r.loadId === load.id && !r.settled && !r.abortedByCaller,
      );
      if (!load.settled && liveReaders.length === 0 && !load.signal.aborted) {
        danglingUnabortedLoads += 1;
      }
      if (
        !load.settled &&
        liveReaders.length > 0 &&
        load.generation === this.cache.revision &&
        load.signal.aborted
      ) {
        prematurelyAbortedLoads += 1;
      }
      if (load.settled && liveReaders.length > 0) {
        stuckReaderAfterLoadSettled = true;
      }
    }

    return {
      revision: this.cache.revision,
      entryCount: internal.entries.size,
      reportedBytes: internal.bytes,
      actualBytes,
      maxBytes: MAX_BYTES,
      maxEntries: MAX_ENTRIES,
      transferCount: internal.transfers.size,
      danglingUnabortedLoads,
      prematurelyAbortedLoads,
      staleHitDetected: this.staleHitDetected,
      abortedReaderSucceeded: this.abortedReaderSucceeded,
      stuckReaderAfterLoadSettled,
    };
  }
}

const cacheHost = host<CacheHarness, Act, Reply, Snap>({
  open: () => new CacheHarness(),
  act: (app, a) => app.perform(a),
  round: (app, actions) => Promise.all(actions.map((a) => app.perform(a))),
  observe: (app) => app.observe(),
});

export default test<Act, Record<string, never>, { cache: typeof cacheHost }>({
  id: "artifact-preview-cache",
  maxSteps: 14,
  concurrency: 2,
  hosts: { cache: cacheHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.cache;
    const out: Choice<Act>[] = [
      choice({ op: "startGet", key: "k1", payloadBytes: 40, textChars: 5 }, 3),
      choice({ op: "startGet", key: "k2", payloadBytes: 60, textChars: 0 }, 2),
      choice({ op: "startGet", key: "k3", payloadBytes: 120, textChars: 0 }),
      choice({ op: "clear" }),
    ];
    for (const r of app.readers) {
      if (!r.settled) {
        out.push(choice({ op: "abortReader", readerId: r.id }, 2));
      }
    }
    for (const l of app.loads) {
      if (!l.settled) {
        out.push(choice({ op: "resolveLoad", loadId: l.id }, 3));
        out.push(choice({ op: "rejectLoad", loadId: l.id }));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.cache.send(a);
  },
  check(w) {
    const s = w.snapshots.cache;
    expect(s.reportedBytes, "bytes-accounting-matches-entries").toEqual(
      s.actualBytes,
    );
    assert(
      s.actualBytes <= s.maxBytes,
      "bytes-within-budget",
      `actualBytes=${s.actualBytes} > maxBytes=${s.maxBytes}`,
    );
    assert(
      s.entryCount <= s.maxEntries,
      "entries-within-budget",
      `entryCount=${s.entryCount} > maxEntries=${s.maxEntries}`,
    );
    expect(s.danglingUnabortedLoads, "no-dangling-unaborted-loads").toEqual(0);
    expect(s.prematurelyAbortedLoads, "no-premature-abort").toEqual(0);
    assert(!s.staleHitDetected, "no-stale-hit-after-clear");
    assert(!s.abortedReaderSucceeded, "aborted-reader-never-succeeds");
    assert(!s.stuckReaderAfterLoadSettled, "no-stuck-reader");
  },
});
