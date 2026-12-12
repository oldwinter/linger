import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { renderMessageAskUser } from "./message-output.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { agentWorkItemMockPayload } from "./test-support/command-examples.js";

const tempDirs: string[] = [];

function createTestEnv(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(os.tmpdir(), "teamhub-wi-cli-"));
  tempDirs.push(dir);
  return writeCliConfig(dir, {
    url: "http://teamhub.test",
    token: "th_agent_test_token",
    scope: { kind: "room", id: "room_1" },
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("teamhub work-item CLI commands", () => {
  it("creates a Work Item with --parent and --deliverables and renders hierarchy/deliverables", async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCli(
      [
        "work-item",
        "create",
        "--title",
        "Verify migration rollback",
        "--parent",
        "wi_parent_1",
        "--deliverables",
        '[{"kind":"pr","label":"PR #848","ref":"https://github.com/oldwinter/linger/pull/848"}]',
      ],
      {
        cwd: process.cwd(),
        env: createTestEnv(),
        stdout: (line) => {
          stdout.push(line);
        },
        stderr: (line) => {
          stderr.push(line);
        },
        fetch: async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          requests.push({
            url,
            body: JSON.parse(
              typeof init?.body === "string" ? init.body : "{}",
            ) as Record<string, unknown>,
          });
          return Response.json({
            work_item: agentWorkItemMockPayload(),
            replayed: false,
          });
        },
      },
    );

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain("/api/agent/v1/work-items");
    expect(requests[0]!.body.parent_work_item_id).toBe("wi_parent_1");
    expect(requests[0]!.body.deliverables).toEqual([
      {
        kind: "pr",
        label: "PR #848",
        ref: "https://github.com/oldwinter/linger/pull/848",
      },
    ]);
    const out = stdout.join("");
    expect(out).toContain("#42 Verify migration rollback");
    expect(out).toContain("Parent   #40 Phase 3A rollout");
    expect(out).toContain("Deliverables (1):");
    expect(out).toContain("[pr] PR #848");
  });

  it("rejects --force without --reason before hitting HTTP", async () => {
    let called = false;
    const stderr: string[] = [];
    const code = await runCli(
      ["work-item", "close", "wi_example_1", "--version", "2", "--force"],
      {
        cwd: process.cwd(),
        env: createTestEnv(),
        stdout: () => {},
        stderr: (line) => {
          stderr.push(line);
        },
        fetch: async () => {
          called = true;
          return Response.json({});
        },
      },
    );

    expect(code).not.toBe(0);
    expect(called).toBe(false);
    expect(stderr.join("")).toContain("--reason");
  });

  it("sends --force and --reason on close and handles Close Guard 409 conflict cleanly", async () => {
    const requests: Record<string, unknown>[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];

    const blockedCode = await runCli(
      ["work-item", "close", "wi_example_1", "--version", "2", "--json"],
      {
        cwd: process.cwd(),
        env: createTestEnv(),
        stdout: (line) => {
          stdout.push(line);
        },
        stderr: (line) => {
          stderr.push(line);
        },
        fetch: async () =>
          Response.json(
            {
              error: {
                code: "work_item_has_open_work",
                message:
                  "work item has open work blocking close: 1 open decision(s)",
                request_id: "req_1",
                details: {
                  blocking_decision_ids: ["dec_1"],
                  blocking_child_work_item_ids: ["wi_child_1"],
                },
              },
            },
            { status: 409 },
          ),
      },
    );
    expect(blockedCode).toBe(3);
    expect(stderr.join("")).toContain("work_item_has_open_work");

    const forcedOut: string[] = [];
    const forcedCode = await runCli(
      [
        "work-item",
        "close",
        "wi_example_1",
        "--version",
        "2",
        "--resolution",
        "completed",
        "--force",
        "--reason",
        "Superseded by PR #851",
      ],
      {
        cwd: process.cwd(),
        env: createTestEnv(),
        stdout: (line) => {
          forcedOut.push(line);
        },
        stderr: () => {},
        fetch: async (_input, init) => {
          requests.push(
            JSON.parse(
              typeof init?.body === "string" ? init.body : "{}",
            ) as Record<string, unknown>,
          );
          return Response.json({
            work_item: agentWorkItemMockPayload({
              state: "resolved",
              resolution: "completed",
              version: 3,
            }),
            replayed: false,
          });
        },
      },
    );
    expect(forcedCode).toBe(0);
    expect(requests[0]).toMatchObject({
      work_item_id: "wi_example_1",
      expected_version: 2,
      state: "resolved",
      resolution: "completed",
      force: true,
      force_reason: "Superseded by PR #851",
    });
    expect(forcedOut.join("")).toContain("resolved (completed)");
  });

  it("renders non-blocking Ask Linter advice_tips in renderMessageAskUser", () => {
    const rendered = renderMessageAskUser({
      interaction_id: "dec_1",
      message_id: "msg_1",
      status: "pending",
      advice_tips: [
        {
          rule: "no_question",
          message: "End the prompt with a question mark.",
        },
        {
          rule: "jargon",
          message: "Avoid raw internal IDs.",
        },
      ],
    });
    expect(rendered).toContain("Phrasing tips:");
    expect(rendered).toContain(
      "[no_question] End the prompt with a question mark.",
    );
    expect(rendered).toContain("[jargon] Avoid raw internal IDs.");
  });
});
