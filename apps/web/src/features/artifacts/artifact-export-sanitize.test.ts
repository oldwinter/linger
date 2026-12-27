// @vitest-environment jsdom
import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import {
  buildOfflineDocxBytes,
  buildOfflinePptxBytes,
} from "./artifact-export-ooxml";
import {
  escapeXml,
  isSafeOfflineImageUrl,
  sanitizeExportFilename,
  sanitizeSvgForOfflineExport,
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

  it("closes adversarial Markdown sanitizer bypasses while preserving fenced code blocks", () => {
    const adversarialMd = [
      "# Security Brief",
      "<script>alert(1)</script>",
      "<ScRiPt>evil()</ScRiPt>",
      "<scr<script>ipt>nested()</scr</script>ipt>",
      '<iframe srcdoc="<script>alert(2)</script>"></iframe>',
      "<img src=x onerror=alert(3)>",
      "<svg/onload=alert(4)>",
      '<a href="javascript:alert(5)">Bad Html Link</a>',
      "[Click Me](javascript:alert(6))",
      "[Run Script](<vbscript:msgbox(7)>)",
      "[Html Data](data:text/html,<script>alert(8)</script>)",
      "[Safe Docs](https://docs.example.com/guide)",
      "```ts",
      'const literalExample = "<script>safe-in-fence</script>";',
      "```",
      "<script src='https://evil.test/unclosed.js'",
    ].join("\n\n");

    const clean = stripLingerPreviewScriptsFromMarkdown(adversarialMd);

    expect(clean).toContain("# Security Brief");
    expect(clean).toContain("[Safe Docs](https://docs.example.com/guide)");
    // Fenced code literal stays intact for honest code documentation.
    expect(clean).toContain(
      'const literalExample = "<script>safe-in-fence</script>";',
    );

    // Strip the fenced code block before asserting zero executable vectors outside fences.
    const outsideFence = clean.replace(/```ts[\s\S]*?```/gu, "");
    expect(outsideFence).not.toMatch(/<script/iu);
    expect(outsideFence).not.toMatch(/<iframe/iu);
    expect(outsideFence).not.toMatch(/srcdoc/iu);
    expect(outsideFence).not.toMatch(/onerror/iu);
    expect(outsideFence).not.toMatch(/onload/iu);
    expect(outsideFence).not.toMatch(/javascript:/iu);
    expect(outsideFence).not.toMatch(/vbscript:/iu);
    expect(outsideFence).not.toMatch(/data:text\/html/iu);
    expect(outsideFence).toContain("Click Me");
    expect(outsideFence).toContain("Run Script");
  });

  it("strictly validates offline image URLs and strips external/CSS URLs from SVG", () => {
    expect(isSafeOfflineImageUrl("blob:http://localhost/abc-123")).toBe(true);
    expect(
      isSafeOfflineImageUrl("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="),
    ).toBe(true);
    expect(isSafeOfflineImageUrl("https://example.com/tracker.png")).toBe(
      false,
    );
    expect(isSafeOfflineImageUrl("http://evil.test/a.png")).toBe(false);
    expect(isSafeOfflineImageUrl("//evil.test/x.png")).toBe(false);
    expect(isSafeOfflineImageUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeOfflineImageUrl("javascript:alert(1)")).toBe(false);
    expect(
      isSafeOfflineImageUrl("data:text/html,<script>alert(1)</script>"),
    ).toBe(false);
    expect(
      isSafeOfflineImageUrl("data:image/svg+xml,<svg onload=alert(1)/>"),
    ).toBe(false);

    const dirtySvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">
      <style>
        @import url("https://evil.test/font.css");
        .bg { background-image: url(https://evil.test/bg.png); fill: url(#localGrad); }
      </style>
      <defs><linearGradient id="localGrad"><stop offset="0%" stop-color="#fff"/></linearGradient></defs>
      <rect class="bg" width="100" height="100" style="background: url(//evil.test/inline.png)" />
      <image href="https://example.com/tracker.png" width="20" height="20" />
      <use xlink:href="//evil.test/x.svg#icon" />
      <script>alert(2)</script>
    </svg>`;

    const cleanSvg = sanitizeSvgForOfflineExport(dirtySvg);
    expect(cleanSvg).toContain("localGrad");
    expect(cleanSvg).not.toContain("example.com/tracker.png");
    expect(cleanSvg).not.toContain("evil.test");
    expect(cleanSvg).not.toMatch(/<script/iu);
    expect(cleanSvg).not.toMatch(/onload/iu);
    expect(cleanSvg).not.toMatch(/@import/iu);
  });

  it("blocks entity-obfuscated Markdown/HTML URIs, unquoted unsafe data: MIMEs, and nested/unclosed tags across .md, .docx, and .pptx", async () => {
    const safePngDataUri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
    const adversarialMd = [
      "# Entity & Unquoted URI Audit",
      "[HexTab](java&#x09;script:alert(1))",
      "[DecNewline](java&#10;script:alert(2))",
      "[NamedColon](javascript&colon;alert(3))",
      "[DecTab](java&#9;script:alert(4))",
      "[DoubleEncoded](java&amp;#x09;script&amp;colon;alert(5))",
      "[RefDef]: java&#x09;script:alert(6)",
      '<a href="java&#x09;script:alert(7)">QuotedEntityLink</a>',
      "<a href=javascript&colon;alert(8)>UnquotedEntityLink</a>",
      "<a href=data:image/svg+xml;base64,PHN2Zz4=>UnquotedSvgLink</a>",
      "<img src=data:image/svg+xml,<svg/onload=alert(9)>>",
      "<a href=data:text/html,<script>alert(10)</script>>UnquotedHtmlData</a>",
      "<a href=data:application/xhtml+xml;base64,PHg/>UnquotedAppData</a>",
      `<img src=${safePngDataUri} alt="safe-raster">`,
      "<scr<script>ipt>nested1()</scr</script>ipt>",
      "<scr<script></script>ipt>nested2()</scr<script></script>ipt>",
      '<iframe srcdoc="<b>unclosed</b>"',
      '<script src="https://evil.test/unclosed-mid.js"',
      "## Preserved Section",
      "[Safe Guide](https://docs.example.com/guide?a=1&b=2)",
    ].join("\n\n");

    const cleanMd = stripLingerPreviewScriptsFromMarkdown(adversarialMd);

    expect(cleanMd).toContain("# Entity & Unquoted URI Audit");
    expect(cleanMd).toContain("## Preserved Section");
    expect(cleanMd).toContain(
      "[Safe Guide](https://docs.example.com/guide?a=1&b=2)",
    );
    expect(cleanMd).toContain(safePngDataUri);
    expect(cleanMd).toContain("HexTab");
    expect(cleanMd).toContain("DecNewline");
    expect(cleanMd).toContain("NamedColon");
    expect(cleanMd).toContain("DecTab");
    expect(cleanMd).toContain("DoubleEncoded");

    const forbiddenPatterns = [
      /java&#x09;script/iu,
      /java&#10;script/iu,
      /javascript&colon;/iu,
      /java&#9;script/iu,
      /javascript:/iu,
      /data:image\/svg\+xml/iu,
      /data:text\/html/iu,
      /data:application\/xhtml\+xml/iu,
      /alert\(\d+\)/iu,
      /nested[12]\(\)/iu,
      /<script/iu,
      /<iframe/iu,
      /srcdoc/iu,
      /onload/iu,
    ];
    for (const pattern of forbiddenPatterns) {
      expect(cleanMd).not.toMatch(pattern);
    }

    // Verify HTML sanitizer also neutralizes unquoted unsafe data: MIMEs and entity-obfuscated URIs.
    const cleanHtml = stripLingerPreviewScriptsFromHtml(
      `<p><a href=data:image/svg+xml;base64,PHN2Zz4=>Svg</a><img src=data:image/svg+xml,<svg/onload=alert(1)>><a href=java&#x09;script:alert(2)>Ent</a><img src="${safePngDataUri}" /></p>`,
    );
    expect(cleanHtml).toContain(safePngDataUri);
    expect(cleanHtml).not.toMatch(/data:image\/svg\+xml/iu);
    expect(cleanHtml).not.toMatch(/javascript:/iu);
    expect(cleanHtml).not.toMatch(/java&#x09;script/iu);
    expect(cleanHtml).not.toMatch(/onload/iu);

    // Verify Markdown-derived .docx and .pptx OOXML archives carry zero obfuscated vectors.
    const docxBytes = await buildOfflineDocxBytes({
      content: adversarialMd,
      sourceKind: "markdown",
      title: "Entity Audit",
    });
    const docxZip = await JSZip.loadAsync(docxBytes);
    const docxXml =
      (await docxZip.file("word/document.xml")?.async("string")) ?? "";
    expect(docxXml).toContain("Preserved Section");
    for (const pattern of forbiddenPatterns) {
      expect(docxXml).not.toMatch(pattern);
    }

    const pptxBytes = await buildOfflinePptxBytes({
      content: adversarialMd,
      sourceKind: "markdown",
      title: "Entity Audit",
    });
    const pptxZip = await JSZip.loadAsync(pptxBytes);
    const slideFiles = Object.keys(pptxZip.files).filter((name) =>
      /^ppt\/slides\/slide\d+\.xml$/u.test(name),
    );
    expect(slideFiles.length).toBeGreaterThanOrEqual(2);
    const allSlideXml = (
      await Promise.all(
        slideFiles.map(
          async (name) => (await pptxZip.file(name)?.async("string")) ?? "",
        ),
      )
    ).join("\n");
    expect(allSlideXml).toContain("Preserved Section");
    for (const pattern of forbiddenPatterns) {
      expect(allSlideXml).not.toMatch(pattern);
    }
  });
});
