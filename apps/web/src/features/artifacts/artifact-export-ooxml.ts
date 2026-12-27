import {
  escapeXml,
  sanitizedHtmlToMarkdown,
  stripInvalidXmlChars,
  stripLingerPreviewScriptsFromMarkdown,
} from "./artifact-export-sanitize";

export const MAX_OFFLINE_EXPORT_SOURCE_BYTES = 2 * 1024 * 1024;
export const MAX_OFFLINE_EXPORT_PARSED_BLOCKS = 4_000;

export type OfflineExportLimitCode = "SOURCE_TOO_LARGE" | "TOO_MANY_BLOCKS";

/** Deterministic error thrown when an artifact exceeds safe offline export bounds. */
export class OfflineExportLimitError extends Error {
  readonly code: OfflineExportLimitCode;

  constructor(code: OfflineExportLimitCode, message: string) {
    super(message);
    this.name = "OfflineExportLimitError";
    this.code = code;
  }
}

/** Rejects source text exceeding `maxBytes` (default 2 MiB UTF-8) before parsing. */
export function assertExportSourceWithinBounds(
  content: string,
  maxBytes: number = MAX_OFFLINE_EXPORT_SOURCE_BYTES,
): void {
  if (content.length > maxBytes) {
    throw new OfflineExportLimitError(
      "SOURCE_TOO_LARGE",
      `Artifact content exceeds offline export limit of ${maxBytes} bytes.`,
    );
  }
  const byteLength = new TextEncoder().encode(content).byteLength;
  if (byteLength > maxBytes) {
    throw new OfflineExportLimitError(
      "SOURCE_TOO_LARGE",
      `Artifact content (${byteLength} bytes) exceeds offline export limit of ${maxBytes} bytes.`,
    );
  }
}

export interface InlineRun {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly code?: boolean;
  readonly strike?: boolean;
}

export type DocumentBlock =
  | {
      readonly kind: "heading";
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly runs: readonly InlineRun[];
    }
  | {
      readonly kind: "paragraph";
      readonly runs: readonly InlineRun[];
    }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly items: readonly (readonly InlineRun[])[];
    }
  | {
      readonly kind: "blockquote";
      readonly runs: readonly InlineRun[];
    }
  | {
      readonly kind: "code";
      readonly language: string;
      readonly code: string;
    }
  | {
      readonly kind: "table";
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | {
      readonly kind: "hr";
    };

export interface OfflineSlide {
  readonly title: string;
  readonly subtitle?: string;
  readonly bullets: readonly string[];
  readonly table?: {
    readonly headers: readonly string[];
    readonly rows: readonly (readonly string[])[];
  };
  readonly isTitleSlide?: boolean;
}

const INLINE_TOKEN_RE =
  /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\n]+\*|_[^_\n]+_|\[([^\]]+)\]\(([^)]+)\))/gu;

/** Parses Markdown inline formatting into structured runs without executing HTML. */
export function parseInlineRuns(rawText: string): InlineRun[] {
  const cleaned = stripInvalidXmlChars(rawText);
  if (!cleaned) return [];
  const runs: InlineRun[] = [];
  let cursor = 0;

  for (const match of cleaned.matchAll(INLINE_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      runs.push({ text: cleaned.slice(cursor, start) });
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      runs.push({ code: true, text: token.slice(1, -1) });
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      runs.push({ bold: true, text: token.slice(2, -2) });
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      runs.push({ strike: true, text: token.slice(2, -2) });
    } else if (
      (token.startsWith("*") && token.endsWith("*")) ||
      (token.startsWith("_") && token.endsWith("_"))
    ) {
      runs.push({ italic: true, text: token.slice(1, -1) });
    } else if (match[2] !== undefined) {
      runs.push({ text: match[2] });
    } else {
      runs.push({ text: token });
    }
    cursor = start + token.length;
  }

  if (cursor < cleaned.length) {
    runs.push({ text: cleaned.slice(cursor) });
  }
  return runs.length > 0 ? runs : [{ text: cleaned }];
}

export function runsToPlainText(runs: readonly InlineRun[]): string {
  return runs.map((run) => run.text).join("");
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/u.test(trimmed);
}

/**
 * Parses clean Markdown (or HTML converted to clean Markdown) into structured
 * document blocks for offline `.docx`, `.pptx`, and `.png` exporters.
 */
export function parseDocumentBlocks(
  rawContent: string,
  sourceKind: "markdown" | "html" | "text" | "csv" = "markdown",
  options?: {
    readonly maxSourceBytes?: number;
    readonly maxBlocks?: number;
  },
): DocumentBlock[] {
  const maxSourceBytes =
    options?.maxSourceBytes ?? MAX_OFFLINE_EXPORT_SOURCE_BYTES;
  const maxBlocks = options?.maxBlocks ?? MAX_OFFLINE_EXPORT_PARSED_BLOCKS;
  assertExportSourceWithinBounds(rawContent, maxSourceBytes);

  const markdown =
    sourceKind === "html"
      ? sanitizedHtmlToMarkdown(rawContent)
      : sourceKind === "markdown"
        ? stripLingerPreviewScriptsFromMarkdown(rawContent)
        : stripInvalidXmlChars(rawContent);

  const lines = markdown
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n")
    .split("\n");
  const blocks: DocumentBlock[] = [];
  const pushBlock = (block: DocumentBlock) => {
    if (blocks.length >= maxBlocks) {
      throw new OfflineExportLimitError(
        "TOO_MANY_BLOCKS",
        `Artifact exceeds maximum offline export block limit of ${maxBlocks}.`,
      );
    }
    blocks.push(block);
  };
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    const trimmed = line.trim();

    if (!trimmed) {
      index += 1;
      continue;
    }

    // Fenced code block.
    const fenceMatch = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]*)\s*$/u.exec(trimmed);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const language = fenceMatch[2] ?? "";
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index]!.trim();
        if (
          candidate.startsWith(fenceMarker.repeat(fenceLen)) &&
          new RegExp(`^${fenceMarker}{${fenceLen},}\\s*$`, "u").test(candidate)
        ) {
          index += 1;
          break;
        }
        codeLines.push(lines[index]!);
        index += 1;
      }
      pushBlock({
        code: codeLines.join("\n"),
        kind: "code",
        language,
      });
      continue;
    }

    // Horizontal rule.
    if (/^(?:[-*_]\s*){3,}$/u.test(trimmed)) {
      pushBlock({ kind: "hr" });
      index += 1;
      continue;
    }

    // ATX Heading.
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1]!.length)) as
        | 1
        | 2
        | 3
        | 4
        | 5
        | 6;
      pushBlock({
        kind: "heading",
        level,
        runs: parseInlineRuns(headingMatch[2]!),
      });
      index += 1;
      continue;
    }

    // GFM Table.
    if (
      trimmed.includes("|") &&
      index + 1 < lines.length &&
      isTableSeparatorLine(lines[index + 1]!)
    ) {
      const headers = splitTableRow(line);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length) {
        const rowLine = lines[index]!.trim();
        if (!rowLine || !rowLine.includes("|")) break;
        const cells = splitTableRow(rowLine);
        while (cells.length < headers.length) cells.push("");
        rows.push(cells.slice(0, headers.length));
        index += 1;
      }
      pushBlock({ headers, kind: "table", rows });
      continue;
    }

    // Blockquote.
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (index < lines.length && lines[index]!.trim().startsWith(">")) {
        quoteLines.push(lines[index]!.trim().replace(/^>\s?/u, ""));
        index += 1;
      }
      pushBlock({
        kind: "blockquote",
        runs: parseInlineRuns(quoteLines.join(" ")),
      });
      continue;
    }

    // Unordered list.
    if (/^[-*+]\s+/u.test(trimmed)) {
      const items: InlineRun[][] = [];
      while (index < lines.length && /^[-*+]\s+/u.test(lines[index]!.trim())) {
        items.push(
          parseInlineRuns(lines[index]!.trim().replace(/^[-*+]\s+/u, "")),
        );
        index += 1;
      }
      pushBlock({ items, kind: "list", ordered: false });
      continue;
    }

    // Ordered list.
    if (/^\d+[.)]\s+/u.test(trimmed)) {
      const items: InlineRun[][] = [];
      while (
        index < lines.length &&
        /^\d+[.)]\s+/u.test(lines[index]!.trim())
      ) {
        items.push(
          parseInlineRuns(lines[index]!.trim().replace(/^\d+[.)]\s+/u, "")),
        );
        index += 1;
      }
      pushBlock({ items, kind: "list", ordered: true });
      continue;
    }

    // Paragraph (collect consecutive non-special lines).
    const paraLines: string[] = [trimmed];
    index += 1;
    while (index < lines.length) {
      const next = lines[index]!.trim();
      if (
        !next ||
        /^(`{3,}|~{3,})/u.test(next) ||
        /^(?:[-*_]\s*){3,}$/u.test(next) ||
        /^#{1,6}\s+/u.test(next) ||
        next.startsWith(">") ||
        /^[-*+]\s+/u.test(next) ||
        /^\d+[.)]\s+/u.test(next) ||
        (next.includes("|") &&
          index + 1 < lines.length &&
          isTableSeparatorLine(lines[index + 1]!))
      ) {
        break;
      }
      paraLines.push(next);
      index += 1;
    }
    pushBlock({
      kind: "paragraph",
      runs: parseInlineRuns(paraLines.join(" ")),
    });
  }

  return blocks;
}

// ============================================================================
// OOXML .docx Generator (100% Local Offline)
// ============================================================================

function renderDocxRunXml(run: InlineRun): string {
  const props: string[] = [];
  if (run.bold) props.push("<w:b/>");
  if (run.italic) props.push("<w:i/>");
  if (run.strike) props.push("<w:strike/>");
  if (run.code) {
    props.push(
      '<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/>',
    );
    props.push('<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>');
  }
  const rPr = props.length > 0 ? `<w:rPr>${props.join("")}</w:rPr>` : "";
  const escaped = escapeXml(run.text);
  return `<w:r>${rPr}<w:t xml:space="preserve">${escaped}</w:t></w:r>`;
}

function renderDocxRunsXml(runs: readonly InlineRun[]): string {
  if (runs.length === 0) {
    return '<w:r><w:t xml:space="preserve"></w:t></w:r>';
  }
  return runs.map(renderDocxRunXml).join("");
}

function renderDocxBlockXml(block: DocumentBlock): string {
  switch (block.kind) {
    case "heading": {
      const styleId = `Heading${Math.min(4, block.level)}`;
      return `<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>${renderDocxRunsXml(block.runs)}</w:p>`;
    }
    case "paragraph": {
      return `<w:p><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr>${renderDocxRunsXml(block.runs)}</w:p>`;
    }
    case "blockquote": {
      return `<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="94A3B8"/></w:pBdr><w:ind w:left="360"/><w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/><w:spacing w:before="100" w:after="140"/></w:pPr>${renderDocxRunsXml(block.runs)}</w:p>`;
    }
    case "code": {
      const codeLines = stripInvalidXmlChars(block.code).split("\n");
      const runs = codeLines
        .map((codeLine, idx) => {
          const br = idx > 0 ? "<w:br/>" : "";
          return `<w:r><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/><w:sz w:val="19"/></w:rPr>${br}<w:t xml:space="preserve">${escapeXml(codeLine)}</w:t></w:r>`;
        })
        .join("");
      return `<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/><w:ind w:left="240" w:right="240"/><w:spacing w:before="100" w:after="140" w:line="240" w:lineRule="auto"/></w:pPr>${runs}</w:p>`;
    }
    case "list": {
      const numId = block.ordered ? "2" : "1";
      return block.items
        .map(
          (itemRuns) =>
            `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr><w:spacing w:after="80" w:line="264" w:lineRule="auto"/></w:pPr>${renderDocxRunsXml(itemRuns)}</w:p>`,
        )
        .join("");
    }
    case "hr": {
      return `<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CBD5E1"/></w:pBdr><w:spacing w:before="140" w:after="140"/></w:pPr></w:p>`;
    }
    case "table": {
      const colCount = Math.max(1, block.headers.length);
      const colWidth = Math.max(1200, Math.floor(9000 / colCount));
      const gridCols = Array.from(
        { length: colCount },
        () => `<w:gridCol w:w="${colWidth}"/>`,
      ).join("");
      const renderRow = (cells: readonly string[], isHeader: boolean) => {
        const trPr = isHeader ? "<w:trPr><w:tblHeader/></w:trPr>" : "";
        const cellXml = cells
          .map((cell) => {
            const runs = parseInlineRuns(cell).map((run) =>
              isHeader ? { ...run, bold: true } : run,
            );
            const shd = isHeader
              ? '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>'
              : "";
            return `<w:tc><w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/>${shd}<w:tcMar><w:top w:w="80" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar></w:tcPr><w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${renderDocxRunsXml(runs)}</w:p></w:tc>`;
          })
          .join("");
        return `<w:tr>${trPr}${cellXml}</w:tr>`;
      };
      const allRows = [
        renderRow(block.headers, true),
        ...block.rows.map((row) => renderRow(row, false)),
      ].join("");
      return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/></w:tblBorders></w:tblPr><w:tblGrid>${gridCols}</w:tblGrid>${allRows}</w:tbl><w:p><w:pPr><w:spacing w:after="100"/></w:pPr></w:p>`;
    }
  }
}

const DOCX_CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>`;

const DOCX_ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOCX_DOCUMENT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
</Relationships>`;

const DOCX_STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC" w:cs="Calibri"/>
        <w:sz w:val="22"/>
        <w:color w:val="1E293B"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="240" w:after="100"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="30"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="1E293B"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="160" w:after="60"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/><w:color w:val="334155"/></w:rPr>
  </w:style>
</w:styles>`;

const DOCX_NUMBERING_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="bullet"/>
      <w:lvlText w:val="•"/>
      <w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="540" w:hanging="270"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
      <w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="540" w:hanging="270"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

/**
 * Generates a 100% local offline valid OOXML `.docx` ZIP archive preserving
 * headings, paragraphs, bold/italic/code formatting, bullet/numbered lists,
 * blockquotes, code blocks, and tables.
 */
export async function buildOfflineDocxBytes(input: {
  readonly title: string;
  readonly content: string;
  readonly sourceKind?: "markdown" | "html" | "text" | "csv";
  readonly maxSourceBytes?: number;
  readonly maxBlocks?: number;
}): Promise<Uint8Array> {
  assertExportSourceWithinBounds(input.content, input.maxSourceBytes);
  const { default: JSZip } = await import("jszip");
  const blocks = parseDocumentBlocks(
    input.content,
    input.sourceKind ?? "markdown",
    {
      maxBlocks: input.maxBlocks,
      maxSourceBytes: input.maxSourceBytes,
    },
  );
  const hasLeadingH1 =
    blocks.length > 0 &&
    blocks[0]!.kind === "heading" &&
    blocks[0]!.level === 1;
  const effectiveBlocks: DocumentBlock[] = hasLeadingH1
    ? blocks
    : [
        {
          kind: "heading",
          level: 1,
          runs: [{ text: stripInvalidXmlChars(input.title || "Document") }],
        },
        ...blocks,
      ];

  const bodyXml = effectiveBlocks.map(renderDocxBlockXml).join("");
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${bodyXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const zip = new JSZip();
  zip.file("[Content_Types].xml", DOCX_CONTENT_TYPES_XML);
  zip.file("_rels/.rels", DOCX_ROOT_RELS_XML);
  zip.file("word/document.xml", documentXml);
  zip.file("word/_rels/document.xml.rels", DOCX_DOCUMENT_RELS_XML);
  zip.file("word/styles.xml", DOCX_STYLES_XML);
  zip.file("word/numbering.xml", DOCX_NUMBERING_XML);

  return zip.generateAsync({
    compression: "DEFLATE",
    type: "uint8array",
  });
}

// ============================================================================
// OOXML .pptx Generator (100% Local Offline)
// ============================================================================

const MAX_PPTX_SLIDES = 60;
const MAX_BULLETS_PER_SLIDE = 8;

/** Splits parsed document blocks into structured presentation slides. */
export function buildSlidesFromBlocks(
  title: string,
  blocks: readonly DocumentBlock[],
): OfflineSlide[] {
  const safeTitle =
    stripInvalidXmlChars(title || "Presentation").trim() || "Presentation";
  const slides: OfflineSlide[] = [];

  let currentTitle = safeTitle;
  let currentBullets: string[] = [];
  let currentTable: OfflineSlide["table"] | undefined;

  const flushSlide = (force = false) => {
    if (!force && currentBullets.length === 0 && !currentTable) {
      return;
    }
    if (currentBullets.length === 0 && currentTable) {
      slides.push({
        bullets: [],
        table: currentTable,
        title: currentTitle,
      });
      currentTable = undefined;
      return;
    }
    if (currentBullets.length === 0) {
      slides.push({
        bullets: [],
        isTitleSlide: slides.length === 0,
        title: currentTitle,
      });
      return;
    }
    for (
      let offset = 0;
      offset < currentBullets.length;
      offset += MAX_BULLETS_PER_SLIDE
    ) {
      const slice = currentBullets.slice(
        offset,
        offset + MAX_BULLETS_PER_SLIDE,
      );
      const slideTitle =
        offset === 0 ? currentTitle : `${currentTitle} (cont.)`;
      slides.push({
        bullets: slice,
        ...(offset === 0 && currentTable ? { table: currentTable } : {}),
        title: slideTitle,
      });
    }
    currentBullets = [];
    currentTable = undefined;
  };

  for (const block of blocks) {
    if (slides.length >= MAX_PPTX_SLIDES) break;

    if (block.kind === "hr") {
      flushSlide(false);
      continue;
    }

    if (block.kind === "heading" && block.level <= 2) {
      const headingText = runsToPlainText(block.runs).trim();
      if (headingText) {
        if (currentBullets.length > 0 || currentTable || slides.length > 0) {
          flushSlide(false);
        }
        currentTitle = headingText;
        if (block.level === 1 && slides.length === 0) {
          // Wait to see if a brief subtitle/bullets follow before flushing.
          continue;
        }
      }
      continue;
    }

    if (block.kind === "heading") {
      const subheading = runsToPlainText(block.runs).trim();
      if (subheading) currentBullets.push(subheading);
      continue;
    }

    if (block.kind === "paragraph" || block.kind === "blockquote") {
      const text = runsToPlainText(block.runs).trim();
      if (text) currentBullets.push(text);
      continue;
    }

    if (block.kind === "list") {
      for (const [idx, item] of block.items.entries()) {
        const text = runsToPlainText(item).trim();
        if (!text) continue;
        currentBullets.push(block.ordered ? `${idx + 1}. ${text}` : text);
      }
      continue;
    }

    if (block.kind === "code") {
      const snippet = stripInvalidXmlChars(block.code)
        .split("\n")
        .slice(0, 6)
        .join("\n")
        .trim();
      if (snippet) currentBullets.push(snippet);
      continue;
    }

    if (block.kind === "table") {
      if (currentTable) {
        flushSlide(false);
      }
      currentTable = {
        headers: block.headers,
        rows: block.rows.slice(0, 6),
      };
    }
  }

  flushSlide(slides.length === 0);
  return slides.slice(0, MAX_PPTX_SLIDES);
}

const PPTX_ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;

const PPTX_SLIDE_MASTER_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`;

const PPTX_SLIDE_MASTER_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;

const PPTX_SLIDE_LAYOUT_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
  <p:cSld name="Blank">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`;

const PPTX_SLIDE_LAYOUT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;

const PPTX_SLIDE_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`;

const PPTX_THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="LingerX Offline">
  <a:themeElements>
    <a:clrScheme name="LingerX">
      <a:dk1><a:srgbClr val="0F172A"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="334155"/></a:dk2>
      <a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>
      <a:accent1><a:srgbClr val="2563EB"/></a:accent1>
      <a:accent2><a:srgbClr val="0D9488"/></a:accent2>
      <a:accent3><a:srgbClr val="475569"/></a:accent3>
      <a:accent4><a:srgbClr val="64748B"/></a:accent4>
      <a:accent5><a:srgbClr val="0284C7"/></a:accent5>
      <a:accent6><a:srgbClr val="16A34A"/></a:accent6>
      <a:hlink><a:srgbClr val="2563EB"/></a:hlink>
      <a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="LingerX">
      <a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="PingFang SC"/><a:cs typeface="Calibri"/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="PingFang SC"/><a:cs typeface="Calibri"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="LingerX">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;

function renderPptxSlideXml(slide: OfflineSlide, slideNumber: number): string {
  const titleText = escapeXml(slide.title);
  const bulletParagraphs = slide.bullets
    .map((bullet) => {
      const escaped = escapeXml(bullet);
      return `<a:p><a:pPr marL="228600" indent="-228600"><a:spcBef><a:spcPts val="600"/></a:spcBef><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="en-US" sz="1800"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill></a:rPr><a:t>${escaped}</a:t></a:r></a:p>`;
    })
    .join("");

  const hasBody = slide.bullets.length > 0;
  const bodyShape = hasBody
    ? `<p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="1524000"/><a:ext cx="10820400" cy="${slide.table ? "2400000" : "4600000"}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${bulletParagraphs}</p:txBody>
      </p:sp>`
    : "";

  let tableFrame = "";
  if (slide.table && slide.table.headers.length > 0) {
    const colCount = slide.table.headers.length;
    const totalWidth = 10820400;
    const colWidth = Math.floor(totalWidth / colCount);
    const tableY = hasBody ? 4050000 : 1650000;
    const gridCols = Array.from(
      { length: colCount },
      () => `<a:gridCol w="${colWidth}"/>`,
    ).join("");
    const renderRow = (cells: readonly string[], isHeader: boolean) => {
      const tcs = cells
        .map(
          (cell) =>
            `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1400"${isHeader ? ' b="1"' : ""}><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></a:rPr><a:t>${escapeXml(cell)}</a:t></a:r></a:p></a:txBody><a:tcPr>${isHeader ? '<a:solidFill><a:srgbClr val="F1F5F9"/></a:solidFill>' : ""}</a:tcPr></a:tc>`,
        )
        .join("");
      return `<a:tr h="370840">${tcs}</a:tr>`;
    };
    const rowsXml = [
      renderRow(slide.table.headers, true),
      ...slide.table.rows.map((row) => renderRow(row, false)),
    ].join("");
    tableFrame = `<p:graphicFrame>
      <p:nvGraphicFramePr><p:cNvPr id="4" name="Table"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>
      <p:xfrm><a:off x="685800" y="${tableY}"/><a:ext cx="${totalWidth}" cy="2200000"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${gridCols}</a:tblGrid>${rowsXml}</a:tbl></a:graphicData></a:graphic>
    </p:graphicFrame>`;
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="${slide.isTitleSlide ? "2400000" : "457200"}"/><a:ext cx="10820400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="${slide.isTitleSlide ? "3600" : "2800"}" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></a:rPr><a:t>${titleText}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      ${bodyShape}
      ${tableFrame}
      <p:sp>
        <p:nvSpPr><p:cNvPr id="5" name="SlideNumber"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="10800000" y="6400000"/><a:ext cx="700000" cy="300000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1100"><a:solidFill><a:srgbClr val="64748B"/></a:solidFill></a:rPr><a:t>${slideNumber}</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

/**
 * Generates a 100% local offline valid OOXML `.pptx` ZIP archive splitting
 * headings and horizontal rules into structured widescreen 16:9 slides.
 */
export async function buildOfflinePptxBytes(input: {
  readonly title: string;
  readonly content: string;
  readonly sourceKind?: "markdown" | "html" | "text" | "csv";
  readonly maxSourceBytes?: number;
  readonly maxBlocks?: number;
}): Promise<Uint8Array> {
  assertExportSourceWithinBounds(input.content, input.maxSourceBytes);
  const { default: JSZip } = await import("jszip");
  const blocks = parseDocumentBlocks(
    input.content,
    input.sourceKind ?? "markdown",
    {
      maxBlocks: input.maxBlocks,
      maxSourceBytes: input.maxSourceBytes,
    },
  );
  const slides = buildSlidesFromBlocks(input.title, blocks);

  const slideContentTypes = slides
    .map(
      (_, idx) =>
        `  <Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
    .join("\n");

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
${slideContentTypes}
</Types>`;

  const slideIdEntries = slides
    .map((_, idx) => `    <p:sldId id="${256 + idx}" r:id="rId${idx + 2}"/>`)
    .join("\n");

  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>
${slideIdEntries}
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`;

  const slideRelEntries = slides
    .map(
      (_, idx) =>
        `  <Relationship Id="rId${idx + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`,
    )
    .join("\n");

  const presentationRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
${slideRelEntries}
</Relationships>`;

  const zip = new JSZip();
  zip.file("[Content_Types].xml", contentTypesXml);
  zip.file("_rels/.rels", PPTX_ROOT_RELS_XML);
  zip.file("ppt/presentation.xml", presentationXml);
  zip.file("ppt/_rels/presentation.xml.rels", presentationRelsXml);
  zip.file("ppt/slideMasters/slideMaster1.xml", PPTX_SLIDE_MASTER_XML);
  zip.file(
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    PPTX_SLIDE_MASTER_RELS_XML,
  );
  zip.file("ppt/slideLayouts/slideLayout1.xml", PPTX_SLIDE_LAYOUT_XML);
  zip.file(
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    PPTX_SLIDE_LAYOUT_RELS_XML,
  );
  zip.file("ppt/theme/theme1.xml", PPTX_THEME_XML);

  for (let idx = 0; idx < slides.length; idx += 1) {
    const slideNumber = idx + 1;
    zip.file(
      `ppt/slides/slide${slideNumber}.xml`,
      renderPptxSlideXml(slides[idx]!, slideNumber),
    );
    zip.file(
      `ppt/slides/_rels/slide${slideNumber}.xml.rels`,
      PPTX_SLIDE_RELS_XML,
    );
  }

  return zip.generateAsync({
    compression: "DEFLATE",
    type: "uint8array",
  });
}
