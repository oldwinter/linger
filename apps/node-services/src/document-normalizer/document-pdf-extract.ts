import { fileURLToPath } from "node:url";

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

import {
  DocumentNormalizationError,
  MAX_DOCUMENT_PAGES,
} from "./document-normalizer.js";
import {
  isSubstantiveRasterImage,
  mergePdfNativeAndOcrText,
  resolvePdfImageObjectAsync,
  shouldRunSparseTextPdfOcr,
} from "./document-normalizer-lingerx.js";
import {
  encodeRawPixelsAsPng,
  isLocalOcrFallbackConfigured,
  recognizeImageViaLocalOcr,
} from "./local-ocr-fallback.js";

const PDFJS_MODULE_URL = import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs");

// pdfjs-dist rejects factory base paths unless they end with a forward slash,
// while its Node loader passes `${baseUrl}${filename}` directly to fs.readFile.
export function pdfjsFactoryDirectoryUrl(directoryPath: string): string {
  const normalized = directoryPath.replaceAll("\\", "/");
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

function resolvePdfjsAssetDirectory(relativeDirectory: string): string {
  return pdfjsFactoryDirectoryUrl(
    fileURLToPath(new URL(relativeDirectory, PDFJS_MODULE_URL)),
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DocumentNormalizationError("DOCUMENT_NORMALIZATION_UNAVAILABLE");
  }
}

export async function extractPdfMarkdown(
  source: Uint8Array,
  options?: { readonly ocrBudgetMs?: number; readonly signal?: AbortSignal },
): Promise<string> {
  const signal = options?.signal;
  throwIfAborted(signal);
  if (!Buffer.from(source.subarray(0, 1024)).includes(Buffer.from("%PDF-"))) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  const loading = getDocument({
    data: Uint8Array.from(source),
    cMapPacked: true,
    cMapUrl: resolvePdfjsAssetDirectory("../../cmaps/"),
    standardFontDataUrl: resolvePdfjsAssetDirectory("../../standard_fonts/"),
    wasmUrl: resolvePdfjsAssetDirectory("../../wasm/"),
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: true,
  });
  try {
    const document = await loading.promise;
    throwIfAborted(signal);
    if (document.numPages > MAX_DOCUMENT_PAGES) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
    }
    const ocrConfigured = isLocalOcrFallbackConfigured();
    const ocrBudgetMs = Math.max(
      0,
      options?.ocrBudgetMs ?? MAX_PDF_DOCUMENT_OCR_BUDGET_MS,
    );
    const ocrDeadlineMs = ocrConfigured ? Date.now() + ocrBudgetMs : 0;
    const pages: string[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      throwIfAborted(signal);
      const page = await document.getPage(number);
      try {
        throwIfAborted(signal);
        const content = await page.getTextContent();
        throwIfAborted(signal);
        const native = content.items
          .flatMap((item) =>
            "str" in item ? [item.str, item.hasEOL ? "\n" : " "] : [],
          )
          .join("")
          .replace(/ +\n/g, "\n")
          .trim();
        if (
          ocrConfigured &&
          shouldRunSparseTextPdfOcr(native) &&
          Date.now() < ocrDeadlineMs
        ) {
          const ocrText = await extractPdfPageOcrFallback(
            page,
            ocrDeadlineMs,
            native.length > 0,
            signal,
          );
          throwIfAborted(signal);
          pages.push(mergePdfNativeAndOcrText(native, ocrText));
        } else {
          pages.push(native);
        }
      } finally {
        page.cleanup();
      }
    }
    throwIfAborted(signal);
    return pages.join("\n\n");
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throwIfAborted(signal);
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  } finally {
    await loading.destroy().catch(() => undefined);
  }
}

const MAX_OCR_IMAGES_PER_PDF_PAGE = 4;
const MAX_PDF_DOCUMENT_OCR_BUDGET_MS = 45_000;
const MAX_SINGLE_PDF_IMAGE_OCR_TIMEOUT_MS = 20_000;

interface PdfImageObjectLike {
  readonly width?: number;
  readonly height?: number;
  readonly kind?: number;
  readonly data?: Uint8Array | Uint8ClampedArray;
}

interface PdfPageLike {
  getOperatorList(): Promise<{
    readonly fnArray: readonly number[];
    readonly argsArray: readonly unknown[];
  }>;
  readonly objs: {
    has(name: string): boolean;
    get(name: string, callback?: (data: unknown) => void): unknown;
  };
  readonly commonObjs: {
    has(name: string): boolean;
    get(name: string, callback?: (data: unknown) => void): unknown;
  };
}

async function extractPdfPageOcrFallback(
  page: PdfPageLike,
  ocrDeadlineMs: number,
  hasNativeText: boolean,
  signal?: AbortSignal,
): Promise<string> {
  try {
    throwIfAborted(signal);
    const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const opList = await page.getOperatorList();
    throwIfAborted(signal);
    const seen = new Set<string>();
    const snippets: string[] = [];
    let attempts = 0;

    for (let i = 0; i < opList.fnArray.length; i++) {
      throwIfAborted(signal);
      if (attempts >= MAX_OCR_IMAGES_PER_PDF_PAGE) break;
      const remainingMs = ocrDeadlineMs - Date.now();
      if (remainingMs <= 0) break;
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];
      let imageObj: PdfImageObjectLike | null = null;

      if (
        (fn === OPS.paintImageXObject || fn === OPS.paintImageXObjectRepeat) &&
        Array.isArray(args) &&
        typeof args[0] === "string"
      ) {
        const objName = args[0];
        if (seen.has(objName)) continue;
        seen.add(objName);
        imageObj = await resolvePdfImageObjectAsync<PdfImageObjectLike>(
          page,
          objName,
          remainingMs,
          signal,
        );
        throwIfAborted(signal);
      } else if (
        fn === OPS.paintInlineImageXObject &&
        Array.isArray(args) &&
        args[0] &&
        typeof args[0] === "object"
      ) {
        imageObj = args[0] as PdfImageObjectLike;
      }

      if (
        !imageObj ||
        typeof imageObj.width !== "number" ||
        typeof imageObj.height !== "number" ||
        !isSubstantiveRasterImage(
          imageObj.width,
          imageObj.height,
          hasNativeText,
        ) ||
        !(
          imageObj.data instanceof Uint8Array ||
          imageObj.data instanceof Uint8ClampedArray
        )
      ) {
        continue;
      }

      const pngBytes = encodeRawPixelsAsPng(
        imageObj.width,
        imageObj.height,
        imageObj.kind,
        imageObj.data,
      );
      if (!pngBytes) continue;

      throwIfAborted(signal);
      const ocrRemainingMs = ocrDeadlineMs - Date.now();
      if (ocrRemainingMs <= 0) break;
      attempts += 1;
      const text = await recognizeImageViaLocalOcr(pngBytes, {
        mimeType: "image/png",
        timeoutMs: Math.min(
          MAX_SINGLE_PDF_IMAGE_OCR_TIMEOUT_MS,
          ocrRemainingMs,
        ),
        ...(signal ? { signal } : {}),
      });
      throwIfAborted(signal);
      if (text) {
        snippets.push(text);
      }
    }

    throwIfAborted(signal);
    return snippets.join("\n\n").trim();
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throwIfAborted(signal);
    return "";
  }
}
