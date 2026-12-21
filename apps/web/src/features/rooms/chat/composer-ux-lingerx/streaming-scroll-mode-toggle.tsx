import { AlignBottomIcon, AlignTopIcon } from "@hugeicons/core-free-icons";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { useT } from "@/i18n/use-translation";

import { composerUxMessages } from "./composer-ux.messages";
import {
  type StreamingScrollMode,
  useStreamingScrollMode,
} from "./composer-ux-preferences";
import "@/app/room-chat-surface.css";

const TOOLTIP_WIDTH_PX = 260;
const VIEWPORT_MARGIN_PX = 12;

interface TooltipCoords {
  readonly bottom: number;
  readonly left: number;
}

function computeTooltipCoords(triggerRect: DOMRect): TooltipCoords {
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const width = Math.min(
    TOOLTIP_WIDTH_PX,
    Math.max(200, vw - VIEWPORT_MARGIN_PX * 2),
  );
  const centeredLeft = triggerRect.left + triggerRect.width / 2 - width / 2;
  const left = Math.max(
    VIEWPORT_MARGIN_PX,
    Math.min(centeredLeft, vw - width - VIEWPORT_MARGIN_PX),
  );
  return {
    bottom: Math.max(VIEWPORT_MARGIN_PX, vh - triggerRect.top + 8),
    left,
  };
}

function isCoarsePointerDevice(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * Restrained in-composer toggle between "Follow bottom" and "Stay at prompt"
 * streaming scroll behavior, with a plain-language dual-mode hover tooltip.
 */
export function StreamingScrollModeToggle() {
  const t = useT();
  const [mode, setMode] = useStreamingScrollMode();
  const tooltipId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [coords, setCoords] = useState<TooltipCoords | null>(null);

  const isStayAtPrompt = mode === "stay_at_prompt";
  const nextMode: StreamingScrollMode = isStayAtPrompt
    ? "follow_bottom"
    : "stay_at_prompt";

  const currentFullLabel = t(
    isStayAtPrompt
      ? composerUxMessages.scrollModeStayAtPrompt
      : composerUxMessages.scrollModeFollowBottom,
  );
  const nextFullLabel = t(
    isStayAtPrompt
      ? composerUxMessages.scrollModeFollowBottom
      : composerUxMessages.scrollModeStayAtPrompt,
  );
  const shortLabel = t(
    isStayAtPrompt
      ? composerUxMessages.scrollModeStayAtPromptShort
      : composerUxMessages.scrollModeFollowBottomShort,
  );

  useLayoutEffect(() => {
    if (!tooltipOpen || !triggerRef.current) return;
    const sync = () => {
      if (!triggerRef.current) return;
      setCoords(
        computeTooltipCoords(triggerRef.current.getBoundingClientRect()),
      );
    };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [tooltipOpen]);

  function handleToggle() {
    setMode(nextMode);
    if (isCoarsePointerDevice()) {
      showToast({
        durationMs: 2_400,
        message: t(composerUxMessages.scrollModeSwitchedToast, {
          mode: nextFullLabel,
        }),
        tone: "neutral",
      });
    }
  }

  return (
    <div className="composer-ux-scroll-wrap">
      <button
        aria-describedby={tooltipOpen ? tooltipId : undefined}
        aria-label={t(composerUxMessages.scrollModeToggleAria, {
          current: currentFullLabel,
          next: nextFullLabel,
        })}
        aria-pressed={isStayAtPrompt}
        className="composer-ux-scroll-toggle"
        data-scroll-mode={mode}
        data-testid="streaming-scroll-mode-toggle"
        data-voice-risk="never"
        onBlur={() => setTooltipOpen(false)}
        onClick={handleToggle}
        onFocus={() => setTooltipOpen(true)}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => setTooltipOpen(true)}
        onMouseLeave={() => setTooltipOpen(false)}
        ref={triggerRef}
        type="button"
      >
        <Icon
          aria-hidden="true"
          icon={isStayAtPrompt ? AlignTopIcon : AlignBottomIcon}
          size={13}
        />
        <span className="composer-ux-scroll-toggle-label">{shortLabel}</span>
      </button>

      {tooltipOpen && coords
        ? createPortal(
            <div
              className="composer-ux-scroll-tooltip"
              data-testid="streaming-scroll-mode-tooltip"
              id={tooltipId}
              role="tooltip"
              style={{
                bottom: coords.bottom,
                left: coords.left,
              }}
            >
              <div className="composer-ux-scroll-tooltip-heading">
                {t(composerUxMessages.scrollModeGroupLabel)}
              </div>
              <div
                className="composer-ux-scroll-tooltip-row"
                data-active={!isStayAtPrompt ? "true" : undefined}
              >
                <div className="composer-ux-scroll-tooltip-title">
                  <span>{t(composerUxMessages.scrollModeFollowBottom)}</span>
                  {!isStayAtPrompt ? (
                    <span className="composer-ux-popover-badge">
                      {t(composerUxMessages.scrollModeCurrentBadge)}
                    </span>
                  ) : null}
                </div>
                <span className="composer-ux-scroll-tooltip-desc">
                  {t(composerUxMessages.scrollModeFollowBottomDesc)}
                </span>
              </div>
              <div
                className="composer-ux-scroll-tooltip-row"
                data-active={isStayAtPrompt ? "true" : undefined}
              >
                <div className="composer-ux-scroll-tooltip-title">
                  <span>{t(composerUxMessages.scrollModeStayAtPrompt)}</span>
                  {isStayAtPrompt ? (
                    <span className="composer-ux-popover-badge">
                      {t(composerUxMessages.scrollModeCurrentBadge)}
                    </span>
                  ) : null}
                </div>
                <span className="composer-ux-scroll-tooltip-desc">
                  {t(composerUxMessages.scrollModeStayAtPromptDesc)}
                </span>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
