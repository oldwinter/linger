import { cn } from "@/lib/cn";

/**
 * Quiet 14px progress ring for active timeline steps; it stops spinning under
 * reduced motion and power saving.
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
