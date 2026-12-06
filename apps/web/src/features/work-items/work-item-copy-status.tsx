import { cn } from "@/lib/cn";
import { useT } from "@/i18n/use-translation";

import type { WorkItemCopyState } from "./use-work-item-copy";
import { workItemsMessages as m } from "./work-items.messages";

/**
 * An action's outcome, anchored under the control that ran. Failure is spelled
 * out rather than left to an icon so it cannot pass for success.
 */
export function WorkItemCopyStatus({
  copiedLabel,
  failedLabel,
  state,
}: {
  /** What the successful action wrote; the failure line is shared. */
  copiedLabel?: string;
  /** What the action says when it was refused; copies say so by default. */
  failedLabel?: string;
  state: WorkItemCopyState;
}) {
  const t = useT();
  const copied = copiedLabel ?? t(m.linkCopied);
  const failed = failedLabel ?? t(m.copyFailed);
  if (state === "idle") return null;
  return (
    <span
      className={cn(
        "absolute right-0 top-full z-10 mt-1 whitespace-nowrap rounded-md bg-app-surface px-1.5 py-0.5 text-[12px] leading-4 shadow-outline",
        state === "failed"
          ? "text-(--app-status-danger-text)"
          : "text-app-body",
      )}
      role={state === "failed" ? "alert" : "status"}
    >
      {state === "copied" ? copied : failed}
    </span>
  );
}
