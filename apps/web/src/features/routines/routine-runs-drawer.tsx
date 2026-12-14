import { lazy, Suspense } from "react";

import type { RoutineRunsDrawerProps } from "./routine-runs-drawer-content";

const LazyRoutineRunsDrawerContent = lazy(
  () => import("./routine-runs-drawer-content"),
);

/**
 * Lazy-loaded execution history modal/drawer (`GET /v0/routines/:id/runs`
 * + `POST /v0/routines/:id/runs/:runId/cancel`).
 */
export function RoutineRunsDrawer(props: RoutineRunsDrawerProps) {
  return (
    <Suspense fallback={null}>
      <LazyRoutineRunsDrawerContent {...props} />
    </Suspense>
  );
}
