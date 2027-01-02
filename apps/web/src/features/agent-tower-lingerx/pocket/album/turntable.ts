import * as T from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { disposeTree, texture } from "../../geometry";
import {
  acquireSharedFigureCache,
  loadFigure,
  releaseSharedFigureCache,
  type FigureCache,
  type FigureInstance,
} from "../figure-model";

export interface TurntableOptions {
  readonly useSharedCache?: boolean;
  readonly pooled?: boolean;
}

interface TurntableGpuRig {
  readonly canvas: HTMLCanvasElement;
  readonly ownedCanvas: boolean;
  readonly gl: WebGL2RenderingContext;
  readonly renderer: T.WebGLRenderer;
  readonly scene: T.Scene;
  readonly camera: T.PerspectiveCamera;
  readonly lightMap: T.WebGLRenderTarget;
}

const POOLED_IDLE_DISPOSE_MS = 180_000;

let pooledRig: TurntableGpuRig | undefined;
let pooledInUse = false;
let pooledIdleTimer: number | undefined;
let activePooledDetach: (() => void) | undefined;
let pagehideRegistered = false;

function detachAndClearCanvas(canvas: HTMLCanvasElement, ownedCanvas: boolean) {
  canvas.width = 0;
  canvas.height = 0;
  if (ownedCanvas && typeof canvas.remove === "function") {
    canvas.remove();
  }
}

function createGpuRig(
  canvas: HTMLCanvasElement,
  ownedCanvas: boolean,
): TurntableGpuRig {
  const context = canvas.getContext("webgl2", { alpha: true, antialias: true });
  if (!context) throw Error("WebGL unavailable");
  const renderer = new T.WebGLRenderer({
    canvas,
    context,
    alpha: true,
    antialias: true,
  });
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(32, 1, 0.05, 16);
  const environment = new RoomEnvironment();
  const pmrem = new T.PMREMGenerator(renderer);
  let lightMap: T.WebGLRenderTarget | undefined;
  try {
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.965;
    lightMap = pmrem.fromScene(environment, 0.03);
    scene.environment = lightMap.texture;
    scene.environmentIntensity = 0.405;
    for (const [color, intensity, x, y, z] of [
      [0xfff1de, 1.73, -3, 5, 4],
      [0xe2edff, 0.76, 4, 1.75, 3.5],
      [0xffe9cf, 2.05, 1.3, 3, -4.1],
      [0xc8dfff, 3.85, -3, 2, -6],
      [0xffebd1, 2.6, 4, 1, -6],
    ] as const) {
      const light = new T.DirectionalLight(color, intensity);
      light.position.set(x, y, z);
      scene.add(light);
    }
    // Precision miniature display pedestal + dual-layer soft contact shadows
    // (tight grounded shadow on plinth + wide ambient drop shadow beneath).
    const pedestal = new T.Mesh(
      new T.CylinderGeometry(0.64, 0.7, 0.072, 64),
      new T.MeshStandardMaterial({
        color: "#2c3342",
        metalness: 0.24,
        roughness: 0.56,
      }),
    );
    pedestal.position.y = -0.038;
    scene.add(pedestal);

    const rim = new T.Mesh(
      new T.TorusGeometry(0.642, 0.011, 10, 64),
      new T.MeshStandardMaterial({
        color: "#d8b478",
        metalness: 0.64,
        roughness: 0.32,
      }),
    );
    rim.rotation.x = Math.PI / 2;
    rim.position.y = -0.003;
    scene.add(rim);

    const contactMap = texture(128, 128, (c) => {
      const shadow = c.createRadialGradient(64, 64, 0, 64, 64, 64);
      shadow.addColorStop(0, "#14101a99");
      shadow.addColorStop(0.55, "#14101a44");
      shadow.addColorStop(1, "#14101a00");
      c.fillStyle = shadow;
      c.fillRect(0, 0, 128, 128);
    });
    const topContact = new T.Mesh(
      new T.PlaneGeometry(1.12, 1.04),
      new T.MeshBasicMaterial({
        map: contactMap,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    topContact.rotation.x = -Math.PI / 2;
    topContact.position.y = 0.001;
    scene.add(topContact);

    const floorMap = texture(128, 128, (c) => {
      const shadow = c.createRadialGradient(64, 64, 0, 64, 64, 64);
      shadow.addColorStop(0, "#120d1a88");
      shadow.addColorStop(0.52, "#120d1a33");
      shadow.addColorStop(1, "#120d1a00");
      c.fillStyle = shadow;
      c.fillRect(0, 0, 128, 128);
    });
    const floorShadow = new T.Mesh(
      new T.PlaneGeometry(2.1, 1.9),
      new T.MeshBasicMaterial({
        map: floorMap,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    floorShadow.rotation.x = -Math.PI / 2;
    floorShadow.position.y = -0.075;
    scene.add(floorShadow);
  } catch (error) {
    disposeTree(scene);
    lightMap?.dispose();
    renderer.dispose();
    if (!context.isContextLost()) renderer.forceContextLoss();
    throw error;
  } finally {
    environment.dispose();
    pmrem.dispose();
  }
  return {
    canvas,
    ownedCanvas,
    gl: context,
    renderer,
    scene,
    camera,
    lightMap,
  };
}

function destroyGpuRig(rig: TurntableGpuRig) {
  disposeTree(rig.scene);
  rig.lightMap.dispose();
  rig.renderer.dispose();
  if (!rig.gl.isContextLost()) rig.renderer.forceContextLoss();
  detachAndClearCanvas(rig.canvas, rig.ownedCanvas);
}

/**
 * Destroy the shared pooled Turntable WebGLRenderer immediately (called on
 * pagehide, context loss, idle timeout, or tests).
 */
export function disposePooledTurntable(): void {
  if (pooledIdleTimer !== undefined) {
    if (
      typeof window !== "undefined" &&
      typeof window.clearTimeout === "function"
    ) {
      window.clearTimeout(pooledIdleTimer);
    }
    pooledIdleTimer = undefined;
  }
  const detach = activePooledDetach;
  activePooledDetach = undefined;
  detach?.();
  pooledInUse = false;
  if (!pooledRig) return;
  const rig = pooledRig;
  pooledRig = undefined;
  destroyGpuRig(rig);
}

function ensurePagehideCleanup() {
  if (
    pagehideRegistered ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  pagehideRegistered = true;
  window.addEventListener("pagehide", disposePooledTurntable);
}

// One renderer per open sleeve or canvas inspector. Paints on selection, resize, or input.
// R2 pieces face +Z, stand on y=0 and share a height of 1.6.
export function createTurntable(
  target: HTMLCanvasElement | HTMLElement,
  onLost: () => void,
  options?: TurntableOptions,
) {
  const wantPooled = Boolean(options?.pooled) && !pooledInUse;
  const isHostContainer =
    typeof (target as Partial<HTMLCanvasElement>).getContext !== "function";
  const usePooled = wantPooled && isHostContainer;
  const useSharedCache = Boolean(options?.useSharedCache);
  const sharedCache: FigureCache | undefined = useSharedCache
    ? acquireSharedFigureCache()
    : undefined;
  let cacheReleased = false;
  let rig: TurntableGpuRig | undefined;
  let current: T.Group | undefined;
  let currentInstance: FigureInstance | undefined;
  let angle = 0;
  let closed = false;
  let showSeq = 0;
  let resize: ResizeObserver | undefined;
  let hostEl: HTMLElement | undefined;

  const releaseCacheOnce = () => {
    if (sharedCache && !cacheReleased) {
      cacheReleased = true;
      releaseSharedFigureCache();
    }
  };

  function clear() {
    if (currentInstance) {
      currentInstance.release();
      currentInstance = undefined;
      current = undefined;
    } else if (current) {
      disposeTree(current);
      current = undefined;
    }
    rig?.renderer.renderLists.dispose();
  }

  const detachActiveInstance = () => {
    if (rig) {
      rig.canvas.removeEventListener("webglcontextlost", handleContextLost);
    }
    clear();
  };

  const detachPooledOnTeardown = () => {
    detachActiveInstance();
    rig = undefined;
  };

  const handleContextLost = () => {
    // Always detach any mounted shared FigureCache instance BEFORE tearing down
    // the pooled scene so shared BufferGeometries/Materials are never disposed.
    detachActiveInstance();
    if (usePooled) {
      if (activePooledDetach === detachPooledOnTeardown) {
        activePooledDetach = undefined;
      }
      disposePooledTurntable();
      rig = undefined;
    }
    onLost();
  };

  function dispose() {
    if (closed) return;
    closed = true;
    showSeq += 1;
    resize?.disconnect();
    resize = undefined;
    if (activePooledDetach === detachPooledOnTeardown) {
      activePooledDetach = undefined;
    }
    if (rig) {
      rig.canvas.removeEventListener("webglcontextlost", handleContextLost);
    }
    clear();
    if (usePooled && rig && rig === pooledRig) {
      // Detach the pooled canvas from the closing popover DOM tree and shrink
      // its framebuffer while preserving the warm WebGL2 context + PMREM.
      if (!rig.gl.isContextLost()) {
        rig.renderer.setDrawingBufferSize(1, 1, 1);
      }
      if (typeof rig.canvas.remove === "function") {
        rig.canvas.remove();
      }
      pooledInUse = false;
      if (
        typeof window !== "undefined" &&
        typeof window.setTimeout === "function" &&
        pooledIdleTimer === undefined
      ) {
        pooledIdleTimer = window.setTimeout(() => {
          pooledIdleTimer = undefined;
          if (!pooledInUse) disposePooledTurntable();
        }, POOLED_IDLE_DISPOSE_MS);
      }
      rig = undefined;
    } else if (rig) {
      const owned = rig;
      rig = undefined;
      destroyGpuRig(owned);
    }
    hostEl = undefined;
    releaseCacheOnce();
  }

  try {
    if (usePooled) {
      if (pooledIdleTimer !== undefined) {
        window.clearTimeout(pooledIdleTimer);
        pooledIdleTimer = undefined;
      }
      if (pooledRig && pooledRig.gl.isContextLost()) {
        disposePooledTurntable();
      }
      if (!pooledRig) {
        const doc = target.ownerDocument ?? document;
        const pooledCanvas = doc.createElement("canvas");
        pooledCanvas.className = "pointer-events-none block size-full";
        pooledRig = createGpuRig(pooledCanvas, true);
        ensurePagehideCleanup();
      }
      pooledInUse = true;
      activePooledDetach = detachPooledOnTeardown;
      rig = pooledRig;
      hostEl = target;
      hostEl.append(rig.canvas);
    } else {
      const canvas = isHostContainer
        ? (target.ownerDocument ?? document).createElement("canvas")
        : (target as HTMLCanvasElement);
      if (isHostContainer) {
        canvas.className = "pointer-events-none block size-full";
      }
      rig = createGpuRig(canvas, isHostContainer);
      if (isHostContainer) {
        target.append(canvas);
        hostEl = target;
      }
    }

    const activeRig = rig;
    const measureEl = hostEl ?? activeRig.canvas;

    const draw = () => {
      const { clientWidth: w, clientHeight: h } = measureEl;
      if (closed || !current || !w || !h || !rig) return;
      try {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        if (
          activeRig.canvas.width !== Math.floor(w * dpr) ||
          activeRig.canvas.height !== Math.floor(h * dpr)
        ) {
          activeRig.renderer.setDrawingBufferSize(w, h, dpr);
        }
        activeRig.camera.aspect = w / h;
        activeRig.camera.updateProjectionMatrix();
        const distance = 4.24 / Math.min(1, activeRig.camera.aspect);
        activeRig.camera.position.setFromSphericalCoords(
          distance,
          Math.PI / 2 - 0.19,
          T.MathUtils.degToRad(angle),
        );
        activeRig.camera.position.y += 0.72;
        activeRig.camera.lookAt(0, 0.72, 0);
        activeRig.renderer.render(activeRig.scene, activeRig.camera);
      } catch {
        handleContextLost();
      }
    };

    resize = new ResizeObserver(draw);
    activeRig.canvas.addEventListener("webglcontextlost", handleContextLost);
    resize.observe(measureEl);

    return {
      async show(id: string, yaw: number, signal: AbortSignal) {
        const seq = ++showSeq;
        if (sharedCache) {
          const instance = await sharedCache.instantiate(id, {
            priority: 10,
            signal,
            useByteCache: usePooled,
          });
          if (signal.aborted || closed || seq !== showSeq || !rig) {
            instance.release();
            return;
          }
          clear();
          currentInstance = instance;
          current = instance.root;
          activeRig.scene.add(instance.root);
          angle = yaw;
          draw();
          return;
        }
        const model = await loadFigure(id);
        if (signal.aborted || closed || seq !== showSeq || !rig) {
          disposeTree(model);
          return;
        }
        clear();
        current = model;
        activeRig.scene.add(model);
        angle = yaw;
        draw();
      },
      rotate(yaw: number) {
        angle = yaw;
        draw();
      },
      clear,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export type Turntable = ReturnType<typeof createTurntable>;
