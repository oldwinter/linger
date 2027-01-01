// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "./global-properties";
import {
  assertRealTimerGlobalsForTest,
  runAfterEachCleanupForTest,
} from "./setup";

const SETUP_WRAPPED = Symbol.for("linger.test.setupWrapped");

function waitForAnimationFrame(
  request: typeof requestAnimationFrame = window.requestAnimationFrame,
  timeoutMs = 1_000,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`requestAnimationFrame did not fire within ${timeoutMs}ms`),
      );
    }, timeoutMs);
    request((timestamp) => {
      clearTimeout(timer);
      resolve(timestamp);
    });
  });
}

it("stamps animation frames with the performance.now() clock", async () => {
  const lag = async (request: typeof requestAnimationFrame) => {
    const timestamp = await waitForAnimationFrame(request);
    return performance.now() - timestamp;
  };

  for (const request of [requestAnimationFrame, window.requestAnimationFrame]) {
    const elapsed = await lag(request);
    // jsdom's own frame clock trails performance.now() by the time between
    // process start and window creation, which is never this short.
    expect(elapsed).toBeGreaterThanOrEqual(0);
    expect(elapsed).toBeLessThan(50);
  }
});

it("wraps both requestAnimationFrame and cancelAnimationFrame once per worker", () => {
  expect(SETUP_WRAPPED in window.requestAnimationFrame).toBe(true);
  expect(SETUP_WRAPPED in window.cancelAnimationFrame).toBe(true);
  expect(window.requestAnimationFrame).toBe(globalThis.requestAnimationFrame);
  expect(window.cancelAnimationFrame).toBe(globalThis.cancelAnimationFrame);
});

it("skips animations through the same config object motion/react reads", async () => {
  const { MotionGlobalConfig } = await import("motion/react");
  const { MotionGlobalConfig: setupConfig } = await import("motion-utils");
  expect(setupConfig).toBe(MotionGlobalConfig);
  expect(MotionGlobalConfig.skipAnimations).toBe(true);
});

describe("cross-test requestAnimationFrame isolation after fake timers", () => {
  const undrainedPartialFakeCallback = vi.fn();
  const undrainedCachedRafCallback = vi.fn();
  const undrainedRealRafCallback = vi.fn();

  it("cancels an undrained rAF scheduled while setInterval was faked", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    window.requestAnimationFrame(undrainedPartialFakeCallback);
    // Switching back to real timers without draining leaves jsdom's internal
    // ongoing-callback counter >= 1 backed by a dead fake interval unless
    // setup.ts cancels the tracked handle during afterEach.
    vi.useRealTimers();
  });

  it("still fires real requestAnimationFrame after an earlier partial fake-timer test left an undrained frame", async () => {
    const timestamp = await waitForAnimationFrame(window.requestAnimationFrame);
    expect(performance.now() - timestamp).toBeGreaterThanOrEqual(0);
    expect(performance.now() - timestamp).toBeLessThan(50);
    expect(undrainedPartialFakeCallback).not.toHaveBeenCalled();
  });

  it("cancels an undrained rAF scheduled through a cached reference under full fake timers", () => {
    const cachedRaf = window.requestAnimationFrame;
    vi.useFakeTimers();
    cachedRaf(undrainedCachedRafCallback);
    vi.useRealTimers();
  });

  it("still fires real requestAnimationFrame after a cached-reference fake-timer frame was left undrained", async () => {
    const timestamp = await waitForAnimationFrame(
      globalThis.requestAnimationFrame,
    );
    expect(performance.now() - timestamp).toBeGreaterThanOrEqual(0);
    expect(performance.now() - timestamp).toBeLessThan(50);
    expect(undrainedCachedRafCallback).not.toHaveBeenCalled();
  });

  it("cancels an undrained real-timer requestAnimationFrame before the next test starts", () => {
    window.requestAnimationFrame(undrainedRealRafCallback);
  });

  it("does not invoke the previous test's undrained real-timer requestAnimationFrame callback", async () => {
    await waitForAnimationFrame(window.requestAnimationFrame);
    expect(undrainedRealRafCallback).not.toHaveBeenCalled();
  });
});

describe("TIMER_GLOBALS guard for requestAnimationFrame and cancelAnimationFrame", () => {
  it("fails and restores real requestAnimationFrame when a spy created under fake timers is restored after useRealTimers", async () => {
    const realRaf = window.requestAnimationFrame;
    vi.useFakeTimers({
      toFake: [
        "setInterval",
        "clearInterval",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "performance",
      ],
    });
    vi.spyOn(window, "requestAnimationFrame");
    vi.useRealTimers();

    expect(() => assertRealTimerGlobalsForTest()).toThrow(
      /left fake requestAnimationFrame on the global object/u,
    );
    expect(window.requestAnimationFrame).toBe(realRaf);
    expect(SETUP_WRAPPED in window.requestAnimationFrame).toBe(true);
    await waitForAnimationFrame(window.requestAnimationFrame);
  });

  it("fails and restores real requestAnimationFrame and cancelAnimationFrame when directly overwritten or stubbed after fake timers", async () => {
    const realRaf = window.requestAnimationFrame;
    const realCancel = window.cancelAnimationFrame;

    window.requestAnimationFrame = () => 1;
    window.cancelAnimationFrame = () => undefined;
    expect(() => assertRealTimerGlobalsForTest()).toThrow(
      /left fake requestAnimationFrame, cancelAnimationFrame on the global object/u,
    );
    expect(window.requestAnimationFrame).toBe(realRaf);
    expect(window.cancelAnimationFrame).toBe(realCancel);

    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame"],
    });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    vi.useRealTimers();
    expect(() => assertRealTimerGlobalsForTest()).toThrow(
      /left fake requestAnimationFrame, cancelAnimationFrame on the global object/u,
    );
    expect(window.requestAnimationFrame).toBe(realRaf);
    expect(window.cancelAnimationFrame).toBe(realCancel);
    await waitForAnimationFrame(window.requestAnimationFrame);
  });
});

describe("Motion frame loop continuity across tests", () => {
  it("mounts and unmounts AnimatePresence under real timers without stalling the next test", async () => {
    const { AnimatePresence, motion } = await import("motion/react");
    render(
      createElement(
        AnimatePresence,
        { initial: false, mode: "wait" },
        createElement(
          motion.div,
          { animate: { opacity: 1 }, exit: { opacity: 0 }, key: "card" },
          "Card",
        ),
      ),
    );
  });

  it("keeps AnimatePresence mode=wait working after an earlier real-timer motion test", async () => {
    const { AnimatePresence, motion } = await import("motion/react");
    const view = (settled: boolean) =>
      createElement(
        AnimatePresence,
        { initial: false, mode: "wait" },
        settled
          ? createElement(
              motion.div,
              {
                animate: { opacity: 1 },
                initial: { opacity: 0 },
                key: "notice",
              },
              "Notice",
            )
          : createElement(
              motion.div,
              { exit: { opacity: 0 }, key: "card" },
              "Card",
            ),
      );
    const { rerender } = render(view(false));
    expect(screen.getByText("Card")).toBeInTheDocument();
    rerender(view(true));
    expect(
      await screen.findByText("Notice", {}, { timeout: 1_000 }),
    ).toBeInTheDocument();
  });

  it("mounts AnimatePresence under fake timers and restores real timers early without stalling later tests", async () => {
    const { AnimatePresence, motion } = await import("motion/react");
    vi.useFakeTimers();
    render(
      createElement(
        AnimatePresence,
        { initial: false, mode: "wait" },
        createElement(
          motion.div,
          { animate: { opacity: 1 }, exit: { opacity: 0 }, key: "card" },
          "Card",
        ),
      ),
    );
    vi.useRealTimers();
  });

  it("keeps both requestAnimationFrame and AnimatePresence working after a fake-timer motion test", async () => {
    await waitForAnimationFrame(window.requestAnimationFrame);
    const { AnimatePresence, motion } = await import("motion/react");
    const view = (settled: boolean) =>
      createElement(
        AnimatePresence,
        { initial: false, mode: "wait" },
        settled
          ? createElement(
              motion.div,
              {
                animate: { opacity: 1 },
                initial: { opacity: 0 },
                key: "notice",
              },
              "Notice",
            )
          : createElement(
              motion.div,
              { exit: { opacity: 0 }, key: "card" },
              "Card",
            ),
      );
    const { rerender } = render(view(false));
    expect(screen.getByText("Card")).toBeInTheDocument();
    rerender(view(true));
    expect(
      await screen.findByText("Notice", {}, { timeout: 1_000 }),
    ).toBeInTheDocument();
  });

  it("leaves a skipAnimations motion frame.update -> frame.render cascade pending at afterEach cleanup", async () => {
    const { frame } = await import("motion/react");
    // Mirrors animateMotionValue's skipAnimations path, where an update
    // callback schedules a render step during processBatch and causes
    // motion-dom's batcher to queue one empty follow-up frame.
    frame.update(() => {
      frame.render(() => undefined);
    });
  });

  it("still runs non-reduced-motion animations after an earlier test left a cascading Motion frame batch", async () => {
    const { motion, MotionGlobalConfig } = await import("motion/react");
    MotionGlobalConfig.skipAnimations = false;
    try {
      render(
        createElement(
          motion.div,
          {
            animate: { opacity: 1, x: 0 },
            initial: { opacity: 0.92, x: 20 },
            transition: { duration: 0.05 },
          },
          "Reveal",
        ),
      );
      const element = screen.getByText("Reveal");
      await vi.waitFor(
        () => {
          expect(element.style.transform).toMatch(
            /^(none|translateX\(0px\)(?: .*)?)$/u,
          );
        },
        { timeout: 1_000 },
      );
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
  });

  it("drains DocumentProjectionNode resize delay without deadlocking motion-dom across afterEach", async () => {
    const { motion } = await import("motion/react");
    render(createElement(motion.div, { layout: true }, "Layout box"));
    for (const width of [1_280, 1_440]) {
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: width,
        writable: true,
      });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("keeps non-reduced-motion animations and performance.now intact after a resize-triggered Motion delay", async () => {
    const performanceProto: unknown = Object.getPrototypeOf(performance);
    expect(Object.getOwnPropertyDescriptor(performance, "now")).toBeUndefined();
    expect(
      typeof performanceProto === "object" && performanceProto !== null
        ? Object.getOwnPropertyDescriptor(performanceProto, "now")?.value
        : undefined,
    ).toBe(performance.now);

    const { frameData, motion, MotionGlobalConfig } =
      await import("motion/react");
    expect(frameData.timestamp).toBeLessThanOrEqual(performance.now());

    MotionGlobalConfig.skipAnimations = false;
    try {
      render(
        createElement(
          motion.div,
          {
            animate: { opacity: 1, x: 0 },
            initial: { opacity: 0, x: 20 },
            transition: { duration: 0.05 },
          },
          "Resize recovery reveal",
        ),
      );
      const element = screen.getByText("Resize recovery reveal");
      await vi.waitFor(
        () => {
          expect(element.style.transform).toMatch(
            /^(none|translateX\(0px\)(?: .*)?)$/u,
          );
          expect(element.style.opacity).toBe("1");
        },
        { timeout: 1_000 },
      );
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
  });

  it("drains a resize-triggered Motion delay left pending under advanced fake timers", async () => {
    const { motion } = await import("motion/react");
    render(createElement(motion.div, { layout: true }, "Fake timer box"));
    vi.useFakeTimers();
    vi.advanceTimersByTime(10_000);
    for (const width of [1_366, 1_520]) {
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: width,
        writable: true,
      });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("runs real-time animations and keeps performance.now restored after fake-timer resize cleanup", async () => {
    expect(vi.isFakeTimers()).toBe(false);
    const performanceProto: unknown = Object.getPrototypeOf(performance);
    expect(Object.getOwnPropertyDescriptor(performance, "now")).toBeUndefined();
    expect(
      typeof performanceProto === "object" && performanceProto !== null
        ? Object.getOwnPropertyDescriptor(performanceProto, "now")?.value
        : undefined,
    ).toBe(performance.now);

    const { frameData, motion, MotionGlobalConfig } =
      await import("motion/react");
    expect(frameData.timestamp).toBeLessThanOrEqual(performance.now());

    MotionGlobalConfig.skipAnimations = false;
    try {
      render(
        createElement(
          motion.div,
          {
            animate: { opacity: 1, x: 0 },
            initial: { opacity: 0, x: 20 },
            transition: { duration: 0.05 },
          },
          "Fake timer recovery reveal",
        ),
      );
      const element = screen.getByText("Fake timer recovery reveal");
      await vi.waitFor(
        () => {
          expect(element.style.transform).toMatch(
            /^(none|translateX\(0px\)(?: .*)?)$/u,
          );
          expect(element.style.opacity).toBe("1");
        },
        { timeout: 1_000 },
      );
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
  });

  it("drains a resize-triggered Motion delay after a 2-day fake-timer jump without leaving a future timestamp", async () => {
    const { motion } = await import("motion/react");
    render(createElement(motion.div, { layout: true }, "Two day jump box"));
    vi.useFakeTimers();
    vi.advanceTimersByTime(172_800_000);
    for (const width of [1_366, 1_520]) {
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: width,
        writable: true,
      });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("resyncs frameData.timestamp to real performance.now and runs animations after a 2-day fake-timer jump", async () => {
    expect(vi.isFakeTimers()).toBe(false);
    const performanceProto: unknown = Object.getPrototypeOf(performance);
    expect(Object.getOwnPropertyDescriptor(performance, "now")).toBeUndefined();
    expect(
      typeof performanceProto === "object" && performanceProto !== null
        ? Object.getOwnPropertyDescriptor(performanceProto, "now")?.value
        : undefined,
    ).toBe(performance.now);

    const { frame, frameData, motion, MotionGlobalConfig } =
      await import("motion/react");
    const now = performance.now();
    expect(frameData.timestamp).toBeLessThanOrEqual(now);
    expect(Math.abs(frameData.timestamp - now)).toBeLessThan(1_000);

    let frameRan = 0;
    frame.update(() => {
      frameRan += 1;
    });
    await vi.waitFor(() => expect(frameRan).toBe(1), { timeout: 1_000 });

    MotionGlobalConfig.skipAnimations = false;
    try {
      render(
        createElement(
          motion.div,
          {
            animate: { opacity: 1, x: 0 },
            initial: { opacity: 0, x: 20 },
            transition: { duration: 0.05 },
          },
          "Two day recovery reveal",
        ),
      );
      const element = screen.getByText("Two day recovery reveal");
      await vi.waitFor(
        () => {
          expect(element.style.transform).toMatch(
            /^(none|translateX\(0px\)(?: .*)?)$/u,
          );
          expect(element.style.opacity).toBe("1");
        },
        { timeout: 1_000 },
      );
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
  });

  it("completes the closing batch for a keepAlive callback that self-cancels on the 19th tick", async () => {
    const { cancelFrame, frame } = await import("motion/react");
    let ticks = 0;
    const job = () => {
      ticks += 1;
      if (ticks >= 19) cancelFrame(job);
    };
    frame.update(job, true);
  });

  it("keeps Motion running cleanly after a 19th-tick self-cancelling keepAlive callback", async () => {
    const { frame, frameData, motion, MotionGlobalConfig } =
      await import("motion/react");
    expect(frameData.timestamp).toBeLessThanOrEqual(performance.now());
    let ran = 0;
    frame.update(() => {
      ran += 1;
    });
    await vi.waitFor(() => expect(ran).toBe(1), { timeout: 1_000 });

    MotionGlobalConfig.skipAnimations = false;
    try {
      render(
        createElement(
          motion.div,
          {
            animate: { opacity: 1, x: 0 },
            initial: { opacity: 0, x: 20 },
            transition: { duration: 0.05 },
          },
          "Nineteenth tick reveal",
        ),
      );
      const element = screen.getByText("Nineteenth tick reveal");
      await vi.waitFor(
        () => {
          expect(element.style.transform).toMatch(
            /^(none|translateX\(0px\)(?: .*)?)$/u,
          );
          expect(element.style.opacity).toBe("1");
        },
        { timeout: 1_000 },
      );
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
  });

  let microtaskLeakedRafCount = 0;

  it("sweeps a requestAnimationFrame queued in a microtask by a drained Motion delay callback", async () => {
    microtaskLeakedRafCount = 0;
    const { delay } = await import("motion/react");
    delay(() => {
      queueMicrotask(() => {
        window.requestAnimationFrame(() => {
          microtaskLeakedRafCount += 1;
        });
      });
    }, 250);
  });

  it("does not fire the previous test's microtask-queued requestAnimationFrame on the next real frame", async () => {
    await waitForAnimationFrame(window.requestAnimationFrame);
    expect(microtaskLeakedRafCount).toBe(0);
  });

  let throwingDrainLeakedRafCount = 0;

  it("recovers motion-dom and sweeps leaked rAF handles when a drained Motion callback throws", async () => {
    throwingDrainLeakedRafCount = 0;
    const { delay, frameData } = await import("motion/react");
    delay(() => {
      window.requestAnimationFrame(() => {
        throwingDrainLeakedRafCount += 1;
      });
      throw new Error("audit delay sentinel");
    }, 250);

    await expect(runAfterEachCleanupForTest()).rejects.toThrow(
      "audit delay sentinel",
    );
    expect(frameData.isProcessing).toBe(false);
    expect(frameData.timestamp).toBeLessThanOrEqual(performance.now());
  });

  it("keeps Motion animations, delay, and real rAF clean after a drained callback threw", async () => {
    await waitForAnimationFrame(window.requestAnimationFrame);
    expect(throwingDrainLeakedRafCount).toBe(0);

    const { delay, frameData, motion, MotionGlobalConfig } =
      await import("motion/react");
    expect(frameData.isProcessing).toBe(false);

    let delayRan = 0;
    delay(() => {
      delayRan += 1;
    }, 10);
    await vi.waitFor(() => expect(delayRan).toBe(1), { timeout: 1_000 });

    MotionGlobalConfig.skipAnimations = false;
    try {
      render(
        createElement(
          motion.div,
          {
            animate: { opacity: 1, x: 0 },
            initial: { opacity: 0, x: 20 },
            transition: { duration: 0.05 },
          },
          "Post throw reveal",
        ),
      );
      const element = screen.getByText("Post throw reveal");
      await vi.waitFor(
        () => {
          expect(element.style.transform).toMatch(
            /^(none|translateX\(0px\)(?: .*)?)$/u,
          );
          expect(element.style.opacity).toBe("1");
        },
        { timeout: 1_000 },
      );
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
  });

  it("preserves an earlier fake-timer error as primary when a drained Motion callback also throws", async () => {
    const { delay, frameData } = await import("motion/react");
    vi.useFakeTimers();
    setTimeout(() => {
      throw new Error("original timer failure");
    }, 2);
    delay(() => {
      throw new Error("throw from drain");
    }, 250);

    let caught: unknown;
    try {
      await runAfterEachCleanupForTest();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AggregateError);
    if (caught instanceof AggregateError) {
      expect(caught.message).toMatch(/^original timer failure\b/u);
      expect(caught.message).toContain("throw from drain");
      expect(caught.errors).toHaveLength(2);
      expect(caught.errors[0]).toBeInstanceOf(Error);
      expect(caught.errors[1]).toBeInstanceOf(Error);
      if (caught.errors[0] instanceof Error) {
        expect(caught.errors[0].message).toBe("original timer failure");
      }
      if (caught.errors[1] instanceof Error) {
        expect(caught.errors[1].message).toBe("throw from drain");
      }
      expect(caught.cause).toBe(caught.errors[0]);
    }
    expect(vi.isFakeTimers()).toBe(false);
    expect(frameData.isProcessing).toBe(false);
    expect(frameData.timestamp).toBeLessThanOrEqual(performance.now());
  });

  it("fails non-convergent infinite keepAlive loops explicitly while resetting shared Motion state", async () => {
    const { frame, frameData, motion, MotionGlobalConfig } =
      await import("motion/react");
    frame.update(() => undefined, true);

    await expect(runAfterEachCleanupForTest()).rejects.toThrow(
      /non-convergent Motion animation frame loop/u,
    );
    expect(frameData.isProcessing).toBe(false);
    expect(frameData.timestamp).toBeLessThanOrEqual(performance.now());

    MotionGlobalConfig.skipAnimations = false;
    try {
      render(
        createElement(
          motion.div,
          {
            animate: { opacity: 1, x: 0 },
            initial: { opacity: 0, x: 20 },
            transition: { duration: 0.05 },
          },
          "Post non-convergent reveal",
        ),
      );
      const element = screen.getByText("Post non-convergent reveal");
      await vi.waitFor(
        () => {
          expect(element.style.transform).toMatch(
            /^(none|translateX\(0px\)(?: .*)?)$/u,
          );
          expect(element.style.opacity).toBe("1");
        },
        { timeout: 1_000 },
      );
    } finally {
      MotionGlobalConfig.skipAnimations = true;
    }
  });
});

describe("shared jsdom clipboard and execCommand descriptor isolation", () => {
  it("leaks read-only document.execCommand and navigator.clipboard via raw Object.defineProperty without restoring", () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => true),
    });
    expect(
      Object.getOwnPropertyDescriptor(document, "execCommand")?.writable,
    ).toBe(false);
    expect(
      Object.getOwnPropertyDescriptor(navigator, "clipboard")?.writable,
    ).toBe(false);
  });

  it("restores clean document.execCommand and navigator.clipboard descriptors before the next test", () => {
    expect(
      Object.getOwnPropertyDescriptor(document, "execCommand"),
    ).toBeUndefined();
    expect(
      Object.getOwnPropertyDescriptor(navigator, "clipboard"),
    ).toBeUndefined();

    // Direct assignment must not throw TypeError from an earlier read-only leak.
    const fallbackCopy = vi.fn(() => true);
    document.execCommand = fallbackCopy;
    expect(document.execCommand("copy")).toBe(true);
    expect(fallbackCopy).toHaveBeenCalledWith("copy");
  });

  it("restores layered defineGlobalProperty overrides for navigator.clipboard and document.execCommand", () => {
    const firstWriteText = vi.fn(async () => undefined);
    defineGlobalProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: firstWriteText },
      writable: true,
    });
    defineGlobalProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
      writable: true,
    });
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => true),
      writable: true,
    });
    expect(navigator.clipboard).toBeUndefined();
    expect(document.execCommand("copy")).toBe(true);
  });

  it("leaves no own clipboard or execCommand descriptors after layered defineGlobalProperty cleanup", () => {
    expect(
      Object.getOwnPropertyDescriptor(document, "execCommand"),
    ).toBeUndefined();
    expect(
      Object.getOwnPropertyDescriptor(navigator, "clipboard"),
    ).toBeUndefined();
  });
});

describe("getComputedStyle cache parity against raw jsdom getComputedStyle", () => {
  const RAW_GET_COMPUTED_STYLE = Symbol.for("linger.test.rawGetComputedStyle");
  const PARITY_PROPERTIES = [
    "display",
    "visibility",
    "opacity",
    "color",
    "cursor",
    "pointerEvents",
    "whiteSpace",
    "fontWeight",
    "textDecoration",
    "direction",
  ] as const;

  function getRawStyle(element: Element): CSSStyleDeclaration {
    const wrapped =
      window.getComputedStyle as typeof window.getComputedStyle & {
        [RAW_GET_COMPUTED_STYLE]?: (
          el: Element,
          pseudoElt?: string | null,
        ) => CSSStyleDeclaration;
      };
    const raw = wrapped[RAW_GET_COMPUTED_STYLE];
    expect(raw).toBeTypeOf("function");
    return raw!(element);
  }

  function expectComputedStyleParity(element: Element): void {
    const cached = window.getComputedStyle(element);
    const raw = getRawStyle(element);
    for (const prop of PARITY_PROPERTIES) {
      expect(cached[prop], `${element.tagName}.${prop}`).toBe(raw[prop]);
    }
  }

  it("matches raw jsdom styles across plain tags, inline mutations, hidden/visibility toggles, and inheritance", () => {
    const container = document.createElement("div");
    const span = document.createElement("span");
    const btn = document.createElement("button");
    const linkWithHref = document.createElement("a");
    linkWithHref.setAttribute("href", "https://example.test");
    const linkNoHref = document.createElement("a");
    const textInput = document.createElement("input");
    textInput.setAttribute("type", "text");
    const hiddenInput = document.createElement("input");
    hiddenInput.setAttribute("type", "hidden");
    const closedDialog = document.createElement("dialog");
    const openDialog = document.createElement("dialog");
    openDialog.setAttribute("open", "");
    const dialogChild = document.createElement("span");
    openDialog.append(dialogChild);
    const pre = document.createElement("pre");
    const preSpan = document.createElement("span");
    pre.append(preSpan);

    container.append(
      span,
      btn,
      linkWithHref,
      linkNoHref,
      textInput,
      hiddenInput,
      closedDialog,
      openDialog,
      pre,
    );
    document.body.append(container);

    // 1. Plain elements match raw jsdom computed styles identically.
    for (const el of [
      container,
      span,
      btn,
      linkWithHref,
      linkNoHref,
      textInput,
      hiddenInput,
      closedDialog,
      openDialog,
      dialogChild,
      preSpan,
    ]) {
      expectComputedStyleParity(el);
    }

    // 2. Inline style changes bypass cache and immediately reflect mutations.
    span.style.display = "none";
    expectComputedStyleParity(span);
    expect(window.getComputedStyle(span).display).toBe("none");
    span.style.display = "";
    expectComputedStyleParity(span);

    // 3. Attribute mutations (hidden, dir, open, href) preserve exact parity.
    span.setAttribute("hidden", "");
    expectComputedStyleParity(span);
    expect(window.getComputedStyle(span).display).toBe("none");
    span.removeAttribute("hidden");
    expectComputedStyleParity(span);

    closedDialog.setAttribute("open", "");
    expectComputedStyleParity(closedDialog);
    closedDialog.removeAttribute("open");
    expectComputedStyleParity(closedDialog);

    // 4. Inherited ancestor styles (visibility, color, hidden) invalidate properly.
    container.style.visibility = "hidden";
    expectComputedStyleParity(span);
    expect(window.getComputedStyle(span).visibility).toBe("hidden");
    container.style.visibility = "";
    expectComputedStyleParity(span);

    container.setAttribute("hidden", "");
    expectComputedStyleParity(span);
    container.removeAttribute("hidden");
    expectComputedStyleParity(span);

    // 5. Class mutations with an active stylesheet bypass the plain cache.
    const styleEl = document.createElement("style");
    styleEl.textContent = ".hidden-by-class { display: none; }";
    document.head.append(styleEl);
    span.className = "hidden-by-class";
    expectComputedStyleParity(span);
    expect(window.getComputedStyle(span).display).toBe("none");
    styleEl.remove();
    span.className = "";
    expectComputedStyleParity(span);
  });

  it("isolates cached styles per Document instance", () => {
    const primaryDiv = document.createElement("div");
    document.body.append(primaryDiv);
    const otherDoc = document.implementation.createHTMLDocument("other");
    const otherDiv = otherDoc.createElement("div");
    otherDoc.body.append(otherDiv);

    const primaryStyle = window.getComputedStyle(primaryDiv);
    const otherStyle = window.getComputedStyle(otherDiv);
    expect(primaryStyle).not.toBe(otherStyle);
    expectComputedStyleParity(primaryDiv);
    expectComputedStyleParity(otherDiv);
  });
});

describe("shared jsdom window.matchMedia descriptor isolation", () => {
  it("leaks a vi.fn() onto window.matchMedia via raw Object.defineProperty without restoring", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: true,
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });
    expect(vi.isMockFunction(window.matchMedia)).toBe(true);
  });

  it("restores the pristine non-mock window.matchMedia before the next test", () => {
    expect(vi.isMockFunction(window.matchMedia)).toBe(false);
    const list = window.matchMedia("(width < 40rem)");
    expect(list.matches).toBe(false);
    expect(list.media).toBe("(width < 40rem)");
  });

  it("leaks a raw Object.defineProperty window.matchMedia combined with vi.spyOn", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        addEventListener: () => undefined,
        addListener: () => undefined,
        dispatchEvent: () => false,
        matches: true,
        media: query,
        onchange: null,
        removeEventListener: () => undefined,
        removeListener: () => undefined,
      }),
    });
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      addEventListener: () => undefined,
      addListener: () => undefined,
      dispatchEvent: () => false,
      matches: true,
      media: query,
      onchange: null,
      removeEventListener: () => undefined,
      removeListener: () => undefined,
    }));
    expect(window.matchMedia("(width < 40rem)").matches).toBe(true);
  });

  it("restores the pristine window.matchMedia even after raw override plus vi.spyOn", () => {
    expect(vi.isMockFunction(window.matchMedia)).toBe(false);
    expect(window.matchMedia("(width < 40rem)").matches).toBe(false);
  });
});
