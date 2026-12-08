import { Component, lazy, type ReactNode, Suspense } from "react";

const LazyDesktopUpdateRuntime = lazy(() => import("./desktop-update-runtime"));

export class DesktopUpdateErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError(): { readonly hasError: boolean } {
    return { hasError: true };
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
export function DesktopUpdateEntry() {
  if (!hasDesktopUpdateBridge()) return null;
  return (
    <DesktopUpdateErrorBoundary>
      <Suspense fallback={null}>
        <LazyDesktopUpdateRuntime />
      </Suspense>
    </DesktopUpdateErrorBoundary>
  );
}
