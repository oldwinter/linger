import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, test } from "node:test";

import {
  DEFAULT_REPO_ROOT,
  GATE_CAPS,
  SAFE_24GIB_CEILING_BYTES,
  SCORECARD_SCHEMA_VERSION,
  SEAM_IDS,
  buildLiveTestGoEnv,
  checkSeam6ScorecardHygiene,
  countLines,
  evaluateRuntimeCouplingScorecard,
  extractFunctionBody,
  formatScorecardJson,
  formatScorecardMarkdown,
  isStrictAscii,
  parseBlockStatements,
  parseGoUintExpr,
  runCli,
  runDefaultLiveTests,
  stripCStyleComments,
} from "./local-runtime-coupling-scorecard.mjs";

const SCORECARD_SCRIPT = path.join(
  DEFAULT_REPO_ROOT,
  "scripts/local-runtime-coupling-scorecard.mjs",
);

const FIXTURE_FILES = [
  "apps/computer/local-daemon/cmd/linger-computer-daemon/omlx_prefix_warmup.go",
  "apps/computer/local-daemon/internal/linger/context/resolver.go",
  "apps/computer/local-daemon/internal/provider/native/pi_prefix_warmup.go",
  "apps/computer/local-daemon/internal/localmodels/prefix_warmup.go",
  "apps/computer/local-daemon/internal/daemon/room_prefix_warmup.go",
  "apps/computer/tools/pi-think-gears.mjs",
  "apps/computer/tools/pi-ui-obs-meta.mjs",
  "apps/computer/local-daemon/internal/provider/native/pi_compaction_settings.go",
  "apps/computer/local-daemon/internal/provider/native/pi_compaction_tuning.go",
  "apps/computer/local-daemon/internal/provider/native/pi_omlx_sampling.go",
  "apps/computer/local-daemon/internal/localmodels/omlx_profile.go",
  "apps/computer/local-daemon/internal/localmodels/memory_arbiter.go",
  "apps/computer/local-daemon/internal/localmodels/multimodal/arbiter.go",
  "apps/computer/local-daemon/internal/localmodels/omlx_telemetry.go",
  "packages/localmodels-multimodal/localmodels_multimodal/workers/onnx_server.py",
  "apps/computer/local-daemon/internal/privacy/policy.go",
  "apps/computer/local-daemon/internal/localmodels/byok_proxy.go",
  "mobile/internal/edgemodel/types.go",
  "mobile/internal/edgemodel/engine.go",
  "mobile/internal/edgemodel/bridge_engine.go",
  "scripts/bench-local-pi-omlx.mjs",
  "apps/computer/local-daemon/internal/localmodels/benchmark/benchmark.go",
  "scripts/local-runtime-coupling-scorecard.mjs",
  "scripts/local-runtime-coupling-seams.mjs",
  "evolution/guards/local-runtime-coupling.test.mjs",
];

const FIXTURE_FAMILIES = [
  ["apps/computer/local-daemon/internal/localmodels", "omlx_discovery"],
  ["apps/computer/local-daemon/internal/privacy", "airlock_proxy"],
  ["apps/computer/local-daemon/internal/daemon", "local_ai_control"],
];

function copyFixtureTree(dstRoot) {
  const rels = [...FIXTURE_FILES];
  for (const [dir, prefix] of FIXTURE_FAMILIES) {
    const entries = fs.readdirSync(path.join(DEFAULT_REPO_ROOT, dir), {
      withFileTypes: true,
    });
    for (const e of entries) {
      const ok =
        e.isFile() &&
        !e.isSymbolicLink() &&
        e.name.startsWith(prefix) &&
        e.name.endsWith(".go") &&
        !e.name.endsWith("_test.go");
      if (ok) rels.push(`${dir}/${e.name}`);
    }
  }
  for (const rel of rels) {
    const src = path.join(DEFAULT_REPO_ROOT, rel);
    const dst = path.join(dstRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function withFixtureRepo(mutateFn, verifyFn) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lx-p111-scorecard-"));
  try {
    copyFixtureTree(tmpRoot);
    mutateFn(tmpRoot);
    return verifyFn(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function editFixture(root, rel, target, replacement) {
  const abs = path.join(root, rel);
  const src = fs.readFileSync(abs, "utf8");
  assert.ok(src.includes(target), `expected target in ${rel}: ${target}`);
  fs.writeFileSync(abs, src.replace(target, replacement), "utf8");
}

function assertOnlySeamFails(report, expectedFailedId) {
  assert.equal(report.overall_status, "fail");
  assert.equal(report.summary.failed_seams, 1);
  assert.equal(report.summary.passed_seams, 5);
  for (const id of SEAM_IDS) {
    const expected = id === expectedFailedId ? "fail" : "pass";
    assert.equal(
      report.seams[id].status,
      expected,
      `seam ${id} expected ${expected}, violations=${report.seams[id].violations.join("; ")}`,
    );
  }
  assert.ok(report.seams[expectedFailedId].violations.length > 0);
}

function assertMutationFailsSeam(rel, target, replacement, expectedFailedId) {
  withFixtureRepo(
    (root) => editFixture(root, rel, target, replacement),
    (root) =>
      assertOnlySeamFails(
        evaluateRuntimeCouplingScorecard(root),
        expectedFailedId,
      ),
  );
}

describe("P1-11 6-Seam Local Runtime-Coupling Scorecard - Live Repo", () => {
  test("live repository passes all 6 seams deterministically (< 2s)", () => {
    const report = evaluateRuntimeCouplingScorecard(DEFAULT_REPO_ROOT);
    assert.equal(report.schema_version, SCORECARD_SCHEMA_VERSION);
    assert.equal(report.overall_status, "pass");
    assert.equal(report.summary.total_seams, 6);
    assert.equal(report.summary.passed_seams, 6);
    assert.equal(report.summary.failed_seams, 0);
    assert.ok(report.summary.total_duration_ms < 2000);
    assert.deepEqual(Object.keys(report.seams), [...SEAM_IDS]);

    for (const id of SEAM_IDS) {
      const seam = report.seams[id];
      assert.equal(seam.status, "pass", seam.violations.join("\n"));
      assert.deepEqual(seam.violations, []);
      assert.ok(Number.isFinite(seam.duration_ms) && seam.duration_ms >= 0);
    }

    const s2 = report.seams.seam_2_thinking_gears_compaction.contracts;
    assert.equal(s2.reaction_gear_tokens, 96);
    assert.deepEqual(s2.local_compaction_triggers_tokens, {
      at_32k: 20480,
      at_64k: 24576,
      at_128k: 32768,
    });

    const s3 = report.seams.seam_3_memory_arbiter_stall_abort.contracts;
    assert.equal(s3.safe_24gib_budget_bytes, SAFE_24GIB_CEILING_BYTES);
    assert.equal(s3.safe_24gib_budget_gib, 15.5);

    const s6 = report.seams.seam_6_scorecard_regression_gate.contracts;
    assert.deepEqual(
      Object.keys(s6.gate_file_line_counts),
      Object.keys(GATE_CAPS),
    );
  });

  test("parser helpers handle Go raw backticks, JS regex character-class quotes, and 64-bit shifts", () => {
    const goSample = [
      "// comment with <!-- LINGER_STATIC_PREFIX_END -->",
      'func Demo(dir string) string { if dir == `~\\` { return "{ok}" }; return "" }',
    ].join("\n");
    const stripped = stripCStyleComments(goSample, "go");
    assert.equal(stripped.includes("LINGER_STATIC_PREFIX_END"), false);
    const body = extractFunctionBody(stripped, /\bfunc\s+Demo\s*\(/, "go");
    assert.ok(body?.includes('return "{ok}"'));

    const jsRegexSample = [
      "const RE = /([1-5]\\d{2})(?=$|[\\s:\"'({[])/iu;",
      "export function demo(x) { if (isWarm(x)) { return undefined; } return x; }",
    ].join("\n");
    const jsBody = extractFunctionBody(
      jsRegexSample,
      /\bexport\s+function\s+demo\s*\(/,
      "js",
    );
    const jsStmts = parseBlockStatements(jsBody, "js");
    assert.equal(jsStmts.length, 2);
    assert.equal(jsStmts[0].kind, "if");

    assert.equal(
      parseGoUintExpr("(15 << 30) + (512 << 20)"),
      SAFE_24GIB_CEILING_BYTES,
    );
    assert.equal(parseGoUintExpr("750_000_000"), 750000000);
    assert.equal(parseGoUintExpr("1 << 63"), null);
    assert.equal(parseGoUintExpr("invalid"), null);
    assert.equal(countLines("a\nb\n"), 2);
    assert.equal(isStrictAscii("plain ascii\n"), true);
    assert.equal(isStrictAscii("non-ascii \u00e9"), false);
  });
});

describe("P1-11 Negative Mutation Proofs Across All 6 Seams (Including All 6 Codex R1 Adversarial Mutations)", () => {
  test("Seam 1 fails on R1 P1-1 discarded cut result (_ = before), marker leak, stubbed warmup, or poisoned prefixWarmed", () => {
    // Codex R1 P1-1 adversarial mutation: discarding strings.Cut result leaves staticPart unstripped.
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/linger/context/resolver.go",
      "staticPart = before",
      "_ = before",
      "seam_1_omlx_prefix_warmup",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/linger/context/resolver.go",
      "; hasMarker {",
      "; false && hasMarker {",
      "seam_1_omlx_prefix_warmup",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/cmd/linger-computer-daemon/omlx_prefix_warmup.go",
      "os.WriteFile(instructionsPath, []byte(assembled), 0o600)",
      "os.WriteFile(instructionsPath, []byte(entry.prefix), 0o600)",
      "seam_1_omlx_prefix_warmup",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/linger/context/resolver.go",
      "return assembleStaticSystemPromptSection(staticPart, daemonStaticGuides)",
      'return assembleStaticSystemPromptSection(staticPart, daemonStaticGuides) + "\\n\\n" + StaticPrefixEndMarker',
      "seam_1_omlx_prefix_warmup",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/provider/native/pi_prefix_warmup.go",
      "return warmupPiPrefixCore(ctx, profile, opts, instructionsFile, model, effort, mcpConfig, string(options), map[string]string{",
      "if true { return 0, nil }\n\treturn warmupPiPrefixCore(ctx, profile, opts, instructionsFile, model, effort, mcpConfig, string(options), map[string]string{",
      "seam_1_omlx_prefix_warmup",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/prefix_warmup.go",
      "case err != nil:",
      "case err != nil:\n\t\t\t\tl.prefixWarmed[target.ModelID] = fp",
      "seam_1_omlx_prefix_warmup",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/daemon/room_prefix_warmup.go",
      "if err == nil && warmCtx.Err() == nil && warmedTokens > 0 && !d.roomWarmupBlockedLocked() {",
      "if true || (err == nil && warmCtx.Err() == nil && warmedTokens > 0 && !d.roomWarmupBlockedLocked()) {",
      "seam_1_omlx_prefix_warmup",
    );
  });

  test("Seam 2 fails on R1 P2-1 disabled warmup bypass, broken 400/422 fallback, legacy 114,688 cliff, or bloated gears", () => {
    // Codex R1 P2-1 adversarial mutation: disabling warmup bypass while retaining helper/constants.
    assertMutationFailsSeam(
      "apps/computer/tools/pi-think-gears.mjs",
      "if (isWarmupRequest(payload, reader.read, extractRequestMaxTokens)) {",
      "if (false && isWarmupRequest(payload, reader.read, extractRequestMaxTokens)) {",
      "seam_2_thinking_gears_compaction",
    );
    assertMutationFailsSeam(
      "apps/computer/tools/pi-think-gears.mjs",
      "return extractRequestMaxTokens(view) === 1;",
      "return false && extractRequestMaxTokens(view) === 1;",
      "seam_2_thinking_gears_compaction",
    );
    assertMutationFailsSeam(
      "apps/computer/tools/pi-think-gears.mjs",
      "if (isUnsupportedBudgetStatus(status)) {",
      "if (false && isUnsupportedBudgetStatus(status)) {",
      "seam_2_thinking_gears_compaction",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/provider/native/pi_compaction_settings.go",
      "piLocalSoftCompaction128KTrigger       = 32 * 1024",
      "piLocalSoftCompaction128KTrigger       = 114688",
      "seam_2_thinking_gears_compaction",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/provider/native/pi_compaction_settings.go",
      "if !IsLocalPiCompactionModel(modelID) ||",
      "if true || !IsLocalPiCompactionModel(modelID) ||",
      "seam_2_thinking_gears_compaction",
    );
    withFixtureRepo(
      (root) =>
        fs.appendFileSync(
          path.join(root, "apps/computer/tools/pi-think-gears.mjs"),
          "\n".repeat(200),
          "utf8",
        ),
      (root) =>
        assertOnlySeamFails(
          evaluateRuntimeCouplingScorecard(root),
          "seam_2_thinking_gears_compaction",
        ),
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/omlx_profile.go",
      "type OMLXFamilyProfile = native.OMLXFamilyProfile",
      "type OMLXFamilyProfileRemoved struct{}",
      "seam_2_thinking_gears_compaction",
    );
  });

  test("Seam 3 fails on R1 P2-2 always-stalled detector, uint64 overflow, >15.5 GiB ceiling, unnamed spin, or ONNX abort", () => {
    // Codex R1 P2-2 adversarial mutation: forcing stall detector to always return true.
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/omlx_telemetry.go",
      "return ok && reportedIdle >= stallTimeout",
      "return true || (ok && reportedIdle >= stallTimeout)",
      "seam_3_memory_arbiter_stall_abort",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/omlx_telemetry.go",
      "if activity.ActiveRequests <= 0 {",
      "if false && activity.ActiveRequests <= 0 {",
      "seam_3_memory_arbiter_stall_abort",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/multimodal/arbiter.go",
      "metalBound := mulPercentFloor(metalWorkingSetBytes, 90)",
      "metalBound := (metalWorkingSetBytes * 90) / 100",
      "seam_3_memory_arbiter_stall_abort",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/multimodal/arbiter.go",
      "Default24GBSafeBudgetBytes uint64 = (15 << 30) + (512 << 20)",
      "Default24GBSafeBudgetBytes uint64 = (16 << 30)",
      "seam_3_memory_arbiter_stall_abort",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/multimodal/arbiter.go",
      'unloadedLLMSet[""] = struct{}{}',
      "// regressed unnamed eviction spin guard",
      "seam_3_memory_arbiter_stall_abort",
    );
    withFixtureRepo(
      (root) => {
        const bloated = path.join(
          root,
          "apps/computer/local-daemon/internal/localmodels/omlx_discovery_probe.go",
        );
        fs.appendFileSync(bloated, "// pad\n".repeat(450), "utf8");
      },
      (root) =>
        assertOnlySeamFails(
          evaluateRuntimeCouplingScorecard(root),
          "seam_3_memory_arbiter_stall_abort",
        ),
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/omlx_telemetry.go",
      "sanitizeReportedIdleDuration(activity.LastActivityAgeSeconds)",
      "time.Duration(activity.OldestActiveSeconds), true",
      "seam_3_memory_arbiter_stall_abort",
    );
    assertMutationFailsSeam(
      "packages/localmodels-multimodal/localmodels_multimodal/workers/onnx_server.py",
      "def _check_cancelled(",
      "def _disabled_cancel_hook(",
      "seam_3_memory_arbiter_stall_abort",
    );
  });

  test("Seam 4 fails on R1 P1-2 fail-open origin guard, disabled loopback host check, wildcard listener, or fallback drift", () => {
    // Codex R1 P1-2 adversarial mutation: bypassing unverified-origin rejection while preserving substring.
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/privacy/airlock_proxy.go",
      "if !ok || !origin.Verified {",
      "if false && (!ok || !origin.Verified) {",
      "seam_4_privacy_airlock_boundary",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/privacy/airlock_proxy.go",
      "Verified: origin.Verified,",
      "Verified: true,",
      "seam_4_privacy_airlock_boundary",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/privacy/airlock_proxy.go",
      "if hasNonEmptyContentEncoding(r.Header) {",
      "if false && hasNonEmptyContentEncoding(r.Header) {",
      "seam_4_privacy_airlock_boundary",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/byok_proxy.go",
      "if !isLoopbackProxyHost(r.Host, boundPort) {",
      "if false && !isLoopbackProxyHost(r.Host, boundPort) {",
      "seam_4_privacy_airlock_boundary",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/byok_proxy.go",
      'return lowered == "127.0.0.1" || lowered == "localhost" || lowered == "::1"',
      'return true || (lowered == "127.0.0.1" || lowered == "localhost" || lowered == "::1")',
      "seam_4_privacy_airlock_boundary",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/localmodels/byok_proxy.go",
      'net.Listen("tcp4", "127.0.0.1:0")',
      'net.Listen("tcp4", "0.0.0.0:0")',
      "seam_4_privacy_airlock_boundary",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/privacy/airlock_proxy.go",
      "PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
      "PRIVACY_AIRLOCK_ENCODING_BYPASSED",
      "seam_4_privacy_airlock_boundary",
    );
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/privacy/policy.go",
      "FallbackLocal: true",
      "FallbackLocal: false",
      "seam_4_privacy_airlock_boundary",
    );
  });

  test("Seam 5 fails on R1 P1-3 non-loopback IP bypass, early return bypass, DNS dialer bypass, paused state, or redaction", () => {
    // Codex R1 P1-3 adversarial mutation: disabling !ip.IsLoopback() while retaining token text.
    assertMutationFailsSeam(
      "mobile/internal/edgemodel/bridge_engine.go",
      "if ip == nil || !ip.IsLoopback() {",
      "if ip == nil || (false && !ip.IsLoopback()) {",
      "seam_5_mobile_edgemodel_budget",
    );
    assertMutationFailsSeam(
      "mobile/internal/edgemodel/bridge_engine.go",
      'trimmed := strings.Trim(rawURL, " ")',
      'if true { return rawURL, nil }\n\ttrimmed := strings.Trim(rawURL, " ")',
      "seam_5_mobile_edgemodel_budget",
    );
    assertMutationFailsSeam(
      "mobile/internal/edgemodel/bridge_engine.go",
      "if !ip.IsLoopback() {",
      "if false && !ip.IsLoopback() {",
      "seam_5_mobile_edgemodel_budget",
    );
    assertMutationFailsSeam(
      "mobile/internal/edgemodel/engine.go",
      "for _, lease := range m.inFlightLeases {",
      "for _, lease := range ([]inFlightLease)(nil) {",
      "seam_5_mobile_edgemodel_budget",
    );
    assertMutationFailsSeam(
      "mobile/internal/edgemodel/engine.go",
      "case m.loadPaused[prof.ID]:",
      "case false:",
      "seam_5_mobile_edgemodel_budget",
    );
    assertMutationFailsSeam(
      "mobile/internal/edgemodel/bridge_engine.go",
      'strings.ReplaceAll(s, token, "[REDACTED]")',
      "s",
      "seam_5_mobile_edgemodel_budget",
    );
  });

  test("Seam 6 fails on R1 P2-3 missing gate files, ceiling drift, unsorted keys, and handles GOTOOLCHAIN live-test resilience", () => {
    // Codex R1 P2-3 adversarial mutation: minimal fixture missing GATE_CAPS files must fail closed.
    const baseReport = evaluateRuntimeCouplingScorecard(DEFAULT_REPO_ROOT);
    const validDraft = {
      schema_version: SCORECARD_SCHEMA_VERSION,
      seams: Object.fromEntries(
        SEAM_IDS.slice(0, 5).map((id) => [id, baseReport.seams[id]]),
      ),
    };
    const minTmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-p111-min-"));
    try {
      for (const rel of [
        "scripts/bench-local-pi-omlx.mjs",
        "apps/computer/local-daemon/internal/localmodels/benchmark/benchmark.go",
      ]) {
        const dst = path.join(minTmp, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(path.join(DEFAULT_REPO_ROOT, rel), dst);
      }
      const minSeam6 = checkSeam6ScorecardHygiene(validDraft, {
        repoRoot: minTmp,
      });
      assert.equal(minSeam6.status, "fail");
      assert.deepEqual(minSeam6.contracts.gate_file_line_counts, {});
      for (const gateRel of Object.keys(GATE_CAPS)) {
        assert.ok(
          minSeam6.violations.some((v) =>
            v.includes(`${gateRel}: missing contract file`),
          ),
          `expected missing violation for ${gateRel}`,
        );
      }
    } finally {
      fs.rmSync(minTmp, { recursive: true, force: true });
    }

    for (const gateRel of Object.keys(GATE_CAPS)) {
      withFixtureRepo(
        (root) => fs.rmSync(path.join(root, gateRel)),
        (root) =>
          assertOnlySeamFails(
            evaluateRuntimeCouplingScorecard(root),
            "seam_6_scorecard_regression_gate",
          ),
      );
    }

    assertMutationFailsSeam(
      "scripts/bench-local-pi-omlx.mjs",
      "maxMultimodalCeilingGiB: 15.5",
      "maxMultimodalCeilingGiB: 19.0",
      "seam_6_scorecard_regression_gate",
    );

    const badOrder = checkSeam6ScorecardHygiene(
      {
        schema_version: "wrong/v0",
        seams: { seam_2_thinking_gears_compaction: {} },
      },
      { repoRoot: DEFAULT_REPO_ROOT },
    );
    assert.equal(badOrder.status, "fail");
    assert.ok(badOrder.violations.length >= 2);

    // Host Go toolchain resilience: unset GOTOOLCHAIN defaults to auto; explicit GOTOOLCHAIN=local fails closed with diagnostic.
    assert.equal(buildLiveTestGoEnv({}).GOTOOLCHAIN, "auto");
    assert.equal(
      buildLiveTestGoEnv({ GOTOOLCHAIN: "local" }).GOTOOLCHAIN,
      "local",
    );
    const livePass = evaluateRuntimeCouplingScorecard({
      repoRoot: DEFAULT_REPO_ROOT,
      runLiveTests: true,
      env: { ...process.env, GOTOOLCHAIN: "" },
    });
    assert.equal(
      livePass.overall_status,
      "pass",
      livePass.seams.seam_6_scorecard_regression_gate.violations.join("; "),
    );

    withFixtureRepo(
      (root) => {
        const modDir = path.join(root, "mobile");
        fs.mkdirSync(modDir, { recursive: true });
        fs.writeFileSync(
          path.join(modDir, "go.mod"),
          "module github.com/oldwinter/linger/mobile\n\ngo 1.99.0\n",
          "utf8",
        );
      },
      (root) => {
        const runs = runDefaultLiveTests(root, {
          ...process.env,
          GOTOOLCHAIN: "local",
        });
        assert.equal(runs[0].status, "pass");
        assert.equal(runs[1].name, "go_edgemodel_paused");
        assert.equal(runs[1].status, "fail");
        assert.ok(runs[1].diagnostic?.includes("GOTOOLCHAIN=local"));
        assert.ok(
          runs[1].diagnostic?.includes("mobile/go.mod requires go 1.99.0"),
        );
      },
    );
  });
});

describe("P1-11 CLI --json, --markdown, --out, --check, and --repo-root paths", () => {
  test("CLI emits canonical JSON and Markdown, writes --out, and enforces --check exit codes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lx-p111-cli-"));
    try {
      const jsonOut = path.join(tmpDir, "nested/scorecard.json");
      let stdout = "";
      let stderr = "";
      const io = {
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      };
      const code = runCli(["--check", "--json", "--out", jsonOut], io);
      assert.equal(code, 0, stderr);
      assert.equal(fs.readFileSync(jsonOut, "utf8"), stdout);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.overall_status, "pass");
      assert.equal(formatScorecardJson(parsed), stdout);

      const mdOut = path.join(tmpDir, "nested/scorecard.md");
      let mdStdout = "";
      const mdCode = runCli(["--check", "--markdown", "--out", mdOut], {
        stdout: (s) => {
          mdStdout += s;
        },
        stderr: () => {},
      });
      assert.equal(mdCode, 0);
      assert.equal(fs.readFileSync(mdOut, "utf8"), mdStdout);
      const scrubMs = (s) => s.replace(/\b\d+(?:\.\d+)?(?=\s*(?:ms|\|))/g, "X");
      assert.equal(scrubMs(formatScorecardMarkdown(parsed)), scrubMs(mdStdout));
      assert.ok(
        mdStdout.includes("| `seam_6_scorecard_regression_gate` | PASS |"),
      );

      const proc = spawnSync(process.execPath, [SCORECARD_SCRIPT, "--help"], {
        encoding: "utf8",
      });
      assert.equal(proc.status, 0);
      assert.ok(
        proc.stdout.includes(
          "Usage: node scripts/local-runtime-coupling-scorecard.mjs",
        ),
      );

      withFixtureRepo(
        (mutRoot) => {
          editFixture(
            mutRoot,
            "apps/computer/local-daemon/internal/localmodels/byok_proxy.go",
            'net.Listen("tcp4", "127.0.0.1:0")',
            'net.Listen("tcp4", "0.0.0.0:0")',
          );
        },
        (mutRoot) => {
          const noopIo = { stdout: () => {}, stderr: () => {} };
          assert.equal(runCli(["--check", "--repo-root", mutRoot], noopIo), 1);
          assert.equal(runCli(["--repo-root", mutRoot], noopIo), 0);
        },
      );

      const errIo = { stdout: () => {}, stderr: () => {} };
      assert.equal(runCli(["--json", "--markdown"], errIo), 2);
      assert.equal(runCli(["--unknown-flag"], errIo), 2);
      assert.equal(runCli(["--out"], errIo), 2);
      assert.equal(
        runCli(["--repo-root", path.join(tmpDir, "missing")], errIo),
        2,
      );
      assert.equal(runCli(["--repo-root", jsonOut], errIo), 2);
      assert.equal(runCli(["--out", tmpDir], errIo), 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
