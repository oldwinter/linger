import * as T from "three";
import { markSharedTexture, plane, texture } from "./geometry";
export const channels = [
  "build",
  "graph",
  "wave",
  "spectrum",
  "mail",
  "tiles",
  "brief",
  "orbit",
  "levels",
  "timeline",
  "pulse",
  "arcade",
] as const;

const DRAW_HZ = 2.5;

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
    const c = this.atlas.image.getContext("2d")!;
    channels.forEach((_, i) => {
      c.save();
      c.translate((i % 4) * 256, Math.floor(i / 4) * 144);
      c.fillStyle = ["#163258", "#34235e", "#17454b", "#2a2452"][i % 4]!;
      c.fillRect(0, 0, 256, 144);
      const accent = ["#86ffe5", "#ffad65", "#81c6ff", "#ff79bc"][i % 4]!;
      c.fillStyle = accent;
      c.fillRect(12, 12, 58, 6);
      for (let j = 0; j < 12; j++) {
        const s = Math.sin(time * 3 + j * 0.74 + i);
        c.fillStyle = j % 3 ? accent : "#fff3e1";
        if (i === 11) {
          c.fillRect(24 + j * 18, 52 + 28 * s, 11, 11);
          c.fillRect(90 + 56 * Math.cos(time), 120, 42, 6);
        } else if (i % 3 === 0)
          c.fillRect(12 + 18 * j, 92 - 31 * s, 11, 35 + 31 * s);
        else if (i % 3 === 1)
          c.fillRect(15 + 16 * (j % 3), 28 + 9 * j, 100 + 53 * s, 4);
        else {
          c.beginPath();
          c.arc(
            130 + Math.cos(j + time) * j * 8,
            78 + s * 45,
            4 + j / 2,
            0,
            6.29,
          );
          c.fill();
        }
      }
      c.restore();
    });
    this.atlas.needsUpdate = true;
    this.uploads++;
    return true;
  }

  peek(canvas: HTMLCanvasElement, index: number) {
    canvas
      .getContext("2d")
      ?.drawImage(
        this.atlas.image,
        (index % 4) * 256,
        Math.floor(index / 4) * 144,
        256,
        144,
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
