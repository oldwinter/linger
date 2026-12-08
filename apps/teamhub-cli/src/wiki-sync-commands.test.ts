import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
});
