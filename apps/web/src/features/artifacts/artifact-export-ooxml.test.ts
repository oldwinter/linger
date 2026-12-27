// @vitest-environment jsdom
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";

import {
  OfflineExportLimitError,
  buildOfflineMarkdownString,
  buildOfflinePngBytes,
  buildOfflinePrintableHtml,
  exportArtifactOffline,
  getAvailableExportFormats,
  triggerOfflinePrintFrame,
} from "./artifact-export-offline";
import {
  buildOfflineDocxBytes,
  buildOfflinePptxBytes,
  parseDocumentBlocks,
} from "./artifact-export-ooxml";

function assertValidXml(xmlText: string, path: string): Document {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  const parseError = doc.querySelector("parsererror");
  expect(
    parseError,
    `Invalid XML in ${path}: ${parseError?.textContent}`,
  ).toBeNull();
  return doc;
}

const RICH_MARKDOWN_WITH_INJECTION = `# Quarterly Architecture Review

This summary covers **latency**, *throughput*, and \`zero-network\` offline export with & <special> "chars" 'ok'.\u0000\u000B\u001F

<script data-linger-preview="1">parent.postMessage({type:"linger-preview-zoom"},"*")</script>

> Offline exports must remain completely local and verifiable.

## Key Metrics

- P95 latency reduced by 42%
- Memory ceiling held under 256 MB

1. Validate OOXML ZIP structure
2. Strip preview instrumentation

| Metric | Before | After |
| --- | --- | --- |
| Cold Start | 1.8s | 0.9s |
| Bundle Delta | 0 KB | 0 KB |

---

## Rollout Plan

\`\`\`ts
export const offline = true;
\`\`\`
`;

describe("100% local offline OOXML .docx and .pptx generators", () => {
  it("builds a valid OOXML .docx ZIP with well-formed XML, rich formatting, and zero preview scripts", async () => {
    const bytes = await buildOfflineDocxBytes({
      content: RICH_MARKDOWN_WITH_INJECTION,
      sourceKind: "markdown",
      title: "Quarterly Review",
    });

    // Verify ZIP local file header magic bytes PK\x03\x04.
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);

    const zip = await JSZip.loadAsync(bytes);
    const requiredParts = [
      "[Content_Types].xml",
      "_rels/.rels",
      "word/document.xml",
      "word/_rels/document.xml.rels",
      "word/styles.xml",
      "word/numbering.xml",
    ];
    for (const part of requiredParts) {
      const entry = zip.file(part);
      expect(entry, `Missing required OOXML part ${part}`).not.toBeNull();
      const xml = await entry!.async("text");
      assertValidXml(xml, part);
    }

    const docXml = await zip.file("word/document.xml")!.async("text");
    expect(docXml).toContain("Quarterly Architecture Review");
    expect(docXml).toContain("Heading1");
    expect(docXml).toContain("Heading2");
    expect(docXml).toContain("<w:b/>");
    expect(docXml).toContain("<w:i/>");
    expect(docXml).toContain("<w:numPr>");
    expect(docXml).toContain("<w:tbl>");
    expect(docXml).toContain("&amp; &lt;special&gt;");
    expect(docXml).not.toContain("linger-preview-zoom");
    expect(docXml).not.toContain("<script");
    // Ensure XML 1.0 control characters were completely stripped.
    // eslint-disable-next-line no-control-regex -- asserting absence of illegal XML 1.0 control chars
    expect(docXml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u);
  });

  it("builds a valid OOXML .pptx ZIP splitting sections into multiple well-formed XML slides", async () => {
    const bytes = await buildOfflinePptxBytes({
      content: RICH_MARKDOWN_WITH_INJECTION,
      sourceKind: "markdown",
      title: "Quarterly Review Deck",
    });

    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);

    const zip = await JSZip.loadAsync(bytes);
    const requiredParts = [
      "[Content_Types].xml",
      "_rels/.rels",
      "ppt/presentation.xml",
      "ppt/_rels/presentation.xml.rels",
      "ppt/slideMasters/slideMaster1.xml",
      "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      "ppt/slideLayouts/slideLayout1.xml",
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
      "ppt/theme/theme1.xml",
      "ppt/slides/slide1.xml",
      "ppt/slides/slide2.xml",
    ];
    for (const part of requiredParts) {
      const entry = zip.file(part);
      expect(entry, `Missing required PPTX part ${part}`).not.toBeNull();
      const xml = await entry!.async("text");
      assertValidXml(xml, part);
    }

    const slideFiles = Object.keys(zip.files).filter((name) =>
      /^ppt\/slides\/slide\d+\.xml$/u.test(name),
    );
    expect(slideFiles.length).toBeGreaterThanOrEqual(3);

    const combinedSlides = (
      await Promise.all(slideFiles.map((file) => zip.file(file)!.async("text")))
    ).join("\n");
    expect(combinedSlides).toContain("Quarterly Architecture Review");
    expect(combinedSlides).toContain("Key Metrics");
    expect(combinedSlides).toContain("Rollout Plan");
    expect(combinedSlides).toContain("<a:tbl>");
    expect(combinedSlides).not.toContain("linger-preview-zoom");
    expect(combinedSlides).not.toContain("<script");
  });
});

describe("100% local offline .md, .pdf, .png exports & Desktop reveal toast", () => {
  afterEach(() => {
    clearToasts();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  it("returns contextual formats by artifact kind", () => {
    expect(getAvailableExportFormats("markdown")).toEqual([
      "md",
      "docx",
      "pptx",
      "pdf",
      "png",
    ]);
    expect(getAvailableExportFormats("html")).toContain("pdf");
    expect(getAvailableExportFormats("html")).toContain("png");
    expect(getAvailableExportFormats("image")).toEqual(["png", "pdf"]);
    expect(getAvailableExportFormats("download")).toEqual([]);
  });

  it("strips preview scripts in offline Markdown and offline printable PDF HTML", () => {
    const cleanMd = buildOfflineMarkdownString({
      content: RICH_MARKDOWN_WITH_INJECTION,
      kind: "markdown",
    });
    expect(cleanMd).not.toContain("<script");
    expect(cleanMd).not.toContain("linger-preview-zoom");

    const printableHtml = buildOfflinePrintableHtml({
      content:
        '<html><head><link rel="stylesheet" href="https://evil.example/a.css"><script>alert(1)</script></head><body data-linger-preview="1"><h1>Report</h1><p onclick="x()">Safe</p></body></html>',
      kind: "html",
      title: "Report",
    });
    expect(printableHtml).toContain("default-src 'none'");
    expect(printableHtml).toContain("Report");
    expect(printableHtml).toContain("Safe");
    expect(printableHtml).not.toContain("<script");
    expect(printableHtml).not.toContain("evil.example");
    expect(printableHtml).not.toContain("data-linger-preview");
    expect(printableHtml).not.toContain("onclick");
  });

  it("generates valid offline PNG magic bytes with zero external calls", async () => {
    const pngBytes = await buildOfflinePngBytes({
      filename: "brief.md",
      kind: "markdown",
      textContent: RICH_MARKDOWN_WITH_INJECTION,
      title: "Brief",
    });
    // PNG 8-byte signature: 89 50 4E 47 0D 0A 1A 0A.
    expect(Array.from(pngBytes.slice(0, 8))).toEqual([
      137, 80, 78, 71, 13, 10, 26, 10,
    ]);
  });

  it("saves via Desktop IPC and displays a Show in Finder toast action when running in Desktop", async () => {
    const saveExportedFile = vi.fn().mockResolvedValue({
      ok: true,
      path: "/Users/tester/Downloads/Quarterly Review.docx",
      sizeBytes: 2048,
    });
    const revealExportedFile = vi.fn().mockResolvedValue({
      ok: true,
      path: "/Users/tester/Downloads/Quarterly Review.docx",
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      artifactFiles: {
        revealExportedFile,
        saveExportedFile,
      },
      platform: "darwin",
    };

    const outcome = await exportArtifactOffline(
      {
        filename: "review.md",
        kind: "markdown",
        textContent: "# Review\n\nAll green.",
        title: "Quarterly Review",
      },
      "docx",
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.mode).toBe("desktop-file");
    expect(outcome.savedPath).toBe(
      "/Users/tester/Downloads/Quarterly Review.docx",
    );
    expect(saveExportedFile).toHaveBeenCalledOnce();

    const toasts = getToastsSnapshot();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.action?.label).toBe("Show in Finder");
    toasts[0]?.action?.onClick();
    expect(revealExportedFile).toHaveBeenCalledWith(
      "/Users/tester/Downloads/Quarterly Review.docx",
    );
  });

  it("exports PDF natively via Desktop exportHtmlToPdf when available", async () => {
    const exportHtmlToPdf = vi.fn().mockResolvedValue({
      ok: true,
      path: "/Users/tester/Downloads/Deck.pdf",
      sizeBytes: 4096,
    });
    const revealExportedFile = vi.fn().mockResolvedValue({ ok: true });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      artifactFiles: {
        exportHtmlToPdf,
        revealExportedFile,
      },
      platform: "win32",
    };

    const outcome = await exportArtifactOffline(
      {
        filename: "deck.md",
        kind: "markdown",
        textContent: "# Deck\n\nContent",
        title: "Deck",
      },
      "pdf",
    );

    expect(outcome.mode).toBe("desktop-file");
    expect(exportHtmlToPdf).toHaveBeenCalledOnce();
    const htmlArg = exportHtmlToPdf.mock.calls[0]?.[0]?.html as string;
    expect(htmlArg).toContain("default-src 'none'");
    expect(htmlArg).not.toContain("<script");
    expect(getToastsSnapshot()[0]?.action?.label).toBe("Show in Explorer");
  });

  it("strips adversarial Markdown payloads across .md, .docx, .pptx, .pdf, and .png exports", async () => {
    const adversarial = [
      "# Adversarial Doc",
      "<script>alert(1)</script>",
      "<ScRiPt>alert(2)</ScRiPt>",
      '<iframe srcdoc="<script>alert(3)</script>"></iframe>',
      "<img src=x onerror=alert(4)>",
      "[Click](javascript:alert(5))",
      '<a href="javascript:alert(6)">Bad</a>',
      "Safe paragraph body.",
    ].join("\n\n");

    const md = buildOfflineMarkdownString({
      content: adversarial,
      kind: "markdown",
    });
    for (const bad of [
      "<script",
      "<iframe",
      "srcdoc",
      "onerror",
      "javascript:",
    ]) {
      expect(md.toLowerCase()).not.toContain(bad);
    }

    const docx = await buildOfflineDocxBytes({
      content: adversarial,
      sourceKind: "markdown",
      title: "Adversarial",
    });
    const docxXml = await (await JSZip.loadAsync(docx))
      .file("word/document.xml")!
      .async("text");
    assertValidXml(docxXml, "word/document.xml");
    expect(docxXml).toContain("Safe paragraph body.");
    expect(docxXml.toLowerCase()).not.toContain("javascript:");
    expect(docxXml.toLowerCase()).not.toContain("onerror");

    const pptx = await buildOfflinePptxBytes({
      content: adversarial,
      sourceKind: "markdown",
      title: "Adversarial",
    });
    const pptxSlide = await (await JSZip.loadAsync(pptx))
      .file("ppt/slides/slide1.xml")!
      .async("text");
    assertValidXml(pptxSlide, "ppt/slides/slide1.xml");
    expect(pptxSlide.toLowerCase()).not.toContain("javascript:");
    expect(pptxSlide.toLowerCase()).not.toContain("srcdoc");

    const pdfHtml = buildOfflinePrintableHtml({
      content: adversarial,
      kind: "markdown",
      title: "Adversarial",
    });
    expect(pdfHtml.toLowerCase()).not.toContain("<script");
    expect(pdfHtml.toLowerCase()).not.toContain("<iframe");
    expect(pdfHtml.toLowerCase()).not.toContain("javascript:");

    const pngBytes = await buildOfflinePngBytes({
      filename: "adv.md",
      kind: "markdown",
      textContent: adversarial,
      title: "Adversarial",
    });
    expect(Array.from(pngBytes.slice(0, 8))).toEqual([
      137, 80, 78, 71, 13, 10, 26, 10,
    ]);
  });

  it("never loads external http/https/protocol-relative URLs during PNG export", async () => {
    const loadedSrcs: string[] = [];
    const OriginalImage = globalThis.Image;
    class SpyImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(value: string) {
        loadedSrcs.push(value);
        this.onerror?.();
      }
    }
    vi.stubGlobal("Image", SpyImage);
    try {
      await buildOfflinePngBytes({
        filename: "pic.png",
        kind: "image",
        objectUrl: "https://example.com/tracker.png",
        title: "Tracker",
      });
      await buildOfflinePngBytes({
        filename: "pic2.png",
        kind: "image",
        objectUrl: "//evil.test/x.png",
        title: "Protocol Relative",
      });
      expect(loadedSrcs).toEqual([]);
    } finally {
      vi.stubGlobal("Image", OriginalImage);
    }
  });

  it("enforces deterministic source byte and parsed block bounds before OOXML/export parsing", async () => {
    const huge = "a".repeat(2048);
    expect(() =>
      parseDocumentBlocks(huge, "markdown", { maxSourceBytes: 1024 }),
    ).toThrowError(OfflineExportLimitError);

    await expect(
      buildOfflineDocxBytes({
        content: huge,
        maxSourceBytes: 1024,
        sourceKind: "markdown",
        title: "Huge",
      }),
    ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });

    await expect(
      buildOfflinePptxBytes({
        content: huge,
        maxSourceBytes: 1024,
        sourceKind: "markdown",
        title: "Huge",
      }),
    ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });

    const manyBlocks = Array.from(
      { length: 50 },
      (_, i) => `Paragraph ${i}`,
    ).join("\n\n");
    expect(() =>
      parseDocumentBlocks(manyBlocks, "markdown", { maxBlocks: 10 }),
    ).toThrowError(OfflineExportLimitError);
    await expect(
      buildOfflineDocxBytes({
        content: manyBlocks,
        maxBlocks: 10,
        sourceKind: "markdown",
        title: "Many Blocks",
      }),
    ).rejects.toMatchObject({ code: "TOO_MANY_BLOCKS" });

    // Oversized blob rejected before calling blob.text().
    const fakeLargeBlob = {
      size: 5 * 1024 * 1024,
      text: vi.fn().mockResolvedValue("should not be read"),
    } as unknown as Blob;
    await expect(
      exportArtifactOffline(
        {
          blob: fakeLargeBlob,
          filename: "huge.md",
          kind: "markdown",
          title: "Huge Blob",
        },
        "docx",
      ),
    ).rejects.toMatchObject({ code: "SOURCE_TOO_LARGE" });
    expect(fakeLargeBlob.text).not.toHaveBeenCalled();
  });

  it("cleans up hidden offline print iframe when print() throws or afterprint never fires", () => {
    vi.useFakeTimers();
    try {
      // Case 1: contentWindow.print() throws synchronously -> immediate cleanup.
      triggerOfflinePrintFrame("<!doctype html><html><body>Hi</body></html>", {
        cleanupTimeoutMs: 5_000,
      });
      const frame1 = document.querySelector<HTMLIFrameElement>(
        "iframe[data-linger-offline-print-frame]",
      );
      expect(frame1).not.toBeNull();
      if (!frame1) {
        throw new Error("Expected print iframe 1 to be mounted");
      }
      Object.defineProperty(frame1, "contentWindow", {
        configurable: true,
        value: {
          addEventListener: vi.fn(),
          focus: vi.fn(),
          print: () => {
            throw new Error("print blocked");
          },
          removeEventListener: vi.fn(),
        },
      });
      frame1.onload?.(new Event("load"));
      expect(
        document.querySelector("iframe[data-linger-offline-print-frame]"),
      ).toBeNull();

      // Case 2: afterprint never fires -> bounded fallback timeout removes iframe.
      triggerOfflinePrintFrame(
        "<!doctype html><html><body>Hi 2</body></html>",
        {
          cleanupTimeoutMs: 2_000,
        },
      );
      const frame2 = document.querySelector<HTMLIFrameElement>(
        "iframe[data-linger-offline-print-frame]",
      );
      expect(frame2).not.toBeNull();
      vi.advanceTimersByTime(2_100);
      expect(
        document.querySelector("iframe[data-linger-offline-print-frame]"),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
