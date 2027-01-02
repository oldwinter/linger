import * as T from "three";
import type { Detail } from "../../camera";

// Reuse the tower's one shadow map. A compact frustum preserves the strings,
// the hinge teeth and shadows under the feet without a second shadow pass.
export class Lighting {
  private lamps = new T.Group();
  private gold = new T.PointLight("#ffca91", 0, 0.01);
  private rim = new T.PointLight("#a2d5ff", 0, 0.01);
  private bounce = new T.PointLight("#ffefdb", 0, 0.01);
  private kind?: Detail["kind"];
  private extent = 0;
  constructor(
    scene: T.Scene,
    private sun: T.DirectionalLight,
  ) {
    // Keep all 3 point lights permanently visible with zero intensity outside
    // closeups so NUM_POINT_LIGHTS never changes and Three.js never triggers
    // synchronous shader recompilation on the first desk or cabinet closeup.
    this.lamps.visible = true;
    this.bounce.visible = true;
    this.lamps.add(this.gold, this.rim, this.bounce);
    scene.add(this.lamps);
  }
  aim(extent: number, detail?: Detail) {
    if (
      this.extent === extent &&
      detail?.kind === this.kind &&
      (!detail || detail.center.equals(this.sun.target.position))
    )
      return false;
    this.extent = extent;
    this.kind = detail?.kind;
    const cabinet = this.kind === "cabinet";
    this.lamps.visible = true;
    this.bounce.visible = true;
    const sun = this.sun;
    if (detail) {
      const center = detail.center;
      sun.target.position.copy(center);
      sun.position.set(-5, 10, 6).add(center);
      this.lamps.position.copy(center);
      this.bounce.position.set(0.7, 0.17, 1.32);
      this.bounce.intensity = cabinet ? 0.58 : 0;
      this.bounce.distance = cabinet ? 2.55 : 0.01;
      if (cabinet) {
        this.gold.position.set(-0.57, 1.2, 1.28);
        this.gold.intensity = 1.21;
        this.gold.distance = 3.6;
        this.rim.position.set(1.53, 1.36, -0.68);
        this.rim.intensity = 1.82;
      } else {
        this.gold.position.set(-0.8, -0.03, 0.58);
        this.gold.intensity = 0.084;
        this.gold.distance = 1.21;
        this.rim.position.set(1.42, 0.68, -0.71);
        this.rim.intensity = 0.51;
      }
      this.rim.distance = 3;
    } else {
      sun.target.position.set(0, 0, 0);
      sun.position.set(-extent * 0.77, extent * 1.7, extent);
      this.gold.intensity = 0;
      this.gold.distance = 0.01;
      this.rim.intensity = 0;
      this.rim.distance = 0.01;
      this.bounce.intensity = 0;
      this.bounce.distance = 0.01;
    }
    const r = detail ? (cabinet ? 2.9 : 2.5) : extent;
    const shadow = sun.shadow;
    shadow.bias = detail ? -0.000035 : -0.00026;
    shadow.normalBias = detail ? 0.0018 : 0.025;
    shadow.radius = detail ? 3 : 1;
    Object.assign(shadow.camera, {
      left: -r,
      right: r,
      top: r,
      bottom: -r,
      far: detail ? 28 : extent * 5,
    });
    shadow.camera.updateProjectionMatrix();
    return true;
  }
}
