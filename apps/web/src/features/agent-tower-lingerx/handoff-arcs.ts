import * as T from "three";
import { disposeTree } from "./geometry";
import type { HandoffLink, Slot } from "./plan";

const MAX_ARCS = 8;
const SEGMENTS = 24;
const RADIAL = 5;
const RADIUS = 0.024;
const LIVE_COLOR = new T.Color("#f0ba5a");
const HIGHLIGHT_COLOR = new T.Color("#5fe3cc");
const PROTOCOL_COLOR = new T.Color("#8ab6e8");

export interface HandoffPersonPose {
  readonly group: T.Group;
  readonly slot: Slot;
}

interface ArcItem {
  readonly fromKey: string;
  readonly toKey: string;
  readonly kind: HandoffLink["kind"];
  readonly phase: number;
  readonly group: T.Group;
  readonly tube: T.Mesh<T.CylinderGeometry, T.MeshBasicMaterial>;
  readonly tubePos: T.BufferAttribute;
  readonly dashed: T.Line<T.BufferGeometry, T.LineDashedMaterial>;
  readonly dashedPos: T.BufferAttribute;
  readonly core: T.Mesh<T.SphereGeometry, T.MeshBasicMaterial>;
  readonly halo: T.Mesh<T.SphereGeometry, T.MeshBasicMaterial>;
  readonly start: T.Vector3;
  readonly end: T.Vector3;
  readonly curve: T.QuadraticBezierCurve3;
}

const unlit = (color: T.ColorRepresentation, opacity: number) =>
  new T.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    depthWrite: false,
    toneMapped: false,
  });

/**
 * 3D spatial cross-Agent handoff arcs driven by structured `plan.handoffs`.
 * Renders slender Bézier tubes + gliding pulse orb for live handoffs, static
 * dashed arcs in `prefers-reduced-motion`, and never blocks 0-FPS `still`.
 */
export class HandoffArcs {
  readonly group = new T.Group();
  private items = new Map<string, ArcItem>();
  private signature = "";
  private coreGeo = new T.SphereGeometry(0.11, 10, 8);
  private haloGeo = new T.SphereGeometry(0.22, 10, 8);
  private p = new T.Vector3();
  private n = new T.Vector3();
  private b = new T.Vector3();
  private t = new T.Vector3();

  private createArc(
    fromKey: string,
    toKey: string,
    kind: HandoffLink["kind"],
    index: number,
  ): ArcItem {
    const group = new T.Group();
    const isLive = kind === "recent_handoff";
    const base = isLive ? LIVE_COLOR : PROTOCOL_COLOR;

    const tubeGeo = new T.CylinderGeometry(
      RADIUS,
      RADIUS,
      1,
      RADIAL,
      SEGMENTS,
      true,
    );
    const tubePos = (
      tubeGeo.getAttribute("position") as T.BufferAttribute
    ).setUsage(T.DynamicDrawUsage);
    const tube = new T.Mesh(tubeGeo, unlit(base.clone(), isLive ? 0.42 : 0.2));
    tube.frustumCulled = false;

    const dashedGeo = new T.BufferGeometry();
    const dashedPos = new T.BufferAttribute(
      new Float32Array((SEGMENTS + 1) * 3),
      3,
    ).setUsage(T.DynamicDrawUsage);
    dashedGeo.setAttribute("position", dashedPos);
    const dashed = new T.Line(
      dashedGeo,
      new T.LineDashedMaterial({
        color: base.clone(),
        dashSize: 0.42,
        gapSize: 0.34,
        transparent: true,
        opacity: isLive ? 0.5 : 0.24,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    dashed.frustumCulled = dashed.visible = false;

    const core = new T.Mesh(this.coreGeo, unlit("#fff3d1", 0.92));
    const halo = new T.Mesh(this.haloGeo, unlit(LIVE_COLOR.clone(), 0.34));
    core.frustumCulled =
      halo.frustumCulled =
      core.visible =
      halo.visible =
        false;

    group.add(tube, dashed, halo, core);
    this.group.add(group);
    return {
      fromKey,
      toKey,
      kind,
      phase: (index * 0.29) % 1,
      group,
      tube,
      tubePos,
      dashed,
      dashedPos,
      core,
      halo,
      start: new T.Vector3(Infinity, 0, 0),
      end: new T.Vector3(),
      curve: new T.QuadraticBezierCurve3(),
    };
  }

  private resolveSeat(
    actorId: string,
    roomId: string | undefined,
    people: ReadonlyMap<string, HandoffPersonPose>,
  ): string | undefined {
    let fallback: string | undefined;
    for (const [key, person] of people) {
      if (person.slot.id !== actorId || !person.group.visible) continue;
      if (roomId && person.slot.room === roomId) return key;
      fallback ??= key;
    }
    return fallback;
  }

  private updateGeometry(item: ArcItem, a: T.Vector3, b: T.Vector3) {
    if (a.equals(item.start) && b.equals(item.end)) return;
    item.start.copy(a);
    item.end.copy(b);
    const { v0, v1, v2 } = item.curve;
    v0.set(a.x, a.y + 1.56, a.z + 0.18);
    v2.set(b.x, b.y + 1.56, b.z + 0.18);
    v1.lerpVectors(v0, v2, 0.5);
    const dist = v0.distanceTo(v2);
    v1.y +=
      Math.abs(a.y - b.y) <= 1.2 ? Math.min(2.6, 1.35 + dist * 0.14) : 0.95;
    v1.z = Math.max(v0.z, v2.z) + Math.min(2.6, 1.15 + dist * 0.1);

    const { p, n, b: bi, t } = this;
    const cols = RADIAL + 1;
    for (let i = 0; i <= SEGMENTS; i++) {
      const u = i / SEGMENTS;
      item.curve.getPoint(u, p);
      item.dashedPos.setXYZ(i, p.x, p.y, p.z);
      t.subVectors(v1, v0)
        .multiplyScalar(1 - u)
        .addScaledVector(n.subVectors(v2, v1), u)
        .normalize();
      n.set(-t.y, t.x, 0);
      if (n.lengthSq() < 0.0001) n.set(1, 0, 0);
      bi.crossVectors(t, n.normalize());
      for (let j = 0; j < cols; j++) {
        const theta = (j / RADIAL) * Math.PI * 2;
        const cx = Math.cos(theta) * RADIUS;
        const cy = Math.sin(theta) * RADIUS;
        item.tubePos.setXYZ(
          i * cols + j,
          p.x + cx * n.x + cy * bi.x,
          p.y + cx * n.y + cy * bi.y,
          p.z + cx * n.z + cy * bi.z,
        );
      }
    }
    item.tubePos.needsUpdate = item.dashedPos.needsUpdate = true;
    item.dashed.computeLineDistances();
  }

  get activeCount(): number {
    return this.items.size;
  }

  sync(
    links: readonly HandoffLink[] | undefined,
    people: ReadonlyMap<string, HandoffPersonPose>,
    spotlightKey: string | null,
    visible: boolean,
    time: number,
    reduce: boolean,
  ): void {
    this.group.visible = visible;
    if (!visible || !links?.length) {
      if (this.items.size > 0) this.clear();
      return;
    }

    const resolved: Array<[string, string, string, HandoffLink["kind"]]> = [];
    const seen = new Set<string>();
    for (let i = 0; i < links.length && resolved.length < MAX_ARCS; i++) {
      const { fromActor, toActor, room, kind } = links[i]!;
      if (!fromActor || !toActor || fromActor === toActor) continue;
      const fromKey = this.resolveSeat(fromActor, room, people);
      const toKey = this.resolveSeat(toActor, room, people);
      const id =
        fromKey && toKey && fromKey !== toKey
          ? `${fromKey}->${toKey}:${kind}`
          : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      resolved.push([id, fromKey!, toKey!, kind]);
    }

    const sig = resolved.map((r) => r[0]).join("|");
    if (sig !== this.signature) {
      this.clear();
      this.signature = sig;
      resolved.forEach(([id, fk, tk, kind], i) =>
        this.items.set(id, this.createArc(fk, tk, kind, i)),
      );
    }

    const hasSpot = Boolean(spotlightKey);
    for (const item of this.items.values()) {
      const fromP = people.get(item.fromKey);
      const toP = people.get(item.toKey);
      const both = Boolean(fromP?.group.visible) && Boolean(toP?.group.visible);
      item.group.visible = both;
      if (!both || !fromP || !toP) continue;
      this.updateGeometry(item, fromP.group.position, toP.group.position);

      const connected =
        hasSpot &&
        (item.fromKey === spotlightKey || item.toKey === spotlightKey);
      const dimmed = hasSpot && !connected;
      const isLive = item.kind === "recent_handoff";
      const color = connected
        ? HIGHLIGHT_COLOR
        : isLive
          ? LIVE_COLOR
          : PROTOCOL_COLOR;

      item.dashed.visible = reduce;
      item.tube.visible = !reduce;
      const baseAlpha = dimmed ? 0.1 : connected ? 0.84 : isLive ? 0.42 : 0.2;
      if (reduce) {
        item.dashed.material.color.copy(color);
        item.dashed.material.opacity = baseAlpha;
        item.core.visible = item.halo.visible = false;
        continue;
      }

      item.tube.material.color.copy(color);
      item.tube.material.opacity = baseAlpha;
      const showPulse = isLive && !dimmed;
      item.core.visible = item.halo.visible = showPulse;
      if (!showPulse) continue;

      const u = (((time * 0.26 + item.phase) % 1) + 1) % 1;
      item.curve.getPoint(u, this.p);
      item.core.position.copy(this.p);
      item.halo.position.copy(this.p);
      const fade = Math.min(1, u / 0.12, (1 - u) / 0.12);
      const boost = connected ? 1.18 : 1;
      item.core.scale.setScalar(boost);
      item.halo.scale.setScalar(boost * (0.92 + 0.14 * Math.sin(time * 4)));
      item.core.material.opacity = 0.92 * fade;
      item.halo.material.color.copy(color);
      item.halo.material.opacity = (connected ? 0.48 : 0.3) * fade;
    }
  }

  clear(): void {
    for (const item of this.items.values()) {
      item.core.removeFromParent();
      item.halo.removeFromParent();
      item.core.material.dispose();
      item.halo.material.dispose();
      disposeTree(item.group);
    }
    this.items.clear();
    this.signature = "";
  }

  dispose(): void {
    this.clear();
    this.coreGeo.dispose();
    this.haloGeo.dispose();
    this.group.removeFromParent();
  }
}
