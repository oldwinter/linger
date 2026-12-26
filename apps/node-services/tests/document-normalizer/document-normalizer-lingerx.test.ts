import { readFile } from "node:fs/promises";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";

import { listSafeZipFiles } from "../../src/document-normalizer/document-archive-extract.js";
import { extractMailMarkdown } from "../../src/document-normalizer/document-mail-extract.js";
import {
  canonicalizeMarkdown,
  normalizeDocumentContent,
} from "../../src/document-normalizer/document-normalizer-core.js";
import {
  DocumentNormalizationError,
  PDF_MEDIA_TYPE,
  SVG_MEDIA_TYPE,
  WorkerDocumentNormalizer,
  ZIP_MEDIA_TYPE,
} from "../../src/document-normalizer/document-normalizer.js";
import {
  decodeXmlEntities,
  extractSpreadsheetMarkdown,
} from "../../src/document-normalizer/document-office-extract.js";
import { extractPdfMarkdown } from "../../src/document-normalizer/document-pdf-extract.js";
import {
  codeFenceLanguage,
  resolveDocumentSourceKind,
} from "../../src/document-normalizer/document-source-kind.js";
import { svgToMarkdown } from "../../src/document-normalizer/document-svg-extract.js";
import {
  encodeRawPixelsAsPng,
  recognizeImageViaLocalOcrDetailed,
  resetLocalOcrFallbackTestHooks,
  setLocalOcrFallbackTestHooks,
} from "../../src/document-normalizer/local-ocr-fallback.js";

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);
const localFixturesDir = new URL(
  "./fixtures/local-documents/",
  import.meta.url,
);

const tempDirs: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  resetLocalOcrFallbackTestHooks();
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface CustomZipEntry {
  readonly nameBytes: Uint8Array;
  readonly data: Uint8Array;
  readonly rawCompressedPayload?: Uint8Array;
  readonly compressionMethod?: number;
  readonly localCompressionMethod?: number;
  readonly flags?: number;
  readonly declaredUncompressed?: number;
  readonly declaredCompressed?: number;
  readonly versionMadeBy?: number;
  readonly externalAttrs?: number;
  readonly extra?: Uint8Array;
  readonly overrideLocalOffset?: number;
}

function buildCustomZip(entries: CustomZipEntry[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const method = entry.compressionMethod ?? 0;
    const localMethod = entry.localCompressionMethod ?? method;
    const flags = entry.flags ?? 0;
    const extra = entry.extra ? Buffer.from(entry.extra) : Buffer.alloc(0);
    const compressed =
      entry.rawCompressedPayload !== undefined
        ? Buffer.from(entry.rawCompressedPayload)
        : method === 8
          ? deflateRawSync(entry.data)
          : Buffer.from(entry.data);
    const uncompressedSize =
      entry.declaredUncompressed ?? entry.data.byteLength;
    const compressedSize = entry.declaredCompressed ?? compressed.byteLength;
    const crc = crc32(entry.data);

    const entryLocalOffset = entry.overrideLocalOffset ?? localOffset;
    if (entry.overrideLocalOffset === undefined) {
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(flags, 6);
      lh.writeUInt16LE(localMethod, 8);
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(compressedSize, 18);
      lh.writeUInt32LE(uncompressedSize, 22);
      lh.writeUInt16LE(entry.nameBytes.byteLength, 26);
      lh.writeUInt16LE(extra.byteLength, 28);
      localParts.push(lh, Buffer.from(entry.nameBytes), extra, compressed);
      localOffset +=
        lh.byteLength +
        entry.nameBytes.byteLength +
        extra.byteLength +
        compressed.byteLength;
    }

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compressedSize, 20);
    ch.writeUInt32LE(uncompressedSize, 24);
    ch.writeUInt16LE(entry.nameBytes.byteLength, 28);
    ch.writeUInt16LE(extra.byteLength, 30);
    ch.writeUInt32LE(entry.externalAttrs ?? 0, 38);
    ch.writeUInt32LE(entryLocalOffset, 42);
    centralParts.push(ch, Buffer.from(entry.nameBytes), extra);
  }

  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.byteLength, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

function buildInfoZipUnicodeExtra(
  rawName: Uint8Array,
  unicodeName: string,
): Uint8Array {
  const utf8 = Buffer.from(unicodeName, "utf8");
  const fieldLen = 1 + 4 + utf8.byteLength;
  const buf = Buffer.alloc(4 + fieldLen);
  buf.writeUInt16LE(0x7075, 0);
  buf.writeUInt16LE(fieldLen, 2);
  buf[4] = 1; // version
  buf.writeUInt32LE(crc32(rawName), 5);
  utf8.copy(buf, 9);
  return buf;
}

function buildSparseTextWithImagePdf(
  nativeText: string,
  width: number,
  height: number,
): Uint8Array {
  const rgbPixels = Buffer.alloc(width * height * 3, 200);
  const escapedText = nativeText.replace(/[\\()]/gu, "\\$&");
  const contentStream = [
    `q ${width} 0 0 ${height} 10 10 cm /Im0 Do Q`,
    `BT /F1 10 Tf 10 10 Td (${escapedText}) Tj ET`,
  ].join("\n");

  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 6 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(contentStream)} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    `6 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgbPixels.length} >>\nstream\n`,
  ];

  const header = Buffer.from("%PDF-1.4\n", "ascii");
  const parts: Buffer[] = [header];
  const offsets: number[] = [0];
  let offset = header.length;

  for (let i = 0; i < 5; i += 1) {
    offsets.push(offset);
    const buf = Buffer.from(objects[i]!, "ascii");
    parts.push(buf);
    offset += buf.length;
  }

  offsets.push(offset);
  const prefix = Buffer.from(objects[5]!, "ascii");
  const suffix = Buffer.from("\nendstream\nendobj\n", "ascii");
  parts.push(prefix, rgbPixels, suffix);
  offset += prefix.length + rgbPixels.length + suffix.length;

  const xrefOffset = offset;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref + trailer, "ascii"));
  return Buffer.concat(parts);
}

function buildTwoPageScannedPdf(): Uint8Array {
  const rgbPixels = Buffer.alloc(4 * 4 * 3, 180);
  const contentStream = "q 100 0 0 100 10 10 cm /Im0 Do Q";

  const header = Buffer.from("%PDF-1.4\n", "ascii");
  const parts: Buffer[] = [header];
  const offsets: number[] = [0];
  let offset = header.length;

  const textObjs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im0 6 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im0 6 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(contentStream)} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
  ];
  for (const obj of textObjs) {
    offsets.push(offset);
    const buf = Buffer.from(obj, "ascii");
    parts.push(buf);
    offset += buf.length;
  }

  offsets.push(offset);
  const imgPrefix = Buffer.from(
    `6 0 obj\n<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgbPixels.length} >>\nstream\n`,
    "ascii",
  );
  const imgSuffix = Buffer.from("\nendstream\nendobj\n", "ascii");
  parts.push(imgPrefix, rgbPixels, imgSuffix);
  offset += imgPrefix.length + rgbPixels.length + imgSuffix.length;

  const xrefOffset = offset;
  let xref = `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref + trailer, "ascii"));
  return Buffer.concat(parts);
}

describe("Dimension A: ZIP archive hardening", () => {
  it("rejects spoofed-header ZIP bombs via bounded native inflate without allocating the bomb", async () => {
    const bombData = Buffer.alloc(25 * 1024 * 1024, 0x41);
    const compressed = deflateRawSync(bombData);
    const zip = buildCustomZip([
      {
        nameBytes: Buffer.from("bomb.txt"),
        data: bombData,
        compressionMethod: 8,
        declaredUncompressed: compressed.byteLength,
      },
    ]);

    const beforeBytes = process.memoryUsage().arrayBuffers;
    await expect(listSafeZipFiles(zip)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });
    const deltaBytes = process.memoryUsage().arrayBuffers - beforeBytes;
    expect(deltaBytes).toBeLessThan(4 * 1024 * 1024);
  });

  it("rejects overlapping local ZIP entries and zero-compressed-size deflate bombs", async () => {
    const overlapping = buildCustomZip([
      {
        nameBytes: Buffer.from("a.txt"),
        data: Buffer.from("hello world"),
        compressionMethod: 8,
      },
      {
        nameBytes: Buffer.from("b.txt"),
        data: Buffer.from("hello world"),
        compressionMethod: 8,
        overrideLocalOffset: 0,
      },
    ]);
    await expect(listSafeZipFiles(overlapping)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });

    const zeroCompressedDeflate = buildCustomZip([
      {
        nameBytes: Buffer.from("zero.txt"),
        data: Buffer.from("abc"),
        rawCompressedPayload: Buffer.alloc(0),
        compressionMethod: 8,
        declaredCompressed: 0,
        declaredUncompressed: 1024,
      },
    ]);
    await expect(listSafeZipFiles(zeroCompressedDeflate)).rejects.toMatchObject(
      {
        code: "DOCUMENT_SOURCE_INVALID",
      },
    );
  });

  it.each([
    ["Windows backslash drive path", "C:\\Windows\\win.ini"],
    ["Windows forward-slash drive path", "C:/Windows/win.ini"],
    ["NUL byte in path", "notes\u0000.md"],
    ["traversal directory entry", "../../evil/"],
    ["traversal skipped metadata file", "../../.DS_Store"],
    ["traversal macOS fork path", "../__MACOSX/secret.txt"],
  ])("rejects unsafe ZIP path (%s)", async (_label, unsafeName) => {
    const zip = buildCustomZip([
      { nameBytes: Buffer.from(unsafeName), data: Buffer.from("secret") },
      { nameBytes: Buffer.from("safe.md"), data: Buffer.from("# Safe") },
    ]);
    await expect(listSafeZipFiles(zip)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });
  });

  it("rejects Unix symlinks in strict mode and safely skips them in user ZIP extraction", async () => {
    const symlinkZip = buildCustomZip([
      {
        nameBytes: Buffer.from("link.txt"),
        data: Buffer.from("/etc/passwd"),
        versionMadeBy: (3 << 8) | 20,
        externalAttrs: (0o120777 << 16) >>> 0,
      },
      {
        nameBytes: Buffer.from("notes.md"),
        data: Buffer.from("# Real notes"),
      },
    ]);

    await expect(listSafeZipFiles(symlinkZip)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_INVALID",
    });

    const markdown = decode(
      await normalizeDocumentContent({
        filename: "bundle.zip",
        mediaType: ZIP_MEDIA_TYPE,
        source: symlinkZip,
      }),
    );
    expect(markdown).toBe("## notes.md\n\n# Real notes\n");
    expect(markdown).not.toContain("/etc/passwd");
  });

  it("decodes GBK/GB18030 Chinese ZIP filenames without mojibake or duplicate-FFFD collision", async () => {
    // GBK bytes for "\u62a5\u544a.md" and "\u6d4b\u8bd5.md"
    const gbkReport = Uint8Array.from([
      0xb1, 0xa8, 0xb8, 0xe6, 0x2e, 0x6d, 0x64,
    ]);
    const gbkTest = Uint8Array.from([0xb2, 0xe2, 0xca, 0xd4, 0x2e, 0x6d, 0x64]);
    const zip = buildCustomZip([
      { nameBytes: gbkReport, data: Buffer.from("Report body") },
      { nameBytes: gbkTest, data: Buffer.from("Test body") },
    ]);

    const markdown = decode(
      await normalizeDocumentContent({
        filename: "archive.zip",
        mediaType: ZIP_MEDIA_TYPE,
        source: zip,
      }),
    );
    expect(markdown).toContain("## \u62a5\u544a.md\n\nReport body");
    expect(markdown).toContain("## \u6d4b\u8bd5.md\n\nTest body");
    expect(markdown).not.toContain("\uFFFD");

    // Info-ZIP Unicode Path Extra Field (0x7075) overrides legacy bytes when CRC matches
    const legacyAscii = Buffer.from("fallback.md");
    const unicodeZip = buildCustomZip([
      {
        nameBytes: legacyAscii,
        data: Buffer.from("Unicode extra body"),
        extra: buildInfoZipUnicodeExtra(legacyAscii, "\u6587\u6863.md"),
      },
    ]);
    const unicodeMd = decode(
      await normalizeDocumentContent({
        filename: "unicode.zip",
        mediaType: ZIP_MEDIA_TYPE,
        source: unicodeZip,
      }),
    );
    expect(unicodeMd).toBe("## \u6587\u6863.md\n\nUnicode extra body\n");
  });

  it("isolates a single corrupt or unsupported-method entry in a user ZIP without losing healthy files", async () => {
    const mixedZip = buildCustomZip([
      { nameBytes: Buffer.from("good.md"), data: Buffer.from("# Healthy doc") },
      {
        nameBytes: Buffer.from("corrupt.txt"),
        data: Buffer.from("broken"),
        rawCompressedPayload: Buffer.from([0xff, 0xff, 0xff, 0xff]),
        compressionMethod: 8,
      },
      {
        nameBytes: Buffer.from("deflate64.txt"),
        data: Buffer.from("unsupported method"),
        compressionMethod: 9,
      },
    ]);

    const markdown = decode(
      await normalizeDocumentContent({
        filename: "mixed.zip",
        mediaType: ZIP_MEDIA_TYPE,
        source: mixedZip,
      }),
    );
    expect(markdown).toBe("## good.md\n\n# Healthy doc\n");

    // When all entries fail decompression, the ZIP still fails as invalid.
    const allCorrupt = buildCustomZip([
      {
        nameBytes: Buffer.from("only-bad.txt"),
        data: Buffer.from("broken"),
        rawCompressedPayload: Buffer.from([0xff, 0xff, 0xff, 0xff]),
        compressionMethod: 8,
      },
    ]);
    await expect(
      normalizeDocumentContent({
        filename: "broken.zip",
        mediaType: ZIP_MEDIA_TYPE,
        source: allCorrupt,
      }),
    ).rejects.toMatchObject({ code: "DOCUMENT_SOURCE_INVALID" });
  });
});

describe("Dimension A: Mail extraction hardening", () => {
  it("falls back to text/plain when HTML body extraction fails on deep nesting", async () => {
    const nestedHtml = `<html><body>${"<div>".repeat(600)}Deep thread${"</div>".repeat(600)}</body></html>`;
    const eml = Buffer.from(
      [
        "MIME-Version: 1.0",
        "Subject: Forwarded thread",
        "From: Alice <alice@example.test>",
        'Content-Type: multipart/alternative; boundary="alt-1"',
        "",
        "--alt-1",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Readable plain text fallback body.",
        "--alt-1",
        "Content-Type: text/html; charset=utf-8",
        "",
        nestedHtml,
        "--alt-1--",
        "",
      ].join("\r\n"),
    );

    const markdown = await extractMailMarkdown(eml);
    expect(markdown).toContain("# Forwarded thread");
    expect(markdown).toContain("Readable plain text fallback body.");
  });

  it("sanitizes CRLF injection in From headers and discards large attachments without buffering", async () => {
    const bigAttachment = Buffer.alloc(10 * 1024 * 1024, 0x42).toString(
      "base64",
    );
    const eml = Buffer.from(
      [
        "MIME-Version: 1.0",
        "Subject: =?GBK?Q?=C4=E3=BA=C3?=",
        "From: =?UTF-8?B?QWxpY2UNCkluamVjdGVk?= <alice@example.test>",
        'Content-Type: multipart/mixed; boundary="mix-1"',
        "",
        "--mix-1",
        "Content-Type: text/plain; charset=gb2312",
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x20, 0x4f, 0x4b]).toString(
          "base64",
        ),
        "--mix-1",
        "Content-Type: application/octet-stream",
        'Content-Disposition: attachment; filename="huge.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        bigAttachment,
        "--mix-1--",
        "",
      ].join("\r\n"),
    );

    const markdown = await extractMailMarkdown(eml);
    expect(markdown).toContain("# \u4f60\u597d");
    expect(markdown).toContain("\u4f60\u597d OK");
    const fromLine = markdown
      .split("\n")
      .find((line) => line.startsWith("From:"));
    expect(fromLine).toBeDefined();
    expect(fromLine).not.toContain("\r");
    expect(markdown).not.toContain("\nInjected");
  });
});

describe("Dimension B: SVG, XML entity, and XLSX hardening", () => {
  it("strips script/style/metadata/comments, preserves CDATA and multiline tspan, ignores self-closing tags, and sanitizes CR filename", () => {
    const svg = [
      "<svg xmlns='http://www.w3.org/2000/svg'>",
      '<script>const x = "<text>EXPLOIT</text>";</script>',
      "<style>/* <text>CSS_INJECT</text> */</style>",
      "<metadata><title>META_TITLE</title></metadata>",
      "<!-- <text>SECRET_DRAFT</text> -->",
      '<text x="0" /><text><![CDATA[a < b & c > d]]></text>',
      '<text><tspan x="0" dy="0">Line 1</tspan><tspan x="0" dy="1.2em">Line 2</tspan></text>',
      "<text>Price: <tspan>$42</tspan></text>",
      "</svg>",
    ].join("");

    const markdown = svgToMarkdown(svg, "chart\r\n## Injected.svg");
    expect(markdown.startsWith("# chart ## Injected.svg\n\n")).toBe(true);
    expect(markdown).not.toContain("EXPLOIT");
    expect(markdown).not.toContain("CSS_INJECT");
    expect(markdown).not.toContain("META_TITLE");
    expect(markdown).not.toContain("SECRET_DRAFT");
    expect(markdown).toContain("a < b & c > d");
    expect(markdown).toContain("Line 1\nLine 2");
    expect(markdown).toContain("Price: $42");
  });

  it("safely decodes XML entities without crashing, leaking NUL/surrogates, or double-decoding", () => {
    expect(decodeXmlEntities("&#9999999;ok")).toBe("ok");
    expect(decodeXmlEntities("&#x110000;ok")).toBe("ok");
    expect(decodeXmlEntities("hi&#xD800;there")).toBe("hithere");
    expect(decodeXmlEntities("hi&#0;there")).toBe("hithere");
    expect(decodeXmlEntities("&#38;lt;script&#38;gt;")).toBe("&lt;script&gt;");
    expect(decodeXmlEntities("&#x1F600; &amp; &quot;ok&quot;")).toBe(
      '\u{1F600} & "ok"',
    );
  });

  it("handles sparse inflated XLSX !ref and enforces cumulative workbook cell limits across sheets", async () => {
    const sparseWb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["Name", "Value"],
      ["Alice", 42],
    ]);
    ws["!ref"] = "A1:Z10000";
    XLSX.utils.book_append_sheet(sparseWb, ws, "Sparse");
    const sparseBuf = XLSX.write(sparseWb, {
      type: "buffer",
      bookType: "xlsx",
    });

    const sparseMd = await extractSpreadsheetMarkdown(sparseBuf);
    expect(sparseMd).toContain("## Sparse");
    expect(sparseMd).toContain("| Alice | 42 |");

    const multiWb = XLSX.utils.book_new();
    for (let s = 0; s < 3; s += 1) {
      const rows = Array.from({ length: 4000 }, (_, r) =>
        Array.from({ length: 10 }, (_, c) => `s${s}r${r}c${c}`),
      );
      XLSX.utils.book_append_sheet(
        multiWb,
        XLSX.utils.aoa_to_sheet(rows),
        `Sheet${s}`,
      );
    }
    const multiBuf = XLSX.write(multiWb, { type: "buffer", bookType: "xlsx" });
    await expect(extractSpreadsheetMarkdown(multiBuf)).rejects.toMatchObject({
      code: "DOCUMENT_SOURCE_TOO_LARGE",
    });
  });
});

describe("Dimension C: Scanned PDF async OCR & pixel encoder bounds", () => {
  it("resolves async pdfjs image XObjects on the real scan-en.pdf fixture when local OCR is configured", async () => {
    let seenPngHeader = "";
    let calls = 0;
    setLocalOcrFallbackTestHooks({
      recognizer: async (bytes, mime) => {
        calls += 1;
        seenPngHeader = Buffer.from(bytes.subarray(0, 4)).toString("hex");
        expect(mime).toBe("image/png");
        return "Recognized scan-en.pdf page text";
      },
    });

    const scanPdf = await readFile(new URL("scan-en.pdf", localFixturesDir));
    const text = await extractPdfMarkdown(scanPdf);
    expect(calls).toBe(1);
    expect(seenPngHeader).toBe("89504e47");
    expect(text).toBe("Recognized scan-en.pdf page text");
  });

  it("runs local OCR fallback for scanned PDF pages that only have sparse page-number text", async () => {
    let calls = 0;
    setLocalOcrFallbackTestHooks({
      recognizer: async () => {
        calls += 1;
        return "Invoice #2026-001 Total: $880.00";
      },
    });

    const pdfBytes = buildSparseTextWithImagePdf("1", 80, 80);
    const text = await extractPdfMarkdown(pdfBytes);
    expect(calls).toBe(1);
    expect(text).toContain("Invoice #2026-001 Total: $880.00");
  });

  it("honors AbortSignal in extractPdfMarkdown and recognizeImageViaLocalOcrDetailed", async () => {
    const controller = new AbortController();
    controller.abort();
    const scanPdf = await readFile(new URL("scan-en.pdf", localFixturesDir));
    let calls = 0;
    setLocalOcrFallbackTestHooks({
      recognizer: async () => {
        calls += 1;
        return "should not run";
      },
    });

    await expect(
      extractPdfMarkdown(scanPdf, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "DOCUMENT_NORMALIZATION_UNAVAILABLE",
    });
    expect(calls).toBe(0);

    // Also verify AbortSignal aborts an in-flight local OCR HTTP request
    let receivedRequest = false;
    const srv = http.createServer((_req, _res) => {
      receivedRequest = true;
      // Intentionally hold open until aborted.
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp");
    const dir = await mkdtemp(path.join(tmpdir(), "linger-ocr-abort-"));
    tempDirs.push(dir);
    const gwPath = path.join(dir, "gateway.json");
    await writeFile(
      gwPath,
      JSON.stringify({ url: `http://127.0.0.1:${addr.port}`, token: "tok" }),
      "utf8",
    );
    setLocalOcrFallbackTestHooks({ gatewayFile: gwPath });

    const reqAbort = new AbortController();
    const samplePng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PzWvWQAAAABJRU5ErkJggg==",
      "base64",
    );
    setTimeout(() => reqAbort.abort(), 30);
    const outcome = await recognizeImageViaLocalOcrDetailed(samplePng, {
      mimeType: "image/png",
      timeoutMs: 10_000,
      signal: reqAbort.signal,
    });
    expect(receivedRequest).toBe(true);
    expect(outcome).toEqual({ status: "unavailable", text: null });
  });

  it("rejects with DOCUMENT_NORMALIZATION_UNAVAILABLE when aborted mid-flight during real scan-en.pdf HTTP OCR", async () => {
    const scanPdf = await readFile(new URL("scan-en.pdf", localFixturesDir));
    const abortController = new AbortController();
    let sawOcrRequest = false;
    const srv = http.createServer((_req, _res) => {
      sawOcrRequest = true;
      // Abort deterministically once the hanging OCR request is in flight.
      abortController.abort();
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp");

    const dir = await mkdtemp(path.join(tmpdir(), "linger-pdf-ocr-abort-"));
    tempDirs.push(dir);
    const gwPath = path.join(dir, "gateway.json");
    await writeFile(
      gwPath,
      JSON.stringify({ url: `http://127.0.0.1:${addr.port}`, token: "tok" }),
      "utf8",
    );
    setLocalOcrFallbackTestHooks({ gatewayFile: gwPath });

    const error = await extractPdfMarkdown(scanPdf, {
      ocrBudgetMs: 10_000,
      signal: abortController.signal,
    }).catch((err: unknown) => err);

    expect(sawOcrRequest).toBe(true);
    expect(error).toBeInstanceOf(DocumentNormalizationError);
    expect(error).toMatchObject({
      code: "DOCUMENT_NORMALIZATION_UNAVAILABLE",
    });
  });

  it("rejects instead of returning partial text when aborted during OCR on a multi-page scanned PDF", async () => {
    const twoPagePdf = buildTwoPageScannedPdf();
    const abortController = new AbortController();
    let ocrCalls = 0;
    setLocalOcrFallbackTestHooks({
      recognizer: async () => {
        ocrCalls += 1;
        abortController.abort();
        return "Partial page 1 text that must not resolve after abort";
      },
    });

    await expect(
      extractPdfMarkdown(twoPagePdf, {
        ocrBudgetMs: 10_000,
        signal: abortController.signal,
      }),
    ).rejects.toMatchObject({
      code: "DOCUMENT_NORMALIZATION_UNAVAILABLE",
    });
    expect(ocrCalls).toBe(1);
  });

  it("rejects short pixel buffers and subarray views in encodeRawPixelsAsPng without throwing or leaking OOB bytes", () => {
    expect(encodeRawPixelsAsPng(10, 10, 3, new Uint8Array(10))).toBeNull();
    expect(encodeRawPixelsAsPng(10, 10, 2, new Uint8Array(10))).toBeNull();

    const backing = Buffer.alloc(1000, 0x5a);
    const shortSlice = backing.subarray(0, 10);
    expect(encodeRawPixelsAsPng(10, 10, 3, shortSlice)).toBeNull();
    expect(encodeRawPixelsAsPng(10, 10, 2, shortSlice)).toBeNull();
  });
});

describe("Dimension D: Core, source kind, and worker isolation hardening", () => {
  it("parses CR-only CSV/TSV files into separate rows and strips NUL/lone surrogates in canonical Markdown", async () => {
    const csvOut = decode(
      await normalizeDocumentContent({
        filename: "mac.csv",
        mediaType: "text/csv",
        source: encode("name,score\rAlice,95\rBob,88\r"),
      }),
    );
    expect(csvOut).toBe(
      "| name | score |\n| --- | --- |\n| Alice | 95 |\n| Bob | 88 |\n",
    );

    const svgNulOut = await normalizeDocumentContent({
      filename: "clean.svg",
      mediaType: SVG_MEDIA_TYPE,
      source: encode("<svg><text>Hello&#0;\u{1F600}\u{20000}</text></svg>"),
    });
    expect(svgNulOut.includes(0)).toBe(false);
    expect(decode(svgNulOut)).toBe("# clean.svg\n\nHello\u{1F600}\u{20000}\n");

    const sanitized = decode(
      canonicalizeMarkdown("A\u0000B\uD800C\u{1F600}\u{20000}D"),
    );
    expect(sanitized).toBe("ABC\u{1F600}\u{20000}D\n");
  });

  it("fixes extensionless codeFenceLanguage fallback, trailing spaces in filenames, and application/x-pdf alias", () => {
    expect(codeFenceLanguage("script")).toBe("text");
    expect(codeFenceLanguage(undefined)).toBe("text");
    expect(
      resolveDocumentSourceKind({
        filename: "report.pdf ",
        mediaType: "application/octet-stream",
      }),
    ).toBe("pdf");
    expect(
      resolveDocumentSourceKind({
        filename: "attachment",
        mediaType: "application/x-pdf",
      }),
    ).toBe("pdf");
  });

  it("cleans up real workers cleanly across rapid aborts without unhandled errors or stuck slots", async () => {
    const normalizer = new WorkerDocumentNormalizer();
    const scanPdf = await readFile(new URL("scan-en.pdf", localFixturesDir));
    const nativePdf = await readFile(
      new URL("native-en.pdf", localFixturesDir),
    );

    const c1 = new AbortController();
    const p1 = normalizer.normalizeDocument(
      { filename: "a.pdf", mediaType: PDF_MEDIA_TYPE, source: scanPdf },
      c1.signal,
    );
    c1.abort();
    await expect(p1).rejects.toMatchObject({
      code: "DOCUMENT_NORMALIZATION_UNAVAILABLE",
    });

    const out = decode(
      await normalizer.normalizeDocument({
        filename: "b.pdf",
        mediaType: PDF_MEDIA_TYPE,
        source: nativePdf,
      }),
    );
    expect(out).toContain("Aurora");
  });
});
