import { showToast } from "@/components/ui/toast-store";
import { translate } from "@/i18n/language";

import { infographicMessages as m } from "./infographic-lingerx.messages";
import { sanitizeInfographicSvg } from "./infographic-preview-adapter";
import type { InfographicSurfaceTheme } from "./infographic-preview-protocol";

const THEME_SOLID_BACKGROUNDS: Readonly<
  Record<InfographicSurfaceTheme, string>
> = {
  black: "#111111",
  dark: "#121316",
  light: "#ffffff",
};

const DEFAULT_EXPORT_WIDTH = 760;
const DEFAULT_EXPORT_HEIGHT = 480;
const MAX_RASTER_DIMENSION = 4_096;

/**
 * Resolves a solid opaque canvas background matching the active Light, Town
 * Dark, or Pure Black OLED surface so dark or light infographic text never
 * disappears against a transparent PNG background.
 */
export function resolveInfographicExportBackground(
  theme: InfographicSurfaceTheme,
): string {
  return THEME_SOLID_BACKGROUNDS[theme];
}

function parseSvgDimensions(svgElement: SVGSVGElement): {
  height: number;
  width: number;
} {
  const viewBox = svgElement.getAttribute("viewBox");
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (
      parts.length === 4 &&
      parts.every((value) => Number.isFinite(value)) &&
      parts[2]! > 0 &&
      parts[3]! > 0
    ) {
      return { height: parts[3]!, width: parts[2]! };
    }
  }
  const attrWidth = Number.parseFloat(svgElement.getAttribute("width") ?? "");
  const attrHeight = Number.parseFloat(svgElement.getAttribute("height") ?? "");
  if (
    Number.isFinite(attrWidth) &&
    attrWidth > 0 &&
    Number.isFinite(attrHeight) &&
    attrHeight > 0
  ) {
    return { height: attrHeight, width: attrWidth };
  }
  return { height: DEFAULT_EXPORT_HEIGHT, width: DEFAULT_EXPORT_WIDTH };
}

/**
 * Produces a valid standalone, sanitized vector SVG string with explicit
 * `xmlns`, `viewBox`, `width`, `height`, zero scripts, and zero external links.
 */
export function createStandaloneInfographicSvg(svgMarkup: string): string {
  const sanitized = sanitizeInfographicSvg(svgMarkup);
  const parsed = new DOMParser().parseFromString(sanitized, "text/html");
  const svg = parsed.querySelector("svg");
  if (!svg) {
    throw new Error(translate(m.exportFailed));
  }
  const { width, height } = parseSvgDimensions(svg);
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  svg.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
  if (!svg.getAttribute("viewBox")) {
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  svg.setAttribute("width", String(Math.round(width)));
  svg.setAttribute("height", String(Math.round(height)));

  return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(svg)}`;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

export function downloadInfographicSvg(
  svgMarkup: string,
  filename = "infographic.svg",
): void {
  const standalone = createStandaloneInfographicSvg(svgMarkup);
  const blob = new Blob([standalone], { type: "image/svg+xml;charset=utf-8" });
  triggerBlobDownload(blob, filename);
}

/**
 * Rasterizes the sanitized SVG onto a 2x DPR canvas with a solid theme-matched
 * background fill and exports a PNG Blob 100% locally.
 */
export async function rasterizeInfographicPngBlob(
  svgMarkup: string,
  theme: InfographicSurfaceTheme,
  scale = 2,
): Promise<Blob> {
  const standalone = createStandaloneInfographicSvg(svgMarkup);
  const parsed = new DOMParser().parseFromString(standalone, "text/html");
  const svg = parsed.querySelector("svg");
  if (!svg) {
    throw new Error(translate(m.exportFailed));
  }
  const { width, height } = parseSvgDimensions(svg);
  const clampedScale = Math.min(
    scale,
    MAX_RASTER_DIMENSION / Math.max(width, 1),
    MAX_RASTER_DIMENSION / Math.max(height, 1),
  );
  const targetWidth = Math.max(1, Math.round(width * clampedScale));
  const targetHeight = Math.max(1, Math.round(height * clampedScale));

  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(standalone)}`;
  const image = await loadDataImage(svgDataUrl);

  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error(translate(m.exportFailed));
  }

  // Paint solid surface fill matching active Light / Town Dark / Pure Black OLED.
  ctx.fillStyle = resolveInfographicExportBackground(theme);
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(image, 0, 0, targetWidth, targetHeight);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error(translate(m.exportFailed)));
      }
    }, "image/png");
  });
}

function loadDataImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(translate(m.exportFailed)));
    img.src = dataUrl;
  });
}

export function downloadInfographicPngBlob(
  blob: Blob,
  filename = "infographic@2x.png",
): void {
  triggerBlobDownload(blob, filename);
}

export interface CopyOrDownloadPngParams {
  readonly onCopied?: () => void;
  readonly onError?: () => void;
  readonly onFallbackDownloaded?: () => void;
  readonly signal?: AbortSignal;
  readonly svg: string;
  readonly theme: InfographicSurfaceTheme;
}

/**
 * Copies a 2x PNG to the clipboard while preserving Safari/WebKit synchronous
 * user activation: constructs the PNG Blob Promise and invokes
 * `navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })])`
 * synchronously inside `onClick` BEFORE any `await`. Automatically falls back
 * to downloading `infographic@2x.png` with a restrained Toast when clipboard
 * image writes are unavailable (e.g. non-HTTPS) or rejected.
 */
export function copyOrDownloadInfographicPng({
  onCopied,
  onError,
  onFallbackDownloaded,
  signal,
  svg,
  theme,
}: CopyOrDownloadPngParams): void {
  if (signal?.aborted) return;
  const pngBlobPromise = rasterizeInfographicPngBlob(svg, theme, 2);
  // Clipboard permission can stay pending longer than image decoding.
  // Observe an early rejection now, keeping the original promise for fallback.
  void pngBlobPromise.catch(() => {});

  const fallbackDownload = () => {
    void pngBlobPromise.then(
      (blob) => {
        if (signal?.aborted) return;
        downloadInfographicPngBlob(blob, "infographic@2x.png");
        showToast({
          message: translate(m.downloadedPngFallback),
          tone: "neutral",
        });
        onFallbackDownloaded?.();
      },
      () => {
        if (signal?.aborted) return;
        showToast({
          message: translate(m.exportFailed),
          tone: "danger",
        });
        onError?.();
      },
    );
  };

  if (
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    typeof ClipboardItem !== "undefined"
  ) {
    try {
      const clipboardItem = new ClipboardItem({ "image/png": pngBlobPromise });
      void navigator.clipboard.write([clipboardItem]).then(
        () => {
          if (signal?.aborted) return;
          showToast({
            message: translate(m.copiedPng),
            tone: "success",
          });
          onCopied?.();
        },
        () => {
          fallbackDownload();
        },
      );
      return;
    } catch {
      // ClipboardItem rejected Promise constructor or clipboard blocked synchronously.
    }
  }

  fallbackDownload();
}
