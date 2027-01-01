import { ArrowRight01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ComposerEaveWinner } from "./composer-eave-arbiter";
import { composerArbiterMessages as m } from "./composer-arbiter-lingerx.messages";

export interface ComposerEaveStripProps {
  readonly activeEave: ComposerEaveWinner;
  readonly children: ReactNode;
  readonly onDeferCurrent?: (winner: ComposerEaveWinner) => void;
  readonly queuedCount: number;
}

/**
 * Indented single-slot eave docked along the top edge of the composer box.
 * Hosts strictly one prioritized notice at a time with a subtle warm-neutral
 * tint and smooth queue progression when additional notices wait behind it.
 */
export function ComposerEaveStrip({
  activeEave,
  children,
  onDeferCurrent,
  queuedCount,
}: ComposerEaveStripProps) {
  const t = useT();
  const showQueueControl =
    queuedCount > 0 && activeEave.deferrable && Boolean(onDeferCurrent);
  const isPrivacyTier = activeEave.tier === "privacy_airlock";

  return (
    <div
      aria-label={t(m.eaveRegionLabel)}
      className={cn(
        "room-readable relative z-[1] mb-1.5 transition-opacity duration-150 motion-reduce:transition-none",
      )}
      data-composer-eave-kind={activeEave.kind}
      data-composer-eave-tier={activeEave.tier}
      data-composer-eave-queued-count={queuedCount}
      data-testid="composer-eave-strip"
    >
      <div
        className={cn(
          "mx-2.5 flex flex-col gap-1 rounded-t-[14px] rounded-b-[10px] border px-2.5 py-1.5 text-xs transition-colors duration-150 motion-reduce:transition-none",
          isPrivacyTier
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]"
            : "border-app-border/75 bg-app-surface-soft/90",
        )}
      >
        <div className="flex min-h-6 min-w-0 items-center justify-between gap-2">
          <div className="min-w-0 flex-1 [&>*]:mb-0">{children}</div>
          {showQueueControl ? (
            <div className="flex shrink-0 items-center gap-1 self-start pt-0.5">
              <button
                aria-label={t(m.eaveShowNextNotice)}
                className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium tabular-nums text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
                data-testid="composer-eave-next"
                onClick={() => onDeferCurrent?.(activeEave)}
                title={t(m.eaveShowNextNotice)}
                type="button"
              >
                <span>{t(m.eaveQueuedCount, { count: queuedCount })}</span>
                <Icon icon={ArrowRight01Icon} size={12} />
              </button>
              <button
                aria-label={t(m.eaveDismissNotice)}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
                data-testid="composer-eave-defer"
                onClick={() => onDeferCurrent?.(activeEave)}
                title={t(m.eaveDismissNotice)}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={12} />
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
