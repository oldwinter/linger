import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";

import { listSafeZipFiles } from "../../src/document-normalizer/document-archive-extract.js";
import { normalizeDocumentContent } from "../../src/document-normalizer/document-normalizer-core.js";
import {
  extractSvgTextBlocks,
  isUnixSymlinkZipEntry,
  MAX_WORKBOOK_TOTAL_CELLS,
  resolveEffectiveSheetRange,
} from "../../src/document-normalizer/document-normalizer-lingerx.js";
import {
  DocumentNormalizationError,
  ZIP_MEDIA_TYPE,
} from "../../src/document-normalizer/document-normalizer.js";
import { extractSpreadsheetMarkdown } from "../../src/document-normalizer/document-office-extract.js";
import { svgToMarkdown } from "../../src/document-normalizer/document-svg-extract.js";

const decode = (value: Uint8Array): string => new TextDecoder().decode(value);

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

interface StoredZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
  readonly versionMadeBy?: number;
  readonly externalAttrs?: number;
}

function buildStoredZip(entries: readonly StoredZipEntry[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const payload = Buffer.from(entry.data);
    const crc = crc32(payload);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(payload.byteLength, 18);
    lh.writeUInt32LE(payload.byteLength, 22);
    lh.writeUInt16LE(nameBytes.byteLength, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBytes, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(payload.byteLength, 20);
    ch.writeUInt32LE(payload.byteLength, 24);
    ch.writeUInt16LE(nameBytes.byteLength, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt32LE(entry.externalAttrs ?? 0, 38);
    ch.writeUInt32LE(localOffset, 42);
    centralParts.push(ch, nameBytes);

    localOffset += lh.byteLength + nameBytes.byteLength + payload.byteLength;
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

describe("macOS and UNIX ZIP symlink detection", () => {
  it("recognizes POSIX symlinks for both UNIX (hostOs=3) and OS X/Darwin (hostOs=19)", () => {
    const unixVersion = (3 << 8) | 20;
    const macOsVersion = (19 << 8) | 20;
    const dosVersion = (0 << 8) | 20;
    const ntfsVersion = (10 << 8) | 20;

    expect(isUnixSymlinkZipEntry(unixVersion, (0o120777 << 16) >>> 0)).toBe(
      true,
    );
    expect(isUnixSymlinkZipEntry(unixVersion, (0o120644 << 16) >>> 0)).toBe(
      true,
    );
    expect(isUnixSymlinkZipEntry(macOsVersion, (0o120777 << 16) >>> 0)).toBe(
      true,
    );
    expect(isUnixSymlinkZipEntry(macOsVersion, (0o120644 << 16) >>> 0)).toBe(
      true,
    );
    // High-bit signed integer input must extract unsigned mode bits safely.
    expect(isUnixSymlinkZipEntry(macOsVersion, 0o120777 << 16)).toBe(true);

    // Regular files and directories under hostOs=19 must not be flagged.
    expect(isUnixSymlinkZipEntry(macOsVersion, (0o100644 << 16) >>> 0)).toBe(
      false,
    );
    expect(isUnixSymlinkZipEntry(macOsVersion, (0o100755 << 16) >>> 0)).toBe(
      false,
    );
    expect(isUnixSymlinkZipEntry(macOsVersion, (0o040755 << 16) >>> 0)).toBe(
      false,
    );

    // Non-POSIX hosts do not store POSIX st_mode in the upper 16 bits.
    expect(isUnixSymlinkZipEntry(dosVersion, (0o120777 << 16) >>> 0)).toBe(
      false,
    );
    expect(isUnixSymlinkZipEntry(ntfsVersion, (0o120777 << 16) >>> 0)).toBe(
      false,
    );
  });

  it.each([
    ["macOS symlink 0o120777", (19 << 8) | 20, (0o120777 << 16) >>> 0],
    ["macOS symlink 0o120644", (19 << 8) | 20, (0o120644 << 16) >>> 0],
    ["UNIX symlink 0o120777", (3 << 8) | 20, (0o120777 << 16) >>> 0],
  ])(
    "rejects %s in strict mode and skips it in tolerant extraction",
    async (_label, versionMadeBy, externalAttrs) => {
      const zip = buildStoredZip([
        {
          name: "link.txt",
          data: Buffer.from("/etc/passwd"),
          versionMadeBy,
          externalAttrs,
        },
        {
          name: "notes.md",
          data: Buffer.from("# Safe notes"),
          versionMadeBy: (19 << 8) | 20,
          externalAttrs: (0o100644 << 16) >>> 0,
        },
      ]);

      await expect(
        listSafeZipFiles(zip, { tolerantCorruptEntries: false }),
      ).rejects.toMatchObject({ code: "DOCUMENT_SOURCE_INVALID" });

      const tolerantFiles = await listSafeZipFiles(zip, {
        tolerantCorruptEntries: true,
      });
      expect(tolerantFiles.map((file) => file.filename)).toEqual(["notes.md"]);

      const markdown = decode(
        await normalizeDocumentContent({
          filename: "macos-archive.zip",
          mediaType: ZIP_MEDIA_TYPE,
          source: zip,
        }),
      );
      expect(markdown).toBe("## notes.md\n\n# Safe notes\n");
      expect(markdown).not.toContain("/etc/passwd");
    },
  );

  it("extracts normal macOS regular files (hostOs=19, mode 0o100644) cleanly", async () => {
    const zip = buildStoredZip([
      {
        name: "readme.md",
        data: Buffer.from("Hello from macOS Archive Utility"),
        versionMadeBy: (19 << 8) | 20,
        externalAttrs: (0o100644 << 16) >>> 0,
      },
    ]);

    const strictFiles = await listSafeZipFiles(zip, {
      tolerantCorruptEntries: false,
    });
    expect(strictFiles).toHaveLength(1);
    expect(strictFiles[0]?.filename).toBe("readme.md");
    expect(decode(strictFiles[0]!.bytes)).toBe(
      "Hello from macOS Archive Utility",
    );

    const markdown = decode(
      await normalizeDocumentContent({
        filename: "regular-macos.zip",
        mediaType: ZIP_MEDIA_TYPE,
        source: zip,
      }),
    );
    expect(markdown).toBe("## readme.md\n\nHello from macOS Archive Utility\n");
  });
});

describe("SVG unclosed forbidden blocks and scanner hardening", () => {
  it.each([
    [
      "unclosed script with text",
      "<svg><script><text>LEAKED_UNCLOSED_SCRIPT</text></svg>",
    ],
    [
      "unclosed style with title",
      "<svg><style><title>LEAKED_UNCLOSED_STYLE</title></svg>",
    ],
    [
      "unclosed metadata with desc",
      "<svg><metadata><desc>LEAKED_UNCLOSED_METADATA</desc></svg>",
    ],
    [
      "uppercase unclosed SCRIPT with attributes and newlines",
      '<svg><SCRIPT\n type="text/javascript"><text>LEAKED_UPPER</text></svg>',
    ],
    [
      "unclosed script with > inside double-quoted attribute",
      '<svg><script data-x="a>b"><text>LEAKED_QUOTED_GT</text></svg>',
    ],
    [
      "unclosed script with > inside single-quoted attribute",
      "<svg><script data-x='a>b'><text>LEAKED_SINGLE_QUOTED_GT</text></svg>",
    ],
    [
      "unclosed script with /> inside quoted attribute",
      '<svg><script data-x="/>"><text>LEAKED_QUOTED_SELFCLOSE</text></svg>',
    ],
    [
      "unclosed script with unterminated attribute quote",
      '<svg><script data-x="unterminated><text>LEAKED_UNTERM_QUOTE</text></svg>',
    ],
    [
      "unclosed namespaced svg:script",
      "<svg><svg:script><text>LEAKED_NS_SCRIPT</text></svg>",
    ],
    [
      "unclosed namespaced rdf:metadata",
      "<svg><rdf:metadata><title>LEAKED_NS_META</title></svg>",
    ],
  ])("leaks zero text for %s", (_label, svg) => {
    expect(extractSvgTextBlocks(svg)).toEqual([]);
    const markdown = svgToMarkdown(svg, "truncated.svg");
    expect(markdown).toBe("# truncated.svg\n\n- Format: SVG");
  });

  it("preserves text before an unclosed forbidden block while stripping everything after it", () => {
    const svg =
      "<svg><text>VISIBLE_BEFORE</text><script><text>LEAKED_AFTER</text></svg>";
    expect(extractSvgTextBlocks(svg)).toEqual(["VISIBLE_BEFORE"]);
  });

  it("handles closed forbidden blocks with quoted > attributes and optional namespace prefixes", () => {
    const svg = [
      "<svg>",
      '<script data-x="a>b"><text>HIDDEN_DOUBLE</text></script>',
      "<style data-x='a>b'><title>HIDDEN_SINGLE</title></style>",
      "<svg:script><text>HIDDEN_NS</text></svg:script>",
      '<script><![CDATA[const marker = "<!--";]]></script>',
      "<text>SAFE_MIDDLE</text>",
      "<!-- <script> commented out -->",
      "<text>SAFE_END</text>",
      "</svg>",
    ].join("");
    expect(extractSvgTextBlocks(svg)).toEqual(["SAFE_MIDDLE", "SAFE_END"]);
  });

  it("strips self-closing script/style/metadata tags without truncating subsequent text", () => {
    const svg = [
      "<svg>",
      '<script src="a.js" />',
      '<script data-x="a>b" />',
      "<style />",
      "<metadata/>",
      "<svg:script/>",
      "<text>SAFE_AFTER_SELF_CLOSING</text>",
      "</svg>",
    ].join("");
    expect(extractSvgTextBlocks(svg)).toEqual(["SAFE_AFTER_SELF_CLOSING"]);
  });

  it("respects tag name boundaries so similar tag names are not stripped", () => {
    const svg =
      "<svg><scripture><text>SAFE_SCRIPTURE</text></scripture><stylesheet><text>SAFE_STYLESHEET</text></stylesheet></svg>";
    expect(extractSvgTextBlocks(svg)).toEqual([
      "SAFE_SCRIPTURE",
      "SAFE_STYLESHEET",
    ]);
  });

  it("processes large adversarial unclosed SVGs in linear time without backtracking", () => {
    const repeatedOpening = `<svg>${"<script ".repeat(40_000)}<text>LEAK</text></svg>`;
    const repeatedBody = `<svg><script>${"<text>LEAK</text>".repeat(40_000)}</svg>`;

    const start = performance.now();
    expect(extractSvgTextBlocks(repeatedOpening)).toEqual([]);
    expect(extractSvgTextBlocks(repeatedBody)).toEqual([]);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it.each([
    [
      "XML comment containing </script> inside <script>",
      '<svg xmlns="http://www.w3.org/2000/svg"><script><!-- </script> --><text>LEAK_COMMENT</text></script></svg>',
    ],
    [
      "XML comment containing </style> inside <style>",
      '<svg xmlns="http://www.w3.org/2000/svg"><style><!-- </style> --><text>LEAK_STYLE_COMMENT</text></style></svg>',
    ],
    [
      "XML comment containing </metadata> inside <metadata>",
      '<svg xmlns="http://www.w3.org/2000/svg"><metadata><!-- </metadata> --><title>LEAK_META_COMMENT</title></metadata></svg>',
    ],
    [
      "nested <script> inside <script>",
      '<svg xmlns="http://www.w3.org/2000/svg"><script><script></script><text>LEAK_NESTED</text></script></svg>',
    ],
    [
      "nested <style> inside <style>",
      '<svg xmlns="http://www.w3.org/2000/svg"><style><style></style><text>LEAK_NESTED_STYLE</text></style></svg>',
    ],
    [
      "nested <metadata> inside <metadata>",
      '<svg xmlns="http://www.w3.org/2000/svg"><metadata><metadata></metadata><desc>LEAK_NESTED_META</desc></metadata></svg>',
    ],
    [
      "nested namespaced <svg:script> inside <svg:script>",
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg"><svg:script><svg:script></svg:script><text>LEAK_NESTED_NS</text></svg:script></svg>',
    ],
    [
      "processing instruction containing </script> inside <script>",
      '<svg xmlns="http://www.w3.org/2000/svg"><script><?pi </script> ?><text>LEAK_PI</text></script></svg>',
    ],
    [
      "CDATA section containing </script> inside <script>",
      '<svg xmlns="http://www.w3.org/2000/svg"><script><![CDATA[</script>]]><text>LEAK_CDATA</text></script></svg>',
    ],
    [
      "non-ASCII XML namespace prefix on <script>",
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:\u00e9="http://www.w3.org/2000/svg"><\u00e9:script><text>LEAK_NS</text></\u00e9:script></svg>',
    ],
    [
      "unterminated comment inside <script>",
      '<svg xmlns="http://www.w3.org/2000/svg"><script><!-- </script><text>LEAK_UNTERM_COMMENT</text></svg>',
    ],
    [
      "unterminated PI inside <script>",
      '<svg xmlns="http://www.w3.org/2000/svg"><script><?pi </script><text>LEAK_UNTERM_PI</text></svg>',
    ],
    [
      "unterminated CDATA inside <script>",
      '<svg xmlns="http://www.w3.org/2000/svg"><script><![CDATA[</script><text>LEAK_UNTERM_CDATA</text></svg>',
    ],
  ])("blocks XML-aware forbidden element bypass: %s", (_label, svg) => {
    expect(extractSvgTextBlocks(svg)).toEqual([]);
  });

  it("strips top-level DOCTYPE internal subsets and processing instructions without leaking hidden text", () => {
    const doctypeSvg =
      '<!DOCTYPE svg [<!ENTITY x "<text>LEAK_DTD</text>">]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>';
    expect(extractSvgTextBlocks(doctypeSvg)).toEqual(["OK"]);

    const doctypeWithCommentSvg =
      '<!doctype svg [<!-- ]> --><!ENTITY x "<text>LEAK_DTD_2</text>">]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>';
    expect(extractSvgTextBlocks(doctypeWithCommentSvg)).toEqual(["OK"]);

    // Forbidden blocks nested inside <text> must also be stripped / fail closed.
    expect(
      extractSvgTextBlocks(
        "<svg><text>BEFORE<script><!-- </script> -->HIDDEN</script>AFTER</text></svg>",
      ),
    ).toEqual(["BEFOREAFTER"]);
    expect(
      extractSvgTextBlocks("<svg><text>BEFORE<script>LEAKED</text></svg>"),
    ).toEqual([]);

    const piSvg =
      '<?pi <text>LEAK_PI_TOP</text>?><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>';
    expect(extractSvgTextBlocks(piSvg)).toEqual(["OK"]);

    const xmlDeclSvg =
      '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"><title>Title</title><text>Body</text></svg>';
    expect(extractSvgTextBlocks(xmlDeclSvg)).toEqual(["Title", "Body"]);

    // Unterminated DOCTYPE and PI fail closed.
    expect(() =>
      extractSvgTextBlocks(
        '<!DOCTYPE svg [<!ENTITY x "a"><svg><text>LEAK</text></svg>',
      ),
    ).toThrow(DocumentNormalizationError);
    expect(
      extractSvgTextBlocks("<svg><?pi <text>LEAK_UNTERM_PI_TOP</text></svg>"),
    ).toEqual([]);

    // Non-boundary DOCTYPE variants and comments/PIs/CDATA inside entity declarations.
    expect(
      extractSvgTextBlocks(
        '<!DOCTYPE= svg [<!ENTITY b "<text>HID</text>">]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toEqual(["OK"]);
    expect(
      extractSvgTextBlocks(
        '<!DOCTYPE:svg [<!ENTITY b "<text>HID</text>">]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toEqual(["OK"]);
    expect(
      extractSvgTextBlocks(
        '<!DOCTYPE/svg [<!ENTITY b "<text>HID</text>">]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toEqual(["OK"]);
    expect(
      extractSvgTextBlocks(
        '<!DOCTYPE svg [<!ENTITY x "a" <!-- > > > ]> --> > <text>LEAK</text> ]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toEqual(["OK"]);
    expect(() =>
      extractSvgTextBlocks(
        '<!DOCTYPE svg [<!ENTITY x "a" <!-- > > > ]> --> <text>LEAK</text> ]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toThrow(DocumentNormalizationError);
    expect(
      extractSvgTextBlocks(
        '<!DOCTYPE svg [<!ENTITY x < > ] > <text>LEAK</text> ]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toEqual(["OK"]);
    expect(
      extractSvgTextBlocks(
        '<!DOCTYPE svg [<!ENTITY x <!ENTITY y "v"> > <text>LEAK</text> ]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toEqual(["OK"]);
    expect(() =>
      extractSvgTextBlocks(
        "<!DOCTYPE svg [<!ENTITY x < > ]><svg><text>OK</text></svg>",
      ),
    ).toThrow(DocumentNormalizationError);
    expect(
      extractSvgTextBlocks(
        '<!DOCTYPE svg [<!ENTITY x "a" <?pi > ]> ?> <![CDATA[ > ]> ]]>>]><svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
      ),
    ).toEqual(["OK"]);
    expect(() =>
      extractSvgTextBlocks(
        '<!DOCTYPE svg [<!ENTITY x "a" <!-- ]>><svg><text>LEAK</text></svg>',
      ),
    ).toThrow(DocumentNormalizationError);
  });

  it.each([
    [
      "unterminated <tspan> quote smuggling <script>",
      '<svg><text>SAFE<tspan x="<script><text>HIDDEN</text></script></text></svg>',
      ["SAFE"],
    ],
    [
      "<rect> quoted attribute smuggling <script>",
      '<svg><text><rect a="<script><text>HIDDEN</text></script>"></text></svg>',
      [],
    ],
    [
      "surrounding text with <rect> quoted attribute smuggling <script>",
      '<svg><text>A<rect a="<script><text>HIDDEN</text></script>">B</text></svg>',
      ["AB"],
    ],
    [
      "<g> quoted attribute smuggling <style>",
      '<svg><text><g a="<style><text>HIDDEN</text></style>"></text></svg>',
      [],
    ],
    [
      "<g> quoted attribute smuggling <metadata>",
      '<svg><text><g a="<metadata><text>HIDDEN</text></metadata>"></text></svg>',
      [],
    ],
    [
      "<title> containing <rect> quoted attribute smuggling <script>",
      '<svg><title><rect a="<script><text>HIDDEN</text></script>"></title></svg>',
      [],
    ],
    [
      "<desc> containing <rect> quoted attribute smuggling <script>",
      '<svg><desc><rect a="<script><text>HIDDEN</text></script>"></desc></svg>',
      [],
    ],
    [
      "malformed closing tag </x immediately followed by <script>",
      "<svg><text></x<script><text>HIDDEN</text></script></text></svg>",
      [],
    ],
    [
      "text before malformed closing tag </x immediately followed by <script>",
      "<svg><text>SAFE</x<script><text>HIDDEN</text></script></text></svg>",
      ["SAFE"],
    ],
    [
      "malformed opening tag <x immediately followed by <script>",
      "<svg><text>SAFE<x<script><text>HIDDEN</text></script></text></svg>",
      ["SAFE"],
    ],
    [
      "<rect> attribute containing quoted > before secret text",
      '<svg><text>A<rect title=">SECRET">B</rect>C</text></svg>',
      ["ABC"],
    ],
    [
      "<rect> attribute containing quoted </text> smuggling <text>",
      '<svg><text>SAFE<rect a="</text><text>LEAK</text>"></text></svg>',
      ["SAFE"],
    ],
    [
      "malformed <x before <rect with quoted </text> smuggling <text>",
      '<svg><text>SAFE<x <rect a="</text><text>LEAK</text>"></text></svg>',
      ["SAFE"],
    ],
    [
      'nested broken quote <rect a="x<rect b="</text><text>LEAK</text>">',
      '<svg><text>SAFE<rect a="x<rect b="</text><text>LEAK</text>"></text></svg>',
      ["SAFE"],
    ],
    [
      'non-boundary inner tag <foo"</text><text>LEAK</text>">',
      '<svg><text>SAFE<foo"</text><text>LEAK</text>"></text></svg>',
      ["SAFE"],
    ],
    [
      "<title> malformed <x before <rect with quoted </title> smuggling <text>",
      '<svg><title>SAFE<x <rect a="</title><text>LEAK</text>"></title></svg>',
      ["SAFE"],
    ],
    [
      "<desc> malformed <x before <rect with quoted </desc> smuggling <text>",
      '<svg><desc>SAFE<x <rect a="</desc><text>LEAK</text>"></desc></svg>',
      ["SAFE"],
    ],
  ])(
    "parses inner SVG tags quote-aware and fails closed: %s",
    (_label, svg, expected) => {
      expect(extractSvgTextBlocks(svg)).toEqual(expected);
    },
  );

  it.each([
    [
      "top-level <g> attribute smuggling <text>",
      '<svg><g a="<text>LEAK</text>"><text>OK</text></g></svg>',
      ["OK"],
    ],
    [
      "top-level <svg> attribute smuggling <text>",
      '<svg data-x="<text>LEAK</text>"><text>OK</text></svg>',
      ["OK"],
    ],
    [
      "top-level self-closing <rect> attribute smuggling <title>",
      '<svg><rect a="<title>LEAK</title>"/><text>OK</text></svg>',
      ["OK"],
    ],
    [
      "top-level <g> attribute smuggling <script>",
      '<svg><g a="<script><text>HID</text></script>"><text>OK</text></g></svg>',
      ["OK"],
    ],
    [
      "top-level malformed non-boundary tag fails closed",
      '<svg><foo"<text>LEAK</text>"></svg>',
      [],
    ],
    [
      "unquoted attribute value ending with / on <script a=/> is not self-closing",
      "<svg><script a=/><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "unquoted attribute value ending with / on inner <script a=/> is not self-closing",
      "<svg><text>SAFE<script a=/><text>LEAK</text></script></text></svg>",
      ["SAFE"],
    ],
    [
      "unquoted attribute value ending with / on <style a=/> is not self-closing",
      "<svg><style a=/><text>LEAK</text></style></svg>",
      [],
    ],
    [
      "valid self-closing <script/> preserves subsequent text",
      "<svg><script/><text>OK</text></svg>",
      ["OK"],
    ],
    [
      'valid self-closing <script src="x.js" /> preserves subsequent text',
      '<svg><script src="x.js" /><text>OK</text></svg>',
      ["OK"],
    ],
    [
      'valid self-closing <script src="x.js"/> preserves subsequent text',
      '<svg><script src="x.js"/><text>OK</text></svg>',
      ["OK"],
    ],
  ])(
    "hardens top-level opening tags and self-closing detection: %s",
    (_label, svg, expected) => {
      expect(extractSvgTextBlocks(svg)).toEqual(expected);
    },
  );

  it("completes 100 KB adversarial SVG ReDoS payloads in linear time", () => {
    const payloads: Array<{
      readonly label: string;
      readonly input: string;
      readonly expectInvalid?: boolean;
    }> = [
      {
        label: "100k raw '<' inside <text>",
        input: `<svg><text>${"<".repeat(100_000)}</text></svg>`,
      },
      {
        label: "14,285 unclosed '<tspan ' inside <text>",
        input: `<svg><text>${"<tspan ".repeat(14_285)}</text></svg>`,
      },
      {
        label: "100k CDATA placeholder collision underscores",
        input: `<svg><text>__LINGERX_SVG_CDATA_${"_".repeat(100_000)}</text></svg>`,
      },
      {
        label: "16,666 unclosed '<text>' tags",
        input: `<svg>${"<text>".repeat(16_666)}</svg>`,
      },
      {
        label: "11,111 unclosed '<![CDATA[' sequences (no svg root)",
        input: "<![CDATA[".repeat(11_111),
        expectInvalid: true,
      },
      {
        label: "11,111 unclosed '<![CDATA[' sequences inside <svg>",
        input: `<svg>${"<![CDATA[".repeat(11_111)}</svg>`,
      },
    ];

    for (const payload of payloads) {
      const start = performance.now();
      if (payload.expectInvalid) {
        expect(() => extractSvgTextBlocks(payload.input)).toThrow(
          DocumentNormalizationError,
        );
      } else {
        const blocks = extractSvgTextBlocks(payload.input);
        expect(Array.isArray(blocks)).toBe(true);
      }
      const elapsedMs = performance.now() - start;
      expect(elapsedMs, `${payload.label} took ${elapsedMs}ms`).toBeLessThan(
        500,
      );
    }
  });
});

describe("resolveEffectiveSheetRange reversed bounds and budget invariants", () => {
  it("rescues sparse reversed !ref (Z1:A100000) with non-negative cellCount instead of inflating budget", () => {
    const sheet: Record<string, unknown> = {
      "!ref": "Z1:A100000",
      A1: { v: "ok" },
    };

    const effective = resolveEffectiveSheetRange(
      sheet,
      XLSX.utils.decode_range,
      XLSX.utils.encode_range,
      XLSX.utils.decode_cell,
      MAX_WORKBOOK_TOTAL_CELLS,
    );

    expect(effective).toEqual({ range: "A1", cellCount: 1 });
    expect(effective!.cellCount).toBeGreaterThanOrEqual(0);
  });

  it("returns null for an empty sheet with reversed !ref and rejects oversized populated reversed !ref", () => {
    const emptySheet: Record<string, unknown> = { "!ref": "Z1:A100000" };
    expect(
      resolveEffectiveSheetRange(
        emptySheet,
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        MAX_WORKBOOK_TOTAL_CELLS,
      ),
    ).toBeNull();

    const oversizedSheet: Record<string, unknown> = {
      "!ref": "Z1:A100000",
      A1: { v: "top-left" },
      Z100000: { v: "bottom-right" },
    };
    expect(() =>
      resolveEffectiveSheetRange(
        oversizedSheet,
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        MAX_WORKBOOK_TOTAL_CELLS,
      ),
    ).toThrow(DocumentNormalizationError);
  });

  it("normalizes row-reversed (A10:A1) and both-reversed (Z10:A1, B2:A1) ranges with accurate positive cellCount", () => {
    const rowReversed = resolveEffectiveSheetRange(
      { "!ref": "A10:A1", A1: { v: 1 }, A10: { v: 10 } },
      XLSX.utils.decode_range,
      XLSX.utils.encode_range,
      XLSX.utils.decode_cell,
      100,
    );
    expect(rowReversed).toEqual({ range: "A1:A10", cellCount: 10 });

    expect(() =>
      resolveEffectiveSheetRange(
        { "!ref": "A10:A1", A1: { v: 1 }, A10: { v: 10 } },
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        5,
      ),
    ).toThrow(DocumentNormalizationError);

    const bothReversed = resolveEffectiveSheetRange(
      { "!ref": "Z10:A1", A1: { v: 1 }, Z10: { v: 2 } },
      XLSX.utils.decode_range,
      XLSX.utils.encode_range,
      XLSX.utils.decode_cell,
      1_000,
    );
    expect(bothReversed).toEqual({ range: "A1:Z10", cellCount: 260 });

    const smallBothReversed = resolveEffectiveSheetRange(
      { "!ref": "B2:A1", A1: { v: 1 }, B2: { v: 2 } },
      XLSX.utils.decode_range,
      XLSX.utils.encode_range,
      XLSX.utils.decode_cell,
      10,
    );
    expect(smallBothReversed).toEqual({ range: "A1:B2", cellCount: 4 });
  });

  it("enforces remainingCells <= 0 and handles negative or non-finite decoded bounds safely", () => {
    expect(
      resolveEffectiveSheetRange(
        { "!ref": "A1:A1" },
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        0,
      ),
    ).toBeNull();

    expect(() =>
      resolveEffectiveSheetRange(
        { "!ref": "A1:A1", A1: { v: "extra" } },
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        0,
      ),
    ).toThrow(DocumentNormalizationError);

    expect(() =>
      resolveEffectiveSheetRange(
        { "!ref": "A1:A1", A1: { v: "extra" } },
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        -5,
      ),
    ).toThrow(DocumentNormalizationError);

    const invalidDeclaredWithCell = resolveEffectiveSheetRange(
      { "!ref": "INVALID", A1: { v: "rescued" } },
      () => ({ s: { r: -1, c: Number.NaN }, e: { r: -1, c: -1 } }),
      XLSX.utils.encode_range,
      XLSX.utils.decode_cell,
      100,
    );
    expect(invalidDeclaredWithCell).toEqual({ range: "A1", cellCount: 1 });

    const invalidDeclaredEmpty = resolveEffectiveSheetRange(
      { "!ref": "A0:B0" },
      XLSX.utils.decode_range,
      XLSX.utils.encode_range,
      XLSX.utils.decode_cell,
      100,
    );
    expect(invalidDeclaredEmpty).toBeNull();
  });

  it("never increases remainingCells across sheets in multi-sheet workbook extraction", async () => {
    const sheets: Record<string, unknown>[] = [
      { "!ref": "Z1:A100000", A1: { v: "first" } },
      { "!ref": "A1:J10000", A1: { v: "second" }, J10000: { v: "end" } },
    ];
    let remainingCells = MAX_WORKBOOK_TOTAL_CELLS;

    const first = resolveEffectiveSheetRange(
      sheets[0]!,
      XLSX.utils.decode_range,
      XLSX.utils.encode_range,
      XLSX.utils.decode_cell,
      remainingCells,
    );
    expect(first).toEqual({ range: "A1", cellCount: 1 });
    remainingCells -= first!.cellCount;
    expect(remainingCells).toBe(MAX_WORKBOOK_TOTAL_CELLS - 1);

    expect(() =>
      resolveEffectiveSheetRange(
        sheets[1]!,
        XLSX.utils.decode_range,
        XLSX.utils.encode_range,
        XLSX.utils.decode_cell,
        remainingCells,
      ),
    ).toThrow(DocumentNormalizationError);

    // End-to-end XLSX extraction with a valid workbook stays unaffected.
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ["Key", "Value"],
        ["alpha", 1],
      ]),
      "Summary",
    );
    const md = await extractSpreadsheetMarkdown(
      XLSX.write(wb, { type: "buffer", bookType: "xlsx" }),
    );
    expect(md).toContain("## Summary");
    expect(md).toContain("| alpha | 1 |");
  });
});
