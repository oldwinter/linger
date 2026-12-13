import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "teamhub-agent-create-"));
  tempDirs.push(dir);
  return dir;
}

function makeDeps(cwd: string, fetchMock: typeof fetch) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    deps: {
      cwd,
      env: {
        TEAMHUB_URL: "https://teamhub.example.test",
        TEAMHUB_TOKEN: "th_agent_test_token",
      },
      fetch: fetchMock,
      stdout: (chunk: string) => {
        stdout.push(chunk);
      },
      stderr: (chunk: string) => {
        stderr.push(chunk);
      },
    },
  };
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("teamhub agent create runtime inheritance and overrides", () => {
  it("omits runtime fields on zero-flag create and renders inherited runtime summary", async () => {
    const cwd = await makeTempDir();
    let sentBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(requestUrl(url)).toBe(
        "https://teamhub.example.test/api/agent/v1/agents",
      );
      expect(init?.method).toBe("POST");
      sentBody = parseJsonBody(init);
      return new Response(
        JSON.stringify({
          status: "applied",
          actor_id: "actor_created_1",
          room_id: "room_dm_1",
          runtime: {
            runtime_type: "antigravity",
            model: "gemini-4-neon",
            reasoning_effort: "xhigh",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { stdout, stderr, deps } = makeDeps(cwd, fetchMock);
    const code = await runCli(
      [
        "agent",
        "create",
        "--name",
        "Research Helper",
        "--description",
        "Tracks design specs",
        "--prompt",
        "Summarize weekly design specs clearly.",
      ],
      deps,
    );

    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(sentBody).toMatchObject({
      name: "Research Helper",
      description: "Tracks design specs",
      prompt: "Summarize weekly design specs clearly.",
    });
    expect(sentBody?.runtime_type).toBeUndefined();
    expect(sentBody?.model).toBeUndefined();
    expect(sentBody?.reasoning_effort).toBeUndefined();

    const out = stdout.join("");
    expect(out).toContain("Created Agent actor_created_1 in Room room_dm_1.");
    expect(out).toContain(
      "Runtime: antigravity / gemini-4-neon (reasoning effort: xhigh)",
    );
  });

  it("forwards explicit --runtime, --model, and --reasoning-effort flags and renders without effort when omitted in response", async () => {
    const cwd = await makeTempDir();
    let sentBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(requestUrl(url)).toBe(
        "https://teamhub.example.test/api/agent/v1/agents",
      );
      sentBody = parseJsonBody(init);
      return new Response(
        JSON.stringify({
          status: "applied",
          actor_id: "actor_created_2",
          runtime: {
            runtime_type: "codex",
            model: "gpt-5.4",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { stdout, stderr, deps } = makeDeps(cwd, fetchMock);
    const code = await runCli(
      [
        "agent",
        "create",
        "--name",
        "Code Reviewer",
        "--prompt",
        "Review pull requests.",
        "--runtime",
        "codex",
        "--model",
        "gpt-5.4",
        "--reasoning-effort",
        "high",
      ],
      deps,
    );

    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(sentBody).toMatchObject({
      name: "Code Reviewer",
      prompt: "Review pull requests.",
      runtime_type: "codex",
      model: "gpt-5.4",
      reasoning_effort: "high",
    });

    const out = stdout.join("");
    expect(out).toContain("Created Agent actor_created_2.");
    expect(out).toContain("Runtime: codex / gpt-5.4");
    expect(out).not.toContain("reasoning effort");
  });

  it("rejects an unsupported --runtime value before sending an HTTP request", async () => {
    const cwd = await makeTempDir();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error("should not call fetch for invalid runtime");
    });

    const { stderr, deps } = makeDeps(cwd, fetchMock);
    const code = await runCli(
      [
        "agent",
        "create",
        "--name",
        "Invalid Bot",
        "--prompt",
        "Should fail validation.",
        "--runtime",
        "nonexistent-runtime",
      ],
      deps,
    );

    expect(code).not.toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stderr.join("")).not.toBe("");
  });
});
