import * as T from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Camera, overview, type Focus, type Detail } from "./camera";
import { Crew } from "./crew-director";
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
import { placeNameplates, type Bounds, type ProjectedSeat } from "./nameplates";
import type { Plan } from "./plan";
import { hasOpenModalDialog } from "@/lib/modal-presence";
import { Resonance } from "./resonance";
import { PowerLoop } from "./power";
import { Screens } from "./screens";
import { buildTower, elevation, label, statusColor } from "./tower-builder";
import { DeskDisplay } from "./pocket/scene/display";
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
}
interface World {
  tower: ReturnType<typeof buildTower>;
  weather: ReturnType<typeof environment>;
  crew: Crew;
  screens: Screens;
  effects: Effects;
  display: DeskDisplay;
  outside: T.Group;
  root: T.Group;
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
function litWindows(day: Day) {
  return day === "night" || day === "dusk";
}
type Hit =
  | { kind: "pocket"; target: PocketTarget }
  | { kind: "person"; id: string }
  | { kind: "room"; id: string; floor: number }
  | { kind: "energy" };
export class AgentTowerStageController {
  private scene = new T.Scene();
  private camera = new Camera();
  private models = new Models();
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
  private clock = 0;
  private last = 0;
  private dirty = false;
  private pendingData = false;
  private hover: string | null = null;
  private drag?: { id: number; x: number; y: number; distance: number };
  private links = new T.Group();
  private connected?: string;
  private arcs = new Map<string, Resonance>();
  private lost = false;
  private recovery?: number;
  private shadowDirty = true;
  private moving = false;
  private lastShadow = -Infinity;
  private pointer = new T.Vector2();
  private ray = new T.Raycaster();
  private power = new PowerLoop((time) => {
    try {
      this.tick(time);
    } catch {
      this.fail();
    }
  });
  private pins = new Map<string, HTMLElement>();
  private pinSizes = new WeakMap<Element, ResizeObserverSize>();
  private controlBounds: Bounds[] = [];
  private peek?: HTMLCanvasElement | null;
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
        "pointerdown",
        (e) => {
          if (this.state?.pocket?.suspended || this.drag || e.button !== 0)
            return;
          canvas.setPointerCapture(e.pointerId);
          this.drag = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            distance: 0,
          };
          this.power.interact();
        },
        options,
      );
      canvas.addEventListener(
        "pointermove",
        (e) => {
          if (!this.drag) {
            const hit = this.hit(e);
            this.highlight(hit?.kind === "person" ? hit.id : null);
            canvas.style.cursor = hit ? "pointer" : "grab";
            return;
          }
          if (e.pointerId !== this.drag.id) return;
          const dx = e.clientX - this.drag.x,
            dy = e.clientY - this.drag.y;
          this.drag = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            distance: this.drag.distance + Math.hypot(dx, dy),
          };
          this.camera.orbit(dx, dy);
          this.power.interact();
        },
        options,
      );
      canvas.addEventListener(
        "pointerleave",
        () => {
          this.highlight(null);
        },
        options,
      );
      canvas.addEventListener(
        "pointercancel",
        (e) => {
          if (this.drag?.id === e.pointerId) this.drag = undefined;
        },
        options,
      );
      canvas.addEventListener(
        "pointerup",
        (e) => {
          if (!this.drag || this.drag.id !== e.pointerId) return;
          const click =
            this.drag.distance +
              Math.hypot(e.clientX - this.drag.x, e.clientY - this.drag.y) <
            5;
          this.drag = undefined;
          if (!click) return;
          const hit = this.hit(e);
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
          this.camera.dolly(e.deltaY);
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
      window.addEventListener("blur", () => this.power.blur(true), options);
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
      this.drag = undefined;
      return;
    }
    this.width = w;
    this.height = h;
    this.renderer!.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.65));
    this.renderer!.setSize(w, h, false);
    this.power.invalidate();
  };
  private measureControls() {
    if (!this.state?.controls?.length) {
      this.controlBounds = [];
      return;
    }
    const origin = this.host.getBoundingClientRect();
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
    if (
      changed ||
      old?.focus.room !== input.focus.room ||
      old.focus.floor !== input.focus.floor
    ) {
      this.camera.reset(input.focus);
      this.shadowDirty = true;
    }
    this.power.invalidate(input.reduce);
    this.pendingData ||= old?.plan !== input.plan;
  }
  private refresh({ plan }: SceneInput) {
    const w = this.world;
    if (!w) return;
    w.crew.update(plan);
    for (const suite of plan.suites) {
      const plaque = w.tower.signs.get(suite.id)!;
      const signature = suite.title + ":" + suite.state;
      if (plaque.userData.signature === signature) continue;
      plaque.material.map?.dispose();
      plaque.material.map = label(suite.title, statusColor(suite.state));
      plaque.userData.signature = signature;
    }
  }
  private rebuild(input: SceneInput) {
    this.clearWorld();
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
    const crew = new Crew(root, this.models, tower, screens, plan, invalidate);
    this.world = {
      root,
      weather,
      tower,
      crew,
      display: new DeskDisplay(invalidate),
      outside,
      screens,
      effects: new Effects(root, () => this.power.invalidate()),
    };
    this.dirty = false;
    this.shadowDirty = true;
    this.sky.set(themes[theme].sky);
  }
  private hit(e: PointerEvent): Hit | undefined {
    const w = this.world;
    if (!w || !this.state || this.dirty || this.state.pocket?.suspended) return;
    const box = this.host.getBoundingClientRect();
    this.pointer.set(
      ((e.clientX - box.left) * 2) / box.width - 1,
      1 - ((e.clientY - box.top) * 2) / box.height,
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
    const sphere = new T.Sphere(new T.Vector3(), 0.94),
      intersection = new T.Vector3();
    let hit: Hit | undefined;
    let nearest = Infinity;
    for (const [key, p] of w.crew.people) {
      if (!p.group.visible) continue;
      sphere.center.copy(p.group.position);
      sphere.center.y += 1.36;
      if (!this.ray.ray.intersectSphere(sphere, intersection)) continue;
      const distance = intersection.distanceTo(this.ray.ray.origin);
      if (distance < nearest) {
        hit = { kind: "person", id: key };
        nearest = distance;
      }
    }
    for (const s of this.state.plan.suites) {
      if (!w.tower.floors[s.floor]?.visible) continue;
      const first = this.ray.intersectObject(w.tower.signs.get(s.id)!)[0];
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
      const toy = hitObject(desk.cup.visible ? desk.cup : w.display.stand);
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
    if (this.connected !== selected?.slot.key) {
      this.connected = selected?.slot.key;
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
    const { tower, crew, effects, screens, display } = world;
    const seat = selected ? crew.people.get(selected)?.slot : undefined;
    const cabinet = input.pocket?.closeup === "cabinet";
    const desk = input.pocket?.closeup === "desk" && seat;
    const floor = cabinet ? 1 : desk ? desk.floor : focus.floor;
    this.detail = cabinet
      ? {
          kind: "cabinet",
          center: tower.cabinet.root.position
            .clone()
            .add(new T.Vector3(0, 0.41, 0)),
        }
      : desk
        ? {
            kind: "desk",
            center: new T.Vector3(
              desk.x + 0.03,
              elevation(desk.floor) + 1.62,
              desk.z + 0.46,
            ),
          }
        : undefined;
    const detail = this.detail;
    if (
      this.lighting.aim(Math.max(18, plan.width, elevation(plan.roof)), detail)
    )
      this.shadowDirty = true;
    const cup =
      seat && !cabinet && (desk || focus.room === seat.room)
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
    this.sky.lerp(
      new T.Color(
        night ? "#182441" : dusk ? "#ce8383" : themes[input.theme].sky,
      ),
      k,
    );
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
    this.sun.color.lerp(
      new T.Color(
        cabinet
          ? "#ffd3a6"
          : desk
            ? "#ffe3be"
            : night
              ? "#ffba86"
              : dusk
                ? "#ffaf64"
                : "#ffe4bf",
      ),
      k,
    );
    this.fill.intensity +=
      ((cabinet ? 0.54 : desk ? 0.88 : night ? 0.67 : 1.8) -
        this.fill.intensity) *
      k;
    this.scene.environmentIntensity +=
      ((cabinet ? 0.405 : desk ? 0.49 : night ? 0.35 : 0.65) -
        this.scene.environmentIntensity) *
      k;
    this.camera.update(plan, this.width / this.height, dt, reduce, detail);
    const c = this.camera.current,
      distance = c.position.distanceTo(
        new T.Vector3(0, elevation(plan.roof) / 2, 0),
      );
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
    screens.draw(t);
    effects.tick(dt, crew.people.values(), reduce);
    tower.cabinet.update(
      cabinet,
      effects.current === "vinyl" && !reduce ? t * 3 : 0,
    );
    const walking = crew.tick(
      t,
      dt,
      floor,
      selected,
      effects.current,
      effects.target,
      reduce,
    );
    this.cues.tick(now, crew, c, !!detail);
    if (detail) {
      for (const person of crew.people.values()) {
        person.ring.visible = false;
        if (person.slot.key !== selected) person.group.visible = false;
      }
    } else {
      for (const person of crew.people.values())
        person.ring.visible = person.slot.siblings.length > 1;
    }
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
    this.tether(detail ? null : (this.hover ?? selected));
    if (this.peek && selected)
      screens.peek(this.peek, crew.people.get(selected)?.channel ?? 0);
    if (!detail && this.pins.size) this.positionPins(c, crew, focus, selected);
    if (this.camera.focused) {
      this.backdrop.render(
        this.renderer!,
        this.scene,
        c,
        this.camera.distance,
        cabinet,
      );
    } else {
      this.backdrop.dispose();
      this.renderer!.render(this.scene, c);
    }
  }
  private positionPins(
    camera: T.Camera,
    crew: Crew,
    focus: Focus,
    selected: string | null,
  ) {
    const seats: ProjectedSeat[] = [];
    // Moving a pointer target between pointerdown and click cancels the click.
    const active = this.host.ownerDocument.activeElement;
    const focused = active?.matches(":focus-visible") ? active : null;
    for (const [key, pin] of this.pins) {
      const person = crew.people.get(key);
      if (
        !person?.group.visible ||
        (focus.room && person.slot.room !== focus.room)
      ) {
        pin.hidden = true;
        continue;
      }
      const base = person.group.position;
      const head = new T.Vector3(base.x, base.y + 1.55, base.z).project(camera);
      pin.hidden = Math.abs(head.x) > 1 || Math.abs(head.y) > 1;
      if (pin.hidden) continue;
      const feet = base.clone().project(camera);
      const size = this.pinSizes.get(pin);
      const quiet =
        this.width < 650 && !focus.room && person.slot.siblings.length < 2;
      seats.push({
        key,
        x: ((head.x + 1) * this.width) / 2,
        head: ((1 - head.y) * this.height) / 2,
        feet: ((1 - feet.y) * this.height) / 2 + 3,
        width: Math.ceil(size?.inlineSize ?? 96),
        height: Math.ceil(size?.blockSize ?? 24),
        priority: key === selected ? 2 : quiet ? -1 : 0,
        focused: pin === focused,
      });
    }
    const positions = placeNameplates(
      seats,
      this.controlBounds,
      this.width,
      this.height,
    );
    for (const { key } of seats) {
      const pin = this.pins.get(key)!;
      const box = positions.get(key);
      // Dense views still expose each visible desk to keyboard and screen readers.
      pin.style.opacity = box || pin === focused ? "" : "0";
      pin.style.pointerEvents = box ? "" : "none";
      pin.style.transform = box
        ? `translate(${box.left}px,${box.top}px)`
        : `translate(12px,${Math.round(this.height * 0.22)}px)`;
    }
  }
  bind(key: string, pin: HTMLElement | null) {
    const old = this.pins.get(key);
    if (old) this.resize?.unobserve(old);
    if (pin) {
      this.pins.set(key, pin);
      this.resize?.observe(pin);
    } else this.pins.delete(key);
  }
  preview(canvas: HTMLCanvasElement | null) {
    this.peek = canvas;
  }
  highlight(key: string | null) {
    if (key === this.hover) return;
    this.hover = key;
    this.power.invalidate();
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
  private clearWorld() {
    this.backdrop.dispose();
    const w = this.world;
    if (!w) return;
    w.crew.dispose();
    w.display.dispose();
    w.tower.cabinet.dispose();
    w.effects.dispose();
    w.screens.dispose();
    disposeTree(w.root);
    this.world = undefined;
    this.clearLinks();
    this.connected = undefined;
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    window.clearTimeout(this.recovery);
    this.power.show(false);
    this.abort.abort();
    this.observer?.disconnect();
    this.resize?.disconnect();
    this.clearWorld();
    this.models.dispose();
    disposeTree(this.scene);
    this.reflections?.dispose();
    this.renderer?.domElement.remove();
    this.renderer?.dispose();
    this.renderer?.forceContextLoss();
    this.pins.clear();
  }
}
