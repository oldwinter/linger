import { Settings02Icon, Sun01Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { powerAwakeMessages as m } from "./power-awake.messages";
import { useDesktopPowerAwake } from "./use-desktop-power-awake";

/**
 * Quiet, zero-pulse topbar capsule for the Smart Power Awake Guard.
 *
 * Strictly visible ONLY while sleep prevention is actively blocking
 * (`effectiveState === "blocking"`). Completely hidden when idle, off,
 * manually paused, paused on low battery, or running in a pure Web browser.
 * Clicking opens a compact popover to pause stay-awake for the current run
 * (which hides the capsule immediately; resume remains available in Settings ›
 * General and the native system tray) or jump directly to sleep settings.
 */
export function DesktopPowerAwakeIndicator({
  className,
  compact = false,
  tenantId,
}: {
  readonly className?: string;
  readonly compact?: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const { available, blockingSessionSeq, saving, setTemporaryPause, state } =
    useDesktopPowerAwake();
  const [openedSessionSeq, setOpenedSessionSeq] = useState<number | null>(null);
  const popoverId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const visible = Boolean(
    available && state && state.effectiveState === "blocking",
  );
  // Pure derived open state: hides immediately when leaving "blocking" (unmounting
  // global Escape/pointer listeners) and never auto-reopens on a later run.
  const open = visible && openedSessionSeq === blockingSessionSeq;

  const close = useCallback(() => setOpenedSessionSeq(null), []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || !rootRef.current?.contains(target)) {
        setOpenedSessionSeq(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpenedSessionSeq(null);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (!visible || !state) return null;

  const label = t(m.indicatorActive);
  const ariaLabel = t(m.indicatorAriaActive);
  const popoverTitle = t(m.popoverTitleActive);
  const popoverBody =
    state.blockingMode === "prevent-display-sleep"
      ? t(m.popoverBodyDisplay)
      : t(m.popoverBodySleep);

  const settingsPath = `/t/${encodeURIComponent(tenantId)}/settings/general#power-awake`;

  const triggerClassName = cn(
    "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-card/85 px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
    compact && "px-2",
  );

  return (
    <div
      className={cn("relative inline-flex shrink-0 items-center", className)}
      data-desktop-no-drag=""
      data-power-awake-state={state.effectiveState}
      data-testid="power-awake-capsule"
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
        onClick={() =>
          setOpenedSessionSeq((prev) =>
            prev === blockingSessionSeq ? null : blockingSessionSeq,
          )
        }
        ref={triggerRef}
        title={label}
        type="button"
      >
        <Icon
          className="shrink-0 text-app-success"
          icon={Sun01Icon}
          size={13}
        />
        {compact ? null : <span className="truncate">{label}</span>}
      </button>

      {open ? (
        <div
          aria-label={popoverTitle}
          className="absolute right-0 top-full z-50 mt-1.5 w-68 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-3 text-left text-xs text-foreground shadow-lg"
          data-testid="power-awake-popover"
          id={popoverId}
          role="region"
        >
          <div className="flex items-center gap-2 font-medium text-foreground">
            <Icon
              className="shrink-0 text-app-success"
              icon={Sun01Icon}
              size={14}
            />
            <span>{popoverTitle}</span>
          </div>
          <p className="mt-1.5 leading-relaxed text-muted-foreground">
            {popoverBody}
          </p>
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
            <button
              className="inline-flex h-7 cursor-pointer items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="power-awake-popover-toggle-pause"
              data-voice-risk="never"
              disabled={saving}
              onClick={() => {
                setOpenedSessionSeq(null);
                setTemporaryPause(true);
              }}
              type="button"
            >
              {t(m.actionPauseForRun)}
            </button>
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
