import {
  Component,
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { DESKTOP_UPDATE_PANEL_OPEN_EVENT } from "./desktop-update-panel-trigger";
import type { DesktopUpdateRuntimeProps } from "./desktop-update-runtime";

const LazyDesktopUpdateRuntime = lazy(() => import("./desktop-update-runtime"));

export interface DesktopUpdateEntryProps {
  /** Optional lazy runtime override (defaults to the lazy desktop-update chunk). */
  readonly runtimeComponent?: ComponentType<DesktopUpdateRuntimeProps>;
}

export class DesktopUpdateErrorBoundary extends Component<
  { readonly children: ReactNode; readonly onError?: () => void },
  { readonly hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError(): { readonly hasError: boolean } {
    return { hasError: true };
  }

  override componentDidCatch(): void {
    this.props.onError?.();
  }

  override render(): ReactNode {
    return this.state.hasError ? null : this.props.children;
  }
}

/** True only inside Linger Desktop builds that expose the updater IPC bridge. */
export function hasDesktopUpdateBridge(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as { lingerDesktop?: { update?: { getState?: unknown } } })
      .lingerDesktop?.update?.getState === "function"
  );
}

/**
 * Lazy-loaded desktop update entry rendered directly above the avatar in the
 * left Space Rail. Returns null in browsers without fetching any updater UI or
 * CSS chunk.
 */
export function DesktopUpdateEntry({
  runtimeComponent: RuntimeComponent = LazyDesktopUpdateRuntime,
}: DesktopUpdateEntryProps = {}) {
  const hasBridge = hasDesktopUpdateBridge();
  const [runtimeFailed, setRuntimeFailed] = useState(false);
  const runtimeOpenerMountedRef = useRef(false);
  const pendingSheetOpenRef = useRef(false);

  // Buffer early `mode: "sheet"` open requests fired before the lazy runtime
  // chunk finishes mounting (cold start) and replay once on mount. Legacy
  // check-mode dispatches remain unhandled until the live runtime is ready so
  // callers relying on synchronous check invocation are not fooled.
  useEffect(() => {
    if (!hasBridge || runtimeFailed || typeof window === "undefined") {
      pendingSheetOpenRef.current = false;
      return;
    }
    const onOpenPanel = (event: Event) => {
      if (runtimeOpenerMountedRef.current || event.defaultPrevented) {
        return;
      }
      const detail = "detail" in event ? event.detail : undefined;
      if (
        typeof detail !== "object" ||
        detail === null ||
        !("mode" in detail) ||
        detail.mode !== "sheet"
      ) {
        return;
      }
      event.preventDefault();
      pendingSheetOpenRef.current = true;
    };
    window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);
    return () => {
      // Only detach the window listener here: preserving the per-instance ref
      // lets accepted events from sibling effects survive React StrictMode's
      // simulated mount -> cleanup -> remount cycle, while a real unmount
      // discards the component instance and its ref with zero global leakage.
      window.removeEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);
    };
  }, [hasBridge, runtimeFailed]);

  const handlePanelOpenerMount = useCallback(() => {
    runtimeOpenerMountedRef.current = true;
    const shouldOpenSheet = pendingSheetOpenRef.current;
    pendingSheetOpenRef.current = false;
    return shouldOpenSheet;
  }, []);

  const handlePanelOpenerUnmount = useCallback(() => {
    runtimeOpenerMountedRef.current = false;
  }, []);

  const handleRuntimeError = useCallback(() => {
    pendingSheetOpenRef.current = false;
    setRuntimeFailed(true);
  }, []);

  if (!hasBridge) return null;
  return (
    <DesktopUpdateErrorBoundary onError={handleRuntimeError}>
      <Suspense fallback={null}>
        <RuntimeComponent
          onPanelOpenerMount={handlePanelOpenerMount}
          onPanelOpenerUnmount={handlePanelOpenerUnmount}
        />
      </Suspense>
    </DesktopUpdateErrorBoundary>
  );
}
