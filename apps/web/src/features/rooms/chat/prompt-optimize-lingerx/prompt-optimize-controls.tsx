// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
import {
  ArrowTurnBackwardIcon,
  Loading03Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { promptOptimizeMessages as m } from "./prompt-optimize-lingerx.messages";

export interface PromptOptimizeControlsProps {
  readonly canUndo: boolean;
  readonly disabled?: boolean;
  readonly hasDraft: boolean;
  readonly liveAnnouncement?: string;
  readonly onOptimize: () => void;
  readonly onUndo: () => void;
  readonly optimizing: boolean;
  readonly testIdPrefix?: string;
}

/**
 * Restrained monochrome prompt-refinement controls for the inline composer
 * toolbar and Focus Writing Sheet footer. Shows an inline "Undo polish" action
 * immediately to the left after refinement, and converts into a click-to-cancel
 * spinner while in flight.
 */
export function PromptOptimizeControls({
  canUndo,
  disabled = false,
  hasDraft,
  liveAnnouncement = "",
  onOptimize,
  onUndo,
  optimizing,
  testIdPrefix = "composer-prompt-optimize",
}: PromptOptimizeControlsProps) {
  const t = useT();
  const buttonDisabled = !optimizing && (disabled || !hasDraft);

  return (
    <div
      className="inline-flex shrink-0 flex-nowrap items-center gap-1 whitespace-nowrap"
      data-testid={`${testIdPrefix}-group`}
    >
      {canUndo && !optimizing ? (
        <button
          aria-label={t(m.undoLabel)}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-app-border/80 bg-app-surface-soft/75 px-1.5 sm:px-2 text-[11px] font-medium leading-none whitespace-nowrap text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:border-app-border-strong hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          data-testid={`${testIdPrefix}-undo`}
          disabled={disabled}
          onClick={onUndo}
          onMouseDown={(event) => event.preventDefault()}
          title={t(m.undoTitle)}
          type="button"
        >
          <Icon className="shrink-0" icon={ArrowTurnBackwardIcon} size={13} />
          <span className="whitespace-nowrap">{t(m.undoLabel)}</span>
        </button>
      ) : null}

      <button
        aria-busy={optimizing || undefined}
        aria-label={
          optimizing ? t(m.optimizingCancelLabel) : t(m.optimizeLabel)
        }
        className={
          optimizing
            ? "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-app-border-strong bg-app-surface-soft px-2 text-[11px] font-medium leading-none whitespace-nowrap text-app-ink transition-colors duration-150 motion-reduce:transition-none hover:bg-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            : "inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
        }
        data-optimizing={optimizing ? "true" : "false"}
        data-testid={`${testIdPrefix}-button`}
        disabled={buttonDisabled}
        onClick={onOptimize}
        onMouseDown={(event) => event.preventDefault()}
        title={optimizing ? t(m.optimizingCancelTitle) : t(m.optimizeTitle)}
        type="button"
      >
        {optimizing ? (
          <>
            <span className="inline-flex size-3.5 shrink-0 animate-spin motion-reduce:animate-none">
              <Icon icon={Loading03Icon} size={14} />
            </span>
            <span className="hidden whitespace-nowrap sm:inline">
              {t(m.optimizingCancelShort)}
            </span>
          </>
        ) : (
          <Icon icon={SparklesIcon} size={15} />
        )}
      </button>

      <span
        aria-live="polite"
        className="sr-only"
        role={liveAnnouncement ? "status" : undefined}
      >
        {liveAnnouncement}
      </span>
    </div>
  );
}
