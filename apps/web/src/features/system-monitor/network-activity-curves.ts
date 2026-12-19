// Coordinates share the lane's 1000 x 164 viewBox. Generate the small set of
// reusable paths once, independent of request counts and the polling clock.
type Point = (t: number, strand: number) => readonly [number, number];

const { sin, cos, PI } = Math;
function trace(point: Point, strand: number) {
  return Array.from({ length: 49 }, (_, i) => {
    const [x, y] = point(i / 48, strand);
    return (i ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1);
  }).join("");
}

function ribbon(
  point: Point,
  direction: number,
  position: number,
  strands: number,
) {
  const guide = 0.64;
  const [x, y] = point(position, guide);
  const [x2, y2] = point(position + 0.01, guide);
  const angle = (Math.atan2(y2 - y, x2 - x) * 180) / PI;
  return {
    path: trace(point, guide),
    arrow: `translate(${x} ${y}) rotate(${angle + (direction < 0 ? 0 : 180)})`,
    // Compound paths keep the number of SVG elements constant.
    lines: Array.from({ length: strands }, (_, i) =>
      trace(point, -cos((PI * i) / (strands - 1))),
    ).join(""),
  };
}

function loop(direction: number) {
  return ribbon(
    (t, u) => {
      const z = direction > 0 ? t : 1 - t;
      const envelope = sin(PI * t) ** 1.65;
      const spread =
        0.56 +
        0.265 * cos(2.36 * PI * z + 1.92 * u - 0.45) +
        0.31 * u +
        0.17 * sin(5.9 * z + 1.8 * u);
      const wave =
        0.245 * sin(2 * PI * t - 0.8) + 0.085 * sin(4 * PI * t + 1.5 * u);
      return [120 + 380 * t, 75 * envelope * (direction * spread + wave)];
    },
    direction,
    direction < 0 ? 0.56 : 0.42,
    21,
  );
}

function crossing(direction: number, raised: boolean) {
  return ribbon(
    (t, u) => {
      // Rise into unused space beyond the local node. Delaying the bend keeps
      // the entire band clear of the previous lane's label, even at full width.
      const progress = Math.max(0, (t - 0.32) / 0.68);
      const rise = raised ? -164 * progress ** 2 * (3 - 2 * progress) : 0;
      const wave =
        0.34 * sin(2 * PI * t - 0.35) +
        0.38 * u * cos(1.75 * PI * t + 0.36) +
        0.22 * sin(2.8 * PI * t + u * 2.2);
      const spread = raised ? 13 + 25 * wave : 39 + 40 * wave;
      return [
        120 + 730 * t,
        rise + sin(PI * t) ** 1.65 * ((raised ? 15 : 0) + direction * spread),
      ];
    },
    direction,
    direction < 0 ? 0.52 : 0.8,
    12,
  );
}

function hop(direction: number) {
  return ribbon(
    (t) => [120 + 380 * t, direction * 7 * sin(PI * t)],
    direction,
    direction < 0 ? 0.58 : 0.42,
    0,
  );
}

export const curves = {
  local: { up: loop(-1), down: loop(1) },
  crossing: { up: crossing(-1, false), down: crossing(1, false) },
  raised: { up: crossing(-1, true), down: crossing(1, true) },
  hop: { up: hop(-1), down: hop(1) },
};

const arc = (t: number) => 648 + 32 * sin(PI * t);
export const boundaryCurve = trace((t) => [arc(t), 400 * t], 0);
export const ticks = Array.from({ length: 49 }, (_, i) => {
  const t = (i + 1) / 50;
  return `M${arc(t).toFixed(1)} ${400 * t}h${(i + 1) % 5 ? 4 : 10}`;
}).join("");
