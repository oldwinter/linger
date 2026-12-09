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
    const searchIndex = JSON.parse(
      await readFile(path.join(outDir, "search-index.json"), "utf8"),
    ) as Array<{ slug: string; body_text: string }>;
    const graph = JSON.parse(
      await readFile(path.join(outDir, "graph.json"), "utf8"),
    ) as {
      nodes: Array<{ slug: string }>;
      edges: Array<{ source: string; target: string }>;
    };

    // Strict CSP, boundary banner, zero external CDN links!
    for (const html of [indexHtml, archHtml, guideHtml]) {
      expect(html).toContain(STATIC_HTML_CSP);
      expect(html).toContain("Public Snapshot Only");
      expect(html).toContain("\u4ec5\u57fa\u4e8e\u516c\u5f00\u5feb\u7167");
      expect(html).not.toMatch(/https?:\/\/(?:cdn|fonts|unpkg|jsdelivr)/iu);
      expect(html).not.toContain("projects/secret");
    }

    // Light & Dark CSS variables + manual theme toggle support.
    expect(css).toContain("prefers-color-scheme: dark");
    expect(css).toContain('data-theme="dark"');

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
});
