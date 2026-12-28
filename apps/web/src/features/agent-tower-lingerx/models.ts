import * as T from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { clone } from "three/examples/jsm/utils/SkeletonUtils.js";
import wasm from "./assets/draco_decoder.wasm?url";
import wrapper from "./assets/draco_wasm_wrapper.js.txt?url";
import armature from "./assets/walk-armature.glb?url";
import { outfits, type Outfit } from "./wardrobe";
import { disposeTree, Batch } from "./geometry";
import { rig } from "./pose";

const bundled = new Set([
  armature,
  wasm,
  wrapper,
  ...Object.values(outfits).map((o) => o.model),
]);

const MAX_SHARED_ASSETS = 28;
const IDLE_DISPOSE_MS = 180_000;

interface FittedBounds {
  scale: number;
  position: T.Vector3;
}

const fittedBoundsCache = new WeakMap<T.Object3D, FittedBounds>();

function measureFit(source: T.Object3D, sample: T.Object3D): FittedBounds {
  let fit = fittedBoundsCache.get(source);
  if (fit) return fit;
  sample.updateMatrixWorld(true);
  const bounds = new T.Box3().setFromObject(sample, true);
  const height = bounds.max.y - bounds.min.y;
  const scale = height > 0 ? 2.48 / height : 1;
  const position = bounds.getCenter(new T.Vector3()).multiplyScalar(-scale);
  position.y = -bounds.min.y * scale;
  fit = { scale, position };
  fittedBoundsCache.set(source, fit);
  return fit;
}

export function localResource(path: string, origin = window.location.origin) {
  const url =
    path === "draco_decoder.wasm"
      ? wasm
      : path === "draco_wasm_wrapper.js"
        ? wrapper
        : path;
  if (url.startsWith("data:") || url.startsWith("blob:")) return url;
  const asset = new URL(url, origin);
  if (
    asset.origin !== origin ||
    (!asset.pathname.startsWith("/assets/") &&
      !(import.meta.env.DEV && bundled.has(url)))
  )
    throw Error("Only bundled assets are allowed");
  return asset.href;
}

export function standIn() {
  const root = new T.Group(),
    b = new Batch(root);
  b.ball(0, 0.74, 0, 0.53, 0.63, 0.46, "#4ab9ae");
  b.ball(0, 1.46, 0, 0.73, 0.65, 0.61, "#fff2db");
  for (const side of [-1, 1]) {
    b.ball(side * 0.46, 1.93, 0, 0.23, 0.24, 0.21, "#ffc67b");
    b.ball(side * 0.23, 1.48, 0.573, 0.075, 0.108, 0.062, "#213444");
    b.ball(side * 0.24, 0.19, 0.08, 0.24, 0.19, 0.28, "#304558");
    b.ball(side * 0.5, 0.83, 0.21, 0.17, 0.32, 0.17, "#fff2db");
  }
  b.finish();
  return root;
}

class ModelAssetPool {
  private manager = new T.LoadingManager().setURLModifier((url) =>
    localResource(url),
  );
  private decoder = new DRACOLoader(this.manager).setWorkerLimit(3);
  private loader = new GLTFLoader(this.manager).setDRACOLoader(this.decoder);
  private cache = new Map<string, Promise<GLTF>>();
  private disposed = false;

  constructor(private readonly maxEntries = MAX_SHARED_ASSETS) {}

  load(url: string): Promise<GLTF> {
    const existing = this.cache.get(url);
    if (existing) {
      // Refresh LRU order on access.
      this.cache.delete(url);
      this.cache.set(url, existing);
      return existing;
    }
    const task = this.loader.loadAsync(url).catch((error) => {
      if (this.cache.get(url) === task) this.cache.delete(url);
      throw error;
    });
    this.cache.set(url, task);
    this.evictOverflow(url);
    return task;
  }

  private evictOverflow(keepUrl: string) {
    while (this.cache.size > this.maxEntries) {
      let evictKey: string | undefined;
      for (const key of this.cache.keys()) {
        if (key !== armature && key !== keepUrl) {
          evictKey = key;
          break;
        }
      }
      if (!evictKey) break;
      const evicted = this.cache.get(evictKey);
      this.cache.delete(evictKey);
      if (evicted) {
        void evicted.then(
          (gltf) => disposeTree(gltf.scene),
          () => {},
        );
      }
    }
  }

  get size() {
    return this.cache.size;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const tasks = [...this.cache.values()];
    this.cache.clear();
    for (const task of tasks)
      void task.then(
        (gltf) => disposeTree(gltf.scene),
        () => {},
      );
    void Promise.allSettled(tasks).then(() => this.decoder.dispose());
  }
}

let sharedPool: ModelAssetPool | undefined;
let sharedRefs = 0;
let idleTimer: number | undefined;

function acquireSharedPool() {
  if (idleTimer !== undefined) {
    window.clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  sharedRefs++;
  sharedPool ??= new ModelAssetPool(MAX_SHARED_ASSETS);
  return sharedPool;
}

function releaseSharedPool() {
  sharedRefs = Math.max(0, sharedRefs - 1);
  if (sharedRefs === 0 && sharedPool && idleTimer === undefined) {
    idleTimer = window.setTimeout(() => {
      idleTimer = undefined;
      if (sharedRefs === 0) clearSharedModelCache();
    }, IDLE_DISPOSE_MS);
  }
}

export function clearSharedModelCache() {
  if (idleTimer !== undefined) {
    window.clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  sharedPool?.dispose();
  sharedPool = undefined;
  sharedRefs = 0;
}

export function sharedModelCacheSize() {
  return sharedPool?.size ?? 0;
}

export interface ModelsOptions {
  persistent?: boolean;
  maxEntries?: number;
}

export class Models {
  private pool: ModelAssetPool;
  private persistent: boolean;
  private closed = false;

  constructor(options: ModelsOptions = {}) {
    this.persistent = options.persistent ?? false;
    this.pool = this.persistent
      ? acquireSharedPool()
      : new ModelAssetPool(options.maxEntries ?? MAX_SHARED_ASSETS);
  }

  async instance(outfit: Outfit) {
    const [base, walk] = await Promise.all([
      this.pool.load(outfits[outfit].model),
      this.pool.load(armature),
    ]);
    if (this.closed) return;
    const model = clone(base.scene);
    model.traverse((o) => {
      if (o instanceof T.Mesh) {
        o.castShadow = true;
        o.frustumCulled = false;
      }
    });
    const pivot = new T.Group();
    pivot.add(model);
    const fit = measureFit(base.scene, model);
    pivot.scale.setScalar(fit.scale);
    pivot.position.copy(fit.position);
    pivot.updateMatrixWorld(true);
    return { pivot, ...rig(pivot, walk, base.scene) };
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    if (this.persistent) releaseSharedPool();
    else this.pool.dispose();
  }
}
