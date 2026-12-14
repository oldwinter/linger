import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { EXIT_CODE_PENDING_CONFIRMATION } from "./confirmation-contract.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { studioAlchemyWidgetsMockResponse } from "./test-support/command-examples-studio-alchemy-widgets.js";

const testTempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    testTempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function runParityCli(
  args: readonly string[],
  options: {
    scope?: { kind: "room" | "task"; id: string };
    files?: Record<string, string>;
  } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), "teamhub-aws-parity-"));
  testTempDirs.push(dir);
  if (options.files) {
    for (const [rel, content] of Object.entries(options.files)) {
      await writeFile(path.join(dir, rel), content, "utf8");
    }
  }
  const env = writeCliConfig(dir, {
    scope: options.scope ?? { kind: "room", id: "room_parity_ctx" },
  });
  const requests: {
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
    requests.push({
      method: req.method,
      path: url.pathname,
      query: url.search,
      headers: req.headers,
      body,
    });
    if (
      url.pathname === "/api/agent/v1/widgets" &&
      req.method === "GET" &&
      url.searchParams.get("include_html") === "true"
    ) {
      return Response.json({
        items: [
          {
            id: "pwid_example_1",
            tenant_id: "tenant_one",
            owner_actor_id: "actor_human_1",
            source_room_id: "room_one",
            source_message_id: "message_one",
            title: "Release Health",
            html_bytes: 35,
            html_fragment: "<section>All checks green</section>",
            summary_json: { headline: "CI green" },
            size_preset: "medium",
            desktop_pinned: true,
            created_at: "2026-12-14T08:00:00Z",
            updated_at: "2026-12-14T09:00:00Z",
          },
        ],
        max_widgets: 12,
        max_desktop_pinned: 3,
        desktop_pinned_count: 1,
      });
    }
    const mocked = await studioAlchemyWidgetsMockResponse(
      url.pathname,
      req.clone(),
    );
    return mocked ?? new Response("not found", { status: 404 });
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
  return { code, stdout, stderr, requests, fetcher };
}

describe("teamhub Live Studio, Life Alchemy, and Pinned Widgets CLI commands", () => {
  it("reads studio snapshot and timelapse with default redaction and optional flags", async () => {
    const snap = await runParityCli(["studio", "snapshot"]);
    expect(snap.code).toBe(0);
    expect(snap.requests[0]?.path).toBe("/api/agent/v1/studio/snapshot");
    expect(snap.requests[0]?.query).toBe("");
    expect(snap.stdout).toContain("Live Studio snapshot");
    expect(snap.stdout).toContain("Parity Lead");

    const snapRaw = await runParityCli([
      "studio",
      "snapshot",
      "--unredacted",
      "--json",
    ]);
    expect(snapRaw.code).toBe(0);
    expect(snapRaw.requests[0]?.query).toBe("?redact=false");

    const tl = await runParityCli([
      "studio",
      "timelapse",
      "--from",
      "2026-12-13T00:00:00Z",
      "--to",
      "2026-12-14T00:00:00Z",
      "--unredacted",
    ]);
    expect(tl.code).toBe(0);
    expect(tl.requests[0]?.path).toBe("/api/agent/v1/studio/timelapse");
    expect(tl.requests[0]?.query).toContain(
      "from=2026-12-13T00%3A00%3A00.000Z",
    );
    expect(tl.requests[0]?.query).toContain("to=2026-12-14T00%3A00%3A00.000Z");
    expect(tl.requests[0]?.query).toContain("redact=false");
    expect(tl.stdout).toContain("Live Studio timelapse");

    const badFrom = await runParityCli([
      "studio",
      "timelapse",
      "--from",
      "not-a-timestamp",
    ]);
    expect(badFrom.code).toBe(2);
    expect(badFrom.fetcher).not.toHaveBeenCalled();
  });

  it("reads Life Alchemy overview and executes ticket, flashback, and undercurrent mutations", async () => {
    const overview = await runParityCli([
      "alchemy",
      "status",
      "--months",
      "6",
      "--day",
      "2026-12-14",
      "--unredacted",
    ]);
    expect(overview.code).toBe(0);
    expect(overview.requests[0]?.path).toBe("/api/agent/v1/alchemy/status");
    expect(overview.requests[0]?.query).toBe(
      "?redact=false&months=6&day=2026-12-14",
    );
    expect(overview.stdout).toContain("Life Alchemy (2026-12-14)");
    expect(overview.stdout).toContain("Slow flashback");

    const gen = await runParityCli([
      "alchemy",
      "tickets",
      "generate",
      "--month",
      "2026-12",
      "--operation-id",
      "op_alc_gen_1",
    ]);
    expect(gen.code).toBe(0);
    expect(gen.requests[0]?.body).toEqual({
      month_key: "2026-12",
      operation_id: "op_alc_gen_1",
    });
    expect(gen.requests[0]?.headers.get("x-teamhub-operation-id")).toBe(
      "op_alc_gen_1",
    );
    expect(gen.stdout).toContain("Life Ticket ltick_example_1");

    const upd = await runParityCli([
      "alchemy",
      "tickets",
      "update",
      "ltick_1",
      "--stamp",
      "compass",
      "--note",
      "Steady December",
      "--operation-id",
      "op_alc_upd_1",
    ]);
    expect(upd.code).toBe(0);
    expect(upd.requests[0]?.body).toEqual({
      ticket_id: "ltick_1",
      flipped_note: "Steady December",
      stamp_kind: "compass",
      operation_id: "op_alc_upd_1",
    });
    expect(upd.stdout).toContain("Flipped note: Steady December");

    const fb = await runParityCli([
      "alchemy",
      "flashback",
      "act",
      "--source-ref",
      "mem_ref_9",
      "--action",
      "save_note",
      "--date",
      "2026-12-14",
      "--note",
      "Revisit architecture note",
    ]);
    expect(fb.code).toBe(0);
    expect(fb.requests[0]?.body).toMatchObject({
      source_ref: "mem_ref_9",
      action: "save_note",
      flashback_date: "2026-12-14",
      note_excerpt: "Revisit architecture note",
    });
    expect(fb.stdout).toContain("saved_to_pocket=true");

    const uc = await runParityCli([
      "alchemy",
      "undercurrents",
      "act",
      "lexp_9",
      "--action",
      "mute",
      "--note",
      "Pause for holiday week",
    ]);
    expect(uc.code).toBe(0);
    expect(uc.requests[0]?.body).toMatchObject({
      experiment_id: "lexp_9",
      action: "mute",
      feedback_note: "Pause for holiday week",
    });
    expect(uc.stdout).toContain("Undercurrent lexp_9 [muted]");
  });

  it("lists pinned widgets and exits with code 6 for Tier C create, update, and delete", async () => {
    const listDefault = await runParityCli(["widgets", "list"]);
    expect(listDefault.code).toBe(0);
    expect(listDefault.requests[0]?.query).toBe("");
    expect(listDefault.stdout).toContain("Pinned Widgets: 1/12");

    const listHtml = await runParityCli([
      "widgets",
      "list",
      "--include-html",
      "--json",
    ]);
    expect(listHtml.code).toBe(0);
    expect(listHtml.requests[0]?.query).toBe("?include_html=true");
    expect(JSON.parse(listHtml.stdout).items[0].html_fragment).toContain(
      "All checks green",
    );

    const created = await runParityCli(
      [
        "widgets",
        "create",
        "--room-id",
        "room_one",
        "--message-id",
        "msg_one",
        "--title",
        "Release Board",
        "--html-file",
        "card.html",
        "--size",
        "wide",
        "--desktop-pinned",
        "--summary-json",
        '{"headline":"Ready"}',
        "--rationale",
        "Pin launch tracker",
        "--operation-id",
        "op_wid_create_1",
        "--json",
      ],
      { files: { "card.html": "<section>Launch ready</section>\n" } },
    );
    expect(created.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(created.requests[0]?.body).toEqual({
      source_room_id: "room_one",
      source_message_id: "msg_one",
      title: "Release Board",
      html_fragment: "<section>Launch ready</section>",
      size_preset: "wide",
      desktop_pinned: true,
      summary_json: { headline: "Ready" },
      rationale: "Pin launch tracker",
      operation_id: "op_wid_create_1",
    });
    expect(JSON.parse(created.stdout).status).toBe("pending_confirmation");

    const updated = await runParityCli([
      "widgets",
      "update",
      "pwid_1",
      "--title",
      "Release Board v2",
      "--no-desktop-pinned",
      "--rationale",
      "Unpin from desktop",
    ]);
    expect(updated.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(updated.requests[0]?.body).toMatchObject({
      widget_id: "pwid_1",
      title: "Release Board v2",
      desktop_pinned: false,
      rationale: "Unpin from desktop",
    });
    expect(typeof updated.requests[0]?.body?.operation_id).toBe("string");

    const deleted = await runParityCli([
      "widgets",
      "delete",
      "pwid_1",
      "--rationale",
      "Release completed",
    ]);
    expect(deleted.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(deleted.requests[0]?.body).toMatchObject({
      widget_id: "pwid_1",
      rationale: "Release completed",
    });
    expect(typeof deleted.requests[0]?.body?.operation_id).toBe("string");
  });

  it("validates CLI input constraints and blocks mutations in Task context", async () => {
    const badMonths = await runParityCli([
      "alchemy",
      "status",
      "--months",
      "0",
    ]);
    expect(badMonths.code).toBe(2);

    const badDay = await runParityCli([
      "alchemy",
      "status",
      "--day",
      "2026/12/14",
    ]);
    expect(badDay.code).toBe(2);

    const badMonth = await runParityCli([
      "alchemy",
      "tickets",
      "generate",
      "--month",
      "2026-13",
    ]);
    expect(badMonth.code).toBe(2);

    const emptyTicketUpd = await runParityCli([
      "alchemy",
      "tickets",
      "update",
      "ltick_1",
    ]);
    expect(emptyTicketUpd.code).toBe(2);

    const badStamp = await runParityCli([
      "alchemy",
      "tickets",
      "update",
      "ltick_1",
      "--stamp",
      "invalid",
    ]);
    expect(badStamp.code).toBe(2);

    const badSummary = await runParityCli([
      "widgets",
      "update",
      "pwid_1",
      "--summary-json",
      "[1,2,3]",
    ]);
    expect(badSummary.code).toBe(2);

    const conflictPin = await runParityCli([
      "widgets",
      "update",
      "pwid_1",
      "--desktop-pinned",
      "--no-desktop-pinned",
    ]);
    expect(conflictPin.code).toBe(2);

    const emptyWidgetUpd = await runParityCli(["widgets", "update", "pwid_1"]);
    expect(emptyWidgetUpd.code).toBe(2);

    // Task context must refuse alchemy and widgets writes before calling fetch.
    const taskBlockedCases: readonly (readonly string[])[] = [
      ["alchemy", "tickets", "generate"],
      ["alchemy", "tickets", "update", "ltick_1", "--stamp", "paper"],
      ["alchemy", "flashback", "act", "--source-ref", "r1", "--action", "skip"],
      ["alchemy", "undercurrents", "act", "lexp_1", "--action", "mute"],
      [
        "widgets",
        "create",
        "--room-id",
        "room_1",
        "--message-id",
        "msg_1",
        "--title",
        "Card",
        "--html",
        "<div>Hi</div>",
      ],
      ["widgets", "update", "pwid_1", "--size", "compact"],
      ["widgets", "delete", "pwid_1"],
    ];
    for (const cmdArgs of taskBlockedCases) {
      const res = await runParityCli(cmdArgs, {
        scope: { kind: "task", id: "task_worker_1" },
      });
      expect(res.code, cmdArgs.join(" ")).toBe(4);
      expect(res.fetcher).not.toHaveBeenCalled();
    }
  });
});
