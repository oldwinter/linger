import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import {
  buildGardenBundle,
  renderSafeGardenMarkdownHtml,
  STATIC_HTML_CSP,
} from "./wiki-garden-bundle.js";

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const TOKEN = `th_agent_${"C".repeat(43)}`;

async function createCliEnv(
  handler: (req: Request) => Response | Promise<Response>,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "garden-bundle-cwd-"));
  const configDir = await mkdtemp(path.join(tmpdir(), "garden-bundle-cfg-"));
  tempRoots.push(cwd, configDir);
  const cliEnv = writeCliConfig(configDir, {
    url: "https://teamhub.test",
    token: TOKEN,
    scope: { kind: "room", id: "room_one" },
  });
  const requests: { url: string; body: unknown }[] = [];
  const run = async (args: readonly string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, {
      cwd,
      env: cliEnv,
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const cloned = req.clone();
        let body: unknown;
        try {
          body = await cloned.json();
        } catch {
          body = null;
        }
        requests.push({ url: req.url, body });
        return await handler(req);
      },
      stdout: (s) => {
        out.push(s);
      },
      stderr: (s) => {
        err.push(s);
      },
    });
    return { code, stdout: out.join(""), stderr: err.join("") };
  };
  return { cwd, requests, run };
}

describe("wiki-garden-bundle XSS sanitization, offline static-html, quartz, and symlink protection", () => {
  it("strips raw <script>, <iframe>, on* handlers, and javascript:/data: URIs in static-html renderer", () => {
    const maliciousMd = [
      "# Safe Heading",
      "",
      '<script>alert("xss")</script>',
      '<iframe src="https://evil.test/frame"></iframe>',
      '<img src="x" onerror="alert(1)">',
      "Click [Evil JS](javascript:alert(1)) or [Evil Data](data:text/html,<script>alert(1)</script>).",
      "Link to [Approved](./approved.md) and [Secret Draft](./secret-draft.md) and [[unpublished/plan|Hidden]].",
      "Public [Docs](https://docs.example.org/guide).",
    ].join("\n");

    const html = renderSafeGardenMarkdownHtml(
      maliciousMd,
      new Set(["approved"]),
    );

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("onerror=");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    expect(html).not.toContain("secret-draft");
    expect(html).not.toContain("unpublished/plan");
    expect(html).toContain('href="./approved.html"');
    expect(html).toContain('href="https://docs.example.org/guide"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("exports an offline zero-CDN static-html bundle with CSP, Light/Dark CSS, boundary banner, search-index.json, and graph.json", async () => {
    const env = await createCliEnv(async () =>
      Response.json({
        blocked: false,
        pages: [
          {
            document_id: "doc_arch",
            page_key: "topics/architecture.md",
            slug: "architecture",
            title: "Architecture",
            collection: "topics",
            updated_at: "2026-12-09T12:00:00Z",
            original_markdown: "# Architecture\n",
            sanitized_markdown:
              '---\ntitle: "Architecture"\nslug: "architecture"\nsanitized: true\n---\n\n# Architecture\n\nSee [Guide](./guide.md) and [Secret](../projects/secret.md).\n',
            redactions: [],
          },
          {
            document_id: "doc_guide",
            page_key: "topics/guide.md",
            slug: "guide",
            title: "Guide",
            collection: "topics",
            updated_at: "2026-12-09T12:00:00Z",
            original_markdown: "# Guide\n",
            sanitized_markdown:
              '---\ntitle: "Guide"\nslug: "guide"\nsanitized: true\n---\n\n# Guide\n\nBack to [Architecture](./architecture.md).\n',
            redactions: [],
          },
        ],
      }),
    );

    const outDir = path.join(env.cwd, "static-site");
    const res = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outDir,
      "--bundle",
      "static-html",
      "--only-published",
      "--json",
    ]);
    expect(res.code).toBe(0);
    expect(
      (env.requests[0]?.body as { only_published?: boolean })?.only_published,
    ).toBe(true);

    const indexHtml = await readFile(path.join(outDir, "index.html"), "utf8");
    const archHtml = await readFile(
      path.join(outDir, "architecture.html"),
      "utf8",
    );
    const guideHtml = await readFile(path.join(outDir, "guide.html"), "utf8");
    const css = await readFile(path.join(outDir, "assets/style.css"), "utf8");
    const clientJs = await readFile(
      path.join(outDir, "assets/garden.js"),
      "utf8",
    );
    const searchIndex = JSON.parse(
      await readFile(path.join(outDir, "search-index.json"), "utf8"),
    ) as Array<{ slug: string; body_text: string }>;
    const graph = JSON.parse(
      await readFile(path.join(outDir, "graph.json"), "utf8"),
    ) as {
      nodes: Array<{ slug: string }>;
      edges: Array<{ source: string; target: string }>;
    };

    // Strict CSP (omitting frame-ancestors which browsers ignore inside <meta>), boundary banner, brand link, search empty state, typographic ellipsis, zero external CDN links!
    expect(STATIC_HTML_CSP).not.toContain("frame-ancestors");
    for (const html of [indexHtml, archHtml, guideHtml]) {
      expect(html).toContain(STATIC_HTML_CSP);
      expect(html).toContain("Public Snapshot Only");
      expect(html).toContain("\u4ec5\u57fa\u4e8e\u516c\u5f00\u5feb\u7167");
      expect(html).toContain('class="garden-brand"');
      expect(html).toContain('id="garden-search-empty"');
      expect(html).toContain("No matching published pages");
      expect(html).toContain(
        "\u65e0\u5339\u914d\u7684\u5df2\u516c\u5f00\u9875\u9762",
      );
      expect(html).toContain('placeholder="Filter published pages\u2026"');
      expect(html).not.toContain('placeholder="Filter published pages..."');
      expect(html).not.toMatch(/https?:\/\/(?:cdn|fonts|unpkg|jsdelivr)/iu);
      expect(html).not.toContain("projects/secret");
    }

    // Light & Dark CSS variables, color-scheme, dark brand contrast, focus rings, and 44px mobile touch targets.
    expect(css).toContain("color-scheme: light;");
    expect(css).toContain("color-scheme: dark;");
    expect(css).toContain(".garden-brand {");
    expect(css).toContain("color: var(--garden-ink);");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("min-height: 44px;");
    expect(css).toContain("prefers-color-scheme: dark");
    expect(css).toContain('data-theme="dark"');
    expect(clientJs).toContain("garden-search-empty");

    // Backlinks rendered cleanly on guide.html.
    expect(guideHtml).toContain("Backlinks");
    expect(guideHtml).toContain('href="./architecture.html"');

    // Search index & graph contain ONLY approved pages and edges.
    expect(searchIndex.map((e) => e.slug).sort()).toEqual([
      "architecture",
      "guide",
    ]);
    expect(JSON.stringify(searchIndex)).not.toContain("secret");
    expect(graph.nodes.map((n) => n.slug).sort()).toEqual([
      "architecture",
      "guide",
    ]);
    expect(graph.edges).toEqual([
      { source: "architecture", target: "guide" },
      { source: "guide", target: "architecture" },
    ]);
  });

  it("exports a Quartz v4 bundle without lint_warnings or unpublished links", async () => {
    const env = await createCliEnv(async () =>
      Response.json({
        blocked: false,
        pages: [
          {
            document_id: "doc_q1",
            page_key: "topics/quartz-note.md",
            slug: "quartz-note",
            title: "Quartz Note",
            collection: "topics",
            updated_at: "2026-12-09T12:00:00Z",
            original_markdown: "# Quartz Note\n",
            sanitized_markdown:
              '---\ntitle: "Quartz Note"\nlint_warnings:\n  - "hidden lint"\n---\n\n# Quartz Note\n\nRef [Secret](../projects/secret.md) and [[contacts/alice|Alice]].\n',
            redactions: [],
          },
        ],
      }),
    );

    const outDir = path.join(env.cwd, "quartz-out");
    const res = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outDir,
      "--bundle",
      "quartz",
      "--only-published",
      "--json",
    ]);
    expect(res.code).toBe(0);

    const indexMd = await readFile(
      path.join(outDir, "content/index.md"),
      "utf8",
    );
    const noteMd = await readFile(
      path.join(outDir, "content/topics/quartz-note.md"),
      "utf8",
    );
    expect(indexMd).toContain("[[topics/quartz-note|Quartz Note]]");
    expect(noteMd).toContain("draft: false");
    expect(noteMd).not.toContain("lint_warnings");
    expect(noteMd).not.toContain("hidden lint");
    expect(noteMd).not.toContain("projects/secret");
    expect(noteMd).not.toContain("contacts/alice");
  });

  it("refuses symlink overwrite via O_NOFOLLOW during bundle and markdown export", async () => {
    const env = await createCliEnv(async () =>
      Response.json({
        blocked: false,
        pages: [
          {
            document_id: "doc_sym",
            page_key: "topics/safe.md",
            slug: "safe",
            title: "Safe",
            collection: "topics",
            updated_at: "2026-12-09T12:00:00Z",
            original_markdown: "# Safe\n",
            sanitized_markdown: "# Safe\n\nClean.\n",
            redactions: [],
          },
        ],
      }),
    );

    const outsideSecret = path.join(env.cwd, "outside-victim.txt");
    await writeFile(outsideSecret, "ORIGINAL_SENSITIVE_CONTENT", "utf8");
    const outDir = path.join(env.cwd, "garden-symlink");
    await mkdir(outDir, { recursive: true });
    await symlink(outsideSecret, path.join(outDir, "safe.md"));

    const res = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outDir,
      "--force",
      "--json",
    ]);
    expect(res.code).not.toBe(0);
    expect(await readFile(outsideSecret, "utf8")).toBe(
      "ORIGINAL_SENSITIVE_CONTENT",
    );
  });

  it("fails closed with 0 files written if secret appears in title or bundle payload", async () => {
    const syntheticKey = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    const env = await createCliEnv(async () =>
      Response.json({
        blocked: false,
        pages: [
          {
            document_id: "doc_s1",
            page_key: "topics/clean.md",
            slug: "clean",
            title: `Leaky ${syntheticKey}`,
            collection: "topics",
            updated_at: "2026-12-09T12:00:00Z",
            original_markdown: "# Clean\n",
            sanitized_markdown: "# Clean\n\nBody.\n",
            redactions: [],
          },
        ],
      }),
    );

    const outDir = path.join(env.cwd, "blocked-static");
    const res = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outDir,
      "--bundle",
      "static-html",
      "--json",
    ]);
    expect(res.code).not.toBe(0);
    expect(existsSync(outDir)).toBe(false);
    expect(res.stdout + res.stderr).not.toContain(syntheticKey);
  });

  it("deduplicates colliding CJK slugs cleanly in buildGardenBundle", () => {
    const built = buildGardenBundle("static-html", [
      {
        document_id: "d1",
        page_key: "topics/cjk-1.md",
        slug: "wiki-page",
        title: "\u67b6\u6784\u4e00",
        collection: "topics",
        updated_at: "2026-12-09T12:00:00Z",
        sanitized_markdown: "# One\n",
      },
      {
        document_id: "d2",
        page_key: "topics/cjk-2.md",
        slug: "wiki-page",
        title: "\u67b6\u6784\u4e8c",
        collection: "topics",
        updated_at: "2026-12-09T12:00:00Z",
        sanitized_markdown: "# Two\n",
      },
    ]);
    expect(built.pageSlugs).toEqual(["wiki-page", "topics-wiki-page"]);
  });

  it("renders Markdown tables safely while stripping XSS payloads inside table cells", () => {
    const md = [
      "| Component | Status | Link |",
      "| --- | :---: | --- |",
      "| Search | **Ready** | [Guide](./guide.md) |",
      "| Attack | <script>alert(1)</script><img src=x onerror=alert(2)> | [Click](javascript:alert(3)) |",
    ].join("\n");
    const html = renderSafeGardenMarkdownHtml(md, new Set(["guide"]));
    expect(html).toContain('<div class="garden-table-wrap"><table>');
    expect(html).toContain(
      "<thead><tr><th>Component</th><th>Status</th><th>Link</th></tr></thead>",
    );
    expect(html).toContain("<td><strong>Ready</strong></td>");
    expect(html).toContain('<td><a href="./guide.html">Guide</a></td>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror=");
    expect(html).not.toContain("javascript:");
  });

  it("strips raw HTML tags, event handlers, and dangerous URIs in --bundle quartz while keeping fenced/inline code", () => {
    const built = buildGardenBundle("quartz", [
      {
        document_id: "doc_qxss",
        page_key: "topics/quartz-xss.md",
        slug: "quartz-xss",
        title: "Quartz XSS",
        collection: "topics",
        updated_at: "2026-12-09T12:00:00Z",
        sanitized_markdown: [
          "# Quartz XSS",
          "",
          '<script>alert("xss1")</script>',
          "<script>",
          "alert('multiline')",
          "</script>",
          '<iframe src="https://evil.test/frame"></iframe>',
          '<svg onload="alert(2)"><circle /></svg>',
          '<svg onload="alert(22)" />',
          '<object data="https://evil.test/a.swf"></object>',
          "<style>body{display:none}</style>",
          '<img src="x" onerror="alert(3)">',
          "Link [BadJS](javascript:alert(4)) and [BadData](data:text/html,<script>alert(5)</script>).",
          "Embed ![Secret](../projects/secret.md) and [RefBad][badref].",
          "Safe [Docs](https://docs.example.org/guide) and inline `<script>literal</script>`.",
          "",
          "[badref]: javascript:alert(6)",
          "",
          "```html",
          "<script>console.log('code-example')</script>",
          "```",
        ].join("\n"),
      },
    ]);
    const noteFile = built.files.find(
      (f) => f.relativePath === "content/topics/quartz-xss.md",
    );
    expect(noteFile).toBeTruthy();
    const content = noteFile!.content;
    const beforeFence = content.split("```html")[0] ?? "";
    const beforeFenceWithoutInlineCode = beforeFence.replace(
      "`<script>literal</script>`",
      "",
    );
    expect(beforeFenceWithoutInlineCode).not.toContain("<script");
    expect(beforeFenceWithoutInlineCode).not.toContain("<iframe");
    expect(beforeFenceWithoutInlineCode).not.toContain("<svg");
    expect(beforeFenceWithoutInlineCode).not.toContain("<object");
    expect(beforeFenceWithoutInlineCode).not.toContain("<style");
    expect(beforeFenceWithoutInlineCode).not.toContain("onerror=");
    expect(beforeFenceWithoutInlineCode).not.toContain("onload=");
    expect(beforeFenceWithoutInlineCode).not.toContain("javascript:");
    expect(beforeFenceWithoutInlineCode).not.toContain("data:text/html");
    expect(beforeFenceWithoutInlineCode).not.toContain("projects/secret");
    expect(beforeFenceWithoutInlineCode).not.toContain("BadJS)");
    expect(beforeFence).toContain("[Docs](https://docs.example.org/guide)");
    expect(beforeFence).toContain("`<script>literal</script>`");
    expect(content).toContain("<script>console.log('code-example')</script>");
  });

  it("escapes slash-attribute and newline-split HTML5 tags in --bundle quartz while keeping safe autolinks and math", () => {
    const built = buildGardenBundle("quartz", [
      {
        document_id: "doc_qxss_bypass",
        page_key: "topics/quartz-html5.md",
        slug: "quartz-html5",
        title: "Quartz HTML5 Edge Cases",
        collection: "topics",
        updated_at: "2026-12-09T12:00:00Z",
        sanitized_markdown: [
          "# Quartz HTML5 Edge Cases",
          "",
          '<a/href="javascript:alert(1)">click</a>',
          "<img src=x onerror",
          "=alert(1)>",
          "<iframe",
          'srcdoc="&#x3c;script&#x3e;alert(1)&#x3c;/script&#x3e;">',
          "<!-- raw html comment -->",
          "Math stays intact: a < b and 1 < 2.",
          "Autolink stays clickable: <https://docs.example.org/autolink>.",
          "Unsafe autolink neutralized: <javascript:alert(9)>.",
          'Inline code stays intact: `<a/href="javascript:alert(0)">code</a>`.',
          "",
          "```html",
          '<iframe\nsrcdoc="ok">',
          "```",
        ].join("\n"),
      },
    ]);

    const noteFile = built.files.find(
      (f) => f.relativePath === "content/topics/quartz-html5.md",
    );
    expect(noteFile).toBeTruthy();
    const content = noteFile!.content;
    const beforeFence = content.split("```html")[0] ?? "";
    const withoutInlineCode = beforeFence.replace(
      '`<a/href="javascript:alert(0)">code</a>`',
      "",
    );

    // Zero raw HTML tag, comment, or declaration openers survive outside code spans.
    expect(withoutInlineCode).not.toMatch(/<[a-z/!?]/iu);
    expect(withoutInlineCode).toContain("&lt;a/href=");
    expect(withoutInlineCode).toContain("&lt;img src=x onerror");
    expect(withoutInlineCode).toContain("&lt;iframe");
    expect(withoutInlineCode).toContain("&lt;!-- raw html comment -->");

    // Legitimate math, safe autolinks, inline code, and fenced code stay intact.
    expect(beforeFence).toContain("Math stays intact: a < b and 1 < 2.");
    expect(beforeFence).toContain(
      "[https://docs.example.org/autolink](https://docs.example.org/autolink)",
    );
    expect(beforeFence).toContain('`<a/href="javascript:alert(0)">code</a>`');
    expect(content).toContain('<iframe\nsrcdoc="ok">');
  });

  it("refuses symlinked --output directory for quartz, static-html, and nested missing subdirs without writing outside", async () => {
    const env = await createCliEnv(async () =>
      Response.json({
        blocked: false,
        pages: [
          {
            document_id: "doc_symdir",
            page_key: "topics/safe.md",
            slug: "safe",
            title: "Safe",
            collection: "topics",
            updated_at: "2026-12-09T12:00:00Z",
            original_markdown: "# Safe\n",
            sanitized_markdown: "# Safe\n\nClean.\n",
            redactions: [],
          },
        ],
      }),
    );

    const outsideTarget = path.join(env.cwd, "outside-real-dir");
    await mkdir(outsideTarget, { recursive: true });
    const symlinkOutput = path.join(env.cwd, "symlink-output");
    await symlink(outsideTarget, symlinkOutput);

    for (const bundle of ["quartz", "static-html", "markdown"] as const) {
      const res = await env.run([
        "wiki",
        "export-garden",
        "--output",
        symlinkOutput,
        "--bundle",
        bundle,
        "--force",
        "--json",
      ]);
      expect(res.code).not.toBe(0);
    }

    // Nested non-existent subdirectory beneath a symlinked parent must also fail closed.
    const nestedUnderSymlink = path.join(symlinkOutput, "nested", "out");
    const nestedRes = await env.run([
      "wiki",
      "export-garden",
      "--output",
      nestedUnderSymlink,
      "--bundle",
      "quartz",
      "--force",
      "--json",
    ]);
    expect(nestedRes.code).not.toBe(0);

    // Zero files or directories written into outsideTarget.
    expect(existsSync(path.join(outsideTarget, "content"))).toBe(false);
    expect(existsSync(path.join(outsideTarget, "assets"))).toBe(false);
    expect(existsSync(path.join(outsideTarget, "index.html"))).toBe(false);
    expect(existsSync(path.join(outsideTarget, "safe.md"))).toBe(false);
    expect(existsSync(path.join(outsideTarget, "nested"))).toBe(false);
  });
});
