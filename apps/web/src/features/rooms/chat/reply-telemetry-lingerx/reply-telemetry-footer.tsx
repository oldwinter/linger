import {
  Activity01Icon,
  Bug01Icon,
  ComputerIcon,
  Globe02Icon,
} from "@hugeicons/core-free-icons";
import {
  Fragment,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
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
import { useOptionalDeveloperMode } from "@/features/developer-mode/developer-mode-context";
import type {
  TeamHubMessage,
  TeamHubMessageReplyTelemetry,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import {
  buildReplyTelemetrySegments,
  formatReplyTelemetryDuration,
  formatReplyTelemetryEngineName,
  formatReplyTelemetryInteger,
  formatReplyTelemetrySpeed,
  resolveDisplayCacheHitPercent,
  resolveHonestTokensPerSecond,
} from "./reply-telemetry-format";
import { replyTelemetryMessages as m } from "./reply-telemetry.messages";
import type { ReplyTelemetryVisibility } from "./reply-telemetry-preference";

const HOVER_OPEN_DELAY_MS = 180;
const HOVER_CLOSE_DELAY_MS = 160;
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface ReplyTelemetryFooterProps {
  readonly message: TeamHubMessage;
  readonly telemetry: TeamHubMessageReplyTelemetry;
  readonly visibility: ReplyTelemetryVisibility;
}

export function ReplyTelemetryFooter({
  message,
  telemetry,
  visibility,
}: ReplyTelemetryFooterProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const devMode = useOptionalDeveloperMode();
  const popoverId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const suppressNextFocusOpenRef = useRef(false);

  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [hoverPending, setHoverPending] = useState(false);
  const [popoverCoords, setPopoverCoords] = useState<{
    readonly left: number;
    readonly top: number;
  } | null>(null);

  const isOpen = pinnedOpen || hoverOpen;

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setHoverPending(false);
  }, []);

  const isNodeInside = useCallback((target: EventTarget | null): boolean => {
    if (!(target instanceof Node)) return false;
    return Boolean(
      containerRef.current?.contains(target) ||
      popoverRef.current?.contains(target),
    );
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    if (!isOpen && !hoverPending) return;
    function onPointerDown(event: PointerEvent) {
      if (!isNodeInside(event.target)) {
        clearTimers();
        setPinnedOpen(false);
        setHoverOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        const wasOpen = isOpen;
        clearTimers();
        setPinnedOpen(false);
        setHoverOpen(false);
        if (
          wasOpen &&
          triggerRef.current &&
          document.activeElement !== triggerRef.current
        ) {
          suppressNextFocusOpenRef.current = true;
          triggerRef.current.focus();
        }
        return;
      }
      if (
        isOpen &&
        event.key === "Tab" &&
        event.shiftKey &&
        popoverRef.current
      ) {
        const focusables =
          popoverRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
        if (focusables.length > 0 && document.activeElement === focusables[0]) {
          event.preventDefault();
          triggerRef.current?.focus();
        }
      }
    }
    if (isOpen) {
      document.addEventListener("pointerdown", onPointerDown);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      if (isOpen) {
        document.removeEventListener("pointerdown", onPointerDown);
      }
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [clearTimers, hoverPending, isNodeInside, isOpen]);

  // Position the portaled popover cleanly inside the viewport (never clipped by
  // the scrolling chat timeline or composer bar), flipping upward near bottom
  // and reacting to dynamic content height changes via ResizeObserver.
  useLayoutEffect(() => {
    if (!isOpen || !containerRef.current || !popoverRef.current) return;
    const updatePosition = () => {
      if (!containerRef.current || !popoverRef.current) return;
      const triggerRect = containerRef.current.getBoundingClientRect();
      const popoverRect = popoverRef.current.getBoundingClientRect();
      const popoverWidth = popoverRect.width || 336;
      const popoverHeight = popoverRect.height || 280;
      const margin = 12;
      const gap = 6;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;

      const left = Math.min(
        Math.max(margin, triggerRect.left),
        Math.max(margin, viewportWidth - popoverWidth - margin),
      );

      const spaceBelow = viewportHeight - triggerRect.bottom - margin;
      const spaceAbove = triggerRect.top - margin;
      const openUpward =
        spaceBelow < popoverHeight + gap && spaceAbove > spaceBelow;
      const top = openUpward
        ? Math.max(margin, triggerRect.top - popoverHeight - gap)
        : Math.min(
            triggerRect.bottom + gap,
            Math.max(margin, viewportHeight - popoverHeight - margin),
          );

      setPopoverCoords((prev) =>
        prev && prev.left === left && prev.top === top ? prev : { left, top },
      );
    };
    updatePosition();
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && popoverRef.current) {
      resizeObserver = new ResizeObserver(() => {
        updatePosition();
      });
      resizeObserver.observe(popoverRef.current);
    }
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen]);

  const segments = useMemo(
    () => buildReplyTelemetrySegments(telemetry, t, locale),
    [locale, t, telemetry],
  );

  if (segments.length === 0) {
    return null;
  }

  const handleMouseEnter = () => {
    clearTimers();
    if (!isOpen) {
      setHoverPending(true);
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setHoverPending(false);
      setHoverOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const handleMouseLeave = () => {
    clearTimers();
    if (pinnedOpen) return;
    closeTimerRef.current = window.setTimeout(() => {
      setHoverOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handleTriggerFocus = () => {
    if (suppressNextFocusOpenRef.current) {
      suppressNextFocusOpenRef.current = false;
      return;
    }
    clearTimers();
    setHoverOpen(true);
  };

  const handleFocusBlur = (event: ReactFocusEvent<HTMLElement>) => {
    if (pinnedOpen) return;
    if (isNodeInside(event.relatedTarget)) return;
    clearTimers();
    setHoverOpen(false);
  };

  const handleTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      isOpen &&
      popoverRef.current
    ) {
      const firstFocusable =
        popoverRef.current.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      if (firstFocusable) {
        event.preventDefault();
        firstFocusable.focus();
      }
    }
  };

  const handleToggleClick = () => {
    clearTimers();
    const next = !pinnedOpen;
    setPinnedOpen(next);
    if (!next) {
      setHoverOpen(false);
    }
  };

  const canInspectTrace = Boolean(devMode?.state.enabled);
  const handleInspectTrace = () => {
    if (!devMode?.state.enabled) return;
    clearTimers();
    setPinnedOpen(false);
    setHoverOpen(false);
    devMode.openTraceTarget({
      agentName: message.author.display_name,
      createdAt: message.created_at,
      id: telemetry.run_id ?? message.id,
      messageId: message.id,
      roomId: message.room_id,
      ...(telemetry.run_id ? { runId: telemetry.run_id } : {}),
      title:
        sliceUnicodeCodePoints(message.raw_message, 72) ||
        message.author.display_name,
    });
  };

  const honestTps = resolveHonestTokensPerSecond(telemetry);
  const cachePercent = resolveDisplayCacheHitPercent(telemetry);
  const engineLabel = formatReplyTelemetryEngineName(
    telemetry.engine,
    telemetry.runtime_type,
  );
  const hasTokenDetails =
    telemetry.total_tokens !== undefined ||
    telemetry.input_tokens !== undefined ||
    telemetry.output_tokens !== undefined;
  const hasCacheDetails =
    (telemetry.cache_read_tokens !== undefined &&
      telemetry.cache_read_tokens > 0) ||
    (telemetry.cache_write_tokens !== undefined &&
      telemetry.cache_write_tokens > 0);
  const showTtftRow =
    telemetry.ttft_ms !== undefined &&
    telemetry.ttft_ms >= 0 &&
    telemetry.granularity !== "item";
  const showStepsToolsRow =
    (telemetry.step_count !== undefined && telemetry.step_count > 1) ||
    (telemetry.tool_count !== undefined && telemetry.tool_count > 0);

  return (
    <div
      ref={containerRef}
      aria-label={t(m.regionAria)}
      className={cn(
        "relative mt-1 max-w-full",
        visibility === "hover" &&
          !isOpen &&
          "opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
      )}
      data-testid="reply-telemetry-footer"
      data-visibility={visibility}
      onBlur={handleFocusBlur}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <button
        ref={triggerRef}
        aria-controls={isOpen ? popoverId : undefined}
        aria-expanded={isOpen}
        aria-label={t(m.triggerDetailsAria)}
        className={cn(
          "inline-flex min-h-8 min-w-8 max-w-full flex-wrap items-center gap-x-1 gap-y-0.5 rounded-md px-1.5 py-1 text-left text-[11px] leading-4 tabular-nums text-app-subtle transition-colors",
          "hover:bg-app-surface-soft/80 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          isOpen && "bg-app-surface-soft text-app-ink",
        )}
        data-testid="reply-telemetry-trigger"
        onClick={handleToggleClick}
        onFocus={handleTriggerFocus}
        onKeyDown={handleTriggerKeyDown}
        type="button"
      >
        <Icon
          aria-hidden="true"
          className="mr-0.5 shrink-0 opacity-70"
          icon={Activity01Icon}
          size={12}
        />
        {segments.map((segment, index) => (
          <Fragment key={segment.id}>
            {index > 0 ? (
              <span aria-hidden="true" className="select-none opacity-45">
                ·
              </span>
            ) : null}
            <span
              className={cn(
                segment.truncate && "max-w-[12rem] truncate sm:max-w-[16rem]",
              )}
              data-telemetry-segment={segment.id}
              title={segment.title}
            >
              {segment.text}
            </span>
          </Fragment>
        ))}
        {telemetry.final === false ? (
          <span
            className="ml-0.5 text-[10px] opacity-70"
            data-testid="reply-telemetry-updating"
          >
            {t(m.liveUpdating)}
          </span>
        ) : null}
      </button>

      {isOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              aria-label={t(m.popoverTitle)}
              className="fixed z-60 max-h-[min(32rem,calc(100vh-1.5rem))] w-[min(21rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-app-border/90 bg-app-surface p-3 text-xs text-app-ink shadow-xl"
              data-testid="reply-telemetry-popover"
              id={popoverId}
              onBlur={handleFocusBlur}
              onMouseEnter={handleMouseEnter}
              onMouseLeave={handleMouseLeave}
              role="dialog"
              style={
                popoverCoords
                  ? { left: popoverCoords.left, top: popoverCoords.top }
                  : { left: 12, top: 12, visibility: "hidden" }
              }
            >
              <div className="flex items-center justify-between gap-2 border-b border-app-border/60 pb-2">
                <span className="font-medium text-app-ink">
                  {t(m.popoverTitle)}
                </span>
                {telemetry.is_local !== undefined ? (
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                      telemetry.is_local
                        ? "border-app-border bg-app-surface-soft text-app-ink"
                        : "border-app-border/70 bg-transparent text-app-muted",
                    )}
                    data-testid="reply-telemetry-locality-badge"
                  >
                    <Icon
                      aria-hidden="true"
                      icon={telemetry.is_local ? ComputerIcon : Globe02Icon}
                      size={11}
                    />
                    {t(telemetry.is_local ? m.localityLocal : m.localityRemote)}
                  </span>
                ) : null}
              </div>

              <div className="mt-2 space-y-2 tabular-nums">
                {hasTokenDetails ? (
                  <div>
                    <div className="mb-1 text-[10px] font-medium tracking-wide text-app-subtle uppercase">
                      {t(m.sectionTokens)}
                    </div>
                    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                      {telemetry.input_tokens !== undefined ? (
                        <>
                          <dt className="text-app-muted">{t(m.tokenInput)}</dt>
                          <dd className="text-right text-app-ink">
                            {formatReplyTelemetryInteger(
                              telemetry.input_tokens,
                              locale,
                            )}
                          </dd>
                        </>
                      ) : null}
                      {telemetry.output_tokens !== undefined ? (
                        <>
                          <dt className="text-app-muted">{t(m.tokenOutput)}</dt>
                          <dd className="text-right text-app-ink">
                            {formatReplyTelemetryInteger(
                              telemetry.output_tokens,
                              locale,
                            )}
                          </dd>
                        </>
                      ) : null}
                      {telemetry.reasoning_tokens !== undefined &&
                      telemetry.reasoning_tokens > 0 ? (
                        <>
                          <dt className="text-app-muted">
                            {t(m.tokenReasoning)}
                          </dt>
                          <dd className="text-right text-app-ink">
                            {formatReplyTelemetryInteger(
                              telemetry.reasoning_tokens,
                              locale,
                            )}
                          </dd>
                        </>
                      ) : null}
                      {hasCacheDetails &&
                      telemetry.cache_read_tokens !== undefined &&
                      telemetry.cache_read_tokens > 0 ? (
                        <>
                          <dt className="text-app-muted">
                            {t(m.tokenCacheRead)}
                          </dt>
                          <dd className="text-right text-app-ink">
                            {formatReplyTelemetryInteger(
                              telemetry.cache_read_tokens,
                              locale,
                            )}
                          </dd>
                        </>
                      ) : null}
                      {hasCacheDetails &&
                      telemetry.cache_write_tokens !== undefined &&
                      telemetry.cache_write_tokens > 0 ? (
                        <>
                          <dt className="text-app-muted">
                            {t(m.tokenCacheWrite)}
                          </dt>
                          <dd className="text-right text-app-ink">
                            {formatReplyTelemetryInteger(
                              telemetry.cache_write_tokens,
                              locale,
                            )}
                          </dd>
                        </>
                      ) : null}
                      {telemetry.total_tokens !== undefined ? (
                        <>
                          <dt className="font-medium text-app-muted">
                            {t(m.tokenTotal)}
                          </dt>
                          <dd className="text-right font-medium text-app-ink">
                            {formatReplyTelemetryInteger(
                              telemetry.total_tokens,
                              locale,
                            )}
                          </dd>
                        </>
                      ) : null}
                    </dl>
                  </div>
                ) : null}

                <div>
                  <div className="mb-1 text-[10px] font-medium tracking-wide text-app-subtle uppercase">
                    {t(m.sectionTiming)}
                  </div>
                  <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                    {telemetry.duration_ms !== undefined &&
                    telemetry.duration_ms > 0 ? (
                      <>
                        <dt className="text-app-muted">{t(m.durationTotal)}</dt>
                        <dd className="text-right text-app-ink">
                          {formatReplyTelemetryDuration(telemetry.duration_ms)}
                        </dd>
                      </>
                    ) : null}
                    {showTtftRow && telemetry.ttft_ms !== undefined ? (
                      <>
                        <dt className="text-app-muted">
                          {t(
                            telemetry.granularity === "block"
                              ? m.firstBlockLabel
                              : m.ttftLabel,
                          )}
                        </dt>
                        <dd className="text-right text-app-ink">
                          {formatReplyTelemetryDuration(telemetry.ttft_ms)}
                        </dd>
                      </>
                    ) : null}
                    {telemetry.decode_ms !== undefined &&
                    telemetry.decode_ms > 0 ? (
                      <>
                        <dt className="text-app-muted">
                          {t(m.decodeDuration)}
                        </dt>
                        <dd className="text-right text-app-ink">
                          {formatReplyTelemetryDuration(telemetry.decode_ms)}
                        </dd>
                      </>
                    ) : null}
                    {honestTps !== undefined ? (
                      <>
                        <dt className="text-app-muted">
                          {t(m.generationSpeed)}
                        </dt>
                        <dd className="text-right font-medium text-app-ink">
                          {formatReplyTelemetrySpeed(honestTps)}
                        </dd>
                      </>
                    ) : null}
                    {cachePercent !== undefined ? (
                      <>
                        <dt className="text-app-muted">{t(m.cacheHitRate)}</dt>
                        <dd className="text-right text-app-ink">
                          {`${cachePercent}%`}
                        </dd>
                      </>
                    ) : null}
                    {showStepsToolsRow ? (
                      <>
                        <dt className="text-app-muted">{t(m.stepsAndTools)}</dt>
                        <dd className="text-right text-app-ink">
                          {[
                            telemetry.step_count !== undefined &&
                            telemetry.step_count > 0
                              ? t(m.stepCount, { count: telemetry.step_count })
                              : null,
                            telemetry.tool_count !== undefined &&
                            telemetry.tool_count > 0
                              ? t(m.toolCount, { count: telemetry.tool_count })
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </dd>
                      </>
                    ) : null}
                  </dl>
                </div>

                {telemetry.model || engineLabel ? (
                  <div className="border-t border-app-border/60 pt-2">
                    <div className="mb-1 text-[10px] font-medium tracking-wide text-app-subtle uppercase">
                      {t(m.sectionRuntime)}
                    </div>
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
                      {telemetry.model ? (
                        <>
                          <dt className="text-app-muted">{t(m.modelLabel)}</dt>
                          <dd
                            className="min-w-0 truncate text-right text-app-ink"
                            title={telemetry.model}
                          >
                            {telemetry.model}
                          </dd>
                        </>
                      ) : null}
                      {engineLabel ? (
                        <>
                          <dt className="text-app-muted">{t(m.engineLabel)}</dt>
                          <dd className="text-right text-app-ink">
                            {engineLabel}
                          </dd>
                        </>
                      ) : null}
                    </dl>
                  </div>
                ) : null}
              </div>

              {canInspectTrace ? (
                <div className="mt-2.5 flex justify-end border-t border-app-border/60 pt-2">
                  <button
                    className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-app-ink transition-colors hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="reply-telemetry-view-trace"
                    onClick={handleInspectTrace}
                    type="button"
                  >
                    <Icon aria-hidden="true" icon={Bug01Icon} size={13} />
                    <span>{t(m.viewTrace)}</span>
                  </button>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
