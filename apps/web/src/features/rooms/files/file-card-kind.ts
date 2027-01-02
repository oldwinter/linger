import { officePreviewMediaTypes } from "./office-preview-file-metadata";
import {
  archiveExtensions,
  audioExtensions,
  classifyMediaType,
  codeExtensions,
  htmlExtensions,
  imageExtensions,
  markdownExtensions,
  pdfExtensions,
  powerpointExtensions,
  realFileExtension,
  scriptExtensions,
  spreadsheetExtensions,
  syntheticExtensions,
  textExtensions,
  videoExtensions,
  wordExtensions,
  type ArtifactFileKind,
  type FileCardKind,
} from "./artifact-file-kind";

export type { FileCardKind };

/**
 * Resolves the 12-kind visual card taxonomy for chat file attachment cards
 * (`MessageFileItem` + `FileCoverArt`), strictly using real dot extensions and
 * authoritative media types so extensionless names like `key` or `md` stay generic.
 */
export function resolveFileCardKind(
  filename: string,
  mediaType?: string,
  explicitKind?: ArtifactFileKind,
): FileCardKind {
  const realExt = realFileExtension(filename);
  if (realExt && !syntheticExtensions.has(realExt)) {
    if (pdfExtensions.has(realExt)) return "pdf";
    if (wordExtensions.has(realExt)) return "word";
    if (spreadsheetExtensions.has(realExt)) return "spreadsheet";
    if (powerpointExtensions.has(realExt)) return "presentation";
    if (markdownExtensions.has(realExt) || textExtensions.has(realExt)) {
      return "markdown";
    }
    if (htmlExtensions.has(realExt)) return "html";
    if (archiveExtensions.has(realExt)) return "archive";
    if (videoExtensions.has(realExt)) return "video";
    if (imageExtensions.has(realExt)) return "image";
    if (audioExtensions.has(realExt)) return "audio";
    if (scriptExtensions.has(realExt)) return "generic";
    if (codeExtensions.has(realExt)) return "code";
  }

  const fromMedia = classifyMediaType(mediaType)?.card;
  if (fromMedia) return fromMedia;

  if (explicitKind) {
    if (explicitKind === "document" || explicitKind === "workflow") {
      return "generic";
    }
    return explicitKind;
  }

  return "generic";
}

const extensionBadgeAliases: Record<string, string> = {
  command: "CMD",
  gzip: "GZ",
  htm: "HTML",
  javascript: "JS",
  jpeg: "JPG",
  markdown: "MD",
  mermaid: "MMD",
  numbers: "NUM",
  pages: "DOC",
  plain_text: "TXT",
  python: "PY",
  shell: "SH",
  swift: "SWFT",
  typescript: "TS",
};

/**
 * Returns a crisp uppercase extension badge (1-4 chars) for the miniature
 * carrier artwork on chat file cards.
 */
export function resolveFileExtensionBadge(
  filename: string,
  cardKind: FileCardKind,
  mediaType?: string,
): string {
  const trimmed = filename.trim().replace(/\.+$/u, "");
  if (/\.tar\.(gz|bz2|xz)$/i.test(trimmed)) return "TAR";

  const realExt = realFileExtension(trimmed);
  if (realExt && !syntheticExtensions.has(realExt)) {
    const alias = extensionBadgeAliases[realExt];
    if (alias) return alias;
    if (/^[a-z0-9]{1,4}$/u.test(realExt)) return realExt.toUpperCase();
    const cleaned = realExt.replace(/[^a-z0-9]/gu, "");
    if (cleaned) return cleaned.slice(0, 4).toUpperCase();
  }

  const normalized = mediaType?.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  switch (cardKind) {
    case "pdf":
      return "PDF";
    case "word":
      return normalized === "application/msword" ? "DOC" : "DOCX";
    case "spreadsheet":
      if (normalized === "text/csv") return "CSV";
      if (normalized === "text/tab-separated-values") return "TSV";
      if (normalized === officePreviewMediaTypes.xls) return "XLS";
      return "XLSX";
    case "presentation":
      if (normalized === "application/vnd.apple.keynote") return "KEY";
      if (normalized === "application/vnd.ms-powerpoint") return "PPT";
      return "PPTX";
    case "markdown":
      return normalized === "text/plain" ? "TXT" : "MD";
    case "code":
      if (normalized === "application/json") return "JSON";
      if (normalized === "application/xml" || normalized === "text/xml") {
        return "XML";
      }
      if (normalized.includes("yaml")) return "YAML";
      if (normalized.includes("javascript")) return "JS";
      if (normalized === "text/css") return "CSS";
      return "CODE";
    case "html":
      return "HTML";
    case "archive":
      if (normalized === "application/x-tar") return "TAR";
      if (normalized === "application/gzip") return "GZ";
      return "ZIP";
    case "video":
      if (normalized === "video/mp4") return "MP4";
      if (normalized === "video/quicktime") return "MOV";
      if (normalized === "video/webm") return "WEBM";
      return "VID";
    case "image":
      if (normalized === "image/svg+xml") return "SVG";
      if (normalized === "image/png") return "PNG";
      if (normalized === "image/jpeg") return "JPG";
      if (normalized === "image/webp") return "WEBP";
      return "IMG";
    case "audio":
      if (normalized === "audio/mpeg") return "MP3";
      if (normalized === "audio/mp4" || normalized === "audio/x-m4a") {
        return "M4A";
      }
      if (normalized === "audio/wav" || normalized === "audio/x-wav") {
        return "WAV";
      }
      if (normalized === "audio/opus") return "OPUS";
      if (normalized === "audio/ogg") return "OGG";
      if (normalized === "audio/flac" || normalized === "audio/x-flac") {
        return "FLAC";
      }
      if (normalized === "audio/aac") return "AAC";
      return "AUD";
    case "generic":
      return "FILE";
  }
}
