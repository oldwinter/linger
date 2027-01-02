import * as T from "three";
import { markSharedTexture, plane, texture } from "./geometry";
import type { State } from "./plan";
import {
  paintScreenChannelCell,
  SCREEN_CELL_H,
  SCREEN_CELL_W,
} from "./screen-painters";

export const channels = [
  "working_editor",
  "working_terminal",
  "working_split",
  "working_metrics",
  "needs_you",
  "idle",
  "done",
  "waiting_quota",
  "look_around",
  "conference",
  "error",
  "arcade",
] as const;

const DRAW_HZ = 2.5;

/**
 * Strictly structured state-to-channel mapping (zero prose matching).
 * Working desks rotate across 4 calm dark-slate editor/terminal layouts so
 * neighboring desks read as distinct active workstations.
 */
export function channelForState(state: State, deskIndex: number): number {
  switch (state) {
    case "working":
      return Math.abs(deskIndex) % 4;
    case "needs_you":
      return 4;
    case "idle":
      return 5;
    case "done":
      return 6;
    case "waiting_quota":
      return 7;
    case "look_around":
      return 8;
    case "conference":
      return 9;
    case "error":
      return 10;
    default:
      return 5;
  }
}

export function applyScreenChannelUv(
  uv: T.BufferAttribute | T.InterleavedBufferAttribute,
  vertexOffset: number,
  index: number,
) {
  for (let i = 0; i < 4; i++)
    uv.setXY(
      vertexOffset + i,
      ((index % 4) + 0.01 + (i % 2) * 0.98) / 4,
      (2 - Math.floor(index / 4) + 0.01 + (i < 2 ? 0.98 : 0)) / 3,
    );
  uv.needsUpdate = true;
}

export class Screens {
  readonly atlas = markSharedTexture(texture(1024, 432, () => {}));
  private last = -1;
  private targets = new Map<T.Mesh, number>();
  uploads = 0;

  add(
    parent: T.Object3D,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    channel: number,
    angle = 0,
  ) {
    const mesh = plane(parent, x, y, z, w, h, this.atlas, false, true);
    mesh.rotation.y = angle;
    this.channel(mesh, channel);
    return mesh;
  }

  remove(mesh: T.Mesh) {
    this.targets.delete(mesh);
  }

  channel(mesh: T.Mesh, index: number) {
    if (this.targets.get(mesh) === index) return;
    this.targets.set(mesh, index);
    applyScreenChannelUv(mesh.geometry.getAttribute("uv"), 0, index);
  }

  draw(time: number, visible = true) {
    const firstPaint = this.last === -1;
    if (!firstPaint && !visible) return false;
    const bucket = Math.floor(time * DRAW_HZ);
    if (!firstPaint && bucket === this.last) return false;
    this.last = bucket;
    const c = this.atlas.image.getContext("2d");
    if (!c) return false;
    for (let i = 0; i < channels.length; i++) {
      c.save();
      c.translate((i % 4) * SCREEN_CELL_W, Math.floor(i / 4) * SCREEN_CELL_H);
      paintScreenChannelCell(c, i, time);
      c.restore();
    }
    this.atlas.needsUpdate = true;
    this.uploads++;
    return true;
  }

  peek(canvas: HTMLCanvasElement, index: number) {
    canvas
      .getContext("2d")
      ?.drawImage(
        this.atlas.image,
        (index % 4) * SCREEN_CELL_W,
        Math.floor(index / 4) * SCREEN_CELL_H,
        SCREEN_CELL_W,
        SCREEN_CELL_H,
        0,
        0,
        canvas.width,
        canvas.height,
      );
  }

  dispose() {
    this.targets.clear();
    this.atlas.dispose();
  }
}
