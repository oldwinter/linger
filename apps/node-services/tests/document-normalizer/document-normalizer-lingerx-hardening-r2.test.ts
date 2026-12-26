import { describe, expect, it } from "vitest";

import { extractSvgTextBlocks } from "../../src/document-normalizer/document-normalizer-lingerx.js";

describe("SVG scanner Round 5 hardening (forbidden inner tags, attribute state machine, prefixed text)", () => {
  it.each([
    [
      "nested <foo> attribute smuggling </script> inside <script>",
      '<svg><script><foo a="</script>"><text>LEAK</text></script></svg>',
      [],
    ],
    [
      "nested <foo> attribute smuggling </style> inside <style>",
      '<svg><style><foo a="</style>"><title>LEAK</title></style></svg>',
      [],
    ],
    [
      "nested <foo> attribute smuggling </metadata> inside <metadata>",
      '<svg><metadata><foo a="</metadata>"><desc>LEAK</desc></metadata></svg>',
      [],
    ],
    [
      'malformed closing </script foo="</script>"> inside <script>',
      '<svg><script></script foo="</script>"><text>LEAK</text></script></svg>',
      [],
    ],
    [
      "nested <foo> attribute smuggling </script> inside <script> within <text>",
      '<svg><text>SAFE<script><foo a="</script>"><text>LEAK</text></script></text></svg>',
      ["SAFE"],
    ],
    [
      "nested <foo a=</script> absorbs </script> inside <script>",
      "<svg><script><foo a=</script><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "nested <foo a=</style> absorbs </style> inside <style>",
      "<svg><style><foo a=</style><title>LEAK</title></style></svg>",
      [],
    ],
    [
      "nested <foo a=</metadata> absorbs </metadata> inside <metadata>",
      "<svg><metadata><foo a=</metadata><desc>LEAK</desc></metadata></svg>",
      [],
    ],
    [
      'nested <foo a="x"</script> absorbs </script> inside <script>',
      '<svg><script><foo a="x"</script><text>LEAK</text></script></svg>',
      [],
    ],
    [
      "malformed closing </foo </script> absorbs </script> inside <script>",
      "<svg><script></foo </script><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "non-boundary <foo@</script> absorbs </script> inside <script>",
      "<svg><script><foo@</script><text>LEAK</text></script></svg>",
      [],
    ],
    [
      'non-boundary <foo"</script> fails closed inside <script>',
      '<svg><script><foo"</script><text>LEAK</text></script></svg>',
      [],
    ],
    [
      'nested <foo a="<!--<foo/>]]>"</script> absorbs </script> inside <script>',
      '<svg><script><foo a="<!--<foo/>]]>"</script><text>LEAK</text></script></svg>',
      [],
    ],
    [
      "bogus end tag </ </script> absorbs </script> inside <script>",
      "<svg><script></ </script><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "bogus markup decl <!x</script> absorbs </script> inside <script>",
      "<svg><script><!x</script><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "benign JS comparisons and string literals inside <script>",
      '<svg><script>if (a<b && c>d) { const s = "ok"; }</script><text>OK</text></svg>',
      ["OK"],
    ],
    [
      "benign spaced JS < comparisons inside <script>",
      '<svg><script>if (a < b && c < d) { const s = "ok"; }</script><text>OK</text></svg>',
      ["OK"],
    ],
    [
      "benign unspaced JS < comparisons wrapped in CDATA inside <script>",
      '<svg><script><![CDATA[if (a<b && c<d) { const s = "ok"; }]]></script><text>OK</text></svg>',
      ["OK"],
    ],
  ])(
    "handles forbidden inner tags quote-aware: %s",
    (_label, svg, expected) => {
      expect(extractSvgTextBlocks(svg)).toEqual(expected);
    },
  );

  it.each([
    [
      "<script a= /> is not self-closing",
      "<svg><script a= /><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "<script a=  /> is not self-closing",
      "<svg><script a=  /><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "<script a = /> is not self-closing",
      "<svg><script a = /><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "<style a= /> is not self-closing",
      "<svg><style a= /><title>LEAK</title></style></svg>",
      [],
    ],
    [
      "<metadata a= /> is not self-closing",
      "<svg><metadata a= /><desc>LEAK</desc></metadata></svg>",
      [],
    ],
    [
      "inner <script a= /> inside <text> is not self-closing",
      "<svg><text>SAFE<script a= /><text>LEAK</text></script></text></svg>",
      ["SAFE"],
    ],
    [
      '<script a=x"y"/> unquoted attribute with embedded double quotes is not self-closing',
      '<svg><script a=x"y"/><text>LEAK</text></script></svg>',
      [],
    ],
    [
      "<script a=x'y'/> unquoted attribute with embedded single quotes is not self-closing",
      "<svg><script a=x'y'/><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "<script //> double slash is not self-closing",
      "<svg><script //><text>LEAK</text></script></svg>",
      [],
    ],
    [
      "valid self-closing <script/> preserves subsequent text",
      "<svg><script/><text>OK</text></svg>",
      ["OK"],
    ],
    [
      "valid self-closing <script /> preserves subsequent text",
      "<svg><script /><text>OK</text></svg>",
      ["OK"],
    ],
    [
      'valid self-closing <script src="x.js"/> preserves subsequent text',
      '<svg><script src="x.js"/><text>OK</text></svg>',
      ["OK"],
    ],
    [
      'valid self-closing <script src="x.js" /> preserves subsequent text',
      '<svg><script src="x.js" /><text>OK</text></svg>',
      ["OK"],
    ],
  ])(
    "enforces attribute-value state machine for self-closing tags: %s",
    (_label, svg, expected) => {
      expect(extractSvgTextBlocks(svg)).toEqual(expected);
    },
  );

  it("extracts namespace-prefixed <svg:title>, <svg:desc>, <svg:text>, and <svg:tspan>", () => {
    expect(
      extractSvgTextBlocks(
        '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:text>OK</svg:text></svg:svg>',
      ),
    ).toEqual(["OK"]);

    expect(
      extractSvgTextBlocks(
        '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:text><svg:tspan x="0" dy="0">Line 1</svg:tspan><svg:tspan x="0" dy="1.2em">Line 2</svg:tspan></svg:text><svg:title>Doc Title</svg:title><svg:desc>Doc Desc</svg:desc></svg:svg>',
      ),
    ).toEqual(["Doc Title", "Doc Desc", "Line 1\nLine 2"]);

    // Unclosed prefixed text tag does not suppress a distinct closed prefixed text tag.
    expect(
      extractSvgTextBlocks(
        '<svg:svg xmlns:svg="http://www.w3.org/2000/svg" xmlns:a="http://www.w3.org/2000/svg"><a:text>UNCLOSED<svg:text>OK</svg:text></svg:svg>',
      ),
    ).toEqual(["OK"]);
    expect(
      extractSvgTextBlocks(
        '<svg:svg xmlns:svg="http://www.w3.org/2000/svg" xmlns:a="http://www.w3.org/2000/svg"><svg:text>UNCLOSED<a:text>OK</a:text></svg:svg>',
      ),
    ).toEqual(["OK"]);
  });

  it("stays linear O(n) on 100 KB nested forbidden inner tags, distinct unclosed prefixed tags, and interleaved stale closes", () => {
    const repeatedInnerTag = `<svg><script>${'<foo a="</script>">'.repeat(5_500)}<text>LEAK</text></script></svg>`;
    const repeatedMalformedClose = `<svg><script>${'</script foo="</script>">'.repeat(4_200)}<text>LEAK</text></script></svg>`;
    const distinctUnclosedPrefixed = `<svg>${Array.from({ length: 8_000 }, (_, k) => `<p${k}:text>`).join("")}</svg>`;
    const interleavedText = `<svg>${Array.from({ length: 4_000 }, (_, k) => `<p${k}:text></p${k + 1}:text>`).join("")}</svg>`;
    const interleavedTitle = `<svg>${Array.from({ length: 4_000 }, (_, k) => `<p${k}:title></p${k + 1}:title>`).join("")}</svg>`;
    const interleavedDesc = `<svg>${Array.from({ length: 4_000 }, (_, k) => `<p${k}:desc></p${k + 1}:desc>`).join("")}</svg>`;

    const t0 = performance.now();
    expect(extractSvgTextBlocks(repeatedInnerTag)).toEqual([]);
    expect(extractSvgTextBlocks(repeatedMalformedClose)).toEqual([]);
    expect(extractSvgTextBlocks(distinctUnclosedPrefixed)).toEqual([]);
    expect(extractSvgTextBlocks(interleavedText)).toEqual([]);
    expect(extractSvgTextBlocks(interleavedTitle)).toEqual([]);
    expect(extractSvgTextBlocks(interleavedDesc)).toEqual([]);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
  });

  it.each([
    [
      "top-level bogus comment absorbs <text>",
      "<svg><!x<text>HIDDEN</text></svg>",
      [],
    ],
    [
      "bogus comment inside <text> absorbs </text>",
      "<svg><text>SAFE<!xHIDDEN</text></svg>",
      [],
    ],
    [
      "bogus comment inside <title> absorbs </title>",
      "<svg><title>SAFE<!xHIDDEN</title></svg>",
      [],
    ],
    [
      "bogus comment inside <desc> absorbs </desc>",
      "<svg><desc>SAFE<!xHIDDEN</desc></svg>",
      [],
    ],
    [
      "closed bogus comment inside <text> preserves surrounding text",
      "<svg><text>SAFE<!xHIDDEN>TAIL</text></svg>",
      ["SAFETAIL"],
    ],
    [
      "empty bogus comment <!> inside <text> preserves surrounding text",
      "<svg><text>SAFE<!>TAIL</text></svg>",
      ["SAFETAIL"],
    ],
    [
      "unterminated bogus comment at top level fails closed",
      "<svg><!xHIDDEN",
      [],
    ],
    [
      "unterminated bogus comment after valid <text> keeps only prior text",
      "<svg><text>OK</text><!xHIDDEN",
      ["OK"],
    ],
    [
      "valid DOCTYPE, comment, and CDATA remain unaffected alongside bogus comments",
      "<!DOCTYPE svg><svg><!-- ignored --><!xHIDDEN><text><![CDATA[A<B]]><!yHIDDEN>C</text></svg>",
      ["A<BC"],
    ],
  ])("skips HTML5 bogus comments: %s", (_label, svg, expected) => {
    expect(extractSvgTextBlocks(svg)).toEqual(expected);
  });

  it("stays linear O(n) on 100 KB repeated HTML5 bogus comments", () => {
    const repeatedUnterminatedTop = `<svg>${"<!x".repeat(34_000)}`;
    const repeatedClosedTop = `<svg>${"<!x>".repeat(25_000)}<text>OK</text></svg>`;
    const repeatedClosedInner = `<svg><text>${"<!x>".repeat(25_000)}OK</text></svg>`;
    const repeatedUnterminatedInner = `<svg><text>${"<!x".repeat(34_000)}</text></svg>`;
    const repeatedTextWithBogus = `<svg>${"<text><!x".repeat(12_000)}</svg>`;

    const t0 = performance.now();
    expect(extractSvgTextBlocks(repeatedUnterminatedTop)).toEqual([]);
    expect(extractSvgTextBlocks(repeatedClosedTop)).toEqual(["OK"]);
    expect(extractSvgTextBlocks(repeatedClosedInner)).toEqual(["OK"]);
    expect(extractSvgTextBlocks(repeatedUnterminatedInner)).toEqual([]);
    expect(extractSvgTextBlocks(repeatedTextWithBogus)).toEqual([]);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
  });
});
