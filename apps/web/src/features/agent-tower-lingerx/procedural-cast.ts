import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

import type { StudioAgentState } from "@/features/live-studio/types";

import type { TowerAgentRecord, ToySpecies } from "./types";

export interface CastFigureRig {
  readonly actorId: string;
  readonly root: THREE.Group;
  readonly bodyGroup: THREE.Group;
  readonly headGroup: THREE.Group;
  readonly leftArm: THREE.Group;
  readonly rightArm: THREE.Group;
  readonly leftLeg: THREE.Group;
  readonly rightLeg: THREE.Group;
  readonly coffeeCup: THREE.Mesh;
  readonly statusHalo: THREE.Mesh;
  readonly hitMesh: THREE.Mesh;
  readonly disposables: (THREE.BufferGeometry | THREE.Material)[];
}

interface SpeciesPalette {
  readonly skinHex: string;
  readonly earHex: string;
  readonly innerEarHex: string;
  readonly blushHex: string;
}

const SPECIES_PALETTES: Readonly<Record<ToySpecies, SpeciesPalette>> = {
  another_me: {
    skinHex: "#FDE7D4",
    earHex: "#C98A3D",
    innerEarHex: "#F5DFB8",
    blushHex: "#F2A699",
  },
  cat: {
    skinHex: "#F6ECE1",
    earHex: "#D89A6A",
    innerEarHex: "#F4B8B0",
    blushHex: "#F3A69E",
  },
  bear: {
    skinHex: "#C9966B",
    earHex: "#A8744C",
    innerEarHex: "#E8C3A4",
    blushHex: "#E89B8B",
  },
  bunny: {
    skinHex: "#FAF5EF",
    earHex: "#FAF5EF",
    innerEarHex: "#F5B7BC",
    blushHex: "#F5A8AF",
  },
  shiba: {
    skinHex: "#E7A86A",
    earHex: "#C98344",
    innerEarHex: "#FBEBD8",
    blushHex: "#F09B8C",
  },
  owl: {
    skinHex: "#D6C5B3",
    earHex: "#8C7662",
    innerEarHex: "#EFE5D8",
    blushHex: "#E4A795",
  },
  capybara: {
    skinHex: "#B88C67",
    earHex: "#8E6647",
    innerEarHex: "#D4B091",
    blushHex: "#DE9582",
  },
  panda: {
    skinHex: "#F7F6F2",
    earHex: "#2D3138",
    innerEarHex: "#444954",
    blushHex: "#F2A9A4",
  },
  fox: {
    skinHex: "#DF7F48",
    earHex: "#C25E2A",
    innerEarHex: "#FCEEE0",
    blushHex: "#F09B88",
  },
  penguin: {
    skinHex: "#3E4F66",
    earHex: "#F5F7FA",
    innerEarHex: "#F5A742",
    blushHex: "#F3A3A3",
  },
  robot: {
    skinHex: "#DCE4EE",
    earHex: "#64748B",
    innerEarHex: "#38BDF8",
    blushHex: "#93C5FD",
  },
  frog: {
    skinHex: "#8AB87C",
    earHex: "#6C9D5E",
    innerEarHex: "#D8E8C8",
    blushHex: "#F2A4A0",
  },
  astro: {
    skinHex: "#F4F6FA",
    earHex: "#3B4A66",
    innerEarHex: "#60A5FA",
    blushHex: "#F0A8B0",
  },
};

function makeMatteVinyl(
  hex: string,
  roughness = 0.56,
): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: hex,
    roughness,
    metalness: 0.06,
  });
}

function makeGlossyMaterial(hex: string): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: hex,
    roughness: 0.16,
    metalness: 0.12,
  });
}

/**
 * Builds a tactile, blind-box designer-toy chibi figurine with soft matte vinyl
 * shading, glossy eyes with catchlights, rosy cheeks, 12+ species silhouettes
 * (+ Another Me hero beret/scarf), and 9-engine signature hoodie/emblem palette.
 */
export function createDesignerToyFigure(
  agent: TowerAgentRecord,
): CastFigureRig {
  const disposables: (THREE.BufferGeometry | THREE.Material)[] = [];
  const track = <T extends THREE.BufferGeometry | THREE.Material>(
    item: T,
  ): T => {
    disposables.push(item);
    return item;
  };

  const species = agent.species;
  const palette = SPECIES_PALETTES[species];
  const outfitColor = agent.engineVisual.accentHex;
  const trimColor = agent.engineVisual.trimHex;

  const skinMat = track(makeMatteVinyl(palette.skinHex, 0.52));
  const earMat = track(makeMatteVinyl(palette.earHex, 0.55));
  const innerEarMat = track(makeMatteVinyl(palette.innerEarHex, 0.58));
  const outfitMat = track(makeMatteVinyl(outfitColor, 0.58));
  const trimMat = track(makeMatteVinyl(trimColor, 0.5));
  const eyeMat = track(makeGlossyMaterial("#1B1D24"));
  const catchlightMat = track(
    new THREE.MeshBasicMaterial({ color: "#FFFFFF" }),
  );
  const blushMat = track(makeMatteVinyl(palette.blushHex, 0.65));
  const shoeMat = track(makeMatteVinyl("#2E3138", 0.5));

  const root = new THREE.Group();
  root.name = `agent-figure:${agent.actorId}`;
  root.userData = {
    interactiveKind: "agent",
    actorId: agent.actorId,
  };

  // Subtle floor contact shadow disc
  const shadowGeo = track(new THREE.CircleGeometry(0.32, 18));
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = track(
    new THREE.MeshBasicMaterial({
      color: "#1B1612",
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    }),
  );
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.position.y = 0.015;
  root.add(shadowMesh);

  // Subtle status ring at feet (bright warm amber for needs_you, coral for error, soft emerald for working)
  const haloGeo = track(new THREE.RingGeometry(0.33, 0.41, 24));
  haloGeo.rotateX(-Math.PI / 2);
  const haloMat = track(
    new THREE.MeshBasicMaterial({
      color: outfitColor,
      transparent: true,
      opacity: 0.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  const statusHalo = new THREE.Mesh(haloGeo, haloMat);
  statusHalo.position.y = 0.022;
  root.add(statusHalo);

  const bodyGroup = new THREE.Group();
  bodyGroup.scale.setScalar(1.26);
  root.add(bodyGroup);

  // Legs (stubby chibi vinyl boots)
  const legGeo = track(new THREE.CapsuleGeometry(0.085, 0.14, 6, 10));
  const leftLeg = new THREE.Group();
  leftLeg.position.set(-0.11, 0.22, 0);
  const leftLegMesh = new THREE.Mesh(legGeo, shoeMat);
  leftLegMesh.position.y = -0.07;
  leftLeg.add(leftLegMesh);
  bodyGroup.add(leftLeg);

  const rightLeg = new THREE.Group();
  rightLeg.position.set(0.11, 0.22, 0);
  const rightLegMesh = new THREE.Mesh(legGeo, shoeMat);
  rightLegMesh.position.y = -0.07;
  rightLeg.add(rightLegMesh);
  bodyGroup.add(rightLeg);

  // Torso (cozy rounded designer-toy hoodie / sweater)
  const torsoGeo = track(new RoundedBoxGeometry(0.46, 0.46, 0.34, 4, 0.14));
  const torsoMesh = new THREE.Mesh(torsoGeo, outfitMat);
  torsoMesh.position.y = 0.48;
  bodyGroup.add(torsoMesh);

  // Engine trim scarf / collar & chest emblem badge
  const collarGeo = track(new THREE.TorusGeometry(0.17, 0.045, 8, 18));
  collarGeo.rotateX(Math.PI / 2);
  const collarMesh = new THREE.Mesh(collarGeo, trimMat);
  collarMesh.position.set(0, 0.69, 0.01);
  bodyGroup.add(collarMesh);

  const badgeGeo = track(new THREE.CircleGeometry(0.065, 14));
  const badgeMesh = new THREE.Mesh(badgeGeo, trimMat);
  badgeMesh.position.set(0.1, 0.54, 0.176);
  bodyGroup.add(badgeMesh);

  // Arms (pivoted at shoulders for typing, raising hand, waving, holding coffee)
  const armGeo = track(new THREE.CapsuleGeometry(0.072, 0.22, 6, 10));
  const pawGeo = track(new THREE.SphereGeometry(0.074, 10, 10));

  const leftArm = new THREE.Group();
  leftArm.position.set(-0.26, 0.62, 0);
  const leftArmMesh = new THREE.Mesh(armGeo, outfitMat);
  leftArmMesh.position.y = -0.12;
  const leftPaw = new THREE.Mesh(pawGeo, skinMat);
  leftPaw.position.y = -0.24;
  leftArm.add(leftArmMesh, leftPaw);
  bodyGroup.add(leftArm);

  const rightArm = new THREE.Group();
  rightArm.position.set(0.26, 0.62, 0);
  const rightArmMesh = new THREE.Mesh(armGeo, outfitMat);
  rightArmMesh.position.y = -0.12;
  const rightPaw = new THREE.Mesh(pawGeo, skinMat);
  rightPaw.position.y = -0.24;
  rightArm.add(rightArmMesh, rightPaw);

  // Miniature coffee mug attached to right paw (shown only during coffee break)
  const cupGeo = track(new THREE.CylinderGeometry(0.055, 0.048, 0.11, 10));
  const cupMat = track(makeMatteVinyl("#FAF4EA", 0.35));
  const coffeeCup = new THREE.Mesh(cupGeo, cupMat);
  coffeeCup.position.set(0, -0.25, 0.09);
  coffeeCup.visible = false;
  rightArm.add(coffeeCup);
  bodyGroup.add(rightArm);

  // Oversized collectible head group
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.96, 0);
  bodyGroup.add(headGroup);

  const headGeo = track(new RoundedBoxGeometry(0.56, 0.5, 0.5, 5, 0.22));
  const headMesh = new THREE.Mesh(headGeo, skinMat);
  headGroup.add(headMesh);

  // Face details: glossy bead eyes + crisp white catchlights + rosy cheeks
  const eyeGeo = track(new THREE.SphereGeometry(0.046, 12, 12));
  const catchGeo = track(new THREE.SphereGeometry(0.016, 8, 8));
  const blushGeo = track(new THREE.CircleGeometry(0.052, 12));

  for (const side of [-1, 1]) {
    const eye = new THREE.Mesh(eyeGeo, eyeMat);
    eye.position.set(side * 0.12, 0.01, 0.235);
    headGroup.add(eye);

    const catchlight = new THREE.Mesh(catchGeo, catchlightMat);
    catchlight.position.set(side * 0.12 + 0.016, 0.028, 0.273);
    headGroup.add(catchlight);

    const blush = new THREE.Mesh(blushGeo, blushMat);
    blush.position.set(side * 0.175, -0.06, 0.253);
    headGroup.add(blush);
  }

  // Species-specific sculptural silhouette accessories
  addSpeciesCrownDetails(
    species,
    headGroup,
    { skinMat, earMat, innerEarMat, outfitMat, trimMat, eyeMat },
    track,
  );

  // Invisible generous hit-test capsule so clicking figures in isometric view feels effortless
  const hitGeo = track(new THREE.CylinderGeometry(0.45, 0.45, 1.45, 8));
  const hitMat = track(
    new THREE.MeshBasicMaterial({
      visible: false,
    }),
  );
  const hitMesh = new THREE.Mesh(hitGeo, hitMat);
  hitMesh.position.y = 0.72;
  hitMesh.userData = {
    interactiveKind: "agent",
    actorId: agent.actorId,
  };
  root.add(hitMesh);

  return {
    actorId: agent.actorId,
    root,
    bodyGroup,
    headGroup,
    leftArm,
    rightArm,
    leftLeg,
    rightLeg,
    coffeeCup,
    statusHalo,
    hitMesh,
    disposables,
  };
}

function addSpeciesCrownDetails(
  species: ToySpecies,
  headGroup: THREE.Group,
  mats: {
    readonly skinMat: THREE.Material;
    readonly earMat: THREE.Material;
    readonly innerEarMat: THREE.Material;
    readonly outfitMat: THREE.Material;
    readonly trimMat: THREE.Material;
    readonly eyeMat: THREE.Material;
  },
  track: <T extends THREE.BufferGeometry | THREE.Material>(item: T) => T,
) {
  switch (species) {
    case "another_me": {
      // Iconic tilted warm golden beret + subtle star pin
      const beretGeo = track(new THREE.SphereGeometry(0.32, 16, 12));
      beretGeo.scale(1.08, 0.42, 1.05);
      const beret = new THREE.Mesh(beretGeo, mats.earMat);
      beret.position.set(0.03, 0.24, -0.02);
      beret.rotation.z = -0.18;
      headGroup.add(beret);

      const stemGeo = track(new THREE.CylinderGeometry(0.025, 0.025, 0.09, 8));
      const stem = new THREE.Mesh(stemGeo, mats.innerEarMat);
      stem.position.set(0.06, 0.36, -0.02);
      headGroup.add(stem);
      break;
    }
    case "cat":
    case "fox":
    case "shiba": {
      const earGeo = track(new THREE.ConeGeometry(0.11, 0.22, 4));
      const innerGeo = track(new THREE.ConeGeometry(0.062, 0.14, 4));
      for (const side of [-1, 1]) {
        const ear = new THREE.Mesh(earGeo, mats.earMat);
        ear.position.set(side * 0.18, 0.28, -0.02);
        ear.rotation.z = -side * 0.24;
        headGroup.add(ear);
        const inner = new THREE.Mesh(innerGeo, mats.innerEarMat);
        inner.position.set(side * 0.18, 0.27, 0.03);
        inner.rotation.z = -side * 0.24;
        headGroup.add(inner);
      }
      if (species === "fox" || species === "shiba") {
        const snoutGeo = track(new THREE.SphereGeometry(0.1, 10, 10));
        snoutGeo.scale(1.2, 0.75, 0.85);
        const snout = new THREE.Mesh(snoutGeo, mats.innerEarMat);
        snout.position.set(0, -0.07, 0.24);
        headGroup.add(snout);
      }
      break;
    }
    case "bear":
    case "panda":
    case "capybara": {
      const earGeo = track(new THREE.SphereGeometry(0.1, 12, 12));
      for (const side of [-1, 1]) {
        const ear = new THREE.Mesh(earGeo, mats.earMat);
        ear.position.set(side * 0.22, 0.23, -0.02);
        headGroup.add(ear);
      }
      if (species === "panda") {
        const patchGeo = track(new THREE.SphereGeometry(0.088, 10, 10));
        patchGeo.scale(1.1, 0.9, 0.35);
        for (const side of [-1, 1]) {
          const patch = new THREE.Mesh(patchGeo, mats.earMat);
          patch.position.set(side * 0.125, 0.01, 0.222);
          headGroup.add(patch);
        }
      }
      break;
    }
    case "bunny": {
      const earGeo = track(new THREE.CapsuleGeometry(0.068, 0.28, 6, 10));
      for (const side of [-1, 1]) {
        const ear = new THREE.Mesh(earGeo, mats.earMat);
        ear.position.set(side * 0.14, 0.38, -0.02);
        ear.rotation.z = -side * 0.12;
        headGroup.add(ear);
      }
      break;
    }
    case "owl": {
      // Cute round wire-frame glasses + feathered ear tufts
      const frameGeo = track(new THREE.TorusGeometry(0.085, 0.014, 8, 18));
      for (const side of [-1, 1]) {
        const ring = new THREE.Mesh(frameGeo, mats.earMat);
        ring.position.set(side * 0.12, 0.01, 0.258);
        headGroup.add(ring);
      }
      const beakGeo = track(new THREE.ConeGeometry(0.055, 0.1, 4));
      beakGeo.rotateX(Math.PI / 2);
      const beak = new THREE.Mesh(beakGeo, mats.trimMat);
      beak.position.set(0, -0.05, 0.27);
      headGroup.add(beak);
      break;
    }
    case "penguin": {
      const faceGeo = track(new THREE.SphereGeometry(0.22, 12, 12));
      faceGeo.scale(1.05, 0.9, 0.45);
      const face = new THREE.Mesh(faceGeo, mats.earMat);
      face.position.set(0, -0.03, 0.17);
      headGroup.add(face);
      const beakGeo = track(new THREE.ConeGeometry(0.065, 0.11, 6));
      beakGeo.rotateX(Math.PI / 2);
      const beak = new THREE.Mesh(beakGeo, mats.innerEarMat);
      beak.position.set(0, -0.05, 0.275);
      headGroup.add(beak);
      break;
    }
    case "robot": {
      const stemGeo = track(new THREE.CylinderGeometry(0.022, 0.022, 0.2, 8));
      const stem = new THREE.Mesh(stemGeo, mats.earMat);
      stem.position.set(0, 0.34, 0);
      headGroup.add(stem);
      const bulbGeo = track(new THREE.SphereGeometry(0.06, 10, 10));
      const bulb = new THREE.Mesh(bulbGeo, mats.innerEarMat);
      bulb.position.set(0, 0.45, 0);
      headGroup.add(bulb);
      break;
    }
    case "frog": {
      const eyeBumpGeo = track(new THREE.SphereGeometry(0.095, 12, 12));
      for (const side of [-1, 1]) {
        const bump = new THREE.Mesh(eyeBumpGeo, mats.earMat);
        bump.position.set(side * 0.16, 0.24, 0.05);
        headGroup.add(bump);
      }
      break;
    }
    case "astro": {
      const visorGeo = track(new RoundedBoxGeometry(0.42, 0.22, 0.12, 3, 0.06));
      const visor = new THREE.Mesh(visorGeo, mats.earMat);
      visor.position.set(0, 0.02, 0.22);
      headGroup.add(visor);
      break;
    }
  }
}

/**
 * Applies smooth real-time 7-state choreography to a designer-toy figurine rig
 * (seated typing, needs_you raised hand, error recoil, quota break, patrol,
 * happy bounce/wave, or relaxed break walk).
 */
export function poseDesignerToyFigure(
  rig: CastFigureRig,
  input: {
    readonly state: StudioAgentState;
    readonly isWalking: boolean;
    readonly isSeated: boolean;
    readonly holdingCoffee: boolean;
    readonly elapsedSec: number;
    readonly phaseOffset: number;
    readonly reducedMotion: boolean;
    readonly selected: boolean;
  },
): void {
  const t = input.reducedMotion ? 0 : input.elapsedSec + input.phaseOffset;
  rig.coffeeCup.visible = input.holdingCoffee && !input.isSeated;

  // Reset base transforms
  rig.bodyGroup.position.set(0, input.isSeated ? -0.14 : 0, 0);
  rig.bodyGroup.rotation.set(0, 0, 0);
  rig.headGroup.rotation.set(0, 0, 0);
  rig.leftArm.rotation.set(0, 0, 0.14);
  rig.rightArm.rotation.set(0, 0, -0.14);
  rig.leftLeg.rotation.set(0, 0, 0);
  rig.rightLeg.rotation.set(0, 0, 0);

  // Halo ring styling
  const haloMat = rig.statusHalo.material as THREE.MeshBasicMaterial;
  if (input.state === "needs_you") {
    haloMat.color.set("#F59E0B");
    haloMat.opacity = input.reducedMotion
      ? 0.72
      : 0.45 + 0.4 * Math.abs(Math.sin(t * 3.8));
    const s = input.reducedMotion ? 1 : 1 + 0.12 * Math.sin(t * 3.8);
    rig.statusHalo.scale.set(s, s, 1);
  } else if (input.state === "error") {
    haloMat.color.set("#F87171");
    haloMat.opacity = 0.65;
    rig.statusHalo.scale.set(1.05, 1.05, 1);
  } else if (input.selected) {
    haloMat.color.set("#38BDF8");
    haloMat.opacity = 0.75;
    rig.statusHalo.scale.set(1.08, 1.08, 1);
  } else if (input.state === "working") {
    haloMat.color.set("#34D399");
    haloMat.opacity = 0.28;
    rig.statusHalo.scale.set(1, 1, 1);
  } else {
    haloMat.opacity = 0;
  }

  if (input.isWalking) {
    const stride = Math.sin(t * 7.5);
    rig.leftLeg.rotation.x = stride * 0.55;
    rig.rightLeg.rotation.x = -stride * 0.55;
    rig.leftArm.rotation.x = -stride * 0.42;
    rig.rightArm.rotation.x = input.holdingCoffee ? -0.65 : stride * 0.42;
    rig.bodyGroup.position.y = Math.abs(Math.cos(t * 7.5)) * 0.06;
    rig.headGroup.rotation.z = stride * 0.05;
    return;
  }

  if (input.isSeated) {
    rig.leftLeg.rotation.x = -1.25;
    rig.rightLeg.rotation.x = -1.25;
  }

  switch (input.state) {
    case "needs_you": {
      // Right arm raised high waving to get your attention!
      rig.rightArm.rotation.x = -2.65;
      rig.rightArm.rotation.z = -0.22 + Math.sin(t * 6.4) * 0.22;
      rig.leftArm.rotation.x = -0.6;
      rig.headGroup.rotation.z = Math.sin(t * 3.2) * 0.1;
      rig.bodyGroup.position.y += Math.abs(Math.sin(t * 3.2)) * 0.04;
      break;
    }
    case "working": {
      // Lively rhythmic typing + thoughtful nod
      rig.leftArm.rotation.x = -0.95 + Math.sin(t * 11) * 0.18;
      rig.rightArm.rotation.x = -0.95 + Math.cos(t * 11.4) * 0.18;
      rig.headGroup.rotation.x = 0.12 + Math.sin(t * 2.2) * 0.07;
      rig.headGroup.rotation.y = Math.sin(t * 1.1) * 0.12;
      break;
    }
    case "error": {
      // Subtle startled lean-back
      rig.bodyGroup.rotation.x = -0.14;
      rig.leftArm.rotation.x = -1.3;
      rig.rightArm.rotation.x = -1.3;
      rig.leftArm.rotation.z = 0.45;
      rig.rightArm.rotation.z = -0.45;
      rig.headGroup.rotation.z = Math.sin(t * 8) * 0.06;
      break;
    }
    case "waiting_quota": {
      // Relaxed chin-resting break pose
      rig.bodyGroup.rotation.x = 0.08;
      rig.rightArm.rotation.x = -1.45;
      rig.rightArm.rotation.z = 0.28;
      rig.headGroup.rotation.z = -0.15 + Math.sin(t * 1.0) * 0.04;
      rig.headGroup.rotation.x = 0.12;
      break;
    }
    case "look_around": {
      // Standing gentle patrol gaze scan
      rig.headGroup.rotation.y = Math.sin(t * 1.6) * 0.55;
      rig.bodyGroup.position.y += Math.sin(t * 2.4) * 0.025;
      rig.leftArm.rotation.x = -0.25;
      rig.rightArm.rotation.x = -0.45;
      break;
    }
    case "done": {
      // Cheerful wave and happy bounce
      rig.bodyGroup.position.y += Math.abs(Math.sin(t * 4.8)) * 0.09;
      rig.leftArm.rotation.x = -2.35;
      rig.leftArm.rotation.z = 0.28 + Math.sin(t * 6.5) * 0.18;
      rig.rightArm.rotation.x = -2.35;
      rig.rightArm.rotation.z = -0.28 - Math.sin(t * 6.5) * 0.18;
      rig.headGroup.rotation.z = Math.sin(t * 4.8) * 0.08;
      break;
    }
    case "idle": {
      // Calm seated sway or coffee sipping
      rig.bodyGroup.rotation.z = Math.sin(t * 1.2) * 0.03;
      rig.headGroup.rotation.y = Math.sin(t * 0.85) * 0.18;
      if (input.holdingCoffee) {
        rig.rightArm.rotation.x = -0.85 + Math.sin(t * 1.3) * 0.12;
      }
      break;
    }
  }
}

export function disposeDesignerToyFigure(rig: CastFigureRig): void {
  for (const item of rig.disposables) {
    item.dispose();
  }
}
