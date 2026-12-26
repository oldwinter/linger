import * as THREE from "three";

import { CrewDirector } from "./crew-director";
import { createScreenAtlas, type ScreenAtlasController } from "./screens";
import {
  buildTowerScene,
  getTowerThemePalette,
  type BuiltTowerScene,
} from "./tower-builder";
import type {
  ProjectedAgentBadge,
  ResolvedTowerTheme,
  TowerInteractiveSelection,
  TowerSpatialPlan,
  TowerViewModel,
} from "./types";

const MAX_PIXEL_BUDGET = 2_400_000;
const LIVE_INTERACTION_HOLD_MS = 4_000;
const AMBIENT_FRAME_INTERVAL_MS = 34; // ~30 fps via true setTimeout sleep
const MIN_YAW = 0.35; // Keep front-and-right cutaway open without clipping back walls
const MAX_YAW = 1.22;
const MIN_PITCH = 0.34;
const MAX_PITCH = 0.88;
const DEFAULT_YAW = 0.72;
const DEFAULT_PITCH = 0.43;

export interface StageControllerCallbacks {
  readonly onSelect: (selection: TowerInteractiveSelection | null) => void;
  readonly onBadgesChange: (badges: readonly ProjectedAgentBadge[]) => void;
  readonly onResetView?: () => void;
  readonly onContextLost?: () => void;
}

export interface StageRendererLike {
  readonly domElement: HTMLCanvasElement;
  outputColorSpace: string;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
  forceContextLoss(): void;
}

export interface StageControllerOptions {
  readonly rendererFactory?: () => StageRendererLike;
}

/**
 * Checks whether WebGL2 is available in the current browser before allocating
 * a Three.js WebGLRenderer, returning false safely in jsdom or restricted GPUs.
 */
export function isWebGL2Available(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext("webgl2", {
      antialias: false,
      failIfMajorPerformanceCaveat: false,
    });
    if (!gl) return false;
    const lose = gl.getExtension("WEBGL_lose_context");
    lose?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export class AgentTowerStageController {
  readonly #container: HTMLElement;
  readonly #callbacks: StageControllerCallbacks;
  readonly #renderer: StageRendererLike;
  readonly #scene: THREE.Scene;
  readonly #camera: THREE.OrthographicCamera;
  readonly #hemiLight: THREE.HemisphereLight;
  readonly #dirLight: THREE.DirectionalLight;
  readonly #screenAtlas: ScreenAtlasController;
  readonly #crewDirector: CrewDirector;
  readonly #raycaster = new THREE.Raycaster();
  readonly #pointerNdc = new THREE.Vector2();

  #builtScene: BuiltTowerScene | null = null;
  #plan: TowerSpatialPlan | null = null;
  #selectedActorId: string | null = null;
  #focusFloorId: string | null = null;
  #reducedMotion = false;

  // Camera orbit / pan / zoom state (current vs damped target)
  #yaw = DEFAULT_YAW;
  #targetYaw = DEFAULT_YAW;
  #pitch = DEFAULT_PITCH;
  #targetPitch = DEFAULT_PITCH;
  #zoom = 1.0;
  #targetZoom = 1.0;
  #frustumSize = 18;
  #targetCenter = new THREE.Vector3(0, 3.6, 0);
  #currentCenter = new THREE.Vector3(0, 3.6, 0);

  // Pointer drag bookkeeping
  #pointerId: number | null = null;
  #dragMode: "none" | "pan" | "orbit" = "none";
  #pointerDownPos = { x: 0, y: 0 };
  #lastPointerPos = { x: 0, y: 0 };
  #pointerMoved = false;

  // 60 / 30 / 0 fps smart power-saving scheduler state
  #disposed = false;
  #documentVisible =
    typeof document === "undefined"
      ? true
      : document.visibilityState !== "hidden";
  #inViewport = true;
  #lastInteractionMs = Date.now();
  #rafId: number | null = null;
  #ambientTimerId: number | null = null;
  #needsRenderOnResume = false;
  #lastFrameMs = 0;
  #lastBadgeEmitMs = 0;
  #viewportWidth = 0;
  #viewportHeight = 0;

  #resizeObserver: ResizeObserver | null = null;
  #intersectionObserver: IntersectionObserver | null = null;

  constructor(
    container: HTMLElement,
    callbacks: StageControllerCallbacks,
    options?: StageControllerOptions,
  ) {
    this.#container = container;
    this.#callbacks = callbacks;

    let createdRenderer: StageRendererLike | null = null;
    let createdAtlas: ScreenAtlasController | null = null;
    let stageReadyForDispose = false;
    try {
      const nextRenderer: StageRendererLike = options?.rendererFactory
        ? options.rendererFactory()
        : new THREE.WebGLRenderer({
            antialias: true,
            alpha: false,
            powerPreference: "high-performance",
          });
      createdRenderer = nextRenderer;
      nextRenderer.outputColorSpace = THREE.SRGBColorSpace;
      nextRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      nextRenderer.toneMappingExposure = 1.04;
      nextRenderer.domElement.style.display = "block";
      nextRenderer.domElement.style.width = "100%";
      nextRenderer.domElement.style.height = "100%";
      nextRenderer.domElement.style.touchAction = "none";
      nextRenderer.domElement.setAttribute("data-testid", "agent-tower-canvas");
      container.appendChild(nextRenderer.domElement);
      this.#renderer = nextRenderer;

      this.#scene = new THREE.Scene();
      this.#camera = new THREE.OrthographicCamera(-9, 9, 6, -6, 0.1, 140);

      // Subtle global fill lights (static lamp pools are CPU vertex-baked: 0 PointLights)
      this.#hemiLight = new THREE.HemisphereLight("#FFF8EE", "#A88B72", 0.96);
      this.#dirLight = new THREE.DirectionalLight("#FFEDD2", 0.85);
      this.#dirLight.position.set(16, 26, 18);
      this.#scene.add(this.#hemiLight, this.#dirLight);

      createdAtlas = createScreenAtlas();
      this.#screenAtlas = createdAtlas;
      this.#crewDirector = new CrewDirector();
      stageReadyForDispose = true;

      this.#bindEvents();
      this.#handleResize();
      this.#scheduleNextTick();
    } catch (error) {
      if (stageReadyForDispose) {
        try {
          this.dispose();
        } catch {
          // Ignore partial teardown errors
        }
      } else {
        try {
          createdAtlas?.dispose();
        } catch {
          // Ignore partial teardown errors
        }
        if (createdRenderer) {
          try {
            if (createdRenderer.domElement?.parentElement === container) {
              container.removeChild(createdRenderer.domElement);
            }
            createdRenderer.dispose();
            createdRenderer.forceContextLoss();
          } catch {
            // Ignore partial teardown errors
          }
        }
      }
      throw error;
    }
  }

  get powerMode(): "live" | "ambient" | "hidden" {
    return this.#resolvePowerMode();
  }

  get focusFloorId(): string | null {
    return this.#focusFloorId;
  }

  get targetZoom(): number {
    return this.#targetZoom;
  }

  get builtScene(): BuiltTowerScene | null {
    return this.#builtScene;
  }

  get camera(): THREE.OrthographicCamera {
    return this.#camera;
  }

  updateScene(input: {
    readonly plan: TowerSpatialPlan;
    readonly viewModel: TowerViewModel;
    readonly theme: ResolvedTowerTheme;
    readonly reducedMotion: boolean;
    readonly rebuildArchitecture: boolean;
    readonly resetCamera?: boolean;
  }): void {
    this.#plan = input.plan;
    this.#reducedMotion = input.reducedMotion;

    const palette = getTowerThemePalette(
      input.theme,
      input.viewModel.isNightQuotaWait,
    );
    this.#scene.background = new THREE.Color(palette.bgHex);
    this.#hemiLight.color.set(palette.ambientSkyHex);
    this.#hemiLight.groundColor.set(palette.ambientGroundHex);
    this.#hemiLight.intensity = palette.ambientIntensity;
    this.#dirLight.color.set(palette.dirLightHex);
    this.#dirLight.intensity = palette.dirLightIntensity;

    const isFirstBuild = !this.#builtScene;
    if (input.rebuildArchitecture || isFirstBuild) {
      if (this.#builtScene) {
        this.#scene.remove(this.#builtScene.root);
        this.#builtScene.dispose();
        this.#builtScene = null;
      }

      this.#builtScene = buildTowerScene({
        plan: input.plan,
        agents: input.viewModel.agents,
        theme: input.theme,
        nightQuotaWait: input.viewModel.isNightQuotaWait,
        screenTexture: this.#screenAtlas.texture,
        basementOnline: input.viewModel.basementEveryday.online,
      });
      this.#scene.add(this.#builtScene.root);
      const shouldReset = input.resetCamera ?? isFirstBuild;
      this.#crewDirector.attachToScene(
        this.#builtScene,
        input.plan,
        input.viewModel.agents,
        input.viewModel.handoffEdges,
        shouldReset,
      );
      if (shouldReset) {
        this.resetCamera(true);
      } else {
        this.#updateCameraProjection();
      }
    } else {
      // Incremental live status update: mutate monitor UVs in-place & animate
      // actors smoothly with zero geometry rebuild and zero camera reset.
      this.#builtScene?.updateScreenStates(input.viewModel.agents, input.plan);
      this.#crewDirector.syncAgents(
        input.plan,
        input.viewModel.agents,
        input.viewModel.handoffEdges,
        false,
      );
      if (input.resetCamera) {
        this.resetCamera(true);
      }
    }

    const isInteractiveChange =
      isFirstBuild || input.rebuildArchitecture || Boolean(input.resetCamera);

    if (this.#resolvePowerMode() === "hidden") {
      this.#needsRenderOnResume = true;
      return;
    }

    if (isInteractiveChange) {
      this.#markInteraction();
    }

    const activeMode = this.#resolvePowerMode();
    if (activeMode === "hidden") {
      this.#needsRenderOnResume = true;
      return;
    }
    this.#renderOnce(0.016, true, activeMode);
    this.#scheduleNextTick();
  }

  setSelection(actorId: string | null): void {
    this.#selectedActorId = actorId;
    if (this.#resolvePowerMode() !== "hidden") {
      this.#markInteraction();
    }
  }

  setFocusFloor(floorId: string | null, force = false): void {
    const changed = this.#focusFloorId !== floorId;
    this.#focusFloorId = floorId;
    if (!this.#plan || (!changed && !force)) return;
    if (!floorId) {
      this.resetCamera(false);
      return;
    }
    const floor = this.#plan.floorById.get(floorId);
    if (!floor) return;
    const centerX = this.#plan.scale === "loft" ? 0.5 : 0.35;
    this.#targetCenter.set(centerX, floor.yBase + floor.height * 0.48, 0);
    this.#targetZoom = this.#computeFocusFloorZoom();
    if (this.#resolvePowerMode() !== "hidden") {
      this.#markInteraction();
    } else {
      this.#needsRenderOnResume = true;
    }
  }

  resetCamera(immediate = false): void {
    if (!this.#plan) return;
    const hadFocusFloor = this.#focusFloorId !== null;
    this.#focusFloorId = null;
    const totalH = this.#plan.totalHeight;
    const centerX = this.#plan.scale === "loft" ? 0.9 : 0.55;
    this.#frustumSize = Math.max(13.8, totalH * 1.12 + 5.0);
    this.#targetYaw = DEFAULT_YAW;
    this.#targetPitch = DEFAULT_PITCH;
    this.#targetZoom = 1.0;
    this.#targetCenter.set(centerX, totalH * 0.47, 0);
    if (immediate) {
      this.#yaw = this.#targetYaw;
      this.#pitch = this.#targetPitch;
      this.#zoom = this.#targetZoom;
      this.#currentCenter.copy(this.#targetCenter);
    }
    this.#updateCameraProjection();
    if (hadFocusFloor) {
      this.#callbacks.onResetView?.();
    }
    if (this.#resolvePowerMode() !== "hidden") {
      this.#markInteraction();
    } else {
      this.#needsRenderOnResume = true;
    }
  }

  /** Programmatic orbit/zoom helper useful for keyboard controls and smooth demos. */
  nudgeOrbit(deltaYaw: number, deltaPitch = 0, deltaZoom = 0): void {
    this.#targetYaw = THREE.MathUtils.clamp(
      this.#targetYaw + deltaYaw,
      MIN_YAW,
      MAX_YAW,
    );
    this.#targetPitch = THREE.MathUtils.clamp(
      this.#targetPitch + deltaPitch,
      MIN_PITCH,
      MAX_PITCH,
    );
    this.#targetZoom = THREE.MathUtils.clamp(
      this.#targetZoom + deltaZoom,
      0.7,
      2.4,
    );
    this.#markInteraction();
  }

  #isTransitionActive(): boolean {
    if (
      Math.abs(this.#yaw - this.#targetYaw) > 0.001 ||
      Math.abs(this.#pitch - this.#targetPitch) > 0.001 ||
      Math.abs(this.#zoom - this.#targetZoom) > 0.001 ||
      this.#currentCenter.distanceToSquared(this.#targetCenter) > 0.0004
    ) {
      return true;
    }
    if (this.#builtScene && this.#plan) {
      const focusFloor = this.#focusFloorId
        ? (this.#plan.floorById.get(this.#focusFloorId) ?? null)
        : null;
      const focusLevel = focusFloor ? focusFloor.levelIndex : null;
      for (const fg of this.#builtScene.floorGroups) {
        const lifted = focusLevel !== null && fg.floor.levelIndex > focusLevel;
        const targetY = lifted ? fg.baseY + 8.5 : fg.baseY;
        if (Math.abs(fg.group.position.y - targetY) > 0.02) {
          return true;
        }
      }
    }
    return false;
  }

  #resolvePowerMode(): "live" | "ambient" | "hidden" {
    if (
      this.#disposed ||
      !this.#documentVisible ||
      !this.#inViewport ||
      this.#viewportWidth <= 0 ||
      this.#viewportHeight <= 0
    ) {
      return "hidden";
    }
    const recentlyActive =
      Date.now() - this.#lastInteractionMs < LIVE_INTERACTION_HOLD_MS;
    if (recentlyActive || this.#isTransitionActive()) {
      return "live";
    }
    return "ambient";
  }

  #cancelPendingTicks(): void {
    if (this.#rafId !== null) {
      window.cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
    if (this.#ambientTimerId !== null) {
      window.clearTimeout(this.#ambientTimerId);
      this.#ambientTimerId = null;
    }
  }

  #markInteraction(): void {
    this.#lastInteractionMs = Date.now();
    if (this.#resolvePowerMode() === "hidden") {
      this.#cancelPendingTicks();
      return;
    }
    if (this.#ambientTimerId !== null) {
      window.clearTimeout(this.#ambientTimerId);
      this.#ambientTimerId = null;
      this.#scheduleNextTick();
    } else if (this.#rafId === null && !this.#disposed) {
      this.#scheduleNextTick();
    }
  }

  #scheduleNextTick(): void {
    if (this.#disposed) return;
    const mode = this.#resolvePowerMode();
    if (mode === "hidden") {
      this.#cancelPendingTicks();
      return;
    }
    if (mode === "live") {
      if (this.#ambientTimerId !== null) {
        window.clearTimeout(this.#ambientTimerId);
        this.#ambientTimerId = null;
      }
      if (this.#rafId !== null) return;
      this.#rafId = window.requestAnimationFrame((nowMs) => {
        this.#rafId = null;
        this.#tick(nowMs, "live");
      });
    } else {
      if (this.#rafId !== null) {
        window.cancelAnimationFrame(this.#rafId);
        this.#rafId = null;
      }
      if (this.#ambientTimerId !== null) return;
      // True sleep via setTimeout (zero idle rAF spin after 4s idle)
      this.#ambientTimerId = window.setTimeout(() => {
        this.#ambientTimerId = null;
        this.#tick(performance.now(), "ambient");
      }, AMBIENT_FRAME_INTERVAL_MS);
    }
  }

  #tick(nowMs: number, mode: "live" | "ambient"): void {
    if (this.#disposed) return;
    if (this.#resolvePowerMode() === "hidden") {
      this.#cancelPendingTicks();
      this.#needsRenderOnResume = true;
      return;
    }
    const dt =
      this.#lastFrameMs > 0
        ? Math.min(0.08, Math.max(0.008, (nowMs - this.#lastFrameMs) / 1000))
        : 0.016;
    this.#lastFrameMs = nowMs;
    this.#renderOnce(dt, false, mode);
    this.#scheduleNextTick();
  }

  #renderOnce(
    dt: number,
    forceBadges = false,
    mode: "live" | "ambient" = "live",
  ): void {
    if (this.#disposed || !this.#builtScene || !this.#plan) return;
    if (this.#resolvePowerMode() === "hidden") {
      this.#needsRenderOnResume = true;
      return;
    }
    this.#needsRenderOnResume = false;

    // 1. Damped orthographic camera interpolation
    const damp = this.#reducedMotion ? 1 : 1 - Math.exp(-8.5 * dt);
    this.#yaw = THREE.MathUtils.lerp(this.#yaw, this.#targetYaw, damp);
    this.#pitch = THREE.MathUtils.lerp(this.#pitch, this.#targetPitch, damp);
    this.#zoom = THREE.MathUtils.lerp(this.#zoom, this.#targetZoom, damp);
    this.#currentCenter.lerp(this.#targetCenter, damp);

    const dist = 36;
    const cosP = Math.cos(this.#pitch);
    this.#camera.position.set(
      this.#currentCenter.x + dist * cosP * Math.sin(this.#yaw),
      this.#currentCenter.y + dist * Math.sin(this.#pitch),
      this.#currentCenter.z + dist * cosP * Math.cos(this.#yaw),
    );
    this.#camera.lookAt(this.#currentCenter);
    this.#camera.zoom = this.#zoom;
    this.#camera.updateProjectionMatrix();

    // 2. Single-floor lift & upper-floor fade animation (keep Early-Z opaque when opacity >= 0.99)
    const focusFloor = this.#focusFloorId
      ? (this.#plan.floorById.get(this.#focusFloorId) ?? null)
      : null;
    const focusLevel = focusFloor ? focusFloor.levelIndex : null;

    for (const fg of this.#builtScene.floorGroups) {
      const lifted = focusLevel !== null && fg.floor.levelIndex > focusLevel;
      const targetY = lifted ? fg.baseY + 8.5 : fg.baseY;
      const targetOpacity = lifted ? 0.0 : 1.0;
      fg.group.position.y = THREE.MathUtils.lerp(
        fg.group.position.y,
        targetY,
        damp,
      );
      if (Math.abs(fg.group.position.y - targetY) < 0.005) {
        fg.group.position.y = targetY;
      }
      let maxOpacity = 0;
      for (const mat of fg.fadeMaterials) {
        if ("opacity" in mat && typeof mat.opacity === "number") {
          let nextOpacity = THREE.MathUtils.lerp(
            mat.opacity,
            targetOpacity,
            damp,
          );
          if (Math.abs(nextOpacity - targetOpacity) < 0.005) {
            nextOpacity = targetOpacity;
          }
          mat.opacity = nextOpacity;
          const shouldBeTransparent = nextOpacity < 0.99;
          if (mat.transparent !== shouldBeTransparent) {
            mat.transparent = shouldBeTransparent;
            mat.depthWrite = !shouldBeTransparent;
            mat.needsUpdate = true;
          }
          if (nextOpacity > maxOpacity) maxOpacity = nextOpacity;
        }
      }
      fg.group.visible = maxOpacity > 0.03;
    }

    // 3. Update shared procedural screen atlas (12fps live / 6fps ambient)
    this.#screenAtlas.update(
      performance.now() / 1000,
      mode,
      this.#reducedMotion,
    );

    // 4. Update crew choreography, elevator cab, and needs_you beacons
    this.#crewDirector.update(dt, {
      selectedActorId: this.#selectedActorId,
      focusFloorLevel: focusLevel,
      reducedMotion: this.#reducedMotion,
    });

    // 5. Render scene
    this.#renderer.render(this.#scene, this.#camera);

    // 6. Emit projected 2D badge coordinates (throttled to ~20fps so React HUD stays butter-smooth)
    const now = performance.now();
    if (forceBadges || now - this.#lastBadgeEmitMs >= 50) {
      this.#lastBadgeEmitMs = now;
      const badges = this.#crewDirector.projectAgentBadges(
        this.#camera,
        this.#viewportWidth,
        this.#viewportHeight,
        focusLevel,
      );
      this.#callbacks.onBadgesChange(badges);
    }
  }

  #computeFocusFloorZoom(): number {
    if (!this.#plan) return 1.0;
    const desiredZoom = this.#plan.scale === "tower" ? 1.48 : 1.24;
    const baseVisibleHalfW = Math.max(0.01, this.#camera.right);
    const floorHalfX =
      this.#plan.scale === "tower"
        ? this.#plan.footprintWidth / 2 + 1.85
        : this.#plan.footprintWidth / 2 + 0.85;
    const halfZ = this.#plan.footprintDepth / 2;
    const floorProjectedHalfW =
      floorHalfX * Math.abs(Math.cos(DEFAULT_YAW)) +
      halfZ * Math.abs(Math.sin(DEFAULT_YAW)) +
      0.5;
    const maxSafeZoom = Math.max(1.02, baseVisibleHalfW / floorProjectedHalfW);
    return Math.min(desiredZoom, maxSafeZoom);
  }

  #updateCameraProjection(): void {
    const aspect =
      this.#viewportHeight > 0
        ? this.#viewportWidth / this.#viewportHeight
        : 16 / 9;
    const baseHalfH = this.#frustumSize / 2;
    // Dual-axis orthographic fit: widen frustum on narrow/portrait viewports
    // (e.g., 390x844 mobile) so the entire building + courtyard/elevator fits
    // horizontally with balanced left/right breathing room.
    const halfX = this.#plan
      ? this.#plan.scale === "loft"
        ? this.#plan.footprintWidth / 2 + 2.4
        : this.#plan.footprintWidth / 2 + 1.95
      : 8.6;
    const halfZ = this.#plan ? this.#plan.footprintDepth / 2 : 4.7;
    const requiredHalfW =
      halfX * Math.abs(Math.cos(DEFAULT_YAW)) +
      halfZ * Math.abs(Math.sin(DEFAULT_YAW)) +
      1.15;
    const halfH = Math.max(baseHalfH, requiredHalfW / Math.max(aspect, 0.35));
    const halfW = halfH * aspect;
    this.#camera.left = -halfW;
    this.#camera.right = halfW;
    this.#camera.top = halfH;
    this.#camera.bottom = -halfH;
    if (this.#focusFloorId && this.#plan?.floorById.has(this.#focusFloorId)) {
      this.#targetZoom = Math.min(
        this.#targetZoom,
        this.#computeFocusFloorZoom(),
      );
    }
    this.#camera.updateProjectionMatrix();
  }

  #handleResize = (): void => {
    const rect = this.#container.getBoundingClientRect();
    const width = Math.max(0, Math.floor(rect.width));
    const height = Math.max(0, Math.floor(rect.height));
    this.#viewportWidth = width;
    this.#viewportHeight = height;
    if (width === 0 || height === 0) {
      this.#cancelPendingTicks();
      this.#needsRenderOnResume = true;
      return;
    }

    // Pixel budget guard: cap effective DPR so GPU memory & SwiftShader time stay bounded
    const rawDpr = Math.min(window.devicePixelRatio || 1, 2);
    const maxDprForBudget = Math.sqrt(MAX_PIXEL_BUDGET / (width * height));
    const effectiveDpr = Math.max(1, Math.min(rawDpr, maxDprForBudget));

    this.#renderer.setPixelRatio(effectiveDpr);
    this.#renderer.setSize(width, height, false);
    this.#updateCameraProjection();

    if (this.#resolvePowerMode() === "hidden") {
      this.#needsRenderOnResume = true;
      return;
    }
    this.#renderOnce(
      0.016,
      true,
      this.#resolvePowerMode() === "ambient" ? "ambient" : "live",
    );
    this.#scheduleNextTick();
  };

  #onPointerDown = (event: PointerEvent): void => {
    if (this.#pointerId !== null) return;
    this.#pointerId = event.pointerId;
    this.#markInteraction();
    this.#pointerDownPos = { x: event.clientX, y: event.clientY };
    this.#lastPointerPos = { x: event.clientX, y: event.clientY };
    this.#pointerMoved = false;
    this.#dragMode = event.button === 2 || event.shiftKey ? "orbit" : "pan";
    try {
      this.#renderer.domElement.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointerId
    }
  };

  #onPointerMove = (event: PointerEvent): void => {
    if (this.#pointerId !== event.pointerId) return;
    this.#markInteraction();
    const dx = event.clientX - this.#lastPointerPos.x;
    const dy = event.clientY - this.#lastPointerPos.y;
    this.#lastPointerPos = { x: event.clientX, y: event.clientY };

    if (
      Math.hypot(
        event.clientX - this.#pointerDownPos.x,
        event.clientY - this.#pointerDownPos.y,
      ) > 5
    ) {
      this.#pointerMoved = true;
    }

    if (this.#dragMode === "orbit") {
      this.#targetYaw = THREE.MathUtils.clamp(
        this.#targetYaw - dx * 0.006,
        MIN_YAW,
        MAX_YAW,
      );
      this.#targetPitch = THREE.MathUtils.clamp(
        this.#targetPitch + dy * 0.005,
        MIN_PITCH,
        MAX_PITCH,
      );
    } else {
      // Isometric camera-aligned pan scaled by active frustum height so
      // narrow portrait viewports track pointer movement 1:1.
      const visibleWorldHeight = Math.max(
        1,
        this.#camera.top - this.#camera.bottom,
      );
      const scale =
        visibleWorldHeight / Math.max(1, this.#viewportHeight) / this.#zoom;
      const rightX = Math.cos(this.#yaw);
      const rightZ = -Math.sin(this.#yaw);
      this.#targetCenter.x = THREE.MathUtils.clamp(
        this.#targetCenter.x - dx * scale * rightX,
        -9,
        9,
      );
      this.#targetCenter.z = THREE.MathUtils.clamp(
        this.#targetCenter.z - dx * scale * rightZ,
        -7,
        7,
      );
      const maxH = this.#plan ? this.#plan.totalHeight + 2 : 14;
      this.#targetCenter.y = THREE.MathUtils.clamp(
        this.#targetCenter.y + dy * scale,
        -1,
        maxH,
      );
    }
  };

  #cancelDrag = (): void => {
    this.#pointerId = null;
    this.#dragMode = "none";
  };

  #onPointerCancel = (event: PointerEvent): void => {
    if (this.#pointerId === event.pointerId) this.#cancelDrag();
  };

  #onPointerUp = (event: PointerEvent): void => {
    if (this.#pointerId !== event.pointerId) return;
    const wasClick = !this.#pointerMoved && event.button === 0;
    this.#cancelDrag();
    try {
      this.#renderer.domElement.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events
    }
    if (wasClick) {
      this.#performHitTest(event.clientX, event.clientY);
    }
  };

  #onDoubleClick = (event: MouseEvent): void => {
    const hit = this.#raycastInteractive(event.clientX, event.clientY);
    if (!hit) {
      this.#focusFloorId = null;
      this.resetCamera(false);
      this.#callbacks.onResetView?.();
    }
  };

  #onWheel = (event: WheelEvent): void => {
    if (event.deltaY === 0) return;
    event.preventDefault();
    this.#markInteraction();
    const factor = event.deltaY > 0 ? 0.92 : 1.09;
    this.#targetZoom = THREE.MathUtils.clamp(
      this.#targetZoom * factor,
      0.7,
      2.4,
    );
  };

  #onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
  };

  #onKeyDown = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable)
    ) {
      return;
    }
    if (event.key === "0") {
      this.#focusFloorId = null;
      this.resetCamera(false);
      this.#callbacks.onResetView?.();
    }
  };

  #onVisibilityChange = (): void => {
    this.#documentVisible = document.visibilityState !== "hidden";
    if (!this.#documentVisible) {
      this.#cancelPendingTicks();
      return;
    }
    this.#lastFrameMs = 0;
    if (this.#needsRenderOnResume) {
      this.#renderOnce(
        0.016,
        true,
        this.#resolvePowerMode() === "ambient" ? "ambient" : "live",
      );
    }
    this.#scheduleNextTick();
  };

  #onWindowFocus = (): void => {
    if (this.#resolvePowerMode() !== "hidden") {
      this.#markInteraction();
    }
  };

  #onWindowBlur = (): void => {
    this.#cancelDrag();
    // Allow immediate ambient power-saving drop when window loses focus
    this.#lastInteractionMs = 0;
    if (this.#resolvePowerMode() === "ambient") {
      this.#scheduleNextTick();
    }
  };

  #onWebGlContextLost = (event: Event): void => {
    event.preventDefault();
    this.#callbacks.onContextLost?.();
  };

  #raycastInteractive(
    clientX: number,
    clientY: number,
  ): TowerInteractiveSelection | null {
    if (!this.#builtScene) return null;
    const rect = this.#renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    this.#pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.#pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.#raycaster.setFromCamera(this.#pointerNdc, this.#camera);

    // Prioritize clickable agents over room zones
    const agentHits = this.#raycaster.intersectObjects(
      this.#crewDirector.getHitMeshes(),
      false,
    );
    for (const hit of agentHits) {
      if (!hit.object.parent?.visible) continue;
      const actorId = hit.object.userData?.actorId;
      if (typeof actorId === "string") {
        return { kind: "agent", actorId };
      }
    }

    const zoneHits = this.#raycaster.intersectObjects(
      this.#builtScene.interactiveHitMeshes as THREE.Object3D[],
      false,
    );
    for (const hit of zoneHits) {
      if (!hit.object.parent?.visible) continue;
      const kind = hit.object.userData?.interactiveKind;
      if (kind === "conference") return { kind: "conference" };
      if (kind === "basement") return { kind: "basement" };
    }

    return null;
  }

  #performHitTest(clientX: number, clientY: number): void {
    const selection = this.#raycastInteractive(clientX, clientY);
    this.#callbacks.onSelect(selection);
  }

  #bindEvents(): void {
    const el = this.#renderer.domElement;
    el.addEventListener("pointerdown", this.#onPointerDown);
    window.addEventListener("pointermove", this.#onPointerMove);
    window.addEventListener("pointerup", this.#onPointerUp);
    window.addEventListener("pointercancel", this.#onPointerCancel);
    el.addEventListener("lostpointercapture", this.#onPointerCancel);
    el.addEventListener("dblclick", this.#onDoubleClick);
    el.addEventListener("wheel", this.#onWheel, { passive: false });
    el.addEventListener("contextmenu", this.#onContextMenu);
    el.addEventListener("webglcontextlost", this.#onWebGlContextLost);
    window.addEventListener("keydown", this.#onKeyDown);
    window.addEventListener("focus", this.#onWindowFocus);
    window.addEventListener("blur", this.#onWindowBlur);
    document.addEventListener("visibilitychange", this.#onVisibilityChange);

    if (typeof ResizeObserver !== "undefined") {
      this.#resizeObserver = new ResizeObserver(this.#handleResize);
      this.#resizeObserver.observe(this.#container);
    }
    if (typeof IntersectionObserver !== "undefined") {
      this.#intersectionObserver = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          this.#inViewport = Boolean(entry?.isIntersecting);
          if (!this.#inViewport) {
            this.#cancelPendingTicks();
            return;
          }
          this.#lastFrameMs = 0;
          if (this.#needsRenderOnResume) {
            this.#renderOnce(
              0.016,
              true,
              this.#resolvePowerMode() === "ambient" ? "ambient" : "live",
            );
          }
          this.#scheduleNextTick();
        },
        { threshold: 0.01 },
      );
      this.#intersectionObserver.observe(this.#container);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cancelPendingTicks();

    const el = this.#renderer.domElement;
    el.removeEventListener("pointerdown", this.#onPointerDown);
    window.removeEventListener("pointermove", this.#onPointerMove);
    window.removeEventListener("pointerup", this.#onPointerUp);
    window.removeEventListener("pointercancel", this.#onPointerCancel);
    el.removeEventListener("lostpointercapture", this.#onPointerCancel);
    el.removeEventListener("dblclick", this.#onDoubleClick);
    el.removeEventListener("wheel", this.#onWheel);
    el.removeEventListener("contextmenu", this.#onContextMenu);
    el.removeEventListener("webglcontextlost", this.#onWebGlContextLost);
    window.removeEventListener("keydown", this.#onKeyDown);
    window.removeEventListener("focus", this.#onWindowFocus);
    window.removeEventListener("blur", this.#onWindowBlur);
    document.removeEventListener("visibilitychange", this.#onVisibilityChange);

    this.#resizeObserver?.disconnect();
    this.#intersectionObserver?.disconnect();

    this.#crewDirector.dispose();
    if (this.#builtScene) {
      this.#scene.remove(this.#builtScene.root);
      this.#builtScene.dispose();
      this.#builtScene = null;
    }
    this.#screenAtlas.dispose();
    this.#renderer.dispose();
    try {
      this.#renderer.forceContextLoss();
    } catch {
      // Ignore if context was already released
    }
    if (el.parentElement === this.#container) {
      this.#container.removeChild(el);
    }
  }
}
