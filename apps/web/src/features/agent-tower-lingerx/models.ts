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
import { clearRigCache, rig } from "./pose";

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

const fittedBoundsByScene = new WeakMap<T.Object3D, FittedBounds>();
const fittedBoundsByKey = new Map<string, FittedBounds>();
const MAX_FITTED_BOUNDS_KEYS = 48;

function measureFit(
  source: T.Object3D,
  sample: T.Object3D,
  cacheKey?: string,
): FittedBounds {
  if (cacheKey) {
    const byKey = fittedBoundsByKey.get(cacheKey);
    if (byKey) return byKey;
  }
  let fit = fittedBoundsByScene.get(source);
  if (fit) return fit;
  sample.updateMatrixWorld(true);
  const bounds = new T.Box3().setFromObject(sample, true);
  const height = bounds.max.y - bounds.min.y;
  const scale = height > 0 ? 2.48 / height : 1;
  const position = bounds.getCenter(new T.Vector3()).multiplyScalar(-scale);
  position.y = -bounds.min.y * scale;
  fit = { scale, position };
  fittedBoundsByScene.set(source, fit);
  if (cacheKey) {
    if (fittedBoundsByKey.size >= MAX_FITTED_BOUNDS_KEYS) {
      const oldest = fittedBoundsByKey.keys().next().value;
      if (oldest !== undefined) fittedBoundsByKey.delete(oldest);
    }
    fittedBoundsByKey.set(cacheKey, fit);
  }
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

/**
 * Renderer-agnostic asset cache shared across `#tower` mount/unmount cycles.
 *
 * Caches ONLY raw GLB ArrayBuffer bytes + the warm DRACOLoader worker pool
 * (alongside pure-JS `BakedRig` and `FittedBounds` tables). GPU-bound
 * `BufferGeometry` / `Material` / `Texture` instances are owned strictly by
 * each active `Models` instance and disposed immediately on stage unmount so
 * Three.js `WebGLRenderer` dispose listeners can never be pinned across mounts.
 */
class SharedAssetByteCache {
  readonly manager = new T.LoadingManager().setURLModifier((url) =>
    localResource(url),
  );
  readonly decoder = new DRACOLoader(this.manager).setWorkerLimit(3);
  private fileLoader = new T.FileLoader(this.manager).setResponseType(
    "arraybuffer",
  );
  private bytes = new Map<string, Promise<ArrayBuffer>>();
  private disposed = false;

  constructor(private readonly maxEntries = MAX_SHARED_ASSETS) {}

  fetchBytes(url: string): Promise<ArrayBuffer> {
    const existing = this.bytes.get(url);
    if (existing) {
      this.bytes.delete(url);
      this.bytes.set(url, existing);
      return existing;
    }
    const task = this.fileLoader
      .loadAsync(url)
      .then((data) => {
        if (data instanceof ArrayBuffer) return data;
        throw new Error("Expected binary model buffer");
      })
      .catch((error) => {
        if (this.bytes.get(url) === task) this.bytes.delete(url);
        throw error;
      });
    this.bytes.set(url, task);
    this.evictOverflow(url);
    return task;
  }

  private evictOverflow(keepUrl: string) {
    while (this.bytes.size > this.maxEntries) {
      let evictKey: string | undefined;
      for (const key of this.bytes.keys()) {
        if (key !== armature && key !== keepUrl) {
          evictKey = key;
          break;
        }
      }
      if (!evictKey) break;
      this.bytes.delete(evictKey);
    }
  }

  get size() {
    return this.bytes.size;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.bytes.clear();
    this.decoder.dispose();
  }
}

let sharedByteCache: SharedAssetByteCache | undefined;
let sharedRefs = 0;
let idleTimer: number | undefined;

function acquireSharedCache() {
  if (idleTimer !== undefined) {
    window.clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  sharedRefs++;
  sharedByteCache ??= new SharedAssetByteCache(MAX_SHARED_ASSETS);
  return sharedByteCache;
}

function releaseSharedCache() {
  sharedRefs = Math.max(0, sharedRefs - 1);
  if (sharedRefs === 0 && sharedByteCache && idleTimer === undefined) {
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
  sharedByteCache?.dispose();
  sharedByteCache = undefined;
  sharedRefs = 0;
  fittedBoundsByKey.clear();
  clearRigCache();
}

export function sharedModelCacheSize() {
  return sharedByteCache?.size ?? 0;
}

export interface ModelsOptions {
  persistent?: boolean;
  maxEntries?: number;
}

export class Models {
  private shared?: SharedAssetByteCache;
  private ownManager?: T.LoadingManager;
  private ownDecoder?: DRACOLoader;
  private loader: GLTFLoader;
  private sceneCache = new Map<string, Promise<GLTF>>();
  private resolvedScenes = new Set<T.Object3D>();
  private closed = false;

  constructor(options: ModelsOptions = {}) {
    if (options.persistent) {
      this.shared = acquireSharedCache();
      this.loader = new GLTFLoader(this.shared.manager).setDRACOLoader(
        this.shared.decoder,
      );
    } else {
      this.ownManager = new T.LoadingManager().setURLModifier((url) =>
        localResource(url),
      );
      this.ownDecoder = new DRACOLoader(this.ownManager).setWorkerLimit(3);
      this.loader = new GLTFLoader(this.ownManager).setDRACOLoader(
        this.ownDecoder,
      );
    }
  }

  private load(url: string): Promise<GLTF> {
    let task = this.sceneCache.get(url);
    if (task) return task;
    if (this.shared) {
      const resolved = localResource(url);
      task = this.shared
        .fetchBytes(url)
        .then((bytes) => {
          if (this.closed) {
            return { scene: new T.Group(), animations: [] } as unknown as GLTF;
          }
          // Pass a fresh slice so DRACOLoader worker transfer never detaches
          // the cached ArrayBuffer.
          return this.loader.parseAsync(bytes.slice(0), resolved);
        })
        .then((gltf) => {
          if (this.closed) {
            disposeTree(gltf.scene);
          } else {
            this.resolvedScenes.add(gltf.scene);
          }
          return gltf;
        })
        .catch((error) => {
          if (this.sceneCache.get(url) === task) this.sceneCache.delete(url);
          throw error;
        });
    } else {
      task = this.loader
        .loadAsync(url)
        .then((gltf) => {
          if (this.closed) {
            disposeTree(gltf.scene);
          } else {
            this.resolvedScenes.add(gltf.scene);
          }
          return gltf;
        })
        .catch((error) => {
          if (this.sceneCache.get(url) === task) this.sceneCache.delete(url);
          throw error;
        });
    }
    this.sceneCache.set(url, task);
    return task;
  }

  async instance(outfit: Outfit) {
    const modelUrl = outfits[outfit].model;
    const [base, walk] = await Promise.all([
      this.load(modelUrl),
      this.load(armature),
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
    const cacheKey = this.shared ? modelUrl : undefined;
    const fit = measureFit(base.scene, model, cacheKey);
    pivot.scale.setScalar(fit.scale);
    pivot.position.copy(fit.position);
    pivot.updateMatrixWorld(true);
    return { pivot, ...rig(pivot, walk, cacheKey ?? base.scene) };
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    // Immediately and synchronously dispose every resolved GPU BufferGeometry,
    // Material, and Texture owned by this mount so disposed WebGLRenderers are
    // never retained across mounts (in-flight loads dispose on resolution).
    for (const scene of this.resolvedScenes) disposeTree(scene);
    this.resolvedScenes.clear();
    const tasks = [...this.sceneCache.values()];
    this.sceneCache.clear();
    if (this.shared) {
      releaseSharedCache();
    } else if (this.ownDecoder) {
      const decoder = this.ownDecoder;
      void Promise.allSettled(tasks).then(() => decoder.dispose());
    }
  }
}
