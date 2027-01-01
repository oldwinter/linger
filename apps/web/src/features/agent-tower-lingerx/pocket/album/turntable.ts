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
}

// One renderer per open sleeve or canvas inspector. Paints on selection, resize, or input.
// R2 pieces face +Z, stand on y=0 and share a height of 1.6.
export function createTurntable(
  canvas: HTMLCanvasElement,
  onLost: () => void,
  options?: TurntableOptions,
) {
  const context = canvas.getContext("webgl2", { alpha: true, antialias: true });
  if (!context) throw Error("WebGL unavailable");
  const gl = context;
  const useSharedCache = Boolean(options?.useSharedCache);
  const sharedCache: FigureCache | undefined = useSharedCache
    ? acquireSharedFigureCache()
    : undefined;
  let cacheReleased = false;
  let renderer: T.WebGLRenderer | undefined;
  let scene: T.Scene | undefined;
  let lightMap: T.WebGLRenderTarget | undefined;
  let current: T.Group | undefined;
  let currentInstance: FigureInstance | undefined;
  let angle = 0;
  let closed = false;
  let showSeq = 0;
  let resize: ResizeObserver | undefined;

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
    renderer?.renderLists.dispose();
  }

  function dispose() {
    if (closed) return;
    closed = true;
    showSeq += 1;
    resize?.disconnect();
    canvas.removeEventListener("webglcontextlost", onLost);
    clear();
    if (scene) disposeTree(scene);
    lightMap?.dispose();
    renderer?.dispose();
    if (renderer && !gl.isContextLost()) renderer.forceContextLoss();
    releaseCacheOnce();
  }

  try {
    renderer = new T.WebGLRenderer({
      canvas,
      context,
      alpha: true,
      antialias: true,
    });
    scene = new T.Scene();
    const camera = new T.PerspectiveCamera(32, 1, 0.05, 16);
    const environment = new RoomEnvironment();
    const pmrem = new T.PMREMGenerator(renderer);

    const draw = () => {
      const { clientWidth: w, clientHeight: h } = canvas;
      if (closed || !current || !w || !h || !renderer || !scene) return;
      try {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        if (
          canvas.width !== Math.floor(w * dpr) ||
          canvas.height !== Math.floor(h * dpr)
        ) {
          renderer.setDrawingBufferSize(w, h, dpr);
        }
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        const distance = 3.96 / Math.min(1, camera.aspect);
        camera.position.setFromSphericalCoords(
          distance,
          Math.PI / 2 - 0.175,
          T.MathUtils.degToRad(angle),
        );
        camera.position.y += 0.8;
        camera.lookAt(0, 0.8, 0);
        renderer.render(scene, camera);
      } catch {
        onLost();
      }
    };

    resize = new ResizeObserver(draw);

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
      const map = texture(128, 128, (c) => {
        const shadow = c.createRadialGradient(64, 64, 0, 64, 64, 64);
        shadow.addColorStop(0, "#25162a99");
        shadow.addColorStop(0.48, "#25162a40");
        shadow.addColorStop(1, "#25162a00");
        c.fillStyle = shadow;
        c.fillRect(0, 0, 128, 128);
      });
      const ground = new T.Mesh(
        new T.PlaneGeometry(1.8, 1.5),
        new T.MeshBasicMaterial({
          map,
          transparent: true,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      ground.rotation.x = -Math.PI / 2;
      ground.position.y = -0.002;
      scene.add(ground);
      canvas.addEventListener("webglcontextlost", onLost);
      resize.observe(canvas);
    } finally {
      environment.dispose();
      pmrem.dispose();
    }

    return {
      async show(id: string, yaw: number, signal: AbortSignal) {
        const seq = ++showSeq;
        if (sharedCache) {
          const instance = await sharedCache.instantiate(id, {
            priority: 10,
            signal,
          });
          if (signal.aborted || closed || seq !== showSeq || !scene) {
            instance.release();
            return;
          }
          clear();
          currentInstance = instance;
          current = instance.root;
          scene.add(instance.root);
          angle = yaw;
          draw();
          return;
        }
        const model = await loadFigure(id);
        if (signal.aborted || closed || seq !== showSeq || !scene) {
          disposeTree(model);
          return;
        }
        clear();
        current = model;
        scene.add(model);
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
