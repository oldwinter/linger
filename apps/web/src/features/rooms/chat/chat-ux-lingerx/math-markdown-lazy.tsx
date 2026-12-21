import { lazy, Suspense, type ReactNode } from "react";

import { containsMathSyntax } from "./math-detection";
import type { MathMarkdownRendererProps } from "./math-markdown-renderer";

export { analyzeMathMarkdown, containsMathSyntax } from "./math-detection";

const LazyMathMarkdownRenderer = lazy(() => import("./math-markdown-renderer"));

export interface LazyMathMarkdownProps extends MathMarkdownRendererProps {
  /** Fallback rendered synchronously for non-math messages and while the KaTeX chunk loads. */
  readonly fallback: ReactNode;
}

/**
 * Zero-overhead boundary for offline KaTeX math rendering:
 * - Plain messages without math never trigger the dynamic `import()`.
 * - Messages containing real math syntax render `fallback` smoothly until the
 *   isolated KaTeX + local font chunk finishes loading.
 */
export function LazyMathMarkdown({
  allowedElements,
  components,
  fallback,
  markdown,
  remarkPlugins,
  urlTransform,
}: LazyMathMarkdownProps) {
  if (!containsMathSyntax(markdown)) {
    return <>{fallback}</>;
  }

  return (
    <Suspense fallback={fallback}>
      <LazyMathMarkdownRenderer
        allowedElements={allowedElements}
        components={components}
        markdown={markdown}
        remarkPlugins={remarkPlugins}
        urlTransform={urlTransform}
      />
    </Suspense>
  );
}
