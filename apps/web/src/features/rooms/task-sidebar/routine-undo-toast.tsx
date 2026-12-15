import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { routinesMessages as m } from "./routines.messages";

export function RoutineUndoToast({
  failed,
  onUndo,
  pending,
  routine,
  secondsLeft,
}: {
  failed: boolean;
  onUndo: () => void;
  pending: boolean;
  routine: TeamHubRoutine;
  secondsLeft: number;
}) {
  const t = useT();
  return (
    <div
      className="town-toast-enter flex items-center gap-3 rounded-xl bg-popover px-4 py-2.5 text-sm text-foreground shadow-lg"
      role="status"
    >
      <span className="min-w-0 flex-1 truncate">
        {failed
          ? t(m.undoFailed)
          : t(routine.enabled ? m.enabledRoutine : m.pausedRoutine, {
              name: routine.name,
            })}
      </span>
      {failed ? null : (
        <>
          <span
            aria-hidden="true"
            className="relative grid size-5 shrink-0 place-items-center text-[10px] font-medium tabular-nums text-muted-foreground"
          >
            <svg className="absolute inset-0 -rotate-90" viewBox="0 0 20 20">
              <circle
                className="stroke-border"
                cx="10"
                cy="10"
                fill="none"
                r="8.5"
                strokeWidth="2"
              />
              <circle
                className="town-countdown-ring stroke-foreground"
                cx="10"
                cy="10"
                fill="none"
                key={`${routine.id}:${routine.revision}`}
                pathLength={100}
                r="8.5"
                strokeLinecap="round"
                strokeWidth="2"
              />
            </svg>
            {secondsLeft}
          </span>
          <button
            className="shrink-0 rounded-md px-1.5 py-0.5 font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            disabled={pending}
            onClick={onUndo}
            type="button"
          >
            {t(m.undo)}
          </button>
        </>
      )}
    </div>
  );
}
