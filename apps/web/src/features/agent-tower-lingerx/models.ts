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
export class Models {
  private manager = new T.LoadingManager().setURLModifier((url) =>
    localResource(url),
  );
  private decoder = new DRACOLoader(this.manager).setWorkerLimit(3);
  private loader = new GLTFLoader(this.manager).setDRACOLoader(this.decoder);
  private cache = new Map<string, Promise<GLTF>>();
  private closed = false;
  private load(url: string) {
    let task = this.cache.get(url);
    if (!task) {
      task = this.loader.loadAsync(url);
      this.cache.set(url, task);
    }
    return task;
  }
  async instance(outfit: Outfit) {
    const [base, walk] = await Promise.all([
      this.load(outfits[outfit].model),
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
    model.updateMatrixWorld(true);
    const bounds = new T.Box3().setFromObject(model, true);
    const scale = 2.48 / (bounds.max.y - bounds.min.y);
    pivot.scale.setScalar(scale);
    pivot.position
      .copy(bounds.getCenter(new T.Vector3()))
      .multiplyScalar(-scale);
    pivot.position.y = -bounds.min.y * scale;
    pivot.updateMatrixWorld(true);
    return { pivot, ...rig(pivot, walk) };
  }
  dispose() {
    this.closed = true;
    for (const task of this.cache.values())
      void task.then(
        (gltf) => disposeTree(gltf.scene),
        () => {},
      );
    void Promise.allSettled(this.cache.values()).then(() =>
      this.decoder.dispose(),
    );
    this.cache.clear();
  }
}
