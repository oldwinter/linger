import { lazy, Suspense } from "react";

import type { RoutineDialogProps } from "./routine-dialog-content";
export { deleteRoomRoutine } from "./routine-mutations";
export type { RoutineDialogPrefill } from "./routine-dialog-content";

const LazyRoutineDialogContent = lazy(() => import("./routine-dialog-content"));

/**
 * Lazy-loaded Automation creation & editing dialog. Keeps the full form
 * (cron, event waits, PR watches, advanced orchestration, work-item picker)
 * outside the Room Chat static JavaScript closure.
 */
export function RoutineDialog(props: RoutineDialogProps) {
  const sessionKey = `${props.roomId}:${
    props.routine?.id ??
    (props.createSessionKey !== undefined
      ? `new:${props.createSessionKey}`
      : "new")
  }`;
  return (
    <Suspense fallback={null}>
      <LazyRoutineDialogContent key={sessionKey} {...props} />
    </Suspense>
  );
}
