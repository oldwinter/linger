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
  private scratchSeats: ProjectedSeat[] = [];
  private seatPool: ProjectedSeat[] = [];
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

  position(
    camera: T.Camera,
    crew: Crew,
    focus: Focus,
    selected: string | null,
    controlBounds: Bounds[],
    width: number,
    height: number,
    ownerDocument: Document,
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
    const positions = placeNameplates(
      seats,
      controlBounds,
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
