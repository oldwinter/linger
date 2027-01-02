import {
  Component,
  type ComponentType,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";

export interface DeferredComponentLoader<P> {
  load: () => Promise<ComponentType<P>>;
  peek: () => ComponentType<P> | null;
  resetForTest: () => void;
  setLoaderForTest: (
    nextLoader: (() => Promise<ComponentType<P>>) | null,
  ) => void;
}

/**
 * Creates a non-poisoning, deduplicated dynamic-import loader for cold-path
 * Room UI components.
 *
 * - Never starts importing until a consumer mounts.
 * - Caches the resolved component so subsequent mounts render synchronously.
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

  const resetForTest = () => {
    generation += 1;
    cached = null;
    inFlight = null;
    overrideLoader = null;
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

interface DeferredLoadedBox<P> {
  readonly component: ComponentType<P> | null;
  readonly failed: boolean;
  readonly loader: DeferredComponentLoader<P>;
}

/**
 * Loads a cold-path component on mount while guarding against unmounted
 * setState, React StrictMode double-mount, and permanent rejection caching.
 */
export function useDeferredComponent<P>(
  loader: DeferredComponentLoader<P>,
  options: UseDeferredComponentOptions = {},
): DeferredComponentState<P> {
  const { enabled = true, onLoadError, retryOnOnline = false } = options;
  const [box, setBox] = useState<DeferredLoadedBox<P>>(() => ({
    component: enabled ? loader.peek() : null,
    failed: false,
    loader,
  }));
  const onLoadErrorRef = useRef(onLoadError);

  useEffect(() => {
    onLoadErrorRef.current = onLoadError;
  }, [onLoadError]);

  const syncedComponent = enabled ? loader.peek() : null;
  const currentComponent =
    syncedComponent ?? (box.loader === loader ? box.component : null);
  const currentFailed =
    currentComponent !== null
      ? false
      : box.loader === loader
        ? box.failed
        : false;

  useEffect(() => {
    if (!enabled || loader.peek() !== null) return;

    let active = true;
    const run = () => {
      void loader.load().then(
        (component) => {
          if (!active) return;
          setBox({ component, failed: false, loader });
        },
        (error: unknown) => {
          if (!active) return;
          setBox({ component: null, failed: true, loader });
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
  }, [enabled, loader, retryOnOnline]);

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
