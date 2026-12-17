import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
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
import { sha256Hex, VAULT_MANIFEST_FILENAME } from "./wiki-vault.js";

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const TOKEN = `th_agent_${"B".repeat(43)}`;

async function createEnv(
  handler: (req: Request) => Response | Promise<Response>,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "wiki-cli-cwd-"));
  const configDir = await mkdtemp(path.join(tmpdir(), "wiki-cli-cfg-"));
  tempRoots.push(cwd, configDir);
  const cliEnv = writeCliConfig(configDir, {
    url: "https://teamhub.test",
    token: TOKEN,
    scope: { kind: "room", id: "room_one" },
  });
  const requests: Request[] = [];
  const run = async (args: readonly string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, {
      cwd,
      env: cliEnv,
      fetch: async (input, init) => {
        const req = new Request(input, init);
        requests.push(req.clone());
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

describe("teamhub wiki sync & export-garden commands", () => {
  it("exports an Obsidian vault, detects local edits on pull, and blocks 3-way conflicts without overwriting", async () => {
    let remoteVersion = "version_v1";
    let remoteBody =
      "# Architecture\n\nSee [Alpha Project](../projects/alpha.md) for details.\n";
    let pulledPayloads: Array<{
      dry_run: boolean;
      edits: Array<{
        page_key: string;
        markdown: string;
        base_version_id?: string;
      }>;
    }> = [];

    const env = await createEnv(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/agent/v1/wiki/pages/export") {
        return Response.json({
          wiki_revision_id: `rev_${remoteVersion}`,
          published_at: "2026-12-06T12:00:00Z",
          pages: [
            {
              document_id: "document_arch_1",
              page_key: "topics/architecture.md",
              title: "Architecture",
              collection: "topics",
              version_id: remoteVersion,
              sha256: sha256Hex(remoteBody),
              size_bytes: Buffer.byteLength(remoteBody, "utf8"),
              updated_at: "2026-12-06T12:00:00Z",
              markdown: remoteBody,
            },
          ],
        });
      }
      if (url.pathname === "/api/agent/v1/wiki/pages/pull-corrections") {
        const body = (await req.json()) as (typeof pulledPayloads)[number];
        pulledPayloads.push(body);
        return Response.json({
          dry_run: body.dry_run,
          results: body.edits.map((e) => ({
            page_key: e.page_key,
            status: "applied",
            message: "Recorded correction source.",
            correction_document_id: "document_corr_1",
          })),
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const vaultDir = path.join(env.cwd, "vault");

    // 1. Initial export in Obsidian mode
    const first = await env.run([
      "wiki",
      "sync",
      "--dir",
      vaultDir,
      "--mode",
      "export",
      "--obsidian",
      "--json",
    ]);
    expect(first.code).toBe(0);
    const firstJson = JSON.parse(first.stdout);
    expect(firstJson.exported).toEqual(["topics/architecture.md"]);
    expect(firstJson.conflicts).toEqual([]);

    const archPath = path.join(vaultDir, "topics/architecture.md");
    const exportedText = await readFile(archPath, "utf8");
    expect(exportedText).toContain('linger_page_key: "topics/architecture.md"');
    expect(exportedText).toContain("[[projects/alpha|Alpha Project]]");
    expect(existsSync(path.join(vaultDir, VAULT_MANIFEST_FILENAME))).toBe(true);

    // 2. Edit locally and run bidirectional sync -> pulls canonical Markdown link back
    const edited = exportedText.replace(
      "for details.",
      "for details and updated fact.",
    );
    await writeFile(archPath, edited, "utf8");

    const pullRes = await env.run([
      "wiki",
      "sync",
      "--dir",
      vaultDir,
      "--mode",
      "pull",
      "--summary",
      "Added updated fact",
      "--json",
    ]);
    expect(pullRes.code).toBe(0);
    expect(pulledPayloads).toHaveLength(1);
    expect(pulledPayloads[0]!.edits[0]!.base_version_id).toBe("version_v1");
    expect(pulledPayloads[0]!.edits[0]!.markdown).toContain(
      "[Alpha Project](../projects/alpha.md)",
    );
    expect(pulledPayloads[0]!.edits[0]!.markdown).toContain("updated fact");

    // 3. Concurrent remote update while local still differs -> 3-way conflict, local file preserved!
    remoteVersion = "version_v2";
    remoteBody = "# Architecture\n\nRemote diverged fact.\n";
    pulledPayloads = [];
    const conflictRes = await env.run([
      "wiki",
      "sync",
      "--dir",
      vaultDir,
      "--mode",
      "bidirectional",
      "--json",
    ]);
    expect(conflictRes.code).toBe(0);
    const conflictJson = JSON.parse(conflictRes.stdout);
    expect(conflictJson.conflicts).toHaveLength(1);
    expect(conflictJson.conflicts[0].page_key).toBe("topics/architecture.md");
    expect(pulledPayloads).toHaveLength(0);
    expect(await readFile(archPath, "utf8")).toContain("updated fact");

    // 4. --force is rejected with --mode pull
    const badForce = await env.run([
      "wiki",
      "sync",
      "--dir",
      vaultDir,
      "--mode",
      "pull",
      "--force",
    ]);
    expect(badForce.code).not.toBe(0);
  });

  it("writes sanitized single-file Knowledge Garden export and refuses overwrite without --force", async () => {
    const env = await createEnv(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/agent/v1/wiki/garden/export") {
        return Response.json({
          blocked: false,
          pages: [
            {
              document_id: "document_1",
              page_key: "topics/adr.md",
              slug: "adr",
              title: "ADR",
              collection: "topics",
              updated_at: "2026-12-06T12:00:00Z",
              original_markdown: "# ADR\n\nalice@corp.io\n",
              sanitized_markdown:
                '---\ntitle: "ADR"\nslug: "adr"\nsanitized: true\n---\n\n# ADR\n\n[redacted-email]\n',
              redactions: [
                {
                  kind: "personal_emails",
                  count: 1,
                  description: "Redacted personal email addresses",
                },
              ],
            },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const outFile = path.join(env.cwd, "public/adr.md");
    const ok = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outFile,
      "--page",
      "topics/adr.md",
      "--json",
    ]);
    expect(ok.code).toBe(0);
    const written = await readFile(outFile, "utf8");
    expect(written).toContain("[redacted-email]");
    expect(written).not.toContain("alice@corp.io");

    const dup = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outFile,
      "--page",
      "topics/adr.md",
    ]);
    expect(dup.code).not.toBe(0);
  });

  it("hard-blocks Knowledge Garden export on HTTP 422 secret scan without writing any file", async () => {
    const env = await createEnv(async () =>
      Response.json(
        {
          blocked: true,
          code: "SECRET_SCAN_BLOCKED",
          message: "Export blocked: detected 1 potential secret finding(s).",
          findings: [
            {
              file: "topics/leaky.md",
              line: 3,
              column: 16,
              rule: "openai_api_key",
              severity: "critical",
              masked_location: "topics/leaky.md:3:16 [redacted 38 chars]",
            },
          ],
        },
        { status: 422 },
      ),
    );

    const outDir = path.join(env.cwd, "garden-blocked");
    const res = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outDir,
      "--collection",
      "topics",
      "--json",
    ]);
    expect(res.code).not.toBe(0);
    expect(existsSync(outDir)).toBe(false);
    expect(res.stdout + res.stderr).toContain("openai_api_key");
  });

  it("hard-blocks client-side if server payload unexpectedly still contains a credential", async () => {
    const fakeSecret = "sk" + "-proj-" + "Zx9Y8w".repeat(5);
    const env = await createEnv(async () =>
      Response.json({
        blocked: false,
        pages: [
          {
            document_id: "document_1",
            page_key: "topics/surprise.md",
            slug: "surprise",
            title: "Surprise",
            collection: "topics",
            updated_at: "2026-12-06T12:00:00Z",
            original_markdown: "# Surprise\n",
            sanitized_markdown: `# Surprise\n\ntoken=${fakeSecret}\n`,
            redactions: [],
          },
        ],
      }),
    );

    const outFile = path.join(env.cwd, "should-not-exist.md");
    const res = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outFile,
      "--page",
      "topics/surprise.md",
      "--json",
    ]);
    expect(res.code).not.toBe(0);
    expect(existsSync(outFile)).toBe(false);
    expect(res.stdout + res.stderr).not.toContain(fakeSecret);
  });

  it("sanitizes page.collection to prevent path traversal on slug collisions (#606)", async () => {
    const env = await createEnv(async () =>
      Response.json({
        blocked: false,
        pages: [
          {
            document_id: "doc_1",
            page_key: "topics/note.md",
            slug: "note",
            title: "Note 1",
            collection: "topics",
            updated_at: "2026-12-08T12:00:00Z",
            original_markdown: "# Note 1\n",
            sanitized_markdown: "# Note 1\n",
            redactions: [],
          },
          {
            document_id: "doc_2",
            page_key: "topics/note-2.md",
            slug: "note",
            title: "Note 2",
            collection: "../../escaped",
            updated_at: "2026-12-08T12:00:00Z",
            original_markdown: "# Note 2\n",
            sanitized_markdown: "# Note 2\n",
            redactions: [],
          },
        ],
      }),
    );

    const outDir = path.join(env.cwd, "nested/garden");
    const escapedTarget = path.resolve(outDir, "../../escaped-note.md");
    const res = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outDir,
      "--force",
      "--json",
    ]);
    expect(res.code).toBe(0);
    expect(existsSync(escapedTarget)).toBe(false);
    const parsed = JSON.parse(res.stdout) as {
      pages: Array<{ output_path: string }>;
    };
    expect(parsed.pages).toHaveLength(2);
    for (const p of parsed.pages) {
      const rel = path.relative(path.resolve(outDir), p.output_path);
      expect(rel.startsWith("..")).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
      expect(existsSync(p.output_path)).toBe(true);
    }
    expect(await readFile(path.join(outDir, "escaped-note.md"), "utf8")).toBe(
      "# Note 2\n",
    );
  });

  it("deduplicates 3+ colliding slugs in the same collection without EEXIST crash or --force silent overwrite (#606)", async () => {
    const pagesPayload = [1, 2, 3, 4].map((idx) => ({
      document_id: `doc_cjk_${idx}`,
      page_key: `topics/cjk-${idx}.md`,
      slug: "wiki-page",
      title: `\u4e2d\u6587\u9875\u9762 ${idx}`,
      collection: "topics",
      updated_at: "2026-12-08T12:00:00Z",
      original_markdown: `Page ${idx} content\n`,
      sanitized_markdown: `Page ${idx} content\n`,
      redactions: [],
    }));
    const env = await createEnv(async () =>
      Response.json({ blocked: false, pages: pagesPayload }),
    );

    // Without --force: must succeed without EEXIST crash.
    const outNoForce = path.join(env.cwd, "garden-no-force");
    const res1 = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outNoForce,
      "--json",
    ]);
    expect(res1.code).toBe(0);
    const parsed1 = JSON.parse(res1.stdout) as {
      pages: Array<{ output_path: string }>;
    };
    const names1 = parsed1.pages.map((p) => path.basename(p.output_path));
    expect(names1).toEqual([
      "wiki-page.md",
      "topics-wiki-page.md",
      "topics-wiki-page-2.md",
      "topics-wiki-page-3.md",
    ]);

    // With --force: all 4 pages must remain distinct and none silently overwritten.
    const outForce = path.join(env.cwd, "garden-force");
    const res2 = await env.run([
      "wiki",
      "export-garden",
      "--output",
      outForce,
      "--force",
      "--json",
    ]);
    expect(res2.code).toBe(0);
    expect(await readFile(path.join(outForce, "wiki-page.md"), "utf8")).toBe(
      "Page 1 content\n",
    );
    expect(
      await readFile(path.join(outForce, "topics-wiki-page.md"), "utf8"),
    ).toBe("Page 2 content\n");
    expect(
      await readFile(path.join(outForce, "topics-wiki-page-2.md"), "utf8"),
    ).toBe("Page 3 content\n");
    expect(
      await readFile(path.join(outForce, "topics-wiki-page-3.md"), "utf8"),
    ).toBe("Page 4 content\n");
  });

  it("blocks wiki sync --dir targeting .git or traversing a symlinked subdirectory into .git/hooks (#1651)", async () => {
    const body = "# Architecture\n\nSafe body.\n";
    const env = await createEnv(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/agent/v1/wiki/pages/export") {
        return Response.json({
          wiki_revision_id: "rev_1",
          published_at: "2026-12-16T00:00:00Z",
          pages: [
            {
              document_id: "doc_1",
              page_key: "topics/injected.md",
              title: "Injected",
              collection: "topics",
              version_id: "v1",
              sha256: sha256Hex(body),
              size_bytes: Buffer.byteLength(body, "utf8"),
              updated_at: "2026-12-16T00:00:00Z",
              markdown: body,
            },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const gitDir = path.join(env.cwd, ".git");
    const hooksDir = path.join(gitDir, "hooks");
    await mkdir(hooksDir, { recursive: true });

    const directGit = await env.run([
      "wiki",
      "sync",
      "--dir",
      ".git",
      "--mode",
      "export",
    ]);
    expect(directGit.code).not.toBe(0);
    expect(existsSync(path.join(gitDir, VAULT_MANIFEST_FILENAME))).toBe(false);
    expect(existsSync(path.join(gitDir, "topics", "injected.md"))).toBe(false);

    if (process.platform !== "win32") {
      const vaultDir = path.join(env.cwd, "vault");
      await mkdir(vaultDir, { recursive: true });
      await symlink(hooksDir, path.join(vaultDir, "topics"));

      const symlinkSubdir = await env.run([
        "wiki",
        "sync",
        "--dir",
        "vault",
        "--mode",
        "export",
      ]);
      expect(symlinkSubdir.code).not.toBe(0);
      expect(await readdir(hooksDir)).toEqual([]);
    }
  });

  it("blocks wiki export-garden --output targeting .git or symlinked ancestor into .git/hooks (#1651)", async () => {
    const env = await createEnv(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/agent/v1/wiki/garden/export") {
        return Response.json({
          blocked: false,
          pages: [
            {
              document_id: "doc_1",
              page_key: "topics/injected.md",
              slug: "injected",
              title: "Injected",
              collection: "topics",
              updated_at: "2026-12-16T00:00:00Z",
              original_markdown: "# Injected\n",
              sanitized_markdown: "# Injected\n\nBody.\n",
              redactions: [],
            },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const gitDir = path.join(env.cwd, ".git");
    const hooksDir = path.join(gitDir, "hooks");
    await mkdir(hooksDir, { recursive: true });

    const directGitHtml = await env.run([
      "wiki",
      "export-garden",
      "--output",
      ".git",
      "--bundle",
      "static-html",
      "--force",
    ]);
    expect(directGitHtml.code).not.toBe(0);
    expect(existsSync(path.join(gitDir, "index.html"))).toBe(false);

    if (process.platform !== "win32") {
      await symlink(gitDir, path.join(env.cwd, "link_to_git"));

      for (const extraArgs of [
        ["--output", "link_to_git/hooks", "--force"],
        ["--output", "link_to_git/hooks/injected.md", "--force"],
        ["--output", "link_to_git/hooks", "--bundle", "static-html", "--force"],
        ["--output", "link_to_git/hooks", "--bundle", "quartz", "--force"],
      ]) {
        const res = await env.run(["wiki", "export-garden", ...extraArgs]);
        expect(res.code).not.toBe(0);
      }
      expect(await readdir(hooksDir)).toEqual([]);
    }
  });

  it("handles null/array manifests cleanly and refuses symlinked manifest during wiki sync (#1765)", async () => {
    const env = await createEnv(async () =>
      Response.json({
        wiki_revision_id: "rev_1",
        published_at: "2026-12-17T00:00:00Z",
        pages: [],
      }),
    );
    const vaultDir = path.join(env.cwd, "vault");
    await mkdir(vaultDir, { recursive: true });
    const manifestPath = path.join(vaultDir, VAULT_MANIFEST_FILENAME);

    for (const payload of [
      "null",
      JSON.stringify({ schema_version: 1, pages: [null] }),
    ]) {
      await writeFile(manifestPath, payload, "utf8");
      const res = await env.run([
        "wiki",
        "sync",
        "--dir",
        vaultDir,
        "--mode",
        "export",
      ]);
      expect(res.code, payload).toBe(2);
      expect(res.stderr).not.toContain("TypeError");
      expect(res.stderr).toMatch(/Unsupported vault manifest format/i);
    }

    if (process.platform !== "win32") {
      await rm(manifestPath, { force: true });
      const outsideSecret = path.join(env.cwd, "outside.json");
      await writeFile(
        outsideSecret,
        JSON.stringify({
          schema_version: 1,
          wiki_revision_id: "LEAKED_FROM_OUTSIDE",
          link_format: "markdown",
          updated_at: "2026-12-17T00:00:00Z",
          pages: {},
        }),
        "utf8",
      );
      await symlink(outsideSecret, manifestPath);
      const res = await env.run([
        "wiki",
        "sync",
        "--dir",
        vaultDir,
        "--mode",
        "export",
      ]);
      expect(res.code).toBe(2);
      expect(res.stdout + res.stderr).not.toContain("LEAKED_FROM_OUTSIDE");
    }
  });
});
