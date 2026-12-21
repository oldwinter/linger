import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseOkfFrontmatter } from "@linger/knowledge-format";
import { afterEach, describe, expect, it, vi } from "vitest";

import { publishMemoryWiki } from "../../src/memory/published-memory-files.js";
import {
  runMemoryTask,
  runNightlyWikiLintForSubject,
} from "../../src/memory/tasks.js";
import type { TeamHubWikiAccess } from "../../src/memory/teamhub-wiki.js";
import type { MemoryTaskState } from "../../src/memory/task-state.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-lint-wb-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

describe("Nightly Wiki lint TeamHub writeback loop", () => {
  it("continues after a page 404 only when the same revision is still current", async () => {
    const memoryRoot = await makeTempDir();
    const markdown = "---\ntype: Topic\ntitle: Fixture\n---\n\n# Fixture\n";
    const requests: string[] = [];
    const access: TeamHubWikiAccess = {
      baseUrl: "https://teamhub.test",
      token: "fixture",
      fetch: async (input, init) => {
        const url = new URL(new Request(input, init).url);
        if (url.pathname.endsWith("/document-revision")) {
          requests.push("manifest");
          return Response.json({
            wiki_revision_id: "rev_current",
            published_at: "2026-12-22T00:00:00Z",
            wiki_state: "idle",
            is_current: true,
            pages: ["first", "second"].map((key) => ({
              page_key: `topics/${key}.md`,
              document_id: key,
              document_version_id: "ver_" + key,
              media_type: "text/markdown",
              size_bytes: Buffer.byteLength(markdown),
              sha256: sha256(markdown),
            })),
          });
        }
        if (url.pathname.includes("/first/")) {
          requests.push("first");
          return new Response(null, { status: 404 });
        }
        requests.push("second");
        return new Response(markdown);
      },
    };
    const call = vi
      .fn()
      .mockResolvedValue({ model: "fixture", output: { warnings: [] } });
    const result = await runNightlyWikiLintForSubject(
      {
        memoryRoot,
        date: "2026-12-21",
        memorySubjectKey: "agent_fixture",
        owner: { tenantId: "tenant_fixture", ownerActorId: "owner_fixture" },
        modelCall: { call } as unknown as NonNullable<
          Parameters<typeof runNightlyWikiLintForSubject>[0]["modelCall"]
        >,
      },
      { wikiAccess: access },
    );
    expect(requests.slice(0, 4)).toEqual([
      "manifest",
      "first",
      "manifest",
      "second",
    ]);
    expect(call).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      scannedPages: 2,
      failedPages: 1,
      lintedPages: 1,
    });
  });

  it("waits for refresh completion, lints canonical page keys, writes back to TeamHub, and syncs the local mirror", async () => {
    const memoryRoot = await makeTempDir();
    const subjectKey = "agent_alice";
    const contactMarkdown = [
      "---",
      JSON.stringify(
        {
          type: "Contact",
          title: "Alice Smith",
          generated: {
            by: "linger-llm-wiki/1",
            at: "2026-12-13T00:00:00.000Z",
            model: "claude-sonnet-4-6",
            model_family: "anthropic",
          },
        },
        null,
        2,
      ),
      "---",
      "",
      "# Alice Smith",
      "",
      "Joined in 2024 and joined in 2026.",
      "",
    ].join("\n");
    const projectMarkdown = [
      "---",
      JSON.stringify(
        {
          type: "Project",
          title: "\u9879\u76ee\u89c4\u5212",
          generated: {
            by: "linger-llm-wiki/1",
            at: "2026-12-13T00:00:00.000Z",
            model: "claude-sonnet-4-6",
            model_family: "anthropic",
          },
        },
        null,
        2,
      ),
      "---",
      "",
      "# \u9879\u76ee\u89c4\u5212",
      "",
      "Ships Q1 and ships Q4.",
      "",
    ].join("\n");
    const sessionMarkdown =
      "---\ntype: Session\ntitle: Standup\n---\n\nNotes.\n";

    // Project initial local mirror (creates knowledge/people/Alice Smith.md and CJK project file).
    await publishMemoryWiki(
      memoryRoot,
      subjectKey,
      [
        {
          page: { documentId: "doc_contact", path: "contacts/alice-smith.md" },
          content: contactMarkdown,
        },
        {
          page: { documentId: "doc_project", path: "projects/roadmap.md" },
          content: projectMarkdown,
        },
      ],
      new Map(),
    );

    const pageContents = new Map<string, string>([
      ["doc_contact:ver_contact_1", contactMarkdown],
      ["doc_project:ver_project_1", projectMarkdown],
      ["doc_session:ver_session_1", sessionMarkdown],
    ]);
    let revisionChecks = 0;
    let writebackBody: unknown;

    const access: TeamHubWikiAccess = {
      baseUrl: "https://teamhub.test",
      token: "memory-token",
      fetch: async (input, init) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        );
        if (url.pathname.endsWith("/document-revision")) {
          revisionChecks += 1;
          // First poll reports refreshing; second poll reports idle after publish completed.
          return new Response(
            JSON.stringify({
              wiki_revision_id: "wiki_rev_2",
              published_at: "2026-12-13T00:05:00.000Z",
              wiki_state: revisionChecks === 1 ? "refreshing" : "idle",
              is_current: revisionChecks > 1,
              pages: [
                {
                  page_key: "index.md",
                  document_id: "doc_index",
                  document_version_id: "ver_index_1",
                  media_type: "text/markdown",
                  size_bytes: Buffer.byteLength("# Index\n"),
                  sha256: sha256("# Index\n"),
                },
                {
                  page_key: "contacts/alice-smith.md",
                  document_id: "doc_contact",
                  document_version_id: "ver_contact_1",
                  media_type: "text/markdown",
                  size_bytes: Buffer.byteLength(contactMarkdown),
                  sha256: sha256(contactMarkdown),
                },
                {
                  page_key: "projects/roadmap.md",
                  document_id: "doc_project",
                  document_version_id: "ver_project_1",
                  media_type: "text/markdown",
                  size_bytes: Buffer.byteLength(projectMarkdown),
                  sha256: sha256(projectMarkdown),
                },
                {
                  page_key: "sessions/2026-12-13/standup.md",
                  document_id: "doc_session",
                  document_version_id: "ver_session_1",
                  media_type: "text/markdown",
                  size_bytes: Buffer.byteLength(sessionMarkdown),
                  sha256: sha256(sessionMarkdown),
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/content")) {
          const match =
            /\/documents\/([^/]+)\/versions\/([^/]+)\/content$/u.exec(
              url.pathname,
            );
          const content = match
            ? pageContents.get(`${match[1]}:${match[2]}`)
            : undefined;
          return content !== undefined
            ? new Response(content, { status: 200 })
            : new Response(null, { status: 404 });
        }
        if (url.pathname.endsWith("/lint-warnings")) {
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          writebackBody = JSON.parse(rawBody);
          return new Response(
            JSON.stringify({
              wiki_revision_id: "wiki_rev_2",
              updated_pages: ["contacts/alice-smith.md"],
              skipped_pages: ["projects/roadmap.md"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 404 });
      },
    };

    const call = vi.fn(
      async (req: {
        key: string;
        preferHeterogeneousFrom?: { modelFamily?: string };
      }) => {
        // Ensure compiler model family was passed to heterogeneous selection.
        expect(req.preferHeterogeneousFrom?.modelFamily).toBe("anthropic");
        if (req.key.includes("contacts/alice-smith.md")) {
          return {
            output: {
              warnings: [
                {
                  claim: "Conflicting join year",
                  concern: "Mentions both 2024 and 2026",
                  // Even if the model echoes the mirror path with a space, it canonicalizes to contacts/alice-smith.md.
                  source_ref: "people/Alice Smith.md:L3",
                  severity: "high",
                },
              ],
            },
            model: "qwen3-14b",
            heterogeneous: true,
          };
        }
        return {
          output: {
            warnings: [
              {
                claim: "Conflicting quarter",
                concern: "Mentions Q1 and Q4",
                source_ref: "projects/\u9879\u76ee\u89c4\u5212.md:L3",
                severity: "medium",
              },
            ],
          },
          model: "qwen3-14b",
          heterogeneous: true,
        };
      },
    );

    const result = await runNightlyWikiLintForSubject(
      {
        memoryRoot,
        date: "2026-12-13",
        memorySubjectKey: subjectKey,
        owner: { tenantId: "tenant_1", ownerActorId: "actor_human_alice" },
        modelCall: { call } as unknown as NonNullable<
          Parameters<typeof runNightlyWikiLintForSubject>[0]["modelCall"]
        >,
      },
      {
        wikiAccess: access,
        pollMs: 1,
      },
    );

    // Two publication polls, a freshness check per model and one before POST.
    expect(revisionChecks).toBe(5);
    expect(call).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      scannedPages: 2,
      lintedPages: 2,
      updatedPages: 1,
      warningsWritten: 1,
      failedPages: 0,
      localOnlySkipped: false,
    });

    // Verify TeamHub writeback payload used canonical page keys and canonicalized source_refs.
    const payload = writebackBody as {
      wiki_revision_id: string;
      updates: Array<{
        page_key: string;
        expected_document_version_id: string;
        expected_sha256: string;
        markdown: string;
      }>;
    };
    expect(payload.wiki_revision_id).toBe("wiki_rev_2");
    expect(payload.updates.map((u) => u.page_key)).toEqual([
      "contacts/alice-smith.md",
      "projects/roadmap.md",
    ]);
    const contactUpdate = payload.updates[0]!;
    expect(contactUpdate.expected_document_version_id).toBe("ver_contact_1");
    expect(contactUpdate.expected_sha256).toBe(sha256(contactMarkdown));
    const parsedContact = parseOkfFrontmatter(contactUpdate.markdown);
    expect(parsedContact.fields?.lint_warnings).toEqual([
      expect.objectContaining({
        source_ref: "contacts/alice-smith.md:L3",
        severity: "high",
        checked_by: "qwen3-14b (heterogeneous)",
      }),
    ]);

    const projectUpdate = payload.updates[1]!;
    const parsedProject = parseOkfFrontmatter(projectUpdate.markdown);
    expect(parsedProject.fields?.lint_warnings).toEqual([
      expect.objectContaining({
        source_ref: "projects/roadmap.md:L3",
        severity: "medium",
      }),
    ]);

    // Accepted page is synced to the local mirror too; skipped page is NOT cached so it retries next run.
    const mirrorContact = await fs.readFile(
      path.join(
        memoryRoot,
        subjectKey,
        "memory",
        "knowledge",
        "people",
        "Alice Smith.md",
      ),
      "utf8",
    );
    expect(
      parseOkfFrontmatter(mirrorContact).fields?.lint_warnings,
    ).toHaveLength(1);

    const stateJson = JSON.parse(
      await fs.readFile(
        path.join(
          memoryRoot,
          "updates",
          "task-state",
          "wiki-lint",
          `${subjectKey}.json`,
        ),
        "utf8",
      ),
    ) as { pages: Record<string, unknown> };
    expect(Object.keys(stateJson.pages)).toEqual(["contacts/alice-smith.md"]);
  });

  it("passes awaitRefresh=true to nightly wikiLint when wikiSync queues an async refresh", async () => {
    const memoryRoot = await makeTempDir();
    const wikiLint = vi.fn().mockResolvedValue({
      scannedPages: 0,
      skippedUnchangedPages: 0,
      lintedPages: 0,
      updatedPages: 0,
      warningsWritten: 0,
      failedPages: 0,
      localOnlySkipped: false,
    });
    const state: MemoryTaskState = {
      clearWikiPending: vi.fn(async () => {}),
      hasWikiPending: vi.fn(async () => false),
      markWikiPending: vi.fn(async () => {}),
    };
    await runMemoryTask(
      memoryRoot,
      {
        task: "wiki",
        date: "2026-12-13",
        concurrency: 1,
        memorySubjectKey: "agent_1",
      },
      {
        daily: vi.fn(async () => ({ processedSubjectCount: 1 })),
        wiki: vi.fn(async () => ({ updatedSessionCount: 1 })),
        weekly: vi.fn(async () => ({ processedSubjectCount: 1 })),
        wikiSync: vi.fn(async () => [
          {
            agent_id: "agent_1",
            actor_id: "actor_1",
            memory_subject_key: "agent_1",
            refresh_id: "refresh_1",
            refresh_status: "accepted",
            wiki_id: "wiki_1",
          },
        ]),
      },
      state,
      { nightly: true, wikiLint },
    );

    expect(wikiLint).toHaveBeenCalledExactlyOnceWith({
      memoryRoot,
      date: "2026-12-13",
      memorySubjectKey: "agent_1",
      awaitRefresh: true,
    });
  });
});
