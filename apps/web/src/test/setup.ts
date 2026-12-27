import { focusManager, onlineManager } from "@tanstack/react-query";
import { afterAll, afterEach, expect, vi } from "vitest";

import { resetThemeForTest } from "@/app/theme";
import { clearToasts } from "@/components/ui/toast-store";
import { resetComposerAttachmentDraftsForTest } from "@/features/rooms/chat/composer-attachment-drafts";
import { resetRecentOwnSendsForTest } from "@/features/rooms/chat/recent-own-sends";
import { resetLanguageForTest } from "@/i18n/language";
import { setRoomDiagnosticsEnabledForTest } from "@/lib/room-diagnostics";
import {
  createMediaQueryList,
  restoreGlobalProperties,
} from "@/test/global-properties";
import { assertNoUnhandledTestRoutes } from "@/test/teamhub-test-server";

// Marks a global this setup wrapped, so a file loading it again in a shared
// environment does not wrap the wrapper.
const SETUP_WRAPPED = Symbol.for("linger.test.setupWrapped");
// Shared per-worker handle registry so every test file loading this setup can
// cancel undrained jsdom animation frames at teardown.
const ANIMATION_FRAME_TRACKER = Symbol.for("linger.test.animationFrameTracker");
// Initial own property descriptors for shared jsdom clipboard/execCommand
// globals, captured once per worker before any test file can mutate them.
const INITIAL_CLIPBOARD_DESCRIPTORS = Symbol.for(
  "linger.test.initialClipboardDescriptors",
);

interface AnimationFrameTracker {
  pending: Map<number, FrameRequestCallback>;
  rawCancel: typeof cancelAnimationFrame;
}

interface SavedGlobalDescriptor {
  label: string;
  target: object;
  key: PropertyKey;
  descriptor: PropertyDescriptor | undefined;
}

// Tests assert the Room timing diagnostics, which are off by default in browsers.
setRoomDiagnosticsEnabledForTest(true);

// Pure logic tests opt into Node and do not need the React/DOM harness.
let cleanupRenderedComponents: (() => void) | undefined;
let resetRoomTimelineReadingPositions: (() => void) | undefined;
let resetRecordingWindow: (() => void) | undefined;
let resetVoicePip: (() => void) | undefined;
let resetVoiceUi: (() => void) | undefined;
let resetThreadComposerFocus: (() => void) | undefined;
let resetSuppressedFollowUpClick: (() => void) | undefined;
if (typeof document !== "undefined") {
  // Extend vitest's expect directly instead of importing jest-dom/vitest,
  // which relies on hoisted `vitest` resolution and fails under pnpm GVS.
  const { default: _default, ...jestDomMatchers } =
    await import("@testing-library/jest-dom/matchers");
  void _default;
  expect.extend(jestDomMatchers);
  // motion-utils owns the global config motion/react reads; loading all of
  // motion/react here cost every DOM test file ~0.1 s though few render it.
  const { MotionGlobalConfig } = await import("motion-utils");
  const { cleanup, configure } = await import("@testing-library/react");
  // Testing Library findBy/waitFor and vi.waitFor share the 5s budget. They resolve
  // as soon as the condition holds, so this only bounds how long a genuinely
  // failing wait takes; first-use lazy chunk transforms can exceed 1s on a loaded machine.
  configure({ asyncUtilTimeout: 5_000 });
  MotionGlobalConfig.skipAnimations = true;
  cleanupRenderedComponents = cleanup;
  // Reading positions are kept per Room in a module map; a test must not open
  // a Room scrolled where an earlier test left it.
  ({
    resetRoomTimelineReadingPositionsForTest: resetRoomTimelineReadingPositions,
  } = await import("@/features/rooms/chat/use-room-timeline-scroll"));
  ({ resetRecordingWindowForTest: resetRecordingWindow } =
    await import("@/features/rooms/voice-control/recording-window-store"));
  ({ resetVoicePipForTest: resetVoicePip } =
    await import("@/features/rooms/chat/voice-mode/voice-pip"));
  ({ resetVoiceUiForTest: resetVoiceUi } =
    await import("@/features/rooms/chat/voice-mode/voice-ui-bridge"));
  ({ resetThreadComposerFocusForTest: resetThreadComposerFocus } =
    await import("@/features/rooms/chat/thread-composer-focus"));
  ({ resetSuppressedFollowUpClickForTest: resetSuppressedFollowUpClick } =
    await import("@/components/ui/suppress-follow-up-click"));

  // jsdom has no layout observer. Geometry tests supply measured entries;
  // other component tests only need the browser API's lifecycle.
  if (typeof ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }

  // Browsers stamp animation frames with the performance.now() clock. jsdom uses
  // its own clock, which starts when the window is created, while performance is
  // Node's, which starts with the process. Under the threads pool that is the
  // shared Vitest process, so frame-driven animations ran for minutes and kept
  // re-rendering until they starved pending Suspense retries.
  // Tracking active handles also lets teardown cancel undrained frames so
  // jsdom's internal ongoing-callback counter returns to 0 after fake timers
  // uninstall and never stalls later tests in the shared worker.
  // Files sharing a window load this setup again; wrap the frame functions once.
  if (
    typeof window.requestAnimationFrame === "function" &&
    typeof window.cancelAnimationFrame === "function" &&
    !(SETUP_WRAPPED in window.requestAnimationFrame)
  ) {
    const rawRequestAnimationFrame = window.requestAnimationFrame.bind(window);
    const rawCancelAnimationFrame = window.cancelAnimationFrame.bind(window);
    const pending = new Map<number, FrameRequestCallback>();
    (globalThis as { [ANIMATION_FRAME_TRACKER]?: AnimationFrameTracker })[
      ANIMATION_FRAME_TRACKER
    ] = {
      pending,
      rawCancel: rawCancelAnimationFrame,
    };
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      enumerable: true,
      value: Object.assign(
        (callback: FrameRequestCallback) => {
          let handle = 0;
          let ran = false;
          handle = rawRequestAnimationFrame(() => {
            ran = true;
            pending.delete(handle);
            callback(performance.now());
          });
          if (!ran) pending.set(handle, callback);
          return handle;
        },
        { [SETUP_WRAPPED]: true },
      ),
      writable: true,
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      enumerable: true,
      value: Object.assign(
        (handle: number) => {
          pending.delete(handle);
          pending.delete(Number(handle) >>> 0);
          rawCancelAnimationFrame(handle);
        },
        { [SETUP_WRAPPED]: true },
      ),
      writable: true,
    });
  }

  if (typeof window !== "undefined" && !window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string): MediaQueryList => createMediaQueryList(query),
      writable: true,
    });
  }

  if (
    typeof HTMLElement !== "undefined" &&
    !HTMLElement.prototype.scrollIntoView
  ) {
    HTMLElement.prototype.scrollIntoView = () => undefined;
  }
}

// vi.waitFor defaults to a 1s wall-clock budget; align it with the Testing Library
// wait. vi is shared by files sharing a worker, so it is wrapped once.
if (!(SETUP_WRAPPED in vi.waitFor)) {
  const waitForWithDefault = vi.waitFor;
  vi.waitFor = Object.assign(
    ((callback, options) =>
      waitForWithDefault(
        callback,
        typeof options === "number" ? options : { timeout: 5_000, ...options },
      )) as typeof vi.waitFor,
    { [SETUP_WRAPPED]: true },
  );
}

// Files without module mocks share one window per worker (see
// vitest.config.ts), so each test returns the globals it may touch to the state
// the next file expects from a fresh environment.
const initialHeadNodes =
  typeof document === "undefined" ? [] : [...document.head.childNodes];
const initialUrl = typeof window === "undefined" ? "" : window.location.href;
const initialClipboardDescriptors: SavedGlobalDescriptor[] =
  typeof document === "undefined"
    ? []
    : ((
        globalThis as {
          [INITIAL_CLIPBOARD_DESCRIPTORS]?: SavedGlobalDescriptor[];
        }
      )[INITIAL_CLIPBOARD_DESCRIPTORS] ??= [
        {
          label: "document.execCommand",
          target: document,
          key: "execCommand",
          descriptor: Object.getOwnPropertyDescriptor(document, "execCommand"),
        },
        {
          label: "Document.prototype.execCommand",
          target: Document.prototype,
          key: "execCommand",
          descriptor: Object.getOwnPropertyDescriptor(
            Document.prototype,
            "execCommand",
          ),
        },
        {
          label: "navigator.clipboard",
          target: navigator,
          key: "clipboard",
          descriptor: Object.getOwnPropertyDescriptor(navigator, "clipboard"),
        },
        {
          label: "Navigator.prototype.clipboard",
          target: Navigator.prototype,
          key: "clipboard",
          descriptor: Object.getOwnPropertyDescriptor(
            Navigator.prototype,
            "clipboard",
          ),
        },
        ...(typeof window === "undefined"
          ? []
          : [
              {
                label: "window.matchMedia",
                target: window,
                key: "matchMedia" as PropertyKey,
                descriptor: Object.getOwnPropertyDescriptor(
                  window,
                  "matchMedia",
                ),
              },
            ]),
      ]);

function samePropertyDescriptor(
  left: PropertyDescriptor | undefined,
  right: PropertyDescriptor | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.value === right.value &&
    left.get === right.get &&
    left.set === right.set &&
    left.writable === right.writable &&
    left.enumerable === right.enumerable &&
    left.configurable === right.configurable
  );
}

// Restores shared jsdom clipboard/execCommand descriptors even if a test
// mutated them with raw Object.defineProperty without defineGlobalProperty.
function restoreSharedClipboardDescriptors(): string[] {
  const unrecoverable: string[] = [];
  for (const {
    label,
    target,
    key,
    descriptor,
  } of initialClipboardDescriptors) {
    const current = Object.getOwnPropertyDescriptor(target, key);
    if (samePropertyDescriptor(current, descriptor)) continue;
    try {
      if (descriptor) {
        Object.defineProperty(target, key, descriptor);
      } else if (!Reflect.deleteProperty(target, key)) {
        unrecoverable.push(label);
      }
    } catch {
      unrecoverable.push(label);
    }
  }
  return unrecoverable;
}

function assertSharedClipboardDescriptorsRestored(unrecoverable: string[]) {
  if (unrecoverable.length === 0) return;
  throw new Error(
    `This test left a non-configurable ${unrecoverable.join(", ")} property on the shared jsdom environment. ` +
      "Use defineGlobalProperty() from @/test/global-properties instead of Object.defineProperty().",
  );
}

function resetDocumentGlobals(): string[] {
  if (typeof document === "undefined") return [];
  // A test may stub storage with a plain object; vi.stubGlobal restores the
  // real one afterwards, which that test never wrote to.
  for (const storage of [localStorage, sessionStorage]) {
    if (storage instanceof Storage) storage.clear();
  }
  document.body.replaceChildren();
  for (const attribute of [...document.body.attributes]) {
    document.body.removeAttribute(attribute.name);
  }
  for (const node of [...document.head.childNodes]) {
    if (!initialHeadNodes.includes(node)) node.remove();
  }
  for (const attribute of [...document.documentElement.attributes]) {
    document.documentElement.removeAttribute(attribute.name);
  }
  document.title = "";
  if ("lingerDesktop" in window) {
    Reflect.deleteProperty(window, "lingerDesktop");
  }
  if (window.location.href !== initialUrl) {
    window.history.replaceState(null, "", initialUrl);
  }
  return restoreSharedClipboardDescriptors();
}

// The worker's real timer functions, captured by the first file to load this
// setup: a later file may already run with a leaked replacement.
type TimerGlobal =
  | "setTimeout"
  | "clearTimeout"
  | "setInterval"
  | "clearInterval"
  | "requestAnimationFrame"
  | "cancelAnimationFrame"
  | "Date";
const TIMER_GLOBALS: TimerGlobal[] = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Date",
];
const realTimers = ((
  globalThis as { __lingerRealTimers?: Record<TimerGlobal, unknown> }
).__lingerRealTimers ??= Object.fromEntries(
  TIMER_GLOBALS.map((name) => [name, globalThis[name]]),
) as Record<TimerGlobal, unknown>);

function restoreTimerGlobal(name: TimerGlobal) {
  if (realTimers[name] === undefined) {
    Reflect.deleteProperty(globalThis, name);
    return;
  }
  try {
    Object.assign(globalThis, { [name]: realTimers[name] });
  } catch {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: realTimers[name],
      writable: true,
    });
  }
}

// Motion's singleton frame loop (motion-dom's createRenderBatcher) keeps a
// module-level `runNextFrame` flag that only clears when its `processBatch`
// callback executes. Cancelling its rAF handle without running it once after
// React unmounts would stall Motion (<AnimatePresence mode="wait">, etc.) for
// every later test in this shared worker.
function isMotionFrameLoop(callback: FrameRequestCallback): boolean {
  return (
    callback.name === "processBatch" &&
    callback.length === 0 &&
    Function.prototype.toString
      .call(callback)
      .includes("MotionGlobalConfig.useManualTiming")
  );
}

function cancelPendingAnimationFrames() {
  const tracker = (
    globalThis as { [ANIMATION_FRAME_TRACKER]?: AnimationFrameTracker }
  )[ANIMATION_FRAME_TRACKER];
  if (!tracker || tracker.pending.size === 0) return;
  const motionCallbacks = new Set<FrameRequestCallback>();
  for (const [handle, callback] of [...tracker.pending.entries()]) {
    tracker.pending.delete(handle);
    tracker.rawCancel(handle);
    if (isMotionFrameLoop(callback)) {
      motionCallbacks.add(callback);
    }
  }
  for (const callback of motionCallbacks) {
    callback(performance.now());
  }
  // Cancel any follow-up frame scheduled while draining Motion's empty batch.
  for (const handle of [...tracker.pending.keys()]) {
    tracker.pending.delete(handle);
    tracker.rawCancel(handle);
  }
}

// A spy created on a timer while fake timers are on records the fake clock's
// function as the original; restoring it after useRealTimers writes that dead
// function back, and every later timer in the worker never fires (waitFor
// stops re-checking, or requestAnimationFrame never triggers). Restore the real
// ones and fail the test that leaked.
function assertRealTimerGlobals() {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const leaked = TIMER_GLOBALS.filter(
    (name) => globalThis[name] !== realTimers[name],
  );
  if (leaked.length === 0) return;
  for (const name of leaked) {
    restoreTimerGlobal(name);
  }
  throw new Error(
    `This test left fake ${leaked.join(", ")} on the global object. ` +
      "Restore timer spies and global stubs before vi.useRealTimers(), or create them before vi.useFakeTimers().",
  );
}

export function assertRealTimerGlobalsForTest() {
  assertRealTimerGlobals();
}

afterEach(() => {
  try {
    cleanupRenderedComponents?.();
    // Shared modules such as Motion's frame loop keep a "frame requested" flag
    // until their callback runs; dropping a fake frame or timer would stall
    // them for every later file in this worker, so pending ones run first.
    if (vi.isFakeTimers()) vi.runOnlyPendingTimers();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    restoreGlobalProperties();
    // TanStack Query keeps focus and network state in module singletons that a
    // test drives through browser events; a stale "offline" or "unfocused"
    // would pause every later file's queries in this worker.
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
    resetVoicePip?.();
    const unrecoverableClipboardGlobals = resetDocumentGlobals();
    resetComposerAttachmentDraftsForTest();
    resetRecentOwnSendsForTest();
    // The language, theme, and active toasts are module state shared within a worker.
    resetLanguageForTest();
    resetThemeForTest();
    clearToasts();
    resetRoomTimelineReadingPositions?.();
    resetRecordingWindow?.();
    resetVoiceUi?.();
    resetThreadComposerFocus?.();
    resetSuppressedFollowUpClick?.();
    // Timers first: a later assertion that throws must not leave a leaked fake
    // timer or undrained jsdom animation frame on the window the next file shares.
    try {
      assertRealTimerGlobals();
    } finally {
      cancelPendingAnimationFrames();
    }
    // Re-sweep shared DOM descriptors after vi.restoreAllMocks() and
    // vi.unstubAllGlobals() so a spy created over a raw Object.defineProperty
    // override cannot write that leaked override back onto the shared window.
    const postMockUnrecoverableGlobals = restoreSharedClipboardDescriptors();
    assertSharedClipboardDescriptorsRestored([
      ...new Set([
        ...unrecoverableClipboardGlobals,
        ...postMockUnrecoverableGlobals,
      ]),
    ]);
    assertNoUnhandledTestRoutes();
  }
});

afterAll(async () => {
  // A file can finish while a heavy React.lazy chunk (such as BlockNote /
  // Mantine via ReadOnlyBlockNoteDocumentLoader) is still being fetched and
  // transformed by Vite's module runner. If the worker tears down its jsdom
  // environment or RPC channel before that graph settles, Vitest raises
  // EnvironmentTeardownError against whichever suite finishes at teardown.
  // Draining here lets every in-flight dynamic import complete cleanly and
  // sweeps any styles appended to document.head.
  await vi.dynamicImportSettled();
  resetDocumentGlobals();
});
