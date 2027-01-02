import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { runtimeSlashMessages as m } from "./runtime-slash.messages";
import {
  computeElapsedGoalSeconds,
  formatGoalElapsedDuration,
  type ActiveGoalRecord,
} from "./use-active-goal-state";

export interface ActiveGoalBarProps {
  readonly activeGoal: ActiveGoalRecord | null;
  readonly embedded?: boolean;
  readonly errorNotice: string | null;
  readonly forceStopEscalated?: boolean;
  readonly forceStopPending: boolean;
  readonly onDismissError: () => void;
  readonly onDismissTerminal: () => void;
  readonly onForceStop: () => void;
  readonly onSoftCancel: () => void;
  readonly showForceStop: boolean;
  readonly softCancelPending: boolean;
}

/**
 * Compact Raycast × Orca status strip mounted above the chat composer when an
 * Antigravity Goal Mode run is active (or just finished in this view).
 *
 * Visual & safety invariants:
 * - Zero gradients, shadows, glows, or pulsing rings/dots.
 * - `tabular-nums` monospace elapsed timer ticks at 1 Hz only while active and
 *   stays outside the `aria-live` region so screen readers are never spammed.
 * - Both mutating buttons ("Stop goal" and "Force stop") carry
 *   `data-voice-risk="never"`; read-only dismiss controls carry
 *   `data-voice-close=""` without `data-voice-risk`.
 */
export function ActiveGoalBar({
  activeGoal,
  embedded = false,
  errorNotice,
  forceStopEscalated = false,
  forceStopPending,
  onDismissError,
  onDismissTerminal,
  onForceStop,
  onSoftCancel,
  showForceStop,
  softCancelPending,
}: ActiveGoalBarProps) {
  const t = useT();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isActive = activeGoal?.status === "active";
  const activeRunId = activeGoal?.runId ?? null;
  const activeStartedAtMs = activeGoal?.startedAtMs ?? null;

  useEffect(() => {
    if (!isActive || !activeRunId) return;
    setNowMs(Date.now());
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => {
      clearInterval(interval);
    };
  }, [activeRunId, activeStartedAtMs, isActive]);

  if (!activeGoal && !errorNotice) {
    return null;
  }

  const displayState =
    activeGoal?.status === "active"
      ? softCancelPending
        ? "wrapping_up"
        : "active"
      : (activeGoal?.status ?? "idle");

  const statusLabel =
    displayState === "wrapping_up"
      ? t(m.goalStatusWrappingUp)
      : displayState === "active"
        ? t(m.goalStatusActive)
        : displayState === "completed"
          ? t(m.goalStatusCompleted)
          : t(m.goalStatusCancelled);

  const dotClass =
    displayState === "active" || displayState === "completed"
      ? "bg-app-success"
      : "bg-app-muted";

  const elapsedLabel =
    activeGoal && isActive
      ? formatGoalElapsedDuration(
          computeElapsedGoalSeconds(activeGoal.startedAtMs, nowMs),
        )
      : null;

  return (
    <div
      className={
        embedded ? "flex flex-col gap-1" : "mb-1.5 flex flex-col gap-1"
      }
      data-testid="active-goal-bar-container"
    >
      {activeGoal ? (
        <div
          className={
            embedded
              ? "flex min-h-6 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-xs"
              : "flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-xl border border-app-border/70 bg-app-surface-soft/80 px-3 py-1.5 text-xs"
          }
          data-goal-run-id={activeGoal.runId}
          data-goal-status={displayState}
          data-testid="active-goal-bar"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span
              aria-hidden="true"
              className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotClass)}
              data-testid="active-goal-dot"
            />
            <span
              aria-live="polite"
              className="shrink-0 font-medium text-app-ink"
              data-testid="active-goal-status"
              role="status"
            >
              {statusLabel}
            </span>
            {activeGoal.objective ? (
              <span
                aria-label={activeGoal.objective}
                className="min-w-0 flex-1 truncate text-app-muted"
                data-testid="active-goal-objective"
                title={activeGoal.objective}
              >
                {activeGoal.objective}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {elapsedLabel ? (
              <span
                aria-label={t(m.goalElapsedAriaLabel, {
                  duration: elapsedLabel,
                })}
                className="shrink-0 font-mono text-[11px] tabular-nums text-app-muted"
                data-testid="active-goal-elapsed"
              >
                {elapsedLabel}
              </span>
            ) : null}

            {isActive ? (
              <>
                <Button
                  aria-busy={softCancelPending || undefined}
                  aria-label={t(m.goalStopAriaLabel)}
                  className="h-6 px-2 text-xs font-medium text-app-muted hover:text-app-ink"
                  data-testid="active-goal-stop-button"
                  data-voice-risk="never"
                  disabled={softCancelPending || forceStopPending}
                  onClick={onSoftCancel}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(m.goalStopAction)}
                </Button>
                {showForceStop ? (
                  <Button
                    aria-busy={forceStopPending || undefined}
                    aria-label={t(m.goalForceStopAriaLabel)}
                    className={cn(
                      "h-6 px-2 text-xs font-medium",
                      forceStopEscalated
                        ? "bg-app-status-danger-surface"
                        : "border-transparent",
                    )}
                    data-escalated={forceStopEscalated ? "true" : "false"}
                    data-testid="active-goal-force-stop-button"
                    data-voice-risk="never"
                    disabled={forceStopPending}
                    onClick={onForceStop}
                    size="compact"
                    tone="danger"
                    type="button"
                  >
                    {t(m.goalForceStopAction)}
                  </Button>
                ) : null}
              </>
            ) : (
              <Button
                aria-label={t(m.goalDismissAriaLabel)}
                className="size-6 shrink-0 text-app-subtle hover:text-app-ink"
                data-testid="active-goal-dismiss-button"
                data-voice-close=""
                onClick={onDismissTerminal}
                size="compactIcon"
                title={t(m.goalDismissAriaLabel)}
                tone="ghost"
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </Button>
            )}
          </div>
        </div>
      ) : null}

      {errorNotice ? (
        <div
          className="flex min-h-7 items-center justify-between gap-2 rounded-xl border border-app-danger-border bg-app-status-danger-surface px-3 py-1 text-xs text-app-danger"
          data-testid="active-goal-error"
          role="alert"
        >
          <span className="min-w-0 flex-1">{errorNotice}</span>
          <Button
            aria-label={t(m.goalErrorDismissAriaLabel)}
            className="size-6 shrink-0 text-app-danger hover:bg-transparent"
            data-testid="active-goal-error-dismiss"
            data-voice-close=""
            onClick={onDismissError}
            size="compactIcon"
            title={t(m.goalErrorDismissAriaLabel)}
            tone="ghost"
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
