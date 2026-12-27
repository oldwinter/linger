import { Spinner } from "@/components/ui/spinner";
import { lazy, Suspense, type ReactNode } from "react";
import { useT } from "@/i18n/use-translation";
import { filePreviewMessages as m } from "./file-preview.messages";

import type { MediaPreviewAdapterProps } from "./media-preview-adapter";

let mediaPreviewAdapterForTest:
  | ((props: MediaPreviewAdapterProps) => ReactNode)
  | null = null;

export function setMediaPreviewAdapterForTest(
  override: ((props: MediaPreviewAdapterProps) => ReactNode) | null,
) {
  mediaPreviewAdapterForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    mediaPreviewAdapterForTest = null;
  });
}

const LazyMediaPreviewAdapter = lazy(async () => {
  const module = await import("./media-preview-adapter");
  return { default: module.MediaPreviewAdapter };
});

export function MediaPreviewAdapterLoader(props: MediaPreviewAdapterProps) {
  if (import.meta.env.MODE === "test" && mediaPreviewAdapterForTest !== null) {
    return mediaPreviewAdapterForTest(props);
  }
  return <MediaPreviewAdapterLoaderInner {...props} />;
}

function MediaPreviewAdapterLoaderInner(props: MediaPreviewAdapterProps) {
  const t = useT();
  return (
    <Suspense
      fallback={
        <div
          className="flex h-full min-h-[420px] items-center justify-center gap-2 text-sm text-app-subtle"
          role="status"
        >
          <Spinner size={16} />
          {t(m.loadingMediaPlayer)}
        </div>
      }
    >
      <LazyMediaPreviewAdapter {...props} />
    </Suspense>
  );
}
