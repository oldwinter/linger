// @vitest-environment jsdom
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";

import {
  buildOfflineMarkdownString,
  buildOfflinePngBytes,
  buildOfflinePrintableHtml,
  exportArtifactOffline,
  getAvailableExportFormats,
} from "./artifact-export-offline";
import {
  buildOfflineDocxBytes,
  buildOfflinePptxBytes,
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
});
