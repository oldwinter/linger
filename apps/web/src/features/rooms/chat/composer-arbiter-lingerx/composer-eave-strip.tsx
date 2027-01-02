import { ArrowRight01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ComposerEaveWinner } from "./composer-eave-arbiter";
import { composerArbiterMessages as m } from "./composer-arbiter-lingerx.messages";

export interface ComposerEaveQueueControlsProps {
  readonly activeEave: ComposerEaveWinner;
  readonly canCycle?: boolean;
  readonly onCycleNext?: () => void;
  readonly onDeferCurrent?: (winner: ComposerEaveWinner) => void;
  readonly queuedCount: number;
}

export function ComposerEaveQueueControls({
  activeEave,
  canCycle: canCycleProp = true,
  onCycleNext,
  onDeferCurrent,
  queuedCount,
}: ComposerEaveQueueControlsProps) {
  const t = useT();
  if (queuedCount <= 0) return null;

  const canCycle =
    activeEave.deferrable && canCycleProp && Boolean(onCycleNext);
  const canDismiss = activeEave.deferrable && Boolean(onDeferCurrent);
  const queuedIndicator = (
    <span
      aria-label={t(m.eaveQueuedCount, { count: queuedCount })}
      className="inline-flex h-6 shrink-0 items-center rounded-md px-1.5 text-[11px] font-medium tabular-nums text-app-muted"
      data-testid="composer-eave-queued-indicator"
      title={t(m.eaveQueuedCount, { count: queuedCount })}
    >
      {t(m.eaveQueuedCount, { count: queuedCount })}
    </span>
  );

  if (!canCycle && !canDismiss) {
    return (
      <div
        className={
          activeEave.kind === "docked_approval"
            ? "flex shrink-0 items-center gap-1"
            : "flex shrink-0 items-center gap-1 self-start pt-0.5"
        }
      >
        {queuedIndicator}
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-1 self-start pt-0.5">
      {canCycle ? (
        <button
          aria-label={t(m.eaveShowNextNotice)}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium tabular-nums text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
          data-testid="composer-eave-next"
          onClick={onCycleNext}
          title={t(m.eaveShowNextNotice)}
          type="button"
        >
          <span>{t(m.eaveQueuedCount, { count: queuedCount })}</span>
          <Icon icon={ArrowRight01Icon} size={12} />
        </button>
      ) : (
        queuedIndicator
      )}
      {canDismiss ? (
        <button
          aria-label={t(m.eaveDismissNotice)}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
          data-testid="composer-eave-defer"
          data-voice-close=""
          onClick={() => onDeferCurrent?.(activeEave)}
          title={t(m.eaveDismissNotice)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      ) : null}
    </div>
  );
}

export interface ComposerEaveStripProps extends ComposerEaveQueueControlsProps {
  readonly children: ReactNode;
}

export function composerEaveRegionProps(
  activeEave: ComposerEaveWinner,
  queuedCount: number,
  regionLabel: string,
) {
  return {
    "aria-label": regionLabel,
    "data-composer-eave-kind": activeEave.kind,
    "data-composer-eave-queued-count": queuedCount,
    "data-composer-eave-tier": activeEave.tier,
    "data-testid": "composer-eave-strip",
  } as const;
}

/**
 * Indented single-slot eave docked along the top edge of the composer box.
 * Hosts strictly one prioritized notice at a time with a subtle warm-neutral
 * tint and separate cycle (`+N more`) vs dismiss (`×`) controls.
 */
export function ComposerEaveStrip({
  activeEave,
  canCycle,
  children,
  onCycleNext,
  onDeferCurrent,
  queuedCount,
}: ComposerEaveStripProps) {
  const t = useT();
  const isPrivacyTier = activeEave.tier === "privacy_airlock";

  return (
    <div
      {...composerEaveRegionProps(
        activeEave,
        queuedCount,
        t(m.eaveRegionLabel),
      )}
      className="room-readable relative mb-1.5 transition-opacity duration-150 motion-reduce:transition-none"
    >
      <div
        className={cn(
          "mx-2.5 flex flex-col gap-1 rounded-xl border px-2.5 py-1.5 text-xs transition-colors duration-150 motion-reduce:transition-none",
          isPrivacyTier
            ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
            : "border-border bg-app-surface-soft",
        )}
      >
        <div className="flex min-h-6 min-w-0 items-center justify-between gap-2">
          <div className="min-w-0 flex-1">{children}</div>
          <ComposerEaveQueueControls
            activeEave={activeEave}
            canCycle={canCycle}
            onCycleNext={onCycleNext}
            onDeferCurrent={onDeferCurrent}
            queuedCount={queuedCount}
          />
        </div>
      </div>
    </div>
  );
}
