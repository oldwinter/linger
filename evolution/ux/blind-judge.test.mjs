import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  aggregateBlindJudgments,
  buildUxJudgeReport,
  CALIBRATION_DRIFT_THRESHOLD,
  computeCalibrationAgreement,
  parseCalibrationLogJsonl,
  prepareBlindPairs,
  RUBRIC_DIMENSIONS,
  SCHEMA_VERSION,
  scoreUsabilityProxies,
} from "./blind-judge.mjs";

const CLI_PATH = fileURLToPath(new URL("./blind-judge.mjs", import.meta.url));
const JOURNEYS_PATH = fileURLToPath(
  new URL("./journeys.json", import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const EXPECTED_JOURNEY_IDS = [
  "room-send-and-reply",
  "task-delegate-and-inspect",
  "approval-card-decision",
  "collaborative-document-edit-save",
  "global-search-jump-thread",
  "work-items-triage-and-filter",
  "proactive-rules-and-look-around",
  "local-models-and-mobile-pairing",
];

function loadJourneysCatalog() {
  return JSON.parse(readFileSync(JOURNEYS_PATH, "utf8"));
}

function makeManifest(variant, meta, journeyIds = EXPECTED_JOURNEY_IDS) {
  return {
    ...meta,
    variant,
    role: variant,
    journeys: journeyIds.map((journeyId, idx) => ({
      journey_id: journeyId,
      version: meta.version,
      branch: meta.branch,
      commit_sha: meta.commit_sha,
      run_id: meta.run_id,
      role: variant,
      viewport: "1440x900",
      aria_snapshot: `region ${journeyId} rendered cleanly for ${meta.commit_sha}`,
      screenshots: [
        {
          path: `/tmp/${variant}/${meta.branch}/${meta.commit_sha}/${journeyId}-${idx}.png`,
          kind: "screenshot",
          viewport: "1440x900",
          caption: `Step ${idx + 1} on ${meta.version} (${meta.run_id})`,
        },
      ],
    })),
  };
}

describe("evolution/ux/journeys.json catalog", () => {
  it("defines the 8 protected core LingerX user journeys with required gates", () => {
    const catalog = loadJourneysCatalog();
    assert.equal(catalog.schema_version, 1);
    assert.deepEqual(catalog.rubric_dimensions, [...RUBRIC_DIMENSIONS]);
    assert.deepEqual(
      catalog.journeys.map((journey) => journey.id),
      EXPECTED_JOURNEY_IDS,
    );

    for (const journey of catalog.journeys) {
      assert.equal(typeof journey.name, "string");
      assert.ok(journey.name.length > 0);
      assert.equal(typeof journey.feature_area, "string");
      assert.ok(journey.max_steps_budget > 0);
      assert.ok(journey.max_duration_ms_budget > 0);
      assert.equal(journey.require_keyboard_reachable, true);
      assert.equal(journey.require_zero_console_errors, true);
      assert.equal(journey.require_zero_a11y_critical, true);
      assert.ok(
        Array.isArray(journey.rubric_focus) && journey.rubric_focus.length >= 2,
      );
      for (const dim of journey.rubric_focus) {
        assert.ok(
          RUBRIC_DIMENSIONS.includes(dim),
          `Unexpected rubric_focus dimension: ${dim}`,
        );
      }
      assert.equal(
        existsSync(path.join(REPO_ROOT, journey.verify_feature_doc)),
        true,
        `Missing verify feature doc: ${journey.verify_feature_doc}`,
      );
    }
  });
});

describe("prepareBlindPairs", () => {
  const baselineMeta = {
    version: "0.9.14-base",
    branch: "oldwinter/main",
    commit_sha: "fcabae4249999",
    run_id: "run-baseline-20261205",
    pr_number: 101,
  };
  const candidateMeta = {
    version: "0.9.15-cand",
    branch: "feat/ux-polish-42",
    commit_sha: "99deadbeef123",
    run_id: "run-candidate-20261205",
    pr_number: 102,
  };

  it("deterministically shuffles A/B by seed and strips all identifying metadata from blind_pack", () => {
    const catalog = loadJourneysCatalog();
    const baseline = makeManifest("baseline", baselineMeta);
    const candidate = makeManifest("candidate", candidateMeta);

    const first = prepareBlindPairs(baseline, candidate, {
      seed: "seed-2026-w49",
      journeysCatalog: catalog,
    });
    const second = prepareBlindPairs(baseline, candidate, {
      seed: "seed-2026-w49",
      journeysCatalog: catalog,
    });
    const differentSeed = prepareBlindPairs(baseline, candidate, {
      seed: "seed-2026-w50",
      journeysCatalog: catalog,
    });

    assert.deepEqual(first, second);
    assert.equal(first.blind_pack.pairs.length, 8);

    const orientationsFirst = Object.values(first.reveal_key.pairs).map(
      (entry) => `${entry.journey_id}:${entry.A}`,
    );
    const orientationsSecond = Object.values(
      differentSeed.reveal_key.pairs,
    ).map((entry) => `${entry.journey_id}:${entry.A}`);
    assert.notDeepEqual(orientationsFirst, orientationsSecond);

    // Both A=candidate and A=baseline appear across the 8 journeys.
    const aRoles = new Set(
      Object.values(first.reveal_key.pairs).map((entry) => entry.A),
    );
    assert.deepEqual(aRoles, new Set(["baseline", "candidate"]));

    // Blind pack must contain zero leaked metadata tokens or raw paths.
    const serializedPack = JSON.stringify(first.blind_pack);
    for (const forbidden of [
      baselineMeta.version,
      candidateMeta.version,
      baselineMeta.branch,
      candidateMeta.branch,
      baselineMeta.commit_sha,
      candidateMeta.commit_sha,
      baselineMeta.run_id,
      candidateMeta.run_id,
      "/tmp/baseline",
      "/tmp/candidate",
      '"baseline"',
      '"candidate"',
    ]) {
      assert.equal(
        serializedPack.includes(forbidden),
        false,
        `blind_pack leaked forbidden token: ${forbidden}`,
      );
    }

    // Reveal key preserves artifact source mapping and metadata.
    assert.equal(
      first.reveal_key.baseline_meta.commit_sha,
      baselineMeta.commit_sha,
    );
    assert.equal(
      first.reveal_key.candidate_meta.commit_sha,
      candidateMeta.commit_sha,
    );
    const anyPairId = first.blind_pack.pairs[0].pair_id;
    assert.equal(first.reveal_key.pairs[anyPairId].artifact_map.A.length, 1);
  });

  it("supports includeReversed pairs linked by counterpart_pair_id", () => {
    const baseline = makeManifest("baseline", baselineMeta, [
      "room-send-and-reply",
      "approval-card-decision",
    ]);
    const candidate = makeManifest("candidate", candidateMeta, [
      "room-send-and-reply",
      "approval-card-decision",
    ]);

    const prepared = prepareBlindPairs(baseline, candidate, {
      seed: "rev-seed",
      includeReversed: true,
    });
    assert.equal(prepared.blind_pack.pairs.length, 4);

    const revealEntries = Object.values(prepared.reveal_key.pairs);
    for (const entry of revealEntries) {
      assert.ok(entry.counterpart_pair_id);
      const twin = prepared.reveal_key.pairs[entry.counterpart_pair_id];
      assert.equal(twin.journey_id, entry.journey_id);
      assert.equal(twin.A, entry.B);
      assert.equal(twin.B, entry.A);
    }
  });

  it("requires a non-empty seed", () => {
    const baseline = makeManifest("baseline", baselineMeta, [
      "room-send-and-reply",
    ]);
    const candidate = makeManifest("candidate", candidateMeta, [
      "room-send-and-reply",
    ]);
    assert.throws(() => prepareBlindPairs(baseline, candidate, {}), TypeError);
    assert.throws(
      () => prepareBlindPairs(baseline, candidate, { seed: "   " }),
      TypeError,
    );
  });
});

describe("scoreUsabilityProxies", () => {
  it("returns perfect usability metrics when all 8 journeys pass within budget", () => {
    const catalog = loadJourneysCatalog();
    const runs = catalog.journeys.map((journey, index) => ({
      journey_id: journey.id,
      passed: true,
      steps: Math.min(4, journey.max_steps_budget),
      duration_ms: 1500 + index * 200,
      dead_end: false,
      keyboard_reachable: true,
      a11y_critical_violations: 0,
      console_error_count: 0,
    }));

    const result = scoreUsabilityProxies(runs, catalog);
    assert.equal(result.journeys_passed, 8);
    assert.equal(result.journeys_total, 8);
    assert.equal(result.pass_rate, 1);
    assert.equal(result.median_steps, 4);
    assert.equal(result.median_duration_ms, 2200);
    assert.equal(result.dead_end_rate, 0);
    assert.equal(result.keyboard_reachable_rate, 1);
    assert.equal(result.a11y_critical_violations, 0);
    assert.equal(result.console_error_count, 0);
    assert.deepEqual(result.budget_violations, []);
    assert.deepEqual(result.missing_journeys, []);
  });

  it("flags budget, accessibility, console, dead-end, keyboard, and missing-run violations", () => {
    const catalog = loadJourneysCatalog();
    const runs = [
      {
        journey_id: "room-send-and-reply",
        passed: true,
        steps: 9,
        duration_ms: 15000,
        dead_end: false,
        keyboard_reachable: true,
        a11y_critical_violations: 0,
        console_error_count: 0,
      },
      {
        journey_id: "task-delegate-and-inspect",
        passed: true,
        steps: 5,
        duration_ms: 4000,
        dead_end: true,
        keyboard_reachable: false,
        a11y_critical_violations: 2,
        console_error_count: 3,
      },
      {
        journey_id: "approval-card-decision",
        passed: true,
        steps: 3,
        duration_ms: 2000,
        dead_end: false,
        keyboard_reachable: true,
        a11y_critical_violations: 0,
        console_error_count: 0,
      },
    ];

    const result = scoreUsabilityProxies(runs, catalog);
    assert.equal(result.journeys_total, 8);
    assert.equal(result.journeys_passed, 1);
    assert.equal(result.pass_rate, 0.125);
    assert.equal(result.dead_end_rate, 0.3333);
    assert.equal(result.keyboard_reachable_rate, 0.25);
    assert.equal(result.a11y_critical_violations, 2);
    assert.equal(result.console_error_count, 3);
    assert.equal(result.missing_journeys.length, 5);

    const violationKinds = result.budget_violations.map((v) => v.kind);
    assert.ok(violationKinds.includes("steps_budget_exceeded"));
    assert.ok(violationKinds.includes("duration_budget_exceeded"));
    assert.ok(violationKinds.includes("dead_end"));
    assert.ok(violationKinds.includes("keyboard_unreachable"));
    assert.ok(violationKinds.includes("a11y_critical_violations"));
    assert.ok(violationKinds.includes("console_errors"));
    assert.ok(violationKinds.includes("missing_run"));
  });
});

describe("aggregateBlindJudgments", () => {
  it("unblinds A/B winners and 5-dimension rubric scores accurately", () => {
    const revealKey = {
      pairs: {
        p1: {
          pair_id: "p1",
          journey_id: "room-send-and-reply",
          A: "candidate",
          B: "baseline",
        },
        p2: {
          pair_id: "p2",
          journey_id: "approval-card-decision",
          A: "baseline",
          B: "candidate",
        },
        p3: {
          pair_id: "p3",
          journey_id: "global-search-jump-thread",
          A: "baseline",
          B: "candidate",
        },
        p4: {
          pair_id: "p4",
          journey_id: "work-items-triage-and-filter",
          A: "candidate",
          B: "baseline",
        },
      },
    };

    const judgments = [
      {
        pair_id: "p1",
        winner: "A", // candidate wins
        rubric_scores: {
          A: {
            hierarchy_clarity: 5,
            signal_to_noise: 4,
            visual_consistency: 5,
            affordance_discoverability: 4,
            task_completion_clarity: 5,
          },
          B: {
            hierarchy_clarity: 3,
            signal_to_noise: 3,
            visual_consistency: 4,
            affordance_discoverability: 3,
            task_completion_clarity: 4,
          },
        },
      },
      {
        pair_id: "p2",
        winner: "B", // candidate wins
        rubric_scores: {
          A: {
            hierarchy_clarity: 3,
            signal_to_noise: 3,
            visual_consistency: 4,
            affordance_discoverability: 3,
            task_completion_clarity: 3,
          },
          B: {
            hierarchy_clarity: 4,
            signal_to_noise: 5,
            visual_consistency: 4,
            affordance_discoverability: 5,
            task_completion_clarity: 4,
          },
        },
      },
      {
        pair_id: "p3",
        winner: "tie",
        rubric_scores: {
          A: { hierarchy_clarity: 4, signal_to_noise: 4 },
          B: { hierarchy_clarity: 4, signal_to_noise: 4 },
        },
      },
      {
        pair_id: "p4",
        winner: "B", // baseline wins
        rubric_scores: {
          A: { hierarchy_clarity: 3, signal_to_noise: 3 },
          B: { hierarchy_clarity: 4, signal_to_noise: 4 },
        },
      },
    ];

    const agg = aggregateBlindJudgments(judgments, revealKey);
    assert.equal(agg.total_judgments, 4);
    assert.equal(agg.candidate_wins, 2);
    assert.equal(agg.baseline_wins, 1);
    assert.equal(agg.ties, 1);
    // (2 + 0.5*1) / 4 = 0.625
    assert.equal(agg.candidate_win_rate, 0.625);
    assert.equal(agg.candidate_strict_win_rate, 0.5);
    assert.equal(agg.baseline_win_rate, 0.375);
    assert.equal(agg.tie_rate, 0.25);
    // Candidate hierarchy_clarity: (5 + 4 + 4 + 3) / 4 = 4
    assert.equal(agg.rubric_means.hierarchy_clarity, 4);
    // Baseline hierarchy_clarity: (3 + 3 + 4 + 4) / 4 = 3.5
    assert.equal(agg.baseline_rubric_means.hierarchy_clarity, 3.5);
    assert.equal(agg.rubric_deltas.hierarchy_clarity, 0.5);
    assert.equal(agg.position_bias_checks, 0);
    assert.equal(agg.position_bias_detected, false);
  });

  it("detects position-bias inconsistencies across reversed pairs", () => {
    const revealKey = {
      pairs: {
        p_fwd: {
          pair_id: "p_fwd",
          journey_id: "room-send-and-reply",
          A: "candidate",
          B: "baseline",
          counterpart_pair_id: "p_rev",
        },
        p_rev: {
          pair_id: "p_rev",
          journey_id: "room-send-and-reply",
          A: "baseline",
          B: "candidate",
          counterpart_pair_id: "p_fwd",
        },
        q_fwd: {
          pair_id: "q_fwd",
          journey_id: "approval-card-decision",
          A: "candidate",
          B: "baseline",
          counterpart_pair_id: "q_rev",
        },
        q_rev: {
          pair_id: "q_rev",
          journey_id: "approval-card-decision",
          A: "baseline",
          B: "candidate",
          counterpart_pair_id: "q_fwd",
        },
      },
    };

    const agg = aggregateBlindJudgments(
      [
        // Biased: picks "A" in both orders -> candidate then baseline.
        { pair_id: "p_fwd", winner: "A" },
        { pair_id: "p_rev", winner: "A" },
        // Consistent: picks candidate in both orders (A then B).
        { pair_id: "q_fwd", winner: "A" },
        { pair_id: "q_rev", winner: "B" },
      ],
      revealKey,
    );

    assert.equal(agg.position_bias_checks, 2);
    assert.equal(agg.position_consistent_pairs, 1);
    assert.equal(agg.position_consistency_rate, 0.5);
    assert.equal(agg.position_bias_detected, true);
    assert.equal(agg.position_bias_inconsistencies.length, 1);
    assert.equal(
      agg.position_bias_inconsistencies[0].journey_id,
      "room-send-and-reply",
    );
  });

  it("rejects unknown pair_ids and out-of-range rubric scores", () => {
    const revealKey = {
      pairs: {
        p1: { pair_id: "p1", journey_id: "j1", A: "candidate", B: "baseline" },
      },
    };
    assert.throws(
      () =>
        aggregateBlindJudgments(
          [{ pair_id: "unknown", winner: "A" }],
          revealKey,
        ),
      /Unknown pair_id/u,
    );
    assert.throws(
      () =>
        aggregateBlindJudgments(
          [
            {
              pair_id: "p1",
              winner: "A",
              rubric_scores: { A: { hierarchy_clarity: 6 } },
            },
          ],
          revealKey,
        ),
      RangeError,
    );
  });
});

describe("computeCalibrationAgreement", () => {
  it("computes exact agreement and Cohen's kappa without drift above threshold", () => {
    const judgeVerdicts = [
      { pair_id: "p1", unblinded_winner: "candidate" },
      { pair_id: "p2", unblinded_winner: "candidate" },
      { pair_id: "p3", unblinded_winner: "candidate" },
      { pair_id: "p4", unblinded_winner: "baseline" },
      { pair_id: "p5", unblinded_winner: "baseline" },
      { pair_id: "p6", unblinded_winner: "baseline" },
      { pair_id: "p7", unblinded_winner: "tie" },
      { pair_id: "p8", unblinded_winner: "tie" },
      { pair_id: "p9", unblinded_winner: "candidate" },
      { pair_id: "p10", unblinded_winner: "baseline" },
    ];
    const humanJsonl = [
      JSON.stringify({ pair_id: "p1", human_winner: "candidate" }),
      JSON.stringify({ pair_id: "p2", human_winner: "candidate" }),
      JSON.stringify({ pair_id: "p3", human_winner: "candidate" }),
      JSON.stringify({ pair_id: "p4", human_winner: "baseline" }),
      JSON.stringify({ pair_id: "p5", human_winner: "baseline" }),
      JSON.stringify({ pair_id: "p6", human_winner: "baseline" }),
      JSON.stringify({ pair_id: "p7", human_winner: "tie" }),
      JSON.stringify({ pair_id: "p8", human_winner: "tie" }),
      JSON.stringify({ pair_id: "p9", human_winner: "baseline" }),
      JSON.stringify({ pair_id: "p10", human_winner: "candidate" }),
    ].join("\n");

    const cal = computeCalibrationAgreement(judgeVerdicts, humanJsonl);
    // Po = 8/10 = 0.8
    // Marginals identical for both raters: candidate=0.4, baseline=0.4, tie=0.2
    // Pe = 0.16 + 0.16 + 0.04 = 0.36
    // Kappa = (0.8 - 0.36) / (1 - 0.36) = 0.44 / 0.64 = 0.6875
    assert.equal(cal.matched_pairs, 10);
    assert.equal(cal.exact_matches, 8);
    assert.equal(cal.agreement_rate, 0.8);
    assert.equal(cal.expected_chance_agreement, 0.36);
    assert.equal(cal.cohens_kappa, 0.6875);
    assert.equal(cal.threshold, CALIBRATION_DRIFT_THRESHOLD);
    assert.equal(cal.calibration_drift, false);
    assert.equal(cal.disagreements.length, 2);
  });

  it("flags calibration_drift when agreement drops below 0.75", () => {
    const judgeVerdicts = [
      { pair_id: "p1", unblinded_winner: "candidate" },
      { pair_id: "p2", unblinded_winner: "candidate" },
      { pair_id: "p3", unblinded_winner: "candidate" },
      { pair_id: "p4", unblinded_winner: "baseline" },
      { pair_id: "p5", unblinded_winner: "tie" },
    ];
    const humanEntries = [
      { pair_id: "p1", human_winner: "candidate" },
      { pair_id: "p2", human_winner: "baseline" },
      { pair_id: "p3", human_winner: "candidate" },
      { pair_id: "p4", human_winner: "candidate" },
      { pair_id: "p5", human_winner: "tie" },
    ];

    const cal = computeCalibrationAgreement(judgeVerdicts, humanEntries);
    assert.equal(cal.agreement_rate, 0.6);
    assert.equal(cal.calibration_drift, true);
    assert.equal(cal.disagreements.length, 2);
  });

  it("handles constant-class perfect agreement and malformed JSONL cleanly", () => {
    const perfectConstant = computeCalibrationAgreement(
      [
        { journey_id: "j1", unblinded_winner: "tie" },
        { journey_id: "j2", unblinded_winner: "tie" },
      ],
      [
        { journey_id: "j1", human_winner: "tie" },
        { journey_id: "j2", human_winner: "tie" },
      ],
    );
    assert.equal(perfectConstant.agreement_rate, 1);
    assert.equal(perfectConstant.cohens_kappa, 1);
    assert.equal(perfectConstant.calibration_drift, false);

    assert.throws(
      () => parseCalibrationLogJsonl('{"pair_id":"p1"}\n{broken'),
      /line 2/u,
    );
  });

  it("keeps blind A/B/tie label domain consistent even when a tie row disagrees with an A/B verdict", () => {
    const aggregatedVerdicts = [
      { pair_id: "p1", raw_winner: "A", unblinded_winner: "candidate" },
      { pair_id: "p2", raw_winner: "B", unblinded_winner: "baseline" },
      { pair_id: "p3", raw_winner: "A", unblinded_winner: "candidate" },
      { pair_id: "p4", raw_winner: "B", unblinded_winner: "candidate" },
    ];
    const humanBlindLog = [
      { pair_id: "p1", human_winner: "A" },
      { pair_id: "p2", human_winner: "B" },
      { pair_id: "p3", human_winner: "tie" },
      { pair_id: "p4", human_winner: "B" },
    ];

    const cal = computeCalibrationAgreement(aggregatedVerdicts, humanBlindLog);
    assert.equal(cal.matched_pairs, 4);
    assert.equal(cal.exact_matches, 3);
    assert.equal(cal.agreement_rate, 0.75);
    assert.equal(cal.calibration_drift, false);
    assert.deepEqual(cal.disagreements, [
      { key: "p3", judge_winner: "A", human_winner: "tie" },
    ]);
    // Marginals over {A, B, tie}: judge=(0.5, 0.5, 0), human=(0.25, 0.5, 0.25)
    // Pe = 0.5*0.25 + 0.5*0.5 + 0 = 0.375; Kappa = (0.75 - 0.375) / (1 - 0.375) = 0.6
    assert.equal(cal.expected_chance_agreement, 0.375);
    assert.equal(cal.cohens_kappa, 0.6);
  });
});

describe("buildUxJudgeReport and blind-judge CLI end-to-end", () => {
  it("runs prepare -> aggregate -> calibrate -> report via CLI and emits canonical ux-judge-report.json", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-ux-judge-test-"));
    try {
      const catalog = loadJourneysCatalog();
      const baselinePath = path.join(tmpDir, "baseline.json");
      const candidatePath = path.join(tmpDir, "candidate.json");
      const packPath = path.join(tmpDir, "blind-pack.json");
      const revealPath = path.join(tmpDir, "reveal-key.json");
      const judgmentsPath = path.join(tmpDir, "judgments.json");
      const aggPath = path.join(tmpDir, "aggregated.json");
      const humanLogPath = path.join(tmpDir, "calibration-log.jsonl");
      const calPath = path.join(tmpDir, "calibration.json");
      const runsPath = path.join(tmpDir, "runs.json");
      const reportPath = path.join(tmpDir, "ux-judge-report.json");

      writeFileSync(
        baselinePath,
        JSON.stringify(
          makeManifest("baseline", {
            version: "1.0.0-base",
            branch: "oldwinter/main",
            commit_sha: "aaaaaaa1111111",
            run_id: "base-run-1",
          }),
        ),
      );
      writeFileSync(
        candidatePath,
        JSON.stringify(
          makeManifest("candidate", {
            version: "1.0.1-cand",
            branch: "feat/ux-2",
            commit_sha: "bbbbbbb2222222",
            run_id: "cand-run-2",
          }),
        ),
      );

      // 1. prepare
      const prepStdout = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "prepare",
          "--baseline",
          baselinePath,
          "--candidate",
          candidatePath,
          "--seed",
          "weekly-2026-w49",
          "--pack-out",
          packPath,
          "--reveal-out",
          revealPath,
        ],
        { encoding: "utf8" },
      );
      const prepSummary = JSON.parse(prepStdout);
      assert.equal(prepSummary.pair_count, 8);
      assert.equal(prepStdout.includes("aaaaaaa1111111"), false);

      const blindPack = JSON.parse(readFileSync(packPath, "utf8"));
      const revealKey = JSON.parse(readFileSync(revealPath, "utf8"));
      assert.equal(blindPack.pairs.length, 8);

      // Simulate a judge that picks the true candidate on 6 pairs and ties on 2.
      const judgments = blindPack.pairs.map((pair, idx) => {
        const rev = revealKey.pairs[pair.pair_id];
        const candidateSlot = rev.A === "candidate" ? "A" : "B";
        const baselineSlot = candidateSlot === "A" ? "B" : "A";
        return {
          pair_id: pair.pair_id,
          winner: idx < 6 ? candidateSlot : "tie",
          rubric_scores: {
            [candidateSlot]: {
              hierarchy_clarity: 4.5,
              signal_to_noise: 4.5,
              visual_consistency: 4.0,
              affordance_discoverability: 4.5,
              task_completion_clarity: 4.5,
            },
            [baselineSlot]: {
              hierarchy_clarity: 3.5,
              signal_to_noise: 3.5,
              visual_consistency: 3.5,
              affordance_discoverability: 3.5,
              task_completion_clarity: 3.5,
            },
          },
        };
      });
      writeFileSync(judgmentsPath, JSON.stringify({ judgments }), "utf8");

      // 2. aggregate
      execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "aggregate",
          "--judgments",
          judgmentsPath,
          "--reveal",
          revealPath,
          "--out",
          aggPath,
        ],
        { encoding: "utf8" },
      );
      const agg = JSON.parse(readFileSync(aggPath, "utf8"));
      assert.equal(agg.candidate_wins, 6);
      assert.equal(agg.ties, 2);
      assert.equal(agg.candidate_win_rate, 0.875);

      // 3. calibrate on 5 weekly pairs (4/5 agree -> 0.8 >= 0.75, no drift)
      const humanRows = agg.verdicts.slice(0, 5).map((verdict, idx) => ({
        pair_id: verdict.pair_id,
        journey_id: verdict.journey_id,
        human_winner: idx === 0 ? "baseline" : verdict.unblinded_winner,
        recorded_at: "2026-12-05T03:00:00Z",
      }));
      writeFileSync(
        humanLogPath,
        `${humanRows.map((row) => JSON.stringify(row)).join("\n")}\n`,
        "utf8",
      );

      execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "calibrate",
          "--judgments",
          aggPath,
          "--human-log",
          humanLogPath,
          "--out",
          calPath,
        ],
        { encoding: "utf8" },
      );
      const cal = JSON.parse(readFileSync(calPath, "utf8"));
      assert.equal(cal.matched_pairs, 5);
      assert.equal(cal.agreement_rate, 0.8);
      assert.equal(cal.calibration_drift, false);

      // 4. report
      const runs = catalog.journeys.map((journey) => ({
        journey_id: journey.id,
        passed: true,
        steps: 4,
        duration_ms: 2000,
        dead_end: false,
        keyboard_reachable: true,
        a11y_critical_violations: 0,
        console_error_count: 0,
      }));
      writeFileSync(runsPath, JSON.stringify({ runs }), "utf8");

      const reportStdout = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "report",
          "--runs",
          runsPath,
          "--judgments",
          judgmentsPath,
          "--reveal",
          revealPath,
          "--human-log",
          humanLogPath,
          "--now",
          "2026-12-05T04:00:00Z",
          "--out",
          reportPath,
        ],
        { encoding: "utf8" },
      );
      const report = JSON.parse(reportStdout);
      assert.deepEqual(report, JSON.parse(readFileSync(reportPath, "utf8")));
      assert.equal(report.schema_version, SCHEMA_VERSION);
      assert.equal(report.measured_at, "2026-12-05T04:00:00.000Z");
      assert.equal(report.usability.pass_rate, 1);
      assert.equal(report.usability.a11y_critical_violations, 0);
      assert.equal(report.blind_ab.candidate_win_rate, 0.875);
      assert.equal(report.blind_ab.rubric_means.hierarchy_clarity, 4.5);
      assert.equal(report.blind_ab.human_calibration_agreement, 0.8);
      assert.equal(report.blind_ab.calibration_drift, false);
      assert.equal(report.calibration.agreement_rate, 0.8);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds a valid report when optional sections are omitted", () => {
    const report = buildUxJudgeReport({
      measuredAt: "2026-12-05T05:00:00Z",
    });
    assert.equal(report.schema_version, 1);
    assert.equal(report.usability.pass_rate, null);
    assert.equal(report.blind_ab.candidate_win_rate, null);
    assert.equal(report.blind_ab.human_calibration_agreement, null);
    assert.equal(report.calibration.matched_pairs, 0);
  });
});
