import { cn } from "@/lib/cn";

/**
 * Quiet 14px progress ring for active timeline steps. `animate-spin` already
 * stops under `prefers-reduced-motion` (via `motion-reduce`) and power saving.
 */
export function CalmProgressRing({
  className,
}: {
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-3.5 shrink-0 animate-spin rounded-full border-[1.5px] border-current/20 motion-reduce:animate-none",
        className,
      )}
      data-calm-progress-ring="true"
      style={{ borderTopColor: "currentColor" }}
    />
  );
}
