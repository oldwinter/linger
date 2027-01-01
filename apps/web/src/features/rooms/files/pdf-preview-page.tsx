import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
} from "react";
import { TextLayer, type PDFDocumentProxy } from "pdfjs-dist";

import { pdfSelectionText } from "./pdf-page-text";
import { Button } from "@/components/ui/button";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { filePreviewMessages as m } from "./file-preview.messages";
import {
  computePdfPageScale,
  pdfPageGap,
  pdfViewportPadding,
  type PdfPageLayout,
  type PdfPageRange,
  type PdfPageSize,
} from "./pdf-preview-layout";

export interface PdfPageListProps {
  availableWidth: number;
  document: PDFDocumentProxy;
  initialPage: number;
  initialSettled: boolean;
  onMeasured: (
    document: PDFDocumentProxy,
    pageNumber: number,
    size: PdfPageSize,
  ) => void;
  onSettled: (document: PDFDocumentProxy, pageNumber: number) => void;
  pageLayouts: readonly PdfPageLayout[];
  renderRange: PdfPageRange;
  scale: number;
}

export function PdfPageList({
  availableWidth,
  document,
  initialPage,
  initialSettled,
  onMeasured,
  onSettled,
  pageLayouts,
  renderRange,
  scale,
}: PdfPageListProps) {
  return (
    <div
      className="flex min-h-full w-max min-w-full flex-col items-center"
      style={{ gap: pdfPageGap, padding: pdfViewportPadding }}
    >
      {pageLayouts.map((layout) => {
        const shouldRender =
          (layout.pageNumber >= renderRange.start &&
            layout.pageNumber <= renderRange.end) ||
          (!initialSettled && layout.pageNumber === initialPage);
        return (
          <div
            className="relative shrink-0 bg-white shadow-sm"
            data-pdf-page={layout.pageNumber}
            key={layout.pageNumber}
            style={{ height: layout.height, width: layout.width }}
          >
            {shouldRender ? (
              <PdfPageCanvas
                availableWidth={availableWidth}
                document={document}
                onMeasured={onMeasured}
                onSettled={onSettled}
                pageNumber={layout.pageNumber}
                scale={scale}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

interface PdfPageCanvasProps {
  availableWidth: number;
  document: PDFDocumentProxy;
  onMeasured: (
    document: PDFDocumentProxy,
    pageNumber: number,
    size: PdfPageSize,
  ) => void;
  onSettled: (document: PDFDocumentProxy, pageNumber: number) => void;
  pageNumber: number;
  scale: number;
}

const PdfPageCanvas = memo(function PdfPageCanvas({
  availableWidth,
  document,
  onMeasured,
  onSettled,
  pageNumber,
  scale,
}: PdfPageCanvasProps) {
  const t = useT();
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [textReady, setTextReady] = useState<{
    document: PDFDocumentProxy;
    key: string;
  }>();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const callbacksRef = useRef({ onMeasured, onSettled });
  const [retryCount, setRetryCount] = useState(0);
  const [pageFailure, setPageFailure] = useState<{
    document: PDFDocumentProxy;
    key: string;
    message: string;
  }>();

  const renderKey = `${availableWidth}:${scale}:${retryCount}`;
  const pageError =
    pageFailure &&
    pageFailure.document === document &&
    pageFailure.key === renderKey
      ? pageFailure.message
      : undefined;

  useLayoutEffect(() => {
    callbacksRef.current = { onMeasured, onSettled };
  }, [onMeasured, onSettled]);

  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    let textLayer: TextLayer | undefined;
    const layerHost = textLayerRef.current;
    layerHost?.replaceChildren();
    let renderTask: { cancel: () => void; promise: Promise<void> } | undefined;
    void document
      .getPage(pageNumber)
      .then(async (page) => {
        if (!active) return;
        const natural = page.getViewport({ scale: 1 });
        callbacksRef.current.onMeasured(document, pageNumber, {
          width: natural.width,
          height: natural.height,
        });
        const effectiveScale = computePdfPageScale(
          natural.width,
          availableWidth,
          scale,
        );
        const viewport = page.getViewport({ scale: effectiveScale });
        const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
        // Transparent context avoids flashing opaque black while pdfjs renders asynchronously.
        const context = canvas.getContext("2d");
        if (!context) throw new Error(translate(m.canvasUnavailable));
        canvas.width = Math.floor(viewport.width * pixelRatio);
        canvas.height = Math.floor(viewport.height * pixelRatio);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        renderTask = page.render({
          canvas,
          canvasContext: context,
          transform:
            pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0],
          viewport,
        });
        await renderTask.promise;
        if (!active) return;
        const host = textLayerRef.current;
        if (!host) return;
        // Words are a layer on the picture. A page that has none, or a text
        // pass that fails, still leaves the picture.
        try {
          host.style.setProperty("--scale-factor", String(viewport.scale));
          const content = await page.getTextContent();
          if (!active) return;
          host.replaceChildren();
          const layer = new TextLayer({
            container: host,
            textContentSource: content,
            viewport,
          });
          textLayer = layer;
          await layer.render();
          if (!active) return;
          const end = window.document.createElement("div");
          end.className = "endOfContent";
          host.append(end);
          setTextReady(
            layer.textContentItemsStr.some((item) => item.trim() !== "")
              ? { document, key: renderKey }
              : undefined,
          );
        } catch {
          if (active) {
            host.replaceChildren();
            setTextReady(undefined);
          }
        }
      })
      .then(() => {
        if (active) {
          callbacksRef.current.onSettled(document, pageNumber);
        }
      })
      .catch((renderError: unknown) => {
        if (
          !active ||
          (renderError instanceof Error &&
            renderError.name === "RenderingCancelledException")
        ) {
          return;
        }
        const message =
          renderError instanceof Error
            ? translate(m.pdfPageFailedDetail, { detail: renderError.message })
            : translate(m.pdfPageFailed);
        setPageFailure({ document, key: renderKey, message });
        callbacksRef.current.onSettled(document, pageNumber);
      });
    return () => {
      active = false;
      renderTask?.cancel();
      textLayer?.cancel();
      layerHost?.replaceChildren();
    };
  }, [availableWidth, document, pageNumber, renderKey, scale]);

  useEffect(() => {
    const host = textLayerRef.current;
    if (!host) return;
    const startSelecting = (event: MouseEvent) => {
      if (event.button !== 0) return;
      host.classList.add("selecting");
    };
    const endSelecting = () => host.classList.remove("selecting");
    host.addEventListener("mousedown", startSelecting);
    window.addEventListener("mouseup", endSelecting);
    return () => {
      host.removeEventListener("mousedown", startSelecting);
      window.removeEventListener("mouseup", endSelecting);
    };
  }, []);

  function copyPageWords(event: ClipboardEvent<HTMLDivElement>) {
    const text = pdfSelectionText(
      event.currentTarget,
      window.document.getSelection(),
    );
    if (!text) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text);
  }

  const selectable =
    !pageError &&
    textReady?.document === document &&
    textReady.key === renderKey;
  return (
    <div className="relative h-full w-full">
      <canvas
        aria-hidden={selectable || undefined}
        aria-label={selectable ? undefined : t(m.pdfPage, { page: pageNumber })}
        className={pageError ? "hidden" : "block"}
        ref={canvasRef}
      />
      <div
        className="pdf-text-layer"
        onCopy={copyPageWords}
        ref={textLayerRef}
        hidden={!!pageError}
      />
      {pageError ? (
        <div className="flex h-full w-full overflow-auto p-3" role="alert">
          <div className="my-auto flex w-full flex-col items-center gap-2 text-center">
            <p className="max-w-sm text-sm text-app-danger">{pageError}</p>
            <Button
              onClick={() => setRetryCount((count) => count + 1)}
              size="compact"
              tone="ghost"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
});
