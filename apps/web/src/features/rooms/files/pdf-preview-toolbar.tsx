import { useState } from "react";
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ZoomInAreaIcon,
  ZoomOutAreaIcon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { filePreviewMessages as m } from "./file-preview.messages";
import { maxPdfScale, minPdfScale, pdfScaleStep } from "./pdf-preview-layout";

export interface PdfPreviewToolbarProps {
  numPages?: number;
  onChangePage: (next: number) => void;
  onChangeScale: (next: number) => void;
  pageNumber: number;
  scale: number;
}

export function PdfPreviewToolbar({
  numPages,
  onChangePage,
  onChangeScale,
  pageNumber,
  scale,
}: PdfPreviewToolbarProps) {
  const t = useT();
  const [pageInput, setPageInput] = useState<string | null>(null);
  function changePage(next: number) {
    setPageInput(null);
    onChangePage(next);
  }
  const changeScale = onChangeScale;
  function commitPageInput() {
    if (pageInput === null || !numPages) {
      setPageInput(null);
      return;
    }
    const parsed = Number.parseInt(pageInput.trim(), 10);
    setPageInput(null);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.min(numPages, Math.max(1, parsed));
    if (clamped !== pageNumber) changePage(clamped);
  }

  const displayedPageInput = pageInput ?? String(pageNumber);
  const zoomPercent = Math.round(scale * 100);
  const atDefaultZoom = Math.abs(scale - 1) < 0.001;

  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center justify-center gap-1 bg-app-surface px-2 py-1">
      <Button
        aria-label={t(m.previousPdfPage)}
        disabled={!numPages || pageNumber <= 1}
        onClick={() => changePage(Math.max(1, pageNumber - 1))}
        size="icon"
        tone="ghost"
      >
        <Icon icon={ArrowLeft01Icon} />
      </Button>
      {numPages ? (
        <form
          className="flex items-center gap-1 text-xs text-app-muted"
          onSubmit={(event) => {
            event.preventDefault();
            commitPageInput();
          }}
        >
          <span className="sr-only">
            {t(m.pdfPageOfTotal, {
              page: pageNumber,
              total: numPages,
            })}
          </span>
          <span>{t(m.pdfPageLabel)}</span>
          <input
            aria-label={t(m.pdfPageNumber)}
            className="h-8 w-12 rounded-md border border-app-border bg-app-surface px-1.5 text-center text-xs tabular-nums text-app-ink outline-none transition-colors hover:border-app-border-strong focus:border-app-ink focus:ring-2 focus:ring-app-focus"
            inputMode="numeric"
            onBlur={commitPageInput}
            onChange={(event) => setPageInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setPageInput(null);
                event.currentTarget.blur();
              }
            }}
            type="text"
            value={displayedPageInput}
          />
          <span className="whitespace-nowrap">
            {t(m.pdfPageOf, { total: numPages })}
          </span>
        </form>
      ) : (
        <span className="min-w-24 text-center text-xs text-app-muted">
          {t(m.pdfLoading)}
        </span>
      )}
      <Button
        aria-label={t(m.nextPdfPage)}
        disabled={!numPages || pageNumber >= numPages}
        onClick={() =>
          changePage(Math.min(numPages ?? pageNumber, pageNumber + 1))
        }
        size="icon"
        tone="ghost"
      >
        <Icon icon={ArrowRight01Icon} />
      </Button>
      <span className="mx-1 h-5 w-px bg-app-border" />
      <Button
        aria-label={t(m.zoomPdfOut)}
        disabled={scale <= minPdfScale}
        onClick={() => changeScale(Math.max(minPdfScale, scale - pdfScaleStep))}
        size="icon"
        tone="ghost"
      >
        <Icon icon={ZoomOutAreaIcon} />
      </Button>
      <span
        aria-label={t(m.pdfZoomLevel)}
        className="min-w-11 text-center text-xs tabular-nums text-app-muted"
      >
        {zoomPercent}%
      </span>
      <Button
        aria-label={t(m.zoomPdfIn)}
        disabled={scale >= maxPdfScale}
        onClick={() => changeScale(Math.min(maxPdfScale, scale + pdfScaleStep))}
        size="icon"
        tone="ghost"
      >
        <Icon icon={ZoomInAreaIcon} />
      </Button>
      <Button
        data-voice-risk="confirm"
        disabled={atDefaultZoom}
        onClick={() => changeScale(1)}
        size="compact"
        title={t(m.resetPdfZoom)}
        tone="ghost"
      >
        {t(m.fitWidth)}
      </Button>
    </div>
  );
}
