// @vitest-environment node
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
  sanitizeSvgForOfflineExport,
  stripLingerPreviewScriptsFromHtml,
  stripLingerPreviewScriptsFromMarkdown,
  stripUnsafeCssUrls,
} from "./artifact-export-sanitize";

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

  it("strips nested, escaped, multiline, CommonMark-escaped, and reference-style Markdown links and images while honoring 999-char and incomplete-definition boundaries in node fallback (#2991)", () => {
    const inlineSafePng = "data:image/png;base64,AA==";
    const expectedStrips: readonly (readonly [string, string])[] = [
      ["[a [b]](javascript:void(0))", "a [b]"],
      [
        `[![alt](${inlineSafePng})](javascript:void(0))`,
        `![alt](${inlineSafePng})`,
      ],
      ["[foo\\]](javascript:void(0))", "foo\\]"],
      ["[click\nhere](javascript:void(0))", "click\nhere"],
      ["[ref]:\njavascript:void(0)", ""],
      ["[click](javascript\\:void(0))", "click"],
      ["![a [b]](https://example.invalid/track.png)", "a [b]"],
      [
        "[![alt](https://example.invalid/track.png)](https://safe.example.invalid/page)",
        "[alt](https://safe.example.invalid/page)",
      ],
      [
        "[![alt](https://example.invalid/track.png)](javascript:void(0))",
        "alt",
      ],
      ['[click](\n  javascript:void(0)\n  "multiline\ntitle"\n)', "click"],
      [
        "![nested \\[img\\]](https\\://example.invalid/track.png)",
        "nested \\[img\\]",
      ],
      ["[click](<javascript\\:void(0)>)", "click"],
      ["[foo\\\\](javascript:void(0))", "foo\\\\"],
      ["[`]`](javascript:void(0))", "`]`"],
      ["a<b[click](javascript:void(0))>c", "a<bclick>c"],
      ["![alt][ext]\n\n[ext]: https://example.invalid/track.png", "alt"],
      ["![ext][]\n\n[ext]: https://example.invalid/track.png", "ext"],
      ["![ext]\n\n[ext]: https://example.invalid/track.png", "ext"],
      ["![ALT][  EXT  ]\n\n[ext]:\n  https://example.invalid/track.png", "ALT"],
      ["![a [b]][ext]\n\n[ext]: https://example.invalid/track.png", "a [b]"],
      [
        "[![alt][ext]](https://docs.example.invalid/page)\n\n[ext]: https://example.invalid/track.png",
        "[alt](https://docs.example.invalid/page)",
      ],
      [
        "See [Download][shared] and ![Preview][shared].\n\n[shared]: https://docs.example.invalid/asset.png",
        "See [Download][shared] and Preview.\n\n[shared]: https://docs.example.invalid/asset.png",
      ],
      [
        "![tracker][ext]\n\n```py\ndef a():\n    pass\n\n\ndef b():\n    pass\n```\n\n[ext]: https://example.invalid/track.png",
        "tracker\n\n```py\ndef a():\n    pass\n\n\ndef b():\n    pass\n```",
      ],
      [`[${"a".repeat(999)}]: javascript:void(0)\nKeep 999`, "Keep 999"],
      ['[ref]:\njavascript:void(0)\n"t" trailing prose', '"t" trailing prose'],
      ["```inline```\n\n<script>x()</script>\n\nKeep", "```inline```\n\nKeep"],
    ];
    for (const [input, expected] of expectedStrips) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(expected);
    }

    expect(
      stripLingerPreviewScriptsFromMarkdown(
        "\\` [click](javascript:void(0)) `",
      ),
    ).not.toContain("javascript:");

    const nonDefinitions = [
      `[${"a".repeat(1000)}]: javascript:void(0)\nKeep 1000`,
      "[ref]: javascript:void(0) trailing prose\nNext line",
      '[ref]: javascript:void(0) "t" trailing prose\nNext line',
    ];
    for (const prose of nonDefinitions) {
      expect(stripLingerPreviewScriptsFromMarkdown(prose)).toBe(prose);
    }

    const multilineRefs = [
      '[foo\\]]:\n  javascript\\:void(0)\n  "title"\nKeep after escaped ref',
      "[multi\nref]:\n  <javascript:void(0)>\nKeep after multiline label",
      "> [qref]:\n> javascript:void(0)\n> Keep quote",
      "> [click\n> here](\n> javascript:void(0)\n> )",
    ].join("\n\n");
    const cleanRefs = buildOfflineMarkdownString({
      content: multilineRefs,
      kind: "markdown",
    });
    expect(cleanRefs).toContain("Keep after escaped ref");
    expect(cleanRefs).toContain("Keep after multiline label");
    expect(cleanRefs).toContain("> Keep quote");
    expect(cleanRefs).toContain("> click\n> here");
    expect(cleanRefs).not.toMatch(/javascript|void\(0\)/iu);
  });

  it("preserves legitimate escaped, multiline, nested, referenced, code-wrapped, blank-line-fenced, and commented Markdown verbatim in node fallback (#2991)", () => {
    const legitimateCases = [
      "\\[literal\\](https://docs.example.invalid/not-a-link)",
      "[escaped \\] label](https://docs.example.invalid/guide)",
      "[escaped \\\\ backslash](https://docs.example.invalid/guide)",
      "[Balanced](https://docs.example.invalid/wiki/Markdown_(markup))",
      "[Escaped parens](https://docs.example.invalid/a\\(1\\))",
      '[Quoted title](https://docs.example.invalid/guide "Say \\"hello\\" (v2)")',
      "\\![escaped bang link](https://docs.example.invalid/page)",
      "[API [v2]](https://docs.example.invalid/api)",
      `[![Badge](${SAFE_PNG_DATA_URI})](https://docs.example.invalid/guide)`,
      `![Alt [text]](${SAFE_PNG_DATA_URI})`,
      `![Safe][ok]\n\n[ok]: ${SAFE_PNG_DATA_URI}`,
      "![Local Blob](blob:http://localhost/abc-123)",
      "matrix[i][j] = items[0][1] + (a + b)",
      "[Read the\nfull guide](https://docs.example.invalid/guide)",
      '[Guide](\n  https://docs.example.invalid/guide\n  "Docs\nTitle"\n)',
      'See [Architecture][arch].\n\n[arch]:\n  https://docs.example.invalid/arch\n  "Architecture Guide"',
      "> [Quoted\n> guide](https://docs.example.invalid/quote)\n>\n> [qref]:\n>   https://docs.example.invalid/qref",
      "Use `[click](javascript:void(0))` and `![img](https://example.invalid/a.png)` and `<javascript:void(0)>`",
      "\\\\`[click](javascript:void(0))`",
      "`[click](javascript:void(0))\\`",
      "`line1\n[ref]:\njavascript:void(0)\nline2`",
      "`a`\n\n\n`b`",
      "```py\n\ndef a():\n    pass\n\n\ndef b():\n    pass\n\n```",
      '~~~html\n<style>a{color:red}</style/x><img src=x onerror="void(0)">\n~~~',
      "<!-- Review note: [doc](https://docs.example.invalid/ref) -->\n\nBody text.",
    ];
    for (const input of legitimateCases) {
      expect(stripLingerPreviewScriptsFromMarkdown(input)).toBe(input);
      expect(
        buildOfflineMarkdownString({ content: input, kind: "markdown" }),
      ).toBe(input);
    }
  });

  it("matches HTML5 </style> and CDATA boundaries in node fallback with DOM parity without false-closing on </stylex> (#2991)", () => {
    const payloads = [
      '<style>a{color:red}</style/x><img src=x onerror="void(0)">',
      '<style>a{color:red}</style foo><img src="https://example.invalid/t.png" onerror="void(0)">',
      '<style>a{color:red}</style attr="1>2"><img src=x onerror="void(0)">',
      '<style>body{background:url(https://example.invalid/bg.png)}</style/x><img src=x onerror="void(0)">',
      '<style><![CDATA[</style><img src=x onerror="void(0)">',
      '<![CDATA[x><img src=x onerror="void(0)">',
      '<![CDATA["x><img src=x onerror="void(0)">',
    ];
    for (const payload of payloads) {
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

    expect(
      stripLingerPreviewScriptsFromHtml(
        '<style>a{color:red}</style foo="unclosed><img src=x onerror="void(0)">',
      ),
    ).toBe("<style>a{color:red}</style>");
    expect(
      stripLingerPreviewScriptsFromHtml(
        '<style id="linger-preview-css">.a{color:red}</style><p>Keep</p>',
      ),
    ).toBe("<p>Keep</p>");
    expect(
      stripLingerPreviewScriptsFromHtml(
        '<style data-linger-preview="1">.a{color:red}</style/x><p>Keep</p>',
      ),
    ).toBe("<p>Keep</p>");

    const embeddedSvgCdata =
      '<div><svg><style><![CDATA[.a::after { content: "</style>"; background: url(https://example.invalid/x.png); }]]></style><rect/></svg></div>';
    expect(stripLingerPreviewScriptsFromHtml(embeddedSvgCdata)).toBe(
      '<div><svg><style>.a::after { content: "&lt;/style&gt;"; background: none; }</style><rect/></svg></div>',
    );

    const nonClosingStyleName =
      "<style>/* </stylex> */ .ok{color:blue}</style><p>Safe</p>";
    expect(stripLingerPreviewScriptsFromHtml(nonClosingStyleName)).toContain(
      ".ok{color:blue}",
    );
    expect(
      stripLingerPreviewScriptsFromMarkdown(nonClosingStyleName),
    ).toContain(".ok{color:blue}");
  });

  it("strips SVG ProcessingInstructions and DTDs (including DTD PIs with quotes) and aligns SVG CDATA/comment style semantics in node fallback (#2991)", () => {
    const cleanExpected =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    const strippedCases = [
      '<?xml version="1.0" encoding="UTF-8"?>\n<?xml-stylesheet type="text/css" href="https://example.invalid/p.css"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "https://example.invalid/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      '<!DOCTYPE svg [<!-- ]> --><!ENTITY ext SYSTEM "https://example.invalid/e.svg"><!ENTITY q "a]>b">]><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      `<!DOCTYPE svg [<?pi don't break ]> ?><!ENTITY a "x]y'z">]><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>`,
      '<!DOCTYPE svg [<?pi "unclosed ]> ?>]><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
    ];
    for (const input of strippedCases) {
      expect(sanitizeSvgForOfflineExport(input)).toBe(cleanExpected);
    }

    expect(
      sanitizeSvgForOfflineExport(
        '<svg xmlns="http://www.w3.org/2000/svg"><?xml-stylesheet type="text/css" href="https://example.invalid/a.css"?><g><?custom-pi data="1"?><rect width="10" height="10"/></g></svg>',
      ),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><g><rect width="10" height="10"/></g></svg>',
    );
    expect(
      sanitizeSvgForOfflineExport(
        '<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[.a::after { content: "</style>"; background: url(https://example.invalid/x.png); }]]></style><rect width="10" height="10"/></svg>',
      ),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><style>.a::after { content: "&lt;/style&gt;"; background: none; }</style><rect width="10" height="10"/></svg>',
    );
    expect(
      sanitizeSvgForOfflineExport(
        '<svg xmlns="http://www.w3.org/2000/svg"><style>body { background: u<![CDATA[rl("https://example.invalid/x.png")]]>; }</style><rect width="10" height="10"/></svg>',
      ),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><style>body { background: none; }</style><rect width="10" height="10"/></svg>',
    );
    expect(
      sanitizeSvgForOfflineExport(
        '<svg xmlns="http://www.w3.org/2000/svg"><style><!-- </style> -->.a { fill: red; }</style><rect width="10" height="10"/></svg>',
      ),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><style>.a { fill: red; }</style><rect width="10" height="10"/></svg>',
    );

    const unclosedPiSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/><?xml-stylesheet href="https://example.invalid/unclosed.css"';
    const cleanUnclosedPi = sanitizeSvgForOfflineExport(unclosedPiSvg);
    expect(cleanUnclosedPi).toContain("<rect");
    expect(cleanUnclosedPi).not.toMatch(/example\.invalid|<\?/u);

    const legitimateSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><!-- Diagram v1 --><title>Chart</title><desc>Offline summary</desc><metadata><author>Linger</author></metadata><defs><linearGradient id="g1"><stop offset="0%" stop-color="#fff"/></linearGradient></defs><style><![CDATA[text { fill: #111; }]]></style><text fill="url(#g1)">A &amp; B</text></svg>';
    const cleanLegitimate = sanitizeSvgForOfflineExport(legitimateSvg);
    expect(cleanLegitimate).toContain("<!-- Diagram v1 -->");
    expect(cleanLegitimate).toContain("<title>Chart</title>");
    expect(cleanLegitimate).toContain(
      "<metadata><author>Linger</author></metadata>",
    );
    expect(cleanLegitimate).toContain("url(#g1)");
    expect(cleanLegitimate).toContain("A &amp; B");
  });

  it("handles nested brackets, unclosed preview blocks, long namespaces, ref images, and SVG DTD/PI stress inputs in linear time in node fallback (#2991)", () => {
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

    const longNs = `${"a".repeat(4000)}:style`;
    const nsStress = `<${longNs}>${`</${"a".repeat(4000)}x>`.repeat(6)}</${longNs}><img src=x onerror="void(0)">`;
    expect(stripLingerPreviewScriptsFromHtml(nsStress)).not.toMatch(
      /onerror/iu,
    );

    const repeatedStylePrefix = `<style>${"</stylex>".repeat(3000)}a{color:red}</style/x><img src=x onerror="void(0)">`;
    expect(stripLingerPreviewScriptsFromHtml(repeatedStylePrefix)).not.toMatch(
      /onerror/iu,
    );

    const repeatedSvgPis = `<!DOCTYPE svg [${"<?pi don't ]> ?>".repeat(2000)}]><svg xmlns="http://www.w3.org/2000/svg">${'<?pi x="1"?>'.repeat(2000)}<rect width="1" height="1"/></svg>`;
    expect(sanitizeSvgForOfflineExport(repeatedSvgPis)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
    );

    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
