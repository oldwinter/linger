import "./desktop-update.css";

import {
  ArrowRight01Icon,
  Cancel01Icon,
  GiftIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { DesktopUpdateGuardReport } from "@/features/auth/desktop-update";
import { useT } from "@/i18n/use-translation";

import { desktopUpdateMessages as m } from "./desktop-update.messages";
import {
  type RankedReleaseHighlight,
  selectGuardReportSummary,
} from "./release-unbox-model";

const DESKTOP_BREAKPOINT_PX = 768;
const POPOVER_MAX_WIDTH_PX = 356;
const POPOVER_EDGE_MARGIN_PX = 16;
const POPOVER_ANCHOR_GAP_PX = 12;

export interface DesktopWhatsNewCardProps {
  readonly mode?: "popover" | "modal";
  readonly currentVersion: string;
  readonly upgradedFrom?: string;
  readonly topHighlight: RankedReleaseHighlight | null;
  readonly foldedHighlights: readonly RankedReleaseHighlight[];
  readonly hiddenCount: number;
  readonly guardReport: DesktopUpdateGuardReport | null | undefined;
  readonly loading?: boolean;
  readonly loadError?: boolean;
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly focusOnOpen?: boolean;
  readonly onCollapse: () => void;
  readonly onAcknowledge: () => void;
  readonly onTryHighlight: (targetPath: string) => void;
  readonly onOpenEvolutionAtlas?: () => void;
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

function resolveAnchorElement(
  anchorRef?: RefObject<HTMLElement | null>,
): HTMLElement | null {
  if (anchorRef?.current && anchorRef.current.isConnected) {
    return anchorRef.current;
  }
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(
    '[data-testid="desktop-whats-new-orb"]',
  );
}

function computePopoverPosition(
  anchorEl: HTMLElement | null,
): CSSProperties | undefined {
  if (typeof window === "undefined") return undefined;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw < DESKTOP_BREAKPOINT_PX) {
    // Narrow viewports use the CSS full-width bottom sheet rule.
    return undefined;
  }
  const cardWidth = Math.min(
    POPOVER_MAX_WIDTH_PX,
    Math.max(240, vw - POPOVER_EDGE_MARGIN_PX * 2),
  );
  const rect = anchorEl?.getBoundingClientRect();
  if (rect && rect.width > 0 && rect.height > 0) {
    const rawLeft = rect.right + POPOVER_ANCHOR_GAP_PX;
    const maxLeft = Math.max(
      POPOVER_EDGE_MARGIN_PX,
      vw - cardWidth - POPOVER_EDGE_MARGIN_PX,
    );
    const left = Math.round(
      Math.min(Math.max(rawLeft, POPOVER_EDGE_MARGIN_PX), maxLeft),
    );
    const rawBottom = vh - rect.bottom;
    const maxBottom = Math.max(POPOVER_EDGE_MARGIN_PX, vh - 120);
    const bottom = Math.round(
      Math.min(Math.max(rawBottom, POPOVER_EDGE_MARGIN_PX), maxBottom),
    );
    return { left: `${left}px`, bottom: `${bottom}px` };
  }
  return {
    left: `${POPOVER_EDGE_MARGIN_PX}px`,
    bottom: `${POPOVER_EDGE_MARGIN_PX}px`,
  };
}

/**
 * Single merged 5-second What's New Highlight card:
 *   - Expands ONLY the active highlight (defaulting to Top-1 ranked by local
 *     recent-activity signals, with a subtle "For you" micro-badge when
 *     personalized and a live working "Try it" action).
 *   - Renders folded highlights as compact clickable buttons that swap their
 *     summary and "Try it" action into the featured preview in-place.
 *   - Displays a calm 1-line real upgrade Guard Report at the bottom.
 *   - Portals popover mode to `document.body` so it remains visible on narrow
 *     viewports and anchors cleanly next to the sidebar on desktop.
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
  loading = false,
  loadError = false,
  anchorRef,
  focusOnOpen = false,
  onCollapse,
  onAcknowledge,
  onTryHighlight,
  onOpenEvolutionAtlas,
}: DesktopWhatsNewCardProps) {
  const t = useT();
  const titleId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const [selection, setSelection] = useState<{
    readonly scope: string;
    readonly id: string;
  } | null>(null);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(
    undefined,
  );

  const allHighlights = useMemo(() => {
    const safeFolded = Array.isArray(foldedHighlights) ? foldedHighlights : [];
    return topHighlight ? [topHighlight, ...safeFolded] : safeFolded;
  }, [foldedHighlights, topHighlight]);

  const selectionScope = useMemo(
    () => `${mode}:${allHighlights.map((item) => item.id).join("|")}`,
    [allHighlights, mode],
  );
  const activeId = selection?.scope === selectionScope ? selection.id : null;

  const activeHighlight = useMemo(() => {
    if (allHighlights.length === 0) return null;
    if (activeId) {
      const selected = allHighlights.find((item) => item.id === activeId);
      if (selected) return selected;
    }
    return allHighlights[0] ?? null;
  }, [activeId, allHighlights]);

  const remainingHighlights = useMemo(() => {
    if (!activeHighlight) return [];
    return allHighlights.filter((item) => item.id !== activeHighlight.id);
  }, [activeHighlight, allHighlights]);

  const restoreFocusToOrb = useCallback(() => {
    if (mode !== "popover") return;
    const orbEl = resolveAnchorElement(anchorRef);
    if (!orbEl) return;
    const focusOrb = () => {
      if (
        orbEl.isConnected &&
        (typeof document === "undefined" ||
          !document.querySelector("aside.linger-gift-popover"))
      ) {
        orbEl.focus({ preventScroll: true });
      }
    };
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      window.requestAnimationFrame(focusOrb);
    } else {
      focusOrb();
    }
  }, [anchorRef, mode]);

  const handleDismissControl = useCallback(() => {
    onCollapse();
    restoreFocusToOrb();
  }, [onCollapse, restoreFocusToOrb]);

  useLayoutEffect(() => {
    if (mode !== "popover" || typeof window === "undefined") return;
    const updatePosition = () => {
      setPopoverStyle(computePopoverPosition(resolveAnchorElement(anchorRef)));
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updatePosition);
      observer.observe(document.documentElement);
      const anchorEl = resolveAnchorElement(anchorRef);
      if (anchorEl) observer.observe(anchorEl);
    }
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      observer?.disconnect();
    };
  }, [anchorRef, mode]);

  useEffect(() => {
    if (mode !== "popover" || !focusOnOpen) return;
    cardRef.current?.focus({ preventScroll: true });
  }, [focusOnOpen, mode]);

  useEffect(() => {
    if (mode !== "popover") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleDismissControl();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (cardRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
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
  }, [anchorRef, handleDismissControl, mode, onCollapse]);

  const versionBadge =
    upgradedFrom && upgradedFrom !== currentVersion
      ? t(m.giftVersionRange, { from: upgradedFrom, to: currentVersion })
      : t(m.giftVersionSingle, { version: currentVersion });

  const guardLine = renderGuardReportText(guardReport, t);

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
          onClick={handleDismissControl}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      </div>

      {loading ? (
        <p
          className="linger-gift-fallback"
          data-testid="desktop-whats-new-loading"
          role="status"
        >
          {t(m.notesLoading)}
        </p>
      ) : loadError ? (
        <p
          className="linger-gift-fallback linger-gift-error"
          data-testid="desktop-whats-new-error"
          role="alert"
        >
          {t(m.giftLoadError)}
        </p>
      ) : activeHighlight ? (
        <div
          className="linger-gift-top-card"
          data-testid="desktop-whats-new-top-highlight"
        >
          {activeHighlight.score > 0 ? (
            <span
              className="linger-gift-for-you"
              data-testid="desktop-whats-new-for-you"
            >
              {t(m.giftForYou)}
            </span>
          ) : null}
          <p className="linger-gift-top-title">{activeHighlight.title}</p>
          {activeHighlight.summary ? (
            <p className="linger-gift-top-summary">{activeHighlight.summary}</p>
          ) : null}
          <div className="linger-gift-top-actions">
            <button
              className="linger-gift-try-btn"
              data-testid="desktop-whats-new-try-btn"
              onClick={() => onTryHighlight(activeHighlight.targetPath)}
              type="button"
            >
              <span>{t(m.giftTryIt)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </button>
          </div>
        </div>
      ) : (
        <p
          className="linger-gift-fallback"
          data-testid="desktop-whats-new-fallback"
        >
          {t(m.giftFallbackFixes)}
        </p>
      )}

      {!loading && !loadError && remainingHighlights.length > 0 ? (
        <ul
          className="linger-gift-folded-list"
          data-testid="desktop-whats-new-folded-list"
        >
          {remainingHighlights.map((item) => (
            <li className="linger-gift-folded-item" key={item.id}>
              <button
                className="linger-gift-folded-btn"
                data-testid="desktop-whats-new-folded-btn"
                onClick={() =>
                  setSelection({ scope: selectionScope, id: item.id })
                }
                type="button"
              >
                <span aria-hidden="true" className="linger-gift-folded-dot" />
                <span className="linger-gift-folded-title">{item.title}</span>
              </button>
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
        {onOpenEvolutionAtlas ? (
          <button
            className="linger-gift-gotit-btn"
            data-testid="desktop-whats-new-evolution-atlas"
            onClick={onOpenEvolutionAtlas}
            type="button"
          >
            {t(m.giftEvolutionAtlas)}
          </button>
        ) : null}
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

  const popoverNode = (
    <aside
      aria-labelledby={titleId}
      className="linger-gift-popover"
      ref={cardRef}
      role="dialog"
      style={popoverStyle}
      tabIndex={-1}
    >
      {body}
    </aside>
  );

  return typeof document !== "undefined"
    ? createPortal(popoverNode, document.body)
    : popoverNode;
}

export default DesktopWhatsNewCard;
