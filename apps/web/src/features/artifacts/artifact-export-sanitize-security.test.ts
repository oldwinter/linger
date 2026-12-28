// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  type SpanCursor,
  codeSpanEndAt,
  findInlineCodeSpans,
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

  it("strips nested, escaped, multiline, CommonMark-escaped, and Unicode-folded ref Markdown links/images with 999 code-point and indented-code boundaries (#2991)", () => {
    const md = stripLingerPreviewScriptsFromMarkdown;
    const png = "data:image/png;base64,AA==";
    const ext = "https://example.invalid/track.png";
    const safe = "https://docs.example.invalid/page";
    const e999 = "😀".repeat(999);
    const py = "```py\ndef a():\n    pass\n\n\ndef b():\n    pass\n```";
    for (const row of [
      "[a [b]](javascript:void(0)) ===> a [b]",
      `[![alt](${png})](javascript:void(0)) ===> ![alt](${png})`,
      "[foo\\]](javascript:void(0)) ===> foo\\]",
      "[click\nhere](javascript:void(0)) ===> click\nhere",
      "[ref]:\njavascript:void(0) ===> ",
      "[click](javascript\\:void(0)) ===> click",
      `![a [b]](${ext}) ===> a [b]`,
      `[![alt](${ext})](${safe}) ===> [alt](${safe})`,
      `[![alt](${ext})](javascript:void(0)) ===> alt`,
      '[click](\n  javascript:void(0)\n  "multiline\ntitle"\n) ===> click',
      "![nested \\[img\\]](https\\://example.invalid/t.png) ===> nested \\[img\\]",
      "[click](<javascript\\:void(0)>) ===> click",
      "[foo\\\\](javascript:void(0)) ===> foo\\\\",
      "[`]`](javascript:void(0)) ===> `]`",
      "a<b[click](javascript:void(0))>c ===> a<bclick>c",
      `![alt][ext]\n\n[ext]: ${ext} ===> alt`,
      `![ext][]\n\n[ext]: ${ext} ===> ext`,
      `![ext]\n\n[ext]: ${ext} ===> ext`,
      `![ALT][  EXT  ]\n\n[ext]:\n  ${ext} ===> ALT`,
      `![a [b]][ext]\n\n[ext]: ${ext} ===> a [b]`,
      `[![alt][ext]](${safe})\n\n[ext]: ${ext} ===> [alt](${safe})`,
      `See [D][s] & ![P][s].\n\n[s]: ${ext} ===> See [D][s] & P.\n\n[s]: ${ext}`,
      `![t][e]\n\n${py}\n\n[e]: ${ext} ===> t\n\n${py}`,
      `[${"a".repeat(999)}]: javascript:void(0)\nKeep 999 ===> Keep 999`,
      `[${e999}]: javascript:void(0)\nKeep cp999 ===> Keep cp999`,
      `![${e999}]\n\n[${e999}]: ${ext} ===> ${e999}`,
      '[ref]:\njavascript:void(0)\n"t" trailing prose ===> "t" trailing prose',
      "```inline```\n\n<script>x()</script>\n\nKeep ===> ```inline```\n\nKeep",
      "    ```ts\n    a=1\n\n<script>x()</script>\n\nK ===>     ```ts\n    a=1\n\nK",
    ]) {
      const [inp, exp] = row.split(" ===> ");
      expect(md(inp!)).toBe(exp!);
    }
    for (const pair of ["ß|SS", "ẞ|ss", "ς|Σ", "ﬁ|FI", "a\u00a0\t b|a  b"]) {
      const [u, d] = pair.split("|");
      expect(md(`![alt][${u!}]\n\n[${d!}]: ${ext}`)).toBe("alt");
    }
    for (const p of ["    ", "\t", ">     "]) {
      expect(md(`${p}[x]: ${png}\n\n![t][x]\n\n[x]: ${ext}`)).toBe(
        `${p}[x]: ${png}\n\nt`,
      );
    }
    expect(md("\\` [click](javascript:void(0)) `")).not.toContain(
      "javascript:",
    );
    for (const prose of [
      `[${"a".repeat(1000)}]: javascript:void(0)\nKeep 1000`,
      `[${"😀".repeat(1000)}]: javascript:void(0)\nKeep cp1000`,
      "[ref]: javascript:void(0) trailing prose\nNext line",
      '[ref]: javascript:void(0) "t" trailing prose\nNext line',
    ])
      expect(md(prose)).toBe(prose);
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
    const D = "https://docs.example.invalid";
    for (const input of [
      `\\[literal\\](${D}/not-a-link)`,
      `[escaped \\] label](${D}/guide)`,
      `[escaped \\\\ backslash](${D}/guide)`,
      `[Balanced](${D}/wiki/Markdown_(markup))`,
      `[Escaped parens](${D}/a\\(1\\))`,
      `[Quoted title](${D}/guide "Say \\"hello\\" (v2)")`,
      `\\![escaped bang link](${D}/page)`,
      `[API [v2]](${D}/api)`,
      `[![Badge](${SAFE_PNG_DATA_URI})](${D}/guide)`,
      `![Alt [text]](${SAFE_PNG_DATA_URI})`,
      `![Safe][ß]\n\n[SS]: ${SAFE_PNG_DATA_URI}`,
      "![Local Blob](blob:http://localhost/abc-123)",
      "matrix[i][j] = items[0][1] + (a + b)",
      `[Read the\nfull guide](${D}/guide)`,
      `[Guide](\n  ${D}/guide\n  "Docs\nTitle"\n)`,
      `See [Architecture][arch].\n\n[arch]:\n  ${D}/arch\n  "Architecture Guide"`,
      `> [Quoted\n> guide](${D}/quote)\n>\n> [qref]:\n>   ${D}/qref`,
      "Use `[click](javascript:void(0))` and `![img](https://example.invalid/a.png)` and `<javascript:void(0)>`",
      'Use ```<script>literal()</script>``` and `<iframe src="x"></iframe>` safely.',
      "\\\\`[click](javascript:void(0))`",
      "`[click](javascript:void(0))\\`",
      "`line1\n[ref]:\njavascript:void(0)\nline2`",
      "`a`\n\n\n`b`",
      "```py\n\ndef a():\n    pass\n\n\ndef b():\n    pass\n\n```",
      "```md\n    ```\n<script>literal()</script>\n```",
      "````md\n```html\n<script>literal()</script>\n```\n````",
      '~~~html\n<style>a{color:red}</style/x><img src=x onerror="void(0)">\n~~~',
      `<!-- Review note: [doc](${D}/ref) -->\n\nBody text.`,
    ]) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(input);
      expect(
        buildOfflineMarkdownString({ content: input, kind: "markdown" }),
      ).toBe(input);
    }
  });

  it("matches HTML5 </style>, single-pass CSS entities, trailing prose, and foreign CDATA boundaries with DOM parity (#2991)", () => {
    const ht = stripLingerPreviewScriptsFromHtml;
    const md = stripLingerPreviewScriptsFromMarkdown;
    const U = "https://example.invalid";
    for (const p of [
      '<style>a{color:red}</style/x><img src=x onerror="void(0)">',
      `<style>a{color:red}</style foo><img src="${U}/t.png" onerror="void(0)">`,
      '<style>a{color:red}</style attr="1>2"><img src=x onerror="void(0)">',
      `<style>body{background:url(${U}/bg.png)}</style/x><img src=x onerror="void(0)">`,
      '<style><![CDATA[</style><img src=x onerror="void(0)">',
      '<![CDATA[x><img src=x onerror="void(0)">',
      '<![CDATA["x><img src=x onerror="void(0)">',
      '<div><svg><desc><![CDATA[x><img src="x" onerror="void(0)"></desc></svg></div>',
    ]) {
      const pr = buildOfflinePrintableHtml({
        content: p,
        kind: "html",
        title: "S",
      });
      for (const out of [ht(p), md(p), pr])
        expect(out).not.toMatch(/onerror|example\.invalid/iu);
    }
    for (const s of [
      '<style>.a::after { content: "A &amp; B &#x26;"; }</style><p>Keep</p>',
      '<p style="content: &quot;A &amp;amp; B&quot;; color: navy">Keep</p>',
      '<div><svg><style>.a::after { content: "A &amp; B &amp;amp; C"; }</style></svg></div>',
    ])
      expect(ht(s)).toBe(s);
    for (const row of [
      '<style>a{color:red}</style foo="unclosed><img src=x onerror="void(0)"> ===> <style>a{color:red}</style>',
      '<style id="linger-preview-css">.a{color:red}</style><p>Keep</p> ===> <p>Keep</p>',
      "<style>a{color:red}</STYLE><p>Trailing</p> ===> <style>a{color:red}</style><p>Trailing</p>",
      "<script>x()</script>Trailing prose ===> Trailing prose",
      "<template><b>x</b></template>Trailing prose ===> Trailing prose",
      `<p style="content: &quot;A &amp;amp; B&quot;; background: &#x75;rl(${U}/x.png)">Keep</p> ===> <p style="content: &quot;A &amp;amp; B&quot;; background: none">Keep</p>`,
      "<div><svg><text><![CDATA[Safe <script>literal</script> & 1 < 2]]></text></svg></div> ===> <div><svg><text>Safe &lt;script&gt;literal&lt;/script&gt; &amp; 1 &lt; 2</text></svg></div>",
    ]) {
      const [inp, exp] = row.split(" ===> ");
      expect(ht(inp!)).toBe(exp!);
    }
    expect(
      md('<style data-linger-preview="1">.a{color:red}</style/x><p>Keep</p>'),
    ).toBe("<p>Keep</p>");
    const emb = ht(
      `<div><svg><style><![CDATA[.a::after { content: "</style>"; background: url(${U}/x.png); }]]></style><rect/></svg></div>`,
    );
    expect(emb).toContain("&lt;/style&gt;");
    expect(emb).not.toContain("example.invalid");
    const nc = "<style>/* </stylex> */ .ok{color:blue}</style><p>Safe</p>";
    expect(ht(nc)).toContain(".ok{color:blue}");
    expect(md(nc)).toContain(".ok{color:blue}");
  });

  it("strips SVG PIs/DTDs, partitions legitimate CDATA, enforces XML-only style closing and single-pass entities, and preserves Safe/desc (#2991)", () => {
    const sv = sanitizeSvgForOfflineExport;
    const S = '<svg xmlns="http://www.w3.org/2000/svg">';
    const R = '<rect width="10" height="10"/>';
    const U = "https://example.invalid";
    const w = (x: string) => `${S}${x}</svg>`;
    const ok = (x: string) =>
      expect(
        new DOMParser()
          .parseFromString(x, "image/svg+xml")
          .querySelector("parsererror"),
      ).toBeNull();
    for (const inp of [
      w(
        `<?xml-stylesheet type="text/css" href="${U}/a.css"?><g><?custom-pi data="1"?>${R}</g>`,
      ),
      `<?xml version="1.0" encoding="UTF-8"?>\n<?xml-stylesheet type="text/css" href="${U}/p.css"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "${U}/svg11.dtd">\n${w(R)}`,
      `<!DOCTYPE svg [<!-- ]> --><!ENTITY ext SYSTEM "${U}/e.svg"><!ENTITY q "a]>b">]>${w(R)}`,
      `<!DOCTYPE svg [<?pi don't break ]> ?><!ENTITY a "x]y'z">]>${w(R)}`,
      `<!DOCTYPE svg [<?pi "unclosed ]> ?>]>${w(R)}`,
    ]) {
      const c = sv(inp);
      expect(c).toContain("<rect");
      expect(c).not.toMatch(
        /xml-stylesheet|custom-pi|<!doctype|<!entity|<\?|example\.invalid/iu,
      );
      ok(c);
    }
    for (const x of [
      '<style>.a::after { content: "A &amp;amp; B &amp; C"; }</style><desc>Safe</desc>',
      "<desc><![CDATA[Safe <text> & 1 < 2]]></desc><text>A &amp; B</text>",
      `<desc><![CDATA[Safe <script>literal</script> & text]]></desc>${R}`,
    ]) {
      expect(sv(w(x))).toBe(w(x));
      ok(w(x));
    }
    for (const row of [
      `<style><![CDATA[.a::after { content: "</style>"; background: url(${U}/x.png); }]]></style>${R} ===> <style>.a::after { content: "&lt;/style&gt;"; background: none; }</style>${R}`,
      `<style>body { background: u<![CDATA[rl("${U}/x.png")]]>; }</style>${R} ===> <style>body { background: none; }</style>${R}`,
      `<style><!-- </style> -->.a { fill: red; }</style>${R} ===> <style>.a { fill: red; }</style>${R}`,
      '<style><![CDATA[.b::after { content: "A &amp; B"; }]]></style><desc>Safe</desc> ===> <style>.b::after { content: "A &amp;amp; B"; }</style><desc>Safe</desc>',
      "<style>a{fill:red}</style   ><desc>Safe</desc> ===> <style>a{fill:red}</style><desc>Safe</desc>",
      "<script><![CDATA[</script>]]><bad/></script><desc><![CDATA[Safe]]></desc> ===> <desc><![CDATA[Safe]]></desc>",
    ]) {
      const [a, b] = row.split(" ===> ");
      const c = sv(w(a!));
      expect(c).toBe(w(b!));
      ok(c);
    }
    for (const tag of ["</STYLE>", "</style/x>"]) {
      const c = sv(
        w(`<style>/* ${tag} */ a{fill:red}</style><desc>Safe</desc>`),
      );
      expect(c).toContain("a{fill:red}");
      expect(c).toContain("<desc>Safe</desc>");
    }
    const mal = sv(
      `<?xml-stylesheet href="${U}/a.css"?><!DOCTYPE svg [<!ENTITY ext SYSTEM "${U}/e.svg">]>${S}<?xml-stylesheet href="${U}/b.css"?>${R}<unclosed`,
    );
    expect(mal).toContain("<rect");
    expect(mal).not.toMatch(
      /xml-stylesheet|<!doctype|<!entity|<\?|example\.invalid/iu,
    );
    const leg = sv(
      w(
        '<!-- Diagram v1 --><title>Chart</title><desc>Offline summary</desc><metadata><author>Linger</author></metadata><defs><linearGradient id="g1"><stop offset="0%" stop-color="#fff"/></linearGradient></defs><style><![CDATA[text { fill: #111; }]]></style><text fill="url(#g1)">A &amp; B</text>',
      ),
    );
    for (const k of "<title>Chart</title>|<desc>Offline summary</desc>|<metadata>|url(#g1)|A &amp; B".split(
      "|",
    ))
      expect(leg).toContain(k);
    ok(leg);
  });

  it("handles nested brackets, unclosed preview/tag blocks, quoted lines, long namespaces/meta/ids, and SVG DTD/PI stress inputs in linear time (#2991)", () => {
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
    const nsIn = `<${ns}>${r(`</${r("a", 4000)}x>`, 6)}</${ns}><img src=x onerror="void(0)">`;
    const stIn = `<style>${r("</stylex>")}a{color:red}</style/x><img src=x onerror="void(0)">`;
    expect(ht(nsIn)).not.toMatch(/onerror/iu);
    expect(md(stIn)).not.toMatch(/onerror/iu);
    const sIn = `<!DOCTYPE svg [${r("<?pi don't ]> ?>", 2000)}]><svg xmlns="http://www.w3.org/2000/svg">${r('<?pi x="1"?>', 2000)}<rect width="1" height="1"/></svg>`;
    expect(sv(sIn)).toContain("<rect");
    expect(sv(sIn)).not.toContain("<?pi");
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
