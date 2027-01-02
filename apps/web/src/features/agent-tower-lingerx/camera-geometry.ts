export interface Point2D {
  x: number;
  y: number;
}

export const BOX_EDGES: readonly (readonly [number, number])[] = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

function cross2D(o: Point2D, a: Point2D, b: Point2D) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

const comparePoints2D = (a: Point2D, b: Point2D) => a.x - b.x || a.y - b.y;

/**
 * Build the 2D convex hull of `points[0..pointCount-1]` into `hull` and return
 * the hull vertex count, with zero heap allocations.
 */
export function buildConvexHull2D(
  points: Point2D[],
  pointCount: number,
  hull: Point2D[],
): number {
  if (pointCount <= 1) {
    if (pointCount === 1) hull[0] = points[0]!;
    return pointCount;
  }
  // In-place insertion sort on `points[0..pointCount-1]` (at most 12 vertices)
  // so we never slice or allocate comparator arrays.
  for (let i = 1; i < pointCount; i++) {
    const key = points[i]!;
    let j = i - 1;
    while (j >= 0 && comparePoints2D(points[j]!, key) > 0) {
      points[j + 1] = points[j]!;
      j--;
    }
    points[j + 1] = key;
  }
  let k = 0;
  for (let i = 0; i < pointCount; i++) {
    const p = points[i]!;
    while (k >= 2 && cross2D(hull[k - 2]!, hull[k - 1]!, p) <= 1e-9) k--;
    hull[k++] = p;
  }
  const lower = k + 1;
  for (let i = pointCount - 2; i >= 0; i--) {
    const p = points[i]!;
    while (k >= lower && cross2D(hull[k - 2]!, hull[k - 1]!, p) <= 1e-9) k--;
    hull[k++] = p;
  }
  return k > 1 ? k - 1 : k;
}

/**
 * Sutherland-Hodgman clip of a 2D convex polygon `input[0..inCount-1]` against
 * a single axis-aligned half-plane, writing into `output` with zero allocations.
 */
function clipPolygonHalfPlane(
  input: Point2D[],
  inCount: number,
  output: Point2D[],
  axis: 0 | 1,
  limit: number,
  keepGreater: boolean,
): number {
  if (inCount === 0) return 0;
  let outCount = 0;
  let prev = input[inCount - 1]!;
  let prevVal = axis === 0 ? prev.x : prev.y;
  let prevIn = keepGreater ? prevVal >= limit : prevVal <= limit;
  for (let i = 0; i < inCount; i++) {
    const curr = input[i]!;
    const currVal = axis === 0 ? curr.x : curr.y;
    const currIn = keepGreater ? currVal >= limit : currVal <= limit;
    if (currIn !== prevIn) {
      const denom = currVal - prevVal;
      const t = Math.abs(denom) > 1e-12 ? (limit - prevVal) / denom : 0;
      const dst = output[outCount++]!;
      dst.x = prev.x + (curr.x - prev.x) * t;
      dst.y = prev.y + (curr.y - prev.y) * t;
    }
    if (currIn) {
      const dst = output[outCount++]!;
      dst.x = curr.x;
      dst.y = curr.y;
    }
    prev = curr;
    prevVal = currVal;
    prevIn = currIn;
  }
  return outCount;
}

/**
 * Return true iff the 2D convex polygon `poly[0..count-1]` intersects the
 * axis-aligned square `[-limit, +limit] x [-limit, +limit]` (including full
 * containment when zoomed into a focused room). Zero heap allocations.
 */
export function convexPolygonIntersectsBox(
  poly: Point2D[],
  count: number,
  limit: number,
  bufA: Point2D[],
  bufB: Point2D[],
): boolean {
  if (count === 0) return false;
  for (let i = 0; i < count; i++) {
    const src = poly[i]!;
    const dst = bufA[i]!;
    dst.x = src.x;
    dst.y = src.y;
  }
  let n = clipPolygonHalfPlane(bufA, count, bufB, 0, -limit, true);
  if (n === 0) return false;
  n = clipPolygonHalfPlane(bufB, n, bufA, 0, limit, false);
  if (n === 0) return false;
  n = clipPolygonHalfPlane(bufA, n, bufB, 1, -limit, true);
  if (n === 0) return false;
  n = clipPolygonHalfPlane(bufB, n, bufA, 1, limit, false);
  return n > 0;
}
