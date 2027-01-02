import * as T from "three";
import { disposeTree } from "../../geometry";
import type { Plan, Slot } from "../../plan";
import type { CharacterMode } from "../../preferences";
import type { buildTower } from "../../tower-builder";
import { type FigureCache, type FigureInstance } from "../figure-model";
import { figureUrl } from "../figures";

type Tower = ReturnType<typeof buildTower>;

export const MAX_FLOOR_DESK_FIGURINES = 12;

const DESK_STAND_X = -0.535;
const DESK_STAND_Y = 1.084;
const DESK_STAND_Z = 0.951;
const DESK_ROTATION_Y = 0.09;

const STATE_PRIORITY: Readonly<Record<string, number>> = {
  needs_you: 6,
  error: 5,
  working: 4,
  waiting_quota: 3,
  done: 2,
  idle: 1,
  look_around: 1,
  conference: 0,
};

interface DeskFigurineSlot {
  key: string;
  figureId: string;
  cup: T.Object3D;
  stand: T.Group;
  instance?: FigureInstance;
  abort?: AbortController;
}

export interface FloorFigurinesSyncInput {
  plan: Plan;
  tower: Tower;
  characterMode: CharacterMode;
  focusFloor: number | null;
  focusRoom: string | null;
  selected: string | null;
  detailActive: boolean;
  stowed?: ReadonlySet<string>;
}

/**
 * Renders live 3D miniature figurines (<= 0.32m) on all visible desks of a
 * focused floor (capped at 12 desks, prioritized from selected/active outward)
 * in `Office Bots` mode using the shared LRU `FigureCache`.
 *
 * Renders 0 figurines in overview (`focusFloor === null`), 0 in `Music Minis`
 * mode (no duplicate miniature on the same desk), and hands off cleanly to
 * `DeskDisplay` during desk closeup.
 */
export class FloorDeskFigurines {
  private slots = new Map<string, DeskFigurineSlot>();
  private footGeo = new T.CylinderGeometry(0.134, 0.136, 0.014, 32);
  private footMat = new T.MeshStandardMaterial({
    color: "#dfb574",
    metalness: 0.62,
    roughness: 0.34,
  });
  private disposed = false;
  private lastSyncSignature = "";

  constructor(
    private figureCache: FigureCache,
    private invalidate: () => void,
  ) {}

  get activeCount(): number {
    return this.slots.size;
  }

  get mountedKeys(): string[] {
    return [...this.slots.keys()];
  }

  getStand(key: string): T.Group | undefined {
    const entry = this.slots.get(key);
    return entry?.stand.visible ? entry.stand : undefined;
  }

  sync(input: FloorFigurinesSyncInput): boolean {
    if (this.disposed) return false;
    const isEligibleMode =
      input.characterMode === "bots" &&
      !input.detailActive &&
      input.focusFloor !== null &&
      input.focusFloor >= 2;
    let sig: string;
    if (!isEligibleMode) {
      sig = "off";
    } else {
      let floorFigures = "";
      for (let i = 0; i < input.plan.slots.length; i++) {
        const s = input.plan.slots[i]!;
        if (s.floor !== input.focusFloor) continue;
        floorFigures += `${s.key}:${s.state}:${s.figure ?? ""}:${input.stowed?.has(s.id) ? 1 : 0}|`;
      }
      sig = `${input.plan.structureSignature}|${input.focusFloor}|${input.focusRoom ?? ""}|${input.selected ?? ""}|${floorFigures}`;
    }
    if (sig === this.lastSyncSignature) return false;
    this.lastSyncSignature = sig;
    const desired = this.selectTargetSlots(input);
    const desiredMap = new Map<
      string,
      { slot: Slot; figureId: string; priority: number }
    >();
    for (const item of desired) {
      desiredMap.set(item.slot.key, item);
    }

    let changed = false;

    // Remove entries no longer eligible or whose desk cup changed.
    for (const [key, entry] of [...this.slots]) {
      const next = desiredMap.get(key);
      const desk = input.tower.desks.get(key);
      if (!next || !desk || desk.cup !== entry.cup) {
        this.teardownEntry(entry);
        this.slots.delete(key);
        changed = true;
      }
    }

    // Add or update eligible desk slots.
    for (const [key, { figureId, priority }] of desiredMap) {
      const desk = input.tower.desks.get(key);
      if (!desk || !desk.cup.parent) continue;
      const existing = this.slots.get(key);
      if (existing) {
        if (existing.figureId === figureId) {
          existing.stand.position.set(
            desk.cup.position.x + DESK_STAND_X,
            desk.cup.position.y + DESK_STAND_Y,
            desk.cup.position.z + DESK_STAND_Z,
          );
          if (existing.stand.parent !== desk.cup.parent) {
            desk.cup.parent.add(existing.stand);
          }
          desk.cup.visible = !existing.instance;
          existing.stand.visible = !!existing.instance;
          continue;
        }
        // Swap figure on this desk cleanly without tearing down the tower.
        this.teardownEntry(existing);
        this.slots.delete(key);
      }

      const stand = new T.Group();
      stand.position.set(
        desk.cup.position.x + DESK_STAND_X,
        desk.cup.position.y + DESK_STAND_Y,
        desk.cup.position.z + DESK_STAND_Z,
      );
      const foot = new T.Mesh(this.footGeo, this.footMat);
      foot.castShadow = true;
      foot.receiveShadow = true;
      foot.position.y = -0.007;
      stand.add(foot);
      stand.visible = false;
      desk.cup.parent.add(stand);

      const entry: DeskFigurineSlot = {
        key,
        figureId,
        cup: desk.cup,
        stand,
      };
      this.slots.set(key, entry);
      changed = true;
      this.loadForSlot(entry, priority);
    }

    return changed;
  }

  private selectTargetSlots(
    input: FloorFigurinesSyncInput,
  ): { slot: Slot; figureId: string; priority: number }[] {
    // 0 desk figurines in overview, in Music Minis mode, or in detail closeup.
    if (
      input.characterMode !== "bots" ||
      input.detailActive ||
      input.focusFloor === null ||
      input.focusFloor < 2
    ) {
      return [];
    }

    const candidates: {
      slot: Slot;
      figureId: string;
      score: number;
      distanceSq: number;
    }[] = [];

    const selectedSlot = input.selected
      ? input.plan.slots.find((s) => s.key === input.selected)
      : undefined;
    const originX = selectedSlot?.x ?? 0;
    const originZ = selectedSlot?.z ?? 0;

    for (const slot of input.plan.slots) {
      if (slot.floor !== input.focusFloor) continue;
      if (input.stowed?.has(slot.id)) continue;
      const figureId = slot.figure;
      if (!figureId || !figureUrl(figureId)) continue;
      if (!input.tower.desks.has(slot.key)) continue;

      const isSelected = slot.key === input.selected;
      const inFocusRoom =
        input.focusRoom !== null && slot.room === input.focusRoom;
      const stateWeight = STATE_PRIORITY[slot.state] ?? 0;
      const score =
        (isSelected ? 1000 : 0) + (inFocusRoom ? 200 : 0) + stateWeight * 10;
      const dx = slot.x - originX;
      const dz = slot.z - originZ;
      candidates.push({
        slot,
        figureId,
        score,
        distanceSq: dx * dx + dz * dz,
      });
    }

    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        a.distanceSq - b.distanceSq ||
        (a.slot.key < b.slot.key ? -1 : a.slot.key > b.slot.key ? 1 : 0),
    );

    return candidates.slice(0, MAX_FLOOR_DESK_FIGURINES).map((item, idx) => ({
      slot: item.slot,
      figureId: item.figureId,
      priority: 70 - idx,
    }));
  }

  private loadForSlot(entry: DeskFigurineSlot, priority: number) {
    const controller = new AbortController();
    entry.abort = controller;
    void this.figureCache
      .instantiate(entry.figureId, { priority, signal: controller.signal })
      .then((instance) => {
        if (
          this.disposed ||
          controller.signal.aborted ||
          this.slots.get(entry.key) !== entry
        ) {
          instance.release();
          return;
        }
        const { deskScale, deskOffset } = instance.bounds;
        instance.root.rotation.y = DESK_ROTATION_Y;
        instance.root.scale.setScalar(deskScale);
        instance.root.position.copy(deskOffset);
        entry.instance = instance;
        entry.stand.add(instance.root);
        entry.stand.visible = true;
        entry.cup.visible = false;
        this.invalidate();
      })
      .catch(() => {
        // Leave the ceramic cup visible when aborted or unavailable.
      });
  }

  private teardownEntry(entry: DeskFigurineSlot) {
    entry.abort?.abort();
    entry.abort = undefined;
    if (entry.instance) {
      entry.instance.release();
      entry.instance = undefined;
    }
    entry.cup.visible = true;
    disposeTree(entry.stand, true);
  }

  detachAll() {
    this.lastSyncSignature = "";
    for (const entry of this.slots.values()) {
      this.teardownEntry(entry);
    }
    this.slots.clear();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.detachAll();
    this.footGeo.dispose();
    this.footMat.dispose();
  }
}
