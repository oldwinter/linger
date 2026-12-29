import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, test } from "node:test";

import {
  DEFAULT_REPO_ROOT,
  SAFE_24GIB_CEILING_BYTES,
  SCORECARD_SCHEMA_VERSION,
  SEAM_IDS,
  checkSeam6ScorecardHygiene,
  countLines,
  evaluateRuntimeCouplingScorecard,
  extractFunctionBody,
  formatScorecardJson,
  formatScorecardMarkdown,
  isStrictAscii,
  parseGoUintExpr,
  runCli,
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
  });

  test("parser helpers handle Go raw backtick backslashes and 64-bit shifts", () => {
    const goSample = [
      "// comment with <!-- LINGER_STATIC_PREFIX_END -->",
      'func Demo(dir string) string { if dir == `~\\` { return "{ok}" }; return "" }',
    ].join("\n");
    const stripped = stripCStyleComments(goSample, "go");
    assert.equal(stripped.includes("LINGER_STATIC_PREFIX_END"), false);
    const body = extractFunctionBody(stripped, /\bfunc\s+Demo\s*\(/, "go");
    assert.ok(body?.includes('return "{ok}"'));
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

describe("P1-11 Negative Mutation Proofs Across All 6 Seams", () => {
  test("Seam 1 fails on leaked static prefix marker, return 0, nil stub, or poisoned prefixWarmed", () => {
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
  });

  test("Seam 2 fails on legacy 114,688 compaction cliff, bloated think-gears, or broken OMLXFamilyProfile", () => {
    assertMutationFailsSeam(
      "apps/computer/local-daemon/internal/provider/native/pi_compaction_settings.go",
      "piLocalSoftCompaction128KTrigger       = 32 * 1024",
      "piLocalSoftCompaction128KTrigger       = 114688",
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

  test("Seam 3 fails on uint64 budget overflow, >15.5 GiB ceiling, unnamed spin, stall, discovery G1, or ONNX abort", () => {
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

  test("Seam 4 fails on wildcard 0.0.0.0 BYOK listener or missing Airlock local-fallback / fail-closed guard", () => {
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

  test("Seam 5 fails on unreachable ModelStatePaused, missing lease accounting, or non-loopback/unredacted bridge", () => {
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
      "!ip.IsLoopback()",
      "false",
      "seam_5_mobile_edgemodel_budget",
    );
    assertMutationFailsSeam(
      "mobile/internal/edgemodel/bridge_engine.go",
      'strings.ReplaceAll(s, token, "[REDACTED]")',
      "s",
      "seam_5_mobile_edgemodel_budget",
    );
  });

  test("Seam 6 fails on 24 GiB benchmark ceiling drift, unsorted keys, or failed --run-live-tests hook", () => {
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

    const failedLive = evaluateRuntimeCouplingScorecard({
      repoRoot: DEFAULT_REPO_ROOT,
      runLiveTests: true,
      liveTestRunner: () => [
        {
          name: "synthetic_probe",
          status: "fail",
          exit_code: 1,
          duration_ms: 1,
        },
      ],
    });
    assertOnlySeamFails(failedLive, "seam_6_scorecard_regression_gate");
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
