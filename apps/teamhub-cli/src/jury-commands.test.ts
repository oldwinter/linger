import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { resolveCommandApproval } from "./command-manifest.js";
import { findCommand } from "./domain-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTestEnv() {
  const dir = await mkdtemp(path.join(tmpdir(), "teamhub-jury-cli-"));
  tempRoots.push(dir);
  const env = writeCliConfig(dir, {
    url: "https://teamhub.test",
    token: `th_agent_${"J".repeat(43)}`,
    scope: { kind: "room", id: "room_one" },
  });
  return { cwd: dir, env };
}

const sampleVerdictCard = {
  schema_version: 1,
  debate_id: "debate_magi_9",
  topic: "Adaptive KV Compression",
  jury_mode: "single_local_multi_persona",
  summary: "2/3 Consensus · 1 Divergence",
  verdict_label: "split",
  tallies: { support: 2, caution: 0, oppose: 1, abstain: 0 },
  jurors: [
    {
      persona_id: "magi_melchior",
      name: "MELCHIOR",
      role_label: "Empirical Verifier",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "support",
      light: "green",
      headline: "Verified 1.7x decode speedup in section 4.2.",
      latency_ms: 480,
    },
    {
      persona_id: "magi_balthasar",
      name: "BALTHASAR",
      role_label: "Personal Vault Skeptic",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "oppose",
      light: "red",
      headline: "Conflicts with [[2026-11-oMLX-Bench]] 32k recall test.",
      latency_ms: 510,
    },
    {
      persona_id: "magi_casper",
      name: "CASPER",
      role_label: "Migration Architect",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "support",
      light: "green",
      headline: "Run a 15-minute 16k replay tomorrow morning.",
      latency_ms: 470,
    },
  ],
  consensus: ["Keep read-only isolation overnight."],
  divergences: [],
  recommended_next_steps: [
    "[Adopt into Wiki] Record section 4.2 speedup.",
    "[Mark for Experiment] Replay 16k recall test.",
    "[Reject & Archive] Skip CUDA patch.",
  ],
  rounds_completed: 1,
  total_tokens: 640,
  budget_exhausted: false,
  parse_mode: "structured",
  memory_guard: {
    constrained_24gb: true,
    max_active_debates: 1,
    effective_concurrency: 2,
    active_local_model_id: "qwen3.5-9b",
    multi_local_blocked: true,
    shared_prefix_cache_enabled: true,
    estimated_kv_delta_mib: 148,
  },
  details_collapsed_by_default: true,
  created_at: "2026-12-09T06:30:00Z",
};

describe("teamhub jury CLI commands", () => {
  it("resolves Tier A read-only guard as allow and Tier B run/post-verdict fail-closed as judge", () => {
    const guard = findCommand(["jury", "guard"]);
    const run = findCommand(["jury", "run"]);
    const post = findCommand(["jury", "post-verdict"]);
    expect(guard).toBeDefined();
    expect(run).toBeDefined();
    expect(post).toBeDefined();
    expect(resolveCommandApproval(guard!)).toBe("allow");
    expect(resolveCommandApproval(run!)).toBe("judge");
    expect(resolveCommandApproval(post!)).toBe("judge");
  });

  it("expands --preset magi on jury run and reads context from file", async () => {
    const { cwd, env } = await makeTestEnv();
    await writeFile(
      path.join(cwd, "reading-pack.txt"),
      "Paper excerpt + [[2026-11-oMLX-Bench]] note.",
      "utf8",
    );

    let capturedBody: Record<string, unknown> | undefined;
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCli(
      [
        "jury",
        "run",
        "Adaptive KV Compression",
        "--preset",
        "magi",
        "--model",
        "qwen3.5-9b",
        "--context-file",
        "reading-pack.txt",
        "--rounds",
        "2",
        "--json",
      ],
      {
        cwd,
        env,
        stdout: (chunk) => {
          stdout.push(chunk);
        },
        stderr: (chunk) => {
          stderr.push(chunk);
        },
        fetch: async (_url, init) => {
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          capturedBody = JSON.parse(rawBody) as Record<string, unknown>;
          return Response.json({
            debate_id: "debate_magi_9",
            topic: "Adaptive KV Compression",
            moderator_model_id: "qwen3.5-9b",
            requested_rounds: 2,
            completed_rounds: 2,
            total_tokens: 640,
            budget_exhausted: false,
            verdict_card: sampleVerdictCard,
          });
        },
      },
    );

    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(capturedBody).toMatchObject({
      topic: "Adaptive KV Compression",
      preset_pack: "magi_reading_club",
      model_id: "qwen3.5-9b",
      rounds: 2,
      context: "Paper excerpt + [[2026-11-oMLX-Bench]] note.",
    });
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      debate_id: "debate_magi_9",
      verdict_card: { verdict_label: "split" },
    });
  });

  it("rejects rounds > 3 locally before calling network", async () => {
    const { cwd, env } = await makeTestEnv();
    const stderr: string[] = [];
    const code = await runCli(
      ["jury", "run", "Too many rounds", "--preset", "magi", "--rounds", "4"],
      {
        cwd,
        env,
        stdout: () => {},
        stderr: (chunk) => {
          stderr.push(chunk);
        },
        fetch: async () => {
          throw new Error("should not call fetch");
        },
      },
    );
    expect(code).toBe(2);
    expect(stderr.join("")).toContain("--rounds");
  });

  it("accepts piped jury run output wrapper in jury post-verdict and sends --operation-id header", async () => {
    const { cwd, env } = await makeTestEnv();
    let capturedHeaders: Headers | undefined;
    let capturedBody: Record<string, unknown> | undefined;
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCli(
      [
        "jury",
        "post-verdict",
        "--verdict-file",
        "-",
        "--operation-id",
        "magi-2026-12-09",
        "--json",
      ],
      {
        cwd,
        env,
        readInput: async () =>
          JSON.stringify({
            debate_id: "debate_magi_9",
            verdict_card: sampleVerdictCard,
          }),
        stdout: (chunk) => {
          stdout.push(chunk);
        },
        stderr: (chunk) => {
          stderr.push(chunk);
        },
        fetch: async (_url, init) => {
          capturedHeaders = new Headers(init?.headers);
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          capturedBody = JSON.parse(rawBody) as Record<string, unknown>;
          return Response.json(
            {
              accepted: true,
              room_id: "room_one",
              inbox_id: "room:room_one",
              message_id: "msg_magi_9",
              format: "html_card",
              verdict_card: sampleVerdictCard,
              duplicate_request: false,
            },
            { status: 201 },
          );
        },
      },
    );

    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(capturedHeaders?.get("x-teamhub-operation-id")).toBe(
      "magi-2026-12-09",
    );
    expect(capturedBody).toMatchObject({
      format: "html_card",
      verdict_card: { debate_id: "debate_magi_9" },
    });
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      message_id: "msg_magi_9",
      accepted: true,
    });
  });

  it("maps 422 sensitive_verdict_blocked and 429 jury_busy to clean exit codes and messages", async () => {
    const { cwd, env } = await makeTestEnv();
    const stderr422: string[] = [];
    const code422 = await runCli(
      ["jury", "post-verdict", "--verdict", JSON.stringify(sampleVerdictCard)],
      {
        cwd,
        env,
        stdout: () => {},
        stderr: (chunk) => {
          stderr422.push(chunk);
        },
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "sensitive_verdict_blocked",
                message: "blocked",
                request_id: "req_422",
              },
            }),
            { status: 422, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(code422).toBe(2);
    expect(stderr422.join("")).toContain("sensitive_verdict_blocked");

    const stderr429: string[] = [];
    const code429 = await runCli(
      ["jury", "run", "Busy test", "--preset", "magi"],
      {
        cwd,
        env,
        stdout: () => {},
        stderr: (chunk) => {
          stderr429.push(chunk);
        },
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "jury_busy",
                message: "busy",
                request_id: "req_429",
              },
            }),
            { status: 429, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(code429).toBe(3);
    expect(stderr429.join("")).toContain("jury_busy");
  });

  it("blocks cloud providers and custom persona overrides locally for MAGI inputs before calling the API", async () => {
    const run = findCommand(["jury", "run"])!;
    expect(run.execute).toBeDefined();
    const executeRun = run.execute!;
    const neverFetch = {
      api: {
        POST: () => {
          throw new Error("should not call API");
        },
      },
    };

    await expect(
      executeRun(
        {
          topic: "Cloud MAGI attempt",
          preset_pack: "magi_reading_club",
          moderator_provider: "cloud",
        },
        { client: neverFetch } as never,
      ),
    ).rejects.toThrow(/local-only/i);

    await expect(
      executeRun(
        {
          topic: "Cloud MAGI persona attempt",
          personas: [
            {
              preset_id: "magi_melchior",
              model_id: "qwen3.5-9b",
              provider: "local",
            },
            {
              preset_id: "magi_balthasar",
              model_id: "claude-sonnet-4-6",
              provider: "cloud",
            },
          ],
        },
        { client: neverFetch } as never,
      ),
    ).rejects.toThrow(/local-only/i);

    await expect(
      executeRun(
        {
          topic: "Combined preset_pack and personas",
          preset_pack: "magi_reading_club",
          personas: [
            {
              preset_id: "sharp_pm",
              model_id: "qwen3.5-9b",
              provider: "local",
            },
            {
              preset_id: "cost_controller",
              model_id: "qwen3.5-9b",
              provider: "local",
            },
          ],
        },
        { client: neverFetch } as never,
      ),
    ).rejects.toThrow(/cannot be combined/i);
  });
});
