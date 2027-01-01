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
    <svg
      aria-hidden="true"
      className={cn("reading-flow-calm-ring shrink-0", className)}
      data-calm-progress-ring="true"
      fill="none"
      height={size}
      viewBox="0 0 14 14"
      width={size}
    >
      <circle
        cx="7"
        cy="7"
        r="5.25"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.5"
      />
      <path
        d="M7 1.75A5.25 5.25 0 0 1 12.25 7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.5"
      />
    </svg>
  );
}
