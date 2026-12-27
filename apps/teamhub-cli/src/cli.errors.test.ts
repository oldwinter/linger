import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import * as fileExecutor from "./file-executor.js";
import { TeamHubFileError } from "./files/teamhub-working-copies.js";
import { createTeamHubClient } from "./http-client.js";
import { writeCliConfig } from "./test-support/cli-config.js";

vi.mock("./file-executor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./file-executor.js")>();
  return {
    ...actual,
    executeFileCommand: vi.fn(actual.executeFileCommand),
  };
});

const actualFileExecutor =
  await vi.importActual<typeof import("./file-executor.js")>(
    "./file-executor.js",
  );
const executeFileCommand = vi.mocked(fileExecutor.executeFileCommand);

const roots: string[] = [];
afterEach(async () => {
  executeFileCommand
    .mockReset()
    .mockImplementation(actualFileExecutor.executeFileCommand);
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function run(
  args: readonly string[],
  response?: () => Response,
  configured = true,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-cli-errors-"));
  roots.push(cwd);
  const fetcher = vi.fn<typeof fetch>(async () => {
    if (!response) throw new TypeError("offline");
    return response();
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    env: configured
      ? writeCliConfig(path.join(cwd, "config"), {
          scope: { kind: "room", id: "room_fixture" },
        })
      : { HOME: cwd },
    fetch: fetcher,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), fetcher };
}

describe("command errors name what to fix", () => {
  it("lists every missing Tracking Item field before any request", async () => {
    const result = await run([
      "tracking-items",
      "add",
      "--item",
      '{"kind":"meeting","content":"x"}',
    ]);
    expect(result.code).toBe(2);
    expect(result.fetcher).not.toHaveBeenCalled();
    expect(result.stderr).toBe(
      [
        "teamhub: invalid_input: The --item JSON does not match tracking-items add.",
        "Command: teamhub tracking-items add",
        "Issue: due_at: missing: required; use null if there is none.",
        "Issue: due_text: missing: required; use null if there is none.",
        "Issue: source_ref: missing: required.",
        "Issue: source_date: missing: required.",
        "Issue: source_timezone: missing: required.",
        "Issue: idempotency_key: missing: required.",
        "",
      ].join("\n"),
    );
  });

  it("gives JSON output the same issues", async () => {
    const result = await run([
      "tracking-items",
      "add",
      "--item",
      '{"kind":"event","content":"x","due_at":null,"due_text":null,"source_ref":"r","source_date":"2026-11-22","source_timezone":"UTC","idempotency_key":"k"}',
      "--json",
    ]);
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "invalid_input",
        message: "The --item JSON does not match tracking-items add.",
        command: "tracking-items add",
        details: {
          issues: [
            {
              path: "kind",
              code: "invalid_value",
              message: 'must be one of todo, question, meeting; got "event".',
            },
          ],
        },
        next_action: "fix_arguments",
        retryable: false,
      },
    });
  });

  it("shows a local message even when it names an address", async () => {
    const result = await run([
      "room",
      "handoff",
      "--inbox",
      "room_abc",
      "--content",
      "hi",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "teamhub: invalid_input: --inbox accepts only a room: address.",
    );
  });

  it("never sends a lone - as a body", async () => {
    const result = await run([
      "message",
      "send",
      "--attach",
      "report.pdf",
      "--content",
      "-",
    ]);
    expect(result.code).toBe(2);
    expect(result.fetcher).not.toHaveBeenCalled();
    expect(result.stderr).toContain(
      'Issue: --content: invalid_value: "-" would be sent as literal text; to read stdin use --file -.',
    );
  });

  it("names the output flag of a folder the command cannot write into", async () => {
    const result = await run([
      "docs",
      "get",
      "document_abc",
      "-o",
      "/nonexistent-teamhub-cli/dir/out.md",
    ]);
    expect(result.code).toBe(2);
    expect(result.fetcher).not.toHaveBeenCalled();
    expect(result.stderr).toContain(
      "teamhub: invalid_input: The -o path could not be written.",
    );
    expect(result.stderr).toContain(
      "Issue: -o: unwritable: /nonexistent-teamhub-cli/dir: not found.",
    );
    expect(result.stderr).not.toContain("ENOENT");
    const file = await run([
      "docs",
      "get",
      "document_abc",
      "--output",
      path.join(fileURLToPath(import.meta.url), "out.md"),
    ]);
    expect(file.stderr).toMatch(
      /Issue: --output: unwritable: .*cli\.errors\.test\.ts: not a directory\./u,
    );
  });

  it("rejects directory targets and unwritable output directories for docs get before network access", async () => {
    const dirTarget = await mkdtemp(path.join(tmpdir(), "teamhub-dir-target-"));
    roots.push(dirTarget);

    const existingDir = await run([
      "docs",
      "get",
      "document_abc",
      "-o",
      dirTarget,
    ]);
    expect(existingDir.code).toBe(2);
    expect(existingDir.fetcher).not.toHaveBeenCalled();
    expect(existingDir.stderr).toContain(
      "teamhub: invalid_input: The -o path could not be written.",
    );
    expect(existingDir.stderr).toContain(
      `Issue: -o: unwritable: ${dirTarget}: is a directory.`,
    );

    const trailingSlash = await run([
      "docs",
      "get",
      "document_abc",
      "--output",
      "missing-dir/",
    ]);
    expect(trailingSlash.code).toBe(2);
    expect(trailingSlash.fetcher).not.toHaveBeenCalled();
    expect(trailingSlash.stderr).toContain(
      "teamhub: invalid_input: The --output path could not be written.",
    );
    expect(trailingSlash.stderr).toContain(
      "Issue: --output: unwritable: missing-dir/: is a directory.",
    );

    const workDir = await mkdtemp(path.join(tmpdir(), "teamhub-doc-dir-cwd-"));
    roots.push(workDir);
    await mkdir(path.join(workDir, "document_abc"));
    const stderrDefaultDir: string[] = [];
    const fetcherDefaultDir = vi.fn<typeof fetch>();
    const defaultDirCode = await runCli(["docs", "get", "document_abc"], {
      cwd: workDir,
      env: writeCliConfig(path.join(workDir, "config"), {
        scope: { kind: "room", id: "room_fixture" },
      }),
      fetch: fetcherDefaultDir,
      stdout: () => {},
      stderr: (text) => {
        stderrDefaultDir.push(text);
      },
    });
    expect(defaultDirCode).toBe(2);
    expect(fetcherDefaultDir).not.toHaveBeenCalled();
    expect(stderrDefaultDir.join("")).toContain(
      "teamhub: invalid_input: A local file could not be written.",
    );
    expect(stderrDefaultDir.join("")).toContain(
      "Issue: file: unwritable: document_abc: is a directory.",
    );

    if (process.platform === "win32" || process.getuid?.() === 0) return;

    const lockedOut = path.join(dirTarget, "locked-out");
    await mkdir(lockedOut, { mode: 0o700 });
    const lockedCwd = path.join(dirTarget, "locked-cwd");
    await mkdir(lockedCwd, { mode: 0o700 });
    const configDir = path.join(dirTarget, "cfg");
    const env = writeCliConfig(configDir, {
      scope: { kind: "room", id: "room_fixture" },
    });
    await chmod(lockedOut, 0o500);
    await chmod(lockedCwd, 0o500);
    try {
      const readOnlyFlag = await run([
        "docs",
        "get",
        "document_abc",
        "-o",
        path.join(lockedOut, "out.md"),
      ]);
      expect(readOnlyFlag.code).toBe(2);
      expect(readOnlyFlag.fetcher).not.toHaveBeenCalled();
      expect(readOnlyFlag.stderr).toContain(
        "teamhub: invalid_input: The -o path could not be written.",
      );
      expect(readOnlyFlag.stderr).toContain(
        `Issue: -o: unwritable: ${lockedOut}: permission denied.`,
      );

      const stderrLockedCwd: string[] = [];
      const fetcherLockedCwd = vi.fn<typeof fetch>();
      const lockedCwdCode = await runCli(["docs", "get", "document_abc"], {
        cwd: lockedCwd,
        env,
        fetch: fetcherLockedCwd,
        stdout: () => {},
        stderr: (text) => {
          stderrLockedCwd.push(text);
        },
      });
      expect(lockedCwdCode).toBe(2);
      expect(fetcherLockedCwd).not.toHaveBeenCalled();
      expect(stderrLockedCwd.join("")).toContain(
        "teamhub: invalid_input: A local file could not be written.",
      );
      expect(stderrLockedCwd.join("")).toContain(
        "Issue: file: unwritable: .: permission denied.",
      );
    } finally {
      await chmod(lockedOut, 0o700);
      await chmod(lockedCwd, 0o700);
    }
  });

  it("replaces TeamHub's prose with the code's template but keeps its issues", async () => {
    const result = await run(
      ["agent", "get", "--agent-id", "actor_one"],
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: "not_found",
              message: "agent actor_one missing in room:room_secret",
              request_id: "request_one",
              issues: [
                {
                  path: "actor_id",
                  code: "unknown_agent",
                  message: "No such Agent.",
                },
              ],
            },
          }),
          { status: 404, headers: { "content-type": "application/json" } },
        ),
    );
    expect(result.code).toBe(5);
    expect(result.stderr).toContain(
      "teamhub: not_found: The requested resource is unavailable.",
    );
    expect(result.stderr).toContain(
      "Issue: actor_id: unknown_agent: No such Agent.",
    );
    expect(result.stderr).not.toContain("room_secret");
  });

  it("renders structured reaction issues for message emoji without leaking remote prose", async () => {
    const result = await run(
      ["message", "emoji", "message_card_reply", "ok_hand"],
      () =>
        Response.json(
          {
            error: {
              code: "invalid_request",
              message:
                "internal card_context_message_id prose room:room_secret",
              request_id: "request_emoji_unsupported",
              issues: [
                {
                  path: "message_id",
                  code: "reaction_unsupported",
                  message:
                    "This Message does not support Reactions; only regular conversation Messages accept emoji Reactions (cards and card replies do not).",
                },
              ],
            },
          },
          { status: 400 },
        ),
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "teamhub: invalid_request: TeamHub rejected the request; see the issues, or check this command's --help and --schema.",
    );
    expect(result.stderr).toContain(
      "Issue: message_id: reaction_unsupported: This Message does not support Reactions; only regular conversation Messages accept emoji Reactions (cards and card replies do not).",
    );
    expect(result.stderr).not.toContain("room_secret");
    expect(result.stderr).not.toContain("card_context_message_id");
  });

  it("omits 'see the issues' for remote invalid_request without issues in text and JSON output", async () => {
    const makeResponse = () =>
      Response.json(
        {
          error: {
            code: "invalid_request",
            message: "internal remote prose room:room_secret",
            request_id: "request_no_issues",
          },
        },
        { status: 400 },
      );

    const text = await run(
      ["message", "emoji", "message_one", "ok_hand"],
      makeResponse,
    );
    expect(text.code).toBe(2);
    expect(text.stderr).toContain(
      "teamhub: invalid_request: TeamHub rejected the request; check this command's --help and --schema.",
    );
    expect(text.stderr).not.toContain("see the issues");
    expect(text.stderr).not.toContain("room_secret");

    const json = await run(
      ["message", "emoji", "message_one", "ok_hand", "--json"],
      makeResponse,
    );
    expect(json.code).toBe(2);
    expect(JSON.parse(json.stderr).error).toMatchObject({
      code: "invalid_request",
      message:
        "TeamHub rejected the request; check this command's --help and --schema.",
      command: "message emoji",
    });
    expect(json.stderr).not.toContain("see the issues");
    expect(json.stderr).not.toContain("room_secret");
  });

  it("checks the input before the configuration", async () => {
    const result = await run(
      ["tracking-items", "add", "--item", '{"kind":"meeting","content":"x"}'],
      undefined,
      false,
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "Issue: due_text: missing: required; use null if there is none.",
    );
  });

  it("lists the commands of a group for an unknown subcommand", async () => {
    const result = await run(["tracking-items", "ad", "--json"]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr).error).toEqual({
      code: "usage",
      message: 'Unknown command "tracking-items ad".',
      details: {
        group: "tracking-items",
        commands: ["list", "add", "update", "done"],
      },
      next_action: "fix_arguments",
      retryable: false,
    });
    const text = await run(["tracking-items", "ad"]);
    expect(text.stderr).toContain(
      "Commands in tracking-items: list, add, update, done.",
    );
  });

  it("lists the allowed flags and the usage for an unknown flag", async () => {
    const result = await run(["tracking-items", "add", "--bogus"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      [
        "teamhub: usage: Unknown flag --bogus.",
        "Command: teamhub tracking-items add",
        "Issue: --bogus: unknown_field: not allowed. Allowed: --item, --item-file, --json.",
        "Usage: teamhub tracking-items add [flags]",
        "",
      ].join("\n"),
    );
  });

  it("names the flag, line and column of broken JSON", async () => {
    const result = await run([
      "tracking-items",
      "add",
      "--item",
      '{\n  "kind": "meeting",\n  content: "x"\n}',
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "Issue: --item: invalid_json: line 3, column 3: expected a property name in double quotes.",
    );
  });

  it("names a flag range with its bounds and the given value", async () => {
    const result = await run(["tracking-items", "list", "--limit", "0"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      "Issue: --limit: out_of_range: must be an integer from 1 to 200; got 0.",
    );
  });

  it("reports a lost Tracking Item write as an unknown outcome", async () => {
    const item = JSON.stringify({
      kind: "todo",
      content: "x",
      due_at: null,
      due_text: null,
      source_ref: "message_1",
      source_date: "2026-11-23",
      source_timezone: "UTC",
      idempotency_key: "key-1",
    });
    const result = await run([
      "tracking-items",
      "add",
      "--item",
      item,
      "--json",
    ]);
    expect(result.code).toBe(1);
    const error = JSON.parse(result.stderr).error;
    expect(error.code).toBe("outcome_unknown");
    expect(error.message).toContain("same idempotency_key");
    expect(result.fetcher).toHaveBeenCalledTimes(1);
    expect(
      new Headers(result.fetcher.mock.calls[0]![1]!.headers).has(
        "x-teamhub-operation-id",
      ),
    ).toBe(false);
  });

  it("names a response without TeamHub's envelope by its status", async () => {
    const result = await run(
      ["tracking-items", "list", "--json"],
      () => new Response("denied", { status: 401 }),
    );
    expect(result.code).toBe(4);
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "unauthenticated",
      message: "The Agent identity credential is invalid or expired.",
    });
  });

  it("treats a bare 429 as rate limiting and a bare 408 as a dependency failure", async () => {
    const limited = await run(
      ["tracking-items", "list", "--json"],
      () => new Response("slow down", { status: 429 }),
    );
    expect(limited.code).toBe(1);
    expect(JSON.parse(limited.stderr).error.code).toBe("provider_rate_limited");
    const timedOut = await run(
      ["tracking-items", "list", "--json"],
      () => new Response("timeout", { status: 408 }),
    );
    expect(timedOut.code).toBe(1);
    expect(JSON.parse(timedOut.stderr).error.code).toBe(
      "dependency_unavailable",
    );
  });

  it("lowercases a TeamHub code and shows its request ID", async () => {
    const result = await run(["tracking-items", "list"], () =>
      Response.json(
        {
          error: {
            code: "DEPENDENCY_UNAVAILABLE",
            message: "postgres timed out at 10.0.0.4",
            request_id: "req_1",
          },
        },
        { status: 503 },
      ),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      [
        "teamhub: dependency_unavailable: A service TeamHub depends on is temporarily unavailable; run this command again later.",
        "Command: teamhub tracking-items list",
        "Request ID: req_1",
        "",
      ].join("\n"),
    );
  });

  it("reports unknown top-level flags by name instead of empty quotes", async () => {
    const version = await run(["--version"], undefined, false);
    expect(version.code).toBe(2);
    expect(version.stderr).toBe(
      'teamhub: usage: Unknown option "--version". Run teamhub --help for the command list.\n',
    );

    const bogus = await run(["--bogus", "--json"], undefined, false);
    expect(bogus.code).toBe(2);
    expect(JSON.parse(bogus.stderr).error).toEqual({
      code: "usage",
      message:
        'Unknown option "--bogus". Run teamhub --help for the command list.',
      next_action: "fix_arguments",
      retryable: false,
    });
  });

  it("includes the redacted target origin and errno in connection_failed without leaking credentials or prose", async () => {
    const cause = Object.assign(
      new Error("connect ECONNREFUSED 127.0.0.1:46199 secret-proxy-prose"),
      { code: "ECONNREFUSED" },
    );
    const networkError = new TypeError("fetch failed", { cause });
    const dir = await mkdtemp(path.join(tmpdir(), "teamhub-cli-conn-"));
    roots.push(dir);
    const env = writeCliConfig(path.join(dir, "config"), {
      url: "http://127.0.0.1:46199",
      scope: { kind: "room", id: "room_fixture" },
    });
    let stderr = "";
    const code = await runCli(["tracking-items", "list"], {
      cwd: dir,
      env,
      fetch: () => Promise.reject(networkError),
      stdout: () => undefined,
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain(
      "teamhub: connection_failed: Could not reach TeamHub at http://127.0.0.1:46199 (ECONNREFUSED).",
    );
    expect(stderr).not.toContain("secret-proxy-prose");

    // Direct client check: strips any userinfo, path, and query from raw URL.
    const client = createTeamHubClient(
      {
        url: "http://alice:super-secret@127.0.0.1:46199/prefix?token=leak",
        token: "th_agent_fixture",
        identityKey: "id_fixture",
      },
      { fetch: () => Promise.reject(networkError) },
    );
    await expect(client.request("/api/agent/v1/health")).rejects.toMatchObject({
      code: "connection_failed",
      message:
        "Could not reach TeamHub at http://127.0.0.1:46199 (ECONNREFUSED).",
    });
  });

  it("exits 126 immediately when invoked with the internal Windows directory protection flag", async () => {
    const result = await run(["--linger-internal-protect-windows-dirs"]);
    expect(result.code).toBe(126);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(result.fetcher).not.toHaveBeenCalled();
  });

  it("preserves TeamHubFileError state_unavailable code and details.reason in JSON output", async () => {
    executeFileCommand.mockRejectedValueOnce(
      new TeamHubFileError(
        "state_unavailable",
        "Could not protect local recovery metadata (UNSAFE_OWNER). Check workspace ownership and permissions before retrying.",
        { reason: "UNSAFE_OWNER" },
      ),
    );
    const result = await run(["docs", "list", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "state_unavailable",
        message:
          "Could not protect local recovery metadata (UNSAFE_OWNER). Check workspace ownership and permissions before retrying.",
        command: "docs list",
        details: { reason: "UNSAFE_OWNER" },
        next_action: "inspect_error",
        retryable: false,
      },
    });
  });

  it("exits 3 with actionable guidance when message send hits duplicate_message", async () => {
    const duplicateResponse = () =>
      Response.json(
        {
          error: {
            code: "duplicate_message",
            message: "server prose that should be replaced by CLI template",
            request_id: "req_dup_1",
            details: { existing_message_id: "message_prev_1" },
          },
        },
        { status: 409 },
      );
    const jsonResult = await run(
      ["message", "send", "--content", "Got it, starting now.", "--json"],
      duplicateResponse,
    );
    expect(jsonResult.code).toBe(3);
    expect(jsonResult.stdout).toBe("");
    const parsed = JSON.parse(jsonResult.stderr);
    expect(parsed.error.code).toBe("duplicate_message");
    expect(parsed.error.message).toContain("Do not repeat acknowledgements");
    expect(parsed.error.message).toContain("teamhub task create");
    expect(parsed.error.message).not.toContain("server prose");
    expect(parsed.error.details.http_status).toBe(409);
    expect(parsed.error.details.request_id).toBe("req_dup_1");
    expect(parsed.error.details.existing_message_id).toBe("message_prev_1");

    const textResult = await run(
      ["message", "send", "--content", "Got it, starting now."],
      duplicateResponse,
    );
    expect(textResult.code).toBe(3);
    expect(textResult.stderr).toContain("teamhub: duplicate_message:");
    expect(textResult.stderr).toContain("Existing message: message_prev_1");
    expect(textResult.stderr).not.toContain("Authorization card:");
  });

  it("reports outbound_circuit_open on connected app writes as retryable dispatched=false instead of outcome_unknown", async () => {
    const circuitOpenResponse = () =>
      Response.json(
        {
          error: {
            code: "outbound_circuit_open",
            message:
              "Outbound calls to connector:github:write are temporarily paused by the circuit breaker; retry after 45s",
            request_id: "req_gh_open",
            issues: [
              {
                path: "outbound_guard",
                code: "outbound_circuit_open",
                message:
                  "Outbound calls to connector:github:write are temporarily paused (minute_quota_exceeded); retry after 45s",
              },
            ],
          },
        },
        { status: 429, headers: { "Retry-After": "45" } },
      );

    const jsonResult = await run(
      [
        "apps",
        "execute",
        "--connectionId",
        "connection_gh",
        "--toolSlug",
        "GITHUB_CREATE_A_PULL_REQUEST",
        "--toolVersion",
        "20261009_00",
        "--arguments",
        '{"owner":"acme","repo":"app"}',
        "--operation-id",
        "op-gh-write-1",
        "--json",
      ],
      circuitOpenResponse,
    );
    expect(jsonResult.code).toBe(1);
    const parsed = JSON.parse(jsonResult.stderr).error;
    expect(parsed.code).toBe("outbound_circuit_open");
    expect(parsed.code).not.toBe("outcome_unknown");
    expect(parsed.details).toMatchObject({
      http_status: 429,
      request_id: "req_gh_open",
      operation_id: "op-gh-write-1",
      retryable: true,
      dispatched: false,
      retry_after_seconds: 45,
    });

    // Contrast: an opaque HTTP 500 on an external write still stays outcome_unknown (dispatched=true).
    const unknownResult = await run(
      [
        "apps",
        "execute",
        "--connectionId",
        "connection_gh",
        "--toolSlug",
        "GITHUB_CREATE_A_PULL_REQUEST",
        "--toolVersion",
        "20261009_00",
        "--arguments",
        '{"owner":"acme","repo":"app"}',
        "--operation-id",
        "op-gh-write-2",
        "--json",
      ],
      () =>
        Response.json(
          {
            error: {
              code: "internal_error",
              message: "unexpected server error",
              request_id: "req_gh_500",
            },
          },
          { status: 500 },
        ),
    );
    expect(unknownResult.code).toBe(1);
    const unknownError = JSON.parse(unknownResult.stderr).error;
    expect(unknownError.code).toBe("outcome_unknown");
    expect(unknownError.details).toMatchObject({
      operation_id: "op-gh-write-2",
      retryable: false,
      dispatched: true,
    });
  });

  it("isolates throwing onExecute and onResult observers so pre-request writes never become outcome_unknown", async () => {
    const workDir = await mkdtemp(
      path.join(tmpdir(), "teamhub-observer-guard-"),
    );
    roots.push(workDir);
    const env = writeCliConfig(path.join(workDir, "cfg"), {
      url: "https://teamhub.test",
      token: "th_agent_observer_test_token",
      scope: { kind: "room", id: "room_one" },
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        id: "room_one",
        tenant_id: "tenant_1",
        name: "Safe Name",
        kind: "room",
        archived: false,
        created_at: "2026-10-01T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      }),
    );

    const code = await runCli(
      ["room", "update", "room_one", "--name", "Safe Name", "--json"],
      {
        cwd: workDir,
        env,
        fetch: fetcher,
        stdout: (chunk) => {
          stdout.push(chunk);
        },
        stderr: (chunk) => {
          stderr.push(chunk);
        },
        onExecute: () => {
          throw new Error("observer onExecute boom");
        },
        onResult: () => {
          throw new Error("observer onResult boom");
        },
      },
    );

    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      id: "room_one",
      name: "Safe Name",
    });
  });
});
