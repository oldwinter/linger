export const FIXTURE_PNG = "data:image/png;base64,AA==";
export const FIXTURE_SAFE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
export const FIXTURE_EXT = "https://example.invalid/track.png";
export const FIXTURE_SAFE_URL = "https://docs.example.invalid/page";
export const FIXTURE_SVG_OPEN = '<svg xmlns="http://www.w3.org/2000/svg">';
export const FIXTURE_RECT = '<rect width="10" height="10"/>';

const E999 = "😀".repeat(999);
const PY_FENCE = "```py\ndef a():\n    pass\n\n\ndef b():\n    pass\n```";

export const MD_STRIP_EXACT_CASES: readonly (readonly [string, string])[] = [
  ["[a [b]](javascript:void(0))", "a [b]"],
  [`[![alt](${FIXTURE_PNG})](javascript:void(0))`, `![alt](${FIXTURE_PNG})`],
  ["[foo\\]](javascript:void(0))", "foo\\]"],
  ["[click\nhere](javascript:void(0))", "click\nhere"],
  ["[ref]:\njavascript:void(0)", ""],
  ["[click](javascript\\:void(0))", "click"],
  [`![a [b]](${FIXTURE_EXT})`, "a [b]"],
  [
    `[![alt](${FIXTURE_EXT})](${FIXTURE_SAFE_URL})`,
    `[alt](${FIXTURE_SAFE_URL})`,
  ],
  [`[![alt](${FIXTURE_EXT})](javascript:void(0))`, "alt"],
  ['[click](\n  javascript:void(0)\n  "multiline\ntitle"\n)', "click"],
  [
    "![nested \\[img\\]](https\\://example.invalid/track.png)",
    "nested \\[img\\]",
  ],
  ["[click](<javascript\\:void(0)>)", "click"],
  ["[foo\\\\](javascript:void(0))", "foo\\\\"],
  ["[`]`](javascript:void(0))", "`]`"],
  ["a<b[click](javascript:void(0))>c", "a<bclick>c"],
  [`![alt][ext]\n\n[ext]: ${FIXTURE_EXT}`, "alt"],
  [`![ext][]\n\n[ext]: ${FIXTURE_EXT}`, "ext"],
  [`![ext]\n\n[ext]: ${FIXTURE_EXT}`, "ext"],
  [`![ALT][  EXT  ]\n\n[ext]:\n  ${FIXTURE_EXT}`, "ALT"],
  [`![alt][ß]\n\n[SS]: ${FIXTURE_EXT}`, "alt"],
  [`![alt][ẞ]\n\n[ss]: ${FIXTURE_EXT}`, "alt"],
  [`![alt][ς]\n\n[Σ]: ${FIXTURE_EXT}`, "alt"],
  [`![alt][ﬁ]\n\n[FI]: ${FIXTURE_EXT}`, "alt"],
  [`![alt][İ]\n\n[i\u0307]: ${FIXTURE_EXT}`, "alt"],
  [`![alt][ı]\n\n[ı]: ${FIXTURE_EXT}`, "alt"],
  [`![alt][a\u00a0\t b]\n\n[a  b]: ${FIXTURE_EXT}`, "alt"],
  [`![a [b]][ext]\n\n[ext]: ${FIXTURE_EXT}`, "a [b]"],
  [
    `[![alt][ext]](${FIXTURE_SAFE_URL})\n\n[ext]: ${FIXTURE_EXT}`,
    `[alt](${FIXTURE_SAFE_URL})`,
  ],
  [
    `See [Download][s] and ![Preview][s].\n\n[s]: ${FIXTURE_EXT}`,
    `See [Download][s] and Preview.\n\n[s]: ${FIXTURE_EXT}`,
  ],
  [
    `    [x]: ${FIXTURE_PNG}\n\n![tracker][x]\n\n[x]: ${FIXTURE_EXT}`,
    `    [x]: ${FIXTURE_PNG}\n\ntracker`,
  ],
  [
    `\t[x]: ${FIXTURE_PNG}\n\n![tracker][x]\n\n[x]: ${FIXTURE_EXT}`,
    `\t[x]: ${FIXTURE_PNG}\n\ntracker`,
  ],
  [
    `>     [x]: ${FIXTURE_PNG}\n\n![tracker][x]\n\n[x]: ${FIXTURE_EXT}`,
    `>     [x]: ${FIXTURE_PNG}\n\ntracker`,
  ],
  [
    `<div>\n[x]: ${FIXTURE_PNG}\n</div>\n\n![alt][x]\n\n[x]: ${FIXTURE_EXT}`,
    `<div>\n[x]: ${FIXTURE_PNG}\n</div>\n\nalt`,
  ],
  [
    `<pre>\n[x]: ${FIXTURE_PNG}\n</pre>\n\n![alt][x]\n\n[x]: ${FIXTURE_EXT}`,
    `<pre>\n[x]: ${FIXTURE_PNG}\n</pre>\n\nalt`,
  ],
  [
    `<!--\n[x]: ${FIXTURE_PNG}\n-->\n\n![alt][x]\n\n[x]: ${FIXTURE_EXT}`,
    `<!--\n[x]: ${FIXTURE_PNG}\n-->\n\nalt`,
  ],
  [
    `<custom-card>\n[x]: ${FIXTURE_PNG}\n</custom-card>\n\n![alt][x]\n\n[x]: ${FIXTURE_EXT}`,
    `<custom-card>\n[x]: ${FIXTURE_PNG}\n</custom-card>\n\nalt`,
  ],
  [
    `<div>\n~~~\n</div>\n\n![alt][x]\n\n[x]: ${FIXTURE_EXT}`,
    `<div>\n~~~\n</div>\n\nalt`,
  ],
  [
    `> ~~~\n> [x]: ${FIXTURE_PNG}\n> ~~~\n\n![alt][x]\n\n[x]: ${FIXTURE_EXT}`,
    `> ~~~\n> [x]: ${FIXTURE_PNG}\n> ~~~\n\nalt`,
  ],
  [
    `~~~~\n[x]: ${FIXTURE_PNG}\n~~~\n[y]: ${FIXTURE_PNG}\n~~~~\n\n![alt][y]\n\n[y]: ${FIXTURE_EXT}`,
    `~~~~\n[x]: ${FIXTURE_PNG}\n~~~\n[y]: ${FIXTURE_PNG}\n~~~~\n\nalt`,
  ],
  [`![t][e]\n\n${PY_FENCE}\n\n[e]: ${FIXTURE_EXT}`, `t\n\n${PY_FENCE}`],
  [`[${"a".repeat(999)}]: javascript:void(0)\nKeep 999`, "Keep 999"],
  [`[${E999}]: javascript:void(0)\nKeep cp999`, "Keep cp999"],
  [`![${E999}]\n\n[${E999}]: ${FIXTURE_EXT}`, E999],
  [
    `> [${"a".repeat(500)}\n> ${"b".repeat(498)}]: javascript:void(0)\n> Keep bq999`,
    "> Keep bq999",
  ],
  ['[ref]:\njavascript:void(0)\n"t" trailing prose', '"t" trailing prose'],
  ["```inline```\n\n<script>x()</script>\n\nKeep", "```inline```\n\nKeep"],
  [
    "    ```ts\n    const a = 1;\n\n<script>evil()</script>\n\nKeep",
    "    ```ts\n    const a = 1;\n\nKeep",
  ],
  [
    '<script src="x" ```<script>literal()</script>```',
    "```<script>literal()</script>```",
  ],
  [
    "Compare a<b with ```x > y``` and <script>bad()</script>end",
    "Compare a<b with ```x > y``` and end",
  ],
  [
    '<a title="x" ```>``` <img src="x" onerror="void(0)">',
    '<a title="x" ```>``` <img src="x">',
  ],
  [
    "<template>x\n\n```<template>literal</template>```",
    "x\n\n```<template>literal</template>```",
  ],
  [
    `<style>a{color:red} \`code\` <img src="${FIXTURE_EXT}" onerror="void(0)"> Trailing`,
    "<style>a{color:red} `code` <img> Trailing",
  ],
  [
    `<style>body{background:url(${FIXTURE_EXT})} \`code\` Trailing prose`,
    "<style>body{background:none} `code` Trailing prose",
  ],
  [
    '<style data-linger-preview="1">`code` Trailing prose',
    "`code` Trailing prose",
  ],
  [
    `Before\n\n<template id="x"\n  data-y="1">\n  <b>hidden</b>\n</template>\n\nSafe prose`,
    "Before\n\nSafe prose",
  ],
  ['<template id="x"\nSafe prose', "Safe prose"],
];

export const MD_PROSE_BOUNDARY_CASES: readonly string[] = [
  `[${"a".repeat(1000)}]: javascript:void(0)\nKeep 1000`,
  `[${"😀".repeat(1000)}]: javascript:void(0)\nKeep cp1000`,
  `> [${"a".repeat(500)}\n> ${"b".repeat(499)}]: javascript:void(0)\n> Keep bq1000`,
  `![alt][ı]\n\n[i]: ${FIXTURE_EXT}`,
  `![alt][ı]\n\n[I]: ${FIXTURE_EXT}`,
  "[ref]: javascript:void(0) trailing prose\nNext line",
  '[ref]: javascript:void(0) "t" trailing prose\nNext line',
];

export const MD_LEGITIMATE_VERBATIM_CASES: readonly string[] = [
  "\\[literal\\](https://docs.example.invalid/not-a-link)",
  "[escaped \\] label](https://docs.example.invalid/guide)",
  "[escaped \\\\ backslash](https://docs.example.invalid/guide)",
  "[Balanced](https://docs.example.invalid/wiki/Markdown_(markup))",
  "[Escaped parens](https://docs.example.invalid/a\\(1\\))",
  '[Quoted title](https://docs.example.invalid/guide "Say \\"hello\\" (v2)")',
  "\\![escaped bang link](https://docs.example.invalid/page)",
  "[API [v2]](https://docs.example.invalid/api)",
  `[![Badge](${FIXTURE_SAFE_PNG})](https://docs.example.invalid/guide)`,
  `![Alt [text]](${FIXTURE_SAFE_PNG})`,
  `![Safe][ß]\n\n[SS]: ${FIXTURE_SAFE_PNG}`,
  "![Local Blob](blob:http://localhost/abc-123)",
  "matrix[i][j] = items[0][1] + (a + b)",
  "[Read the\nfull guide](https://docs.example.invalid/guide)",
  '[Guide](\n  https://docs.example.invalid/guide\n  "Docs\nTitle"\n)',
  'See [Architecture][arch].\n\n[arch]:\n  https://docs.example.invalid/arch\n  "Architecture Guide"',
  "> [Quoted\n> guide](https://docs.example.invalid/quote)\n>\n> [qref]:\n>   https://docs.example.invalid/qref",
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
  "<!-- Review note: [doc](https://docs.example.invalid/ref) -->\n\nBody text.",
  `<style>a{color:red}\n\n\`\`\`<style>body{background:url(${FIXTURE_EXT})}</style>\`\`\``,
  "<style>`code` Trailing prose",
];

export const HTML_STRIP_VECTOR_CASES: readonly string[] = [
  '<style>a{color:red}</style/x><img src=x onerror="void(0)">',
  '<style>a{color:red}</style foo><img src="https://example.invalid/t.png" onerror="void(0)">',
  '<style>a{color:red}</style attr="1>2"><img src=x onerror="void(0)">',
  '<style>body{background:url(https://example.invalid/bg.png)}</style/x><img src=x onerror="void(0)">',
  '<style><![CDATA[</style><img src=x onerror="void(0)">',
  '<![CDATA[x><img src=x onerror="void(0)">',
  '<![CDATA["x><img src=x onerror="void(0)">',
  '<div><svg><desc><![CDATA[x><img src="x" onerror="void(0)"></desc></svg></div>',
];

/** Exact parity cases producing identical output in jsdom and Node fallback. */
export const HTML_EXACT_PARITY_CASES: readonly (readonly [string, string])[] = [
  [
    '<style>a{color:red}</style foo="unclosed><img src=x onerror="void(0)">',
    "<style>a{color:red}</style>",
  ],
  [
    '<style id="linger-preview-css">.a{color:red}</style><p>Keep</p>',
    "<p>Keep</p>",
  ],
  [
    '<style data-linger-preview="1">.a{color:red}</style/x><p>Keep</p>',
    "<p>Keep</p>",
  ],
  [
    `<style/>a{background:url(${FIXTURE_EXT})}</style><p>Keep</p>`,
    "<style>a{background:none}</style><p>Keep</p>",
  ],
  [
    '<style data-linger-preview="1"/>.a{color:red}</style><p>Keep</p>',
    "<p>Keep</p>",
  ],
  ["<script/>x()</script><p>Keep</p>", "<p>Keep</p>"],
  ["<template/><b>x</b></template><p>Keep</p>", "<p>Keep</p>"],
  [
    '<p>Before</p>\n<template id="x"\n  data-y="1">\n  <b>hidden</b>\n</template>\n<p>Safe</p>',
    "<p>Before</p>\n\n<p>Safe</p>",
  ],
  [
    '<template title="a > b"\n  data-y="1">\n  <b>hidden</b>\n</template><p>Safe</p>',
    "<p>Safe</p>",
  ],
  [
    "<style>a{color:red}</STYLE><p>Trailing</p>",
    "<style>a{color:red}</style><p>Trailing</p>",
  ],
  ["<script>x()</script>Trailing prose", "Trailing prose"],
  ["<template><b>x</b></template>Trailing prose", "Trailing prose"],
  [
    '<style>.a::after { content: "A &amp; B &#x26;"; }</style><p>Keep</p>',
    '<style>.a::after { content: "A &amp; B &#x26;"; }</style><p>Keep</p>',
  ],
  [
    '<p style="content: &quot;A &amp;amp; B&quot;; color: navy">Keep</p>',
    '<p style="content: &quot;A &amp;amp; B&quot;; color: navy">Keep</p>',
  ],
  [
    `<p style="content: &quot;A &amp;amp; B&quot;; background: &#x75;rl(${FIXTURE_EXT})">Keep</p>`,
    '<p style="content: &quot;A &amp;amp; B&quot;; background: none">Keep</p>',
  ],
  [
    `<p style="content: &quot;&copy; 2026&quot;; background: url(${FIXTURE_EXT})">Keep</p>`,
    '<p style="content: &quot;\u00a9 2026&quot;; background: none">Keep</p>',
  ],
  [
    `<p style="content: &quot;&frac12; &frac14; &frac34; &sup2; &sup3; &larr; &lArr;&quot;; background: url(${FIXTURE_EXT})">Keep</p>`,
    '<p style="content: &quot;\u00bd \u00bc \u00be \u00b2 \u00b3 \u2190 \u21d0&quot;; background: none">Keep</p>',
  ],
  [
    `<p style="content: &quot;&amp;eacute; &amp;lArr;&quot;; background: url(${FIXTURE_EXT})">Keep</p>`,
    '<p style="content: &quot;&amp;eacute; &amp;lArr;&quot;; background: none">Keep</p>',
  ],
  [
    '<div><svg><style>.a::after { content: "A &amp; B &amp;amp; C"; }</style></svg></div>',
    '<div><svg><style>.a::after { content: "A &amp; B &amp;amp; C"; }</style></svg></div>',
  ],
  [
    '<div><svg><style>.a::after { content: "&copy; &COPY; &frac12; &sup2; &larr; &lArr; &rArr; &uArr; &dArr;"; }</style></svg></div>',
    '<div><svg><style>.a::after { content: "\u00a9 \u00a9 \u00bd \u00b2 \u2190 \u21d0 \u21d2 \u21d1 \u21d3"; }</style></svg></div>',
  ],
  [
    '<div><svg><style>.a::after { content: "&amp;copy; &amp;eacute; &amp;lArr;"; }</style></svg></div>',
    '<div><svg><style>.a::after { content: "&amp;copy; &amp;eacute; &amp;lArr;"; }</style></svg></div>',
  ],
  [
    '<div><svg><style><![CDATA[.a::after { content: "&eacute; &lArr;"; }]]></style></svg></div>',
    '<div><svg><style>.a::after { content: "&amp;eacute; &amp;lArr;"; }</style></svg></div>',
  ],
  [
    `<div><svg><style>.a::after { content: "&copy; 2026"; background: url(${FIXTURE_EXT}); }</style></svg></div>`,
    '<div><svg><style>.a::after { content: "\u00a9 2026"; background: none; }</style></svg></div>',
  ],
  [
    `<div><svg><text style="content: '&copy; 2026'; background: url(${FIXTURE_EXT})">T</text></svg></div>`,
    `<div><svg><text style="content: '\u00a9 2026'; background: none">T</text></svg></div>`,
  ],
  [
    `<div><svg><style><![CDATA[.a::after { content: "</style>"; background: url(${FIXTURE_EXT}); }]]></style><rect/></svg></div>`,
    `<div><svg><style>.a::after { content: "&lt;/style&gt;"; background: none; }</style><rect/></svg></div>`,
  ],
  [
    "<div><svg><text><![CDATA[Safe <script>literal</script> & 1 < 2]]></text></svg></div>",
    "<div><svg><text>Safe &lt;script&gt;literal&lt;/script&gt; &amp; 1 &lt; 2</text></svg></div>",
  ],
];

export const SVG_META_STRIP_CASES: readonly string[] = [
  `<?xml version="1.0" encoding="UTF-8"?>\n<?xml-stylesheet type="text/css" href="https://example.invalid/p.css"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "https://example.invalid/svg11.dtd">\n${FIXTURE_SVG_OPEN}${FIXTURE_RECT}</svg>`,
  `<!DOCTYPE svg [<!-- ]> --><!ENTITY ext SYSTEM "https://example.invalid/e.svg"><!ENTITY q "a]>b">]>${FIXTURE_SVG_OPEN}${FIXTURE_RECT}</svg>`,
  `<!DOCTYPE svg [<?pi don't break ]> ?><!ENTITY a "x]y'z">]>${FIXTURE_SVG_OPEN}${FIXTURE_RECT}</svg>`,
  `<!DOCTYPE svg [<?pi "unclosed ]> ?>]>${FIXTURE_SVG_OPEN}${FIXTURE_RECT}</svg>`,
];

export const SVG_EXACT_PARITY_CASES: readonly (readonly [string, string])[] = [
  [
    `${FIXTURE_SVG_OPEN}<?xml-stylesheet type="text/css" href="https://example.invalid/a.css"?><g><?custom-pi data="1"?>${FIXTURE_RECT}</g></svg>`,
    `${FIXTURE_SVG_OPEN}<g>${FIXTURE_RECT}</g></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style/>a{color:red}${FIXTURE_RECT}</svg>`,
    `${FIXTURE_SVG_OPEN}<style/>a{color:red}${FIXTURE_RECT}</svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style><![CDATA[.a::after { content: "</style>"; background: url(${FIXTURE_EXT}); }]]></style><desc>Safe</desc>${FIXTURE_RECT}</svg>`,
    `${FIXTURE_SVG_OPEN}<style>.a::after { content: "&lt;/style&gt;"; background: none; }</style><desc>Safe</desc>${FIXTURE_RECT}</svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style>body { background: u<![CDATA[rl("${FIXTURE_EXT}")]]>; }</style>${FIXTURE_RECT}</svg>`,
    `${FIXTURE_SVG_OPEN}<style>body { background: none; }</style>${FIXTURE_RECT}</svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style><!-- </style> -->.a { fill: red; }</style><desc>Safe</desc>${FIXTURE_RECT}</svg>`,
    `${FIXTURE_SVG_OPEN}<style>.a { fill: red; }</style><desc>Safe</desc>${FIXTURE_RECT}</svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style>.a::after { content: "A &amp;amp; B &amp; C"; }</style><desc>Safe</desc></svg>`,
    `${FIXTURE_SVG_OPEN}<style>.a::after { content: "A &amp;amp; B &amp; C"; }</style><desc>Safe</desc></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style>.a::after { content: "&#169; 2026"; }</style><desc>Safe</desc></svg>`,
    `${FIXTURE_SVG_OPEN}<style>.a::after { content: "\u00a9 2026"; }</style><desc>Safe</desc></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style>.a::after { content: "&amp;copy; 2026"; }</style><desc>Safe</desc></svg>`,
    `${FIXTURE_SVG_OPEN}<style>.a::after { content: "&amp;copy; 2026"; }</style><desc>Safe</desc></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style><![CDATA[.b::after { content: "A &amp; B"; }]]></style><desc>Safe</desc></svg>`,
    `${FIXTURE_SVG_OPEN}<style>.b::after { content: "A &amp;amp; B"; }</style><desc>Safe</desc></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style><![CDATA[.b::after { content: "&copy; 2026"; }]]></style><desc>Safe</desc></svg>`,
    `${FIXTURE_SVG_OPEN}<style>.b::after { content: "&amp;copy; 2026"; }</style><desc>Safe</desc></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<style>a{fill:red}</style   ><desc>Safe</desc></svg>`,
    `${FIXTURE_SVG_OPEN}<style>a{fill:red}</style><desc>Safe</desc></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<desc><![CDATA[Safe <text> & 1 < 2]]></desc><text>A &amp; B</text></svg>`,
    `${FIXTURE_SVG_OPEN}<desc><![CDATA[Safe <text> & 1 < 2]]></desc><text>A &amp; B</text></svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<desc><![CDATA[Safe <script>literal</script> & text]]></desc>${FIXTURE_RECT}</svg>`,
    `${FIXTURE_SVG_OPEN}<desc><![CDATA[Safe <script>literal</script> & text]]></desc>${FIXTURE_RECT}</svg>`,
  ],
  [
    `${FIXTURE_SVG_OPEN}<script><![CDATA[</script>]]><bad/></script><desc><![CDATA[Safe]]></desc></svg>`,
    `${FIXTURE_SVG_OPEN}<desc><![CDATA[Safe]]></desc></svg>`,
  ],
];

export function buildScaledRefImageDoc(count: number): {
  readonly input: string;
  readonly expected: string;
} {
  const safeRefs = Array.from({ length: count }, (_, i) => `![img${i}][s${i}]`);
  const safeDefs = Array.from(
    { length: count },
    (_, i) => `[s${i}]: ${FIXTURE_PNG}`,
  );
  const trailing = "Trailing summary stays intact.";
  const input = [
    safeRefs.join(" "),
    "![ext-banner][e0]",
    safeDefs.join("\n"),
    `[e0]: ${FIXTURE_EXT}`,
    trailing,
  ].join("\n\n");
  const expected = [
    safeRefs.join(" "),
    "ext-banner",
    safeDefs.join("\n"),
    trailing,
  ].join("\n\n");
  return { expected, input };
}
