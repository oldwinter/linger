import { Cancel01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  type ComponentProps,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { SteerPlanStep } from "../../steer-run";
import { steerRunMessages } from "../../steer-run.messages";
import { liveRunCapsuleMessages as m } from "../live-run-capsule.messages";
import { LiveRunCalmProgressStrip } from "./live-run-calm-summary";

const scrollKeys = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

// The wire plan has no step IDs. Only the single active slot identifies
// progress. Text edits and new event ordinals must not restart following.
function currentStep(steps: readonly SteerPlanStep[]) {
  const index = steps.findIndex((step) => step.status === "in_progress");
  return steps.some((step, i) => i !== index && step.status === "in_progress")
    ? -1
    : index;
}

function revealStep(list: HTMLOListElement, row: Element) {
  const view = list.getBoundingClientRect();
  const step = row.getBoundingClientRect();
  const above = step.top - view.top;
  const below = step.bottom - view.bottom;
  // Use the nearer edge, including for a wrapped row taller than the list.
  // scrollIntoView would also move the surrounding chat.
  if (above < 0 && below < 0) list.scrollTop += Math.max(above, below);
  if (above > 0 && below > 0) list.scrollTop += Math.min(above, below);
}

export function LiveRunPlan({
  active,
  steps,
  ...progressProps
}: ComponentProps<typeof LiveRunCalmProgressStrip> & {
  active: boolean;
  steps: readonly SteerPlanStep[];
}) {
  const t = useT();
  const listRef = useRef<HTMLOListElement>(null);
  const expectedTop = useRef(0);
  const [scrollable, setScrollable] = useState(false);
  const [paused, setPaused] = useState(false);
  const current = active ? currentStep(steps) : -1;
  const hasPlan = steps.length > 0;

  function measure() {
    const list = listRef.current;
    const overflow = !!list && list.scrollHeight > list.clientHeight;
    setScrollable(overflow);
    // Make only an overflowing scroll region a tab stop, including in WebKit.
    if (overflow && list.tabIndex !== 0) list.tabIndex = 0;
    if (!overflow) list?.removeAttribute("tabindex");
    // Changes to list length can clamp scrollTop without a reader action.
    expectedTop.current = list?.scrollTop ?? 0;
  }

  useLayoutEffect(measure, [steps]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [hasPlan]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const row = list?.children[current];
    if (!list || !row || paused || list.scrollHeight <= list.clientHeight)
      return;
    revealStep(list, row);
    expectedTop.current = list.scrollTop;
  }, [current, paused]);

  useEffect(() => {
    const list = listRef.current;
    if (!list || paused || !scrollable) return;
    const checkSelection = () => {
      const selection = document.getSelection();
      if (
        selection &&
        !selection.isCollapsed &&
        selection.rangeCount > 0 &&
        selection.getRangeAt(0).intersectsNode(list)
      )
        setPaused(true);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (scrollKeys.has(event.key)) setPaused(true);
    };
    list.addEventListener("keydown", onKeyDown);
    document.addEventListener("selectionchange", checkSelection);
    return () => {
      list.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("selectionchange", checkSelection);
    };
  }, [paused, scrollable]);

  function pause() {
    if (scrollable) setPaused(true);
  }

  return (
    <>
      <LiveRunCalmProgressStrip
        {...progressProps}
        planAction={
          scrollable && paused && current >= 0 ? (
            <button
              type="button"
              className="-my-1 shrink-0 rounded px-1 py-1 font-medium text-app-muted underline decoration-border-hover underline-offset-2 hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-app-focus"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (document.activeElement === event.currentTarget)
                  listRef.current?.focus({ preventScroll: true });
                setPaused(false);
              }}
            >
              {t(m.backToCurrentStep)}
            </button>
          ) : null
        }
      />
      {hasPlan ? (
        <ol
          aria-label={t(steerRunMessages.runPlan)}
          className={cn(
            "max-h-40 space-y-1 overflow-y-auto pr-0.5 [overflow-anchor:none] focus-visible:outline-2 focus-visible:outline-app-focus",
            scrollable && "overscroll-y-contain",
          )}
          ref={listRef}
          onWheel={(event) => {
            if (!event.ctrlKey && event.deltaY) pause();
          }}
          onTouchStart={pause}
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) pause();
          }}
          onScroll={(event) => {
            if (event.currentTarget.scrollTop !== expectedTop.current) pause();
          }}
        >
          {steps.map((step, index) => (
            <li
              className={cn(
                "flex items-start gap-2 rounded-lg px-2 py-1 text-xs",
                step.status === "in_progress"
                  ? "bg-card text-foreground shadow-outline"
                  : "text-muted-foreground",
              )}
              aria-current={index === current ? "step" : undefined}
              key={index}
            >
              <StepStatusGlyph status={step.status} />
              <span
                className={cn(
                  "min-w-0 flex-1 leading-4 wrap-anywhere",
                  step.status === "completed" && "line-through opacity-75",
                  step.status === "canceled" && "line-through opacity-60",
                )}
              >
                {step.content}
              </span>
              <span className="shrink-0 text-2xs text-app-subtle">
                {t(stepStatusMessage(step.status))}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </>
  );
}

function StepStatusGlyph({ status }: { status: SteerPlanStep["status"] }) {
  if (status === "completed") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-app-status-success-text"
      >
        <Icon icon={Tick02Icon} size={12} />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span
        aria-hidden="true"
        className="mt-1 size-2 shrink-0 rounded-full bg-app-info ring-2 ring-(--app-info)/25"
      />
    );
  }
  if (status === "canceled") {
    return (
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-app-subtle"
      >
        <Icon icon={Cancel01Icon} size={12} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-1 size-2 shrink-0 rounded-full border border-border-hover"
    />
  );
}

function stepStatusMessage(status: SteerPlanStep["status"]) {
  if (status === "completed") return steerRunMessages.stepCompleted;
  if (status === "in_progress") return steerRunMessages.stepInProgress;
  if (status === "canceled") return steerRunMessages.stepCanceled;
  return steerRunMessages.stepPending;
}
