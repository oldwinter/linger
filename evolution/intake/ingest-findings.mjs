import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  SCHEMA_VERSION,
  extractEvidenceFromBody,
  extractFindingIdFromBody,
  findingLabels,
  renderFindingIssueBody,
  validateFinding,
} from "./finding-schema.mjs";

const USAGE = [
  "Usage: node evolution/intake/ingest-findings.mjs",
  "  (--input <findings.json|jsonl> | --from-formal-result <result.json> [--from-formal-result <more.json>...])",
  "  [--repo <owner/repo>]",
  "  [--existing-issues <issues.json>]",
  "  [--dry-run]",
  "  [--comment-on-repeat]",
  "  [--json]",
  "  [--now <ISO8601>]",
].join(" ");

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function validIsoTimestamp(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
    return null;
  }
  return trimmed;
}

function collectEvidencePaths(entry, extraPaths = []) {
  const out = [];
  const push = (value) => {
    if (typeof value === "string" && value.trim().length > 0) {
      const trimmed = value.trim();
      if (!out.includes(trimmed)) out.push(trimmed);
    }
  };
  push(entry?.patch_path);
  if (Array.isArray(entry?.evidence_paths)) {
    for (const item of entry.evidence_paths) push(item);
  }
  for (const item of extraPaths) push(item);
  return out;
}

function buildValidatedFormalFinding(candidate, options, findings, errors) {
  const validation = validateFinding(candidate, options);
  if (!validation.valid) {
    errors.push(validation.errors.join("; "));
    return false;
  }
  findings.push(validation.normalized);
  return true;
}

function describeMutationCheckFailure(mutationChecks) {
  if (mutationChecks === undefined || mutationChecks === null) {
    return { valid: true, reasons: [] };
  }
  if (Array.isArray(mutationChecks)) {
    const reasons = [];
    for (const item of mutationChecks) {
      if (!isPlainObject(item)) {
        return { valid: false, reasons: ["invalid mutationChecks entry"] };
      }
      const itemReasons = collectMutationEntryFailureReasons(item);
      if (itemReasons.length > 0) {
        const label =
          typeof item.id === "string" && item.id.trim().length > 0
            ? item.id.trim()
            : "unknown";
        reasons.push(`mutation ${label}: ${itemReasons.join(", ")}`);
      }
    }
    return { valid: true, reasons };
  }
  if (isPlainObject(mutationChecks)) {
    const reasons = collectMutationEntryFailureReasons(mutationChecks);
    if (
      mutationChecks.failed !== undefined &&
      mutationChecks.failed !== null &&
      (finiteNumber(mutationChecks.failed) === null ||
        mutationChecks.failed < 0)
    ) {
      return {
        valid: false,
        reasons: ["mutationChecks.failed must be a non-negative number"],
      };
    }
    return { valid: true, reasons };
  }
  return {
    valid: false,
    reasons: ["mutationChecks must be an array or object"],
  };
}

function collectMutationEntryFailureReasons(item) {
  const reasons = [];
  if (item.ok === false) reasons.push("ok=false");
  if (item.passed === false) reasons.push("passed=false");
  if (typeof item.verdict === "string" && item.verdict !== "PASS") {
    reasons.push(`verdict=${item.verdict}`);
  }
  if (item.exitCode !== undefined && item.exitCode !== 0) {
    reasons.push(`exitCode=${String(item.exitCode)}`);
  }
  const failedCount = finiteNumber(item.failed);
  if (failedCount !== null && failedCount > 0) {
    reasons.push(`failed=${failedCount}`);
  }
  const expected = finiteNumber(item.expectedMutations);
  const killed = finiteNumber(item.killedMutations);
  if (expected !== null && killed !== null && killed < expected) {
    reasons.push(`killedMutations=${killed}/${expected}`);
  }
  if (Array.isArray(item.errors) && item.errors.length > 0) {
    for (const err of item.errors) {
      if (typeof err === "string" && err.trim().length > 0) {
        reasons.push(err.trim());
      }
    }
  } else if (item.errors !== undefined && !Array.isArray(item.errors)) {
    reasons.push("errors field is not an array");
  }
  return reasons;
}

function collectFormalGateEntryFailureReasons(entry) {
  const reasons = [];
  if (entry.exitCode !== 0) {
    reasons.push(`exitCode=${String(entry.exitCode ?? "missing")}`);
  }
  if (entry.coverage !== "complete") {
    reasons.push(`coverage=${String(entry.coverage ?? "missing")}`);
  }
  if (typeof entry.verdict === "string" && entry.verdict !== "PASS") {
    reasons.push(`verdict=${entry.verdict}`);
  }
  if (
    typeof entry.leftOnQueue === "number" &&
    (!Number.isFinite(entry.leftOnQueue) || entry.leftOnQueue > 0)
  ) {
    reasons.push(`leftOnQueue=${String(entry.leftOnQueue)}`);
  } else if (
    typeof entry.states?.left === "number" &&
    (!Number.isFinite(entry.states.left) || entry.states.left > 0)
  ) {
    reasons.push(`states.left=${String(entry.states.left)}`);
  }
  if (entry.ok === false) reasons.push("ok=false");
  if (entry.passed === false) reasons.push("passed=false");
  if (Array.isArray(entry.errors) && entry.errors.length > 0) {
    for (const err of entry.errors) {
      if (typeof err === "string" && err.trim().length > 0) {
        reasons.push(err.trim());
      }
    }
  } else if (entry.errors !== undefined && !Array.isArray(entry.errors)) {
    reasons.push("errors field is not an array");
  }
  const mutationDesc = describeMutationCheckFailure(entry.mutationChecks);
  if (!mutationDesc.valid || mutationDesc.reasons.length > 0) {
    reasons.push(...mutationDesc.reasons);
  }
  return reasons;
}

function formatStateEvidence(states) {
  if (!isPlainObject(states)) return "";
  const parts = [];
  if (finiteNumber(states.distinct) !== null) {
    parts.push(`distinct=${states.distinct}`);
  }
  if (finiteNumber(states.generated) !== null) {
    parts.push(`generated=${states.generated}`);
  }
  if (finiteNumber(states.left) !== null) {
    parts.push(`left=${states.left}`);
  }
  return parts.length > 0 ? ` (states: ${parts.join(", ")})` : "";
}

function adaptFormalGateReport(report, options, findings, errors) {
  let skipped = 0;
  let reportFindings = 0;
  let totalCheckedModels = 0;
  let reportErrors = 0;
  const createdAt =
    validIsoTimestamp(report.startedAt) ??
    options.now ??
    new Date().toISOString();

  const processModelList = (key, kind) => {
    if (!hasOwn(report, key) || report[key] === undefined) return;
    if (!Array.isArray(report[key])) {
      errors.push(`formal-gate report field ${key} must be an array`);
      reportErrors += 1;
      return;
    }
    const suitePrefix =
      kind === "tla-ts" ? "formal-gate/tla-ts" : "formal-gate/tlc";
    for (const entry of report[key]) {
      totalCheckedModels += 1;
      if (!isPlainObject(entry)) {
        errors.push(`formal-gate ${key} entries must be JSON objects`);
        reportErrors += 1;
        continue;
      }
      const reasons = collectFormalGateEntryFailureReasons(entry);
      if (reasons.length === 0) {
        skipped += 1;
        continue;
      }
      const modelId =
        typeof entry.id === "string" && entry.id.trim().length > 0
          ? entry.id.trim()
          : "unknown-model";
      const scriptPath =
        typeof entry.script === "string" && entry.script.trim().length > 0
          ? entry.script.trim()
          : null;
      const skillPath =
        typeof entry.skill === "string" && entry.skill.trim().length > 0
          ? entry.skill.trim().replace(/\/+$/, "")
          : null;
      const defaultRepro =
        kind === "tlc"
          ? scriptPath
            ? `node ${scriptPath}`
            : skillPath
              ? `node ${skillPath}/scripts/check.mjs`
              : "pnpm formal:check"
          : "pnpm formal:check";
      const reproCommand =
        typeof entry.repro_command === "string" &&
        entry.repro_command.trim().length > 0
          ? entry.repro_command.trim()
          : defaultRepro;
      const extraEvidence = [];
      if (scriptPath) extraEvidence.push(scriptPath);
      else if (skillPath) extraEvidence.push(`${skillPath}/scripts/check.mjs`);
      const evidencePaths = collectEvidencePaths(entry, extraEvidence);

      const candidate = {
        schema_version: SCHEMA_VERSION,
        source: "formal-verify",
        severity: "p0",
        owner_role: entry.owner_role ?? options.ownerRole ?? "evolver",
        title: `[formal-verify] ${suitePrefix}: ${modelId} verification failed`,
        summary: `Formal verification gate (${suitePrefix}) failed for model ${modelId}: ${reasons.join("; ")}.${formatStateEvidence(entry.states)}`,
        repro_command: reproCommand,
        evidence_paths: evidencePaths,
        estimated_score_impact: entry.estimated_score_impact ?? 15,
        upstream_touch_risk: entry.upstream_touch_risk ?? "low",
        created_at: validIsoTimestamp(entry.created_at) ?? createdAt,
      };
      if (buildValidatedFormalFinding(candidate, options, findings, errors)) {
        reportFindings += 1;
      } else {
        reportErrors += 1;
      }
    }
  };

  processModelList("models", "tlc");
  processModelList("tlaTsModels", "tla-ts");

  if (hasOwn(report, "mutationChecks") && report.mutationChecks !== undefined) {
    if (Array.isArray(report.mutationChecks)) {
      for (const item of report.mutationChecks) {
        if (!isPlainObject(item)) {
          errors.push(
            "formal-gate mutationChecks entries must be JSON objects",
          );
          reportErrors += 1;
          continue;
        }
        const reasons = collectMutationEntryFailureReasons(item);
        if (reasons.length === 0) {
          skipped += 1;
          continue;
        }
        const modelId =
          typeof item.id === "string" && item.id.trim().length > 0
            ? item.id.trim()
            : "unknown-model";
        const manifestPath =
          typeof item.mutationsManifest === "string" &&
          item.mutationsManifest.trim().length > 0
            ? item.mutationsManifest.trim()
            : null;
        const candidate = {
          schema_version: SCHEMA_VERSION,
          source: "formal-verify",
          severity: "p0",
          owner_role: item.owner_role ?? options.ownerRole ?? "evolver",
          title: `[formal-verify] formal-gate/mutations: ${modelId} mutation check failed`,
          summary: `Formal verification gate mutation suite failed for ${modelId}: ${reasons.join("; ")}.`,
          repro_command:
            typeof item.repro_command === "string" &&
            item.repro_command.trim().length > 0
              ? item.repro_command.trim()
              : "node scripts/formal/formal-gate.mjs --mutate",
          evidence_paths: collectEvidencePaths(
            item,
            manifestPath ? [manifestPath] : ["scripts/formal/formal-gate.mjs"],
          ),
          estimated_score_impact: item.estimated_score_impact ?? 15,
          upstream_touch_risk: item.upstream_touch_risk ?? "low",
          created_at: validIsoTimestamp(item.created_at) ?? createdAt,
        };
        if (buildValidatedFormalFinding(candidate, options, findings, errors)) {
          reportFindings += 1;
        } else {
          reportErrors += 1;
        }
      }
    } else if (isPlainObject(report.mutationChecks)) {
      const desc = describeMutationCheckFailure(report.mutationChecks);
      if (!desc.valid) {
        errors.push(...desc.reasons);
        reportErrors += 1;
      } else if (desc.reasons.length > 0) {
        const candidate = {
          schema_version: SCHEMA_VERSION,
          source: "formal-verify",
          severity: "p0",
          owner_role: options.ownerRole ?? "evolver",
          title:
            "[formal-verify] formal-gate/mutations: mutation checks failed",
          summary: `Formal verification gate mutation checks failed: ${desc.reasons.join("; ")}.`,
          repro_command: "node scripts/formal/formal-gate.mjs --mutate",
          evidence_paths: ["scripts/formal/formal-gate.mjs"],
          estimated_score_impact: 15,
          upstream_touch_risk: "low",
          created_at: createdAt,
        };
        if (buildValidatedFormalFinding(candidate, options, findings, errors)) {
          reportFindings += 1;
        } else {
          reportErrors += 1;
        }
      } else {
        skipped += 1;
      }
    } else if (report.mutationChecks !== null) {
      errors.push(
        "formal-gate report field mutationChecks must be an array or object",
      );
      reportErrors += 1;
    }
  }

  if (report.ok === false && reportFindings === 0) {
    const candidate = {
      schema_version: SCHEMA_VERSION,
      source: "formal-verify",
      severity: "p0",
      owner_role: options.ownerRole ?? "evolver",
      title: "[formal-verify] formal-gate: formal verification gate failed",
      summary:
        "Formal verification gate reported top-level ok=false with no individual failing model entries (fail-closed fallback).",
      repro_command: "pnpm formal:check",
      evidence_paths: ["scripts/formal/formal-gate.mjs"],
      estimated_score_impact: 15,
      upstream_touch_risk: "low",
      created_at: createdAt,
    };
    if (buildValidatedFormalFinding(candidate, options, findings, errors)) {
      reportFindings += 1;
    } else {
      reportErrors += 1;
    }
  } else if (
    totalCheckedModels === 0 &&
    reportFindings === 0 &&
    reportErrors === 0 &&
    skipped === 0
  ) {
    errors.push("formal-gate report contains no models or tlaTsModels");
  }

  return skipped;
}

function normalizeTearEntry(rawEntry) {
  if (!isPlainObject(rawEntry)) return null;
  if (isPlainObject(rawEntry.report)) {
    const rep = rawEntry.report;
    const primaryFailure =
      rep.failure ?? (Array.isArray(rep.failures) ? rep.failures[0] : null);
    return {
      ...rep,
      id: rawEntry.test ?? rep.testId ?? rep.id ?? rep.target ?? "unknown",
      target: rep.target ?? null,
      status: rawEntry.status ?? rep.status ?? rep.verdict ?? "fail",
      passed:
        typeof rep.passed === "boolean"
          ? rep.passed
          : (rawEntry.status ?? rep.status) === "pass" &&
            Number(rep.failedRuns ?? rep.failed_runs ?? 0) === 0,
      runs: finiteNumber(rep.runs) ?? 0,
      failed_runs: finiteNumber(rep.failed_runs ?? rep.failedRuns) ?? 0,
      replay_token: rep.replay_token ?? primaryFailure?.replayToken ?? null,
      failure_name:
        rep.failure_name ??
        primaryFailure?.kind?.name ??
        primaryFailure?.origin?.operator ??
        null,
      failure_message:
        rep.failure_message ?? primaryFailure?.kind?.message ?? null,
    };
  }
  const primaryFailure =
    rawEntry.failure ??
    (Array.isArray(rawEntry.failures) ? rawEntry.failures[0] : null);
  return {
    ...rawEntry,
    id:
      rawEntry.id ??
      rawEntry.testId ??
      rawEntry.test ??
      rawEntry.target ??
      "unknown",
    target: rawEntry.target ?? null,
    status: rawEntry.status ?? rawEntry.verdict,
    failed_runs: finiteNumber(rawEntry.failed_runs ?? rawEntry.failedRuns) ?? 0,
    replay_token: rawEntry.replay_token ?? primaryFailure?.replayToken ?? null,
    failure_name:
      rawEntry.failure_name ??
      primaryFailure?.kind?.name ??
      primaryFailure?.origin?.operator ??
      null,
    failure_message:
      rawEntry.failure_message ?? primaryFailure?.kind?.message ?? null,
  };
}

function adaptSingleTearEntry(rawEntry, options, findings, errors) {
  const entry = normalizeTearEntry(rawEntry);
  if (!entry) {
    errors.push("Tear result entry must be a non-null JSON object");
    return { adapted: false, skipped: false };
  }

  const reasons = [];
  if (entry.passed === false) reasons.push("passed=false");
  if (entry.ok === false) reasons.push("ok=false");
  if (
    entry.status === "violated" ||
    entry.status === "fail" ||
    entry.status === "failed" ||
    entry.status === "error" ||
    entry.status === "updated_bug"
  ) {
    reasons.push(`status=${entry.status}`);
  }
  if (entry.failed_runs > 0) {
    reasons.push(`failed_runs=${entry.failed_runs}`);
  }
  if (
    typeof entry.failure_name === "string" &&
    entry.failure_name.trim().length > 0
  ) {
    reasons.push(`assertion=${entry.failure_name.trim()}`);
  }
  if (
    typeof entry.failure_message === "string" &&
    entry.failure_message.trim().length > 0
  ) {
    reasons.push(entry.failure_message.trim());
  }
  if (Array.isArray(entry.errors) && entry.errors.length > 0) {
    for (const err of entry.errors) {
      if (typeof err === "string" && err.trim().length > 0) {
        reasons.push(err.trim());
      }
    }
  }

  if (reasons.length === 0) {
    if (
      entry.passed === true ||
      entry.status === "pass" ||
      entry.status === "passed" ||
      entry.status === "ok"
    ) {
      return { adapted: false, skipped: true };
    }
    errors.push(
      `Tear result entry "${String(entry.id)}" has unrecognized status: ${String(entry.status ?? "missing")}`,
    );
    return { adapted: false, skipped: false };
  }

  const modelId =
    typeof entry.id === "string" && entry.id.trim().length > 0
      ? entry.id.trim()
      : "unknown-model";
  const target =
    typeof entry.target === "string" && entry.target.trim().length > 0
      ? entry.target.trim()
      : null;
  const failureLabel =
    typeof entry.failure_name === "string" &&
    entry.failure_name.trim().length > 0
      ? entry.failure_name.trim()
      : typeof entry.invariant === "string" && entry.invariant.trim().length > 0
        ? entry.invariant.trim()
        : "invariant";
  const reproCommand =
    typeof entry.repro_command === "string" &&
    entry.repro_command.trim().length > 0
      ? entry.repro_command.trim()
      : target
        ? `node evolution/guards/run-tear-suite.mjs --runs 200 -- ${target}`
        : "node evolution/guards/run-tear-suite.mjs --runs 200";
  const evidencePaths = collectEvidencePaths(
    entry,
    target ? [target] : ["evolution/guards/run-tear-suite.mjs"],
  );
  const runsSuffix =
    finiteNumber(entry.runs) !== null && entry.runs > 0
      ? ` (runs=${entry.runs}, failed_runs=${entry.failed_runs})`
      : "";
  const replaySuffix =
    typeof entry.replay_token === "string" &&
    entry.replay_token.trim().length > 0
      ? ` [replay_token=${entry.replay_token.trim()}]`
      : "";

  const candidate = {
    schema_version: SCHEMA_VERSION,
    source: "formal-verify",
    severity: "p0",
    owner_role: entry.owner_role ?? options.ownerRole ?? "evolver",
    title: `[formal-verify] tear/${modelId}: ${failureLabel} violated`,
    summary: `Tear formal model ${modelId}${target ? ` (${target})` : ""} failed: ${reasons.join("; ")}.${runsSuffix}${replaySuffix}`,
    repro_command: reproCommand,
    evidence_paths: evidencePaths,
    estimated_score_impact: entry.estimated_score_impact ?? 15,
    upstream_touch_risk: entry.upstream_touch_risk ?? "low",
    created_at:
      validIsoTimestamp(entry.created_at) ??
      options.now ??
      new Date().toISOString(),
  };

  const ok = buildValidatedFormalFinding(candidate, options, findings, errors);
  return { adapted: ok, skipped: false };
}

function adaptTearSuiteReport(report, options, findings, errors) {
  let skipped = 0;
  let suiteFindings = 0;
  let suiteErrors = 0;
  const createdAt = options.now ?? new Date().toISOString();

  const entriesKey = hasOwn(report, "results")
    ? "results"
    : hasOwn(report, "tests")
      ? "tests"
      : null;

  let entryCount = 0;
  if (entriesKey !== null) {
    if (!Array.isArray(report[entriesKey])) {
      errors.push(`Tear report field ${entriesKey} must be an array`);
      return skipped;
    }
    entryCount = report[entriesKey].length;
    for (const rawEntry of report[entriesKey]) {
      const outcome = adaptSingleTearEntry(rawEntry, options, findings, errors);
      if (outcome.adapted) suiteFindings += 1;
      else if (outcome.skipped) skipped += 1;
      else suiteErrors += 1;
    }
  }

  const discovered = finiteNumber(report.discovered_models);
  const executed = finiteNumber(report.executed_models);
  if (discovered !== null && executed !== null && executed < discovered) {
    const candidate = {
      schema_version: SCHEMA_VERSION,
      source: "formal-verify",
      severity: "p0",
      owner_role: options.ownerRole ?? "evolver",
      title: "[formal-verify] tear-suite: incomplete model execution",
      summary: `Tear formal suite executed ${executed} of ${discovered} discovered models.`,
      repro_command: "node evolution/guards/run-tear-suite.mjs --runs 200",
      evidence_paths: ["evolution/guards/run-tear-suite.mjs"],
      estimated_score_impact: 15,
      upstream_touch_risk: "low",
      created_at: createdAt,
    };
    if (buildValidatedFormalFinding(candidate, options, findings, errors)) {
      suiteFindings += 1;
    } else {
      suiteErrors += 1;
    }
  }

  const topTlaViolations = finiteNumber(report.tla_violations);
  const topFailedModels = finiteNumber(report.failed_models);
  const topFailed =
    report.ok === false ||
    report.status === "fail" ||
    report.status === "violated" ||
    (topTlaViolations !== null && topTlaViolations > 0) ||
    (topFailedModels !== null && topFailedModels > 0);
  if (topFailed && suiteFindings === 0) {
    const candidate = {
      schema_version: SCHEMA_VERSION,
      source: "formal-verify",
      severity: "p0",
      owner_role: options.ownerRole ?? "evolver",
      title: "[formal-verify] tear-suite: formal verification failed",
      summary: `Tear formal suite reported failure (tla_violations=${String(report.tla_violations ?? "unknown")}, failed_models=${String(report.failed_models ?? "unknown")}) with no individual failing entries.`,
      repro_command: "node evolution/guards/run-tear-suite.mjs --runs 200",
      evidence_paths: ["evolution/guards/run-tear-suite.mjs"],
      estimated_score_impact: 15,
      upstream_touch_risk: "low",
      created_at: createdAt,
    };
    buildValidatedFormalFinding(candidate, options, findings, errors);
  } else if (entryCount === 0 && suiteFindings === 0 && suiteErrors === 0) {
    errors.push("Tear formal report contains no executed model results");
  }

  return skipped;
}

function isFormalGateReport(item) {
  return (
    hasOwn(item, "models") ||
    hasOwn(item, "tlaTsModels") ||
    hasOwn(item, "mutationChecks")
  );
}

function isTearSuiteReport(item) {
  return (
    hasOwn(item, "results") ||
    hasOwn(item, "tests") ||
    item.runner === "evolution/guards/run-tear-suite.mjs" ||
    (typeof item.discovered_models === "number" &&
      typeof item.executed_models === "number")
  );
}

function isLegacyFormalResult(item) {
  return (
    item.status === "updated_bug" ||
    (typeof item.suite === "string" &&
      typeof item.passed !== "boolean" &&
      item.failed_runs === undefined &&
      item.failedRuns === undefined &&
      item.testId === undefined &&
      item.target === undefined)
  );
}

function isSingleTearResult(item) {
  return (
    typeof item.passed === "boolean" ||
    typeof item.failed_runs === "number" ||
    typeof item.failedRuns === "number" ||
    typeof item.testId === "string" ||
    item.status === "violated" ||
    ((typeof item.id === "string" || typeof item.target === "string") &&
      typeof item.status === "string")
  );
}

/**
 * Adapts a single formal report or batch of reports into validated `p0`
 * `formal-verify` findings. Supports:
 * - `scripts/formal/formal-gate.mjs --report` (TLC, TLA-ts, mutationChecks, top-level ok=false)
 * - `evolution/guards/run-tear-suite.mjs --formal-out` and single/multi Tear results
 * - Legacy single `updated_bug` formal verification summaries
 */
export function adaptFormalVerificationBatch(input, options = {}) {
  const findings = [];
  const errors = [];
  let skippedNonBugCount = 0;

  const items = Array.isArray(input) ? input : [input];
  for (const item of items) {
    if (!isPlainObject(item)) {
      errors.push("formal result must be a non-null JSON object");
      continue;
    }

    if (isFormalGateReport(item)) {
      skippedNonBugCount += adaptFormalGateReport(
        item,
        options,
        findings,
        errors,
      );
      continue;
    }

    if (isTearSuiteReport(item)) {
      skippedNonBugCount += adaptTearSuiteReport(
        item,
        options,
        findings,
        errors,
      );
      continue;
    }

    if (isLegacyFormalResult(item)) {
      const adapted = adaptFormalVerificationResult(item, options);
      if (adapted.adapted) findings.push(adapted.finding);
      else if (adapted.skipped) skippedNonBugCount += 1;
      else errors.push(adapted.errors.join("; "));
      continue;
    }

    if (isSingleTearResult(item)) {
      const outcome = adaptSingleTearEntry(item, options, findings, errors);
      if (outcome.skipped) skippedNonBugCount += 1;
      continue;
    }

    if (item.ok === false) {
      buildValidatedFormalFinding(
        {
          schema_version: SCHEMA_VERSION,
          source: "formal-verify",
          severity: "p0",
          owner_role: options.ownerRole ?? "evolver",
          title: "[formal-verify] formal-gate: formal verification gate failed",
          summary:
            "Formal verification result reported ok=false with no individual failing entries (fail-closed fallback).",
          repro_command: "pnpm formal:check",
          evidence_paths: ["scripts/formal/formal-gate.mjs"],
          estimated_score_impact: 15,
          upstream_touch_risk: "low",
          created_at: options.now ?? new Date().toISOString(),
        },
        options,
        findings,
        errors,
      );
      continue;
    }

    const adapted = adaptFormalVerificationResult(item, options);
    if (adapted.adapted) findings.push(adapted.finding);
    else if (adapted.skipped) skippedNonBugCount += 1;
    else errors.push(adapted.errors.join("; "));
  }

  return {
    findings,
    skippedNonBugCount,
    errors,
  };
}

/**
 * Parses a single JSON object, JSON array, `{ findings: [...] }` wrapper, or
 * newline-delimited JSONL text into an array of raw objects.
 */
export function parseFindingsInput(rawText, filePath = "") {
  const trimmed = String(rawText ?? "").trim();
  if (trimmed.length === 0) return [];

  const isJsonl = filePath.toLowerCase().endsWith(".jsonl");
  if (!isJsonl) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray(parsed.findings)
      ) {
        return parsed.findings;
      }
      return [parsed];
    } catch {
      // Fall through to JSONL parsing when standard JSON parsing fails.
    }
  }

  const items = [];
  const lines = trimmed.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.length === 0) continue;
    try {
      items.push(JSON.parse(line));
    } catch (error) {
      throw new Error(
        `Invalid JSON on line ${index + 1} of ${filePath || "input"}: ${error.message}`,
        { cause: error },
      );
    }
  }
  return items;
}

/**
 * Adapts a formal-verification summary object into a validated `p0`
 * `formal-verify` finding when `status === "updated_bug"`.
 * Non-bug statuses (for example `"pass"` or `"model_drift"`) are skipped.
 */
export function adaptFormalVerificationResult(result, options = {}) {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return {
      adapted: false,
      skipped: false,
      errors: ["formal result must be a non-null JSON object"],
      finding: null,
    };
  }

  if (result.status !== "updated_bug") {
    return {
      adapted: false,
      skipped: true,
      reason: `non_bug_status:${String(result.status ?? "missing")}`,
      errors: [],
      finding: null,
    };
  }

  const suite = typeof result.suite === "string" ? result.suite.trim() : "";
  const invariant =
    typeof result.invariant === "string" ? result.invariant.trim() : "";
  const preErrors = [];
  if (suite.length === 0) {
    preErrors.push("formal result requires a non-empty suite");
  }
  if (invariant.length === 0) {
    preErrors.push("formal result requires a non-empty invariant");
  }
  if (preErrors.length > 0) {
    return {
      adapted: false,
      skipped: false,
      errors: preErrors,
      finding: null,
    };
  }

  const evidencePaths = [];
  if (
    typeof result.patch_path === "string" &&
    result.patch_path.trim() !== ""
  ) {
    evidencePaths.push(result.patch_path.trim());
  }
  if (Array.isArray(result.evidence_paths)) {
    for (const entry of result.evidence_paths) {
      if (typeof entry === "string" && entry.trim() !== "") {
        evidencePaths.push(entry.trim());
      }
    }
  }

  const summary =
    typeof result.summary === "string" && result.summary.trim().length > 0
      ? result.summary.trim()
      : `Formal verification suite ${suite} found a code bug violating invariant ${invariant}.`;

  const candidate = {
    schema_version: SCHEMA_VERSION,
    source: "formal-verify",
    severity: "p0",
    owner_role: result.owner_role ?? "evolver",
    title: `[formal-verify] ${suite}: ${invariant} violated`,
    summary,
    repro_command: result.repro_command ?? "",
    evidence_paths: evidencePaths,
    estimated_score_impact: result.estimated_score_impact ?? 15,
    upstream_touch_risk: result.upstream_touch_risk ?? "low",
    created_at: result.created_at ?? options.now ?? new Date().toISOString(),
  };

  if (result.autonomy_tier !== undefined) {
    candidate.autonomy_tier = result.autonomy_tier;
  }
  if (result.touches_evaluator !== undefined) {
    candidate.touches_evaluator = result.touches_evaluator;
  }
  if (result.schema_breaking !== undefined) {
    candidate.schema_breaking = result.schema_breaking;
  }

  const validation = validateFinding(candidate, options);
  if (!validation.valid) {
    return {
      adapted: false,
      skipped: false,
      errors: validation.errors,
      finding: null,
    };
  }

  return {
    adapted: true,
    skipped: false,
    errors: [],
    finding: validation.normalized,
  };
}

/**
 * Builds a structured repeat-occurrence comment when new evidence or a changed
 * repro command arrives for an already-open finding issue.
 */
export function buildRepeatComment(finding, diff) {
  const lines = [
    `<!-- lingerx-finding-repeat:${finding.id} -->`,
    "",
    "### Repeat Occurrence Detected with Updated Evidence",
    "",
    `- **Finding ID**: \`${finding.id}\``,
    `- **Observed At**: \`${finding.created_at}\``,
    `- **Severity**: \`${finding.severity}\``,
    `- **Autonomy Tier**: \`${finding.autonomy_tier}\``,
  ];

  if (diff.reproChanged) {
    lines.push("", "#### Updated Repro Command", "");
    if (finding.repro_command) {
      lines.push("```sh", finding.repro_command, "```");
    } else {
      lines.push("_Repro command cleared._");
    }
  }

  if (diff.newEvidencePaths.length > 0) {
    lines.push("", "#### New Evidence Paths", "");
    for (const evidencePath of diff.newEvidencePaths) {
      lines.push(`- \`${evidencePath}\``);
    }
  }

  lines.push("", "#### Latest Summary", "", finding.summary);
  return `${lines.join("\n")}\n`;
}

function defaultGhRunner(args, stdinText) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input: stdinText,
    stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function parseIssueNumberFromUrl(text) {
  const match = /\/issues\/(\d+)\b/.exec(String(text ?? ""));
  return match ? Number(match[1]) : null;
}

function listOpenIssuesViaGh({ repo, ghRunner }) {
  const args = [
    "issue",
    "list",
    "--state",
    "open",
    "--limit",
    "500",
    "--json",
    "number,title,body,labels,createdAt",
  ];
  if (repo) args.push("--repo", repo);
  const stdout = ghRunner(args);
  const parsed = JSON.parse(stdout || "[]");
  if (!Array.isArray(parsed)) {
    throw new Error("gh issue list did not return a JSON array");
  }
  return parsed;
}

function normalizeCommand(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

function diffEvidence(existingEvidence, finding) {
  const existingPaths = new Set(existingEvidence.evidence_paths ?? []);
  const newEvidencePaths = (finding.evidence_paths ?? []).filter(
    (entry) => !existingPaths.has(entry),
  );
  const reproChanged =
    normalizeCommand(existingEvidence.repro_command) !==
    normalizeCommand(finding.repro_command);

  return {
    changed: reproChanged || newEvidencePaths.length > 0,
    reproChanged,
    newEvidencePaths,
  };
}

/**
 * Deduplicates and ingests raw findings into GitHub issues (or dry-run plan).
 */
export function ingestFindings(rawFindings, options = {}) {
  const {
    repo = null,
    existingIssues = null,
    dryRun = false,
    commentOnRepeat = false,
    now = new Date().toISOString(),
    ghRunner = defaultGhRunner,
    skippedNonBugCount = 0,
  } = options;

  const openIssues =
    existingIssues !== null
      ? existingIssues
      : listOpenIssuesViaGh({ repo, ghRunner });

  const existingById = new Map();
  for (const issue of openIssues) {
    if (
      typeof issue?.state === "string" &&
      issue.state.trim().toLowerCase() !== "open"
    ) {
      continue;
    }
    const findingId = extractFindingIdFromBody(issue?.body ?? "");
    if (!findingId || existingById.has(findingId)) continue;
    existingById.set(findingId, {
      number: issue.number ?? null,
      title: issue.title ?? "",
      evidence: extractEvidenceFromBody(issue.body ?? ""),
    });
  }

  const counts = {
    total: rawFindings.length,
    created: 0,
    planned_create: 0,
    commented_repeat: 0,
    planned_comment_repeat: 0,
    skipped_duplicate: 0,
    skipped_non_bug: skippedNonBugCount,
    invalid: 0,
  };
  const results = [];

  for (let index = 0; index < rawFindings.length; index += 1) {
    const raw = rawFindings[index];
    const validation = validateFinding(raw, { now });
    if (!validation.valid) {
      counts.invalid += 1;
      results.push({
        index,
        status: "invalid",
        action: "invalid",
        dry_run: dryRun,
        finding_id: null,
        title: typeof raw?.title === "string" ? raw.title : "",
        errors: validation.errors,
      });
      continue;
    }

    const finding = validation.normalized;
    const existing = existingById.get(finding.id);

    if (existing) {
      const diff = diffEvidence(existing.evidence, finding);
      if (commentOnRepeat && diff.changed && existing.number !== null) {
        const commentBody = buildRepeatComment(finding, diff);
        const mergedEvidence = {
          repro_command: finding.repro_command,
          evidence_paths: [
            ...new Set([
              ...existing.evidence.evidence_paths,
              ...finding.evidence_paths,
            ]),
          ],
        };
        existing.evidence = mergedEvidence;

        if (dryRun) {
          counts.planned_comment_repeat += 1;
          results.push({
            index,
            status: "planned_comment_repeat",
            action: "comment_repeat",
            dry_run: true,
            finding_id: finding.id,
            title: finding.title,
            existing_issue_number: existing.number,
            repro_changed: diff.reproChanged,
            new_evidence_paths: diff.newEvidencePaths,
            comment_body: commentBody,
          });
        } else {
          const args = [
            "issue",
            "comment",
            String(existing.number),
            "--body-file",
            "-",
          ];
          if (repo) args.push("--repo", repo);
          ghRunner(args, commentBody);
          counts.commented_repeat += 1;
          results.push({
            index,
            status: "commented_repeat",
            action: "comment_repeat",
            dry_run: false,
            finding_id: finding.id,
            title: finding.title,
            existing_issue_number: existing.number,
            repro_changed: diff.reproChanged,
            new_evidence_paths: diff.newEvidencePaths,
          });
        }
        continue;
      }

      counts.skipped_duplicate += 1;
      results.push({
        index,
        status: "skipped_duplicate",
        action: "skipped_duplicate",
        dry_run: dryRun,
        finding_id: finding.id,
        title: finding.title,
        existing_issue_number: existing.number,
        reason: diff.changed
          ? "duplicate_open_issue"
          : "duplicate_unchanged_evidence",
      });
      continue;
    }

    const labels = findingLabels(finding);
    const body = renderFindingIssueBody(finding);

    if (dryRun) {
      counts.planned_create += 1;
      existingById.set(finding.id, {
        number: null,
        title: finding.title,
        evidence: {
          repro_command: finding.repro_command,
          evidence_paths: [...finding.evidence_paths],
        },
      });
      results.push({
        index,
        status: "planned_create",
        action: "create",
        dry_run: true,
        finding_id: finding.id,
        title: finding.title,
        severity: finding.severity,
        autonomy_tier: finding.autonomy_tier,
        owner_role: finding.owner_role,
        source: finding.source,
        labels,
        body,
        issue_number: null,
      });
      continue;
    }

    const args = [
      "issue",
      "create",
      "--title",
      finding.title,
      "--body-file",
      "-",
    ];
    if (repo) args.push("--repo", repo);
    for (const label of labels) {
      args.push("--label", label);
    }
    const stdout = ghRunner(args, body).trim();
    const issueNumber = parseIssueNumberFromUrl(stdout);
    counts.created += 1;
    existingById.set(finding.id, {
      number: issueNumber,
      title: finding.title,
      evidence: {
        repro_command: finding.repro_command,
        evidence_paths: [...finding.evidence_paths],
      },
    });
    results.push({
      index,
      status: "created",
      action: "create",
      dry_run: false,
      finding_id: finding.id,
      title: finding.title,
      severity: finding.severity,
      autonomy_tier: finding.autonomy_tier,
      owner_role: finding.owner_role,
      source: finding.source,
      labels,
      issue_number: issueNumber,
      issue_url: stdout,
    });
  }

  return {
    schema_version: SCHEMA_VERSION,
    dry_run: dryRun,
    repo,
    counts,
    results,
  };
}

export function parseArguments(argv) {
  const options = {
    input: null,
    fromFormalResult: null,
    fromFormalResults: [],
    repo: null,
    existingIssues: null,
    dryRun: false,
    commentOnRepeat: false,
    json: false,
    now: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const rawArg = argv[index];
    const eqIndex = rawArg.indexOf("=");
    const flag = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const readValue = () => {
      if (eqIndex !== -1) return rawArg.slice(eqIndex + 1);
      index += 1;
      if (index >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[index];
    };

    if (flag === "--input") options.input = readValue();
    else if (flag === "--from-formal-result") {
      const formalPath = readValue();
      if (!formalPath || formalPath.startsWith("-")) {
        throw new Error(`${flag} requires a value`);
      }
      options.fromFormalResult = formalPath;
      options.fromFormalResults.push(formalPath);
    } else if (flag === "--repo") options.repo = readValue();
    else if (flag === "--existing-issues") options.existingIssues = readValue();
    else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--comment-on-repeat") options.commentOnRepeat = true;
    else if (flag === "--json") options.json = true;
    else if (flag === "--now") options.now = readValue();
    else if (flag === "--help" || flag === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${rawArg}`);
    }
  }

  if (options.help) return options;

  if (!options.input && options.fromFormalResults.length === 0) {
    throw new Error(
      "Provide at least one of --input <path> or --from-formal-result <path>",
    );
  }
  if (options.now !== null && Number.isNaN(Date.parse(options.now))) {
    throw new Error(`Invalid --now timestamp: ${options.now}`);
  }
  return options;
}

function formatTextReport(report) {
  const lines = [
    `Intake summary (dry_run=${report.dry_run}): total=${report.counts.total} created=${report.counts.created} planned_create=${report.counts.planned_create} commented_repeat=${report.counts.commented_repeat} planned_comment_repeat=${report.counts.planned_comment_repeat} skipped_duplicate=${report.counts.skipped_duplicate} skipped_non_bug=${report.counts.skipped_non_bug} invalid=${report.counts.invalid}`,
  ];
  for (const item of report.results) {
    if (item.status === "invalid") {
      lines.push(`  [invalid] index=${item.index}: ${item.errors.join("; ")}`);
    } else if (item.status === "skipped_duplicate") {
      lines.push(
        `  [skipped_duplicate] ${item.finding_id} (existing=#${item.existing_issue_number ?? "batch"}) ${item.title}`,
      );
    } else if (
      item.status === "commented_repeat" ||
      item.status === "planned_comment_repeat"
    ) {
      lines.push(
        `  [${item.status}] ${item.finding_id} (#${item.existing_issue_number}) ${item.title}`,
      );
    } else {
      lines.push(
        `  [${item.status}] ${item.finding_id} [${item.severity}/${item.autonomy_tier}/${item.owner_role}] ${item.title}`,
      );
    }
  }
  return lines.join("\n");
}

function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exit(2);
  }

  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const now = options.now ?? new Date().toISOString();
  const rawFindings = [];
  let skippedNonBugCount = 0;
  const formalErrors = [];

  if (options.input) {
    const content = readFileSync(options.input, "utf8");
    rawFindings.push(...parseFindingsInput(content, options.input));
  }

  for (const formalPath of options.fromFormalResults) {
    const content = readFileSync(formalPath, "utf8");
    const formalItems = parseFindingsInput(content, formalPath);
    const batch = adaptFormalVerificationBatch(formalItems, { now });
    rawFindings.push(...batch.findings);
    skippedNonBugCount += batch.skippedNonBugCount;
    formalErrors.push(...batch.errors);
  }

  if (formalErrors.length > 0) {
    console.error(
      `Invalid formal verification result:\n- ${formalErrors.join("\n- ")}`,
    );
    process.exit(1);
  }

  let existingIssues = null;
  if (options.existingIssues) {
    const parsed = JSON.parse(readFileSync(options.existingIssues, "utf8"));
    if (!Array.isArray(parsed)) {
      console.error("--existing-issues file must contain a JSON array");
      process.exit(2);
    }
    existingIssues = parsed;
  }

  const report = ingestFindings(rawFindings, {
    repo: options.repo,
    existingIssues,
    dryRun: options.dryRun,
    commentOnRepeat: options.commentOnRepeat,
    now,
    skippedNonBugCount,
  });

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTextReport(report));
  }

  if (report.counts.invalid > 0) {
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
