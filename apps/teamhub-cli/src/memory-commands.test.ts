import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import type { TeamHubConfig } from "./config.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const tempDirs: string[] = [];

function createTestEnv(scope?: TeamHubConfig["scope"]): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(os.tmpdir(), "teamhub-memory-cli-"));
  tempDirs.push(dir);
  return writeCliConfig(dir, {
    url: "http://teamhub.test",
    token: "th_agent_test_token",
    scope: scope ?? { kind: "room", id: "room_1" },
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("teamhub memory forget CLI command", () => {
  it("posts --fact, --scope, --agent-id, and --reason and renders structured multi-layer output", async () => {
    const requests: { url: string; method: string; body: unknown }[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCli(
      [
        "memory",
        "forget",
        "--fact",
        "old staging password policy",
        "--scope",
        "all",
        "--agent-id",
        "actor_agent_1",
        "--reason",
        "Superseded by SSO",
      ],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          requests.push({
            url,
            method: init?.method ?? "GET",
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          return Response.json({
            fact: "old staging password policy",
            scope: "all",
            user_memory: {
              updated: true,
              version: 3,
              removed_count: 1,
              removed_entries: [
                { section: "profile", text: "old staging password policy" },
              ],
            },
            agent_memory: {
              agents_updated: 1,
              removed_count: 2,
              retired_recorded: 3,
              agents: [
                {
                  agent_actor_id: "actor_agent_1",
                  revision: 8,
                  removed_lines: ["- old staging password policy"],
                },
              ],
            },
            knowledge: {
              session_facts_removed: 1,
              tracking_items_removed: 1,
              wiki_pages_excluded: ["ops/staging.md"],
            },
            total_affected: 6,
          });
        }),
        stdout: (text) => {
          stdout.push(text);
        },
        stderr: (text) => {
          stderr.push(text);
        },
      },
    );

    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(requests).toEqual([
      {
        url: "http://teamhub.test/api/agent/v1/memory/forget",
        method: "POST",
        body: {
          fact: "old staging password policy",
          scope: "all",
          agent_id: "actor_agent_1",
          reason: "Superseded by SSO",
        },
      },
    ]);
    const rendered = stdout.join("");
    expect(rendered).toContain('Forgot "old staging password policy"');
    expect(rendered).toContain("L1 user memory: 1 removed (v3)");
    expect(rendered).toContain(
      "L2 agent memory: 2 lines removed across 1 agent(s), 3 14d guard(s) recorded",
    );
    expect(rendered).toContain("1 wiki page(s) excluded [ops/staging.md]");
  });

  it("rejects invalid --scope and empty --fact before calling TeamHub", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const stderr: string[] = [];

    const badScope = await runCli(
      ["memory", "forget", "--fact", "secret", "--scope", "invalid"],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: fetchSpy,
        stdout: () => {},
        stderr: (text) => {
          stderr.push(text);
        },
      },
    );
    expect(badScope).not.toBe(0);
    expect(stderr.join("")).toContain("--scope");
    expect(fetchSpy).not.toHaveBeenCalled();

    stderr.length = 0;
    const emptyFact = await runCli(["memory", "forget", "--fact", "   "], {
      cwd: "/",
      env: createTestEnv(),
      fetch: fetchSpy,
      stdout: () => {},
      stderr: (text) => {
        stderr.push(text);
      },
    });
    expect(emptyFact).not.toBe(0);
    expect(stderr.join("")).toContain("--fact");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses to run inside a Task context", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const stderr: string[] = [];

    const code = await runCli(["memory", "forget", "--fact", "old fact"], {
      cwd: "/",
      env: createTestEnv({ kind: "task", id: "task_123" }),
      fetch: fetchSpy,
      stdout: () => {},
      stderr: (text) => {
        stderr.push(text);
      },
    });
    expect(code).not.toBe(0);
    expect(stderr.join("")).toContain("unavailable inside a Task context");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
