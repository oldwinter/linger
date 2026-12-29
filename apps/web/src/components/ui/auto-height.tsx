import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";

/**
 * Eases its height to its content's whenever the content grows or shrinks,
 * and to zero when closed. It clips only while it moves, so popovers and
 * focus rings inside stay visible at rest.
 */
export function AutoHeight({
  appear = false,
  children,
  className,
  open = true,
}: {
  /** Grow from nothing when it first mounts, instead of starting full. */
  appear?: boolean;
  children: ReactNode;
  className?: string;
  open?: boolean;
}) {
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | undefined>(
    appear ? 0 : undefined,
  );
  const [moving, setMoving] = useState(false);
  // Growing from nothing, it also fades in, so the content never just cuts in.
  const [grown, setGrown] = useState(!appear);

  useLayoutEffect(() => {
    const element = inner.current;
    if (!element) return;
    if (typeof ResizeObserver === "undefined") {
      setHeight(undefined);
      setGrown(true);
      return;
    }
    const measure = () => setHeight(element.offsetHeight);
    // Starting from zero, grow on the next frame so the change animates.
    let frame = 0;
    if (appear) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
        setGrown(true);
      });
    } else {
      measure();
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [appear]);

  // No transition events fire for equal heights or reduced motion. Only clip
  // while a real height transition is running, including rapid reversals.
  return (
    <div
      aria-hidden={open ? undefined : true}
      className={cn(
        "transition-[height,opacity] duration-(--chat-resize-duration) ease-(--app-out-quint) motion-reduce:transition-none",
        (moving || !open) && "overflow-hidden",
        className,
      )}
      inert={open ? undefined : true}
      onTransitionRun={(event) => {
        if (
          event.target === event.currentTarget &&
          event.propertyName === "height"
        )
          setMoving(true);
      }}
      onTransitionCancel={(event) => {
        if (
          event.target === event.currentTarget &&
          event.propertyName === "height"
        )
          setMoving(false);
      }}
      onTransitionEnd={(event) => {
        if (
          event.target === event.currentTarget &&
          event.propertyName === "height"
        )
          setMoving(false);
      }}
      style={{ height: open ? height : 0, opacity: open && grown ? 1 : 0 }}
    >
      <div ref={inner}>{children}</div>
    </div>
  );
}
