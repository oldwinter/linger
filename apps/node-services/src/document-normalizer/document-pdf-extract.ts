import { fileURLToPath } from "node:url";

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

import {
  DocumentNormalizationError,
  MAX_DOCUMENT_PAGES,
} from "./document-normalizer.js";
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

export async function extractPdfMarkdown(source: Uint8Array): Promise<string> {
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
    if (document.numPages > MAX_DOCUMENT_PAGES) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
    }
    const pages: string[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      try {
        const content = await page.getTextContent();
        const native = content.items
          .flatMap((item) =>
            "str" in item ? [item.str, item.hasEOL ? "\n" : " "] : [],
          )
          .join("")
          .replace(/ +\n/g, "\n")
          .trim();
        if (native) {
          pages.push(native);
        } else if (isLocalOcrFallbackConfigured()) {
          const ocrText = await extractPdfPageOcrFallback(page);
          pages.push(ocrText);
        } else {
          pages.push("");
        }
      } finally {
        page.cleanup();
      }
    }
    return pages.join("\n\n");
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  } finally {
    await loading.destroy().catch(() => undefined);
  }
}

const MAX_OCR_IMAGES_PER_PDF_PAGE = 4;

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
    get(name: string): unknown;
  };
  readonly commonObjs: {
    has(name: string): boolean;
    get(name: string): unknown;
  };
}

function resolvePdfImageObject(
  page: PdfPageLike,
  name: string,
): PdfImageObjectLike | null {
  try {
    if (page.objs.has(name)) {
      return page.objs.get(name) as PdfImageObjectLike;
    }
    if (page.commonObjs.has(name)) {
      return page.commonObjs.get(name) as PdfImageObjectLike;
    }
  } catch {
    return null;
  }
  return null;
}

async function extractPdfPageOcrFallback(page: PdfPageLike): Promise<string> {
  try {
    const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const opList = await page.getOperatorList();
    const seen = new Set<string>();
    const snippets: string[] = [];

    for (let i = 0; i < opList.fnArray.length; i++) {
      if (snippets.length >= MAX_OCR_IMAGES_PER_PDF_PAGE) break;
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
        imageObj = resolvePdfImageObject(page, objName);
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

      const text = await recognizeImageViaLocalOcr(pngBytes, {
        mimeType: "image/png",
      });
      if (text) {
        snippets.push(text);
      }
    }

    return snippets.join("\n\n").trim();
  } catch {
    return "";
  }
}
