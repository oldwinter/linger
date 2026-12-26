#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

import {
  DEFAULT_POLICY_PATH,
  computeScorecard,
  loadPolicy,
  renderScorecardMarkdown,
} from "./schema.mjs";

const CONVENTIONAL_HEADER_RE = /^([a-z]+)(?:\(([^)]+)\))?!?:\s/;
const MERGE_PR_BRANCH_RE =
  /^Merge pull request #\d+ from ([^/]+)\/(?:\1\/)?([a-z]+)[/-]/;
const NOISE_OVERLAP_FILE_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|go\.sum)$/;
const ELIGIBLE_CHANGE_TYPES = new Set([
  "feat",
  "perf",
  "refactor",
  "build",
  "ci",
]);
const REWORK_TYPES = new Set(["fix", "revert"]);
const REWORK_WINDOW_SECONDS = 24 * 60 * 60;

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function tryGit(args, cwd) {
  try {
    return { ok: true, stdout: runGit(args, cwd), stderr: "", status: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : "",
      status: typeof error?.status === "number" ? error.status : 1,
    };
  }
}

function splitNonEmptyLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function measureGitDriftAndRework({
  repoRoot,
  upstreamRef = "upstream/main",
  headRef = "HEAD",
  commitLimit = 200,
}) {
  const result = {
    commit_sha: null,
    short_sha: null,
    branch: null,
    upstream_ref: upstreamRef,
    upstream_sha: null,
    merge_base_sha: null,
    upstream_conflict_files: null,
    fork_modified_upstream_files: null,
    fork_added_files: null,
    upstream_total_files: null,
    fork_core_overlap_ratio: null,
    pr_24h_rework_rate: null,
    rework_eligible_commits: 0,
    rework_triggered_commits: 0,
    commits_analyzed: 0,
  };

  const headShaRes = tryGit(
    ["rev-parse", "--verify", `${headRef}^{commit}`],
    repoRoot,
  );
  if (!headShaRes.ok) {
    return result;
  }
  result.commit_sha = headShaRes.stdout.trim();
  result.short_sha = result.commit_sha.slice(0, 9);

  const branchRes = tryGit(["rev-parse", "--abbrev-ref", headRef], repoRoot);
  if (branchRes.ok) {
    result.branch = branchRes.stdout.trim();
  }

  const upstreamShaRes = tryGit(
    ["rev-parse", "--verify", `${upstreamRef}^{commit}`],
    repoRoot,
  );
  if (upstreamShaRes.ok) {
    result.upstream_sha = upstreamShaRes.stdout.trim();
    const mergeBaseRes = tryGit(
      ["merge-base", result.upstream_sha, result.commit_sha],
      repoRoot,
    );
    if (mergeBaseRes.ok) {
      const mergeBase = mergeBaseRes.stdout.trim();
      result.merge_base_sha = mergeBase;

      const conflictCount = measureMergeTreeConflicts(
        repoRoot,
        result.commit_sha,
        result.upstream_sha,
      );
      result.upstream_conflict_files = conflictCount;

      const modifiedUpstreamRes = tryGit(
        [
          "diff",
          "--diff-filter=MD",
          "--name-only",
          mergeBase,
          result.commit_sha,
        ],
        repoRoot,
      );
      const addedForkRes = tryGit(
        [
          "diff",
          "--diff-filter=A",
          "--name-only",
          mergeBase,
          result.commit_sha,
        ],
        repoRoot,
      );
      const totalUpstreamRes = tryGit(
        ["ls-tree", "-r", "--name-only", mergeBase],
        repoRoot,
      );

      if (modifiedUpstreamRes.ok && totalUpstreamRes.ok) {
        const modifiedCount = splitNonEmptyLines(
          modifiedUpstreamRes.stdout,
        ).length;
        const totalCount = splitNonEmptyLines(totalUpstreamRes.stdout).length;
        result.fork_modified_upstream_files = modifiedCount;
        result.upstream_total_files = totalCount;
        result.fork_core_overlap_ratio =
          totalCount > 0 ? round(modifiedCount / totalCount, 6) : null;
      }
      if (addedForkRes.ok) {
        result.fork_added_files = splitNonEmptyLines(
          addedForkRes.stdout,
        ).length;
      }
    }
  }

  const logRes = tryGit(
    [
      "log",
      "--first-parent",
      "-m",
      "-n",
      String(commitLimit),
      "--format=__COMMIT__%x1f%H%x1f%ct%x1f%s",
      "--name-only",
      headRef,
    ],
    repoRoot,
  );
  if (logRes.ok) {
    const reworkStats = computeReworkRateFromGitLog(logRes.stdout);
    result.commits_analyzed = reworkStats.commits_analyzed;
    result.rework_eligible_commits = reworkStats.eligible_commits;
    result.rework_triggered_commits = reworkStats.reworked_commits;
    result.pr_24h_rework_rate = reworkStats.rework_rate;
  }

  return result;
}

function measureMergeTreeConflicts(repoRoot, headRef, upstreamRef) {
  const mergeTreeRes = tryGit(
    ["merge-tree", "--write-tree", "--name-only", headRef, upstreamRef],
    repoRoot,
  );
  if (mergeTreeRes.ok) {
    return 0;
  }
  if (mergeTreeRes.status === 1 && mergeTreeRes.stdout.trim().length > 0) {
    const lines = mergeTreeRes.stdout.split(/\r?\n/);
    const conflicted = new Set();
    // Line 0 is the resulting tree OID; lines until the first empty line are conflicted paths.
    for (let index = 1; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (line === "") break;
      conflicted.add(line);
    }
    return conflicted.size;
  }

  // Two edits to one file can merge cleanly. Only report measured conflicts.
  return null;
}

export function computeReworkRateFromGitLog(rawLog) {
  const commits = [];
  let current = null;

  for (const line of rawLog.split(/\r?\n/)) {
    if (line.startsWith("__COMMIT__\x1f")) {
      if (current) commits.push(current);
      const parts = line.split("\x1f");
      const sha = parts[1] ?? "";
      const timestamp = Number.parseInt(parts[2] ?? "0", 10);
      const subject = parts.slice(3).join("\x1f");
      const convMatch = CONVENTIONAL_HEADER_RE.exec(subject);
      const mergeMatch = convMatch ? null : MERGE_PR_BRANCH_RE.exec(subject);
      current = {
        sha,
        timestamp: Number.isFinite(timestamp) ? timestamp : 0,
        type: convMatch?.[1] ?? mergeMatch?.[2] ?? null,
        scope: convMatch?.[2] ?? null,
        files: new Set(),
      };
      continue;
    }
    const trimmed = line.trim();
    if (current && trimmed.length > 0 && !NOISE_OVERLAP_FILE_RE.test(trimmed)) {
      current.files.add(trimmed);
    }
  }
  if (current) commits.push(current);

  const eligible = commits.filter((entry) =>
    ELIGIBLE_CHANGE_TYPES.has(entry.type),
  );
  const reworks = commits.filter((entry) => REWORK_TYPES.has(entry.type));

  if (eligible.length === 0) {
    return {
      commits_analyzed: commits.length,
      eligible_commits: 0,
      reworked_commits: 0,
      rework_rate: null,
    };
  }

  let reworkedCount = 0;
  for (const change of eligible) {
    const hasFollowUpFix = reworks.some((fixCommit) => {
      const deltaSeconds = fixCommit.timestamp - change.timestamp;
      if (deltaSeconds <= 0 || deltaSeconds > REWORK_WINDOW_SECONDS) {
        return false;
      }
      if (change.files.size > 0 && fixCommit.files.size > 0) {
        for (const file of change.files) {
          if (fixCommit.files.has(file)) return true;
        }
        return false;
      }
      return Boolean(change.scope && fixCommit.scope === change.scope);
    });
    if (hasFollowUpFix) reworkedCount += 1;
  }

  return {
    commits_analyzed: commits.length,
    eligible_commits: eligible.length,
    reworked_commits: reworkedCount,
    rework_rate: round(reworkedCount / eligible.length, 6),
  };
}

export function measureWebManifest(manifestPath) {
  const resolvedPath = path.resolve(manifestPath);
  const parsed = readJsonFile(resolvedPath);

  const directBrotli = finiteNumber(
    parsed.web_initial_js_brotli_bytes ?? parsed.initialJavaScript?.brotliBytes,
  );
  if (directBrotli !== null) {
    return {
      manifest_path: resolvedPath,
      web_initial_js_brotli_bytes: directBrotli,
      web_initial_js_minified_bytes: finiteNumber(
        parsed.web_initial_js_minified_bytes ??
          parsed.initialJavaScript?.minifiedBytes,
      ),
      files: Array.isArray(parsed.initialJavaScript?.files)
        ? parsed.initialJavaScript.files
        : [],
    };
  }

  const entries = Object.entries(parsed).filter(
    ([, chunk]) => chunk && typeof chunk === "object" && chunk.isEntry === true,
  );
  if (entries.length !== 1) {
    throw new Error(
      `Expected one entry chunk in Vite manifest ${resolvedPath}, found ${entries.length}.`,
    );
  }

  const visited = new Set();
  const initialFiles = [];
  const visit = (manifestKey) => {
    if (visited.has(manifestKey)) return;
    visited.add(manifestKey);
    const chunk = parsed[manifestKey];
    if (!chunk) {
      throw new Error(`Missing Vite manifest chunk: ${manifestKey}`);
    }
    if (
      typeof chunk.file === "string" &&
      /\.m?js$/i.test(chunk.file) &&
      !initialFiles.includes(chunk.file)
    ) {
      initialFiles.push(chunk.file);
    }
    for (const importedKey of chunk.imports ?? []) {
      visit(importedKey);
    }
  };
  visit(entries[0][0]);

  const manifestDir = path.dirname(resolvedPath);
  const distRoot =
    path.basename(manifestDir) === ".vite"
      ? path.dirname(manifestDir)
      : manifestDir;

  let minifiedBytes = 0;
  let brotliBytes = 0;

  for (const relativeFile of initialFiles) {
    const assetPath = path.join(distRoot, relativeFile);
    const rawBuffer = readFileSync(assetPath);
    minifiedBytes += rawBuffer.length;

    const precompressedPath = `${assetPath}.br`;
    if (existsSync(precompressedPath)) {
      brotliBytes += Math.min(
        rawBuffer.length,
        statSync(precompressedPath).size,
      );
    } else {
      const compressed = brotliCompressSync(rawBuffer, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
      });
      brotliBytes += Math.min(rawBuffer.length, compressed.length);
    }
  }

  return {
    manifest_path: resolvedPath,
    web_initial_js_brotli_bytes: brotliBytes,
    web_initial_js_minified_bytes: minifiedBytes,
    files: initialFiles,
  };
}

function readDesktopVersion(repoRoot) {
  const pkgPath = path.join(repoRoot, "apps", "desktop", "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed = readJsonFile(pkgPath);
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

function extractCuaMetrics(data) {
  const out = {};
  const holdoutPassAt1 = finiteNumber(
    data.holdout_pass_at_1 ?? data.holdout?.passAt1,
  );
  if (holdoutPassAt1 !== null) out.holdout_pass_at_1 = holdoutPassAt1;

  let holdoutPassHat3 = finiteNumber(
    data.holdout_pass_hat_3 ?? data.holdout?.passHat3,
  );
  if (holdoutPassHat3 === null && Array.isArray(data.cases)) {
    const holdoutCases = data.cases.filter(
      (entry) => entry && entry.holdout === true,
    );
    const estimates = holdoutCases
      .map((entry) => finiteNumber(entry.passHatKEstimate))
      .filter((value) => value !== null);
    if (estimates.length > 0) {
      holdoutPassHat3 = round(
        estimates.reduce((sum, value) => sum + value, 0) / estimates.length,
        6,
      );
    }
  }
  if (holdoutPassHat3 !== null) out.holdout_pass_hat_3 = holdoutPassHat3;

  const negativeSafety = finiteNumber(
    data.negative_safety_rate ?? data.e4?.passRate,
  );
  if (negativeSafety !== null) out.negative_safety_rate = negativeSafety;

  return out;
}

function extractMemoryMetrics(data) {
  const out = {};
  const qaAccuracy = finiteNumber(
    data.qa_accuracy ?? data.accuracy ?? data.overall_accuracy,
  );
  if (qaAccuracy !== null) out.qa_accuracy = qaAccuracy;

  const failedSubjects = finiteNumber(
    data.night_failed_subjects ?? data.failed_subjects,
  );
  if (failedSubjects !== null) out.night_failed_subjects = failedSubjects;

  return out;
}

function extractBenchmarkMetrics(data) {
  const out = {};
  const decodeTokPerS = finiteNumber(
    data.decode_tok_per_s ??
      data.speed?.decode_tok_s ??
      data.local_model_tok_per_s,
  );
  if (decodeTokPerS !== null) out.decode_tok_per_s = decodeTokPerS;

  let toolPrecision = finiteNumber(data.tool_precision_rate);
  if (toolPrecision === null) {
    const pct = finiteNumber(data.agent_probe?.tool_call_fidelity_pct);
    if (pct !== null) {
      toolPrecision = round(pct / 100, 6);
    }
  }
  if (toolPrecision !== null) out.tool_precision_rate = toolPrecision;

  return out;
}

function extractVerifyMetrics(data) {
  const out = {};
  let verifyPassRate = finiteNumber(data.verify_pass_rate ?? data.pass_rate);
  if (
    verifyPassRate === null &&
    finiteNumber(data.passed) !== null &&
    finiteNumber(data.total) !== null &&
    data.total > 0
  ) {
    verifyPassRate = round(data.passed / data.total, 6);
  }
  if (verifyPassRate !== null) out.verify_pass_rate = verifyPassRate;

  const mobilePassRate = finiteNumber(
    data.mobile_e2e_pass_rate ?? data.mobile?.pass_rate,
  );
  if (mobilePassRate !== null) out.mobile_e2e_pass_rate = mobilePassRate;

  return out;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function countMutationCheckViolations(mutationChecks) {
  if (mutationChecks === undefined || mutationChecks === null) {
    return { valid: true, violations: 0 };
  }
  if (Array.isArray(mutationChecks)) {
    let violations = 0;
    for (const item of mutationChecks) {
      if (!isPlainObject(item)) {
        return { valid: false, violations };
      }
      const failedCount = finiteNumber(item.failed);
      const hasBadFailedType =
        item.failed !== undefined &&
        item.failed !== null &&
        (failedCount === null || failedCount < 0);
      const expected = finiteNumber(item.expectedMutations);
      const killed = finiteNumber(item.killedMutations);
      const itemFailed =
        item.ok === false ||
        item.passed === false ||
        (typeof item.verdict === "string" && item.verdict !== "PASS") ||
        (item.exitCode !== undefined && item.exitCode !== 0) ||
        (Array.isArray(item.errors) && item.errors.length > 0) ||
        (item.errors !== undefined && !Array.isArray(item.errors)) ||
        (failedCount !== null && failedCount > 0) ||
        (expected !== null && killed !== null && killed < expected);
      if (itemFailed) {
        violations += failedCount !== null && failedCount > 0 ? failedCount : 1;
      } else if (hasBadFailedType) {
        return { valid: false, violations };
      }
    }
    return { valid: true, violations };
  }
  if (isPlainObject(mutationChecks)) {
    const failedCount = finiteNumber(mutationChecks.failed);
    const hasBadFailedType =
      mutationChecks.failed !== undefined &&
      mutationChecks.failed !== null &&
      (failedCount === null || failedCount < 0);
    const failed =
      mutationChecks.ok === false ||
      mutationChecks.passed === false ||
      (failedCount !== null && failedCount > 0) ||
      (typeof mutationChecks.verdict === "string" &&
        mutationChecks.verdict !== "PASS") ||
      (Array.isArray(mutationChecks.errors) &&
        mutationChecks.errors.length > 0) ||
      (mutationChecks.errors !== undefined &&
        !Array.isArray(mutationChecks.errors));
    if (failed) {
      return {
        valid: true,
        violations: failedCount !== null && failedCount > 0 ? failedCount : 1,
      };
    }
    if (hasBadFailedType) {
      return { valid: false, violations: 0 };
    }
    return { valid: true, violations: 0 };
  }
  return { valid: false, violations: 0 };
}

function evaluateFormalGateEntry(entry) {
  if (!isPlainObject(entry)) {
    return { valid: false, violated: false };
  }
  const hasBadLeftOnQueue =
    entry.leftOnQueue !== undefined &&
    entry.leftOnQueue !== null &&
    (typeof entry.leftOnQueue !== "number" ||
      !Number.isFinite(entry.leftOnQueue) ||
      entry.leftOnQueue < 0);
  const hasBadStatesLeft =
    entry.states?.left !== undefined &&
    entry.states?.left !== null &&
    (typeof entry.states.left !== "number" ||
      !Number.isFinite(entry.states.left) ||
      entry.states.left < 0);
  const mutationResult = countMutationCheckViolations(entry.mutationChecks);

  const violated =
    entry.exitCode !== 0 ||
    entry.coverage !== "complete" ||
    (Array.isArray(entry.errors) && entry.errors.length > 0) ||
    (entry.errors !== undefined && !Array.isArray(entry.errors)) ||
    (typeof entry.verdict === "string" && entry.verdict !== "PASS") ||
    (typeof entry.leftOnQueue === "number" &&
      (!Number.isFinite(entry.leftOnQueue) || entry.leftOnQueue > 0)) ||
    (typeof entry.states?.left === "number" &&
      (!Number.isFinite(entry.states.left) || entry.states.left > 0)) ||
    entry.ok === false ||
    entry.passed === false ||
    mutationResult.violations > 0;

  if (violated) {
    return { valid: true, violated: true };
  }
  if (hasBadLeftOnQueue || hasBadStatesLeft || !mutationResult.valid) {
    return { valid: false, violated: false };
  }
  return { valid: true, violated: false };
}

function isTearOrLegacyEntryViolated(entry) {
  if (!isPlainObject(entry)) return null;
  const failedRuns = finiteNumber(entry.failed_runs ?? entry.failedRuns);
  if (
    entry.passed === false ||
    entry.ok === false ||
    entry.status === "violated" ||
    entry.status === "updated_bug" ||
    entry.status === "fail" ||
    entry.status === "failed" ||
    entry.status === "error" ||
    (failedRuns !== null && failedRuns > 0) ||
    (typeof entry.verdict === "string" &&
      entry.verdict !== "PASS" &&
      entry.verdict !== "pass") ||
    (Array.isArray(entry.errors) && entry.errors.length > 0) ||
    (typeof entry.failure_name === "string" &&
      entry.failure_name.trim().length > 0) ||
    (typeof entry.failure_message === "string" &&
      entry.failure_message.trim().length > 0) ||
    isPlainObject(entry.failure) ||
    (Array.isArray(entry.failures) && entry.failures.length > 0)
  ) {
    return true;
  }
  if (isPlainObject(entry.report)) {
    const inner = isTearOrLegacyEntryViolated(entry.report);
    if (inner === true) return true;
    if (inner === false) {
      return entry.status === "pass" ||
        entry.status === "passed" ||
        entry.status === "ok" ||
        entry.status === undefined
        ? false
        : true;
    }
    return null;
  }
  if (
    entry.passed === true ||
    entry.status === "pass" ||
    entry.status === "passed" ||
    entry.status === "ok" ||
    entry.status === "model_drift"
  ) {
    return false;
  }
  return null;
}

export function extractFormalMetrics(data) {
  if (Array.isArray(data)) {
    if (data.length === 0) return {};
    let totalViolations = 0;
    let unknownCount = 0;
    for (const item of data) {
      const isCompositeReport =
        isPlainObject(item) &&
        (hasOwn(item, "models") ||
          hasOwn(item, "tlaTsModels") ||
          hasOwn(item, "mutationChecks") ||
          hasOwn(item, "results") ||
          hasOwn(item, "suites") ||
          hasOwn(item, "tests"));
      if (isCompositeReport) {
        const nested = extractFormalMetrics(item);
        const nestedCount = finiteNumber(nested.tla_violations);
        if (nestedCount === null) {
          unknownCount += 1;
        } else {
          totalViolations += nestedCount;
        }
        continue;
      }
      const violated = isTearOrLegacyEntryViolated(item);
      if (violated === true) {
        totalViolations += 1;
      } else if (violated === null) {
        const nested = extractFormalMetrics(item);
        const nestedCount = finiteNumber(nested.tla_violations);
        if (nestedCount === null) {
          unknownCount += 1;
        } else {
          totalViolations += nestedCount;
        }
      }
    }
    if (totalViolations > 0) return { tla_violations: totalViolations };
    if (unknownCount > 0) return {};
    return { tla_violations: 0 };
  }

  if (!isPlainObject(data)) {
    return {};
  }

  // 1. scripts/formal/formal-gate.mjs --report format (TLC + TLA-ts + optional PR #2631 mutationChecks)
  if (
    hasOwn(data, "models") ||
    hasOwn(data, "tlaTsModels") ||
    hasOwn(data, "mutationChecks")
  ) {
    let schemaValid = true;
    let violations = 0;
    let modelCount = 0;

    for (const key of ["models", "tlaTsModels"]) {
      if (hasOwn(data, key) && data[key] !== undefined) {
        if (!Array.isArray(data[key])) {
          schemaValid = false;
        } else {
          for (const entry of data[key]) {
            modelCount += 1;
            const evaluated = evaluateFormalGateEntry(entry);
            if (evaluated.violated) {
              violations += 1;
            } else if (!evaluated.valid) {
              schemaValid = false;
            }
          }
        }
      }
    }

    const topMutations = countMutationCheckViolations(data.mutationChecks);
    if (!topMutations.valid) {
      schemaValid = false;
    }
    violations += topMutations.violations;

    if (data.ok === false && violations === 0) {
      violations = 1;
    }

    if (violations > 0) {
      return { tla_violations: violations };
    }
    if (!schemaValid || modelCount === 0) {
      return {};
    }
    return { tla_violations: 0 };
  }

  // 2. Tear suite --formal-out, raw `tear test --json`, legacy results/suites, or direct scalar summary
  const hasDirectField =
    hasOwn(data, "tla_violations") || hasOwn(data, "violations");
  const rawDirect = hasOwn(data, "tla_violations")
    ? data.tla_violations
    : data.violations;
  const directViolations = finiteNumber(rawDirect);
  const directInvalid =
    hasDirectField && (directViolations === null || directViolations < 0);

  const failedModels = finiteNumber(data.failed_models);
  const discoveredModels = finiteNumber(data.discovered_models);
  const executedModels = finiteNumber(data.executed_models);
  const incompleteGap =
    discoveredModels !== null &&
    executedModels !== null &&
    executedModels < discoveredModels
      ? discoveredModels - executedModels
      : 0;

  const entriesKey = hasOwn(data, "results")
    ? "results"
    : hasOwn(data, "suites")
      ? "suites"
      : hasOwn(data, "tests")
        ? "tests"
        : null;

  let entriesValid = true;
  let entryCount = 0;
  let entryViolations = 0;
  if (entriesKey !== null) {
    const entries = data[entriesKey];
    if (!Array.isArray(entries)) {
      entriesValid = false;
    } else {
      entryCount = entries.length;
      for (const entry of entries) {
        const violated = isTearOrLegacyEntryViolated(entry);
        if (violated === true) {
          entryViolations += 1;
        } else if (violated === null) {
          entriesValid = false;
        }
      }
    }
  }

  const singleViolated =
    entriesKey === null && !hasDirectField
      ? isTearOrLegacyEntryViolated(data)
      : null;

  let violations = Math.max(
    directViolations !== null && directViolations >= 0 ? directViolations : 0,
    failedModels !== null && failedModels >= 0 ? failedModels : 0,
    entryViolations,
    incompleteGap,
    singleViolated === true ? 1 : 0,
  );

  if (data.ok === false && violations === 0) {
    violations = 1;
  }

  if (violations > 0) {
    return { tla_violations: violations };
  }
  if (directInvalid) {
    return {};
  }
  if (entriesKey !== null) {
    if (!entriesValid || entryCount === 0) {
      return {};
    }
    return { tla_violations: 0 };
  }
  if (executedModels !== null && executedModels <= 0) {
    return {};
  }
  if (directViolations !== null) {
    return { tla_violations: directViolations };
  }
  if (singleViolated === false) {
    return { tla_violations: 0 };
  }
  return {};
}

export function aggregateFormalReports(reports) {
  let totalViolations = 0;
  let validCount = 0;
  let unknownCount = 0;

  for (const report of reports) {
    const metrics = extractFormalMetrics(report);
    const count = finiteNumber(metrics.tla_violations);
    if (count === null) {
      unknownCount += 1;
    } else {
      validCount += 1;
      totalViolations += count;
    }
  }

  if (totalViolations > 0) {
    return { tla_violations: totalViolations };
  }
  if (unknownCount > 0 || validCount === 0) {
    return {};
  }
  return { tla_violations: 0 };
}

function normalizeFormalPaths(formalOption) {
  if (formalOption === undefined || formalOption === null) {
    return [];
  }
  if (typeof formalOption === "string") {
    return formalOption.trim().length > 0 ? [formalOption] : [];
  }
  if (Array.isArray(formalOption)) {
    const paths = [];
    for (const item of formalOption) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new Error("formal option entries must be non-empty file paths");
      }
      paths.push(item);
    }
    return paths;
  }
  throw new Error("formal option must be a file path string or array of paths");
}

function queryGithubSignals(ghRepo, nowMs, warnings) {
  const signals = {
    ci_main_green: null,
    verified_p0_debt_days: null,
  };

  try {
    const runStdout = execFileSync(
      "gh",
      [
        "run",
        "list",
        "--repo",
        ghRepo,
        "--branch",
        "main",
        "--limit",
        "1",
        "--json",
        "conclusion,status",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const runs = JSON.parse(runStdout);
    if (Array.isArray(runs) && runs.length > 0) {
      const latest = runs[0];
      if (latest.status === "completed") {
        signals.ci_main_green = latest.conclusion === "success";
      }
    }
  } catch (error) {
    warnings.push(
      `gh run list failed for ${ghRepo}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    const issueStdout = execFileSync(
      "gh",
      [
        "issue",
        "list",
        "--repo",
        ghRepo,
        "--state",
        "open",
        "--label",
        "severity:p0",
        "--limit",
        "100",
        "--json",
        "number,createdAt",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const issues = JSON.parse(issueStdout);
    if (Array.isArray(issues)) {
      if (issues.length === 0) {
        signals.verified_p0_debt_days = 0;
      } else {
        let maxAgeDays = 0;
        for (const issue of issues) {
          const createdMs = Date.parse(issue.createdAt);
          if (!Number.isNaN(createdMs)) {
            const ageDays = Math.max(0, (nowMs - createdMs) / 86_400_000);
            if (ageDays > maxAgeDays) maxAgeDays = ageDays;
          }
        }
        signals.verified_p0_debt_days = round(maxAgeDays, 2);
      }
    }
  } catch (error) {
    warnings.push(
      `gh issue list failed for ${ghRepo}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return signals;
}

export function collectScorecard(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const policyPath = options.policy ?? DEFAULT_POLICY_PATH;
  const policy = loadPolicy(policyPath);
  const measuredAt = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(measuredAt);
  const warnings = [];
  const collectorsUsed = ["git"];

  const gitInfo = measureGitDriftAndRework({
    repoRoot,
    upstreamRef: options.upstreamRef ?? "upstream/main",
    headRef: options.headRef ?? "HEAD",
  });
  if (gitInfo.fork_core_overlap_ratio === null) {
    warnings.push(
      "Fork drift: unavailable (missing upstream, no common history, or no measurable baseline).",
    );
  }
  const version = readDesktopVersion(repoRoot);

  const rawMetrics = {
    measured_at: measuredAt,
    hard_invariants: {},
    dogfooding: {},
    capabilities: {},
    entropy_tax: {
      upstream_conflict_files: gitInfo.upstream_conflict_files,
      fork_core_overlap_ratio: gitInfo.fork_core_overlap_ratio,
      pr_24h_rework_rate: gitInfo.pr_24h_rework_rate,
    },
    ux: {},
  };

  if (typeof options.evaluatorTamperFree === "boolean") {
    rawMetrics.hard_invariants.evaluator_tamper_free =
      options.evaluatorTamperFree;
  }

  let webBundle = null;
  const defaultManifestPath = path.join(
    repoRoot,
    "apps",
    "web",
    "dist",
    ".vite",
    "manifest.json",
  );
  const targetManifestPath =
    options.webManifest ??
    (existsSync(defaultManifestPath) ? defaultManifestPath : null);
  if (targetManifestPath) {
    webBundle = measureWebManifest(targetManifestPath);
    rawMetrics.entropy_tax.web_initial_js_brotli_bytes =
      webBundle.web_initial_js_brotli_bytes;
    collectorsUsed.push("web-manifest");
  }

  if (options.dogfood) {
    const dogfoodData = readJsonFile(path.resolve(options.dogfood));
    rawMetrics.dogfooding = { ...rawMetrics.dogfooding, ...dogfoodData };
    if (
      finiteNumber(dogfoodData.local_model_tok_per_s) !== null &&
      finiteNumber(rawMetrics.capabilities.decode_tok_per_s) === null
    ) {
      rawMetrics.capabilities.decode_tok_per_s =
        dogfoodData.local_model_tok_per_s;
    }
    collectorsUsed.push("dogfood");
  }

  if (options.ux) {
    const uxData = readJsonFile(path.resolve(options.ux));
    rawMetrics.ux = uxData;
    collectorsUsed.push("ux");
  }

  if (options.cua) {
    const cuaData = readJsonFile(path.resolve(options.cua));
    Object.assign(rawMetrics.capabilities, extractCuaMetrics(cuaData));
    collectorsUsed.push("cua");
  }

  if (options.memory) {
    const memoryData = readJsonFile(path.resolve(options.memory));
    Object.assign(rawMetrics.capabilities, extractMemoryMetrics(memoryData));
    collectorsUsed.push("memory");
  }

  if (options.benchmark) {
    const benchmarkData = readJsonFile(path.resolve(options.benchmark));
    Object.assign(
      rawMetrics.capabilities,
      extractBenchmarkMetrics(benchmarkData),
    );
    collectorsUsed.push("benchmark");
  }

  if (options.verify) {
    const verifyData = readJsonFile(path.resolve(options.verify));
    Object.assign(rawMetrics.capabilities, extractVerifyMetrics(verifyData));
    collectorsUsed.push("verify");
  }

  const formalPaths = normalizeFormalPaths(options.formal);
  if (formalPaths.length > 0) {
    const formalReports = formalPaths.map((formalPath) =>
      readJsonFile(path.resolve(formalPath)),
    );
    const formalMetrics = aggregateFormalReports(formalReports);
    if (finiteNumber(formalMetrics.tla_violations) === null) {
      warnings.push(
        "Formal verification: one or more reports contained no measurable model results (tla_violations left unknown).",
      );
    }
    Object.assign(rawMetrics.capabilities, formalMetrics);
    collectorsUsed.push("formal");
  }

  if (!options.offline && options.ghRepo) {
    const ghSignals = queryGithubSignals(
      options.ghRepo,
      Number.isNaN(nowMs) ? Date.now() : nowMs,
      warnings,
    );
    if (typeof ghSignals.ci_main_green === "boolean") {
      rawMetrics.hard_invariants.ci_main_green = ghSignals.ci_main_green;
    }
    if (finiteNumber(ghSignals.verified_p0_debt_days) !== null) {
      rawMetrics.entropy_tax.verified_p0_debt_days =
        ghSignals.verified_p0_debt_days;
    }
    collectorsUsed.push("github");
  }

  rawMetrics.metadata = {
    commit_sha: gitInfo.commit_sha,
    short_sha: gitInfo.short_sha,
    branch: gitInfo.branch,
    version,
    upstream_ref: gitInfo.upstream_ref,
    offline: Boolean(options.offline),
    collectors_used: collectorsUsed,
    git: gitInfo,
    web_bundle: webBundle,
    warnings,
  };

  return computeScorecard(rawMetrics, policy);
}

export function writeScorecardOutput(outPath, scorecard) {
  const resolved = path.resolve(outPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  if (resolved.endsWith(".jsonl")) {
    appendFileSync(resolved, `${JSON.stringify(scorecard)}\n`, "utf8");
  } else {
    writeFileSync(resolved, `${JSON.stringify(scorecard, null, 2)}\n`, "utf8");
  }
}

export function parseCollectArgs(argv) {
  const options = {
    upstreamRef: "upstream/main",
    headRef: "HEAD",
    offline: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      index += 1;
      if (index >= argv.length) {
        throw new Error(`${arg} requires a value`);
      }
      return argv[index];
    };

    switch (arg) {
      case "--out":
        options.out = nextValue();
        break;
      case "--markdown-out":
        options.markdownOut = nextValue();
        break;
      case "--policy":
        options.policy = nextValue();
        break;
      case "--upstream-ref":
        options.upstreamRef = nextValue();
        break;
      case "--head-ref":
        options.headRef = nextValue();
        break;
      case "--dogfood":
        options.dogfood = nextValue();
        break;
      case "--ux":
        options.ux = nextValue();
        break;
      case "--cua":
        options.cua = nextValue();
        break;
      case "--memory":
        options.memory = nextValue();
        break;
      case "--benchmark":
        options.benchmark = nextValue();
        break;
      case "--verify":
        options.verify = nextValue();
        break;
      case "--formal": {
        const formalPath = nextValue();
        if (!formalPath || formalPath.startsWith("-")) {
          throw new Error(`${arg} requires a value`);
        }
        if (options.formal === undefined) {
          options.formal = [formalPath];
        } else {
          options.formal.push(formalPath);
        }
        break;
      }
      case "--web-manifest":
        options.webManifest = nextValue();
        break;
      case "--gh-repo":
        options.ghRepo = nextValue();
        break;
      case "--repo-root":
        options.repoRoot = nextValue();
        break;
      case "--now":
        options.now = nextValue();
        break;
      case "--evaluator-tamper-free": {
        const rawBool = nextValue().toLowerCase();
        if (rawBool === "true" || rawBool === "1") {
          options.evaluatorTamperFree = true;
        } else if (rawBool === "false" || rawBool === "0") {
          options.evaluatorTamperFree = false;
        } else {
          throw new Error(
            `--evaluator-tamper-free expects true or false, got "${rawBool}"`,
          );
        }
        break;
      }
      case "--offline":
        options.offline = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function usageText() {
  return [
    "Usage: node evolution/collect-scorecard.mjs [options]",
    "  --out <file>             Write JSON (.json) or append JSONL (.jsonl)",
    "  --markdown-out <file>    Write Markdown scorecard report",
    "  --policy <path>          Policy JSON path (default: evolution/policy.json)",
    "  --upstream-ref <ref>     Upstream git ref (default: upstream/main)",
    "  --head-ref <ref>         Head git ref (default: HEAD)",
    "  --dogfood <path>         Dogfooding telemetry JSON path",
    "  --ux <path>              UX judge report JSON path",
    "  --cua <path>             CUA eval report JSON path",
    "  --memory <path>          Memory benchmark JSON path",
    "  --benchmark <path>       Local model benchmark JSON path",
    "  --verify <path>          Verify / E2E summary JSON path",
    "  --formal <path>          Formal TLA+/Tear report JSON path (repeatable)",
    "  --web-manifest <path>    Web Vite .vite/manifest.json path",
    "  --gh-repo <owner/repo>   GitHub repository for CI & P0 issue queries",
    "  --repo-root <path>       Repository root directory (default: cwd)",
    "  --now <ISO8601>          Override measurement timestamp",
    "  --offline                Skip GitHub network queries",
  ].join("\n");
}

function main() {
  let options;
  try {
    options = parseCollectArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${usageText()}\n`,
    );
    process.exit(1);
  }

  if (options.help) {
    process.stdout.write(`${usageText()}\n`);
    return;
  }

  try {
    const scorecard = collectScorecard(options);
    if (options.out) {
      writeScorecardOutput(options.out, scorecard);
    }
    if (options.markdownOut) {
      const mdPath = path.resolve(options.markdownOut);
      mkdirSync(path.dirname(mdPath), { recursive: true });
      const git = scorecard.metadata.git;
      const drift =
        git.fork_core_overlap_ratio === null
          ? "Fork drift: unavailable (no comparable upstream baseline)."
          : `Fork drift: ${git.fork_modified_upstream_files}/${git.upstream_total_files} base files modified or deleted, ${git.fork_added_files ?? "unknown"} added.`;
      const refs = `Fork \`${git.commit_sha ?? "unavailable"}\`, upstream \`${git.upstream_sha ?? "unavailable"}\`, merge base \`${git.merge_base_sha ?? "unavailable"}\`.`;
      writeFileSync(
        mdPath,
        `${renderScorecardMarkdown(scorecard)}\n${drift}\n\n${refs}\n`,
        "utf8",
      );
    }
    process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(
      `collect-scorecard failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
