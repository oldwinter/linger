import { type PointerEvent, useRef, useState } from "react";

import type { TeamHubAgentReasoningEffort } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import {
  resetHistoryTickCadence,
  triggerHistoryTick,
} from "@/lib/haptics-lingerx";

import { reasoningEffortShortLabel } from "../../members/use-agent-model-selection";
import { chatUxMessages as m } from "./chat-ux-lingerx.messages";

export const THINKING_EFFORT_SLIDER_MIN_STOPS = 2;
export const THINKING_EFFORT_SLIDER_MAX_STOPS = 8;

export interface ThinkingEffortSliderProps {
  readonly activeEffort: TeamHubAgentReasoningEffort;
  readonly allowed: readonly TeamHubAgentReasoningEffort[];
  readonly disabled?: boolean;
  readonly onChooseEffort: (effort: TeamHubAgentReasoningEffort) => void;
  readonly previewEffort?: TeamHubAgentReasoningEffort | null;
}

interface DragState {
  readonly fraction: number;
  readonly index: number;
  readonly pointerId: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function resolveSegmentFromClientX(
  clientX: number,
  rect: DOMRect,
  count: number,
  fallbackIndex: number,
): { readonly fraction: number; readonly index: number } {
  if (!Number.isFinite(rect.width) || rect.width <= 0) {
    return { fraction: fallbackIndex, index: fallbackIndex };
  }
  const raw = ((clientX - rect.left) / rect.width) * count - 0.5;
  const fraction = clamp(raw, 0, count - 1);
  const index = clamp(Math.round(fraction), 0, count - 1);
  return { fraction, index };
}

/**
 * Smooth segmented slider for `ThinkingEffortMenu` (`2 <= allowed.length <= 8`).
 * Drives the sliding thumb strictly via composite-only `transform: translateX(...)`,
 * tracks pointer movement 1:1 with boundary haptic ticks, commits once on
 * `pointerup`, and reverts cleanly on `pointercancel` or `lostpointercapture`.
 */
export function ThinkingEffortSlider({
  activeEffort,
  allowed,
  disabled = false,
  onChooseEffort,
  previewEffort = null,
}: ThinkingEffortSliderProps) {
  const t = useT();
  const [dragState, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const completedPointerIdRef = useRef<number | null>(null);

  const count = allowed.length;
  if (
    count < THINKING_EFFORT_SLIDER_MIN_STOPS ||
    count > THINKING_EFFORT_SLIDER_MAX_STOPS
  ) {
    return null;
  }

  const committedIndex = Math.max(0, allowed.indexOf(activeEffort));
  const previewIndex = previewEffort ? allowed.indexOf(previewEffort) : -1;
  const baseIndex = previewIndex >= 0 ? previewIndex : committedIndex;

  const displayFraction = dragState ? dragState.fraction : baseIndex;
  const displayIndex = dragState ? dragState.index : baseIndex;
  const displayEffort = allowed[displayIndex] ?? activeEffort;
  const compactStops = count > 4;

  function cancelDrag(pointerId?: number) {
    const active = dragRef.current;
    if (!active) return;
    if (pointerId !== undefined && active.pointerId !== pointerId) return;
    dragRef.current = null;
    setDragState(null);
    resetHistoryTickCadence();
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled) return;
    if (typeof event.button === "number" && event.button !== 0) return;
    event.preventDefault();

    try {
      if (typeof event.currentTarget.setPointerCapture === "function") {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    } catch {
      // Ignore unsupported synthetic pointer IDs in jsdom.
    }

    resetHistoryTickCadence();
    const { fraction, index } = resolveSegmentFromClientX(
      event.clientX,
      event.currentTarget.getBoundingClientRect(),
      count,
      baseIndex,
    );
    if (index !== baseIndex) {
      triggerHistoryTick(index === 0 || index === count - 1);
    }

    completedPointerIdRef.current = null;
    const next: DragState = {
      fraction,
      index,
      pointerId: event.pointerId,
    };
    dragRef.current = next;
    setDragState(next);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId || disabled) return;

    const { fraction, index } = resolveSegmentFromClientX(
      event.clientX,
      event.currentTarget.getBoundingClientRect(),
      count,
      active.index,
    );
    if (index !== active.index) {
      triggerHistoryTick(index === 0 || index === count - 1);
    }

    const next: DragState = {
      fraction,
      index,
      pointerId: event.pointerId,
    };
    dragRef.current = next;
    setDragState(next);
  }

  function handlePointerUp(event: PointerEvent<HTMLDivElement>) {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;

    const rect = event.currentTarget.getBoundingClientRect();
    const { index } =
      rect.width > 0
        ? resolveSegmentFromClientX(event.clientX, rect, count, active.index)
        : { index: active.index };

    completedPointerIdRef.current = event.pointerId;
    dragRef.current = null;
    setDragState(null);
    resetHistoryTickCadence();

    try {
      if (typeof event.currentTarget.releasePointerCapture === "function") {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release errors when pointer capture was not active.
    }

    if (!disabled) {
      const chosen = allowed[index];
      if (chosen) {
        onChooseEffort(chosen);
      }
    }
  }

  function handlePointerCancel(event: PointerEvent<HTMLDivElement>) {
    cancelDrag(event.pointerId);
  }

  function handleLostPointerCapture(event: PointerEvent<HTMLDivElement>) {
    if (completedPointerIdRef.current === event.pointerId) {
      completedPointerIdRef.current = null;
      return;
    }
    cancelDrag(event.pointerId);
  }

  return (
    <div
      aria-disabled={disabled || undefined}
      aria-label={t(m.thinkingEffortSliderAria)}
      className={cn(
        "relative flex select-none items-center rounded-lg border border-border bg-muted/60 p-0.5",
        disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer",
      )}
      data-active-effort={displayEffort}
      data-disabled={disabled ? "true" : undefined}
      data-dragging={dragState ? "true" : "false"}
      data-testid="thinking-effort-slider"
      onLostPointerCapture={handleLostPointerCapture}
      onPointerCancel={handlePointerCancel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      style={{ touchAction: "none" }}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute rounded-md border border-border bg-popover shadow-sm motion-reduce:transition-none",
          dragState ? "transition-none" : "transition-transform duration-150",
        )}
        data-testid="thinking-effort-slider-thumb"
        style={{
          bottom: 2,
          left: 2,
          top: 2,
          transform: `translateX(${displayFraction * 100}%)`,
          width: `calc((100% - 4px) / ${count})`,
        }}
      />
      {allowed.map((effort, index) => {
        const active = index === displayIndex;
        const label = reasoningEffortShortLabel(effort, t);
        return (
          <span
            aria-hidden="true"
            className={cn(
              "relative flex min-w-0 flex-1 items-center justify-center py-1 text-center text-[10px] leading-none transition-colors duration-100 motion-reduce:transition-none",
              active
                ? "font-semibold text-foreground"
                : "font-medium text-muted-foreground",
            )}
            data-slider-stop={effort}
            key={effort}
            title={label}
          >
            {compactStops ? (
              <span
                className={cn(
                  "rounded-full",
                  active
                    ? "size-1.5 bg-foreground"
                    : "size-1 bg-muted-foreground/50",
                )}
              />
            ) : (
              <span className="truncate px-0.5">{label}</span>
            )}
          </span>
        );
      })}
    </div>
  );
}
