import * as T from "three";
import { disposeTree, texture } from "../../geometry";
import {
  loadFigure,
  type FigureCache,
  type FigureInstance,
} from "../figure-model";

// Fit the rotated sculpture, including off-centre instruments and little feet.
// Use actual vertices, not the rotated corners of the unposed bounding box.
export function fitDesk(model: T.Group) {
  model.rotation.y = 0.09;
  const bounds = new T.Box3().setFromObject(model, true);
  const center = bounds.getCenter(new T.Vector3());
  const size = bounds.getSize(new T.Vector3());
  const point = new T.Vector3();
  let radius = 0;
  model.traverse((o) => {
    if (!(o instanceof T.Mesh)) return;
    const position = o.geometry.getAttribute("position");
    for (let i = 0; i < position.count; i++) {
      point.fromBufferAttribute(position, i).applyMatrix4(o.matrixWorld);
      if (point.y < bounds.min.y + 0.02)
        radius = Math.max(
          radius,
          Math.hypot(point.x - center.x, point.z - center.z),
        );
    }
  });
  const scale = Math.min(
    0.35 / size.x,
    0.32 / size.y,
    0.3 / size.z,
    0.128 / radius,
  );
  model.scale.setScalar(scale);
  model.position.set(-center.x, -bounds.min.y, -center.z).multiplyScalar(scale);
}

// One request per mount. Coalesce rapid changes to the last choice, and
// release late arrivals even after their floor has been replaced.
export class Mount {
  private wanted?: string;
  private loading = false;
  private model?: T.Group;
  constructor(
    private root: T.Group,
    private fit: (model: T.Group) => void,
    private invalidate: () => void,
  ) {}
  show(id?: string) {
    if (this.wanted === id) return;
    this.wanted = id;
    if (this.model) disposeTree(this.model);
    this.model = undefined;
    if (id && !this.loading) void this.load(id);
  }
  get ready() {
    return !!this.model;
  }
  private async load(id: string) {
    this.loading = true;
    let model: T.Group | undefined;
    try {
      model = await loadFigure(id);
      if (this.wanted !== id) return;
      this.fit(model);
      model.traverse((o) => {
        if (o instanceof T.Mesh) o.castShadow = o.receiveShadow = true;
      });
      this.model = model;
      this.root.add(model);
      this.invalidate();
    } catch {
      // The cup or the small brass silhouette remains until a new selection.
    } finally {
      if (model && model !== this.model) disposeTree(model);
      this.loading = false;
      if (this.wanted && this.wanted !== id) void this.load(this.wanted);
    }
  }
}

export function contactShadows(root: T.Group) {
  const map = texture(96, 96, (c) => {
    const fade = c.createRadialGradient(48, 48, 0, 48, 48, 48);
    fade.addColorStop(0, "#29140cff");
    fade.addColorStop(0.5, "#29140c92");
    fade.addColorStop(1, "#29140c00");
    c.fillStyle = fade;
    c.fillRect(0, 0, 96, 96);
  });
  const geo = new T.PlaneGeometry().rotateX(-Math.PI / 2);
  const material = new T.MeshBasicMaterial({
    map,
    transparent: true,
    depthWrite: false,
    opacity: 0.72,
  });
  return (x: number, y: number, z: number, width: number, depth: number) => {
    const plane = new T.Mesh(geo, material);
    plane.position.set(x, y + 0.0003, z);
    plane.scale.set(width, 1, depth);
    root.add(plane);
    return plane;
  };
}

// Keep the local images and materials for re-entry, but evict their GPU
// copies while the detail group is hidden. Three uploads them on next use.
export function releaseMaps(root: T.Group) {
  const maps = new Set<T.Texture>();
  root.traverse((o) => {
    if (!(o instanceof T.Mesh)) return;
    const m = o.material;
    if (
      (m instanceof T.MeshBasicMaterial ||
        m instanceof T.MeshStandardMaterial) &&
      m.map
    )
      maps.add(m.map);
  });
  for (const map of maps) map.dispose();
}

export class DeskDisplay {
  readonly root = new T.Group();
  readonly stand = new T.Group();
  private mount?: Mount;
  private figureCache?: FigureCache;
  private cachedWanted?: string;
  private cachedInstance?: FigureInstance;
  private cachedAbort?: AbortController;
  private invalidate: () => void;
  private cup?: T.Object3D;
  constructor(invalidate: () => void, figureCache?: FigureCache) {
    this.invalidate = invalidate;
    this.figureCache = figureCache;
    const shade = contactShadows(this.root);
    shade(-0.91, 1.07, 0.93, 0.46, 0.45);
    shade(0, 1.07, 0.63, 1.24, 0.49);
    shade(0.87, 1.07, 0.94, 0.34, 0.32);
    shade(-0.535, 1.07, 0.951, 0.42, 0.4);
    const foot = new T.Mesh(
      new T.CylinderGeometry(0.134, 0.136, 0.014, 48),
      new T.MeshStandardMaterial({
        color: "#dfb574",
        metalness: 0.62,
        roughness: 0.34,
      }),
    );
    foot.castShadow = foot.receiveShadow = true;
    foot.position.y = -0.007;
    this.stand.position.set(-0.535, 1.084, 0.951);
    this.stand.add(foot, shade(0, 0, 0, 0.26, 0.216));
    this.root.add(this.stand);
    if (!figureCache) {
      this.mount = new Mount(this.stand, fitDesk, invalidate);
    }
  }
  private showCached(id?: string) {
    if (this.cachedWanted === id) return;
    this.cachedWanted = id;
    this.cachedAbort?.abort();
    this.cachedAbort = undefined;
    if (this.cachedInstance) {
      this.cachedInstance.release();
      this.cachedInstance = undefined;
    }
    if (!id || !this.figureCache) return;
    const controller = new AbortController();
    this.cachedAbort = controller;
    void this.figureCache
      .instantiate(id, { priority: 120, signal: controller.signal })
      .then((instance) => {
        if (controller.signal.aborted || this.cachedWanted !== id) {
          instance.release();
          return;
        }
        instance.root.rotation.y = 0.09;
        instance.root.scale.setScalar(instance.bounds.deskScale);
        instance.root.position.copy(instance.bounds.deskOffset);
        this.cachedInstance = instance;
        this.stand.add(instance.root);
        this.invalidate();
      })
      .catch(() => {
        // Keep the ceramic cup visible until another figure loads.
      });
  }
  show(cup?: T.Object3D, figure?: string) {
    if (this.cup && !cup) releaseMaps(this.root);
    if (this.cup && this.cup !== cup) this.cup.visible = true;
    this.cup = cup;
    const targetFigure = cup ? figure : undefined;
    if (this.figureCache) this.showCached(targetFigure);
    else this.mount?.show(targetFigure);
    const ready = this.figureCache
      ? !!this.cachedInstance
      : !!this.mount?.ready;
    this.root.visible = !!cup;
    this.stand.visible = ready;
    if (cup) {
      this.root.position.copy(cup.position);
      if (this.root.parent !== cup.parent) cup.parent!.add(this.root);
      cup.visible = !this.stand.visible;
    }
  }
  dispose() {
    this.show();
    disposeTree(this.root);
  }
}
