import * as T from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { Camera, overview, type Focus } from "./camera";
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
import type { Plan } from "./plan";
import { hasOpenModalDialog } from "@/lib/modal-presence";
import { Resonance } from "./resonance";
import { PowerLoop } from "./power";
import { Screens } from "./screens";
import { buildTower, elevation, label, statusColor } from "./tower-builder";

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
}
interface Events {
  select: (key: string | null) => void;
  focus: (focus: Focus) => void;
  fail: () => void;
}
interface World {
  tower: ReturnType<typeof buildTower>;
  weather: ReturnType<typeof environment>;
  crew: Crew;
  screens: Screens;
  effects: Effects;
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
  | { kind: "person"; id: string }
  | { kind: "room"; id: string; floor: number }
  | { kind: "energy" };
export class AgentTowerStageController {
  private scene = new T.Scene();
  private camera = new Camera();
  private models = new Models();
  private sky = new T.Color();
  private sun = new T.DirectionalLight(0xffebcb, 2.5);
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
  private drag?: { x: number; y: number; distance: number };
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
  private peek?: HTMLCanvasElement | null;
  constructor(
    private host: HTMLDivElement,
    private events: Events,
  ) {
    try {
      const renderer = (this.renderer = new T.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: "high-performance",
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
      this.scene.add(this.fill, this.sun, this.sun.target, this.links);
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
          canvas.setPointerCapture(e.pointerId);
          this.drag = { x: e.clientX, y: e.clientY, distance: 0 };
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
          const dx = e.clientX - this.drag.x,
            dy = e.clientY - this.drag.y;
          this.drag = {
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
        () => {
          this.drag = undefined;
        },
        options,
      );
      canvas.addEventListener(
        "pointerup",
        (e) => {
          const click = this.drag && this.drag.distance < 5;
          this.drag = undefined;
          if (!click) return;
          const hit = this.hit(e);
          if (hit?.kind === "room")
            this.events.focus({ floor: hit.floor, room: hit.id });
          else if (hit?.kind === "energy")
            this.events.focus({ floor: 0, room: null });
          else this.events.select(hit?.id ?? null);
        },
        options,
      );
      canvas.addEventListener("dblclick", this.reset, options);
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
          if (resetKey(e)) this.reset();
        },
        options,
      );
      window.addEventListener("blur", () => this.power.blur(true), options);
      window.addEventListener("focus", () => this.power.blur(false), options);
      document.addEventListener("visibilitychange", this.measure, options);
      this.resize = new ResizeObserver(this.measure);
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
      !document.hidden &&
      this.intersecting &&
      w > 0 &&
      h > 0;
    this.power.show(visible);
    if (!visible) return;
    this.width = w;
    this.height = h;
    this.renderer!.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.65));
    this.renderer!.setSize(w, h, false);
    this.power.invalidate();
  };
  updateScene(input: SceneInput) {
    const old = this.state;
    this.state = input;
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
    const weather = environment(root, plan, theme, season, litWindows(day));
    const tower = buildTower(root, plan, theme, simple, screens);
    const crew = new Crew(root, this.models, tower, screens, plan, () => {
      this.shadowDirty = true;
      this.power.invalidate();
    });
    this.world = {
      root,
      weather,
      tower,
      crew,
      screens,
      effects: new Effects(root, () => this.power.invalidate()),
    };
    this.dirty = false;
    const extent = Math.max(18, plan.width, elevation(plan.roof));
    Object.assign(this.sun.shadow.camera, {
      left: -extent,
      right: extent,
      top: extent,
      bottom: -extent,
      far: extent * 5,
    });
    this.sun.shadow.camera.updateProjectionMatrix();
    this.sun.position.set(-extent * 0.77, extent * 1.7, extent);
    this.shadowDirty = true;
    this.sky.set(themes[theme].sky);
  }
  private hit(e: PointerEvent) {
    const w = this.world;
    if (!w || !this.state) return;
    const box = this.host.getBoundingClientRect();
    this.pointer.set(
      ((e.clientX - box.left) * 2) / box.width - 1,
      1 - ((e.clientY - box.top) * 2) / box.height,
    );
    this.ray.setFromCamera(this.pointer, this.camera.current);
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
    return lamp && lamp.distance < nearest
      ? ({ kind: "energy" } as const)
      : hit;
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
        arc.update(selected.group.position, end.group.position);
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
      ((night ? 0.78 : dusk ? 1.85 : day === "morning" ? 2.6 : 3.1) -
        this.sun.intensity) *
      k;
    this.sun.color.lerp(
      new T.Color(night ? "#ffba86" : dusk ? "#ffaf64" : "#ffe4bf"),
      k,
    );
    this.fill.intensity += ((night ? 0.67 : 1.8) - this.fill.intensity) * k;
    this.scene.environmentIntensity +=
      ((night ? 0.35 : 0.65) - this.scene.environmentIntensity) * k;
    this.camera.update(plan, this.width / this.height, dt, reduce);
    const c = this.camera.current,
      distance = c.position.distanceTo(
        new T.Vector3(0, elevation(plan.roof) / 2, 0),
      );
    if (this.scene.fog instanceof T.Fog) {
      this.scene.fog.near = distance + plan.depth * 0.69;
      this.scene.fog.far = distance + plan.width + 23;
    }
    const { tower, crew, effects, screens } = world;
    let peeling = false;
    tower.floors.forEach((g, i) => {
      const hide = focus.floor !== null && i > focus.floor;
      const target = hide ? 0 : 1;
      if (g.scale.y === target) return;
      g.scale.y += (target - g.scale.y) * (reduce ? 1 : 1 - Math.exp(-dt * 13));
      if (Math.abs(target - g.scale.y) < 0.035) {
        g.scale.y = target;
        this.shadowDirty = true;
      } else peeling = true;
      g.visible = g.scale.y > 0;
    });
    tower.lift.visible =
      focus.floor === null || tower.lift.position.y <= elevation(focus.floor);
    if (tower.energy) {
      tower.energy.dial.rotation.z = -t * 0.3;
      for (const lamp of tower.energy.lamps)
        lamp.material.color.set(online ? "#52ffdd" : "#e6a75b");
    }
    for (const [id, sign] of tower.signs) {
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
    const walking = crew.tick(
      t,
      dt,
      focus.floor,
      selected,
      effects.current,
      effects.target,
      reduce,
    );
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
    this.tether(this.hover ?? selected);
    if (this.peek && selected)
      screens.peek(this.peek, crew.people.get(selected)?.channel ?? 0);
    for (const [key, pin] of this.pins) {
      const person = crew.people.get(key);
      if (!person) continue;
      const pos = person.group.position.clone();
      pos.y += 0.76;
      pos.z += 1.43;
      pos.project(c);
      pin.hidden =
        !person.group.visible ||
        (this.width < 650 && !focus.room && person.slot.siblings.length < 2) ||
        Math.abs(pos.x) > 1 ||
        Math.abs(pos.y) > 1 ||
        (!!focus.room && person.slot.room !== focus.room);
      pin.style.transform =
        "translate(" +
        Math.round(((pos.x + 1) * this.width) / 2) +
        "px," +
        Math.round(((1 - pos.y) * this.height) / 2) +
        "px) translate(-50%,-100%)";
    }
    this.renderer!.render(this.scene, c);
  }
  bind(key: string, pin: HTMLElement | null) {
    if (pin) this.pins.set(key, pin);
    else this.pins.delete(key);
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
    const w = this.world;
    if (!w) return;
    w.crew.dispose();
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
