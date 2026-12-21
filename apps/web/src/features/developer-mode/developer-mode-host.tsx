import { lazy, Suspense } from "react";

import { useOptionalDeveloperMode } from "./developer-mode-context";

const LazyDebugPanelDrawer = lazy(async () => ({
  default: (await import("./debug-panel/debug-panel-drawer")).DebugPanelDrawer,
}));

/**
 * Mounts the Developer Debug Panel chunk lazily only while Developer Mode is
 * enabled and the user opens the drawer, keeping the initial Web bundle budget
 * unaffected and aborting in-flight trace queries immediately when disabled.
 */
export function DeveloperDebugPanelHost() {
  const devMode = useOptionalDeveloperMode();
  if (!devMode?.state.enabled || !devMode.debugPanelOpen) return null;
  return (
    <Suspense fallback={null}>
      <LazyDebugPanelDrawer />
    </Suspense>
  );
}
