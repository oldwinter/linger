// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  escapeXml,
  sanitizeExportFilename,
  sanitizedHtmlToMarkdown,
  stripInvalidXmlChars,
  stripLingerPreviewScriptsFromHtml,
  stripLingerPreviewScriptsFromMarkdown,
} from "./artifact-export-sanitize";

describe("artifact-export-sanitize", () => {
  it("completely strips LingerX preview bridge scripts, event handlers, data-linger-* attrs, and external assets from HTML", () => {
    const dirtyHtml = `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="https://cdn.example.com/theme.css" />
    <style data-linger-preview="1">.linger-preview-overlay { color: red; }</style>
    <script data-linger-bridge="true">
      const sendZoom = p => parent.postMessage({ type: "linger-preview-zoom", ...p }, "*");
      window.__lingerPreview = true;
    </script>
    <script type="application/json" data-linger-jury-verdict="1">{"ok":true}</script>
  </head>
  <body data-linger-attribution="true" onload="alert('xss')">
    <div class="linger-office-preview report-card" data-linger-zoom="1.25">
      <h1 onclick="steal()">Quarterly Summary</h1>
      <p>Clean revenue data.</p>
      <a href="javascript:alert(2)">Bad Link</a>
      <img src="https://tracker.example.com/pixel.png" onerror="alert(3)" alt="pixel" />
      <div data-linger-preview-toolbar="1">Internal Toolbar</div>
    </div>
    <script>alert("injected")</script>
  </body>
</html>`;

    const clean = stripLingerPreviewScriptsFromHtml(dirtyHtml);

    expect(clean).toContain("Quarterly Summary");
    expect(clean).toContain("Clean revenue data.");
    expect(clean).not.toMatch(/<script/iu);
    expect(clean).not.toContain("linger-preview-zoom");
    expect(clean).not.toContain("__lingerPreview");
    expect(clean).not.toContain("data-linger-");
    expect(clean).not.toContain("onload");
    expect(clean).not.toContain("onclick");
    expect(clean).not.toContain("onerror");
    expect(clean).not.toContain("javascript:");
    expect(clean).not.toContain("cdn.example.com");
    expect(clean).not.toContain("tracker.example.com");
    expect(clean).not.toContain("Internal Toolbar");
    expect(clean).not.toContain("linger-office-preview");
    expect(clean).toContain("report-card");
  });

  it("strips injected preview bridge scripts and data-linger-* attributes from Markdown", () => {
    const dirtyMd = [
      "# Launch Notes",
      "<!-- lingerx-preview-bridge -->",
      '<script data-linger-preview="1">parent.postMessage({type:"linger-preview-zoom"}, "*")</script>',
      '<div data-linger-attribution="true">Body paragraph</div>',
    ].join("\n\n");

    const clean = stripLingerPreviewScriptsFromMarkdown(dirtyMd);
    expect(clean).toContain("# Launch Notes");
    expect(clean).toContain("Body paragraph");
    expect(clean).not.toContain("<script");
    expect(clean).not.toContain("linger-preview-zoom");
    expect(clean).not.toContain("data-linger-");
    expect(clean).not.toContain("lingerx-preview-bridge");
  });

  it("converts sanitized HTML to clean Markdown without scripts", () => {
    const html = `
      <h1>Spec</h1>
      <p>Hello <strong>world</strong> and <code>code</code>.</p>
      <ul><li>First</li><li>Second</li></ul>
      <script>evil()</script>
    `;
    const md = sanitizedHtmlToMarkdown(html);
    expect(md).toContain("# Spec");
    expect(md).toContain("**world**");
    expect(md).toContain("`code`");
    expect(md).toContain("- First");
    expect(md).not.toContain("evil()");
  });

  it("strips XML 1.0 illegal control characters and escapes XML special characters", () => {
    const raw =
      "A\u0000B\u0007C\u000BD\u000CE\u001FF & <tag attr=\"1\" '2'>\t\n";
    expect(stripInvalidXmlChars(raw)).toBe("ABCDEF & <tag attr=\"1\" '2'>\t\n");
    expect(escapeXml(raw)).toBe(
      "ABCDEF &amp; &lt;tag attr=&quot;1&quot; &apos;2&apos;&gt;\t\n",
    );
  });

  it("sanitizes export filenames against traversal and Windows reserved names", () => {
    expect(sanitizeExportFilename("../../secret/report.md", "docx")).toBe(
      "report.docx",
    );
    expect(sanitizeExportFilename("CON.md", "pptx")).toBe("_CON.pptx");
    expect(sanitizeExportFilename("Q3: Plan* / Draft?.html", "pdf")).toBe(
      "Draft_.pdf",
    );
    expect(sanitizeExportFilename("...", "png")).toBe("artifact.png");
  });
});
