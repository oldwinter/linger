// Pocket Ensemble R4. Onsets are measured in seconds on the approved stereo mix.
// The crank makes twelve turns per performance, with a dwell at both ends.
/** @param {number} x */
export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const stroke = [3.5375, 3.8825, 4.2175, 4.5625],
  jam = [6.3475, 6.68, 7.055, 7.3925, 7.77, 8.13, 8.46, 8.835, 9.1675],
  bells = [1.405, 2.1075, 2.445],
  plucks = [4.935, 5.2925];
const keys = [
  [0, 0],
  [0.18, 0],
  [0.79, 0.37],
  [1.18, 0.625],
  [bells[0], 0.75],
  [1.59, 0.823],
  [bells[1], 1.75],
  [bells[2], 2.25],
  [3.05, 3.11],
  ...stroke.map((t, i) => [t, 3.75 + i * 0.5]),
  [4.935, 5.75],
  [5.2925, 6.25],
  [5.83, 6.64],
  ...jam.map((t, i) => [t, 7.25 + i * 0.5]),
  [9.8225, 11.54],
  [10.2625, 11.79],
  [10.94, 12],
  [12, 12],
];
// Piecewise monotonic cubic interpolation with zero velocity on holds.
/** @param {number} t @param {number[][]} k @returns {number[]} */
export function sample(t, k) {
  let j = Math.max(
    1,
    k.findIndex((x) => x[0] >= t),
  );
  if (t >= k.at(-1)[0]) return k.at(-1).slice(1);
  let i = j - 1,
    h = k[j][0] - k[i][0],
    u = clamp((t - k[i][0]) / h);
  return k[j].slice(1).map((y, n) => {
    n++;
    let slope = (a) => (k[a + 1][n] - k[a][n]) / (k[a + 1][0] - k[a][0]);
    function tangent(a) {
      if (!a || a === k.length - 1) return 0;
      let l = slope(a - 1),
        r = slope(a);
      return l * r <= 0 ? 0 : (2 * l * r) / (l + r);
    }
    return (
      k[i][n] +
      (y - k[i][n]) * u * u * (3 - 2 * u) +
      u * (1 - u) * h * ((1 - u) * tangent(i) - u * tangent(j))
    );
  });
}
/** @param {number} time @returns {number} */
export const turns = (time) => sample(time, keys)[0];
/** @param {number} s @returns {number} */
export function fromTurns(s) {
  if (Math.min(s, 12 - s) < 0.000001) return 0;
  let a = 0.18,
    b = 10.94;
  for (let i = 0; i < 34; i++) {
    let t = (a + b) * 0.5;
    if (turns(t) < s) a = t;
    else b = t;
  }
  return (a + b) * 0.5;
}
/** @param {number} t @param {number} l @param {number} h */
export function fade(t, l, h) {
  let v = clamp((t - l) / (h - l));
  return v * v * (3 - 2 * v);
}
