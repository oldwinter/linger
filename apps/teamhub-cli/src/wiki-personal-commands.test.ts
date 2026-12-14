import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { EXIT_CODE_PENDING_CONFIRMATION } from "./confirmation-contract.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const wikiTestRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    wikiTestRoots
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function runWikiCli(
  args: readonly string[],
  options: {
    scope?: { kind: "room" | "task"; id: string };
    files?: Record<string, string>;
  } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "teamhub-wiki-personal-"));
  wikiTestRoots.push(dir);
  if (options.files) {
    for (const [rel, content] of Object.entries(options.files)) {
      await writeFile(path.join(dir, rel), content, "utf8");
    }
  }
  const env = writeCliConfig(dir, {
    scope: options.scope ?? { kind: "room", id: "room_wiki_ctx" },
  });
  const captured: {
    method: string;
    path: string;
    query: string;
    headers: Headers;
    body?: Record<string, unknown>;
  }[] = [];

  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const raw = await req.clone().text();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    captured.push({
      method: req.method,
      path: url.pathname,
      query: url.search,
      headers: req.headers,
      body,
    });
    if (url.pathname === "/api/agent/v1/wiki/status") {
      return Response.json({
        id: "wiki_1",
        tenant_id: "tenant_1",
        owner_actor_id: "actor_sponsor_1",
        published_generation: 8,
        state: "idle",
        latest_refresh_id: "wref_8",
        current_revision_id: "wrev_8",
        diagnostics: {
          sources: {
            usable_count: 10,
            published_count: 9,
            pending_count: 1,
            deferred_count: 0,
            excluded_count: 0,
            deferred_samples: [],
            excluded_samples: [],
          },
          collections: {
            projects: 3,
            topics: 4,
            contacts: 1,
            clients: 0,
            sessions: 1,
            adrs: 2,
            runbooks: 1,
            ideas: 1,
            total: 13,
          },
        },
      });
    }
    if (url.pathname === "/api/agent/v1/wiki/refresh") {
      return Response.json(
        { outcome: "accepted", refresh_id: "wref_9" },
        { status: 202 },
      );
    }
    if (url.pathname === "/api/agent/v1/wiki/preview") {
      return Response.json({
        wiki_state: "refreshing",
        refresh_id: url.searchParams.get("refresh_id") ?? "wref_9",
        preview_revision: 3,
        pages: [
          {
            page_key: "projects/lingerx",
            markdown: "# LingerX\nDraft preview",
            bytes: 24,
          },
        ],
        truncated: false,
      });
    }
    if (url.pathname === "/api/agent/v1/wiki/graph") {
      const includeHtml = url.searchParams.get("include_html") === "true";
      return Response.json({
        available: true,
        content_type: "text/html; charset=utf-8",
        bytes: 42,
        sha256: "b".repeat(64),
        html_included: includeHtml,
        ...(includeHtml ? { html: "<html><body>Graph</body></html>" } : {}),
      });
    }
    if (url.pathname === "/api/agent/v1/wiki/related") {
      return Response.json({
        mode: "semantic",
        source_page_key: "projects/lingerx",
        items: [
          {
            page_key: "adrs/cli-parity",
            document_id: "doc_adr_1",
            collection: "adrs",
            title: "CLI Parity",
            summary: "Thin facade pattern.",
            similarity: 0.94,
            match_mode: "semantic",
          },
        ],
      });
    }
    if (url.pathname === "/api/agent/v1/wiki/annotations") {
      if (req.method === "GET") {
        return Response.json({
          items: [
            {
              id: "wanno_1",
              tenant_id: "tenant_1",
              owner_actor_id: "actor_sponsor_1",
              page_key: "projects/lingerx",
              kind: "pinned_fact",
              target_section: "Architecture",
              content: "Use Thin Agent API Facade.",
              created_by_actor_id: "actor_sponsor_1",
              created_at: "2026-12-14T09:00:00Z",
              updated_at: "2026-12-14T09:00:00Z",
            },
          ],
        });
      }
      return Response.json(
        {
          id: "wanno_new_1",
          tenant_id: "tenant_1",
          owner_actor_id: "actor_sponsor_1",
          page_key: body?.page_key,
          kind: body?.kind,
          target_section: body?.target_section ?? "",
          content: body?.content,
          created_by_actor_id: "actor_sponsor_1",
          created_at: "2026-12-14T10:00:00Z",
          updated_at: "2026-12-14T10:00:00Z",
        },
        { status: 201 },
      );
    }
    if (url.pathname === "/api/agent/v1/wiki/annotations/update") {
      return Response.json({
        id: body?.annotation_id,
        tenant_id: "tenant_1",
        owner_actor_id: "actor_sponsor_1",
        page_key: "projects/lingerx",
        kind: body?.kind ?? "pinned_fact",
        target_section: body?.target_section ?? "Architecture",
        content: body?.content ?? "Updated content",
        created_by_actor_id: "actor_sponsor_1",
        created_at: "2026-12-14T09:00:00Z",
        updated_at: "2026-12-14T10:05:00Z",
      });
    }
    if (url.pathname === "/api/agent/v1/wiki/annotations/delete") {
      return Response.json({
        status: "pending_confirmation",
        approval_request_id: "dec_wanno_del_1",
        room_id: "room_wiki_ctx",
        message_id: "msg_wanno_del_1",
        expires_at: "2026-12-14T10:15:00Z",
        action_code: "wiki.annotations.delete",
        action_summary: `Delete pinned_fact annotation ${String(body?.annotation_id)}`,
      });
    }
    if (url.pathname === "/api/agent/v1/wiki/memory") {
      return Response.json({
        items: [
          {
            id: "memory_0123456789abcdef01234567",
            kind: "meeting",
            path: "timeline/meetings/2026-12-14-sync.md",
            title: "Parity Sync",
            summary: "Discussed Wiki parity.",
            updated_at: "2026-12-14T10:00:00Z",
            date: "2026-12-14",
            content: "",
          },
        ],
        next_cursor: "cur_2",
      });
    }
    if (url.pathname === "/api/agent/v1/wiki/memory/get") {
      return Response.json({
        id: body?.entry_id,
        kind: "meeting",
        path: "timeline/meetings/2026-12-14-sync.md",
        title: "Parity Sync",
        summary: "Discussed Wiki parity.",
        updated_at: "2026-12-14T10:00:00Z",
        date: "2026-12-14",
        content: "# Parity Sync\nShipped Wiki CLI.",
        meeting: {
          capture_id: "cap_1",
          started_at: "2026-12-14T09:30:00Z",
          recording_document_id: "doc_rec_1",
          recording_version_id: "ver_rec_1",
          recording_filename: "sync.m4a",
          transcript_document_id: "doc_tr_1",
          transcript_version_id: "ver_tr_1",
          summary_ready: true,
        },
      });
    }
    return new Response("not found", { status: 404 });
  });

  let stdout = "";
  let stderr = "";
  const code = await runCli([...args], {
    cwd: dir,
    env,
    fetch: fetcher,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr, captured, fetcher };
}

describe("teamhub Personal Wiki & Memory CLI commands", () => {
  it("reads status, preview, graph, related pages, and memory entries", async () => {
    const status = await runWikiCli(["wiki", "status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("generation=8");
    expect(status.stdout).toContain("total=13");

    const preview = await runWikiCli([
      "wiki",
      "preview",
      "--refresh-id",
      "wref_9",
    ]);
    expect(preview.code).toBe(0);
    expect(preview.captured[0]?.query).toBe("?refresh_id=wref_9");
    expect(preview.stdout).toContain("projects/lingerx");

    const graphMeta = await runWikiCli(["wiki", "graph", "--json"]);
    expect(graphMeta.code).toBe(0);
    expect(JSON.parse(graphMeta.stdout).html_included).toBe(false);

    const graphHtml = await runWikiCli(["wiki", "graph", "--include-html"]);
    expect(graphHtml.code).toBe(0);
    expect(graphHtml.captured[0]?.query).toBe("?include_html=true");
    expect(graphHtml.stdout).toContain("<html><body>Graph</body></html>");

    const related = await runWikiCli([
      "wiki",
      "related",
      "doc_123",
      "--page",
      "projects/lingerx",
      "--exclude",
      "contacts/alice",
      "--exclude",
      "contacts/alice",
      "--limit",
      "5",
    ]);
    expect(related.code).toBe(0);
    expect(related.captured[0]?.body).toEqual({
      document_id: "doc_123",
      page_key: "projects/lingerx",
      exclude: ["contacts/alice"],
      limit: 5,
    });
    expect(related.stdout).toContain("CLI Parity");

    const memList = await runWikiCli([
      "wiki",
      "memory",
      "list",
      "--kind",
      "meeting",
      "--limit",
      "10",
    ]);
    expect(memList.code).toBe(0);
    expect(memList.captured[0]?.query).toBe("?kind=meeting&limit=10");
    expect(memList.stdout).toContain("Next cursor: cur_2");

    const memGet = await runWikiCli([
      "wiki",
      "memory",
      "get",
      "memory_0123456789abcdef01234567",
    ]);
    expect(memGet.code).toBe(0);
    expect(memGet.stdout).toContain("Meeting capture: cap_1");
    expect(memGet.stdout).toContain("Shipped Wiki CLI.");
  });

  it("executes wiki refresh and annotations add/update with operation_id and --content-file", async () => {
    const refresh = await runWikiCli([
      "wiki",
      "refresh",
      "--date",
      "2026-12-14",
      "--page",
      "projects/lingerx",
      "--doc",
      "doc_1",
      "--operation-id",
      "op_wiki_ref_1",
    ]);
    expect(refresh.code).toBe(0);
    expect(refresh.captured[0]?.body).toEqual({
      date: "2026-12-14",
      page_keys: ["projects/lingerx"],
      document_ids: ["doc_1"],
      operation_id: "op_wiki_ref_1",
    });
    expect(refresh.stdout).toContain("accepted");

    const list = await runWikiCli([
      "wiki",
      "annotations",
      "list",
      "--page",
      "projects/lingerx",
    ]);
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("wanno_1");

    const add = await runWikiCli(
      [
        "wiki",
        "annotations",
        "add",
        "--page",
        "projects/lingerx",
        "--kind",
        "correction",
        "--section",
        "API",
        "--content-file",
        "note.txt",
        "--operation-id",
        "op_wanno_add_1",
      ],
      { files: { "note.txt": "Use thin Agent API only.\n" } },
    );
    expect(add.code).toBe(0);
    expect(add.captured[0]?.body).toEqual({
      page_key: "projects/lingerx",
      kind: "correction",
      target_section: "API",
      content: "Use thin Agent API only.",
      operation_id: "op_wanno_add_1",
    });

    const upd = await runWikiCli([
      "wiki",
      "annotations",
      "update",
      "wanno_1",
      "--content",
      "Updated directive.",
    ]);
    expect(upd.code).toBe(0);
    expect(upd.stdout).toContain("Updated directive.");
  });

  it("exits with code 6 for Tier C wiki annotations delete and blocks mutations in Task context", async () => {
    const del = await runWikiCli([
      "wiki",
      "annotations",
      "delete",
      "wanno_1",
      "--rationale",
      "Superseded",
      "--json",
    ]);
    expect(del.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    const receipt = JSON.parse(del.stdout) as {
      status: string;
      action_code: string;
      approval_request_id: string;
    };
    expect(receipt.status).toBe("pending_confirmation");
    expect(receipt.action_code).toBe("wiki.annotations.delete");
    expect(receipt.approval_request_id).toBe("dec_wanno_del_1");

    const taskRefresh = await runWikiCli(["wiki", "refresh"], {
      scope: { kind: "task", id: "task_1" },
    });
    expect(taskRefresh.code).toBe(4);
    expect(taskRefresh.fetcher).not.toHaveBeenCalled();

    const taskDel = await runWikiCli(
      ["wiki", "annotations", "delete", "wanno_1"],
      {
        scope: { kind: "task", id: "task_1" },
      },
    );
    expect(taskDel.code).toBe(4);
    expect(taskDel.fetcher).not.toHaveBeenCalled();
  });

  it("validates flags and rejects malformed IDs, dates, and empty updates with exit code 2", async () => {
    expect(
      (await runWikiCli(["wiki", "refresh", "--date", "12/14/2026"])).code,
    ).toBe(2);
    expect((await runWikiCli(["wiki", "related", "../bad"])).code).toBe(2);
    expect(
      (await runWikiCli(["wiki", "related", "doc_1", "--limit", "99"])).code,
    ).toBe(2);
    expect(
      (await runWikiCli(["wiki", "memory", "list", "--kind", "bogus"])).code,
    ).toBe(2);
    expect((await runWikiCli(["wiki", "memory", "get", "bad_id"])).code).toBe(
      2,
    );
    expect(
      (await runWikiCli(["wiki", "annotations", "update", "wanno_1"])).code,
    ).toBe(2);
    expect(
      (
        await runWikiCli([
          "wiki",
          "annotations",
          "add",
          "--page",
          "projects/x",
          "--kind",
          "invalid_kind",
          "--content",
          "hello",
        ])
      ).code,
    ).toBe(2);
  });
});
