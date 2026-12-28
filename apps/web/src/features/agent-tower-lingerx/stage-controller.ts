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
import { Models } from "./models";
import {
  createNameplateScratch,
  placeNameplates,
  type Bounds,
  type ProjectedSeat,
} from "./nameplates";
import type { Plan } from "./plan";
import type { CharacterMode } from "./preferences";
import { hasOpenModalDialog } from "@/lib/modal-presence";
import { Resonance } from "./resonance";
import { PowerLoop } from "./power";
import { Screens } from "./screens";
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
  outside: T.Group;
  root: T.Group;
}
interface PinStyleCache {
  hidden: boolean;
  opacity: string;
  pointerEvents: string;
  transform: string;
}
interface CachedRect {
  left: number;
  top: number;
  width: number;
  height: number;
}
function editable(el: EventTarget | null) {
  return (
    el instanceof HTMLElement &&
    (el.isContentEditable ||
      el.closest(
        'input,textarea,select,[contenteditable]:not([contenteditable="false"])',
      ))
  );
}
export function resetKey(e: KeyboardEvent) {
  return (
    e.key === "0" &&
    !e.defaultPrevented &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.isComposing &&
    !editable(e.target) &&
    !editable(document.activeElement) &&
    !hasOpenModalDialog()
  );
}
export function nextApprovalKey(e: KeyboardEvent) {
  return (
    (e.key === "n" || e.key === "N") &&
    !e.defaultPrevented &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.isComposing &&
    !editable(e.target) &&
    !editable(document.activeElement) &&
    !hasOpenModalDialog()
  );
}
function litWindows(day: Day) {
  return day === "night" || day === "dusk";
}
function slotStateSignature(plan: Plan): string {
  let out = "";
  for (let i = 0; i < plan.slots.length; i++) {
    const s = plan.slots[i]!;
    out += `${s.key}:${s.state}:${s.decision ?? ""}:${s.figure ?? ""}|`;
  }
  return out;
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
  private closed = false;
  private width = 0;
  private height = 0;
  private hostRect: CachedRect | null = null;
  private clock = 0;
  private last = 0;
  private dirty = false;
  private pendingData = false;
  private hover: string | null = null;
  private hoverFrame: number | null = null;
  private pendingHoverX = 0;
  private pendingHoverY = 0;
  private lastTrackpadPan = -Infinity;
  private lastSlotSig = "";
  private activeTouches = new Map<number, { x: number; y: number }>();
  private pinchDistance: number | null = null;
  private hadMultitouch = false;
  private drag?: {
    id: number;
    x: number;
    y: number;
    distance: number;
    mode: "orbit" | "pan";
  };
  private links = new T.Group();
  private connected?: string;
  private arcs = new Map<string, Resonance>();
  private lost = false;
  private recovery?: number;
  private shadowDirty = true;
  private moving = false;
  private lastShadow = -Infinity;
  private lastOverflow = 0;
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
  private scratchHead = new T.Vector3();
  private scratchFeet = new T.Vector3();
  private scratchSphere = new T.Sphere(new T.Vector3(), 0.56);
  private scratchHitPoint = new T.Vector3();
  private scratchFrustum = new T.Frustum();
  private scratchProjScreen = new T.Matrix4();
  private scratchSeats: ProjectedSeat[] = [];
  private seatPool: ProjectedSeat[] = [];
  private scratchNameplates = createNameplateScratch();
  private crewFloorVisible = (f: number) =>
    !!this.world?.tower.floors[f]?.visible;
  private scratchCrewOptions = {
    hover: null as string | null,
    detail: false,
    onlyKey: null as string | null,
    frustum: this.scratchFrustum,
    floorVisible: this.crewFloorVisible,
    cameraPosition: undefined as T.Vector3 | undefined,
  };

  private power = new PowerLoop((time) => {
    try {
      this.tick(time);
    } catch {
      this.fail();
    }
  });
  private pins = new Map<string, HTMLElement>();
  private pinSizes = new WeakMap<Element, ResizeObserverSize>();
  private pinStyles = new WeakMap<HTMLElement, PinStyleCache>();
  private controlBounds: Bounds[] = [];
  private peek?: HTMLCanvasElement | null;
  rebuilds = 0;

  constructor(
    private host: HTMLDivElement,
    private events: Events,
  ) {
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
        ...this.cues.rings,
      );
      const canvas = renderer.domElement;
      canvas.className = "block h-full w-full touch-none";
      host.append(canvas);
      const options = { signal: this.abort.signal };
      canvas.addEventListener(
        "webglcontextlost",
        (event) => {
          event.preventDefault();
          if (this.lost) return;
          this.lost = true;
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
            this.shadowDirty = true;
            this.lost = false;
            this.measure();
          } catch {
            this.fail();
          }
        },
        options,
      );
      canvas.addEventListener(
        "contextmenu",
        (e) => {
          e.preventDefault();
        },
        options,
      );
      canvas.addEventListener(
        "pointerdown",
        (e) => {
          if (this.state?.pocket?.suspended) return;
          if (e.pointerType === "touch") {
            this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
            try {
              canvas.setPointerCapture(e.pointerId);
            } catch {
              /* Synthetic test events may not have active pointers. */
            }
            if (this.activeTouches.size >= 2) {
              this.hadMultitouch = true;
              this.drag = undefined;
              this.pinchDistance = this.touchSpan()?.distance ?? null;
              this.camera.interrupt();
              this.power.interact();
              return;
            }
          }
          if (this.drag || (e.button !== 0 && e.button !== 1 && e.button !== 2))
            return;
          const mode: "orbit" | "pan" =
            e.button === 2 || e.button === 1 || e.shiftKey ? "pan" : "orbit";
          if (this.hoverFrame !== null) {
            cancelAnimationFrame(this.hoverFrame);
            this.hoverFrame = null;
          }
          try {
            canvas.setPointerCapture(e.pointerId);
          } catch {
            /* Synthetic test events may not have active pointers. */
          }
          this.drag = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            distance: 0,
            mode,
          };
          canvas.style.cursor = mode === "pan" ? "move" : "grabbing";
          this.camera.interrupt();
          this.power.interact();
        },
        options,
      );
      canvas.addEventListener(
        "pointermove",
        (e) => {
          if (
            e.pointerType === "touch" &&
            this.activeTouches.has(e.pointerId)
          ) {
            this.activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (this.activeTouches.size >= 2) {
              const span = this.touchSpan();
              if (
                span &&
                this.pinchDistance !== null &&
                this.pinchDistance > 0 &&
                span.distance > 0
              ) {
                const scale = span.distance / this.pinchDistance;
                const box = this.getHostRect();
                const ndcX =
                  box.width > 0
                    ? ((span.midX - box.left) * 2) / box.width - 1
                    : 0;
                const ndcY =
                  box.height > 0
                    ? 1 - ((span.midY - box.top) * 2) / box.height
                    : 0;
                this.camera.dollyAt(-Math.log(scale) * 1000, ndcX, ndcY, 0.001);
              }
              this.pinchDistance = span?.distance ?? null;
              this.power.interact();
              return;
            }
          }
          if (!this.drag) {
            this.pendingHoverX = e.clientX;
            this.pendingHoverY = e.clientY;
            if (this.hoverFrame === null) {
              this.hoverFrame = requestAnimationFrame(() => {
                this.hoverFrame = null;
                if (this.closed || this.drag || this.state?.pocket?.suspended)
                  return;
                const hit = this.hitAt(this.pendingHoverX, this.pendingHoverY);
                this.highlight(hit?.kind === "person" ? hit.id : null);
                canvas.style.cursor = hit ? "pointer" : "grab";
              });
            }
            return;
          }
          if (e.pointerId !== this.drag.id) return;
          const dx = e.clientX - this.drag.x,
            dy = e.clientY - this.drag.y;
          const mode = this.drag.mode === "pan" || e.shiftKey ? "pan" : "orbit";
          this.drag = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            distance: this.drag.distance + Math.hypot(dx, dy),
            mode,
          };
          if (mode === "pan") this.camera.pan(dx, dy, this.height);
          else this.camera.orbit(dx, dy);
          this.power.interact();
        },
        options,
      );
      canvas.addEventListener(
        "pointerleave",
        () => {
          if (this.hoverFrame !== null) {
            cancelAnimationFrame(this.hoverFrame);
            this.hoverFrame = null;
          }
          this.highlight(null);
        },
        options,
      );
      canvas.addEventListener(
        "pointercancel",
        (e) => {
          this.activeTouches.delete(e.pointerId);
          if (this.activeTouches.size < 2) this.pinchDistance = null;
          if (this.activeTouches.size === 0) this.hadMultitouch = false;
          if (this.drag?.id === e.pointerId) {
            this.drag = undefined;
            canvas.style.cursor = "grab";
          }
        },
        options,
      );
      canvas.addEventListener(
        "lostpointercapture",
        (e) => {
          this.activeTouches.delete(e.pointerId);
          if (this.activeTouches.size < 2) this.pinchDistance = null;
          if (this.activeTouches.size === 0) this.hadMultitouch = false;
          if (this.drag?.id === e.pointerId) {
            this.drag = undefined;
            canvas.style.cursor = "grab";
          }
        },
        options,
      );
      canvas.addEventListener(
        "pointerup",
        (e) => {
          if (e.pointerType === "touch") {
            this.activeTouches.delete(e.pointerId);
            if (this.activeTouches.size < 2) this.pinchDistance = null;
            if (this.hadMultitouch) {
              this.drag = undefined;
              canvas.style.cursor = "grab";
              if (this.activeTouches.size === 0) this.hadMultitouch = false;
              return;
            }
          }
          if (!this.drag || this.drag.id !== e.pointerId) return;
          const wasOrbit = this.drag.mode === "orbit" && e.button === 0;
          const click =
            wasOrbit &&
            this.drag.distance +
              Math.hypot(e.clientX - this.drag.x, e.clientY - this.drag.y) <
              5;
          this.drag = undefined;
          canvas.style.cursor = "grab";
          if (!click) return;
          const hit = this.hitAt(e.clientX, e.clientY);
          if (hit?.kind === "pocket") this.events.pocket?.(hit.target);
          else if (this.detail) return;
          else if (hit?.kind === "room")
            this.events.focus({ floor: hit.floor, room: hit.id });
          else if (hit?.kind === "energy")
            this.events.focus({ floor: 0, room: null });
          else this.events.select(hit?.id ?? null);
        },
        options,
      );
      canvas.addEventListener(
        "dblclick",
        () => {
          if (!this.detail && !this.state?.pocket?.suspended) this.reset();
        },
        options,
      );
      canvas.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          if (this.state?.pocket?.suspended) return;
          const now = performance.now();
          const box = this.getHostRect();
          const ndcX =
            box.width > 0 ? ((e.clientX - box.left) * 2) / box.width - 1 : 0;
          const ndcY =
            box.height > 0 ? 1 - ((e.clientY - box.top) * 2) / box.height : 0;
          if (e.ctrlKey) {
            this.camera.dollyAt(e.deltaY, ndcX, ndcY, 0.01);
          } else if (e.shiftKey) {
            const dx = e.deltaX !== 0 ? -e.deltaX : -e.deltaY;
            const dy = e.deltaX !== 0 ? -e.deltaY : 0;
            this.camera.pan(dx, dy, this.height);
          } else if (
            e.deltaMode === 0 &&
            (e.deltaX !== 0 || now - this.lastTrackpadPan < 250)
          ) {
            this.lastTrackpadPan = now;
            this.camera.pan(-e.deltaX, -e.deltaY, this.height);
          } else {
            this.camera.dollyAt(e.deltaY, ndcX, ndcY, 0.001);
          }
          this.power.interact();
        },
        { ...options, passive: false },
      );
      window.addEventListener(
        "keydown",
        (e) => {
          if (!this.state?.pocket?.suspended && resetKey(e)) this.reset();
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
        if (!this.pins.size) return;
        // Cache HTML measurements on resize, never force layout in the render loop.
        this.measureControls();
        for (const entry of entries) {
          const size = entry.borderBoxSize[0];
          if (size?.inlineSize) this.pinSizes.set(entry.target, size);
        }
        this.power.invalidate();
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
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private touchSpan() {
    if (this.activeTouches.size < 2) return null;
    let first: { x: number; y: number } | undefined;
    let second: { x: number; y: number } | undefined;
    for (const pt of this.activeTouches.values()) {
      if (!first) first = pt;
      else {
        second = pt;
        break;
      }
    }
    if (!first || !second) return null;
    return {
      distance: Math.hypot(second.x - first.x, second.y - first.y),
      midX: (first.x + second.x) * 0.5,
      midY: (first.y + second.y) * 0.5,
    };
  }

  private cancelDrag() {
    this.drag = undefined;
    this.activeTouches.clear();
    this.pinchDistance = null;
    this.hadMultitouch = false;
    if (this.renderer) this.renderer.domElement.style.cursor = "grab";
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
    this.power.invalidate();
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
    if (
      old?.controls?.length !== input.controls?.length ||
      input.controls?.some(
        (control, index) => control !== old?.controls?.[index],
      )
    ) {
      for (const el of old?.controls ?? []) this.resize?.unobserve(el);
      for (const el of input.controls ?? []) this.resize?.observe(el);
    }
    // A panel can move or disappear without resizing any surviving element.
    if (old?.controls !== input.controls && !input.pocket?.suspended)
      this.measureControls();
    if (!!input.pocket?.suspended !== !!old?.pocket?.suspended) this.measure();
    this.cues.observe(
      this.power.state() === "hidden" ? undefined : old,
      input,
      performance.now(),
    );
    if (old?.pocket?.closeup !== input.pocket?.closeup) this.hover = null;
    const changed =
      old?.plan.structureSignature !== input.plan.structureSignature;
    this.dirty ||=
      changed ||
      old?.simple !== input.simple ||
      old?.theme !== input.theme ||
      old?.season !== input.season ||
      litWindows(old.day) !== litWindows(input.day);
    this.camera.perspective = input.perspective;
    const focusChanged =
      changed ||
      old?.focus.room !== input.focus.room ||
      old.focus.floor !== input.focus.floor;
    if (focusChanged) {
      this.camera.reset(input.focus);
      this.shadowDirty = true;
    }
    const nextSlotSig = slotStateSignature(input.plan);
    const slotStateChanged =
      old !== undefined && nextSlotSig !== this.lastSlotSig;
    this.lastSlotSig = nextSlotSig;
    const modeChanged =
      (old?.characterMode ?? "bots") !== (input.characterMode ?? "bots");
    const stowedChanged = old?.stowed !== input.stowed;
    const urgentVisualChange =
      slotStateChanged ||
      focusChanged ||
      modeChanged ||
      stowedChanged ||
      old?.selected !== input.selected ||
      old?.pocket?.closeup !== input.pocket?.closeup;
    this.power.invalidate(input.reduce);
    if (urgentVisualChange && !input.reduce) {
      this.power.wake();
    }
    if (modeChanged || stowedChanged) this.shadowDirty = true;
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
  private rebuild(input: SceneInput) {
    this.clearWorld();
    this.rebuilds++;
    const { theme, plan, season, day, simple } = input;
    const root = new T.Group(),
      screens = new Screens();
    this.scene.add(root);
    const outside = new T.Group();
    root.add(outside);
    const weather = environment(outside, plan, theme, season, litWindows(day));
    const invalidate = () => {
      this.shadowDirty = true;
      this.power.invalidate();
    };
    const tower = buildTower(root, plan, theme, simple, screens, invalidate);
    const figureCache = (this.figureCache ??= acquireSharedFigureCache());
    const crew = new Crew(
      root,
      this.models,
      tower,
      screens,
      plan,
      invalidate,
      this.events.loading,
      figureCache,
      input.characterMode ?? "bots",
    );
    this.world = {
      root,
      weather,
      tower,
      crew,
      display: new DeskDisplay(invalidate, figureCache),
      floorFigurines: new FloorDeskFigurines(figureCache, invalidate),
      outside,
      screens,
      effects: new Effects(root, () => this.power.invalidate()),
    };
    this.dirty = false;
    this.shadowDirty = true;
    this.sky.set(themes[theme].sky);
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
      const deskStand =
        w.floorFigurines.getStand(this.state.selected!) ?? w.display.stand;
      const toy = hitObject(desk.cup.visible ? desk.cup : deskStand);
      if (toy && toy.distance < nearest)
        return { kind: "pocket", target: "desk" };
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
      document.hidden ||
      this.power.state(now) === "hidden" ||
      !this.state
    )
      return;
    const input = this.state;
    if (this.dirty) this.rebuild(input);
    else if (this.pendingData) this.refresh(input);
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
      this.detail = this.scratchDetail;
    } else if (desk) {
      this.scratchDetailCenter.set(
        desk.x + 0.03,
        elevation(desk.floor) + 1.62,
        desk.z + 0.46,
      );
      this.scratchDetail.kind = "desk";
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
      for (const lamp of tower.energy.lamps)
        lamp.material.color.set(online ? "#52ffdd" : "#e6a75b");
    }
    for (const [id, sign] of tower.signs) {
      sign.visible = !detail;
      // Pull plaques back towards the lintel as the camera tilts into a suite.
      const z =
        focus.floor === null ? plan.depth / 2 + 0.36 : -plan.depth / 2 + 0.5;
      sign.position.z +=
        (z - sign.position.z) * (reduce ? 1 : 1 - Math.exp(-dt * 11));
      sign.scale.setScalar(id === focus.room ? 1.08 : 1);
    }
    world.weather.value = t;
    // Skip 1024x432 monitor atlas uploads in distant overview when screens are tiny.
    const screensVisible =
      !!this.peek ||
      !!detail ||
      focus.floor !== null ||
      this.camera.zoomLevel >= 1.35 ||
      this.camera.viewSize <= 18;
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
    this.power.setBusy(
      moving ||
        !this.camera.settled ||
        !!effects.current ||
        this.cues.active ||
        skyDelta > 0.005,
    );
    this.tether(detail ? null : (this.hover ?? selected));
    if (this.peek && selected)
      screens.peek(this.peek, crew.people.get(selected)?.channel ?? 0);
    if (!detail && this.pins.size) {
      this.positionPins(c, crew, focus, selected);
    } else if (this.lastOverflow !== 0) {
      this.lastOverflow = 0;
      this.events.overflow?.(0);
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
  }
  private applyPinStyle(
    pin: HTMLElement,
    hidden: boolean,
    opacity: string,
    pointerEvents: string,
    transform: string,
  ) {
    const prev = this.pinStyles.get(pin);
    if (hidden) {
      if (prev) {
        if (prev.hidden) return;
        pin.hidden = true;
        prev.hidden = true;
      } else {
        pin.hidden = true;
        this.pinStyles.set(pin, {
          hidden: true,
          opacity: pin.style.opacity,
          pointerEvents: pin.style.pointerEvents,
          transform: pin.style.transform,
        });
      }
      return;
    }
    const wasHidden = !prev || prev.hidden;
    if (
      !wasHidden &&
      prev.opacity === opacity &&
      prev.pointerEvents === pointerEvents &&
      prev.transform === transform
    )
      return;
    if (wasHidden) pin.hidden = false;
    if (wasHidden || prev.opacity !== opacity) pin.style.opacity = opacity;
    if (wasHidden || prev.pointerEvents !== pointerEvents)
      pin.style.pointerEvents = pointerEvents;
    if (wasHidden || prev.transform !== transform)
      pin.style.transform = transform;
    if (prev) {
      prev.hidden = false;
      prev.opacity = opacity;
      prev.pointerEvents = pointerEvents;
      prev.transform = transform;
    } else {
      this.pinStyles.set(pin, {
        hidden: false,
        opacity,
        pointerEvents,
        transform,
      });
    }
  }
  private positionPins(
    camera: T.Camera,
    crew: Crew,
    focus: Focus,
    selected: string | null,
  ) {
    const seats = this.scratchSeats;
    seats.length = 0;
    let poolIndex = 0;
    // Moving a pointer target between pointerdown and click cancels the click.
    const active = this.host.ownerDocument.activeElement;
    const focused = active?.matches(":focus-visible") ? active : null;
    for (const [key, pin] of this.pins) {
      const person = crew.people.get(key);
      if (
        !person?.group.visible ||
        (focus.room && person.slot.room !== focus.room)
      ) {
        this.applyPinStyle(pin, true, "", "", "");
        continue;
      }
      const base = person.group.position;
      this.scratchHead.set(base.x, base.y + 1.55, base.z).project(camera);
      const offscreen =
        Math.abs(this.scratchHead.x) > 1 || Math.abs(this.scratchHead.y) > 1;
      if (offscreen) {
        this.applyPinStyle(pin, true, "", "", "");
        continue;
      }
      this.scratchFeet.copy(base).project(camera);
      const size = this.pinSizes.get(pin);
      const quiet =
        this.width < 650 && !focus.room && person.slot.siblings.length < 2;
      let entry = this.seatPool[poolIndex++];
      if (!entry) {
        entry = {
          key,
          x: 0,
          head: 0,
          feet: 0,
          width: 96,
          height: 24,
          priority: 0,
          focused: false,
        };
        this.seatPool.push(entry);
      }
      entry.key = key;
      entry.x = ((this.scratchHead.x + 1) * this.width) / 2;
      entry.head = ((1 - this.scratchHead.y) * this.height) / 2;
      entry.feet = ((1 - this.scratchFeet.y) * this.height) / 2 + 3;
      entry.width = Math.ceil(size?.inlineSize ?? 96);
      entry.height = Math.ceil(size?.blockSize ?? 24);
      entry.priority = key === selected ? 2 : quiet ? -1 : 0;
      entry.focused = pin === focused;
      seats.push(entry);
    }
    const positions = placeNameplates(
      seats,
      this.controlBounds,
      this.width,
      this.height,
      this.scratchNameplates,
    );
    const fallbackTop = Math.round(this.height * 0.22);
    let hiddenOverflow = 0;
    for (let i = 0; i < seats.length; i++) {
      const key = seats[i]!.key;
      const pin = this.pins.get(key)!;
      const box = positions.get(key);
      if (!box) hiddenOverflow++;
      // Dense views still expose each visible desk to keyboard and screen readers.
      const opacity = box || pin === focused ? "1" : "0";
      const pointerEvents = box ? "auto" : "none";
      const transform = box
        ? `translate(${Math.round(box.left)}px,${Math.round(box.top)}px)`
        : `translate(12px,${fallbackTop}px)`;
      this.applyPinStyle(pin, false, opacity, pointerEvents, transform);
    }
    if (hiddenOverflow !== this.lastOverflow) {
      this.lastOverflow = hiddenOverflow;
      this.events.overflow?.(hiddenOverflow);
    }
  }
  bind(key: string, pin: HTMLElement | null) {
    const old = this.pins.get(key);
    if (old && old !== pin) {
      this.resize?.unobserve(old);
      this.pinStyles.delete(old);
    }
    if (pin) {
      if (old !== pin) {
        this.pins.set(key, pin);
        this.resize?.observe(pin);
      }
    } else {
      this.pins.delete(key);
    }
  }
  preview(canvas: HTMLCanvasElement | null) {
    this.peek = canvas;
  }
  highlight(key: string | null) {
    if (key === this.hover) return;
    this.hover = key;
    this.power.invalidate();
    if (!this.state?.reduce) this.power.wake();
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
    this.backdrop.release();
    if (this.lastOverflow !== 0) {
      this.lastOverflow = 0;
      this.events.overflow?.(0);
    }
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
    this.connected = undefined;
    this.hover = null;
    this.events.loading?.({ loaded: 0, total: 0 });
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    window.clearTimeout(this.recovery);
    if (this.hoverFrame !== null) {
      cancelAnimationFrame(this.hoverFrame);
      this.hoverFrame = null;
    }
    this.cancelDrag();
    this.power.show(false);
    this.abort.abort();
    this.observer?.disconnect();
    this.resize?.disconnect();
    this.clearWorld();
    this.backdrop.dispose();
    this.models.dispose();
    if (this.figureCache) {
      this.figureCache = undefined;
      releaseSharedFigureCache();
    }
    disposeTree(this.scene);
    this.reflections?.dispose();
    this.renderer?.domElement.remove();
    this.renderer?.dispose();
    this.renderer?.forceContextLoss();
    this.pins.clear();
  }
}
