import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import {
  parseWhereRule,
  WEBHOOK_SECRET_UI_ONLY_HINT,
} from "./webhook-commands.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function setupRoom(scopeKind: "room" | "task" = "room") {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-webhook-cli-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    scope: {
      kind: scopeKind,
      id: scopeKind === "room" ? "room_one" : "task_one",
    },
  });
  return { root, env };
}

describe("webhook CLI commands", () => {
  it("parses shorthand --where predicates", () => {
    expect(parseWhereRule("action=opened")).toEqual({
      path: "action",
      op: "eq",
      value: "opened",
    });
    expect(parseWhereRule("draft!=true")).toEqual({
      path: "draft",
      op: "neq",
      value: true,
    });
    expect(parseWhereRule("issue.title~urgent")).toEqual({
      path: "issue.title",
      op: "contains",
      value: "urgent",
    });
    expect(parseWhereRule("action:in:opened,reopened,submitted")).toEqual({
      path: "action",
      op: "in",
      values: ["opened", "reopened", "submitted"],
    });
    expect(parseWhereRule("pull_request.merged_at:exists")).toEqual({
      path: "pull_request.merged_at",
      op: "exists",
    });
    expect(parseWhereRule("sender.bot:!exists")).toEqual({
      path: "sender.bot",
      op: "not_exists",
    });
  });

  it("blocks webhook management inside a Task context", async () => {
    const { root, env } = await setupRoom("task");
    let stderr = "";
    const fetchMock = vi.fn<typeof fetch>();
    const code = await runCli(
      ["webhook", "create", "--name", "GitHub", "--adapter", "github"],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: () => {},
        stderr: (chunk) => {
          stderr += chunk;
        },
      },
    );
    expect(code).not.toBe(0);
    expect(stderr).toContain("cannot create or manage inbound webhooks");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates a webhook endpoint without printing its secret URL or signing secret to Agent CLI", async () => {
    const { root, env } = await setupRoom("room");
    let stdout = "";
    let jsonStdout = "";
    let capturedBody: Record<string, unknown> | undefined;
    const rawIngestPath = "/hooks/v1/wh_0123456789abcdef0123456789abcdef";
    const rawSecret = "whsec_secret_once";
    const endpointFixture = {
      id: "wh_0123456789abcdef0123456789abcdef",
      tenant_id: "tenant_one",
      owner_actor_id: "actor_human",
      name: "GitHub PRs",
      ingest_path: rawIngestPath,
      adapter: "github",
      secret_epoch: 1,
      filters: {
        where: [{ path: "action", op: "in", values: ["opened", "submitted"] }],
        pick: ["action", "pull_request.number"],
        subject_from: "repository.full_name",
      },
      rate_limit_per_hour: 120,
      enabled: true,
      created_by_actor_id: "actor_agent",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    };
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      expect(url).toContain("/api/agent/v1/webhooks");
      capturedBody = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      return Response.json(
        {
          endpoint: endpointFixture,
          secret: rawSecret,
        },
        { status: 201 },
      );
    });

    const createArgs = [
      "webhook",
      "create",
      "--name",
      "GitHub PRs",
      "--adapter",
      "github",
      "--rate-limit",
      "120",
      "--where",
      "action:in:opened,submitted",
      "--pick",
      "action",
      "--pick",
      "pull_request.number",
      "--subject-from",
      "repository.full_name",
    ];
    const code = await runCli(createArgs, {
      cwd: root,
      env,
      fetch: fetchMock,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(capturedBody).toEqual({
      name: "GitHub PRs",
      adapter: "github",
      rate_limit_per_hour: 120,
      filters: {
        where: [{ path: "action", op: "in", values: ["opened", "submitted"] }],
        pick: ["action", "pull_request.number"],
        subject_from: "repository.full_name",
      },
    });
    expect(stdout).toContain(
      "Webhook: GitHub PRs (wh_0123456789abcdef0123456789abcdef)",
    );
    expect(stdout).toContain(`Callback URL: ${WEBHOOK_SECRET_UI_ONLY_HINT}`);
    expect(stdout).toContain(`Signing secret: ${WEBHOOK_SECRET_UI_ONLY_HINT}`);
    expect(stdout).not.toContain(rawSecret);
    expect(stdout).not.toContain(rawIngestPath);

    const jsonCode = await runCli([...createArgs, "--json"], {
      cwd: root,
      env,
      fetch: fetchMock,
      stdout: (chunk) => {
        jsonStdout += chunk;
      },
      stderr: () => {},
    });
    expect(jsonCode).toBe(0);
    expect(jsonStdout).not.toContain(rawSecret);
    expect(jsonStdout).not.toContain(rawIngestPath);
    const parsed = JSON.parse(jsonStdout) as {
      endpoint: Record<string, unknown>;
      secret: string;
    };
    expect(parsed.endpoint.id).toBe(endpointFixture.id);
    expect(parsed.endpoint.name).toBe("GitHub PRs");
    expect(parsed.endpoint.ingest_path).toBe(WEBHOOK_SECRET_UI_ONLY_HINT);
    expect(parsed.secret).toBe(WEBHOOK_SECRET_UI_ONLY_HINT);
  });

  it("redacts webhook ingress URLs and rotated secrets across list, get, update, and rotate-secret in text and JSON modes", async () => {
    const { root, env } = await setupRoom("room");
    const rawIngestPath = "/hooks/v1/wh_abcdef0123456789abcdef0123456789";
    const rawRotatedSecret = "whsec_rotated_secret_never_print";
    const endpoint = {
      id: "wh_abcdef0123456789abcdef0123456789",
      tenant_id: "tenant_one",
      owner_actor_id: "actor_human",
      name: "Linear Triage",
      ingest_path: rawIngestPath,
      adapter: "linear",
      secret_epoch: 2,
      filters: {},
      rate_limit_per_hour: 200,
      enabled: true,
      created_by_actor_id: "actor_agent",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    };

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/webhooks/query")) {
        return Response.json({ items: [endpoint] });
      }
      if (url.endsWith("/webhooks/rotate-secret")) {
        return Response.json({
          endpoint: { ...endpoint, secret_epoch: 3 },
          secret: rawRotatedSecret,
        });
      }
      return Response.json(endpoint);
    });

    const cases: readonly (readonly string[])[] = [
      ["webhook", "list"],
      ["webhook", "list", "--json"],
      ["webhook", "get", endpoint.id],
      ["webhook", "get", endpoint.id, "--json"],
      ["webhook", "update", endpoint.id, "--name", "Linear Triage"],
      ["webhook", "update", endpoint.id, "--name", "Linear Triage", "--json"],
      ["webhook", "rotate-secret", endpoint.id],
      ["webhook", "rotate-secret", endpoint.id, "--json"],
    ];

    for (const argv of cases) {
      let out = "";
      const code = await runCli(argv, {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: () => {},
      });
      expect(code, argv.join(" ")).toBe(0);
      expect(out, argv.join(" ")).toContain(endpoint.id);
      expect(out, argv.join(" ")).toContain("Linear Triage");
      expect(out, argv.join(" ")).toContain(WEBHOOK_SECRET_UI_ONLY_HINT);
      expect(out, argv.join(" ")).not.toContain(rawIngestPath);
      expect(out, argv.join(" ")).not.toContain(rawRotatedSecret);
    }
  });

  it("uses LingerX UI branding and handles server-redacted Agent API responses", async () => {
    expect(WEBHOOK_SECRET_UI_ONLY_HINT).toContain("LingerX UI");
    expect(WEBHOOK_SECRET_UI_ONLY_HINT).not.toContain("Linger UI");

    const { root, env } = await setupRoom("room");
    const opaqueHandle = "wh_99887766554433221100ffeeddccbbaa";
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          endpoint: {
            id: opaqueHandle,
            tenant_id: "tenant_one",
            owner_actor_id: "actor_human",
            name: "Sentry Prod",
            ingest_path: WEBHOOK_SECRET_UI_ONLY_HINT,
            adapter: "sentry",
            secret_epoch: 1,
            filters: {},
            rate_limit_per_hour: 200,
            enabled: true,
            created_by_actor_id: "actor_agent",
            created_at: "2026-12-13T00:00:00Z",
            updated_at: "2026-12-13T00:00:00Z",
          },
          secret: WEBHOOK_SECRET_UI_ONLY_HINT,
        },
        { status: 201 },
      ),
    );

    let jsonOut = "";
    const code = await runCli(
      [
        "webhook",
        "create",
        "--name",
        "Sentry Prod",
        "--adapter",
        "sentry",
        "--json",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          jsonOut += chunk;
        },
        stderr: () => {},
      },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(jsonOut) as {
      endpoint: { id: string; ingest_path: string };
      secret: string;
    };
    expect(parsed.endpoint.id).toBe(opaqueHandle);
    expect(parsed.endpoint.ingest_path).toBe(WEBHOOK_SECRET_UI_ONLY_HINT);
    expect(parsed.secret).toBe(WEBHOOK_SECRET_UI_ONLY_HINT);
  });

  it("supports routine create with --cron, --model, --precheck and routine watch-pr", async () => {
    const { root, env } = await setupRoom("room");
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const parsed = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      calls.push({ url, body: parsed });
      if (url.endsWith("/api/agent/v1/routines/watch-pr")) {
        return Response.json({
          routine: {
            id: "routine_watch_77",
            name: `Watch PR ${String(parsed.pr)}`,
            instruction: `Watch GitHub PR ${String(parsed.pr)}`,
            schedule: {
              kind: "once_wait",
              wait_event_source: "github",
              wait_event_key: parsed.pr,
              wait_event_kinds: [
                "ci_failed",
                "ci_finished",
                "ci_passed",
                "comment",
                "pr_closed",
                "pr_conflicted",
                "pr_merged",
                "pr_pushed",
                "review",
                "review_comment",
              ],
              run_at: parsed.by ?? "2026-12-30T18:00:00Z",
              timezone: "UTC",
            },
            watch_pr: {
              pr_subject: parsed.pr,
              attempt: 0,
              max_attempts: parsed.max_attempts ?? 2,
              awaiting_push: false,
            },
            mention_actor_id: parsed.mention_actor_id,
            model_override: parsed.model_override,
            enabled: true,
            revision: 1,
          },
        });
      }
      return Response.json({
        routine: {
          id: "routine_new",
          name: parsed.name,
          instruction: parsed.instruction,
          schedule: parsed.schedule,
          model_override: parsed.model_override,
          precheck_command: parsed.precheck_command,
          enabled: true,
          revision: 1,
        },
      });
    });

    let cronOut = "";
    const cronCode = await runCli(
      [
        "routine",
        "create",
        "--name",
        "Weekday CI check",
        "--content",
        "Summarize failed CI runs.",
        "--cron",
        "*/15 9-18 * * 1-5",
        "--timezone",
        "Asia/Shanghai",
        "--model",
        "fast",
        "--precheck",
        "gh pr checks --failed",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          cronOut += chunk;
        },
        stderr: () => {},
      },
    );
    expect(cronCode).toBe(0);
    expect(cronOut).toContain("cron */15 9-18 * * 1-5 (Asia/Shanghai)");
    expect(cronOut).toContain("Model override: fast");
    expect(cronOut).toContain("Precheck command: gh pr checks --failed");
    expect(calls[0]?.body.schedule).toEqual({
      kind: "cron",
      cron_expression: "*/15 9-18 * * 1-5",
      timezone: "Asia/Shanghai",
    });

    let watchOut = "";
    const watchCode = await runCli(
      [
        "routine",
        "watch-pr",
        "https://github.com/OldWinter/Linger/pull/77",
        "--by",
        "2026-12-30T18:00:00Z",
        "--model",
        "pro",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          watchOut += chunk;
        },
        stderr: () => {},
      },
    );
    expect(watchCode).toBe(0);
    expect(watchOut).toContain(
      "once_wait github oldwinter/linger#77 by 2026-12-30T18:00:00Z",
    );
    expect(watchOut).toContain("PR: oldwinter/linger#77");
    expect(watchOut).toContain("Attempts: 0/2");
    expect(calls[1]?.url).toContain("/api/agent/v1/routines/watch-pr");
    expect(calls[1]?.body.pr).toBe("oldwinter/linger#77");
    expect(calls[1]?.body.by).toBe("2026-12-30T18:00:00Z");
    expect(calls[1]?.body.mention_actor_id).toBe("self");
    expect(calls[1]?.body.model_override).toBe("pro");
  });

  it("supports webhook check for recent deliveries and sample payloads with strict redaction and validation", async () => {
    const { root, env } = await setupRoom("room");
    const hookId = "wh_0123456789abcdef0123456789abcdef";
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const body = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      calls.push({ url, body });
      return Response.json({
        webhook_id: hookId,
        webhook_name: "GitHub PRs",
        adapter: "github",
        enabled: true,
        mode: body.payload ? "sample" : "deliveries",
        total_count: 2,
        matched_count: 1,
        unmatched_count: 1,
        indeterminate_count: 0,
        // Defensively simulate leaked sensitive keys and unknown fields to verify strict CLI whitelist projection.
        ingest_path: "/hooks/v1/should-never-leak",
        secret: "whsec_should_never_leak",
        secret_hash: "sha256_top_level_secret_hash_leak",
        unknown_internal_field: "should-never-pass-through",
        items: [
          {
            delivery_id: body.payload
              ? undefined
              : "whd_0123456789abcdef0123456789abcdef",
            original_status: body.payload ? undefined : "accepted",
            received_at: body.payload ? undefined : "2026-12-13T10:00:00Z",
            matched: true,
            indeterminate: false,
            failed_rules: [],
            subject_key: "oldwinter/linger",
            picked_preview: {
              action: "opened",
              secret_hash: "preview_secret_hash_leak",
              auth: { secret: "nested_secret_leak" },
              headers: {
                Authorization: "Bearer nested_auth_header_leak",
                "X-Hub-Signature-256": "sha256=nested_sig_leak",
              },
            },
          },
          {
            delivery_id: "whd_fedcba9876543210fedcba9876543210",
            original_status: "filtered_out",
            received_at: "2026-12-13T09:50:00Z",
            matched: false,
            indeterminate: false,
            failed_rules: [
              {
                rule_index: 0,
                path: "action",
                op: "eq",
                reason: 'expected "opened", got "closed"',
              },
            ],
            subject_key: "oldwinter/linger",
            picked_preview: { action: "closed" },
          },
        ],
      });
    });

    // 1. Default replay mode with --limit
    let replayOut = "";
    const replayCode = await runCli(
      ["webhook", "check", hookId, "--limit", "15"],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          replayOut += chunk;
        },
        stderr: () => {},
      },
    );
    expect(replayCode).toBe(0);
    expect(calls[0]?.url).toContain("/api/agent/v1/webhooks/check");
    expect(calls[0]?.body).toEqual({ webhook_id: hookId, limit: 15 });
    expect(replayOut).toContain("Matched 1/2 (1 unmatched)");
    expect(replayOut).toContain(
      '#0 action eq: expected "opened", got "closed"',
    );
    expect(replayOut).not.toContain("should-never-leak");
    expect(replayOut).not.toContain("whsec_");

    // 2. Inline --payload with draft --where / --pick override and --json redaction check
    let sampleJson = "";
    const sampleCode = await runCli(
      [
        "webhook",
        "check",
        hookId,
        "--payload",
        '{"action":"opened","repository":{"full_name":"oldwinter/linger"}}',
        "--where",
        "action=opened",
        "--pick",
        "action",
        "--json",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          sampleJson += chunk;
        },
        stderr: () => {},
      },
    );
    expect(sampleCode).toBe(0);
    expect(calls[1]?.body).toEqual({
      webhook_id: hookId,
      payload: {
        action: "opened",
        repository: { full_name: "oldwinter/linger" },
      },
      filters: {
        where: [{ path: "action", op: "eq", value: "opened" }],
        pick: ["action"],
      },
    });
    const parsedJson = JSON.parse(sampleJson) as Record<string, unknown>;
    expect(parsedJson.secret).toBeUndefined();
    expect(parsedJson.secret_hash).toBeUndefined();
    expect(parsedJson.ingest_path).toBeUndefined();
    expect(parsedJson.unknown_internal_field).toBeUndefined();
    for (const leaked of [
      "should-never-leak",
      "whsec_should_never_leak",
      "sha256_top_level_secret_hash_leak",
      "should-never-pass-through",
      "preview_secret_hash_leak",
      "nested_secret_leak",
      "nested_auth_header_leak",
      "nested_sig_leak",
    ]) {
      expect(sampleJson).not.toContain(leaked);
      expect(replayOut).not.toContain(leaked);
    }

    // 3. --sample-file mode
    const samplePath = path.join(root, "sample-webhook.json");
    await writeFile(samplePath, JSON.stringify({ action: "opened" }), "utf8");
    let fileOut = "";
    const fileCode = await runCli(
      ["webhook", "check", hookId, "--sample-file", samplePath],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          fileOut += chunk;
        },
        stderr: () => {},
      },
    );
    expect(fileCode).toBe(0);
    expect(calls[2]?.body).toEqual({
      webhook_id: hookId,
      payload: { action: "opened" },
    });
    expect(fileOut).toContain("mode=sample");

    // 4. Accepts exact 65536-byte sample payload, rejects 65537-byte sample, conflicting flags, and non-object JSON
    const exactPrefix = '{"action":"opened","blob":"';
    const exactSuffix = '"}';
    const exact64KiB =
      exactPrefix +
      "a".repeat(65_536 - exactPrefix.length - exactSuffix.length) +
      exactSuffix;
    expect(Buffer.byteLength(exact64KiB, "utf8")).toBe(65_536);
    const exactCode = await runCli(
      ["webhook", "check", hookId, "--payload", exact64KiB],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(exactCode).toBe(0);

    const overByOne =
      exactPrefix +
      "a".repeat(65_537 - exactPrefix.length - exactSuffix.length) +
      exactSuffix;
    expect(Buffer.byteLength(overByOne, "utf8")).toBe(65_537);
    const oversized = JSON.stringify({ blob: "x".repeat(70_000) });
    for (const badArgs of [
      ["webhook", "check", hookId, "--limit", "5", "--payload", '{"a":1}'],
      [
        "webhook",
        "check",
        hookId,
        "--payload",
        '{"a":1}',
        "--sample-file",
        samplePath,
      ],
      ["webhook", "check", hookId, "--payload", "[1,2,3]"],
      ["webhook", "check", hookId, "--payload", overByOne],
      ["webhook", "check", hookId, "--payload", oversized],
    ]) {
      const code = await runCli(badArgs, {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: () => {},
        stderr: () => {},
      });
      expect(code, badArgs.join(" ")).not.toBe(0);
    }
  });

  it("renders indeterminate deliveries distinctly from matches and unmatches", async () => {
    const { root, env } = await setupRoom("room");
    const hookId = "wh_0123456789abcdef0123456789abcdef";
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        webhook_id: hookId,
        webhook_name: "GitHub PRs",
        adapter: "github",
        enabled: true,
        mode: "deliveries",
        total_count: 2,
        matched_count: 1,
        unmatched_count: 0,
        indeterminate_count: 1,
        items: [
          {
            delivery_id: "whd_11111111111111111111111111111111",
            original_status: "accepted",
            received_at: "2026-12-13T10:00:00Z",
            matched: true,
            indeterminate: false,
            failed_rules: [],
            picked_preview: { action: "opened" },
          },
          {
            delivery_id: "whd_22222222222222222222222222222222",
            original_status: "signature_failed",
            received_at: "2026-12-13T09:55:00Z",
            matched: false,
            indeterminate: true,
            failed_rules: [],
            picked_preview: {},
            note: "indeterminate: delivery was rejected before payload parsing (signature_failed)",
          },
        ],
      }),
    );

    let out = "";
    const code = await runCli(["webhook", "check", hookId], {
      cwd: root,
      env,
      fetch: fetchMock,
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(out).toContain("Matched 1/2 (0 unmatched, 1 indeterminate)");
    expect(out).toContain("[MATCH] whd_11111111111111111111111111111111");
    expect(out).toContain(
      "[INDETERMINATE] whd_22222222222222222222222222222222",
    );
  });

  it("redacts sensitive subject_key values across serialized JSON and text output when subject_from targets secret fields", async () => {
    const { root, env } = await setupRoom("room");
    const hookId = "wh_0123456789abcdef0123456789abcdef";
    const syntheticSecrets = [
      "synthetic_auth_secret_999",
      "synthetic_bearer_jwt_888",
      "whsec_synthetic_inline_777",
    ];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as { filters?: { subject_from?: string } };
      const subjectFrom = body.filters?.subject_from;
      const simulatedSubject =
        subjectFrom === "auth.secret"
          ? syntheticSecrets[0]
          : subjectFrom === "headers.Authorization"
            ? `Bearer-${syntheticSecrets[1]}`
            : syntheticSecrets[2];
      return Response.json({
        webhook_id: hookId,
        webhook_name: "GitHub PRs",
        adapter: "github",
        enabled: true,
        mode: "sample",
        total_count: 1,
        matched_count: 1,
        unmatched_count: 0,
        indeterminate_count: 0,
        items: [
          {
            matched: true,
            indeterminate: false,
            failed_rules: [],
            subject_key: simulatedSubject,
            picked_preview: {
              action: "opened",
              auth: { secret: syntheticSecrets[0] },
              headers: { Authorization: `Bearer ${syntheticSecrets[1]}` },
              note: syntheticSecrets[2],
            },
          },
        ],
      });
    });

    for (const subjectFrom of [
      "auth.secret",
      "headers.Authorization",
      "note",
    ]) {
      let jsonOut = "";
      let textOut = "";
      const baseArgs = [
        "webhook",
        "check",
        hookId,
        "--payload",
        JSON.stringify({
          action: "opened",
          auth: { secret: syntheticSecrets[0] },
          headers: { Authorization: `Bearer ${syntheticSecrets[1]}` },
          note: syntheticSecrets[2],
        }),
        "--subject-from",
        subjectFrom,
      ];
      const jsonCode = await runCli([...baseArgs, "--json"], {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          jsonOut += chunk;
        },
        stderr: () => {},
      });
      expect(jsonCode, subjectFrom).toBe(0);
      const textCode = await runCli(baseArgs, {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          textOut += chunk;
        },
        stderr: () => {},
      });
      expect(textCode, subjectFrom).toBe(0);

      // Hard assertion: entire serialized JSON string and text output contain 0 synthetic secrets.
      for (const secret of syntheticSecrets) {
        expect(jsonOut, `${subjectFrom} json`).not.toContain(secret);
        expect(textOut, `${subjectFrom} text`).not.toContain(secret);
      }
      const parsed = JSON.parse(jsonOut) as {
        items: Array<{ subject_key?: string }>;
      };
      expect(parsed.items[0]?.subject_key).toBe("[redacted]");
    }
  });

  it("sends server-side filter_patch for --contains and --no-contains without client-side read-modify-write", async () => {
    const { root, env } = await setupRoom("room");
    const hookId = "wh_abcdef0123456789abcdef0123456789";
    const existingEndpoint = {
      id: hookId,
      tenant_id: "tenant_one",
      owner_actor_id: "actor_human",
      name: "Prod Alerts",
      ingest_path: "Copy from LingerX UI",
      adapter: "standard",
      secret_epoch: 1,
      filters: {
        where: [{ path: "env", op: "eq", value: "prod" }],
        pick: ["service", "message"],
        subject_from: "service",
        contains: "old-needle",
      },
      rate_limit_per_hour: 200,
      enabled: true,
      created_by_actor_id: "actor_agent",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    };

    const requests: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, body });
      if (url.endsWith("/webhooks/updates")) {
        const patch = (body as { filter_patch?: Record<string, unknown> })
          .filter_patch;
        const merged = { ...existingEndpoint.filters };
        if (patch && Object.hasOwn(patch, "contains")) {
          if (patch.contains === null) {
            delete (merged as Record<string, unknown>).contains;
          } else if (typeof patch.contains === "string") {
            merged.contains = patch.contains;
          }
        }
        return Response.json({
          ...existingEndpoint,
          filters: merged,
        });
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const stderr: string[] = [];
    const code = await runCli(
      ["webhook", "update", hookId, "--contains", "OOMKilled"],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: () => {},
        stderr: (chunk) => {
          stderr.push(chunk);
        },
      },
    );
    expect(code, stderr.join("")).toBe(0);
    // Must make a single atomic POST /webhooks/updates with filter_patch (NO /webhooks/get round-trip).
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/api/agent/v1/webhooks/updates",
    ]);
    expect(requests[0]?.body).toEqual({
      webhook_id: hookId,
      filter_patch: {
        contains: "OOMKilled",
      },
    });

    // Clearing contains sends explicit null in filter_patch without touching where/pick/subject_from.
    const clearCode = await runCli(
      ["webhook", "update", hookId, "--no-contains"],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: () => {},
        stderr: (chunk) => {
          stderr.push(chunk);
        },
      },
    );
    expect(clearCode, stderr.join("")).toBe(0);
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/api/agent/v1/webhooks/updates",
      "/api/agent/v1/webhooks/updates",
    ]);
    expect(requests[1]?.body).toEqual({
      webhook_id: hookId,
      filter_patch: {
        contains: null,
      },
    });
  });
});
