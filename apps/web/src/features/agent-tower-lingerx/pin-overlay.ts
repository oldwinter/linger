import * as T from "three";
import type { Focus } from "./camera";
import type { Crew } from "./crew-director";
import {
  createNameplateScratch,
  placeNameplates,
  type Bounds,
  type ProjectedSeat,
} from "./nameplates";

interface PinStyleCache {
  hidden: boolean;
  opacity: string;
  pointerEvents: string;
  transform: string;
}

/**
 * Manages HTML nameplate projection, collision placement, style dirty-checking,
 * and overflow reporting for the 3D Agent Tower stage with zero per-frame GC.
 */
export class PinOverlay {
  private pins = new Map<string, HTMLElement>();
  private pinSizes = new WeakMap<Element, ResizeObserverSize>();
  private pinStyles = new WeakMap<HTMLElement, PinStyleCache>();
  private scratchHead = new T.Vector3();
  private scratchFeet = new T.Vector3();
  private scratchCorner = new T.Vector3();
  private scratchSeats: ProjectedSeat[] = [];
  private seatPool: ProjectedSeat[] = [];
  private scratchObstacles: Bounds[] = [];
  private signBoundsPool: Bounds[] = [];
  private scratchNameplates = createNameplateScratch();
  private lastOverflow = 0;

  constructor(private onOverflow?: (hiddenCount: number) => void) {}

  get size(): number {
    return this.pins.size;
  }

  recordResize(entries: ResizeObserverEntry[]): void {
    for (const entry of entries) {
      const size = entry.borderBoxSize[0];
      if (size?.inlineSize) this.pinSizes.set(entry.target, size);
    }
  }

  bind(key: string, pin: HTMLElement | null, resize?: ResizeObserver): void {
    const old = this.pins.get(key);
    if (old && old !== pin) {
      resize?.unobserve(old);
      this.pinStyles.delete(old);
    }
    if (pin) {
      if (old !== pin) {
        this.pins.set(key, pin);
        resize?.observe(pin);
      }
    } else {
      this.pins.delete(key);
    }
  }

  resetOverflow(): void {
    if (this.lastOverflow !== 0) {
      this.lastOverflow = 0;
      this.onOverflow?.(0);
    }
  }

  clear(): void {
    this.pins.clear();
  }

  private applyPinStyle(
    pin: HTMLElement,
    hidden: boolean,
    opacity: string,
    pointerEvents: string,
    transform: string,
  ): void {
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

  private projectSignObstacles(
    camera: T.Camera,
    signs: ReadonlyMap<string, T.Mesh> | undefined,
    width: number,
    height: number,
    obstacles: Bounds[],
  ): void {
    if (!signs || signs.size === 0) return;
    let poolIdx = 0;
    const corner = this.scratchCorner;
    for (const sign of signs.values()) {
      if (!sign.visible) continue;
      const parent = sign.parent;
      if (parent && (!parent.visible || parent.scale.y < 0.1)) continue;
      const params = (
        sign.geometry as Partial<T.PlaneGeometry> & {
          parameters?: { width?: number; height?: number };
        }
      ).parameters;
      const hw = (params?.width ?? 4.2) * 0.5;
      const hh = (params?.height ?? 0.66) * 0.5;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let anyInFront = false;
      for (let c = 0; c < 4; c++) {
        const lx = c & 1 ? hw : -hw;
        const ly = c & 2 ? hh : -hh;
        corner.set(lx, ly, 0).applyMatrix4(sign.matrixWorld).project(camera);
        if (corner.z <= 1) anyInFront = true;
        const sx = (corner.x + 1) * width * 0.5;
        const sy = (1 - corner.y) * height * 0.5;
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
      }
      if (!anyInFront) continue;
      if (maxX < 0 || minX > width || maxY < 0 || minY > height) continue;
      const padX = 3;
      const padY = 4;
      const left = minX - padX;
      const top = minY - padY;
      const bw = Math.max(0, maxX - minX + padX * 2);
      const bh = Math.max(0, maxY - minY + padY * 2);
      let box = this.signBoundsPool[poolIdx++];
      if (!box) {
        box = { left, top, width: bw, height: bh };
        this.signBoundsPool.push(box);
      } else {
        box.left = left;
        box.top = top;
        box.width = bw;
        box.height = bh;
      }
      obstacles.push(box);
    }
  }

  position(
    camera: T.Camera,
    crew: Crew,
    focus: Focus,
    selected: string | null,
    controlBounds: Bounds[],
    width: number,
    height: number,
    ownerDocument: Document,
    signs?: ReadonlyMap<string, T.Mesh>,
  ): void {
    const seats = this.scratchSeats;
    seats.length = 0;
    let poolIndex = 0;
    // Moving a pointer target between pointerdown and click cancels the click.
    const active = ownerDocument.activeElement;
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
        width < 650 && !focus.room && person.slot.siblings.length < 2;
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
      entry.x = ((this.scratchHead.x + 1) * width) / 2;
      entry.head = ((1 - this.scratchHead.y) * height) / 2;
      entry.feet = ((1 - this.scratchFeet.y) * height) / 2 + 3;
      entry.width = Math.ceil(size?.inlineSize ?? 96);
      entry.height = Math.ceil(size?.blockSize ?? 24);
      entry.priority = key === selected ? 2 : quiet ? -1 : 0;
      entry.focused = pin === focused;
      seats.push(entry);
    }
    const obstacles = this.scratchObstacles;
    obstacles.length = 0;
    for (let i = 0; i < controlBounds.length; i++) {
      obstacles.push(controlBounds[i]!);
    }
    this.projectSignObstacles(camera, signs, width, height, obstacles);
    const positions = placeNameplates(
      seats,
      obstacles,
      width,
      height,
      this.scratchNameplates,
    );
    const fallbackTop = Math.round(height * 0.22);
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
      this.onOverflow?.(hiddenOverflow);
    }
  }
}
