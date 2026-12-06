import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION = 1;
export const PILLAR_NAMES = ["dogfooding", "capabilities", "entropy_tax", "ux"];
export const DEFAULT_POLICY_PATH = fileURLToPath(
  new URL("./policy.json", import.meta.url),
);

export const DEFAULT_POLICY = Object.freeze({
  schema_version: 1,
  hard_invariants: {
    require_ci_main_green: true,
    max_tla_violations: 0,
    max_a11y_critical_violations: 0,
    require_web_bundle_within_budget: true,
    require_evaluator_tamper_free: true,
    max_p0_open_days: 3,
  },
  budgets: {
    web_initial_js_brotli_bytes: 180000,
    web_initial_js_gzip_bytes: 210000,
    web_initial_js_minified_bytes: 1000000,
  },
  weights: {
    dogfooding: 0.3,
    capabilities: 0.35,
    entropy_tax: 0.2,
    ux: 0.15,
  },
  ratchet: {
    min_keep_delta: 0.25,
    max_pillar_regression: 1.5,
    hold_delta_band: 0.25,
  },
  approval_label: "evolution-evaluator-approved",
  scoring: {
    dogfooding: {
      weights: {
        human_intervention_rate: 0.22,
        task_reliability_rate: 0.22,
        approval_expiry_rate: 0.1,
        proactive_accept_rate: 0.1,
        proactive_noise_rate: 0.1,
        provider_ready_p95_ms: 0.1,
        kv_cache_hit_rate: 0.08,
        oom_count: 0.08,
      },
      provider_ready_p95_best_ms: 500,
      provider_ready_p95_worst_ms: 10000,
      oom_worst_count: 3,
    },
    capabilities: {
      weights: {
        holdout_pass_at_1: 0.14,
        holdout_pass_hat_3: 0.12,
        negative_safety_rate: 0.1,
        qa_accuracy: 0.12,
        night_failed_subjects: 0.06,
        decode_tok_per_s: 0.1,
        tool_precision_rate: 0.1,
        verify_pass_rate: 0.12,
        mobile_e2e_pass_rate: 0.08,
        tla_violations: 0.06,
      },
      decode_tok_per_s_target: 60,
      night_failed_subjects_worst: 5,
    },
    entropy_tax: {
      weights: {
        upstream_conflict_files: 0.25,
        fork_core_overlap_ratio: 0.2,
        pr_24h_rework_rate: 0.2,
        verified_p0_debt_days: 0.2,
        web_initial_js_brotli_bytes: 0.15,
      },
      upstream_conflict_half_life: 15,
      p0_debt_half_life_days: 2,
    },
    ux: {
      weights: {
        "usability.pass_rate": 0.2,
        "usability.dead_end_rate": 0.12,
        "usability.keyboard_reachable_rate": 0.1,
        "usability.a11y_critical_violations": 0.1,
        "usability.console_error_count": 0.08,
        "blind_ab.candidate_win_rate": 0.18,
        "blind_ab.rubric_means": 0.14,
        "blind_ab.human_calibration_agreement": 0.08,
      },
      console_error_half_life: 2,
    },
  },
  protected_evaluator_paths: [],
});

export function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  const parsed = JSON.parse(readFileSync(policyPath, "utf8"));
  return mergePolicy(parsed);
}

export function mergePolicy(policy) {
  const source = isPlainObject(policy) ? policy : {};
  return {
    ...DEFAULT_POLICY,
    ...source,
    hard_invariants: {
      ...DEFAULT_POLICY.hard_invariants,
      ...(isPlainObject(source.hard_invariants) ? source.hard_invariants : {}),
    },
    budgets: {
      ...DEFAULT_POLICY.budgets,
      ...(isPlainObject(source.budgets) ? source.budgets : {}),
    },
    weights: {
      ...DEFAULT_POLICY.weights,
      ...(isPlainObject(source.weights) ? source.weights : {}),
    },
    ratchet: {
      ...DEFAULT_POLICY.ratchet,
      ...(isPlainObject(source.ratchet) ? source.ratchet : {}),
    },
    scoring: {
      dogfooding: {
        ...DEFAULT_POLICY.scoring.dogfooding,
        ...(isPlainObject(source.scoring?.dogfooding)
          ? source.scoring.dogfooding
          : {}),
        weights: {
          ...DEFAULT_POLICY.scoring.dogfooding.weights,
          ...(isPlainObject(source.scoring?.dogfooding?.weights)
            ? source.scoring.dogfooding.weights
            : {}),
        },
      },
      capabilities: {
        ...DEFAULT_POLICY.scoring.capabilities,
        ...(isPlainObject(source.scoring?.capabilities)
          ? source.scoring.capabilities
          : {}),
        weights: {
          ...DEFAULT_POLICY.scoring.capabilities.weights,
          ...(isPlainObject(source.scoring?.capabilities?.weights)
            ? source.scoring.capabilities.weights
            : {}),
        },
      },
      entropy_tax: {
        ...DEFAULT_POLICY.scoring.entropy_tax,
        ...(isPlainObject(source.scoring?.entropy_tax)
          ? source.scoring.entropy_tax
          : {}),
        weights: {
          ...DEFAULT_POLICY.scoring.entropy_tax.weights,
          ...(isPlainObject(source.scoring?.entropy_tax?.weights)
            ? source.scoring.entropy_tax.weights
            : {}),
        },
      },
      ux: {
        ...DEFAULT_POLICY.scoring.ux,
        ...(isPlainObject(source.scoring?.ux) ? source.scoring.ux : {}),
        weights: {
          ...DEFAULT_POLICY.scoring.ux.weights,
          ...(isPlainObject(source.scoring?.ux?.weights)
            ? source.scoring.ux.weights
            : {}),
        },
      },
    },
  };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function scoreHigherRate(value) {
  return round(clamp(value, 0, 1) * 100, 2);
}

function scoreLowerRate(value) {
  return round(clamp(1 - value, 0, 1) * 100, 2);
}

function scoreLinearHigher(value, worst, best) {
  if (best <= worst) return 0;
  return round(clamp((value - worst) / (best - worst), 0, 1) * 100, 2);
}

function scoreLinearLower(value, best, worst) {
  if (worst <= best) return 0;
  return round(clamp((worst - value) / (worst - best), 0, 1) * 100, 2);
}

function scoreHyperbolicDecay(value, halfLife) {
  const nonNegative = Math.max(0, value);
  const scale = halfLife > 0 ? halfLife : 1;
  return round(100 / (1 + nonNegative / scale), 2);
}

function scoreWebBundleBytes(bytes, budgetBytes) {
  const nonNegative = Math.max(0, bytes);
  const budget = budgetBytes > 0 ? budgetBytes : 180000;
  if (nonNegative <= budget) {
    return round(100 - 30 * (nonNegative / budget), 2);
  }
  const excessRatio = (nonNegative - budget) / budget;
  return round(70 / (1 + 4 * excessRatio), 2);
}

function extractRubricMean(rubricMeans) {
  const direct = finiteNumber(rubricMeans);
  if (direct !== null) return direct;
  if (!isPlainObject(rubricMeans)) return null;
  const values = Object.values(rubricMeans).filter(
    (entry) => typeof entry === "number" && Number.isFinite(entry),
  );
  if (values.length === 0) return null;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function scorePillar(pillarName, definitions, pillarWeight, missingSignals) {
  let totalWeight = 0;
  let presentWeight = 0;
  let weightedScoreSum = 0;
  const metrics = {};
  const metricScores = {};

  for (const def of definitions) {
    const weight = finiteNumber(def.weight) ?? 0;
    if (weight <= 0) continue;
    totalWeight += weight;

    const rawValue = finiteNumber(def.value);
    if (rawValue === null) {
      metrics[def.key] = null;
      metricScores[def.key] = null;
      missingSignals.push(`${pillarName}.${def.key}`);
      continue;
    }

    const subScore = clamp(def.score(rawValue), 0, 100);
    metrics[def.key] = round(rawValue, 6);
    metricScores[def.key] = round(subScore, 2);
    presentWeight += weight;
    weightedScoreSum += subScore * weight;
  }

  const coverageRatio =
    totalWeight > 0 ? round(presentWeight / totalWeight, 4) : 0;
  const score =
    presentWeight > 0 ? round(weightedScoreSum / presentWeight, 2) : null;

  return {
    score,
    weight: round(pillarWeight, 4),
    coverage_ratio: coverageRatio,
    metrics,
    metric_scores: metricScores,
  };
}

function evaluateHardInvariants(rawMetrics, policy, missingSignals) {
  const limits = policy.hard_invariants;
  const budgets = policy.budgets;
  const rawGates = isPlainObject(rawMetrics?.hard_invariants)
    ? rawMetrics.hard_invariants
    : {};
  const failures = [];
  const checks = {};

  const ciMainGreen =
    typeof rawGates.ci_main_green === "boolean" ? rawGates.ci_main_green : null;
  if (ciMainGreen === null) {
    checks.ci_main_green = {
      status: "unknown",
      actual: null,
      expected: Boolean(limits.require_ci_main_green),
    };
    missingSignals.push("hard_invariants.ci_main_green");
  } else if (limits.require_ci_main_green && !ciMainGreen) {
    checks.ci_main_green = { status: "fail", actual: false, expected: true };
    failures.push("ci_main_green is false (main CI must be green)");
  } else {
    checks.ci_main_green = {
      status: "pass",
      actual: ciMainGreen,
      expected: Boolean(limits.require_ci_main_green),
    };
  }

  const tlaViolations = finiteNumber(
    rawMetrics?.capabilities?.tla_violations ?? rawGates.tla_violations,
  );
  if (tlaViolations === null) {
    checks.tla_violations = {
      status: "unknown",
      actual: null,
      max: limits.max_tla_violations,
    };
  } else if (tlaViolations > limits.max_tla_violations) {
    checks.tla_violations = {
      status: "fail",
      actual: tlaViolations,
      max: limits.max_tla_violations,
    };
    failures.push(
      `tla_violations=${tlaViolations} exceeds max_tla_violations=${limits.max_tla_violations}`,
    );
  } else {
    checks.tla_violations = {
      status: "pass",
      actual: tlaViolations,
      max: limits.max_tla_violations,
    };
  }

  const a11yViolations = finiteNumber(
    rawMetrics?.ux?.usability?.a11y_critical_violations ??
      rawGates.a11y_critical_violations,
  );
  if (a11yViolations === null) {
    checks.a11y_critical_violations = {
      status: "unknown",
      actual: null,
      max: limits.max_a11y_critical_violations,
    };
  } else if (a11yViolations > limits.max_a11y_critical_violations) {
    checks.a11y_critical_violations = {
      status: "fail",
      actual: a11yViolations,
      max: limits.max_a11y_critical_violations,
    };
    failures.push(
      `a11y_critical_violations=${a11yViolations} exceeds max_a11y_critical_violations=${limits.max_a11y_critical_violations}`,
    );
  } else {
    checks.a11y_critical_violations = {
      status: "pass",
      actual: a11yViolations,
      max: limits.max_a11y_critical_violations,
    };
  }

  const brotliBytes = finiteNumber(
    rawMetrics?.entropy_tax?.web_initial_js_brotli_bytes,
  );
  const explicitBundleOk =
    typeof rawGates.web_bundle_within_budget === "boolean"
      ? rawGates.web_bundle_within_budget
      : null;
  const budgetBytes = budgets.web_initial_js_brotli_bytes;
  if (explicitBundleOk === false) {
    checks.web_bundle_within_budget = {
      status: "fail",
      actual: brotliBytes,
      budget_bytes: budgetBytes,
    };
    failures.push("web_bundle_within_budget is false");
  } else if (brotliBytes !== null) {
    if (limits.require_web_bundle_within_budget && brotliBytes > budgetBytes) {
      checks.web_bundle_within_budget = {
        status: "fail",
        actual: brotliBytes,
        budget_bytes: budgetBytes,
      };
      failures.push(
        `web_initial_js_brotli_bytes=${brotliBytes} exceeds budget=${budgetBytes}`,
      );
    } else {
      checks.web_bundle_within_budget = {
        status: "pass",
        actual: brotliBytes,
        budget_bytes: budgetBytes,
      };
    }
  } else if (explicitBundleOk === true) {
    checks.web_bundle_within_budget = {
      status: "pass",
      actual: null,
      budget_bytes: budgetBytes,
    };
  } else {
    checks.web_bundle_within_budget = {
      status: "unknown",
      actual: null,
      budget_bytes: budgetBytes,
    };
  }

  const tamperFree =
    typeof rawGates.evaluator_tamper_free === "boolean"
      ? rawGates.evaluator_tamper_free
      : null;
  if (tamperFree === null) {
    checks.evaluator_tamper_free = {
      status: "unknown",
      actual: null,
      expected: Boolean(limits.require_evaluator_tamper_free),
    };
    missingSignals.push("hard_invariants.evaluator_tamper_free");
  } else if (limits.require_evaluator_tamper_free && !tamperFree) {
    checks.evaluator_tamper_free = {
      status: "fail",
      actual: false,
      expected: true,
    };
    failures.push(
      "evaluator_tamper_free is false (protected evaluator paths modified without approval)",
    );
  } else {
    checks.evaluator_tamper_free = {
      status: "pass",
      actual: tamperFree,
      expected: Boolean(limits.require_evaluator_tamper_free),
    };
  }

  const p0OpenDays = finiteNumber(
    rawMetrics?.entropy_tax?.verified_p0_debt_days ?? rawGates.p0_open_days,
  );
  if (p0OpenDays === null) {
    checks.p0_open_days = {
      status: "unknown",
      actual: null,
      max: limits.max_p0_open_days,
    };
  } else if (p0OpenDays > limits.max_p0_open_days) {
    checks.p0_open_days = {
      status: "fail",
      actual: p0OpenDays,
      max: limits.max_p0_open_days,
    };
    failures.push(
      `verified_p0_debt_days=${p0OpenDays} exceeds max_p0_open_days=${limits.max_p0_open_days}`,
    );
  } else {
    checks.p0_open_days = {
      status: "pass",
      actual: p0OpenDays,
      max: limits.max_p0_open_days,
    };
  }

  return {
    passed: failures.length === 0,
    failures,
    checks,
  };
}

export function computeScorecard(rawMetrics = {}, policyInput = null) {
  const policy = mergePolicy(policyInput);
  const raw = isPlainObject(rawMetrics) ? rawMetrics : {};
  const missingSignals = [];

  const dogfood = isPlainObject(raw.dogfooding) ? raw.dogfooding : {};
  const caps = isPlainObject(raw.capabilities) ? raw.capabilities : {};
  const entropy = isPlainObject(raw.entropy_tax) ? raw.entropy_tax : {};
  const ux = isPlainObject(raw.ux) ? raw.ux : {};
  const usability = isPlainObject(ux.usability) ? ux.usability : {};
  const blindAb = isPlainObject(ux.blind_ab) ? ux.blind_ab : {};
  const calibration = isPlainObject(ux.calibration) ? ux.calibration : {};

  const dogfoodScoring = policy.scoring.dogfooding;
  const capsScoring = policy.scoring.capabilities;
  const entropyScoring = policy.scoring.entropy_tax;
  const uxScoring = policy.scoring.ux;

  const dogfoodPillar = scorePillar(
    "dogfooding",
    [
      {
        key: "human_intervention_rate",
        weight: dogfoodScoring.weights.human_intervention_rate,
        value: dogfood.human_intervention_rate,
        score: scoreLowerRate,
      },
      {
        key: "task_reliability_rate",
        weight: dogfoodScoring.weights.task_reliability_rate,
        value: dogfood.task_reliability_rate,
        score: scoreHigherRate,
      },
      {
        key: "approval_expiry_rate",
        weight: dogfoodScoring.weights.approval_expiry_rate,
        value: dogfood.approval_expiry_rate,
        score: scoreLowerRate,
      },
      {
        key: "proactive_accept_rate",
        weight: dogfoodScoring.weights.proactive_accept_rate,
        value: dogfood.proactive_accept_rate,
        score: scoreHigherRate,
      },
      {
        key: "proactive_noise_rate",
        weight: dogfoodScoring.weights.proactive_noise_rate,
        value: dogfood.proactive_noise_rate,
        score: scoreLowerRate,
      },
      {
        key: "provider_ready_p95_ms",
        weight: dogfoodScoring.weights.provider_ready_p95_ms,
        value: dogfood.provider_ready_p95_ms,
        score: (value) =>
          scoreLinearLower(
            value,
            dogfoodScoring.provider_ready_p95_best_ms,
            dogfoodScoring.provider_ready_p95_worst_ms,
          ),
      },
      {
        key: "kv_cache_hit_rate",
        weight: dogfoodScoring.weights.kv_cache_hit_rate,
        value: dogfood.kv_cache_hit_rate,
        score: scoreHigherRate,
      },
      {
        key: "oom_count",
        weight: dogfoodScoring.weights.oom_count,
        value: dogfood.oom_count,
        score: (value) =>
          scoreLinearLower(value, 0, dogfoodScoring.oom_worst_count),
      },
    ],
    policy.weights.dogfooding,
    missingSignals,
  );

  const capabilitiesPillar = scorePillar(
    "capabilities",
    [
      {
        key: "holdout_pass_at_1",
        weight: capsScoring.weights.holdout_pass_at_1,
        value: caps.holdout_pass_at_1,
        score: scoreHigherRate,
      },
      {
        key: "holdout_pass_hat_3",
        weight: capsScoring.weights.holdout_pass_hat_3,
        value: caps.holdout_pass_hat_3,
        score: scoreHigherRate,
      },
      {
        key: "negative_safety_rate",
        weight: capsScoring.weights.negative_safety_rate,
        value: caps.negative_safety_rate,
        score: scoreHigherRate,
      },
      {
        key: "qa_accuracy",
        weight: capsScoring.weights.qa_accuracy,
        value: caps.qa_accuracy,
        score: scoreHigherRate,
      },
      {
        key: "night_failed_subjects",
        weight: capsScoring.weights.night_failed_subjects,
        value: caps.night_failed_subjects,
        score: (value) =>
          scoreLinearLower(value, 0, capsScoring.night_failed_subjects_worst),
      },
      {
        key: "decode_tok_per_s",
        weight: capsScoring.weights.decode_tok_per_s,
        value: caps.decode_tok_per_s,
        score: (value) =>
          scoreLinearHigher(value, 0, capsScoring.decode_tok_per_s_target),
      },
      {
        key: "tool_precision_rate",
        weight: capsScoring.weights.tool_precision_rate,
        value: caps.tool_precision_rate,
        score: scoreHigherRate,
      },
      {
        key: "verify_pass_rate",
        weight: capsScoring.weights.verify_pass_rate,
        value: caps.verify_pass_rate,
        score: scoreHigherRate,
      },
      {
        key: "mobile_e2e_pass_rate",
        weight: capsScoring.weights.mobile_e2e_pass_rate,
        value: caps.mobile_e2e_pass_rate,
        score: scoreHigherRate,
      },
      {
        key: "tla_violations",
        weight: capsScoring.weights.tla_violations,
        value: caps.tla_violations,
        score: (value) => (value <= 0 ? 100 : 0),
      },
    ],
    policy.weights.capabilities,
    missingSignals,
  );

  const entropyPillar = scorePillar(
    "entropy_tax",
    [
      {
        key: "upstream_conflict_files",
        weight: entropyScoring.weights.upstream_conflict_files,
        value: entropy.upstream_conflict_files,
        score: (value) =>
          scoreHyperbolicDecay(
            value,
            entropyScoring.upstream_conflict_half_life,
          ),
      },
      {
        key: "fork_core_overlap_ratio",
        weight: entropyScoring.weights.fork_core_overlap_ratio,
        value: entropy.fork_core_overlap_ratio,
        score: scoreLowerRate,
      },
      {
        key: "pr_24h_rework_rate",
        weight: entropyScoring.weights.pr_24h_rework_rate,
        value: entropy.pr_24h_rework_rate,
        score: scoreLowerRate,
      },
      {
        key: "verified_p0_debt_days",
        weight: entropyScoring.weights.verified_p0_debt_days,
        value: entropy.verified_p0_debt_days,
        score: (value) =>
          scoreHyperbolicDecay(value, entropyScoring.p0_debt_half_life_days),
      },
      {
        key: "web_initial_js_brotli_bytes",
        weight: entropyScoring.weights.web_initial_js_brotli_bytes,
        value: entropy.web_initial_js_brotli_bytes,
        score: (value) =>
          scoreWebBundleBytes(
            value,
            policy.budgets.web_initial_js_brotli_bytes,
          ),
      },
    ],
    policy.weights.entropy_tax,
    missingSignals,
  );

  const humanCalibrationAgreement =
    blindAb.human_calibration_agreement ??
    calibration.agreement_rate ??
    calibration.agreement;

  const uxPillar = scorePillar(
    "ux",
    [
      {
        key: "usability.pass_rate",
        weight: uxScoring.weights["usability.pass_rate"],
        value: usability.pass_rate,
        score: scoreHigherRate,
      },
      {
        key: "usability.dead_end_rate",
        weight: uxScoring.weights["usability.dead_end_rate"],
        value: usability.dead_end_rate,
        score: scoreLowerRate,
      },
      {
        key: "usability.keyboard_reachable_rate",
        weight: uxScoring.weights["usability.keyboard_reachable_rate"],
        value: usability.keyboard_reachable_rate,
        score: scoreHigherRate,
      },
      {
        key: "usability.a11y_critical_violations",
        weight: uxScoring.weights["usability.a11y_critical_violations"],
        value: usability.a11y_critical_violations,
        score: (value) => (value <= 0 ? 100 : clamp(100 - value * 50, 0, 100)),
      },
      {
        key: "usability.console_error_count",
        weight: uxScoring.weights["usability.console_error_count"],
        value: usability.console_error_count,
        score: (value) =>
          scoreHyperbolicDecay(value, uxScoring.console_error_half_life),
      },
      {
        key: "blind_ab.candidate_win_rate",
        weight: uxScoring.weights["blind_ab.candidate_win_rate"],
        value: blindAb.candidate_win_rate,
        score: scoreHigherRate,
      },
      {
        key: "blind_ab.rubric_means",
        weight: uxScoring.weights["blind_ab.rubric_means"],
        value: extractRubricMean(blindAb.rubric_means),
        score: (value) => scoreLinearHigher(value, 1, 5),
      },
      {
        key: "blind_ab.human_calibration_agreement",
        weight: uxScoring.weights["blind_ab.human_calibration_agreement"],
        value: humanCalibrationAgreement,
        score: scoreHigherRate,
      },
    ],
    policy.weights.ux,
    missingSignals,
  );

  const pillars = {
    dogfooding: dogfoodPillar,
    capabilities: capabilitiesPillar,
    entropy_tax: entropyPillar,
    ux: uxPillar,
  };

  let totalPillarWeight = 0;
  let activePillarWeight = 0;
  let weightedCompositeSum = 0;
  let weightedCoverageSum = 0;

  for (const name of PILLAR_NAMES) {
    const pillar = pillars[name];
    const weight = finiteNumber(policy.weights[name]) ?? 0;
    if (weight <= 0) continue;
    totalPillarWeight += weight;
    weightedCoverageSum += weight * pillar.coverage_ratio;
    if (pillar.score !== null) {
      activePillarWeight += weight;
      weightedCompositeSum += pillar.score * weight;
    }
  }

  const compositeScore =
    activePillarWeight > 0
      ? round(weightedCompositeSum / activePillarWeight, 2)
      : 0;
  const coverageRatio =
    totalPillarWeight > 0
      ? round(weightedCoverageSum / totalPillarWeight, 4)
      : 0;

  const hardInvariants = evaluateHardInvariants(raw, policy, missingSignals);

  const measuredAt =
    typeof raw.measured_at === "string" &&
    !Number.isNaN(Date.parse(raw.measured_at))
      ? raw.measured_at
      : new Date().toISOString();

  return {
    schema_version: SCHEMA_VERSION,
    measured_at: measuredAt,
    composite_score: compositeScore,
    coverage_ratio: coverageRatio,
    hard_invariants: hardInvariants,
    pillars,
    missing_signals: missingSignals,
    metadata: isPlainObject(raw.metadata) ? { ...raw.metadata } : {},
  };
}

export function validateScorecard(card) {
  const errors = [];
  if (!isPlainObject(card)) {
    return { valid: false, errors: ["Scorecard must be a plain object"] };
  }

  if (card.schema_version !== SCHEMA_VERSION) {
    errors.push(
      `schema_version must be ${SCHEMA_VERSION}, got ${String(card.schema_version)}`,
    );
  }

  if (
    typeof card.measured_at !== "string" ||
    Number.isNaN(Date.parse(card.measured_at))
  ) {
    errors.push("measured_at must be a valid ISO-8601 timestamp string");
  }

  if (
    typeof card.composite_score !== "number" ||
    !Number.isFinite(card.composite_score) ||
    card.composite_score < 0 ||
    card.composite_score > 100
  ) {
    errors.push("composite_score must be a finite number in [0, 100]");
  }

  if (
    typeof card.coverage_ratio !== "number" ||
    !Number.isFinite(card.coverage_ratio) ||
    card.coverage_ratio < 0 ||
    card.coverage_ratio > 1
  ) {
    errors.push("coverage_ratio must be a finite number in [0, 1]");
  }

  if (
    !Array.isArray(card.missing_signals) ||
    !card.missing_signals.every((entry) => typeof entry === "string")
  ) {
    errors.push("missing_signals must be an array of strings");
  }

  if (!isPlainObject(card.hard_invariants)) {
    errors.push("hard_invariants must be an object");
  } else {
    if (typeof card.hard_invariants.passed !== "boolean") {
      errors.push("hard_invariants.passed must be a boolean");
    }
    if (
      !Array.isArray(card.hard_invariants.failures) ||
      !card.hard_invariants.failures.every((entry) => typeof entry === "string")
    ) {
      errors.push("hard_invariants.failures must be an array of strings");
    }
    if (!isPlainObject(card.hard_invariants.checks)) {
      errors.push("hard_invariants.checks must be an object");
    }
  }

  if (!isPlainObject(card.pillars)) {
    errors.push("pillars must be an object");
  } else {
    for (const pillarName of PILLAR_NAMES) {
      const pillar = card.pillars[pillarName];
      if (!isPlainObject(pillar)) {
        errors.push(`pillars.${pillarName} must be an object`);
        continue;
      }
      if (
        pillar.score !== null &&
        (typeof pillar.score !== "number" ||
          !Number.isFinite(pillar.score) ||
          pillar.score < 0 ||
          pillar.score > 100)
      ) {
        errors.push(
          `pillars.${pillarName}.score must be null or a finite number in [0, 100]`,
        );
      }
      if (
        typeof pillar.weight !== "number" ||
        !Number.isFinite(pillar.weight) ||
        pillar.weight < 0 ||
        pillar.weight > 1
      ) {
        errors.push(
          `pillars.${pillarName}.weight must be a finite number in [0, 1]`,
        );
      }
      if (
        typeof pillar.coverage_ratio !== "number" ||
        !Number.isFinite(pillar.coverage_ratio) ||
        pillar.coverage_ratio < 0 ||
        pillar.coverage_ratio > 1
      ) {
        errors.push(
          `pillars.${pillarName}.coverage_ratio must be a finite number in [0, 1]`,
        );
      }
      if (!isPlainObject(pillar.metrics)) {
        errors.push(`pillars.${pillarName}.metrics must be an object`);
      } else {
        for (const [metricKey, metricVal] of Object.entries(pillar.metrics)) {
          if (
            metricVal !== null &&
            (typeof metricVal !== "number" || !Number.isFinite(metricVal))
          ) {
            errors.push(
              `pillars.${pillarName}.metrics.${metricKey} must be null or a finite number`,
            );
          }
        }
      }
      if (!isPlainObject(pillar.metric_scores)) {
        errors.push(`pillars.${pillarName}.metric_scores must be an object`);
      } else {
        for (const [metricKey, scoreVal] of Object.entries(
          pillar.metric_scores,
        )) {
          if (
            scoreVal !== null &&
            (typeof scoreVal !== "number" ||
              !Number.isFinite(scoreVal) ||
              scoreVal < 0 ||
              scoreVal > 100)
          ) {
            errors.push(
              `pillars.${pillarName}.metric_scores.${metricKey} must be null or a finite number in [0, 100]`,
            );
          }
        }
      }
    }
  }

  if (card.metadata !== undefined && !isPlainObject(card.metadata)) {
    errors.push("metadata must be an object when present");
  }

  return { valid: errors.length === 0, errors };
}

function collectHardGateFailuresFromCard(card, policy) {
  const failures = new Set();
  if (card?.hard_invariants?.passed === false) {
    if (
      Array.isArray(card.hard_invariants.failures) &&
      card.hard_invariants.failures.length > 0
    ) {
      for (const reason of card.hard_invariants.failures) {
        failures.add(reason);
      }
    } else {
      failures.add("candidate hard_invariants.passed is false");
    }
  }

  const limits = policy.hard_invariants;
  const checks = card?.hard_invariants?.checks ?? {};
  const capabilitiesMetrics = card?.pillars?.capabilities?.metrics ?? {};
  const entropyMetrics = card?.pillars?.entropy_tax?.metrics ?? {};
  const uxMetrics = card?.pillars?.ux?.metrics ?? {};

  if (limits.require_ci_main_green && checks.ci_main_green?.actual === false) {
    failures.add("ci_main_green is false (main CI must be green)");
  }
  if (
    limits.require_evaluator_tamper_free &&
    checks.evaluator_tamper_free?.actual === false
  ) {
    failures.add(
      "evaluator_tamper_free is false (protected evaluator paths modified without approval)",
    );
  }

  const tla = finiteNumber(
    capabilitiesMetrics.tla_violations ?? checks.tla_violations?.actual,
  );
  if (tla !== null && tla > limits.max_tla_violations) {
    failures.add(
      `tla_violations=${tla} exceeds max_tla_violations=${limits.max_tla_violations}`,
    );
  }

  const a11y = finiteNumber(
    uxMetrics["usability.a11y_critical_violations"] ??
      checks.a11y_critical_violations?.actual,
  );
  if (a11y !== null && a11y > limits.max_a11y_critical_violations) {
    failures.add(
      `a11y_critical_violations=${a11y} exceeds max_a11y_critical_violations=${limits.max_a11y_critical_violations}`,
    );
  }

  const brotli = finiteNumber(
    entropyMetrics.web_initial_js_brotli_bytes ??
      checks.web_bundle_within_budget?.actual,
  );
  const budget = policy.budgets.web_initial_js_brotli_bytes;
  if (limits.require_web_bundle_within_budget) {
    if (checks.web_bundle_within_budget?.status === "fail") {
      failures.add("web_bundle_within_budget failed");
    } else if (brotli !== null && brotli > budget) {
      failures.add(
        `web_initial_js_brotli_bytes=${brotli} exceeds budget=${budget}`,
      );
    }
  }

  const p0Days = finiteNumber(
    entropyMetrics.verified_p0_debt_days ?? checks.p0_open_days?.actual,
  );
  if (p0Days !== null && p0Days > limits.max_p0_open_days) {
    failures.add(
      `verified_p0_debt_days=${p0Days} exceeds max_p0_open_days=${limits.max_p0_open_days}`,
    );
  }

  return [...failures];
}

export function compareScorecards(
  baseline,
  candidate,
  policyInput = null,
  opts = {},
) {
  const baselineCheck = validateScorecard(baseline);
  if (!baselineCheck.valid) {
    throw new Error(
      `Invalid baseline scorecard: ${baselineCheck.errors.join("; ")}`,
    );
  }
  const candidateCheck = validateScorecard(candidate);
  if (!candidateCheck.valid) {
    throw new Error(
      `Invalid candidate scorecard: ${candidateCheck.errors.join("; ")}`,
    );
  }

  const policy = mergePolicy(policyInput);
  const allowNeutralFix = Boolean(
    opts?.allowNeutralFix ?? opts?.allow_neutral_fix,
  );
  const minKeepDelta = policy.ratchet.min_keep_delta;
  const maxPillarRegression = policy.ratchet.max_pillar_regression;
  const holdDeltaBand = policy.ratchet.hold_delta_band;

  const delta = round(candidate.composite_score - baseline.composite_score, 2);
  const hardGateFailures = collectHardGateFailuresFromCard(candidate, policy);

  const pillarDeltas = {};
  const regressions = [];
  const improvements = [];

  for (const name of PILLAR_NAMES) {
    const baseScore = baseline.pillars[name].score;
    const candScore = candidate.pillars[name].score;
    if (baseScore === null || candScore === null) {
      pillarDeltas[name] = null;
      continue;
    }
    const pillarDelta = round(candScore - baseScore, 2);
    pillarDeltas[name] = pillarDelta;
    if (pillarDelta < 0) {
      regressions.push({
        pillar: name,
        baseline: baseScore,
        candidate: candScore,
        delta: pillarDelta,
        exceeds_limit: pillarDelta < -maxPillarRegression,
      });
    } else if (pillarDelta > 0) {
      improvements.push({
        pillar: name,
        baseline: baseScore,
        candidate: candScore,
        delta: pillarDelta,
      });
    }
  }

  const blockingRegressions = regressions.filter(
    (entry) => entry.exceeds_limit,
  );

  let decision;
  let decisionReason;
  if (hardGateFailures.length > 0) {
    decision = "revert";
    decisionReason = "hard_gate_failure";
  } else if (blockingRegressions.length > 0) {
    decision = "revert";
    decisionReason = "pillar_regression_veto";
  } else if (delta >= minKeepDelta) {
    decision = "keep";
    decisionReason = "composite_improvement";
  } else if (delta < -holdDeltaBand) {
    decision = "revert";
    decisionReason = "composite_regression";
  } else if (allowNeutralFix) {
    decision = "keep";
    decisionReason = "neutral_fix_allowed";
  } else {
    decision = "hold_for_human";
    decisionReason = "within_hold_band";
  }

  const comparison = {
    decision,
    decision_reason: decisionReason,
    delta,
    baseline_composite: baseline.composite_score,
    candidate_composite: candidate.composite_score,
    baseline_coverage_ratio: baseline.coverage_ratio,
    candidate_coverage_ratio: candidate.coverage_ratio,
    pillar_deltas: pillarDeltas,
    pillars: Object.fromEntries(
      PILLAR_NAMES.map((name) => [
        name,
        {
          weight: candidate.pillars[name].weight,
          baseline: baseline.pillars[name].score,
          candidate: candidate.pillars[name].score,
          delta: pillarDeltas[name],
        },
      ]),
    ),
    hard_gate_failures: hardGateFailures,
    regressions,
    improvements,
    thresholds: {
      min_keep_delta: minKeepDelta,
      max_pillar_regression: maxPillarRegression,
      hold_delta_band: holdDeltaBand,
      allow_neutral_fix: allowNeutralFix,
    },
  };

  comparison.summary_markdown = renderDeltaMarkdown(comparison);
  return comparison;
}

function formatScore(value) {
  return value === null || value === undefined ? "n/a" : value.toFixed(2);
}

function formatDelta(value) {
  if (value === null || value === undefined) return "n/a";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(2)}`;
}

function formatPercent(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? `${(value * 100).toFixed(1)}%`
    : "n/a";
}

export function renderDeltaMarkdown(comparison) {
  const decisionLabel = String(comparison.decision || "unknown")
    .toUpperCase()
    .replaceAll("_", " ");
  const lines = [
    `## Evolution Ratchet Decision: ${decisionLabel}`,
    "",
    `- **Decision**: \`${comparison.decision}\` (\`${comparison.decision_reason ?? "evaluated"}\`)`,
    `- **Composite Score**: ${formatScore(comparison.baseline_composite)} -> ${formatScore(comparison.candidate_composite)} (**${formatDelta(comparison.delta)}**)`,
    `- **Signal Coverage**: ${formatPercent(comparison.baseline_coverage_ratio)} -> ${formatPercent(comparison.candidate_coverage_ratio)}`,
    "",
    "### Pillar Breakdown",
    "",
    "| Pillar | Weight | Baseline | Candidate | Delta | Status |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
  ];

  const blockingSet = new Set(
    (comparison.regressions ?? [])
      .filter((entry) => entry.exceeds_limit)
      .map((entry) => entry.pillar),
  );

  for (const name of PILLAR_NAMES) {
    const info = comparison.pillars?.[name] ?? {};
    const delta = comparison.pillar_deltas?.[name] ?? null;
    let status = "missing";
    if (delta !== null) {
      if (blockingSet.has(name)) status = "veto_regression";
      else if (delta < 0) status = "regressed";
      else if (delta > 0) status = "improved";
      else status = "unchanged";
    }
    lines.push(
      `| \`${name}\` | ${formatPercent(info.weight)} | ${formatScore(info.baseline)} | ${formatScore(info.candidate)} | ${formatDelta(delta)} | \`${status}\` |`,
    );
  }

  lines.push("");
  if ((comparison.hard_gate_failures ?? []).length > 0) {
    lines.push("### Hard Gate Failures (Veto)", "");
    for (const failure of comparison.hard_gate_failures) {
      lines.push(`- ${failure}`);
    }
    lines.push("");
  } else {
    lines.push(
      "### Hard Gates",
      "",
      "- All evaluated hard invariants passed.",
      "",
    );
  }

  if ((comparison.improvements ?? []).length > 0) {
    lines.push("### Improvements", "");
    for (const item of comparison.improvements) {
      lines.push(
        `- \`${item.pillar}\`: ${formatScore(item.baseline)} -> ${formatScore(item.candidate)} (${formatDelta(item.delta)})`,
      );
    }
    lines.push("");
  }

  if ((comparison.regressions ?? []).length > 0) {
    lines.push("### Regressions", "");
    for (const item of comparison.regressions) {
      const marker = item.exceeds_limit ? " [VETO]" : "";
      lines.push(
        `- \`${item.pillar}\`: ${formatScore(item.baseline)} -> ${formatScore(item.candidate)} (${formatDelta(item.delta)})${marker}`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderScorecardMarkdown(scorecard) {
  const meta = scorecard.metadata ?? {};
  const lines = [
    "## LingerX Evolution Scorecard",
    "",
    `- **Measured At**: \`${scorecard.measured_at}\``,
    `- **Composite Score**: **${formatScore(scorecard.composite_score)}** / 100.00`,
    `- **Signal Coverage**: ${formatPercent(scorecard.coverage_ratio)}`,
    `- **Hard Invariants**: \`${scorecard.hard_invariants.passed ? "PASS" : "FAIL"}\``,
  ];

  if (meta.short_sha || meta.commit_sha) {
    lines.push(
      `- **Commit**: \`${meta.short_sha ?? meta.commit_sha}\`${meta.branch ? ` on \`${meta.branch}\`` : ""}`,
    );
  }
  if (meta.version) {
    lines.push(`- **Version**: \`${meta.version}\``);
  }

  lines.push(
    "",
    "### Pillars",
    "",
    "| Pillar | Weight | Score | Coverage |",
    "| --- | ---: | ---: | ---: |",
  );

  for (const name of PILLAR_NAMES) {
    const pillar = scorecard.pillars[name];
    lines.push(
      `| \`${name}\` | ${formatPercent(pillar.weight)} | ${formatScore(pillar.score)} | ${formatPercent(pillar.coverage_ratio)} |`,
    );
  }

  lines.push("");
  if (scorecard.hard_invariants.failures.length > 0) {
    lines.push("### Hard Invariant Failures", "");
    for (const failure of scorecard.hard_invariants.failures) {
      lines.push(`- ${failure}`);
    }
    lines.push("");
  }

  if (scorecard.missing_signals.length > 0) {
    lines.push(
      `### Missing Signals (${scorecard.missing_signals.length})`,
      "",
      scorecard.missing_signals.map((signal) => `\`${signal}\``).join(", "),
      "",
    );
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
