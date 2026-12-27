import * as T from "three";
import type { Season } from "../../environment";
import { disposeTree, randomSeries, texture } from "../../geometry";
import { bells, fade, jam, plucks, stroke } from "./score.js";
import type { Accent } from "./transport";

const palettes = {
  spring: {
    sky: [1.4, 0.24, 0.34],
    edge: 0xff9582,
    lamp: 0xff573e,
    paper: 0xffb2ba,
  },
  summer: {
    sky: [0.087, 0.48, 0.66],
    edge: 0x7bfcf4,
    lamp: 0x78ffe7,
    paper: 0xeaff80,
  },
  autumn: {
    sky: [0.52, 0.27, 0.55],
    edge: 0xffaf47,
    lamp: 0xffac43,
    paper: 0xe36314,
  },
  winter: {
    sky: [0.19, 0.31, 0.99],
    edge: 0xc7e5ff,
    lamp: 0xc4edff,
    paper: 0xf2ffff,
  },
} as const;

// Derive every cue from the same clock as the cams. No timers or particle
// integration: retracing a gesture must also undo every light and paper fold.
export function festivalCues(time: number, reduced: boolean, accent?: Accent) {
  const t = reduced ? 0 : time;
  const pulse = (at: number, tail = 0.42) =>
    fade(t, at - 0.045, at + 0.02) * (1 - fade(t, at + 0.02, at + tail));
  const response = (times: number[]) =>
    Math.max(...times.map((at) => pulse(at)));
  const chorus = response(jam);
  const bow = fade(t, 9.77, 10.32) * (1 - fade(t, 10.44, 10.94));
  const lights = [response(plucks), response(stroke), response(bells)].map(
    (level, i) =>
      Math.max(
        level,
        chorus * 0.72,
        bow,
        !reduced && accent?.actor === i ? accent.value : 0,
      ),
  );
  const pearls = stroke.map((at) =>
    Math.max(
      pulse(at),
      0.48 * fade(t, at - 0.04, at) * (1 - fade(t, 4.7, 4.94)),
    ),
  );
  const chase = (u: number) =>
    Math.max(
      ...plucks.map((at, i) => pulse(at + (i ? 1 - u : u) * 0.32, 0.21)),
    );
  return { t, lights, bow, pearls, chase, chorus };
}

type Cues = ReturnType<typeof festivalCues>;
function ornament(season: Season) {
  const s = new T.Shape();
  if (season === "spring") {
    s.moveTo(0, -1);
    s.bezierCurveTo(-1.4, 0.13, -0.54, 1.55, 0, 0.75);
    s.bezierCurveTo(0.54, 1.55, 1.4, 0.13, 0, -1);
  } else if (season === "autumn") {
    s.moveTo(0, -1.2);
    for (const sign of [-1, 1]) {
      const half = [
        [0.09, -0.48],
        [0.68, -0.55],
        [0.54, -0.29],
        [1, 0.09],
        [0.52, 0.11],
        [0.57, 0.55],
        [0.23, 0.38],
        [0, 1.19],
      ];
      if (sign === 1) half.reverse();
      for (const [x, y] of half) s.lineTo(sign * x!, y!);
    }
    s.lineTo(0, -1.2);
  } else {
    const n = season === "winter" ? 6 : 4;
    for (let i = 0; i < 2 * n; i++) {
      const a = (i * Math.PI) / n,
        r = i % 2 ? 0.34 : 1;
      if (i === 0) s.moveTo(0, 1);
      else s.lineTo(Math.sin(a) * r, Math.cos(a) * r);
    }
  }
  s.closePath();
  const geometry = new T.ExtrudeGeometry(s, {
    depth: 0.075,
    bevelSegments: 2,
    bevelSize: 0.034,
    bevelThickness: 0.035,
    curveSegments: 8,
  });
  // A crease through the centre catches light from the rim as each piece spins.
  const p = geometry.getAttribute("position");
  for (let i = 0; i < p.count; i++)
    p.setZ(i, p.getZ(i) + 0.33 * Math.abs(p.getX(i)));
  geometry.computeVertexNormals();
  return geometry;
}

function decorate(scene: T.Scene, season: Season) {
  const palette = palettes[season];
  const group = new T.Group();
  scene.add(group);
  const metal = new T.MeshStandardMaterial({
    color: 0xe2a750,
    metalness: 0.8,
    roughness: 0.31,
  });
  const sphere = new T.SphereGeometry(1, 24, 16);
  const brassRing = new T.TorusGeometry(1, 0.14, 8, 28);
  const halo = texture(96, 96, (c) => {
    const g = c.createRadialGradient(48, 48, 0, 48, 48, 48);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.26, "rgba(255,255,255,.27)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    c.fillStyle = g;
    c.fillRect(0, 0, 96, 96);
  });
  function glow(parent: T.Object3D, color: number, r: number) {
    const sprite = new T.Sprite(
      new T.SpriteMaterial({
        map: halo,
        color,
        blending: T.AdditiveBlending,
        depthWrite: false,
      }),
    );
    sprite.scale.setScalar(r);
    parent.add(sprite);
    return sprite;
  }
  function lamp(p: T.Vector3, color: number, r: number, glass = color) {
    const light = new T.Mesh(
      sphere,
      new T.MeshStandardMaterial({
        color: glass,
        emissive: color,
        roughness: 0.29,
      }),
    );
    light.position.copy(p);
    light.scale.setScalar(r);
    group.add(light);
    const aura = glow(light, color, 10);
    return (level: number) => {
      light.material.emissiveIntensity = level * 2.9;
      aura.material.opacity = level * 0.56;
    };
  }
  const pearls = stroke.map((_, i) => {
    const p = new T.Vector3((i - 1.5) * 7.1, 33, 29.53);
    const rim = new T.Mesh(brassRing, metal);
    rim.position.copy(p);
    rim.scale.setScalar(1.18);
    group.add(rim);
    return lamp(p, 0xffbd55, 1.07, 0x472316);
  });
  // Hang the garland well behind the performers. The full moon and coloured
  // ornaments stay on the far side of the silhouettes, including during solos.
  const cable = (u: number) =>
    new T.Vector3(
      u * 310 - 174,
      // Leave the tuning pegs silhouetted on both sweeps of the pick.
      105 -
        30 * Math.sin(u * Math.PI) ** 2 +
        5 * Math.cos(4 * Math.PI * u) +
        12 * Math.exp(-(((u - 0.426) / 0.154) ** 2)),
      -59,
    );
  const curve = new T.CatmullRomCurve3(
    Array.from({ length: 49 }, (_, i) => cable(i / 48)),
  );
  group.add(new T.Mesh(new T.TubeGeometry(curve, 96, 0.36, 7, false), metal));
  const strand = Array.from({ length: 37 }, (_, i) => {
    const u = i / 36,
      p = cable(u);
    p.y -= 1.75;
    const cap = new T.Mesh(sphere, metal);
    cap.position.copy(p);
    cap.position.y += 1.38;
    cap.scale.set(0.83, 1, 0.83);
    group.add(cap);
    return lamp(
      p,
      i % 3 === 0 ? 0xffcc78 : palette.lamp,
      i % 3 === 0 ? 1.72 : 1.18,
    );
  });
  const hanging: T.Group[] = [];
  const shape = ornament(season);
  const paper = new T.MeshStandardMaterial({
    color: palette.paper,
    emissive: palette.paper,
    emissiveIntensity: 0.24,
    metalness: 0.17,
    roughness: 0.49,
  });
  for (const u of [0.22, 0.31, 0.55, 0.72, 0.83]) {
    const pendant = new T.Group();
    pendant.position.copy(cable(u));
    group.add(pendant);
    hanging.push(pendant);
    const wire = new T.Mesh(new T.CylinderGeometry(0.19, 0.19, 11, 6), metal);
    wire.position.y = -5.5;
    pendant.add(wire);
    const charm = new T.Group();
    charm.position.y = -13;
    pendant.add(charm);
    if (season === "spring") {
      const shade = new T.Mesh(
        sphere,
        new T.MeshStandardMaterial({
          color: 0xc71919,
          emissive: 0xff370b,
          emissiveIntensity: 0.64,
        }),
      );
      shade.scale.set(5.05, 5.73, 5.05);
      charm.add(shade);
      for (const h of [-5, -3.7, 0, 3.7, 5]) {
        const hoop = new T.Mesh(brassRing, metal);
        hoop.rotation.x = Math.PI / 2;
        const r = 5.06 * Math.sqrt(1 - (h / 5.73) ** 2);
        hoop.scale.set(r, r, h === 0 ? 0.33 : 1.1);
        hoop.position.y = h;
        charm.add(hoop);
      }
      const drop = new T.Mesh(new T.CylinderGeometry(0.46, 1, 5, 10), metal);
      drop.position.y = -7.7;
      charm.add(drop);
      glow(charm, 0xff592a, 28).material.opacity = 0.52;
    } else if (season === "summer") {
      const glass = new T.Mesh(
        new T.SphereGeometry(4, 24, 16, 0, Math.PI * 2, 0, 2),
        new T.MeshPhysicalMaterial({
          color: 0x91fff7,
          transparent: true,
          opacity: 0.47,
          side: T.DoubleSide,
          roughness: 0.15,
          depthWrite: false,
        }),
      );
      charm.add(glass);
      const strip = new T.Mesh(new T.BoxGeometry(2.6, 8, 0.18), paper);
      strip.position.y = -7.2;
      strip.rotation.y = 0.42;
      charm.add(strip);
      const clapper = new T.Mesh(sphere, metal);
      clapper.scale.setScalar(1.19);
      clapper.position.y = -2.64;
      charm.add(clapper);
      glow(charm, 0x5dffef, 18).material.opacity = 0.6;
    } else {
      const star = new T.Mesh(shape, paper);
      star.scale.setScalar(4.7);
      charm.add(star);
      glow(charm, palette.lamp, 21).material.opacity = 0.51;
    }
  }
  if (season === "autumn") {
    const moon = new T.Mesh(
      new T.SphereGeometry(1, 64, 48),
      new T.ShaderMaterial({
        vertexShader: `varying vec3 surface;
        void main(){surface=position;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
        fragmentShader: `varying vec3 surface;
        void main(){
          vec3 n=normalize(surface);
          float silk=sin(47.*n.y+sin(n.x*7.))*sin(n.y*132.);
          float light=.5+.5*dot(n,normalize(vec3(-.4,.9,.5)));
          gl_FragColor=vec4(mix(vec3(1.28,.38,.07),vec3(2.15,1.58,.72),light)+silk*.047,1.);
        }`,
      }),
    );
    moon.position.set(53, 51, -104);
    moon.scale.setScalar(15);
    group.add(moon);
    glow(moon, 0xffab50, 7).material.opacity = 0.52;
  } else if (season === "winter") {
    const spruce = new T.MeshStandardMaterial({
      color: 0x0a514d,
      roughness: 0.57,
      metalness: 0.18,
    });
    const snow = new T.MeshStandardMaterial({
      color: 0xc6e6eb,
      roughness: 0.61,
    });
    // The broad contact patch extends beyond the brass plinth. The centre
    // of a lamp halo would be hidden almost entirely underneath the foot.
    const contact = texture(96, 96, (c) => {
      const falloff = c.createRadialGradient(48, 48, 0, 48, 48, 48);
      falloff.addColorStop(0.3, "rgba(0,0,0,.98)");
      falloff.addColorStop(0.55, "rgba(0,0,0,.46)");
      falloff.addColorStop(1, "rgba(0,0,0,0)");
      c.fillStyle = falloff;
      c.fillRect(0, 0, 96, 96);
    });
    for (const [x, z, scale] of [
      [-115, -50, 0.68],
      [-99, -68, 1.08],
      [53, -73, 0.64],
      [82, -45, 0.92],
    ] as const) {
      const tree = new T.Group();
      tree.position.set(x, 0, z);
      tree.scale.setScalar(scale);
      group.add(tree);
      const shade = new T.Mesh(
        new T.PlaneGeometry(51, 45),
        new T.MeshBasicMaterial({
          map: contact,
          transparent: true,
          opacity: 0.86,
          depthWrite: false,
        }),
      );
      shade.rotation.x = -Math.PI / 2;
      tree.add(shade);
      const foot = new T.Mesh(new T.CylinderGeometry(7, 8, 2, 32), metal);
      foot.position.y = 1;
      tree.add(foot);
      const trunk = new T.Mesh(new T.CylinderGeometry(2, 4, 8, 24), metal);
      trunk.position.y = 4;
      tree.add(trunk);
      for (let i = 0; i < 3; i++) {
        const r = 16 - i * 3;
        const tier = new T.Mesh(
          new T.LatheGeometry(
            [
              new T.Vector2(0.1, 0),
              new T.Vector2(r - 0.5, 0),
              new T.Vector2(r, 0.55),
              new T.Vector2(r - 0.3, 1.64),
              new T.Vector2(0.1, 22),
            ],
            32,
          ),
          spruce,
        );
        tier.position.y = 6 + 11 * i;
        tree.add(tier);
        const edge = new T.ConeGeometry(r * 0.89, 18, 60, 4);
        const vertices = edge.getAttribute("position");
        for (let j = 0; j < vertices.count; j++) {
          const y = vertices.getY(j);
          if (y > -4) continue;
          const a = Math.atan2(vertices.getZ(j), vertices.getX(j));
          vertices.setY(
            j,
            y + 0.87 * Math.cos(a * 10) + 0.36 * Math.sin(5 * a),
          );
        }
        edge.computeVertexNormals();
        const cap = new T.Mesh(edge, snow);
        cap.position.y = tier.position.y + 13.5;
        tree.add(cap);
        for (let k = 0; k < 6; k++) {
          const a = ((k + i * 0.37) * Math.PI) / 5;
          const bead = new T.Mesh(sphere, metal);
          bead.position.set(
            (r - 0.94) * Math.cos(a),
            tier.position.y + 2.75,
            (r - 0.94) * Math.sin(a),
          );
          bead.scale.setScalar(1.12);
          tree.add(bead);
        }
      }
      const topper = new T.Mesh(shape, metal);
      topper.scale.setScalar(3.2);
      topper.position.y = 52;
      tree.add(topper);
      glow(topper, 0xffbe4d, 7).material.opacity = 0.68;
    }
  }
  const random = randomSeries(960);
  const scraps = Array.from({ length: 64 }, (_, i) => ({
    x: random() * 218 - 130,
    y: random() * 88 + 12,
    z: -38 - random() * 37,
    spin: random() * Math.PI * 2,
    radius: 0.87 + random() * 1.38,
    delay: (i % 9) * 0.27 + random() * 0.41,
  }));
  const pieces = new T.InstancedMesh(shape, paper, scraps.length);
  pieces.frustumCulled = false;
  group.add(pieces);
  const pose = new T.Object3D();
  return {
    group,
    update({ t, lights, bow, pearls: levels, chase, chorus }: Cues) {
      pearls.forEach((set, i) =>
        set(0.01 + 1.78 * levels[i]! + chorus * 0.52 + bow),
      );
      const plucking = fade(t, 4.63, 4.9) * (1 - fade(t, 5.52, 6.31));
      strand.forEach((set, i) => {
        const u = i / (strand.length - 1);
        const dim = 1 - 0.92 * plucking * (1 - fade(u, 0.41, 0.55));
        set(
          dim *
            (0.25 +
              0.3 * (i % 3 === 0 ? 1 : 0.12) +
              lights[2]! * 0.63 +
              2.6 * chase(u) +
              chorus * 0.37 +
              bow),
        );
      });
      hanging.forEach((item, i) => {
        item.rotation.z =
          0.075 *
            Math.sin(t * Math.PI + 1.33 * i) *
            (0.28 + lights[2]! + chorus) +
          bow * 0.16;
      });
      scraps.forEach(({ x, y, z, spin, radius, delay }, i) => {
        // Two short drifts: a few permanent decorations, then a shower on the tutti.
        const flight = (t - 6.08 - delay) / 2.55;
        const fly = i >= 18,
          active = !fly || (flight > 0 && flight < 1);
        const w = fly ? Math.sin(Math.PI * flight) : 1;
        const phase = spin + (fly ? flight * 4 : (t * Math.PI) / 3);
        const firefly = season === "summer";
        pose.position.set(
          x + Math.cos(phase) * 8,
          fly
            ? (firefly ? 16 + flight * 72 : 108 - flight * 101) +
                Math.sin(phase) * 7
            : y + Math.sin(phase) * 3,
          z,
        );
        pose.scale.setScalar(active ? radius * w * (firefly ? 0.64 : 1) : 0);
        pose.rotation.set(
          0.34 * Math.sin(phase),
          0.76 * Math.cos(phase),
          phase,
        );
        pose.updateMatrix();
        pieces.setMatrixAt(i, pose.matrix);
      });
      pieces.instanceMatrix.needsUpdate = true;
    },
  };
}

export function createFestival({
  scene,
  sky,
  rim,
}: {
  scene: T.Scene;
  sky: T.Color;
  rim: T.DirectionalLight;
}) {
  let current: Season | undefined,
    decor: ReturnType<typeof decorate> | undefined;
  return {
    pose(
      season: Season | undefined,
      time: number,
      reduced: boolean,
      accent?: Accent,
    ) {
      if (current !== season) {
        if (decor) disposeTree(decor.group);
        decor = season ? decorate(scene, season) : undefined;
        current = season;
      }
      if (!season) {
        sky.setRGB(1, 1, 1);
        rim.color.setHex(0xffecd8);
        rim.intensity = 0.49;
        return;
      }
      const cues = festivalCues(time, reduced, accent),
        palette = palettes[season];
      sky
        .setRGB(palette.sky[0], palette.sky[1], palette.sky[2])
        .multiplyScalar(1 + 0.24 * cues.chorus + 0.28 * cues.bow);
      rim.color.setHex(palette.edge);
      rim.intensity = 0.89 + 0.49 * Math.max(...cues.lights);
      decor?.update(cues);
      return cues;
    },
  };
}
