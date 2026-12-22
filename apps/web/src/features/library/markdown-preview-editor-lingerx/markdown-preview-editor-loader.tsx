import { lazy, Suspense } from "react";

import { Spinner } from "@/components/ui/spinner";

import type { MarkdownPreviewEditorProps } from "./markdown-preview-editor";

export type {
  MarkdownEditorLeaveGuard,
  MarkdownPreviewEditorProps,
  MarkdownPreviewMode,
  MarkdownRemoteConflict,
} from "./markdown-preview-editor";

const LazyMarkdownPreviewEditor = lazy(() =>
  import("./markdown-preview-editor").then((module) => ({
    default: module.MarkdownPreviewEditor,
  })),
);

/**
 * Zero-overhead lazy boundary for the local Markdown preview editor so the
 * editor, codecs, and messages add +0 kB to the initial JS/CSS bundles.
 */
export function MarkdownPreviewEditorLoader(props: MarkdownPreviewEditorProps) {
  return (
    <Suspense
      fallback={
        <div
          aria-label={props.ariaLabel}
          className="flex min-h-full items-center justify-center p-8 text-sm text-app-muted"
          role="status"
        >
          <Spinner size={16} />
        </div>
      }
    >
      <LazyMarkdownPreviewEditor {...props} />
    </Suspense>
  );
}
