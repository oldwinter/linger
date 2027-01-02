import * as T from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import type { FigureBounds, FigureInstance } from "../figure-model";

const {
  acquireSharedFigureCacheMock,
  instantiateMock,
  releaseSharedFigureCacheMock,
  rendererInstances,
  sceneInstances,
} = vi.hoisted(() => ({
  acquireSharedFigureCacheMock: vi.fn(),
  instantiateMock: vi.fn(),
  releaseSharedFigureCacheMock: vi.fn(),
  rendererInstances: [] as Array<{
    readonly dispose: ReturnType<typeof vi.fn>;
    readonly forceContextLoss: ReturnType<typeof vi.fn>;
    readonly render: ReturnType<typeof vi.fn>;
    readonly renderLists: { readonly dispose: ReturnType<typeof vi.fn> };
    readonly setDrawingBufferSize: ReturnType<typeof vi.fn>;
    toneMapping: number;
    toneMappingExposure: number;
  }>,
  sceneInstances: [] as T.Scene[],
}));

vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof import("three")>();
  class MockWebGLRenderer {
    toneMapping = 0;
    toneMappingExposure = 1;
    renderLists = { dispose: vi.fn() };
    setDrawingBufferSize = vi.fn();
    render = vi.fn();
    dispose = vi.fn();
    forceContextLoss = vi.fn();

    constructor() {
      rendererInstances.push(this);
    }
  }
  class MockPMREMGenerator {
    fromScene = vi.fn(() => ({
      dispose: vi.fn(),
      texture: new actual.Texture(),
    }));
    dispose = vi.fn();
  }
  class TrackedScene extends actual.Scene {
    constructor() {
      super();
      sceneInstances.push(this);
    }
  }
  return {
    ...actual,
    PMREMGenerator: MockPMREMGenerator,
    Scene: TrackedScene,
    WebGLRenderer: MockWebGLRenderer,
  };
});

vi.mock("three/examples/jsm/environments/RoomEnvironment.js", () => ({
  RoomEnvironment: class MockRoomEnvironment {
    dispose = vi.fn();
  },
}));

vi.mock("../../geometry", () => ({
  disposeTree: vi.fn(),
  texture: vi.fn(() => new T.Texture()),
}));

vi.mock("../figure-model", () => ({
  acquireSharedFigureCache: acquireSharedFigureCacheMock,
  loadFigure: vi.fn(),
  releaseSharedFigureCache: releaseSharedFigureCacheMock,
}));

import { disposeTree } from "../../geometry";
import { createTurntable, disposePooledTurntable } from "./turntable";

interface Deferred<TValue> {
  readonly promise: Promise<TValue>;
  readonly resolve: (value: TValue) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<TValue>(): Deferred<TValue> {
  let resolve!: (value: TValue) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<TValue>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeFigureInstance(id: string): FigureInstance & {
  readonly releaseMock: ReturnType<typeof vi.fn>;
} {
  const root = new T.Group();
  root.name = `figure:${id}`;
  const releaseMock = vi.fn(() => {
    root.removeFromParent();
  });
  const bounds: FigureBounds = {
    actorScale: 1,
    center: new T.Vector3(0, 0.8, 0),
    deskOffset: new T.Vector3(0, 0, 0),
    deskScale: 1,
    groundOffset: 0,
    height: 1.6,
    max: new T.Vector3(0.5, 1.6, 0.5),
    min: new T.Vector3(-0.5, 0, -0.5),
    size: new T.Vector3(1, 1.6, 1),
  };
  return {
    bounds,
    id,
    release: releaseMock,
    releaseMock,
    root,
  };
}

function makeCanvas(): HTMLCanvasElement {
  const mockGl = {
    isContextLost: vi.fn(() => false),
  } as unknown as WebGL2RenderingContext;
  const listeners = new Map<string, Set<EventListener>>();
  const canvas = {
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    }),
    clientHeight: 160,
    clientWidth: 320,
    getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
    height: 160,
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    }),
    width: 320,
  };
  return canvas as unknown as HTMLCanvasElement;
}

describe("createTurntable(..., { useSharedCache: true }) concurrency and ref-count lifecycle", () => {
  beforeEach(() => {
    rendererInstances.length = 0;
    sceneInstances.length = 0;
    vi.clearAllMocks();
    acquireSharedFigureCacheMock.mockReturnValue({
      instantiate: instantiateMock,
    });
    defineGlobalProperty(globalThis, "window", {
      configurable: true,
      value: { devicePixelRatio: 1 },
    });
    defineGlobalProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: class MockResizeObserver {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cancels and releases stale in-flight show() instances when superseded by a newer figure and never attaches stale meshes", async () => {
    const bandDeferred = createDeferred<FigureInstance>();
    const beatDeferred = createDeferred<FigureInstance>();
    instantiateMock.mockImplementation((id: string) => {
      if (id === "band_01") return bandDeferred.promise;
      if (id === "beat_12") return beatDeferred.promise;
      throw new Error(`Unexpected figure id: ${id}`);
    });

    const canvas = makeCanvas();
    const onLost = vi.fn();
    const turntable = createTurntable(canvas, onLost, { useSharedCache: true });

    expect(acquireSharedFigureCacheMock).toHaveBeenCalledTimes(1);
    expect(releaseSharedFigureCacheMock).toHaveBeenCalledTimes(0);

    const firstController = new AbortController();
    const secondController = new AbortController();

    // Rapidly request band_01, then supersede with beat_12 before band_01 resolves.
    const showFirst = turntable.show("band_01", 18, firstController.signal);
    const showSecond = turntable.show("beat_12", 42, secondController.signal);

    const bandInstance = makeFigureInstance("band_01");
    const beatInstance = makeFigureInstance("beat_12");

    // Resolve beat_12 first -> attaches beat_12 to the active scene.
    beatDeferred.resolve(beatInstance);
    await showSecond;

    const activeScene = sceneInstances[0]!;
    expect(activeScene.children).toContain(beatInstance.root);
    expect(beatInstance.releaseMock).toHaveBeenCalledTimes(0);

    // Resolve stale band_01 afterward -> must release immediately and NEVER attach to scene.
    bandDeferred.resolve(bandInstance);
    await showFirst;

    expect(bandInstance.releaseMock).toHaveBeenCalledTimes(1);
    expect(activeScene.children).not.toContain(bandInstance.root);
    expect(activeScene.children).toContain(beatInstance.root);
    expect(beatInstance.releaseMock).toHaveBeenCalledTimes(0);

    // Dispose releases the active FigureInstance and decrements shared cache ref-count exactly once.
    turntable.dispose();
    expect(beatInstance.releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseSharedFigureCacheMock).toHaveBeenCalledTimes(1);
    expect(rendererInstances[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(rendererInstances[0]!.forceContextLoss).toHaveBeenCalledTimes(1);

    // Idempotent double-dispose must NOT double-release shared cache or active instances.
    turntable.dispose();
    expect(beatInstance.releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseSharedFigureCacheMock).toHaveBeenCalledTimes(1);
  });

  it("releases a late-resolving show() instance immediately if turntable was already disposed", async () => {
    const lateDeferred = createDeferred<FigureInstance>();
    instantiateMock.mockReturnValue(lateDeferred.promise);

    const turntable = createTurntable(makeCanvas(), vi.fn(), {
      useSharedCache: true,
    });
    const controller = new AbortController();
    const pendingShow = turntable.show("note_01", 18, controller.signal);

    // Dispose before instantiate resolves.
    turntable.dispose();
    expect(releaseSharedFigureCacheMock).toHaveBeenCalledTimes(1);

    const lateInstance = makeFigureInstance("note_01");
    lateDeferred.resolve(lateInstance);
    await pendingShow;

    expect(lateInstance.releaseMock).toHaveBeenCalledTimes(1);
    expect(sceneInstances[0]!.children).not.toContain(lateInstance.root);
    expect(releaseSharedFigureCacheMock).toHaveBeenCalledTimes(1);
  });

  it("reuses a single pooled WebGLRenderer across open/close cycles and severs detached canvas from closing host", async () => {
    const appendChildren: unknown[] = [];
    const removeMock = vi.fn(() => {
      appendChildren.length = 0;
    });
    const mockGl = {
      isContextLost: vi.fn(() => false),
    } as unknown as WebGL2RenderingContext;
    const mockPooledCanvas = {
      addEventListener: vi.fn(),
      className: "",
      clientHeight: 180,
      clientWidth: 260,
      getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
      height: 180,
      remove: removeMock,
      removeEventListener: vi.fn(),
      width: 260,
    };
    const makeHost = () =>
      ({
        append: vi.fn((child: unknown) => {
          appendChildren.push(child);
        }),
        clientHeight: 180,
        clientWidth: 260,
        ownerDocument: {
          createElement: vi.fn(() => mockPooledCanvas),
        },
      }) as unknown as HTMLElement;

    const instA = makeFigureInstance("band_01");
    const instB = makeFigureInstance("beat_12");
    instantiateMock.mockResolvedValueOnce(instA).mockResolvedValueOnce(instB);

    try {
      const host1 = makeHost();
      const t1 = createTurntable(host1, vi.fn(), {
        pooled: true,
        useSharedCache: true,
      });
      await t1.show("band_01", 18, new AbortController().signal);
      expect(rendererInstances).toHaveLength(1);
      expect(appendChildren).toHaveLength(1);

      // Closing first popover detaches pooled canvas without destroying WebGL2.
      t1.dispose();
      expect(instA.releaseMock).toHaveBeenCalledTimes(1);
      expect(removeMock).toHaveBeenCalledTimes(1);
      expect(appendChildren).toHaveLength(0);
      expect(rendererInstances[0]!.dispose).toHaveBeenCalledTimes(0);

      // Re-opening second popover reuses the exact same pooled WebGLRenderer.
      const host2 = makeHost();
      const t2 = createTurntable(host2, vi.fn(), {
        pooled: true,
        useSharedCache: true,
      });
      await t2.show("beat_12", 24, new AbortController().signal);
      expect(rendererInstances).toHaveLength(1);
      expect(appendChildren).toHaveLength(1);

      t2.dispose();
      expect(instB.releaseMock).toHaveBeenCalledTimes(1);
      expect(removeMock).toHaveBeenCalledTimes(2);
    } finally {
      disposePooledTurntable();
    }
    expect(rendererInstances[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(rendererInstances[0]!.forceContextLoss).toHaveBeenCalledTimes(1);
    expect(mockPooledCanvas.width).toBe(0);
    expect(mockPooledCanvas.height).toBe(0);
  });

  it("keeps caller/React-owned canvas connected on dispose and context loss while removing host-created canvases (P0-1)", () => {
    const reactRemove = vi.fn();
    const listeners = new Map<string, Set<EventListener>>();
    const mockGl = {
      isContextLost: vi.fn(() => false),
    } as unknown as WebGL2RenderingContext;
    const reactCanvas = {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      clientHeight: 160,
      clientWidth: 320,
      getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
      height: 160,
      isConnected: true,
      remove: reactRemove,
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      }),
      width: 320,
    } as unknown as HTMLCanvasElement;

    const onLost = vi.fn();
    const t = createTurntable(reactCanvas, onLost);
    // StrictMode / context-loss disposal must zero buffer dimensions WITHOUT removing React's <canvas>.
    for (const fn of listeners.get("webglcontextlost") ?? []) {
      fn(new Event("webglcontextlost"));
    }
    expect(onLost).toHaveBeenCalledTimes(1);
    t.dispose();
    expect(reactCanvas.width).toBe(0);
    expect(reactCanvas.height).toBe(0);
    expect(reactRemove).not.toHaveBeenCalled();
    expect(reactCanvas.isConnected).toBe(true);

    // Non-pooled host-container mode DOES remove the canvas it created internally.
    const hostRemove = vi.fn();
    const ownedCanvas = {
      addEventListener: vi.fn(),
      className: "",
      clientHeight: 180,
      clientWidth: 240,
      getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
      height: 180,
      remove: hostRemove,
      removeEventListener: vi.fn(),
      width: 240,
    };
    const hostDiv = {
      append: vi.fn(),
      clientHeight: 180,
      clientWidth: 240,
      ownerDocument: {
        createElement: vi.fn(() => ownedCanvas),
      },
    } as unknown as HTMLElement;
    const hosted = createTurntable(hostDiv, vi.fn(), { pooled: false });
    hosted.dispose();
    expect(ownedCanvas.width).toBe(0);
    expect(ownedCanvas.height).toBe(0);
    expect(hostRemove).toHaveBeenCalledTimes(1);
  });

  it("detaches mounted shared FigureCache instances BEFORE destroying the pooled scene on context loss and pagehide (P1-4)", async () => {
    const mockGl = {
      isContextLost: vi.fn(() => false),
    } as unknown as WebGL2RenderingContext;
    const listeners = new Map<string, Set<EventListener>>();
    const makeMockCanvas = () => ({
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      className: "",
      clientHeight: 180,
      clientWidth: 260,
      getContext: vi.fn((type: string) => (type === "webgl2" ? mockGl : null)),
      height: 180,
      remove: vi.fn(),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      }),
      width: 260,
    });
    const makeHost = () =>
      ({
        append: vi.fn(),
        clientHeight: 180,
        clientWidth: 260,
        ownerDocument: {
          createElement: vi.fn(makeMockCanvas),
        },
      }) as unknown as HTMLElement;

    const inst1 = makeFigureInstance("band_01");
    const inst2 = makeFigureInstance("beat_12");
    instantiateMock.mockResolvedValueOnce(inst1).mockResolvedValueOnce(inst2);

    const disposeTreeMock = vi.mocked(disposeTree);
    let inst1StillAttachedAtDispose: boolean | null = null;
    let inst2StillAttachedAtDispose: boolean | null = null;
    disposeTreeMock.mockImplementation((root: T.Object3D) => {
      if (root === sceneInstances[0]) {
        inst1StillAttachedAtDispose = root.children.includes(inst1.root);
      }
      if (root === sceneInstances[1]) {
        inst2StillAttachedAtDispose = root.children.includes(inst2.root);
      }
    });

    try {
      // Scenario 1: webglcontextlost fires while shared FigureInstance is mounted.
      const onLost = vi.fn();
      const t1 = createTurntable(makeHost(), onLost, {
        pooled: true,
        useSharedCache: true,
      });
      await t1.show("band_01", 18, new AbortController().signal);
      expect(sceneInstances[0]!.children).toContain(inst1.root);

      for (const fn of [...(listeners.get("webglcontextlost") ?? [])]) {
        fn(new Event("webglcontextlost"));
      }
      expect(onLost).toHaveBeenCalledTimes(1);
      expect(inst1.releaseMock).toHaveBeenCalledTimes(1);
      expect(inst1StillAttachedAtDispose).toBe(false);
      t1.dispose();

      // Scenario 2: pagehide / disposePooledTurntable() fires while popover is open.
      listeners.clear();
      const t2 = createTurntable(makeHost(), vi.fn(), {
        pooled: true,
        useSharedCache: true,
      });
      await t2.show("beat_12", 24, new AbortController().signal);
      expect(sceneInstances[1]!.children).toContain(inst2.root);

      disposePooledTurntable();
      expect(inst2.releaseMock).toHaveBeenCalledTimes(1);
      expect(inst2StillAttachedAtDispose).toBe(false);
      rendererInstances[1]!.setDrawingBufferSize.mockClear();
      t2.dispose();
      expect(rendererInstances[1]!.setDrawingBufferSize).not.toHaveBeenCalled();
    } finally {
      disposePooledTurntable();
    }
  });
});
