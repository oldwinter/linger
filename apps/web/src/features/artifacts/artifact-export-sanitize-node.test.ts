// @vitest-environment node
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

describe("offline artifact export sanitizer security hardening (node fallback)", () => {
  it("runs without DOMParser in node environment", () => {
    expect(typeof DOMParser).toBe("undefined");
  });

  it("strips CSS escapes, nested quotes, comments, @import, and image-set() in node environment", () => {
    const dirtyCss = [
      '.a { background: \\75rl("https://evil.test/escape.png"); }',
      ".b { background: \\000075 rl('https://evil.test/pad.png'); }",
      `.c { background: url("https://evil.test/a'b)c.png"); }`,
      '.d { background: url(/* comment */ "https://evil.test/comment.png"); }',
      '.d2 { background: u/*x*/rl("https://evil.test/comment-split.png"); }',
      '@\\69mport "https://evil.test/esc-import.css";',
      '@imp/*x*/ort "https://evil.test/comment-split-import.css";',
      '@import "https://evil.test/semi;colon.css";',
      '.e { background-image: image-set("https://evil.test/is.png" 1x); }',
      '.e2 { background-image: im/*x*/age-set("https://evil.test/split-is.png" 1x); }',
      '.f { background-image: -webkit-image-set(url("https://evil.test/wk.png") 1x); }',
      '.g { background-image: \\69mage-set("https://evil.test/esc-is.png" 1x); }',
      ".h { width: expr\\65ssion(alert(1)); }",
      ".safe { fill: url(#localGrad); color: #111; }",
    ].join("\n");

    const cleanCss = stripUnsafeCssUrls(dirtyCss);
    expect(cleanCss).not.toContain("evil.test");
    expect(cleanCss).not.toContain("colon.css");
    expect(cleanCss).not.toContain("alert(1)");
    expect(cleanCss).toContain("url(#localGrad)");
    expect(cleanCss).toContain("color: #111");

    const html = `<html><head><style>${dirtyCss}</style></head><body><p style="background: &#x75;rl('https://evil.test/entity.png'); background-image: -webkit-image-set('https://evil.test/inline-wk.png' 1x)">Don't break prose</p></body></html>`;
    const cleanHtml = stripLingerPreviewScriptsFromHtml(html);
    expect(cleanHtml).toContain("Don't break prose");
    expect(cleanHtml).not.toContain("evil.test");
    expect(cleanHtml).not.toContain("colon.css");
    expect(cleanHtml).not.toContain("alert(1)");

    const printable = buildOfflinePrintableHtml({
      content: html,
      kind: "html",
      title: "Node CSS Audit",
    });
    expect(printable).toContain("Don't break prose");
    expect(printable).not.toContain("evil.test");
  });

  it("strips template subtrees, nested templates, and case-insensitive meta refresh in node environment", () => {
    const dirtyHtml = [
      "<p>Safe Body</p>",
      '<meta charset="utf-8" />',
      '<meta http-equiv="Refresh" content="0;url=https://evil.test/r1">',
      '<meta http-equiv="  REFRESH  " content="0;url=https://evil.test/r2">',
      '<meta http-equiv="&#x72;efresh" content="0;url=https://evil.test/r3">',
      '<template><meta http-equiv="Refresh" content="0;url=https://evil.test/tpl"><script>evil()</script><img src="https://evil.test/tpl.png"></template>',
      '<template><div><template><img src="https://evil.test/nested.png"><script>nested()</script></template></div></template>',
      '<template shadowrootmode="open"><style>@import "https://evil.test/dsd.css";</style></template>',
    ].join("");

    const clean = stripLingerPreviewScriptsFromHtml(dirtyHtml);
    expect(clean).toContain("Safe Body");
    expect(clean).toContain('charset="utf-8"');
    expect(clean).not.toContain("evil.test");
    expect(clean).not.toMatch(/refresh/iu);
    expect(clean).not.toMatch(/<script/iu);
    expect(clean).not.toMatch(/shadowrootmode/iu);
  });

  it("strips SVG2 href, foreignObject, ping, and SVG animations in node fallback", () => {
    const dirtySvg = `<svg xmlns="http://www.w3.org/2000/svg">
      <rect width="10" height="10" fill="url(#localGrad)" />
      <use href="#localIcon" />
      <use href="https://evil.test/a.svg#x" />
      <use href="//evil.test/proto.svg#x" />
      <use href="relative-evil.svg#x" />
      <image href="https://evil.test/px.png" />
      <foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><script>bad()</script></div></foreignObject>
      <svg:foreignObject width="10" height="10">prefixedFo</svg:foreignObject>
      <a href="#ok" ping="https://evil.test/ping"><set attributeName="href" to="javascript:alert(1)" /><animate attributeName="xlink:href" to="https://evil.test/anim" /><animateMotion onbegin="alert(2)" /><animateTransform type="scale" from="1" to="2" /></a>
    </svg>`;

    const cleanSvg = sanitizeSvgForOfflineExport(dirtySvg);
    expect(cleanSvg).toContain("localGrad");
    expect(cleanSvg).toContain("#localIcon");
    expect(cleanSvg).not.toContain("evil.test");
    expect(cleanSvg).not.toContain("relative-evil.svg");
    expect(cleanSvg).not.toMatch(/foreignObject/iu);
    expect(cleanSvg).not.toContain("prefixedFo");
    expect(cleanSvg).not.toMatch(/\bping\s*=/iu);
    expect(cleanSvg).not.toMatch(
      /<(?:set|animate|animatemotion|animatetransform)\b/iu,
    );
    expect(cleanSvg).not.toMatch(/javascript:/iu);
    expect(cleanSvg).not.toMatch(/onbegin/iu);
  });

  it("validates inlineImageDataUrl in node environment", () => {
    for (const unsafe of [
      "https://evil.test/track.png",
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "blob:javascript:alert(1)",
    ]) {
      expect(isSafeOfflineImageUrl(unsafe)).toBe(false);
      const html = buildOfflinePrintableHtml({
        content: "",
        inlineImageDataUrl: unsafe,
        kind: "image",
        title: "Untrusted",
      });
      expect(html).not.toContain("<img");
      expect(html).not.toContain("evil.test");
      expect(html).not.toMatch(/javascript:/iu);
      expect(html).not.toContain("data:image/svg+xml");
    }

    const safeHtml = buildOfflinePrintableHtml({
      content: "",
      inlineImageDataUrl: SAFE_PNG_DATA_URI,
      kind: "image",
      title: "Safe",
    });
    expect(safeHtml).toContain(`<img src="${SAFE_PNG_DATA_URI}"`);
  });

  it("preserves prose and paths matching stripped attribute names while stripping those attributes inside start tags in node fallback", () => {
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

    const proseWithLt = "Check a<b and please archive this manifest";
    expect(stripLingerPreviewScriptsFromHtml(proseWithLt)).toBe(proseWithLt);
  });

  it("preserves XML entities after closed style blocks while sanitizing genuinely unclosed trailing style blocks in node fallback", () => {
    const validSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>text{fill:red}</style><text>A &amp; B</text></svg>';
    const cleanValid = sanitizeSvgForOfflineExport(validSvg);
    expect(cleanValid).toContain("text{fill:red}");
    expect(cleanValid).toContain("A &amp; B");
    expect(cleanValid).not.toContain("A & B");

    const malformedSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>text{fill:red}</style><text>A &amp; B</text><unclosed';
    const cleanMalformed = sanitizeSvgForOfflineExport(malformedSvg);
    expect(cleanMalformed).toContain("text{fill:red}");
    expect(cleanMalformed).toContain("A &amp; B");

    const closedThenUnclosed =
      '<svg xmlns="http://www.w3.org/2000/svg"><style>text{fill:red}</style><text>A &amp; B</text><style>body{background:url(https://evil.example/x.png)';
    const cleanTrailing = sanitizeSvgForOfflineExport(closedThenUnclosed);
    expect(cleanTrailing).toContain("text{fill:red}");
    expect(cleanTrailing).toContain("A &amp; B");
    expect(cleanTrailing).not.toContain("evil.example");
  });

  it("strips SVG SMIL mpath elements including prefixed and paired forms in node fallback", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><path id="track" d="M0 0 L10 10"/><mpath href="#track"/><mpath xlink:href="#track"></mpath><svg:mpath href="#track"/></svg>';
    const cleanSvg = sanitizeSvgForOfflineExport(svg);
    expect(cleanSvg).toContain('id="track"');
    expect(cleanSvg).not.toMatch(/<(?:svg:)?mpath\b/iu);
  });

  it("preserves autolinks and paths after bare < while stripping slash-separated dangerous attributes in node fallback", () => {
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        "Read <https://example.com/guide> and a<b ... docs/guide/2026.md",
      ),
    ).toBe("Read <https://example.com/guide> and a<b ... docs/guide/2026.md");

    expect(
      stripLingerPreviewScriptsFromHtml(
        "<https://example.com/guide> a<b ... docs/guide/2026.md",
      ),
    ).toBe("<https://example.com/guide> a<b ... docs/guide/2026.md");

    const bareLtWithEvil = "a<b docs/guide/2026.md onerror=alert(1)";
    const cleanBareLt = stripLingerPreviewScriptsFromHtml(bareLtWithEvil);
    expect(cleanBareLt).toContain("docs/guide/2026.md");
    expect(cleanBareLt).not.toContain("onerror");

    const slashAttrs =
      '<img/onerror="alert(1)"/alt="ok"><img/onerror=alert(2) alt="ok2"><img/src="https://evil.example/x.png"/onerror=alert(3)>';
    const cleanSlash = stripLingerPreviewScriptsFromHtml(slashAttrs);
    expect(cleanSlash).toContain('alt="ok"');
    expect(cleanSlash).toContain('alt="ok2"');
    expect(cleanSlash).not.toContain("onerror");
    expect(cleanSlash).not.toContain("evil.example");
  });

  it("strips self-closing forbidden tags before paired tags without eating sibling SVG text in node fallback", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><mpath/><text>A &amp; B</text><mpath href="https://evil.example/a"></mpath><animate/><text>Keep</text><animate></animate></svg>';
    const cleanSvg = sanitizeSvgForOfflineExport(svg);
    expect(cleanSvg).toContain("<text>A &amp; B</text>");
    expect(cleanSvg).toContain("<text>Keep</text>");
    expect(cleanSvg).not.toMatch(/<(?:mpath|animate)\b/iu);
    expect(cleanSvg).not.toContain("evil.example");
  });

  it("preserves prose and paths when bare < precedes > or autolinks while still stripping genuine dangerous tags in node fallback", () => {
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
      expect(stripLingerPreviewScriptsFromHtml(input)).toBe(input);
    }

    const withImg =
      'a<b <img src="https://evil.example/x.png" onerror=alert(1)>';
    for (const out of [
      stripLingerPreviewScriptsFromMarkdown(withImg),
      stripLingerPreviewScriptsFromHtml(withImg),
    ]) {
      expect(out).not.toContain("evil.example");
      expect(out).not.toContain("onerror");
    }

    const withStyle =
      "a<b <style>body{background:url(https://evil.example/x.png)}</style>";
    for (const out of [
      stripLingerPreviewScriptsFromMarkdown(withStyle),
      stripLingerPreviewScriptsFromHtml(withStyle),
    ]) {
      expect(out).not.toContain("evil.example");
    }

    const mdUnclosedQuoteBeforeImg =
      'a<b x="1\n\n<img src="https://evil.example/x.png" onerror=alert(1)>';
    const cleanUnclosedQuote = stripLingerPreviewScriptsFromMarkdown(
      mdUnclosedQuoteBeforeImg,
    );
    expect(cleanUnclosedQuote).not.toContain("evil.example");
    expect(cleanUnclosedQuote).not.toContain("onerror");

    const stealthTags = [
      "<img < onerror=alert(1)>",
      "<img <https://evil.example/ onerror=alert(1)>",
      "<img <!--x onerror=alert(1)>",
      "<img <!x onerror=alert(1)>",
      "<img <?x onerror=alert(1)>",
      "<img </a onerror=alert(1)>",
      '<img\n\nsrc="https://evil.example/x.png"\n\nonerror=alert(1)>',
    ];
    for (const payload of stealthTags) {
      expect(stripLingerPreviewScriptsFromHtml(payload)).not.toContain(
        "onerror",
      );
    }

    const slashBool = stripLingerPreviewScriptsFromHtml(
      "<img/attributionsrc/browsingtopics>",
    );
    expect(slashBool).not.toMatch(/\b(?:attributionsrc|browsingtopics)\b/iu);

    expect(
      stripLingerPreviewScriptsFromHtml(
        "<style <a >body{background:url(https://evil.example/x.png)}</style>",
      ),
    ).not.toContain("evil.example");
    expect(
      stripLingerPreviewScriptsFromHtml(
        '<meta <a http-equiv="refresh" content="0;url=https://evil.example">',
      ),
    ).not.toContain("evil.example");

    const booleanAttrs = `<img src="${SAFE_PNG_DATA_URI}" attributionsrc browsingtopics>`;
    for (const out of [
      stripLingerPreviewScriptsFromHtml(booleanAttrs),
      stripLingerPreviewScriptsFromMarkdown(booleanAttrs),
    ]) {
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

  it("strips case-insensitive incomplete forbidden tags at EOF in node fallback", () => {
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
    expect(stripLingerPreviewScriptsFromHtml(eofScript)).not.toMatch(
      /<Script/iu,
    );
    expect(stripLingerPreviewScriptsFromMarkdown(eofScript)).not.toMatch(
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

    const eofAsyncScript = '<script async src="https://evil.example/a.js"';
    expect(stripLingerPreviewScriptsFromHtml(eofAsyncScript)).not.toMatch(
      /<script/iu,
    );
  });

  it("preserves comparisons, prose, and inline/fenced code spans containing forbidden tag names without closing > in node fallback", () => {
    const sharedCases = [
      "Use n<BASE when counting digits",
      "Use n<BASE\nKeep this line",
      "Use n <BASE\nKeep this line",
      "Use n <BASE when counting digits",
      "Use n<BASE so x=1",
      "Check x<LINK and y<META and z<SET and k<STYLE and m<OBJECT and p<FORM",
    ];
    for (const input of sharedCases) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(input);
      expect(
        buildOfflineMarkdownString({ content: input, kind: "markdown" }),
      ).toBe(input);
      expect(stripLingerPreviewScriptsFromHtml(input)).toBe(input);
    }

    const mdCodeCases = [
      'Use `n<BASE` and `x<LINK` and `<base href="https://example.com"` in inline code',
      'Use `<foreignObject width="10"` and `<script src="https://example.com/a.js"` in inline code',
      '```\nUse n<BASE\n<script src="x"\n```',
    ];
    for (const input of mdCodeCases) {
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
    expect(stripLingerPreviewScriptsFromMarkdown(compThenScript)).toBe(
      "Use n<BASE",
    );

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
    expect(
      stripLingerPreviewScriptsFromHtml(backtickInsideTagAttr),
    ).not.toContain("onerror");
  });

  it("handles large comparison, distinct-backtick, and interleaved inline-code stress inputs in linear time in node fallback", () => {
    const t0 = performance.now();

    const repeatedComparisons = "n<BASE ".repeat(2000).trim();
    expect(stripLingerPreviewScriptsFromMarkdown(repeatedComparisons)).toBe(
      repeatedComparisons,
    );
    expect(stripLingerPreviewScriptsFromHtml(repeatedComparisons)).toBe(
      repeatedComparisons,
    );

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

  it("persists multi-paragraph closed HTML comment protection across blank lines without hiding trailing attacks in node fallback", () => {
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

  it("strips nested, escaped, multiline, CommonMark-escaped, HTML-block/tilde-separated, and Unicode-folded reference Markdown links/images with 999 code-point and scale boundaries in node fallback (#2991)", () => {
    for (const [input, expected] of MD_STRIP_EXACT_CASES) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(expected);
    }
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        "\\` [click](javascript:void(0)) `",
      ),
    ).not.toContain("javascript:");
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
      expect(stripLingerPreviewScriptsFromMarkdown(prose)).toBe(prose);
    }
    expect([
      typeof TAG_NAME_AT_RE.exec,
      isAsciiWhitespace(" "),
      scanTagEnd("a>", 0, "tag").closed,
    ]).toEqual(["function", true, true]);

    const cleanRefs = buildOfflineMarkdownString({
      content: [
        '[foo\\]]:\n  javascript\\:void(0)\n  "title"\nKeep after escaped ref',
        "[multi\nref]:\n  <javascript:void(0)>\nKeep after multiline label",
        "> [qref]:\n> javascript:void(0)\n> Keep quote",
        "> [click\n> here](\n> javascript:void(0)\n> )",
      ].join("\n\n"),
      kind: "markdown",
    });
    expect(cleanRefs).toContain("Keep after escaped ref");
    expect(cleanRefs).toContain("Keep after multiline label");
    expect(cleanRefs).toContain("> Keep quote");
    expect(cleanRefs).toContain("> click\n> here");
    expect(cleanRefs).not.toMatch(/javascript|void\(0\)/iu);
  });

  it("preserves legitimate escaped, multiline, nested, referenced, code-literal, blank-line-fenced, and commented Markdown verbatim in node fallback (#2991)", () => {
    for (const input of MD_LEGITIMATE_VERBATIM_CASES) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(input);
      expect(
        buildOfflineMarkdownString({ content: input, kind: "markdown" }),
      ).toBe(input);
    }
  });

  it("matches HTML5 </style>, <style/> vs XML self-closing, multiline templates, single-pass CSS entities, trailing prose, and foreign CDATA boundaries in node fallback with DOM parity (#2991)", () => {
    for (const payload of HTML_STRIP_VECTOR_CASES) {
      for (const out of [
        stripLingerPreviewScriptsFromHtml(payload),
        stripLingerPreviewScriptsFromMarkdown(payload),
        buildOfflinePrintableHtml({
          content: payload,
          kind: "html",
          title: "Style Boundary",
        }),
      ]) {
        expect(out).not.toMatch(/onerror/iu);
        expect(out).not.toContain("example.invalid");
      }
    }
    for (const [input, expected] of HTML_EXACT_PARITY_CASES) {
      expect(stripLingerPreviewScriptsFromHtml(input)).toBe(expected);
    }
    // Node pure-string fallback preserves compact self-closing syntax on foreign <style/>/<rect/>.
    expect(
      stripLingerPreviewScriptsFromHtml(
        "<div><svg><style/>a{color:red}<rect/></svg></div>",
      ),
    ).toBe("<div><svg><style/>a{color:red}<rect/></svg></div>");
    // Unknown named HTML references stay declared verbatim without double-decoding or double-escaping.
    expect(
      stripLingerPreviewScriptsFromHtml(
        `<p style="content: &quot;&eacute; &Copy; &foo123;&quot;; background: url(${FIXTURE_EXT})">Keep</p>`,
      ),
    ).toBe(
      '<p style="content: &quot;&eacute; &Copy; &foo123;&quot;; background: none">Keep</p>',
    );
    expect(
      stripLingerPreviewScriptsFromHtml(
        '<div><svg><style>.a::after { content: "&eacute; &Copy; &foo123;"; }</style></svg></div>',
      ),
    ).toBe(
      '<div><svg><style>.a::after { content: "&eacute; &Copy; &foo123;"; }</style></svg></div>',
    );

    const nonClose =
      "<style>/* </stylex> */ .ok{color:blue}</style><p>Safe</p>";
    expect(stripLingerPreviewScriptsFromHtml(nonClose)).toContain(
      ".ok{color:blue}",
    );
    expect(stripLingerPreviewScriptsFromMarkdown(nonClose)).toContain(
      ".ok{color:blue}",
    );
  });

  it("strips SVG PIs/DTDs, partitions legitimate CDATA, enforces XML-only style closing and single-pass entities, and preserves Safe/desc in node fallback (#2991)", () => {
    const cleanExpected = `${FIXTURE_SVG_OPEN}${FIXTURE_RECT}</svg>`;
    for (const input of SVG_META_STRIP_CASES) {
      expect(sanitizeSvgForOfflineExport(input)).toBe(cleanExpected);
    }
    for (const [input, expected] of SVG_EXACT_PARITY_CASES) {
      expect(sanitizeSvgForOfflineExport(input)).toBe(expected);
    }
    for (const xmlStyleEdge of [
      `${FIXTURE_SVG_OPEN}<style>/* </STYLE> */ a{fill:red}</style><desc>Safe</desc></svg>`,
      `${FIXTURE_SVG_OPEN}<style>/* </style/x> */ a{fill:red}</style><desc>Safe</desc></svg>`,
    ]) {
      const clean = sanitizeSvgForOfflineExport(xmlStyleEdge);
      expect(clean).toContain("a{fill:red}");
      expect(clean).toContain("<desc>Safe</desc>");
    }

    const cleanUnclosedPi = sanitizeSvgForOfflineExport(
      `${FIXTURE_SVG_OPEN}${FIXTURE_RECT}<?xml-stylesheet href="https://example.invalid/unclosed.css"`,
    );
    expect(cleanUnclosedPi).toContain("<rect");
    expect(cleanUnclosedPi).not.toMatch(/example\.invalid|<\?/u);

    const cleanLegit = sanitizeSvgForOfflineExport(
      `${FIXTURE_SVG_OPEN}<!-- Diagram v1 --><title>Chart</title><desc>Offline summary</desc><metadata><author>Linger</author></metadata><defs><linearGradient id="g1"><stop offset="0%" stop-color="#fff"/></linearGradient></defs><style><![CDATA[text { fill: #111; }]]></style><text fill="url(#g1)">A &amp; B</text></svg>`,
    );
    expect(cleanLegit).toContain("<!-- Diagram v1 -->");
    expect(cleanLegit).toContain("<title>Chart</title>");
    expect(cleanLegit).toContain("<desc>Offline summary</desc>");
    expect(cleanLegit).toContain(
      "<metadata><author>Linger</author></metadata>",
    );
    expect(cleanLegit).toContain("url(#g1)");
    expect(cleanLegit).toContain("A &amp; B");
  });

  it("handles nested brackets, unclosed preview/tag/template/end-tag blocks, long blank lines, long namespaces/meta/ids, and SVG DTD/PI stress inputs in linear time in node fallback (#2991)", () => {
    const t0 = performance.now();
    const nestedBrackets = `${"[".repeat(6000)}${"]".repeat(6000)}`;
    expect(stripLingerPreviewScriptsFromMarkdown(nestedBrackets)).toBe(
      nestedBrackets,
    );
    const unclosedLinkParens = `${"[a](".repeat(3000)}end)`;
    expect(stripLingerPreviewScriptsFromMarkdown(unclosedLinkParens)).toBe(
      unclosedLinkParens,
    );
    expect(
      stripLingerPreviewScriptsFromHtml("<!-- linger-preview ".repeat(4000)),
    ).toBeDefined();
    expect(
      stripLingerPreviewScriptsFromHtml(
        `${'<style data-linger-preview="1">'.repeat(4000)}</p>`,
      ),
    ).not.toContain("data-linger-preview");
    expect(
      stripLingerPreviewScriptsFromHtml(
        `<style id="${"linger".repeat(3000)}">a{color:red}</style><p>ok</p>`,
      ),
    ).toContain("<p>ok</p>");
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `${'<script a="1" '.repeat(3000)}>`,
      ),
    ).toBeDefined();
    expect(
      stripLingerPreviewScriptsFromMarkdown(`${'<a a="" b="'.repeat(3000)}>`),
    ).toBeDefined();
    expect(
      stripLingerPreviewScriptsFromHtml(
        `<meta ${"a ".repeat(3000)}http-equiv="refresh" content="0"><p>ok</p>`,
      ),
    ).toBe("<p>ok</p>");
    expect(
      stripLingerPreviewScriptsFromHtml(`${"<script>".repeat(3000)}</p>`),
    ).not.toContain("<script");
    expect(
      stripLingerPreviewScriptsFromHtml(
        `${"<template>".repeat(3000)}<b>x</b></template><p>Safe</p>`,
      ),
    ).toContain("<p>Safe</p>");
    expect(
      stripLingerPreviewScriptsFromHtml(
        `<script>${"</script a ".repeat(4000)}`,
      ),
    ).toBeDefined();
    expect(
      stripLingerPreviewScriptsFromHtml(
        `<template>${"</template a ".repeat(4000)}`,
      ),
    ).toBeDefined();
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `a${`\n${" ".repeat(20)}`.repeat(4000)}b`,
      ),
    ).toContain("b");
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `${"<template a=1\n".repeat(3000)}\n\n>`,
      ),
    ).toBeDefined();
    const longNs = `${"a".repeat(4000)}:style`;
    expect(
      stripLingerPreviewScriptsFromHtml(
        `<${longNs}>${`</${"a".repeat(4000)}x>`.repeat(6)}</${longNs}><img src=x onerror="void(0)">`,
      ),
    ).not.toMatch(/onerror/iu);
    expect(
      stripLingerPreviewScriptsFromHtml(
        `<style>${"</stylex>".repeat(3000)}a{color:red}</style/x><img src=x onerror="void(0)">`,
      ),
    ).not.toMatch(/onerror/iu);
    expect(
      sanitizeSvgForOfflineExport(
        `<!DOCTYPE svg [${"<?pi don't ]> ?>".repeat(2000)}]>${FIXTURE_SVG_OPEN}${'<?pi x="1"?>'.repeat(2000)}<rect width="1" height="1"/></svg>`,
      ),
    ).toBe(`${FIXTURE_SVG_OPEN}<rect width="1" height="1"/></svg>`);
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `${"`x` ".repeat(2000)}${"<script>a</script>".repeat(2000)}Keep`,
      ),
    ).toContain("Keep");
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `${"`x` ".repeat(2000)}${"<template>a</template>".repeat(2000)}Keep`,
      ),
    ).toContain("Keep");
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `${"`x` ".repeat(2000)}${"<style>a</style>".repeat(2000)}Keep`,
      ),
    ).toContain("Keep");
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `${"<style>a{color:red} `c` ".repeat(2000)}Trailing`,
      ),
    ).toContain("Trailing");
    expect(
      stripLingerPreviewScriptsFromMarkdown(
        `${Array.from({ length: 1000 }, (_, i) => `<a${i}:style> \`c\``).join(" ")} Keep`,
      ),
    ).toContain("Keep");
    const scaled200 = buildScaledRefImageDoc(200);
    const scaled800 = buildScaledRefImageDoc(800);
    const tRefStart = performance.now();
    expect(stripLingerPreviewScriptsFromMarkdown(scaled200.input)).toBe(
      scaled200.expected,
    );
    const tRef200 = performance.now() - tRefStart;
    const tRef800Start = performance.now();
    expect(stripLingerPreviewScriptsFromMarkdown(scaled800.input)).toBe(
      scaled800.expected,
    );
    const tRef800 = performance.now() - tRef800Start;
    expect(tRef800).toBeLessThan(Math.max(tRef200 * 12, 250));
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
