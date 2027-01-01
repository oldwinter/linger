import { cn } from "@/lib/cn";

/**
 * Quiet 14px calm progress ring for active timeline steps (smooth rotation
 * without pulsing; respects `prefers-reduced-motion` and `data-power-saving="on"` via CSS).
 */
export function CalmProgressRing({
  className,
  size = 14,
}: {
  readonly className?: string;
  readonly size?: number;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("reading-flow-calm-ring shrink-0", className)}
      data-calm-progress-ring="true"
      style={size === 14 ? undefined : { height: size, width: size }}
    />
  );
}
