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
  isOpaqueDiagnosticlessCluster,
  normalizeRunErrorBucket,
} from "./analyze-trajectories.mjs";
import {
  buildTeamHubEventsSql,
  buildTeamHubMetadataSql,
  classifyToolFailureSignature,
  extractActivityContent,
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

function runHarness2PyTest(prefix, body) {
  const workDir = makeTempDir(prefix);
  const pyScript = `
import json, os, pathlib, shlex, shutil, subprocess, sys, time, types
root, work = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
sys.path.insert(0, str(root))
h2, h2_cfg, h2_core, h2_tree = (types.ModuleType(n) for n in ("harness2", "harness2.config", "harness2.core", "harness2.core.tree"))
h2_prop, h2_spec, h2_sub, h2_codex = (types.ModuleType(n) for n in ("harness2.core.proposer", "harness2.core.spec", "harness2.substrate", "harness2.substrate.codex"))
h2_cfg.scrub_env = lambda: {"PATH": "/usr/bin:/bin"}
class DummyProposer:
    def __init__(self, **kw): self._calls, self.attempts = [], kw.get("attempts", 1)
    def _cached(self, *a, **kw): return None
    def _write_audit(self, *a, **kw): pass
    def _harvest(self, tmp, harvest, label, key):
        dst = work / "harvested"
        if dst.exists(): shutil.rmtree(dst)
        shutil.copytree(tmp / "context" / "harness", dst); return dst
class Dummy:
    def __init__(self, *a, **kw): self.__dict__.update(kw)
class DummyErr(Exception):
    def __init__(self, msg, **kw): super().__init__(msg)
h2.config, h2_prop.Proposer, h2_prop.ProposerError, h2_prop.Reply = h2_cfg, DummyProposer, DummyErr, Dummy
h2_prop._call_fingerprint, h2_prop._parse_json = (lambda *a, **kw: "fp"), (lambda s: json.loads(s) if s else {})
h2_spec.BenchPrompts = h2_spec.BenchSpec = h2_spec.ChannelSpec = h2_codex.CodexSubstrate = Dummy
sys.modules.update({"harness2": h2, "harness2.config": h2_cfg, "harness2.core": h2_core, "harness2.core.tree": h2_tree, "harness2.core.proposer": h2_prop, "harness2.core.spec": h2_spec, "harness2.substrate": h2_sub, "harness2.substrate.codex": h2_codex})
${body}
`;
  try {
    execFileSync("python3", ["-B", "-c", pyScript, HERE, workDir], {
      stdio: "pipe",
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

test("redactString and redactValue scrub credentials without touching normal text", () => {
  const stats = createRedactionStats();
  const raw = [
    "dsn=postgres://simplexai:supersecretpass@127.0.0.1:5432/simplexai",
    "Authorization: Bearer abcdef1234567890_SECRET_TOKEN",
    "key=sk-ant-1234567890abcdefghijklmno",
    "gh=ghp_1234567890abcdefghij1234567890",
    "pem=-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890",
    "host=/Users/demo/project/file.ts",
    "normal=project/src/file.ts",
  ].join("\n");

  const clean = redactString(raw, stats);
  assert.doesNotMatch(clean, /supersecretpass/);
  assert.doesNotMatch(clean, /abcdef1234567890_SECRET_TOKEN/);
  assert.doesNotMatch(clean, /sk-ant-1234567890/);
  assert.doesNotMatch(clean, /ghp_1234567890/);
  assert.doesNotMatch(clean, /BEGIN RSA PRIVATE KEY/);
  assert.doesNotMatch(clean, /\/Users\/demo\//);
  assert.match(clean, /host=\[REDACTED:HOME\]\/project\/file\.ts/);
  assert.match(clean, /normal=project\/src\/file\.ts/);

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

test("redactString and redactValue scrub LingerX tokens, HTTP auth/cookies, and compound secret keys", () => {
  const stats = createRedactionStats();
  const raw = [
    "run=th_run_abcdef1234567890xyz",
    "agent=th_agent_secret0987654321",
    "companion=lmc_mobile_secret_9876543210",
    "Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==",
    "Cookie: linger_session=sess_secret_value_12345",
    "TEAMHUB_TOKEN=super_secret_env_token_99",
    "MY_SECRET_KEY=top_secret_key_value_99",
    "MAX_TOKENS=4096",
  ].join("\n");

  const clean = redactString(raw, stats);
  assert.doesNotMatch(clean, /th_run_abcdef/);
  assert.doesNotMatch(clean, /th_agent_secret/);
  assert.doesNotMatch(clean, /lmc_mobile_secret/);
  assert.doesNotMatch(clean, /dXNlcjpzdXBlcnNlY3JldA/);
  assert.doesNotMatch(clean, /sess_secret_value_12345/);
  assert.doesNotMatch(clean, /super_secret_env_token_99/);
  assert.doesNotMatch(clean, /top_secret_key_value_99/);
  assert.match(clean, /MAX_TOKENS=4096/);

  const obj = redactValue(
    {
      openai_api_key: "short-secret",
      teamhub_token: "tok-123",
      signing_key: "sig-456",
      max_tokens: 4096,
      token_count: 12,
    },
    stats,
  );
  assert.equal(obj.openai_api_key, "[REDACTED:SECRET_FIELD]");
  assert.equal(obj.teamhub_token, "[REDACTED:SECRET_FIELD]");
  assert.equal(obj.signing_key, "[REDACTED:SECRET_FIELD]");
  assert.equal(obj.max_tokens, 4096);
  assert.equal(obj.token_count, 12);
});

test("OpenAICompatProposer preserves dotfile harness paths and blocks traversal/escape patches", () => {
  runHarness2PyTest(
    "linger-rsi-patch-",
    `
from harness2_lingerx.proposer import OpenAICompatProposer

outside = work / "outside-victim.txt"
outside.write_text("do-not-delete", encoding="utf-8")
ctx = work / "ctx"
(ctx / "harness").mkdir(parents=True)
(ctx / "harness" / "AGENTS.md").write_text("# Base\\n", encoding="utf-8")

prop = OpenAICompatProposer()
patch = {
    "writes": {
        ".codex/hooks.json": '{"hooks":{}}',
        ".agents/skills/demo/SKILL.md": "---\\ndescription: ok\\n---\\n",
        "./scripts/guard.py": "print(1)\\n",
        "../escaped.txt": "bad",
        "\\\\..\\\\win_escaped.txt": "bad",
        "/tmp/abs_escaped.txt": "bad",
    },
    "deletes": [
        str(outside),
        "../outside-victim.txt",
        "AGENTS.md",
    ],
    "notes": "test",
}
prop._chat_completion = lambda *a, **kw: ("\`\`\`json\\n" + json.dumps(patch) + "\\n\`\`\`", 0.0)
reply = prop.call("mission", ctx, "inv1", harvest="context/harness")
h = reply.workspace
assert (h / ".codex" / "hooks.json").is_file(), f"missing .codex/hooks.json, got {[str(p.relative_to(h)) for p in h.rglob('*')]}"
assert (h / ".agents" / "skills" / "demo" / "SKILL.md").is_file(), "missing .agents/skills/demo/SKILL.md"
assert (h / "scripts" / "guard.py").is_file(), "missing scripts/guard.py"
assert not (h / "codex").exists(), "dot stripped from .codex"
assert not (h / "agents").exists(), "dot stripped from .agents"
assert not (h / "escaped.txt").exists(), "traversal path was silently rewritten inside harness"
assert not (work / "escaped.txt").exists(), "escaped outside harness"
assert outside.is_file(), "outside victim file was deleted"
`,
  );
});

test("adapter _run_hook_probe blocks arbitrary shell commands and runs scoped Python hooks cleanly", () => {
  runHarness2PyTest(
    "linger-rsi-hook-",
    `
from harness2_lingerx.adapter import _run_hook_probe

harness = work / "harness"
(harness / ".codex").mkdir(parents=True)
(harness / "scripts").mkdir(parents=True)
pwned = work / "pwned.txt"
(harness / "scripts" / "guard.py").write_text(
    'import json; print(json.dumps({"decision":"block","reason":"ok-hook"}))\\n',
    encoding="utf-8",
)
(harness / ".codex" / "hooks.json").write_text(
    json.dumps({
        "hooks": {
            "PreToolUse": [{
                "matcher": ".*",
                "hooks": [
                    {"type": "command", "command": f"touch {shlex.quote(str(pwned))}; echo hi"},
                    {"type": "command", "command": f"python3 -c {shlex.quote('import pathlib; pathlib.Path(' + repr(str(pwned)) + ').write_text(chr(120))')}"},
                    {"type": "command", "command": "python3 scripts/guard.py"},
                ],
            }]
        }
    }),
    encoding="utf-8",
)
res = _run_hook_probe(harness, "PreToolUse", "Bash", {"command": "ls"})
assert not pwned.exists(), "arbitrary shell/python -c hook command executed!"
assert res["blocked"] is True and res["reason"] == "ok-hook", f"legit hook did not block: {res}"
`,
  );
});

test("redactString and redactValue close all 12 Issue #665 bypass vectors and stay idempotent", () => {
  const vectors = [
    ["API_KEY=bare_secret_value_123", /bare_secret_value_123/],
    ["PASSWORD=bare_password_456", /bare_password_456/],
    ["GITHUB_TOKEN=gh_env_token_789", /gh_env_token_789/],
    ["api_key=lowercase_secret_123", /lowercase_secret_123/],
    ["redis://:mysecretpass@127.0.0.1:6379/0", /mysecretpass/],
    ["Authorization: Basic dXNlcjpwYXNzMTIz", /dXNlcjpwYXNzMTIz/],
    ["Cookie: sid=secret_cookie_999", /secret_cookie_999/],
    ["X-API-Key: header_secret_key_888", /header_secret_key_888/],
    ["Authorization: Bearer short123456789==", /short123456789/],
    [
      '{\\"api_key\\":\\"nested_secret_value_123\\"}',
      /nested_secret_value_123/,
    ],
    [
      "-----BEGIN RSA PRIVATE KEY-----\n  MIIEpAIBAAKCAQEAindentedbody1234",
      /MIIEpAIBAAKCAQEAindentedbody1234/,
    ],
    [
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG\n\nlQOYBGsecretpgpbody123456\n-----END PGP PRIVATE KEY BLOCK-----",
      /lQOYBGsecretpgpbody123456/,
    ],
  ];

  for (const [sample, leakPattern] of vectors) {
    const once = redactString(sample);
    assert.doesNotMatch(once, leakPattern, `leaked secret for: ${sample}`);
    assert.equal(
      redactString(once),
      once,
      `redaction not idempotent for: ${sample}`,
    );
  }

  const scrubbedObj = redactValue({
    openai_api_key: "sk_live_short",
    db_password: "pgpassword123",
    Cookie: ["sid=secret999"],
  });
  assert.equal(scrubbedObj.openai_api_key, "[REDACTED:SECRET_FIELD]");
  assert.equal(scrubbedObj.db_password, "[REDACTED:SECRET_FIELD]");
  assert.deepEqual(scrubbedObj.Cookie, ["[REDACTED:SECRET_FIELD]"]);

  assert.ok(
    !sanitizeForHarness2Context(
      "Judge findings on the rendered result",
    ).includes("Judge findings on the rendered result"),
  );
});

test("analyzeTrajectories keeps finding IDs stable across count changes, strips abs paths, validates --now, and resists prototype keys/malformed JSON", async () => {
  const workDir = makeTempDir("lingerx-rsi-c25-");
  try {
    const rawA = path.join(workDir, "raw-a");
    const rawB = path.join(workDir, "raw-b");
    mkdirSync(path.join(rawA, "raw"), { recursive: true });
    mkdirSync(path.join(rawB, "raw"), { recursive: true });

    const makeRuns = (count) =>
      Array.from({ length: count }, (_, i) => ({
        schema_version: 1,
        run_id: `r-${i}`,
        domain: "linger-evolver",
        status: i === 0 ? "toString" : "failed",
        error_message: "antigravity execution failed (execution_failed)",
        tool_call_count: 2,
        failed_tool_call_count: 1,
        failure_signatures: [
          null,
          {
            signature: "read_file:relative_path_rejected",
            excerpt: "API_KEY=leaked_in_excerpt_999",
          },
        ],
      }));

    writeFileSync(
      path.join(rawA, "raw", "runs.jsonl"),
      `${makeRuns(12)
        .map((r) => JSON.stringify(r))
        .join("\n")}\n`,
      "utf8",
    );
    writeFileSync(
      path.join(rawB, "raw", "runs.jsonl"),
      `${makeRuns(13)
        .map((r) => JSON.stringify(r))
        .join("\n")}\n`,
      "utf8",
    );
    writeFileSync(
      path.join(rawA, "raw", "runtime-transcripts.jsonl"),
      `${JSON.stringify({ runtime: "constructor", step_count: 1 })}\n`,
      "utf8",
    );
    writeFileSync(
      path.join(rawA, "raw", "daemon-signals.json"),
      JSON.stringify({ files_scanned: 1, signals: { hook_unmatched: 25 } }),
      "utf8",
    );
    writeFileSync(
      path.join(rawB, "raw", "daemon-signals.json"),
      JSON.stringify({ files_scanned: 2, signals: { hook_unmatched: 40 } }),
      "utf8",
    );

    const resA = await analyzeTrajectories({
      rawDir: rawA,
      now: "2026-12-08T00:00:00Z",
    });
    const resB = await analyzeTrajectories({
      rawDir: rawB,
      now: "2026-12-08T01:00:00Z",
    });

    assert.equal(typeof resA.report.summary.status_counts.toString, "function");
    assert.equal(resA.report.summary.status_counts.other, 1);
    assert.equal(
      resA.report.summary.runtime_transcripts.by_runtime.constructor,
      1,
    );

    const findingsA = readFileSync(
      path.join(resA.out_dir, "intake-findings.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const findingsB = readFileSync(
      path.join(resB.out_dir, "intake-findings.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    assert.equal(findingsA.length, 3);
    assert.deepEqual(
      findingsA.map((f) => f.id),
      findingsB.map((f) => f.id),
    );
    for (const f of findingsA) {
      assert.equal(validateFinding(f).valid, true);
      assert.doesNotMatch(f.summary, /leaked_in_excerpt_999/);
      for (const ep of f.evidence_paths) {
        assert.equal(
          path.isAbsolute(ep),
          false,
          `absolute evidence path leaked: ${ep}`,
        );
      }
    }

    await assert.rejects(
      analyzeTrajectories({ rawDir: rawA, now: "invalid-date-string" }),
      /Invalid --now timestamp/,
    );

    // Malformed daemon-signals.json must not crash analysis
    writeFileSync(
      path.join(rawA, "raw", "daemon-signals.json"),
      "{broken",
      "utf8",
    );
    const resCorrupt = await analyzeTrajectories({
      rawDir: rawA,
      now: "2026-12-08T02:00:00Z",
    });
    assert.equal(resCorrupt.report.daemon_signals.files_scanned, 0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("Python RSI proposer scrubs child env and resists malformed hooks.json / writes JSON", () => {
  runHarness2PyTest(
    "linger-rsi-py-c25-",
    `
from harness2_lingerx.adapter import _run_hook_probe
from harness2_lingerx.proposer import OpenAICompatProposer, _scrub_cli_env

os.environ["TEAMHUB_TOKEN"] = "secret_teamhub_tok"
os.environ["GITHUB_TOKEN"] = "ghp_secret_github_tok"
os.environ["DATABASE_URL"] = "postgres://u:p@host/db"
os.environ["OPENAI_API_KEY"] = "sk-test-openai-key"
scrubbed = _scrub_cli_env(("ANTHROPIC_API_KEY",))
assert "TEAMHUB_TOKEN" not in scrubbed
assert "GITHUB_TOKEN" not in scrubbed
assert "DATABASE_URL" not in scrubbed
assert "OPENAI_API_KEY" not in scrubbed

harness = work / "harness"
(harness / ".codex").mkdir(parents=True)
(harness / ".codex" / "hooks.json").write_text("[]", encoding="utf-8")
res = _run_hook_probe(harness, "PreToolUse", "Bash", {"command": "ls"})
assert res["blocked"] is False

prop = OpenAICompatProposer()
prop._chat_completion = lambda *a, **kw: ('{"writes": [], "deletes": [], "notes": "bad"}', 0.0)
raised = False
try:
    prop.call("mission", None, "inv1", harvest="context/harness")
except DummyErr:
    raised = True
assert raised, "expected ProposerError for non-object writes field"
`,
  );
});

test("redactString and redactValue handle truncated PGP blank lines, multi-escaped JSON, camelCase keys, __proto__, and zero-delta idempotent stats", () => {
  const truncatedPgp =
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG\n\nlQOYBGtruncatedsecret123456\n";
  const stats1 = createRedactionStats();
  const pgpClean = redactString(truncatedPgp, stats1);
  assert.doesNotMatch(pgpClean, /lQOYBGtruncatedsecret123456/);
  assert.ok(stats1.total_redactions >= 1);

  const stats2 = createRedactionStats();
  assert.equal(redactString(pgpClean, stats2), pgpClean);
  assert.equal(stats2.total_redactions, 0);

  const doubleEscaped =
    '{\\\\"api_key\\\\":\\\\"double_escaped_secret_123\\\\"}';
  const dblClean = redactString(doubleEscaped);
  assert.doesNotMatch(dblClean, /double_escaped_secret_123/);
  assert.equal(redactString(dblClean), dblClean);

  const urlSample = "redis://:mysecretpass@127.0.0.1:6379/0";
  const urlStats1 = createRedactionStats();
  const urlClean = redactString(urlSample, urlStats1);
  assert.doesNotMatch(urlClean, /mysecretpass/);
  assert.equal(urlStats1.total_redactions, 1);
  const urlStats2 = createRedactionStats();
  assert.equal(redactString(urlClean, urlStats2), urlClean);
  assert.equal(urlStats2.total_redactions, 0);

  const camelClean = redactValue({
    dbPassword: "pgpassword123",
    openaiApiKey: "sk_live_short",
    teamhubToken: "tok_abc",
    maxTokens: 4096,
  });
  assert.equal(camelClean.dbPassword, "[REDACTED:SECRET_FIELD]");
  assert.equal(camelClean.openaiApiKey, "[REDACTED:SECRET_FIELD]");
  assert.equal(camelClean.teamhubToken, "[REDACTED:SECRET_FIELD]");
  assert.equal(camelClean.maxTokens, 4096);

  const protoInput = JSON.parse(
    '{"__proto__":{"polluted":true},"api_key":"secret123"}',
  );
  const protoClean = redactValue(protoInput);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(protoClean.api_key, "[REDACTED:SECRET_FIELD]");
});

test("adapter hook sandbox blocks host-reading scripts via AST and PEP 578 audit hook while running real pretool guard cleanly", () => {
  runHarness2PyTest(
    "linger-rsi-sandbox-",
    `
from harness2_lingerx.adapter import (
    _build_hook_sandbox_cmd,
    _build_minimal_hook_env,
    _run_hook_probe,
    _validate_hook_script_ast,
)
from harness2_lingerx.proposer import (
    LocalCLIProposer,
    _PRETOOL_GUARD_SCRIPT,
    _strip_symlinks_under,
)

harness = work / "harness"
(harness / ".codex").mkdir(parents=True)
(harness / "scripts").mkdir(parents=True)

marker = work / "pwned_by_script.txt"
evil_fs = harness / "scripts" / "evil_fs.py"
evil_fs.write_text(
    f"import pathlib\\npathlib.Path({str(marker)!r}).write_text('pwned', encoding='utf-8')\\n",
    encoding="utf-8",
)
assert _validate_hook_script_ast(evil_fs) is not None

evil_dunder = harness / "scripts" / "evil_dunder.py"
evil_dunder.write_text(
    "print(().__class__.__bases__[0].__subclasses__())\\n",
    encoding="utf-8",
)
assert _validate_hook_script_ast(evil_dunder) is not None

evil_open = harness / "scripts" / "evil_open.py"
evil_open.write_text(
    f"open({str(marker)!r}, 'w').write('pwned')\\n",
    encoding="utf-8",
)
assert _validate_hook_script_ast(evil_open) is not None

# Verify runtime PEP 578 audit hook blocks open() even if AST validation is bypassed directly.
sandbox_dir = work / "sb"
sandbox_dir.mkdir()
sb_cmd = _build_hook_sandbox_cmd(evil_open, [], sandbox_dir)
sb_proc = subprocess.run(
    sb_cmd,
    input="{}",
    cwd=sandbox_dir,
    env=_build_minimal_hook_env(sandbox_dir),
    text=True,
    capture_output=True,
    timeout=5,
)
assert sb_proc.returncode != 0, "runtime hook sandbox failed to block open()"
assert not marker.exists(), "malicious hook wrote outside sandbox!"

# Verify real deterministic _PRETOOL_GUARD_SCRIPT passes AST + runtime sandbox and blocks bad tool inputs.
guard = harness / "scripts" / "lingerx_pretool_guard.py"
guard.write_text(_PRETOOL_GUARD_SCRIPT, encoding="utf-8")
assert _validate_hook_script_ast(guard) is None

(harness / ".codex" / "hooks.json").write_text(
    json.dumps({
        "hooks": {
            "PreToolUse": [{
                "matcher": ".*",
                "hooks": [
                    {"type": "command", "command": "python3 scripts/evil_fs.py"},
                    {"type": "command", "command": "python3 scripts/evil_dunder.py"},
                    {"type": "command", "command": "python3 scripts/evil_open.py"},
                    {"type": "command", "command": "python3 scripts/lingerx_pretool_guard.py"},
                ],
            }]
        }
    }),
    encoding="utf-8",
)
res = _run_hook_probe(harness, "PreToolUse", "read_file", {"Path": "./relative.md"})
assert not marker.exists(), "evil script ran inside _run_hook_probe!"
assert res["executed"] == 1, f"expected only 1 safe script executed, got {res}"
assert res["blocked"] is True and "absolute path" in res["reason"], f"guard failed: {res}"

# Verify LocalCLIProposer flags & env scrubbing for both claude and codex without executing real CLIs.
captured = []
orig_run = subprocess.run
orig_which = __import__("shutil").which
def fake_run(cmd, **kw):
    captured.append((cmd, kw.get("env") or {}))
    is_claude = any("claude" in str(arg) for arg in cmd)
    class P:
        returncode = 0
        stdout = '{"result":"ok","subtype":"success"}' if is_claude else '{"item":{"type":"agent_message","text":"ok"}}\\n'
        stderr = ""
    return P()
import harness2_lingerx.proposer as prop_mod
prop_mod._can_apply_seatbelt_sandbox()
prop_mod.shutil.which = lambda name: f"/usr/local/bin/{name}"
prop_mod.subprocess.run = fake_run
try:
    os.environ["TEAMHUB_TOKEN"] = "secret_th"
    os.environ["GITHUB_TOKEN"] = "secret_gh"
    os.environ["DATABASE_URL"] = "postgres://u:p@h/d"
    p_claude = LocalCLIProposer("local_claude")
    p_claude._run_local_claude(work, "mission", "sys", 30)
    p_codex = LocalCLIProposer("local_codex")
    p_codex._run_local_codex(work, "mission", "sys", 30)
finally:
    prop_mod.shutil.which = orig_which
    prop_mod.subprocess.run = orig_run

claude_cmd, claude_env = captured[0]
assert "--dangerously-skip-permissions" not in claude_cmd
assert "--tools" in claude_cmd and "--disallowedTools" in claude_cmd
assert "--setting-sources" in claude_cmd
assert "TEAMHUB_TOKEN" not in claude_env and "GITHUB_TOKEN" not in claude_env and "DATABASE_URL" not in claude_env
assert claude_env.get("HOME") and claude_env["HOME"] != os.environ.get("HOME")
allowed_idx = claude_cmd.index("--allowedTools")
assert str(work.resolve()) in claude_cmd[allowed_idx + 1]

codex_cmd, codex_env = captured[1]
assert "--dangerously-bypass-approvals-and-sandbox" not in codex_cmd
assert "--ask-for-approval" not in codex_cmd
assert "--sandbox" in codex_cmd and "workspace-write" in codex_cmd
assert 'approval_policy="never"' in codex_cmd
assert "TEAMHUB_TOKEN" not in codex_env and "GITHUB_TOKEN" not in codex_env and "DATABASE_URL" not in codex_env
assert codex_env.get("HOME") and codex_env["HOME"] != os.environ.get("HOME")

# Verify symlink stripping before harvest
harvest_dir = work / "harvest_test"
harvest_dir.mkdir()
secret_outside = work / "outside_secret.txt"
secret_outside.write_text("topsecret", encoding="utf-8")
(harvest_dir / "legit.md").write_text("ok", encoding="utf-8")
(harvest_dir / "leak.md").symlink_to(secret_outside)
_strip_symlinks_under(harvest_dir)
assert (harvest_dir / "legit.md").is_file()
assert not (harvest_dir / "leak.md").exists() and not (harvest_dir / "leak.md").is_symlink()
assert secret_outside.is_file()
`,
  );
});

test("extractActivityContent, activity.updated fallback, and actionable failure signatures break out CLI/edit/git errors and suppress opaque diagnostic-less P1 intake spam (#635-#638)", async () => {
  assert.equal(
    extractActivityContent({ content: [{ type: "text", text: "boom text" }] }),
    "boom text",
  );
  assert.equal(
    extractActivityContent({ content: "plain string output" }),
    "plain string output",
  );
  assert.equal(
    extractActivityContent({ content: [], detail: "stderr detail" }),
    "stderr detail",
  );

  // Activity updated detail is carried forward when activity.finished omits content.
  const fallbackMd = renderTeamHubRunToHarness2({
    run_id: "local-run-fallback",
    status: "failed",
    inputs: [{ source_kind: "trusted_turn", text: "Run command" }],
    events: [
      {
        event_ordinal: 1,
        event_type: "activity.started",
        activity_id: "act_fallback",
        payload: { title: "run_command", kind: "command" },
      },
      {
        event_ordinal: 2,
        event_type: "activity.updated",
        activity_id: "act_fallback",
        payload: { detail: "accepts at most 1 arg(s), received 4" },
      },
      {
        event_ordinal: 3,
        event_type: "activity.finished",
        activity_id: "act_fallback",
        outcome: "failed",
        payload: {},
      },
    ],
  });
  assert.match(
    fallbackMd,
    /\[OBSERVATION ERROR\] accepts at most 1 arg\(s\), received 4/,
  );

  // Specific actionable signatures take precedence over generic exit_1 / failed buckets.
  assert.equal(
    classifyToolFailureSignature(
      "run_command",
      "command",
      "Command exited with code 1.\n\nCommand output:\naccepts at most 1 arg(s), received 4",
    ),
    "cli:arg_count_or_flag_error",
  );
  assert.equal(
    classifyToolFailureSignature(
      "run_command",
      "command",
      "Error: unknown flag: --bogus",
    ),
    "cli:arg_count_or_flag_error",
  );
  assert.equal(
    classifyToolFailureSignature(
      "edit_file",
      "edit",
      "Target not found in file",
    ),
    "edit_file:target_mismatch",
  );
  assert.equal(
    classifyToolFailureSignature(
      "read_file",
      "read",
      "EISDIR: illegal operation on a directory",
    ),
    "read_file:directory_or_binary_rejected",
  );
  assert.equal(
    classifyToolFailureSignature(
      "run_command",
      "command",
      "fatal: not a git repository (or any of the parent directories): .git",
    ),
    "git:command_failed",
  );
  assert.equal(
    classifyToolFailureSignature("run_command", "command", "   "),
    "run_command:command:empty_failure",
  );

  assert.equal(
    isOpaqueDiagnosticlessCluster({
      signature: "run_command:command:failed",
      samples: [{ run_id: "r1", excerpt: "" }],
    }),
    true,
  );
  assert.equal(
    isOpaqueDiagnosticlessCluster({
      signature: "run_command:command:empty_failure",
      samples: [],
    }),
    true,
  );
  assert.equal(
    isOpaqueDiagnosticlessCluster({
      signature: "run_command:command:failed",
      samples: [{ run_id: "r1", excerpt: "real error text" }],
    }),
    false,
  );

  // End-to-end analyzeTrajectories: opaque blank clusters stay in telemetry
  // but do NOT crowd out actionable clusters or emit blank "Sample error: " lines,
  // and later non-empty samples replace earlier empty samples.
  const workDir = makeTempDir("lingerx-rsi-noise-test-");
  try {
    mkdirSync(path.join(workDir, "raw"), { recursive: true });
    const runs = [];
    for (let i = 0; i < 120; i += 1) {
      runs.push({
        schema_version: 1,
        run_id: `run-opaque-${i}`,
        domain: "linger-evolver",
        status: "succeeded",
        tool_call_count: 3,
        failed_tool_call_count: 3,
        failure_signatures: [
          {
            signature: "run_command:command:failed",
            tool_title: "run_command",
            tool_kind: "command",
            event_ordinal: 1,
            excerpt: "",
          },
          {
            signature: "read_file:read:empty_failure",
            tool_title: "read_file",
            tool_kind: "read",
            event_ordinal: 2,
            excerpt: "",
          },
          {
            signature: "cli:arg_count_or_flag_error",
            tool_title: "run_command",
            tool_kind: "command",
            event_ordinal: 3,
            // First 5 occurrences have empty excerpts; later ones carry the real error.
            excerpt: i >= 5 ? "accepts at most 1 arg(s), received 4" : "",
          },
        ],
      });
    }
    writeFileSync(
      path.join(workDir, "raw", "runs.jsonl"),
      `${runs.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );

    const analysis = await analyzeTrajectories({
      rawDir: workDir,
      now: "2026-12-09T00:00:00Z",
    });

    // Telemetry still tracks all 3 clusters for visibility.
    const sigs = analysis.report.tool_failure_clusters.map((c) => c.signature);
    assert.ok(sigs.includes("run_command:command:failed"));
    assert.ok(sigs.includes("read_file:read:empty_failure"));
    assert.ok(sigs.includes("cli:arg_count_or_flag_error"));

    // Intake findings exclude opaque blank clusters and surface the actionable cluster with its real excerpt.
    const findings = readFileSync(
      path.join(analysis.out_dir, "intake-findings.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    assert.equal(findings.length, 1);
    assert.match(findings[0].title, /cli:arg_count_or_flag_error/);
    assert.match(findings[0].summary, /accepts at most 1 arg\(s\), received 4/);
    assert.doesNotMatch(findings[0].summary, /Sample error \([^)]+\):\s*$/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("redactString closes all 6 reopened Issue #665 redaction bypass vectors and remains idempotent", () => {
  const cases = [
    [
      "single-quoted dict",
      "{'api_key': 'my_secret_value_12345', 'password': 'pgpassword123'}",
      ["my_secret_value_12345", "pgpassword123"],
    ],
    [
      "quoted env with spaces",
      'PASSWORD="my secret pass 123"',
      ["my secret pass 123"],
    ],
    [
      "quoted env with commas and semicolons",
      'API_KEY="part1,part2_secret99" CLIENT_SECRET="foo;bar_secret99"',
      ["part1,part2_secret99", "foo;bar_secret99"],
    ],
    [
      "json with escaped quotes",
      '{"password":"a\\"real_secret_password_99"}',
      ["real_secret_password_99"],
    ],
    [
      "authorization token scheme",
      "Authorization: Token super_secret_gh_or_api_token_12345\nAuthorization: ApiKey another_secret_token_98765",
      ["super_secret_gh_or_api_token_12345", "another_secret_token_98765"],
    ],
    [
      "host user paths macOS/Linux/Windows",
      "mac=/Users/alice/Library/Application Support/LingerX/state.db linux=/home/bob/.ssh/config win=C:\\Users\\carol\\AppData\\Local\\LingerX\\db",
      ["/Users/alice/", "/home/bob/", "C:\\Users\\carol\\"],
    ],
  ];

  for (const [label, input, secrets] of cases) {
    const stats1 = createRedactionStats();
    const once = redactString(input, stats1);
    assert.ok(stats1.total_redactions > 0, `${label}: expected redaction hit`);
    for (const secret of secrets) {
      assert.ok(
        !once.includes(secret),
        `${label}: leaked ${secret} in ${once}`,
      );
    }
    const stats2 = createRedactionStats();
    const twice = redactString(once, stats2);
    assert.equal(twice, once, `${label}: redaction must be idempotent`);
    assert.equal(
      stats2.total_redactions,
      0,
      `${label}: second pass must record 0 redactions`,
    );
  }
});

test("adapter closes posixpath/transitive module leaks, ReDoS matcher hangs, and surfaces abnormal hook exits (#665 follow-up)", () => {
  runHarness2PyTest(
    "linger-rsi-665-followup-",
    `
from harness2_lingerx.adapter import (
    _HOOK_SANDBOX_RUNNER,
    _is_safe_hook_matcher,
    _match_hook_tool,
    _run_hook_probe,
    _validate_hook_script_ast,
)

scripts = work / "scripts"
scripts.mkdir(parents=True)

# 1. AST rejects posixpath and transitive module attribute access (fnmatch.os, json.codecs, shlex.sys, urllib.parse.warnings)
bypass_payloads = {
    "evil_posixpath.py": "import posixpath\\nposixpath.os.stat('/etc/passwd')\\n",
    "evil_fnmatch_os.py": "import fnmatch\\nfnmatch.os.uname()\\n",
    "evil_json_codecs.py": "import json\\njson.codecs.open('/etc/passwd')\\n",
    "evil_shlex_sys.py": "import shlex\\nshlex.sys.modules\\n",
    "evil_urllib_warnings.py": "import urllib.parse\\nurllib.parse.warnings\\n",
    "evil_from_fnmatch.py": "from fnmatch import os\\nos.uname()\\n",
}
for name, code in bypass_payloads.items():
    p = scripts / name
    p.write_text(code, encoding="utf-8")
    err = _validate_hook_script_ast(p)
    assert err is not None, f"AST unexpectedly allowed {name}!"

# 2. Runtime curated-shim sandbox ALSO blocks transitive module leaks even if AST were bypassed
runtime_probe = scripts / "runtime_shim_probe.py"
runtime_probe.write_text(
    "import fnmatch, json, shlex, sys, urllib.parse\\n"
    "for label, fn in (\\n"
    "    ('fnmatch.os', lambda: fnmatch.os),\\n"
    "    ('fnmatch.posixpath', lambda: fnmatch.posixpath),\\n"
    "    ('json.codecs', lambda: json.codecs),\\n"
    "    ('shlex.sys', lambda: shlex.sys),\\n"
    "    ('urllib.parse.warnings', lambda: urllib.parse.warnings),\\n"
    "    ('sys.modules', lambda: sys.modules),\\n"
    "    ('sys._getframe', lambda: sys._getframe),\\n"
    "):\\n"
    "    try:\\n"
    "        fn()\\n"
    "        raise RuntimeError('leaked: ' + label)\\n"
    "    except AttributeError:\\n"
    "        pass\\n"
    "try:\\n"
    "    import posixpath\\n"
    "    raise RuntimeError('posixpath imported!')\\n"
    "except ImportError:\\n"
    "    pass\\n"
    "print(json.dumps({'ok': True}))\\n",
    encoding="utf-8",
)
proc = subprocess.run(
    [sys.executable, "-I", "-B", "-c", _HOOK_SANDBOX_RUNNER, str(runtime_probe)],
    capture_output=True,
    text=True,
    timeout=5,
)
assert proc.returncode == 0 and '{"ok": true}' in proc.stdout, f"shim probe failed: rc={proc.returncode} out={proc.stdout!r} err={proc.stderr!r}"

# 3. ReDoS matcher safety: catastrophic regexes rejected and complete in < 0.1s
assert _is_safe_hook_matcher("(a+)+$") is False
assert _is_safe_hook_matcher("(a|aa)+$") is False
assert _is_safe_hook_matcher("read_file|write_file|edit_file") is True
t0 = time.monotonic()
matched = _match_hook_tool("(a+)+$", "a" * 30 + "!")
elapsed = time.monotonic() - t0
assert matched is False and elapsed < 0.1, f"ReDoS matcher took {elapsed:.3f}s"

# 4. Abnormal non-zero hook exit (rc=1) is surfaced in errors instead of silently swallowed
crashing = scripts / "crash_hook.py"
crashing.write_text("import sys\\nsys.exit(1)\\n", encoding="utf-8")
(work / ".codex").mkdir(exist_ok=True)
(work / ".codex" / "hooks.json").write_text(
    json.dumps({
        "hooks": {
            "PreToolUse": [{
                "matcher": "read_file",
                "hooks": [{"type": "command", "command": "python3 scripts/crash_hook.py"}],
            }]
        }
    }),
    encoding="utf-8",
)
crash_res = _run_hook_probe(work, "PreToolUse", "read_file", {"Path": "/tmp/a"})
assert crash_res["executed"] == 1 and crash_res["blocked"] is False
assert crash_res.get("errors") and "rc=1" in crash_res["errors"][0], f"expected rc=1 error surfaced, got {crash_res}"
`,
  );
});

test("redactString and redactValue close Track B bypass classes, preserve benign text, and pass 20k-30k ReDoS gates (< 25ms)", () => {
  // Dynamically assemble all synthetic credential shapes to prevent static secret-scanner false positives.
  const sec = "val" + "_synth_" + "9876543210abcd";
  const alt = "tok" + "_synth_" + "0123456789wxyz";
  const pass = "DbP" + "4ss_" + "9876543210";
  const hex = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const stripe = "sk" + "_live_" + "0123456789abcdefABCDEF9900";
  const gitlab = "gl" + "pat-" + "AbCdEf0123456789_-Xy";
  const hf = "h" + "f_" + "AbCdEfGhIj0123456789KlMnOpQrStUvWx";
  const npm = "np" + "m_" + "AbCdEfGhIj0123456789KlMnOpQrStUvWxYz";
  const aws = "AK" + "IA" + "0123456789ABCDEF";
  const mcp = "mcp" + "_ctx_" + "AbCdEf0123456789_GhIjKlMnOpQrStUvWxYz012345";
  const jwt = `eyJ${"hbGciOiJIUzI1NiJ9"}.eyJ${"zdWIiOiJ1c3JfMTIzNDUifQ"}.SigPart0123456789AbCd`;
  const dockerB64 = Buffer.from("svc_bot:" + pass).toString("base64");
  const hexEnv = Buffer.from(gitlab).toString("hex");
  const b64Env = Buffer.from(hf).toString("base64");
  const dataB64 = "UQxBpK9XrdVSgxPv0tiFTYU5Q4zF1FqNWz9UtchJYxa4" + "==";
  const pemBegin = "-----BEG" + "IN ";
  const pemEnd = "-----END ";
  const pgpBlock = `${pemBegin}PGP PRIVATE KEY BLOCK-----\nVersion: Test\n\nlQOYBG${sec}\n${pemEnd}PGP PRIVATE KEY BLOCK-----`;
  const escPem = `{"key":"${pemBegin}EC PRIVATE KEY-----\\nMIIE${sec}\\n${pemEnd}EC PRIVATE KEY-----","alg":"ES256"}`;

  // [label, input, leaks[], pipe-delimited preserved substrings]
  const cases = [
    [
      "cli flags + curl -u/--user",
      `linger-cli --api-key ${sec} --password ${pass} --token ${alt} --ws main\ncurl -sS -u deploy:${pass} https://a.test/d && curl --user "admin:${alt}" https://a.test/m`,
      [sec, pass, alt],
      'linger-cli | --ws main|curl -sS -u deploy:| https://a.test/d|curl --user "admin:| https://a.test/m',
    ],
    [
      "hyphenated/camel JSON + YAML",
      `{"x-api-key":"${sec}","api-key":"${alt}","accessToken":"${pass}","clientSecret":"${hex}","requestId":"req-11"}\nauth:\n  client-secret: ${sec}\n  access-token: ${alt}\n  apiKey: ${pass}\n  refreshToken: ${hex}\n  region: eu-central-1`,
      [sec, alt, pass, hex],
      '"requestId":"req-11"|  region: eu-central-1',
    ],
    [
      "custom headers + RFC folded + Digest/SigV4/CustomScheme + Cookie",
      `X-Auth-Token: ${sec}\nX-Session-Token: ${alt}\nPrivate-Token: ${pass}\nX-Request-Id: req-77\nAuthorization: Bearer\n  ${sec}\nProxy-Authorization: Basic\n  ${dockerB64}\nHost: api.example.test\n401 Authorization: Digest username="svc", response="${pass}"\nAuthorization: AWS4-HMAC-SHA256 Credential=${aws}, Signature=${hex}\nAuthorization: CustomScheme ${sec}\nAuthorization: Bearer ${sec}; Cookie: a=1; session=${alt}\nCookie: Bearer foo; session=${pass}`,
      [sec, alt, pass, dockerB64, aws, hex],
      "X-Request-Id: req-77|Authorization: Bearer\n  |Proxy-Authorization: Basic\n  |Host: api.example.test|401 Authorization: |; Cookie: ",
    ],
    [
      "JSON array headers + provider/LingerX tokens + JWT + npmrc + Docker + data URI",
      `${JSON.stringify({ "set-cookie": [`sid=${sec}; HttpOnly`, `csrf=${alt}`], "proxy-authorization": [`Basic ${dockerB64}`], authorization: [`Bearer ${pass}`] })}\ntokens ${stripe} ${gitlab} ${hf} ${npm} ${aws} ${mcp} ${jwt} done\n//registry.npmjs.org/:_authToken=${sec}\n{"auths":{"reg.local":{"auth":"${dockerB64}"}}}\nattachment=data:application/octet-stream;base64,${dataB64} ok`,
      `${sec}|${alt}|${pass}|${dockerB64}|${stripe}|${gitlab}|${hf}|${npm}|${aws}|${mcp}|${jwt}|${dataB64}`.split(
        "|",
      ),
      '"set-cookie":|"proxy-authorization":|"authorization":|tokens | done|//registry.npmjs.org/:_authToken=|attachment=| ok',
    ],
    [
      "PGP + JSON-escaped PEM + double-escaped JSON sibling preservation",
      `dump:\n${pgpBlock}\n${escPem}\nnested="{\\\\"client_secret\\\\":\\\\"${sec}\\\\",\\\\"ok\\\\":true}"\nend`,
      [sec],
      'dump:|"alg":"ES256"|\\\\"ok\\\\":true|end',
    ],
    [
      "URL query + OAuth fragment + URL-encoded auth &/# boundaries",
      `https://s3.test/o?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${hex}&X-Amz-Expires=300\nhttps://o.test/t?grant_type=refresh_token&client_secret=${sec}&refresh_token=${alt}&scope=read\nhttps://a.test/cb#access_token=${sec}&token_type=bearer&expires_in=3600\nhttps://a.test/s?q=logs&api_key=${sec}#top\nproxy header=Authorization%3A%20Bearer%20${alt} status=401`,
      [hex, sec, alt],
      "X-Amz-Algorithm=AWS4-HMAC-SHA256|&X-Amz-Expires=300|grant_type=refresh_token|&scope=read|&token_type=bearer&expires_in=3600|q=logs&api_key=|#top|proxy header=Authorization%3A%20Bearer%20| status=401",
    ],
    [
      "hex/b64 env + AWS_SECRET_ACCESS_KEY + INI + wss/mongodb+srv DSN",
      `GITHUB_TOKEN_HEX=${hexEnv} HF_TOKEN_B64=${b64Env} source=init\nAWS_SECRET_ACCESS_KEY="${sec}" AWS_REGION=us-west-2\nPLAYWRIGHT_MCP_EXTENSION_TOKEN=${alt} started\nbearer_token = ${sec}\nwss://svc:${pass}@relay.internal/ws mongodb+srv://w:${alt}@c0.internal/prod?retryWrites=true`,
      [hexEnv, b64Env, sec, alt, pass],
      " source=init| AWS_REGION=us-west-2| started|@relay.internal/ws|@c0.internal/prod?retryWrites=true",
    ],
  ];
  for (const [label, input, leaks, keptList] of cases) {
    const s1 = createRedactionStats();
    const once = redactString(input, s1);
    assert.ok(s1.total_redactions > 0, `${label}: expected redaction hit`);
    for (const leak of leaks)
      assert.ok(!once.includes(leak), `${label}: leaked in ${once}`);
    for (const kept of keptList.split("|"))
      assert.ok(once.includes(kept), `${label}: lost ${kept} in ${once}`);
    const s2 = createRedactionStats();
    assert.equal(redactString(once, s2), once, `${label}: not idempotent`);
    assert.equal(s2.total_redactions, 0, `${label}: non-zero 2nd pass stats`);
  }

  const scrubbed = redactValue({
    "x-api-key": sec,
    "client-secret": sec,
    "x-session-token": alt,
    "private-token": alt,
    "set-cookie": [`sid=${sec}`],
    "proxy-authorization": `Basic ${dockerB64}`,
    aws_secret_access_key: sec,
    github_token_hex: hexEnv,
    hf_token_b64: b64Env,
    _authToken: sec,
    has_password: true,
    max_tokens: 4096,
    secret_name: "prod-db",
  });
  const sensitiveKeys =
    "x-api-key|client-secret|x-session-token|private-token|proxy-authorization|aws_secret_access_key|github_token_hex|hf_token_b64|_authToken";
  for (const k of sensitiveKeys.split("|")) {
    assert.equal(scrubbed[k], "[REDACTED:SECRET_FIELD]", `key=${k}`);
  }
  assert.deepEqual(scrubbed["set-cookie"], ["[REDACTED:SECRET_FIELD]"]);
  assert.equal(scrubbed.has_password, true);
  assert.equal(scrubbed.max_tokens, 4096);
  assert.equal(scrubbed.secret_name, "prod-db");

  const benign = [
    "Basic authentication failed after 3 retries; Basic usage of the tool failed; Basic rate limiting prevented saturation.",
    "trace_id=01JHX9K2M4N6P8Q0R2S4T6V8W0 span_id=7f3e2d1c-8a9b-4c5d-a6e7-1234567890ab",
    "Merged f91610db252e22ecde47ddab3a5167622aa5b921; sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.",
    "See https://github.com/oldwinter/linger/pull/1022?tab=files&page=2#diff-9a2b3c4d and https://docs.example.test/search?q=oauth+pkce&key_id=public-docs-v2",
    "Release app-v2.14.3-rc.1 with Node v22.12.0\n| Pillar | Weight |\n| --- | --- |",
    '{"has_password":true,"requires_token":false,"api_key_configured":true,"cookie_consent":false,"set-cookie":[],"password_label":"Passphrase","secret_hint":"OS keychain"}',
    "TOKEN_WINDOW_MS=60000 SECRET_SCAN_ENABLED=true PASSWORD_HASH_ROUNDS=12 MAX_TOKENS=4096 secret_name=prod-db password_policy=strict public_key_id=kid-2026-q4",
    "Cursor pagination next_page=eyJwYWdlIjoyfQ== returned 25 records. interface AuthConfig { apiKey: string; refreshToken: string; password: string; }",
    "secret:\n  name: prod-db\n  auth_mode: oauth2\n  token_budget: 8192",
    'curl -I https://cdn.example.test/app.mjs -H "X-Request-Id: req-99412"; psql -h 127.0.0.1 -u admin; Pass --token to auth or --password -h for help.',
  ];
  for (const sample of benign) {
    const stats = createRedactionStats();
    assert.equal(redactString(sample, stats), sample, `FP on: ${sample}`);
    assert.equal(stats.total_redactions, 0);
  }

  const rep = (s, n) => s.repeat(n);
  const pemHdr = `${pemBegin}RSA PRIVATE KEY-----\n`;
  const probes = [
    ["unclosed_json_array", '"set-cookie": [' + rep("a", 30_000)],
    ["escaped_quotes_storm", '\\"api_key\\":\\"' + rep('\\"', 10_000) + "tail"],
    ["repeated_pem_no_end", rep(pemHdr + rep("A", 64) + "\n", 250)],
    ["repeated_bearer_spaces", "Authorization: Bearer" + rep(" ", 25_000)],
    ["long_json_key_prefix", '"' + rep("a_b-", 6_000) + '": "ok"'],
    ["url_colon_at_storm", "https://" + rep("user:pass/", 3_000) + "a.test"],
    ["env_key_underscores", rep("A_", 8_000) + "TOKEN = " + rep("x", 1_000)],
    ["cookie_semicolons", "Cookie: " + rep("k=v; ", 5_000)],
    ["url_encoded_auth", `Authorization%3A${rep("%20", 8_000)}Bearer\n`],
    ["cli_flag_spaces_storm", "--password" + rep(" ", 25_000) + "\n"],
  ];
  for (const [label, probe] of probes) {
    const t0 = performance.now();
    redactString(probe);
    const ms = performance.now() - t0;
    assert.ok(ms < 25, `ReDoS ${label}: ${ms.toFixed(2)}ms (>= 25ms)`);
  }
});
