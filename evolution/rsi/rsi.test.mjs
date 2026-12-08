import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateFinding } from "../intake/finding-schema.mjs";
import {
  analyzeTrajectories,
  classifyLeverForSignature,
  normalizeRunErrorBucket,
} from "./analyze-trajectories.mjs";
import {
  buildTeamHubEventsSql,
  buildTeamHubMetadataSql,
  classifyToolFailureSignature,
  extractTrajectories,
  normalizeDomainSlug,
  parseAntigravityTranscript,
  parseCodexRollout,
  parsePiTranscript,
  renderTeamHubRunToHarness2,
  sanitizeForHarness2Context,
  scanDaemonLogs,
} from "./extract-trajectories.mjs";
import {
  createRedactionStats,
  finalizeRedactionStats,
  redactString,
  redactValue,
} from "./redact.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

test("redactString and redactValue scrub credentials without touching normal text", () => {
  const stats = createRedactionStats();
  const raw = [
    "dsn=postgres://simplexai:supersecretpass@127.0.0.1:5432/simplexai",
    "Authorization: Bearer abcdef1234567890_SECRET_TOKEN",
    "key=sk-ant-1234567890abcdefghijklmno",
    "gh=ghp_1234567890abcdefghij1234567890",
    "pem=-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890",
    "normal=/Users/demo/project/file.ts",
  ].join("\n");

  const clean = redactString(raw, stats);
  assert.doesNotMatch(clean, /supersecretpass/);
  assert.doesNotMatch(clean, /abcdef1234567890_SECRET_TOKEN/);
  assert.doesNotMatch(clean, /sk-ant-1234567890/);
  assert.doesNotMatch(clean, /ghp_1234567890/);
  assert.doesNotMatch(clean, /BEGIN RSA PRIVATE KEY/);
  assert.match(clean, /normal=\/Users\/demo\/project\/file\.ts/);

  const nested = redactValue(
    {
      safe: "hello",
      api_key: "topsecretvalue123",
      inner: { password: "anothersecretvalue" },
    },
    stats,
  );
  assert.equal(nested.safe, "hello");
  assert.equal(nested.api_key, "[REDACTED:SECRET_FIELD]");
  assert.equal(nested.inner.password, "[REDACTED:SECRET_FIELD]");

  const summary = finalizeRedactionStats(stats);
  assert.ok(summary.total_redactions >= 6);
});

test("TeamHub SQL builders enforce strictly read-only transactions", () => {
  const metaSql = buildTeamHubMetadataSql("2026-12-01T00:00:00Z");
  const eventsSql = buildTeamHubEventsSql("2026-12-01T00:00:00Z");

  for (const sql of [metaSql, eventsSql]) {
    assert.match(sql, /SET TRANSACTION READ ONLY;/);
    assert.match(sql, /SET LOCAL statement_timeout/);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE)\b/i);
  }
});

test("renderTeamHubRunToHarness2 emits Harness2 grammar and classifies failure signatures", () => {
  const run = {
    run_id: "local-run-1",
    status: "failed",
    error_message: "antigravity execution failed (execution_failed)",
    inputs: [
      { source_kind: "trusted_turn", text: "Inspect playground/report.md" },
    ],
    events: [
      {
        event_ordinal: 1,
        event_type: "status.changed",
        payload: { title: "Opening target report" },
      },
      {
        event_ordinal: 2,
        event_type: "activity.started",
        activity_id: "act_1",
        payload: {
          title: "read_file",
          kind: "read",
          content: [{ content: '{"Path":"./playground/report.md"}' }],
        },
      },
      {
        event_ordinal: 3,
        event_type: "activity.finished",
        activity_id: "act_1",
        outcome: "failed",
        payload: {
          content: [
            {
              content:
                "declaring permissions: failed to parse path: ./playground/report.md must be an absolute path",
            },
          ],
        },
      },
    ],
    final_response: "",
    usage_summary: {
      input_tokens: 1200,
      cache_read_tokens: 800,
      output_tokens: 150,
      reasoning_tokens: 50,
    },
  };

  const md = renderTeamHubRunToHarness2(run);
  assert.match(md, /\[USER\] Inspect playground\/report\.md/);
  assert.match(md, /\[REASONING\] Opening target report/);
  assert.match(md, /\[ACTION\] read_file\(read\):/);
  assert.match(md, /\[OBSERVATION ERROR\] declaring permissions/);
  assert.match(md, /\[ERROR\] antigravity execution failed/);
  assert.match(md, /\[HARNESS\] run failed \| tokens in=1200/);

  assert.equal(
    classifyToolFailureSignature("read_file", "read", "path is not absolute"),
    "read_file:relative_path_rejected",
  );
  assert.equal(
    classifyToolFailureSignature(
      "run_command",
      "message",
      "teamhub: invalid_input: --file sends plain text, not a structured message JSON envelope",
    ),
    "teamhub_cli:message_file_flag_misuse",
  );
  assert.equal(
    classifyToolFailureSignature(
      "run_command",
      "read",
      'Unknown JSON field: "isLatest"',
    ),
    "gh_cli:unknown_json_field",
  );
});

test("sanitizeForHarness2Context neutralizes grader-verdict tripwire strings", () => {
  const dirty =
    'Summary: {"passed_count": 5, "pass_rate": 1.0, "test_pass_rate": 0.9}';
  const safe = sanitizeForHarness2Context(dirty);
  assert.ok(!safe.includes('"passed_count"'));
  assert.ok(!safe.includes('"pass_rate"'));
  assert.ok(!safe.includes('"test_pass_rate"'));
});

test("runtime transcript parsers normalize Antigravity, Pi, and Codex traces", () => {
  const stats = createRedactionStats();

  const agJsonl = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-05T10:00:00Z",
      content: "Run tests with Bearer secret_token_1234567890abcdef",
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-05T10:00:02Z",
      model: "gemini-4-neon",
      input_tokens: 500,
      cache_read_tokens: 200,
      output_tokens: 80,
      thinking: "Check test status first.",
      tool_calls: [{ name: "run_command", args: { CommandLine: "pnpm test" } }],
    }),
    JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      created_at: "2026-12-05T10:00:05Z",
      content: "Command exited with code 1.\nFAIL",
    }),
  ].join("\n");

  const ag = parseAntigravityTranscript(
    agJsonl,
    "/tmp/antigravity/h1/gemini/antigravity-cli/brain/uuid-123/.system_generated/logs/transcript.jsonl",
    stats,
  );
  assert.equal(ag.runtime, "antigravity");
  assert.equal(ag.thread_id, "uuid-123");
  assert.equal(ag.tool_call_count, 1);
  assert.equal(ag.error_step_count, 1);
  assert.doesNotMatch(ag.harness2_trajectory, /secret_token_1234567890abcdef/);
  assert.match(ag.harness2_trajectory, /\[OBSERVATION ERROR\]/);

  const piJsonl = [
    JSON.stringify({
      type: "session",
      id: "pi-sess-1",
      cwd: "/tmp/ws",
      timestamp: "2026-12-06T08:00:00Z",
    }),
    JSON.stringify({ type: "session_info", name: "Code Reviewer" }),
    JSON.stringify({
      type: "model_change",
      provider: "magpie",
      modelId: "auto/model-a",
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-06T08:00:01Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Audit PR diff" }],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-06T08:00:03Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspect git diff" },
          {
            type: "toolCall",
            name: "bash",
            arguments: { command: "git diff" },
          },
        ],
        usage: { input: 100, cacheRead: 50, output: 20 },
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-06T08:00:04Z",
      message: {
        role: "toolResult",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "diff --git a/x b/x" }],
      },
    }),
  ].join("\n");

  const pi = parsePiTranscript(
    piJsonl,
    "/tmp/pi/sessions/pi-sess-1/log.jsonl",
    stats,
  );
  assert.equal(pi.runtime, "pi");
  assert.equal(pi.thread_id, "pi-sess-1");
  assert.equal(pi.tool_call_count, 1);
  assert.match(pi.harness2_trajectory, /\[ACTION\] bash:/);

  const cxJsonl = [
    JSON.stringify({
      type: "session_meta",
      timestamp: "2026-12-03T06:17:14Z",
      payload: { session_id: "cx-1", cwd: "/tmp/ws" },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell",
        arguments: '{"cmd":"ls"}',
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "function_call_output", output: "README.md" },
    }),
  ].join("\n");

  const cx = parseCodexRollout(cxJsonl, "/tmp/codex/rollout-1.jsonl", stats);
  assert.equal(cx.runtime, "codex");
  assert.equal(cx.thread_id, "cx-1");
  assert.equal(cx.tool_call_count, 1);
});

test("extractTrajectories + analyzeTrajectories work end-to-end offline and emit valid intake findings", async () => {
  const workDir = makeTempDir("lingerx-rsi-test-");
  try {
    const stateDir = path.join(workDir, "state");
    const logsDir = path.join(workDir, "logs");
    const outDir = path.join(workDir, "raw");
    const agDir = path.join(
      stateDir,
      "runtime-homes",
      "antigravity",
      "h1",
      "gemini",
      "antigravity-cli",
      "brain",
      "thread-abc",
      ".system_generated",
      "logs",
    );
    mkdirSync(agDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });

    writeFileSync(
      path.join(agDir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-07T00:00:00Z",
        content: "Fix tests",
      })}\n`,
      "utf8",
    );

    const daemonLines = Array.from(
      { length: 25 },
      (_, i) =>
        `2026-12-07T00:00:${String(i).padStart(2, "0")}Z WARN hook.unmatched event=${i}`,
    ).join("\n");
    writeFileSync(
      path.join(logsDir, "computer-daemon.log"),
      `${daemonLines}\n`,
      "utf8",
    );

    const daemonCheck = scanDaemonLogs(logsDir);
    assert.equal(daemonCheck.signals.hook_unmatched, 25);

    const manifest = await extractTrajectories({
      outDir,
      repoRoot: REPO_ROOT,
      stateDir,
      logsDir,
      skipDb: true,
    });
    assert.equal(manifest.counts.runtime_transcripts.antigravity, 1);
    assert.ok(existsSync(path.join(outDir, "manifest.json")));
    assert.ok(
      existsSync(
        path.join(outDir, "harness-snapshot", "codex-surface", "AGENTS.md"),
      ),
    );

    // Seed synthetic raw/runs.jsonl to test diagnostics clustering, contrast pairing, and intake emission
    const syntheticRuns = [];
    for (let i = 0; i < 12; i += 1) {
      syntheticRuns.push({
        schema_version: 1,
        run_id: `run-fail-${i}`,
        domain: "linger-evolver",
        status: i < 6 ? "failed" : "succeeded",
        error_message:
          i < 6 ? "antigravity execution failed (execution_failed)" : null,
        provider_ready_ms: 400 + i * 20,
        tool_call_count: 5,
        failed_tool_call_count: 2,
        usage_summary: {
          input_tokens: 1000,
          cache_read_tokens: 3000,
          output_tokens: 200,
          reasoning_tokens: 50,
        },
        failure_signatures: [
          {
            signature: "read_file:relative_path_rejected",
            tool_title: "read_file",
            tool_kind: "read",
            event_ordinal: 4,
            excerpt: "./playground/a.md must be an absolute path",
          },
          {
            signature: "teamhub_cli:message_file_flag_misuse",
            tool_title: "run_command",
            tool_kind: "message",
            event_ordinal: 7,
            excerpt:
              "--file sends plain text, not a structured message JSON envelope",
          },
        ],
      });
    }
    syntheticRuns.push({
      schema_version: 1,
      run_id: "run-clean-0",
      domain: "linger-evolver",
      status: "succeeded",
      error_message: null,
      provider_ready_ms: 250,
      tool_call_count: 8,
      failed_tool_call_count: 0,
      usage_summary: {
        input_tokens: 900,
        cache_read_tokens: 4100,
        output_tokens: 300,
        reasoning_tokens: 40,
      },
      failure_signatures: [],
    });
    writeFileSync(
      path.join(outDir, "raw", "runs.jsonl"),
      `${syntheticRuns.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );

    const analysis = await analyzeTrajectories({
      rawDir: outDir,
      now: "2026-12-08T00:00:00Z",
    });
    assert.equal(analysis.report.summary.total_runs, 13);
    assert.equal(analysis.report.tool_failure_clusters[0].occurrences, 12);
    assert.equal(analysis.report.contrast_pairs.length, 1);
    assert.equal(
      analysis.report.contrast_pairs[0].clean_run.run_id,
      "run-clean-0",
    );
    assert.ok(analysis.intake_findings_count >= 3);

    const findingsRaw = readFileSync(
      path.join(analysis.out_dir, "intake-findings.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n");
    for (const line of findingsRaw) {
      const finding = JSON.parse(line);
      assert.doesNotThrow(() => validateFinding(finding));
    }

    assert.equal(
      normalizeDomainSlug("Linger Evolver", "general", "a1"),
      "linger-evolver",
    );
    assert.equal(
      classifyLeverForSignature("read_file:relative_path_rejected").lever,
      "harness_inv",
    );
    assert.equal(
      normalizeRunErrorBucket("Local Computer is offline"),
      "runner:local_computer_offline",
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("harness2_lingerx Python modules compile cleanly", () => {
  const pyFiles = [
    path.join(HERE, "harness2_lingerx", "__init__.py"),
    path.join(HERE, "harness2_lingerx", "adapter.py"),
    path.join(HERE, "harness2_lingerx", "proposer.py"),
    path.join(HERE, "harness2_lingerx", "run_rsi.py"),
  ];
  execFileSync(
    "python3",
    [
      "-B",
      "-c",
      'import ast, sys; [ast.parse(open(p, encoding="utf-8").read(), p) for p in sys.argv[1:]]',
      ...pyFiles,
    ],
    { stdio: "pipe" },
  );
});
