import {
  Component,
  type ComponentType,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";

export interface DeferredComponentLoader<P> {
  load: () => Promise<ComponentType<P>>;
  peek: () => ComponentType<P> | null;
  resetForTest: () => void;
  setLoaderForTest: (
    nextLoader: (() => Promise<ComponentType<P>>) | null,
  ) => void;
  subscribe: (listener: () => void) => () => void;
}

/**
 * Creates a non-poisoning, deduplicated dynamic-import loader for cold-path
 * Room UI components.
 *
 * - Never starts importing until a consumer mounts.
 * - Caches the resolved component and notifies subscribers so concurrent mounts
 *   never miss a render-to-effect resolution window.
 * - Clears in-flight state on rejection so transient offline/chunk errors never
 *   permanently poison future retries.
 * - Integrates with `withLocalPreloadRetry` so optional cold-path load errors
 *   do not trigger a full-page Vite preload reload.
 */
export function createDeferredComponentLoader<P>(
  defaultLoader: () => Promise<ComponentType<P>>,
): DeferredComponentLoader<P> {
  let cached: ComponentType<P> | null = null;
  let inFlight: Promise<ComponentType<P>> | null = null;
  let overrideLoader: (() => Promise<ComponentType<P>>) | null = null;
  let generation = 0;
  const listeners = new Set<() => void>();

  const emitChange = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const resetForTest = () => {
    generation += 1;
    cached = null;
    inFlight = null;
    overrideLoader = null;
    emitChange();
  };

  if (import.meta.env.MODE === "test") {
    const key = Symbol.for("linger.test.resetRegistry");
    const globalRegistry = globalThis as Record<
      symbol,
      Set<() => void> | undefined
    >;
    (globalRegistry[key] ??= new Set()).add(() => {
      if (overrideLoader !== null) {
        resetForTest();
      }
    });
  }

  return {
    load() {
      if (cached) return Promise.resolve(cached);
      if (inFlight) return inFlight;

      const activeGeneration = generation;
      const runLoader =
        import.meta.env.MODE === "test" && overrideLoader
          ? overrideLoader
          : defaultLoader;

      const promise = withLocalPreloadRetry(runLoader).then(
        (component) => {
          if (generation === activeGeneration) {
            cached = component;
            inFlight = null;
            emitChange();
          }
          return component;
        },
        (error: unknown) => {
          if (generation === activeGeneration) {
            inFlight = null;
          }
          throw error;
        },
      );
      inFlight = promise;
      return promise;
    },
    peek() {
      return cached;
    },
    resetForTest,
    setLoaderForTest(nextLoader) {
      generation += 1;
      cached = null;
      inFlight = null;
      overrideLoader = nextLoader;
      emitChange();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface UseDeferredComponentOptions {
  readonly enabled?: boolean;
  readonly onLoadError?: (error: unknown) => void;
  readonly retryOnOnline?: boolean;
}

export interface DeferredComponentState<P> {
  readonly Component: ComponentType<P> | null;
  readonly failed: boolean;
}

/**
 * Loads a cold-path component on mount while guarding against render-to-effect
 * resolution races, unmounted setState, React StrictMode double-mount, stale
 * disabled state, lingering online listeners, and permanent rejection caching.
 */
export function useDeferredComponent<P>(
  loader: DeferredComponentLoader<P>,
  options: UseDeferredComponentOptions = {},
): DeferredComponentState<P> {
  const { enabled = true, onLoadError, retryOnOnline = false } = options;
  const cachedComponent = useSyncExternalStore(
    loader.subscribe,
    loader.peek,
    () => null,
  );
  const [failedLoader, setFailedLoader] =
    useState<DeferredComponentLoader<P> | null>(null);
  const onLoadErrorRef = useRef(onLoadError);

  useEffect(() => {
    onLoadErrorRef.current = onLoadError;
  }, [onLoadError]);

  const currentComponent = enabled ? cachedComponent : null;
  const currentFailed =
    !enabled || currentComponent !== null ? false : failedLoader === loader;

  useEffect(() => {
    if (!enabled || cachedComponent !== null) return;

    let active = true;
    const run = () => {
      if (!active || loader.peek() !== null) return;
      void loader.load().then(
        () => {
          if (!active) return;
          setFailedLoader((prev) => (prev === loader ? null : prev));
        },
        (error: unknown) => {
          if (!active) return;
          setFailedLoader(loader);
          onLoadErrorRef.current?.(error);
        },
      );
    };

    run();

    if (retryOnOnline && typeof window !== "undefined") {
      window.addEventListener("online", run);
      return () => {
        active = false;
        window.removeEventListener("online", run);
      };
    }

    return () => {
      active = false;
    };
  }, [cachedComponent, enabled, loader, retryOnOnline]);

  return { Component: currentComponent, failed: currentFailed };
}

interface RoomLazyErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallback?: ReactNode;
  readonly onError?: (error: unknown) => void;
}

interface RoomLazyErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Isolates render failures in dynamically loaded cold-path Room components so
 * a broken chunk or secondary surface degrades cleanly without crashing chat.
 */
export class RoomLazyErrorBoundary extends Component<
  RoomLazyErrorBoundaryProps,
  RoomLazyErrorBoundaryState
> {
  override state: RoomLazyErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): RoomLazyErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: unknown): void {
    this.props.onError?.(error);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return this.props.fallback ?? null;
    }
    return this.props.children;
  }
}

export interface SingleActiveMenuCoordinator {
  claim: (close: () => void) => () => void;
}

/**
 * Coordinates single-open-menu mutual exclusion across cold-loading and
 * mounted deferred menus so rapid triggers on sibling elements never race.
 */
export function createSingleActiveMenuCoordinator(): SingleActiveMenuCoordinator {
  let activeClose: (() => void) | null = null;
  return {
    claim(close) {
      if (activeClose && activeClose !== close) {
        activeClose();
      }
      activeClose = close;
      return () => {
        if (activeClose === close) {
          activeClose = null;
        }
      };
    },
  };
}

/**
 * Attaches capture-phase dismiss listeners while a deferred menu chunk is still
 * loading, and enforces single-open-menu mutual exclusion across the full
 * lifetime of the menu so late-arriving chunks never pop up or steal focus.
 */
export function useDeferredMenuGuards({
  anchor,
  coordinator,
  loaded,
  onClose,
}: {
  readonly anchor: HTMLElement | null;
  readonly coordinator: SingleActiveMenuCoordinator;
  readonly loaded: boolean;
  readonly onClose: () => void;
}): void {
  const onCloseRef = useRef(onClose);
  const anchorRef = useRef(anchor);

  useEffect(() => {
    onCloseRef.current = onClose;
    anchorRef.current = anchor;
  }, [anchor, onClose]);

  useEffect(() => {
    return coordinator.claim(() => onCloseRef.current());
  }, [coordinator]);

  useEffect(() => {
    if (loaded || typeof window === "undefined") return;

    const dismiss = () => onCloseRef.current();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
        const targetAnchor = anchorRef.current;
        if (targetAnchor?.isConnected) {
          targetAnchor.focus({ preventScroll: true });
        }
        return;
      }
      if (
        event.key === "Shift" ||
        event.key === "Control" ||
        event.key === "Alt" ||
        event.key === "Meta"
      ) {
        return;
      }
      dismiss();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("contextmenu", dismiss, true);
    window.addEventListener("scroll", dismiss, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", dismiss, { passive: true });
    window.addEventListener("blur", dismiss);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("contextmenu", dismiss, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [loaded]);
}
