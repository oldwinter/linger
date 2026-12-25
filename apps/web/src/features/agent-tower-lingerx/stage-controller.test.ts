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

function makeSnapshot(novaState: "working" | "needs_you" = "working") {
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
    ],
    generated_at: "2026-12-26T00:00:00Z",
    handoff_edges: [],
    studio_lighting: "day",
  };
  const viewModel = buildTowerViewModel({ snapshot });
  const plan = buildTowerSpatialPlan(viewModel.agents, [], "loft");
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
});
