import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTranslation } from "@/i18n/use-translation";

import type { WorldRadioResolvedGlobeTheme, WorldRadioStation } from "./types";
import { worldRadioMessages as m } from "./world-radio.messages";
import { worldRadioUxMessages as wrUx } from "./world-radio-ux.messages";
import {
  exportPostcardPngBlob,
  postcardFilename,
  renderWorldRadioPostcard,
  type WorldRadioPostcardFormat,
} from "./world-radio-postcard";

export interface WorldRadioPostcardModalProps {
  readonly station: WorldRadioStation;
  readonly theme: WorldRadioResolvedGlobeTheme;
  readonly exploredCountriesCount: number;
  readonly icyTitle?: string | null;
  readonly weatherLabel?: string | null;
  readonly onClose: () => void;
}

export function WorldRadioPostcardModal({
  exploredCountriesCount,
  icyTitle,
  onClose,
  station,
  theme,
  weatherLabel,
}: WorldRadioPostcardModalProps) {
  const { language, t } = useTranslation();
  const [format, setFormat] = useState<WorldRadioPostcardFormat>("landscape");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mountedRef = useRef(true);
  const renderSeqRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);
  const revokeTimersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    const revokeTimers = revokeTimersRef.current;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      for (const id of revokeTimers) {
        window.clearTimeout(id);
      }
      revokeTimers.clear();
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    const seq = ++renderSeqRef.current;
    const targetCanvas =
      typeof document !== "undefined" ? document.createElement("canvas") : null;
    const renderSurface = targetCanvas ?? canvas;

    void renderWorldRadioPostcard(renderSurface, {
      station,
      theme,
      format,
      exploredCountriesCount,
      icyTitle,
      weatherLabel,
      locale: language,
    })
      .then(() => {
        if (cancelled || !mountedRef.current || seq !== renderSeqRef.current) {
          return;
        }
        if (targetCanvas && renderSurface === targetCanvas) {
          canvas.width = targetCanvas.width;
          canvas.height = targetCanvas.height;
          const ctx = canvas.getContext("2d");
          if (ctx && targetCanvas.width > 0 && targetCanvas.height > 0) {
            ctx.drawImage(targetCanvas, 0, 0);
          }
        }
      })
      .catch(() => {
        // Ignore stale or unsupported canvas render failures in headless contexts.
      });

    return () => {
      cancelled = true;
      if (targetCanvas) {
        targetCanvas.width = 0;
        targetCanvas.height = 0;
      }
      if (!mountedRef.current) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [
    exploredCountriesCount,
    format,
    icyTitle,
    language,
    station,
    theme,
    weatherLabel,
  ]);

  async function handleExport(action: "copy" | "download") {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setExportError(null);
    try {
      const blob = await exportPostcardPngBlob({
        station,
        theme,
        format,
        exploredCountriesCount,
        icyTitle,
        weatherLabel,
        locale: language,
      });
      if (!mountedRef.current) return;
      if (!blob) {
        if (action === "copy") {
          setExportError(t(wrUx.postcardCopyFailed));
        }
        return;
      }
      if (action === "download") {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = postcardFilename(station, format);
        anchor.click();
        const timerId = window.setTimeout(() => {
          revokeTimersRef.current.delete(timerId);
          URL.revokeObjectURL(url);
        }, 1_000);
        revokeTimersRef.current.add(timerId);
        return;
      }
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.write === "function" &&
        typeof ClipboardItem === "function"
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": blob }),
        ]);
        if (!mountedRef.current) return;
        setCopied(true);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => {
          copiedTimerRef.current = null;
          if (mountedRef.current) {
            setCopied(false);
          }
        }, 2_200);
      } else {
        setExportError(t(wrUx.postcardCopyUnsupported));
      }
    } catch {
      if (mountedRef.current && action === "copy") {
        setCopied(false);
        setExportError(t(wrUx.postcardCopyFailed));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  return (
    <ModalDialog
      description={t(m.postcardSubtitle)}
      onClose={onClose}
      size="lg"
      title={t(m.postcardTitle)}
    >
      <div className="px-5 py-4 wr-postcard-modal">
        <div className="wr-postcard-controls">
          <div
            className="wr-segmented"
            role="radiogroup"
            aria-label={t(m.postcardFormatLabel)}
          >
            <button
              aria-checked={format === "landscape"}
              className="wr-segmented-btn"
              data-active={format === "landscape"}
              onClick={() => {
                setExportError(null);
                setFormat("landscape");
              }}
              role="radio"
              type="button"
            >
              {t(m.postcardLandscape)}
            </button>
            <button
              aria-checked={format === "portrait"}
              className="wr-segmented-btn"
              data-active={format === "portrait"}
              onClick={() => {
                setExportError(null);
                setFormat("portrait");
              }}
              role="radio"
              type="button"
            >
              {t(m.postcardPortrait)}
            </button>
          </div>
          <span className="wr-mono-meta">
            {format === "landscape"
              ? "1200\u00d7630 \u00b7 2\u00d7 PNG"
              : "1080\u00d71350 \u00b7 2\u00d7 PNG"}
          </span>
        </div>

        <div className="wr-postcard-preview-frame" data-format={format}>
          <canvas
            aria-label={t(m.postcardPreviewLabel, { city: station.city })}
            className="wr-postcard-canvas"
            ref={canvasRef}
          />
        </div>

        {exportError ? (
          <div data-testid="postcard-export-error">
            <FormFeedback tone="danger">{exportError}</FormFeedback>
          </div>
        ) : null}

        <div className="wr-postcard-actions">
          <Button
            disabled={busy}
            onClick={() => void handleExport("copy")}
            size="compact"
            tone="secondary"
          >
            <Icon
              icon={copied ? CheckmarkCircle02Icon : Copy01Icon}
              size={14}
            />
            <span>{copied ? t(m.postcardCopied) : t(m.postcardCopy)}</span>
          </Button>
          <Button
            disabled={busy}
            onClick={() => void handleExport("download")}
            size="compact"
            tone="primary"
          >
            <Icon icon={Download01Icon} size={14} />
            <span>{t(m.postcardDownload)}</span>
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
