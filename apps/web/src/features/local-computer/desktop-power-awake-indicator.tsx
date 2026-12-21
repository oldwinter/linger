import BatteryLowIcon from "@hugeicons/core-free-icons/BatteryLowIcon";
import Moon02Icon from "@hugeicons/core-free-icons/Moon02Icon";
import Settings02Icon from "@hugeicons/core-free-icons/Settings02Icon";
import Sun02Icon from "@hugeicons/core-free-icons/Sun02Icon";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { powerAwakeMessages as m } from "./power-awake.messages";
import { useDesktopPowerAwake } from "./use-desktop-power-awake";

export type PowerAwakeIndicatorVariant = "capsule" | "statusbar";

/**
 * Quiet, zero-animation awake-guard indicator for the desktop shell header
 * and bottom status bar. Completely hidden when idle, off, or in pure Web
 * browsers. Clicking opens a restrained control popover to pause/resume for
 * the current run or jump directly to Settings › General.
 */
export function DesktopPowerAwakeIndicator({
  className,
  compact = false,
  tenantId,
  variant = "capsule",
}: {
  readonly className?: string;
  readonly compact?: boolean;
  readonly tenantId: string;
  readonly variant?: PowerAwakeIndicatorVariant;
}) {
  const t = useT();
  const { available, saving, setTemporaryPause, state } =
    useDesktopPowerAwake();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onOutsidePointer = (event: Event) => {
      if (
        event.target instanceof Node &&
        !rootRef.current?.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onOutsidePointer, true);
    document.addEventListener("mousedown", onOutsidePointer, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointer, true);
      document.removeEventListener("mousedown", onOutsidePointer, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (
    !available ||
    !state ||
    state.effectiveState === "idle" ||
    state.effectiveState === "off"
  ) {
    return null;
  }

  const isBlocking = state.effectiveState === "blocking";
  const isPausedManual = state.effectiveState === "paused_manual";
  const isLowBattery = state.effectiveState === "paused_low_battery";

  const label = isBlocking
    ? t(m.indicatorActive)
    : isPausedManual
      ? t(m.indicatorPaused)
      : t(m.indicatorLowBattery);
  const ariaLabel = isBlocking
    ? t(m.indicatorAriaActive)
    : isPausedManual
      ? t(m.indicatorAriaPaused)
      : t(m.indicatorAriaLowBattery);
  const icon = isBlocking
    ? Sun02Icon
    : isLowBattery
      ? BatteryLowIcon
      : Moon02Icon;

  const popoverTitle = isBlocking
    ? t(m.popoverTitleActive)
    : isPausedManual
      ? t(m.popoverTitlePaused)
      : t(m.popoverTitleLowBattery);
  const popoverBody = isBlocking
    ? state.blockingMode === "prevent-display-sleep"
      ? t(m.popoverBodyDisplay)
      : t(m.popoverBodySleep)
    : isPausedManual
      ? t(m.popoverBodyPaused)
      : state.battery.percent !== null
        ? t(m.popoverBodyLowBatteryKnown, {
            current: String(state.battery.percent),
            threshold: String(state.lowBatteryThresholdPercent),
          })
        : t(m.popoverBodyLowBattery, {
            percent: String(state.lowBatteryThresholdPercent),
          });

  const encodedTenant = encodeURIComponent(tenantId);
  const settingsPath = `/t/${encodedTenant}/settings#power-awake`;

  const triggerClassName =
    variant === "statusbar"
      ? cn(
          "inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] leading-none transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          isBlocking ? "font-medium text-app-ink" : "text-app-muted",
        )
      : cn(
          "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          isBlocking
            ? "border-border/85 bg-app-surface text-foreground hover:bg-app-hover"
            : "border-border/75 bg-app-surface text-muted-foreground hover:bg-app-hover hover:text-foreground",
        );

  const popoverPositionClass =
    variant === "statusbar"
      ? "bottom-full right-0 mb-1.5"
      : "top-full right-0 mt-1.5";

  return (
    <div
      className={cn("relative inline-flex shrink-0 items-center", className)}
      data-desktop-no-drag=""
      data-power-awake-state={state.effectiveState}
      data-testid={
        variant === "statusbar"
          ? "status-bar-power-awake"
          : "power-awake-capsule"
      }
      ref={rootRef}
    >
      <button
        aria-controls={popoverId}
        aria-expanded={open}
        aria-label={ariaLabel}
        className={triggerClassName}
        data-desktop-no-drag=""
        data-testid="power-awake-status-trigger"
        data-voice-risk="never"
        onClick={() => setOpen((prev) => !prev)}
        ref={triggerRef}
        title={label}
        type="button"
      >
        <Icon
          className={cn(
            "shrink-0",
            isBlocking
              ? "text-app-success"
              : isLowBattery
                ? "text-(--app-status-warning-text)"
                : "text-muted-foreground",
          )}
          icon={icon}
          size={variant === "statusbar" ? 11 : 13}
        />
        {compact ? null : <span className="truncate">{label}</span>}
      </button>

      {open ? (
        <div
          aria-label={popoverTitle}
          className={cn(
            "absolute z-50 w-68 rounded-xl border border-border bg-popover p-3 text-left text-xs text-foreground shadow-lg",
            popoverPositionClass,
          )}
          data-testid="power-awake-popover"
          id={popoverId}
          role="region"
        >
          <div className="flex items-center gap-2 font-medium text-foreground">
            <Icon
              className={cn(
                "shrink-0",
                isBlocking
                  ? "text-app-success"
                  : isLowBattery
                    ? "text-(--app-status-warning-text)"
                    : "text-muted-foreground",
              )}
              icon={icon}
              size={14}
            />
            <span>{popoverTitle}</span>
          </div>
          <p className="mt-1.5 leading-relaxed text-muted-foreground">
            {popoverBody}
          </p>
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
            {isBlocking || isPausedManual ? (
              <button
                className="inline-flex h-7 cursor-pointer items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="power-awake-popover-toggle-pause"
                data-voice-risk="never"
                disabled={saving}
                onClick={() => {
                  setTemporaryPause(isBlocking);
                }}
                type="button"
              >
                {isBlocking ? t(m.actionPauseForRun) : t(m.actionResumeForRun)}
              </button>
            ) : (
              <span />
            )}
            <Link
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="power-awake-popover-settings-link"
              onClick={close}
              to={settingsPath}
            >
              <Icon icon={Settings02Icon} size={13} />
              <span>{t(m.actionOpenSettings)}</span>
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default DesktopPowerAwakeIndicator;
