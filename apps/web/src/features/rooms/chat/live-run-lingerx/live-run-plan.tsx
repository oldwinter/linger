import { Cancel01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  type ComponentProps,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isPlainRecord, safeString } from "@/lib/payload-records";

import type { SteerPlanStep } from "../../steer-run";
import { steerRunMessages } from "../../steer-run.messages";
import { liveRunCapsuleMessages as m } from "../live-run-capsule.messages";
import { LiveRunCalmProgressStrip } from "./live-run-calm-summary";

// Move immediately so a native smooth keyboard scroll cannot outlive an
// explicit return. Keep one eighth of the previous page in view.
function keyboardTarget(list: HTMLOListElement, event: KeyboardEvent) {
  const page = list.clientHeight * 0.875;
  switch (event.key) {
    case "Home":
      return 0;
    case "End":
      return list.scrollHeight - list.clientHeight;
    case "ArrowUp":
      return list.scrollTop - 40;
    case "ArrowDown":
      return list.scrollTop + 40;
    case "PageUp":
      return list.scrollTop - page;
    case "PageDown":
      return list.scrollTop + page;
    case " ":
      return list.scrollTop + (event.shiftKey ? -page : page);
  }
}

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

function normalizeStepStatus(value: unknown): SteerPlanStep["status"] {
  if (
    value === "completed" ||
    value === "in_progress" ||
    value === "canceled" ||
    value === "pending"
  ) {
    return value;
  }
  return "pending";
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
  const safeSteps = useMemo<SteerPlanStep[]>(
    () =>
      Array.isArray(steps)
        ? steps
            .filter((step) => isPlainRecord(step))
            .map((step) => ({
              content: safeString(step.content),
              status: normalizeStepStatus(step.status),
            }))
        : [],
    [steps],
  );
  const listRef = useRef<HTMLOListElement>(null);
  const expectedTop = useRef(0);
  const measuredHeight = useRef(0);
  const [scrollable, setScrollable] = useState(false);
  const [paused, setPaused] = useState(false);
  const current = active ? currentStep(safeSteps) : -1;
  const hasPlan = safeSteps.length > 0;
  const reviewable =
    active &&
    safeSteps.some(
      ({ status }) => status === "pending" || status === "in_progress",
    );

  // A cleared or terminal plan ends review, even if a later plan reuses
  // this run. A pending gap or temporarily shorter plan does not.
  if (paused && !reviewable) setPaused(false);

  function measure() {
    const list = listRef.current;
    const overflow = !!list && list.scrollHeight > list.clientHeight;
    setScrollable(overflow);
    // Make only an overflowing scroll region a tab stop, including in WebKit.
    if (overflow && list.tabIndex !== 0) list.tabIndex = 0;
    if (!overflow) list?.removeAttribute("tabindex");
    // Changes to list length can clamp scrollTop without a reader action.
    expectedTop.current = list?.scrollTop ?? 0;
    measuredHeight.current = list?.clientHeight ?? 0;
  }

  const followCurrent = useEffectEvent(() => {
    const list = listRef.current;
    const row = list?.children[current];
    if (!list || !row || paused || list.scrollHeight <= list.clientHeight)
      return;
    revealStep(list, row);
    expectedTop.current = list.scrollTop;
  });

  useLayoutEffect(measure, [safeSteps]);
  useLayoutEffect(() => {
    followCurrent();
  }, [current, paused]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    let width = list.clientWidth;
    const observer = new ResizeObserver(() => {
      // Ignore initial delivery and height changes already measured while
      // rendering streamed text. Width changes can reflow preceding rows.
      const resized =
        width !== list.clientWidth ||
        measuredHeight.current !== list.clientHeight;
      width = list.clientWidth;
      measure();
      if (resized) followCurrent();
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [hasPlan]);

  useEffect(() => {
    const list = listRef.current;
    if (!list || !reviewable || !scrollable) return;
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
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.defaultPrevented
      )
        return;
      const top = keyboardTarget(list, event);
      if (top === undefined) return;
      event.preventDefault();
      setPaused(true);
      list.scrollTop = top;
    };
    list.addEventListener("keydown", onKeyDown);
    document.addEventListener("selectionchange", checkSelection);
    return () => {
      list.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("selectionchange", checkSelection);
    };
  }, [reviewable, scrollable]);

  function pause() {
    if (scrollable && reviewable) setPaused(true);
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
            const { scrollTop, scrollHeight, clientHeight } =
              event.currentTarget;
            if (scrollTop === expectedTop.current) return;
            // A wider viewport can clamp the old offset before ResizeObserver.
            const max = scrollHeight - clientHeight;
            if (expectedTop.current > max && scrollTop >= max - 1) {
              expectedTop.current = scrollTop;
              return;
            }
            pause();
          }}
        >
          {safeSteps.map((step, index) => (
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
                {safeString(step.content)}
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
