import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const SCHEMA_VERSION = 1;
export const CALIBRATION_DRIFT_THRESHOLD = 0.75;
export const RUBRIC_DIMENSIONS = Object.freeze([
  "hierarchy_clarity",
  "signal_to_noise",
  "visual_consistency",
  "affordance_discoverability",
  "task_completion_clarity",
]);

const VALID_BLIND_WINNERS = new Set(["A", "B", "tie"]);
const VALID_UNBLINDED_WINNERS = new Set(["baseline", "candidate", "tie"]);
const GENERIC_WORDS = new Set([
  "main",
  "head",
  "master",
  "dev",
  "prod",
  "test",
]);

const STRIPPED_METADATA_KEYS = new Set([
  "version",
  "branch",
  "commit",
  "commit_sha",
  "sha",
  "git_sha",
  "ref",
  "head_ref",
  "base_ref",
  "pr",
  "pr_number",
  "build_id",
  "run_id",
  "variant",
  "role",
  "label",
  "side",
  "source",
  "environment",
  "timestamp",
  "created_at",
  "measured_at",
  "generated_at",
  "author",
  "repo",
  "tag",
  "release",
]);

const DEFAULT_JOURNEYS_PATH = fileURLToPath(
  new URL("./journeys.json", import.meta.url),
);

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function roundRate(value) {
  return roundTo(value, 4);
}

function roundMetric(value) {
  return roundTo(value, 2);
}

function isFiniteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function nonNegativeInt(value) {
  if (!isFiniteNonNegative(value)) {
    return 0;
  }
  return Math.trunc(value);
}

function computeMedian(values) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return roundMetric(sorted[mid]);
  }
  return roundMetric((sorted[mid - 1] + sorted[mid]) / 2);
}

function computeMean(values) {
  if (values.length === 0) {
    return null;
  }
  const sum = values.reduce((acc, value) => acc + value, 0);
  return roundRate(sum / values.length);
}

function resolveMeasuredAt(measuredAt) {
  if (measuredAt === undefined || measuredAt === null || measuredAt === "") {
    return new Date().toISOString();
  }
  const parsed =
    measuredAt instanceof Date
      ? measuredAt.getTime()
      : Date.parse(String(measuredAt));
  if (!Number.isFinite(parsed)) {
    throw new RangeError(`Invalid ISO8601 timestamp: ${String(measuredAt)}`);
  }
  return new Date(parsed).toISOString();
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeJourneyList(manifest) {
  if (Array.isArray(manifest)) {
    return manifest;
  }
  if (manifest && typeof manifest === "object") {
    if (Array.isArray(manifest.journeys)) {
      return manifest.journeys;
    }
    if (Array.isArray(manifest.runs)) {
      return manifest.runs;
    }
  }
  throw new TypeError(
    "Manifest must be an array or an object with a journeys array",
  );
}

function extractMetadataSummary(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return {};
  }
  const summary = {};
  for (const key of [
    "version",
    "branch",
    "commit",
    "commit_sha",
    "run_id",
    "build_id",
    "pr_number",
    "ref",
  ]) {
    if (manifest[key] !== undefined && manifest[key] !== null) {
      summary[key] = manifest[key];
    }
  }
  return summary;
}

function collectIdentifyingTokens(...objects) {
  const tokens = new Set();
  for (const obj of objects) {
    if (!obj || typeof obj !== "object") {
      continue;
    }
    for (const key of [
      "version",
      "branch",
      "commit",
      "commit_sha",
      "sha",
      "git_sha",
      "run_id",
      "build_id",
      "ref",
      "head_ref",
      "base_ref",
      "tag",
      "release",
    ]) {
      const value = obj[key];
      if (typeof value !== "string") {
        continue;
      }
      const trimmed = value.trim();
      if (trimmed.length < 4) {
        continue;
      }
      if (key === "branch" && GENERIC_WORDS.has(trimmed.toLowerCase())) {
        continue;
      }
      tokens.add(trimmed);
    }
  }
  return [...tokens].sort((a, b) => b.length - a.length);
}

function scrubText(value, identifyingTokens) {
  if (typeof value !== "string") {
    return value;
  }
  let sanitized = value;
  for (const token of identifyingTokens) {
    sanitized = sanitized.split(token).join("[redacted]");
  }
  return sanitized;
}

function extractSafeExtension(rawPath) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return "";
  }
  const clean = rawPath.split("?")[0].split("#")[0];
  const ext = path.extname(clean).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/u.test(ext)) {
    return ext;
  }
  return "";
}

function sanitizeArtifactEntry(
  entry,
  pairId,
  slot,
  index,
  identifyingTokens,
  artifactMap,
) {
  if (typeof entry === "string") {
    const ext = extractSafeExtension(entry);
    const blindRef = `blind/${pairId}/${slot}/artifact-${index}${ext}`;
    artifactMap.push({ blind_ref: blindRef, source_path: entry });
    return {
      artifact_id: `${pairId}_${slot}_${index}`,
      blind_ref: blindRef,
    };
  }
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const rawSource =
    entry.path ??
    entry.file ??
    entry.filepath ??
    entry.url ??
    entry.src ??
    null;
  const ext = extractSafeExtension(rawSource);
  const blindRef = `blind/${pairId}/${slot}/artifact-${index}${ext}`;
  if (typeof rawSource === "string" && rawSource.trim() !== "") {
    artifactMap.push({ blind_ref: blindRef, source_path: rawSource });
  }

  const sanitized = {
    artifact_id: `${pairId}_${slot}_${index}`,
    blind_ref: blindRef,
  };
  for (const key of [
    "kind",
    "mime_type",
    "viewport",
    "width",
    "height",
    "step_index",
    "theme",
    "sha256",
    "data_uri",
  ]) {
    if (entry[key] !== undefined) {
      sanitized[key] = entry[key];
    }
  }
  if (typeof entry.caption === "string") {
    sanitized.caption = scrubText(entry.caption, identifyingTokens);
  }
  return sanitized;
}

function sanitizeUnknownValue(value, identifyingTokens) {
  if (typeof value === "string") {
    return scrubText(value, identifyingTokens);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknownValue(item, identifyingTokens));
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, nested] of Object.entries(value)) {
      if (STRIPPED_METADATA_KEYS.has(key.toLowerCase())) {
        continue;
      }
      result[key] = sanitizeUnknownValue(nested, identifyingTokens);
    }
    return result;
  }
  return value;
}

function sanitizeJourneySide(journeyEntry, pairId, slot, identifyingTokens) {
  const artifactMap = [];
  const rawArtifacts = Array.isArray(journeyEntry.artifacts)
    ? journeyEntry.artifacts
    : Array.isArray(journeyEntry.screenshots)
      ? journeyEntry.screenshots
      : [];

  const sanitizedArtifacts = rawArtifacts
    .map((entry, idx) =>
      sanitizeArtifactEntry(
        entry,
        pairId,
        slot,
        idx,
        identifyingTokens,
        artifactMap,
      ),
    )
    .filter((entry) => entry !== null);

  const side = {
    artifacts: sanitizedArtifacts,
  };

  for (const [key, value] of Object.entries(journeyEntry)) {
    const lower = key.toLowerCase();
    if (
      STRIPPED_METADATA_KEYS.has(lower) ||
      key === "journey_id" ||
      key === "id" ||
      key === "artifacts" ||
      key === "screenshots" ||
      key === "path" ||
      key === "file" ||
      key === "filepath" ||
      key === "url"
    ) {
      continue;
    }
    side[key] = sanitizeUnknownValue(value, identifyingTokens);
  }

  return { side, artifactMap };
}

function indexJourneyEntries(entries) {
  const byId = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const journeyId = entry.journey_id ?? entry.id;
    if (typeof journeyId !== "string" || journeyId.trim() === "") {
      throw new TypeError(
        "Each manifest journey entry must define a non-empty journey_id or id",
      );
    }
    if (byId.has(journeyId)) {
      throw new Error(`Duplicate journey_id in manifest: ${journeyId}`);
    }
    byId.set(journeyId, entry);
  }
  return byId;
}

function indexCatalogJourneys(journeysCatalog) {
  if (!journeysCatalog) {
    return new Map();
  }
  const list = Array.isArray(journeysCatalog)
    ? journeysCatalog
    : Array.isArray(journeysCatalog.journeys)
      ? journeysCatalog.journeys
      : [];
  const map = new Map();
  for (const journey of list) {
    if (journey && typeof journey.id === "string" && journey.id.trim() !== "") {
      map.set(journey.id, journey);
    }
  }
  return map;
}

/**
 * Deterministically prepares leak-free blind A/B pairs from baseline and
 * candidate manifests using SHA-256 of `${seed}:${journeyId}`.
 */
export function prepareBlindPairs(
  baselineManifest,
  candidateManifest,
  { seed, includeReversed = false, journeysCatalog = null } = {},
) {
  if (seed === undefined || seed === null || String(seed).trim() === "") {
    throw new TypeError("prepareBlindPairs requires a non-empty seed");
  }
  const seedStr = String(seed);
  const baselineEntries = indexJourneyEntries(
    normalizeJourneyList(baselineManifest),
  );
  const candidateEntries = indexJourneyEntries(
    normalizeJourneyList(candidateManifest),
  );
  const catalogById = indexCatalogJourneys(journeysCatalog);

  const matchedIds = [...baselineEntries.keys()]
    .filter((id) => candidateEntries.has(id))
    .sort();
  const unmatchedBaseline = [...baselineEntries.keys()]
    .filter((id) => !candidateEntries.has(id))
    .sort();
  const unmatchedCandidate = [...candidateEntries.keys()]
    .filter((id) => !baselineEntries.has(id))
    .sort();

  const rootTokens = collectIdentifyingTokens(
    baselineManifest,
    candidateManifest,
  );
  const blindPairs = [];
  const revealPairs = {};

  for (const journeyId of matchedIds) {
    const baselineEntry = baselineEntries.get(journeyId);
    const candidateEntry = candidateEntries.get(journeyId);
    const identifyingTokens = collectIdentifyingTokens(
      { version: null },
      baselineEntry,
      candidateEntry,
    );
    const allTokens = [...new Set([...rootTokens, ...identifyingTokens])].sort(
      (a, b) => b.length - a.length,
    );

    const digest = createHash("sha256")
      .update(`${seedStr}:${journeyId}`)
      .digest();
    const candidateIsA = (digest[0] & 1) === 1;
    const basePairId = `pair_${digest.subarray(0, 8).toString("hex")}`;
    const reversedPairId = includeReversed ? `${basePairId}_rev` : null;

    const catalogJourney = catalogById.get(journeyId);
    const rubricFocus = Array.isArray(catalogJourney?.rubric_focus)
      ? [...catalogJourney.rubric_focus]
      : [...RUBRIC_DIMENSIONS];

    const forwardRoleA = candidateIsA ? "candidate" : "baseline";
    const forwardRoleB = candidateIsA ? "baseline" : "candidate";
    const forwardEntryA = candidateIsA ? candidateEntry : baselineEntry;
    const forwardEntryB = candidateIsA ? baselineEntry : candidateEntry;

    const cleanForwardA = sanitizeJourneySide(
      forwardEntryA,
      basePairId,
      "A",
      allTokens,
    );
    const cleanForwardB = sanitizeJourneySide(
      forwardEntryB,
      basePairId,
      "B",
      allTokens,
    );

    blindPairs.push({
      pair_id: basePairId,
      journey_id: journeyId,
      rubric_focus: rubricFocus,
      A: cleanForwardA.side,
      B: cleanForwardB.side,
    });

    revealPairs[basePairId] = {
      pair_id: basePairId,
      journey_id: journeyId,
      A: forwardRoleA,
      B: forwardRoleB,
      is_reversed: false,
      counterpart_pair_id: reversedPairId,
      artifact_map: {
        A: cleanForwardA.artifactMap,
        B: cleanForwardB.artifactMap,
      },
    };

    if (includeReversed && reversedPairId !== null) {
      const cleanRevA = sanitizeJourneySide(
        forwardEntryB,
        reversedPairId,
        "A",
        allTokens,
      );
      const cleanRevB = sanitizeJourneySide(
        forwardEntryA,
        reversedPairId,
        "B",
        allTokens,
      );

      blindPairs.push({
        pair_id: reversedPairId,
        journey_id: journeyId,
        rubric_focus: rubricFocus,
        A: cleanRevA.side,
        B: cleanRevB.side,
      });

      revealPairs[reversedPairId] = {
        pair_id: reversedPairId,
        journey_id: journeyId,
        A: forwardRoleB,
        B: forwardRoleA,
        is_reversed: true,
        counterpart_pair_id: basePairId,
        artifact_map: {
          A: cleanRevA.artifactMap,
          B: cleanRevB.artifactMap,
        },
      };
    }
  }

  // Sort by hash-derived pair_id so presentation order is also seeded.
  blindPairs.sort((a, b) => a.pair_id.localeCompare(b.pair_id));

  return {
    blind_pack: {
      schema_version: SCHEMA_VERSION,
      seed_hash: sha256Hex(seedStr).slice(0, 16),
      rubric_dimensions: [...RUBRIC_DIMENSIONS],
      pairs: blindPairs,
    },
    reveal_key: {
      schema_version: SCHEMA_VERSION,
      seed: seedStr,
      baseline_meta: extractMetadataSummary(baselineManifest),
      candidate_meta: extractMetadataSummary(candidateManifest),
      pairs: revealPairs,
      unmatched_baseline: unmatchedBaseline,
      unmatched_candidate: unmatchedCandidate,
    },
  };
}

/**
 * Computes objective deterministic usability proxy metrics for executed user
 * journeys evaluated against the protected journeys catalog.
 */
export function scoreUsabilityProxies(journeyRuns, journeysCatalog) {
  const runsList = Array.isArray(journeyRuns)
    ? journeyRuns
    : journeyRuns && Array.isArray(journeyRuns.runs)
      ? journeyRuns.runs
      : null;
  if (runsList === null) {
    throw new TypeError(
      "journeyRuns must be an array or an object with a runs array",
    );
  }

  const catalogList = Array.isArray(journeysCatalog)
    ? journeysCatalog
    : journeysCatalog && Array.isArray(journeysCatalog.journeys)
      ? journeysCatalog.journeys
      : null;
  if (catalogList === null) {
    throw new TypeError(
      "journeysCatalog must be an array or an object with a journeys array",
    );
  }

  const runsById = new Map();
  for (const run of runsList) {
    if (!run || typeof run !== "object") {
      continue;
    }
    const id = run.journey_id ?? run.id;
    if (typeof id === "string" && id.trim() !== "") {
      runsById.set(id, run);
    }
  }

  const journeysTotal = catalogList.length;
  let journeysPassed = 0;
  let executedCount = 0;
  let deadEndCountRuns = 0;
  let keyboardReachableRuns = 0;
  let totalA11yCritical = 0;
  let totalConsoleErrors = 0;
  const stepsValues = [];
  const durationValues = [];
  const budgetViolations = [];
  const missingJourneys = [];

  for (const journey of catalogList) {
    const journeyId = journey.id;
    const run = runsById.get(journeyId);
    if (!run) {
      missingJourneys.push(journeyId);
      budgetViolations.push({
        journey_id: journeyId,
        kind: "missing_run",
        budget: 1,
        actual: 0,
      });
      continue;
    }

    executedCount += 1;
    let localViolations = 0;

    if (isFiniteNonNegative(run.steps)) {
      stepsValues.push(run.steps);
      if (
        isFiniteNonNegative(journey.max_steps_budget) &&
        run.steps > journey.max_steps_budget
      ) {
        localViolations += 1;
        budgetViolations.push({
          journey_id: journeyId,
          kind: "steps_budget_exceeded",
          budget: journey.max_steps_budget,
          actual: run.steps,
        });
      }
    }

    if (isFiniteNonNegative(run.duration_ms)) {
      durationValues.push(run.duration_ms);
      if (
        isFiniteNonNegative(journey.max_duration_ms_budget) &&
        run.duration_ms > journey.max_duration_ms_budget
      ) {
        localViolations += 1;
        budgetViolations.push({
          journey_id: journeyId,
          kind: "duration_budget_exceeded",
          budget: journey.max_duration_ms_budget,
          actual: run.duration_ms,
        });
      }
    }

    const deadEnds = isFiniteNonNegative(run.dead_end_count)
      ? Math.trunc(run.dead_end_count)
      : run.dead_end === true
        ? 1
        : 0;
    const hitDeadEnd = run.dead_end === true || deadEnds > 0;
    if (hitDeadEnd) {
      deadEndCountRuns += 1;
      localViolations += 1;
      budgetViolations.push({
        journey_id: journeyId,
        kind: "dead_end",
        budget: 0,
        actual: Math.max(1, deadEnds),
      });
    }

    const keyboardReachable = run.keyboard_reachable === true;
    if (keyboardReachable) {
      keyboardReachableRuns += 1;
    } else if (journey.require_keyboard_reachable) {
      localViolations += 1;
      budgetViolations.push({
        journey_id: journeyId,
        kind: "keyboard_unreachable",
        budget: true,
        actual: false,
      });
    }

    const a11yCritical = nonNegativeInt(run.a11y_critical_violations);
    totalA11yCritical += a11yCritical;
    if (journey.require_zero_a11y_critical && a11yCritical > 0) {
      localViolations += 1;
      budgetViolations.push({
        journey_id: journeyId,
        kind: "a11y_critical_violations",
        budget: 0,
        actual: a11yCritical,
      });
    }

    const consoleErrors = Array.isArray(run.console_errors)
      ? run.console_errors.length
      : nonNegativeInt(run.console_error_count);
    totalConsoleErrors += consoleErrors;
    if (journey.require_zero_console_errors && consoleErrors > 0) {
      localViolations += 1;
      budgetViolations.push({
        journey_id: journeyId,
        kind: "console_errors",
        budget: 0,
        actual: consoleErrors,
      });
    }

    if (run.passed === true && localViolations === 0) {
      journeysPassed += 1;
    }
  }

  return {
    journeys_passed: journeysPassed,
    journeys_total: journeysTotal,
    pass_rate:
      journeysTotal > 0 ? roundRate(journeysPassed / journeysTotal) : 0,
    median_steps: computeMedian(stepsValues),
    median_duration_ms: computeMedian(durationValues),
    dead_end_rate:
      executedCount > 0 ? roundRate(deadEndCountRuns / executedCount) : 0,
    keyboard_reachable_rate:
      journeysTotal > 0 ? roundRate(keyboardReachableRuns / journeysTotal) : 0,
    a11y_critical_violations: totalA11yCritical,
    console_error_count: totalConsoleErrors,
    budget_violations: budgetViolations,
    missing_journeys: missingJourneys,
  };
}

function indexRevealPairs(revealKey) {
  if (!revealKey || typeof revealKey !== "object") {
    throw new TypeError("revealKey must be an object");
  }
  const map = new Map();
  if (Array.isArray(revealKey.pairs)) {
    for (const pair of revealKey.pairs) {
      if (pair && typeof pair.pair_id === "string") {
        map.set(pair.pair_id, pair);
      }
    }
  } else if (revealKey.pairs && typeof revealKey.pairs === "object") {
    for (const [pairId, pair] of Object.entries(revealKey.pairs)) {
      map.set(pairId, { pair_id: pairId, ...pair });
    }
  } else {
    throw new TypeError("revealKey.pairs must be an object or array");
  }
  return map;
}

function validateRubricScoreMap(scoreMap, sideLabel, pairId) {
  if (scoreMap === undefined || scoreMap === null) {
    return {};
  }
  if (typeof scoreMap !== "object" || Array.isArray(scoreMap)) {
    throw new TypeError(
      `rubric_scores.${sideLabel} for ${pairId} must be an object`,
    );
  }
  const validated = {};
  for (const dimension of RUBRIC_DIMENSIONS) {
    if (scoreMap[dimension] === undefined || scoreMap[dimension] === null) {
      continue;
    }
    const score = scoreMap[dimension];
    if (
      typeof score !== "number" ||
      !Number.isFinite(score) ||
      score < 1 ||
      score > 5
    ) {
      throw new RangeError(
        `Invalid rubric score for ${pairId}.${sideLabel}.${dimension}: expected 1..5, got ${String(score)}`,
      );
    }
    validated[dimension] = score;
  }
  return validated;
}

/**
 * Unblinds A/B/tie judgments and 5-dimension rubric scores against `revealKey`,
 * aggregating candidate vs baseline win rates and checking reversed pairs for
 * position-bias inconsistencies.
 */
export function aggregateBlindJudgments(judgmentsInput, revealKey) {
  const judgments = Array.isArray(judgmentsInput)
    ? judgmentsInput
    : judgmentsInput && Array.isArray(judgmentsInput.judgments)
      ? judgmentsInput.judgments
      : null;
  if (judgments === null) {
    throw new TypeError(
      "judgments must be an array or an object with a judgments array",
    );
  }

  const revealByPairId = indexRevealPairs(revealKey);
  const candidateScoreBuckets = Object.fromEntries(
    RUBRIC_DIMENSIONS.map((dim) => [dim, []]),
  );
  const baselineScoreBuckets = Object.fromEntries(
    RUBRIC_DIMENSIONS.map((dim) => [dim, []]),
  );

  let candidateWins = 0;
  let baselineWins = 0;
  let ties = 0;
  const verdicts = [];

  for (const judgment of judgments) {
    if (!judgment || typeof judgment !== "object") {
      continue;
    }
    const pairId = judgment.pair_id;
    const mapping = revealByPairId.get(pairId);
    if (!mapping) {
      throw new Error(
        `Unknown pair_id not found in revealKey: ${String(pairId)}`,
      );
    }
    if (!VALID_BLIND_WINNERS.has(judgment.winner)) {
      throw new RangeError(
        `Invalid blind winner for ${pairId}: expected "A", "B", or "tie", got ${String(judgment.winner)}`,
      );
    }

    const unblindedWinner =
      judgment.winner === "tie"
        ? "tie"
        : judgment.winner === "A"
          ? mapping.A
          : mapping.B;

    if (unblindedWinner === "candidate") {
      candidateWins += 1;
    } else if (unblindedWinner === "baseline") {
      baselineWins += 1;
    } else {
      ties += 1;
    }

    const rawScoresA = validateRubricScoreMap(
      judgment.rubric_scores?.A,
      "A",
      pairId,
    );
    const rawScoresB = validateRubricScoreMap(
      judgment.rubric_scores?.B,
      "B",
      pairId,
    );
    const candidateScores = mapping.A === "candidate" ? rawScoresA : rawScoresB;
    const baselineScores = mapping.A === "baseline" ? rawScoresA : rawScoresB;

    for (const dim of RUBRIC_DIMENSIONS) {
      if (candidateScores[dim] !== undefined) {
        candidateScoreBuckets[dim].push(candidateScores[dim]);
      }
      if (baselineScores[dim] !== undefined) {
        baselineScoreBuckets[dim].push(baselineScores[dim]);
      }
    }

    verdicts.push({
      pair_id: pairId,
      journey_id: mapping.journey_id,
      judge_id: judgment.judge_id ?? "default",
      raw_winner: judgment.winner,
      unblinded_winner: unblindedWinner,
      orientation_a: mapping.A,
      counterpart_pair_id: mapping.counterpart_pair_id ?? null,
      candidate_scores: candidateScores,
      baseline_scores: baselineScores,
    });
  }

  // Check position-bias consistency across reversed pairs (same journey + judge
  // evaluated in opposite A/B order, or explicit counterpart_pair_id links).
  const byJourneyAndJudge = new Map();
  for (const verdict of verdicts) {
    const groupKey = `${verdict.judge_id}::${verdict.journey_id}`;
    if (!byJourneyAndJudge.has(groupKey)) {
      byJourneyAndJudge.set(groupKey, []);
    }
    byJourneyAndJudge.get(groupKey).push(verdict);
  }

  let positionBiasChecks = 0;
  let positionConsistentPairs = 0;
  const positionBiasInconsistencies = [];
  const checkedOrderPairs = new Set();

  for (const group of byJourneyAndJudge.values()) {
    const candidateFirst = group.filter((v) => v.orientation_a === "candidate");
    const baselineFirst = group.filter((v) => v.orientation_a === "baseline");
    for (const forward of candidateFirst) {
      const matchedReverse =
        baselineFirst.find(
          (rev) =>
            rev.pair_id === forward.counterpart_pair_id ||
            forward.pair_id === rev.counterpart_pair_id,
        ) ?? baselineFirst[0];
      if (!matchedReverse) {
        continue;
      }
      const pairKey = [forward.pair_id, matchedReverse.pair_id]
        .sort()
        .join("::");
      if (checkedOrderPairs.has(pairKey)) {
        continue;
      }
      checkedOrderPairs.add(pairKey);
      positionBiasChecks += 1;

      if (forward.unblinded_winner === matchedReverse.unblinded_winner) {
        positionConsistentPairs += 1;
      } else {
        positionBiasInconsistencies.push({
          journey_id: forward.journey_id,
          judge_id: forward.judge_id,
          forward_pair_id: forward.pair_id,
          reverse_pair_id: matchedReverse.pair_id,
          forward_raw_winner: forward.raw_winner,
          reverse_raw_winner: matchedReverse.raw_winner,
          forward_unblinded_winner: forward.unblinded_winner,
          reverse_unblinded_winner: matchedReverse.unblinded_winner,
        });
      }
    }
  }

  const totalJudgments = verdicts.length;
  const rubricMeans = {};
  const baselineRubricMeans = {};
  const rubricDeltas = {};
  const candidateDimMeans = [];
  const baselineDimMeans = [];

  for (const dim of RUBRIC_DIMENSIONS) {
    const cMean = computeMean(candidateScoreBuckets[dim]);
    const bMean = computeMean(baselineScoreBuckets[dim]);
    rubricMeans[dim] = cMean;
    baselineRubricMeans[dim] = bMean;
    rubricDeltas[dim] =
      cMean !== null && bMean !== null ? roundRate(cMean - bMean) : null;
    if (cMean !== null) {
      candidateDimMeans.push(cMean);
    }
    if (bMean !== null) {
      baselineDimMeans.push(bMean);
    }
  }

  return {
    total_judgments: totalJudgments,
    candidate_wins: candidateWins,
    baseline_wins: baselineWins,
    ties,
    candidate_win_rate:
      totalJudgments > 0
        ? roundRate((candidateWins + 0.5 * ties) / totalJudgments)
        : null,
    candidate_strict_win_rate:
      totalJudgments > 0 ? roundRate(candidateWins / totalJudgments) : null,
    baseline_win_rate:
      totalJudgments > 0
        ? roundRate((baselineWins + 0.5 * ties) / totalJudgments)
        : null,
    tie_rate: totalJudgments > 0 ? roundRate(ties / totalJudgments) : null,
    rubric_means: rubricMeans,
    baseline_rubric_means: baselineRubricMeans,
    rubric_deltas: rubricDeltas,
    candidate_rubric_mean: computeMean(candidateDimMeans),
    baseline_rubric_mean: computeMean(baselineDimMeans),
    position_bias_checks: positionBiasChecks,
    position_consistent_pairs: positionConsistentPairs,
    position_consistency_rate:
      positionBiasChecks > 0
        ? roundRate(positionConsistentPairs / positionBiasChecks)
        : null,
    position_bias_detected: positionBiasInconsistencies.length > 0,
    position_bias_inconsistencies: positionBiasInconsistencies,
    verdicts,
  };
}

/**
 * Parses a newline-delimited JSON (`calibration-log.jsonl`) file or JSON array
 * into structured human calibration records.
 */
export function parseCalibrationLogJsonl(content) {
  if (typeof content !== "string") {
    throw new TypeError("calibration log content must be a string");
  }
  const trimmed = content.trim();
  if (trimmed === "") {
    return [];
  }
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new TypeError("Expected JSON array in calibration log");
    }
    return parsed;
  }
  const records = [];
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "") {
      continue;
    }
    try {
      records.push(JSON.parse(line));
    } catch (error) {
      throw new SyntaxError(
        `Invalid JSON on calibration log line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  return records;
}

function normalizeVerdictList(input) {
  if (Array.isArray(input)) {
    return input;
  }
  if (input && typeof input === "object") {
    if (Array.isArray(input.verdicts)) {
      return input.verdicts;
    }
    if (Array.isArray(input.judgments)) {
      return input.judgments;
    }
  }
  throw new TypeError(
    "judgeVerdicts must be an array or an object with a verdicts/judgments array",
  );
}

function extractJudgeWinnerForDomain(judgeRecord, useBlindLabels) {
  if (useBlindLabels) {
    const candidate = judgeRecord.raw_winner ?? judgeRecord.winner;
    if (VALID_BLIND_WINNERS.has(candidate)) {
      return candidate;
    }
  }
  const unblinded =
    judgeRecord.unblinded_winner ??
    judgeRecord.winner ??
    judgeRecord.raw_winner;
  if (
    VALID_UNBLINDED_WINNERS.has(unblinded) ||
    VALID_BLIND_WINNERS.has(unblinded)
  ) {
    return unblinded;
  }
  throw new RangeError(`Invalid judge winner label: ${String(unblinded)}`);
}

/**
 * Computes judge-vs-human exact agreement rate and Cohen's kappa on the weekly
 * human calibration ledger, flagging `calibration_drift: true` if agreement
 * drops below 0.75.
 */
export function computeCalibrationAgreement(
  judgeVerdictsInput,
  humanCalibrationLogInput,
  { threshold = CALIBRATION_DRIFT_THRESHOLD } = {},
) {
  const judgeVerdicts = normalizeVerdictList(judgeVerdictsInput);
  const humanEntries =
    typeof humanCalibrationLogInput === "string"
      ? parseCalibrationLogJsonl(humanCalibrationLogInput)
      : Array.isArray(humanCalibrationLogInput)
        ? humanCalibrationLogInput
        : humanCalibrationLogInput &&
            Array.isArray(humanCalibrationLogInput.entries)
          ? humanCalibrationLogInput.entries
          : null;

  if (humanEntries === null) {
    throw new TypeError(
      "humanCalibrationLog must be an array, JSONL string, or object with an entries array",
    );
  }

  const judgeByPairId = new Map();
  const judgeByJourneyId = new Map();
  for (const record of judgeVerdicts) {
    if (!record || typeof record !== "object") {
      continue;
    }
    if (typeof record.pair_id === "string" && record.pair_id.trim() !== "") {
      judgeByPairId.set(record.pair_id, record);
    }
    if (
      typeof record.journey_id === "string" &&
      record.journey_id.trim() !== "" &&
      !judgeByJourneyId.has(record.journey_id)
    ) {
      judgeByJourneyId.set(record.journey_id, record);
    }
  }

  const logUsesBlindLabels = humanEntries.some((entry) => {
    const label = entry?.human_winner ?? entry?.winner;
    return label === "A" || label === "B";
  });

  let matchedPairs = 0;
  let exactMatches = 0;
  const judgeCounts = new Map();
  const humanCounts = new Map();
  const categories = new Set();
  const disagreements = [];

  for (const humanRecord of humanEntries) {
    if (!humanRecord || typeof humanRecord !== "object") {
      continue;
    }
    const humanWinner = humanRecord.human_winner ?? humanRecord.winner;
    if (
      !VALID_UNBLINDED_WINNERS.has(humanWinner) &&
      !VALID_BLIND_WINNERS.has(humanWinner)
    ) {
      throw new RangeError(
        `Invalid human calibration winner label: ${String(humanWinner)}`,
      );
    }

    const pairId =
      typeof humanRecord.pair_id === "string" ? humanRecord.pair_id : null;
    const journeyId =
      typeof humanRecord.journey_id === "string"
        ? humanRecord.journey_id
        : null;
    const judgeRecord =
      (pairId ? judgeByPairId.get(pairId) : undefined) ??
      (journeyId ? judgeByJourneyId.get(journeyId) : undefined);

    if (!judgeRecord) {
      continue;
    }

    const judgeWinner = extractJudgeWinnerForDomain(
      judgeRecord,
      logUsesBlindLabels,
    );
    matchedPairs += 1;
    categories.add(judgeWinner);
    categories.add(humanWinner);
    judgeCounts.set(judgeWinner, (judgeCounts.get(judgeWinner) ?? 0) + 1);
    humanCounts.set(humanWinner, (humanCounts.get(humanWinner) ?? 0) + 1);

    if (judgeWinner === humanWinner) {
      exactMatches += 1;
    } else {
      disagreements.push({
        key: pairId ?? journeyId ?? `row_${matchedPairs}`,
        judge_winner: judgeWinner,
        human_winner: humanWinner,
      });
    }
  }

  if (matchedPairs === 0) {
    return {
      matched_pairs: 0,
      exact_matches: 0,
      agreement_rate: null,
      cohens_kappa: null,
      expected_chance_agreement: null,
      threshold,
      calibration_drift: false,
      disagreements: [],
    };
  }

  const observedAgreement = exactMatches / matchedPairs;
  let expectedAgreement = 0;
  for (const category of categories) {
    const pJudge = (judgeCounts.get(category) ?? 0) / matchedPairs;
    const pHuman = (humanCounts.get(category) ?? 0) / matchedPairs;
    expectedAgreement += pJudge * pHuman;
  }

  let kappa;
  const denominator = 1 - expectedAgreement;
  if (Math.abs(denominator) < 1e-12) {
    kappa = Math.abs(observedAgreement - 1) < 1e-12 ? 1 : 0;
  } else {
    kappa = (observedAgreement - expectedAgreement) / denominator;
  }

  const agreementRate = roundRate(observedAgreement);
  return {
    matched_pairs: matchedPairs,
    exact_matches: exactMatches,
    agreement_rate: agreementRate,
    cohens_kappa: roundRate(kappa),
    expected_chance_agreement: roundRate(expectedAgreement),
    threshold,
    calibration_drift: agreementRate < threshold,
    disagreements,
  };
}

function buildEmptyRubricMeans() {
  return Object.fromEntries(RUBRIC_DIMENSIONS.map((dim) => [dim, null]));
}

/**
 * Builds the canonical `ux-judge-report.json` payload consumed by
 * `evolution/collect-scorecard.mjs` and `evolution/schema.mjs`.
 */
export function buildUxJudgeReport({
  usability = null,
  blindAb = null,
  calibration = null,
  measuredAt = undefined,
} = {}) {
  const timestamp = resolveMeasuredAt(measuredAt);
  const humanAgreement =
    calibration && typeof calibration.agreement_rate === "number"
      ? calibration.agreement_rate
      : null;
  const cohensKappa =
    calibration && typeof calibration.cohens_kappa === "number"
      ? calibration.cohens_kappa
      : null;
  const calibrationDrift = Boolean(calibration?.calibration_drift);

  const normalizedUsability = usability
    ? {
        journeys_passed: usability.journeys_passed,
        journeys_total: usability.journeys_total,
        pass_rate: usability.pass_rate,
        median_steps: usability.median_steps,
        median_duration_ms: usability.median_duration_ms,
        dead_end_rate: usability.dead_end_rate,
        keyboard_reachable_rate: usability.keyboard_reachable_rate,
        a11y_critical_violations: usability.a11y_critical_violations,
        console_error_count: usability.console_error_count,
        budget_violations: Array.isArray(usability.budget_violations)
          ? usability.budget_violations
          : [],
      }
    : {
        journeys_passed: 0,
        journeys_total: 0,
        pass_rate: null,
        median_steps: null,
        median_duration_ms: null,
        dead_end_rate: null,
        keyboard_reachable_rate: null,
        a11y_critical_violations: null,
        console_error_count: null,
        budget_violations: [],
      };

  const normalizedBlindAb = blindAb
    ? {
        total_judgments: blindAb.total_judgments,
        candidate_wins: blindAb.candidate_wins,
        baseline_wins: blindAb.baseline_wins,
        ties: blindAb.ties,
        candidate_win_rate: blindAb.candidate_win_rate,
        candidate_strict_win_rate: blindAb.candidate_strict_win_rate ?? null,
        baseline_win_rate: blindAb.baseline_win_rate ?? null,
        tie_rate: blindAb.tie_rate ?? null,
        rubric_means: blindAb.rubric_means ?? buildEmptyRubricMeans(),
        baseline_rubric_means:
          blindAb.baseline_rubric_means ?? buildEmptyRubricMeans(),
        rubric_deltas: blindAb.rubric_deltas ?? buildEmptyRubricMeans(),
        candidate_rubric_mean: blindAb.candidate_rubric_mean ?? null,
        baseline_rubric_mean: blindAb.baseline_rubric_mean ?? null,
        position_bias_checks: blindAb.position_bias_checks ?? 0,
        position_consistency_rate: blindAb.position_consistency_rate ?? null,
        position_bias_detected: Boolean(blindAb.position_bias_detected),
        position_bias_inconsistencies: Array.isArray(
          blindAb.position_bias_inconsistencies,
        )
          ? blindAb.position_bias_inconsistencies
          : [],
        human_calibration_agreement: humanAgreement,
        cohens_kappa: cohensKappa,
        calibration_drift: calibrationDrift,
      }
    : {
        total_judgments: 0,
        candidate_wins: 0,
        baseline_wins: 0,
        ties: 0,
        candidate_win_rate: null,
        candidate_strict_win_rate: null,
        baseline_win_rate: null,
        tie_rate: null,
        rubric_means: buildEmptyRubricMeans(),
        baseline_rubric_means: buildEmptyRubricMeans(),
        rubric_deltas: buildEmptyRubricMeans(),
        candidate_rubric_mean: null,
        baseline_rubric_mean: null,
        position_bias_checks: 0,
        position_consistency_rate: null,
        position_bias_detected: false,
        position_bias_inconsistencies: [],
        human_calibration_agreement: humanAgreement,
        cohens_kappa: cohensKappa,
        calibration_drift: calibrationDrift,
      };

  return {
    schema_version: SCHEMA_VERSION,
    measured_at: timestamp,
    usability: normalizedUsability,
    blind_ab: normalizedBlindAb,
    calibration: calibration ?? {
      matched_pairs: 0,
      exact_matches: 0,
      agreement_rate: null,
      cohens_kappa: null,
      expected_chance_agreement: null,
      threshold: CALIBRATION_DRIFT_THRESHOLD,
      calibration_drift: false,
      disagreements: [],
    },
  };
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJsonFile(filePath, payload) {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  writeFileSync(filePath, serialized, "utf8");
  return serialized;
}

function printHelp() {
  const usage = [
    "Usage: node evolution/ux/blind-judge.mjs <subcommand> [options]",
    "",
    "Subcommands:",
    "  prepare    Create leak-free seeded blind A/B pairs and reveal key",
    "             --baseline <path> --candidate <path> --seed <str>",
    "             [--journeys <path>] [--include-reversed]",
    "             [--pack-out <path>] [--reveal-out <path>]",
    "",
    "  aggregate  Unblind A/B judgments and compute rubric means & position bias",
    "             --judgments <path> --reveal <path> [--out <path>]",
    "",
    "  calibrate  Compute judge-vs-human exact agreement & Cohen's kappa",
    "             --judgments <path> --human-log <path>",
    "             [--reveal <path>] [--out <path>]",
    "",
    "  report     Build canonical ux-judge-report.json for scorecard ingestion",
    "             --runs <path> [--journeys <path>]",
    "             [--judgments <path> --reveal <path> | --blind-ab <path>]",
    "             [--human-log <path> | --calibration <path>]",
    "             [--now <ISO8601>] [--out <path>]",
  ].join("\n");
  process.stdout.write(`${usage}\n`);
}

export function runCli(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    printHelp();
    return null;
  }

  const [subcommand, ...rest] = argv;

  if (subcommand === "prepare") {
    const { values } = parseArgs({
      args: rest,
      options: {
        baseline: { type: "string" },
        candidate: { type: "string" },
        seed: { type: "string" },
        journeys: { type: "string" },
        "include-reversed": { type: "boolean", default: false },
        "pack-out": { type: "string" },
        "reveal-out": { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    });
    if (!values.baseline || !values.candidate || !values.seed) {
      throw new Error("prepare requires --baseline, --candidate, and --seed");
    }
    const baselineManifest = readJsonFile(values.baseline);
    const candidateManifest = readJsonFile(values.candidate);
    const journeysPath = values.journeys ?? DEFAULT_JOURNEYS_PATH;
    const journeysCatalog = readJsonFile(journeysPath);

    const prepared = prepareBlindPairs(baselineManifest, candidateManifest, {
      seed: values.seed,
      includeReversed: values["include-reversed"],
      journeysCatalog,
    });

    if (values["pack-out"]) {
      writeJsonFile(values["pack-out"], prepared.blind_pack);
    }
    if (values["reveal-out"]) {
      writeJsonFile(values["reveal-out"], prepared.reveal_key);
    }

    // Avoid echoing the secret reveal key to stdout when both output files are written.
    if (values["pack-out"] && values["reveal-out"]) {
      const summary = {
        pack_out: values["pack-out"],
        reveal_out: values["reveal-out"],
        seed_hash: prepared.blind_pack.seed_hash,
        pair_count: prepared.blind_pack.pairs.length,
      };
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(prepared, null, 2)}\n`);
    }
    return prepared;
  }

  if (subcommand === "aggregate") {
    const { values } = parseArgs({
      args: rest,
      options: {
        judgments: { type: "string" },
        reveal: { type: "string" },
        out: { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    });
    if (!values.judgments || !values.reveal) {
      throw new Error("aggregate requires --judgments and --reveal");
    }
    const aggregated = aggregateBlindJudgments(
      readJsonFile(values.judgments),
      readJsonFile(values.reveal),
    );
    const serialized = values.out
      ? writeJsonFile(values.out, aggregated)
      : `${JSON.stringify(aggregated, null, 2)}\n`;
    process.stdout.write(serialized);
    return aggregated;
  }

  if (subcommand === "calibrate") {
    const { values } = parseArgs({
      args: rest,
      options: {
        judgments: { type: "string" },
        reveal: { type: "string" },
        "human-log": { type: "string" },
        out: { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    });
    if (!values.judgments || !values["human-log"]) {
      throw new Error("calibrate requires --judgments and --human-log");
    }
    const rawJudgments = readJsonFile(values.judgments);
    const verdictsSource = values.reveal
      ? aggregateBlindJudgments(rawJudgments, readJsonFile(values.reveal))
      : rawJudgments;
    const humanLogText = readFileSync(values["human-log"], "utf8");
    const calibration = computeCalibrationAgreement(
      verdictsSource,
      humanLogText,
    );
    const serialized = values.out
      ? writeJsonFile(values.out, calibration)
      : `${JSON.stringify(calibration, null, 2)}\n`;
    process.stdout.write(serialized);
    return calibration;
  }

  if (subcommand === "report") {
    const { values } = parseArgs({
      args: rest,
      options: {
        runs: { type: "string" },
        usability: { type: "string" },
        journeys: { type: "string" },
        judgments: { type: "string" },
        reveal: { type: "string" },
        "blind-ab": { type: "string" },
        "human-log": { type: "string" },
        calibration: { type: "string" },
        now: { type: "string" },
        out: { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    });

    let usability = null;
    if (values.usability) {
      usability = readJsonFile(values.usability);
    } else if (values.runs) {
      const journeysCatalog = readJsonFile(
        values.journeys ?? DEFAULT_JOURNEYS_PATH,
      );
      usability = scoreUsabilityProxies(
        readJsonFile(values.runs),
        journeysCatalog,
      );
    }

    let blindAb = null;
    if (values["blind-ab"]) {
      blindAb = readJsonFile(values["blind-ab"]);
    } else if (values.judgments && values.reveal) {
      blindAb = aggregateBlindJudgments(
        readJsonFile(values.judgments),
        readJsonFile(values.reveal),
      );
    } else if (values.judgments || values.reveal) {
      throw new Error(
        "report requires both --judgments and --reveal together (or --blind-ab)",
      );
    }

    let calibration = null;
    if (values.calibration) {
      calibration = readJsonFile(values.calibration);
    } else if (values["human-log"]) {
      if (!blindAb) {
        throw new Error(
          "report with --human-log requires --blind-ab or --judgments + --reveal",
        );
      }
      calibration = computeCalibrationAgreement(
        blindAb,
        readFileSync(values["human-log"], "utf8"),
      );
    }

    const report = buildUxJudgeReport({
      usability,
      blindAb,
      calibration,
      measuredAt: values.now,
    });
    const serialized = values.out
      ? writeJsonFile(values.out, report)
      : `${JSON.stringify(report, null, 2)}\n`;
    process.stdout.write(serialized);
    return report;
  }

  throw new Error(
    `Unknown subcommand "${subcommand}". Expected prepare, aggregate, calibrate, or report.`,
  );
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    runCli();
  } catch (error) {
    process.stderr.write(
      `blind-judge error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
