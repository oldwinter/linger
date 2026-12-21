import { lazy, Suspense } from "react";

import { useOptionalDeveloperMode } from "./developer-mode-context";

const LazyDebugPanelDrawer = lazy(async () => ({
  default: (await import("./debug-panel/debug-panel-drawer")).DebugPanelDrawer,
}));

/**
 * Mounts the Developer Debug Panel chunk lazily only after the user opens it,
 * keeping the initial Web bundle budget completely unaffected.
 */
export function DeveloperDebugPanelHost() {
  const devMode = useOptionalDeveloperMode();
  if (!devMode?.debugPanelOpen) return null;
  return (
    <Suspense fallback={null}>
      <LazyDebugPanelDrawer />
    </Suspense>
  );
}
