import type { SupportedFileType } from "officeparser";
// @ts-expect-error word-extractor does not ship TypeScript declarations.
import WordExtractorModule from "word-extractor";

import {
  archiveLimits,
  hasZipSignature,
  listSafeZipFiles,
} from "./document-archive-extract.js";

export { hasZipSignature };

import { DocumentNormalizationError } from "./document-normalizer.js";
import {
  decodeXmlEntitiesSafe,
  MAX_WORKBOOK_TOTAL_CELLS,
  resolveEffectiveSheetRange,
} from "./document-normalizer-lingerx.js";

interface WordExtractorInstance {
  extract(input: Buffer): Promise<{ getBody(): string }>;
}

interface WordExtractorConstructor {
  new (): WordExtractorInstance;
}

const WordExtractor = WordExtractorModule as WordExtractorConstructor;

const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function hasOleSignature(source: Uint8Array): boolean {
  return (
    source.byteLength >= OLE_SIGNATURE.length &&
    OLE_SIGNATURE.every((byte, index) => source[index] === byte)
  );
}

export async function extractDocText(source: Uint8Array): Promise<string> {
  if (!hasOleSignature(source)) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
  try {
    const document = await new WordExtractor().extract(Buffer.from(source));
    return document.getBody();
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}

export function decodeXmlEntities(value: string): string {
  return decodeXmlEntitiesSafe(value);
}

export function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\r\n?|\n/gu, " ").replace(/[\\`*_[\]|~]/gu, "\\$&");
}

export async function extractOfficeMarkdown(
  source: Uint8Array,
  kind: SupportedFileType,
): Promise<string> {
  if (kind !== "html") await listSafeZipFiles(source);
  try {
    const { parseOffice } = await import("officeparser");
    const ast = await parseOffice(Buffer.from(source), {
      fileType: kind,
      allowRemoteAssets: false,
      ocr: false,
      extractAttachments: false,
      decompressionLimits: {
        maxUncompressedBytes: archiveLimits.maxUncompressedBytes,
        maxZipEntries: archiveLimits.maxEntries,
        maxTableCells: 100_000,
        maxXmlElements: 200_000,
      },
      onWarning: () => {},
    });
    if (ast.warnings.some((issue) => String(issue.code).includes("LIMIT"))) {
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
    }
    ast.metadata = {};
    return (
      await ast.to("md", {
        generateIds: kind !== "html",
        includeImages: "none",
        mdConfig: { dialect: "github", fallbackToHtml: false },
      })
    ).value;
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}

export async function extractSpreadsheetMarkdown(
  source: Uint8Array,
): Promise<string> {
  await listSafeZipFiles(source);
  try {
    const XLSX = await import("xlsx");
    const workbook = XLSX.read(source, { type: "array", cellNF: true });
    let remainingCells = MAX_WORKBOOK_TOTAL_CELLS;
    return workbook.SheetNames.map((name) => {
      const sheet = workbook.Sheets[name]!;
      const effective = resolveEffectiveSheetRange(
        sheet,
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        remainingCells,
      );
      if (!effective) return "";
      if (
        !Number.isSafeInteger(effective.cellCount) ||
        effective.cellCount < 0 ||
        effective.cellCount > remainingCells
      ) {
        throw new DocumentNormalizationError("DOCUMENT_SOURCE_TOO_LARGE");
      }
      remainingCells -= effective.cellCount;
      const rows = XLSX.utils.sheet_to_json<string[]>(sheet, {
        header: 1,
        range: effective.range,
        raw: false,
        defval: "",
        blankrows: false,
      });
      if (!rows.length) return "";
      let width = 0;
      for (const row of rows) {
        if (row.length > width) width = row.length;
      }
      const lines = rows.map(
        (row) =>
          `| ${Array.from({ length: width }, (_, i) =>
            escapeMarkdownTableCell(String(row[i] ?? "")),
          ).join(" | ")} |`,
      );
      lines.splice(
        1,
        0,
        `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
      );
      return `## ${name.replace(/[\r\n]/g, " ")}\n\n${lines.join("\n")}`;
    })
      .filter(Boolean)
      .join("\n\n");
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}
