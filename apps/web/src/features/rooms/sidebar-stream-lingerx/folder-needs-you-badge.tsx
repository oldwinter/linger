import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { questionFolderUxLingerxMessages as qm } from "@/i18n/question-folder-ux-lingerx.messages";
import { useT } from "@/i18n/use-translation";

import type { CustomFolderNeedsYouSummary } from "./folder-needs-you";

const MAX_TOOLTIP_HELPERS = 4;

interface TooltipPosition {
  readonly left: number;
  readonly top: number;
}

/**
 * Restrained warning/amber numeric pill shown at the trailing edge of a custom
 * sidebar folder whenever one or more items inside need the user's decision.
 * Clicking jumps directly to the next pending item without expanding or
 * mutating the folder's collapsed state.
 */
export function FolderNeedsYouBadge({
  onJumpToNext,
  summary,
}: {
  readonly onJumpToNext: () => void;
  readonly summary: CustomFolderNeedsYouSummary;
}) {
  const t = useT();
  const tooltipId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [tooltipPos, setTooltipPos] = useState<TooltipPosition | null>(null);

  const openTooltip = useCallback(() => {
    const button = buttonRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    const viewportWidth =
      typeof window !== "undefined" ? window.innerWidth : 1280;
    const viewportHeight =
      typeof window !== "undefined" ? window.innerHeight : 800;
    const estimatedWidth = 248;
    const estimatedHeight = 124;
    const preferredLeft = rect.right + 8;
    const left =
      preferredLeft + estimatedWidth > viewportWidth - 8
        ? Math.max(8, rect.left - estimatedWidth - 8)
        : preferredLeft;
    const top = Math.max(
      8,
      Math.min(rect.top - 4, viewportHeight - estimatedHeight - 8),
    );
    setTooltipPos({ left, top });
  }, []);

  const closeTooltip = useCallback(() => {
    setTooltipPos(null);
  }, []);

  useEffect(() => {
    if (!tooltipPos) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setTooltipPos(null);
      }
    };
    const handleViewportChange = () => {
      setTooltipPos(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("resize", handleViewportChange, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("resize", handleViewportChange, true);
    };
  }, [tooltipPos]);

  if (summary.pendingCount <= 0) return null;

  const badgeLabel =
    summary.pendingCount > 99 ? "99+" : String(summary.pendingCount);
  const visibleHelpers = summary.helperNames.slice(0, MAX_TOOLTIP_HELPERS);
  const hiddenHelperCount = Math.max(
    0,
    summary.helperNames.length - visibleHelpers.length,
  );
  const ariaLabel = t(qm.folderNeedsYouAria, {
    count: summary.pendingCount,
    folder: summary.folderName,
  });

  return (
    <>
      <button
        aria-describedby={tooltipPos ? tooltipId : undefined}
        aria-label={ariaLabel}
        className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-1.5 text-2xs leading-none font-medium text-(--app-status-warning-text) tabular-nums transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-folder-needs-you-badge={summary.folderId}
        data-testid={`custom-folder-needs-you-badge-${summary.folderId}`}
        onBlur={closeTooltip}
        onClick={(event) => {
          event.stopPropagation();
          closeTooltip();
          onJumpToNext();
        }}
        onFocus={openTooltip}
        onMouseEnter={openTooltip}
        onMouseLeave={closeTooltip}
        ref={buttonRef}
        type="button"
      >
        <span>{badgeLabel}</span>
      </button>
      {tooltipPos && typeof document !== "undefined"
        ? createPortal(
            <div
              className="pointer-events-none fixed z-50 w-60 rounded-lg border border-border bg-popover px-2.5 py-2 text-xs text-foreground shadow-md"
              data-testid={`custom-folder-needs-you-tooltip-${summary.folderId}`}
              id={tooltipId}
              role="tooltip"
              style={{
                left: `${tooltipPos.left}px`,
                top: `${tooltipPos.top}px`,
              }}
            >
              <p className="font-medium text-foreground">
                {t(qm.folderNeedsYouTooltipHeader, {
                  count: summary.pendingCount,
                })}
              </p>
              <ul className="mt-1 space-y-0.5 text-[11px] leading-4 text-app-muted">
                {visibleHelpers.map((helperName) => (
                  <li className="truncate" key={helperName}>
                    {t(qm.folderNeedsYouTooltipHelperWaiting, {
                      name: helperName,
                    })}
                  </li>
                ))}
                {hiddenHelperCount > 0 ? (
                  <li className="text-app-muted">
                    {t(qm.folderNeedsYouTooltipMoreHelpers, {
                      count: hiddenHelperCount,
                    })}
                  </li>
                ) : null}
              </ul>
              <p className="mt-1.5 text-2xs leading-4 text-app-muted">
                {t(qm.folderNeedsYouTooltipJumpHint)}
              </p>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
