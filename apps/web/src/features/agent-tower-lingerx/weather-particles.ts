import * as T from "three";
import { randomSeries } from "./geometry";
import { rise, type Plan } from "./plan";

export type WeatherSeason = "spring" | "summer" | "autumn" | "winter";

/**
 * Builds the soft, radial-feathered seasonal particle field (`snow`, `petals`,
 * `leaves`) around the 3D Agent Tower with distance fade and gentle sway.
 */
export function buildWeatherParticles(
  root: T.Group,
  plan: Plan,
  season: WeatherSeason,
) {
  const time = { value: 0 };
  if (season === "summer") return time;
  const mode = season === "winter" ? 0 : season === "spring" ? 1 : 2;
  const fallSpeed = season === "winter" ? 0.92 : 1.18;
  const bits = new T.InstancedMesh(
    new T.PlaneGeometry(0.24, 0.24),
    new T.ShaderMaterial({
      uniforms: {
        time,
        mode: { value: mode },
        tint: {
          value: new T.Color(
            season === "winter"
              ? "#eef6ff"
              : season === "spring"
                ? "#f8b4cd"
                : "#f2a452",
          ),
        },
      },
      vertexShader: `uniform float time;
varying vec2 vUv;
varying float vAlpha;
void main(){
  vUv = uv;
  vec3 p = instanceMatrix[3].xyz;
  float seed = fract(sin(dot(p.xz, vec2(12.9898, 78.233))) * 43758.5453);
  float scale = mix(0.52, 1.12, seed);
  p.y = mod(p.y - time * ${fallSpeed.toFixed(2)} * mix(0.75, 1.2, seed), ${(rise * plan.roof + 7).toFixed(1)}) - 3.;
  p.x += 0.65 * sin(p.y * 0.7 + p.z + seed * 6.2831);
  p.z += 0.55 * cos(p.x * 0.6 + time * 0.8 + seed * 6.2831);
  vec4 v = modelViewMatrix * vec4(p, 1.);
  float distFade = 1.0 - smoothstep(42.0, 96.0, -v.z);
  float nearFade = smoothstep(5.0, 14.0, -v.z);
  vAlpha = distFade * nearFade * mix(0.45, 0.82, seed);
  float sway = mix(0.72, 1.0, 0.5 + 0.5 * cos(p.x + time * 1.6 + seed * 6.2831));
  v.xy += position.xy * scale * vec2(sway, 1.0);
  gl_Position = projectionMatrix * v;
}`,
      fragmentShader: `uniform vec3 tint;
uniform float mode;
varying vec2 vUv;
varying float vAlpha;
void main(){
  vec2 centered = (vUv - 0.5) * 2.0;
  float shape;
  if (mode < 0.5) {
    float r = length(centered);
    float core = 1.0 - smoothstep(0.16, 0.86, r);
    float halo = (1.0 - smoothstep(0.0, 1.0, r)) * 0.34;
    shape = core * 0.74 + halo;
  } else if (mode < 1.5) {
    vec2 petal = vec2(centered.x * 1.25, centered.y * 0.92);
    shape = 1.0 - smoothstep(0.32, 0.95, length(petal));
  } else {
    vec2 leaf = vec2(centered.x * 1.45, centered.y * 0.85);
    shape = 1.0 - smoothstep(0.28, 0.92, length(leaf));
  }
  float alpha = shape * vAlpha;
  if (alpha < 0.015) discard;
  gl_FragColor = vec4(tint, alpha);
}`,
      transparent: true,
      side: T.DoubleSide,
      depthWrite: false,
    }),
    360,
  );
  const random = randomSeries(903);
  for (let i = 0; i < bits.count; i++) {
    const x = (i % 2 ? 1 : -1) * (plan.width / 2 + 3 + random() * 13);
    bits.setMatrixAt(
      i,
      new T.Matrix4().makeTranslation(
        x,
        random() * (rise * plan.roof + 7),
        random() * 40 - 20,
      ),
    );
  }
  bits.frustumCulled = false;
  root.add(bits);
  return time;
}
