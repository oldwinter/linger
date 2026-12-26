import { Spinner } from "@/components/ui/spinner";
import { lazy, Suspense, type ReactNode } from "react";
import { useT } from "@/i18n/use-translation";
import { filePreviewMessages as m } from "./file-preview.messages";

import type { DataPreviewAdapterProps } from "./data-preview-adapter";

let dataPreviewAdapterForTest:
  | ((props: DataPreviewAdapterProps) => ReactNode)
  | null = null;

export function setDataPreviewAdapterForTest(
  override: ((props: DataPreviewAdapterProps) => ReactNode) | null,
) {
  dataPreviewAdapterForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    dataPreviewAdapterForTest = null;
  });
}

const DataPreviewAdapter = lazy(async () => {
  const module = await import("./data-preview-adapter");
  return { default: module.DataPreviewAdapter };
});

export function DataPreviewAdapterLoader(props: DataPreviewAdapterProps) {
  if (import.meta.env.MODE === "test" && dataPreviewAdapterForTest !== null) {
    return dataPreviewAdapterForTest(props);
  }
  return <DataPreviewAdapterLoaderInner {...props} />;
}

function DataPreviewAdapterLoaderInner(props: DataPreviewAdapterProps) {
  const t = useT();
  return (
    <Suspense
      fallback={
        <div
          className="flex h-full min-h-[420px] items-center justify-center gap-2 text-sm text-app-subtle"
          role="status"
        >
          <Spinner size={16} />
          {t(m.loadingDataPreview)}
        </div>
      }
    >
      <DataPreviewAdapter {...props} />
    </Suspense>
  );
}
