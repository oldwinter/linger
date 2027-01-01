import { lazy, Suspense, type ReactNode } from "react";

import { canUserPromptOverflow } from "./reading-flow-mode";

const LazyMeasuredCollapsibleUserPrompt = lazy(
  () => import("./collapsible-user-prompt-body"),
);

export interface CollapsibleUserPromptProps {
  readonly children: ReactNode;
  readonly enabled?: boolean;
  readonly maxHeight?: number;
  readonly plainText: string;
}

/**
 * Perplexity-inspired collapsible wrapper for long outgoing user prompts
 * exceeding ~6 lines. Ordinary short messages bypass observer allocation AND
 * defer loading the measurement chunk completely so Room Chat static bundle
 * stays lean; long messages load the fold wrapper seamlessly with children as
 * fallback.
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
  return (
    <Suspense fallback={<>{children}</>}>
      <LazyMeasuredCollapsibleUserPrompt
        maxHeight={maxHeight}
        plainText={plainText}
      >
        {children}
      </LazyMeasuredCollapsibleUserPrompt>
    </Suspense>
  );
}
