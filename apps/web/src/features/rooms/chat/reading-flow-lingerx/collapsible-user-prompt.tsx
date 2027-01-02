import { lazy, Suspense, type ReactNode } from "react";

import {
  canUserPromptOverflow,
  shouldFoldUserPromptByText,
  USER_PROMPT_FOLD_MAX_HEIGHT_PX,
} from "./reading-flow-mode";

const LazyMeasuredCollapsibleUserPrompt = lazy(
  () => import("./collapsible-user-prompt-body"),
);

export interface CollapsibleUserPromptProps {
  readonly children: ReactNode;
  readonly enabled?: boolean;
  readonly maxHeight?: number;
  readonly plainText: string;
}

/** Bottom fade over a folded prompt, blended into the bubble background. */
export function PromptFoldFade() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-11"
      style={{
        background:
          "linear-gradient(to bottom, transparent, var(--room-bubble-background, var(--chat-own-bubble-bg)) 92%)",
      }}
    />
  );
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
  const fallback = shouldFoldUserPromptByText(plainText) ? (
    <div
      className="reading-flow-prompt-root min-w-0"
      data-prompt-foldable="true"
    >
      <div
        className="relative overflow-hidden"
        data-clamped="true"
        style={{ maxHeight: maxHeight ?? USER_PROMPT_FOLD_MAX_HEIGHT_PX }}
      >
        <div className="reading-flow-prompt-content">{children}</div>
        <PromptFoldFade />
      </div>
      <div aria-hidden="true" className="mt-1 h-[22px]" />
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
