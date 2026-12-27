import { Spinner } from "@/components/ui/spinner";
import { lazy, Suspense, type ReactNode } from "react";
import { useT } from "@/i18n/use-translation";
import { filePreviewMessages as m } from "./file-preview.messages";

import type { PdfPreviewAdapterProps } from "./pdf-preview-adapter";

let pdfPreviewAdapterForTest:
  | ((props: PdfPreviewAdapterProps) => ReactNode)
  | null = null;

export function setPdfPreviewAdapterForTest(
  override: ((props: PdfPreviewAdapterProps) => ReactNode) | null,
) {
  pdfPreviewAdapterForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    pdfPreviewAdapterForTest = null;
  });
}

const PdfPreviewAdapter = lazy(async () => {
  const module = await import("./pdf-preview-adapter");
  return { default: module.PdfPreviewAdapter };
});

export function PdfPreviewAdapterLoader(props: PdfPreviewAdapterProps) {
  if (import.meta.env.MODE === "test" && pdfPreviewAdapterForTest !== null) {
    return pdfPreviewAdapterForTest(props);
  }
  return <PdfPreviewAdapterLoaderInner {...props} />;
}

function PdfPreviewAdapterLoaderInner(props: PdfPreviewAdapterProps) {
  const t = useT();
  return (
    <Suspense
      fallback={
        <div
          className="flex h-full min-h-[420px] items-center justify-center gap-2 text-sm text-app-subtle"
          role="status"
        >
          <Spinner size={16} />
          {t(m.loadingPdfPreview)}
        </div>
      }
    >
      <PdfPreviewAdapter {...props} />
    </Suspense>
  );
}
