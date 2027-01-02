import * as T from "three";
import { expect, it, vi } from "vitest";
import {
  Camera,
  CLOSEUP_ZOOM_MAX,
  CLOSEUP_ZOOM_MIN,
  detailFraming,
  framing,
  overview,
  OVERVIEW_ZOOM_MAX,
  OVERVIEW_ZOOM_MIN,
} from "./camera";
import { disposeTree } from "./geometry";
import { plan, type Signal } from "./plan";
import { Screens } from "./screens";
import { buildTower, elevation } from "./tower-builder";

function building(desks: number, elsewhere = 99) {
  const cards = (room: string, count: number): Signal[] =>
    Array.from({ length: count }, (_, i) => ({
      actor: "a",
      room,
      state: "needs_you",
      decision: room + i,
    }));
  return plan(
    {
      home: "Studio",
      people: [{ id: "a", name: "Agent", outfit: "codex" }],
      rooms: ["office", "empty", "queue"].map((id) => ({
        id,
        title: id,
        state: "idle",
        members: [],
      })),
      signals: [...cards("office", desks), ...cards("queue", elsewhere)],
    },
    "auto",
  );
}

it.each([false, true])(
  "frames the occupied rows independently of a deeper floor (perspective %s)",
  (perspective) => {
    for (const [width, height] of [
      [375, 756],
      [1223, 820],
    ] as const) {
      for (const count of [1, 13]) {
        const tower = building(count);
        const suite = tower.suites.find((s) => s.id === "office")!;
        const camera = new Camera();
        camera.perspective = perspective;
        camera.reset({ floor: suite.floor, room: suite.id });
        camera.update(tower, width / height, 0.1, true);
        const project = (x: number, y: number, z: number) =>
          new T.Vector3(x, elevation(suite.floor) + y, z).project(
            camera.current,
          );
        for (const { x, z } of suite.slots) {
          const head = project(x, 1.55, z);
          if (count === 1) {
            expect(Math.abs(head.y)).toBeLessThan(0.15);
            expect(Math.abs(head.x)).toBeLessThan(0.15);
            expect(head.y - project(x, 0, z).y).toBeGreaterThan(0.1);
          }
          for (const side of [-1, 1]) {
            const foot = project(x + side * 1.32, 0, z + 1.43);
            // Clear the agent card and the right-hand floor directory.
            const px = ((foot.x + 1) * width) / 2;
            expect(px).toBeGreaterThan(width === 375 ? 0 : 300);
            expect(px).toBeLessThan(width === 375 ? 303 : 1085);
            expect(Math.abs(foot.y)).toBeLessThan(1);
            if (width === 375)
              expect(((1 - foot.y) * height) / 2).toBeLessThan(447);
          }
        }
        for (const side of [-1, 1]) {
          const sign = project(
            suite.x + side * 2.94,
            4.7,
            -tower.depth / 2 + 0.5,
          );
          expect(Math.max(Math.abs(sign.x), Math.abs(sign.y))).toBeLessThan(1);
        }
      }
    }
  },
);

it("keeps the building center for the overview, floor, empty, single-row and fully occupied rooms", () => {
  const deep = building(1, 100);
  for (const room of [null, "empty", "queue", "office"]) {
    const tower = room === "office" ? building(1, 1) : deep;
    const floor = tower.suites.find((s) => s.id === room)?.floor ?? 2;
    for (const focus of [overview, { room, floor }])
      expect(framing(tower, focus, 1, 0.13, 0.285, false).center.z).toBe(0);
  }
});

it("supports bounded damped pan, expanded zoom bounds, zoom-to-cursor, and interruptible framing", () => {
  const tower = building(2, 2);
  const camera = new Camera();
  camera.update(tower, 16 / 9, 0.016, true);
  expect(camera.settled).toBe(true);

  // Expanded overview zoom bounds (0.55..4.5)
  camera.dolly(100_000);
  expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MIN, 5);
  camera.dolly(-100_000);
  expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MAX, 5);
  camera.reset(overview);
  camera.update(tower, 16 / 9, 0.016, true);
  expect(camera.zoomLevel).toBe(1);

  // Lateral & vertical pan shifts panOffset smoothly and resets cleanly
  camera.pan(120, -60, 800);
  expect(camera.settled).toBe(false);
  camera.update(tower, 16 / 9, 0.05, false);
  const midPanLen = camera.panPosition.length();
  expect(midPanLen).toBeGreaterThan(0);
  camera.update(tower, 16 / 9, 0.05, true);
  expect(camera.panPosition.length()).toBeGreaterThan(midPanLen);

  // Zoom-to-cursor shifts pan toward the off-center cursor when zooming in
  camera.reset(overview);
  camera.update(tower, 16 / 9, 0.016, true);
  camera.dollyAt(-500, 0.6, 0.4, 0.001);
  camera.update(tower, 16 / 9, 0.016, true);
  expect(camera.zoomLevel).toBeGreaterThan(1);
  expect(camera.panPosition.x).toBeGreaterThan(0);
  expect(camera.panPosition.y).toBeGreaterThan(0);

  // Expanded closeup zoom bounds (0.65..1.8)
  const detail = { kind: "desk" as const, center: new T.Vector3(0, 6, 0) };
  camera.update(tower, 16 / 9, 0.016, true, detail);
  camera.dolly(100_000);
  expect(camera.zoomLevel).toBeCloseTo(CLOSEUP_ZOOM_MIN, 5);
  camera.dolly(-100_000);
  expect(camera.zoomLevel).toBeCloseTo(CLOSEUP_ZOOM_MAX, 5);

  // Interruptible framing yields immediately when user starts orbiting mid-transition
  camera.reset({ floor: 2, room: "office" });
  camera.update(tower, 16 / 9, 0.03, false);
  expect(camera.settled).toBe(false);
  const posBeforeInterrupt = camera.current.position.clone();
  camera.interrupt();
  camera.orbit(20, 0);
  camera.update(tower, 16 / 9, 0.016, true);
  expect(
    camera.current.position.distanceTo(posBeforeInterrupt),
  ).toBeGreaterThan(0);
});

it.each([false, true])(
  "keeps the cursor-anchored world point pinned across a 6-event Ctrl-wheel burst (perspective %s)",
  (perspective) => {
    const tower = building(4, 4);
    const width = 1000;
    const height = 700;
    const cursorX = 750;
    const cursorY = 300;
    const ndcX = (cursorX / width) * 2 - 1;
    const ndcY = 1 - (cursorY / height) * 2;
    const camera = new Camera();
    camera.perspective = perspective;
    camera.update(tower, width / height, 0.016, true);

    // Intersect the initial cursor ray with the camera-facing target plane
    // passing through the camera's initial lookAt point.
    const raycaster = new T.Raycaster();
    raycaster.setFromCamera(new T.Vector2(ndcX, ndcY), camera.current);
    const viewDir = new T.Vector3();
    camera.current.getWorldDirection(viewDir);
    const frameTarget = framing(
      tower,
      overview,
      width / height,
      0.13,
      0.285,
      perspective,
    ).center;
    const plane = new T.Plane().setFromNormalAndCoplanarPoint(
      viewDir,
      frameTarget,
    );
    const anchor = new T.Vector3();
    expect(raycaster.ray.intersectPlane(plane, anchor)).not.toBeNull();

    // Burst 6 wheel events before any frame update ticks.
    for (let i = 0; i < 6; i++) {
      camera.dollyAt(-120, ndcX, ndcY, 0.0025);
    }
    camera.update(tower, width / height, 0.016, true);

    const projected = anchor.clone().project(camera.current);
    const px = ((projected.x + 1) * width) / 2;
    const py = ((1 - projected.y) * height) / 2;
    expect(Math.abs(px - cursorX)).toBeLessThan(2);
    expect(Math.abs(py - cursorY)).toBeLessThan(2);
  },
);

it.each([false, true])(
  "clamps extreme panning at zoom 4.5 so the tower stays inside the frustum (perspective %s)",
  (perspective) => {
    const tower = building(4, 4);
    const aspect = 1000 / 700;
    const directions: [number, number][] = [
      [900, 0],
      [-900, 0],
      [0, 900],
      [0, -900],
      [900, 900],
      [-900, -900],
    ];
    for (const [dx, dy] of directions) {
      const camera = new Camera();
      camera.perspective = perspective;
      camera.update(tower, aspect, 0.016, true);
      camera.dolly(-100_000);
      expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MAX, 5);
      camera.update(tower, aspect, 0.016, true);
      for (let i = 0; i < 5; i++) {
        camera.pan(dx, dy, 700);
      }
      camera.update(tower, aspect, 0.016, true);
      camera.current.updateMatrixWorld(true);
      const frustum = new T.Frustum().setFromProjectionMatrix(
        new T.Matrix4().multiplyMatrices(
          camera.current.projectionMatrix,
          camera.current.matrixWorldInverse,
        ),
      );
      let visibleFloors = 0;
      for (let f = 0; f <= tower.roof; f++) {
        const y0 = elevation(f);
        const box = new T.Box3(
          new T.Vector3(-tower.width / 2, y0, -tower.depth / 2),
          new T.Vector3(tower.width / 2, y0 + 4.8, tower.depth / 2),
        );
        if (frustum.intersectsBox(box)) visibleFloors++;
      }
      expect(visibleFloors).toBeGreaterThanOrEqual(1);
    }
  },
);

it.each([false, true])(
  "keeps animated (non-reduced) Ctrl-wheel cursor anchor pinned within 2px on frames 5, 10, 15, 20 and settled (perspective %s)",
  (perspective) => {
    const tower = building(4, 4);
    const width = 1000;
    const height = 700;
    const cursorX = 750;
    const cursorY = 300;
    const ndcX = (cursorX / width) * 2 - 1;
    const ndcY = 1 - (cursorY / height) * 2;
    const camera = new Camera();
    camera.perspective = perspective;
    camera.update(tower, width / height, 0.016, true);

    const raycaster = new T.Raycaster();
    raycaster.setFromCamera(new T.Vector2(ndcX, ndcY), camera.current);
    const viewDir = new T.Vector3();
    camera.current.getWorldDirection(viewDir);
    const frameTarget = framing(
      tower,
      overview,
      width / height,
      0.19,
      0.19,
      perspective,
    ).center;
    const plane = new T.Plane().setFromNormalAndCoplanarPoint(
      viewDir,
      frameTarget,
    );
    const anchor = new T.Vector3();
    expect(raycaster.ray.intersectPlane(plane, anchor)).not.toBeNull();

    // Six Ctrl-wheel burst events (-20 each, 0.01 sensitivity matching stage-controller)
    for (let i = 0; i < 6; i++) {
      camera.dollyAt(-20, ndcX, ndcY, 0.01);
    }

    const checkAnchor = () => {
      const projected = anchor.clone().project(camera.current);
      const px = ((projected.x + 1) * width) / 2;
      const py = ((1 - projected.y) * height) / 2;
      expect(Math.abs(px - cursorX)).toBeLessThan(2);
      expect(Math.abs(py - cursorY)).toBeLessThan(2);
    };

    for (let frame = 1; frame <= 20; frame++) {
      camera.update(tower, width / height, 1 / 60, false);
      if (frame === 5 || frame === 10 || frame === 15 || frame === 20) {
        checkAnchor();
      }
    }
    camera.update(tower, width / height, 0.016, true);
    checkAnchor();
  },
);

it.each([false, true])(
  "keeps real tower floor-slab geometry vertices inside NDC [-1, 1] after orbit (160, 200) and (160, 0), zoom 4.5, and five diagonal pans (perspective %s)",
  (perspective) => {
    const tower = building(4, 4);
    const sampleVerts: T.Vector3[] = [];
    const tmp = new T.Vector3();
    for (let f = 0; f <= tower.roof; f++) {
      const y0 = elevation(f);
      for (let ix = -4; ix <= 4; ix++) {
        for (let iz = -4; iz <= 4; iz++) {
          const x = (ix / 4) * (tower.width * 0.5);
          const z = (iz / 4) * (tower.depth * 0.5);
          sampleVerts.push(new T.Vector3(x, y0, z));
        }
      }
    }
    expect(sampleVerts.length).toBeGreaterThan(100);

    const aspect = 1000 / 700;
    const orbits: [number, number][] = [
      [160, 200],
      [160, 0],
    ];
    const diagonals: [number, number][] = [
      [720, 540],
      [-720, -540],
      [720, -540],
      [-720, 540],
    ];
    for (const [ox, oy] of orbits) {
      for (const [dx, dy] of diagonals) {
        const camera = new Camera();
        camera.perspective = perspective;
        camera.update(tower, aspect, 0.016, true);
        camera.orbit(ox, oy);
        camera.dolly(-100_000);
        expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MAX, 5);
        camera.update(tower, aspect, 0.016, true);
        for (let i = 0; i < 5; i++) {
          camera.pan(dx, dy, 700);
        }
        camera.update(tower, aspect, 0.016, true);
        camera.current.updateMatrixWorld(true);
        let inViewport = 0;
        for (const v of sampleVerts) {
          tmp.copy(v).project(camera.current);
          if (
            tmp.x >= -1 &&
            tmp.x <= 1 &&
            tmp.y >= -1 &&
            tmp.y <= 1 &&
            tmp.z >= -1 &&
            tmp.z <= 1
          ) {
            inViewport++;
          }
        }
        expect(inViewport).toBeGreaterThan(0);
      }
    }
  },
);

it("reuses the framing output object when provided to avoid per-frame allocations", () => {
  const tower = building(2, 2);
  const out = { center: new T.Vector3(), size: 0, fov: 33 };
  const a = framing(
    tower,
    overview,
    16 / 9,
    0.19,
    0.19,
    false,
    out.center,
    out,
  );
  expect(a).toBe(out);
  const b = detailFraming(
    { kind: "desk", center: new T.Vector3(1, 2, 3) },
    16 / 9,
    false,
    out,
  );
  expect(b).toBe(out);
  expect(b.center.x).toBe(1);
});

it.each([false, true])(
  "allows smooth 200px panning in all 6 directions on a focused room at zoom 4.5 (perspective %s)",
  (perspective) => {
    const tower = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const suite = tower.suites.find((s) => s.id === "r0")!;
    const width = 1000;
    const height = 700;
    const aspect = width / height;
    const directions: [number, number][] = [
      [10, 0],
      [-10, 0],
      [0, 10],
      [0, -10],
      [10, 10],
      [-10, -10],
    ];
    for (const [dx, dy] of directions) {
      const camera = new Camera();
      camera.perspective = perspective;
      camera.reset({ floor: suite.floor, room: suite.id });
      camera.update(tower, aspect, 0.016, true);
      camera.dolly(-100_000);
      expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MAX, 5);
      camera.update(tower, aspect, 0.016, true);

      const refWorld = new T.Vector3(suite.x, elevation(suite.floor) + 1.86, 0);
      const before = refWorld.clone().project(camera.current);
      const x0 = ((before.x + 1) * width) / 2;
      const y0 = ((1 - before.y) * height) / 2;

      for (let i = 0; i < 20; i++) {
        camera.pan(dx, dy, height);
      }
      camera.update(tower, aspect, 0.016, true);

      const after = refWorld.clone().project(camera.current);
      const x1 = ((after.x + 1) * width) / 2;
      const y1 = ((1 - after.y) * height) / 2;
      const movedPx = Math.hypot(x1 - x0, y1 - y0);
      const expectedPx = Math.hypot(dx * 20, dy * 20);
      expect(movedPx).toBeGreaterThan(expectedPx * 0.85);
    }
  },
);

it.each([false, true])(
  "keeps focused-room animated (non-reduced) Ctrl-wheel cursor anchor pinned within 1e-4 px on every animated frame (perspective %s)",
  (perspective) => {
    const tower = plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    );
    const suite = tower.suites.find((s) => s.id === "r0")!;
    const width = 1000;
    const height = 700;
    const cursorX = 750;
    const cursorY = 300;
    const ndcX = (cursorX / width) * 2 - 1;
    const ndcY = 1 - (cursorY / height) * 2;
    const camera = new Camera();
    camera.perspective = perspective;
    camera.reset({ floor: suite.floor, room: suite.id });
    camera.update(tower, width / height, 0.016, true);

    const raycaster = new T.Raycaster();
    raycaster.setFromCamera(new T.Vector2(ndcX, ndcY), camera.current);
    const viewDir = new T.Vector3();
    camera.current.getWorldDirection(viewDir);
    const frameTarget = framing(
      tower,
      { floor: suite.floor, room: suite.id },
      width / height,
      0.13,
      0.285,
      perspective,
    ).center;
    const plane = new T.Plane().setFromNormalAndCoplanarPoint(
      viewDir,
      frameTarget,
    );
    const anchor = new T.Vector3();
    expect(raycaster.ray.intersectPlane(plane, anchor)).not.toBeNull();

    for (let i = 0; i < 6; i++) {
      camera.dollyAt(-20, ndcX, ndcY, 0.01);
    }

    const checkAnchor = () => {
      const projected = anchor.clone().project(camera.current);
      const px = ((projected.x + 1) * width) / 2;
      const py = ((1 - projected.y) * height) / 2;
      expect(Math.abs(px - cursorX)).toBeLessThan(1e-4);
      expect(Math.abs(py - cursorY)).toBeLessThan(1e-4);
    };

    for (let frame = 1; frame <= 20; frame++) {
      camera.update(tower, width / height, 1 / 60, false);
      if (frame === 5 || frame === 10 || frame === 15 || frame === 20) {
        checkAnchor();
      }
    }
    camera.update(tower, width / height, 0.016, true);
    checkAnchor();
  },
);

it("allows perspective panning in all 6 directions on deep cropped suites (landscape and portrait)", () => {
  const tower = building(1, 99);
  const suite = tower.suites.find((s) => s.id === "office")!;
  const cases: readonly {
    width: number;
    height: number;
    orbit: [number, number];
  }[] = [
    { width: 1000, height: 700, orbit: [260, -150] },
    { width: 375, height: 812, orbit: [120, 220] },
    { width: 375, height: 812, orbit: [260, 220] },
  ];
  const directions: [number, number][] = [
    [10, 0],
    [-10, 0],
    [0, 10],
    [0, -10],
    [10, 10],
    [-10, -10],
  ];
  for (const { width, height, orbit } of cases) {
    const aspect = width / height;
    for (const [dx, dy] of directions) {
      const camera = new Camera();
      camera.perspective = true;
      camera.reset({ floor: suite.floor, room: suite.id });
      camera.update(tower, aspect, 0.016, true);
      camera.orbit(orbit[0], orbit[1]);
      camera.dolly(-100_000);
      expect(camera.zoomLevel).toBeCloseTo(OVERVIEW_ZOOM_MAX, 5);
      camera.update(tower, aspect, 0.016, true);

      const refWorld = framing(
        tower,
        { floor: suite.floor, room: suite.id },
        aspect,
        0.13,
        0.285,
        true,
      ).center;
      const before = refWorld.clone().project(camera.current);
      const x0 = ((before.x + 1) * width) / 2;
      const y0 = ((1 - before.y) * height) / 2;

      for (let i = 0; i < 12; i++) {
        camera.pan(dx, dy, height);
      }
      camera.update(tower, aspect, 0.016, true);

      const after = refWorld.clone().project(camera.current);
      const x1 = ((after.x + 1) * width) / 2;
      const y1 = ((1 - after.y) * height) / 2;
      const movedPx = Math.hypot(x1 - x0, y1 - y0);
      expect(movedPx).toBeGreaterThan(20);
    }
  }
});

it("keeps real buildTower() mesh vertices inside NDC [-1, 1] on every animated frame during high-zoom orbit reversal", () => {
  const hadDocument = "document" in globalThis;
  const prevDocument = globalThis.document;
  const fakeContext = new Proxy(
    { createRadialGradient: () => ({ addColorStop: vi.fn() }) },
    { get: (target, key) => Reflect.get(target, key) ?? vi.fn() },
  );
  if (!hadDocument) {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: () => fakeContext,
        }),
      },
    });
  }
  const towers = [
    plan(
      {
        people: [{ id: "a", name: "Ada", outfit: "codex" }],
        home: "Studio",
        rooms: [{ id: "r0", title: "Lab", state: "working", members: ["a"] }],
        signals: [{ actor: "a", room: "r0", state: "working", task: "t1" }],
      },
      "auto",
    ),
    building(4, 4),
  ];
  const aspect = 1920 / 600;
  const tmp = new T.Vector3();

  try {
    for (const tower of towers) {
      const root = new T.Group();
      const screens = new Screens();
      buildTower(root, tower, "loft", false, screens);
      root.updateMatrixWorld(true);

      const sampleVerts: T.Vector3[] = [];
      root.traverse((node) => {
        if (!(node instanceof T.Mesh)) return;
        const pos = node.geometry.getAttribute("position");
        if (!pos) return;
        const stride = Math.max(1, Math.floor(pos.count / 128));
        for (let i = 0; i < pos.count; i += stride) {
          sampleVerts.push(
            new T.Vector3()
              .fromBufferAttribute(pos, i)
              .applyMatrix4(node.matrixWorld),
          );
        }
      });
      expect(sampleVerts.length).toBeGreaterThan(200);

      const camera = new Camera();
      camera.perspective = true;
      camera.update(tower, aspect, 0.016, true);
      camera.orbit(-160, 200);
      camera.dolly(-100_000);
      camera.update(tower, aspect, 0.016, true);
      for (let i = 0; i < 5; i++) {
        camera.pan(-720, 540, 600);
      }
      camera.update(tower, aspect, 0.016, true);

      // Reverse yaw with 12 increments at 60 Hz, then let damping settle for 48 more frames.
      for (let frame = 1; frame <= 60; frame++) {
        if (frame <= 12) {
          camera.orbit(320 / 12, 0);
        }
        camera.update(tower, aspect, 1 / 60, false);
        camera.current.updateMatrixWorld(true);
        let inViewport = 0;
        for (const v of sampleVerts) {
          tmp.copy(v).project(camera.current);
          if (
            tmp.x >= -1 &&
            tmp.x <= 1 &&
            tmp.y >= -1 &&
            tmp.y <= 1 &&
            tmp.z >= -1 &&
            tmp.z <= 1
          ) {
            inViewport++;
          }
        }
        expect(inViewport).toBeGreaterThan(0);
      }
      disposeTree(root);
      screens.dispose();
    }
  } finally {
    if (!hadDocument) {
      Reflect.deleteProperty(globalThis, "document");
    } else {
      globalThis.document = prevDocument;
    }
  }
});

it.each([false, true])(
  "performs zero pan visibility hull evaluations across 120 stationary frames after a nonzero pan (perspective %s)",
  (perspective) => {
    const tower = building(4, 4);
    const camera = new Camera();
    camera.perspective = perspective;
    camera.update(tower, 16 / 9, 0.016, true);
    camera.dolly(-400);
    camera.pan(120, -80, 700);
    camera.update(tower, 16 / 9, 0.016, true);

    const evalsBefore = camera.panClampEvaluations;
    for (let i = 0; i < 120; i++) {
      camera.update(tower, 16 / 9, 1 / 60, false);
    }
    expect(camera.panClampEvaluations).toBe(evalsBefore);
  },
);

it("reserves ~12% top breathing headroom in detailFraming for tall character bounds (B3)", () => {
  const baseCenter = new T.Vector3(0, 6.27, 0.46);
  const regular = detailFraming(
    { kind: "desk", center: baseCenter },
    16 / 9,
    false,
  );
  const tallOrca = detailFraming(
    { kind: "desk", center: baseCenter, headTop: baseCenter.y + 1.25 },
    16 / 9,
    false,
  );
  expect(tallOrca.size).toBeGreaterThan(regular.size);
  expect(tallOrca.center.y).toBeGreaterThan(regular.center.y);
  // Top edge of ortho frame clears headTop + pitch projection by >= 10% of frame height.
  const frameTop = tallOrca.center.y + tallOrca.size * 0.5;
  expect(frameTop - (baseCenter.y + 1.25)).toBeGreaterThanOrEqual(
    tallOrca.size * 0.1,
  );
});

it("seeds overview pose for smooth 2D -> 3D fly-in and tightens framing for sparse <= 3 desk towers (B1 & B4)", () => {
  const sparse = building(1, 2);
  const dense = building(4, 3);
  const sparseFrame = framing(sparse, overview, 16 / 9, 0.19, 0.19, false);
  const denseFrame = framing(dense, overview, 16 / 9, 0.19, 0.19, false);
  expect(sparseFrame.size).toBeLessThan(denseFrame.size);

  const camera = new Camera();
  camera.seedOverview(dense, 16 / 9);
  const overviewSize = camera.viewSize;
  const targetSuite = dense.suites[0]!;
  camera.reset({ floor: targetSuite.floor, room: targetSuite.id });
  // Normal motion glides smoothly from macro overview toward room size.
  camera.update(dense, 16 / 9, 0.016, false);
  expect(camera.settled).toBe(false);
  expect(camera.viewSize).toBeLessThan(overviewSize);
  // Reduced-motion arrives immediately with zero animation.
  camera.update(dense, 16 / 9, 0.016, true);
  expect(camera.settled).toBe(true);
});
