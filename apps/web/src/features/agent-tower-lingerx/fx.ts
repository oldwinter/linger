import * as T from "three";
import coffee from "./assets/treats/treat-coffee.webp?url";
import pizza from "./assets/treats/treat-pizza.webp?url";
import vinyl from "./assets/treats/treat-vinyl.webp?url";
import whip from "./assets/treats/treat-whip.webp?url";
import boss from "./assets/treats/treat-boss-key.webp?url";
import confetti from "./assets/treats/treat-confetti.webp?url";
import { texture } from "./geometry";
export const perks = { coffee, pizza, confetti, vinyl, whip, boss };
export type Perk = keyof typeof perks;
export class Effects {
  private bits = new T.InstancedMesh(
    new T.BoxGeometry(0.13, 0.047, 0.19),
    new T.MeshBasicMaterial({ toneMapped: false }),
    390,
  );
  private sprites: T.Sprite[] = [];
  private symbol = texture(128, 128, (c) => {
    c.font = "bold 100px sans-serif";
    c.fillStyle = "#ffbd4a";
    c.fillText("♫", 10, 97);
  });
  private images = new Map<Perk, T.Texture>();
  private unit = new T.Object3D();
  private scratchOffset = new T.Vector3();
  current: Perk | null = null;
  target: string | null = null;
  private elapsed = 0;
  private expiry?: number;
  constructor(
    private root: T.Group,
    private invalidate: () => void,
  ) {
    this.bits.frustumCulled = false;
    this.bits.visible = false;
    for (let i = 0; i < this.bits.count; i++)
      this.bits.setColorAt(
        i,
        new T.Color(
          ["#ff7849", "#49ffdd", "#ffe65c", "#8583ff", "#ff93cf"][i % 5],
        ),
      );
    root.add(this.bits);
  }
  start(kind: Perk, target: string | null) {
    this.elapsed = 0;
    this.current = kind;
    this.target = target;
    window.clearTimeout(this.expiry);
    this.expiry = undefined;
    if (kind !== "confetti" && kind !== "vinyl" && !this.images.has(kind)) {
      const map = new T.TextureLoader().load(perks[kind], this.invalidate);
      map.colorSpace = T.SRGBColorSpace;
      this.images.set(kind, map);
    }
  }
  tick(
    dt: number,
    people: Iterable<{ group: T.Group; slot: { key: string } }>,
    reduce: boolean,
  ) {
    this.elapsed += dt;
    if (this.elapsed > 5) this.current = null;
    const active = this.current;
    this.bits.visible = false;
    for (const sprite of this.sprites) sprite.visible = false;
    if (!active) return;
    // Animated effects use scene time. Only a parked frame needs a wake-up.
    if (reduce && this.expiry === undefined) {
      this.expiry = window.setTimeout(
        () => {
          this.current = null;
          this.invalidate();
        },
        (5 - this.elapsed) * 1000,
      );
    }
    const all = [...people].filter(
      (p) => p.group.visible && (!this.target || p.slot.key === this.target),
    );
    if (!all.length) return;
    const t = reduce ? 1.6 : this.elapsed;
    if (active === "confetti") {
      this.bits.visible = true;
      for (let i = 0; i < this.bits.count; i++) {
        const a = all[i % all.length]!.group.position,
          x = Math.sin(i * 993) * 2.77,
          z = Math.cos(i * 92) * 1.8;
        const h = Math.max(0.09, 4.24 - ((t * (0.86 + (i % 7) * 0.13)) % 6));
        this.unit.position.set(a.x + x + 0.31 * Math.sin(h), a.y + h, a.z + z);
        this.unit.rotation.set(h * 2, i + h * 3, i);
        this.unit.updateMatrix();
        this.bits.setMatrixAt(i, this.unit.matrix);
      }
      this.bits.instanceMatrix.needsUpdate = true;
      return;
    }
    all.forEach((p, i) => {
      let sprite = this.sprites[i];
      if (!sprite) {
        sprite = new T.Sprite(
          new T.SpriteMaterial({
            transparent: true,
            depthWrite: false,
            toneMapped: false,
          }),
        );
        this.root.add(sprite);
        this.sprites.push(sprite);
      }
      sprite.visible = true;
      sprite.material.map =
        active === "vinyl" ? this.symbol : this.images.get(active)!;
      sprite.position
        .copy(p.group.position)
        .add(
          this.scratchOffset.set(0.76, 2.4 + 0.44 * Math.sin(i + t * 2), 0.55),
        );
      sprite.scale.setScalar(1.09);
      sprite.material.rotation = 0.2 * Math.sin(t * 4);
    });
  }
  dispose() {
    window.clearTimeout(this.expiry);
    for (const map of this.images.values()) map.dispose();
    this.symbol.dispose();
  }
}
