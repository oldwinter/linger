import { useTranslation } from "@/i18n/use-translation";

import { personalPulseMessages as m } from "./personal-pulse.messages";

export function clampGoalProgressPercent(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  return Math.min(100, Math.max(0, numeric));
}

export function GoalProgressBar({
  progressPercent,
  totalCheckpoints,
  verifiedCount,
}: {
  progressPercent: unknown;
  totalCheckpoints: number;
  verifiedCount: number;
}) {
  const { t } = useTranslation();
  const progress = clampGoalProgressPercent(progressPercent);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-[11px] tabular-nums text-muted-foreground">
        <span>
          {t(m.goalCheckpointCount, {
            total: totalCheckpoints,
            verified: verifiedCount,
          })}
        </span>
        <span className="font-medium text-foreground">{progress}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-foreground transition-[width] duration-(--app-emphasized-duration) ease-(--app-out-quint) motion-reduce:transition-none"
          style={{ width: `${progress}%` }}
        />
      </div>
    </div>
  );
}
