import * as T from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { disposeTree } from "../geometry";
import { figureUrl } from "./figures";

export const SOLOIST_FIGURES: ReadonlySet<string> = new Set([
  "band_01",
  "beat_12",
  "note_01",
]);

export const DEFAULT_FIGURE_CACHE_CAPACITY = 28;
export const DEFAULT_FIGURE_BYTE_CACHE_CAPACITY = 24;
export const MAX_CONCURRENT_FIGURE_LOADS = 4;

const DESK_ROTATION_Y = 0.09;
const SEATED_ACTOR_HEIGHT = 1.44;

export interface FigureBounds {
  readonly min: T.Vector3;
  readonly max: T.Vector3;
  readonly size: T.Vector3;
  readonly center: T.Vector3;
  readonly groundOffset: number;
  readonly height: number;
  readonly deskScale: number;
  readonly deskOffset: T.Vector3;
  readonly actorScale: number;
}

export interface FigureTemplate {
  readonly id: string;
  readonly scene: T.Group;
  readonly bounds: FigureBounds;
}

export interface FigureInstance {
  readonly id: string;
  readonly root: T.Group;
  readonly bounds: FigureBounds;
  readonly release: () => void;
}

export interface FigureLoadOptions {
  priority?: number;
  signal?: AbortSignal;
  useByteCache?: boolean;
}

export interface FigureCacheStats {
  readonly cached: number;
  readonly capacity: number;
  readonly inFlight: number;
  readonly queued: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly activeInstances: number;
}

export interface FigureCacheOptions {
  capacity?: number;
  maxConcurrent?: number;
}

type MeshoptDecoderType = Awaited<
  typeof import("three/examples/jsm/libs/meshopt_decoder.module.js")
>["MeshoptDecoder"];

let sharedManager: T.LoadingManager | undefined;
let sharedFileLoader: T.FileLoader | undefined;
let rawLoader: GLTFLoader | undefined;
let meshoptLoader: GLTFLoader | undefined;
let attachedMeshoptDecoder: MeshoptDecoderType | undefined;
const allowedAssetUrls = new Set<string>();
const figureByteCache = new Map<string, Promise<ArrayBuffer>>();

function ensureSharedManager(): T.LoadingManager {
  if (sharedManager) return sharedManager;
  sharedManager = new T.LoadingManager().setURLModifier((url) => {
    if (
      !allowedAssetUrls.has(url) ||
      new URL(url, location.href).origin !== location.origin
    ) {
      throw Error("Only bundled figures are allowed");
    }
    return url;
  });
  return sharedManager;
}

function getSharedFileLoader(): T.FileLoader {
  sharedFileLoader ??= new T.FileLoader(ensureSharedManager()).setResponseType(
    "arraybuffer",
  );
  return sharedFileLoader;
}

function evictFigureByteCache(keepId: string) {
  while (figureByteCache.size > DEFAULT_FIGURE_BYTE_CACHE_CAPACITY) {
    let oldestKey: string | undefined;
    for (const key of figureByteCache.keys()) {
      if (key !== keepId) {
        oldestKey = key;
        break;
      }
    }
    if (!oldestKey) break;
    figureByteCache.delete(oldestKey);
  }
}

export function fetchFigureBytes(id: string): Promise<ArrayBuffer> {
  const asset = figureUrl(id);
  if (!asset) return Promise.reject(Error("Unknown figure"));
  const existing = figureByteCache.get(id);
  if (existing) {
    figureByteCache.delete(id);
    figureByteCache.set(id, existing);
    return existing;
  }
  allowedAssetUrls.add(asset);
  const task = getSharedFileLoader()
    .loadAsync(asset)
    .then((data) => {
      if (data instanceof ArrayBuffer) return data;
      throw Error("Expected binary figure buffer");
    })
    .catch((error) => {
      if (figureByteCache.get(id) === task) figureByteCache.delete(id);
      throw error;
    });
  figureByteCache.set(id, task);
  evictFigureByteCache(id);
  return task;
}

/**
 * Pure-JS preloader warming both the optional MeshoptDecoder chunk (for non-
 * soloists) and the raw GLB ArrayBuffer bytes without allocating GPU objects.
 */
export async function preloadFigureAndDecoder(id: string): Promise<void> {
  if (!figureUrl(id)) return;
  const tasks: Promise<unknown>[] = [fetchFigureBytes(id).catch(() => {})];
  if (!SOLOIST_FIGURES.has(id)) {
    tasks.push(getMeshoptLoader().catch(() => {}));
  }
  await Promise.all(tasks);
}

export function clearFigureByteCache(): void {
  figureByteCache.clear();
}

export function getFigureByteCacheSize(): number {
  return figureByteCache.size;
}

function getRawLoader(): GLTFLoader {
  rawLoader ??= new GLTFLoader(ensureSharedManager());
  return rawLoader;
}

async function getMeshoptLoader(): Promise<GLTFLoader> {
  // Rely on ESM's native module cache via withLocalPreloadRetry rather than a
  // separate module-level promise so transient preload failures are never
  // cached and isolated callers/tests remain order-independent.
  const { MeshoptDecoder } = await withLocalPreloadRetry(
    () => import("three/examples/jsm/libs/meshopt_decoder.module.js"),
  );
  if (!meshoptLoader) {
    meshoptLoader = new GLTFLoader(ensureSharedManager());
  }
  if (attachedMeshoptDecoder !== MeshoptDecoder) {
    meshoptLoader.setMeshoptDecoder(MeshoptDecoder);
    attachedMeshoptDecoder = MeshoptDecoder;
  }
  return meshoptLoader;
}

async function fetchFigureScene(
  id: string,
  useByteCache = false,
): Promise<T.Group> {
  const asset = figureUrl(id);
  if (!asset) throw Error("Unknown figure");
  allowedAssetUrls.add(asset);
  const loader = SOLOIST_FIGURES.has(id)
    ? getRawLoader()
    : await getMeshoptLoader();
  if (useByteCache || figureByteCache.has(id)) {
    const bytes = await fetchFigureBytes(id);
    // Pass a fresh copy so worker/parser transfer never detaches cached bytes.
    const gltf: GLTF = await loader.parseAsync(bytes.slice(0), asset);
    return gltf.scene;
  }
  const gltf: GLTF = await loader.loadAsync(asset);
  return gltf.scene;
}

/**
 * Compute exact unposed bounds + precomputed desk-stand fit once on decode.
 * Matches `fitDesk` vertex-level clearance without per-frame Box3 recalculations.
 */
export function computeFigureBounds(scene: T.Group): FigureBounds {
  const prevRotY = scene.rotation.y;
  const prevPos = scene.position.clone();
  const prevScale = scene.scale.clone();

  scene.position.set(0, 0, 0);
  scene.rotation.y = 0;
  scene.scale.setScalar(1);
  scene.updateMatrixWorld(true);

  const bounds = new T.Box3().setFromObject(scene, true);
  const min = bounds.min.clone();
  const max = bounds.max.clone();
  const size = bounds.getSize(new T.Vector3());
  const center = bounds.getCenter(new T.Vector3());
  const height = Math.max(0, max.y - min.y);
  const groundOffset = -min.y;
  const actorScale = height > 0 ? SEATED_ACTOR_HEIGHT / height : 1;

  // Precompute the slightly turned desk-stand fit once using real vertices.
  scene.rotation.y = DESK_ROTATION_Y;
  scene.updateMatrixWorld(true);
  const deskBounds = new T.Box3().setFromObject(scene, true);
  const deskCenter = deskBounds.getCenter(new T.Vector3());
  const deskSize = deskBounds.getSize(new T.Vector3());
  const point = new T.Vector3();
  let radius = 0;
  scene.traverse((obj) => {
    if (!(obj instanceof T.Mesh)) return;
    const position = obj.geometry?.getAttribute?.("position");
    if (!position) return;
    for (let i = 0; i < position.count; i++) {
      point.fromBufferAttribute(position, i).applyMatrix4(obj.matrixWorld);
      if (point.y < deskBounds.min.y + 0.02) {
        radius = Math.max(
          radius,
          Math.hypot(point.x - deskCenter.x, point.z - deskCenter.z),
        );
      }
    }
  });
  const scaleCandidates = [
    deskSize.x > 0 ? 0.35 / deskSize.x : Infinity,
    deskSize.y > 0 ? 0.32 / deskSize.y : Infinity,
    deskSize.z > 0 ? 0.3 / deskSize.z : Infinity,
    radius > 0 ? 0.128 / radius : Infinity,
  ];
  const finiteMin = Math.min(...scaleCandidates);
  const deskScale = Number.isFinite(finiteMin) ? finiteMin : 0.2;
  const deskOffset = new T.Vector3(
    -deskCenter.x,
    -deskBounds.min.y,
    -deskCenter.z,
  ).multiplyScalar(deskScale);

  // Restore original scene transform cleanly.
  scene.position.copy(prevPos);
  scene.rotation.y = prevRotY;
  scene.scale.copy(prevScale);
  scene.updateMatrixWorld(true);

  return {
    min,
    max,
    size,
    center,
    groundOffset,
    height,
    deskScale,
    deskOffset,
    actorScale,
  };
}

/**
 * Clone a decoded template's scene graph while sharing underlying
 * `BufferGeometry` and `Material` resources cleanly and keeping `frustumCulled = true`.
 */
export function cloneFigureInstance(
  template: FigureTemplate,
  onRelease?: () => void,
): FigureInstance {
  const root = template.scene.clone(true);
  root.userData = { ...root.userData, sharedFigureResources: true };
  root.traverse((obj) => {
    if (obj instanceof T.Mesh) {
      obj.frustumCulled = true;
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
  });
  let released = false;
  return {
    id: template.id,
    root,
    bounds: template.bounds,
    release() {
      if (released) return;
      released = true;
      // Only detach scene nodes; shared BufferGeometry & Material stay owned by FigureCache.
      disposeTree(root, true);
      onRelease?.();
    },
  };
}

function createAbortError(): Error {
  const error = new Error("Figure load aborted");
  error.name = "AbortError";
  return error;
}

interface Waiter {
  resolve: (template: FigureTemplate) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface QueuedLoad {
  id: string;
  priority: number;
  seq: number;
  started: boolean;
  useByteCache: boolean;
  waiters: Set<Waiter>;
}

interface CachedEntry {
  template: FigureTemplate;
  activeInstances: number;
  evicted: boolean;
  disposed: boolean;
}

/**
 * Shared LRU decoded-template cache with priority concurrency queue (max 4
 * concurrent GLB fetches), in-flight deduplication, AbortSignal cancellation,
 * and ref-counted GPU disposal so WebGLRenderer retention stays 0/8 on unmount.
 */
export class FigureCache {
  readonly capacity: number;
  readonly maxConcurrent: number;
  private entries = new Map<string, CachedEntry>();
  private evictedAlive = new Set<CachedEntry>();
  private pending = new Map<string, QueuedLoad>();
  private inFlight = 0;
  private seq = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private disposed = false;

  constructor(options: FigureCacheOptions = {}) {
    this.capacity = Math.max(
      1,
      options.capacity ?? DEFAULT_FIGURE_CACHE_CAPACITY,
    );
    this.maxConcurrent = Math.max(
      1,
      options.maxConcurrent ?? MAX_CONCURRENT_FIGURE_LOADS,
    );
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  peek(id: string): FigureTemplate | undefined {
    return this.entries.get(id)?.template;
  }

  stats(): FigureCacheStats {
    let activeInstances = 0;
    for (const entry of this.entries.values()) {
      activeInstances += entry.activeInstances;
    }
    for (const entry of this.evictedAlive) {
      activeInstances += entry.activeInstances;
    }
    let queued = 0;
    for (const job of this.pending.values()) {
      if (!job.started) queued++;
    }
    return {
      cached: this.entries.size,
      capacity: this.capacity,
      inFlight: this.inFlight,
      queued,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      activeInstances,
    };
  }

  loadTemplate(
    id: string,
    options: FigureLoadOptions = {},
  ): Promise<FigureTemplate> {
    if (this.disposed) {
      return Promise.reject(createAbortError());
    }
    if (options.signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (!figureUrl(id)) {
      return Promise.reject(Error("Unknown figure"));
    }

    const existing = this.entries.get(id);
    if (existing && !existing.disposed) {
      this.hits++;
      // Refresh LRU recency.
      this.entries.delete(id);
      this.entries.set(id, existing);
      return Promise.resolve(existing.template);
    }

    this.misses++;
    const priority = options.priority ?? 0;

    return new Promise<FigureTemplate>((resolve, reject) => {
      let job = this.pending.get(id);
      if (!job) {
        job = {
          id,
          priority,
          seq: this.seq++,
          started: false,
          useByteCache: Boolean(options.useByteCache),
          waiters: new Set(),
        };
        this.pending.set(id, job);
      } else {
        if (priority > job.priority) job.priority = priority;
        if (options.useByteCache) job.useByteCache = true;
      }

      const waiter: Waiter = {
        resolve,
        reject,
        signal: options.signal,
      };
      if (options.signal) {
        const currentJob = job;
        const onAbort = () => {
          this.detachWaiter(currentJob, waiter);
          reject(createAbortError());
        };
        waiter.onAbort = onAbort;
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      job.waiters.add(waiter);
      this.pumpQueue();
    });
  }

  async instantiate(
    id: string,
    options: FigureLoadOptions = {},
  ): Promise<FigureInstance> {
    const template = await this.loadTemplate(id, options);
    if (this.disposed || options.signal?.aborted) {
      throw createAbortError();
    }
    return this.cloneFromTemplate(template);
  }

  cloneFromTemplate(template: FigureTemplate): FigureInstance {
    const entry = this.entries.get(template.id);
    if (entry && entry.template === template && !entry.disposed) {
      entry.activeInstances++;
      return cloneFigureInstance(template, () => {
        entry.activeInstances = Math.max(0, entry.activeInstances - 1);
        if (
          entry.activeInstances === 0 &&
          (entry.evicted || this.disposed) &&
          !entry.disposed
        ) {
          this.disposeEntry(entry);
        }
      });
    }
    return cloneFigureInstance(template);
  }

  private detachWaiter(job: QueuedLoad, waiter: Waiter) {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    job.waiters.delete(waiter);
    // Cancel queued (not yet started) jobs immediately when all waiters abort.
    if (!job.started && job.waiters.size === 0) {
      this.pending.delete(job.id);
    }
  }

  private pumpQueue() {
    if (this.disposed) return;
    while (this.inFlight < this.maxConcurrent) {
      const next = this.pickNextQueued();
      if (!next) break;
      next.started = true;
      this.inFlight++;
      void this.runJob(next);
    }
  }

  private pickNextQueued(): QueuedLoad | undefined {
    let best: QueuedLoad | undefined;
    for (const job of this.pending.values()) {
      if (job.started) continue;
      if (
        !best ||
        job.priority > best.priority ||
        (job.priority === best.priority && job.seq < best.seq)
      ) {
        best = job;
      }
    }
    return best;
  }

  private async runJob(job: QueuedLoad) {
    try {
      const scene = await fetchFigureScene(job.id, job.useByteCache);
      if (this.disposed) {
        disposeTree(scene, false);
        this.failWaiters(job, createAbortError());
        return;
      }
      scene.traverse((obj) => {
        if (obj instanceof T.Mesh) {
          obj.frustumCulled = true;
        }
      });
      const bounds = computeFigureBounds(scene);
      const template: FigureTemplate = { id: job.id, scene, bounds };

      // If all waiters aborted while in flight, still cache cleanly when under capacity
      // or dispose immediately if disposed.
      const entry: CachedEntry = {
        template,
        activeInstances: 0,
        evicted: false,
        disposed: false,
      };
      this.entries.set(job.id, entry);
      this.evictOverflow(job.id);

      const waiters = [...job.waiters];
      job.waiters.clear();
      for (const waiter of waiters) {
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        if (waiter.signal?.aborted) {
          waiter.reject(createAbortError());
        } else {
          waiter.resolve(template);
        }
      }
    } catch (error) {
      this.failWaiters(job, error);
    } finally {
      this.pending.delete(job.id);
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.pumpQueue();
    }
  }

  private failWaiters(job: QueuedLoad, error: unknown) {
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const waiter of waiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.reject(error);
    }
  }

  private evictOverflow(keepId: string) {
    while (this.entries.size > this.capacity) {
      let evictKey: string | undefined;
      for (const key of this.entries.keys()) {
        if (key !== keepId) {
          evictKey = key;
          break;
        }
      }
      if (!evictKey) break;
      const entry = this.entries.get(evictKey)!;
      this.entries.delete(evictKey);
      entry.evicted = true;
      this.evictions++;
      if (entry.activeInstances === 0) {
        this.disposeEntry(entry);
      } else {
        this.evictedAlive.add(entry);
      }
    }
  }

  private disposeEntry(entry: CachedEntry) {
    if (entry.disposed) return;
    entry.disposed = true;
    this.evictedAlive.delete(entry);
    disposeTree(entry.template.scene, false);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const abortError = createAbortError();
    for (const job of this.pending.values()) {
      this.failWaiters(job, abortError);
    }
    this.pending.clear();
    for (const entry of this.entries.values()) {
      this.disposeEntry(entry);
    }
    this.entries.clear();
    for (const entry of [...this.evictedAlive]) {
      this.disposeEntry(entry);
    }
    this.evictedAlive.clear();
  }
}

let sharedFigureCache: FigureCache | undefined;
let sharedFigureCacheRefs = 0;

/**
 * Acquire the ref-counted shared `FigureCache` for a mounted 3D stage or viewer.
 */
export function acquireSharedFigureCache(): FigureCache {
  sharedFigureCacheRefs++;
  sharedFigureCache ??= new FigureCache();
  return sharedFigureCache;
}

/**
 * Release one stage reference. When the last stage unmounts, synchronously
 * disposes every cached GPU BufferGeometry and Material so forced-GC
 * WebGLRenderer retention stays 0/8.
 */
export function releaseSharedFigureCache(): void {
  sharedFigureCacheRefs = Math.max(0, sharedFigureCacheRefs - 1);
  if (sharedFigureCacheRefs === 0) {
    disposeFigureCache();
  }
}

/**
 * Immediately dispose all cached GPU templates and reset the shared cache.
 */
export function disposeFigureCache(): void {
  sharedFigureCacheRefs = 0;
  if (sharedFigureCache) {
    sharedFigureCache.dispose();
    sharedFigureCache = undefined;
  }
}

export function getSharedFigureCacheStats(): FigureCacheStats {
  if (!sharedFigureCache) {
    return {
      cached: 0,
      capacity: DEFAULT_FIGURE_CACHE_CAPACITY,
      inFlight: 0,
      queued: 0,
      hits: 0,
      misses: 0,
      evictions: 0,
      activeInstances: 0,
    };
  }
  return sharedFigureCache.stats();
}

/**
 * Independent caller-owned GLB loader (preserved for 3D Theatre soloist vertex
 * deformation and standalone mounts). Reuses the singleton GLTFLoader &
 * lazy MeshoptDecoder while rejecting external URLs.
 */
export async function loadFigure(id: string): Promise<T.Group> {
  return fetchFigureScene(id);
}
