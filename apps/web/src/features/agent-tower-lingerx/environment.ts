import * as T from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { Batch, disposeTree, randomSeries, surface } from "./geometry";
import { rise, type Plan } from "./plan";

export const themes = {
  loft: {
    sky: "#bad8ea",
    trim: "#3c4151",
    wall: "#af6151",
    oak: "#d79757",
    cloth: "#217779",
    metal: "#edaf59",
    green: "#47916b",
  },
  california: {
    sky: "#9fddf3",
    trim: "#486874",
    wall: "#f4debd",
    oak: "#efc386",
    cloth: "#ed8255",
    metal: "#fac76a",
    green: "#39a577",
  },
  minimal: {
    sky: "#dce1e3",
    trim: "#656664",
    wall: "#efe8da",
    oak: "#d9be99",
    cloth: "#768874",
    metal: "#cf9d6b",
    green: "#698875",
  },
  midnight: {
    sky: "#182441",
    trim: "#253253",
    wall: "#41446a",
    oak: "#a76b45",
    cloth: "#426aa6",
    metal: "#ffb75b",
    green: "#31847a",
  },
};
export type Theme = keyof typeof themes;
export type Palette = (typeof themes)[Theme];
export type Day = "morning" | "afternoon" | "dusk" | "night";
export type Season = "spring" | "summer" | "autumn" | "winter";
export function localTime(date: Date): Day {
  const h = date.getHours();
  return h < 6 || h >= 20
    ? "night"
    : h < 12
      ? "morning"
      : h < 17
        ? "afternoon"
        : "dusk";
}
export function localSeason(date: Date): Season {
  return (["winter", "spring", "summer", "autumn"] as const)[
    Math.floor(((date.getMonth() + 1) % 12) / 3)
  ]!;
}
export function gardenTree(
  b: Batch,
  x: number,
  z: number,
  h: number,
  p: Palette,
) {
  b.tube(x, h * 0.32, z, 0.08, h * 0.64, "#865038");
  for (let i = 0; i < 5; i++)
    b.ball(
      x + Math.cos(i * 5) * h * 0.14,
      h * (0.55 + i * 0.06),
      z + Math.sin(i * 5) * h * 0.14,
      h * 0.23,
      h * 0.25,
      h * 0.23,
      i % 2 ? p.green : "#69aa69",
    );
}
export function strings(
  b: Batch,
  left: number,
  right: number,
  z: number,
  y: number,
) {
  let previous = [left, y, z];
  for (let i = 1; i <= 16; i++) {
    const x = left + ((right - left) * i) / 16,
      h = y - 0.47 * Math.sin((Math.PI * i) / 16);
    b.rod(previous, [x, h, z], 0.018, "#28344a");
    b.ball(
      x,
      h - 0.07,
      z,
      0.075,
      0.098,
      0.075,
      i % 3 ? "#ffe9a9" : "#ffb05e",
      "light",
    );
    previous = [x, h, z];
  }
}
function trees(
  root: T.Group,
  b: Batch,
  plan: Plan,
  theme: Theme,
  season: Season,
) {
  const random = randomSeries(52);
  const pine = season === "winter" && theme !== "california";
  const geo = pine
    ? new T.ConeGeometry(1, 1.58, 10)
    : new T.IcosahedronGeometry(1, 1);
  const crown = new T.InstancedMesh(geo, new T.MeshLambertMaterial(), 240);
  const unit = new T.Object3D();
  let count = 0;
  const colors = {
    winter: ["#bddbd7", "#55948a", "#ebf6ff"],
    autumn: ["#d36b3e", "#ffb442", "#ae4143"],
    spring: ["#94c96f", "#ed9fb2", "#f8c9cb"],
    summer: ["#3e975b", "#77bd50", "#26836a"],
  }[season];
  for (let i = 0; i < 40; i++) {
    const x = (i % 2 ? 1 : -1) * (plan.width / 2 + 3.1 + random() * 6),
      z = (random() - 0.5) * (plan.depth + 19);
    const h = 2.1 + random() * (z < 0 ? 4.95 : 2.68);
    b.tube(
      x,
      h * 0.4,
      z,
      0.12,
      h * 0.8,
      i % 3 ? "#825c49" : "#e4decb",
      "matte",
      0.22,
    );
    for (let j = 0; j < 6; j++) {
      const angle = (j * Math.PI) / 3,
        palm = theme === "california";
      unit.position.set(
        x + Math.cos(angle) * h * (pine ? 0.03 : 0.17),
        h * (palm ? 0.9 : pine ? 0.44 + j * 0.105 : 0.55 + j * 0.064),
        z + Math.sin(angle) * h * (pine ? 0.03 : 0.17),
      );
      unit.scale.setScalar(h * (pine ? 0.31 - j * 0.039 : 0.23));
      if (palm) unit.scale.set(h * 0.28, h * 0.055, h * 0.11);
      unit.rotation.set(0, -angle, palm ? 0.42 : 0);
      unit.updateMatrix();
      crown.setMatrixAt(count, unit.matrix);
      crown.setColorAt(
        count++,
        new T.Color(
          pine
            ? [
                "#256963",
                "#abcfc9",
                "#2a8477",
                "#519e91",
                "#c6e4e0",
                "#f2fbff",
              ][j]
            : colors[(i + j) % 3],
        ),
      );
    }
  }
  crown.castShadow = false;
  crown.receiveShadow = true;
  root.add(crown);
}
function weather(root: T.Group, plan: Plan, season: Season) {
  const time = { value: 0 };
  if (season === "summer") return time;
  const bits = new T.InstancedMesh(
    new T.PlaneGeometry(0.1, 0.15),
    new T.ShaderMaterial({
      uniforms: {
        time,
        tint: {
          value: new T.Color(
            season === "winter"
              ? "#ffffff"
              : season === "spring"
                ? "#ff99bd"
                : "#ffad44",
          ),
        },
      },
      vertexShader: `uniform float time;
 void main(){
 vec3 p=instanceMatrix[3].xyz;
 p.y=mod(p.y-time*1.3,${(rise * plan.roof + 7).toFixed(1)})-3.;
 p.x+=.6*sin(p.y+p.z);p.z+=.6*cos(p.x+time);
 vec4 v=modelViewMatrix*vec4(p,1.);
 v.xy+=position.xy*vec2(cos(p.x+time*2.),1.);
 gl_Position=projectionMatrix*v;}`,
      fragmentShader:
        "uniform vec3 tint; void main(){gl_FragColor=vec4(tint,.84);}",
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

export function environment(
  root: T.Group,
  plan: Plan,
  theme: Theme,
  season: Season,
  night: boolean,
) {
  const p = themes[theme],
    random = randomSeries(737),
    b = new Batch(root);
  const w = plan.width / 2,
    d = plan.depth / 2;
  // Recessed courtyard leaves a clear sightline through the lower arcade.
  b.box(0, -0.42, -2, plan.width + 20, 0.7, plan.depth + 5, "#afa28f", 0.22);
  b.box(0, -0.2, -d - 4, plan.width + 20, 0.34, 5, "#61915e");
  b.box(0, -5.23, 0, 240, 0.6, 210, "#495265");
  // Lane dividers and two zebra crossings run along the sunken arcade.
  for (let lane = 0; lane < 3; lane++) {
    const z = d + 8 + lane * 9;
    for (let x = -25; x <= 25; x += 4)
      b.box(x, -4.91, z, 2.2, 0.025, 0.11, "#e3c48d");
    for (const side of [-1, 1])
      for (let k = 0; k < 9; k++)
        b.box(
          side * (w - 2),
          -4.91,
          z + k * 0.82 - 3.28,
          2.8,
          0.03,
          0.42,
          "#dedbd2",
        );
  }
  for (let side = -1; side <= 1; side += 2) {
    const x = side * (w + 6);
    b.box(x, -2.51, d + 4, 8, 5, 13, p.trim, 0.25);
    for (let j = 0; j < 6; j++) {
      b.box(
        x,
        -0.47 - j * 0.74,
        d + 10.51,
        7.84,
        0.15,
        0.09,
        j === 0 ? p.metal : "#695e54",
        0,
        j === 0 ? "light" : "matte",
      );
      b.box(
        x - side * 4,
        -0.47 - j * 0.74,
        d + 4,
        0.09,
        0.15,
        12.91,
        j === 0 ? p.metal : "#695e54",
        0,
        j === 0 ? "light" : "matte",
      );
    }
    b.box(x, -0.01, d + 4, 7.7, 0.18, 12.6, p.green, 0.15);
    for (let i = 0; i < 4; i++) {
      b.box(side * (w + 2 + i * 1.75), -2.43, d + 0.4, 1.75, 5, 2, "#bcaa93");
      for (let j = 0; j < 9; j++)
        b.box(
          side * (w + 10.5 + i * 0.56),
          -4.91,
          d + 2 + j * 4,
          0.3,
          0.03,
          1.95,
          "#e5dacb",
        );
    }
    b.box(x, 0.1, d + 5, 5, 0.18, 3.5, "#faf1db", 0.08);
    b.box(x, 0.21, d + 5, 4.6, 0.14, 3.1, "#44a9c8", 0.06, "brass");
    for (let i = 0; i < 22; i++)
      b.box(
        x + random() * 4 - 2,
        0.285,
        d + 3.6 + random() * 2.8,
        0.1 + random() * 0.6,
        0.012,
        0.025,
        "#adf4fa",
        0,
        "light",
      );
    for (let k = 0; k < 4; k++) {
      const z = -d + 3 * k;
      b.tube(x, 0.51, z, 0.08, 1, p.trim);
      b.tube(x, 1, z, 0.8, 0.12, p.oak);
      b.tube(x, 1.82, z, 0.04, 1.7, p.trim);
      b.tube(
        x,
        2.61,
        z,
        0.08,
        0.5,
        k % 2 ? "#ee8152" : "#fff1cf",
        "matte",
        1.23,
      );
      for (let j = -1; j <= 1; j += 2)
        b.box(x + j * 1.14, 0.44, z, 0.52, 0.8, 0.62, p.cloth, 0.11);
    }
    strings(b, x - 3.6, x + 3.6, d + 2, 3.6);
    for (let k = 0; k < 5; k++) {
      const z = -10 + k * 6;
      b.tube(x + side * 3, 1.67, z, 0.06, 3.5, p.trim);
      b.ball(x + side * 3, 3.45, z, 0.2, 0.27, 0.2, "#ffebae", "light");
      b.box(
        x + side * 7,
        -4.41,
        z,
        1.8,
        0.85,
        3.3,
        k % 2 ? p.cloth : "#e17b50",
        0.27,
      );
      b.box(x + side * 7, -3.86, z, 1.55, 0.76, 2.1, "#394963", 0.27);
    }
  }
  const foliageGroup = new T.Group();
  root.add(foliageGroup);
  const buildFoliage = (activeSeason: Season) => {
    for (const child of [...foliageGroup.children]) disposeTree(child);
    const treeBatch = new Batch(foliageGroup);
    trees(foliageGroup, treeBatch, plan, theme, activeSeason);
    treeBatch.finish();
  };
  buildFoliage(season);

  const skylineGroup = new T.Group();
  root.add(skylineGroup);
  let windowsMesh: T.Mesh<T.BufferGeometry, T.MeshBasicMaterial> | undefined;
  let skylineBuildings: T.Group | undefined;
  const skylinePositions: {
    x: number;
    z: number;
    h: number;
    s: number;
    antenna: boolean;
  }[] = [];
  const windowPlanes: T.BufferGeometry[] = [];
  for (let i = 0; i < 62; i++) {
    const angle = (i / 62) * Math.PI * 2;
    const distance = w + 19 + random() * 20;
    const x = Math.sin(angle) * distance,
      z = Math.cos(angle) * distance;
    const h = 3 + random() * Math.max(13, plan.roof * rise * 0.91);
    const s = 2.9 + random() * 4.2;
    if (z > 4) continue;
    skylinePositions.push({ x, z, h, s, antenna: i % 4 === 0 });
    const frontGeo = new T.PlaneGeometry(s * 0.93, h * 0.97);
    frontGeo.translate(x, h / 2 - 5, z + s * 0.5 + 0.03);
    windowPlanes.push(frontGeo);
    const faceGeo = new T.PlaneGeometry(s * 0.93, h * 0.97);
    faceGeo.rotateY(Math.PI / 2);
    faceGeo.translate(x - Math.sign(x) * (s * 0.5 + 0.03), h / 2 - 5, z);
    windowPlanes.push(faceGeo);
  }
  const buildSkylineShell = (isNight: boolean) => {
    if (skylineBuildings) disposeTree(skylineBuildings);
    skylineBuildings = new T.Group();
    skylineGroup.add(skylineBuildings);
    const sb = new Batch(skylineBuildings);
    for (const item of skylinePositions) {
      sb.box(
        item.x,
        item.h / 2 - 5,
        item.z,
        item.s,
        item.h,
        item.s,
        isNight ? "#202c4b" : "#93a4b5",
      );
      sb.box(
        item.x,
        item.h - 4.5,
        item.z,
        item.s * 0.72,
        1.2,
        item.s * 0.72,
        isNight ? "#1a2340" : "#8696a9",
      );
      if (item.antenna) {
        sb.tube(item.x, item.h - 3, item.z, 0.043, 3, p.trim);
        sb.ball(
          item.x,
          item.h - 1.5,
          item.z,
          0.1,
          0.1,
          0.1,
          "#ff6957",
          "light",
        );
      }
    }
    sb.finish();
  };
  buildSkylineShell(night);

  if (windowPlanes.length) {
    const mergedWindows = mergeGeometries(windowPlanes);
    for (const geo of windowPlanes) geo.dispose();
    const skyline = surface("windows", night ? "#192339" : "#60768b", night);
    windowsMesh = new T.Mesh(
      mergedWindows,
      new T.MeshBasicMaterial({
        map: skyline,
        side: T.DoubleSide,
        toneMapped: false,
      }),
    );
    windowsMesh.receiveShadow = false;
    skylineGroup.add(windowsMesh);
  }
  b.finish();

  const weatherGroup = new T.Group();
  root.add(weatherGroup);
  let weatherUniform = weather(weatherGroup, plan, season);
  let currentNight = night;
  let currentSeason = season;

  return {
    get value() {
      return weatherUniform.value;
    },
    set value(v: number) {
      weatherUniform.value = v;
    },
    setNight(nextNight: boolean) {
      if (nextNight === currentNight) return;
      currentNight = nextNight;
      buildSkylineShell(nextNight);
      if (windowsMesh) {
        const prevMap = windowsMesh.material.map;
        windowsMesh.material.map = surface(
          "windows",
          nextNight ? "#192339" : "#60768b",
          nextNight,
        );
        windowsMesh.material.needsUpdate = true;
        prevMap?.dispose();
      }
    },
    setSeason(nextSeason: Season) {
      if (nextSeason === currentSeason) return;
      currentSeason = nextSeason;
      buildFoliage(nextSeason);
      const prevTime = weatherUniform.value;
      for (const child of [...weatherGroup.children]) disposeTree(child);
      weatherUniform = weather(weatherGroup, plan, nextSeason);
      weatherUniform.value = prevTime;
    },
  };
}
