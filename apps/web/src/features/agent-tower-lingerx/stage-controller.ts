import * as T from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Camera, overview, type Focus, type Detail } from "./camera";
import { Crew, type LoadingProgress } from "./crew-director";
import {
  environment,
  themes,
  type Day,
  type Season,
  type Theme,
} from "./environment";
import { Effects, type Perk } from "./fx";
import { disposeTree } from "./geometry";
import { HandoffArcs } from "./handoff-arcs";
import { Models } from "./models";
import type { Bounds } from "./nameplates";
import { PinOverlay } from "./pin-overlay";
import type { Plan } from "./plan";
import type { CharacterMode } from "./preferences";
import { Resonance } from "./resonance";
import { PowerLoop } from "./power";
import { Screens } from "./screens";
import {
  litWindows,
  nextApprovalKey,
  planVisualSignature,
  resetKey,
} from "./stage-shortcuts";
export { nextApprovalKey, resetKey };
import { buildTower, elevation, label, statusColor } from "./tower-builder";
import {
  acquireSharedFigureCache,
  releaseSharedFigureCache,
  type FigureCache,
  type FigureCacheStats,
} from "./pocket/figure-model";
import { DeskDisplay } from "./pocket/scene/display";
import { FloorDeskFigurines } from "./pocket/scene/floor-figurines";
import { DeskCues } from "./pocket/scene/cues";
import { Lighting } from "./pocket/scene/lighting";
import { Backdrop } from "./pocket/scene/backdrop";
import { StagePointerInput } from "./stage-pointer-input";

export interface SceneInput {
  plan: Plan;
  theme: Theme;
  season: Season;
  day: Day;
  quota: boolean;
  simple: boolean;
  online: boolean;
  reduce: boolean;
  perspective: boolean;
  selected: string | null;
  focus: Focus;
  characterMode?: CharacterMode;
  stowed?: ReadonlySet<string>;
  controls?: Element[];
  flyIn?: { key: string; token: number };
  pocket?: {
    figure?: string;
    closeup?: "desk" | "cabinet";
    suspended?: boolean;
  };
}
type PocketTarget = "album" | "theatre" | "cabinet" | "desk";
interface Events {
  select: (key: string | null) => void;
  focus: (focus: Focus) => void;
  fail: () => void;
  pocket?: (target: PocketTarget) => void;
  loading?: (progress: LoadingProgress) => void;
  overflow?: (hiddenCount: number) => void;
}
interface World {
  tower: ReturnType<typeof buildTower>;
  weather: ReturnType<typeof environment>;
  crew: Crew;
  screens: Screens;
  effects: Effects;
  display: DeskDisplay;
  floorFigurines: FloorDeskFigurines;
  shell: T.Group;
  crewRoot: T.Group;
  outside: T.Group;
  root: T.Group;
  structureSignature: string;
  simple: boolean;
  theme: Theme;
  season: Season;
  night: boolean;
}
interface CachedRect {
  left: number;
  top: number;
  width: number;
  height: number;
}
type Hit =
  | { kind: "pocket"; target: PocketTarget }
  | { kind: "person"; id: string }
  | { kind: "room"; id: string; floor: number }
  | { kind: "energy" };

export class AgentTowerStageController {
  private scene = new T.Scene();
  private camera = new Camera();
  private models = new Models({ persistent: true });
  private figureCache?: FigureCache;
  private sky = new T.Color();
  private sun = new T.DirectionalLight(0xffebcb, 2.5);
  private lighting = new Lighting(this.scene, this.sun);
  private backdrop = new Backdrop();
  private cues = new DeskCues();
  private detail?: Detail;
  private fill = new T.HemisphereLight(0xfff4dd, 0xaba4b8, 1.7);
  private renderer?: T.WebGLRenderer;
  private reflections?: T.WebGLRenderTarget;
  private state?: SceneInput;
  private world?: World;
  private observer?: IntersectionObserver;
  private resize?: ResizeObserver;
  private abort = new AbortController();
  private intersecting = true;
  private parked = false;
  private closed = false;
  private width = 0;
  private height = 0;
  private hostRect: CachedRect | null = null;
  private clock = 0;
  private last = 0;
  private dirty = false;
  private themeDirty = false;
  private seasonDirty = false;
  private nightDirty = false;
  private pendingData = false;
  private warmupHandle: number | null = null;
  private warmupUsesIdle = false;
  private shadersWarmed = false;
  private hover: string | null = null;
  private lastSlotSig = "";
  private links = new T.Group();
  private handoffArcs = new HandoffArcs();
  private connected?: string;
  private arcs = new Map<string, Resonance>();
  private lastFlyInToken = 0;
  private pendingFlyInKey: string | null = null;
  private lost = false;
  private recovery?: number;
  private shadowDirty = true;
  private moving = false;
  private lastShadow = -Infinity;
  private pointer = new T.Vector2();
  private ray = new T.Raycaster();

  // Preallocated scratch math & layout objects to eliminate per-frame allocations.
  private scratchSky = new T.Color();
  private scratchSun = new T.Color();
  private scratchCenter = new T.Vector3();
  private scratchDetailCenter = new T.Vector3();
  private scratchDetail: Detail = {
    kind: "desk",
    center: this.scratchDetailCenter,
  };
  private scratchHeadBox = new T.Box3();
  private scratchSphere = new T.Sphere(new T.Vector3(), 0.56);
  private scratchHitPoint = new T.Vector3();
  private scratchFrustum = new T.Frustum();
  private scratchProjScreen = new T.Matrix4();
  private crewFloorVisible = (f: number) =>
    !!this.world?.tower.floors[f]?.visible;
  private crewIsBowing = (key: string) => this.cues.hasBow(key);
  private scratchCrewOptions = {
    hover: null as string | null,
    detail: false,
    onlyKey: null as string | null,
    frustum: this.scratchFrustum,
    floorVisible: this.crewFloorVisible,
    isBowing: this.crewIsBowing,
    cameraPosition: undefined as T.Vector3 | undefined,
    allowWander: true,
  };

  private power = new PowerLoop((time) => {
    try {
      this.tick(time);
    } catch {
      this.fail();
    }
  });
  private pendingCleanup: Array<() => void> = [];
  private pinOverlay: PinOverlay;
  private pointerInput: StagePointerInput<Hit>;
  private controlBounds: Bounds[] = [];
  private peek?: HTMLCanvasElement | null;
  rebuilds = 0;

  constructor(
    private host: HTMLDivElement,
    private events: Events,
  ) {
    this.pinOverlay = new PinOverlay(events.overflow);
    this.pointerInput = new StagePointerInput<Hit>(this.camera, this.power, {
      isSuspended: () =>
        this.closed || this.parked || Boolean(this.state?.pocket?.suspended),
      isDetail: () => Boolean(this.detail),
      getHostRect: () => this.getHostRect(),
      getHeight: () => this.height,
      hitAt: (x, y) => this.hitAt(x, y),
      onHover: (hit) => this.highlight(hit?.kind === "person" ? hit.id : null),
      onClick: (hit) => {
        if (hit?.kind === "pocket") this.events.pocket?.(hit.target);
        else if (this.detail) return;
        else if (hit?.kind === "room")
          this.events.focus({ floor: hit.floor, room: hit.id });
        else if (hit?.kind === "energy")
          this.events.focus({ floor: 0, room: null });
        else this.events.select(hit?.id ?? null);
      },
      onReset: () => this.reset(),
    });
    try {
      const surface = host.ownerDocument.createElement("canvas");
      const attributes = {
        antialias: true,
        powerPreference: "high-performance",
      } as const;
      // Three requests an alpha channel even for an opaque scene. Reusing
      // this canvas lets it retrieve the same context and keep clear alpha 1.
      if (!surface.getContext("webgl2", { ...attributes, alpha: true }))
        throw new Error("WebGL 2 is unavailable");
      const renderer = (this.renderer = new T.WebGLRenderer({
        ...attributes,
        canvas: surface,
        alpha: false,
      }));
      this.figureCache = acquireSharedFigureCache();
      renderer.toneMapping = T.ACESFilmicToneMapping;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = T.PCFShadowMap;
      renderer.shadowMap.autoUpdate = false;
      this.reflect(renderer);
      this.scene.environmentIntensity = 0.54;
      this.scene.background = this.sky;
      this.scene.fog = new T.Fog(this.sky, 88, 139);
      this.sun.position.set(-13, 27, 16);
      this.sun.castShadow = true;
      this.sun.shadow.mapSize.set(2048, 2048);
      this.sun.shadow.bias = -0.00026;
      this.sun.shadow.normalBias = 0.025;
      this.scene.add(
        this.fill,
        this.sun,
        this.sun.target,
        this.links,
        this.handoffArcs.group,
        ...this.cues.rings,
        this.cues.arrivalRing,
      );
      const canvas = renderer.domElement;
      canvas.className = "block h-full w-full touch-none";
      this.bindDom();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private cancelWarmup() {
    if (this.warmupHandle === null) return;
    const handle = this.warmupHandle;
    const usesIdle = this.warmupUsesIdle;
    this.warmupHandle = null;
    this.warmupUsesIdle = false;
    if (usesIdle && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(handle);
    } else {
      window.clearTimeout(handle);
    }
  }

  private scheduleWarmup() {
    if (
      this.shadersWarmed ||
      this.warmupHandle !== null ||
      this.closed ||
      this.parked ||
      !this.renderer ||
      !this.world
    ) {
      return;
    }
    const run = () => {
      this.warmupHandle = null;
      this.warmupUsesIdle = false;
      if (this.closed || this.parked || this.lost || !this.renderer) return;
      this.shadersWarmed = true;
      const display = this.world?.display;
      const detachStand = display && !display.root.parent ? display : undefined;
      if (detachStand) {
        detachStand.root.position.set(0, -200, 0);
        detachStand.root.visible = true;
        detachStand.stand.visible = true;
        this.scene.add(detachStand.root);
      }
      try {
        this.backdrop.warmup(this.renderer, this.scene, this.camera.current);
      } finally {
        if (detachStand) {
          detachStand.root.removeFromParent();
          detachStand.root.visible = false;
          detachStand.stand.visible = false;
          detachStand.root.position.set(0, 0, 0);
        }
      }
    };
    if (typeof window.requestIdleCallback === "function") {
      this.warmupUsesIdle = true;
      this.warmupHandle = window.requestIdleCallback(run, { timeout: 600 });
    } else {
      this.warmupUsesIdle = false;
      this.warmupHandle = window.setTimeout(run, 120);
    }
  }

  private bindDom() {
    const renderer = this.renderer;
    if (!renderer) return;
    const host = this.host;
    const canvas = renderer.domElement;
    host.append(canvas);
    this.abort = new AbortController();
    const options = { signal: this.abort.signal };
    canvas.addEventListener(
      "webglcontextlost",
      (event) => {
        event.preventDefault();
        if (this.lost) return;
        this.lost = true;
        this.shadersWarmed = false;
        this.cancelWarmup();
        this.cancelDrag();
        this.power.show(false);
        this.recovery = window.setTimeout(this.fail, 10000);
      },
      options,
    );
    canvas.addEventListener(
      "webglcontextrestored",
      () => {
        if (!this.lost) return;
        window.clearTimeout(this.recovery);
        try {
          this.reflect(renderer);
          this.backdrop.dispose();
          this.shadersWarmed = false;
          this.shadowDirty = true;
          this.lost = false;
          this.measure();
        } catch {
          this.fail();
        }
      },
      options,
    );
    this.pointerInput.bind(canvas, this.abort.signal);
    window.addEventListener(
      "keydown",
      (e) => {
        if (!this.parked && !this.state?.pocket?.suspended && resetKey(e))
          this.reset();
      },
      options,
    );
    window.addEventListener(
      "scroll",
      () => {
        this.hostRect = null;
      },
      { ...options, capture: true, passive: true },
    );
    window.addEventListener(
      "blur",
      () => {
        this.cancelDrag();
        this.power.blur(true);
      },
      options,
    );
    window.addEventListener("focus", () => this.power.blur(false), options);
    document.addEventListener("visibilitychange", this.measure, options);
    this.resize = new ResizeObserver((entries = []) => {
      if (!entries.length || entries.some((entry) => entry.target === host))
        this.measure();
      if (!this.pinOverlay.size) return;
      // Cache HTML measurements on resize, never force layout in the render loop.
      this.measureControls();
      this.pinOverlay.recordResize(entries);
      this.power.wake();
    });
    this.resize.observe(host);
    if (typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver((entries) => {
        this.intersecting = !!entries.at(-1)?.isIntersecting;
        this.measure();
      });
      this.observer.observe(host);
    }
    this.measure();
  }

  private isGlContextLost(): boolean {
    return Boolean(this.renderer?.getContext?.().isContextLost?.());
  }

  /**
   * Whether this stage holds a healthy WebGL2 context eligible to park across
   * in-studio view switches. Closed or context-lost controllers must be disposed.
   */
  canPark(): boolean {
    return !this.closed && !this.lost && !this.isGlContextLost();
  }

  /**
   * Suspend the live 3D stage at 0 FPS when switching to 2D views inside
   * `/studio` while keeping the WebGL2 context, PMREM, shaders, and Crew warm.
   */
  park() {
    if (this.closed || this.parked) return;
    this.parked = true;
    this.cancelWarmup();
    window.clearTimeout(this.recovery);
    this.recovery = undefined;
    this.cancelDrag();
    this.power.show(false);
    this.abort.abort();
    this.observer?.disconnect();
    this.observer = undefined;
    this.resize?.disconnect();
    this.resize = undefined;
    this.backdrop.release();
    this.cues.clear();
    this.pinOverlay.clear();
    this.controlBounds = [];
    this.peek = null;
    this.hover = null;
    this.hostRect = null;
    this.renderer?.domElement.remove();
  }

  /**
   * Reattach a parked 3D stage onto a newly mounted Tower host with zero
   * WebGL context recreation or shader recompilation. Returns `false` if the
   * stage was disposed or lost its WebGL context so callers create a fresh one.
   */
  attach(newHost: HTMLDivElement, newEvents: Events): boolean {
    if (this.closed || this.lost || this.isGlContextLost()) {
      if (this.isGlContextLost()) this.lost = true;
      return false;
    }
    this.parked = false;
    this.host = newHost;
    this.events = newEvents;
    this.intersecting = true;
    this.pinOverlay = new PinOverlay(newEvents.overflow);
    this.state = undefined;
    this.bindDom();
    this.power.interact();
    this.scheduleWarmup();
    newEvents.loading?.(this.world?.crew.progress() ?? { loaded: 0, total: 0 });
    return true;
  }

  private cancelDrag() {
    this.pointerInput.cancel(this.renderer?.domElement);
  }

  private getHostRect(): CachedRect {
    if (this.hostRect) return this.hostRect;
    const rect = this.host.getBoundingClientRect();
    const width = rect.width || this.width;
    const height = rect.height || this.height;
    this.hostRect = { left: rect.left, top: rect.top, width, height };
    return this.hostRect;
  }

  private reflect(renderer: T.WebGLRenderer) {
    this.reflections?.dispose();
    const room = new RoomEnvironment();
    try {
      const generator = new T.PMREMGenerator(renderer);
      try {
        this.reflections = generator.fromScene(room, 0.04);
      } finally {
        generator.dispose();
      }
    } finally {
      room.dispose();
    }
    this.scene.environment = this.reflections.texture;
  }
  private fail = () => {
    if (!this.closed) {
      this.dispose();
      this.events.fail();
    }
  };
  private measure = () => {
    const w = this.host.clientWidth,
      h = this.host.clientHeight;
    this.hostRect = null;
    const visible =
      !this.closed &&
      !this.parked &&
      !this.lost &&
      !this.state?.pocket?.suspended &&
      !document.hidden &&
      this.intersecting &&
      w > 0 &&
      h > 0;
    this.power.show(visible);
    if (!visible) {
      this.cues.clear();
      this.cancelDrag();
      return;
    }
    this.width = w;
    this.height = h;
    const rect = this.host.getBoundingClientRect();
    this.hostRect = {
      left: rect.left,
      top: rect.top,
      width: rect.width || w,
      height: rect.height || h,
    };
    this.renderer!.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.65));
    this.renderer!.setSize(w, h, false);
    // setSize() clears the WebGL drawing buffer; always repaint even from still.
    this.power.wake();
  };
  private measureControls() {
    if (!this.state?.controls?.length) {
      this.controlBounds = [];
      return;
    }
    const origin = this.getHostRect();
    this.controlBounds = this.state.controls.map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        left: rect.left - origin.left,
        top: rect.top - origin.top,
        width: rect.width,
        height: rect.height,
      };
    });
  }
  updateScene(input: SceneInput) {
    const old = this.state;
    this.state = input;
    const controlsChanged =
      (old?.controls?.length ?? 0) !== (input.controls?.length ?? 0) ||
      Boolean(
        input.controls?.some(
          (control, index) => control !== old?.controls?.[index],
        ),
      );
    if (controlsChanged) {
      for (const el of old?.controls ?? []) this.resize?.unobserve(el);
      for (const el of input.controls ?? []) this.resize?.observe(el);
      if (!input.pocket?.suspended) this.measureControls();
    }
    if (!!input.pocket?.suspended !== !!old?.pocket?.suspended) this.measure();
    this.cues.observe(
      this.power.state() === "hidden" ? undefined : old,
      input,
      performance.now(),
    );
    if (old?.pocket?.closeup !== input.pocket?.closeup) this.hover = null;
    const prevStructSig =
      old?.plan.structureSignature ?? this.world?.structureSignature;
    const prevSimple = old?.simple ?? this.world?.simple;
    const prevTheme = old?.theme ?? this.world?.theme;
    const prevSeason = old?.season ?? this.world?.season;
    const prevNight = old ? litWindows(old.day) : this.world?.night;
    const nextNight = litWindows(input.day);
    const changed = prevStructSig !== input.plan.structureSignature;
    this.dirty ||= !this.world || changed || prevSimple !== input.simple;
    if (!this.dirty && prevTheme !== input.theme) this.themeDirty = true;
    if (!this.dirty && !this.themeDirty) {
      if (prevSeason !== input.season) this.seasonDirty = true;
      if (prevNight !== nextNight) this.nightDirty = true;
    }
    this.camera.perspective = input.perspective;
    const flyInRequested =
      Boolean(input.flyIn?.key) && input.flyIn!.token !== this.lastFlyInToken;
    if (flyInRequested) {
      this.lastFlyInToken = input.flyIn!.token;
      if (!input.reduce) {
        if (input.focus.floor !== null) {
          const aspect =
            this.width > 0 && this.height > 0
              ? this.width / this.height
              : 16 / 9;
          this.camera.seedOverview(input.plan, aspect);
        }
        this.pendingFlyInKey = input.flyIn!.key;
      } else {
        this.pendingFlyInKey = null;
      }
    }
    const focusChanged =
      changed ||
      flyInRequested ||
      old?.focus.room !== input.focus.room ||
      old?.focus.floor !== input.focus.floor;
    if (focusChanged) {
      this.camera.reset(input.focus);
      this.shadowDirty = true;
    }
    const nextSlotSig = planVisualSignature(input.plan);
    const slotStateChanged =
      old !== undefined && nextSlotSig !== this.lastSlotSig;
    this.lastSlotSig = nextSlotSig;
    const modeChanged =
      (old?.characterMode ?? "bots") !== (input.characterMode ?? "bots");
    const stowedChanged = old?.stowed !== input.stowed;
    const visualRebuild =
      this.dirty || this.themeDirty || this.seasonDirty || this.nightDirty;
    const urgentVisualChange =
      visualRebuild ||
      slotStateChanged ||
      focusChanged ||
      modeChanged ||
      stowedChanged ||
      old?.selected !== input.selected ||
      old?.online !== input.online ||
      old?.perspective !== input.perspective ||
      old?.pocket?.closeup !== input.pocket?.closeup ||
      old?.pocket?.figure !== input.pocket?.figure ||
      old?.day !== input.day ||
      old?.quota !== input.quota ||
      old?.reduce !== input.reduce;
    this.power.invalidate(input.reduce);
    if (urgentVisualChange) {
      if (flyInRequested && !input.reduce) {
        this.power.interact(1400);
      } else if (slotStateChanged && !input.reduce) {
        // Keep the loop live briefly so pose slerps and chair turns converge.
        this.power.interact(1200);
      } else {
        this.power.wake();
      }
    }
    if (modeChanged || stowedChanged || visualRebuild) this.shadowDirty = true;
    this.pendingData ||= old?.plan !== input.plan || modeChanged;
  }
  private refresh(input: SceneInput) {
    const { plan } = input;
    const w = this.world;
    if (!w) return;
    // Detach desk stands before floor desk layers can be rebuilt.
    if (w.display.root.parent) w.display.root.removeFromParent();
    const desksChanged = w.tower.syncDesks(plan);
    if (desksChanged) w.floorFigurines.detachAll();
    const crewChanged = w.crew.update(plan, {
      characterMode: input.characterMode ?? "bots",
      selected: input.selected,
      focusFloor: input.focus.floor,
    });
    if (this.hover && !w.crew.people.has(this.hover)) {
      this.hover = null;
    }
    if (desksChanged || crewChanged) this.shadowDirty = true;
    for (const suite of plan.suites) {
      const plaque = w.tower.signs.get(suite.id);
      if (!plaque) continue;
      const signature = suite.title + ":" + suite.state;
      if (plaque.userData.signature === signature) continue;
      plaque.material.map?.dispose();
      plaque.material.map = label(suite.title, statusColor(suite.state));
      plaque.userData.signature = signature;
    }
  }
  private drainPendingCleanup() {
    if (this.pendingCleanup.length === 0) return;
    const tasks = this.pendingCleanup;
    this.pendingCleanup = [];
    for (const cleanup of tasks) cleanup();
  }
  private rebuildTheme(input: SceneInput) {
    const w = this.world;
    if (!w) {
      this.rebuild(input);
      return;
    }
    const { theme, plan, season, day, simple } = input;
    const night = litWindows(day);
    // Detach displays/figurines before replacing the themed shell.
    if (w.display.root.parent) w.display.root.removeFromParent();
    w.floorFigurines.detachAll();
    // Defer disposal of the previous shell/outside until immediately after the
    // next render so Three.js's programCache keeps shader refcounts > 0 across
    // the swap and avoids synchronous D3D11/WebGL shader recompilation.
    const oldShell = w.shell;
    const oldOutside = w.outside;
    const oldCabinet = w.tower.cabinet;
    oldShell.removeFromParent();
    oldOutside.removeFromParent();
    this.pendingCleanup.push(() => {
      oldCabinet.dispose();
      disposeTree(oldShell);
      disposeTree(oldOutside);
    });

    const outside = new T.Group();
    const shell = new T.Group();
    w.root.add(outside, shell);
    const weather = environment(outside, plan, theme, season, night);
    const invalidate = () => {
      this.shadowDirty = true;
      this.power.wake();
    };
    const tower = buildTower(shell, plan, theme, simple, w.screens, invalidate);
    const activeFloor =
      input.pocket?.closeup === "cabinet"
        ? 1
        : input.pocket?.closeup === "desk"
          ? (w.crew.people.get(input.selected ?? "")?.slot.floor ??
            input.focus.floor)
          : input.focus.floor;
    if (activeFloor !== null) {
      tower.floors.forEach((g, i) => {
        if (i > activeFloor) {
          g.scale.y = 0;
          g.visible = false;
        }
      });
    }
    w.outside = outside;
    w.shell = shell;
    w.weather = weather;
    w.tower = tower;
    w.theme = theme;
    w.season = season;
    w.night = night;
    w.crew.rebindTower(tower);
    this.themeDirty = false;
    this.seasonDirty = false;
    this.nightDirty = false;
    this.shadowDirty = true;
    this.sky.set(themes[theme].sky);
  }
  private rebuild(input: SceneInput) {
    this.clearWorld();
    this.rebuilds++;
    const { theme, plan, season, day, simple } = input;
    const night = litWindows(day);
    const root = new T.Group(),
      screens = new Screens();
    this.scene.add(root);
    const outside = new T.Group();
    const shell = new T.Group();
    const crewRoot = new T.Group();
    root.add(outside, shell, crewRoot);
    const weather = environment(outside, plan, theme, season, night);
    const invalidate = () => {
      this.shadowDirty = true;
      this.power.wake();
    };
    const tower = buildTower(shell, plan, theme, simple, screens, invalidate);
    const figureCache = (this.figureCache ??= acquireSharedFigureCache());
    const crew = new Crew(
      crewRoot,
      this.models,
      tower,
      screens,
      plan,
      invalidate,
      (progress) => this.events.loading?.(progress),
      figureCache,
      input.characterMode ?? "bots",
    );
    this.world = {
      root,
      shell,
      crewRoot,
      weather,
      tower,
      crew,
      display: new DeskDisplay(invalidate, figureCache),
      floorFigurines: new FloorDeskFigurines(figureCache, invalidate),
      outside,
      screens,
      effects: new Effects(root, () => this.power.wake()),
      structureSignature: plan.structureSignature,
      simple,
      theme,
      season,
      night,
    };
    this.dirty = false;
    this.themeDirty = false;
    this.seasonDirty = false;
    this.nightDirty = false;
    this.shadowDirty = true;
    this.sky.set(themes[theme].sky);
    this.scheduleWarmup();
  }
  private hitAt(clientX: number, clientY: number): Hit | undefined {
    const w = this.world;
    if (!w || !this.state || this.dirty || this.state.pocket?.suspended) return;
    const box = this.getHostRect();
    this.pointer.set(
      box.width > 0 ? ((clientX - box.left) * 2) / box.width - 1 : 0,
      box.height > 0 ? 1 - ((clientY - box.top) * 2) / box.height : 0,
    );
    this.ray.setFromCamera(this.pointer, this.camera.current);
    const cabinet = w.tower.cabinet;
    const hitObject = (root: T.Object3D) =>
      this.ray.intersectObject(root).find(({ object }) => {
        for (let node: T.Object3D | null = object; node; node = node.parent)
          if (!node.visible) return false;
        return true;
      });
    if (this.detail) {
      if (this.detail.kind === "cabinet" && this.events.pocket) {
        // The record player can occlude the bottom of the sleeve.
        let node = hitObject(cabinet.root)?.object;
        while (node && node !== cabinet.root) {
          if (node === cabinet.sleeve)
            return { kind: "pocket", target: "album" };
          if (node === cabinet.box)
            return { kind: "pocket", target: "theatre" };
          node = node.parent ?? undefined;
        }
      }
      return;
    }
    const sphere = this.scratchSphere,
      intersection = this.scratchHitPoint;
    let hit: Hit | undefined;
    let nearest = Infinity;
    for (const [key, p] of w.crew.people) {
      if (!p.group.visible) continue;
      // Tight two-sphere vertical capsule avoids adjacent-desk collisions.
      const base = p.group.position;
      let personDist = Infinity;
      sphere.center.set(base.x, base.y + 0.98, base.z);
      sphere.radius = 0.56;
      if (this.ray.ray.intersectSphere(sphere, intersection)) {
        personDist = Math.min(
          personDist,
          intersection.distanceTo(this.ray.ray.origin),
        );
      }
      sphere.center.set(base.x, base.y + 1.48, base.z);
      sphere.radius = 0.5;
      if (this.ray.ray.intersectSphere(sphere, intersection)) {
        personDist = Math.min(
          personDist,
          intersection.distanceTo(this.ray.ray.origin),
        );
      }
      if (personDist < nearest) {
        hit = { kind: "person", id: key };
        nearest = personDist;
      }
    }
    for (const s of this.state.plan.suites) {
      if (!w.tower.floors[s.floor]?.visible) continue;
      const sign = w.tower.signs.get(s.id);
      if (!sign) continue;
      const first = this.ray.intersectObject(sign)[0];
      if (first && first.distance < nearest) {
        hit = { kind: "room", id: s.id, floor: s.floor };
        nearest = first.distance;
      }
    }
    const lamp =
      w.tower.energy && this.ray.intersectObjects(w.tower.energy.lamps)[0];
    if (lamp && lamp.distance < nearest) {
      nearest = lamp.distance;
      hit = { kind: "energy" };
    }
    if (!this.events.pocket) return hit;
    const desk = this.state.selected
      ? w.tower.desks.get(this.state.selected)
      : undefined;
    if (desk && desk.cup.parent?.visible) {
      if (desk.cup.visible) {
        const selectedSlot = w.crew.people.get(this.state.selected!)?.slot;
        if (selectedSlot) {
          sphere.center.set(
            desk.cup.position.x - 0.53,
            elevation(selectedSlot.floor) + 1.18,
            desk.cup.position.z + 0.82,
          );
          sphere.radius = 0.26;
          if (
            this.ray.ray.intersectSphere(sphere, intersection) &&
            intersection.distanceTo(this.ray.ray.origin) < nearest
          ) {
            return { kind: "pocket", target: "desk" };
          }
        }
      } else {
        const deskStand =
          w.floorFigurines.getStand(this.state.selected!) ?? w.display.stand;
        const toy = hitObject(deskStand);
        if (toy && toy.distance < nearest)
          return { kind: "pocket", target: "desk" };
      }
    }
    if (w.tower.floors[1]?.visible) {
      const first = hitObject(cabinet.wide);
      if (first && first.distance < nearest) {
        // Reject a hit through the solid slab above the cafe.
        const ray = this.ray.ray;
        const entry = (elevation(2) - 0.35 - ray.origin.y) / ray.direction.y;
        const point = ray.at(entry, intersection);
        const plan = this.state.plan;
        if (
          w.tower.floors[2]?.visible &&
          entry >= 0 &&
          entry < first.distance &&
          Math.abs(point.x) < plan.width / 2 + 0.25 &&
          Math.abs(point.z) < plan.depth / 2 + 0.27
        )
          return hit;
        return { kind: "pocket", target: "cabinet" };
      }
    }
    return hit;
  }
  private tether(key: string | null) {
    const people = this.world!.crew.people;
    const selected = key ? people.get(key) : undefined;
    const siblingSig = selected
      ? selected.slot.key + "\0" + selected.slot.siblings.join("\0")
      : undefined;
    if (this.connected !== siblingSig) {
      this.connected = siblingSig;
      this.clearLinks();
      if (selected)
        for (const sibling of selected.slot.siblings) {
          if (sibling === key) continue;
          const arc = new Resonance();
          this.arcs.set(sibling, arc);
          this.links.add(arc);
        }
    }
    this.links.visible = !!selected?.group.visible;
    if (!selected?.group.visible) return;
    for (const [id, arc] of this.arcs) {
      const end = people.get(id);
      arc.visible = !!end?.group.visible;
      if (end?.group.visible)
        arc.update(
          selected.group.position,
          end.group.position,
          this.state?.focus.room ? this.camera.current : undefined,
        );
    }
  }
  private clearLinks() {
    for (const arc of this.arcs.values()) disposeTree(arc);
    this.arcs.clear();
  }
  private tick(now: number) {
    if (
      this.closed ||
      this.parked ||
      document.hidden ||
      this.power.state(now) === "hidden" ||
      !this.state
    )
      return;
    const input = this.state;
    if (this.dirty) {
      this.rebuild(input);
    } else if (this.themeDirty) {
      this.rebuildTheme(input);
      if (this.pendingData) this.refresh(input);
    } else {
      if (this.seasonDirty && this.world) {
        this.world.weather.setSeason(input.season);
        this.world.season = input.season;
        this.seasonDirty = false;
      }
      if (this.nightDirty && this.world) {
        const night = litWindows(input.day);
        this.world.weather.setNight(night);
        this.world.night = night;
        this.nightDirty = false;
      }
      if (this.pendingData) this.refresh(input);
    }
    this.pendingData = false;
    const world = this.world!;
    const { plan, day, quota, focus, reduce, selected, online } = input;
    const { tower, crew, effects, screens, display, floorFigurines } = world;
    const characterMode = input.characterMode ?? "bots";
    const seat = selected ? crew.people.get(selected)?.slot : undefined;
    const cabinet = input.pocket?.closeup === "cabinet";
    const desk = input.pocket?.closeup === "desk" && seat;
    const floor = cabinet ? 1 : desk ? desk.floor : focus.floor;
    if (cabinet) {
      this.scratchDetailCenter
        .copy(tower.cabinet.root.position)
        .add(this.scratchCenter.set(0, 0.41, 0));
      this.scratchDetail.kind = "cabinet";
      this.scratchDetail.headTop = undefined;
      this.detail = this.scratchDetail;
    } else if (desk) {
      const floorY = elevation(desk.floor);
      this.scratchDetailCenter.set(desk.x + 0.03, floorY + 1.62, desk.z + 0.46);
      this.scratchDetail.kind = "desk";
      const deskPerson = selected ? crew.people.get(selected) : undefined;
      const actorMesh =
        deskPerson?.body?.pivot ??
        deskPerson?.figurePivot ??
        deskPerson?.fallback;
      let headTop = floorY + 2.52;
      if (actorMesh) {
        actorMesh.updateMatrixWorld(true);
        this.scratchHeadBox.setFromObject(actorMesh);
        if (
          !this.scratchHeadBox.isEmpty() &&
          Number.isFinite(this.scratchHeadBox.max.y)
        ) {
          headTop = Math.max(headTop, this.scratchHeadBox.max.y);
        }
      }
      this.scratchDetail.headTop = headTop;
      this.detail = this.scratchDetail;
    } else {
      this.detail = undefined;
    }
    const detail = this.detail;
    if (
      this.lighting.aim(Math.max(18, plan.width, elevation(plan.roof)), detail)
    )
      this.shadowDirty = true;
    const figurinesChanged = floorFigurines.sync({
      plan,
      tower,
      characterMode,
      focusFloor: focus.floor,
      focusRoom: focus.room,
      selected,
      detailActive: !!detail,
      stowed: input.stowed,
    });
    if (figurinesChanged) this.shadowDirty = true;
    const cup =
      seat && !cabinet && desk && characterMode === "bots"
        ? tower.desks.get(seat.key)?.cup
        : undefined;
    const before = display.stand.visible;
    display.show(
      cup,
      seat?.state === "conference" ? undefined : input.pocket?.figure,
    );
    if (before !== display.stand.visible) this.shadowDirty = true;
    tower.syncCups();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    this.clock += reduce ? 0 : dt;
    const t = this.clock;
    const night = day === "night" || quota,
      dusk = day === "dusk";
    const k = reduce ? 1 : 1 - Math.exp(-dt * 4);
    this.scratchSky.set(
      night ? "#182441" : dusk ? "#ce8383" : themes[input.theme].sky,
    );
    const skyDelta =
      Math.abs(this.sky.r - this.scratchSky.r) +
      Math.abs(this.sky.g - this.scratchSky.g) +
      Math.abs(this.sky.b - this.scratchSky.b);
    this.sky.lerp(this.scratchSky, k);
    this.scene.fog!.color.copy(this.sky);
    this.sun.intensity +=
      ((cabinet
        ? 0.93
        : desk
          ? 1.55
          : night
            ? 0.78
            : dusk
              ? 1.85
              : day === "morning"
                ? 2.6
                : 3.1) -
        this.sun.intensity) *
      k;
    this.scratchSun.set(
      cabinet
        ? "#ffd3a6"
        : desk
          ? "#ffe3be"
          : night
            ? "#ffba86"
            : dusk
              ? "#ffaf64"
              : "#ffe4bf",
    );
    this.sun.color.lerp(this.scratchSun, k);
    this.fill.intensity +=
      ((cabinet ? 0.54 : desk ? 0.88 : night ? 0.67 : 1.8) -
        this.fill.intensity) *
      k;
    this.scene.environmentIntensity +=
      ((cabinet ? 0.405 : desk ? 0.49 : night ? 0.35 : 0.65) -
        this.scene.environmentIntensity) *
      k;
    this.camera.update(plan, this.width / this.height, dt, reduce, detail);
    const c = this.camera.current;
    this.scratchCenter.set(0, elevation(plan.roof) / 2, 0);
    const distance = c.position.distanceTo(this.scratchCenter);
    if (this.scene.fog instanceof T.Fog) {
      this.scene.fog.near = detail
        ? this.camera.distance + 0.95
        : distance + plan.depth * 0.69;
      this.scene.fog.far = detail
        ? this.camera.distance + (desk ? 6 : 10)
        : distance + plan.width + 23;
      if (detail) this.scene.fog.color.set(themes[input.theme].trim);
    }
    let peeling = false;
    world.outside.visible = !this.camera.focused;
    for (const panel of tower.glazing) panel.visible = !detail;
    tower.floors.forEach((g, i) => {
      const hide = floor !== null && i > floor;
      const target = hide ? 0 : 1;
      if (g.scale.y !== target) {
        g.scale.y +=
          (target - g.scale.y) * (reduce ? 1 : 1 - Math.exp(-dt * 13));
        if (Math.abs(target - g.scale.y) < 0.035) {
          g.scale.y = target;
          this.shadowDirty = true;
        } else peeling = true;
      }
      g.visible = g.scale.y > 0 && (!this.camera.focused || i === floor);
    });
    tower.lift.visible =
      floor === null || tower.lift.position.y <= elevation(floor);
    if (tower.energy) {
      tower.energy.dial.rotation.z = -t * 0.3;
      const energyColor = online ? "#52ffdd" : "#e6a75b";
      tower.energy.dial.material.color.set(energyColor);
      for (const lamp of tower.energy.lamps)
        lamp.material.color.set(energyColor);
    }
    for (const [id, sign] of tower.signs) {
      sign.visible = !detail;
      // Pull plaques back towards the lintel as the camera tilts into a suite.
      const z =
        focus.floor === null ? plan.depth / 2 + 0.36 : -plan.depth / 2 + 0.5;
      if (Math.abs(z - sign.position.z) > 0.004) {
        sign.position.z +=
          (z - sign.position.z) * (reduce ? 1 : 1 - Math.exp(-dt * 11));
        if (Math.abs(z - sign.position.z) <= 0.004) {
          sign.position.z = z;
        } else {
          peeling = true;
        }
      }
      sign.scale.setScalar(id === focus.room ? 1.08 : 1);
    }
    world.weather.value = t;
    // Skip 1024x432 monitor atlas uploads & back monitor draws in distant overview.
    const screensVisible =
      !!this.peek ||
      !!detail ||
      focus.floor !== null ||
      this.camera.zoomLevel >= 1.35 ||
      this.camera.viewSize <= 18;
    tower.setBackScreensVisible(screensVisible);
    screens.draw(t, screensVisible);
    effects.tick(dt, crew.people.values(), reduce);
    tower.cabinet.update(
      cabinet,
      effects.current === "vinyl" && !reduce ? t * 3 : 0,
    );

    this.scratchProjScreen.multiplyMatrices(
      c.projectionMatrix,
      c.matrixWorldInverse,
    );
    this.scratchFrustum.setFromProjectionMatrix(this.scratchProjScreen);
    this.scratchCrewOptions.hover = detail ? null : this.hover;
    this.scratchCrewOptions.detail = !!detail;
    this.scratchCrewOptions.onlyKey = detail ? (desk ? selected : "") : null;
    this.scratchCrewOptions.cameraPosition = c.position;
    this.scratchCrewOptions.allowWander = !this.power.isPassive(now);
    const walking = crew.tick(
      t,
      dt,
      floor,
      selected,
      effects.current,
      effects.target,
      reduce,
      this.scratchCrewOptions,
    );
    if (this.pendingFlyInKey) {
      const flyKey = this.pendingFlyInKey;
      this.pendingFlyInKey = null;
      this.cues.triggerArrival(flyKey, now, reduce);
    }
    this.cues.tick(now, crew, c, !!detail);
    const moving = walking || peeling;
    // Always capture the final resting pose, even inside the motion throttle.
    if (
      this.shadowDirty ||
      (this.moving && !moving) ||
      (moving && now - this.lastShadow >= 100)
    ) {
      this.renderer!.shadowMap.needsUpdate = true;
      this.lastShadow = now;
      this.shadowDirty = false;
    }
    this.moving = moving;
    const busy =
      moving ||
      !this.camera.settled ||
      !!effects.current ||
      this.cues.active ||
      skyDelta > 0.005;
    let hasActiveAlerts = false;
    for (let i = 0; i < plan.slots.length; i++) {
      if (plan.slots[i]!.state === "needs_you") {
        hasActiveAlerts = true;
        break;
      }
    }
    this.power.setBusy(busy, !hasActiveAlerts);
    const spotlightKey = detail ? null : (this.hover ?? selected);
    this.tether(spotlightKey);
    this.handoffArcs.sync(
      plan.handoffs,
      crew.people,
      spotlightKey,
      !detail,
      t,
      reduce,
    );
    if (this.peek && selected)
      screens.peek(this.peek, crew.people.get(selected)?.channel ?? 0);
    if (!detail && this.pinOverlay.size) {
      this.pinOverlay.position(
        c,
        crew,
        focus,
        selected,
        this.controlBounds,
        this.width,
        this.height,
        this.host.ownerDocument,
        tower.signs,
      );
    } else {
      this.pinOverlay.resetOverflow();
    }
    if (this.camera.focused) {
      this.backdrop.render(
        this.renderer!,
        this.scene,
        c,
        this.camera.distance,
        cabinet,
      );
    } else {
      this.backdrop.release();
      this.renderer!.render(this.scene, c);
    }
    this.drainPendingCleanup();
  }
  bind(key: string, pin: HTMLElement | null) {
    this.pinOverlay.bind(key, pin, this.resize);
  }
  preview(canvas: HTMLCanvasElement | null) {
    this.peek = canvas;
  }
  highlight(key: string | null) {
    if (key === this.hover) return;
    this.hover = key;
    this.power.wake();
  }
  interact() {
    this.power.interact();
  }
  reset = () => {
    this.power.interact();
    this.camera.reset(overview);
    this.events.focus(overview);
  };
  treat(kind: Perk, target: string | null) {
    this.power.interact(5100);
    this.world?.effects.start(kind, target);
  }
  getTelemetry(): {
    drawCalls: number;
    triangles: number;
    rebuilds: number;
    floorDeskFigurines: number;
    characterMode: CharacterMode;
    figureCache: FigureCacheStats | null;
  } {
    const info = this.renderer?.info?.render;
    return {
      drawCalls: info?.calls ?? 0,
      triangles: info?.triangles ?? 0,
      rebuilds: this.rebuilds,
      floorDeskFigurines: this.world?.floorFigurines.activeCount ?? 0,
      characterMode: this.state?.characterMode ?? "bots",
      figureCache: this.figureCache?.stats() ?? null,
    };
  }
  private clearWorld() {
    this.drainPendingCleanup();
    this.backdrop.release();
    this.pinOverlay.resetOverflow();
    const w = this.world;
    if (!w) return;
    w.crew.dispose();
    w.floorFigurines.dispose();
    w.display.dispose();
    w.tower.cabinet.dispose();
    w.effects.dispose();
    w.screens.dispose();
    disposeTree(w.root);
    this.world = undefined;
    this.clearLinks();
    this.handoffArcs.clear();
    this.connected = undefined;
    this.hover = null;
    this.events.loading?.({ loaded: 0, total: 0 });
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.parked = false;
    this.cancelWarmup();
    window.clearTimeout(this.recovery);
    this.cancelDrag();
    this.power.show(false);
    this.abort.abort();
    this.observer?.disconnect();
    this.resize?.disconnect();
    this.clearWorld();
    this.handoffArcs.dispose();
    this.drainPendingCleanup();
    this.backdrop.dispose();
    this.models.dispose();
    if (this.figureCache) {
      this.figureCache = undefined;
      releaseSharedFigureCache();
    }
    disposeTree(this.scene);
    this.reflections?.dispose();
    const canvas = this.renderer?.domElement;
    this.renderer?.dispose();
    this.renderer?.forceContextLoss();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.remove();
    }
    this.pinOverlay.clear();
  }
}
