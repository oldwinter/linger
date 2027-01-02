// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as T from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as preload from "@/app/vite-preload-recovery";
import {
  acquireSharedFigureCache,
  clearFigureByteCache,
  cloneFigureInstance,
  DEFAULT_FIGURE_CACHE_CAPACITY,
  disposeFigureCache,
  FigureCache,
  getFigureByteCacheSize,
  getSharedFigureCacheStats,
  loadFigure,
  MAX_CONCURRENT_FIGURE_LOADS,
  preloadFigureAndDecoder,
  releaseSharedFigureCache,
  SOLOIST_FIGURES,
} from "./figure-model";

function makeMockFigure(id: string, height = 1.6, minY = 0) {
  const geo = new T.BoxGeometry(0.6, height, 0.5);
  geo.translate(0.1, minY + height / 2, -0.05);
  const mat = new T.MeshStandardMaterial({ color: "#88c0d0" });
  const mesh = new T.Mesh(geo, mat);
  mesh.name = id;
  mesh.frustumCulled = false;
  const group = new T.Group();
  group.add(mesh);
  return {
    gltf: { scene: group } as GLTF,
    group,
    mesh,
    geo,
    mat,
  };
}

afterEach(() => {
  disposeFigureCache();
  clearFigureByteCache();
  vi.restoreAllMocks();
});

describe("Shared LRU FigureCache & concurrency queue", () => {
  it("uses default capacity 28, max 4 concurrent loads, and computes bounds once on decode", async () => {
    const cache = new FigureCache();
    expect(cache.capacity).toBe(DEFAULT_FIGURE_CACHE_CAPACITY);
    expect(cache.capacity).toBe(28);
    expect(cache.maxConcurrent).toBe(MAX_CONCURRENT_FIGURE_LOADS);
    expect(cache.maxConcurrent).toBe(4);

    const mock = makeMockFigure("band_01", 1.6, 0.2);
    const loadSpy = vi
      .spyOn(GLTFLoader.prototype, "loadAsync")
      .mockResolvedValue(mock.gltf);

    const t1 = await cache.loadTemplate("band_01");
    const t2 = await cache.loadTemplate("band_01");

    expect(t1).toBe(t2);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(t1.bounds.height).toBeCloseTo(1.6, 4);
    expect(t1.bounds.min.y).toBeCloseTo(0.2, 4);
    expect(t1.bounds.groundOffset).toBeCloseTo(-0.2, 4);
    expect(t1.bounds.deskScale).toBeGreaterThan(0);
    expect(t1.bounds.deskScale * 1.6).toBeLessThanOrEqual(0.3201);
    expect(cache.stats()).toMatchObject({
      cached: 1,
      hits: 1,
      misses: 1,
    });

    cache.dispose();
  });

  it("deduplicates concurrent in-flight loads for the same figure ID", async () => {
    let resolveLoad!: (value: GLTF) => void;
    const mock = makeMockFigure("beat_12");
    const loadSpy = vi
      .spyOn(GLTFLoader.prototype, "loadAsync")
      .mockImplementation(
        () =>
          new Promise<GLTF>((resolve) => {
            resolveLoad = resolve;
          }),
      );

    const cache = new FigureCache();
    const p1 = cache.loadTemplate("beat_12", { priority: 10 });
    const p2 = cache.loadTemplate("beat_12", { priority: 80 });
    const p3 = cache.loadTemplate("beat_12", { priority: 50 });

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(cache.stats().inFlight).toBe(1);
    resolveLoad(mock.gltf);

    const [t1, t2, t3] = await Promise.all([p1, p2, p3]);
    expect(t1).toBe(t2);
    expect(t2).toBe(t3);
    expect(cache.stats().inFlight).toBe(0);
    expect(cache.stats().cached).toBe(1);

    cache.dispose();
  });

  it("caps concurrent GLB fetches at 4 and dispatches higher-priority queued figures first", async () => {
    const active: string[] = [];
    let maxObserved = 0;
    const startedOrder: string[] = [];
    const resolvers = new Map<string, () => void>();

    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation((url) => {
      const match = /(?:band|beat|note)_\d\d/.exec(url);
      const id = match?.[0] ?? "note_01";
      active.push(id);
      startedOrder.push(id);
      maxObserved = Math.max(maxObserved, active.length);
      const mock = makeMockFigure(id);
      return new Promise<GLTF>((resolve) => {
        resolvers.set(id, () => {
          const idx = active.indexOf(id);
          if (idx >= 0) active.splice(idx, 1);
          resolve(mock.gltf);
        });
      });
    });

    const cache = new FigureCache({ maxConcurrent: 4, capacity: 28 });
    const ids = [
      "band_01",
      "beat_12",
      "note_01",
      "band_02",
      "band_03",
      "band_04",
      "band_05",
    ];

    const promises = [
      cache.loadTemplate(ids[0]!, { priority: 10 }),
      cache.loadTemplate(ids[1]!, { priority: 10 }),
      cache.loadTemplate(ids[2]!, { priority: 10 }),
      cache.loadTemplate(ids[3]!, { priority: 10 }),
      cache.loadTemplate(ids[4]!, { priority: 10 }),
      cache.loadTemplate(ids[5]!, { priority: 90 }), // selected agent priority
      cache.loadTemplate(ids[6]!, { priority: 50 }), // focused floor priority
    ];

    // Wait a microtask for non-soloists to resolve MeshoptDecoder singleton.
    await vi.waitFor(() => expect(startedOrder.length).toBe(4));
    expect(maxObserved).toBe(4);
    expect(cache.stats().inFlight).toBe(4);
    expect(cache.stats().queued).toBe(3);

    // Finish first in-flight job -> band_04 (priority 90) must launch before band_05 (50) and band_03 (10).
    resolvers.get(startedOrder[0]!)!();
    await vi.waitFor(() => expect(startedOrder.length).toBe(5));
    expect(startedOrder[4]).toBe("band_04");

    // Finish next -> band_05 (priority 50) must launch before band_03 (10).
    resolvers.get(startedOrder[1]!)!();
    await vi.waitFor(() => expect(startedOrder.length).toBe(6));
    expect(startedOrder[5]).toBe("band_05");

    // Finish remaining jobs cleanly across async queue turns.
    while (
      cache.stats().inFlight > 0 ||
      cache.stats().queued > 0 ||
      resolvers.size > 0
    ) {
      for (const [key, done] of [...resolvers]) {
        resolvers.delete(key);
        done();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all(promises);
    expect(maxObserved).toBe(4);
    expect(cache.stats().cached).toBe(7);

    cache.dispose();
  });

  it("evicts LRU templates past capacity and defers GPU disposal while clones remain mounted", async () => {
    const disposed = new Map<string, number>();
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(
      async (url) => {
        const id = /(?:band|beat|note)_\d\d/.exec(url)?.[0] ?? "band_01";
        const mock = makeMockFigure(id);
        mock.geo.addEventListener("dispose", () => {
          disposed.set(id, (disposed.get(id) ?? 0) + 1);
        });
        return mock.gltf;
      },
    );

    const cache = new FigureCache({ capacity: 3 });
    const instA = await cache.instantiate("band_01");
    await cache.loadTemplate("beat_12");
    await cache.loadTemplate("note_01");
    // Touch band_01 so beat_12 becomes least-recently used.
    await cache.loadTemplate("band_01");
    // Loading a 4th evicts beat_12 immediately (0 active instances).
    await cache.loadTemplate("band_02");

    expect(cache.has("beat_12")).toBe(false);
    expect(disposed.get("beat_12")).toBe(1);
    expect(cache.stats().evictions).toBe(1);

    // Loading 2 more evicts note_01 and band_01, but band_01 has an active clone!
    await cache.loadTemplate("band_03");
    await cache.loadTemplate("band_04");
    expect(cache.has("band_01")).toBe(false);
    expect(disposed.get("band_01") ?? 0).toBe(0);

    // Releasing instA finally disposes the evicted template's GPU geometry.
    instA.release();
    expect(disposed.get("band_01")).toBe(1);

    cache.dispose();
    expect(disposed.get("band_02")).toBe(1);
    expect(disposed.get("band_03")).toBe(1);
    expect(disposed.get("band_04")).toBe(1);
  });

  it("cancels queued and pre-aborted loads cleanly via AbortSignal without fetching", async () => {
    const resolvers: (() => void)[] = [];
    const loadSpy = vi
      .spyOn(GLTFLoader.prototype, "loadAsync")
      .mockImplementation((url) => {
        const id = /(?:band|beat|note)_\d\d/.exec(url)?.[0] ?? "band_01";
        const mock = makeMockFigure(id);
        return new Promise<GLTF>((resolve) => {
          resolvers.push(() => resolve(mock.gltf));
        });
      });

    const cache = new FigureCache({ maxConcurrent: 1 });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      cache.loadTemplate("band_01", { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(loadSpy).not.toHaveBeenCalled();

    const first = cache.loadTemplate("band_01");
    const queuedAbort = new AbortController();
    const second = cache.loadTemplate("beat_12", {
      signal: queuedAbort.signal,
    });
    expect(cache.stats().queued).toBe(1);
    queuedAbort.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(cache.stats().queued).toBe(0);

    resolvers[0]!();
    await first;
    // beat_12 was aborted while queued so it was never fetched.
    expect(loadSpy).toHaveBeenCalledTimes(1);

    cache.dispose();
  });

  it("clones instances sharing BufferGeometry & Material with frustumCulled=true", async () => {
    const mock = makeMockFigure("band_01");
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockResolvedValue(mock.gltf);

    const cache = new FigureCache();
    const template = await cache.loadTemplate("band_01");
    const a = cloneFigureInstance(template);
    const b = cloneFigureInstance(template);

    const meshA = a.root.getObjectByName("band_01") as T.Mesh;
    const meshB = b.root.getObjectByName("band_01") as T.Mesh;

    expect(a.root).not.toBe(b.root);
    expect(meshA).not.toBe(meshB);
    expect(meshA.geometry).toBe(mock.geo);
    expect(meshB.geometry).toBe(mock.geo);
    expect(meshA.material).toBe(mock.mat);
    expect(meshB.material).toBe(mock.mat);
    expect(meshA.frustumCulled).toBe(true);
    expect(meshB.frustumCulled).toBe(true);

    const geoDispose = vi.spyOn(mock.geo, "dispose");
    const matDispose = vi.spyOn(mock.mat, "dispose");
    a.release();
    expect(geoDispose).not.toHaveBeenCalled();
    expect(matDispose).not.toHaveBeenCalled();

    b.release();
    cache.dispose();
    expect(geoDispose).toHaveBeenCalledOnce();
    expect(matDispose).toHaveBeenCalledOnce();
  });

  it("releases 100% of GPU dispose listeners across 8 mount/unmount cycles (0/8 WebGLRenderer retention)", async () => {
    const remainingListeners: number[] = [];

    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(
      async (url) => {
        const id = /(?:band|beat|note)_\d\d/.exec(url)?.[0] ?? "band_01";
        const mock = makeMockFigure(id);
        const idx = remainingListeners.length;
        remainingListeners.push(2);
        const onDispose = () => {
          remainingListeners[idx] = (remainingListeners[idx] ?? 0) - 1;
        };
        mock.geo.addEventListener("dispose", onDispose);
        mock.mat.addEventListener("dispose", onDispose);
        return mock.gltf;
      },
    );

    for (let cycle = 0; cycle < 8; cycle++) {
      const cache = acquireSharedFigureCache();
      const inst1 = await cache.instantiate("band_01");
      const inst2 = await cache.instantiate("beat_12");
      inst1.release();
      inst2.release();
      releaseSharedFigureCache();
    }

    expect(remainingListeners.length).toBe(16);
    expect(remainingListeners.every((count) => count === 0)).toBe(true);
    expect(getSharedFigureCacheStats().cached).toBe(0);
  });

  it("keeps the 3 uncompressed soloists isolated from MeshoptDecoder and untouched on disk", async () => {
    const preloadSpy = vi.spyOn(preload, "withLocalPreloadRetry");
    vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(
      async (url) => {
        const id = /(?:band|beat|note)_\d\d/.exec(url)?.[0] ?? "band_01";
        return makeMockFigure(id).gltf;
      },
    );

    const cache = new FigureCache();
    for (const id of SOLOIST_FIGURES) {
      await cache.loadTemplate(id);
    }
    expect(preloadSpy).not.toHaveBeenCalled();
    cache.dispose();

    // Verify all 3 soloist GLB binaries remain uncompressed glTF without EXT_meshopt_compression.
    for (const id of ["band_01", "beat_12", "note_01"]) {
      const bytes = readFileSync(
        join(
          process.cwd(),
          "src/features/agent-tower-lingerx/pocket/figures",
          `${id}.glb`,
        ),
      );
      const jsonLen = bytes.readUInt32LE(12);
      const headerJson = bytes.subarray(20, 20 + jsonLen).toString("utf8");
      expect(headerJson).not.toContain("EXT_meshopt_compression");
      expect(headerJson).toContain(id);
    }
  });

  it("surfaces optional decoder load failure deterministically even after an earlier compressed figure load", async () => {
    // 1. Prime the singleton meshoptLoader by loading a compressed figure first.
    const loadSpy = vi
      .spyOn(GLTFLoader.prototype, "loadAsync")
      .mockResolvedValue(makeMockFigure("band_02").gltf);
    const cache = new FigureCache();
    await cache.loadTemplate("band_02");
    expect(loadSpy).toHaveBeenCalledTimes(1);
    cache.dispose();

    // 2. Without resetting module state, simulate optional decoder unavailability.
    loadSpy.mockClear();
    loadSpy.mockRejectedValue(new Error("Model requested"));
    const preloadSpy = vi
      .spyOn(preload, "withLocalPreloadRetry")
      .mockRejectedValueOnce(new Error("Optional chunk unavailable"));

    await expect(loadFigure("note_02")).rejects.toThrow(
      "Optional chunk unavailable",
    );
    expect(loadSpy).not.toHaveBeenCalled();

    // 3. The 3 uncompressed soloists still bypass the optional decoder.
    for (const id of ["band_01", "beat_12", "note_01"]) {
      await expect(loadFigure(id)).rejects.toThrow("Model requested");
    }
    expect(preloadSpy).toHaveBeenCalledOnce();
    expect(loadSpy).toHaveBeenCalledTimes(3);

    // 4. Subsequent compressed load recovers cleanly (no poisoned cache).
    preloadSpy.mockRestore();
    loadSpy.mockResolvedValue(makeMockFigure("note_02").gltf);
    const recovered = await loadFigure("note_02");
    expect(recovered.getObjectByName("note_02")).toBeTruthy();
  });

  it("caches raw GLB bytes in a pure-JS LRU cache across GPU cache disposal cycles", async () => {
    const fetchSpy = vi
      .spyOn(T.FileLoader.prototype, "loadAsync")
      .mockResolvedValue(new ArrayBuffer(32));
    const parseSpy = vi
      .spyOn(GLTFLoader.prototype, "parseAsync")
      .mockImplementation(async () => makeMockFigure("band_01").gltf);

    // Preload warms pure-JS byte cache with 0 GPU instances created.
    await preloadFigureAndDecoder("band_01");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getFigureByteCacheSize()).toBe(1);

    // Repeated mount/unmount cycles re-parse from cached bytes with zero extra fetches.
    for (let cycle = 0; cycle < 4; cycle++) {
      const cache = acquireSharedFigureCache();
      const inst = await cache.instantiate("band_01", { useByteCache: true });
      inst.release();
      releaseSharedFigureCache();
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(4);
    expect(getSharedFigureCacheStats().cached).toBe(0);
  });
});
