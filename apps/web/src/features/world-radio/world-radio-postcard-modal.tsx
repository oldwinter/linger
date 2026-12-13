import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTranslation } from "@/i18n/use-translation";

import type { WorldRadioResolvedGlobeTheme, WorldRadioStation } from "./types";
import { worldRadioMessages as m } from "./world-radio.messages";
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
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    void renderWorldRadioPostcard(canvas, {
      station,
      theme,
      format,
      exploredCountriesCount,
      icyTitle,
      weatherLabel,
      locale: language,
    }).catch(() => {});
    return () => {
      active = false;
      if (!active && canvas) {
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

  async function handleCopy() {
    setBusy(true);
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
      if (
        blob &&
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.write === "function" &&
        typeof ClipboardItem === "function"
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": blob }),
        ]);
        setCopied(true);
        setTimeout(() => setCopied(false), 2_200);
      }
    } catch {
      // Clipboard image write may be denied in insecure contexts.
    } finally {
      setBusy(false);
    }
  }

  async function handleDownload() {
    setBusy(true);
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
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = postcardFilename(station, format);
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } finally {
      setBusy(false);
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
              onClick={() => setFormat("landscape")}
              role="radio"
              type="button"
            >
              {t(m.postcardLandscape)}
            </button>
            <button
              aria-checked={format === "portrait"}
              className="wr-segmented-btn"
              data-active={format === "portrait"}
              onClick={() => setFormat("portrait")}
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

        <div className="wr-postcard-actions">
          <Button
            disabled={busy}
            onClick={() => void handleCopy()}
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
            onClick={() => void handleDownload()}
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
