import "./desktop-update.css";

import {
  ArrowRight01Icon,
  Cancel01Icon,
  GiftIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { DesktopUpdateGuardReport } from "@/features/auth/desktop-update";
import { useT } from "@/i18n/use-translation";

import { desktopUpdateMessages as m } from "./desktop-update.messages";
import {
  type RankedReleaseHighlight,
  selectGuardReportSummary,
} from "./release-unbox-model";

export interface DesktopWhatsNewCardProps {
  readonly mode?: "popover" | "modal";
  readonly currentVersion: string;
  readonly upgradedFrom?: string;
  readonly topHighlight: RankedReleaseHighlight | null;
  readonly foldedHighlights: readonly RankedReleaseHighlight[];
  readonly hiddenCount: number;
  readonly guardReport: DesktopUpdateGuardReport | null | undefined;
  readonly onCollapse: () => void;
  readonly onAcknowledge: () => void;
  readonly onTryHighlight: (targetPath: string) => void;
}

function renderGuardReportText(
  report: DesktopUpdateGuardReport | null | undefined,
  t: ReturnType<typeof useT>,
): string | null {
  const summary = selectGuardReportSummary(report);
  switch (summary.kind) {
    case "kept_operations":
      return t(m.giftGuardKeptOps, { count: summary.count });
    case "auto_resumed":
      return t(m.giftGuardAutoResumed, { count: summary.count });
    case "daemon_kept":
      return t(m.giftGuardDaemonKept);
    case "clean_upgrade":
      return t(m.giftGuardCleanUpgrade);
    case "none":
      return null;
  }
}

/**
 * Single merged 5-second What's New Highlight card:
 *   - Expands ONLY the Top-1 highlight ranked by local recent-activity signals,
 *     with a live working "Try it" action.
 *   - Folds remaining highlights into compact single-line titles.
 *   - Displays a calm 1-line real upgrade Guard Report at the bottom.
 *   - Closing/outside-click collapses without writing the seen watermark;
 *     "Got it" / "Try it" acknowledges the version cleanly.
 */
export function DesktopWhatsNewCard({
  mode = "popover",
  currentVersion,
  upgradedFrom,
  topHighlight,
  foldedHighlights,
  hiddenCount,
  guardReport,
  onCollapse,
  onAcknowledge,
  onTryHighlight,
}: DesktopWhatsNewCardProps) {
  const t = useT();
  const titleId = useId();
  const cardRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (mode !== "popover") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCollapse();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (cardRef.current?.contains(target)) return;
      const orbEl = (target as Element | null)?.closest?.(
        '[data-testid="desktop-whats-new-orb"]',
      );
      if (orbEl) return;
      onCollapse();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [mode, onCollapse]);

  const versionBadge =
    upgradedFrom && upgradedFrom !== currentVersion
      ? t(m.giftVersionRange, { from: upgradedFrom, to: currentVersion })
      : t(m.giftVersionSingle, { version: currentVersion });

  const guardLine = renderGuardReportText(guardReport, t);
  const safeFolded = Array.isArray(foldedHighlights) ? foldedHighlights : [];

  const body = (
    <div
      className="linger-gift-card-inner"
      data-testid="desktop-whats-new-card"
    >
      <div className="linger-gift-header">
        <div className="linger-gift-title-row">
          <span aria-hidden="true" className="linger-gift-badge-icon">
            <Icon icon={GiftIcon} size={14} />
          </span>
          <h2 className="linger-gift-title" id={titleId}>
            {t(m.giftTitle)}
          </h2>
          {currentVersion ? (
            <span className="linger-gift-version">{versionBadge}</span>
          ) : null}
        </div>
        <button
          aria-label={t(m.close)}
          className="linger-gift-close"
          data-voice-close
          onClick={onCollapse}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      </div>

      {topHighlight ? (
        <div
          className="linger-gift-top-card"
          data-testid="desktop-whats-new-top-highlight"
        >
          <p className="linger-gift-top-title">{topHighlight.title}</p>
          {topHighlight.summary ? (
            <p className="linger-gift-top-summary">{topHighlight.summary}</p>
          ) : null}
          <div className="linger-gift-top-actions">
            <button
              className="linger-gift-try-btn"
              data-testid="desktop-whats-new-try-btn"
              onClick={() => onTryHighlight(topHighlight.targetPath)}
              type="button"
            >
              <span>{t(m.giftTryIt)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </button>
          </div>
        </div>
      ) : (
        <p className="linger-gift-fallback">{t(m.giftFallbackFixes)}</p>
      )}

      {safeFolded.length > 0 ? (
        <ul
          className="linger-gift-folded-list"
          data-testid="desktop-whats-new-folded-list"
        >
          {safeFolded.map((item) => (
            <li className="linger-gift-folded-item" key={item.id}>
              <span className="linger-gift-folded-title">{item.title}</span>
            </li>
          ))}
          {hiddenCount > 0 ? (
            <li className="linger-gift-folded-more">
              {t(m.giftMoreCount, { count: hiddenCount })}
            </li>
          ) : null}
        </ul>
      ) : null}

      {guardLine ? (
        <div
          className="linger-gift-guard-strip"
          data-testid="desktop-whats-new-guard-report"
          role="status"
        >
          <span aria-hidden="true" className="linger-gift-guard-icon">
            <Icon icon={Shield01Icon} size={13} />
          </span>
          <span className="linger-gift-guard-text">{guardLine}</span>
        </div>
      ) : null}

      <div className="linger-gift-footer">
        <button
          className="linger-gift-gotit-btn"
          data-testid="desktop-whats-new-got-it"
          onClick={onAcknowledge}
          type="button"
        >
          {t(m.giftGotIt)}
        </button>
      </div>
    </div>
  );

  if (mode === "modal") {
    return (
      <ModalDialog
        ariaLabel={t(m.giftTitle)}
        className="linger-gift-modal"
        closeOnBackdrop
        onClose={onCollapse}
      >
        {body}
      </ModalDialog>
    );
  }

  return (
    <aside
      aria-labelledby={titleId}
      className="linger-gift-popover"
      ref={cardRef}
      role="dialog"
    >
      {body}
    </aside>
  );
}

export default DesktopWhatsNewCard;
