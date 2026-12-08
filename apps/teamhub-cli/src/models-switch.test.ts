import { describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { displayText } from "./display-text.js";
import { requestUrlText } from "./test-support/fetch-text.js";

type Json = Record<string, unknown>;

const pendingConfirmationResponse: Json = {
  status: "pending_confirmation",
  approval_request_id: "dec_switch_1",
  room_id: "room_one",
  message_id: "msg_switch_1",
  expires_at: "2026-12-09T15:00:00Z",
  action_code: "models.source.switch",
  action_summary: "Switch model source (subscription -> subscription)",
};

function createFixture(response: Json = pendingConfirmationResponse) {
  const calls: { url: string; body: Json }[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    calls.push({
      url: requestUrlText(url),
      body: JSON.parse(displayText(init?.body ?? "{}")),
    });
    return Response.json(response, { status: 200 });
  });
  const deps = {
    cwd: process.cwd(),
    env: {
      TEAMHUB_URL: "https://teamhub.example",
      TEAMHUB_TOKEN: "th_agent_fixture",
    },
    fetch: fetcher,
    stdout: (s: string) => void output.push(s),
    stderr: (s: string) => void errors.push(s),
  };
  return { calls, output, errors, deps };
}

describe("models switch CLI parity", () => {
  it("sends --model, --effort, and --on-busy defer for Antigravity bulk switching and exits 6 for Tier C confirmation", async () => {
    const f = createFixture();
    const exitCode = await runCli(
      [
        "models",
        "switch",
        "--mode",
        "subscription",
        "--runtime",
        "antigravity",
        "--model",
        "gemini-4-neon",
        "--effort",
        "xhigh",
        "--on-busy",
        "defer",
        "--json",
      ],
      f.deps,
    );
    expect(exitCode).toBe(6);
    expect(f.calls).toEqual([
      {
        url: "https://teamhub.example/api/agent/v1/models/switch",
        body: {
          mode: "subscription",
          runtime: "antigravity",
          model: "gemini-4-neon",
          reasoning_effort: "xhigh",
          on_busy: "defer",
          operation_id: expect.any(String),
        },
      },
    ]);
    const parsed = JSON.parse(f.output.join(""));
    expect(parsed.status).toBe("pending_confirmation");
    expect(parsed.action_code).toBe("models.source.switch");
  });

  it("defaults on_busy to defer when neither --on-busy nor --force-terminate is supplied", async () => {
    const f = createFixture();
    const exitCode = await runCli(
      ["models", "switch", "--mode", "subscription", "--runtime", "claude"],
      f.deps,
    );
    expect(exitCode).toBe(6);
    expect(f.calls[0]?.body).toEqual({
      mode: "subscription",
      runtime: "claude",
      on_busy: "defer",
      operation_id: expect.any(String),
    });
  });

  it("keeps --force-terminate backward compatible as on_busy=terminate", async () => {
    const f = createFixture();
    const exitCode = await runCli(
      [
        "models",
        "switch",
        "--mode",
        "subscription",
        "--runtime",
        "codex",
        "--force-terminate",
      ],
      f.deps,
    );
    expect(exitCode).toBe(6);
    expect(f.calls[0]?.body).toEqual({
      mode: "subscription",
      runtime: "codex",
      on_busy: "terminate",
      force_terminate: true,
      operation_id: expect.any(String),
    });
  });

  it("supports --scope selected with --agent-ids and --on-busy skip", async () => {
    const f = createFixture();
    const exitCode = await runCli(
      [
        "models",
        "switch",
        "--mode",
        "subscription",
        "--runtime",
        "antigravity",
        "--model",
        "gemini-4-neon",
        "--on-busy",
        "skip",
        "--scope",
        "selected",
        "--agent-ids",
        "actor_a, actor_b, actor_a",
        "--json",
      ],
      f.deps,
    );
    expect(exitCode).toBe(6);
    expect(f.calls[0]?.body).toEqual({
      mode: "subscription",
      runtime: "antigravity",
      model: "gemini-4-neon",
      on_busy: "skip",
      agent_scope: "selected",
      agent_ids: ["actor_a", "actor_b"],
      operation_id: expect.any(String),
    });
  });

  it("rejects conflicting --force-terminate and --on-busy defer", async () => {
    const f = createFixture();
    const exitCode = await runCli(
      [
        "models",
        "switch",
        "--mode",
        "subscription",
        "--runtime",
        "antigravity",
        "--on-busy",
        "defer",
        "--force-terminate",
        "--json",
      ],
      f.deps,
    );
    expect(exitCode).toBe(2);
    expect(f.calls).toHaveLength(0);
  });

  it("rejects invalid --effort token and --scope selected without --agent-ids", async () => {
    const badEffort = createFixture();
    expect(
      await runCli(
        [
          "models",
          "switch",
          "--mode",
          "subscription",
          "--runtime",
          "antigravity",
          "--effort",
          "not valid!",
        ],
        badEffort.deps,
      ),
    ).toBe(2);
    expect(badEffort.calls).toHaveLength(0);

    const missingIds = createFixture();
    expect(
      await runCli(
        [
          "models",
          "switch",
          "--mode",
          "subscription",
          "--runtime",
          "antigravity",
          "--scope",
          "selected",
        ],
        missingIds.deps,
      ),
    ).toBe(2);
    expect(missingIds.calls).toHaveLength(0);
  });
});
