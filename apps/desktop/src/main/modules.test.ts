import { describe, expect, it, vi } from "vitest";

import { startLayers, stopLayers, type Module } from "./modules.js";
import { stubModule, testHost } from "./test-support.js";

const names = (layers: readonly (readonly Module[])[]): string[][] =>
  layers.map((layer) => layer.map((m) => m.name).sort());

describe("module host", () => {
  it("starts dependencies first and peers in the same layer", () => {
    expect(
      names(
        startLayers([
          stubModule("RuntimeHost", ["BridgeClient", "WorkspaceGrants"]),
          stubModule("BridgeClient", ["Config"]),
          stubModule("WorkspaceGrants", ["Config"]),
          stubModule("Config"),
        ]),
      ),
    ).toEqual([
      ["Config"],
      ["BridgeClient", "WorkspaceGrants"],
      ["RuntimeHost"],
    ]);
  });

  it("rejects cycles and unknown dependencies", () => {
    expect(() =>
      startLayers([stubModule("A", ["B"]), stubModule("B", ["A"])]),
    ).toThrow(/cycle: A, B/);
    expect(() => startLayers([stubModule("A", ["Missing"])])).toThrow(
      /unknown module Missing/,
    );
  });

  it("stops in reverse order and abandons a stuck module", async () => {
    vi.useFakeTimers();
    try {
      const stopped: string[] = [];
      const module = (name: string, deps: string[], stuck = false): Module => ({
        ...stubModule(name, deps),
        stop: () => {
          stopped.push(name);
          return stuck ? new Promise(() => {}) : Promise.resolve();
        },
      });
      const host = testHost([
        module("Config", []),
        module("BridgeClient", ["Config"], true),
        module("RuntimeHost", ["BridgeClient"]),
      ]);
      await host.start();
      const stopping = host.stop("quit");
      await vi.advanceTimersByTimeAsync(5_000);
      await stopping;
      expect(stopped).toEqual(["RuntimeHost", "BridgeClient", "Config"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops peers in the same layer concurrently after dependents and stays idempotent", async () => {
    const events: string[] = [];
    const peerEntered = new Set<string>();
    let releasePeers!: () => void;
    const peersBarrier = new Promise<void>((resolve) => {
      releasePeers = resolve;
    });

    const host = testHost([
      {
        ...stubModule("Config"),
        stop: async () => {
          events.push("stop:Config");
        },
      },
      {
        ...stubModule("BridgeClient", ["Config"]),
        stop: async () => {
          events.push("begin:BridgeClient");
          peerEntered.add("BridgeClient");
          if (peerEntered.size === 2) releasePeers();
          await peersBarrier;
          events.push("end:BridgeClient");
        },
      },
      {
        ...stubModule("WorkspaceGrants", ["Config"]),
        stop: async () => {
          events.push("begin:WorkspaceGrants");
          peerEntered.add("WorkspaceGrants");
          if (peerEntered.size === 2) releasePeers();
          await peersBarrier;
          events.push("end:WorkspaceGrants");
          throw new Error("peer error");
        },
      },
      {
        ...stubModule("RuntimeHost", ["BridgeClient", "WorkspaceGrants"]),
        stop: async () => {
          events.push("stop:RuntimeHost");
        },
      },
    ]);

    await host.start();
    await host.stop("quit");
    expect(events[0]).toBe("stop:RuntimeHost");
    expect(peerEntered).toEqual(new Set(["BridgeClient", "WorkspaceGrants"]));
    expect(events.at(-1)).toBe("stop:Config");

    // Repeated stop() does not stop already-stopped modules again.
    events.length = 0;
    await host.stop("quit");
    expect(events).toEqual([]);
  });

  it("stops an in-flight start after the active layer and tears down started layers in reverse order", async () => {
    const events: string[] = [];
    let layer1Entered!: () => void;
    const layer1EnteredPromise = new Promise<void>((resolve) => {
      layer1Entered = resolve;
    });
    let releaseLayer1!: () => void;
    const layer1Gate = new Promise<void>((resolve) => {
      releaseLayer1 = resolve;
    });

    const host = testHost([
      {
        ...stubModule("Layer0"),
        start: async () => {
          events.push("start:Layer0");
        },
        stop: async () => {
          events.push("stop:Layer0");
        },
      },
      {
        ...stubModule("Layer1", ["Layer0"]),
        start: async () => {
          events.push("start:Layer1");
          layer1Entered();
          await layer1Gate;
        },
        stop: async () => {
          events.push("stop:Layer1");
        },
      },
      {
        ...stubModule("Layer2", ["Layer1"]),
        start: async () => {
          events.push("start:Layer2");
        },
        stop: async () => {
          events.push("stop:Layer2");
        },
      },
    ]);

    const starting = host.start();
    await layer1EnteredPromise;

    const stopping = host.stop("quit");
    // Layer1 is still starting, so nothing has been stopped yet.
    expect(events).toEqual(["start:Layer0", "start:Layer1"]);

    releaseLayer1();
    await Promise.all([starting, stopping]);

    expect(events).toEqual([
      "start:Layer0",
      "start:Layer1",
      "stop:Layer1",
      "stop:Layer0",
    ]);
  });

  it("prevents remaining layers from starting after abortStart", async () => {
    const preAbortedStarts: string[] = [];
    const preAborted = testHost([
      {
        ...stubModule("Layer0"),
        start: async () => {
          preAbortedStarts.push("Layer0");
        },
      },
    ]);
    preAborted.abortStart();
    await preAborted.start();
    expect(preAbortedStarts).toEqual([]);

    const midAbortedStarts: string[] = [];
    let layer0Entered!: () => void;
    const layer0EnteredPromise = new Promise<void>((resolve) => {
      layer0Entered = resolve;
    });
    let releaseLayer0!: () => void;
    const layer0Gate = new Promise<void>((resolve) => {
      releaseLayer0 = resolve;
    });
    const midAborted = testHost([
      {
        ...stubModule("Layer0"),
        start: async () => {
          midAbortedStarts.push("Layer0");
          layer0Entered();
          await layer0Gate;
        },
      },
      {
        ...stubModule("Layer1", ["Layer0"]),
        start: async () => {
          midAbortedStarts.push("Layer1");
        },
      },
    ]);

    const starting = midAborted.start();
    await layer0EnteredPromise;
    midAborted.abortStart();
    releaseLayer0();
    await starting;

    expect(midAbortedStarts).toEqual(["Layer0"]);
  });

  it("bounds stop while a module is hung in start, stops lower layers, and stops the late module once it resolves", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let hungEntered!: () => void;
      const hungEnteredPromise = new Promise<void>((resolve) => {
        hungEntered = resolve;
      });
      let releaseHung!: () => void;
      const hungGate = new Promise<void>((resolve) => {
        releaseHung = resolve;
      });

      const host = testHost([
        {
          ...stubModule("Layer0"),
          start: async () => {
            events.push("start:Layer0");
          },
          stop: async (reason) => {
            events.push(`stop:Layer0:${reason}`);
          },
        },
        {
          ...stubModule("Layer1Hung", ["Layer0"]),
          start: async () => {
            events.push("start:Layer1Hung");
            hungEntered();
            await hungGate;
          },
          stop: async (reason) => {
            events.push(`stop:Layer1Hung:${reason}`);
          },
        },
        {
          ...stubModule("Layer2", ["Layer1Hung"]),
          start: async () => {
            events.push("start:Layer2");
          },
          stop: async (reason) => {
            events.push(`stop:Layer2:${reason}`);
          },
        },
      ]);

      const starting = host.start();
      await hungEnteredPromise;

      const stopping = host.stop("quit");
      await vi.advanceTimersByTimeAsync(5_000);
      await stopping;

      expect(events).toEqual([
        "start:Layer0",
        "start:Layer1Hung",
        "stop:Layer0:quit",
      ]);

      // When the hung module eventually resolves, it is stopped immediately
      // and Layer2 never starts.
      releaseHung();
      await starting;

      expect(events).toEqual([
        "start:Layer0",
        "start:Layer1Hung",
        "stop:Layer0:quit",
        "stop:Layer1Hung:quit",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares a single stop pass across concurrent stop calls", async () => {
    let stopEntered!: () => void;
    const stopEnteredPromise = new Promise<void>((resolve) => {
      stopEntered = resolve;
    });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const stopSpy = vi.fn(async () => {
      stopEntered();
      await stopGate;
    });

    const host = testHost([
      {
        ...stubModule("Config"),
        stop: stopSpy,
      },
    ]);
    await host.start();

    const first = host.stop("quit");
    const second = host.stop("quit");
    await stopEnteredPromise;
    expect(stopSpy).toHaveBeenCalledTimes(1);

    releaseStop();
    await Promise.all([first, second]);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledWith("quit");
  });

  it("splits startAfter ordering from stopDependsOn teardown ordering and ignores absent optional names", async () => {
    const events: string[] = [];
    const tracked = (
      name: string,
      deps: {
        dependsOn?: readonly string[];
        startAfter?: readonly string[];
        stopDependsOn?: readonly string[];
      } = {},
    ): Module => ({
      name,
      dependsOn: deps.dependsOn ?? [],
      ...(deps.startAfter ? { startAfter: deps.startAfter } : {}),
      ...(deps.stopDependsOn ? { stopDependsOn: deps.stopDependsOn } : {}),
      start: async () => {
        events.push(`start:${name}`);
      },
      stop: async () => {
        events.push(`stop:${name}`);
      },
    });

    const modules = [
      tracked("Config"),
      tracked("DesktopIpc", {
        dependsOn: ["Config"],
        stopDependsOn: ["WindowManager", "Tray", "LocalServer", "AbsentModule"],
      }),
      tracked("Tray", {
        dependsOn: ["Config"],
        stopDependsOn: ["WindowManager", "LocalServer"],
      }),
      tracked("WindowManager", {
        dependsOn: ["Config"],
        startAfter: ["DesktopIpc", "MissingOptional"],
      }),
      tracked("LocalServer", {
        dependsOn: ["WindowManager"],
      }),
    ];

    expect(names(startLayers(modules))).toEqual([
      ["Config"],
      ["DesktopIpc", "Tray"],
      ["WindowManager"],
      ["LocalServer"],
    ]);
    expect(names(stopLayers(modules))).toEqual([
      ["DesktopIpc"],
      ["Tray"],
      ["LocalServer"],
      ["WindowManager"],
      ["Config"],
    ]);

    const host = testHost(modules);
    await host.start();
    await host.stop("quit");

    // Start: DesktopIpc runs before WindowManager, which runs before LocalServer.
    expect(events.indexOf("start:DesktopIpc")).toBeLessThan(
      events.indexOf("start:WindowManager"),
    );
    expect(events.indexOf("start:WindowManager")).toBeLessThan(
      events.indexOf("start:LocalServer"),
    );
    // Stop: DesktopIpc stops before Tray, LocalServer, and WindowManager.
    expect(events.indexOf("stop:DesktopIpc")).toBeLessThan(
      events.indexOf("stop:Tray"),
    );
    expect(events.indexOf("stop:Tray")).toBeLessThan(
      events.indexOf("stop:LocalServer"),
    );
    expect(events.indexOf("stop:LocalServer")).toBeLessThan(
      events.indexOf("stop:WindowManager"),
    );

    // Stop dependency cycles are rejected up front.
    expect(() =>
      stopLayers([
        { ...stubModule("A"), stopDependsOn: ["B"] },
        { ...stubModule("B"), stopDependsOn: ["A"] },
      ]),
    ).toThrow(/stop dependency cycle: A, B/i);
  });

  it("starts independent fast branches without waiting for unrelated slow peers and aborts ctx.signal on stop", async () => {
    const events: string[] = [];
    let slowEntered!: () => void;
    const slowEnteredPromise = new Promise<void>((resolve) => {
      slowEntered = resolve;
    });
    let fastLeafStarted!: () => void;
    const fastLeafStartedPromise = new Promise<void>((resolve) => {
      fastLeafStarted = resolve;
    });
    let signalAborted = false;

    const host = testHost([
      stubModule("Config"),
      {
        ...stubModule("SlowIo", ["Config"]),
        start: async (ctx) => {
          events.push("start:SlowIo");
          slowEntered();
          await new Promise<void>((resolve) => {
            ctx.signal?.addEventListener(
              "abort",
              () => {
                signalAborted = true;
                events.push("abort:SlowIo");
                resolve();
              },
              { once: true },
            );
          });
        },
        stop: async () => {
          events.push("stop:SlowIo");
        },
      },
      {
        ...stubModule("SlowDependent", ["SlowIo"]),
        start: async () => {
          events.push("start:SlowDependent");
        },
        stop: async () => {
          events.push("stop:SlowDependent");
        },
      },
      {
        ...stubModule("FastBase", ["Config"]),
        start: async () => {
          events.push("start:FastBase");
        },
        stop: async () => {
          events.push("stop:FastBase");
        },
      },
      {
        name: "FastLeaf",
        dependsOn: ["FastBase"],
        stopDependsOn: ["SlowIo"],
        start: async () => {
          events.push("start:FastLeaf");
          fastLeafStarted();
        },
        stop: async () => {
          events.push("stop:FastLeaf");
        },
      },
    ]);

    const starting = host.start();
    await Promise.all([slowEnteredPromise, fastLeafStartedPromise]);

    // FastLeaf completed even though SlowIo is still blocked in start().
    expect(events).toContain("start:FastLeaf");
    expect(events).not.toContain("start:SlowDependent");

    await host.stop("quit");
    await starting;

    expect(signalAborted).toBe(true);
    expect(events).not.toContain("start:SlowDependent");
    expect(events.indexOf("stop:FastLeaf")).toBeLessThan(
      events.indexOf("stop:SlowIo"),
    );
    expect(events.indexOf("stop:FastLeaf")).toBeLessThan(
      events.indexOf("stop:FastBase"),
    );
  });

  it("does not launch dependents after a peer fails in start and tears down started peers cleanly", async () => {
    const events: string[] = [];
    const host = testHost([
      stubModule("Config"),
      {
        ...stubModule("Healthy", ["Config"]),
        start: async () => {
          events.push("start:Healthy");
        },
        stop: async () => {
          events.push("stop:Healthy");
        },
      },
      {
        ...stubModule("Broken", ["Config"]),
        start: async () => {
          events.push("start:Broken");
          throw new Error("broken start");
        },
        stop: async () => {
          events.push("stop:Broken");
        },
      },
      {
        ...stubModule("BrokenChild", ["Broken"]),
        start: async () => {
          events.push("start:BrokenChild");
        },
        stop: async () => {
          events.push("stop:BrokenChild");
        },
      },
    ]);

    await expect(host.start()).rejects.toThrow("broken start");
    await host.stop("quit");

    expect(events).not.toContain("start:BrokenChild");
    expect(events).toContain("stop:Healthy");
    expect(events).not.toContain("stop:Broken");
  });

  it("bounds combined in-flight start wait and multi-layer stuck stops within options.timeoutMs while invoking stop on every started module", async () => {
    vi.useFakeTimers();
    try {
      const stopped: string[] = [];
      let inFlightEntered!: () => void;
      const inFlightEnteredPromise = new Promise<void>((resolve) => {
        inFlightEntered = resolve;
      });
      const host = testHost([
        {
          ...stubModule("Base"),
          stop: () => {
            stopped.push("Base");
            return new Promise(() => {});
          },
        },
        {
          ...stubModule("Middle", ["Base"]),
          stop: () => {
            stopped.push("Middle");
            return new Promise(() => {});
          },
        },
        {
          ...stubModule("Top", ["Middle"]),
          stop: () => {
            stopped.push("Top");
            return new Promise(() => {});
          },
        },
        {
          ...stubModule("HungStart", ["Top"]),
          start: () => {
            inFlightEntered();
            return new Promise(() => {});
          },
          stop: async () => {
            stopped.push("HungStart");
          },
        },
      ]);

      const starting = host.start();
      void starting;
      await inFlightEnteredPromise;

      const startedStopAt = Date.now();
      let done = false;
      const stopping = host.stop("quit", { timeoutMs: 6_000 }).then(() => {
        done = true;
      });

      // Without total timeout budgeting, in-flight start (5s) + 3 stuck layers
      // (3 * 5s) would take 20s. With timeoutMs: 6_000, the entire stop pass
      // settles at 6_000 ms and still invokes stop() on Top, Middle, and Base.
      await vi.advanceTimersByTimeAsync(6_000);
      await stopping;

      expect(done).toBe(true);
      expect(Date.now() - startedStopAt).toBe(6_000);
      expect(stopped).toEqual(["Top", "Middle", "Base"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors a module's custom stopTimeoutMs before abandoning stop", async () => {
    vi.useFakeTimers();
    try {
      let resolved = false;
      const host = testHost([
        {
          ...stubModule("SlowDaemon"),
          stopTimeoutMs: 12_000,
          stop: () =>
            new Promise<void>((resolve) => {
              setTimeout(() => {
                resolved = true;
                resolve();
              }, 9_000);
            }),
        },
      ]);
      await host.start();
      const stopping = host.stop("quit");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(4_000);
      await stopping;
      expect(resolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
