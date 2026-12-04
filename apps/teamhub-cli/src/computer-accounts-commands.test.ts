import { describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { displayText } from "./display-text.js";
import { requestUrlText } from "./test-support/fetch-text.js";

type Json = Record<string, unknown>;

const sampleAccount: Json = {
  id: "subacct_0123456789abcdef0123456789abcdef",
  computer_id: "computer_one",
  runtime: "claude",
  label: "Work Max",
  home_dir: "~/.claude-work",
  priority: 1,
  enabled: true,
  status: "rate_limited",
  cooldown_until: "2026-12-04T20:00:00Z",
  last_error: "Claude subscription quota resets at 2026-12-04T20:00:00Z",
  usage: {
    input_tokens: 12000,
    output_tokens: 4500,
    cache_read_tokens: 3000,
    requests: 14,
    window_reset_at: "2026-12-04T20:00:00Z",
    updated_at: "2026-12-04T18:30:00Z",
  },
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-04T18:30:00Z",
};

const sampleSummary: Json = {
  total_profiles: 1,
  ready_profiles: 0,
  rate_limited_profiles: 1,
  auth_expired_profiles: 0,
  disabled_profiles: 0,
  earliest_reset_at: "2026-12-04T20:00:00Z",
  total_input_tokens: 12000,
  total_output_tokens: 4500,
  total_cache_read_tokens: 3000,
  total_requests: 14,
};

function fixture(response: Json, status = 200) {
  const calls: { url: string; body: Json }[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    calls.push({
      url: requestUrlText(url),
      body: JSON.parse(displayText(init?.body ?? "{}")),
    });
    return Response.json(response, { status });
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

describe("computer accounts commands", () => {
  it("lists accounts with optional runtime filter and renders cooldown summary", async () => {
    const f = fixture({
      computer_id: "computer_one",
      viewer_is_owner: true,
      accounts: [sampleAccount],
      summary: sampleSummary,
    });
    expect(
      await runCli(
        ["computer", "accounts", "list", "--runtime", "claude"],
        f.deps,
      ),
    ).toBe(0);
    expect(f.calls).toEqual([
      {
        url: "https://teamhub.example/api/agent/v1/computer/accounts/list",
        body: { runtime: "claude" },
      },
    ]);
    const text = f.output.join("");
    expect(text).toContain("Computer computer_one");
    expect(text).toContain("Work Max");
    expect(text).toContain("status=rate_limited");
    expect(text).toContain("resets=2026-12-04T20:00:00Z");
  });

  it("adds a subscription account profile with priority and home dir", async () => {
    const created = {
      ...sampleAccount,
      status: "ready",
      cooldown_until: undefined,
    };
    const f = fixture(created, 201);
    expect(
      await runCli(
        [
          "computer",
          "accounts",
          "add",
          "--runtime",
          "claude",
          "--label",
          "Work Max",
          "--home-dir",
          "~/.claude-work",
          "--priority",
          "1",
        ],
        f.deps,
      ),
    ).toBe(0);
    expect(f.calls).toEqual([
      {
        url: "https://teamhub.example/api/agent/v1/computer/accounts/add",
        body: {
          runtime: "claude",
          label: "Work Max",
          home_dir: "~/.claude-work",
          priority: 1,
        },
      },
    ]);
    expect(f.output.join("")).toContain("Added subscription account:");
  });

  it("updates priority and rejects conflicting --enable/--disable flags", async () => {
    const f = fixture({ ...sampleAccount, priority: 2 });
    expect(
      await runCli(
        [
          "computer",
          "accounts",
          "update",
          "subacct_0123456789abcdef0123456789abcdef",
          "--priority",
          "2",
          "--enable",
        ],
        f.deps,
      ),
    ).toBe(0);
    expect(f.calls[0]).toEqual({
      url: "https://teamhub.example/api/agent/v1/computer/accounts/update",
      body: {
        account_id: "subacct_0123456789abcdef0123456789abcdef",
        priority: 2,
        enabled: true,
      },
    });

    const bad = fixture(sampleAccount);
    expect(
      await runCli(
        [
          "computer",
          "accounts",
          "update",
          "subacct_0123456789abcdef0123456789abcdef",
          "--enable",
          "--disable",
        ],
        bad.deps,
      ),
    ).not.toBe(0);
    expect(bad.calls).toEqual([]);
  });

  it("resets cooldown, removes account, and reads usage telemetry", async () => {
    const reset = fixture({
      ...sampleAccount,
      status: "ready",
      cooldown_until: undefined,
    });
    expect(
      await runCli(
        [
          "computer",
          "accounts",
          "reset-cooldown",
          "subacct_0123456789abcdef0123456789abcdef",
        ],
        reset.deps,
      ),
    ).toBe(0);
    expect(reset.output.join("")).toContain("Cooldown cleared");

    const removed = fixture({
      account_id: "subacct_0123456789abcdef0123456789abcdef",
      removed: true,
    });
    expect(
      await runCli(
        [
          "computer",
          "accounts",
          "remove",
          "subacct_0123456789abcdef0123456789abcdef",
        ],
        removed.deps,
      ),
    ).toBe(0);
    expect(removed.output.join("")).toContain("Removed subscription account");

    const usage = fixture({
      computer_id: "computer_one",
      accounts: [sampleAccount],
      summary: sampleSummary,
    });
    expect(await runCli(["computer", "accounts", "usage"], usage.deps)).toBe(0);
    expect(usage.output.join("")).toContain("14 requests, 12000 input tokens");
  });

  it.each([
    [["list", "--runtime", "unknown"]],
    [["add", "--runtime", "claude"]],
    [["add", "--label", "Only Label"]],
    [["add", "--runtime", "claude", "--label", "Bad", "--priority", "0"]],
    [["update", "subacct_1"]],
  ])(
    "rejects invalid arguments %j before sending HTTP requests",
    async (args) => {
      const f = fixture({});
      expect(await runCli(["computer", "accounts", ...args], f.deps)).not.toBe(
        0,
      );
      expect(f.calls).toEqual([]);
    },
  );
});
