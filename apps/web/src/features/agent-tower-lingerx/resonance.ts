import * as T from "three";

// The two open tubes share a quadratic centerline. Only moved endpoints
// or a change of shoulder in a focused Room invalidates their buffers.
export class Resonance extends T.Group {
  private start = new T.Vector3(Infinity, 0, 0);
  private end = new T.Vector3();
  private curve = new T.QuadraticBezierCurve3();
  private point = new T.Vector3();
  private normal = new T.Vector3();
  private binormal = new T.Vector3();
  private tangent = new T.Vector3();
  private shoulder = new T.Vector3();
  private tubes = [0.034, 0.12].map((radius) => {
    const geometry = new T.CylinderGeometry(radius, radius, 1, 6, 28, true);
    const mesh = new T.Mesh(
      geometry,
      new T.MeshBasicMaterial({
        color: "#7effef",
        transparent: true,
        opacity: radius < 0.1 ? 0.95 : 0.21,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    mesh.frustumCulled = false;
    this.add(mesh);
    return {
      radius,
      positions: (
        geometry.getAttribute("position") as T.BufferAttribute
      ).setUsage(T.DynamicDrawUsage),
    };
  });
  update(a: T.Vector3, b: T.Vector3, room?: T.Camera) {
    const right = this.normal;
    if (room) right.setFromMatrixColumn(room.matrixWorld, 0);
    else right.setScalar(0);
    if (
      a.equals(this.start) &&
      b.equals(this.end) &&
      right.distanceToSquared(this.shoulder) < 1e-6
    )
      return;
    this.shoulder.copy(right);
    this.start.copy(a);
    this.end.copy(b);
    const edge = a.x > 0 ? 1 : -1;
    const { v0, v1, v2 } = this.curve;
    // Choose the shoulders that face each other in the current projection.
    // For stacked seats, bend around both faces on the same side instead.
    const span = this.tangent.subVectors(b, a).dot(right);
    const across = Math.abs(span) > 2.3;
    const side = across ? Math.sign(span) : edge;
    v0.set(a.x, a.y + 1.55, a.z);
    v2.set(b.x, b.y + 1.55, b.z);
    if (room) {
      v0.addScaledVector(right, side * 1.02);
      v2.addScaledVector(right, (across ? -side : side) * 1.02);
    } else {
      v0.x += edge * 0.74;
      v2.x += edge * 0.74;
    }
    v1.lerpVectors(v0, v2, 0.5);
    if (room) {
      if (!across) v1.addScaledVector(right, side * 2.7);
      else if (Math.abs(a.y - b.y) <= 2) v1.y += 2.33;
    } else {
      if (Math.abs(a.y - b.y) > 2) v1.x += edge * 2.7;
      else v1.y += 2.33;
      v1.z += 2;
    }
    const { point, normal, binormal, tangent } = this;
    for (let i = 0; i <= 28; i++) {
      const t = i / 28;
      this.curve.getPoint(t, point);
      tangent
        .subVectors(v1, v0)
        .multiplyScalar(1 - t)
        .addScaledVector(normal.subVectors(v2, v1), t)
        .normalize();
      normal.set(-tangent.y, tangent.x, 0);
      if (normal.lengthSq() < 0.0001) normal.set(1, 0, 0);
      normal.normalize();
      binormal.crossVectors(tangent, normal);
      for (let j = 0; j <= 6; j++) {
        const x = Math.cos((j * Math.PI) / 3),
          y = Math.sin((j * Math.PI) / 3);
        for (const { radius, positions } of this.tubes)
          positions.setXYZ(
            i * 7 + j,
            point.x + radius * (x * normal.x + y * binormal.x),
            point.y + radius * (x * normal.y + y * binormal.y),
            point.z + radius * (x * normal.z + y * binormal.z),
          );
      }
    }
    for (const { positions } of this.tubes) positions.needsUpdate = true;
  }
}
