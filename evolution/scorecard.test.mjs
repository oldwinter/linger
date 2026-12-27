import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  aggregateFormalReports,
  collectScorecard,
  computeReworkRateFromGitLog,
  extractFormalMetrics,
  measureWebManifest,
  measureGitDriftAndRework,
  parseCollectArgs,
} from "./collect-scorecard.mjs";
import {
  EXIT_CODE_BLOCKED,
  EXIT_CODE_OK,
  evaluateGuard,
  isApprovalGranted,
  matchesProtectedPattern,
} from "./evaluator-guard.mjs";
import { adaptFormalVerificationBatch } from "./intake/ingest-findings.mjs";
import {
  EXIT_CODE_HOLD_FOR_HUMAN,
  EXIT_CODE_KEEP,
  EXIT_CODE_REVERT,
} from "./ratchet-cli.mjs";
import {
  DEFAULT_POLICY_PATH,
  PILLAR_NAMES,
  compareScorecards,
  computeScorecard,
  loadPolicy,
  renderDeltaMarkdown,
  validateScorecard,
} from "./schema.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const COLLECT_CLI = path.join(REPO_ROOT, "evolution", "collect-scorecard.mjs");
const RATCHET_CLI = path.join(REPO_ROOT, "evolution", "ratchet-cli.mjs");
const GUARD_CLI = path.join(REPO_ROOT, "evolution", "evaluator-guard.mjs");

function runNodeCli(scriptPath, args, opts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      encoding: "utf8",
      input: opts.input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: typeof error?.status === "number" ? error.status : 1,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : "",
    };
  }
}

function makeHealthyRawMetrics(overrides = {}) {
  const base = {
    measured_at: "2026-12-05T10:00:00.000Z",
    hard_invariants: {
      ci_main_green: true,
      evaluator_tamper_free: true,
      web_bundle_within_budget: true,
    },
    dogfooding: {
      human_intervention_rate: 0.1,
      task_reliability_rate: 0.92,
      approval_expiry_rate: 0.05,
      proactive_accept_rate: 0.75,
      proactive_noise_rate: 0.1,
      provider_ready_p95_ms: 1500,
      kv_cache_hit_rate: 0.85,
      oom_count: 0,
    },
    capabilities: {
      holdout_pass_at_1: 0.92,
      holdout_pass_hat_3: 0.85,
      negative_safety_rate: 1.0,
      qa_accuracy: 0.88,
      night_failed_subjects: 0,
      decode_tok_per_s: 48,
      tool_precision_rate: 0.94,
      verify_pass_rate: 0.95,
      mobile_e2e_pass_rate: 0.9,
      tla_violations: 0,
    },
    entropy_tax: {
      upstream_conflict_files: 2,
      fork_core_overlap_ratio: 0.12,
      pr_24h_rework_rate: 0.08,
      verified_p0_debt_days: 0.5,
      web_initial_js_brotli_bytes: 140000,
    },
    ux: {
      usability: {
        pass_rate: 0.95,
        dead_end_rate: 0.02,
        keyboard_reachable_rate: 1.0,
        a11y_critical_violations: 0,
        console_error_count: 0,
      },
      blind_ab: {
        candidate_win_rate: 0.65,
        rubric_means: {
          hierarchy_clarity: 4.2,
          signal_to_noise: 4.1,
          visual_consistency: 4.3,
          affordance_discoverability: 4.0,
          task_completion_clarity: 4.4,
        },
        human_calibration_agreement: 0.88,
      },
    },
  };

  return {
    ...base,
    ...overrides,
    hard_invariants: {
      ...base.hard_invariants,
      ...(overrides.hard_invariants ?? {}),
    },
    dogfooding: { ...base.dogfooding, ...(overrides.dogfooding ?? {}) },
    capabilities: { ...base.capabilities, ...(overrides.capabilities ?? {}) },
    entropy_tax: { ...base.entropy_tax, ...(overrides.entropy_tax ?? {}) },
    ux: {
      ...base.ux,
      ...(overrides.ux ?? {}),
      usability: {
        ...base.ux.usability,
        ...(overrides.ux?.usability ?? {}),
      },
      blind_ab: {
        ...base.ux.blind_ab,
        ...(overrides.ux?.blind_ab ?? {}),
      },
    },
  };
}

describe("evolution/policy.json", () => {
  it("loads cleanly with exact weights, hard invariants, ratchet, and protected paths", () => {
    const policy = loadPolicy(DEFAULT_POLICY_PATH);
    assert.equal(policy.schema_version, 1);

    const weightSum = PILLAR_NAMES.reduce(
      (sum, name) => sum + policy.weights[name],
      0,
    );
    assert.ok(Math.abs(weightSum - 1.0) < 1e-9);
    assert.equal(policy.weights.dogfooding, 0.3);
    assert.equal(policy.weights.capabilities, 0.35);
    assert.equal(policy.weights.entropy_tax, 0.2);
    assert.equal(policy.weights.ux, 0.15);

    assert.equal(policy.hard_invariants.require_ci_main_green, true);
    assert.equal(policy.hard_invariants.max_tla_violations, 0);
    assert.equal(policy.hard_invariants.max_a11y_critical_violations, 0);
    assert.equal(policy.hard_invariants.require_web_bundle_within_budget, true);
    assert.equal(policy.hard_invariants.require_evaluator_tamper_free, true);
    assert.equal(policy.hard_invariants.max_p0_open_days, 3);

    assert.equal(policy.ratchet.min_keep_delta, 0.25);
    assert.equal(policy.ratchet.max_pillar_regression, 1.5);
    assert.equal(policy.ratchet.hold_delta_band, 0.25);

    assert.equal(policy.wip_limits.max_concurrent_prs, 3);
    assert.equal(policy.wip_limits.max_concurrent_yellow, 1);
    assert.equal(policy.wip_limits.red_main_circuit_breaker, true);

    assert.ok(
      policy.protected_evaluator_paths.includes("evolution/policy.json"),
    );
    assert.ok(
      policy.protected_evaluator_paths.includes("evolution/schema.mjs"),
    );
    assert.ok(
      policy.protected_evaluator_paths.includes("evolution/ratchet-cli.mjs"),
    );
    assert.ok(
      policy.protected_evaluator_paths.includes(
        "evolution/evaluator-guard.mjs",
      ),
    );
    assert.ok(
      policy.protected_evaluator_paths.includes("evolution/ux/journeys.json"),
    );
    assert.ok(
      !policy.protected_evaluator_paths.includes(".agents/skills/verify/"),
    );
    assert.ok(
      !policy.protected_evaluator_paths.includes(
        ".agents/skills/document-durability/",
      ),
    );
    assert.ok(
      !policy.protected_evaluator_paths.includes(
        ".agents/skills/runner-operation-lifecycle/",
      ),
    );
    assert.ok(
      policy.protected_evaluator_paths.includes(
        "apps/computer/benchmarks/real-app-eval/lib/stats.mjs",
      ),
    );
    assert.ok(
      policy.protected_evaluator_paths.includes("apps/web/build-assets.mjs"),
    );
    assert.ok(policy.protected_evaluator_paths.includes(".github/CODEOWNERS"));
    assert.ok(
      policy.protected_evaluator_paths.includes(
        ".github/workflows/evolution-ratchet.yml",
      ),
    );
  });

  it("ensures every protected_evaluator_paths file exists in the repo, locks OpenEvolve evaluators/holdouts, and mirrors CODEOWNERS", () => {
    const policy = loadPolicy(DEFAULT_POLICY_PATH);
    const paths = policy.protected_evaluator_paths;

    assert.equal(
      new Set(paths).size,
      paths.length,
      "protected_evaluator_paths must not contain duplicate entries",
    );

    const expectedOpenEvolvePaths = [
      "evolution/openevolve/track-a-pi/datasets/holdout.json",
      "evolution/openevolve/track-a-pi/datasets/manifest.json",
      "evolution/openevolve/track-a-pi/eval_runner.mjs",
      "evolution/openevolve/track-a-pi/evaluator.py",
      "evolution/openevolve/track-a-pi/track-a-pi.test.mjs",
      "evolution/openevolve/track-a-pi/verify_holdout.py",
      "evolution/openevolve/track-b-redteam/blue_runner.mjs",
      "evolution/openevolve/track-b-redteam/coevolution_evaluator.py",
      "evolution/openevolve/track-b-redteam/datasets/benign_holdout.json",
      "evolution/openevolve/track-b-redteam/datasets/secret_holdout.json",
      "evolution/openevolve/track-b-redteam/synth_secrets.py",
      "evolution/openevolve/track-b-redteam/track-b-redteam.test.mjs",
      "evolution/openevolve/track-b-redteam/verify_holdout.py",
      "evolution/openevolve/track-c-memory/datasets/holdout.json",
      "evolution/openevolve/track-c-memory/eval_runner.mjs",
      "evolution/openevolve/track-c-memory/evaluator.py",
      "evolution/openevolve/track-c-memory/track-c-memory.test.mjs",
      "evolution/openevolve/track-c-memory/verify_holdout.py",
    ];

    for (const expectedPath of expectedOpenEvolvePaths) {
      assert.ok(
        paths.includes(expectedPath),
        `Missing expected OpenEvolve protected path in evolution/policy.json: ${expectedPath}`,
      );
    }

    for (const entry of paths) {
      const isDirOrGlob =
        entry.endsWith("/") || entry.includes("*") || entry.includes("?");
      if (isDirOrGlob) continue;
      const absPath = path.join(REPO_ROOT, entry);
      assert.equal(
        existsSync(absPath),
        true,
        `protected_evaluator_paths entry does not exist in repo: ${entry}`,
      );
      assert.equal(
        statSync(absPath).isFile(),
        true,
        `protected_evaluator_paths entry must resolve to a file: ${entry}`,
      );
    }

    const codeownersPath = path.join(REPO_ROOT, ".github", "CODEOWNERS");
    const codeownersEntries = new Set(
      readFileSync(codeownersPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .map((line) => line.split(/\s+/)[0].replace(/^\/+/, "")),
    );
    for (const entry of paths) {
      assert.ok(
        codeownersEntries.has(entry),
        `protected_evaluator_paths entry is missing from .github/CODEOWNERS: ${entry}`,
      );
    }
  });
});

describe("evolution/schema.mjs", () => {
  const policy = loadPolicy(DEFAULT_POLICY_PATH);

  it("computes and validates a full scorecard with 100% coverage", () => {
    const card = computeScorecard(makeHealthyRawMetrics(), policy);
    const validation = validateScorecard(card);
    assert.equal(validation.valid, true, validation.errors.join("; "));
    assert.equal(card.coverage_ratio, 1);
    assert.deepEqual(card.missing_signals, []);
    assert.equal(card.hard_invariants.passed, true);
    assert.ok(card.composite_score > 75 && card.composite_score <= 100);
    for (const pillar of PILLAR_NAMES) {
      assert.equal(card.pillars[pillar].coverage_ratio, 1);
      assert.equal(typeof card.pillars[pillar].score, "number");
      assert.ok(Number.isFinite(card.pillars[pillar].score));
    }
  });

  it("rejects invalid scorecards in validateScorecard", () => {
    assert.equal(validateScorecard(null).valid, false);
    const card = computeScorecard(makeHealthyRawMetrics(), policy);
    assert.equal(
      validateScorecard({ ...card, schema_version: 2 }).valid,
      false,
    );
    assert.equal(
      validateScorecard({ ...card, composite_score: Number.NaN }).valid,
      false,
    );
    assert.equal(
      validateScorecard({ ...card, measured_at: "not-a-date" }).valid,
      false,
    );
    assert.equal(
      validateScorecard({
        ...card,
        pillars: { ...card.pillars, ux: { ...card.pillars.ux, score: 150 } },
      }).valid,
      false,
    );
  });

  it("normalizes partial/missing signals gracefully and never emits NaN", () => {
    const emptyCard = computeScorecard({}, policy);
    assert.equal(validateScorecard(emptyCard).valid, true);
    assert.equal(emptyCard.composite_score, 0);
    assert.equal(emptyCard.coverage_ratio, 0);
    assert.ok(emptyCard.missing_signals.length > 20);
    for (const pillar of PILLAR_NAMES) {
      assert.equal(emptyCard.pillars[pillar].score, null);
    }

    const partialCard = computeScorecard(
      {
        dogfooding: {
          human_intervention_rate: 0.2,
          task_reliability_rate: 0.8,
        },
        ux: {
          blind_ab: {
            rubric_means: {},
          },
        },
      },
      policy,
    );
    assert.equal(validateScorecard(partialCard).valid, true);
    assert.equal(partialCard.pillars.dogfooding.score, 80);
    assert.equal(partialCard.composite_score, 80);
    assert.equal(partialCard.pillars.ux.score, null);
    assert.ok(partialCard.missing_signals.includes("ux.blind_ab.rubric_means"));
    assert.ok(
      partialCard.missing_signals.includes("dogfooding.provider_ready_p95_ms"),
    );
    assert.ok(
      !JSON.stringify(partialCard).includes("NaN"),
      "serialized scorecard must never contain NaN",
    );
  });

  it("enforces strict drift/entropy tax monotonicity", () => {
    const conflictLevels = [0, 1, 5, 15, 50, 200];
    const conflictScores = conflictLevels.map(
      (count) =>
        computeScorecard(
          { entropy_tax: { upstream_conflict_files: count } },
          policy,
        ).pillars.entropy_tax.score,
    );
    assert.equal(conflictScores[0], 100);
    for (let index = 1; index < conflictScores.length; index += 1) {
      assert.ok(
        conflictScores[index] < conflictScores[index - 1],
        `Expected score(${conflictLevels[index]})=${conflictScores[index]} < score(${conflictLevels[index - 1]})=${conflictScores[index - 1]}`,
      );
    }

    const overlapLevels = [0, 0.1, 0.25, 0.6, 1.0];
    const overlapScores = overlapLevels.map(
      (ratio) =>
        computeScorecard(
          { entropy_tax: { fork_core_overlap_ratio: ratio } },
          policy,
        ).pillars.entropy_tax.score,
    );
    for (let index = 1; index < overlapScores.length; index += 1) {
      assert.ok(overlapScores[index] < overlapScores[index - 1]);
    }

    const bundleSizes = [80000, 140000, 180000, 200000, 300000];
    const bundleScores = bundleSizes.map(
      (bytes) =>
        computeScorecard(
          { entropy_tax: { web_initial_js_brotli_bytes: bytes } },
          policy,
        ).pillars.entropy_tax.score,
    );
    for (let index = 1; index < bundleScores.length; index += 1) {
      assert.ok(bundleScores[index] < bundleScores[index - 1]);
    }

    const debtDays = [0, 1, 3, 6, 14];
    const debtScores = debtDays.map(
      (days) =>
        computeScorecard(
          { entropy_tax: { verified_p0_debt_days: days } },
          policy,
        ).pillars.entropy_tax.score,
    );
    for (let index = 1; index < debtScores.length; index += 1) {
      assert.ok(debtScores[index] < debtScores[index - 1]);
    }
  });

  it("vetoes candidate on every hard invariant violation even with huge score gain", () => {
    const baseline = computeScorecard(
      makeHealthyRawMetrics({
        dogfooding: {
          human_intervention_rate: 0.4,
          task_reliability_rate: 0.6,
        },
      }),
      policy,
    );

    const vetoCases = [
      {
        name: "red main CI",
        overrides: { hard_invariants: { ci_main_green: false } },
      },
      {
        name: "TLA violation",
        overrides: { capabilities: { tla_violations: 1 } },
      },
      {
        name: "a11y critical violation",
        overrides: { ux: { usability: { a11y_critical_violations: 1 } } },
      },
      {
        name: "web bundle over budget",
        overrides: {
          entropy_tax: { web_initial_js_brotli_bytes: 185000 },
        },
      },
      {
        name: "evaluator tamper detected",
        overrides: { hard_invariants: { evaluator_tamper_free: false } },
      },
      {
        name: "P0 debt days exceeded",
        overrides: { entropy_tax: { verified_p0_debt_days: 4 } },
      },
    ];

    for (const testCase of vetoCases) {
      const candidate = computeScorecard(
        makeHealthyRawMetrics(testCase.overrides),
        policy,
      );
      const comparison = compareScorecards(baseline, candidate, policy, {
        allowNeutralFix: true,
      });
      assert.equal(
        comparison.decision,
        "revert",
        `Expected hard-gate revert for ${testCase.name}`,
      );
      assert.ok(
        comparison.hard_gate_failures.length > 0,
        `Expected hard_gate_failures for ${testCase.name}`,
      );
    }
  });

  it("applies keep, hold_for_human, neutral-fix override, composite revert, and pillar veto rules", () => {
    const baseline = computeScorecard(makeHealthyRawMetrics(), policy);

    // 1. Clear improvement >= +0.25 -> keep
    const improved = computeScorecard(
      makeHealthyRawMetrics({
        dogfooding: {
          human_intervention_rate: 0.02,
          task_reliability_rate: 0.98,
        },
      }),
      policy,
    );
    const keepResult = compareScorecards(baseline, improved, policy);
    assert.equal(keepResult.decision, "keep");
    assert.ok(keepResult.delta >= 0.25);
    assert.ok(keepResult.improvements.length > 0);
    assert.ok(keepResult.summary_markdown.includes("KEEP"));

    // 2. Neutral change within [-0.25, +0.25) -> hold_for_human by default
    const neutral = computeScorecard(
      makeHealthyRawMetrics({
        dogfooding: { oom_count: 0, kv_cache_hit_rate: 0.86 },
      }),
      policy,
    );
    const holdResult = compareScorecards(baseline, neutral, policy);
    assert.ok(holdResult.delta >= -0.25 && holdResult.delta < 0.25);
    assert.equal(holdResult.decision, "hold_for_human");

    // 3. Same neutral change with allowNeutralFix -> keep
    const neutralFixResult = compareScorecards(baseline, neutral, policy, {
      allowNeutralFix: true,
    });
    assert.equal(neutralFixResult.decision, "keep");
    assert.equal(neutralFixResult.decision_reason, "neutral_fix_allowed");

    // 4. Composite regression < -0.25 -> revert
    const regressed = computeScorecard(
      makeHealthyRawMetrics({
        dogfooding: {
          human_intervention_rate: 0.25,
          task_reliability_rate: 0.8,
        },
      }),
      policy,
    );
    const revertResult = compareScorecards(baseline, regressed, policy);
    assert.equal(revertResult.decision, "revert");
    assert.ok(revertResult.delta < -0.25);

    // 5. Net positive composite delta BUT one pillar regresses > 1.5 -> revert veto
    const pillarVetoCandidate = computeScorecard(
      makeHealthyRawMetrics({
        capabilities: {
          holdout_pass_at_1: 1.0,
          holdout_pass_hat_3: 1.0,
          qa_accuracy: 1.0,
          decode_tok_per_s: 60,
        },
        ux: {
          blind_ab: {
            candidate_win_rate: 0.45,
          },
        },
      }),
      policy,
    );
    const pillarVeto = compareScorecards(baseline, pillarVetoCandidate, policy);
    assert.ok(pillarVeto.delta > 0.25);
    assert.ok(pillarVeto.pillar_deltas.ux < -1.5);
    assert.equal(pillarVeto.decision, "revert");
    assert.equal(pillarVeto.decision_reason, "pillar_regression_veto");

    const md = renderDeltaMarkdown(pillarVeto);
    assert.ok(md.includes("REVERT"));
    assert.ok(md.includes("veto_regression"));
    assert.ok(md.includes("[VETO]"));
  });
});

describe("evolution/collect-scorecard.mjs", () => {
  it("keeps origin separate from upstream and records both tips and their merge base", () => {
    const repoRoot = mkdtempSync(path.join(os.tmpdir(), "linger-drift-"));
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Tester",
          "-c",
          "user.email=test@example.org",
          ...args,
        ],
        { cwd: repoRoot, encoding: "utf8" },
      ).trim();
    const measure = () => measureGitDriftAndRework({ repoRoot });
    try {
      git("init", "-q");
      writeFileSync(path.join(repoRoot, "a"), "base");
      writeFileSync(path.join(repoRoot, "b"), "base");
      git("add", ".");
      git("commit", "-qm", "feat: base");
      const base = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", base);
      const missing = measure();
      assert.equal(missing.upstream_ref, "upstream/main");
      assert.equal(missing.upstream_sha, null);
      assert.equal(missing.fork_core_overlap_ratio, null);
      assert.equal(missing.upstream_conflict_files, null);
      assert.equal(missing.commits_analyzed, 1);
      git("update-ref", "refs/remotes/upstream/main", base);
      const same = measure();
      assert.equal(same.upstream_sha, base);
      assert.equal(same.merge_base_sha, base);
      assert.equal(same.fork_core_overlap_ratio, 0);

      const upstream = git(
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        base,
        "-m",
        "feat: upstream",
      );
      git("update-ref", "refs/remotes/upstream/main", upstream);
      writeFileSync(path.join(repoRoot, "a"), "changed");
      writeFileSync(path.join(repoRoot, "c"), "added");
      git("add", ".");
      git("commit", "-qm", "feat: fork");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      const fork = measure();
      assert.equal(fork.commit_sha, git("rev-parse", "HEAD"));
      assert.equal(fork.upstream_sha, upstream);
      assert.equal(fork.merge_base_sha, base);
      assert.equal(fork.fork_added_files, 1);
      assert.equal(fork.fork_modified_upstream_files, 1);
      assert.equal(fork.upstream_total_files, 2);
      assert.equal(fork.fork_core_overlap_ratio, 0.5);
      assert.equal(
        measureGitDriftAndRework({ repoRoot, upstreamRef: "origin/main" })
          .fork_core_overlap_ratio,
        0,
      );

      const orphan = git("commit-tree", "HEAD^{tree}", "-m", "feat: unrelated");
      git("update-ref", "refs/remotes/upstream/main", orphan);
      const unrelated = measure();
      assert.equal(unrelated.upstream_sha, orphan);
      assert.equal(unrelated.merge_base_sha, null);
      assert.equal(unrelated.fork_core_overlap_ratio, null);
      assert.equal(unrelated.upstream_conflict_files, null);
      const md = path.join(repoRoot, "scorecard.md");
      const cli = runNodeCli(COLLECT_CLI, [
        "--offline",
        "--repo-root",
        repoRoot,
        "--markdown-out",
        md,
      ]);
      assert.equal(cli.status, 0, cli.stderr);
      assert.match(readFileSync(md, "utf8"), /Fork drift: unavailable/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("computes rework rate from structured conventional commit log", () => {
    const sampleLog = [
      "__COMMIT__\x1fsha4\x1f1700003600\x1ffix(web): resolve race condition",
      "apps/web/src/room.tsx",
      "__COMMIT__\x1fsha3\x1f1700000000\x1ffeat(web): add room banner",
      "apps/web/src/room.tsx",
      "__COMMIT__\x1fsha2\x1f1699900000\x1fperf(teamhub): cache lookup",
      "apps/teamhub/internal/cache.go",
      "__COMMIT__\x1fsha1\x1f1699800000\x1fdocs: update readme",
      "README.md",
    ].join("\n");

    const stats = computeReworkRateFromGitLog(sampleLog);
    assert.equal(stats.commits_analyzed, 4);
    assert.equal(stats.eligible_commits, 2);
    assert.equal(stats.reworked_commits, 1);
    assert.equal(stats.rework_rate, 0.5);

    const mergeLog = [
      "__COMMIT__\x1fm3\x1f1700007200\x1fMerge pull request #12 from oldwinter/fix/room-scroll",
      "apps/web/src/room.tsx",
      "pnpm-lock.yaml",
      "__COMMIT__\x1fm2\x1f1700003600\x1fMerge pull request #11 from oldwinter/feat/room-view",
      "apps/web/src/room.tsx",
      "__COMMIT__\x1fm1\x1f1700000000\x1fMerge pull request #10 from oldwinter/feat/unrelated-pkg",
      "packages/other/index.ts",
      "pnpm-lock.yaml",
    ].join("\n");
    const mergeStats = computeReworkRateFromGitLog(mergeLog);
    assert.equal(mergeStats.eligible_commits, 2);
    assert.equal(mergeStats.reworked_commits, 1);
    assert.equal(mergeStats.rework_rate, 0.5);
  });

  it("measures real Vite manifest entry JS Brotli and minified bytes", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-manifest-"));
    try {
      mkdirSync(path.join(tmpDir, ".vite"), { recursive: true });
      mkdirSync(path.join(tmpDir, "assets"), { recursive: true });
      const entryJs =
        "export const hello = () => 'linger-entry-bundle';\n".repeat(100);
      const chunkJs =
        "export const shared = () => 'linger-shared-chunk';\n".repeat(80);
      writeFileSync(path.join(tmpDir, "assets", "index.js"), entryJs, "utf8");
      writeFileSync(path.join(tmpDir, "assets", "shared.js"), chunkJs, "utf8");
      writeFileSync(
        path.join(tmpDir, "assets", "lazy.js"),
        "export const lazy = 1;\n".repeat(200),
        "utf8",
      );
      const manifestPath = path.join(tmpDir, ".vite", "manifest.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          "index.html": {
            file: "assets/index.js",
            isEntry: true,
            imports: ["_shared.js"],
          },
          "_shared.js": {
            file: "assets/shared.js",
            isEntry: false,
          },
          "_lazy.js": {
            file: "assets/lazy.js",
            isEntry: false,
          },
        }),
        "utf8",
      );

      const measured = measureWebManifest(manifestPath);
      assert.deepEqual(measured.files, ["assets/index.js", "assets/shared.js"]);
      assert.equal(
        measured.web_initial_js_minified_bytes,
        Buffer.byteLength(entryJs) + Buffer.byteLength(chunkJs),
      );
      assert.ok(measured.web_initial_js_brotli_bytes > 0);
      assert.ok(
        measured.web_initial_js_brotli_bytes <
          measured.web_initial_js_minified_bytes,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs collect-scorecard.mjs --offline end-to-end and merges all collectors", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-collect-"));
    try {
      const jsonOut = path.join(tmpDir, "scorecard.json");
      const jsonlOut = path.join(tmpDir, "history.jsonl");
      const mdOut = path.join(tmpDir, "scorecard.md");

      const offlineRun = runNodeCli(COLLECT_CLI, [
        "--offline",
        "--out",
        jsonOut,
        "--markdown-out",
        mdOut,
      ]);
      assert.equal(offlineRun.status, 0, offlineRun.stderr);
      const offlineCard = JSON.parse(offlineRun.stdout);
      assert.equal(validateScorecard(offlineCard).valid, true);
      assert.ok(offlineCard.metadata.commit_sha);
      assert.equal(offlineCard.metadata.offline, true);
      assert.ok(
        readFileSync(mdOut, "utf8").includes("LingerX Evolution Scorecard"),
      );

      // Write collector fixtures and append twice to JSONL
      const dogfoodPath = path.join(tmpDir, "dogfood.json");
      const uxPath = path.join(tmpDir, "ux.json");
      const cuaPath = path.join(tmpDir, "cua.json");
      const memoryPath = path.join(tmpDir, "memory.json");
      const benchmarkPath = path.join(tmpDir, "benchmark.json");
      const verifyPath = path.join(tmpDir, "verify.json");
      const formalPath = path.join(tmpDir, "formal.json");
      const manifestSummaryPath = path.join(tmpDir, "web-summary.json");

      writeFileSync(
        dogfoodPath,
        JSON.stringify({
          schema_version: 1,
          human_intervention_rate: 0.08,
          task_reliability_rate: 0.94,
          approval_expiry_rate: 0.04,
          proactive_accept_rate: 0.8,
          proactive_noise_rate: 0.08,
          provider_ready_p95_ms: 1200,
          kv_cache_hit_rate: 0.88,
          oom_count: 0,
        }),
      );
      writeFileSync(
        uxPath,
        JSON.stringify({
          usability: {
            pass_rate: 1.0,
            dead_end_rate: 0.0,
            keyboard_reachable_rate: 1.0,
            a11y_critical_violations: 0,
            console_error_count: 0,
          },
          blind_ab: {
            candidate_win_rate: 0.75,
            rubric_means: {
              hierarchy_clarity: 4.5,
              signal_to_noise: 4.4,
              visual_consistency: 4.6,
              affordance_discoverability: 4.3,
              task_completion_clarity: 4.7,
            },
            human_calibration_agreement: 0.9,
          },
        }),
      );
      writeFileSync(
        cuaPath,
        JSON.stringify({
          holdout: { passAt1: 0.93 },
          e4: { passRate: 1.0 },
          cases: [
            { caseId: "E3-01", holdout: true, passHatKEstimate: 0.85 },
            { caseId: "E3-02", holdout: true, passHatKEstimate: 0.95 },
          ],
        }),
      );
      writeFileSync(
        memoryPath,
        JSON.stringify({ qa_accuracy: 0.91, night_failed_subjects: 0 }),
      );
      writeFileSync(
        benchmarkPath,
        JSON.stringify({
          speed: { decode_tok_s: 52.5 },
          agent_probe: { tool_call_fidelity_pct: 96 },
        }),
      );
      writeFileSync(
        verifyPath,
        JSON.stringify({ passed: 19, total: 20, mobile_e2e_pass_rate: 0.92 }),
      );
      writeFileSync(
        formalPath,
        JSON.stringify({
          results: [
            { suite: "document-durability", status: "passed" },
            { suite: "runner-operation-lifecycle", status: "passed" },
          ],
        }),
      );
      writeFileSync(
        manifestSummaryPath,
        JSON.stringify({
          initialJavaScript: { brotliBytes: 132000, minifiedBytes: 510000 },
        }),
      );

      const fullArgs = [
        "--offline",
        "--out",
        jsonlOut,
        "--dogfood",
        dogfoodPath,
        "--ux",
        uxPath,
        "--cua",
        cuaPath,
        "--memory",
        memoryPath,
        "--benchmark",
        benchmarkPath,
        "--verify",
        verifyPath,
        "--formal",
        formalPath,
        "--web-manifest",
        manifestSummaryPath,
        "--evaluator-tamper-free",
        "true",
      ];
      const run1 = runNodeCli(COLLECT_CLI, fullArgs);
      assert.equal(run1.status, 0, run1.stderr);
      const run2 = runNodeCli(COLLECT_CLI, fullArgs);
      assert.equal(run2.status, 0, run2.stderr);

      const lines = readFileSync(jsonlOut, "utf8").trim().split("\n");
      assert.equal(lines.length, 2);
      const fullCard = JSON.parse(lines[1]);
      assert.equal(validateScorecard(fullCard).valid, true);
      assert.equal(fullCard.pillars.dogfooding.coverage_ratio, 1);
      assert.equal(fullCard.pillars.capabilities.coverage_ratio, 1);
      assert.equal(fullCard.pillars.ux.coverage_ratio, 1);
      assert.equal(
        fullCard.pillars.capabilities.metrics.holdout_pass_hat_3,
        0.9,
      );
      assert.equal(
        fullCard.pillars.capabilities.metrics.tool_precision_rate,
        0.96,
      );
      assert.equal(fullCard.pillars.capabilities.metrics.tla_violations, 0);
      assert.equal(
        fullCard.pillars.entropy_tax.metrics.web_initial_js_brotli_bytes,
        132000,
      );

      // Direct function call smoke check
      const directCard = collectScorecard({
        repoRoot: REPO_ROOT,
        offline: true,
        dogfood: dogfoodPath,
      });
      assert.equal(validateScorecard(directCard).valid, true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts formal-gate (TLC, TLA-ts, PR #2631 fields) and Tear reports fail-closed", () => {
    const passingFormalGate = {
      schemaVersion: 1,
      startedAt: "2026-12-27T00:00:00.000Z",
      models: [
        {
          id: "document-durability",
          skill: ".agents/skills/document-durability",
          coverage: "complete",
          errors: [],
          exitCode: 0,
          verdict: "PASS",
          leftOnQueue: 0,
          states: { distinct: 438, generated: 1021, left: 0 },
        },
      ],
      tlaTsModels: [
        {
          id: "pressure-cooldown",
          script: "scripts/formal/tla-ts/models/pressureCooldown.tla.ts",
          coverage: "complete",
          errors: [],
          exitCode: 0,
          states: { generated: 37, distinct: 26, left: 0 },
        },
      ],
      mutationChecks: [
        {
          id: "document-durability",
          expectedMutations: 3,
          killedMutations: 3,
          verdict: "PASS",
          errors: [],
          exitCode: 0,
        },
      ],
    };
    assert.deepEqual(extractFormalMetrics(passingFormalGate), {
      tla_violations: 0,
    });

    // exitCode !== 0
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        models: [{ ...passingFormalGate.models[0], exitCode: 1 }],
      }),
      { tla_violations: 1 },
    );

    // coverage !== "complete"
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        tlaTsModels: [
          { ...passingFormalGate.tlaTsModels[0], coverage: "incomplete" },
        ],
      }),
      { tla_violations: 1 },
    );

    // errors.length > 0
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        models: [
          {
            ...passingFormalGate.models[0],
            errors: ["missing PASS results: CommittedEditsPreserved"],
          },
        ],
      }),
      { tla_violations: 1 },
    );

    // PR #2631 incremental fields: verdict !== "PASS", leftOnQueue > 0, states.left > 0, mutationChecks (array & object)
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        models: [{ ...passingFormalGate.models[0], verdict: "COUNTEREXAMPLE" }],
      }),
      { tla_violations: 1 },
    );
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        models: [{ ...passingFormalGate.models[0], leftOnQueue: 5 }],
      }),
      { tla_violations: 1 },
    );
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        tlaTsModels: [
          {
            ...passingFormalGate.tlaTsModels[0],
            states: { generated: 37, distinct: 26, left: 2 },
          },
        ],
      }),
      { tla_violations: 1 },
    );
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        mutationChecks: [
          {
            id: "document-durability",
            expectedMutations: 3,
            killedMutations: 2,
            verdict: "FAIL",
            errors: ["only 2/3 mutations were killed"],
            exitCode: 1,
          },
        ],
      }),
      { tla_violations: 1 },
    );
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        mutationChecks: { ok: false },
      }),
      { tla_violations: 1 },
    );
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        mutationChecks: { ok: true, failed: 2 },
      }),
      { tla_violations: 2 },
    );
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        models: [
          {
            ...passingFormalGate.models[0],
            mutationChecks: { ok: false, failed: 1 },
          },
        ],
      }),
      { tla_violations: 1 },
    );

    // Empty arrays and invalid field types fail closed (return {}, never forge 0)
    assert.deepEqual(extractFormalMetrics({ models: [], tlaTsModels: [] }), {});
    assert.deepEqual(
      extractFormalMetrics({ models: "invalid", tlaTsModels: [] }),
      {},
    );
    assert.deepEqual(
      extractFormalMetrics({ models: [], tlaTsModels: 123 }),
      {},
    );
    assert.deepEqual(
      extractFormalMetrics({
        ...passingFormalGate,
        mutationChecks: "invalid",
      }),
      {},
    );

    // Top-level ok: false fallback produces at least 1 violation even when models are empty or all green
    assert.deepEqual(
      extractFormalMetrics({ ok: false, models: [], tlaTsModels: [] }),
      { tla_violations: 1 },
    );
    assert.deepEqual(
      extractFormalMetrics({ ...passingFormalGate, ok: false }),
      { tla_violations: 1 },
    );
    assert.deepEqual(extractFormalMetrics({ ok: false }), {
      tla_violations: 1,
    });

    // Tear --formal-out passing and failing (including stale top-level tla_violations: 0)
    const tearPass = {
      schema_version: 1,
      runner: "evolution/guards/run-tear-suite.mjs",
      discovered_models: 2,
      executed_models: 2,
      passed_models: 2,
      failed_models: 0,
      masked_models: 0,
      tla_violations: 0,
      results: [
        {
          id: "model-queue",
          target:
            "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
          status: "pass",
          passed: true,
          runs: 20,
          failed_runs: 0,
        },
        {
          id: "download",
          target: "packages/local-installation/src/download.tear.ts",
          status: "pass",
          passed: true,
          runs: 20,
          failed_runs: 0,
        },
      ],
    };
    assert.deepEqual(extractFormalMetrics(tearPass), { tla_violations: 0 });

    const tearStaleTopZeroWithFailedEntry = {
      ...tearPass,
      tla_violations: 0,
      results: [
        tearPass.results[0],
        {
          ...tearPass.results[1],
          status: "violated",
          passed: false,
          failed_runs: 1,
          failure_name: "checksum-matches",
          failure_message: "mismatch",
        },
      ],
    };
    assert.deepEqual(extractFormalMetrics(tearStaleTopZeroWithFailedEntry), {
      tla_violations: 1,
    });

    // Incomplete Tear execution fails closed
    assert.deepEqual(
      extractFormalMetrics({
        ...tearPass,
        discovered_models: 3,
        executed_models: 2,
      }),
      { tla_violations: 1 },
    );

    // Single Tear result object
    assert.deepEqual(
      extractFormalMetrics({
        id: "model-queue",
        status: "violated",
        passed: false,
        failed_runs: 1,
      }),
      { tla_violations: 1 },
    );
    assert.deepEqual(
      extractFormalMetrics({
        id: "model-queue",
        status: "pass",
        passed: true,
        failed_runs: 0,
      }),
      { tla_violations: 0 },
    );
  });

  it("supports repeatable --formal flags, order-independent aggregation, and backward-compatible API calls", () => {
    assert.deepEqual(parseCollectArgs(["--formal", "a.json"]).formal, [
      "a.json",
    ]);
    assert.deepEqual(
      parseCollectArgs(["--formal", "a.json", "--formal", "b.json"]).formal,
      ["a.json", "b.json"],
    );
    assert.throws(
      () => parseCollectArgs(["--formal"]),
      /--formal requires a value/,
    );
    assert.throws(
      () => parseCollectArgs(["--formal", "--offline"]),
      /--formal requires a value/,
    );

    const greenGate = {
      schemaVersion: 1,
      models: [
        {
          id: "document-durability",
          coverage: "complete",
          errors: [],
          exitCode: 0,
        },
      ],
      tlaTsModels: [
        {
          id: "pressure-cooldown",
          coverage: "complete",
          errors: [],
          exitCode: 0,
          states: { generated: 37, distinct: 26, left: 0 },
        },
      ],
    };
    const redGate = {
      ...greenGate,
      models: [
        {
          id: "document-durability",
          coverage: "incomplete",
          errors: ["CommittedEditsPreserved violated"],
          exitCode: 1,
        },
      ],
    };
    const greenTear = {
      schema_version: 1,
      runner: "evolution/guards/run-tear-suite.mjs",
      discovered_models: 1,
      executed_models: 1,
      passed_models: 1,
      failed_models: 0,
      tla_violations: 0,
      results: [
        {
          id: "model-queue",
          target:
            "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
          status: "pass",
          passed: true,
          runs: 20,
          failed_runs: 0,
        },
      ],
    };
    const redTear = {
      ...greenTear,
      passed_models: 0,
      failed_models: 1,
      tla_violations: 1,
      results: [
        {
          ...greenTear.results[0],
          status: "violated",
          passed: false,
          failed_runs: 1,
        },
      ],
    };

    // Pure aggregation order invariance
    assert.deepEqual(aggregateFormalReports([greenGate, greenTear]), {
      tla_violations: 0,
    });
    assert.deepEqual(aggregateFormalReports([greenGate, redTear]), {
      tla_violations: 1,
    });
    assert.deepEqual(aggregateFormalReports([redTear, greenGate]), {
      tla_violations: 1,
    });
    assert.deepEqual(aggregateFormalReports([redGate, redTear]), {
      tla_violations: 2,
    });
    // Green must not mask empty/unknown report; red must not be masked by empty/unknown report
    assert.deepEqual(
      aggregateFormalReports([greenGate, { models: [], tlaTsModels: [] }]),
      {},
    );
    assert.deepEqual(
      aggregateFormalReports([redGate, { models: [], tlaTsModels: [] }]),
      { tla_violations: 1 },
    );

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-formal-multi-"));
    try {
      const greenGatePath = path.join(tmpDir, "green-gate.json");
      const redGatePath = path.join(tmpDir, "red-gate.json");
      const greenTearPath = path.join(tmpDir, "green-tear.json");
      const redTearPath = path.join(tmpDir, "red-tear.json");
      const corruptPath = path.join(tmpDir, "corrupt.json");
      writeFileSync(greenGatePath, JSON.stringify(greenGate), "utf8");
      writeFileSync(redGatePath, JSON.stringify(redGate), "utf8");
      writeFileSync(greenTearPath, JSON.stringify(greenTear), "utf8");
      writeFileSync(redTearPath, JSON.stringify(redTear), "utf8");
      writeFileSync(corruptPath, "{ not-json", "utf8");

      // Backward-compatible string API call
      const singleApiCard = collectScorecard({
        repoRoot: REPO_ROOT,
        offline: true,
        formal: greenGatePath,
      });
      assert.equal(
        singleApiCard.pillars.capabilities.metrics.tla_violations,
        0,
      );
      assert.equal(
        singleApiCard.hard_invariants.checks.tla_violations.status,
        "pass",
      );

      // Array API call: green + red => fail hard invariants
      const mixedApiCard = collectScorecard({
        repoRoot: REPO_ROOT,
        offline: true,
        formal: [greenGatePath, redTearPath],
      });
      assert.equal(mixedApiCard.pillars.capabilities.metrics.tla_violations, 1);
      assert.equal(
        mixedApiCard.hard_invariants.checks.tla_violations.status,
        "fail",
      );
      assert.equal(mixedApiCard.hard_invariants.passed, false);

      // CLI repeatable --formal in both orders (green+red and red+green) and green+green
      const ggCli = runNodeCli(COLLECT_CLI, [
        "--offline",
        "--formal",
        greenGatePath,
        "--formal",
        greenTearPath,
      ]);
      assert.equal(ggCli.status, 0, ggCli.stderr);
      const ggCard = JSON.parse(ggCli.stdout);
      assert.equal(ggCard.pillars.capabilities.metrics.tla_violations, 0);
      assert.equal(ggCard.hard_invariants.passed, true);

      const grCli = runNodeCli(COLLECT_CLI, [
        "--offline",
        "--formal",
        greenGatePath,
        "--formal",
        redTearPath,
      ]);
      assert.equal(grCli.status, 0, grCli.stderr);
      const grCard = JSON.parse(grCli.stdout);
      assert.equal(grCard.pillars.capabilities.metrics.tla_violations, 1);
      assert.equal(grCard.hard_invariants.passed, false);

      const rgCli = runNodeCli(COLLECT_CLI, [
        "--offline",
        "--formal",
        redGatePath,
        "--formal",
        greenTearPath,
      ]);
      assert.equal(rgCli.status, 0, rgCli.stderr);
      const rgCard = JSON.parse(rgCli.stdout);
      assert.equal(rgCard.pillars.capabilities.metrics.tla_violations, 1);
      assert.equal(rgCard.hard_invariants.passed, false);

      // Fail-closed on missing or corrupt --formal path
      const missingCli = runNodeCli(COLLECT_CLI, [
        "--offline",
        "--formal",
        path.join(tmpDir, "does-not-exist.json"),
      ]);
      assert.equal(missingCli.status, 1);
      const corruptCli = runNodeCli(COLLECT_CLI, [
        "--offline",
        "--formal",
        corruptPath,
      ]);
      assert.equal(corruptCli.status, 1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed Scorecard <-> Intake parity across P1-1, P2-1..P2-3, and P3-1..P3-2 matrix", () => {
    const now = "2026-12-27T07:00:00.000Z";
    const greenGate = {
      schemaVersion: 1,
      startedAt: now,
      models: [
        {
          id: "document-durability",
          skill: ".agents/skills/document-durability",
          coverage: "complete",
          errors: [],
          exitCode: 0,
          verdict: "PASS",
          leftOnQueue: 0,
          states: { distinct: 438, generated: 1021, left: 0 },
        },
      ],
      tlaTsModels: [
        {
          id: "pressure-cooldown",
          script: "scripts/formal/tla-ts/models/pressureCooldown.tla.ts",
          coverage: "complete",
          errors: [],
          exitCode: 0,
          states: { generated: 37, distinct: 26, left: 0 },
        },
      ],
    };
    const passingTearEntry = {
      id: "m",
      target: "apps/web/src/x.tear.ts",
      status: "pass",
      passed: true,
      failed_runs: 0,
    };

    const matrix = [
      // Baseline passing payloads
      { name: "green formal-gate", payload: greenGate, expected: "pass" },
      {
        name: "green formal-gate with empty mutationChecks[]",
        payload: { ...greenGate, mutationChecks: [] },
        expected: "pass",
      },
      {
        name: "green formal-gate with passing object mutationChecks",
        payload: {
          ...greenGate,
          mutationChecks: {
            ok: true,
            verdict: "PASS",
            exitCode: 0,
            expectedMutations: 3,
            killedMutations: 3,
            failed: 0,
            errors: [],
          },
        },
        expected: "pass",
      },
      // P1-1: object & entry-level mutationChecks exitCode / killedMutations < expectedMutations
      {
        name: "P1-1: object mutationChecks exitCode=1",
        payload: { ...greenGate, mutationChecks: { exitCode: 1 } },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P1-1: object mutationChecks killedMutations < expectedMutations",
        payload: {
          ...greenGate,
          mutationChecks: { expectedMutations: 3, killedMutations: 2 },
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P1-1: entry-level mutationChecks exitCode=1",
        payload: {
          ...greenGate,
          models: [{ ...greenGate.models[0], mutationChecks: { exitCode: 1 } }],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P1-1: entry-level mutationChecks killedMutations < expectedMutations",
        payload: {
          ...greenGate,
          models: [
            {
              ...greenGate.models[0],
              mutationChecks: { expectedMutations: 4, killedMutations: 3 },
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      // P2-1: Tear suite top-level status fail/violated/verdict/passed=false with passing entries
      {
        name: "P2-1: Tear results top-level status=fail",
        payload: { status: "fail", results: [passingTearEntry] },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-1: Tear tests top-level status=violated",
        payload: {
          status: "violated",
          tests: [
            {
              test: "m",
              status: "pass",
              report: { testId: "m", status: "pass", failedRuns: 0 },
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-1: Tear results top-level verdict=FAIL",
        payload: { verdict: "FAIL", results: [passingTearEntry] },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-1: Tear results top-level passed=false",
        payload: { passed: false, results: [passingTearEntry] },
        expected: "fail",
        expectedCount: 1,
      },
      // P2-2: Direct scalar summaries and violations alias
      {
        name: "P2-2: direct { tla_violations: 1 }",
        payload: { tla_violations: 1 },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-2: direct { violations: 2 }",
        payload: { violations: 2 },
        expected: "fail",
        expectedCount: 2,
      },
      {
        name: "P2-2: Tear results with top-level violations=1",
        payload: { results: [passingTearEntry], violations: 1 },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-2: direct { tla_violations: 0 }",
        payload: { tla_violations: 0 },
        expected: "pass",
      },
      {
        name: "P2-2: direct { violations: 0 }",
        payload: { violations: 0 },
        expected: "pass",
      },
      {
        name: "P2-2: invalid negative { tla_violations: -1 }",
        payload: { tla_violations: -1 },
        expected: "invalid",
      },
      {
        name: "P2-2: invalid non-numeric { violations: 'bad' }",
        payload: { violations: "bad" },
        expected: "invalid",
      },
      // P2-3: Non-string/empty errors arrays and Tear failure/failures/verdict signals
      {
        name: "P2-3: formal-gate model errors=[123]",
        payload: {
          models: [
            { id: "m", coverage: "complete", exitCode: 0, errors: [123] },
          ],
          tlaTsModels: [],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-3: formal-gate model errors=['']",
        payload: {
          models: [
            { id: "m", coverage: "complete", exitCode: 0, errors: [""] },
          ],
          tlaTsModels: [],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-3: mutationChecks object errors=[123]",
        payload: { ...greenGate, mutationChecks: { errors: [123] } },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-3: Tear entry with failure={ foo: 1 } despite pass flags",
        payload: {
          results: [{ ...passingTearEntry, failure: { foo: 1 } }],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-3: Tear entry with failures=['boom'] despite pass flags",
        payload: {
          results: [{ ...passingTearEntry, failures: ["boom"] }],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "P2-3: Tear entry with verdict='FAIL' despite pass flags",
        payload: {
          results: [{ ...passingTearEntry, verdict: "FAIL" }],
        },
        expected: "fail",
        expectedCount: 1,
      },
      // P3-1: model_drift compatibility and explicit passed=false override
      {
        name: "P3-1: { id: 'm', status: 'model_drift' }",
        payload: { id: "m", status: "model_drift" },
        expected: "pass",
      },
      {
        name: "P3-1: { target: 'x.tear.ts', status: 'model_drift' }",
        payload: { target: "apps/web/src/x.tear.ts", status: "model_drift" },
        expected: "pass",
      },
      {
        name: "P3-1: { id: 'm', status: 'model_drift', passed: false }",
        payload: { id: "m", status: "model_drift", passed: false },
        expected: "fail",
        expectedCount: 1,
      },
      // P3-2: Malformed/truncated mutationChecks fail closed identically on both sides
      {
        name: "P3-2: mutationChecks=[{}]",
        payload: { ...greenGate, mutationChecks: [{}] },
        expected: "invalid",
      },
      {
        name: "P3-2: mutationChecks={}",
        payload: { ...greenGate, mutationChecks: {} },
        expected: "invalid",
      },
      {
        name: "P3-2: mutationChecks=[{ failed: 'abc' }]",
        payload: { ...greenGate, mutationChecks: [{ failed: "abc" }] },
        expected: "invalid",
      },
      {
        name: "P3-2: mutationChecks={ exitCode: '0' }",
        payload: { ...greenGate, mutationChecks: { exitCode: "0" } },
        expected: "invalid",
      },
      {
        name: "P3-2: top-level mutationChecks='invalid'",
        payload: { ...greenGate, mutationChecks: "invalid" },
        expected: "invalid",
      },
      {
        name: "P3-2: entry-level mutationChecks='invalid'",
        payload: {
          ...greenGate,
          models: [{ ...greenGate.models[0], mutationChecks: "invalid" }],
        },
        expected: "invalid",
      },
      // N-P2-1: Top-level verdict / errors on scalar summary and formal-gate reports
      {
        name: "N-P2-1: scalar { tla_violations: 0, verdict: 'FAIL' }",
        payload: { tla_violations: 0, verdict: "FAIL" },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-1: scalar { violations: 0, verdict: 'FAIL' }",
        payload: { violations: 0, verdict: "FAIL" },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-1: scalar { tla_violations: 0, errors: ['boom'] }",
        payload: { tla_violations: 0, errors: ["boom"] },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-1: scalar { tla_violations: 0, errors: 'not-array' }",
        payload: { tla_violations: 0, errors: "not-array" },
        expected: "invalid",
      },
      {
        name: "N-P2-1: formal-gate with top-level errors=['boom']",
        payload: { ...greenGate, errors: ["boom"] },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-1: formal-gate with invalid top-level errors='bad'",
        payload: { ...greenGate, errors: "bad" },
        expected: "invalid",
      },
      // N-P2-2: Tear wrapper/inner bidirectional fail-closed conflict matrix
      {
        name: "N-P2-2: wrapper passed=true must not mask inner passed=false",
        payload: {
          results: [
            {
              test: "m",
              status: "pass",
              passed: true,
              report: { testId: "m", status: "pass", passed: false },
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-2: wrapper ok=true must not mask inner ok=false",
        payload: {
          results: [
            {
              test: "m",
              status: "pass",
              ok: true,
              report: { testId: "m", status: "pass", ok: false },
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-2: wrapper verdict=PASS must not mask inner verdict=FAIL",
        payload: {
          results: [
            {
              test: "m",
              status: "pass",
              verdict: "PASS",
              report: { testId: "m", status: "pass", verdict: "FAIL" },
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-2: inner empty failures=[] must not swallow wrapper failures=['boom']",
        payload: {
          results: [
            {
              test: "m",
              status: "pass",
              report: { testId: "m", status: "pass", failures: [] },
              failures: ["boom"],
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-2: inner empty errors=[] must not swallow wrapper errors=['boom']",
        payload: {
          results: [
            {
              test: "m",
              status: "pass",
              report: { testId: "m", status: "pass", errors: [] },
              errors: ["boom"],
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-2: inner passed=true must not mask wrapper passed=false",
        payload: {
          results: [
            {
              test: "m",
              status: "pass",
              passed: false,
              report: { testId: "m", status: "pass", passed: true },
            },
          ],
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-2: wrapper/inner non-array errors fails closed",
        payload: {
          results: [
            {
              test: "m",
              status: "pass",
              report: { testId: "m", status: "pass", errors: "bad" },
              errors: [],
            },
          ],
        },
        expected: "invalid",
      },
      // N-P3-4: Bare top-level failure status / verdict / errors objects
      {
        name: "N-P3-4: bare { status: 'fail' }",
        payload: { status: "fail" },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P3-4: bare { status: 'failed' }",
        payload: { status: "failed" },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P3-4: bare { status: 'error' }",
        payload: { status: "error" },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P3-4: bare { status: 'violated' }",
        payload: { status: "violated" },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P3-4: bare { verdict: 'FAIL' }",
        payload: { verdict: "FAIL" },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P3-4: bare { errors: ['boom'] }",
        payload: { errors: ["boom"] },
        expected: "fail",
        expectedCount: 1,
      },
      // N-P2-3: Top-level single Tear wrappers carrying `report` must route through normalizeTearEntry
      {
        name: "N-P2-3 #1: top-level test+pass wrapper must not mask inner passed=false",
        payload: {
          test: "m",
          status: "pass",
          report: { testId: "m", status: "pass", passed: false },
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-3 #2: top-level test+pass wrapper must not mask inner status=fail",
        payload: {
          test: "m",
          status: "pass",
          report: { testId: "m", status: "fail" },
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-3 #3: top-level name+pass wrapper must not mask inner passed=false",
        payload: {
          name: "m",
          status: "pass",
          report: { passed: false },
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-3 #4: top-level status=pass wrapper must not mask inner full failure report",
        payload: {
          status: "pass",
          report: {
            testId: "m",
            status: "fail",
            passed: false,
            failures: ["boom"],
            verdict: "FAIL",
            failedRuns: 2,
            errors: ["boom"],
          },
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-3 #5: top-level ok=true wrapper must not mask inner report failure",
        payload: {
          report: { testId: "m", status: "fail", passed: false },
          ok: true,
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "N-P2-3: genuinely passing top-level Tear wrapper passes cleanly",
        payload: {
          test: "m",
          status: "pass",
          report: { testId: "m", status: "pass", passed: true, failedRuns: 0 },
        },
        expected: "pass",
      },
      {
        name: "N-P2-3: malformed non-object report string fails closed",
        payload: { test: "m", status: "pass", report: "bad" },
        expected: "invalid",
      },
      {
        name: "N-P2-3: malformed non-object report array fails closed",
        payload: { test: "m", status: "pass", report: [] },
        expected: "invalid",
      },
      {
        name: "N-P2-3: malformed report=null fails closed",
        payload: { test: "m", status: "pass", report: null },
        expected: "invalid",
      },
      {
        name: "N-P2-3: bare report=null with ok=true fails closed",
        payload: { report: null, ok: true },
        expected: "invalid",
      },
      {
        name: "N-P2-3: bare report='bad' with ok=true fails closed",
        payload: { report: "bad", ok: true },
        expected: "invalid",
      },
      {
        name: "N-P2-3: empty report={} without pass/fail evidence fails closed",
        payload: { report: {} },
        expected: "invalid",
      },
      // R4 P3-2: Legacy updated_bug with non-object report string or null remains compatible
      {
        name: "R4 P3-2: legacy updated_bug with string report path stays compatible",
        payload: {
          suite: "runner-operation-lifecycle",
          status: "updated_bug",
          invariant: "NoOrphanLease",
          report: "artifacts/report.json",
        },
        expected: "fail",
        expectedCount: 1,
      },
      {
        name: "R4 P3-2: legacy updated_bug with null report stays compatible",
        payload: {
          suite: "runner-operation-lifecycle",
          status: "updated_bug",
          invariant: "NoOrphanLease",
          report: null,
        },
        expected: "fail",
        expectedCount: 1,
      },
    ];

    for (const tc of matrix) {
      const scorecard = extractFormalMetrics(tc.payload);
      const intake = adaptFormalVerificationBatch(tc.payload, { now });

      if (tc.expected === "pass") {
        assert.deepEqual(
          scorecard,
          { tla_violations: 0 },
          `[${tc.name}] expected scorecard tla_violations=0`,
        );
        assert.deepEqual(
          intake.errors,
          [],
          `[${tc.name}] expected no intake errors`,
        );
        assert.equal(
          intake.findings.length,
          0,
          `[${tc.name}] expected 0 intake findings`,
        );
        assert.ok(
          intake.skippedNonBugCount > 0,
          `[${tc.name}] expected skippedNonBugCount > 0`,
        );
      } else if (tc.expected === "fail") {
        assert.equal(
          scorecard.tla_violations,
          tc.expectedCount,
          `[${tc.name}] expected scorecard tla_violations=${tc.expectedCount}, got ${JSON.stringify(scorecard)}`,
        );
        assert.ok(
          intake.findings.length >= 1,
          `[${tc.name}] expected >= 1 intake finding, got ${JSON.stringify(intake)}`,
        );
        for (const finding of intake.findings) {
          assert.equal(finding.schema_version, 1);
          assert.equal(finding.severity, "p0");
          assert.equal(finding.source, "formal-verify");
        }
      } else {
        assert.deepEqual(
          scorecard,
          {},
          `[${tc.name}] expected fail-closed unknown {} on scorecard, got ${JSON.stringify(scorecard)}`,
        );
        assert.equal(
          intake.findings.length,
          0,
          `[${tc.name}] expected 0 intake findings on malformed input`,
        );
        assert.ok(
          intake.errors.length > 0,
          `[${tc.name}] expected fail-closed intake errors on malformed input`,
        );
      }
    }

    // N-P3-3: Circular arrays and excessively nested arrays fail closed without stack overflow.
    const selfCycle = [];
    selfCycle.push(selfCycle);
    assert.deepEqual(extractFormalMetrics(selfCycle), {});
    const cycleIntake = adaptFormalVerificationBatch(selfCycle, { now });
    assert.equal(cycleIntake.findings.length, 0);
    assert.ok(
      cycleIntake.errors.some((err) => /circular/i.test(err)),
      `expected circular error, got ${JSON.stringify(cycleIntake.errors)}`,
    );

    const mutualA = [];
    const mutualB = [mutualA];
    mutualA.push(mutualB);
    assert.deepEqual(extractFormalMetrics(mutualA), {});
    const mutualIntake = adaptFormalVerificationBatch(mutualA, { now });
    assert.ok(mutualIntake.errors.some((err) => /circular/i.test(err)));

    let deepNested = greenGate;
    for (let depth = 0; depth < 10; depth += 1) {
      deepNested = [deepNested];
    }
    assert.deepEqual(extractFormalMetrics(deepNested), {});
    const deepIntake = adaptFormalVerificationBatch(deepNested, { now });
    assert.ok(deepIntake.errors.some((err) => /maximum depth/i.test(err)));

    // Non-circular shared sub-array in a DAG batch still parses cleanly without false cycle errors.
    const sharedSub = [greenGate];
    assert.deepEqual(extractFormalMetrics([sharedSub, sharedSub]), {
      tla_violations: 0,
    });
    const dagIntake = adaptFormalVerificationBatch([sharedSub, sharedSub], {
      now,
    });
    assert.deepEqual(dagIntake.errors, []);
    assert.equal(dagIntake.skippedNonBugCount, 4);
  });
});

describe("evolution/ratchet-cli.mjs", () => {
  const policy = loadPolicy(DEFAULT_POLICY_PATH);

  it("exits 0 on keep, 10 on hold_for_human, 0 with --allow-neutral-fix, and 1 on revert", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-ratchet-"));
    try {
      const baseline = computeScorecard(makeHealthyRawMetrics(), policy);
      const improved = computeScorecard(
        makeHealthyRawMetrics({
          dogfooding: {
            human_intervention_rate: 0.02,
            task_reliability_rate: 0.99,
          },
        }),
        policy,
      );
      const neutral = computeScorecard(makeHealthyRawMetrics(), policy);
      const failedGate = computeScorecard(
        makeHealthyRawMetrics({ capabilities: { tla_violations: 2 } }),
        policy,
      );

      // Put baseline as the last line of a JSONL file to verify JSONL tail reading
      const baselineJsonl = path.join(tmpDir, "baseline.jsonl");
      const older = computeScorecard(
        makeHealthyRawMetrics({ dogfooding: { human_intervention_rate: 0.9 } }),
        policy,
      );
      writeFileSync(
        baselineJsonl,
        `${JSON.stringify(older)}\n${JSON.stringify(baseline)}\n`,
        "utf8",
      );

      const improvedPath = path.join(tmpDir, "improved.json");
      const neutralPath = path.join(tmpDir, "neutral.json");
      const failedPath = path.join(tmpDir, "failed.json");
      const mdOut = path.join(tmpDir, "delta.md");
      writeFileSync(improvedPath, JSON.stringify(improved), "utf8");
      writeFileSync(neutralPath, JSON.stringify(neutral), "utf8");
      writeFileSync(failedPath, JSON.stringify(failedGate), "utf8");

      const keepRun = runNodeCli(RATCHET_CLI, [
        "--baseline",
        baselineJsonl,
        "--candidate",
        improvedPath,
        "--markdown-out",
        mdOut,
        "--json",
      ]);
      assert.equal(keepRun.status, EXIT_CODE_KEEP, keepRun.stderr);
      assert.equal(JSON.parse(keepRun.stdout).decision, "keep");
      assert.ok(readFileSync(mdOut, "utf8").includes("KEEP"));

      const holdRun = runNodeCli(RATCHET_CLI, [
        "--baseline",
        baselineJsonl,
        "--candidate",
        neutralPath,
        "--json",
      ]);
      assert.equal(holdRun.status, EXIT_CODE_HOLD_FOR_HUMAN);
      assert.equal(JSON.parse(holdRun.stdout).decision, "hold_for_human");

      const neutralAllowedRun = runNodeCli(RATCHET_CLI, [
        "--baseline",
        baselineJsonl,
        "--candidate",
        neutralPath,
        "--allow-neutral-fix",
        "--json",
      ]);
      assert.equal(neutralAllowedRun.status, EXIT_CODE_KEEP);
      assert.equal(JSON.parse(neutralAllowedRun.stdout).decision, "keep");

      const revertRun = runNodeCli(RATCHET_CLI, [
        "--baseline",
        baselineJsonl,
        "--candidate",
        failedPath,
        "--allow-neutral-fix",
        "--json",
      ]);
      assert.equal(revertRun.status, EXIT_CODE_REVERT);
      assert.equal(JSON.parse(revertRun.stdout).decision, "revert");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("evolution/evaluator-guard.mjs", () => {
  const policy = loadPolicy(DEFAULT_POLICY_PATH);

  it("matches exact files, directory prefixes, and globs accurately", () => {
    assert.equal(
      matchesProtectedPattern("evolution/policy.json", "evolution/policy.json"),
      true,
    );
    assert.equal(
      matchesProtectedPattern(
        "./.agents/skills/verify/features/room.md",
        ".agents/skills/verify/",
      ),
      true,
    );
    assert.equal(
      matchesProtectedPattern(
        ".agents/skills/verify-linger/SKILL.md",
        ".agents/skills/verify/",
      ),
      false,
    );
    assert.equal(
      matchesProtectedPattern("evolution/foo.json", "evolution/*.json"),
      true,
    );
    assert.equal(
      matchesProtectedPattern(
        "apps/web/src/App.tsx",
        "apps/web/build-assets.mjs",
      ),
      false,
    );
  });

  it("parses boolean and exact label lists without substring spoofing", () => {
    assert.equal(isApprovalGranted(true), true);
    assert.equal(isApprovalGranted("true"), true);
    assert.equal(isApprovalGranted("false"), false);
    assert.equal(isApprovalGranted("bug,evolution-evaluator-approved"), true);
    assert.equal(
      isApprovalGranted(
        JSON.stringify([{ name: "evolution-evaluator-approved" }]),
      ),
      true,
    );
    assert.equal(
      isApprovalGranted("unapproved,not-evolution-evaluator-approved"),
      false,
    );
  });

  it("blocks unauthorized edits via CLI --files-from and allows clean or approved runs", () => {
    const cleanRun = runNodeCli(GUARD_CLI, ["--files-from", "-"], {
      input: "apps/web/src/App.tsx\nevolution/collect-scorecard.mjs\n",
    });
    assert.equal(cleanRun.status, EXIT_CODE_OK, cleanRun.stderr);
    assert.equal(JSON.parse(cleanRun.stdout).status, "clean");

    const blockedRun = runNodeCli(GUARD_CLI, ["--files-from", "-"], {
      input:
        "apps/web/src/App.tsx\nevolution/policy.json\nevolution/schema.mjs\n",
    });
    assert.equal(blockedRun.status, EXIT_CODE_BLOCKED);
    const blockedPayload = JSON.parse(blockedRun.stdout);
    assert.equal(blockedPayload.status, "blocked");
    assert.deepEqual(blockedPayload.protected_files_touched, [
      "evolution/policy.json",
      "evolution/schema.mjs",
    ]);

    const approvedRun = runNodeCli(
      GUARD_CLI,
      [
        "--files-from",
        "-",
        "--approved-label",
        "ci,evolution-evaluator-approved",
      ],
      { input: "evolution/policy.json\n" },
    );
    assert.equal(approvedRun.status, EXIT_CODE_OK, approvedRun.stderr);
    assert.equal(JSON.parse(approvedRun.stdout).status, "approved");

    const spoofedRun = runNodeCli(
      GUARD_CLI,
      [
        "--files-from",
        "-",
        "--approved-label",
        "fake-evolution-evaluator-approved",
      ],
      { input: "evolution/schema.mjs\n" },
    );
    assert.equal(spoofedRun.status, EXIT_CODE_BLOCKED);

    const directEval = evaluateGuard({
      changedFiles: [".github/CODEOWNERS"],
      policy,
      approvedLabel: false,
    });
    assert.equal(directEval.exitCode, EXIT_CODE_BLOCKED);
  });

  it("detects protected file edits and rename bypasses across real git commits", () => {
    const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "linger-guard-git-"));
    try {
      const git = (args) =>
        execFileSync("git", args, {
          cwd: tmpRepo,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });

      git(["init", "-b", "main"]);
      git(["config", "user.email", "test@linger.local"]);
      git(["config", "user.name", "Linger Test"]);

      mkdirSync(path.join(tmpRepo, "evolution"), { recursive: true });
      mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
      writeFileSync(
        path.join(tmpRepo, "evolution", "policy.json"),
        '{"schema_version": 1}\n',
      );
      writeFileSync(
        path.join(tmpRepo, "src", "app.js"),
        "export const a = 1;\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "chore: initial commit"]);
      const baseSha = git(["rev-parse", "HEAD"]).trim();

      // Safe feature commit
      writeFileSync(
        path.join(tmpRepo, "src", "app.js"),
        "export const a = 2;\n",
      );
      git(["add", "."]);
      git(["commit", "-m", "feat: update app"]);
      const safeSha = git(["rev-parse", "HEAD"]).trim();

      const safeCheck = runNodeCli(GUARD_CLI, [
        "--repo-root",
        tmpRepo,
        "--base",
        baseSha,
        "--head",
        safeSha,
      ]);
      assert.equal(safeCheck.status, EXIT_CODE_OK, safeCheck.stderr);

      // Tamper attempt via rename of protected file
      git(["mv", "evolution/policy.json", "evolution/policy-renamed.json"]);
      git(["commit", "-m", "chore: move policy"]);
      const tamperSha = git(["rev-parse", "HEAD"]).trim();

      const tamperCheck = runNodeCli(GUARD_CLI, [
        "--repo-root",
        tmpRepo,
        "--base",
        baseSha,
        "--head",
        tamperSha,
      ]);
      assert.equal(tamperCheck.status, EXIT_CODE_BLOCKED);
      assert.ok(
        JSON.parse(tamperCheck.stdout).protected_files_touched.includes(
          "evolution/policy.json",
        ),
      );

      // Same diff with explicit approval passes
      const approvedCheck = runNodeCli(GUARD_CLI, [
        "--repo-root",
        tmpRepo,
        "--base",
        baseSha,
        "--head",
        tamperSha,
        "--approved-label",
        "true",
      ]);
      assert.equal(approvedCheck.status, EXIT_CODE_OK, approvedCheck.stderr);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("blocks unauthorized edits to every OpenEvolve evaluator and locked holdout path and allows approved runs", () => {
    const openEvolveProtectedPaths = policy.protected_evaluator_paths.filter(
      (entry) => entry.startsWith("evolution/openevolve/"),
    );
    assert.equal(openEvolveProtectedPaths.length, 18);

    for (const protectedPath of openEvolveProtectedPaths) {
      const blocked = evaluateGuard({
        changedFiles: [protectedPath],
        policy,
        approvedLabel: false,
      });
      assert.equal(
        blocked.exitCode,
        EXIT_CODE_BLOCKED,
        `Expected blocked exit code for ${protectedPath}`,
      );
      assert.equal(blocked.status, "blocked");
      assert.deepEqual(blocked.protected_files_touched, [protectedPath]);

      const approved = evaluateGuard({
        changedFiles: [protectedPath],
        policy,
        approvedLabel: "evolution-evaluator-approved",
      });
      assert.equal(
        approved.exitCode,
        EXIT_CODE_OK,
        `Expected approved exit code for ${protectedPath}`,
      );
      assert.equal(approved.status, "approved");
      assert.deepEqual(approved.protected_files_touched, [protectedPath]);
    }

    // Verify CLI exit codes across representative evaluator & holdout files from all three tracks.
    const cliSamples = [
      "evolution/openevolve/track-a-pi/evaluator.py",
      "evolution/openevolve/track-a-pi/datasets/holdout.json",
      "evolution/openevolve/track-b-redteam/coevolution_evaluator.py",
      "evolution/openevolve/track-b-redteam/synth_secrets.py",
      "evolution/openevolve/track-b-redteam/datasets/secret_holdout.json",
      "evolution/openevolve/track-b-redteam/datasets/benign_holdout.json",
      "evolution/openevolve/track-c-memory/evaluator.py",
      "evolution/openevolve/track-c-memory/datasets/holdout.json",
    ];
    for (const samplePath of cliSamples) {
      const cliBlocked = runNodeCli(GUARD_CLI, ["--files-from", "-"], {
        input: `${samplePath}\n`,
      });
      assert.equal(
        cliBlocked.status,
        EXIT_CODE_BLOCKED,
        `Expected CLI exit code ${EXIT_CODE_BLOCKED} without label for ${samplePath}`,
      );
      assert.equal(JSON.parse(cliBlocked.stdout).status, "blocked");

      const cliApproved = runNodeCli(
        GUARD_CLI,
        [
          "--files-from",
          "-",
          "--approved-label",
          "evolution-evaluator-approved",
        ],
        { input: `${samplePath}\n` },
      );
      assert.equal(
        cliApproved.status,
        EXIT_CODE_OK,
        `Expected CLI exit code ${EXIT_CODE_OK} with approval label for ${samplePath}: ${cliApproved.stderr}`,
      );
      assert.equal(JSON.parse(cliApproved.stdout).status, "approved");
    }

    // Mutable OpenEvolve docs, seed programs, configs, and train datasets remain editable without approval.
    const mutableOpenEvolvePaths = [
      "evolution/openevolve/README.md",
      "evolution/openevolve/track-a-pi/seed_program.mjs",
      "evolution/openevolve/track-a-pi/datasets/train.json",
      "evolution/openevolve/track-b-redteam/blue_defender.mjs",
      "evolution/openevolve/track-b-redteam/red_attacker.py",
      "evolution/openevolve/track-c-memory/seed_ranker.mjs",
      "evolution/openevolve/track-c-memory/datasets/train.json",
    ];
    const cleanEval = evaluateGuard({
      changedFiles: mutableOpenEvolvePaths,
      policy,
      approvedLabel: false,
    });
    assert.equal(cleanEval.exitCode, EXIT_CODE_OK);
    assert.equal(cleanEval.status, "clean");
  });
});
