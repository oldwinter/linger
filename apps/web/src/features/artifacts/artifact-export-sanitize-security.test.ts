// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  type SpanCursor,
  TAG_NAME_AT_RE,
  codeSpanEndAt,
  findInlineCodeSpans,
  isAsciiWhitespace,
  scanTagEnd,
  stripDangerousMarkdownLinks,
  stripUnclosedForbiddenTags,
} from "./artifact-export-markdown-spans";
import {
  buildOfflineMarkdownString,
  buildOfflinePrintableHtml,
} from "./artifact-export-offline";
import {
  isSafeOfflineImageUrl,
  sanitizeExportFilename,
  sanitizeSvgForOfflineExport,
  stripLingerPreviewScriptsFromHtml,
  stripLingerPreviewScriptsFromMarkdown,
  stripUnsafeCssUrls,
} from "./artifact-export-sanitize";
import {
  FIXTURE_EXT,
  FIXTURE_PNG,
  FIXTURE_RECT,
  FIXTURE_SVG_OPEN,
  HTML_EXACT_PARITY_CASES,
  HTML_STRIP_VECTOR_CASES,
  MD_LEGITIMATE_VERBATIM_CASES,
  MD_PROSE_BOUNDARY_CASES,
  MD_STRIP_EXACT_CASES,
  SVG_EXACT_PARITY_CASES,
  SVG_META_STRIP_CASES,
  buildScaledRefImageDoc,
} from "./artifact-export-sanitize.fixtures";

const SAFE_PNG_DATA_URI = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";

describe("offline artifact export sanitizer security hardening (jsdom)", () => {
  it("strips CSS hex/backslash escapes, nested quotes, comments, and escaped @import from CSS and printable HTML", () => {
    const dirtyCss = [
      '.a { background: \\75rl("https://evil.test/escape.png"); }',
      ".b { background: \\000075 rl('https://evil.test/pad.png'); }",
      '.c { background: \\55\\52\\4c("https://evil.test/upper-esc.png"); }',
      '.d { background: u\\72\\6c("https://evil.test/mixed-esc.png"); }',
      `.e { background: url("https://evil.test/a'b)c.png"); }`,
      `.f { background: url('https://evil.test/a"b)c.png'); }`,
      '.g { background: url("https://evil.test/a\\"b.png"); }',
      '.h { background: url("https://evil.test/line\\\nbreak.png"); }',
      '.i { background: url(/* comment */ "https://evil.test/comment.png"); }',
      '.i2 { background: u/*x*/rl("https://evil.test/comment-split.png"); }',
      '.j { background: URL("https://evil.test/upper.png"); }',
      ".k { background: url(\\68\\74\\74\\70\\73://evil.test/unquoted.png); }",
      '@\\69mport "https://evil.test/esc-import.css";',
      '@imp/*x*/ort "https://evil.test/comment-split-import.css";',
      '@IMPORT url("https://evil.test/upper-import.css");',
      '@import/*c*/"https://evil.test/comment-import.css";',
      '@import "https://evil.test/semi;colon.css";',
      ".l { width: expr\\65ssion(alert(1)); }",
      '.m { background: src("https://evil.test/src-fn.png"); }',
      '.n { background: image("https://evil.test/image-fn.png", white); }',
      `.safe-grad { fill: url(#localGrad); }`,
      `.safe-png { background-image: url("${SAFE_PNG_DATA_URI}"); }`,
      `.safe-text { color: #0f172a; content: "Don't break 'quotes'"; }`,
    ].join("\n");

    const cleanCss = stripUnsafeCssUrls(dirtyCss);
    expect(cleanCss).not.toContain("evil.test");
    expect(cleanCss).not.toContain("colon.css");
    expect(cleanCss).not.toMatch(/@\s*(?:\\69|i)mport/iu);
    expect(cleanCss).not.toContain("alert(1)");
    expect(cleanCss).toContain("url(#localGrad)");
    expect(cleanCss).toContain(SAFE_PNG_DATA_URI);
    expect(cleanCss).toContain("color: #0f172a");
    expect(cleanCss).toContain("Don't break 'quotes'");

    const printable = buildOfflinePrintableHtml({
      content: `<div><style>${dirtyCss}</style><p style="background: \\75rl(&quot;https://evil.test/inline.png&quot;); color: navy">Safe body</p></div>`,
      kind: "html",
      title: "CSS Escape Audit",
    });
    expect(printable).toContain("Safe body");
    expect(printable).toContain("color: navy");
    expect(printable).not.toContain("evil.test");
    expect(printable).not.toContain("colon.css");
    expect(printable).not.toContain("alert(1)");
  });

  it("strips external and unsafe URLs from image-set() and -webkit-image-set()", () => {
    const dirtyCss = [
      '.a { background-image: image-set("https://evil.test/a.png" 1x, "https://evil.test/b.png" 2x); }',
      '.b { background-image: -webkit-image-set(url("https://evil.test/wk.png") 1x, "https://evil.test/wk2.png" 2x); }',
      '.c { background-image: \\69mage-set("https://evil.test/esc-is.png" 1x); }',
      ".d { background-image: -webkit-\\69mage-set('https://evil.test/esc-wk.png' 1x); }",
      '.e { background-image: image-set(/*c*/ "https://evil.test/c-is.png" type("image/png") 1x); }',
      '.e2 { background-image: im/*x*/age-set("https://evil.test/split-is.png" 1x); }',
      '.f { background-image: image-set("data:image/svg+xml;base64,PHN2Zz4=" 1x); }',
      `.safe { background-image: image-set("${SAFE_PNG_DATA_URI}" 1x); }`,
    ].join("\n");

    const cleanCss = stripUnsafeCssUrls(dirtyCss);
    expect(cleanCss).not.toContain("evil.test");
    expect(cleanCss).not.toContain("data:image/svg+xml");
    expect(cleanCss).toContain(SAFE_PNG_DATA_URI);

    const printable = buildOfflinePrintableHtml({
      content: `<div style="background-image: -webkit-image-set('https://evil.test/inline-wk.png' 1x)"><style>${dirtyCss}</style><p>Keep</p></div>`,
      kind: "html",
      title: "Image Set Audit",
    });
    expect(printable).toContain("Keep");
    expect(printable).not.toContain("evil.test");
    expect(printable).not.toContain("data:image/svg+xml");
  });

  it("sanitizes or strips template content including nested templates and declarative shadow DOM", () => {
    const dirtyHtml = [
      "<p>Visible Report</p>",
      '<template><meta http-equiv="Refresh" content="0;url=https://evil.example/tpl"><script>alert("tpl")</script><img src="https://evil.example/tpl.png"><style>@import "https://evil.example/tpl.css";</style></template>',
      '<template><div><template><meta http-equiv="REFRESH" content="0;url=https://evil.example/nested"><img src="https://evil.example/nested.png"><script>nestedEvil()</script></template></div></template>',
      '<template shadowrootmode="open"><style>body{background:url(https://evil.example/dsd.png)}</style><img src="https://evil.example/dsd2.png"></template>',
    ].join("");

    const cleanHtml = stripLingerPreviewScriptsFromHtml(dirtyHtml);
    expect(cleanHtml).toContain("Visible Report");
    expect(cleanHtml).not.toContain("evil.example");
    expect(cleanHtml).not.toMatch(/http-equiv/iu);
    expect(cleanHtml).not.toMatch(/<script/iu);
    expect(cleanHtml).not.toContain("nestedEvil");
    expect(cleanHtml).not.toMatch(/shadowrootmode/iu);

    const printable = buildOfflinePrintableHtml({
      content: dirtyHtml,
      kind: "html",
      title: "Template Audit",
    });
    expect(printable).toContain("Visible Report");
    expect(printable).not.toContain("evil.example");
    expect(printable).not.toMatch(/refresh/iu);
    expect(printable).not.toMatch(/shadowrootmode/iu);
  });

  it("strips SVG2 href external/relative refs and foreignObject in both valid and malformed SVGs", () => {
    const malformedSvg = `<svg xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="localGrad"><stop offset="0%" stop-color="#fff"/></linearGradient></defs>
      <rect width="10" height="10" fill="url(#localGrad)"/>
      <use href="#localIcon"/>
      <use href="https://evil.test/a.svg#x"/>
      <use href="//evil.test/proto.svg#x"/>
      <use href="relative-evil.svg#x"/>
      <image href="https://evil.test/pixel.png" width="10" height="10"/>
      <foreignObject x="0" y="0" width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml"><img src="https://evil.test/fo.png"/><script>evilFo()</script></div></foreignObject>
      <svg:foreignObject x="0" y="0" width="10" height="10">prefixedFo</svg:foreignObject>
      <unclosed
    </svg>`;

    const cleanMalformed = sanitizeSvgForOfflineExport(malformedSvg);
    expect(cleanMalformed).toContain("localGrad");
    expect(cleanMalformed).toContain("#localIcon");
    expect(cleanMalformed).not.toContain("evil.test");
    expect(cleanMalformed).not.toContain("relative-evil.svg");
    expect(cleanMalformed).not.toMatch(/foreignObject/iu);
    expect(cleanMalformed).not.toContain("evilFo");
    expect(cleanMalformed).not.toContain("prefixedFo");

    const validSvg = `<svg xmlns="http://www.w3.org/2000/svg">
      <defs><symbol id="localIcon"><circle r="4"/></symbol></defs>
      <use href="#localIcon"/>
      <use href="https://evil.test/valid-ext.svg#x"/>
      <rect fill="url(https://evil.test/grad.svg#g)" width="10" height="10"/>
      <foreignObject x="0" y="0" width="50" height="20"><div xmlns="http://www.w3.org/1999/xhtml">Bad FO</div></foreignObject>
    </svg>`;

    const cleanValid = sanitizeSvgForOfflineExport(validSvg);
    expect(cleanValid).toContain("#localIcon");
    expect(cleanValid).not.toContain("evil.test");
    expect(cleanValid).not.toMatch(/foreignObject/iu);
    expect(cleanValid).not.toContain("Bad FO");
  });

  it("strips ping attributes and SVG animation elements targeting dangerous URIs", () => {
    const htmlWithPingAndAnim = `
      <div>
        <a href="#section-1" ping="https://evil.test/a-ping" attributionsrc="https://evil.test/attr">Jump</a>
        <area shape="rect" coords="0,0,10,10" ping="https://evil.test/area-ping" />
        <svg xmlns="http://www.w3.org/2000/svg">
          <a id="lnk">
            <set attributeName="href" to="javascript:alert(1)" />
            <animate attributeName="xlink:href" from="https://evil.test/a" to="javascript:alert(2)" values="vbscript:msgbox(1);data:text/html,<script>alert(3)</script>" />
            <animateMotion path="M0,0 L10,10" onbegin="alert(4)" />
            <animateTransform attributeName="transform" type="rotate" from="0" to="360" />
            <rect width="20" height="20" />
          </a>
        </svg>
      </div>`;

    const cleanHtml = stripLingerPreviewScriptsFromHtml(htmlWithPingAndAnim);
    expect(cleanHtml).toContain("Jump");
    expect(cleanHtml).toContain("#section-1");
    expect(cleanHtml).toContain("<rect");
    expect(cleanHtml).not.toMatch(/\bping\s*=/iu);
    expect(cleanHtml).not.toMatch(/\battributionsrc\s*=/iu);
    expect(cleanHtml).not.toContain("evil.test");
    expect(cleanHtml).not.toMatch(
      /<(?:set|animate|animatemotion|animatetransform)\b/iu,
    );
    expect(cleanHtml).not.toMatch(/javascript:/iu);
    expect(cleanHtml).not.toMatch(/vbscript:/iu);
    expect(cleanHtml).not.toMatch(/data:text\/html/iu);
    expect(cleanHtml).not.toMatch(/onbegin/iu);

    const svgOnly = `<svg xmlns="http://www.w3.org/2000/svg">
      <a><set attributeName="href" to="javascript:alert(1)" /><animate attributeName="href" to="https://evil.test/x" /><rect width="8" height="8" /></a>
    </svg>`;
    const cleanSvg = sanitizeSvgForOfflineExport(svgOnly);
    expect(cleanSvg).toContain("<rect");
    expect(cleanSvg).not.toContain("evil.test");
    expect(cleanSvg).not.toMatch(/javascript:/iu);
    expect(cleanSvg).not.toMatch(/<(?:set|animate)\b/iu);
  });

  it("strips meta http-equiv=refresh regardless of casing, whitespace, or entities", () => {
    const dirtyHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Refresh" content="0;url=https://evil.test/r1" />
    <meta http-equiv="REFRESH" content="0;url=https://evil.test/r2" />
    <meta http-equiv="  rEfReSh  " content="0;url=https://evil.test/r3" />
    <meta http-equiv=Refresh content="0;url=https://evil.test/r4" />
    <meta http-equiv="&#x72;efresh" content="0;url=https://evil.test/r5" />
  </head>
  <body><p>Clean Content</p></body>
</html>`;

    const clean = stripLingerPreviewScriptsFromHtml(dirtyHtml);
    expect(clean).toContain("Clean Content");
    expect(clean).toContain('charset="utf-8"');
    expect(clean).not.toContain("evil.test");
    expect(clean).not.toMatch(/refresh/iu);

    const printable = buildOfflinePrintableHtml({
      content: dirtyHtml,
      kind: "html",
      title: "Meta Redirect Audit",
    });
    expect(printable).toContain("Clean Content");
    expect(printable).not.toContain("evil.test");
    expect(printable).not.toMatch(/refresh/iu);
  });

  it("validates inlineImageDataUrl in buildOfflinePrintableHtml against isSafeOfflineImageUrl", () => {
    const unsafeUrls = [
      "https://evil.test/track.png",
      "http://evil.test/track.png",
      "//evil.test/proto.png",
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSkvPg==",
      "data:image/svg+xml,<svg onload=alert(1)/>",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "blob:javascript:alert(1)",
    ];

    for (const unsafeUrl of unsafeUrls) {
      expect(isSafeOfflineImageUrl(unsafeUrl)).toBe(false);
      const html = buildOfflinePrintableHtml({
        content: "",
        inlineImageDataUrl: unsafeUrl,
        kind: "image",
        title: "Untrusted Image",
      });
      expect(html).not.toContain("<img");
      expect(html).not.toContain("evil.test");
      expect(html).not.toMatch(/javascript:/iu);
      expect(html).not.toContain("data:image/svg+xml");
      expect(html).not.toContain("data:text/html");
    }

    const safePngHtml = buildOfflinePrintableHtml({
      content: "",
      inlineImageDataUrl: SAFE_PNG_DATA_URI,
      kind: "image",
      title: "Safe PNG",
    });
    expect(safePngHtml).toContain(`<img src="${SAFE_PNG_DATA_URI}"`);

    const safeBlobUrl = "blob:http://localhost/abc-123";
    expect(isSafeOfflineImageUrl(safeBlobUrl)).toBe(true);
    const safeBlobHtml = buildOfflinePrintableHtml({
      content: "",
      inlineImageDataUrl: safeBlobUrl,
      kind: "image",
      title: "Safe Blob",
    });
    expect(safeBlobHtml).toContain(`<img src="${safeBlobUrl}"`);
  });

  it("guards Windows reserved device names with trailing spaces/dots before extension in sanitizeExportFilename", () => {
    expect(sanitizeExportFilename("con .foo", "pdf")).toBe("_con .foo.pdf");
    expect(sanitizeExportFilename("nul   .tar.gz", "md")).toBe(
      "_nul   .tar.gz.md",
    );
    expect(sanitizeExportFilename("COM\u00B9 .bak", "pdf")).toBe(
      "_COM\u00B9 .bak.pdf",
    );
    expect(sanitizeExportFilename("console.log", "pdf")).toBe(
      "console.log.pdf",
    );
  });

  it("preserves prose and paths matching stripped attribute names while stripping those attributes inside start tags", () => {
    const html = [
      "<p>Please archive this manifest in docs/archive/2026.md.</p>",
      "<div>Words like ping codebase srcset formaction attributionsrc browsingtopics xml:base onclick stay intact.</div>",
      '<a title="1 > 0 archive manifest" data-path="docs/archive/2026.md" href="#ok" ping="https://evil.example/p" archive manifest codebase="https://evil.example/c" srcset="https://evil.example/s 2x" attributionsrc="https://evil.example/a" browsingtopics formaction="https://evil.example/f" xml:base="https://evil.example/" onclick="alert(1)">Link Text</a>',
      "<img src=x onerror=alert(2)",
    ].join("");

    const cleanHtml = stripLingerPreviewScriptsFromHtml(html);
    expect(cleanHtml).toContain("Please archive this manifest");
    expect(cleanHtml).toContain("docs/archive/2026.md");
    expect(cleanHtml).toContain(
      "Words like ping codebase srcset formaction attributionsrc browsingtopics xml:base onclick stay intact.",
    );
    expect(cleanHtml).toContain('title="1 > 0 archive manifest"');
    expect(cleanHtml).toContain('data-path="docs/archive/2026.md"');
    expect(cleanHtml).toContain('href="#ok"');
    expect(cleanHtml).not.toContain("evil.example");
    expect(cleanHtml).not.toMatch(/onclick\s*=/iu);
    expect(cleanHtml).not.toMatch(/onerror\s*=/iu);
    expect(cleanHtml).not.toMatch(/\bping\s*=/iu);
    expect(cleanHtml).not.toMatch(/\bformaction\s*=/iu);
    expect(cleanHtml).not.toMatch(/\bsrcset\s*=/iu);
    expect(cleanHtml).not.toMatch(/\battributionsrc\s*=/iu);
    expect(cleanHtml).not.toMatch(/\bxml:base\s*=/iu);

    const svgWithProse =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>Please archive this manifest at docs/archive/2026.md</text></svg>';
    const cleanSvg = sanitizeSvgForOfflineExport(svgWithProse);
    expect(cleanSvg).toContain(
      "Please archive this manifest at docs/archive/2026.md",
    );
  });

  it("preserves well-formed XML after closed style blocks while sanitizing genuinely unclosed trailing style blocks", () => {
    const validSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>text{fill:red}</style><text>A &amp; B</text></svg>';
    const cleanValid = sanitizeSvgForOfflineExport(validSvg);
    expect(cleanValid).toContain("text{fill:red}");
    expect(cleanValid).toContain("A &amp; B");
    const parsedValid = new DOMParser().parseFromString(
      cleanValid,
      "image/svg+xml",
    );
    expect(parsedValid.querySelector("parsererror")).toBeNull();

    const escapedStyleSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>g &gt; text { fill: red; font-family: "A &amp; B"; }</style><text>A &amp; B</text></svg>';
    const cleanEscaped = sanitizeSvgForOfflineExport(escapedStyleSvg);
    expect(cleanEscaped).toContain("A &amp; B");
    const parsedEscaped = new DOMParser().parseFromString(
      cleanEscaped,
      "image/svg+xml",
    );
    expect(parsedEscaped.querySelector("parsererror")).toBeNull();

    const malformedSvgClosedStyle =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>text{fill:red}</style><text>A &amp; B</text><unclosed';
    const cleanMalformed = sanitizeSvgForOfflineExport(malformedSvgClosedStyle);
    expect(cleanMalformed).toContain("text{fill:red}");
    expect(cleanMalformed).toContain("A &amp; B");

    const closedThenUnclosed =
      "<style>text{fill:red}</style><p>Keep</p><style>body{background:url(https://evil.example/x.png)";
    const cleanTrailing = stripLingerPreviewScriptsFromHtml(closedThenUnclosed);
    expect(cleanTrailing).toContain("text{fill:red}");
    expect(cleanTrailing).toContain("Keep");
    expect(cleanTrailing).not.toContain("evil.example");
  });

  it("strips SVG SMIL mpath elements in both SVG and HTML exports", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><path id="track" d="M0 0 L10 10"/><mpath href="#track"/><mpath xlink:href="#track"></mpath></svg>';
    const cleanSvg = sanitizeSvgForOfflineExport(svg);
    expect(cleanSvg).toContain('id="track"');
    expect(cleanSvg).not.toMatch(/<mpath\b/iu);

    const html =
      '<div><svg xmlns="http://www.w3.org/2000/svg"><path id="track" d="M0 0 L10 10"/><mpath href="#track"/></svg></div>';
    const cleanHtml = stripLingerPreviewScriptsFromHtml(html);
    expect(cleanHtml).toContain('id="track"');
    expect(cleanHtml).not.toMatch(/<mpath\b/iu);
  });

  it("preserves Markdown autolinks and paths after bare < while still stripping slash-separated dangerous attributes", () => {
    const md =
      "Read <https://example.com/guide> and a<b ... docs/guide/2026.md";
    const cleanMd = stripLingerPreviewScriptsFromMarkdown(md);
    expect(cleanMd).toContain("<https://example.com/guide>");
    expect(cleanMd).toContain("a<b ... docs/guide/2026.md");

    const escapedLtHtml = "<p>Compare a &lt; b ... docs/guide/2026.md</p>";
    expect(stripLingerPreviewScriptsFromHtml(escapedLtHtml)).toContain(
      "docs/guide/2026.md",
    );

    const slashAttrs =
      '<img/onerror="alert(1)"/alt="ok"><img/onerror=alert(2) alt="ok2"><img/src="https://evil.example/x.png"/onerror=alert(3)>';
    const cleanSlash = stripLingerPreviewScriptsFromHtml(slashAttrs);
    expect(cleanSlash).toContain('alt="ok"');
    expect(cleanSlash).toContain('alt="ok2"');
    expect(cleanSlash).not.toContain("onerror");
    expect(cleanSlash).not.toContain("evil.example");
  });

  it("strips self-closing forbidden tags before paired tags without eating sibling SVG text", () => {
    const validSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><mpath/><text>A &amp; B</text><mpath></mpath></svg>';
    const cleanValid = sanitizeSvgForOfflineExport(validSvg);
    expect(cleanValid).toContain("A &amp; B");
    expect(cleanValid).not.toMatch(/<mpath\b/iu);
    const parsed = new DOMParser().parseFromString(cleanValid, "image/svg+xml");
    expect(parsed.querySelector("parsererror")).toBeNull();

    const malformedSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><mpath/><text>A &amp; B</text><mpath href="https://evil.example/a"></mpath><animate/><text>Keep</text><animate></animate><unclosed';
    const cleanMalformed = sanitizeSvgForOfflineExport(malformedSvg);
    expect(cleanMalformed).toContain("<text>A &amp; B</text>");
    expect(cleanMalformed).toContain("<text>Keep</text>");
    expect(cleanMalformed).not.toMatch(/<(?:mpath|animate)\b/iu);
    expect(cleanMalformed).not.toContain("evil.example");
  });

  it("preserves Markdown prose and paths when bare < precedes > or autolinks while still stripping genuine dangerous tags", () => {
    const cases = [
      "a<b docs/archive/2026.md <https://example.com/guide>",
      "a<b\n\nPlease archive this manifest\n\nc>d",
      "a<b Please archive this manifest > c",
      "a<b docs/attributionsrc/2026.md <https://example.com/guide>",
      "a<b docs/attributionsrc/2026.md > c",
      "a<b don't archive this <https://example.com/guide>",
    ];
    for (const input of cases) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(input);
      expect(
        buildOfflineMarkdownString({ content: input, kind: "markdown" }),
      ).toBe(input);
    }

    const mdWithImg =
      'a<b <img src="https://evil.example/x.png" onerror=alert(1)>';
    const cleanMdImg = stripLingerPreviewScriptsFromMarkdown(mdWithImg);
    expect(cleanMdImg).not.toContain("evil.example");
    expect(cleanMdImg).not.toContain("onerror");

    const mdWithStyle =
      "a<b <style>body{background:url(https://evil.example/x.png)}</style>";
    expect(stripLingerPreviewScriptsFromMarkdown(mdWithStyle)).not.toContain(
      "evil.example",
    );

    const mdUnclosedQuoteBeforeImg =
      'a<b x="1\n\n<img src="https://evil.example/x.png" onerror=alert(1)>';
    const cleanUnclosedQuote = stripLingerPreviewScriptsFromMarkdown(
      mdUnclosedQuoteBeforeImg,
    );
    expect(cleanUnclosedQuote).not.toContain("evil.example");
    expect(cleanUnclosedQuote).not.toContain("onerror");

    const htmlWithLtSpace = "<img < onerror=alert(1)>";
    expect(stripLingerPreviewScriptsFromHtml(htmlWithLtSpace)).not.toContain(
      "onerror",
    );
    expect(
      stripLingerPreviewScriptsFromMarkdown(htmlWithLtSpace),
    ).not.toContain("onerror");

    const htmlWithFakeAutolink =
      "<img <https://evil.example/ onerror=alert(1)>";
    expect(
      stripLingerPreviewScriptsFromMarkdown(htmlWithFakeAutolink),
    ).not.toContain("onerror");

    const booleanAttrs = `<img src="${SAFE_PNG_DATA_URI}" attributionsrc browsingtopics>`;
    const cleanBoolHtml = stripLingerPreviewScriptsFromHtml(booleanAttrs);
    const cleanBoolMd = stripLingerPreviewScriptsFromMarkdown(booleanAttrs);
    for (const out of [cleanBoolHtml, cleanBoolMd]) {
      expect(out).toContain(SAFE_PNG_DATA_URI);
      expect(out).not.toMatch(/\battributionsrc\b/iu);
      expect(out).not.toMatch(/\bbrowsingtopics\b/iu);
    }

    const valuedAttrs =
      '<div archive="https://evil.example/a" manifest="https://evil.example/m" ping="https://evil.example/p">Safe</div>';
    for (const out of [
      stripLingerPreviewScriptsFromHtml(valuedAttrs),
      stripLingerPreviewScriptsFromMarkdown(valuedAttrs),
    ]) {
      expect(out).toContain("Safe");
      expect(out).not.toContain("evil.example");
      expect(out).not.toMatch(/\b(?:archive|manifest|ping)\s*=/iu);
    }
  });

  it("strips case-insensitive incomplete forbidden tags at EOF", () => {
    const eofSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text><foreignObject width="10"';
    const cleanEofSvg = sanitizeSvgForOfflineExport(eofSvg);
    expect(cleanEofSvg).toContain("<text>ok</text>");
    expect(cleanEofSvg).not.toMatch(/foreignObject/iu);

    const eofPrefixed =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text><svg:foreignObject width="10"';
    expect(sanitizeSvgForOfflineExport(eofPrefixed)).not.toMatch(
      /foreignObject/iu,
    );

    const eofUnclosedQuote =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text><foreignObject width="10';
    expect(sanitizeSvgForOfflineExport(eofUnclosedQuote)).not.toMatch(
      /foreignObject/iu,
    );

    const eofAnimate =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text><AnimateTransform attributeName="x"';
    expect(sanitizeSvgForOfflineExport(eofAnimate)).not.toMatch(
      /AnimateTransform/iu,
    );

    const eofScript = '<p>ok</p><Script src="x"';
    expect(stripLingerPreviewScriptsFromMarkdown(eofScript)).not.toMatch(
      /<Script/iu,
    );
    expect(stripLingerPreviewScriptsFromHtml(eofScript)).not.toMatch(
      /<Script/iu,
    );

    const bareEofSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text><foreignObject';
    expect(sanitizeSvgForOfflineExport(bareEofSvg)).not.toMatch(
      /foreignObject/iu,
    );

    const eofBase = '<base href="https://evil.example/"';
    expect(stripLingerPreviewScriptsFromMarkdown(eofBase)).not.toContain(
      "evil.example",
    );
    expect(stripLingerPreviewScriptsFromHtml(eofBase)).not.toContain(
      "evil.example",
    );

    const eofMeta =
      '<meta http-equiv="refresh" content="0;url=https://evil.example"';
    expect(stripLingerPreviewScriptsFromMarkdown(eofMeta)).not.toContain(
      "evil.example",
    );
    expect(stripLingerPreviewScriptsFromHtml(eofMeta)).not.toContain(
      "evil.example",
    );

    const eofIframe = '<iframe src="javascript:alert(1)"';
    expect(stripLingerPreviewScriptsFromMarkdown(eofIframe)).not.toMatch(
      /<iframe/iu,
    );
    expect(stripLingerPreviewScriptsFromHtml(eofIframe)).not.toMatch(
      /<iframe/iu,
    );
  });

  it("preserves Markdown comparisons, prose, and inline/fenced code spans containing forbidden tag names without closing >", () => {
    const proseCases = [
      "Use n<BASE when counting digits",
      "Use n<BASE\nKeep this line",
      "Use n <BASE\nKeep this line",
      "Use n <BASE when counting digits",
      "Use n<BASE so x=1",
      "Check x<LINK and y<META and z<SET and k<STYLE and m<OBJECT and p<FORM",
      'Use `n<BASE` and `x<LINK` and `<base href="https://example.com"` in inline code',
      'Use `<foreignObject width="10"` and `<script src="https://example.com/a.js"` in inline code',
      '```\nUse n<BASE\n<script src="x"\n```',
    ];
    for (const input of proseCases) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(input);
      expect(
        buildOfflineMarkdownString({ content: input, kind: "markdown" }),
      ).toBe(input);
    }

    const mixedLine =
      'Use n<BASE and `<base href="https://example.com"` then <Script src="https://evil.example/a.js"';
    const cleanMixed = stripLingerPreviewScriptsFromMarkdown(mixedLine);
    expect(cleanMixed).toContain("Use n<BASE");
    expect(cleanMixed).toContain('`<base href="https://example.com"`');
    expect(cleanMixed).not.toMatch(/<Script/iu);
    expect(cleanMixed).not.toContain("evil.example");

    const smuggledTick =
      '<a title="`" href="#ok">click</a> <Script src="https://evil.example/a.js" `';
    const cleanSmuggled = stripLingerPreviewScriptsFromMarkdown(smuggledTick);
    expect(cleanSmuggled).not.toMatch(/<Script/iu);
    expect(cleanSmuggled).not.toContain("evil.example");

    const compThenScript =
      'Use n<BASE\n<Script src="https://evil.example/a.js"';
    const cleanCompThenScript =
      stripLingerPreviewScriptsFromMarkdown(compThenScript);
    expect(cleanCompThenScript).toBe("Use n<BASE");

    const unclosedTickWithEvil =
      'Hello ` <script src="https://evil.example/a.js"';
    const cleanUnclosedTick =
      stripLingerPreviewScriptsFromMarkdown(unclosedTickWithEvil);
    expect(cleanUnclosedTick).not.toMatch(/<script/iu);
    expect(cleanUnclosedTick).not.toContain("evil.example");

    const backtickInsideTagAttr =
      '<img src="x" title="`" onerror=alert(1) data-y="`">';
    expect(
      stripLingerPreviewScriptsFromMarkdown(backtickInsideTagAttr),
    ).not.toContain("onerror");
  });

  it("handles large comparison, distinct-backtick, and interleaved inline-code stress inputs in linear time", () => {
    const t0 = performance.now();

    const repeatedComparisons = "n<BASE ".repeat(2000).trim();
    expect(stripLingerPreviewScriptsFromMarkdown(repeatedComparisons)).toBe(
      repeatedComparisons,
    );
    expect(
      buildOfflineMarkdownString({
        content: repeatedComparisons,
        kind: "markdown",
      }),
    ).toBe(repeatedComparisons);

    const leadingHtmlComparisons = `<p>ok</p>\n${repeatedComparisons}`;
    expect(stripLingerPreviewScriptsFromMarkdown(leadingHtmlComparisons)).toBe(
      leadingHtmlComparisons,
    );

    const repeatedWithAttack = `${"n<BASE ".repeat(2000)}<Script src="https://evil.example/a.js"`;
    const cleanedAttack =
      stripLingerPreviewScriptsFromMarkdown(repeatedWithAttack);
    expect(cleanedAttack).toBe(repeatedComparisons);
    expect(cleanedAttack).not.toMatch(/<Script/iu);

    const distinctTicks = Array.from({ length: 256 }, (_, idx) =>
      "`".repeat(idx + 1),
    ).join(" ");
    expect(findInlineCodeSpans(distinctTicks)).toEqual([]);
    expect(stripLingerPreviewScriptsFromMarkdown(distinctTicks)).toBe(
      distinctTicks,
    );

    const multiTicksWithCodeAndAttack = `${Array.from({ length: 256 }, (_, idx) => "`".repeat(idx + 2)).join(" ")} \`<base href="https://example.com"\` <Script src="https://evil.example/a.js"`;
    const cleanedTicks = stripLingerPreviewScriptsFromMarkdown(
      multiTicksWithCodeAndAttack,
    );
    expect(cleanedTicks).toContain('`<base href="https://example.com"`');
    expect(cleanedTicks).not.toMatch(/<Script/iu);

    const interleaved = "`c` a<b n<BASE ".repeat(2000).trim();
    const spans = findInlineCodeSpans(interleaved);
    expect(spans).toHaveLength(2000);
    const cursor: SpanCursor = { index: 0 };
    let matchedInside = 0;
    for (const [start] of spans) {
      if (codeSpanEndAt(spans, cursor, start + 1) !== -1) matchedInside += 1;
    }
    expect(matchedInside).toBe(2000);
    expect(stripLingerPreviewScriptsFromMarkdown(interleaved)).toBe(
      interleaved,
    );

    const closedLineStress = `${"<script a=1 ".repeat(2000)}>`;
    expect(
      stripUnclosedForbiddenTags(
        closedLineStress,
        true,
        [],
        new Set(["script"]),
      ),
    ).toBe(closedLineStress);

    const manyLinesThenComparison = `${"paragraph of text\n".repeat(8000)}n<BASE`;
    expect(stripLingerPreviewScriptsFromMarkdown(manyLinesThenComparison)).toBe(
      manyLinesThenComparison,
    );

    const manyUnclosedComments = `${"<!-- draft `note`\n\n".repeat(8000)}end`;
    expect(stripLingerPreviewScriptsFromMarkdown(manyUnclosedComments)).toBe(
      manyUnclosedComments,
    );

    const manyUnclosedTags = `${'<a title="x\n\n'.repeat(8000)}end`;
    expect(stripLingerPreviewScriptsFromMarkdown(manyUnclosedTags)).toBe(
      manyUnclosedTags,
    );

    const manyUnclosedTagTicks = `${"<a `x` ".repeat(4000)}end`;
    expect(stripLingerPreviewScriptsFromMarkdown(manyUnclosedTagTicks)).toBe(
      manyUnclosedTagTicks,
    );

    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("persists multi-paragraph closed HTML comment protection across blank lines without hiding trailing attacks", () => {
    const multiParaComment =
      '<!-- x\n\n` --> Use `<base href="docs"` in inline code';
    expect(stripLingerPreviewScriptsFromMarkdown(multiParaComment)).toBe(
      multiParaComment,
    );
    expect(
      buildOfflineMarkdownString({
        content: multiParaComment,
        kind: "markdown",
      }),
    ).toBe(multiParaComment);

    const multiParaCommentWithAttack =
      '<!-- x\n\n` -->\n\nUse `<base href="docs"` then <Script src="https://evil.example/a.js"';
    const cleaned = stripLingerPreviewScriptsFromMarkdown(
      multiParaCommentWithAttack,
    );
    expect(cleaned).toContain('`<base href="docs"`');
    expect(cleaned).not.toMatch(/<Script/iu);
    expect(cleaned).not.toContain("evil.example");
  });

  it("strips nested, escaped, multiline, CommonMark-escaped, HTML-block/tilde-separated, and Unicode-folded ref Markdown links/images with 999 code-point and scale boundaries (#2991)", () => {
    const md = stripLingerPreviewScriptsFromMarkdown;
    for (const [inp, exp] of MD_STRIP_EXACT_CASES) {
      expect(md(inp)).toBe(exp);
    }
    expect(md("\\` [click](javascript:void(0)) `")).not.toContain(
      "javascript:",
    );
    expect(
      stripDangerousMarkdownLinks(
        `~~~\n[x]: ${FIXTURE_PNG}\n~~~\n\n![alt][x]\n\n[x]: ${FIXTURE_EXT}`,
      ),
    ).toBe(`~~~\n[x]: ${FIXTURE_PNG}\n~~~\n\nalt\n\n`);
    expect(
      stripDangerousMarkdownLinks(
        `[${"a".repeat(500)}\r\n${"b".repeat(498)}]: javascript:void(0)\r\nKeep`,
      ),
    ).toBe("\r\nKeep");
    for (const prose of MD_PROSE_BOUNDARY_CASES) {
      expect(md(prose)).toBe(prose);
    }
    expect([
      typeof TAG_NAME_AT_RE.exec,
      isAsciiWhitespace(" "),
      scanTagEnd("a>", 0, "tag").closed,
    ]).toEqual(["function", true, true]);
    const refs = buildOfflineMarkdownString({
      content:
        '[foo\\]]:\n  javascript\\:void(0)\n  "title"\nKeep1\n\n[multi\nref]:\n  <javascript:void(0)>\nKeep2\n\n> [qref]:\n> javascript:void(0)\n> Keep3\n\n> [click\n> here](\n> javascript:void(0)\n> )',
      kind: "markdown",
    });
    for (const k of ["Keep1", "Keep2", "> Keep3", "> click\n> here"])
      expect(refs).toContain(k);
    expect(refs).not.toMatch(/javascript|void\(0\)/iu);
  });

  it("preserves legitimate escaped, multiline, nested, referenced, code-literal, blank-line-fenced, and commented Markdown verbatim (#2991)", () => {
    for (const input of MD_LEGITIMATE_VERBATIM_CASES) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(input);
      expect(
        buildOfflineMarkdownString({ content: input, kind: "markdown" }),
      ).toBe(input);
    }
  });

  it("matches HTML5 </style>, <style/> vs XML self-closing, multiline templates, single-pass CSS entities, trailing prose, and foreign CDATA boundaries with DOM parity (#2991)", () => {
    const ht = stripLingerPreviewScriptsFromHtml;
    const md = stripLingerPreviewScriptsFromMarkdown;
    for (const p of HTML_STRIP_VECTOR_CASES) {
      const pr = buildOfflinePrintableHtml({
        content: p,
        kind: "html",
        title: "S",
      });
      for (const out of [ht(p), md(p), pr])
        expect(out).not.toMatch(/onerror|example\.invalid/iu);
    }
    for (const [inp, exp] of HTML_EXACT_PARITY_CASES) {
      // Legacy DOMSerializer expands <rect/> in HTML-foreign SVG to <rect></rect>.
      const expected = inp.includes("<rect/></svg>")
        ? exp.replace("<rect/>", "<rect></rect>")
        : exp;
      expect(ht(inp)).toBe(expected);
    }
    // Legacy HTML5 DOM serialization expands foreign <style/>/<rect/> to explicit end tags.
    expect(ht("<div><svg><style/>a{color:red}<rect/></svg></div>")).toBe(
      "<div><svg><style></style>a{color:red}<rect></rect></svg></div>",
    );
    expect(
      ht(
        `<p style="content: &quot;&eacute; &Copy; &foo123;&quot;; background: url(${FIXTURE_EXT})">Keep</p>`,
      ),
    ).toBe(
      '<p style="content: &quot;\u00e9 &amp;Copy; &amp;foo123;&quot;; background: none">Keep</p>',
    );
    expect(
      md('<style data-linger-preview="1">.a{color:red}</style/x><p>Keep</p>'),
    ).toBe("<p>Keep</p>");
    const nc = "<style>/* </stylex> */ .ok{color:blue}</style><p>Safe</p>";
    expect(ht(nc)).toContain(".ok{color:blue}");
    expect(md(nc)).toContain(".ok{color:blue}");
  });

  it("strips SVG PIs/DTDs, partitions legitimate CDATA, enforces XML-only style closing and single-pass entities, and preserves Safe/desc (#2991)", () => {
    const sv = sanitizeSvgForOfflineExport;
    const ok = (x: string) =>
      expect(
        new DOMParser()
          .parseFromString(x, "image/svg+xml")
          .querySelector("parsererror"),
      ).toBeNull();
    for (const inp of SVG_META_STRIP_CASES) {
      const c = sv(inp);
      expect(c).toContain("<rect");
      expect(c).not.toMatch(
        /xml-stylesheet|custom-pi|<!doctype|<!entity|<\?|example\.invalid/iu,
      );
      ok(c);
    }
    for (const [inp, exp] of SVG_EXACT_PARITY_CASES) {
      const c = sv(inp);
      expect(c).toBe(exp);
      ok(c);
    }
    for (const tag of ["</STYLE>", "</style/x>"]) {
      const c = sv(
        `${FIXTURE_SVG_OPEN}<style>/* ${tag} */ a{fill:red}</style><desc>Safe</desc></svg>`,
      );
      expect(c).toContain("a{fill:red}");
      expect(c).toContain("<desc>Safe</desc>");
    }
    const mal = sv(
      `<?xml-stylesheet href="https://example.invalid/a.css"?><!DOCTYPE svg [<!ENTITY ext SYSTEM "https://example.invalid/e.svg">]>${FIXTURE_SVG_OPEN}<?xml-stylesheet href="https://example.invalid/b.css"?>${FIXTURE_RECT}<unclosed`,
    );
    expect(mal).toContain("<rect");
    expect(mal).not.toMatch(
      /xml-stylesheet|<!doctype|<!entity|<\?|example\.invalid/iu,
    );
    const leg = sv(
      `${FIXTURE_SVG_OPEN}<!-- Diagram v1 --><title>Chart</title><desc>Offline summary</desc><metadata><author>Linger</author></metadata><defs><linearGradient id="g1"><stop offset="0%" stop-color="#fff"/></linearGradient></defs><style><![CDATA[text { fill: #111; }]]></style><text fill="url(#g1)">A &amp; B</text></svg>`,
    );
    for (const k of "<title>Chart</title>|<desc>Offline summary</desc>|<metadata>|url(#g1)|A &amp; B".split(
      "|",
    ))
      expect(leg).toContain(k);
    ok(leg);
  });

  it("handles nested brackets, unclosed preview/tag/template/end-tag blocks, long blank lines, long namespaces/meta/ids, and SVG DTD/PI stress inputs in linear time (#2991)", () => {
    const ht = stripLingerPreviewScriptsFromHtml;
    const md = stripLingerPreviewScriptsFromMarkdown;
    const sv = sanitizeSvgForOfflineExport;
    const r = (s: string, n = 3000) => s.repeat(n);
    const t0 = performance.now();
    const ns = `${r("a", 4000)}:style`;
    const tpl = `${r("<template>")}<b>x</b></template><p>Safe</p>`;
    const s1 = `${r("[", 6000)}${r("]", 6000)}`;
    const s2 = `${r("[a](")}end)`;
    expect([md(s1), md(s2)]).toEqual([s1, s2]);
    expect(md(`${r('<script a="1" ')}>`)).toBeDefined();
    expect(md(`${r('<a a="" b="')}>`)).toBeDefined();
    expect(ht(r("<!-- linger-preview ", 4000))).toBeDefined();
    expect(
      ht(`${r('<style data-linger-preview="1">', 4000)}</p>`),
    ).not.toContain("data-linger-preview");
    expect(
      ht(`<style id="${r("linger")}">a{color:red}</style><p>ok</p>`),
    ).toContain("<p>ok</p>");
    expect(
      ht(`<meta ${r("a ")}http-equiv="refresh" content="0"><p>ok</p>`),
    ).toBe("<p>ok</p>");
    expect(ht(`${r("<script>")}</p>`)).not.toContain("<script");
    expect(ht(tpl)).not.toContain("<template");
    expect(md(tpl)).toContain("<p>Safe</p>");
    expect(ht(`<script>${r("</script a ", 4000)}`)).toBeDefined();
    expect(ht(`<template>${r("</template a ", 4000)}`)).toBeDefined();
    expect(md(`a${r(`\n${" ".repeat(20)}`, 4000)}b`)).toContain("b");
    expect(md(`${r("<template a=1\n", 3000)}\n\n>`)).toBeDefined();
    const nsIn = `<${ns}>${r(`</${r("a", 4000)}x>`, 6)}</${ns}><img src=x onerror="void(0)">`;
    const stIn = `<style>${r("</stylex>")}a{color:red}</style/x><img src=x onerror="void(0)">`;
    expect(ht(nsIn)).not.toMatch(/onerror/iu);
    expect(md(stIn)).not.toMatch(/onerror/iu);
    const sIn = `<!DOCTYPE svg [${r("<?pi don't ]> ?>", 2000)}]>${FIXTURE_SVG_OPEN}${r('<?pi x="1"?>', 2000)}<rect width="1" height="1"/></svg>`;
    expect(sv(sIn)).toContain("<rect");
    expect(sv(sIn)).not.toContain("<?pi");
    expect(
      md(`${r("`x` ", 2000)}${r("<script>a</script>", 2000)}Keep`),
    ).toContain("Keep");
    expect(
      md(`${r("`x` ", 2000)}${r("<template>a</template>", 2000)}Keep`),
    ).toContain("Keep");
    expect(
      md(`${r("`x` ", 2000)}${r("<style>a</style>", 2000)}Keep`),
    ).toContain("Keep");
    expect(md(`${r("<style>a{color:red} `c` ", 2000)}Trailing`)).toContain(
      "Trailing",
    );
    expect(
      md(
        `${Array.from({ length: 1000 }, (_, i) => `<a${i}:style> \`c\``).join(" ")} Keep`,
      ),
    ).toContain("Keep");
    const scaled200 = buildScaledRefImageDoc(200);
    const scaled800 = buildScaledRefImageDoc(800);
    const tRefStart = performance.now();
    expect(md(scaled200.input)).toBe(scaled200.expected);
    const tRef200 = performance.now() - tRefStart;
    const tRef800Start = performance.now();
    expect(md(scaled800.input)).toBe(scaled800.expected);
    const tRef800 = performance.now() - tRef800Start;
    expect(tRef800).toBeLessThan(Math.max(tRef200 * 12, 250));
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
