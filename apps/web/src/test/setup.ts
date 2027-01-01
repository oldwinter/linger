import { afterAll, afterEach, expect, vi } from "vitest";

import {
  createMediaQueryList,
  restoreGlobalProperties,
} from "@/test/global-properties";
// Marks a global this setup wrapped, so a file loading it again in a shared
// environment does not wrap the wrapper.
const SETUP_WRAPPED = Symbol.for("linger.test.setupWrapped");
// Shared per-worker handle registry so every test file loading this setup can
// cancel undrained jsdom animation frames at teardown.
const ANIMATION_FRAME_TRACKER = Symbol.for("linger.test.animationFrameTracker");
// Cached per-worker DOM harness so shared jsdom workers initialize jest-dom,
// RTL, Motion, and React Query once instead of repeating imports per file.
const DOM_HARNESS = Symbol.for("linger.test.domHarness");
// Per-worker lazy reset registries: stateful modules self-register on import
// (under MODE === "test") so setup.ts never eagerly loads unused app graphs.
const PRE_RESET_REGISTRY = Symbol.for("linger.test.preResetRegistry");
const RESET_REGISTRY = Symbol.for("linger.test.resetRegistry");
const ASSERT_REGISTRY = Symbol.for("linger.test.assertRegistry");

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

interface DomHarness {
  document: Document;
  cleanup: () => void;
  focusManager: { setFocused: (focused?: boolean) => void };
  onlineManager: { setOnline: (online: boolean) => void };
  initialHeadNodes: ChildNode[];
  initialUrl: string;
  initialClipboardDescriptors: SavedGlobalDescriptor[];
}

type TestCallbackSet = Set<() => void>;

const globalRegistry = globalThis as {
  [ANIMATION_FRAME_TRACKER]?: AnimationFrameTracker;
  [DOM_HARNESS]?: DomHarness;
  [PRE_RESET_REGISTRY]?: TestCallbackSet;
  [RESET_REGISTRY]?: TestCallbackSet;
  [ASSERT_REGISTRY]?: TestCallbackSet;
  __lingerRealTimers?: Record<TimerGlobal, unknown>;
};

const preResetRegistry = (globalRegistry[PRE_RESET_REGISTRY] ??= new Set());
const resetRegistry = (globalRegistry[RESET_REGISTRY] ??= new Set());
const assertRegistry = (globalRegistry[ASSERT_REGISTRY] ??= new Set());

// Pure logic tests opt into Node and pay zero React/DOM/store setup cost.
let domHarness: DomHarness | undefined = globalRegistry[DOM_HARNESS];
if (
  typeof document !== "undefined" &&
  (!domHarness || domHarness.document !== document)
) {
  // React 19's react-dom-client captures `setTimeout` and `console.createTask`
  // once at module load. Temporarily intercept both while loading React DOM so:
  // 1) React's 300 ms Suspense fallback-reveal throttle (`bound commitRootWhenReady`)
  //    yields 0 ms instead of sleeping 300 ms on every Suspense mount in jsdom;
  // 2) React dev skips Node 26 `console.createTask` async-task wrappers on every
  //    fiber render. Both globals are restored immediately in `finally`.
  const realSetTimeout = globalThis.setTimeout;
  const consoleRecord = Reflect.get(globalThis, "console") as unknown as
    | Record<string, unknown>
    | undefined;
  const hadCreateTask =
    consoleRecord !== undefined &&
    Object.prototype.hasOwnProperty.call(consoleRecord, "createTask");
  const savedCreateTask = consoleRecord?.createTask;
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const effectiveDelay =
      typeof delay === "number" &&
      delay > 0 &&
      delay <= 300 &&
      typeof callback === "function" &&
      callback.name === "bound commitRootWhenReady"
        ? 0
        : delay;
    return realSetTimeout(callback, effectiveDelay, ...args);
  }) as typeof setTimeout;
  if (consoleRecord && typeof savedCreateTask === "function") {
    consoleRecord.createTask = undefined;
  }

  let jestDomMatchers: Record<string, never>;
  let MotionGlobalConfig: { skipAnimations?: boolean };
  let cleanup: () => void;
  let configure: (options: { asyncUtilTimeout: number }) => void;
  let focusManager: { setFocused: (focused?: boolean) => void };
  let onlineManager: { setOnline: (online: boolean) => void };
  try {
    // Extend vitest's expect directly instead of importing jest-dom/vitest,
    // which relies on hoisted `vitest` resolution and fails under pnpm GVS.
    const [jestDomMod, motionMod, rtlMod, rqMod, reactMod] = await Promise.all([
      import("@testing-library/jest-dom/matchers"),
      import("motion-utils"),
      import("@testing-library/react"),
      import("@tanstack/react-query"),
      import("react"),
      import("react-dom/client"),
    ]);
    // React 19 dev captures an Error("react-stack-top-frame") on the first 10k
    // React.createElement / cloneElement calls per commit (heavily hit by
    // HugeiconsIcon, react-router, and Mantine). Pinning the counter above the
    // 10k cap skips those dev owner-stack allocations with zero behavior change.
    const reactInternals = (
      reactMod as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: Record<
          string,
          unknown
        >;
      }
    ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    if (
      reactInternals &&
      "recentlyCreatedOwnerStacks" in reactInternals &&
      Object.getOwnPropertyDescriptor(
        reactInternals,
        "recentlyCreatedOwnerStacks",
      )?.configurable !== false
    ) {
      Object.defineProperty(reactInternals, "recentlyCreatedOwnerStacks", {
        configurable: true,
        enumerable: true,
        get: () => 100_000,
        set: () => undefined,
      });
    }
    const { default: _default, ...restMatchers } = jestDomMod;
    void _default;
    jestDomMatchers = restMatchers as unknown as Record<string, never>;
    MotionGlobalConfig = motionMod.MotionGlobalConfig;
    cleanup = rtlMod.cleanup;
    configure = rtlMod.configure;
    focusManager = rqMod.focusManager;
    onlineManager = rqMod.onlineManager;
  } finally {
    globalThis.setTimeout = realSetTimeout;
    if (consoleRecord && hadCreateTask) {
      consoleRecord.createTask = savedCreateTask;
    }
  }
  expect.extend(jestDomMatchers);
  // Testing Library findBy/waitFor and vi.waitFor share the 12s budget. They resolve
  // as soon as the condition holds (in ~1ms via adaptive polling), so this only bounds
  // how long a genuinely failing wait takes; cold Vite lazy-chunk transforms can exceed
  // 5s on a heavily loaded CI runner or multi-lane host.
  configure({ asyncUtilTimeout: 12_000 });
  MotionGlobalConfig.skipAnimations = true;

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
    globalRegistry[ANIMATION_FRAME_TRACKER] = {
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

  // @testing-library/dom's waitFor() polls with a fixed 50 ms setInterval when
  // waiting on non-DOM state (React Query cache, Zustand stores, mock spies,
  // or post-mutation async chains). Replacing only its real-timer poll
  // (`checkRealTimersCallback` at the default 50 ms) with an adaptive schedule
  // (1 -> 4 -> 10 -> 25 ms) eliminates ~50 ms of idle sleep per waitFor while
  // keeping fake timers and all non-waitFor intervals untouched.
  if (
    typeof globalThis.setInterval === "function" &&
    typeof globalThis.clearInterval === "function" &&
    !(SETUP_WRAPPED in globalThis.setInterval)
  ) {
    const rawSetInterval = globalThis.setInterval.bind(globalThis);
    const rawClearInterval = globalThis.clearInterval.bind(globalThis);
    const rawSetTimeout = globalThis.setTimeout.bind(globalThis);
    const rawClearTimeout = globalThis.clearTimeout.bind(globalThis);
    const adaptiveIntervals = new Map<number, ReturnType<typeof setTimeout>>();
    const backoffMs = [1, 4, 10, 25] as const;
    let nextSyntheticId = -1;

    Object.defineProperty(globalThis, "setInterval", {
      configurable: true,
      enumerable: true,
      value: Object.assign(
        (callback: TimerHandler, delay?: number, ...args: unknown[]) => {
          if (
            typeof callback === "function" &&
            callback.name === "checkRealTimersCallback" &&
            delay === 50 &&
            args.length === 0
          ) {
            const id = nextSyntheticId--;
            let step = 0;
            const schedule = () => {
              const wait = backoffMs[Math.min(step, backoffMs.length - 1)]!;
              step += 1;
              const timer = rawSetTimeout(() => {
                if (!adaptiveIntervals.has(id)) return;
                try {
                  callback();
                } catch (err) {
                  adaptiveIntervals.delete(id);
                  throw err;
                }
                if (adaptiveIntervals.has(id)) {
                  schedule();
                }
              }, wait);
              adaptiveIntervals.set(id, timer);
            };
            schedule();
            return id;
          }
          return rawSetInterval(callback, delay, ...args);
        },
        { [SETUP_WRAPPED]: true },
      ),
      writable: true,
    });
    Object.defineProperty(globalThis, "clearInterval", {
      configurable: true,
      enumerable: true,
      value: Object.assign(
        (id?: ReturnType<typeof setInterval>) => {
          if (typeof id === "number" && id < 0) {
            const timer = adaptiveIntervals.get(id);
            if (timer !== undefined) {
              adaptiveIntervals.delete(id);
              rawClearTimeout(timer);
            }
            return;
          }
          rawClearInterval(id);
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

  // jsdom's getComputedStyle re-evaluates its 400-line default UA stylesheet
  // via @asamuzakjp/dom-selector on every DOM node (and every ancestor for
  // inherited properties like visibility) after any DOM mutation. When no
  // document stylesheets are loaded and an element (plus its ancestors) has no
  // inline styles or selector-sensitive attributes/tags, the computed style is
  // identical to a cached prototype element's real jsdom CSSStyleDeclaration.
  if (
    typeof window.getComputedStyle === "function" &&
    !(SETUP_WRAPPED in window.getComputedStyle)
  ) {
    const rawGetComputedStyle = window.getComputedStyle.bind(window);
    const PLAIN_TAGS = new Set([
      "div",
      "span",
      "p",
      "button",
      "article",
      "section",
      "header",
      "footer",
      "main",
      "nav",
      "aside",
      "label",
      "form",
      "fieldset",
      "select",
      "option",
      "textarea",
      "figure",
      "figcaption",
      "hr",
      "br",
      "mark",
      "time",
      "svg",
      "path",
      "circle",
      "rect",
      "g",
      "line",
      "polyline",
      "polygon",
      "ellipse",
      "defs",
      "clippath",
      "use",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "strong",
      "b",
      "em",
      "i",
      "small",
      "code",
      "li",
      "ul",
      "ol",
      "dl",
      "dt",
      "dd",
      "a",
      "input",
      "img",
      "dialog",
      "table",
      "thead",
      "tbody",
      "tfoot",
      "tr",
      "td",
      "th",
    ]);
    const COMPLEX_UA_ANCESTORS = new Set([
      "address",
      "pre",
      "listing",
      "plaintext",
      "xmp",
      "cite",
      "dfn",
      "em",
      "i",
      "var",
      "b",
      "strong",
      "code",
      "kbd",
      "samp",
      "tt",
      "big",
      "small",
      "sub",
      "sup",
      "area",
      "mark",
      "nobr",
      "bdi",
      "bdo",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "caption",
      "colgroup",
      "col",
      "input",
      "select",
      "textarea",
      "hr",
      "details",
      "summary",
      "marquee",
      "q",
    ]);
    const LIST_ANCESTORS = new Set(["ol", "ul", "dir", "menu"]);
    const NON_INHERITED_STYLE_RE =
      /^(?:width|height|min-|max-|opacity|transform|left|top|right|bottom|inset|position|z-index|flex|grid|padding|margin|gap|background|border|overflow|display|transition|animation|will-change|box-shadow|outline|aspect-ratio|object-fit|translate|scale|rotate|align-|justify-|place-|order|float|clear|clip)/;
    const cachedStylesByDocument = new WeakMap<
      Document,
      Map<string, CSSStyleDeclaration>
    >();
    const HTML_NS = "http://www.w3.org/1999/xhtml";

    const hasInheritedInlineStyle = (style: CSSStyleDeclaration): boolean => {
      for (let i = 0; i < style.length; i += 1) {
        if (!NON_INHERITED_STYLE_RE.test(style[i]!)) return true;
      }
      return false;
    };

    interface StyleKeyInfo {
      readonly key: string;
      readonly ancestors: readonly string[];
      readonly subtype: string;
    }

    const canUsePlainStyle = (element: Element): StyleKeyInfo | null => {
      const doc = element.ownerDocument;
      if (!doc || doc.styleSheets.length > 0) return null;
      const tag = element.localName;
      if (!PLAIN_TAGS.has(tag)) return null;
      if (element === doc.activeElement) return null;
      if (
        (element as HTMLElement).style?.length ||
        element.hasAttribute("hidden") ||
        element.hasAttribute("popover") ||
        element.hasAttribute("dir")
      ) {
        return null;
      }
      let subtype = "";
      if (tag === "a") {
        subtype = element.hasAttribute("href") ? "href" : "nohref";
      } else if (tag === "input") {
        const inputType = (
          element.getAttribute("type") ?? "text"
        ).toLowerCase();
        if (inputType === "hidden") return null;
        subtype = inputType;
      } else if (tag === "dialog") {
        subtype = element.hasAttribute("open") ? "open" : "closed";
      } else if (tag === "img") {
        if (element.hasAttribute("sizes")) return null;
      } else if (tag === "table") {
        if (element.hasAttribute("rules") || element.hasAttribute("frame")) {
          return null;
        }
      }
      const ancestors: string[] = [];
      const isListTag = tag === "li" || tag === "ul" || tag === "ol";
      let parent = element.parentElement;
      while (parent) {
        const parentStyle = parent.style;
        if (
          (parentStyle?.length && hasInheritedInlineStyle(parentStyle)) ||
          parent.hasAttribute("hidden") ||
          parent.hasAttribute("popover") ||
          parent.hasAttribute("dir")
        ) {
          return null;
        }
        const parentTag = parent.localName;
        if (parentTag === "button") {
          ancestors.push("button");
        } else if (parentTag === "a") {
          if (parent.hasAttribute("href")) ancestors.push("a[href]");
        } else if (parentTag === "dialog") {
          if (!parent.hasAttribute("open")) return null;
          ancestors.push("dialog[open]");
        } else if (parentTag === "table") {
          if (parent.hasAttribute("rules") || parent.hasAttribute("frame")) {
            return null;
          }
          ancestors.push("table");
        } else if (parentTag === "th") {
          ancestors.push("th");
        } else if (
          parentTag === "thead" ||
          parentTag === "tbody" ||
          parentTag === "tfoot" ||
          parentTag === "tr" ||
          parentTag === "td"
        ) {
          if (tag === "tr" || tag === "td" || tag === "th") {
            ancestors.push(parentTag);
          }
        } else if (LIST_ANCESTORS.has(parentTag)) {
          if (isListTag) return null;
        } else if (COMPLEX_UA_ANCESTORS.has(parentTag)) {
          return null;
        }
        parent = parent.parentElement;
      }
      const ns = element.namespaceURI ?? HTML_NS;
      const ancestorKey = ancestors.length > 0 ? `${ancestors.join("<")}|` : "";
      return {
        ancestors,
        key: `${ancestorKey}${ns}:${tag}:${subtype}`,
        subtype,
      };
    };

    const getCachedStyle = (
      doc: Document,
      element: Element,
      info: StyleKeyInfo,
    ): CSSStyleDeclaration => {
      let docCache = cachedStylesByDocument.get(doc);
      if (!docCache) {
        docCache = new Map<string, CSSStyleDeclaration>();
        cachedStylesByDocument.set(doc, docCache);
      }
      let style = docCache.get(info.key);
      if (!style) {
        const ns = element.namespaceURI;
        const probe =
          ns && ns !== HTML_NS
            ? doc.createElementNS(ns, element.localName)
            : doc.createElement(element.localName);
        if (element.localName === "a" && info.subtype === "href") {
          probe.setAttribute("href", "#");
        } else if (element.localName === "input" && info.subtype) {
          probe.setAttribute("type", info.subtype);
        } else if (element.localName === "dialog" && info.subtype === "open") {
          probe.setAttribute("open", "");
        }
        let current: Element = probe;
        for (const anc of info.ancestors) {
          let wrapper: Element;
          if (anc === "a[href]") {
            wrapper = doc.createElement("a");
            wrapper.setAttribute("href", "#");
          } else if (anc === "dialog[open]") {
            wrapper = doc.createElement("dialog");
            wrapper.setAttribute("open", "");
          } else {
            wrapper = doc.createElement(anc);
          }
          wrapper.appendChild(current);
          current = wrapper;
        }
        style = rawGetComputedStyle(probe);
        docCache.set(info.key, style);
      }
      return style;
    };

    const RAW_GET_COMPUTED_STYLE = Symbol.for(
      "linger.test.rawGetComputedStyle",
    );
    Object.defineProperty(window, "getComputedStyle", {
      configurable: true,
      enumerable: true,
      value: Object.assign(
        (element: Element, pseudoElt?: string | null): CSSStyleDeclaration => {
          if (!pseudoElt && element instanceof Element) {
            const info = canUsePlainStyle(element);
            if (info) {
              return getCachedStyle(element.ownerDocument, element, info);
            }
          }
          return rawGetComputedStyle(element, pseudoElt);
        },
        {
          [SETUP_WRAPPED]: true,
          [RAW_GET_COMPUTED_STYLE]: rawGetComputedStyle,
        },
      ),
      writable: true,
    });
  }

  domHarness = {
    document,
    cleanup,
    focusManager,
    onlineManager,
    initialHeadNodes: [...document.head.childNodes],
    initialUrl: window.location.href,
    initialClipboardDescriptors: [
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
      {
        label: "window.innerWidth",
        target: window,
        key: "innerWidth",
        descriptor: Object.getOwnPropertyDescriptor(window, "innerWidth"),
      },
      {
        label: "window.innerHeight",
        target: window,
        key: "innerHeight",
        descriptor: Object.getOwnPropertyDescriptor(window, "innerHeight"),
      },
      {
        label: "window.matchMedia",
        target: window,
        key: "matchMedia",
        descriptor: Object.getOwnPropertyDescriptor(window, "matchMedia"),
      },
    ],
  };
  globalRegistry[DOM_HARNESS] = domHarness;
}

// vi.waitFor defaults to a 1s wall-clock budget; align it with the Testing Library
// wait. vi is shared by files sharing a worker, so it is wrapped once.
if (!(SETUP_WRAPPED in vi.waitFor)) {
  const waitForWithDefault = vi.waitFor;
  vi.waitFor = Object.assign(
    ((callback, options) =>
      waitForWithDefault(
        callback,
        typeof options === "number"
          ? { interval: 10, timeout: options }
          : { interval: 10, timeout: 12_000, ...options },
      )) as typeof vi.waitFor,
    { [SETUP_WRAPPED]: true },
  );
}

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
  if (!domHarness) return [];
  const unrecoverable: string[] = [];
  for (const {
    label,
    target,
    key,
    descriptor,
  } of domHarness.initialClipboardDescriptors) {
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
  if (!domHarness || typeof document === "undefined") return [];
  // A test may stub storage with a plain object; vi.stubGlobal restores the
  // real one afterwards, which that test never wrote to.
  for (const storage of [localStorage, sessionStorage] as unknown[]) {
    if (
      storage instanceof Storage ||
      (typeof storage === "object" &&
        storage !== null &&
        typeof (storage as { clear?: unknown }).clear === "function")
    ) {
      (storage as { clear: () => void }).clear();
    }
  }
  document.body.replaceChildren();
  for (const attribute of [...document.body.attributes]) {
    document.body.removeAttribute(attribute.name);
  }
  for (const node of [...document.head.childNodes]) {
    if (!domHarness.initialHeadNodes.includes(node)) node.remove();
  }
  for (const attribute of [...document.documentElement.attributes]) {
    document.documentElement.removeAttribute(attribute.name);
  }
  document.title = "";
  if ("lingerDesktop" in window) {
    Reflect.deleteProperty(window, "lingerDesktop");
  }
  if (window.location.href !== domHarness.initialUrl) {
    window.history.replaceState(null, "", domHarness.initialUrl);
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
const realTimers = (globalRegistry.__lingerRealTimers ??= Object.fromEntries(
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

const MAX_MOTION_FRAME_DRAIN_PASSES = 4;
// Monotonic increments (ms) used only when synchronous real-time passes leave
// motion-dom's `processBatch` pending (for example, DocumentProjectionNode's
// `delay(resizeUnblockUpdate, 250)` keepAlive callback waiting on
// `performance.now()`, or a delay captured while fake timers had jumped ahead
// of wall-clock time). Short initial steps settle the 250 ms resize unblock
// delay plus its empty follow-up frame; larger steps handle longer finite
// delays and fake-timer jumps while remaining bounded against infinite loops.
const MOTION_TIME_ADVANCE_STEP_MS = [
  50, 50, 50, 50, 50, 50, 100, 200, 500, 1_000, 5_000, 60_000, 3_600_000,
  86_400_000, 50,
] as const;

function hasPendingMotionFrameLoop(tracker: AnimationFrameTracker): boolean {
  for (const callback of tracker.pending.values()) {
    if (isMotionFrameLoop(callback)) return true;
  }
  return false;
}

function drainAnimationFramePass(
  tracker: AnimationFrameTracker,
  timestamp: number,
): Set<FrameRequestCallback> {
  const motionCallbacks = new Set<FrameRequestCallback>();
  for (const [handle, callback] of [...tracker.pending.entries()]) {
    tracker.pending.delete(handle);
    tracker.rawCancel(handle);
    if (isMotionFrameLoop(callback)) {
      motionCallbacks.add(callback);
    }
  }
  for (const callback of motionCallbacks) {
    callback(timestamp);
  }
  return motionCallbacks;
}

function drainMotionLoopWithSimulatedTime(
  tracker: AnimationFrameTracker,
): void {
  if (
    typeof performance === "undefined" ||
    typeof performance.now !== "function"
  ) {
    return;
  }
  const priorNowDescriptor = Object.getOwnPropertyDescriptor(
    performance,
    "now",
  );
  const canDefineNow =
    priorNowDescriptor === undefined
      ? Object.isExtensible(performance)
      : priorNowDescriptor.configurable !== false;
  const canAssignNow =
    !canDefineNow &&
    priorNowDescriptor !== undefined &&
    priorNowDescriptor.writable === true;
  if (!canDefineNow && !canAssignNow) return;

  const priorNow = canAssignNow ? performance.now : undefined;
  const baseRealNow = performance.now();
  let simulatedOffsetMs = 0;
  const syntheticNow = () => baseRealNow + simulatedOffsetMs;
  const advancedMotionCallbacks = new Set<FrameRequestCallback>();

  try {
    if (canDefineNow) {
      Object.defineProperty(performance, "now", {
        configurable: true,
        enumerable: priorNowDescriptor?.enumerable ?? false,
        value: syntheticNow,
        writable: true,
      });
    } else {
      performance.now = syntheticNow;
    }

    for (const stepMs of MOTION_TIME_ADVANCE_STEP_MS) {
      if (!hasPendingMotionFrameLoop(tracker)) break;
      simulatedOffsetMs += stepMs;
      const invoked = drainAnimationFramePass(
        tracker,
        baseRealNow + simulatedOffsetMs,
      );
      for (const callback of invoked) {
        advancedMotionCallbacks.add(callback);
      }
    }
  } finally {
    if (canDefineNow) {
      if (priorNowDescriptor !== undefined) {
        Object.defineProperty(performance, "now", priorNowDescriptor);
      } else {
        Reflect.deleteProperty(performance, "now");
      }
    } else if (priorNow !== undefined) {
      performance.now = priorNow;
    }
  }

  // Once the keepAlive loop has drained naturally (`runNextFrame === false` and
  // all step queues are empty), run one empty pass on the restored real clock
  // so motion-dom's `frameData.timestamp` resyncs to real `performance.now()`
  // instead of remaining at the synthetic future timestamp.
  if (advancedMotionCallbacks.size > 0 && !hasPendingMotionFrameLoop(tracker)) {
    const realNow = performance.now();
    for (const callback of advancedMotionCallbacks) {
      callback(realNow);
    }
  }
}

function cancelPendingAnimationFrames() {
  const tracker = globalRegistry[ANIMATION_FRAME_TRACKER];
  if (!tracker || tracker.pending.size === 0) return;
  // A Motion batch whose queued `update` callback triggers `frame.render(...)`
  // (for example, `animateMotionValue`'s `skipAnimations` final-keyframe flush)
  // sets `runNextFrame = true` inside `processBatch` and queues one follow-up
  // empty `processBatch` frame. Cancelling that follow-up rAF without running
  // it leaves `runNextFrame` stuck at `true` in motion-dom's singleton batcher,
  // stalling every later animation in this shared worker. Drain Motion's loop
  // in a strictly bounded loop until no follow-up `processBatch` remains.
  for (let pass = 0; pass < MAX_MOTION_FRAME_DRAIN_PASSES; pass += 1) {
    if (tracker.pending.size === 0) return;
    const invoked = drainAnimationFramePass(tracker, performance.now());
    if (invoked.size === 0) return;
  }
  // A keepAlive Motion callback waiting on wall-clock `performance.now()` (such
  // as DocumentProjectionNode's `delay(resizeUnblockUpdate, 250)` triggered by
  // window resize events) stays pending across synchronous real-time passes.
  // Advance simulated `performance.now()` in bounded steps so it settles and
  // clears `runNextFrame = false` naturally before falling back to cancelling
  // any remaining handles.
  if (hasPendingMotionFrameLoop(tracker)) {
    drainMotionLoopWithSimulatedTime(tracker);
  }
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
    domHarness?.cleanup();
    // Shared modules such as Motion's frame loop keep a "frame requested" flag
    // until their callback runs; dropping a fake frame or timer would stall
    // them for every later file in this worker, so pending ones run first.
    if (vi.isFakeTimers()) vi.runOnlyPendingTimers();
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    restoreGlobalProperties();
    for (const reset of preResetRegistry) reset();
    // TanStack Query keeps focus and network state in module singletons that a
    // test drives through browser events; a stale "offline" or "unfocused"
    // would pause every later file's queries in this worker.
    domHarness?.focusManager.setFocused(undefined);
    domHarness?.onlineManager.setOnline(true);
    const unrecoverableClipboardGlobals = resetDocumentGlobals();
    for (const reset of resetRegistry) reset();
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
    for (const assert of assertRegistry) assert();
  }
});

if (typeof document !== "undefined") {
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
}
