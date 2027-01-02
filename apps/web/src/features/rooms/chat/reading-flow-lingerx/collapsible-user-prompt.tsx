import { lazy, Suspense, type ReactNode } from "react";

import { cn } from "@/lib/cn";

import {
  canUserPromptOverflow,
  shouldFoldUserPromptByText,
  USER_PROMPT_FOLD_MAX_HEIGHT_PX,
} from "./reading-flow-mode";

const LazyMeasuredCollapsibleUserPrompt = lazy(
  () => import("./collapsible-user-prompt-body"),
);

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

export interface CollapsibleUserPromptProps {
  readonly children: ReactNode;
  readonly enabled?: boolean;
  readonly maxHeight?: number;
  readonly plainText: string;
}

/**
 * Perplexity-inspired collapsible wrapper for long outgoing user prompts
 * exceeding ~6 lines. Short messages skip the measurement chunk entirely; long
 * ones render pre-folded while it loads so the timeline never jumps.
 */
export function CollapsibleUserPrompt({
  children,
  enabled = true,
  maxHeight,
  plainText,
}: CollapsibleUserPromptProps) {
  if (!enabled || !canUserPromptOverflow(plainText)) {
    return <>{children}</>;
  }
  // Same height as the folded prompt plus its toggle row.
  const fallback = shouldFoldUserPromptByText(plainText) ? (
    <div
      className="reading-flow-prompt-root overflow-hidden"
      data-clamped="true"
      style={{ maxHeight: (maxHeight ?? USER_PROMPT_FOLD_MAX_HEIGHT_PX) + 26 }}
    >
      <div className="reading-flow-prompt-content">{children}</div>
    </div>
  ) : (
    children
  );
  return (
    <Suspense fallback={fallback}>
      <LazyMeasuredCollapsibleUserPrompt
        maxHeight={maxHeight}
        plainText={plainText}
      >
        {children}
      </LazyMeasuredCollapsibleUserPrompt>
    </Suspense>
  );
}
