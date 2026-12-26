// @vitest-environment jsdom

import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LiveStudioSnapshotResponse } from "@/features/live-studio/types";

import { buildTowerSpatialPlan } from "./plan";
import {
  AgentTowerStageController,
  type StageRendererLike,
} from "./stage-controller";
import { buildTowerViewModel } from "./tower-data-adapter";

function makeFakeRenderer() {
  const domElement = document.createElement("canvas");
  domElement.getBoundingClientRect = () => ({
    width: 960,
    height: 600,
    left: 0,
    top: 0,
    right: 960,
    bottom: 600,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });

  const render = vi.fn();
  const dispose = vi.fn();
  const forceContextLoss = vi.fn();
  const setPixelRatio = vi.fn();
  const setSize = vi.fn();

  const renderer: StageRendererLike = {
    domElement,
    outputColorSpace: THREE.SRGBColorSpace,
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1,
    setPixelRatio,
    setSize,
    render,
    dispose,
    forceContextLoss,
  };
  return { renderer, render, dispose, setPixelRatio, setSize };
}

function makeContainer(width = 960, height = 600): HTMLDivElement {
  const el = document.createElement("div");
  el.getBoundingClientRect = () => ({
    width,
    height,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  document.body.appendChild(el);
  return el;
}

function makeSnapshot(
  novaState: "working" | "needs_you" = "working",
  options?: {
    readonly handoffEdges?: LiveStudioSnapshotResponse["handoff_edges"];
    readonly agentCount?: number;
    readonly scale?: "auto" | "loft" | "tower";
  },
) {
  const extraCount = Math.max(0, (options?.agentCount ?? 2) - 2);
  const extraAgents = Array.from({ length: extraCount }, (_, idx) => ({
    actor_id: `actor-extra-${idx}`,
    avatar_key: "figure:band_04:698470",
    compacting: false,
    display_name: `Extra ${idx}`,
    error_streak: 0,
    role: "Builder",
    state: "working" as const,
    updated_at: "2026-12-26T00:00:00Z",
  }));
  const handoffEdges = options?.handoffEdges ?? [];
  const snapshot: LiveStudioSnapshotResponse = {
    agents: [
      {
        actor_id: "actor-am",
        avatar_key: "figure:polar_bear:BA4734",
        compacting: false,
        display_name: "Another Me",
        error_streak: 0,
        role: "Lead",
        state: "working",
        updated_at: "2026-12-26T00:00:00Z",
      },
      {
        actor_id: "actor-nova",
        avatar_key: "figure:pelican:3D618B",
        compacting: false,
        display_name: "Nova",
        error_streak: 0,
        role: "Coordinator",
        state: novaState,
        updated_at: "2026-12-26T00:00:00Z",
      },
      ...extraAgents,
    ],
    generated_at: "2026-12-26T00:00:00Z",
    handoff_edges: handoffEdges,
    studio_lighting: "day",
  };
  const viewModel = buildTowerViewModel({ snapshot });
  const plan = buildTowerSpatialPlan(
    viewModel.agents,
    viewModel.handoffEdges,
    options?.scale ?? "loft",
  );
  return { viewModel, plan };
}

describe("AgentTowerStageController real 3D engine lifecycle (stage-controller.ts)", () => {
  const origVisibilityDesc = Object.getOwnPropertyDescriptor(
    document,
    "visibilityState",
  );
  let visibilityValue: DocumentVisibilityState = "visible";

  beforeEach(() => {
    vi.useFakeTimers();
    visibilityValue = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityValue,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
    if (origVisibilityDesc) {
      Object.defineProperty(document, "visibilityState", origVisibilityDesc);
    }
  });

  it("enforces the 60 / 30 / 0 fps power state machine across idle, interaction, and hidden states", () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    const cafSpy = vi.fn();
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    window.cancelAnimationFrame = cafSpy;

    try {
      const container = makeContainer(1200, 640);
      const fake = makeFakeRenderer();
      const controller = new AgentTowerStageController(
        container,
        {
          onSelect: vi.fn(),
          onBadgesChange: vi.fn(),
        },
        { rendererFactory: () => fake.renderer },
      );

      const { plan, viewModel } = makeSnapshot("working");
      controller.updateScene({
        plan,
        viewModel,
        theme: "loft",
        reducedMotion: false,
        rebuildArchitecture: true,
        resetCamera: true,
      });

      // Immediately after scene mount, mode is `live` (60fps rAF)
      expect(controller.powerMode).toBe("live");
      expect(fake.render).toHaveBeenCalledTimes(1);

      // Advance > 4000ms with no user interaction (and camera already settled) -> drops to `ambient` (30fps setTimeout)
      vi.advanceTimersByTime(4500);
      expect(controller.powerMode).toBe("ambient");

      // Fire one queued rAF callback -> it re-schedules as setTimeout (ambient) instead of rAF
      const pendingRaf = rafCallbacks.shift();
      pendingRaf?.(performance.now());
      expect(controller.powerMode).toBe("ambient");
      const rendersBeforeAmbient = fake.render.mock.calls.length;
      vi.advanceTimersByTime(40);
      expect(fake.render.mock.calls.length).toBeGreaterThan(
        rendersBeforeAmbient,
      );

      // Pointer interaction wakes controller immediately back to `live` (60fps)
      fake.renderer.domElement.dispatchEvent(
        new PointerEvent("pointerdown", { clientX: 200, clientY: 200 }),
      );
      expect(controller.powerMode).toBe("live");

      // Entering `hidden` cancels pending ticks and performs 0 render() calls on updateScene
      visibilityValue = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(controller.powerMode).toBe("hidden");
      expect(cafSpy).toHaveBeenCalled();

      const rendersWhileVisible = fake.render.mock.calls.length;
      const next = makeSnapshot("needs_you");
      controller.updateScene({
        plan: next.plan,
        viewModel: next.viewModel,
        theme: "loft",
        reducedMotion: false,
        rebuildArchitecture: false,
        resetCamera: false,
      });
      vi.advanceTimersByTime(500);
      expect(fake.render.mock.calls.length).toBe(rendersWhileVisible);

      // Returning visible renders cleanly on resume
      visibilityValue = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(fake.render.mock.calls.length).toBeGreaterThan(
        rendersWhileVisible,
      );

      controller.dispose();
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
    }
  });

  it("updates live agent screen states without rebuilding geometry or resetting camera orbit", () => {
    const container = makeContainer(1200, 640);
    const fake = makeFakeRenderer();
    const controller = new AgentTowerStageController(
      container,
      {
        onSelect: vi.fn(),
        onBadgesChange: vi.fn(),
      },
      { rendererFactory: () => fake.renderer },
    );

    const first = makeSnapshot("working");
    controller.updateScene({
      plan: first.plan,
      viewModel: first.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });

    const initialBuilt = controller.builtScene!;
    const disposeSpy = vi.spyOn(initialBuilt, "dispose");
    const screenUpdateSpy = vi.spyOn(initialBuilt, "updateScreenStates");

    // Orbit camera away from default panorama
    controller.nudgeOrbit(0.25, 0.1, 0.4);
    const camPosBefore = controller.camera.position.clone();

    // Live status update with rebuildArchitecture: false
    const second = makeSnapshot("needs_you");
    controller.updateScene({
      plan: second.plan,
      viewModel: second.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: false,
      resetCamera: false,
    });

    expect(controller.builtScene).toBe(initialBuilt);
    expect(disposeSpy).not.toHaveBeenCalled();
    expect(screenUpdateSpy).toHaveBeenCalledTimes(1);
    expect(controller.camera.zoom).toBeCloseTo(1.4, 2);
    expect(controller.camera.position.distanceTo(camPosBefore)).toBeGreaterThan(
      0.1,
    );

    controller.dispose();
  });

  it("ignores Cmd/Ctrl+0 and editable inputs on keydown, while bare 0 calls onResetView", () => {
    const container = makeContainer(1200, 640);
    const fake = makeFakeRenderer();
    const onResetView = vi.fn();
    const controller = new AgentTowerStageController(
      container,
      {
        onSelect: vi.fn(),
        onBadgesChange: vi.fn(),
        onResetView,
      },
      { rendererFactory: () => fake.renderer },
    );

    const first = makeSnapshot("working");
    controller.updateScene({
      plan: first.plan,
      viewModel: first.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });

    // Cmd+0 / Ctrl+0 / Alt+0 must NOT hijack browser zoom
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "0", metaKey: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "0", ctrlKey: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "0", altKey: true }),
    );
    expect(onResetView).not.toHaveBeenCalled();

    // Typing "0" inside an input or contentEditable must NOT reset view
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "0", bubbles: true }),
    );
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    Object.defineProperty(editable, "isContentEditable", { value: true });
    document.body.appendChild(editable);
    editable.dispatchEvent(
      new KeyboardEvent("keydown", { key: "0", bubbles: true }),
    );
    expect(onResetView).not.toHaveBeenCalled();

    // Bare "0" resets camera and fires onResetView to sync focusFloorId
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "0" }));
    expect(onResetView).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it("expands orthographic frustum on narrow 390x590 mobile viewports so horizontal building width never clips", () => {
    const mobileContainer = makeContainer(358, 590);
    const fake = makeFakeRenderer();
    const controller = new AgentTowerStageController(
      mobileContainer,
      {
        onSelect: vi.fn(),
        onBadgesChange: vi.fn(),
      },
      { rendererFactory: () => fake.renderer },
    );

    const { plan, viewModel } = makeSnapshot("working");
    controller.updateScene({
      plan,
      viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });

    // Horizontal frustum half-width must comfortably cover projected Loft + courtyard (> 10.5 world units)
    expect(controller.camera.right).toBeGreaterThan(10.5);
    expect(controller.camera.left).toBeLessThan(-10.5);

    controller.dispose();
  });

  it("keeps ambient powerMode across passive updateScene refreshes after idle timeout or window blur and reuses unchanged handoff TubeGeometry", () => {
    const container = makeContainer(1200, 640);
    const fake = makeFakeRenderer();
    const controller = new AgentTowerStageController(
      container,
      {
        onSelect: vi.fn(),
        onBadgesChange: vi.fn(),
      },
      { rendererFactory: () => fake.renderer },
    );

    const handoffEdges = [
      {
        from_actor_id: "actor-am",
        to_actor_id: "actor-nova",
        kind: "recent_handoff" as const,
        room_id: "room-1",
      },
    ];
    const first = makeSnapshot("working", { handoffEdges });
    controller.updateScene({
      plan: first.plan,
      viewModel: first.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });

    const initialArcMesh = controller.builtScene!.handoffArcsGroup
      .children[0] as THREE.Mesh;
    expect(initialArcMesh).toBeDefined();
    const arcGeoDisposeSpy = vi.spyOn(initialArcMesh.geometry, "dispose");

    // 1. After idle timeout (> 4s), passive refresh stays in ambient (never bounces back to live)
    vi.advanceTimersByTime(4500);
    expect(controller.powerMode).toBe("ambient");

    const passive1 = makeSnapshot("needs_you", { handoffEdges });
    controller.updateScene({
      plan: passive1.plan,
      viewModel: passive1.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: false,
      resetCamera: false,
    });
    expect(controller.powerMode).toBe("ambient");
    expect(controller.builtScene!.handoffArcsGroup.children[0]).toBe(
      initialArcMesh,
    );
    expect(arcGeoDisposeSpy).not.toHaveBeenCalled();

    // 2. Wake via pointer interaction, then blur window -> passive refresh stays ambient
    fake.renderer.domElement.dispatchEvent(
      new PointerEvent("pointerdown", { clientX: 120, clientY: 120 }),
    );
    expect(controller.powerMode).toBe("live");

    window.dispatchEvent(new Event("blur"));
    expect(controller.powerMode).toBe("ambient");

    const passive2 = makeSnapshot("working", { handoffEdges });
    controller.updateScene({
      plan: passive2.plan,
      viewModel: passive2.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: false,
      resetCamera: false,
    });
    expect(controller.powerMode).toBe("ambient");
    expect(controller.builtScene!.handoffArcsGroup.children[0]).toBe(
      initialArcMesh,
    );
    expect(arcGeoDisposeSpy).not.toHaveBeenCalled();

    controller.dispose();
  });

  it("caps single-floor focus zoom on narrow 358x590 portrait viewports while giving full zoom on 1280x720 desktop", () => {
    const portraitContainer = makeContainer(358, 590);
    const portraitFake = makeFakeRenderer();
    const portraitController = new AgentTowerStageController(
      portraitContainer,
      {
        onSelect: vi.fn(),
        onBadgesChange: vi.fn(),
      },
      { rendererFactory: () => portraitFake.renderer },
    );

    const tower = makeSnapshot("working", { agentCount: 10, scale: "tower" });
    portraitController.updateScene({
      plan: tower.plan,
      viewModel: tower.viewModel,
      theme: "midnight",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });
    portraitController.setFocusFloor("2F");
    expect(portraitController.targetZoom).toBeGreaterThanOrEqual(1.02);
    expect(portraitController.targetZoom).toBeLessThan(1.48);

    // Advance one tick so reducedMotion snaps camera and verify floor + elevator corners stay inside [-0.98, +0.98] NDC
    vi.advanceTimersByTime(40);
    const f2 = tower.plan.floorById.get("2F")!;
    const corners = [
      new THREE.Vector3(
        -tower.plan.footprintWidth / 2,
        f2.yBase,
        tower.plan.footprintDepth / 2,
      ),
      new THREE.Vector3(
        tower.plan.elevatorX + 0.82,
        f2.yBase,
        tower.plan.elevatorZ - 0.82,
      ),
    ];
    for (const corner of corners) {
      corner.project(portraitController.camera);
      expect(corner.x).toBeGreaterThanOrEqual(-0.98);
      expect(corner.x).toBeLessThanOrEqual(0.98);
    }

    const desktopContainer = makeContainer(1280, 720);
    const desktopFake = makeFakeRenderer();
    const desktopController = new AgentTowerStageController(
      desktopContainer,
      {
        onSelect: vi.fn(),
        onBadgesChange: vi.fn(),
      },
      { rendererFactory: () => desktopFake.renderer },
    );
    desktopController.updateScene({
      plan: tower.plan,
      viewModel: tower.viewModel,
      theme: "midnight",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });
    desktopController.setFocusFloor("2F");
    expect(desktopController.targetZoom).toBeCloseTo(1.48, 2);

    portraitController.dispose();
    desktopController.dispose();
  });

  it("synchronizes focusFloorId, onResetView, upper-floor visibility, and camera target across structureSignature changes (Loft -> Tower)", () => {
    const container = makeContainer(1280, 720);
    const fake = makeFakeRenderer();
    const onResetView = vi.fn();
    const controller = new AgentTowerStageController(
      container,
      {
        onSelect: vi.fn(),
        onBadgesChange: vi.fn(),
        onResetView,
      },
      { rendererFactory: () => fake.renderer },
    );

    const loft = makeSnapshot("working", { agentCount: 8, scale: "auto" });
    expect(loft.plan.scale).toBe("loft");
    controller.updateScene({
      plan: loft.plan,
      viewModel: loft.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });

    // Focus 2F in Loft mode
    controller.setFocusFloor("2F");
    expect(controller.focusFloorId).toBe("2F");
    expect(controller.targetZoom).toBeCloseTo(1.24, 2);
    expect(onResetView).not.toHaveBeenCalled();

    // Roster grows 8 -> 9 auto-switching Loft -> Tower (structureSignature changes, resetCamera: true)
    const tower = makeSnapshot("working", { agentCount: 9, scale: "auto" });
    expect(tower.plan.scale).toBe("tower");
    controller.updateScene({
      plan: tower.plan,
      viewModel: tower.viewModel,
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: true,
      resetCamera: true,
    });

    // Focus floor resets to null, React callback fires, camera returns to panorama zoom 1.0,
    // and every floor (including 3F & RT above 2F) stays fully visible at its baseY!
    expect(controller.focusFloorId).toBeNull();
    expect(onResetView).toHaveBeenCalledTimes(1);
    expect(controller.targetZoom).toBeCloseTo(1.0, 2);
    expect(controller.camera.zoom).toBeCloseTo(1.0, 2);

    for (const fg of controller.builtScene!.floorGroups) {
      expect(fg.group.visible).toBe(true);
      expect(fg.group.position.y).toBeCloseTo(fg.baseY, 2);
    }

    controller.dispose();
  });

  it("cleans up renderer, DOM canvas, and listeners if constructor fails during initial resize", () => {
    const container = makeContainer(960, 600);
    const fake = makeFakeRenderer();
    fake.setSize.mockImplementation(() => {
      throw new Error("Simulated resize failure");
    });

    expect(
      () =>
        new AgentTowerStageController(
          container,
          {
            onSelect: vi.fn(),
            onBadgesChange: vi.fn(),
          },
          { rendererFactory: () => fake.renderer },
        ),
    ).toThrow("Simulated resize failure");

    expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("uses the latest plan for empty, joining, and departing crews without rebuilding", () => {
    const fake = makeFakeRenderer();
    const container = makeContainer();
    const controller = new AgentTowerStageController(
      container,
      { onSelect: vi.fn(), onBadgesChange: vi.fn() },
      { rendererFactory: () => fake.renderer },
    );
    const empty = buildTowerViewModel({});
    const full = makeSnapshot().viewModel;
    const update = (viewModel: typeof full) =>
      controller.updateScene({
        plan: buildTowerSpatialPlan(viewModel.agents, [], "loft"),
        viewModel,
        theme: "loft",
        reducedMotion: true,
        rebuildArchitecture: false,
      });
    update(empty);
    const built = controller.builtScene!;
    const crew = built.root.getObjectByName("agent-tower-crew")!;
    expect(crew.children).toHaveLength(0);
    update(full);
    expect(crew.children).toHaveLength(2);
    update(empty);
    expect(crew.children).toHaveLength(0);
    update(full);
    expect(crew.children).toHaveLength(2);
    expect(controller.builtScene).toBe(built);
    controller.dispose();
    expect(container.querySelector("canvas")).toBeNull();
    expect(fake.renderer.forceContextLoss).toHaveBeenCalledOnce();
  });

  it("releases a context when atlas setup fails and can remount on the same host", () => {
    const container = makeContainer();
    const first = makeFakeRenderer();
    const callbacks = { onSelect: vi.fn(), onBadgesChange: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementationOnce(
      () => {
        throw new Error("atlas unavailable");
      },
    );
    expect(
      () =>
        new AgentTowerStageController(container, callbacks, {
          rendererFactory: () => first.renderer,
        }),
    ).toThrow("atlas unavailable");
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(first.renderer.forceContextLoss).toHaveBeenCalledOnce();
    const next = makeFakeRenderer();
    const controller = new AgentTowerStageController(container, callbacks, {
      rendererFactory: () => next.renderer,
    });
    expect(container.querySelectorAll("canvas")).toHaveLength(1);
    controller.dispose();
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("ignores horizontal wheel input without changing camera zoom", () => {
    const fake = makeFakeRenderer();
    const controller = new AgentTowerStageController(
      makeContainer(),
      { onSelect: vi.fn(), onBadgesChange: vi.fn() },
      { rendererFactory: () => fake.renderer },
    );
    const initialZoom = controller.targetZoom;
    const wheel = new WheelEvent("wheel", {
      cancelable: true,
      deltaX: 25,
      deltaY: 0,
    });
    fake.renderer.domElement.dispatchEvent(wheel);
    expect(controller.targetZoom).toBe(initialZoom);
    expect(wheel.defaultPrevented).toBe(false);
    controller.dispose();
    controller.dispose();
    expect(fake.renderer.forceContextLoss).toHaveBeenCalledOnce();
  });

  it("stops tracking a cancelled drag without selecting a target", () => {
    const fake = makeFakeRenderer();
    const onSelect = vi.fn();
    const controller = new AgentTowerStageController(
      makeContainer(),
      { onSelect, onBadgesChange: vi.fn() },
      { rendererFactory: () => fake.renderer },
    );
    controller.updateScene({
      ...makeSnapshot(),
      theme: "loft",
      reducedMotion: true,
      rebuildArchitecture: true,
    });
    const pointer = (type: string, id: number, x: number) =>
      fake.renderer.domElement.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: id,
          clientX: x,
          clientY: 60,
          button: 0,
        }),
      );
    pointer("pointerdown", 1, 100);
    pointer("pointerup", 2, 100);
    pointer("pointercancel", 1, 100);
    pointer("pointerup", 1, 100);
    expect(onSelect).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("finishes a meeting route across repeated live refreshes on the same floors", () => {
    const fake = makeFakeRenderer();
    const controller = new AgentTowerStageController(
      makeContainer(),
      { onSelect: vi.fn(), onBadgesChange: vi.fn() },
      { rendererFactory: () => fake.renderer },
    );
    const { viewModel, plan } = makeSnapshot();
    const opts = {
      theme: "loft" as const,
      reducedMotion: false,
      rebuildArchitecture: false,
    };
    controller.updateScene({ ...opts, viewModel, plan });
    const agents = viewModel.agents.map((agent) => ({
      ...agent,
      roomId: "room-a",
      isGroupRoom: true,
    }));
    const next = buildTowerSpatialPlan(agents, [], "loft");
    const rig = controller.builtScene!.root.getObjectByName(
      "agent-figure:actor-nova",
    )!;
    const target = next.placements.get("actor-nova")!;
    expect(target.activeFloorId).toBe("1F");
    for (let i = 0; i < 70; i++) {
      controller.updateScene({
        ...opts,
        viewModel: { ...viewModel, agents },
        plan: next,
      });
      vi.advanceTimersByTime(300);
    }
    expect(rig.position.y).toBeCloseTo(next.floorById.get("1F")!.yBase);
    expect(rig.position.x).toBeCloseTo(target.activePosition.x);
    expect(rig.position.z).toBeCloseTo(target.activePosition.z);
    controller.dispose();
  });
});
