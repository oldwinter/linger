import "@/app/library-surface.css";
import { type KeyboardEvent, useEffect, useId, useRef } from "react";
import { useLocation } from "react-router";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import type { DesktopPowerAwakeMode } from "@/app/desktop-shell";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { powerAwakeMessages as m } from "./power-awake.messages";
import { useDesktopPowerAwake } from "./use-desktop-power-awake";

const MODE_OPTIONS = [
  {
    value: "prevent-app-suspension",
    label: m.modeSleep,
    hint: m.modeSleepHint,
  },
  {
    value: "prevent-display-sleep",
    label: m.modeDisplay,
    hint: m.modeDisplayHint,
  },
  {
    value: "off",
    label: m.modeOff,
    hint: m.modeOffHint,
  },
] as const satisfies ReadonlyArray<{
  readonly value: DesktopPowerAwakeMode;
  readonly label: (typeof m)[keyof typeof m];
  readonly hint: (typeof m)[keyof typeof m];
}>;

/**
 * Desktop-only Smart Power Awake Guard settings inside Settings › General.
 * Smoothly hides in pure Web browsers with zero console errors.
 */
export function DesktopPowerAwakeSettings({
  className,
}: {
  readonly className?: string;
}) {
  const t = useT();
  const location = useLocation();
  const labelId = useId();
  const sectionRef = useRef<HTMLDivElement>(null);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const {
    available,
    failed,
    saving,
    setMode,
    setPauseOnLowBattery,
    setTemporaryPause,
    state,
  } = useDesktopPowerAwake();

  useEffect(() => {
    if (!available) return;
    if (location.hash === "#power-awake") {
      sectionRef.current?.scrollIntoView?.({
        behavior: navigationScrollBehavior(),
        block: "center",
      });
      sectionRef.current?.focus?.({ preventScroll: true });
    }
  }, [available, location.hash]);

  if (!available || !state) return null;

  const selectedOption =
    MODE_OPTIONS.find((option) => option.value === state.mode) ??
    MODE_OPTIONS[0];
  const modeHint =
    state.mode === "off" && state.keepOnlineActive
      ? t(m.modeOffKeepOnlineHint)
      : t(selectedOption.hint);
  const lowBatteryDisabled = saving || state.mode === "off";

  function handleRadioKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (saving) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % MODE_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + MODE_OPTIONS.length) % MODE_OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = MODE_OPTIONS.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = MODE_OPTIONS[nextIndex];
    if (!next) return;
    setMode(next.value);
    radioRefs.current[nextIndex]?.focus();
  }

  const liveStatusText =
    state.effectiveState === "blocking"
      ? state.blockingMode === "prevent-display-sleep"
        ? t(m.statusLiveBlockingDisplay)
        : t(m.statusLiveBlockingSleep)
      : state.effectiveState === "paused_manual"
        ? state.keepOnlineActive
          ? t(m.statusLivePausedKeepOnline)
          : t(m.statusLivePausedManual)
        : state.effectiveState === "paused_low_battery"
          ? state.keepOnlineActive
            ? t(m.statusLivePausedKeepOnline)
            : typeof state.battery?.percent === "number" &&
                Number.isFinite(state.battery.percent)
              ? t(m.statusLivePausedLowBatteryPercent, {
                  percent: String(state.battery.percent),
                })
              : t(m.statusLivePausedLowBattery)
          : null;

  return (
    <div
      className={cn("px-4 py-3.5 focus:outline-none", className)}
      data-testid="power-awake-settings"
      id="power-awake"
      ref={sectionRef}
      tabIndex={-1}
    >
      <div className="space-y-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground" id={labelId}>
            {t(m.title)}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {t(m.description)}
          </p>
        </div>

        <div
          aria-labelledby={labelId}
          className="inline-flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-lg bg-muted p-[3px]"
          data-testid="power-awake-mode-group"
          role="radiogroup"
        >
          {MODE_OPTIONS.map((option, index) => {
            const active = state.mode === option.value;
            return (
              <button
                aria-checked={active}
                className={cn(
                  "inline-flex min-h-7 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                  active
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-power-awake-mode={option.value}
                data-testid={`power-awake-mode-${option.value}`}
                data-voice-risk="never"
                disabled={saving}
                key={option.value}
                onClick={() => setMode(option.value)}
                onKeyDown={(event) => handleRadioKeyDown(event, index)}
                ref={(node) => {
                  radioRefs.current[index] = node;
                }}
                role="radio"
                tabIndex={active ? 0 : -1}
                type="button"
              >
                {t(option.label)}
              </button>
            );
          })}
        </div>

        <p
          className="text-xs leading-relaxed text-muted-foreground"
          data-testid="power-awake-mode-hint"
        >
          {modeHint}
        </p>

        <label
          className={cn(
            "flex items-center justify-between gap-4 rounded-lg border border-border/70 bg-muted/35 px-3 py-2.5 transition-colors duration-150 motion-reduce:transition-none",
            lowBatteryDisabled
              ? "cursor-not-allowed opacity-60"
              : "cursor-pointer",
          )}
        >
          <span className="min-w-0 flex-1 text-left">
            <span className="block text-xs font-medium text-foreground">
              {t(m.lowBatteryTitle)}
            </span>
            <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">
              {t(m.lowBatteryHint, {
                percent: String(state.lowBatteryThresholdPercent),
              })}
            </span>
          </span>
          <input
            aria-label={t(m.lowBatteryTitle)}
            checked={state.pauseOnLowBattery}
            className="agent-connector-switch"
            data-testid="power-awake-low-battery-switch"
            data-voice-risk="never"
            disabled={lowBatteryDisabled}
            onChange={(event) => setPauseOnLowBattery(event.target.checked)}
            role="switch"
            type="checkbox"
          />
        </label>

        {liveStatusText ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs"
            data-effective-state={state.effectiveState}
            data-testid="power-awake-live-status"
          >
            <span className="inline-flex min-w-0 items-center gap-2 text-foreground">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  state.effectiveState === "blocking"
                    ? "bg-app-success"
                    : state.effectiveState === "paused_low_battery"
                      ? "bg-(--app-status-warning-text)"
                      : "bg-muted-foreground/60",
                )}
              />
              <span className="truncate">{liveStatusText}</span>
            </span>
            {state.effectiveState === "blocking" ||
            state.effectiveState === "paused_manual" ? (
              <button
                className="inline-flex h-6 shrink-0 cursor-pointer items-center rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="power-awake-settings-toggle-pause"
                data-voice-risk="never"
                disabled={saving}
                onClick={() => setTemporaryPause(!state.temporarilyPaused)}
                type="button"
              >
                {state.effectiveState === "blocking"
                  ? t(m.actionPauseForRun)
                  : t(m.actionResumeForRun)}
              </button>
            ) : null}
          </div>
        ) : null}

        {failed ? (
          <p className="text-xs text-app-danger" role="alert">
            {t(m.saveFailed)}
          </p>
        ) : null}
      </div>
    </div>
  );
}
