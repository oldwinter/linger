import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";

import type { MathMarkdownRendererProps } from "./math-markdown-renderer";

const LazyMathMarkdownRenderer = lazy(() => import("./math-markdown-renderer"));

export interface LazyMathMarkdownProps extends MathMarkdownRendererProps {
  /** Fallback rendered for non-math messages and while detection/KaTeX chunks load. */
  readonly fallback: ReactNode;
}

/**
 * Offline KaTeX math boundary that reads as plain markdown until math is
 * confirmed:
 * - The detection/KaTeX chunks load on demand instead of bloating the
 *   static Room Chat closure.
 * - Plain messages keep rendering `fallback` unchanged once detection
 *   resolves false; math messages swap to the isolated renderer.
 */
export function LazyMathMarkdown({
  allowedElements,
  authorKind,
  components,
  fallback,
  markdown,
  remarkPlugins,
  urlTransform,
}: LazyMathMarkdownProps) {
  const [detected, setDetected] = useState<boolean | null>(null);

  useEffect(() => {
    if (!markdown.includes("$")) {
      setDetected(false);
      return;
    }
    let cancelled = false;
    void import("./math-detection")
      .then((mod) => {
        if (!cancelled) {
          setDetected(mod.containsMathSyntax(markdown, authorKind));
        }
      })
      .catch(() => {
        if (!cancelled) setDetected(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authorKind, markdown]);

  if (detected !== true) {
    return <>{fallback}</>;
  }

  return (
    <Suspense fallback={fallback}>
      <LazyMathMarkdownRenderer
        allowedElements={allowedElements}
        authorKind={authorKind}
        components={components}
        markdown={markdown}
        remarkPlugins={remarkPlugins}
        urlTransform={urlTransform}
      />
    </Suspense>
  );
}
